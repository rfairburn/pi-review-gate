/**
 * Owner tests for the requester side of one peer coordinator: what one request may write
 * on, when it may still be written, what its answer may claim, and how a bounded wait for
 * a running reconnect ends.
 *
 * Connections, rosters, viewers, and reconnect attempts are in-process fakes that the test
 * replaces or settles itself. A fake viewer holds each request until the test evaluates
 * its write fence and answers it, as a queued write would. Nothing opens a socket, touches
 * a file, or waits for real time.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { peerKeyFromSpki, type PeerKey } from "../src/session-host/network/identity";
import type {
	DestinationLease,
	DestinationView,
	ReconnectWatch,
	RosterObservation,
} from "../src/session-host/network/peer-destinations";
import {
	PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS,
	PeerRequesterOperations,
	type PeerRemoteReviewSettingsOptions,
} from "../src/session-host/network/peer-requester-operations";
import type { RosterBridgeViewer } from "../src/session-host/network/roster-bridge-client";
import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";

const HOST = "saved-1";
const RUN = "run-1";
const NEXT_RUN = "run-2";
const ROW = "row-1";
const SELECTION = "11111111-1111-4111-8111-111111111111";
const NEXT_SELECTION = "22222222-2222-4222-8222-222222222222";
const CLONE = { clone: { url: "https://example.com/project.git" } };

const NOT_READY = { kind: "not-sent", reason: "not-ready" };
const INVALID = { kind: "not-sent", reason: "invalid-request" };
const UNAVAILABLE = { kind: "not-sent", reason: "target-unavailable" };
const UNSUPPORTED = { kind: "not-sent", reason: "capability-unsupported" };
const BUSY = { kind: "not-sent", reason: "busy" };
const UNKNOWN = { kind: "unknown" };

const holds = { stillCurrent: () => true };

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

const OWNER_KEY = newKey();
const OTHER_KEY = newKey();

function row(change: Partial<RemoteSessionMetadata> = {}): RemoteSessionMetadata {
	return {
		id: ROW, label: "session", workspace: "/work", lifecycle: "alive", hasLiveProcess: true,
		busy: false, pendingInput: false, inputSurface: true, activity: [],
		nativeSession: { sessionId: "conversation", epoch: 1, name: "session" },
		backgroundTasks: null, backgroundShells: null, activeTasks: null, activeShells: null,
		backend: "codex", nativeNameSelection: SELECTION,
		...change,
	};
}

function observed(change: Partial<RosterObservation> = {}): RosterObservation {
	return {
		state: "current", rows: [row()], hostRunId: RUN,
		nativeCliTargets: [{ id: "claude", backend: "claude", label: "Claude Code" }],
		...change,
	};
}

/** One request the fake viewer holds, as its send queue would. */
interface HeldCall {
	readonly method: string;
	readonly request: unknown;
	/** Evaluate the fence the real viewer evaluates immediately before it writes. */
	mayWrite(): boolean;
	answer(result: unknown): void;
	fail(error: Error): void;
}

class FakeViewer {
	readonly calls: HeldCall[] = [];
	supportsClose = true;
	supportsRecover: boolean | undefined = true;
	supportsCreate = true;
	supportsSessionSpawn: boolean | undefined = true;
	supportsCreateWorkspace: boolean | undefined = true;
	supportsCloneWorkspace: boolean | undefined = true;
	supportsNative = true;
	supportsNativeAvailability: boolean | undefined = true;
	supportsRename = true;
	supportsNativeName = true;
	readonly closeSession = this.#hold("close");
	readonly recoverSession = this.#hold("recover");
	readonly createSession = this.#hold("create");
	readonly spawnSession = this.#hold("spawn");
	readonly createNativeSession = this.#hold("native");
	readonly renameSession = this.#hold("rename");
	readonly renameCodexSession = this.#hold("rename-codex");
	saved: unknown = {
		supported: true, policy: { hostRunId: RUN, deleteExposed: true },
		list: this.#hold("list"), search: this.#hold("search"), window: this.#hold("window"),
		resume: this.#hold("resume"), remove: this.#hold("remove"),
	};
	reviewSettings: unknown = this.reviewLane();

	reviewLane(policy: unknown = { hostRunId: RUN, enabled: true }): object {
		return { supported: true, policy, load: this.#hold("load"), save: this.#hold("save") };
	}

	#hold(method: string) {
		return (request: unknown, options: { readonly stillCurrent: () => boolean }): Promise<unknown> =>
			new Promise((resolve, reject) => {
				this.calls.push({
					method, request, mayWrite: () => options.stillCurrent(), answer: resolve, fail: reject,
				});
			});
	}

	get methods(): string[] {
		return this.calls.map(({ method }) => method);
	}

	only(): HeldCall {
		assert.equal(this.calls.length, 1);
		return this.calls[0]!;
	}
}

/** One connection to the fake owner. Replacing it is how the destination changes. */
class FakeConnection {
	readonly viewer = new FakeViewer();
	roster = observed();
	open = true;
	key: PeerKey | null = OWNER_KEY;
	refreshing = false;

