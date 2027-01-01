/**
 * The one selected outgoing content stream of a peer coordinator: what was
 * deliberately selected, whether it can be streamed, and when its local resources
 * are proven gone.
 *
 * This module owns the deliberate target and its latest viewport, the epoch that
 * fences every attempt, the spent attempt that must not be silently retried, the
 * single reconciler, the one pending open, the live endpoint and its published view,
 * the native input and copy gate of that endpoint, and the sticky evidence of a
 * retirement that could not be confirmed. It borrows a {@link DestinationLease} to
 * open a channel and never owns, connects, or disposes the connection behind it. The
 * coordinator supplies the viewer's input preference and the shutdown barrier, and
 * keeps the incoming content endpoint, destinations, rosters, and saved settings.
 *
 * - Every attempt is fenced by the epoch it was started for. A later selection, a
 *   lost connection, or a roster that no longer holds the target advances the epoch,
 *   so a late channel, acknowledgement, or viewport can never publish.
 * - A replaced endpoint is released, and its bounded retirement registered, before the
 *   replacing call returns. The reconciler joins that retirement before it opens
 *   another channel, so a burst of selections never stacks opens or subscriptions.
 * - An attempt that reached the network is spent for its epoch. Only a new selection
 *   or a genuine reachability change arms another one.
 * - Nothing here pairs, prompts, connects, or replaces a pin, and an unconfirmed
 *   release is never forgotten.
 */

import { isRecord } from "../../record-guard";
import type { PeerByteChannel } from "./channel";
import { peerKeysEqual } from "./identity";
import type {
	PeerContentController,
	PeerContentObservation,
	PeerContentReason,
	PeerContentState,
	PeerContentTarget,
	PeerContentViewport,
	PeerNativeCopyReceipt,
	PeerNativeInputRequest,
	PeerNativeInputTarget,
	PeerNativeIoCallbacks,
	PeerSelectedContent,
	PeerViewerNativeInputPolicy,
} from "./peer-content";
import type { DestinationLease } from "./peer-destinations";
import { nativeInputModesEqual, nativeInputTargetChanged, readNativeInputRequest } from "./peer-native-input";
import { isPeerTransportError } from "./protocol";
import {
	isSessionContentViewerError,
	type attachSessionContentViewer,
	type NativeInputNotSentReason,
	type NativeInputSendResult,
	type SessionContentViewer,
} from "./session-content-client";
import {
	DEFAULT_SESSION_CONTENT_BOUNDS,
	nativeIoSourceEquals,
	type NativeIoCompletedCopy,
	type NativeIoInputSource,
	type SessionContentSnapshot,
} from "./session-content-protocol";

export interface PeerContentStreamOptions {
	/** Borrow the connection serving one destination id, or null when none is open. */
	readonly borrow: (hostId: string) => DestinationLease | null;
	readonly attachViewer: typeof attachSessionContentViewer;
	/** Fixture-only substitution of an already authenticated content channel. */
	readonly wrapChannel?: (channel: PeerByteChannel) => PeerByteChannel;
	/** Absent means display only: no native capability is offered and both primitives stay inert. */
	readonly nativeIo?: PeerNativeIoCallbacks;
	/** This viewer's effective remote input/copy preference right now (fail closed). */
	readonly viewerInputEnabled: () => boolean;
	/** Own work that no command is waiting for until it settles. */
	readonly trackWork: (work: Promise<void>) => void;
	/** Advisory display observation; a throw is contained. */
	readonly changed?: (observation: PeerContentObservation) => void;
}

/**
 * One live endpoint and the lease on the connection it was opened over. The lease is
 * kept so every publication can re-prove that connection, its pin, and this side's
 * identity instead of trusting what held when the channel opened.
 */
interface ContentEndpoint {
	/** The intent this endpoint was opened for. */
	readonly epoch: number;
	/** The exact tuple this endpoint may accept content for. */
	readonly target: PeerContentTarget;
	readonly channel: PeerByteChannel;
	readonly viewer: SessionContentViewer;
	/** The borrowed connection, which this endpoint must never close. */
	readonly lease: DestinationLease;
}

/** A viewport dimension this endpoint can actually ask the owner for. */
function isContentDimension(value: unknown, max: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

/**
 * Validate and copy one requested selection. Nothing is ever inferred here: a
 * target this contract cannot represent is refused as an invalid selection rather
 * than partially adopted, defaulted to a local row, or matched to a sibling.
 */
function normalizeContentTarget(value: unknown): PeerContentTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, selectionGeneration, cols, rows } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (typeof hostRunId !== "string" || hostRunId.length === 0) return null;
	if (typeof rowId !== "string" || rowId.length === 0) return null;
	if (
		typeof selectionGeneration !== "number"
		|| !Number.isSafeInteger(selectionGeneration)
		|| selectionGeneration < 0
	) return null;
	if (!isContentDimension(cols, DEFAULT_SESSION_CONTENT_BOUNDS.maxCols)) return null;
	if (!isContentDimension(rows, DEFAULT_SESSION_CONTENT_BOUNDS.maxRows)) return null;
	return Object.freeze({ hostId, hostRunId, rowId, selectionGeneration, cols, rows });
}

