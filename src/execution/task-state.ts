/**
 * Pure background-task state: types, lifecycle transitions, timing
 * accumulation, activity history, history normalization, and progress-phase
 * mapping (finding 13). Everything here is deterministic bookkeeping over a
 * single task record — no I/O, no persistence, no widget or notification
 * formatting. The controller owns scheduling, transactions, and delivery; the
 * group store owns durable format mechanics.
 */
import { randomUUID } from "node:crypto";
import type { ExecutorSelection } from "../config";
import type { ReattachmentBundle } from "./operation-record";
import type { ContinuationProgressUpdate, SubtaskDispatchRecord, SubtaskProgressPhase } from "./types";
import type { WaveProgressUpdate, WaveResult } from "./wave-controller";
import type { WaveWorkerResult, WaveWorkerTask } from "./wave-worker";
import { normalizeExecutorToolCatalog, stripLegacyCatalogFields } from "./tool-catalog";
import { normalizeWorkerReviewEvidencePolicy } from "./review-evidence-policy";

/** Bounded per-task activity history retained durably and in memory. */
export const MAX_ACTIVITY = 200;
/** Bounded per-task state-transition history retained durably and in memory. */
export const MAX_STATE_HISTORY = 64;

export const BACKGROUND_TASK_STATES = [
  "queued",
  "capturing",
  "running",
  "reviewing",
  "accepted",
  "waiting_to_land",
  "landing",
  "landed",
  "reported",
  "failed",
  "interrupted",
  "conflicted",
  "paused_recoverable",
  "stopped_for_application_exit",
] as const;

export type BackgroundTaskState = typeof BACKGROUND_TASK_STATES[number];
/**
 * The subtask worker kinds. `execute` isolates each task in a managed wave
 * worktree and lands reviewed changes; `research` is read-only and reports;
 * `inplace` (#220) runs a write-capable executor directly in the group's
 * launch-selected workspace — any existing directory, Git or not — with no
 * capture/landing and an own reviewer of attributable changes.
 */
export type BackgroundTaskKind = "execute" | "research" | "inplace";

/** Kinds whose executor writes directly into the selected workspace without wave capture/landing. */
export function isInPlaceKind(kind: BackgroundTaskKind): boolean {
  return kind === "inplace";
}

/**
 * The route key a kind draws its worker resources from. In-place workers share
 * the write-capable executor pool (`execute` route) by design (#220): they run
 * with the same authorized file/CLI/API capabilities an execute worker gets,
 * just directly in the selected workspace instead of a managed worktree.
 */
export function workerRouteKeyForKind(kind: BackgroundTaskKind): "execute" | "research" {
  return kind === "research" ? "research" : "execute";
}

/** True when the kind is write-capable (execute, in-place) for review/landing semantics. */
export function isWriteCapableKind(kind: BackgroundTaskKind): boolean {
  return kind === "execute" || kind === "inplace";
}

const ACTIVE_TASK_STATES: ReadonlySet<BackgroundTaskState> = new Set([
  "queued",
  "capturing",
  "running",
  "reviewing",
  "accepted",
  "waiting_to_land",
  "landing",
]);

export function isActiveTaskState(state: BackgroundTaskState): boolean {
  return ACTIVE_TASK_STATES.has(state);
}

export function isInterruptibleTaskState(state: BackgroundTaskState): boolean {
  return isActiveTaskState(state);
}

export function isForceMergeCandidateTaskState(state: BackgroundTaskState): boolean {
  return !isActiveTaskState(state);
}

export type BackgroundTaskDefinition = WaveWorkerTask;

/**
 * #126: durable provenance for a force-merge that landed without the ordinary
 * verified-checkpoint path — either an explicit override of a lifecycle refusal
 * against a genuinely verified checkpoint, or a salvaged snapshot of worker
 * work. Presence never implies review success or a normal checkpoint; it is
 * evidence that the landing was forced and must be inspected manually.
 */
