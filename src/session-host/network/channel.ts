/**
 * Bounded byte-channel contract shared by both ends of the inert peer
 * transport. A channel carries bytes only: no session permissions, capability
 * matrix, view-only policy, or controller lease exists here.
 *
 * `lane` is the exact lane negotiated on this connection. It never grants
 * anything: it only tells a caller which callback the receiving host used and
 * lets a sender verify it opened the lane it meant to use.
 *
 * `routes` is present (and `true`) only when this connection negotiated the
 * opt-in `pi-peer-routes-v1` subprotocol. Such a channel is still the `app`
 * lane; it only permits the fixed 4-byte route prefix on top of the unchanged
 * payload bound, and it buffers early inbound messages (bounded) until the
 * first `onMessage` handler is registered so an immediate peer hello is never
 * lost. Legacy channels keep their exact previous delivery semantics.
 */

import WebSocket from "ws";
import {
	peerError,
	peerMaxMessageBytes,
	type PeerAppLane,
	type PeerDiagnosticCode,
	type PeerTransportBounds,
} from "./protocol";
import type { PeerKey } from "./identity";

export interface PeerChannelClose {
	readonly code: number;
	readonly reason: string;
}

export interface PeerByteChannel {
	/** Exact peer identity verified on this connection. */
	readonly peerKey: PeerKey;
	/** Exact lane negotiated for this connection; metadata and content never mix. */
	readonly lane: PeerAppLane;
	/** `true` only when the opt-in routes transport was negotiated; absent otherwise. */
	readonly routes?: boolean;
	/**
	 * `true` only when `pi-peer-routes-messaging-v1` was negotiated (always with
	 * `routes: true`); absent otherwise. Capability only, never authority.
	 */
	readonly messaging?: boolean;
	/** Bounded display label from the peer certificate, never identity. */
	readonly label: string | null;
	readonly bufferedAmount: number;
	readonly closed: Promise<PeerChannelClose>;
	/**
	 * Queue bytes for delivery. Resolution means the bytes were written to the
	 * socket, not that the remote peer read or acknowledged them. Message size
	 * and outbound queue bounds are enforced before queueing.
	 */
	send(bytes: Uint8Array): Promise<void>;
	close(): Promise<void>;
	onMessage(handler: (bytes: Buffer) => void): () => void;
}

/** Bound and strip control characters from a remote close reason. */
export function sanitizePeerCloseReason(reason: Buffer | string | undefined): string {
	if (reason === undefined) return "";
	const text = Buffer.isBuffer(reason) ? reason.toString("utf8") : reason;
	return text.slice(0, 123).replace(/[\x00-\x1f\x7f]/g, "?");
}

export interface ByteChannelOptions {
	readonly ws: InstanceType<typeof WebSocket>;
	readonly peerKey: PeerKey;
	/** Negotiated lane; omitted means the unchanged legacy `app` lane. */
	readonly lane?: PeerAppLane;
	/** `true` only when `pi-peer-routes-v1` was actually negotiated on `ws`. */
	readonly routes?: boolean;
	/** `true` only when `pi-peer-routes-messaging-v1` was negotiated; requires `routes`. */
	readonly messaging?: boolean;
	/**
	 * The upgrade collector already refused inbound data on this socket, so the
	 * channel must dispatch nothing further while the close handshake runs.
	 */
	readonly initialInboundRefused?: boolean;
	/**
	 * Messages `ws` emitted before this channel existed (routes clients only).
	 * They are replayed through the same validation and bounds, in order, before
	 * any later message.
	 */
	readonly initialMessages?: ReadonlyArray<PeerEarlyMessage>;
	readonly label: string | null;
	readonly bounds: PeerTransportBounds;
	readonly isServer: boolean;
	readonly onFinalized: () => void;
	readonly diagnostic: (code: PeerDiagnosticCode) => void;
}

/** Conservative WebSocket control-frame overhead (header plus client mask). */
const CONTROL_FRAME_OVERHEAD = 32;

/** One raw message observed before its channel existed. */
export interface PeerEarlyMessage {
	readonly data: WebSocket.RawData;
	readonly isBinary: boolean;
}

/** Fixed count bound for inbound messages held before the first handler. */
export const MAX_EARLY_INBOUND_MESSAGES = 256;

/**
 * Byte bound for inbound messages held before the first handler. It reuses the
 * existing per-connection queue bound rather than adding a new tunable.
 */
export function maxEarlyInboundBytes(bounds: PeerTransportBounds): number {
	return bounds.maxOutboundQueueBytes;
}

function rawDataBytes(data: WebSocket.RawData): Buffer {
	return Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
}

