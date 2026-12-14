/**
 * Focused tests for direct and one-hop live peer messaging over negotiated
 * `pi-peer-routes-messaging-v1` route transports (SessionPeers / SessionSend).
 *
 * Every transport is an in-memory linked pair of PeerByteChannel ends that
 * enforces the route frame bound. No socket, listener, coordinator, session,
 * filesystem, or product state is touched; every timer is owned and cleared.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type PeerKey } from "../src/session-host/network/identity";
import { isPeerTransportError, peerError } from "../src/session-host/network/protocol";
import {
	PEER_ROUTE_CONTROL_STREAM_ID,
	PEER_ROUTE_MAX_FRAME_BYTES,
	PeerRoutes,
	type PeerRoutesSettings,
} from "../src/session-host/network/peer-routes";
import {
	PEER_MESSAGING_MAX_FRAME_BYTES,
	PEER_MESSAGING_MAX_PENDING,
	PEER_MESSAGING_MAX_REACH_PER_CONNECTION,
	PEER_MESSAGING_STREAM_ID,
	decodePeerMessagingFrame,
	encodePeerMessagingResponse,
	validatePeerMessagingRequest,
	validatePeerMessagingResponse,
} from "../src/session-host/network/peer-messaging";
import {
	SESSION_PEER_MAX_PEERS,
	sessionPeerHostId,
	type SessionPeer,
	type SessionPeerEnvelope,
	type SessionPeerRequest,
	type SessionPeerResponse,
} from "../src/session-host/session-peer";

// ------------------------------------------------------------------ fixtures

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

interface FakeEnd extends PeerByteChannel {
	readonly sent: Buffer[];
	receive(bytes: Buffer): void;
	isClosed(): boolean;
}

function linkedPair(aSeesKey: PeerKey, bSeesKey: PeerKey, messaging: boolean): { a: FakeEnd; b: FakeEnd } {
	const make = (peerKey: PeerKey) => {
		const handlers = new Set<(bytes: Buffer) => void>();
		let closedFlag = false;
		let resolveClosed: (info: PeerChannelClose) => void = () => undefined;
		const closed = new Promise<PeerChannelClose>((resolve) => {
			resolveClosed = resolve;
		});
		const finalize = (code: number): void => {
			if (closedFlag) return;
			closedFlag = true;
			resolveClosed({ code, reason: "" });
		};
		const end = {
			peerKey,
			lane: "app" as const,
			routes: true,
			...(messaging ? { messaging: true } : {}),
			label: "Peer",
			bufferedAmount: 0,
			closed,
			sent: [] as Buffer[],
			other: null as null | { receive(bytes: Buffer): void; finalizeLater(code: number): void },
			send(bytes: Uint8Array): Promise<void> {
				if (closedFlag) return Promise.reject(peerError("CHANNEL_NOT_OPEN"));
				if (bytes.length > PEER_ROUTE_MAX_FRAME_BYTES) return Promise.reject(peerError("MESSAGE_TOO_LARGE"));
				const copy = Buffer.from(bytes);
				end.sent.push(copy);
				setImmediate(() => end.other?.receive(copy));
				return Promise.resolve();
			},
			receive(bytes: Buffer): void {
				if (closedFlag) return;
				for (const handler of [...handlers]) {
					try {
						handler(bytes);
					} catch {
						void end.close();
						return;
					}
				}
			},
			finalizeLater(code: number): void {
				setImmediate(() => finalize(code));
			},
			close(): Promise<void> {
				if (!closedFlag) {
					finalize(1000);
					end.other?.finalizeLater(1000);
				}
				return closed.then(() => undefined);
			},
			onMessage(handler: (bytes: Buffer) => void): () => void {
				handlers.add(handler);
				return () => handlers.delete(handler);
			},
			isClosed: () => closedFlag,
		};
		return end;
	};
	const a = make(aSeesKey);
	const b = make(bSeesKey);
	a.other = b;
	b.other = a;
	return { a, b };
}

async function settle(rounds = 40): Promise<void> {
	for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const ON: PeerRoutesSettings = { bidirectionalSyncEnabled: true, relayHostsEnabled: false, allowHostRelay: false };

type Handler = (fromHostId: string, request: SessionPeerRequest, signal: AbortSignal) => Promise<SessionPeerResponse>;

interface Received {
	readonly fromHostId: string;
	readonly request: SessionPeerRequest;
	readonly signal: AbortSignal;
}

class Node {
	readonly key = newKey();
	readonly hostId = sessionPeerHostId(this.key.keyId);
	readonly grants = new Set<string>();
	readonly received: Received[] = [];
	handler: Handler | null;
	changes = 0;
	readonly routes: PeerRoutes;

	constructor(
		readonly name: string,
		settings: Partial<PeerRoutesSettings> = {},
		options: { handler?: Handler | null; timeoutMs?: number } = {},
	) {
		this.handler = options.handler === undefined ? (from, request) => answer(this, from, request) : options.handler;
		this.routes = new PeerRoutes({
			ownKey: this.key,
			label: name,
			authorize: (peer) => this.grants.has(peer.keyId),
			requestReverse: () => undefined,
			accept: (channel) => void channel.close(),
			changed: () => {
				this.changes += 1;
			},
			...(options.handler === null
				? {}
				: {
						onMessage: (fromHostId: string, request: SessionPeerRequest, signal: AbortSignal) => {
							this.received.push({ fromHostId, request, signal });
							return (this.handler as Handler)(fromHostId, request, signal);
						},
					}),
			...(options.timeoutMs === undefined ? {} : { messageTimeoutMs: options.timeoutMs }),
		});
		this.routes.configure({ ...ON, ...settings });
	}

	configure(settings: Partial<PeerRoutesSettings>): void {
		this.routes.configure({ ...ON, ...settings });
	}

	grant(...others: Node[]): void {
		for (const other of others) this.grants.add(other.key.keyId);
		this.routes.refresh();
	}

	revoke(other: Node): void {
		this.grants.delete(other.key.keyId);
		this.routes.refresh();
	}

	peer(sessionId = sessionIdFor(this.name)): SessionPeer {
		return {
			hostId: this.hostId,
			sessionId,
			hostName: this.name,
			sessionName: `${this.name} session`,
			harness: "pi",
			model: null,
			workspace: "/work",
			activity: "idle",
			available: true,
		};
	}

	send(to: Node, message = "hello"): Promise<SessionPeerResponse> {
		return this.routes.message(to.hostId, { type: "send", envelope: envelope(this, to, message) }, new AbortController().signal);
	}

	list(to: Node, signal = new AbortController().signal): Promise<SessionPeerResponse> {
		return this.routes.message(to.hostId, { type: "list" }, signal);
	}
}

function sessionIdFor(name: string): string {
	return "s_" + Buffer.from(name.padEnd(32, "x")).toString("base64url").slice(0, 43).padEnd(43, "A");
}

function envelope(from: Node, to: Node, message: string): SessionPeerEnvelope {
	return { from: from.peer(), to: { hostId: to.hostId, sessionId: sessionIdFor(to.name) }, message, messageId: randomUUID() };
}

async function answer(node: Node, _from: string, request: SessionPeerRequest): Promise<SessionPeerResponse> {
	if (request.type === "list") return { type: "list", listing: { outcome: "complete", peers: [node.peer()] } };
	if (request.type === "send") return { type: "send", result: "accepted" };
	return { type: "resolve", address: { hostId: node.hostId, sessionId: sessionIdFor(node.name) } };
}

function connect(dialer: Node, acceptor: Node, messaging = true) {
	const { a, b } = linkedPair(acceptor.key, dialer.key, messaging);
	dialer.routes.attach(a, true);
	acceptor.routes.attach(b, false);
	return { dialerRaw: a, acceptorRaw: b };
}

/** One node attached to a hand-driven raw end (the test plays the remote). */
function rawPeer(node: Node, rawIsDialer: boolean, options: { messaging?: boolean; key?: PeerKey } = {}) {
	const rawKey = options.key ?? newKey();
	const { a: nodeEnd, b: rawEnd } = linkedPair(rawKey, node.key, options.messaging ?? true);
	node.routes.attach(nodeEnd, !rawIsDialer);
	const inbound: Buffer[] = [];
	rawEnd.onMessage((bytes) => inbound.push(bytes));
	const control = (message: object): void => {
		void rawEnd.send(frame(PEER_ROUTE_CONTROL_STREAM_ID, Buffer.from(JSON.stringify(message))));
	};
	const messaging = (message: object): void => {
		void rawEnd.send(frame(PEER_MESSAGING_STREAM_ID, Buffer.from(JSON.stringify(message))));
	};
	const messages = (): Array<Record<string, unknown>> =>
		inbound
			.filter((bytes) => bytes.readUInt32BE(0) === PEER_MESSAGING_STREAM_ID)
			.map((bytes) => JSON.parse(bytes.subarray(4).toString("utf8")) as Record<string, unknown>);
	return { rawKey, rawHostId: sessionPeerHostId(rawKey.keyId), rawEnd, nodeEnd, inbound, control, messaging, messages };
}

