import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExecutorPoolEntry, ReviewGateConfig, ScheduledTaskReviewOverride } from "../config";
import { admittedPiCommandOrUndefined } from "../pi-invocation";
import {
  effectiveReviewEvidenceSettings,
  resolvedWorkerResource,
  resolvedWorkerRoute,
  subtaskModelSelectionEnabled,
  workerMessagesEnabled,
  workerResourceSupportsResearch,
} from "../config";
import { expandHomePath } from "../apply-patch/paths";
import type { ReviewGateState } from "../state";
import { rememberReviewCheckpointFailure } from "../review-checkpoint-failure";
import { configDigest, type ExecutionAssociationsSnapshot } from "../session-state";
import { ConflictGateStore, cloneConflictGate, conflictGatePrompt, type ConflictGate as BackgroundConflictGate } from "./conflict-gate-store";
import {
  EFFECT_GUARD_ADD_REVOKED,
  EFFECT_GUARD_CONTINUE_REVOKED,
  EFFECT_GUARD_FORCE_MERGE_REVOKED,
  EFFECT_GUARD_INSPECT_REVOKED,
  EFFECT_GUARD_INTERRUPT_MERGE_REVOKED,
  EFFECT_GUARD_INTERRUPT_REVOKED,
  EFFECT_GUARD_START_REVOKED,
  EFFECT_GUARD_STEER_REVOKED,
  effectGuardCurrent,
  requireEffectGuard,
  type ControllerEffectGuard,
} from "./effect-guard";
import {
  OWNER_TRANSITION_FORCE_MERGE_REFUSAL,
  RecoveryCommands,
  durabilityFailure,
  type BackgroundForceMergeInput,
  type BackgroundMarkCleanResult,
  type GateChanges,
} from "./recovery-commands";
import {
  isExecutionPathPositivelyAbsent,
  isRestoredTaskReferenceReleased,
  inspectCollectedBundleReference,
  reconcileExecutionRestore,
  type ExecutionRestoreLiveState,
  type ExecutionRestoreResult,
} from "./restore-reconciliation";
import { checkRestoredTask, hasQueuedInPlaceContinuation, pauseForRefusedCheck, restartRestoredTask } from "./restore-task-decisions";
import { RestoreWalkStateMachine, type RestoreWalkClaims } from "./restore-walk";
import {
  GROUP_VERSION,
  INLINE_SETTLED_TASK_LIMIT,
  MAX_UNSETTLED_TASKS_PER_EXECUTION,
  removeOwnedExecutionRoot,
  ownedWaveRoot,
  removeOwnedWaveRoot,
  type BackgroundExecutionGroup,
} from "./background-group-store";
import { BackgroundGroupJournal } from "./background-group-journal";
import type { ExecutorPoolLease } from "./executor-pool";
import { workerModelName, type SubtaskModelInventory } from "./model-selection";
import {
  WorkerDispatch,
  type DispatchOwner,
  type DispatchRequest,
  type LaunchNotice,
  type WorkerCapacitySnapshot,
  type WorkerLaunch,
  type WorkerReservation,
  type WorkerRun,
  type WorkerRunReports,
} from "./worker-dispatch";
import { applyExecutorIdentity } from "./task-lifecycle-helpers";
import { captureWorkerReviewEvidencePolicy } from "./review-evidence-policy";
import { inPlaceWorkerCanResume } from "./inplace/coordinator";
import { inspectOperationForGit, readOperationTask, readVerifiedAcceptedResult, restoreRecoveryRoute, verifyContinuationEvidence, verifyInPlaceContinuation, verifyRecoveryCheckpoint, type RestoreRecoveryRoute } from "./operation-actions";
import type { OperationRecord, ReattachmentBundle } from "./operation-record";
import { createReattachmentBundle, operationOwnershipStatus, operationRecordPath, readOperationRecord } from "./operation-record";
import {
  readRetiredCensusOperation,
  reconcileRetiredActivity as reconcileRetiredActivityReader,
  taskOwnsUnsettledWork,
  type CensusOperationEvidence,
  type RetiredExecutionCensusInventory,
} from "./retired-activity-census";
import { readTaskEvidence, type SubtaskEvidenceRead, type SubtaskEvidenceSelector } from "./subtask-evidence";
import {
  RETIRED_ACTIVITY_CENSUS_DISCARDED,
  isOwnedActivityActive,
  registerOwnedActivitySource,
  type OwnedActivityIntentRefresh,
  type OwnedActivitySourceHandle,
  type RetiredOwnedActivityReconciliation,
  type RetiredOwnedActivityTokens,
} from "../session-host/owned-activity";
import {
  appendActivity,
  cloneTask,
  excludeDowntime,
  isActiveTaskState,
  isArchivableTaskState,
  isInPlaceKind,
  MAX_ACTIVITY,
  newTask,
  mayHoldLiveGit,
  salvageEvidenceRequiresRetention,
  taskTiming,
  workerRouteKeyForKind,
  type BackgroundActivityEvent,
  type BackgroundCommandRecord,
  type BackgroundTaskDefinition,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
  type BackgroundTaskState,
  type BackgroundTaskTimingSummary,
} from "./task-state";
import { resolveUnverifiedForceMergeBundle, sameWorkspaceGate } from "./force-merge-salvage";
import { deriveGroupConfig, resolveGroupRoute } from "./scheduled-group-config";
import { ParentCheckpointLedger, type ParentReviewHost, type ParentCheckpointSaveResult } from "./parent-checkpoint-ledger";
import { WakeDelivery, type ManagedNativeEventSink } from "./wake-delivery";
import { bindApplicationSession, logTaskEvent, logTasksAdmitted, readApplicationSession, transitionTask, type ApplicationSessionReader } from "./application-log";
import { SubtaskIndicator } from "./subtask-indicator";
import { runResearchContinuation, runResearchFresh, researchWorktree } from "./research-task-lifecycle";
import { assertWorktreeBelongsToRepo, requireResearchContinuationCheckpoint, requireUnchangedResearchWorkspace } from "./wave-worker";
import { runInPlaceTaskContinuation, runInPlaceTaskFresh } from "./inplace-task-lifecycle";
import { runWaveTaskContinuation, runWaveTaskFresh } from "./wave-task-lifecycle";
import type {
  LifecycleActivity,
  LifecycleBookkeeping,
  LifecycleConfig,
  LifecycleDispatch,
  LifecycleExecutor,
  LifecycleGates,
  LifecycleIndicator,
  LifecycleLiveControl,
  LifecyclePersistence,
  LifecycleSteering,
  LifecycleWake,
  PersistedGroupRevision,
} from "./task-lifecycle-services";
import type { InPlaceLifecycleDeps } from "./inplace-task-lifecycle";
import type { ResearchLifecycleDeps } from "./research-task-lifecycle";
import type { WaveLifecycleDeps } from "./wave-task-lifecycle";
import {
  captureRejectionSummary,
  completionGroupAggregateLines,
  finalRuntime,
  restorePauseNotice,
  type SubtaskWakeActor,
  type SubtaskWakeKind,
} from "./subtask-notifications";
import { notifyDispatchCards } from "./dispatch-cards";
import type { ExecutorLiveControl, SubtaskDispatchRecord } from "./types";
import { isCleanupUnconfirmed, killedChildrenClosed } from "../checkpoint/errors";
import { isWaveChildCloseUnconfirmedError, readWaveCaptureRecord, waveCaptureEntryRejectionOf } from "./wave-repository";
import { MAX_CLEANUP_REFUSALS } from "./native-session-refs";
import type { StartLiveness } from "../tool-call-fingerprint";

/**
 * Finding 13: the controller no longer owns pure task-state/timing
 * bookkeeping (./task-state), durable group/archive format mechanics
 * (./background-group-store), or widget view-model rendering
 * (./subtask-widget). Finding 14 moves notification policy, event
 * formatting, and the L8 bounded failure diagnostic to ./subtask-notifications;
 * the original public surface of this module is preserved via the re-exports
 * below. Finding 15 bounds execution persistence and top-off scaling here:
 * unsettled tasks are capped per execution, settled tasks beyond a small
 * recent inline window are evicted to their independently addressed archives
 * after each durable save (aggregate counts keep completion notifications
 * truthful), restore hydrates only the bounded window, and exact historical
 * (executionId, taskId) inspection/recovery lazily loads and integrity-checks
 * the compacted archive. Routine save/widget work therefore stays
 * proportional to bounded live/recent state instead of lifetime tasks.
 */
export { formatWatchEvent } from "./subtask-notifications";
import { withWatchObserver } from "./watch-events";
import { withWorkerMessages } from "./worker-message-context";
import type { WatchRules } from "./watch-pattern";
export type { WakeFailureDiagnostic } from "./subtask-notifications";
export {
  BACKGROUND_TASK_STATES,
  isActiveTaskState,
  isArchivableTaskState,
  isForceMergeCandidateTaskState,
  isInterruptibleTaskState,
  stateFromContinuationProgress,
  stateFromWaveProgress,
} from "./task-state";
export { INLINE_SETTLED_TASK_LIMIT, MAX_UNSETTLED_TASKS_PER_EXECUTION };
export type {
  BackgroundActivityEvent,
  BackgroundCommandRecord,
  BackgroundStateTransition,
  BackgroundTaskDefinition,
  BackgroundTaskKind,
  BackgroundTaskRecord,
  BackgroundTaskState,
  BackgroundTaskTimingSummary,
} from "./task-state";
export type { BackgroundExecutionGroup } from "./background-group-store";
// #237: the parent-checkpoint ownership ledger lives in
// ./parent-checkpoint-ledger; the session writer's receipt protocol keeps its
// original public surface via the re-exports below.
export { acknowledgeOwnerRetiringSave } from "./parent-checkpoint-ledger";
export type { ParentCheckpointSaveResult } from "./parent-checkpoint-ledger";
// #237: the in-place completion prose helpers ship from their lifecycle home
// (./inplace-task-lifecycle); the original public surface is preserved here.
export {
  INPLACE_COMPLETION_MAX_NAMED_PATHS,
  buildInPlaceCompletionLines,
  formatInPlaceChangedPaths,
  formatInPlaceExternalPaths,
  inPlaceChangedLine,
  inPlaceExternalLine,
  inPlaceFailureError,
  inPlaceLimitLines,
  inPlaceReviewDisposition,
} from "./inplace-task-lifecycle";
// #154: conflict-gate storage/validation moved to ./conflict-gate-store; the
// original public surface of this module is preserved via the re-export below.
export type { ConflictGate as BackgroundConflictGate } from "./conflict-gate-store";
// The per-call lifecycle guard and its fixed refusals (./effect-guard), and the
// recovery commands' inputs and results (./recovery-commands), keep their
// original public surface here.
export {
  EFFECT_GUARD_ADD_REVOKED,
  EFFECT_GUARD_CONTINUE_REVOKED,
  EFFECT_GUARD_FORCE_MERGE_REVOKED,
  EFFECT_GUARD_INSPECT_REVOKED,
  EFFECT_GUARD_INTERRUPT_MERGE_REVOKED,
  EFFECT_GUARD_INTERRUPT_REVOKED,
  EFFECT_GUARD_MARK_CLEAN_REVOKED,
  EFFECT_GUARD_START_REVOKED,
  EFFECT_GUARD_STEER_REVOKED,
  type ControllerEffectGuard,
} from "./effect-guard";
export type { BackgroundForceMergeInput, BackgroundMarkCleanAggregate, BackgroundMarkCleanResult } from "./recovery-commands";

/** Durable forced-salvage provenance and landing-source identity live in
 *  ./force-merge-salvage; pure scheduled route/config derivations live in
 *  ./scheduled-group-config. The controller keeps consuming them at their
 *  existing call points. */
const RECENT_ACTIVITY_LIMIT = 10;
/** #682: fixed refusal of a guarded interrupt during an owner transition (detach or restore); it names no other owner's state. */
const OWNER_TRANSITION_INTERRUPT_REFUSAL = "Interrupt refused: the owning session is changing (detach or restore in progress); no interrupt was recorded or delivered.";

/** #745: the actual merge target and its scoped conflict prompt, if still attached. */
export type ForceMergeFailureContext =
  | {
    readonly resolved: true;
    readonly executionId: string;
    readonly taskId: string;
    /** Prompt for this session's active gates blocking the resolved workspace. */
    readonly conflictPrompt?: string;
  }
  | { readonly resolved: false; readonly reason: string };

export interface BackgroundSchedulingSnapshot extends WorkerCapacitySnapshot {
  dispatchPending: number;
  dispatchAssigned: number;
  globallyDispatchPending: number;
}

interface RecentBackgroundActivity {
  taskId: string;
  title: string;
  event: BackgroundActivityEvent;
}

export interface BackgroundControllerRestoreOptions {
  /** False when a caller supplies empty fallback data after a failed restore. */
  authoritative?: boolean;
  /** Exact host session owner for this restore; retained roots keep their captured session cwd. */
  sessionOwner?: string;
}

/**
 * One restore() call as an owner handoff. It is current only while it is the
 * newest restore and nothing detached since its own initial detach.
 */
interface RestoreOwner {
  readonly restore: symbol;
  /** The detach epoch this restore attaches under; unset until its initial detach began. */
  epoch?: number;
}

/**
 * Issue #26 overlap semantics: a scheduled run blocks its entry's next
 * occurrence while any task is unsettled. Terminal outcomes are landed,
 * reported (research success), failed, and interrupted; every other state
 * — including conflicted, paused_recoverable, and
 * stopped_for_application_exit — keeps the entry occupied until it is
 * resolved or terminalized through the ordinary recovery paths.
 */
const SCHEDULED_SETTLED_STATES: ReadonlySet<BackgroundTaskState> = new Set([
  "landed",
  "reported",
  "failed",
  "interrupted",
]);

function isSettledScheduledState(state: BackgroundTaskState): boolean {
  return SCHEDULED_SETTLED_STATES.has(state);
}

/**
 * #682: one fresh read of a host-only controller's canonical activity census.
 * `complete` carries the exact current activity-intent tokens verified by
 * the census and still current when the read returned; `incomplete` means the
 * count is unknown, never zero. `settling` carries no count either: the census
 * was refused only because this same owner has a durable save or a
 * Start/recovery/continuation admission in flight, and that gate signals
 * subscribers again when it settles. It never proves a value; a display may
 * keep its last same-scope reading until the follow-up read lands.
 */
export type HostActivityCensusRead =
  | { readonly status: "complete"; readonly count: number; readonly tokens: ReadonlySet<string> }
  | { readonly status: "incomplete" }
  | { readonly status: "settling" };

/**
 * #682: per-owner view of one controller's existing activity census for a
 * trusted host that owns the controller without the process-global Pi
 * reporter registry. It keeps no token mirror or counter: every read runs the
 * same census the Pi registry's refresh pass runs, and subscribers receive the
 * same lifecycle/readiness/intent signals the Pi registry receives.
 */
export interface HostActivityCensus {
  /** Review-only fence; a terminal task can still be preparing its wake. */
  reviewActivityRevision?(): number | undefined;
  /** #1209: tasks whose unresolved landing conflict holds the parent review,
   * by the same rule as Pi's review readiness. {@link read} never counts them. */
  reviewConflicts?(): readonly string[];
  /** Run the canonical census now (read-only); fail closed to incomplete. */
  read(): Promise<HostActivityCensusRead>;
  /**
   * Observe this controller's activity signals. Notifications are coalesced
   * and delivered asynchronously; a listener re-reads rather than counting.
   * A listener's synchronous throw or rejected promise is contained.
   */
  subscribe(listener: () => void | Promise<void>): () => void;
}

/**
 * #682: host-local activity source for one controller incarnation. It
 * implements the incarnation handle the controller already drives, but stores
 * no tokens and no completeness flag: every handle call is a signal only, and
 * activity is always re-derived from the controller's own census. It never
 * touches (or activates) the process-global Pi registry, so independent native
 * owners never share, supersede, or retire one another's source.
 */
function createHostActivitySource(): {
  handle: OwnedActivitySourceHandle;
  subscribe(listener: () => void | Promise<void>): () => void;
} {
  const listeners = new Set<() => void>();
  let scheduled = false;
  let retired = false;
  const signal = (): void => {
    if (scheduled || listeners.size === 0) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A failing observer cannot affect the controller or other observers.
        }
      }
    });
  };
  const handle: OwnedActivitySourceHandle = {
    category: "backgroundTasks",
    source: "execution",
    incarnation: randomUUID(),
    get retired(): boolean {
      return retired;
    },
    acquire: signal,
    release: signal,
    markUncertain: signal,
    resolveUncertainty: signal,
    acquireIntent: signal,
    releaseIntent: signal,
    markIntentUncertain: signal,
    resolveIntentUncertainty: signal,
    requestIntentRefresh: signal,
    retire(): void {
      retired = true;
      signal();
    },
  };
  return {
    handle,
    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("A host activity listener must be a function.");
      // An async observer (for example one that awaits read()) must never
      // surface as an unhandled rejection in the owning host.
      const entry = (): void => {
        void Promise.resolve(listener()).catch(() => undefined);
      };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
  };
}

interface BackgroundControllerInput {
  pi: unknown;
  config: ReviewGateConfig;
  state: ReviewGateState;
  /** #1209: the parent review of a host that keeps it outside `config`,
   * `state` and `onAssociationsChanged`. Pi hosts never pass it. */
  parentReview?: ParentReviewHost;
  cwd: () => string;
  notify?: (message: string) => void | Promise<void>;
  /**
   * #682: explicit native owner sink for canonical managed outcome and
   * one-shot Watch events (see ManagedNativeEventSink). Pi hosts never pass it.
   */
  nativeEventSink?: ManagedNativeEventSink;
  workerMessagesEnabled?: () => boolean;
  workerMessageDeliveryCurrent?: () => boolean;
  /** #1309: the owning conversation's ids for application-log correlation only. */
  applicationSession?: ApplicationSessionReader;
  /**
   * #682: host-only per-owner activity census (see HostActivityCensus). When
   * true, this controller's existing census is driven through a host-local
   * source instead of the process-global Pi registry. Requires an absent Pi;
   * Pi hosts never pass it and keep their registry source unchanged.
   */
  hostActivityCensus?: true;
  /**
   * #682: trusted, host-only admitted Pi executable for this controller's
   * canonical Pi worker and Pi model reviewer launches. Validated once at
   * construction (non-empty absolute path) and refused beside a Pi host.
   * Runtime only: it is never persisted, projected, or read from settings.
   * Absent keeps every Pi launch on the default `pi` resolution.
   */
  admittedPiCommand?: string;
  /** Only true or a save-and-retirement receipt confirms a durable parent sidecar write. */
  onAssociationsChanged?: (associations: ExecutionAssociationsSnapshot) => ParentCheckpointSaveResult | Promise<ParentCheckpointSaveResult>;
  onExpandedViewChanged?: (expanded: boolean) => void | Promise<void>;
  /**
   * #306: one-shot consumption observer at the existing dispatch-record
   * seam. Invoked for every actual transport-boundary dispatch record of a
   * SCHEDULED group (group.scheduledTaskId set), including retry/failover
   * turn deliveries of an already-consumed execution — the observer is
   * idempotent and decides eligibility itself. Never invoked for
   * non-scheduled groups or for failures before delivery.
   */
  onScheduledDispatchRecorded?: (scheduledTaskId: string) => void;
  faults?: BackgroundFaultHooks;
  /**
   * Deterministic test seam: when set, `launch` invokes this runner instead of
   * the per-kind lifecycle runner. The controller still owns every scheduling
   * responsibility — global/per-resource slot accounting, lease
   * acquisition/release, runtime registration, and rejection terminalization —
   * so tests can exercise the real pump/refill behavior at full worker counts
   * without dispatching a real process or provider call per task.
   */
  lifecycleRunner?: (
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    abort: AbortController,
    lease: ExecutorPoolLease,
  ) => Promise<void>;
}

/** Context passed to deterministic fault hooks (used by tests to inject failures). */
export interface BackgroundFaultContext {
  executionId?: string;
  taskId?: string;
  taskState?: BackgroundTaskState;
  taskStates?: BackgroundTaskState[];
  kind?: string;
}

/**
 * Deterministic fault seams. Each hook runs immediately before the corresponding
 * step; throwing from a hook simulates that step failing.
 */
export interface BackgroundFaultHooks {
  materializeLandingConflicts?: (context: BackgroundFaultContext) => unknown;
  checkpointParent?: (context: BackgroundFaultContext) => unknown;
  save?: (context: BackgroundFaultContext) => unknown;
  publishAssociations?: (context: BackgroundFaultContext) => unknown;
  currentActivityCensus?: (context: BackgroundFaultContext) => unknown;
  wake?: (context: BackgroundFaultContext) => unknown;
  /**
   * #781: runs while a restore still owns the owner handoff, immediately before
   * its shared reconciliation — whose absence probes await — and after the
   * restore's own accounting settled.
   */
  restoreReconciling?: (context: BackgroundFaultContext) => unknown;
  /**
   * #781: runs immediately before a legacy bundle's collection probe, which
   * awaits. A detach that completes there supersedes this restore's epoch, so
   * the walk must not begin a canonical adoption that would attach and publish
   * the old task under the new owner.
   */
  restoreAdopting?: (context: BackgroundFaultContext) => unknown;
  /** Runs after markClean's awaited marker validation, before it re-checks ownership and commits. */
  markCleanValidated?: (context: BackgroundFaultContext) => unknown;
  /** Runs after force-merge's recorded, read-only pre-lease work, just before it requests the source lease. */
  forceMergeBeforeLease?: (context: BackgroundFaultContext) => unknown;
  /** Runs inside force-merge's tracked source preparation, after the preparation itself returned. */
  forceMergeSourcePrepared?: (context: BackgroundFaultContext) => unknown;
}

export interface BackgroundInspection {
  /** Call-local evidence only; never a claim about the restored snapshot. */
  durabilityWarning?: string;
  executionId: string;
  kind: BackgroundTaskKind;
  revision: number;
  root: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  peakConcurrency: number;
  activeCount: number;
  /** Lifetime tasks ever admitted to this execution (truthful total). */
  historicalCount: number;
  /**
   * Finding 15: settled tasks persisted only in their per-task archives and
   * therefore omitted from `tasks` here; recover them by exact taskId.
   */
  archivedCount: number;
  scheduling: BackgroundSchedulingSnapshot;
  /** Issue #33: bounded evidence navigation result (only for evidence-mode inspect). */
  evidence?: SubtaskEvidenceRead;
  /**
   * #93: the exact task ids created by the add() call that produced this
   * inspection — `tasks` is the whole execution inventory, so original Add
   * cards select their own tasks by these ids (never by title or instruction
   * matching). Absent on start/inspect results.
   */
  addedTaskIds?: string[];
  /**
   * #117: group aggregate folded into the direct tool result when a
   * synchronous landing's completion wake is suppressed because the model's
   * own tool result already confirms it (force-merge / interrupt-with-merge).
   * Absent whenever a completion wake is still delivered for the landing.
   */
  completionAggregate?: string;
  conflictGate?: BackgroundConflictGate;
  tasks: Array<BackgroundTaskRecord & {
    timing: BackgroundTaskTimingSummary;
    dispatchState?: "waiting_for_capacity" | "assigned_starting";
    artifactDir?: string;
    liveControl?: { adapter: string; generation: number; protocol?: string; steer: boolean; interrupt: boolean };
  }>;
}

/** #1371: one task's own outcome of a multi-task steer. */
export interface BackgroundSteerOutcome {
  taskId: string;
  title: string;
  /** Task state when the call returned. */
  state: BackgroundTaskState;
  /** `skipped`: the task could not take steering, so no command was recorded for it. */
  status: BackgroundCommandRecord["status"] | "skipped";
  /** Why the task was skipped or its steer failed. */
  detail?: string;
  durabilityWarning?: string;
}

export interface BackgroundMultiSteerResult {
  executionId: string;
  kind: BackgroundTaskKind;
  scope: "selected" | "all";
  instructionId: string;
  interrupt: boolean;
  /** No steer failed, and every skipped task had simply finished in a whole-group steer. */
  complete: boolean;
  outcomes: BackgroundSteerOutcome[];
  /** Whole-group steers only: finished tasks held only in the archive, never listed in `outcomes`. */
  archivedCount: number;
}

/**
 * In-memory dispatch provenance projection for original SubtasksStart/SubtasksAdd
 * tool cards (#93). Read directly from the authoritative task records at render
 * time: no inspection call, no filesystem I/O, no duplicate truth state.
 * Absent `dispatch`/`initialDispatch` means not yet sent — nothing fabricated.
 */
export interface SubtaskCardDispatchViewTask {
  taskId: string;
  /** Authoritative current state of the live task record. */
  state: BackgroundTaskState;
  /** Queued-only dispatch detail, mirroring inspection's dispatchState. */
  dispatchState?: "waiting_for_capacity" | "assigned_starting";
  initialDispatch?: SubtaskDispatchRecord;
  dispatch?: SubtaskDispatchRecord;
}

export interface SubtaskCardDispatchView {
  executionId: string;
  kind: BackgroundTaskKind;
  /** Target checkout the group captures from and lands into. */
  targetWorkspace: string;
  tasks: SubtaskCardDispatchViewTask[];
}

export interface BackgroundWatchSubscription {
  executionId: string;
  /** #867: set only when the watch covers this one task instead of the group. */
  taskId?: string;
  afterMs?: number;
  armedAt: string;
  dueAt?: string;
  replaced: boolean;
}

export interface BackgroundReviewReadinessTask {
  executionId: string;
  kind: BackgroundTaskKind;
  taskId: string;
  title: string;
  state: BackgroundTaskState;
}

/**
 * Issue #26: scheduled-dispatch options. The controller only records and
 * validates them; the process-local scheduler runtime owns when they are
 * used. A pinned worker resource resolves against the CURRENT catalog at
 * dispatch time (live inheritance), and a review override is task-local:
 * `off` disables the subtask review stage without fabricating a PASS,
 * `selected` uses exactly the listed set, omitted inherits global settings.
 */
export interface ScheduledStartOptions {
  /** Stable scheduled-task entry id; persisted on the group for overlap detection across restarts. */
  scheduledTaskId?: string;
  /** Explicit worker resource id pinned for this run's tasks. */
  workerResourceId?: string;
  /** Task-local review choice frozen per run (execute groups only). */
  reviewOverride?: ScheduledTaskReviewOverride;
  /** Hashed SubtasksStart-equivalent input used to identify matching active groups. */
  startCallFingerprint?: string;
  /**
   * Issue #222 (partial #215): causal-ordering gate for the shared
   * non-model-initiated launch notice. The controller holds every result
   * notification for this execution behind this promise until the launch
   * notice resolves, so a subtask that settles milliseconds after admission
   * can never deliver its outcome before the notice naming it. The gate is
   * process-local, never persisted, and resolved by the dispatcher after its
   * bounded delivery attempt, including an uncertain or failed send.
   */
  launchNoticeGate?: Promise<void>;
  /**
   * #682: optional trusted per-call lifecycle guard (see
   * {@linkcode ControllerEffectGuard}). Process-local, never persisted, and
   * never derived from request params. Omitted (every Pi call) keeps the
   * existing start semantics exactly.
   */
  effectGuard?: ControllerEffectGuard;
  /**
   * #673: the model each task must start on now, by task index; undefined
   * entries follow the priority order. If any cannot start, the call is
   * refused with nothing attached.
   */
  models?: readonly (string | undefined)[];
}

/**
 * #1371: how long a multi-task steer waits for transports before it reports
 * what each task's steer reached. Well inside the shortest tool-call limit of
 * any harness (Codex's 60 s relay limit), so the report always arrives.
 */
export const MULTI_STEER_ACKNOWLEDGEMENT_WAIT_MS = 30_000;

function steerSkipReason(task: BackgroundTaskRecord): string {
  if (isArchivableTaskState(task.state)) return `already finished (${task.state})`;
  if (isActiveTaskState(task.state)) return `${task.state}: no executor startup or live turn can accept steering`;
  if (task.state === "conflicted") return "stopped (conflicted): resolve its conflicts in the main workspace, then call SubtasksMarkClean";
  return `stopped (${task.state}): use SubtasksContinue if it should resume`;
}

/**
 * #682: a guarded Continue's recovery fence: `beforeUpdate` re-checks the
 * guard after recovery's awaits, immediately before its first task update.
 * No guard: no options, so recovery is exactly as before.
 */
function continuationRecoveryFence(guard: ControllerEffectGuard | undefined): { beforeUpdate: () => void } | undefined {
  return guard === undefined ? undefined : { beforeUpdate: () => requireEffectGuard(guard, EFFECT_GUARD_CONTINUE_REVOKED) };
}

/**
 * Owned-work observation for native session cards (the execution component of
 * `backgroundTasks`). The source is registered by the authoritative controller
 * lifecycle, not at module load, and starts UNCERTAIN: the category stays
 * unknown until `restore()` has accounted for this controller's owned set and
 * whenever restoration or ownership verification fails. Positive task-id
 * tokens track active/queued logical work plus every unsettled owned runtime
 * or unverified operation association, and are never released merely because
 * an in-memory task index was cleared. The registry stays inert (no IO, no
 * observation) until the authenticated session-host reporter opts in. This is
 * a count of logical owned work units, not of PIDs or processes.
 */

/**
 * Pure ownership predicate for one task (shared with focused synthetic tests).
 * A task still owns unsettled background work when it is queued/active, when a
 * live executor runtime or force-merge exists, or when it is non-archivable and
 * shows any evidence that it was started: a durable continuation bundle, a wave
 * root, an in-place operation record, or a non-zero lifecycle generation. A
 * missing continuation bundle is NOT proof of writer settlement (in-place
 * settlement clears it, and wave recovery can fail before it is assigned), so
 * started work is retained until an authoritative archivable outcome exists.
 * Undispatched tasks (generation 0, no anchors) release normally.
 */
export { taskOwnsUnsettledWork };

/**
 * Pure ACTIVITY-INTENT predicate for one task (shared with focused synthetic
 * tests): true while the task is admitted/queued or actively capturing,
 * running, reviewing, accepted, waiting to land, or landing, or while it has an
 * in-flight force-merge operation. Unlike `taskOwnsUnsettledWork`, retained
 * cleanup/recovery anchors (a resumable continuation bundle, wave root, in-place
 * operation record, or a non-zero lifecycle generation) do NOT count: a
 * stopped/paused/failed task is not activity merely because its artifacts are
 * still owned. An actual force-merge operation is activity while it executes
 * even if the task's terminal state has not changed, and a queued task counts
 * immediately. A pending continuation admission validation does NOT count: only
 * the accepted, queued transition does. A conflict gate with no active writer
 * does not count.
 */
export function taskHasActiveIntent(
  task: { state: BackgroundTaskRecord["state"] },
  hasForceMerge: boolean,
): boolean {
  return isActiveTaskState(task.state) || hasForceMerge;
}

