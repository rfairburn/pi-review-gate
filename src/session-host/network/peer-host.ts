/**
 * Receiving half of the inert paired peer transport.
 *
 * One TLS listener (`https.Server`, `requestCert: true`,
 * `rejectUnauthorized: false` for its whole lifetime) carries exactly two fixed
 * request shapes:
 *
 * - `POST /pair`: bounded pairing metadata only. The injected receiving human
 *   approval is bound to the exact client key from the live TLS handshake and to
 *   this listener's stable receiving identity. Nothing application-shaped exists
 *   here.
 * - `GET /app`: fixed WSS upgrade. The gate re-derives the client key from the
 *   live certificate, requires the exact accepted identity and a current
 *   directional grant (`peer->host`) recorded for this stable receiving
 *   identity, and only then calls `wss.handleUpgrade`.
 *
 * Two exact lanes share that one upgrade, distinguished only by subprotocol:
 * the unchanged legacy `pi-peer-app-v1` lane delivered to `onAppChannel`, and an
 * additive `pi-peer-content-v1` lane delivered to `onContentChannel`. The
 * content lane is opt-in: without a content callback it is refused exactly like
 * any other unknown subprotocol, so content bytes can never reach the metadata
 * receiver. Both lanes run the same TLS, accepted-identity, grant, connection
 * bound, and settlement paths.
 *
 * The opt-in routes transport (`pi-peer-routes-v1`) is enabled only with
 * `routes: true`. A routes-capable client offers it together with the legacy
 * app protocol; this host then prefers routes and delivers the channel to
 * `onAppChannel` as the `app` lane with `routes: true`. Without the option the
 * routes protocol is simply never selected, so a routes-offering client gets
 * the unchanged legacy app lane. Only a negotiated routes connection accepts
 * the 4-byte route prefix on top of the unchanged payload bound; it runs on
 * its own WebSocket server instance so the legacy lanes keep their exact
 * `maxPayload`.
 *
 * Pairing and approval records are not scoped to a listener or process instance.
 * Closing and recreating a listener with the same identity and the same injected
 * stores preserves remembered access; a different receiving identity cannot use
 * those records. Pending approvals and cancellation remain instance-local and
 * fail closed after close.
 *
 * `rejectUnauthorized: false` is used narrowly so a self-signed peer key reaches
 * the exact local key comparison; it is not CA trust, and no requestCert mode
 * switching, renegotiation, private Node API, or synthetic connection event is
 * used. A resumed TLS session has no fresh key proof and is refused.
 *
 * Accepted identities and directional grants are injected stores. No filesystem,
 * ambient configuration, listener UI, or session policy is consulted.
 */

import { randomUUID } from "node:crypto";
import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import WebSocket from "ws";
import {
	APP_PATH,
	APP_SUBPROTOCOL,
	CONTENT_SUBPROTOCOL,
	GRANT_CAPABILITY,
	ROUTES_MESSAGING_SUBPROTOCOL,
	ROUTES_SUBPROTOCOL,
	GRANT_DIRECTION,
	PAIRING_PATH,
	PEER_KEY_HEADER,
	PEER_LABEL_HEADER,
	emitDiagnostic,
	isBoundedPeerKeyId,
	isPeerTransportError,
	isValidPeerLabel,
	matchFixedPeerPath,
	peerAppLaneForSubprotocol,
	peerError,
	peerMaxMessageBytes,
	resolvePeerTransportBounds,
	type PeerAppLane,
	type PeerDiagnostic,
	type PeerDiagnosticCode,
	type PeerDiagnosticSink,
	type PeerTransportBounds,
	type PeerWireErrorCode,
} from "./protocol";
import {
	loadOwnedPeerIdentity,
	isWellFormedPeerKey,
	peerKeyFromPeerCertificate,
	peerKeysEqual,
	type OwnedPeerIdentity,
	type PeerIdentityMaterial,
	type PeerKey,
} from "./identity";
import type { AcceptedPeerRecord, AcceptedPeerStore, DirectionalGrantRecord, DirectionalGrantStore } from "./trust";
import {
	createPeerByteChannel,
	type PeerByteChannel,
} from "./channel";

/**
 * Fixed, sanitized outcome of one receiving pairing consent, reported after the
 * host's actual decision path finished.
 *
 * - `accepted`: the receiving approval ran and both local commits (accepted
 *   identity and directional grant) succeeded. It does not claim that the peer
 *   received the HTTP reply.
 * - `denied`: the receiving side denied, or had no approval handler; that
 *   decision committed no new acceptance or grant.
 * - `timeout`: the configured consent window elapsed with no decision.
 * - `aborted`: the connection or the host went away before an acceptance was
 *   usable, including an approval that arrives after the socket or listener is
 *   gone.
 * - `failed`: an injected store rejected the commit. This does not assert
 *   rollback or the absence of previously stored authorization facts.
 */
export type PeerPairingOutcome = "accepted" | "denied" | "timeout" | "aborted" | "failed";

/** Decision inputs the host can be asked for; `failed` is only ever observed. */
type PairingDecision = Exclude<PeerPairingOutcome, "failed">;

/**
 * Observational completion of one pairing consent. It carries no key material,
 * label, address, status text, or error object, and it carries no resolver: an
 * observer cannot approve, deny, cancel, or otherwise change the outcome, and it
 * never rejects.
 */
export interface PeerPairingSettlement {
	readonly outcome: PeerPairingOutcome;
	/** Wall-clock ms since epoch when the decision path settled. */
	readonly settledAt: number;
}