	view(): DestinationView {
		return {
			id: HOST, state: this.open ? "connected" : "disconnected", message: null, roster: this.roster,
			key: this.key, reconnectSuppressed: false, refreshing: this.refreshing, connected: this.open,
			// The fake implements only what a requester may use.
			viewer: this.viewer as unknown as RosterBridgeViewer, peerKey: OWNER_KEY,
		};
	}
}

/** One automatic attempt a test can restore or end. */
class FakeAttempt {
	over = false;
	restored: FakeConnection | null = null;
	roster: RosterObservation = observed({ state: "stale" });
}

class Fixture {
	closed = false;
	connection: FakeConnection | null = new FakeConnection();
	attempt: FakeAttempt | null = null;
	readonly refreshed: string[] = [];
	readonly requester: PeerRequesterOperations;

	constructor(savedViewer = true) {
		this.requester = new PeerRequesterOperations({
			isClosed: () => this.closed,
			savedViewer,
			destinations: {
				borrow: (id) => id === HOST && this.connection?.open ? this.lease(this.connection) : null,
				ownerView: (id) => id === HOST ? this.connection?.view() ?? null : null,
				watchReconnect: () => this.attempt === null ? null : this.#watch(this.attempt),
				refreshNativeTargets: async (id) => {
					this.refreshed.push(String(id));
					return { kind: "refreshed", hostRunId: RUN };
				},
			},
		});
	}

	get viewer(): FakeViewer {
		assert.ok(this.connection);
		return this.connection.viewer;
	}

	lease(connection: FakeConnection): DestinationLease {
		const addressed = (): boolean => this.connection === connection;
		const connected = (): boolean => connection.open;
		return {
			viewer: connection.view().viewer, peerKey: OWNER_KEY,
			view: () => connection.view(),
			observation: () => connection.roster,
			addressed, connected,
			keyRefusal: () => null, identityRefusal: () => null,
			holds: () => !this.closed && addressed() && connected() && connection.key === OWNER_KEY,
			openContent: () => { throw new Error("a requester opens no content"); },
		};
	}

	#watch(attempt: FakeAttempt): ReconnectWatch {
		return {
			status: () => attempt.over ? "over" : "waiting",
			observation: () => attempt.restored?.roster ?? attempt.roster,
			lease: () => attempt.restored === null ? null : this.lease(attempt.restored),
		};
	}

	/** Lose the connection while an automatic attempt to restore it is running. */
	reconnecting(): FakeAttempt {
		this.connection = null;
		this.attempt = new FakeAttempt();
		return this.attempt;
	}

	restore(attempt: FakeAttempt, prepare: (connection: FakeConnection) => void = () => undefined): FakeConnection {
		const connection = new FakeConnection();
		prepare(connection);
		attempt.restored = connection;
		this.connection = connection;
		return connection;
	}
}

const closeTarget = { hostId: HOST, hostRunId: RUN, rowId: ROW, confirmed: true };
const createTarget = { hostId: HOST, hostRunId: RUN, workspace: "/work" };
const nativeTarget = { ...createTarget, backend: "claude", targetId: "claude" } as const;
const spawnTarget = { ...createTarget, title: "Task", prompt: "Do it", kind: "pi" } as const;
const renameTarget = {
	hostId: HOST, hostRunId: RUN, rowId: ROW,
	expectedSessionId: "conversation", expectedSessionEpoch: 1, name: "New name",
};
const codexTarget = {
	hostId: HOST, hostRunId: RUN, rowId: ROW,
	backend: "codex", nativeNameSelection: SELECTION, name: "New name",
} as const;
const listTarget = { hostId: HOST, hostRunId: RUN, query: " a  b ", offset: 0, count: 2 };
const searchTarget = { ...listTarget, catalogId: "catalog" };
const windowTarget = { hostId: HOST, hostRunId: RUN, catalogId: "catalog", resultId: "result", offset: 0, count: 2 };
const resumeTarget = { hostId: HOST, hostRunId: RUN, catalogId: "catalog", resultId: "result", entryId: "entry" };
const removeTarget = { ...resumeTarget, confirmed: true };
const reviewTarget = { hostId: HOST, hostRunId: RUN };

// ------------------------------------------------------------ Close and Recover

test("requester Close sends only the observed row and never the local handle", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	assert.ok(fixture.connection);
	const extra = { ...closeTarget, requestId: "ui-1" };
	// The owner decides what a stale row still means, so a stale observation is enough.
	fixture.connection.roster = observed({ state: "stale" });
	const closing = requester.ownerClose.closeSession(extra);
	const call = viewer.only();
	assert.deepEqual(call.request, { hostRunId: RUN, rowId: ROW, confirmed: true });
	assert.equal(call.mayWrite(), true);
	const result = { kind: "owner-result", facts: { kind: "closed" } };
	call.answer(result);
	assert.equal(await closing, result);
	assert.equal(requester.ownerClose, requester.ownerClose);
});