function frame(id: number, payload: Uint8Array): Buffer {
	const out = Buffer.alloc(4 + payload.length);
	out.writeUInt32BE(id, 0);
	out.set(payload, 4);
	return out;
}

function messagingFrames(raw: FakeEnd): Buffer[] {
	return raw.sent.filter((bytes) => bytes.readUInt32BE(0) === PEER_MESSAGING_STREAM_ID);
}

const HELLO_ON = { type: "hello", label: "Raw", bidirectional: true, reverse: true, allowRelay: true };

/** Fully opted-in direct pair: both bidirectional and mutually authorized. */
async function directPair(options: { messaging?: boolean } = {}) {
	const a = new Node("Alpha");
	const b = new Node("Bravo");
	a.grant(b);
	b.grant(a);
	const link = connect(a, b, options.messaging ?? true);
	await settle();
	return { a, b, ...link };
}

/** A — H — C; spokes dial the hub unless `hubDials`; relay enabled everywhere it is needed. */
async function relayTriangle(options: { hubHandler?: Handler | null; hubDials?: boolean } = {}) {
	const hub = new Node("Hub", { relayHostsEnabled: true }, { handler: options.hubHandler === undefined ? null : options.hubHandler });
	const a = new Node("Alpha", { allowHostRelay: true });
	const c = new Node("Charlie", { allowHostRelay: true });
	hub.grant(a, c);
	a.grant(hub);
	c.grant(hub);
	const ah = options.hubDials ? connect(hub, a) : connect(a, hub);
	const ch = options.hubDials ? connect(hub, c) : connect(c, hub);
	await settle();
	return { hub, a, c, ah, ch };
}

// --------------------------------------------------------------------- codec

