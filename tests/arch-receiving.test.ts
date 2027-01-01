/**
 * Owner tests for the peer receiving side: listener intent and retirement,
 * inbound binding ownership, and receiving authority.
 *
 * Every transport, binding, and store is an in-process fake whose completions are
 * released by the test, and every deadline runs on a mock clock. Nothing opens a
 * socket, writes a file, or waits for real time.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { observeApplicationEvents } from "../src/session-host/application-events";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type OwnedPeerIdentity, type PeerKey } from "../src/session-host/network/identity";
import type { PeerHostOptions } from "../src/session-host/network/peer-host";
import {
	PeerReceiving,
	peerHandleFor,
	type InboundBinding,
	type ListenerTransport,
	type ReceivingTrust,
} from "../src/session-host/network/peer-receiving";
import type { AcceptedPeerRecord, DirectionalGrantRecord } from "../src/session-host/network/trust";

const DEADLINE_MS = 10_000;
const ADDRESS = { host: "127.0.0.1", port: 4101 };
const OFF = { state: "off", host: null, port: null, failure: null };
const LISTENING = { state: "listening", ...ADDRESS, failure: null };
const UNCONFIRMED = { state: "error", ...ADDRESS, failure: "close-unconfirmed" };

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

function newIdentity(): OwnedPeerIdentity {
	return {
		label: "receiver", certificatePem: "", privateKeyPem: "", key: newKey(), certificateDer: Buffer.alloc(0),
		notBefore: new Date(0), notAfter: new Date(1), keyType: "ECDSA-P256",
	};
}

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => undefined;
	let reject: (error: Error) => void = () => undefined;
	const promise = new Promise<T>((accept, refuse) => {
		resolve = accept;
		reject = refuse;
	});
	return { promise, resolve, reject };
}

class FakeTrust implements ReceivingTrust {
	readonly accepted = new Map<string, AcceptedPeerRecord>();
	readonly granted = new Map<string, DirectionalGrantRecord>();
	/** Names of the writes that refuse, such as `grants.delete`. */
	readonly refused = new Set<string>();
	unreadable = false;
	owned: OwnedPeerIdentity | null = newIdentity();

	constructor(readonly log: string[]) {}

	get identity(): OwnedPeerIdentity | null {
		if (this.unreadable) throw new Error("unreadable");
		return this.owned;
	}

	#write(name: string): void {
		this.log.push(name);
		if (this.refused.has(name)) throw new Error(name);
	}

	readonly acceptedPeers = {
		get: (keyId: string) => this.accepted.get(keyId),
		set: (record: AcceptedPeerRecord) => {
			this.#write("accepted.set");
			this.accepted.set(record.key.keyId, record);
		},
		delete: (keyId: string) => {
			this.#write("accepted.delete");
			return this.accepted.delete(keyId);
		},
	};

	readonly grants = {
		get: (keyId: string) => this.granted.get(keyId),
		set: (record: DirectionalGrantRecord) => {
			this.#write("grants.set");
			this.granted.set(record.peerKeyId, record);
		},
		delete: (keyId: string) => {
			this.#write("grants.delete");
			return this.granted.delete(keyId);
		},
	};

	readTrustSnapshot(): ReturnType<ReceivingTrust["readTrustSnapshot"]> {
		const identity = this.identity;
		return identity === null ? null : {
			receiverKey: identity.key,
			acceptedPeers: [...this.accepted.values()],
			grants: [...this.granted.values()],
			remembered: [],
		};
	}

	allow(key: PeerKey, receiverKeyId = this.owned?.key.keyId ?? ""): void {
		this.accepted.set(key.keyId, { key, label: "peer", acceptedAt: 1, receiverKeyId });
		this.granted.set(key.keyId, {
			peerKeyId: key.keyId, direction: "peer->host", capability: "app", grantedAt: 1, receiverKeyId,
		});
	}
}

