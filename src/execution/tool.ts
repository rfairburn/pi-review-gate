import { deferredPiToolsEnabled, externalAgentCatalog, externalAgentSupportsExecution, resolvedWorkerResources, workerMessagesEnabled, type ReviewGateConfig, type ScheduledTaskReviewOverride } from "../config";
import { admittedPiCommandOrUndefined } from "../pi-invocation";
import { editNativeTextField } from "../native-text-field";
import type { NativeEditorCustomFactory, NativeEditorFactory } from "../native-editor-bridge";
import type { ReviewGateState } from "../state";
import { scopedModelChoices } from "../settings/models";
import { replaceConfig } from "../settings/persistence";
import { configDigest, sessionPersistenceIdentity, type ExecutionAssociationsSnapshot } from "../session-state";
import {
  BackgroundExecutionController,
  isActiveTaskState,
  isForceMergeCandidateTaskState,
  isInterruptibleTaskState,
  type BackgroundInspection,
  type BackgroundReviewReadinessTask,
  type BackgroundControllerRestoreOptions,
  type BackgroundTaskDefinition,
  type BackgroundTaskKind,
  type ControllerEffectGuard,
  type ForceMergeFailureContext,
  type HostActivityCensus,
  type ParentCheckpointSaveResult,
  MAX_UNSETTLED_TASKS_PER_EXECUTION,
  type BackgroundMultiSteerResult,
} from "./background-controller";
import type { ParentReviewHost } from "./parent-checkpoint-ledger";
import { persistableExecutionAssociations, supersededExecutionRestore, unresolvedExecutionRestoreReferences, type ExecutionRestoreResult } from "./restore-reconciliation";
import type { ReattachmentBundle } from "./operation-record";
import type { ManagedNativeEventSink } from "./wake-delivery";
import type { ApplicationSessionReader } from "./application-log";
import { deliverSubtaskLaunchNotice, deliverSubtaskNotice, launchNoticeGate, type LaunchNoticeGate, type SubtaskLaunchNotice } from "./launch-notice";
import { formatHumanSteerNotice } from "./steer-notice";
import { formatSteerOutcomeCounts, steerOutcomeCounts } from "./steer-outcomes";
import {
  deliverInterruptFeedback,
  formatInterruptSettlementForTool,
  formatUserInterruptRequestedFeedback,
  formatUserInterruptSettlementFeedback,
  interruptSettlementOf,
  type InterruptFeedbackMessage,
  type InterruptMode,
} from "./interrupt-feedback";
import { EVIDENCE_FILTERS, EVIDENCE_LIMIT_DEFAULT, EVIDENCE_LIMIT_MAX, EvidenceCursorError, EvidenceNavigationError, type SubtaskEvidenceSelector } from "./subtask-evidence";
import { redactSensitiveText } from "../redaction";
import { renderSubtaskResultCollapsed } from "./subtask-result-collapsed";
import { renderSubtaskResultExpanded } from "./subtask-result-expanded";
import {
  finalRuntime,
  completionNotificationGuidanceLine,
  lifecycleWakeGuidanceLine,
  notificationDeliveryUnavailableProse,
  notificationModeContractProse,
  subtaskNotificationMode,
  terminalWakeGuidanceLine,
} from "./subtask-notifications";
import { randomUUID } from "node:crypto";
import { MAX_PATTERN_CHARS, MAX_WAKE_PATTERNS, parseDuration } from "../background-shell/jobs";
import { expandableResult, EXPANDABLE_RESULT_MARKER, type ToolResultRenderCallback } from "../tool-result-expansion";
import { hasDispatchCardWatcher, watchDispatchCards } from "./dispatch-cards";
import {
  assignExecutorToolCatalog,
  createExecutorToolCatalog,
  DEFAULT_EXECUTOR_INITIAL_TOOL_ORDER,
  launchToolRulePermits,
  normalizeLaunchToolRule,
  defaultExecutorInitialActiveTools,
  resolveExecutorToolCatalog,
  type ExecutorLaunchToolRule,
  type LaunchToolRule,
} from "./tool-catalog";
import { GIT_READ_TOOL_NAME } from "../git-read/tool";
import { isToolCallFingerprint, toolCallFingerprint, type StartLiveness, type SubmittedToolCallFingerprint } from "../tool-call-fingerprint";
import { SESSION_SPAWN_TOOL_NAME } from "../session-host/spawn-tool";
import { SESSION_HOSTS_TOOL_NAME } from "../session-host/hosts-tool";
import { SESSION_PEER_TOOL_NAMES } from "../session-host/session-peer-tools";
import { EXECUTION_TOOL_ACTIONS, EXECUTION_TOOL_NAMES, type ExecutionToolAction } from "./tool-names";
import { formatSubtaskModelInventory, requestedModelStatus, SubtaskModelRefusal } from "./model-selection";
import { executorDisplayLabel } from "./subtask-widget";

/** Per-call batch bound, independent of worker concurrency and group admission. */
const MAX_TASKS_PER_SUBMISSION = 128;
/** #1371: matches the most unsettled tasks one execution can hold. */
const MAX_STEER_TARGETS = MAX_UNSETTLED_TASKS_PER_EXECUTION;
/** #821: longest executor label SubtasksInspect prints for one task. */
const EXECUTOR_LABEL_MAX_CHARS = 200;

import { WATCH_SOURCES, type WatchSource } from "./watch-events";
import type { WatchRules } from "./watch-pattern";

const ACTIONS = EXECUTION_TOOL_ACTIONS;
type Action = ExecutionToolAction;

// The canonical registration names live in the dependency-free ./tool-names
// module (issue #653); re-exported here for the established callers.
export { EXECUTION_TOOL_NAMES };

const EXECUTION_TOOL_NAME_LIST = ACTIONS.map((action) => EXECUTION_TOOL_NAMES[action]);

/** #93: row-local native context.state guard key recording which execution a
 * rendered Start/Add card already watches for dispatch-driven invalidation. */
const DISPATCH_WATCH_STATE_KEY = "__piReviewGateDispatchWatchExecutionId";

/**
 * #93 weak row ownership: the global dispatch registry must never strongly
 * retain a native renderer callback — such a closure retains the host row, and
 * the registry outlives rows. These module-level helpers (deliberately outside
 * any render invocation so no closure can capture a native context) keep only
 * a WeakRef to the row's per-row state object; the current native invalidate
 * is looked up on the weak map at event time, and finalization releases the
 * subscription once a detached row is collected.
 */
const rowInvalidators = new WeakMap<object, () => void>();
const retiredRows = new FinalizationRegistry<() => void>((unsubscribe) => unsubscribe());

function subscribeWeakRow(executionId: string, owner: WeakRef<object>): () => void {
  const token = {};
  const unsubscribe = watchDispatchCards(executionId, () => {
    const row = owner.deref();
    if (row) rowInvalidators.get(row)?.();
    else unsubscribe();
  });
  const row = owner.deref();
  if (row) retiredRows.register(row, unsubscribe, token);
  return () => {
    retiredRows.unregister(token);
    unsubscribe();
  };
}

const SHARED_PROMPT_GUIDELINES = [
  "Use SubtasksStart with an array of one or more bounded tasks and kind execute, research, or inplace; retain the stable execution/task handles returned for every task.",
  "Use kind inplace (#220) only when work genuinely must happen in a specific existing directory — the workspace can be the primary workspace, an empty folder, or a checkout prepared for the task, with or without Git. An inplace worker writes directly in that selected workspace with no wave capture, no candidate commit, and no landing: its writes and any external side effects happen where performed and are not gated, rolled back, or undone by review. Its own reviewer reports on the recorded workspace delta since launch and cannot prove which post-launch changes were made by concurrent writers. Inplace workers cannot launch subtasks.",
  "Prefer beneficial parallelism over idle capacity: launch independent ready work concurrently when its expected time or primary-context benefit outweighs dispatch, review, and integration costs. Capacity is an opportunity, not a utilization target — there is no minimum task count or obligation to manufacture work, and waiting or serial execution is correct when nothing useful and independent is ready.",
  "Construct bounded tasks: one concrete, coherent outcome per subtask with explicit boundaries, invariants, and observable acceptance criteria. Minimize simultaneous unresolved decisions without assuming which model serves the worker; resolve architectural uncertainty before dispatching dependent implementation slices; keep genuinely dependent source-writing slices sequential and parallelize independent slices only when shared contracts are settled; do not fragment tightly coupled work merely to create more tasks.",
  "SubtasksStart accepts an optional top-level workspace string selecting the group's target workspace. For execute groups it is an existing, explicitly authorized development checkout or Git worktree that is captured from and landed into; for inplace groups it is the directory the workers run and write directly in — any existing directory, including non-Git or empty. Omitted or blank uses the parent session's working directory in both cases. The target is resolved once at start: SubtasksAdd inherits the group's target, and steering never retargets it. Execute tasks each get their own isolated worktree captured from the target and land reviewed changes back into it; inplace tasks have no capture or landing, several may share one workspace, and concurrent writers' changes are not attributable to them.",
  "Use kind research for substantial independent read-only discovery that can proceed in the background. Use concurrent foreground read/web/shell calls for quick, shallow, or tightly coupled investigation, and continue useful foreground work while research runs.",
  "Research groups return reports and never land workspace changes. Execute groups review and land accepted changes into their target. Inplace groups leave every write where the worker performed it, with the worker's own review outcome reported in place.",
  "Use SubtasksAdd to top off a running execution without waiting for slower tasks.",
  "Omit a task's model unless that task needs a specific one: tasks then follow the configured priority order and queue when full. To choose, call SubtasksModels first for the accepted names. A task that names a model starts on it now, or the whole call is refused and nothing starts or queues. The user may have model selection turned off; SubtasksModels says so.",
  "Each task captures main independently when dispatched and lands independently when accepted.",
  "Use SubtasksInspect for durable state and recent activity; artifact paths permit deeper rg-based investigation.",
  "SubtasksWatch returns immediately, replaces any prior watch for that execution, cancels when an earlier completion/failure/conflict/recovery event arrives, and fires at most once — so call it again to arm the next checkpoint. Name a taskId to watch only that task: its checkpoint reports that task alone, only that task's own events match or cancel it, and it replaces only that task's prior watch, so task watches and the execution's watch stay independent. Use after for a time checkpoint and/or wake_on.match for new-event patterns, optionally with wake_on.sources; after and wake_on can be combined and whichever fires first wins. Checking in on a cadence is ordinary supervision: rearming a watch for each planned check-in, inspecting at intervals, and steering when what you see warrants it are all fine, and a check-in alone is never a violation to correct. What costs interaction and other useful work is a blocking foreground sleep or waiting loop, not a watch or a periodic check.",
  "Use SubtasksSteer for queued, starting, or live tasks: queued steering is durably incorporated before startup and live steering uses the executor transport.",
  "SubtasksSteer accepts an optional interrupt boolean: true interrupts the task's active executor turn first and delivers the instructions to the same task and workspace without cancelling, landing, or terminating it; omitted or false preserves normal steering. If the adapter cannot interrupt an in-flight turn, the request reports a concrete unsupported status instead of claiming interruption.",
  "When one decision affects several workers of the same execution, send it once: SubtasksSteer with executionId and taskIds steers those tasks, and executionId with all: true steers every task the group holds now (not ones added later). interrupt: true applies to every steered task. Each task is delivered independently and has its own status in the result; tasks that are finished or stopped are skipped. Do not resend to tasks already listed as acknowledged, delivered, or queued — follow up only on the failed or skipped ones that still need it.",
  "Steering wins over review: a steer received while reviewing interrupts that review, resumes the executor with the changed request, and reviews the replacement result.",
  "If an active adapter cannot steer its current long-running command, keep the steer queued for the next executor handoff; do not treat that transport limitation as rejection.",
  lifecycleWakeGuidanceLine(),
  "SubtasksInspect always requires an explicit taskId, even for a single-task execution; for every other operation a taskId may be omitted only when the supplied executionId contains exactly one task, otherwise use the returned taskId. SubtasksSteer can instead name several tasks with taskIds, or every task with all: true, and SubtasksWatch without a taskId watches the whole execution.",
  completionNotificationGuidanceLine(),
  "Start/add distinguish tasks already assigned for executor startup from tasks still waiting for capacity. Completion events report the COMPLETE verdict or not-yet-complete sibling list, plus the estimated top-off opportunity for SubtasksAdd when scheduling information is available. Use SubtasksInspect for the durable execution revision, peak concurrency, and per-phase task timing instead of expecting them in completion notifications.",
  "A conflicted result means main contains conflict markers and automatic landings are blocked. Resolve it immediately and call SubtasksMarkClean.",
  "Use SubtasksForceMerge on a stopped execute task to land its verified checkpoint, or — when no ordinary checkpoint exists (for example after an attached-HEAD checkpoint failure, interruption, or failed critical state) — to salvage an identified snapshot of the worker's actual work from its retained worktree or surviving refs. Force-merge, interrupt-with-merge, and SubtasksMarkClean do not exist for inplace or research tasks: inplace writes already happened where the worker performed them (inspect that workspace directly) and research has no mergeable workspace output. An explicit force-merge merges ALL identified work in one call for every source kind: clean paths apply and ordinary text conflicts materialize standard diff3 markers that you then resolve and clear with SubtasksMarkClean; there is no clean-only mode and no second force option. A verified checkpoint is landed only when it carries all identified retained work; newer retained work supersedes it, and unorderable sources are surfaced as ambiguous instead of guessed. Salvage transfers only evidence-backed content, preserves conflicting and ambiguous target content, records forced-salvage provenance without fabricating review or a normal checkpoint, and never auto-lands deferred work afterward. Every force-merge outcome requires manual inspection of the main workspace and never proves the requested changes are present or correct.",
  "A request to cancel or stop without landing means interrupt_as_failure. Use interrupt_with_merge only when the user explicitly wants a mechanical checkpoint landing; it never guarantees the requested changes are present or correct, so inspect the main workspace manually afterward in every case.",
  terminalWakeGuidanceLine(),
];

function toolDescription(action: Action): string {
  switch (action) {
    case "start":
      return `Start 1–${MAX_TASKS_PER_SUBMISSION} durable background execute, research, or in-place subtasks — optionally selecting an existing authorized checkout/worktree (execute) or any directory the workers write in directly (inplace) via workspace — and return stable handles immediately.`;
    case "add":
      return `Add 1–${MAX_TASKS_PER_SUBMISSION} durable background subtasks to an existing execution so freed capacity can be topped off.`;
    case "inspect":
      return "Inspect durable execution-subtask state, recent activity, live controls, and artifact locations for an explicitly named task; taskId is required.";
    case "watch":
      return "Arm one future checkpoint that fires at most once if an execution is still active after a specified duration or when new worker events match wake_on patterns; after and wake_on may be combined, with whichever fires first winning. wake_on.sources optionally selects tool_call, tool_result, and/or message; omitted sources match all three. It replaces any prior watch for that execution and an earlier actionable event cancels it. An optional taskId limits the checkpoint, its matches, its cancellation, and its replacement to that one task, independently of the execution's own watch. Call it again after it fires to arm the next checkpoint, so checkpoints on a cadence are fine.";
    case "continue":
      return "Continue a stopped background subtask from its verified checkpoint, optionally using an explicit reattachment bundle. Explicit inPlace: true instead continues a stopped execute task without a verified checkpoint in its exact retained worktree.";
    case "steer":
      return "Give new authoritative instructions to a queued, running, or reviewing background subtask, to several selected tasks of one execution (taskIds), or to its whole group (all: true).";
    case "interrupt":
      return "Interrupt a queued or active background subtask as failure; execute tasks may explicitly request checkpoint landing.";
    case "force_merge":
      return "Mechanically attempt to land a stopped task's verified checkpoint, or salvage an identified snapshot of its worker work when no ordinary checkpoint exists; manual workspace inspection is always required afterward.";
    case "mark_clean":
      return "Validate that main-workspace conflict markers are resolved and wake queued independent landings.";
    case "models":
      return "List the models a SubtasksStart or SubtasksAdd task may name in model, in priority order for each kind, with each one's configured maximum and running count and the session worker limit. Read-only; it reserves nothing. Model selection may be turned off in the user's settings, and this tool then says so.";
  }
}

function toolPromptSnippet(action: Action): string {
  switch (action) {
    case "start": return "Start bounded background implementation work with SubtasksStart.";
    case "add": return "Top off an existing background execution with SubtasksAdd.";
    case "inspect": return "Use SubtasksInspect for a decision-relevant diagnostic snapshot; purposeful checks are fine, including periodic ones, and event notifications mean you don't have to poll. Keep blocking sleeps and waiting loops out of the foreground so interaction and other work stay available.";
    case "watch": return "Use SubtasksWatch for a deliberate future checkpoint; it fires at most once, so call it again after it fires to arm the next one — checkpoints on a cadence are fine.";
    case "continue": return "Resume stopped work from a verified checkpoint with SubtasksContinue.";
    case "steer": return "Change queued or in-flight work with SubtasksSteer, optionally interrupting the active turn first (interrupt: true); one call can steer several tasks of an execution (taskIds) or all of them (all: true); steering supersedes review.";
    case "interrupt": return "Stop work with SubtasksInterrupt and choose the requested landing semantics explicitly.";
    case "force_merge": return "Use SubtasksForceMerge on a stopped task (verified checkpoint, or salvage when none exists), then inspect main manually.";
    case "mark_clean": return "After resolving materialized conflicts in main, call SubtasksMarkClean.";
    case "models": return "Before choosing a subtask's model, list the current choices with SubtasksModels.";
  }
}

interface ExecutionToolManagerInput {
  pi: unknown;
  config: ReviewGateConfig;
  state: ReviewGateState;
  /** #1209: see BackgroundControllerInput.parentReview. */
  parentReview?: ParentReviewHost;
  cwd: () => string;
  /** Full parent authorization when the top-level active schema is deferred. */
  authorizedTools?: () => string[] | undefined;
  notify?: (message: string) => void | Promise<void>;
  /** #682: explicit native owner sink for canonical managed events; Pi hosts never pass it. */
  nativeEventSink?: ManagedNativeEventSink;
  workerMessagesEnabled?: () => boolean;
  workerMessageDeliveryCurrent?: () => boolean;
  /** #1309: the owning conversation's ids for application-log correlation only. */
  applicationSession?: ApplicationSessionReader;
  onAssociationsChanged?: (associations: ExecutionAssociationsSnapshot) => ParentCheckpointSaveResult | Promise<ParentCheckpointSaveResult>;
  onExpandedViewChanged?: (expanded: boolean) => void | Promise<void>;
  /** #306: one-shot consumption at the scheduled group's actual dispatch record. */
  onScheduledDispatchRecorded?: (scheduledTaskId: string) => void;
  /** Raw submitted identity for admitted native calls; UI/command starts synthesize it locally. */
  submittedFingerprintFor?: SubmittedToolCallFingerprint;
  /** Internal outcome signal for explicit returned errors from owned native tools. */
  onNativeToolError?: (toolCallId: string, toolName: string) => void;
  /**
   * #682: the owner's live top-level call policy, e.g. Pi's
   * `DeferredToolManager.toolCallAllowed(name, false)`. Only sharedManagedTool
   * reads it. If it is absent, every shared invocation is refused.
   */
  liveToolCallAllowed?: (toolName: string) => boolean;
  /**
   * #682: explicit exposure for a trusted host that owns this manager without
   * a Pi session (see ManagedToolHostExposure). Absent means Pi exposure only.
   */
  hostExposure?: ManagedToolHostExposure;
  /**
   * #682: opt this trusted host manager's controller into its own per-owner
   * activity census (see HostActivityCensus) instead of the process-global
   * Pi registry source. Only valid together with hostExposure.
   */
  hostActivityCensus?: true;
  /**
   * #682: trusted, host-only admitted Pi executable for this manager's
   * canonical Pi worker and Pi model reviewer launches (see
   * BackgroundControllerInput.admittedPiCommand). Validated once at
   * construction and only valid on a no-Pi manager with hostExposure.
   * Runtime only: never persisted, and never read from task text or settings.
   */
  admittedPiCommand?: string;
}

interface CommandUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  /** Existing Pi confirmation dialog convention: `true` confirms, `false` or
   * dismissal (undefined) cancels. Optional because some hosts expose only
   * select/input/editor. */
  confirm?(title: string, message: string): Promise<boolean | undefined>;
  input?(title: string, placeholder?: string): Promise<string | undefined>;
  editor?(title: string, initial?: string): Promise<string | undefined>;
  /** Host run mode ("tui" | "rpc" | ...), carried from the command context
   * for the shared native text field seam (issue #26). */
  mode?: string;
  /** Native editor bridge seams (Pi TUI hosts); delegated to the host UI. */
  custom?(factory: NativeEditorCustomFactory): Promise<string | undefined>;
  setEditorComponent?(factory: NativeEditorFactory | undefined): void;
  getEditorComponent?(): NativeEditorFactory | undefined;
  notify?(message: string, type?: "info" | "warning" | "error"): void;
}

interface NormalizedInput {
  action: Action;
  executionId?: string;
  taskId?: string;
  tasks?: BackgroundTaskDefinition[];
  /** Start and Add (#673): each task's chosen model, by index; present only when a task names one. */
  models?: (string | undefined)[];
  kind?: BackgroundTaskKind;
  /** Start only (#25): optional explicit execution target; blank normalizes to undefined. */
  workspace?: string;
  bundle?: ReattachmentBundle;
  instructions?: string;
  instructionId?: string;
  interruptMode?: "interrupt_as_failure" | "interrupt_with_merge";
  /** Steer only (#1371): several tasks of the named execution, or all of them. */
  taskIds?: string[];
  all?: boolean;
  /** Steer only: interrupt the active executor turn before delivery (issue #63). */
  interrupt?: boolean;
  /** Continue only (#179): explicit same-worktree continuation without a verified checkpoint. */
  inPlace?: boolean;
  mergeAnyhow?: boolean;
  offset?: number;
  lines?: number;
  evidence?: SubtaskEvidenceSelector;
  afterMs?: number;
  watchRules?: WatchRules;
}

