import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { GIT_NO_LOCKS_ENV as GIT_ENV } from "./wave-validation";

const execFileAsync = promisify(execFile);

/** Reset a worktree HEAD to a specific commit. */
async function gitResetHard(worktreeRoot: string, commitSha: string): Promise<void> {
  await settleWritingChild(execFileAsync(
    "git",
    ["reset", "--hard", commitSha],
    {
      cwd: worktreeRoot,
      env: { ...process.env, ...GIT_ENV },
      timeout: 30_000,
    },
  ));
}
import {
  rewriteTaskPaths,
  runWaveWorker,
  resumeWaveWorker,
  createTaskInstructionEvidenceRecorder,
  validateArtifactPath,
  type WaveWorkerInput,
  type WaveWorkerResult,
  type WaveWorkerTask,
} from "./wave-worker";
import {
  buildCandidateReviewPatch,
  listCandidateBinaryPaths,
  CandidateReviewPatchAcquisitionFailure,
  pinReviewCycleCandidate,
  verifyReviewCycleIdentity,
  verifyCandidateCommitIdentity,
  waveLineageOf,
  type CandidateCommit,
  type WaveIdentityCapture,
} from "./wave-commits";
import { pinCommit } from "./wave-worktrees";
import {
  configWithReviewers,
  effectiveReviewSettings,
  frozenReviewerSelection,
  resolveReviewers,
  reviewerDisplayLabel,
  type DeciderConfig,
  type ReviewGateConfig,
} from "../config";
import {
  runReview,
  type ExactChangeInput,
  type ExactChangeOnly,
  type ReviewRunInput,
  type ReviewRunOutput,
} from "../review";
import {
  captureObservedToolPathAfterStates,
  createEvidenceState,
  evidenceEventsSince,
  rememberFinalAssistantSummaryText,
  recordReviewEvidenceNote,
  type EvidenceState,
} from "../evidence";
import type { ReviewWindow, ReviewBaseline } from "../state";
import { ReviewEvidenceCaptureFailure, evidenceMethodNotice, toolReviewBaseline, withReviewEvidenceDeadline, TOOLS_ONLY_LABEL, WORKSPACE_CHANGES_LABEL } from "../review-evidence";
import {
  createState,
  setReviewWindowBaseline,
  setReviewWindowCheckpointBaseline,
  recordReviewerFeedback,
  armReviewResponseExchange,
  type ReviewGateState,
} from "../state";
import type { ReviewResult } from "../schema";
import type { TokenUsage } from "../usage";
import {
  buildReviewCycleRecord,
  buildReviewCycleUnpublishedMarker,
  buildReviewReportFromOutputs,
  hasPartialReviewerFailure,
  type ReviewCycleRecord,
  type SubtaskReviewReport,
} from "../review-report";
import { atomicWriteExclusive } from "./durable-write";
import { persistObservedToolEvidence, restoreObservedToolEvidence } from "./observed-evidence";
import { normalizeWorkerReviewEvidencePolicy } from "./review-evidence-policy";
import type { ExecutorLiveControl, SubtaskProgressUpdate } from "./types";
import { createWorkspaceSnapshot, settleReadOnlyChild, settleWritingChild, type WorkspaceSnapshot } from "../capture";
import { isCleanupUnconfirmed } from "../checkpoint/errors";
import { ReviewCaptureTimeoutError } from "../review-capture-deadline";
import { renderReviewTransmissionMessage } from "../review-transmission-pass";
import type { ReviewTransmissionAction } from "../transmission";
import {
  createReattachmentBundle,
  buildOperationDiagnostics,
  createIncident,
  liveGitSince,
  markUnconfirmedCleanup,
  withLiveGit,
  readOperationRecord,
  writeOperationRecord,
  type ExecutionIncident,
  type ReattachmentBundle,
  type RecoveryCheckpoint,
  type OperationDiagnostics,
} from "./operation-record";
import { DEFAULT_EXECUTION_RETRY_POLICY } from "../config";
import { computeRetryDelay } from "./retry-delay";
import { renderWorkerContractForReviewer, workerContractKindFor } from "./worker-contract";

// ── types ────────────────────────────────────────────────────────────────────

/**
 * Status of a complete wave worker lifecycle.
 *
 * Correction-loop accounting is exact (#538): `correction_cap` reports ONLY
 * numeric `maxCorrectionCycles` exhaustion; `no_progress` reports a stopped
 * loop in which a completed review assessed the same contribution again, and
 * stays paused/recoverable and integration-ineligible; `no_changes` remains
 * the outcome with no file delta to land. No stopped status ever carries an
 * accepted ref.
 */
export type WaveWorkerLifecycleStatus =
  | "accepted"
  | "accepted_with_warnings"
  | "completed_unreviewed"
  | "no_changes"
  | "no_progress"
  | "review_error"
  | "correction_cap"
  | "executor_error"
  | "timeout"
  | "cancelled"
  | "reviewer_blocked";

/** One review cycle within the lifecycle. */
export interface ReviewCycle {
  /** 1-based cycle number. */
  cycle: number;
  /** Wave base commit SHA (immutable). */
  baseCommit: string;
  /** Candidate commit SHA under review. */
  candidateCommit: string;
  /** Candidate tree SHA. */
  candidateTreeSha: string;
  /** Immutable per-cycle review alias ref that pins the candidate. */
  candidateRef: string;
  /** Verdict from the review. */
  verdict: ReviewResult["verdict"];
  /** Review output details. */
  reviewOutput: ReviewRunOutput;
  /** Observed mutation-path tool-event revision reviewed in this cycle. */
  toolObservationRevision?: number;
  /** Derived from canonical retained observations, never a workspace tree. */
  toolReviewIdentity?: string;
  externalObservationRevision?: number;
}

/** Result of running a complete wave worker lifecycle. */
export interface WaveWorkerLifecycleResult {
  status: WaveWorkerLifecycleStatus;
  taskId: string;
  title: string;
  summary: string;
  adapter: string;
  model?: string;
  usage?: TokenUsage;
  error?: string;
  /** A killed Git child never confirmed that it stopped, so this task's
   * interruption must not be acknowledged as settled (#1202). */
  cleanupUnconfirmed?: true;
  /** All review cycles that occurred. */
  reviewCycles: ReviewCycle[];
  /** The pinned worker ref (only for accepted or completed_unreviewed). */
  acceptedRef?: string;
  /** The accepted commit SHA (only for accepted or completed_unreviewed). */
  acceptedCommitSha?: string;
  /** Whether the result is explicitly unreviewed. */
  unreviewed?: boolean;
  /** Worker artifact directory. */
  artifactDir: string;
  reviewReport?: SubtaskReviewReport;
  operationRecord?: string;
  bundle?: ReattachmentBundle;
  incidents?: ExecutionIncident[];
  checkpoint?: RecoveryCheckpoint;
  attempts?: number;
  diagnostics?: OperationDiagnostics;
}

/** Input for the lifecycle. Extends WaveWorkerInput with review-specific options. */
export interface WaveWorkerLifecycleInput extends WaveWorkerInput {
  /** Maximum correction cycles before giving up. Defaults to config.maxCorrectionCycles. */
  maxCorrectionCycles?: number;
  /** Pre-existing continued executor result used when reattaching to a paused operation. */
  initialResult?: WaveWorkerResult;
}

// ── progress helpers ─────────────────────────────────────────────────────────

function reportProgress(
  input: WaveWorkerLifecycleInput,
  update: Omit<SubtaskProgressUpdate, "subtaskId">,
): void {
  input.onUpdate?.({ subtaskId: input.taskId, ...update });
}

// ── reviewer validation ──────────────────────────────────────────────────────

/** Progress label for one reviewer: model metadata first, then stable id. */
export function reviewerProgressLabel(reviewer: DeciderConfig): string {
  if (reviewer.adapter === "pi-model") {
    return reviewerDisplayLabel(reviewer);
  }
  if ((reviewer.adapter === "codex-cli" || reviewer.adapter === "claude-cli") && reviewer.model) {
    return reviewer.model;
  }
  return reviewerDisplayLabel(reviewer);
}

/**
 * Freeze and validate reviewer selection for this worker (issue #175).
 *
 * The lifecycle reviews subtask results, so it consults the subtask review
 * layer: `effectiveReviewSettings` supplies the stored `subtaskEnabled`
 * toggle, and `resolveReviewers`/`frozenReviewerSelection` use the subtask
 * reviewer set (the legacy imported set for pre-split records, the stored
 * `subtaskReviewers` for split ones). Primary selections never leak into
 * subtask review after a split, and the primary toggle never influences this
 * decision.
 *
 * Returns a frozen canonical config with the exact selection and the
 * external agent definitions it needs, or throws on blockage. With subtask
 * review off, no selection is resolved or validated and no reviewer runs:
 * a changed task takes the explicit `completed_unreviewed` path.
 *
 * Exported for the #220 in-place worker lifecycle: the in-place kind reviews
 * with the same subtask reviewer selection rules as execute/research.
 */
export function freezeReviewers(
  config: ReviewGateConfig,
  scopedModels: string[] = [],
): { frozenConfig: ReviewGateConfig; enabled: boolean } {
  // The automatic subtask-review toggle is authoritative here: Off disables
  // this worker's review entirely, independently of primary review or the
  // reviewer sets. Skip resolution so an unused or invalid subtask selection
  // cannot block an unreviewed completion.
  if (!effectiveReviewSettings(config).subtaskEnabled) {
    return { frozenConfig: config, enabled: false };
  }
  const resolution = resolveReviewers(config, scopedModels, "subtask");
  if (resolution.unknownIds.length > 0) {
    throw new Error(
      `Blocked reviewer selection: unknown enabled reviewer ids: ${resolution.unknownIds.join(", ")}`,
    );
  }
  if (resolution.duplicateEnabledIds.length > 0) {
    throw new Error(
      `Blocked reviewer selection: duplicate enabled reviewer ids: ${resolution.duplicateEnabledIds.join(", ")}`,
    );
  }
  const enabled = config.enabled && resolution.reviewers.length > 0;
  // Materialize a frozen canonical config so runReview uses the exact
  // selected subtask reviewers and their agent definitions.
  const frozenConfig = configWithReviewers(
    config,
    frozenReviewerSelection(config, resolution, "subtask"),
    enabled,
  );
  return { frozenConfig, enabled };
}

// ── worker-local review window ───────────────────────────────────────────────

/**
 * Create a worker-local ReviewWindow with a minimal ReviewGateState wrapper
 * so that state helpers (recordReviewerFeedback, armReviewResponseExchange)
 * can be used to maintain serial behavior.
 *
 * Also reused by the #220 in-place worker lifecycle, which keeps the same
 * serial review-window mechanics while settling against workspace snapshots
 * instead of candidate commits.
 */
export function createWorkerReviewState(): { state: ReviewGateState; window: ReviewWindow } {
  const state = createState();
  const window: ReviewWindow = {
    id: state.nextReviewWindowId++,
    startedAt: new Date().toISOString(),
    requestHistory: [],
    correctionCycles: 0,
    evidence: createEvidenceState(),
    reviewHistory: [],
    exchanges: [],
    nextExchangeSequence: 1,
    nextReviewSequence: 1,
    reviewerSessions: new Map(),
    retainBundleAfterClose: false,
    nextExchangeRequestIndex: 0,
  };
  state.reviewWindow = window;
  return { state, window };
}

// ── review helpers ───────────────────────────────────────────────────────────

/**
 * Build the complete review transmission message for correction or pass.
 * Uses the standard transmission format with all reviewer results.
 *
 * Exported for the #220 in-place worker lifecycle, which reuses the exact
 * correction/pass transmission behavior for its own review cycles.
 */