export interface ForceMergeSalvageProvenance {
  /** Why ordinary landing was unavailable at request time. */
  reason: string;
  /** Where the landed snapshot came from. */
  sourceKind: "verified_checkpoint" | "worktree" | "retained_ref";
  branchName?: string;
  headSha?: string;
  refName?: string;
  candidateCommit: string;
  candidateRef: string;
  /** Paths transferred into the target. */
  attributedPaths: string[];
  /** Base-only paths the source abandoned; preserved in the target, not deletions. */
  baselineOnlyPaths: string[];
  /** Paths whose ownership could not be proven; not transferred. */
  ambiguousPaths: string[];
  /** #126 correction: set when this salvage superseded a verified checkpoint
   * that did not carry all identified retained work. Presence never implies
   * review success; it records which checkpoint was subsumed. */
  supersededCheckpoint?: { commitSha: string; ref: string };
}

export interface BackgroundCommandRecord {
  instructionId: string;
  action: "continue" | "steer" | "interrupt" | "force_merge";
  actor: "model" | "user" | "system";
  /** Steer only: request turn interruption before delivery (issue #63). Canonical flag for the whole producer/consumer path. */
  interrupt?: boolean;
  /**
   * #179 continue only: explicit same-worktree continuation of a stopped
   * execute task without a verified checkpoint. The canonical controller-side
   * record of the opt-in; `pendingContinuation` points at this command by
   * instructionId and never duplicates the flag.
   */
  inPlace?: true;

  text?: string;
  mode?: string;
  status: "queued" | "delivered" | "acknowledged" | "failed";
  createdAt: string;
  deliveredAt?: string;
  acknowledgedAt?: string;
  error?: string;
  /** #126: present when this force-merge landed via forced salvage. */
  salvage?: ForceMergeSalvageProvenance;
}

export interface BackgroundActivityEvent {
  sequence: number;
  at: string;
  phase: string;
  message: string;
}

export interface BackgroundStateTransition {
  sequence: number;
  state: BackgroundTaskState;
  at: string;
  generation: number;
}

export interface BackgroundTaskTimingSummary {
  queueMs: number;
  captureMs: number;
  executionMs: number;
  reviewMs: number;
  landingMs: number;
  totalMs: number;
}

export interface BackgroundTaskTimingAccumulator {
  queueMs: number;
  captureMs: number;
  executionMs: number;
  reviewMs: number;
  landingMs: number;
  stateEnteredAt: string;
  terminalAt?: string;
}

/** #467: durable record of a typed pre-start source capture rejection. */
export interface BackgroundCaptureRejection {
  code: "source_entry_rejected";
  reason: import("./wave-repository").WaveCaptureEntryRejectionReason;
  path: string;
  captureRoot: string;
}

/** #1337: why a restore paused a task, and the one step its saved state accepts. */
export interface RestorePauseNotice {
  message: string;
  step: string;
}

