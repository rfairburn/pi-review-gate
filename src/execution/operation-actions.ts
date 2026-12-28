import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolvedExecutorPool, type ReviewGateConfig } from "../config";
import { GitCheckpointError, isCleanupUnconfirmed, unlessUnconfirmed } from "../checkpoint/errors";
import { landingSaveWarning } from "./landing-bookkeeping";
import { atomicWrite } from "./durable-write";
import { createEvidenceState, captureObservedToolPathAfterStates, recordReviewEvidenceNote } from "../evidence";
import { persistObservedToolEvidence, restoreObservedToolEvidence } from "./observed-evidence";
import { normalizeWorkerReviewEvidencePolicy, workerReviewEvidenceScope } from "./review-evidence-policy";
import type { ExecutorPoolAssignment } from "./executor-pool";
import {
  normalizeCandidate,
  reviewCycleAliasRefName,
  verifyCandidateCommitIdentity,
  verifyCheckpointRefPath,
  verifyReviewCycleIdentity,
  waveLineageOf,
  type WaveLineage,
} from "./wave-commits";
import type { WaveIntegrationResult } from "./wave-integration";
import { executeWaveLanding, inspectLandingRecoveryManifests, planWaveLanding, recoverLandingManifest, type LandingExecutionResult, type LandingPlan, type LandingRecoveryManifestInspection } from "./wave-landing";
import { readWaveCaptureRecord, type WaveCaptureResult } from "./wave-repository";
import { runWaveWorkerLifecycle, type WaveWorkerLifecycleResult } from "./wave-worker-lifecycle";
import { createTaskInstructionEvidenceRecorder, persistTaskDefinition, resumeWaveWorker, synchronizeTaskAndOperationToolCatalog, type WaveWorkerResult, type WaveWorkerTask } from "./wave-worker";
import { createWorkerWorktree, discardIncompleteWorktree, pinCommit, removeTaskWorktree, worktreeCleanupWarning, type WorkerWorktree } from "./wave-worktrees";
import { GIT_NO_LOCKS_ENV as GIT_ENV, validateSafeId } from "./wave-validation";
import {
  incompleteWorktreeRefusal,
  worktreeGitMarkerPath,
  worktreeRemovalPath,
  createReattachmentBundle,
  createIncident,
  markUnconfirmedCleanup,
  operationOwnershipStatus,
  operationRecordPath,
  readOperationRecord,
  releaseOperationOwner,
  stopOnLiveGit,
  withLiveGit,
  writeOperationRecord,
  type ExecutionIncident,
  type OperationRecord,
  type OperationInstruction,
  type RecoveryCheckpoint,
  type ReattachmentBundle,
} from "./operation-record";
import type { WaveManifest, WaveManifestTask, WaveTaskResult } from "./wave-controller";
import { ExecutorPoolScheduler, type ExecutorPoolLease } from "./executor-pool";
import { acquireWaveOwner, heartbeatWaveOwner, inspectWaveOwner, releaseWaveOwner } from "./wave-owner";
import type { ContinuationProgressUpdate, ExecutorLiveControl } from "./types";
import { settleReadOnlyChild, settleWritingChild } from "../capture";
import { sourceMutationCoordinator } from "./source-mutation-lease";
import { computeRetryDelay, waitForRetry } from "./retry-delay";

export interface OperationInspection {
  bundle: ReattachmentBundle;
  staleBundle: boolean;
  record: OperationRecord;
  manifest: {
    path: string;
    phase: string;
    sourceRoot: string;
    repositoryPath: string;
    baseCommit: string;
    baseRef: string;
    integrationStatus?: string;
    landingStatus?: string;
    sourceWorkspace: {
      disposition: "unchanged" | "landed" | "recovery_required";
      guidance: string;
    };
    integration?: {
      status?: string;
      validationStatus?: string;
      integratedRef?: string;
      finalCommitSha?: string;
      worktree?: string;
      worktreeDisposition?: "preserved_for_diagnosis" | "cleanup_attempted";
      conflictingTaskId?: string;
      conflictingCommitSha?: string;
      conflictingPaths?: string[];
      gitDiagnostics?: string;
      error?: string;
      workerMappings?: Array<{ taskId: string; originalCommitSha: string; integratedCommitSha: string; order: number }>;
      successfullyIntegrated?: Array<{ taskId: string; originalCommitSha: string; integratedCommitSha: string; order: number }>;
    };
    landing?: {
      status?: string;
      appliedPaths?: string[];
      alreadyAppliedPaths?: string[];
      conflicts?: Array<{ path: string; reason: string }>;
      failedAtPath?: string | null;
      failureReason?: string;
      manifestPath?: string;
      rollbackError?: string;
      headDrift?: { drifted: boolean; capturedHead?: string; currentHead?: string };
      recoveryManifests?: LandingRecoveryManifestInspection[];
    };
    tasks: WaveManifestTask[];
    task?: WaveManifestTask;
  };
  live: boolean;
  checkpointVerification: {
    status: "verified" | "missing" | "invalid";
    error?: string;
    /** The check left a Git child that may still be live, so it says nothing about the checkpoint. */
    cleanupUnconfirmed?: true;
  };
  steerable: false;
  safeActions: Array<"continue" | "inspect">;
  blockedActions: Array<{ action: string; reason: string }>;
}

/**
 * #781: the strict operation-state refusal, shared by `inspectOperation` and
 * `continueOperation` so an inspection can never report a continuation the
 * execution path would refuse. A legacy active record with no durable writer
 * lease is not continuable even when its checkpoint verifies: an unrecorded
 * writer may still own the worktree.
 */
async function strictContinuationStateRefusal(record: OperationRecord): Promise<string | undefined> {
  if (record.state === "failed_critical") {
    return `Operation state ${record.state} cannot be continued automatically.`;
  }
  if (["running", "compacting", "retrying"].includes(record.state) && !record.owner) {
    return "Operation predates durable writer ownership and may still have an unrecorded writer; automatic continuation is blocked.";
  }
  return incompleteWorktreeRefusal(record);
}

/** `liveGit` names a Git child that may still be live, beside which the checkpoint is not checked. */
export async function inspectOperation(bundle: ReattachmentBundle, liveGit?: string): Promise<OperationInspection> {
  const { waveRoot, manifest, record } = await resolveOperation(bundle);
  const ownership = operationOwnershipStatus(record);
  const waveOwnership = await inspectWaveOwner(waveRoot);
  const landingRecoveryManifests = await inspectLandingRecoveryManifests(waveRoot);
  const activeLandingRecovery = landingRecoveryManifests.some((recovery) =>
    recovery.state === "in_progress" || recovery.state === "recovery_required" || !recovery.verified);
  const legacyTerminalWave = !waveOwnership.lease && ["completed", "aborted"].includes(manifest.phase);
  const waveProcessAlive = waveOwnership.processAlive && !legacyTerminalWave;
  const activeState = ["running", "compacting", "retrying"].includes(record.state);
  const checkpointVerification: OperationInspection["checkpointVerification"] = liveGit
    ? { status: "invalid", error: liveGit, cleanupUnconfirmed: true }
    : record.checkpoint
    ? await verifyRecoveryCheckpoint(waveRoot, record).then(
        () => ({ status: "verified" as const }),
        (error) => ({
          status: "invalid" as const,
          error: error instanceof Error ? error.message : String(error),
          ...(isCleanupUnconfirmed(error) ? { cleanupUnconfirmed: true as const } : {}),
        }),
      )
    : { status: "missing" };
  const canReconcileAbandonedWriter = activeState
    && Boolean(record.owner)
    && (ownership.status === "dead" || ownership.status === "released");
  const stateRefusal = await strictContinuationStateRefusal(record);
  const canContinue = !ownership.processAlive
    && !waveProcessAlive
    && (!activeLandingRecovery || landingRecoveryManifests.every((recovery) => recovery.verified))
    && stateRefusal === undefined
    && (checkpointVerification.status === "verified" || canReconcileAbandonedWriter);
  const sourceDisposition = activeLandingRecovery || manifest.landingStatus === "recovery_required"
    ? "recovery_required"
    : manifest.landingStatus === "landed"
    ? "landed"
    : "unchanged";
  const sourceGuidance = sourceDisposition === "landed"
    ? "The wave changes were landed into the source workspace."
    : sourceDisposition === "recovery_required"
      ? "Landing rollback was incomplete; inspect the recovery manifest before modifying the source workspace."
      : manifest.landingConflictMaterialized === true
        // D1: a conflicted landing whose onLandingConflict callback materialized
        // markers did change the source — do not claim it is unchanged.
        ? "Conflicts were materialized into the source workspace by this wave; resolve them and call SubtasksMarkClean."
        : "The wave did not land executor changes; the source workspace remains unchanged by this wave.";
  return {
    bundle: createReattachmentBundle(record, waveRoot),
    staleBundle: bundle.expectedRevision !== record.revision,
    record,
    manifest: {
      path: join(waveRoot, "wave-manifest.json"),
      phase: manifest.phase,
      sourceRoot: manifest.sourceRoot,
      repositoryPath: manifest.repositoryPath,
      baseCommit: manifest.baseCommit,
      baseRef: manifest.baseRef,
      integrationStatus: manifest.integrationStatus,
      landingStatus: manifest.landingStatus,
      sourceWorkspace: {
        disposition: sourceDisposition,
        guidance: sourceGuidance,
      },
      integration: manifest.integrationStatus ? {
        status: manifest.integrationStatus,
        validationStatus: manifest.integrationValidationStatus,
        integratedRef: manifest.integrationRef,
        finalCommitSha: manifest.integrationFinalCommitSha,
        worktree: manifest.integrationWorktree,
        worktreeDisposition: manifest.integrationWorktree
          ? manifest.integrationStatus === "conflicted" || manifest.integrationStatus === "error"
            ? "preserved_for_diagnosis"
            : "cleanup_attempted"
          : undefined,
        conflictingTaskId: manifest.integrationConflictingTaskId,
        conflictingCommitSha: manifest.integrationConflictingCommitSha,
        conflictingPaths: manifest.integrationConflictingPaths,
        gitDiagnostics: manifest.integrationGitDiagnostics,
        error: manifest.integrationError,
        workerMappings: manifest.integrationWorkerMappings,
        successfullyIntegrated: manifest.integrationSuccessfullyIntegrated,
      } : undefined,
      landing: manifest.landingStatus || landingRecoveryManifests.length > 0 ? {
        status: manifest.landingStatus,
        appliedPaths: manifest.landingAppliedPaths,
        alreadyAppliedPaths: manifest.landingAlreadyAppliedPaths,
        conflicts: manifest.landingConflicts,
        failedAtPath: manifest.landingFailedAtPath,
        failureReason: manifest.landingFailureReason,
        manifestPath: manifest.landingManifestPath,
        rollbackError: manifest.landingRollbackError,
        headDrift: manifest.landingHeadDrift,
        recoveryManifests: landingRecoveryManifests,
      } : undefined,
      tasks: manifest.tasks,
      task: manifest.tasks.find((task) => task.taskId === record.taskId),
    },
    live: ownership.processAlive || waveProcessAlive,
    checkpointVerification,
    steerable: false,
    safeActions: canContinue ? ["continue", "inspect"] : ["inspect"],
    blockedActions: [
      { action: "steer", reason: ownership.status === "live"
        ? "The executor is live, but foreground adapters do not yet accept steering."
        : "The current executor adapters are foreground-only and this operation has no live turn." },
      ...(!canContinue ? [{ action: "continue", reason: waveProcessAlive
        ? waveOwnership.message
        : ownership.processAlive
          ? ownership.message
          : activeLandingRecovery && landingRecoveryManifests.some((recovery) => !recovery.verified)
            ? "A landing recovery manifest is unverified; source mutation is blocked."
          : checkpointVerification.status === "invalid"
            ? `Recovery checkpoint verification failed: ${checkpointVerification.error}`
          : stateRefusal ?? `Operation state ${record.state} does not currently permit an automatic continuation.` }] : []),
    ],
  };
}

