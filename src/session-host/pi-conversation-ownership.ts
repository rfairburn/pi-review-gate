import type { SessionHostNativeSession } from "./protocol";
import type { OwnedLiveSession, SavedSessionAdmission } from "./saved-sessions";
import { validatedNativeSession } from "./status-normalization";

/**
 * Which saved Pi conversation each hosted Pi row owns.
 *
 * One ledger per instance manager is the only writer of four per-row facts:
 *
 * - the admitted reservation (exact session id and file), held from enrolment
 *   until the row's creation definitively failed, its exact child exited, or a
 *   valid newer conversation superseded it;
 * - the current conversation tuple, null whenever no valid one is observed;
 * - the last accepted tuple, which decides epoch order and is never forgotten;
 * - the last accepted id as a duplicate fence, and the current file as deletion
 *   evidence. The file is revoked by every observation that does not restate it.
 *
 * The ledger never decides whether a process lives: it asks the capability it was
 * constructed with, so liveness has one owner. Hosted provider CLI rows own no Pi
 * conversation and are never enrolled. Nothing here runs foreign code, scans
 * processes, or reads files.
 */

/** An accepted conversation tuple. The current file is private to the ledger. */
export type PiConversationTuple = Readonly<Omit<SessionHostNativeSession, "currentFile">>;

/**
 * One row's conversation, always read live: a fence that awaited re-reads the
 * current facts through the same view. It stays readable after the row is
 * forgotten and offers no way to change anything.
 */
export interface PiConversationView {
	readonly current: PiConversationTuple | null;
	/** Last accepted tuple, retained across loss, disconnect, and exit. */
	readonly last: PiConversationTuple | undefined;
	/** Last accepted id, retained for duplicate fencing; never a UI badge. */
	readonly knownId: string | undefined;
}

/** The view of a row that can never own a Pi conversation. */
export const NO_PI_CONVERSATION: PiConversationView = Object.freeze({
	current: null, last: undefined, knownId: undefined,
});

/** What one accepted status said: an older reporter omits the conversation entirely. */
export type PiConversationReport =
	| { readonly kind: "omitted" }
	| { readonly kind: "reported"; readonly value: unknown };

/** What one accepted status changed. */
export type PiConversationTransition =
	/** Tuple and fences are unchanged; only the current-file evidence was revoked. */
	| { readonly kind: "file-revoked" }
	| {
		readonly kind: "bound";
		readonly name: string;
		/** The duplicate fence before this observation. */
		readonly previousKnownId: string | undefined;
		/** A conversation was already current immediately before this observation. */
		readonly held: boolean;
		/** First proof of exactly the saved conversation this row was admitted for. */
		readonly restored: boolean;
		/** The accepted id differs from the previous fence: a new observation episode. */
		readonly changed: boolean;
	}
	| {
		readonly kind: "unavailable";
		readonly reason: "missing" | "invalid" | "stale";
		/** The conversation that stopped being current, if one was. */
		readonly lostId: string | undefined;
	};

interface PiConversationBinding {
	current: PiConversationTuple | null;
	last: PiConversationTuple | undefined;
	knownId: string | undefined;
	currentFile: string | undefined;
	reservation: { readonly sessionId: string; readonly file: string } | undefined;
}

const ALREADY_OPEN = "already open in this host";

/** True only for the ledger's own known-owned duplicate refusal. */
export function isPiConversationAlreadyOpen(error: unknown): boolean {
	return error instanceof Error && error.message.includes(ALREADY_OPEN);
}

export class PiConversationOwnership {
	/** In enrolment order, which is the manager's row order; every census follows it. */
	readonly #bindings = new Map<string, PiConversationBinding>();
	readonly #processLive: (rowId: string) => boolean;

	/** `processLive` answers whether this row's own child exists and has not exited. */
	constructor(processLive: (rowId: string) => boolean) {
		this.#processLive = processLive;
	}