/** A listener whose bind and close each wait for the test. */
class FakeTransport implements ListenerTransport {
	listening = false;
	closes = 0;
	readonly bind = deferred<{ host: string; port: number }>();
	readonly release = deferred<void>();

	constructor(readonly options: PeerHostOptions) {}

	async listen(): Promise<{ host: string; port: number }> {
		const bound = await this.bind.promise;
		this.listening = true;
		return bound;
	}

	async close(): Promise<void> {
		this.closes += 1;
		await this.release.promise;
		this.listening = false;
	}
}

/** An endpoint that settles `closed` only through a confirmed stop. */
class FakeBinding implements InboundBinding {
	stops = 0;
	refuseStop = false;
	readonly #closed = deferred<void>();
	readonly closed = this.#closed.promise;

	constructor(readonly peerKey: PeerKey, readonly log: string[]) {}

	async stop(): Promise<void> {
		this.stops += 1;
		this.log.push("binding.stop");
		if (this.refuseStop) throw new Error("unconfirmed");
		this.#closed.resolve();
	}

	endedByPeer(): void {
		this.#closed.resolve();
	}

	failRetirement(): void {
		this.#closed.reject(new Error("unconfirmed"));
	}
}

class FakeChannel implements PeerByteChannel {
	readonly lane = "app";
	readonly label = null;
	readonly bufferedAmount = 0;
	readonly closed = new Promise<PeerChannelClose>(() => undefined);
	closes = 0;

	constructor(readonly peerKey: PeerKey) {}

	async send(): Promise<void> {}

	async close(): Promise<void> {
		this.closes += 1;
		// A refused local close must never escape admission as an unhandled rejection.
		throw new Error("close failed");
	}

	onMessage(): () => void {
		return () => undefined;
	}
}

function fixture() {
	const log: string[] = [];
	const trust = new FakeTrust(log);
	const transports: FakeTransport[] = [];
	const retirements: Promise<void>[] = [];
	const seen = { trustAvailable: true, createFails: false, receiverReads: 0 };
	/** Runs inside the authority event, where the coordinator refreshes its routes. */
	const hooks: { onAuthority: () => void } = { onAuthority: () => undefined };
	const receiving: PeerReceiving = new PeerReceiving({
		createTransport: (options) => {
			if (seen.createFails) throw new Error("invalid");
			const transport = new FakeTransport(options);
			transports.push(transport);
			return transport;
		},
		bounds: { consentTimeoutMs: 1234 },
		trust: () => seen.trustAvailable ? trust : null,
		receivers: () => {
			seen.receiverReads += 1;
			return { onAppChannel: () => undefined };
		},
		storageRefused: (error) => log.push(`refused:${error instanceof Error ? error.message : "?"}`),
		authorityChanged: (persisted) => {
			log.push(`authority:${persisted}`);
			hooks.onAuthority();
		},
		trackRetirement: (retirement) => {
			log.push("tracked");
			retirements.push(retirement);
		},
		changed: () => {
			const { state, failure } = receiving.read().listener;
			log.push(failure === null ? state : `${state}:${failure}`);
		},
	});
	return {
		receiving, trust, transports, retirements, seen, hooks, log,
		enable: () => receiving.start(ADDRESS.host, ADDRESS.port, receiving.claimIntent()),
		/** Start and bind, leaving the log empty. */
		listening: async (): Promise<FakeTransport> => {
			const starting = receiving.start(ADDRESS.host, ADDRESS.port, receiving.claimIntent());
			await nextTurn();
			const transport = transports.at(-1);
			assert.ok(transport);
			transport.bind.resolve(ADDRESS);
			await starting;
			assert.deepEqual(receiving.read().listener, LISTENING);
			log.length = 0;
			return transport;
		},
		attach: (key: PeerKey, dialed = false): FakeBinding => {
			const binding = new FakeBinding(key, log);
			receiving.admit(new FakeChannel(key), dialed, () => binding);
			return binding;
		},
	};
}

