/**
 * Background counts in peer listings between old and new builds, over a direct
 * link and one hub hop.
 *
 * An old build is a current one behind a channel that applies the two old
 * decoder rules: it knows no `background` key in a request, and it accepts only
 * listing rows with exactly the original fields. All transports are in memory.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test from "node:test";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type PeerKey } from "../src/session-host/network/identity";
import {
	PEER_MESSAGING_STREAM_ID,
	validatePeerMessagingRequest,
	validatePeerMessagingResponse,
} from "../src/session-host/network/peer-messaging";
import { PeerRoutes } from "../src/session-host/network/peer-routes";
import {
	sessionPeerHostId,
	type SessionPeer,
	type SessionPeerRequest,
	type SessionPeerResponse,
} from "../src/session-host/session-peer";

const LEGACY_KEYS = ["activity", "available", "harness", "hostId", "hostName", "model", "sessionId", "sessionName", "workspace"];
const LEGACY_ACTIVITY = ["idle", "busy", "unknown"];
const RICH = { type: "list", background: true } as const;
const LEGACY = { type: "list" } as const;
const REFUSED = { type: "error", result: "refused" } as const;
const UNAVAILABLE = { type: "error", result: "unavailable" } as const;

type Json = Record<string, any>;

function decodeMessaging(bytes: Buffer): Json | null {
	return bytes.readUInt32BE(0) === PEER_MESSAGING_STREAM_ID ? JSON.parse(bytes.subarray(4).toString("utf8")) as Json : null;
}

/** What an old build reads: the marker is just an unknown key to its decoder. */
function asOldBuild(bytes: Buffer): Buffer {
	const message = decodeMessaging(bytes);
	if (message?.type === "request" && message.body.background !== undefined) {
		const { background, ...body } = message.body as Json;
		const payload = Buffer.from(JSON.stringify({ ...message, body: { ...body, unrecognized: background } }));
		return Buffer.concat([bytes.subarray(0, 4), payload]);
	}
	for (const row of (message?.type === "response" && message.body.listing?.peers) || []) {
		assert.deepEqual(Object.keys(row).sort(), LEGACY_KEYS, "an old decoder drops a listing with any other field");
		assert.ok(LEGACY_ACTIVITY.includes(row.activity), "an old decoder drops a listing with any other activity");
	}
	return bytes;
}

interface End extends PeerByteChannel {
	readonly sent: Buffer[];
	isClosed(): boolean;
}

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

class Host {
	readonly key = newKey();
	readonly hostId = sessionPeerHostId(this.key.keyId);
	readonly sessionId = "s_" + randomUUID().replaceAll("-", "").padEnd(43, "A");
	readonly grants = new Set<string>();
	/** Requests that reached this host's owner, after wire validation. */
	readonly served: SessionPeerRequest[] = [];
	readonly routes: PeerRoutes;
	answer = async (request: SessionPeerRequest): Promise<SessionPeerResponse> => {
		if (request.type === "send") return { type: "send", result: "accepted" };
		const rich = request.type === "list" && request.background === true;
		return this.listing(rich ? this.richRow() : this.row());
	};

	constructor(readonly name: string, readonly old = false, relay = false, messageTimeoutMs?: number) {
		this.routes = new PeerRoutes({
			ownKey: this.key,
			label: name,
			authorize: (peer) => this.grants.has(peer.keyId),
			requestReverse: () => undefined,
			accept: (channel) => void channel.close(),
			changed: () => undefined,
			onMessage: (_from, request) => {
				this.served.push(request);
				return this.answer(request);
			},
			...(messageTimeoutMs === undefined ? {} : { messageTimeoutMs }),
		});
		this.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: relay, allowHostRelay: true });
	}

	row(): SessionPeer {
		return {
			hostId: this.hostId, sessionId: this.sessionId, hostName: this.name, sessionName: `${this.name} session`,
			harness: "pi", model: null, workspace: "/work", activity: "idle", available: true,
		};
	}

	richRow(): SessionPeer {
		return { ...this.row(), activity: "background", activeTasks: 2, activeShells: null };
	}

	listing(...peers: SessionPeer[]): SessionPeerResponse {
		return { type: "list", listing: { outcome: "complete", peers } };
	}

	/** An old reader never sends the marker. */
	list(to: Host, signal = new AbortController().signal): Promise<SessionPeerResponse> {
		return this.routes.message(to.hostId, this.old ? LEGACY : RICH, signal);
	}

	send(to: Host): Promise<SessionPeerResponse> {
		const envelope = {
			from: this.row(), to: { hostId: to.hostId, sessionId: to.sessionId }, message: "hello", messageId: randomUUID(),
		};
		return this.routes.message(to.hostId, { type: "send", envelope }, new AbortController().signal);
	}
}