export interface PeerPairingRequest {
	/** Exact key from the live TLS handshake, never a claimed header value. */
	readonly peerKey: PeerKey;
	/** Bounded friendly label only; never identity. */
	readonly label: string;
	readonly requestedAt: number;
	/**
	 * Display-only deadline metadata: this request's start plus the host's
	 * configured consent timeout, so a caller can render or expire a notice
	 * without polling `isPending()`. It grants nothing and changes nothing: the
	 * live connection checks and the existing consent timer stay the authority.
	 */
	readonly expiresAt: number;
	/**
	 * Resolves exactly once, from the existing decision path only, with what
	 * actually happened. `accepted` means the local approval plus the accepted
	 * identity and grant commit succeeded; a store failure reports `failed`, and a
	 * lost connection or closed host reports `aborted` rather than acceptance.
	 */
	readonly settled: Promise<PeerPairingSettlement>;
	isPending(): boolean;
	/** Commit acceptance and the inbound grant; false when the connection is gone. */
	approve(): boolean;
	/** Deny without creating any accepted identity or grant. */
	deny(): boolean;
}

export type PeerPairingRequestHandler = (request: PeerPairingRequest) => void | Promise<void>;
export type PeerAppChannelHandler = (channel: PeerByteChannel) => void | Promise<void>;
export type PeerHostChannel = PeerByteChannel;

export interface PeerHostStats {
	tlsConnections: number;
	tlsErrors: number;
	httpRequests: number;
	upgrades: number;
	resumptionsRejected: number;
	pairingRequests: number;
	pairingAccepted: number;
	pairingDenied: number;
	pairingTimeouts: number;
	pairingAborted: number;
	pairingFailed: number;
	appGateDenied: number;
	appChannelsOpened: number;
}

export interface PeerPairingTestHooks {
	/**
	 * Test-only fixture injection: observes each pending pairing connection with
	 * a destroy-only handle. It cannot write, authorize, or alter trust, and it
	 * exists so a test can reproduce a live socket disappearing before its close
	 * event is delivered. Production integration must not set this hook.
	 */
	readonly onPairingConnection?: (connection: { destroy(): void }) => void;
}

export interface PeerHostOptions {
	readonly identity: OwnedPeerIdentity | PeerIdentityMaterial;
	readonly acceptedPeers: AcceptedPeerStore;
	readonly grants: DirectionalGrantStore;
	readonly onPairingRequest?: PeerPairingRequestHandler;
	/** Legacy `app` lane receiver; unchanged. */
	readonly onAppChannel?: PeerAppChannelHandler;
	/**
	 * Opt-in `content` lane receiver. Supplying this callback is the only way the
	 * listener will negotiate `pi-peer-content-v1`; without it, a content upgrade
	 * keeps the existing `unsupported_subprotocol` refusal. Content channels are
	 * never passed to `onAppChannel`.
	 */
	readonly onContentChannel?: PeerAppChannelHandler;
	/**
	 * Opt in to the negotiated routes transport (`pi-peer-routes-v1`). When a
	 * client offers it, the host prefers it and delivers the channel to
	 * `onAppChannel` with `routes: true`. Default off: routes is never selected
	 * and every client negotiates the unchanged legacy lanes.
	 */
	readonly routes?: boolean;
	/**
	 * Additionally negotiate `pi-peer-routes-messaging-v1` when a client offers
	 * it. Requires `routes: true`. The channel then also has `messaging: true`.
	 * Default off: such a client negotiates plain routes exactly as before.
	 */
	readonly messaging?: boolean;
	readonly bounds?: Partial<PeerTransportBounds>;
	readonly onDiagnostic?: PeerDiagnosticSink;
	/** Test-only fixture injection; see `PeerPairingTestHooks`. */
	readonly testHooks?: PeerPairingTestHooks;
}

export interface PeerHostListenOptions {
	/**
	 * Explicit bind address; there is no default. Only an explicit `*` is
	 * translated by the transport: it requests one IPv6 unspecified listener
	 * with IPv4+IPv6 dual-stack (`::`, `ipv6Only: false`). `0.0.0.0` stays a
	 * plain IPv4 bind, and any other host is forwarded unchanged.
	 */
	readonly host: string;
	/** Explicit port; tests normally use 0 for an owned loopback port. */
	readonly port: number;
}

export interface PeerHost {
	readonly identity: OwnedPeerIdentity;
	readonly key: PeerKey;
	readonly listening: boolean;
	readonly port: number | null;
	readonly pendingPairingCount: number;
	readonly activeChannelCount: number;
	/** Raw TCP/TLS sockets currently admitted, including pre-handshake sockets. */
	readonly transportSocketCount: number;
	readonly stats: PeerHostStats;
	listen(options: PeerHostListenOptions): Promise<{ host: string; port: number }>;
	close(): Promise<void>;
	/** Remove accepted identity and grant for a key; active channels stay untouched. */
	revoke(key: PeerKey | string): boolean;
}

interface PendingPairing {
	readonly connectionId: string;
	readonly peerKey: PeerKey;
	readonly decide: (outcome: PairingDecision) => boolean;
}

const STATUS_REASONS: Readonly<Record<number, string>> = Object.freeze({
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	405: "Method Not Allowed",
	408: "Request Timeout",
	429: "Too Many Requests",
	431: "Request Header Fields Too Large",
	500: "Internal Server Error",
	503: "Service Unavailable",
});

const WEBSOCKET_KEY = /^[+/0-9A-Za-z]{22}==$/;