test("requester Close refuses before the viewer is asked", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	const close = (change: object) => requester.ownerClose.closeSession({ ...closeTarget, ...change });
	assert.deepEqual(await close({ confirmed: 1 }), INVALID);
	assert.deepEqual(await close({ hostId: "" }), INVALID);
	assert.deepEqual(await close({ hostId: "another" }), UNAVAILABLE);
	assert.deepEqual(await close({ hostRunId: NEXT_RUN }), UNAVAILABLE);
	assert.deepEqual(await close({ rowId: "row-2" }), UNAVAILABLE);
	viewer.supportsClose = false;
	assert.deepEqual(await close({}), UNSUPPORTED);
	fixture.closed = true;
	assert.deepEqual(await close({ confirmed: 1 }), NOT_READY);
	assert.deepEqual(viewer.calls, []);
});

test("a requester lease is not restored by an identical replacement connection", async () => {
	const fixture = new Fixture();
	const first = fixture.connection;
	assert.ok(first);
	const closing = fixture.requester.ownerClose.closeSession(closeTarget);
	const recovering = fixture.requester.ownerRecover.recoverSession(closeTarget);
	fixture.connection = new FakeConnection();
	const [close, recover] = first.viewer.calls;
	assert.ok(close && recover);
	assert.deepEqual(recover.request, { hostRunId: RUN, rowId: ROW });
	assert.equal(close.mayWrite(), false);
	assert.equal(recover.mayWrite(), false);
	// A refused write is positive proof; any other late answer proves nothing.
	close.answer({ kind: "not-sent", reason: "busy" });
	recover.answer({ kind: "owner-result", facts: { kind: "started" } });
	assert.deepEqual(await closing, BUSY);
	assert.deepEqual(await recovering, UNKNOWN);
	assert.deepEqual(fixture.viewer.calls, []);
});

test("requester Recover needs the negotiated capability", async () => {
	const { requester, viewer } = new Fixture();
	viewer.supportsRecover = undefined;
	assert.deepEqual(await requester.ownerRecover.recoverSession(closeTarget), UNSUPPORTED);
	assert.deepEqual(viewer.calls, []);
});

// ---------------------------------------------------------------------- creates

test("requester creates share their admission order", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const { ownerCreate } = requester;
	const all = async (options: unknown) => [
		await ownerCreate.createSession(createTarget, options as typeof holds),
		await ownerCreate.createNativeSession!(nativeTarget, options as typeof holds),
		await ownerCreate.spawnSession!(spawnTarget, options as typeof holds),
	];
	assert.deepEqual(await all(undefined), [INVALID, INVALID, INVALID]);
	assert.deepEqual(await all({ stillCurrent: true }), [INVALID, INVALID, INVALID]);
	// A connection lost during a catalog refresh still answers `busy`.
	connection.refreshing = true;
	connection.open = false;
	assert.deepEqual(await all(holds), [BUSY, BUSY, BUSY]);
	connection.refreshing = false;
	assert.deepEqual(await all(holds), [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
	connection.open = true;
	connection.roster = observed({ hostRunId: NEXT_RUN });
	assert.deepEqual(await all(holds), [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
	connection.roster = observed();
	connection.viewer.supportsCreate = false;
	connection.viewer.supportsNative = false;
	connection.viewer.supportsSessionSpawn = false;
	assert.deepEqual(await all(holds), [UNSUPPORTED, UNSUPPORTED, UNSUPPORTED]);
	assert.deepEqual(connection.viewer.calls, []);
});

test("a requester create re-proves the destination after the caller's proof", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	let proof = (): boolean => { throw new Error("gone"); };
	let proofs = 0;
	const creating = requester.ownerCreate.createSession(createTarget, {
		stillCurrent: () => { proofs += 1; return proof(); },
	});
	const call = viewer.only();
	// A create asks for the caller's proof only at the write.
	assert.equal(proofs, 0);
	assert.equal(call.mayWrite(), false);
	proof = () => false;
	assert.equal(call.mayWrite(), false);
	proof = () => true;
	assert.equal(call.mayWrite(), true);
	proof = () => {
		fixture.connection = new FakeConnection();
		return true;
	};
	assert.equal(call.mayWrite(), false);
	assert.equal(proofs, 4);
	call.answer({ kind: "owner-result", facts: { kind: "started" } });
	assert.deepEqual(await creating, UNKNOWN);
});

test("a requester create never drops or downgrades creation intent", async () => {
	const { requester, viewer } = new Fixture();
	const create = (createWorkspace: true | typeof CLONE) =>
		requester.ownerCreate.createSession({ ...createTarget, createWorkspace }, holds);
	viewer.supportsCloneWorkspace = false;
	assert.deepEqual(await create(CLONE), UNSUPPORTED);
	viewer.supportsCloneWorkspace = true;
	viewer.supportsCreateWorkspace = false;
	assert.deepEqual(await create(CLONE), UNSUPPORTED);
	assert.deepEqual(await create(true), UNSUPPORTED);
	assert.deepEqual(await requester.ownerCreate.spawnSession!({ ...spawnTarget, createWorkspace: true }, holds), UNSUPPORTED);
	assert.deepEqual(viewer.calls, []);
	viewer.supportsCreateWorkspace = true;
	void create(CLONE);
	void create(true);
	void requester.ownerCreate.createSession({ ...createTarget, createWorkspace: false }, holds);
	assert.deepEqual(viewer.calls.map(({ request }) => request), [
		{ hostRunId: RUN, workspace: "/work", createWorkspace: CLONE },
		{ hostRunId: RUN, workspace: "/work", createWorkspace: true },
		{ hostRunId: RUN, workspace: "/work" },
	]);
});

test("a requester native create needs the exact target of a current catalog", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const create = (change: object = {}) =>
		requester.ownerCreate.createNativeSession!({ ...nativeTarget, ...change }, holds);
	assert.deepEqual(await create({ backend: "pi" }), INVALID);
	assert.deepEqual(await create({ backend: "codex" }), INVALID);
	assert.deepEqual(await create({ targetId: "external:other" }), INVALID);
	for (const roster of [
		observed({ state: "stale" }), observed({ rows: null }), observed({ nativeCliTargets: null }),
	]) {
		connection.roster = roster;
		assert.deepEqual(await create(), UNAVAILABLE);
	}
	connection.roster = observed();
	Object.defineProperty(connection.viewer, "supportsNative", { get: () => { throw new Error("gone"); } });
	assert.deepEqual(await create(), UNSUPPORTED);
	assert.deepEqual(connection.viewer.calls, []);
});

test("a withdrawn native target stops the write but not an answer that followed one", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const creating = requester.ownerCreate.createNativeSession!(nativeTarget, holds);
	const call = connection.viewer.only();
	assert.deepEqual(call.request, { hostRunId: RUN, workspace: "/work", backend: "claude", targetId: "claude" });
	assert.equal(call.mayWrite(), true);
	connection.roster = observed({ nativeCliTargets: [] });
	assert.equal(call.mayWrite(), false);
	const result = { kind: "owner-result", facts: { kind: "started" } };
	call.answer(result);
	assert.equal(await creating, result);
});

