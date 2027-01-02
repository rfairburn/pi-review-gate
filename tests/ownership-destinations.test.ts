/**
 * Owner tests for the outgoing side of one peer coordinator: attempts and retries,
 * borrowed connections, routed views, and retirement.
 *
 * Every client, channel, viewer, route, and timer is an in-process fake that the
 * test completes or fires itself. Nothing opens a socket, writes a file, or waits
 * for real time.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import { MAX_PEER_DESTINATIONS, routedPeerHostId } from "../src/session-host/peer-destination-id";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type OwnedPeerIdentity, type PeerKey } from "../src/session-host/network/identity";
import type { PeerAppOptions, PeerPairOptions, PeerPairResult } from "../src/session-host/network/peer-client";
import {
	PeerDestinations,
	type AutoRetryTimer,
	type DestinationLease,
	type DestinationView,
	type PeerDestinationsOptions,
} from "../src/session-host/network/peer-destinations";
import type { PeerDestination } from "../src/session-host/network/peer-preferences-store";
import { peerHandleFor } from "../src/session-host/network/peer-receiving";
import type { PeerRoute } from "../src/session-host/network/peer-routes";
import { peerError } from "../src/session-host/network/protocol";
import type {
	attachRosterBridgeViewer,
	RosterBridgeProjection,
	RosterBridgeViewer,
} from "../src/session-host/network/roster-bridge-client";
import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";

const DELAYS_MS = [10, 20, 40];
const LOST: PeerChannelClose = { code: 1006, reason: "" };

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

function newIdentity(): OwnedPeerIdentity {
	return {
		label: "viewer", certificatePem: "", privateKeyPem: "", key: newKey(), certificateDer: Buffer.alloc(0),
		notBefore: new Date(0), notAfter: new Date(1), keyType: "ECDSA-P256",
	};
}

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
	let accept: (value: T) => void = () => undefined;
	let refuse: (error: Error) => void = () => undefined;
	const promise = new Promise<T>((onAccept, onRefuse) => {
		accept = onAccept;
		refuse = onRefuse;
	});
	// A late completion may be released after its only reader stopped caring.
	promise.catch(() => undefined);
	return { promise, resolve: accept, reject: refuse };
}

const ROW: RemoteSessionMetadata = {
	id: "row-1", label: "session", workspace: "/work", lifecycle: "alive", hasLiveProcess: true, busy: false,
	pendingInput: false, inputSurface: true, activity: [], nativeSession: null, backgroundTasks: 0,
	backgroundShells: 0, activeTasks: 0, activeShells: 0,
};

const EMPTY: RosterBridgeProjection = {
	state: "empty", rows: [], hostRunId: null, revision: null, subscriptionId: null, nativeCliTargets: null, reason: null,
};

function current(hostRunId = "run-1", revision = 1): RosterBridgeProjection {
	return { state: "current", rows: [ROW], hostRunId, revision, subscriptionId: "sub-1", nativeCliTargets: null, reason: null };
}

function stale(reason: RosterBridgeProjection["reason"]): RosterBridgeProjection {
	return { ...current(), state: "stale", reason };
}

class FakeChannel implements PeerByteChannel {
	readonly label = null;
	readonly bufferedAmount = 0;
	closes = 0;
	refuseClose = false;
	readonly #ended = deferred<PeerChannelClose>();
	readonly closed = this.#ended.promise;

	constructor(readonly peerKey: PeerKey, readonly lane: PeerByteChannel["lane"], readonly log: string[]) {}

	async send(): Promise<void> {}

	async close(): Promise<void> {
		this.closes += 1;
		this.log.push("close");
		if (this.refuseClose) throw new Error("close");
		this.#ended.resolve({ code: 1000, reason: "" });
	}

	onMessage(): () => void {
		return () => undefined;
	}

	lose(info = LOST): void {
		this.#ended.resolve(info);
	}
}

type ViewerOptions = Parameters<typeof attachRosterBridgeViewer>[0];

/** The roster viewer of one channel; the test decides every projection it reports. */
class FakeViewer {
	readonly ready = deferred<void>();
	readonly hello = this.ready.promise;
	readonly subscribed = deferred<RosterBridgeProjection>();
	readonly resyncs: Deferred<RosterBridgeProjection>[] = [];
	readonly supportsHostObservation = true;
	projection = EMPTY;
	ownerRequestInFlight = false;
	stops = 0;
	refuseStop = false;

	constructor(readonly options: ViewerOptions, readonly log: string[]) {}

	get subscriptionId(): string | null {
		return this.projection.state === "current" ? this.projection.subscriptionId : null;
	}

	commit(projection: RosterBridgeProjection): void {
		this.projection = projection;
		this.options.onProjection?.(projection);
	}

	/** Accept the handshake and complete the first subscription. */
	async serve(projection = current()): Promise<void> {
		this.ready.resolve();
		this.commit(projection);
		this.subscribed.resolve(projection);
		await nextTurn();
	}

	subscribe(): Promise<RosterBridgeProjection> {
		return this.subscribed.promise;
	}

	resync(): Promise<RosterBridgeProjection> {
		const pending = deferred<RosterBridgeProjection>();
		this.resyncs.push(pending);
		return pending.promise;
	}

