import { redactSensitiveText } from "../../redaction";
import { ReviewEvidenceCaptureFailure, TOOLS_ONLY_LABEL } from "../../review-evidence";

/**
 * #803: one actual InPlace review-evidence-only failure, described for
 * disclosure. Only a typed acquisition-stage `ReviewEvidenceCaptureFailure`
 * (raised after configuration/root validation) is ever described here;
 * programmer, configuration, identity, and durable basis/evidence failures
 * never reach this boundary and stay blocking.
 */
export interface InPlaceReviewEvidenceUnavailable {
  /** Which live, optional capture/comparison failed (never a durable stage). */
  operation: string;
  /** Bounded, redacted, single-line failure reason; never a stack. */
  reason: string;
}

const MAX_REASON_CHARS = 200;

/**
 * #803: an operational failure of the optional live snapshot COMPARISON
 * (both snapshots were acquired) against an already verified basis. It
 * extends the shared typed failure only so the existing fallback handoff
 * accepts it; durable basis verification, identity checks, cancellation and
 * programmer errors are never wrapped (see `isOperationalComparisonFailure`).
 */
export class InPlaceSnapshotComparisonFailure extends ReviewEvidenceCaptureFailure {}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
}

/**
 * The trusted shared acquisition wrapper does not make a programmer fault
 * eligible: a wrapped type/reference/syntax/eval error, assertion or abort
 * thrown inside capture stays blocking under both fallback settings.
 */
export function isInPlaceLiveEvidenceFailure(error: unknown): error is ReviewEvidenceCaptureFailure {
  if (!(error instanceof ReviewEvidenceCaptureFailure)) return false;
  const cause: unknown = error.cause;
  const code = errorCode(cause);
  return !(cause instanceof TypeError || cause instanceof ReferenceError || cause instanceof SyntaxError
    || cause instanceof EvalError || (cause instanceof Error && cause.name === "AbortError")
    || code === "ERR_ASSERTION" || code === "ABORT_ERR");
}

/**
 * The verified in-memory Map/Array comparison has no filesystem operations;
 * only resource exhaustion (collection/string/memory limits) is operational.
 */
export function isOperationalComparisonFailure(error: unknown): error is Error {
  const code = errorCode(error);
  return error instanceof Error && error.name !== "AbortError"
    && ((error instanceof RangeError && code === undefined) || code === "ERR_OUT_OF_MEMORY");
}

/** Bounded, redacted, single-line reason taken from the acquisition cause. */
export function inPlaceEvidenceFailureReason(error: ReviewEvidenceCaptureFailure): string {
  const cause: unknown = error.cause;
  const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  // Only a conventional, bounded diagnostic identifier is ever inserted.
  const rawCode = errorCode(cause);
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(rawCode) ? rawCode : undefined;
  // Redaction always sees the COMPLETE message: a quoted multiline value loses
  // its closing delimiter at the first line break, and the shared redactor needs
  // that delimiter to recognize the whole value. Truncating first would let a
  // credential fragment survive into the warning, durable evidence, and review.
  const firstLine = (value: string) => redactSensitiveText(value).split(/[\r\n\u0085\u2028\u2029]/, 1)[0] ?? "";
  let text = collapse(firstLine(message));
  if (code && !text.includes(code)) text = text ? `${code}: ${text}` : code;
  if (!text) text = collapse(firstLine(error.message)) || "unknown review-evidence failure";
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

/** Control characters and repeated whitespace collapse to one space; never a stack. */
function collapse(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

export function describeInPlaceEvidenceFailure(operation: string, error: ReviewEvidenceCaptureFailure): InPlaceReviewEvidenceUnavailable {
  return { operation, reason: inPlaceEvidenceFailureReason(error) };
}

/** Prominent fallback warning (fallback On): familiar prefix plus operation, reason and missing coverage. */
export function inPlaceFallbackWarning(taskId: string, failure: InPlaceReviewEvidenceUnavailable, coverage: string): string {
  // Operation-neutral method wording: the failed operation may be a comparison
  // of two acquired snapshots, so never claim that capture itself failed.
  return `WARNING: InPlace snapshot-failure fallback (task ${taskId}): ${failure.operation} failed (${failure.reason}). WARNING: Review evidence method: ${TOOLS_ONLY_LABEL} (snapshot-failure fallback). Current tool evidence was preserved, not reset. Available observed tool evidence and supplied claims/context are assessed with their disclosed limits; missing observations are not proof of no effects. This is NOT certification of an exact workspace snapshot. Unobserved external edits are outside this review. ${coverage}`;
}

/** Prominent review-disabled warning (fallback Off). Never a Tools only substitute or a verdict. */
export function inPlaceReviewDisabledWarning(taskId: string, failure: InPlaceReviewEvidenceUnavailable): string {
  return `WARNING: InPlace review disabled (task ${taskId}): ${failure.operation} failed (${failure.reason}) and the snapshot-failure fallback is Off. No snapshot coverage is available; this work is not reviewed or reported as reviewed, and writes already performed remain in place. Tasks started with the snapshot-failure fallback On review with Tools only instead.`;
}

/** Truthful coverage statement for one failed operation. */
export const INPLACE_LAUNCH_FALLBACK_COVERAGE = "No launch snapshot covers this task; its work is assessed from retained tool evidence only.";
export const INPLACE_COMPARISON_FALLBACK_COVERAGE = "The original launch snapshot is preserved, but the current workspace could not be compared with it; this assessment has no snapshot coverage of changes since launch.";
export const INPLACE_RECOVERY_FALLBACK_COVERAGE = "No snapshot covers earlier work and no subsequent-work snapshot comparison succeeded; this assessment has no snapshot coverage.";
/** A continuation of a review-disabled launch basis has no snapshot to compare against. */
export const INPLACE_NO_LAUNCH_SNAPSHOT_REASON = "no launch snapshot was captured for this task at its first dispatch";