test("only a prompted spawn needs its run observed when the answer arrives", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const answers = [
		requester.ownerCreate.createSession(createTarget, holds),
		requester.ownerCreate.createNativeSession!(nativeTarget, holds),
		requester.ownerCreate.spawnSession!(spawnTarget, holds),
	];
	connection.roster = observed({ hostRunId: NEXT_RUN });
	const result = { kind: "owner-result", facts: { kind: "started" } };
	for (const call of connection.viewer.calls) {
		assert.equal(call.mayWrite(), false);
		call.answer(result);
	}
	assert.deepEqual(await Promise.all(answers), [result, result, UNKNOWN]);
});

test("a requester spawn is captured before closing is considered, and runs no getter", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	let reads = 0;
	const hostile = { ...spawnTarget, get prompt() { reads += 1; return "Do it"; } };
	assert.equal(reads, 0);
	assert.deepEqual(await requester.ownerCreate.spawnSession!(hostile, holds), INVALID);
	assert.equal(reads, 0);
	void requester.ownerCreate.spawnSession!(spawnTarget, holds);
	const { hostId: _handle, ...payload } = spawnTarget;
	assert.deepEqual(viewer.only().request, payload);
	fixture.closed = true;
	assert.deepEqual(await requester.ownerCreate.spawnSession!(hostile, holds), INVALID);
	assert.deepEqual(await requester.ownerCreate.spawnSession!(spawnTarget, holds), NOT_READY);
});

// ---------------------------------------------------------------------- renames

test("a requester rename re-proves the conversation around every callout", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const moved = observed({ rows: [row({ nativeSession: { sessionId: "conversation", epoch: 2, name: "session" } })] });
	// The proof itself moves the conversation on, then vouches for the request.
	const reentrant = { stillCurrent: () => { connection.roster = moved; return true; } };
	assert.deepEqual(await requester.ownerRename.renameSession(renameTarget, reentrant), UNAVAILABLE);
	assert.deepEqual(connection.viewer.calls, []);

	connection.roster = observed();
	const renaming = requester.ownerRename.renameSession(renameTarget, holds);
	const call = connection.viewer.only();
	const { hostId: _handle, ...wire } = renameTarget;
	assert.deepEqual(call.request, wire);
	assert.equal(call.mayWrite(), true);
	connection.roster = moved;
	assert.equal(call.mayWrite(), false);
	call.answer({ kind: "owner-result", facts: { kind: "renamed" } });
	assert.deepEqual(await renaming, UNKNOWN);
});

test("a requester Codex rename follows the exact selection, not the row", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const rename = () => requester.ownerRename.renameCodexSession!(codexTarget, holds);
	const renaming = rename();
	const call = connection.viewer.only();
	assert.equal(call.mayWrite(), true);
	connection.roster = observed({ rows: [row({ nativeNameSelection: NEXT_SELECTION })] });
	assert.equal(call.mayWrite(), false);
	call.answer({ kind: "owner-result", facts: { kind: "renamed" } });
	assert.deepEqual(await renaming, UNKNOWN);
	assert.deepEqual(await rename(), UNAVAILABLE);
	assert.equal(connection.viewer.calls.length, 1);
});