/** A canonical action that a trusted second adapter may bind (#682). */
export type SharedManagedToolAction = ExecutionToolAction;

/**
 * #682: actions a trusted second adapter may bind through
 * `ExecutionToolManager.sharedManagedTool`: the canonical action inventory
 * (./tool-names) itself, so Pi registration and the shared boundary cannot
 * drift. ForceMerge, MarkClean, and Interrupt's `interrupt_with_merge` rely on
 * the controller's own owner-transition fences and foreign-gate redaction,
 * exactly as Pi does. Binding is not exposure: an action is invocable only when the owner
 * explicitly binds it and the call passes the owner's admission and live call
 * policy (see sharedManagedTool).
 *
 * Watch arms the same controller one-shot subscription as Pi; its later
 * checkpoint is delivered by the controller's existing notification path, not
 * through the shared invocation result.
 *
 * A shared call whose owner scope closes while it is in flight returns a fixed stale-scope result instead of the
 * handler's (see sharedManagedTool), so it never reports the next owner's
 * state.
 */
export const SHARED_MANAGED_TOOL_ACTIONS: readonly SharedManagedToolAction[] = ACTIONS;

/**
 * Call inputs for the canonical handler. Pi builds them from its own tool call.
 * `sharedManagedTool` builds them from its owner admission.
 */
interface ManagedHandlerBinding {
  /** Call id assigned by the owner. Default instruction id and failure-scope correlation key. */
  toolCallId: string;
  /** Admitted raw Start identity. Read only for Start, after validation. A non-fingerprint fails closed. */
  admittedFingerprint: () => string | undefined;
  /** Host tool context (Pi `ctx`). When present it sets UI context and scoped models. */
  host?: { ctx: unknown };
  /**
   * Whether validated inputs that can reach work or state outside this
   * owner's associations are admitted (see sharedOwnershipRefusal). Pi admits
   * them unchanged; the shared boundary refuses them before the controller.
   */
  ownerScopedInputsOnly: boolean;
  /**
   * #682: trusted per-call lifecycle guard from the owner admission, only for
   * {@linkcode EFFECT_GUARDED_ACTIONS}. Passed to exactly the Start, Add,
   * Inspect, Continue, Steer, Interrupt, ForceMerge, or MarkClean controller call.
   * Pi never sets it.
   */
  effectGuard?: ControllerEffectGuard;
  /**
   * #682: Start-only settings read from the owner admission, validated and
   * copied once by sharedManagedTool. Pi and scheduled starts never set it:
   * their live configuration is already current.
   */
  startSettings?: AdmittedStartSettings;
  /** The same for Add. Pi Add and /subtask-add never set it. */
  addSettings?: AdmittedStartSettings;
  /** The same for Models (#673), so it reports the settings the next Start or Add reads. */
  modelsSettings?: AdmittedStartSettings;
}

/** #682: the boundary's own validated copy of one admitted Start settings snapshot. */
interface AdmittedStartSettings {
  readonly config: ReviewGateConfig;
  readonly authorizedTools: readonly string[];
  readonly launchToolRule?: LaunchToolRule;
}

/**
 * #682: shared actions whose controller operation honors an admission's
 * `effectGuard` at its existing effect boundaries (`start` before attaching
 * its group; `add` before attaching its tasks to the existing group;
 * `inspect` before each checkpoint backfill update; `continue` on entry, at
 * each continuation admission recheck, and before its first recovery update;
 * `steer` on entry, its command commit being synchronous, and for selected
 * tasks again after an archive lookup that precedes that commit;
 * `interrupt` on entry, its command commit being synchronous, and for
 * interrupt_with_merge again before the separate merge, which it carries;
 * `force_merge` on entry, before its backfill update, before recording its
 * command, before each source preparation, and before and at the source
 * lease crossing; `mark_clean` on entry, after any serialized wait, and
 * after validation immediately before its commit). An admission that
 * supplies a guard for any other action is refused before the handler, so a
 * guard is never silently ignored.
 */
export const EFFECT_GUARDED_ACTIONS: readonly SharedManagedToolAction[] = Object.freeze(["start", "add", "inspect", "continue", "steer", "interrupt", "force_merge", "mark_clean"]);

/**
 * #682: the canonical metadata of one shared managed tool — the exact name,
 * description, and parameter schema Pi registers — as a fresh copy. Pure: it
 * binds, admits, exposes, and authorizes nothing, so a host can precompute a
 * discovery catalog for the tools it actually configured without a manager.
 */
export function sharedManagedToolDescriptor(action: SharedManagedToolAction): {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
} {
  if (!ACTIONS.includes(action)) throw new Error(`Unknown shared managed tool action: ${String(action)}`);
  return { name: EXECUTION_TOOL_NAMES[action], description: toolDescription(action), parameters: toolSchema(action) };
}

/**
 * Owner admission installed when a shared tool is bound (#682). Admission is
 * the owner's job; this boundary only consumes it.
 */
export interface ManagedToolAdmission {
  /**
   * Return the owner-held request for exactly this admitted call id and tool
   * name, otherwise undefined. `params` must be the owner's own snapshot, not
   * a mutable reference held by the caller. For Start,
   * `startCallFingerprint` is the original raw, pre-coercion fingerprint of
   * that same request, as in Pi preflight's `admittedSubmittedFingerprint`.
   */
  resolveCall(toolCallId: string, toolName: string): ManagedToolAdmittedCall | undefined;
}

export interface ManagedToolAdmittedCall {
  readonly params: unknown;
  readonly startCallFingerprint?: string;
  /**
   * #682: optional trusted lifecycle guard for this one call, supplied by the
   * owner admission from its own host records (never from request params).
   * Accepted only for {@linkcode EFFECT_GUARDED_ACTIONS}; a malformed guard or
   * a guard on any other action refuses the call before the handler. See
   * `ControllerEffectGuard` for the contract.
   */
  readonly effectGuard?: ControllerEffectGuard;
  /**
   * #682: optional trusted settings read for this one Start, supplied by the
   * owner admission from its own host records (never from request params).
   * Accepted only for Start; on any other action, or when malformed, the call
   * is refused before the handler. See {@linkcode ManagedStartSettings}.
   */
  readonly startSettings?: ManagedStartSettings;
  /** The same for this one Add. Accepted only for Add. */
  readonly addSettings?: ManagedStartSettings;
  /** The same for this one Models read (#673). Accepted only for Models, which starts no task of its own. */
  readonly modelsSettings?: ManagedStartSettings;
}

/**
 * #682: the settings for one Start, Add, or Models, taken by the owner from a single
 * settings read: the review-gate configuration and the authoritative parent
 * tool ceiling computed from it. The boundary copies both once at admission.
 *
 * The configuration becomes the manager's live configuration (#1266), as a
 * settings save does in Pi, so it governs this call, all queued work, and the
 * later steps of running work. The ceiling applies only to this call's new
 * tasks, which keep the tool catalog and evidence policy they were admitted
 * with. Neither is persisted, logged, or returned. Omitted, the call uses the
 * live configuration and the live parent tools.
 */
export interface ManagedStartSettings {
  readonly config: ReviewGateConfig;
  readonly authorizedTools: readonly string[];
  /**
   * #1208: the owner's authority over names only a running Pi can report,
   * because the owner has no live Pi registry to list them from. The boundary
   * narrows it with the same role filters and executor deny list as
   * `authorizedTools`, and the Pi worker resolves it against its own registry
   * at launch. Omitted, only `authorizedTools` is ever admitted.
   */
  readonly launchToolRule?: LaunchToolRule;
}

/** One call through a shared tool. The call id must be one the owner's admission issued. */
export interface ManagedToolInvocation {
  toolCallId: string;
}

/**
 * #682: trusted no-Pi exposure. It replaces only Pi registration plus the
 * launch-active filter as the exposure source for sharedManagedTool; it grants
 * no catalog, call policy, admission, or lifecycle. The manager must be built
 * with `pi: undefined`, so commands, rendering, and activation never run. The
 * action set is validated and copied at construction and never changes.
 */
export interface ManagedToolHostExposure {
  /** Non-empty, duplicate-free canonical actions the host deliberately binds. */
  readonly actions: readonly SharedManagedToolAction[];
}

/** One shared managed tool: the Pi schema and description plus the canonical handler. */
export interface ManagedToolDefinition {
  readonly action: SharedManagedToolAction;
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  /** Resolves to the same result/error envelope Pi returns. Never rejects for request errors. */
  invoke(invocation: ManagedToolInvocation): Promise<Record<string, unknown>>;
}

export class ExecutionToolManager {
  private registered = false;
  private commandsRegistered = false;
  /** Bumped when this manager's session retires, so in-flight human command
   * feedback is never queued after its owner session ended. */
  private ownerGeneration = 0;
  private launchAllowedExecutionTools: Set<string> | undefined;
  /** Latest sync() verdict that drives Pi activation; read only by sharedManagedTool. */
  private executionToolsResolvable = false;
  /**
   * #682 live owner scope for shared invocations. Opened when an association
   * restore completes and closed when a restore, detach, or shutdown starts.
   * The epoch stops a restore that finishes late from reopening a scope that
   * a later boundary already closed.
   */
  private sharedOwnerScope: object | undefined;
  /**
   * #781: references the most recent restore kept required but could not
   * re-establish live. They exist only to make a later save non-lossy.
   */
  private restoreRetainedAssociations: ExecutionAssociationsSnapshot | undefined;
  private sharedOwnerEpoch = 0;
  /**
   * Per-row dispatch subscription ownership, keyed by the renderer context's
   * per-row `state` object. Registry callbacks reference this owner weakly;
   * finalization releases subscriptions after detached rows are collected.
   */
  private static readonly rowUnsubscribes = new WeakMap<object, () => void>();
  private readonly controller: BackgroundExecutionController;
  /** #682 immutable trusted-host exposure; undefined for every Pi manager. */
  private readonly hostExposedTools: ReadonlySet<string> | undefined;
  private readonly input: ExecutionToolManagerInput;
  /**
   * #781: true while a persisted record's roster OMISSION must survive a save.
   * A legacy snapshot can carry no `groupRoots` field at all: that omission is
   * the only evidence that cleanup ownership was never established. Rewriting it
   * as an empty roster would let the next restore read a verified zero it has no
   * evidence for, so the omission is preserved until this runtime really owns
   * work (a live group roster) or a restore supplies one.
   */
  private restoreRosterOmitted = false;

  constructor(input: ExecutionToolManagerInput) {
    this.hostExposedTools = hostExposedToolNames(input);
    if (input.hostActivityCensus !== undefined && this.hostExposedTools === undefined) {
      throw new Error("A host activity census requires a managed tool host exposure.");
    }
    // #682: the admitted Pi executable is read and validated exactly once and
    // exists only for a trusted no-Pi host manager.
    const admittedPiCommand = admittedPiCommandOrUndefined(input.admittedPiCommand);
    if (admittedPiCommand !== undefined && (input.pi !== undefined || this.hostExposedTools === undefined)) {
      throw new Error("A host-admitted Pi executable requires a managed tool host exposure without a Pi host.");
    }
    // A host manager and its controller read the owner's input live with Pi
    // fixed absent, so a later Pi is never read and policy or catalog changes
    // still apply. Pi managers keep the caller's object exactly as before.
    // Either way the controller sees only the admitted Pi executable checked
    // above (undefined unless this is an eligible host manager), never a
    // second read of the caller's input.
    this.input = this.hostExposedTools ? hostInputWithoutPi(input, admittedPiCommand) : input;
    this.controller = new BackgroundExecutionController(
      this.hostExposedTools ? this.input : inputWithAdmittedPi(input, undefined, false),
    );
  }

  associations(): ExecutionAssociationsSnapshot {
    // #781: Pi samples this method for sidecar persistence, so it must see the
    // post-restore persistence projection — a raw live save would erase the
    // unreadable execution roots and uninstalled same-root gates the shared
    // restore classified as required. The hosted restore adapter keeps the raw
    // live snapshot for its own independent comparison.
    return this.hostExposedTools === undefined
      ? this.persistableAssociations()
      : this.controller.associations();
  }

  /**
   * #781: the snapshot a host must persist after a restore — never the raw live
   * one. A restore reports the references it could not re-establish (an
   * unreadable execution root's path, a gate the store could not install); a
   * save of the live snapshot alone would erase them, and the next start could
   * never find that work again. References the restore positively proved
   * collected are absent and stay dropped.
   */
  persistableAssociations(): ExecutionAssociationsSnapshot {
    const live = this.controller.associations();
    const merged = persistableExecutionAssociations(live, this.restoreRetainedAssociations);
    if (this.restoreRosterOmitted && (live.groupRoots?.length ?? 0) === 0) {
      // Omission is not an empty roster: drop the field rather than asserting a
      // cleanup ownership this runtime never established.
      return Object.fromEntries(
        Object.entries(merged).filter(([key]) => key !== "groupRoots"),
      ) as ExecutionAssociationsSnapshot;
    }
    return merged;
  }

  /** #682: this host owner's own activity census; undefined unless opted in. */
  activityCensus(): HostActivityCensus | undefined {
    return this.controller.hostActivityCensus();
  }

  async restoreAssociations(
    value: ExecutionAssociationsSnapshot,
    options?: BackgroundControllerRestoreOptions,
    notify?: (message: string) => void | Promise<void>,
  ): Promise<ExecutionRestoreResult | void> {
    const epoch = this.closeSharedOwnerScope();
    // A complete restore can publish a canonical adoption before returning.
    // That save must not inherit the previous owner's unresolved references.
    this.restoreRetainedAssociations = undefined;
    // #781: a record that never carried a roster stays roster-less for this
    // owner until ownership is established; a record that did carry one is free
    // to persist its (possibly empty) roster again. This is set before the
    // controller runs so a canonical adoption publishing inside this restore
    // saves this owner's roster state, never the previous owner's.
    this.restoreRosterOmitted = value.groupRoots === undefined;
    const result = await this.controller.restore(value, options, notify);
    // #781: a superseded restore is conservative for its own input, never
    // permission to retain that input in the next conversation. If a newer
    // restore crossed this manager while this one awaited, this result must not
    // reach the persistence snapshot at all.
    if (epoch !== this.sharedOwnerEpoch) return supersededExecutionRestore(value);
    // A manager that reports nothing (a `void` return) leaves every loaded
    // reference required, so the whole loaded snapshot is carried forward.
    this.restoreRetainedAssociations = unresolvedExecutionRestoreReferences(
      result === undefined ? value : result.associations,
      this.controller.associations(),
    );
    this.sharedOwnerScope = {};
    // #781: the ONE shared restore classification. Both consumers — Pi's
    // session sidecar and a hosted native managed-owner restore — read this
    // same result: `associations` is the incoming snapshot minus the
    // references this restore positively established as collected (the set a
    // later save must still reproduce), and `recovery` names what stayed
    // required. A manager that reports nothing (a `void` return) leaves every
    // loaded reference required, so an older or stubbed manager can never
    // silently authorize a dropped reference.
    return result;
  }

  /** #1337: send the notices the last restore owes its owner, once the host can deliver them. */
  deliverRestoreNotices(ready?: () => boolean): Promise<void> {
    return this.controller.deliverRestoreNotices(ready);
  }

  private closeSharedOwnerScope(): number {
    this.sharedOwnerScope = undefined;
    return ++this.sharedOwnerEpoch;
  }

  setScopedModels(models: readonly string[]): void {
    this.controller.setScopedModels(models);
  }

  setUiContext(ctx: unknown): void {
    this.controller.setUiContext(ctx);
  }

  criticalPrompt(): string | undefined {
    return this.controller.criticalPrompt();
  }

  reviewReadiness(): BackgroundReviewReadinessTask[] {
    return this.controller.reviewReadiness();
  }

  reviewActivityRevision(): number | undefined {
    return this.controller.reviewActivityRevision();
  }

  pendingReviewWakes(): readonly string[] { return this.controller.pendingReviewWakes(); }
  observeReviewWake(message: unknown): void { this.controller.observeReviewWake(message); }
  observeReviewResponse(message: unknown): void { this.controller.observeReviewResponse(message); }

  /**
   * Issue #26: dispatch one scheduled entry through the ordinary subtask
   * start path. Reuses the same parent-authorization capture as
   * /subtask-add so a scheduled run gets exactly the same tool ceiling as
   * an interactive one — no model or orchestrator launch turn is involved.
   * Throws with actionable diagnostics when dispatch is impossible; the
   * scheduler runtime reports those instead of retrying silently.
   */
  async startScheduled(
    definition: BackgroundTaskDefinition,
    kind: BackgroundTaskKind,
    workspace: string | undefined,
    options: { scheduledTaskId: string; workerResourceId?: string; reviewOverride?: ScheduledTaskReviewOverride; launchNoticeGate?: Promise<void> },
  ): Promise<BackgroundInspection> {
    const nativeInput = {
      tasks: [definition],
      ...(kind === "execute" ? {} : { kind }),
      ...(workspace !== undefined ? { workspace } : {}),
    };
    return this.controller.start(
      this.withParentTools([definition], kind),
      kind,
      workspace,
      { ...options, startCallFingerprint: toolCallFingerprint("SubtasksStart", nativeInput) },
    );
  }

  /**
   * Issue #222 (partial #215 integration): one human /subtask-submission path
   * through the shared non-model-initiated launch-notice mechanism — the same
   * delivery module, lane, bounds, redaction, and gate ordering the scheduler
   * rides; only the origin metadata differs. The gate is registered with the
   * admission so even a subtask that settles in milliseconds cannot deliver
   * an outcome before the notice naming it, and a failed notice delivery is
   * reported best-effort without turning an admitted execution into a failed
   * command result.
   */
  private async startWithSharedLaunchNotice(
    tasks: Parameters<BackgroundExecutionController["start"]>[0],
    kind: Parameters<BackgroundExecutionController["start"]>[1],
    workspace: string | undefined,
    options: { startCallFingerprint?: string },
    originIsCurrent: () => boolean,
    noticeTitle: (definition: BackgroundTaskDefinition) => string = (definition) => definition.title,
  ): Promise<BackgroundInspection> {
    const gate = launchNoticeGate();
    let inspection: BackgroundInspection;
    try {
      inspection = await this.controller.start(tasks, kind, workspace, { ...options, launchNoticeGate: gate.pending });
    } catch (error) {
      gate.resolve(); // Nothing was admitted; no notification can be gated.
      throw error;
    }
    await this.deliverSharedLaunchNotice(gate, {
      origin: "human-command",
      executionId: inspection.executionId,
      kind: inspection.kind,
      tasks: inspection.tasks.map((task) => ({ taskId: task.taskId, title: noticeTitle(task.definition) })),
    }, originIsCurrent);
    return inspection;
  }

  /** Human /subtask-add of one task into an existing group (issue #222). */
  private async addWithSharedLaunchNotice(
    executionId: string | undefined,
    tasks: Parameters<BackgroundExecutionController["add"]>[1],
    originIsCurrent: () => boolean,
  ): Promise<BackgroundInspection> {
    const gate = launchNoticeGate();
    let inspection: BackgroundInspection;
    try {
      inspection = await this.controller.add(executionId, tasks, { launchNoticeGate: gate.pending });
    } catch (error) {
      gate.resolve(); // Nothing was added; no notification can be gated.
      throw error;
    }
    const addedTaskIds = inspection.addedTaskIds ?? inspection.tasks.map((task) => task.taskId);
    const addedTasks = inspection.tasks.filter((task) => addedTaskIds.includes(task.taskId));
    await this.deliverSharedLaunchNotice(gate, {
      origin: "human-command",
      executionId: inspection.executionId,
      kind: inspection.kind,
      tasks: addedTasks.map((task) => ({ taskId: task.taskId, title: task.definition.title })),
      addedTaskIds: addedTaskIds,
    }, originIsCurrent);
    return inspection;
  }

  /**
   * Shared notice delivery for a non-model-initiated admission. Resolves the
   * gate in every outcome so result notifications can never be stranded;
   * an unavailable model channel is reported best-effort (the admission
   * itself still succeeded and its ordinary notifications stay active).
   */
  private async deliverSharedLaunchNotice(gate: LaunchNoticeGate, notice: SubtaskLaunchNotice, originIsCurrent: () => boolean): Promise<void> {
    try {
      if (!originIsCurrent()) return;
      const outcome = await deliverSubtaskLaunchNotice(this.input.pi, notice);
      if (outcome === "unavailable") {
        console.warn(`review gate: ${notice.origin === "scheduled" ? "scheduled" : "/subtask-add"} launch notice could not be delivered to the model; execution ${notice.executionId} was admitted and its ordinary notifications remain active`);
      } else if (outcome === "uncertain") {
        console.warn(`review gate: ${notice.origin === "scheduled" ? "scheduled" : "/subtask-add"} launch notice for execution ${notice.executionId} was accepted by the host but did not acknowledge within its bounded window; whether it was enqueued is UNKNOWN and it may still arrive`);
      }
    } finally {
      gate.resolve();
    }
  }

  /** Issue #26: unsettled scheduled runs of one entry (overlap detection). */
  scheduledRuns(scheduledTaskId: string): ReturnType<BackgroundExecutionController["scheduledRuns"]> {
    return this.controller.scheduledRuns(scheduledTaskId);
  }

  startLiveness(fingerprint: string): StartLiveness {
    return this.controller.startLiveness(fingerprint);
  }

  async shutdown(): Promise<void> {
    this.closeSharedOwnerScope();
    this.ownerGeneration += 1;
    await this.controller.shutdown();
  }

  async detach(): Promise<void> {
    this.closeSharedOwnerScope();
    this.ownerGeneration += 1;
    await this.controller.detach();
  }