test("codec: strict frames, requests, and responses", () => {
	const decode = (value: unknown) => decodePeerMessagingFrame(Buffer.from(JSON.stringify(value)));
	assert.deepEqual(decode({ type: "allow", allow: true }), { type: "allow", allow: true });
	assert.equal(decode({ type: "allow", allow: true, extra: 1 }), null);
	assert.equal(decode({ type: "allow", allow: "yes" }), null);
	assert.equal(decode({ type: "request", id: 0, target: "", origin: "", body: {} }), null);
	assert.equal(decode({ type: "request", id: 1.5, target: "", origin: "", body: {} }), null);
	assert.equal(decode({ type: "request", id: 1, target: "a", origin: "b", body: {} }), null, "never both hop fields");
	assert.equal(decode({ type: "response", id: 1 }), null);
	assert.equal(decodePeerMessagingFrame(Buffer.from([0xff, 0xfe])), null);
	assert.equal(decodePeerMessagingFrame(Buffer.alloc(0)), null);

	assert.deepEqual(validatePeerMessagingRequest({ type: "list" }), { type: "list" });
	assert.equal(validatePeerMessagingRequest({ type: "list", extra: true }), null);
	assert.equal(validatePeerMessagingRequest({ type: "resolve", hostRunId: "run 1", rowId: "r" }), null);
	assert.equal(validatePeerMessagingRequest({ type: "resolve", hostRunId: "x".repeat(257), rowId: "r" }), null);
	assert.deepEqual(validatePeerMessagingRequest({ type: "resolve", hostRunId: "run-1", rowId: "row:2" }), {
		type: "resolve",
		hostRunId: "run-1",
		rowId: "row:2",
	});

	const owner = new Node("Owner", {}, { handler: null });
	const other = new Node("Other", {}, { handler: null });
	const probe = { type: "availability", sessionId: owner.peer().sessionId };
	assert.deepEqual(validatePeerMessagingRequest(probe), probe);
	assert.equal(validatePeerMessagingRequest({ ...probe, sessionId: "invalid" }), null);
	assert.equal(validatePeerMessagingRequest({ ...probe, message: "private" }), null);
	const reply = { ...probe, available: true };
	assert.deepEqual(validatePeerMessagingResponse("availability", reply, owner.hostId), reply);
	assert.equal(validatePeerMessagingResponse("availability", { ...reply, available: 1 }, owner.hostId), null);
	assert.equal(validatePeerMessagingResponse("availability", { ...reply, extra: 1 }, owner.hostId), null);
	const listing = { type: "list", listing: { outcome: "complete", peers: [owner.peer()] } };
	assert.deepEqual(validatePeerMessagingResponse("list", listing, owner.hostId), listing);
	assert.equal(validatePeerMessagingResponse("list", listing, other.hostId), null, "foreign list origin");
	assert.equal(
		validatePeerMessagingResponse(
			"list",
			{ type: "list", listing: { outcome: "complete", peers: [owner.peer(), owner.peer()] } },
			owner.hostId,
		),
		null,
		"duplicate session",
	);
	assert.equal(validatePeerMessagingResponse("send", listing, owner.hostId), null, "type mismatch");
	assert.equal(
		validatePeerMessagingResponse(
			"resolve",
			{ type: "resolve", address: { hostId: other.hostId, sessionId: sessionIdFor("x") } },
			owner.hostId,
		),
		null,
		"foreign resolved address",
	);
	assert.deepEqual(validatePeerMessagingResponse("resolve", { type: "resolve" }, owner.hostId), { type: "resolve" });
	assert.deepEqual(validatePeerMessagingResponse("send", { type: "error", result: "unknown" }, owner.hostId), {
		type: "error",
		result: "unknown",
	});
	assert.equal(validatePeerMessagingResponse("send", { type: "error", result: "accepted" }, owner.hostId), null);
	// #1078: a completed Claude inbox write crosses the relay as itself; it is
	// never an error result, and the send result set stays closed.
	assert.deepEqual(validatePeerMessagingResponse("send", { type: "send", result: "claude_inbox_delivered" }, owner.hostId), {
		type: "send",
		result: "claude_inbox_delivered",
	});
	assert.equal(validatePeerMessagingResponse("send", { type: "error", result: "claude_inbox_delivered" }, owner.hostId), null);
	assert.equal(validatePeerMessagingResponse("send", { type: "send", result: "delivered" }, owner.hostId), null);
	owner.routes.close();
	other.routes.close();
});

test("codec: an oversized listing is trimmed to a fitting partial prefix", () => {
	const owner = new Node("Owner", {}, { handler: null });
	const peers: SessionPeer[] = [];
	for (let i = 0; i < SESSION_PEER_MAX_PEERS; i += 1) {
		peers.push({ ...owner.peer("s_" + String(i).padStart(43, "0")), workspace: "w".repeat(1000) });
	}
	const bytes = encodePeerMessagingResponse(7, { type: "list", listing: { outcome: "complete", peers } });
	assert.ok(bytes.length <= PEER_MESSAGING_MAX_FRAME_BYTES);
	const decoded = decodePeerMessagingFrame(bytes);
	assert.ok(decoded && decoded.type === "response");
	const body = decoded.body as { type: string; listing: { outcome: string; peers: unknown[] } };
	assert.equal(body.listing.outcome, "partial");
	assert.ok(body.listing.peers.length > 0 && body.listing.peers.length < SESSION_PEER_MAX_PEERS);
	owner.routes.close();
});

// -------------------------------------------------------------------- direct