test("the two requester renames report a missing capability in their own order", async () => {
	const { requester, connection } = new Fixture();
	assert.ok(connection);
	connection.viewer.supportsRename = false;
	connection.viewer.supportsNativeName = false;
	assert.deepEqual(await requester.ownerRename.renameSession(renameTarget, holds), UNSUPPORTED);
	connection.roster = observed({ rows: [] });
	assert.deepEqual(await requester.ownerRename.renameSession(renameTarget, holds), UNAVAILABLE);
	assert.deepEqual(await requester.ownerRename.renameCodexSession!(codexTarget, holds), UNSUPPORTED);
});

test("a requester fault claims not-sent only before the viewer was asked", async () => {
	const { requester, viewer } = new Fixture();
	const hostile = { ...renameTarget, get name(): string { throw new Error("gone"); } };
	assert.deepEqual(await requester.ownerRename.renameSession(hostile, holds), NOT_READY);
	const unreadable = { get stillCurrent(): () => boolean { throw new Error("gone"); } };
	assert.deepEqual(await requester.ownerRename.renameSession(renameTarget, unreadable), INVALID);
	assert.deepEqual(viewer.calls, []);
	const renaming = requester.ownerRename.renameSession(renameTarget, holds);
	viewer.only().fail(new Error("transport"));
	assert.deepEqual(await renaming, UNKNOWN);
});

// ------------------------------------------------------------------------ Saved

test("requester Saved is refused without the opt-in and described only with it", async () => {
	const fixture = new Fixture(false);
	const { requester, connection } = fixture;
	assert.ok(connection);
	assert.deepEqual(await requester.ownerSaved.list(listTarget, holds), UNSUPPORTED);
	assert.deepEqual(connection.viewer.calls, []);
	assert.equal("saved" in requester.describe(connection.view()), false);
});

test("a requester Saved answer must name its own run, catalog, result, and window", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	const { ownerSaved } = requester;
	const window = { kind: "window", hostRunId: RUN, catalogId: "catalog", resultId: "result", offset: 0, entries: [1, 2] };
	const settle = async (ask: () => Promise<unknown>, outcome: unknown): Promise<unknown> => {
		const asked = ask();
		viewer.calls.at(-1)!.answer({ kind: "owner-result", outcome });
		return asked;
	};
	const list = () => ownerSaved.list(listTarget, holds);
	const search = () => ownerSaved.search(searchTarget, holds);
	const page = () => ownerSaved.window(windowTarget, holds);
	const resume = () => ownerSaved.resume(resumeTarget, holds);
	const remove = () => ownerSaved.remove(removeTarget, holds);

	const accepted: [() => Promise<unknown>, unknown][] = [
		[list, { ...window, catalogId: "fresh" }], [search, { ...window, resultId: "fresh" }], [page, window],
		[page, { kind: "refused", reason: "stale" }], [list, { kind: "unavailable" }],
		[resume, { kind: "started", hostRunId: RUN }], [resume, { kind: "unconfirmed" }],
		[remove, { kind: "confirmation-required" }], [remove, { kind: "deleted", method: "trash" }],
	];
	for (const [ask, outcome] of accepted) {
		assert.deepEqual(await settle(ask, outcome), { kind: "owner-result", outcome });
	}
	const foreign: [() => Promise<unknown>, unknown][] = [
		[list, { ...window, hostRunId: NEXT_RUN }], [list, { ...window, offset: 1 }],
		[list, { ...window, entries: [1, 2, 3] }], [search, { ...window, catalogId: "other" }],
		[page, { ...window, resultId: "other" }], [list, { kind: "started", hostRunId: RUN }],
		[resume, { kind: "started", hostRunId: NEXT_RUN }], [resume, window], [remove, window], [list, null],
	];
	for (const [ask, outcome] of foreign) assert.deepEqual(await settle(ask, outcome), UNKNOWN);

	// The query travels verbatim and the local handle does not.
	assert.deepEqual(viewer.calls[0]!.request, { hostRunId: RUN, query: " a  b ", offset: 0, count: 2 });
});

test("a late requester Saved read is discarded while a completed mutation is kept", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	const reading = requester.ownerSaved.list(listTarget, holds);
	const resuming = requester.ownerSaved.resume(resumeTarget, holds);
	const removing = requester.ownerSaved.remove(removeTarget, holds);
	const calls = [...viewer.calls];
	fixture.connection = new FakeConnection();
	const outcomes = [
		{ kind: "unavailable" }, { kind: "started", hostRunId: RUN }, { kind: "deleted", method: "trash" },
	];
	calls.forEach((call, index) => {
		assert.equal(call.mayWrite(), false);
		call.answer({ kind: "owner-result", outcome: outcomes[index] });
	});
	assert.deepEqual(await reading, UNKNOWN);
	assert.deepEqual(await resuming, { kind: "owner-result", outcome: outcomes[1] });
	assert.deepEqual(await removing, { kind: "owner-result", outcome: outcomes[2] });
});