  sync(): void {
    this.controller.syncUiPreferences();
    this.controller.refreshPool();
    const pool = resolvedWorkerResources(this.input.config);
    const agents = externalAgentCatalog(this.input.config);
    const resolvable = pool.length > 0 && pool.every(({ selection }) =>
      selection.source === "pi"
      || agents.some((agent) => agent.id === selection.id && externalAgentSupportsExecution(agent)));
    this.executionToolsResolvable = resolvable;
    if (resolvable && !this.registered) {
      this.register();
      const activeAtRegistration = activeToolSnapshot(this.input.pi);
      this.launchAllowedExecutionTools = new Set(
        activeAtRegistration?.filter((name) => EXECUTION_TOOL_NAME_LIST.includes(name as typeof EXECUTION_TOOL_NAME_LIST[number])) ?? [],
      );
    }
    if (!this.commandsRegistered) this.registerUserCommands();
    if (this.registered) {
      for (const name of EXECUTION_TOOL_NAME_LIST) {
        setToolActive(this.input.pi, name, resolvable && this.launchAllowedExecutionTools?.has(name) === true);
      }
    }
  }

  /**
   * #1266: make one owner's fresh settings read current, exactly as a Pi
   * settings save does: replace the live configuration in place and let the
   * shared pool and queue read it. Every group then follows one configuration,
   * so Start, Add, queued work, and later steps of running work agree on every
   * harness. Host exposure stays as resolved by sync(): an unusable route
   * refuses the call that needs it, and the next call can still read a fix.
   */
  private applyLiveSettings(config: ReviewGateConfig): void {
    replaceConfig(this.input.config, config);
    this.controller.refreshPool();
  }

  private commandOriginGuard(ctx: unknown): () => boolean {
    const owner = this.ownerGeneration;
    const identity = () => JSON.stringify(sessionPersistenceIdentity(ctx, this.input.cwd()));
    try {
      const origin = identity();
      return () => {
        if (owner !== this.ownerGeneration) return false;
        try { return origin === identity(); } catch { return false; }
      };
    } catch {
      // A retired native context may refuse identity reads. No notice may use
      // it, but that must not change the command's actual acceptance result.
      return () => false;
    }
  }

  /** Final runtime of a task whose failed merge had already started landing. */
  private failedMergeRuntime(executionId: string, taskId: string, instructionId: string): string | undefined {
    try {
      const task = this.controller.inspect(executionId, taskId).tasks.find((candidate) => candidate.taskId === taskId);
      const command = task?.commands.find((candidate) => candidate.instructionId === instructionId);
      return task && command?.deliveredAt ? finalRuntime(task.state, task.timing.totalMs) : undefined;
    } catch {
      // The task may belong to a session that has since been replaced.
      return undefined;
    }
  }

  private registerUserCommands(): void {
    if (!isRecord(this.input.pi) || typeof this.input.pi.registerCommand !== "function") return;
    const pi = this.input.pi;
    const register = (name: string, description: string, handler: (args: string, ctx: unknown, originIsCurrent: () => boolean) => Promise<unknown | undefined>) => {
      pi.registerCommand(name, {
        description,
        handler: async (args: string, ctx: unknown) => {
          const originIsCurrent = this.commandOriginGuard(ctx);
          try {
            const value = await handler(args, ctx, originIsCurrent);
            // #823: a call-local durability warning raises the notice to the
            // host's warning level; it never turns the result into an error.
            if (value !== undefined) {
              const warned = (Array.isArray(value) ? value : [value]).some((entry) => durabilityWarningOf(entry) !== undefined);
              await notifyUserCommand(ctx, this.input.notify, formatUserCommandResult(value), warned ? "warning" : "info");
            }
          } catch (error) {
            await notifyUserCommand(ctx, this.input.notify, `review gate: /${name} failed: ${messageOf(error)}`, "error");
          }
        },
      });
    };
    register("subtasks", "List background execute and research subtasks.", async () => this.controller.list());
    register("subtasks-view", "Toggle the live expanded execution-subtask view below the editor.", async (_args, ctx) => {
      await this.controller.toggleExpandedView(ctx);
      return undefined;
    });
    register("subtask-inspect", "Pick and inspect a background subtask; explicit IDs remain optional.", async (args, ctx) => {
      const [executionId, taskId] = words(args);
      if (executionId) return this.controller.inspectTask(executionId, taskId);
      const selected = await selectTask(this.controller, ctx, "Inspect background subtask");
      return selected ? this.controller.inspectTask(selected.executionId, selected.taskId) : undefined;
    });
    register("subtask-add", "Submit a subtask: the plain text argument is the raw instructions of one task in one new group immediately; no arguments opens the staged task form with an explicit submission step.", async (args, ctx, originIsCurrent) => {
      const trimmed = args.trim();
      // #120: no arguments opens the staged multi-field submission form
      // (new or existing group). This replaces the former pick-an-execution
      // flow, which only existed for the JSON path.
      if (!trimmed) return await this.subtaskAddForm(ctx, originIsCurrent);
      // #120 (correction): every nonblank argument is the raw task
      // instructions of exactly one task in one new default execution group —
      // including text that begins with an existing execution id, JSON-only
      // text, arrays, and prose or pasted code containing JSON. The human
      // command performs no JSON parsing or handle detection; structured
      // task submission stays on the model-facing SubtasksStart/SubtasksAdd
      // APIs, which are unchanged.
      await this.prepareCommandDispatch(ctx);
      const definition = plainTextSubtaskDefinition(trimmed);
      return await this.startWithSharedLaunchNotice(
        this.withParentTools([definition], "execute"),
        "execute",
        undefined,
        { startCallFingerprint: toolCallFingerprint("SubtasksStart", { tasks: [definition] }) },
        originIsCurrent,
        // Derive the model-only title from canonical, uncut instructions:
        // redact BEFORE the existing 80-character title bound can cut a token.
        (task) => clipPlain(redactSensitiveText(task.instructions), 80),
      );
    });
    register("subtask-steer", "Pick and steer a queued, active, or reviewing task; explicit arguments remain optional.", async (args, ctx, originIsCurrent) => {
      const explicit = args.trim().length > 0;
      let executionId: string | undefined;
      let taskId: string | undefined;
      let instruction = "";
      // Issue #309: only the interactive flow chooses a mode; explicit
      // arguments keep their established non-interrupting request unchanged.
      let interrupt: boolean | undefined;
      if (explicit) {
        let rest: string;
        [executionId, rest] = splitFirst(args);
        [taskId, instruction] = splitFirst(rest);
        if (!executionId?.startsWith("exec-") || !taskId?.startsWith("task-") || !instruction.trim()) {
          throw new Error("usage: /subtask-steer <executionId> <taskId> <instruction>; or run /subtask-steer with no arguments to pick a task and enter the instruction interactively");
        }
      } else {
        const selected = await selectTask(this.controller, ctx, "Steer background subtask", (task) => ["queued", "capturing", "running", "reviewing"].includes(task.state));
        if (!selected) return undefined;
        executionId = selected.executionId;
        taskId = selected.taskId;
        const ui = commandUi(ctx);
        if (!ui?.input && !ui?.editor) throw new Error("interactive input is unavailable; use /subtask-steer <executionId> <taskId> <instruction>");
        // Issue #309: choose interrupt-or-defer before the instruction is
        // entered. The choice maps onto the existing SubtasksSteer interrupt
        // flag; dismissing it (like dismissing the task picker or the
        // instruction field) returns before any steering or interruption.
        const selectedMode = await ui.select("Steering mode", [STEER_MODE_DEFER, STEER_MODE_INTERRUPT]);
        if (selectedMode !== STEER_MODE_DEFER && selectedMode !== STEER_MODE_INTERRUPT) return undefined;
        interrupt = selectedMode === STEER_MODE_INTERRUPT;
        // The pre-bridge steering chain preserved on non-interactive hosts:
        // the single-line input first, the editor behind a cancelled input.
        // In an interactive TUI the shared native field seam presents the
        // host's own editor instead (issue #26).
        instruction = (await editNativeTextField(ui, "Steering instruction", "", { preferInputFirst: true })) ?? "";
        if (!instruction.trim()) return undefined;
      }
      const gate = launchNoticeGate();
      const instructionId = `user-steer-${randomUUID()}`;
      try {
        const inspection = await this.controller.steer({
          executionId,
          taskId,
          instructions: instruction,
          instructionId,
          actor: "user",
          ...(interrupt === undefined ? {} : { interrupt }),
        }, { actionNoticeGate: gate.pending });
        const task = inspection.tasks.find((candidate) => candidate.taskId === taskId);
        const command = task?.commands.find((candidate) => candidate.instructionId === instructionId);
        const notice = command && task ? formatHumanSteerNotice(inspection.executionId, task.taskId, command, inspection.durabilityWarning) : undefined;
        if (notice && originIsCurrent()) {
          const outcome = await deliverSubtaskNotice(this.input.pi, notice);
          if (outcome === "unavailable") {
            console.warn("review gate: /subtask-steer notice could not be delivered to the model; the accepted request is unaffected");
          } else if (outcome === "uncertain") {
            console.warn("review gate: /subtask-steer notice was not acknowledged within its bounded window; whether it was enqueued is UNKNOWN and it may still arrive; the accepted request is unaffected");
          }
        }
        return inspection;
      } finally {
        gate.resolve();
      }
    });
    register("subtask-interrupt", "Pick a queued or active task to interrupt; explicit arguments remain optional.", async (args, ctx) => {
      let [executionId, taskId, mode] = words(args);
      if (!executionId || !taskId) {
        const selected = await selectTask(this.controller, ctx, "Interrupt background subtask", (task) => isInterruptibleTaskState(task.state));
        if (!selected) return undefined;
        executionId = selected.executionId;
        taskId = selected.taskId;
      }
      if (!mode) {
        const ui = commandUi(ctx);
        if (!ui) throw new Error("interactive selector is unavailable; use /subtask-interrupt <executionId> <taskId> <failure|merge>");
        const kind = this.controller.inspect(executionId, taskId).kind;
        // Interrupt-with-merge exists for execute tasks only: research groups
        // never land, and inplace groups (#220) hold no captured checkpoint —
        // their writes already happened in the workspace and are not rolled
        // back or gated by an interrupt.
        const options = kind === "research" || kind === "inplace"
          ? ["Interrupt as failure"]
          : ["Interrupt as failure", "Interrupt and merge checkpoint"];
        const selectedMode = await ui.select("Interrupt outcome", options);
        if (!selectedMode) return undefined;
        mode = selectedMode === "Interrupt and merge checkpoint" ? "merge" : "failure";
      }
      if (!["failure", "merge"].includes(mode)) {
        throw new Error("mode must be failure or merge");
      }
      return this.userInterruptWithFeedback(executionId, taskId, mode === "merge" ? "interrupt_with_merge" : "interrupt_as_failure");
    });
    register("subtask-force-merge", "Merge all identified work of a stopped task into main — landing its verified checkpoint or salvaging identified worker work, materializing standard conflict markers for ordinary text conflicts in the same call — then manually inspect the workspace; explicit arguments remain optional.", async (args, ctx) => {
      let [executionId, taskId, legacyMode] = words(args);
      if (!executionId || !taskId) {
        const selected = await selectTask(
          this.controller,
          ctx,
          "Force-merge execution subtask",
          (task, inspection) => inspection.kind === "execute" && Boolean(task.waveRoot) && isForceMergeCandidateTaskState(task.state),
        );
        if (!selected) return undefined;
        executionId = selected.executionId;
        taskId = selected.taskId;
      }
      // A legacy third argument ("clean" | "anyhow") is still accepted for
      // compatibility; an explicit force-merge always merges all identified
      // work, so the value no longer changes behavior.
      if (legacyMode !== undefined && legacyMode !== "clean" && legacyMode !== "anyhow") {
        throw new Error("mode must be clean or anyhow");
      }
      const instructionId = `user-force-merge-${randomUUID()}`;
      try {
        return await this.controller.forceMerge({
          executionId,
          taskId,
          mergeAnyhow: legacyMode === "anyhow",
          instructionId,
          actor: "user",
        });
      } catch (error) {
        // #228: a merge that got as far as landing was in the live view, and
        // this notice is all that reports it left.
        const runtime = this.failedMergeRuntime(executionId, taskId, instructionId);
        throw runtime ? new Error(`${messageOf(error)}\nRuntime: ${runtime}`, { cause: error }) : error;
      }
    });
    register("subtask-mark-clean", "Validate resolved conflict markers and resume queued landings.", async () => this.controller.markClean({ actor: "user" }));
    this.commandsRegistered = true;
  }

  /**
   * Issue #191: run a human /subtask-interrupt through the unchanged controller
   * path and queue model-visible feedback for it on this manager's own session
   * (non-triggering). The settlement is read from the request's own durable
   * command records after the controller returns or throws. An execute
   * interrupt_with_merge also queues the qualified intent first, so a landing
   * or conflict notification the merge triggers cannot reach the model before
   * the user's intent. Nothing is sent once this manager's session retired.
   */
  private async userInterruptWithFeedback(executionId: string, taskId: string, mode: InterruptMode): Promise<BackgroundInspection> {
    const owner = this.ownerGeneration;
    const instructionId = `user-interrupt-${randomUUID()}`;
    const send = (message: InterruptFeedbackMessage): void => {
      if (owner !== this.ownerGeneration) return;
      if (!deliverInterruptFeedback(this.input.pi, message)) {
        console.warn(`review gate: /subtask-interrupt feedback for ${taskId} could not be queued for the model; the interrupt itself is unaffected`);
      }
    };
    let target: { executionId: string; kind: BackgroundTaskKind; taskId: string; title: string; mode: InterruptMode } | undefined;
    try {
      const before = this.controller.inspect(executionId, taskId);
      const task = before.tasks.find((candidate) => candidate.taskId === taskId);
      if (task) target = { executionId: before.executionId, kind: before.kind, taskId, title: task.definition.title, mode };
    } catch {
      // Unknown targets keep the controller's own rejection and get no feedback.
    }
    if (target && target.kind === "execute" && mode === "interrupt_with_merge") send(formatUserInterruptRequestedFeedback(target));
    let requestError: string | undefined;
    // #823: the controller's own returned inspection carries this call's
    // call-local durability warning, which a fresh inspect would not. Re-inspect
    // only when the request threw and returned nothing.
    let returned: BackgroundInspection | undefined;
    try {
      returned = await this.controller.interrupt({ executionId, taskId, mode, instructionId, actor: "user" });
      return returned;
    } catch (error) {
      requestError = messageOf(error);
      throw error;
    } finally {
      if (target) {
        let settlement: ReturnType<typeof interruptSettlementOf>;
        try {
          settlement = interruptSettlementOf({
            inspection: returned ?? this.controller.inspect(target.executionId, taskId),
            taskId,
            instructionId,
            mode,
            actor: "user",
            requestError,
          });
        } catch {
          settlement = undefined;
        }
        if (settlement) send(formatUserInterruptSettlementFeedback(settlement));
      }
    }
  }

  /** #120: command submissions reuse the tool path's context wiring so scoped
   * model routing and the live indicator stay authoritative and identical. */
  private async prepareCommandDispatch(ctx: unknown): Promise<void> {
    this.controller.setUiContext(ctx);
    const models = scopedModelChoices(ctx)?.map((choice) => choice.model);
    if (models) this.controller.setScopedModels(models);
  }

  /**
   * #120: the no-argument /subtask-add staged form. Every prompt stages one
   * field and fields are kept until explicit submission; cancellation at any
   * stage (a dismissed prompt) creates neither a task nor a group, and required
   * fields are validated before anything is submitted. New groups use the
   * SubtasksStart defaults (kind chosen in the form; an omitted or blank
   * workspace resolves to the current session workspace); existing groups
   * contribute their immutable kind and target workspace, which added tasks
   * inherit without retargeting. Submission routes through the same controller
   * Start/Add behavior and role routing the model tools use.
   */
  private async subtaskAddForm(ctx: unknown, originIsCurrent: () => boolean): Promise<BackgroundInspection | undefined> {
    await this.prepareCommandDispatch(ctx);
    const ui = commandUi(ctx);
    if (!ui || (!ui.input && !ui.editor)) {
      throw new Error("interactive form is unavailable; use /subtask-add <prompt> to submit one new group");
    }
    const destination = await ui.select("Submit a subtask", [
      "Create a new execution group",
      "Add to an existing execution group",
    ]);
    if (!destination) return undefined;

    if (destination === "Add to an existing execution group") {
      const groups = this.controller.list();
      if (groups.length === 0) {
        // Fail fast before collecting task fields: there is nothing to add to.
        throw new Error("no execution groups are available");
      }
      const labels = groups.map((inspection) =>
        `${inspection.executionId} · ${inspection.kind} · workspace ${inspection.cwd} · ${inspection.activeCount} active · ${inspection.historicalCount} total`);
      const selected = await ui.select("Existing execution group", labels);
      if (!selected) return undefined;
      const target = groups[labels.indexOf(selected)];
      if (!target) return undefined;
      const task = await this.formTaskFields(ui);
      if (!task) return undefined;
      // Explicit final submission step: nothing is dispatched until the staged
      // destination/task/settings are confirmed. Cancellation creates neither
      // a task nor a group. Added tasks inherit the group's immutable kind and
      // target workspace; the form never retargets the group.
      const confirmed = await this.confirmStagedSubmission(ui, {
        destination: `existing execution group ${target.executionId}`,
        kind: target.kind,
        workspace: target.cwd,
        task,
      });
      if (!confirmed) return undefined;
      return await this.addWithSharedLaunchNotice(target.executionId, this.withParentTools([task], target.kind), originIsCurrent);
    }

    const task = await this.formTaskFields(ui);
    if (!task) return undefined;
    const kind = await ui.select("Execution kind", ["execute", "research", "inplace — write in a selected directory (no capture/landing)"]);
    if (!kind) return undefined;
    const resolvedKind = kind.startsWith("inplace") ? "inplace" : kind === "research" ? "research" : "execute";
    if (kind !== "execute" && kind !== "research" && !kind.startsWith("inplace")) throw new Error("kind must be execute, research, or inplace");
    const workspace = await this.formPrompt(ui, resolvedKind === "inplace"
      ? "In-place workspace directory (optional; leave blank to use the current session workspace)"
      : "Target workspace (optional; leave blank to use the current session workspace)");
    if (workspace === undefined) return undefined;
    const resolvedWorkspace = workspace.trim();
    // Explicit final submission step: the staged destination, kind, workspace,
    // and task fields are shown for confirmation; nothing is dispatched until
    // the user explicitly submits, and cancellation creates no group.
    const confirmed = await this.confirmStagedSubmission(ui, {
      destination: "a new execution group",
      kind: resolvedKind,
      workspace: resolvedWorkspace ? resolvedWorkspace : this.input.cwd(),
      task,
    });
    if (!confirmed) return undefined;
    const nativeInput = {
      kind: resolvedKind,
      tasks: [task],
      ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
    };
    return await this.startWithSharedLaunchNotice(
      this.withParentTools([task], resolvedKind),
      resolvedKind,
      resolvedWorkspace ? resolvedWorkspace : undefined,
      { startCallFingerprint: toolCallFingerprint("SubtasksStart", nativeInput) },
      originIsCurrent,
    );
  }

  /** #120 (correction): the explicit final submission step of the staged
   * form. The complete staged input — destination, execution kind, target
   * workspace, and task fields — is summarized for confirmation and nothing
   * is dispatched until the user explicitly submits; cancellation or
   * dismissal creates neither a task nor a group. Uses the existing
   * confirm-dialog convention and fails closed when the host does not expose
   * it, before anything is submitted. */
  private async confirmStagedSubmission(
    ui: CommandUi,
    staged: { destination: string; kind: string; workspace: string; task: BackgroundTaskDefinition },
  ): Promise<boolean> {
    if (typeof ui.confirm !== "function") {
      throw new Error("interactive confirmation is unavailable; nothing was submitted; re-run in an interactive UI");
    }
    const message = [
      `destination: ${staged.destination}`,
      `kind: ${staged.kind}`,
      `workspace: ${staged.workspace}`,
      `title: ${staged.task.title}`,
      `instructions: ${staged.task.instructions}`,
      `acceptance criteria (${staged.task.acceptanceCriteria.length}): ${staged.task.acceptanceCriteria.join("; ")}`,
      ...(staged.task.relevantContext !== undefined ? [`relevant context: ${staged.task.relevantContext}`] : []),
    ].join("\n");
    return (await ui.confirm("Submit staged subtask?", message)) === true;
  }

  /** The staged task fields shared by both destinations: a required title,
   * instructions, and one or more acceptance criteria (one per line), plus
   * optional relevant context. Returns undefined when the user dismisses a
   * prompt; throws when a required field is blank, before anything is
   * submitted. */
  private async formTaskFields(ui: CommandUi): Promise<BackgroundTaskDefinition | undefined> {
    const title = await this.formPrompt(ui, "Task title");
    if (title === undefined) return undefined;
    if (!title.trim()) throw new Error("title is required; nothing was submitted");
    const instructions = await this.formPrompt(ui, "Task instructions");
    if (instructions === undefined) return undefined;
    if (!instructions.trim()) throw new Error("instructions are required; nothing was submitted");
    const criteriaText = await this.formPrompt(ui, "Acceptance criteria (one per line)");
    if (criteriaText === undefined) return undefined;
    const acceptanceCriteria = criteriaText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    if (acceptanceCriteria.length === 0) throw new Error("at least one acceptance criterion is required; nothing was submitted");
    const contextText = await this.formPrompt(ui, "Relevant context (optional; leave blank to omit)");
    if (contextText === undefined) return undefined;
    const relevantContext = contextText.trim() ? contextText.trim() : undefined;
    const [task] = normalizeTasks([{
      title,
      instructions,
      acceptanceCriteria,
      ...(relevantContext !== undefined ? { relevantContext } : {}),
    }]);
    return task;
  }

  /** One staged form prompt through the shared extension-field seam (issue
   * #26): in an interactive TUI the host-wired native editor bridge (the
   * host's own main-prompt editor, with native path completion for leading
   * `/` tokens and never slash-command items); on other hosts the multiline
   * editor, falling back to a single-line input only when no editor is
   * available — so cancelling the available prompt (undefined) is never
   * swallowed by a fallback prompt. */
  private async formPrompt(ui: CommandUi, title: string): Promise<string | undefined> {
    return editNativeTextField(ui, title, "");
  }