export async function buildReviewTransmission(
  reviewOutput: ReviewRunOutput,
  invocationDir: string,
  bundleDir: string,
  reviewSequence: number,
  action: ReviewTransmissionAction,
): Promise<string> {
  const result = reviewOutput.result;
  if (!result) {
    return "Review feedback unavailable.";
  }
  return renderReviewTransmissionMessage({
    output: {
      ...reviewOutput,
      invocationDir,
      bundleDir,
      reviewSequence,
      reviewerResults: reviewOutput.reviewerResults ?? [result],
    },
    action,
  });
}

/**
 * Build a comprehensive review request containing the full bounded task
 * definition, workspace disclosure, and the hard candidate workspace-validity
 * criterion for the reviewer (subtask review only).
 */
export function buildReviewRequest(task: WaveWorkerTask, toolOnly: boolean, missingSnapshot?: "before" | "after"): string {
  const lines = [
    "Review the candidate changes against the following bounded task:",
    "",
    `Subtask: ${task.title}`,
    "Review origin: isolated worktree worker (not Primary).",
    "",
    "Task instructions:",
    task.instructions,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((c) => `- ${c}`),
  ];
  if (task.relevantContext) {
    lines.push("", "Relevant context:", task.relevantContext);
  }
  if (task.authoritativeUpdates?.length) {
    lines.push(
      "",
      "Acknowledged task updates (authoritative, in delivery order):",
      "Later updates supersede any conflicting original instruction or acceptance criterion. Review the candidate against the resulting effective request.",
      ...task.authoritativeUpdates.map((item) => `- [${item.action}:${item.instructionId}] ${item.instruction}`),
    );
  }
  // #760: the same harness contract the worker prompt rendered for this kind.
  lines.push("", renderWorkerContractForReviewer(workerContractKindFor(task)));
  lines.push(
    "",
    "Workspace snapshot disclosure:",
    ...(missingSnapshot
      ? [`No workspace snapshot from ${missingSnapshot} execution exists. The candidate commit contains tracked files and non-ignored untracked files.`,
        "Git-ignored files are not present in the candidate commit or its patch."]
      : ["The isolated snapshot contains tracked files and non-ignored untracked files.",
        "Git-ignored files are not present in this snapshot."]),
    "",
    "Candidate workspace validity (hard criterion):",
    "Durability invariant: a task without a verified candidate cannot be reviewed or landed; this is separate from the review evidence method.",
    toolOnly
      ? "Assess the retained observed-tool content/results and supplied claims/context, plus read-only worktree inspection as needed, for concrete merge/readiness defects. No exact candidate patch is supplied under this evidence method. In particular inspect evidence of:"
      : `When the disclosed method is ${WORKSPACE_CHANGES_LABEL}, read-only inspect the supplied exact candidate patch plus available worktree evidence. If acquisition instead selects ${TOOLS_ONLY_LABEL} (snapshot-failure fallback), assess retained tool observations and claims/context, not an unavailable exact patch. Look for concrete merge/readiness defects, including:`,
    "- Unwanted task-generated files inside the candidate (build output, logs, scratch or diagnostic files, session/auth fixtures, editor droppings).",
    "- Gitlinks (submodule entries), which the landing process does not support.",
    "- Secrets, credentials, or unrelated files introduced by the task.",
    "- Any other task-created residue that makes the candidate unsafe or unlandable.",
    "A verified concrete defect of this kind MUST be returned as needs_changes with a path-specific actionable reason for each affected path; such a candidate must never pass or be reduced to a non-blocking note.",
    "Do not reject the candidate for a harmless temp-like name that is part of the requested deliverable, for pre-existing untracked files outside the candidate, or for the absence of a full test-suite run alone.",
    toolOnly
      ? "The candidate commit is verified for durability/landing identity only. This assessment is NOT exact-snapshot certification of that candidate or any later candidate; missing observations are not proof of no effects."
      : `The candidate commit is verified independently for durability/landing. When the selected method is ${WORKSPACE_CHANGES_LABEL}, assess its exact patch. If the method disclosure says ${TOOLS_ONLY_LABEL} (snapshot-failure fallback), assess retained observations/claims instead: no exact-snapshot certification is possible under fallback.`,
  );
  return lines.join("\n");
}

/**
 * #1200: the review-only worktree snapshot taken before the executor runs
 * exceeded its capture budget. Execution proceeds without it, and the snapshot
 * is never captured late: it would have no before-state for work done since.
 * The candidate patch does not depend on it (#1286), so each review still
 * acquires that patch from the pinned commits and only discloses the missing
 * snapshot. Only expiry is this type; any other failure of that snapshot stays
 * blocking.
 */
class WorktreeReviewSnapshotTimeout extends ReviewEvidenceCaptureFailure {
  readonly operation = "worktree_review_snapshot";
  readonly reason = "capture_timeout";
}

/**
 * Subject, operation and bounded reason of a typed optional review-evidence
 * acquisition failure (#803). An expired budget also states the configured
 * limit, using the deadline helper's own fixed, path-free message.
 */
function reviewEvidenceFailureDetail(failure: ReviewEvidenceCaptureFailure): { subject: string; operation: string; reason: string } {
  if (failure.cause instanceof ReviewCaptureTimeoutError
    && (failure instanceof WorktreeReviewSnapshotTimeout || failure instanceof CandidateReviewPatchAcquisitionFailure)) {
    return {
      subject: failure instanceof WorktreeReviewSnapshotTimeout ? "worktree review snapshot" : "candidate review patch",
      operation: failure.operation,
      reason: `${failure.reason}; ${failure.cause.message.replace(/\.$/, "")}`,
    };
  }
  return failure instanceof CandidateReviewPatchAcquisitionFailure
    ? { subject: "candidate review patch", operation: failure.operation, reason: failure.reason }
    : { subject: "candidate review patch", operation: "candidate_review_patch", reason: "acquisition_failed" };
}

/** States that the pre-execution snapshot is missing, and why (#1286). */
function missingSnapshotNotice(failure: WorktreeReviewSnapshotTimeout): string {
  const { operation, reason } = reviewEvidenceFailureDetail(failure);
  return `The worktree review snapshot from before execution is missing (${operation}: ${reason}).`;
}

/** States that the snapshot of the finished work is missing, and why (#1286). */
function missingSettlementSnapshotNotice(failure: ReviewEvidenceCaptureFailure): string {
  const detail = failure.cause instanceof ReviewCaptureTimeoutError ? `; ${failure.cause.message.replace(/\.$/, "")}` : "";
  return `The worktree review snapshot from after execution is missing (settlement_capture: capture_timeout${detail}).`;
}

/**
 * #803: a typed optional review-evidence acquisition failure with the
 * admission-pinned snapshot-failure fallback Off. No reviewer and no Tools
 * only substitute runs. The lifecycle settles it as a handled, warned,
 * non-landing stop; it is never a review verdict, a review cycle, or a
 * retryable reviewer incident. Module-private: no other path can raise it.
 */
class IsolatedReviewEvidenceUnavailable extends Error {
  readonly subject: string;
  readonly operation: string;
  readonly reason: string;
  constructor(failure: ReviewEvidenceCaptureFailure) {
    const { subject, operation, reason } = reviewEvidenceFailureDetail(failure);
    super(`Isolated worktree review evidence unavailable (${operation}: ${reason}); snapshot-failure fallback is Off.`);
    this.name = "IsolatedReviewEvidenceUnavailable";
    this.subject = subject;
    this.operation = operation;
    this.reason = reason;
  }
}

/** Review a verified candidate under its admission-pinned evidence method. */
async function runCandidateReview(
  frozenConfig: ReviewGateConfig,
  task: WaveWorkerTask,
  capture: WaveIdentityCapture,
  taskId: string,
  aliasRef: string,
  candidate: { commitSha: string; treeSha: string },
  window: ReviewWindow,
  evidence: EvidenceState,
  worktreeRoot: string,
  artifactDir: string,
  baseSnapshot: WorkspaceSnapshot | ReviewBaseline,
  /** The review-only base snapshot expired; the exact patch is still acquired (#1286). */
  baseSnapshotFailure: WorktreeReviewSnapshotTimeout | undefined,
  maxPatchBytes: number,
  correctionAttemptCount: number,
  /** Announces the numbered review cycle once a review can actually run (#803). */
  onReviewReady: () => void,
  signal?: AbortSignal,
  onUpdate?: (message: string) => void,
  onEvidenceWarning?: (message: string) => void,
  admittedPiCommand?: string,
): Promise<ReviewRunOutput> {
  // Verify the immutable cycle alias still pins the exact candidate identity
  // before generating the patch the reviewers will see.
  await verifyReviewCycleIdentity(
    capture,
    taskId,
    aliasRef,
    candidate,
  );

  const policy = normalizeWorkerReviewEvidencePolicy(task.reviewEvidencePolicy, "worktree");
  let exactChange: ExactChangeInput | undefined;
  let exactChangeOnly: ReviewRunInput["exactChangeOnly"];
  let exactChangeWithout: ((missing: string) => Promise<ExactChangeOnly>) | undefined;
  let evidenceCaptureFailure: ReviewEvidenceCaptureFailure | undefined;
  if (!policy.toolOnly) {
    try {
      const patch = await buildCandidateReviewPatch(
        capture.repositoryPath, capture.baseCommit, candidate.commitSha, maxPatchBytes,
        { timeoutMs: frozenConfig.reviewCaptureTimeoutMs, signal },
      );
      exactChange = { changedPaths: patch.changedPaths, patch: patch.patch, truncated: patch.truncated, omitted: patch.omitted };
      exactChangeWithout = async (missing) => {
        const binary = await listCandidateBinaryPaths(capture.repositoryPath, capture.baseCommit, candidate.commitSha,
          { timeoutMs: frozenConfig.reviewCaptureTimeoutMs, signal });
        return {
          changes: patch.changedFiles.map((change) => ({ ...change, binary: binary?.has(change.path) === true, oversized: false, diffOmittedReason: "content_not_captured_see_candidate_patch" })),
          notice: `${missing} The exact patch from the wave base commit to the candidate commit is supplied${patch.truncated ? ", truncated at the configured size limit" : ""}. No workspace snapshot comparison is available, so changes that are not in the candidate commit, such as Git-ignored files, are visible only through retained tool observations.${binary ? "" : " Git could not identify binary files, so none are marked as binary."}`,
        };
      };
      if (baseSnapshotFailure) exactChangeOnly = await exactChangeWithout(missingSnapshotNotice(baseSnapshotFailure));
    } catch (error) {
      // Only a typed acquisition-stage refusal can reach the shared fallback
      // hook. Never catch verification, construction, or the reviewer here.
      // A Git child that may still be running is not hidden by a cancellation.
      if (isCleanupUnconfirmed(error)) throw error;
      signal?.throwIfAborted();
      if (!(error instanceof ReviewEvidenceCaptureFailure)) throw error;
      // #803: fallback Off never invokes the shared review path or any
      // substitute method; the lifecycle settles a handled non-landing stop.
      if (!policy.snapshotFailureFallback) throw new IsolatedReviewEvidenceUnavailable(error);
      evidenceCaptureFailure = error;
    }
  }
  if (evidenceCaptureFailure) {
    // The candidate/alias may have moved while acquisition failed. Re-verify
    // before any fallback warning or reviewer invocation (#803); a suspect
    // identity is the ordinary blocking failure, never fallback.
    await verifyReviewCycleIdentity(capture, taskId, aliasRef, candidate);
    signal?.throwIfAborted();
  }
  // The actual acquisition failure that selected fallback, stated with its
  // operation and bounded reason in the worker's own warning (#803).
  const acquisitionFailureNotice = evidenceCaptureFailure
    ? (({ subject, operation, reason }) => `${subject[0]!.toUpperCase()}${subject.slice(1)} acquisition failed (${operation}: ${reason}); no exact candidate patch is supplied.`)(reviewEvidenceFailureDetail(evidenceCaptureFailure))
      + (baseSnapshotFailure ? ` ${missingSnapshotNotice(baseSnapshotFailure)}` : "")
    : undefined;

  let fallbackDisclosed = false;
  const assessmentSequence = window.nextReviewSequence;
  const disclose = async (method: "tool-only" | "tool-only-fallback", coverageNotice?: string): Promise<void> => {
    const failureNotice = method === "tool-only-fallback" ? acquisitionFailureNotice : undefined;
    const notice = `WARNING: Isolated worktree task ${taskId}, assessment ${assessmentSequence}${method === "tool-only-fallback" ? ` at ${new Date().toISOString()}` : ""}: ${evidenceMethodNotice(method)}${failureNotice ? ` ${failureNotice}` : ""}${coverageNotice ? ` ${coverageNotice}` : ""}`;
    recordReviewEvidenceNote(evidence, notice);
    await persistObservedToolEvidence(evidence, artifactDir);
    if (method === "tool-only-fallback" && onEvidenceWarning) onEvidenceWarning(notice);
    else onUpdate?.(notice);
  };
  // Evidence is acquired, or the fallback candidate is re-verified: only now
  // does this attempt become a numbered review cycle (#803).
  onReviewReady();
  // Retained so the final task result names the missing snapshot too. Later
  // reviewers and continuations also see it, so it names its own assessment.
  const discloseExactChangeOnly = async (exact: ExactChangeOnly): Promise<void> => {
    const notice = `Isolated worktree task ${taskId}, assessment ${assessmentSequence} at ${new Date().toISOString()}: ${exact.notice}`;
    recordReviewEvidenceNote(evidence, notice);
    await persistObservedToolEvidence(evidence, artifactDir);
    onUpdate?.(notice);
  };
  if (exactChangeOnly) await discloseExactChangeOnly(exactChangeOnly);
  const output = await runReview({
    cwd: worktreeRoot,
    request: buildReviewRequest(task, policy.toolOnly || evidenceCaptureFailure !== undefined, exactChangeOnly && "before"),
    before: baseSnapshot,
    config: frozenConfig,
    evidence,
    evidencePolicy: policy,
    evidenceCaptureFailure,
    changeIdentity: { baseCommit: capture.baseCommit, candidateCommit: candidate.commitSha },
    exactChange,
    exactChangeOnly,
    exactChangeOnSettlementTimeout: exactChangeWithout && (async (failure) => {
      // The candidate or alias may have moved while the capture ran (#803).
      await verifyReviewCycleIdentity(capture, taskId, aliasRef, candidate);
      signal?.throwIfAborted();
      const exact = await exactChangeWithout(missingSettlementSnapshotNotice(failure));
      await discloseExactChangeOnly(exact);
      return { ...exact, request: buildReviewRequest(task, false, "after") };
    }),
    window,
    correctionAttemptCount,
    signal,
    admittedPiCommand,
    notify: async (message) => {
      // The shared acquisition hook emits this fixed method disclosure BEFORE
      // invoking reviewers. Retain and deliver actual fallback even if bundle
      // creation or a later reviewer then fails. No exception-text eligibility.
      const fallbackNotice = evidenceMethodNotice("tool-only-fallback");
      if (message.startsWith(fallbackNotice)) {
        fallbackDisclosed = true;
        await disclose("tool-only-fallback", message.slice(fallbackNotice.length).trim());
      } else onUpdate?.(message);
    },
    onUpdate,
  });
  if (output.evidenceMethod === "tool-only") await disclose("tool-only", output.evidenceCoverageNotice);
  if (output.evidenceMethod === "tool-only-fallback" && !fallbackDisclosed) await disclose("tool-only-fallback", output.evidenceCoverageNotice);
  if (output.evidenceMethod && output.evidenceMethod !== "snapshot") {
    output.evidenceCoverageNotice = `Origin: isolated worktree worker. ${output.evidenceCoverageNotice ?? "No exact-snapshot certification."}`;
  }
  return output;
}

