/**
 * Focused tests for single-hop peer routing and virtual channels (issue #788).
 *
 * Every transport here is an in-memory linked pair of PeerByteChannel ends
 * that enforces the route-transport frame bound (65536 + 4). No socket,
 * listener, coordinator, filesystem, or product state is touched.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type PeerKey } from "../src/session-host/network/identity";
import { MAX_PEER_DESTINATIONS } from "../src/session-host/peer-destination-id";
import { DEFAULT_PEER_TRANSPORT_BOUNDS, isPeerTransportError, peerError } from "../src/session-host/network/protocol";
import {
	PEER_ROUTE_CONTROL_STREAM_ID,
	PEER_ROUTE_MAX_ADS_PER_CONNECTION,
	PEER_ROUTE_MAX_FRAME_BYTES,
	PEER_ROUTE_MAX_PAYLOAD_BYTES,
	PEER_ROUTE_MAX_PENDING_FRAMES,
	PEER_ROUTE_MAX_STREAMS_PER_CONNECTION,
	PeerRoutes,
	type PeerRoute,
	type PeerRoutesSettings,
} from "../src/session-host/network/peer-routes";

// ------------------------------------------------------------------ fixtures

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

interface FakeEnd extends PeerByteChannel {
	/** Frames this end sent, in order. */
	readonly sent: Buffer[];
	/** Deliver bytes to this end's handlers as if they came from the remote. */
	receive(bytes: Buffer): void;
	isClosed(): boolean;
}

function linkedPair(
	aSeesKey: PeerKey,
	aSeesLabel: string,
	bSeesKey: PeerKey,
	bSeesLabel: string,
): { a: FakeEnd; b: FakeEnd } {
	const make = (peerKey: PeerKey, label: string) => {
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
			label,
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
	const a = make(aSeesKey, aSeesLabel);
	const b = make(bSeesKey, bSeesLabel);
	a.other = b;
	b.other = a;
	return { a, b };
}

async function settle(rounds = 40): Promise<void> {
	for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const OFF: PeerRoutesSettings = { bidirectionalSyncEnabled: false, relayHostsEnabled: false, allowHostRelay: false };

class Node {
	readonly key = newKey();
	readonly grants = new Set<string>();
	readonly accepted: Array<{ channel: PeerByteChannel; dialer: boolean }> = [];
	readonly requests: Array<{ peer: PeerKey; label: string; signal: AbortSignal }> = [];
	changes = 0;
	readonly routes: PeerRoutes;

	constructor(
		readonly name: string,
		settings: Partial<PeerRoutesSettings> = {},
	) {
		this.routes = new PeerRoutes({
			ownKey: this.key,
			label: name,
			authorize: (peer) => this.grants.has(peer.keyId),
			requestReverse: (peer, label, signal) => this.requests.push({ peer, label, signal }),
			accept: (channel, dialer) => this.accepted.push({ channel, dialer }),
			changed: () => {
				this.changes += 1;
			},
		});
		this.routes.configure({ ...OFF, ...settings });
	}

	grant(other: Node): void {
		this.grants.add(other.key.keyId);
		this.routes.refresh();
	}

	revoke(other: Node): void {
		this.grants.delete(other.key.keyId);
		this.routes.refresh();
	}

	route(key: PeerKey, via: PeerKey | null): PeerRoute | undefined {
		return this.routes
			.routes()
			.find((route) => route.key.keyId === key.keyId && (route.via?.keyId ?? null) === (via?.keyId ?? null));
	}
}

function connect(dialer: Node, acceptor: Node) {
	const { a, b } = linkedPair(acceptor.key, acceptor.name, dialer.key, dialer.name);
	const dialerStream0 = dialer.routes.attach(a, true);
	const acceptorStream0 = acceptor.routes.attach(b, false);
	return { dialerRaw: a, acceptorRaw: b, dialerStream0, acceptorStream0 };
}

/** One node attached to a hand-driven raw end (the test plays the remote). */
function rawPeer(node: Node, rawIsDialer: boolean, label = "Raw") {
	const rawKey = newKey();
	const { a: nodeEnd, b: rawEnd } = linkedPair(rawKey, label, node.key, node.name);
	node.routes.attach(nodeEnd, !rawIsDialer);
	const inbound: Buffer[] = [];
	rawEnd.onMessage((bytes) => inbound.push(bytes));
	const control = (message: object): void => {
		void rawEnd.send(frame(PEER_ROUTE_CONTROL_STREAM_ID, Buffer.from(JSON.stringify(message))));
	};
	const controls = (): Array<Record<string, unknown>> =>
		inbound
			.filter((bytes) => bytes.readUInt32BE(0) === PEER_ROUTE_CONTROL_STREAM_ID)
			.map((bytes) => JSON.parse(bytes.subarray(4).toString("utf8")) as Record<string, unknown>);
	return { rawKey, rawEnd, nodeEnd, inbound, control, controls };
}

function frame(id: number, payload: Uint8Array): Buffer {
	const out = Buffer.alloc(4 + payload.length);
	out.writeUInt32BE(id, 0);
	out.set(payload, 4);
	return out;
}

function collect(channel: PeerByteChannel): Buffer[] {
	const seen: Buffer[] = [];
	channel.onMessage((bytes) => seen.push(Buffer.from(bytes)));
	return seen;
}

function controlsOn(raw: FakeEnd): Array<Record<string, unknown>> {
	return raw.sent
		.filter((bytes) => bytes.readUInt32BE(0) === PEER_ROUTE_CONTROL_STREAM_ID)
		.map((bytes) => JSON.parse(bytes.subarray(4).toString("utf8")) as Record<string, unknown>);
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
	let done = false;
	void promise.then(() => {
		done = true;
	});
	await settle(2);
	return done;
}

// -------------------------------------------------------------------- tests

test("stream 0 carries the unmodified roster payload and stays isolated from control and virtual frames", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true });
	a.grant(b);
	const link = connect(a, b);
	const rosterAtA = collect(link.dialerStream0);
	await settle();

	// Hello goes first on both ends, as exact objects.
	const firstFromA = controlsOn(link.dialerRaw)[0];
	assert.deepEqual(firstFromA, { type: "hello", label: "A", bidirectional: true, reverse: true, allowRelay: false });
	assert.deepEqual(controlsOn(link.acceptorRaw)[0], {
		type: "hello",
		label: "B",
		bidirectional: true,
		reverse: false,
		allowRelay: false,
	});
	assert.equal(link.dialerRaw.sent[0].readUInt32BE(0), PEER_ROUTE_CONTROL_STREAM_ID);

	// A roster payload that looks like a control prefix + JSON is delivered verbatim.
	const tricky = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from('{"type":"close","id":1}')]);
	await link.acceptorStream0.send(tricky);
	const max = Buffer.alloc(PEER_ROUTE_MAX_PAYLOAD_BYTES, 7);
	await link.acceptorStream0.send(max);
	await assert.rejects(link.acceptorStream0.send(Buffer.alloc(PEER_ROUTE_MAX_PAYLOAD_BYTES + 1)), (error: unknown) =>
		isPeerTransportError(error) && error.code === "MESSAGE_TOO_LARGE",
	);

	// A virtual channel on the same transport never reaches stream 0.
	const reverse = b.route(a.key, null);
	assert.ok(reverse);
	const virtual = reverse.open("app");
	await virtual.send(Buffer.from("virtual"));
	await settle();

	assert.equal(rosterAtA.length, 2);
	assert.deepEqual(rosterAtA[0], tricky);
	assert.deepEqual(rosterAtA[1], max);
	const wireRoster = link.acceptorRaw.sent.filter((bytes) => bytes.readUInt32BE(0) === 0);
	assert.equal(wireRoster.length, 2);
	assert.deepEqual(wireRoster[0].subarray(4), tricky);
	assert.equal(wireRoster[1].length, PEER_ROUTE_MAX_FRAME_BYTES);
	assert.equal(a.accepted.length, 1);
	assert.equal(a.accepted[0].dialer, true, "accept reports that the local end dialed the carrying transport");
	assert.deepEqual(collect(a.accepted[0].channel), []);
	assert.equal(link.dialerStream0.peerKey.keyId, b.key.keyId);
	assert.equal(link.dialerStream0.lane, "app");
	a.routes.close();
	b.routes.close();
	await settle();
	assert.ok(link.dialerRaw.isClosed() && link.acceptorRaw.isClosed());
});