function connect(dialer: Host, acceptor: Host): { dialer: End; acceptor: End } {
	const make = (reader: Host, remote: Host) => {
		const handlers = new Set<(bytes: Buffer) => void>();
		let open = true;
		let resolveClosed: (info: PeerChannelClose) => void = () => undefined;
		const closed = new Promise<PeerChannelClose>((resolve) => { resolveClosed = resolve; });
		const end = {
			peerKey: remote.key, lane: "app" as const, routes: true, messaging: true, label: remote.name, bufferedAmount: 0,
			closed, sent: [] as Buffer[], other: null as null | { receive(bytes: Buffer): void; finish(): void },
			send(bytes: Uint8Array): Promise<void> {
				const copy = Buffer.from(bytes);
				end.sent.push(copy);
				setImmediate(() => end.other?.receive(copy));
				return Promise.resolve();
			},
			receive(bytes: Buffer): void {
				if (open) for (const handler of [...handlers]) handler(reader.old ? asOldBuild(bytes) : bytes);
			},
			finish(): void {
				open = false;
				resolveClosed({ code: 1000, reason: "" });
			},
			close(): Promise<void> {
				end.finish();
				end.other?.finish();
				return Promise.resolve();
			},
			onMessage(handler: (bytes: Buffer) => void): () => void {
				handlers.add(handler);
				return () => handlers.delete(handler);
			},
			isClosed: () => !open,
		};
		return end;
	};
	dialer.grants.add(acceptor.key.keyId);
	acceptor.grants.add(dialer.key.keyId);
	const a = make(dialer, acceptor);
	const b = make(acceptor, dialer);
	a.other = b;
	b.other = a;
	dialer.routes.attach(a, true);
	acceptor.routes.attach(b, false);
	return { dialer: a, acceptor: b };
}