test("a requester Saved delete needs the owner's exposure at admission and at the write", async () => {
	const { requester, viewer } = new Fixture();
	const exposure = (policy: unknown): void => { Object.assign(viewer.saved as object, { policy }); };
	for (const policy of [
		undefined, { hostRunId: RUN, deleteExposed: false }, { hostRunId: NEXT_RUN, deleteExposed: true },
	]) {
		exposure(policy);
		assert.deepEqual(await requester.ownerSaved.remove(removeTarget, holds), UNAVAILABLE);
	}
	void requester.ownerSaved.resume(resumeTarget, holds);
	assert.equal(viewer.only().mayWrite(), true);
	exposure({ hostRunId: RUN, deleteExposed: true });
	void requester.ownerSaved.remove(removeTarget, holds);
	const remove = viewer.calls[1]!;
	assert.equal(remove.mayWrite(), true);
	exposure({ hostRunId: RUN, deleteExposed: false });
	assert.equal(remove.mayWrite(), false);
	assert.equal(viewer.calls[0]!.mayWrite(), true);
});

// -------------------------------------------------------------- Review settings

test("a requester Review save submits one private copy of its envelope", async () => {
	const { requester, viewer } = new Fixture();
	const payload = Buffer.from("{\"a\":1}");
	const saving = requester.saveRemoteReviewSettings({ ...reviewTarget, payload }, holds);
	const call = viewer.only();
	payload.fill(0);
	const { hostRunId, payload: sent } = call.request as { hostRunId: string; payload: Uint8Array };
	assert.equal(hostRunId, RUN);
	assert.equal(Buffer.from(sent).toString(), "{\"a\":1}");
	call.fail(new Error("transport"));
	assert.deepEqual(await saving, UNKNOWN);
	assert.equal(viewer.calls.length, 1);
	// A load never silently drops an envelope.
	assert.deepEqual(await requester.loadRemoteReviewSettings({ ...reviewTarget, payload } as never, holds), INVALID);
	assert.deepEqual(await requester.saveRemoteReviewSettings({ ...reviewTarget, payload }, holds), INVALID);
});

test("requester Review settings follow the owner's described opt-in and the caller's abort", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	for (const policy of [
		undefined, { hostRunId: RUN, enabled: false }, { hostRunId: NEXT_RUN, enabled: true },
	]) {
		viewer.reviewSettings = { ...viewer.reviewLane(), policy };
		assert.deepEqual(await requester.loadRemoteReviewSettings(reviewTarget, holds), UNAVAILABLE);
	}
	viewer.reviewSettings = undefined;
	assert.deepEqual(await requester.loadRemoteReviewSettings(reviewTarget, holds), UNSUPPORTED);
	assert.deepEqual(viewer.calls, []);

	viewer.reviewSettings = viewer.reviewLane();
	const abort = new AbortController();
	void requester.loadRemoteReviewSettings(reviewTarget, { ...holds, signal: abort.signal });
	const call = viewer.only();
	assert.equal(call.mayWrite(), true);
	viewer.reviewSettings = viewer.reviewLane({ hostRunId: RUN, enabled: false });
	assert.equal(call.mayWrite(), false);
	viewer.reviewSettings = viewer.reviewLane();
	abort.abort();
	assert.equal(call.mayWrite(), false);
	assert.deepEqual(
		await requester.loadRemoteReviewSettings(reviewTarget, { ...holds, signal: abort.signal }), NOT_READY,
	);
});

test("a requester Review answer survives a later Off but not a lost load binding", async () => {
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	const load = () => requester.loadRemoteReviewSettings(reviewTarget, holds);
	const refused = { kind: "owner-result", outcome: { kind: "refused", reason: "policy" } };
	const first = load();
	viewer.reviewSettings = viewer.reviewLane({ hostRunId: RUN, enabled: false });
	viewer.only().answer(refused);
	assert.equal(await first, refused);

	viewer.reviewSettings = viewer.reviewLane();
	const loading = load();
	const saving = requester.saveRemoteReviewSettings({ ...reviewTarget, payload: Buffer.from("{}") }, holds);
	const [, loaded, saved] = viewer.calls;
	fixture.connection = new FakeConnection();
	loaded!.answer({ kind: "owner-result", outcome: { kind: "loaded", payload: Buffer.from("{}") } });
	const accepted = { kind: "owner-result", outcome: { kind: "accepted" } };
	saved!.answer(accepted);
	assert.deepEqual(await loading, UNKNOWN);
	assert.equal(await saving, accepted);
});

// -------------------------------------------------------------- reconnect waits

/** A load that waits on a mocked clock, and whether it has settled. */
function waiting(t: TestContext, fixture: Fixture, options: Partial<PeerRemoteReviewSettingsOptions> = {}) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const state = { settled: false };
	const result = fixture.requester.loadRemoteReviewSettings(reviewTarget, {
		...holds, waitForReconnectMs: 1_000, ...options,
	});
	void result.then(() => { state.settled = true; });
	return { result, state };
}