test("oversized, truncated, and malformed route frames close the transport", async (t) => {
	for (const [name, bytes] of [
		["oversized", Buffer.alloc(PEER_ROUTE_MAX_FRAME_BYTES + 1)],
		["truncated", Buffer.from([0, 0, 0])],
		["non-json control", frame(PEER_ROUTE_CONTROL_STREAM_ID, Buffer.from("{nope"))],
		["control before hello", frame(PEER_ROUTE_CONTROL_STREAM_ID, Buffer.from('{"type":"remove","keyId":"AAAA"}'))],
	] as const) {
		await t.test(name, async () => {
			const node = new Node("N");
			const peer = rawPeer(node, true);
			await settle();
			peer.nodeEnd.receive(bytes);
			await settle();
			assert.ok(peer.nodeEnd.isClosed());
			node.routes.close();
		});
	}
	await t.test("hello with an extra key", async () => {
		const node = new Node("N");
		const peer = rawPeer(node, true);
		peer.control({ type: "hello", label: "X", bidirectional: false, reverse: false, allowRelay: false, host: "10.0.0.1" });
		await settle();
		assert.ok(peer.nodeEnd.isClosed());
		node.routes.close();
	});
});

test("direct reverse view requires the dialer's grant and both bidirectional flags", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true });
	const link = connect(a, b);
	await settle();

	// No inbound grant at the dialer: exactly one request, no route at the acceptor.
	assert.equal(a.requests.length, 1);
	assert.equal(a.requests[0].peer.keyId, b.key.keyId);
	assert.equal(a.requests[0].label, "B");
	assert.equal(b.requests.length, 0, "the acceptor never requests reverse view");
	assert.equal(b.routes.routes().length, 0);
	a.routes.refresh();
	await settle();
	assert.equal(a.requests.length, 1, "once per situation");

	a.grant(b);
	await settle();
	assert.ok(a.requests[0].signal.aborted, "request aborted when invalidated by the grant");
	const route = b.route(a.key, null);
	assert.ok(route);
	assert.equal(route.label, "A");
	assert.equal(a.routes.routes().length, 0, "the dialer views the acceptor over the existing socket");
	b.routes.refresh();
	assert.equal(b.route(a.key, null), route, "stable identity");

	const atB = route.open("content");
	const fromA = collect(atB);
	await atB.send(Buffer.from("immediately after open"));
	await settle();
	assert.equal(a.accepted.length, 1);
	const atA = a.accepted[0].channel;
	assert.equal(a.accepted[0].dialer, true);
	assert.equal(atA.peerKey.keyId, b.key.keyId);
	assert.equal(atA.lane, "content");
	assert.equal(atB.peerKey.keyId, a.key.keyId);
	const fromB = collect(atA);
	await settle();
	assert.deepEqual(fromB.map(String), ["immediately after open"]);
	await atA.send(Buffer.from("reply"));
	await settle();
	assert.deepEqual(fromA.map(String), ["reply"]);
	// Wire ids: the acceptor allocates even ids starting at 2.
	assert.deepEqual(controlsOn(link.acceptorRaw).find((c) => c.type === "open"), {
		type: "open",
		id: 2,
		lane: "content",
		target: "",
		forwarded: false,
	});

	// Revocation closes existing channels on both ends and re-arms the request.
	a.revoke(b);
	await settle();
	assert.equal((await atA.closed).code, 1008);
	assert.ok(await isSettled(atB.closed));
	assert.equal(b.routes.routes().length, 0);
	assert.equal(a.requests.length, 2, "a new situation requests again");
	assert.ok(!a.requests[1].signal.aborted);

	// The acceptor's own bidirectional flag is required too.
	a.grant(b);
	await settle();
	assert.ok(b.route(a.key, null));
	b.routes.configure({ ...OFF });
	await settle();
	assert.equal(b.routes.routes().length, 0);
	assert.ok(!link.acceptorRaw.isClosed(), "roster transport survives scoped revocation");

	link.dialerRaw.close();
	await settle();
	a.routes.close();
	b.routes.close();
});