export class BackgroundExecutionController {
  private readonly groups = new Map<string, BackgroundExecutionGroup>();
  /** Owner of this controller incarnation's positive owned-work tokens. */
  private readonly ownedActivity: OwnedActivitySourceHandle;
  /** #682: host-local census view; undefined for every Pi registry source. */
  private readonly hostActivity?: HostActivityCensus;
  /** Retained exact owner inventory survives restore/detach map clearing. */
  private retiredCensus?: RetiredExecutionCensusInventory;
  /** Async read fence for controller-local mutation during a retired census. */
  private censusRevision = 0;
  /**
   * Genuine activity lifecycle readiness: restores are the only event that can
   * attach old work, so this is a direct in-flight count (never a flag that
   * telemetry can leave stale). It is the single readiness gate the activity
   * census honours; every other activity input is derived from the controller's
   * own canonical runtime state.
   */
  private activityRestores = 0;
  private startAdmissions = 0;
  private recoveryAdmissions = 0;
  /**
   * Worker slots from claim to settlement (./worker-dispatch): capacity,
   * reservations, the pump, and live runs. The controller answers its questions
   * about owners, routes, and durable task state.
   */
  private readonly dispatch: WorkerDispatch;
  /**
   * ForceMerge and MarkClean from admission to settled evidence
   * (./recovery-commands): waiting and crossed merges, the order of clearances,
   * and the gates either changed while still running. The controller resolves a
   * merge target and keeps the owner epoch and the one set of owner commits.
   */
  private readonly recovery: RecoveryCommands;
  /** Reserve command admission before recovery's first await, including bundle adoption. */
  private readonly continuationAdmissions = new Set<string>();
  /**
   * Group persistence, archive residency, and restoration I/O
   * (./background-group-journal). The controller keeps the group registry and
   * decides which groups may be saved.
   */
  private readonly journal = new BackgroundGroupJournal({
    // State mutations always precede save(), so the active-task index is
    // synchronized in the save's synchronous section: widget and scheduler
    // reads never traverse settled history.
    beforeSerialize: (group) => {
      this.syncActiveTasks(group);
      this.wakes.retireSettledTaskWatches(group);
      // Owned-work observation: reflect this group's authoritative active set in
      // the process-local registry (inert unless the reporter opted in).
      this.reconcileOwnedActivity(group);
    },
    beforeWrite: (context) => this.input.faults?.save?.(context),
    tailSettled: () => this.signalActivityReadiness(),
  });
  // A single flush can deliver several callers' commands, including a command
  // enqueued while another caller awaited its adapter. Correlate by identity.
  private readonly steerWarnings = new WeakMap<BackgroundCommandRecord, string>();
  private readonly steeringTails = new Map<string, Promise<void>>();
  /** #175/#25: the one authoritative parent-checkpoint ledger (guards,
   * selective checkpointing, review disposition, two-owner composition and
   * receipt-gated retirement). Wave runners consume this same instance. */
  private readonly ledger: ParentCheckpointLedger;
  /** Issue #222/#117/#222: wake, watch, and launch-notice delivery state and
   *  sequencing (./wake-delivery); the controller keeps admission and every
   *  durable authority. */
  private readonly wakes: WakeDelivery;
  /**
   * Narrow lifecycle capabilities (./task-lifecycle-services) handed to the
   * extracted per-kind runners. Every durable authority — admission, the
   * group/task records, save/steering tails, command transitions, gate
   * installation, checkpoints — stays in this controller; runs and leases stay
   * in ./worker-dispatch, force-merge/markClean in ./recovery-commands. Each
   * capability is a live projection.
   */
  private readonly caps: {
    persistence: LifecyclePersistence;
    notify: (message: string) => void | Promise<void>;
    wake: LifecycleWake;
    activity: LifecycleActivity;
    dispatch: LifecycleDispatch;
    indicator: LifecycleIndicator;
    config: LifecycleConfig;
    executor: LifecycleExecutor;
    steering: LifecycleSteering;
    live: LifecycleLiveControl;
    gates: LifecycleGates;
    bookkeeping: LifecycleBookkeeping;
  };
  private readonly researchDeps: ResearchLifecycleDeps;
  private readonly inplaceDeps: InPlaceLifecycleDeps;
  private readonly waveDeps: WaveLifecycleDeps;
  private recentActivity: RecentBackgroundActivity[] = [];
  private shuttingDown = false;
  /** #1415: save failures are recorded even when a best-effort caller catches
   * them, so shutdown can finish cleanup and still report the failure. */
  private shutdownFailureState?: {
    errors: unknown[];
  };
  /** Depth of in-flight detach() calls; > 0 fences group attachment. */
  private detaching = 0;
  private detachEpoch = 0;
  /**
   * #682: identity of the restore that currently owns the owner handoff (the
   * newest one), distinct from activityRestores, which also counts superseded
   * restores still awaiting, e.g., an async diagnostic and stays a census
   * signal only. Recovery admission and the shared restore reservations
   * follow this identity, so a superseded restore can neither keep the
   * current owner's recovery refused nor keep its roots blocked.
   */
  private activeOwnerRestore?: symbol;
  /**
   * Owner-bound operations that crossed an irreversible boundary (a
   * force-merge holding the source lease, a markClean committing validated
   * clearance). detach() drains them under their original owner before it
   * clears state, so their mutations, gates, and saves can never land in the
   * next owner's attachment. Nothing registers once detach has begun: each
   * boundary checks the owner epoch in the same synchronous turn it
   * registers.
   */
  private readonly ownerCommits = new Set<Promise<void>>();
  /**
   * #682: shared across overlapping restores until the current owner handoff
   * settles (see finishOwnerRestore): the settlement records of every crossed
   * operation any
   * of them saw in flight, the execution group roots attached when each
   * began, and the coordinator reservations they hold. A superseding restore
   * therefore still reconciles changes an earlier restore already drained
   * (and whose store it already cleared), and no reserved root is released
   * until the latest restore has installed its gates.
   */
  private readonly restoringGateChanges = new Set<GateChanges>();
  private readonly restoringGateGroupRoots = new Map<string, string>();
  private readonly restoreGateReservations = new Map<string, () => void>();
  private scopedModels: string[] = [];
  /** #682: the validated, nonpersisted host-admitted Pi executable, or undefined. */
  private readonly admittedPiCommand: string | undefined;
  /**
   * #25 multi-target: one outstanding conflict gate per resolved source root.
   * Different targets keep independent gates and lease blocks, so concurrent
   * conflicts on separate repositories cannot overwrite, early-release, or
   * leak each other's block; landings into an already-gated root serialize
   * behind that root's block in the coordinator instead.
   * #154: the map, its root-keyed identity/lookups, lease blocking, and
   * unresolved-marker/sidecar validation live in ./conflict-gate-store, with
   * the same-root siblings a restore could not install (#781). The controller
   * sequences it for landings, restore, and detach; ./recovery-commands does
   * for force-merge and markClean.
   */
  private readonly conflictGates = new ConflictGateStore();
  /** Indicator presentation state (./subtask-indicator); the controller
   *  feeds live projections only. */
  private readonly indicator: SubtaskIndicator;

  constructor(private readonly input: BackgroundControllerInput) {
    // #682: read and validate the admitted Pi executable exactly once; a Pi
    // host never launches through a host-admitted path.
    const admittedPiCommand = admittedPiCommandOrUndefined(input.admittedPiCommand);
    if (admittedPiCommand !== undefined && input.pi !== undefined) {
      throw new Error("A host-admitted Pi executable cannot be combined with a Pi host.");
    }
    this.admittedPiCommand = admittedPiCommand;
    // Register this controller incarnation as UNCERTAIN: the execution
    // category stays unknown until restore() has accounted for every owned
    // association (or established that there is none). The ACTIVITY-INTENT
    // channel has its own uncertainty flag: the admitted/running set is not
    // authoritative until the same restore completes, and is resolved
    // independently so retained cleanup never keeps activity unknown.
    const hostActivityCensus: unknown = input.hostActivityCensus;
    if (hostActivityCensus !== undefined && hostActivityCensus !== true) {
      throw new Error("A host activity census must be exactly true when given.");
    }
    if (hostActivityCensus === true) {
      if (input.pi !== undefined) throw new Error("A host activity census cannot be combined with a Pi host.");
      // #682: the same census below, read per owner instead of through the
      // process-global registry; the source only signals (no tokens).
      const source = createHostActivitySource();
      this.ownedActivity = source.handle;
      this.hostActivity = {
        reviewActivityRevision: () => this.reviewActivityRevision(),
        reviewConflicts: () => this.conflictReviewReadiness().map((task) => `${task.taskId}: ${task.title}`),
        read: () => this.readHostActivityCensus(),
        subscribe: (listener) => source.subscribe(listener),
      };
    } else {
      this.ownedActivity = registerOwnedActivitySource("backgroundTasks", "execution", {
        uncertain: true,
        intentUncertain: true,
        reconcileRetired: (retained) => this.reconcileRetiredActivity(retained),
        // The registry's coalesced intent-refresh pass recovers a diverged or
        // stale loaded status from this controller's own authoritative census.
        // That fresh read is this source's ONLY activity-telemetry path: the
        // controller keeps no token mirror and no second census engine.
        refreshActivity: () => this.refreshCurrentActivityIntent(),
      });
    }
    this.dispatch = new WorkerDispatch({
      config: () => this.input.config,
      ownership: {
        lifetime: () => this.shuttingDown ? "shutdown" : this.detaching > 0 ? "detaching" : "open",
        current: (restore) => ({ epoch: this.detachEpoch, restore }),
        owns: (owner) => this.ownsDispatch(owner),
      },
      work: {
        queued: () => [...this.activeTasks.values()].filter(({ task }) => task.state === "queued"),
        awaitsWorker: ({ group, task }) => this.groups.get(group.executionId) === group && task.state === "queued",
        route: (group) => this.routeForGroup(group),
        // Issue #26: an ordinary group with no global route keeps the existing
        // silent-skip behavior; a scheduled group with a PINNED resource that no
        // longer resolves fails closed instead of queueing forever.
        refuseRoute: (request, owner) => request.group.scheduledWorkerResourceId === undefined
          ? undefined : this.failScheduledRoute(request, owner),
        preferredEntry: (task) => task.pendingContinuation
          ? continuationEntryId(task).catch(() => undefined)
          // #673: a chosen model whose launch an application exit cut short.
          : task.requestedModel !== undefined ? task.executorEntryId : undefined,
        settingsDigest: () => configDigest(this.input.config),
        launchNotice: (request, entry, preferredEntryId, settingsDigest) =>
          this.launchNotice(request, entry, preferredEntryId, settingsDigest),
        execute: (launch) => this.executeWorker(launch),
        runRegistered: () => {
          this.censusRevision += 1;
          this.updateIndicator();
        },
        runRemoved: (task) => {
          this.censusRevision += 1;
          // The owned executor runtime actually settled: reconcile its token
          // against the remaining ownership (state, force-merge, operation).
          this.syncOwnedTask(task);
        },
        slotFreed: () => {
          this.updateIndicator();
          this.signalActivityReadiness();
        },
      },
    });
    this.ledger = new ParentCheckpointLedger({
      config: () => this.input.parentReview?.config() ?? this.input.config,
      state: () => this.parentReviewState(),
      parent: () => this.input.parentReview,
      cwd: () => this.input.cwd(),
      notify: (message) => this.input.notify?.(message),
      onAssociationsChanged: (associations) => this.input.parentReview
        ? this.input.parentReview.save() : this.input.onAssociationsChanged?.(associations),
      onReviewCheckpointAdvanceFailure: rememberReviewCheckpointFailure,
      associationsSnapshot: () => this.associations(),
      addActivityContext: (context, phase, message) => {
        const group = context.executionId ? this.groups.get(context.executionId) : undefined;
        const task = context.taskId ? group?.tasks.find((candidate) => candidate.taskId === context.taskId) : undefined;
        if (task) this.addActivity(task, phase, message);
      },
      faults: () => this.input.faults,
    });
    this.wakes = new WakeDelivery({
      config: () => this.input.config,
      pi: () => this.input.pi,
      notify: (message) => this.input.notify?.(message),
      nativeEventSink: () => this.input.nativeEventSink,
      applicationSession: () => readApplicationSession(this.input.applicationSession),
      faults: () => this.input.faults,
      groupOf: (taskId) => [...this.groups.values()].find((group) => group.tasks.some((candidate) => candidate.taskId === taskId)),
      schedulingSnapshot: (group, releasingTask) => this.schedulingSnapshot(group, releasingTask),
      inspect: (executionId) => this.inspect(executionId),
      gateForTask: (executionId, taskId) => this.conflictGates.forTask(executionId, taskId),
    });
    // Narrow per-kind lifecycle capabilities (no host bag): the extracted
    // runners receive exactly the members their deps interfaces declare,
    // all evaluated live against this controller's state.
    this.caps = {
      persistence: { save: (group) => this.save(group), publishAssociations: () => this.publishAssociations() },
      notify: (message) => this.input.notify?.(message),
      wake: { wake: (task, kind, content, snapshot) => this.wake(task, kind, content, snapshot) },
      activity: { add: (task, phase, message) => this.addActivity(task, phase, message) },
      dispatch: { record: (group, task, record) => this.recordDispatch(group, task, record) },
      indicator: { update: () => this.updateIndicator() },
      config: {
        base: () => this.input.config,
        forGroup: (group) => this.groupConfig(group),
        scopedModels: () => this.scopedModels,
        admittedPiCommand: () => this.admittedPiCommand,
      },
      executor: {
        routeOf: (group) => this.routeForGroup(group),
        pool: () => this.dispatch.failoverPool(),
        acquireAfterRoute: (current, routeOf, signal) => this.dispatch.acquireFailover(current, routeOf, signal),
      },
      steering: {
        prestart: (group, task) => this.incorporatePrestartSteering(group, task),
        continuation: (group, task, instructions) => this.incorporateContinuationSteering(group, task, instructions),
        claimDeferred: (group, task) => this.takeDeferredSteering(group, task),
        failUndelivered: (task, reason) => this.failUndeliveredSteering(task, reason),
        failUndeliveredContinuation: (task, reason) => this.failUndeliveredContinuation(task, reason),
        acknowledgeInterrupt: (task) => this.acknowledgeInterrupt(task),
        flushQueued: (group, task, runtime, control) => this.flushQueuedSteering(group, task, runtime, control),
      },
      live: { runtime: (taskId) => this.dispatch.run(taskId) },
      gates: {
        install: (gate) => this.setConflictGate(gate),
        gateForTask: (executionId, taskId) => this.conflictGates.forTask(executionId, taskId),
        criticalPrompt: (gate) => this.criticalPrompt(gate),
      },
      bookkeeping: { tolerate: (task, step, run, outcome, onFailure) => this.completeLandedBookkeeping(task, step, run, outcome, onFailure) },
    };
    this.recovery = new RecoveryCommands({
      gates: this.conflictGates,
      ledger: this.ledger,
      wakes: this.wakes,
      owner: {
        epoch: () => this.detachEpoch,
        current: (epoch) => this.ownerEpochCurrent(epoch),
        inTransition: () => this.ownerTransitionInFlight(),
        shuttingDown: () => this.shuttingDown,
        attached: (group) => this.groups.get(group.executionId) === group,
        commit: (operation) => this.trackOwnerCommit(operation),
        mergeChanged: (task, at) => this.forceMergeChanged(task, at),
      },
      records: {
        ...this.caps.persistence,
        find: (executionId, taskId) => {
          const group = this.groups.get(executionId);
          const task = group?.tasks.find((candidate) => candidate.taskId === taskId);
          return group && task ? { group, task } : undefined;
        },
        recoverAssociation: (group, task, beforeUpdate) =>
          this.recoverTaskAssociation(group, task, undefined, { tolerateUnverifiedCheckpoint: true, beforeUpdate }),
        inspect: (group, task) => this.inspect(group.executionId, task.taskId),
        completionAggregate: (group, task) =>
          completionGroupAggregateLines(group, this.schedulingSnapshot(group, task)).join("\n"),
      },
      activity: this.caps.activity,
      bookkeeping: this.caps.bookkeeping,
      indicator: this.caps.indicator,
      live: {
        config: () => this.input.config,
        parentState: () => this.parentReviewState(),
        faults: () => this.input.faults,
      },
    });
    this.researchDeps = {
      persistence: this.caps.persistence,
      notify: this.caps.notify,
      wake: this.caps.wake,
      activity: this.caps.activity,
      dispatch: this.caps.dispatch,
      indicator: this.caps.indicator,
      config: {
        base: this.caps.config.base,
        scopedModels: this.caps.config.scopedModels,
        admittedPiCommand: this.caps.config.admittedPiCommand,
      },
      executor: { acquireAfterRoute: this.caps.executor.acquireAfterRoute, routeOf: this.caps.executor.routeOf },
      steering: {
        prestart: this.caps.steering.prestart,
        continuation: this.caps.steering.continuation,
        claimDeferred: this.caps.steering.claimDeferred,
        failUndelivered: this.caps.steering.failUndelivered,
        acknowledgeInterrupt: this.caps.steering.acknowledgeInterrupt,
        flushQueued: this.caps.steering.flushQueued,
      },
      live: this.caps.live,
    };
    this.inplaceDeps = {
      persistence: this.caps.persistence,
      notify: this.caps.notify,
      wake: this.caps.wake,
      activity: this.caps.activity,
      dispatch: this.caps.dispatch,
      indicator: this.caps.indicator,
      config: {
        forGroup: this.caps.config.forGroup,
        scopedModels: this.caps.config.scopedModels,
        admittedPiCommand: this.caps.config.admittedPiCommand,
      },
      executor: { acquireAfterRoute: this.caps.executor.acquireAfterRoute, routeOf: this.caps.executor.routeOf },
      steering: {
        prestart: this.caps.steering.prestart,
        continuation: this.caps.steering.continuation,
        claimDeferred: this.caps.steering.claimDeferred,
        failUndelivered: this.caps.steering.failUndelivered,
        acknowledgeInterrupt: this.caps.steering.acknowledgeInterrupt,
        flushQueued: this.caps.steering.flushQueued,
      },
      live: this.caps.live,
      artifactDir: (group, task) => this.inplaceArtifactDir(group, task),
    };
    this.waveDeps = {
      persistence: this.caps.persistence,
      notify: this.caps.notify,
      wake: this.caps.wake,
      activity: this.caps.activity,
      dispatch: this.caps.dispatch,
      indicator: this.caps.indicator,
      config: {
        base: this.caps.config.base,
        forGroup: this.caps.config.forGroup,
        scopedModels: this.caps.config.scopedModels,
        admittedPiCommand: this.caps.config.admittedPiCommand,
      },
      executor: { pool: this.caps.executor.pool },
      steering: {
        prestart: this.caps.steering.prestart,
        continuation: this.caps.steering.continuation,
        claimDeferred: this.caps.steering.claimDeferred,
        failUndelivered: this.caps.steering.failUndelivered,
        acknowledgeInterrupt: this.caps.steering.acknowledgeInterrupt,
        flushQueued: this.caps.steering.flushQueued,
      },
      live: this.caps.live,
      gates: this.caps.gates,
      bookkeeping: this.caps.bookkeeping,
      ledger: this.ledger,
      state: () => this.parentReviewState(),
      faults: () => this.input.faults,
    };
    this.indicator = new SubtaskIndicator({
      config: () => this.input.config,
      activeTaskEntries: () => [...this.activeTasks.values()],
      isRuntimeActive: (taskId) => this.dispatch.isRunning(taskId),
      conflictGatePaths: () => this.conflictGates.size > 0
        ? this.conflictGates.list().flatMap((gate) => [...gate.paths])
        : undefined,
      recentActivity: () => this.recentActivity,
    }, input.config.ui?.subtasksViewExpanded === true);
  }

  /**
   * Install or clear deterministic fault hooks (testing seam). Hooks fire
   * immediately before the corresponding bookkeeping step; throwing simulates
   * that step failing.
   */
  setFaultHooks(hooks: BackgroundFaultHooks | undefined): void {
    this.input.faults = hooks;
  }

  setScopedModels(models: readonly string[]): void {
    this.scopedModels = [...models];
  }

  setUiContext(ctx: unknown): void {
    this.indicator.setContext(ctx);
  }

  async toggleExpandedView(ctx: unknown): Promise<boolean> {
    if (!isRecord(ctx) || !isRecord(ctx.ui) || typeof ctx.ui.setWidget !== "function") {
      throw new Error("The current harness does not provide a below-editor widget UI.");
    }
    // #25 presentation ownership: the adopted context renders only after the
    // persisted toggle completes, exactly one render, as before.
    this.indicator.useContext(ctx);
    const expanded = !this.indicator.expanded;
    await this.input.onExpandedViewChanged?.(expanded);
    this.indicator.setExpanded(expanded);
    return this.indicator.expanded;
  }

  refreshPool(): void {
    this.dispatch.reconfigure();
  }

  syncUiPreferences(): void {
    this.indicator.setExpanded(this.input.config.ui?.subtasksViewExpanded === true);
  }

  associations(): ExecutionAssociationsSnapshot {
    const waveRoots: string[] = [];
    const bundles: ReattachmentBundle[] = [];
    for (const group of this.groups.values()) {
      for (const task of group.tasks) {
        if (task.waveRoot) waveRoots.push(task.waveRoot);
        if (task.bundle) bundles.push({ ...task.bundle });
      }
    }
    // #25 multi-target: every outstanding gate is persisted per source root.
    // The legacy singular field is no longer written (restored readers recover
    // it from conflictGates) and conflictGates stays absent when no gate is
    // active so the zero-gate snapshot keeps its exact prior shape.
    const gates = this.conflictGates.list().map(cloneConflictGate);
    return {
      waveRoots: [...new Set(waveRoots)],
      bundles,
      groupRoots: [...this.groups.values()].map((group) => group.root),
      conflictGate: undefined,
      ...(gates.length > 0 ? { conflictGates: gates } : {}),
    };
  }

  /**
   * Retain the source's own association union before restore/detach drops its
   * maps. Caller snapshots are added, never used as replacement data; local
   * groups and in-flight ownership are included independently.
   */
  private retainRetiredCensus(
    associations: ExecutionAssociationsSnapshot,
    authoritative: boolean,
    includeCurrent: boolean,
    callerSnapshot = false,
  ): void {
    const inventory = this.retiredCensus ??= {
      roots: new Map(),
      bundles: new Map(),
      waveRoots: new Set(),
      unresolvedTaskIds: new Set(),
      unresolvedAll: false,
      initialized: false,
      authoritative: false,
      ownershipComplete: false,
      intentComplete: false,
      detachComplete: false,
      detachedRevision: undefined,
      revision: 0,
    };
    inventory.detachComplete = false;
    inventory.detachedRevision = undefined;
    let sessionCwd: string | undefined;
    try {
      sessionCwd = resolve(this.input.cwd());
    } catch {
      inventory.ownershipComplete = false;
      inventory.intentComplete = false;
    }

    const addRoot = (root: unknown, identity?: { executionId?: string; sessionCwd?: string }): void => {
      if (typeof root !== "string" || root.length === 0) {
        inventory.ownershipComplete = false;
        inventory.intentComplete = false;
        return;
      }
      let key: string;
      try {
        key = resolve(root);
      } catch {
        inventory.ownershipComplete = false;
        inventory.intentComplete = false;
        return;
      }
      const expectedCwd = identity?.sessionCwd;
      const prior = inventory.roots.get(key);
      if (!prior) {
        inventory.roots.set(key, {
          root: key,
          ...(identity?.executionId ? { executionId: identity.executionId } : {}),
          ...(expectedCwd ? { sessionCwd: resolve(expectedCwd) } : {}),
          ...(!expectedCwd ? { invalid: true } : {}),
        });
        return;
      }
      if ((prior.executionId && identity?.executionId && prior.executionId !== identity.executionId)
        || (prior.sessionCwd && expectedCwd && prior.sessionCwd !== resolve(expectedCwd))) {
        prior.invalid = true;
        inventory.ownershipComplete = false;
        inventory.intentComplete = false;
      }
      if (!prior.executionId && identity?.executionId) prior.executionId = identity.executionId;
      if (!prior.sessionCwd && expectedCwd) prior.sessionCwd = resolve(expectedCwd);
      if (!prior.sessionCwd) prior.invalid = true;
    };

    if (callerSnapshot) {
      const hasRootList = Array.isArray(associations.groupRoots);
      const hasBundleList = Array.isArray(associations.bundles);
      const hasWaveRootList = Array.isArray(associations.waveRoots);
      if (!inventory.initialized) {
        inventory.initialized = true;
        inventory.authoritative = authoritative && hasRootList && hasBundleList && hasWaveRootList;
        inventory.ownershipComplete = inventory.authoritative;
        inventory.intentComplete = inventory.authoritative;
      } else if (authoritative && (!hasRootList || !hasBundleList || !hasWaveRootList)) {
        inventory.ownershipComplete = false;
        inventory.intentComplete = false;
      }
      if (!authoritative) {
        // Empty fallback data after a failed sidecar read is never a complete
        // replacement for the source's previously retained owner inventory.
        const addsUnknownReference = (associations.groupRoots?.length ?? 0) > 0
          || (associations.bundles?.length ?? 0) > 0
          || (associations.waveRoots?.length ?? 0) > 0;
        if (!inventory.authoritative || addsUnknownReference) {
          inventory.ownershipComplete = false;
          inventory.intentComplete = false;
        }
      }
      if (!hasRootList || !hasBundleList || !hasWaveRootList) {
        inventory.ownershipComplete = false;
        inventory.intentComplete = false;
      }
      for (const root of associations.groupRoots ?? []) addRoot(root, { sessionCwd });
      for (const bundle of associations.bundles ?? []) {
        if (!bundle || typeof bundle !== "object") {
          inventory.ownershipComplete = false;
          inventory.intentComplete = false;
          continue;
        }
        inventory.bundles.set(JSON.stringify(bundle), { ...bundle });
      }
      for (const root of associations.waveRoots ?? []) {
        if (typeof root !== "string" || root.length === 0) {
          inventory.ownershipComplete = false;
          inventory.intentComplete = false;
        } else inventory.waveRoots.add(resolve(root));
      }
    }

    if (includeCurrent) {
      const currentAssociations = this.associations();
      for (const group of this.groups.values()) {
        addRoot(group.root, { executionId: group.executionId, sessionCwd: this.sessionCwdOf(group) });
      }
      for (const entry of this.activeTasks.values()) {
        addRoot(entry.group.root, { executionId: entry.group.executionId, sessionCwd: this.sessionCwdOf(entry.group) });
      }
      for (const bundle of currentAssociations.bundles) inventory.bundles.set(JSON.stringify(bundle), { ...bundle });
      for (const root of currentAssociations.waveRoots) inventory.waveRoots.add(resolve(root));

      for (const taskId of this.dispatch.runningTaskIds()) inventory.unresolvedTaskIds.add(taskId);
      for (const taskId of this.recovery.mergingTaskIds()) inventory.unresolvedTaskIds.add(taskId);
      for (const taskId of this.continuationAdmissions) inventory.unresolvedTaskIds.add(taskId);
      for (const group of this.groups.values()) {
        for (const task of group.tasks) {
          // A persisted non-queued active state without its runtime map is a
          // lost liveness owner, not evidence that execution stopped.
          if (task.state !== "queued" && isActiveTaskState(task.state) && !this.dispatch.isRunning(task.taskId)) {
            inventory.unresolvedTaskIds.add(task.taskId);
          }
        }
      }
      if (this.startAdmissions > 0) inventory.unresolvedAll = true;
    }
    if (inventory.unresolvedAll || inventory.unresolvedTaskIds.size > 0) {
      inventory.ownershipComplete = false;
      inventory.intentComplete = false;
    }
    inventory.revision += 1;
    this.censusRevision += 1;
  }

  /** Read-only operation identity/liveness evidence for one exact task. */
  private readCensusOperation(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    associationRevision?: number,
  ): Promise<CensusOperationEvidence> {
    return readRetiredCensusOperation(group, task, associationRevision);
  }

  /**
   * Delegate the read-only census while keeping controller state and the
   * dynamically replaceable operation reader live.
   */
  private reconcileRetiredActivity(
    retained: RetiredOwnedActivityTokens,
    mode: "both" | "intent" = "both",
  ): Promise<RetiredOwnedActivityReconciliation> {
    return reconcileRetiredActivityReader({
      retiredCensus: () => this.retiredCensus,
      censusRevision: () => this.censusRevision,
      detaching: () => this.detaching,
      sessionCwdOf: (group) => this.sessionCwdOf(group),
      readCensusOperation: (group, task, associationRevision) =>
        this.readCensusOperation(group, task, associationRevision),
    }, retained, mode);
  }