test("a requester wait writes once on the connection its own attempt restored", async (t) => {
	const fixture = new Fixture();
	const attempt = fixture.reconnecting();
	const { result, state } = waiting(t, fixture);
	fixture.requester.recheckReconnectWaits();
	await nextTurn();
	assert.equal(state.settled, false);

	// Restored but not described yet: still one publication short.
	const connection = fixture.restore(attempt, ({ viewer }) => {
		viewer.reviewSettings = { ...viewer.reviewLane(), policy: undefined };
	});
	fixture.requester.recheckReconnectWaits();
	await nextTurn();
	assert.deepEqual(connection.viewer.calls, []);

	connection.viewer.reviewSettings = connection.viewer.reviewLane();
	fixture.requester.recheckReconnectWaits();
	fixture.requester.recheckReconnectWaits();
	await nextTurn();
	const call = connection.viewer.only();
	assert.equal(call.mayWrite(), true);
	const loaded = { kind: "owner-result", outcome: { kind: "loaded", payload: Buffer.from("{}") } };
	call.answer(loaded);
	assert.equal(await result, loaded);
	t.mock.timers.tick(1_000);
	assert.equal(connection.viewer.calls.length, 1);
});

test("a requester wait never rides a later attempt", async (t) => {
	const fixture = new Fixture();
	const attempt = fixture.reconnecting();
	const { result } = waiting(t, fixture);
	attempt.over = true;
	const later = new FakeAttempt();
	fixture.attempt = later;
	const connection = fixture.restore(later);
	fixture.requester.recheckReconnectWaits();
	assert.deepEqual(await result, UNAVAILABLE);
	assert.deepEqual(connection.viewer.calls, []);
});

test("a requester wait re-proves the restored connection after it settles", async (t) => {
	const fixture = new Fixture();
	const attempt = fixture.reconnecting();
	const { result } = waiting(t, fixture);
	const restored = fixture.restore(attempt);
	fixture.requester.recheckReconnectWaits();
	// Replaced before the waiting request resumes.
	const replacement = new FakeConnection();
	fixture.connection = replacement;
	assert.deepEqual(await result, UNAVAILABLE);
	assert.deepEqual([...restored.viewer.calls, ...replacement.viewer.calls], []);
});

test("a requester wait ends at its deadline", async (t) => {
	const fixture = new Fixture();
	fixture.reconnecting();
	const { result, state } = waiting(t, fixture);
	t.mock.timers.tick(999);
	await nextTurn();
	assert.equal(state.settled, false);
	t.mock.timers.tick(1);
	assert.deepEqual(await result, UNAVAILABLE);
});

test("a requester wait releases its abort listener on every settlement", async (t) => {
	const fixture = new Fixture();
	const listeners = new Set<unknown>();
	const signal = (): AbortSignal => {
		const controller = new AbortController();
		const add = controller.signal.addEventListener.bind(controller.signal);
		const remove = controller.signal.removeEventListener.bind(controller.signal);
		Object.assign(controller.signal, {
			abortNow: () => controller.abort(),
			addEventListener: (type: string, listener: () => void, options?: AddEventListenerOptions) => {
				listeners.add(listener);
				add(type, listener, options);
			},
			removeEventListener: (type: string, listener: () => void) => {
				listeners.delete(listener);
				remove(type, listener);
			},
		});
		return controller.signal;
	};
	const endings: [(signal: AbortSignal, attempt: FakeAttempt) => void, unknown][] = [
		[(held) => (held as AbortSignal & { abortNow(): void }).abortNow(), NOT_READY],
		[(_held, attempt) => { attempt.over = true; fixture.requester.recheckReconnectWaits(); }, UNAVAILABLE],
		[() => t.mock.timers.tick(1_000), UNAVAILABLE],
		[() => { fixture.closed = true; fixture.requester.recheckReconnectWaits(); }, NOT_READY],
	];
	for (const [end, expected] of endings) {
		const attempt = fixture.reconnecting();
		const held = signal();
		t.mock.timers.reset();
		const { result } = waiting(t, fixture, { signal: held });
		assert.equal(listeners.size, 1);
		end(held, attempt);
		assert.equal(listeners.size, 0);
		assert.deepEqual(await result, expected);
	}
});

test("a requester wait ends at once on a definite answer about the restored owner", async (t) => {
	const endings: [(connection: FakeConnection) => void, unknown][] = [
		[({ viewer }) => { viewer.reviewSettings = viewer.reviewLane({ hostRunId: RUN, enabled: false }); }, UNAVAILABLE],
		[({ viewer }) => { viewer.reviewSettings = undefined; }, UNSUPPORTED],
		[(connection) => { connection.roster = observed({ hostRunId: NEXT_RUN }); }, UNAVAILABLE],
	];
	for (const [prepare, expected] of endings) {
		t.mock.timers.reset();
		const fixture = new Fixture();
		const attempt = fixture.reconnecting();
		const { result } = waiting(t, fixture);
		const connection = fixture.restore(attempt, prepare);
		fixture.requester.recheckReconnectWaits();
		assert.deepEqual(await result, expected);
		assert.deepEqual(connection.viewer.calls, []);
	}
});