test("refusals: a dialer cannot open a direct virtual view and unauthorized reverse opens are closed", async () => {
	const node = new Node("B", { bidirectionalSyncEnabled: true });
	// Raw end dials the node: ordinary content must use the existing socket.
	const dialing = rawPeer(node, true);
	dialing.control({ type: "hello", label: "X", bidirectional: true, reverse: true, allowRelay: false });
	dialing.control({ type: "open", id: 1, lane: "app", target: "", forwarded: false });
	await settle();
	assert.deepEqual(dialing.controls().filter((c) => c.type === "close"), [{ type: "close", id: 1 }]);
	assert.equal(node.accepted.length, 0);

	// Node dials raw: a reverse open from the acceptor without a local grant is refused.
	const accepting = rawPeer(node, false);
	accepting.control({ type: "hello", label: "Y", bidirectional: true, reverse: false, allowRelay: false });
	accepting.control({ type: "open", id: 2, lane: "content", target: "", forwarded: false });
	await settle();
	assert.deepEqual(accepting.controls().filter((c) => c.type === "close"), [{ type: "close", id: 2 }]);
	assert.equal(node.accepted.length, 0);
	node.routes.close();
});

test("A->B<-C relay serves C to A over B with C seeing only B", async () => {
	const a = new Node("A"); // Android-like: all flags false, only dials and consumes ads.
	const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	const c = new Node("C", { bidirectionalSyncEnabled: true, allowHostRelay: true });
	b.grants.add(a.key.keyId);
	c.grants.add(b.key.keyId);
	const ab = connect(a, b);
	const cb = connect(c, b);
	await settle();

	const route = a.route(c.key, b.key);
	assert.ok(route, "A learned C via B");
	assert.equal(route.label, "C");
	assert.equal(a.routes.routes().length, 1);
	assert.ok(b.route(c.key, null), "B has the direct reverse view of C");
	const ad = controlsOn(ab.acceptorRaw).find((message) => message.type === "add");
	assert.deepEqual(ad, { type: "add", keyId: c.key.keyId, label: "C" }, "only key and label, no address");

	const atA = route.open("content");
	assert.equal(atA.peerKey.keyId, c.key.keyId);
	const fromC = collect(atA);
	await atA.send(Buffer.from("hello C"));
	await settle();
	assert.equal(b.accepted.length, 0, "the relay never terminates a relayed channel locally");
	assert.equal(c.accepted.length, 1);
	const atC = c.accepted[0].channel;
	assert.equal(c.accepted[0].dialer, true);
	assert.equal(atC.peerKey.keyId, b.key.keyId, "immediate peer key");
	assert.equal(atC.lane, "content");
	const fromA = collect(atC);
	await settle();
	assert.deepEqual(fromA.map(String), ["hello C"]);
	await atC.send(Buffer.alloc(PEER_ROUTE_MAX_PAYLOAD_BYTES, 1));
	await settle();
	assert.equal(fromC.length, 1);
	assert.equal(fromC[0].length, PEER_ROUTE_MAX_PAYLOAD_BYTES);
	assert.deepEqual(controlsOn(ab.dialerRaw).find((m) => m.type === "open"), {
		type: "open",
		id: 1,
		lane: "content",
		target: c.key.keyId,
		forwarded: false,
	});
	assert.deepEqual(controlsOn(cb.acceptorRaw).find((m) => m.type === "open"), {
		type: "open",
		id: 2,
		lane: "content",
		target: "",
		forwarded: true,
	});

	// Closing one end propagates through the relay.
	await atA.close();
	await settle();
	assert.ok(await isSettled(atC.closed));
	for (const node of [a, b, c]) node.routes.close();
});

test("reverse relay: C views dialer A through B when A grants B and allows relay", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true, allowHostRelay: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	const c = new Node("C");
	a.grants.add(b.key.keyId);
	b.grants.add(c.key.keyId);
	connect(a, b);
	connect(c, b);
	await settle();
	const route = c.route(a.key, b.key);
	assert.ok(route);
	const atC = route.open("app");
	await atC.send(Buffer.from("x"));
	await settle();
	assert.equal(a.accepted.length, 1);
	assert.equal(a.accepted[0].channel.peerKey.keyId, b.key.keyId);
	assert.equal(a.accepted[0].dialer, true);
	assert.deepEqual(collect(a.accepted[0].channel).length, 0);
	for (const node of [a, b, c]) node.routes.close();
});

