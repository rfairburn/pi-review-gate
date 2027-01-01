/**
 * Owner tests for the one selected outgoing content stream: selection, attempts,
 * publication, native input and copy, and confirmed local retirement.
 *
 * The borrowed connection, its channels, and the viewer endpoint are in-process fakes
 * that each test completes or fails itself. Nothing opens a socket, writes a file, or
 * waits for real time.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type PeerKey } from "../src/session-host/network/identity";
import type {
	PeerContentObservation,
	PeerContentReason,
	PeerContentTarget,
	PeerNativeCopyReceipt,
	PeerNativeInputRequest,
	PeerNativeInputTarget,
} from "../src/session-host/network/peer-content";
import { PeerContentStream, type PeerContentStreamOptions } from "../src/session-host/network/peer-content-stream";
import { createPeerCoordinator } from "../src/session-host/network/peer-coordinator";
import { createFakeInventory, createOwnedAgentDir } from "./session-host-network-peer-coordinator-helpers";
import type { DestinationLease, RosterObservation } from "../src/session-host/network/peer-destinations";
import { peerError } from "../src/session-host/network/protocol";
import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import {
	SessionContentViewerError,
	type NativeInputSendResult,
	type SessionContentViewer,
	type SessionContentViewerErrorCode,
	type SessionContentViewerInputRequest,
	type SessionContentViewerOptions,
} from "../src/session-host/network/session-content-client";
import {
	DEFAULT_SESSION_CONTENT_BOUNDS,
	type NativeIoCompletedCopy,
	type NativeIoSource,
	type SessionContentSnapshot,
} from "../src/session-host/network/session-content-protocol";
import type { TerminalInputModes } from "../src/session-host/terminal-surface";

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

const OWNER_KEY = newKey();
const OTHER_KEY = newKey();

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let accept: (value: T) => void = () => undefined;
	let refuse: (error: unknown) => void = () => undefined;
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

const MODES: TerminalInputModes = {
	kittyFlags: 0, applicationCursorKeys: false, applicationKeypad: false, bracketedPaste: false,
	mouseTracking: "none", modifyOtherKeys: 0, mouseEncoding: "default",
};

function rosterOf(hostRunId: string, ...ids: readonly string[]): RosterObservation {
	return { state: "current", rows: ids.map((id) => ({ ...ROW, id })), hostRunId, nativeCliTargets: null };
}

function target(patch: Partial<PeerContentTarget> = {}): PeerContentTarget {
	return { hostId: "a", hostRunId: "run-1", rowId: "row-1", selectionGeneration: 1, cols: 80, rows: 24, ...patch };
}

function sourceOf(token: string): NativeIoSource {
	return {
		hostRunId: "run-1", sessionId: "row-1", nativeSession: { sessionId: "conversation", epoch: 1 },
		geometry: { cols: 80, rows: 24, revision: 1 }, viewerRevision: 1, sourceToken: token,
	};
}

class FakeChannel implements PeerByteChannel {
	readonly label = null;
	readonly bufferedAmount = 0;
	readonly closed = new Promise<PeerChannelClose>(() => undefined);
	/** Settles every close; a test may hold or reject it. */
	readonly closing = deferred<void>();
	closes = 0;

	constructor(
		readonly peerKey: PeerKey = OWNER_KEY,
		readonly lane: PeerByteChannel["lane"] = "content",
		held = false,
	) {
		if (!held) this.closing.resolve();
	}

	async send(): Promise<void> {}

	close(): Promise<void> {
		this.closes += 1;
		return this.closing.promise;
	}

	onMessage(): () => void {
		return () => undefined;
	}
}

/** The viewer endpoint of one channel. Like the real one, `stop` clears its view synchronously. */
class FakeViewer implements SessionContentViewer {
	readonly acknowledged = deferred<void>();
	readonly ready = this.acknowledged.promise;
	readonly ended = deferred<void>();
	readonly closed = this.ended.promise;
	readonly stopping = deferred<void>();
	readonly resizes: (readonly [number, number])[] = [];
	readonly sent: SessionContentViewerInputRequest[] = [];
	source: NativeIoSource | undefined;
	send: () => Promise<NativeInputSendResult> = async () => ({ status: "submitted" });
	resizeError: Error | null = null;
	stops = 0;

	constructor(readonly options: SessionContentViewerOptions, readonly subscriptionId: string, held: boolean) {
		if (!held) this.stopping.resolve();
	}

	readSnapshot(): SessionContentSnapshot | undefined {
		return undefined;
	}

	readNativeInputSource(): NativeIoSource | undefined {
		return this.source;
	}

