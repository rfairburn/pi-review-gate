/**
 * The one owner of completed native input between its admission and its single
 * owner write (#500).
 *
 * A completed input waits here while the owner's synchronized redraw is in
 * flight, and passes through here even when none is: every operation reserves its
 * place BEFORE any owner code runs, so arrival order is the only order an owner
 * ever sees. This lane alone holds the FIFO, its entry and byte limits, the
 * redraw-readiness watch, the admission epoch, and the drain pass, and it alone
 * decides whether an operation is written, kept, or discarded.
 *
 * What an operation MEANS stays with its owner. The lane never reads a source,
 * translates, authorizes, or writes: it asks the owner to prepare one handoff,
 * makes the final ownership/readiness/ownership proof itself, and then invokes
 * that handoff at most once. The facts an operation was admitted under are opaque
 * here; only the owner can say whether they still hold.
 *
 * Every owner callback is arbitrary synchronous code that can admit more input,
 * move the facts, or retire this lane on its way past, so nothing learned before a
 * callback is trusted after it.
 */

import type { OwningHostInputReadinessWatch, OwningHostService } from "../owning-host-service";

/**
 * Bound on held logical operations, not characters or events per second. The
 * operation being admitted right now counts in it: exactly this many may be
 * outstanding and the next one is refused where it stands, with zero bytes
 * written, nothing already held replayed, and no retry. Aggregate retained payload
 * is bounded separately by the byte budget the lane is constructed with.
 */
const MAX_HELD_INPUTS = 128;

/** The only thing this lane needs to know about the work it holds. */
export interface HeldInputWork {
	readonly byteLength: number;
}

/** What the lane needs from whoever owns the subscription the input belongs to. */
export interface HeldInputOwner<Work extends HeldInputWork, Facts> {
	/** The facts input admitted right now is made for, or null with no subscription. */
	admissionFacts(): Facts | null;
	/** Whether facts captured at admission still hold; any observed move, an A -> B -> A included, means no. */
	factsHold(facts: Facts): boolean;
	/** Whether the subscription is live and unfenced. */
	isLive(): boolean;
	/**
	 * Prove and translate one operation, and return its one synchronous write. Null
	 * means the owner refused it and already reported why. The lane may still
	 * discard or keep the operation instead of invoking the returned write.
	 */
	prepare(work: Work): (() => void) | null;
	/** One refusal decided by this lane: zero bytes were written and nothing is retried. */
	refused(): void;
}

/** The optional owner-local redraw observation (#500). */
export type HeldInputReadinessSource = Partial<Pick<OwningHostService, "watchInputReadiness">>;

/**
 * One operation held before its first owner write. It is NEVER retargeted or
 * retranslated: if its epoch or facts have moved it is discarded, not adapted.
 */
interface HeldInput<Work, Facts> {
	readonly work: Work;
	readonly facts: Facts;
	readonly epoch: number;
	readonly retainedBytes: number;
	/**
	 * Set while THIS entry is inside its single handoff. It stays queued and counted
	 * the whole time, so an operation admitted reentrantly cannot see an empty queue
	 * and jump ahead, and pressure accounting never drops unwritten work.
	 */
	inFlight: boolean;
}

/**
 * One subscription's readiness observation. Its identity fences late wake-ups and
 * a reentrant retirement during installation. `offered` without a `watch` is a
 * broken seam, which is never the same thing as an absent one.
 */
interface ReadinessObservation {
	offered: boolean;
	watch: OwningHostInputReadinessWatch | null;
}

/**
 * What the seam can say at this instant: settled, still drawing, or unable to
 * answer. Only the first admits a write, and the last is never read as the first.
 */
type InputReadiness = "ready" | "held" | "unavailable";

export class HeldInputLane<Work extends HeldInputWork, Facts> {
	readonly #owner: HeldInputOwner<Work, Facts>;
	readonly #maxRetainedBytes: number;
	/** Arrival order is input order: every input kind shares this ONE FIFO. */
	#entries: HeldInput<Work, Facts>[] = [];
	/** Aggregate retained payload bytes of {@linkcode #entries}. */
	#retainedBytes = 0;
	#observation: ReadinessObservation = { offered: false, watch: null };
	/** Moves whenever held work is released or the lane is retired; fences entries and passes. */
	#epoch = 0;
	/**
	 * The one drain pass in flight, with the epoch it owns. A pass whose epoch moved
	 * owns nothing: it must not touch entries admitted after it.
	 */
	#pass: { readonly epoch: number } | null = null;