test("scoped revocation: relay permission, viewer grant, and relay setting each withdraw only the relay", async () => {
	const a = new Node("A");
	const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	const c = new Node("C", { bidirectionalSyncEnabled: true, allowHostRelay: true });
	b.grants.add(a.key.keyId);
	c.grants.add(b.key.keyId);
	const ab = connect(a, b);
	connect(c, b);
	await settle();

	const openPair = async () => {
		const route = a.route(c.key, b.key);
		assert.ok(route);
		const atA = route.open("app");
		await settle();
		const atC = c.accepted[c.accepted.length - 1].channel;
		return { route, atA, atC };
	};

	// 1. Origin withdraws relay permission.
	let pair = await openPair();
	const changesBefore = a.changes;
	c.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: false, allowHostRelay: false });
	await settle();
	assert.equal(a.routes.routes().length, 0);
	assert.ok(a.changes > changesBefore, "changed() fired");
	assert.ok(await isSettled(pair.atA.closed));
	assert.ok(await isSettled(pair.atC.closed));
	assert.ok(b.route(c.key, null), "B keeps its direct reverse view of C");
	assert.throws(() => pair.route.open("app"), (error: unknown) => isPeerTransportError(error));

	// 2. Relay revokes the viewer.
	c.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: false, allowHostRelay: true });
	await settle();
	pair = await openPair();
	b.revoke(a);
	await settle();
	assert.equal(a.routes.routes().length, 0);
	assert.ok(await isSettled(pair.atA.closed));
	assert.ok(await isSettled(pair.atC.closed));
	assert.ok(b.route(c.key, null));

	// 3. Relay turns relaying off.
	b.grant(a);
	await settle();
	pair = await openPair();
	b.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: false, allowHostRelay: false });
	await settle();
	assert.equal(a.routes.routes().length, 0);
	assert.ok(await isSettled(pair.atC.closed));

	// 4. Origin revokes the relay's grant: the reverse view and relay both go.
	b.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: true, allowHostRelay: false });
	await settle();
	pair = await openPair();
	c.revoke(b);
	await settle();
	assert.equal(a.routes.routes().length, 0);
	assert.equal(b.route(c.key, null), undefined);
	assert.ok(await isSettled(pair.atC.closed));
	assert.ok(!ab.dialerRaw.isClosed(), "the viewer's roster transport survives");
	for (const node of [a, b, c]) node.routes.close();
});

test("relay refuses unadvertised targets and unauthorized viewers", async () => {
	const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	const c = new Node("C", { bidirectionalSyncEnabled: true, allowHostRelay: false });
	c.grants.add(b.key.keyId);
	connect(c, b);
	const viewer = rawPeer(b, true, "V");
	viewer.control({ type: "hello", label: "V", bidirectional: false, reverse: false, allowRelay: false });
	await settle();
	// Not authorized at B: no ads, and an open is refused.
	assert.equal(viewer.controls().filter((m) => m.type === "add").length, 0);
	viewer.control({ type: "open", id: 1, lane: "app", target: c.key.keyId, forwarded: false });
	await settle();
	assert.deepEqual(viewer.controls().filter((m) => m.type === "close"), [{ type: "close", id: 1 }]);
	// Authorized, but C does not allow relay: still no ad, still refused.
	b.grants.add(viewer.rawKey.keyId);
	b.routes.refresh();
	viewer.control({ type: "open", id: 3, lane: "app", target: c.key.keyId, forwarded: false });
	await settle();
	assert.equal(viewer.controls().filter((m) => m.type === "add").length, 0);
	assert.equal(viewer.controls().filter((m) => m.type === "close").length, 2);
	assert.equal(c.accepted.length, 0);

	// C is now relayable, but B has not advertised it to this viewer.
	b.grants.delete(viewer.rawKey.keyId);
	b.routes.refresh();
	c.routes.configure({ ...OFF, bidirectionalSyncEnabled: true, allowHostRelay: true });
	await settle();
	b.grants.add(viewer.rawKey.keyId); // grant visible to authorize, not yet published by refresh()
	viewer.control({ type: "open", id: 5, lane: "app", target: c.key.keyId, forwarded: false });
	await settle();
	assert.deepEqual(viewer.controls().filter((m) => m.type === "close").map((m) => m.id), [1, 3, 5]);
	assert.equal(c.accepted.length, 0);
	b.routes.refresh();
	await settle();
	assert.deepEqual(viewer.controls().filter((m) => m.type === "add").map((m) => m.keyId), [c.key.keyId]);
	viewer.control({ type: "open", id: 7, lane: "app", target: c.key.keyId, forwarded: false });
	await settle();
	assert.equal(c.accepted.length, 1);
	b.routes.close();
	c.routes.close();
});

test("disconnects remove routes and propagate channel closure in both directions", async () => {
	const a = new Node("A");
	const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	const c = new Node("C", { bidirectionalSyncEnabled: true, allowHostRelay: true });
	b.grants.add(a.key.keyId);
	c.grants.add(b.key.keyId);
	const ab = connect(a, b);
	const cb = connect(c, b);
	await settle();

	let route = a.route(c.key, b.key);
	assert.ok(route);
	const first = route.open("app");
	await settle();
	const firstAtC = c.accepted[0].channel;
	await cb.dialerRaw.close();
	await settle();
	assert.equal((await first.closed).code, 1000);
	assert.equal((await firstAtC.closed).code, 1006);
	assert.equal(a.routes.routes().length, 0);
	assert.equal(b.routes.routes().length, 0);

	connect(c, b);
	await settle();
	route = a.route(c.key, b.key);
	assert.ok(route);
	route.open("app");
	await settle();
	const secondAtC = c.accepted[1].channel;
	await ab.dialerRaw.close();
	await settle();
	assert.ok(await isSettled(secondAtC.closed));
	assert.equal(c.accepted.length, 2);
	for (const node of [a, b, c]) node.routes.close();
});