async function settle(): Promise<void> {
	for (let i = 0; i < 40; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Request bodies one end put on the wire. */
function requests(end: End): Json[] {
	return end.sent.map(decodeMessaging).filter((message) => message?.type === "request").map((message) => message!.body as Json);
}

function build(old: boolean): string {
	return old ? "old" : "new";
}

test("background listing codec accepts only the exact marker and only marked rich replies", () => {
	assert.deepEqual(validatePeerMessagingRequest(RICH), RICH);
	assert.deepEqual(validatePeerMessagingRequest(LEGACY), LEGACY);
	for (const background of [false, 1, "true", null]) {
		assert.equal(validatePeerMessagingRequest({ type: "list", background }), null);
	}
	assert.equal(validatePeerMessagingRequest({ ...RICH, extra: true }), null);
	assert.equal(validatePeerMessagingRequest({ type: "availability", sessionId: "s_" + "a".repeat(43), background: true }), null);

	const owner = new Host("Owner");
	const other = new Host("Other");
	const rich = owner.listing(owner.richRow());
	const legacy = owner.listing(owner.row());
	const check = (value: unknown, background?: boolean) => validatePeerMessagingResponse("list", value, owner.hostId, background);
	assert.deepEqual(check(rich, true), rich);
	assert.deepEqual(check(legacy, true), legacy, "an owner may always answer with original rows");
	assert.deepEqual(check(legacy), legacy);
	assert.equal(check(rich), null, "counts need the marker");
	assert.equal(check(owner.listing({ ...owner.row(), activeTasks: 0, activeShells: 0 })), null);
	assert.equal(check(owner.listing({ ...owner.row(), activity: "background" })), null);

	assert.equal(check(owner.listing({ ...owner.richRow(), activeTasks: -1 }), true), null);
	assert.equal(check(owner.listing({ ...owner.row(), activeTasks: 1 }), true), null, "counts are a pair");
	assert.equal(check(owner.listing({ ...owner.richRow(), extra: 1 } as SessionPeer), true), null);
	assert.equal(check(owner.listing(owner.richRow(), owner.richRow()), true), null, "duplicate session");
	assert.equal(check(other.listing(other.richRow()), true), null, "foreign host");
	const envelope = {
		from: owner.richRow(), to: { hostId: other.hostId, sessionId: other.sessionId }, message: "hello", messageId: randomUUID(),
	};
	assert.equal(validatePeerMessagingRequest({ type: "send", envelope }), null, "sender attribution keeps the original fields");
});

for (const [oldReader, oldOwner] of [[false, false], [false, true], [true, false]]) {
	test(`direct background listing: ${build(oldReader)} reader, ${build(oldOwner)} owner`, async () => {
		const reader = new Host("Reader", oldReader);
		const owner = new Host("Owner", oldOwner);
		const link = connect(reader, owner);
		await settle();

		const rich = !oldReader && !oldOwner;
		assert.deepEqual(await reader.list(owner), owner.listing(rich ? owner.richRow() : owner.row()));
		assert.deepEqual(requests(link.dialer), oldReader ? [LEGACY] : oldOwner ? [RICH, LEGACY] : [RICH]);
		assert.deepEqual(owner.served, [rich ? RICH : LEGACY], "the owner acts on one request");
		// The refused shape costs neither the connection nor messaging in either direction.
		assert.deepEqual(await reader.send(owner), { type: "send", result: "accepted" });
		assert.deepEqual(await owner.send(reader), { type: "send", result: "accepted" });
		assert.equal(link.dialer.isClosed() || link.acceptor.isClosed(), false);
	});
}

for (const oldReader of [false, true]) for (const oldHub of [false, true]) for (const oldOwner of [false, true]) {
	test(`relayed background listing: ${build(oldReader)} reader, ${build(oldHub)} hub, ${build(oldOwner)} owner`, async () => {
		const reader = new Host("Reader", oldReader);
		const hub = new Host("Hub", oldHub, true);
		const owner = new Host("Owner", oldOwner);
		const near = connect(reader, hub);
		const far = connect(owner, hub);
		await settle();
		assert.ok(reader.routes.messagingHosts().includes(owner.hostId));

		const rich = !oldReader && !oldHub && !oldOwner;
		assert.deepEqual(await reader.list(owner), owner.listing(rich ? owner.richRow() : owner.row()));
		assert.deepEqual(requests(near.dialer), oldReader ? [LEGACY] : rich ? [RICH] : [RICH, LEGACY]);
		// An old hub refuses the marked request itself, so the owner never sees it.
		assert.deepEqual(requests(far.acceptor), oldReader || oldHub ? [LEGACY] : rich ? [RICH] : [RICH, LEGACY]);
		assert.deepEqual(owner.served, [rich ? RICH : LEGACY]);
		assert.deepEqual(hub.served, [], "a hub never answers for the owner");
		assert.deepEqual(await reader.send(owner), { type: "send", result: "accepted" });
		assert.deepEqual(await owner.send(reader), { type: "send", result: "accepted" });
		for (const end of [near.dialer, near.acceptor, far.dialer, far.acceptor]) assert.equal(end.isClosed(), false);
	});
}

test("a reader that did not ask for counts gets no reply that would carry them", async () => {
	const reader = new Host("Reader", true);
	const owner = new Host("Owner");
	owner.answer = async () => owner.listing(owner.richRow());
	const link = connect(reader, owner);
	await settle();
	assert.deepEqual(await reader.list(owner), UNAVAILABLE);
	assert.equal(link.dialer.isClosed(), false);
});

test("background listing fallback keeps refusals and never repeats other outcomes or sends", async () => {
	const reader = new Host("Reader");
	const owner = new Host("Owner");
	const link = connect(reader, owner);
	await settle();
	const wire = () => requests(link.dialer).splice(0);

	owner.answer = async () => REFUSED;
	assert.deepEqual(await reader.list(owner), REFUSED);
	assert.deepEqual(wire(), [RICH, LEGACY], "a real refusal is asked once more and stands");
	assert.deepEqual(await reader.send(owner), REFUSED);
	assert.equal(wire().filter((body) => body.type === "send").length, 1);

	const before = wire().length;
	owner.answer = async () => UNAVAILABLE;
	assert.deepEqual(await reader.list(owner), UNAVAILABLE);
	assert.equal(wire().length, before + 1);

	// A passing refusal does not hide the counts on the next listing.
	owner.answer = async (request) =>
		request.type === "list" && request.background ? owner.listing(owner.richRow()) : owner.listing(owner.row());
	assert.deepEqual(await reader.list(owner), owner.listing(owner.richRow()));
});

test("background listing fallback stops when the caller aborts", async () => {
	const reader = new Host("Reader");
	const owner = new Host("Owner");
	const link = connect(reader, owner);
	await settle();
	const caller = new AbortController();
	owner.answer = async (request) => {
		if (request.type === "list" && request.background) return REFUSED;
		caller.abort();
		return new Promise(() => undefined);
	};
	assert.deepEqual(await reader.list(owner, caller.signal), UNAVAILABLE);
	assert.deepEqual(requests(link.dialer), [RICH, LEGACY]);
	owner.routes.close();
});

test("both listing attempts share one time bound", async () => {
	const reader = new Host("Reader", false, false, 1_000);
	const owner = new Host("Owner");
	connect(reader, owner);
	await settle();
	owner.answer = (request) => new Promise((resolve) => {
		if (request.type === "list" && request.background) setTimeout(() => resolve(REFUSED), 700);
	});
	// The owned interval keeps the loop alive while the product timer is unreferenced.
	const alive = setInterval(() => undefined, 50);
	const startedAt = performance.now();
	try {
		assert.deepEqual(await reader.list(owner), UNAVAILABLE);
	} finally {
		clearInterval(alive);
	}
	const elapsed = performance.now() - startedAt;
	assert.ok(elapsed < 1_500, `settled after ${Math.round(elapsed)} ms`);
	assert.equal(owner.served.length, 2);
	owner.routes.close();
});