function observeListener(t: TestContext): string[] {
	const events: string[] = [];
	t.after(observeApplicationEvents((event) => {
		if (event.kind === "lifecycle") events.push(`${event.outcome}:${event.current}:${event.reason ?? ""}`);
	}));
	return events;
}

// ------------------------------------------------------------------ listener

test("receiving start publishes starting, then the bound address, and reads its receivers once", async (t) => {
	const events = observeListener(t);
	const f = fixture();
	assert.deepEqual(f.receiving.read(), { listener: OFF, quiescent: true, settled: true });

	const starting = f.enable();
	await nextTurn();
	assert.deepEqual(f.log, ["starting"]);
	assert.equal(f.receiving.read().quiescent, false);
	const [transport] = f.transports;
	assert.equal(transport.options.identity, f.trust.owned);
	assert.deepEqual(transport.options.bounds, { consentTimeoutMs: 1234 });
	assert.equal("onContentChannel" in transport.options, false, "an absent content receiver stays absent");

	// The transport may translate the requested address; the bound one is displayed.
	transport.bind.resolve({ host: "::", port: 9 });
	await starting;
	assert.deepEqual(f.receiving.read().listener, { state: "listening", host: "::", port: 9, failure: null });
	assert.deepEqual(f.log, ["starting", "listening"]);
	assert.equal(f.seen.receiverReads, 1);

	transport.release.resolve();
	assert.equal(await f.receiving.stop(), true);
	assert.deepEqual(f.receiving.read(), { listener: OFF, quiescent: true, settled: true });
	assert.deepEqual(events, ["succeeded:open:", "succeeded:closed:closed"]);
});

test("receiving stop during a pending bind fences the bind's late success", async () => {
	const f = fixture();
	const starting = f.enable();
	await nextTurn();
	const [transport] = f.transports;

	const disable = f.receiving.claimIntent();
	let stopped: boolean | null = null;
	const stopping = f.receiving.stop().then((result) => { stopped = result; });
	assert.equal(transport.closes, 1, "the close starts synchronously with the stop");
	transport.bind.resolve(ADDRESS);
	await starting;
	assert.equal(stopped, null, "a stop is not published while the close is held");
	assert.equal(f.receiving.read().listener.state, "starting");

	transport.release.resolve();
	await stopping;
	await nextTurn();
	assert.equal(stopped, true);
	assert.equal(f.receiving.isCurrent(disable), true);
	assert.deepEqual(f.receiving.read(), { listener: OFF, quiescent: true, settled: true });
	assert.equal(f.log.includes("listening"), false);
});

test("receiving start waits for a held close, and only the newest queued intent binds", async () => {
	const f = fixture();
	const first = await f.listening();

	const superseded = f.receiving.start("127.0.0.1", 1, f.receiving.claimIntent());
	const newest = f.receiving.start("127.0.0.1", 2, f.receiving.claimIntent());
	await nextTurn();
	assert.equal(f.transports.length, 1, "nothing binds over an undecided close");
	assert.deepEqual(f.receiving.read().listener, LISTENING, "the last confirmed state stays displayed");

	first.release.resolve();
	await superseded;
	await nextTurn();
	assert.equal(f.transports.length, 2);
	f.transports[1].bind.resolve({ host: "127.0.0.1", port: 2 });
	await newest;
	assert.equal(f.receiving.read().listener.port, 2);
	assert.deepEqual(f.log, ["starting", "listening"]);
});