  /**
   * Authoritative activity census for the current incarnation.
   *
   * Current-runtime activity is derived from this controller's own canonical
   * live state — its groups, active-task index, runtime owners, continuation
   * reservations, and in-flight force-merges — and only the durable record of
   * each CURRENT in-memory group is authenticated (identity and membership) as
   * a divergence fence. Two very different kinds of retained reference are kept
   * apart:
   *
   * - LOCALLY RETAINED WORK: a root this controller itself established an
   *   execution identity for, or an unresolved runtime/force-merge/admission it
   *   detached with. That is not historical — its settlement was never observed
   *   — so this census refuses to speak (unknown) until the exact owner settles
   *   it, reattaches it, or verified cleanup retires the root. This evidence is
   *   canonical retained ownership state, not derived activity telemetry, so
   *   clearing or poisoning registry intent data cannot turn genuinely lost
   *   work into a false zero;
   * - HISTORICAL REFERENCES: claimed roots with no locally established execution
   *   identity, retained bundles/wave roots, settled archives, and operation
   *   artifacts. They are ownership-only: they may keep cleanup unknown, but
   *   they can neither hold activity unknown forever nor turn a fresh runtime's
   *   truthful no-work state into a false unknown.
   *
   * Restoring a saved conversation into a new runtime is exactly that boundary:
   * it attaches no old work, so with nothing admitted or resumed the source is a
   * known zero regardless of its historical (idle/busy/unknown/unreadable)
   * recovery history. Real newly admitted/resumed work counts normally.
   *
   * The census is strictly read-only: it returns the verified exact token set
   * and its own freshness predicate, and the registry applies that result
   * atomically behind its commit-time fences. Real lifecycle changes reach the
   * registry's derived intent set directly through this source's incarnation
   * handle, so this controller keeps no token mirror, no local uncertainty
   * boolean, and no census queue of its own. Every skipped, failed, or stale
   * path returns undefined — success is never inferred from previously
   * published telemetry.
   */
  private async runCurrentActivityCensus(): Promise<{
    tokens: Set<string>;
    isCurrent: () => boolean;
  } | undefined> {
    // Only GENUINE lifecycle facts gate this census: an attached source, an
    // active registry, no detach/shutdown, no admission or continuation
    // validation in flight, no pending durable write, and a stable session
    // directory. Every activity input is derived from the controller's own
    // canonical runtime state, so no historical association snapshot, retained
    // telemetry flag, or stale readiness boolean can keep it permanently
    // unknown. A census that cannot establish the exact set still returns
    // undefined so the caller can truthfully invalidate (never fabricate).
    if (this.ownedActivity.retired || !this.activitySourceActive()
      || this.activityRestores > 0
      || this.detaching > 0 || this.shuttingDown || this.startAdmissions > 0
      || this.recoveryAdmissions > 0 || this.continuationAdmissions.size > 0
      || this.journal.pending) return;
    let sessionCwd: string;
    try {
      sessionCwd = resolve(this.input.cwd());
    } catch {
      return;
    }

    const generation = this.censusRevision;
    const detachEpoch = this.detachEpoch;
    const sessionRestores = this.activityRestores;
    const currentGroups = new Map([...this.groups].map(([executionId, group]) => [executionId, {
      live: group,
      snapshot: { ...group, tasks: group.tasks.map(cloneTask) } as BackgroundExecutionGroup,
    }] as const));
    const runtimeIds = new Set(this.dispatch.runningTaskIds());
    const isCurrent = () => {
      if (this.censusRevision !== generation
        || this.detachEpoch !== detachEpoch
        || this.activityRestores !== sessionRestores
        || this.ownedActivity.retired
        || this.detaching !== 0
        || this.shuttingDown
        || this.startAdmissions !== 0
        || this.recoveryAdmissions !== 0
        || this.continuationAdmissions.size !== 0
        || this.journal.pending) return false;
      try {
        return resolve(this.input.cwd()) === sessionCwd;
      } catch {
        return false;
      }
    };

    // Canonical current-runtime activity: this controller's own live groups,
    // active-task index, runtime owners, and continuation reservations are the
    // single authority. Historical ownership references (retained roots with no
    // live group, retained bundles/wave roots, settled archives, and operation
    // artifacts) are deliberately NOT consulted: they may keep cleanup
    // ownership unknown, but a runtime that admitted/resumed nothing is a known
    // zero no matter how unreadable or incomplete its historical recovery is.
    const expectedIntentTokens = new Set<string>();
    const expectedActiveKeys = new Set<string>();
    const runtimeOwners = new Map<string, number>();
    for (const [executionId, entry] of currentGroups) {
      const group = entry.snapshot;
      if (executionId !== group.executionId || group.root.length === 0) return;
      // The session generation each attached group belongs to must still be the
      // live one: a moved session directory is a different generation, so this
      // census refuses to speak for it (unknown, never a stale value).
      if (resolve(this.sessionCwdOf(group)) !== sessionCwd) return;
      for (const task of group.tasks) {
        // A launched task may still be recorded as queued until its runner
        // transitions it: a live runtime always belongs to exactly one current
        // task, whatever its not-yet-updated state.
        if (runtimeIds.has(task.taskId)) runtimeOwners.set(task.taskId, (runtimeOwners.get(task.taskId) ?? 0) + 1);
        if (!isActiveTaskState(task.state)) continue;
        expectedActiveKeys.add(this.activeTaskKey(group, task));
        expectedIntentTokens.add(task.taskId);
        // A non-queued active state without this runtime's own live handle is a
        // lost liveness owner, not evidence of activity: stay unknown.
        if (task.state !== "queued" && !runtimeIds.has(task.taskId)) return;
      }
    }
    if (expectedActiveKeys.size !== this.activeTasks.size) return;
    for (const [key, entry] of this.activeTasks) {
      if (!expectedActiveKeys.has(key)
        || currentGroups.get(entry.group.executionId)?.live !== entry.group
        || key !== this.activeTaskKey(entry.group, entry.task)
        || !entry.group.tasks.includes(entry.task)
        || !isActiveTaskState(entry.task.state)) return;
    }
    // Every live runtime must belong to exactly one current task.
    if (runtimeOwners.size !== runtimeIds.size
      || [...runtimeIds].some((taskId) => runtimeOwners.get(taskId) !== 1)) return;
    // An in-flight force-merge is current-runtime activity (the same predicate
    // that publishes its intent token), so it is counted rather than treated as
    // an unknowable window; only its exact single owning group can carry it.
    for (const taskId of this.recovery.mergingTaskIds()) {
      const owners = [...currentGroups.values()].filter((entry) =>
        entry.snapshot.tasks.some((task) => task.taskId === taskId)).length;
      if (owners !== 1) return;
      expectedIntentTokens.add(taskId);
    }
    // Lost owning-runtime evidence survives telemetry loss. Canonical retained
    // ownership evidence — never derived registry telemetry — decides whether
    // the empty live maps can be trusted: a runtime/force-merge/admission that
    // was never observed to settle keeps this census incomplete (unknown) even
    // when the registry's derived intent set was cleared or poisoned.
    // Historical roots without a locally established execution identity are
    // ownership-only and never gate activity. Verified cleanup retires a root so
    // its work can never be treated as lost again.
    const retained = this.retiredCensus;
    if (retained?.unresolvedAll || (retained?.unresolvedTaskIds.size ?? 0) > 0) return;
    for (const expected of retained?.roots.values() ?? []) {
      if (expected.executionId === undefined) continue;
      const attached = currentGroups.get(expected.executionId);
      if (attached !== undefined) {
        if (resolve(attached.snapshot.root) !== resolve(expected.root)) return;
        continue;
      }
      try {
        if (expected.invalid || expected.sessionCwd === undefined) return;
        const { group } = await this.journal.read(expected.root);
        if (resolve(group.root) !== resolve(expected.root)
          || group.executionId !== expected.executionId
          || resolve(this.sessionCwdOf(group)) !== resolve(expected.sessionCwd)
          || group.tasks.some((task) => isActiveTaskState(task.state))) return;
      } catch {
        return;
      }
    }

    const hookContext: BackgroundFaultContext = {
      taskStates: [...currentGroups.values()].flatMap((entry) => entry.snapshot.tasks.map((task) => task.state)),
    };
    try {
      await this.input.faults?.currentActivityCensus?.(hookContext);
    } catch {
      return;
    }
    if (!isCurrent()) return;

    // Authenticate the durable record behind every CURRENT in-memory group.
    // Identity/membership divergence means the live projection cannot be
    // vouched for, so activity stays unknown rather than becoming a fabricated
    // value. Settled/evicted archives are compared by authenticated membership
    // only: their contents and operation artifacts are ownership evidence, not
    // current activity, and are never hydrated (or allowed to block) here.
    const groupsSeen = new Set<string>();
    for (const [executionId, entry] of currentGroups) {
      try {
        const group = entry.snapshot;
        const restored = await this.journal.read(group.root);
        const diskGroup = restored.group;
        const actualRoot = resolve(diskGroup.root);
        const diskSessionCwd = resolve(this.sessionCwdOf(diskGroup));
        if (actualRoot !== resolve(group.root)
          || diskSessionCwd !== resolve(this.sessionCwdOf(group))
          || resolve(diskGroup.cwd) !== resolve(group.cwd)
          || diskGroup.kind !== group.kind
          || diskGroup.executionId !== executionId
          || groupsSeen.has(executionId)) {
          throw new Error("Current activity group identity is incomplete or ambiguous.");
        }
        groupsSeen.add(executionId);
        // Exact membership: every live task is present in its authenticated
        // manifest, and every authenticated manifest/archive member is
        // accounted for by this live group (inline or an authenticated handle).
        const diskIds = new Set<string>();
        for (const task of diskGroup.tasks) {
          if (!/^task-[0-9a-zA-Z-]+$/.test(task.taskId) || diskIds.has(task.taskId)) {
            throw new Error("Authenticated task identity is malformed or duplicated.");
          }
          diskIds.add(task.taskId);
        }
        for (const taskId of restored.archives.legacy.keys()) {
          if (!/^task-[0-9a-zA-Z-]+$/.test(taskId)) {
            throw new Error("Authenticated archive membership is malformed.");
          }
          diskIds.add(taskId);
        }
        const liveIds = new Set<string>();
        for (const task of group.tasks) {
          if (!/^task-[0-9a-zA-Z-]+$/.test(task.taskId) || liveIds.has(task.taskId)) {
            throw new Error("Current in-memory task identity is malformed or duplicated.");
          }
          if (!diskIds.has(task.taskId)) throw new Error("Current task is absent from its authenticated group record.");
          liveIds.add(task.taskId);
        }
        for (const taskId of this.journal.handleIds(executionId)) liveIds.add(taskId);
        if (liveIds.size !== diskIds.size || [...diskIds].some((taskId) => !liveIds.has(taskId))) {
          throw new Error("Current task/archive membership differs from the authenticated group.");
        }
      } catch {
        return;
      }
    }

    if (!isCurrent()) return undefined;
    return { tokens: expectedIntentTokens, isCurrent };
  }

  /**
   * Authoritative activity refresher for the registry's intent-refresh pass
   * (automatic uncertainty-only passes and the forced fresh pass the reporter
   * awaits on session_start/reconnect/reload alike): runs the current census
   * READ-ONLY and reports its outcome. Complete carries this invocation's
   * freshly verified exact token set — never a cached value, never inferred from
   * previously published telemetry, so the same source recovers repeatedly from
   * independently corrupted registry state. A genuine fresh
   * failure (unreadable current group, security/identity mismatch, lost runtime
   * owner, admission or durable write in flight, changed session generation,
   * unprovable retained inventory for a retired incarnation, inactive registry)
   * is incomplete, which truthfully invalidates the derived activity channel
   * rather than passing a cached value off as freshly confirmed.
   */
  private async refreshCurrentActivityIntent(): Promise<OwnedActivityIntentRefresh> {
    if (this.ownedActivity.retired) {
      // A retired incarnation cannot speak for live runtime state; its exact
      // owner proof is the retained census, which reads only validated
      // manifests/operation evidence for the roots this controller sealed. That
      // is the supported exact-owner path for retained positive activity: it
      // lets a forced fresh pass establish the real zero (all retained work
      // proven settled) or a real positive (still queued), and report
      // incomplete — never a cached value — when the retained inventory cannot
      // be established. Ownership tokens and records are untouched. The query
      // asks for the INDEPENDENT intent view only, so a historical ownership
      // roster that was never authoritative (or historical IO that is slow or
      // unavailable) cannot delay or poison the actual current activity answer.
      //
      // The registry may hold this completed proof pending while another source
      // is still being read. A late post-detach admission can therefore bump the
      // controller generation AFTER this census finished but BEFORE the registry
      // applies it, without any registry revision change (its token is not
      // acquired yet). The exact-owner proof is only valid at COMMIT time, so it
      // carries the same seal predicate the current-source branch returns; the
      // registry re-evaluates it immediately before application and discards a
      // stale zero instead of publishing it.
      const inventory = this.retiredCensus;
      const generation = this.censusRevision;
      const inventoryRevision = inventory?.revision;
      const isCurrent = (): boolean => inventory !== undefined
        && this.retiredCensus === inventory
        && this.censusRevision === generation
        && inventory.revision === inventoryRevision
        && this.detaching === 0
        && inventory.detachComplete
        && inventory.detachedRevision === generation;
      let reconciled: RetiredOwnedActivityReconciliation;
      try {
        reconciled = await this.reconcileRetiredActivity({ ownership: [], intent: [] }, "intent");
      } catch {
        return { status: "incomplete" };
      }
      if (reconciled === RETIRED_ACTIVITY_CENSUS_DISCARDED) return { status: "incomplete" };
      const intent = reconciled.intent;
      if (intent?.complete !== true) return { status: "incomplete" };
      const tokens = new Set<string>();
      for (const token of intent.tokens) tokens.add(token);
      return { status: "complete", intentTokens: tokens, isCurrent };
    }
    let census: { tokens: Set<string>; isCurrent: () => boolean } | undefined;
    try {
      census = await this.runCurrentActivityCensus();
    } catch {
      return { status: "incomplete" };
    }
    if (census === undefined) return { status: "incomplete" };
    // The registry re-evaluates the owning-source fence immediately before
    // applying: a session/controller change after this read rejects the result.
    return { status: "complete", intentTokens: census.tokens, isCurrent: census.isCurrent };
  }

  /**
   * #682: whether this incarnation's activity source observes the census. A
   * host-local source is always observing; the Pi registry source only once
   * an authenticated reporter activated the process-global registry.
   */
  private activitySourceActive(): boolean {
    return this.hostActivity !== undefined || isOwnedActivityActive();
  }

  /** #682: host-only per-owner census view; undefined for Pi registry sources. */
  hostActivityCensus(): HostActivityCensus | undefined {
    return this.hostActivity;
  }

  /**
   * #682: one host-only census read through the same refresher the Pi
   * registry invokes. The owning-source freshness fence the registry would
   * evaluate at commit time is evaluated here before returning; a throw,
   * incomplete census, or stale result is incomplete (unknown), never zero.
   * A census the settling gates alone refuse is `settling` (still no count).
   */
  private async readHostActivityCensus(): Promise<HostActivityCensusRead> {
    if (this.hostActivitySettling()) return { status: "settling" };
    let result: OwnedActivityIntentRefresh;
    try {
      result = await this.refreshCurrentActivityIntent();
      if (result.status !== "complete" || (result.isCurrent !== undefined && !result.isCurrent())) {
        return { status: "incomplete" };
      }
    } catch {
      return { status: "incomplete" };
    }
    const tokens = new Set(result.intentTokens);
    return { status: "complete", count: tokens.size, tokens };
  }

  /**
   * #682: true only when the current census would be refused solely by a
   * pending durable save tail or a Start/recovery/continuation admission of
   * this same, attached, non-retired owner. Each of those gates signals
   * readiness when it settles, so a fresh read follows. A restore, detach,
   * shutdown, retirement, or inactive source is never settling.
   */
  private hostActivitySettling(): boolean {
    return this.hostActivity !== undefined
      && !this.ownedActivity.retired
      && this.activityRestores === 0
      && this.detaching === 0
      && !this.shuttingDown
      && (this.startAdmissions > 0 || this.recoveryAdmissions > 0
        || this.continuationAdmissions.size > 0 || this.journal.pending);
  }

  /**
   * Mark this incarnation's activity channel unproven. The registry owns the
   * ONLY completeness flag for the derived intent set; there is no local
   * boolean to keep synchronized with it.
   */
  private markCurrentIntentUncertain(): void {
    this.ownedActivity.markIntentUncertain();
  }

  /**
   * Signal a genuine lifecycle/readiness observation to the registry's own
   * coalesced scheduler. This invalidates any in-flight derived read for this
   * incarnation (revision fence) and lets the registry retry the one canonical
   * uncertainty-only refresh pass when activity is still unproven — a blocked
   * save that made an automatic refresh incomplete settles here, and the loaded
   * counts recover without polling or a manual refresh. The controller keeps no
   * census engine, dirty flag, or in-flight queue of its own.
   */
  private signalActivityReadiness(): void {
    this.ownedActivity.requestIntentRefresh();
  }

  /**
   * #682 host-only: an admission gate just opened and invalidated the census
   * freshness fence. A host read already past its entry check would otherwise
   * fail that fence with no newer signal to supersede it; this signal lets
   * subscribers discard it and re-read (settling until the gate's own
   * settlement signal). The Pi registry source is deliberately left unchanged.
   */
  private signalHostAdmissionOpened(): void {
    if (this.hostActivity !== undefined) this.signalActivityReadiness();
  }

  async restore(
    associations: ExecutionAssociationsSnapshot,
    options: BackgroundControllerRestoreOptions = {},
    notify: ((message: string) => void | Promise<void>) | undefined = this.input.notify,
  ): Promise<ExecutionRestoreResult> {
    // A restore is the only event that attaches old work, so it is a genuine
    // lifecycle fact the activity census honours directly: while one is in
    // flight the current-runtime set is not yet settled. This is a counter, not
    // a cached readiness/telemetry flag, so no stale value can keep activity
    // unknown afterwards.
    this.activityRestores += 1;
    this.censusRevision += 1;
    const owner: RestoreOwner = { restore: Symbol("owner-restore") };
    this.activeOwnerRestore = owner.restore;
    // #781: everything this walk establishes and decides (./restore-walk). The
    // classification itself is one shared rule (./restore-reconciliation), so Pi
    // and a hosted native owner restore cannot diverge about collected work.
    const walk = new RestoreWalkStateMachine(associations);
    // #682: temporary coordinator holds (one per resolved root) keep each
    // incoming gate's root blocked across the owner handoff. They are shared
    // by overlapping restores and released when the current handoff settles:
    // the newest restore exits (after installing its gates, or on failure),
    // or a standalone detach supersedes it.
    try {
      await this.restoreAdmitted(associations, options, notify, walk, owner);
      // #781: asked again at the outer boundary: a settled result can still be
      // superseded while it crosses the remaining awaits before this returns.
      return walk.outcome(this.ownsRestore(owner));
    } finally {
      this.activityRestores -= 1;
      this.finishOwnerRestore(owner.restore);
      // The restore itself invalidated completeness before its first await and
      // can only be re-established now that no restore is in flight: signal the
      // registry's scheduler so a still-unproven activity set is freshly
      // re-established from the canonical runtime state.
      // The census revision is deliberately NOT bumped here: a completed detach
      // seals the retained exact-owner revision that the retired census reads.
      this.signalActivityReadiness();
    }
  }

  /**
   * Whether `owner` still holds the handoff. A detach superseding a restore must
   * win: nothing may be attached, published, or given a save tail after a later
   * detach completed its quiescence.
   */
  private ownsRestore(owner: RestoreOwner): boolean {
    return !this.shuttingDown && this.detaching === 0 && this.detachEpoch === owner.epoch
      && this.activeOwnerRestore === owner.restore;
  }

  /** Work admitted outside the restore that its walk did not observe. */
  private restoreAdmissionsOpen(): boolean {
    return this.startAdmissions > 0 || this.recoveryAdmissions > 0
      || this.continuationAdmissions.size > 0 || this.recovery.mergingTaskIds().length > 0;
  }

  /**
   * #781: run the shared classification over what the walk established, and report
   * it only if nothing superseded the restore across the classification's own
   * awaits. A host can then never persist a decision proven against a snapshot
   * another owner already replaced.
   */
  private async reconcileRestore(
    associations: ExecutionAssociationsSnapshot,
    walk: RestoreWalkStateMachine,
    claims: RestoreWalkClaims,
    owner: RestoreOwner,
  ): Promise<void> {
    await this.input.faults?.restoreReconciling?.({ kind: "restore" });
    // A detach during that hook does not stop the classification, only its result.
    const result = await reconcileExecutionRestore(associations, this.associations(), walk.evidence(), this.restoreLiveState(claims));
    if (walk.proceed(this.ownsRestore(owner))) walk.reconciled(result);
  }

  /**
   * #682: settle the owner handoff owned by `ownerRestore` — only while it is
   * still the current restore. Releases the shared reservations and drops the
   * shared settlement records; a superseded restore finishing later is a
   * no-op.
   */
  private finishOwnerRestore(ownerRestore: symbol): void {
    if (this.activeOwnerRestore !== ownerRestore) return;
    this.activeOwnerRestore = undefined;
    for (const release of this.restoreGateReservations.values()) release();
    this.restoreGateReservations.clear();
    this.restoringGateChanges.clear();
    this.restoringGateGroupRoots.clear();
  }

  private async restoreAdmitted(
    associations: ExecutionAssociationsSnapshot,
    options: BackgroundControllerRestoreOptions,
    notify: ((message: string) => void | Promise<void>) | undefined,
    walk: RestoreWalkStateMachine,
    owner: RestoreOwner,
  ): Promise<void> {
    this.censusRevision += 1;
    // The restoration boundary is the ONLY activity authority: the association
    // snapshot this call was handed is retained for cleanup-ownership recovery
    // below, but it never decides current-runtime activity. Restoring a saved
    // conversation into a new runtime attaches no old work, so a restore that
    // resumes nothing is a known zero no matter what the prior runtime's
    // idle/busy/unknown/unreadable history was. Real work this restore admits or
    // resumes (an attached group's queued/active task) counts normally.
    this.retainRetiredCensus(associations, options.authoritative !== false, true, true);
    // Every restore invalidates prior completeness before its first await: the
    // owned set may be changing (or unresolved) until this restore authoritatively
    // accounts for it. A previously complete controller must not keep
    // advertising zero while a new restoration is in flight. The activity-intent
    // channel is invalidated independently of the ownership channel.
    this.ownedActivity.markUncertain();
    this.markCurrentIntentUncertain();
    // #682: reserve every incoming root BEFORE the initial detach releases the
    // prior owner's gates, so a coordinator waiter queued on that root cannot
    // enter during the awaits before the incoming gate is installed.
    const reserve = (root: string): void => {
      if (!this.restoreGateReservations.has(root)) {
        this.restoreGateReservations.set(root, this.conflictGates.reserve(root, "Conflict gate restore in progress."));
      }
    };
    for (const root of walk.begin()) reserve(root);
    // #682: crossed operations still in flight now (and drained by the
    // initial detach) can create or clear a gate for an execution group this
    // restore reattaches after the incoming snapshot was taken — before or
    // during the drain. Their exact gate records are reconciled with the
    // snapshot just before the store is cleared, so a drained conflict is not
    // dropped and a drained clearance is not resurrected. A different gate the
    // snapshot itself supplies for that root is never overwritten.
    for (const changes of this.recovery.crossedGateChanges()) this.restoringGateChanges.add(changes);
    for (const group of this.groups.values()) {
      this.restoringGateGroupRoots.set(group.executionId, resolve(group.root));
    }
    const initialDetach = this.detachOwner(() => {
      const { blockedRoots, heldGates } = walk.drained({
        changes: this.restoringGateChanges,
        groupRoots: this.restoringGateGroupRoots,
        installedGates: this.conflictGates.entries(),
      });
      for (const root of blockedRoots) reserve(root);
      // #781: the outgoing owner's holds are dropped wholesale rather than
      // merged: a sibling an earlier owner held must never make this owner's
      // clearance refuse on that owner's task.
      this.conflictGates.replaceHeld(heldGates);
    });
    owner.epoch = this.detachEpoch;
    await initialDetach;
    const proceed = (): boolean => walk.proceed(this.ownsRestore(owner));
    if (!proceed()) return;
    const gatedTaskIds = walk.detached();
    if (this.retiredCensus) {
      this.retiredCensus.detachComplete = false;
      this.retiredCensus.detachedRevision = undefined;
    }
    this.censusRevision += 1;
    for (const root of associations.groupRoots ?? []) {
      if (!proceed()) return;
      let unsaved: { readonly group: BackgroundExecutionGroup; readonly error: unknown } | undefined;
      try {
        const restored = await this.journal.read(root);
        if (!proceed()) return;
        const group = restored.group;
        bindApplicationSession(group, this.input.applicationSession);
        // #25: session identity is anchored to the parent session's directory
        // at creation time, independently of the selected execution target.
        if (resolve(this.sessionCwdOf(group)) !== resolve(this.input.cwd())) {
          throw new Error(`execution session cwd ${this.sessionCwdOf(group)} does not match ${resolve(this.input.cwd())}`);
        }
        // The handles are installed once the group proved to be this session's,
        // before its tasks are recovered and before the group is attached.
        this.journal.attach(restored);
        for (const task of group.tasks) {
          walk.taskRead(task);
          excludeDowntime(task, group.updatedAt);
          const check = checkRestoredTask(group.kind, task);
          if (check !== undefined) {
            try {
              if (check.action === "refuse") throw new Error(check.reason);
              const { inPlace, requireVerifiedRestartCheckpoint, verifyContinuationAdmission } = check;
              if (inPlace) this.assertInPlaceTaskGates(group, task, gatedTaskIds);
              await this.recoverTaskAssociation(group, task, undefined, { inPlace, requireVerifiedRestartCheckpoint, verifyContinuationAdmission });
              if (inPlace) this.assertInPlaceTaskGates(group, task, gatedTaskIds);
              delete task.restoreRecoveryUnverified;
            } catch (error) {
              // #781: the session gets a bounded signal instead of only an
              // activity row.
              const reason = messageOf(error);
              task.restoreRecoveryUnverified = true;
              walk.taskRefused(task, reason, isCleanupUnconfirmed(error));
              try {
                await notify?.(`review gate: a restored task's wave/operation association could not be re-verified (${group.executionId}/${task.taskId}): ${reason}`);
              } catch {
                // A broken diagnostic sink never changes restore accounting.
              }
              this.addActivity(task, "recovery", `Checkpoint backfill refused: ${reason}`);
              const summary = pauseForRefusedCheck(task);
              if (summary !== undefined) {
                transitionTask(group, task, "paused_recoverable", "invalid");
                task.summary = summary;
              }
            }
          }
          const restart = restartRestoredTask(group.kind, task);
          if (restart?.action === "retain-accepted") {
            transitionTask(group, task, "paused_recoverable", "restore");
            task.summary = restart.summary;
          } else if (restart?.action === "continue") {
            const admitted = restart.admittedFirst
              && await this.restoreAdmittedInPlaceContinuation(group, task, gatedTaskIds, (error) => {
                task.restoreRecoveryUnverified = true;
                walk.taskRefused(task, messageOf(error), isCleanupUnconfirmed(error));
              });
            if (!admitted) this.queueRestartContinuation(group, task, restart.instructions, restart.summary);
          } else if (restart !== undefined) {
            if (restart.action === "queue") transitionTask(group, task, "queued", "restore");
            else transitionTask(group, task, "paused_recoverable", "lost");
            task.summary = restart.summary;
            task.updatedAt = new Date().toISOString();
          }
          // #1337: every branch above that newly pauses a task owes its owner
          // one notice. The group save below records that together with the pause.
          const pause = walk.taskPause(task);
          if (pause !== undefined) {
            task.restorePauseNotice = restorePauseNotice(group, task, {
              route: pause.route === "conflict" ? "conflict"
                : pause.route === "unknown" ? undefined : await this.restoredTaskRoute(group, task),
              kind: pause.kind,
              inPlaceContinuation: hasQueuedInPlaceContinuation(task),
              ...(pause.unverified !== undefined ? { unverified: pause.unverified } : {}),
            });
          }
        }
        if (!proceed()) return;
        // #781: normalize dead artifact references before this group's restore
        // save, so a collected wave root is never re-persisted forever.
        walk.groupNormalized(await this.normalizeCollectedTaskReferences(group, gatedTaskIds));
        if (!proceed()) return;
        this.groups.set(group.executionId, group);
        try {
          await this.save(group);
        } catch (error) {
          // The authenticated group and its activity state are already in memory;
          // only its durability is in doubt.
          unsaved = { group, error };
          walk.groupNotSaved(root, messageOf(error));
        }
      } catch (error) {
        // #781: an absent directory and a failed read are different facts, and
        // only positive absence may ever be reconciled out of a persisted
        // record. The probe is `lstat` (never `stat`/`realpath`), so a symlink
        // leaf — dangling or not — and an unreadable or `ENOTDIR` path all
        // stay "not verified absent", exactly as the artifact-cleanup
        // ownership guard treats them. Nothing here deletes or adopts anything.
        const positivelyAbsent = await isExecutionPathPositivelyAbsent(root);
        const announce = walk.groupNotAttached(root, {
          positivelyAbsent,
          reason: messageOf(error),
          stillLive: [...this.groups.values()].some((group) => {
            try {
              return resolve(group.root) === resolve(root);
            } catch {
              return true;
            }
          }),
        });
        if (!proceed()) return;
        // #781: this callback is awaited, so a rejecting sink rejects the
        // restore. A root verified gone must never reach it.
        if (announce) {
          await notify?.(`review gate: background execution was not restored (${root}): ${messageOf(error)}`);
        }
      }
      if (unsaved !== undefined && this.ownsRestore(owner) && this.groups.get(unsaved.group.executionId) === unsaved.group) {
        try {
          await notify?.(`review gate: background execution was restored in memory but could not be durably saved (${root}): ${messageOf(unsaved.error)}`);
        } catch (error) {
          walk.noticeRejected(error);
        }
      }
    }
    const claims = walk.groupsWalked([...this.groups.values()]
      .flatMap((group) => group.tasks.map((task) => task.bundle?.operationId).filter((value): value is string => Boolean(value))));
    // #781: the shared rule the result reports also decides whether a bundle is
    // still worth adopting. Surviving or unverified bundles keep the full
    // adoption attempt and its diagnostic.
    const adoptionLiveState = this.restoreLiveState(claims);
    for (const bundle of associations.bundles) {
      if (!proceed()) return;
      if (!walk.bundleOutstanding(bundle)) continue;
      await this.input.faults?.restoreAdopting?.({ kind: "restore", executionId: bundle.operationId });
      const collected = await inspectCollectedBundleReference(bundle, adoptionLiveState);
      // The probe awaits. A detach that completed meanwhile captured a new
      // epoch, and adopting now would attach and publish this old task under
      // the new owner — a write the later reconciliation can only report, not
      // undo.
      if (!proceed()) return;
      if (!walk.bundleInspected(bundle, collected)) continue;
      try {
        await this.resolveOrAdoptTask(undefined, undefined, bundle, {
          publishAdoption: async () => walk.deferAdoptionPublication(),
          restoring: true,
        });
        walk.bundleAdopted(bundle);
      } catch (error) {
        const detail = messageOf(error);
        walk.bundleNotAdopted(bundle, detail);
        if (!proceed()) return;
        await notify?.(`review gate: legacy execution bundle was not adopted (${bundle.operationId}): ${detail}`);
      }
    }
    if (!proceed()) return;
    // #25 multi-target: recover every outstanding gate (the snapshot's,
    // reconciled with drained changes above). Each gate re-blocks its own
    // root; restore's reservations are released only after this.
    for (const gate of walk.bundlesWalked()) this.setConflictGate(cloneConflictGate(gate));
    this.dispatch.replacePool();
    this.rebuildRecentActivity();
    this.updateIndicator();
    // Activity is re-established from the current runtime's own state alone. No
    // retained historical reference, prior runtime result, or non-authoritative
    // association fallback may keep it unknown.
    if (walk.gatesInstalled(this.restoreAdmissionsOpen()) && !this.ownedActivity.retired && this.activitySourceActive()) {
      // The restore already reconciled this incarnation's exact intent tokens
      // from the authenticated live state (every attached group is saved), so
      // completeness is a genuine lifecycle fact here. Nothing is fabricated:
      // the registry's derived set is the only activity representation.
      this.ownedActivity.resolveIntentUncertainty();
    } else this.markCurrentIntentUncertain();
    // #781: the walk reached its end, so the shared classification is computed
    // from what it established — inside this restore's own owner lifetime,
    // before the handoff is released, and never after a superseding generation.
    await this.reconcileRestore(associations, walk, claims, owner);
    if (!proceed()) return;
    const decision = walk.finish({
      authoritative: options.authoritative !== false,
      sourceRetired: this.ownedActivity.retired,
      admissionsOpen: this.restoreAdmissionsOpen(),
    });
    if (decision.ownershipKnown) this.ownedActivity.resolveUncertainty();
    else this.ownedActivity.markUncertain();
    // #781: every incoming gate is installed by now, and the publication is still
    // made under this restore's own ownership.
    if (decision.publishAdoption) {
      await this.publishAssociations(() => this.ownsRestore(owner));
      if (!proceed()) return;
    }
    this.signalActivityReadiness();
    // The final pump is the sole exception to the restore fence. Passing the
    // exact owner token prevents a superseding restore from inheriting it.
    void this.dispatch.pump(owner.restore);
    if (decision.rejection) throw decision.rejection.error;
  }

  /** Queue a system continuation for a task the prior application's exit stopped. */
  private queueRestartContinuation(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, instructions: string, summary: string): void {
    const instructionId = `application-resume-${randomUUID()}`;
    task.pendingContinuation = { instructions, instructionId };
    task.commands.push({
      instructionId,
      action: "continue",
      actor: "system",
      text: instructions,
      status: "queued",
      createdAt: new Date().toISOString(),
    });
    transitionTask(group, task, "queued", "restore");
    task.summary = summary;
    task.updatedAt = new Date().toISOString();
  }