function sameContentTarget(left: PeerContentTarget, right: PeerContentTarget): boolean {
	return left.hostId === right.hostId
		&& left.hostRunId === right.hostRunId
		&& left.rowId === right.rowId
		&& left.selectionGeneration === right.selectionGeneration
		&& left.cols === right.cols
		&& left.rows === right.rows;
}

/**
 * Map one failed content-channel open onto a fixed code. A content open never
 * asks a human: its per-connection server-key approver rejects, so a missing or
 * changed key is reported as such and nothing is retried or re-prompted.
 */
function contentOpenReason(error: unknown): PeerContentReason {
	if (!isPeerTransportError(error)) return "open-failed";
	switch (error.code) {
		case "PEER_KEY_CHANGED":
		case "PEER_KEY_MISMATCH":
			return "key-changed";
		case "PEER_KEY_REJECTED":
		case "PEER_KEY_CANCELLED":
		case "PEER_KEY_APPROVER_FAILED":
			return "key-unavailable";
		case "APP_REFUSED":
			return error.statusCode === 403 ? "not-authorized" : "open-failed";
		default:
			return "open-failed";
	}
}

/** Map one retired content viewer failure onto a fixed code. */
function contentViewerReason(error: unknown): PeerContentReason {
	if (isSessionContentViewerError(error)) {
		switch (error.code) {
			case "refused":
				return "owner-refused";
			case "timeout":
				return "subscription-timeout";
			case "protocol-violation":
				return "protocol-violation";
			case "send-failed":
				return "send-failed";
			case "transfer-failed":
				return "transfer-failed";
			case "channel-closed":
			case "unavailable":
				return "content-lost";
			case "stopped":
				return "connection-lost";
		}
	}
	return contentOpenReason(error);
}

/** One fixed, truthful pre-delegate refusal; never a claim that nothing happened later. */
function nativeInputNotSent(reason: NativeInputNotSentReason): NativeInputSendResult {
	return { status: "not-sent", reason };
}

/**
 * Everything that must hold on a borrowed connection before a content channel may
 * be opened or used for a target: a complete CURRENT roster whose exact owner run
 * contains the exact owner row, a remembered pin equal to the key the live metadata
 * channel actually proved, and this side's current identity matching that
 * connection. Every failure is a fixed reason with no fallback selection.
 */
function targetRefusal(lease: DestinationLease, target: PeerContentTarget): PeerContentReason | null {
	const roster = lease.observation();
	if (roster.state !== "current" || roster.rows === null) return "roster-unavailable";
	if (roster.hostRunId === null) return "roster-unavailable";
	if (roster.hostRunId !== target.hostRunId) return "run-changed";
	if (!roster.rows.some((row) => row.id === target.rowId)) return "row-unavailable";
	return lease.keyRefusal() ?? lease.identityRefusal();
}

/**
 * Re-prove everything an ALREADY opened endpoint was authorized against. This is the
 * after-await half of {@link targetRefusal}, not a second, weaker fence.
 */
function endpointRefusal(endpoint: ContentEndpoint): PeerContentReason | null {
	if (!endpoint.lease.connected()) return "connection-lost";
	const refusal = targetRefusal(endpoint.lease, endpoint.target);
	if (refusal !== null) return refusal;
	if (!peerKeysEqual(endpoint.channel.peerKey, endpoint.lease.peerKey)) return "key-changed";
	return null;
}

/** The one selected content stream for one coordinator lifecycle. */
export class PeerContentStream {
	readonly #options: PeerContentStreamOptions;
	/** Immutable for the lifecycle: there is no setter, registry, or per-endpoint copy. */
	readonly #nativeIo: PeerNativeIoCallbacks | null;
	/** The caller's whole surface. It exists before any selection and allocates nothing. */
	readonly controller: PeerContentController = {
		selectContent: (target) => this.#select(target),
		updateContentViewport: (viewport) => this.#updateViewport(viewport),
		readContent: () => this.#read(),
		readNativeInputTarget: () => this.#readNativeInputTarget(),
		sendNativeInput: (request) => this.#sendNativeInput(request),
		readViewerNativeInputPolicy: () => this.#readInputPolicy(),
	};

	/** The deliberate target; kept while unavailable, null only when nothing is selected. */
	#desired: PeerContentTarget | null = null;
	#state: PeerContentState = "none";
	#reason: PeerContentReason | null = null;
	#view: PeerSelectedContent | undefined;
	/** Advanced whenever the current intent ends, so a superseded attempt can never publish. */
	#epoch = 0;
	/**
	 * The epoch whose real network attempt is SPENT and must not be silently retried.
	 * Cleared by a new selection and by any genuine reachability change, so an existing
	 * recovery may restore the same deliberate target once, while ordinary repeated
	 * roster updates never restart a failed stream.
	 */
	#spentEpoch: number | null = null;

	/** True while the ONE reconciler task is running. */
	#pumping = false;
	/** True when the newest intent still needs a reconciler pass (latest-only work). */
	#dirty = false;
	/** Abort signal of the ONE pending channel open, if any. */
	#opening: AbortController | null = null;
	#endpoint: ContentEndpoint | null = null;
	/** Bounded retirement of earlier endpoints, still owned and undecided. */
	#retirement: Promise<void> | null = null;
	/**
	 * Sticky for the lifecycle: a local release could not be positively confirmed. A
	 * closed transport is never taken as proof that an endpoint's own resources are gone.
	 */
	#cleanupUnconfirmed = false;
	#closed = false;