function firstHeader(value: string | string[] | undefined): string | null {
	if (typeof value === "string") return value;
	if (Array.isArray(value) && value.length === 1) return value[0];
	return null;
}

function rawHeaderCount(request: IncomingMessage): number {
	return Math.floor(request.rawHeaders.length / 2);
}

function rawHeaderBytes(request: IncomingMessage): number {
	let total = 0;
	for (const value of request.rawHeaders) total += Buffer.byteLength(value, "utf8") + 2;
	return total;
}

function peerKeyOfSocket(socket: unknown): PeerKey | null {
	const candidate = socket as { getPeerCertificate?: () => unknown };
	if (typeof candidate.getPeerCertificate !== "function") return null;
	try {
		return peerKeyFromPeerCertificate(candidate.getPeerCertificate());
	} catch {
		return null;
	}
}

function fixedResponseBody(code: PeerWireErrorCode): string {
	return JSON.stringify({ error: code });
}

function writeHttpResponse(
	response: ServerResponse,
	status: number,
	payload: Record<string, unknown>,
): void {
	if (response.writableEnded || response.destroyed) return;
	const body = JSON.stringify(payload);
	try {
		response.writeHead(status, {
			"content-type": "application/json",
			"content-length": Buffer.byteLength(body),
			"cache-control": "no-store",
			connection: "close",
		});
		response.end(body);
	} catch {
		try {
			response.destroy();
		} catch {
			// Already gone.
		}
	}
}

function rejectHttp(response: ServerResponse, status: number, code: PeerWireErrorCode): void {
	writeHttpResponse(response, status, { error: code });
}

function rejectSocket(socket: Duplex, status: number, code: PeerWireErrorCode): void {
	if (socket.destroyed) return;
	const body = fixedResponseBody(code);
	const head =
		`HTTP/1.1 ${status} ${STATUS_REASONS[status] ?? "Error"}\r\n` +
		"content-type: application/json\r\n" +
		`content-length: ${Buffer.byteLength(body)}\r\n` +
		"cache-control: no-store\r\n" +
		"connection: close\r\n\r\n";
	try {
		socket.end(head + body);
	} catch {
		try {
			socket.destroy();
		} catch {
			// Already gone.
		}
	}
}