/**
 * Run a review invocation with the shared retry policy; shared by the execute
 * and #220 in-place lifecycles.
 */
export async function runCandidateReviewWithRecovery(
  invoke: () => Promise<ReviewRunOutput>,
  artifactDir: string,
  config: ReviewGateConfig,
  signal?: AbortSignal,
): Promise<ReviewRunOutput> {
  const policy = config.execution?.retryPolicy ?? DEFAULT_EXECUTION_RETRY_POLICY;
  let retries = 0;
  let repeated = 0;
  let priorMessage: string | undefined;
  let lastMessage = "Review failed.";
  for (;;) {
    let output: ReviewRunOutput | undefined;
    // Track the throw separately from its value: an abort reason may be any
    // value, including null or NaN, and must never be dropped (#803).
    let didThrow = false;
    let thrown: unknown;
    try {
      output = await invoke();
    } catch (error) {
      didThrow = true;
      thrown = error;
    }
    if (signal?.aborted || output?.result?.error === "aborted") {
      if (didThrow) throw thrown;
      return output!;
    }
    // #803: a handled fallback-Off evidence stop is not a reviewer failure;
    // it is neither retried nor recorded as a review incident.
    if (thrown instanceof IsolatedReviewEvidenceUnavailable) throw thrown;
    const failed = didThrow || output?.result?.verdict === "error" || Boolean(output?.error);
    if (!failed) {
      await resolveReviewIncidents(artifactDir);
      return output!;
    }
    lastMessage = thrown instanceof Error
      ? thrown.message
      : output?.result?.error ?? output?.error ?? output?.result?.summary ?? "Review failed.";
    repeated = priorMessage === lastMessage ? repeated + 1 : 1;
    priorMessage = lastMessage;
    // Never start more Git work beside a child that may still be running.
    const retryable = !isCleanupUnconfirmed(thrown)
      && retries < policy.maxRetries && repeated <= policy.maxSameIncidentRepeats;
    await recordReviewIncident(artifactDir, lastMessage, retries + 1, retryable);
    if (!retryable) {
      if (didThrow) throw thrown;
      return output!;
    }
    retries += 1;
    await executionRetryDelay(policy.baseDelayMs, policy.maxDelayMs, policy.jitter, retries, signal);
  }
}

/** Review-retry incident diagnostics; shared by the execute and #220 in-place lifecycles. */
export async function resolveReviewIncidents(artifactDir: string): Promise<void> {
  try {
    const operation = await readOperationRecord(join(artifactDir, "operation.json"));
    let changed = false;
    for (const incident of operation.incidents) {
      if (incident.cause === "review_error" && !incident.resolvedAt) {
        incident.resolvedAt = new Date().toISOString();
        incident.resolution = "review_recovered";
        changed = true;
      }
    }
    if (changed) await writeOperationRecord(operation);
  } catch {
    // Diagnostic augmentation is best effort; review output stays authoritative.
  }
}

/** Record one review-retry incident; shared by the execute and #220 in-place lifecycles. */
export async function recordReviewIncident(artifactDir: string, message: string, attempt: number, retryable: boolean): Promise<void> {
  try {
    const operation = await readOperationRecord(join(artifactDir, "operation.json"));
    operation.state = retryable ? "retrying" : "paused_recoverable";
    operation.incidents.push(createIncident({
      attempt,
      generation: operation.generation,
      cause: "review_error",
      stage: "reviewing",
      message,
      retryable,
    }));
    await writeOperationRecord(operation);
  } catch {
    // The ordinary review result remains authoritative if diagnostics cannot
    // be augmented (for example, a pre-operation validation failure).
  }
}

