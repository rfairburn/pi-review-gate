import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join, relative, resolve } from "node:path";
import { atomicWrite } from "./durable-write";
import { landingSaveWarning } from "./landing-bookkeeping";
import {
  DEFAULT_EXECUTION_RETRY_POLICY,
  DEFAULT_MAX_WORKERS,
  MAX_EXECUTION_WORKERS,
  resolvedExecutorPool,
  type ReviewGateConfig,
} from "../config";
import type { WaveCaptureHooks, WaveCaptureResult } from "./wave-repository";
import { GitCheckpointError, isCleanupUnconfirmed, killedChildrenClosed } from "../checkpoint/errors";
import { captureWaveBase, discoverWaveSource, isWaveChildCloseUnconfirmedError, WaveCaptureError } from "./wave-repository";
import {
  createWorkerWorktree,
  pinCommit,
  ignoreConfirmedFailure,
  removeTaskWorktree,
  removeWorktree,
  worktreeCleanupWarning,
  isWorktreeClean,
} from "./wave-worktrees";
import type {
  WaveWorkerLifecycleResult,
  WaveWorkerLifecycleStatus,
} from "./wave-worker-lifecycle";
import { runWaveWorkerLifecycle } from "./wave-worker-lifecycle";
import type { WaveWorkerTask } from "./wave-worker";
import type {
  WaveIntegrationResult,
  WaveIntegrationSuccess,
  SelectedWorker,
  WaveIntegrationHooks,
} from "./wave-integration";
import { integrateWave } from "./wave-integration";
import type {
  LandingPlan,
  LandingExecutionResult,
} from "./wave-landing";
import { planWaveLanding, executeWaveLanding } from "./wave-landing";
import type { ExecutorLiveControl, SubtaskProgressUpdate } from "./types";
import type { SubtaskReviewReport } from "../review-report";
import { SerialWriter } from "./serial-writer";
import type { ExecutionIncident, OperationDiagnostics, ReattachmentBundle, RecoveryCheckpoint } from "./operation-record";
import { ExecutorPoolScheduler, type ExecutorPoolLease } from "./executor-pool";
import { acquireWaveOwner, heartbeatWaveOwner, releaseWaveOwner } from "./wave-owner";
import { sourceMutationCoordinator } from "./source-mutation-lease";
import { validateSafeId } from "./wave-validation";
import { computeRetryDelay, waitForRetry } from "./retry-delay";

// ── public input / result contract ───────────────────────────────────────────

/** Phase of the wave controller execution. */
export type WavePhase =
  | "capturing"
  | "working"
  | "settling"
  | "integrating"
  | "planning"
  | "landing"
  | "completed"
  | "aborted";

/** Progress update emitted by the controller. */
export interface WaveProgressUpdate {
  /** Current wave phase. */
  phase: WavePhase;
  /** Human-readable message. */
  message: string;
  /** Wave identifier. */
  waveId?: string;
  /** Wave root directory. */
  waveRoot?: string;
  /** Base commit SHA. */
  baseCommit?: string;
  /** Configured max concurrency. */
  maxWorkers?: number;
  /** Aggregate task counts by status. */
  counts?: { queued: number; running: number; reviewing: number; correcting: number; accepted: number; failed: number; completed: number };
  /** Per-task latest status. */
  taskStatuses?: Array<{
    taskId: string;
    phase: string;
    reviewer?: string;
    artifactDir?: string;
    executorAdapter?: string;
    executorModel?: string;
    reviewCycle?: number;
    candidateCommitSha?: string;
    acceptedCommitSha?: string;
  }>;
  /** Recent activity log (bounded). */
  activity?: string[];
  /** Per-worker progress (when available). */
  subtask?: SubtaskProgressUpdate;
}

/** Per-task result inside a wave result. */
export interface WaveTaskResult {
  /** Controller-generated task identifier. */
  taskId: string;
  /** Task title. */
  title: string;
  /** Lifecycle status. */
  status: WaveWorkerLifecycleStatus;
  /** Summary. */
  summary: string;
  /** Error detail (if any). */
  error?: string;
  /** A killed Git child never confirmed that it stopped, so this task's
   * interruption must not be acknowledged as settled (#1202). */
  cleanupUnconfirmed?: true;
  /** Pinned worker ref (accepted or completed_unreviewed). */
  acceptedRef?: string;
  /** Accepted commit SHA. */
  acceptedCommitSha?: string;
  /** Whether explicitly unreviewed. */
  unreviewed?: boolean;
  /** Structured reviewer evidence for the orchestrator. */
  reviewReport?: SubtaskReviewReport;
  reviewCycles?: Array<Pick<import("./wave-worker-lifecycle").ReviewCycle,
    "cycle" | "baseCommit" | "candidateCommit" | "candidateTreeSha" | "candidateRef" | "verdict">>;
  operationRecord?: string;
  bundle?: ReattachmentBundle;
  incidents?: ExecutionIncident[];
  checkpoint?: RecoveryCheckpoint;
  attempts?: number;
  diagnostics?: OperationDiagnostics;
  worktree?: string;
  artifactDir?: string;
  /** Durable original task definition for restart diagnosis/re-dispatch. */
  taskDefinition?: WaveWorkerTask;
}

/** Integration result embedded in the wave result. */
export interface WaveIntegrationOutcome {
  /** Integration status. */
  status: WaveIntegrationResult["status"] | "error" | "worker_failure";
  /** Validation status (always 'not_run'). */
  validationStatus?: "not_run";
  /** Integrated ref (if integrated). */
  integratedRef?: string;
  /** Final integrated commit SHA. */
  finalCommitSha?: string;
  /** Worker mappings (when integrated). */
  workerMappings?: Array<{ taskId: string; originalCommitSha: string; integratedCommitSha: string; order: number }>;
  /** Conflict details. */
  conflictingTaskId?: string;
  conflictingCommitSha?: string;
  conflictingPaths?: string[];
  gitDiagnostics?: string;
  /** Error diagnostics (when status is "error"). */
  error?: string;
  /** Preserved integration worktree path (when status is "error" or "conflicted"). */
  worktree?: string;
  /** Successfully integrated worker mappings (when status is "conflicted"). */
  successfullyIntegrated?: Array<{ taskId: string; originalCommitSha: string; integratedCommitSha: string; order: number }>;
}

/** Landing result embedded in the wave result. */
export interface WaveLandingOutcome {
  /** Landing execution status. */
  status: LandingExecutionResult["status"] | "aborted" | "planning_error";
  /** Applied paths. */
  appliedPaths?: string[];
  /** Already-applied paths. */
  alreadyAppliedPaths?: string[];
  /** Conflict details. */
  conflicts?: Array<{ path: string; reason: string }>;
  /** True when the landing-conflict callback actually mutated the source
   * workspace (conflicts materialized); false/absent means nothing landed. */
  conflictMaterialized?: boolean;
  /** Failure details. */
  failedAtPath?: string | null;
  failureReason?: string;
  /** Recovery manifest path. */
  manifestPath?: string;
  /** Source HEAD drift provenance. */
  headDrift?: { drifted: boolean; capturedHead?: string; currentHead?: string };
  /** Rollback/recovery diagnostics. */
  rollbackError?: string;
}

/** Result of executing a bounded wave. */
export interface WaveResult {
  /** Wave identifier. */
  waveId: string;
  /** Wave root directory. */
  waveRoot: string;
  /** Canonical source root (Git top-level) used for landing. */
  sourceRoot: string;
  /** Final phase. */
  phase: WavePhase;
  /** Per-task results in declared order. */
  taskResults: WaveTaskResult[];
  /** Integration outcome (if integration was attempted). */
  integration?: WaveIntegrationOutcome;
  /** Landing outcome (if landing was attempted). */
  landing?: WaveLandingOutcome;
  /** Non-fatal infrastructure failures that occurred after later state was published. */
  infrastructureWarnings?: string[];
  /** The report of a worktree cleanup whose Git child may still be live. */
  cleanupUnconfirmed?: string;
}

