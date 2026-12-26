import { randomUUID } from "node:crypto";
import { describeReviewOutput, type ReviewObservation } from "../review-observation";
import type { ReviewRunOutput } from "../review";
import type { ReviewReadiness } from "../review-readiness";
import { logApplicationEvent, type ApplicationEvent } from "./application-events";
import { isUserGuidance } from "./native-review-guidance";
import type { NativeReviewRequest, NativeReviewVerdict } from "./native-review-hook-protocol";

type Outcome = NonNullable<ApplicationEvent["outcome"]>;
type Reason = NonNullable<ApplicationEvent["reason"]>;
interface Finding { readonly outcome: Outcome; readonly reason?: Reason; readonly count?: number }

export interface NativeReviewTraceHost {
  readonly backend: "claude" | "codex";
  /** Host row, never a provider conversation. */
  readonly rowId?: string;
}

/** The relay saw the provider accept steering into this exact turn. */
export function logAcceptedSteer(host: NativeReviewTraceHost, conversationId: string, turnId: string): void {
  logApplicationEvent({ event: "prompt.accept", backend: host.backend, sessionId: host.rowId, conversationId,
    correlationId: turnId, outcome: "accepted", reason: "steer" });
}

/** The snapshot stage this assessment had to do without, if any. */
function degraded(output: ReviewRunOutput): Reason | undefined {
  if (!output.evidenceFailure) return undefined;
  return output.evidenceFailure.operation.endsWith("_comparison") ? "comparison" : "capture";
}

/** An empty list is a measured zero only after a completed comparison. */
function changedFiles(output: ReviewRunOutput): number | undefined {
  return output.changes.length || (output.evidenceMethod === "snapshot" && output.result?.error !== "aborted" ? 0 : undefined);
}

/**
 * Operational record of one held provider hook. It observes boundaries the
 * coordinator already reaches and is never read back by a review decision.
 *
 * correlationId is the provider's turn, shared by a prompt and every Stop of
 * that turn. executionId is this one hook. Without a provider turn id the two
 * cannot be paired, so none is implied: correlationId is then this hook too.
 */
export class NativeReviewTrace {
  private readonly executionId = randomUUID();
  private readonly turn: string;
  private readonly prompt: boolean;
  private readonly receivedAt = performance.now();
  private queuedAt = this.receivedAt;
  /** Only the turn: overlapping hooks must not retain one another. */
  private previousId?: string;
  private admittedAt?: number;
  private captureAt?: number;
  private background?: ReviewReadiness;
  private finding?: Finding;
  private output?: ReviewRunOutput;
  private settled = false;
  private recorded = false;
  private failed = false;
  private timedOut = false;
  /** Why this hook's own work was cancelled, or undefined while it was not. */
  cancelled: () => Reason | undefined = () => undefined;

  constructor(private readonly host: NativeReviewTraceHost, private readonly request: NativeReviewRequest & { readonly promptId?: string }) {
    this.prompt = request.event === "UserPromptSubmit";
    this.turn = (host.backend === "claude" ? request.promptId : request.turnId) ?? this.executionId;
    if (this.prompt) this.log("prompt.submit", { outcome: "received", reason: isUserGuidance(request) ? "user" : "notice" });
  }

  observation(): ReviewObservation {
    return { backend: this.host.backend, sessionId: this.host.rowId, conversationId: this.request.sessionId,
      correlationId: this.turn, executionId: this.executionId };
  }

  private log(event: ApplicationEvent["event"], fields: Omit<ApplicationEvent, "event">): void {
    logApplicationEvent({ event, ...this.observation(), ...fields });
  }

  /** Taking a slot in the conversation's serialized chain, behind `ahead`. */
  queue(ahead: NativeReviewTrace | undefined): void {
    this.queuedAt = performance.now();
    this.previousId = ahead?.turn;
    if (this.prompt && ahead) this.log("prompt.queue", { outcome: "queued", reason: ahead.prompt ? "other" : "previous-review", previousId: this.previousId });
  }

  /** Claude repeats a live turn's id for a prompt it queued into that turn. */
  queuedIntoTurn(): void { this.log("prompt.queue", { outcome: "queued", reason: "steer" }); }

  /** A provider turn already confirmed live. Its start was no later than this. */
  confirmedStart(): void { this.log("prompt.start", { outcome: "started", reason: "native-observation" }); }

  /** The transcript confirmed a queued prompt now runs under this Stop's id. */
  confirmedSuccessor(previous: string): void {
    this.log("prompt.start", { outcome: "started", reason: "follow-up", previousId: previous });
  }

  /** The queue slot is ours: waitMs is the delay earlier work caused. */
  admit(): void {
    this.admittedAt = performance.now();
    if (!this.prompt) this.log("review.settle", { outcome: "started", waitMs: this.admittedAt - this.queuedAt, previousId: this.previousId });
  }