test("receiving close deadline is sticky, keeps the last address, and blocks every later bind", async (t) => {
	const events = observeListener(t);
	const f = fixture();
	const transport = await f.listening();
	events.length = 0;
	t.mock.timers.enable({ apis: ["setTimeout"] });

	const stopping = f.receiving.stop();
	t.mock.timers.tick(DEADLINE_MS - 1);
	await nextTurn();
	assert.deepEqual(f.receiving.read().listener, LISTENING);
	t.mock.timers.tick(1);
	assert.equal(await stopping, false);
	assert.deepEqual(f.receiving.read(), { listener: UNCONFIRMED, quiescent: false, settled: false });

	// A close that lands after the decision does not soften it.
	transport.release.resolve();
	await nextTurn();
	await f.enable();
	assert.equal(await f.receiving.stop(), false);
	assert.equal(f.transports.length, 1);
	assert.deepEqual(f.log, ["error:close-unconfirmed"]);
	assert.deepEqual(f.receiving.read(), { listener: UNCONFIRMED, quiescent: false, settled: false });
	assert.deepEqual(events, ["unknown:error:incomplete"], "the uncertainty is reported once");
});

test("receiving treats a rejected close and a still-listening transport as unconfirmed", async () => {
	const rejected = fixture();
	(await rejected.listening()).release.reject(new Error("close failed"));
	assert.equal(await rejected.receiving.stop(), false);
	assert.deepEqual(rejected.receiving.read().listener, UNCONFIRMED);

	const stillBound = fixture();
	const transport = await stillBound.listening();
	transport.release.resolve();
	Object.defineProperty(transport, "listening", { get: () => true, set: () => undefined });
	assert.equal(await stillBound.receiving.stop(), false);
	assert.deepEqual(stillBound.receiving.read().listener, UNCONFIRMED);
});

test("receiving bind timeout reports a failure, and a confirmed cleanup allows the next start", async (t) => {
	const events = observeListener(t);
	const f = fixture();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const starting = f.enable();
	await nextTurn();
	t.mock.timers.tick(DEADLINE_MS);
	await starting;
	assert.deepEqual(f.log, ["starting", "error:bind-failed"]);
	assert.equal(f.transports[0].closes, 1);
	assert.equal(f.receiving.read().quiescent, false, "the failed listener is still closing");

	f.transports[0].release.resolve();
	await nextTurn();
	assert.deepEqual(f.receiving.read().listener, { state: "error", host: null, port: null, failure: "bind-failed" });
	assert.equal(f.receiving.read().quiescent, true);
	await f.listening();
	assert.deepEqual(events, ["failed:error:unavailable", "succeeded:open:"]);
});

test("receiving failed bind reaches the sticky deadline without any later command", async (t) => {
	const f = fixture();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const starting = f.enable();
	await nextTurn();
	f.transports[0].bind.reject(new Error("in use"));
	await starting;
	t.mock.timers.tick(DEADLINE_MS);
	await nextTurn();
	assert.deepEqual(f.log, ["starting", "error:bind-failed", "error:close-unconfirmed"]);
	assert.equal(f.receiving.read().settled, false);
});

test("receiving reports each start refusal without creating a transport", async () => {
	const f = fixture();
	const attempt = async (expected: string): Promise<void> => {
		f.log.length = 0;
		await f.enable();
		assert.deepEqual(f.log, [expected]);
	};
	f.seen.trustAvailable = false;
	await attempt("error:trust-unavailable");
	f.seen.trustAvailable = true;
	f.trust.unreadable = true;
	await attempt("error:trust-unavailable");
	f.trust.unreadable = false;
	f.trust.owned = null;
	await attempt("error:identity-missing");
	assert.equal(f.transports.length, 0);

	f.trust.owned = newIdentity();
	f.seen.createFails = true;
	f.log.length = 0;
	await f.enable();
	assert.deepEqual(f.log, ["starting", "error:bind-failed"]);
	assert.equal(f.receiving.read().settled, true);
});

test("receiving restore needs a saved address and identity, and yields to a later command", async () => {
	const f = fixture();
	const saved = { enabled: true, bindHost: ADDRESS.host, bindPort: ADDRESS.port };
	await f.receiving.restore({ ...saved, bindPort: null });
	f.trust.owned = null;
	await f.receiving.restore(saved);
	assert.deepEqual(f.log, ["error:bind-failed", "error:identity-missing"]);
	assert.equal(f.transports.length, 0);

	f.trust.owned = newIdentity();
	const restoring = f.receiving.restore(saved);
	f.receiving.claimIntent();
	await restoring;
	assert.equal(f.transports.length, 0, "the later command owns the listener");

	const again = f.receiving.restore(saved);
	await nextTurn();
	f.transports[0].bind.resolve(ADDRESS);
	await again;
	assert.deepEqual(f.receiving.read().listener, LISTENING);
});