	sendInput(request: SessionContentViewerInputRequest): Promise<NativeInputSendResult> {
		this.sent.push(request);
		return this.send();
	}

	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
		if (this.resizeError !== null) throw this.resizeError;
	}

	stop(): Promise<void> {
		this.stops += 1;
		this.emit(undefined);
		this.fail("stopped");
		return this.stopping.promise;
	}

	emit(snapshot: SessionContentSnapshot | undefined): void {
		this.options.onSnapshot?.(snapshot);
	}

	fail(code: SessionContentViewerErrorCode): void {
		this.acknowledged.reject(new SessionContentViewerError(code));
	}

	/** Publish one complete viewport, optionally naming a native input source. */
	show(patch: {
		readonly hostRunId?: string;
		readonly sequence?: number;
		readonly token?: string;
		readonly inputModes?: TerminalInputModes;
	} = {}): SessionContentSnapshot {
		const inputSource = patch.token === undefined ? null : sourceOf(patch.token);
		if (inputSource !== null) this.source = inputSource;
		const snapshot: SessionContentSnapshot = {
			meta: {
				subscriptionId: this.subscriptionId, transferId: "transfer", hostRunId: patch.hostRunId ?? "run-1",
				sessionId: this.options.sessionId, nativeSession: null, sequence: patch.sequence ?? 1,
				geometry: { cols: 80, rows: 24, revision: 1 }, inputModes: patch.inputModes ?? MODES, inputSource,
				byteLength: 1, chunkCount: 1,
			},
			frame: { cols: 80, rows: 24, lines: [], cursor: { column: 0, row: 0, visible: true } },
		};
		this.emit(snapshot);
		return snapshot;
	}
}

/** One borrowed connection. The test decides what it shows and when its channels open. */
class Connection {
	readonly opens: { readonly signal: AbortSignal; readonly channel: Deferred<PeerByteChannel> }[] = [];
	roster = rosterOf("run-1", "row-1", "row-2");
	addressed = true;
	connected = true;
	key: "key-unavailable" | "key-changed" | null = null;
	identity: "identity-unavailable" | null = null;
	/** Answer an open in the same turn, as a routed connection does. */
	immediate: (() => PeerByteChannel) | null = null;
	readonly lease: DestinationLease = {
		viewer: null,
		peerKey: OWNER_KEY,
		view: () => assert.fail("the stream reads only the observation"),
		observation: () => this.roster,
		addressed: () => this.addressed,
		connected: () => this.connected,
		keyRefusal: () => this.key,
		identityRefusal: () => this.identity,
		holds: () => assert.fail("owner requests use holds, not the content stream"),
		openContent: (signal) => {
			const channel = deferred<PeerByteChannel>();
			this.opens.push({ signal, channel });
			return this.immediate === null ? channel.promise : this.immediate();
		},
	};
}

type NativeIo = NonNullable<PeerContentStreamOptions["nativeIo"]>;

class World {
	readonly connections = new Map<string, Connection>([["a", new Connection()]]);
	readonly viewers: FakeViewer[] = [];
	readonly published: PeerContentObservation[] = [];
	readonly tracked: Promise<void>[] = [];
	inputEnabled = true;
	/** New viewers keep their `stop` pending until the test settles it. */
	holdStops = false;
	refuseAttach = false;
	onChange: (observation: PeerContentObservation) => void = () => undefined;
	readonly stream: PeerContentStream;

	constructor(patch: Partial<PeerContentStreamOptions> = {}) {
		this.stream = new PeerContentStream({
			// A connection that closed is no longer borrowed, though a lease on it survives.
			borrow: (id) => {
				const connection = this.connections.get(id);
				return connection?.connected === true ? connection.lease : null;
			},
			attachViewer: (options) => {
				if (this.refuseAttach) throw new Error("attach");
				const viewer = new FakeViewer(options, `sub-${this.viewers.length + 1}`, this.holdStops);
				this.viewers.push(viewer);
				return viewer;
			},
			viewerInputEnabled: () => this.inputEnabled,
			trackWork: (work) => this.tracked.push(work),
			changed: (observation) => {
				this.published.push(observation);
				this.onChange(observation);
			},
			...patch,
		});
	}

	get a(): Connection {
		return this.connections.get("a")!;
	}

	get viewer(): FakeViewer {
		return this.viewers.at(-1)!;
	}

	get shown(): string {
		const { state, reason } = this.stream.controller.readContent();
		return reason === null ? state : `${state}:${reason}`;
	}

	select(patch: Partial<PeerContentTarget> = {}): void {
		this.stream.controller.selectContent(target(patch));
	}

	/** Complete the newest open of one connection. */
	async opened(channel = new FakeChannel(), connection = this.a): Promise<FakeChannel> {
		connection.opens.at(-1)!.channel.resolve(channel);
		await nextTurn();
		return channel;
	}

	/** Select, open, acknowledge, and publish one complete view. */
	async streaming(patch: Partial<PeerContentTarget> = {}, token?: string): Promise<FakeViewer> {
		this.select(patch);
		await nextTurn();
		await this.opened();
		const { viewer } = this;
		viewer.acknowledged.resolve();
		await nextTurn();
		viewer.show(token === undefined ? {} : { token });
		assert.equal(this.shown, "current");
		return viewer;
	}
}

// ---------------------------------------------------------------- selection