  /** Closed facts for an exit that has no review output of its own. */
  note(outcome: Outcome, reason?: Reason): void { this.finding = { outcome, reason }; }

  expire(): void { this.timedOut = true; }

  observeBackground(read: Promise<ReviewReadiness>): Promise<ReviewReadiness> {
    void Promise.resolve(read).then(work => { this.background = work; }, () => { this.background = undefined; });
    return read;
  }

  defer(): void {
    const work = this.background;
    this.finding = work?.state === "running" ? { outcome: "deferred", reason: "not-ready", count: work.count }
      // The last read was idle, so only a changed revision could refuse it.
      // A deferral's count is its blockers, so an unknown one must stay absent.
      : { outcome: "deferred", reason: work?.state === "idle" ? "updated" : "busy-unknown", count: undefined };
  }

  /** Prompt baseline only. The shared review engine times the Stop's after-state. */
  captureStarted(): void {
    if (this.captureAt !== undefined) return;
    this.captureAt = performance.now();
    this.log("review.capture", { outcome: "started", reason: "initial" });
  }

  captureEnded(outcome: "succeeded" | "failed" | "cancelled" | "unavailable"): void {
    if (this.captureAt === undefined) return;
    this.log("review.capture", { outcome, reason: "initial", durationMs: performance.now() - this.captureAt });
    this.captureAt = undefined;
  }

  runEnded(output: ReviewRunOutput): void {
    this.output = output;
    if (output.noReviewReason === "background_deferred") this.defer();
  }

  /** The conversation's work for this hook is decided; its reply may differ. */
  settle(facts: { readonly recorded: boolean; readonly failed: boolean; readonly superseded: boolean }): void {
    this.recorded = facts.recorded;
    this.failed = facts.failed;
    if (this.prompt || this.settled || this.admittedAt === undefined) return;
    this.settled = true;
    const output = this.output;
    const cancelled = this.cancelled();
    const result = output && describeReviewOutput(output, undefined);
    const finding: Finding = facts.recorded
      ? output ? { outcome: result?.outcome ?? "unknown", reason: degraded(output) ?? result?.reason }
        : { outcome: "recovered", reason: "recovery" }
      : cancelled ? { outcome: "cancelled", reason: cancelled }
      : facts.failed ? { outcome: "failed", reason: "error" }
      : facts.superseded ? { outcome: "skipped", reason: "superseded" }
      : this.finding ?? { outcome: result?.outcome ?? "unknown", reason: output && (degraded(output) ?? result?.reason) };
    this.log("review.settle", { ...(finding.outcome === "failed" || finding.outcome === "unavailable" ? { level: "warn" } : {}),
      ...(output && { count: changedFiles(output), attempt: output.reviewSequence }), ...finding,
      durationMs: performance.now() - this.admittedAt });
  }

  /** What the held hook was answered. This is not proof the provider acted. */
  answer(verdict: NativeReviewVerdict | undefined, disconnected: boolean): void {
    const durationMs = performance.now() - this.receivedAt;
    const cancelled = this.cancelled();
    if (this.prompt) {
      // Every answer releases the prompt, including one the host timed out.
      const reason = this.timedOut ? "timeout" : cancelled ?? (this.failed || !verdict ? "failure" : this.finding?.reason);
      this.log("prompt.accept", { ...(this.timedOut || this.failed ? { level: "warn" } : {}),
        outcome: disconnected ? "disconnected" : "forwarded", reason: disconnected ? undefined : reason, durationMs,
        waitMs: this.admittedAt === undefined ? undefined : this.admittedAt - this.queuedAt });
      return;
    }
    const finding: Finding = this.timedOut ? { outcome: "timeout" }
      : disconnected ? { outcome: "disconnected" }
      : !verdict ? { outcome: "failed", reason: "error" }
      : verdict.action === "block" ? { outcome: "sent" }
      : cancelled ? { outcome: "cancelled", reason: cancelled }
      : this.recorded ? { outcome: "failed", reason: "delivery-failed" }
      : this.admittedAt === undefined && this.finding ? this.finding
      : { outcome: "empty" };
    this.log("review.complete", { ...(finding.outcome === "timeout" || finding.outcome === "failed" ? { level: "warn" } : {}), ...finding, durationMs });
  }

  /** The broker's own receipt for feedback it wrote to the held hook. */
  handoff(result: "not-written" | "uncertain" | "handed-off"): void {
    this.log("review.complete", { outcome: result === "handed-off" ? "delivered" : result === "uncertain" ? "unknown" : "failed",
      reason: "transport", durationMs: performance.now() - this.receivedAt });
  }
}
