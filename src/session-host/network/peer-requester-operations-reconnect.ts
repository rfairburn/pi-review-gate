/**
 * Bounded waits of remote Review-settings requests for an automatic reconnect that is
 * ALREADY RUNNING.
 *
 * A wait names one attempt through its {@link ReconnectWatch} and owns everything it
 * needs to end: its deadline, its abort listener, and its place among the waits that a
 * publication rechecks. All of that is released by the one settlement, whatever caused
 * it. A wait never connects, pairs, retries, re-dials, polls, or replays anything, and a
 * LATER attempt of the same destination can never adopt the request.
 */

import { ownedTimer } from "./owned-deadline";
import type { DestinationLease, ReconnectWatch } from "./peer-destinations";
import type { PeerReviewSettingsNotSentReason } from "./peer-review-settings";

/** What the caller still wants, re-read at every check because both may change at any time. */
export interface ReconnectWaitCaller {
	/** The caller's own proof; arbitrary code that may reenter the requester. */
	holds(): boolean;
	aborted(): boolean;
	readonly signal: AbortSignal | undefined;
}

export interface ReconnectWaitRequest {
	/** The one attempt worth waiting for, captured before the wait began. */
	readonly watch: ReconnectWatch;
	readonly hostRunId: string;
	readonly waitMs: number;
	readonly caller: ReconnectWaitCaller;
	/**
	 * What the connection that attempt opened can do for the request: carry it now, not
	 * yet (it is one publication short of being described), or definitely never.
	 */
	readonly judge: (lease: DestinationLease) => "ready" | "pending" | PeerReviewSettingsNotSentReason;
}

/** The restored connection, or why the request ends without one. */
export type ReconnectWaitOutcome = DestinationLease | PeerReviewSettingsNotSentReason;

/** One wait, from its registration to its only settlement. */
class ReconnectWait {
	readonly #request: ReconnectWaitRequest;
	readonly #isClosed: () => boolean;
	readonly #settle: (outcome: ReconnectWaitOutcome) => void;
	readonly #deadline: NodeJS.Timeout;
	readonly #onAbort = (): void => this.#finish("not-ready");
	#settled = false;
	#checking = false;

	constructor(
		request: ReconnectWaitRequest,
		isClosed: () => boolean,
		settle: (outcome: ReconnectWaitOutcome) => void,
	) {
		this.#request = request;
		this.#isClosed = isClosed;
		this.#settle = settle;
		this.#deadline = ownedTimer(() => this.#finish("target-unavailable"), request.waitMs);
	}

	observeAbort(): void {
		try {
			this.#request.caller.signal?.addEventListener("abort", this.#onAbort, { once: true });
		} catch {
			// An unobservable signal still aborts at the next publication or deadline.
		}
	}

	/** Re-read everything this wait depends on, and settle if it is decided. */
	recheck(): void {
		// The caller's proof is arbitrary code that can re-enter the coordinator and
		// publish a snapshot from inside this same check.
		if (this.#settled || this.#checking) return;
		this.#checking = true;
		try {
			const outcome = this.#evaluate();
			if (outcome !== null) this.#finish(outcome);
		} finally {
			this.#checking = false;
		}
	}

	#evaluate(): ReconnectWaitOutcome | null {
		const { watch, hostRunId, caller, judge } = this.#request;
		if (this.#isClosed()) return "not-ready";
		if (caller.aborted()) return "not-ready";
		if (!caller.holds()) return "target-unavailable";
		// The waited-for attempt, and nothing that replaced it.
		if (watch.status() === "over" || observesAnotherRun(watch, hostRunId)) return "target-unavailable";
		const lease = watch.lease();
		if (lease === null) return null;
		const verdict = judge(lease);
		if (verdict === "pending") return null;
		return verdict === "ready" ? lease : verdict;
	}

	#finish(outcome: ReconnectWaitOutcome): void {
		if (this.#settled) return;
		this.#settled = true;
		clearTimeout(this.#deadline);
		try {
			this.#request.caller.signal?.removeEventListener("abort", this.#onAbort);
		} catch {
			// The listener is already gone; nothing else is owed.
		}
		this.#settle(outcome);
	}
}

function observesAnotherRun(watch: ReconnectWatch, hostRunId: string): boolean {
	const observed = watch.observation().hostRunId;
	return observed !== null && observed !== hostRunId;
}

/** Every wait in progress for one requester lifecycle. */
export class ReconnectWaits {
	readonly #isClosed: () => boolean;
	readonly #waits = new Set<ReconnectWait>();

	constructor(isClosed: () => boolean) {
		this.#isClosed = isClosed;
	}

	/**
	 * Wait at most `waitMs` for the named attempt to restore a connection that can carry
	 * the request. Closing and the caller's abort end it `not-ready`. A lapsed caller
	 * proof, a superseded or failed attempt, another observed run, a definitely unusable
	 * connection, and the deadline each end it with their own honest refusal.
	 */
	wait(request: ReconnectWaitRequest): Promise<ReconnectWaitOutcome> {
		if (observesAnotherRun(request.watch, request.hostRunId)) return Promise.resolve("target-unavailable");
		return new Promise<ReconnectWaitOutcome>((resolve) => {
			const wait = new ReconnectWait(request, this.#isClosed, (outcome) => {
				this.#waits.delete(wait);
				resolve(outcome);
			});
			this.#waits.add(wait);
			wait.observeAbort();
			wait.recheck();
		});
	}

	/**
	 * Recheck every wait against what was just published, or against the close that left
	 * them nothing to wait for.
	 */
	recheck(): void {
		for (const wait of [...this.#waits]) {
			try {
				wait.recheck();
			} catch {
				// A wait's own failure never gates publication or shutdown.
			}
		}
	}
}