test("direct: list, send, and resolve both ways, independent of the dialer", async () => {
	const { a, b } = await directPair();
	assert.deepEqual(a.routes.messagingHosts(), [b.hostId]);
	assert.deepEqual(b.routes.messagingHosts(), [a.hostId]);

	assert.deepEqual(await a.list(b), { type: "list", listing: { outcome: "complete", peers: [b.peer()] } });
	assert.deepEqual(await b.list(a), { type: "list", listing: { outcome: "complete", peers: [a.peer()] } });
	assert.deepEqual(await a.send(b, "ping"), { type: "send", result: "accepted" });
	assert.deepEqual(await b.send(a, "pong"), { type: "send", result: "accepted" });
	assert.deepEqual(
		await a.routes.message(b.hostId, { type: "resolve", hostRunId: "run-1", rowId: "row-1" }, new AbortController().signal),
		{ type: "resolve", address: { hostId: b.hostId, sessionId: sessionIdFor(b.name) } },
	);

	const sends = b.received.filter((entry) => entry.request.type === "send");
	assert.equal(sends.length, 1, "delivered exactly once");
	assert.equal(sends[0].fromHostId, a.hostId, "origin bound to the proven key");
	assert.ok(b.received.every((entry) => entry.fromHostId === a.hostId));
	assert.ok(a.received.every((entry) => entry.fromHostId === b.hostId));
	a.routes.close();
	b.routes.close();
});

test("direct: refused without bidirectional or mutual authorization on either end", async () => {
	const { a, b } = await directPair();
	b.revoke(a);
	await settle();
	assert.deepEqual(a.routes.messagingHosts(), [], "the remote's revocation removes the host");
	assert.deepEqual(b.routes.messagingHosts(), []);
	assert.deepEqual(await a.send(b), { type: "error", result: "unavailable" }, "nothing sent");
	assert.equal(b.received.length, 0);

	b.grant(a);
	await settle();
	assert.deepEqual(a.routes.messagingHosts(), [b.hostId]);
	a.configure({ bidirectionalSyncEnabled: false });
	await settle();
	assert.deepEqual(a.routes.messagingHosts(), []);
	assert.deepEqual(b.routes.messagingHosts(), [], "the remote's opt-out removes the host");
	assert.deepEqual(await b.send(a), { type: "error", result: "unavailable" });
	assert.equal(a.received.length, 0);
	a.routes.close();
	b.routes.close();
});

test("direct: an endpoint without a handler answers unavailable; a refusing handler is passed through", async () => {
	const a = new Node("Alpha");
	const b = new Node("Bravo", {}, { handler: null });
	a.grant(b);
	b.grant(a);
	connect(a, b);
	await settle();
	assert.deepEqual(await a.send(b), { type: "error", result: "unavailable" });
	a.handler = async () => ({ type: "send", result: "refused" });
	assert.deepEqual(await b.send(a), { type: "send", result: "refused" });
	a.routes.close();
	b.routes.close();
});

test("direct: in-flight revocation aborts the handler and reports unknown, never replaying", async () => {
	const { a, b } = await directPair();
	b.handler = () => new Promise<SessionPeerResponse>(() => undefined);
	const pending = a.send(b);
	await settle();
	assert.equal(b.received.length, 1);
	b.revoke(a);
	assert.deepEqual(await pending, { type: "error", result: "unknown" });
	await settle();
	assert.equal(b.received[0].signal.aborted, true);
	b.grant(a);
	await settle();
	assert.equal(b.received.length, 1, "no replay after re-authorization");
	a.routes.close();
	b.routes.close();
});

test("direct: link loss and caller abort settle unknown for send, unavailable for list", async () => {
	const { a, b, dialerRaw } = await directPair();
	b.handler = () => new Promise<SessionPeerResponse>(() => undefined);
	const send = a.send(b);
	const list = a.list(b);
	await settle();
	void dialerRaw.close();
	assert.deepEqual(await send, { type: "error", result: "unknown" });
	assert.deepEqual(await list, { type: "error", result: "unavailable" });
	await settle();
	assert.ok(b.received.every((entry) => entry.signal.aborted));
	assert.deepEqual(a.routes.messagingHosts(), []);

	const again = await directPair();
	again.b.handler = () => new Promise<SessionPeerResponse>(() => undefined);
	const controller = new AbortController();
	const aborted = again.a.routes.message(
		again.b.hostId,
		{ type: "send", envelope: envelope(again.a, again.b, "x") },
		controller.signal,
	);
	await settle();
	controller.abort();
	assert.deepEqual(await aborted, { type: "error", result: "unknown" });
	const preAborted = new AbortController();
	preAborted.abort();
	assert.deepEqual(await again.a.list(again.b, preAborted.signal), { type: "error", result: "unavailable" });
	for (const node of [a, b, again.a, again.b]) node.routes.close();
});

test("direct: timeout is bounded and a stale late answer is dropped", async () => {
	const a = new Node("Alpha", {}, { timeoutMs: 30 });
	const b = new Node("Bravo", {}, { timeoutMs: 5000 });
	a.grant(b);
	b.grant(a);
	connect(a, b);
	await settle();
	let release: (response: SessionPeerResponse) => void = () => undefined;
	b.handler = () =>
		new Promise<SessionPeerResponse>((resolve) => {
			release = resolve;
		});
	assert.deepEqual(await a.send(b), { type: "error", result: "unknown" });
	release({ type: "send", result: "accepted" });
	await settle();
	// The late answer neither fails the link nor resolves anything twice.
	b.handler = (from, request) => answer(b, from, request);
	assert.deepEqual(await a.send(b), { type: "send", result: "accepted" });
	a.routes.close();
	b.routes.close();
});

