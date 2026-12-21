/**
 * Shared Primary review-checkpoint failure contract (#803).
 *
 * One bounded, redacted, single-line description of a checkpoint operation
 * failure; the local user warnings built from it; and a runtime-only record of
 * the originating capture failure per review window so a later shared
 * settlement can disclose (fallback On) or skip (fallback Off) that window.
 *
 * The record is deliberately runtime-only: a WeakMap keyed by the live window
 * object, never persisted, never mirrored into evidence, and not a second
 * baseline or ledger. A later session latch alone never creates one, so it can
 * never trigger a fresh fallback by itself.
 */
import { redactSensitiveText } from "./redaction";
import { primarySessionFallbackNotice, PRIMARY_TOOLS_ONLY_USER_NOTE, TOOLS_ONLY_LABEL, type ReviewEvidencePolicy } from "./review-evidence";
import type { ReviewWindow } from "./state";

export function restoredCheckpointWarning(reason: string, policy: ReviewEvidencePolicy): string {
  const next = policy.toolOnly
    ? "Tools only is active, so the next review uses the observed tool evidence instead."
    : policy.snapshotFailureFallback
      ? "The next eligible review verifies the checkpoint again; if still unavailable, the snapshot-failure fallback reviews the observed tool evidence with Tools only where supported."
      : "The next review verifies the checkpoint again; if it is still unavailable, this work stays unreviewed because the snapshot-failure fallback is Off.";
  return `WARNING: review gate: the pending review's saved checkpoint could not be verified after restart (${reason}). The review was restored with its original baseline, evidence, findings and correction budget. No new baseline was captured, and edits already present are not treated as reviewed. ${next}`;
}

const MAX_OPERATION_CHARS = 80;
const MAX_REASON_CHARS = 64;
const MAX_DETAIL_CHARS = 240;