  private register(): void {
    if (!isRecord(this.input.pi) || typeof this.input.pi.registerTool !== "function") return;
    for (const action of ACTIONS) {
      const name = EXECUTION_TOOL_NAMES[action];
      this.input.pi.registerTool({
        name,
        label: name,
        description: toolDescription(action),
        promptSnippet: toolPromptSnippet(action),
        promptGuidelines: SHARED_PROMPT_GUIDELINES,
        executionMode: "sequential",
        parameters: toolSchema(action),
        execute: async (toolCallId: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: unknown) => {
          const result = await this.executeAction(action, name, params, {
            toolCallId,
            host: { ctx },
            ownerScopedInputsOnly: false,
            // Pi keeps its existing identity source: the preflight-admitted raw
            // fingerprint, or the submitted params only when no resolver is wired.
            admittedFingerprint: () => this.input.submittedFingerprintFor
              ? this.input.submittedFingerprintFor(toolCallId, name)
              : toolCallFingerprint(name, params),
          });
          if (result.isError === true) this.input.onNativeToolError?.(toolCallId, name);
          return result;
        },
        renderCall: (args: unknown, theme: ThemeLike) => renderCall(name, action, args, theme),
        // #93: the canonical collapsed callback (subtask-result-collapsed.ts)
        // is the shared helper's first argument and owns every non-expanded
        // state; the expanded detail callback (subtask-result-expanded.ts) is
        // the second. The native `options.expanded` flag selects between them,
        // the native `context.args` reaches both, and the shared wrapper adds
        // the single native-style hint to both states.
        // #93: the dispatch lifecycle preparation (watcher registration via
        // the native renderer context plus the live dispatch projection) runs
        // BEFORE routing to either renderer arm, so originally-expanded rows,
        // rows expanded later, and rows that stay expanded across a dispatch
        // all observe the refreshed projection identically.
        renderResult: this.lifecycleRoutedRenderResult(action, expandableResult(
          renderSubtaskResultCollapsed,
          renderSubtaskResultExpanded,
        )),
      });
    }
    this.registered = true;
  }

  /**
   * #682: canonical managed-tool boundary for a trusted second adapter.
   * `invoke` runs the same `executeAction` as Pi registration, so validation,
   * parent-tool authorization, controller admission, results, and failure
   * shaping are not repeated anywhere.
   *
   * Assumptions:
   * - The caller is owner-side code that has already authenticated the
   *   caller. `admission` is installed by that owner when it binds the tool.
   *   Every shared action runs only the request admitted for (call id, tool name);
   *   the caller passes no params. Start persists that request's original raw
   *   identity and never rehashes the params it actually runs.
   * - The call must pass the owner's live call policy
   *   (`liveToolCallAllowed`), not merely appear in the parent catalog that
   *   `withParentTools` uses. It also stands in for Pi activation: the tool
   *   must be registered, allowed at launch, and the executor pool must be
   *   resolvable. It grants nothing beyond Pi. A no-Pi trusted host replaces
   *   only registration and launch filtering with its fixed hostExposure set.
   * - Binding needs a live owner scope, meaning restored associations with no
   *   detach or shutdown since. A definition bound in one scope is refused
   *   after that scope closes, including across a later restore.
   * - Pi-only concerns stay on the Pi path: rendering, activation, and the
   *   preflight returned-error observer. Duplicate and liveness preflight and
   *   protection audits belong to the owner admission that issues the
   *   identity.
   * - Watch returns only the arm acknowledgement. The one-shot subscription is
   *   the controller's single watch for that execution or task, shared with Pi: arming from
   *   either path replaces the other, and the same actionable events cancel
   *   it. The later checkpoint goes through the owner's existing notification
   *   delivery. This boundary adds no callback transport for it.
   * - Owner scoping for Add, Continue, Steer, Interrupt, ForceMerge, and
   *   MarkClean is the controller's own: task and execution ids resolve only
   *   within this manager's associated groups (or their authenticated
   *   archives), MarkClean clears only this controller's validated gates, and
   *   owner-transition fences and foreign-gate redaction apply as on Pi. One
   *   validated input is refused before the controller runs
   *   (sharedOwnershipRefusal): Continue's explicit reattachment bundle, which
   *   on an unknown task reaches operation adoption. The recovery engine and
   *   controller are unchanged, and all of it stays reachable through Pi.
   * - A call whose owner scope closes (restore, detach, or shutdown) while it
   *   is in flight returns a fixed stale-scope result, never the handler's:
   *   after an await the handler's success or failure shaping reads the
   *   current controller, which may already hold the next owner's work and
   *   conflict gates.
   * - Mutating actions keep Pi's actor ("model") and default their instruction
   *   id to the owner call id, so an owner retrying the same call id gets the
   *   controller's existing duplicate-instruction handling.
   */
  sharedManagedTool(action: SharedManagedToolAction, admission: ManagedToolAdmission): ManagedToolDefinition {
    if (!(SHARED_MANAGED_TOOL_ACTIONS as readonly unknown[]).includes(action)) {
      throw new Error(`${String(action)} is not a shared managed tool action.`);
    }
    if (!isRecord(admission) || typeof admission.resolveCall !== "function") {
      throw new Error("A shared managed tool requires an owner admission resolver.");
    }
    const scope = this.sharedOwnerScope;
    if (!scope) throw new Error("A shared managed tool can be bound only while its owner session is live.");
    const name = EXECUTION_TOOL_NAMES[action];
    const resolve = admission.resolveCall.bind(admission);
    return {
      action,
      name,
      description: toolDescription(action),
      parameters: toolSchema(action),
      invoke: async (invocation) => {
        const refuse = (diagnostic: string) => result(
          `${name} failed closed: ${diagnostic}; nothing was started or read.`,
          { action, diagnostic },
          true,
        );
        const refusal = this.sharedInvocationRefusal(name, scope, invocation);
        if (refusal) return refuse(refusal);
        const { toolCallId } = invocation;
        let admitted: ManagedToolAdmittedCall | undefined;
        try {
          admitted = resolve(toolCallId, name);
        } catch {
          return refuse("owner call admission could not be verified");
        }
        if (scope !== this.sharedOwnerScope) return refuse("the owner session that bound this tool is no longer live");
        if (!isRecord(admitted) || !("params" in admitted)) return refuse("no owner admission for this call and tool");
        const { params, startCallFingerprint, effectGuard: rawGuard } = admitted;
        // Owner data: read once, and a throwing accessor is refused like any
        // other invalid snapshot, never surfaced.
        let rawSettings: unknown;
        try {
          rawSettings = admitted.startSettings;
        } catch {
          return refuse("the owner Start settings snapshot is invalid or cannot be honored by this action");
        }
        let rawAddSettings: unknown;
        try {
          rawAddSettings = admitted.addSettings;
        } catch {
          return refuse("the owner Add settings snapshot is invalid or cannot be honored by this action");
        }
        let rawModelsSettings: unknown;
        try {
          rawModelsSettings = admitted.modelsSettings;
        } catch {
          return refuse("the owner Models settings snapshot is invalid or cannot be honored by this action");
        }
        let effectGuard: ControllerEffectGuard | undefined;
        if (rawGuard !== undefined) {
          let isCurrent: unknown;
          let signal: unknown;
          try {
            isCurrent = isRecord(rawGuard) ? rawGuard.isCurrent : undefined;
            signal = isRecord(rawGuard) ? rawGuard.signal : undefined;
          } catch {
            return refuse("the owner lifecycle guard is invalid or cannot be honored by this action");
          }
          if (typeof isCurrent !== "function" || !EFFECT_GUARDED_ACTIONS.includes(action)
            || (signal !== undefined && !(signal instanceof AbortSignal))) {
            return refuse("the owner lifecycle guard is invalid or cannot be honored by this action");
          }
          // Read once: later edits to the admission's object cannot swap it.
          // #682: the optional request signal travels with it unchanged, so a
          // cancelled request can also end a cancellable pre-effect wait.
          effectGuard = Object.freeze({
            isCurrent: () => Reflect.apply(isCurrent, rawGuard, []) === true,
            ...(signal === undefined ? {} : { signal: signal as AbortSignal }),
          });
        }
        let startSettings: AdmittedStartSettings | undefined;
        if (rawSettings !== undefined) {
          startSettings = action === "start" ? copyStartSettings(rawSettings) : undefined;
          if (startSettings === undefined) {
            return refuse("the owner Start settings snapshot is invalid or cannot be honored by this action");
          }
        }
        let addSettings: AdmittedStartSettings | undefined;
        if (rawAddSettings !== undefined) {
          addSettings = action === "add" ? copyStartSettings(rawAddSettings) : undefined;
          if (addSettings === undefined) {
            return refuse("the owner Add settings snapshot is invalid or cannot be honored by this action");
          }
        }
        let modelsSettings: AdmittedStartSettings | undefined;
        if (rawModelsSettings !== undefined) {
          modelsSettings = action === "models" ? copyStartSettings(rawModelsSettings) : undefined;
          if (modelsSettings === undefined) {
            return refuse("the owner Models settings snapshot is invalid or cannot be honored by this action");
          }
        }
        const handled = await this.executeAction(action, name, params, {
          toolCallId,
          admittedFingerprint: () => startCallFingerprint,
          ownerScopedInputsOnly: true,
          ...(effectGuard ? { effectGuard } : {}),
          ...(startSettings ? { startSettings } : {}),
          ...(addSettings ? { addSettings } : {}),
          ...(modelsSettings ? { modelsSettings } : {}),
        });
        // The handler's result may have been shaped from the next owner's
        // controller state; withhold it entirely once this scope has closed.
        if (scope !== this.sharedOwnerScope) {
          return result(
            `${name} failed closed: the owner session that bound this tool closed while the call was in flight, so its outcome is withheld from this session-scoped result. The call may already have changed that session's work; inspect it from its current session before retrying.`,
            { action, diagnostic: "owner session closed while the call was in flight; outcome withheld" },
            true,
          );
        }
        return handled;
      },
    };
  }

  private sharedInvocationRefusal(name: string, scope: object, invocation: ManagedToolInvocation): string | undefined {
    if (scope !== this.sharedOwnerScope) return "the owner session that bound this tool is no longer live";
    if (!isRecord(invocation) || typeof invocation.toolCallId !== "string" || invocation.toolCallId.length === 0) {
      return "missing owner-assigned call id";
    }
    // Exposure comes from exactly one source: the trusted host's fixed set, or
    // Pi registration plus the launch-active filter. Pool resolvability,
    // live call policy, admission, and owner scope apply to both.
    const exposed = this.hostExposedTools
      ? this.hostExposedTools.has(name)
      : this.registered && this.launchAllowedExecutionTools?.has(name) === true;
    if (!exposed || !this.executionToolsResolvable) {
      return `${name} is not currently exposed by this owner`;
    }
    let allowed = false;
    try {
      allowed = this.input.liveToolCallAllowed?.(name) === true;
    } catch {
      allowed = false;
    }
    return allowed ? undefined : `${name} is not allowed by this owner's live call policy`;
  }

  /**
   * #805: whether a trusted-host (native) owner can promise notification turns.
   * True, so Start/Add/Continue must not promise turns, when either
   * - the owner has no delivery transport at all (no native event sink and no
   *   fallback notifier), or
   * - its fixed exposure includes the receipt-gated SubtasksWatch while that
   *   same live policy refuses it, i.e. a configured sender is not current
   *   (read through the one predicate that also gates Watch, so the result and
   *   the tool list cannot disagree; a throw counts as unavailable).
   * Watch being absent from the exposure is not by itself proof that delivery
   * is unavailable. Pi hosts (no host exposure) are never affected.
   */
  private notificationDeliveryUnavailable(): boolean {
    if (this.hostExposedTools === undefined) return false;
    if (this.input.nativeEventSink === undefined && this.input.notify === undefined) return true;
    const watch = EXECUTION_TOOL_NAMES.watch;
    if (!this.hostExposedTools.has(watch)) return false;
    try {
      return this.input.liveToolCallAllowed?.(watch) !== true;
    } catch {
      return true;
    }
  }

  // A host without a callback cannot deliver an asynchronous capability
  // notice. Tell the caller in the launch result, beside the task handles.
  private launchResult(action: "start" | "add" | "continue", inspection: BackgroundInspection): Record<string, unknown> {
    const unavailable = this.notificationDeliveryUnavailable();
    const noChannel = unavailable || (this.hostExposedTools !== undefined && !this.input.nativeEventSink);
    const warning = noChannel && (this.input.workerMessagesEnabled?.() ?? workerMessagesEnabled(this.input.config))
      ? `SubtasksSend is unavailable for the ${action === "add" ? "newly added" : action === "continue" ? "continued" : "listed"} tasks: this parent has no active message transport.`
      : undefined;
    return backgroundResult(action, inspection, false, action === "continue" ? undefined : this.input.config, warning, unavailable);
  }

  /**
   * #93: wraps the shared expandableResult callback so Start/Add dispatch
   * lifecycle preparation runs before expansion routing:
   *
   * - Registers the rendered row once for dispatch-driven invalidation through
   *   Pi's native renderer context (`context.state` row-local guard plus
   *   `context.invalidate()`): when an actual dispatch event arrives, the row
   *   re-renders with the delivered prompt/worktree/base provenance — no extra
   *   inspection call, no expansion fetch, no polling, and no competing
   *   expansion state.
   * - Projects the controller's authoritative in-memory dispatch view into a
   *   renderer-only copy of the details (never mutating the model result) that
   *   reaches BOTH the collapsed and the expanded renderer, and refreshes
   *   `context.state.subtaskDispatchView` on every render so an expanded row
   *   never keeps a stale projection after invalidation.
   * - Every other action routes exactly as before.
   *
   * The wrapper is marked with the shared wiring marker because the shared
   * `expandableResult` mechanism remains the only expansion route underneath.
   */
  /**
   * Generic over the shared callback's native context type so the family
   * renderers' structural context (context.args et al.) flows through the
   * wrapper unchanged — no widening to `unknown` and no casts at the boundary.
   */
  private lifecycleRoutedRenderResult<TContext>(
    action: Action,
    expandable: ToolResultRenderCallback<ThemeLike, TContext>,
  ): ToolResultRenderCallback<ThemeLike, TContext> {
    const routed = (value: unknown, options: unknown, theme: ThemeLike, context?: TContext): unknown => {
      const prepared = this.prepareDispatchLifecycle(action, value, context);
      return expandable(prepared.value, options, theme, prepared.context);
    };
    (routed as unknown as Record<string, unknown>)[EXPANDABLE_RESULT_MARKER] = true;
    return routed;
  }

  /**
   * Presentation-only preparation for Start/Add rows. `context` is the native
   * renderer context of THIS row (Pi's ToolExecutionComponent passes a
   * per-row `state` object and a per-row `invalidate()` that re-runs this
   * exact renderResult); it is read structurally, never mutated beyond the
   * documented row-local keys, and returned as the same reference.
   */
  private prepareDispatchLifecycle<TContext>(
    action: Action,
    value: unknown,
    context?: TContext,
  ): { value: unknown; context?: TContext } {
    if (action !== "start" && action !== "add") return { value, context };
    const valueRecord = isRecord(value) ? value : undefined;
    const details = valueRecord && isRecord(valueRecord.details) ? valueRecord.details : undefined;
    const executionId = details && typeof details.executionId === "string" ? details.executionId : undefined;
    if (!executionId) return { value, context };
    const ctx = isRecord(context) ? context : undefined;
    const state = ctx && isRecord(ctx.state) ? ctx.state as Record<string, unknown> : undefined;
    // Subscribe this row to dispatch events for its execution. Row identity
    // is the renderer context's per-row `state` object (Pi keeps one per tool
    // row), tracked in a WeakMap of unsubscribe functions so two rows
    // rendered from the same result envelope never share or double a
    // listener. If the registry entry for this execution no longer exists
    // when the row renders again, the row re-subscribes: a card that can
    // still receive dispatch events always holds a live subscription. No
    // polling/fetching is introduced — refresh happens only when an actual
    // dispatch event fires.
    if (state) {
      const owned = ExecutionToolManager.rowUnsubscribes.get(state);
      const entryAlive = hasDispatchCardWatcher(executionId);
      if (!owned || !entryAlive) {
        if (owned) {
          try {
            owned();
          } catch {
            // A stale row subscription must never break rendering.
          }
        }
        state[DISPATCH_WATCH_STATE_KEY] = executionId;
        const invalidate = typeof ctx?.invalidate === "function" ? ctx.invalidate : undefined;
        if (invalidate) {
          rowInvalidators.set(state, invalidate);
          ExecutionToolManager.rowUnsubscribes.set(
            state,
            subscribeWeakRow(executionId, new WeakRef(state)),
          );
        }
      }
    }
    const live = this.controller.liveDispatchView(executionId);
    if (!live) return { value, context };
    if (state) state.subtaskDispatchView = live;
    return { value: { ...valueRecord, details: { ...details, dispatchView: live } }, context };
  }