	constructor(owner: HeldInputOwner<Work, Facts>, maxRetainedBytes: number) {
		this.#owner = owner;
		this.#maxRetainedBytes = maxRetainedBytes;
	}

	/**
	 * Install this subscription's redraw-readiness seam.
	 *
	 * Absence of the seam is ordinary and keeps the direct-write path. A seam that IS
	 * offered and cannot be installed does not: the lane records that it was offered
	 * and then fails closed, so a broken seam can never become permission to write
	 * into an unfinished redraw.
	 */
	observeReadiness(source: HeldInputReadinessSource, sessionId: string): void {
		if (this.#observation.watch !== null) return;
		const observation: ReadinessObservation = { offered: false, watch: null };
		this.#observation = observation;
		const watchInputReadiness = source.watchInputReadiness;
		if (typeof watchInputReadiness !== "function") return;
		observation.offered = true;
		let watch: OwningHostInputReadinessWatch | undefined;
		try {
			watch = watchInputReadiness.call(source, sessionId, () => {
				// A wake-up carrying no authority: a retired seam wakes nothing, and the
				// drain re-proves every fence before any write.
				if (this.#observation !== observation) return;
				this.drain();
			});
		} catch {
			watch = undefined;
		}
		// No watch: the seam was offered and gave nothing to read. Held input is
		// cancelled and new input refused, never written unchecked.
		if (watch === undefined) return;
		if (this.#observation !== observation) {
			// A reentrant retirement owns this install now: adopt nothing, and do not
			// leave behind the seam it could not retire.
			this.#unsubscribe(watch);
			return;
		}
		observation.watch = watch;
	}

	/**
	 * Admit one completed operation: reserve its place and its bytes before any
	 * arbitrary owner code runs, then drain from the front. With no redraw in flight
	 * this writes the packet synchronously. A call that reenters an in-flight handoff
	 * only reserves, so its operation stays behind the one being written.
	 */
	admit(work: Work): void {
		if (!this.#reserve(work)) {
			this.#owner.refused();
			return;
		}
		this.drain();
	}

	/**
	 * Write the held backlog in arrival order once the redraw has settled.
	 *
	 * One pass at a time, at most one owner write per operation. A still-held screen
	 * stops the pass with its backlog intact for the next wake-up; a stale operation
	 * is discarded, never retargeted; a seam that stops answering cancels the backlog.
	 * Work that outlives this pass because ownership moved under it is driven once
	 * more from a clean turn, so a new subscription is never left stranded.
	 */
	drain(): void {
		if (this.#entries.length === 0 || this.#pass !== null) return;
		const pass = { epoch: this.#epoch };
		this.#pass = pass;
		let ownershipMoved = false;
		try {
			while (this.#entries.length > 0) {
				if (pass.epoch !== this.#epoch) {
					ownershipMoved = true;
					return;
				}
				if (!this.#owner.isLive()) {
					this.#discard();
					return;
				}
				const readiness = this.#readiness();
				// The readiness read is owner code, and what it did must be known before
				// this pass touches its queue on the answer's strength. A callback that
				// retired or replaced this run stops the pass here rather than letting it
				// discard or reorder newer entries.
				if (pass.epoch !== this.#epoch) {
					ownershipMoved = true;
					return;
				}
				if (readiness === "unavailable") {
					this.#cancelUnready();
					return;
				}
				if (readiness === "held") return;
				const next = this.#entries[0];
				if (next === undefined || next.inFlight) return;
				if (next.epoch !== this.#epoch || !this.#owner.factsHold(next.facts)) {
					this.#release(next);
					this.#owner.refused();
					continue;
				}
				// Marked, not removed: this operation is owned, queued, and counted for its
				// whole handoff, so nothing can overtake it and nothing can write it twice.
				next.inFlight = true;
				if (this.#handOff(next) === "kept") {
					next.inFlight = false;
					return;
				}
				this.#release(next);
			}
		} finally {
			this.#pass = null;
			if (ownershipMoved && this.#entries.length > 0) {
				// This pass lost ownership inside a callback and left a newer
				// subscription's work queued. Drive it once from a clean turn; the fresh
				// pass re-proves its own fences and writes nothing it cannot prove.
				queueMicrotask(() => this.drain());
			}
		}
	}

	/**
	 * End this subscription's input: held work is released first — no late write, no
	 * delivery claim, no retry — and only then is the seam that would have woken it
	 * unsubscribed. Idempotent, and the lane can observe a later subscription.
	 */
	retire(): void {
		this.#discard();
		// Moved even with nothing held: a pass whose last entry is mid-callback, or a
		// wake-up from the retired seam, must not act for a later subscription.
		this.#epoch += 1;
		const { offered, watch } = this.#observation;
		this.#observation = { offered, watch: null };
		if (watch !== null) this.#unsubscribe(watch);
	}

	/**
	 * Reserve one operation and count its retained payload. The two bounds govern work
	 * that has to WAIT: an operation arriving while something else is queued or inside
	 * its own handoff is refused whole when the aggregate would cross either, and
	 * nothing already held changes. One arriving to an empty backlog is never refused
	 * for pressure — it is about to be written, not retained.
	 */
	#reserve(work: Work): boolean {
		const facts = this.#owner.admissionFacts();
		if (facts === null) return false;
		const retainedBytes = work.byteLength;
		if (!Number.isSafeInteger(retainedBytes) || retainedBytes <= 0) return false;
		if (this.#entries.length > 0) {
			if (this.#entries.length + 1 > MAX_HELD_INPUTS) return false;
			if (this.#retainedBytes + retainedBytes > this.#maxRetainedBytes) return false;
		}
		this.#entries.push({ work, facts, epoch: this.#epoch, retainedBytes, inFlight: false });
		this.#retainedBytes += retainedBytes;
		return true;
	}

	/** Take one operation through preparation, the final claim, and its one write. */
	#handOff(entry: HeldInput<Work, Facts>): "settled" | "kept" {
		const write = this.#owner.prepare(entry.work);
		if (write === null) return "settled";
		if (!this.#stillOwns(entry)) {
			// Preparation moved the facts this operation was admitted under, or its
			// subscription is gone: never write it late.
			this.#owner.refused();
			return "settled";
		}
		// Readiness is proven last of all, because preparation runs arbitrary owner code
		// that can start a redraw on its way past.
		const readiness = this.#readiness();
		// That read is owner code too: it can retire this subscription, replace the run,
		// or publish an A -> B -> A observation and still answer "ready". Ownership is
		// therefore re-proved AFTER it and before its answer is acted on, so an old pass
		// never cancels or consumes a replacement subscription's work.
		if (!this.#stillOwns(entry)) {
			this.#owner.refused();
			return "settled";
		}
		if (readiness === "unavailable") {
			this.#cancelUnready();
			return "settled";
		}
		// A redraw started during preparation: the operation stays counted, unwritten,
		// and at the FRONT of the queue for the next wake-up.
		if (readiness === "held") return "kept";
		write();
		return "settled";
	}

	/** True while one operation inside its handoff may still be written. */
	#stillOwns(entry: HeldInput<Work, Facts>): boolean {
		return this.#owner.isLive()
			&& entry.epoch === this.#epoch
			&& this.#owner.factsHold(entry.facts);
	}

	/**
	 * Whether the owner's surface may take input right now. A source that never
	 * offered a seam is always ready; one that did and cannot answer never is.
	 * Readiness only orders a redraw; it never authorizes a write.
	 */
	#readiness(): InputReadiness {
		const { offered, watch } = this.#observation;
		if (!offered) return "ready";
		if (watch === null) return "unavailable";
		try {
			return watch.isReady() ? "ready" : "held";
		} catch {
			return "unavailable";
		}
	}

	/** Fail closed for a seam that cannot answer: release everything, report one refusal. */
	#cancelUnready(): void {
		this.#discard();
		this.#owner.refused();
	}

	/** Take one entry out of the backlog and its byte total, if still queued. */
	#release(entry: HeldInput<Work, Facts>): void {
		entry.inFlight = false;
		const index = this.#entries.indexOf(entry);
		if (index < 0) return;
		this.#entries.splice(index, 1);
		this.#retainedBytes -= entry.retainedBytes;
	}

	#discard(): void {
		if (this.#entries.length === 0) return;
		this.#epoch += 1;
		this.#entries = [];
		this.#retainedBytes = 0;
	}

	#unsubscribe(watch: OwningHostInputReadinessWatch): void {
		try {
			watch.unsubscribe();
		} catch {
			// Contained: this seam observes a redraw and owns no session, viewer, or
			// transport resource, so its release is never retirement evidence.
		}
	}
}