	async stop(): Promise<void> {
		this.stops += 1;
		this.log.push("stop");
		if (this.refuseStop) throw new Error("stop");
	}
}

type ClientOptions = Parameters<PeerDestinationsOptions["createClient"]>[0];

class FakeClient {
	readonly pairs: PeerPairOptions[] = [];
	readonly dials: PeerAppOptions[] = [];
	readonly paired = deferred<PeerPairResult>();
	readonly app = deferred<PeerByteChannel>();
	readonly content = deferred<PeerByteChannel>();
	disposals = 0;

	constructor(readonly options: ClientOptions, readonly key: PeerKey) {}

	pair(options: PeerPairOptions): Promise<PeerPairResult> {
		this.pairs.push(options);
		return this.paired.promise;
	}

	connectApp(options: PeerAppOptions): Promise<PeerByteChannel> {
		this.dials.push(options);
		return options.lane === "content" ? this.content.promise : this.app.promise;
	}

	dispose(): void {
		this.disposals += 1;
	}
}

class FakeRoute implements PeerRoute {
	readonly label = "routed";
	readonly opened: FakeChannel[] = [];

	constructor(readonly key: PeerKey, readonly via: PeerKey | null, readonly log: string[]) {}

	open(lane: PeerByteChannel["lane"]): PeerByteChannel {
		const channel = new FakeChannel(this.key, lane, this.log);
		this.opened.push(channel);
		this.log.push("open");
		return channel;
	}
}

interface FakeTimer extends AutoRetryTimer {
	readonly delayMs: number;
	readonly run: () => void;
	pending: boolean;
}

interface Connection {
	readonly client: FakeClient;
	readonly channel: FakeChannel;
	readonly viewer: FakeViewer;
}

/** The coordinator's side of every port, including its single re-entrant publication loop. */
class World {
	/** Everything ordered: publications, callbacks, retirements, and timers. */
	readonly log: string[] = [];
	readonly pins = new Map<string, PeerKey>();
	readonly clients: FakeClient[] = [];
	readonly viewers: FakeViewer[] = [];
	readonly timers: FakeTimer[] = [];
	readonly retirements: Promise<void>[] = [];
	readonly storageErrors: unknown[] = [];
	readonly contentLost: string[] = [];
	/** What each publication showed for every id it knows. */
	readonly published: { readonly routed: readonly string[]; readonly views: readonly DestinationView[] }[] = [];
	saved: PeerDestination[] = [];
	routes: PeerRoute[] = [];
	identity: OwnedPeerIdentity | null = newIdentity();
	newIdentity: () => Promise<OwnedPeerIdentity | null> = async () => null;
	auto = true;
	refuseSaves = false;
	onLost: () => void = () => undefined;
	#publishing = false;
	#again = false;
	readonly destinations: PeerDestinations;

	constructor() {
		const options: PeerDestinationsOptions = {
			saved: () => this.saved,
			updateSaved: (id, patch) => {
				if (this.refuseSaves) return false;
				this.saved = this.saved.map((entry) => entry.id === id ? { ...entry, ...patch } : entry);
				return true;
			},
			autoReconnect: () => this.auto,
			mayConnect: () => true,
			identity: () => this.identity,
			ensureIdentity: () => this.newIdentity(),
			remembered: (id) => ({
				read: () => this.pins.get(id) ?? null,
				write: (key) => {
					if (this.refuseSaves) throw new Error("pin");
					this.pins.set(id, key);
				},
				clear: () => void this.pins.delete(id),
			}),
			consents: { requestServerKey: async () => "accept", releaseAttempt: () => undefined },
			routes: () => this.routes,
			attachTransport: (channel) => channel,
			createClient: (clientOptions) => {
				const { identity } = this;
				if (identity === null) throw new Error("a client needs an identity");
				assert.equal(clientOptions.identity, identity);
				const client = new FakeClient(clientOptions, identity.key);
				this.clients.push(client);
				// Only the app lane is dialed here, and the owner reads just the byte channel.
				return client as unknown as ReturnType<PeerDestinationsOptions["createClient"]>;
			},
			attachViewer: (viewerOptions) => {
				const viewer = new FakeViewer(viewerOptions, this.log);
				this.viewers.push(viewer);
				return viewer as unknown as RosterBridgeViewer;
			},
			savedViewer: false,
			retryDelaysMs: DELAYS_MS,
			schedule: (run, delayMs) => {
				const timer: FakeTimer = { delayMs, run, pending: true, cancel: () => { timer.pending = false; } };
				this.timers.push(timer);
				this.log.push(`schedule:${delayMs}`);
				return timer;
			},
			storageRefused: (error) => this.storageErrors.push(error),
			trackRetirement: (retirement) => {
				this.log.push("retire");
				this.retirements.push(retirement);
			},
			trackWork: () => undefined,
			connectionLost: (id) => {
				this.log.push(`lost:${id}`);
				this.contentLost.push(id);
				this.onLost();
			},
			observationChanged: (id) => this.log.push(`observed:${id}`),
			attemptReleased: () => undefined,
			changed: () => this.publish(),
		};
		this.destinations = new PeerDestinations(options);
	}