/** Inspect for a caller that goes on to use Git: it stops at a child that may still be live. */
export async function inspectOperationForGit(bundle: ReattachmentBundle): Promise<OperationInspection> {
  const inspection = await inspectOperation(bundle);
  const { cleanupUnconfirmed, error } = inspection.checkpointVerification;
  if (cleanupUnconfirmed) throw new GitCheckpointError(error!, "cleanup_unconfirmed");
  return inspection;
}

export async function reattachmentBundlesForWave(inputWaveRoot: string): Promise<ReattachmentBundle[]> {
  const waveRoot = await fs.realpath(resolve(inputWaveRoot));
  if (!basename(waveRoot).startsWith("wave-")) throw new Error("Invalid wave root.");
  const manifest = JSON.parse(await readFile(join(waveRoot, "wave-manifest.json"), "utf8")) as WaveManifest;
  if (manifest.version !== 1 || typeof manifest.waveId !== "string") throw new Error("Invalid wave manifest.");
  const bundles: ReattachmentBundle[] = [];
  for (const task of manifest.tasks) {
    const artifactDir = join(waveRoot, "artifacts", task.taskId);
    const path = operationRecordPath(artifactDir);
    const record = await readOperationRecord(path).catch(() => undefined);
    if (!record) continue;
    if (record.waveId !== manifest.waveId || record.taskId !== task.taskId || record.operationId !== `${manifest.waveId}/${task.taskId}`) {
      throw new Error(`Operation identity mismatch for ${task.taskId}.`);
    }
    if (await fs.realpath(record.artifactDir) !== await fs.realpath(artifactDir)) {
      throw new Error(`Operation artifact ownership mismatch for ${task.taskId}.`);
    }
    bundles.push(createReattachmentBundle(record, waveRoot));
  }
  return bundles;
}

export async function inspectWaveRoot(inputWaveRoot: string): Promise<{
  waveRoot: string;
  manifest: WaveManifest;
  ownership: Awaited<ReturnType<typeof inspectWaveOwner>>;
  bundles: ReattachmentBundle[];
  landingRecoveryManifests: LandingRecoveryManifestInspection[];
  recovery: {
    sourceWorkspaceUnchanged: boolean | "unknown";
    unfinishedTasks: Array<{ taskId: string; status: string; task?: WaveWorkerTask }>;
    guidance: string;
  };
}> {
  const waveRoot = await fs.realpath(resolve(inputWaveRoot));
  if (!basename(waveRoot).startsWith("wave-")) throw new Error("Invalid wave root.");
  const manifest = JSON.parse(await readFile(join(waveRoot, "wave-manifest.json"), "utf8")) as WaveManifest;
  if (manifest.version !== 1 || typeof manifest.waveId !== "string") throw new Error("Invalid wave manifest.");
  const ownership = await inspectWaveOwner(waveRoot);
  const legacyTerminalWave = !ownership.lease && ["completed", "aborted"].includes(manifest.phase);
  const controllerMayBeActive = ownership.processAlive && !legacyTerminalWave;
  const bundles = await reattachmentBundlesForWave(waveRoot);
  const landingRecoveryManifests = await inspectLandingRecoveryManifests(waveRoot);
  const sourceUncertain = manifest.landingStatus === "recovery_required"
    || landingRecoveryManifests.some((recovery) => recovery.state === "in_progress" || recovery.state === "recovery_required" || !recovery.verified);
  const unfinishedTasks = manifest.tasks
    .filter((task) => !["accepted", "accepted_with_warnings", "completed_unreviewed", "no_changes"].includes(task.status))
    .map((task) => ({ taskId: task.taskId, status: task.status, task: task.task }));
  return {
    waveRoot,
    manifest,
    ownership,
    bundles,
    landingRecoveryManifests,
    recovery: {
      sourceWorkspaceUnchanged: sourceUncertain ? "unknown" : manifest.landingStatus === "landed" ? false : true,
      unfinishedTasks,
      guidance: controllerMayBeActive
        ? "The existing wave controller may still be active; do not start another writer."
        : sourceUncertain
          ? "Resolve the authenticated landing recovery manifest before changing the source workspace."
          : unfinishedTasks.length > 0
            ? "Use the retained task definitions and operation bundles to inspect or deliberately re-dispatch only unfinished work."
            : "All durable task results are available for inspection.",
    },
  };
}

/** Only a successful landing advances the source baseline. A checkpoint may
 * already contain edits the source has never seen. Legacy waves record the
 * worker commit in the integration mapping rather than on the manifest task. */
export async function resolveLandingBase(
  capture: WaveCaptureResult,
  record: OperationRecord,
  manifest: Pick<OperationInspection["manifest"], "task" | "landingStatus" | "integrationStatus" | "integration">,
  manualBase?: string,
): Promise<string | undefined> {
  const previous = manifest.task?.lastLandedCommitSha;
  if (manualBase === undefined && record.state !== "landed" && previous === undefined
    && manifest.landingStatus !== "landed") return undefined;
  const landed = manualBase ?? (record.state === "landed" ? record.checkpoint?.commitSha
    : previous ?? manifest.integration?.workerMappings?.find(item => item.taskId === record.taskId)?.originalCommitSha
      ?? (manifest.integrationStatus === "no_changes" ? capture.baseCommit : undefined));
  if (!landed || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(landed)) {
    throw new Error("Cannot verify the last landing's worker commit; preserve the retained files and inspect the wave before continuing.");
  }
  if (landed !== capture.baseCommit) {
    await verifyCandidateCommitIdentity(capture.repositoryPath, {
      commitSha: landed, baseCommit: capture.baseCommit, taskId: record.taskId,
      lineage: { rootWaveId: waveLineageOf(capture).rootWaveId, generation: record.generation },
    });
  }
  return landed;
}

const INTERRUPTED_TURN_NOTE = "Tool observations from the interrupted worker turn may be missing. Earlier saved observations are preserved; retained edits alone do not identify who made them.";