test("direct: pending requests per link are bounded and nothing beyond the bound is sent", async () => {
	const { a, b, dialerRaw } = await directPair();
	b.handler = () => new Promise<SessionPeerResponse>(() => undefined);
	const before = messagingFrames(dialerRaw).length;
	const pending = Array.from({ length: PEER_MESSAGING_MAX_PENDING }, () => a.list(b));
	assert.deepEqual(await a.list(b), { type: "error", result: "unavailable" });
	assert.equal(messagingFrames(dialerRaw).length - before, PEER_MESSAGING_MAX_PENDING);
	a.routes.close();
	for (const result of await Promise.all(pending)) assert.deepEqual(result, { type: "error", result: "unavailable" });
	b.routes.close();
});

// ---------------------------------------------------------------- no spoofing

test("no-spoof: a local caller cannot claim another origin or misaddress a host", async () => {
	const { a, b } = await directPair();
	const signal = new AbortController().signal;
	const forged = { ...envelope(a, b, "x"), from: b.peer() };
	await assert.rejects(a.routes.message(b.hostId, { type: "send", envelope: forged }, signal), isInvalid);
	await assert.rejects(a.routes.message(a.hostId, { type: "send", envelope: envelope(a, b, "x") }, signal), isInvalid);
	await assert.rejects(a.routes.message("h_short", { type: "list" }, signal), isInvalid);
	await assert.rejects(a.routes.message(b.hostId, { type: "list", extra: 1 } as unknown as SessionPeerRequest, signal), isInvalid);
	assert.deepEqual(await a.routes.message(a.hostId, { type: "list" }, signal), { type: "error", result: "unavailable" });
	assert.equal(b.received.length, 0);
	a.routes.close();
	b.routes.close();
});

function isInvalid(error: unknown): boolean {
	return isPeerTransportError(error) && error.code === "INVALID_ARGUMENT";
}

test("no-spoof: inbound origin, duplicate ids, unadvertised relay origins, and foreign answers are refused", async () => {
	const node = new Node("Bravo", { allowHostRelay: true });
	const raw = rawPeer(node, true);
	node.grants.add(raw.rawKey.keyId);
	node.routes.refresh();
	raw.control(HELLO_ON);
	raw.messaging({ type: "allow", allow: true });
	await settle();
	assert.deepEqual(node.routes.messagingHosts(), [raw.rawHostId]);

	const third = new Node("Third", {}, { handler: null });
	const forgedFrom = { from: { ...third.peer() }, to: { hostId: node.hostId, sessionId: sessionIdFor("x") }, message: "x", messageId: randomUUID() };
	raw.messaging({ type: "request", id: 1, target: "", origin: "", body: { type: "send", envelope: forgedFrom } });
	await settle();
	assert.deepEqual(raw.messages().at(-1), { type: "response", id: 1, body: { type: "error", result: "refused" } });
	assert.equal(node.received.length, 0, "a forged origin never reaches the handler");

	const misaddressed = { ...forgedFrom, from: { ...third.peer(), hostId: raw.rawHostId }, to: { hostId: third.hostId, sessionId: sessionIdFor("x") } };
	raw.messaging({ type: "request", id: 2, target: "", origin: "", body: { type: "send", envelope: misaddressed } });
	await settle();
	assert.deepEqual(raw.messages().at(-1), { type: "response", id: 2, body: { type: "error", result: "refused" } });

	// A relay origin this link never advertised is refused (no pairing shortcut).
	const honest = { ...forgedFrom, from: { ...third.peer() } };
	raw.messaging({ type: "request", id: 3, target: "", origin: third.key.keyId, body: { type: "send", envelope: honest } });
	await settle();
	assert.deepEqual(raw.messages().at(-1), { type: "response", id: 3, body: { type: "error", result: "refused" } });
	assert.equal(node.received.length, 0);

	const ok = { ...forgedFrom, from: { ...third.peer(), hostId: raw.rawHostId } };
	raw.messaging({ type: "request", id: 4, target: "", origin: "", body: { type: "send", envelope: ok } });
	await settle();
	assert.deepEqual(raw.messages().at(-1), { type: "response", id: 4, body: { type: "send", result: "accepted" } });
	assert.equal(node.received.length, 1);

	// A replayed id is never processed twice: it ends the link.
	raw.messaging({ type: "request", id: 4, target: "", origin: "", body: { type: "send", envelope: ok } });
	await settle();
	assert.equal(node.received.length, 1);
	assert.equal(raw.rawEnd.isClosed(), true);
	node.routes.close();
	third.routes.close();
});

test("no-spoof: a listing naming another host's sessions is rejected by the requester", async () => {
	const node = new Node("Alpha");
	const raw = rawPeer(node, false);
	node.grants.add(raw.rawKey.keyId);
	node.routes.refresh();
	raw.control(HELLO_ON);
	raw.messaging({ type: "allow", allow: true });
	await settle();
	const pending = node.routes.message(raw.rawHostId, { type: "list" }, new AbortController().signal);
	await settle();
	const request = raw.messages().find((message) => message.type === "request");
	assert.ok(request);
	assert.equal(request.target, "");
	assert.equal(request.origin, "");
	raw.messaging({
		type: "response",
		id: request.id,
		body: { type: "list", listing: { outcome: "complete", peers: [node.peer()] } },
	});
	assert.deepEqual(await pending, { type: "error", result: "unavailable" });
	// An answer to an id never sent is a protocol violation.
	raw.messaging({ type: "response", id: 99, body: { type: "error", result: "refused" } });
	await settle();
	assert.equal(raw.rawEnd.isClosed(), true);
	node.routes.close();
});

// -------------------------------------------------------------------- relay