test("receiving ignores a failure from an intent that is no longer current", () => {
	const f = fixture();
	const stale = f.receiving.claimIntent();
	const current = f.receiving.claimIntent();
	f.receiving.fail(stale, "identity-unavailable");
	assert.deepEqual(f.log, []);
	f.receiving.fail(current, "identity-unavailable");
	assert.deepEqual(f.log, ["error:identity-unavailable"]);
	f.receiving.latchClosed();
	assert.equal(f.receiving.isCurrent(current), false);
});

test("receiving shutdown during a pending bind settles without ever listening", async (t) => {
	const events = observeListener(t);
	const f = fixture();
	const starting = f.enable();
	await nextTurn();
	f.receiving.latchClosed();
	const stopping = f.receiving.stop();
	f.transports[0].release.resolve();
	f.transports[0].bind.reject(new Error("closed"));
	await starting;
	assert.equal(await stopping, true);
	assert.equal(await f.receiving.stop(), true, "the second shutdown sweep finds nothing left");
	assert.deepEqual(f.receiving.read(), { listener: OFF, quiescent: true, settled: true });
	assert.deepEqual(f.log.filter((entry) => entry !== "off"), ["starting"]);
	assert.deepEqual(events, []);
});

// ------------------------------------------------------------------ bindings

test("receiving stop retires accepted bindings but keeps dialed ones until shutdown", async (t) => {
	const events = observeListener(t);
	const f = fixture();
	const key = newKey();
	f.trust.allow(key);
	const transport = await f.listening();
	const accepted = f.attach(key);
	const dialed = f.attach(key, true);

	transport.release.resolve();
	assert.equal(await f.receiving.stop(), true);
	assert.deepEqual([accepted.stops, dialed.stops], [1, 0]);
	assert.deepEqual(f.receiving.read(), { listener: OFF, quiescent: false, settled: true });

	(await f.listening()).release.resolve();
	assert.equal(dialed.stops, 0, "a listener restart leaves the dialed connection alone");
	f.receiving.latchClosed();
	assert.equal(await f.receiving.stop(), true);
	assert.equal(dialed.stops, 1);
	assert.equal(f.receiving.read().quiescent, true);
	assert.equal(events.at(-1), "succeeded:closed:shutdown");
});

test("receiving releases a binding that ends by itself and never stops it again", async () => {
	const f = fixture();
	const key = newKey();
	f.trust.allow(key);
	const binding = f.attach(key);
	assert.equal(f.receiving.read().quiescent, false);
	binding.endedByPeer();
	await nextTurn();
	assert.equal(f.receiving.read().quiescent, true);
	assert.equal(await f.receiving.stop(), true);
	assert.equal(binding.stops, 0);
});

test("receiving keeps owning a binding whose retirement failed and blocks later binds", async () => {
	const f = fixture();
	const key = newKey();
	f.trust.allow(key);
	const failed = f.attach(key);
	failed.failRetirement();
	await nextTurn();
	assert.deepEqual(f.log, ["error:close-unconfirmed"]);
	await f.enable();
	assert.equal(f.transports.length, 0);
	assert.equal(await f.receiving.stop(), false);
	assert.equal(failed.stops, 1, "the next sweep still owns it");
	assert.equal(f.receiving.read().settled, false);

	const refusing = fixture();
	refusing.trust.allow(key);
	const binding = refusing.attach(key);
	binding.refuseStop = true;
	assert.equal(await refusing.receiving.stop(), false);
	binding.refuseStop = false;
	assert.equal(await refusing.receiving.stop(), false);
	assert.equal(binding.stops, 2, "a refused stop is retried");
	assert.equal(refusing.receiving.read().listener.failure, "close-unconfirmed");
});