/** Byte length of one raw message without copying fragmented data. */
export function rawDataLength(data: WebSocket.RawData): number {
	if (Buffer.isBuffer(data)) return data.length;
	if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.length, 0);
	return (data as ArrayBuffer).byteLength;
}

export function createPeerByteChannel(options: ByteChannelOptions): PeerByteChannel {
	const { ws, peerKey, label, bounds, onFinalized, diagnostic } = options;
	// The lane is a fixed closed set: an unknown value is refused rather than
	// carried as an unvalidated label.
	const lane: PeerAppLane = options.lane ?? "app";
	if (lane !== "app" && lane !== "content") throw peerError("INVALID_ARGUMENT");
	if (options.routes !== undefined && typeof options.routes !== "boolean") throw peerError("INVALID_ARGUMENT");
	const routes = options.routes === true;
	// Routes always run the legacy `app` lane; there is no routed content lane.
	if (routes && lane !== "app") throw peerError("INVALID_ARGUMENT");
	if (options.messaging !== undefined && typeof options.messaging !== "boolean") throw peerError("INVALID_ARGUMENT");
	const messaging = options.messaging === true;
	// Messaging is an extension of the routes transport only.
	if (messaging && !routes) throw peerError("INVALID_ARGUMENT");
	const maxMessageBytes = peerMaxMessageBytes(bounds, routes);
	const handlers = new Set<(bytes: Buffer) => void>();
	let resolveClosed: (value: PeerChannelClose) => void = () => undefined;
	const closed = new Promise<PeerChannelClose>((resolve) => {
		resolveClosed = resolve;
	});
	let closePromise: Promise<void> | null = null;
	let finalized = false;
	// Declared before finalize so a close can always discard held messages.
	let early: Buffer[] | null = options.routes === true ? [] : null;
	let earlyBytes = 0;
	let pendingControlBytes = 0;

	const finalize = (code: number, reason: Buffer | string | undefined): void => {
		if (finalized) return;
		finalized = true;
		pendingControlBytes = 0;
		// Held routes messages belong to a dead connection now; a handler that
		// registers after close must never see them.
		if (early !== null) {
			early.length = 0;
			earlyBytes = 0;
		}
		const info = Object.freeze({ code, reason: sanitizePeerCloseReason(reason) });
		resolveClosed(info);
		onFinalized();
		diagnostic("app_channel_closed");
	};

	ws.on("error", () => {
		// The close event owns finalization; an error must never become unhandled.
	});
	ws.on("close", (code: number, reason: Buffer) => finalize(code, reason));
	ws.on("ping", (data: WebSocket.RawData) => {
		if (ws.readyState !== WebSocket.OPEN) return;
		const payload = Buffer.isBuffer(data)
			? data
			: Array.isArray(data)
				? Buffer.concat(data)
				: Buffer.from(data as ArrayBuffer);
		const controlBytes = payload.length + CONTROL_FRAME_OVERHEAD;
		if (ws.bufferedAmount + pendingControlBytes + controlBytes > bounds.maxOutboundQueueBytes) {
			try {
				ws.terminate();
			} catch {
				// Already gone.
			}
			finalize(1006, "control queue bound");
			return;
		}
		pendingControlBytes += controlBytes;
		const releaseControl = (): void => {
			pendingControlBytes = Math.max(0, pendingControlBytes - controlBytes);
		};
		try {
			ws.pong(payload, !options.isServer, (error?: Error) => {
				releaseControl();
				if (!error) return;
				try {
					ws.terminate();
				} catch {
					// Already gone.
				}
				finalize(1006, "control send failed");
			});
		} catch {
			releaseControl();
			try {
				ws.terminate();
			} catch {
				// Already gone.
			}
			finalize(1006, "control send failed");
		}
	});
	const dispatch = (bytes: Buffer): boolean => {
		for (const handler of [...handlers]) {
			try {
				handler(bytes);
			} catch {
				try {
					ws.close(1011, "handler failed");
				} catch {
					// Already closing.
				}
				return false;
			}
		}
		return true;
	};

	// Routes channels hold inbound messages until the first handler registers so
	// an immediate peer hello is never dropped. `null` means deliver directly,
	// which is always the legacy behavior.
	// Latched before any refusal close: `ws.close()` starts the handshake but
	// does not stop ws from emitting messages it has already parsed.
	let inboundRefused = options.initialInboundRefused === true;
	let earlyFlushScheduled = false;
	const earlyByteBound = maxEarlyInboundBytes(bounds);

	const onWsMessage = (data: WebSocket.RawData, isBinary: boolean): void => {
		if (inboundRefused) return;
		// The negotiated message bound is enforced here as well as by ws itself: a
		// client that offered routes must accept the prefixed size before it
		// knows the outcome, so a legacy outcome still keeps the exact bound.
		// Size is checked before type, exactly as an exact-bound ws receiver
		// does, so an oversized text message also takes the latched 1009 path.
		if (rawDataLength(data) > maxMessageBytes) {
			inboundRefused = true;
			try {
				ws.close(1009, "message too big");
			} catch {
				// Already closing.
			}
			return;
		}
		if (!isBinary) {
			try {
				ws.close(1003, "unsupported message");
			} catch {
				// Already closing.
			}
			return;
		}
		const bytes = rawDataBytes(data);
		if (early !== null) {
			if (early.length + 1 > MAX_EARLY_INBOUND_MESSAGES || earlyBytes + bytes.length > earlyByteBound) {
				inboundRefused = true;
				early = [];
				earlyBytes = 0;
				try {
					ws.close(1008, "inbound buffer bound");
				} catch {
					// Already closing.
				}
				return;
			}
			early.push(bytes);
			earlyBytes += bytes.length;
			return;
		}
		dispatch(bytes);
	};

	const flushEarly = (): void => {
		earlyFlushScheduled = false;
		const queued = early;
		if (queued === null) return;
		// Messages that arrive while flushing stay queued behind earlier ones;
		// delivery is synchronous here, so ordering is preserved.
		// Stop as soon as the connection is no longer open, including when a
		// handler closes the channel mid-flush.
		while (queued.length > 0 && !inboundRefused && !finalized && ws.readyState === WebSocket.OPEN) {
			const bytes = queued.shift() as Buffer;
			earlyBytes -= bytes.length;
			if (!dispatch(bytes)) {
				queued.length = 0;
				break;
			}
		}
		queued.length = 0;
		early = null;
		earlyBytes = 0;
	};

	for (const message of options.initialMessages ?? []) onWsMessage(message.data, message.isBinary);
	ws.on("message", onWsMessage);

	const channel: PeerByteChannel = {
		peerKey,
		label,
		lane,
		...(routes ? { routes: true } : {}),
		...(messaging ? { messaging: true } : {}),
		get bufferedAmount() {
			return ws.bufferedAmount + pendingControlBytes;
		},
		closed,
		send(bytes: Uint8Array): Promise<void> {
			if (finalized || ws.readyState !== WebSocket.OPEN) {
				return Promise.reject(peerError("CHANNEL_NOT_OPEN"));
			}
			if (!(bytes instanceof Uint8Array)) return Promise.reject(peerError("INVALID_ARGUMENT"));
			if (bytes.length > maxMessageBytes) return Promise.reject(peerError("MESSAGE_TOO_LARGE"));
			if (ws.bufferedAmount + pendingControlBytes + bytes.length > bounds.maxOutboundQueueBytes) {
				return Promise.reject(peerError("OUTBOUND_QUEUE_FULL"));
			}
			return new Promise<void>((resolve, reject) => {
				try {
					ws.send(bytes, { binary: true }, (error?: Error) => {
						if (error) reject(peerError("SEND_FAILED"));
						else resolve();
					});
				} catch {
					reject(peerError("SEND_FAILED"));
				}
			});
		},
		close(): Promise<void> {
			if (closePromise) return closePromise;
			closePromise = (async () => {
				if (finalized || ws.readyState === WebSocket.CLOSED) {
					finalize(1000, "");
					return;
				}
				if (ws.readyState === WebSocket.OPEN) {
					try {
						ws.close(1000);
					} catch {
						try {
							ws.terminate();
						} catch {
							// Already gone.
						}
						finalize(1006, "terminated");
						return;
					}
					const closedInTime = await new Promise<boolean>((resolve) => {
						let done = false;
						const timer = setTimeout(() => {
							if (done) return;
							done = true;
							resolve(false);
						}, bounds.closeTimeoutMs);
						timer.unref?.();
						closed.then(() => {
							if (done) return;
							done = true;
							clearTimeout(timer);
							resolve(true);
						});
					});
					if (!closedInTime) {
						try {
							ws.terminate();
						} catch {
							// Already gone.
						}
						finalize(1006, "terminated");
					}
					return;
				}
				try {
					ws.terminate();
				} catch {
					// Already gone.
				}
				finalize(1006, "terminated");
			})();
			return closePromise;
		},
		onMessage(handler: (bytes: Buffer) => void): () => void {
			if (typeof handler !== "function") throw peerError("INVALID_ARGUMENT");
			handlers.add(handler);
			if (early !== null && !earlyFlushScheduled) {
				// Deliver held messages after registration returns, so the caller
				// always holds its unsubscribe function before its handler runs.
				earlyFlushScheduled = true;
				queueMicrotask(flushEarly);
			}
			return () => {
				handlers.delete(handler);
			};
		},
	};
	return channel;
}
