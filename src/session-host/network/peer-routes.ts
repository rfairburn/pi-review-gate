/**
 * Single-hop peer routing and virtual channels over one negotiated
 * `pi-peer-routes-v1` transport (issue #788).
 *
 * The caller (coordinator) negotiates the route transport, then hands each
 * already-authenticated raw {@link PeerByteChannel} to {@link PeerRoutes.attach}.
 * Every binary message on that raw transport carries a 4-byte big-endian
 * uint32 stream prefix:
 *
 * - `0`          — the original roster payload, unmodified after the prefix.
 *                  `attach` returns this stream as an ordinary unframed
 *                  channel so the existing roster caller is unchanged.
 * - `0xffffffff` — one UTF-8 JSON control object (exact shapes below).
 * - other ids    — one virtual `app` or `content` channel payload, unchanged
 *                  after the prefix.
 *
 * Control objects (exact key sets, nothing else is accepted):
 *
 * - `{type:"hello",label,bidirectional,reverse,allowRelay}` — sent first and on
 *   change by both ends. `reverse` is the dialer's permission for the acceptor
 *   to view the dialer; an acceptor always sends `false`.
 * - `{type:"add",keyId,label}` / `{type:"remove",keyId}` — one reachable direct
 *   origin by canonical SPKI base64. Only direct origins are advertised.
 * - `{type:"open",id,lane,target,forwarded}` — payload may follow at once (no
 *   acknowledgement). `target` is an advertised key for relay access
 *   (`forwarded:false`), or `""` for a relay leg (`forwarded:true`) or a direct
 *   reverse view by the acceptor (`forwarded:false`).
 * - `{type:"close",id}` — close or refuse one virtual channel.
 *
 * Virtual ids are strictly increasing: odd from the dialer starting at 1, even
 * from the acceptor starting at 2. A write guard may skip allocated ids,
 * even before the first open reaches the wire.
 * Forwarding is never chained: a relay only
 * advertises and serves its direct connections, and a forwarded leg is always
 * terminated locally.
 *
 * Authority stays local. Every local-owner access (reverse view, being
 * relayed, being a viewer that may see advertisements) is decided by the
 * injected `authorize` and the local settings, revalidated on every flag,
 * grant, hello, and connection change, including for already-open channels.
 * No address is ever carried: routes name keys only. Accepted channels carry
 * the IMMEDIATE peer key; the caller authorizes them again.
 *
 * Live peer messaging (SessionPeers / SessionSend) runs only on a transport
 * that negotiated `pi-peer-routes-messaging-v1` (`raw.messaging === true`), on
 * the reserved stream {@link PEER_MESSAGING_STREAM_ID}; see `peer-messaging.ts`
 * for the frames. A link carries messages only while BOTH of its ends have
 * bidirectional sync on and authorize each other (each end announces its own
 * decision with `allow`), regardless of who dialed. Direct links are preferred:
 * a host that has any direct connection to a target never relays to it. One
 * hub hop needs relay hosts on the hub, `allowHostRelay` on both spokes, both
 * spoke links messaging-usable, and the hub's current messaging `reach`
 * announcements in both directions (never the roster advertisements, which
 * keep their unchanged view semantics); the hub forwards each
 * request id at most once and never chains. Origins and targets are bound to
 * proven keys (`sessionPeerHostId`), revalidated on every change, and a send
 * that may have left this host is reported `unknown`, never replayed.
 *
 * A `list` request that asks for background counts is the one request with a
 * second attempt. An older host or hub refuses its body without acting on it,
 * so a `refused` answer is followed once by the original `list` request, under
 * the same time bound and with every link and relay check applied again. The
 * result is not remembered: a refusal can also be a passing permission state,
 * and a remembered one would hide the counts for the life of the connection.
 */

import { createPublicKey } from "node:crypto";
import { logApplicationEvent, type ApplicationEvent } from "../application-events";
import { MAX_PEER_DESTINATIONS } from "../peer-destination-id";
import {
	SESSION_PEER_TIMEOUT_MS,
	isSessionPeerHostId,
	sessionPeerHostId,
	type SessionPeerRequest,
	type SessionPeerResponse,
} from "../session-peer";
import {
	DEFAULT_PEER_TRANSPORT_BOUNDS,
	ROUTE_PREFIX_BYTES,
	isBoundedPeerKeyId,
	isPeerTransportError,
	isValidPeerLabel,
	peerError,
	type PeerAppLane,
} from "./protocol";
import {
	PEER_MESSAGING_MAX_PENDING,
	PEER_MESSAGING_MAX_REACH_PER_CONNECTION,
	PEER_MESSAGING_STREAM_ID,
	decodePeerMessagingFrame,
	encodePeerMessagingAllow,
	encodePeerMessagingReach,
	encodePeerMessagingRequest,
	encodePeerMessagingResponse,
	peerMessagingFailure,
	peerMessagingRequestBound,
	peerMessagingWantsBackground,
	validatePeerMessagingRequest,
	validatePeerMessagingResponse,
} from "./peer-messaging";
import { isWellFormedPeerKey, peerKeyFromSpki, type PeerKey } from "./identity";
import type { PeerByteChannel, PeerChannelClose } from "./channel";
import { relayedSendOutcome, type NetworkEventReason } from "./network-events";

/** Payload bound per message; identical to the legacy message bound. */
export const PEER_ROUTE_MAX_PAYLOAD_BYTES = DEFAULT_PEER_TRANSPORT_BOUNDS.maxWebSocketMessageBytes;
/** Raw message bound, permitted only on a negotiated route transport. */
export const PEER_ROUTE_MAX_FRAME_BYTES = PEER_ROUTE_MAX_PAYLOAD_BYTES + ROUTE_PREFIX_BYTES;
export const PEER_ROUTE_ROSTER_STREAM_ID = 0;
export const PEER_ROUTE_CONTROL_STREAM_ID = 0xffff_ffff;
export const PEER_ROUTE_MAX_STREAM_ID = 0xffff_fffe;
/** Bound on one encoded control object. */
export const PEER_ROUTE_MAX_CONTROL_BYTES = 4096;
/** Base virtual stream budget and maximum number of app streams per connection. */
export const PEER_ROUTE_MAX_STREAMS_PER_CONNECTION = 64;
// A viewer can open a terminal and switch selection while all rosters are live.
const PEER_ROUTE_CONTENT_HEADROOM = 2;
/** Advertisements accepted from one connection. */
export const PEER_ROUTE_MAX_ADS_PER_CONNECTION = 64;
/** Even with routing off, negotiated rosters occupy both direct connection budgets. */
export const PEER_ROUTE_MAX_CONNECTIONS = MAX_PEER_DESTINATIONS + DEFAULT_PEER_TRANSPORT_BOUNDS.maxConnections;
/** Bytes buffered for one virtual channel before its first handler exists. */
export const PEER_ROUTE_MAX_PENDING_BYTES = 262_144;
/** Frames buffered for one virtual channel before its first handler exists (empty payloads count). */
export const PEER_ROUTE_MAX_PENDING_FRAMES = 256;

export interface PeerRoute {
	/** Destination identity (for learned routes, as asserted by `via`). */
	readonly key: PeerKey;
	readonly label: string;
	/** `null` for a direct reverse view; otherwise the advertising relay. */
	readonly via: PeerKey | null;
	open(lane: PeerAppLane): PeerByteChannel;
}

export interface PeerRoutesSettings {
	readonly bidirectionalSyncEnabled: boolean;
	readonly relayHostsEnabled: boolean;
	readonly allowHostRelay: boolean;
}

export interface PeerRoutesOptions {
	readonly ownKey: PeerKey;
	readonly label: string;
	/** Local owner access decision for one immediate peer. */
	readonly authorize: (peer: PeerKey) => boolean;
	/** Dialer-side request for the local owner to consider granting reverse view. */
	readonly requestReverse: (peer: PeerKey, label: string, signal: AbortSignal) => void;
	/**
	 * Local incoming virtual channel; `peerKey` is the immediate peer.
	 * `dialer` is true when the local end dialed the carrying route transport.
	 */
	readonly accept: (channel: PeerByteChannel, dialer: boolean) => void;
	/** Routes or messaging hosts changed. */
	readonly changed: () => void;
	/**
	 * Local answer to one validated peer message request. `fromHostId` is derived
	 * from the proven origin key (the immediate peer, or the origin a hub proved
	 * and currently advertises). Without this callback every request is answered
	 * `unavailable`; a hub still forwards. The signal aborts on timeout, link
	 * loss, or revocation; the answer is then discarded.
	 */
	readonly onMessage?: (
		fromHostId: string,
		request: SessionPeerRequest,
		signal: AbortSignal,
	) => Promise<SessionPeerResponse>;
	/** Bound for one message exchange; defaults to and may not exceed `SESSION_PEER_TIMEOUT_MS`. */
	readonly messageTimeoutMs?: number;
}

interface Hello {
	readonly label: string;
	readonly bidirectional: boolean;
	readonly reverse: boolean;
	readonly allowRelay: boolean;
}

interface Ad {
	readonly key: PeerKey;
	readonly label: string;
}

type StreamKind =
	| "accepted-reverse"
	| "accepted-forwarded"
	| "relay-in"
	| "relay-out"
	| "route-reverse"
	| "route-learned";

interface SentAd {
	readonly provider: Conn;
	readonly label: string;
}