test("the coordinator reads the current display observer on each publication", async (t) => {
	const { agentDir } = createOwnedAgentDir(t);
	const seen: number[] = [];
	let generation = 0;
	const coordinator = createPeerCoordinator({
		agentDir,
		inventory: createFakeInventory(),
		onChange: () => undefined,
		onIncomingConsentArrival: () => undefined,
		get onContentChange() {
			const current = generation;
			return () => { seen.push(current); };
		},
	});
	try {
		generation = 1;
		coordinator.content.selectContent(null);
		generation = 2;
		coordinator.content.selectContent(null);
		assert.deepEqual(seen, [1, 2]);
	} finally {
		await coordinator.close();
	}
});

test("a selection is inert until made, opens in the same call, and is current only with a complete view", async () => {
	const world = new World();
	assert.equal(world.shown, "none");
	assert.deepEqual(world.stream.read(), { quiescent: true, settled: true });

	world.select();
	assert.equal(world.a.opens.length, 1, "the open starts before the selecting call returns");
	assert.equal(world.shown, "connecting");
	assert.equal(world.stream.read().quiescent, false);
	await world.opened();
	const { options } = world.viewer;
	assert.deepEqual([options.hostRunId, options.sessionId, options.cols, options.rows], ["run-1", "row-1", 80, 24]);
	assert.equal("nativeIo" in options, false, "display only offers no native capability");

	world.viewer.acknowledged.resolve();
	await nextTurn();
	assert.equal(world.shown, "connecting", "an acknowledgement is not a view");
	const snapshot = world.viewer.show();
	const observation = world.stream.controller.readContent();
	assert.equal(observation.state, "current");
	assert.equal(observation.view?.snapshot, snapshot, "the endpoint's own viewport is handed over unchanged");
	assert.ok(Object.isFrozen(observation) && Object.isFrozen(observation.target) && Object.isFrozen(observation.view));
});

test("an identical or older selection changes nothing and is never a disguised retry", async () => {
	const world = new World();
	const viewer = await world.streaming({ selectionGeneration: 5 });
	const before = world.published.length;
	world.select({ selectionGeneration: 5 });
	world.select({ selectionGeneration: 4, rowId: "row-2" });
	assert.equal(world.published.length, before);
	assert.equal(viewer.stops, 0);

	viewer.emit(undefined);
	assert.equal(world.shown, "unavailable:content-lost");
	world.select({ selectionGeneration: 5 });
	await nextTurn();
	assert.equal(world.a.opens.length, 1, "the same target does not retry a spent attempt");
	world.select({ selectionGeneration: 6 });
	await nextTurn();
	assert.equal(world.a.opens.length, 2);
});

test("an unusable selection ends the stream and is refused whole", async () => {
	const unusable: readonly Partial<Record<keyof PeerContentTarget, unknown>>[] = [
		{ hostId: "" }, { hostRunId: 1 }, { rowId: "" }, { selectionGeneration: -1 }, { selectionGeneration: 1.5 },
		{ cols: 0 }, { rows: "24" }, { cols: DEFAULT_SESSION_CONTENT_BOUNDS.maxCols + 1 },
	];
	for (const patch of unusable) {
		const world = new World();
		const viewer = await world.streaming();
		world.stream.controller.selectContent({ ...target({ selectionGeneration: 2 }), ...patch } as PeerContentTarget);
		const { target: kept, view, reason } = world.stream.controller.readContent();
		assert.deepEqual([kept, view, reason], [null, undefined, "invalid-selection"]);
		assert.equal(viewer.stops, 1);
		assert.equal(world.a.opens.length, 1);
	}
});

test("only the newest viewport of the selected generation is used, before and after attaching", async () => {
	const world = new World();
	const resize = (cols: number, rows: number, selectionGeneration = 1): void => (
		world.stream.controller.updateContentViewport({ selectionGeneration, cols, rows })
	);
	resize(10, 10);
	world.select();
	resize(90, 30);
	resize(100, 40);
	resize(70, 20, 2);
	resize(0, 20);
	await world.opened();
	assert.deepEqual([world.viewer.options.cols, world.viewer.options.rows], [100, 40]);

	const before = world.published.length;
	resize(100, 40);
	assert.equal(world.published.length, before, "an unchanged size is not republished");
	world.viewer.resizeError = new Error("retired");
	resize(110, 50);
	assert.deepEqual(world.viewer.resizes, [[110, 50]]);
	assert.equal(world.published.length, before + 1);
	assert.equal(world.stream.controller.readContent().target?.cols, 110);
});

test("a throwing observer is contained", async () => {
	const world = new World();
	world.onChange = () => { throw new Error("observer"); };
	await world.streaming();
	assert.deepEqual(world.stream.read(), { quiescent: false, settled: false });
});

// -------------------------------------------------------------- supersession