/** Input for the bounded wave controller. */
export interface WaveControllerInput {
  /** Working directory (source root). */
  cwd: string;
  /** Tasks to execute in declared order. */
  tasks: WaveWorkerTask[];
  /** Review gate configuration. */
  config: ReviewGateConfig;
  /** Scoped model identifiers for reviewer resolution in every worker lifecycle. */
  scopedModels?: string[];
  /**
   * #682: trusted host-admitted Pi executable for every worker lifecycle's
   * canonical Pi executor and Pi model subtask reviewer launches. Runtime
   * only: never written to the manifest or any record. Omitted keeps the
   * default `pi` resolution.
   */
  admittedPiCommand?: string;
  /** Maximum concurrent workers (1..128, default 4). */
  maxWorkers?: number;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Progress callback. */
  onProgress?: (update: WaveProgressUpdate) => void;
  /** Called after the durable wave manifest exists and before any worker starts. */
  onWaveCreated?: (waveRoot: string) => void | Promise<void>;
  /** Durable result handoff, awaited before any integration or source mutation. */
  onWorkersSettled?: (result: WaveResult) => void | Promise<void>;
  /** Artifact parent directory (outside source). */
  artifactDir?: string;
  /** Wave identifier (generated if omitted). */
  waveId?: string;
  /** Stable externally assigned task ids. Defaults to task-0, task-1, ... */
  taskIds?: string[];
  /** Shared capacity scheduler used by background execution groups. */
  executorPool?: ExecutorPoolScheduler;
  /** Capacity already reserved by the caller for the first dispatched tasks. */
  initialExecutorLeases?: ExecutorPoolLease[];
  /** Called while holding the source lease when landing detects conflicts.
   * Return `{ materialized: true }` only if the callback actually mutated the
   * source workspace (for example, wrote conflict markers or preserved
   * worker versions alongside); otherwise return `{ materialized: false }` so
   * the durable progress and manifest do not claim a change that did not
   * happen. */
  onLandingConflict?: (input: { capture: WaveCaptureResult; plan: LandingPlan }) =>
    | { materialized: boolean }
    | Promise<{ materialized: boolean }>;
  /** Register live control for a specific task's current executor turn. */
  onLiveControl?: (taskId: string, control: ExecutorLiveControl | undefined) => void;
  /** Claim task steering deferred until its current executor turn settles. */
  takeDeferredSteering?: (taskId: string) => Promise<Array<{ instruction: string; instructionId: string }>>;
  /** Land one accepted task directly, without a combined integration worktree. */
  independentLanding?: boolean;
  /** @internal Per-invocation integration fault hooks used by regression tests. */
  integrationHooks?: WaveIntegrationHooks;
  /** @internal Per-invocation capture fault hooks used by regression tests. */
  captureHooks?: WaveCaptureHooks;
}

// ── manifest types ───────────────────────────────────────────────────────────

/** Runtime status for tasks that are still in-flight in the manifest. */
export type WaveManifestTaskRuntimeStatus =
  | "queued"
  | "starting"
  | "executing"
  | "reviewing"
  | "correcting"
  | "confirming";

/** Per-task state in the wave manifest. */
export interface WaveManifestTask {
  taskId: string;
  /** Last worker commit applied to the source, independent of later checkpoints. */
  lastLandedCommitSha?: string;
  title: string;
  status: WaveWorkerLifecycleStatus | WaveManifestTaskRuntimeStatus;
  summary: string;
  error?: string;
  acceptedRef?: string;
  acceptedCommitSha?: string;
  unreviewed?: boolean;
  reviewReport?: SubtaskReviewReport;
  operationRecord?: string;
  bundle?: ReattachmentBundle;
  incidents?: ExecutionIncident[];
  checkpoint?: RecoveryCheckpoint;
  attempts?: number;
  /** Executor adapter used (when known). */
  executorAdapter?: string;
  /** Executor model used (when known). */
  executorModel?: string;
  /** Latest review cycle (when in review). */
  reviewCycle?: number;
  /** Worktree path (when active). */
  worktree?: string;
  /** Artifact directory (when known). */
  artifactDir?: string;
  /** Candidate commit SHA (when executor produced changes). */
  candidateCommitSha?: string;
  /** Durable original instructions and acceptance criteria. */
  task?: WaveWorkerTask;
}

/** The wave manifest written atomically under waveRoot. */
export interface WaveManifest {
  version: 1;
  /** Monotonically increasing publication sequence within this wave. */
  revision: number;
  waveId: string;
  phase: WavePhase;
  /** Base capture provenance. */
  baseCommit: string;
  baseRef: string;
  repositoryPath: string;
  /** Source discovery type. */
  sourceType: string;
  /** Captured source root. */
  sourceRoot: string;
  /** Whether non-ignored untracked files are included. */
  includesUntracked: boolean;
  /** Whether ignored files are excluded. */
  excludesIgnored: boolean;
  /** Snapshot policy disclosure. */
  snapshotPolicy: string;
  /** Total bytes captured. */
  totalBytes: number;
  /** Per-task state in declared order. */
  tasks: WaveManifestTask[];
  /** Integration status (if attempted). */
  integrationStatus?: WaveIntegrationResult["status"] | "error" | "worker_failure";
  /** Integration validation status. */
  integrationValidationStatus?: "not_run";
  /** Stable integrated ref, when integration completed. */
  integrationRef?: string;
  /** Final integrated commit, when integration completed. */
  integrationFinalCommitSha?: string;
  /** Integration worktree path (when created/preserved). */
  integrationWorktree?: string;
  /** Worker mappings (when integrated). */
  integrationWorkerMappings?: Array<{ taskId: string; originalCommitSha: string; integratedCommitSha: string; order: number }>;
  /** Successfully integrated worker mappings (when conflicted). */
  integrationSuccessfullyIntegrated?: Array<{ taskId: string; originalCommitSha: string; integratedCommitSha: string; order: number }>;
  /** Conflict details. */
  integrationConflictingTaskId?: string;
  integrationConflictingCommitSha?: string;
  integrationConflictingPaths?: string[];
  /** Integration error diagnostics. */
  integrationError?: string;
  integrationGitDiagnostics?: string;
  /** Landing status (if attempted). */
  landingStatus?: LandingExecutionResult["status"] | "aborted" | "planning_error";
  /** Landing applied paths. */
  landingAppliedPaths?: string[];
  /** Landing already-applied paths. */
  landingAlreadyAppliedPaths?: string[];
  /** Landing conflicts. */
  landingConflicts?: Array<{ path: string; reason: string }>;
  /** True when a conflicted landing's onLandingConflict callback actually materialized markers into the source (D1). Absent when no callback ran or it made no change. */
  landingConflictMaterialized?: boolean;
  /** Landing failure details. */
  landingFailedAtPath?: string | null;
  landingFailureReason?: string;
  /** Landing recovery manifest path. */
  landingManifestPath?: string;
  /** Landing rollback error. */
  landingRollbackError?: string;
  /** Landing source HEAD drift. */
  landingHeadDrift?: { drifted: boolean; capturedHead?: string; currentHead?: string };
  /** Timestamp. */
  updatedAt: string;
}

// ── validation ───────────────────────────────────────────────────────────────

const MIN_WORKERS = 1;
// The concurrent-worker ceiling is the shared config bound (see
// MAX_EXECUTION_WORKERS); the batch/admission bound is a separate concept.
const MAX_WORKERS = MAX_EXECUTION_WORKERS;
const DEFAULT_WORKERS = DEFAULT_MAX_WORKERS;

function validateMaxWorkers(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_WORKERS;
  }
  if (!Number.isInteger(value) || value < MIN_WORKERS || value > MAX_WORKERS) {
    throw new Error(
      `Invalid maxWorkers: ${value}. Must be an integer between ${MIN_WORKERS} and ${MAX_WORKERS}.`,
    );
  }
  return value;
}