export interface BackgroundTaskRecord {
  taskId: string;
  definition: BackgroundTaskDefinition;
  state: BackgroundTaskState;
  createdAt: string;
  updatedAt: string;
  generation: number;
  waveRoot?: string;
  /** A manual landing settles a worker snapshot without publishing a wave landing. */
  manualLandingBase?: string;
  /** Bound to the actual materialized candidate, not a later recovery checkpoint. */
  conflictCandidate?: { manifestPath: string; commitSha: string };
  bundle?: ReattachmentBundle;
  /** A prior restore refused recovery; re-verify before clearing this hold. */
  restoreRecoveryUnverified?: true;
  /**
   * #1337: the owner has not yet been told that a restore paused this task.
   * Durable, so a restart before delivery cannot lose it. Delivery or any
   * later state change removes it.
   */
  restorePauseNotice?: RestorePauseNotice;
  executorEntryId?: string;
  /**
   * #673: the model this task was started on by choice (a Pi model or external
   * worker ID); absent when it followed the priority order. Never changes: it
   * is reported beside the current worker when the task later moves.
   */
  requestedModel?: string;
  /**
   * Authoritative selection of the executor actually serving this task.
   * Tracks failovers and settings changes so display labels never infer the
   * active model from stale entry ids alone.
   */
  executorSelection?: ExecutorSelection;
  /**
   * Model reported by the actual adapter invocation that last served this
   * task. Immutable identity: catalog or settings changes can never relabel
   * a task that already ran, and execution-level model overrides are shown
   * exactly as executed.
   */
  executorModel?: string;
  lastRuntimeConfigDigest?: string;
  /**
   * First actual dispatch to the executor transport (#93), captured at the
   * boundary after wrappers, path rewriting, and pre-start steering. Absent
   * until dispatch; never reconstructed later.
   */
  initialDispatch?: SubtaskDispatchRecord;
  /**
   * Latest actual dispatch to the executor transport (#93). A re-dispatch
   * after recovery/failover overwrites this; `initialDispatch` stays.
   */
  dispatch?: SubtaskDispatchRecord;
  result?: WaveResult;
  /** #1363: some attempt left a Git child that never confirmed its exit. Later attempts replace every other record of it. */
  gitMayBeLive?: true;
  researchResult?: WaveWorkerResult;
  /**
   * #220 in-place task only: the latest durable executor turn result. Holds
   * the resumable executor session and the last turn summary; it never carries
   * a candidate or checkpoint because in-place work has neither.
   */
  inplaceResult?: import("./inplace-worker").InPlaceWorkerResult;
  report?: string;
  reportPath?: string;
  summary?: string;
  error?: string;
  /**
   * #467: isolated source capture rejected one source entry before any
   * executor started. Recorded from the typed capture error (never parsed from
   * text) so failure recovery can name the triggering path; no worker,
   * checkpoint, or continuation exists for this task.
   */
  captureRejection?: BackgroundCaptureRejection;
  activity: BackgroundActivityEvent[];
  nextActivitySequence: number;
  stateHistory?: BackgroundStateTransition[];
  nextStateSequence?: number;
  timingAccumulator?: BackgroundTaskTimingAccumulator;
  commands: BackgroundCommandRecord[];
  pendingContinuation?: { instructions: string; instructionId: string };
  interruptionMode?: "interrupt_as_failure" | "interrupt_with_merge";
  reviewStatus?: {
    phase: string;
    reviewers: string[];
    activity: string[];
    updatedAt: string;
    /**
     * #1063: the task `generation` this record was written in. A review-
     * activity write re-stamps it, so the live widget can tell whether the
     * record describes the current cycle or an earlier one; optional so
     * legacy persisted records still load (they fall back to the pre-#1063
     * display behavior).
     */
    generation?: number;
    /** #1063: the worker's review-cycle number when the update carried one. */
    reviewCycle?: number;
  };
}

export function newTask(definition: BackgroundTaskDefinition): BackgroundTaskRecord {
  const now = new Date().toISOString();
  const normalizedDefinition = JSON.parse(JSON.stringify(definition)) as BackgroundTaskDefinition;
  normalizeExecutorToolCatalog(normalizedDefinition);
  normalizedDefinition.reviewEvidencePolicy = normalizeWorkerReviewEvidencePolicy(normalizedDefinition.reviewEvidencePolicy);
  // New durable records are canonical-only: stale pre-cutover keys on a
  // supplied input never enter the persisted definition.
  stripLegacyCatalogFields(normalizedDefinition);
  return {
    taskId: `task-${randomUUID()}`,
    definition: normalizedDefinition,
    state: "queued",
    createdAt: now,
    updatedAt: now,
    generation: 0,
    activity: [],
    nextActivitySequence: 1,
    stateHistory: [{ sequence: 1, state: "queued", at: now, generation: 0 }],
    nextStateSequence: 2,
    timingAccumulator: emptyTimingAccumulator(now),
    commands: [],
  };
}

export function transitionTaskState(task: BackgroundTaskRecord, next: BackgroundTaskState, at = new Date().toISOString()): BackgroundTaskState {
  const previous = task.state;
  task.updatedAt = at;
  if (previous === next) return previous;
  delete task.restorePauseNotice;
  const timing = ensureTimingAccumulator(task);
  accumulateStateDuration(timing, previous, timing.stateEnteredAt, at);
  timing.stateEnteredAt = at;
  timing.terminalAt = isActiveTaskState(next) ? undefined : at;
  task.stateHistory ??= [{ sequence: 1, state: previous, at: task.createdAt, generation: task.generation }];
  task.nextStateSequence ??= (task.stateHistory.at(-1)?.sequence ?? 0) + 1;
  task.state = next;
  task.stateHistory.push({ sequence: task.nextStateSequence++, state: next, at, generation: task.generation });
  if (task.stateHistory.length > MAX_STATE_HISTORY) task.stateHistory.splice(0, task.stateHistory.length - MAX_STATE_HISTORY);
  return previous;
}