test("a burst during one open aborts it, closes its late channel, and then opens only the newest target", async () => {
	const world = new World();
	world.select();
	for (let generation = 2; generation <= 20; generation += 1) {
		world.select({ selectionGeneration: generation, rowId: generation % 2 === 0 ? "row-2" : "row-1" });
	}
	assert.equal(world.a.opens.length, 1);
	assert.equal(world.a.opens[0]!.signal.aborted, true);

	const late = await world.opened(new FakeChannel(OWNER_KEY, "content", true));
	assert.equal(late.closes, 1);
	assert.equal(world.viewers.length, 0);
	assert.equal(world.a.opens.length, 1, "the abandoned channel is still owned work");
	late.closing.resolve();
	await nextTurn();
	assert.equal(world.a.opens.length, 2);
	await world.opened();
	assert.equal(world.viewers.length, 1);
	assert.equal(world.viewer.options.sessionId, "row-2");
	assert.equal(world.shown, "connecting");
});

test("a replaced endpoint is released at once and joined before the replacement opens", async () => {
	const world = new World();
	world.holdStops = true;
	const first = await world.streaming();
	world.select({ selectionGeneration: 2, rowId: "row-2" });
	assert.equal(first.stops, 1, "released before the selecting call returns");
	assert.equal(world.stream.controller.readContent().view, undefined);
	first.show();
	assert.equal(world.shown, "connecting", "a late viewport cannot publish");

	// Superseded again while joining: only the newest intent is consumed afterwards.
	world.select({ selectionGeneration: 3 });
	await nextTurn();
	assert.equal(world.a.opens.length, 1);
	assert.deepEqual(world.stream.read(), { quiescent: false, settled: true });
	first.stopping.resolve();
	await nextTurn();
	assert.equal(world.a.opens.length, 2);
	await world.opened();
	assert.equal(world.viewer.options.sessionId, "row-1");
});

test("selecting nothing during an open leaves no stream behind", async () => {
	const world = new World();
	world.select();
	world.stream.controller.selectContent(null);
	assert.equal(world.shown, "none");
	const late = await world.opened();
	assert.equal(late.closes, 1);
	assert.equal(world.viewers.length, 0);
	assert.equal(world.shown, "none");
	assert.deepEqual(world.stream.read(), { quiescent: true, settled: true });
});

// -------------------------------------------------- refusals and spent attempts

test("a target refused before any channel opens completes once its roster allows it", async () => {
	const refusals: readonly (readonly [PeerContentReason, (world: World) => void, (world: World) => void])[] = [
		["destination-unavailable", (w) => void w.connections.delete("a"), (w) => void w.connections.set("a", new Connection())],
		["roster-unavailable", (w) => { w.a.roster = { ...w.a.roster, state: "stale" }; }, (w) => { w.a.roster = rosterOf("run-1", "row-1"); }],
		["run-changed", (w) => { w.a.roster = rosterOf("run-2", "row-1"); }, (w) => { w.a.roster = rosterOf("run-1", "row-1"); }],
		["row-unavailable", (w) => { w.a.roster = rosterOf("run-1", "row-2"); }, (w) => { w.a.roster = rosterOf("run-1", "row-1"); }],
		["key-changed", (w) => { w.a.key = "key-changed"; }, (w) => { w.a.key = null; }],
		["identity-unavailable", (w) => { w.a.identity = "identity-unavailable"; }, (w) => { w.a.identity = null; }],
	];
	for (const [reason, block, allow] of refusals) {
		const world = new World();
		block(world);
		world.select();
		assert.equal(world.shown, `unavailable:${reason}`);
		const before = world.published.length;
		world.stream.observationChanged("a");
		world.stream.observationChanged("b");
		assert.equal(world.published.length, before, `${reason} is not republished while nothing changed`);
		await nextTurn();
		allow(world);
		world.stream.observationChanged("a");
		await nextTurn();
		assert.equal(world.a.opens.length, 1, reason);
		assert.equal(world.shown, "connecting", "the earlier refusal is not shown while opening");
		assert.equal(world.stream.controller.readContent().target?.rowId, "row-1");
	}
});

test("a failed open is spent until the connection is lost, and then restores the same target", async () => {
	const world = new World();
	world.select();
	world.a.opens[0]!.channel.reject(peerError("PEER_KEY_REJECTED"));
	await nextTurn();
	assert.equal(world.shown, "unavailable:key-unavailable");
	world.stream.observationChanged("a");
	await nextTurn();
	assert.equal(world.a.opens.length, 1, "an ordinary roster update is not a retry");

	world.stream.connectionLost("b");
	assert.equal(world.shown, "unavailable:key-unavailable", "another destination changes nothing");
	world.stream.connectionLost("a");
	assert.equal(world.shown, "unavailable:connection-lost");
	const before = world.published.length;
	world.stream.connectionLost("a");
	assert.equal(world.published.length, before, "a repeated loss is not republished");
	world.stream.connectionLost("a", true);
	assert.equal(world.published.length, before + 1, "a removal always is");

	world.stream.observationChanged("a");
	await world.opened();
	assert.equal(world.a.opens.length, 2);
	assert.equal(world.viewer.options.sessionId, "row-1");
});