	publish(): void {
		if (this.#publishing) {
			this.#again = true;
			return;
		}
		this.#publishing = true;
		do {
			this.#again = false;
			this.destinations.reconcileRoutes();
			this.log.push("publish");
			this.published.push({
				routed: this.destinations.routedViews().map((view) => view.id),
				views: this.saved.map((entry) => this.destinations.savedView(entry.id)),
			});
		} while (this.#again);
		this.#publishing = false;
	}

	/** Save one destination with connection history and, unless null, a remembered key. */
	save(id: string, key: PeerKey | null = newKey(), patch: Partial<PeerDestination> = {}): PeerKey | null {
		this.saved = [...this.saved, {
			id, label: id, host: "127.0.0.1", port: 4101, previouslyConnected: true, reconnectSuppressed: false, ...patch,
		}];
		if (key !== null) this.pins.set(id, key);
		return key;
	}

	route(key: PeerKey, via: PeerKey | null = null): FakeRoute {
		return new FakeRoute(key, via, this.log);
	}

	get client(): FakeClient {
		return this.clients.at(-1)!;
	}

	get viewer(): FakeViewer {
		return this.viewers.at(-1)!;
	}

	state(id: string): string {
		return this.destinations.savedView(id).state;
	}

	pending(): readonly number[] {
		return this.timers.filter((timer) => timer.pending).map((timer) => timer.delayMs);
	}

	/** Fire the one pending timer. */
	async fire(): Promise<void> {
		const pending = this.timers.filter((timer) => timer.pending);
		assert.equal(pending.length, 1, "exactly one timer is pending");
		pending[0]!.pending = false;
		pending[0]!.run();
		await nextTurn();
	}

	/** Complete the newest attempt up to a current roster. */
	async complete(client = this.client, key = newKey()): Promise<Connection> {
		client.paired.resolve({ ok: true, status: "accepted", httpStatus: 200, serverKey: key, wireError: null });
		const channel = new FakeChannel(key, "app", this.log);
		client.app.resolve(channel);
		await nextTurn();
		const viewer = this.viewer;
		await viewer.serve();
		return { client, channel, viewer };
	}

	async connect(id: string): Promise<Connection> {
		const connecting = this.destinations.connect(id);
		const connection = await this.complete(this.client, this.pins.get(id));
		await connecting;
		assert.equal(this.state(id), "connected");
		return connection;
	}

	borrow(id: string): DestinationLease {
		const lease = this.destinations.borrow(id);
		assert.ok(lease, "a connection is open");
		return lease;
	}

	async settled(): Promise<boolean> {
		await Promise.all(this.retirements);
		return this.destinations.read().settled;
	}
}

function observeEvents(t: TestContext, consume: (event: ObservedEvent) => void): void {
	t.after(observeApplicationEvents(consume));
}

// ------------------------------------------------------------------- attempts

test("automatic retry delays saturate and start over after a successful connection", async () => {
	const world = new World();
	const key = world.save("a")!;
	world.destinations.resume();
	for (const delay of [10, 20, 40, 40, 40]) {
		assert.deepEqual(world.pending(), [delay]);
		await world.fire();
		world.client.app.reject(peerError("APP_TIMEOUT"));
		await nextTurn();
	}
	await world.fire();
	const { channel } = await world.complete(world.client, key);
	assert.equal(world.state("a"), "connected");
	assert.deepEqual(world.pending(), []);

	channel.lose();
	await nextTurn();
	assert.equal(world.state("a"), "retrying");
	assert.deepEqual(world.pending(), [10]);
});

test("a terminal failure is reported and only an explicit Connect tries again", async () => {
	const world = new World();
	const key = world.save("a")!;
	world.destinations.resume();
	await world.fire();
	world.client.app.reject(peerError("APP_REFUSED", 403));
	await nextTurn();
	assert.equal(world.state("a"), "error");
	assert.deepEqual(world.pending(), []);

	world.destinations.resume();
	world.destinations.setAuto(true);
	assert.deepEqual(world.pending(), []);
	assert.equal(world.clients.length, 1);

	const denied = world.destinations.connect("a");
	world.client.paired.resolve({ ok: false, status: "denied", httpStatus: 403, serverKey: null, wireError: null });
	await denied;
	assert.equal(world.state("a"), "error");
	assert.deepEqual(world.pending(), []);

	const changed = world.destinations.connect("a");
	world.client.paired.reject(peerError("PEER_KEY_CHANGED"));
	await changed;
	assert.match(world.destinations.savedView("a").message ?? "", /host key changed/);
	assert.deepEqual(world.pending(), []);

	await world.connect("a");
	assert.deepEqual(world.pins.get("a"), key);
});

test("automatic attempts need history, a pin, an identity, and no suppression, and never pair or prompt", async () => {
	const world = new World();
	world.save("new", newKey(), { previouslyConnected: false });
	world.save("unpinned", null);
	world.save("suppressed", newKey(), { reconnectSuppressed: true });
	world.destinations.resume();
	assert.deepEqual(world.timers, []);

	const identity = world.identity;
	world.save("a");
	world.identity = null;
	world.destinations.resume();
	assert.deepEqual(world.timers, []);

	world.identity = identity;
	world.destinations.resume();
	await world.fire();
	assert.equal(world.clients.length, 1);
	assert.equal(world.client.pairs.length, 0);
	assert.equal(world.client.dials.length, 1);
	assert.equal(await world.client.options.onServerKey?.({} as never), "reject");
});

test("an explicit Connect overrides an automatic attempt, whose late connection publishes nothing", async () => {
	const world = new World();
	const key = world.save("a")!;
	world.destinations.resume();
	await world.fire();
	const automatic = world.client;

	const connecting = world.destinations.connect("a");
	const explicit = world.client;
	assert.notEqual(explicit, automatic);
	assert.equal(automatic.dials[0]!.signal?.aborted, true);
	assert.ok(automatic.disposals > 0);
	assert.equal(world.state("a"), "pairing");

	const before = world.published.length;
	const late = new FakeChannel(key, "app", world.log);
	automatic.app.resolve(late);
	await nextTurn();
	assert.equal(late.closes, 1);
	assert.equal(world.viewers.length, 0);
	assert.equal(world.published.length, before);
	assert.equal(world.state("a"), "pairing");

	// A second explicit attempt is ignored rather than interleaved.
	await world.destinations.connect("a");
	assert.equal(world.clients.length, 2);
	assert.equal(explicit.pairs.length, 1);

	const { channel } = await world.complete(explicit, key);
	await connecting;
	assert.equal(world.state("a"), "connected");
	assert.equal(channel.closes, 0);
});

test("a failure or a new identity that arrives after Disconnect changes nothing", async () => {
	const world = new World();
	world.save("a");
	const failing = world.destinations.connect("a");
	world.destinations.disconnect("a");
	const before = world.published.length;
	world.client.paired.reject(peerError("PEER_KEY_REJECTED"));
	await failing;
	assert.equal(world.published.length, before);
	assert.deepEqual(world.storageErrors, []);
	assert.equal(world.state("a"), "disconnected");

	world.identity = null;
	const created = deferred<OwnedPeerIdentity | null>();
	world.newIdentity = () => created.promise;
	const waiting = world.destinations.connect("a");
	world.destinations.disconnect("a");
	created.resolve(newIdentity());
	await waiting;
	assert.equal(world.clients.length, 1, "no client is created for the superseded attempt");
	assert.equal(world.state("a"), "disconnected");
});

test("turning Auto off ends waits and automatic attempts but no healthy connection", async () => {
	const world = new World();
	const key = world.save("a")!;
	world.save("b");
	await world.connect("a");
	world.destinations.resume();
	await world.fire();
	const automatic = world.client;

	world.auto = false;
	world.destinations.setAuto(false);
	assert.equal(automatic.dials[0]!.signal?.aborted, true);
	assert.equal(world.state("b"), "disconnected");
	assert.equal(world.state("a"), "connected");
	assert.deepEqual(world.borrow("a").peerKey, key);
	assert.deepEqual(world.pending(), []);
});

test("a storage repair cancels waits without recording a suppression", () => {
	const world = new World();
	world.save("a");
	world.destinations.resume();
	assert.deepEqual(world.pending(), [10]);
	world.destinations.cancelWaits();
	assert.deepEqual(world.pending(), []);
	assert.equal(world.state("a"), "disconnected");
	assert.equal(world.destinations.savedView("a").reconnectSuppressed, false);
	assert.deepEqual(world.destinations.read(), { quiescent: true, settled: true });
});

test("a Disconnect that cannot be saved still suppresses until an explicit Connect", async () => {
	const world = new World();
	world.save("a");
	await world.connect("a");
	world.refuseSaves = true;
	world.destinations.disconnect("a");
	assert.equal(world.saved[0]!.reconnectSuppressed, false, "the save was refused");
	assert.equal(world.destinations.savedView("a").reconnectSuppressed, true);

	world.destinations.resume();
	world.destinations.setAuto(true);
	assert.deepEqual(world.pending(), []);
	assert.equal(world.destinations.watchReconnect("a"), null);

	const { channel } = await world.connect("a");
	assert.equal(world.destinations.savedView("a").reconnectSuppressed, false);
	channel.lose();
	await nextTurn();
	assert.deepEqual(world.pending(), [10]);
});

test("a refused pin write is recorded with its original error", async () => {
	const world = new World();
	world.save("a", null);
	const connecting = world.destinations.connect("a");
	world.refuseSaves = true;
	assert.throws(() => world.client.options.remembered.write(newKey()), /^Error: pin$/);
	assert.match(String(world.storageErrors[0]), /pin/);
	world.client.paired.reject(peerError("TRUST_STORE_FAILED"));
	await connecting;
	assert.equal(world.state("a"), "error");
});

// --------------------------------------------------------------------- leases

test("a lease ends with its connection and a later connection never revives it", async () => {
	const world = new World();
	const key = world.save("a")!;
	const { channel } = await world.connect("a");
	const lost = world.borrow("a");
	assert.equal(lost.holds(), true);

	channel.lose();
	await nextTurn();
	assert.equal(lost.connected(), false);
	assert.equal(lost.holds(), false);
	assert.equal(world.destinations.borrow("a"), null);

	await world.fire();
	await world.complete(world.client, key);
	const replacement = world.borrow("a");
	assert.equal(replacement.holds(), true);
	assert.equal(lost.addressed(), true, "the id still names the same destination");
	assert.equal(lost.connected(), false);
	assert.equal(lost.holds(), false);

	world.destinations.retire("a");
	assert.equal(replacement.holds(), false);
	await world.connect("a");
	assert.equal(lost.holds(), false);
	assert.equal(replacement.holds(), false);
});

test("a lease fails once the remembered key changes or is gone", async () => {
	const world = new World();
	world.save("a");
	await world.connect("a");
	const lease = world.borrow("a");

	const repinned = newKey();
	world.pins.set("a", repinned);
	assert.equal(lease.keyRefusal(), "key-changed");
	assert.equal(lease.connected(), true);
	assert.equal(lease.holds(), false);
	world.pins.delete("a");
	assert.equal(lease.keyRefusal(), "key-unavailable");
	assert.equal(lease.holds(), false);

	world.pins.set("a", repinned);
	world.destinations.retire("a");
	await world.connect("a");
	assert.equal(world.borrow("a").holds(), true);
	assert.equal(lease.holds(), false);
});

test("a lease fails once this side's identity changes or is gone", async () => {
	const world = new World();
	world.save("a");
	await world.connect("a");
	const lease = world.borrow("a");

	const replaced = newIdentity();
	world.identity = replaced;
	assert.equal(lease.identityRefusal(), "identity-unavailable");
	assert.equal(lease.keyRefusal(), null);
	assert.equal(lease.holds(), false);
	world.identity = null;
	assert.equal(lease.holds(), false);

	world.identity = replaced;
	world.destinations.retire("a");
	await world.connect("a");
	assert.equal(world.borrow("a").holds(), true);
	assert.equal(lease.holds(), false);
});

test("a lease fails when another connection takes over its destination id", async () => {
	const world = new World();
	const key = world.save("a")!;
	const { viewer } = await world.connect("a");
	const direct = world.borrow("a");
	const route = world.route(key);
	world.routes = [route];

	viewer.commit(stale("owner-error"));
	assert.equal(route.opened.length, 1);
	assert.equal(direct.connected(), true);
	assert.equal(direct.addressed(), false);
	assert.equal(direct.holds(), false);
	assert.equal(direct.view().key, null, "a displaced connection vouches for nothing");

	await world.viewer.serve();
	const routed = world.borrow("a");
	assert.equal(routed.holds(), true);

	// The direct connection takes its id back, then a second routed view opens.
	viewer.commit(current());
	assert.equal(route.opened[0]!.closes, 1);
	assert.equal(routed.holds(), false);
	viewer.commit(stale("owner-error"));
	assert.equal(route.opened.length, 2);
	await world.viewer.serve();
	assert.equal(world.borrow("a").holds(), true);
	assert.equal(routed.holds(), false);
});

test("shutdown ends every lease before any connection is released", async () => {
	const world = new World();
	world.save("a");
	const { channel, viewer } = await world.connect("a");
	const lease = world.borrow("a");
	world.destinations.latchClosed();
	assert.equal(channel.closes, 0);
	assert.equal(lease.connected(), true);
	assert.equal(lease.holds(), false);

	const before = world.published.length;
	viewer.commit(current("run-2", 2));
	channel.lose();
	await world.destinations.connect("a");
	assert.equal(world.clients.length, 1);
	assert.equal(world.published.length, before);
	assert.deepEqual(world.pending(), []);
});

test("content opens on the borrowed connection without prompting, and never over a withdrawn route", async () => {
	const world = new World();
	const key = world.save("a")!;
	const { client } = await world.connect("a");
	const content = new FakeChannel(key, "content", world.log);
	client.content.resolve(content);
	const { signal } = new AbortController();
	assert.equal(await world.borrow("a").openContent(signal), content);
	const dial = client.dials.at(-1)!;
	assert.equal(dial.lane, "content");
	assert.equal(dial.signal, signal);
	assert.equal(await dial.approveServerKey?.({} as never), "reject");

	const other = newKey();
	const route = world.route(other);
	world.routes = [route];
	world.publish();
	const lease = world.borrow(routedPeerHostId(peerHandleFor(other.keyId)));
	assert.equal(lease.openContent(signal), route.opened.at(-1), "a route opens synchronously");
	world.routes = [];
	assert.throws(() => lease.openContent(signal), { code: "APP_REFUSED" });
	assert.equal(route.opened.length, 2);
});

// ------------------------------------------------------------ reconnect watch

test("a reconnect watch follows one pending attempt to the connection it opens", async () => {
	const world = new World();
	const key = world.save("a")!;
	assert.equal(world.destinations.watchReconnect("a"), null, "nothing is reconnecting");
	world.destinations.resume();
	const watch = world.destinations.watchReconnect("a")!;
	assert.equal(watch.status(), "waiting");
	assert.equal(watch.lease(), null);
	await world.fire();
	assert.equal(watch.status(), "waiting");
	assert.equal(watch.lease(), null);
	await world.complete(world.client, key);
	assert.equal(watch.status(), "waiting");
	assert.equal(watch.observation().hostRunId, "run-1");
	assert.equal(watch.lease()?.holds(), true);
	assert.equal(world.destinations.watchReconnect("a"), null, "a connected destination has nothing to wait for");
});

test("a reconnect watch ends with its failed attempt and never adopts the next one", async () => {
	const world = new World();
	const key = world.save("a")!;
	world.destinations.resume();
	const pending = world.destinations.watchReconnect("a")!;
	await world.fire();
	const inFlight = world.destinations.watchReconnect("a")!;
	world.client.app.reject(peerError("APP_TIMEOUT"));
	await nextTurn();
	assert.deepEqual(world.pending(), [20]);
	assert.deepEqual([pending.status(), inFlight.status()], ["over", "over"]);

	await world.fire();
	await world.complete(world.client, key);
	assert.equal(world.borrow("a").holds(), true);
	assert.deepEqual([pending.status(), inFlight.status()], ["over", "over"]);
	assert.deepEqual([pending.lease(), inFlight.lease()], [null, null]);
});

test("a reconnect watch ends when the endpoint, the key, or the intent changes", async () => {
	const changes: Record<string, (world: World) => void> = {
		endpoint: (world) => { world.saved = world.saved.map((entry) => ({ ...entry, port: 4102 })); },
		key: (world) => { world.pins.set("a", newKey()); },
		removed: (world) => { world.saved = []; },
		auto: (world) => { world.auto = false; },
		rescheduled: (world) => {
			world.auto = false;
			world.destinations.setAuto(false);
			world.auto = true;
			world.destinations.setAuto(true);
			assert.deepEqual(world.pending(), [10]);
		},
		disconnect: (world) => world.destinations.disconnect("a"),
		explicit: (world) => void world.destinations.connect("a"),
		closed: (world) => world.destinations.latchClosed(),
	};
	for (const [name, change] of Object.entries(changes)) {
		const world = new World();
		world.save("a");
		world.destinations.resume();
		const watch = world.destinations.watchReconnect("a")!;
		change(world);
		assert.equal(watch.status(), "over", name);
	}
});

// --------------------------------------------------------------------- routes

test("a route serves a saved owner only while its own connection shows no current roster", async () => {
	const world = new World();
	const key = world.save("a")!;
	const route = world.route(key);
	world.routes = [route];
	world.publish();
	assert.equal(world.destinations.hasRoute("a"), true, "the saved id is kept");
	await world.viewer.serve();
	assert.equal(world.destinations.ownerView("a")?.roster.state, "current");
	assert.equal(world.state("a"), "disconnected", "the saved view stays separate");

	const { channel } = await world.connect("a");
	assert.equal(world.destinations.hasRoute("a"), false);
	assert.equal(route.opened[0]!.closes, 1);
	assert.equal(channel.closes, 0);
	world.publish();
	assert.equal(route.opened.length, 1, "a current direct roster is never shown over a route as well");
});

test("a route that fails before its first roster backs off and never displaces a working one", async () => {
	const world = new World();
	const owner = newKey();
	const id = routedPeerHostId(peerHandleFor(owner.keyId));
	const direct = world.route(owner);
	const relayed = world.route(owner, newKey());
	world.routes = [relayed, direct];
	world.publish();
	assert.deepEqual([direct.opened.length, relayed.opened.length], [1, 0], "a direct reverse route is preferred");

	direct.opened[0]!.lose();
	await nextTurn();
	assert.deepEqual(world.pending(), [10]);
	assert.deepEqual([direct.opened.length, relayed.opened.length], [1, 1]);
	await world.viewer.serve();
	assert.equal(world.destinations.ownerView(id)?.roster.state, "current");

	// The failed route may be tried again now, but the relay already works.
	await world.fire();
	assert.deepEqual([direct.opened.length, relayed.opened.length], [1, 1]);
	assert.equal(relayed.opened[0]!.closes, 0);

	// Once the relay is withdrawn, the direct route is the only one left.
	world.routes = [direct];
	world.publish();
	assert.equal(relayed.opened[0]!.closes, 1);
	assert.equal(direct.opened.length, 2);
});

test("unsaved routes only fill the destination slots that are left", () => {
	const world = new World();
	for (let index = 0; index < MAX_PEER_DESTINATIONS - 1; index++) world.save(`saved-${index}`, null);
	const savedOwner = newKey();
	world.pins.set("saved-0", savedOwner);
	const offered = [newKey(), newKey()].map((key) => world.route(key));
	world.routes = [...offered, world.route(savedOwner), world.route(world.identity!.key)];
	world.publish();
	const first = routedPeerHostId(peerHandleFor(offered[0]!.key.keyId));
	assert.deepEqual(world.destinations.routedViews().map((view) => view.id), [first, "saved-0"]);

	world.save("last", null);
	world.publish();
	assert.deepEqual(world.destinations.routedViews().map((view) => view.id), ["saved-0"]);
	assert.equal(offered[0]!.opened[0]!.closes, 1);
});

test("one interruption spans a move from a direct connection to a route", async (t) => {
	const events: ObservedEvent[] = [];
	observeEvents(t, (event) => events.push(event));
	const world = new World();
	const key = world.save("a")!;
	const { channel } = await world.connect("a");
	channel.lose();
	await nextTurn();
	world.routes = [world.route(key, newKey())];
	world.publish();
	await world.viewer.serve();
	const lost = events.filter((event) => event.event === "network.stale");
	const recovered = events.filter((event) => event.event === "network.recovery" && event.outcome === "recovered");
	assert.equal(lost.length, 1);
	assert.equal(recovered.length, 1);
	assert.ok(lost[0]!.correlationId);
	assert.equal(recovered[0]!.correlationId, lost[0]!.correlationId);
	assert.ok(recovered[0]!.relayId);
});

// -------------------------------------------------------------------- rosters

test("a roster that goes stale on an open channel is refreshed, but not after a refused grant", async () => {
	const world = new World();
	world.save("a");
	const { viewer } = await world.connect("a");
	viewer.commit(stale("owner-error"));
	assert.equal(world.destinations.ownerView("a")?.roster.state, "stale");
	viewer.ownerRequestInFlight = true;
	await world.fire();
	assert.equal(viewer.resyncs.length, 0, "an outstanding owner request is not cut off");
	assert.deepEqual(world.pending(), [10], "waiting for it is not an attempt");
	viewer.ownerRequestInFlight = false;
	await world.fire();
	viewer.resyncs[0]!.reject(new Error("resync"));
	await nextTurn();
	assert.deepEqual(world.pending(), [20]);

	viewer.commit(current("run-2", 2));
	assert.deepEqual(world.pending(), []);
	viewer.commit(stale("authorization-refused"));
	assert.deepEqual(world.pending(), []);
});

test("a native target refresh shares one resync and reports only what was committed", async () => {
	const world = new World();
	world.save("a");
	assert.deepEqual(await world.destinations.refreshNativeTargets(7), { kind: "not-sent", reason: "invalid-request" });
	assert.deepEqual(await world.destinations.refreshNativeTargets("a"), { kind: "not-sent", reason: "target-unavailable" });
	const { viewer } = await world.connect("a");
	viewer.ownerRequestInFlight = true;
	assert.deepEqual(await world.destinations.refreshNativeTargets("a"), { kind: "not-sent", reason: "busy" });
	viewer.ownerRequestInFlight = false;

	const both = [world.destinations.refreshNativeTargets("a"), world.destinations.refreshNativeTargets("a")];
	await nextTurn();
	assert.equal(viewer.resyncs.length, 1);
	viewer.commit(current("run-2", 2));
	viewer.resyncs[0]!.resolve(viewer.projection);
	assert.deepEqual(await Promise.all(both), Array(2).fill({ kind: "refreshed", hostRunId: "run-2" }));

	// An owner error that lands before the answer is read stays what is published.
	const overtaken = world.destinations.refreshNativeTargets("a");
	await nextTurn();
	viewer.commit(stale("owner-error"));
	viewer.resyncs[1]!.resolve(current("run-2", 2));
	assert.deepEqual(await overtaken, { kind: "failed" });
	assert.equal(world.destinations.ownerView("a")?.roster.state, "stale");
});

// ----------------------------------------------------------------- retirement

test("a retirement that cannot be confirmed is never forgotten", async () => {
	const failures: Record<string, (connection: Connection) => void> = {
		viewer: ({ viewer }) => { viewer.refuseStop = true; },
		channel: ({ channel }) => { channel.refuseClose = true; },
		client: ({ client }) => { client.dispose = () => { throw new Error("dispose"); }; },
	};
	for (const [name, fail] of Object.entries(failures)) {
		const world = new World();
		world.save("a");
		fail(await world.connect("a"));
		world.destinations.disconnect("a");
		assert.equal(await world.settled(), false, name);

		await world.connect("a");
		world.destinations.disconnect("a");
		assert.equal(await world.settled(), false, `${name}: a clean retirement does not clear it`);
		assert.equal(world.destinations.read().quiescent, false, name);
	}
});

test("a confirmed retirement settles, and a live connection or attempt is not quiescent", async () => {
	const world = new World();
	world.save("a");
	assert.deepEqual(world.destinations.read(), { quiescent: true, settled: true });
	const connecting = world.destinations.connect("a");
	assert.equal(world.destinations.read().quiescent, false);
	await world.complete(world.client, world.pins.get("a"));
	await connecting;
	assert.deepEqual(world.destinations.read(), { quiescent: false, settled: false });
	world.destinations.disconnect("a");
	assert.equal(await world.settled(), true);
	assert.equal(world.destinations.read().quiescent, true);
});

// ------------------------------------------------------------------ orderings

test("loss: log, advance, mark stale, notify, retire, publish, then schedule", async (t) => {
	const world = new World();
	world.save("a");
	const { channel } = await world.connect("a");
	const lease = world.borrow("a");
	const atNotice: unknown[] = [];
	world.onLost = () => atNotice.push(lease.connected(), lease.observation().state, world.destinations.read().settled);
	world.log.length = 0;
	observeEvents(t, (event) => world.log.push(`${event.event}:${event.outcome ?? event.current}`));
	channel.lose();
	await nextTurn();
	assert.deepEqual(world.log, [
		"network.connection:disconnected", "network.stale:stale", "lost:a",
		"stop", "close", "retire", "publish",
		"network.recovery:deferred", "schedule:10", "publish",
	]);
	assert.deepEqual(atNotice, [false, "stale", false], "the lease ended before the notice, the connection after it");
	assert.equal(world.published.at(-2)!.views[0]!.state, "disconnected");
	assert.equal(world.published.at(-1)!.views[0]!.state, "retrying");
});

test("projection: the roster is committed and published before content is reconciled", async () => {
	const world = new World();
	world.save("a");
	const { viewer } = await world.connect("a");
	world.log.length = 0;
	viewer.commit(current("run-2", 2));
	assert.deepEqual(world.log, ["publish", "observed:a"]);
	assert.equal(world.published.at(-1)!.views[0]!.roster.hostRunId, "run-2");
});

test("emission: the first publication after a change already shows the reconciled routes", async () => {
	const world = new World();
	const key = world.save("a")!;
	const { viewer } = await world.connect("a");
	world.routes = [world.route(key)];
	world.log.length = 0;
	const before = world.published.length;
	viewer.commit(stale("owner-error"));
	assert.ok(world.log.indexOf("open") < world.log.indexOf("publish"));
	assert.deepEqual(world.published[before]!.routed, ["a"]);
});

test("remove: retiring the direct connection can open a route for the same id", async () => {
	const world = new World();
	const key = world.save("a")!;
	await world.connect("a");
	world.routes = [world.route(key)];
	world.publish();
	assert.equal(world.destinations.hasRoute("a"), false);
	world.destinations.retire("a");
	assert.equal(world.destinations.hasRoute("a"), true, "so the answer must be read after the retirement");

	// With a route serving the id, retiring the saved connection leaves its content alone.
	world.contentLost.length = 0;
	world.destinations.retire("a");
	assert.deepEqual(world.contentLost, []);
});

test("shutdown: routed views are released first, direct ones on stop, and a second stop adds nothing", async () => {
	const world = new World();
	world.save("a");
	const { channel } = await world.connect("a");
	const route = world.route(newKey());
	world.routes = [route];
	world.publish();
	world.destinations.latchClosed();

	world.destinations.releaseRoutes();
	assert.deepEqual(world.destinations.routedViews(), []);
	assert.deepEqual([route.opened[0]!.closes, channel.closes], [1, 0]);
	world.destinations.stop();
	world.destinations.stop();
	assert.deepEqual([route.opened[0]!.closes, channel.closes], [1, 1]);
	assert.equal(await world.settled(), true);
	assert.deepEqual(world.pending(), []);
});

test("busy creates: a refresh is still visible after its connection was lost", async () => {
	const world = new World();
	world.save("a");
	const { channel, viewer } = await world.connect("a");
	const refresh = world.destinations.refreshNativeTargets("a");
	assert.equal(world.destinations.ownerView("a")?.refreshing, true);
	channel.lose();
	await nextTurn();
	assert.equal(world.destinations.borrow("a"), null);
	assert.equal(world.destinations.ownerView("a")?.refreshing, true, "so it must be read before borrowing");
	viewer.resyncs[0]!.reject(new Error("closed"));
	assert.deepEqual(await refresh, { kind: "failed" });
	assert.equal(world.destinations.ownerView("a")?.refreshing, false);
});

// ------------------------------------------------------------------ structure

const SOURCES = join(__dirname, "..", "..", "src", "session-host", "network");
const COORDINATOR = join(SOURCES, "peer-coordinator.ts");

test("the coordinator holds no destination runtime, retry timer, or destination epoch", () => {
	const source = readFileSync(COORDINATOR, "utf8");
	assert.doesNotMatch(source, /\bDestinationRuntime\b|\bretryTimer\b|\bdestinationEpoch\b|\bruntime\.epoch\b/);
	const owner = readFileSync(join(SOURCES, "peer-destinations.ts"), "utf8");
	assert.doesNotMatch(owner, /from "\.\/peer-coordinator"/);
});

test("the coordinator keeps the call orders that only it can enforce", () => {
	const source = readFileSync(COORDINATOR, "utf8");
	const ordered = (...steps: readonly RegExp[]): void => {
		let from = 0;
		for (const step of steps) {
			const at = source.slice(from).search(step);
			assert.notEqual(at, -1, `${step} follows the step before it`);
			from += at + 1;
		}
	};
	assert.match(source, /#destinations\.reconcileRoutes\(\);\s+this\.#snapshot = this\.#buildSnapshot\(/);
	assert.match(source, /#destinations\.retire\(hostId\);\s+(?:\/\/.*\s+)*if \(!this\.#destinations\.hasRoute\(hostId\)\)/);
	ordered(/#destinations\.releaseRoutes\(\)/, /#routes\?\.close\(\)/, /#destinations\.stop\(\)/, /#destinations\.stop\(\)/);
	// Every create lane takes the requester's one admission path.
	const requester = readFileSync(join(SOURCES, "peer-requester-operations.ts"), "utf8");
	const creates = requester.match(/\)\?\.refreshing\) return BUSY;[\s\S]{0,600}?#destinations\.borrow\(/g);
	assert.equal(creates?.length, 1);
	assert.equal(requester.match(/\.refreshing\b/g)?.length, 1);
});