async function retryInfrastructure<T>(
  config: ReviewGateConfig,
  invoke: (attempt: number) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const policy = config.execution?.retryPolicy ?? DEFAULT_EXECUTION_RETRY_POLICY;
  let retries = 0;
  let priorMessage: string | undefined;
  let repeats = 0;
  for (;;) {
    try {
      return await invoke(retries);
    } catch (error) {
      // Never start more Git work beside a child that may still be live.
      if (signal?.aborted || isCleanupUnconfirmed(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      repeats = priorMessage === message ? repeats + 1 : 1;
      priorMessage = message;
      if (retries >= policy.maxRetries || repeats > policy.maxSameIncidentRepeats) throw error;
      retries += 1;
      const delay = computeRetryDelay(policy.baseDelayMs, policy.maxDelayMs, policy.jitter, retries);
      if (delay > 0) {
        await waitForRetry(delay, signal);
      }
    }
  }
}

// ── manifest helpers ─────────────────────────────────────────────────────────

/** Write the wave manifest atomically and durably (shared atomic write helper). */
async function writeWaveManifest(waveRoot: string, manifest: WaveManifest): Promise<void> {
  const manifestPath = join(waveRoot, "wave-manifest.json");
  const previous = await fs.readFile(manifestPath, "utf8")
    .then((text) => JSON.parse(text) as WaveManifest)
    .catch(() => undefined);
  if (previous?.version === 1) {
    for (const task of manifest.tasks) {
      task.task ??= previous.tasks.find((candidate) => candidate.taskId === task.taskId)?.task;
    }
  }
  await atomicWrite(manifestPath, JSON.stringify(manifest, null, 2));
}

function buildManifest(
  waveId: string,
  phase: WavePhase,
  capture: WaveCaptureResult,
  taskResults: WaveTaskResult[],
  integrationStatus?: WaveIntegrationResult["status"] | "error" | "worker_failure",
  landingStatus?: LandingExecutionResult["status"] | "aborted" | "planning_error",
  integrationOutcome?: WaveIntegrationOutcome,
  landingOutcome?: WaveLandingOutcome,
  handles?: WorkerHandle[],
  taskExecutorInfo?: Map<string, { adapter: string; model?: string }>,
  taskReviewCycles?: Map<string, number>,
  taskCandidateCommits?: Map<string, string>,
): WaveManifest {
  return {
    version: 1,
    revision: 0,
    waveId,
    phase,
    baseCommit: capture.baseCommit,
    baseRef: capture.baseRef,
    repositoryPath: capture.repositoryPath,
    sourceType: capture.discovery.sourceType,
    sourceRoot: capture.discovery.captureRoot,
    includesUntracked: true,
    excludesIgnored: true,
    snapshotPolicy: "tracked/indexed files always included; non-ignored untracked files size-limited; ignored files excluded",
    totalBytes: capture.totalBytes,
    tasks: taskResults.map((tr) => {
      const executorInfo = taskExecutorInfo?.get(tr.taskId);
      const reviewCycle = taskReviewCycles?.get(tr.taskId);
      const candidateCommit = taskCandidateCommits?.get(tr.taskId);
      const handle = handles?.find((h) => h.taskId === tr.taskId);
      return {
        taskId: tr.taskId,
        title: tr.title,
        status: tr.status,
        summary: tr.summary,
        error: tr.error,
        acceptedRef: tr.acceptedRef,
        acceptedCommitSha: tr.acceptedCommitSha,
        ...(landingStatus === "landed" ? { lastLandedCommitSha: tr.acceptedCommitSha ?? capture.baseCommit } : {}),
        unreviewed: tr.unreviewed,
        reviewReport: tr.reviewReport,
        operationRecord: tr.operationRecord,
        bundle: tr.bundle,
        incidents: tr.incidents,
        checkpoint: tr.checkpoint,
        attempts: tr.attempts,
        diagnostics: tr.diagnostics,
        executorAdapter: executorInfo?.adapter,
        executorModel: executorInfo?.model,
        reviewCycle,
        worktree: handle?.worktreeRoot,
        artifactDir: handle?.artifactDir,
        candidateCommitSha: candidateCommit,
        task: tr.taskDefinition ?? handle?.task,
      };
    }),
    integrationStatus,
    ...(integrationOutcome?.validationStatus ? { integrationValidationStatus: integrationOutcome.validationStatus } : {}),
    ...(integrationOutcome?.integratedRef ? { integrationRef: integrationOutcome.integratedRef } : {}),
    ...(integrationOutcome?.finalCommitSha ? { integrationFinalCommitSha: integrationOutcome.finalCommitSha } : {}),
    ...(integrationOutcome?.worktree ? { integrationWorktree: integrationOutcome.worktree } : {}),
    ...(integrationOutcome?.workerMappings ? { integrationWorkerMappings: integrationOutcome.workerMappings } : {}),
    ...(integrationOutcome?.successfullyIntegrated ? { integrationSuccessfullyIntegrated: integrationOutcome.successfullyIntegrated } : {}),
    ...(integrationOutcome?.conflictingTaskId ? { integrationConflictingTaskId: integrationOutcome.conflictingTaskId } : {}),
    ...(integrationOutcome?.conflictingCommitSha ? { integrationConflictingCommitSha: integrationOutcome.conflictingCommitSha } : {}),
    ...(integrationOutcome?.conflictingPaths ? { integrationConflictingPaths: integrationOutcome.conflictingPaths } : {}),
    ...(integrationOutcome?.error ? { integrationError: integrationOutcome.error } : {}),
    ...(integrationOutcome?.gitDiagnostics ? { integrationGitDiagnostics: integrationOutcome.gitDiagnostics } : {}),
    landingStatus,
    ...(landingOutcome?.appliedPaths ? { landingAppliedPaths: landingOutcome.appliedPaths } : {}),
    ...(landingOutcome?.alreadyAppliedPaths ? { landingAlreadyAppliedPaths: landingOutcome.alreadyAppliedPaths } : {}),
    ...(landingOutcome?.conflicts ? { landingConflicts: landingOutcome.conflicts } : {}),
    ...(typeof landingOutcome?.conflictMaterialized === "boolean" ? { landingConflictMaterialized: landingOutcome.conflictMaterialized } : {}),
    ...(landingOutcome?.failedAtPath !== undefined ? { landingFailedAtPath: landingOutcome.failedAtPath } : {}),
    ...(landingOutcome?.failureReason ? { landingFailureReason: landingOutcome.failureReason } : {}),
    ...(landingOutcome?.manifestPath ? { landingManifestPath: landingOutcome.manifestPath } : {}),
    ...(landingOutcome?.rollbackError ? { landingRollbackError: landingOutcome.rollbackError } : {}),
    ...(landingOutcome?.headDrift ? { landingHeadDrift: landingOutcome.headDrift } : {}),
    updatedAt: new Date().toISOString(),
  };
}

// ── progress helpers ─────────────────────────────────────────────────────────

function emitProgress(
  onProgress: ((update: WaveProgressUpdate) => void) | undefined,
  phase: WavePhase,
  message: string,
  subtask?: SubtaskProgressUpdate,
  extra?: Omit<WaveProgressUpdate, "phase" | "message" | "subtask">,
): void {
  onProgress?.({ phase, message, subtask, ...extra });
}

/** Compute aggregate counts from the results map, active slots, and per-task phase tracker. */
function computeCounts(
  taskItems: Array<{ taskId: string }>,
  results: Map<string, WaveWorkerLifecycleResult>,
  activeSlots: Set<number>,
  taskPhases: Map<string, string>,
): { queued: number; running: number; reviewing: number; correcting: number; accepted: number; failed: number; completed: number } {
  const queued = taskItems.length - results.size - activeSlots.size;
  let running = 0;
  let reviewing = 0;
  let correcting = 0;
  // Count active slots by their current phase.
  for (const slot of activeSlots) {
    const taskId = taskItems[slot]?.taskId;
    if (taskId) {
      const phase = taskPhases.get(taskId);
      if (phase === "reviewing") reviewing++;
      else if (phase === "correcting") correcting++;
      else running++;
    } else {
      running++;
    }
  }
  let accepted = 0;
  let failed = 0;
  let completed = 0;
  for (const r of results.values()) {
    if (r.status === "accepted" || r.status === "accepted_with_warnings") { accepted++; completed++; }
    else if (r.status === "completed_unreviewed") { accepted++; completed++; }
    else if (r.status === "no_changes") { accepted++; completed++; }
    else failed++;
  }
  return { queued, running, reviewing, correcting, accepted, failed, completed };
}

/** Build per-task status entries from handles, results, and per-task phase tracker. */
function buildTaskStatuses(
  handles: WorkerHandle[],
  results: Map<string, WaveWorkerLifecycleResult>,
  taskPhases: Map<string, string>,
  taskReviewers: Map<string, string[]>,
  taskExecutorInfo: Map<string, { adapter: string; model?: string }>,
  taskReviewCycles: Map<string, number>,
  taskCandidateCommits: Map<string, string>,
): Array<{
  taskId: string;
  phase: string;
  reviewer?: string;
  artifactDir?: string;
  executorAdapter?: string;
  executorModel?: string;
  reviewCycle?: number;
  candidateCommitSha?: string;
  acceptedCommitSha?: string;
}> {
  const statuses: Array<{
    taskId: string;
    phase: string;
    reviewer?: string;
    artifactDir?: string;
    executorAdapter?: string;
    executorModel?: string;
    reviewCycle?: number;
    candidateCommitSha?: string;
    acceptedCommitSha?: string;
  }> = [];
  for (const handle of handles) {
    const r = results.get(handle.taskId);
    const latestPhase = r ? r.status : (taskPhases.get(handle.taskId) ?? "starting");
    const reviewers = taskReviewers.get(handle.taskId);
    const executorInfo = taskExecutorInfo.get(handle.taskId);
    const reviewCycle = taskReviewCycles.get(handle.taskId);
    const candidateCommit = taskCandidateCommits.get(handle.taskId);
    statuses.push({
      taskId: handle.taskId,
      phase: latestPhase,
      reviewer: reviewers?.join(", "),
      artifactDir: handle.artifactDir,
      executorAdapter: executorInfo?.adapter,
      executorModel: executorInfo?.model,
      reviewCycle,
      candidateCommitSha: candidateCommit,
      acceptedCommitSha: r?.acceptedCommitSha,
    });
  }
  return statuses;
}

// ── worktree cleanup ─────────────────────────────────────────────────────────

/**
 * Conservatively remove a clean worktree.
 * Preserves dirty/conflicted worktrees for diagnosis. Returns the error of a
 * Git child that may still be live.
 */
async function cleanupWorktree(
  worktreeRoot: string,
  repoPath: string,
  artifactDir?: string,
): Promise<Error | undefined> {
  // As in removeTaskWorktree, before any Git runs in the folder.
  if (!(await killedChildrenClosed())) return undefined;
  try {
    const clean = await isWorktreeClean(worktreeRoot);
    if (clean) {
      await (artifactDir ? removeTaskWorktree({ worktreeRoot, artifactDir }, repoPath) : removeWorktree(worktreeRoot, repoPath));
    }
    // If not clean, preserve for diagnosis.
  } catch (error) {
    // Cleanup failure — preserve worktree for diagnosis.
    if (isCleanupUnconfirmed(error)) return error;
  }
  return undefined;
}

/** An aborted wave is not a clean stop while its cleanup's Git child may be live. */
function throwUnconfirmed(error: Error | undefined): void {
  if (error) throw error;
}

// ── worker handle ────────────────────────────────────────────────────────────

interface WorkerHandle {
  taskId: string;
  task: WaveWorkerTask;
  worktreeRoot: string;
  artifactDir: string;
  promise: Promise<WaveWorkerLifecycleResult>;
  settled: boolean;
  executorAdapter?: string;
  executorModel?: string;
  candidateCommitSha?: string;
}

// ── worker eligibility ───────────────────────────────────────────────────────

/**
 * Check if a worker result is eligible for integration.
 * Only accepted or completed_unreviewed with a pinned exact commit are eligible.
 * no_changes is successful but contributes no commit.
 */
function isEligibleForIntegration(result: WaveTaskResult): boolean {
  return (
    (result.status === "accepted" || result.status === "accepted_with_warnings" || result.status === "completed_unreviewed") &&
    !!result.acceptedCommitSha &&
    !!result.acceptedRef
  );
}

// ── main controller ──────────────────────────────────────────────────────────

/**
 * Execute a bounded parallel wave: capture once, run workers concurrently
 * (up to maxWorkers), integrate eligible results, plan and execute landing.
 *
 * This is the controller-owned orchestrator. It:
 * 1. Validates input (maxWorkers 1..128, tasks >= 1).
 * 2. Generates deterministic task IDs (task-0, task-1, ...).
 * 3. Captures the source exactly once via captureWaveBase.
 * 4. Starts at most maxWorkers isolated worktrees/lifecycles concurrently.
 * 5. Stops dequeuing on abort; passes signal to active lifecycles; awaits settlement.
 * 6. Emits aggregate/per-worker progress via onProgress callback.
 * 7. Writes an atomically-replaced wave manifest under waveRoot.
 * 8. Selects eligible workers for integration (accepted / completed_unreviewed with pinned commit).
 * 9. Integrates eligible results for this controller invocation.
 * 10. Plans and executes landing.
 * 11. Returns structured results.
 * 12. Never mutates source through Git operations.
 * 13. Conservatively removes clean worktrees; preserves dirty/conflicted ones.
 */
export async function executeWave(input: WaveControllerInput): Promise<WaveResult> {
  const {
    cwd,
    tasks,
    config,
    scopedModels,
    signal,
    onProgress,
    artifactDir,
    waveId: givenWaveId,
  } = input;

  // ── Validate input ──
  if (!tasks || tasks.length < 1) {
    throw new Error("Wave requires at least 1 task.");
  }
  if (input.independentLanding && tasks.length !== 1) {
    throw new Error("Independent landing requires exactly one task.");
  }
  const maxWorkers = validateMaxWorkers(input.maxWorkers);
  const executorPoolEntries = resolvedExecutorPool(config);
  if (executorPoolEntries.length === 0) {
    throw new Error("Wave execution requires at least one configured executor pool entry.");
  }
  const executorPool = input.executorPool ?? new ExecutorPoolScheduler(executorPoolEntries);
  const initialExecutorLeases = [...(input.initialExecutorLeases ?? [])];
  if (initialExecutorLeases.length > tasks.length) {
    for (const lease of initialExecutorLeases) lease.release();
    throw new Error("More initial executor leases were supplied than tasks.");
  }

  if (input.taskIds && input.taskIds.length !== tasks.length) {
    for (const lease of initialExecutorLeases) lease.release();
    throw new Error("taskIds length must match tasks length.");
  }
  // Generate deterministic task IDs unless permanent ids were assigned by a
  // background execution group.
  let taskItems: Array<{ taskId: string; task: WaveWorkerTask }>;
  try {
    taskItems = tasks.map((task, index) => {
      const taskId = input.taskIds?.[index] ?? `task-${index}`;
      validateSafeId(taskId, "taskId");
      return { taskId, task };
    });
  } catch (error) {
    for (const lease of initialExecutorLeases) lease.release();
    throw error;
  }

  const waveId = givenWaveId ?? randomUUID().replace(/-/g, "").slice(0, 12);

  // Declare tracking structures before first emitProgress.
  const handles: WorkerHandle[] = [];
  const results: Map<string, WaveWorkerLifecycleResult> = new Map();
  // Per-task latest phase tracker (updated from worker progress callbacks).
  const taskPhases: Map<string, string> = new Map();
  // Per-task latest reviewer labels.
  const taskReviewers: Map<string, string[]> = new Map();
  // Per-task executor info (adapter, model).
  const taskExecutorInfo: Map<string, { adapter: string; model?: string }> = new Map();
  // Per-task latest review cycle.
  const taskReviewCycles: Map<string, number> = new Map();
  // Per-task candidate commit SHA.
  const taskCandidateCommits: Map<string, string> = new Map();
  let nextTaskIndex = 0;

  // Semaphore-based concurrency control.
  const activeSlots = new Set<number>();

  // ── Phase: capturing ──
  emitProgress(onProgress, "capturing", "Capturing wave base from source", undefined, {
    waveId, waveRoot: undefined, maxWorkers,
    counts: computeCounts(taskItems, results, activeSlots, taskPhases),
    taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
    activity: ["Capturing wave base from source"],
  });

  let capture: WaveCaptureResult;
  try {
    const discovery = await discoverWaveSource(cwd, signal);
    const releaseCapture = await sourceMutationCoordinator.acquire(discovery.captureRoot, signal);
    try {
      capture = await captureWaveBase({
        cwd,
        maxSnapshotBytes: config.maxSnapshotBytes,
        artifactTtlMs: config.retainBundles === "always" ? 0 : config.waveArtifactTtlMs,
        deleteNativeSessions: config.deleteSpawnedPiSessionsOnCleanup === true,
        // Existing progress channel: a session that opt-in cleanup refused to
        // delete is disclosed instead of disappearing with its root.
        onNativeSessionRefusal: (message) => emitProgress(onProgress, "capturing", message, undefined, {
          waveId,
          maxWorkers,
          counts: computeCounts(taskItems, results, activeSlots, taskPhases),
          taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
          activity: [message],
        }),
        hooks: input.captureHooks,
        waveId,
        artifactDir,
        signal,
      });
    } finally {
      releaseCapture();
    }
  } catch (err) {
    for (const lease of initialExecutorLeases.splice(0)) lease.release();
    // Preserve typed WaveCaptureError; wrap other errors as capture_failed.
    if (err instanceof WaveCaptureError) {
      throw err;
    }
    // #815: an owned enumerator child whose close was never confirmed is a real
    // process-settlement failure. It is preserved ahead of BOTH the cancellation
    // branch and the generic capture_failed wrap, because the caller's signal is
    // usually aborted in exactly the case where the child never closed, and
    // classifying it as `cancelled` would delete the only settlement diagnostic.
    if (isWaveChildCloseUnconfirmedError(err) || isCleanupUnconfirmed(err)) {
      throw err;
    }
    if (signal?.aborted) {
      throw new WaveCaptureError("Wave capture was cancelled.", "cancelled", waveId, "capturing");
    }
    const captureError = err instanceof Error ? err.message : "Capture failed.";
    throw new WaveCaptureError(`Wave capture failed: ${captureError}`, "capture_failed", waveId, "capturing");
  }

  const waveRoot = capture.waveRoot;

  // Write initial manifest with all tasks in queued status.
  const initialTaskResults: WaveTaskResult[] = taskItems.map((ti) => ({
    taskId: ti.taskId,
    title: ti.task.title,
    status: "queued" as WaveWorkerLifecycleStatus,
    summary: "Queued for execution.",
    taskDefinition: ti.task,
  }));
  await writeWaveManifest(waveRoot, buildManifest(waveId, "capturing", capture, initialTaskResults, undefined, undefined, undefined, undefined, handles, taskExecutorInfo, taskReviewCycles, taskCandidateCommits));
  const waveOwner = await acquireWaveOwner(waveRoot, waveId);
  let waveHeartbeatTail: Promise<void> = Promise.resolve();
  const waveOwnerHeartbeat = setInterval(() => {
    waveHeartbeatTail = waveHeartbeatTail.then(() => heartbeatWaveOwner(waveRoot, waveOwner)).catch(() => undefined);
  }, 5_000);
  waveOwnerHeartbeat.unref?.();
  let completedResult: WaveResult | undefined;
  let worktreeCleanupError: Error | undefined;
  let unconfirmed: Error | undefined;
  // A failed save must not hide a possibly live Git child that a worker or the worktree cleanup reported.
  const reportUnconfirmed = (error: unknown): Error | undefined => {
    if (isCleanupUnconfirmed(error)) return error;
    const stuck = [...results.values()].find((result) => result.cleanupUnconfirmed);
    const report = stuck ? stuck.error ?? stuck.summary : worktreeCleanupError?.message;
    return report ? new GitCheckpointError(`${report}; then: ${error instanceof Error ? error.message : String(error)}`, "cleanup_unconfirmed") : undefined;
  };
  try {
    await input.onWaveCreated?.(waveRoot);

  // ── Phase: working ──
  emitProgress(onProgress, "working", `Starting ${taskItems.length} worker(s) with max ${maxWorkers} concurrent`, undefined, {
    waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
    counts: computeCounts(taskItems, results, activeSlots, taskPhases),
    taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
    activity: [`Starting ${taskItems.length} worker(s) with max ${maxWorkers} concurrent`],
  });

  // Serialize every post-capture manifest write. Keep the queue itself
  // fulfilled after a failure so a later terminal write still gets a chance
  // to publish authoritative state; callers that await their own write still
  // receive that write's error.
  const manifestWriter = new SerialWriter<WaveManifest>((manifest) => writeWaveManifest(waveRoot, manifest));
  let nextManifestRevision = 1;
  let manifestPersistenceWarning: string | undefined;
  const queueManifestWrite = (manifest: WaveManifest): Promise<void> => {
    const publication = manifestWriter.write({ ...manifest, revision: nextManifestRevision++ });
    void publication.catch((error: unknown) => {
      manifestPersistenceWarning ??= `Wave manifest publication failed: ${error instanceof Error ? error.message : String(error)}`;
    });
    return publication;
  };
  const infrastructureWarnings = (): Pick<WaveResult, "infrastructureWarnings" | "cleanupUnconfirmed"> => {
    const warnings = [
      ...(manifestPersistenceWarning ? [manifestPersistenceWarning] : []),
      ...(worktreeCleanupError ? [worktreeCleanupWarning(worktreeCleanupError)] : []),
    ];
    return {
      ...(warnings.length > 0 ? { infrastructureWarnings: warnings } : {}),
      ...(worktreeCleanupError ? { cleanupUnconfirmed: worktreeCleanupError.message } : {}),
    };
  };

  const startWorker = async (taskIndex: number, initialLease: ExecutorPoolLease): Promise<void> => {
    let currentLease = initialLease;
    if (signal?.aborted) {
      currentLease.release();
      return;
    }

    const item = taskItems[taskIndex];
    if (!item) return;

    const slot = taskIndex;
    activeSlots.add(slot);

    try {
      // Create isolated worktree.
      const worktree = await createWorkerWorktree(capture, item.taskId, signal);
      const artifactDir = join(waveRoot, "artifacts", item.taskId);

      const handle: WorkerHandle = {
        taskId: item.taskId,
        task: item.task,
        worktreeRoot: worktree.worktreeRoot,
        artifactDir,
        promise: runWaveWorkerLifecycle({
          taskId: item.taskId,
          task: item.task,
          capture,
          worktree,
          artifactDir,
          config,
          sourceRoot: capture.discovery.captureRoot,
          sourceRootAliases: [resolve(
            input.cwd,
            relative(capture.discovery.requestedCwd, capture.discovery.captureRoot),
          )],
          scopedModels,
          admittedPiCommand: input.admittedPiCommand,
          signal,
          executorAssignment: currentLease,
          acquireFailover: async (currentAssignment) => {
            currentLease.release();
            const nextLease = await executorPool.acquireAfterRoute(
              currentAssignment,
              () => resolvedExecutorPool(config),
              signal,
            );
            if (!nextLease) return undefined;
            currentLease = nextLease;
            return nextLease;
          },
          onLiveControl: (control) => input.onLiveControl?.(item.taskId, control),
          takeDeferredSteering: () => input.takeDeferredSteering?.(item.taskId) ?? Promise.resolve([]),
          onUpdate: (subtaskUpdate) => {
            // Track per-task latest phase and reviewers.
            taskPhases.set(item.taskId, subtaskUpdate.phase);
            if (subtaskUpdate.reviewers?.length) {
              taskReviewers.set(item.taskId, subtaskUpdate.reviewers);
            }
            if (subtaskUpdate.adapter) {
              taskExecutorInfo.set(item.taskId, {
                adapter: subtaskUpdate.adapter,
                model: subtaskUpdate.model,
              });
            }
            if (subtaskUpdate.reviewCycle !== undefined) {
              taskReviewCycles.set(item.taskId, subtaskUpdate.reviewCycle);
            }
            emitProgress(onProgress, "working", `${item.taskId}: ${subtaskUpdate.message}`, subtaskUpdate, {
              waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
              counts: computeCounts(taskItems, results, activeSlots, taskPhases),
              taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
              activity: [`${item.taskId}: ${subtaskUpdate.message}`],
            });

            // Serialize manifest at meaningful progress transitions.
            if (subtaskUpdate.phase === "executing" || subtaskUpdate.phase === "reviewing" || subtaskUpdate.phase === "correcting") {
              const taskResults: WaveTaskResult[] = taskItems.map((ti) => {
                const r = results.get(ti.taskId);
                if (r) {
                  return {
                    taskId: ti.taskId,
                    title: ti.task.title,
                    status: r.status,
                    summary: r.summary,
                    error: r.error,
                    acceptedRef: r.acceptedRef,
                    acceptedCommitSha: r.acceptedCommitSha,
                    unreviewed: r.unreviewed,
                    reviewReport: r.reviewReport,
                  };
                }
                const activeHandle = handles.find((h) => h.taskId === ti.taskId && !h.settled);
                if (activeHandle) {
                  const phase = taskPhases.get(ti.taskId) ?? "starting";
                  return {
                    taskId: ti.taskId,
                    title: ti.task.title,
                    status: phase as WaveWorkerLifecycleStatus,
                    summary: `Currently ${phase}.`,
                  };
                }
                return {
                  taskId: ti.taskId,
                  title: ti.task.title,
                  status: "queued" as WaveWorkerLifecycleStatus,
                  summary: "Queued for execution.",
                };
              });
              void queueManifestWrite(buildManifest(waveId, "working", capture, taskResults, undefined, undefined, undefined, undefined, handles, taskExecutorInfo, taskReviewCycles, taskCandidateCommits)).catch(() => {
                // A later awaited lifecycle write will retry publication. Never
                // leave a fire-and-forget progress rejection unhandled.
              });
            }
          },
        }),
        settled: false,
      };

      // Own the lifecycle rejection synchronously, before the intervening
      // task-start manifest write below. A rejection that lands while that
      // write is still pending (for example an aborted base-snapshot Git
      // child) would otherwise surface as an unhandled rejection before the
      // awaited handle.promise below attaches its handler. Ownership only;
      // the original rejection still reaches that await and keeps its
      // truthful executor_error handling.
      void handle.promise.catch(() => undefined);

      handles.push(handle);

      // Write manifest at task start with truthful "starting" status.
      const taskResultsAtStart: WaveTaskResult[] = taskItems.map((ti) => {
        const r = results.get(ti.taskId);
        if (r) {
          return {
            taskId: ti.taskId,
            title: ti.task.title,
            status: r.status,
            summary: r.summary,
            error: r.error,
            acceptedRef: r.acceptedRef,
            acceptedCommitSha: r.acceptedCommitSha,
            unreviewed: r.unreviewed,
            reviewReport: r.reviewReport,
          };
        }
        const activeHandle = handles.find((h) => h.taskId === ti.taskId && !h.settled);
        if (activeHandle) {
          const phase = taskPhases.get(ti.taskId) ?? "starting";
          return {
            taskId: ti.taskId,
            title: ti.task.title,
            status: phase as WaveWorkerLifecycleStatus,
            summary: `Currently ${phase}.`,
          };
        }
        return {
          taskId: ti.taskId,
          title: ti.task.title,
          status: "queued" as WaveWorkerLifecycleStatus,
          summary: "Queued for execution.",
        };
      });
      await queueManifestWrite(buildManifest(waveId, "working", capture, taskResultsAtStart, undefined, undefined, undefined, undefined, handles, taskExecutorInfo, taskReviewCycles, taskCandidateCommits));

      // Await the worker lifecycle.
      const result = await handle.promise;
      handle.settled = true;
      results.set(item.taskId, result);

      // Track executor info and candidate commit from the settled result.
      if (result.adapter) {
        taskExecutorInfo.set(item.taskId, {
          adapter: result.adapter,
          model: result.model,
        });
      }
      // Use acceptedCommitSha or last review cycle candidate commit.
      if (result.acceptedCommitSha) {
        taskCandidateCommits.set(item.taskId, result.acceptedCommitSha);
      } else if (result.reviewCycles.length > 0) {
        const lastCycle = result.reviewCycles[result.reviewCycles.length - 1];
        taskCandidateCommits.set(item.taskId, lastCycle.candidateCommit);
      }

      // Settled lifecycle states are externally actionable, especially the
      // brief accepted window before independent landing begins. Publish the
      // result before planning/landing so background consumers can notify the
      // orchestrator instead of skipping directly from review to landing.
      emitProgress(onProgress, "working", `${item.taskId}: worker settled ${result.status}`, undefined, {
        waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
        counts: computeCounts(taskItems, results, activeSlots, taskPhases),
        taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
        activity: [`${item.taskId}: worker settled ${result.status}`],
      });

      // Update manifest with current results — use truthful statuses.
      // Tasks that have a result use the result status.
      // Tasks currently running in active slots use their current phase.
      // Tasks not yet started use "queued".
      const taskResults: WaveTaskResult[] = taskItems.map((ti) => {
        const r = results.get(ti.taskId);
        if (r) {
          return {
            taskId: ti.taskId,
            title: ti.task.title,
            status: r.status,
            summary: r.summary,
            error: r.error,
            acceptedRef: r.acceptedRef,
            acceptedCommitSha: r.acceptedCommitSha,
            unreviewed: r.unreviewed,
            reviewReport: r.reviewReport,
          };
        }
        // Check if this task is currently running in an active slot.
        const activeHandle = handles.find((h) => h.taskId === ti.taskId && !h.settled);
        if (activeHandle) {
          const phase = taskPhases.get(ti.taskId) ?? "starting";
          return {
            taskId: ti.taskId,
            title: ti.task.title,
            status: phase as WaveWorkerLifecycleStatus,
            summary: `Currently ${phase}.`,
            acceptedRef: undefined,
            acceptedCommitSha: undefined,
          };
        }
        // Not yet started — queued.
        return {
          taskId: ti.taskId,
          title: ti.task.title,
          status: "queued" as WaveWorkerLifecycleStatus,
          summary: "Queued for execution.",
        };
      });
      await queueManifestWrite(buildManifest(waveId, "working", capture, taskResults, undefined, undefined, undefined, undefined, handles, taskExecutorInfo, taskReviewCycles, taskCandidateCommits));
    } catch (err) {
      // A failed manifest save never replaces the report of a possibly live Git child.
      if (results.get(item.taskId)?.cleanupUnconfirmed) return;
      // Worker threw unexpectedly — record as executor_error.
      const result: WaveWorkerLifecycleResult = {
        status: "executor_error",
        taskId: item.taskId,
        title: item.task.title,
        summary: err instanceof Error ? err.message : "Worker failed.",
        adapter: "none",
        error: err instanceof Error ? err.message : "Worker failed.",
        ...(isCleanupUnconfirmed(err) ? { cleanupUnconfirmed: true as const } : {}),
        reviewCycles: [],
        artifactDir: join(waveRoot, "artifacts", item.taskId),
      };
      results.set(item.taskId, result);
    } finally {
      currentLease.release();
      activeSlots.delete(slot);
    }
  };

  // Dispatch workers respecting maxWorkers concurrency.
  // Refill a free slot immediately when any worker settles rather than waiting
  // for a whole batch to complete.
  const running: Array<Promise<void>> = [];

  while (nextTaskIndex < taskItems.length) {
    // Check abort before starting new workers.
    if (signal?.aborted) {
      emitProgress(onProgress, "settling", "Abort signal received — stopping new workers");
      break;
    }

    // Fill global worker slots using the first executor pool entry with capacity.
    while (activeSlots.size < maxWorkers && nextTaskIndex < taskItems.length) {
      if (signal?.aborted) break;
      const lease = initialExecutorLeases.shift() ?? executorPool.tryAcquire();
      if (!lease) break;
      const taskIndex = nextTaskIndex++;
      const p = startWorker(taskIndex, lease);
      running.push(p);
    }

    if (nextTaskIndex >= taskItems.length || signal?.aborted) break;
    if (running.length === 0) {
      throw new Error("Executor pool has no available capacity.");
    }

    // Capacity may be constrained by either maxWorkers or a pool entry. Refill
    // immediately when the first active lifecycle settles and releases a lease.
    const settledIndex = await Promise.race(running.map((p, i) => p.then(() => i)));
    if (settledIndex >= 0 && settledIndex < running.length) {
      running.splice(settledIndex, 1);
    }
  }

  // Await all running workers to settle.
  if (running.length > 0) {
    await Promise.allSettled(running);
  }
  // Defensive release for malformed/aborted dispatch paths that did not
  // consume every caller-reserved lease.
  for (const lease of initialExecutorLeases.splice(0)) lease.release();

  // ── Phase: settling (if aborted) ──
  if (signal?.aborted) {
    emitProgress(onProgress, "settling", "Awaiting active worker settlement", undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: ["Awaiting active worker settlement"],
    });
    // Workers already have the abort signal; they will settle on their own.
    // The Promise.allSettled above already waited for them.
  }

  // ── Determine if integration should proceed ──
  const taskResultsArray: WaveTaskResult[] = taskItems.map((ti) => {
    const r = results.get(ti.taskId);
    // Tasks that never started (e.g., due to abort) are reported as cancelled,
    // not no_changes (which means the worker ran and produced no changes).
    // Tasks still in active slots (shouldn't happen after settle, but be safe)
    // use their current phase.
    if (r) {
      return {
        taskId: ti.taskId,
        title: ti.task.title,
        status: r.status,
        summary: r.summary,
        error: r.error,
        acceptedRef: r.acceptedRef,
        acceptedCommitSha: r.acceptedCommitSha,
        unreviewed: r.unreviewed,
        reviewReport: r.reviewReport,
        cleanupUnconfirmed: r.cleanupUnconfirmed,
        operationRecord: r.operationRecord,
        bundle: r.bundle,
        incidents: r.incidents,
        checkpoint: r.checkpoint,
        attempts: r.attempts,
        diagnostics: r.diagnostics,
        reviewCycles: r.reviewCycles.map(({ cycle, baseCommit, candidateCommit, candidateTreeSha, candidateRef, verdict }) =>
          ({ cycle, baseCommit, candidateCommit, candidateTreeSha, candidateRef, verdict })),
        worktree: handles.find((handle) => handle.taskId === ti.taskId)?.worktreeRoot,
        artifactDir: handles.find((handle) => handle.taskId === ti.taskId)?.artifactDir,
      };
    }
    const activeHandle = handles.find((h) => h.taskId === ti.taskId && !h.settled);
    if (activeHandle) {
      const phase = taskPhases.get(ti.taskId) ?? "starting";
      return {
        taskId: ti.taskId,
        title: ti.task.title,
        status: phase as WaveWorkerLifecycleStatus,
        summary: `Currently ${phase}.`,
      };
    }
    return {
      taskId: ti.taskId,
      title: ti.task.title,
      status: "cancelled" as WaveWorkerLifecycleStatus,
      summary: "Task was not started.",
    };
  });

  await input.onWorkersSettled?.({
    waveId, waveRoot, sourceRoot: capture.discovery.captureRoot,
    phase: "working", taskResults: taskResultsArray,
  });

  // A worker's killed Git child may still be using its worktree: keep that one.
  const removableHandles = handles.filter(({ taskId }) => !results.get(taskId)?.cleanupUnconfirmed);

  // Check if any worker failed (not accepted, completed_unreviewed, or no_changes).
  const hasFailedWorker = taskResultsArray.some(
    (tr) => !isEligibleForIntegration(tr) && tr.status !== "no_changes",
  );

  // Select eligible workers in declared order.
  const eligibleWorkers: SelectedWorker[] = taskResultsArray
    .filter((tr) => isEligibleForIntegration(tr))
    .map((tr) => ({
      taskId: tr.taskId,
      commitSha: tr.acceptedCommitSha!,
    }));

  // ── Abort: skip integration/landing ──
  if (signal?.aborted) {
    emitProgress(onProgress, "aborted", "Wave aborted — nothing landed; source workspace unchanged by this wave", undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: ["Wave aborted — nothing landed; source workspace unchanged by this wave"],
    });

    // Update manifest.
    await queueManifestWrite(buildManifest(waveId, "aborted", capture, taskResultsArray, undefined, undefined, undefined, undefined, handles, taskExecutorInfo, taskReviewCycles, taskCandidateCommits));

    // Cleanup clean worktrees.
    throwUnconfirmed(await cleanupWorktrees(removableHandles, capture));

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "aborted",
      taskResults: taskResultsArray,
    };
  }

  // ── Integration eligibility check ──
  if (hasFailedWorker) {
    const workerFailureMessage = "Integration skipped: failed worker(s) present; nothing landed, source workspace unchanged by this wave, and recovery action is required";
    emitProgress(onProgress, "completed", workerFailureMessage, undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: [workerFailureMessage],
    });

    const workerFailureOutcome: WaveIntegrationOutcome = {
      status: "worker_failure",
    };

    await queueManifestWrite(buildManifest(waveId, "completed", capture, taskResultsArray, "worker_failure", undefined, workerFailureOutcome, undefined, handles, taskExecutorInfo, taskReviewCycles, taskCandidateCommits));

    // Cleanup clean worktrees.
    worktreeCleanupError = await cleanupWorktrees(removableHandles, capture);

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "completed",
      taskResults: taskResultsArray,
      integration: workerFailureOutcome,
    };
  }

  // ── Phase: integrating ──
  emitProgress(onProgress, "integrating", `Integrating ${eligibleWorkers.length} eligible worker(s)`, undefined, {
    waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
    counts: computeCounts(taskItems, results, activeSlots, taskPhases),
    taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
    activity: [`Integrating ${eligibleWorkers.length} eligible worker(s)`],
  });

  let integrationOutcome: WaveIntegrationOutcome | undefined;
  let integrationResult: WaveIntegrationResult | undefined;

  try {
    if (input.independentLanding) {
      const selected = eligibleWorkers[0];
      const acceptedRef = taskResultsArray[0]?.acceptedRef;
      if (selected && acceptedRef) {
        const landingRef = await pinCommit(capture, selected.commitSha, { type: "integration" }, signal);
        integrationResult = {
            status: "integrated",
            integratedRef: landingRef,
            finalCommitSha: selected.commitSha,
            workerMappings: [{
              taskId: selected.taskId,
              originalCommitSha: selected.commitSha,
              integratedCommitSha: selected.commitSha,
              order: 1,
            }],
            validationStatus: "not_run",
          };
      } else {
        const landingRef = await pinCommit(capture, capture.baseCommit, { type: "integration" }, signal);
        integrationResult = {
            status: "no_changes",
            baseCommitSha: capture.baseCommit,
            integratedRef: landingRef,
            workerMappings: [],
            validationStatus: "not_run",
          };
      }
    } else {
      integrationResult = await retryInfrastructure(input.config, async (attempt) => {
        if (attempt > 0) {
          await removeWorktree(join(waveRoot, "integration"), capture.repositoryPath).catch(ignoreConfirmedFailure);
        }
        return integrateWave(capture, eligibleWorkers, signal, input.integrationHooks);
      }, signal);
    }

    if (integrationResult.status === "integrated") {
      integrationOutcome = {
        status: "integrated",
        validationStatus: "not_run",
        integratedRef: integrationResult.integratedRef,
        finalCommitSha: integrationResult.finalCommitSha,
        workerMappings: integrationResult.workerMappings.map((m) => ({
          taskId: m.taskId,
          originalCommitSha: m.originalCommitSha,
          integratedCommitSha: m.integratedCommitSha,
          order: m.order,
        })),
        worktree: integrationResult.worktree,
      };
    } else if (integrationResult.status === "conflicted") {
      integrationOutcome = {
        status: "conflicted",
        conflictingTaskId: integrationResult.conflictingTaskId,
        conflictingCommitSha: integrationResult.conflictingCommitSha,
        conflictingPaths: integrationResult.conflictingPaths,
        gitDiagnostics: integrationResult.gitDiagnostics,
        worktree: integrationResult.worktree,
        successfullyIntegrated: integrationResult.successfullyIntegrated.map((m) => ({
          taskId: m.taskId,
          originalCommitSha: m.originalCommitSha,
          integratedCommitSha: m.integratedCommitSha,
          order: m.order,
        })),
      };
    } else {
      // no_changes
      integrationOutcome = {
        status: "no_changes",
        validationStatus: "not_run",
        integratedRef: integrationResult.integratedRef,
        finalCommitSha: integrationResult.baseCommitSha,
        worktree: integrationResult.worktree,
        workerMappings: [],
      };
    }
  } catch (err) {
    // Neither a settled abort nor an ordinary failure: a Git child may be live.
    if (isCleanupUnconfirmed(err)) throw err;
    // Infrastructure error — distinct from conflicts.
    // Never mislabel as conflict; always "error".
    // Detect the deterministic integration worktree path without following symlinks.
    const integrationWorktreePath = join(waveRoot, "integration");
    let worktreeExists = false;
    try {
      await fs.lstat(integrationWorktreePath);
      worktreeExists = true;
    } catch {
      worktreeExists = false;
    }
    integrationOutcome = {
      status: "error",
      error: err instanceof Error ? err.message : "Integration failed.",
      gitDiagnostics: err instanceof Error ? err.stack : undefined,
      ...(worktreeExists ? { worktree: integrationWorktreePath } : {}),
    };
  }

  // Update manifest with integration status.
  await queueManifestWrite(buildManifest(
    waveId, "integrating", capture, taskResultsArray,
    integrationResult?.status,
    undefined,
    integrationOutcome,
    undefined,
    handles,
    taskExecutorInfo,
    taskReviewCycles,
    taskCandidateCommits,
  ));

  // ── Abort check after integration ──
  if (signal?.aborted) {
    const abortMessage = "Wave aborted after integration — nothing landed; source workspace unchanged by this wave";
    emitProgress(onProgress, "aborted", abortMessage, undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: [abortMessage],
    });

    const abortIntegrationStatus = integrationOutcome?.status ?? integrationResult?.status;
    await queueManifestWrite(buildManifest(waveId, "aborted", capture, taskResultsArray,
      abortIntegrationStatus,
      undefined,
      integrationOutcome,
      undefined,
      handles,
      taskExecutorInfo,
      taskReviewCycles,
      taskCandidateCommits,
    ));

    // Cleanup clean worktrees.
    throwUnconfirmed(await cleanupWorktrees(removableHandles, capture, integrationResult?.worktree));

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "aborted",
      taskResults: taskResultsArray,
      integration: integrationOutcome,
    };
  }

  // If integration conflicted or errored, skip landing.
  if (integrationResult?.status === "conflicted" || integrationOutcome?.status === "error") {
    const integrationStatusLabel = integrationOutcome?.status === "error"
      ? "error"
      : integrationResult?.status;
    const message = integrationOutcome?.status === "error"
      ? "Integration infrastructure error — nothing landed; source workspace unchanged by this wave and recovery action is required"
      : "Integration conflicted — nothing landed; source workspace unchanged by this wave and conflict resolution is required";
    emitProgress(onProgress, "completed", message, undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: [message],
    });

    await queueManifestWrite(buildManifest(
      waveId, "completed", capture, taskResultsArray,
      integrationStatusLabel,
      undefined,
      integrationOutcome,
      undefined,
      handles,
      taskExecutorInfo,
      taskReviewCycles,
      taskCandidateCommits,
    ));

    // Cleanup clean worktrees (preserve integration worktree for conflict diagnosis).
    worktreeCleanupError = await cleanupWorktrees(removableHandles, capture);

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "completed",
      taskResults: taskResultsArray,
      integration: integrationOutcome,
    };
  }

  // Determine the commit SHA for landing.
  // For "integrated" use the finalCommitSha; for "no_changes" use the baseCommit.
  if (!integrationResult) {
    // Should not be reached, but handle defensively.
    worktreeCleanupError = await cleanupWorktrees(removableHandles, capture);
    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "completed",
      taskResults: taskResultsArray,
      integration: integrationOutcome,
    };
  }

  const landingCommitSha = integrationResult.status === "integrated"
    ? (integrationResult as WaveIntegrationSuccess).finalCommitSha
    : capture.baseCommit;
  const integrationWorktree = integrationResult.worktree;

  // Only the final revalidation and source mutation are serialized. If a
  // previous task materialized a critical conflict, acquire waits until that
  // gate is explicitly cleared.
  const releaseSourceMutation = await sourceMutationCoordinator.acquire(
    capture.discovery.captureRoot,
    signal,
  );
  try {

  // ── Phase: planning ──
  emitProgress(onProgress, "planning", "Planning wave landing", undefined, {
    waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
    counts: computeCounts(taskItems, results, activeSlots, taskPhases),
    taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
    activity: ["Planning wave landing"],
  });

  let landingPlan: LandingPlan;
  try {
    landingPlan = await retryInfrastructure(input.config, () => planWaveLanding(
      capture,
      landingCommitSha,
      capture.discovery.captureRoot,
      signal,
    ), signal);
  } catch (err) {
    if (isCleanupUnconfirmed(err)) throw err;
    if (signal?.aborted) {
      const abortMessage = "Wave aborted during landing planning — nothing landed; source workspace unchanged by this wave";
      emitProgress(onProgress, "aborted", abortMessage, undefined, {
        waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
        counts: computeCounts(taskItems, results, activeSlots, taskPhases),
        taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
        activity: [abortMessage],
      });
      await queueManifestWrite(buildManifest(
        waveId, "aborted", capture, taskResultsArray,
        integrationResult.status,
        "aborted",
        integrationOutcome,
        { status: "aborted" },
        handles,
        taskExecutorInfo,
        taskReviewCycles,
        taskCandidateCommits,
      ));
      throwUnconfirmed(await cleanupWorktrees(removableHandles, capture, integrationWorktree));
      return {
        ...infrastructureWarnings(),
        waveId,
        waveRoot,
        sourceRoot: capture.discovery.captureRoot,
        phase: "aborted",
        taskResults: taskResultsArray,
        integration: integrationOutcome,
        landing: { status: "aborted" },
      };
    }
    const planningError = err instanceof Error ? err.message : "unknown";
    const planningErrorMessage = `Landing planning failed: ${planningError} — nothing landed; source workspace unchanged by this wave and recovery action is required`;
    const planningErrorOutcome: WaveLandingOutcome = {
      status: "planning_error",
      failureReason: planningError,
    };
    emitProgress(onProgress, "completed", planningErrorMessage, undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: [planningErrorMessage],
    });

    await queueManifestWrite(buildManifest(
      waveId, "completed", capture, taskResultsArray,
      integrationResult.status,
      "planning_error",
      integrationOutcome,
      planningErrorOutcome,
      handles,
      taskExecutorInfo,
      taskReviewCycles,
      taskCandidateCommits,
    ));

    worktreeCleanupError = await cleanupWorktrees(removableHandles, capture, integrationWorktree);

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "completed",
      taskResults: taskResultsArray,
      integration: integrationOutcome,
      landing: planningErrorOutcome,
    };
  }

  // ── Abort check after planning ──
  if (signal?.aborted) {
    const abortMessage = "Wave aborted after planning — nothing landed; source workspace unchanged by this wave";
    emitProgress(onProgress, "aborted", abortMessage, undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: [abortMessage],
    });

    await queueManifestWrite(buildManifest(waveId, "aborted", capture, taskResultsArray,
      integrationResult?.status,
      "aborted",
      integrationOutcome,
      { status: "aborted" },
      handles,
      taskExecutorInfo,
      taskReviewCycles,
      taskCandidateCommits,
    ));

    throwUnconfirmed(await cleanupWorktrees(removableHandles, capture, integrationWorktree));

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "aborted",
      taskResults: taskResultsArray,
      integration: integrationOutcome,
      landing: { status: "aborted" },
    };
  }

  // If plan has conflicts, skip landing.
  if (landingPlan.conflicts.length > 0) {
    const conflictResolution = await input.onLandingConflict?.({ capture, plan: landingPlan });
    // #126 D1: report the source-workspace truth. Only a callback that
    // actually materialized conflicts may claim the workspace changed; with no
    // callback (or one that declined to mutate) nothing landed.
    const conflictMaterialized = conflictResolution?.materialized === true;
    const landingConflictMessage = conflictMaterialized
      ? `Landing planning found ${landingPlan.conflicts.length} conflict(s) — conflicts were materialized in the source workspace (clean paths applied and conflict markers written); conflict resolution is required`
      : `Landing planning found ${landingPlan.conflicts.length} conflict(s) — nothing landed; source workspace unchanged by this wave and conflict resolution is required`;
    emitProgress(onProgress, "completed", landingConflictMessage, undefined, {
      waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
      counts: computeCounts(taskItems, results, activeSlots, taskPhases),
      taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
      activity: [landingConflictMessage],
    });

    const conflictedLandingOutcome: WaveLandingOutcome = {
      status: "conflicted",
      conflicts: landingPlan.conflicts,
      ...(conflictMaterialized ? { conflictMaterialized: true } : {}),
    };
    await queueManifestWrite(buildManifest(
      waveId, "completed", capture, taskResultsArray,
      integrationResult.status,
      "conflicted",
      integrationOutcome,
      conflictedLandingOutcome,
      handles,
      taskExecutorInfo,
      taskReviewCycles,
      taskCandidateCommits,
    ));

    worktreeCleanupError = await cleanupWorktrees(removableHandles, capture, integrationWorktree);

    return {
      ...infrastructureWarnings(),
      waveId,
      waveRoot,
      sourceRoot: capture.discovery.captureRoot,
      phase: "completed",
      taskResults: taskResultsArray,
      integration: integrationOutcome,
      landing: conflictedLandingOutcome,
    };
  }

  // ── Phase: landing ──
  emitProgress(onProgress, "landing", "Executing wave landing", undefined, {
    waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
    counts: computeCounts(taskItems, results, activeSlots, taskPhases),
    taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
    activity: ["Executing wave landing"],
  });

  let landingResult: LandingExecutionResult;
  try {
    landingResult = await executeWaveLanding(landingPlan, capture, signal);
  } catch (err) {
    if (isCleanupUnconfirmed(err)) throw err;
    landingResult = {
      status: "rolled_back",
      appliedPaths: [],
      failedAtPath: null,
      failureReason: err instanceof Error ? err.message : "Landing failed.",
    };
  }

  // Build landing outcome with HEAD drift provenance.
  const landingOutcome: WaveLandingOutcome = buildLandingOutcome(landingResult, landingPlan.headDrift);

  // Update manifest with landing status.
  await queueManifestWrite(buildManifest(
    waveId, "completed", capture, taskResultsArray,
    integrationResult.status,
    landingResult.status,
    integrationOutcome,
    landingOutcome,
    handles,
    taskExecutorInfo,
    taskReviewCycles,
    taskCandidateCommits,
  )).catch((error: unknown) => {
    if (landingResult.status !== "landed") throw error;
    manifestPersistenceWarning = landingSaveWarning("wave manifest", error);
  });

  // Cleanup clean worktrees including integration worktree.
  worktreeCleanupError = await cleanupWorktrees(removableHandles, capture, integrationWorktree);

  const landingMessage = landingResult.status === "landed"
    ? "Wave completed: executor changes landed in the source workspace"
    : landingResult.status === "conflicted"
      ? "Landing conflicted — nothing landed; source workspace unchanged by this wave and conflict resolution is required"
      : landingResult.status === "rolled_back"
        ? "Landing failed and was rolled back — source workspace restored; recovery action is required"
        : "Landing rollback incomplete — source workspace may be partially modified; manual recovery is required";
  emitProgress(onProgress, "completed", landingMessage, undefined, {
    waveId, waveRoot, baseCommit: capture.baseCommit, maxWorkers,
    counts: computeCounts(taskItems, results, activeSlots, taskPhases),
    taskStatuses: buildTaskStatuses(handles, results, taskPhases, taskReviewers, taskExecutorInfo, taskReviewCycles, taskCandidateCommits),
    activity: [landingMessage],
  });

  completedResult = {
    ...infrastructureWarnings(),
    waveId,
    waveRoot,
    sourceRoot: capture.discovery.captureRoot,
    phase: "completed",
    taskResults: taskResultsArray,
    integration: integrationOutcome,
    landing: landingOutcome,
  };
  return completedResult;
  } finally {
    releaseSourceMutation();
  }
  } catch (error) {
    unconfirmed = reportUnconfirmed(error);
    throw unconfirmed ?? error;
  } finally {
    clearInterval(waveOwnerHeartbeat);
    await waveHeartbeatTail;
    try {
      await releaseWaveOwner(waveRoot, waveOwner);
    } catch (error) {
      if (unconfirmed) throw unconfirmed;
      if (completedResult?.landing?.status !== "landed") throw reportUnconfirmed(error) ?? error;
      (completedResult.infrastructureWarnings ??= []).push(landingSaveWarning("wave owner release", error));
    }
  }
}