  /** #1337: what this newly paused task can really do next. Changes nothing. */
  private async restoredTaskRoute(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): Promise<RestoreRecoveryRoute | undefined> {
    if (group.kind === "inplace") {
      return await inPlaceWorkerCanResume(task.taskId, this.inplaceArtifactDir(group, task), group.cwd, task.definition.reviewEvidencePolicy)
        ? undefined : "replace";
    }
    if (task.waveRoot === undefined) return undefined;
    // Research resumes only from an earlier result.
    if (group.kind === "research") return task.researchResult === undefined ? "replace" : undefined;
    try {
      const bundle = task.bundle ?? await resolveUnverifiedForceMergeBundle(task);
      if (bundle) return await restoreRecoveryRoute(bundle);
      return task.pendingContinuation === undefined ? "replace" : undefined;
    } catch (error) {
      if (isCleanupUnconfirmed(error)) {
        task.gitMayBeLive = true;
        this.addActivity(task, "recovery", `Finding the next step after restart: ${error.message}`);
        await Promise.resolve(this.input.notify?.(`review gate: finding the next step for task ${task.taskId}: ${error.message}`)).catch(() => undefined);
      }
      return undefined;
    }
  }

  /**
   * #1337: tell the owner about each task a restore paused. The host calls this
   * once it can deliver and its tools are ready, which is later than the restore
   * itself; `ready` is asked again before each send. Each marker is claimed
   * before its one send, so overlapping calls send nothing twice; the save then
   * keeps later restores silent. A stop before that save can repeat a notice. A
   * send the host refuses is reported like any other failed wake, not retried.
   */
  async deliverRestoreNotices(ready: () => boolean = () => true): Promise<void> {
    const attached = (group: BackgroundExecutionGroup): boolean => !this.shuttingDown && this.detaching === 0
      && this.activeOwnerRestore === undefined && this.groups.get(group.executionId) === group;
    for (const group of [...this.groups.values()]) {
      let claimed = false;
      for (const task of [...group.tasks]) {
        const notice = task.restorePauseNotice;
        if (notice === undefined || !attached(group) || !ready()) continue;
        delete task.restorePauseNotice;
        claimed = true;
        await this.wakes.wake(task, "failure", notice.message, undefined, notice.step).catch(() => undefined);
      }
      if (!claimed || !attached(group)) continue;
      try {
        await this.save(group);
      } catch (error) {
        await Promise.resolve(this.input.notify?.(`review gate: restore notices were sent for ${group.executionId} but could not be recorded, so they may repeat after a restart: ${messageOf(error)}`)).catch(() => undefined);
      }
    }
  }

  /**
   * #781: drop a settled task's wave/operation references once they are
   * positively dead, so the group's next durable save stops re-persisting paths
   * artifact cleanup already collected. The predicate is the one artifact
   * cleanup retires under (landed/reported, ungated, and not a force-merge
   * salvage whose provenance still anchors retained source evidence), the
   * absence test is the same positive `lstat` ENOENT the cleanup ownership
   * guard uses, and the effect is the same one `cleanupSettledArtifacts` has:
   * the references go, the task record and its report stay. Only this task's
   * own references are touched — another task naming the same root keeps them —
   * and nothing on disk is removed, created, or adopted.
   */
  /**
   * #781: the live state the shared collection rule consults. `gatedTaskIds` is
   * the post-drain selection installed in the live store plus the persisted
   * records still required (whose group may be gone, or which a same-root
   * sibling displaced in the store). `archiveClaimants` looks up — by exact
   * handle, never by scanning every archive for a lifetime — a task record this
   * runtime no longer holds inline, because normal compaction evicts settled
   * work while its authenticated archive can still retain salvage evidence.
   */
  private restoreLiveState(claims: RestoreWalkClaims): ExecutionRestoreLiveState {
    const groups = [...this.groups.values()];
    return {
      tasks: groups.flatMap((group) => group.tasks),
      // #781: exact execution/task pairs. A conflict gate names both halves, so
      // only its own execution's task can anchor it; the same task id restored
      // under another execution never stands in.
      restoredTaskHandles: groups.flatMap((group) => group.tasks.map((task) => ({
        executionId: group.executionId,
        taskId: task.taskId,
      }))),
      ...claims,
      hasArchivedTasks: groups.some((group) => this.journal.hasArchived(group)),
      archiveClaimants: (taskId) => this.journal.archiveClaimants(groups, taskId),
    };
  }

  private async normalizeCollectedTaskReferences(
    group: BackgroundExecutionGroup,
    gatedTaskIds: ReadonlySet<string>,
  ): Promise<{ operationIds: string[]; claimants: { taskId: string; waveKey: string }[] }> {
    const absent = new Map<string, boolean>();
    const probe = async (path: string): Promise<boolean> => {
      const cached = absent.get(path);
      if (cached !== undefined) return cached;
      const result = await isExecutionPathPositivelyAbsent(path);
      absent.set(path, result);
      return result;
    };
    const clearedOperations: string[] = [];
    const clearedClaimants: { taskId: string; waveKey: string }[] = [];
    for (const task of group.tasks) {
      if (!isRestoredTaskReferenceReleased(task, gatedTaskIds)) continue;
      let cleared = false;
      if (task.waveRoot !== undefined && await probe(task.waveRoot)) {
        // The reference is proven collected, but reconciliation takes its
        // claimant snapshot after this erasure: carry the authenticated
        // claimant through the rest of this walk.
        clearedClaimants.push({ taskId: task.taskId, waveKey: resolve(task.waveRoot) });
        task.waveRoot = undefined;
        cleared = true;
      }
      if (task.bundle && await probe(task.bundle.waveRoot)) {
        clearedOperations.push(task.bundle.operationId);
        clearedClaimants.push({ taskId: task.taskId, waveKey: resolve(task.bundle.waveRoot) });
        task.bundle = undefined;
        cleared = true;
      }
      if (cleared) task.updatedAt = new Date().toISOString();
    }
    return { operationIds: clearedOperations, claimants: clearedClaimants };
  }

  async start(
    tasks: BackgroundTaskDefinition[],
    kind: BackgroundTaskKind = "execute",
    workspace?: string,
    options?: ScheduledStartOptions,
  ): Promise<BackgroundInspection> {
    this.startAdmissions += 1;
    this.censusRevision += 1;
    this.signalHostAdmissionOpened();
    const reserved = this.dispatch.reservation();
    try {
      return await this.startAdmitted(tasks, kind, workspace, options, reserved);
    } finally {
      reserved.release();
      this.startAdmissions -= 1;
      this.censusRevision += 1;
      this.signalActivityReadiness();
    }
  }

  private async startAdmitted(
    tasks: BackgroundTaskDefinition[],
    kind: BackgroundTaskKind,
    workspace: string | undefined,
    options: ScheduledStartOptions | undefined,
    reserved: WorkerReservation,
  ): Promise<BackgroundInspection> {
    const evidencePolicy = captureWorkerReviewEvidencePolicy(effectiveReviewEvidenceSettings(this.input.config), kind);
    const detachEpoch = this.detachEpoch;
    if (this.shuttingDown || this.detaching > 0) throw new Error("Application shutdown or controller detach is in progress.");
    // #682: an optional per-call guard is checked before each effect that
    // follows an await, up to and including group attachment, and never after.
    const effectGuard = options?.effectGuard;
    requireEffectGuard(effectGuard, EFFECT_GUARD_START_REVOKED);
    // #25: resolve the execution target exactly once, before any durable
    // group state exists; a rejected workspace never leaves a group behind.
    const cwd = await this.resolveExecutionTarget(workspace);
    // Route admission reads the configuration current after that await.
    const config = this.input.config;
    if (options?.workerResourceId !== undefined) {
      // Issue #26: an explicit scheduled worker pin fails closed at creation
      // when it does not resolve against the CURRENT catalog — a group that
      // could never run must never be created silently.
      const pinned = resolvedWorkerResource(config, options.workerResourceId);
      if (!pinned) {
        throw new Error(`Scheduled worker resource ${options.workerResourceId} no longer exists in /review-settings; update the entry or its worker choice.`);
      }
      if (kind === "research" && !workerResourceSupportsResearch(config, pinned.selection)) {
        throw new Error(`Scheduled worker resource ${options.workerResourceId} cannot run research tasks; choose a research-capable resource for this entry.`);
      }
    } else if (resolvedWorkerRoute(config, workerRouteKeyForKind(kind)).length === 0) {
      throw new Error(
        kind === "inplace"
          ? "No execution worker route is configured for in-place tasks. Add at least one eligible resource to the execution priority in /review-settings."
          : `No ${kind} worker route is configured. Add at least one eligible resource in /review-settings.`,
      );
    }
    if (kind === "research" && options?.reviewOverride?.mode === "selected") {
      // Issue #26: research runs have no review stage, so a selected-reviewer
      // override could never take effect. Failing closed here keeps an
      // explicit user choice from being silently discarded; mode "off" is a
      // consistent no-op for research and stays allowed.
      throw new Error("Research tasks have no review stage; remove the selected-reviewer override from this research entry (mode off is fine).");
    }
    // Finding 15: fail closed at the unsettled admission cap before any
    // filesystem resources are created.
    if (tasks.length > MAX_UNSETTLED_TASKS_PER_EXECUTION) {
      throw new Error(
        `At most ${MAX_UNSETTLED_TASKS_PER_EXECUTION} unsettled tasks are admitted per execution; ${tasks.length} were requested. Split the work across sequential top-offs after tasks settle.`,
      );
    }
    // #673: before any filesystem resource exists, so a refusal leaves nothing.
    if (options?.models) reserved.take(kind, resolvedWorkerRoute(config, kind), options.models);
    // #220 pass-1: the in-place workspace may contain the system temp tree;
    // place the group's artifact root OUTSIDE the selected directory (or fail
    // closed at start when no writable outside location exists). The kind is
    // passed through; execute/research keep the default temp root.
    // #682: a guarded call is re-checked immediately before allocation (after
    // target resolution and temp-base lookup awaited the filesystem), so a
    // caller revoked before then leaves nothing behind. Once allocated, every
    // abandonment of a guarded call (detach, shutdown, or revocation, which can
    // coincide across the same await) retains and reports the unpublished root:
    // Node cannot atomically check a directory's identity and remove it, so no
    // path-based removal could guarantee it deletes only what this call
    // created. An unguarded (Pi) call keeps its original cleanup.
    const { root, tempBase, creationPath } = await createExecutionRoot(cwd, kind, effectGuard);
    const abandonStart = async (reason: string): Promise<never> => {
      if (effectGuard === undefined) {
        await rm(root, { recursive: true, force: true });
        throw new Error(reason);
      }
      throw new Error(`${reason} Its unpublished execution root was retained at ${creationPath}: safe ownership-checked removal is unavailable.`);
    };
    // Group creation awaited the filesystem: a detach/shutdown may have begun
    // (and completed its quiescence) meanwhile. Never attach a group — and
    // // never register a save tail — after lifecycle completion; discard the
    // unused root instead.
    if (this.shuttingDown || this.detaching > 0 || this.detachEpoch !== detachEpoch) {
      return abandonStart("Application shutdown or controller detach began while the execution group was being created.");
    }
    const executionId = `exec-${randomUUID()}`;
    const now = new Date().toISOString();
    const group: BackgroundExecutionGroup = {
      version: GROUP_VERSION,
      revision: 0,
      integritySha256: "",
      executionId,
      kind,
      root,
      ...(tempBase ? { tempBase } : {}),
      cwd,
      sessionCwd: resolve(this.input.cwd()),
      ...(options?.scheduledTaskId !== undefined ? { scheduledTaskId: options.scheduledTaskId } : {}),
      ...(options?.workerResourceId !== undefined ? { scheduledWorkerResourceId: options.workerResourceId } : {}),
      ...(options?.reviewOverride !== undefined ? { scheduledReviewOverride: options.reviewOverride } : {}),
      ...(options?.startCallFingerprint !== undefined ? { startCallFingerprint: options.startCallFingerprint } : {}),
      createdAt: now,
      updatedAt: now,
      peakConcurrency: 0,
      tasks: tasks.map((definition) => newTask({ ...definition, reviewEvidencePolicy: { ...evidencePolicy } })),
      // Finding 15: truthful lifetime aggregates start here and grow with
      // admissions, independent of the bounded inline task window.
      totalTaskCount: tasks.length,
      settledArchivedCount: 0,
    };
    // #682: last guard point, after the last owner callback (`cwd()` above)
    // and immediately before attachment, with nothing in between. A caller
    // revoked across root creation (or by that callback) attaches nothing;
    // the unpublished root is left untouched and reported. Once attached the
    // group is admitted work: a later revocation neither rolls it back nor
    // cancels its tasks.
    if (!effectGuardCurrent(effectGuard)) return abandonStart(EFFECT_GUARD_START_REVOKED);
    this.groups.set(executionId, group);
    bindApplicationSession(group, this.input.applicationSession);
    logTasksAdmitted(group, group.tasks);
    this.recordChosenWorkers(group.tasks, reserved);
    // Issue #222: register the launch-notice gate before the group becomes
    // schedulable, so even a task that settles while this start call is still
    // finishing cannot deliver a result wake before the notice.
    if (options?.launchNoticeGate !== undefined) this.wakes.setLaunchNoticeGate(executionId, options.launchNoticeGate);
    try {
      await this.save(group);
      await this.publishAssociations();
    } finally {
      // Attached work is admitted: like queued work, it outlives a failed save.
      this.dispatch.launchReserved(group);
    }
    void this.dispatch.pump();
    return this.inspect(executionId);
  }