/** Retry-backoff delay; shared by the execute and #220 in-place lifecycles. */
export async function executionRetryDelay(base: number, max: number, jitter: boolean, retry: number, signal?: AbortSignal): Promise<void> {
  if (base === 0) return;
  const delay = computeRetryDelay(base, max, jitter, retry);
  await new Promise<void>((resolvePromise, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolvePromise();
    };
    const timer = setTimeout(finish, delay);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Review retry cancelled."));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

// ── durable review cycle records (#50) ───────────────────────────────────────

/** True when an exclusive publication failed because the target already exists. */
function isAlreadyPublished(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST";
}

/**
 * Persist one completed review cycle as durable official reviewer evidence.
 *
 * The record lands in the task's artifact directory — the same tree that
 * SubtasksInspect derives from the restart-safe task metadata (wave root +
 * task id) — so a completed review stays inspectable while the worker is
 * still correcting and across controller restarts, without waiting for the
 * final result.json. Publication is write-once under the immutable cycle
 * identity (waveId + taskId + cycle, mirroring the per-cycle alias ref):
 * an already-published record is never overwritten. A failed publication
 * leaves a best-effort explicit bounded marker (`cycle-NNNN.json.unpublished`)
 * carrying the authoritative cycle identity and official gate verdict, so
 * evidence reads can report that this completed cycle has no persisted
 * record instead of presenting an older readable cycle as current. If the
 * marker write also fails (a shared fault such as ENOSPC), the gap stays
 * invisible — and readers compensate by never asserting a stale cycle
 * current: without authoritative freshness metadata they report the newest
 * readable cycle as latest available with unknown completeness until
 * settlement. The lifecycle itself is never affected: the authoritative
 * verdict still settles into result.json, and a failed optional evidence
 * write never becomes a review bypass or an invented verdict.
 */
async function persistReviewCycleRecord(artifactDir: string, record: ReviewCycleRecord): Promise<void> {
  const path = join(
    artifactDir,
    "reviews",
    record.waveId,
    `cycle-${String(record.cycle).padStart(6, "0")}.json`,
  );
  try {
    await atomicWriteExclusive(path, `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    if (isAlreadyPublished(error)) return; // write-once: the record already exists
    // A failed publication must not vanish silently: without any trace, an
    // older readable cycle would be presented as the current review state.
    try {
      await atomicWriteExclusive(
        `${path}.unpublished`,
        `${JSON.stringify(buildReviewCycleUnpublishedMarker(record, error), null, 2)}\n`,
      );
    } catch {
      // If the marker also fails (shared fault: ENOSPC, permissions), no
      // durable trace of this cycle exists. Readers then conservatively
      // report the newest readable cycle as latest available with unknown
      // completeness — never definitively current — and the final
      // result.json still carries every completed cycle on settlement.
    }
  }
}

/**
 * Canonical identity of one reviewed contribution (#538).
 *
 * A correction can satisfy a review finding without changing the candidate
 * tree: a revised report claim, new verification observations, or a refreshed
 * external deliverable are all assessable content a reviewer must see. This
 * basis therefore combines the identity the completed review actually assessed
 * — the verified candidate tree for a snapshot assessment, the retained
 * observation identity for a tool-method assessment — with the canonical
 * retained observation ledger and the latest retained report claim.
 *
 * An identical tree, an unchanged observation revision counter, or an
 * unchanged pass response alone is never proof that no useful correction
 * occurred. Reports are claims a configured reviewer assesses; a new claim is
 * a new contribution, not an approval.
 *
 * This is one transient comparison value, not a result field, counter, or
 * second synchronized copy of review state.
 */
function reviewedContributionBasis(
  evidence: EvidenceState,
  candidate: CandidateCommit,
  evidenceMethod: ReviewRunOutput["evidenceMethod"],
): string {
  const toolMethod = evidenceMethod === "tool-only" || evidenceMethod === "tool-only-fallback";
  return createHash("sha256").update(JSON.stringify({
    // A snapshot verdict certifies the reviewed tree; a tool verdict certifies
    // only the retained observed identity, so an unobserved tree change is not
    // progress for a tool-method review.
    candidate: toolMethod ? "retained-tool-observations" : candidate.treeSha,
    observations: workerToolReviewIdentity(evidence),
    // Checks-only observations change what the reviewer assessed without
    // moving an observation revision counter, so the bounded retained ledger
    // (and its revisions) is part of the assessed contribution.
    events: evidence.events,
    revisions: {
      tool: evidence.toolObservationRevision ?? 0,
      external: evidence.externalObservationRevision ?? 0,
      truncated: evidence.toolObservationsTruncated === true,
    },
    report: evidence.finalAssistantSummaries.at(-1) ?? "",
  })).digest("hex");
}

// The canonical observations are the sole tool-review identity source. Do not
// bind to full-root filesystem differences or invent a second observation
// counter. The positive-write revision (#754) covers writes whose paths were
// not extractable or retained; sticky truncation is disclosure, not identity.
// This is the recorded tool-method identity; post-pass re-review is decided by
// the shared positive-write revision alone.
function workerToolReviewIdentity(evidence: EvidenceState): string {
  return createHash("sha256").update(JSON.stringify({
    revision: evidence.toolObservationRevision ?? 0,
    positiveWriteRevision: evidence.externalObservationRevision ?? 0,
    candidates: [...evidence.candidates.values()]
      .filter((candidate) => candidate.toolObserved || candidate.externalSideEffect)
      .sort((a, b) => a.absolutePath.localeCompare(b.absolutePath))
      .map((candidate) => ({
        path: candidate.absolutePath,
        after: candidate.afterSnapshot && {
          exists: candidate.afterSnapshot.exists, sha256: candidate.afterSnapshot.sha256,
          content: candidate.afterSnapshot.content, mode: candidate.afterSnapshot.mode,
          entryType: candidate.afterSnapshot.entryType, linkTarget: candidate.afterSnapshot.linkTarget,
          omittedReason: candidate.afterSnapshot.omittedReason,
        },
        error: candidate.afterError, truncated: candidate.afterContentTruncated === true,
      })),
  })).digest("hex");
}

// ── result writing ───────────────────────────────────────────────────────────

/** Write result.json to the worker artifact root. */
async function writeResult(artifactDir: string, result: WaveWorkerLifecycleResult): Promise<void> {
  // Recovery already supplied authoritative incident/owner metadata for an
  // unconfirmed shutdown. Its operation publication may still be blocked;
  // rereading an older snapshot here would both lose that state and rejoin
  // the timed-out write tail. Publish result.json independently instead.
  if (!result.incidents?.some((incident) => incident.stage === "executor_shutdown" && !incident.resolvedAt)) {
    try {
      const operation = await readOperationRecord(join(artifactDir, "operation.json"));
      // #310: an unverified executor shutdown (an unresolved executor_shutdown
      // incident recorded by recordUnverifiedChildShutdown) may leave a live
      // writer, so that failed_critical state is never downgraded. Other
      // critical incidents, such as checkpoint staging failures, keep their
      // established paused_recoverable finalization so explicit in-place
      // continuation and salvage remain available.
      const unverifiedShutdown = operation.state === "failed_critical"
        && operation.incidents.some((incident) => incident.stage === "executor_shutdown" && !incident.resolvedAt);
      if (!unverifiedShutdown) operation.state = lifecycleOperationState(result.status);
      await writeOperationRecord(operation);
      result.operationRecord = join(artifactDir, "operation.json");
      result.bundle = createReattachmentBundle(operation, resolve(artifactDir, "..", ".."));
      result.incidents = operation.incidents;
      result.checkpoint = operation.checkpoint;
      result.attempts = operation.attempts.length;
      result.diagnostics = await buildOperationDiagnostics(operation, resolve(artifactDir, "..", ".."));
    } catch {
      // Preflight failures can occur before an operation record exists. The
      // caller still receives the ordinary lifecycle result for those cases.
    }
  }
  result.reviewReport ??= buildReviewReportFromOutputs({
    outputs: result.reviewCycles,
    artifactDir,
  });
  await appendEvidenceDisclosure(artifactDir, result);
  await writeFile(
    join(artifactDir, "result.json"),
    JSON.stringify({
      version: 1,
      status: result.status,
      taskId: result.taskId,
      title: result.title,
      summary: result.summary,
      adapter: result.adapter,
      model: result.model,
      acceptedRef: result.acceptedRef,
      acceptedCommitSha: result.acceptedCommitSha,
      unreviewed: result.unreviewed,
      reviewCycles: result.reviewCycles.map((c) => ({
        cycle: c.cycle,
        baseCommit: c.baseCommit,
        candidateCommit: c.candidateCommit,
        candidateTreeSha: c.candidateTreeSha,
        candidateRef: c.candidateRef,
        verdict: c.verdict,
        toolObservationRevision: c.toolObservationRevision,
        toolReviewIdentity: c.toolReviewIdentity,
        externalObservationRevision: c.externalObservationRevision,
        evidenceMethod: c.reviewOutput.evidenceMethod,
        evidenceCoverageNotice: c.reviewOutput.evidenceCoverageNotice,
      })),
      evidenceMethod: result.reviewCycles.at(-1)?.reviewOutput.evidenceMethod,
      reviewReport: result.reviewReport,
      operationRecord: result.operationRecord,
      bundle: result.bundle,
      incidents: result.incidents,
      checkpoint: result.checkpoint,
      attempts: result.attempts,
      diagnostics: result.diagnostics,
      error: result.error,
      completedAt: new Date().toISOString(),
    }, null, 2),
    "utf8",
  );
}

/**
 * Publish a failure. A killed Git child that may still be running is first
 * recorded as an incident, which an interrupt after a restart reads, and a
 * failed save never replaces the only report of it.
 */
async function writeFailedResult(artifactDir: string, result: WaveWorkerLifecycleResult, error: unknown, stage: string): Promise<void> {
  if (!isCleanupUnconfirmed(error)) return writeResult(artifactDir, result);
  try {
    const operation = await readOperationRecord(join(artifactDir, "operation.json"));
    operation.incidents.push(markUnconfirmedCleanup(createIncident({
      attempt: operation.attempts.length,
      generation: operation.generation,
      cause: "workspace_error",
      stage,
      message: error.message,
      retryable: false,
    }), error));
    await writeOperationRecord(operation);
  } catch {
    // The result below still carries the error.
  }
  try {
    await writeResult(artifactDir, result);
  } catch {
    throw error;
  }
}

async function appendEvidenceDisclosure(artifactDir: string, result: WaveWorkerLifecycleResult): Promise<void> {
  try {
    const value = JSON.parse(await readFile(join(artifactDir, "observed-tool-evidence.json"), "utf8")) as {
      reviewEvidenceNotes?: unknown;
      toolObservabilityNotes?: unknown;
      toolObservationsTruncated?: unknown;
      reviewEvidenceNotesTruncated?: unknown;
    };
    const notes = [...(Array.isArray(value.reviewEvidenceNotes) ? value.reviewEvidenceNotes : []),
      ...(Array.isArray(value.toolObservabilityNotes) ? value.toolObservabilityNotes : [])]
      .filter((note): note is string => typeof note === "string");
    const disclosures = notes.slice(-4);
    if (value.toolObservationsTruncated === true) {
      disclosures.push("Some tool fields or file observations could not be retained; see the marked omissions and adapter notes.");
    }
    if (value.reviewEvidenceNotesTruncated === true) {
      disclosures.push("Earlier method/fallback notices were omitted at the evidence bound.");
    }
    if (disclosures.length === 0) return;
    // Keep origin-correct method/fallback warnings as standalone prominent
    // lines, including in final outcomes consumed with quiet notifications.
    const methodWarnings = notes.filter((note) => note.startsWith("WARNING: Isolated worktree"));
    for (const warning of methodWarnings) {
      if (!result.summary.includes(warning)) result.summary = `${result.summary}\n\n${warning}`;
    }
    const disclosure = `Review evidence limitations: ${disclosures.join("; ")}`;
    if (!result.summary.includes(disclosure)) result.summary = `${result.summary}\n\n${disclosure}`;
  } catch {
    // The lifecycle's explicit evidence checkpoint is authoritative. Result
    // publication must not turn an optional summary read into a new blocker.
  }
}

function lifecycleOperationState(status: WaveWorkerLifecycleStatus): import("./operation-record").OperationState {
  if (status === "cancelled") return "cancelled";
  if (status === "accepted" || status === "accepted_with_warnings" || status === "completed_unreviewed" || status === "no_changes") {
    return "completed";
  }
  return "paused_recoverable";
}

function executionMetadata(result: WaveWorkerResult): Pick<
  WaveWorkerLifecycleResult,
  "operationRecord" | "bundle" | "incidents" | "checkpoint" | "attempts"
> {
  return {
    operationRecord: result.operationRecord,
    bundle: result.bundle,
    incidents: result.incidents,
    checkpoint: result.checkpoint,
    attempts: result.attempts,
  };
}

// ── review attempt ───────────────────────────────────────────────────────────

/** One steering instruction queued for the executor by a review attempt. */
interface ReviewSteeringInstruction {
  instruction: string;
  instructionId: string;
}

/**
 * #803: a handled fallback-Off evidence stop, staged until the review control
 * closes. Either the candidate is proven retained and carries the truthful
 * warning, or its identity is suspect and blocks the ordinary way.
 */
type ReviewEvidenceStop =
  | { kind: "evidence_unavailable"; warning: string }
  | { kind: "identity_unverified"; error: unknown };

/** How one review attempt ended. Only `reviewed` carries a recordable verdict. */
type ReviewAttemptDisposition =
  | { kind: "reviewed"; cycle: number; candidateRef: string; output: ReviewRunOutput }
  /** Queued steering won. The attempt consumed its cycle number without a cycle. */
  | { kind: "steered"; instructions: readonly ReviewSteeringInstruction[] }
  | { kind: "cancelled" }
  | ReviewEvidenceStop
  /** A pin or review failure, already published while the control was open. */
  | { kind: "failure_published"; result: WaveWorkerLifecycleResult };

/** What a review invocation produced before steering and cancellation are arbitrated. */
type StagedReview =
  | { kind: "output"; output: ReviewRunOutput }
  | { kind: "interrupted" }
  | ReviewEvidenceStop
  | Extract<ReviewAttemptDisposition, { kind: "failure_published" }>;

type ReviewAttemptProgress = Pick<SubtaskProgressUpdate, "message" | "reviewCycle" | "reviewers" | "reviewEvidenceWarning">;

/** What the reviewers need from the attempt that runs them. */
interface ReviewInvocation {
  candidateRef: string;
  signal: AbortSignal;
  /** Announces the numbered cycle; retries of the same attempt stay silent. */
  onReady: () => void;
  onMessage: (message: string) => void;
  onEvidenceWarning: (message: string) => void;
}

interface ReviewAttemptRequest {
  candidate: CandidateCommit;
  /** Checkpoint that must still retain the candidate for a handled evidence stop. */
  checkpoint?: RecoveryCheckpoint;
  /** Executor turn that would apply steering queued during this attempt. */
  handoffTurn: number;
  reviewers: string[];
  review: (invocation: ReviewInvocation) => Promise<ReviewRunOutput>;
}

interface ReviewAttemptScope {
  capture: WaveIdentityCapture;
  taskId: string;
  signal?: AbortSignal;
  publishControl: (control: ExecutorLiveControl | undefined) => void;
  flushSteering: () => Promise<void>;
  report: (update: ReviewAttemptProgress) => void;
  /** Settle a pin failure, or rethrow one that is not a handled outcome. */
  publishPinFailure: (error: unknown) => Promise<WaveWorkerLifecycleResult>;
  publishReviewFailure: (error: unknown) => Promise<WaveWorkerLifecycleResult>;
}

/**
 * Owns each review attempt of one worker lifecycle: its cycle number and
 * immutable alias, the live control that queues steering, and the decision
 * between steering, cancellation, an evidence stop, and a verdict. The
 * lifecycle loop acts on the returned disposition; it owns reviewer selection,
 * executor turns, verdict policy, and all records and results.
 */
class ReviewAttempts {
  /**
   * Every attempt, including one interrupted before its verdict was accepted,
   * consumes one number, so a steered re-review never collides with a prior
   * attempt's create-once alias.
   */
  private nextCycle = 1;

  constructor(private readonly scope: ReviewAttemptScope) {}

  async run(request: ReviewAttemptRequest): Promise<ReviewAttemptDisposition> {
    const { capture, taskId, signal, publishControl, flushSteering, report } = this.scope;
    const { candidate, reviewers } = request;
    const cycle = this.nextCycle;
    this.nextCycle += 1;
    // Keep the resolved reviewer selection visible on the live row during
    // preparation. The numbered cycle is published only when review is ready;
    // labels identify the planned reviewers, not a completed invocation.
    report({ message: "preparing candidate review evidence", reviewers });

    // A change-request steer takes precedence over review. Expose a temporary
    // control that aborts only this review invocation and queues the
    // instructions for the resumed executor session.
    const reviewAbort = new AbortController();
    const reviewSignal = signal
      ? AbortSignal.any([signal, reviewAbort.signal])
      : reviewAbort.signal;
    const steering: ReviewSteeringInstruction[] = [];
    const steeringWins = (): boolean => steering.length > 0 && !signal?.aborted;
    publishControl({
      adapter: "review-gate",
      generation: request.handoffTurn,
      protocol: "review-to-executor-handoff-v1",
      // Steering during review already interrupts the in-flight review and
      // resumes the executor with the changed request before a fresh review,
      // so turn-interrupt steering is honored through that same handoff
      // (issue #63).
      capabilities: { steer: true, interrupt: false },
      steer: async (instruction, instructionId) => {
        steering.push({ instruction, instructionId });
        if (!reviewAbort.signal.aborted) reviewAbort.abort(new Error("review_interrupted_for_steering"));
        return {
          status: "acknowledged",
          message: "Review interruption requested; steering will be applied in the next executor turn before review restarts.",
        };
      },
      interrupt: async () => ({
        status: "blocked",
        message: "Use the task interrupt action to stop the complete lifecycle, including its active review.",
      }),
    });

    // Pin the immutable per-cycle review alias before any reviewer runs. The
    // alias proves the candidate's tree/base/wave/task identity and is
    // create-once: re-pinning the same commit is idempotent, mutation fails closed.
    let candidateRef: string;
    try {
      candidateRef = await pinReviewCycleCandidate(capture, taskId, cycle, {
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
      });
    } catch (error) {
      const result = await this.scope.publishPinFailure(error);
      publishControl(undefined);
      await flushSteering();
      return { kind: "failure_published", result };
    }

    let announced = false;
    let staged: StagedReview;
    try {
      staged = {
        kind: "output",
        output: await request.review({
          candidateRef,
          signal: reviewSignal,
          onReady: () => {
            if (announced) return;
            announced = true;
            report({ message: `review cycle ${cycle}`, reviewCycle: cycle, reviewers });
          },
          onMessage: (message) => report({ message, reviewCycle: cycle, reviewers }),
          onEvidenceWarning: (message) => report({
            message, reviewCycle: cycle,
            reviewEvidenceWarning: { scope: "worktree", method: "tool-only-fallback", message },
          }),
        }),
      };
    } catch (thrown) {
      staged = await this.stageFailure(thrown, { request, cycle, candidateRef, reviewSignal, steeringWins });
    } finally {
      publishControl(undefined);
      await flushSteering();
    }

    // The control is closed: no further steering is accepted, so an
    // acknowledged instruction is never dropped for a verdict or an evidence
    // stop, and cancellation outranks both steering and either of those.
    if (staged.kind === "failure_published") return staged;
    if (steeringWins()) return { kind: "steered", instructions: steering };
    if (signal?.aborted || staged.kind === "interrupted") return { kind: "cancelled" };
    if (staged.kind !== "output") return staged;
    const { output } = staged;
    if (output.result?.error === "aborted") return { kind: "cancelled" };

    // Verify the immutable cycle alias still pins the exact reviewed
    // candidate identity before the verdict is accepted.
    try {
      await verifyReviewCycleIdentity(capture, taskId, candidateRef, {
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
      });
    } catch (error) {
      return { kind: "identity_unverified", error };
    }
    return { kind: "reviewed", cycle, candidateRef, output };
  }

  /** Classify a thrown review while its control is still open. */
  private async stageFailure(thrown: unknown, attempt: {
    request: ReviewAttemptRequest;
    cycle: number;
    candidateRef: string;
    reviewSignal: AbortSignal;
    steeringWins: () => boolean;
  }): Promise<StagedReview> {
    const { signal, report, publishReviewFailure } = this.scope;
    let error = thrown;
    if (thrown instanceof IsolatedReviewEvidenceUnavailable) {
      if (attempt.reviewSignal.aborted) return { kind: "interrupted" };
      try {
        return await this.stageEvidenceStop(thrown, attempt.request, attempt.candidateRef);
      } catch (settleError) {
        error = settleError;
      }
    }
    // Only the review signal's own cancellation reason settles as cancelled;
    // unrelated identity/infrastructure errors still fail closed.
    const cancelled = signal?.aborted === true && Object.is(error, attempt.reviewSignal.reason);
    if (!cancelled && !attempt.steeringWins()) {
      return { kind: "failure_published", result: await publishReviewFailure(error) };
    }
    // Steering continues past an unconfirmed Git cleanup, so that is
    // disclosed here.
    if (isCleanupUnconfirmed(error)) {
      report({ message: `WARNING: ${error.message}`, reviewCycle: attempt.cycle });
    }
    return { kind: "interrupted" };
  }

  /**
   * #803: stage a fallback-Off review-evidence stop. Execution finished and the
   * verified candidate stays retained under its canonical recovery checkpoint,
   * so the stop carries a truthful warning instead of a verdict.
   *
   * The cycle alias and checkpoint are verified again after the failure. Any
   * suspect identity is the ordinary blocking identity failure, never this
   * handled outcome. A Git child that may still be live is thrown to the caller.
   */
  private async stageEvidenceStop(
    unavailable: IsolatedReviewEvidenceUnavailable,
    { candidate, checkpoint }: ReviewAttemptRequest,
    candidateRef: string,
  ): Promise<ReviewEvidenceStop> {
    const { capture, taskId } = this.scope;
    try {
      await verifyReviewCycleIdentity(capture, taskId, candidateRef, {
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
      });
      if (!checkpoint?.verified || checkpoint.commitSha !== candidate.commitSha || checkpoint.treeSha !== candidate.treeSha) {
        throw new Error("Recovery checkpoint does not record the verified candidate.");
      }
      const pinned = (await settleReadOnlyChild(execFileAsync("git", ["rev-parse", "--verify", checkpoint.ref], {
        cwd: capture.repositoryPath, env: { ...process.env, ...GIT_ENV }, timeout: 30_000,
      }))).stdout.trim();
      if (pinned !== candidate.commitSha) throw new Error(`Recovery checkpoint ${checkpoint.ref} does not pin the verified candidate.`);
    } catch (error) {
      if (isCleanupUnconfirmed(error)) throw error;
      return { kind: "identity_unverified", error };
    }
    return {
      kind: "evidence_unavailable",
      warning: `WARNING: Isolated worktree task ${taskId}: review not run. The ${unavailable.subject} could not be acquired (${unavailable.operation}: ${unavailable.reason}) and the snapshot-failure fallback is Off, so no reviewer and no ${TOOLS_ONLY_LABEL} substitute ran. The candidate is unreviewed and will not land. Execution finished; the verified candidate ${candidate.commitSha} is retained at recovery checkpoint ${checkpoint.ref}. The task is paused and recoverable.`,
    };
  }
}

// ── main lifecycle ───────────────────────────────────────────────────────────

/**
 * Run one complete isolated worker review/correction lifecycle.
 *
 * This function:
 * 1. Freezes/validates the subtask reviewer selection (no-op, unreviewed,
 *    when the automatic subtask-review toggle is off — issue #175).
 * 2. Establishes the selected review evidence basis at the wave base.
 * 3. Runs the initial executor turn via runWaveWorker.
 * 4. For a changed candidate with review enabled, verifies its identity and
 *    calls runReview with either its exact patch or retained tool evidence.
 * 5. On needs_changes, resumes the same executor session via resumeWaveWorker with correction feedback.
 * 6. Honors maxCorrectionCycles: only numeric exhaustion reports
 *    `correction_cap`. A completed review that assessed the same reviewed
 *    contribution again stops as `no_progress` (paused/recoverable, never
 *    integration-eligible), and a corrective turn with no file delta stays
 *    reviewable instead of stopping early.
 * 7. On pass, transmits the actual evidence method and resumes once. New
 *    reviewable evidence re-enters review — including an observed outside-root
 *    side effect or a new genuine unknown with an unchanged tree (#754).
 *    Otherwise pins the independently verified landing candidate under
 *    workers/<task-id>; a tool-method pass never certifies the candidate's
 *    exact tree.
 * 8. If subtask review is off, the gate is disabled, or no subtask reviewers
 *    resolve, pins the changed candidate and returns
 *    completed_unreviewed.
 * 9. Writes result.json in the worker artifact root.
 *
 * This function does NOT:
 * - Schedule waves or manage manifests.
 * - Checkpoint parent state.
 * - Remove worktrees or artifacts.
 * - Implement integration or landing.
 */
export async function runWaveWorkerLifecycle(
  input: WaveWorkerLifecycleInput,
): Promise<WaveWorkerLifecycleResult> {
  const artifactDir = resolve(input.artifactDir), startedAt = new Date().toISOString();
  try {
    const result = await runLifecycle(input);
    const live = liveGitSince(artifactDir, startedAt);
    if (!live) return result;
    // A failed save can have replaced the error that named the Git child.
    const error = result.error?.includes(live) ? result.error : [live, result.error].filter(Boolean).join("; then: ");
    return { ...result, cleanupUnconfirmed: true, error };
  } catch (error) {
    throw withLiveGit(artifactDir, startedAt, error);
  }
}

async function runLifecycle(
  input: WaveWorkerLifecycleInput,
): Promise<WaveWorkerLifecycleResult> {
  const {
    taskId,
    task,
    capture,
    worktree,
    artifactDir,
    config,
    scopedModels,
    signal,
  } = input;

  const resolvedArtifactDir = resolve(artifactDir);
  const steeringEvidence = createTaskInstructionEvidenceRecorder(task, resolvedArtifactDir);
  const publishLiveControl = (control: ExecutorLiveControl | undefined): void => {
    input.onLiveControl?.(steeringEvidence.wrap(control));
  };

  // Validate maxCorrectionCycles override as a non-negative integer.
  const initialMaxCorrectionCycles = input.maxCorrectionCycles ?? config.maxCorrectionCycles;
  if (!Number.isInteger(initialMaxCorrectionCycles) || initialMaxCorrectionCycles < 0) {
    const result: WaveWorkerLifecycleResult = {
      status: "review_error",
      taskId,
      title: task.title,
      summary: `Invalid maxCorrectionCycles: ${initialMaxCorrectionCycles}. Must be a non-negative integer.`,
      adapter: "none",
      error: `Invalid maxCorrectionCycles: ${initialMaxCorrectionCycles}`,
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
    };
    return result;
  }

  // Fail fast on an invalid initial subtask selection, but do not retain it.
  // The current /review-settings selection is resolved again when each review
  // cycle actually begins. With subtask review off this does not resolve or
  // block: the unreviewed path never consults the selection.
  try {
    freezeReviewers(config, scopedModels);
  } catch (error) {
    return {
      status: "reviewer_blocked",
      taskId,
      title: task.title,
      summary: error instanceof Error ? error.message : "Reviewer selection blocked.",
      adapter: "none",
      error: error instanceof Error ? error.message : "Reviewer selection blocked.",
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
    };
  }

  // Validate artifact path BEFORE mkdir (same canonical checks as runWaveWorker).
  await validateArtifactPath(resolvedArtifactDir, capture.waveRoot, worktree.worktreeRoot);

  // Ensure artifact dir exists after validation.
  await mkdir(resolvedArtifactDir, { recursive: true });

  // Evidence policy is already pinned at admission. Direct tool-only omits
  // this review-only full-root snapshot, not runWaveWorker's mandatory input
  // construction, normalization, durable checkpoint, or landing verification.
  const evidencePolicy = normalizeWorkerReviewEvidencePolicy(task.reviewEvidencePolicy, "worktree");
  let baseSnapshotFailure: WorktreeReviewSnapshotTimeout | undefined;
  let baseSnapshot: WorkspaceSnapshot | Extract<ReviewBaseline, { kind: "tool" }>;
  if (evidencePolicy.toolOnly) {
    baseSnapshot = toolReviewBaseline(worktree.worktreeRoot, false);
  } else {
    // Cancellation here rejects the lifecycle with the interrupted capture's
    // own AbortError, which the wave reports as an aborted worker.
    let interrupted: Error | undefined;
    try {
      baseSnapshot = await withReviewEvidenceDeadline(config.reviewCaptureTimeoutMs, signal, (captureSignal) =>
        createWorkspaceSnapshot(worktree.worktreeRoot, {
          maxFileBytes: config.maxFileBytes,
          maxSnapshotBytes: config.maxSnapshotBytes,
          signal: captureSignal,
        }).catch((error: unknown) => {
          if (signal?.aborted && error instanceof Error && error.name === "AbortError") interrupted = error;
          throw error;
        }), (cause) => new WorktreeReviewSnapshotTimeout("Isolated worktree review snapshot timed out.", { cause }));
    } catch (error) {
      if (interrupted) throw interrupted;
      if (!(error instanceof WorktreeReviewSnapshotTimeout)) throw error;
      baseSnapshotFailure = error;
      baseSnapshot = toolReviewBaseline(worktree.worktreeRoot, true);
    }
  }
  const { state: reviewState, window } = createWorkerReviewState();
  if ("kind" in baseSnapshot) setReviewWindowCheckpointBaseline(reviewState, baseSnapshot);
  else setReviewWindowBaseline(reviewState, baseSnapshot);
  if (input.initialResult) {
    await restoreObservedToolEvidence(window.evidence, resolvedArtifactDir, worktree.worktreeRoot, {
      required: input.task.reviewEvidencePolicy?.toolOnly === true
        || input.task.reviewEvidencePolicy?.snapshotFailureFallback === true,
    });
  }
  const runEvidenceTurn = async <T>(invoke: () => Promise<T>): Promise<T> => {
    try {
      return await invoke();
    } finally {
      try {
        await captureObservedToolPathAfterStates(window.evidence, worktree.worktreeRoot, {
          maxFileBytes: config.maxFileBytes,
          maxSnapshotBytes: config.maxSnapshotBytes,
        });
      } finally {
        await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
      }
    }
  };

  // ── 3. Run initial executor turn ──
  reportProgress(input, {
    phase: "starting",
    message: "wave worker lifecycle starting",
    artifactDir: resolvedArtifactDir,
  });

  // Authoritative effective assignment: seeded from the pre-existing result
  // (or the caller's lease) and updated after every turn so steering,
  // corrections, and pass confirmation follow the executor that actually
  // served the previous turn — including failover successors.
  let effectiveAssignment = input.initialResult?.effectiveAssignment ?? input.executorAssignment;

  let initialResult: WaveWorkerResult;
  try {
    initialResult = input.initialResult ?? await runEvidenceTurn(() => runWaveWorker({
      ...input,
      evidence: window.evidence,
      onLiveControl: publishLiveControl,
    }));
    effectiveAssignment = initialResult.effectiveAssignment ?? effectiveAssignment;
    await steeringEvidence.flush();
  } catch (error) {
    const result: WaveWorkerLifecycleResult = {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: error instanceof Error ? error.message : "Executor failed.",
      adapter: "none",
      error: error instanceof Error ? error.message : "Executor failed.",
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
    };
    await writeResult(resolvedArtifactDir, result);
    return result;
  }

  // Handle non-completed initial results.
  if (initialResult.status === "no_changes" && !window.evidence.requiresReview) {
    const result: WaveWorkerLifecycleResult = {
      status: "no_changes",
      taskId,
      title: task.title,
      summary: initialResult.summary,
      adapter: initialResult.adapter,
      model: initialResult.model,
      usage: initialResult.usage,
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
    };
    await writeResult(resolvedArtifactDir, result);
    return result;
  }

  if (initialResult.status === "executor_error") {
    const result: WaveWorkerLifecycleResult = {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: initialResult.summary,
      adapter: initialResult.adapter,
      model: initialResult.model,
      usage: initialResult.usage,
      error: initialResult.error,
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
      ...executionMetadata(initialResult),
    };
    await writeResult(resolvedArtifactDir, result);
    return result;
  }

  if (initialResult.status === "timeout") {
    const result: WaveWorkerLifecycleResult = {
      status: "timeout",
      taskId,
      title: task.title,
      summary: initialResult.summary,
      adapter: initialResult.adapter,
      model: initialResult.model,
      usage: initialResult.usage,
      error: initialResult.error,
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
      ...executionMetadata(initialResult),
    };
    await writeResult(resolvedArtifactDir, result);
    return result;
  }

  if (initialResult.status === "cancelled") {
    const result: WaveWorkerLifecycleResult = {
      status: "cancelled",
      taskId,
      title: task.title,
      summary: initialResult.summary,
      adapter: initialResult.adapter,
      model: initialResult.model,
      usage: initialResult.usage,
      error: initialResult.error,
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
      ...executionMetadata(initialResult),
    };
    await writeResult(resolvedArtifactDir, result);
    return result;
  }

  // Executor final responses are authoritative session evidence. Adapters
  // persist them as artifacts, but reviewers cannot inspect runtime artifacts;
  // copy the bounded, redacted text into the worker-local review evidence.
  rememberFinalAssistantSummaryText(window.evidence, initialResult.summary);

  // A transport that could not steer the live command leaves the instruction
  // in the controller's durable queue. Before accepting or reviewing that
  // candidate, claim those instructions and resume the same executor session.
  let candidate = initialResult.candidate!;
  let nextExecutorTurn = (initialResult.lastExecutorTurn ?? 1) + 1;
  // Resume the session under the current assignment. Deliberately not async:
  // callers await the evidence turn's own promise, with no extra hop before
  // their steering flush.
  const resumeExecutorTurn = (priorResult: WaveWorkerResult, feedback: string): Promise<WaveWorkerResult> =>
    runEvidenceTurn(() => resumeWaveWorker({
      taskId,
      task,
      capture,
      worktree,
      artifactDir,
      config,
      evidence: window.evidence,
      sourceRoot: input.sourceRoot,
      sourceRootAliases: input.sourceRootAliases,
      priorResult,
      feedback,
      turn: nextExecutorTurn,
      signal,
      onUpdate: input.onUpdate,
      onLiveControl: publishLiveControl,
      executorAssignment: effectiveAssignment,
      acquireFailover: input.acquireFailover,
      admittedPiCommand: input.admittedPiCommand,
    }));
  // Follow the executor that served the settled turn. Callers advance only
  // after the steering flush succeeds.
  const advanceExecutorTurn = (settled: WaveWorkerResult): void => {
    effectiveAssignment = settled.effectiveAssignment ?? effectiveAssignment;
    nextExecutorTurn = (settled.lastExecutorTurn ?? nextExecutorTurn) + 1;
  };
  for (;;) {
    let deferred: Array<{ instruction: string; instructionId: string }>;
    try {
      deferred = await input.takeDeferredSteering?.() ?? [];
    } catch (error) {
      const result: WaveWorkerLifecycleResult = {
        status: "executor_error",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Could not claim deferred steering.",
        adapter: initialResult.adapter,
        model: initialResult.model,
        error: error instanceof Error ? error.message : "Could not claim deferred steering.",
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }
    if (deferred.length === 0) break;
    for (const item of deferred) {
      await steeringEvidence.record(item.instruction, item.instructionId);
    }
    reportProgress(input, {
      phase: "correcting",
      message: "executor turn settled — applying deferred steering before disposition",
      artifactDir: resolvedArtifactDir,
    });
    const feedback = [
      "The prior executor turn could not accept these newer steering instructions live.",
      "Apply them now before this task is reviewed, accepted, or landed; later instructions take precedence:",
      ...deferred.map((item) => `- [${item.instructionId}] ${item.instruction}`),
      "Finish the revised work and report the replacement result.",
    ].join("\n");
    let steeredResult: WaveWorkerResult;
    try {
      steeredResult = await resumeExecutorTurn(initialResult, feedback);
      await steeringEvidence.flush();
    } catch (error) {
      const result: WaveWorkerLifecycleResult = {
        status: "executor_error",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Deferred steering executor failed.",
        adapter: initialResult.adapter,
        model: initialResult.model,
        error: error instanceof Error ? error.message : "Deferred steering executor failed.",
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }
    advanceExecutorTurn(steeredResult);
    // #754: `requiresReview` is a canonical-evidence fact in either evidence
    // method — a positive write observation (a known write even with
    // unchanged content, or an outside-root write) or an explicit safety
    // requirement, never unknown scope or truncation alone — so it gates a
    // steered no-file turn regardless of method; the in-tree delta is gated
    // separately.
    if (["executor_error", "timeout", "cancelled"].includes(steeredResult.status)
      || (steeredResult.status === "no_changes" && window.evidence.requiresReview !== true)) {
      const status: WaveWorkerLifecycleStatus = steeredResult.status === "executor_error"
        ? "executor_error"
        : steeredResult.status === "timeout"
          ? "timeout"
          : steeredResult.status === "cancelled"
            ? "cancelled"
            : "no_changes";
      const result: WaveWorkerLifecycleResult = {
        status,
        taskId,
        title: task.title,
        summary: steeredResult.summary,
        adapter: steeredResult.adapter,
        model: steeredResult.model,
        error: steeredResult.error,
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
        ...executionMetadata(steeredResult),
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }
    rememberFinalAssistantSummaryText(window.evidence, steeredResult.summary);
    initialResult = steeredResult;
    candidate = steeredResult.candidate!;
  }

  // ── 4. Review or skip ──
  if (!candidate.differsFromBase && !window.evidence.requiresReview) {
    const result: WaveWorkerLifecycleResult = {
      status: "no_changes",
      taskId,
      title: task.title,
      summary: initialResult.summary,
      adapter: initialResult.adapter,
      model: initialResult.model,
      usage: initialResult.usage,
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
    };
    await writeResult(resolvedArtifactDir, result);
    return result;
  }

  // ── 5. Review loop ──
  const reviewCycles: ReviewCycle[] = [];
  // Give reviewers the same isolated task definition that the executor sees.
  // In particular, absolute source-workspace paths (including lexical aliases)
  // must resolve to this worker rather than inviting the reviewer to inspect the
  // untouched source workspace before landing.
  let currentResult: WaveWorkerResult = initialResult;
  let currentCandidate: CandidateCommit = candidate;
  let correctionCount = 0;
  // One transient comparison key for what the previous completed review
  // actually assessed (#538). It is derived from canonical identities, is not
  // a result field or a counter, and is replaced wholesale whenever a fresh
  // review basis is established.
  let lastReviewedBasis: string | undefined;
  // Monotonic executor turn counter was initialized after the first turn and
  // includes any deferred-steering handoff completed before review.
  /** Settle a pin whose Git child may still be live. Any other pin failure is thrown as before. */
  const unconfirmedPin = async (error: unknown): Promise<WaveWorkerLifecycleResult> => {
    if (!isCleanupUnconfirmed(error)) throw error;
    const result: WaveWorkerLifecycleResult = {
      status: "review_error",
      taskId,
      title: task.title,
      summary: error.message,
      adapter: currentResult.adapter,
      model: currentResult.model,
      error: error.message,
      cleanupUnconfirmed: true,
      reviewCycles,
      artifactDir: resolvedArtifactDir,
    };
    await writeFailedResult(resolvedArtifactDir, result, error, "pinning");
    return result;
  };
  const attempts = new ReviewAttempts({
    capture,
    taskId,
    signal,
    publishControl: publishLiveControl,
    flushSteering: steeringEvidence.flush,
    report: (update) => reportProgress(input, { phase: "reviewing", artifactDir: resolvedArtifactDir, ...update }),
    publishPinFailure: unconfirmedPin,
    publishReviewFailure: async (error) => {
      const result: WaveWorkerLifecycleResult = {
        status: "review_error",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Review infrastructure failed.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: error instanceof Error ? error.message : "review_error",
        ...(isCleanupUnconfirmed(error) ? { cleanupUnconfirmed: true as const } : {}),
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeFailedResult(resolvedArtifactDir, result, error, "reviewing");
      return result;
    },
  });

  for (;;) {
    await steeringEvidence.flush();
    let frozen: { frozenConfig: ReviewGateConfig; enabled: boolean };
    try {
      frozen = freezeReviewers(config, scopedModels);
    } catch (error) {
      const result: WaveWorkerLifecycleResult = {
        status: "reviewer_blocked",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Reviewer selection blocked.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: error instanceof Error ? error.message : "Reviewer selection blocked.",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }
    if (!frozen.enabled) {
      let workerRef: string;
      try {
        workerRef = await pinCommit(capture, currentCandidate.commitSha, { type: "worker", taskId }, signal);
      } catch (error) {
        return await unconfirmedPin(error);
      }
      const result: WaveWorkerLifecycleResult = {
        status: "completed_unreviewed",
        taskId,
        title: task.title,
        summary: currentResult.summary,
        adapter: currentResult.adapter,
        model: currentResult.model,
        usage: currentResult.usage,
        acceptedRef: workerRef,
        acceptedCommitSha: currentCandidate.commitSha,
        unreviewed: true,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }
    const maxCorrectionCycles = input.maxCorrectionCycles ?? config.maxCorrectionCycles;
    const reviewTask = rewriteTaskPaths(
      task,
      [input.sourceRoot, ...(input.sourceRootAliases ?? [])],
      worktree.worktreeRoot,
    );
    // Check cancellation before each review.
    if (signal?.aborted) {
      const result: WaveWorkerLifecycleResult = {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "Lifecycle cancelled.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: "Cancelled.",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    const attempt = await attempts.run({
      candidate: currentCandidate,
      checkpoint: currentResult.checkpoint,
      handoffTurn: nextExecutorTurn,
      reviewers: resolveReviewers(frozen.frozenConfig).reviewers.map(reviewerProgressLabel),
      review: (invocation) => runCandidateReviewWithRecovery(
        () => runCandidateReview(
          frozen.frozenConfig,
          reviewTask,
          capture,
          taskId,
          invocation.candidateRef,
          { commitSha: currentCandidate.commitSha, treeSha: currentCandidate.treeSha },
          window,
          window.evidence,
          worktree.worktreeRoot,
          resolvedArtifactDir,
          baseSnapshot,
          baseSnapshotFailure,
          config.maxPatchBytes,
          correctionCount,
          invocation.onReady,
          invocation.signal,
          invocation.onMessage,
          invocation.onEvidenceWarning,
          input.admittedPiCommand,
        ),
        resolvedArtifactDir,
        config,
        invocation.signal,
      ),
    });

    if (attempt.kind === "failure_published") return attempt.result;

    if (attempt.kind === "steered") {
      reportProgress(input, {
        phase: "correcting",
        message: "review interrupted — applying higher-priority steering",
        artifactDir: resolvedArtifactDir,
      });
      const feedback = [
        "The active review was interrupted because the user or orchestrator changed the requested work.",
        "Apply these newer instructions now; they take precedence over the candidate that was being reviewed:",
        ...attempt.instructions.map((item) => `- [${item.instructionId}] ${item.instruction}`),
        "Finish the revised work and report it for a fresh review.",
      ].join("\n");
      let steeredResult: WaveWorkerResult;
      try {
        steeredResult = await resumeExecutorTurn(currentResult, feedback);
        await steeringEvidence.flush();
      } catch (error) {
        const result: WaveWorkerLifecycleResult = {
          status: "executor_error",
          taskId,
          title: task.title,
          summary: error instanceof Error ? error.message : "Steered executor failed.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: error instanceof Error ? error.message : "Steered executor failed.",
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }
      advanceExecutorTurn(steeredResult);
      // #754: same canonical-evidence rule as the deferred-steering gate —
      // positive write observations (including outside-only writes) reach a
      // reviewer even when the steered turn leaves no in-tree delta in either
      // evidence method.
      if (["executor_error", "timeout", "cancelled"].includes(steeredResult.status)
        || (steeredResult.status === "no_changes" && window.evidence.requiresReview !== true)) {
        // A steered turn with no file delta is the canonical no-file outcome,
        // never a correction-budget claim (#538).
        const status: WaveWorkerLifecycleStatus = steeredResult.status === "no_changes"
          ? "no_changes"
          : steeredResult.status === "executor_error"
            ? "executor_error"
            : steeredResult.status === "timeout"
              ? "timeout"
              : "cancelled";
        const result: WaveWorkerLifecycleResult = {
          status,
          taskId,
          title: task.title,
          summary: steeredResult.status === "no_changes"
            ? "Steering produced no candidate changes relative to base."
            : steeredResult.summary,
          adapter: steeredResult.adapter,
          model: steeredResult.model,
          error: steeredResult.error,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          ...executionMetadata(steeredResult),
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }
      rememberFinalAssistantSummaryText(window.evidence, steeredResult.summary);
      currentResult = steeredResult;
      currentCandidate = steeredResult.candidate!;
      lastReviewedBasis = undefined;
      continue;
    }

    if (attempt.kind === "cancelled") {
      const result: WaveWorkerLifecycleResult = {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "Review was aborted.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: "aborted",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    // #803: the existing stopped/recoverable `review_error` status
    // (paused_recoverable, never integration-eligible) carries the warning. No
    // accepted/worker ref, review cycle, review record, or reviewer feedback is
    // created, so ordinary landing still requires a completed review.
    if (attempt.kind === "evidence_unavailable") {
      const result: WaveWorkerLifecycleResult = {
        status: "review_error",
        taskId,
        title: task.title,
        summary: attempt.warning,
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: attempt.warning,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    if (attempt.kind === "identity_unverified") {
      const { error } = attempt;
      const result: WaveWorkerLifecycleResult = {
        status: "review_error",
        taskId,
        title: task.title,
        summary: "Review cycle identity could not be verified.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: error instanceof Error ? error.message : "review cycle identity verification failed",
        ...(isCleanupUnconfirmed(error) ? { cleanupUnconfirmed: true as const } : {}),
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeFailedResult(resolvedArtifactDir, result, error, "reviewing");
      return result;
    }

    const { cycle: reviewCycle, candidateRef, output: reviewOutput } = attempt;
    const verdict = reviewOutput.result?.verdict ?? "error";
    const cycle: ReviewCycle = {
      cycle: reviewCycle,
      baseCommit: capture.baseCommit,
      candidateCommit: currentCandidate.commitSha,
      candidateTreeSha: currentCandidate.treeSha,
      candidateRef,
      verdict,
      reviewOutput,
      toolObservationRevision: window.evidence.toolObservationRevision ?? 0,
      externalObservationRevision: window.evidence.externalObservationRevision ?? 0,
      ...(["tool-only", "tool-only-fallback"].includes(reviewOutput.evidenceMethod ?? "") ? { toolReviewIdentity: workerToolReviewIdentity(window.evidence) } : {}),
    };
    reviewCycles.push(cycle);

    // Durable official reviewer evidence for this completed cycle (#50):
    // available to SubtasksInspect during the correction turn and after a
    // restart, before any final task result exists.
    await persistReviewCycleRecord(resolvedArtifactDir, buildReviewCycleRecord({
      taskId,
      waveId: capture.waveId,
      cycle: reviewCycle,
      reviewSequence: reviewOutput.reviewSequence,
      candidate: {
        baseCommit: capture.baseCommit,
        commitSha: currentCandidate.commitSha,
        treeSha: currentCandidate.treeSha,
        ref: candidateRef,
      },
      result: reviewOutput.result,
      reviewerResults: reviewOutput.reviewerResults,
    }));

    // Record reviewer feedback and arm the exchange for serial behavior.
    if (reviewOutput.result) {
      const disposition: import("../state").ReviewFeedbackDisposition =
        verdict === "needs_changes"
          ? "sent_for_correction"
          : verdict === "pass"
            ? "sent_for_observation"
            : "sent_review_error";
      recordReviewerFeedback(reviewState, {
        result: reviewOutput.result,
        reviewerResults: reviewOutput.reviewerResults,
        reviewSequence: reviewOutput.reviewSequence,
        source: "automatic",
        disposition,
        displayLabels: reviewOutput.reviewerDisplayLabels,
      });
      if (reviewOutput.reviewedBaseline) {
        armReviewResponseExchange(reviewState, reviewOutput.reviewedBaseline);
      }
    }

    // Handle review error.
    if (verdict === "error") {
      const result: WaveWorkerLifecycleResult = {
        status: "review_error",
        taskId,
        title: task.title,
        // Without a reviewer result, unavailable evidence names its own cause.
        summary: reviewOutput.result?.summary ?? reviewOutput.evidenceCoverageNotice ?? "Review errored.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: reviewOutput.result?.error ?? reviewOutput.error ?? reviewOutput.evidenceCoverageNotice ?? "review_error",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    // Handle needs_changes.
    if (verdict === "needs_changes") {
      // Check correction cap.
      if (correctionCount >= maxCorrectionCycles) {
        const result: WaveWorkerLifecycleResult = {
          status: "correction_cap",
          taskId,
          title: task.title,
          summary: `Correction cap reached after ${maxCorrectionCycles} cycle(s).`,
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: `Correction cap reached: ${maxCorrectionCycles}`,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }

      // No-progress is measured against what the previous review actually
      // assessed (#538): the reviewed candidate identity (tree or retained
      // observations for the method that ran), the canonical retained
      // observation ledger, and the retained report claim. A repeat of that
      // whole contribution stops the loop as a recoverable no-progress pause;
      // it is never reported as numeric-budget exhaustion, and the configured
      // budget is disclosed as not exhausted. No new retry threshold, backoff,
      // or model policy is introduced.
      const reviewedBasis = reviewedContributionBasis(window.evidence, currentCandidate, reviewOutput.evidenceMethod);
      if (lastReviewedBasis !== undefined && lastReviewedBasis === reviewedBasis) {
        const result: WaveWorkerLifecycleResult = {
          status: "no_progress",
          taskId,
          title: task.title,
          summary: `No progress: review ${reviewCycle} assessed the same contribution as the previous review (reviewed candidate identity, retained observations, and report claim unchanged) after ${correctionCount} correction(s). Correction budget not exhausted: ${correctionCount}/${maxCorrectionCycles} used.`,
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: "No progress detected.",
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }
      lastReviewedBasis = reviewedBasis;

      // Build complete correction transmission and resume executor.
      const invocationDir = reviewOutput.invocationDir ?? join(resolvedArtifactDir, "invocations");
      const bundleDir = reviewOutput.bundleDir ?? join(resolvedArtifactDir, "review-bundles");
      const feedback = await buildReviewTransmission(
        reviewOutput,
        invocationDir,
        bundleDir,
        window.nextReviewSequence - 1,
        "correction_required",
      );
      correctionCount++;

      reportProgress(input, {
        phase: "correcting",
        message: `correction ${correctionCount}/${maxCorrectionCycles}`,
        artifactDir: resolvedArtifactDir,
      });

      // Check cancellation before resume.
      if (signal?.aborted) {
        const result: WaveWorkerLifecycleResult = {
          status: "cancelled",
          taskId,
          title: task.title,
          summary: "Lifecycle cancelled during correction.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: "Cancelled.",
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }

      let correctionResult: WaveWorkerResult;
      try {
        correctionResult = await resumeExecutorTurn(currentResult, feedback);
        await steeringEvidence.flush();
      } catch (error) {
        const result: WaveWorkerLifecycleResult = {
          status: "executor_error",
          taskId,
          title: task.title,
          summary: error instanceof Error ? error.message : "Correction executor failed.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: error instanceof Error ? error.message : "Correction executor failed.",
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }

      advanceExecutorTurn(correctionResult);

      // Handle correction result.
      if (correctionResult.status === "executor_error") {
        const result: WaveWorkerLifecycleResult = {
          status: "executor_error",
          taskId,
          title: task.title,
          summary: correctionResult.summary,
          adapter: correctionResult.adapter,
          model: correctionResult.model,
          error: correctionResult.error,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          ...executionMetadata(correctionResult),
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }

      if (correctionResult.status === "timeout") {
        const result: WaveWorkerLifecycleResult = {
          status: "timeout",
          taskId,
          title: task.title,
          summary: correctionResult.summary,
          adapter: correctionResult.adapter,
          model: correctionResult.model,
          error: correctionResult.error,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          ...executionMetadata(correctionResult),
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }

      if (correctionResult.status === "cancelled") {
        const result: WaveWorkerLifecycleResult = {
          status: "cancelled",
          taskId,
          title: task.title,
          summary: correctionResult.summary,
          adapter: correctionResult.adapter,
          model: correctionResult.model,
          error: correctionResult.error,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          ...executionMetadata(correctionResult),
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }

      // A corrective turn with no file delta is NOT terminal (#538): a revised
      // report, new verification observations, or a refreshed external
      // deliverable can satisfy a finding without touching the candidate tree.
      // Keep its summary as the retained report claim, verify its normalized
      // candidate normally, and review the replacement even when the tree is
      // unchanged; the reviewed-basis check above stops a genuine repeat only
      // after an actual review.

      // Normalize the replacement candidate and continue review loop.
      rememberFinalAssistantSummaryText(window.evidence, correctionResult.summary);
      currentResult = correctionResult;
      currentCandidate = correctionResult.candidate!;
      continue;
    }

    // ── 6. Pass: transmit for observation, resume once ──
    const passedCommitSha = currentCandidate.commitSha;
    const passedTreeSha = currentCandidate.treeSha;
    // #754: the canonical positive-write revision as of this verified pass. Any
    // positive write during the confirmation turn — in-tree or outside-only,
    // even with unchanged content and past the bounded ledger — moves this and
    // must re-enter review in both evidence methods. Reads, unknown commands,
    // unknown tools and truncation or incomplete evidence alone never move it.
    const passedExternalRevision = window.evidence.externalObservationRevision ?? 0;
    const toolMethod = reviewOutput.evidenceMethod === "tool-only" || reviewOutput.evidenceMethod === "tool-only-fallback";

    reportProgress(input, {
      phase: "confirming",
      message: "review passed — confirming unchanged tree",
      artifactDir: resolvedArtifactDir,
    });

    // Check cancellation before pass observation.
    if (signal?.aborted) {
      const result: WaveWorkerLifecycleResult = {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "Lifecycle cancelled during pass confirmation.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: "Cancelled.",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    // Build complete pass transmission.
    const passInvocationDir = reviewOutput.invocationDir ?? join(resolvedArtifactDir, "invocations");
    const passBundleDir = reviewOutput.bundleDir ?? join(resolvedArtifactDir, "review-bundles");
    const passFeedback = await buildReviewTransmission(
      reviewOutput,
      passInvocationDir,
      passBundleDir,
      window.nextReviewSequence - 1,
      "passed",
    );

    let confirmResult: WaveWorkerResult;
    try {
      confirmResult = await resumeExecutorTurn(currentResult, passFeedback);
      await steeringEvidence.flush();
    } catch (error) {
      // Confirmation executor threw — return executor_error without pinning.
      const result: WaveWorkerLifecycleResult = {
        status: "executor_error",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Confirmation executor failed.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: error instanceof Error ? error.message : "Confirmation executor failed.",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    advanceExecutorTurn(confirmResult);

    // Handle confirmation result.
    if (confirmResult.status === "cancelled") {
      const result: WaveWorkerLifecycleResult = {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "Lifecycle cancelled during pass confirmation.",
        adapter: confirmResult.adapter,
        model: confirmResult.model,
        error: "Cancelled.",
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        ...executionMetadata(confirmResult),
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    if (confirmResult.status === "executor_error") {
      // Confirmation executor failed — return executor_error without pinning.
      const result: WaveWorkerLifecycleResult = {
        status: "executor_error",
        taskId,
        title: task.title,
        summary: confirmResult.summary,
        adapter: confirmResult.adapter,
        model: confirmResult.model,
        error: confirmResult.error,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        ...executionMetadata(confirmResult),
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    if (confirmResult.status === "timeout") {
      const result: WaveWorkerLifecycleResult = {
        status: "timeout",
        taskId,
        title: task.title,
        summary: confirmResult.summary,
        adapter: confirmResult.adapter,
        model: confirmResult.model,
        error: confirmResult.error,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        ...executionMetadata(confirmResult),
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    // #754: short-circuit to no_changes only while the canonical
    // positive-write revision still matches the passing one. A new positive
    // write during this confirmation falls through instead,
    // so the unchanged-tree/moved-revision branch re-enters review — the
    // candidate is set even for a no-delta turn, and no-delta acceptance
    // still never pins a landing ref.
    if (confirmResult.status === "no_changes" && !toolMethod
      && (window.evidence.externalObservationRevision ?? 0) === passedExternalRevision) {
      // Confirmation reverted all changes — return no_changes without pinning.
      const result: WaveWorkerLifecycleResult = {
        status: "no_changes",
        taskId,
        title: task.title,
        summary: "Confirmation produced no changes relative to base.",
        adapter: confirmResult.adapter,
        model: confirmResult.model,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    rememberFinalAssistantSummaryText(window.evidence, confirmResult.summary);
    const confirmCandidate = confirmResult.candidate!;

    // Snapshot verdicts certify a tree. Tool-method verdicts certify only
    // the retained observed evidence, independently of the normalized landing
    // candidate. One shared positive-write decision (#754) re-arms either
    // method: a moved positive-write revision re-enters review even with an
    // unchanged tree, so a known same-content rewrite or an outside-only write
    // reaches a reviewer. A snapshot pass additionally re-arms on any real tree
    // change, whatever the calls were. Under the tool method, reads, unknown
    // commands, unknown tools, REPORT-only changes, truncation, and recaptured
    // after-states moved by non-positive activity stay quiet; the landing
    // candidate is still independently verified below and disclosed as not
    // exact-snapshot certified.
    if ((window.evidence.externalObservationRevision ?? 0) === passedExternalRevision
      && (toolMethod || confirmCandidate.treeSha === passedTreeSha)) {
      // The pass is tied to the exact immutable cycle candidate/tree: the
      // cycle alias must still pin the passed commit before acceptance.
      const passedCycle = reviewCycles[reviewCycles.length - 1];
      if (!passedCycle || passedCycle.candidateRef !== candidateRef) {
        const result: WaveWorkerLifecycleResult = {
          status: "review_error",
          taskId,
          title: task.title,
          summary: "The passing review cycle could not be identified for acceptance.",
          adapter: confirmResult.adapter,
          model: confirmResult.model,
          error: "pass cycle identity missing",
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeResult(resolvedArtifactDir, result);
        return result;
      }
      try {
        await verifyReviewCycleIdentity(capture, taskId, passedCycle.candidateRef, {
          commitSha: passedCommitSha,
          treeSha: passedTreeSha,
        });
      } catch (error) {
        const result: WaveWorkerLifecycleResult = {
          status: "review_error",
          taskId,
          title: task.title,
          summary: "The passing review cycle alias no longer pins the passed candidate.",
          adapter: confirmResult.adapter,
          model: confirmResult.model,
          error: error instanceof Error ? error.message : "pass cycle identity verification failed",
          ...(isCleanupUnconfirmed(error) ? { cleanupUnconfirmed: true as const } : {}),
          reviewCycles,
          artifactDir: resolvedArtifactDir,
        };
        await writeFailedResult(resolvedArtifactDir, result, error, "finalizing");
        return result;
      }
      // A tool verdict is never promoted to exact-snapshot approval of a
      // newer tree. Independently verify the actual normalized candidate and
      // its durable ref before restoring/pinning the landing identity.
      const acceptedCandidate = toolMethod ? confirmCandidate : currentCandidate;
      let workerRef: string;
      try {
        await verifyCandidateCommitIdentity(capture.repositoryPath, {
          commitSha: acceptedCandidate.commitSha, treeSha: acceptedCandidate.treeSha,
          baseCommit: capture.baseCommit, lineage: waveLineageOf(capture), taskId,
        });
        const durableSha = (await settleReadOnlyChild(execFileAsync("git", ["rev-parse", "--verify", acceptedCandidate.candidateRef], {
          cwd: capture.repositoryPath, env: { ...process.env, ...GIT_ENV }, timeout: 30_000,
        }))).stdout.trim();
        if (durableSha !== acceptedCandidate.commitSha) throw new Error("Confirmation candidate durable ref identity mismatch.");
        signal?.throwIfAborted();
        await gitResetHard(worktree.worktreeRoot, acceptedCandidate.commitSha);
        workerRef = await pinCommit(capture, acceptedCandidate.commitSha, { type: "worker", taskId }, signal);
      } catch (error) {
        // Finalization failures never activate fallback or accept a candidate.
        // Publish the blocking outcome with any earlier actual-use warnings.
        const result: WaveWorkerLifecycleResult = {
          status: signal?.aborted ? "cancelled" : "review_error", taskId, title: task.title,
          summary: "Landing candidate identity/finalization refused.", adapter: confirmResult.adapter,
          model: confirmResult.model, error: error instanceof Error ? error.message : "candidate finalization failed",
          ...(isCleanupUnconfirmed(error) ? { cleanupUnconfirmed: true as const } : {}),
          reviewCycles, artifactDir: resolvedArtifactDir,
        };
        await writeFailedResult(resolvedArtifactDir, result, error, "finalizing");
        return result;
      }
      const partialReviewerFailure = hasPartialReviewerFailure(reviewOutput.reviewerResults);
      const acceptedWithWarnings = partialReviewerFailure || reviewOutput.evidenceMethod === "tool-only-fallback";
      const result: WaveWorkerLifecycleResult = {
        status: acceptedWithWarnings ? "accepted_with_warnings" : "accepted",
        taskId,
        title: task.title,
        summary: toolMethod
          ? `Review passed on retained observed-tool evidence and confirmed no new observed changes. The independently verified landing candidate is not exact-snapshot certified.${partialReviewerFailure ? " Reviewer infrastructure warnings remain in the full review report." : ""}`
          : acceptedWithWarnings
            ? "Review passed and confirmed unchanged, with reviewer infrastructure warnings."
            : "Review passed and confirmed unchanged.",
        adapter: confirmResult.adapter,
        model: confirmResult.model,
        usage: confirmResult.usage,
        acceptedRef: workerRef,
        acceptedCommitSha: acceptedCandidate.commitSha,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
      };
      await writeResult(resolvedArtifactDir, result);
      return result;
    }

    // The positive-write revision or the reviewed tree changed. A bounded
    // ledger can retain no new exchange events even though the canonical
    // revision proves a new positive write past overflow. This is an actual
    // new assessment, not an unchanged pass response.
    // Keep its causal review metadata and all retained evidence; do not invent
    // an event or change candidate verification to force the shared gate.
    const activeExchange = window.activeExchange;
    if (toolMethod && activeExchange
      && (activeExchange.reviewResponseMode === "observation" || activeExchange.reviewResponseMode === "deferred")
      && evidenceEventsSince(window.evidence, activeExchange.evidenceEventStart).length === 0) {
      delete activeExchange.reviewResponseMode;
    }
    currentResult = confirmResult;
    currentCandidate = confirmCandidate;
    lastReviewedBasis = undefined; // a new assessment starts a fresh reviewed basis
    continue;
  }
}