  /** Canonical handler for every managed action (Pi registration and sharedManagedTool). */
  private async executeAction(action: Action, toolName: string, params: unknown, binding: ManagedHandlerBinding): Promise<Record<string, unknown>> {
    const { toolCallId } = binding;
    if (binding.host) {
      this.controller.setUiContext(binding.host.ctx);
      const models = scopedModelChoices(binding.host.ctx)?.map((choice) => choice.model);
      if (models) this.controller.setScopedModels(models);
    }
    let normalized: NormalizedInput;
    try {
      normalized = normalizeInput(action, params);
    } catch (error) {
      return result(`Invalid ${toolName} request: ${messageOf(error)}`, { diagnostic: messageOf(error) }, true);
    }
    const ownershipRefusal = binding.ownerScopedInputsOnly ? sharedOwnershipRefusal(normalized) : undefined;
    if (ownershipRefusal) {
      return result(
        `${toolName} failed closed: ${ownershipRefusal.text}`,
        { action: normalized.action, diagnostic: ownershipRefusal.diagnostic },
        true,
      );
    }
    const instructionId = normalized.instructionId ?? toolCallId;
    // #745: the controller publishes the exact attachment it resolved for a
    // ForceMerge here; the failure path below reads it instead of re-resolving
    // the request's handles (which a concurrent Add can make ambiguous).
    const forceMergeFailure: { read?: () => ForceMergeFailureContext } = {};
    try {
      switch (normalized.action) {
        case "start": {
          const kind = normalized.kind ?? "execute";
          const startCallFingerprint = binding.admittedFingerprint();
          if (!isToolCallFingerprint(startCallFingerprint)) {
            return result(
              "SubtasksStart failed closed: the submitted native call identity could not be verified; no group or tasks were created.",
              { diagnostic: "missing or invalid admitted native call identity" },
              true,
            );
          }
          const settings = binding.startSettings;
          if (settings) this.applyLiveSettings(settings.config);
          const inspection = await this.controller.start(
            this.withParentTools(normalized.tasks!, kind, settings),
            kind,
            normalized.workspace,
            {
              startCallFingerprint,
              ...(normalized.models ? { models: normalized.models } : {}),
              ...(binding.effectGuard ? { effectGuard: binding.effectGuard } : {}),
            },
          );
          return this.launchResult("start", inspection);
        }
        case "add": {
          const kind = this.controller.inspect(normalized.executionId).kind;
          const settings = binding.addSettings;
          if (settings) this.applyLiveSettings(settings.config);
          const inspection = await this.controller.add(
            normalized.executionId,
            this.withParentTools(normalized.tasks!, kind, settings),
            {
              ...(normalized.models ? { models: normalized.models } : {}),
              ...(binding.effectGuard ? { effectGuard: binding.effectGuard } : {}),
            },
          );
          return this.launchResult("add", inspection);
        }
        case "inspect": {
          // Finding 15: exact task handles also recover settled tasks whose
          // records were archived (lazily loaded and integrity-checked).
          const inspection = await this.controller.inspectTask(normalized.executionId, normalized.taskId, normalized.offset, normalized.lines, normalized.evidence, binding.effectGuard);
          return backgroundResult("inspect", inspection, false);
        }
        case "watch": {
          const rules = normalized.watchRules;
          const afterMs = normalized.afterMs;
          const subscription = this.controller.watch(normalized.executionId, afterMs, rules, normalized.taskId);
          const subject = normalized.taskId ? "that task" : "work";
          const trigger = rules
            ? afterMs === undefined
              ? "when new worker events match the requested wake_on patterns"
              : `when new worker events match the requested wake_on patterns or if ${subject} is still active after ${formatDuration(afterMs)}, whichever comes first`
            : `if ${subject} is still active after ${formatDuration(subscription.afterMs!)}`;
          const watched = subscription.taskId;
          const replacement = subscription.replaced ? ` It replaced the prior watch for this ${watched ? "task" : "execution"}.` : "";
          const cancellation = watched
            ? "An earlier completion, failure, conflict, or recovery notification for this task cancels it; other tasks do not affect it."
            : "An earlier completion, failure, conflict, or recovery notification cancels it.";
          return result(
            `SubtasksWatch armed for ${watched ? `task ${watched} in ${subscription.executionId}` : subscription.executionId}; ${trigger}, one checkpoint notification will trigger a turn.${replacement} ${cancellation} There is no need to poll while it is armed, and checking in anyway is fine. Call SubtasksWatch again after it fires to arm the next checkpoint — checkpoints on a cadence are normal supervision.`,
            { action: "watch", ...subscription },
            false,
          );
        }
        case "continue": {
          const inspection = await this.controller.continueTask({
            executionId: normalized.executionId,
            taskId: normalized.taskId,
            bundle: normalized.bundle,
            instructions: normalized.instructions!,
            instructionId,
            actor: "model",
            ...(normalized.inPlace === true ? { inPlace: true } : {}),
          }, binding.effectGuard ? { effectGuard: binding.effectGuard } : undefined);
          return this.launchResult("continue", inspection);
        }
        case "steer": {
          const targets = normalized.all === true ? "all" as const : normalized.taskIds;
          if (targets) {
            return multiSteerResult(await this.controller.steerMany({
              executionId: normalized.executionId!,
              taskIds: targets,
              instructions: normalized.instructions!,
              instructionId,
              actor: "model",
              interrupt: normalized.interrupt,
            }, binding.effectGuard ? { effectGuard: binding.effectGuard } : undefined));
          }
          const inspection = await this.controller.steer({
            executionId: normalized.executionId,
            taskId: normalized.taskId!,
            instructions: normalized.instructions!,
            instructionId,
            actor: "model",
            interrupt: normalized.interrupt,
          }, binding.effectGuard ? { effectGuard: binding.effectGuard } : undefined);
          return backgroundResult("steer", inspection, false);
        }
        case "interrupt": {
          const inspection = await this.controller.interrupt({
            executionId: normalized.executionId,
            taskId: normalized.taskId!,
            mode: normalized.interruptMode!,
            instructionId,
            actor: "model",
          }, binding.effectGuard ? { effectGuard: binding.effectGuard } : undefined);
          const settlement = interruptSettlementOf({
            inspection,
            taskId: normalized.taskId!,
            instructionId,
            mode: normalized.interruptMode!,
            actor: "model",
          });
          return backgroundResult("interrupt", inspection, false, undefined, settlement ? formatInterruptSettlementForTool(settlement) : undefined);
        }
        case "force_merge": {
          const inspection = await this.controller.forceMerge({
            executionId: normalized.executionId,
            taskId: normalized.taskId!,
            mergeAnyhow: normalized.mergeAnyhow === true,
            instructionId,
            actor: "model",
          }, {
            ...(binding.effectGuard ? { effectGuard: binding.effectGuard } : {}),
            failureContext: forceMergeFailure,
          });
          return backgroundResult("force_merge", inspection, false);
        }
        case "mark_clean": {
          // #117: the model's direct result confirms each validated landing, so
          // the controller folds the group aggregates in instead of waking.
          const cleared = await this.controller.markClean({
            actor: "model",
            ...(binding.effectGuard ? { effectGuard: binding.effectGuard } : {}),
          });
          const aggregates = (cleared.completionAggregates ?? [])
            .map((entry) => `Group aggregate for ${entry.executionId} / ${entry.taskId}:\n${entry.aggregate}`)
            .join("\n\n");
          const markCleanWarning = durabilityWarningOf(cleared);
          return result(
            [
              ...(markCleanWarning ? [formatDurabilityWarningLine(markCleanWarning)] : []),
              cleared.cleared
                ? `Conflict gate cleared for ${cleared.paths.length} path(s); each landed task's group aggregate is included below instead of a separate completion notification.`
                : "No workspace conflict gate is active.",
              aggregates,
            ].filter((part) => part.length > 0).join("\n"),
            cleared,
            false,
          );
        }
        case "models": {
          const settings = binding.modelsSettings;
          if (settings) this.applyLiveSettings(settings.config);
          const inventory = this.controller.modelInventory();
          // Off, the choices are not offered, so they are not reported either.
          return result(
            formatSubtaskModelInventory(inventory),
            inventory.enabled ? { action: "models", ...inventory } : { action: "models", enabled: false },
            false,
          );
        }
      }
    } catch (error) {
      const diagnostic = messageOf(error);
      // #673: the refusal already names the current choices, and no execution
      // was touched, so no durable state or recovery applies.
      if (error instanceof SubtaskModelRefusal) {
        return result(`${toolName} refused: ${diagnostic}`, { action: normalized.action, diagnostic, modelRefused: true }, true);
      }
      // Issue #61: evidence selector/navigation failures (a mistyped entryId, an
      // unknown callId, a malformed or expired cursor, an out-of-range index) are
      // read-only and task-scoped. They must not leak unrelated executions'
      // inventory, IDs, titles, artifact paths, diagnostic markers, or recovery
      // history; return one concise, actionable diagnostic with a bounded
      // navigation hint instead of the full group packet. Genuine failures keep
      // the full diagnostic below.
      if (isEvidenceSelectorError(error)) {
        return result(
          [
            `${toolName} failed: ${diagnostic}`,
            evidenceRecoveryHint(normalized.taskId),
          ].join("\n"),
          {
            action: normalized.action,
            diagnostic,
            executionId: normalized.executionId,
            taskId: normalized.taskId,
            evidenceSelectorError: true,
          },
          true,
        );
      }
      // Issue #626: an ordinary failure is scoped to the execution/task the
      // request actually targeted, and its historical arrays are bounded in the
      // metadata as well as the text. The durable records keep everything; the
      // existing SubtasksInspect activity (offset/lines) and evidence
      // (index/limit) reads retrieve it, so no separate browsing surface is
      // added, and unrelated executions are never replayed.
      // #745: a failed SubtasksForceMerge is scoped by the exact attachment the
      // controller resolved for it — both its durable failure snapshot and its
      // source-workspace statement. The generic resolver may legitimately fall
      // back to a named execution (unknown task) or to the sole group (omitted
      // handle), and neither is a resolved ForceMerge task: that fallback replayed
      // the named execution's conflict gate and its tasks' conflict summaries into
      // a merge that never resolved a target. A request whose merge never reached
      // task resolution therefore keeps no snapshot at all (the controller's own
      // refusal is the reported reason), and a resolved one is read for that exact
      // execution and task, never re-resolved from the request's handles — a
      // concurrent Add can make those ambiguous while the merge is in flight.
      // Every other action keeps the existing scoping.
      const forceMergeContext: ForceMergeFailureContext | undefined = normalized.action === "force_merge"
        ? forceMergeFailure.read?.() ?? { resolved: false, reason: diagnostic }
        : undefined;
      const target: FailureTarget = forceMergeContext === undefined
        ? resolveFailureTarget(this.controller, normalized)
        : forceMergeContext.resolved
          ? forceMergeSnapshotTarget(this.controller, forceMergeContext)
          : { resolved: false, reason: `the force-merge target is unresolved: ${forceMergeContext.reason}` };
      // #745: the conflict statement follows the same captured resolution. The
      // session-wide prompt otherwise attached another execution's conflicted
      // paths and its resolution instruction to a merge that never resolved a
      // target; a resolved target sees only this session's gates blocking its
      // workspace. The controller's real blocking error stays in the diagnostic
      // above, and SubtasksMarkClean keeps validating every owned gate.
      const conflictPrompt = forceMergeContext === undefined
        ? this.controller.criticalPrompt()
        : forceMergeContext.resolved
          ? forceMergeContext.conflictPrompt
          : undefined;
      // #834: a failed ForceMerge is advised from that same captured resolution,
      // never from the diagnostic's wording. A refusal caused only by another
      // session's gate says to retry once that gate is cleared, and this session
      // can neither resolve those files nor clear that gate; the resolved
      // target's scoped conflict prompt is the only evidence that this session
      // owns a conflict to resolve. Every other action keeps the existing
      // diagnostic-text heuristic unchanged.
      const recovery = recoveryFor(normalized.action, diagnostic, Boolean(conflictPrompt));
      const sourceWorkspace = conflictPrompt
        ? { disposition: "conflicted", instruction: conflictPrompt }
        : { disposition: "unchanged_or_independently_landed", instruction: "Inspect task-specific landing state before claiming changes are in main." };
      // Issue #191: an interrupt_with_merge whose merge threw still reports the
      // truthful stop settlement of this exact request beside the failure. It is
      // computed from the owning inspection BEFORE the bounded failure projection
      // below, so the settlement sees this request's full command and interrupt
      // activity rather than the projected tail.
      const interruptSettlement = target.resolved && normalized.action === "interrupt" && normalized.taskId
        ? interruptSettlementOf({
          inspection: target.inspection,
          taskId: normalized.taskId,
          instructionId,
          mode: normalized.interruptMode!,
          actor: "model",
          requestError: diagnostic,
        })
        : undefined;
      const snapshot = target.resolved ? projectFailureSnapshot(target.inspection, instructionId) : undefined;
      const failureSummary = [
        `${toolName} failed: ${diagnostic}`,
        ...(interruptSettlement ? [formatInterruptSettlementForTool(interruptSettlement)] : []),
        `Source workspace: ${sourceWorkspace.disposition}. ${sourceWorkspace.instruction}`,
        ...(target.resolved ? failureLandingWarningLines(target.inspection) : []),
        "Recovery guidance:",
        ...recovery.map((item) => `- ${item.action}: ${item.instruction}`),
        ...(target.resolved
          ? [
            ...(target.note ? [`Note: ${target.note}`] : []),
            ...failureScopeLines(target, snapshot!),
            formatInspectionForModel(`Durable execution state for ${target.executionId} (scoped to this request's target):`, snapshot!.inspection, true, normalized.action === "inspect", normalized.action === "interrupt" || normalized.action === "force_merge"),
          ]
          : [`No scoped durable snapshot: ${target.reason}. A failure never replays unrelated executions; retry with the exact executionId${normalized.taskId ? ` and taskId ${normalized.taskId}` : ""} returned by SubtasksStart/SubtasksAdd, or inspect a known taskId for its durable record.`]),
      ].join("\n");
      return result(failureSummary, {
        action: normalized.action,
        diagnostic,
        executionId: normalized.executionId,
        taskId: normalized.taskId,
        recovery,
        executions: snapshot ? [snapshot.inspection] : [],
        sourceWorkspace,
        failureScope: describeFailureScope(target, snapshot),
      }, true);
    }
  }

  private withParentTools(
    tasks: BackgroundTaskDefinition[],
    kind: BackgroundTaskKind,
    settings?: AdmittedStartSettings,
  ): BackgroundTaskDefinition[] {
    // #682: an owner without a Pi registry supplies the parent ceiling with
    // the call; every other caller reads it live.
    const config = this.input.config;
    const allowedTools = settings ? [...settings.authorizedTools] : this.input.authorizedTools?.() ?? activeToolSnapshot(this.input.pi);
    if (!allowedTools) {
      throw new Error(`${kind === "research" ? "Research" : kind === "inplace" ? "In-place" : "Execution"} requires an authoritative parent active-tool snapshot; the current Pi host did not provide one.`);
    }
    // Issue #434: the executor deny list governs NEW execute/in-place
    // admissions only. It is read live at this single durable admission
    // boundary — the shared path behind model Start/Add, /subtask-add and its
    // staged form, and scheduled dispatch — so new tasks in an existing group
    // are covered too, not merely newly created groups. Already-admitted,
    // running, and continuing tasks keep their captured catalog untouched, and
    // the worker never re-reads deny preferences. Research is deliberately not
    // filtered: no executor-deny controls exist for that role.
    const executorDenied = new Set(config.tools?.executorDeny ?? []);
    // #73: GitRead is a research-role capability. Research children inherit it
    // through the read-only intersection (and its conservative initial-active
    // subset) whenever the parent authorization carries it; execute children
    // never carry it in the durable allowed ceiling or initial set, and an
    // explicit child catalog naming it for an execute task fails closed at
    // subset validation below.
    // #220: inplace children additionally lose every Subtasks*-prefixed
    // delegation control — the parent's other authorized capabilities stay
    // intact, but an in-place worker cannot launch recursive subtasks.
    // #421: the parent authority is the live registry, already narrowed to
    // shells the host genuinely supports (an unsupported native `powershell`
    // builtin never reaches it). Every authorized shell keeps historical
    // parity in the child ceiling and the conservative initial subset.
    const childTools = (kind === "research"
      ? researchToolIntersection(allowedTools)
      : (kind === "inplace"
        ? allowedTools.filter((tool) => tool !== GIT_READ_TOOL_NAME && !tool.startsWith("Subtasks"))
        : allowedTools.filter((tool) => tool !== GIT_READ_TOOL_NAME)))
      // The hosted parent may have SessionSpawn/SessionHosts and (#1020)
      // SessionPeers/SessionSend, but none is ever part of any delegated
      // executor ceiling, including research, execute, and in-place catalogs:
      // each depends on the parent's own authenticated host capability, and
      // peer messaging is permanently reserved for top-level sessions.
      .filter((tool) => tool !== SESSION_SPAWN_TOOL_NAME && tool !== SESSION_HOSTS_TOOL_NAME
        && !(SESSION_PEER_TOOL_NAMES as readonly string[]).includes(tool))
      // Issue #434: executor-only denials apply to every NEW execute/in-place
      // ceiling, after the role/ceiling filters and never to research.
      .filter((tool) => kind === "research" || !executorDenied.has(tool));
    return tasks.map((task) => {
      // Validate any supplied contract, but preserve only an explicitly named
      // initial set. The authoritative parent snapshot always determines the
      // allowed ceiling; a supplied catalog is not an activation request.
      resolveExecutorToolCatalog(task);
      const explicitInitial = task.executorToolCatalog?.initialActiveTools;
      const catalog = createExecutorToolCatalog(
        childTools,
        explicitInitial ?? (deferredPiToolsEnabled(config)
          ? defaultExecutorInitialActiveTools(childTools)
          : childTools),
        kind === "research" || settings?.launchToolRule === undefined
          ? undefined
          : childLaunchToolRule(
            settings.launchToolRule,
            allowedTools,
            childTools,
            executorDenied,
            explicitInitial !== undefined ? "none" : deferredPiToolsEnabled(config) ? "conservative" : "all",
          ),
      );
      // Build the durable definition from known fields only: stale pre-cutover
      // keys on a supplied input never enter a new record.
      const definition: BackgroundTaskDefinition = {
        title: task.title,
        instructions: task.instructions,
        acceptanceCriteria: [...task.acceptanceCriteria],
        ...(task.relevantContext !== undefined ? { relevantContext: task.relevantContext } : {}),
        backgroundKind: kind,
        ...(task.authoritativeUpdates
          ? { authoritativeUpdates: task.authoritativeUpdates.map((item) => ({ ...item })) }
          : {}),
      };
      assignExecutorToolCatalog(definition, catalog);
      return definition;
    });
  }
}

/**
 * #1208: narrow an owner's launch tool rule to one execute/in-place child.
 * Everything the role filters and the executor deny list removed from the
 * exact ceiling is withheld here too, so a denied name stays denied whether
 * the parent could list it or not. Research never receives a rule: its
 * read-only policy admits no MCP, codemode, or unknown extension tool.
 */
function childLaunchToolRule(
  rule: LaunchToolRule,
  parentTools: readonly string[],
  childTools: readonly string[],
  executorDenied: ReadonlySet<string>,
  activation: "all" | "conservative" | "none",
): ExecutorLaunchToolRule {
  const exact = new Set(childTools);
  const narrowed: LaunchToolRule = {
    ...rule,
    withheld: [...new Set([...rule.withheld, ...parentTools.filter((tool) => !exact.has(tool)), ...executorDenied])],
  };
  return {
    ...narrowed,
    initialActive: activation === "all"
      ? "all"
      : activation === "none"
        ? []
        : DEFAULT_EXECUTOR_INITIAL_TOOL_ORDER.filter((name) => !exact.has(name) && launchToolRulePermits(narrowed, name)),
  };
}

/**
 * The research role allow policy. Also the planning-mode visibility policy at
 * the top level (plus read-only subtask observation controls): anything not on
 * this list is write-capable or execution control and stays out of plan/research.
 *
 * #73: GitRead is the structured read-only Git-history tool. It enters the
 * research intersection (and, through DEFAULT_EXECUTOR_INITIAL_TOOL_ORDER, the
 * conservative initial-active subset) so Pi research workers have it active
 * from the first request; execute-kind catalogs exclude it in withParentTools.
 *
 * #224: `codemode` is deliberately not a policy entry: research workers run
 * without the script transport even when the parent ceiling or an explicit
 * user tool list carries it. The intersection below denies it on every
 * research task in both deferred settings. #724 adds stock `codemode` to the
 * ordinary startup selection only for eligible write-enabled sessions.
 */
export const RESEARCH_ALLOWED_TOOLS = new Set([
  "read", "grep", "glob", "find", "ls", GIT_READ_TOOL_NAME, "WebFetch", "WebSearch", "BrowserExtract",
  // Research may use bounded diagnostics and observational hover, but
  // consequential click/form authority never enters the read-only role policy.
  "BrowserOpen", "BrowserNavigate", "BrowserSnapshot", "BrowserConsole", "BrowserNetwork", "BrowserInspect", "BrowserScreenshot",
  "BrowserScroll", "BrowserHover", "BrowserWait", "BrowserHistory", "BrowserTabs", "BrowserClose",
]);

function researchToolIntersection(parent: string[]): string[] {
  return parent.filter((tool) => RESEARCH_ALLOWED_TOOLS.has(tool));
}

function taskSchema(): Record<string, unknown> {
  const task = {
    type: "object",
    additionalProperties: false,
    required: ["title", "instructions", "acceptanceCriteria"],
    properties: {
      title: { type: "string", minLength: 1 },
      instructions: { type: "string", minLength: 1 },
      acceptanceCriteria: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      relevantContext: { type: "string" },
      model: {
        type: "string",
        minLength: 1,
        description: "Optional. Start this task on exactly this model, named as SubtasksModels lists it. If it cannot start now, the whole call is refused and nothing starts or queues. Omit it to follow the configured priority order and queue when full. Refused while the user has model selection turned off.",
      },
    },
  };
  return task;
}

function toolSchema(action: Action): Record<string, unknown> {
  const executionId = { type: "string", minLength: 1, description: "Stable execution handle returned by SubtasksStart, SubtasksAdd, or SubtasksInspect." };
  const taskId = { type: "string", minLength: 1, description: "Stable task handle. May be omitted only when the execution contains exactly one task." };
  const inspectTaskId = { type: "string", minLength: 1, description: "Stable task handle. Required for inspection, even for single-task executions; use a handle returned by SubtasksStart/SubtasksAdd or shown in prior results." };
  const tasks = { type: "array", minItems: 1, maxItems: MAX_TASKS_PER_SUBMISSION, items: taskSchema(), description: `One to ${MAX_TASKS_PER_SUBMISSION} bounded task definitions for the selected group kind.` };
  const instructions = { type: "string", minLength: 1, description: "New authoritative direction for this operation." };
  const instructionId = { type: "string", minLength: 1, description: "Optional caller-provided idempotency handle." };
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  switch (action) {
    case "start":
      properties.kind = {
        type: "string",
        enum: ["execute", "research", "inplace"],
        description: "execute produces reviewed workspace changes that land; research is read-only and returns a report; inplace (#220) runs a write-capable worker directly in the selected workspace (any existing directory, Git or not) with no capture or landing — writes stay where performed, it cannot launch subtasks, and its own reviewer reports on the recorded workspace delta without gating or undoing anything. Defaults to execute.",
      };
      // #25: no minLength — an empty or whitespace-only string is a valid
      // input that normalizes to "omitted" (parent session's working directory).
      properties.workspace = {
        type: "string",
        description: "Optional existing directory (an explicitly authorized development checkout or Git worktree) that the group captures from and lands into. Omitted or blank uses the parent session's working directory. A leading ~ or ~/... expands against the user's home; other relative paths resolve against the parent session's working directory. Resolved once at start; SubtasksAdd inherits it and steering never changes it.",
      };
      properties.tasks = tasks;
      required.push("tasks");
      break;
    case "add":
      properties.executionId = executionId;
      properties.tasks = tasks;
      required.push("tasks");
      break;
    case "inspect":
      properties.executionId = executionId;
      properties.taskId = inspectTaskId;
      properties.offset = { type: "integer", minimum: 0, description: "Absolute activity offset for detailed inspection. Mutually exclusive with evidence." };
      properties.lines = { type: "integer", minimum: 1, maximum: 500, description: "Activity lines to return, up to 500. Mutually exclusive with evidence." };
      properties.evidence = {
        type: "object",
        additionalProperties: false,
        properties: {
          find: { type: "string", minLength: 1, description: "Case-insensitive search across the task's indexed executor evidence (tool calls/results, process outcomes, worker claims, reviewer findings). Returns bounded snippets; continue with entryId deep reads." },
          index: { type: "integer", minimum: 0, description: "Start position for a ranged evidence read (within the filtered sequence when filter is set)." },
          limit: { type: "integer", minimum: 1, maximum: EVIDENCE_LIMIT_MAX, description: `Entries per evidence read, up to ${EVIDENCE_LIMIT_MAX}.` },
          cursor: { type: "string", minLength: 1, description: "Opaque cursor from a prior unfiltered evidence read; returns only newer entries. Expired, replaced, or ambiguous cursors are rejected explicitly." },
          callId: { type: "string", minLength: 1, description: "Read one tool call and its linked result by pairing id (in-flight calls report no observed result)." },
          filter: { type: "string", enum: [...EVIDENCE_FILTERS], description: "Restrict evidence navigation to one category." },
          entryId: { type: "string", minLength: 1, description: "Deep-read one evidence entry's retained content in bounded chunks (continue with chunkIndex)." },
          chunkIndex: { type: "integer", minimum: 0, description: "Chunk number for an entryId deep read." },
        },
        description: "Bounded read-only navigation over the task's durable executor evidence. Mutually exclusive with offset/lines. Streams are observed data; worker claims never imply verification.",
      };
      required.push("taskId");
      break;
    case "watch":
      properties.executionId = { ...executionId, description: `${executionId.description} Watches the whole execution, unless taskId is also given. Required when taskId is omitted.` };
      properties.taskId = { ...taskId, description: "Optional stable task handle. Watches only this task; its execution is found from the handle. If executionId is also given, the task must belong to it." };
      properties.after = {
        type: "string",
        minLength: 1,
        description: "Optional one-shot delay such as 30s, 15m, or 2h. Allowed range: 1 second through 7 days. Required when wake_on is omitted; may be combined with wake_on, and whichever fires first wins.",
      };
      properties.wake_on = {
        type: "object",
        additionalProperties: false,
        required: ["match"],
        properties: {
          match: {
            oneOf: [
              { type: "string", minLength: 1, maxLength: MAX_PATTERN_CHARS },
              {
                type: "array",
                minItems: 1,
                maxItems: MAX_WAKE_PATTERNS,
                items: { type: "string", minLength: 1, maxLength: MAX_PATTERN_CHARS },
              },
            ],
            description: `Non-empty regex or literal patterns for new worker events; at most ${MAX_WAKE_PATTERNS} patterns of at most ${MAX_PATTERN_CHARS} characters each.`,
          },
          sources: {
            type: "array",
            minItems: 1,
            maxItems: WATCH_SOURCES.length,
            uniqueItems: true,
            items: { type: "string", enum: [...WATCH_SOURCES] },
            description: "Optional new-event sources to match: tool_call, tool_result, or message. Omitted means all three.",
          },
        },
        description: "Optional live event triggers for new worker activity. May be used alone or alongside after.",
      };
      break;
    case "continue":
      properties.executionId = executionId;
      properties.taskId = taskId;
      properties.bundle = reattachmentSchema();
      properties.instructions = instructions;
      properties.instructionId = instructionId;
      properties.inPlace = {
        type: "boolean",
        description: "Optional, execute tasks only. When true, continue a stopped task that has no verified checkpoint (for example after checkpoint staging failed) in exactly its retained managed worktree, without recreating, resetting, or cleaning it. Refused when the folder is missing or unsafe, a writer may be live, landing recovery or a conflict gate is outstanding, or the task failed critically for a reason other than checkpointing. A changed successful result still needs a verified candidate, configured subtask review if enabled, and ordinary landing gates. Omitted or false keeps strict checkpoint-verified continuation.",
      };
      required.push("instructions");
      break;
    case "steer":
      properties.executionId = executionId;
      properties.taskId = taskId;
      properties.taskIds = {
        type: "array",
        minItems: 1,
        maxItems: MAX_STEER_TARGETS,
        items: { type: "string", minLength: 1 },
        description: "Steer these tasks of the execution with the same instructions. Requires executionId; cannot be combined with taskId or all. An unknown handle refuses the whole call before anything is sent. Otherwise each task is steered independently, finished or stopped tasks are skipped, and the result lists every task's own status.",
      };
      properties.all = {
        type: "boolean",
        description: "When true, steer every task the execution holds now with the same instructions; tasks added later are not included. Requires executionId; cannot be combined with taskId or taskIds. Finished or stopped tasks are skipped and listed.",
      };
      properties.instructions = instructions;
      properties.instructionId = instructionId;
      properties.interrupt = {
        type: "boolean",
        description: "Optional. When true, interrupt each steered task's active executor turn before delivering the instructions to the same task and workspace. Omitted or false preserves normal steering. This never cancels, lands, or terminates a task; an adapter that cannot interrupt an in-flight turn reports a concrete unsupported status.",
      };
      required.push("instructions");
      break;
    case "interrupt":
      properties.executionId = executionId;
      properties.taskId = taskId;
      properties.interruptMode = {
        type: "string",
        enum: ["interrupt_as_failure", "interrupt_with_merge"],
        description: "interrupt_as_failure stops without landing. interrupt_with_merge mechanically attempts to land a stopped checkpoint only when explicitly requested; it does not guarantee the requested changes are present or correct, and the main workspace must always be inspected afterward.",
      };
      properties.instructionId = instructionId;
      required.push("interruptMode");
      break;
    case "force_merge":
      properties.executionId = executionId;
      properties.taskId = taskId;
      properties.mergeAnyhow = { type: "boolean", description: "Retained for caller compatibility; it no longer changes behavior. An explicit force-merge always merges all identified work in one call: clean paths apply and ordinary text conflicts materialize standard diff3 markers that are then resolved and cleared with SubtasksMarkClean. Every force-merge attempt requires manual workspace inspection afterward." };
      properties.instructionId = instructionId;
      break;
    case "mark_clean":
    case "models":
      break;
  }
  return {
    type: "object",
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {}),
    properties,
  };
}

function reattachmentSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["version", "operationId", "waveId", "taskId", "waveRoot", "expectedRevision"],
    properties: {
      version: { type: "integer", enum: [1] },
      operationId: { type: "string", minLength: 1 },
      waveId: { type: "string", minLength: 1 },
      taskId: { type: "string", minLength: 1 },
      waveRoot: { type: "string", minLength: 1 },
      expectedRevision: { type: "integer", minimum: 0 },
    },
  };
}

function normalizeInput(action: Action, value: unknown): NormalizedInput {
  if (!isRecord(value)) throw new Error("request must be an object");
  const normalized: NormalizedInput = {
    action,
    executionId: optionalString(value.executionId, "executionId"),
    taskId: optionalString(value.taskId, "taskId"),
    instructions: optionalString(value.instructions, "instructions"),
    instructionId: optionalString(value.instructionId, "instructionId"),
    offset: optionalInteger(value.offset, "offset", 0, Number.MAX_SAFE_INTEGER),
    lines: optionalInteger(value.lines, "lines", 1, 500),
  };
  if (value.after !== undefined) {
    if (typeof value.after !== "string") throw new Error("after must be a duration string such as 30s, 15m, or 2h");
    const afterMs = parseDuration(value.after);
    if (afterMs === null || afterMs < 1_000 || afterMs > 7 * 24 * 60 * 60 * 1000) {
      throw new Error("after must be a duration from 1s through 168h");
    }
    normalized.afterMs = afterMs;
  }
  if (action === "watch" && value.wake_on !== undefined) {
    normalized.watchRules = normalizeWatchRules(value.wake_on);
  }
  if (value.kind !== undefined) {
    if (value.kind !== "execute" && value.kind !== "research" && value.kind !== "inplace") throw new Error("kind must be execute, research, or inplace");
    normalized.kind = value.kind;
  }
  if (value.workspace !== undefined) {
    // #25: start-only explicit execution target; a blank string is the same
    // as omitting it (parent session working directory).
    if (typeof value.workspace !== "string") throw new Error("workspace must be a string");
    const workspace = value.workspace.trim();
    if (workspace !== "") normalized.workspace = workspace;
  }
  if (value.bundle !== undefined) normalized.bundle = normalizeBundle(value.bundle);
  if (value.tasks !== undefined) {
    normalized.tasks = normalizeTasks(value.tasks);
    const models = (value.tasks as Array<Record<string, unknown>>)
      .map((task, index) => optionalString(task.model, `tasks[${index}].model`));
    if (models.some((model) => model !== undefined)) normalized.models = models;
  }
  if (value.interruptMode !== undefined) {
    if (value.interruptMode !== "interrupt_as_failure" && value.interruptMode !== "interrupt_with_merge") throw new Error("invalid interruptMode");
    normalized.interruptMode = value.interruptMode;
  }
  if (value.mergeAnyhow !== undefined) {
    if (typeof value.mergeAnyhow !== "boolean") throw new Error("mergeAnyhow must be boolean");
    normalized.mergeAnyhow = value.mergeAnyhow;
  }
  if (value.interrupt !== undefined) {
    if (typeof value.interrupt !== "boolean") throw new Error("interrupt must be boolean");
    normalized.interrupt = value.interrupt;
  }
  if (value.taskIds !== undefined) {
    if (!Array.isArray(value.taskIds) || value.taskIds.length < 1 || value.taskIds.length > MAX_STEER_TARGETS) {
      throw new Error(`taskIds must contain 1..${MAX_STEER_TARGETS} task handles`);
    }
    normalized.taskIds = value.taskIds.map((taskId, index) => requiredString(taskId, `taskIds[${index}]`));
  }
  if (value.all !== undefined) {
    if (typeof value.all !== "boolean") throw new Error("all must be boolean");
    normalized.all = value.all;
  }
  if (value.inPlace !== undefined) {
    if (typeof value.inPlace !== "boolean") throw new Error("inPlace must be boolean");
    normalized.inPlace = value.inPlace;
  }
  if (value.evidence !== undefined) {
    normalized.evidence = normalizeEvidenceSelector(value.evidence);
    if (normalized.offset !== undefined || normalized.lines !== undefined) {
      throw new Error("evidence navigation is mutually exclusive with offset/lines activity paging");
    }
  }
  const allowed = allowedKeys(action);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`${key} is not valid for action ${action}`);
  if ((action === "start" || action === "add") && !normalized.tasks) throw new Error(`${action} requires tasks`);
  if ((action === "continue" || action === "steer") && !normalized.instructions) throw new Error(`${action} requires instructions`);
  if ((action === "steer" || action === "interrupt" || action === "force_merge") && !normalized.executionId && !normalized.taskId) {
    throw new Error(`${action} requires executionId or taskId`);
  }
  if (normalized.taskIds || normalized.all) {
    if ([normalized.taskId, normalized.taskIds, normalized.all || undefined].filter((target) => target !== undefined).length > 1) {
      throw new Error("taskId, taskIds, and all: true are mutually exclusive; choose one way to name the steering targets");
    }
    if (!normalized.executionId) throw new Error("taskIds and all: true require executionId");
  }
  if (action === "interrupt" && !normalized.interruptMode) throw new Error("interrupt requires interruptMode");
  if (action === "watch" && ((!normalized.executionId && !normalized.taskId) || (normalized.afterMs === undefined && normalized.watchRules === undefined))) {
    throw new Error("watch requires executionId or taskId, and after or wake_on");
  }
  if (action === "inspect" && !normalized.taskId) {
    throw new Error("inspect requires an explicit taskId; use a stable task handle returned by SubtasksStart/SubtasksAdd or shown in prior inspection results");
  }
  return normalized;
}

function normalizeWatchRules(value: unknown): WatchRules {
  if (!isRecord(value)) throw new Error("wake_on must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "match" && key !== "sources") throw new Error(`wake_on.${key} is not valid`);
  }
  const rawPatterns = typeof value.match === "string" ? [value.match] : value.match;
  if (!Array.isArray(rawPatterns) || rawPatterns.length < 1 || rawPatterns.length > MAX_WAKE_PATTERNS) {
    throw new Error(`wake_on.match must contain 1..${MAX_WAKE_PATTERNS} patterns`);
  }
  const patterns: string[] = [];
  for (let index = 0; index < rawPatterns.length; index += 1) {
    const pattern = rawPatterns[index];
    if (typeof pattern !== "string" || !pattern.trim() || pattern.length > MAX_PATTERN_CHARS) {
      throw new Error(`wake_on.match[${index}] must be a non-empty string of at most ${MAX_PATTERN_CHARS} characters`);
    }
    patterns.push(pattern);
  }
  const rules: WatchRules = { match: patterns };
  if (value.sources !== undefined) {
    if (!Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > WATCH_SOURCES.length) {
      throw new Error(`wake_on.sources must contain 1..${WATCH_SOURCES.length} source(s)`);
    }
    const sources: WatchSource[] = [];
    const seen = new Set<WatchSource>();
    for (let index = 0; index < value.sources.length; index += 1) {
      const source = value.sources[index];
      if (source !== "tool_call" && source !== "tool_result" && source !== "message") {
        throw new Error("wake_on.sources entries must be tool_call, tool_result, or message");
      }
      if (seen.has(source)) throw new Error("wake_on.sources entries must be unique");
      seen.add(source);
      sources.push(source);
    }
    rules.sources = sources;
  }
  return rules;
}

/**
 * #682: the validated input the shared boundary refuses; Pi admits it
 * unchanged. An explicit reattachment bundle carries no durable proof that its
 * operation belongs to this owner, so adopting it could take over another
 * owner's work.
 */
function sharedOwnershipRefusal(normalized: NormalizedInput): { text: string; diagnostic: string } | undefined {
  if (normalized.bundle) {
    return {
      text: "an explicit reattachment bundle is not admitted through the shared managed boundary, because an authorized call does not prove the bundle's operation belongs to this owner; nothing was continued, adopted, or changed. Continue a task this owner already holds by its executionId and taskId without a bundle.",
      diagnostic: "explicit reattachment bundle refused at the shared managed boundary",
    };
  }
  return undefined;
}

function allowedKeys(action: Action): Set<string> {
  switch (action) {
    case "start": return new Set(["kind", "tasks", "workspace"]);
    case "add": return new Set(["executionId", "tasks"]);
    case "inspect": return new Set(["executionId", "taskId", "offset", "lines", "evidence"]);
    case "watch": return new Set(["executionId", "taskId", "after", "wake_on"]);
    case "continue": return new Set(["executionId", "taskId", "bundle", "instructions", "instructionId", "inPlace"]);
    case "steer": return new Set(["executionId", "taskId", "taskIds", "all", "instructions", "instructionId", "interrupt"]);
    case "interrupt": return new Set(["executionId", "taskId", "interruptMode", "instructionId"]);
    case "force_merge": return new Set(["executionId", "taskId", "mergeAnyhow", "instructionId"]);
    case "mark_clean":
    case "models": return new Set();
  }
}

function normalizeEvidenceSelector(value: unknown): SubtaskEvidenceSelector {
  if (!isRecord(value)) throw new Error("evidence must be an object");
  const allowed = new Set(["find", "index", "limit", "cursor", "callId", "filter", "entryId", "chunkIndex"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`evidence.${key} is not a valid evidence navigation field`);
  }
  const selector: SubtaskEvidenceSelector = {};
  for (const name of ["find", "cursor", "callId", "entryId"] as const) {
    const fieldValue = value[name];
    if (fieldValue === undefined) continue;
    if (typeof fieldValue !== "string" || fieldValue.length === 0) throw new Error(`evidence.${name} must be a non-empty string`);
    selector[name] = fieldValue;
  }
  if (value.filter !== undefined) {
    if (!EVIDENCE_FILTERS.includes(value.filter)) throw new Error(`evidence.filter must be one of: ${EVIDENCE_FILTERS.join(", ")}`);
    selector.filter = value.filter;
  }
  if (value.index !== undefined) selector.index = optionalInteger(value.index, "evidence.index", 0, Number.MAX_SAFE_INTEGER)!;
  if (value.limit !== undefined) selector.limit = optionalInteger(value.limit, "evidence.limit", 1, EVIDENCE_LIMIT_MAX)!;
  if (value.chunkIndex !== undefined) selector.chunkIndex = optionalInteger(value.chunkIndex, "evidence.chunkIndex", 0, Number.MAX_SAFE_INTEGER)!;
  const exclusiveModes = [selector.find, selector.cursor, selector.callId].filter((field) => field !== undefined).length;
  if (selector.entryId && exclusiveModes > 0) throw new Error("evidence.entryId cannot be combined with find/cursor/callId");
  if (exclusiveModes > 1) throw new Error("evidence.find, evidence.cursor, and evidence.callId are mutually exclusive");
  return selector;
}

function normalizeTasks(value: unknown): BackgroundTaskDefinition[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TASKS_PER_SUBMISSION) {
    throw new Error(`tasks must contain 1..${MAX_TASKS_PER_SUBMISSION} items`);
  }
  return value.map((candidate, index) => {
    if (!isRecord(candidate)) throw new Error(`tasks[${index}] must be an object`);
    for (const key of Object.keys(candidate)) {
      if (!["title", "instructions", "acceptanceCriteria", "relevantContext", "model"].includes(key)) {
        throw new Error(`unsupported tasks[${index}] key ${key}`);
      }
    }
    const title = requiredString(candidate.title, `tasks[${index}].title`);
    const instructions = requiredString(candidate.instructions, `tasks[${index}].instructions`);
    if (!Array.isArray(candidate.acceptanceCriteria) || candidate.acceptanceCriteria.length === 0) throw new Error(`tasks[${index}].acceptanceCriteria is required`);
    const acceptanceCriteria = candidate.acceptanceCriteria.map((entry, criterion) => requiredString(entry, `tasks[${index}].acceptanceCriteria[${criterion}]`));
    const relevantContext = optionalString(candidate.relevantContext, `tasks[${index}].relevantContext`);
    return { title, instructions, acceptanceCriteria, relevantContext };
  });
}

function normalizeBundle(value: unknown): ReattachmentBundle {
  if (!isRecord(value) || value.version !== 1) throw new Error("bundle must be a version 1 reattachment bundle");
  return {
    version: 1,
    operationId: requiredString(value.operationId, "bundle.operationId"),
    waveId: requiredString(value.waveId, "bundle.waveId"),
    taskId: requiredString(value.taskId, "bundle.taskId"),
    waveRoot: requiredString(value.waveRoot, "bundle.waveRoot"),
    expectedRevision: requiredInteger(value.expectedRevision, "bundle.expectedRevision", 0, Number.MAX_SAFE_INTEGER),
  };
}

function backgroundResult(
  action: Action,
  inspection: BackgroundInspection,
  isError: boolean,
  config?: ReviewGateConfig,
  addendum?: string,
  deliveryUnavailable = false,
): Record<string, unknown> {
  const active = inspection.tasks.filter((task) => isActiveTaskState(task.state)).length;
  const startupDelay = action === "start" || action === "add"
    ? " Queued tasks may wait for executor startup or available pool capacity."
    : "";
  const notificationMode = subtaskNotificationMode(config ?? {} as ReviewGateConfig);
  const successVerb = inspection.kind === "research" ? "reports" : inspection.kind === "inplace" ? "settles in place" : "lands";
  // #805: never promise turns this conversation cannot receive.
  const notificationContract = deliveryUnavailable
    ? notificationDeliveryUnavailableProse()
    : `${notificationModeContractProse(notificationMode, successVerb)} Internal progress stays available in SubtasksInspect and /subtasks-view without triggering turns. Completion and meaningful state changes arrive as notifications, so you don't have to poll for them; continue other useful work or yield. Purposeful checks are fine: periodic SubtasksInspect and a background monitor are ordinary supervision, as is SubtasksWatch rearmed for a cadence when SubtasksWatch is available, and a harmless status check alone is never a violation to correct. Keep blocking sleeps and waiting loops out of the foreground so interaction and other work stay available.`;
  const scheduling = inspection.scheduling;
  const schedulingSummary = action === "start" || action === "add"
    ? ` Scheduler at acceptance: ${scheduling.dispatchAssigned} task(s) assigned and starting, ${scheduling.dispatchPending} still pending dispatch; ${scheduling.activeWorkers}/${scheduling.configuredWorkerLimit} global workers and ${scheduling.activePoolLeases}/${scheduling.configuredPoolCapacity} executor-pool slots are occupied; ${scheduling.estimatedImmediatelyAvailableSlots} slot(s) appear immediately available. Assignment is not proof that executor startup has completed.`
    : "";
  const toolName = EXECUTION_TOOL_NAMES[action];
  const durabilityWarning = durabilityWarningOf(inspection);
  let summary = action === "start" || action === "add"
    ? `${toolName} accepted: ${inspection.kind} group ${inspection.executionId} has ${active} active task(s).${startupDelay}${schedulingSummary} Queued state and stable task handles are included below. ${notificationContract}`
    : action === "force_merge"
      ? `${toolName}: execution ${inspection.executionId}, ${active} active task(s). Force-merge only reports a mechanical landing attempt; always inspect the main workspace manually because it does not prove the requested changes are present or correct.`
    : action === "interrupt" && inspection.tasks.some((task) => task.commands.some((command) => command.action === "interrupt" && command.mode === "interrupt_with_merge"))
      ? durabilityWarning
        ? `${toolName}: execution ${inspection.executionId}, ${active} active task(s). Check the interrupt settlement below; always inspect the main workspace manually because this status does not prove the requested changes are present or correct.`
        : `${toolName}: execution ${inspection.executionId}, ${active} active task(s). Interrupt-with-merge only attempted a mechanical checkpoint landing; always inspect the main workspace manually because this status does not prove the requested changes are present or correct.`
      : `${toolName}: ${inspection.kind} group ${inspection.executionId}, ${active} active task(s).`;
  if (durabilityWarning) summary = `${formatDurabilityWarningLine(durabilityWarning)}\n${summary}`;
  // #805: a resumed task's outcome cannot be promised as a turn either.
  if (action === "continue" && deliveryUnavailable) summary += ` ${notificationContract}`;
  // #117: when the synchronous landing's completion wake was suppressed, its
  // group aggregate is folded into this direct result instead.
  if (inspection.completionAggregate) {
    summary += `\nGroup aggregate for this synchronous landing, folded into this result instead of a separate completion notification:\n${inspection.completionAggregate}`;
  }
  if (addendum) summary += `\n${addendum}`;
  return result(formatInspectionForModel(summary, inspection, action === "inspect", action === "inspect", action === "interrupt" || action === "force_merge"), { action, ...inspection }, isError);
}