test("losing the row clears the view, releases the endpoint, and re-arms a spent target", async () => {
	const world = new World();
	const viewer = await world.streaming();
	viewer.emit(undefined);
	assert.equal(world.shown, "unavailable:content-lost");
	world.a.roster = rosterOf("run-1", "row-2");
	world.stream.observationChanged("a");
	assert.equal(world.shown, "unavailable:row-unavailable");
	assert.equal(viewer.stops, 1);
	await nextTurn();
	world.a.roster = rosterOf("run-1", "row-1");
	world.stream.observationChanged("a");
	await nextTurn();
	assert.equal(world.a.opens.length, 2);
});

test("a failed open or acknowledgement maps to one fixed reason", async () => {
	const opens: readonly (readonly [unknown, PeerContentReason])[] = [
		[new Error("private detail"), "open-failed"],
		[peerError("PEER_KEY_MISMATCH"), "key-changed"],
		[peerError("PEER_KEY_CANCELLED"), "key-unavailable"],
		[peerError("APP_REFUSED"), "open-failed"],
	];
	for (const [error, reason] of opens) {
		const world = new World();
		world.select();
		world.a.opens[0]!.channel.reject(error);
		await nextTurn();
		assert.equal(world.shown, `unavailable:${reason}`);
	}
	const viewers: readonly (readonly [SessionContentViewerErrorCode, PeerContentReason])[] = [
		["refused", "owner-refused"], ["timeout", "subscription-timeout"], ["protocol-violation", "protocol-violation"],
		["send-failed", "send-failed"], ["transfer-failed", "transfer-failed"], ["channel-closed", "content-lost"],
		["unavailable", "content-lost"], ["stopped", "connection-lost"],
	];
	for (const [code, reason] of viewers) {
		const world = new World();
		world.select();
		await world.opened();
		world.viewer.fail(code);
		await nextTurn();
		assert.equal(world.shown, `unavailable:${reason}`, code);
		assert.equal(world.viewer.stops, 1);
	}
});

// -------------------------------------------------------------------- fences

test("a channel that no longer matches what was authorized is closed and never attached", async () => {
	const changes: readonly (readonly [PeerContentReason, (world: World) => FakeChannel])[] = [
		["connection-lost", (w) => { w.a.connected = false; return new FakeChannel(); }],
		["connection-lost", (w) => { w.a.addressed = false; return new FakeChannel(); }],
		["row-unavailable", (w) => { w.a.roster = rosterOf("run-1", "row-2"); return new FakeChannel(); }],
		["key-changed", (w) => { w.a.key = "key-changed"; return new FakeChannel(); }],
		["key-changed", () => new FakeChannel(OTHER_KEY)],
		["key-changed", () => new FakeChannel(OWNER_KEY, "app")],
		["owner-refused", (w) => { w.refuseAttach = true; return new FakeChannel(); }],
	];
	for (const [reason, change] of changes) {
		const world = new World();
		world.select();
		const channel = await world.opened(change(world));
		assert.equal(world.shown, `unavailable:${reason}`);
		assert.equal(channel.closes, 1);
		assert.equal(world.viewers.length, 0);
		assert.deepEqual(world.stream.read(), { quiescent: true, settled: true });
	}
});

test("a refused channel substitution closes the original channel", async () => {
	const world = new World({ wrapChannel: () => { throw new Error("refused"); } });
	world.select();
	const channel = await world.opened();
	assert.equal(channel.closes, 1);
	assert.equal(world.shown, "unavailable:open-failed");
});

test("the fences are proved again at the acknowledgement and before every viewport", async () => {
	const changes: readonly (readonly [PeerContentReason, (connection: Connection) => void])[] = [
		["connection-lost", (c) => { c.connected = false; }],
		["run-changed", (c) => { c.roster = rosterOf("run-2", "row-1"); }],
		["key-unavailable", (c) => { c.key = "key-unavailable"; }],
		["identity-unavailable", (c) => { c.identity = "identity-unavailable"; }],
	];
	for (const [reason, change] of changes) {
		const acknowledging = new World();
		acknowledging.select();
		await acknowledging.opened();
		change(acknowledging.a);
		acknowledging.viewer.acknowledged.resolve();
		await nextTurn();
		assert.equal(acknowledging.shown, `unavailable:${reason}`);
		assert.equal(acknowledging.viewer.stops, 1);

		const publishing = new World();
		const viewer = await publishing.streaming();
		change(publishing.a);
		viewer.show({ sequence: 2 });
		assert.equal(publishing.shown, `unavailable:${reason}`);
		assert.equal(publishing.stream.controller.readContent().view, undefined);
		assert.equal(viewer.stops, 1);
	}
});

test("a viewport of another run is a protocol violation, never displayed", async () => {
	const world = new World();
	const viewer = await world.streaming();
	viewer.show({ hostRunId: "run-2" });
	assert.equal(world.shown, "unavailable:protocol-violation");
	assert.equal(viewer.stops, 1);
});