test("no chaining: a fourth hop is never advertised or served", async () => {
	// A -> B <- C <- D: C relays D to B, but B must not relay D to A.
	const a = new Node("A");
	const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	const c = new Node("C", { bidirectionalSyncEnabled: true, relayHostsEnabled: true, allowHostRelay: true });
	const d = new Node("D", { bidirectionalSyncEnabled: true, allowHostRelay: true });
	b.grants.add(a.key.keyId);
	c.grants.add(b.key.keyId);
	d.grants.add(c.key.keyId);
	connect(a, b);
	connect(c, b);
	connect(d, c);
	await settle();

	assert.ok(b.route(d.key, c.key), "B learned D via C (single relay hop)");
	assert.ok(a.route(c.key, b.key));
	assert.equal(a.route(d.key, b.key), undefined, "B never re-advertises a learned route");
	assert.equal(a.routes.routes().length, 1);

	// B may use its single-hop route to D; D sees C as the immediate peer.
	b.route(d.key, c.key)?.open("app");
	await settle();
	assert.equal(d.accepted.length, 1);
	assert.equal(d.accepted[0].channel.peerKey.keyId, c.key.keyId);

	// A raw viewer of B asking for D is refused.
	b.grants.clear();
	const viewer = rawPeer(b, true, "V");
	b.grants.add(viewer.rawKey.keyId);
	viewer.control({ type: "hello", label: "V", bidirectional: false, reverse: false, allowRelay: false });
	await settle();
	assert.deepEqual(
		viewer.controls().filter((m) => m.type === "add").map((m) => m.keyId),
		[c.key.keyId],
	);
	viewer.control({ type: "open", id: 1, lane: "app", target: d.key.keyId, forwarded: false });
	// A forwarded open naming a target is a chain request and is refused too.
	viewer.control({ type: "open", id: 3, lane: "app", target: c.key.keyId, forwarded: true });
	await settle();
	assert.deepEqual(viewer.controls().filter((m) => m.type === "close").map((m) => m.id), [1, 3]);
	assert.equal(d.accepted.length, 1);
	assert.equal(c.accepted.length, 0);
	for (const node of [a, b, c, d]) node.routes.close();
});