/**
 * #228: `totalMs` is the one runtime every surface shows (live view, notices,
 * SubtasksInspect, SubtasksWatch). It is the time the task was active, queued
 * time included, so time spent stopped before a continuation never counts.
 */
export function taskTiming(task: BackgroundTaskRecord, now = Date.now()): BackgroundTaskTimingSummary {
  const timing = ensureTimingAccumulator(task);
  const totals = {
    queueMs: timing.queueMs,
    captureMs: timing.captureMs,
    executionMs: timing.executionMs,
    reviewMs: timing.reviewMs,
    landingMs: timing.landingMs,
  };
  if (isActiveTaskState(task.state)) accumulateStateDuration(totals, task.state, timing.stateEnteredAt, now);
  return {
    ...totals,
    totalMs: totals.queueMs + totals.captureMs + totals.executionMs + totals.reviewMs + totals.landingMs,
  };
}

/**
 * #228: a task restored in an active state was saved by a process that then
 * ended. Count it up to that last save and restart its clock now, so the time
 * the application was closed is not runtime.
 */
export function excludeDowntime(task: BackgroundTaskRecord, lastSavedAt: string, restoredAt = new Date().toISOString()): void {
  if (!isActiveTaskState(task.state)) return;
  const timing = ensureTimingAccumulator(task);
  accumulateStateDuration(timing, task.state, timing.stateEnteredAt, lastSavedAt);
  timing.stateEnteredAt = restoredAt;
}

function emptyTimingAccumulator(stateEnteredAt: string): BackgroundTaskTimingAccumulator {
  return { queueMs: 0, captureMs: 0, executionMs: 0, reviewMs: 0, landingMs: 0, stateEnteredAt };
}

function ensureTimingAccumulator(task: BackgroundTaskRecord): BackgroundTaskTimingAccumulator {
  if (task.timingAccumulator) return task.timingAccumulator;
  const history = task.stateHistory?.length
    ? task.stateHistory
    : [{ sequence: 1, state: task.state, at: task.createdAt, generation: task.generation }];
  const timing = emptyTimingAccumulator(history[0]?.at ?? task.createdAt);
  for (let index = 0; index < history.length - 1; index += 1) {
    const transition = history[index]!;
    accumulateStateDuration(timing, transition.state, transition.at, history[index + 1]!.at);
  }
  timing.stateEnteredAt = history.at(-1)?.at ?? task.updatedAt;
  timing.terminalAt = isActiveTaskState(task.state) ? undefined : timing.stateEnteredAt;
  task.timingAccumulator = timing;
  return timing;
}

function accumulateStateDuration(
  totals: Pick<BackgroundTaskTimingAccumulator, "queueMs" | "captureMs" | "executionMs" | "reviewMs" | "landingMs">,
  state: BackgroundTaskState,
  startAt: string,
  endAt: string | number,
): void {
  if (!isActiveTaskState(state)) return;
  const start = Date.parse(startAt);
  const end = typeof endAt === "number" ? endAt : Date.parse(endAt);
  const elapsed = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
  if (state === "queued") totals.queueMs += elapsed;
  else if (state === "capturing") totals.captureMs += elapsed;
  else if (state === "running") totals.executionMs += elapsed;
  else if (state === "reviewing") totals.reviewMs += elapsed;
  else totals.landingMs += elapsed;
}

export function appendActivity(task: BackgroundTaskRecord, phase: string, message: string): BackgroundActivityEvent | undefined {
  if (task.activity.at(-1)?.message === message) return undefined;
  const event = { sequence: task.nextActivitySequence++, at: new Date().toISOString(), phase, message };
  task.activity.push(event);
  task.updatedAt = event.at;
  if (task.activity.length > MAX_ACTIVITY) task.activity.splice(0, task.activity.length - MAX_ACTIVITY);
  return event;
}

/**
 * Bounded single-line text shared by durable archived-task references and
 * widget/watch rendering: whitespace is compacted and long values are capped
 * with a visible ellipsis.
 */
export function clipActivity(value: string, max = 180): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= max ? compact : `${compact.slice(0, Math.max(1, max - 1))}…`;
}

