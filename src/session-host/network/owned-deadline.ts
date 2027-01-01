/**
 * Bounded waits over locally owned network work.
 *
 * Every timer here is unreferenced, so a pending bound never keeps the host
 * alive, and every wait clears its own timer once the work settles.
 */

/** Exceeding this bound is unconfirmed cleanup, never a silent success. */
const OWNED_SETTLE_TIMEOUT_MS = 10_000;

export function ownedTimer(operation: () => void, ms: number): NodeJS.Timeout {
	const timer = setTimeout(operation, ms);
	timer.unref?.();
	return timer;
}

export function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = ownedTimer(() => reject(new Error("operation timed out")), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Race owned work against the one ownership deadline. `true` means it settled,
 * either way; `false` is the deadline expiring, which is unconfirmed cleanup.
 */
export async function settledWithinDeadline(work: Promise<unknown>): Promise<boolean> {
	let timer: NodeJS.Timeout | null = null;
	const timedOut = new Promise<boolean>((resolve) => {
		timer = ownedTimer(() => resolve(false), OWNED_SETTLE_TIMEOUT_MS);
	});
	const settled = work.then(() => true, () => true);
	const outcome = await Promise.race([settled, timedOut]);
	if (timer !== null) clearTimeout(timer);
	return outcome;
}