test("direct outgoing and incoming budgets coexist and relay advertisements stay bounded", async (t) => {
	const hub = new Node("Hub");
	t.after(() => hub.routes.close());
	const outgoing = Array.from({ length: MAX_PEER_DESTINATIONS }, () => rawPeer(hub, false));
	const incoming = Array.from({ length: DEFAULT_PEER_TRANSPORT_BOUNDS.maxConnections }, () => rawPeer(hub, true));
	const viewer = incoming[0];
	for (const peer of incoming) hub.grants.add(peer.rawKey.keyId);
	for (const peer of [...outgoing, ...incoming]) {
		peer.control({ type: "hello", label: "Origin", bidirectional: true, reverse: incoming.includes(peer), allowRelay: true });
	}
	await settle();
	for (const peer of [...outgoing, ...incoming]) {
		assert.equal(peer.nodeEnd.isClosed(), false);
		assert.deepEqual(peer.controls().map((c) => c.type), ["hello"], "routing stays off by default");
	}
	assert.throws(() => rawPeer(hub, true), (error: unknown) => isPeerTransportError(error));

	hub.routes.configure({ ...OFF, bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	await settle();
	const ads = () => viewer.controls().filter((c) => c.type === "add" || c.type === "remove");
	assert.equal(ads().length, PEER_ROUTE_MAX_ADS_PER_CONNECTION);
	assert.deepEqual(ads().map((ad) => ad.keyId), outgoing.map((peer) => peer.rawKey.keyId));

	// A full set of advertised rosters leaves room for the old and new terminal.
	let id = 1;
	const open = (target: string, lane: "app" | "content"): number => {
		const next = id;
		id += 2;
		viewer.control({ type: "open", id: next, lane, target, forwarded: false });
		return next;
	};
	for (const peer of outgoing) open(peer.rawKey.keyId, "app");
	await settle();
	for (const peer of outgoing) {
		assert.deepEqual(peer.controls().filter((m) => m.type === "open").map((m) => m.lane), ["app"]);
	}
	const target = outgoing[0].rawKey.keyId;
	const extraApp = open(target, "app");
	const terminal = open(target, "content");
	open(target, "content");
	const excess = open(target, "content");
	await settle();
	assert.deepEqual(viewer.controls().filter((m) => m.type === "close").map((m) => m.id), [extraApp, excess]);
	const forwarded = outgoing[0].controls().filter((m) => m.type === "open");
	assert.deepEqual(forwarded.map((m) => m.lane), ["app", "content", "content"]);
	await viewer.rawEnd.send(frame(terminal, Buffer.from("terminal")));
	await settle();
	assert.deepEqual(outgoing[0].inbound.at(-1), frame(Number(forwarded[1].id), Buffer.from("terminal")));

	// Removing a visible origin makes room for the next eligible one, in wire order.
	await outgoing[0].rawEnd.close();
	await settle();
	assert.deepEqual(ads().slice(PEER_ROUTE_MAX_ADS_PER_CONNECTION), [
		{ type: "remove", keyId: outgoing[0].rawKey.keyId },
		{ type: "add", keyId: incoming[1].rawKey.keyId, label: "Origin" },
	]);
});

test("local and forwarded opens share the origin link's bounded terminal reserve", async (t) => {
	const hub = new Node("Hub", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
	t.after(() => hub.routes.close());
	const origin = rawPeer(hub, true);
	const viewer = rawPeer(hub, true);
	hub.grants.add(viewer.rawKey.keyId);
	origin.control({ type: "hello", label: "C", bidirectional: true, reverse: true, allowRelay: true });
	viewer.control({ type: "hello", label: "A", bidirectional: false, reverse: false, allowRelay: false });
	await settle();
	const route = hub.route(origin.rawKey, null)!;
	const first = route.open("content");
	for (let i = 0; i < PEER_ROUTE_MAX_STREAMS_PER_CONNECTION; i++) route.open("app");
	assert.throws(() => route.open("app"), (e: unknown) => isPeerTransportError(e));
	const request = (id: number, lane: string) =>
		viewer.control({ type: "open", id, lane, target: origin.rawKey.keyId, forwarded: false });
	request(1, "app");
	request(3, "content");
	request(5, "content");
	await settle();
	assert.deepEqual(viewer.controls().filter((m) => m.type === "close").map((m) => m.id), [1, 5]);
	assert.deepEqual(origin.controls().filter((m) => m.forwarded).map((m) => m.lane), ["content"]);
	assert.throws(() => route.open("content"), (e: unknown) => isPeerTransportError(e));
	await first.close();
	route.open("content");
	assert.equal(origin.nodeEnd.isClosed(), false);
});

test("Android can skip a withdrawn first open and use stream 3 on the same hub connection", async (t) => {
	const hub = new Node("B", { relayHostsEnabled: true });
	const origin = new Node("C", { allowHostRelay: true });
	t.after(() => { hub.routes.close(); origin.routes.close(); });
	const phone = rawPeer(hub, true, "Android");
	hub.grants.add(phone.rawKey.keyId);
	origin.grant(hub);
	phone.control({ type: "hello", label: "Android", bidirectional: false, reverse: false, allowRelay: false });
	connect(hub, origin);
	await settle();
	origin.routes.configure(OFF);
	await settle();
	origin.routes.configure({ ...OFF, allowHostRelay: true });
	await settle();
	assert.deepEqual(phone.controls().map((c) => c.type), ["hello", "add", "remove", "add"]);
	// Android's write guard discarded the first queued open without sending it.
	phone.control({ type: "open", id: 3, lane: "app", target: origin.key.keyId, forwarded: false });
	await settle();
	assert.equal(phone.nodeEnd.isClosed(), false);
	assert.equal(origin.accepted.length, 1);
	await origin.accepted[0].channel.send(Buffer.from("fresh roster"));
	await settle();
	assert.deepEqual(phone.inbound.at(-1), frame(3, Buffer.from("fresh roster")));
});

test("a surviving connection to the same relay replaces the route and cannot replay payloads", async (t) => {
	const a = new Node("A");
	const b = new Node("B", { relayHostsEnabled: true });
	const c = new Node("C", { allowHostRelay: true });
	t.after(() => { for (const node of [a, b, c]) node.routes.close(); });
	b.grant(a);
	c.grant(b);
	connect(b, c);
	const first = connect(a, b);
	connect(a, b);
	await settle();
	const old = a.route(c.key, b.key)!;
	const stream = old.open("app");
	await settle();
	const received = collect(c.accepted[0].channel);
	await stream.send(Buffer.from("once"));
	await settle();
	await first.dialerStream0.close();
	await settle();
	assert.ok(await isSettled(stream.closed));
	assert.deepEqual(received, [Buffer.from("once")]);
	const replacement = a.route(c.key, b.key);
	assert.ok(replacement && replacement !== old);
	assert.throws(() => old.open("app"), (error: unknown) => isPeerTransportError(error));
	const fresh = replacement.open("app");
	await settle();
	assert.equal(c.accepted.length, 2);
	const next = collect(c.accepted[1].channel);
	await fresh.send(Buffer.from("new"));
	await settle();
	assert.deepEqual(next, [Buffer.from("new")]);
});

test("stream ids, advertisements, and concurrent channels are bounded and validated", async (t) => {
	await t.test("wrong parity closes the transport", async () => {
		const node = new Node("N", { bidirectionalSyncEnabled: true });
		const peer = rawPeer(node, true);
		peer.control({ type: "hello", label: "X", bidirectional: true, reverse: false, allowRelay: false });
		peer.control({ type: "open", id: 2, lane: "app", target: "", forwarded: false });
		await settle();
		assert.ok(peer.nodeEnd.isClosed());
		node.routes.close();
	});
	await t.test("non-increasing id closes the transport", async () => {
		const node = new Node("N");
		const peer = rawPeer(node, true);
		peer.control({ type: "hello", label: "X", bidirectional: false, reverse: false, allowRelay: false });
		peer.control({ type: "open", id: 1, lane: "app", target: "", forwarded: false });
		peer.control({ type: "open", id: 3, lane: "app", target: "", forwarded: false });
		await settle();
		assert.ok(!peer.nodeEnd.isClosed(), "refused opens with valid ids keep the transport");
		peer.control({ type: "open", id: 1, lane: "app", target: "", forwarded: false });
		await settle();
		assert.ok(peer.nodeEnd.isClosed());
		node.routes.close();
	});
	for (const [role, rawIsDialer, firstId] of [
		["remote dialer starting at 3", true, 3],
		["remote acceptor starting at 4", false, 4],
	] as const) {
		await t.test(`unused ids before the first open are allowed: ${role}`, async () => {
			const node = new Node("N");
			const peer = rawPeer(node, rawIsDialer);
			peer.control({ type: "hello", label: "X", bidirectional: false, reverse: false, allowRelay: false });
			peer.control({ type: "open", id: firstId, lane: "app", target: "", forwarded: false });
			await settle();
			assert.equal(peer.nodeEnd.isClosed(), false);
			assert.deepEqual(peer.controls().at(-1), { type: "close", id: firstId });
			node.routes.close();
		});
	}
	await t.test("advertisement bound", async () => {
		const node = new Node("N");
		const peer = rawPeer(node, false);
		peer.control({ type: "hello", label: "X", bidirectional: false, reverse: false, allowRelay: false });
		for (let i = 0; i < PEER_ROUTE_MAX_ADS_PER_CONNECTION; i += 1) {
			peer.control({ type: "add", keyId: newKey().keyId, label: `H${i}` });
		}
		await settle();
		assert.equal(node.routes.routes().length, PEER_ROUTE_MAX_ADS_PER_CONNECTION);
		assert.ok(!peer.nodeEnd.isClosed());
		peer.control({ type: "add", keyId: newKey().keyId, label: "over" });
		await settle();
		assert.ok(peer.nodeEnd.isClosed());
		assert.equal(node.routes.routes().length, 0);
		node.routes.close();
	});
	await t.test("non-canonical advertised key is refused", async () => {
		const node = new Node("N");
		const peer = rawPeer(node, false);
		peer.control({ type: "hello", label: "X", bidirectional: false, reverse: false, allowRelay: false });
		peer.control({ type: "add", keyId: "AAAA", label: "bad" }); // canonical base64, not SPKI
		await settle();
		assert.ok(peer.nodeEnd.isClosed());
		node.routes.close();
	});
	await t.test("non-canonical base64 key is refused", async () => {
		const node = new Node("N");
		const peer = rawPeer(node, false);
		const keyId = newKey().keyId;
		peer.control({ type: "hello", label: "X", bidirectional: false, reverse: false, allowRelay: false });
		peer.control({ type: "remove", keyId: keyId.replace(/=*$/, "") });
		await settle();
		assert.ok(peer.nodeEnd.isClosed());
		node.routes.close();
	});
	await t.test("concurrent channel bound refuses extra opens", async () => {
		const node = new Node("N", { bidirectionalSyncEnabled: true });
		const peer = rawPeer(node, false);
		node.grants.add(peer.rawKey.keyId);
		node.routes.refresh();
		peer.control({ type: "hello", label: "X", bidirectional: true, reverse: false, allowRelay: false });
		for (let i = 0; i <= PEER_ROUTE_MAX_STREAMS_PER_CONNECTION; i += 1) {
			peer.control({ type: "open", id: 2 + 2 * i, lane: "app", target: "", forwarded: false });
		}
		await settle();
		assert.equal(node.accepted.length, PEER_ROUTE_MAX_STREAMS_PER_CONNECTION);
		assert.deepEqual(peer.controls().filter((m) => m.type === "close"), [
			{ type: "close", id: 2 + 2 * PEER_ROUTE_MAX_STREAMS_PER_CONNECTION },
		]);
		assert.equal(node.accepted[0].dialer, true);
		node.routes.close();
	});
	await t.test("virtual payload bound", async () => {
		const a = new Node("A", { bidirectionalSyncEnabled: true });
		const b = new Node("B", { bidirectionalSyncEnabled: true });
		a.grants.add(b.key.keyId);
		connect(a, b);
		await settle();
		const channel = b.route(a.key, null)!.open("app");
		await channel.send(Buffer.alloc(PEER_ROUTE_MAX_PAYLOAD_BYTES));
		await assert.rejects(channel.send(Buffer.alloc(PEER_ROUTE_MAX_PAYLOAD_BYTES + 1)), (error: unknown) =>
			isPeerTransportError(error) && error.code === "MESSAGE_TOO_LARGE",
		);
		a.routes.close();
		b.routes.close();
	});
});

test("close() tears down transports, routes, and pending reverse requests", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true });
	const link = connect(a, b);
	await settle();
	assert.equal(a.requests.length, 1);
	a.routes.close();
	await settle();
	assert.ok(a.requests[0].signal.aborted);
	assert.ok(link.dialerRaw.isClosed());
	assert.ok(await isSettled(link.dialerStream0.closed));
	const { a: late } = linkedPair(b.key, "B", a.key, "A");
	assert.throws(() => a.routes.attach(late, true), (error: unknown) => isPeerTransportError(error));
	assert.ok(late.isClosed());
	b.routes.close();
});