  /**
   * #25: resolve the group's execution target once at creation. An omitted or
   * blank workspace defaults to the parent session's working directory,
   * preserving current behavior. A supplied workspace must be an existing,
   * accessible directory (an explicitly authorized development checkout or Git
   * worktree). A leading `~`/`~/...` home prefix expands against the user's
   * home through the shared Pi-native rule before any anchoring; every other
   * spelling — relative, absolute, `~user` — keeps its existing semantics,
   * with relative paths resolving against the parent session's working
   * directory like every other session-relative path in this feature. The
   * target is canonicalized through realpath so the persisted target is a
   * stable identity that later symlink redirection cannot move. The target
   * is the capture/landing destination, never worker scratch: every task still
   * receives its own isolated worktree captured from it. No directory creation,
   * cloning, or worktree management happens here.
   */
  private async resolveExecutionTarget(workspace?: string): Promise<string> {
    const parentCwd = resolve(this.input.cwd());
    if (workspace === undefined || workspace.trim() === "") return parentCwd;
    // #25: session-relative, never anchored at the process cwd, which can
    // diverge from the session's working directory. A leading `~`/`~/...`
    // (the Pi-native home prefix) expands against the user's home before the
    // anchor; every other spelling resolves exactly as before.
    const candidate = resolve(parentCwd, expandHomePath(workspace));
    let stats;
    try {
      stats = await stat(candidate);
    } catch {
      throw new Error(`Execution workspace ${workspace} does not exist or is not accessible.`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Execution workspace ${workspace} must be an existing directory (an authorized development checkout or Git worktree).`);
    }
    return realpath(candidate);
  }

  /**
   * #25: the parent session's working directory a group was created from.
   * Session-scoped identity checks compare against this value independently of
   * the selected target; legacy groups fall back to `cwd`, which always held
   * the parent session's directory before explicit workspaces existed.
   */
  private sessionCwdOf(group: BackgroundExecutionGroup): string {
    return group.sessionCwd ?? group.cwd;
  }

  /**
   * Finding 15: fail closed at the unsettled admission cap. Shared by
   * SubtasksAdd, archived-task reactivation, and recovery adoption into an
   * existing execution, so no path can push an execution past the cap.
   * Sequential top-offs after prior tasks settle remain supported without
   * limit.
   */
  private assertUnsettledAdmissionCapacity(group: BackgroundExecutionGroup, requested: number): void {
    const unsettled = group.tasks.filter((task) => !isArchivableTaskState(task.state)).length;
    if (unsettled + requested > MAX_UNSETTLED_TASKS_PER_EXECUTION) {
      throw new Error(
        `Execution ${group.executionId} already holds ${unsettled} unsettled task(s); at most ${MAX_UNSETTLED_TASKS_PER_EXECUTION} unsettled tasks are admitted per execution. `
        + "Wait for tasks to land or report (sequential settled top-offs remain supported), or start a new execution for the additional work.",
      );
    }
  }

  /**
   * True when the task handle resolves to a settled record owned by one of
   * this controller's executions: inline settled, execution-bound archive, or
   * authenticated legacy membership. Used to refuse stale-bundle adoption of
   * this controller's own completed work without blocking legitimate
   * legacy-bundle continuation of genuinely lost operations.
   */
  private async settledArchiveOwner(taskId: string): Promise<string | undefined> {
    for (const group of this.groups.values()) {
      const inline = group.tasks.find((candidate) => candidate.taskId === taskId);
      if (inline && isArchivableTaskState(inline.state)) return group.executionId;
      try {
        if (await this.journal.loadArchived(group, taskId)) return group.executionId;
      } catch {
        // Not provably ours (tampered/foreign archive): adoption proceeds and
        // the archive integrity problem surfaces on exact inspection instead.
      }
    }
    return undefined;
  }

  async add(
    executionId: string | undefined,
    tasks: BackgroundTaskDefinition[],
    options?: {
      launchNoticeGate?: Promise<void>;
      /**
       * #682: optional trusted per-call lifecycle guard (see
       * {@linkcode ControllerEffectGuard}). Checked on entry and again
       * immediately before the new tasks are attached, after the last owner
       * callback; never after. Omitted (Pi, /subtask-add) keeps Add exactly as
       * before.
       */
      effectGuard?: ControllerEffectGuard;
      /** #673: the chosen model of each task, by index; see {@linkcode ScheduledStartOptions.models}. */
      models?: readonly (string | undefined)[];
    },
  ): Promise<BackgroundInspection> {
    const effectGuard = options?.effectGuard;
    requireEffectGuard(effectGuard, EFFECT_GUARD_ADD_REVOKED);
    const group = this.resolveGroup(executionId);
    // The rule Start applies: work no route can serve is refused, not queued.
    if (this.routeForGroup(group).length === 0) {
      // A scheduled pin is this group's only route; adding another resource would not help.
      if (group.scheduledWorkerResourceId !== undefined) {
        throw new Error(`This scheduled execution is pinned to worker resource ${group.scheduledWorkerResourceId}, which the current settings no longer offer for ${group.kind} tasks; no tasks were added. Restore that resource in /review-settings or start a new execution.`);
      }
      throw new Error(
        group.kind === "inplace"
          ? "No execution worker route is configured for in-place tasks in the current settings; no tasks were added. Add at least one eligible resource to the execution priority in /review-settings."
          : `No ${group.kind} worker route is configured in the current settings; no tasks were added. Add at least one eligible resource in /review-settings.`,
      );
    }
    const evidencePolicy = captureWorkerReviewEvidencePolicy(effectiveReviewEvidenceSettings(this.input.config), group.kind);
    // #25: SubtasksAdd inherits the group's selected target; only the parent
    // session identity is checked here.
    if (resolve(this.sessionCwdOf(group)) !== resolve(this.input.cwd())) throw new Error("Execution group belongs to a different workspace.");
    this.assertUnsettledAdmissionCapacity(group, tasks.length);
    const created = tasks.map((definition) => newTask({ ...definition, reviewEvidencePolicy: { ...evidencePolicy } }));
    // #682: last guard point, after the last owner callback (`cwd()` above)
    // and immediately before attachment, with nothing in between. Once
    // attached the tasks are admitted work: a later revocation neither rolls
    // them back nor cancels them, and they dispatch and wake as any Add does.
    // #673: everything from the reservation to the attachment is synchronous
    // and only the guard can fail between them.
    const reserved = this.dispatch.reservation();
    try {
      if (options?.models) reserved.take(group.kind, this.routeForGroup(group), options.models);
      requireEffectGuard(effectGuard, EFFECT_GUARD_ADD_REVOKED);
    } catch (error) {
      reserved.release();
      throw error;
    }
    group.tasks.push(...created);
    logTasksAdmitted(group, created);
    this.recordChosenWorkers(created, reserved);
    group.totalTaskCount = (group.totalTaskCount ?? group.tasks.length - created.length) + created.length;
    group.updatedAt = new Date().toISOString();
    // Issue #222: a non-model-initiated add registers its launch-notice gate
    // before the added tasks can be dispatched, so their result wakes stay
    // causally ordered behind the notice as with any other admission.
    if (options?.launchNoticeGate !== undefined) this.wakes.setLaunchNoticeGate(group.executionId, options.launchNoticeGate);
    try {
      await this.save(group);
    } finally {
      this.dispatch.launchReserved(group);
    }
    void this.dispatch.pump();
    // The inspection carries the whole execution inventory; the exact newly
    // assigned ids let the original Add card identify its own tasks.
    return { ...this.inspect(group.executionId), addedTaskIds: created.map((task) => task.taskId) };
  }

  /** #673: the models a task may name right now. Reads only; reserves nothing. */
  modelInventory(): SubtaskModelInventory {
    const config = this.input.config;
    const { configuredWorkerLimit, activeWorkers } = this.dispatch.capacity();
    return {
      enabled: subtaskModelSelectionEnabled(config),
      configuredWorkerLimit,
      activeWorkers,
      roles: (["execute", "research"] as const).map((kind) => ({
        kind,
        models: this.dispatch.modelChoices(resolvedWorkerRoute(config, kind)),
      })),
    };
  }

  /** #673: bind each reserved worker to its task and record the choice, in the turn the task is attached. */
  private recordChosenWorkers(tasks: readonly BackgroundTaskRecord[], reserved: WorkerReservation): void {
    for (const { task, entry } of reserved.bind(tasks)) {
      task.requestedModel = workerModelName(entry.selection);
      task.executorEntryId = entry.entryId;
    }
  }

  private queuedDispatchState(task: BackgroundTaskRecord): "assigned_starting" | "waiting_for_capacity" | undefined {
    if (task.state !== "queued") return undefined;
    return this.dispatch.isAssigned(task.taskId) ? "assigned_starting" : "waiting_for_capacity";
  }

  inspect(executionId?: string, taskId?: string, offset?: number, lines?: number): BackgroundInspection {
    const group = this.resolveGroup(executionId);
    const selected = taskId ? group.tasks.filter((task) => task.taskId === taskId) : group.tasks;
    if (taskId && selected.length === 0) throw new Error(`Unknown task ${taskId}.`);
    return this.buildInspection(group, selected, offset, lines);
  }

  /**
   * Finding 15: exact task inspection that also recovers settled tasks whose
   * records were evicted from the bounded inline window. The compacted task
   * archive is loaded lazily and integrity-checked; a missing archive keeps
   * the original unknown-task failure while a malformed or tampered archive
   * fails closed with its integrity diagnostic. Bounded list inspections stay
   * synchronous via inspect(); every list discloses archivedCount omissions.
   */
  async inspectTask(
    executionId?: string,
    taskId?: string,
    offset?: number,
    lines?: number,
    evidence?: SubtaskEvidenceSelector,
    effectGuard?: ControllerEffectGuard,
  ): Promise<BackgroundInspection> {
    requireEffectGuard(effectGuard, EFFECT_GUARD_INSPECT_REVOKED);
    const group = this.resolveGroup(executionId);
    // #61: an evidence read is read-only navigation. Resolve the exact task and
    // build its ONE coherent evidence read BEFORE any recovery mutation or save,
    // so a failing selector (mistyped entryId, unknown callId, malformed/expired
    // cursor, out-of-range index) throws without touching durable state. The
    // validated read is retained and returned below instead of being rebuilt:
    // a post-recovery rebuild could observe a different snapshot (source
    // replacement/retention by an external writer, or a backfilled result
    // changing the indexed sources) and raise a selector error only AFTER the
    // recovery writes — and it would double the bounded artifact construction on
    // every evidence read. Genuine (non-evidence) reads keep the recovery
    // behavior below unchanged.
    let evidenceRead: SubtaskEvidenceRead | undefined;
    if (evidence) {
      if (!taskId) throw new Error("Evidence inspection requires a known taskId.");
      const task = group.tasks.find((candidate) => candidate.taskId === taskId)
        ?? await this.journal.loadArchived(group, taskId);
      if (!task) throw new Error(`Unknown task ${taskId}.`);
      // One coherent read: confined artifact scan and selector navigation over
      // the same snapshot. Confinement and cursor checks are unchanged; any
      // scoped selector error is thrown before any mutation.
      evidenceRead = await this.buildEvidenceRead(group, task, evidence);
    }
    for (const task of group.tasks.filter((task) => !taskId || task.taskId === taskId)) {
      if (group.kind !== "execute" || !task.waveRoot || isArchivableTaskState(task.state)
        || isActiveTaskState(task.state) || this.dispatch.isRunning(task.taskId) || this.recovery.isMerging(task.taskId)) continue;
      // #682: with a guard, the backfill's first task update runs only for a
      // caller still current after recovery's awaits; a revoked caller records
      // neither the backfill nor a refusal activity, and saves nothing. A
      // backfill already applied (earlier task, or past `beforeUpdate`) is
      // admitted and still saved, never rolled back. No guard: unchanged.
      let guardRefused = false;
      try {
        await this.recoverTaskAssociation(group, task, undefined, effectGuard
          ? {
              beforeUpdate: () => {
                if (effectGuardCurrent(effectGuard)) return;
                guardRefused = true;
                throw new Error(EFFECT_GUARD_INSPECT_REVOKED);
              },
            }
          : undefined);
      } catch (error) {
        if (guardRefused || !effectGuardCurrent(effectGuard)) throw new Error(EFFECT_GUARD_INSPECT_REVOKED);
        this.addActivity(task, "recovery", `Checkpoint backfill refused: ${messageOf(error)}`);
      }
      await this.save(group);
    }
    let inspection: BackgroundInspection;
    let task: BackgroundTaskRecord | undefined;
    try {
      inspection = this.inspect(executionId, taskId, offset, lines);
      if (taskId) task = group.tasks.find((candidate) => candidate.taskId === taskId);
    } catch (error) {
      if (!taskId) throw error;
      const archived = await this.journal.loadArchived(group, taskId);
      if (!archived) throw error;
      inspection = this.buildInspection(group, [archived], offset, lines);
      task = archived;
    }
    if (evidence) {
      if (!taskId || !task || !evidenceRead) throw new Error("Evidence inspection requires a known taskId.");
      // Return the single pre-recovery read: its snapshot and context are
      // coherent, and no selector validation runs after the recovery writes
      // above. The accompanying inspection still reflects any backfilled state;
      // a follow-up evidence read picks up post-recovery changes.
      return { ...inspection, evidence: evidenceRead };
    }
    return inspection;
  }

  /**
   * Issue #33: bounded read-only evidence navigation for one task. Sources are
   * derived only from the task's durable artifacts (never caller-supplied
   * paths); all content is redacted before retention or display. Cursor and
   * navigation failures propagate as explicit errors.
   */
  private buildEvidenceRead(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    selector: SubtaskEvidenceSelector,
  ): Promise<SubtaskEvidenceRead> {
    return readTaskEvidence(group, task, () => this.durableArtifactDirOf(group, task), selector);
  }

  private buildInspection(
    group: BackgroundExecutionGroup,
    selected: BackgroundTaskRecord[],
    offset?: number,
    lines?: number,
  ): BackgroundInspection {
    const from = Math.max(0, offset ?? 0);
    const count = Math.max(1, Math.min(lines ?? MAX_ACTIVITY, 500));
    // #25 multi-target: at most one gate per group (same-root landings
    // serialize behind the coordinator), so a single optional field suffices.
    const conflictGate = this.conflictGates.forExecution(group.executionId);
    return {
      executionId: group.executionId,
      kind: group.kind,
      revision: group.revision,
      root: group.root,
      cwd: group.cwd,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
      peakConcurrency: group.peakConcurrency ?? 0,
      activeCount: group.tasks.filter((task) => isActiveTaskState(task.state)).length,
      // Finding 15: truthful lifetime/aggregate counts instead of the bounded
      // inline window, plus explicit disclosure of archive-only omissions.
      historicalCount: group.totalTaskCount ?? group.tasks.length,
      archivedCount: group.settledArchivedCount ?? 0,
      scheduling: this.schedulingSnapshot(group),
      conflictGate: conflictGate
        ? cloneConflictGate(conflictGate)
        : undefined,
      tasks: selected.map((task) => {
        const control = this.dispatch.run(task.taskId)?.control;
        return {
          ...cloneTask(task),
          timing: taskTiming(task),
          dispatchState: this.queuedDispatchState(task),
          activity: task.activity.slice(offset === undefined ? Math.max(0, task.activity.length - count) : from, offset === undefined ? undefined : from + count),
          artifactDir: this.durableArtifactDirOf(group, task),
          liveControl: control
            ? { adapter: control.adapter, generation: control.generation, protocol: control.protocol, ...control.capabilities }
            : undefined,
        };
      }),
    };
  }

  list(): BackgroundInspection[] {
    return [...this.groups.values()].map((group) => this.inspect(group.executionId));
  }

  /**
   * Liveness for the exact model-facing SubtasksStart request. A known active
   * group whose recorded start-call fingerprint matches returns active, even
   * when other legacy groups are present; known different active groups remain
   * nonblocking. #195: an older/restored active group without a trustworthy
   * fingerprint is unidentifiable rather than unknown — it cannot match the
   * submitted fingerprint and no longer makes the answer unknown, so it does
   * not by itself block an otherwise admissible start. The accepted duplicate
   * risk is disclosed, not hidden: because that legacy group's original
   * submitted identity is unavailable, an identical new start can duplicate its
   * still-active work; the new start is not proven distinct or safe. `unknown`
   * still fails closed at the preflight boundary when the liveness lookup
   * itself is unavailable or throws. Settled groups do not participate.
   */
  startLiveness(fingerprint: string): StartLiveness {
    for (const group of this.groups.values()) {
      if (!group.tasks.some((task) => isActiveTaskState(task.state))) continue;
      const recorded = group.startCallFingerprint;
      // Unidentifiable legacy groups cannot match; skipping them is the
      // accepted duplicate-risk tradeoff, not a liveness failure.
      if (typeof recorded !== "string" || !/^[0-9a-f]{64}$/.test(recorded)) continue;
      if (recorded === fingerprint) {
        return { state: "active", identity: group.executionId };
      }
    }
    return { state: "inactive" };
  }

  /**
   * #93: in-memory dispatch provenance projection for original SubtasksStart/
   * SubtasksAdd tool cards. Read directly from the authoritative live task
   * records: no inspection call, no filesystem I/O, no expansion fetch, and
   * no duplicated logical state. Unknown execution ids return undefined (the
   * card keeps its truthful static snapshot).
   */
  liveDispatchView(executionId: string): SubtaskCardDispatchView | undefined {
    const group = this.groups.get(executionId);
    if (!group) return undefined;
    return {
      executionId: group.executionId,
      kind: group.kind,
      targetWorkspace: group.cwd,
      tasks: group.tasks.map((task) => ({
        taskId: task.taskId,
        state: task.state,
        dispatchState: this.queuedDispatchState(task),
        initialDispatch: task.initialDispatch,
        dispatch: task.dispatch,
      })),
    };
  }

  /**
   * #93: record an actual delivery-boundary dispatch capture on the durable
   * task record and fan the event out to rendered original cards. The first
   * capture stays in `initialDispatch`; `dispatch` always holds the latest
   * actual delivery. Records are published only when the adapter's transport
   * accepted the prompt write; failures before delivery publish nothing. Turn
   * ACK/compliance remain separate facts recorded elsewhere.
   */
  private recordDispatch(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    record: SubtaskDispatchRecord,
  ): void {
    // #306: consumption is gated by the first delivery of the SCHEDULED
    // EXECUTION GROUP, not each task. add() retains scheduledTaskId while every
    // added task begins without initialDispatch — an added task's first prompt
    // delivery must not re-consume an entry the user manually re-armed. Archived
    // settled history suppresses consumption too: a group whose start already
    // settled (and was archived) has no live start signal to report.
    const firstDelivery = task.initialDispatch === undefined
      && (group.settledArchivedCount ?? 0) === 0
      && !group.tasks.some((candidate) => candidate !== task && candidate.initialDispatch !== undefined);
    task.initialDispatch ??= { ...record };
    task.dispatch = { ...record };
    task.updatedAt = new Date().toISOString();
    // #306: the transport accepted this prompt's write — but only the FIRST
    // actual delivery of this execution consumes a one-shot entry. Corrections,
    // retries, and continuations (including recovery re-dispatches, whose
    // initialDispatch survives) must not re-consume an entry the user manually
    // re-armed while this execution is still active or recoverable.
    if (
      firstDelivery
      && group.scheduledTaskId !== undefined
      && this.input.onScheduledDispatchRecorded !== undefined
    ) {
      try {
        this.input.onScheduledDispatchRecorded(group.scheduledTaskId);
      } catch {
        // Observer reporting is best-effort; the dispatch record itself is
        // already authoritative and stays recorded.
      }
    }
    // The settling check lets the fan-out sweep retire subscriptions for
    // executions that can no longer dispatch, while any execution with a live
    // (e.g. still-queued or paused-recoverable) card is never evicted.
    notifyDispatchCards(group.executionId, task.taskId, (executionId) => this.allTasksArchivable(executionId));
  }

  /** #93 card-sweep input: `true` only when this controller knows the
   * execution and every one of its tasks is ARCHIVABLE (permanently
   * terminal). Inactive but recoverable states — paused_recoverable, failed,
   * stopped — can be continued and dispatch again, so their original cards
   * keep their subscriptions. Unknown executions report `undefined`
   * (keep watching). */
  private allTasksArchivable(executionId: string): boolean | undefined {
    const group = this.groups.get(executionId);
    if (!group || group.tasks.length === 0) return undefined;
    return group.tasks.every((task) => isArchivableTaskState(task.state));
  }

  watch(executionId: string | undefined, afterMs: number | undefined, rules?: WatchRules, taskId?: string): BackgroundWatchSubscription {
    const group = taskId === undefined ? this.resolveGroup(executionId) : this.resolveWatchedTaskGroup(executionId, taskId);
    // #25: session identity only; the selected target may differ from it.
    if (resolve(this.sessionCwdOf(group)) !== resolve(this.input.cwd())) throw new Error("Execution group belongs to a different workspace.");
    if (taskId !== undefined) {
      const state = group.tasks.find((task) => task.taskId === taskId)?.state;
      if (state === undefined || !isActiveTaskState(state)) {
        throw new Error(`Task ${taskId} is not active (${state ?? "settled and archived"}), so there is nothing to watch.`);
      }
    } else if (!group.tasks.some((task) => isActiveTaskState(task.state))) {
      throw new Error(`Execution ${group.executionId} has no active tasks to watch.`);
    }
    // The armed subscription, its timer, and queued checkpoint inspections
    // live in ./wake-delivery (Issue #222 sequencing owned there).
    return this.wakes.armWatch(group.executionId, afterMs, rules, taskId);
  }

  /** #867: the one group holding a watched task, live or settled into its
   * archive (including handles known only from the archive index). A named execution must be that group; nothing is guessed. */
  private resolveWatchedTaskGroup(executionId: string | undefined, taskId: string): BackgroundExecutionGroup {
    const named = executionId === undefined ? undefined : this.resolveGroup(executionId);
    const owners = (named ? [named] : [...this.groups.values()]).filter((group) =>
      group.tasks.some((task) => task.taskId === taskId)
      || this.journal.handleIds(group.executionId).has(taskId));
    if (owners.length === 1) return owners[0]!;
    if (named) throw new Error(`Task ${taskId} does not belong to execution ${named.executionId}.`);
    throw new Error(owners.length === 0
      ? `Unknown task ${taskId}.`
      : `Task ${taskId} belongs to ${owners.length} executions; supply executionId as well.`);
  }

  /** Pair the Pi readiness rows with the same generation used by the host
   * census. An admission can already own work before its first row appears;
   * a force merge can land even though the task's row is terminal. */
  reviewActivityRevision(): number | undefined {
    if (this.ownerTransitionInFlight() || this.shuttingDown || this.startAdmissions > 0
      || this.recoveryAdmissions > 0 || this.continuationAdmissions.size > 0
      || this.recovery.mergingTaskIds().length > 0 || this.dispatch.runningTaskIds().length > 0) return undefined;
    return this.censusRevision;
  }

  pendingReviewWakes(): readonly string[] { return this.wakes.pendingReviewWakes(); }
  observeReviewWake(message: unknown): void { this.wakes.observeReviewWake(message); }
  observeReviewResponse(message: unknown): void { this.wakes.observeReviewResponse(message); }

  reviewReadiness(): BackgroundReviewReadinessTask[] {
    // Review pass 4: readiness checks run repeatedly during orchestration —
    // read the controller-wide active-task index instead of traversing every
    // settled window in every attached group. The active-state filter stays
    // defensive so an unsynchronized transition can never surface.
    const readiness: BackgroundReviewReadinessTask[] = [...this.activeTasks.values()]
      .filter(({ task }) => isActiveTaskState(task.state))
      .map(({ group, task }) => ({
        executionId: group.executionId,
        kind: group.kind,
        taskId: task.taskId,
        title: task.definition.title,
        state: task.state,
      }));
    // #175: with the landed-change review policy on, a same-workspace conflict
    // gate keeps its task a review-readiness blocker until SubtasksMarkClean
    // resolves it: the materialized conflict markers sit in the primary review
    // window, so the model's idle review must not run against unresolved
    // markers. Only the final resolved diff becomes landed evidence, at the
    // ordinary next idle review. The policy off keeps the exact prior
    // behavior (conflicted tasks were not readiness blockers); foreign-target
    // gates never put markers in the parent window, and identity-resolution
    // errors fail closed to blocking.
    readiness.push(...this.conflictReviewReadiness());
    return readiness;
  }

  private conflictReviewReadiness(): BackgroundReviewReadinessTask[] {
    const readiness: BackgroundReviewReadinessTask[] = [];
    if (this.conflictGates.size === 0 || !this.ledger.reviewLandedChangesEnabled()) return readiness;
    for (const { gate } of this.conflictGates.entries()) {
      if (!sameWorkspaceGate(gate.sourceRoot, this.input.cwd())) continue;
      const group = this.groups.get(gate.executionId);
      const task = group?.tasks.find((candidate) => candidate.taskId === gate.taskId);
      if (!group || !task || task.state !== "conflicted") continue;
      readiness.push({
        executionId: group.executionId,
        kind: group.kind,
        taskId: task.taskId,
        title: task.definition.title,
        state: task.state,
      });
    }
    return readiness;
  }

  async continueTask(input: {
    executionId?: string;
    taskId?: string;
    bundle?: ReattachmentBundle;
    instructions: string;
    instructionId: string;
    actor: "model" | "user";
    /**
     * #179: explicit same-worktree continuation of a stopped execute task
     * without a verified checkpoint. Omitted/false keeps the strict
     * checkpoint-verified default unchanged.
     */
    inPlace?: boolean;
  }, options?: {
    /**
     * #682: optional trusted per-call lifecycle guard (see
     * {@linkcode ControllerEffectGuard}). Checked on entry, at every
     * continuation admission recheck (each also an epoch check), and
     * immediately before the first recovery update that follows an await;
     * never after the continuation is queued, so admitted work is saved and
     * pumped as any Continue. A guarded call never adopts an explicit bundle.
     * Omitted (Pi, /subtask-continue) keeps Continue exactly as before.
     */
    effectGuard?: ControllerEffectGuard;
  }): Promise<BackgroundInspection> {
    const effectGuard = options?.effectGuard;
    requireEffectGuard(effectGuard, EFFECT_GUARD_CONTINUE_REVOKED);
    if (effectGuard !== undefined && input.bundle !== undefined) {
      throw new Error("A guarded continuation does not admit an explicit reattachment bundle; nothing was continued, adopted, or changed.");
    }
    const taskId = input.taskId ?? input.bundle?.taskId ?? this.resolveTask(input.executionId).task.taskId;
    if (this.shuttingDown || this.detaching > 0) throw new Error("Application shutdown or controller detach is in progress.");
    if (this.continuationAdmissions.has(taskId)) throw new Error(`Task ${taskId} has a continuation admission in progress.`);
    if (this.recovery.isMerging(taskId)) throw new Error(`Task ${taskId} has a force-merge in progress.`);
    const epoch = this.detachEpoch;
    this.continuationAdmissions.add(taskId);
    this.censusRevision += 1;
    this.signalHostAdmissionOpened();
    // The reservation is a concurrency guard only, never accepted activity: a
    // rejected or duplicate continuation must publish no positive intent. The
    // finally reconciles the exact record this admission observed — including an
    // archive-only task that was never inserted inline — so no token is stranded.
    let observedTarget: BackgroundTaskRecord | undefined;
    try {
      return await this.admitContinuation(input, epoch, (task) => { observedTarget = task; }, effectGuard);
    } finally {
      this.continuationAdmissions.delete(taskId);
      this.censusRevision += 1;
      const task = observedTarget ?? this.taskById(taskId);
      if (task) this.syncActiveIntent(task);
      this.signalActivityReadiness();
    }
  }

  private async admitContinuation(
    input: Parameters<BackgroundExecutionController["continueTask"]>[0],
    epoch: number,
    onTarget?: (task: BackgroundTaskRecord) => void,
    effectGuard?: ControllerEffectGuard,
  ): Promise<BackgroundInspection> {
    if (input.inPlace === true) return this.admitInPlaceContinuation(input, epoch, onTarget, effectGuard);
    const target = await this.resolveOrAdoptTask(input.executionId, input.taskId, input.bundle, {
      deferUnverifiedRestoreRecovery: true,
    });
    const { group, task } = target;
    onTarget?.(task);
    const archiveOnly = target.archiveOnly === true;
    this.assertContinuationAdmission(task, epoch, effectGuard);
    // No activity is published here: intent is acquired only when the accepted
    // admission actually queues the task, synchronously inside save() before
    // dispatch can run. Every earlier refusal therefore stays at the prior state.
    // #220: an in-place task continues by resuming its retained session in the
    // same workspace — there is no wave bundle, capture, or checkpoint, so the
    // bundle-required strict path must never claim otherwise. Recovery for a
    // task that never dispatched stays bundle-less by design.
    if (isInPlaceKind(group.kind)) {
      const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
      if (duplicate) return this.inspect(group.executionId, task.taskId);
      if (isArchivableTaskState(task.state)) {
        throw new Error(`In-place continuation refused: task ${task.taskId} is ${task.state}; settled in-place work stays where the worker made it and cannot be re-run through this handle. Launch a new in-place task instead.`);
      }
      task.pendingContinuation = { instructions: input.instructions, instructionId: input.instructionId };
      task.commands.push({
        instructionId: input.instructionId,
        action: "continue",
        actor: input.actor,
        text: input.instructions,
        status: "queued",
        createdAt: new Date().toISOString(),
      });
      transitionTask(group, task, "queued", "follow-up");
      this.addActivity(task, "continue", `In-place continuation admitted (${input.instructionId}): the same workspace is reused without a captured base or checkpoint; prior writes remain.`);
      await this.save(group);
      void this.dispatch.pump();
      return this.inspect(group.executionId, task.taskId);
    }
    if (task.restoreRecoveryUnverified === true) {
      // A recorded bundle is not proof that restore's refusal was repaired.
      // Reuse the canonical recovery checks before acknowledging this command.
      await this.recoverTaskAssociation(group, task, input.bundle, {
        verifyContinuationAdmission: true, checkEvidence: true, ...continuationRecoveryFence(effectGuard),
      });
    } else if (group.kind === "execute" && (!task.bundle || input.bundle
      || (!isArchivableTaskState(task.state) && task.result?.taskResults[0]?.acceptedCommitSha))) {
      await this.recoverTaskAssociation(group, task, input.bundle, {
        checkEvidence: true, ...continuationRecoveryFence(effectGuard),
      });
    } else if (group.kind === "execute" && task.bundle && task.waveRoot
      && !task.commands.some(command => command.instructionId === input.instructionId)) {
      // Inspect may already have backfilled the bundle after a retry crash.
      // If the wave itself is unavailable, leave the existing missing-wave
      // handling intact: we have no evidence policy to verify here.
      const inspection = await inspectOperationForGit(task.bundle).catch(noteLiveGit(task)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (inspection) {
        await verifyContinuationEvidence(inspection.record, await readOperationTask(inspection.record.artifactDir));
        if (inspection.checkpointVerification.status === "verified") await readVerifiedAcceptedResult(inspection).catch(noteLiveGit(task));
      }
    }
    // No await between this recheck and command/queue mutation. Recovery may
    // have yielded to shutdown, detach, or another lifecycle state transition.
    this.assertContinuationAdmission(task, epoch, effectGuard);
    const bundle = task.bundle;
    if (!bundle) throw new Error(`Task ${task.taskId} has no durable continuation bundle.`);
    const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
    if (duplicate) {
      if (duplicate.inPlace === true) {
        throw new Error(`Instruction ${input.instructionId} was already admitted as an explicit in-place continuation; retry with inPlace: true or use a new instructionId.`);
      }
      return archiveOnly
        ? this.buildInspection(group, [task])
        : this.inspect(group.executionId, task.taskId);
    }
    // Finding 15 (review pass 2): settled-task reactivation re-enters the
    // unsettled population — the shared admission cap applies to inline
    // settled and archive-only reactivation alike. Re-admission mutates
    // controller state only after bundle and duplicate validation, so a
    // bundle-less or duplicate continuation leaves counts and state exactly
    // as they were.
    if (isArchivableTaskState(task.state)) this.assertUnsettledAdmissionCapacity(group, 1);
    if (archiveOnly) this.journal.readmit(group, task);
    task.bundle = { ...bundle };
    delete task.restoreRecoveryUnverified;
    task.pendingContinuation = { instructions: input.instructions, instructionId: input.instructionId };
    task.commands.push({
      instructionId: input.instructionId,
      action: "continue",
      actor: input.actor,
      text: input.instructions,
      status: "queued",
      createdAt: new Date().toISOString(),
    });
    transitionTask(group, task, "queued", "follow-up");
    await this.save(group);
    void this.dispatch.pump();
    return this.inspect(group.executionId, task.taskId);
  }

  /**
   * #179: explicit in-place admission. Only an inline, stopped, unlanded
   * execute task owned by this controller qualifies; archived/adopted work
   * never does. Idempotency is decided before any verification so a replayed
   * instruction never re-runs gates against a folder the first run consumed.
   * Verification is read-only: nothing is created, copied, reset, checked
   * out, cleaned, or staged during admission.
   */
  private async admitInPlaceContinuation(
    input: Parameters<BackgroundExecutionController["continueTask"]>[0],
    epoch: number,
    onTarget?: (task: BackgroundTaskRecord) => void,
    effectGuard?: ControllerEffectGuard,
  ): Promise<BackgroundInspection> {
    const { group, task } = this.resolveTask(input.executionId, input.taskId ?? input.bundle?.taskId);
    onTarget?.(task);
    if (group.kind !== "execute") {
      throw new Error(`In-place continuation applies only to execute tasks; ${task.taskId} is a ${group.kind} task.`);
    }
    this.assertContinuationAdmission(task, epoch, effectGuard);
    const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
    if (duplicate) {
      if (duplicate.action !== "continue" || duplicate.inPlace !== true) {
        throw new Error(`Instruction ${input.instructionId} was already used for a ${duplicate.action} command without the in-place opt-in; use a new instructionId.`);
      }
      return this.inspect(group.executionId, task.taskId);
    }
    this.assertInPlaceTaskGates(group, task);
    await this.recoverTaskAssociation(group, task, input.bundle, {
      inPlace: true, checkEvidence: true,
      ...(task.restoreRecoveryUnverified === true ? { verifyContinuationAdmission: true } : {}),
      ...continuationRecoveryFence(effectGuard),
    });
    // No await between this recheck and command/queue mutation.
    this.assertContinuationAdmission(task, epoch, effectGuard);
    this.assertInPlaceTaskGates(group, task);
    const bundle = task.bundle;
    if (!bundle) throw new Error(`Task ${task.taskId} has no durable continuation bundle.`);
    task.bundle = { ...bundle };
    delete task.restoreRecoveryUnverified;
    task.pendingContinuation = { instructions: input.instructions, instructionId: input.instructionId };
    task.commands.push({
      instructionId: input.instructionId,
      action: "continue",
      actor: input.actor,
      inPlace: true,
      text: input.instructions,
      status: "queued",
      createdAt: new Date().toISOString(),
    });
    transitionTask(group, task, "queued", "follow-up");
    this.addActivity(task, "continue", `Explicit in-place continuation admitted (${input.instructionId}); the retained worktree is reused without a verified checkpoint.`);
    await this.save(group);
    void this.dispatch.pump();
    return this.inspect(group.executionId, task.taskId);
  }

  /** #179 controller-side landing/conflict gates for in-place admission. */
  private assertInPlaceTaskGates(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    /** #781: required gates this restore has established but not installed yet. */
    restoreGatedTaskIds?: ReadonlySet<string>,
  ): void {
    if (isArchivableTaskState(task.state)) {
      throw new Error(`In-place continuation refused: task ${task.taskId} is ${task.state}; settled work has no retained worktree to reuse. Use SubtasksContinue without inPlace.`);
    }
    if (task.state === "conflicted" || restoreGatedTaskIds?.has(task.taskId) || this.conflictGates.forTask(group.executionId, task.taskId)) {
      throw new Error(`In-place continuation refused: task ${task.taskId} has an outstanding landing conflict gate. Resolve the conflict and call SubtasksMarkClean first.`);
    }
    if (!task.waveRoot) {
      throw new Error(`In-place continuation refused: task ${task.taskId} never captured a managed worktree.`);
    }
  }

  /**
   * #179 audit finding: an admitted-but-undispatched explicit in-place
   * continuation must survive an application restart as the authoritative
   * instruction. Restores the original pending instruction and in-place flag
   * by re-verifying the full read-only admission/dispatch guards (worktree
   * identity, detached HEAD, writer quiescence, landing gates, checkpoint
   * posture) and re-queuing on success; on any refusal the task fails closed
   * to paused_recoverable with the original command preserved and the
   * orchestrator notified — never a substituted strict auto-resume.
   *
   * Returns whether an admitted in-place continuation was found and handled.
   * When true, the caller must not run the ordinary auto-resume branch.
   */
  private async restoreAdmittedInPlaceContinuation(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    /** #781: required gates this restore has established but not installed yet. */
    restoreGatedTaskIds: ReadonlySet<string>,
    /** #781: reports a refusal into the shared restore accounting. */
    onRefused: (error: unknown) => void,
  ): Promise<boolean> {
    const pending = task.pendingContinuation;
    if (!pending || !hasQueuedInPlaceContinuation(task)) return false;
    try {
      this.assertInPlaceTaskGates(group, task, restoreGatedTaskIds);
      // Read-only re-verification of the exact retained worktree, its
      // detached HEAD, writer quiescence, and landing gates — the same
      // admission guards the original explicit admission ran.
      await this.recoverTaskAssociation(group, task, undefined, { inPlace: true });
      this.assertInPlaceTaskGates(group, task, restoreGatedTaskIds);
    } catch (error) {
      onRefused(error);
      transitionTask(group, task, "paused_recoverable", "invalid");
      task.summary = "Admitted in-place continuation could not be re-verified after restart; the original instruction is preserved. Inspect before any resume.";
      this.addActivity(task, "recovery", `In-place continuation re-verification refused after restart: ${messageOf(error)}`);
      task.updatedAt = new Date().toISOString();
      await this.input.notify?.(
        `review gate: task ${task.taskId}: admitted in-place continuation was not resumed after restart (${messageOf(error)}); its original instruction is preserved for inspection.`,
      );
      return true;
    }
    transitionTask(group, task, "queued", "restore");
    task.summary = "Exact parent conversation restored; admitted in-place continuation re-verified and re-queued.";
    task.updatedAt = new Date().toISOString();
    this.addActivity(task, "recovery", `Admitted in-place continuation ${pending.instructionId} re-verified after restart and re-queued unchanged.`);
    return true;
  }

  private assertContinuationAdmission(task: BackgroundTaskRecord, epoch: number, effectGuard?: ControllerEffectGuard): void {
    if (this.shuttingDown || this.detaching > 0 || this.detachEpoch !== epoch) {
      throw new Error("Application shutdown or controller detach began during continuation admission.");
    }
    // #682: same synchronous turn as the epoch check and the mutation it fences.
    requireEffectGuard(effectGuard, EFFECT_GUARD_CONTINUE_REVOKED);
    if (isActiveTaskState(task.state) || this.dispatch.isRunning(task.taskId)) throw new Error(`Task ${task.taskId} is already active.`);
    if (this.recovery.isMerging(task.taskId)) throw new Error(`Task ${task.taskId} has a force-merge in progress.`);
  }

  /** Restore metadata from the task's already-owned wave, never from a guessed
   * operation id. Inspection verifies the checkpoint and supplies the current
   * revision; result evidence is separately tied to that exact checkpoint.
   *
   * #126: with `tolerateUnverifiedCheckpoint`, an explicit force-merge may
   * proceed past a missing or unverified checkpoint into salvage capture.
   * Only a *verified* checkpoint is then published as the task's continuation
   * bundle, so salvage never launders into ordinary continuation eligibility.
   */
  private async recoverTaskAssociation(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    explicit?: ReattachmentBundle,
    options?: {
      tolerateUnverifiedCheckpoint?: boolean;
      inPlace?: boolean;
      /**
       * #781: restore's strict restart eligibility check. Durable identity
       * recovery is unchanged, but a queued or stopped strict continuation with
       * an unverified checkpoint is refused here so the restore reports the
       * shared failure and pauses the task before dispatch, instead of letting
       * the continuation runner consume its pending instruction. Explicit,
       * in-place, and salvage (`tolerateUnverifiedCheckpoint`) recovery keep
       * their existing verification paths.
       */
      requireVerifiedRestartCheckpoint?: boolean;
      /** Re-verify full dispatch eligibility for a manual Continue after a restore refusal. */
      verifyContinuationAdmission?: boolean;
      /** Manual Continue must not attach a bundle before checking required observations. */
      checkEvidence?: boolean;
      /** #682: caller admission check, run immediately before the first task update. */
      beforeUpdate?: () => void;
    },
  ): Promise<void> {
    if (group.kind === "research") {
      if (options?.inPlace === true) throw new Error("In-place continuation applies only to execute tasks.");
      return this.recoverResearchTaskAssociation(group, task, explicit, options?.beforeUpdate,
        options?.verifyContinuationAdmission).catch(noteLiveGit(task));
    }
    if (!task.waveRoot) {
      if (explicit || options?.verifyContinuationAdmission) throw new Error("Recovery task has no durable wave ownership anchor.");
      return;
    }
    const epoch = this.detachEpoch;
    const ownedRoot = await realpath(task.waveRoot).catch((error) => {
      if (options?.verifyContinuationAdmission && (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new Error(`Task ${task.taskId} cannot continue: its durable wave directory is missing or cannot be resolved.`);
      }
      throw error;
    });
    const bundle = explicit ?? task.bundle ?? createReattachmentBundle(
      await readOperationRecord(join(ownedRoot, "artifacts", task.taskId, "operation.json")), ownedRoot,
    );
    if (bundle.taskId !== task.taskId || await realpath(bundle.waveRoot) !== ownedRoot
      || (task.bundle && (bundle.operationId !== task.bundle.operationId || bundle.waveId !== task.bundle.waveId))) {
      throw new Error("Recovery bundle does not match the task's durable wave/operation ownership.");
    }
    const inspection = await inspectOperationForGit(bundle).catch(noteLiveGit(task));
    const capture = await readWaveCaptureRecord(ownedRoot);
    // #25: the first clause is the parent-session identity check (the group's
    // creation-time session directory); the second keeps the target-identity
    // check — this wave must have been captured from the group's selected
    // target, which may be a different repository than the session's.
    if (await realpath(this.sessionCwdOf(group)) !== await realpath(this.input.cwd())
      || await realpath(capture.discovery.requestedCwd) !== await realpath(group.cwd)
      || await realpath(inspection.manifest.sourceRoot) !== await realpath(capture.discovery.captureRoot)
      || inspection.bundle.waveId !== capture.waveId
      || inspection.manifest.baseCommit !== capture.baseCommit
      || await realpath(inspection.manifest.repositoryPath) !== await realpath(capture.repositoryPath)
      || !inspection.manifest.task) {
      throw new Error("Recovery bundle source/task ownership does not match this execution.");
    }
    if (explicit && inspection.staleBundle) {
      throw new Error(`Stale reattachment bundle revision ${explicit.expectedRevision}; current operation revision is ${inspection.bundle.expectedRevision}. Inspect and retry with the returned bundle.`);
    }
    if (inspection.live) throw new Error("Recovery operation still has a live writer.");
    const verifiedCheckpoint = inspection.checkpointVerification.status === "verified";
    if (options?.inPlace === true) {
      // #179: the verified checkpoint is not required, but the retained
      // folder, HEAD, writer, failed_critical cause, and landing gates are
      // (read-only). The dispatch path re-verifies before any executor runs.
      await verifyInPlaceContinuation({ waveRoot: ownedRoot, record: inspection.record, capture, manifest: inspection.manifest }).catch(noteLiveGit(task));
    } else if ((!task.bundle || explicit
      // #781: durable identity recovery and strict restart eligibility are
      // separate questions. A queued or stopped strict continuation is the shape
      // this restore is about to hand to the dispatcher: the continuation runner
      // clears the pending instruction and marks the command delivered before the
      // operation layer refuses an invalid checkpoint. Refusing here makes the
      // restore report the shared failure and pause the task with its command
      // and bundle intact.
      || options?.verifyContinuationAdmission === true
      || (options?.requireVerifiedRestartCheckpoint === true
        && (task.state === "queued" || task.state === "stopped_for_application_exit")))
      && !verifiedCheckpoint
      && options?.tolerateUnverifiedCheckpoint !== true) {
      throw new Error(`Recovery checkpoint is not verified: ${inspection.checkpointVerification.error ?? inspection.checkpointVerification.status}`);
    }
    const savedResult = verifiedCheckpoint ? await readVerifiedAcceptedResult(inspection).catch(noteLiveGit(task)) : undefined;
    const accepted = savedResult === "outdated" ? undefined : savedResult;
    // #781: a verified checkpoint and a dead writer are not the whole question.
    // The canonical inspection can still refuse an automatic continuation for the
    // recorded operation state — a `failed_critical` record, or a legacy active
    // record with no durable writer lease, passes every check above. The
    // continuation runner clears the pending instruction and marks the command
    // delivered before it refuses that state, so a strict task this restore
    // would hand to the dispatcher is refused here and routed through the shared
    // pause-and-report path with its command and bundle intact. In-place and
    // accepted-checkpoint recovery keep their own established verifiers.
    // Accepted evidence is read first because a stopped task that retains it is
    // paused for landing by the branch below, never dispatched: continuation
    // eligibility is checked only for work that could actually be dispatched.
    // Dispatchable means this restore could hand the task to a continuation
    // runner that consumes the pending instruction. A stopped task that retains
    // accepted evidence is paused for landing by the branch below instead, so it
    // is never asked.
    const dispatchEligible = task.state === "queued"
      || (task.state === "stopped_for_application_exit"
        && (savedResult === "outdated" || !task.result?.taskResults[0]?.acceptedCommitSha) && !accepted?.acceptedCommitSha);
    let durableTask: Awaited<ReturnType<typeof readOperationTask>> | undefined;
    if (options?.verifyContinuationAdmission === true || (dispatchEligible
      && (options?.requireVerifiedRestartCheckpoint === true || options?.inPlace === true))) {
      // The canonical continuation refusal is strict-only: an admitted in-place
      // continuation has its own dedicated verifier and deliberately lacks the
      // verified checkpoint this refusal set reasons about.
      if (options?.inPlace !== true) {
        const refused = inspection.blockedActions.find((blocked) => blocked.action === "continue");
        if (refused !== undefined) {
          throw new Error(`Canonical recovery refuses this restored continuation: ${refused.reason}`);
        }
      }
      // #781: a verified checkpoint authenticates the commit, not the durable
      // task metadata the continuation runs from. Validate it with the same
      // reader the runner uses — for a strict restart AND for an admitted
      // in-place preflight, which both re-queue work that dispatches from that
      // file — so a missing or invalid task.json is refused here instead of
      // after the pending instruction is cleared and the command durably marked
      // delivered. The message names the metadata up front: the shared result
      // truncates its detail, and a bare filesystem code would not say what
      // could not be read.
      try {
        durableTask = await readOperationTask(inspection.record.artifactDir);
      } catch (error) {
        throw new Error(
          `Canonical recovery cannot read this operation's durable task.json metadata: ${messageOf(error)}`,
        );
      }
    }
    if (options?.checkEvidence) {
      await verifyContinuationEvidence(inspection.record, durableTask ?? await readOperationTask(inspection.record.artifactDir));
    }
    if (this.detachEpoch !== epoch || this.detaching > 0) throw new Error("Controller detached during recovery verification.");
    options?.beforeUpdate?.();
    // A tolerated, unverified checkpoint is inspected for salvage but never
    // published as a durable continuation bundle. An in-place admission
    // publishes the identity-verified current bundle; the operation layer
    // still refuses any later default Continue without a verified checkpoint.
    if (verifiedCheckpoint || options?.tolerateUnverifiedCheckpoint !== true) {
      task.bundle = { ...inspection.bundle };
    }
    // ForceMerge uses the cached result to attribute review. Never carry a
    // previous turn's pass over to a newer, still-unreviewed checkpoint.
    if (savedResult === "outdated") delete task.result;
    // A reviewed continuation can finish before the group saves the removal
    // of the preceding manual base. Its landed operation supersedes that base.
    if (inspection.record.state === "landed") delete task.manualLandingBase;
    if (accepted && (!task.result || task.result.taskResults[0]?.acceptedCommitSha !== accepted.acceptedCommitSha)) {
      task.result = {
        waveId: inspection.bundle.waveId, waveRoot: ownedRoot, sourceRoot: inspection.manifest.sourceRoot,
        phase: "working", taskResults: [accepted],
      };
      task.summary ??= accepted.summary;
    }
    task.updatedAt = new Date().toISOString();
  }

  /** Research owns a capture and an operation, but deliberately no execute-wave
   * manifest. Validate that retained operation/session rather than adopting it
   * through inspectOperation's integration/landing protocol.
   */
  private async recoverResearchTaskAssociation(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    explicit?: ReattachmentBundle,
    /** #682: caller admission check, run immediately before the first task update. */
    beforeUpdate?: () => void,
    verifyContinuationAdmission = false,
  ): Promise<void> {
    const prior = task.researchResult;
    const owned = task.bundle ?? prior?.bundle;
    const bundle = explicit ?? owned;
    if (!task.waveRoot || !prior || !owned || !bundle) {
      throw new Error("Research continuation requires its owned operation and prior durable result.");
    }
    const epoch = this.detachEpoch;
    if (bundle.version !== 1 || bundle.taskId !== task.taskId || prior.taskId !== task.taskId
      || bundle.operationId !== owned.operationId || bundle.waveId !== owned.waveId
      || !Number.isSafeInteger(bundle.expectedRevision) || bundle.expectedRevision < 0) {
      throw new Error("Research bundle does not match the task's durable operation ownership.");
    }
    const waveRoot = await realpath(task.waveRoot);
    if (await realpath(bundle.waveRoot) !== waveRoot || await realpath(owned.waveRoot) !== waveRoot) {
      throw new Error("Research bundle does not match the task's durable wave ownership.");
    }
    const capture = await readWaveCaptureRecord(waveRoot);
    const artifactDir = await realpath(join(waveRoot, "artifacts", task.taskId));
    const record = await readOperationRecord(join(artifactDir, "operation.json"));
    const worktree = researchWorktree(capture, task.taskId);
    if (record.operationId !== bundle.operationId || record.taskId !== task.taskId
      || record.waveId !== bundle.waveId || capture.waveId !== bundle.waveId
      || await realpath(record.artifactDir) !== artifactDir
      || await realpath(record.worktreeRoot) !== await realpath(worktree.worktreeRoot)
      || await realpath(record.effectiveCwd) !== await realpath(worktree.effectiveCwd)
      // #25: parent-session identity (creation-time session directory), kept
      // independent of the selected target checked in the next clause.
      || await realpath(this.sessionCwdOf(group)) !== await realpath(this.input.cwd())
      || await realpath(capture.discovery.requestedCwd) !== await realpath(group.cwd)) {
      throw new Error("Research bundle source/task ownership does not match this execution.");
    }
    if (bundle.expectedRevision > record.revision) throw new Error("Research bundle revision is newer than its owned operation.");
    if (operationOwnershipStatus(record).processAlive || record.state === "failed_critical") {
      throw new Error("Research operation still has a live writer or requires critical recovery.");
    }
    await verifyRecoveryCheckpoint(waveRoot, record, capture);
    // #781: a dispatchable continuation is checked against exactly what the
    // runner will consult. A pinned checkpoint proves committed contents, not
    // the retained private worktree, so the runner's own Git ownership /
    // detached-HEAD check and its unchanged-worktree guard run here first; with
    // no prior candidate the runner also resumes from the checkpoint pair — the
    // operation record's and the prior durable result's. Every refusal lands
    // here, before the pending instruction is cleared and the command marked
    // delivered, and the runner keeps its own identical policies.
    if (verifyContinuationAdmission || task.state === "queued" || task.state === "stopped_for_application_exit") {
      await assertWorktreeBelongsToRepo(worktree.worktreeRoot, capture);
      await requireUnchangedResearchWorkspace(worktree.worktreeRoot);
      if (!prior.candidate) {
        requireResearchContinuationCheckpoint(record.checkpoint, prior.checkpoint);
      }
    }
    if (this.detachEpoch !== epoch || this.detaching > 0 || this.shuttingDown) {
      throw new Error("Controller detached or shut down during research recovery verification.");
    }
    beforeUpdate?.();
    // Worker owner-release bookkeeping may advance the returned bundle's
    // revision. Refresh only after validating its exact owned identity.
    task.bundle = createReattachmentBundle(record, waveRoot);
    task.updatedAt = new Date().toISOString();
  }

  private async resolveOrAdoptTask(
    executionId?: string,
    taskId?: string,
    bundle?: ReattachmentBundle,
    options?: {
      // #781: defer adoption publication until restore finishes reconciliation.
      publishAdoption?: () => Promise<void>;
      // #1337: restore adopts without a caller, so the owner needs a notice.
      restoring?: boolean;
      // A known task's explicit bundle must not trigger a partial recovery/save
      // before Continue re-verifies the recovery material it will dispatch.
      deferUnverifiedRestoreRecovery?: boolean;
    },
  ): Promise<{ group: BackgroundExecutionGroup; task: BackgroundTaskRecord; archiveOnly?: boolean }> {
    this.recoveryAdmissions += 1;
    this.censusRevision += 1;
    this.signalHostAdmissionOpened();
    try {
      return await this.resolveOrAdoptTaskAdmitted(executionId, taskId, bundle,
        options?.publishAdoption ?? (() => this.publishAssociations()), options?.deferUnverifiedRestoreRecovery, options?.restoring);
    } finally {
      this.recoveryAdmissions -= 1;
      this.censusRevision += 1;
      this.signalActivityReadiness();
    }
  }

  private async resolveOrAdoptTaskAdmitted(
    executionId: string | undefined,
    taskId: string | undefined,
    bundle: ReattachmentBundle | undefined,
    publishAdoption: () => Promise<void>,
    deferUnverifiedRestoreRecovery = false,
    restoring = false,
  ): Promise<{ group: BackgroundExecutionGroup; task: BackgroundTaskRecord; archiveOnly?: boolean }> {
    if (bundle) {
      // Stable task handles select the existing record, not missing bundle metadata.
      // Verification happens before association; a failed check must never fall
      // through to legacy adoption and create a replacement task.
      const known = [...this.groups.values()].flatMap((group) => group.tasks
        .filter((task) => task.taskId === (taskId ?? bundle.taskId))
        .map((task) => ({ group, task })));
      if (known.length) {
        const matches = known.filter(({ group }) => !executionId || executionId === group.executionId);
        if (matches.length !== 1) throw new Error("Recovery bundle task/execution ownership mismatch or ambiguous target.");
        const target = matches[0]!;
        if (this.dispatch.isRunning(target.task.taskId) || isActiveTaskState(target.task.state)
          || this.recovery.isMerging(target.task.taskId)) throw new Error("Recovery task still has a live or queued writer.");
        if (deferUnverifiedRestoreRecovery && target.task.restoreRecoveryUnverified === true) return target;
        await this.recoverTaskAssociation(target.group, target.task, bundle, { checkEvidence: !restoring });
        await this.save(target.group);
        return target;
      }
    }
    try {
      return this.resolveTask(executionId, taskId, bundle);
    } catch (error) {
      if (taskId) {
        // Finding 15: exact historical recovery for a stable task handle whose
        // settled record was evicted from the inline window. The compacted
        // archive is loaded lazily, integrity-checked and execution-bound.
        // The record is NOT re-admitted here: continueTask owns re-admission
        // after bundle and duplicate validation, so a bundle-less, failing, or
        // duplicate continuation never mutates bounded inline state or
        // aggregates.
        const group = this.resolveGroup(executionId);
        const archived = await this.journal.loadArchived(group, taskId);
        if (!archived) throw error;
        const existing = group.tasks.find((candidate) => candidate.taskId === taskId);
        if (bundle) await this.recoverTaskAssociation(group, existing ?? archived, bundle, { checkEvidence: !restoring });
        if (existing) return { group, task: existing };
        return { group, task: archived, archiveOnly: true };
      }
      if (!bundle) throw error;
      const adoptionEpoch = this.detachEpoch;
      if (this.shuttingDown || this.detaching > 0) {
        throw new Error("Application shutdown or controller detach is in progress.");
      }
      const inspection = await inspectOperationForGit(bundle);
      const route = restoring ? await restoreRecoveryRoute(bundle) : undefined;
      if (this.shuttingDown || this.detaching > 0 || this.detachEpoch !== adoptionEpoch) {
        throw new Error("Application shutdown or controller detach began while the execution bundle was being adopted.");
      }
      if (inspection.record.state === "landed" && await this.settledArchiveOwner(inspection.bundle.taskId)) {
        // Finding 15 (narrowed in review pass 2): settled work owned by one of
        // this controller's executions must never resurrect as recoverable
        // work when stale association bundles outlive a compaction. Deliberate
        // legacy-bundle continuation of a landed operation whose owning
        // execution is genuinely gone remains supported by the operation layer.
        throw new Error(`Recovery bundle ${bundle.operationId} already landed; re-adoption would duplicate completed work.`);
      }
      const definition = inspection.manifest.task?.task;
      if (!definition) throw new Error("Recovery bundle has no durable task definition and cannot be adopted automatically.");
      if (!restoring && definition.backgroundKind !== "research") {
        await verifyContinuationEvidence(inspection.record, await readOperationTask(inspection.record.artifactDir));
      }
      let group: BackgroundExecutionGroup;
      if (executionId) {
        group = this.resolveGroup(executionId);
        // #25: parent-session identity is checked against the group's creation-
        // time session directory, independently of its selected target.
        if (resolve(this.sessionCwdOf(group)) !== resolve(this.input.cwd())) {
          throw new Error("Execution group belongs to a different workspace.");
        }
        // #25: the bundle must have been captured from this group's persisted
        // target — the same target-identity clause recoverTaskAssociation
        // enforces — so a foreign-target group never adopts a parent-source
        // bundle (or vice versa) before its task is admitted.
        const capture = await readWaveCaptureRecord(inspection.bundle.waveRoot);
        if (await realpath(capture.discovery.requestedCwd) !== await realpath(group.cwd)) {
          throw new Error(
            `Recovery bundle was captured from ${capture.discovery.requestedCwd}, not execution ${group.executionId}'s workspace ${group.cwd}.`,
          );
        }
        // Adoption into an existing execution adds to its unsettled
        // population: the shared admission cap applies here too.
        this.assertUnsettledAdmissionCapacity(group, 1);
      } else {
        // #25: fresh adoption (no surviving group) keeps the fail-closed legacy
        // gate — the bundle's source must be the current session's workspace.
        if (resolve(inspection.manifest.sourceRoot) !== resolve(this.input.cwd())) {
          throw new Error(`Recovery bundle belongs to ${inspection.manifest.sourceRoot}, not ${resolve(this.input.cwd())}.`);
        }
        const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-execution-")));
        if (this.shuttingDown || this.detaching > 0 || this.detachEpoch !== adoptionEpoch) {
          await rm(root, { recursive: true, force: true });
          throw new Error("Application shutdown or controller detach began while the execution bundle was being adopted.");
        }
        const now = new Date().toISOString();
        group = {
          version: GROUP_VERSION,
          revision: 0,
          integritySha256: "",
          executionId: `exec-${randomUUID()}`,
          kind: definition.backgroundKind === "research" ? "research" : "execute",
          root,
          cwd: resolve(this.input.cwd()),
          sessionCwd: resolve(this.input.cwd()),
          createdAt: now,
          updatedAt: now,
          peakConcurrency: 0,
          tasks: [],
          totalTaskCount: 0,
          settledArchivedCount: 0,
        };
        this.groups.set(group.executionId, group);
        bindApplicationSession(group, this.input.applicationSession);
      }
      const task = newTask(definition);
      task.taskId = inspection.bundle.taskId;
      task.bundle = { ...inspection.bundle };
      task.waveRoot = inspection.bundle.waveRoot;
      transitionTask(group, task, "paused_recoverable", "recovery");
      task.summary = `Adopted durable operation ${inspection.bundle.operationId} for triage-style continuation.`;
      this.addActivity(task, "recovery", task.summary);
      if (restoring) task.restorePauseNotice = restorePauseNotice(group, task, { kind: "adopted", ...(group.kind === "execute" ? { route } : {}) });
      group.tasks.push(task);
      // Adoption into an existing execution adds to its unsettled population,
      // so the shared admission cap applies here; only adoption into a fresh
      // execution bypasses the check (it starts from an empty population).
      group.totalTaskCount = (group.totalTaskCount ?? group.tasks.length - 1) + 1;
      await this.save(group);
      await publishAdoption();
      return { group, task };
    }
  }

  async steer(input: {
    executionId?: string;
    taskId?: string;
    instructions: string;
    instructionId: string;
    actor: "model" | "user";
    /** Turn-interrupt steering (issue #63): interrupt the active turn before delivery. */
    interrupt?: boolean;
  }, options?: { actionNoticeGate?: Promise<void>; effectGuard?: ControllerEffectGuard }): Promise<BackgroundInspection> {
    requireEffectGuard(options?.effectGuard, EFFECT_GUARD_STEER_REVOKED);
    const { group, task } = this.resolveTask(input.executionId, input.taskId);
    const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
    if (duplicate) return this.steerResult(group, task, duplicate);
    // Human command notices must precede even an immediate transport-driven
    // outcome. Install before persistence or live steering can yield control.
    if (options?.actionNoticeGate) this.wakes.setLaunchNoticeGate(group.executionId, options.actionNoticeGate);
    const command = this.recordSteer(task, input);
    await this.saveSteerPrerequisite(group, command, "queued");
    await this.deliverRecordedSteer(group, task, command);
    return this.steerResult(group, task, command);
  }

  /**
   * #1371: one authoritative instruction for several tasks of one execution
   * group. Targets are fixed at admission: `taskIds`, or every task the group
   * holds at that moment. An unknown id refuses the call before anything is
   * recorded. Each target that can take steering then gets its own ordinary
   * steer command and settles independently, exactly as a single steer would;
   * the others are reported as skipped, with no command recorded. One target's
   * failure never withdraws or hides another's delivery, and neither does one
   * whose transport does not answer: after a bounded wait its steer is reported
   * as it stands, and it still settles on its own.
   */
  async steerMany(input: {
    executionId: string;
    taskIds: readonly string[] | "all";
    instructions: string;
    instructionId: string;
    actor: "model" | "user";
    interrupt?: boolean;
  }, options?: {
    /**
     * #682: optional trusted per-call lifecycle guard. Checked on entry, and
     * again after the archive lookup that identifies finished tasks no longer
     * held in memory; from there every command is recorded synchronously.
     */
    effectGuard?: ControllerEffectGuard;
    /** Tests shorten the wait; see {@linkcode MULTI_STEER_ACKNOWLEDGEMENT_WAIT_MS}. */
    acknowledgementWaitMs?: number;
  }): Promise<BackgroundMultiSteerResult> {
    requireEffectGuard(options?.effectGuard, EFFECT_GUARD_STEER_REVOKED);
    const group = this.resolveGroup(input.executionId);
    const epoch = this.detachEpoch;
    const held = (taskId: string) => group.tasks.find((task) => task.taskId === taskId);
    const archived = new Map<string, BackgroundTaskRecord>();
    const requested = input.taskIds === "all" ? undefined : [...new Set(input.taskIds)];
    // Repeated because a save can move another finished target to the archive
    // during the lookup; each pass finds or refuses every id it looks up.
    for (;;) {
      const missing = requested?.filter((taskId) => !held(taskId) && !archived.has(taskId)) ?? [];
      if (missing.length === 0) break;
      const unknown: string[] = [];
      for (const taskId of missing) {
        const record = await this.journal.loadArchived(group, taskId);
        if (record) archived.set(taskId, record);
        else unknown.push(taskId);
      }
      if (unknown.length > 0) {
        throw new Error(`Unknown task(s) in execution ${group.executionId}: ${unknown.join(", ")}. No task was steered.`);
      }
      requireEffectGuard(options?.effectGuard, EFFECT_GUARD_STEER_REVOKED);
      if (!this.ownerEpochCurrent(epoch) || this.groups.get(group.executionId) !== group) {
        throw new Error("The owning session changed while the targets were being resolved; no task was steered.");
      }
    }
    // The held record wins: a continuation may have brought an archived task back.
    const targets = (requested ?? group.tasks.map((task) => task.taskId)).map((taskId) => {
      const live = held(taskId);
      const task = live ?? archived.get(taskId)!;
      const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
      if (duplicate && duplicate.action !== "steer") {
        throw new Error(`instructionId ${input.instructionId} already names a ${duplicate.action} command of task ${taskId}; use a new one. No task was steered.`);
      }
      return { task, duplicate, steerable: live !== undefined && this.canAcceptSteering(live) };
    });
    // Recorded together, before the first save can yield control, and
    // published with that one save.
    const attempts = targets.map(({ task, duplicate, steerable }) => ({
      task,
      command: duplicate ?? (steerable ? this.recordSteer(task, input) : undefined),
      fresh: duplicate === undefined && steerable,
      skipped: duplicate === undefined && !steerable ? steerSkipReason(task) : undefined,
      finished: isArchivableTaskState(task.state),
      error: undefined as string | undefined,
    }));
    const fresh = attempts.filter((attempt) => attempt.fresh);
    if (fresh.length > 0) {
      let saveFailure: { error: unknown } | undefined;
      try {
        await this.save(group);
      } catch (error) {
        saveFailure = { error };
      }
      const settled = Promise.all(fresh.map(async (attempt) => {
        const command = attempt.command!;
        try {
          if (saveFailure) this.failUnsavedSteer(command, "queued", saveFailure.error);
          else await this.deliverRecordedSteer(group, attempt.task, command);
        } catch (error) {
          attempt.error = messageOf(error);
        }
      }));
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((resolveWait) => {
        timer = setTimeout(resolveWait, options?.acknowledgementWaitMs ?? MULTI_STEER_ACKNOWLEDGEMENT_WAIT_MS);
      });
      try {
        await Promise.race([settled, waited]);
      } finally {
        clearTimeout(timer);
      }
    }
    const outcomes = attempts.map(({ task, command, skipped, error }): BackgroundSteerOutcome => {
      const detail = skipped ?? command?.error ?? error
        ?? (command?.status === "delivered" ? "sent, but no acknowledgement is recorded yet; inspect the task for the outcome" : undefined);
      const durabilityWarning = command && this.steerWarnings.get(command);
      return {
        taskId: task.taskId,
        title: task.definition.title,
        state: task.state,
        status: command?.status ?? "skipped",
        ...(detail ? { detail } : {}),
        ...(durabilityWarning ? { durabilityWarning } : {}),
      };
    });
    return {
      executionId: group.executionId,
      kind: group.kind,
      scope: requested ? "selected" : "all",
      instructionId: input.instructionId,
      interrupt: input.interrupt === true,
      complete: attempts.every(({ command, skipped, finished }) => command?.status !== "failed"
        && (skipped === undefined || (!requested && finished))),
      outcomes,
      archivedCount: requested ? 0 : group.settledArchivedCount ?? 0,
    };
  }

  /** Whether a steer recorded now has an executor startup or live turn to reach. */
  private canAcceptSteering(task: BackgroundTaskRecord): boolean {
    const runtime = this.dispatch.run(task.taskId);
    return task.state === "queued"
      || (runtime !== undefined && (runtime.control !== undefined || ["capturing", "running", "reviewing"].includes(task.state)));
  }

  private recordSteer(
    task: BackgroundTaskRecord,
    input: { instructions: string; instructionId: string; actor: "model" | "user"; interrupt?: boolean },
  ): BackgroundCommandRecord {
    const command: BackgroundCommandRecord = {
      instructionId: input.instructionId,
      action: "steer",
      actor: input.actor,
      ...(input.interrupt === true ? { interrupt: true } : {}),
      text: input.instructions,
      status: "queued",
      createdAt: new Date().toISOString(),
    };
    task.commands.push(command);
    this.addActivity(task, "steer", `Steering queued (${input.instructionId}).`);
    return command;
  }

  /** Delivers one saved steer command, or leaves it queued for the next handoff. */
  private async deliverRecordedSteer(
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord, command: BackgroundCommandRecord,
  ): Promise<void> {
    const runtime = this.dispatch.run(task.taskId);
    const control = runtime?.control;
    if (!runtime || !control) {
      if (this.canAcceptSteering(task)) return;
      command.status = "failed";
      command.error = `Task ${task.taskId} is ${task.state}; it has no executor startup or live turn that can accept steering.`;
      await this.save(group);
      throw new Error(command.error);
    }
    await this.flushQueuedSteering(group, task, runtime, control, command);
    if (command.status === "failed") throw new Error(command.error ?? "Steering was not acknowledged.");
  }

  private steerResult(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, command: BackgroundCommandRecord): BackgroundInspection {
    const inspection = this.inspect(group.executionId, task.taskId);
    const durabilityWarning = this.steerWarnings.get(command);
    return durabilityWarning ? { ...inspection, durabilityWarning } : inspection;
  }

  async interrupt(input: {
    executionId?: string;
    taskId?: string;
    mode: "interrupt_as_failure" | "interrupt_with_merge";
    instructionId: string;
    actor: "model" | "user";
  }, options?: {
    /**
     * #682: optional trusted per-call lifecycle guard (see
     * {@linkcode ControllerEffectGuard}). Checked on entry only for the
     * interrupt itself: everything from there to its command commit (and the
     * abort it delivers) is synchronous, so an admitted interrupt settles and
     * is saved even if the caller is revoked afterwards. A guarded interrupt
     * is refused during an owner transition, and its admitted settlement
     * (through the final save) is drained by detach and shutdown as an owner
     * commit. interrupt_with_merge re-proves the owner and the guard before
     * recording its merge-attempt entry, and again after that save in the
     * same synchronous turn as the owner-epoch check that precedes the
     * separate merge, and passes the guard to that ForceMerge, which applies
     * its own pre-effect checks. Omitted (Pi, /subtask-interrupt) keeps
     * Interrupt exactly as before.
     */
    effectGuard?: ControllerEffectGuard;
  }): Promise<BackgroundInspection> {
    const effectGuard = options?.effectGuard;
    requireEffectGuard(effectGuard, EFFECT_GUARD_INTERRUPT_REVOKED);
    // Owner epoch this interrupt was admitted under; interrupt_with_merge's
    // follow-up merge is refused if the owner changed in between.
    const interruptEpoch = this.detachEpoch;
    const { group, task } = this.resolveTask(input.executionId, input.taskId);
    if (isInPlaceKind(group.kind) && input.mode === "interrupt_with_merge") {
      throw new Error("In-place tasks cannot use interrupt_with_merge: writes were performed directly in the workspace, so there is no captured checkpoint to merge and no rollback of what already ran. Use interrupt_as_failure.");
    }
    if (group.kind === "research" && input.mode === "interrupt_with_merge") {
      throw new Error("Research tasks cannot use interrupt_with_merge because research workspaces are never eligible to land. Use interrupt_as_failure.");
    }
    const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
    if (duplicate) return this.inspect(group.executionId, task.taskId);
    // #682: a guarded interrupt is admitted only while its owner is attached,
    // and its settlement (command record, delivered abort, writer
    // verification, and final save) is registered as an owner commit in this
    // same synchronous turn: detach and shutdown either refuse it here or
    // drain it under this owner, so its durable outcome is never stranded
    // behind a cleared attachment. The separate merge below is not part of it.
    // No guard (Pi, /subtask-interrupt): untracked, exactly as before.
    if (effectGuard !== undefined && !this.ownerEpochCurrent(interruptEpoch)) throw new Error(OWNER_TRANSITION_INTERRUPT_REFUSAL);
    const settlement = this.settleInterrupt(input, group, task);
    const settled = await (effectGuard === undefined ? settlement : this.trackOwnerCommit(settlement));
    if (settled.kind === "settled") return settled.inspection;
    // interrupt_with_merge, writer quiesced and acknowledged. #682: a guarded
    // caller re-proves its owner and itself before anything about the merge
    // is recorded, so a stale call leaves no merge-attempt entry behind.
    if (effectGuard !== undefined) {
      if (!this.ownerEpochCurrent(interruptEpoch)) throw new Error(OWNER_TRANSITION_FORCE_MERGE_REFUSAL);
      requireEffectGuard(effectGuard, EFFECT_GUARD_INTERRUPT_MERGE_REVOKED);
    }
    this.addActivity(task, "interrupt", "Interrupt-with-merge is attempting a mechanical checkpoint landing; workspace contents still require manual inspection afterward regardless of landing status.");
    try {
      await this.save(group);
    } catch (error) {
      return this.interruptWarning(group, task, input.mode, error);
    }
    // #682: the merge must belong to the owner this interrupt was admitted
    // under. Checked in the same synchronous turn in which forceMerge
    // resolves the task, so an owner transition during the awaits above can
    // never redirect it to the next owner's same-id task.
    if (!this.ownerEpochCurrent(interruptEpoch)) throw new Error(OWNER_TRANSITION_FORCE_MERGE_REFUSAL);
    // #682: the separate merge is a new effect; a guarded caller re-proves
    // itself here, in that same synchronous turn. The settled interrupt
    // above is kept either way.
    requireEffectGuard(effectGuard, EFFECT_GUARD_INTERRUPT_MERGE_REVOKED);
    return this.forceMerge({
      executionId: group.executionId,
      taskId: task.taskId,
      mergeAnyhow: true,
      instructionId: `${input.instructionId}-force-merge`,
      actor: input.actor,
    }, effectGuard ? { effectGuard } : undefined);
  }

  /**
   * The admitted part of one interrupt: records its command synchronously
   * (before the first await), delivers the abort, and settles the durable
   * outcome. Resolves `settled` with the final inspection, or `merge` once an
   * interrupt_with_merge writer quiesced and was acknowledged and saved; the
   * merge itself is the caller's separate step.
   */
  private async settleInterrupt(
    input: Parameters<BackgroundExecutionController["interrupt"]>[0],
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
  ): Promise<{ kind: "settled"; inspection: BackgroundInspection } | { kind: "merge" }> {
    // A force-merge waiting for source workspace access has no runtime, but it
    // must still be quiesceable: cancel it instead of blocking or failing.
    // The cancellation and this command share one synchronous turn.
    const merge = this.dispatch.isRunning(task.taskId) ? undefined : this.recovery.cancelWaiting(task.taskId, new Error(
      `Force-merge cancelled by a ${input.actor} interrupt while it waited for source workspace access; no checkpoint landed and the main workspace is unchanged.`,
    ));
    if (merge) {
      const command: BackgroundCommandRecord = {
        instructionId: input.instructionId,
        action: "interrupt",
        actor: input.actor,
        mode: input.mode,
        status: "delivered",
        createdAt: new Date().toISOString(),
        deliveredAt: new Date().toISOString(),
      };
      task.commands.push(command);
      if (await merge === "crossed") {
        command.status = "failed";
        command.error = `The force-merge for task ${task.taskId} entered the source workspace before the interrupt could cancel it; inspect its durable outcome.`;
      } else {
        command.status = "acknowledged";
        command.acknowledgedAt = new Date().toISOString();
        this.addActivity(task, "interrupt", "Cancelled a force-merge that was waiting for source workspace access; no checkpoint landed and the main workspace is unchanged.");
      }
      return this.persistStoppedTask(group, task, command);
    }
    const runtime = this.dispatch.run(task.taskId);
    if (!runtime && task.state !== "queued") throw new Error(`Task ${task.taskId} has no live or queued writer to interrupt.`);
    const command: BackgroundCommandRecord = {
      instructionId: input.instructionId,
      action: "interrupt",
      actor: input.actor,
      mode: input.mode,
      status: runtime ? "delivered" : "acknowledged",
      createdAt: new Date().toISOString(),
      deliveredAt: runtime ? new Date().toISOString() : undefined,
      acknowledgedAt: runtime ? undefined : new Date().toISOString(),
    };
    task.commands.push(command);
    if (!runtime) {
      for (const pending of task.commands) {
        if (pending.action !== "steer" || pending.status !== "queued") continue;
        pending.status = "failed";
        pending.error = "Task was interrupted before executor startup.";
      }
      this.failUndeliveredContinuation(task, "Task was interrupted before the queued continuation was dispatched to an executor.");
      transitionTask(group, task, "interrupted", "interrupted");
      task.summary = input.mode === "interrupt_with_merge"
        ? "Interrupted before executor startup; there was no task checkpoint to merge."
        : "Interrupted before executor startup; the source workspace is unchanged.";
      this.addActivity(task, "interrupt", task.summary);
      return this.persistStoppedTask(group, task, command);
    }
    task.interruptionMode = input.mode;
    // A registered runtime does not imply the continuation was dispatched: a
    // restored/queued continuation may still be queued behind startup. Fail it
    // now so an interrupt during preprocessing cannot dispatch afterwards.
    this.failUndeliveredContinuation(task, "Task was interrupted before the queued continuation was dispatched to an executor.");
    // #1415: the command is already in memory. If this prerequisite save
    // rejects, still deliver the abort and settle the worker; the error is
    // rethrown after that cleanup and final save attempt.
    const persistenceErrors: unknown[] = [];
    const persistenceError = (): unknown => persistenceErrors.length === 1
      ? persistenceErrors[0]
      : new AggregateError(persistenceErrors, persistenceErrors.map(messageOf).join("; "));
    try {
      await this.save(group);
    } catch (error) {
      persistenceErrors.push(error);
    }
    let transportMessage = "No verified adapter interrupt was available; terminated the owned executor process group.";
    const transport = runtime.stop(new Error(input.mode));
    if (transport) {
      try {
        const acknowledgement = await transport;
        transportMessage = acknowledgement.message;
        this.addActivity(task, "interrupt", `Executor interrupt ${acknowledgement.status}: ${acknowledgement.message}`);
      } catch (error) {
        transportMessage = `Executor interrupt transport failed: ${messageOf(error)}; terminated the owned process group.`;
        this.addActivity(task, "interrupt", transportMessage);
      }
    }
    await runtime.settled;
    // #310: runtime settlement is not proof of quiescence. When the executor
    // could not verify its owned process shutdown, the operation keeps its
    // owner lease; never acknowledge quiescence or merge over a possibly
    // live writer.
    // #815: capture can leave an owned Git child unconfirmed before any executor
    // operation record exists, so the runtime's recorded diagnostic is consulted
    // first and routes through this same failed-interrupt path: the command stays
    // unacknowledged and an interrupt_with_merge never proceeds to the merge.
    const captureCloseUnconfirmed = runtime.unconfirmedClose;
    const unverifiedWriter = captureCloseUnconfirmed ?? await this.unverifiedWriterAfterInterrupt(group, task, runtime);
    if (unverifiedWriter) {
      command.status = "failed";
      command.acknowledgedAt = undefined;
      command.error = `Writer quiescence was not verified: ${unverifiedWriter}`;
      task.error = command.error;
      task.summary = command.error;
      this.addActivity(task, "interrupt", captureCloseUnconfirmed
        ? command.error
        : `${command.error} ${transportMessage}`);
      task.interruptionMode = undefined;
      try {
        await this.save(group);
      } catch (error) {
        persistenceErrors.push(error);
        throw new Error(`Abort requested, stop unconfirmed. ${command.error} Durability warning: ${messageOf(persistenceError())}`, { cause: error });
      }
      if (persistenceErrors.length > 0) throw persistenceError();
      return { kind: "settled", inspection: this.inspect(group.executionId, task.taskId) };
    }
    command.status = "acknowledged";
    command.acknowledgedAt = new Date().toISOString();
    command.error = undefined;
    this.addActivity(task, "interrupt", `Writer quiesced. ${transportMessage}`);
    task.interruptionMode = undefined;
    try {
      await this.save(group);
    } catch (error) {
      persistenceErrors.push(error);
      // Preserve the existing final-save warning when it is the only
      // failure; if the prerequisite save also failed, retain that rejection.
      if (persistenceErrors.length > 1) throw persistenceError();
      return { kind: "settled", inspection: this.interruptWarning(group, task, input.mode, persistenceError()) };
    }
    if (persistenceErrors.length > 0) throw persistenceError();
    if (input.mode === "interrupt_with_merge") return { kind: "merge" };
    return { kind: "settled", inspection: this.inspect(group.executionId, task.taskId) };
  }

  private interruptWarning(
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord,
    mode: BackgroundCommandRecord["mode"], error: unknown,
  ): BackgroundInspection {
    const effect = mode === "interrupt_with_merge" ? "Interrupt acknowledged; merge not attempted" : "Interrupt acknowledged";
    return { ...this.inspect(group.executionId, task.taskId), durabilityWarning: durabilityFailure(effect, error) };
  }

  private async persistStoppedTask(
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord, command: BackgroundCommandRecord,
  ): Promise<{ kind: "settled"; inspection: BackgroundInspection }> {
    try {
      await this.save(group);
      await this.publishAssociations();
    } catch (error) {
      if (command.status !== "acknowledged") throw error;
      return { kind: "settled", inspection: this.interruptWarning(group, task, command.mode, error) };
    }
    this.updateIndicator();
    return { kind: "settled", inspection: this.inspect(group.executionId, task.taskId) };
  }

  /**
   * #310: after an interrupted runtime settles, report a writer whose owned
   * shutdown is unverified. The durable operation owner lease is the
   * authority: executor loops retain it when a started child never reported
   * a verified exit. A missing record means no executor operation started.
   * #1202: this run's incidents also name a checkpoint's Git child that never
   * confirmed its exit. An earlier run's incident does not affect this one.
   */
  private async unverifiedWriterAfterInterrupt(
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord, runtime: WorkerRun | undefined = this.dispatch.run(task.taskId),
  ): Promise<string | undefined> {
    if (runtime?.unconfirmedClose) return runtime.unconfirmedClose;
    const artifactDir = this.durableArtifactDirOf(group, task);
    if (!artifactDir) return undefined;
    let record: OperationRecord;
    try {
      record = await readOperationRecord(operationRecordPath(artifactDir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return `the operation record could not be read: ${messageOf(error)}`;
    }
    const startedAt = runtime?.startedAt ?? "";
    const stuckGit = record.incidents.find((incident) =>
      incident.cleanupUnconfirmed && !incident.resolvedAt && incident.occurredAt >= startedAt);
    if (stuckGit) return stuckGit.cleanupUnconfirmed;
    const ownership = operationOwnershipStatus(record);
    if (!ownership.processAlive) return undefined;
    const shutdown = [...record.incidents].reverse().find((incident) => incident.stage === "executor_shutdown" && !incident.resolvedAt);
    return shutdown?.message ?? ownership.message;
  }

  /**
   * True while an owner transition is in flight: a detach, or the current
   * restore that has not yet finished attaching its groups and installing
   * its persisted gates. Superseded restores are counted only for the
   * activity census (activityRestores) and never fence recovery admission.
   */
  private ownerTransitionInFlight(): boolean {
    return this.detaching > 0 || this.activeOwnerRestore !== undefined;
  }

  /** True while `epoch` is still the attached owner's epoch and no owner transition is in flight. */
  private ownerEpochCurrent(epoch: number): boolean {
    return !this.ownerTransitionInFlight() && this.detachEpoch === epoch;
  }

  /**
   * Register an owner-bound operation that has crossed an irreversible
   * boundary. Callers register in the same synchronous turn as their owner
   * epoch check, so detach() — which advances the epoch synchronously before
   * draining — either refuses the operation or drains it, never neither.
   */
  private trackOwnerCommit<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(() => undefined, () => undefined);
    this.ownerCommits.add(settled);
    void settled.then(() => this.ownerCommits.delete(settled));
    return operation;
  }

  /** Settle every owner commit under its original owner (commits started while draining included). */
  private async drainOwnerCommits(): Promise<void> {
    while (this.ownerCommits.size > 0) await Promise.allSettled([...this.ownerCommits]);
  }

  async forceMerge(input: BackgroundForceMergeInput, options?: {
    /**
     * #682: optional trusted per-call lifecycle guard (see
     * {@linkcode ControllerEffectGuard}). Checked on entry, immediately before
     * the association backfill's first task update, immediately before the
     * request's command is recorded, before each source preparation starts
     * (a tracked owner commit that can pin a candidate ref), before the
     * source lease is requested, and when the lease is granted, in the same
     * synchronous turn that crosses into the source workspace. A caller
     * revoked once its command is recorded leaves that command failed
     * durably and nothing lands; already-started preparation is not rolled
     * back. Never checked after the crossing: an entered merge settles as on
     * Pi. Omitted (Pi, /subtask-force-merge) keeps ForceMerge exactly as before.
     */
    effectGuard?: ControllerEffectGuard;
    /**
     * #745: per-call read-only diagnostic handle, populated only after the
     * actual task resolution below. The shared failure handler reads it once the
     * merge rejected, so the conflict prompt and the failure snapshot stay scoped
     * to the exact attachment this request resolved instead of re-resolving the
     * original handles afterwards (a concurrent Add can make those ambiguous).
     */
    failureContext?: { read?: () => ForceMergeFailureContext };
  }): Promise<BackgroundInspection> {
    if (this.shuttingDown) throw new Error("Application shutdown is in progress.");
    const effectGuard = options?.effectGuard;
    requireEffectGuard(effectGuard, EFFECT_GUARD_FORCE_MERGE_REVOKED);
    // Owner epoch this request is admitted under: it may enter the source
    // workspace only while this epoch is still current.
    const epoch = this.detachEpoch;
    const { group, task } = this.resolveTask(input.executionId, input.taskId);
    // #745: publish the exact attachment this merge targets — synchronously, as
    // part of the resolution itself — so a later failure formats from it.
    const failureContext = options?.failureContext;
    if (failureContext) failureContext.read = () => this.forceMergeFailureContext(group, task, epoch);
    if (isInPlaceKind(group.kind)) {
      throw new Error("In-place tasks have no mergeable checkpoint: the worker wrote directly in its selected workspace, so there is nothing to land and no rollback of anything already written. Inspect that workspace directly.");
    }
    if (group.kind === "research") throw new Error("Research tasks have reports, not mergeable checkpoints; force-merge is unavailable.");
    if (this.continuationAdmissions.has(task.taskId)) throw new Error(`Task ${task.taskId} has a continuation admission in progress.`);
    if (this.dispatch.isRunning(task.taskId) || isActiveTaskState(task.state)) {
      throw new Error(`Task ${task.taskId} still has a live or queued writer; interrupt and await acknowledgement before force-merge.`);
    }
    return await this.recovery.forceMerge({ group, task, epoch }, input, effectGuard);
  }

  /** A force-merge was registered, or was removed after it settled: refresh the census and its tokens. */
  private forceMergeChanged(task: BackgroundTaskRecord, at: "admitted" | "settled"): void {
    this.censusRevision += 1;
    if (at === "admitted") {
      // An actual force-merge operation is activity the moment it is registered,
      // even if the task's durable state is already terminal and has not changed.
      this.syncActiveIntent(task);
      return;
    }
    // The owned force-merge operation settled: reconcile this task id's
    // tokens against its currently attached record only. A detached record
    // (owner transition) is never read; with no live record for the id, only
    // the activity intent this request itself acquired at admission is
    // released, and ownership stays as the detach left it.
    const live = this.taskById(task.taskId);
    if (live) this.syncOwnedTask(live);
    else {
      this.censusRevision += 1;
      this.ownedActivity.releaseIntent(task.taskId);
    }
    this.signalActivityReadiness();
  }

  /**
   * #117: `actor` decides whether the per-task completion wakes for landed
   * tasks are delivered (user commands) or folded into this result (model tool
   * calls). Omitted callers predate the model/user split and keep the
   * notifying default.
   */
  markClean(input?: {
    actor?: SubtaskWakeActor;
    /**
     * #682: optional trusted per-call lifecycle guard (see
     * {@linkcode ControllerEffectGuard}). Checked on entry, after any wait
     * behind an earlier clearance, and after validation in the same
     * synchronous turn as the owner-epoch check that precedes the commit;
     * never after the commit starts, which settles as on Pi. Omitted (Pi,
     * /subtask-mark-clean, a zero-argument call) keeps MarkClean exactly as
     * before.
     */
    effectGuard?: ControllerEffectGuard;
  }): Promise<BackgroundMarkCleanResult> {
    return this.recovery.markClean(input);
  }

  /**
   * Builds the mandatory priority instruction for outstanding conflict gates.
   * Without an explicit gate it aggregates every active gate — one block per
   * source root naming its execution/task identity and conflicted paths — so
   * simultaneous conflicts on separate targets keep the recurring warning on
   * every turn and after restore; only a gate-free controller returns
   * undefined. Callers that just activated one gate pass it to wake exactly
   * that task's target, which names its own source root.
   */
  criticalPrompt(gate?: BackgroundConflictGate): string | undefined {
    return conflictGatePrompt(gate ? [gate] : this.conflictGates.list());
  }

  /**
   * #745: read only the exact attachment resolved by this request — the active
   * gates this session owns that block its workspace, plus the stable
   * execution/task handles the failure snapshot is read for. An unknown,
   * unknown-task, or ambiguous request never reaches this point, so its handle
   * stays unread and the caller reports the controller's own refusal with no
   * snapshot at all; an owner transition or a detached record makes the handle
   * report unresolved instead of borrowing another attachment. Read-only:
   * nothing is recorded, saved, or recovered, and no gate, block, or durable
   * record changes.
   */
  private forceMergeFailureContext(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    epoch: number,
  ): ForceMergeFailureContext {
    if (this.detachEpoch !== epoch || this.groups.get(group.executionId) !== group || !group.tasks.includes(task)) {
      return { resolved: false, reason: "the resolved force-merge target is no longer attached" };
    }
    const conflictPrompt = conflictGatePrompt(this.conflictGates.blockingGates(group.cwd));
    return {
      resolved: true,
      executionId: group.executionId,
      taskId: task.taskId,
      ...(conflictPrompt ? { conflictPrompt } : {}),
    };
  }

  async shutdown(): Promise<void> {
    const state = { errors: [] as unknown[] };
    this.shutdownFailureState = state;
    const attempt = async (operation: () => Promise<unknown>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        this.recordShutdownFailure(error);
      }
    };
    try {
      this.wakes.clearReviewWakes("shutdown");
      this.shuttingDown = true;
      this.wakes.clearWatches("shutdown");
      // Quiesce force-merges that are waiting for source workspace access so
      // shutdown cannot hang behind another mutation or conflict gate. Each
      // signal is independent: one refusal must not skip the other workers.
      this.recovery.cancelAll(new Error(
        "Force-merge cancelled: the application is shutting down while the merge waited for source workspace access; no checkpoint landed and the main workspace is unchanged.",
      ), (error) => this.recordShutdownFailure(error));
      for (const group of this.groups.values()) {
        for (const task of group.tasks) {
          if (!isActiveTaskState(task.state)) continue;
          transitionTask(group, task, "stopped_for_application_exit", "shutdown");
          task.summary = this.dispatch.isRunning(task.taskId)
            ? "Stopping executor for application shutdown."
            : "Queued task stopped before dispatch for application shutdown.";
          task.updatedAt = new Date().toISOString();
        }
        // A rejected save is a durability failure, not a reason to skip the
        // remaining groups or the abort/settlement phase below.
        await attempt(() => this.save(group));
      }
      await this.dispatch.stopAll("session_shutdown", (error) => this.recordShutdownFailure(error));
      await this.recovery.settled();
      // #682: a markClean already committing validated clearance settles under
      // this owner before cleanup and final persistence, so a cleared gate is
      // never left installed (and persisted) for a group cleanup then removes.
      // New and post-validation markClean calls are refused while shutting down.
      await attempt(() => this.drainOwnerCommits());
      await attempt(() => this.journal.quiesce());
      await attempt(() => this.cleanupSettledArtifacts((error) => {
        this.recordShutdownFailure(error);
      }));
      // cleanupSettledArtifacts may itself save; quiesce again so shutdown alone
      // guarantees no save-tail entries remain (settled tails prune themselves,
      // but the prune callback can still be queued when cleanup returns).
      await attempt(() => this.journal.quiesce());
      try {
        this.updateIndicator();
      } catch (error) {
        this.recordShutdownFailure(error);
      }
      if (state.errors.length === 1) throw state.errors[0];
      if (state.errors.length > 1) {
        throw new AggregateError(
          state.errors,
          `Application shutdown completed with ${state.errors.length} failures: ${state.errors.map(messageOf).join("; ")}`,
        );
      }
      // Shutdown deliberately does NOT clear source uncertainty: settled runtime
      // promises are not proof that a recoverable operation's owned writer is
      // gone. Outstanding tokens stay owned and any uncertainty remains until an
      // authoritative re-establishment, so this cannot publish a false zero.
    } finally {
      if (this.shutdownFailureState === state) this.shutdownFailureState = undefined;
    }
  }

  async cleanupSettledArtifacts(onSaveError?: (error: unknown) => void): Promise<void> {
    // Opt-in only: with the setting Off, every spawned native Pi session stays
    // in Pi's own store. On, a session is deleted only as part of the existing
    // removal of the artifact root that recorded it, and only after that root
    // passed its existing ownership guard (a refused root deletes nothing).
    const deleteNativeSessions = this.input.config.deleteSpawnedPiSessionsOnCleanup === true;
    const nativeSessionRefusals: string[] = [];
    // #1363: folders a Git child may still be using are left where they are.
    const kept = new Set<string>();
    await killedChildrenClosed();
    // Tasks may share one, and a run that was cut short leaves only its operation record.
    const inUse = new Set<string>();
    for (const task of [...this.groups.values()].flatMap((group) => group.tasks)) {
      if (task.waveRoot && mayHoldLiveGit(task)) inUse.add(task.waveRoot);
    }
    const removeWaveRoot = async (task: BackgroundTaskRecord, waveRoot: string): Promise<void> => {
      const operation = await readOperationRecord(join(waveRoot, "artifacts", task.taskId, "operation.json")).catch(() => undefined);
      if (mayHoldLiveGit(task) || operation?.incidents.some((incident) => incident.cleanupUnconfirmed && !incident.resolvedAt)) inUse.add(waveRoot);
      // A killed child may use any of them until it closes, even if no task recorded it.
      if (inUse.has(waveRoot) || !(await killedChildrenClosed(0))) {
        const owned = await ownedWaveRoot(waveRoot);
        if (owned !== undefined) kept.add(owned);
      }
      else nativeSessionRefusals.push(...(await removeOwnedWaveRoot(waveRoot, deleteNativeSessions)).refused);
    };
    for (const [executionId, group] of [...this.groups]) {
      // #682: a task still referenced by a conflict gate is not settled for
      // cleanup even if its record reads landed (a clearance can save landed
      // and then fail before releasing its gate), and a group any gate still
      // references is never retired: the gate and its recovery stay intact.
      const settled = group.tasks.filter((task) =>
        (task.state === "landed" || task.state === "reported")
        && !this.conflictGates.forTask(group.executionId, task.taskId));
      const allSettledAndUngated = () => settled.length === group.tasks.length && !this.conflictGates.forExecution(group.executionId);
      for (const task of settled) {
        // #126 correction: a landed salvage whose provenance names untransferred
        // ambiguous paths keeps its wave root so the source bytes — not merely
        // path names — survive cleanup and restart. Truly resolved work is
        // cleaned exactly as before.
        const retain = salvageEvidenceRequiresRetention(task);
        if (task.waveRoot && !retain) await removeWaveRoot(task, task.waveRoot);
        if (!retain) task.waveRoot = undefined;
        task.bundle = undefined;
        task.updatedAt = new Date().toISOString();
      }
      // Whole-group retirement is deferred while any settled task (inline or
      // archived) still anchors retained source evidence: removing the
      // execution root would destroy the durable reference to it.
      let archivedRetention = false;
      if (allSettledAndUngated()) {
        // Recover the wave roots recorded in the (evicted) task archives once,
        // shutdown-only, before the root is removed so sequential top-offs do
        // not leave their workspace artifacts behind. Every archive is loaded
        // through the integrity and execution-ownership checks before its
        // waveRoot is trusted — a malformed or tampered archive is skipped,
        // never acted on destructively. Recovery archives themselves are
        // deleted with the group exactly as before; this scan never deletes
        // them early.
        for await (const archived of this.journal.authenticatedArchives(group)) {
          if (salvageEvidenceRequiresRetention(archived)) {
            archivedRetention = true;
            continue;
          }
          if (archived.waveRoot) {
            // An authenticated archive owns a reference just like an inline
            // task. Propagate cleanup refusal before retiring the group.
            await removeWaveRoot(archived, archived.waveRoot);
          }
        }
      }
      if (allSettledAndUngated() && !archivedRetention) {
        nativeSessionRefusals.push(...(await removeOwnedExecutionRoot(group.root, group.tempBase, deleteNativeSessions)).refused);
        // Every task is terminal: release its owned-activity token before the
        // group bookkeeping is dropped so retirement cannot leave a stale
        // positive outstanding.
        this.reconcileOwnedActivity(group);
        // The verified cleanup above is the one event that settles this
        // execution's retained ownership evidence: retire its retained root so a
        // later census can never treat already-cleaned work as lost again. Only
        // this exact group's root is removed; every other retained reference and
        // durable record is untouched.
        if (this.retiredCensus?.roots.delete(resolve(group.root))) {
          this.retiredCensus.revision += 1;
          this.censusRevision += 1;
        }
        this.groups.delete(executionId);
        this.dropActiveTasks(executionId);
        // Issue #222: the launch-notice gate retires with the group; every
        // notification that could be held behind it has already delivered.
        this.wakes.clearLaunchNoticeGate(executionId);
        // Finding 15: retire every archive handle owned by the removed group,
        // including handles for tasks whose records were already evicted to
        // their compacted archives, and its membership-index bookkeeping.
        this.journal.forget(executionId);
      } else if (settled.length > 0) {
        try {
          await this.save(group);
        } catch (error) {
          if (!onSaveError) throw error;
          onSaveError(error);
        }
      }
    }
    if (kept.size > 0) {
      // Best-effort, like the notice below. It names all of them: no record of them is left.
      await Promise.resolve().then(() => this.input.notify?.(
        `review gate: ${kept.size} finished subtask folder(s) were kept because a Git process may still be using them; delete them once none does: ${[...kept].join("; ")}`,
      )).catch(() => undefined);
    }
    // A session this cleanup could not verify stays in Pi's store along with
    // the reason. Never a shutdown failure and never silent: the owning
    // artifact records are about to be removed, so the notice is the only
    // remaining trace that the session was deliberately retained.
    if (nativeSessionRefusals.length > 0) {
      const shown = nativeSessionRefusals.slice(0, MAX_CLEANUP_REFUSALS).join("; ");
      const more = nativeSessionRefusals.length > MAX_CLEANUP_REFUSALS ? ` (+${nativeSessionRefusals.length - MAX_CLEANUP_REFUSALS} more)` : "";
      try {
        await this.input.notify?.(
          `review gate: ${nativeSessionRefusals.length} spawned Pi session(s) were retained, not deleted: ${shown}${more}`,
        );
      } catch {
        // A notice is best-effort; it can never hold up the shutdown
        // persistence and association publishing that still follow below.
      }
    }
    await this.publishAssociations();
    this.signalActivityReadiness();
  }

  async detach(): Promise<void> {
    // #682: a standalone detach that supersedes the current restore settles
    // that handoff in its finalizer (only while it is still the latest
    // detach), releasing the restore's reservations even if the superseded
    // restore itself is still paused in an await.
    const supersededRestore = this.activeOwnerRestore;
    return this.detachOwner(() => {
      if (supersededRestore !== undefined) this.finishOwnerRestore(supersededRestore);
      // #781: an owner-specific hold never outlives its owner. The next owner's
      // restore re-derives them from its own record; nothing is carried over.
      this.conflictGates.clearHeld();
    });
  }

  /**
   * detach() with an optional synchronous hook run in the finalizer — after
   * crossed operations drained and save tails quiesced, immediately before
   * state is cleared — only while this detach is still the latest one.
   */
  private async detachOwner(beforeClear?: () => void): Promise<void> {
    this.censusRevision += 1;
    this.retainRetiredCensus(this.associations(), false, true);
    if (!this.retiredCensus?.ownershipComplete) this.ownedActivity.markUncertain();
    if (!this.retiredCensus?.intentComplete) this.markCurrentIntentUncertain();
    this.detaching += 1;
    const epoch = ++this.detachEpoch;
    // #682 owner lifecycle, same synchronous turn as the epoch advance: a
    // force-merge still waiting for the source lease is cancelled (it never
    // enters the workspace), and every operation that already crossed an
    // irreversible boundary is registered to drain below.
    this.recovery.fenceOwner();
    this.wakes.clearWatches();
    // #682: settle crossed operations under their ORIGINAL owner before any
    // state is cleared. Ignoring a stale result would not roll back a landing,
    // its materialized conflicts, or its gate; draining lets each one finish
    // its gate install, saves, and association publication against this
    // owner's attachment, so the next owner (restore installs its gates only
    // after this detach completes) can never have its same-root gate replaced
    // or forgotten by them.
    // L9: let in-flight save tails finish their durable writes (preserving
    // write ordering) before dropping the group state and tail bookkeeping, so
    // no stale save-tail entry survives detach and no later write can overtake
    // an earlier one. The clearing runs as the helper's synchronous finalizer,
    // in the same turn as its final empty-tail check; saves attempted through
    // detached groups are rejected by save()'s attachment guard.
    try {
      // Await only when something crossed: with nothing to drain, detach keeps
      // its synchronous empty-tail clearance (no extra await gap before the
      // finalizer in which another operation could attach work).
      if (this.ownerCommits.size > 0) await this.drainOwnerCommits();
      await this.journal.quiesce(() => {
        if (this.detachEpoch === epoch) beforeClear?.();
        // Capture ownership admitted or launched while save tails drained,
        // before clearing the maps that provide its exact liveness evidence.
        this.retainRetiredCensus(this.associations(), false, true);
        const outstandingOwnedWork = [...this.groups.values()]
          .some((group) => group.tasks.some((task) => this.taskOwnsUnsettledWork(task)))
          || [...this.activeTasks.values()].some(({ task }) => this.taskOwnsUnsettledWork(task));
        const outstandingIntent = this.dispatch.runningTaskIds().length > 0 || this.recovery.mergingTaskIds().length > 0
          || this.continuationAdmissions.size > 0 || this.startAdmissions > 0
          || [...this.groups.values()].some((group) => group.tasks.some((task) =>
            task.state !== "queued" && isActiveTaskState(task.state) && !this.dispatch.isRunning(task.taskId)));
        this.groups.clear();
        this.activeTasks.clear();
        // #682: crossed clearances were drained above; calls still queued or
        // validating belong to the detached owner and refuse on their epoch,
        // so the next owner's clearances never wait behind them.
        this.recovery.forgetOwner();
        this.censusRevision += 1;
        this.journal.forgetAll();
        // Issue #222: no pending launch-notice gate survives detach; a later
        // session's notifications are never held behind this session's notice.
        this.wakes.clearLaunchNoticeGates();
        this.wakes.clearReviewWakes();
        this.recentActivity = [];
        this.dispatch.retire();
        this.shuttingDown = false;
        // #25 multi-target: release every outstanding root's block; the
        // persisted snapshot re-blocks each gate on restore.
        this.conflictGates.clear();
        this.updateIndicator();
        if (outstandingIntent) this.markCurrentIntentUncertain();
        if (outstandingOwnedWork) {
          // The in-memory index is gone but its owned work is not proven
          // settled: the category stays UNKNOWN (never zero) until an
          // authoritative re-establishment, while the outstanding tokens stay
          // owned by this incarnation.
          this.ownedActivity.markUncertain();
        }
      });
    } finally {
      this.detaching -= 1;
      // #682 host-only: readiness observed while detach was in flight (for
      // example a drained save tail) could only read incomplete, and nothing
      // else signals once the guard is lowered. Host delivery is asynchronous,
      // so subscribers re-read after the inventory seal below. The Pi registry
      // source is deliberately left unchanged.
      if (this.hostActivity !== undefined) this.signalActivityReadiness();
    }
    if (this.retiredCensus) {
      this.retiredCensus.detachComplete = true;
      this.retiredCensus.detachedRevision = this.censusRevision;
    }
  }

  /**
   * Issue #26: the dispatch route for one group. A scheduled group with a
   * pinned worker resource resolves that single resource against the
   * CURRENT catalog (research capability enforced for research groups);
   * every other group keeps the existing global-role route, so ordinary
   * subtask behavior is byte-for-byte unchanged.
   */
  private routeForGroup(group: BackgroundExecutionGroup): ExecutorPoolEntry[] {
    return resolveGroupRoute(group, this.input.config);
  }

  /**
   * Issue #26: fail closed when a scheduled group's pinned worker resource
   * no longer resolves (removed or research-ineligible after dispatch).
   * Each queued task is terminalized exactly once; the skip never implies
   * completion of skipped work. #465: this is a settings-caused invalidation
   * before any worker started, so it is reported to the USER only through the
   * existing local notify callback — never a model wake, message, or turn —
   * and nothing is re-routed, re-spawned, or retried. #1442: a save that fails
   * is reported in that notice and does not undo the failure.
   */
  private async failScheduledRoute(queued: DispatchRequest, owner: DispatchOwner): Promise<void> {
    const resource = queued.group.scheduledWorkerResourceId!;
    const message = `Scheduled task ${queued.group.scheduledTaskId ?? queued.group.executionId} cannot run: pinned worker resource ${resource} no longer resolves in /review-settings. The due occurrence was skipped; fix the entry or its worker choice, and inspect the active tasks before re-dispatching.`;
    let failed = 0;
    let saveError: string | undefined;
    // #228: how long each skipped task was queued. More than one can be, once
    // tasks were added to the scheduled group.
    const runtimes: string[] = [];
    for (const task of queued.group.tasks) {
      if (task.state !== "queued") continue;
      transitionTask(queued.group, task, "failed", "unavailable");
      const runtime = finalRuntime(task.state, taskTiming(task).totalMs);
      if (runtime) runtimes.push(`Runtime: ${runtime} · ${task.taskId}`);
      task.error = message;
      task.summary = message;
      this.addActivity(task, "scheduled_route_failure", message);
      try {
        await this.save(queued.group);
        // Each save stores the whole group, so it covers earlier failed saves.
        saveError = undefined;
      } catch (error) {
        if (this.groups.get(queued.group.executionId) !== queued.group) return;
        saveError = messageOf(error);
        this.addActivity(task, "bookkeeping", `This failure could not be saved: ${saveError}`);
      }
      // Wake housekeeping without delivery: a one-shot watch on this group
      // must not later carry the invalidation to the model either.
      this.wakes.suppressWake(task, "failure", { group: queued.group, task }, "notice");
      failed += 1;
    }
    if (failed > 0) {
      const unsaved = saveError === undefined ? "" : ` This result could not be saved and may be reported again after a restart: ${saveError}`;
      // #1502: saves and wake suppression above must finish even when the
      // owner changes. Only this not-yet-started notice is owner-bound. The
      // final restore pump carries its own token; shutdown alone is not an
      // owner change.
      const noticeOwnerCurrent = this.detachEpoch === owner.epoch
        && this.detaching === 0
        && this.groups.get(queued.group.executionId) === queued.group
        && (this.activeOwnerRestore === undefined || this.activeOwnerRestore === owner.restore);
      if (noticeOwnerCurrent) {
        try {
          await this.input.notify?.([`review gate: ${message}${unsaved}`, ...runtimes].join("\n"));
        } catch {
          // Best-effort; the failure is already recorded on the task.
        }
      }
    }
  }

  /**
   * A failure during shutdown, detach, or a restore owner handoff ends a
   * dispatch pass. The final restore pump carries its exact owner token: it may
   * run after the gates are installed, but a superseding restore stays fenced.
   */
  private ownsDispatch({ epoch, restore }: DispatchOwner): boolean {
    return !this.shuttingDown && this.detaching === 0 && this.detachEpoch === epoch
      && (this.activeOwnerRestore === undefined || this.activeOwnerRestore === restore);
  }

  /**
   * Record what changed since this task's earlier run, or nothing when it will
   * run as it did. Dispatch makes the record durable, shows it, and only then
   * launches.
   */
  private launchNotice(
    request: DispatchRequest,
    entry: ExecutorPoolEntry,
    preferredEntryId: string | undefined,
    settingsDigest: string,
  ): LaunchNotice | undefined {
    const { group, task } = request;
    const settingsChanged = Boolean(
      task.pendingContinuation
      && task.lastRuntimeConfigDigest
      && task.lastRuntimeConfigDigest !== settingsDigest,
    );
    const executorChanged = Boolean(preferredEntryId && entry.entryId !== preferredEntryId);
    if (!settingsChanged && !executorChanged) return undefined;
    const warning = executorChanged && !task.pendingContinuation
      ? `Current /review-settings no longer offer ${task.requestedModel}, the model chosen for ${task.taskId}; starting it with ${workerModelName(entry.selection)} instead.`
      : executorChanged
      ? `Current /review-settings no longer selects prior executor ${preferredEntryId}; restarting ${task.taskId} with ${entry.entryId} from its durable checkpoint may change behavior.`
      : `Current /review-settings differ from the settings used by the prior ${task.taskId} run; the restart will use the current values and may behave differently.`;
    task.summary = warning;
    this.addActivity(task, "configuration", warning);
    return {
      save: () => this.save(group),
      show: () => this.input.notify?.(`review gate: ${warning}`),
      notShown: (error) => this.addActivity(task, "configuration", `The settings-change warning was saved but could not be shown: ${messageOf(error)}`),
      notSaved: (error) => this.reportUnsavedDispatchWarning(request, error),
    };
  }

  /** #1442: say why a task was passed over. Best effort: its save just failed. */
  private async reportUnsavedDispatchWarning({ task }: DispatchRequest, error: unknown): Promise<void> {
    const message = `Task ${task.taskId} was not started and stays queued because its settings-change warning could not be saved: ${messageOf(error)}. It is considered again the next time queued tasks are checked, for example when another task finishes.`;
    task.summary = message;
    this.addActivity(task, "configuration", message);
    try {
      await this.input.notify?.(`review gate: ${message}`);
    } catch {
      // The task summary and activity already carry the report.
    }
  }

  /**
   * Issue #26: the effective configuration for one group's worker launch.
   * A scheduled write-capable group (execute or in-place, #220) with a
   * review override derives a
   * task-local config: `off` disables automatic subtask review (no PASS is
   * ever fabricated), `selected` replaces exactly the subtask reviewer set
   * while preserving the primary layer. The derivation is pure — the
   * controller's shared global config is never mutated, so concurrent
   * ordinary subtasks keep their own settings.
   */
  private groupConfig(group: BackgroundExecutionGroup): ReviewGateConfig {
    return deriveGroupConfig(group, this.input.config);
  }

  /**
   * Issue #26: scheduled runs of one entry that still have unsettled
   * tasks (queued through landing, conflicted, paused, or exit-stopped —
   * everything except the terminal landed/reported/failed/interrupted).
   * The scheduler uses this for overlap detection: while any of these
   * exist, every due occurrence of the entry is skipped and reported.
   */
  scheduledRuns(scheduledTaskId: string): Array<{
    executionId: string;
    kind: BackgroundTaskKind;
    tasks: Array<{ taskId: string; title: string; state: BackgroundTaskState }>;
  }> {
    return [...this.groups.values()]
      .filter((group) => group.scheduledTaskId === scheduledTaskId)
      .map((group) => ({
        executionId: group.executionId,
        kind: group.kind,
        tasks: group.tasks
          .filter((task) => !isSettledScheduledState(task.state))
          .map((task) => ({ taskId: task.taskId, title: task.definition.title, state: task.state })),
      }))
      .filter((run) => run.tasks.length > 0);
  }

  /**
   * Record one launch on its task and start the task's lifecycle runner. The
   * returned promise covers the runner and the durable handling of its failure;
   * dispatch owns the slot around it.
   */
  private executeWorker(launch: WorkerLaunch): Promise<void> {
    const { group, task, lease, abort, startedAt } = launch;
    task.lastRuntimeConfigDigest = launch.settingsDigest;
    const executionActiveBeforeLaunch = group.tasks.filter((candidate) => this.dispatch.isRunning(candidate.taskId)).length;
    group.peakConcurrency = Math.max(group.peakConcurrency ?? 0, executionActiveBeforeLaunch + 1);
    task.executorEntryId = lease.entry.entryId;
    // #673: a chosen model is reported beside the current worker from launch on.
    if (task.requestedModel !== undefined) {
      applyExecutorIdentity(task, { executorSelection: { ...lease.entry.selection } });
    }
    // #467: a capture rejection describes one prior launch attempt only.
    task.captureRejection = undefined;
    const queuedAt = task.stateHistory?.at(-1)?.at;
    logTaskEvent(group, task, {
      event: "subtask.launch",
      outcome: "started",
      reason: task.pendingContinuation ? "follow-up" : "initial",
      count: launch.runningWorkers,
      waitMs: queuedAt === undefined ? undefined : Math.max(0, Date.parse(startedAt) - Date.parse(queuedAt)),
    });
    // #237: per-kind lifecycle runners (research/in-place/wave) receive only
    // their narrow capability slices; the controller keeps admission and
    // handleLaunchRejection terminalization, and dispatch keeps the run and its
    // lease. The optional lifecycleRunner seam substitutes only the runner itself.
    const run = () => this.input.lifecycleRunner
      ? this.input.lifecycleRunner(group, task, abort, lease)
      : group.kind === "research"
        ? task.pendingContinuation
          ? runResearchContinuation(group, task, abort, lease, this.researchDeps)
          : runResearchFresh(group, task, abort, lease, this.researchDeps)
        : isInPlaceKind(group.kind)
          ? task.pendingContinuation
            ? runInPlaceTaskContinuation(group, task, abort, lease, this.inplaceDeps)
            : runInPlaceTaskFresh(group, task, abort, lease, this.inplaceDeps)
          : task.pendingContinuation
            ? runWaveTaskContinuation(group, task, abort, lease, this.waveDeps)
            : runWaveTaskFresh(group, task, abort, lease, this.waveDeps);
    const epoch = this.detachEpoch;
    const ownsGroup = () => this.ownerEpochCurrent(epoch) && this.groups.get(group.executionId) === group;
    const active = () => launch.isRunning() && ownsGroup();
    // Corrections, retries and failover reuse this launch. Only a new launch
    // (including a continuation) takes a fresh settings snapshot.
    const messagesEnabled = this.input.workerMessagesEnabled?.() ?? workerMessagesEnabled(this.input.config);
    const reportedUnavailable = new Set<string>();
    return withWatchObserver(
      (source, payload) => this.wakes.observeWatch(group.executionId, task.taskId, source, payload),
      () => withWorkerMessages((adapter) => {
        if (!messagesEnabled || !active()) return undefined;
        return this.wakes.workerChannel(group, task, adapter, active, ownsGroup,
          this.input.workerMessageDeliveryCurrent?.(), reportedUnavailable);
      }, run),
      () => launch.isRunning() && this.groups.get(group.executionId) === group
        && this.wakes.watchesEvents(group.executionId, task.taskId),
    ).catch((error) => this.handleLaunchRejection(group, task, error));
  }

  private async handleLaunchRejection(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    error: unknown,
  ): Promise<void> {
    // Terminal successful/conflicted outcomes must never be regressed by a later
    // bookkeeping failure (finding 2): the landing already happened. This check
    // takes precedence over a concurrently pending interruption mode, which
    // interrupt() leaves set until the launch promise settles.
    const stateBefore = task.state;
    const preserved = task.state === "landed" || task.state === "reported" || task.state === "conflicted";
    // #815: an owned capture child whose close was never confirmed is a real
    // process-settlement failure, not a settled cancellation. Record it on the
    // live runtime BEFORE the branch chain below, because an explicit interrupt
    // has already set `task.interruptionMode`, and the interruption branch would
    // otherwise clear the error and acknowledge writer quiescence over a possibly
    // live Git writer. `settleInterrupt` consults this on the exact runtime it is
    // awaiting, ahead of the executor operation-record fallback, which cannot
    // exist yet when capture itself failed.
    // #1202: the same holds for a review capture's killed Git child.
    const runtime = this.dispatch.run(task.taskId);
    if (runtime && (isWaveChildCloseUnconfirmedError(error) || isCleanupUnconfirmed(error))) {
      runtime.reportUnconfirmedClose(messageOf(error));
    }
    // A later ordinary failure does not settle a child this run already reported.
    const closeUnconfirmed = isWaveChildCloseUnconfirmedError(error) || isCleanupUnconfirmed(error)
      || runtime?.unconfirmedClose !== undefined;
    // Nor does it replace the report of that child.
    const reported = runtime?.unconfirmedClose, cause = messageOf(error);
    const message = reported && !cause.includes(reported) ? `${reported}; then: ${cause}` : cause;
    if (preserved) {
      this.failUndeliveredSteering(task, "Task reached a terminal state before the queued steering instruction was delivered; the terminal outcome is preserved.");
      this.failUndeliveredContinuation(task, "Task reached a terminal state before the queued continuation was dispatched to an executor; the terminal outcome is preserved.");
      task.error = message;
      task.summary = `Task ${task.taskId} already reached ${task.state}; a later bookkeeping step failed and the ${task.state} outcome is preserved: ${task.error}`;
      this.addActivity(task, "bookkeeping", task.summary);
    } else if (task.interruptionMode && !closeUnconfirmed) {
      this.failUndeliveredSteering(task, "Task was interrupted before the queued steering instruction was delivered.");
      this.failUndeliveredContinuation(task, "Task was interrupted before the queued continuation was dispatched to an executor.");
      transitionTask(group, task, "interrupted", "interrupted");
      task.error = undefined;
      task.summary = `Executor acknowledged ${task.interruptionMode} during startup or capture; its writer is quiesced.`;
      this.addActivity(task, "interrupt", task.summary);
    } else {
      this.failUndeliveredSteering(task, "Task failed before the queued steering instruction was delivered.");
      this.failUndeliveredContinuation(task, "Task failed before the queued continuation was dispatched to an executor.");
      const rejection = task.state === "stopped_for_application_exit" ? undefined : waveCaptureEntryRejectionOf(error);
      if (task.state !== "stopped_for_application_exit") transitionTask(group, task, "failed", rejection ? "rejected" : "error");
      task.error = message;
      // #467: a typed source-entry rejection happens inside isolated capture,
      // before any worker exists. Record its exact cause and path from the
      // typed error so recovery names them; it is an expected task outcome,
      // never a controller failure, and nothing is retried or replaced here.
      if (rejection) {
        task.captureRejection = { code: "source_entry_rejected", ...rejection };
        task.summary = captureRejectionSummary(task.captureRejection);
        this.addActivity(task, "capture_rejected", task.summary);
      } else {
        task.summary = `Background controller failure: ${task.error}`;
      }
    }
    // No transition reports this failure when the earlier outcome is kept.
    if (task.state === stateBefore) {
      logTaskEvent(group, task, { event: "subtask.state", level: "warn", current: task.state, outcome: "unchanged", reason: "error" });
    }
    task.updatedAt = new Date().toISOString();
    try {
      await this.save(group);
    } catch (saveError) {
      this.addActivity(task, "bookkeeping", `Durable save failed after launch failure: ${messageOf(saveError)}`);
    }
    // A later bookkeeping rejection cannot turn the same gate into a
    // second conflict notification. The flag belongs only to this launch.
    if (task.state === "conflicted" && runtime?.conflictNotified) return;
    if (preserved || !task.interruptionMode) {
      try {
        const wakeKind = task.state === "conflicted" ? "failure" : preserved ? "completion" : "failure";
        await this.wake(task, wakeKind, task.summary);
      } catch {
        // Best-effort; the failure is already recorded in durable activity.
      }
    }
  }

  // ── #220 in-place worker kind ──

  /** Durable artifact directory for an in-place task: the execution root's artifacts tree, kept OUTSIDE the workspace. */
  private inplaceArtifactDir(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): string {
    return join(group.root, "artifacts", task.taskId);
  }

  /** Durable artifact directory of any task kind (wave root or execution root). */
  private durableArtifactDirOf(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): string | undefined {
    return task.waveRoot ? join(task.waveRoot, "artifacts", task.taskId) : isInPlaceKind(group.kind) ? this.inplaceArtifactDir(group, task) : undefined;
  }

  /**
   * #25 multi-target: install one target's conflict gate and its lease block.
   * #154: the storage mechanics live in ./conflict-gate-store; this delegate
   * stays so every in-controller activation path (and the existing fixture
   * entry point) keeps a single install boundary.
   */
  private setConflictGate(gate: BackgroundConflictGate): void {
    this.conflictGates.install(gate);
  }

  private parentReviewState(): ReviewGateState {
    return this.input.parentReview?.state() ?? this.input.state;
  }

  /**
   * Runs a post-landing bookkeeping step, tolerating its failure: the task has
   * already mutated main successfully, so the landed outcome must be preserved
   * and the failure recorded as activity/diagnostic instead (finding 2).
   */
  private async completeLandedBookkeeping(
    task: BackgroundTaskRecord,
    step: string,
    run: () => Promise<unknown>,
    /** What actually happened to the workspace when the tolerated step ran:
     * "landed" (default; every ordinary call site) or "conflicted" for the
     * mergeAnyhow salvage branch that materialized markers without landing. */
    outcome: "landed" | "conflicted" = "landed",
    onFailure?: (step: string, error: unknown) => void,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      onFailure?.(step, error);
      const message = messageOf(error);
      task.updatedAt = new Date().toISOString();
      this.addActivity(
        task,
        "bookkeeping",
        outcome === "landed"
          ? `Task ${task.taskId} landed in the main workspace, but post-landing ${step} failed; the landed outcome is preserved. ${message}`
          : `Task ${task.taskId} materialized conflicts in the main workspace, but post-conflict ${step} failed; the conflicted outcome is preserved. ${message}`,
      );
      try {
        await this.input.notify?.(outcome === "landed"
          ? `review gate: task ${task.taskId} landed, but ${step} failed afterward (landing preserved): ${message}`
          : `review gate: task ${task.taskId} materialized conflicts, but ${step} failed afterward (conflicts preserved): ${message}`);
      } catch {
        // Notification is best-effort; the outcome is already recorded.
      }
    }
  }

  private async acknowledgeInterrupt(task: BackgroundTaskRecord): Promise<void> {
    const command = [...task.commands].reverse().find((candidate) => candidate.action === "interrupt" && candidate.status === "delivered");
    if (!command) return;
    // #310: lifecycle settlement persists right after this; never record an
    // acknowledgement while the owned writer's shutdown is unverified.
    const group = [...this.groups.values()].find((candidate) => candidate.tasks.includes(task));
    const unverifiedWriter = group ? await this.unverifiedWriterAfterInterrupt(group, task) : undefined;
    if (unverifiedWriter) {
      command.status = "failed";
      command.acknowledgedAt = undefined;
      command.error = `Writer quiescence was not verified: ${unverifiedWriter}`;
      task.error = command.error;
      task.summary = command.error;
      return;
    }
    command.status = "acknowledged";
    command.acknowledgedAt = new Date().toISOString();
  }

  private async incorporatePrestartSteering(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): Promise<void> {
    const pending = task.commands.filter((command) => command.action === "steer" && command.status === "queued" && command.text);
    if (pending.length === 0) return;
    const steering = pending.map((command) => `- ${command.text}`).join("\n");
    task.definition.instructions = `${task.definition.instructions}\n\nSteering received before executor startup (later instructions take precedence):\n${steering}`;
    const now = new Date().toISOString();
    for (const command of pending) {
      command.status = "acknowledged";
      command.deliveredAt = now;
      command.acknowledgedAt = now;
    }
    this.addActivity(task, "steer", `${pending.length} queued steering instruction(s) incorporated into the initial executor prompt.`);
    await this.save(group);
  }

  private async incorporateContinuationSteering(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    instructions: string,
  ): Promise<string> {
    const pending = task.commands.filter((command) => command.action === "steer" && command.status === "queued" && command.text);
    if (pending.length === 0) return instructions;
    const steering = pending.map((command) => `- ${command.text}`).join("\n");
    const now = new Date().toISOString();
    for (const command of pending) {
      command.status = "acknowledged";
      command.deliveredAt = now;
      command.acknowledgedAt = now;
    }
    this.addActivity(task, "steer", `${pending.length} queued steering instruction(s) incorporated into continuation startup.`);
    await this.save(group);
    return `${instructions}\n\nSteering received before continuation startup (later instructions take precedence):\n${steering}`;
  }

  private failUndeliveredSteering(task: BackgroundTaskRecord, reason: string): BackgroundCommandRecord[] {
    const pending = task.commands.filter((command) => command.action === "steer" && command.status === "queued");
    for (const command of pending) {
      command.status = "failed";
      command.error = reason;
    }
    if (pending.length > 0) this.addActivity(task, "steer", `${pending.length} steering instruction(s) failed: ${reason}`);
    return pending;
  }

  private failUndeliveredContinuation(task: BackgroundTaskRecord, reason: string): BackgroundCommandRecord[] {
    const pending = task.commands.filter((command) => command.action === "continue" && command.status === "queued");
    for (const command of pending) {
      command.status = "failed";
      command.error = reason;
    }
    if (pending.length > 0) this.addActivity(task, "continue", `${pending.length} queued continuation instruction(s) failed: ${reason}`);
    if (task.pendingContinuation) task.pendingContinuation = undefined;
    return pending;
  }

  private async takeDeferredSteering(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
  ): Promise<Array<{ instruction: string; instructionId: string }>> {
    const pending = task.commands.filter((command) => command.action === "steer" && command.status === "queued" && command.text);
    if (pending.length === 0) return [];
    const now = new Date().toISOString();
    for (const command of pending) {
      command.status = "acknowledged";
      command.deliveredAt = now;
      command.acknowledgedAt = now;
      command.error = undefined;
    }
    this.addActivity(task, "steer", `${pending.length} deferred steering instruction(s) claimed for the next executor turn.`);
    await this.save(group);
    return pending.map((command) => ({ instruction: command.text!, instructionId: command.instructionId }));
  }

  /** Do not let a failed admission hitch a ride on a later flush, or
   * leave a pre-transport reservation looking like confirmed delivery. */
  private async saveSteerPrerequisite(
    group: BackgroundExecutionGroup, command: BackgroundCommandRecord, expected: "queued" | "delivered",
  ): Promise<void> {
    try {
      await this.save(group);
    } catch (error) {
      this.failUnsavedSteer(command, expected, error);
      throw error;
    }
  }

  private failUnsavedSteer(command: BackgroundCommandRecord, expected: "queued" | "delivered", error: unknown): void {
    // A concurrent handoff may already have claimed a queued command.
    if (command.status !== expected) return;
    command.status = "failed";
    command.deliveredAt = undefined;
    command.error = `Steering not sent: ${messageOf(error)}`;
  }

  private async flushQueuedSteering(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    runtime: WorkerRunReports,
    control: ExecutorLiveControl,
    through?: BackgroundCommandRecord,
  ): Promise<void> {
    // Do not let a later request's prerequisite failure reject a call that
    // already received its own acknowledgement.
    const commands = through ? task.commands.slice(0, task.commands.indexOf(through) + 1) : task.commands.slice();
    const prior = this.steeringTails.get(task.taskId) ?? Promise.resolve();
    const next = prior.then(async () => {
      for (const command of commands) {
        if (command.action !== "steer" || command.status !== "queued" || !command.text) continue;
        if (!control.capabilities.steer) {
          command.error = undefined;
          this.addActivity(task, "steer", `The active ${control.adapter} turn cannot accept live steering; ${command.instructionId} remains queued for the next executor handoff.`);
          await this.save(group);
          continue;
        }
        // Turn-interrupt steering (issue #63): the adapter's acknowledgement
        // is the truthful capability signal. A transport that cannot interrupt
        // an in-flight turn reports a concrete failed status here instead of a
        // pre-checked capability flag, and queued delivery is never relabelled
        // as an interruption.
        command.status = "delivered";
        command.deliveredAt = new Date().toISOString();
        await this.saveSteerPrerequisite(group, command, "delivered");
        const generation = task.generation;
        try {
          const acknowledgement = await control.steer(command.text, command.instructionId, command.interrupt === true ? { interrupt: true } : undefined);
          if (task.generation !== generation || this.dispatch.run(task.taskId) !== runtime || task.state === "landed") {
            command.status = "failed";
            command.error = "Steering acknowledgement arrived after the targeted task generation ended.";
          } else {
            command.status = acknowledgement.status === "acknowledged" ? "acknowledged" : "failed";
            command.acknowledgedAt = acknowledgement.status === "acknowledged" ? new Date().toISOString() : undefined;
            command.error = acknowledgement.status === "acknowledged" ? undefined : acknowledgement.message;
            this.addActivity(task, "steer", `Steering ${acknowledgement.status}: ${acknowledgement.message}`);
          }
        } catch (error) {
          command.status = "failed";
          command.error = messageOf(error);
          this.addActivity(task, "steer", `Steering failed: ${command.error}`);
        }
        try {
          await this.save(group);
        } catch (error) {
          if (command.status !== "acknowledged") throw error;
          const warning = durabilityFailure(`Steering ${command.instructionId} delivered, not durably recorded`, error);
          this.steerWarnings.set(command, warning);
          // A control-registration flush may have no waiting tool caller.
          this.addActivity(task, "steer", warning);
          if (this.input.notify) void Promise.resolve().then(() => this.input.notify?.(warning)).catch(() => undefined);
        }
        if (command.status === "failed") {
          // #867: steering is unrelated to watching, whatever state the task has reached by now.
          void this.wake(task, "failure", `Steering ${command.instructionId} was not applied: ${command.error ?? "unknown failure"}`,
            undefined, { keepWatches: true });
        }
      }
    });
    this.steeringTails.set(task.taskId, next);
    try {
      await next;
    } finally {
      if (this.steeringTails.get(task.taskId) === next) this.steeringTails.delete(task.taskId);
    }
  }

  /**
   * Finding 14: wake eligibility, lanes, and delivery shapes are policy owned
   * by ./subtask-notifications; ./wake-delivery sequences the fault seam,
   * watch housekeeping (retireWakeWatch), persistence-aware snapshots, and
   * delivery. Recovery commands use the same delivery service directly.
   */
  private async wake(
    task: BackgroundTaskRecord,
    kind: SubtaskWakeKind,
    content: string,
    eventSnapshot?: { group: BackgroundExecutionGroup; task: BackgroundTaskRecord },
    options?: { keepWatches?: boolean },
  ): Promise<void> {
    return this.wakes.wake(task, kind, content, eventSnapshot, undefined, options);
  }

  /**
   * Finding 15 (review pass 3): controller-wide active-task index. Widget
   * updates and queued dispatch read this index instead of traversing every
   * inline task of every attached group, so neither scales with the number of
   * attached executions or their settled history. Synchronized in the
   * synchronous prefix of save() (every state mutation is followed by a
   * save), plus explicit clears on detach and group retirement; consumers
   * still filter by state, so a not-yet-synchronized transition can never
   * surface incorrectly.
   */
  private readonly activeTasks = new Map<string, {
    group: BackgroundExecutionGroup;
    task: BackgroundTaskRecord;
  }>();

  private activeTaskKey(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): string {
    return `${group.executionId}:${task.taskId}`;
  }

  private syncActiveTasks(group: BackgroundExecutionGroup): void {
    for (const [key, entry] of this.activeTasks) {
      if (entry.group === group) this.activeTasks.delete(key);
    }
    for (const task of group.tasks) {
      if (isActiveTaskState(task.state)) {
        this.activeTasks.set(this.activeTaskKey(group, task), { group, task });
      }
    }
  }

  /**
   * Observation only (native session cards): publish each task's stable id as
   * a positive owned-work token while the task still owns unsettled work, and
   * release it only when no owned runtime, force-merge, or unverified operation
   * association remains. A cleared active-task index therefore never reads as
   * zero: only actual settlement (or a verified/archivable outcome) releases.
   * The registry is inert unless the authenticated session-host reporter opted
   * in.
   */
  private reconcileOwnedActivity(group: BackgroundExecutionGroup): void {
    for (const task of group.tasks) this.syncOwnedTask(task);
  }

  /**
   * True while this task still owns unsettled background work: queued/active
   * logical work, a live executor runtime, a live force-merge, or a terminal
   * but non-archivable task whose durable operation association could still
   * name a live or unverified writer. This is a count of owned work, not of
   * PIDs or processes.
   */
  private taskOwnsUnsettledWork(task: BackgroundTaskRecord): boolean {
    return taskOwnsUnsettledWork(task, this.dispatch.isRunning(task.taskId), this.recovery.isMerging(task.taskId));
  }

  /** Acquire/release one task's owned-work token to match its unsettled ownership. */
  private syncOwnedTask(task: BackgroundTaskRecord): void {
    this.censusRevision += 1;
    if (this.taskOwnsUnsettledWork(task)) this.ownedActivity.acquire(task.taskId);
    else this.ownedActivity.release(task.taskId);
    // The independent activity-intent channel is reconciled at exactly the same
    // lifecycle seams; a retained ownership anchor never forces it positive.
    this.syncActiveIntent(task);
  }

  /** True while this task is admitted/running activity (not merely unsettled cleanup). */
  private taskHasActiveIntent(task: BackgroundTaskRecord): boolean {
    return taskHasActiveIntent(task, this.recovery.isMerging(task.taskId));
  }

  /**
   * Acquire/release one task's activity-intent token to match its
   * admitted/running state. The registry's incarnation-scoped derived set is the
   * single canonical telemetry representation: this lifecycle event updates it
   * directly and the controller keeps no mirror to stay synchronized with.
   */
  private syncActiveIntent(task: BackgroundTaskRecord): void {
    this.censusRevision += 1;
    if (this.taskHasActiveIntent(task)) {
      this.ownedActivity.acquireIntent(task.taskId);
    } else {
      this.ownedActivity.releaseIntent(task.taskId);
    }
  }

  /** Bounded lookup of one live task record by its stable id (observation only). */
  private taskById(taskId: string): BackgroundTaskRecord | undefined {
    for (const group of this.groups.values()) {
      const task = group.tasks.find((candidate) => candidate.taskId === taskId);
      if (task) return task;
    }
    return undefined;
  }

  private dropActiveTasks(executionId: string): void {
    for (const [key, entry] of this.activeTasks) {
      if (entry.group.executionId === executionId) this.activeTasks.delete(key);
    }
  }

  private schedulingSnapshot(group: BackgroundExecutionGroup, releasingTask?: BackgroundTaskRecord): BackgroundSchedulingSnapshot {
    return {
      ...this.dispatch.capacity(releasingTask),
      dispatchPending: group.tasks.filter((task) => this.queuedDispatchState(task) === "waiting_for_capacity").length,
      dispatchAssigned: group.tasks.filter((task) => this.queuedDispatchState(task) === "assigned_starting").length,
      globallyDispatchPending: this.dispatch.waiting().length,
    };
  }

  private resolveGroup(executionId?: string): BackgroundExecutionGroup {
    if (executionId) {
      const group = this.groups.get(executionId);
      if (!group) throw new Error(`Unknown execution group ${executionId}.`);
      return group;
    }
    if (this.groups.size !== 1) throw new Error(`Specify executionId; ${this.groups.size} execution groups are associated with this conversation.`);
    return [...this.groups.values()][0]!;
  }

  private resolveTask(executionId?: string, taskId?: string, bundle?: ReattachmentBundle): { group: BackgroundExecutionGroup; task: BackgroundTaskRecord } {
    const candidates: Array<{ group: BackgroundExecutionGroup; task: BackgroundTaskRecord }> = [];
    for (const group of this.groups.values()) {
      if (executionId && group.executionId !== executionId) continue;
      for (const task of group.tasks) {
        if (taskId && task.taskId !== taskId) continue;
        if (bundle && task.bundle?.operationId !== bundle.operationId) continue;
        candidates.push({ group, task });
      }
    }
    if (candidates.length !== 1) throw new Error(`Task target is ${candidates.length === 0 ? "unknown" : "ambiguous"}; supply stable executionId and taskId.`);
    return candidates[0]!;
  }

  private addActivity(task: BackgroundTaskRecord, phase: string, message: string): void {
    const event = appendActivity(task, phase, message);
    if (!event) return;
    this.recentActivity.push({ taskId: task.taskId, title: task.definition.title, event });
    if (this.recentActivity.length > RECENT_ACTIVITY_LIMIT) {
      this.recentActivity.splice(0, this.recentActivity.length - RECENT_ACTIVITY_LIMIT);
    }
  }

  private rebuildRecentActivity(): void {
    this.recentActivity = [...this.groups.values()]
      .flatMap((group) => group.tasks.flatMap((task) => task.activity.map((event) => ({
        taskId: task.taskId,
        title: task.definition.title,
        event,
      }))))
      .sort((left, right) => left.event.at.localeCompare(right.event.at) || left.event.sequence - right.event.sequence)
      .slice(-RECENT_ACTIVITY_LIMIT);
  }

  private recordShutdownFailure(error: unknown): void {
    const state = this.shutdownFailureState;
    if (!state) return;
    if (!state.errors.includes(error)) state.errors.push(error);
  }

  private async save(group: BackgroundExecutionGroup): Promise<PersistedGroupRevision> {
    try {
      if (this.groups.get(group.executionId) !== group) {
        throw new Error(`Execution ${group.executionId} was detached before it could be saved.`);
      }
      this.censusRevision += 1;
      return await this.journal.save(group);
    } catch (error) {
      this.recordShutdownFailure(error);
      throw error;
    }
  }

  private async publishAssociations(isCurrent?: () => boolean): Promise<void> {
    await this.input.faults?.publishAssociations?.({
      taskStates: [...this.groups.values()].flatMap((group) => group.tasks.map((task) => task.state)),
    });
    // The callback can durably replace the persisted record, so a caller that
    // began this publication under an owner generation that has since been
    // superseded never gets to write it.
    if (isCurrent !== undefined && !isCurrent()) return;
    await this.input.onAssociationsChanged?.(this.associations());
  }

  private updateIndicator(): void {
    this.indicator.render();
  }
}

