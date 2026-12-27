/**
 * Wire codec and strict validation for live peer messaging (SessionPeers /
 * SessionSend) on a negotiated `pi-peer-routes-messaging-v1` route transport.
 *
 * Pure: constants, bounds, encoding, and validation only. No IO, timers, or
 * ambient configuration. The state machine lives in `peer-routes.ts`.
 *
 * All messaging frames travel on one reserved virtual stream id
 * ({@link PEER_MESSAGING_STREAM_ID}) and only on a connection that negotiated
 * the messaging subprotocol; an old peer or the Android viewer never sees one.
 * Each frame is one UTF-8 JSON object with an exact key set:
 *
 * - `{type:"allow",allow}` — this end currently permits message exchange with
 *   the remote (its bidirectional setting is on and it authorizes the remote).
 *   Sent after `hello` and on every change.
 * - `{type:"reach",keyId,reachable}` — hub-side messaging relay eligibility,
 *   separate from roster advertisements. A hub announces another spoke only
 *   while relay hosts is on and BOTH spoke links are messaging-usable (mutual
 *   authorization and bidirectional on each) with both spokes allowing relay;
 *   the announcement is therefore always symmetric, and it is withdrawn on any
 *   grant, opt-in, or link loss. Spokes use it for discovery and for accepting
 *   forwarded requests; a roster advertisement never implies it.
 * - `{type:"request",id,target,origin,body}` — one request. `target` is `""`
 *   for the receiving host itself or an advertised origin key for one hub hop;
 *   `origin` is `""` unless a hub is delivering a forwarded request, then it
 *   names the advertised origin key the hub proved. Never both. `id` is a
 *   strictly increasing positive safe integer per sender and connection, so a
 *   request id is processed at most once.
 * - `{type:"response",id,body}` — the one answer to request `id`.
 *
 * Background counts need no new frame, key, or subprotocol, because an older
 * build ends the connection on any of those. The reader puts `background:true`
 * in a `list` request body. A build that knows it may answer with background
 * fields. An older host or hub answers an unknown body `refused` and keeps the
 * connection, and the reader then asks for the original list once (see
 * `peer-routes.ts`). A `list` request without the marker is only ever answered
 * with original rows, which are all an older reader accepts.
 *
 * No address is ever carried: hosts are named by canonical SPKI key ids and
 * every host id is derived locally with `sessionPeerHostId`.
 */

import {
	SESSION_PEER_MAX_PEERS,
	isSessionPeerAddress,
	isSessionPeerEnvelope,
	isSessionPeerId,
	isSessionPeerListing,
	isSessionPeerResult,
	type SessionPeer,
	type SessionPeerListing,
	type SessionPeerRequest,
	type SessionPeerResponse,
} from "../session-peer";
import { DEFAULT_PEER_TRANSPORT_BOUNDS } from "./protocol";

/** Reserved virtual stream id for messaging frames on a messaging link only. */
export const PEER_MESSAGING_STREAM_ID = 0xffff_fffe;
/** One messaging frame payload; identical to the route payload bound. */
export const PEER_MESSAGING_MAX_FRAME_BYTES = DEFAULT_PEER_TRANSPORT_BOUNDS.maxWebSocketMessageBytes;
/** Headroom kept for the frame envelope (type, id, target, origin keys). */
const FRAME_HEADROOM_BYTES = 2048;
/** Largest encoded request or response body. */
export const PEER_MESSAGING_MAX_BODY_BYTES = PEER_MESSAGING_MAX_FRAME_BYTES - FRAME_HEADROOM_BYTES;
/** Requests awaiting a response, and requests being served, per connection and direction. */
export const PEER_MESSAGING_MAX_PENDING = 16;
/** Messaging relay announcements accepted from one connection. */
export const PEER_MESSAGING_MAX_REACH_PER_CONNECTION = 64;
/** Bound on an opaque resolve selector (`hostRunId`, `rowId`). */
export const PEER_MESSAGING_MAX_SELECTOR_BYTES = 256;

export type PeerMessagingFrame =
	| { readonly type: "allow"; readonly allow: boolean }
	| { readonly type: "reach"; readonly keyId: string; readonly reachable: boolean }
	| {
			readonly type: "request";
			readonly id: number;
			readonly target: string;
			readonly origin: string;
			readonly body: unknown;
	  }
	| { readonly type: "response"; readonly id: number; readonly body: unknown };