// ---------------------------------------------------------------- reentrancy

test("a disconnect from inside the attach publication wins over the attempt that published it", async () => {
	const world = new World();
	world.select();
	world.onChange = () => {
		world.onChange = () => undefined;
		world.a.connected = false;
		world.stream.connectionLost("a");
	};
	await world.opened();
	assert.equal(world.viewer.stops, 1, "released exactly once");
	assert.equal(world.a.opens.length, 1, "a closed connection is not opened again");
	// The reconciler then serves the re-armed intent, which has no connection to borrow.
	assert.deepEqual(world.published.map(({ state, reason }) => [state, reason]), [
		["connecting", null], ["connecting", null],
		["unavailable", "connection-lost"], ["unavailable", "destination-unavailable"],
	]);
	assert.deepEqual(world.stream.read(), { quiescent: true, settled: true });

	world.a.connected = true;
	world.stream.observationChanged("a");
	await nextTurn();
	assert.equal(world.a.opens.length, 2, "the loss re-armed the target");
});

test("a selection made from inside a failure publication is served by the same reconciler", async () => {
	const world = new World();
	world.a.roster = rosterOf("run-1", "row-2");
	world.onChange = ({ reason }) => {
		if (reason === "row-unavailable") world.select({ selectionGeneration: 2, rowId: "row-2" });
	};
	world.select();
	await nextTurn();
	assert.equal(world.a.opens.length, 1);
	assert.equal(world.tracked.length, 1, "one reconciler task served both");
	await world.opened();
	assert.equal(world.viewer.options.sessionId, "row-2");
});

test("a routed open answers in the same turn", () => {
	const world = new World();
	world.a.immediate = () => new FakeChannel();
	world.select();
	assert.equal(world.viewers.length, 1);
	assert.equal(world.shown, "connecting");
});

// ---------------------------------------------------------------- retirement

test("an endpoint that ends by itself is confirmed gone and its attempt stays spent", async () => {
	const world = new World();
	const viewer = await world.streaming();
	viewer.ended.resolve();
	await nextTurn();
	assert.equal(world.shown, "unavailable:connection-lost");
	assert.equal(viewer.stops, 0);
	assert.deepEqual(world.stream.read(), { quiescent: true, settled: true });
	world.stream.observationChanged("a");
	await nextTurn();
	assert.equal(world.a.opens.length, 1);
});

test("an unconfirmed release is never forgotten, whatever succeeds later", async () => {
	const releases: readonly ((world: World) => Promise<void>)[] = [
		async (world) => {
			world.holdStops = true;
			const viewer = await world.streaming();
			world.stream.controller.selectContent(null);
			viewer.stopping.reject(new Error("stop"));
			world.holdStops = false;
		},
		async (world) => {
			world.select();
			world.stream.controller.selectContent(null);
			const channel = new FakeChannel(OWNER_KEY, "content", true);
			channel.closing.reject(new Error("close"));
			await world.opened(channel);
		},
	];
	for (const release of releases) {
		const world = new World();
		await release(world);
		await nextTurn();
		assert.deepEqual(world.stream.read(), { quiescent: false, settled: false });
		await world.streaming({ selectionGeneration: 2 });
		world.stream.stop();
		await Promise.all(world.tracked);
		assert.deepEqual(world.stream.read(), { quiescent: false, settled: false });
	}
});

test("an unexpected reconciler fault is unconfirmed cleanup, not an unhandled rejection", async () => {
	const world = new World({ borrow: () => { throw new Error("fault"); } });
	world.select();
	await Promise.all(world.tracked);
	assert.equal(world.stream.read().settled, false);
});

test("latching closes admission but keeps the stream until shutdown clears it", async () => {
	const world = new World();
	const viewer = await world.streaming();
	world.stream.latchClosed();
	const before = world.published.length;
	world.select({ selectionGeneration: 2, rowId: "row-2" });
	world.stream.controller.updateContentViewport({ selectionGeneration: 1, cols: 90, rows: 30 });
	world.stream.controller.selectContent(null);
	world.a.roster = rosterOf("run-1", "row-2");
	world.stream.observationChanged("a");
	assert.equal(world.published.length, before);
	assert.equal(viewer.stops, 0);

	world.stream.stop();
	assert.equal(viewer.stops, 1, "released before the caller can await");
	assert.equal(world.shown, "none");
	assert.equal(world.published.length, before + 1);
});

test("shutdown during an open closes the late channel inside the tracked work", async () => {
	const world = new World();
	world.select();
	world.stream.stop();
	assert.equal(world.a.opens[0]!.signal.aborted, true);
	const late = new FakeChannel(OWNER_KEY, "content", true);
	await world.opened(late);
	assert.equal(late.closes, 1);
	let done = false;
	const work = Promise.all(world.tracked).then(() => { done = true; });
	await nextTurn();
	assert.equal(done, false, "the caller's deadline still sees the unsettled close");
	late.closing.resolve();
	await work;
	assert.equal(world.viewers.length, 0);
	assert.equal(world.shown, "none");
	assert.deepEqual(world.stream.read(), { quiescent: true, settled: true });
});