/**
 * Create the durable execution group's root directory. Default storage stays
 * under the system temp directory. For the #220 in-place kind the selected
 * workspace may BE that temp tree (or contain it), so this resolves the
 * nearest writable directory OUTSIDE the workspace and creates the root
 * there, recording the non-default storage base on the group for guarded
 * cleanup. A workspace that contains every candidate location fails closed
 * before any group state exists.
 */
async function createExecutionRoot(
  workspace: string,
  kind: BackgroundTaskKind,
  effectGuard: ControllerEffectGuard | undefined,
): Promise<{ root: string; tempBase?: string; creationPath: string }> {
  const namePrefix = "pi-review-execution-";
  const tempRoot = await realpath(tmpdir());
  if (!isInPlaceKind(kind) || !isInsideDirectory(workspace, tempRoot)) {
    requireEffectGuard(effectGuard, EFFECT_GUARD_START_REVOKED);
    return { ...(await allocateExecutionRoot(join(tempRoot, namePrefix))), tempBase: undefined };
  }
  // Walk upward from the temp root: the nearest ancestor outside the selected
  // workspace that this process can create and write. Every owned path keeps
  // the pi-review-execution- name and is removed only through the guarded
  // execution-root cleanup.
  let candidate = tempRoot;
  for (;;) {
    const parent = dirname(candidate);
    if (parent === candidate) break;
    let parentReal: string | undefined;
    try {
      parentReal = await realpath(parent);
    } catch {
      parentReal = undefined;
    }
    if (parentReal === undefined) {
      candidate = dirname(candidate);
      continue;
    }
    if (isInsideDirectory(workspace, parentReal)) {
      candidate = parentReal;
      continue;
    }
    // #682: outside the try, so a revoked guarded caller is never mistaken for
    // an unwritable base.
    requireEffectGuard(effectGuard, EFFECT_GUARD_START_REVOKED);
    try {
      return { ...(await allocateExecutionRoot(join(parentReal, namePrefix))), tempBase: parentReal };
    } catch {
      // Not a writable base: continue upward.
      candidate = parentReal;
      continue;
    }
  }
  throw new Error(
    `The in-place workspace ${workspace} contains every system temp location this extension can use for task artifacts; refusing to launch. Select a workspace that does not contain the system temp directory (in-place task artifacts must live outside the selected workspace).`,
  );
}