const utf8 = new TextDecoder("utf-8", { fatal: true });

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.getPrototypeOf(value) === Object.prototype;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

export function isPeerMessagingRequestId(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 1;
}

/**
 * Structural decoder: exact key sets and primitive types, or null. Key fields
 * are returned as strings; the caller validates them as canonical keys.
 */
export function decodePeerMessagingFrame(payload: Uint8Array): PeerMessagingFrame | null {
	if (payload.length === 0 || payload.length > PEER_MESSAGING_MAX_FRAME_BYTES) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8.decode(payload));
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) return null;
	switch (parsed.type) {
		case "allow":
			if (!hasExactKeys(parsed, ["type", "allow"]) || typeof parsed.allow !== "boolean") return null;
			return { type: "allow", allow: parsed.allow };
		case "reach":
			if (!hasExactKeys(parsed, ["type", "keyId", "reachable"])) return null;
			if (typeof parsed.keyId !== "string" || typeof parsed.reachable !== "boolean") return null;
			return { type: "reach", keyId: parsed.keyId, reachable: parsed.reachable };
		case "request": {
			if (!hasExactKeys(parsed, ["type", "id", "target", "origin", "body"])) return null;
			const { id, target, origin, body } = parsed;
			if (!isPeerMessagingRequestId(id) || typeof target !== "string" || typeof origin !== "string") return null;
			// One hop only: a request names a next hop or a proven origin, never both.
			if (target !== "" && origin !== "") return null;
			return { type: "request", id, target, origin, body };
		}
		case "response":
			if (!hasExactKeys(parsed, ["type", "id", "body"]) || !isPeerMessagingRequestId(parsed.id)) return null;
			return { type: "response", id: parsed.id, body: parsed.body };
		default:
			return null;
	}
}

export function encodePeerMessagingAllow(allow: boolean): Buffer {
	return Buffer.from(JSON.stringify({ type: "allow", allow }), "utf8");
}

export function encodePeerMessagingReach(keyId: string, reachable: boolean): Buffer {
	return Buffer.from(JSON.stringify({ type: "reach", keyId, reachable }), "utf8");
}

/** Encoded request frame, or null when it exceeds the frame bound. */
export function encodePeerMessagingRequest(
	id: number,
	target: string,
	origin: string,
	body: SessionPeerRequest,
): Buffer | null {
	const bytes = Buffer.from(JSON.stringify({ type: "request", id, target, origin, body }), "utf8");
	return bytes.length <= PEER_MESSAGING_MAX_FRAME_BYTES ? bytes : null;
}

/**
 * Encoded response frame. A listing that does not fit is trimmed to the
 * largest fitting prefix and reported as `partial`, never as complete.
 */
export function encodePeerMessagingResponse(id: number, body: SessionPeerResponse): Buffer {
	const encode = (value: SessionPeerResponse): Buffer =>
		Buffer.from(JSON.stringify({ type: "response", id, body: value }), "utf8");
	const full = encode(body);
	if (full.length <= PEER_MESSAGING_MAX_FRAME_BYTES) return full;
	if (body.type !== "list") return encode({ type: "error", result: "unavailable" });
	const peers = body.listing.peers;
	const trimmed = (count: number): SessionPeerResponse => ({
		type: "list",
		listing: { outcome: "partial", peers: peers.slice(0, count) },
	});
	let low = 0;
	let high = peers.length - 1;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (encode(trimmed(mid)).length <= PEER_MESSAGING_MAX_FRAME_BYTES) low = mid;
		else high = mid - 1;
	}
	return encode(trimmed(low));
}

function isSelector(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		Buffer.byteLength(value, "utf8") <= PEER_MESSAGING_MAX_SELECTOR_BYTES &&
		/^[\x21-\x7e]+$/.test(value)
	);
}