function formatInspectionForModel(summary: string, inspection: BackgroundInspection, includeTiming = false, includeExecutor = false, includeFinalRuntime = false): string {
  const lines = [summary];
  if (includeTiming) {
    const scheduling = inspection.scheduling;
    lines.push(
      `Execution diagnostics: revision ${inspection.revision}; peak concurrency ${inspection.peakConcurrency}.`,
      `Scheduler: ${scheduling.activeWorkers}/${scheduling.configuredWorkerLimit} workers active; ${scheduling.activePoolLeases}/${scheduling.configuredPoolCapacity} pool leases active; ${scheduling.dispatchPending} task(s) in this execution and ${scheduling.globallyDispatchPending} task(s) globally pending dispatch; ${scheduling.estimatedImmediatelyAvailableSlots} immediate slot(s) estimated.`,
    );
  }
  lines.push("Task handles (retain these for SubtasksSteer, SubtasksInterrupt, and SubtasksInspect):");
  if (inspection.archivedCount > 0) {
    lines.push(`  (${inspection.archivedCount} earlier settled task(s) are archived and not listed; SubtasksInspect with their taskId loads the integrity-checked archive.)`);
  }
  for (const task of inspection.tasks) {
    const control = task.liveControl
      ? `live control: steer ${task.liveControl.steer ? "yes" : "no"}, interrupt ${task.liveControl.interrupt ? "yes" : "no"}`
      : task.state === "queued"
        ? task.dispatchState === "assigned_starting" ? "executor assigned; startup in progress" : "waiting for executor capacity"
        : "no live control currently registered";
    lines.push(`- ${task.taskId} · ${task.definition.title} · ${task.state} · ${control}`);
    if (includeExecutor) {
      // #821: recorded identity only, so no config is passed to the shared label.
      lines.push(`  executor: ${clipPlain(executorDisplayLabel(task, undefined, inspection.kind), EXECUTOR_LABEL_MAX_CHARS)}`);
    }
    if (includeFinalRuntime) {
      // #228: this result can stand in for the notice of a task it settled.
      const runtime = finalRuntime(task.state, task.timing.totalMs);
      if (runtime) lines.push(`  runtime: ${runtime}`);
    }
    if (includeTiming) {
      lines.push(`  timing (ms): total ${task.timing.totalMs}; queued ${task.timing.queueMs}; capture ${task.timing.captureMs}; execution ${task.timing.executionMs}; review ${task.timing.reviewMs}; landing ${task.timing.landingMs}`);
    }
    const chosenModel = requestedModelStatus(task);
    if (chosenModel) lines.push(`  model: ${chosenModel}`);
    if (task.summary) lines.push(`  current authoritative outcome: ${clipPlain(task.summary, 700)}`);
    if (task.reportPath) lines.push(`  research report: ${task.reportPath}`);
    const command = task.commands.at(-1);
    if (command) lines.push(`  latest command: ${command.action} ${command.instructionId} · ${command.status}${command.error ? ` · ${command.error}` : ""}`);
    if (task.artifactDir) lines.push(`  artifacts: ${task.artifactDir}`);
    const activity = task.activity.slice(-3);
    if (activity.length > 0) {
      lines.push("  recent historical activity (earlier phases may be superseded; the current state/outcome above is authoritative):");
      for (const event of activity) lines.push(`  - ${event.sequence} · ${event.phase} · ${clipPlain(event.message, 500)}`);
    }
  }
  if (inspection.evidence) {
    const evidence = inspection.evidence;
    lines.push(
      `Evidence (${evidence.mode}): ${evidence.snapshot.totalEntries} indexed entr${evidence.snapshot.totalEntries === 1 ? "y" : "ies"} across ${evidence.snapshot.sources.length} source(s). Streams are observed data; worker claims never imply verification.`,
    );
    for (const source of evidence.snapshot.sources.slice(0, 8)) {
      lines.push(`  source: ${source.sourceId} · ${source.adapter}/${source.stream} · ${source.records} record(s)`);
    }
    if (evidence.snapshot.capability.toolEvidence === "unavailable") {
      lines.push(`  tool evidence unavailable: ${evidence.snapshot.capability.reason ?? "no tool records"}`);
    }
    for (const item of evidence.snapshot.unavailable.slice(0, 5)) {
      lines.push(`  unavailable: ${item.source ?? "task"} · ${item.reason} · ${clipPlain(item.detail, 300)}`);
    }
    const context = evidence.context;
    if (context) {
      if (context.state) lines.push(`  authoritative state: ${context.state}`);
      if (context.currentCommand) {
        lines.push(
          `  current command (in flight; result NOT yet observed): ${context.currentCommand.toolName ?? "tool"} ${clipPlain(context.currentCommand.preview, 200)}${context.currentCommand.elapsedMs !== undefined ? ` · running ~${Math.round(context.currentCommand.elapsedMs / 1000)}s` : ""} · entry ${context.currentCommand.entryId}`,
        );
      }
      if (context.assignment?.history.length) {
        const current = context.assignment.current ? `current: ${context.assignment.current.adapter ?? "?"}${context.assignment.current.model ? `/${context.assignment.current.model}` : ""}; ` : "";
        lines.push(`  assignments: ${current}${context.assignment.history.map((item) => `${item.reason}@${item.at.slice(0, 19)} (${item.adapter ?? "?"})`).join(", ")}`);
      }
      if (context.steering?.length) {
        lines.push(`  steering: ${context.steering.map((item) => `${item.action} ${item.instructionId} · ${item.status}`).join(", ")}`);
      }
      if (context.changedFiles) {
        const { trackedPaths, modifiedTrackedPaths = [], untrackedPaths = [] } = context.changedFiles;
        const paths = modifiedTrackedPaths.length > 0 || untrackedPaths.length > 0
          ? `[tracked: ${trackedPaths.join(", ")}${modifiedTrackedPaths.length > 0 ? ` | modified tracked: ${modifiedTrackedPaths.join(", ")}` : ""}${untrackedPaths.length > 0 ? ` | untracked task files: ${untrackedPaths.join(", ")}` : ""}]`
          : `paths: ${trackedPaths.join(", ") || "(none recorded)"}`;
        lines.push(`  changed files (${context.changedFiles.landingStatus}): ${paths} — ${clipPlain(context.changedFiles.note, 300)}`);
      }
      if (context.review) {
        lines.push(`  review: aggregate ${context.review.aggregate} over ${context.review.cycles} cycle(s); latest reviewers: ${context.review.reviewers.map((reviewer) => `${reviewer.reviewerId}=${reviewer.verdict}`).join(", ")}`);
      }
    }
    for (const entry of evidence.entries ?? []) {
      const meta = [
        entry.kind,
        entry.toolName,
        entry.status,
        entry.provenance,
        entry.at ? entry.at.slice(0, 19) : undefined,
      ].filter(Boolean).join(" · ");
      lines.push(`  [${entry.index}] ${entry.entryId} — ${meta}${entry.truncatedContent ? " · truncated" : ""}`);
      if (entry.preview) lines.push(`    ${clipPlain(entry.preview, 400)}`);
      if (entry.pairedWith) lines.push(`    paired with: ${entry.pairedWith}`);
    }
    if (evidence.nextIndex !== undefined) {
      lines.push(`  more entries available: continue the ranged read with index=${evidence.nextIndex}.`);
    }
    if (evidence.cursor) {
      lines.push(`  incremental continuation: pass this cursor back in a later inspect to receive only newer evidence (expired/replaced cursors are rejected explicitly): ${evidence.cursor}`);
    }
    if (evidence.matchSummary) {
      lines.push(`  matches for \"${clipPlain(evidence.matchSummary.query, 80)}\": ${evidence.matchSummary.totalMatches} total${evidence.matchSummary.matchesTruncated ? " (list truncated)" : ""}.`);
      for (const match of evidence.matches ?? []) {
        lines.push(`  match [${match.index}] ${match.entryId} (${match.kind}): ${clipPlain(match.snippet, 300)}`);
      }
    }
    if (evidence.deepContent) {
      const deep = evidence.deepContent;
      lines.push(`  deep read ${deep.entryId} · chunk ${deep.chunkIndex} · ${deep.contentBytes} retained byte(s)${deep.truncatedContent ? " · source record truncated at retention cap" : ""}:`);
      // #54: the model-visible deep read must preserve the retained text's own
      // whitespace — newlines, indentation, tabs, and blank lines (deliberate
      // redaction and disclosed retention limits excepted). Navigation already
      // bounds each chunk (EVIDENCE_DEEP_CHUNK_CHARS plus at most one unit for
      // a surrogate-pair boundary adjustment), so render it verbatim: any
      // secondary clipping here could silently drop content that the next
      // chunk no longer carries, and whitespace collapsing would flatten
      // multiline YAML, source code, diffs, and command output.
      for (const contentLine of deep.content.split("\n")) lines.push(`    ${contentLine}`);
      if (deep.note) lines.push(`  note: ${clipPlain(deep.note, 200)}`);
      if (deep.hasMore) lines.push(`  more content: continue with entryId=${deep.entryId} chunkIndex=${deep.nextChunk}.`);
    }
    if (evidence.callPair) {
      const pair = evidence.callPair;
      lines.push(`  call ${pair.call?.callId ?? "?"}: status ${pair.status}${pair.call ? ` · call [${pair.call.index}] ${clipPlain(pair.call.preview, 300)}` : " · no call record found"}`);
      if (pair.result) lines.push(`    result [${pair.result.index}] · ${pair.result.status ?? "unknown"}: ${clipPlain(pair.result.preview, 400)}`);
      else lines.push("    result: not observed yet (in flight). A later in-flight status is never evidence of success.");
    }
  }
  return lines.join("\n");
}

/**
 * #1371: the per-task result of one multi-task steer. It is an error only when
 * no task holds the instruction; a partial delivery is labelled as such, since
 * reporting it as a failed call would invite resending to workers that have it.
 */
function multiSteerResult(steer: BackgroundMultiSteerResult): Record<string, unknown> {
  const { outcomes, complete } = steer;
  const counts = steerOutcomeCounts(outcomes);
  const reached = counts.failed + counts.skipped < outcomes.length;
  const headline = !reached
    ? `SubtasksSteer failed: no task in execution ${steer.executionId} took the instructions`
    : `SubtasksSteer${complete ? "" : " PARTIAL"}: execution ${steer.executionId}, ${steer.scope === "all" ? "whole group" : "selected tasks"}`;
  const warnings = outcomes.flatMap((outcome) => outcome.durabilityWarning ? [`${outcome.taskId}: ${outcome.durabilityWarning}`] : []);
  const durabilityWarning = warnings.length > 0 ? warnings.join(" ") : undefined;
  const text = [
    ...(durabilityWarning ? [formatDurabilityWarningLine(durabilityWarning)] : []),
    `${headline} — ${formatSteerOutcomeCounts(counts)}.`,
    // The canonical task line ends with the task's state; review evidence reads it.
    ...outcomes.flatMap((outcome) => [
      `- ${outcome.taskId} · ${outcome.title} · ${outcome.status} · ${outcome.state}`,
      ...(outcome.detail ? [`  ${outcome.detail}`] : []),
    ]),
    ...(steer.archivedCount > 0 ? [`${steer.archivedCount} older finished task(s) are archived and were not steered.`] : []),
    ...(reached ? ["Acknowledged means the worker's transport accepted the instructions, not that the worker applied them; delivered means it was sent and has not been acknowledged yet; queued instructions are saved and delivered at startup or the next executor handoff."] : []),
    ...(reached && !complete ? ["Do not resend to the tasks that took the instructions. To retry the others, name only them, without reusing this instructionId."] : []),
  ].join("\n");
  return result(text, {
    action: "steer",
    ...(reached ? {} : { diagnostic: `no task took the instructions (${formatSteerOutcomeCounts(counts)})` }),
    executionId: steer.executionId,
    kind: steer.kind,
    instructionId: steer.instructionId,
    interrupt: steer.interrupt,
    ...(durabilityWarning ? { durabilityWarning } : {}),
    multiSteer: { scope: steer.scope, complete, archivedCount: steer.archivedCount, outcomes: outcomes.map(({ durabilityWarning: _reported, ...outcome }) => outcome) },
  }, !reached);
}

function result(summary: string, details: unknown, isError: boolean): Record<string, unknown> {
  return { content: [{ type: "text", text: summary }], details, isError };
}

/**
 * #823: the optional call-local `durabilityWarning` the controller attaches to
 * an inspection or mark-clean result. Read structurally so presentation does
 * not depend on the field's declaration; only a nonempty string counts.
 */
function durabilityWarningOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const warning = value.durabilityWarning;
  return typeof warning === "string" && warning.trim() ? warning.trim() : undefined;
}

/** #823: one prominent line carrying the warning text verbatim. */
function formatDurabilityWarningLine(warning: string): string {
  return `DURABILITY WARNING (this call): ${warning}`;
}

/**
 * Recovery advice for one failed managed action. #834: for `force_merge` the
 * resolve-and-clear instruction is gated on `hasScopedConflict` — the resolved
 * target's own captured conflict prompt — because a force-merge refused only by
 * another session's conflict gate must keep the controller's retry guidance and
 * must never be told to resolve markers or call `SubtasksMarkClean` for a gate
 * this session cannot clear. Ownership is never inferred from diagnostic text.
 * Every other action keeps the existing diagnostic-text heuristic.
 */
function recoveryFor(action: Action, diagnostic: string, hasScopedConflict: boolean): Array<{ action: string; instruction: string }> {
  const ownsConflict = action === "force_merge" ? hasScopedConflict : diagnostic.includes("conflict");
  return [
    { action: "SubtasksInspect", instruction: "Inspect the execution/task state and full artifact paths before choosing recovery." },
    ...(action === "steer" ? [{ action: "SubtasksContinue", instruction: "If the live turn ended, continue from its verified checkpoint instead of assuming steering was delivered." }] : []),
    ...(ownsConflict ? [{ action: "resolve_then_SubtasksMarkClean", instruction: "Resolve materialized conflict markers in main immediately, then call SubtasksMarkClean." }] : []),
  ];
}

/** True for read-only evidence selector/navigation failures: a mistyped entryId,
 * an unknown callId, a malformed or expired cursor, or an out-of-range index.
 * These are task-scoped and must not leak unrelated executions' state (#61). */
function isEvidenceSelectorError(error: unknown): boolean {
  return error instanceof EvidenceNavigationError || error instanceof EvidenceCursorError;
}

/** Bounded, task-scoped navigation hint for evidence selector failures. It names
 * only the authorized task and how to recover — never other executions' data. */
function evidenceRecoveryHint(taskId: string | undefined): string {
  const target = taskId ? `task ${taskId}` : "the task";
  return `Recover with a bounded read on ${target}: list entries (evidence.index/limit, optionally filter or find), then deep-read by the exact entryId or resolve a call by its real callId.`;
}

function safeList(controller: BackgroundExecutionController): BackgroundInspection[] {
  try { return controller.list(); } catch { return []; }
}

/**
 * Issue #626: presentation bounds for one ordinary shared failure result. These
 * limit only what a failed call replays; they never trim the durable task
 * records. What a failure view omits stays canonical and is retrieved with the
 * existing read-only routes: `SubtasksInspect {executionId, taskId, offset,
 * lines}` for older activity rows and `SubtasksInspect {executionId, taskId,
 * evidence: {index, limit}}` for the task's actual tool-call evidence.
 */
const FAILURE_ACTIVITY_ROWS = 3;
const FAILURE_COMMAND_ROWS = 5;
const FAILURE_TASK_ROWS = 5;

/** Durable task fields a failure snapshot never replays: the full nested
 * executor result bodies, the dispatch records, the review body, and the
 * unbounded history arrays. Each remains canonical on the task record. */
const FAILURE_OMITTED_TASK_FIELDS = [
  "result",
  "researchResult",
  "inplaceResult",
  "dispatch",
  "initialDispatch",
  "reviewStatus",
  "stateHistory",
  "timingAccumulator",
] as const;

/** A projected failure-snapshot task: the canonical record minus the omitted
 * nested bodies and bounded history, plus the compact current `landing` facts
 * preserved from `result.landing` when the task has a landing outcome. */
type FailureSnapshotTask = BackgroundInspection["tasks"][number] & { landing?: FailureLandingFacts };
type FailureSnapshotInspection = Omit<BackgroundInspection, "tasks"> & { tasks: FailureSnapshotTask[] };
/** The canonical nested landing outcome carried on `result.landing`. */
type CanonicalLanding = NonNullable<NonNullable<FailureSnapshotTask["result"]>["landing"]>;

/**
 * The CURRENT landing status and failure/recovery facts of one task. These are
 * not a historical result body: a `recovery_required` landing means rollback
 * failed and the source workspace may be partially modified, and the recorded
 * task summary (often the worker's own success wording) plus an unset
 * `task.error` can leave that warning living only in `result.landing` and in
 * activity rows a bounded failure tail does not carry.
 */
interface FailureLandingFacts {
  readonly status: CanonicalLanding["status"];
  readonly failureReason?: string;
  readonly failedAtPath?: string;
  readonly rollbackError?: string;
  readonly manifestPath?: string;
  readonly appliedPaths?: string[];
  readonly conflictMaterialized?: boolean;
}

function failureLandingFacts(task: BackgroundInspection["tasks"][number]): FailureLandingFacts | undefined {
  const landing = task.result?.landing;
  if (!landing) return undefined;
  return {
    status: landing.status,
    ...(landing.failureReason !== undefined ? { failureReason: landing.failureReason } : {}),
    ...(landing.failedAtPath !== null && landing.failedAtPath !== undefined ? { failedAtPath: landing.failedAtPath } : {}),
    ...(landing.rollbackError !== undefined ? { rollbackError: landing.rollbackError } : {}),
    ...(landing.manifestPath !== undefined ? { manifestPath: landing.manifestPath } : {}),
    ...(landing.appliedPaths && landing.appliedPaths.length > 0 ? { appliedPaths: landing.appliedPaths } : {}),
    ...(landing.conflictMaterialized !== undefined ? { conflictMaterialized: landing.conflictMaterialized } : {}),
  };
}

/**
 * Current landing/recovery warnings for the failure text, read from the COMPLETE
 * owning inspection rather than the bounded snapshot: a task window exists to cap
 * replayed history, never to hide that a task in the very execution the request
 * targeted left an incomplete rollback in the source workspace. A
 * `recovery_required` landing is always stated, because it means main may be
 * partially modified and manual recovery is required; any other non-landed status
 * is stated too, since it is a live workspace-safety fact rather than history. A
 * completed landing is not repeated here — it stays in the structured snapshot.
 */
function failureLandingWarningLines(inspection: BackgroundInspection): string[] {
  const lines: string[] = [];
  for (const task of inspection.tasks) {
    const landing = failureLandingFacts(task);
    if (!landing || landing.status === "landed") continue;
    if (landing.status === "recovery_required") {
      const details = [
        `landing failed at ${landing.failedAtPath ?? "(path unrecorded)"}: ${landing.failureReason ?? "(no failure reason recorded)"}`,
        `rollback failed: ${landing.rollbackError ?? "(no rollback error recorded)"}`,
        ...(landing.appliedPaths ? [`paths may remain applied in main: ${landing.appliedPaths.join(", ")}`] : []),
        `recovery manifest: ${landing.manifestPath ?? "(unrecorded)"}`,
      ].join("; ");
      lines.push(`Landing recovery REQUIRED for ${task.taskId} — the source workspace may be partially modified and rollback did not complete. ${details}. Inspect the main workspace and follow that manifest before claiming a clean state; the recorded task summary is not proof that the workspace is clean.`);
      continue;
    }
    const details = [
      ...(landing.failureReason ? [`failure: ${landing.failureReason}`] : []),
      ...(landing.failedAtPath ? [`failed at: ${landing.failedAtPath}`] : []),
      ...(landing.rollbackError ? [`rollback error: ${landing.rollbackError}`] : []),
      ...(landing.manifestPath ? [`manifest: ${landing.manifestPath}`] : []),
    ].join("; ");
    lines.push(`Landing status for ${task.taskId}: ${landing.status}${details ? ` — ${details}` : ""}. Inspect the main workspace before claiming the requested changes are present or correct.`);
  }
  return lines;
}

/** #745: the failure snapshot of a ForceMerge request whose target the controller
 * resolved: that exact execution and task, read through the same synchronous,
 * non-mutating inspection surface as the generic scope (never `inspectTask`,
 * which can run recovery backfill and save). */
function forceMergeSnapshotTarget(
  controller: BackgroundExecutionController,
  context: Extract<ForceMergeFailureContext, { resolved: true }>,
): FailureTarget {
  try {
    return {
      resolved: true,
      executionId: context.executionId,
      taskId: context.taskId,
      inspection: controller.inspect(context.executionId, context.taskId),
    };
  } catch (error) {
    return { resolved: false, reason: `force-merge target ${context.executionId}/${context.taskId} could not be read: ${messageOf(error)}` };
  }
}

/** The one execution a failed request actually targeted, resolved through the
 * synchronous, non-mutating public inspection surface only. `inspectTask` is
 * deliberately never called here: it can run recovery backfill and save, and a
 * failed mutation must not gain durable side effects from formatting. #745:
 * `force_merge` does not use this generic resolution — its snapshot comes from
 * the attachment the controller resolved for the merge itself. */
type FailureTarget =
  | {
    readonly resolved: true;
    readonly executionId: string;
    readonly taskId?: string;
    readonly inspection: BackgroundInspection;
    /** Set when the requested task handle is not in the named execution. */
    readonly note?: string;
  }
  | { readonly resolved: false; readonly reason: string };

interface FailureSnapshot {
  readonly inspection: FailureSnapshotInspection;
  readonly tasksIncluded: number;
  readonly tasksOmitted: number;
  readonly activityRowsIncluded: number;
  readonly activityRowsOmitted: number;
  readonly activityWindowRows: number;
  readonly commandsIncluded: number;
  readonly commandsOmitted: number;
  /** Tasks whose current landing/recovery facts were preserved. */
  readonly landingFactsPreserved: number;
}

/** Resolve the execution (and exact task, when the request named one) that owns
 * the failed request: the explicit `executionId` first, then the task handle
 * (including a continue bundle's own task id) located by an id-only ownership
 * scan whose records are never emitted, then — for an operation on an existing
 * execution that named no handle at all — the sole associated execution. An
 * unknown or ambiguous target is reported as unavailable, with the refusal that
 * actually happened as the reason: it never falls back to the whole session
 * inventory and never silently picks an unrelated task or group. */
function resolveFailureTarget(controller: BackgroundExecutionController, normalized: NormalizedInput): FailureTarget {
  const taskId = normalized.taskId ?? normalized.bundle?.taskId;
  const executionId = normalized.executionId;
  if (executionId) {
    if (taskId) {
      try {
        return { resolved: true, executionId, taskId, inspection: controller.inspect(executionId, taskId) };
      } catch (error) {
        try {
          // The request did name this execution, so its current state stays
          // in scope; the unknown handle is disclosed rather than guessed.
          return {
            resolved: true,
            executionId,
            inspection: controller.inspect(executionId),
            note: `requested task ${taskId} is not in execution ${executionId}: ${messageOf(error)}`,
          };
        } catch (groupError) {
          return { resolved: false, reason: messageOf(groupError) };
        }
      }
    }
    try {
      return { resolved: true, executionId, inspection: controller.inspect(executionId) };
    } catch (error) {
      return { resolved: false, reason: messageOf(error) };
    }
  }
  if (taskId) {
    const owners = safeList(controller)
      .filter((inspection) => inspection.tasks.some((task) => task.taskId === taskId))
      .map((inspection) => inspection.executionId);
    if (owners.length !== 1) {
      return {
        resolved: false,
        reason: owners.length === 0
          ? `no execution associated with this conversation owns task ${taskId}`
          : `task handle ${taskId} is owned by ${owners.length} executions, so the target is ambiguous`,
      };
    }
    try {
      return { resolved: true, executionId: owners[0]!, taskId, inspection: controller.inspect(owners[0]!, taskId) };
    } catch (error) {
      return { resolved: false, reason: messageOf(error) };
    }
  }
  // The request named no handle. An operation on an EXISTING execution is valid
  // that way when exactly one execution is associated, so its state stays safely
  // resolvable through the same synchronous sole-group resolution the controller
  // itself performs (`inspect(undefined)`). An ambiguous set keeps the
  // controller's own refusal as the unresolved reason: nothing is guessed, and
  // the session inventory is never replayed instead. New-group (`start`) and
  // session-wide (`mark_clean`) failures own no existing execution and are never
  // given an inferred one.
  if (normalized.action !== "start" && normalized.action !== "mark_clean") {
    try {
      const inspection = controller.inspect(undefined);
      return { resolved: true, executionId: inspection.executionId, inspection };
    } catch (error) {
      return { resolved: false, reason: messageOf(error) };
    }
  }
  return {
    resolved: false,
    reason: normalized.action === "start"
      ? "SubtasksStart admits a new execution, so no existing execution owns this request"
      : "SubtasksMarkClean is a session-wide operation, so no single execution owns this request",
  };
}