interface Conn {
	readonly raw: PeerByteChannel;
	/** True when the local end dialed this connection. */
	readonly dialer: boolean;
	readonly remote: PeerKey;
	readonly streams: Map<number, Stream>;
	readonly sentAds: Map<string, SentAd>;
	readonly recvAds: Map<string, Ad>;
	remoteHello: Hello | null;
	sentHello: string | null;
	nextLocalId: number;
	lastRemoteId: number;
	dropped: boolean;
	readonly stream0Handlers: Set<(bytes: Buffer) => void>;
	/** True only when `pi-peer-routes-messaging-v1` was negotiated. */
	readonly messaging: boolean;
	sentAllow: boolean | null;
	remoteAllow: boolean;
	nextRequestId: number;
	lastRemoteRequestId: number;
	/** Requests this end sent on this connection, awaiting a response. */
	readonly outbound: Map<number, Outbound>;
	/** Requests received on this connection that are being served or forwarded. */
	readonly inbound: Map<number, Inbound>;
	/** Hub side: messaging-relay announcements sent here, key id → serving connection. */
	readonly sentReach: Map<string, Conn>;
	/** Spoke side: origins this hub currently announces as messaging-reachable. */
	readonly recvReach: Set<string>;
	/**
	 * Last short-lived end or refusal of each view on this connection. A view that
	 * keeps failing the same way stays visible once and then drops to debug.
	 */
	readonly viewEnds: Map<string, NetworkEventReason>;
}

interface Outbound {
	readonly conn: Conn;
	readonly id: number;
	readonly requestType: SessionPeerRequest["type"];
	/** The request accepts background fields in its listing. */
	readonly background: boolean;
	/** Final destination key id. */
	readonly target: string;
	/** True when `conn` is a hub that forwards to `target`. */
	readonly relayed: boolean;
	readonly responderHostId: string;
	/** Hub leg: the inbound request this outbound forwards; `null` for a local request. */
	readonly forward: Inbound | null;
	readonly finish: (response: SessionPeerResponse) => void;
	possiblySent: boolean;
	settled: boolean;
	timer: ReturnType<typeof setTimeout> | null;
	detach: (() => void) | null;
}

interface Inbound {
	readonly conn: Conn;
	readonly id: number;
	readonly requestType: SessionPeerRequest["type"];
	/** Proven origin key id a hub delivered for; `""` when the origin is `conn.remote`. */
	readonly origin: string;
	/** Hub leg target key id; `""` when served locally. */
	readonly forwardTarget: string;
	forward: Outbound | null;
	readonly controller: AbortController | null;
	timer: ReturnType<typeof setTimeout> | null;
	done: boolean;
	/** Hub leg of a session message only: its stable id and when it arrived. */
	readonly relayedSend: { readonly messageId: string; readonly receivedAt: number } | null;
}

interface Stream {
	readonly conn: Conn;
	readonly id: number;
	readonly lane: PeerAppLane;
	readonly kind: StreamKind;
	/** Relay-in and learned-route target key id; empty otherwise. */
	readonly target: string;
	partner: Stream | null;
	readonly handlers: Set<(bytes: Buffer) => void>;
	readonly pending: Buffer[];
	pendingBytes: number;
	drainScheduled: boolean;
	finalized: boolean;
	resolveClosed: (info: PeerChannelClose) => void;
	readonly closed: Promise<PeerChannelClose>;
	channel: PeerByteChannel | null;
	readonly openedAt: number;
	/** Payload this host carried, counted on the viewer's leg of a relayed view only. */
	relayedFrames: number;
	relayedBytes: number;
}

interface RouteEntry {
	readonly provider: Conn;
	readonly route: PeerRoute;
	label: string;
}

interface ReverseRequest {
	readonly controller: AbortController;
}

const REVOKED: PeerChannelClose = Object.freeze({ code: 1008, reason: "route revoked" });
const NORMAL: PeerChannelClose = Object.freeze({ code: 1000, reason: "" });
const REMOTE_CLOSED: PeerChannelClose = Object.freeze({ code: 1000, reason: "remote closed" });
const TRANSPORT_LOST: PeerChannelClose = Object.freeze({ code: 1006, reason: "transport closed" });
const HANDLER_FAILED: PeerChannelClose = Object.freeze({ code: 1011, reason: "handler failed" });

/** A view that lived this long was working, so its end starts a new incident. */
const SETTLED_VIEW_MS = 60_000;

function viewKey(stream: Stream): string {
	return `${stream.kind}:${stream.lane}:${stream.target}`;
}

function viewEndReason(info: PeerChannelClose): NetworkEventReason {
	if (info === REMOTE_CLOSED) return "peer-closed";
	if (info === TRANSPORT_LOST) return "disconnected";
	if (info === REVOKED) return "rejected";
	return info === HANDLER_FAILED ? "error" : "closed";
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function frame(id: number, payload: Uint8Array): Buffer {
	const out = Buffer.allocUnsafe(ROUTE_PREFIX_BYTES + payload.length);
	out.writeUInt32BE(id, 0);
	out.set(payload, ROUTE_PREFIX_BYTES);
	return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.getPrototypeOf(value) === Object.prototype;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	if (own.length !== keys.length) return false;
	return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

/** Canonical SPKI base64 key id → identity; anything else is null. */
function canonicalPeerKey(keyId: unknown): PeerKey | null {
	if (!isBoundedPeerKeyId(keyId)) return null;
	try {
		const der = Buffer.from(keyId, "base64");
		if (der.toString("base64") !== keyId) return null;
		// Must be real SubjectPublicKeyInfo DER that re-encodes to the same bytes.
		const reencoded = createPublicKey({ key: der, format: "der", type: "spki" }).export({ type: "spki", format: "der" });
		if (!der.equals(reencoded)) return null;
		const key = peerKeyFromSpki(der);
		return key.keyId === keyId ? key : null;
	} catch {
		return null;
	}
}

/** Local refusals raised before any byte was queued. */
function definitelyNotSent(error: unknown): boolean {
	return (
		isPeerTransportError(error) &&
		(error.code === "CHANNEL_NOT_OPEN" ||
			error.code === "INVALID_ARGUMENT" ||
			error.code === "MESSAGE_TOO_LARGE" ||
			error.code === "OUTBOUND_QUEUE_FULL")
	);
}

function isLane(value: unknown): value is PeerAppLane {
	return value === "app" || value === "content";
}

function isStreamId(value: unknown): value is number {
	return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= PEER_ROUTE_MAX_STREAM_ID;
}

type Control =
	| { readonly type: "hello"; readonly hello: Hello }
	| { readonly type: "add"; readonly key: PeerKey; readonly label: string }
	| { readonly type: "remove"; readonly keyId: string }
	| {
			readonly type: "open";
			readonly id: number;
			readonly lane: PeerAppLane;
			readonly target: string;
			readonly forwarded: boolean;
	  }
	| { readonly type: "close"; readonly id: number };

/** Strict decoder: exact key sets and types, or null. */
function decodeControl(payload: Buffer): Control | null {
	if (payload.length === 0 || payload.length > PEER_ROUTE_MAX_CONTROL_BYTES) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8.decode(payload));
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) return null;
	switch (parsed.type) {
		case "hello": {
			if (!hasExactKeys(parsed, ["type", "label", "bidirectional", "reverse", "allowRelay"])) return null;
			const { label, bidirectional, reverse, allowRelay } = parsed;
			if (!isValidPeerLabel(label)) return null;
			if (typeof bidirectional !== "boolean" || typeof reverse !== "boolean" || typeof allowRelay !== "boolean") {
				return null;
			}
			return { type: "hello", hello: { label, bidirectional, reverse, allowRelay } };
		}
		case "add": {
			if (!hasExactKeys(parsed, ["type", "keyId", "label"])) return null;
			const key = canonicalPeerKey(parsed.keyId);
			if (!key || !isValidPeerLabel(parsed.label)) return null;
			return { type: "add", key, label: parsed.label };
		}
		case "remove": {
			if (!hasExactKeys(parsed, ["type", "keyId"])) return null;
			if (!canonicalPeerKey(parsed.keyId)) return null;
			return { type: "remove", keyId: parsed.keyId as string };
		}
		case "open": {
			if (!hasExactKeys(parsed, ["type", "id", "lane", "target", "forwarded"])) return null;
			const { id, lane, target, forwarded } = parsed;
			if (!isStreamId(id) || !isLane(lane) || typeof forwarded !== "boolean") return null;
			if (typeof target !== "string") return null;
			if (target !== "" && !canonicalPeerKey(target)) return null;
			return { type: "open", id, lane, target, forwarded };
		}
		case "close": {
			if (!hasExactKeys(parsed, ["type", "id"])) return null;
			if (!isStreamId(parsed.id)) return null;
			return { type: "close", id: parsed.id };
		}
		default:
			return null;
	}
}

function validateSettings(settings: PeerRoutesSettings): PeerRoutesSettings {
	if (
		settings === null ||
		typeof settings !== "object" ||
		typeof settings.bidirectionalSyncEnabled !== "boolean" ||
		typeof settings.relayHostsEnabled !== "boolean" ||
		typeof settings.allowHostRelay !== "boolean"
	) {
		throw peerError("INVALID_ARGUMENT");
	}
	return Object.freeze({
		bidirectionalSyncEnabled: settings.bidirectionalSyncEnabled,
		relayHostsEnabled: settings.relayHostsEnabled,
		allowHostRelay: settings.allowHostRelay,
	});
}

/**
 * Framing and single-hop routing over negotiated route transports. One
 * instance serves every route transport of the local owner.
 */