// ----------------------------------------------------------------- authority

test("receiving admission closes only the refused channel", () => {
	const f = fixture();
	const key = newKey();
	const offer = (attach: (() => InboundBinding) | null): number => {
		const channel = new FakeChannel(key);
		f.receiving.admit(channel, false, attach);
		return channel.closes;
	};
	const unreachable = (): InboundBinding => assert.fail("a refused channel must not be attached");
	assert.equal(offer(unreachable), 1, "no grant");
	f.trust.allow(key);
	assert.equal(offer(null), 1, "no endpoint");
	assert.equal(offer(() => { throw new Error("refused"); }), 1, "endpoint refusal");
	assert.equal(f.receiving.read().quiescent, true, "no refusal leaves a binding");
	assert.equal(offer(() => new FakeBinding(key, f.log)), 0);

	f.receiving.latchClosed();
	assert.equal(offer(unreachable), 1, "shutdown");
	assert.equal(f.receiving.mayEnter(key), false);
	assert.equal(f.receiving.isGranted(key), true, "an attached binding keeps its grant until it is retired");
});

test("receiving authority requires the exact key under the current identity and both records", () => {
	const f = fixture();
	const key = newKey();
	f.trust.allow(key);
	assert.equal(f.receiving.isGranted(key), true);
	assert.equal(f.receiving.isGranted({ ...key, fingerprint: newKey().fingerprint }), false);

	f.trust.granted.delete(key.keyId);
	assert.equal(f.receiving.isGranted(key), false, "an accepted identity alone is not a grant");
	f.trust.allow(key);
	f.trust.accepted.delete(key.keyId);
	assert.equal(f.receiving.isGranted(key), false, "a grant alone is not an accepted identity");

	f.trust.allow(key, newKey().keyId);
	assert.equal(f.receiving.isGranted(key), false, "another receiving identity's grant does not carry over");
	f.trust.allow(key);
	f.trust.unreadable = true;
	assert.equal(f.receiving.isGranted(key), false);
	f.trust.unreadable = false;
	f.seen.trustAvailable = false;
	assert.equal(f.receiving.isGranted(key), false);
});

test("receiving revoke denies first, then deletes, announces, and stops that peer's bindings", async () => {
	const f = fixture();
	const [key, other] = [newKey(), newKey()];
	f.trust.allow(key);
	f.trust.allow(other);
	const accepted = f.attach(key);
	const dialed = f.attach(key, true);
	const unrelated = f.attach(other);
	const during: boolean[] = [];
	f.hooks.onAuthority = () => during.push(f.receiving.isGranted(key), accepted.stops === 0);

	assert.equal(f.receiving.revoke(peerHandleFor(key.keyId)), "applied");
	assert.deepEqual(f.log, [
		"grants.delete", "accepted.delete", "authority:true", "binding.stop", "binding.stop", "tracked",
	]);
	assert.deepEqual(during, [false, true], "already denied, and not stopped yet, when authority is announced");
	await Promise.all(f.retirements);
	assert.deepEqual([accepted.stops, dialed.stops, unrelated.stops], [1, 1, 0]);
	assert.equal(f.receiving.isGranted(other), true);
	assert.equal(f.receiving.read().settled, true);
});

