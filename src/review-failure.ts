import type { ReviewRunOutput } from "./review";
import { reviewCancellationMessage } from "./review-cancellation";
import { formatTokenUsage } from "./usage";
import { redactSensitiveText } from "./redaction";
import { describeReviewCheckpointFailure } from "./review-checkpoint-failure";
import { ReviewEvidenceCaptureFailure } from "./review-evidence";

/** A reviewer deadline is a reviewer verdict, not a host timeout. The
 * aggregate may say reviewer_error even when a specific reviewer timed out. */
export function reviewerFailureNotice(output: Pick<ReviewRunOutput, "result" | "reviewerResults">): string {
  const timedOut = output.result?.error === "timeout" || output.reviewerResults?.some(result => result.error === "timeout");
  return `review gate: reviewer failed (${timedOut ? "reviewer timed out; " : ""}${formatTokenUsage(output.result?.usage)})`;
}

/** Failures of the automatic review lifecycle. Reviewer results
 * (including reviewer timeouts) and handled evidence outcomes stay on their
 * normal paths. Only an explicit cancellation source proves user intent. */
export type AutomaticReviewFailure = {
  kind: "interrupted" | "disconnected" | "timeout" | "cancelled" | "failure";
  phase?: "prompt" | "review";
  error?: unknown;
  recorded?: boolean;
  result?: ReviewRunOutput["result"];
  snapshotFailureFallback?: boolean;
  retryAt?: "a later Stop" | "a later turn";
};

function diagnostic(error: unknown): string {
  try {
    const message = error instanceof Error ? error.message : String(error);
    const line = redactSensitiveText(message).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim();
    return line.length > 400 ? `${line.slice(0, 400)}…` : line || "unexpected error";
  } catch {
    return "unexpected error";
  }
}

export function automaticReviewFailureNotice(input: AutomaticReviewFailure): string {
  const prompt = input.phase === "prompt";
  switch (input.kind) {
    case "timeout":
      if (input.recorded) return "review gate: automatic review hit its time limit after the verdict was recorded; feedback was not delivered on this hook";
      return prompt
        ? "review gate: automatic review could not prepare this turn in time; this turn will not be reviewed"
        : "review gate: automatic review hit its time limit and was cancelled; this turn was not reviewed and its changes stay pending for a later turn";
    case "disconnected":
      return `review gate: the review hook disconnected during ${prompt ? "turn preparation" : "automatic review"}; no review verdict was confirmed on that connection`;
    case "interrupted":
      return `review gate: ${prompt ? "review preparation" : "automatic review"} was interrupted; no verdict was recorded`;
    case "cancelled":
      return reviewCancellationMessage("review", input.result);
    case "failure": {
      if (input.recorded) return "review gate: review feedback was recorded in memory, but automatic settlement failed; check review state and delivery before continuing";
      // Only the evidence engine can authorize a fallback. An escaped capture
      // error is a refusal, not permission to change methods or run a reviewer.
      if (input.error instanceof ReviewEvidenceCaptureFailure) {
        const retry = input.retryAt ?? "a later Stop";
        const notice = input.snapshotFailureFallback === false
          ? `WARNING: Review disabled for this turn: the workspace snapshot could not be captured and the snapshot-failure fallback is Off. This turn was not reviewed; its changes stay pending for ${retry}.`
          : `WARNING: the workspace snapshot could not be captured; this turn was not reviewed and stays pending for ${retry}.`;
        return `${notice}\n${describeReviewCheckpointFailure("snapshot evidence capture", input.error)}`;
      }
      return `review gate: automatic review failed (${diagnostic(input.error)}); this turn was not reviewed`;
    }
  }
}
