import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { executorAgentFingerprint, executorSelectionKey, resolveReviewers, type ReviewGateConfig } from "../../config";
import { runReview, type ReviewRunOutput } from "../../review";
import { hasPartialReviewerFailure } from "../../review-report";
import { createEvidenceState, rememberFinalAssistantSummaryText, recordReviewEvidenceNote } from "../../evidence";
import { ReviewEvidenceCaptureFailure, evidenceMethodNotice, TOOL_ONLY_HISTORY_NOTICE, TOOLS_ONLY_LABEL, type ReviewEvidenceMethod } from "../../review-evidence";
import { ReviewCaptureTimeoutError } from "../../review-capture-deadline";
import { normalizeWorkerReviewEvidencePolicy } from "../review-evidence-policy";
import type { ExecutorPoolAssignment } from "../executor-pool";
import { readOperationRecord } from "../operation-record";
import type { ExecutorSession, SubtaskProgressUpdate } from "../types";
import {
  buildReviewTransmission,
  createWorkerReviewState,
  freezeReviewers,
  reviewerProgressLabel,
  runCandidateReviewWithRecovery,
} from "../wave-worker-lifecycle";
import {
  computeInPlaceAttribution,
  createInPlaceBaseline,
  createInPlaceToolBasis,
  inPlaceDeltaEntries,
  inPlaceToolIdentity,
  inPlaceDeltaIdentity,
  inPlaceUnknownEvidenceMark,
  type InPlaceBaseline,
  type InPlaceBasis,
  type InPlaceAttribution,
} from "./basis";
import { INPLACE_BASELINE_FILE, loadInPlaceBasis, persistInPlaceBasis, loadInPlaceBaseline, persistInPlaceBaseline } from "./baseline-store";
import type { InPlaceLifecycleInput, InPlaceLifecycleResult, InPlaceLifecycleStatus, InPlaceReviewCycle, InPlaceWorkerResult } from "./contracts";
import { ensureArtifactDir } from "./containment";
import { runInplaceTurnWorker } from "./adapter-workflow";
import { OBSERVED_TOOL_EVIDENCE_FILE, persistObservedToolEvidence, restoreObservedToolEvidence } from "../observed-evidence";
import { buildInPlaceReviewRequest } from "./prompts";
import {
  buildInPlaceReviewCycleRecord,
  INPLACE_REVIEW_ACTIVITY_FILE,
  loadInPlaceReviewActivity,
  nextInPlaceReviewCycle,
  persistInPlaceReviewActivity,
  persistInPlaceReviewCycleRecord,
  type InPlaceReviewActivity,
} from "./review-records";
import { settleInPlace as settleResult } from "./settlement";
import {
  describeInPlaceEvidenceFailure,
  inPlaceFallbackWarning,
  inPlaceReviewDisabledWarning,
  INPLACE_COMPARISON_FALLBACK_COVERAGE,
  INPLACE_LAUNCH_FALLBACK_COVERAGE,
  INPLACE_NO_LAUNCH_SNAPSHOT_REASON,
  INPLACE_RECOVERY_FALLBACK_COVERAGE,
  InPlaceSnapshotComparisonFailure,
  isInPlaceLiveEvidenceFailure,
  type InPlaceReviewEvidenceUnavailable,
} from "./evidence-failure";

function reportLifecycleProgress(input: InPlaceLifecycleInput, update: Omit<SubtaskProgressUpdate, "subtaskId">): void {
  input.onUpdate?.({ subtaskId: input.taskId, ...update });
}

/**
 * #1337: read-only, whether a continuation could restore this task's launch
 * basis and tool evidence. Both are required once a turn has started, but the
 * evidence is saved only when that turn ends.
 */