export function stateFromWaveProgress(update: WaveProgressUpdate): BackgroundTaskState | undefined {
  if (update.phase === "capturing") return "capturing";
  if (update.phase === "integrating" || update.phase === "planning") return "waiting_to_land";
  if (update.phase === "landing") return "landing";
  if (update.phase === "completed" || update.phase === "aborted" || update.phase === "settling") return undefined;
  const phase = update.subtask?.phase ?? update.taskStatuses?.[0]?.phase;
  const workerState = stateFromWorkerProgressPhase(phase);
  if (workerState) return workerState;
  if (update.phase === "working" && (phase === "accepted" || phase === "accepted_with_warnings" || phase === "completed_unreviewed" || phase === "no_changes")) return "accepted";
  return undefined;
}

export function stateFromContinuationProgress(update: ContinuationProgressUpdate): BackgroundTaskState {
  if (update.phase === "accepted") return "accepted";
  if (update.phase === "integrating") return "waiting_to_land";
  if (update.phase === "landing") return "landing";
  return stateFromWorkerProgressPhase(update.phase) ?? "running";
}

function stateFromWorkerProgressPhase(phase: SubtaskProgressPhase | string | undefined): BackgroundTaskState | undefined {
  if (phase === "reviewing") return "reviewing";
  if (phase === "starting" || phase === "executing" || phase === "correcting" || phase === "confirming" || phase === "completing") return "running";
  return undefined;
}

export function isStoppedForExit(task: BackgroundTaskRecord): boolean {
  return task.state === "stopped_for_application_exit";
}

/**
 * #126 correction: a settled task whose forced-salvage provenance names
 * untransferred ambiguous paths retains its wave root through cleanup and
 * restart so the source bytes — not merely path names — stay accessible for
 * inspection or a later explicit action. Truly resolved work (no ambiguous
 * exclusions) is unaffected and cleaned as before.
 */
export function salvageEvidenceRequiresRetention(task: BackgroundTaskRecord): boolean {
  return task.commands.some((command) =>
    command.action === "force_merge"
    && (command.salvage?.ambiguousPaths.length ?? 0) > 0);
}

/** Whether a Git child that never confirmed its exit may still be using the task's wave root. */
export function mayHoldLiveGit(task: BackgroundTaskRecord): boolean {
  return task.gitMayBeLive === true
    || task.result?.cleanupUnconfirmed !== undefined
    || [task.error, ...(task.commands ?? []).map(({ error }) => error)].some((error) => error?.includes("cleanup_unconfirmed") === true)
    || (task.result?.taskResults ?? []).some((worker) => worker.cleanupUnconfirmed === true
      || worker.incidents?.some((incident) => incident.cleanupUnconfirmed !== undefined && !incident.resolvedAt) === true);
}

export function isArchivableTaskState(state: BackgroundTaskState): state is "landed" | "reported" {
  return state === "landed" || state === "reported";
}

/**
 * Repair and re-bound task bookkeeping after a durable read (and before every
 * durable write): defaults missing collections, rebuilds derived sequence
 * counters, restores the timing accumulator from state history, enforces the
 * bounded activity/history limits, and keeps the fact that Git may be live.
 */
export function normalizeTaskHistory(task: BackgroundTaskRecord): void {
  normalizeExecutorToolCatalog(task.definition);
  task.activity ??= [];
  task.commands ??= [];
  if (mayHoldLiveGit(task)) task.gitMayBeLive = true;
  if (task.activity.length > MAX_ACTIVITY) task.activity.splice(0, task.activity.length - MAX_ACTIVITY);
  task.nextActivitySequence = Math.max(task.nextActivitySequence ?? 1, (task.activity.at(-1)?.sequence ?? 0) + 1);
  if (!Array.isArray(task.stateHistory) || task.stateHistory.length === 0) {
    task.stateHistory = [{ sequence: 1, state: task.state, at: task.createdAt, generation: task.generation }];
  }
  ensureTimingAccumulator(task);
  if (task.stateHistory.length > MAX_STATE_HISTORY) task.stateHistory.splice(0, task.stateHistory.length - MAX_STATE_HISTORY);
  task.nextStateSequence = Math.max(task.nextStateSequence ?? 1, (task.stateHistory.at(-1)?.sequence ?? 0) + 1);
}

export function cloneTask(task: BackgroundTaskRecord): BackgroundTaskRecord {
  return JSON.parse(JSON.stringify(task)) as BackgroundTaskRecord;
}