/** Exact request shapes; anything else is null. */
export function validatePeerMessagingRequest(value: unknown): SessionPeerRequest | null {
	if (!isPlainObject(value)) return null;
	switch (value.type) {
		case "list":
			if (hasExactKeys(value, ["type"])) return { type: "list" };
			return hasExactKeys(value, ["type", "background"]) && value.background === true
				? { type: "list", background: true }
				: null;
		case "availability":
			if (!hasExactKeys(value, ["type", "sessionId"]) || !isSessionPeerId(value.sessionId)) return null;
			return { type: "availability", sessionId: value.sessionId };
		case "send":
			if (!hasExactKeys(value, ["type", "envelope"]) || !isSessionPeerEnvelope(value.envelope)) return null;
			return { type: "send", envelope: value.envelope };
		case "resolve":
			if (!hasExactKeys(value, ["type", "hostRunId", "rowId"])) return null;
			if (!isSelector(value.hostRunId) || !isSelector(value.rowId)) return null;
			return { type: "resolve", hostRunId: value.hostRunId, rowId: value.rowId };
		default:
			return null;
	}
}

/** True when the requester accepts background fields in the listing. */
export function peerMessagingWantsBackground(request: SessionPeerRequest): boolean {
	return request.type === "list" && request.background === true;
}

/** Any field or value that an older listing decoder rejects. */
function hasBackgroundFields(peer: SessionPeer): boolean {
	return Object.hasOwn(peer, "activeTasks") || Object.hasOwn(peer, "activeShells") || peer.activity === "background";
}

/**
 * True when a `send` request names exactly the proven endpoints. Other request
 * types carry no endpoint claim.
 */
export function peerMessagingRequestBound(request: SessionPeerRequest, fromHostId: string, toHostId: string): boolean {
	if (request.type !== "send") return true;
	return request.envelope.from.hostId === fromHostId && request.envelope.to.hostId === toHostId;
}

/**
 * Strict response validation against the request type and the proven
 * responding host: a listing may name only the responder's own sessions, and a
 * resolved address must belong to the responder. Background fields are valid
 * only when the request asked for them (`background`); original rows always are.
 */
export function validatePeerMessagingResponse(
	requestType: SessionPeerRequest["type"],
	value: unknown,
	responderHostId: string,
	background = false,
): SessionPeerResponse | null {
	if (!isPlainObject(value)) return null;
	if (value.type === "error") {
		if (!hasExactKeys(value, ["type", "result"])) return null;
		const result = value.result;
		if (result !== "unavailable" && result !== "refused" && result !== "unknown") return null;
		return { type: "error", result };
	}
	if (value.type !== requestType) return null;
	switch (value.type) {
		case "list": {
			if (!hasExactKeys(value, ["type", "listing"]) || !isSessionPeerListing(value.listing)) return null;
			const listing: SessionPeerListing = value.listing;
			if (listing.peers.length > SESSION_PEER_MAX_PEERS) return null;
			const seen = new Set<string>();
			for (const peer of listing.peers) {
				if (peer.hostId !== responderHostId || seen.has(peer.sessionId)) return null;
				if (!background && hasBackgroundFields(peer)) return null;
				seen.add(peer.sessionId);
			}
			return { type: "list", listing };
		}
		case "availability":
			if (!hasExactKeys(value, ["type", "sessionId", "available"]) || !isSessionPeerId(value.sessionId)
				|| typeof value.available !== "boolean") return null;
			return { type: "availability", sessionId: value.sessionId, available: value.available };
		case "send":
			// `claude_inbox_delivered` (#1078) passes through. A host build that
			// predates it rejects the value here and reports `unknown` (fail-safe).
			if (!hasExactKeys(value, ["type", "result"]) || !isSessionPeerResult(value.result)) return null;
			return { type: "send", result: value.result };
		case "resolve": {
			if (hasExactKeys(value, ["type"])) return { type: "resolve" };
			if (!hasExactKeys(value, ["type", "address"]) || !isSessionPeerAddress(value.address)) return null;
			if (value.address.hostId !== responderHostId) return null;
			return { type: "resolve", address: value.address };
		}
		default:
			return null;
	}
}

/**
 * Transport failure answer. Once a `send` may have left this host its outcome
 * is `unknown`; nothing is ever replayed. Read-only requests are `unavailable`.
 */
export function peerMessagingFailure(
	requestType: SessionPeerRequest["type"],
	possiblySent: boolean,
	result: "unavailable" | "refused" = "unavailable",
): SessionPeerResponse {
	if (requestType === "send" && possiblySent) return { type: "error", result: "unknown" };
	return { type: "error", result };
}
