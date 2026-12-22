import { isEscapeTerminalInput, onTerminalInput, sendNotice } from "../pi";
import { routeForegroundEscape } from "../foreground-escape";
import type { ReviewResult } from "../schema";
import type { ActiveReviewCancellation, ReviewCancelReason, ReviewCancellationCoordinator } from "../review-cancellation";
import { automaticReviewFailureNotice } from "../review-failure";
import { type ReviewGateState } from "../state";

/** `user_input` (#1220): confirmed user input interrupted an unfinished
 * automatic review. It is neither a user cancellation (queued input is kept
 * and released) nor a session loss. */
type ReviewAbortReason = "parent" | "escape" | "manual" | "session_shutdown" | "user_input";

export interface ReviewAbortHandle {
  signal: AbortSignal;
  cleanup: () => void;
  getReason: () => ReviewAbortReason | undefined;
  notifyCancellation: () => Promise<void>;
  shutdown: () => void;
  /** #1220: stop the reviewer for confirmed user input; a no-op once aborted. */
  interruptForUserInput: () => void;
}

export function createReviewAbortController(input: {
  signal: AbortSignal | undefined;
  noticeTarget: unknown;
  state: ReviewGateState;
  isSessionActive: () => boolean;
  cancellation: ReviewCancellationCoordinator;
  settled: Promise<void>;
  describe: () => string;
  getResult?: () => ReviewResult | undefined;
}): ReviewAbortHandle {
  const controller = new AbortController();
  let abortReason: ReviewAbortReason | undefined;
  let cancellationNotice: Promise<void> | undefined;
  let cancellationAcknowledgement: Promise<void> | undefined;
  let cleanedUp = false;

  const abortReview = (reason: ReviewAbortReason) => {
    if (!controller.signal.aborted) {
      abortReason = reason;
      controller.abort(reason);
    } else if (abortReason === "user_input" && (reason === "escape" || reason === "manual")) {
      // #1220: an explicit cancellation that lands while an interruption is
      // still settling keeps its own semantics (held input is dropped).
      abortReason = reason;
    }
  };
  const acknowledgeCancellation = () => {
    if (!input.isSessionActive()) {
      return Promise.resolve();
    }
    if (!cancellationAcknowledgement) {
      cancellationAcknowledgement = sendNotice(
        input.noticeTarget,
        `review gate: cancelling ${input.describe()}; waiting for reviewer processes to stop`,
      ).catch(() => undefined);
    }
    return cancellationAcknowledgement;
  };
  const notifyCancellation = () => {
    if (abortReason !== "escape" && abortReason !== "manual") {
      return Promise.resolve();
    }
    if (!input.isSessionActive()) {
      return Promise.resolve();
    }
    if (!cancellationNotice) {
      cancellationNotice = input.settled.then(async () => {
        if (!input.isSessionActive()) return;
        await sendNotice(input.noticeTarget, automaticReviewFailureNotice({ kind: "cancelled", result: input.getResult?.() }));
      }).catch(() => undefined);
    }
    return cancellationNotice;
  };
  const abortFromParent = () => abortReview("parent");

  if (input.signal?.aborted) {
    abortFromParent();
  }
  input.signal?.addEventListener("abort", abortFromParent, { once: true });

  const unsubscribeTerminalInput = onTerminalInput(input.noticeTarget, (terminalInput) => {
    if (!input.isSessionActive() || !input.state.reviewInProgress || !isEscapeTerminalInput(terminalInput)) {
      return undefined;
    }
    if (routeForegroundEscape(input.noticeTarget, terminalInput)) return { consume: true };
    abortReview("escape");
    // Immediate acknowledgement only; the completion notice claims reviewer
    // quiescence only when the returned result confirms process settlement.
    void acknowledgeCancellation();
    return { action: "handled", consume: true };
  });
  if (!unsubscribeTerminalInput) {
    input.cancellation.noteTerminalInterceptionUnavailable((message) => sendNotice(input.noticeTarget, message));
  }

  const cancellationHandle: ActiveReviewCancellation = {
    requestCancel: (reason: ReviewCancelReason = "manual") => abortReview(reason),
    acknowledgeCancellation,
    settled: input.settled,
    describe: input.describe,
    notifyCancellation,
  };
  const unregisterCancellation = input.cancellation.register(cancellationHandle);

  const cleanup = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    unregisterCancellation();
    try {
      input.signal?.removeEventListener("abort", abortFromParent);
    } catch {
      // Listener removal must never mask the review outcome.
    }
    try {
      unsubscribeTerminalInput?.();
    } catch {
      // The UI context may already be stale; the review is settled either way.
    }
  };

  return {
    signal: controller.signal,
    cleanup,
    getReason: () => abortReason,
    notifyCancellation,
    shutdown: () => {
      abortReview("session_shutdown");
      cleanup();
    },
    interruptForUserInput: () => abortReview("user_input"),
  };
}
