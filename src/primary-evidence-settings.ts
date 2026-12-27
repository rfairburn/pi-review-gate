import { randomUUID } from "node:crypto";
import { type ReviewGateConfig } from "./config";
import { createEvidenceState } from "./evidence";
import { captureReviewCheckpoint, releaseReviewCheckpoint } from "./review-checkpoint";
import { primaryEvidencePolicy, evidenceMethodLabel, TOOLS_ONLY_LABEL, WORKSPACE_CHANGES_LABEL, PRIMARY_TOOLS_ONLY_USER_NOTE, latchPrimarySnapshotFallback } from "./review-evidence";
import { clearReviewCheckpointFailure, describeReviewCheckpointFailure, rememberReviewCheckpointFailure, snapshotFallbackWarning, snapshotReviewDisabledWarning } from "./review-checkpoint-failure";
import type { ReviewBaseline, ReviewGateState } from "./state";

/** Shared primary-window transition for Pi and hosted review. Settings
 * application only: menu navigation/cancel never invokes this path. */
export function createPrimaryEvidenceSettings(input: {
  config: ReviewGateConfig; state: ReviewGateState; cwd: () => string;
  persist: () => Promise<void>; warn: (message: string, required?: boolean) => Promise<void>;
  reviewActive?: () => boolean;
  /** Hosted lanes know the prior configured choice from the armed window. */
  previousToolOnly?: boolean;
  reviewClearAvailable?: boolean;
  captureCheckpoint?: typeof captureReviewCheckpoint;
  releaseUnpublished?: (descriptor: Parameters<typeof releaseReviewCheckpoint>[1]) => Promise<void>;
  signal?: AbortSignal;
  ownsWindow?: () => boolean;
}) {
  let applied = input.previousToolOnly ?? primaryEvidencePolicy(input.config).toolOnly;
  let deferredNotice = false;
  let pendingCompletion: { persisted: boolean; warning: string; required?: boolean } | undefined;
  let applyTail: Promise<void> = Promise.resolve();
  const deferForReview = async (): Promise<void> => {
    if (!deferredNotice) await input.warn(`WARNING: Primary evidence method change ${evidenceMethodLabel(applied)} → ${evidenceMethodLabel(primaryEvidencePolicy(input.config).toolOnly)} is pending until the running review settles. That review keeps its current evidence; the change applies before the next Primary run or manual review.`);
    deferredNotice = true;
  };
  const completeTransition = async (): Promise<void> => {
    const pending = pendingCompletion;
    if (!pending) return;
    if (!pending.persisted) {
      await input.persist();
      pending.persisted = true;
    }
    await input.warn(pending.warning, pending.required);
    pendingCompletion = undefined;
  };
  // Releasing an unused settings checkpoint is warning-only: a release failure
  // never blocks the transition or replaces an originating failure.
  const releaseUnused = async (cwd: string, captured: Extract<Awaited<ReturnType<typeof captureReviewCheckpoint>>, { status: "ok" }>, scope: Parameters<typeof releaseReviewCheckpoint>[2]): Promise<void> => {
    if (input.releaseUnpublished) return input.releaseUnpublished(captured.value);
    let failure: string | undefined;
    try {
      const released = await releaseReviewCheckpoint(cwd, captured.value, scope);
      if (released.status !== "ok") failure = describeReviewCheckpointFailure("unused policy baseline release", released);
    } catch (error) {
      failure = describeReviewCheckpointFailure("unused policy baseline release", error);
    }
    if (failure) await input.warn(`WARNING: review gate: ${failure}; the unused snapshot record may remain until session cleanup.`).catch(() => undefined);
  };
  const apply = async (): Promise<void> => {
    // Mutation and completion are distinct: failure here blocks work, but a
    // retry must never discard observations collected after the original reset.
    await completeTransition();
    input.signal?.throwIfAborted();
    if (input.ownsWindow?.() === false) return;
    // Transitions follow the CONFIGURED preference. A session-latched fallback
    // (#465) is not an explicit Tools only selection and never resets evidence.
    const policy = primaryEvidencePolicy(input.config);
    const next = policy.toolOnly;
    if (next === applied) { deferredNotice = false; return; }
    if (input.state.reviewInProgress || input.reviewActive?.()) {
      await deferForReview();
      return;
    }
    const windows = [...new Set([input.state.reviewWindow, input.state.lastQuestionWindow].filter((window) => window !== undefined))];
    const captureCwd = input.cwd();
    const captureScope = { scope: input.state.checkpointScope };
    let baseline: ReviewBaseline | undefined;
    let disableFellBack = false;
    let sessionFallbackRetained = false;
    let disabledFailure: string | undefined;
    let fallbackFailure: string | undefined;
    let noWindowChange = false;
    if (next) baseline = { kind: "tool", cwd: captureCwd, capturedAt: new Date().toISOString() };
    else if (policy.snapshotFailureFallback && input.state.primarySnapshotFallback === true) {
      // Already fell back this session: keep acting as Tools only, never retry capture.
      baseline = { kind: "tool", cwd: captureCwd, capturedAt: new Date().toISOString(), fallback: true };
      sessionFallbackRetained = true;
    } else if (!windows.length) {
      // No window exists: no work needs a new basis, so no record is attempted
      // and nothing is invented. The next fresh prompt captures its own baseline.
      noWindowChange = true;
    } else {
      // Typed handling of this capture only; a rejection is a capture outcome.
      let captured: Awaited<ReturnType<typeof captureReviewCheckpoint>> | { status: "rejected"; error: unknown };
      try {
        captured = await (input.captureCheckpoint ?? captureReviewCheckpoint)(captureCwd, `policy-${randomUUID()}`, {
          ...captureScope, reviewCaptureTimeoutMs: input.config.reviewCaptureTimeoutMs,
          ...(input.signal && { signal: input.signal }),
        });
      } catch (error) {
        captured = { status: "rejected", error };
      }
      // Review ownership can begin while capture yields. Never publish this
      // now-unused basis into the window owned by that invocation.
      const detached = input.ownsWindow?.() === false;
      if (detached || input.signal?.aborted || input.state.reviewInProgress || input.reviewActive?.()) {
        if (captured.status === "ok") await releaseUnused(captureCwd, captured, captureScope);
        input.signal?.throwIfAborted();
        if (detached) return;
        await deferForReview();
        return;
      }
      if (captured.status !== "ok") {
        const detail = describeReviewCheckpointFailure(`Primary ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL} snapshot baseline capture`, captured.status === "rejected" ? captured.error : captured);
        if (policy.snapshotFailureFallback) {
          // Apply the snapshot preference without inventing a pre-work snapshot.
          // Actual fallback, never reset: Tools only applies for the session (#465).
          baseline = { kind: "tool", cwd: captureCwd, capturedAt: new Date().toISOString(), fallback: true };
          disableFellBack = true;
          fallbackFailure = detail;
        } else {
          // Fallback Off: no Tools only substitute and no rebase. Prior
          // observations/history stay as they are, and the queued failure makes
          // the later settlement of these windows skip review.
          disabledFailure = detail;
        }
      } else baseline = { kind: "checkpoint", descriptor: captured.value, cwd: captureCwd, capturedAt: new Date().toISOString(), toolOnlyHistory: true };
    }
    const failure = disabledFailure ?? fallbackFailure;
    for (const window of windows) {
      if (failure) rememberReviewCheckpointFailure(window, failure);
      if (!baseline) continue;
      if (next) {
        // #803: an explicit evidence reset retires the old capture diagnostic,
        // never the window's outstanding findings, history or deliveries.
        clearReviewCheckpointFailure(window);
        // Keep task direction and delivery bookkeeping; old review material is
        // not reusable as certification for the explicitly reset window.
        // Historical indexes remain immutable in this same bundle. Never
        // reuse one of their event numbers for an operation after the reset.
        const { acceptedReviewerQuestions, nextSequence } = window.evidence;
        window.evidence = createEvidenceState();
        window.evidence.nextSequence = nextSequence;
        window.evidence.acceptedReviewerQuestions = acceptedReviewerQuestions;
        window.exchanges = [];
        // Review findings, correction budgets/authorizations, accepted direction,
        // invocation numbering, immutable prior artifacts and delivery ledgers
        // are authority/history, not disposable collected tool evidence.
      }
      window.baseline = baseline;
      if (window.activeExchange) {
        window.activeExchange.baseline = baseline;
        if (next) {
          window.activeExchange.evidenceEventStart = 0;
          window.activeExchange.assistantSummaryStart = 0;
        }
      }
    }
    const sessionTransition = disableFellBack && latchPrimarySnapshotFallback(input.state);
    applied = next;
    deferredNotice = false;
    pendingCompletion = { persisted: false, warning: next
      ? `WARNING: Primary evidence method changed: ${WORKSPACE_CHANGES_LABEL} → ${TOOLS_ONLY_LABEL}. CURRENT Primary collected evidence was RESET; outstanding reviewer findings, correction requirements and pending deliveries remain in force. Existing files are not retrospectively reviewed. ${PRIMARY_TOOLS_ONLY_USER_NOTE}`
      : sessionFallbackRetained
        ? `Primary evidence preference changed: ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL}. This session already fell back to ${TOOLS_ONLY_LABEL} after a snapshot capture failure, so Primary stays ${TOOLS_ONLY_LABEL} and snapshot capture is not retried automatically. Existing tool evidence was retained. ${input.reviewClearAvailable === false ? "A new session can try a snapshot again." : "Optional: /review-clear discards the current review window and lets the next prompt try a snapshot again; a new session also does."}`
        : disabledFailure
        ? `${snapshotReviewDisabledWarning(disabledFailure)} Primary evidence preference changed: ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL}; existing ${TOOLS_ONLY_LABEL} observations and history are retained, not substituted or rebased.`
        : disableFellBack
        ? `WARNING: Primary evidence preference changed: ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL}, but a new snapshot baseline could not be acquired; existing tool evidence is kept. ${snapshotFallbackWarning(fallbackFailure ?? "", sessionTransition, input.reviewClearAvailable)}`
        : noWindowChange
        ? `Primary evidence method changed: ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL}. No review window is open; the next prompt captures a new snapshot baseline.`
        : `Primary evidence method changed: ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL}. Existing tool evidence was retained and a NEW snapshot baseline established; subsequent workspace changes will be reviewed with snapshots. Earlier ${TOOLS_ONLY_LABEL} reviews do not certify that baseline.`,
      ...(disabledFailure ? { required: true } : {}) };
    await completeTransition();
  };
  const enqueue = (action: () => Promise<void>): Promise<void> => {
    const operation = applyTail.then(action);
    applyTail = operation.catch(() => undefined);
    return operation;
  };
  return Object.assign(() => enqueue(apply), {
    // Existing runs can issue another tool without before_agent_start. Admit
    // it only after an already-mutated transition's mandatory completion; do
    // not apply a new/deferred preference from this tool-admission seam.
    completePending: () => pendingCompletion ? enqueue(completeTransition) : undefined,
  });
}