// ── landing outcome builder ──────────────────────────────────────────────────

function buildLandingOutcome(
  result: LandingExecutionResult,
  headDrift?: { drifted: boolean; capturedHead?: string; currentHead?: string },
): WaveLandingOutcome {
  switch (result.status) {
    case "landed":
      return {
        status: "landed",
        appliedPaths: result.appliedPaths,
        alreadyAppliedPaths: result.alreadyAppliedPaths,
        manifestPath: result.manifestPath,
        ...(headDrift ? { headDrift } : {}),
      };
    case "conflicted":
      return {
        status: "conflicted",
        conflicts: result.conflicts,
        ...(headDrift ? { headDrift } : {}),
      };
    case "rolled_back":
      return {
        status: "rolled_back",
        appliedPaths: result.appliedPaths,
        failedAtPath: result.failedAtPath,
        failureReason: result.failureReason,
        ...(headDrift ? { headDrift } : {}),
      };
    case "recovery_required":
      return {
        status: "recovery_required",
        manifestPath: result.diagnostics.manifestPath,
        failedAtPath: result.diagnostics.failedAtPath,
        failureReason: result.diagnostics.failureReason,
        rollbackError: result.diagnostics.rollbackError,
        ...(headDrift ? { headDrift } : {}),
      };
  }
}

// ── worktree cleanup helper ──────────────────────────────────────────────────

async function cleanupWorktrees(
  handles: WorkerHandle[],
  capture: WaveCaptureResult,
  integrationWorktree?: string,
): Promise<Error | undefined> {
  // Clean integration worktree last, if provided and clean.
  for (const { worktreeRoot, artifactDir } of [...handles, ...(integrationWorktree ? [{ worktreeRoot: integrationWorktree, artifactDir: undefined }] : [])]) {
    const unconfirmed = await cleanupWorktree(worktreeRoot, capture.repositoryPath, artifactDir);
    if (unconfirmed) return unconfirmed;
  }
  return undefined;
}