test("relay: one hub hop carries request and reply both ways with proven origins", async () => {
	const { hub, a, c } = await relayTriangle();
	assert.deepEqual(a.routes.messagingHosts(), [hub.hostId, c.hostId]);
	assert.deepEqual(c.routes.messagingHosts(), [hub.hostId, a.hostId]);

	assert.deepEqual(await a.send(c, "via hub"), { type: "send", result: "accepted" });
	assert.equal(c.received.length, 1);
	assert.equal(c.received[0].fromHostId, a.hostId, "origin is the key the hub proved");
	assert.deepEqual(await c.list(a), { type: "list", listing: { outcome: "complete", peers: [a.peer()] } });
	assert.equal(a.received[0].fromHostId, c.hostId);
	// The hub forwards with its own messaging handler absent and answers itself unavailable.
	assert.deepEqual(await a.send(hub), { type: "error", result: "unavailable" });
	// #1078: a completed Claude inbox write on the far spoke reaches the origin unchanged.
	c.handler = async () => ({ type: "send", result: "claude_inbox_delivered" });
	assert.deepEqual(await a.send(c, "to a Claude peer"), { type: "send", result: "claude_inbox_delivered" });
	for (const node of [hub, a, c]) node.routes.close();
});

test("relay: requires hub relay hosts and allowHostRelay on both spokes", async () => {
	for (const flip of ["hub", "origin", "target"] as const) {
		const { hub, a, c } = await relayTriangle();
		if (flip === "hub") hub.configure({ relayHostsEnabled: false });
		if (flip === "origin") a.configure({ allowHostRelay: false });
		if (flip === "target") c.configure({ allowHostRelay: false });
		await settle();
		assert.ok(!a.routes.messagingHosts().includes(c.hostId), flip);
		assert.deepEqual(await a.send(c), { type: "error", result: "unavailable" }, flip);
		assert.equal(c.received.length, 0, flip);
		for (const node of [hub, a, c]) node.routes.close();
	}
});

test("relay: either spoke's link losing mutual authorization stops forwarding", async () => {
	const { hub, a, c } = await relayTriangle();
	c.revoke(hub);
	await settle();
	assert.ok(!a.routes.messagingHosts().includes(c.hostId));
	assert.deepEqual(await a.send(c), { type: "error", result: "unavailable" });
	assert.equal(c.received.length, 0);
	for (const node of [hub, a, c]) node.routes.close();
});

for (const hubDials of [false, true]) {
	test(`relay: hub-side revocation of a spoke withdraws reach and aborts pending work (hub dials: ${hubDials})`, async () => {
		const { hub, a, c } = await relayTriangle({ hubDials });
		c.handler = () => new Promise<SessionPeerResponse>(() => undefined);
		const pending = a.send(c);
		await settle();
		assert.equal(c.received.length, 1);
		// Only the hub revokes; A still grants the hub, so roster view state may persist.
		hub.revoke(a);
		assert.deepEqual(await pending, { type: "error", result: "unknown" });
		await settle();
		assert.equal(c.received[0].signal.aborted, true, "the forwarded endpoint work is aborted");
		assert.ok(!c.routes.messagingHosts().includes(a.hostId), "the revoked spoke is no longer discoverable");
		assert.ok(!a.routes.messagingHosts().includes(c.hostId));
		assert.deepEqual(await c.list(a), { type: "error", result: "unavailable" });
		assert.equal(a.received.length, 0);
		hub.grant(a);
		await settle();
		assert.ok(c.routes.messagingHosts().includes(a.hostId), "re-authorization restores reach");
		assert.equal(c.received.length, 1, "no replay");
		for (const node of [hub, a, c]) node.routes.close();
	});

	test(`relay: a routes-only spoke is never messaging-reachable but keeps its roster route (hub dials: ${hubDials})`, async () => {
		const { hub, a, c } = await relayTriangle({ hubDials });
		const old = new Node("Old", { allowHostRelay: true });
		hub.grant(old);
		old.grant(hub);
		const link = hubDials ? connect(hub, old, false) : connect(old, hub, false);
		await settle();
		assert.ok(c.routes.routes().some((route) => route.key.keyId === old.key.keyId), "roster advertisement unchanged");
		assert.ok(!c.routes.messagingHosts().includes(old.hostId));
		assert.ok(!a.routes.messagingHosts().includes(old.hostId));
		assert.deepEqual(await c.send(old), { type: "error", result: "unavailable" });
		assert.equal(old.received.length, 0);
		assert.equal(messagingFrames(link.dialerRaw).length + messagingFrames(link.acceptorRaw).length, 0);
		for (const node of [hub, a, c, old]) node.routes.close();
	});
}

for (const aAttachesFirst of ["hub-dialed", "self-dialed"] as const) {
test(`relay: parallel hub links announce reach only on the forwarding link (A attaches ${aAttachesFirst} first)`, async () => {
	const hub = new Node("Hub", { relayHostsEnabled: true }, { handler: null });
	const a = new Node("Alpha", { allowHostRelay: true });
	const c = new Node("Charlie", { allowHostRelay: true });
	hub.grant(a, c);
	a.grant(hub);
	c.grant(hub);
	connect(c, hub);
	// Link 1: A dials the hub. Link 2: the hub dials A. The hub always attaches
	// link 1 first; A attaches either link first, so in one order A's first
	// candidate is not the link the hub selected.
	const one = linkedPair(hub.key, a.key, true);
	const two = linkedPair(a.key, hub.key, true);
	hub.routes.attach(one.b, false);
	hub.routes.attach(two.a, true);
	if (aAttachesFirst === "hub-dialed") {
		a.routes.attach(two.b, false);
		a.routes.attach(one.a, true);
	} else {
		a.routes.attach(one.a, true);
		a.routes.attach(two.b, false);
	}
	await settle();
	assert.ok(a.routes.messagingHosts().includes(c.hostId));
	assert.deepEqual(await a.send(c, "first"), { type: "send", result: "accepted" }, "first attempt succeeds");
	assert.equal(c.received.length, 1);
	assert.deepEqual(await c.send(a, "back"), { type: "send", result: "accepted" });

	// Losing the selected link moves reach to the remaining one; a new send works.
	void one.a.close();
	await settle();
	assert.ok(a.routes.messagingHosts().includes(c.hostId));
	assert.deepEqual(await a.send(c, "second"), { type: "send", result: "accepted" });
	assert.equal(c.received.length, 2);
	for (const node of [hub, a, c]) node.routes.close();
});
}