	/**
	 * Refuse an admission that an enrolled row already holds: a reservation (pending
	 * or live creation) with the same session id or exact file, or a live row whose
	 * last accepted conversation is the same one. An exited row never blocks
	 * reopening. The caller enrols in the same synchronous stretch.
	 */
	assertAvailable(admission: SavedSessionAdmission): void {
		for (const [rowId, binding] of this.#bindings) {
			const { reservation } = binding;
			const reserved = reservation !== undefined
				&& (reservation.sessionId === admission.sessionId || reservation.file === admission.file);
			if (reserved || (binding.knownId === admission.sessionId && this.#processLive(rowId))) {
				throw new Error(`session-host: the saved conversation is ${ALREADY_OPEN}`);
			}
		}
	}

	/** Start owning one row's conversation, reserving the admitted one when there is one. */
	enroll(rowId: string, admission?: SavedSessionAdmission): PiConversationView {
		if (this.#bindings.has(rowId)) {
			throw new Error("session-host: this row's Pi conversation is already owned");
		}
		const binding: PiConversationBinding = {
			current: null,
			last: undefined,
			knownId: undefined,
			currentFile: undefined,
			reservation: admission === undefined
				? undefined
				: { sessionId: admission.sessionId, file: admission.file },
		};
		this.#bindings.set(rowId, binding);
		return Object.freeze({
			get current() { return binding.current; },
			get last() { return binding.last; },
			get knownId() { return binding.knownId; },
		});
	}

	/** Apply the conversation part of one accepted status. */
	observe(rowId: string, report: PiConversationReport): PiConversationTransition {
		const binding = this.#enrolled(rowId);
		if (report.kind === "omitted") {
			// An older reporter cannot refresh current-file authority. Keep the display
			// and duplicate facts, but revoke the path observation.
			binding.currentFile = undefined;
			return { kind: "file-revoked" };
		}
		const next = validatedNativeSession(report.value);
		if (next === null) return this.#lose(binding, "missing");
		if (next === undefined) return this.#lose(binding, "invalid");
		const { currentFile, ...tuple } = next;
		const previous = binding.last;
		if (previous !== undefined && (tuple.epoch < previous.epoch
			|| (tuple.sessionId !== previous.sessionId && tuple.epoch <= previous.epoch))) {
			return this.#lose(binding, "stale");
		}
		// Never forget positive saved evidence for the SAME conversation.
		if (previous?.sessionId === tuple.sessionId && previous.persistence === "saved") tuple.persistence = "saved";
		const previousKnownId = binding.knownId;
		const held = binding.current !== null;
		const restored = previousKnownId === undefined && binding.reservation?.sessionId === tuple.sessionId;
		binding.current = Object.freeze(tuple);
		binding.last = binding.current;
		binding.currentFile = currentFile;
		// The accepted conversation replaces any older fence (native /new or /resume).
		binding.knownId = tuple.sessionId;
		// A valid newer conversation that supersedes the admitted one releases its
		// reservation: this row no longer represents that saved file, so it can be
		// opened again while the new conversation stays fenced. A reservation nothing
		// has been observed for is untouched.
		if (binding.reservation !== undefined && binding.reservation.sessionId !== tuple.sessionId) {
			binding.reservation = undefined;
		}
		return {
			kind: "bound", name: tuple.name, previousKnownId, held, restored,
			changed: previousKnownId !== tuple.sessionId,
		};
	}

	/**
	 * The reporter is gone: nothing is current and the file is no longer evidence.
	 * The reservation and the duplicate fence stay, because the child may still run.
	 * Returns the conversation that stopped being current, if one was.
	 */
	disconnect(rowId: string): string | undefined {
		return this.#revokeCurrent(this.#enrolled(rowId));
	}

	/**
	 * Release a reservation because no child of this row exists any more: its creation
	 * failed before one did, or the exact owned child exited. Idempotent.
	 */
	releaseReservation(rowId: string): void {
		const binding = this.#bindings.get(rowId);
		if (binding !== undefined) binding.reservation = undefined;
	}

	hasReservation(rowId: string): boolean {
		return this.#bindings.get(rowId)?.reservation !== undefined;
	}

	/** Stop owning a removed row's conversation. Its view keeps the last facts. */
	forget(rowId: string): void {
		this.#bindings.delete(rowId);
	}

	/**
	 * Known-owned conversations for launch admission and deletion fencing. Per row, in
	 * order: the reservation, the live current binding, and a retained id that is not
	 * the current one. Exited rows without a reservation contribute nothing.
	 */
	ownedSessions(): OwnedLiveSession[] {
		const sessions: OwnedLiveSession[] = [];
		for (const [rowId, { current, currentFile, knownId, reservation }] of this.#bindings) {
			if (reservation !== undefined) {
				// The initial exact admission stays its own paired binding. It is never
				// reused as the current native file after /new or /resume.
				sessions.push({ kind: "reservation", id: reservation.sessionId, file: reservation.file });
			}
			if (!this.#processLive(rowId)) continue;
			// Emit a current binding even when no tuple or path is available: deletion then
			// refuses instead of treating absence as evidence that this child is unrelated.
			sessions.push({
				kind: "current",
				...(current === null ? {} : { id: current.sessionId }),
				...(currentFile === undefined ? {} : { file: currentFile }),
			});
			// Keep the historical duplicate fence for launch admission, but never present
			// that retained id as deletion evidence.
			if (knownId !== undefined && knownId !== current?.sessionId) {
				sessions.push({ kind: "known-id", id: knownId });
			}
		}
		return sessions;
	}

	/**
	 * The census for deletion: {@linkcode ownedSessions} plus one explicit binding-less
	 * entry whenever any live child has no current tuple.
	 */
	deletionSessions(): OwnedLiveSession[] {
		const sessions = this.ownedSessions();
		for (const [rowId, binding] of this.#bindings) {
			if (binding.current === null && this.#processLive(rowId)) {
				sessions.push({});
				break;
			}
		}
		return sessions;
	}

	#enrolled(rowId: string): PiConversationBinding {
		const binding = this.#bindings.get(rowId);
		if (binding === undefined) throw new Error("session-host: this row owns no Pi conversation");
		return binding;
	}

	#lose(binding: PiConversationBinding, reason: "missing" | "invalid" | "stale"): PiConversationTransition {
		return { kind: "unavailable", reason, lostId: this.#revokeCurrent(binding) };
	}

	#revokeCurrent(binding: PiConversationBinding): string | undefined {
		const lostId = binding.current?.sessionId;
		binding.current = null;
		binding.currentFile = undefined;
		return lostId;
	}
}