// Consume the scheme AND its credential before the shared assignment matcher
// can mask only the scheme word and leave the credential behind.
const AUTH_HEADER_CREDENTIAL = /(\b(?:proxy-)?authorization["']?[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]*[:=][\s\u0000-\u001f\u007f-\u009f\u2028\u2029]*["']?)(?:basic|bearer|token)[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+[A-Za-z0-9._~+/=-]+/gi;
// Any scheme (ApiKey, Digest, custom) and multi-parameter values: conservatively
// mask the rest of the header line plus any indented (folded) continuation.
const AUTH_HEADER_VALUE = /(\b(?:proxy-)?authorization["']?[\s\u0000-\u001f\u007f-\u009f]*[:=][ \t]*)[^\r\n\u2028\u2029]*(?:(?:\r\n|[\r\n\u2028\u2029])[ \t]+[^\r\n\u2028\u2029]*)*/gi;
function redactDiagnostic(value: string): string {
  return redactSensitiveText(value
    .replace(AUTH_HEADER_CREDENTIAL, "$1[REDACTED]")
    .replace(AUTH_HEADER_VALUE, "$1[REDACTED]"));
}

function oneLine(value: string, max: number): string {
  // Redact before flattening (multiline secrets), flatten control characters
  // to spaces, then redact again: flattening can join a scheme and a token
  // that a separator such as U+0085 kept apart from the matcher. Both passes
  // precede bounding so a truncation never splits a secret pattern.
  const flattened = redactDiagnostic(redactDiagnostic(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim());
  return flattened.length > max ? `${flattened.slice(0, max - 1)}…` : flattened;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Describe one checkpoint operation failure as `<operation> failed (<reason>): <detail>`.
 * Accepts a typed non-ok checkpoint result (`failed`/`unsupported` with a
 * reason and optional detail) or a rejection value; output is redacted,
 * single-line, and bounded. An expired capture deadline is named as such.
 */
export function describeReviewCheckpointFailure(operation: string, failure: unknown): string {
  const op = oneLine(operation, MAX_OPERATION_CHARS) || "checkpoint operation";
  let reason: string;
  let detail: string;
  const timeout = reviewCaptureTimeoutDetail(failure);
  if (timeout !== undefined) {
    reason = CAPTURE_TIMEOUT_REASON;
    detail = timeout;
  } else if (isRecord(failure) && typeof failure.status === "string" && failure.status !== "ok" && typeof failure.reason === "string") {
    reason = failure.reason;
    detail = typeof failure.detail === "string" ? failure.detail : "";
  } else if (failure instanceof Error) {
    reason = "rejected";
    detail = failure.message;
  } else {
    reason = "rejected";
    detail = typeof failure === "string" ? failure : (() => { try { return String(failure); } catch { return ""; } })();
  }
  const boundedReason = oneLine(reason, MAX_REASON_CHARS) || "unknown";
  const boundedDetail = oneLine(detail, MAX_DETAIL_CHARS) || "no detail";
  return `${op} failed (${boundedReason}): ${boundedDetail}`;
}

/** Reason token for a capture that exceeded `reviewCaptureTimeoutMs`. */
export const CAPTURE_TIMEOUT_REASON = "capture_timeout";

/**
 * The configured capture deadline's own fixed, path-free message, or undefined.
 * A result counts only when its producer marked it as an eligible acquisition
 * failure; a thrown acquisition failure may carry the deadline as its cause.
 */
export function reviewCaptureTimeoutDetail(failure: unknown): string | undefined {
  if (!isRecord(failure)) return undefined;
  const texts = failure instanceof Error
    ? [failure.message, failure.cause instanceof Error ? failure.cause.message : undefined]
    : failure.evidenceCaptureFailure === true ? [failure.detail] : [];
  for (const text of texts) {
    const match = typeof text === "string" ? /Review checkpoint capture timed out after \d+ ms/.exec(text) : null;
    if (match) return match[0];
  }
  return undefined;
}

/** Mandatory local warning: snapshot capture failed with the fallback Off. */
export function snapshotReviewDisabledWarning(detail: string): string {
  return `WARNING: Review disabled for this turn: the workspace snapshot could not be captured and the snapshot-failure fallback is Off. Cause: ${oneLine(detail, MAX_DETAIL_CHARS + MAX_OPERATION_CHARS + MAX_REASON_CHARS)}. No snapshot coverage is available and this turn's work will not be reviewed or reported as reviewed. The next prompt tries a snapshot again; turn the snapshot-failure fallback On to review with ${TOOLS_ONLY_LABEL} instead.`;
}

/** Prominent local warning: snapshot capture failed and Tools only is used instead.
 * The session-latch notice appears only on the actual latch transition. */
export function snapshotFallbackWarning(detail: string, primarySessionTransition = false, reviewClearAvailable = true): string {
  return `WARNING: Review evidence method: ${TOOLS_ONLY_LABEL} (snapshot-failure fallback). The workspace snapshot could not be captured; current tool evidence is kept. Cause: ${oneLine(detail, MAX_DETAIL_CHARS + MAX_OPERATION_CHARS + MAX_REASON_CHARS)}. No snapshot coverage is available for this work. ${primarySessionTransition ? `${primarySessionFallbackNotice(reviewClearAvailable)} ` : ""}${PRIMARY_TOOLS_ONLY_USER_NOTE}`;
}

/** An initial capture yielded no usable baseline. All non-cancelled failures
 * enter this policy, unlike settlement failures which must verify their basis. */
export function initialReviewCheckpointFailure(
  failure: unknown,
  fallback: boolean,
  primarySessionTransition: boolean,
  reviewClearAvailable = true,
): { detail: string; warning: string } {
  const detail = describeReviewCheckpointFailure("baseline capture", failure);
  return { detail, warning: fallback
    ? snapshotFallbackWarning(detail, primarySessionTransition, reviewClearAvailable)
    : snapshotReviewDisabledWarning(detail) };
}

/** Prominent shared-review warnings (evidence method, review disabled,
 * checkpoint cleanup) that Primary callers route to the local warning sink
 * rather than an ordinary notice. */
export function isLocalReviewWarning(message: string): boolean {
  return /^WARNING: Review (evidence method|disabled|checkpoint cleanup):/.test(message);
}

const unconsumedFailures = new WeakMap<ReviewWindow, string>();

/** Queue a window's originating capture failure. The first unconsumed failure
 * wins: a later failure never erases the original. */
export function rememberReviewCheckpointFailure(window: ReviewWindow, detail: string): void {
  if (!unconsumedFailures.has(window)) unconsumedFailures.set(window, detail);
}

export function reviewCheckpointFailureFor(window: ReviewWindow | undefined): string | undefined {
  return window ? unconsumedFailures.get(window) : undefined;
}

export function clearReviewCheckpointFailure(window: ReviewWindow): void {
  unconsumedFailures.delete(window);
}