	/**
	 * Advances when a publication changes the written source or the observed input modes,
	 * and when the viewer's input preference changes. An admission captured under an older
	 * generation never completes, even if caller code restored the same source (A -> B -> A)
	 * or preference (Off -> On). Ordinary output does not advance it.
	 */
	#inputGeneration = 0;
	/** The effective input preference last applied, with its own public change generation. */
	#inputEnabled = false;
	#inputPolicyGeneration = 0;

	constructor(options: PeerContentStreamOptions) {
		this.#options = options;
		this.#nativeIo = options.nativeIo === undefined
			? null
			: Object.freeze({ authorizeInput: options.nativeIo.authorizeInput, onCopy: options.nativeIo.onCopy });
	}

	/** Both endpoints advertise only the callback pair admitted at construction. */
	get supportsNativeIo(): boolean {
		return this.#nativeIo !== null;
	}

	// ------------------------------------------------------------- lifecycle

	/** Close admission synchronously. A later selection, resize, or completion is inert. */
	latchClosed(): void {
		this.#closed = true;
	}

	/**
	 * Shutdown: clear the selection and release its endpoint before the caller's first
	 * await. The release itself settles through the tracked work, never here.
	 */
	stop(): void {
		this.#closed = true;
		this.#desired = null;
		this.#dirty = false;
		this.#endIntent("none", null);
		this.#publish();
	}

	read(): { readonly quiescent: boolean; readonly settled: boolean } {
		const settled = !this.#cleanupUnconfirmed && this.#endpoint === null;
		return {
			/** No open, endpoint, or retirement owns state that a storage protection change could race. */
			quiescent: settled && this.#retirement === null && this.#opening === null,
			/** No endpoint is held, and no release so far was left unconfirmed. */
			settled,
		};
	}

	// ----------------------------------------------------- destination events

	/**
	 * The connection serving this id is gone. The view clears and its endpoint retires at
	 * once; the deliberate selection stays as an honest `unavailable`, so an existing
	 * automatic recovery may restore exactly that target. `removed` always re-publishes:
	 * a re-added destination has a different id and cannot inherit this selection.
	 */
	connectionLost(hostId: string, removed = false): void {
		if (this.#desired === null || this.#desired.hostId !== hostId) return;
		// Losing the connection re-arms the selection even when content was ALREADY
		// unavailable. Otherwise a later current roster for the same run and row would be
		// rejected as already attempted and the automatic reconnect could never restore it.
		const changed = this.#endpoint !== null
			|| this.#state !== "unavailable"
			|| this.#reason !== "connection-lost"
			|| this.#spentEpoch !== null
			|| removed;
		this.#endIntent("unavailable", "connection-lost");
		if (changed) this.#publish();
	}

	/**
	 * Re-check the one deliberate selection against a fresh roster. A reachable target is
	 * handed to the reconciler, which decides whether it still needs an attempt. A target
	 * that stopped being reachable is re-armed even when content is already unavailable, so
	 * recovery does not depend on whether the content channel or the roster noticed first,
	 * while an unchanged repeat never restarts a spent attempt. It is never a new
	 * connection, a different row, or a rewritten target.
	 */
	observationChanged(hostId: string): void {
		if (this.#closed) return;
		const desired = this.#desired;
		if (desired === null || desired.hostId !== hostId) return;
		const lease = this.#options.borrow(hostId);
		const refusal = lease === null ? "destination-unavailable" : targetRefusal(lease, desired);
		if (refusal === null) {
			this.#requestPump();
			return;
		}
		const streaming = this.#endpoint !== null || this.#state === "current";
		if (!streaming && this.#reason === refusal && this.#spentEpoch === null) return;
		this.#endIntent("unavailable", refusal);
		this.#publish();
	}

	// ------------------------------------------------- selection and display

	/**
	 * Immutable copy of the single global content observation. The published viewport
	 * itself is the endpoint's own deep-frozen object and is handed over unchanged.
	 */
	#read(): PeerContentObservation {
		const target = this.#desired;
		const view = this.#view;
		return Object.freeze({
			target: target === null ? null : Object.freeze({ ...target }),
			state: this.#state,
			view: view === undefined ? undefined : Object.freeze({ ...view }),
			reason: this.#reason,
		});
	}

	/** Display only: it cannot steal focus or selection, and a throw never gates content state. */
	#publish(): void {
		const { changed } = this.#options;
		if (changed === undefined) return;
		try {
			changed(this.#read());
		} catch {
			// The observation is advisory; the state it describes already landed.
		}
	}

	#select(target: PeerContentTarget | null): void {
		if (this.#closed) return;
		if (target === null) {
			// Local sessions and passive viewing select nothing. Clearing is immediate and
			// queues no remote notice beyond this endpoint's own bounded retirement.
			this.#replaceIntent(null, "none", null);
			return;
		}
		const next = normalizeContentTarget(target);
		if (next === null) {
			// An unusable selection is reported, never guessed at: no local row, no
			// sibling destination, and no partial adoption of the fields that did look
			// representable.
			this.#replaceIntent(null, "unavailable", "invalid-selection");
			return;
		}
		const desired = this.#desired;
		// A stale generation from a superseded UI selection changes nothing at all.
		if (desired !== null && next.selectionGeneration < desired.selectionGeneration) return;
		// Re-selecting the identical target is a no-op. It never tears down and
		// reopens a live stream, and it is never a disguised retry of a stream that
		// already failed or was lost: only a new selection or a fresh roster
		// observation of the already-selected target can start another attempt.
		if (desired !== null && sameContentTarget(desired, next)) return;
		this.#replaceIntent(next, "connecting", null);
	}

	/**
	 * Replace the intent synchronously: the current view is gone, a pending open is
	 * abandoned, and the previous endpoint's bounded retirement is registered before
	 * this call returns, so a late acknowledgement for the old target can never
	 * resurrect it and one click can never queue unbounded work.
	 */
	#replaceIntent(desired: PeerContentTarget | null, state: PeerContentState, reason: PeerContentReason | null): void {
		this.#desired = desired;
		this.#endIntent(state, reason);
		this.#publish();
		if (desired !== null) this.#requestPump();
	}

	#updateViewport(viewport: PeerContentViewport): void {
		if (this.#closed) return;
		const desired = this.#desired;
		if (desired === null) return;
		if (!isRecord(viewport)) return;
		if (viewport.selectionGeneration !== desired.selectionGeneration) return;
		if (
			!isContentDimension(viewport.cols, DEFAULT_SESSION_CONTENT_BOUNDS.maxCols)
			|| !isContentDimension(viewport.rows, DEFAULT_SESSION_CONTENT_BOUNDS.maxRows)
		) return;
		if (viewport.cols === desired.cols && viewport.rows === desired.rows) return;
		// Latest-only: the newest size replaces the pending one, and an endpoint that is
		// not attached yet picks these dimensions up when it attaches. No per-resize
		// promise, and no re-derivation of the owner's canonical geometry.
		this.#desired = Object.freeze({ ...desired, cols: viewport.cols, rows: viewport.rows });
		const endpoint = this.#endpoint;
		if (endpoint !== null && endpoint.epoch === this.#epoch) {
			try {
				endpoint.viewer.resize(viewport.cols, viewport.rows);
			} catch {
				// An endpoint that already retired ignores a resize; an invalid size was
				// refused above. Either way nothing accumulates and nothing restarts.
			}
		}
		this.#publish();
	}

	// ----------------------------------------------------- state transitions

	/** True only while this intent still owns the single content selection. */
	#current(epoch: number): boolean {
		return !this.#closed && this.#epoch === epoch;
	}

