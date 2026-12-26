/**
 * Opt-in timing evidence for one review. Only a caller that supplies its own
 * {@linkcode ReviewObservation} is recorded, so a harness that already reports
 * its reviews never produces a second, unassociated set of events.
 *
 * Events carry phases, durations, counts and opaque IDs. Reviewer names,
 * findings, paths and error text never enter this module's output, and nothing
 * here decides, delays or replaces a review outcome.
 */
import { logApplicationEvent, type ApplicationEvent } from "./session-host/application-events";
import { reviewCaptureTimeoutDetail } from "./review-checkpoint-failure";
import type { AskReviewerOutput, ReviewRunOutput } from "./review";
import type { ReviewResult } from "./schema";

/** Identity shared by every phase of one review operation. */
export type ReviewObservation = Pick<ApplicationEvent, "backend" | "sessionId" | "conversationId" | "correlationId" | "parentId" | "executionId">;
export type ReviewPhaseResult = Pick<ApplicationEvent, "outcome" | "reason" | "level" | "count" | "current">;
type ReviewPhase = Extract<ApplicationEvent["event"], `review.${string}`>;

const cancelled: ReviewPhaseResult = { outcome: "cancelled", reason: "cancelled" };

/** Run one phase and record its start and its actual end, including a throw. */
export function observeReviewPhase<T>(input: {
  observation: ReviewObservation | undefined;
  event: ReviewPhase;
  reason: ApplicationEvent["reason"];
  /** Info for phases that can outlast a user's patience; debug otherwise. */
  startLevel?: ApplicationEvent["level"];
  signal?: AbortSignal;
  describe: (value: T) => ReviewPhaseResult;
}, work: () => Promise<T>): Promise<T> {
  const { observation, event, reason, signal } = input;
  if (!observation) return work();
  const identity = { ...observation, event, reason };
  logApplicationEvent({ ...identity, outcome: "started", level: input.startLevel ?? "debug" });
  const startedAt = performance.now();
  const finish = (describe: () => ReviewPhaseResult): void => {
    try { logApplicationEvent({ ...identity, durationMs: performance.now() - startedAt, ...describe() }); }
    catch { /* Diagnostics never replace the phase's own outcome. */ }
  };
  return work().then(
    (value) => { finish(() => input.describe(value)); return value; },
    (error: unknown) => {
      finish(() => signal?.aborted ? cancelled
        : reviewCaptureTimeoutDetail(error) !== undefined ? { outcome: "timeout", level: "warn" }
          : { outcome: "failed", level: "error" });
      throw error;
    },
  );
}

/** A capture reports its own typed status; only the class of failure is kept. */
export function describeCapture(captured: { status: string }, signal: AbortSignal | undefined): ReviewPhaseResult {
  if (captured.status === "ok") return { outcome: "succeeded" };
  if (signal?.aborted) return cancelled;
  if (reviewCaptureTimeoutDetail(captured) !== undefined) return { outcome: "timeout", level: "warn" };
  return captured.status === "unsupported" ? { outcome: "unavailable", level: "warn" } : { outcome: "failed", level: "error" };
}

export function describeComparison(changes: readonly unknown[]): ReviewPhaseResult {
  return { outcome: changes.length > 0 ? "changed" : "unchanged", count: changes.length };
}

/** The verdict as returned. A later cancellation is reported by the phase that
 * discarded it, never by relabelling a reviewer that had already answered. */
export function describeReviewerResult(result: ReviewResult, signal: AbortSignal | undefined): ReviewPhaseResult {
  if (result.error === "aborted" || (signal?.aborted && result.verdict === "error")) return cancelled;
  if (result.error === "timeout") return { outcome: "timeout", level: "error" };
  if (result.verdict === "error") {
    return { outcome: "failed", level: "error", ...(result.error === "reviewer_launch_failed" ? { reason: "launch" as const } : {}) };
  }
  return {
    outcome: result.verdict === "pass" ? "passed" : "blocked",
    ...(result.error === "partial_reviewer_error" ? { reason: "incomplete" as const, level: "warn" as const } : {}),
  };
}

/** Why a settled run had no reviewer verdict. Exhaustive, so a new typed
 * outcome cannot silently be reported as an unchanged workspace. */
const withoutReview: Record<NonNullable<ReviewRunOutput["noReviewReason"]>, ReviewPhaseResult> = {
  background_deferred: { outcome: "deferred", reason: "not-ready" },
  reviewer_unavailable: { outcome: "unavailable", reason: "reviewer", level: "warn" },
  no_initial_changes: { outcome: "unchanged", reason: "no-changes" },
  unchanged_review_response: { outcome: "unchanged", reason: "no-changes" },
  unchanged_deferred_response: { outcome: "unchanged", reason: "no-changes" },
  // The workspace may differ here; the run only lacked qualifying activity.
  no_new_tool_activity: { outcome: "skipped", reason: "other" },
  no_new_reviewable_activity: { outcome: "skipped", reason: "other" },
  snapshot_evidence_unavailable: { outcome: "unavailable", reason: "capture", level: "warn" },
  git_loss_gap_without_review: { outcome: "unavailable", reason: "lost", level: "warn" },
  git_loss_adoption_deferred: { outcome: "deferred", reason: "lost", level: "warn" },
  superseded_by_newer_run: { outcome: "skipped", reason: "superseded" },
  window_changed_while_waiting: { outcome: "stale", reason: "replaced" },
};

export function describeReviewOutput(output: ReviewRunOutput | AskReviewerOutput, signal: AbortSignal | undefined): ReviewPhaseResult {
  if (output.result) return describeReviewerResult(output.result, signal);
  if (signal?.aborted) return cancelled;
  if (output.noReviewReason) return withoutReview[output.noReviewReason];
  return { outcome: "failed", reason: "invalid", level: "error" };
}