/** Settle promise callbacks only: no fake-network delivery (setImmediate) runs. */
async function microtasks(): Promise<void> {
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

test("pre-handler buffering is bounded by frame count, closing only that channel", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true });
	a.grants.add(b.key.keyId);
	const link = connect(a, b);
	const rosterAtA = collect(link.dialerStream0);
	await settle();
	const atB = b.route(a.key, null)!.open("app");
	for (let i = 0; i < PEER_ROUTE_MAX_PENDING_FRAMES; i += 1) await atB.send(new Uint8Array(0));
	await settle();
	assert.equal(a.accepted.length, 1, "accepted, but the caller registered no handler");
	const atA = a.accepted[0].channel;
	assert.ok(!(await isSettled(atA.closed)), "exactly the frame bound is still buffered");
	await atB.send(new Uint8Array(0));
	await settle();
	assert.equal((await atA.closed).code, 1008);
	assert.ok(await isSettled(atB.closed), "closure propagated to the opener");
	await link.acceptorStream0.send(Buffer.from("still usable"));
	await settle();
	assert.deepEqual(rosterAtA.map(String), ["still usable"]);
	assert.ok(!link.dialerRaw.isClosed());
	a.routes.close();
	b.routes.close();
});

test("learned routes on an accepted transport need the dialer's reverse grant and both bidirectional flags", async (t) => {
	await t.test("hello withdrawing reverse removes the route and closes the stream without a remove", async () => {
		const node = new Node("N", { bidirectionalSyncEnabled: true });
		const relay = rawPeer(node, true, "R"); // the raw relay dials the node
		const origin = newKey();
		relay.control({ type: "hello", label: "R", bidirectional: true, reverse: true, allowRelay: false });
		relay.control({ type: "add", keyId: origin.keyId, label: "O" });
		await settle();
		const route = node.route(origin, relay.rawKey);
		assert.ok(route);
		const channel = route.open("content");
		await settle();
		relay.control({ type: "hello", label: "R", bidirectional: true, reverse: false, allowRelay: false });
		await settle();
		assert.equal(node.route(origin, relay.rawKey), undefined);
		assert.equal((await channel.closed).code, 1008);
		assert.deepEqual(relay.controls().filter((m) => m.type === "remove"), []);
		assert.deepEqual(relay.controls().filter((m) => m.type === "close"), [{ type: "close", id: 2 }]);
		assert.throws(() => route.open("app"), (error: unknown) => isPeerTransportError(error));
		// Restoring the grant restores the (same, still advertised) route.
		relay.control({ type: "hello", label: "R", bidirectional: true, reverse: true, allowRelay: false });
		await settle();
		assert.ok(node.route(origin, relay.rawKey));
		node.routes.close();
	});
	await t.test("disabling local bidirectional sync withdraws learned routes at once", async () => {
		const a = new Node("A", { bidirectionalSyncEnabled: true });
		const b = new Node("B", { bidirectionalSyncEnabled: true, relayHostsEnabled: true });
		const c = new Node("C", { bidirectionalSyncEnabled: true, allowHostRelay: true });
		b.grants.add(a.key.keyId);
		c.grants.add(b.key.keyId);
		connect(b, a); // B dials A: A learns over an accepted transport
		connect(c, b);
		await settle();
		const route = a.route(c.key, b.key);
		assert.ok(route);
		const atA = route.open("app");
		await settle();
		let closed = false;
		void atA.closed.then(() => {
			closed = true;
		});
		const changes = a.changes;
		a.routes.configure({ ...OFF });
		await microtasks();
		assert.equal(a.route(c.key, b.key), undefined, "no network round trip needed");
		assert.ok(closed);
		assert.ok(a.changes > changes);
		for (const node of [a, b, c]) node.routes.close();
	});
	await t.test("ads on a locally dialed transport stay usable with every flag off", async () => {
		const node = new Node("N");
		const relay = rawPeer(node, false, "R"); // the node dials the raw relay
		const origin = newKey();
		relay.control({ type: "hello", label: "R", bidirectional: false, reverse: false, allowRelay: false });
		relay.control({ type: "add", keyId: origin.keyId, label: "O" });
		await settle();
		assert.ok(node.route(origin, relay.rawKey));
		node.routes.close();
	});
});