test("relay: reach stays reciprocal and bounded with more eligible spokes than the cap", async () => {
	const hub = new Node("Hub", { relayHostsEnabled: true }, { handler: null });
	const spokes: Node[] = [];
	for (let i = 0; i < PEER_MESSAGING_MAX_REACH_PER_CONNECTION + 2; i += 1) {
		const spoke = new Node(`Spoke ${i}`, { allowHostRelay: true });
		hub.grant(spoke);
		spoke.grant(hub);
		connect(spoke, hub);
		spokes.push(spoke);
	}
	await settle(80);
	const relayed = (node: Node) => node.routes.messagingHosts().filter((hostId) => hostId !== hub.hostId);
	const byHost = new Map(spokes.map((spoke) => [spoke.hostId, spoke]));
	for (const spoke of spokes) {
		const seen = relayed(spoke);
		assert.ok(seen.length <= PEER_MESSAGING_MAX_REACH_PER_CONNECTION, spoke.name);
		for (const hostId of seen) {
			const other = byHost.get(hostId);
			assert.ok(other, "only real spokes are announced");
			assert.ok(relayed(other).includes(spoke.hostId), `${spoke.name} and ${other.name} must be reciprocal`);
		}
	}
	// Every announced pair is actually forwardable on the first attempt.
	assert.ok(spokes.some((spoke) => relayed(spoke).length === PEER_MESSAGING_MAX_REACH_PER_CONNECTION), "the cap is reached");
	const sender = spokes.find((spoke) => relayed(spoke).length > 0 && relayed(spoke).length < PEER_MESSAGING_MAX_REACH_PER_CONNECTION) ?? spokes[0];
	const target = byHost.get(relayed(sender).at(-1) as string);
	assert.ok(target);
	assert.deepEqual(await sender.send(target), { type: "send", result: "accepted" });
	assert.equal(target.received.length, 1);
	for (const node of [hub, ...spokes]) node.routes.close();
});

test("relay: a roster advertisement alone never admits a forwarded request", async () => {
	const node = new Node("Charlie", { allowHostRelay: true });
	const hub = rawPeer(node, false);
	node.grants.add(hub.rawKey.keyId);
	node.routes.refresh();
	hub.control(HELLO_ON);
	hub.messaging({ type: "allow", allow: true });
	const origin = new Node("Alpha", {}, { handler: null });
	hub.control({ type: "add", keyId: origin.key.keyId, label: "Alpha" });
	await settle();
	assert.ok(node.routes.routes().some((route) => route.key.keyId === origin.key.keyId));
	assert.ok(!node.routes.messagingHosts().includes(origin.hostId));
	const body = { type: "send", envelope: envelope(origin, node, "x") };
	hub.messaging({ type: "request", id: 1, target: "", origin: origin.key.keyId, body });
	await settle();
	assert.deepEqual(hub.messages().at(-1), { type: "response", id: 1, body: { type: "error", result: "refused" } });
	assert.equal(node.received.length, 0);

	hub.messaging({ type: "reach", keyId: origin.key.keyId, reachable: true });
	await settle();
	assert.ok(node.routes.messagingHosts().includes(origin.hostId));
	hub.messaging({ type: "request", id: 2, target: "", origin: origin.key.keyId, body });
	await settle();
	assert.deepEqual(hub.messages().at(-1), { type: "response", id: 2, body: { type: "send", result: "accepted" } });
	assert.equal(node.received[0].fromHostId, origin.hostId);

	hub.messaging({ type: "reach", keyId: "not-a-key", reachable: true });
	await settle();
	assert.equal(hub.rawEnd.isClosed(), true, "a malformed reach ends the link");
	node.routes.close();
	origin.routes.close();
});

test("relay: withdrawal in flight answers unknown and aborts the endpoint, never forwarding twice", async () => {
	const { hub, a, c } = await relayTriangle();
	c.handler = () => new Promise<SessionPeerResponse>(() => undefined);
	const pending = a.send(c);
	await settle();
	assert.equal(c.received.length, 1);
	hub.configure({ relayHostsEnabled: false });
	assert.deepEqual(await pending, { type: "error", result: "unknown" });
	await settle();
	assert.equal(c.received[0].signal.aborted, true);
	hub.configure({ relayHostsEnabled: true });
	await settle();
	assert.equal(c.received.length, 1, "no replay after the advertisement returns");
	for (const node of [hub, a, c]) node.routes.close();
});

