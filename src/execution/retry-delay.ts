/** Compute the exponential cap and optional downward jitter for one retry. */
export function computeRetryDelay(base: number, max: number, jitter: boolean, retry: number): number {
  const ceiling = Math.min(max, base * 2 ** Math.max(0, retry - 1));
  return jitter ? Math.floor(ceiling * (0.5 + Math.random() * 0.5)) : ceiling;
}

export function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolvePromise();
    };
    const timer = setTimeout(finish, delay);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Infrastructure retry cancelled."));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}
