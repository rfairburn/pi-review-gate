import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExecutorPoolEntry, ReviewGateConfig, ScheduledTaskReviewOverride } from "../config";
import { admittedPiCommandOrUndefined } from "../pi-invocation";
import {
  effectiveReviewEvidenceSettings,
  resolvedWorkerResource,
  resolvedWorkerResources,
  resolvedWorkerRoute,
  subtaskModelSelectionEnabled,
  workerMessagesEnabled,
  workerResourceSupportsResearch,
} from "../config";
import { expandHomePath } from "../apply-patch/paths";
import { createWorkspaceSnapshot, type WorkspaceSnapshot } from "../capture";
import { activeExchangeBaseline, type ReviewBaseline, type ReviewGateState } from "../state";
import { type ReviewCheckpointDescriptor } from "../review-checkpoint";
import { rememberReviewCheckpointFailure } from "../review-checkpoint-failure";
import { configDigest, type ExecutionAssociationsSnapshot } from "../session-state";
import { materializeLandingConflicts } from "./conflict-materialization";
import { ConflictGateStore, cloneConflictGate, type ConflictGate as BackgroundConflictGate, type ConflictGateEntry } from "./conflict-gate-store";
import {
  collapsedConflictGateRoots,
  executionBundleIdentity,
  executionGateIdentity,
  isExecutionPathPositivelyAbsent,
  isRestoredTaskReferenceReleased,
  inspectCollectedBundleReference,
  persistedConflictGates,
  reconcileExecutionRestore,
  supersededExecutionRestore,
  type ExecutionRestoreGroupOutcome,
  type ExecutionRestoreLiveState,
  type ExecutionRestoreResult,
} from "./restore-reconciliation";
import {
  GROUP_VERSION,
  INLINE_SETTLED_TASK_LIMIT,
  MAX_UNSETTLED_TASKS_PER_EXECUTION,
  readGroup,
  ownedTaskArchiveIsPositivelyAbsent,
  readOwnedTaskArchive,
  removeOwnedExecutionRoot,
  ownedWaveRoot,
  removeOwnedWaveRoot,
  serializeGroupSnapshot,
  writeGroupSnapshot,
  type BackgroundExecutionGroup,
  type PriorArchiveRecord,
} from "./background-group-store";
import { ExecutorPoolScheduler, type ExecutorPoolLease } from "./executor-pool";
import {
  SUBTASK_MODEL_SELECTION_OFF,
  SubtaskModelRefusal,
  subtaskModelChoices,
  subtaskModelRefusal,
  workerModelName,
  type SubtaskModelInventory,
} from "./model-selection";
import { applyExecutorIdentity } from "./task-lifecycle-helpers";
import { captureWorkerReviewEvidencePolicy } from "./review-evidence-policy";
import { inPlaceWorkerCanResume } from "./inplace/coordinator";
import { inspectOperation, inspectOperationForGit, readOperationTask, readVerifiedAcceptedResult, resolveLandingBase, restoreRecoveryRoute, verifyContinuationEvidence, verifyInPlaceContinuation, verifyRecoveryCheckpoint, type RestoreRecoveryRoute } from "./operation-actions";
import type { OperationRecord, ReattachmentBundle } from "./operation-record";
import { createReattachmentBundle, operationOwnershipStatus, operationRecordPath, readOperationRecord } from "./operation-record";
import { resolveArtifactRoot } from "./evidence/sources";
import { buildSubtaskEvidence, readConfinedOperationRecord, readSubtaskEvidence, type SubtaskEvidenceRead, type SubtaskEvidenceSelector, type SubtaskEvidenceUnavailable } from "./subtask-evidence";
import { sourceMutationCoordinator } from "./source-mutation-lease";
import {
  RETIRED_ACTIVITY_CENSUS_DISCARDED,
  isOwnedActivityActive,
  registerOwnedActivitySource,
  type OwnedActivityIntentRefresh,
  type OwnedActivitySourceHandle,
  type RetiredOwnedActivityChannel,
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
import {
  captureSalvageSource,
  describeSalvageSource,
  identifyWorkBeyondCheckpoint,
  landedReviewStatusOf,
  recordSalvageProvenanceIncident,
  resolveUnverifiedForceMergeBundle,
  salvageProvenanceFor,
  sameWorkspaceGate,
  type ForceMergeLandingSource,
  type LandedReviewStatus,
} from "./force-merge-salvage";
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
  RuntimeTaskHandle,
} from "./task-lifecycle-services";
import type { InPlaceLifecycleDeps } from "./inplace-task-lifecycle";
import type { ResearchLifecycleDeps } from "./research-task-lifecycle";
import type { WaveLifecycleDeps } from "./wave-task-lifecycle";
import {
  captureRejectionSummary,
  completionGroupAggregateLines,
  finalRuntime,
  finalRuntimeLines,
  isToolResultConfirmedCompletionWake,
  restorePauseNotice,
  type SubtaskWakeActor,
  type SubtaskWakeKind,
} from "./subtask-notifications";
import { notifyDispatchCards } from "./dispatch-cards";
import type { ExecutorInteractionAcknowledgement, ExecutorLiveControl, SubtaskDispatchRecord } from "./types";
import { GitCheckpointError, isCleanupUnconfirmed, killedChildrenClosed } from "../checkpoint/errors";
import { isWaveChildCloseUnconfirmedError, readWaveCaptureRecord, waveCaptureEntryRejectionOf } from "./wave-repository";
import { MAX_CLEANUP_REFUSALS } from "./native-session-refs";
import { executeWaveLanding, planWaveLanding } from "./wave-landing";
import { waveLineageOf } from "./wave-commits";
import { pinCommit } from "./wave-worktrees";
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

/** Durable forced-salvage provenance and landing-source identity live in
 *  ./force-merge-salvage; pure scheduled route/config derivations live in
 *  ./scheduled-group-config. The controller keeps consuming them at their
 *  existing call points. */
const RECENT_ACTIVITY_LIMIT = 10;
/**
 * #682: fixed force-merge refusal when only another owner's conflict gate
 * blocks the source workspace. It deliberately carries no foreign task id,
 * path, or reason.
 */
const FOREIGN_CONFLICT_GATE_REFUSAL = "Force-merge refused: the source workspace is blocked by an active conflict gate held outside this session; nothing was merged. Retry after that gate is cleared.";
/** #682 owner-transition (detach or restore) refusals: fixed text that names no other owner's state. */
const OWNER_TRANSITION_FORCE_MERGE_REFUSAL = "Force-merge refused: the owning session is changing (detach or restore in progress); nothing was merged.";
const OWNER_TRANSITION_INTERRUPT_REFUSAL = "Interrupt refused: the owning session is changing (detach or restore in progress); no interrupt was recorded or delivered.";
const OWNER_TRANSITION_FORCE_MERGE_CANCELLED = "Force-merge cancelled: the owning session changed while the merge waited for source workspace access; no checkpoint landed and the main workspace is unchanged.";
const OWNER_TRANSITION_MARK_CLEAN_REFUSAL = "Mark-clean refused: the owning session changed (detach or restore) before validated conflict resolution could be committed; no conflict gate or task was changed. Inspect the current gates and retry.";
const FORCE_MERGE_SETTLING_MARK_CLEAN_REFUSAL = "Mark-clean refused: a force-merge is still recording its conflict outcome; no conflict gate or task was changed. Await its outcome and retry.";
const SHUTDOWN_MARK_CLEAN_REFUSAL = "Mark-clean refused: application shutdown is in progress; no conflict gate or task was changed.";

export interface BackgroundForceMergeInput {
  executionId?: string;
  taskId?: string;
  mergeAnyhow: boolean;
  instructionId: string;
  /** #117: the invoking actor decides completion-wake delivery (see isToolResultConfirmedCompletionWake). */
  actor: SubtaskWakeActor;
}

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

/** Per-landed-task aggregate folded into a mark-clean result (#117). */
export interface BackgroundMarkCleanAggregate {
  executionId: string;
  taskId: string;
  /** Group aggregate lines built by the shared completion formatter. */
  aggregate: string;
  /** #228: the landed task's final runtime; absent when none was recorded. */
  runtime?: string;
}

export interface BackgroundMarkCleanResult {
  /** Call-local evidence only; never a claim about the restored snapshot. */
  durabilityWarning?: string;
  cleared: boolean;
  paths: string[];
  /**
   * #117: group aggregates folded into this result for landed tasks whose
   * completion wakes were suppressed because the model's direct tool result
   * already confirms them. Absent when no aggregate is folded in (user-actor
   * invocations keep their per-task completion wakes).
   */
  completionAggregates?: BackgroundMarkCleanAggregate[];
}

export interface BackgroundSchedulingSnapshot {
  configuredWorkerLimit: number;
  configuredPoolCapacity: number;
  activeWorkers: number;
  activePoolLeases: number;
  availableWorkerSlots: number;
  availablePoolSlots: number;
  estimatedImmediatelyAvailableSlots: number;
  dispatchPending: number;
  dispatchAssigned: number;
  globallyDispatchPending: number;
}

interface RecentBackgroundActivity {
  taskId: string;
  title: string;
  event: BackgroundActivityEvent;
}

interface RetiredCensusRoot {
  root: string;
  executionId?: string;
  sessionCwd?: string;
  invalid?: boolean;
}

interface RetiredExecutionCensusInventory {
  /** Complete root/reference union retained before any controller map is lost. */
  roots: Map<string, RetiredCensusRoot>;
  bundles: Map<string, ReattachmentBundle>;
  waveRoots: Set<string>;
  unresolvedTaskIds: Set<string>;
  /** An admission with no stable task/root identity was in flight at detach. */
  unresolvedAll: boolean;
  initialized: boolean;
  authoritative: boolean;
  ownershipComplete: boolean;
  intentComplete: boolean;
  /** Only a completed detach may seal the retained inventory for recovery. */
  detachComplete: boolean;
  /** Any post-detach admission/state/token mutation invalidates this revision. */
  detachedRevision: number | undefined;
  revision: number;
}

interface CensusTaskOwner {
  group: BackgroundExecutionGroup;
  task?: BackgroundTaskRecord;
  archived?: boolean;
  archiveIntegritySha256?: string;
}

interface CensusOperationEvidence {
  status: "released" | "dead" | "live" | "uncertain";
}

function validCensusTimestamp(value: unknown): boolean {
  return typeof value === "string"
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validRetiredOperationOwner(value: unknown): value is NonNullable<OperationRecord["owner"]> {
  if (!isRecord(value)) return false;
  const owner = value;
  if (owner.version !== 1
    || typeof owner.instanceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner.instanceId)
    || !Number.isSafeInteger(owner.hostPid) || owner.hostPid <= 0
    || !validCensusTimestamp(owner.acquiredAt)
    || !validCensusTimestamp(owner.heartbeatAt)
    || (owner.status !== "active" && owner.status !== "released")) return false;
  if (owner.status === "released") {
    if (!validCensusTimestamp(owner.releasedAt)) return false;
  } else if (owner.releasedAt !== undefined) {
    return false;
  }

  const hasChildEvidence = owner.childPid !== undefined
    || owner.childProcessGroupId !== undefined
    || owner.childLifecycleId !== undefined
    || owner.childStartedAt !== undefined
    || owner.childExitedAt !== undefined;
  if (hasChildEvidence) {
    if (!Number.isSafeInteger(owner.childPid) || owner.childPid <= 0
      || typeof owner.childLifecycleId !== "string" || owner.childLifecycleId.length === 0
      || !validCensusTimestamp(owner.childStartedAt)
      || (owner.childProcessGroupId !== undefined
        && (!Number.isSafeInteger(owner.childProcessGroupId) || owner.childProcessGroupId <= 0))
      || (owner.childExitedAt !== undefined && !validCensusTimestamp(owner.childExitedAt))) return false;
  }
  return true;
}

export interface BackgroundControllerRestoreOptions {
  /** False when a caller supplies empty fallback data after a failed restore. */
  authoritative?: boolean;
  /** Exact host session owner for this restore; retained roots keep their captured session cwd. */
  sessionOwner?: string;
}

/**
 * #781: what one restore walk positively established about the references its
 * incoming snapshot claimed. It is transient walk state — never persisted, and
 * never a second cleanup ledger: the durable record is only ever rewritten by
 * the controller's normal `associations()` publication, and the shared rule in
 * ./restore-reconciliation is recomputed from this evidence each restore.
 */
interface RestoreWalkEvidence {
  /** Resolved claimed group root -> what reading it established. */
  readonly groupOutcomes: Map<string, ExecutionRestoreGroupOutcome>;
  /** Resolved root of an attached group whose durable rewrite failed. */
  readonly groupSaveFailures: Map<string, string>;
  /** Bundle identity -> why canonical adoption failed for that bundle. */
  readonly bundleAdoptionFailures: Map<string, string>;
  /** Exact incoming gate identities a drained in-flight clearance cleared. */
  readonly clearedGateIdentities: Set<string>;
  /** Task ids whose wave/operation association could not be re-authenticated. */
  readonly taskRecoveryFailures: Map<string, string>;
  /**
   * #781: references this walk cleared from authenticated settled tasks after
   * proving them collected. Transient walk evidence, never persisted and never
   * a second ledger: reconciliation takes its claimant snapshot after that
   * normalization erased the references, so without this a wave this restore
   * itself proved collected reads as an unclaimed orphan and survives the save.
   */
  readonly normalizedClaimants: { readonly taskId: string; readonly waveKey: string }[];
  /**
   * The shared classification, set only while this restore still owns the
   * handoff, tagged with the detach epoch it was proven under so the outer
   * return can reject one superseded while it crossed the remaining awaits.
   */
  result?: { epoch: number; value: ExecutionRestoreResult };
}

/**
 * #781: the task ids every conflict gate this restore still owes blocks: the
 * gates the live store holds plus the gates the persisted record still requires
 * — a gate whose execution group is gone, or the sibling of a same-root pair the
 * one-gate-per-root store could only install one of, blocks its task just the
 * same — minus the exact gates this session durably cleared during the owner
 * handoff. Derived from the gate records themselves, so there is no second
 * gate ledger and no second rule.
 */
function requiredRestoreGateTaskIds(
  associations: ExecutionAssociationsSnapshot,
  liveGates: readonly BackgroundConflictGate[],
  clearedGateIdentities: ReadonlySet<string>,
): Set<string> {
  const taskIds = new Set<string>(liveGates.map((gate) => gate.taskId));
  for (const gate of persistedConflictGates(associations)) {
    if (clearedGateIdentities.has(executionGateIdentity(gate))) continue;
    taskIds.add(gate.taskId);
  }
  return taskIds;
}

/**
 * #781: the pending instruction an explicit in-place admission carried across a
 * restart, still queued. Such a continuation deliberately has no verified
 * checkpoint — the original admission chose the retained worktree instead — so
 * restore must select the in-place verifier for it, never the strict one.
 */
function hasQueuedInPlaceContinuation(task: BackgroundTaskRecord): boolean {
  const pending = task.pendingContinuation;
  return pending !== undefined && task.commands.find((command) =>
    command.instructionId === pending.instructionId
    && command.action === "continue" && command.status === "queued")?.inPlace === true;
}

/**
 * #682: the exact conflict gates one crossed owner operation installed or
 * cleared. A restore reconciles its incoming snapshot with the records of
 * operations still in flight when it began (see restoreAdmitted).
 */
interface OwnerGateChanges {
  created: BackgroundConflictGate[];
  cleared: BackgroundConflictGate[];
}

/** A force-merge request that is not a runtime task but must stay cancellable. */
interface PendingForceMerge {
  abort: AbortController;
  /** Resolves once the force-merge settles and its durable outcome is saved. */
  done: Promise<void>;
  /** True once the source mutation lease has been acquired. */
  acquired: boolean;
  /**
   * Owner epoch (detachEpoch) the request was admitted under. Crossing into
   * the source workspace requires this epoch to still be current; once
   * crossed, an owner transition drains the merge under this owner instead.
   */
  epoch: number;
  /** Owner attachment the request was admitted against. */
  group: BackgroundExecutionGroup;
  task: BackgroundTaskRecord;
  /** The durable force_merge command, once recorded (before any lease wait). */
  command?: BackgroundCommandRecord;
  /**
   * Set when an owner transition finalized this request's cancellation on its
   * original attachment; the request itself then records nothing further.
   */
  cancellationRecorded?: boolean;
  /** Gates this request installed (see OwnerGateChanges). */
  gateChanges: OwnerGateChanges;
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

interface QueuedTask {
  group: BackgroundExecutionGroup;
  task: BackgroundTaskRecord;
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

/** #673: one call's held worker leases by task index; a hole is a task without a chosen model. */
type WorkerReservations = ExecutorPoolLease[];

/**
 * #682: an optional trusted, per-call lifecycle guard that a host admission
 * (never request data) hands to a specific controller operation. The
 * controller evaluates it synchronously at that operation's existing effect
 * boundaries, immediately before each new effect that follows an await, so a
 * caller revoked across an await never enters it. It does NOT cancel or roll
 * back an effect that was already admitted: once a Start group is attached,
 * an Inspect backfill has updated its task, an Interrupt has recorded and
 * delivered its abort, a ForceMerge has entered the source workspace, or a
 * MarkClean has begun committing, that work settles as Pi would leave it.
 *
 * `isCurrent` must be synchronous and side-effect free, and monotonic (once
 * revoked, never current again). Anything other than a returned `true`
 * (false, a throw, a non-boolean) counts as revoked.
 */
export interface ControllerEffectGuard {
  readonly isCurrent: () => boolean;
  /**
   * Optional cancellation notification for the same caller. An aborted signal
   * counts as revoked at every check, and it additionally ends a cancellable
   * wait before an effect is admitted (ForceMerge's source-lease wait). It is
   * never consulted after an effect was admitted; `isCurrent` stays the
   * authority, since loss of authority is not limited to cancellation.
   */
  readonly signal?: AbortSignal;
}

/** #682: fixed refusal when a guarded SubtasksStart caller was revoked before its group was attached. */
export const EFFECT_GUARD_START_REVOKED =
  "The calling session is no longer current; no execution group or tasks were created.";
/** #682: fixed refusal when a guarded SubtasksAdd caller was revoked before its tasks were attached. */
export const EFFECT_GUARD_ADD_REVOKED =
  "The calling session is no longer current; no tasks were added to the execution group.";
/** #682: fixed refusal when a guarded SubtasksInspect caller was revoked before a checkpoint backfill update. */
export const EFFECT_GUARD_INSPECT_REVOKED =
  "The calling session is no longer current; inspection stopped before any further checkpoint backfill was recorded.";
/** #682: fixed refusal when a guarded SubtasksContinue caller was revoked before its continuation was admitted. */
export const EFFECT_GUARD_CONTINUE_REVOKED =
  "The calling session is no longer current; the continuation was not admitted and the task was not queued.";
/** #682: fixed refusal when a guarded SubtasksSteer caller was revoked before its steering was recorded. */
export const EFFECT_GUARD_STEER_REVOKED =
  "The calling session is no longer current; no steering was recorded or sent.";
/** #682: fixed refusal when a guarded SubtasksInterrupt caller was revoked before its command was recorded. */
export const EFFECT_GUARD_INTERRUPT_REVOKED =
  "The calling session is no longer current; no interrupt was recorded or delivered.";
/**
 * #682: fixed refusal when a guarded interrupt_with_merge caller was revoked
 * after its interrupt settled and before the separate merge was requested.
 */
export const EFFECT_GUARD_INTERRUPT_MERGE_REVOKED =
  "The calling session is no longer current; the interrupt settled, but the separate merge was not requested and nothing was merged.";
/** #682: fixed refusal when a guarded SubtasksForceMerge caller was revoked before the merge entered the source workspace. */
export const EFFECT_GUARD_FORCE_MERGE_REVOKED =
  "The calling session is no longer current; the force-merge stopped before entering the source workspace, so no checkpoint landed and the main workspace is unchanged.";
/** #682: fixed refusal when a guarded SubtasksMarkClean caller was revoked before its validated clearance was committed. */
export const EFFECT_GUARD_MARK_CLEAN_REVOKED =
  "The calling session is no longer current; no conflict gate or task was changed.";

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

function effectGuardCurrent(guard: ControllerEffectGuard | undefined): boolean {
  if (guard === undefined) return true;
  try {
    return guard.signal?.aborted !== true && guard.isCurrent() === true;
  } catch {
    return false;
  }
}

function requireEffectGuard(guard: ControllerEffectGuard | undefined, refusal: string): void {
  if (!effectGuardCurrent(guard)) throw new Error(refusal);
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
export function taskOwnsUnsettledWork(
  task: {
    state: BackgroundTaskRecord["state"];
    generation?: number;
    waveRoot?: string;
    bundle?: { operationId?: string } | undefined;
    inplaceResult?: { operationRecord?: string } | undefined;
  },
  hasRuntime: boolean,
  hasForceMerge: boolean,
): boolean {
  if (isActiveTaskState(task.state)) return true;
  if (hasRuntime) return true;
  if (hasForceMerge) return true;
  return !isArchivableTaskState(task.state) && Boolean(
    task.bundle?.operationId
    || task.waveRoot
    || task.inplaceResult?.operationRecord
    || (task.generation ?? 0) > 0,
  );
}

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
  private readonly runtimes = new Map<string, RuntimeTaskHandle>();
  private readonly pendingForceMerges = new Map<string, PendingForceMerge>();
  /** Reserve command admission before recovery's first await, including bundle adoption. */
  private readonly continuationAdmissions = new Set<string>();
  private readonly saveTails = new Map<string, Promise<void>>();
  // A single flush can deliver several callers' commands, including a command
  // enqueued while another caller awaited its adapter. Correlate by identity.
  private readonly steerWarnings = new WeakMap<BackgroundCommandRecord, string>();
  private readonly steeringTails = new Map<string, Promise<void>>();
  private readonly archivedTasks = new Map<string, { updatedAt: string; integritySha256: string; executionId?: string; legacy?: boolean }>();
  /**
   * Finding 15: authenticated membership handles for legacy settled stubs that
   * are archive-only (evicted from a legacy manifest or covered by the durable
   * membership index). Entries are scoped per execution so a copied or
   * colliding archive can never authenticate an old handle in another group.
   */
  private readonly legacyArchiveHandles = new Map<string, {
    entries: Map<string, { integritySha256: string; updatedAt: string }>;
    /** True once the membership index covering these handles is durably written. */
    persisted: boolean;
  }>();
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
   * group/task records, runtimes and leases, save/steering tails, command
   * transitions, gate installation, checkpoints, force-merge/markClean —
   * stays in this controller; each capability is a live projection.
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
  private pool: ExecutorPoolScheduler;
  private active = 0;
  /**
   * #673: worker leases held for a task that has not launched yet, by a call
   * that chose a model or by dispatch. Each also counts against the session
   * worker limit, so neither can take the other's slot across an await.
   */
  private readonly workerReservations = new Set<ExecutorPoolLease>();
  /** The attached tasks that chose a model, with their leases; dispatch leaves them alone. */
  private readonly reservedLaunches = new Map<string, ExecutorPoolLease>();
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
  /** Serializes markClean calls (see markClean). */
  private markCleanTail: Promise<void> = Promise.resolve();
  /** Gate changes of markClean commits currently in flight (see OwnerGateChanges). */
  private readonly activeClearances = new Set<OwnerGateChanges>();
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
  private readonly restoringGateChanges = new Set<OwnerGateChanges>();
  private readonly restoringGateGroupRoots = new Map<string, string>();
  private readonly restoreGateReservations = new Map<string, () => void>();
  /**
   * #781: distinct same-root conflict gates this owner holds but the
   * one-gate-per-root store could not install. They are an owner-specific hold,
   * not a second ledger: each keeps blocking its own task and group, refuses a
   * markClean that would release its source root, and is dropped when this owner
   * detaches. Nothing here withholds a tool or the catalog.
   */
  private readonly restoreOmittedSiblingGates = new Map<string, BackgroundConflictGate>();
  private pumping = false;
  private pumpRequested = false;
  /** Exact restore whose final pump may be requested behind an active pass. */
  private pumpRequestedRestore?: symbol;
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
   * unresolved-marker/sidecar validation live in ./conflict-gate-store; this
   * controller keeps the lifecycle orchestration (transitions, saves,
   * notifications, force-merge) and sequences the store.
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
    this.pool = new ExecutorPoolScheduler(resolvedWorkerResources(input.config));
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
      gateForTask: (executionId, taskId) => this.gateForTask(executionId, taskId),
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
        pool: () => this.pool,
        acquireAfterRoute: (current, routeOf, signal) => this.pool.acquireAfterRoute(current, routeOf, signal),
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
      live: { runtime: (taskId) => this.runtimes.get(taskId) },
      gates: {
        install: (gate) => this.setConflictGate(gate),
        gateForTask: (executionId, taskId) => this.gateForTask(executionId, taskId),
        criticalPrompt: (gate) => this.criticalPrompt(gate),
      },
      bookkeeping: { tolerate: (task, step, run, outcome) => this.completeLandedBookkeeping(task, step, run, outcome) },
    };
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
      isRuntimeActive: (taskId) => this.runtimes.has(taskId),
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
    this.pool.reconfigure(resolvedWorkerResources(this.input.config));
    void this.pump();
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