test("receiving revoke that cannot be saved still denies until an approval really applies", () => {
	for (const [refusedWrite, attempted] of [
		["grants.delete", ["grants.delete"]],
		["accepted.delete", ["grants.delete", "accepted.delete"]],
	] as const) {
		const f = fixture();
		const key = newKey();
		f.trust.allow(key);
		f.trust.refused.add(refusedWrite);
		assert.equal(f.receiving.revoke(peerHandleFor(key.keyId)), "applied");
		assert.deepEqual(f.log, [...attempted, `refused:${refusedWrite}`, "authority:false"]);

		// Even fully restored records do not lift the lifecycle-local denial.
		f.trust.allow(key);
		assert.equal(f.receiving.isGranted(key), false);
		f.log.length = 0;
		assert.equal(f.receiving.approve({ peerKey: key, approve: () => false }), false);
		assert.throws(() => f.receiving.approve({ peerKey: key, approve: () => { throw new Error("gone"); } }));
		assert.equal(f.receiving.isGranted(key), false);
		assert.deepEqual(f.log, []);
		assert.equal(f.receiving.approve({ peerKey: key, approve: () => true }), true);
		assert.equal(f.receiving.isGranted(key), true);
		assert.deepEqual(f.log, ["authority:true"]);
	}
});

test("receiving reverse approval lifts a denial only after both records are saved", () => {
	const f = fixture();
	const key = newKey();
	const receiverKeyId = f.trust.owned?.key.keyId ?? "";
	f.trust.allow(key);
	f.receiving.revoke(peerHandleFor(key.keyId));
	for (const write of ["accepted.set", "grants.set"]) {
		f.trust.refused.add(write);
		f.log.length = 0;
		assert.throws(() => f.receiving.grantReverse(key, "peer", receiverKeyId), new RegExp(write));
		assert.equal(f.log.includes("authority:true"), false);
		f.trust.refused.clear();
		f.trust.allow(key);
		assert.equal(f.receiving.isGranted(key), false);
	}
	f.receiving.grantReverse(key, "peer", receiverKeyId);
	assert.equal(f.receiving.isGranted(key), true);
	f.seen.trustAvailable = false;
	assert.throws(() => f.receiving.grantReverse(key, "peer", receiverKeyId), { code: "TRUST_STORE_FAILED" });
});

test("receiving revoke of an unknown handle or unreadable trust changes nothing", () => {
	const f = fixture();
	const key = newKey();
	f.trust.allow(key);
	assert.equal(f.receiving.revoke(peerHandleFor(newKey().keyId)), "unknown");
	f.trust.unreadable = true;
	assert.equal(f.receiving.revoke(peerHandleFor(key.keyId)), "unavailable");
	f.trust.unreadable = false;
	f.seen.trustAvailable = false;
	assert.equal(f.receiving.revoke(peerHandleFor(key.keyId)), "unavailable");
	f.seen.trustAvailable = true;
	assert.deepEqual(f.log, []);
	assert.equal(f.receiving.isGranted(key), true);
});

test("receiving revoke whose binding will not stop stays unsettled but does not block a bind", async () => {
	const f = fixture();
	const key = newKey();
	f.trust.allow(key);
	const binding = f.attach(key);
	binding.refuseStop = true;
	f.receiving.revoke(peerHandleFor(key.keyId));
	await Promise.all(f.retirements);
	assert.equal(f.log.at(-1), "off", "the failure is published over an unchanged listener");
	assert.deepEqual(f.receiving.read(), { listener: OFF, quiescent: false, settled: false });

	binding.refuseStop = false;
	const transport = await f.listening();
	assert.equal(binding.stops, 2, "the start's own sweep retired it again");
	transport.release.resolve();
	assert.equal(await f.receiving.stop(), true);
	assert.equal(f.receiving.read().settled, false, "the failed revoke is never forgotten");
});

test("receiving transport stores report the original write refusal and rethrow it", async () => {
	const f = fixture();
	const { options } = await f.listening();
	const key = newKey();
	f.trust.allow(key);
	const accepted = options.acceptedPeers.get(key.keyId);
	const grant = options.grants.get(key.keyId);
	assert.ok(accepted && grant);
	f.trust.refused.add("accepted.set").add("grants.set");
	assert.throws(() => options.acceptedPeers.set(accepted), /accepted\.set/);
	assert.throws(() => options.grants.set(grant), /grants\.set/);
	assert.deepEqual(f.log, ["accepted.set", "refused:accepted.set", "grants.set", "refused:grants.set"]);
});