test("a caller proof may publish from inside a requester wait", async (t) => {
	const fixture = new Fixture();
	fixture.reconnecting();
	let proofs = 0;
	let owned = true;
	const { result } = waiting(t, fixture, {
		stillCurrent: () => {
			proofs += 1;
			fixture.requester.recheckReconnectWaits();
			return owned;
		},
	});
	// The nested recheck is ignored rather than recursing.
	assert.equal(proofs, 1);
	owned = false;
	fixture.requester.recheckReconnectWaits();
	assert.equal(proofs, 2);
	assert.deepEqual(await result, UNAVAILABLE);
});

test("a requester waits only for a missing binding and only within its bound", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const fixture = new Fixture();
	const { requester, viewer } = fixture;
	const load = (waitForReconnectMs: number) =>
		requester.loadRemoteReviewSettings(reviewTarget, { ...holds, waitForReconnectMs });
	fixture.attempt = new FakeAttempt();
	// Bound and connected: an owner that is Off is never held open for a policy change.
	viewer.reviewSettings = viewer.reviewLane({ hostRunId: RUN, enabled: false });
	assert.deepEqual(await load(1_000), UNAVAILABLE);
	for (const bound of [0, 1.5, -1, PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS + 1]) {
		assert.deepEqual(await load(bound), INVALID);
	}
	// Another run was last observed, so no restored binding could be this request's.
	const attempt = fixture.reconnecting();
	attempt.roster = observed({ state: "stale", hostRunId: NEXT_RUN });
	assert.deepEqual(await load(PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS), UNAVAILABLE);
	// Nothing is running to wait for.
	fixture.attempt = null;
	assert.deepEqual(await load(1_000), UNAVAILABLE);
});

// ------------------------------------------------------------ descriptive facts

test("requester facts are read live from the current owner", () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const { viewer } = connection;
	const targets = [{ id: "claude", backend: "claude", label: "Claude Code" }];
	assert.deepEqual(requester.describe(connection.view()), {
		saved: { supported: true, deleteExposed: true },
		reviewSettings: { supported: true, enabled: true },
		renameSupported: true, createSupported: true,
		createWorkspaceSupported: true, cloneWorkspaceSupported: true,
		nativeCli: { supported: true, targets, availability: "probed" },
		nativeNameSupported: true,
	});

	// Support outlives a stale roster; run-bound facts do not.
	connection.roster = observed({ state: "stale" });
	viewer.supportsCreateWorkspace = false;
	const stale = requester.describe(connection.view());
	assert.deepEqual(stale.saved, { supported: false, deleteExposed: null });
	assert.deepEqual(stale.reviewSettings, { supported: false, enabled: null });
	assert.deepEqual(stale.nativeCli, { supported: false, targets: [], availability: "unknown" });
	assert.equal(stale.renameSupported, true);
	// A clone is described only beside workspace creation.
	assert.equal(stale.cloneWorkspaceSupported, false);

	// A policy for another run is unknown, and a changed pin describes nothing run-bound.
	connection.roster = observed();
	viewer.reviewSettings = viewer.reviewLane({ hostRunId: NEXT_RUN, enabled: true });
	assert.deepEqual(requester.describe(connection.view()).reviewSettings, { supported: true, enabled: null });
	connection.key = OTHER_KEY;
	assert.deepEqual(requester.describe(connection.view()).reviewSettings, { supported: false, enabled: null });
});

test("requester facts survive a legacy or unreadable viewer", () => {
	const { requester, connection } = new Fixture();
	assert.ok(connection);
	const { viewer } = connection;
	viewer.saved = undefined;
	viewer.supportsNativeAvailability = undefined;
	Object.defineProperty(viewer, "supportsRename", { get: () => { throw new Error("gone"); } });
	Object.defineProperty(viewer, "reviewSettings", { get: () => { throw new Error("gone"); } });
	const facts = requester.describe(connection.view());
	assert.deepEqual(facts.saved, { supported: false, deleteExposed: null });
	assert.deepEqual(facts.reviewSettings, { supported: false, enabled: null });
	assert.equal(facts.renameSupported, false);
	assert.equal(facts.nativeCli.availability, "unknown");
});

test("a closed requester describes nothing but still reports negotiated spawn support", async () => {
	const fixture = new Fixture();
	const { requester, connection } = fixture;
	assert.ok(connection);
	const { ownerCreate } = requester;
	fixture.closed = true;
	assert.equal(ownerCreate.supportsSessionSpawn!(HOST), true);
	assert.equal(ownerCreate.supportsCreateWorkspace!(HOST), false);
	assert.equal(ownerCreate.supportsCloneWorkspace!(HOST), false);
	assert.equal(requester.describe(connection.view()).createSupported, false);
	assert.equal(ownerCreate.supportsSessionSpawn!("another"), false);
	// A refresh belongs to the destination owner, which decides it itself.
	assert.deepEqual(await ownerCreate.refreshNativeTargets!(HOST), { kind: "refreshed", hostRunId: RUN });
	assert.deepEqual(fixture.refreshed, [HOST]);
});