	/**
	 * End the current intent and arm a fresh one: nothing opened for the old epoch may
	 * publish, its attempt no longer counts as spent, and its resources start retiring.
	 */
	#endIntent(state: PeerContentState, reason: PeerContentReason | null): void {
		this.#epoch += 1;
		this.#spentEpoch = null;
		this.#view = undefined;
		this.#state = state;
		this.#reason = reason;
		this.#retire();
	}

	/**
	 * The current intent cannot be streamed. `spentEpoch` is null only when the refusal
	 * happened BEFORE the attempt touched the network: that target simply was not
	 * reachable yet, so a later roster observation of it may complete the selection. A
	 * real attempt stays spent until the operator selects again or reachability changes.
	 */
	#fail(reason: PeerContentReason, spentEpoch: number | null): void {
		this.#spentEpoch = spentEpoch;
		this.#view = undefined;
		this.#state = "unavailable";
		this.#reason = reason;
		this.#retire();
		this.#publish();
	}

	/**
	 * Release the pending open and the current endpoint as bounded, tracked, owned work.
	 * It never disposes the borrowed connection, never touches the metadata channel, and
	 * never waits for a remote acknowledgement.
	 */
	#retire(): void {
		const endpoint = this.#endpoint;
		const opening = this.#opening;
		this.#endpoint = null;
		this.#opening = null;
		if (opening !== null) {
			try {
				opening.abort();
			} catch {
				// The attempt already settled.
			}
		}
		if (endpoint === null) return;
		const previous = this.#retirement;
		const retirement = (async (): Promise<void> => {
			const results = await Promise.allSettled([
				...(previous === null ? [] : [previous]),
				endpoint.viewer.stop(),
			]);
			if (results.some((result) => result.status === "rejected")) this.#cleanupUnconfirmed = true;
		})();
		this.#retirement = retirement;
		this.#options.trackWork(retirement);
		const release = (): void => {
			if (this.#retirement === retirement) this.#retirement = null;
		};
		void retirement.then(release, release);
	}

	// ------------------------------------------------------------ reconciler

	/**
	 * Ask the ONE reconciler for a pass over the NEWEST intent.
	 *
	 * There is exactly one reconciler task, independent of the epoch. Replacing a
	 * selection never starts a second one: it marks the work dirty, aborts the superseded
	 * open, and registers the superseded endpoint's retirement, and the running task joins
	 * that retirement and then consumes only the newest intent. An arbitrary burst of
	 * selections therefore has at most one outstanding reconciler and one outstanding open.
	 */
	#requestPump(): void {
		if (this.#closed) return;
		this.#dirty = true;
		if (this.#pumping) return;
		this.#pumping = true;
		// The reconciler never rejects into the harness: an unexpected fault can leave
		// local resources whose release cannot be proven, so it becomes sticky cleanup
		// uncertainty instead of an unhandled rejection or a claim of a settled close.
		const pass = this.#runPump().then(
			(): undefined => undefined,
			(): undefined => {
				this.#cleanupUnconfirmed = true;
				return undefined;
			},
		);
		this.#options.trackWork(pass);
	}

	/**
	 * The one tracked reconciler task. It stays the single owner of content work until
	 * nothing is dirty any more, so every pass it runs is inside the promise shutdown
	 * awaits, and a request that landed while a pass was unwinding still gets its pass.
	 */
	async #runPump(): Promise<void> {
		try {
			for (;;) {
				await this.#reconcile();
				if (!this.#dirty || this.#closed) return;
			}
		} finally {
			this.#pumping = false;
		}
	}

	/**
	 * Each pass works on the newest intent only, and re-runs when a newer one landed while
	 * it was awaiting, so supersession converges instead of stacking attempts.
	 */
	async #reconcile(): Promise<void> {
		while (this.#dirty) {
			this.#dirty = false;
			if (this.#closed) return;
			const epoch = this.#epoch;
			if (this.#desired === null) return;
			if (!this.#needsAttempt(epoch)) continue;
			const retiring = this.#retirement;
			if (retiring !== null) {
				// One superseded endpoint retires (bounded by its own deadline) before
				// another subscription is installed, so replacements can never stack.
				try {
					await retiring;
				} catch {
					// The retirement recorded its own uncertainty; nothing is retried here.
				}
				if (this.#closed) return;
				// Superseded while joining: loop and consume the newest intent instead.
				if (this.#epoch !== epoch) {
					this.#dirty = true;
					continue;
				}
				if (this.#desired === null) return;
				if (!this.#needsAttempt(epoch)) continue;
			}
			await this.#open(epoch);
			if (this.#closed) return;
			// A replacement that landed during the attempt is handled by the next pass.
			if (this.#epoch !== epoch) this.#dirty = true;
		}
	}

	/**
	 * False while this exact intent is already streaming or its real attempt is spent: no
	 * second stream, and no silent retry until something re-arms the intent.
	 */
	#needsAttempt(epoch: number): boolean {
		if (this.#endpoint !== null && this.#endpoint.epoch === epoch) return false;
		return this.#spentEpoch !== epoch;
	}

	/**
	 * Open ONE endpoint for one intent. Every fact the attempt depends on is checked
	 * before and re-checked after each await, so a superseded or falsified attempt
	 * attaches nothing and a late channel is closed instead. The reconciler joins the
	 * superseded endpoint's retirement first, so this is the only outstanding open.
	 */
	async #open(epoch: number): Promise<void> {
		if (!this.#current(epoch)) return;
		let target = this.#desired;
		if (target === null) return;
		const lease = this.#options.borrow(target.hostId);
		const refusal = lease === null ? "destination-unavailable" : targetRefusal(lease, target);
		if (lease === null || refusal !== null) {
			if (this.#current(epoch)) this.#fail(refusal ?? "destination-unavailable", null);
			return;
		}
		// A genuinely reachable retained target is opening now. Do not publish a
		// stale missing-row refusal while its first viewport is still awaited.
		// This changes no authority, attempt ownership, or retry/rearm decision.
		this.#state = "connecting";
		this.#reason = null;
		const abort = new AbortController();
		this.#opening = abort;
		let channel: PeerByteChannel;
		try {
			// A routed connection opens its content stream at once, and that answer is used
			// without giving up the turn.
			const opening = lease.openContent(abort.signal);
			channel = opening instanceof Promise ? await opening : opening;
		} catch (error) {
			if (this.#opening === abort) this.#opening = null;
			if (this.#current(epoch)) this.#fail(contentOpenReason(error), epoch);
			return;
		}
		if (this.#opening === abort) this.#opening = null;
		const { wrapChannel } = this.#options;
		if (wrapChannel !== undefined) {
			// A refused substitution attaches nothing and reports the same fixed open
			// failure as a refused upgrade.
			try {
				channel = wrapChannel(channel);
			} catch {
				await this.#abandon(epoch, channel, "open-failed");
				return;
			}
		}
		// Re-read the newest viewport intent, then re-prove the exact connection this
		// attempt borrowed and the exact TLS identity the content channel proved.
		target = this.#desired;
		if (target === null) {
			await this.#abandon(epoch, channel, "destination-unavailable");
			return;
		}
		// A lost or replaced connection is its own honest reason: the target fence can
		// still succeed on what the destination shows now while the connection this
		// attempt was authorized against is gone, and that attempt must never attach.
		if (!lease.addressed() || !lease.connected()) {
			await this.#abandon(epoch, channel, "connection-lost");
			return;
		}
		const refusalAfter = targetRefusal(lease, target);
		if (refusalAfter !== null) {
			await this.#abandon(epoch, channel, refusalAfter);
			return;
		}
		if (!this.#current(epoch)) {
			await this.#abandon(epoch, channel, "connection-lost");
			return;
		}
		if (channel.lane !== "content" || !peerKeysEqual(channel.peerKey, lease.peerKey)) {
			await this.#abandon(epoch, channel, "key-changed");
			return;
		}
		// `live` is assigned right after attach, so no viewport, input, or copy can be
		// admitted against a half-built endpoint.
		let live: ContentEndpoint | null = null;
		let viewer: SessionContentViewer;
		try {
			viewer = this.#options.attachViewer({
				channel,
				hostRunId: target.hostRunId,
				sessionId: target.rowId,
				cols: target.cols,
				rows: target.rows,
				onSnapshot: (snapshot): void => {
					if (live !== null) this.#onSnapshot(live, snapshot);
				},
				...(this.#nativeIo === null
					? {}
					: {
						nativeIo: {
							authorizeInput: (expected: NativeIoInputSource): boolean => (
								live !== null && this.#authorizeInput(live, expected)
							),
							onCopy: (copy: NativeIoCompletedCopy): void => {
								if (live !== null) this.#routeCopy(live, copy);
							},
						},
					}),
			});
		} catch {
			// Attaching refused before a handler was installed: only this channel is closed.
			await this.#abandon(epoch, channel, "owner-refused");
			return;
		}
		const endpoint: ContentEndpoint = Object.freeze({ epoch, target, channel, viewer, lease });
		live = endpoint;
		this.#endpoint = endpoint;
		const retired = (): void => this.#onEndpointClosed(endpoint);
		void viewer.closed.then(retired, retired);
		this.#publish();
		try {
			await viewer.ready;
		} catch (error) {
			if (!this.#current(epoch) || this.#endpoint !== endpoint) return;
			this.#fail(contentViewerReason(error), epoch);
			return;
		}
		if (!this.#current(epoch) || this.#endpoint !== endpoint) return;
		// Readiness is an await too, so everything is re-proved before it is announced.
		const staleAuthority = endpointRefusal(endpoint);
		if (staleAuthority !== null) {
			if (this.#current(epoch)) this.#fail(staleAuthority, epoch);
			return;
		}
		// `ready` is this viewer's exact `subscribed` acknowledgement. It never means a
		// frame was written, observed, or rendered: `current` requires a complete view.
		if (this.#view !== undefined) this.#state = "current";
		this.#reason = null;
		this.#publish();
	}

	/**
	 * Close a channel that will never be attached. The reconciler stays occupied until that
	 * bounded LOCAL close settles: an abandoned channel is still owned work, so no
	 * replacement may open while it is outstanding, and an unconfirmed close stays a real
	 * failure.
	 */
	async #abandon(epoch: number, channel: PeerByteChannel, reason: PeerContentReason): Promise<void> {
		const closing = (async (): Promise<void> => {
			try {
				await channel.close();
			} catch {
				this.#cleanupUnconfirmed = true;
			}
		})();
		if (this.#current(epoch)) this.#fail(reason, epoch);
		this.#options.trackWork(closing);
		await closing;
	}

	// ------------------------------------------------------- endpoint events

	/**
	 * Publish, or refuse to publish, one viewport handed over by the live endpoint.
	 *
	 * A view becomes `current` only while the endpoint still proves every authority
	 * fact it was opened against. Anything else stops publication immediately, with the
	 * endpoint retired and no stale frame kept up as a substitute.
	 */
	#onSnapshot(endpoint: ContentEndpoint, snapshot: SessionContentSnapshot | undefined): void {
		// Only the endpoint still owned here can publish a view.
		if (this.#endpoint !== endpoint || this.#epoch !== endpoint.epoch) return;
		if (snapshot === undefined) {
			// The endpoint cleared its published view while still selected.
			this.#fail("content-lost", endpoint.epoch);
			return;
		}
		const { target } = endpoint;
		if (snapshot.meta.hostRunId !== target.hostRunId || snapshot.meta.sessionId !== target.rowId) {
			// The endpoint validates its own tuple; this is a second fence, not a filter:
			// content that is not the selected run and row is never displayed.
			this.#fail("protocol-violation", endpoint.epoch);
			return;
		}
		const staleAuthority = endpointRefusal(endpoint);
		if (staleAuthority !== null) {
			this.#fail(staleAuthority, endpoint.epoch);
			return;
		}
		const previousMeta = this.#view?.snapshot.meta;
		if (this.#nativeIo !== null && previousMeta !== undefined
			&& nativeInputTargetChanged(previousMeta, snapshot.meta)) {
			this.#inputGeneration += 1;
		}
		this.#view = Object.freeze({
			hostId: target.hostId,
			selectionGeneration: target.selectionGeneration,
			snapshot,
		});
		this.#state = "current";
		this.#reason = null;
		this.#publish();
	}

	/**
	 * The endpoint reported its own retirement. Its `closed` settles only after the
	 * local channel close settled, so this is confirmation of LOCAL cleanup and never a
	 * claim about the remote owner. A channel that died is never silently reopened.
	 */
	#onEndpointClosed(endpoint: ContentEndpoint): void {
		if (this.#endpoint !== endpoint) return;
		this.#endpoint = null;
		if (!this.#current(endpoint.epoch)) return;
		this.#fail("connection-lost", endpoint.epoch);
	}

	// --------------------------------------------------- native input / copy

	/**
	 * Record an actual effective change of the viewer's input preference. Each change, On
	 * -> Off and Off -> On alike, also ends every admission captured before it.
	 */
	noteInputPolicy(): void {
		const enabled = this.#options.viewerInputEnabled();
		if (enabled === this.#inputEnabled) return;
		this.#inputEnabled = enabled;
		this.#inputPolicyGeneration += 1;
		this.#inputGeneration += 1;
	}

	#readInputPolicy(): PeerViewerNativeInputPolicy {
		// Re-derived on every read: a lifecycle latch that has not been recorded yet
		// still reads Off, and never as a stale On.
		this.noteInputPolicy();
		return Object.freeze({
			enabled: this.#inputEnabled && this.#nativeIo !== null,
			generation: this.#inputPolicyGeneration,
		});
	}

	/**
	 * True only while this exact endpoint still owns the single current selection and
	 * every authority fact it was opened against still holds. This is the same fence the
	 * publishing path uses, never a second or weaker one.
	 */
	#endpointHolds(endpoint: ContentEndpoint): boolean {
		return this.#endpoint === endpoint && this.#current(endpoint.epoch) && endpointRefusal(endpoint) === null;
	}

	/**
	 * The endpoint's own complete, currently published native input target, described
	 * immutably. Nothing is derived from a newer selection and nothing here is authority.
	 */
	#inputTarget(endpoint: ContentEndpoint): PeerNativeInputTarget | null {
		const { target, viewer } = endpoint;
		// A legacy endpoint with no native IO primitives simply offers none: its
		// display behavior is untouched and no input or copy is ever described.
		if (typeof viewer.readNativeInputSource !== "function") return null;
		const view = this.#view;
		if (view === undefined) return null;
		if (view.hostId !== target.hostId) return null;
		if (view.selectionGeneration !== target.selectionGeneration) return null;
		const meta = view.snapshot.meta;
		if (meta.subscriptionId !== viewer.subscriptionId) return null;
		if (meta.hostRunId !== target.hostRunId || meta.sessionId !== target.rowId) return null;
		const published = meta.inputSource;
		if (published === undefined || published === null) return null;
		// The endpoint's own negotiated, descriptive source must be the SAME semantic
		// source as the published view's; no text, object, or sequence identity is
		// involved, so ordinary output never blocks typing.
		const source = viewer.readNativeInputSource();
		if (source === undefined) return null;
		if (!nativeIoSourceEquals(source, published)) return null;
		return Object.freeze({
			hostId: target.hostId,
			selectionGeneration: target.selectionGeneration,
			subscriptionId: viewer.subscriptionId,
			source: published,
			inputModes: meta.inputModes,
		});
	}

	/**
	 * The composed per-write input gate handed to the viewer endpoint. It runs for EVERY
	 * protected input write that endpoint makes, so it combines this stream's own fences
	 * with the caller's dynamic written-source proof, and re-proves the fences AFTER that
	 * proof returns because it is arbitrary caller code that may reenter.
	 */
	#authorizeInput(endpoint: ContentEndpoint, expected: NativeIoInputSource): boolean {
		const nativeIo = this.#nativeIo;
		if (nativeIo === null) return false;
		if (!this.#options.viewerInputEnabled()) return false;
		if (!this.#endpointHolds(endpoint)) return false;
		const before = this.#inputTarget(endpoint);
		if (before === null) return false;
		// The endpoint hands over its own current published source; it must be the
		// exact source of this whole target, never a newer or older one.
		if (!nativeIoSourceEquals(expected, before.source)) return false;
		const generation = this.#inputGeneration;
		let allowed: boolean;
		try {
			allowed = nativeIo.authorizeInput(before) === true;
		} catch {
			return false;
		}
		if (!allowed) return false;
		// The proof may have resized, switched selection or focus, revoked a pin,
		// replaced the destination, changed the preference, or published a different
		// source and still returned `true`. Re-prove everything, without comparing
		// snapshot objects or sequences (ordinary output must not block typing).
		if (!this.#options.viewerInputEnabled()) return false;
		if (!this.#endpointHolds(endpoint)) return false;
		if (generation !== this.#inputGeneration) return false;
		const after = this.#inputTarget(endpoint);
		if (after === null) return false;
		if (!nativeIoSourceEquals(expected, after.source)) return false;
		return nativeInputModesEqual(before.inputModes, after.inputModes);
	}

	/**
	 * Descriptive facts for the caller, never permission and never a proof: this is
	 * PURE description of the one current endpoint, so the caller's own dynamic
	 * proof may call it again from inside that proof without recursing.
	 */
	#readNativeInputTarget(): PeerNativeInputTarget | undefined {
		if (this.#nativeIo === null) return undefined;
		// While this viewer's remote input/copy is Off there is no target to describe.
		if (!this.#options.viewerInputEnabled()) return undefined;
		const endpoint = this.#endpoint;
		if (endpoint === null) return undefined;
		if (!this.#endpointHolds(endpoint)) return undefined;
		return this.#inputTarget(endpoint) ?? undefined;
	}

	/**
	 * Submit one caller-normalized input to the SAME viewer endpoint that published
	 * the target. The caller's own expected source and modes are what the wire
	 * carries: this method never substitutes the owner's current facts for them and
	 * never retargets one stream's input onto another. Everything that can be proven
	 * before a write is proven before the delegate is invoked; once it is invoked, an
	 * unknown outcome stays `unknown` instead of a false `not-sent`.
	 */
	async #sendNativeInput(request: PeerNativeInputRequest): Promise<NativeInputSendResult> {
		const nativeIo = this.#nativeIo;
		if (nativeIo === null) return nativeInputNotSent("not-negotiated");
		let expected: PeerNativeInputRequest | null;
		try {
			expected = readNativeInputRequest(request);
		} catch {
			// A hostile getter, revoked proxy, or otherwise throwing argument is a
			// refusal, never a rejected call from this seam.
			expected = null;
		}
		if (expected === null) return nativeInputNotSent("invalid-input");
		// Off refuses before anything is handed to the endpoint, without touching the
		// connection or the owner.
		if (!this.#options.viewerInputEnabled()) return nativeInputNotSent("unauthorized");
		const endpoint = this.#endpoint;
		// Feature-detect the endpoint's own optional primitives: an older endpoint
		// keeps its exact display behavior and simply cannot accept input.
		if (endpoint === null
			|| typeof endpoint.viewer.sendInput !== "function"
			|| typeof endpoint.viewer.readNativeInputSource !== "function") {
			return nativeInputNotSent("not-negotiated");
		}
		if (!this.#endpointHolds(endpoint)) return nativeInputNotSent("not-ready");
		const before = this.#inputTarget(endpoint);
		if (before === null) return nativeInputNotSent("not-ready");
		// The caller's expectation must BE this endpoint's current target, field by
		// field. A different host handle, generation, subscription, source, or mode set
		// is a stale or foreign request, never something to reinterpret.
		if (expected.hostId !== before.hostId
			|| expected.selectionGeneration !== before.selectionGeneration
			|| expected.subscriptionId !== before.subscriptionId
			|| !nativeIoSourceEquals(expected.source, before.source)) {
			return nativeInputNotSent("stale-source");
		}
		if (!nativeInputModesEqual(expected.inputModes, before.inputModes)) {
			return nativeInputNotSent("stale-modes");
		}
		const generation = this.#inputGeneration;
		let allowed: boolean;
		try {
			allowed = nativeIo.authorizeInput(before) === true;
		} catch {
			return nativeInputNotSent("unauthorized");
		}
		if (!allowed) return nativeInputNotSent("unauthorized");
		// Nothing is handed to the endpoint for facts that moved while the caller's proof
		// ran, including an A -> B -> A change that present equality cannot see.
		if (!this.#options.viewerInputEnabled()) return nativeInputNotSent("unauthorized");
		if (!this.#endpointHolds(endpoint)) return nativeInputNotSent("stale-source");
		if (generation !== this.#inputGeneration) return nativeInputNotSent("stale-source");
		const after = this.#inputTarget(endpoint);
		if (after === null) return nativeInputNotSent("not-ready");
		if (!nativeIoSourceEquals(expected.source, after.source)) {
			return nativeInputNotSent("stale-source");
		}
		if (!nativeInputModesEqual(expected.inputModes, after.inputModes)) {
			return nativeInputNotSent("stale-modes");
		}
		try {
			// The endpoint re-proves its own state, this exact source/modes pair, and the
			// composed gate immediately before every protected write.
			return await endpoint.viewer.sendInput({
				source: expected.source,
				inputModes: expected.inputModes,
				kind: expected.kind,
				text: expected.text,
			});
		} catch {
			// The delegate was invoked, so bytes may already exist: never report a false
			// "nothing happened", and never retry, replay, reconnect, or re-grant.
			return { status: "unknown" };
		}
	}

	/**
	 * Forward one atomically assembled copy to the caller's callback ONLY while it is
	 * still the current endpoint, selection, subscription, and exact published source.
	 * There is no dispatch-order heuristic, broadcast, OSC 52 emission, local clipboard
	 * write, or owner-local fallback: a copy that cannot prove all of that is dropped.
	 */
	#routeCopy(endpoint: ContentEndpoint, copy: NativeIoCompletedCopy): void {
		const nativeIo = this.#nativeIo;
		if (nativeIo === null) return;
		// While this viewer's remote input/copy is Off a completed copy is dropped
		// here: no clipboard write is requested. Nothing is cancelled on the owner.
		if (!this.#options.viewerInputEnabled()) return;
		if (!this.#endpointHolds(endpoint)) return;
		if (copy.subscriptionId !== endpoint.viewer.subscriptionId) return;
		const target = this.#inputTarget(endpoint);
		if (target === null) return;
		// Exact semantic equality of the WHOLE source, checked once more on the
		// completed data: a source change while the pages arrived never hands an
		// older copy to a newer view.
		if (!nativeIoSourceEquals(copy.source, target.source)) return;
		const receipt: PeerNativeCopyReceipt = Object.freeze({
			subscriptionId: copy.subscriptionId,
			copyId: copy.copyId,
			sequence: copy.sequence,
			source: copy.source,
			dispatchId: copy.dispatchId,
			event: copy.event,
			hostId: target.hostId,
			selectionGeneration: target.selectionGeneration,
		});
		try {
			nativeIo.onCopy(receipt);
		} catch {
			// The caller's own clipboard/focus proof and any OS write stay its business;
			// nothing is retried, replayed, or fallen back to here.
		}
	}
}