      for (const taskId of this.runtimes.keys()) inventory.unresolvedTaskIds.add(taskId);
      for (const taskId of this.pendingForceMerges.keys()) inventory.unresolvedTaskIds.add(taskId);
      for (const taskId of this.continuationAdmissions) inventory.unresolvedTaskIds.add(taskId);
      for (const group of this.groups.values()) {
        for (const task of group.tasks) {
          // A persisted non-queued active state without its runtime map is a
          // lost liveness owner, not evidence that execution stopped.
          if (task.state !== "queued" && isActiveTaskState(task.state) && !this.runtimes.has(task.taskId)) {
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
  private async readCensusOperation(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    associationRevision?: number,
  ): Promise<CensusOperationEvidence> {
    const expectedWaveRoot = task.waveRoot ?? task.bundle?.waveRoot;
    let artifactDir: string;
    if (expectedWaveRoot) {
      const waveRoot = await realpath(resolve(expectedWaveRoot));
      if (task.waveRoot && await realpath(resolve(task.waveRoot)) !== waveRoot) {
        throw new Error("Task wave root changed during census.");
      }
      if (task.bundle && await realpath(resolve(task.bundle.waveRoot)) !== waveRoot) {
        throw new Error("Task bundle wave root does not match its retained task.");
      }
      artifactDir = join(waveRoot, "artifacts", task.taskId);
    } else if (isInPlaceKind(group.kind)) {
      artifactDir = join(group.root, "artifacts", task.taskId);
    } else {
      throw new Error("Started task has no exact operation root.");
    }
    const resolvedArtifactDir = await realpath(artifactDir);
    if (resolvedArtifactDir !== resolve(artifactDir)) throw new Error("Operation artifact directory is redirected.");
    const expectedRecordPath = operationRecordPath(resolvedArtifactDir);
    if (task.inplaceResult?.operationRecord
      && resolve(task.inplaceResult.operationRecord) !== resolve(expectedRecordPath)) {
      throw new Error("In-place operation record is outside its exact task artifact directory.");
    }
    const operation = await readOperationRecord(expectedRecordPath);
    if (operation.taskId !== task.taskId
      || operation.operationId !== `${operation.waveId}/${task.taskId}`
      || await realpath(operation.artifactDir) !== resolvedArtifactDir) {
      throw new Error("Operation record identity does not match the retained task.");
    }
    if (task.bundle && (!Number.isSafeInteger(task.bundle.expectedRevision)
      || task.bundle.expectedRevision < 0
      || operation.operationId !== task.bundle.operationId
      || operation.waveId !== task.bundle.waveId
      || operation.revision < task.bundle.expectedRevision)) {
      throw new Error("Operation record does not match the retained recovery bundle.");
    }
    if (associationRevision !== undefined && operation.revision < associationRevision) {
      throw new Error("Operation record predates a retained association revision.");
    }
    if (!Number.isSafeInteger(operation.revision) || operation.revision < 0
      || !validRetiredOperationOwner(operation.owner)) {
      throw new Error("Operation revision or owner lease evidence is incomplete or malformed.");
    }
    return { status: operationOwnershipStatus(operation).status };
  }

  /**
   * Exact old-controller census. It only reads validated manifests, archives,
   * and operation ownership metadata; no restore/adoption/save/pump/notify or
   * task-state transition is reachable from this path.
   *
   * The two channels are INDEPENDENT. Ownership is the full historical census
   * union and stays exactly as conservative as before: a historical roster that
   * was never authoritative, an unreadable historical root, an unmatched bundle,
   * or an unresolved admission keeps cleanup ownership unknown. The retired
   * ACTIVITY-INTENT channel is a channel-specific view over the same sealed
   * retained inventory (same validators, no second inventory and no stored
   * mirror): it is computed from this exact owner's LOCALLY established runtime
   * evidence and unresolved lifecycle guards only, so historical ownership
   * incompleteness can neither poison nor block it. `mode: "intent"` is the
   * forced current-source query: unavailable historical ownership IO cannot
   * delay the actual current activity answer.
   */
  private async reconcileRetiredActivity(
    retained: RetiredOwnedActivityTokens,
    mode: "both" | "intent" = "both",
  ): Promise<RetiredOwnedActivityReconciliation> {
    const inventory = this.retiredCensus;
    if (!inventory || this.detaching > 0 || !inventory.detachComplete
      || inventory.detachedRevision !== this.censusRevision) return {};
    // Snapshot the exact sealed generation BEFORE the first await. The intent
    // census is asynchronous, so a late post-detach admission/state mutation
    // (for example a start admission that bumped the controller revision but has
    // not acquired its token yet) must invalidate this whole read — including
    // the intent-only and non-authoritative early returns. A stale read can
    // therefore never publish a false zero. The same original snapshot fences
    // the ownership census below; it is never re-based after an await.
    const generation = this.censusRevision;
    const inventoryRevision = inventory.revision;
    const sealed = (): boolean => this.censusRevision === generation
      && this.detaching === 0
      && inventory.detachComplete
      && inventory.detachedRevision === generation
      && inventory.revision === inventoryRevision
      && this.retiredCensus === inventory;
    // A legacy pre-intent incarnation has no activity history to prove; it stays
    // unknown and only its ownership channel is censused.
    const intent = retained.intent === undefined
      ? undefined
      : await this.runRetiredIntentCensus(inventory, retained.intent);
    if (intent === RETIRED_ACTIVITY_CENSUS_DISCARDED || !sealed()) {
      return RETIRED_ACTIVITY_CENSUS_DISCARDED;
    }
    if (mode === "intent" || !inventory.authoritative) {
      // Missing historical completeness is an ownership-only failure. The
      // independent intent channel still answers when the exact owner proves it.
      return intent === undefined ? {} : {
        // The registry may wait for other retired owners before consuming this
        // result; revalidate the exact seal when the channel is read so a late
        // post-detach admission can never turn this proof into a stale zero.
        get intent() {
          return sealed() ? intent : { complete: false as const };
        },
      };
    }
    let ownershipComplete = inventory.ownershipComplete;
    const ownershipTokens = new Set(retained.ownership);
    const releasedOwnership = new Set<string>();
    const rowsByTaskId = new Map<string, CensusTaskOwner[]>();
    const associationRevisions = new Map<string, number>();

    const addRow = (taskId: string, row: CensusTaskOwner): void => {
      const rows = rowsByTaskId.get(taskId) ?? [];
      rows.push(row);
      rowsByTaskId.set(taskId, rows);
    };
    for (const expected of inventory.roots.values()) {
      try {
        if (expected.invalid || !expected.sessionCwd) throw new Error("Retained execution root has ambiguous identity.");
        const restored = await readGroup(expected.root);
        const group = restored.group;
        if (resolve(group.root) !== resolve(expected.root)
          || (expected.executionId && expected.executionId !== group.executionId)
          || resolve(this.sessionCwdOf(group)) !== resolve(expected.sessionCwd)) {
          throw new Error("Retained execution root identity changed.");
        }
        const inlineIds = new Set(group.tasks.map((task) => task.taskId));
        for (const task of group.tasks) addRow(task.taskId, { group, task });
        for (const [taskId, archive] of restored.legacyArchives) {
          if (!inlineIds.has(taskId)) addRow(taskId, {
            group,
            archived: true,
            archiveIntegritySha256: archive.archiveIntegritySha256,
          });
        }
      } catch {
        ownershipComplete = false;
      }
    }

    const duplicateIdentity = [...rowsByTaskId.values()].some((rows) => rows.length !== 1);
    if (duplicateIdentity) {
      // Task ids are source tokens; duplicate logical records cannot be
      // collapsed into a Set without losing an owned unit.
      ownershipComplete = false;
    }

    const loadRow = async (taskId: string, row: CensusTaskOwner): Promise<BackgroundTaskRecord> => {
      if (row.task) return row.task;
      const task = await readOwnedTaskArchive(row.group.root, taskId, {
        executionId: row.group.executionId,
        archiveIntegritySha256: row.archiveIntegritySha256,
      });
      if (!task) throw new Error("Authenticated retained task archive is missing.");
      row.task = task;
      return task;
    };

    for (const bundle of inventory.bundles.values()) {
      try {
        const rows = rowsByTaskId.get(bundle.taskId);
        if (!rows || rows.length !== 1) throw new Error("Recovery bundle has no unique retained task.");
        const task = await loadRow(bundle.taskId, rows[0]!);
        if (!Number.isSafeInteger(bundle.expectedRevision) || bundle.expectedRevision < 0) {
          throw new Error("Recovery bundle revision is invalid.");
        }
        associationRevisions.set(bundle.taskId, Math.max(associationRevisions.get(bundle.taskId) ?? 0, bundle.expectedRevision));
        if (!task.bundle
          || task.bundle.taskId !== bundle.taskId
          || task.bundle.operationId !== bundle.operationId
          || task.bundle.waveId !== bundle.waveId
          || resolve(task.bundle.waveRoot) !== resolve(bundle.waveRoot)) {
          throw new Error("Recovery bundle does not match its exact retained task.");
        }
      } catch {
        ownershipComplete = false;
      }
    }
    for (const waveRoot of inventory.waveRoots) {
      let matched = false;
      for (const rows of rowsByTaskId.values()) {
        if (rows.length !== 1) continue;
        const row = rows[0]!;
        if (row.task?.waveRoot && resolve(row.task.waveRoot) === resolve(waveRoot)) matched = true;
        if (row.task?.bundle?.waveRoot && resolve(row.task.bundle.waveRoot) === resolve(waveRoot)) matched = true;
      }
      if (!matched) {
        ownershipComplete = false;
      }
    }

    // Each retained ownership token must resolve to exactly one inline task or
    // an authenticated archive; otherwise it remains positive and unknown. The
    // independent intent channel validates its own retained tokens.
    for (const token of retained.ownership) {
      const rows = rowsByTaskId.get(token);
      if (!rows || rows.length !== 1) {
        ownershipComplete = false;
        continue;
      }
      if (!rows[0]!.task) {
        try {
          await loadRow(token, rows[0]!);
        } catch {
          ownershipComplete = false;
        }
      }
    }

    for (const [taskId, rows] of rowsByTaskId) {
      if (rows.length !== 1) continue;
      const row = rows[0]!;
      let task: BackgroundTaskRecord;
      try {
        task = await loadRow(taskId, row);
      } catch {
        ownershipComplete = false;
        continue;
      }
      if (task.taskId !== taskId) {
        ownershipComplete = false;
        continue;
      }
      if (inventory.unresolvedAll || inventory.unresolvedTaskIds.has(taskId)) {
        ownershipComplete = false;
        continue;
      }
      let operationStatus: CensusOperationEvidence["status"] | undefined;
      const needsOperation = Boolean(task.bundle || task.waveRoot || task.inplaceResult?.operationRecord || (task.generation ?? 0) > 0);
      if (needsOperation) {
        try {
          operationStatus = (await this.readCensusOperation(row.group, task, associationRevisions.get(taskId))).status;
        } catch {
          ownershipComplete = false;
          continue;
        }
        if (operationStatus === "uncertain") {
          ownershipComplete = false;
          continue;
        }
      }
      if (isArchivableTaskState(task.state)) {
        if (operationStatus === "live") {
          ownershipComplete = false;
          continue;
        }
        if (ownershipTokens.delete(taskId)) releasedOwnership.add(taskId);
        continue;
      }

      if (taskOwnsUnsettledWork(task, false, false)) ownershipTokens.add(taskId);
      else if (ownershipTokens.delete(taskId)) releasedOwnership.add(taskId);
    }

    if (this.censusRevision !== generation || inventory.revision !== inventoryRevision
      || this.retiredCensus !== inventory) return RETIRED_ACTIVITY_CENSUS_DISCARDED;

    const ownership = ownershipComplete
      ? { complete: true as const, tokens: [...ownershipTokens], released: [...releasedOwnership] }
      : { complete: false as const };
    return {
      ownership,
      // Normal retired reconciliation can stay pending on another owner's read
      // after this census finished; the channel is revalidated against the
      // exact seal when the registry consumes it (ownership is unchanged).
      get intent() {
        if (intent === undefined) return undefined;
        return sealed() ? intent : { complete: false as const };
      },
    };
  }

  /**
   * Channel-specific CURRENT-runtime intent view over the sealed retained
   * inventory. Only this exact old owner's locally established evidence is
   * consulted: roots it established an execution identity for (its own groups
   * and active-task index), the unresolved runtime/force-merge/continuation/
   * admission guards it sealed with, and the durable task/operation records of
   * those local roots. Historical-only references (claimed roots without a
   * local identity, foreign bundles/wave roots, settled archives) are cleanup
   * ownership evidence and are never replayed as current activity, so a sealed
   * owner with no actual work proves a truthful zero even when the historical
   * roster was uninitialized, non-authoritative, or unreadable.
   *
   * A local root that cannot be authenticated, a local task whose operation
   * liveness cannot be established, an unresolved runtime/force-merge owner, or
   * an admission without stable identity keeps the channel incomplete
   * (unknown, never zero). Retained positive tokens must be re-proved by this
   * same local evidence or released by its own settled record; an unaccounted
   * retained token also stays unknown. A recovery/adoption that is still in
   * flight when the detach seals cannot add a new retained local root (its own
   * detach/epoch guard refuses it), and one that completes after the seal
   * invalidates this census through the retained generation fence; an admitted
   * task is visible in the durable record of its already-retained local root.
   */
  private async runRetiredIntentCensus(
    inventory: RetiredExecutionCensusInventory,
    retainedIntent: readonly string[],
  ): Promise<RetiredOwnedActivityChannel | typeof RETIRED_ACTIVITY_CENSUS_DISCARDED> {
    if (inventory.unresolvedAll || inventory.unresolvedTaskIds.size > 0) return { complete: false };
    const generation = this.censusRevision;
    const inventoryRevision = inventory.revision;
    let complete = true;
    const rowsByTaskId = new Map<string, CensusTaskOwner>();
    const associationRevisions = new Map<string, number>();
    const executionIds = new Set<string>();
    for (const expected of inventory.roots.values()) {
      // A root without a locally established execution identity is historical
      // ownership evidence only: it can neither prove nor poison activity.
      if (expected.executionId === undefined) continue;
      try {
        if (expected.invalid || expected.sessionCwd === undefined) {
          throw new Error("Retained local execution root has ambiguous identity.");
        }
        const { group } = await readGroup(expected.root);
        if (resolve(group.root) !== resolve(expected.root)
          || group.executionId !== expected.executionId
          || resolve(this.sessionCwdOf(group)) !== resolve(expected.sessionCwd)
          || executionIds.has(group.executionId)) {
          throw new Error("Retained local execution root identity changed.");
        }
        executionIds.add(group.executionId);
        // Inline members only: evicted archives are settled handles and cannot
        // be current activity.
        for (const task of group.tasks) {
          if (rowsByTaskId.has(task.taskId)) throw new Error("Retained local task identity is duplicated.");
          rowsByTaskId.set(task.taskId, { group, task });
        }
      } catch {
        complete = false;
      }
    }
    // A locally owned recovery bundle is exact old-owner evidence for its
    // task's operation revision; historical bundles are cleanup-only.
    for (const bundle of inventory.bundles.values()) {
      const row = rowsByTaskId.get(bundle.taskId);
      if (!row?.task) continue;
      try {
        if (!Number.isSafeInteger(bundle.expectedRevision) || bundle.expectedRevision < 0) {
          throw new Error("Recovery bundle revision is invalid.");
        }
        associationRevisions.set(bundle.taskId, Math.max(associationRevisions.get(bundle.taskId) ?? 0, bundle.expectedRevision));
        if (!row.task.bundle
          || row.task.bundle.taskId !== bundle.taskId
          || row.task.bundle.operationId !== bundle.operationId
          || row.task.bundle.waveId !== bundle.waveId
          || resolve(row.task.bundle.waveRoot) !== resolve(bundle.waveRoot)) {
          throw new Error("Recovery bundle does not match its exact retained task.");
        }
      } catch {
        complete = false;
      }
    }
    const tokens = new Set<string>();
    for (const [taskId, row] of rowsByTaskId) {
      const task = row.task;
      if (!task || task.taskId !== taskId) {
        complete = false;
        continue;
      }
      let operationStatus: CensusOperationEvidence["status"] | undefined;
      const needsOperation = Boolean(task.bundle || task.waveRoot || task.inplaceResult?.operationRecord || (task.generation ?? 0) > 0);
      if (needsOperation) {
        try {
          operationStatus = (await this.readCensusOperation(row.group, task, associationRevisions.get(taskId))).status;
        } catch {
          complete = false;
          continue;
        }
        if (operationStatus === "uncertain") {
          complete = false;
          continue;
        }
      }
      if (isArchivableTaskState(task.state)) {
        // A live writer on a settled record keeps activity unknown; a released
        // or dead one is a proven stop.
        if (operationStatus === "live") complete = false;
        continue;
      }
      if (task.state === "queued" && operationStatus !== "live" && operationStatus !== "uncertain") {
        tokens.add(taskId); // queued logical work is intent, not a resumed process
        continue;
      }
      if (!isActiveTaskState(task.state)
        && (!needsOperation || operationStatus === "released" || operationStatus === "dead")) continue;
      // Durable active state alone is not runtime evidence, and a retained live
      // owner is not proof of a stop: unknown, never zero.
      complete = false;
    }
    const released = new Set<string>();
    for (const prior of retainedIntent) {
      if (tokens.has(prior)) continue;
      if (!rowsByTaskId.has(prior)) {
        // An unaccounted retained positive cannot be cleared by local emptiness.
        complete = false;
        continue;
      }
      // An inconsistent local row already made this channel incomplete above,
      // so a released proof is only ever published for a proven local record.
      released.add(prior);
    }

    if (this.censusRevision !== generation || inventory.revision !== inventoryRevision
      || this.retiredCensus !== inventory) return RETIRED_ACTIVITY_CENSUS_DISCARDED;
    return complete
      ? { complete: true, tokens: [...tokens], released: [...released] }
      : { complete: false };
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
      || this.saveTails.size > 0) return;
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
    const runtimeIds = new Set(this.runtimes.keys());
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
        || this.saveTails.size !== 0) return false;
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
    for (const taskId of this.pendingForceMerges.keys()) {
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
        const { group } = await readGroup(expected.root);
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
        const restored = await readGroup(group.root);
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
        for (const taskId of restored.legacyArchives.keys()) {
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
        for (const [key, archive] of this.archivedTasks) {
          if (archive.executionId !== executionId && !key.startsWith(`${executionId}:`)) continue;
          const taskId = key.slice(executionId.length + 1);
          if (taskId.length === 0) throw new Error("Current archive handle is malformed.");
          liveIds.add(taskId);
        }
        for (const taskId of this.legacyArchiveHandles.get(executionId)?.entries.keys() ?? []) liveIds.add(taskId);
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
        || this.continuationAdmissions.size > 0 || this.saveTails.size > 0);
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
    const ownerRestore = Symbol("owner-restore");
    this.activeOwnerRestore = ownerRestore;
    // #781: what this walk positively established about each claimed reference.
    // The classification itself is one shared rule (./restore-reconciliation)
    // computed once the walk settled, so Pi and a hosted native owner restore
    // cannot diverge about what counts as collected work.
    const evidence: RestoreWalkEvidence = {
      groupOutcomes: new Map(),
      groupSaveFailures: new Map(),
      bundleAdoptionFailures: new Map(),
      normalizedClaimants: [],
      clearedGateIdentities: new Set(),
      taskRecoveryFailures: new Map(),
    };
    // #682: temporary coordinator holds (one per resolved root) keep each
    // incoming gate's root blocked across the owner handoff. They are shared
    // by overlapping restores and released when the current handoff settles:
    // the newest restore exits (after installing its gates, or on failure),
    // or a standalone detach supersedes it.
    try {
      await this.restoreAdmitted(associations, options, notify, this.restoreGateReservations, evidence, ownerRestore);
      // #781: validate the published classification at the outer boundary too:
      // it can be settled, then superseded while it crosses the remaining
      // awaits before this call returns. A result from another generation is
      // never handed to the consumer.
      const settled = evidence.result;
      return settled !== undefined
        && this.activeOwnerRestore === ownerRestore
        && this.detachEpoch === settled.epoch
        && this.detaching === 0
        && !this.shuttingDown
        ? settled.value
        : supersededExecutionRestore(associations);
    } finally {
      this.activityRestores -= 1;
      this.finishOwnerRestore(ownerRestore);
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
   * #781: run the shared restore classification for `evidence` while this
   * restore is still the current owner handoff, and only publish its result if
   * nothing superseded the restore across the classification's own awaits.
   * Otherwise the walk's generation is reported superseded with the incoming
   * record unchanged, so a host can never persist a decision proven against a
   * snapshot another owner already replaced.
   */
  private async reconcileRestore(
    associations: ExecutionAssociationsSnapshot,
    evidence: RestoreWalkEvidence,
    ownerRestore: symbol,
    restoreEpoch: number,
    gatedTaskIds: ReadonlySet<string>,
  ): Promise<void> {
    await this.input.faults?.restoreReconciling?.({ kind: "restore" });
    const result = await reconcileExecutionRestore(associations, this.associations(), {
      groupOutcomes: evidence.groupOutcomes,
      groupSaveFailures: evidence.groupSaveFailures,
      bundleAdoptionFailures: evidence.bundleAdoptionFailures,
      clearedGateIdentities: evidence.clearedGateIdentities,
      collapsedGateRoots: collapsedConflictGateRoots(associations),
      taskRecoveryFailures: evidence.taskRecoveryFailures,
    }, this.restoreLiveState(gatedTaskIds, evidence.normalizedClaimants));
    // The classification awaited. A detach, shutdown, or newer restore that
    // took over in the meantime invalidates it entirely.
    if (this.shuttingDown || this.detaching > 0 || this.detachEpoch !== restoreEpoch || this.activeOwnerRestore !== ownerRestore) return;
    evidence.result = { epoch: restoreEpoch, value: result };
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
    reservations: Map<string, () => void>,
    evidence: RestoreWalkEvidence,
    ownerRestore: symbol,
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
    // #25 multi-target: the persisted outstanding gates this restore installs
    // (one per source root; legacy single-gate snapshots fall back to
    // conflictGate), keyed by resolved root.
    const incoming = new Map((associations.conflictGates
      ?? (associations.conflictGate ? [associations.conflictGate] : []))
      .map((persisted) => [resolve(persisted.sourceRoot), persisted as BackgroundConflictGate] as const));
    // #682: reserve every incoming root BEFORE the initial detach releases the
    // prior owner's gates, so a coordinator waiter queued on that root cannot
    // enter during the awaits before the incoming gate is installed.
    const reserve = (key: string): void => {
      if (!reservations.has(key)) reservations.set(key, this.conflictGates.reserve(key, "Conflict gate restore in progress."));
    };
    for (const key of incoming.keys()) reserve(key);
    // #682: crossed operations still in flight now (and drained by the
    // initial detach) can create or clear a gate for an execution group this
    // restore reattaches after the incoming snapshot was taken — before or
    // during the drain. Their exact gate records are reconciled with the
    // snapshot just before the store is cleared, so a drained conflict is not
    // dropped and a drained clearance is not resurrected. A different gate the
    // snapshot itself supplies for that root is never overwritten.
    const inFlight: OwnerGateChanges[] = [
      ...[...this.pendingForceMerges.values()]
        .filter((pending) => pending.acquired && pending.gateChanges !== undefined)
        .map((pending) => pending.gateChanges),
      ...this.activeClearances,
    ];
    for (const changes of inFlight) this.restoringGateChanges.add(changes);
    for (const group of this.groups.values()) {
      this.restoringGateGroupRoots.set(group.executionId, resolve(group.root));
    }
    const restoredRoots = new Set((associations.groupRoots ?? []).map((root) => resolve(root)));
    const persistedGates = persistedConflictGates(associations);
    const persistedGateIdentities = new Set(persistedGates.map(executionGateIdentity));
    // Operations whose dead bundle reference was normalized off a settled task
    // by this walk; accounted for in the adoption pass below.
    const normalizedOperations = new Set<string>();
    const initialDetach = this.detachOwner(() => {
      // Group identity comes from the roots recorded when each overlapping
      // restore began: an earlier restore may already have cleared the live
      // groups and store this finalizer would otherwise consult.
      const reattached = (gate: BackgroundConflictGate): boolean => {
        const root = this.restoringGateGroupRoots.get(gate.executionId);
        return root !== undefined && restoredRoots.has(root);
      };
      const cleared = new Set<BackgroundConflictGate>();
      for (const changes of this.restoringGateChanges) {
        for (const gate of changes.cleared) {
          cleared.add(gate);
          // #781: this session durably cleared this exact gate, which is
          // positive evidence for reconciliation (unlike an unexplained
          // absence). Identity, never source root: a same-root sibling the
          // snapshot also carries was not cleared and stays required. The
          // cleared record is still never adopted or removed.
          const identity = executionGateIdentity(gate);
          if (persistedGateIdentities.has(identity)) evidence.clearedGateIdentities.add(identity);
        }
      }
      // Rebuild the per-root selection from the gates that are still required.
      // A cleared gate must not delete its root's whole entry: the store holds
      // one gate per root, so the last still-required sibling is installed in
      // its place rather than leaving the root unblocked.
      incoming.clear();
      for (const gate of persistedGates) {
        const identity = executionGateIdentity(gate);
        if (evidence.clearedGateIdentities.has(identity)) continue;
        const key = resolve(gate.sourceRoot);
        incoming.set(key, gate as BackgroundConflictGate);
        reserve(key);
      }
      const current = new Map(this.conflictGates.entries().map(({ key, gate }) => [key, gate] as const));
      for (const changes of this.restoringGateChanges) {
        for (const gate of changes.created) {
          const key = resolve(gate.sourceRoot);
          // The incoming snapshot wins when it supplies its own gate for the
          // root; a created gate that was later cleared, or superseded by a
          // different live gate, is never carried.
          if (!reattached(gate) || cleared.has(gate) || incoming.has(key)) continue;
          const live = current.get(key);
          if (live !== undefined && !isDeepStrictEqual(live, gate)) continue;
          incoming.set(key, gate);
          reserve(key);
        }
      }
      // #781: the store keeps one gate per source root, so a record carrying
      // two distinct gates for one root can install only one. Every still
      // required gate the selection does not carry stays an owner-specific hold
      // — reported by the shared result, blocking its task and group, and
      // refusing a clearance that would silently unblock its root.
      // This restore replaced the attached owner, so the outgoing owner's holds
      // are dropped wholesale rather than merged: a sibling an earlier owner
      // held must never make this owner's clearance refuse on that owner's task.
      this.restoreOmittedSiblingGates.clear();
      for (const gate of persistedGates) {
        const identity = executionGateIdentity(gate);
        if (evidence.clearedGateIdentities.has(identity)) continue;
        const installed = incoming.get(resolve(gate.sourceRoot));
        if (installed !== undefined && executionGateIdentity(installed) === identity) continue;
        this.restoreOmittedSiblingGates.set(identity, gate as BackgroundConflictGate);
      }
    });
    const restoreEpoch = this.detachEpoch;
    await initialDetach;
    // A detach superseding this restore must win: never reattach a group (or
    // register a save tail) after a later detach completed its quiescence.
    const restoreIsCurrent = () =>
      !this.shuttingDown && this.detaching === 0 && this.detachEpoch === restoreEpoch
      && this.activeOwnerRestore === ownerRestore;
    if (!restoreIsCurrent()) return;
    // #781: a settled task still blocked by a conflict gate — one this snapshot
    // carries (they are installed later in this walk) or one already live —
    // keeps its wave and bundle references, exactly as artifact cleanup defers
    // it. Task identity is the gate's own durable record, so no second ledger.
    // Derived from the post-drain selection, so a gate created during the drain
    // protects its task and a drained clearance does not unblock a sibling.
    const gatedTaskIds = requiredRestoreGateTaskIds(associations, [...incoming.values()], evidence.clearedGateIdentities);
    if (this.retiredCensus) {
      this.retiredCensus.detachComplete = false;
      this.retiredCensus.detachedRevision = undefined;
    }
    this.censusRevision += 1;
    const roots = associations.groupRoots ?? [];
    // A roster that is entirely ABSENT is not an authoritative empty owned set:
    // such a snapshot cannot prove this session owned no execution groups, so
    // cleanup ownership stays fail-closed. This is the ownership channel only —
    // current-runtime activity is derived from work this runtime actually
    // admitted or resumed, so the same snapshot remains a truthful idle zero
    // there (see runCurrentActivityCensus).
    const associationRosterAbsent = !Array.isArray(associations.groupRoots)
      || !Array.isArray(associations.bundles)
      || !Array.isArray(associations.waveRoots);
    let restoreAccounted = !associationRosterAbsent;
    // Activity completeness is tracked SEPARATELY from ownership recovery: a
    // task record that was read has an observed state (so its activity is
    // known), even when its retained cleanup association could not be
    // recovered and ownership must stay unknown. Current-runtime work starts
    // complete: nothing was admitted or resumed yet, so a restore that attaches
    // no live group is a known zero. Only a still-live in-memory group whose
    // durable record this restore could not reauthenticate keeps it unknown.
    let restoreActivityAccounted = true;
    let durabilityNoticeFailed = false;
    let durabilityNoticeError: unknown;
    for (const root of roots) {
      if (!restoreIsCurrent()) return;
      let durabilityFailure: unknown;
      let durabilityFailed = false;
      let groupForDurabilityNotice: BackgroundExecutionGroup | undefined;
      try {
        const restored = await readGroup(root);
        if (!restoreIsCurrent()) return;
        const group = restored.group;
        bindApplicationSession(group, this.input.applicationSession);
        // #25: session identity is anchored to the parent session's directory
        // at creation time, independently of the selected execution target.
        if (resolve(this.sessionCwdOf(group)) !== resolve(this.input.cwd())) {
          throw new Error(`execution session cwd ${this.sessionCwdOf(group)} does not match ${resolve(this.input.cwd())}`);
        }
        // Finding 15: seed archive-reuse metadata only for tasks that restored
        // inline (the bounded recent settled window); evicted settled tasks
        // stay archive-only and are recovered lazily per exact task handle, so
        // restore never eagerly hydrates every historical archive. Legacy
        // (version-1) archives are flagged for one-time migration on their
        // next archive write and authenticated via their manifest-covered
        // hashes until then.
        const inlineTaskIds = new Set(group.tasks.map((task) => task.taskId));
        for (const [taskId, archive] of restored.archives) {
          if (inlineTaskIds.has(taskId)) {
            this.archivedTasks.set(this.archiveHandleKey(group.executionId, taskId), {
              updatedAt: archive.updatedAt,
              integritySha256: archive.integritySha256,
              executionId: group.executionId,
              legacy: archive.legacy === true,
            });
          }
        }
        // Legacy evicted stubs (and any durable membership index from a prior
        // compaction) authenticate exact historical handles for this group.
        const legacyHandles = new Map<string, { integritySha256: string; updatedAt: string }>();
        for (const [taskId, entry] of restored.legacyArchives) {
          legacyHandles.set(taskId, { integritySha256: entry.archiveIntegritySha256, updatedAt: entry.updatedAt });
        }
        if (restored.archiveIndex) {
          for (const [taskId, entry] of Object.entries(restored.archiveIndex.entries)) {
            if (!legacyHandles.has(taskId)) legacyHandles.set(taskId, { integritySha256: entry.archiveIntegritySha256, updatedAt: entry.updatedAt });
          }
        }
        if (legacyHandles.size > 0) {
          // Review pass 3: the handles are durably persisted (no rewrite on
          // the next save) exactly when they match the durable membership
          // index restored above — comparing ids, hashes, and timestamps, not
          // just counts, so any divergence still forces a rewrite.
          const durableEntries = restored.archiveIndex?.entries;
          const alreadyPersisted = durableEntries !== undefined
            && legacyHandles.size === Object.keys(durableEntries).length
            && [...legacyHandles].every(([taskId, entry]) => {
              const durable = durableEntries[taskId];
              return durable?.archiveIntegritySha256 === entry.integritySha256
                && durable.updatedAt === entry.updatedAt;
            });
          this.legacyArchiveHandles.set(group.executionId, {
            entries: legacyHandles,
            // Handles sourced from the durable index are already persisted;
            // manifest-evicted legacy stubs still need their index write.
            persisted: alreadyPersisted,
          });
        }
        for (const task of group.tasks) {
          const savedState = task.state;
          excludeDowntime(task, group.updatedAt);
          // #781: a non-settled task that names a durable recovery path must
          // still have that path. Execute work keeps its existing full
          // re-authentication; research work has no execute-wave checkpoint
          // policy, so its recorded anchors are re-authenticated with the
          // research verifier rather than imposing execute rules on it.
          // A pending continuation is not a fresh task, even if both of its
          // top-level recovery anchors are missing from the restored record:
          // the dispatcher selects the continuation runner from the pending
          // instruction alone, so a lost anchor must fail closed here instead
          // of letting that runner clear the command.
          const recheckRecovery = task.restoreRecoveryUnverified === true;
          const needsWaveRecovery = (group.kind === "execute" || group.kind === "research")
            && !isArchivableTaskState(task.state)
            && (task.waveRoot !== undefined || task.bundle !== undefined
              || task.pendingContinuation !== undefined
              || recheckRecovery
              || (group.kind === "research" && task.researchResult?.bundle !== undefined));
          let liveGit = false;
          if (needsWaveRecovery) {
            try {
              if (group.kind === "execute") {
                // An undispatched task legitimately has neither field and stays
                // untouched above. A task that names a recovery bundle but no
                // wave root is different: canonical recovery refuses a bundle
                // without that ownership anchor, so this is a failed recovery
                // path and must reach the structured failure below.
                if (task.waveRoot === undefined) throw new Error("Recovery task has no durable wave ownership anchor.");
                // #781: the verifier is selected from the original queued
                // command. An admitted in-place continuation deliberately has
                // no verified checkpoint, so the strict restart requirement
                // would reject work its own admission approved; a queued one is
                // re-verified in place here, before dispatch, and a stopped one
                // keeps its existing dedicated handler below.
                const inPlace = hasQueuedInPlaceContinuation(task);
                const verifyInPlace = inPlace && (task.state === "queued" || recheckRecovery);
                if (verifyInPlace) this.assertInPlaceTaskGates(group, task, gatedTaskIds);
                await this.recoverTaskAssociation(group, task, undefined, {
                  inPlace: verifyInPlace,
                  requireVerifiedRestartCheckpoint: !inPlace,
                  verifyContinuationAdmission: recheckRecovery,
                });
                if (verifyInPlace) this.assertInPlaceTaskGates(group, task, gatedTaskIds);
              } else {
                // #781: a surviving wave directory proves nothing — research
                // continuation reads its capture record and owned operation
                // file, and the continuation runner clears the pending
                // instruction and marks the command delivered before it does.
                // Re-authenticate the association with the same verifier an
                // explicit research continuation runs; a refusal falls through
                // to the shared pause-and-report path below.
                await this.recoverTaskAssociation(group, task, undefined, { verifyContinuationAdmission: recheckRecovery });
              }
              delete task.restoreRecoveryUnverified;
            } catch (error) {
              // An unresolved association is not settled ownership: the whole
              // restore cannot establish completeness.
              restoreAccounted = false;
              // #781: the task record still names its wave/operation paths, so
              // the live snapshot alone would read them as safely re-attached.
              // They are recorded as unproven here — the shared classification
              // keeps them required — and the session gets a bounded signal
              // instead of only an activity row.
              const reason = messageOf(error);
              liveGit = isCleanupUnconfirmed(error);
              task.restoreRecoveryUnverified = true;
              evidence.taskRecoveryFailures.set(task.taskId, reason);
              try {
                await notify?.(`review gate: a restored task's wave/operation association could not be re-verified (${group.executionId}/${task.taskId}): ${reason}`);
              } catch {
                // A broken diagnostic sink never changes restore accounting.
              }
              this.addActivity(task, "recovery", `Checkpoint backfill refused: ${reason}`);
              // Neither a stopped task nor an already queued one may stay
              // dispatchable on an unverified recovery path: the pending
              // instruction and every reference are preserved for inspection.
              if (task.state === "stopped_for_application_exit" || task.state === "queued") {
                transitionTask(group, task, "paused_recoverable", "invalid");
                task.summary = "Restart checkpoint verification failed; inspect before any executor is resumed."
                  + (task.pendingContinuation !== undefined ? " The pending continuation instruction is preserved." : "");
              }
            }
          }
          if (task.state === "stopped_for_application_exit" && task.result?.taskResults[0]?.acceptedCommitSha) {
            transitionTask(group, task, "paused_recoverable", "restore");
            task.summary = "Accepted checkpoint retained after restart; inspect and force-merge without rerunning the executor.";
          } else if (task.state === "stopped_for_application_exit" && task.bundle
            && await this.restoreAdmittedInPlaceContinuation(group, task, gatedTaskIds, (error) => {
              const reason = messageOf(error);
              liveGit = isCleanupUnconfirmed(error);
              // #781: a refusal here is a restore that could not re-establish
              // this task's association, so the shared result must say so.
              restoreAccounted = false;
              task.restoreRecoveryUnverified = true;
              evidence.taskRecoveryFailures.set(task.taskId, reason);
            })) {
            // #179 audit finding: an admitted-but-undispatched explicit
            // in-place continuation is authoritative. The helper either
            // re-verified it and re-queued the original instruction/flag, or
            // failed closed to paused_recoverable with the original command
            // preserved; in neither case is a strict system auto-resume
            // substituted for it.
          } else if (task.state === "stopped_for_application_exit" && task.bundle) {
            const instructionId = `application-resume-${randomUUID()}`;
            task.pendingContinuation = {
              instructions: group.kind === "inplace"
                ? "Resume after the owning application restarted. Reinspect the selected workspace in place and finish the original task without repeating completed work; writes already performed there were not rolled back."
                : "Resume after the owning application restarted. Reinspect the preserved worktree and finish the original task without repeating completed work.",
              instructionId,
            };
            task.commands.push({
              instructionId,
              action: "continue",
              actor: "system",
              text: task.pendingContinuation.instructions,
              status: "queued",
              createdAt: new Date().toISOString(),
            });
            transitionTask(group, task, "queued", "restore");
            task.summary = "Exact parent conversation restored; durable continuation queued automatically.";
            task.updatedAt = new Date().toISOString();
          } else if (task.state === "stopped_for_application_exit" && isInPlaceKind(group.kind) && task.inplaceResult?.session) {
            // #220: a stopped in-place task preserves its executor session and
            // workspace; resume it in place with a system continuation that
            // discloses that prior writes were performed and not rolled back.
            const instructionId = `application-resume-${randomUUID()}`;
            task.pendingContinuation = {
              instructions: "Resume after the owning application restarted. Reinspect the selected workspace in place and finish the original task without repeating completed work; writes already performed there were not rolled back.",
              instructionId,
            };
            task.commands.push({
              instructionId,
              action: "continue",
              actor: "system",
              text: task.pendingContinuation.instructions,
              status: "queued",
              createdAt: new Date().toISOString(),
            });
            transitionTask(group, task, "queued", "restore");
            task.summary = "Exact parent conversation restored; in-place continuation queued automatically.";
            task.updatedAt = new Date().toISOString();
          } else if (task.state === "stopped_for_application_exit" && !task.waveRoot) {
            transitionTask(group, task, "queued", "restore");
            task.summary = "Exact parent conversation restored; undispatched task queued automatically.";
            task.updatedAt = new Date().toISOString();
          } else if (isActiveTaskState(task.state) && task.state !== "queued") {
            transitionTask(group, task, "paused_recoverable", "lost");
            task.summary = "The prior application ended without a verified clean shutdown; inspect writer ownership before continuing.";
            task.updatedAt = new Date().toISOString();
          }
          // #1337: every branch above that newly pauses a task owes its owner
          // one notice. The group save below records that together with the pause.
          if (task.state === "paused_recoverable" && savedState !== "paused_recoverable") {
            task.restorePauseNotice = restorePauseNotice(group, task, {
              // Finding the next step would run Git again beside that child.
              route: gatedTaskIds.has(task.taskId) ? "conflict" : liveGit ? undefined : await this.restoredTaskRoute(group, task),
              kind: savedState === "stopped_for_application_exit" || savedState === "queued" ? "stopped" : "lost",
              inPlaceContinuation: hasQueuedInPlaceContinuation(task),
              ...(task.restoreRecoveryUnverified === true
                ? { unverified: evidence.taskRecoveryFailures.get(task.taskId) ?? "recovery verification failed" } : {}),
            });
          }
        }
        if (!restoreIsCurrent()) return;
        // #781: normalize dead artifact references before this group's restore
        // save, so a collected wave root is never re-persisted forever.
        const normalized = await this.normalizeCollectedTaskReferences(group, gatedTaskIds);
        for (const operationId of normalized.operationIds) normalizedOperations.add(operationId);
        evidence.normalizedClaimants.push(...normalized.claimants);
        if (!restoreIsCurrent()) return;
        this.groups.set(group.executionId, group);
        groupForDurabilityNotice = group;
        try {
          await this.save(group);
        } catch (error) {
          // The authenticated group and its activity state are already in
          // memory. A failed durability refresh leaves cleanup ownership
          // uncertain, but does not erase that independently classified
          // activity census.
          restoreAccounted = false;
          durabilityFailure = error;
          durabilityFailed = true;
          // #781: the attached root is present in memory, so no reference
          // comparison can see this; the shared result reports it directly so a
          // consumer that trusts the result (rather than the notice) still
          // keeps the record closed.
          evidence.groupSaveFailures.set(resolve(root), messageOf(error));
        }
      } catch (error) {
        // #781: an absent directory and a failed read are different facts, and
        // only positive absence may ever be reconciled out of a persisted
        // record. The probe is `lstat` (never `stat`/`realpath`), so a symlink
        // leaf — dangling or not — and an unreadable or `ENOTDIR` path all
        // stay "not verified absent", exactly as the artifact-cleanup
        // ownership guard treats them. Nothing here deletes or adopts anything.
        const positivelyAbsent = await isExecutionPathPositivelyAbsent(root);
        // A positively absent root is work cleanup already accounted for, not
        // an unresolved read: a snapshot of nothing but verified-collected
        // groups keeps a known cleanup ownership (zero) instead of unknown.
        if (!positivelyAbsent) restoreAccounted = false;
        try {
          evidence.groupOutcomes.set(resolve(root), positivelyAbsent
            ? { state: "absent" }
            : { state: "unavailable", detail: messageOf(error) });
        } catch {
          // An unresolvable path string is classified by the shared rule itself.
        }
        // A claimed root that could not be read attached no group, so it is not
        // current-runtime work and cannot make the activity channel unknown: it
        // remains a cleanup-ownership obligation only. A group still live in
        // memory at that exact root, however, can no longer have its durable
        // record vouched for, so activity stays unverified (never a fabricated
        // zero) until a later readiness observation reauthenticates it.
        if ([...this.groups.values()].some((group) => {
          try {
            return resolve(group.root) === resolve(root);
          } catch {
            return true;
          }
        })) restoreActivityAccounted = false;
        if (!restoreIsCurrent()) return;
        // #781: a root verified gone is collected work, not a failed read: the
        // shared restore result reports it as reconciled and consumers decide
        // from that. It never reaches the failure notifier — whose callback is
        // awaited, so a rejecting sink would otherwise turn a benign case into
        // a rejected restore. A root that exists but cannot be read keeps its
        // full failure diagnostic.
        if (!positivelyAbsent) {
          await notify?.(`review gate: background execution was not restored (${root}): ${messageOf(error)}`);
        }
      }
      if (durabilityFailed && groupForDurabilityNotice
        && restoreIsCurrent() && this.groups.get(groupForDurabilityNotice.executionId) === groupForDurabilityNotice) {
        try {
          await notify?.(`review gate: background execution was restored in memory but could not be durably saved (${root}): ${messageOf(durabilityFailure)}`);
        } catch (error) {
          // A broken diagnostic sink must not downgrade authenticated activity;
          // retain the pre-existing rejection semantics after final accounting.
          durabilityNoticeFailed = true;
          durabilityNoticeError = error;
        }
      }
    }
    const restoredOperations = new Set(
      [...this.groups.values()].flatMap((group) => group.tasks.map((task) => task.bundle?.operationId).filter((value): value is string => Boolean(value))),
    );
    // #781: a settled task's bundle whose wave root is positively absent was
    // normalized off that task's record above. That operation is already
    // accounted for as collected completed work, so the legacy-adoption pass
    // below must not attempt — and announce — a recovery that can no longer
    // exist. This is the walk's own accounting set, not a second record.
    for (const operationId of normalizedOperations) restoredOperations.add(operationId);
    // #781: the same shared classification the result reports decides whether a
    // bundle is still worth adopting. A bundle already proven collected (its
    // wave root positively absent, no surviving unsettled claimant, and no
    // still-required gate) is accounted for instead of re-attempted, so a
    // recovery that can no longer exist never announces a failure. Surviving or
    // unverified bundles keep the full adoption attempt and its diagnostic.
    const adoptionLiveState = this.restoreLiveState(gatedTaskIds, evidence.normalizedClaimants);
    // #781: canonical adoption still attaches the group and saves it, but its
    // association publication is deferred here. Pi's callback can write the
    // sidecar immediately, so publishing mid-walk would let an interruption
    // persist a snapshot that still lacks the gates this restore is about to
    // install — or a reference the shared rule is about to keep required.
    let deferredAdoptionPublication = false;
    for (const bundle of associations.bundles) {
      if (!restoreIsCurrent()) return;
      if (restoredOperations.has(bundle.operationId)) continue;
      await this.input.faults?.restoreAdopting?.({ kind: "restore", executionId: bundle.operationId });
      const collected = await inspectCollectedBundleReference(bundle, adoptionLiveState);
      // The probe awaits. A detach that completed meanwhile captured a new
      // epoch, and adopting now would attach and publish this old task under
      // the new owner — a write the later reconciliation can only report, not
      // undo.
      if (!restoreIsCurrent()) return;
      if (collected.collected) {
        restoredOperations.add(bundle.operationId);
        continue;
      }
      try {
        await this.resolveOrAdoptTask(undefined, undefined, bundle, {
          publishAdoption: async () => { deferredAdoptionPublication = true; },
          restoring: true,
        });
        restoredOperations.add(bundle.operationId);
      } catch (error) {
        // An unadopted legacy bundle is a retained cleanup-ownership reference,
        // not current-runtime activity: it attached no live task, so the
        // activity channel stays exactly as its own live state determines.
        restoreAccounted = false;
        // #781: a failed adoption can still leave the group and task attached
        // in memory, so the live snapshot matches this incoming reference and a
        // later identity check would read it as restored. Recorded before the
        // notice, and consulted by the shared classification.
        const detail = messageOf(error);
        evidence.bundleAdoptionFailures.set(executionBundleIdentity(bundle), detail);
        if (!restoreIsCurrent()) return;
        await notify?.(`review gate: legacy execution bundle was not adopted (${bundle.operationId}): ${detail}`);
      }
    }
    if (!restoreIsCurrent()) return;
    // #25 multi-target: recover every outstanding gate (the snapshot's,
    // reconciled with drained changes above). Each gate re-blocks its own
    // root; restore's reservations are released only after this.
    for (const persisted of incoming.values()) {
      this.setConflictGate({ ...persisted, paths: [...persisted.paths] });
    }
    this.pool = new ExecutorPoolScheduler(resolvedWorkerResources(this.input.config));
    this.rebuildRecentActivity();
    this.updateIndicator();
    // Only an unbroken restore authoritatively accounts for this controller's
    // owned set. Any failed/unadopted association keeps execution OWNERSHIP
    // UNKNOWN (never zero) until an authoritative re-establishment. The
    // activity-intent channel is re-established from its own completeness: a
    // task record whose state was read is observed activity even when its
    // cleanup-association recovery failed, so a known stopped task reports zero
    // activity while ownership stays unknown; only a genuinely unreadable
    // group or unobserved admission keeps activity unknown.
    if (this.startAdmissions > 0 || this.recoveryAdmissions > 0
      || this.continuationAdmissions.size > 0 || this.pendingForceMerges.size > 0) {
      restoreAccounted = false;
      restoreActivityAccounted = false;
    }
    // Activity is re-established from the current runtime's own state alone. No
    // retained historical reference, prior runtime result, or non-authoritative
    // association fallback may keep it unknown: a restoration that admitted or
    // resumed nothing is a known zero, and real new work counts normally.
    if (restoreActivityAccounted && !this.ownedActivity.retired && this.activitySourceActive()) {
      // The restore already reconciled this incarnation's exact intent tokens
      // from the authenticated live state (every attached group is saved), so
      // completeness is a genuine lifecycle fact here. Nothing is fabricated:
      // the registry's derived set is the only activity representation.
      this.ownedActivity.resolveIntentUncertainty();
    } else this.markCurrentIntentUncertain();
    // #781: the walk reached its end, so the shared classification is computed
    // from what it established — inside this restore's own owner lifetime,
    // before the handoff is released, and never after a superseding generation.
    await this.reconcileRestore(associations, evidence, ownerRestore, restoreEpoch, gatedTaskIds);
    if (!restoreIsCurrent()) return;
    // #781: cleanup ownership settles only after the current-generation shared
    // result exists, and only when that result declares the record complete.
    // The walk alone can account for every reference it could reach and still
    // leave one unresolved (an existing wave no live record claims), which must
    // never resolve ownership to a zero this runtime cannot vouch for. The
    // activity-intent channel above stays independent of this decision.
    if (restoreAccounted && evidence.result !== undefined && evidence.result.value.recovery.complete
      && options.authoritative !== false && !this.ownedActivity.retired
      && this.startAdmissions === 0 && this.recoveryAdmissions === 0
      && this.continuationAdmissions.size === 0 && this.pendingForceMerges.size === 0) {
      this.ownedActivity.resolveUncertainty();
    } else {
      this.ownedActivity.markUncertain();
    }
    // #781: the deferred adoption publication happens only now — after every
    // incoming gate is installed and only when the shared result declares the
    // record complete — and still under this restore's own ownership.
    if (deferredAdoptionPublication && evidence.result !== undefined && evidence.result.value.recovery.complete) {
      await this.publishAssociations(restoreIsCurrent);
      if (!restoreIsCurrent()) return;
    }
    this.signalActivityReadiness();
    // The final pump is the sole exception to the restore fence. Passing the
    // exact owner token prevents a superseding restore from inheriting it.
    void this.pump(ownerRestore);
    if (durabilityNoticeFailed) throw durabilityNoticeError;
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
  private restoreLiveState(
    gatedTaskIds: ReadonlySet<string>,
    normalizedClaimants: readonly { readonly taskId: string; readonly waveKey: string }[] = [],
  ): ExecutionRestoreLiveState {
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
      gatedTaskIds,
      // #781: this walk's own authenticated pre-normalization claimants.
      normalizedTaskClaimants: normalizedClaimants,
      hasArchivedTasks: groups.some((group) => (group.settledArchivedCount ?? 0) > 0
        || (this.legacyArchiveHandles.get(group.executionId)?.entries.size ?? 0) > 0),
      archiveClaimants: async (taskId) => {
        const claimants: BackgroundTaskRecord[] = [];
        for (const group of groups) {
          if (group.tasks.some((task) => task.taskId === taskId)) continue;
          const known = this.legacyArchiveHandles.get(group.executionId)?.entries.has(taskId);
          if (!known && !group.settledArchivedCount) continue;
          const task = await this.loadArchivedTask(group, taskId);
          if (task !== undefined) claimants.push(task);
          // An authenticated membership handle that will not read is an
          // unverified owner, never proof that the reference was released.
          else if (known) throw new Error("An authenticated archive handle could not be read.");
          // #781: a modern evicted archive has no legacy membership handle, and
          // the exact-handle reader reports `undefined` for an obscured path just
          // as for a verified-absent one (a dangling symlink at the archive path
          // surfaces as ENOENT). Only positive absence at that validated exact
          // path may mean "no claimant"; otherwise the reference stays required.
          else if (!await ownedTaskArchiveIsPositivelyAbsent(group.root, taskId)) {
            throw new Error("An evicted task archive could not be read and its absence is not verified.");
          }
        }
        return claimants;
      },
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
    const reserved: WorkerReservations = [];
    try {
      return await this.startAdmitted(tasks, kind, workspace, options, reserved);
    } finally {
      this.releaseReservations(reserved);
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
    reserved: WorkerReservations,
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
    if (options?.models) this.reserveChosenWorkers(kind, resolvedWorkerRoute(config, kind), options.models, reserved);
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
    this.assignReservations(group.tasks, reserved);
    // Issue #222: register the launch-notice gate before the group becomes
    // schedulable, so even a task that settles while this start call is still
    // finishing cannot deliver a result wake before the notice.
    if (options?.launchNoticeGate !== undefined) this.wakes.setLaunchNoticeGate(executionId, options.launchNoticeGate);
    try {
      await this.save(group);
      await this.publishAssociations();
    } finally {
      // Attached work is admitted: like queued work, it outlives a failed save.
      this.launchReserved(group);
    }
    void this.pump();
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

  /** Composite archive-handle key: archive metadata is scoped per execution. */
  private archiveHandleKey(executionId: string, taskId: string): string {
    return `${executionId}:${taskId}`;
  }

  /** Execution-scoped view of the archive-reuse metadata for one group. */
  private priorArchivesFor(group: BackgroundExecutionGroup): Map<string, PriorArchiveRecord> {
    // Review pass 4: inspect only the target group's bounded inline tasks via
    // composite-key lookups — routine save work never scales with the archive
    // metadata of unrelated attached executions.
    const priorArchives = new Map<string, PriorArchiveRecord>();
    for (const task of group.tasks) {
      const entry = this.archivedTasks.get(this.archiveHandleKey(group.executionId, task.taskId));
      if (entry?.executionId === group.executionId) {
        priorArchives.set(task.taskId, entry);
      }
    }
    return priorArchives;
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

  /** Authentication handles for lazily loading one of this group's archives. */
  private archivedTaskAuth(group: BackgroundExecutionGroup, taskId: string): {
    executionId: string;
    archiveIntegritySha256?: string;
    legacyArchiveIntegritySha256?: string;
  } {
    const bound = this.archivedTasks.get(this.archiveHandleKey(group.executionId, taskId));
    const legacy = this.legacyArchiveHandles.get(group.executionId)?.entries.get(taskId);
    // Finding 15 (review pass 2): the two hashes authenticate DIFFERENT
    // archive generations. A bound handle matches the current execution-bound
    // version-2 archive; a legacy handle matches only the superseded
    // version-1 document. Applying a legacy hash to a rewritten archive would
    // break a stable handle after re-admission and re-settlement.
    return {
      executionId: group.executionId,
      archiveIntegritySha256: bound?.integritySha256,
      legacyArchiveIntegritySha256: legacy?.integritySha256,
    };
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
        if (await this.loadArchivedTask(group, taskId)) return group.executionId;
      } catch {
        // Not provably ours (tampered/foreign archive): adoption proceeds and
        // the archive integrity problem surfaces on exact inspection instead.
      }
    }
    return undefined;
  }

  /**
   * Lazily load and integrity-check a settled task archive for an exact
   * handle, authenticated against this execution's membership metadata.
   */
  private loadArchivedTask(group: BackgroundExecutionGroup, taskId: string): Promise<BackgroundTaskRecord | undefined> {
    return readOwnedTaskArchive(group.root, taskId, this.archivedTaskAuth(group, taskId));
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
    const reserved: WorkerReservations = [];
    try {
      if (options?.models) this.reserveChosenWorkers(group.kind, this.routeForGroup(group), options.models, reserved);
      requireEffectGuard(effectGuard, EFFECT_GUARD_ADD_REVOKED);
    } catch (error) {
      this.releaseReservations(reserved);
      throw error;
    }
    group.tasks.push(...created);
    logTasksAdmitted(group, created);
    this.assignReservations(created, reserved);
    group.totalTaskCount = (group.totalTaskCount ?? group.tasks.length - created.length) + created.length;
    group.updatedAt = new Date().toISOString();
    // Issue #222: a non-model-initiated add registers its launch-notice gate
    // before the added tasks can be dispatched, so their result wakes stay
    // causally ordered behind the notice as with any other admission.
    if (options?.launchNoticeGate !== undefined) this.wakes.setLaunchNoticeGate(group.executionId, options.launchNoticeGate);
    try {
      await this.save(group);
    } finally {
      this.launchReserved(group);
    }
    void this.pump();
    // The inspection carries the whole execution inventory; the exact newly
    // assigned ids let the original Add card identify its own tasks.
    return { ...this.inspect(group.executionId), addedTaskIds: created.map((task) => task.taskId) };
  }

  /** #673: the models a task may name right now. Reads only; reserves nothing. */
  modelInventory(): SubtaskModelInventory {
    const config = this.input.config;
    const running = (entryId: string) => this.pool.activeCount(entryId);
    return {
      enabled: subtaskModelSelectionEnabled(config),
      configuredWorkerLimit: this.workerLimit(),
      activeWorkers: this.occupiedWorkers(),
      roles: (["execute", "research"] as const).map((kind) => ({
        kind,
        models: subtaskModelChoices(resolvedWorkerRoute(config, kind), running),
      })),
    };
  }

  /**
   * #673: take a worker lease and a session slot for every task that names a
   * model, or refuse the whole call. Synchronous, so the answer cannot change
   * between the check and the reservation. The caller owns `reserved` and
   * releases whatever did not launch.
   */
  private reserveChosenWorkers(
    kind: BackgroundTaskKind,
    route: readonly ExecutorPoolEntry[],
    models: readonly (string | undefined)[],
    reserved: WorkerReservations,
  ): void {
    const chosen = models.filter((model) => model !== undefined);
    if (chosen.length === 0) return;
    if (!subtaskModelSelectionEnabled(this.input.config)) {
      throw new SubtaskModelRefusal(`${SUBTASK_MODEL_SELECTION_OFF} Nothing was started or queued.`);
    }
    const choices = subtaskModelChoices(route, (entryId) => this.pool.activeCount(entryId));
    const workers = { active: this.occupiedWorkers(), limit: this.workerLimit() };
    for (const model of chosen) {
      if (!choices.some((choice) => choice.model === model)) {
        throw subtaskModelRefusal({ type: "unknown", model }, kind, choices, workers);
      }
    }
    if (workers.active + chosen.length > workers.limit) {
      throw subtaskModelRefusal({ type: "session-full", requested: chosen.length }, kind, choices, workers);
    }
    for (const [index, model] of models.entries()) {
      if (model === undefined) continue;
      const entry = route.find((candidate) => workerModelName(candidate.selection) === model)!;
      const lease = this.pool.tryAcquireRouteEntry(entry.entryId, route);
      if (!lease) {
        const requested = chosen.filter((candidate) => candidate === model).length;
        throw subtaskModelRefusal({ type: "model-full", model, requested }, kind, choices, workers);
      }
      this.workerReservations.add(lease);
      reserved[index] = lease;
    }
  }

  /** Bind each reserved lease to its task in the same turn the task is attached. */
  private assignReservations(tasks: readonly BackgroundTaskRecord[], reserved: WorkerReservations): void {
    reserved.forEach((lease, index) => {
      const task = tasks[index]!;
      task.requestedModel = workerModelName(lease.entry.selection);
      task.executorEntryId = lease.entry.entryId;
      this.reservedLaunches.set(task.taskId, lease);
    });
  }

  /** Launch this group's reserved tasks, except any stopped or detached while it was saved. */
  private launchReserved(group: BackgroundExecutionGroup): void {
    let released = false;
    for (const task of group.tasks) {
      const lease = this.reservedLaunches.get(task.taskId);
      if (lease === undefined) continue;
      this.reservedLaunches.delete(task.taskId);
      if (!this.workerReservations.delete(lease)) continue;
      if (this.shuttingDown || this.groups.get(group.executionId) !== group || task.state !== "queued") {
        lease.release();
        released = true;
        continue;
      }
      task.lastRuntimeConfigDigest = configDigest(this.input.config);
      this.launch(group, task, lease);
    }
    if (released) void this.pump();
  }

  /** Give back leases that never reached a launch. A launched lease is no longer reserved. */
  private releaseReservations(reserved: WorkerReservations): void {
    let released = false;
    reserved.forEach((lease) => {
      if (!this.workerReservations.delete(lease)) return;
      lease.release();
      released = true;
    });
    if (released) void this.pump();
  }

  private workerLimit(): number {
    return this.input.config.execution?.maxWorkers ?? 4;
  }

  /** Session worker slots in use: running workers plus held leases. */
  private occupiedWorkers(): number {
    return this.active + this.workerReservations.size;
  }

  /** Whether a queued task already has its worker. */
  private hasAssignedWorker(task: BackgroundTaskRecord): boolean {
    return this.runtimes.has(task.taskId) || this.reservedLaunches.has(task.taskId);
  }

  private queuedDispatchState(task: BackgroundTaskRecord): "assigned_starting" | "waiting_for_capacity" | undefined {
    if (task.state !== "queued") return undefined;
    return this.hasAssignedWorker(task) ? "assigned_starting" : "waiting_for_capacity";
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
        ?? await this.loadArchivedTask(group, taskId);
      if (!task) throw new Error(`Unknown task ${taskId}.`);
      // One coherent read: confined artifact scan and selector navigation over
      // the same snapshot. Confinement and cursor checks are unchanged; any
      // scoped selector error is thrown before any mutation.
      evidenceRead = await this.buildEvidenceRead(group, task, evidence);
    }
    for (const task of group.tasks.filter((task) => !taskId || task.taskId === taskId)) {
      if (group.kind !== "execute" || !task.waveRoot || isArchivableTaskState(task.state)
        || isActiveTaskState(task.state) || this.runtimes.has(task.taskId) || this.pendingForceMerges.has(task.taskId)) continue;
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
      const archived = await this.loadArchivedTask(group, taskId);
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
  private async buildEvidenceRead(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    selector: SubtaskEvidenceSelector,
  ): Promise<SubtaskEvidenceRead> {
    const artifactDir = this.durableArtifactDirOf(group, task);
    let operation: OperationRecord | undefined;
    const contextUnavailable: SubtaskEvidenceUnavailable[] = [];
    if (artifactDir) {
      // Validate the artifact root against the authorized root (wave root for
      // execute/research, the execution root for in-place, #220) BEFORE reading
      // anything through it: a symlinked or moved artifact directory must not
      // become a read path outside the owned tree. Escapes throw (fail closed);
      // missing/non-directory roots are noted and skipped.
      const authorizedRoot = await resolveArtifactRoot(task.waveRoot ?? group.root, artifactDir, contextUnavailable);
      if (authorizedRoot) {
        // The operation record is optional evidence context. It is read through
        // the same bounded, confined regular-file reader as every other
        // evidence artifact and ownership-validated before use; refusals,
        // oversized or wrong-task records are reported explicitly and never used.
        const loaded = await readConfinedOperationRecord(authorizedRoot, task.taskId);
        operation = loaded.record;
        if (loaded.unavailable) contextUnavailable.push(loaded.unavailable);
      }
    }
    const bundle = await buildSubtaskEvidence({
      taskId: task.taskId,
      artifactDir,
      waveRoot: task.waveRoot,
      operation,
      contextUnavailable,
      result: task.result,
      state: task.state,
      commands: task.commands,
      executorSelection: task.executorSelection,
      updatedAt: task.updatedAt,
      worktreeRoot: operation?.worktreeRoot,
    });
    return readSubtaskEvidence(bundle, selector);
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
    const conflictGate = this.gateForGroup(group);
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
      tasks: selected.map((task) => ({
        ...cloneTask(task),
        timing: taskTiming(task),
        dispatchState: this.queuedDispatchState(task),
        activity: task.activity.slice(offset === undefined ? Math.max(0, task.activity.length - count) : from, offset === undefined ? undefined : from + count),
        artifactDir: this.durableArtifactDirOf(group, task),
        liveControl: this.runtimes.get(task.taskId)?.control
          ? {
              adapter: this.runtimes.get(task.taskId)!.control!.adapter,
              generation: this.runtimes.get(task.taskId)!.control!.generation,
              protocol: this.runtimes.get(task.taskId)!.control!.protocol,
              ...this.runtimes.get(task.taskId)!.control!.capabilities,
            }
          : undefined,
      })),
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
      || this.archivedTasks.has(this.archiveHandleKey(group.executionId, taskId))
      || this.legacyArchiveHandles.get(group.executionId)?.entries.has(taskId));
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
      || this.pendingForceMerges.size > 0 || this.runtimes.size > 0) return undefined;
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
    if (this.conflictGates.size === 0 || !this.reviewLandedChangesEnabled()) return readiness;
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
    if (this.pendingForceMerges.has(taskId)) throw new Error(`Task ${taskId} has a force-merge in progress.`);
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
      void this.pump();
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
    if (archiveOnly) {
      group.tasks.push(task);
      // The archive-only representation is being retired: re-admitting a
      // settled task moves it back inline, so the aggregate must follow.
      group.settledArchivedCount = Math.max(0, (group.settledArchivedCount ?? 0) - 1);
    }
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
    void this.pump();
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
    void this.pump();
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
    if (task.state === "conflicted" || restoreGatedTaskIds?.has(task.taskId) || this.gateForTask(group.executionId, task.taskId)) {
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
    if (isActiveTaskState(task.state) || this.runtimes.has(task.taskId)) throw new Error(`Task ${task.taskId} is already active.`);
    if (this.pendingForceMerges.has(task.taskId)) throw new Error(`Task ${task.taskId} has a force-merge in progress.`);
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
        if (this.runtimes.has(target.task.taskId) || isActiveTaskState(target.task.state)
          || this.pendingForceMerges.has(target.task.taskId)) throw new Error("Recovery task still has a live or queued writer.");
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
        const archived = await this.loadArchivedTask(group, taskId);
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
        const record = await this.loadArchivedTask(group, taskId);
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
    const runtime = this.runtimes.get(task.taskId);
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
    const runtime = this.runtimes.get(task.taskId);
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
    const pendingMerge = this.pendingForceMerges.get(task.taskId);
    if (pendingMerge && !pendingMerge.acquired && !this.runtimes.has(task.taskId)) {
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
      pendingMerge.abort.abort(new Error(
        `Force-merge cancelled by a ${input.actor} interrupt while it waited for source workspace access; no checkpoint landed and the main workspace is unchanged.`,
      ));
      await pendingMerge.done;
      // pendingMerge.acquired is set synchronously right after the lease was
      // granted, so it is the authoritative signal for whether the merge had
      // already entered the source workspace before the interrupt landed.
      if (pendingMerge.acquired) {
        command.status = "failed";
        command.error = `The force-merge for task ${task.taskId} entered the source workspace before the interrupt could cancel it; inspect its durable outcome.`;
      } else {
        command.status = "acknowledged";
        command.acknowledgedAt = new Date().toISOString();
        this.addActivity(task, "interrupt", "Cancelled a force-merge that was waiting for source workspace access; no checkpoint landed and the main workspace is unchanged.");
      }
      return this.persistStoppedTask(group, task, command);
    }
    const runtime = this.runtimes.get(task.taskId);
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
    let transport: Promise<ExecutorInteractionAcknowledgement> | undefined;
    if (runtime.control?.capabilities.interrupt) {
      transport = runtime.control.interrupt();
    }
    runtime.abort.abort(new Error(input.mode));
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
    await runtime.promise;
    // #310: runtime settlement is not proof of quiescence. When the executor
    // could not verify its owned process shutdown, the operation keeps its
    // owner lease; never acknowledge quiescence or merge over a possibly
    // live writer.
    // #815: capture can leave an owned Git child unconfirmed before any executor
    // operation record exists, so the runtime's recorded diagnostic is consulted
    // first and routes through this same failed-interrupt path: the command stays
    // unacknowledged and an interrupt_with_merge never proceeds to the merge.
    const captureCloseUnconfirmed = runtime.captureCloseUnconfirmed;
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
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord, runtime = this.runtimes.get(task.taskId),
  ): Promise<string | undefined> {
    if (runtime?.captureCloseUnconfirmed) return runtime.captureCloseUnconfirmed;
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

  /**
   * Owner transition, synchronous part: cancel every force-merge still waiting
   * for source workspace access (it has mutated nothing and must never enter
   * the workspace under a later owner) and register every merge already
   * holding the lease as an owner commit to drain.
   */
  private fenceOwnerOperations(): void {
    for (const pending of this.pendingForceMerges.values()) {
      if (pending.acquired) {
        this.trackOwnerCommit(pending.done);
        continue;
      }
      // Tolerate a placeholder entry (no controller) defensively; detach must
      // never fail on its own fence.
      pending.abort?.abort(new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED));
      this.recordOwnerTransitionCancellation(pending);
    }
  }

  /**
   * Finalize a cancelled pre-lease force-merge's durable record against its
   * ORIGINAL attachment, while that attachment still exists (detach has not
   * cleared it yet; its save tail is quiesced before clearing). This never
   * waits for the request itself, which may still be in read-only
   * pre-lease inspection: once the attachment is gone the request records
   * nothing (see runForceMerge), so its queued command is never left behind
   * and never reaches the next owner's activity or records.
   */
  private recordOwnerTransitionCancellation(pending: PendingForceMerge): void {
    const { group, task, command } = pending;
    if (!command || command.status !== "queued" || this.groups.get(group.executionId) !== group) return;
    command.status = "failed";
    command.error = OWNER_TRANSITION_FORCE_MERGE_CANCELLED;
    task.summary = "Force-merge was cancelled while waiting for source workspace access; no checkpoint landed and the main workspace is unchanged.";
    task.error = undefined;
    this.addActivity(task, "force_merge", task.summary);
    pending.cancellationRecorded = true;
    // Registered synchronously, so detach's save-tail quiescence awaits it.
    void this.save(group).catch(() => undefined);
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
    // Owner epoch this request is admitted under (see PendingForceMerge.epoch).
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
    if (this.runtimes.has(task.taskId) || isActiveTaskState(task.state)) {
      throw new Error(`Task ${task.taskId} still has a live or queued writer; interrupt and await acknowledgement before force-merge.`);
    }
    const duplicate = task.commands.find((command) => command.instructionId === input.instructionId);
    if (duplicate) return this.inspect(group.executionId, task.taskId);
    if (this.pendingForceMerges.has(task.taskId)) {
      throw new Error(`Task ${task.taskId} already has a force-merge in progress; await its outcome before retrying.`);
    }
    // Register before any await so shutdown or a later interrupt can always
    // cancel the request while it waits for source workspace access, instead
    // of blocking indefinitely behind another mutation or conflict gate.
    let signalDone!: () => void;
    const done = new Promise<void>((resolveDone) => { signalDone = resolveDone; });
    const pending: PendingForceMerge = { abort: new AbortController(), done, acquired: false, epoch, group, task, gateChanges: { created: [], cleared: [] } };
    // #682: a request arriving during an owner transition (detach, or a
    // restore still attaching groups and installing gates) stays visible to
    // the activity/ownership census as admitted work, but is cancelled
    // before anything else happens: it records no command, never requests
    // the source lease, and so can never mutate the workspace or replace a
    // gate the transition is about to install.
    if (this.ownerTransitionInFlight()) pending.abort.abort(new Error(OWNER_TRANSITION_FORCE_MERGE_REFUSAL));
    this.pendingForceMerges.set(task.taskId, pending);
    this.censusRevision += 1;
    // An actual force-merge operation is activity the moment it is registered,
    // even if the task's durable state is already terminal and has not changed.
    this.syncActiveIntent(task);
    try {
      return await this.runForceMerge(input, group, task, pending, effectGuard);
    } finally {
      // Exact identity: after an owner transition the map may already hold a
      // later owner's merge for the same task id.
      if (this.pendingForceMerges.get(task.taskId) === pending) this.pendingForceMerges.delete(task.taskId);
      this.censusRevision += 1;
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
      signalDone();
    }
  }

  /**
   * Finding-13 boundary: the conflict-gate/force-merge cluster intentionally
   * remains in the controller. runForceMerge is a single transaction over
   * controller-owned state — the source-mutation lease, conflict gate, durable
   * save-tail ordering (save), association publication, parent checkpoint,
   * tolerated landed-bookkeeping, and wake delivery. Extracting it behind
   * callbacks would move transaction ownership into a callback bag without
   * reducing coupling, so it stays here; the pure state/format mechanics it
   * touches live in task-state and background-group-store.
   */
  private async runForceMerge(
    input: BackgroundForceMergeInput,
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    pending: PendingForceMerge,
    effectGuard?: ControllerEffectGuard,
  ): Promise<BackgroundInspection> {
    // #682: every step after an await may continue only for the owner that
    // admitted this request and only against its exact attachment.
    const requireOriginalOwner = (): void => {
      if (!this.ownerEpochCurrent(pending.epoch) || this.groups.get(group.executionId) !== group) {
        throw new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED);
      }
    };
    // #682: a guarded caller's pre-effect check (see forceMerge). No guard: a no-op.
    const requireCaller = (): void => requireEffectGuard(effectGuard, EFFECT_GUARD_FORCE_MERGE_REVOKED);
    // #682: source preparation is not read-only — it can create a commit and
    // pin a candidate ref in the retained wave repository. It starts only for
    // the original owner and is registered (in the same synchronous turn) as
    // an owner commit, so an owner transition drains it under this owner
    // instead of letting the ref appear after the next owner attached. The
    // source lease wait is deliberately NOT tracked: it stays cancellable.
    const prepareSource = <T>(prepare: () => Promise<T>): Promise<T> => {
      requireOriginalOwner();
      // #682: a revoked caller never starts preparation; once started it is a
      // tracked commit and runs to completion.
      requireCaller();
      return this.trackOwnerCommit(Promise.resolve().then(async () => {
        const prepared = await prepare();
        await this.input.faults?.forceMergeSourcePrepared?.({ executionId: group.executionId, taskId: task.taskId, taskState: task.state });
        return prepared;
      }));
    };
    // #126: an explicit force-merge is salvage-capable. Association recovery
    // tolerates a missing or unverified checkpoint; only a verified checkpoint
    // is published as the task's continuation bundle, so salvage never launders
    // into ordinary continuation eligibility.
    if (!task.waveRoot) {
      throw new Error(`Task ${task.taskId} has no durable wave ownership anchor; there is no recoverable work to force-merge.`);
    }
    // #682: a request cancelled at admission (owner transition) or no longer
    // bound to its original attachment must not backfill the task's
    // association: the check runs immediately before the first task update.
    await this.recoverTaskAssociation(group, task, undefined, {
      tolerateUnverifiedCheckpoint: true,
      beforeUpdate: () => {
        if (pending.abort.signal.aborted) {
          const reason: unknown = pending.abort.signal.reason;
          throw reason instanceof Error ? reason : new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED);
        }
        requireOriginalOwner();
        requireCaller();
      },
    });
    const bundle = task.bundle ?? (await resolveUnverifiedForceMergeBundle(task));
    if (!bundle) throw new Error(`Task ${task.taskId} has no durable wave/operation anchor; there is no recoverable work to force-merge.`);
    // #126 correction: an explicit force-merge always merges all identified
    // work in one call, so the request carries no mode; `input.mergeAnyhow`
    // is accepted for caller compatibility but recorded nowhere and controls
    // nothing.
    const command: BackgroundCommandRecord = {
      instructionId: input.instructionId,
      action: "force_merge",
      actor: input.actor,
      status: "queued",
      createdAt: new Date().toISOString(),
    };
    // An owner transition may have cancelled this request during the awaits
    // above; it then records nothing (no durable command can be left queued
    // behind an attachment that is being cleared).
    if (pending.abort.signal.aborted) {
      const reason: unknown = pending.abort.signal.reason;
      throw reason instanceof Error ? reason : new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED);
    }
    // #682: a caller revoked across the awaits above records nothing either.
    requireCaller();
    task.commands.push(command);
    pending.command = command;
    await this.save(group);
    requireOriginalOwner();

    // Never queue indefinitely behind an active conflict gate: refuse promptly
    // with an actionable durable outcome instead of waiting for a mark-clean
    // that may never arrive. #682 owner isolation: the coordinator is
    // process-wide, so only this controller's own gate reason may appear; a
    // gate held by any other owner yields a fixed redacted refusal that names
    // no foreign task, path, or reason (in the thrown error, the durable
    // command record, or an interrupt_with_merge result alike).
    const blocked = this.conflictGates.blockedState(group.cwd);
    if (blocked.blocked) {
      command.status = "failed";
      command.error = blocked.ownReason !== undefined
        ? `Force-merge refused: the source workspace is blocked by an active conflict gate (${blocked.ownReason}). Resolve the conflicts and call SubtasksMarkClean before retrying force-merge.`
        : FOREIGN_CONFLICT_GATE_REFUSAL;
      await this.save(group);
      throw new Error(command.error);
    }

    const inspection = await inspectOperation(bundle);
    requireOriginalOwner();
    if (inspection.checkpointVerification.cleanupUnconfirmed) {
      // Not a failed check: salvaging instead would start more Git beside that child.
      command.status = "failed";
      command.error = inspection.checkpointVerification.error!;
      await this.save(group);
      throw new GitCheckpointError(command.error, "cleanup_unconfirmed");
    }
    // Real source authority is preserved regardless of salvage: a live or
    // uncertain writer must be interrupted and acknowledged first, and an
    // incomplete landing rollback blocks further mutation.
    if (inspection.live) {
      command.status = "failed";
      command.error = `Force-merge requires no live or uncertain writer on task ${task.taskId}; interrupt it and await acknowledgement before force-merging.`;
      await this.save(group);
      throw new Error(command.error);
    }
    if (inspection.manifest.sourceWorkspace.disposition === "recovery_required") {
      command.status = "failed";
      command.error = `Force-merge requires an unresolved landing recovery to be resolved first: inspect and complete the landing recovery for task ${task.taskId}.`;
      await this.save(group);
      throw new Error(command.error);
    }
    // #126: ordinary lifecycle gates no longer wall off explicit salvage. A
    // verified checkpoint still lands through the unchanged ordinary path; a
    // verified checkpoint under failed_critical is an explicit override of the
    // lifecycle refusal; anything else salvages an identified snapshot of the
    // worker's actual work (retained worktree first, surviving refs otherwise).
    const checkpoint = inspection.record.checkpoint;
    const verifiedCheckpoint = inspection.checkpointVerification.status === "verified" && Boolean(checkpoint?.commitSha);
    let source: ForceMergeLandingSource;
    if (verifiedCheckpoint) {
      // #126 correction: a verified checkpoint must not silently hide newer
      // retained work. The retained worktree is inspected for identified
      // content the checkpoint's tree does not carry; when it provably
      // subsumes the checkpoint it supersedes it, and anything that cannot be
      // ordered is surfaced rather than guessed. Surviving refs are excluded
      // as superseded review history (see identifyWorkBeyondCheckpoint). This
      // preparation runs before the source-mutation lease and can pin a
      // candidate in the private repository, so it is a drained owner commit.
      let supersession;
      try {
        supersession = await prepareSource(() => identifyWorkBeyondCheckpoint(task, inspection.record, checkpoint!));
      } catch (error) {
        requireOriginalOwner();
        command.status = "failed";
        command.error = messageOf(error);
        await this.save(group);
        throw error;
      }
      requireOriginalOwner();
      if (supersession.kind === "ambiguous") {
        command.status = "failed";
        command.error = supersession.message;
        task.summary = supersession.message;
        await this.save(group);
        throw new Error(supersession.message);
      }
      if (supersession.kind === "salvage") {
        source = {
          kind: "salvage",
          candidate: supersession.candidate,
          supersededCheckpoint: { commitSha: checkpoint!.commitSha, ref: checkpoint!.ref },
        };
      } else {
        source = inspection.record.state === "failed_critical"
          ? { kind: "forced_checkpoint", commitSha: checkpoint!.commitSha, ref: checkpoint!.ref, reason: "verified checkpoint despite failed_critical operation state" }
          : { kind: "checkpoint", commitSha: checkpoint!.commitSha, ref: checkpoint!.ref };
      }
    } else {
      // Salvage capture runs before the source-mutation lease and can pin a
      // candidate in the private repository, so it is a drained owner commit;
      // a same-owner refusal marks the command failed durably, matching the
      // other pre-acquisition refusals.
      try {
        source = await prepareSource(() => captureSalvageSource(task, inspection.record, group.tasks.filter((candidate) => candidate.taskId !== task.taskId && candidate.waveRoot === task.waveRoot)));
      } catch (error) {
        requireOriginalOwner();
        command.status = "failed";
        command.error = messageOf(error);
        await this.save(group);
        throw error;
      }
      requireOriginalOwner();
    }
    const commitSha = source.kind === "salvage" ? source.candidate.commitSha : source.commitSha;
    const originalCapture = await readWaveCaptureRecord(bundle.waveRoot);
    requireOriginalOwner();
    const lineage = waveLineageOf(originalCapture);
    const generation = inspection.record.generation;
    const capture = generation > 0 ? {
      ...originalCapture, waveId: `${lineage.rootWaveId}-g${generation}`,
      rootWaveId: lineage.rootWaveId, continuationGeneration: generation,
    } : originalCapture;
    const reviewWindowId = this.parentReviewState().reviewWindow?.id;
    const parentBaseline = activeExchangeBaseline(this.parentReviewState());
    const snapshotBaseline = parentBaseline?.kind === "snapshot" ? parentBaseline.snapshot : undefined;
    const preTaskSnapshot = parentBaseline?.kind === "checkpoint" ? await this.preTaskParentChanges(group.cwd)
      : snapshotBaseline ? await createWorkspaceSnapshot(group.cwd, {
      maxFileBytes: this.input.config.maxFileBytes,
      maxSnapshotBytes: this.input.config.maxSnapshotBytes,
      reuseUnchangedFrom: snapshotBaseline,
    }) : undefined;
    const warnings: string[] = [];
    const recordWarning = (step: string, error: unknown): void => {
      const effect = task.state === "conflicted" ? "Force-merge materialized conflicts; gate remains active" : "Force-merge landed mechanically";
      warnings.push(durabilityFailure(`${effect} (${step})`, error));
    };
    let landingGuard = preTaskSnapshot;
    let release: (() => void) | undefined;
    try {
      await this.input.faults?.forceMergeBeforeLease?.({ executionId: group.executionId, taskId: task.taskId, taskState: task.state });
      // #682: a revoked caller never requests the lease. Cancelled like a
      // waiting merge, so the catch below records the no-landing outcome.
      if (!effectGuardCurrent(effectGuard)) {
        pending.abort.abort(new Error(EFFECT_GUARD_FORCE_MERGE_REVOKED));
        throw pending.abort.signal.reason as Error;
      }
      // #682: a guarded caller's cancellation ends this wait promptly (nothing
      // has entered the workspace yet; the catch below records the no-landing
      // outcome). The listener is removed before the crossing, so an admitted
      // merge settles unchanged. No guard signal (Pi): exactly as before.
      const callerSignal = effectGuard?.signal;
      const cancelCallerWait = (): void => pending.abort.abort(new Error(EFFECT_GUARD_FORCE_MERGE_REVOKED));
      callerSignal?.addEventListener("abort", cancelCallerWait, { once: true });
      try {
        release = await sourceMutationCoordinator.acquire(group.cwd, pending.abort.signal);
      } finally {
        callerSignal?.removeEventListener("abort", cancelCallerWait);
      }
      // Irreversible boundary: past this point the merge may mutate the source
      // workspace. Cross only while this request's owner is still attached;
      // the check and pending.acquired are set in one synchronous turn, so a
      // detach either cancelled it above (nothing landed) or will drain it.
      if (pending.abort.signal.aborted) {
        const reason: unknown = pending.abort.signal.reason;
        throw reason instanceof Error ? reason : new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED);
      }
      if (!this.ownerEpochCurrent(pending.epoch)) {
        pending.abort.abort(new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED));
        throw pending.abort.signal.reason as Error;
      }
      // #682: the guarded caller's last check, in the same synchronous turn as
      // the crossing; past it the merge settles even if the caller falls.
      if (!effectGuardCurrent(effectGuard)) {
        pending.abort.abort(new Error(EFFECT_GUARD_FORCE_MERGE_REVOKED));
        throw pending.abort.signal.reason as Error;
      }
      pending.acquired = true;
      command.status = "delivered";
      command.deliveredAt = new Date().toISOString();
      transitionTask(group, task, "waiting_to_land", "recovery");
      this.addActivity(task, "force_merge", source.kind === "checkpoint"
        ? `Force-merge requested from ${commitSha}. This is a mechanical landing attempt; manual inspection of the main workspace is required afterward in every outcome.`
        : source.kind === "forced_checkpoint"
          ? `Forced force-merge requested from its verified checkpoint (candidate ${commitSha}) despite the operation lifecycle state (${source.reason}); no review success is asserted. Manual inspection of the main workspace is required in every outcome.`
          : source.supersededCheckpoint
            ? `Salvage force-merge requested from ${describeSalvageSource(source)} (candidate ${commitSha}); it supersedes the verified checkpoint ${source.supersededCheckpoint.ref} (${source.supersededCheckpoint.commitSha.slice(0, 12)}), which does not carry all identified retained work. No review success is asserted; manual inspection of the main workspace is required in every outcome.`
            : `Salvage force-merge requested from ${describeSalvageSource(source)} (candidate ${commitSha}); no ordinary verified checkpoint is being landed. Manual inspection of the main workspace is required in every outcome.`);
      await this.save(group);

      const landedBase = await resolveLandingBase(originalCapture, inspection.record, inspection.manifest, task.manualLandingBase);
      const landingCapture = { ...capture, baseCommit: landedBase ?? originalCapture.baseCommit };
      await pinCommit(capture, commitSha, { type: "integration" });
      const plan = await planWaveLanding(landingCapture, commitSha, group.cwd);
      if (plan.conflicts.length > 0) {
        // #126 correction: an explicit force-merge merges ALL identified work
        // in one call for every source kind — clean paths apply and ordinary
        // text conflicts materialize standard diff3 markers here. There is no
        // clean-only refusal to retry; `input.mergeAnyhow` is accepted for
        // caller compatibility but controls nothing.
        await this.input.faults?.materializeLandingConflicts?.({ executionId: group.executionId, taskId: task.taskId, taskState: task.state });
        // #126 approved representation modes (explicit force-merge only):
        // binary conflicts keep their target in place with the worker version
        // saved alongside, and other unrepresentable conflicts are preserved —
        // available worker bytes alongside, deletions recorded — while the
        // remaining identified work still merges in this same call.
        landingGuard = await this.landingParentGuard(group.cwd, preTaskSnapshot) ?? (preTaskSnapshot instanceof Map ? undefined : preTaskSnapshot);
        const materialized = await materializeLandingConflicts(landingCapture, plan, `forced subtask ${task.taskId}`, {
          binarySidecars: true,
          preserveUnrepresentable: true,
        });
        // #682: markers are on disk from here on. The gate is installed and the
        // conflicted outcome recorded before any bookkeeping that can fail;
        // the parent checkpoint below is tolerated post-conflict bookkeeping,
        // so its failure can never leave real markers in an ungated workspace.
        // #126 approved: conflicts that cannot carry markers are preserved
        // instead of represented, so the preserved target and any worker
        // version saved alongside (or a recorded deletion) must both be named.
        // The gate reason is rendered by SubtasksInspect and the failure wake,
        // so it is the visible durable place for the pairing.
        const sidecarNote = materialized.sidecars.length > 0
          ? ` Unrepresentable conflict(s) preserved without markers: ${materialized.sidecars.map((sidecar) => sidecar.sidecarPath
              ? `${sidecar.path} -> worker version saved alongside at ${sidecar.sidecarPath}`
              : `${sidecar.path}: worker-side deletion recorded; the target is preserved and no worker version exists`).join("; ")} Resolve each path in the main workspace, remove any saved worker version you do not keep, then call SubtasksMarkClean; preservation is not resolution.`
          : "";
        const gateSidecars = materialized.sidecars.map((sidecar) => sidecar.sidecarPath
          ? { path: sidecar.path, sidecarPath: sidecar.sidecarPath }
          : { path: sidecar.path });
        const conflictGate: BackgroundConflictGate = {
          executionId: group.executionId,
          taskId: task.taskId,
          sourceRoot: group.cwd,
          paths: materialized.paths,
          activatedAt: new Date().toISOString(),
          manifestPath: materialized.manifestPath,
          reason: `Forced task ${task.taskId} materialized conflicts that require immediate resolution.${sidecarNote}`,
          ...(gateSidecars.length > 0 ? { sidecars: gateSidecars } : {}),
        };
        this.setConflictGate(conflictGate);
        task.conflictCandidate = { manifestPath: materialized.manifestPath, commitSha };
        pending.gateChanges.created.push(conflictGate);
        transitionTask(group, task, "conflicted", "conflict");
        const salvageConflictNote = source.kind === "salvage" && source.supersededCheckpoint
          ? `this snapshot supersedes the verified checkpoint ${source.supersededCheckpoint.ref} but carries no review behind it`
          : source.kind === "salvage"
            ? "salvaged content has no ordinary checkpoint or review behind it"
            : "force-merge does not verify the requested result";
        task.summary = (source.kind === "salvage"
          ? `Salvage force-merge from ${describeSalvageSource(source)} materialized conflicts in ${materialized.paths.join(", ")}. Resolve them and manually inspect the complete workspace; ${salvageConflictNote}.`
          : `Force-merge materialized conflicts in ${materialized.paths.join(", ")}. Resolve them and manually inspect the complete workspace; force-merge does not verify the requested result.`) + sidecarNote;
        command.status = "acknowledged";
        command.acknowledgedAt = new Date().toISOString();
        // #126: a conflicted salvage still transferred its non-conflicting
        // paths, so the forced-salvage provenance is recorded durably here as
        // well; it must survive the later markClean landing and never read
        // like an ordinary verified-checkpoint merge.
        command.salvage = salvageProvenanceFor(source, commitSha, checkpoint);
        await this.completeLandedBookkeeping(task, "parent checkpoint", () =>
          this.checkpointParent(reviewWindowId, parentBaseline, landingGuard, group.cwd,
            materialized.appliedPaths, { executionId: group.executionId, taskId: task.taskId },
            this.landedReviewStatus(task, source)), "conflicted");
        await this.completeLandedBookkeeping(task, "durable save", () => this.save(group), "conflicted", recordWarning);
        if (command.salvage) {
          const salvageProvenance = command.salvage;
          await this.completeLandedBookkeeping(task, "salvage provenance", () =>
            recordSalvageProvenanceIncident(task, salvageProvenance, {
              appliedPaths: materialized.appliedPaths,
              conflictPaths: materialized.paths,
            }), "conflicted");
        }
        await this.completeLandedBookkeeping(task, "association publish", () => this.publishAssociations(), "conflicted", recordWarning);
        await this.wake(task, "failure", this.criticalPrompt(conflictGate)!);
        const inspection = this.inspect(group.executionId, task.taskId);
        return warnings.length ? { ...inspection, durabilityWarning: warnings.join("\n") } : inspection;
      }
      transitionTask(group, task, "landing", "recovery");
      landingGuard = await this.landingParentGuard(group.cwd, preTaskSnapshot) ?? (preTaskSnapshot instanceof Map ? undefined : preTaskSnapshot);
      const landing = await executeWaveLanding(plan, landingCapture);
      if (landing.status !== "landed") throw new Error(`Force-merge landing ended in ${landing.status}.`);
      const paths = [...landing.appliedPaths, ...landing.alreadyAppliedPaths];
      // #126: durable forced-salvage provenance is recorded with the landed
      // state; it never implies review success or a normal checkpoint.
      command.salvage = salvageProvenanceFor(source, commitSha, checkpoint);
      task.summary = source.kind === "checkpoint"
        ? (paths.length > 0
            ? "Stopped task force-merged mechanically into the main workspace; manual workspace inspection is still required to confirm the requested changes are present and correct."
            : "Force-merge checkpoint contains no changes that remain to be landed; manual workspace inspection is still required to determine whether the requested changes are present.")
        : source.kind === "forced_checkpoint"
          ? (paths.length > 0
              ? `Verified checkpoint force-merged into the main workspace from ${describeSalvageSource(source)} despite the operation lifecycle state (${source.reason}); no review success was asserted, so manual inspection is still required to confirm what actually arrived.`
              : "Force-merge checkpoint contains no changes that remain to be landed; manual workspace inspection is still required to determine whether the requested changes are present.")
          : (paths.length > 0
              ? source.supersededCheckpoint
                ? `Salvage force-merge landed ${describeSalvageSource(source)} into the main workspace, superseding verified checkpoint ${source.supersededCheckpoint.ref}; no review success was asserted, so manual inspection is required to confirm what actually arrived.`
                : `Salvage force-merge landed ${describeSalvageSource(source)} into the main workspace without an ordinary checkpoint or review; manual inspection is required to confirm what actually arrived.`
              : "Salvage force-merge identified no remaining changes to land; manual inspection is still required to determine whether the requested changes are present.");
      command.status = "acknowledged";
      command.acknowledgedAt = new Date().toISOString();
      // The landing mutated main (finding 2): run the parent checkpoint as
      // tolerated bookkeeping (preserving the success-path ordering where the
      // checkpoint completes before the landed state becomes visible), then
      // transition to landed unconditionally; save/publish/wake stay tolerated
      // so the landed outcome survives any of them failing.
      await this.completeLandedBookkeeping(task, "parent checkpoint", async () => {
        await this.checkpointParent(reviewWindowId, parentBaseline, landingGuard, group.cwd, paths, { executionId: group.executionId, taskId: task.taskId }, this.landedReviewStatus(task, source));
      });
      if (command.salvage) {
        const salvageProvenance = command.salvage;
        await this.completeLandedBookkeeping(task, "salvage provenance", () =>
          recordSalvageProvenanceIncident(task, salvageProvenance));
      }
      task.manualLandingBase = commitSha;
      transitionTask(group, task, "landed", "recovery");
      await this.completeLandedBookkeeping(task, "durable save", () => this.save(group), "landed", recordWarning);
      await this.completeLandedBookkeeping(task, "association publish", () => this.publishAssociations(), "landed", recordWarning);
      // #117: a model tool call's direct result already confirms this
      // synchronous landing, so the follow-up completion wake is suppressed
      // and its group aggregate is folded into the returned inspection instead.
      let completionAggregate: string | undefined;
      if (isToolResultConfirmedCompletionWake("completion", input.actor)) {
        // #117 review fix: suppression removes only the notification. The
        // actionable-completion watch housekeeping still runs so a stale
        // checkpoint can never fire after this direct-result-confirmed landing.
        this.wakes.suppressWake(task, "completion", { group, task }, "replaced");
        completionAggregate = this.completionAggregateFor(group, task);
      } else {
        await this.completeLandedBookkeeping(task, "completion wake", () =>
          this.wake(task, "completion", source.kind === "checkpoint"
            ? `Task ${task.taskId} force-merged and landed mechanically. This does not verify that the requested changes are present or correct; inspect the main workspace manually before claiming success.`
            : source.kind === "forced_checkpoint"
              ? `Task ${task.taskId} landed its verified checkpoint despite the operation lifecycle state (${source.reason}); no review success was asserted. Inspect the main workspace manually before claiming success.`
              : source.supersededCheckpoint
                ? `Task ${task.taskId} was salvaged and landed from ${describeSalvageSource(source)}, superseding its verified checkpoint ${source.supersededCheckpoint.ref}; no review success was asserted. Inspect the main workspace manually before claiming success.`
                : `Task ${task.taskId} was salvaged and landed from ${describeSalvageSource(source)} without an ordinary checkpoint or review. Inspect the main workspace manually before claiming success.`));
      }
      // Always persist the landed state and any bookkeeping diagnostics recorded
      // after the initial save (e.g., when the first save failed).
      await this.completeLandedBookkeeping(task, "durable save", () => this.save(group), "landed", recordWarning);
      return {
        ...this.inspect(group.executionId, task.taskId),
        ...(completionAggregate ? { completionAggregate } : {}),
        ...(warnings.length ? { durabilityWarning: warnings.join("\n") } : {}),
      };
    } catch (error) {
      const cancelledWhileWaiting = !pending.acquired && pending.abort.signal.aborted;
      // #682: a request whose attachment is gone (owner transition) touches
      // nothing — no activity, no task state, no save — so the next owner's
      // widget and records never see it. Its durable outcome was finalized
      // on the original attachment by the transition (or nothing was recorded).
      if (this.groups.get(group.executionId) !== group) throw error;
      if (cancelledWhileWaiting && pending.cancellationRecorded) throw error;
      if (command.status !== "failed") {
        command.status = "failed";
        command.error = messageOf(error);
      }
      if (cancelledWhileWaiting) {
        // The request was cancelled before it ever entered the source
        // workspace: nothing landed, so keep the pre-merge state and record a
        // clear no-landing outcome instead of implying a merge or checkpoint.
        task.summary = "Force-merge was cancelled while waiting for source workspace access; no checkpoint landed and the main workspace is unchanged.";
        this.addActivity(task, "force_merge", task.summary);
        task.error = undefined;
      } else {
        if (task.state !== "conflicted" && task.state !== "landed") transitionTask(group, task, "paused_recoverable", "error");
        task.error = messageOf(error);
      }
      await this.save(group);
      throw error;
    } finally {
      release?.();
      this.updateIndicator();
    }
  }

  /**
   * #117: `actor` decides whether the per-task completion wakes for landed
   * tasks are delivered (user commands) or folded into this result (model tool
   * calls). Omitted callers predate the model/user split and keep the
   * notifying default.
   */
  async markClean(input?: {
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
    const actor: SubtaskWakeActor = input?.actor ?? "user";
    const effectGuard = input?.effectGuard;
    requireEffectGuard(effectGuard, EFFECT_GUARD_MARK_CLEAN_REVOKED);
    this.refuseMarkCleanDuringLifecycle();
    // Owner epoch this call is admitted under, captured BEFORE it may wait
    // behind an earlier clearance: waiting never transfers authority to
    // whichever owner happens to be attached when the wait ends.
    const epoch = this.detachEpoch;
    // #682: clearances are serialized. Each call snapshots and validates only
    // after every earlier call fully committed or refused, so two calls can
    // never both clear one exact gate, and a later call validates any
    // successor gate installed meanwhile itself.
    const previous = this.markCleanTail;
    let finished!: () => void;
    const tail = new Promise<void>((resolveTail) => { finished = resolveTail; });
    this.markCleanTail = tail;
    try {
      await previous;
      return await this.markCleanSerialized(actor, epoch, effectGuard);
    } finally {
      finished();
    }
  }

  /** Fixed refusals while shutdown or an owner transition (detach, restore) is in flight. */
  private refuseMarkCleanDuringLifecycle(): void {
    if (this.shuttingDown) throw new Error(SHUTDOWN_MARK_CLEAN_REFUSAL);
    if (this.ownerTransitionInFlight()) throw new Error(OWNER_TRANSITION_MARK_CLEAN_REFUSAL);
  }

  private async markCleanSerialized(actor: SubtaskWakeActor, epoch: number, effectGuard?: ControllerEffectGuard): Promise<BackgroundMarkCleanResult> {
    this.refuseMarkCleanDuringLifecycle();
    // Exact gate entries this call validates, read only while its admitting
    // owner is still attached. Only those entries — and only while that owner
    // is still attached — may be cleared.
    if (!this.ownerEpochCurrent(epoch)) throw new Error(OWNER_TRANSITION_MARK_CLEAN_REFUSAL);
    // #682: a guarded caller revoked while it waited behind an earlier clearance.
    requireEffectGuard(effectGuard, EFFECT_GUARD_MARK_CLEAN_REVOKED);
    const entries = this.conflictGates.entries();
    if (entries.length === 0) return { cleared: false, paths: [] };
    // #781: the store holds one gate per source root. If this owner also holds a
    // distinct same-root sibling that could never be installed, clearing the
    // installed gate would silently release the sibling's block, and the
    // sibling's own conflict was never validated here. Refuse the whole call:
    // nothing is validated, cleared, or saved.
    const heldSibling = entries.map((entry) => this.omittedSiblingGateForRoot(entry.gate.sourceRoot))
      .find((gate): gate is BackgroundConflictGate => gate !== undefined);
    if (heldSibling !== undefined) {
      throw new Error(`MarkClean refused: ${heldSibling.sourceRoot} also carries a persisted conflict gate (task ${heldSibling.taskId}) this session could not install, so clearing the installed gate would release an unvalidated block. Resolve that record's conflict, then restart so both gates are enforced; no gate was cleared.`);
    }
    // #25 multi-target: validate every outstanding gate before releasing any —
    // one unresolved target must never clear another target's block. The
    // single-gate message and behavior are unchanged; with several gates each
    // dirty root is named so the remaining work stays actionable. #154: the
    // unresolved-marker/sidecar scan itself lives in ./conflict-gate-store.
    const dirty = await this.conflictGates.unresolvedReasons(entries);
    await this.input.faults?.markCleanValidated?.({ kind: "mark_clean" });
    // #682 owner lifecycle: validation awaited the filesystem. If the owner
    // changed meanwhile (detach, restore), the store, groups, and durable
    // associations now belong to the next owner — possibly with a same-root
    // successor gate whose markers were never validated. Refuse without
    // touching any of it; nothing this call validated was committed.
    if (this.shuttingDown) throw new Error(SHUTDOWN_MARK_CLEAN_REFUSAL);
    if (!this.ownerEpochCurrent(epoch)) throw new Error(OWNER_TRANSITION_MARK_CLEAN_REFUSAL);
    // #682: likewise a guarded caller revoked during validation; nothing it
    // validated is committed. No await follows before the commit below.
    requireEffectGuard(effectGuard, EFFECT_GUARD_MARK_CLEAN_REVOKED);
    if (dirty.length > 0) {
      throw new Error(`Conflict markers remain in: ${dirty.join("; ")}`);
    }
    // A same-owner successor installed (or a concurrent markClean clearing)
    // after the snapshot is not this call's validated gate: skip it.
    const validated = entries.filter((entry) => this.conflictGates.isCurrent(entry));
    if (validated.length === 0) return { cleared: false, paths: [] };
    // #682: a force-merge installs its gate as soon as markers exist, then
    // still records its conflicted outcome (checkpoint, save, publication,
    // wake). Its gate cannot be cleared until that creating operation has
    // settled; refuse promptly instead of waiting here.
    if (validated.some(({ gate }) => this.pendingForceMerges.get(gate.taskId)?.gateChanges?.created.includes(gate) === true)) {
      throw new Error(FORCE_MERGE_SETTLING_MARK_CLEAN_REFUSAL);
    }
    // Irreversible boundary: committing validated clearance mutates task
    // state, durable records, the parent baseline, and the gates. Registered
    // in this same synchronous turn as the shutdown/epoch checks above, so
    // shutdown and any owner transition drain the commit under this owner
    // before cleanup, final persistence, or reuse.
    const changes: OwnerGateChanges = { created: [], cleared: [] };
    this.activeClearances.add(changes);
    const commit = this.commitMarkClean(validated, actor, changes);
    void commit.then(() => this.activeClearances.delete(changes), () => this.activeClearances.delete(changes));
    return this.trackOwnerCommit(commit);
  }

  /** Commit clearance of exactly the validated, still-current gate entries (see markClean). */
  private async commitMarkClean(entries: ConflictGateEntry[], actor: SubtaskWakeActor, changes: OwnerGateChanges): Promise<BackgroundMarkCleanResult> {
    const clearedPaths: string[] = [];
    const cleared: ConflictGateEntry[] = [];
    for (const entry of entries) {
      const { gate, release } = entry;
      // Re-check per entry: an earlier iteration awaited, and a concurrent
      // same-owner markClean may have cleared this exact gate meanwhile.
      if (!this.conflictGates.isCurrent(entry)) continue;
      const group = this.groups.get(gate.executionId);
      const task = group?.tasks.find((candidate) => candidate.taskId === gate.taskId);
      if (task) {
        if (task.conflictCandidate && task.conflictCandidate.manifestPath === gate.manifestPath) {
          task.manualLandingBase = task.conflictCandidate.commitSha;
          delete task.conflictCandidate;
        }
        transitionTask(group!, task, "landed", "conflict");
        task.summary = "Conflict resolution was validated and marked landed.";
        task.updatedAt = new Date().toISOString();
        try {
          await this.save(group!);
        } catch (error) {
          // A later gate's prerequisite is not a follow-up to its clearance.
          // Preserve the refusal without hiding earlier irreversible releases.
          if (!cleared.length) throw error;
          const released = cleared.map(({ gate }) => gate.taskId).join(", ");
          throw new Error(`Conflict gates already cleared for ${released}. Durability warning: clearance incomplete; ${gate.taskId} was not released. ${messageOf(error)}`, { cause: error });
        }
      }
      // #25: same-directory identity guard as checkpointParent — a conflict
      // gate on a foreign target must not merge that repository's files into
      // the parent review baseline.
      // #175: with the landed-change review policy on (and automatic primary
      // review on), the resolved landed diff also remains in the primary
      // review window here (no selective checkpoint after clearance): the
      // resolution is unreviewed evidence, while the gate plus the #175
      // review-readiness blocker kept the unresolved markers out of review
      // until clearance. Only the post-resolution landed state is exposed.
      if (!this.reviewLandedChangesEnabled()) {
        const baseline = activeExchangeBaseline(this.parentReviewState());
        await this.checkpointParent(this.parentReviewState().reviewWindow?.id, baseline,
          baseline?.kind === "snapshot" ? baseline.snapshot : undefined,
          gate.sourceRoot, gate.paths, { executionId: gate.executionId, taskId: gate.taskId }, { reviewed: true }, true);
      }
      // Forget and release only this exact validated entry; a successor gate
      // on the same root keeps both its bookkeeping and its block. Only an
      // entry this call actually removed is reported as cleared or announced.
      if (!this.conflictGates.deleteIfCurrent(entry)) continue;
      release();
      changes.cleared.push(gate);
      cleared.push(entry);
      clearedPaths.push(...gate.paths);
    }
    if (cleared.length === 0) return { cleared: false, paths: [] };
    // #682: every validated gate of this session is released by now, so any
    // holder still overlapping a cleared root belongs to another owner. Record
    // only that such a gate was active at clearance (existence only — never the
    // other holder's task, path, or reason, and no claim about queued work).
    const foreignHeldRoots = new Set(cleared
      .filter(({ gate }) => this.conflictGates.blockedState(gate.sourceRoot).foreign)
      .map(({ key }) => key));
    const warnings: string[] = [];
    try {
      await this.publishAssociations();
    } catch (error) {
      warnings.push(durabilityFailure("Conflict gate clearance committed; associations not durably recorded", error));
    }
    const completionAggregates: BackgroundMarkCleanAggregate[] = [];
    for (const { key, gate } of cleared) {
      const group = this.groups.get(gate.executionId);
      const task = group?.tasks.find((candidate) => candidate.taskId === gate.taskId);
      if (task) {
        this.addActivity(task, "landed", foreignHeldRoots.has(key)
          ? "Conflict resolution validated; this session's conflict gate was cleared. Another overlapping conflict gate was still active at clearance."
          : "Conflict resolution validated; queued landing attempts released.");
        try {
          await this.save(group!);
        } catch (error) {
          warnings.push(durabilityFailure(`Conflict gate cleared for ${task.taskId}; completion activity not durably recorded`, error));
        }
        // #117: a model tool call's direct result already confirms each
        // validated landing, so its completion wake is suppressed and the group
        // aggregate is folded into this result instead.
        if (isToolResultConfirmedCompletionWake("completion", actor)) {
          // #117 review fix: same watch housekeeping as the delivered wake
          // path — folding the aggregate into this result never leaves a stale
          // checkpoint armed or queued for this group.
          this.wakes.suppressWake(task, "completion", { group: group!, task }, "replaced");
          const runtime = finalRuntime(task.state, taskTiming(task).totalMs);
          completionAggregates.push({
            executionId: group!.executionId,
            taskId: task.taskId,
            ...(runtime ? { runtime } : {}),
            aggregate: [
              ...finalRuntimeLines(task.state, taskTiming(task).totalMs),
              this.completionAggregateFor(group!, task),
            ].join("\n"),
          });
        } else {
          await this.wake(task, "completion", `Task ${task.taskId} conflict resolution was validated and landed.`);
        }
      }
    }
    this.updateIndicator();
    return {
      cleared: true, paths: clearedPaths,
      ...(completionAggregates.length ? { completionAggregates } : {}),
      ...(warnings.length ? { durabilityWarning: warnings.join("\n") } : {}),
    };
  }

  /**
   * #117: the group aggregate a suppressed completion wake would have
   * conveyed, built by the same shared formatter (subtask-notifications) the
   * wake path uses, so folded-in tool-result text and delivered wakes cannot
   * drift.
   */
  private completionAggregateFor(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): string {
    return completionGroupAggregateLines(group, this.schedulingSnapshot(group, task)).join("\n");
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
    return this.formatConflictPrompt(gate ? [gate] : this.conflictGates.list());
  }

  private formatConflictPrompt(gates: BackgroundConflictGate[]): string | undefined {
    if (gates.length === 0) return undefined;
    return [
      "CRITICAL REVIEW-GATE WORKSPACE CONFLICT:",
      ...gates.flatMap((target) => [
        `Execution ${target.executionId}, task ${target.taskId} materialized merge conflicts in the source workspace ${target.sourceRoot}.`,
        `Conflicted paths: ${target.paths.join(", ")}.`,
        `Gate detail: ${target.reason}`,
      ]),
      "Automatic task landings into these targets are blocked. Resolve these files now, verify each workspace, then call SubtasksMarkClean.",
      "Do not claim any of these workspaces is clean or continue unrelated source mutations while a gate remains active.",
    ].join("\n");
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
    const conflictPrompt = this.formatConflictPrompt(this.conflictGates.blockingGates(group.cwd));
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
      for (const pending of [...this.pendingForceMerges.values()]) {
        try {
          pending.abort.abort(new Error(
            "Force-merge cancelled: the application is shutting down while the merge waited for source workspace access; no checkpoint landed and the main workspace is unchanged.",
          ));
        } catch (error) {
          this.recordShutdownFailure(error);
        }
      }
      for (const group of this.groups.values()) {
        for (const task of group.tasks) {
          if (!isActiveTaskState(task.state)) continue;
          transitionTask(group, task, "stopped_for_application_exit", "shutdown");
          task.summary = this.runtimes.has(task.taskId)
            ? "Stopping executor for application shutdown."
            : "Queued task stopped before dispatch for application shutdown.";
          task.updatedAt = new Date().toISOString();
        }
        // A rejected save is a durability failure, not a reason to skip the
        // remaining groups or the abort/settlement phase below.
        await attempt(() => this.save(group));
      }
      for (const runtime of [...this.runtimes.values()]) {
        try {
          runtime.abort.abort(new Error("session_shutdown"));
        } catch (error) {
          this.recordShutdownFailure(error);
        }
      }
      await Promise.allSettled([...this.runtimes.values()].map((runtime) => runtime.promise));
      await Promise.allSettled([...this.pendingForceMerges.values()].map((pending) => pending.done));
      // #682: a markClean already committing validated clearance settles under
      // this owner before cleanup and final persistence, so a cleared gate is
      // never left installed (and persisted) for a group cleanup then removes.
      // New and post-validation markClean calls are refused while shutting down.
      await attempt(() => this.drainOwnerCommits());
      await attempt(() => this.quiesceSaveTails());
      await attempt(() => this.cleanupSettledArtifacts((error) => {
        this.recordShutdownFailure(error);
      }));
      // cleanupSettledArtifacts may itself save; quiesce again so shutdown alone
      // guarantees no save-tail entries remain (settled tails prune themselves,
      // but the prune callback can still be queued when cleanup returns).
      await attempt(() => this.quiesceSaveTails());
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

  /**
   * L9: wait for every pending save tail so all required durable writes have
   * quiesced (each settled tail also prunes itself), then drop any remaining
   * tail bookkeeping. Must only be called once no further saves for the
   * affected groups can be started, so clearing cannot strand an in-flight
   * write or let a later write overtake an earlier one.
   */
  private async quiesceSaveTails(onQuiesced?: () => void): Promise<void> {
    for (;;) {
      const entries = [...this.saveTails.entries()];
      if (entries.length === 0) break;
      await Promise.all(entries.map(([, tail]) => tail.catch(() => undefined)));
      // Delete each awaited tail by exact identity so the loop makes progress
      // even if a settled tail never ran its own self-prune callback.
      for (const [executionId, tail] of entries) {
        if (this.saveTails.get(executionId) === tail) this.saveTails.delete(executionId);
      }
    }
    this.saveTails.clear();
    // Run lifecycle finalization in the same synchronous turn as the final
    // empty check, leaving no gap in which an attached group could start a
    // save that would register a tail only after quiescence ended.
    onQuiesced?.();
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
        && !this.gateForTask(group.executionId, task.taskId));
      const allSettledAndUngated = () => settled.length === group.tasks.length && !this.gateForGroup(group);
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
        const archiveDir = join(group.root, "tasks");
        for (const entry of await readdir(archiveDir).catch(() => [] as string[])) {
          if (!entry.endsWith(".json") || entry === "index.json") continue;
          let archived: BackgroundTaskRecord | undefined;
          try {
            archived = await this.loadArchivedTask(group, entry.slice(0, -".json".length));
          } catch {
            // Unauthenticated archives grant no wave cleanup authority.
            continue;
          }
          if (!archived) continue;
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
        this.legacyArchiveHandles.delete(executionId);
        for (const [taskId, entry] of this.archivedTasks) {
          if (entry.executionId === executionId || settled.some((task) => task.taskId === taskId)) {
            this.archivedTasks.delete(taskId);
          }
        }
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
      this.restoreOmittedSiblingGates.clear();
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
    this.fenceOwnerOperations();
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
      await this.quiesceSaveTails(() => {
        if (this.detachEpoch === epoch) beforeClear?.();
        // Capture ownership admitted or launched while save tails drained,
        // before clearing the maps that provide its exact liveness evidence.
        this.retainRetiredCensus(this.associations(), false, true);
        const outstandingOwnedWork = [...this.groups.values()]
          .some((group) => group.tasks.some((task) => this.taskOwnsUnsettledWork(task)))
          || [...this.activeTasks.values()].some(({ task }) => this.taskOwnsUnsettledWork(task));
        const outstandingIntent = this.runtimes.size > 0 || this.pendingForceMerges.size > 0
          || this.continuationAdmissions.size > 0 || this.startAdmissions > 0
          || [...this.groups.values()].some((group) => group.tasks.some((task) =>
            task.state !== "queued" && isActiveTaskState(task.state) && !this.runtimes.has(task.taskId)));
        this.groups.clear();
        this.activeTasks.clear();
        this.runtimes.clear();
        this.pendingForceMerges.clear();
        // #682: crossed clearances were drained above; calls still queued or
        // validating belong to the detached owner and refuse on their epoch,
        // so the next owner's clearances never wait behind them.
        this.markCleanTail = Promise.resolve();
        this.censusRevision += 1;
        this.archivedTasks.clear();
        this.legacyArchiveHandles.clear();
        // Issue #222: no pending launch-notice gate survives detach; a later
        // session's notifications are never held behind this session's notice.
        this.wakes.clearLaunchNoticeGates();
        this.wakes.clearReviewWakes();
        this.recentActivity = [];
        this.active = 0;
        for (const lease of this.workerReservations) lease.release();
        this.workerReservations.clear();
        this.reservedLaunches.clear();
        this.shuttingDown = false;
        this.pumpRequested = false;
        this.pumpRequestedRestore = undefined;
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
  private async failScheduledRoute(
    queued: QueuedTask,
    epoch: number,
    restoreFinalOwner?: symbol,
  ): Promise<void> {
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
      const noticeOwnerCurrent = this.detachEpoch === epoch
        && this.detaching === 0
        && this.groups.get(queued.group.executionId) === queued.group
        && (this.activeOwnerRestore === undefined || this.activeOwnerRestore === restoreFinalOwner);
      if (noticeOwnerCurrent) {
        try {
          await this.input.notify?.([`review gate: ${message}${unsaved}`, ...runtimes].join("\n"));
        } catch {
          // Best-effort; the failure is already recorded on the task.
        }
      }
    }
  }

  /** Still attached, queued and without a worker, after any await in the scheduler. */
  private awaitsDispatch({ group, task }: QueuedTask): boolean {
    return this.groups.get(group.executionId) === group && task.state === "queued" && !this.hasAssignedWorker(task);
  }

  /** #1442: say why a task was passed over. Best effort: its save just failed. */
  private async reportUnsavedDispatchWarning({ task }: QueuedTask, error: unknown): Promise<void> {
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

  private async pump(restoreFinalOwner?: symbol): Promise<void> {
    if (this.shuttingDown || this.detaching > 0) return;
    if (this.pumping) {
      this.pumpRequested = true;
      if (restoreFinalOwner !== undefined) this.pumpRequestedRestore = restoreFinalOwner;
      return;
    }
    this.pumping = true;
    // #1442: tasks this pass left queued because their warning was not saved.
    // A later pass considers them again; nothing schedules one for them.
    const passedOver = new Set<BackgroundTaskRecord>();
    const epoch = this.detachEpoch;
    // A failure during shutdown, detach, or a restore owner handoff ends the
    // pass. The final restore pump carries its exact owner token: it may run
    // after the gates are installed, but a superseding restore remains fenced.
    const stopping = () => this.shuttingDown || this.detaching > 0 || this.detachEpoch !== epoch
      || (this.activeOwnerRestore !== undefined && this.activeOwnerRestore !== restoreFinalOwner);
    const dispatchable = (
      queued: QueuedTask,
      pendingContinuation: BackgroundTaskRecord["pendingContinuation"],
    ): boolean => !stopping()
      && this.awaitsDispatch(queued)
      && queued.task.pendingContinuation === pendingContinuation;
    try {
      const maxWorkers = this.workerLimit();
      while (this.occupiedWorkers() < maxWorkers) {
        let launched = false;
        for (const queued of this.queuedTasks()) {
          // An earlier task in this list may have awaited.
          if (passedOver.has(queued.task) || !this.awaitsDispatch(queued)) continue;
          if (stopping()) return;
          const pendingContinuation = queued.task.pendingContinuation;
          let route = this.routeForGroup(queued.group);
          if (route.length === 0) {
            // Issue #26: an ordinary group with no global route keeps the
            // existing silent-skip behavior; a scheduled group with a PINNED
            // resource that no longer resolves fails closed instead of
            // queueing forever — each queued task gets one actionable failure.
            if (queued.group.scheduledWorkerResourceId !== undefined) {
              await this.failScheduledRoute(queued, epoch, restoreFinalOwner);
              if (stopping()) return;
            }
            continue;
          }
          const requiredEntry = pendingContinuation
            ? await continuationEntryId(queued.task).catch(() => undefined)
            // #673: a chosen model whose launch an application exit cut short.
            : queued.task.requestedModel !== undefined ? queued.task.executorEntryId : undefined;
          // That lookup awaited: re-check the owner and task before routing or
          // acquiring a lease, including when the lookup succeeded.
          if (!dispatchable(queued, pendingContinuation)) {
            if (stopping()) return;
            continue;
          }
          if (pendingContinuation) route = this.routeForGroup(queued.group);
          if (this.occupiedWorkers() >= this.workerLimit()) break;
          const lease = requiredEntry && route.some((entry) => entry.entryId === requiredEntry)
            ? this.pool.tryAcquireRouteEntry(requiredEntry, route)
            : this.pool.tryAcquireRoute(route);
          if (!lease) continue;
          this.workerReservations.add(lease);
          let leaseHeld = true;
          const release = () => {
            if (!leaseHeld) return;
            leaseHeld = false;
            this.workerReservations.delete(lease);
            lease.release();
          };
          try {
            if (!dispatchable(queued, pendingContinuation)) {
              if (stopping()) return;
              continue;
            }
            const currentConfigDigest = configDigest(this.input.config);
            const settingsChanged = Boolean(
              queued.task.pendingContinuation
              && queued.task.lastRuntimeConfigDigest
              && queued.task.lastRuntimeConfigDigest !== currentConfigDigest,
            );
            const executorChanged = Boolean(requiredEntry && lease.entry.entryId !== requiredEntry);
            if (settingsChanged || executorChanged) {
              const warning = executorChanged && !pendingContinuation
                ? `Current /review-settings no longer offer ${queued.task.requestedModel}, the model chosen for ${queued.task.taskId}; starting it with ${workerModelName(lease.entry.selection)} instead.`
                : executorChanged
                ? `Current /review-settings no longer selects prior executor ${requiredEntry}; restarting ${queued.task.taskId} with ${lease.entry.entryId} from its durable checkpoint may change behavior.`
                : `Current /review-settings differ from the settings used by the prior ${queued.task.taskId} run; the restart will use the current values and may behave differently.`;
              queued.task.summary = warning;
              this.addActivity(queued.task, "configuration", warning);
              // The warning must be durable before the task starts.
              try {
                await this.save(queued.group);
              } catch (error) {
                // Release before reporting so other eligible work can use the
                // slot while this task is passed over for this pass.
                release();
                if (stopping()) return;
                passedOver.add(queued.task);
                if (dispatchable(queued, pendingContinuation)) {
                  await this.reportUnsavedDispatchWarning(queued, error);
                  if (stopping()) return;
                }
                continue;
              }
              // A successful save can cross a detach or shutdown too. Do not
              // show a stale warning or carry the lease into another owner.
              if (!dispatchable(queued, pendingContinuation)) {
                if (stopping()) return;
                continue;
              }
              // Showing it is best effort. Capture a failure until after the
              // same owner/dispatchability check used for a successful display.
              let displayFailed = false;
              let displayError: unknown;
              try {
                await this.input.notify?.(`review gate: ${warning}`);
              } catch (error) {
                displayFailed = true;
                displayError = error;
              }
              if (!dispatchable(queued, pendingContinuation)) {
                if (stopping()) return;
                continue;
              }
              if (displayFailed) {
                this.addActivity(queued.task, "configuration", `The settings-change warning was saved but could not be shown: ${messageOf(displayError)}`);
              }
            }
            // Every await above can have terminalized this task, replaced its
            // pending work, or detached its group. Re-check immediately before
            // transferring the lease to launch; the inner finally releases it
            // on every other exit.
            if (!dispatchable(queued, pendingContinuation)) {
              if (stopping()) return;
              continue;
            }
            this.workerReservations.delete(lease);
            queued.task.lastRuntimeConfigDigest = currentConfigDigest;
            this.launch(queued.group, queued.task, lease);
            leaseHeld = false;
            launched = true;
            break;
          } finally {
            release();
          }
        }
        if (!launched) break;
      }
    } finally {
      this.pumping = false;
      // A request that survives a completed detach belongs to the current
      // owner: detach clears earlier ones. The new pass captures its own epoch.
      if (this.pumpRequested && !this.shuttingDown && this.detaching === 0) {
        const requestedRestore = this.pumpRequestedRestore ?? restoreFinalOwner;
        this.pumpRequested = false;
        this.pumpRequestedRestore = undefined;
        void this.pump(requestedRestore);
      }
    }
  }

  private launch(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, lease: ExecutorPoolLease): void {
    const abort = new AbortController();
    this.active += 1;
    const executionActiveBeforeLaunch = group.tasks.filter((candidate) => this.runtimes.has(candidate.taskId)).length;
    group.peakConcurrency = Math.max(group.peakConcurrency ?? 0, executionActiveBeforeLaunch + 1);
    task.executorEntryId = lease.entry.entryId;
    // #673: a chosen model is reported beside the current worker from launch on.
    if (task.requestedModel !== undefined) {
      applyExecutorIdentity(task, { executorSelection: { ...lease.entry.selection } });
    }
    // #467: a capture rejection describes one prior launch attempt only.
    task.captureRejection = undefined;
    // #237: per-kind lifecycle runners (research/in-place/wave) receive only
    // their narrow capability slices; the controller keeps admission, runtime
    // registration, lease lifecycle, and handleLaunchRejection terminalization.
    // The optional lifecycleRunner seam substitutes only the runner itself.
    const startedAt = new Date().toISOString();
    const queuedAt = task.stateHistory?.at(-1)?.at;
    logTaskEvent(group, task, {
      event: "subtask.launch",
      outcome: "started",
      reason: task.pendingContinuation ? "follow-up" : "initial",
      count: this.active,
      waitMs: queuedAt === undefined ? undefined : Math.max(0, Date.parse(startedAt) - Date.parse(queuedAt)),
    });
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
    let settled = false;
    const epoch = this.detachEpoch;
    const ownsGroup = () => this.ownerEpochCurrent(epoch) && this.groups.get(group.executionId) === group;
    const active = () => !settled && !abort.signal.aborted && ownsGroup();
    // Corrections, retries and failover reuse this launch. Only a new launch
    // (including a continuation) takes a fresh settings snapshot.
    const messagesEnabled = this.input.workerMessagesEnabled?.() ?? workerMessagesEnabled(this.input.config);
    const reportedUnavailable = new Set<string>();
    const lifecycle = withWatchObserver(
      (source, payload) => this.wakes.observeWatch(group.executionId, task.taskId, source, payload),
      () => withWorkerMessages((adapter) => {
        if (!messagesEnabled || !active()) return undefined;
        return this.wakes.workerChannel(group, task, adapter, active, ownsGroup,
          this.input.workerMessageDeliveryCurrent?.(), reportedUnavailable);
      }, run),
      () => !settled && !abort.signal.aborted && this.groups.get(group.executionId) === group
        && this.wakes.watchesEvents(group.executionId, task.taskId),
    );
    const promise = lifecycle
      .catch((error) => this.handleLaunchRejection(group, task, error))
      .finally(() => {
        settled = true;
        // executeWave/continuation owns normal lease release. This is idempotent
        // and covers failures before ownership was handed down.
        lease.release();
        this.runtimes.delete(task.taskId);
        this.censusRevision += 1;
        // The owned executor runtime actually settled: reconcile its token
        // against the remaining ownership (state, force-merge, operation).
        this.syncOwnedTask(task);
        this.active = Math.max(0, this.active - 1);
        this.updateIndicator();
        this.signalActivityReadiness();
        void this.pump();
      });
    this.runtimes.set(task.taskId, { abort, promise, startedAt, controlStatus: "pending" });
    this.censusRevision += 1;
    this.updateIndicator();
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
    const runtime = this.runtimes.get(task.taskId);
    if (runtime && (isWaveChildCloseUnconfirmedError(error) || isCleanupUnconfirmed(error))) {
      runtime.captureCloseUnconfirmed = messageOf(error);
    }
    // A later ordinary failure does not settle a child this run already reported.
    const closeUnconfirmed = isWaveChildCloseUnconfirmedError(error) || isCleanupUnconfirmed(error)
      || runtime?.captureCloseUnconfirmed !== undefined;
    // Nor does it replace the report of that child.
    const reported = runtime?.captureCloseUnconfirmed, cause = messageOf(error);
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
    if (task.state === "conflicted" && runtime?.conflictWakeSent) return;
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

  /** The outstanding gate for one execution group, if any (at most one per group). */
  private gateForGroup(group: BackgroundExecutionGroup): BackgroundConflictGate | undefined {
    // #781: a same-root sibling this owner could not install still protects its
    // group exactly as an installed gate does — it is never retired or cleaned.
    return this.conflictGates.forExecution(group.executionId)
      ?? [...this.restoreOmittedSiblingGates.values()].find((gate) => gate.executionId === group.executionId);
  }

  /** The outstanding gate for one exact task, if any. */
  private gateForTask(executionId: string, taskId: string): BackgroundConflictGate | undefined {
    return this.conflictGates.forTask(executionId, taskId)
      ?? this.omittedSiblingGateForTask(executionId, taskId);
  }

  /** #781: the owner-held same-root sibling gate for one exact task, if any. */
  private omittedSiblingGateForTask(executionId: string, taskId: string): BackgroundConflictGate | undefined {
    return [...this.restoreOmittedSiblingGates.values()]
      .find((gate) => gate.executionId === executionId && gate.taskId === taskId);
  }

  /** #781: an owner-held same-root sibling gate blocking this source root. */
  private omittedSiblingGateForRoot(sourceRoot: string): BackgroundConflictGate | undefined {
    const key = resolve(sourceRoot);
    return [...this.restoreOmittedSiblingGates.values()].find((gate) => resolve(gate.sourceRoot) === key);
  }

  private parentReviewState(): ReviewGateState {
    return this.input.parentReview?.state() ?? this.input.state;
  }

  /** #175: the landed-change review policy ledger (./parent-checkpoint-ledger)
   *  owns the parent-checkpoint invariants; these remain the single delegate
   *  seam for the staying force-merge/mark-clean transactions and tests. */
  private reviewLandedChangesEnabled(): boolean {
    return this.ledger.reviewLandedChangesEnabled();
  }

  /** #175: establish the subtask-review status of this task's landing
   *  outcome from its settled result, optionally qualified by an explicit
   *  force-merge landing source. */
  private landedReviewStatus(
    task: BackgroundTaskRecord,
    forceMergeSource?: ForceMergeLandingSource,
  ): LandedReviewStatus {
    return landedReviewStatusOf(task.result?.taskResults[0], forceMergeSource);
  }

  private async preTaskParentChanges(sourceRoot: string): Promise<Map<ReviewCheckpointDescriptor, Set<string>>> {
    return this.ledger.preTaskParentChanges(sourceRoot);
  }

  private async landingParentGuard(
    sourceRoot: string,
    admission: WorkspaceSnapshot | Map<ReviewCheckpointDescriptor, Set<string>> | undefined,
  ): Promise<Map<ReviewCheckpointDescriptor, Set<string>> | undefined> {
    return this.ledger.landingParentGuard(sourceRoot, admission);
  }

  private async checkpointParent(
    reviewWindowId: number | undefined,
    taskBaseline: ReviewBaseline | undefined,
    before: WorkspaceSnapshot | Map<ReviewCheckpointDescriptor, Set<string>> | undefined,
    sourceRoot: string,
    landedPaths: string[],
    faultContext: BackgroundFaultContext = {},
    landedReview?: LandedReviewStatus,
    conflictResolution = false,
  ): Promise<void> {
    return this.ledger.checkpointParent(reviewWindowId, taskBaseline, before, sourceRoot, landedPaths, faultContext, landedReview, conflictResolution);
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
    runtime: RuntimeTaskHandle,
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
          if (task.generation !== generation || this.runtimes.get(task.taskId) !== runtime || task.state === "landed") {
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
   * delivery. This delegate keeps the single controller-side wake identity
   * used by every lifecycle and command path.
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
    return taskOwnsUnsettledWork(task, this.runtimes.has(task.taskId), this.pendingForceMerges.has(task.taskId));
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
    return taskHasActiveIntent(task, this.pendingForceMerges.has(task.taskId));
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

  private queuedTasks(): QueuedTask[] {
    return [...this.activeTasks.values()].filter(({ task }) =>
      task.state === "queued" && !this.hasAssignedWorker(task));
  }

  private schedulingSnapshot(group: BackgroundExecutionGroup, releasingTask?: BackgroundTaskRecord): BackgroundSchedulingSnapshot {
    const configuredWorkerLimit = this.workerLimit();
    const releasingEntryId = releasingTask && this.runtimes.has(releasingTask.taskId)
      ? releasingTask.executorEntryId
      : undefined;
    const releasingActiveWorker = releasingEntryId ? 1 : 0;
    const activeWorkers = Math.max(0, this.occupiedWorkers() - releasingActiveWorker);
    const pool = this.pool.capacitySnapshot(releasingEntryId);
    const availableWorkerSlots = Math.max(0, configuredWorkerLimit - activeWorkers);
    return {
      configuredWorkerLimit,
      configuredPoolCapacity: pool.totalCapacity,
      activeWorkers,
      activePoolLeases: pool.activeLeases,
      availableWorkerSlots,
      availablePoolSlots: pool.availableSlots,
      estimatedImmediatelyAvailableSlots: Math.min(availableWorkerSlots, pool.availableSlots),
      dispatchPending: group.tasks.filter((task) => this.queuedDispatchState(task) === "waiting_for_capacity").length,
      dispatchAssigned: group.tasks.filter((task) => this.queuedDispatchState(task) === "assigned_starting").length,
      globallyDispatchPending: this.queuedTasks().length,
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
      return await this.saveGroup(group);
    } catch (error) {
      this.recordShutdownFailure(error);
      throw error;
    }
  }

  private async saveGroup(group: BackgroundExecutionGroup): Promise<PersistedGroupRevision> {
    if (this.groups.get(group.executionId) !== group) {
      throw new Error(`Execution ${group.executionId} was detached before it could be saved.`);
    }
    this.censusRevision += 1;
    // Everything up to the tail registration is synchronous: once save() has
    // been entered, its tail is registered before any other code can run, so
    // quiescing the tail map can never miss a save that is already in flight.
    group.revision += 1;
    group.updatedAt = new Date().toISOString();
    // Group/archive serialization (archive selection and reuse, integrity
    // hashing, exact JSON shapes) is delegated to the group store; this method
    // keeps the attachment guard, revision bookkeeping, fault seam, and L9
    // save-tail ordering. Archive-reuse metadata is scoped per execution and
    // pending legacy membership handles are persisted via the authenticated
    // archive index before the manifest drops their references. State
    // mutations always precede save(), so the active-task index is
    // synchronized in this synchronous section: widget and scheduler reads
    // never traverse settled history.
    this.syncActiveTasks(group);
    this.wakes.retireSettledTaskWatches(group);
    // Owned-work observation: reflect this group's authoritative active set in
    // the process-local registry (inert unless the reporter opted in).
    this.reconcileOwnedActivity(group);
    const priorArchives = this.priorArchivesFor(group);
    const legacyHandles = this.legacyArchiveHandles.get(group.executionId);
    const pendingLegacyHandles = legacyHandles && !legacyHandles.persisted ? legacyHandles.entries : undefined;
    const serialized = serializeGroupSnapshot(group, priorArchives, pendingLegacyHandles);
    // Size of the pending legacy set serialized into this save's index body
    // (the map is live and may be retired further by earlier chained tails).
    const legacySizeAtSerialize = pendingLegacyHandles ? pendingLegacyHandles.size : -1;
    let returnedSnapshot = serialized.snapshot;
    // Freeze the hook context with the snapshot it guards; the hook itself
    // still runs inside the serialized chain so it can gate the write.
    const faultContext: BackgroundFaultContext = {
      executionId: group.executionId,
      taskStates: group.tasks.map((candidate) => candidate.state),
    };
    const prior = this.saveTails.get(group.executionId) ?? Promise.resolve();
    const next = prior.then(async () => {
      // The fault hook runs inside the serialized chain, immediately before
      // this save's durable writes; a throwing hook rejects `next` while the
      // registered tail (its caught twin) still settles and prunes itself.
      await this.input.faults?.save?.(faultContext);
      // Review pass 2: a continuation may reactivate an evicted candidate
      // after this save was serialized but before its durable tail ran. Never
      // persist a manifest that evicts a task that is no longer settled: the
      // recomputation is bounded (inline state) and keeps the persisted
      // aggregates truthful.
      let effective = serialized;
      if (serialized.evictedTaskIds.some((taskId) => {
        const candidate = group.tasks.find((item) => item.taskId === taskId);
        return candidate !== undefined && !isArchivableTaskState(candidate.state);
      })) {
        effective = serializeGroupSnapshot(group, priorArchives, pendingLegacyHandles);
      }
      await writeGroupSnapshot(group.root, effective);
      for (const archive of effective.archiveWrites) {
        this.archivedTasks.set(this.archiveHandleKey(group.executionId, archive.taskId), {
          updatedAt: archive.updatedAt,
          integritySha256: archive.integritySha256,
          executionId: group.executionId,
        });
      }
      if (effective.archiveIndexWrite) {
        // The membership index now durably covers these legacy handles — as
        // long as the durable set still matches what this save serialized.
        // Review pass 4: a concurrent chained tail may retire entries this
        // tail's pre-captured index body still lists; a size drift (entries
        // only ever shrink) marks the index stale so the next save rewrites
        // it instead of leaving persisted=true over an inexact index.
        if (legacyHandles) {
          legacyHandles.persisted = legacyHandles.entries.size === legacySizeAtSerialize;
        }
      }
      // Review pass 3: retire the legacy handle of every task the manifest now
      // durably holds inline — AFTER the durable write, so a crash between the
      // index and manifest renames leaves the old index still vouching for the
      // (still archive-only) task. The retirement only marks the index stale;
      // the next save rewrites it without the retired entries, and stale
      // entries are harmless in the meantime because legacy hashes never
      // authenticate version-2 archives.
      if (legacyHandles) {
        for (const task of group.tasks) {
          if (legacyHandles.entries.delete(task.taskId)) legacyHandles.persisted = false;
        }
      }
      // Finding 15 compaction runs only after the durable write succeeded:
      // settled tasks evicted from the bounded inline window keep their
      // independently addressed, execution-bound archive files, their
      // archive-reuse handles are retired, and the live settledArchivedCount
      // advances by the number of records actually spliced out (a delta, so a
      // concurrent re-admission decrement between serialization and this tail
      // can never be clobbered). Recovery wave roots are deliberately kept:
      // the archived record retains its continuation bundle pointing into that
      // root, so exact-handle continuation must be able to rehydrate its
      // checkpoint; wave-root retirement stays with the explicit
      // cleanupSettledArtifacts lifecycle. A failed write leaves the inline
      // record untouched, so the next save recomputes the same eviction.
      if (effective.evictedTaskIds.length > 0) {
        let evictedNow = 0;
        for (const taskId of effective.evictedTaskIds) {
          const index = group.tasks.findIndex((candidate) => candidate.taskId === taskId);
          if (index < 0) continue;
          // A continuation may have reactivated this task after serialization:
          // never splice a task that is no longer settled.
          if (!isArchivableTaskState(group.tasks[index]!.state)) continue;
          evictedNow += 1;
          group.tasks.splice(index, 1);
          this.archivedTasks.delete(this.archiveHandleKey(group.executionId, taskId));
          // Retention note: the evicted record's wave root (and any research
          // report under it) intentionally outlives compaction so the archived
          // continuation bundle stays rehydratable; wave-root retirement stays
          // with the explicit cleanup lifecycle, never with compaction.
        }
        group.settledArchivedCount = (group.settledArchivedCount ?? 0) + evictedNow;
      }
      returnedSnapshot = effective.snapshot;
    });
    const tail = next.catch(() => undefined);
    this.saveTails.set(group.executionId, tail);
    // L9: prune the tail once it settles so the map stays bounded. The prune
    // fires only while this exact promise is still the registered tail, so an
    // older save can never delete a newer tail: the caller-visible `next`
    // promise still propagates failures, and later saves keep chaining on the
    // registered tail, preserving write ordering.
    void tail.then(() => {
      if (this.saveTails.get(group.executionId) === tail) this.saveTails.delete(group.executionId);
      this.signalActivityReadiness();
    });
    await next;
    return {
      // Review pass 3: reflects the snapshot actually durably written when the
      // tail had to re-serialize (a serialized eviction target was reactivated).
      revision: returnedSnapshot.revision,
      updatedAt: returnedSnapshot.updatedAt,
      peakConcurrency: returnedSnapshot.peakConcurrency ?? 0,
      integritySha256: returnedSnapshot.integritySha256,
    };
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

function durabilityFailure(effect: string, error: unknown): string {
  return `${effect}. Durability warning: follow-up persistence failed. Do not resend; inspect state before recovery. ${messageOf(error)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