test("a reverse-request abort listener that changes settings is applied before returning", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true });
	const d = new Node("D", { bidirectionalSyncEnabled: true });
	a.grants.add(b.key.keyId);
	connect(a, b);
	connect(a, d);
	await settle();
	// Unrelated active reverse stream: B views A.
	const atB = b.route(a.key, null)!.open("app");
	await settle();
	assert.equal(a.accepted.length, 1);
	const atA = a.accepted[0].channel;
	const request = a.requests.find((r) => r.peer.keyId === d.key.keyId);
	assert.ok(request);
	let listenerRan = false;
	request.signal.addEventListener("abort", () => {
		listenerRan = true;
		a.routes.configure({ ...OFF });
	});
	let closed = false;
	void atA.closed.then(() => {
		closed = true;
	});
	a.grant(d); // invalidates D's request -> abort -> listener disables bidirectional sync
	assert.ok(listenerRan);
	await microtasks();
	assert.ok(closed, "the unrelated reverse stream closed without any further network traffic");
	await assert.rejects(atA.send(Buffer.from("after revocation")), (error: unknown) => isPeerTransportError(error));
	await settle();
	assert.ok(await isSettled(atB.closed));
	for (const node of [a, b, d]) node.routes.close();
});

test("a message handler that revokes access cannot send on the revoked channel", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const b = new Node("B", { bidirectionalSyncEnabled: true });
	a.grants.add(b.key.keyId);
	connect(a, b);
	await settle();
	const atB = b.route(a.key, null)!.open("app");
	await settle();
	const atA = a.accepted[0].channel;
	let attempted: Promise<void> | null = null;
	atA.onMessage(() => {
		a.routes.configure({ ...OFF });
		attempted = atA.send(Buffer.from("after revocation"));
		attempted.catch(() => undefined);
	});
	await atB.send(Buffer.from("trigger"));
	await settle();
	assert.ok(attempted, "handler ran");
	await assert.rejects(attempted, (error: unknown) => isPeerTransportError(error) && error.code === "CHANNEL_NOT_OPEN");
	assert.equal((await atA.closed).code, 1008);
	a.routes.close();
	b.routes.close();
});

test("a queued reverse prompt invalidated by another prompt's abort listener is never delivered", async () => {
	const a = new Node("A", { bidirectionalSyncEnabled: true });
	const p1 = new Node("P1", { bidirectionalSyncEnabled: true });
	const p2 = new Node("P2", { bidirectionalSyncEnabled: true });
	a.grants.add(p2.key.keyId);
	connect(a, p1);
	connect(a, p2);
	await settle();
	assert.deepEqual(a.requests.map((r) => r.label), ["P1"]);
	a.requests[0].signal.addEventListener("abort", () => a.routes.configure({ ...OFF }));
	// One refresh: grant P1 (aborts its prompt) and revoke P2 (queues a new prompt).
	a.grants.add(p1.key.keyId);
	a.grants.delete(p2.key.keyId);
	a.routes.refresh();
	await settle();
	assert.ok(a.requests[0].signal.aborted);
	assert.deepEqual(a.requests.map((r) => r.label), ["P1"], "the invalidated P2 prompt was not delivered");
	for (const node of [a, p1, p2]) node.routes.close();
});