export async function inPlaceWorkerCanResume(
  taskId: string,
  artifactDir: string,
  workspaceRoot: string,
  policy: InPlaceLifecycleInput["task"]["reviewEvidencePolicy"],
): Promise<boolean> {
  const exists = async (name: string): Promise<boolean> => {
    try { await stat(join(artifactDir, name)); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  };
  try {
    const turnStarted = await exists(INPLACE_REVIEW_ACTIVITY_FILE);
    if (!await exists(INPLACE_BASELINE_FILE)) return !turnStarted && !await exists(OBSERVED_TOOL_EVIDENCE_FILE);
    const { mode } = await loadInPlaceBasis(taskId, artifactDir, workspaceRoot);
    await restoreObservedToolEvidence(createEvidenceState(), artifactDir, workspaceRoot, {
      required: turnStarted || policy?.toolOnly === true || policy?.snapshotFailureFallback === true || mode === "tool",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * #253: recover retained continuation context from the durable operation
 * record when no stored task result exists. A terminal publication failure
 * (or any interruption between dispatch and settlement) leaves the executor's
 * session and turn numbers only in that record. The existing selection/
 * fingerprint compatibility checks decide whether the retained session is
 * resumable against the current assignment; anything unverifiable falls to a
 * disclosed fresh session. A missing or identity-mismatched record means no
 * prior execution is verifiable — the caller's fresh-dispatch path applies.
 * Dispatch-time protections (identity, failed_critical) stay in the turn
 * worker; this read only recovers context.
 */
type InPlaceContinuationRecovery = {
  session?: ExecutorSession;
  lastExecutorTurn: number;
  disclosure?: string;
  /**
   * True when the durable operation record retains evidence that an executor
   * already ran for this task (attempts or a recorded session). A missing
   * baseline is proof of first dispatch only when this is false; after
   * recorded execution it must fail closed instead of re-baselining over an
   * already-modified workspace.
   */
  hadPriorExecution: boolean;
};

async function recoverInPlaceContinuationContext(input: {
  taskId: string;
  artifactDir: string;
  config: ReviewGateConfig;
  assignment?: ExecutorPoolAssignment;
}): Promise<InPlaceContinuationRecovery> {
  const record = await readOperationRecord(join(input.artifactDir, "operation.json")).catch(() => undefined);
  if (!record || record.taskId !== input.taskId || resolve(record.artifactDir) !== resolve(input.artifactDir)) {
    return { lastExecutorTurn: 0, hadPriorExecution: false };
  }
  // Malformed attempt entries (no numeric turn) contribute nothing: the
  // monotonic floor stays 0 and the next dispatch re-derives from what is
  // verifiable rather than a NaN turn.
  const lastExecutorTurn = record.attempts.reduce((max, attempt) => Math.max(max, typeof attempt.turn === "number" ? attempt.turn : 0), 0);
  const hadPriorExecution = record.attempts.length > 0 || Boolean(record.session);
  if (!record.session || !input.assignment) return { lastExecutorTurn, hadPriorExecution };
  // Reuse the wave-worker session compatibility checks. This must precede
  // beginInPlaceAssignment, which overwrites the record's selection and
  // fingerprint with the current assignment at dispatch.
  const priorSelection = record.executorSelection;
  const selectionChanged = priorSelection !== undefined
    && executorSelectionKey(priorSelection) !== executorSelectionKey(input.assignment.entry.selection);
  const selectionUnrecorded = priorSelection === undefined;
  const resolutionDrifted = !selectionChanged && !selectionUnrecorded
    && priorSelection!.source === "external"
    && (record.executorAgentFingerprint ?? "") !== executorAgentFingerprint(input.config, input.assignment.entry.selection);
  if (!selectionChanged && !selectionUnrecorded && !resolutionDrifted) {
    return { session: record.session, lastExecutorTurn, hadPriorExecution };
  }
  const disclosure = selectionChanged
    ? "the current executor assignment differs from the one that created the retained session; starting a new session in the same workspace"
    : selectionUnrecorded
      ? "the prior executor assignment is not durably recorded, so the retained session cannot be verified against the current assignment; starting a new session in the same workspace"
      : "the recorded executor agent no longer resolves to the adapter and model that created the previous session; starting a new session in the same workspace";
  return { lastExecutorTurn, disclosure, hadPriorExecution };
}

// ── main in-place lifecycle ──────────────────────────────────────────────────

/**
 * Run one complete in-place worker review/correction lifecycle (#220).
 *
 * 1. Freezes/validates the subtask reviewer selection (no-op unreviewed path
 *    when the automatic subtask-review toggle is off — issue #175).
 * 2. Captures the launch-time workspace baseline (bounded content snapshot
 *    plus the observed Git HEAD when the root is inside a repository).
 * 3. Runs the initial executor turn directly in the workspace.
 * 4. Computes the recorded workspace delta since launch; an empty in-root
 *    delta settles as no_changes only when no external tool-observed write
 *    evidence requires the own reviewer.
 * 5. Reviews that delta (snapshot scope, truthful attribution) and resumes
 *    the same executor session in the same workspace for correction on
 *    needs_changes, honoring maxCorrectionCycles and no-progress detection.
 * 6. On pass, transmits the pass for observation and resumes once; an
 *    unchanged delta versus the passed cycle settles as reviewed; a changed
 *    delta re-enters review only through the qualifying-activity gate below.
 *
 * Automatic review is only ever narrowed, never widened: when every executor
 * turn since the last completed review ran on a structured tool-event stream,
 * a review (initial, correction, or post-pass) additionally requires new
 * qualifying activity since that review (#754): a positive write observation
 * (a known write even with unchanged content, or an observed outside-root
 * write), or under the snapshot method a real new workspace delta produced in
 * a tool-active turn, whatever the calls were. Reads, unknown commands, unknown
 * tools and truncated or incomplete evidence never qualify by themselves, and
 * the Tools only method stays quiet without a positive write. The same
 * passing-review response is narrower still (#316): only a positive write that
 * reached an observed outside-root target, or whose paired call/result
 * boundaries do not prove every known target unchanged (an actual change or an
 * indeterminate outcome), qualifies; a proven identical rewrite or failed no-op
 * stays quiet, and no delta alone arms there. Workspace changes
 * from idle turns then settle without a new review: unreviewed before any
 * review, unresolved findings after needs_changes, and the earlier pass (with
 * the later delta disclosed as not reviewed) after a pass. Unobserved turns keep the existing
 * eligibility, except that a run-as-binary final pass response is reported as
 * evidence without another review.
 * 7. Writes result.json with the truthful status and attribution data.
 *
 * A verdict never represents a pre-write gate or a rollback: writes already
 * happened where performed, and concurrent third-party changes are never
 * attributed to the worker — reviewers are instructed to disclose uncertain
 * attribution instead.
 */
export async function runInplaceLifecycle(input: InPlaceLifecycleInput): Promise<InPlaceLifecycleResult> {
  const { taskId, task, workspaceRoot, config, scopedModels, signal } = input;
  signal?.throwIfAborted();
  if (!(await stat(workspaceRoot)).isDirectory()) throw new Error("InPlace workspace root is not a directory.");
  const resolvedArtifactDir = await ensureArtifactDir(input.artifactDir, workspaceRoot);
  const evidencePolicy = { ...normalizeWorkerReviewEvidencePolicy(task.reviewEvidencePolicy, "inplace") };
  const { window } = createWorkerReviewState();
  let method: ReviewEvidenceMethod = evidencePolicy.toolOnly ? "tool-only" : "snapshot";
  let coverageNotice: string | undefined;
  /** Actual launch-baseline acquisition failure in THIS run (fallback On). */
  let launchFallback: ReviewEvidenceCaptureFailure | undefined;
  /** Actual launch-baseline acquisition failure in THIS run (fallback Off). */
  let launchReviewDisabled: InPlaceReviewEvidenceUnavailable | undefined;
  /**
   * #803 fallback Off: the current attribution has no snapshot coverage
   * because a live review-evidence-only operation failed (or the launch basis
   * is the review-disabled basis). No reviewer runs while this is set.
   */
  let reviewUnavailable: InPlaceReviewEvidenceUnavailable | undefined;
  let capturedFreshBasis = false;
  const recordInPlaceNotice = (notice: string) => {
    // A missing recovery basis is retryable only before one was established:
    // keep that durable marker out of the rolling display-note eviction.
    const notes = window.evidence.reviewEvidenceNotes;
    const historyIndex = notes?.indexOf(TOOL_ONLY_HISTORY_NOTICE) ?? -1;
    if (historyIndex >= 0) notes!.splice(historyIndex, 1);
    recordReviewEvidenceNote(window.evidence, notice);
    if (historyIndex >= 0) recordReviewEvidenceNote(window.evidence, TOOL_ONLY_HISTORY_NOTICE);
  };
  const deliverWarning = async (warning: string) => {
    recordInPlaceNotice(warning);
    await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
    reportLifecycleProgress(input, { phase: "reviewing", message: warning, artifactDir: resolvedArtifactDir });
    await input.onEvidenceWarning?.(warning);
  };
  const warnFallback = (failure: InPlaceReviewEvidenceUnavailable, coverage: string) =>
    deliverWarning(inPlaceFallbackWarning(taskId, failure, coverage));
  const warnReviewDisabled = (failure: InPlaceReviewEvidenceUnavailable) =>
    deliverWarning(inPlaceReviewDisabledWarning(taskId, failure));
  const captureBasis = async (): Promise<InPlaceBasis> => {
    signal?.throwIfAborted();
    capturedFreshBasis = true;
    if (evidencePolicy.toolOnly) return createInPlaceToolBasis(workspaceRoot);
    try { return await createInPlaceBaseline(workspaceRoot, config, signal); }
    catch (error) {
      // Only the typed acquisition stage is eligible; validation, cancellation
      // and every other failure stay blocking before any executor work.
      if (!isInPlaceLiveEvidenceFailure(error) || signal?.aborted) throw error;
      if (evidencePolicy.snapshotFailureFallback) {
        method = "tool-only-fallback";
        launchFallback = error;
        return createInPlaceToolBasis(workspaceRoot, "fallback");
      }
      launchReviewDisabled = describeInPlaceEvidenceFailure("launch baseline capture", error);
      return createInPlaceToolBasis(workspaceRoot, "review_disabled");
    }
  };
  const warnLaunchFailure = async () => {
    if (launchFallback) await warnFallback(describeInPlaceEvidenceFailure("launch baseline capture", launchFallback), INPLACE_LAUNCH_FALLBACK_COVERAGE);
    else if (launchReviewDisabled) await warnReviewDisabled(launchReviewDisabled);
  };
  const settleInPlace = async (settleInput: InPlaceLifecycleInput, result: InPlaceLifecycleResult) => {
    const unavailable = reviewUnavailable ?? launchReviewDisabled
      ?? (result.baseline.mode === "tool" && result.baseline.reviewDisabled
        ? { operation: "launch baseline capture", reason: INPLACE_NO_LAUNCH_SNAPSHOT_REASON } : undefined);
    return settleResult(settleInput, {
      ...result,
      // A review-disabled settlement had no covering evidence method.
      evidenceMethod: unavailable ? undefined : method,
      evidenceCoverageNotice: unavailable
        ? result.evidenceCoverageNotice ?? "No snapshot coverage for unreviewed work: the snapshot-failure fallback is Off, so no reviewer ran on it and no verdict accepts it."
        : coverageNotice,
      ...(unavailable ? { reviewEvidenceUnavailable: unavailable } : {}),
    });
  };

  // Fail fast on an invalid subtask selection before any baseline is captured.
  try {
    freezeReviewers(config, scopedModels ?? []);
  } catch (error) {
    // A blocked continuation never acquires or publishes a replacement launch
    // basis: the original-basis checks below must decide its retained state.
    if (input.continuation) throw error;
    const blockedBaseline = await captureBasis();
    await persistInPlaceBasis(blockedBaseline, taskId, resolvedArtifactDir);
    if (launchFallback || launchReviewDisabled) await warnLaunchFailure();
    else if (blockedBaseline.mode === "tool") await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
    return await settleInPlace(input, {
      status: "reviewer_blocked",
      taskId,
      title: task.title,
      summary: error instanceof Error ? error.message : "Reviewer selection blocked.",
      adapter: "none",
      error: error instanceof Error ? error.message : "Reviewer selection blocked.",
      workspaceRoot,
      baseline: blockedBaseline,
      changedSinceLaunch: [],
      reviewCycles: [],
      artifactDir: resolvedArtifactDir,
      operationRecord: join(resolvedArtifactDir, "operation.json"),
    });
  }

  reportLifecycleProgress(input, {
    phase: "starting",
    message: "in-place worker lifecycle starting",
    artifactDir: resolvedArtifactDir,
  });

  // #220 pass-1 correction: the launch baseline is durable and restored, never
  // re-captured per lifecycle invocation. A fresh dispatch (or a direct
  // lifecycle use) captures and persists the basis before the executor runs;
  // a continuation with a prior turn must load and verify the original basis
  // and fails closed when that is impossible — writes made before a pause
  // remain part of the original attribution window instead of silently
  // becoming the new baseline. A continuation without a stored result still
  // reuses and verifies the retained original basis (#253: terminal
  // publication can fail after the executor ran, leaving no stored result).
  // A missing baseline is proof of first dispatch ONLY when the durable
  // operation record retains no prior execution; after recorded execution it
  // fails closed instead of re-baselining over an already-modified workspace.
  let recoveredContinuation: InPlaceContinuationRecovery | undefined;
  if (input.continuation && !input.initialResult) {
    recoveredContinuation = await recoverInPlaceContinuationContext({
      taskId,
      artifactDir: resolvedArtifactDir,
      config,
      assignment: input.executorAssignment,
    });
  }
  const restoredBaseline = (!input.continuation ? input.baseline : undefined) ?? (
    input.continuation
      ? (input.initialResult || recoveredContinuation?.hadPriorExecution
        ? await loadInPlaceBasis(taskId, resolvedArtifactDir, workspaceRoot)
        : await (async () => {
          let retained: "absent" | "present";
          try {
            await stat(join(resolvedArtifactDir, INPLACE_BASELINE_FILE));
            retained = "present";
          } catch (error) {
            // Only ENOENT is absence; any other read failure fails closed.
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            retained = "absent";
          }
          if (retained === "present") return await loadInPlaceBasis(taskId, resolvedArtifactDir, workspaceRoot);
          // Retained evidence is not a substitute for its missing launch basis,
          // even when no operation/result context survived to prove prior turns.
          // Any surviving observation ledger, review-activity boundary, or
          // terminal result proves earlier work: never capture or dispatch.
          let retainedEvidence = false;
          for (const name of [OBSERVED_TOOL_EVIDENCE_FILE, INPLACE_REVIEW_ACTIVITY_FILE, "result.json", join("snapshot-recovery", INPLACE_BASELINE_FILE)]) {
            try { await stat(join(resolvedArtifactDir, name)); retainedEvidence = true; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          }
          // Durable review-cycle records (published or .unpublished) also prove earlier work.
          if (await nextInPlaceReviewCycle(resolvedArtifactDir) > 1) retainedEvidence = true;
          if (retainedEvidence) throw new Error("In-place continuation refused: persisted launch basis is missing while task evidence remains.");
          const captured = await captureBasis();
          await persistInPlaceBasis(captured, taskId, resolvedArtifactDir);
          return captured;
        })())
      : await (async () => {
        const captured = await captureBasis();
        await persistInPlaceBasis(captured, taskId, resolvedArtifactDir);
        return captured;
      })()
  );
  const baseline = restoredBaseline;
  // A tool-mode basis records WHY no launch snapshot exists. Its origin must
  // match the task's captured policy before any executor or reviewer runs: a
  // fallback basis never authorizes Tools only review under fallback Off, and
  // a review-disabled basis never becomes a Tools only assessment basis.
  if (baseline.mode === "tool") {
    const matches = baseline.fallback ? !evidencePolicy.toolOnly && evidencePolicy.snapshotFailureFallback
      : baseline.reviewDisabled ? !evidencePolicy.toolOnly && !evidencePolicy.snapshotFailureFallback
        : evidencePolicy.toolOnly;
    if (!matches) {
      throw new Error(`In-place continuation refused: the persisted ${baseline.fallback ? "snapshot-failure fallback" : baseline.reviewDisabled ? "review-disabled" : "Tools only"} launch basis does not match the task's captured review-evidence policy.`);
    }
    // A verified retained fallback basis records an actual failed launch baseline
    // capture: every interval until a recovery baseline exists stays a
    // snapshot-failure fallback, across lifecycles.
    if (baseline.fallback) method = "tool-only-fallback";
  } else if (baseline.toolOnlyHistory) {
    // A subsequent-work recovery snapshot covers later work only; in the
    // original launch slot it would silently re-attribute earlier work.
    throw new Error("In-place continuation refused: the launch basis slot holds a subsequent-work recovery snapshot, not the original launch basis.");
  } else if (evidencePolicy.toolOnly) {
    throw new Error("In-place continuation refused: the persisted snapshot launch basis does not match the task's captured Tools only review-evidence policy.");
  } else {
    // A recovery basis only ever follows a no-snapshot launch basis; beside a
    // snapshot launch basis it means the launch slot was replaced.
    try {
      await stat(join(resolvedArtifactDir, "snapshot-recovery", INPLACE_BASELINE_FILE));
      throw new Error("In-place continuation refused: a subsequent-work recovery basis survives beside a snapshot launch basis; the original launch basis cannot be verified.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // The review window exists from the very first turn so corrections, steering
  // evidence, and pass observation share one serial state like execute runs.
  const retainedEvidenceExpected = input.initialResult !== undefined || recoveredContinuation?.hadPriorExecution === true
    || Boolean(input.continuation && !capturedFreshBasis);
  // Once a turn has started, the durable review-activity boundary exists; the
  // retained ledger is then required, never replaced by an empty one that
  // could suppress review against that boundary.
  let activityRetained = false;
  if (retainedEvidenceExpected) {
    try { await stat(join(resolvedArtifactDir, INPLACE_REVIEW_ACTIVITY_FILE)); activityRetained = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  await restoreObservedToolEvidence(window.evidence, resolvedArtifactDir, workspaceRoot, {
    required: retainedEvidenceExpected && (activityRetained
      || evidencePolicy.toolOnly || evidencePolicy.snapshotFailureFallback || baseline.mode === "tool"),
  });
  if (resolve(baseline.workspaceRoot) !== resolve(workspaceRoot)) throw new Error("InPlace evidence basis root mismatch.");
  const reviewDisabledBasis = baseline.mode === "tool" && baseline.reviewDisabled === true;
  await warnLaunchFailure();
  if (reviewDisabledBasis) {
    // Never a Tools only assessment basis and never re-baselined: a recovery
    // snapshot over earlier unreviewed work would be silent re-attribution.
    try {
      await stat(join(resolvedArtifactDir, "snapshot-recovery", INPLACE_BASELINE_FILE));
      throw new Error("In-place continuation refused: a review-disabled launch basis has an unexpected recovery snapshot basis.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
  } else if (evidencePolicy.toolOnly || baseline.mode === "tool") {
    recordInPlaceNotice(`InPlace: ${evidenceMethodNotice(method)}`);
    await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
  }
  let snapshotBasis: InPlaceBaseline | undefined = baseline.mode === "tool" ? undefined : baseline;
  if (baseline.mode === "tool" && !evidencePolicy.toolOnly && !reviewDisabledBasis) {
    try {
      await stat(join(resolvedArtifactDir, "snapshot-recovery", INPLACE_BASELINE_FILE));
      snapshotBasis = await loadInPlaceBaseline(taskId, join(resolvedArtifactDir, "snapshot-recovery"), workspaceRoot);
      if (!snapshotBasis.toolOnlyHistory) throw new Error("InPlace recovery basis lacks earlier tool-history disclosure.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (window.evidence.reviewEvidenceNotes?.includes(TOOL_ONLY_HISTORY_NOTICE)) {
        throw new Error("InPlace recovery snapshot basis is missing; refusing to re-baseline prior work.");
      }
    }
  }
  if (snapshotBasis?.toolOnlyHistory) {
    // A subsequent-work snapshot cannot close the earlier tool-only interval,
    // including an interval whose adapter supplied no structured observations.
    window.evidence.requiresReview = true;
  }
  let effectiveAssignment = input.executorAssignment;
  // Qualifying structured activity is measured from the last completed
  // (pass/needs_changes) review, whose boundary survives pauses durably. A
  // continuation without a verifiable boundary (absent, corrupt, foreign, or
  // written mid-turn/mid-review) is unknown: that uncertainty is disclosed and
  // refuses success, but it is not itself a new qualifying call. Durably
  // recorded qualifying/unobserved activity in a parseable record still arms.
  const restoredActivity = retainedEvidenceExpected ? await loadInPlaceReviewActivity(resolvedArtifactDir, taskId) : undefined;
  const activityKnown = !retainedEvidenceExpected || (restoredActivity !== undefined && !restoredActivity.inFlight);
  let lastReview: InPlaceReviewActivity["lastReview"] = activityKnown ? restoredActivity?.lastReview : undefined;
  let unobservedSinceReview = restoredActivity?.unobservedSinceReview === true;
  let qualifyingSinceReview = restoredActivity?.qualifyingSinceReview === true;
  // #803: durably consumes the first-fallback-assessment exception, including
  // across continuations after a review interrupted before publication.
  let reviewAttempted = restoredActivity?.reviewAttempted === true;
  let passResponseFinal = false;
  // #754: whether any executor turn since the last workspace attribution made
  // a structured tool observation of any kind. Only combined with a real new
  // snapshot delta produced across those turns does it qualify (see
  // `noteSnapshotTurnDelta`); idle turns never qualify on workspace drift.
  let toolActiveSinceAttribution = false;
  // #759: what the final pass-response turn itself reported, for wording only.
  let passResponseTurn: { structured: boolean; toolObservations?: number; reviewableToolObservations?: number } | undefined;
  const saveActivity = (inFlight: boolean) => persistInPlaceReviewActivity(resolvedArtifactDir, {
    version: 1, taskId,
    // Finishing a turn cannot reconstruct a lost boundary: it stays unknown
    // until a completed review in this run supplies a replacement.
    inFlight: inFlight || (!activityKnown && !lastReview),
    unobservedSinceReview, qualifyingSinceReview, ...(lastReview ? { lastReview } : {}),
    ...(reviewAttempted ? { reviewAttempted: true as const } : {}),
  });
  type InPlaceTurnInput = Omit<Parameters<typeof runInplaceTurnWorker>[0], "executorAssignment" | "evidence" | "baseline">;
  const runTurn = async (turnInput: InPlaceTurnInput): Promise<InPlaceWorkerResult> => {
    let result: InPlaceWorkerResult | undefined;
    try {
      await saveActivity(true);
      result = await runInplaceTurnWorker({
        ...turnInput,
        executorAssignment: effectiveAssignment,
        evidence: window.evidence,
        baseline,
      });
      effectiveAssignment = result.effectiveAssignment ?? effectiveAssignment;
      if (result.structuredToolEvents !== true) unobservedSinceReview = true;
      if ((result.qualifyingObservations ?? 0) > 0) qualifyingSinceReview = true;
      if ((result.toolObservations ?? 0) > 0) toolActiveSinceAttribution = true;
      if (result.status === "completed") {
        // #266: record the completed turn's final summary BEFORE this turn's
        // durable evidence checkpoint in the finally block below. Reviewers
        // cannot inspect runtime session artifacts, so every lifecycle branch
        // (initial, continuation, steering, correction, confirmation) shares
        // this one recording point through the normal bounded/redacting
        // evidence channel — including when the recorded workspace delta is
        // empty and the summary is the only deliverable. A checkpoint failure
        // here rejects the turn through the existing persistence-failure
        // error path (fail closed: no review and no successful settlement on
        // a stale checkpoint); it is never converted into a continue.
        rememberFinalAssistantSummaryText(window.evidence, result.summary);
      }
      return result;
    } finally {
      if (!result) unobservedSinceReview = true; // An unsettled turn's activity is unknown.
      await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
      await saveActivity(false);
    }
  };

  let currentResult: InPlaceWorkerResult;
  let lastExecutorTurn: number;
  // #754: the snapshot delta identity observed immediately before this run's
  // first executor turn. A continuation measures it live, never from a stored
  // review identity (earlier idle drift or a tool-method identity would read as
  // a new delta); unavailable capture leaves it undefined so only positive
  // writes qualify. An initial run starts from the launch snapshot.
  let firstTurnDeltaBefore: string | undefined = baseline.mode === "tool" ? undefined : "";
  // #220 pass-1 correction (finding 3): an admitted continuation is the
  // AUTHORITATIVE turn for its dispatch. Any retained prior result is
  // prior-turn context only — even a failed, timed-out, or cancelled one —
  // and is never treated as the continuation's outcome.
  if (input.continuation) {
    const prior = input.initialResult;
    let priorSession = prior?.session;
    let priorTurn = prior?.lastExecutorTurn ?? 0;
    let recoveryDisclosure: string | undefined;
    if (!prior) {
      // #253: absence of a stored result is not proof that no prior execution
      // happened — terminal publication can fail after the executor ran,
      // leaving its session and turn numbers only in the durable operation
      // record. The context was recovered above (before the baseline decision)
      // so the continuation dispatches the next monotonic turn and resumes the
      // retained session while it stays compatible; unverifiable context falls
      // to the disclosed fresh-session path below.
      priorSession = recoveredContinuation?.session;
      priorTurn = recoveredContinuation?.lastExecutorTurn ?? 0;
      recoveryDisclosure = recoveredContinuation?.disclosure;
    }
    if (!priorSession) {
      reportLifecycleProgress(input, {
        phase: "correcting",
        message: recoveryDisclosure ?? "no resumable executor session survived the prior run; dispatching the admitted continuation with a fresh session disclosure",
        artifactDir: resolvedArtifactDir,
      });
    } else if (prior && prior.status !== "completed") {
      reportLifecycleProgress(input, {
        phase: "correcting",
        message: `the retained prior turn ended in ${prior.status}; it is prior-turn context only, and the requested continuation is dispatched now`,
        artifactDir: resolvedArtifactDir,
      });
    }
    firstTurnDeltaBefore = undefined;
    if (baseline.mode !== "tool" && !evidencePolicy.toolOnly && snapshotBasis && !reviewDisabledBasis) {
      try {
        firstTurnDeltaBefore = inPlaceDeltaIdentity(await computeInPlaceAttribution(snapshotBasis, config, signal));
      } catch (error) {
        if (!isInPlaceLiveEvidenceFailure(error) || signal?.aborted) throw error;
        if (error.cause instanceof ReviewCaptureTimeoutError) {
          await deliverWarning(`WARNING: InPlace continuation ${taskId}: ${error.cause.message} The pre-turn workspace delta is unknown; only observed writes can establish new work for this turn.`);
        }
      }
    }
    let resumed: InPlaceWorkerResult;
    try {
      resumed = await runTurn({
        ...input,
        mode: "continuation",
        startingTurn: priorTurn + 1,
        feedback: input.continuation.instructions,
        ...(priorSession ? { priorSession } : {}),
      });
      lastExecutorTurn = resumed.lastExecutorTurn ?? priorTurn + 1;
    } catch (error) {
      return await settleInPlace(input, {
        status: "executor_error",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Continued executor failed.",
        adapter: "none",
        error: error instanceof Error ? error.message : "Continued executor failed.",
        workspaceRoot,
        baseline,
        changedSinceLaunch: [],
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
        operationRecord: join(resolvedArtifactDir, "operation.json"),
        lastExecutorTurn: priorTurn,
        session: priorSession,
      });
    }
    if (resumed.status === "executor_error" && priorSession && !signal?.aborted && !resumed.failoverExhausted) {
      // One bounded fresh-session handoff: the retained session could not be
      // resumed, so the continuation re-runs in the same workspace with the
      // explicit fresh-session disclosure instead of staying bricked on a
      // dead session. Never retried further; failures settle paused.
      reportLifecycleProgress(input, {
        phase: "correcting",
        message: "the retained executor session could not be resumed; retrying once with a fresh session in the same workspace",
        artifactDir: resolvedArtifactDir,
      });
      try {
        const retried = await runTurn({
          ...input,
          mode: "continuation",
          startingTurn: priorTurn + 2,
          feedback: input.continuation.instructions,
          priorSession: undefined,
        });
        if (retried.status !== "completed") {
          if (retried.status === "cancelled" || signal?.aborted) {
            return await settleInPlace(input, {
              status: "cancelled",
              taskId,
              title: task.title,
              summary: retried.summary ?? "Continued in-place worker was cancelled.",
              adapter: retried.adapter,
              model: retried.model,
              usage: retried.usage,
              error: retried.error,
              workspaceRoot,
              baseline,
              changedSinceLaunch: [],
              reviewCycles: [],
              artifactDir: resolvedArtifactDir,
              operationRecord: retried.operationRecord,
              lastExecutorTurn: retried.lastExecutorTurn ?? priorTurn + 2,
              session: retried.session,
            });
          }
          return await settleInPlace(input, {
            status: retried.status === "timeout" ? "timeout" : "executor_error",
            taskId,
            title: task.title,
            summary: retried.summary ?? "Continued in-place worker stopped.",
            adapter: retried.adapter,
            model: retried.model,
            usage: retried.usage,
            error: retried.error,
            workspaceRoot,
            baseline,
            changedSinceLaunch: [],
            reviewCycles: [],
            artifactDir: resolvedArtifactDir,
            operationRecord: retried.operationRecord,
            lastExecutorTurn: retried.lastExecutorTurn ?? priorTurn + 2,
            session: retried.session,
          });
        }
        resumed = retried;
        lastExecutorTurn = retried.lastExecutorTurn ?? priorTurn + 2;
      } catch (error) {
        return await settleInPlace(input, {
          status: "executor_error",
          taskId,
          title: task.title,
          summary: error instanceof Error ? error.message : "Fresh-session continuation failed.",
          adapter: "none",
          error: error instanceof Error ? error.message : "Fresh-session continuation failed.",
          workspaceRoot,
          baseline,
          changedSinceLaunch: [],
          reviewCycles: [],
          artifactDir: resolvedArtifactDir,
          operationRecord: join(resolvedArtifactDir, "operation.json"),
          lastExecutorTurn: priorTurn + 2,
          session: priorSession,
        });
      }
    }
    if (resumed.status !== "completed") {
      if (resumed.status === "cancelled" || signal?.aborted) {
        return await settleInPlace(input, {
          status: "cancelled",
          taskId,
          title: task.title,
          summary: resumed.summary ?? "Continued in-place worker was cancelled.",
          adapter: resumed.adapter,
          model: resumed.model,
          usage: resumed.usage,
          error: resumed.error,
          workspaceRoot,
          baseline,
          changedSinceLaunch: [],
          reviewCycles: [],
          artifactDir: resolvedArtifactDir,
          operationRecord: resumed.operationRecord,
          lastExecutorTurn,
          session: resumed.session,
        });
      }
      return await settleInPlace(input, {
        status: resumed.status === "timeout" ? "timeout" : "executor_error",
        taskId,
        title: task.title,
        summary: resumed.summary ?? "Continued in-place worker stopped.",
        adapter: resumed.adapter,
        model: resumed.model,
        usage: resumed.usage,
        error: resumed.error,
        workspaceRoot,
        baseline,
        changedSinceLaunch: [],
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
        operationRecord: resumed.operationRecord,
        lastExecutorTurn,
        session: resumed.session,
      });
    }
    currentResult = resumed;
  } else {
    if (input.initialResult) {
      // A retained result without continuation instructions has no
      // authoritative turn to run: admitting it as an outcome would
      // misattribute prior work as this run's result (fail closed).
      throw new Error(
        `An initialResult without continuation instructions has no authoritative turn; refusing to relabel prior context as a lifecycle outcome.`,
      );
    }
    try {
      currentResult = await runTurn({ ...input, mode: "initial", startingTurn: 1 });
    } catch (error) {
      return await settleInPlace(input, {
        status: "executor_error",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Executor failed.",
        adapter: "none",
        error: error instanceof Error ? error.message : "Executor failed.",
        workspaceRoot,
        baseline,
        changedSinceLaunch: [],
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
        operationRecord: join(resolvedArtifactDir, "operation.json"),
      });
    }
    lastExecutorTurn = currentResult.lastExecutorTurn ?? 1;
    // Non-completed initial turn: nothing is attributed or reviewed. Writes
    // the worker already performed were NOT rolled back and are disclosed.
    if (currentResult.status !== "completed") {
      if (currentResult.status === "cancelled" || signal?.aborted) {
        return await settleInPlace(input, {
          status: "cancelled",
          taskId,
          title: task.title,
          summary: currentResult.summary ?? "In-place worker was cancelled.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          usage: currentResult.usage,
          error: currentResult.error,
          workspaceRoot,
          baseline,
          changedSinceLaunch: [],
          reviewCycles: [],
          artifactDir: resolvedArtifactDir,
          operationRecord: currentResult.operationRecord,
          lastExecutorTurn,
          session: currentResult.session,
        });
      }
      return await settleInPlace(input, {
        status: currentResult.status === "timeout" ? "timeout" : "executor_error",
        taskId,
        title: task.title,
        summary: currentResult.summary ?? "In-place worker stopped.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        usage: currentResult.usage,
        error: currentResult.error,
        workspaceRoot,
        baseline,
        changedSinceLaunch: [],
        reviewCycles: [],
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }
  }

  // ── review loop over recorded workspace deltas ──
  const reviewCycles: InPlaceReviewCycle[] = [];
  let nextReviewCycle = await nextInPlaceReviewCycle(resolvedArtifactDir);
  let correctionCount = 0;
  let acquisitionFailure: ReviewEvidenceCaptureFailure | undefined;
  const toolAttribution = (): InPlaceAttribution => ({ baseline, changes: [], evidenceMethod: method,
    evidenceCoverageNotice: coverageNotice, toolIdentity: inPlaceToolIdentity(window.evidence) });
  // #754: the snapshot-method delta identity, or undefined when the
  // attribution has no snapshot pair (Tools only, fallback, review disabled).
  const snapshotDeltaIdentity = (current: InPlaceAttribution): string | undefined =>
    inPlaceDeltaEntries(current) === undefined ? undefined : inPlaceDeltaIdentity(current);
  // #754: under the snapshot method a real new workspace delta produced across
  // tool-active turns qualifies independently of the per-observation positive
  // write decision — including a delta made by an unknown command or around a
  // read. Both sides must be snapshot identities; Tools only and fallback
  // attributions stay quiet without a positive write. An idle turn (no tool
  // observation) never qualifies on workspace drift alone. Consumes the turn
  // activity so a later unrelated delta cannot reuse it.
  const noteSnapshotTurnDelta = async (before: string | undefined, current: InPlaceAttribution): Promise<void> => {
    const active = toolActiveSinceAttribution;
    toolActiveSinceAttribution = false;
    if (!active || qualifyingSinceReview || before === undefined) return;
    const after = snapshotDeltaIdentity(current);
    if (after === undefined || after === before) return;
    qualifyingSinceReview = true;
    await saveActivity(false);
  };
  const baselineFor = async (): Promise<InPlaceAttribution> => {
    acquisitionFailure = undefined;
    reviewUnavailable = undefined;
    signal?.throwIfAborted();
    if (evidencePolicy.toolOnly) { method = "tool-only"; return toolAttribution(); }
    if (reviewDisabledBasis) {
      // No launch snapshot exists to compare against, and fallback Off allows
      // no Tools only substitute: this window stays unreviewed. Warn once per
      // run (the launch failure itself already warned in its own run).
      const failure = launchReviewDisabled ?? { operation: "launch baseline capture", reason: INPLACE_NO_LAUNCH_SNAPSHOT_REASON };
      if (!launchReviewDisabled && !window.evidence.reviewEvidenceNotes?.includes(inPlaceReviewDisabledWarning(taskId, failure))) {
        await warnReviewDisabled(failure);
      }
      reviewUnavailable = failure;
      return toolAttribution();
    }
    const operationFor = (error: ReviewEvidenceCaptureFailure) => !snapshotBasis
      ? "subsequent-work recovery snapshot capture"
      : `workspace snapshot ${error instanceof InPlaceSnapshotComparisonFailure ? "comparison with" : "capture for comparison with"} the ${snapshotBasis.toolOnlyHistory ? "subsequent-work recovery" : "launch"} basis after executor turn ${lastExecutorTurn}`;
    try {
      if (!snapshotBasis) {
        const recovered = await createInPlaceBaseline(workspaceRoot, config, signal);
        recovered.toolOnlyHistory = true;
        // Required publication is outside the acquisition-only fallback boundary below.
        snapshotBasis = recovered;
      } else {
        const captured = await computeInPlaceAttribution(snapshotBasis, config, signal);
        method = "snapshot";
        coverageNotice = snapshotBasis.toolOnlyHistory ? TOOL_ONLY_HISTORY_NOTICE : undefined;
        return { ...captured, evidenceMethod: method, evidenceCoverageNotice: coverageNotice };
      }
    } catch (error) {
      // Typed live acquisition only: root/limit validation, identity, durable
      // basis/evidence publication and cancellation never reach this boundary.
      if (!isInPlaceLiveEvidenceFailure(error) || signal?.aborted) throw error;
      const failure = describeInPlaceEvidenceFailure(operationFor(error), error);
      if (!evidencePolicy.snapshotFailureFallback) {
        // Fallback Off: no reviewer and no Tools only substitute. The original
        // durable basis and retained observations stay untouched.
        reviewUnavailable = failure;
        await warnReviewDisabled(failure);
        return toolAttribution();
      }
      acquisitionFailure = error;
      method = "tool-only-fallback";
      coverageNotice = baseline.mode === "tool" ? TOOL_ONLY_HISTORY_NOTICE : undefined;
      await warnFallback(failure, !snapshotBasis || snapshotBasis.toolOnlyHistory ? INPLACE_RECOVERY_FALLBACK_COVERAGE : INPLACE_COMPARISON_FALLBACK_COVERAGE);
      return toolAttribution();
    }
    await persistInPlaceBaseline(snapshotBasis!, taskId, join(resolvedArtifactDir, "snapshot-recovery"));
    coverageNotice = `Launch baseline capture failed; the recovery capture cannot measure the interval that just ended. ${TOOL_ONLY_HISTORY_NOTICE}`;
    window.evidence.requiresReview = true;
    recordReviewEvidenceNote(window.evidence, TOOL_ONLY_HISTORY_NOTICE);
    await persistObservedToolEvidence(window.evidence, resolvedArtifactDir);
    // Only a verified fallback basis can reach first recovery. The new snapshot
    // cannot turn the interval it followed into a snapshot assessment.
    method = "tool-only-fallback";
    return toolAttribution();
  };

  // Attribution so far; refreshed after every executor turn.
  let attribution = await baselineFor();
  await noteSnapshotTurnDelta(firstTurnDeltaBefore, attribution);

  for (;;) {
    // Claim deferred steering that could not reach the completed live turn,
    // exactly like the execute lifecycle: each claimed instruction resumes
    // the executor before review.
    if (input.takeDeferredSteering) {
      const deferred = await input.takeDeferredSteering();
      for (const item of deferred) {
        const deltaBefore = snapshotDeltaIdentity(attribution);
        reportLifecycleProgress(input, {
          phase: "correcting",
          message: `applying deferred steering before review: ${item.instructionId}`,
          artifactDir: resolvedArtifactDir,
        });
        const resumed = await runTurn({
          ...input,
          mode: "continuation",
          startingTurn: lastExecutorTurn + 1,
          feedback: [
            "The prior executor turn could not accept these newer steering instructions live.",
            "Apply them now before this task is reviewed; later instructions take precedence:",
            `- [${item.instructionId}] ${item.instruction}`,
            "Finish the revised work and report the replacement result.",
          ].join("\n"),
          priorSession: currentResult.session,
        });
        lastExecutorTurn = resumed.lastExecutorTurn ?? lastExecutorTurn + 1;
        if (resumed.status !== "completed") {
          const status: InPlaceLifecycleStatus =
            resumed.status === "cancelled" || signal?.aborted ? "cancelled"
              : resumed.status === "timeout" ? "timeout" : "executor_error";
          return await settleInPlace(input, {
            status,
            taskId,
            title: task.title,
            summary: resumed.summary ?? "Deferred-steering executor failed.",
            adapter: resumed.adapter,
            model: resumed.model,
            usage: resumed.usage,
            error: resumed.error,
            workspaceRoot,
            baseline,
            changedSinceLaunch: attribution.changes.map((change) => ({ status: change.status, path: change.path })),
            reviewCycles,
            artifactDir: resolvedArtifactDir,
            operationRecord: resumed.operationRecord,
            lastExecutorTurn,
            session: resumed.session,
          });
        }
        currentResult = resumed;
        passResponseFinal = false; // Newer instructions are new work, not the final pass response.
        attribution = await baselineFor();
        await noteSnapshotTurnDelta(deltaBefore, attribution);
      }
    }

    const changedPaths = attribution.changes.map((change) => ({ status: change.status, path: change.path }));
    const currentDeltaIdentity = inPlaceDeltaIdentity(attribution);
    // #754: `requiresReview` is sticky for the task's evidence window. A flag
    // already set when the last completed review ran was assessed by it; only
    // a flag raised since that boundary, or with new qualifying activity, still
    // forbids an empty-delta no_changes settlement. No new flag or counter.
    const requiresReviewSinceBoundary = window.evidence.requiresReview === true
      && (lastReview?.requiresReview !== true || qualifyingSinceReview);
    if (!passResponseFinal && method === "snapshot" && correctionCount === 0 && changedPaths.length === 0 && !requiresReviewSinceBoundary
      && !snapshotBasis?.toolOnlyHistory && baseline.mode !== "tool" && !reviewUnavailable) {
      // The empty-delta upper bound still invokes no reviewer, but restored
      // unresolved findings are never reported as a successful no_changes.
      // An unverifiable retained boundary (absent, corrupt, or in flight) may
      // hide unresolved findings until a review in this run replaces it.
      const unresolved = lastReview?.verdict === "needs_changes" ? lastReview : undefined;
      const unknownBoundary = !activityKnown && reviewCycles.length === 0;
      return await settleInPlace(input, {
        status: unresolved || unknownBoundary ? "correction_cap" : "no_changes",
        taskId,
        title: task.title,
        summary: unresolved
          ? `The recorded snapshot delta is empty, but the findings of review cycle ${unresolved.cycle} remain unresolved; no review ran on the empty delta.`
          : unknownBoundary
            ? "The recorded snapshot delta is empty, but the retained review-activity boundary cannot be verified; prior findings may remain unresolved. No review ran on the empty delta."
            : currentResult.summary,
        ...(unresolved || unknownBoundary ? {
          error: unresolved
            ? "Review findings unresolved; no review ran on the empty delta."
            : "Retained review-activity boundary is unverifiable; successful completion refused.",
        } : {}),
        adapter: currentResult.adapter,
        model: currentResult.model,
        usage: currentResult.usage,
        workspaceRoot,
        baseline,
        changedSinceLaunch: [],
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    let frozen: { frozenConfig: ReviewGateConfig; enabled: boolean };
    try {
      frozen = freezeReviewers(config, scopedModels ?? []);
    } catch (error) {
      return await settleInPlace(input, {
        status: "reviewer_blocked",
        taskId,
        title: task.title,
        summary: error instanceof Error ? error.message : "Reviewer selection blocked.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: error instanceof Error ? error.message : "Reviewer selection blocked.",
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    // A cancellation delivered while an earlier await was in flight (for example
    // an awaited post-turn evidence warning) is a cancellation, never a completed
    // settlement — including when automatic subtask review is disabled.
    if (signal?.aborted) {
      return await settleInPlace(input, {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "In-place lifecycle cancelled.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: "Cancelled.",
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    if (!frozen.enabled) {
      // Automatic subtask review is off: the writes remain in place with no
      // verdict. Settled as reviewed by nobody, never as "accepted".
      return await settleInPlace(input, {
        status: "unreviewed",
        taskId,
        title: task.title,
        summary: currentResult.summary,
        adapter: currentResult.adapter,
        model: currentResult.model,
        usage: currentResult.usage,
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    if (reviewUnavailable) {
      // #803 fallback Off: no reviewer runs and nothing is accepted. Writes
      // remain in place and settle explicitly unreviewed; an earlier verdict
      // survives only for the interval it reviewed, and unresolved findings
      // stay unresolved. The failure itself never arms or repeats a review.
      const unavailable = reviewUnavailable;
      const unknownBoundary = !activityKnown && reviewCycles.length === 0;
      // A pass reviewed in THIS run keeps its own cycle; it covers nothing later.
      const passedCycle = lastReview?.verdict === "pass"
        ? reviewCycles.find((cycle) => cycle.cycle === lastReview!.cycle && cycle.verdict === "pass")
        : undefined;
      const disclosure = `No review ran: ${unavailable.operation} failed (${unavailable.reason}) and the snapshot-failure fallback is Off; work after ${lastReview ? `review cycle ${lastReview.cycle}` : input.continuation ? "this continuation began" : "launch"} is not reviewed and has no snapshot coverage.`;
      // Never "reviewed": no verdict covers the interval after the failure, so
      // an earlier pass stays only in its own cycle and the task is unreviewed.
      const status: InPlaceLifecycleStatus = lastReview?.verdict === "needs_changes" || unknownBoundary ? "correction_cap" : "unreviewed";
      return await settleInPlace(input, {
        status,
        taskId,
        title: task.title,
        summary: lastReview?.verdict === "needs_changes"
          ? `${currentResult.summary}\n\nThe findings of review cycle ${lastReview.cycle} remain unresolved. ${disclosure}`
          : unknownBoundary
            ? `${currentResult.summary}\n\nThe retained review-activity boundary cannot be verified; prior findings may remain unresolved. ${disclosure}`
            : passedCycle
              ? `${currentResult.summary}\n\nReview cycle ${passedCycle.cycle} passed only the delta it reviewed; later work is unreviewed and not certified by that pass. ${disclosure}`
              : `${currentResult.summary}\n\n${lastReview ? `Review cycle ${lastReview.cycle} passed only an earlier delta in a prior run. ` : ""}${disclosure}`,
        adapter: currentResult.adapter,
        model: currentResult.model,
        usage: currentResult.usage,
        ...(lastReview?.verdict === "needs_changes" ? { error: "Review evidence unavailable with snapshot-failure fallback Off; review findings unresolved." }
          : unknownBoundary ? { error: "Retained review-activity boundary is unverifiable; successful completion refused." } : {}),
        workspaceRoot,
        baseline,
        changedSinceLaunch: [],
        reviewCycles,
        ...(passedCycle ? { evidenceCoverageNotice: `Review cycle ${passedCycle.cycle} passed only the delta it reviewed. No snapshot coverage for later work: the snapshot-failure fallback is Off, so no reviewer ran on it and no verdict accepts it.` } : {}),
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    // #803: an actual snapshot-failure fallback before any completed review
    // boundary is the task's initial assessment and reaches the reviewer even
    // without observations. After a completed (or unverifiable) boundary the
    // failure alone never arms or repeats a review.
    const initialFallbackReview = (acquisitionFailure !== undefined || launchFallback !== undefined)
      // The cycle counter advances before every invocation (including reviews
      // abandoned for steering) and starts above one after any recorded cycle.
      && activityKnown && !lastReview && !reviewAttempted && nextReviewCycle === 1 && !passResponseFinal;
    // Retention/uncertainty flags (a full ledger, clipped inputs) are disclosed
    // but are not new calls: qualifying calls are counted per observation
    // before any ledger discard.
    if (!initialFallbackReview && (passResponseFinal || !unobservedSinceReview) && !qualifyingSinceReview) {
      // Not armed: settle honestly from the last completed review, never as a new verdict.
      const unknownBoundary = !activityKnown && reviewCycles.length === 0;
      const since = lastReview ? `since review cycle ${lastReview.cycle}` : input.continuation ? "in this continuation" : "since launch";
      const reviewedEntries = new Set(lastReview?.identity.split("|") ?? []);
      const currentEntries = inPlaceDeltaEntries(attribution);
      const currentPaths = new Set(changedPaths.map((change) => change.path));
      const unreviewed = [
        ...(currentEntries ?? []).filter((entry) => !reviewedEntries.has(entry.identity)).map((entry) => `${entry.status} ${entry.path}`),
        ...(lastReview && currentEntries ? lastReview.changedSinceLaunch.filter((change) => !currentPaths.has(change.path)).map((change) => `restored ${change.path}`) : []),
      ];
      const scope = currentEntries === undefined
        ? "No whole-root snapshot delta exists under the current evidence method; only observed tool evidence is retained."
        : unreviewed.length === 0
          ? "No workspace delta change was recorded after that point."
          : `Workspace changes recorded after that point were captured but NOT reviewed: ${unreviewed.slice(0, 10).join(", ")}${unreviewed.length > 10 ? ` (+${unreviewed.length - 10} more)` : ""}.`;
      // Only a pass reviewed in THIS run settles as reviewed; an earlier run's
      // pass never certifies a continuation's new instructions.
      const passedCycle = passResponseFinal && lastReview?.verdict === "pass"
        ? reviewCycles.find((cycle) => cycle.cycle === lastReview!.cycle && cycle.verdict === "pass")
        : undefined;
      // #759: a clean final pass-response turn reads as a normal pass. That
      // needs complete tool evidence for the turn — a structured tool-event
      // stream, nothing unobserved since the review, no truncation or
      // fallback — plus either no tool calls at all or only calls without a
      // positive write observation (#754: reads and unclassified calls alike,
      // so the wording never claims they were read-only). Under the snapshot
      // method the whole-root delta must also show no
      // change after the passing cycle, with no overflowed omission ledger.
      // Under the configured Tools only method no workspace delta exists, so
      // the wording keeps an explicit "does not certify the workspace" caveat
      // instead of the unreviewed-work warning. Anything else (recorded
      // unreviewed changes, uncertain or truncated capture, snapshot-failure
      // fallback, other non-qualifying calls) keeps the warning.
      // Wording only: status selection below is unchanged.
      const snapshotEvidenceClean = method === "snapshot" && currentEntries !== undefined && unreviewed.length === 0
        // An overflowed snapshot omission ledger is incomplete capture.
        && attribution.baseline.snapshot?.omissionsTruncated !== true && attribution.snapshotAfter?.omissionsTruncated !== true;
      const toolsOnlyEvidence = method === "tool-only" && evidencePolicy.toolOnly === true && currentEntries === undefined
        && passedCycle?.identity === currentDeltaIdentity;
      const passResponseActivity = passedCycle && passResponseTurn?.structured === true && !unobservedSinceReview
        && acquisitionFailure === undefined && (snapshotEvidenceClean || toolsOnlyEvidence)
        && window.evidence.toolObservationsTruncated !== true
        && passResponseTurn.toolObservations !== undefined && passResponseTurn.reviewableToolObservations !== undefined
        ? passResponseTurn.toolObservations === 0
          ? "no_tool_calls" as const
          : passResponseTurn.reviewableToolObservations === 0 ? "no_write_tool_calls" as const : undefined
        : undefined;
      // #754: qualifying means a positive write observation or, under the
      // snapshot method, a new workspace delta produced in a tool-active turn.
      // #316: within the same passing-review response only a recognized write
      // that is not proven to leave its targets unchanged (or that reached an
      // observed outside-root target) qualifies; no delta alone arms there.
      const driftRule = passResponseFinal
        ? "workspace changes and tool calls without a positive write observation, and positive writes proven to leave every target unchanged, do not arm"
        : method === "snapshot"
        ? "workspace changes from turns without tool activity, and tool calls that left no new workspace delta, do not arm"
        : "filesystem changes or tool calls without a positive write observation do not arm";
      const trigger = passResponseFinal
        ? `No new originating-task captured reviewable activity was observed in the final pass-response turn (known read-only calls do not qualify); ${driftRule} another review.`
        : `No new qualifying structured tool activity was observed ${since} (known read-only calls do not qualify); ${driftRule} automatic InPlace review.`;
      const notArmed = passResponseActivity
        ? `${passResponseActivity === "no_tool_calls"
          ? "The final pass-response turn made no tool calls, so no further review was needed."
          : "The final pass-response turn made tool calls but no observed write (reads and unclassified calls do not qualify for review), so no further review was needed."} ${toolsOnlyEvidence
          ? `Workspace changes are not captured under the ${TOOLS_ONLY_LABEL} evidence method, so this does not certify the workspace. Evidence-method note: tool capture is best effort; missing, unsupported or incomplete observations are not proof that no effects occurred.`
          : `No workspace delta change was recorded after review cycle ${passedCycle!.cycle}. Evidence-method note: tool capture is best effort and is not a whole-root snapshot certification; the recorded delta is bounded by the snapshot policy.`}`
        : `${trigger} ${scope}${passResponseFinal ? " Later unattributed changes are NOT approved by the earlier pass." : ""} Tool capture is best effort: missing, unsupported or incomplete observations are not proof that no effects occurred.`;
      const passWarnings = passedCycle && hasPartialReviewerFailure(passedCycle.reviewOutput.reviewerResults) ? " with reviewer infrastructure warnings" : "";
      return await settleInPlace(input, {
        status: passedCycle ? "reviewed" : lastReview?.verdict === "needs_changes" || unknownBoundary ? "correction_cap" : "unreviewed",
        taskId,
        title: task.title,
        summary: passedCycle && passResponseActivity
          ? `${currentResult.summary}\n\nReview cycle ${passedCycle.cycle} passed${passWarnings}. ${notArmed}`
          : passedCycle
          ? `${currentResult.summary}\n\nReview cycle ${passedCycle.cycle} passed the delta it reviewed${passWarnings}; the current workspace state is not certified by that pass. ${notArmed}`
          : lastReview?.verdict === "needs_changes"
            ? `No progress: the findings of review cycle ${lastReview.cycle} remain unresolved. ${notArmed}`
            : unknownBoundary
              ? `${currentResult.summary}\n\nNo automatic review ran; the retained review-activity boundary cannot be verified; prior findings may remain unresolved. ${notArmed}`
              : `${currentResult.summary}\n\nNo automatic review ran${lastReview ? `; review cycle ${lastReview.cycle} passed only an earlier delta in a prior run` : ""}. ${notArmed}`,
        adapter: currentResult.adapter,
        model: currentResult.model,
        usage: currentResult.usage,
        ...(lastReview?.verdict === "needs_changes" ? { error: "No qualifying correction activity; review findings unresolved." }
          : unknownBoundary ? { error: "Retained review-activity boundary is unverifiable; successful completion refused." } : {}),
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        automaticReviewNotArmed: notArmed,
        ...(passResponseActivity ? { passResponseActivity } : {}),
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    const reviewCycle = nextReviewCycle++;
    reviewAttempted = true;
    await saveActivity(true); // Until this review completes, the boundary is uncertain.
    const reviewerLabels = resolveReviewers(frozen.frozenConfig).reviewers.map(reviewerProgressLabel);
    reportLifecycleProgress(input, {
      phase: "reviewing",
      message: `review cycle ${reviewCycle} over ${method === "snapshot" ? "the recorded workspace delta" : "retained observed-tool evidence"}`,
      artifactDir: resolvedArtifactDir,
      reviewCycle,
      reviewers: reviewerLabels,
    });

    // Review-interruption steers behave exactly like the execute lifecycle:
    // the in-flight review aborts, the executor resumes with the changed
    // request, and the replacement delta is freshly attributed and reviewed.
    const reviewAbort = new AbortController();
    const reviewSteering: Array<{ instruction: string; instructionId: string }> = [];
    const reviewSignal = signal ? AbortSignal.any([signal, reviewAbort.signal]) : reviewAbort.signal;
    input.onLiveControl?.({
      adapter: "review-gate",
      generation: Math.max(1, lastExecutorTurn),
      protocol: "review-to-executor-handoff-v1",
      capabilities: { steer: true, interrupt: false },
      steer: async (instruction: string, instructionId: string) => {
        reviewSteering.push({ instruction, instructionId });
        if (!reviewAbort.signal.aborted) reviewAbort.abort(new Error("review_interrupted_for_steering"));
        return {
          status: "acknowledged" as const,
          message: "Review interruption requested; steering will be applied in the next executor turn before review restarts.",
        };
      },
      interrupt: async () => ({
        status: "blocked" as const,
        message: "Use the task interrupt action to stop the complete task, including its active review.",
      }),
    });

    // The worker owns method selection/acquisition; the shared reviewer must
    // consume that exact basis, never a stale kind from an earlier fallback.
    window.baseline = attribution.snapshotAfter && attribution.baseline.snapshot
      ? { kind: "snapshot", snapshot: attribution.baseline.snapshot }
      : baseline.snapshot ? { kind: "snapshot", snapshot: baseline.snapshot }
        : { kind: "tool", cwd: workspaceRoot, capturedAt: baseline.capturedAt };
    let reviewOutput: ReviewRunOutput;
    try {
      reviewOutput = await runCandidateReviewWithRecovery(
        () => runReview({
          cwd: workspaceRoot,
          request: buildInPlaceReviewRequest(task, attribution, window.evidence),
          before: attribution.snapshotAfter && attribution.baseline.snapshot
            ? attribution.baseline.snapshot
            : baseline.snapshot ?? { kind: "tool", cwd: workspaceRoot, capturedAt: baseline.capturedAt },
          evidencePolicy: method === "tool-only" ? { ...evidencePolicy, toolOnly: true } : evidencePolicy,
          // A verified retained fallback basis records an actual launch capture failure.
          evidenceCaptureFailure: acquisitionFailure
            ?? (method === "tool-only-fallback" && baseline.mode === "tool" && baseline.fallback
              ? launchFallback ?? new ReviewEvidenceCaptureFailure("The retained launch basis records a failed launch baseline capture.")
              : undefined),
          ...(attribution.snapshotAfter && attribution.baseline.snapshot ? { preparedSnapshots: {
            before: attribution.baseline.snapshot, after: attribution.snapshotAfter,
            // This worker already compared exactly this pair; the shared reviewer
            // reuses that validated delta instead of re-comparing the pair.
            changes: attribution.changes,
            toolOnlyHistory: attribution.baseline.toolOnlyHistory,
          } } : {}),
          config: frozen.frozenConfig,
          evidence: window.evidence,
          window,
          correctionAttemptCount: correctionCount,
          capturedPassActivity: passResponseFinal && qualifyingSinceReview,
          signal: reviewSignal,
          admittedPiCommand: input.admittedPiCommand,
          onUpdate: (message: string) => {
            if (message) {
              reportLifecycleProgress(input, {
                phase: "reviewing",
                message,
                artifactDir: resolvedArtifactDir,
                reviewCycle,
                reviewers: reviewerLabels,
              });
            }
          },
        }),
        resolvedArtifactDir,
        config,
        reviewSignal,
      );
      if (coverageNotice && !reviewOutput.evidenceCoverageNotice?.includes(coverageNotice)) {
        reviewOutput.evidenceCoverageNotice = [reviewOutput.evidenceCoverageNotice, coverageNotice].filter(Boolean).join(" ");
      }
    } catch (error) {
      if (reviewSteering.length > 0 && !signal?.aborted) {
        reviewOutput = {
          changed: true,
          changes: [],
          result: { reviewerId: "gate", verdict: "error", summary: "Review interrupted for steering.", findings: [], error: "aborted" },
        };
      } else {
        return await settleInPlace(input, {
          status: "review_error",
          taskId,
          title: task.title,
          summary: error instanceof Error ? error.message : "Review infrastructure failed.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: error instanceof Error ? error.message : "review_error",
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: currentResult.operationRecord,
          lastExecutorTurn,
          session: currentResult.session,
        });
      }
    } finally {
      input.onLiveControl?.(undefined);
    }

    if (reviewSteering.length > 0 && !signal?.aborted) {
      reportLifecycleProgress(input, {
        phase: "correcting",
        message: "review interrupted — applying higher-priority steering",
        artifactDir: resolvedArtifactDir,
      });
      if (signal?.aborted) {
        return await settleInPlace(input, {
          status: "cancelled",
          taskId,
          title: task.title,
          summary: "In-place lifecycle cancelled before applying review-interrupting steering.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: "Cancelled.",
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: currentResult.operationRecord,
          lastExecutorTurn,
          session: currentResult.session,
        });
      }
      const steeredDeltaBefore = snapshotDeltaIdentity(attribution);
      const steered = await runTurn({
        ...input,
        mode: "continuation",
        startingTurn: lastExecutorTurn + 1,
        feedback: [
          "The active review was interrupted because the user or orchestrator changed the requested work.",
          "Apply these newer instructions now; they take precedence over the workspace state that was being reviewed:",
          ...reviewSteering.map((item) => `- [${item.instructionId}] ${item.instruction}`),
          "Finish the revised work in place and report it for a fresh review.",
        ].join("\n"),
        priorSession: currentResult.session,
      });
      lastExecutorTurn = steered.lastExecutorTurn ?? lastExecutorTurn + 1;
      if (steered.status !== "completed") {
        const status: InPlaceLifecycleStatus =
          steered.status === "cancelled" || signal?.aborted ? "cancelled"
            : steered.status === "timeout" ? "timeout" : "executor_error";
        return await settleInPlace(input, {
          status,
          taskId,
          title: task.title,
          summary: steered.summary ?? "Steered executor failed.",
          adapter: steered.adapter,
          model: steered.model,
          usage: steered.usage,
          error: steered.error,
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: steered.operationRecord,
          lastExecutorTurn,
          session: steered.session,
        });
      }
      currentResult = steered;
      passResponseFinal = false;
      attribution = await baselineFor();
      await noteSnapshotTurnDelta(steeredDeltaBefore, attribution);
      continue;
    }

    if (reviewOutput.result?.error === "aborted" || signal?.aborted) {
      return await settleInPlace(input, {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "Review was aborted.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: "aborted",
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    const verdict = reviewOutput.result?.verdict ?? "error";
    const cycle: InPlaceReviewCycle = {
      cycle: reviewCycle,
      externalObservationRevision: window.evidence.externalObservationRevision ?? 0,
      toolObservationRevision: window.evidence.toolObservationRevision ?? 0,
      verdict,
      reviewOutput,
      changedSinceLaunch: attribution.changes,
      identity: currentDeltaIdentity,
    };
    reviewCycles.push(cycle);

    try {
      await persistInPlaceReviewCycleRecord(resolvedArtifactDir, buildInPlaceReviewCycleRecord({
        taskId,
        cycle: reviewCycle,
        reviewSequence: reviewOutput.reviewSequence ?? reviewCycle,
        attribution,
        deltaIdentitySha256: createHash("sha256").update(currentDeltaIdentity).digest("hex"),
        toolObservationRevision: window.evidence.toolObservationRevision ?? 0,
        reviewOutput,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return await settleInPlace(input, {
        status: "review_error",
        taskId,
        title: task.title,
        summary: `Persisting the durable in-place review cycle record failed (review cycle ${reviewCycle}); the review verdict is not trusted for a new cycle. ${message}`,
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: error instanceof Error ? error.message : message,
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    // The boundary advances only after a durably recorded pass/needs_changes;
    // an errored review leaves earlier activity unreviewed.
    if (verdict === "pass" || verdict === "needs_changes") {
      lastReview = { cycle: reviewCycle, verdict, ...inPlaceUnknownEvidenceMark(window.evidence), identity: currentDeltaIdentity, changedSinceLaunch: changedPaths };
      unobservedSinceReview = false;
      qualifyingSinceReview = false;
      passResponseFinal = false;
    }
    await saveActivity(false);

    if (verdict === "error") {
      return await settleInPlace(input, {
        status: "review_error",
        taskId,
        title: task.title,
        summary: reviewOutput.result?.summary ?? "Review errored.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: reviewOutput.result?.error ?? reviewOutput.error ?? "review_error",
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }

    if (verdict === "needs_changes") {
      const maxCorrectionCycles = input.maxCorrectionCycles ?? config.maxCorrectionCycles;
      if (correctionCount >= maxCorrectionCycles) {
        return await settleInPlace(input, {
          status: "correction_cap",
          taskId,
          title: task.title,
          summary: `Correction cap reached after ${maxCorrectionCycles} cycle(s); the workspace keeps the current state with no passing review.`,
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: `Correction cap reached: ${maxCorrectionCycles}`,
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: currentResult.operationRecord,
          lastExecutorTurn,
          session: currentResult.session,
        });
      }
      const priorCycle = reviewCycles[reviewCycles.length - 2];
      if (priorCycle?.identity === currentDeltaIdentity
        && (priorCycle.externalObservationRevision ?? 0) === (window.evidence.externalObservationRevision ?? 0)
        && (priorCycle.toolObservationRevision ?? 0) === (window.evidence.toolObservationRevision ?? 0)) {
        return await settleInPlace(input, {
          status: "correction_cap",
          taskId,
          title: task.title,
          summary: method === "snapshot"
            ? "No progress: the recorded workspace delta is unchanged after correction."
            : "No progress: retained tool evidence has no new observed scope after correction.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: "No progress detected.",
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: currentResult.operationRecord,
          lastExecutorTurn,
          session: currentResult.session,
        });
      }

      correctionCount += 1;
      reportLifecycleProgress(input, {
        phase: "correcting",
        message: `correction ${correctionCount}/${maxCorrectionCycles}`,
        artifactDir: resolvedArtifactDir,
      });
      if (signal?.aborted) {
        return await settleInPlace(input, {
          status: "cancelled",
          taskId,
          title: task.title,
          summary: "In-place lifecycle cancelled during correction.",
          adapter: currentResult.adapter,
          model: currentResult.model,
          error: "Cancelled.",
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: currentResult.operationRecord,
          lastExecutorTurn,
          session: currentResult.session,
        });
      }
      const feedback = await buildReviewTransmission(
        reviewOutput,
        reviewOutput.invocationDir ?? join(resolvedArtifactDir, "invocations"),
        reviewOutput.bundleDir ?? join(resolvedArtifactDir, "review-bundles"),
        window.nextReviewSequence - 1,
        "correction_required",
      );
      const correctedDeltaBefore = snapshotDeltaIdentity(attribution);
      const corrected = await runTurn({
        ...input,
        mode: "continuation",
        startingTurn: lastExecutorTurn + 1,
        feedback,
        priorSession: currentResult.session,
      });
      lastExecutorTurn = corrected.lastExecutorTurn ?? lastExecutorTurn + 1;
      if (corrected.status !== "completed") {
        const status: InPlaceLifecycleStatus =
          corrected.status === "cancelled" || signal?.aborted ? "cancelled"
            : corrected.status === "timeout" ? "timeout" : "executor_error";
        return await settleInPlace(input, {
          status,
          taskId,
          title: task.title,
          summary: corrected.summary ?? "Correction executor failed.",
          adapter: corrected.adapter,
          model: corrected.model,
          usage: corrected.usage,
          error: corrected.error,
          workspaceRoot,
          baseline,
          changedSinceLaunch: changedPaths,
          reviewCycles,
          artifactDir: resolvedArtifactDir,
          operationRecord: corrected.operationRecord,
          lastExecutorTurn,
          session: corrected.session,
        });
      }
      currentResult = corrected;
      attribution = await baselineFor();
      await noteSnapshotTurnDelta(correctedDeltaBefore, attribution);
      continue;
    }

    // ── pass: transmit for observation, resume once (mirrors execute) ──
    reportLifecycleProgress(input, {
      phase: "confirming",
      message: method === "snapshot"
        ? "review passed — observing follow-up activity and later workspace attribution"
        : "review passed — observing follow-up tool evidence",
      artifactDir: resolvedArtifactDir,
    });
    if (signal?.aborted) {
      return await settleInPlace(input, {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: "In-place lifecycle cancelled during pass confirmation.",
        adapter: currentResult.adapter,
        model: currentResult.model,
        error: "Cancelled.",
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: currentResult.operationRecord,
        lastExecutorTurn,
        session: currentResult.session,
      });
    }
    const passedMethod = method;
    const passFeedback = await buildReviewTransmission(
      reviewOutput,
      reviewOutput.invocationDir ?? join(resolvedArtifactDir, "invocations"),
      reviewOutput.bundleDir ?? join(resolvedArtifactDir, "review-bundles"),
      window.nextReviewSequence - 1,
      "passed",
    );
    passResponseFinal = true;
    const confirmDeltaBefore = snapshotDeltaIdentity(attribution);
    const confirmed = await runTurn({
      ...input,
      onLiveControl: (control) => input.onLiveControl?.(control ? {
        ...control,
        interrupt: () => control.interrupt(),
        steer: async (...args) => {
          const acknowledgement = await control.steer(...args);
          if (acknowledgement.status === "acknowledged") passResponseFinal = false;
          return acknowledgement;
        },
      } : undefined),
      mode: "continuation",
      startingTurn: lastExecutorTurn + 1,
      feedback: passFeedback,
      priorSession: currentResult.session,
      // #316 under #754: positive writes in this same passing-review response
      // are judged by their paired boundary outcome while it stays current;
      // acknowledged steering ends the window and restores the ordinary gate.
      passResponse: { isCurrent: () => passResponseFinal },
    });
    lastExecutorTurn = confirmed.lastExecutorTurn ?? lastExecutorTurn + 1;
    if (confirmed.status === "cancelled" || signal?.aborted) {
      return await settleInPlace(input, {
        status: "cancelled",
        taskId,
        title: task.title,
        summary: confirmed.summary ?? "In-place lifecycle cancelled during pass confirmation.",
        adapter: confirmed.adapter,
        model: confirmed.model,
        usage: confirmed.usage,
        error: confirmed.error ?? "Cancelled.",
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: confirmed.operationRecord,
        lastExecutorTurn,
        session: confirmed.session,
      });
    }
    if (confirmed.status !== "completed") {
      return await settleInPlace(input, {
        status: confirmed.status === "timeout" ? "timeout" : "executor_error",
        taskId,
        title: task.title,
        summary: confirmed.summary ?? "Confirmation executor failed.",
        adapter: confirmed.adapter,
        model: confirmed.model,
        usage: confirmed.usage,
        error: confirmed.error,
        workspaceRoot,
        baseline,
        changedSinceLaunch: changedPaths,
        reviewCycles,
        artifactDir: resolvedArtifactDir,
        operationRecord: confirmed.operationRecord,
        lastExecutorTurn,
        session: confirmed.session,
      });
    }
    passResponseTurn = {
      structured: confirmed.structuredToolEvents === true,
      toolObservations: confirmed.toolObservations,
      reviewableToolObservations: confirmed.reviewableToolObservations,
    };
    // #316 under #754: the same-pass response qualifies only through a
    // recognized positive write that reached an observed outside-root target or
    // whose outcome is not proven unchanged (an actual change or an
    // indeterminate outcome). A proven identical rewrite or failed no-op stays
    // quiet, and no delta-only arming applies while the response is current:
    // reads, unknown commands, missing evidence and sibling or process drift
    // never reopen review, idle drift stays disclosure only, and missing hooks
    // cannot reopen snapshot review. Acknowledged steering made the turn new
    // work, so it keeps the ordinary snapshot delta rule.
    const confirmAttribution = passedMethod === "snapshot" ? await baselineFor() : toolAttribution();
    if (passedMethod === "snapshot" && !passResponseFinal) await noteSnapshotTurnDelta(confirmDeltaBefore, confirmAttribution);
    else toolActiveSinceAttribution = false;
    // The workspace changed after the pass: the old pass does not cover the
    // new delta. The loop's qualifying-activity gate decides whether it is
    // reviewed or reported as unreviewed evidence (the review verdict is
    // post-hoc; the writes were already performed either way).
    currentResult = confirmed;
    attribution = passedMethod === "snapshot" || (passResponseFinal && !qualifyingSinceReview) ? confirmAttribution : await baselineFor();
    continue;
  }
}