test("a release that never settles stays in the tracked work and blocks quiescence", async () => {
	const world = new World();
	world.holdStops = true;
	await world.streaming();
	world.stream.stop();
	let done = false;
	const work = Promise.all(world.tracked).then(() => { done = true; });
	await nextTurn();
	assert.equal(done, false);
	assert.equal(world.stream.read().quiescent, false);
	world.viewer.stopping.resolve();
	await work;
	await nextTurn();
	assert.equal(world.stream.read().quiescent, true);
});

// ------------------------------------------------------- native input and copy

/** A world whose proof and copy callbacks the test supplies. */
function nativeWorld(authorizeInput: NativeIo["authorizeInput"] = () => true): { world: World; copies: PeerNativeCopyReceipt[] } {
	const copies: PeerNativeCopyReceipt[] = [];
	const world = new World({ nativeIo: { authorizeInput, onCopy: (receipt) => copies.push(receipt) } });
	world.stream.noteInputPolicy();
	return { world, copies };
}

function requestFor(described: PeerNativeInputTarget | undefined, patch: Partial<PeerNativeInputRequest> = {}): PeerNativeInputRequest {
	assert.ok(described, "a native input target is published");
	return { ...described, kind: "keyboard", text: "x", ...patch };
}

test("without callbacks native input is not negotiated and the policy reads Off", async () => {
	const world = new World();
	await world.streaming({}, "A");
	const { controller } = world.stream;
	assert.equal(controller.readNativeInputTarget?.(), undefined);
	assert.equal(controller.readViewerNativeInputPolicy?.().enabled, false);
	const request: PeerNativeInputRequest = {
		hostId: "a", selectionGeneration: 1, subscriptionId: "sub-1", source: sourceOf("A"), inputModes: MODES,
		kind: "keyboard", text: "x",
	};
	assert.deepEqual(await controller.sendNativeInput?.(request), { status: "not-sent", reason: "not-negotiated" });
});

test("input reaches the endpoint only for its exact published target", async () => {
	const proved: PeerNativeInputTarget[] = [];
	const { world } = nativeWorld((proof) => proved.push(proof) > 0);
	const { controller } = world.stream;
	const viewer = await world.streaming({}, "A");
	const request = requestFor(controller.readNativeInputTarget?.());
	assert.deepEqual(await controller.sendNativeInput!(request), { status: "submitted" });
	assert.deepEqual(viewer.sent, [{ source: sourceOf("A"), inputModes: MODES, kind: "keyboard", text: "x" }]);
	assert.equal(proved.length, 1);

	const refusals: readonly (readonly [Partial<PeerNativeInputRequest>, string])[] = [
		[{ hostId: "b" }, "stale-source"],
		[{ selectionGeneration: 2 }, "stale-source"],
		[{ subscriptionId: "sub-9" }, "stale-source"],
		[{ source: sourceOf("B") }, "stale-source"],
		[{ inputModes: { ...MODES, bracketedPaste: true } }, "stale-modes"],
		[{ text: 1 as unknown as string }, "invalid-input"],
	];
	for (const [patch, reason] of refusals) {
		assert.deepEqual(await controller.sendNativeInput!({ ...request, ...patch }), { status: "not-sent", reason });
	}
	const hostile = Object.defineProperty({ ...request }, "text", { get: () => { throw new Error("getter"); } });
	assert.deepEqual(await controller.sendNativeInput!(hostile), { status: "not-sent", reason: "invalid-input" });
	assert.equal(proved.length, 1, "a request that cannot match never reaches the caller's proof");
	assert.equal(viewer.sent.length, 1);

	viewer.send = async () => { throw new Error("after the handover"); };
	assert.deepEqual(await controller.sendNativeInput!(request), { status: "unknown" });
});