async function runContinuation(resolved: Awaited<ReturnType<typeof resolveOperation>>, input: {
  bundle: ReattachmentBundle;
  /** Read under the source lease: MarkClean may settle a conflict while we run. */
  manualLandingBase?: () => string | undefined;
  instructions: string;
  instructionId: string;
  /**
   * #179: explicit same-worktree continuation. When true, a stopped operation
   * without a verified checkpoint continues in exactly its retained managed
   * worktree after the read-only {@link verifyInPlaceContinuation} preflight.
   * The opt-in is deliberately constrained to the no-verified-checkpoint case:
   * when the durable checkpoint still verifies, in-place continuation is
   * refused (the retained folder may sit behind the checkpoint, and the
   * normalized candidate could silently omit checkpointed work). Omitted/false
   * keeps the strict checkpoint-verified default.
   */
  inPlace?: boolean;
  config: ReviewGateConfig;
  scopedModels?: string[];
  /**
   * #682: trusted host-admitted Pi executable for the resumed turn and the
   * following lifecycle (Pi executor and Pi model subtask reviewers). Runtime
   * only: never persisted. Omitted keeps the default `pi` resolution.
   */
  admittedPiCommand?: string;
  signal?: AbortSignal;
  onUpdate?: (update: ContinuationProgressUpdate) => void;
  executorAssignment?: ExecutorPoolLease;
  executorPool?: ExecutorPoolScheduler;
  onLiveControl?: (control: ExecutorLiveControl | undefined) => void;
  takeDeferredSteering?: () => Promise<Array<{ instruction: string; instructionId: string }>>;
  onWorkerSettled?: (lifecycle: WaveWorkerLifecycleResult) => void | Promise<void>;
  /** Called while holding the source lease when landing detects conflicts.
   * Return `{ materialized: true }` only if the callback actually mutated the
   * source workspace; otherwise return `{ materialized: false }`. */
  onLandingConflict?: (input: { capture: Awaited<ReturnType<typeof readWaveCaptureRecord>>; plan: LandingPlan }) =>
    | { materialized: boolean }
    | Promise<{ materialized: boolean }>;
}): Promise<{
  inspection: OperationInspection;
  lifecycle?: WaveWorkerLifecycleResult;
  integration?: WaveIntegrationResult;
  landing?: LandingExecutionResult;
  duplicateInstruction?: boolean;
  /** Set when a landed continuation's worktree cleanup left a Git child unconfirmed. */
  worktreeWarning?: string;
  landingWarnings?: string[];
}> {
  const { waveRoot, manifest } = resolved;
  let record = resolved.record;
  const discloseInterruptedTurn = async (): Promise<void> => {
    // Review/integration/landing retries also use "retrying", after a completed turn.
    if (record.state === "retrying" && record.attempts.at(-1)?.outcome === "completed") return;
    const task = await readOperationTask(record.artifactDir);
    const evidence = createEvidenceState();
    await restoreObservedToolEvidence(evidence, record.artifactDir, record.worktreeRoot, {
      required: requiresSavedToolEvidence(task),
    });
    recordReviewEvidenceNote(evidence, INTERRUPTED_TURN_NOTE);
    await persistObservedToolEvidence(evidence, record.artifactDir);
  };
  if (input.bundle.expectedRevision !== record.revision) {
    throw new Error(
      `Stale reattachment bundle revision ${input.bundle.expectedRevision}; current operation revision is ${record.revision}. Inspect and retry with the returned bundle.`,
    );
  }
  const inPlace = input.inPlace === true;
  const priorInstruction = record.instructions.find((item) => item.instructionId === input.instructionId);
  if (priorInstruction) {
    if ((priorInstruction.inPlace === true) !== inPlace) {
      throw new Error(
        `Instruction ${input.instructionId} was already recorded ${priorInstruction.inPlace === true ? "as an explicit in-place continuation" : "without the in-place opt-in"}; `
          + "retry with the same inPlace value or use a new instructionId.",
      );
    }
    return {
      inspection: await inspectOperation(createReattachmentBundle(record, waveRoot)),
      duplicateInstruction: true,
    };
  }
  const ownership = operationOwnershipStatus(record);
  const waveOwnership = await inspectWaveOwner(waveRoot);
  const legacyTerminalWave = !waveOwnership.lease && ["completed", "aborted"].includes(manifest.phase);
  if (waveOwnership.processAlive && !legacyTerminalWave) {
    throw new Error(`Wave still has a live or uncertain controller. ${waveOwnership.message} Inspect again before continuing.`);
  }
  const continuationOwner = await acquireWaveOwner(waveRoot, manifest.waveId);
  let continuationHeartbeatTail: Promise<void> = Promise.resolve();
  const continuationHeartbeat = setInterval(() => {
    continuationHeartbeatTail = continuationHeartbeatTail
      .then(() => heartbeatWaveOwner(waveRoot, continuationOwner))
      .catch(() => undefined);
  }, 5_000);
  continuationHeartbeat.unref?.();
  let continuationOwnerReleased = false;
  const releaseContinuationOwner = async () => {
    if (continuationOwnerReleased) return;
    continuationOwnerReleased = true;
    clearInterval(continuationHeartbeat);
    await continuationHeartbeatTail;
    await releaseWaveOwner(waveRoot, continuationOwner);
  };
  try {
  let capture: Awaited<ReturnType<typeof readWaveCaptureRecord>>;
  // The prior candidate identity the continuation adopts/normalizes against.
  // The strict default always has one; the in-place path never does
  // (verifyInPlaceContinuation refuses any wave whose durable checkpoint still
  // verifies, so the retained folder is never normalized against checkpoint
  // identity its tree may not contain).
  let priorCheckpoint: RecoveryCheckpoint | undefined;
  let inPlacePreflight: InPlaceContinuationPreflight | undefined;
  if (inPlace) {
    // #179: explicit in-place continuation. The preflight is strictly
    // read-only and refuses outstanding landing recovery rather than running
    // it; no reconciliation stages the retained worktree here.
    capture = await readWaveCaptureRecord(waveRoot);
    inPlacePreflight = await verifyInPlaceContinuation({ waveRoot, record, capture, manifest });
    if (record.state === "running" || record.state === "compacting" || record.state === "retrying") {
      // The owner is recorded and proven dead/released by the preflight.
      // Release it as bookkeeping only; the retained worktree stays as-is.
      await discloseInterruptedTurn();
      releaseOperationOwner(record);
      record.incidents.push(createIncident({
        attempt: Math.max(1, record.attempts.length),
        generation: record.generation,
        cause: "interruption",
        stage: "application_restart",
        message: "The prior writer ended without releasing the operation; its retained worktree is kept exactly as-is for an explicit in-place continuation (no checkpoint was staged).",
        retryable: true,
      }));
      record.state = "paused_recoverable";
      await writeOperationRecord(record);
    }
    // #179 audit finding: a verified checkpoint is never carried into an
    // in-place continuation. verifyInPlaceContinuation refuses any wave whose
    // durable checkpoint still verifies, so the retained folder is never
    // silently normalized against checkpoint identity that its tree may not
    // contain (checkpointed work must not be omitted without explicit
    // inspection).
    priorCheckpoint = undefined;
  } else {
  const landingRecoveryManifests = await inspectLandingRecoveryManifests(waveRoot);
  for (const recovery of landingRecoveryManifests) {
    if (recovery.state !== "in_progress" && recovery.state !== "recovery_required") continue;
    if (!recovery.verified) {
      throw new Error(`Landing recovery manifest is not verified; source mutation remains blocked: ${recovery.manifestPath} (${recovery.error ?? "unknown verification error"})`);
    }
    const result = await recoverLandingManifest(recovery.manifestPath);
    if (result.status !== "recovered" && result.status !== "terminal") {
      throw new Error(`Landing recovery could not complete automatically: ${JSON.stringify(result)}`);
    }
  }
  if (ownership.processAlive) {
    throw new Error(`Operation still has a live or uncertain writer. ${ownership.message} Inspect again before continuing.`);
  }
  const stateRefusal = await strictContinuationStateRefusal(record);
  if (stateRefusal !== undefined) throw new Error(stateRefusal);
  if (record.state === "running" || record.state === "compacting" || record.state === "retrying") {
    await discloseInterruptedTurn();
    record = await reconcileAbandonedOperation(record, waveRoot);
  }
  capture = await readWaveCaptureRecord(waveRoot);
  if (!record.checkpoint?.verified) {
    throw new Error("Operation cannot continue because its verified recovery checkpoint is missing.");
  }
  try {
    await verifyRecoveryCheckpoint(waveRoot, record, capture);
  } catch (error) {
    // An unfinished check does not make the checkpoint unverifiable.
    if (isCleanupUnconfirmed(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    record.state = "failed_critical";
    record.incidents.push(createIncident({
      attempt: Math.max(1, record.attempts.length),
      generation: record.generation,
      cause: "workspace_error",
      stage: "checkpoint_verification",
      message,
      retryable: false,
      terminalCode: "recovery_state_corrupt_or_unverifiable",
    }));
    await writeOperationRecord(record);
    throw new Error(`Recovery checkpoint verification failed; automatic continuation is blocked: ${message}`);
  }
  priorCheckpoint = record.checkpoint;
  }
  const manifestTask = manifest.tasks.find(item => item.taskId === record.taskId);
  const landingHistory = {
    task: manifestTask, landingStatus: manifest.landingStatus, integrationStatus: manifest.integrationStatus,
    integration: { workerMappings: manifest.integrationWorkerMappings },
  };
  if (!priorCheckpoint && (record.state === "landed" || manifest.landingStatus === "landed"
    || manifestTask?.lastLandedCommitSha !== undefined)) {
    throw new Error(`${IN_PLACE_REFUSED} this wave previously landed, but no verified checkpoint identifies the landed base: ${inPlacePreflight?.checkpointError ?? "checkpoint missing"}.`);
  }
  const continuationLandingBase = await resolveLandingBase(capture, record, landingHistory);
  if (manifestTask && continuationLandingBase) manifestTask.lastLandedCommitSha = continuationLandingBase;

  const task = await readOperationTask(record.artifactDir);
  synchronizeTaskAndOperationToolCatalog(task, record);
  await persistTaskDefinition(record.artifactDir, task);
  await writeOperationRecord(record);
  const steeringEvidence = createTaskInstructionEvidenceRecorder(task, record.artifactDir);
  const publishLiveControl = (control: ExecutorLiveControl | undefined): void => {
    input.onLiveControl?.(steeringEvidence.wrap(control));
  };
  // In place: exactly the retained, preflight-verified folder — never
  // recreated or reset. The default path may recreate a missing worktree
  // from its verified checkpoint.
  const recoveryWorktree: WorkerWorktree = inPlacePreflight
    ? { worktreeRoot: inPlacePreflight.worktreeRoot, effectiveCwd: inPlacePreflight.effectiveCwd }
    : await ensureRecoveryWorktree(capture, record, input.signal);
  record.generation += 1;
  // Continuation candidates keep their own immutable snapshot namespace per
  // generation; the durable checkpoint's actual ref is carried verbatim as
  // the prior candidate identity instead of priming a mutable ref in the
  // -gN namespace. Legacy checkpoint refs stay read-only and are migrated
  // lazily onto the immutable namespace when normalization adopts them.
  // The explicit root wave identity and generation travel with the
  // continuation capture so candidate lineage is never inferred from
  // wave-id text (an original wave id may itself end in "-gN").
  const rootLineage = waveLineageOf(capture);
  const continuationCapture: WaveCaptureResult = {
    ...capture,
    waveId: `${rootLineage.rootWaveId}-g${record.generation}`,
    rootWaveId: rootLineage.rootWaveId,
    continuationGeneration: record.generation,
  };

  const instructionRecord: OperationInstruction = {
    instructionId: input.instructionId,
    sequence: record.nextInstructionSequence++,
    action: "continue",
    text: input.instructions,
    ...(inPlace ? { inPlace: true as const } : {}),
    status: "queued",
    createdAt: new Date().toISOString(),
  };
  record.instructions.push(instructionRecord);
  await writeOperationRecord(record);

  const prior: WaveWorkerResult = {
    status: "completed",
    taskId: record.taskId,
    title: record.title,
    summary: "Recovered from durable operation state.",
    adapter: record.adapter ?? record.session?.adapter ?? "unknown",
    model: record.model,
    session: record.session,
    // In place without a verified checkpoint there is deliberately no prior
    // candidate: nothing unverified is laundered into candidate identity.
    candidate: priorCheckpoint ? {
      commitSha: priorCheckpoint.commitSha,
      treeSha: priorCheckpoint.treeSha,
      // Carry the durable checkpoint's actual ref so continuation verifies
      // and adopts exactly that identity instead of mixing the original-wave
      // and -gN candidate namespaces.
      candidateRef: priorCheckpoint.ref,
      differsFromBase: priorCheckpoint.differsFromBase,
    } : undefined,
    operationRecord: operationRecordPath(record.artifactDir),
    bundle: createReattachmentBundle(record, waveRoot),
    checkpoint: priorCheckpoint,
    incidents: record.incidents,
    attempts: record.attempts.length,
    lastExecutorTurn: Math.max(0, ...record.attempts.map((attempt) => attempt.turn)),
  };
  const nextTurn = (prior.lastExecutorTurn ?? 0) + 1;
  const instruction = inPlacePreflight
    ? [
      `Continuation instruction ${input.instructionId} (explicit in-place continuation):`,
      input.instructions,
      inPlacePreflight.checkpointIncident
        ? `Last recorded checkpoint failure: ${inPlacePreflight.checkpointIncident.message}`
        : "No verified recovery checkpoint exists for this task.",
      "Continue from the retained worktree exactly as it is; do not restart completed work.",
    ].join("\n\n")
    : [
      `Continuation instruction ${input.instructionId}:`,
      input.instructions,
      "Continue from the preserved workspace and session state; do not restart completed work.",
    ].join("\n\n");
  instructionRecord.status = "delivered";
  instructionRecord.deliveredAt = new Date().toISOString();
  await writeOperationRecord(record);
  const continuationPool = input.executorPool ?? new ExecutorPoolScheduler(resolvedExecutorPool(input.config));
  // One live lease at a time: it starts as the caller's lease and is swapped
  // on failover (the predecessor is released before the successor is taken,
  // so one task never holds two leases). The finally blocks release whatever
  // is live; callers releasing their own reference again is a no-op.
  let currentLease: ExecutorPoolLease | undefined = input.executorAssignment;
  const acquireFailover = async (currentAssignment: ExecutorPoolAssignment) => {
    currentLease?.release();
    const next = await continuationPool.acquireAfterRoute(
      currentAssignment,
      () => resolvedExecutorPool(input.config),
      input.signal,
    );
    if (!next) return undefined;
    currentLease = next;
    return next;
  };
  let continued: WaveWorkerResult;
  try {
    // An explicit continuation runs its first turn before the normal lifecycle
    // resumes. Include it in the same history as the later confirmation so
    // the first reviewer sees the current operation.
    const evidence = createEvidenceState();
    await restoreObservedToolEvidence(evidence, record.artifactDir, recoveryWorktree.worktreeRoot, {
      required: requiresSavedToolEvidence(task),
    });
    continued = await stopOnLiveGit(record.artifactDir, () => resumeWaveWorker({
    evidence,
    taskId: record.taskId,
    task,
    capture: continuationCapture,
    worktree: recoveryWorktree,
    artifactDir: record.artifactDir,
    config: input.config,
    sourceRoot: capture.discovery.captureRoot,
    sourceRootAliases: [capture.discovery.requestedCwd],
    priorResult: prior,
    feedback: instruction,
    turn: nextTurn,
    signal: input.signal,
    executorAssignment: input.executorAssignment,
    acquireFailover,
    admittedPiCommand: input.admittedPiCommand,
    onLiveControl: publishLiveControl,
    onUpdate: (update) => input.onUpdate?.(update),
    ...(inPlace ? { inPlace: true } : {}),
    }));
    await captureObservedToolPathAfterStates(evidence, recoveryWorktree.worktreeRoot, {
      maxFileBytes: input.config.maxFileBytes, maxSnapshotBytes: input.config.maxSnapshotBytes,
    });
    await persistObservedToolEvidence(evidence, record.artifactDir);
    if (continued.status === "completed") {
      await steeringEvidence.record(input.instructions, input.instructionId, "continue");
    }
    await steeringEvidence.flush();
  } catch (error) {
    record = await readOperationRecord(operationRecordPath(record.artifactDir));
    const persistedInstruction = record.instructions.find((item) => item.instructionId === input.instructionId);
    if (persistedInstruction) {
      persistedInstruction.status = "failed";
      persistedInstruction.error = error instanceof Error ? error.message : String(error);
    }
    record.state = "paused_recoverable";
    await writeOperationRecord(record);
    currentLease?.release();
    currentLease = undefined;
    throw error;
  }

  let lifecycle: WaveWorkerLifecycleResult;
  try {
    lifecycle = await runWaveWorkerLifecycle({
      taskId: record.taskId,
      task,
      capture: continuationCapture,
      worktree: recoveryWorktree,
      artifactDir: record.artifactDir,
      config: input.config,
      sourceRoot: capture.discovery.captureRoot,
      sourceRootAliases: [capture.discovery.requestedCwd],
      scopedModels: input.scopedModels,
      admittedPiCommand: input.admittedPiCommand,
      signal: input.signal,
      // Follow the assignment that actually served the resumed turn (which
      // may be a failover successor), not the original caller lease.
      executorAssignment: continued.effectiveAssignment ?? input.executorAssignment,
      acquireFailover,
      onLiveControl: publishLiveControl,
      takeDeferredSteering: input.takeDeferredSteering,
      onUpdate: (update) => input.onUpdate?.(update),
      initialResult: continued,
    });
  } finally {
    currentLease?.release();
    currentLease = undefined;
  }
  record = await readOperationRecord(operationRecordPath(record.artifactDir));
  const persistedInstruction = record.instructions.find((item) => item.instructionId === input.instructionId);
  if (persistedInstruction) {
    persistedInstruction.status = "acknowledged";
    persistedInstruction.acknowledgedAt = new Date().toISOString();
  }

  await input.onWorkerSettled?.(lifecycle);

  if (!isEligible(lifecycle) || !lifecycle.acceptedCommitSha) {
    // #179: a repeated in-place staging failure leaves no new checkpoint, a
    // fresh checkpoint incident, and the retained folder for another explicit
    // attempt; the strict default Continue still requires a verified checkpoint.
    record.state = lifecycle.status === "cancelled" ? "cancelled" : "paused_recoverable";
    await writeOperationRecord(record);
    await publishContinuationManifest(join(waveRoot, "wave-manifest.json"), manifest, lifecycle);
    await releaseContinuationOwner();
    const liveGit = lifecycle.cleanupUnconfirmed ? lifecycle.error ?? lifecycle.summary : undefined;
    return { inspection: await inspectOperation(createReattachmentBundle(record, waveRoot), liveGit), lifecycle };
  }

  input.onUpdate?.({
    phase: "accepted",
    message: `continuation became eligible for independent landing (${lifecycle.status})`,
    artifactDir: record.artifactDir,
  });

  const integration = await retryOperationStage<WaveIntegrationResult>(
    record,
    input.config,
    "integrating",
    "integration_error",
    async () => {
      input.onUpdate?.({
        phase: "integrating",
        message: "preparing the accepted continuation for independent landing",
        artifactDir: record.artifactDir,
      });
      // Landing is tied to the exact immutable review-cycle candidate/tree:
      // re-verify the final review cycle alias still pins the accepted commit.
      await verifyAcceptedReviewCycleIdentity(continuationCapture, record, lifecycle);
      const integratedRef = await pinCommit(
        continuationCapture,
        lifecycle.acceptedCommitSha!,
        { type: "integration" },
        input.signal,
      );
      return {
        status: "integrated",
        integratedRef,
        finalCommitSha: lifecycle.acceptedCommitSha!,
        workerMappings: [{
          taskId: lifecycle.taskId,
          originalCommitSha: lifecycle.acceptedCommitSha!,
          integratedCommitSha: lifecycle.acceptedCommitSha!,
          order: 1,
        }],
        validationStatus: "not_run",
      };
    },
    input.signal,
  );
  if (integration.status !== "integrated" || !integration.finalCommitSha) {
    record.state = "paused_recoverable";
    await writeOperationRecord(record);
    await publishContinuationManifest(join(waveRoot, "wave-manifest.json"), manifest, lifecycle, integration);
    await releaseContinuationOwner();
    return { inspection: await inspectOperation(createReattachmentBundle(record, waveRoot)), lifecycle, integration };
  }
  const landingWarnings: string[] = [];
  const landing = await retryOperationStage<LandingExecutionResult>(
    record,
    input.config,
    "landing",
    "landing_error",
    async () => {
      input.onUpdate?.({
        phase: "landing",
        message: "landing the accepted continuation into the source workspace",
        artifactDir: record.artifactDir,
      });
      const releaseSource = await sourceMutationCoordinator.acquire(capture.discovery.captureRoot, input.signal);
      try {
        const manualBase = input.manualLandingBase?.();
        const baseCommit = manualBase === undefined ? continuationLandingBase
          : await resolveLandingBase(capture, record, landingHistory, manualBase);
        const landingCapture = { ...continuationCapture, baseCommit: baseCommit ?? capture.baseCommit };
        const plan = await planWaveLanding(landingCapture, integration.finalCommitSha, capture.discovery.captureRoot, input.signal);
        if (plan.conflicts.length > 0) await input.onLandingConflict?.({ capture: landingCapture, plan });
        // Awaited here so the source lease is held until the landing is done.
        return await executeWaveLanding(plan, landingCapture, input.signal);
      } finally {
        releaseSource();
      }
    },
    input.signal,
  );
  if (landing.status === "landed" && manifestTask) manifestTask.lastLandedCommitSha = integration.finalCommitSha;
  record.state = landing.status === "landed"
    ? "landed"
    : landing.status === "recovery_required"
      ? "failed_critical"
      : "paused_recoverable";
  if (landing.status === "recovery_required") {
    record.incidents.push(createIncident({
      attempt: record.attempts.length,
      generation: record.generation,
      cause: "landing_error",
      stage: "landing",
      message: landing.diagnostics.failureReason,
      retryable: false,
      terminalCode: "landing_rollback_incomplete",
    }));
  }
  // Attempt each publication independently once the workspace has changed.
  const saveFailure = (name: string, error: unknown) => {
    if (landing.status !== "landed") throw error;
    landingWarnings.push(landingSaveWarning(name, error));
  };
  await writeOperationRecord(record).catch(error => saveFailure("operation record", error));
  await publishContinuationManifest(join(waveRoot, "wave-manifest.json"), manifest, lifecycle, integration, landing)
    .catch(error => saveFailure("wave manifest", error));
  let worktreeWarning: string | undefined;
  if (landing.status === "landed") {
    await removeTaskWorktree(record, capture.repositoryPath).catch((error: unknown) => {
      if (isCleanupUnconfirmed(error)) worktreeWarning = worktreeCleanupWarning(error);
    });
  }
  await releaseContinuationOwner().catch(error => saveFailure("wave owner release", error));
  const inspection = await inspectOperation(createReattachmentBundle(record, waveRoot), worktreeWarning);
  const { cleanupUnconfirmed, error: checkError } = inspection.checkpointVerification;
  // The landing is already decided, so a child left by this last check is only a warning.
  if (cleanupUnconfirmed && !worktreeWarning) landingWarnings.push(`WARNING: The last checkpoint check stopped because a Git command may still be running: ${checkError}`);
  return {
    ...(landingWarnings.length ? { landingWarnings } : {}),
    inspection,
    lifecycle,
    integration,
    landing,
    ...(worktreeWarning ? { worktreeWarning } : {}),
  };
  } catch (error) {
    await releaseContinuationOwner().catch((releaseError: unknown) => {
      // A failed release must not replace the only report of a possibly live child.
      if (!isCleanupUnconfirmed(error)) throw releaseError;
    });
    throw error;
  } finally {
    await releaseContinuationOwner();
  }
}

export async function continueOperation(input: Parameters<typeof runContinuation>[1]): ReturnType<typeof runContinuation> {
  const resolved = await resolveOperation(input.bundle);
  const startedAt = new Date().toISOString();
  try {
    return await runContinuation(resolved, input);
  } catch (error) {
    throw withLiveGit(resolved.record.artifactDir, startedAt, error);
  }
}

/** Recover accepted evidence only when it still describes the verified checkpoint.
 * result.json is evidence, not authority for selecting an arbitrary commit.
 */
export async function readVerifiedAcceptedResult(inspection: OperationInspection): Promise<WaveTaskResult | "outdated" | undefined> {
  const { record, bundle } = inspection;
  const text = await readFile(join(record.artifactDir, "result.json"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const result = JSON.parse(text) as WaveWorkerLifecycleResult & { version: number };
  if (!isEligible(result)) return undefined;
  if (result.version !== 1 || result.taskId !== record.taskId
    || result.bundle?.operationId !== record.operationId || result.bundle?.waveId !== record.waveId
    || result.bundle?.taskId !== record.taskId || result.bundle.version !== 1
    || await fs.realpath(result.bundle.waveRoot) !== bundle.waveRoot
    || !Number.isSafeInteger(result.bundle.expectedRevision) || result.bundle.expectedRevision < 0 || result.bundle.expectedRevision > record.revision
    || inspection.checkpointVerification.status !== "verified"
    || !result.acceptedCommitSha || !record.checkpoint) {
    throw new Error("Accepted result identity does not match the verified operation checkpoint.");
  }
  const capture = await readWaveCaptureRecord(bundle.waveRoot);
  const lineage = waveLineageOf(capture);
  const prefix = "refs/pi-review-gate/waves/";
  const suffix = `/workers/${record.taskId}`;
  const waveId = result.acceptedRef?.slice(prefix.length, -suffix.length) ?? "";
  const generation = waveId === lineage.rootWaveId ? 0
    : waveId.startsWith(`${lineage.rootWaveId}-g`) ? Number(waveId.slice(lineage.rootWaveId.length + 2)) : NaN;
  const expectedWaveId = generation === 0 ? lineage.rootWaveId : `${lineage.rootWaveId}-g${generation}`;
  const expectedRef = `${prefix}${expectedWaveId}${suffix}`;
  if (!Number.isSafeInteger(generation) || generation < 0 || generation > record.generation
    || result.acceptedRef !== expectedRef
    || await gitRead(["rev-parse", "--verify", expectedRef], capture.repositoryPath) !== result.acceptedCommitSha) {
    throw new Error("Accepted result ref does not match the verified checkpoint identity.");
  }
  if (!Array.isArray(result.reviewCycles)
    || (result.status !== "completed_unreviewed" && !result.reviewCycles.length)) {
    throw new Error("Accepted result is missing its final review cycle identity.");
  }
  const finalCycle = result.reviewCycles.at(-1);
  if (finalCycle && (finalCycle.verdict !== "pass" || finalCycle.baseCommit !== capture.baseCommit)) {
    throw new Error("Accepted result final review does not pass against the captured base.");
  }
  await verifyAcceptedReviewCycleIdentity({
    ...capture, waveId, rootWaveId: lineage.rootWaveId, continuationGeneration: generation,
  }, record, result);
  // A new turn pins its checkpoint before review replaces result.json. Even
  // equal trees can reuse a commit. Retries advance record.generation too, so
  // compare the verified refs rather than just the record counter or SHA.
  const checkpointWave = record.checkpoint.ref.split("/")[3]!;
  const checkpointGeneration = checkpointWave === lineage.rootWaveId ? 0
    : Number(checkpointWave.slice(lineage.rootWaveId.length + 2));
  if (generation < checkpointGeneration) {
    if (result.bundle.expectedRevision >= record.revision || result.checkpoint?.commitSha !== result.acceptedCommitSha) {
      throw new Error("Accepted result identity does not match the verified operation checkpoint.");
    }
    await verifyRecoveryCheckpoint(bundle.waveRoot, { ...record, generation, checkpoint: result.checkpoint }, capture);
    return "outdated";
  }
  if (result.acceptedCommitSha !== record.checkpoint.commitSha) {
    throw new Error("Accepted result identity does not match the verified operation checkpoint.");
  }
  return {
    taskId: record.taskId, title: record.title, status: result.status, summary: result.summary,
    acceptedRef: result.acceptedRef, acceptedCommitSha: result.acceptedCommitSha,
    unreviewed: result.unreviewed, reviewReport: result.reviewReport,
    reviewCycles: result.reviewCycles.map(({ cycle, baseCommit, candidateCommit, candidateTreeSha, candidateRef, verdict }) =>
      ({ cycle, baseCommit, candidateCommit, candidateTreeSha, candidateRef, verdict })),
    bundle, checkpoint: record.checkpoint, operationRecord: operationRecordPath(record.artifactDir),
    artifactDir: record.artifactDir, worktree: record.worktreeRoot,
    incidents: record.incidents, attempts: record.attempts.length,
  };
}

async function verifyAcceptedReviewCycleIdentity(
  capture: Awaited<ReturnType<typeof readWaveCaptureRecord>>,
  record: OperationRecord,
  lifecycle: WaveWorkerLifecycleResult,
): Promise<void> {
  const finalCycle = lifecycle.reviewCycles[lifecycle.reviewCycles.length - 1];
  if (!finalCycle || !lifecycle.acceptedCommitSha) return;
  if (finalCycle.candidateCommit !== lifecycle.acceptedCommitSha) {
    throw new Error(
      `Accepted continuation commit ${lifecycle.acceptedCommitSha} does not match the final review cycle candidate ` +
        `${finalCycle.candidateCommit}; refusing to integrate an unverified identity.`,
    );
  }
  const expectedAliasRef = reviewCycleAliasRefName(capture.waveId, record.taskId, finalCycle.cycle);
  if (finalCycle.candidateRef !== expectedAliasRef) {
    throw new Error(
      `Final review cycle alias ${finalCycle.candidateRef} does not match the expected immutable alias ` +
        `${expectedAliasRef}; refusing to integrate an unverified identity.`,
    );
  }
  await verifyReviewCycleIdentity(
    capture,
    record.taskId,
    finalCycle.candidateRef,
    { commitSha: finalCycle.candidateCommit, treeSha: finalCycle.candidateTreeSha },
  );
}

async function ensureRecoveryWorktree(
  capture: Awaited<ReturnType<typeof readWaveCaptureRecord>>,
  record: OperationRecord,
  signal?: AbortSignal,
): Promise<WorkerWorktree> {
  // Only a missing folder may be recreated: a failed creation removes what is there.
  const existing = await fs.lstat(record.worktreeRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const incomplete = record.incompleteWorktree !== undefined;
  // A retained worktree may hold uncommitted executor work, so it is used as it
  // is, unless recreating or removing it never finished (#1332, #1349).
  if (!incomplete && existing?.isDirectory() && !existing.isSymbolicLink()) {
    return { worktreeRoot: record.worktreeRoot, effectiveCwd: record.effectiveCwd };
  }
  if (!record.checkpoint?.verified) throw new Error("Cannot recreate worker without a verified recovery checkpoint.");
  record.incompleteWorktree = { startedAt: new Date().toISOString() };
  await writeOperationRecord(record);
  const gitMarker = worktreeGitMarkerPath(record);
  await fs.writeFile(gitMarker, `Git may still be using ${record.worktreeRoot}. Delete this file only when no Git process uses that folder.\n`);
  let worktree: WorkerWorktree;
  try {
    if (incomplete) await discardIncompleteWorktree(capture, record.taskId);
    worktree = await createWorkerWorktree(capture, record.taskId, signal);
    await settleWritingChild(promisify(execFile)("git", ["reset", "--hard", record.checkpoint.commitSha], {
      cwd: worktree.worktreeRoot,
      env: { ...process.env, ...GIT_ENV },
      timeout: 30_000,
      signal,
    }));
  } catch (error) {
    // If the marker stays, the folder stays refused, which is safe; the original
    // error is what matters here.
    if (!isCleanupUnconfirmed(error)) await fs.rm(gitMarker, { force: true }).catch(() => undefined);
    throw error;
  }
  await fs.rm(gitMarker, { force: true });
  await fs.rm(worktreeRemovalPath(record), { force: true });
  delete record.incompleteWorktree;
  record.worktreeRoot = worktree.worktreeRoot;
  record.effectiveCwd = worktree.effectiveCwd;
  await writeOperationRecord(record);
  return worktree;
}

/**
 * Verify the operation's durable recovery checkpoint before any worktree
 * restoration or executor invocation.
 *
 * Beyond object/tree/parent/path checks, the checkpoint must prove its
 * wave and task identity: its ref must be an allowed immutable snapshot (or
 * legacy candidates/recovery compatibility) form for exactly this task and
 * this wave's continuation chain, and its commit must carry Wave-Id and
 * Task-Id trailers that match that same chain and task. A checkpoint from
 * another task or wave sharing the base is rejected fail-closed.
 */
export async function verifyRecoveryCheckpoint(
  waveRoot: string,
  record: OperationRecord,
  knownCapture?: Awaited<ReturnType<typeof readWaveCaptureRecord>>,
): Promise<void> {
  const checkpoint = record.checkpoint;
  if (!checkpoint?.verified) throw new Error("Recovery checkpoint is missing or is not marked verified.");
  const capture = knownCapture ?? await readWaveCaptureRecord(waveRoot);
  // The checkpoint may have been created by any generation of this wave's
  // continuation chain up to the record's current generation: original-wave
  // checkpoints pin the root namespace, and continuation k pins <root>-g<k>
  // (abandoned-writer reconciliation re-pins to the current generation
  // namespace, <root>-g<k> for k > 0).
  const captureLineage = waveLineageOf(capture);
  if (!Number.isInteger(record.generation) || record.generation < 0) {
    throw new Error(
      `Operation record generation is not a non-negative integer: ${String(record.generation)}.`,
    );
  }
  const checkpointLineage: WaveLineage = {
    rootWaveId: captureLineage.rootWaveId,
    generation: Math.max(captureLineage.generation, record.generation),
  };
  // The checkpoint ref must be an allowed durable form for this exact task
  // and continuation lineage before any Git state is consulted.
  verifyCheckpointRefPath(checkpoint.ref, record.taskId, checkpointLineage, checkpoint.treeSha);
  const objectType = await gitRead(["cat-file", "-t", checkpoint.commitSha], capture.repositoryPath);
  if (objectType !== "commit") throw new Error(`Recovery object ${checkpoint.commitSha} is not a commit.`);
  const treeSha = await gitRead(["rev-parse", `${checkpoint.commitSha}^{tree}`], capture.repositoryPath);
  if (treeSha !== checkpoint.treeSha) {
    throw new Error(`Recovery checkpoint tree mismatch: recorded ${checkpoint.treeSha}, actual ${treeSha}.`);
  }
  const pinnedCommit = await gitRead(["rev-parse", "--verify", checkpoint.ref], capture.repositoryPath);
  if (pinnedCommit !== checkpoint.commitSha) {
    throw new Error(`Recovery checkpoint ref mismatch: ${checkpoint.ref} points to ${pinnedCommit}, expected ${checkpoint.commitSha}.`);
  }
  const parents = (await gitRead(["show", "-s", "--format=%P", checkpoint.commitSha], capture.repositoryPath)).split(/\s+/).filter(Boolean);
  if (parents.length !== 1 || parents[0] !== capture.baseCommit) {
    throw new Error(`Recovery checkpoint parent mismatch: expected sole parent ${capture.baseCommit}.`);
  }
  // The checkpoint commit must prove the same tree/base/wave/task identity
  // as candidate snapshots: its Wave-Id trailer belongs to this wave's
  // continuation chain and its Task-Id trailer is exactly this task.
  await verifyCandidateCommitIdentity(capture.repositoryPath, {
    commitSha: checkpoint.commitSha,
    treeSha: checkpoint.treeSha,
    baseCommit: capture.baseCommit,
    lineage: checkpointLineage,
    taskId: record.taskId,
  });
  const changedPaths = (await gitReadRaw(["diff", "--name-only", "-z", capture.baseCommit, checkpoint.commitSha], capture.repositoryPath))
    .split("\0")
    .filter(Boolean)
    .sort();
  const recordedPaths = [...checkpoint.changedPaths].sort();
  if (JSON.stringify(changedPaths) !== JSON.stringify(recordedPaths)) {
    throw new Error("Recovery checkpoint changed-path inventory does not match the pinned commit.");
  }
  if (checkpoint.differsFromBase !== (changedPaths.length > 0)) {
    throw new Error("Recovery checkpoint differs-from-base flag does not match its content.");
  }
}

/** #179: the only terminal code an explicit in-place continuation may bypass,
 * and only for checkpoint staging or verification failures (candidate
 * normalization, checkpoint verification, cancellation/retry/
 * adapter-initialization checkpoint creation). Landing rollback uses its own
 * `landing_rollback_incomplete` code, which is never bypassed. #310: the code
 * is also reused by `recordUnverifiedChildShutdown` at stage
 * `executor_shutdown`, which is not a checkpoint failure, so eligibility is
 * decided by {@link isInPlaceBypassableCheckpointIncident}, never by the code
 * alone. */
const IN_PLACE_BYPASSABLE_TERMINAL_CODE = "recovery_state_corrupt_or_unverifiable";

/** #310: stage of the unverified executor shutdown incident. It shares the
 * bypassable terminal code but never makes a critical operation eligible for
 * in-place continuation, even once the recorded writer is proven dead. */
const EXECUTOR_SHUTDOWN_STAGE = "executor_shutdown";

/** Whether an incident is a checkpoint staging/verification failure that an
 * explicit in-place continuation may bypass. */
function isInPlaceBypassableCheckpointIncident(incident: ExecutionIncident): boolean {
  return incident.terminalCode === IN_PLACE_BYPASSABLE_TERMINAL_CODE && incident.stage !== EXECUTOR_SHUTDOWN_STAGE;
}

const IN_PLACE_REFUSED = "In-place continuation refused:";

/** Result of the read-only #179 in-place continuation preflight. */
export interface InPlaceContinuationPreflight {
  worktreeRoot: string;
  effectiveCwd: string;
  /** Current detached HEAD of the retained worktree (base or a verified candidate of this task). */
  headCommit: string;
  /** Whether the record's durable checkpoint (if any) still verifies. Always
   * false in a returned preflight: a verified checkpoint refuses in-place
   * continuation outright (fail-closed against silently omitting checkpointed
   * work); the field remains for the diagnostic distinction between "no
   * checkpoint" and "checkpoint present but unverifiable". */
  checkpointVerified: boolean;
  checkpointError?: string;
  /** Latest unresolved checkpoint staging/verification incident, if any. */
  checkpointIncident?: ExecutionIncident;
}

/** Latest unresolved incident that carries a terminal safety code. */
function latestUnresolvedTerminalIncident(record: OperationRecord): ExecutionIncident | undefined {
  for (let index = record.incidents.length - 1; index >= 0; index -= 1) {
    const incident = record.incidents[index]!;
    if (incident.terminalCode && !incident.resolvedAt) return incident;
  }
  return undefined;
}

function latestUnresolvedCheckpointIncident(record: OperationRecord): ExecutionIncident | undefined {
  for (let index = record.incidents.length - 1; index >= 0; index -= 1) {
    const incident = record.incidents[index]!;
    if (isInPlaceBypassableCheckpointIncident(incident) && !incident.resolvedAt) return incident;
  }
  return undefined;
}

/**
 * #179: verify, strictly read-only, that an explicit in-place continuation may
 * reuse exactly the operation's retained managed worktree without a verified
 * checkpoint. Nothing is created, copied, reset, checked out, cleaned, or
 * staged: every Git probe is a read with optional locks disabled.
 *
 * Refuses (fail closed, with actionable diagnostics) when:
 * - any landing recovery is outstanding or unverified, or a landing rollback
 *   incident is unresolved (landing recovery is never bypassed);
 * - the writer is live/uncertain, or an active state has no durable owner;
 * - the operation is landed/reviewing, or failed_critical for any reason other
 *   than a checkpoint staging/verification failure with its durable incident;
 * - an unverified executor shutdown (#310 `executor_shutdown`) is unresolved;
 * - the retained folder is missing, not a real directory, not the task's
 *   managed worktree path, not a Git top-level of the private wave repository,
 *   on an attached HEAD, or at a HEAD that is neither the captured base nor a
 *   verified candidate of this task's continuation lineage.
 */
export async function verifyInPlaceContinuation(input: {
  waveRoot: string;
  record: OperationRecord;
  capture: Awaited<ReturnType<typeof readWaveCaptureRecord>>;
  manifest: { landingStatus?: string };
}): Promise<InPlaceContinuationPreflight> {
  const { waveRoot, record, capture, manifest } = input;
  // ── Landing / source-mutation gates ──
  if (manifest.landingStatus === "recovery_required") {
    throw new Error(`${IN_PLACE_REFUSED} the wave's landing rollback was incomplete (landingStatus recovery_required). Resolve the authenticated landing recovery manifest before any continuation; in-place continuation never bypasses landing-rollback recovery.`);
  }
  const landingRecoveryManifests = await inspectLandingRecoveryManifests(waveRoot);
  const outstandingRecovery = landingRecoveryManifests.find((recovery) =>
    recovery.state === "in_progress" || recovery.state === "recovery_required" || !recovery.verified);
  if (outstandingRecovery) {
    throw new Error(`${IN_PLACE_REFUSED} landing recovery manifest ${outstandingRecovery.manifestPath} is ${outstandingRecovery.verified ? outstandingRecovery.state : "unverified"}. Resolve landing recovery first; in-place continuation never bypasses landing-rollback recovery.`);
  }
  if (record.incidents.some((incident) => incident.terminalCode === "landing_rollback_incomplete" && !incident.resolvedAt)) {
    throw new Error(`${IN_PLACE_REFUSED} the operation has an unresolved landing_rollback_incomplete incident. Resolve landing recovery first; in-place continuation never bypasses landing-rollback recovery.`);
  }
  // ── Writer quiescence ──
  const ownership = operationOwnershipStatus(record);
  if (ownership.processAlive) {
    throw new Error(`${IN_PLACE_REFUSED} the operation still has a live or uncertain writer. ${ownership.message} Wait for the writer to stop (or interrupt it) and inspect again.`);
  }
  if ((record.state === "running" || record.state === "compacting" || record.state === "retrying") && !record.owner) {
    throw new Error(`${IN_PLACE_REFUSED} operation state ${record.state} predates durable writer ownership, so an unrecorded writer may still own the worktree.`);
  }
  // ── Operation state gate ──
  if (record.state === "landed") {
    throw new Error(`${IN_PLACE_REFUSED} operation ${record.operationId} already landed; its verified checkpoint supports an ordinary SubtasksContinue without inPlace.`);
  }
  if (record.state === "reviewing") {
    throw new Error(`${IN_PLACE_REFUSED} operation ${record.operationId} is in state reviewing; in-place continuation only applies to a stopped executor.`);
  }
  // #310: an unresolved unverified executor shutdown is never bypassable, in
  // any state and regardless of incident order (an older or newer genuine
  // checkpoint incident does not explain it away), even after the recorded
  // writer is proven dead or released.
  const unverifiedShutdown = record.incidents.find((incident) => incident.stage === EXECUTOR_SHUTDOWN_STAGE && !incident.resolvedAt);
  if (unverifiedShutdown) {
    throw new Error(`${IN_PLACE_REFUSED} the operation has an unresolved ${EXECUTOR_SHUTDOWN_STAGE} incident (${unverifiedShutdown.terminalCode ?? "no terminal code"}): shutdown of its executor was never verified, which is not a checkpoint staging or verification failure. Only a checkpoint staging or verification failure may be continued in place; inspect the operation diagnostics.`);
  }
  const checkpointIncident = latestUnresolvedCheckpointIncident(record);
  if (record.state === "failed_critical") {
    const terminal = latestUnresolvedTerminalIncident(record);
    if (!terminal || !isInPlaceBypassableCheckpointIncident(terminal)) {
      throw new Error(`${IN_PLACE_REFUSED} operation state failed_critical is not explained by a durable checkpoint staging/verification incident${terminal ? ` (latest terminal incident: ${terminal.stage}/${terminal.terminalCode})` : ""}. Only a checkpoint staging or verification failure may be continued in place; inspect the operation diagnostics.`);
    }
  }
  // ── Exact retained managed worktree ──
  const worktreeRoot = record.worktreeRoot;
  if (record.incompleteWorktree) {
    throw new Error(`${IN_PLACE_REFUSED} recreating or removing the worktree ${worktreeRoot} never finished, so it may lack checkpointed work.`);
  }
  const entry = await fs.lstat(worktreeRoot).catch(() => undefined);
  if (!entry) {
    throw new Error(`${IN_PLACE_REFUSED} the retained worktree ${worktreeRoot} no longer exists. In-place continuation never recreates, copies, resets, checks out, or cleans a worktree. Restore the folder at that exact path, retire this task and start a replacement with SubtasksAdd, or use SubtasksForceMerge only if a surviving verified checkpoint or snapshot ref still exists.`);
  }
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new Error(`${IN_PLACE_REFUSED} the retained worktree path ${worktreeRoot} is not a real directory (symlink or other file type).`);
  }
  const expectedRoot = join(waveRoot, "workers", record.taskId);
  const [realWorktree, realExpected, realWaveRoot, realRepository] = await Promise.all([
    fs.realpath(worktreeRoot),
    fs.realpath(expectedRoot).catch(() => undefined),
    fs.realpath(waveRoot),
    fs.realpath(capture.repositoryPath),
  ]);
  if (realExpected !== realWorktree || relative(realWaveRoot, realWorktree).startsWith("..")) {
    throw new Error(`${IN_PLACE_REFUSED} the recorded worktree ${worktreeRoot} is not this task's managed worktree ${expectedRoot}.`);
  }
  const realCwd = await fs.realpath(record.effectiveCwd).catch(() => undefined);
  const cwdRelative = realCwd === undefined ? undefined : relative(realWorktree, realCwd);
  if (cwdRelative === undefined || isAbsolute(cwdRelative) || cwdRelative === ".." || cwdRelative.startsWith(`..${sep}`)) {
    throw new Error(`${IN_PLACE_REFUSED} the recorded effective directory ${record.effectiveCwd} is missing or outside the retained worktree.`);
  }
  const topLevel = await gitRead(["rev-parse", "--show-toplevel"], worktreeRoot).catch(unlessUnconfirmed(""));
  if (!topLevel || await fs.realpath(resolve(worktreeRoot, topLevel)).catch(() => "") !== realWorktree) {
    throw new Error(`${IN_PLACE_REFUSED} ${worktreeRoot} is not a Git worktree top-level.`);
  }
  const commonDir = await gitRead(["rev-parse", "--git-common-dir"], worktreeRoot).catch(unlessUnconfirmed(""));
  if (!commonDir || await fs.realpath(resolve(worktreeRoot, commonDir)).catch(() => "") !== realRepository) {
    throw new Error(`${IN_PLACE_REFUSED} ${worktreeRoot} does not belong to the wave's private repository ${capture.repositoryPath}.`);
  }
  const attached = await gitRead(["symbolic-ref", "-q", "HEAD"], worktreeRoot).catch(unlessUnconfirmed(""));
  if (attached !== "") {
    throw new Error(`${IN_PLACE_REFUSED} the retained worktree HEAD is attached to ${attached}; managed worktrees must stay on a detached HEAD. The harness never checks out or detaches a HEAD for you.`);
  }
  const headCommit = await gitRead(["rev-parse", "--verify", "HEAD^{commit}"], worktreeRoot).catch(unlessUnconfirmed(""));
  if (!headCommit) throw new Error(`${IN_PLACE_REFUSED} the retained worktree HEAD cannot be resolved.`);
  if (headCommit !== capture.baseCommit) {
    const captureLineage = waveLineageOf(capture);
    try {
      await verifyCandidateCommitIdentity(capture.repositoryPath, {
        commitSha: headCommit,
        baseCommit: capture.baseCommit,
        lineage: { rootWaveId: captureLineage.rootWaveId, generation: Math.max(captureLineage.generation, record.generation) },
        taskId: record.taskId,
      });
    } catch (error) {
      if (isCleanupUnconfirmed(error)) throw error;
      throw new Error(`${IN_PLACE_REFUSED} the retained worktree HEAD ${headCommit} is neither the captured base ${capture.baseCommit} nor a verified candidate of this task: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // ── Optional prior checkpoint (never required in place) ──
  let checkpointVerified = false;
  let checkpointError: string | undefined;
  if (record.checkpoint) {
    try {
      await verifyRecoveryCheckpoint(waveRoot, record, capture);
      checkpointVerified = true;
    } catch (error) {
      if (isCleanupUnconfirmed(error)) throw error;
      checkpointError = error instanceof Error ? error.message : String(error);
    }
  }
  // #179 audit finding: the opt-in exists only for waves without a verified
  // checkpoint. When the durable checkpoint still verifies, a retained folder
  // that is behind or divergent from it would let the normalized candidate
  // silently omit checkpointed work. Refuse read-only: direct inspection of
  // the retained changes and the ordinary strict Continue instead; never
  // auto-reset, copy, or reconcile the retained folder here.
  if (checkpointVerified) {
    throw new Error(
      `${IN_PLACE_REFUSED} this operation already has a verified recovery checkpoint (${record.checkpoint!.commitSha.slice(0, 12)}), so in-place continuation is refused: a retained folder behind or divergent from that checkpoint could silently omit checkpointed work. Inspect the retained changes in ${worktreeRoot} against the verified checkpoint first, then use ordinary SubtasksContinue without inPlace (strict, checkpoint-gated). In-place continuation never resets, copies, or reconciles the retained folder.`,
    );
  }
  return {
    worktreeRoot,
    effectiveCwd: record.effectiveCwd,
    headCommit,
    checkpointVerified,
    checkpointError,
    checkpointIncident,
  };
}

function requiresSavedToolEvidence(task: WaveWorkerTask): boolean {
  return task.reviewEvidencePolicy?.toolOnly === true || task.reviewEvidencePolicy?.snapshotFailureFallback === true;
}

/** Check with the runner's parser, without changing the operation or its evidence. */
export async function verifyContinuationEvidence(record: OperationRecord, task: WaveWorkerTask): Promise<void> {
  try {
    await restoreObservedToolEvidence(createEvidenceState(), record.artifactDir, record.worktreeRoot, {
      required: requiresSavedToolEvidence(task),
    });
  } catch (error) {
    throw new Error(`Cannot continue. Use SubtasksInspect, then SubtasksForceMerge to salvage the work unreviewed. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * #1337: the recovery an interrupted task would accept and complete as it
 * stands, once any `live_writer` has stopped. `accepted` lands a reviewed checkpoint, `checkpoint` and `in_place`
 * continue the worker, `salvage` can only force-merge its work, `retained` can
 * only be copied by hand, and `replace` has nothing to continue or land.
 */
export type RestoreRecoveryRoute =
  | "live_writer" | "accepted" | "accepted_after_landing" | "checkpoint" | "in_place" | "salvage" | "retained" | "replace" | "landing_recovery" | "landing_blocked";

/**
 * Read-only: apply the recovery commands' own checks, so a restore notice names
 * a step that works. Undefined when none is known to. A Git child that may
 * still be live is thrown.
 */
export async function restoreRecoveryRoute(bundle: ReattachmentBundle): Promise<RestoreRecoveryRoute | undefined> {
  try {
    const inspection = await inspectOperationForGit(bundle);
    const { record } = inspection;
    if (inspection.live) return "live_writer";
    const verified = inspection.checkpointVerification.status === "verified";
    const newerThanLanded = (inspection.manifest.landingStatus === "landed" || inspection.manifest.task?.lastLandedCommitSha !== undefined)
      && record.state !== "landed";
    const continuable = inspection.safeActions.includes("continue");
    const evidenceSaved = await readOperationTask(record.artifactDir)
      .then(task => verifyContinuationEvidence(record, task)).then(() => true, () => false);
    const recovering = inspection.manifest.sourceWorkspace.disposition === "recovery_required";
    if (recovering && (!verified || !continuable || !evidenceSaved)) return "landing_blocked";
    if (verified) {
      let accepted: Awaited<ReturnType<typeof readVerifiedAcceptedResult>>;
      try {
        accepted = await readVerifiedAcceptedResult(inspection);
      } catch (error) {
        if (isCleanupUnconfirmed(error)) throw error;
        // Both commands refuse inconsistent result identity.
        return "retained";
      }
      if (recovering) return "landing_recovery";
      if (accepted && accepted !== "outdated" && !["running", "compacting", "retrying", "landed"].includes(record.state)) {
        if (!newerThanLanded) return "accepted";
        // A numbered result may itself have landed before a later follow-up.
        if (accepted.acceptedCommitSha !== inspection.manifest.task?.lastLandedCommitSha
          && !accepted.acceptedRef?.startsWith(`refs/pi-review-gate/waves/${record.waveId}/`)) return "accepted_after_landing";
        return continuable && evidenceSaved ? "checkpoint" : "salvage";
      }
      return continuable && evidenceSaved ? "checkpoint" : "salvage";
    }
    if (newerThanLanded || !evidenceSaved) return "salvage";
    const capture = await readWaveCaptureRecord(inspection.bundle.waveRoot);
    return await verifyInPlaceContinuation({ waveRoot: inspection.bundle.waveRoot, record, capture, manifest: inspection.manifest })
      .then(() => "in_place" as const, unlessUnconfirmed("salvage" as const));
  } catch (error) {
    return unlessUnconfirmed(undefined)(error);
  }
}

async function gitRead(args: string[], cwd: string): Promise<string> {
  return (await gitReadRaw(args, cwd)).trim();
}

async function gitReadRaw(args: string[], cwd: string): Promise<string> {
  const { stdout } = await settleReadOnlyChild(promisify(execFile)("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    timeout: 30_000,
  }));
  return stdout;
}

/**
 * Reconcile an operation whose prior writer ended without releasing it.
 * Exported for targeted recovery-identity tests.
 */
export async function reconcileAbandonedOperation(record: OperationRecord, waveRoot: string): Promise<OperationRecord> {
  const capture = await readWaveCaptureRecord(waveRoot);
  // Never allow reconciliation to launder an invalid durable checkpoint into
  // a newly normalized candidate. A retained worktree may contain changes
  // after the checkpoint, but any checkpoint it claims must first prove its
  // recorded ref/tree/base/wave/task identity. Legacy interrupted operations
  // without a checkpoint still reconcile from the worktree alone.
  if (record.checkpoint) {
    await verifyRecoveryCheckpoint(waveRoot, record, capture);
  }
  const worktree = await fs.lstat(record.worktreeRoot).catch(() => undefined);
  if (!worktree?.isDirectory() || worktree.isSymbolicLink() || record.incompleteWorktree) {
    if (!record.checkpoint?.verified) {
      throw new Error("The abandoned executor worktree is missing and no verified checkpoint can recover it.");
    }
    record.incidents.push(createIncident({
      attempt: Math.max(1, record.attempts.length),
      generation: record.generation,
      cause: "interruption",
      stage: "application_restart",
      message: "The prior writer ended without releasing the operation; its worktree is missing or unfinished, so recovery will recreate it from the last verified checkpoint.",
      retryable: true,
    }));
    releaseOperationOwner(record);
    record.state = "paused_recoverable";
    await writeOperationRecord(record);
    return record;
  }
  // Reconcile against the full continuation chain the durable checkpoint can
  // belong to, not just the root namespace: an abandoned continuation's
  // checkpoint is pinned under <root>-g<k> and its commit proves that
  // generation's wave identity. Verifying adoption with only the original
  // capture would reject an unchanged gen-k worktree as a foreign candidate.
  const rootLineage = waveLineageOf(capture);
  if (!Number.isInteger(record.generation) || record.generation < 0) {
    throw new Error(
      `Operation record generation is not a non-negative integer: ${String(record.generation)}.`,
    );
  }
  const reconcileGeneration = Math.max(rootLineage.generation, record.generation);
  const reconcileCapture: WaveCaptureResult = {
    ...capture,
    waveId: reconcileGeneration === 0 ? rootLineage.rootWaveId : `${rootLineage.rootWaveId}-g${reconcileGeneration}`,
    rootWaveId: rootLineage.rootWaveId,
    continuationGeneration: reconcileGeneration,
  };
  const candidate = await normalizeCandidate(
    reconcileCapture,
    record.worktreeRoot,
    record.taskId,
    record.title,
    record.checkpoint ? {
      commitSha: record.checkpoint.commitSha,
      treeSha: record.checkpoint.treeSha,
      ref: record.checkpoint.ref,
    } : undefined,
  );
  const changed = await settleReadOnlyChild(promisify(execFile)("git", [
    "diff", "--name-only", "-z", capture.baseCommit, candidate.commitSha,
  ], {
    cwd: capture.repositoryPath,
    env: { ...process.env, ...GIT_ENV },
    timeout: 30_000,
  }));
  record.checkpoint = {
    checkpointId: `${record.operationId}:restart:${record.revision + 1}`,
    commitSha: candidate.commitSha,
    treeSha: candidate.treeSha,
    // New checkpoints pin the immutable, content-addressed candidate snapshot
    // ref. Mutable legacy recovery refs are never written again.
    ref: candidate.candidateRef,
    differsFromBase: candidate.differsFromBase,
    createdAt: new Date().toISOString(),
    verified: true,
    changedPaths: changed.stdout.split("\0").filter(Boolean),
  };
  record.incidents.push(createIncident({
    attempt: Math.max(1, record.attempts.length),
    generation: record.generation,
    cause: "interruption",
    stage: "application_restart",
    message: "The prior application/executor writer ended without releasing the operation; its retained worktree was reconciled into a verified checkpoint.",
    retryable: true,
  }));
  releaseOperationOwner(record);
  record.state = "paused_recoverable";
  await writeOperationRecord(record);
  return record;
}

async function retryOperationStage<T extends WaveIntegrationResult | LandingExecutionResult>(
  record: OperationRecord,
  config: ReviewGateConfig,
  stage: string,
  cause: "integration_error" | "landing_error",
  invoke: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const policy = config.execution?.retryPolicy ?? { maxRetries: 2, baseDelayMs: 1_000, maxDelayMs: 15_000, jitter: true, maxSameIncidentRepeats: 2 };
  let retries = 0;
  let lastMessage: string | undefined;
  let repeats = 0;
  const cancellationError = (): Error => signal?.reason instanceof Error
    ? signal.reason
    : new Error("Operation retry cancelled.");
  const settleCancelled = async (error: unknown): Promise<never> => {
    // Cancellation stops the retry loop; retain the accepted checkpoint for a
    // later explicit continuation instead of leaving a retrying record.
    if (record.state === "retrying") {
      record.state = "paused_recoverable";
      await writeOperationRecord(record);
    }
    throw error;
  };
  for (;;) {
    if (signal?.aborted) await settleCancelled(cancellationError());
    try {
      const value = await invoke();
      for (const incident of record.incidents) {
        // A later success does not prove that an earlier Git child exited.
        if (incident.cause === cause && !incident.resolvedAt && !incident.cleanupUnconfirmed) {
          incident.resolvedAt = new Date().toISOString();
          incident.resolution = `${stage}_recovered`;
        }
      }
      // A confirmed landing is irreversible. Publish its resolved incidents
      // together with the terminal state outside the retry loop, not as a
      // separate write that could trigger a second landing.
      if (value.status !== "landed") await writeOperationRecord(record);
      return value;
    } catch (error) {
      // A Git child that may still be live is recorded even while stopping.
      if (signal?.aborted && !isCleanupUnconfirmed(error)) await settleCancelled(error);
      const message = error instanceof Error ? error.message : String(error);
      repeats = lastMessage === message ? repeats + 1 : 1;
      lastMessage = message;
      const retryable = !isCleanupUnconfirmed(error)
        && retries < policy.maxRetries && repeats <= policy.maxSameIncidentRepeats;
      record.incidents.push(markUnconfirmedCleanup(createIncident({
        attempt: record.attempts.length + retries + 1,
        generation: record.generation,
        cause,
        stage,
        message,
        retryable,
      }), error));
      record.state = retryable ? "retrying" : "paused_recoverable";
      try {
        await writeOperationRecord(record);
      } catch (writeError) {
        // A failed save must not replace the only report of a possibly live child.
        if (!isCleanupUnconfirmed(error)) throw writeError;
      }
      if (!retryable) throw error;
      retries += 1;
      const delay = computeRetryDelay(policy.baseDelayMs, policy.maxDelayMs, policy.jitter, retries);
      if (delay > 0) {
        try {
          await waitForRetry(delay, signal);
        } catch (delayError) {
          if (signal?.aborted) await settleCancelled(cancellationError());
          throw delayError;
        }
      }
    }
  }
}

async function publishContinuationManifest(
  path: string,
  manifest: WaveManifest,
  lifecycle: WaveWorkerLifecycleResult,
  integration?: WaveIntegrationResult,
  landing?: LandingExecutionResult,
): Promise<void> {
  const task = manifest.tasks.find((item) => item.taskId === lifecycle.taskId);
  if (task) {
    Object.assign(task, {
      status: lifecycle.status,
      summary: lifecycle.summary,
      error: lifecycle.error,
      acceptedRef: lifecycle.acceptedRef,
      acceptedCommitSha: lifecycle.acceptedCommitSha,
      reviewReport: lifecycle.reviewReport,
      operationRecord: lifecycle.operationRecord,
      bundle: lifecycle.bundle,
      incidents: lifecycle.incidents,
      checkpoint: lifecycle.checkpoint,
      attempts: lifecycle.attempts,
    });
  }
  manifest.phase = "completed";
  if (integration) {
    delete manifest.landingStatus;
    delete manifest.landingAppliedPaths;
    delete manifest.landingAlreadyAppliedPaths;
    delete manifest.landingConflicts;
    delete manifest.landingConflictMaterialized;
    delete manifest.landingFailedAtPath;
    delete manifest.landingFailureReason;
    delete manifest.landingManifestPath;
    delete manifest.landingRollbackError;
    manifest.integrationStatus = integration.status;
    delete manifest.integrationConflictingTaskId;
    delete manifest.integrationConflictingCommitSha;
    delete manifest.integrationConflictingPaths;
    delete manifest.integrationGitDiagnostics;
    delete manifest.integrationError;
    delete manifest.integrationSuccessfullyIntegrated;
    delete manifest.integrationWorkerMappings;
    delete manifest.integrationValidationStatus;
    delete manifest.integrationRef;
    delete manifest.integrationFinalCommitSha;
    manifest.integrationWorktree = integration.worktree;
    if (integration.status === "conflicted") {
      manifest.integrationConflictingTaskId = integration.conflictingTaskId;
      manifest.integrationConflictingCommitSha = integration.conflictingCommitSha;
      manifest.integrationConflictingPaths = integration.conflictingPaths;
      manifest.integrationGitDiagnostics = integration.gitDiagnostics;
      manifest.integrationWorktree = integration.worktree;
    } else if (integration.status === "integrated") {
      manifest.integrationValidationStatus = integration.validationStatus;
      manifest.integrationRef = integration.integratedRef;
      manifest.integrationFinalCommitSha = integration.finalCommitSha;
      manifest.integrationWorkerMappings = integration.workerMappings;
    } else {
      manifest.integrationValidationStatus = integration.validationStatus;
      manifest.integrationRef = integration.integratedRef;
      manifest.integrationFinalCommitSha = integration.baseCommitSha;
      manifest.integrationWorkerMappings = integration.workerMappings;
    }
  }
  if (landing) {
    manifest.landingStatus = landing.status;
    delete manifest.landingAppliedPaths;
    delete manifest.landingAlreadyAppliedPaths;
    delete manifest.landingConflicts;
    delete manifest.landingConflictMaterialized;
    delete manifest.landingFailedAtPath;
    delete manifest.landingFailureReason;
    delete manifest.landingManifestPath;
    delete manifest.landingRollbackError;
    if (landing.status === "landed") {
      manifest.landingAppliedPaths = landing.appliedPaths;
      manifest.landingAlreadyAppliedPaths = landing.alreadyAppliedPaths;
    } else if (landing.status === "conflicted") {
      manifest.landingConflicts = landing.conflicts;
    } else if (landing.status === "recovery_required") {
      manifest.landingFailedAtPath = landing.diagnostics.failedAtPath;
      manifest.landingFailureReason = landing.diagnostics.failureReason;
      manifest.landingManifestPath = landing.diagnostics.manifestPath;
      manifest.landingRollbackError = landing.diagnostics.rollbackError;
    } else if (landing.status === "rolled_back") {
      manifest.landingFailedAtPath = landing.failedAtPath;
      manifest.landingFailureReason = landing.failureReason;
    }
  }
  manifest.revision += 1;
  manifest.updatedAt = new Date().toISOString();
  await atomicWrite(path, JSON.stringify(manifest, null, 2));
}

async function resolveOperation(bundle: ReattachmentBundle): Promise<{
  waveRoot: string;
  manifest: WaveManifest;
  record: OperationRecord;
}> {
  if (!bundle || bundle.version !== 1
    || ![bundle.waveId, bundle.taskId].every((id) => typeof id === "string" && id.length > 0)
    || typeof bundle.operationId !== "string" || !bundle.operationId
    || typeof bundle.waveRoot !== "string" || !isAbsolute(bundle.waveRoot)
    || !Number.isSafeInteger(bundle.expectedRevision) || bundle.expectedRevision < 0) {
    throw new Error("Invalid reattachment bundle.");
  }
  validateSafeId(bundle.waveId, "waveId");
  validateSafeId(bundle.taskId, "taskId");
  const waveRoot = await fs.realpath(resolve(bundle.waveRoot));
  if (!basename(waveRoot).startsWith("wave-")) throw new Error("Invalid wave root in reattachment bundle.");
  const manifestPath = join(waveRoot, "wave-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as WaveManifest;
  if (manifest.version !== 1 || manifest.waveId !== bundle.waveId) {
    throw new Error("Reattachment bundle does not match the wave manifest.");
  }
  const path = join(waveRoot, "artifacts", bundle.taskId, "operation.json");
  const resolvedPath = await fs.realpath(path);
  const rel = relative(waveRoot, resolvedPath);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error("Operation record is outside the wave root.");
  const record = await readOperationRecord(resolvedPath);
  if (record.operationId !== bundle.operationId || record.waveId !== bundle.waveId || record.taskId !== bundle.taskId) {
    throw new Error("Reattachment bundle identity does not match the operation record.");
  }
  if (await fs.realpath(record.artifactDir) !== await fs.realpath(join(waveRoot, "artifacts", bundle.taskId))) {
    throw new Error("Operation artifact ownership does not match the wave.");
  }
  return { waveRoot, manifest, record };
}

/**
 * #781: exported so canonical restore validates the same durable task metadata
 * the continuation runner is about to read. A verified checkpoint authenticates
 * the commit, not `artifacts/<taskId>/task.json`; a strict continuation needs
 * both, and the runner clears the pending instruction before reading this file.
 */
export async function readOperationTask(artifactDir: string): Promise<WaveWorkerTask> {
  const parsed = JSON.parse(await readFile(join(artifactDir, "task.json"), "utf8")) as { task?: WaveWorkerTask };
  if (!parsed.task || typeof parsed.task.title !== "string" || !Array.isArray(parsed.task.acceptanceCriteria)) {
    throw new Error("Operation task metadata is missing or invalid.");
  }
  parsed.task.reviewEvidencePolicy = normalizeWorkerReviewEvidencePolicy(
    parsed.task.reviewEvidencePolicy,
    parsed.task.backgroundKind === undefined ? undefined : workerReviewEvidenceScope(parsed.task.backgroundKind),
  );
  return parsed.task;
}

function isEligible(result: WaveWorkerLifecycleResult): boolean {
  return result.status === "accepted" || result.status === "accepted_with_warnings" || result.status === "completed_unreviewed";
}