/** Project one owning inspection into the bounded failure-only view: the exact
 * task when known (otherwise the most recently updated tasks of that one
 * execution), each with the current state/outcome/controls/artifact/bundle
 * facts, a short recent activity tail, this request's own and any still
 * unsettled command records, and no nested result, dispatch, or review bodies. */
function projectFailureSnapshot(inspection: BackgroundInspection, instructionId: string | undefined): FailureSnapshot {
  const order = new Map(inspection.tasks.map((task, index) => [task.taskId, index]));
  const selected = inspection.tasks.length <= FAILURE_TASK_ROWS
    ? [...inspection.tasks]
    : [...inspection.tasks]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || (order.get(left.taskId)! - order.get(right.taskId)!))
      .slice(0, FAILURE_TASK_ROWS)
      .sort((left, right) => order.get(left.taskId)! - order.get(right.taskId)!);
  let activityRowsIncluded = 0;
  let activityRowsOmitted = 0;
  let activityWindowRows = 0;
  let commandsIncluded = 0;
  let commandsOmitted = 0;
  let landingFactsPreserved = 0;
  const tasks = selected.map((task): FailureSnapshotTask => {
    const recentActivity = task.activity.slice(-FAILURE_ACTIVITY_ROWS);
    const keptCommands = task.commands.filter((command, index) =>
      command.status === "queued" || command.status === "delivered"
      || index >= task.commands.length - FAILURE_COMMAND_ROWS
      || (instructionId !== undefined
        && (command.instructionId === instructionId || command.instructionId === `${instructionId}-force-merge`)),
    );
    activityRowsIncluded += recentActivity.length;
    activityRowsOmitted += task.activity.length - recentActivity.length;
    activityWindowRows += task.activity.length;
    commandsIncluded += keptCommands.length;
    commandsOmitted += task.commands.length - keptCommands.length;
    // The current landing/recovery facts are preserved BEFORE the nested result
    // body is dropped: they describe the source workspace as it stands now, so
    // a bounded failure view must never lose them.
    const landing = failureLandingFacts(task);
    if (landing) landingFactsPreserved += 1;
    const compact = { ...task, activity: recentActivity, commands: keptCommands, ...(landing ? { landing } : {}) } as unknown as Record<string, unknown>;
    for (const field of FAILURE_OMITTED_TASK_FIELDS) delete compact[field];
    return compact as unknown as FailureSnapshotTask;
  });
  return {
    inspection: { ...inspection, tasks } as FailureSnapshotInspection,
    tasksIncluded: tasks.length,
    tasksOmitted: inspection.tasks.length - tasks.length,
    activityRowsIncluded,
    activityRowsOmitted,
    activityWindowRows,
    commandsIncluded,
    commandsOmitted,
    landingFactsPreserved,
  };
}

/** Truthful scope and bounds disclosure for a scoped failure snapshot, with the
 * exact follow-up call that retrieves what was omitted. `offset` is named as an
 * array index into the retained window (never an activity sequence number), and
 * the example stays inside the existing text's last-three-row rendering so a
 * requested row is actually shown. */
function failureScopeLines(target: Extract<FailureTarget, { resolved: true }>, snapshot: FailureSnapshot): string[] {
  const bounds = [
    `${snapshot.activityRowsIncluded} recent activity row(s) of the ${snapshot.activityWindowRows} held by the durable window read here (a retained cap, not the task's lifetime total)`,
    ...(snapshot.tasksOmitted > 0 ? [`${snapshot.tasksIncluded} of ${snapshot.tasksIncluded + snapshot.tasksOmitted} task record(s) in this execution`] : []),
    ...(snapshot.commandsOmitted > 0 ? [`${snapshot.commandsIncluded} command record(s), ${snapshot.commandsOmitted} older settled one(s) omitted`] : []),
    "full nested result, dispatch, and review bodies stay durable and are omitted here (the current landing status and failure/recovery facts are preserved)",
  ].join("; ");
  const taskHandle = target.taskId ?? "<one task handle listed above>";
  return [
    `Failure snapshot: execution ${target.executionId}${target.taskId ? ` · task ${target.taskId}` : ""} — this request's target only; no other associated execution is replayed.`,
    `Bounded history: ${bounds}.`,
    `Retrieve older detail with two separate existing calls (evidence navigation is mutually exclusive with offset/lines): activity — SubtasksInspect { "executionId": "${target.executionId}", "taskId": "${taskHandle}", "offset": 0, "lines": 3 } reads the retained activity window oldest-first by array index (offset is an array index, not an activity sequence number) and returns that task's full current record; tool-call evidence — SubtasksInspect { "executionId": "${target.executionId}", "taskId": "${taskHandle}", "evidence": { "index": 0, "limit": 20 } } with no offset or lines.`,
  ];
}

/** Structured twin of the disclosure above, in the same failure result. */
function describeFailureScope(target: FailureTarget, snapshot: FailureSnapshot | undefined): Record<string, unknown> {
  if (!target.resolved || !snapshot) {
    return { resolved: false, reason: target.resolved ? "no snapshot projected" : target.reason, executions: 0 };
  }
  return {
    resolved: true,
    executionId: target.executionId,
    ...(target.taskId ? { taskId: target.taskId } : {}),
    ...(target.note ? { note: target.note } : {}),
    bounds: { activityRowsPerTask: FAILURE_ACTIVITY_ROWS, tasks: FAILURE_TASK_ROWS, commandsPerTask: FAILURE_COMMAND_ROWS },
    included: {
      executions: 1,
      tasks: snapshot.tasksIncluded,
      activityRows: snapshot.activityRowsIncluded,
      commands: snapshot.commandsIncluded,
      landingFacts: snapshot.landingFactsPreserved,
    },
    omitted: {
      tasks: snapshot.tasksOmitted,
      activityRows: snapshot.activityRowsOmitted,
      commands: snapshot.commandsOmitted,
      nestedTaskFields: [...FAILURE_OMITTED_TASK_FIELDS],
    },
    retrieval: {
      activity: "SubtasksInspect {executionId, taskId, offset, lines}: offset is an array index into the retained activity window, oldest first; it is not an activity sequence number.",
      evidence: "SubtasksInspect {executionId, taskId, evidence: {index, limit}}: this task's actual tool-call evidence. Send it as its own call — evidence navigation is mutually exclusive with offset/lines.",
    },
  };
}

interface ThemeLike {
  bold(text: string): string;
  fg(color: string, text: string): string;
}

/** #56: bounded, redacted display of one free-text evidence selector. Opaque
 * tokens (cursors, long ids) are clipped so a card never dumps them. */
function safeSelector(value: string, maxChars = 48): string {
  const redacted = redactSensitiveText(value).replace(/\s+/g, " ").trim();
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** #56: compact call-line summary for one SubtasksInspect request. It names the
 * task and the effective navigation mode using safe selectors only — the same
 * entryId > callId > cursor > find > range precedence the navigation read uses —
 * and never displays an opaque cursor token. */
function inspectCallSummary(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof args.taskId === "string" && args.taskId.trim() !== "") parts.push(`task ${safeSelector(args.taskId)}`);
  const evidence = isRecord(args.evidence) ? args.evidence : undefined;
  if (evidence) {
    if (typeof evidence.entryId === "string" && evidence.entryId.trim() !== "") {
      const chunk = typeof evidence.chunkIndex === "number" ? ` chunk ${evidence.chunkIndex}` : "";
      parts.push(`entry ${safeSelector(evidence.entryId)}${chunk}`);
    } else if (typeof evidence.callId === "string" && evidence.callId.trim() !== "") {
      parts.push(`call ${safeSelector(evidence.callId)}`);
    } else if (typeof evidence.cursor === "string" && evidence.cursor.trim() !== "") {
      parts.push("cursor continuation");
    } else if (typeof evidence.find === "string" && evidence.find.trim() !== "") {
      const filter = typeof evidence.filter === "string" ? ` filter ${evidence.filter}` : "";
      parts.push(`find "${safeSelector(evidence.find)}"${filter}`);
    } else {
      const start = typeof evidence.index === "number" ? evidence.index : 0;
      const limit = typeof evidence.limit === "number" ? Math.min(Math.max(evidence.limit, 1), EVIDENCE_LIMIT_MAX) : EVIDENCE_LIMIT_DEFAULT;
      const filter = typeof evidence.filter === "string" ? ` filter ${evidence.filter}` : "";
      parts.push(`entries ${start}..${start + limit - 1}${filter}`);
    }
  } else if (args.offset !== undefined || args.lines !== undefined) {
    const offset = typeof args.offset === "number" ? args.offset : 0;
    const lines = typeof args.lines === "number" ? ` lines=${args.lines}` : "";
    parts.push(`activity offset=${offset}${lines}`);
  } else {
    parts.push("status");
  }
  return ` · ${parts.join(" · ")}`;
}

function renderCall(toolName: string, action: Action, args: unknown, theme: ThemeLike): unknown {
  // #56: inspection cards name the task and effective navigation mode so distinct
  // searches, ranged reads, deep reads, call resolutions, and cursor continuations
  // no longer look like repeated identical calls.
  if (action === "inspect") {
    return textComponent((width) => [clip(
      theme.fg("toolTitle", theme.bold(toolName)) + theme.fg("accent", inspectCallSummary(isRecord(args) ? args : {})),
      width,
    )]);
  }
  // #1371: name the reach of a multi-task steer before it runs.
  const steered = action === "steer" && isRecord(args)
    ? args.all === true ? " · all tasks" : Array.isArray(args.taskIds) ? ` · ${args.taskIds.length} task${args.taskIds.length === 1 ? "" : "s"}` : ""
    : "";
  const taskCount = isRecord(args) && Array.isArray(args.tasks) ? ` · ${args.tasks.length} task${args.tasks.length === 1 ? "" : "s"}` : "";
  // #25: surface the explicit execution target at dispatch so the rendered
  // call shows which checkout/worktree the group will capture and land into.
  const workspace = isRecord(args) && typeof args.workspace === "string" && args.workspace.trim() !== ""
    ? ` · ${args.workspace.trim()}`
    : "";
  return textComponent((width) => [clip(theme.fg("toolTitle", theme.bold(toolName)) + theme.fg("accent", taskCount || `${steered} · ${action}`) + workspace, width)]);
}

function textComponent(render: (width: number) => string[]) {
  return { render: (width: number) => render(Math.max(20, width - 2)), invalidate() {} };
}

function clip(value: string, width: number): string {
  const compact = value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim();
  return compact.length <= width ? compact : `${compact.slice(0, Math.max(1, width - 1))}…`;
}

function clipPlain(value: string, width: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= width ? compact : `${compact.slice(0, Math.max(1, width - 1))}…`;
}

function setToolActive(pi: unknown, name: string, active: boolean): void {
  if (!isRecord(pi)) return;
  if (typeof pi.setToolActive === "function") {
    pi.setToolActive(name, active);
    return;
  }
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  const current = pi.getActiveTools();
  if (!Array.isArray(current) || !current.every((value) => typeof value === "string")) return;
  const next = active
    ? current.includes(name) ? current : [...current, name]
    : current.filter((value) => value !== name);
  pi.setActiveTools(next);
}

/**
 * #682: validates a trusted-host exposure declaration. Absent returns
 * undefined (Pi exposure only); a mixed Pi + host or malformed declaration
 * throws, so no manager exists with ambiguous or broadened exposure.
 */
function hostExposedToolNames(input: ExecutionToolManagerInput): ReadonlySet<string> | undefined {
  const exposure: unknown = input.hostExposure;
  if (exposure === undefined) return undefined;
  if (input.pi !== undefined) throw new Error("A managed tool host exposure cannot be combined with a Pi host.");
  const invalid = () => new Error("A managed tool host exposure requires a non-empty, duplicate-free set of shared managed tool actions.");
  const actions = isRecord(exposure) ? exposure.actions : undefined;
  if (!Array.isArray(actions)) throw invalid();
  const length = actions.length;
  if (length === 0) throw invalid();
  // One indexed pass: each entry must exist and is read exactly once, so a
  // hole or an accessor cannot validate one value and expose another.
  const names = new Set<string>();
  for (let index = 0; index < length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(actions, index)) throw invalid();
    const action: unknown = actions[index];
    if (!(SHARED_MANAGED_TOOL_ACTIONS as readonly unknown[]).includes(action)) throw invalid();
    const name = EXECUTION_TOOL_NAMES[action as SharedManagedToolAction];
    if (names.has(name)) throw invalid();
    names.add(name);
  }
  return names;
}

/**
 * #682: live view of a host owner's input with Pi always absent and the
 * admitted Pi executable fixed to the value the manager validated once.
 */
function hostInputWithoutPi(input: ExecutionToolManagerInput, admittedPiCommand: string | undefined): ExecutionToolManagerInput {
  return inputWithAdmittedPi(input, admittedPiCommand, true);
}

/**
 * #682: live view of a manager input whose admitted Pi executable is fixed to
 * the value the manager validated once (and whose Pi is fixed absent when
 * `withoutPi`). Every other read is forwarded at use time, with callbacks
 * bound to the owner.
 */
function inputWithAdmittedPi(
  input: ExecutionToolManagerInput,
  admittedPiCommand: string | undefined,
  withoutPi: boolean,
): ExecutionToolManagerInput {
  // A separate target keeps proxy invariants from binding to a frozen input.
  return new Proxy({} as ExecutionToolManagerInput, {
    get(_target, key) {
      if (withoutPi && key === "pi") return undefined;
      if (key === "admittedPiCommand") return admittedPiCommand;
      const value: unknown = Reflect.get(input, key);
      return typeof value === "function" ? value.bind(input) : value;
    },
    set(_target, key, value) {
      return !(withoutPi && key === "pi") && key !== "admittedPiCommand" && Reflect.set(input, key, value);
    },
  });
}

/**
 * #682: validates and copies one admitted Start settings snapshot exactly
 * once. The configuration must be a plain, structured-cloneable record and
 * the ceiling an array of strings (trimmed, blank-free, de-duplicated like
 * the live snapshot). Anything else (including a throwing accessor, or a
 * configuration the dispatch pump's digest cannot serialize) is refused. The returned copy shares nothing with the owner's objects.
 */
function copyStartSettings(raw: unknown): AdmittedStartSettings | undefined {
  try {
    if (!isRecord(raw)) return undefined;
    const config: unknown = raw.config;
    const tools: unknown = raw.authorizedTools;
    const rule: unknown = raw.launchToolRule;
    if (!isRecord(config) || !Array.isArray(tools)) return undefined;
    const copiedTools = structuredClone(tools) as unknown[];
    if (!copiedTools.every((value) => typeof value === "string")) return undefined;
    const authorizedTools = Object.freeze([...new Set((copiedTools as string[]).map((value) => value.trim()).filter(Boolean))]);
    const copiedConfig = structuredClone(config) as unknown as ReviewGateConfig;
    // The dispatch pump digests the live config after reserving a lease;
    // refuse here, before it becomes live, a configuration it cannot digest
    // (for example one with a cycle, which structuredClone accepts).
    configDigest(copiedConfig);
    return Object.freeze({
      config: copiedConfig,
      authorizedTools,
      ...(rule === undefined ? {} : { launchToolRule: normalizeLaunchToolRule(rule) }),
    });
  } catch {
    return undefined;
  }
}

function activeToolSnapshot(pi: unknown): string[] | undefined {
  if (!isRecord(pi) || typeof pi.getActiveTools !== "function") return undefined;
  const current = pi.getActiveTools();
  if (!Array.isArray(current) || !current.every((value) => typeof value === "string")) return undefined;
  return [...new Set(current.map((value) => value.trim()).filter(Boolean))];
}

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredString(value, field);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a non-empty string`);
  return value.trim();
}

function optionalInteger(value: unknown, field: string, min: number, max: number): number | undefined {
  return value === undefined ? undefined : requiredInteger(value, field, min, max);
}

function formatDuration(milliseconds: number): string {
  if (milliseconds % 3_600_000 === 0) return `${milliseconds / 3_600_000}h`;
  if (milliseconds % 60_000 === 0) return `${milliseconds / 60_000}m`;
  return `${milliseconds / 1_000}s`;
}

function requiredInteger(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${field} must be an integer between ${min} and ${max}`);
  return value as number;
}

/** Issue #309: interactive /subtask-steer modes. Non-interrupting steering is
 * listed first so it stays the default highlighted choice. */
const STEER_MODE_DEFER = "Steer without interrupting the active turn";
const STEER_MODE_INTERRUPT = "Interrupt the active turn, then steer";

async function selectTask(
  controller: BackgroundExecutionController,
  ctx: unknown,
  title: string,
  predicate: (task: BackgroundInspection["tasks"][number], inspection: BackgroundInspection) => boolean = () => true,
): Promise<{ executionId: string; taskId: string } | undefined> {
  const ui = commandUi(ctx);
  if (!ui) throw new Error("this command requires an interactive selector UI or explicit IDs");
  const choices = controller.list().flatMap((inspection) => inspection.tasks
    .filter((task) => predicate(task, inspection))
    .map((task) => ({
      executionId: inspection.executionId,
      taskId: task.taskId,
      label: `${task.definition.title} · ${task.state} · ${task.taskId} · ${inspection.executionId}`,
    })));
  if (choices.length === 0) throw new Error("no matching background subtasks are available");
  const selected = await ui.select(title, choices.map((choice) => choice.label));
  const choice = choices.find((candidate) => candidate.label === selected);
  return choice ? { executionId: choice.executionId, taskId: choice.taskId } : undefined;
}

/** #120: defaults for the plain-text /subtask-add submission. The prompt is
 * preserved as the instructions with only the established command-argument
 * surrounding-whitespace trim (interior whitespace is untouched); the title
 * derives from it, and the single acceptance criterion restates the
 * instructions without inventing any additional task requirement. Kind
 * defaults to execute and the workspace to the current session workspace (the
 * SubtasksStart defaults). */
function plainTextSubtaskDefinition(prompt: string): BackgroundTaskDefinition {
  const instructions = prompt.trim();
  return {
    title: clipPlain(instructions, 80),
    instructions,
    acceptanceCriteria: ["The task instructions are completed as written."],
  };
}

function commandUi(ctx: unknown): CommandUi | undefined {
  if (!(isRecord(ctx) && isRecord(ctx.ui) && typeof ctx.ui.select === "function")) return undefined;
  // Delegate to the live host UI object (prototype chain) so members beyond
  // this interface — the native editor bridge seams the shared text field
  // seam drives — keep working, and carry the command context's run mode for
  // the interactive-TUI guard (issue #26).
  const ui = Object.create(ctx.ui) as CommandUi;
  if (typeof ctx.mode === "string") ui.mode = ctx.mode;
  return ui;
}

function words(value: string): string[] {
  return value.trim().split(/\s+/).filter(Boolean);
}

function splitFirst(value: string): [string | undefined, string] {
  const trimmed = value.trim();
  if (!trimmed) return [undefined, ""];
  const boundary = trimmed.search(/\s/);
  return boundary < 0 ? [trimmed, ""] : [trimmed.slice(0, boundary), trimmed.slice(boundary).trim()];
}

function formatUserCommandResult(value: unknown): string {
  const inspections = Array.isArray(value) ? value : [value];
  // #823: call-local durability warnings lead the human result verbatim.
  const prefix = inspections
    .map(durabilityWarningOf)
    .filter((warning): warning is string => warning !== undefined)
    .map((warning) => `${formatDurabilityWarningLine(warning)}\n`)
    .join("");
  const lines: string[] = [];
  for (const inspection of inspections) {
    if (!isRecord(inspection) || typeof inspection.executionId !== "string" || !Array.isArray(inspection.tasks)) continue;
    const archivedCount = typeof inspection.archivedCount === "number" ? inspection.archivedCount : 0;
    lines.push(`${typeof inspection.kind === "string" ? inspection.kind : "background"} group ${inspection.executionId} (${inspection.activeCount ?? 0} active${archivedCount > 0 ? `, ${archivedCount} archived task(s) not listed; inspect by taskId for exact history` : ""})`);
    for (const task of inspection.tasks) {
      if (!isRecord(task)) continue;
      const title = isRecord(task.definition) && typeof task.definition.title === "string" ? task.definition.title : "task";
      lines.push(`  ${String(task.taskId)}  ${String(task.state)}  ${title}`);
      if (typeof task.summary === "string" && task.summary.trim()) lines.push(`    ${task.summary.trim()}`);
      if (Array.isArray(task.commands)) {
        const command = task.commands.at(-1);
        if (isRecord(command) && typeof command.action === "string" && typeof command.status === "string") {
          lines.push(`    latest command: ${command.action} ${command.status}${typeof command.error === "string" ? ` — ${command.error}` : ""}`);
        }
      }
    }
  }
  if (lines.length > 0) return `${prefix}review gate subtasks:\n${lines.join("\n")}`;
  return `${prefix}review gate subtasks: ${JSON.stringify(value)}`;
}

async function notifyUserCommand(
  ctx: unknown,
  fallback: ((message: string) => void | Promise<void>) | undefined,
  message: string,
  level: "info" | "warning" | "error",
): Promise<void> {
  if (isRecord(ctx) && isRecord(ctx.ui) && typeof ctx.ui.notify === "function") {
    await ctx.ui.notify(message, level);
    return;
  }
  await fallback?.(message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