test("a proof that changed anything admits nothing, even when it put the same value back", async () => {
	const moves: readonly (readonly [string, (world: World) => void, string])[] = [
		["source A -> B -> A", (w) => { w.viewer.show({ token: "B" }); w.viewer.show({ token: "A" }); }, "stale-source"],
		["modes changed and restored", (w) => {
			w.viewer.show({ token: "A", inputModes: { ...MODES, kittyFlags: 1 } });
			w.viewer.show({ token: "A" });
		}, "stale-source"],
		["preference On -> Off -> On", (w) => {
			w.inputEnabled = false;
			w.stream.noteInputPolicy();
			w.inputEnabled = true;
			w.stream.noteInputPolicy();
		}, "stale-source"],
		["preference Off", (w) => { w.inputEnabled = false; }, "unauthorized"],
		["another selection", (w) => w.select({ selectionGeneration: 2 }), "stale-source"],
		["disconnect", (w) => w.stream.connectionLost("a"), "stale-source"],
		["a revoked pin", (w) => { w.a.key = "key-unavailable"; }, "stale-source"],
	];
	for (const [name, move, reason] of moves) {
		let armed = false;
		const { world } = nativeWorld(() => {
			if (armed) move(world);
			return true;
		});
		const viewer = await world.streaming({}, "A");
		const request = requestFor(world.stream.controller.readNativeInputTarget?.());
		armed = true;
		assert.deepEqual(await world.stream.controller.sendNativeInput!(request), { status: "not-sent", reason }, name);
		assert.equal(viewer.sent.length, 0);

		// The per-write gate of the endpoint is the same proof.
		const again = nativeWorld(() => {
			if (armed) move(again.world);
			return true;
		});
		armed = false;
		const endpoint = await again.world.streaming({}, "A");
		const gate = endpoint.options.nativeIo!;
		assert.equal(gate.authorizeInput(sourceOf("A")), true);
		assert.equal(gate.authorizeInput(sourceOf("B")), false);
		armed = true;
		assert.equal(gate.authorizeInput(sourceOf("A")), false, name);
	}
});

test("ordinary output during the proof never blocks typing", async () => {
	const { world } = nativeWorld(() => {
		world.viewer.show({ token: "A", sequence: 2 });
		return true;
	});
	await world.streaming({}, "A");
	const request = requestFor(world.stream.controller.readNativeInputTarget?.());
	assert.deepEqual(await world.stream.controller.sendNativeInput!(request), { status: "submitted" });
});

test("a refusing or throwing proof and a disabled preference send nothing", async () => {
	for (const proof of [() => false, () => { throw new Error("proof"); }]) {
		const { world } = nativeWorld(proof);
		const viewer = await world.streaming({}, "A");
		const request = requestFor(world.stream.controller.readNativeInputTarget?.());
		assert.deepEqual(await world.stream.controller.sendNativeInput!(request), { status: "not-sent", reason: "unauthorized" });
		assert.equal(viewer.options.nativeIo!.authorizeInput(sourceOf("A")), false);

		world.inputEnabled = false;
		assert.equal(world.stream.controller.readNativeInputTarget?.(), undefined);
		assert.deepEqual(await world.stream.controller.sendNativeInput!(request), { status: "not-sent", reason: "unauthorized" });
		assert.equal(viewer.sent.length, 0);
	}
});

test("the input policy generation advances on every actual change and on no other read", () => {
	const { world } = nativeWorld();
	const read = () => world.stream.controller.readViewerNativeInputPolicy!();
	assert.deepEqual(read(), { enabled: true, generation: 1 });
	assert.deepEqual(read(), { enabled: true, generation: 1 });
	world.inputEnabled = false;
	assert.deepEqual(read(), { enabled: false, generation: 2 });
	world.inputEnabled = true;
	assert.deepEqual(read(), { enabled: true, generation: 3 });
});

test("a completed copy reaches the caller only while its exact source is still shown", async () => {
	const { world, copies } = nativeWorld();
	const viewer = await world.streaming({}, "A");
	const { onCopy } = viewer.options.nativeIo!;
	const copy: NativeIoCompletedCopy = {
		subscriptionId: viewer.subscriptionId, copyId: "copy-1", sequence: 1, source: sourceOf("A"), dispatchId: 1,
		event: {} as NativeIoCompletedCopy["event"],
	};
	onCopy(copy);
	assert.deepEqual(copies, [{ ...copy, hostId: "a", selectionGeneration: 1 }]);
	onCopy({ ...copy, subscriptionId: "sub-9" });
	onCopy({ ...copy, source: sourceOf("B") });
	world.inputEnabled = false;
	onCopy(copy);
	world.inputEnabled = true;
	viewer.show({ token: "B" });
	onCopy(copy);
	world.select({ selectionGeneration: 2 });
	onCopy({ ...copy, source: sourceOf("B") });
	assert.equal(copies.length, 1);
});

// ----------------------------------------------------------------- structure

const SOURCES = join(__dirname, "..", "..", "src", "session-host", "network");

test("the coordinator keeps the incoming endpoint and decides no content transition", () => {
	const coordinator = readFileSync(join(SOURCES, "peer-coordinator.ts"), "utf8");
	assert.doesNotMatch(coordinator, /\bspentEpoch\b|\bselectionGeneration\b|\.openContent\(|\bPeerContentState\b|\bnativeIoSourceEquals\b/);
	// Shutdown and storage repair each need both halves of content cleanup.
	assert.match(coordinator, /!this\.#contentHostUnconfirmed\s+&& this\.#contentStream\.read\(\)\.settled/);
	assert.match(coordinator, /this\.#contentHostUnconfirmed \|\| !this\.#contentStream\.read\(\)\.quiescent/);
	for (const name of ["peer-content-stream.ts", "peer-native-input.ts"]) {
		assert.doesNotMatch(readFileSync(join(SOURCES, name), "utf8"), /from "\.\/peer-coordinator"/);
	}
});