/**
 * #682: allocate one execution root, keeping the entry `mkdtemp` created
 * (reported if a guarded Start abandons it) apart from the canonical root.
 * The filesystem operations are exactly the original `realpath(mkdtemp())`.
 */
async function allocateExecutionRoot(prefix: string): Promise<{ root: string; creationPath: string }> {
  const creationPath = await mkdtemp(prefix);
  return { root: await realpath(creationPath), creationPath };
}

/** Relative containment: true when `candidate` is inside or equal to `directory`. */
function isInsideDirectory(directory: string, candidate: string): boolean {
  const rel = relative(resolve(directory), resolve(candidate));
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Remember a Git child that may still be live before any command or result can record it. */
function noteLiveGit(task: BackgroundTaskRecord): (error: unknown) => never {
  return (error) => {
    if (isCleanupUnconfirmed(error)) {
      task.gitMayBeLive = true;
      task.updatedAt = new Date().toISOString();
    }
    throw error;
  };
}

async function continuationEntryId(task: BackgroundTaskRecord): Promise<string | undefined> {
  if (task.executorEntryId) return task.executorEntryId;
  if (!task.bundle) return undefined;
  // Only the record is needed. Inspecting would start Git, which the continuation then runs again.
  const { waveRoot, taskId, operationId } = task.bundle;
  const operation = await readOperationRecord(join(await realpath(waveRoot), "artifacts", taskId, "operation.json"));
  if (operation.operationId !== operationId) return undefined;
  return operation.assignments.at(-1)?.entryId;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
