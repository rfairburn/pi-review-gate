export const DEFAULT_REVIEW_CAPTURE_TIMEOUT_MS = 5_000;

export class ReviewCaptureTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Review checkpoint capture timed out after ${timeoutMs} ms.`);
    this.name = "ReviewCaptureTimeoutError";
  }
}

// Synchronous work can cross the deadline without giving the timer a turn.
// Keep the clock local to this acquisition, including concurrent captures.
const checks = new WeakMap<AbortSignal, () => void>();

export function checkReviewCaptureSignal(signal?: AbortSignal): void {
  if (!signal) return;
  checks.get(signal)?.();
  signal.throwIfAborted();
}

/** Abort the producer, never race it. The caller cannot resume while capture
 * or disposal is still running. A descriptor published across the final clock
 * check belongs to discard, not to the next review window. */
export async function withReviewCaptureDeadline<T>(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  discard?: (late: T) => Promise<void>,
): Promise<T> {
  const deadline = startReviewCaptureDeadline(timeoutMs, signal);
  try {
    let result: T;
    try {
      checkReviewCaptureSignal(deadline.signal);
      result = await operation(deadline.signal);
    } catch (error) {
      checkReviewCaptureSignal(deadline.signal);
      throw error;
    }
    if (deadline.expired()) {
      await discard?.(result);
      throw deadline.signal.reason;
    }
    return result;
  } finally {
    deadline.dispose();
  }
}

/** The selective parent advance owns a transaction spanning multiple records.
 * It must classify owner refusals and register every new record for disposal
 * before testing expiry, even when the work finished late. */
export function startReviewCaptureDeadline(timeoutMs?: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const budget = timeoutMs ?? DEFAULT_REVIEW_CAPTURE_TIMEOUT_MS;
  const end = performance.now() + budget;
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  const check = () => {
    // A nested snapshot must also observe its enclosing acquisition's clock
    // during synchronous loops, when neither timer can run.
    if (signal) checks.get(signal)?.();
    if (!controller.signal.aborted && performance.now() >= end) {
      controller.abort(new ReviewCaptureTimeoutError(budget));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    check();
    if (!controller.signal.aborted) {
      // Node clamps overflowing delays to 1 ms. Recheck against the same
      // monotonic deadline even for very large configured budgets.
      timer = setTimeout(schedule, Math.min(2_147_483_647, Math.ceil(end - performance.now())));
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  checks.set(controller.signal, check);
  schedule();
  return {
    signal: controller.signal,
    expired() {
      check();
      return controller.signal.aborted;
    },
    dispose() {
      clearTimeout(timer);
      checks.delete(controller.signal);
      signal?.removeEventListener("abort", cancel);
    },
  };
}