export class PeerRoutes {
	readonly #options: PeerRoutesOptions;
	#settings: PeerRoutesSettings = Object.freeze({
		bidirectionalSyncEnabled: false,
		relayHostsEnabled: false,
		allowHostRelay: false,
	});
	readonly #conns = new Set<Conn>();
	readonly #routes = new Map<string, RouteEntry>();
	#routeList: readonly PeerRoute[] = Object.freeze([]);
	readonly #reverseRequests = new Map<string, ReverseRequest>();
	#closed = false;
	#depth = 0;
	#flushing = false;
	#needReconcile = false;
	#routesDirty = false;
	readonly #callbacks: Array<() => void> = [];
	#authCache: Map<string, boolean> | null = null;
	readonly #ownHostId: string;
	readonly #messageTimeoutMs: number;
	readonly #hostIds = new Map<string, string>();
	#messagingHostList: readonly string[] = Object.freeze([]);

	constructor(options: PeerRoutesOptions) {
		if (
			options === null ||
			typeof options !== "object" ||
			!isWellFormedPeerKey(options.ownKey) ||
			!isValidPeerLabel(options.label) ||
			typeof options.authorize !== "function" ||
			typeof options.requestReverse !== "function" ||
			typeof options.accept !== "function" ||
			typeof options.changed !== "function" ||
			(options.onMessage !== undefined && typeof options.onMessage !== "function") ||
			(options.messageTimeoutMs !== undefined &&
				(!Number.isSafeInteger(options.messageTimeoutMs) ||
					options.messageTimeoutMs <= 0 ||
					options.messageTimeoutMs > SESSION_PEER_TIMEOUT_MS))
		) {
			throw peerError("INVALID_ARGUMENT");
		}
		this.#options = options;
		this.#ownHostId = sessionPeerHostId(options.ownKey.keyId);
		this.#messageTimeoutMs = options.messageTimeoutMs ?? SESSION_PEER_TIMEOUT_MS;
	}

	configure(settings: PeerRoutesSettings): void {
		const next = validateSettings(settings);
		if (this.#closed) return;
		this.#run(() => {
			this.#settings = next;
			this.#needReconcile = true;
		});
	}

	/** Recheck grants (the injected `authorize`) for every hello, ad, route, and channel. */
	refresh(): void {
		if (this.#closed) return;
		this.#run(() => {
			this.#needReconcile = true;
		});
	}

	/**
	 * Take ownership of one negotiated route transport. Returns the unframed
	 * stream-0 roster channel for the existing caller.
	 */
	attach(raw: PeerByteChannel, dialer: boolean): PeerByteChannel {
		if (
			raw === null ||
			typeof raw !== "object" ||
			typeof raw.send !== "function" ||
			typeof raw.close !== "function" ||
			typeof raw.onMessage !== "function" ||
			typeof dialer !== "boolean"
		) {
			throw peerError("INVALID_ARGUMENT");
		}
		const refuse = (code: "CHANNEL_CLOSED" | "CLIENT_LIMIT_REACHED" | "INVALID_ARGUMENT"): never => {
			void raw.close().catch(() => undefined);
			throw peerError(code);
		};
		if (this.#closed) refuse("CHANNEL_CLOSED");
		if (!isWellFormedPeerKey(raw.peerKey) || raw.peerKey.keyId === this.#options.ownKey.keyId) refuse("INVALID_ARGUMENT");
		if (this.#conns.size >= PEER_ROUTE_MAX_CONNECTIONS) refuse("CLIENT_LIMIT_REACHED");

		const conn: Conn = {
			raw,
			dialer,
			remote: raw.peerKey,
			streams: new Map(),
			sentAds: new Map(),
			recvAds: new Map(),
			remoteHello: null,
			sentHello: null,
			nextLocalId: dialer ? 1 : 2,
			lastRemoteId: 0,
			dropped: false,
			stream0Handlers: new Set(),
			messaging: raw.messaging === true && raw.routes === true,
			sentAllow: null,
			remoteAllow: false,
			nextRequestId: 1,
			lastRemoteRequestId: 0,
			outbound: new Map(),
			inbound: new Map(),
			sentReach: new Map(),
			recvReach: new Set(),
			viewEnds: new Map(),
		};
		this.#run(() => {
			this.#conns.add(conn);
			this.#needReconcile = true;
		});
		raw.onMessage((bytes) => this.#onRawMessage(conn, bytes));
		void raw.closed.then(
			() => this.#run(() => this.#dropConn(conn)),
			() => this.#run(() => this.#dropConn(conn)),
		);
		return this.#stream0(conn);
	}

	/** Available reverse (`via:null`) and learned destinations; identity is stable until lost. */
	routes(): readonly PeerRoute[] {
		return this.#routeList;
	}

	/**
	 * Host ids currently reachable for messaging: usable direct links, then hub
	 * advertisements for hosts with no direct connection. Changes call `changed`.
	 */
	messagingHosts(): readonly string[] {
		return this.#messagingHostList;
	}

	/**
	 * Send one request to `hostId` exactly once over the preferred current path.
	 * Resolves with the validated response or a transport failure answer:
	 * `unavailable` when nothing was sent (or for a read-only request), and
	 * `unknown` once a `send` may have left this host. Never retries, except that
	 * a refused `list` with `background` is asked once more as the original `list`.
	 */
	message(hostId: string, request: SessionPeerRequest, signal: AbortSignal): Promise<SessionPeerResponse> {
		if (!isSessionPeerHostId(hostId) || !(signal instanceof AbortSignal)) {
			return Promise.reject(peerError("INVALID_ARGUMENT"));
		}
		const valid = validatePeerMessagingRequest(request);
		// A local caller can never claim another origin or address a different host.
		if (!valid || !peerMessagingRequestBound(valid, this.#ownHostId, hostId)) {
			return Promise.reject(peerError("INVALID_ARGUMENT"));
		}
		if (signal.aborted || this.#closed) return Promise.resolve(peerMessagingFailure(valid.type, false));
		return new Promise<SessionPeerResponse>((resolve) => {
			if (!peerMessagingWantsBackground(valid)) {
				this.#run(() => this.#startRequest(hostId, valid, signal, this.#messageTimeoutMs, resolve));
				return;
			}
			const startedAt = performance.now();
			const finish = (response: SessionPeerResponse): void => {
				const remaining = this.#messageTimeoutMs - (performance.now() - startedAt);
				if (response.type !== "error" || response.result !== "refused" || remaining <= 0) return resolve(response);
				this.#run(() => this.#startRequest(hostId, { type: "list" }, signal, remaining, resolve));
			};
			this.#run(() => this.#startRequest(hostId, valid, signal, this.#messageTimeoutMs, finish));
		});
	}

	close(): void {
		if (this.#closed) return;
		this.#run(() => {
			this.#closed = true;
			for (const conn of [...this.#conns]) {
				this.#dropConn(conn);
				void conn.raw.close().catch(() => undefined);
			}
			this.#needReconcile = true;
		});
	}

	// ---------------------------------------------------------------- core

	#run<T>(fn: () => T): T {
		this.#depth += 1;
		try {
			return fn();
		} finally {
			if (this.#depth === 1) {
				try {
					// Settle every change requested during the pass itself.
					while (this.#needReconcile) {
						this.#needReconcile = false;
						this.#authCache = null;
						this.#reconcile();
					}
				} finally {
					this.#authCache = null;
					this.#depth -= 1;
				}
				this.#flush();
			} else {
				this.#depth -= 1;
			}
		}
	}

	#flush(): void {
		if (this.#flushing) return;
		this.#flushing = true;
		try {
			for (;;) {
				const callback = this.#callbacks.shift();
				if (callback) {
					callback();
					continue;
				}
				if (this.#routesDirty) {
					this.#routesDirty = false;
					try {
						this.#options.changed();
					} catch {
						// A failing observer never breaks routing.
					}
					continue;
				}
				break;
			}
		} finally {
			this.#flushing = false;
		}
	}

	#authorized(peer: PeerKey): boolean {
		if (this.#depth === 0) return this.#ask(peer);
		const cache = (this.#authCache ??= new Map());
		const known = cache.get(peer.keyId);
		if (known !== undefined) return known;
		const allowed = this.#ask(peer);
		cache.set(peer.keyId, allowed);
		return allowed;
	}

	#ask(peer: PeerKey): boolean {
		try {
			return this.#options.authorize(peer) === true;
		} catch {
			return false;
		}
	}

	/** May the remote peer on `conn` view the local owner? */
	#peerMayView(conn: Conn): boolean {
		if (conn.dropped || this.#closed) return false;
		if (!conn.dialer) return this.#authorized(conn.remote);
		const hello = conn.remoteHello;
		return (
			hello !== null &&
			this.#settings.bidirectionalSyncEnabled &&
			hello.bidirectional &&
			this.#authorized(conn.remote)
		);
	}

	/** May the local owner view the remote peer on `conn`? */
	#localMayView(conn: Conn): boolean {
		if (conn.dropped || this.#closed) return false;
		if (conn.dialer) return true;
		const hello = conn.remoteHello;
		return hello !== null && hello.reverse && hello.bidirectional && this.#settings.bidirectionalSyncEnabled;
	}

	/**
	 * May the local owner use advertisements received on `conn`? Same
	 * directional rule as viewing the advertiser: always on a locally dialed
	 * transport (all flags may be off), and on an accepted transport only while
	 * the dialer grants reverse view and both ends are bidirectional.
	 */
	#learnedUsable(conn: Conn): boolean {
		return this.#localMayView(conn);
	}

	/** Direct connection that may be relayed to others. */
	#originUsable(conn: Conn): boolean {
		return conn.remoteHello !== null && conn.remoteHello.allowRelay && this.#localMayView(conn);
	}

	#desiredHello(conn: Conn): string {
		const settings = this.#settings;
		const reverse = conn.dialer && settings.bidirectionalSyncEnabled && this.#authorized(conn.remote);
		return JSON.stringify({
			type: "hello",
			label: this.#options.label,
			bidirectional: settings.bidirectionalSyncEnabled,
			reverse,
			allowRelay: settings.allowHostRelay,
		});
	}

	#desiredAds(viewer: Conn): Map<string, SentAd> {
		const ads = new Map<string, SentAd>();
		if (!this.#settings.relayHostsEnabled || !this.#peerMayView(viewer)) return ads;
		for (const conn of this.#conns) {
			if (ads.size >= PEER_ROUTE_MAX_ADS_PER_CONNECTION) break;
			if (conn === viewer || conn.dropped) continue;
			const keyId = conn.remote.keyId;
			if (keyId === viewer.remote.keyId || keyId === this.#options.ownKey.keyId || ads.has(keyId)) continue;
			if (this.#originUsable(conn) && conn.remoteHello) ads.set(keyId, { provider: conn, label: conn.remoteHello.label });
		}
		return ads;
	}

	#streamValid(stream: Stream): boolean {
		const conn = stream.conn;
		if (conn.dropped || this.#closed) return false;
		switch (stream.kind) {
			case "accepted-reverse":
				return conn.dialer && this.#peerMayView(conn);
			case "accepted-forwarded":
				return this.#settings.allowHostRelay && this.#peerMayView(conn);
			case "relay-in": {
				const partner = stream.partner;
				if (!partner || partner.finalized) return false;
				return (
					this.#settings.relayHostsEnabled &&
					this.#peerMayView(conn) &&
					conn.sentAds.get(stream.target)?.provider === partner.conn &&
					this.#originUsable(partner.conn)
				);
			}
			case "relay-out":
				return stream.partner !== null && !stream.partner.finalized && this.#streamValid(stream.partner);
			case "route-reverse":
				return !conn.dialer && this.#localMayView(conn);
			case "route-learned":
				return this.#learnedUsable(conn) && conn.recvAds.has(stream.target);
		}
	}

	#reconcile(): void {
		const live = [...this.#conns].filter((conn) => !conn.dropped);
		// 1. Own hello on change.
		for (const conn of live) {
			const hello = this.#desiredHello(conn);
			if (hello !== conn.sentHello) {
				conn.sentHello = hello;
				this.#sendControlText(conn, hello);
			}
		}
		// 2. Advertisements: removes before adds.
		for (const conn of live) {
			if (conn.dropped) continue;
			const desired = this.#desiredAds(conn);
			// A different serving connection starts a new advertisement lifetime,
			// even if the key and label match. Viewers can then open fresh rosters.
			for (const [keyId, previous] of conn.sentAds) {
				if (desired.get(keyId)?.provider === previous.provider) continue;
				conn.sentAds.delete(keyId);
				logApplicationEvent({
					event: "network.route", outcome: "removed", previous: "relay", current: "unavailable",
					reason: desired.has(keyId) ? "route-change" : previous.provider.dropped ? "disconnected" : "removed",
					peerId: conn.remote.keyId, ownerId: keyId, relayId: this.#options.ownKey.keyId,
				});
				this.#sendControl(conn, { type: "remove", keyId });
			}
			for (const [keyId, ad] of desired) {
				const advertised = conn.sentAds.get(keyId);
				if (advertised?.label === ad.label) continue;
				// A new label for the same path is not a route change.
				if (!advertised) {
					logApplicationEvent({
						event: "network.route", outcome: "sent", reason: "propagation", current: "relay",
						peerId: conn.remote.keyId, ownerId: keyId, relayId: this.#options.ownKey.keyId,
					});
				}
				conn.sentAds.set(keyId, ad);
				this.#sendControl(conn, { type: "add", keyId, label: ad.label });
			}
		}
		// 3. Existing channels.
		for (const conn of live) {
			for (const stream of [...conn.streams.values()]) {
				if (!stream.finalized && !this.#streamValid(stream)) this.#closeStream(stream, true, REVOKED);
			}
		}
		// 4. Routes.
		const desired = new Map<string, { key: PeerKey; via: PeerKey | null; label: string; provider: Conn }>();
		if (!this.#closed) {
			for (const conn of live) {
				if (conn.dropped) continue;
				if (!conn.dialer && this.#localMayView(conn) && conn.remoteHello) {
					const id = `r:${conn.remote.keyId}`;
					if (!desired.has(id)) desired.set(id, { provider: conn, key: conn.remote, via: null, label: conn.remoteHello.label });
				}
				if (!this.#learnedUsable(conn)) continue;
				for (const [keyId, ad] of conn.recvAds) {
					if (keyId === this.#options.ownKey.keyId || keyId === conn.remote.keyId) continue;
					const id = `l:${conn.remote.keyId}:${keyId}`;
					if (!desired.has(id)) desired.set(id, { provider: conn, key: ad.key, via: conn.remote, label: ad.label });
				}
			}
		}
		let changed = false;
		for (const [id, entry] of [...this.#routes]) {
			if (desired.has(id)) continue;
			this.#routes.delete(id);
			this.#logRoute(entry.route, {
				outcome: "removed", previous: entry.route.via ? "relay" : "direct", current: "unavailable",
				reason: this.#closed ? "shutdown" : entry.provider.dropped ? "disconnected" : "removed",
			});
			changed = true;
		}
		for (const [id, next] of desired) {
			const existing = this.#routes.get(id);
			if (existing?.provider === next.provider) {
				if (existing.label !== next.label) {
					existing.label = next.label;
					changed = true;
				}
				continue;
			}
			const route: PeerRoute = Object.freeze({
				key: next.key,
				via: next.via,
				get label() {
					return entry.label;
				},
				open: (lane: PeerAppLane) => this.#openRoute(id, route, lane),
			});
			const entry: RouteEntry = { route, provider: next.provider, label: next.label };
			this.#routes.set(id, entry);
			this.#logRoute(route, existing
				? { outcome: "changed", current: next.via ? "relay" : "direct", reason: "route-change" }
				: { outcome: "received", previous: "unavailable", current: next.via ? "relay" : "direct", reason: "propagation" });
			changed = true;
		}
		if (changed) {
			this.#routeList = Object.freeze([...this.#routes.values()].map((entry) => entry.route));
			this.#routesDirty = true;
		}
		// 5. Messaging: own `allow`, in-flight revalidation, reachable hosts.
		this.#reconcileMessaging(live);
		// 6. Reverse-view requests at the dialer: once per situation.
		const wanted = new Map<string, { key: PeerKey; label: string }>();
		if (!this.#closed && this.#settings.bidirectionalSyncEnabled) {
			for (const conn of live) {
				if (conn.dropped || !conn.dialer || !conn.remoteHello || !conn.remoteHello.bidirectional) continue;
				if (this.#authorized(conn.remote) || wanted.has(conn.remote.keyId)) continue;
				wanted.set(conn.remote.keyId, { key: conn.remote, label: conn.remoteHello.label });
			}
		}
		for (const [keyId, request] of [...this.#reverseRequests]) {
			if (wanted.has(keyId)) continue;
			this.#reverseRequests.delete(keyId);
			// Abort listeners may re-enter (configure/refresh); notify only after
			// this reconciliation pass has fully applied.
			this.#callbacks.push(() => request.controller.abort());
		}
		for (const [keyId, situation] of wanted) {
			if (this.#reverseRequests.has(keyId)) continue;
			const controller = new AbortController();
			this.#reverseRequests.set(keyId, { controller });
			this.#callbacks.push(() => {
				// Deliver only while this exact request is still current; its abort
				// may be queued behind this callback.
				if (this.#reverseRequests.get(keyId)?.controller !== controller) return;
				try {
					this.#options.requestReverse(situation.key, situation.label, controller.signal);
				} catch {
					// The request is advisory; a failing prompt grants nothing.
				}
			});
		}
	}

	// ------------------------------------------------------------ messaging

	#hostIdOf(keyId: string): string {
		let hostId = this.#hostIds.get(keyId);
		if (hostId === undefined) {
			// Bounded memo; ids are cheap to recompute.
			if (this.#hostIds.size >= 4096) this.#hostIds.clear();
			hostId = sessionPeerHostId(keyId);
			this.#hostIds.set(keyId, hostId);
		}
		return hostId;
	}

	/** This end's own decision for one link: bidirectional on and the remote authorized. */
	#localAllow(conn: Conn): boolean {
		return (
			conn.messaging &&
			!conn.dropped &&
			!this.#closed &&
			this.#settings.bidirectionalSyncEnabled &&
			this.#authorized(conn.remote)
		);
	}

	/** Both ends currently permit message exchange on this link, independent of the dialer. */
	#messagingLink(conn: Conn): boolean {
		return this.#localAllow(conn) && conn.remoteAllow && conn.remoteHello?.bidirectional === true;
	}

	#hasDirect(keyId: string): boolean {
		for (const conn of this.#conns) if (!conn.dropped && conn.remote.keyId === keyId) return true;
		return false;
	}

	/** Hub side: this spoke link may take part in messaging relay right now. */
	#relaySpoke(conn: Conn): boolean {
		return (
			this.#settings.relayHostsEnabled &&
			conn.remoteHello?.allowRelay === true &&
			this.#messagingLink(conn)
		);
	}

	/**
	 * Desired messaging `reach` announcements for every link. Exactly one
	 * eligible link is selected per spoke key, and only reciprocal pairs of
	 * those exact links are announced, each only when both sides have capacity.
	 * Discovery therefore always agrees with {@link #forwardValid}: a spoke is
	 * told about a target only on the one link the hub will forward from.
	 */
	#desiredReach(live: readonly Conn[]): Map<Conn, Map<string, Conn>> {
		const desired = new Map<Conn, Map<string, Conn>>();
		const seen = new Set<string>();
		for (const conn of live) {
			const keyId = conn.remote.keyId;
			if (conn.dropped || seen.has(keyId) || keyId === this.#options.ownKey.keyId || !this.#relaySpoke(conn)) continue;
			seen.add(keyId);
			desired.set(conn, new Map());
		}
		const spokes = [...desired];
		for (const [index, [conn, reach]] of spokes.entries()) {
			for (const [other, reverse] of spokes.slice(index + 1)) {
				if (reach.size >= PEER_MESSAGING_MAX_REACH_PER_CONNECTION) break;
				if (reverse.size >= PEER_MESSAGING_MAX_REACH_PER_CONNECTION) continue;
				reach.set(other.remote.keyId, other);
				reverse.set(conn.remote.keyId, conn);
			}
		}
		return desired;
	}

	/** Hub leg: both spokes eligible now and both current announcements name each other's link. */
	#forwardValid(inConn: Conn, outConn: Conn, target: string): boolean {
		return (
			inConn !== outConn &&
			outConn.remote.keyId === target &&
			this.#relaySpoke(inConn) &&
			this.#relaySpoke(outConn) &&
			inConn.sentReach.get(target) === outConn &&
			outConn.sentReach.get(inConn.remote.keyId) === inConn
		);
	}

	/** A spoke may use or accept one hop only with its own relay opt-in and a current hub `reach`. */
	#spokeValid(conn: Conn, keyId: string): boolean {
		return (
			this.#settings.allowHostRelay &&
			this.#messagingLink(conn) &&
			keyId !== this.#options.ownKey.keyId &&
			keyId !== conn.remote.keyId &&
			conn.recvReach.has(keyId)
		);
	}

	#outboundValid(outbound: Outbound): boolean {
		if (outbound.forward) {
			const inbound = outbound.forward;
			return !inbound.done && this.#forwardValid(inbound.conn, outbound.conn, outbound.target);
		}
		if (!outbound.relayed) return this.#messagingLink(outbound.conn) && outbound.conn.remote.keyId === outbound.target;
		return this.#spokeValid(outbound.conn, outbound.target);
	}

	#inboundValid(inbound: Inbound): boolean {
		if (inbound.forwardTarget !== "") {
			const outbound = inbound.forward;
			return outbound !== null && this.#forwardValid(inbound.conn, outbound.conn, inbound.forwardTarget);
		}
		if (inbound.origin === "") return this.#messagingLink(inbound.conn);
		return this.#spokeValid(inbound.conn, inbound.origin);
	}

	/** The one current path to `hostId`: a direct link when any exists, otherwise one hub hop. */
	#selectPath(hostId: string): { conn: Conn; target: string; relayed: boolean } | null {
		if (hostId === this.#ownHostId) return null;
		let direct = false;
		for (const conn of this.#conns) {
			if (conn.dropped || this.#hostIdOf(conn.remote.keyId) !== hostId) continue;
			direct = true;
			if (this.#messagingLink(conn)) return { conn, target: conn.remote.keyId, relayed: false };
		}
		if (direct || !this.#settings.allowHostRelay) return null;
		for (const conn of this.#conns) {
			if (conn.dropped || !this.#messagingLink(conn)) continue;
			for (const keyId of conn.recvReach) {
				if (this.#hostIdOf(keyId) !== hostId) continue;
				if (this.#hasDirect(keyId) || !this.#spokeValid(conn, keyId)) continue;
				return { conn, target: keyId, relayed: true };
			}
		}
		return null;
	}

	#reconcileMessaging(live: readonly Conn[]): void {
		for (const conn of live) {
			if (conn.dropped || !conn.messaging) continue;
			const allow = this.#localAllow(conn);
			if (conn.sentAllow !== allow) {
				conn.sentAllow = allow;
				this.#sendMessagingControl(conn, encodePeerMessagingAllow(allow));
			}
		}
		// Relay eligibility: withdrawals before announcements, on every change.
		const desiredReach = this.#desiredReach(live);
		for (const conn of live) {
			if (conn.dropped || !conn.messaging) continue;
			const desired = desiredReach.get(conn) ?? new Map<string, Conn>();
			for (const [keyId, provider] of [...conn.sentReach]) {
				if (desired.get(keyId) === provider) continue;
				conn.sentReach.delete(keyId);
				this.#sendMessagingControl(conn, encodePeerMessagingReach(keyId, false));
			}
			for (const [keyId, provider] of desired) {
				if (conn.sentReach.has(keyId)) continue;
				conn.sentReach.set(keyId, provider);
				this.#sendMessagingControl(conn, encodePeerMessagingReach(keyId, true));
			}
		}
		for (const conn of live) {
			for (const outbound of [...conn.outbound.values()]) {
				if (!outbound.settled && !this.#outboundValid(outbound)) {
					this.#settleOutbound(outbound, peerMessagingFailure(outbound.requestType, outbound.possiblySent));
				}
			}
			for (const inbound of [...conn.inbound.values()]) {
				if (!inbound.done && !this.#inboundValid(inbound)) this.#abandonInbound(inbound);
			}
		}
		const hosts: string[] = [];
		const seen = new Set<string>();
		const add = (keyId: string): void => {
			const hostId = this.#hostIdOf(keyId);
			if (hostId === this.#ownHostId || seen.has(hostId)) return;
			seen.add(hostId);
			hosts.push(hostId);
		};
		if (!this.#closed) {
			for (const conn of this.#conns) if (!conn.dropped && this.#messagingLink(conn)) add(conn.remote.keyId);
			if (this.#settings.allowHostRelay) {
				for (const conn of this.#conns) {
					if (conn.dropped || !this.#messagingLink(conn)) continue;
					for (const keyId of conn.recvReach) {
						if (!this.#hasDirect(keyId) && this.#spokeValid(conn, keyId)) add(keyId);
					}
				}
			}
		}
		const previous = this.#messagingHostList;
		if (previous.length !== hosts.length || previous.some((hostId, index) => hosts[index] !== hostId)) {
			this.#messagingHostList = Object.freeze(hosts);
			this.#routesDirty = true;
		}
	}

	#startRequest(
		hostId: string,
		request: SessionPeerRequest,
		signal: AbortSignal,
		timeoutMs: number,
		resolve: (response: SessionPeerResponse) => void,
	): void {
		const notSent = (): void => resolve(peerMessagingFailure(request.type, false));
		if (this.#closed || signal.aborted) return notSent();
		const path = this.#selectPath(hostId);
		if (!path || path.conn.outbound.size >= PEER_MESSAGING_MAX_PENDING) return notSent();
		const conn = path.conn;
		const id = conn.nextRequestId;
		const bytes = encodePeerMessagingRequest(id, path.relayed ? path.target : "", "", request);
		if (!bytes) return notSent();
		conn.nextRequestId = id + 1;
		const outbound: Outbound = {
			conn,
			id,
			requestType: request.type,
			background: peerMessagingWantsBackground(request),
			target: path.target,
			relayed: path.relayed,
			responderHostId: hostId,
			forward: null,
			finish: resolve,
			possiblySent: false,
			settled: false,
			timer: null,
			detach: null,
		};
		const expire = (): void =>
			this.#run(() => this.#settleOutbound(outbound, peerMessagingFailure(request.type, outbound.possiblySent)));
		signal.addEventListener("abort", expire, { once: true });
		outbound.detach = () => signal.removeEventListener("abort", expire);
		this.#sendRequest(outbound, bytes, timeoutMs, expire);
	}

	/** Send one request frame exactly once; a definite local refusal is the only "not sent". */
	#sendRequest(outbound: Outbound, bytes: Buffer, timeoutMs: number, expire: () => void): void {
		const conn = outbound.conn;
		conn.outbound.set(outbound.id, outbound);
		outbound.timer = setTimeout(expire, timeoutMs);
		outbound.timer.unref?.();
		const failed = (error: unknown): void => {
			if (outbound.settled) return;
			if (definitelyNotSent(error)) outbound.possiblySent = false;
			this.#settleOutbound(outbound, peerMessagingFailure(outbound.requestType, outbound.possiblySent));
		};
		outbound.possiblySent = true;
		let sent: Promise<void>;
		try {
			sent = conn.raw.send(frame(PEER_MESSAGING_STREAM_ID, bytes));
		} catch (error) {
			failed(error);
			return;
		}
		void Promise.resolve(sent).catch((error: unknown) => this.#run(() => failed(error)));
	}

	#discardOutbound(outbound: Outbound): void {
		if (outbound.settled) return;
		outbound.settled = true;
		if (outbound.timer) clearTimeout(outbound.timer);
		outbound.timer = null;
		outbound.detach?.();
		outbound.detach = null;
		if (outbound.conn.outbound.get(outbound.id) === outbound) outbound.conn.outbound.delete(outbound.id);
	}

	#settleOutbound(outbound: Outbound, response: SessionPeerResponse): void {
		if (outbound.settled) return;
		this.#discardOutbound(outbound);
		if (outbound.forward) {
			this.#answerInbound(outbound.forward, response, false);
			return;
		}
		const finish = outbound.finish;
		this.#callbacks.push(() => finish(response));
	}

	/** Finish one inbound request; the answer is written only while its link is usable. */
	#answerInbound(inbound: Inbound, response: SessionPeerResponse, abort: boolean): void {
		if (inbound.done) return;
		inbound.done = true;
		if (inbound.timer) clearTimeout(inbound.timer);
		inbound.timer = null;
		if (inbound.conn.inbound.get(inbound.id) === inbound) inbound.conn.inbound.delete(inbound.id);
		if (inbound.forward) this.#discardOutbound(inbound.forward);
		if (inbound.relayedSend) {
			const { messageId, receivedAt } = inbound.relayedSend;
			this.#logRelayedSend(inbound.conn, inbound.forwardTarget, messageId, receivedAt, response);
		}
		const controller = inbound.controller;
		if (abort && controller && !controller.signal.aborted) {
			// Abort listeners may re-enter; notify after this pass applies.
			this.#callbacks.push(() => controller.abort());
		}
		if (!inbound.conn.dropped && this.#messagingLink(inbound.conn)) {
			this.#sendResponse(inbound.conn, inbound.id, response);
		}
	}

	/** Revoked, lost, or expired: abort local work and answer only if the link is still usable. */
	#abandonInbound(inbound: Inbound): void {
		const possiblySent = inbound.forward ? inbound.forward.possiblySent : true;
		this.#answerInbound(inbound, peerMessagingFailure(inbound.requestType, possiblySent), true);
	}

	#sendResponse(conn: Conn, id: number, response: SessionPeerResponse): void {
		if (conn.dropped) return;
		try {
			// A lost answer is the requester's timeout; it is never retried.
			void Promise.resolve(conn.raw.send(frame(PEER_MESSAGING_STREAM_ID, encodePeerMessagingResponse(id, response)))).catch(
				() => undefined,
			);
		} catch {
			// Same as a rejected send.
		}
	}

	/** Link-state frames must never diverge: a lost one ends the transport, like a control frame. */
	#sendMessagingControl(conn: Conn, bytes: Buffer): void {
		if (conn.dropped) return;
		let sent: Promise<void>;
		try {
			sent = conn.raw.send(frame(PEER_MESSAGING_STREAM_ID, bytes));
		} catch {
			this.#fail(conn, "write-failed");
			return;
		}
		void Promise.resolve(sent).catch(() => this.#run(() => this.#fail(conn, "write-failed")));
	}

	#onMessaging(conn: Conn, payload: Buffer): void {
		const message = decodePeerMessagingFrame(payload);
		if (!message || conn.remoteHello === null) {
			this.#fail(conn);
			return;
		}
		switch (message.type) {
			case "allow":
				if (conn.remoteAllow !== message.allow) {
					conn.remoteAllow = message.allow;
					this.#needReconcile = true;
				}
				return;
			case "reach": {
				if (!canonicalPeerKey(message.keyId)) {
					this.#fail(conn);
					return;
				}
				if (!message.reachable) {
					if (conn.recvReach.delete(message.keyId)) this.#needReconcile = true;
					return;
				}
				if (conn.recvReach.has(message.keyId)) return;
				if (conn.recvReach.size >= PEER_MESSAGING_MAX_REACH_PER_CONNECTION) {
					this.#fail(conn);
					return;
				}
				conn.recvReach.add(message.keyId);
				this.#needReconcile = true;
				return;
			}
			case "response": {
				const outbound = conn.outbound.get(message.id);
				if (!outbound) {
					// A late answer after a local timeout is dropped; an answer to an id
					// this end never sent is a protocol violation.
					if (message.id >= conn.nextRequestId) this.#fail(conn);
					return;
				}
				if (!this.#outboundValid(outbound)) {
					this.#settleOutbound(outbound, peerMessagingFailure(outbound.requestType, true));
					return;
				}
				const response =
					validatePeerMessagingResponse(
						outbound.requestType, message.body, outbound.responderHostId, outbound.background,
					) ??
					peerMessagingFailure(outbound.requestType, true);
				this.#settleOutbound(outbound, response);
				return;
			}
			case "request":
				this.#onRequest(conn, message.id, message.target, message.origin, message.body);
				return;
		}
	}

	#onRequest(conn: Conn, id: number, target: string, origin: string, body: unknown): void {
		// Each request id is processed at most once: ids strictly increase.
		if (id <= conn.lastRemoteRequestId) {
			this.#fail(conn);
			return;
		}
		if ((target !== "" && !canonicalPeerKey(target)) || (origin !== "" && !canonicalPeerKey(origin))) {
			this.#fail(conn);
			return;
		}
		conn.lastRemoteRequestId = id;
		const request = validatePeerMessagingRequest(body);
		const answer = (response: SessionPeerResponse): void => this.#sendResponse(conn, id, response);
		if (!request) return answer({ type: "error", result: "refused" });
		const refused = peerMessagingFailure(request.type, false, "refused");
		const unavailable = peerMessagingFailure(request.type, false);
		if (target !== "") {
			this.#forwardRequest(conn, id, target, request, answer);
			return;
		}
		// Served here. The origin is the immediate proven peer, or an origin the
		// hub on this link currently advertises; never a claim in the body.
		const originKeyId = origin === "" ? conn.remote.keyId : origin;
		if (origin === "" ? !this.#messagingLink(conn) : this.#hasDirect(origin) || !this.#spokeValid(conn, origin)) {
			return answer(refused);
		}
		const fromHostId = this.#hostIdOf(originKeyId);
		if (!peerMessagingRequestBound(request, fromHostId, this.#ownHostId)) return answer(refused);
		const onMessage = this.#options.onMessage;
		if (!onMessage || conn.inbound.size >= PEER_MESSAGING_MAX_PENDING) return answer(unavailable);
		const controller = new AbortController();
		const inbound: Inbound = {
			conn,
			id,
			requestType: request.type,
			origin,
			forwardTarget: "",
			forward: null,
			controller,
			timer: null,
			done: false,
			relayedSend: null,
		};
		conn.inbound.set(id, inbound);
		inbound.timer = setTimeout(() => this.#run(() => this.#abandonInbound(inbound)), this.#messageTimeoutMs);
		inbound.timer.unref?.();
		this.#callbacks.push(() => {
			if (inbound.done) return;
			let result: Promise<SessionPeerResponse>;
			try {
				result = Promise.resolve(onMessage(fromHostId, request, controller.signal));
			} catch (error) {
				result = Promise.reject(error);
			}
			result.then(
				(value) =>
					this.#run(() => {
						if (inbound.done) return;
						if (!this.#inboundValid(inbound)) return this.#abandonInbound(inbound);
						const response =
							validatePeerMessagingResponse(
								request.type, value, this.#ownHostId, peerMessagingWantsBackground(request),
							) ??
							peerMessagingFailure(request.type, true);
						this.#answerInbound(inbound, response, false);
					}),
				() => this.#run(() => this.#abandonInbound(inbound)),
			);
		});
	}

	/** One hub hop: forward once to the advertised direct origin, then relay its one answer. */
	#forwardRequest(
		conn: Conn,
		id: number,
		target: string,
		request: SessionPeerRequest,
		answer: (response: SessionPeerResponse) => void,
	): void {
		const messageId = request.type === "send" ? request.envelope.messageId : null;
		const receivedAt = performance.now();
		const refuse = (response: SessionPeerResponse): void => {
			if (messageId !== null) this.#logRelayedSend(conn, target, messageId, receivedAt, response);
			answer(response);
		};
		if (target === this.#options.ownKey.keyId || target === conn.remote.keyId) {
			return refuse(peerMessagingFailure(request.type, false, "refused"));
		}
		const toHostId = this.#hostIdOf(target);
		if (!peerMessagingRequestBound(request, this.#hostIdOf(conn.remote.keyId), toHostId)) {
			return refuse(peerMessagingFailure(request.type, false, "refused"));
		}
		const outConn = conn.sentReach.get(target);
		if (
			!outConn ||
			!this.#forwardValid(conn, outConn, target) ||
			conn.inbound.size >= PEER_MESSAGING_MAX_PENDING ||
			outConn.outbound.size >= PEER_MESSAGING_MAX_PENDING
		) {
			return refuse(peerMessagingFailure(request.type, false));
		}
		const outId = outConn.nextRequestId;
		const bytes = encodePeerMessagingRequest(outId, "", conn.remote.keyId, request);
		if (!bytes) return refuse(peerMessagingFailure(request.type, false));
		outConn.nextRequestId = outId + 1;
		const inbound: Inbound = {
			conn,
			id,
			requestType: request.type,
			origin: "",
			forwardTarget: target,
			forward: null,
			controller: null,
			timer: null,
			done: false,
			relayedSend: messageId === null ? null : { messageId, receivedAt },
		};
		const outbound: Outbound = {
			conn: outConn,
			id: outId,
			requestType: request.type,
			background: peerMessagingWantsBackground(request),
			target,
			relayed: false,
			responderHostId: toHostId,
			forward: inbound,
			finish: () => undefined,
			possiblySent: false,
			settled: false,
			timer: null,
			detach: null,
		};
		inbound.forward = outbound;
		conn.inbound.set(id, inbound);
		this.#sendRequest(outbound, bytes, this.#messageTimeoutMs, () =>
			this.#run(() => this.#settleOutbound(outbound, peerMessagingFailure(request.type, outbound.possiblySent))),
		);
	}

	// --------------------------------------------------------- observations

	#logRoute(route: PeerRoute, change: Omit<ApplicationEvent, "event">): void {
		logApplicationEvent({
			event: "network.route", ...change, peerId: (route.via ?? route.key).keyId,
			ownerId: route.key.keyId, relayId: route.via?.keyId,
		});
	}

	/** The same owner and relay ids identify one view on the viewer, the hub, and the owner. */
	#viewIds(conn: Conn, kind: StreamKind, target: string): ApplicationEvent {
		const own = this.#options.ownKey.keyId;
		const peerId = conn.remote.keyId;
		switch (kind) {
			case "route-reverse":
				return { event: "network.route", current: "direct", peerId, ownerId: peerId };
			case "accepted-reverse":
				return { event: "network.route", current: "direct", peerId, ownerId: own };
			case "route-learned":
				return { event: "network.relay", current: "relay", peerId, ownerId: target, relayId: peerId };
			case "accepted-forwarded":
				return { event: "network.relay", current: "relay", peerId, ownerId: own, relayId: peerId };
			case "relay-in":
			case "relay-out":
				return { event: "network.relay", current: "relay", peerId, ownerId: target, relayId: own };
		}
	}

	/** Record one short end or refusal; true when the previous one was the same. */
	#repeatsViewEnd(conn: Conn, key: string, reason: NetworkEventReason): boolean {
		const repeated = conn.viewEnds.get(key) === reason;
		// The remote chooses targets; bound what one connection can make us remember.
		if (conn.viewEnds.size >= 2 * PEER_ROUTE_MAX_ADS_PER_CONNECTION) conn.viewEnds.clear();
		conn.viewEnds.set(key, reason);
		return repeated;
	}

	#logViewOpened(stream: Stream): void {
		// Both legs of a relayed view open and end together; the viewer's leg reports them.
		if (stream.kind === "relay-out") return;
		logApplicationEvent({
			...this.#viewIds(stream.conn, stream.kind, stream.target),
			// Terminal views follow the operator's selection; rosters are the lifecycle.
			level: stream.lane === "content" || stream.conn.viewEnds.has(viewKey(stream)) ? "debug" : "info",
			outcome: stream.kind === "relay-in" ? "forwarded" : stream.kind.startsWith("accepted-") ? "accepted" : "started",
		});
	}

	#logViewClosed(stream: Stream, info: PeerChannelClose): void {
		if (stream.kind === "relay-out") return;
		const reason = this.#closed ? "shutdown" : viewEndReason(info);
		const durationMs = performance.now() - stream.openedAt;
		const key = viewKey(stream);
		let repeated = false;
		if (durationMs < SETTLED_VIEW_MS) repeated = this.#repeatsViewEnd(stream.conn, key, reason);
		else stream.conn.viewEnds.delete(key);
		const quiet = repeated || (stream.lane === "content" && (reason === "closed" || reason === "peer-closed"));
		logApplicationEvent({
			...this.#viewIds(stream.conn, stream.kind, stream.target),
			level: quiet ? "debug" : reason === "error" ? "warn" : "info",
			outcome: "disconnected", current: "closed", reason, durationMs,
			...(stream.kind === "relay-in" ? { count: stream.relayedFrames, bytes: stream.relayedBytes } : {}),
		});
	}

	/** A hub is the only host that sees why a relayed session message stopped with it. */
	#logRelayedSend(conn: Conn, target: string, messageId: string, receivedAt: number, response: SessionPeerResponse): void {
		const outcome = relayedSendOutcome(response);
		logApplicationEvent({
			event: "network.relay", kind: "agent", outcome,
			level: outcome === "accepted" || outcome === "delivered" ? "info" : "warn",
			peerId: conn.remote.keyId, ownerId: target, relayId: this.#options.ownKey.keyId,
			correlationId: messageId, durationMs: performance.now() - receivedAt,
		});
	}

	// ------------------------------------------------------------ transport

	#sendControl(conn: Conn, message: object): void {
		this.#sendControlText(conn, JSON.stringify(message));
	}

	#sendControlText(conn: Conn, text: string): void {
		if (conn.dropped) return;
		const bytes = frame(PEER_ROUTE_CONTROL_STREAM_ID, Buffer.from(text, "utf8"));
		let sent: Promise<void>;
		try {
			sent = conn.raw.send(bytes);
		} catch {
			this.#fail(conn, "write-failed");
			return;
		}
		// Control state must never diverge: a lost control frame ends the transport.
		void Promise.resolve(sent).catch(() => this.#run(() => this.#fail(conn, "write-failed")));
	}

	/** Fatal protocol or transport failure: drop all routing state, close the raw transport. */
	#fail(conn: Conn, reason: "invalid" | "write-failed" = "invalid"): void {
		if (!conn.dropped) {
			// The transport then closes normally, so only this names the real cause.
			logApplicationEvent({
				event: "network.route", level: "warn", outcome: "failed", reason, peerId: conn.remote.keyId,
				ownerId: conn.dialer ? conn.remote.keyId : this.#options.ownKey.keyId,
			});
		}
		this.#dropConn(conn);
		void conn.raw.close().catch(() => undefined);
	}

	#dropConn(conn: Conn): void {
		if (conn.dropped) return;
		conn.dropped = true;
		this.#conns.delete(conn);
		for (const stream of [...conn.streams.values()]) this.#closeStream(stream, false, TRANSPORT_LOST);
		for (const outbound of [...conn.outbound.values()]) {
			this.#settleOutbound(outbound, peerMessagingFailure(outbound.requestType, outbound.possiblySent));
		}
		for (const inbound of [...conn.inbound.values()]) this.#abandonInbound(inbound);
		conn.recvAds.clear();
		conn.sentAds.clear();
		conn.recvReach.clear();
		conn.sentReach.clear();
		this.#needReconcile = true;
	}

	#onRawMessage(conn: Conn, bytes: Buffer): void {
		if (conn.dropped) return;
		if (!Buffer.isBuffer(bytes) || bytes.length < ROUTE_PREFIX_BYTES || bytes.length > PEER_ROUTE_MAX_FRAME_BYTES) {
			this.#run(() => this.#fail(conn));
			return;
		}
		const id = bytes.readUInt32BE(0);
		const payload = bytes.subarray(ROUTE_PREFIX_BYTES);
		if (id === PEER_ROUTE_ROSTER_STREAM_ID) {
			// Unmodified legacy roster payload; a throwing handler propagates so
			// the raw transport closes exactly as the legacy channel would.
			for (const handler of [...conn.stream0Handlers]) handler(payload);
			return;
		}
		this.#run(() => {
			if (id === PEER_ROUTE_CONTROL_STREAM_ID) {
				this.#onControl(conn, payload);
				return;
			}
			if (conn.messaging && id === PEER_MESSAGING_STREAM_ID) {
				this.#onMessaging(conn, payload);
				return;
			}
			const stream = conn.streams.get(id);
			// Late data for a closed channel is dropped; ids never repeat.
			if (stream && !stream.finalized) this.#deliver(stream, payload);
		});
	}

	#onControl(conn: Conn, payload: Buffer): void {
		const control = decodeControl(payload);
		if (!control || (control.type !== "hello" && conn.remoteHello === null)) {
			this.#fail(conn);
			return;
		}
		switch (control.type) {
			case "hello": {
				const previous = conn.remoteHello;
				const next = control.hello;
				if (
					!previous ||
					previous.label !== next.label ||
					previous.bidirectional !== next.bidirectional ||
					previous.reverse !== next.reverse ||
					previous.allowRelay !== next.allowRelay
				) {
					conn.remoteHello = next;
					this.#needReconcile = true;
				}
				return;
			}
			case "add": {
				const existing = conn.recvAds.get(control.key.keyId);
				if (!existing && conn.recvAds.size >= PEER_ROUTE_MAX_ADS_PER_CONNECTION) {
					this.#fail(conn);
					return;
				}
				if (!existing || existing.label !== control.label) {
					conn.recvAds.set(control.key.keyId, { key: existing?.key ?? control.key, label: control.label });
					this.#needReconcile = true;
				}
				return;
			}
			case "remove": {
				if (conn.recvAds.delete(control.keyId)) this.#needReconcile = true;
				return;
			}
			case "close": {
				const stream = conn.streams.get(control.id);
				if (stream) this.#closeStream(stream, false, REMOTE_CLOSED);
				return;
			}
			case "open":
				this.#onOpen(conn, control);
				return;
		}
	}

	#hasStreamCapacity(conn: Conn, lane: PeerAppLane): boolean {
		const total = conn.streams.size;
		if (total < PEER_ROUTE_MAX_STREAMS_PER_CONNECTION) return true;
		if (total >= PEER_ROUTE_MAX_STREAMS_PER_CONNECTION + PEER_ROUTE_CONTENT_HEADROOM) return false;
		if (lane === "content") return true;
		let apps = 0;
		for (const stream of conn.streams.values()) {
			if (stream.lane === "app" && ++apps >= PEER_ROUTE_MAX_STREAMS_PER_CONNECTION) return false;
		}
		return true;
	}

	#onOpen(
		conn: Conn,
		open: { readonly id: number; readonly lane: PeerAppLane; readonly target: string; readonly forwarded: boolean },
	): void {
		// Remote ids: odd from a remote dialer, even from a remote acceptor, strictly increasing.
		const remoteParity = conn.dialer ? 0 : 1;
		if (
			open.id % 2 !== remoteParity ||
			open.id <= conn.lastRemoteId ||
			(conn.messaging && open.id >= PEER_MESSAGING_STREAM_ID)
		) {
			this.#fail(conn);
			return;
		}
		conn.lastRemoteId = open.id;
		const refuse = (reason: NetworkEventReason = "rejected"): void => {
			const kind: StreamKind = open.target !== "" ? "relay-in" : open.forwarded ? "accepted-forwarded" : "accepted-reverse";
			const repeated = this.#repeatsViewEnd(conn, `refused:${kind}:${open.lane}:${open.target}`, reason);
			logApplicationEvent({
				...this.#viewIds(conn, kind, open.target), level: repeated ? "debug" : "warn",
				outcome: "rejected", current: "unavailable", reason,
			});
			this.#sendControl(conn, { type: "close", id: open.id });
		};
		if (!this.#hasStreamCapacity(conn, open.lane)) {
			refuse("entry-limit");
			return;
		}
		if (open.target === "") {
			if (open.forwarded) {
				if (!this.#settings.allowHostRelay || !this.#peerMayView(conn)) return refuse();
				this.#acceptStream(conn, open.id, open.lane, "accepted-forwarded");
				return;
			}
			// Direct ordinary access uses the existing socket; only the acceptor
			// may open a direct reverse view of the dialer.
			if (!conn.dialer || !this.#peerMayView(conn)) return refuse();
			this.#acceptStream(conn, open.id, open.lane, "accepted-reverse");
			return;
		}
		// Relay request. A forwarded leg is never forwarded again.
		// The target must have been advertised on this connection (wire contract);
		// live grants and origin eligibility are still rechecked below.
		if (open.forwarded || !this.#settings.relayHostsEnabled || !this.#peerMayView(conn)) return refuse();
		const origin = conn.sentAds.get(open.target)?.provider;
		if (!origin || !this.#originUsable(origin)) return refuse("unavailable");
		if (!this.#hasStreamCapacity(origin, open.lane)) return refuse("entry-limit");
		const outId = this.#allocateId(origin);
		if (outId === null) return refuse("entry-limit");
		const inbound = this.#createStream(conn, open.id, open.lane, "relay-in", open.target);
		const outbound = this.#createStream(origin, outId, open.lane, "relay-out", "");
		inbound.partner = outbound;
		outbound.partner = inbound;
		this.#sendControl(origin, { type: "open", id: outId, lane: open.lane, target: "", forwarded: true });
	}

	#allocateId(conn: Conn): number | null {
		const id = conn.nextLocalId;
		if (id > PEER_ROUTE_MAX_STREAM_ID || (conn.messaging && id >= PEER_MESSAGING_STREAM_ID)) return null;
		conn.nextLocalId = id + 2;
		return id;
	}

	#createStream(conn: Conn, id: number, lane: PeerAppLane, kind: StreamKind, target: string): Stream {
		let resolveClosed: (info: PeerChannelClose) => void = () => undefined;
		const closed = new Promise<PeerChannelClose>((resolve) => {
			resolveClosed = resolve;
		});
		const stream: Stream = {
			conn,
			id,
			lane,
			kind,
			target,
			partner: null,
			handlers: new Set(),
			pending: [],
			pendingBytes: 0,
			drainScheduled: false,
			finalized: false,
			resolveClosed,
			closed,
			channel: null,
			openedAt: performance.now(),
			relayedFrames: 0,
			relayedBytes: 0,
		};
		conn.streams.set(id, stream);
		this.#logViewOpened(stream);
		return stream;
	}

	#acceptStream(conn: Conn, id: number, lane: PeerAppLane, kind: "accepted-reverse" | "accepted-forwarded"): void {
		const stream = this.#createStream(conn, id, lane, kind, "");
		const channel = this.#exposeStream(stream, conn.remote, conn.raw.label);
		this.#callbacks.push(() => {
			if (stream.finalized) return;
			try {
				this.#options.accept(channel, conn.dialer);
			} catch {
				this.#run(() => this.#closeStream(stream, true, HANDLER_FAILED));
			}
		});
	}

	#openRoute(routeId: string, route: PeerRoute, lane: PeerAppLane): PeerByteChannel {
		if (!isLane(lane)) throw peerError("INVALID_ARGUMENT");
		return this.#run(() => {
			if (this.#closed) throw peerError("CHANNEL_CLOSED");
			const entry = this.#routes.get(routeId);
			if (entry?.route !== route) throw peerError("CHANNEL_NOT_OPEN");
			const reverse = entry.route.via === null;
			const target = reverse ? "" : entry.route.key.keyId;
			const provider = entry.provider;
			if (!this.#localMayView(provider) || (!reverse && !provider.recvAds.has(target))) {
				throw peerError("CHANNEL_NOT_OPEN");
			}
			if (!this.#hasStreamCapacity(provider, lane)) throw peerError("CLIENT_LIMIT_REACHED");
			const id = this.#allocateId(provider);
			if (id === null) throw peerError("CLIENT_LIMIT_REACHED");
			const stream = this.#createStream(provider, id, lane, reverse ? "route-reverse" : "route-learned", target);
			const channel = this.#exposeStream(stream, entry.route.key, entry.label);
			this.#sendControl(provider, { type: "open", id, lane, target, forwarded: false });
			return channel;
		});
	}

	#deliver(stream: Stream, payload: Buffer): void {
		const partner = stream.partner;
		if (stream.kind === "relay-in" || stream.kind === "relay-out") {
			if (!partner || partner.finalized) {
				this.#closeStream(stream, true, TRANSPORT_LOST);
				return;
			}
			const viewerLeg = stream.kind === "relay-in" ? stream : partner;
			viewerLeg.relayedFrames += 1;
			viewerLeg.relayedBytes += payload.length;
			this.#sendFrame(partner, payload).catch(() =>
				this.#run(() => this.#closeStream(stream, true, TRANSPORT_LOST)),
			);
			return;
		}
		if (stream.handlers.size === 0 || stream.pending.length > 0) {
			if (
				stream.pending.length >= PEER_ROUTE_MAX_PENDING_FRAMES ||
				stream.pendingBytes + payload.length > PEER_ROUTE_MAX_PENDING_BYTES
			) {
				this.#closeStream(stream, true, REVOKED);
				return;
			}
			stream.pending.push(Buffer.from(payload));
			stream.pendingBytes += payload.length;
			if (stream.handlers.size > 0) this.#scheduleDrain(stream);
			return;
		}
		// User handlers run after this routing transaction unwinds, so a handler
		// that revokes access is fully reconciled before it can send again.
		this.#callbacks.push(() => this.#dispatch(stream, payload));
	}

	#dispatch(stream: Stream, payload: Buffer): void {
		for (const handler of [...stream.handlers]) {
			if (stream.finalized) return;
			try {
				handler(payload);
			} catch {
				this.#run(() => this.#closeStream(stream, true, HANDLER_FAILED));
				return;
			}
		}
	}

	#scheduleDrain(stream: Stream): void {
		if (stream.drainScheduled) return;
		stream.drainScheduled = true;
		queueMicrotask(() => {
			stream.drainScheduled = false;
			while (!stream.finalized && stream.handlers.size > 0) {
				const next = stream.pending.shift();
				if (!next) break;
				stream.pendingBytes -= next.length;
				this.#dispatch(stream, next);
			}
		});
	}

	#sendFrame(stream: Stream, payload: Uint8Array): Promise<void> {
		if (stream.finalized || stream.conn.dropped) return Promise.reject(peerError("CHANNEL_NOT_OPEN"));
		try {
			return Promise.resolve(stream.conn.raw.send(frame(stream.id, payload)));
		} catch {
			return Promise.reject(peerError("SEND_FAILED"));
		}
	}

	#closeStream(stream: Stream, notifyRemote: boolean, info: PeerChannelClose): void {
		if (stream.finalized) return;
		stream.finalized = true;
		stream.conn.streams.delete(stream.id);
		stream.pending.length = 0;
		stream.pendingBytes = 0;
		if (notifyRemote && !stream.conn.dropped) this.#sendControl(stream.conn, { type: "close", id: stream.id });
		stream.resolveClosed(info);
		this.#logViewClosed(stream, info);
		const partner = stream.partner;
		stream.partner = null;
		if (partner) {
			partner.partner = null;
			this.#closeStream(partner, true, info);
		}
	}

	// -------------------------------------------------------------- channels

	#exposeStream(stream: Stream, peerKey: PeerKey, label: string | null): PeerByteChannel {
		let closePromise: Promise<void> | null = null;
		const channel: PeerByteChannel = Object.freeze({
			peerKey,
			lane: stream.lane,
			label,
			get bufferedAmount() {
				return stream.conn.raw.bufferedAmount;
			},
			closed: stream.closed,
			send: (bytes: Uint8Array): Promise<void> => {
				if (stream.finalized || stream.conn.dropped) return Promise.reject(peerError("CHANNEL_NOT_OPEN"));
				if (!(bytes instanceof Uint8Array)) return Promise.reject(peerError("INVALID_ARGUMENT"));
				if (bytes.length > PEER_ROUTE_MAX_PAYLOAD_BYTES) return Promise.reject(peerError("MESSAGE_TOO_LARGE"));
				return this.#sendFrame(stream, bytes);
			},
			close: (): Promise<void> => {
				closePromise ??= (async () => {
					this.#run(() => this.#closeStream(stream, true, NORMAL));
					await stream.closed;
				})();
				return closePromise;
			},
			onMessage: (handler: (bytes: Buffer) => void): (() => void) => {
				if (typeof handler !== "function") throw peerError("INVALID_ARGUMENT");
				stream.handlers.add(handler);
				if (stream.pending.length > 0) this.#scheduleDrain(stream);
				return () => {
					stream.handlers.delete(handler);
				};
			},
		});
		stream.channel = channel;
		return channel;
	}

	#stream0(conn: Conn): PeerByteChannel {
		const raw = conn.raw;
		return Object.freeze({
			peerKey: raw.peerKey,
			lane: raw.lane,
			label: raw.label,
			get bufferedAmount() {
				return raw.bufferedAmount;
			},
			closed: raw.closed,
			send: (bytes: Uint8Array): Promise<void> => {
				if (conn.dropped) return Promise.reject(peerError("CHANNEL_NOT_OPEN"));
				if (!(bytes instanceof Uint8Array)) return Promise.reject(peerError("INVALID_ARGUMENT"));
				if (bytes.length > PEER_ROUTE_MAX_PAYLOAD_BYTES) return Promise.reject(peerError("MESSAGE_TOO_LARGE"));
				return raw.send(frame(PEER_ROUTE_ROSTER_STREAM_ID, bytes));
			},
			close: (): Promise<void> => {
				this.#run(() => this.#dropConn(conn));
				return raw.close();
			},
			onMessage: (handler: (bytes: Buffer) => void): (() => void) => {
				if (typeof handler !== "function") throw peerError("INVALID_ARGUMENT");
				conn.stream0Handlers.add(handler);
				return () => {
					conn.stream0Handlers.delete(handler);
				};
			},
		});
	}
}