test("relay: losing the target link mid-flight reports unknown to the origin", async () => {
	const { hub, a, c, ch } = await relayTriangle();
	c.handler = () => new Promise<SessionPeerResponse>(() => undefined);
	const pending = a.send(c);
	const list = a.list(c);
	await settle();
	void ch.dialerRaw.close();
	assert.deepEqual(await pending, { type: "error", result: "unknown" });
	assert.deepEqual(await list, { type: "error", result: "unavailable" });
	await settle();
	assert.ok(!a.routes.messagingHosts().includes(c.hostId));
	for (const node of [hub, a, c]) node.routes.close();
});

test("relay: a direct link is preferred and its refusal is never bypassed through a hub", async () => {
	const { hub, a, c, ah } = await relayTriangle();
	a.grant(c);
	c.grant(a);
	connect(a, c);
	await settle();
	const hubFramesBefore = messagingFrames(ah.dialerRaw).length;
	assert.deepEqual(await a.send(c), { type: "send", result: "accepted" });
	assert.equal(messagingFrames(ah.dialerRaw).length, hubFramesBefore, "nothing went through the hub");
	c.revoke(a);
	await settle();
	assert.ok(!a.routes.messagingHosts().includes(c.hostId));
	assert.deepEqual(await a.send(c), { type: "error", result: "unavailable" });
	assert.equal(c.received.length, 1);
	for (const node of [hub, a, c]) node.routes.close();
});

test("relay: a hub refuses a forged origin and forwards each request id at most once", async () => {
	const hub = new Node("Hub", { relayHostsEnabled: true }, { handler: null });
	const c = new Node("Charlie", { allowHostRelay: true });
	hub.grant(c);
	c.grant(hub);
	connect(c, hub);
	const spoke = rawPeer(hub, true);
	hub.grants.add(spoke.rawKey.keyId);
	hub.routes.refresh();
	spoke.control(HELLO_ON);
	spoke.messaging({ type: "allow", allow: true });
	await settle();
	assert.ok(c.routes.messagingHosts().includes(spoke.rawHostId));

	const forged = envelope(hub, c, "x");
	spoke.messaging({ type: "request", id: 1, target: c.key.keyId, origin: "", body: { type: "send", envelope: forged } });
	await settle();
	assert.deepEqual(spoke.messages().at(-1), { type: "response", id: 1, body: { type: "error", result: "refused" } });
	assert.equal(c.received.length, 0);

	const honest = { ...forged, from: { ...forged.from, hostId: spoke.rawHostId } };
	spoke.messaging({ type: "request", id: 2, target: c.key.keyId, origin: "", body: { type: "send", envelope: honest } });
	await settle();
	assert.deepEqual(spoke.messages().at(-1), { type: "response", id: 2, body: { type: "send", result: "accepted" } });
	assert.equal(c.received.length, 1);
	assert.equal(c.received[0].fromHostId, spoke.rawHostId);

	spoke.messaging({ type: "request", id: 2, target: c.key.keyId, origin: "", body: { type: "send", envelope: honest } });
	await settle();
	assert.equal(c.received.length, 1, "a replayed id is never forwarded");
	assert.equal(spoke.rawEnd.isClosed(), true);
	hub.routes.close();
	c.routes.close();
});

// --------------------------------------------------------- old peers / Android

test("old peers: a link without the messaging capability carries no messaging frames", async () => {
	const { a, b, dialerRaw, acceptorRaw } = await directPair({ messaging: false });
	assert.deepEqual(a.routes.messagingHosts(), []);
	assert.deepEqual(await a.send(b), { type: "error", result: "unavailable" });
	assert.equal(messagingFrames(dialerRaw).length, 0);
	assert.equal(messagingFrames(acceptorRaw).length, 0);

	// A legacy-routes peer that sends data on the reserved id is treated exactly as
	// before (an unknown stream is dropped), and never reaches a handler.
	const node = new Node("Bravo");
	const raw = rawPeer(node, true, { messaging: false });
	node.grants.add(raw.rawKey.keyId);
	node.routes.refresh();
	raw.control({ type: "hello", label: "Old", bidirectional: true, reverse: true, allowRelay: false });
	raw.messaging({ type: "allow", allow: true });
	raw.messaging({ type: "request", id: 1, target: "", origin: "", body: { type: "list" } });
	await settle();
	assert.equal(raw.rawEnd.isClosed(), false);
	assert.equal(node.received.length, 0);
	assert.equal(raw.messages().length, 0, "nothing on the reserved stream is ever sent to an old peer");
	assert.deepEqual(node.routes.messagingHosts(), []);
	for (const n of [a, b, node]) n.routes.close();
});

test("old peers: messaging frames before hello and opens on the reserved id end a messaging link", async () => {
	const node = new Node("Bravo");
	const early = rawPeer(node, true);
	early.messaging({ type: "allow", allow: true });
	await settle();
	assert.equal(early.rawEnd.isClosed(), true);

	const reserved = rawPeer(node, false);
	reserved.control(HELLO_ON);
	reserved.control({ type: "open", id: PEER_MESSAGING_STREAM_ID, lane: "app", target: "", forwarded: false });
	await settle();
	assert.equal(reserved.rawEnd.isClosed(), true);
	node.routes.close();
});

test("options: onMessage and the message timeout are validated", () => {
	const base = {
		ownKey: newKey(),
		label: "Node",
		authorize: () => false,
		requestReverse: () => undefined,
		accept: () => undefined,
		changed: () => undefined,
	};
	for (const bad of [{ onMessage: "x" }, { messageTimeoutMs: 0 }, { messageTimeoutMs: 9000 }, { messageTimeoutMs: 1.5 }]) {
		assert.throws(() => new PeerRoutes({ ...base, ...(bad as object) }), isInvalid);
	}
	new PeerRoutes({ ...base, messageTimeoutMs: 1 }).close();
});