function validateListenAddress(host: unknown, port: unknown): { host: string; port: number } {
	if (
		typeof host !== "string" ||
		host.length === 0 ||
		host.length > 255 ||
		/[\s/\\?#@]/.test(host) ||
		typeof port !== "number" ||
		!Number.isInteger(port) ||
		port < 0 ||
		port > 65_535
	) {
		throw peerError("INVALID_ARGUMENT");
	}
	return { host, port };
}

/**
 * The single bind this transport opens for one admitted listen request. This is
 * the whole wildcard policy: only an explicit `*` is mapped, to one IPv6
 * unspecified listener that accepts IPv4 and IPv6 on the same handle. Every
 * other host (including `0.0.0.0`) keeps its existing IPv4/IPv6 semantics, an
 * explicit port is always forwarded as given (port `0` still means an owned
 * ephemeral port), and nothing here retries, falls back, picks another address,
 * or opens a second listener. A platform that cannot bind the requested
 * dual-stack listener fails with the existing bind error.
 */
function resolveListenTarget(address: { host: string; port: number }): {
	host: string;
	port: number;
	ipv6Only?: false;
} {
	if (address.host !== "*") return address;
	return { host: "::", port: address.port, ipv6Only: false };
}

export function createPeerHost(options: PeerHostOptions): PeerHost {
	if (!options || typeof options !== "object") throw peerError("INVALID_ARGUMENT");
	const identity = loadOwnedPeerIdentity(options.identity);
	if (
		typeof options.acceptedPeers?.get !== "function" ||
		typeof options.acceptedPeers.set !== "function" ||
		typeof options.acceptedPeers.delete !== "function" ||
		typeof options.grants?.get !== "function" ||
		typeof options.grants.set !== "function" ||
		typeof options.grants.delete !== "function"
	) {
		throw peerError("INVALID_ARGUMENT");
	}
	if (options.routes !== undefined && typeof options.routes !== "boolean") throw peerError("INVALID_ARGUMENT");
	const routesEnabled = options.routes === true;
	if (options.messaging !== undefined && typeof options.messaging !== "boolean") throw peerError("INVALID_ARGUMENT");
	const messagingEnabled = options.messaging === true;
	if (messagingEnabled && !routesEnabled) throw peerError("INVALID_ARGUMENT");
	const bounds = resolvePeerTransportBounds(options.bounds);
	// Content is opt-in per host instance: the lane only exists when a receiver
	// was actually supplied for it.
	const contentEnabled = typeof options.onContentChannel === "function";
	const acceptedPeers = options.acceptedPeers;
	const grants = options.grants;
	const onDiagnostic = options.onDiagnostic;
	const receiverKeyId = identity.key.keyId;
	const stats: PeerHostStats = {
		tlsConnections: 0,
		tlsErrors: 0,
		httpRequests: 0,
		upgrades: 0,
		resumptionsRejected: 0,
		pairingRequests: 0,
		pairingAccepted: 0,
		pairingDenied: 0,
		pairingTimeouts: 0,
		pairingAborted: 0,
		pairingFailed: 0,
		appGateDenied: 0,
		appChannelsOpened: 0,
	};

	let diagnosticSinkEnabled = true;
	const diagnostic = (code: PeerDiagnosticCode, extra?: { statusCode?: number; count?: number }): void => {
		if (!diagnosticSinkEnabled) return;
		const event: PeerDiagnostic = {
			code,
			role: "host",
			...(extra?.statusCode === undefined ? {} : { statusCode: extra.statusCode }),
			...(extra?.count === undefined ? {} : { count: extra.count }),
		};
		diagnosticSinkEnabled = emitDiagnostic(onDiagnostic, event);
	};

	const pending = new Map<string, PendingPairing>();
	const pendingTimers = new Set<NodeJS.Timeout>();
	const rawSockets = new Set<Duplex>();
	const tlsSockets = new Set<TLSSocket>();
	const appChannels = new Map<InstanceType<typeof WebSocket>, PeerByteChannel>();
	const activePerPeer = new Map<string, number>();
	const pendingPerPeer = new Map<string, number>();
	let pendingUpgrades = 0;
	let listenStartup: Promise<void> | null = null;
	let serverClosePromise: Promise<void> | null = null;
	let closing: Promise<void> | null = null;
	let closed = false;

	const wss = new WebSocket.WebSocketServer({
		noServer: true,
		clientTracking: false,
		perMessageDeflate: false,
		autoPong: false,
		maxPayload: bounds.maxWebSocketMessageBytes,
		handleProtocols: (protocols: Set<string>) => {
			// Deterministic preference: if a peer offers both supported protocols the
			// unchanged legacy lane wins. A content upgrade negotiates only on a host
			// that opted in; anything else leaves the upgrade refused.
			if (protocols.has(APP_SUBPROTOCOL)) return APP_SUBPROTOCOL;
			if (contentEnabled && protocols.has(CONTENT_SUBPROTOCOL)) return CONTENT_SUBPROTOCOL;
			return false;
		},
		// ws 8.22.0 supports closeTimeout; the pinned @types/ws 8.18.2 does not declare it.
		closeTimeout: bounds.closeTimeoutMs,
	} as WebSocket.ServerOptions & { closeTimeout: number });
	// The routes transport has its own server only so it can carry the 4-byte
	// route prefix; the legacy server above keeps its exact payload bound. It
	// selects nothing but the routes protocol and exists only when opted in.
	const routesWss = routesEnabled
		? new WebSocket.WebSocketServer({
				noServer: true,
				clientTracking: false,
				perMessageDeflate: false,
				autoPong: false,
				maxPayload: peerMaxMessageBytes(bounds, true),
				handleProtocols: (protocols: Set<string>) =>
					messagingEnabled && protocols.has(ROUTES_MESSAGING_SUBPROTOCOL)
						? ROUTES_MESSAGING_SUBPROTOCOL
						: protocols.has(ROUTES_SUBPROTOCOL)
							? ROUTES_SUBPROTOCOL
							: false,
				closeTimeout: bounds.closeTimeoutMs,
			} as WebSocket.ServerOptions & { closeTimeout: number })
		: null;
	for (const wsServer of routesWss ? [wss, routesWss] : [wss]) {
		wsServer.on("error", () => diagnostic("tls_error"));
		wsServer.on("wsClientError", (_error: Error, socket: Duplex) => {
			// ws can abort a malformed upgrade before our handler sees it; keep the
			// refusal sanitized and the socket owned.
			rejectSocket(socket, 400, "bad_request");
		});
	}

	const server = https.createServer(
		{
			key: identity.privateKeyPem,
			cert: identity.certificatePem,
			requestCert: true,
			rejectUnauthorized: false,
			minVersion: "TLSv1.2",
			maxVersion: "TLSv1.3",
			maxHeaderSize: bounds.maxHttpHeaderBytes,
			handshakeTimeout: bounds.tlsHandshakeTimeoutMs,
		},
		handleRequest,
	);
	server.maxHeadersCount = bounds.maxHttpHeaders;
	server.requestTimeout = bounds.requestTimeoutMs;
	server.headersTimeout = Math.min(bounds.httpHeadersTimeoutMs, bounds.requestTimeoutMs);
	server.keepAliveTimeout = 500;
	server.on("error", () => diagnostic("tls_error"));

	const closeListener = (): Promise<void> => {
		if (serverClosePromise) return serverClosePromise;
		serverClosePromise = new Promise<void>((resolve) => {
			if (!server.listening) {
				resolve();
				return;
			}
			server.closeAllConnections?.();
			server.closeIdleConnections?.();
			try {
				server.close(() => resolve());
			} catch {
				resolve();
			}
		});
		return serverClosePromise;
	};

	server.prependListener("connection", (socket: Duplex) => {
		if (rawSockets.size >= bounds.maxTransportSockets) {
			// Admission is bounded before TLS or application work. Destroy the
			// excess raw socket immediately so unauthenticated peers cannot grow
			// descriptor or buffer state without limit.
			diagnostic("host_connection_refused");
			try {
				socket.destroy();
			} catch {
				// Already gone.
			}
			return;
		}
		rawSockets.add(socket);
		socket.once("close", () => {
			rawSockets.delete(socket);
			diagnostic("host_disconnected");
		});
		socket.on("error", () => {
			// Owned socket errors are expected during teardown.
		});
		diagnostic("host_connected");
	});

	server.on("secureConnection", (socket: TLSSocket) => {
		stats.tlsConnections++;
		tlsSockets.add(socket);
		socket.once("close", () => tlsSockets.delete(socket));
		socket.on("error", () => {
			// Owned socket errors are expected during teardown.
		});
		if (socket.isSessionReused()) {
			// A resumed session has no fresh CertificateVerify, so a key's
			// proof-of-possession would be stale. Refuse rather than bind trust to
			// unproven session state.
			stats.resumptionsRejected++;
			diagnostic("host_resumption_rejected");
			try {
				socket.destroy();
			} catch {
				// Already gone.
			}
			return;
		}
		try {
			socket.disableRenegotiation();
		} catch {
			// TLS 1.3 has no renegotiation; older stacks may already disable it.
		}
	});

	server.on("tlsClientError", (_error: Error, socket: Duplex) => {
		stats.tlsErrors++;
		diagnostic("tls_error");
		try {
			socket.destroy();
		} catch {
			// Already gone.
		}
	});

	server.on("clientError", (error: Error, socket: Duplex) => {
		const status = (error as { code?: string }).code === "HPE_HEADER_OVERFLOW" ? 431 : 400;
		rejectSocket(socket, status, status === 431 ? "header_too_large" : "bad_request");
	});

	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		handleUpgrade(request, socket, head);
	});

	function safeAccepted(keyId: string): AcceptedPeerRecord | undefined {
		return acceptedPeers.get(keyId);
	}

	function safeGrant(keyId: string): DirectionalGrantRecord | undefined {
		return grants.get(keyId);
	}

	function isCurrentAccepted(record: AcceptedPeerRecord | undefined, peerKey: PeerKey): boolean {
		return (
			record !== undefined &&
			record.receiverKeyId === receiverKeyId &&
			isWellFormedPeerKey(record.key) &&
			peerKeysEqual(record.key, peerKey)
		);
	}

	function isCurrentGrant(record: DirectionalGrantRecord | undefined, peerKey: PeerKey): boolean {
		return (
			record !== undefined &&
			record.receiverKeyId === receiverKeyId &&
			record.peerKeyId === peerKey.keyId &&
			record.direction === GRANT_DIRECTION &&
			record.capability === GRANT_CAPABILITY
		);
	}

	function respondAlreadyAccepted(response: ServerResponse, peerKey: PeerKey): void {
		writeHttpResponse(response, 200, {
			status: "already_accepted",
			acceptedPeerKey: peerKey.keyId,
		});
	}

	function handleRequest(request: IncomingMessage, response: ServerResponse): void {
		stats.httpRequests++;
		const peerKey = peerKeyOfSocket(request.socket);
		if (rawHeaderBytes(request) > bounds.maxHttpHeaderBytes || rawHeaderCount(request) > bounds.maxHttpHeaders) {
			rejectHttp(response, 431, "header_too_large");
			return;
		}
		const path = matchFixedPeerPath(request.url);
		if (path !== PAIRING_PATH) {
			rejectHttp(response, 404, "unknown_path");
			return;
		}
		if (request.method !== "POST") {
			rejectHttp(response, 405, "method_not_allowed");
			return;
		}
		if (!peerKey) {
			rejectHttp(response, 401, "no_client_certificate");
			return;
		}
		if (request.headers.upgrade !== undefined) {
			rejectHttp(response, 400, "upgrade_not_allowed");
			return;
		}
		const labelHeader = request.headers[PEER_LABEL_HEADER];
		const label = typeof labelHeader === "string" ? labelHeader.trim() : "";
		if (!isValidPeerLabel(label, bounds.maxLabelBytes)) {
			rejectHttp(response, 400, "invalid_label");
			return;
		}
		if (request.headers["transfer-encoding"] !== undefined || request.headers.expect !== undefined) {
			rejectHttp(response, 400, "unexpected_body");
			return;
		}
		const rawLength = request.headers["content-length"];
		if (rawLength !== undefined) {
			const contentLength = Number(rawLength);
			if (!Number.isSafeInteger(contentLength) || contentLength !== 0) {
				rejectHttp(response, 400, "unexpected_body");
				return;
			}
		}
		const claimHeader = request.headers[PEER_KEY_HEADER];
		const claim = typeof claimHeader === "string" ? claimHeader.trim() : undefined;
		if (claimHeader !== undefined && claim !== undefined && claim !== peerKey.keyId) {
			// Names and claimed keys are not identity. The live TLS certificate is.
			rejectHttp(response, 400, "claim_mismatch");
			return;
		}
		if (claimHeader !== undefined && (claim === undefined || !isBoundedPeerKeyId(claim))) {
			rejectHttp(response, 400, "claim_mismatch");
			return;
		}
		handlePairing(request, response, peerKey, label);
	}

	function handlePairing(
		request: IncomingMessage,
		response: ServerResponse,
		peerKey: PeerKey,
		label: string,
	): void {
		stats.pairingRequests++;
		if (closed) {
			rejectHttp(response, 503, "pairing_failed");
			return;
		}
		if (pending.size >= bounds.maxPendingConsents) {
			rejectHttp(response, 429, "too_many_pending");
			return;
		}

		let existingAccepted: AcceptedPeerRecord | undefined;
		let existingGrant: DirectionalGrantRecord | undefined;
		try {
			existingAccepted = safeAccepted(peerKey.keyId);
			existingGrant = safeGrant(peerKey.keyId);
		} catch {
			rejectHttp(response, 500, "pairing_failed");
			return;
		}
		if (isCurrentAccepted(existingAccepted, peerKey) && isCurrentGrant(existingGrant, peerKey)) {
			// Idempotent confirmation of a key this receiving identity already accepted.
			respondAlreadyAccepted(response, peerKey);
			return;
		}

		diagnostic("pairing_requested");
		const connectionId = randomUUID();
		const requestedAt = Date.now();
		let settled = false;
		let timer: NodeJS.Timeout | null = null;

		// The settlement handle is created here and its resolver never leaves this
		// closure, so a callback receiver can observe the real result but cannot
		// manufacture one. It resolves at most once, below, from `decide`.
		let observeSettlement: (outcome: PeerPairingOutcome) => void = () => undefined;
		const settlement: Promise<PeerPairingSettlement> = new Promise<PeerPairingSettlement>((resolve) => {
			observeSettlement = (outcome: PeerPairingOutcome): void => {
				resolve(Object.freeze({ outcome, settledAt: Date.now() }));
			};
		});

		const connectionIsLive = (): boolean =>
			!closed &&
			!request.destroyed &&
			!request.socket.destroyed &&
			!request.socket.readableEnded &&
			!response.destroyed &&
			!response.writableEnded &&
			!response.writableFinished;

		const decide = (outcome: PairingDecision): boolean => {
			if (settled) return false;
			let effective = outcome;
			if (outcome === "accepted" && !connectionIsLive()) effective = "aborted";
			settled = true;
			if (timer) {
				clearTimeout(timer);
				pendingTimers.delete(timer);
				timer = null;
			}
			pending.delete(connectionId);

			if (effective === "accepted") {
				try {
					acceptedPeers.set({
						key: peerKey,
						label,
						acceptedAt: Date.now(),
						receiverKeyId,
					});
					try {
						grants.set({
							peerKeyId: peerKey.keyId,
							direction: GRANT_DIRECTION,
							capability: GRANT_CAPABILITY,
							grantedAt: Date.now(),
							receiverKeyId,
						});
					} catch (error) {
						try {
							acceptedPeers.delete(peerKey.keyId);
						} catch {
							// Store failure is already fail-closed; no grant exists.
						}
						throw error;
					}
				} catch {
					stats.pairingFailed++;
					diagnostic("pairing_denied");
					rejectHttp(response, 500, "pairing_failed");
					// The commit did not report success. Do not assert that rollback
					// succeeded or that previously stored authorization facts are absent.
					observeSettlement("failed");
					return false;
				}
				stats.pairingAccepted++;
				diagnostic("pairing_accepted");
				// The local commit above is the accepted outcome; writing the reply is
				// delivery to the peer and is deliberately not part of it.
				observeSettlement("accepted");
				writeHttpResponse(response, 200, { status: "accepted", acceptedPeerKey: peerKey.keyId });
				return true;
			}
			if (effective === "timeout") {
				stats.pairingTimeouts++;
				diagnostic("pairing_timeout");
				writeHttpResponse(response, 408, { status: "timeout" });
			} else if (effective === "denied") {
				stats.pairingDenied++;
				diagnostic("pairing_denied");
				writeHttpResponse(response, 403, { status: "denied" });
			} else {
				stats.pairingAborted++;
				diagnostic("pairing_aborted");
				writeHttpResponse(response, 400, { status: "aborted" });
			}
			observeSettlement(effective);
			return effective === outcome;
		};

		// Arm the existing consent timer before handing off the request. The display
		// deadline uses this request setup and configured duration; only the timer
		// and live connection checks are authority, not the wall clock.
		timer = setTimeout(() => decide("timeout"), bounds.consentTimeoutMs);
		timer.unref?.();
		pendingTimers.add(timer);

		const pairingRequest: PeerPairingRequest = Object.freeze({
			peerKey,
			label,
			requestedAt,
			expiresAt: requestedAt + bounds.consentTimeoutMs,
			settled: settlement,
			isPending: () => !settled,
			approve: () => decide("accepted"),
			deny: () => decide("denied"),
		});
		pending.set(connectionId, { connectionId, peerKey, decide });

		request.socket.once("close", () => {
			if (!settled) decide("aborted");
		});
		response.once("close", () => {
			if (!settled) decide("aborted");
		});

		if (options.testHooks !== undefined) {
			if (typeof options.testHooks !== "object" || options.testHooks === null) {
				decide("denied");
				return;
			}
			const testHook = options.testHooks.onPairingConnection;
			if (testHook !== undefined) {
				if (typeof testHook !== "function") {
					decide("denied");
					return;
				}
				try {
					testHook({
						destroy: () => {
							try {
								request.socket.destroy();
							} catch {
								// Already gone.
							}
						},
					});
				} catch {
					// A fixture failure is fail-closed, like any caller exception.
					decide("denied");
					return;
				}
			}
		}

		const handler = options.onPairingRequest;
		if (typeof handler !== "function") {
			decide("denied");
			return;
		}
		try {
			const result = handler(pairingRequest);
			if (result && typeof (result as Promise<void>).then === "function") {
				(result as Promise<void>).catch(() => {
					decide("denied");
				});
			}
		} catch {
			// A caller exception is fail-closed: no acceptance, no grant.
			decide("denied");
		}
	}

	function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		stats.upgrades++;
		if (rawHeaderBytes(request) > bounds.maxHttpHeaderBytes || rawHeaderCount(request) > bounds.maxHttpHeaders) {
			rejectSocket(socket, 431, "header_too_large");
			return;
		}
		const peerKey = peerKeyOfSocket(socket);
		if (!peerKey) {
			rejectSocket(socket, 401, "no_client_certificate");
			return;
		}
		const path = matchFixedPeerPath(request.url);
		if (path !== APP_PATH) {
			rejectSocket(socket, 404, "unknown_path");
			return;
		}
		if (request.method !== "GET") {
			rejectSocket(socket, 405, "method_not_allowed");
			return;
		}
		const upgradeHeader = firstHeader(request.headers.upgrade);
		const connectionHeader = firstHeader(request.headers.connection);
		const keyHeader = firstHeader(request.headers["sec-websocket-key"]);
		const versionHeader = firstHeader(request.headers["sec-websocket-version"]);
		const protocolHeader = firstHeader(request.headers["sec-websocket-protocol"]);
		if (
			upgradeHeader?.toLowerCase() !== "websocket" ||
			!connectionHeader
				?.toLowerCase()
				.split(",")
				.some((token) => token.trim() === "upgrade") ||
			!keyHeader ||
			!WEBSOCKET_KEY.test(keyHeader) ||
			versionHeader !== "13" ||
			request.headers["sec-websocket-extensions"] !== undefined
		) {
			rejectSocket(socket, 400, "bad_request");
			return;
		}
		const offered = protocolHeader?.split(",").map((value) => value.trim()) ?? [];
		// The requested lane comes only from the exact supported protocols the peer
		// offered. Unknown or missing protocols have no lane and fail closed; if both
		// are offered, the legacy lane is the deterministic choice. The opt-in
		// routes transport is preferred only on a host that enabled it; it is the
		// `app` lane and passes exactly the same gates.
		const requestedMessaging = messagingEnabled && offered.includes(ROUTES_MESSAGING_SUBPROTOCOL);
		const requestedRoutes = routesEnabled && (offered.includes(ROUTES_SUBPROTOCOL) || requestedMessaging);
		const requestedLane: PeerAppLane | null = requestedRoutes
			? "app"
			: offered.includes(APP_SUBPROTOCOL)
			? "app"
			: offered.includes(CONTENT_SUBPROTOCOL)
				? "content"
				: null;
		if (requestedLane === null) {
			rejectSocket(socket, 400, "unsupported_subprotocol");
			return;
		}
		if (requestedLane === "content" && !contentEnabled) {
			// No content receiver was supplied, so the content lane does not exist on
			// this host. Refuse it exactly like any other unsupported subprotocol.
			rejectSocket(socket, 400, "unsupported_subprotocol");
			return;
		}

		let acceptedRecord: AcceptedPeerRecord | undefined;
		let grantRecord: DirectionalGrantRecord | undefined;
		try {
			acceptedRecord = safeAccepted(peerKey.keyId);
			grantRecord = safeGrant(peerKey.keyId);
		} catch {
			rejectSocket(socket, 403, "not_authorized");
			return;
		}
		if (!isCurrentAccepted(acceptedRecord, peerKey) || !isCurrentGrant(grantRecord, peerKey)) {
			stats.appGateDenied++;
			diagnostic("app_refused", { statusCode: 403 });
			rejectSocket(socket, 403, "not_authorized");
			return;
		}
		if (requestedLane === "app" && typeof options.onAppChannel !== "function") {
			rejectSocket(socket, 503, "app_unavailable");
			return;
		}
		if (closed || appChannels.size + pendingUpgrades >= bounds.maxConnections) {
			rejectSocket(socket, 503, "too_many_connections");
			return;
		}
		const currentPerPeer = (activePerPeer.get(peerKey.keyId) ?? 0) + (pendingPerPeer.get(peerKey.keyId) ?? 0);
		if (currentPerPeer >= bounds.maxConnectionsPerPeer) {
			rejectSocket(socket, 503, "too_many_connections");
			return;
		}

		pendingUpgrades++;
		pendingPerPeer.set(peerKey.keyId, (pendingPerPeer.get(peerKey.keyId) ?? 0) + 1);
		let released = false;
		const releaseReservation = (): void => {
			if (released) return;
			released = true;
			pendingUpgrades--;
			const remaining = (pendingPerPeer.get(peerKey.keyId) ?? 1) - 1;
			if (remaining <= 0) pendingPerPeer.delete(peerKey.keyId);
			else pendingPerPeer.set(peerKey.keyId, remaining);
		};

		let admitted = false;
		try {
			const upgradeServer = requestedRoutes && routesWss ? routesWss : wss;
			upgradeServer.handleUpgrade(request, socket, head, (ws: InstanceType<typeof WebSocket>) => {
				admitted = true;
				releaseReservation();
				try {
					if (closed) {
						try {
							ws.terminate();
						} catch {
							// Already gone.
						}
						return;
					}
					// The lane is the protocol ws actually negotiated, never an unvalidated
					// label, and it must match the lane this request was admitted for.
					// A routes request must have negotiated exactly the routes protocol, and
					// a legacy request must never have negotiated it.
					const negotiatedMessaging = ws.protocol === ROUTES_MESSAGING_SUBPROTOCOL;
					const negotiatedRoutes = ws.protocol === ROUTES_SUBPROTOCOL || negotiatedMessaging;
					const lane = negotiatedRoutes ? "app" : peerAppLaneForSubprotocol(ws.protocol);
					const handler = lane === "content" ? options.onContentChannel : options.onAppChannel;
					if (
						lane === null ||
						lane !== requestedLane ||
						negotiatedRoutes !== requestedRoutes ||
						negotiatedMessaging !== requestedMessaging ||
						typeof handler !== "function"
					) {
						try {
							ws.terminate();
						} catch {
							// Already gone.
						}
						return;
					}
					const channel = createPeerByteChannel({
						ws,
						peerKey,
						lane,
						...(negotiatedRoutes ? { routes: true } : {}),
						...(negotiatedMessaging ? { messaging: true } : {}),
						label: acceptedRecord?.label ?? null,
						bounds,
						isServer: true,
						diagnostic,
						onFinalized: () => {
							appChannels.delete(ws);
							const active = (activePerPeer.get(peerKey.keyId) ?? 1) - 1;
							if (active <= 0) activePerPeer.delete(peerKey.keyId);
							else activePerPeer.set(peerKey.keyId, active);
						},
					});
					appChannels.set(ws, channel);
					activePerPeer.set(peerKey.keyId, (activePerPeer.get(peerKey.keyId) ?? 0) + 1);
					stats.appChannelsOpened++;
					diagnostic("app_channel_opened");
					try {
						const result = handler(channel);
						if (result && typeof (result as Promise<void>).then === "function") {
							(result as Promise<void>).catch(() => {
								void channel.close();
							});
						}
					} catch {
						// Caller exceptions close rather than leaving an unsupervised channel.
						void channel.close();
					}
				} catch {
					try {
						ws.terminate();
					} catch {
						// Already gone.
					}
				}
			});
		} catch {
			rejectSocket(socket, 503, "pairing_failed");
		} finally {
			// ws calls the callback synchronously on success; if it aborted without
			// calling back, the reservation must not leak.
			if (!admitted) releaseReservation();
		}
	}

	let port: number | null = null;
	const host: PeerHost = {
		identity,
		key: identity.key,
		stats,
		get listening() {
			return server.listening;
		},
		get port() {
			return port;
		},
		get pendingPairingCount() {
			return pending.size;
		},
		get activeChannelCount() {
			return appChannels.size;
		},
		get transportSocketCount() {
			return rawSockets.size;
		},
		async listen(listenOptions: PeerHostListenOptions): Promise<{ host: string; port: number }> {
			if (closed) throw peerError("HOST_CLOSED");
			if (server.listening || listenStartup !== null) throw peerError("INVALID_ARGUMENT");
			const target = resolveListenTarget(validateListenAddress(listenOptions?.host, listenOptions?.port));
			let startupFinished = false;
			const startup = new Promise<void>((resolve, reject) => {
				let settled = false;
				const finish = (error?: Error): void => {
					if (settled) return;
					settled = true;
					startupFinished = true;
					server.off("error", onError);
					server.off("listening", onListening);
					listenStartup = null;
					if (error) reject(error);
					else resolve();
				};
				const onError = (): void => finish(peerError("LISTENER_BIND_FAILED"));
				const onListening = (): void => {
					if (closed) {
						// The bind won the race with close(). Destroy anything the brief
						// listening window admitted, then stop the listener before settling
						// the startup promise so close() cannot finish ahead of it.
						for (const socket of [...tlsSockets]) {
							try {
								socket.destroy();
							} catch {
								// Already gone.
							}
						}
						for (const socket of [...rawSockets]) {
							try {
								socket.destroy();
							} catch {
								// Already gone.
							}
						}
						void closeListener().finally(() => finish(peerError("HOST_CLOSED")));
						return;
					}
					finish();
				};
				server.once("error", onError);
				server.once("listening", onListening);
				try {
					server.listen(target);
				} catch {
					finish(peerError("LISTENER_BIND_FAILED"));
				}
			});
			if (!startupFinished) listenStartup = startup;
			try {
				await startup;
			} catch (error) {
				throw isPeerTransportError(error) ? error : peerError("LISTENER_BIND_FAILED");
			}
			if (closed) {
				try {
					server.close();
				} catch {
					// Already closed by the coordinated close path.
				}
				throw peerError("HOST_CLOSED");
			}
			const bound = server.address();
			if (!bound || typeof bound === "string") {
				throw peerError("LISTENER_BIND_FAILED");
			}
			port = bound.port;
			// Canonical bound host: `*` reports the `::` listener it actually bound.
			return { host: target.host, port: bound.port };
		},
		close(): Promise<void> {
			if (closing) return closing;
			closed = true;
			closing = (async () => {
				// A pending bind/address lookup must settle before teardown so close()
				// cannot report completion while a late listener can still appear.
				const startup = listenStartup;
				if (startup !== null) {
					try {
						await startup;
					} catch {
						// A bind that lost the race to close() is already stopped by the
						// startup handler; continue tearing down any remainder.
					}
				}
				for (const entry of [...pending.values()]) entry.decide("aborted");
				pending.clear();
				for (const timer of pendingTimers) clearTimeout(timer);
				pendingTimers.clear();
				const channels = [...appChannels.values()];
				await Promise.allSettled(channels.map((channel) => channel.close()));
				appChannels.clear();
				activePerPeer.clear();
				pendingPerPeer.clear();
				pendingUpgrades = 0;
				for (const socket of [...tlsSockets]) {
					try {
						socket.destroy();
					} catch {
						// Already gone.
					}
				}
				tlsSockets.clear();
				for (const socket of [...rawSockets]) {
					try {
						socket.destroy();
					} catch {
						// Already gone.
					}
				}
				rawSockets.clear();
				await closeListener();
				for (const wsServer of routesWss ? [wss, routesWss] : [wss]) {
					try {
						wsServer.close();
					} catch {
						// Already closed.
					}
				}
				diagnostic("host_closed");
				port = null;
			})();
			return closing;
		},
		revoke(key: PeerKey | string): boolean {
			const keyId = typeof key === "string" ? key : key.keyId;
			if (!isBoundedPeerKeyId(keyId)) return false;
			let hadGrant = false;
			let hadAccepted = false;
			try {
				hadGrant = grants.delete(keyId);
				hadAccepted = acceptedPeers.delete(keyId);
			} catch {
				return false;
			}
			return hadGrant || hadAccepted;
		},
	};
	return host;
}
