/**
 * Real-loopback lifecycle coverage for the network sidebar coordinator (#482).
 *
 * Every test owns synthetic agent directories under the platform temp
 * directory, an in-memory authoritative inventory, and owned loopback ports. The
 * coordinator runs its real transport, real protected preference/trust stores,
 * and the real metadata bridge; only the session manager is a minimal read-only
 * inventory stand-in. No account key, saved preference, listener, or live
 * session outside the test process is touched.
 *
 * The injected protection policies are the real POSIX test policy on POSIX
 * and, on Windows, the genuine platform policy behind a coordinator-local
 * recording wrapper (issue #833). The shared-parent refusal fixtures keep
 * the original POSIX chmod refusal on POSIX and produce the same refusal on
 * Windows with one non-inheriting NULL SID write-data grant applied through
 * the fixed system icacls and removed afterwards; the late state-directory
 * receipt fixtures keep the original in-callback parent replacement on
 * POSIX and, only on Windows, defer it until the store closes its
 * protected temporary, because Windows refuses a directory rename while a
 * file inside it has an open handle.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import {
	classifyOwnerControlledAclEvidence,
	inspectPeerStateAcl,
	type WindowsAclAceEvidence,
} from "../src/session-host/network/peer-state-windows-permissions";
import {
	PEER_UI_CONSENT_WINDOW_MS,
	PEER_UI_PAIRING_RESPONSE_TIMEOUT_MS,
	createPeerCoordinator,
	isPeerCoordinatorCloseError,
	type PeerCoordinatorOptions,
	type PeerCoordinatorTestHooks,
} from "../src/session-host/network/peer-coordinator";
import type { OwnerCloseRequest } from "../src/session-host/network/peer-close";
import type { OwnerCreateRequest } from "../src/session-host/network/peer-create";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import type {
	PeerContentController,
	PeerContentObservation,
	PeerNativeCopyReceipt,
	PeerNativeInputRequest,
	PeerNativeInputTarget,
} from "../src/session-host/network/peer-content";
import {
	SESSION_CONTENT_MAJOR,
	SESSION_CONTENT_MINOR,
	SESSION_CONTENT_NATIVE_IO_CAPABILITY,
	SESSION_CONTENT_REQUIRED_CAPABILITY,
	SESSION_CONTENT_SERVICE,
	buildNativeCopyInline,
	buildSessionContentTransfer,
	decodeSessionContentFrame,
	encodeSessionContentFrame,
	resolveSessionContentBounds,
	type NativeIoSource,
	type SessionContentFrame,
} from "../src/session-host/network/session-content-protocol";
import type { SessionContentSource } from "../src/session-host/network/session-content-host";
import type {
	OwningHostInventoryListener,
	OwningHostInventorySnapshot,
	OwningHostInventoryWatch,
	OwningHostSessionContentListener,
	OwningHostSessionContentSnapshot,
	OwningHostSessionContentWatch,
	SessionViewerState,
	SessionViewerUpdate,
	SessionViewerUpdateResult,
} from "../src/session-host/owning-host-service";
import type { NativeInstanceView, SessionGeometry } from "../src/session-host/instances";
import type { TerminalFrame, TerminalInputModes } from "../src/session-host/terminal-surface";
import {
	DEFAULT_PEER_PREFERENCES,
	openPeerPreferencesStoreWithPermissions,
} from "../src/session-host/network/peer-preferences-store";
import { generatePeerIdentity, type PeerKey } from "../src/session-host/network/identity";
import { openPeerStateStoreWithPermissions } from "../src/session-host/network/peer-state-store";
import type { PeerCoordinator } from "../src/session-host/peer-ui-protocol";
import { assertRefused } from "./session-host-network-helpers";
import {
	createPosixTestPolicy,
	type PeerStateTestPolicy,
	type RecordedPolicyCall,
} from "./session-host-network-peer-state-fixtures";
import {
	SECRET_WORKSPACE,
	consentsOf,
	createFakeInventory,
	createOwnedAgentDir,
	createSnapshotLog,
	delay,
	reserveLoopbackPort,
	alternateLoopbackHost,
	rowView,
	startCoordinator,
	type AgentFixture,
	type FakeInventory,
	type InventorySource,
	type SnapshotLog,
	type StartedCoordinator,
} from "./session-host-network-peer-coordinator-helpers";

const APPROVE_BOTH = Object.freeze({ approveServerKey: true, decideIncoming: "approve" as const });

/**
 * Coordinator-local recording policy for the injected protection seam.
 *
 * POSIX keeps the existing real `createPosixTestPolicy()` unchanged. On
 * Windows the coordinator receives the genuine
 * `createPeerStatePermissionPolicy()`: every one of the five mandatory
 * operations performs its real native check or protection FIRST, and only
 * then records the call with the same `.calls`/`.fail` contract and injects
 * the test's refusal as the exact same error the POSIX fixture throws. The
 * recorded `protectCreatedFile` size is the file's before-protection size,
 * and `assertPrivateFile` records the real size of the verified private
 * file, so pre-write protection stays provable natively. A native refusal
 * records nothing, exactly like a POSIX refusal. Every other native policy
 * capability is forwarded unchanged with the native policy as the method
 * receiver.
 */
function createPeerProtectionTestPolicy(): PeerStateTestPolicy {
	if (process.platform !== "win32") return createPosixTestPolicy();
	const native = createPeerStatePermissionPolicy();
	const calls: RecordedPolicyCall[] = [];
	const wrapper: PeerStateTestPolicy = {
		calls,
		fail: null,
		assertOwnerControlledDirectory(path) {
			native.assertOwnerControlledDirectory(path);
			record({ operation: "assertOwnerControlledDirectory", path, size: undefined });
		},
		assertPrivateDirectory(path) {
			native.assertPrivateDirectory(path);
			record({ operation: "assertPrivateDirectory", path, size: undefined });
		},
		protectCreatedDirectory(path) {
			native.protectCreatedDirectory(path);
			record({ operation: "protectCreatedDirectory", path, size: undefined });
		},
		assertPrivateFile(path) {
			native.assertPrivateFile(path);
			// The native ACL proof passed; record the real protected size.
			record({ operation: "assertPrivateFile", path, size: lstatSync(path).size });
		},
		protectCreatedFile(path) {
			// Before-protection size: the store writes no secret byte until
			// this call returns, so a recorded size of zero proves the real
			// native protection ran against the still-empty temporary.
			const beforeSize = lstatSync(path).size;
			native.protectCreatedFile(path);
			record({ operation: "protectCreatedFile", path, size: beforeSize });
		},
	};
	function record(call: RecordedPolicyCall): void {
		calls.push(call);
		if (wrapper.fail !== null && wrapper.fail(call)) throw new Error("peer state protection refused");
	}
	for (const key of Object.keys(native)) {
		if (key in wrapper) continue;
		const method = (native as unknown as Record<string, unknown>)[key];
		if (typeof method !== "function") continue;
		(wrapper as unknown as Record<string, unknown>)[key] = (...args: unknown[]): unknown =>
			(method as (...rest: unknown[]) => unknown).call(native, ...args);
	}
	return wrapper;
}

function policies(): {
	preferencesPermissions: PeerStatePermissionPolicy;
	peerStatePermissions: PeerStatePermissionPolicy;
} {
	return {
		preferencesPermissions: createPeerProtectionTestPolicy(),
		peerStatePermissions: createPeerProtectionTestPolicy(),
	};
}

function hooks(extra: Partial<PeerCoordinatorTestHooks> = {}): PeerCoordinatorTestHooks {
	return { ...policies(), ...extra };
}

async function bindHost(t: TestContext, agentDir: string, port: number | 0, extra: Partial<PeerCoordinatorTestHooks> = {}): Promise<StartedCoordinator> {
	const side = await startCoordinator(t, { agentDir, testHooks: hooks(extra) });
	await side.coordinator.perform({
		type: "peer-listener",
		enabled: true,
		host: "127.0.0.1",
		port: String(port),
	});
	const state = side.coordinator.read().listener;
	assert.equal(state.state, "listening");
	return side;
}

/** The same explicit Enable on one exact bind address, for same-port fixtures. */
async function bindHostAt(
	t: TestContext,
	agentDir: string,
	host: string,
	port: number,
	extra: Partial<PeerCoordinatorTestHooks> = {},
): Promise<StartedCoordinator> {
	const side = await startCoordinator(t, { agentDir, testHooks: hooks(extra) });
	await side.coordinator.perform({
		type: "peer-listener",
		enabled: true,
		host,
		port: String(port),
	});
	const state = side.coordinator.read().listener;
	assert.equal(state.state, "listening", `the fixture could not bind ${host}:${port}`);
	return side;
}

/** Only the two facts a connect/observe helper needs; every fixture side has them. */
type CoordinatorSide = Pick<StartedCoordinator, "coordinator" | "log">;

async function addDestination(
	side: Pick<StartedCoordinator, "coordinator">,
	label: string,
	port: number,
): Promise<string> {
	await side.coordinator.perform({ type: "peer-add", label, host: "127.0.0.1", port: String(port) });
	const snapshot = side.coordinator.read();
	const host = snapshot.hosts?.find((candidate) => candidate.port === port);
	assert.ok(host, "the destination was not saved");
	assert.equal(host.port, port);
	return host.id;
}

/** Connect and approve the local first-use key plus the remote human window. */
async function connectWithApprovals(
	clientSide: CoordinatorSide,
	hostSide: CoordinatorSide,
	hostId: string,
	options: { approveServerKey?: boolean; decideIncoming?: "approve" | "deny" } = APPROVE_BOTH,
): Promise<void> {
	const connecting = clientSide.coordinator.perform({ type: "peer-connect", hostId });
	if (options.approveServerKey !== false) {
		const withKey = await clientSide.log.waitFor(
			(snapshot) => consentsOf(snapshot, "server-key").length > 0,
			"the local first-use server-key consent",
		);
		const consent = consentsOf(withKey, "server-key")[0];
		assert.ok(consent);
		assert.equal(clientSide.coordinator.decideConsent(consent.id, "approve"), true);
	}
	if (options.decideIncoming !== undefined) {
		const withIncoming = await hostSide.log.waitFor(
			(snapshot) => consentsOf(snapshot, "incoming").length > 0,
			"the receiving pairing consent",
		);
		const consent = consentsOf(withIncoming, "incoming")[0];
		assert.ok(consent);
		assert.equal(hostSide.coordinator.decideConsent(consent.id, options.decideIncoming), true);
	}
	await connecting;
}

async function waitConnected(side: Pick<StartedCoordinator, "log">, message: string, timeoutMs = 10_000) {
	return side.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "connected" && snapshot.hosts[0].roster.state === "current",
		message,
		timeoutMs,
	);
}

function expectNoConsentRecorded(side: StartedCoordinator, fromIndex = 0): void {
	assert.equal(
		side.log.snapshots.slice(fromIndex).some((snapshot) => snapshot.consents.length > 0),
		false,
		"no consent should have been requested",
	);
}

/** Proves the owner's inventory still serves a fresh read-only watch. */
function assertInventoryServes(inventory: FakeInventory, expectedRows: number): void {
	const watch = inventory.watchInventory(() => undefined);
	assert.ok(watch, "the owner inventory is still observable");
	assert.equal(watch.snapshot.rows.length, expectedRows);
	watch.unsubscribe();
}


interface ControlledChannel {
	readonly hook: (channel: PeerByteChannel) => PeerByteChannel;
	readonly closeStarted: Promise<void>;
	resolveClose(): void;
	rejectClose(): void;
	holdSends(): void;
	readonly heldSendCount: number;
}

/**
 * Fixture-only channel wrapper around one already-authenticated outgoing
 * connection. It forwards every fact and handler, and lets a test control or
 * fail the LOCAL close, and withhold outgoing control writes.
 */
function controlledChannel(): ControlledChannel {
	let inner: PeerByteChannel | null = null;
	let startClose: () => void = () => undefined;
	const closeStarted = new Promise<void>((resolve) => {
		startClose = resolve;
	});
	let settleClose: () => void = () => undefined;
	let failClose: (error: unknown) => void = () => undefined;
	let closePromise: Promise<void> | null = null;
	let holding = false;
	let heldSends = 0;
	const requireInner = (): PeerByteChannel => {
		if (inner === null) throw new Error("controlled channel was not wrapped");
		return inner;
	};
	const wrapper: PeerByteChannel = {
		get peerKey() {
			return requireInner().peerKey;
		},
		get lane() {
			return requireInner().lane;
		},
		get label() {
			return requireInner().label;
		},
		get bufferedAmount() {
			return requireInner().bufferedAmount;
		},
		get closed() {
			return requireInner().closed;
		},
		send(bytes: Uint8Array): Promise<void> {
			if (holding) {
				heldSends += 1;
				return new Promise<void>(() => undefined);
			}
			return requireInner().send(bytes);
		},
		close(): Promise<void> {
			if (closePromise !== null) return closePromise;
			closePromise = new Promise<void>((resolve, reject) => {
				settleClose = resolve;
				failClose = reject;
				startClose();
			});
			return closePromise;
		},
		onMessage(handler: (bytes: Buffer) => void): () => void {
			return requireInner().onMessage(handler);
		},
	};
	return {
		hook(channel) {
			inner = channel;
			return wrapper;
		},
		closeStarted,
		resolveClose() {
			void requireInner().close().catch(() => undefined).then(() => settleClose());
		},
		rejectClose() {
			void requireInner().close().catch(() => undefined).then(() => {
				failClose(new Error("synthetic local close failure"));
			});
		},
		holdSends() {
			holding = true;
		},
		get heldSendCount() {
			return heldSends;
		},
	};
}

function readPreferencesJson(fixture: ReturnType<typeof createOwnedAgentDir>): Record<string, unknown> {
	return JSON.parse(readFileSync(fixture.preferencesPath, "utf8")) as Record<string, unknown>;
}

interface ListenerCloseControl {
	/** Report a completed close callback while the listener is still bound. */
	arm(): void;
	/** Hold every close callback until `releaseAll()` is called. */
	hold(): void;
	/** Invoke every held close callback while the listener is still bound. */
	releaseAll(): void;
	/** Resolves when the first close callback is held. */
	readonly closeHeld: Promise<void>;
	/** How many HTTPS listeners the coordinator constructed. */
	readonly created: number;
	/** Restore the real factory and physically release every captured listener. */
	restore(): Promise<void>;
}

/**
 * Fixture-only mock of the EXACT owned HTTPS listener the coordinator
 * constructs. While armed, that server's own `close()` invokes the callback it
 * was given while the server is still listening; while holding, it defers the
 * callback until the test releases it. Both are teardown outcomes the
 * coordinator must never mistake for a settled release. Restoration puts the
 * real factory back and physically closes every captured listener (then settles
 * any still-held callback), so no test-owned socket or promise outlives the
 * fixture. No production transport code and no other server in the process is
 * affected.
 */
function controlledListenerClose(): ListenerCloseControl {
	const module = https as unknown as { createServer: typeof https.createServer };
	const originalCreateServer = module.createServer;
	const originalClose = net.Server.prototype.close;
	const captured: https.Server[] = [];
	const held: Array<() => void> = [];
	let mode: "pass" | "unconfirmed" | "hold" = "pass";
	let noteHeld: () => void = () => undefined;
	const closeHeld = new Promise<void>((resolve) => {
		noteHeld = resolve;
	});
	module.createServer = ((...args: unknown[]) => {
		const server = (originalCreateServer as (...rest: unknown[]) => https.Server)(...args);
		captured.push(server);
		Object.defineProperty(server, "close", {
			configurable: true,
			writable: true,
			value: (callback?: (error?: Error) => void): https.Server => {
				if (mode === "pass") return originalClose.call(server, callback) as https.Server;
				const settle = (): void => callback?.();
				if (mode === "unconfirmed") {
					settle();
					return server;
				}
				held.push(settle);
				noteHeld();
				return server;
			},
		});
		return server;
	}) as typeof https.createServer;
	return {
		arm() {
			mode = "unconfirmed";
		},
		hold() {
			mode = "hold";
		},
		releaseAll() {
			for (const settle of held.splice(0)) settle();
		},
		closeHeld,
		get created() {
			return captured.length;
		},
		async restore() {
			mode = "pass";
			module.createServer = originalCreateServer;
			for (const server of captured) {
				if (!server.listening) continue;
				server.closeAllConnections?.();
				await new Promise<void>((resolve) => {
					originalClose.call(server, () => resolve());
				});
			}
			// A callback still held reports completion only after its socket is
			// physically released, so the fixture leaves no dangling promise.
			this.releaseAll();
			captured.length = 0;
		},
	};
}

test("sidebar consent windows keep the real human window plus finite reply overhead", () => {
	assert.equal(PEER_UI_CONSENT_WINDOW_MS, 120_000);
	assert.equal(PEER_UI_PAIRING_RESPONSE_TIMEOUT_MS, 150_000);
	assert.ok(PEER_UI_PAIRING_RESPONSE_TIMEOUT_MS > PEER_UI_CONSENT_WINDOW_MS);
	assert.equal(DEFAULT_PEER_PREFERENCES.hosting.enabled, false);
	assert.equal(DEFAULT_PEER_PREFERENCES.autoReconnect, false);
	assert.equal(DEFAULT_PEER_PREFERENCES.bellEnabled, true);
});

test("a fresh sidebar reads honest defaults, creates nothing, and saves settings without an identity", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	const snapshot = side.coordinator.read();
	assert.equal(snapshot.status, "ready");
	assert.deepEqual(snapshot.settings, {
		hostingEnabled: false,
		bindHost: "",
		bindPort: null,
		autoReconnect: false,
		bellEnabled: true,
		// A genuinely new installation reports both deliberately default-on flags and
		// the separate remote review configuration opt-in Off by default.
		viewerNativeInputEnabled: true,
		remoteHistoryDeleteEnabled: true,
		remoteReviewSettingsEnabled: false,
		bidirectionalSyncEnabled: false,
		relayHostsEnabled: false,
		allowHostRelay: false,
		interSessionCommunicationEnabled: false,
	});
	assert.equal(side.coordinator.readRemoteHistoryDeleteEnabled(), true);
	assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), false);
	assert.equal(snapshot.identityFingerprint, null);
	assert.deepEqual(snapshot.listener, { state: "off", host: null, port: null, message: null });
	assert.deepEqual(snapshot.hosts, []);
	assert.deepEqual(snapshot.trustedPeers, []);
	assert.deepEqual(snapshot.consents, []);
	assert.equal(existsSync(fixture.sessionHostDir), false, "starting reads state without creating anything");

	// A display preference is saved into its own private directory and never
	// requires an identity or the key/trust directory.
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.equal(side.coordinator.read().settings?.bellEnabled, false);
	assert.equal(side.coordinator.read().identityFingerprint, null);
	assert.equal(existsSync(fixture.peersDir), false, "saving settings does not create the key directory");
	assert.equal(existsSync(fixture.statePath), false, "saving settings does not generate an identity");
	assert.equal(existsSync(fixture.preferencesPath), true);

	await side.coordinator.close();
	const reopened = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	assert.equal(reopened.coordinator.read().settings?.bellEnabled, false);
	assert.equal(reopened.coordinator.read().identityFingerprint, null);
});

test("the product default platform policy supports saved settings and an explicit identity", async (t) => {
	// No injected policy: this uses the real `openPeerStateStore` entry point and
	// the real platform permission policy for both protected stores.
	const fixture = createOwnedAgentDir(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir });
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.equal(side.coordinator.read().settings?.bellEnabled, false);
	assert.equal(side.coordinator.read().identityFingerprint, null);
	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	assert.equal(side.coordinator.read().listener.state, "listening");
	assert.ok(side.coordinator.read().identityFingerprint);
});

test("explicit Enable creates one identity and a fresh listener on the same stored state", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const listening = side.coordinator.read();
	assert.equal(listening.listener.state, "listening");
	assert.equal(listening.listener.host, "127.0.0.1");
	assert.ok((listening.listener.port ?? 0) > 0, "the actual bound port is reported");
	assert.equal(listening.settings?.hostingEnabled, true);
	assert.equal(listening.settings?.bindHost, "127.0.0.1");
	assert.equal(listening.settings?.bindPort, 0, "the saved explicit value stays explicit");
	const fingerprint = listening.identityFingerprint;
	assert.ok(fingerprint, "explicit Enable initializes the identity");

	// Disabling keeps the saved bind intent; re-enabling constructs a fresh
	// transport on the same identity and stores.
	await side.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	assert.equal(side.coordinator.read().listener.state, "off");
	assert.equal(side.coordinator.read().settings?.hostingEnabled, false);
	assert.equal(side.coordinator.read().settings?.bindHost, "127.0.0.1");
	assert.equal(side.coordinator.read().settings?.bindPort, 0);
	assert.equal(side.coordinator.read().identityFingerprint, fingerprint);

	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	assert.equal(side.coordinator.read().listener.state, "listening");
	assert.equal(side.coordinator.read().identityFingerprint, fingerprint);
});

test("saved hosting never regenerates a missing identity at startup", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const store = openPeerPreferencesStoreWithPermissions({
		agentDir: fixture.agentDir,
		permissions: createPeerProtectionTestPolicy(),
	});
	store.write({
		...DEFAULT_PEER_PREFERENCES,
		hosting: { enabled: true, bindHost: "127.0.0.1", bindPort: port },
	});
	store.close();
	assert.equal(existsSync(fixture.statePath), false);

	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	const snapshot = side.coordinator.read();
	assert.equal(snapshot.settings?.hostingEnabled, true);
	assert.equal(snapshot.listener.state, "error");
	assert.match(snapshot.listener.message ?? "", /identity that is no longer present/);
	assert.equal(snapshot.identityFingerprint, null);
	assert.equal(existsSync(fixture.statePath), false, "startup must not generate an identity");
	await assertRefused(port);
});

test("one-time pairing, independent directions, and current owner metadata survive reconstruction", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	await b.inventory.setRows([rowView("one")]);
	const bPort = b.coordinator.read().listener.port as number;

	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		inventory: createFakeInventory(),
		testHooks: hooks(),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);

	const connected = await waitConnected(a, "A's connected metadata roster");
	const host = connected.hosts?.[0];
	assert.ok(host);
	assert.equal(host.fingerprint, b.coordinator.read().identityFingerprint);
	assert.equal(host.previouslyConnected, true);
	assert.equal(host.reconnectSuppressed, false);
	assert.equal(host.roster.state, "current");
	const rows = host.roster.rows;
	assert.ok(rows);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.id, "one");
	assert.equal(rows[0]?.workspace, SECRET_WORKSPACE);
	assert.equal((rows[0] as unknown as Record<string, unknown>).agentDir, undefined);
	assert.equal(a.inventory.activeWatches, 0, "metadata comes from the owner, never a local proxy");
	// `read()`/`onChange` hand out immutable display state end to end.
	assert.equal(Object.isFrozen(connected), true);
	assert.equal(Object.isFrozen(connected.settings), true);
	assert.equal(Object.isFrozen(host), true);
	assert.equal(Object.isFrozen(host.roster), true);
	assert.equal(Object.isFrozen(host.roster.rows), true);
	assert.equal(Object.isFrozen(rows[0]), true);
	assert.throws(() => {
		(rows[0] as { label: string }).label = "mutated";
	}, TypeError);
	assert.notEqual(host.roster.rows?.[0]?.label, "mutated");
	assert.equal(Object.isFrozen(a.coordinator.read().trustedPeers), true);

	// Directions are independent: A has authorized nothing inbound; B holds A's
	// exact key plus its own inbound grant.
	assert.deepEqual(a.coordinator.read().trustedPeers, []);
	const bTrust = b.coordinator.read().trustedPeers;
	assert.ok(bTrust);
	assert.equal(bTrust.length, 1);
	assert.equal(bTrust[0]?.hasInboundGrant, true);
	assert.equal(bTrust[0]?.fingerprint, a.coordinator.read().identityFingerprint);
	assert.equal(b.log.arrivals.length, 1, "one arrival signal for one new incoming handle");

	// Reconstruct A from the same protected stores: connecting again must not ask
	// for either consent again.
	const arrivalsBefore = b.log.arrivals.length;
	await a.coordinator.close();
	const reopened = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		inventory: createFakeInventory(),
		testHooks: hooks(),
	});
	const reopenedHost = reopened.coordinator.read().hosts?.[0];
	assert.ok(reopenedHost);
	assert.equal(reopenedHost.id, hostId);
	assert.equal(reopenedHost.previouslyConnected, true);
	assert.ok(reopenedHost.fingerprint, "the remembered key survived reconstruction");
	await reopened.coordinator.perform({ type: "peer-connect", hostId });
	expectNoConsentRecorded(reopened);
	assert.equal(b.log.arrivals.length, arrivalsBefore);
	const reconnected = await waitConnected(reopened, "the reconstructed connection's roster");
	assert.equal(reconnected.hosts?.[0]?.roster.rows?.length, 1);
});

test("reverse grant requires a live approval, survives listener changes and persists independently", async (t) => {
	const { agentDir } = createOwnedAgentDir(t);
	const a = await startCoordinator(t, { agentDir, testHooks: hooks() });
	const b = await bindHost(t, createOwnedAgentDir(t).agentDir, 0);
	const id = await addDestination(a, "B", b.coordinator.read().listener.port!);
	await a.coordinator.perform({ type: "peer-bidirectional-sync", enabled: true });
	await connectWithApprovals(a, b, id);
	assert.deepEqual(a.coordinator.read().consents, []);
	assert.deepEqual(b.coordinator.read().hosts, []);
	const toggle = (enabled: boolean) => b.coordinator.perform({ type: "peer-bidirectional-sync", enabled });
	const request = async () => {
		await toggle(true);
		const snapshot = await a.log.waitFor((s) => s.consents.length > 0, "reverse request");
		const consent = snapshot.consents[0];
		assert.equal(consent.kind, "incoming");
		assert.equal(consent.fingerprint, b.coordinator.read().identityFingerprint);
		return consent.id;
	};
	const stale = await request();
	await toggle(false);
	await a.log.waitFor((s) => s.consents.length === 0, "withdrawn reverse request");
	assert.equal(a.coordinator.decideConsent(stale, "approve"), false);
	assert.equal(a.coordinator.decideConsent(await request(), "deny"), true);
	assert.deepEqual(a.coordinator.read().trustedPeers, []);
	assert.equal(a.coordinator.read().hosts?.[0].roster.state, "current");
	await toggle(false);
	assert.equal(a.coordinator.decideConsent(await request(), "approve"), true);
	await waitConnected(b, "reverse roster on the same connection");
	await a.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	await a.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	await a.inventory.setRows([rowView("still-live")]);
	await b.log.waitFor((s) => s.hosts?.[0]?.roster.rows?.[0]?.id === "still-live", "reverse after listener changes");
	await a.coordinator.close();
	await b.log.waitFor((s) => s.hosts?.length === 0, "reverse disconnected");
	const reopened = await startCoordinator(t, { agentDir, testHooks: hooks() });
	await reopened.coordinator.perform({ type: "peer-connect", hostId: id });
	await waitConnected(b, "reverse using saved permission");
	expectNoConsentRecorded(reopened);
	await toggle(false);
	await b.log.waitFor((s) => s.hosts?.length === 0, "reverse disabled");
	assert.equal(reopened.coordinator.read().hosts?.[0].roster.state, "current");
	await reopened.coordinator.close();
	await b.coordinator.close();
});

test("a denied or expired receiving approval is terminal and creates no trust", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0, { consentWindowMs: 2_000 });
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ consentWindowMs: 2_000 }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId, { approveServerKey: true, decideIncoming: "deny" });

	const failed = await a.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "error",
		"the denied pairing's terminal state",
	);
	assert.match(failed.hosts?.[0]?.message ?? "", /denied/);
	assert.equal(failed.hosts?.[0]?.fingerprint, null);
	assert.equal(failed.hosts?.[0]?.previouslyConnected, false);
	assert.deepEqual(b.coordinator.read().trustedPeers, []);
	assert.deepEqual(b.coordinator.read().consents, []);
});

test("an expired remote human window is reported as expiry, not as a grant or a retry loop", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0, { consentWindowMs: 250 });
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ consentWindowMs: 2_000 }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	const connecting = a.coordinator.perform({ type: "peer-connect", hostId });
	const keySnapshot = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use consent",
	);
	const keyConsent = consentsOf(keySnapshot, "server-key")[0];
	assert.ok(keyConsent);
	assert.equal(a.coordinator.decideConsent(keyConsent.id, "approve"), true);
	// The receiving human window elapses with no decision; settlement is
	// event-wise, so the alert clears without any polling.
	await b.log.waitFor((snapshot) => snapshot.consents.length === 0, "the expired incoming consent", 5_000);
	await connecting;
	const failed = await a.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "error",
		"the expired pairing's terminal state",
	);
	assert.match(failed.hosts?.[0]?.message ?? "", /expired/);
	assert.equal(failed.hosts?.[0]?.fingerprint, null);
});

test("Auto restores the hub after a mesh migration and keeps the direct spoke suppressed", async (t) => {
	const { agentDir } = createOwnedAgentDir(t);
	const a = await startCoordinator(t, { agentDir, testHooks: hooks() });
	const b = await bindHost(t, createOwnedAgentDir(t).agentDir, 0);
	const c = await bindHost(t, createOwnedAgentDir(t).agentDir, 0);
	await c.inventory.setRows([rowView("studio")]);
	const cPort = c.coordinator.read().listener.port!;
	const hub = await addDestination(a, "Hub", b.coordinator.read().listener.port!);
	const direct = await addDestination(a, "Studio", cPort);
	await connectWithApprovals(a, b, hub);
	await connectWithApprovals(a, c, direct);
	await connectWithApprovals(b, c, await addDestination(b, "Shared", cPort));
	await b.coordinator.perform({ type: "peer-relay-hosts", enabled: true });
	await c.coordinator.perform({ type: "peer-allow-host-relay", enabled: true });
	await a.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	await a.coordinator.perform({ type: "peer-disconnect", hostId: direct });
	const viaHub = (s: ReturnType<typeof a.coordinator.read>) =>
		s.hosts?.some((h) => h.id === direct && h.relayLabel === "Hub"
			&& h.label === "Studio" && h.roster.rows?.[0]?.id === "studio") === true;
	await a.log.waitFor(viaHub, "relay fallback with saved friendly name");
	await a.coordinator.close();

	const again = await startCoordinator(t, { agentDir, testHooks: hooks({ autoReconnectDelaysMs: [40, 40] }) });
	await again.log.waitFor(viaHub, "automatically restored hub and relay view");
	await delay(200);
	const snapshot = again.coordinator.read();
	assert.equal(snapshot.settings?.autoReconnect, true);
	assert.equal(snapshot.savedHosts?.find((h) => h.id === hub)?.state, "connected");
	const suppressed = snapshot.savedHosts?.find((h) => h.id === direct);
	assert.equal(suppressed?.state, "disconnected");
	assert.equal(suppressed?.reconnectSuppressed, true);
	assert.equal(snapshot.hosts?.length, 2);
	assert.equal(viaHub(snapshot), true);
	for (const published of again.log.snapshots) {
		const link = (published.savedHosts ?? published.hosts)?.find((h) => h.id === direct);
		if (link) assert.equal(link.state, "disconnected", "the direct socket never even starts");
	}
	expectNoConsentRecorded(again);
	await again.coordinator.close();
	await b.coordinator.close();
	await c.coordinator.close();
});

test("explicit Disconnect suppresses Auto recovery across restart until an explicit Connect", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");

	await a.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	await a.coordinator.perform({ type: "peer-disconnect", hostId });
	const disconnected = a.coordinator.read();
	assert.equal(disconnected.hosts?.[0]?.state, "disconnected");
	assert.equal(disconnected.hosts?.[0]?.reconnectSuppressed, true);
	assert.equal(disconnected.hosts?.[0]?.previouslyConnected, true);
	assert.ok(disconnected.hosts?.[0]?.fingerprint, "Disconnect preserves the remembered key");

	const arrivalsBefore = b.log.arrivals.length;
	await a.coordinator.close();
	const reopened = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ autoReconnectDelaysMs: [40, 40] }),
	});
	const reopenedHost = reopened.coordinator.read().hosts?.[0];
	assert.ok(reopenedHost);
	assert.equal(reopened.coordinator.read().settings?.autoReconnect, true);
	assert.equal(reopenedHost.reconnectSuppressed, true);
	await delay(200);
	assert.equal(reopened.coordinator.read().hosts?.[0]?.state, "disconnected");
	assert.equal(b.log.arrivals.length, arrivalsBefore, "suppressed recovery never pairs");

	// Explicit Connect re-arms without new consent (the association is intact).
	await reopened.coordinator.perform({ type: "peer-connect", hostId });
	expectNoConsentRecorded(reopened);
	await waitConnected(reopened, "the re-armed connection");
	assert.equal(reopened.coordinator.read().hosts?.[0]?.reconnectSuppressed, false);

	await reopened.coordinator.close();
	const again = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ autoReconnectDelaysMs: [40, 40] }),
	});
	assert.equal(again.coordinator.read().hosts?.[0]?.reconnectSuppressed, false);
});

test("Auto recovers a previously connected trusted host after loss, and Auto off keeps healthy sessions", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const b = await bindHost(t, bFixture.agentDir, port);
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ autoReconnectDelaysMs: [400, 400, 400] }),
	});
	const hostId = await addDestination(a, "B laptop", port);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");
	await a.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });

	const arrivalsBefore = b.log.arrivals.length;
	const consentMark = a.log.snapshots.length;
	await b.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	await a.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "retrying",
		"the automatic retry after an unexpected loss",
	);
	// The owner comes back on the same explicit port before the owned attempt.
	await b.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: String(port) });
	const recovered = await waitConnected(a, "automatic recovery without a new consent");
	assert.equal(recovered.hosts?.[0]?.reconnectSuppressed, false);
	expectNoConsentRecorded(a, consentMark);
	assert.equal(b.log.arrivals.length, arrivalsBefore, "known-pin recovery never prompts for approval");

	// A restart with the remembered Auto toggle reconnects the previously
	// connected, still-trusted destination at startup without any new consent.
	await a.coordinator.close();
	const restarted = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ autoReconnectDelaysMs: [40, 40, 40] }),
	});
	assert.equal(restarted.coordinator.read().settings?.autoReconnect, true);
	await waitConnected(restarted, "startup automatic recovery");
	expectNoConsentRecorded(restarted);

	// Auto off cancels retries but leaves the healthy connection alone.
	await restarted.coordinator.perform({ type: "peer-auto-reconnect", enabled: false });
	await delay(100);
	assert.equal(restarted.coordinator.read().hosts?.[0]?.state, "connected");
	assert.equal(restarted.coordinator.read().hosts?.[0]?.roster.state, "current");

	await b.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	await restarted.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "disconnected",
		"the loss state with Auto off",
	);
	await delay(200);
	assert.equal(restarted.coordinator.read().hosts?.[0]?.state, "disconnected", "Auto off never retries");
});

// Virtualize only the retry timer. Dials, trust checks and authentication stay real.
function createVirtualRetryClock() {
	let now = 0;
	let pending: { due: number; operation: () => void } | null = null;
	const delays: number[] = [];
	return {
		delays,
		get pending() { return pending !== null; },
		schedule(operation: () => void, delayMs: number) {
			delays.push(delayMs);
			assert.equal(pending, null, "only one retry timer per destination");
			const entry = { due: now + delayMs, operation };
			pending = entry;
			return { cancel() { if (pending === entry) pending = null; } };
		},
		advance(ms: number) {
			now += ms;
			while (pending !== null && pending.due <= now) {
				const entry = pending;
				pending = null;
				entry.operation();
			}
		},
	};
}

async function offlineAutoPeer(t: TestContext) {
	const port = await reserveLoopbackPort(t);
	const b = await bindHost(t, createOwnedAgentDir(t).agentDir, port);
	const clock = createVirtualRetryClock();
	const a = await startCoordinator(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		testHooks: hooks({ autoRetryScheduler: clock.schedule }),
	});
	const hostId = await addDestination(a, "B laptop", port);
	await connectWithApprovals(a, b, hostId);
	const connected = await waitConnected(a, "the initial connection");
	const fingerprint = connected.hosts?.[0]?.fingerprint;
	assert.ok(fingerprint);
	await a.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });

	async function takeOffline() {
		await b.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
		await a.log.waitFor((snapshot) => snapshot.hosts?.[0]?.state === "retrying", "retry after loss");
		assert.equal(clock.delays.at(-1), 1_000, "authenticated success resets backoff");
	}
	await takeOffline();

	async function failRetry(ms: number) {
		const before = clock.delays.length;
		assert.equal(clock.delays.at(-1), ms);
		clock.advance(ms);
		assert.equal(clock.pending, false, "no timer during the dial");
		await a.log.waitFor((snapshot) => snapshot.hosts?.[0]?.state === "retrying", "retry after refused dial");
		assert.equal(clock.delays.length, before + 1);
	}
	for (const ms of [1_000, 2_000, 4_000, 8_000, 15_000]) await failRetry(ms);
	assert.equal(clock.delays.at(-1), 30_000);
	assert.ok(clock.pending);
	return { a, b, port, hostId, fingerprint, clock, takeOffline, failRetry };
}

test("Auto reconnect survives hours at the cap, wakes without a burst and resets after authenticated recovery", async (t) => {
	const { a, b, port, fingerprint, clock, takeOffline, failRetry } = await offlineAutoPeer(t);
	for (let i = 0; i < 240; i++) await failRetry(30_000);
	assert.equal(a.coordinator.read().hosts?.[0]?.state, "retrying");
	assert.equal(clock.delays.at(-1), 30_000);

	// Wake three hours late with the endpoint still down. Only one dial is due.
	const mark = a.log.snapshots.length;
	const before = clock.delays.length;
	clock.advance(3 * 60 * 60 * 1_000);
	await a.log.waitFor((snapshot) => snapshot.hosts?.[0]?.state === "retrying", "retry after wake");
	assert.equal(clock.delays.length, before + 1);
	assert.equal(clock.delays.at(-1), 30_000);
	assert.ok(a.log.snapshots.slice(mark).some((snapshot) => snapshot.hosts?.[0]?.state === "connecting"));
	clock.advance(29_999);
	assert.ok(clock.pending);

	await b.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: String(port) });
	clock.advance(1);
	const recovered = await waitConnected(a, "automatic recovery with no input");
	assert.equal(recovered.hosts?.[0]?.fingerprint, fingerprint);
	assert.equal(clock.pending, false);
	expectNoConsentRecorded(a, mark);
	await takeOffline();

	// Re-evaluating eligibility during a dial must not arm a competing timer.
	clock.advance(1_000);
	assert.equal(a.coordinator.read().hosts?.[0]?.state, "connecting");
	await a.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	assert.equal(clock.pending, false);
	await a.log.waitFor((snapshot) => snapshot.hosts?.[0]?.state === "retrying", "retry after in-flight Auto enable");
	assert.ok(clock.pending);
});

for (const stop of ["Disconnect", "Auto off", "Remove", "close"] as const) {
	test(`${stop} cancels a capped automatic retry`, async (t) => {
		const { a, clock, hostId } = await offlineAutoPeer(t);
		const before = clock.delays.length;
		switch (stop) {
			case "Disconnect":
				await a.coordinator.perform({ type: "peer-disconnect", hostId });
				assert.equal(a.coordinator.read().hosts?.[0]?.reconnectSuppressed, true);
				break;
			case "Auto off":
				await a.coordinator.perform({ type: "peer-auto-reconnect", enabled: false });
				assert.equal(a.coordinator.read().hosts?.[0]?.state, "disconnected");
				break;
			case "Remove":
				await a.coordinator.perform({ type: "peer-remove", hostId });
				assert.deepEqual(a.coordinator.read().hosts, []);
				break;
			case "close":
				await a.coordinator.close();
				break;
		}
		assert.equal(clock.pending, false);
		clock.advance(3_600_000);
		assert.equal(clock.delays.length, before);
	});
}

test("Auto reconnect stops at a changed host key without prompting or replacing the pin", async (t) => {
	const { a, port, fingerprint, clock } = await offlineAutoPeer(t);
	const replacement = await bindHost(t, createOwnedAgentDir(t).agentDir, port);
	const mark = a.log.snapshots.length;
	clock.advance(30_000);
	const failed = await a.log.waitFor((snapshot) => snapshot.hosts?.[0]?.state === "error", "terminal key refusal");
	assert.match(failed.hosts?.[0]?.message ?? "", /key changed/);
	assert.equal(failed.hosts?.[0]?.fingerprint, fingerprint);
	expectNoConsentRecorded(a, mark);
	assert.equal(replacement.log.arrivals.length, 0);
	assert.equal(clock.pending, false);
	clock.advance(3_600_000);
	assert.equal(a.coordinator.read().hosts?.[0]?.state, "error");
});

test("Remove forgets only this side's endpoint and key; the other host's grant and work stay", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	await b.inventory.setRows([rowView("one")]);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");

	await a.coordinator.perform({ type: "peer-remove", hostId });
	assert.deepEqual(a.coordinator.read().hosts, []);
	assert.equal(a.coordinator.read().settings?.hostingEnabled, false);
	assert.equal(b.coordinator.read().listener.state, "listening", "Remove never stops the other host");
	const bTrust = b.coordinator.read().trustedPeers;
	assert.ok(bTrust);
	assert.equal(bTrust.length, 1);
	assert.equal(bTrust[0]?.hasInboundGrant, true, "Remove never revokes the remote receiving grant");
	await b.inventory.setRows([rowView("one"), rowView("two")]);
	assert.equal(b.coordinator.read().listener.state, "listening");
	assertInventoryServes(b.inventory, 2);

	// Re-adding the same endpoint requires a fresh LOCAL key confirmation. The
	// other host's association was never revoked, so its own approval is not
	// asked for again: re-pairing is idempotent on the receiving side.
	const newHostId = await addDestination(a, "B laptop", bPort);
	assert.notEqual(newHostId, hostId);
	assert.equal(a.coordinator.read().hosts?.[0]?.fingerprint, null);
	const consentMark = a.log.snapshots.length;
	await connectWithApprovals(a, b, newHostId, { approveServerKey: true });
	await waitConnected(a, "the re-added destination");
	assert.equal(
		a.log.snapshots.slice(consentMark).some((snapshot) => consentsOf(snapshot, "server-key").length > 0),
		true,
		"re-adding requires the local first-use confirmation again",
	);
	assert.equal(b.log.arrivals.length, 1, "the surviving remote association is not asked to approve again");
});

test("local Revoke removes only the receiving permission and never stops owner work", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	await b.inventory.setRows([rowView("one")]);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");
	const peerId = b.coordinator.read().trustedPeers?.[0]?.id;
	assert.ok(peerId);

	await b.coordinator.perform({ type: "peer-revoke", peerId });
	assert.deepEqual(b.coordinator.read().trustedPeers, []);
	assert.equal(b.coordinator.read().listener.state, "listening", "Revoke never stops the listener");
	await b.inventory.setRows([rowView("one"), rowView("two")]);
	assertInventoryServes(b.inventory, 2);

	// A's observations become last-observed, not current and not empty.
	const stale = await a.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.roster.state === "stale",
		"A's stale projection after the revocation",
	);
	assert.equal(stale.hosts?.[0]?.roster.rows?.length, 1);
	assert.equal(stale.hosts?.[0]?.state, "connected", "metadata revocation is not a transport teardown");
	assert.deepEqual(a.coordinator.read().trustedPeers, [], "the opposite direction is unchanged");

	// Revoking an unknown handle changes nothing and reports a safe notice.
	await b.coordinator.perform({ type: "peer-revoke", peerId });
	assert.match(b.coordinator.read().notice ?? "", /no longer available/);
});

test("a changed host key is terminal, is never overwritten, and re-confirms only after Remove", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const b = await bindHost(t, bFixture.agentDir, port);
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", port);
	await connectWithApprovals(a, b, hostId);
	const connected = await waitConnected(a, "the initial connection");
	const originalFingerprint = connected.hosts?.[0]?.fingerprint;
	assert.ok(originalFingerprint);
	await a.coordinator.close();
	await b.coordinator.close();

	// A new owner identity on the same endpoint is exactly the changed-key case.
	const replacementFixture = createOwnedAgentDir(t);
	const replacement = await bindHost(t, replacementFixture.agentDir, port);
	const arrivalsBefore = replacement.log.arrivals.length;
	const reopened = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ autoReconnectDelaysMs: [40, 40] }),
	});
	const suppressed = reopened.coordinator.read().hosts?.[0];
	assert.ok(suppressed);
	assert.equal(suppressed.fingerprint, originalFingerprint);
	await reopened.coordinator.perform({ type: "peer-connect", hostId });
	const failed = await reopened.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "error",
		"the changed-key terminal state",
	);
	assert.match(failed.hosts?.[0]?.message ?? "", /key changed/);
	assert.equal(failed.hosts?.[0]?.fingerprint, originalFingerprint, "the pin is never replaced");
	assert.equal(replacement.log.arrivals.length, arrivalsBefore, "no automatic re-pair or consent prompt");
	assert.deepEqual(replacement.coordinator.read().trustedPeers, []);

	// Only an explicit local Remove forgets the pin and allows a fresh approval.
	await reopened.coordinator.perform({ type: "peer-remove", hostId });
	const newHostId = await addDestination(reopened, "B laptop", port);
	await connectWithApprovals(reopened, replacement, newHostId);
	await waitConnected(reopened, "the deliberately re-confirmed destination");
});

// ---------------------------------------------------------------------------
// Saved destination address edit (#688): save the new address, retire the old
// endpoint, and reconnect it explicitly once.
// ---------------------------------------------------------------------------

test("an address edit retires the live old endpoint and never dials it again", async (t) => {
	const clientFixture = createOwnedAgentDir(t);
	const ownerFixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	// The owner STAYS reachable at the old address, so any successful connection
	// after the edit would prove the old endpoint was dialed. It is not.
	const owner = await bindHostAt(t, ownerFixture.agentDir, "127.0.0.1", port);
	const oldChannel = controlledChannel();
	let wrapped = 0;
	const client = await startCoordinator(t, {
		agentDir: clientFixture.agentDir,
		testHooks: hooks({
			wrapClientChannel: (channel) => {
				wrapped += 1;
				return wrapped === 1 ? oldChannel.hook(channel) : channel;
			},
		}),
	});
	const hostId = await addDestination(client, "B laptop", port);
	await connectWithApprovals(client, owner, hostId);
	const connected = await waitConnected(client, "the initial connection at the old address");
	const pin = connected.hosts?.[0]?.fingerprint;
	assert.ok(pin);
	const arrivalsBefore = owner.log.arrivals.length;

	// Nothing listens at the new address, so the reconnect can only fail — and
	// only after the old endpoint's own resources were retired.
	await client.coordinator.perform({
		type: "peer-edit-host",
		hostId,
		expectedHost: "127.0.0.1",
		expectedPort: port,
		host: "127.0.0.2",
	});
	const retired = await Promise.race([
		oldChannel.closeStarted.then(() => "closed" as const),
		delay(5_000).then(() => "timeout" as const),
	]);
	oldChannel.resolveClose();
	assert.equal(retired, "closed", "the edit retires the old endpoint's owned channel");
	await client.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "disconnected",
		"the refused explicit reconnect at the new address",
	);
	const after = client.coordinator.read();
	assert.equal(after.hosts?.[0]?.host, "127.0.0.2", "the new address is adopted once it is saved");
	assert.equal(after.hosts?.[0]?.port, port, "the port never moves");
	assert.equal(after.hosts?.[0]?.label, "B laptop");
	assert.equal(after.hosts?.[0]?.fingerprint, pin, "the remembered key belongs to the destination");
	assert.equal(after.hosts?.[0]?.previouslyConnected, true, "connection history is preserved");
	assert.notEqual(after.hosts?.[0]?.roster.state, "current",
		"the retired destination's roster is no longer current");
	assert.equal(owner.log.arrivals.length, arrivalsBefore, "the old address is never dialed again");
});

test("a saved address edit reaches the new address through one normal explicit Connect", async (t) => {
	const clientFixture = createOwnedAgentDir(t);
	const ownerFixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const newHost = await alternateLoopbackHost();
	// Only the new address is reachable; the saved one is not.
	const owner = await bindHostAt(t, ownerFixture.agentDir, newHost, port);
	const client = await startCoordinator(t, { agentDir: clientFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(client, "B laptop", port);
	assert.equal(client.coordinator.read().hosts?.[0]?.host, "127.0.0.1");

	const editing = client.coordinator.perform({
		type: "peer-edit-host",
		hostId,
		expectedHost: "127.0.0.1",
		expectedPort: port,
		host: newHost,
	});
	// The gesture's reconnect is the ordinary explicit Connect path: it asks for
	// the local first-use key and the owner's approval like any other Connect.
	const withKey = await client.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use server-key consent of the reconnect",
	);
	const keyConsent = consentsOf(withKey, "server-key")[0];
	assert.ok(keyConsent);
	assert.equal(client.coordinator.decideConsent(keyConsent.id, "approve"), true);
	const withIncoming = await owner.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length > 0,
		"the receiving pairing consent of the reconnect",
	);
	const incoming = consentsOf(withIncoming, "incoming")[0];
	assert.ok(incoming);
	assert.equal(owner.coordinator.decideConsent(incoming.id, "approve"), true);
	await editing;

	const moved = await waitConnected(client, "the explicit reconnect reaches the new address");
	assert.equal(moved.hosts?.[0]?.host, newHost);
	assert.equal(moved.hosts?.[0]?.port, port);
	assert.ok(moved.hosts?.[0]?.fingerprint, "the new address's key is confirmed once, by the Connect");
	const persisted = readPreferencesJson(clientFixture).destinations as Record<string, unknown>[];
	assert.equal(persisted[0]?.host, newHost, "the new address is what persists");
});

test("an address edit preserves the port, flags, other destinations, and hosting across a reopen", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	const studio = await addDestination(side, "studio mac", 7001);
	const laptop = await addDestination(side, "laptop", 7002);
	assert.notEqual(studio, laptop);
	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	await side.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	// A persisted Disconnect suppression is one of the facts the edit must keep.
	await side.coordinator.perform({ type: "peer-disconnect", hostId: laptop });

	await side.coordinator.perform({
		type: "peer-edit-host",
		hostId: studio,
		expectedHost: "127.0.0.1",
		expectedPort: 7001,
		host: "studio.internal",
	});
	const saved = side.coordinator.read();
	const moved = saved.hosts?.find((host) => host.id === studio);
	assert.ok(moved);
	assert.equal(moved.host, "studio.internal");
	assert.equal(moved.port, 7001, "the port is preserved by the edit");
	assert.equal(moved.label, "studio mac", "the label is preserved by the edit");
	assert.equal(moved.reconnectSuppressed, false, "the edit neither sets nor clears suppression");
	const kept = saved.hosts?.find((host) => host.id === laptop);
	assert.ok(kept);
	assert.deepEqual(
		[kept.host, kept.port, kept.label, kept.reconnectSuppressed, kept.previouslyConnected],
		["127.0.0.1", 7002, "laptop", true, false],
		"the other destination is untouched, including its saved suppression",
	);
	assert.equal(saved.settings?.hostingEnabled, true);
	assert.equal(saved.settings?.bellEnabled, false);
	assert.equal(saved.settings?.autoReconnect, true);
	assert.equal(saved.listener.state, "listening");

	await side.coordinator.close();
	const reopened = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	const persisted = reopened.coordinator.read();
	const reopenedMoved = persisted.hosts?.find((host) => host.id === studio);
	assert.ok(reopenedMoved);
	assert.deepEqual(
		[reopenedMoved.host, reopenedMoved.port, reopenedMoved.label, reopenedMoved.reconnectSuppressed],
		["studio.internal", 7001, "studio mac", false],
		"the edit round-trips through a fresh handle with only the address changed",
	);
	const reopenedKept = persisted.hosts?.find((host) => host.id === laptop);
	assert.deepEqual(
		[reopenedKept?.host, reopenedKept?.port, reopenedKept?.label, reopenedKept?.reconnectSuppressed],
		["127.0.0.1", 7002, "laptop", true],
	);
	assert.equal(persisted.settings?.hostingEnabled, true);
	assert.equal(persisted.listener.state, "listening", "the listener keeps its saved hosting intent");
});

test("an address edit refuses an invalid address, an unknown destination, and a stale drawn endpoint", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(side, "B laptop", 7000);
	const unchanged = (): void => {
		const host = side.coordinator.read().hosts?.[0];
		assert.ok(host);
		assert.deepEqual([host.host, host.port, host.label], ["127.0.0.1", 7000, "B laptop"]);
	};

	await side.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: 7000, host: "   ",
	});
	assert.match(side.coordinator.read().notice ?? "", /explicit destination address/);
	unchanged();

	await side.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: 7000, host: "bad host",
	});
	assert.match(side.coordinator.read().notice ?? "", /explicit destination address/);
	unchanged();

	await side.coordinator.perform({
		type: "peer-edit-host",
		hostId: "removed-destination",
		expectedHost: "127.0.0.1",
		expectedPort: 7000,
		host: "studio.internal",
	});
	assert.match(side.coordinator.read().notice ?? "", /no longer available/);
	unchanged();

	// The form was drawn against one exact endpoint: a destination re-addressed
	// or re-portedit meanwhile is stale, and its CURRENT endpoint is not overwritten.
	await side.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "10.0.0.9", expectedPort: 7000, host: "studio.internal",
	});
	assert.match(side.coordinator.read().notice ?? "", /changed while its address was being edited/);
	unchanged();

	await side.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: 7001, host: "studio.internal",
	});
	assert.match(side.coordinator.read().notice ?? "", /changed while its address was being edited/);
	unchanged();

	// A destination removed while the form was open is unknown, not re-created.
	await side.coordinator.perform({ type: "peer-remove", hostId });
	await side.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: 7000, host: "studio.internal",
	});
	assert.match(side.coordinator.read().notice ?? "", /no longer available/);
	assert.deepEqual(side.coordinator.read().hosts, []);
});

test("a refused address save changes nothing on disk or in memory and reconnects nothing", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const policy = createPeerProtectionTestPolicy();
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: { preferencesPermissions: policy, peerStatePermissions: createPeerProtectionTestPolicy() },
	});
	const hostId = await addDestination(side, "B laptop", 7000);
	const onDisk = readPreferencesJson(fixture).destinations as Record<string, unknown>[];
	assert.equal(onDisk[0]?.host, "127.0.0.1");

	policy.fail = (call) => call.operation === "protectCreatedFile";
	await side.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: 7000, host: "studio.internal",
	});
	assert.match(side.coordinator.read().notice ?? "", /could not be saved/);
	assert.equal(side.coordinator.read().hosts?.[0]?.host, "127.0.0.1",
		"an unsaved address is never adopted in this session");
	assert.equal((readPreferencesJson(fixture).destinations as Record<string, unknown>[])[0]?.host, "127.0.0.1",
		"the saved document still names the old address");
	assert.equal(side.coordinator.read().hosts?.[0]?.state, "disconnected",
		"a refused save reconnects nothing");
});

test("an unchanged address persists nothing and still performs the deliberate explicit Connect", async (t) => {
	const clientFixture = createOwnedAgentDir(t);
	const ownerFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, ownerFixture.agentDir, 0);
	const port = b.coordinator.read().listener.port as number;
	const client = await startCoordinator(t, { agentDir: clientFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(client, "B laptop", port);

	// The deliberate gesture is not awaited first: its reconnect is an ordinary
	// explicit Connect, and both approvals have to be made while it runs.
	const editing = client.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: port, host: "127.0.0.1",
	});
	// The address is the same, so nothing is rewritten and nothing of an old
	// endpoint is retired; the deliberate gesture is still an explicit Connect.
	const withKey = await client.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use server-key consent",
	);
	const keyConsent = consentsOf(withKey, "server-key")[0];
	assert.ok(keyConsent);
	assert.equal(client.coordinator.decideConsent(keyConsent.id, "approve"), true);
	const withIncoming = await b.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length > 0,
		"the receiving pairing consent",
	);
	const incoming = consentsOf(withIncoming, "incoming")[0];
	assert.ok(incoming);
	assert.equal(b.coordinator.decideConsent(incoming.id, "approve"), true);
	await editing;

	const connected = await waitConnected(client, "the unchanged-address Connect");
	assert.equal(connected.hosts?.[0]?.host, "127.0.0.1");
	assert.equal(connected.hosts?.[0]?.port, port);
	const persisted = readPreferencesJson(clientFixture).destinations as Record<string, unknown>[];
	assert.equal(persisted[0]?.host, "127.0.0.1", "the unchanged address is not rewritten");
});

test("a changed server identity at the new address is refused with the existing terminal report", async (t) => {
	const clientFixture = createOwnedAgentDir(t);
	const ownerFixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const newHost = await alternateLoopbackHost();
	const owner = await bindHostAt(t, ownerFixture.agentDir, "127.0.0.1", port);
	const client = await startCoordinator(t, { agentDir: clientFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(client, "B laptop", port);
	await connectWithApprovals(client, owner, hostId);
	const connected = await waitConnected(client, "the initial connection");
	const pin = connected.hosts?.[0]?.fingerprint;
	assert.ok(pin);
	// The old locator is released and a DIFFERENT host identity takes the same
	// port at the new address.
	await owner.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	const replacementFixture = createOwnedAgentDir(t);
	const replacement = await bindHostAt(t, replacementFixture.agentDir, newHost, port);
	const arrivalsBefore = replacement.log.arrivals.length;
	const consentMark = client.log.snapshots.length;

	await client.coordinator.perform({
		type: "peer-edit-host", hostId, expectedHost: "127.0.0.1", expectedPort: port, host: newHost,
	});
	const failed = await client.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "error",
		"the changed-key terminal state at the new address",
	);
	assert.equal(failed.hosts?.[0]?.host, newHost, "the address itself is still saved");
	assert.match(failed.hosts?.[0]?.message ?? "", /key changed/);
	assert.equal(failed.hosts?.[0]?.fingerprint, pin, "the pin is never replaced by the new identity");
	expectNoConsentRecorded(client, consentMark);
	assert.equal(replacement.log.arrivals.length, arrivalsBefore, "no re-pair prompt is offered for the edit");
	assert.deepEqual(replacement.coordinator.read().trustedPeers, []);
});

test("an address edit to the same server identity reconnects with the remembered pin and no new approval", async (t) => {
	const clientFixture = createOwnedAgentDir(t);
	const ownerFixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const newHost = await alternateLoopbackHost();
	const ownPort = await reserveLoopbackPort(t);
	const owner = await bindHostAt(t, ownerFixture.agentDir, "127.0.0.1", port);
	const client = await startCoordinator(t, { agentDir: clientFixture.agentDir, testHooks: hooks() });
	// This side's own hosting and one unrelated destination are the configuration
	// the deliberate gesture must leave exactly as it found them.
	await client.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: String(ownPort) });
	const studio = await addDestination(client, "studio mac", 7001);
	const hostId = await addDestination(client, "B laptop", port);
	await connectWithApprovals(client, owner, hostId);
	const paired = await client.log.waitFor(
		(snapshot) => snapshot.hosts?.find((host) => host.id === hostId)?.state === "connected"
			&& snapshot.hosts.find((host) => host.id === hostId)?.roster.state === "current",
		"the initial paired connection at the old address",
	);
	const before = paired.hosts?.find((host) => host.id === hostId);
	assert.ok(before);
	const pin = before.fingerprint;
	assert.ok(pin, "pairing remembered this destination's server key");
	const clientIdentity = client.coordinator.read().identityFingerprint;
	const ownerIdentity = owner.coordinator.read().identityFingerprint;
	const ownerTrustBefore = owner.coordinator.read().trustedPeers;
	assert.ok(ownerTrustBefore);
	assert.equal(ownerTrustBefore.length, 1, "the pairing left exactly one receiving association");

	// A deliberate Disconnect is one of the saved facts the address save keeps;
	// only the ordinary explicit Connect that follows may clear it.
	await client.coordinator.perform({ type: "peer-disconnect", hostId });
	await client.coordinator.perform({ type: "peer-disconnect", hostId: studio });
	const suppressed = client.coordinator.read();
	assert.equal(suppressed.hosts?.find((host) => host.id === hostId)?.reconnectSuppressed, true);
	assert.equal(suppressed.hosts?.find((host) => host.id === hostId)?.previouslyConnected, true);

	const preferencesBefore = readPreferencesJson(clientFixture).destinations as Record<string, unknown>[];

	// A form drawn against an endpoint this destination no longer has is refused
	// before anything is written, retired, or dialed — the saved suppression and
	// the saved old address both stay in memory AND on disk, and the deliberately
	// disconnected destination is still disconnected even though A still listens.
	await client.coordinator.perform({
		type: "peer-edit-host",
		hostId,
		expectedHost: "10.0.0.9",
		expectedPort: port,
		host: newHost,
	});
	const refused = client.coordinator.read();
	assert.match(refused.notice ?? "", /changed while its address was being edited/);
	const refusedHost = refused.hosts?.find((host) => host.id === hostId);
	assert.deepEqual(
		[refusedHost?.host, refusedHost?.port, refusedHost?.reconnectSuppressed, refusedHost?.previouslyConnected, refusedHost?.state],
		["127.0.0.1", port, true, true, "disconnected"],
		"a refused stale edit keeps the saved address and suppression and reconnects nothing",
	);
	assert.deepEqual(
		readPreferencesJson(clientFixture).destinations,
		preferencesBefore,
		"the refused stale edit persists nothing: A and both saved suppressions are still what the document names",
	);
	const clientStateBefore = readFileSync(clientFixture.statePath, "utf8");
	const ownerStateBefore = readFileSync(ownerFixture.statePath, "utf8");
	const clientMark = client.log.snapshots.length;
	const ownerMark = owner.log.snapshots.length;
	const ownerArrivalsBefore = owner.log.arrivals.length;

	// The SAME owner coordinator moves its listener to the new address on the same
	// port: its identity, its receiving association, and the remembered pin all
	// stay exactly as they are.
	await owner.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	await owner.coordinator.perform({ type: "peer-listener", enabled: true, host: newHost, port: String(port) });
	const relocated = owner.coordinator.read();
	assert.equal(relocated.listener.state, "listening");
	assert.equal(relocated.identityFingerprint, ownerIdentity, "moving the listener never regenerates the identity");
	assert.deepEqual(relocated.trustedPeers, ownerTrustBefore, "the receiving association is untouched");

	// One sidebar Save-address gesture: B is saved, then reached by the ordinary
	// explicit Connect path — which needs no approval for a remembered pin.
	await client.coordinator.perform({
		type: "peer-edit-host",
		hostId,
		expectedHost: "127.0.0.1",
		expectedPort: port,
		host: newHost,
	});
	const moved = await client.log.waitFor(
		(snapshot) => snapshot.hosts?.find((host) => host.id === hostId)?.state === "connected"
			&& snapshot.hosts.find((host) => host.id === hostId)?.roster.state === "current",
		"the reconnect reaches the new address on the remembered key",
	);
	expectNoConsentRecorded(client, clientMark);
	expectNoConsentRecorded(owner, ownerMark);
	assert.equal(owner.log.arrivals.length, ownerArrivalsBefore, "the remembered pin never rings the arrival bell again");
	const movedHost = moved.hosts?.find((host) => host.id === hostId);
	assert.ok(movedHost);
	assert.deepEqual(
		[movedHost.id, movedHost.label, movedHost.host, movedHost.port, movedHost.fingerprint, movedHost.previouslyConnected],
		[hostId, "B laptop", newHost, port, pin, true],
		"only the address moved: id, label, port, remembered pin, and connection history are unchanged",
	);
	assert.equal(movedHost.reconnectSuppressed, false,
		"the accompanying explicit Connect re-arms the destination exactly like any other explicit Connect");

	const after = client.coordinator.read();
	assert.equal(after.identityFingerprint, clientIdentity, "the gesture never regenerates this side's identity");
	assert.equal(after.settings?.hostingEnabled, true);
	assert.deepEqual([after.listener.state, after.listener.host, after.listener.port], ["listening", "127.0.0.1", ownPort],
		"this side's own listener keeps serving the same address");
	const kept = after.hosts?.find((host) => host.id === studio);
	assert.deepEqual(
		[kept?.host, kept?.port, kept?.label, kept?.reconnectSuppressed, kept?.previouslyConnected],
		["127.0.0.1", 7001, "studio mac", true, false],
		"the unrelated destination is untouched, including its saved suppression",
	);

	// Canonical data: the trust document — including this side's remembered server
	// key slot — is never rewritten, and the saved destination record moves its
	// address and nothing else beyond the ordinary Connect's own re-arm.
	assert.equal(readFileSync(clientFixture.statePath, "utf8"), clientStateBefore,
		"no trust record, grant, or remembered key is written by the move");
	assert.equal(readFileSync(ownerFixture.statePath, "utf8"), ownerStateBefore,
		"the owner's canonical trust document is not rewritten by the move");
	const preferencesAfter = readPreferencesJson(clientFixture).destinations as Record<string, unknown>[];
	assert.deepEqual(
		preferencesAfter.find((entry) => entry.id === hostId),
		{
			...preferencesBefore.find((entry) => entry.id === hostId) as Record<string, unknown>,
			host: newHost,
			// The saved re-arm is the ordinary explicit Connect's own persisted fact,
			// never a fact the address save writes about anything else.
			reconnectSuppressed: false,
		},
		"the saved destination record changes its address, plus the re-arm the ordinary explicit Connect always persists",
	);
	assert.deepEqual(
		preferencesAfter.find((entry) => entry.id === studio),
		preferencesBefore.find((entry) => entry.id === studio),
		"the unrelated saved destination is the same record",
	);
});

test("pending consent handles are cancelled on close and never replaced in place", async (t) => {
	const a1Fixture = createOwnedAgentDir(t);
	const a2Fixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;

	const a1 = await startCoordinator(t, { agentDir: a1Fixture.agentDir, testHooks: hooks() });
	const firstHostId = await addDestination(a1, "B laptop", bPort);
	const firstConnecting = a1.coordinator.perform({ type: "peer-connect", hostId: firstHostId });
	const keySnapshot = await a1.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the first local first-use consent",
	);
	const keyConsent = consentsOf(keySnapshot, "server-key")[0];
	assert.ok(keyConsent);
	assert.equal(a1.coordinator.decideConsent(keyConsent.id, "approve"), true);
	const withIncoming = await b.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length > 0,
		"the first incoming consent",
	);
	const firstIncoming = consentsOf(withIncoming, "incoming")[0];
	assert.ok(firstIncoming);
	assert.equal(b.log.arrivals.length, 1);
	assert.equal(b.log.arrivals[0], firstIncoming.id);

	// Closing the requester abandons its pending request event-wise.
	await a1.coordinator.close();
	await firstConnecting;
	assert.deepEqual(a1.coordinator.read().consents, []);
	assert.equal(a1.coordinator.decideConsent(keyConsent.id, "approve"), false);
	await b.log.waitFor((snapshot) => snapshot.consents.length === 0, "the abandoned incoming consent");
	assert.equal(b.coordinator.decideConsent(firstIncoming.id, "approve"), false);

	const a2 = await startCoordinator(t, { agentDir: a2Fixture.agentDir, testHooks: hooks() });
	const secondHostId = await addDestination(a2, "B desktop", bPort);
	const secondConnecting = a2.coordinator.perform({ type: "peer-connect", hostId: secondHostId });
	const secondKey = await a2.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the second local first-use consent",
	);
	assert.equal(a2.coordinator.decideConsent(consentsOf(secondKey, "server-key")[0]!.id, "approve"), true);
	const secondIncomingSnapshot = await b.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length === 1,
		"the second incoming consent",
	);
	const secondIncoming = consentsOf(secondIncomingSnapshot, "incoming")[0];
	assert.ok(secondIncoming);
	assert.notEqual(secondIncoming.id, firstIncoming.id);
	assert.equal(b.log.arrivals.length, 2);
	assert.equal(b.coordinator.decideConsent(secondIncoming.id, "approve"), true);
	await secondConnecting;
	await waitConnected(a2, "the second requester's connection");
});

test("a receiving grant without an accepted identity is a valid partial fact, not fabricated trust", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const store = openPeerStateStoreWithPermissions({
		agentDir: fixture.agentDir,
		permissions: createPeerProtectionTestPolicy(),
	});
	const identity = await store.initializeIdentity("owner-main");
	const remote = await generatePeerIdentity("remote-peer");
	store.grants.set({
		peerKeyId: remote.key.keyId,
		direction: "peer->host",
		capability: "app",
		grantedAt: 5,
		receiverKeyId: identity.key.keyId,
	});
	store.close();

	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	const trust = side.coordinator.read().trustedPeers;
	assert.ok(trust);
	assert.equal(trust.length, 1);
	assert.equal(trust[0]?.hasInboundGrant, true);
	assert.equal(trust[0]?.label, "Unknown peer");
	assert.equal(trust[0]?.fingerprint, remote.key.fingerprint);
	assert.equal(side.coordinator.read().identityFingerprint, identity.key.fingerprint);
});

test("removing a destination during pairing fences its late consent handle", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ consentWindowMs: 2_000 }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	const connecting = a.coordinator.perform({ type: "peer-connect", hostId });
	const keySnapshot = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use consent",
	);
	const staleConsentId = consentsOf(keySnapshot, "server-key")[0]!.id;

	await a.coordinator.perform({ type: "peer-remove", hostId });
	await connecting;
	assert.deepEqual(a.coordinator.read().hosts, []);
	assert.deepEqual(a.coordinator.read().consents, []);
	assert.equal(a.coordinator.decideConsent(staleConsentId, "approve"), false);
	assert.equal(a.log.arrivals.length, 0);
	await delay(50);
	assert.equal(a.coordinator.read().hosts?.length ?? 0, 0, "a late completion cannot resurrect the removed destination");
	assert.equal(b.log.arrivals.length, 0, "the requester never reached the receiving approval");
});

test("a Disable that lands during Enable keeps saved intent and the listener off", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });

	// Enable suspends while it initializes the identity; Disable must invalidate
	// that older intent before it can bind anything.
	const enabling = side.coordinator.perform({
		type: "peer-listener",
		enabled: true,
		host: "127.0.0.1",
		port: String(port),
	});
	const disabling = side.coordinator.perform({
		type: "peer-listener",
		enabled: false,
		host: "",
		port: "",
	});
	await Promise.all([enabling, disabling]);

	const snapshot = side.coordinator.read();
	assert.equal(snapshot.listener.state, "off");
	assert.equal(snapshot.settings?.hostingEnabled, false);
	assert.equal((readPreferencesJson(fixture).hosting as { enabled: boolean }).enabled, false);
	await assertRefused(port);
	await delay(100);
	assert.equal(side.coordinator.read().listener.state, "off");
	await assertRefused(port);
});

test("an unconfirmed listener stop stays sticky, blocks a rebind, and rejects close", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const listenerClose = controlledListenerClose();
	try {
		const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
		await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		const listening = side.coordinator.read().listener;
		assert.equal(listening.state, "listening");
		const port = listening.port as number;

		// The listener's own close reports completion while the port is still
		// bound, so the coordinator cannot confirm the release.
		listenerClose.arm();
		await side.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
		const stopped = side.coordinator.read();
		assert.equal(stopped.listener.state, "error", "an unconfirmed stop never claims a settled off");
		assert.match(stopped.listener.message ?? "", /could not be confirmed stopped/);
		assert.equal(stopped.listener.port, port, "the port that may still be owned stays visible");
		assert.equal(stopped.settings?.hostingEnabled, false, "the explicit Disable intent is still saved");
		assert.equal((readPreferencesJson(fixture).hosting as { enabled: boolean }).enabled, false);

		// A later Enable must not silently repair or rebind over the unknown
		// listener cleanup.
		const mark = side.log.snapshots.length;
		await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		const rebind = side.coordinator.read();
		assert.equal(rebind.listener.state, "error");
		assert.equal(
			side.log.snapshots.slice(mark).some((snapshot) => (
				snapshot.listener.state === "starting" || snapshot.listener.state === "listening"
			)),
			false,
			"no second listener was constructed over the uncertain port",
		);
		assert.equal(rebind.listener.port, port, "the sticky uncertainty still names the owned port");

		// Shutdown keeps the caller's ownership instead of fabricating success.
		const error = await side.coordinator.close().then(() => null, (cause: unknown) => cause);
		assert.equal(isPeerCoordinatorCloseError(error), true);
		assert.equal(side.coordinator.read().listener.state, "error");
		assert.equal(side.coordinator.read().listener.port, port, "the possibly-owned port is never reported released");
	} finally {
		await listenerClose.restore();
	}
});

test("a superseded listener start retires its own transport as sticky owned work", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const listenerClose = controlledListenerClose();
	try {
		const log = createSnapshotLog();
		let superseded = false;
		let disabling: Promise<void> | null = null;
		const coordinator: PeerCoordinator = createPeerCoordinator({
			agentDir: fixture.agentDir,
			inventory: createFakeInventory(),
			onChange: (snapshot) => {
				log.onChange(snapshot);
				if (superseded || snapshot.listener.state !== "starting") return;
				superseded = true;
				// A newer listener intent lands while this Enable is still binding, so
				// the transport that binds is detached and must retire itself.
				disabling = coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
			},
			onIncomingConsentArrival: log.onArrival,
			testHooks: hooks(),
		});
		t.after(async () => {
			try {
				await coordinator.close();
			} catch {
				// A rejected close is this test's own observed outcome.
			}
		});
		await coordinator.start();
		listenerClose.arm();
		await coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		assert.equal(superseded, true, "the newer intent landed while the Enable was binding");
		assert.ok(disabling);
		await disabling;

		// The detached transport's retirement is tracked and its unconfirmed
		// outcome is sticky, so it is never a swallowed fire-and-forget close.
		await log.waitFor(
			(snapshot) => snapshot.listener.state === "error",
			"the sticky failure from the detached listener retirement",
			5_000,
		);
		assert.equal(coordinator.read().settings?.hostingEnabled, false);
		assert.equal((readPreferencesJson(fixture).hosting as { enabled: boolean }).enabled, false);

		const mark = log.snapshots.length;
		await coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		assert.equal(coordinator.read().listener.state, "error");
		assert.equal(
			log.snapshots.slice(mark).some((snapshot) => (
				snapshot.listener.state === "starting" || snapshot.listener.state === "listening"
			)),
			false,
			"a later Enable never rebinds after the uncertain detached retirement",
		);

		const error = await coordinator.close().then(() => null, (cause: unknown) => cause);
		assert.equal(isPeerCoordinatorCloseError(error), true);
	} finally {
		await listenerClose.restore();
	}
});

test("a held superseded-start retirement starts its own deadline and never reports a settled off", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const listenerClose = controlledListenerClose();
	t.after(async () => {
		await listenerClose.restore();
	});
	// The bounded wait below is the existing ownership deadline; this owned
	// referenced timer keeps the event loop alive for that whole timer and for
	// the owned teardown below, and is cleared only after that teardown ends.
	const keepAlive = setTimeout(() => {}, 12_000);
	try {
		const log = createSnapshotLog();
		let superseded = false;
		let disabling: Promise<void> | null = null;
		const coordinator: PeerCoordinator = createPeerCoordinator({
			agentDir: fixture.agentDir,
			inventory: createFakeInventory(),
			onChange: (snapshot) => {
				log.onChange(snapshot);
				if (superseded || snapshot.listener.state !== "starting") return;
				superseded = true;
				// Disable lands before the transport is assigned, so its first sweep sees
				// nothing and the transport appears only while its barrier is awaited.
				disabling = coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
			},
			onIncomingConsentArrival: log.onArrival,
			testHooks: hooks(),
		});
		t.after(async () => {
			try {
				await coordinator.close();
			} catch {
				// A rejected close is this test's own observed outcome.
			}
		});
		await coordinator.start();
		listenerClose.hold();
		await coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		assert.equal(superseded, true, "the newer intent landed while the Enable was binding");
		assert.ok(disabling);
		await listenerClose.closeHeld;
		assert.equal(listenerClose.created, 1, "the superseded start bound exactly one transport");

		// While that retirement is undecided, an unrelated redraw must not report a
		// settled off over a transport that is still bound.
		await coordinator.perform({ type: "peer-bell", enabled: false });
		assert.notEqual(coordinator.read().listener.state, "off");

		// No further listener command or close is issued: the detached retirement's
		// own bounded settlement must decide it as sticky unconfirmed cleanup.
		const failed = await log.waitFor(
			(snapshot) => snapshot.listener.state === "error",
			"the sticky deadline outcome of the held detached retirement",
			15_000,
		);
		assert.match(failed.listener.message ?? "", /could not be confirmed stopped/);

		await disabling;
		assert.equal(coordinator.read().settings?.hostingEnabled, false);
		assert.equal((readPreferencesJson(fixture).hosting as { enabled: boolean }).enabled, false);
		const error = await coordinator.close().then(() => null, (cause: unknown) => cause);
		assert.equal(isPeerCoordinatorCloseError(error), true);
	} finally {
		try {
			await listenerClose.restore();
		} finally {
			// Cleared only once owned teardown finishes or fails.
			clearTimeout(keepAlive);
		}
	}
});

test("a pending listener retirement is a barrier for a concurrent Enable and is never published as off", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const listenerClose = controlledListenerClose();
	// Safety net: a regression that hangs a teardown must still release the owned
	// listener, so this fixture never leaks a socket into later tests.
	t.after(async () => {
		await listenerClose.restore();
	});
	try {
		const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
		await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		const listening = side.coordinator.read().listener;
		assert.equal(listening.state, "listening");
		const port = listening.port as number;
		assert.equal(listenerClose.created, 1);

		// Hold the listener's own close callback: its retirement is owned but has no
		// decided outcome yet.
		listenerClose.hold();
		const disabling = side.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
		await listenerClose.closeHeld;

		// An unrelated redraw while cleanup is still pending must not publish a
		// settled off.
		await side.coordinator.perform({ type: "peer-bell", enabled: false });
		assert.equal(side.coordinator.read().listener.state, "listening", "pending cleanup is never displayed as off");
		assert.equal(side.coordinator.read().listener.port, port);

		// A concurrent Enable must wait for the owned retirement instead of binding
		// a second listener over a port the original transport may still hold.
		const mark = side.log.snapshots.length;
		const enabling = side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		// The held close now reports completion while the server is still listening.
		listenerClose.releaseAll();
		await Promise.all([disabling, enabling]);

		assert.equal(listenerClose.created, 1, "the concurrent Enable constructed no second listener");
		assert.equal(
			side.log.snapshots.slice(mark).some((snapshot) => (
				snapshot.listener.state === "starting" || snapshot.listener.state === "listening"
			)),
			false,
			"no bind was attempted while the listener cleanup was undecided",
		);
		const stopped = side.coordinator.read();
		assert.equal(stopped.listener.state, "error", "an unconfirmed stop never claims a settled off");
		assert.match(stopped.listener.message ?? "", /could not be confirmed stopped/);
		assert.equal(stopped.listener.port, port, "the port that may still be owned stays visible");
		assert.equal(stopped.settings?.hostingEnabled, true, "the attempted Enable is saved as desired intent only");
		const error = await side.coordinator.close().then(() => null, (cause: unknown) => cause);
		assert.equal(isPeerCoordinatorCloseError(error), true);
	} finally {
		await listenerClose.restore();
	}
});

test("a listener close callback that never arrives is bounded, keeps the off intent, and rejects close", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const listenerClose = controlledListenerClose();
	t.after(async () => {
		await listenerClose.restore();
	});
	// The deadline under test is the existing owned-settlement deadline. This
	// owned referenced timer keeps the event loop alive for that whole timer
	// and for the owned teardown below; it widens nothing and is cleared only
	// once that teardown ends.
	const keepAlive = setTimeout(() => {}, 12_000);
	try {
		const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
		await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		const port = side.coordinator.read().listener.port as number;

		listenerClose.hold();
		const startedAt = Date.now();
		const disabling = side.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
		await listenerClose.closeHeld;
		await disabling;
		const elapsed = Date.now() - startedAt;
		assert.ok(elapsed >= 9_000, `the owned settlement deadline bounded the wait (observed ${elapsed}ms)`);
		assert.ok(elapsed < 20_000, `the bounded wait stayed finite (observed ${elapsed}ms)`);

		// The desired off intent is persisted even though the release is unknown.
		const stopped = side.coordinator.read();
		assert.equal(stopped.listener.state, "error");
		assert.match(stopped.listener.message ?? "", /could not be confirmed stopped/);
		assert.equal(stopped.listener.port, port);
		assert.equal(stopped.settings?.hostingEnabled, false);
		assert.equal((readPreferencesJson(fixture).hosting as { enabled: boolean }).enabled, false);

		const closingAt = Date.now();
		const error = await side.coordinator.close().then(() => null, (cause: unknown) => cause);
		assert.equal(isPeerCoordinatorCloseError(error), true);
		assert.ok(Date.now() - closingAt < 9_000, "shutdown rejects from the sticky record instead of waiting again");
	} finally {
		try {
			await listenerClose.restore();
		} finally {
			// Cleared only once owned teardown finishes or fails.
			clearTimeout(keepAlive);
		}
	}
});

test("a failed listener bind retires its own transport and still settles cleanly", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const occupied = net.createServer();
	await new Promise<void>((resolve, reject) => {
		occupied.once("error", reject);
		occupied.listen(0, "127.0.0.1", () => {
			occupied.off("error", reject);
			resolve();
		});
	});
	t.after(async () => {
		await new Promise<void>((resolve) => occupied.close(() => resolve()));
	});
	const address = occupied.address();
	assert.ok(address && typeof address !== "string");

	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	await side.coordinator.perform({
		type: "peer-listener",
		enabled: true,
		host: "127.0.0.1",
		port: String(address.port),
	});
	const snapshot = side.coordinator.read();
	assert.equal(snapshot.listener.state, "error");
	assert.match(snapshot.listener.message ?? "", /could not bind/);

	// The failed start's own transport retirement is owned and confirmed, so
	// shutdown settles instead of reporting a sticky uncertainty.
	await side.coordinator.close();
	assert.equal(side.coordinator.read().listener.state, "off");
	assert.equal(side.coordinator.read().settings?.hostingEnabled, true);
});

test("a Disable applies hosting to the latest preferences, preserving concurrent changes", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const side = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: String(port) });
	assert.equal(side.coordinator.read().listener.state, "listening");

	const disabling = side.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	// Both land while the listener teardown is still in flight.
	await side.coordinator.perform({ type: "peer-add", label: "Concurrent host", host: "127.0.0.1", port: "40050" });
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	await disabling;

	const snapshot = side.coordinator.read();
	assert.equal(snapshot.listener.state, "off");
	assert.equal(snapshot.settings?.hostingEnabled, false);
	assert.equal(snapshot.settings?.bellEnabled, false);
	assert.equal(snapshot.hosts?.length, 1);
	assert.equal(snapshot.hosts?.[0]?.label, "Concurrent host");
	const raw = readPreferencesJson(fixture);
	assert.equal((raw.hosting as { enabled: boolean }).enabled, false);
	assert.equal(raw.bellEnabled, false);
	assert.equal((raw.destinations as unknown[]).length, 1);

	// The concurrent changes survive reconstruction, not just the live snapshot.
	await side.coordinator.close();
	const reopened = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	assert.equal(reopened.coordinator.read().settings?.hostingEnabled, false);
	assert.equal(reopened.coordinator.read().settings?.bellEnabled, false);
	assert.equal(reopened.coordinator.read().hosts?.[0]?.label, "Concurrent host");
});

test("a Revoke whose save fails is still restrictive for this lifecycle", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const peerStatePolicy = createPeerProtectionTestPolicy();
	const b = await startCoordinator(t, {
		agentDir: bFixture.agentDir,
		testHooks: {
			preferencesPermissions: createPeerProtectionTestPolicy(),
			peerStatePermissions: peerStatePolicy,
		},
	});
	await b.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");
	const peerId = b.coordinator.read().trustedPeers?.[0]?.id;
	assert.ok(peerId);

	// The grant deletion fails before its commit: the persisted fact remains.
	peerStatePolicy.fail = (call) => call.operation === "protectCreatedFile";
	await b.coordinator.perform({ type: "peer-revoke", peerId });
	assert.match(b.coordinator.read().notice ?? "", /could not be revoked/);
	assert.equal(b.coordinator.read().trustedPeers?.length, 1, "the unsaved fact is reported truthfully");
	assert.equal(b.coordinator.read().listener.state, "listening");

	// The current session loses metadata authorization...
	await a.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.roster.state === "stale",
		"the fenced projection after the failed Revoke",
	);
	// ...and a fresh connection from the same peer is admitted by the transport
	// but denied metadata by the lifecycle-local receiving denial.
	await a.coordinator.perform({ type: "peer-disconnect", hostId });
	const mark = a.log.snapshots.length;
	await a.coordinator.perform({ type: "peer-connect", hostId });
	await delay(150);
	assert.equal(
		a.log.snapshots.slice(mark).some((snapshot) => snapshot.hosts?.[0]?.roster.state === "current"),
		false,
		"a failed Revoke never leaves current remote metadata",
	);
	assert.equal(b.inventory.activeWatches, 0, "no metadata subscription was admitted");

	// Persisting the removal later is still possible and does not touch sessions.
	peerStatePolicy.fail = null;
	await b.coordinator.perform({ type: "peer-revoke", peerId });
	assert.deepEqual(b.coordinator.read().trustedPeers, []);
	await b.inventory.setRows([rowView("still-running")]);
	assertInventoryServes(b.inventory, 1);
});

test("a refused metadata handshake stays unknown, while a completed empty snapshot is current empty", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	await b.inventory.setUnobservable(true);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);

	const connected = await a.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.state === "connected",
		"the connected host whose metadata handshake was refused",
	);
	assert.equal(connected.hosts?.[0]?.roster.state, "never");
	assert.equal(connected.hosts?.[0]?.roster.rows, null, "an unobserved roster is never a last-observed []");

	// A genuinely empty authoritative inventory is a complete observation.
	await a.coordinator.perform({ type: "peer-disconnect", hostId });
	await b.inventory.setUnobservable(false);
	await b.inventory.setRows([]);
	await a.coordinator.perform({ type: "peer-connect", hostId });
	const empty = await waitConnected(a, "the completed empty roster");
	assert.equal(empty.hosts?.[0]?.roster.state, "current");
	assert.deepEqual(empty.hosts?.[0]?.roster.rows, []);
});

test("the local first-use decision survives the receiving server's own timeout window", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	// No window or transport overrides: this uses the coordinator's production
	// bounds. The receiving server's header/request timers are interval-checked,
	// so the decision is held past one full default checking interval too.
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	const connecting = a.coordinator.perform({ type: "peer-connect", hostId });
	const keySnapshot = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use consent",
	);
	const consent = consentsOf(keySnapshot, "server-key")[0];
	assert.ok(consent);

	await delay(32_000);
	const during = a.coordinator.read();
	assert.equal(during.hosts?.[0]?.state, "pairing");
	assert.equal(
		during.consents.some((candidate) => candidate.id === consent.id),
		true,
		"the accepted-but-silent connection outlives the transport defaults",
	);

	assert.equal(a.coordinator.decideConsent(consent.id, "approve"), true);
	const incomingSnapshot = await b.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length === 1,
		"the receiving consent after the held local decision",
		15_000,
	);
	assert.equal(b.coordinator.decideConsent(consentsOf(incomingSnapshot, "incoming")[0]!.id, "approve"), true);
	await connecting;
	await waitConnected(a, "the connection whose local decision was held");
});

test("construction and read are inert and loading before start", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const log = createSnapshotLog();
	const coordinator = createPeerCoordinator({
		agentDir: fixture.agentDir,
		inventory: createFakeInventory(),
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
	});
	t.after(async () => {
		await coordinator.close();
	});
	const snapshot = coordinator.read();
	assert.equal(snapshot.revision, 0);
	assert.equal(snapshot.status, "loading");
	assert.equal(snapshot.settings, null);
	assert.equal(snapshot.hosts, null);
	assert.equal(snapshot.trustedPeers, null);
	assert.equal(snapshot.identityFingerprint, null);
	assert.equal(snapshot.notice, null, "loading is not reported as a configuration failure");
	assert.deepEqual(snapshot.consents, []);
	assert.deepEqual(snapshot.listener, { state: "off", host: null, port: null, message: null });
	assert.equal(log.snapshots.length, 0, "construction emits nothing");
	assert.equal(existsSync(fixture.sessionHostDir), false, "construction and read touch no storage");

	await coordinator.start();
	assert.equal(coordinator.read().status, "ready");
	assert.equal(existsSync(fixture.sessionHostDir), false, "start only reads; nothing is configured yet");
});

test("close latches admission synchronously and resolves only after local settlement", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");
	const committed = a.log.snapshots.length;

	const closing = a.coordinator.close();
	// Admission is already closed for actions and for another start, and the
	// last committed snapshot is still the display state.
	assert.equal(a.coordinator.read().hosts?.[0]?.state, "connected");
	await a.coordinator.perform({ type: "peer-connect", hostId });
	await a.coordinator.start();
	assert.equal(a.log.snapshots.length, committed, "an inert action after close emits nothing");

	await closing;
	const final = a.coordinator.read();
	assert.equal(a.log.snapshots.length, committed + 1, "shutdown publishes one settled display state");
	assert.equal(Object.isFrozen(final), true);
	assert.equal(final.listener.state, "off");
	assert.equal(final.hosts?.[0]?.state, "disconnected");
	assert.equal(final.hosts?.[0]?.roster.state, "stale");
	assert.equal(a.coordinator.decideConsent("anything", "approve"), false);
	// Idempotent: a second close returns the same settled outcome.
	await a.coordinator.close();
	// The owner's listener and inventory are untouched by the peer's shutdown.
	assert.equal(b.coordinator.read().listener.state, "listening");
	assertInventoryServes(b.inventory, 0);
});

test("close during startup cancels the configured listener restore without binding", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	const first = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	await first.coordinator.perform({
		type: "peer-listener",
		enabled: true,
		host: "127.0.0.1",
		port: String(port),
	});
	assert.equal(first.coordinator.read().listener.state, "listening");
	await first.coordinator.close();

	const log = createSnapshotLog();
	const second = createPeerCoordinator({
		agentDir: fixture.agentDir,
		inventory: createFakeInventory(),
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
		testHooks: hooks(),
	});
	t.after(async () => {
		await second.close();
	});
	const starting = second.start();
	const closing = second.close();
	await Promise.all([starting, closing]);
	const snapshot = second.read();
	assert.equal(snapshot.listener.state, "off");
	assert.equal(snapshot.settings?.hostingEnabled, true, "saved intent is not rewritten by a startup close");
	await assertRefused(port);
});

test("the arrival callback observes committed consent state once per new handle", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const bLog = createSnapshotLog();
	const observed: Array<{ id: string; present: boolean; kind: string | null }> = [];
	let b!: PeerCoordinator;
	b = createPeerCoordinator({
		agentDir: bFixture.agentDir,
		inventory: createFakeInventory(),
		onChange: bLog.onChange,
		onIncomingConsentArrival: (consentId) => {
			const snapshot = b.read();
			const consent = snapshot.consents.find((candidate) => candidate.id === consentId);
			observed.push({ id: consentId, present: consent !== undefined, kind: consent?.kind ?? null });
		},
		testHooks: hooks(),
	});
	t.after(async () => {
		await b.close();
	});
	await b.start();
	await b.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const bPort = b.read().listener.port as number;

	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	const connecting = a.coordinator.perform({ type: "peer-connect", hostId });
	const keySnapshot = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use consent",
	);
	assert.equal(a.coordinator.decideConsent(consentsOf(keySnapshot, "server-key")[0]!.id, "approve"), true);
	await bLog.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length === 1,
		"the incoming consent",
	);
	assert.equal(observed.length, 1);
	assert.equal(observed[0]?.present, true, "state is committed before the arrival callback runs");
	assert.equal(observed[0]?.kind, "incoming");
	// A settings redraw / snapshot replay never repeats the arrival signal.
	await b.perform({ type: "peer-bell", enabled: false });
	assert.equal(observed.length, 1);
	assert.equal(b.decideConsent(observed[0]!.id, "approve"), true);
	await connecting;
	await waitConnected(a, "the connection after the observed arrival");
});

test("Disconnect then close waits for the owned channel's local closure, not an unsubscribe ack", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const control = controlledChannel();
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ wrapClientChannel: control.hook }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");

	// The owner's unsubscribe acknowledgement never arrives; the local channel
	// closure is still pending when close() is called.
	control.holdSends();
	await a.coordinator.perform({ type: "peer-disconnect", hostId });
	const closing = a.coordinator.close();
	const early = await Promise.race([
		closing.then(() => "settled" as const, () => "rejected" as const),
		delay(150).then(() => "pending" as const),
	]);
	assert.equal(early, "pending", "close must not report success while the local channel is still open");
	await control.closeStarted;
	await delay(10);
	assert.ok(control.heldSendCount > 0, "the unsubscribe write is still outstanding");

	control.resolveClose();
	await closing;
	assert.ok(control.heldSendCount > 0, "close never depended on the unsubscribe acknowledgement");
	assert.equal(b.coordinator.read().listener.state, "listening", "the owner is untouched");
});

test("Remove then close also waits for the owned channel's local closure", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const control = controlledChannel();
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ wrapClientChannel: control.hook }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");

	await a.coordinator.perform({ type: "peer-remove", hostId });
	assert.deepEqual(a.coordinator.read().hosts, []);
	const closing = a.coordinator.close();
	const early = await Promise.race([
		closing.then(() => "settled" as const, () => "rejected" as const),
		delay(150).then(() => "pending" as const),
	]);
	assert.equal(early, "pending", "Remove retirement is still owned and must be awaited");
	control.resolveClose();
	await closing;
	assert.equal(b.coordinator.read().listener.state, "listening", "Remove never stops the other host");
});

test("close rejects with the fixed shutdown error when owned cleanup fails", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	const control = controlledChannel();
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ wrapClientChannel: control.hook }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, hostId);
	await waitConnected(a, "the initial connection");

	await a.coordinator.perform({ type: "peer-disconnect", hostId });
	// Observe the outcome immediately so the rejection is never unhandled.
	const outcome = a.coordinator.close().then(
		() => null,
		(error: unknown) => error,
	);
	await control.closeStarted;
	control.rejectClose();
	const error = await outcome;
	assert.equal(
		isPeerCoordinatorCloseError(error),
		true,
		"a failed cleanup must reject with the fixed shutdown error, never report success",
	);
});

test("failed preference writes are reported, keep pre-write protection, and stop restictive actions now", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const policy = createPeerProtectionTestPolicy();
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: { preferencesPermissions: policy, peerStatePermissions: createPeerProtectionTestPolicy() },
	});
	await side.coordinator.perform({ type: "peer-add", label: "B laptop", host: "127.0.0.1", port: "40000" });
	const protection = policy.calls.filter((call) => call.operation === "protectCreatedFile");
	assert.ok(protection.length > 0);
	assert.equal(protection[0]?.size, 0, "protection is established before any preference byte is written");

	policy.fail = (call) => call.operation === "protectCreatedFile";
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.equal(side.coordinator.read().settings?.bellEnabled, true, "an unsaved setting is not reported saved");
	assert.match(side.coordinator.read().notice ?? "", /could not be saved/);
	assert.equal((readPreferencesJson(fixture).bellEnabled as boolean), true);

	policy.fail = null;
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.equal(side.coordinator.read().settings?.bellEnabled, false);
	assert.equal((readPreferencesJson(fixture).bellEnabled as boolean), false);

	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	assert.equal(side.coordinator.read().listener.state, "listening");

	// A restrictive stop takes effect now even when the new intent cannot be
	// persisted; the notice keeps it honestly unsaved.
	policy.fail = (call) => call.operation === "protectCreatedFile";
	await side.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	assert.equal(side.coordinator.read().listener.state, "off");
	assert.equal(side.coordinator.read().settings?.hostingEnabled, false);
	assert.match(side.coordinator.read().notice ?? "", /could not be saved/);
	assert.equal((readPreferencesJson(fixture).hosting as { enabled: boolean }).enabled, true);
});

test("a first-save protection failure leaves no document and creates no trust", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const policy = createPeerProtectionTestPolicy();
	policy.fail = (call) => call.operation === "protectCreatedFile";
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: { preferencesPermissions: policy, peerStatePermissions: createPeerProtectionTestPolicy() },
	});
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.equal(side.coordinator.read().settings?.bellEnabled, true);
	assert.match(side.coordinator.read().notice ?? "", /could not be saved/);
	assert.equal(existsSync(fixture.preferencesPath), false);
	assert.deepEqual(readdirSync(fixture.preferencesDir), [], "no unverified partial document or temporary is left");
	assert.equal(existsSync(fixture.peersDir), false);
});

test("a held human approval is not cut by the receiving server's request timeout", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	// The controlled short window proves the receiving request timeout bounds the
	// request body only; it must not decide a human approval.
	const b = await bindHost(t, bFixture.agentDir, 0, {
		consentWindowMs: 800,
		hostBounds: { requestTimeoutMs: 120, httpHeadersTimeoutMs: 120 },
	});
	const bPort = b.coordinator.read().listener.port as number;
	const a = await startCoordinator(t, {
		agentDir: aFixture.agentDir,
		testHooks: hooks({ consentWindowMs: 800 }),
	});
	const hostId = await addDestination(a, "B laptop", bPort);
	const connecting = a.coordinator.perform({ type: "peer-connect", hostId });
	const keySnapshot = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use consent",
	);
	assert.equal(a.coordinator.decideConsent(consentsOf(keySnapshot, "server-key")[0]!.id, "approve"), true);
	const incomingSnapshot = await b.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length === 1,
		"the held receiving consent",
	);
	const incoming = consentsOf(incomingSnapshot, "incoming")[0];
	assert.ok(incoming);
	await delay(320);
	assert.equal(b.coordinator.decideConsent(incoming.id, "approve"), true);
	await connecting;
	await waitConnected(a, "the connection approved after the request timeout elapsed");
});

test("multiple destinations stay independent with current and last-observed rosters", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const cFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const c = await bindHost(t, cFixture.agentDir, 0);
	await b.inventory.setRows([rowView("b-one")]);
	await c.inventory.setRows([rowView("c-one"), rowView("c-two")]);
	const bPort = b.coordinator.read().listener.port as number;
	const cPort = c.coordinator.read().listener.port as number;

	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const bHostId = await addDestination(a, "B laptop", bPort);
	await connectWithApprovals(a, b, bHostId);
	await waitConnected(a, "the first destination");
	const cHostId = await addDestination(a, "C server", cPort);
	await connectWithApprovals(a, c, cHostId);
	await a.log.waitFor(
		(snapshot) => snapshot.hosts?.length === 2
			&& snapshot.hosts.every((host) => host.state === "connected" && host.roster.state === "current"),
		"both destinations connected with current rosters",
	);
	const hosts = a.coordinator.read().hosts;
	assert.ok(hosts);
	const byLabel = new Map(hosts.map((host) => [host.label, host]));
	assert.deepEqual(byLabel.get("B laptop")?.roster.rows?.map((row) => row.id), ["b-one"]);
	assert.deepEqual(byLabel.get("C server")?.roster.rows?.map((row) => row.id), ["c-one", "c-two"]);
	assert.equal(a.inventory.activeWatches, 0, "the local inventory is never used as a proxy roster");

	// Stopping one owner makes only that destination's rows last-observed.
	await c.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	const stale = await a.log.waitFor(
		(snapshot) => snapshot.hosts?.find((host) => host.label === "C server")?.roster.state === "stale",
		"the stopped destination's stale roster",
	);
	assert.deepEqual(
		stale.hosts?.find((host) => host.label === "C server")?.roster.rows?.map((row) => row.id),
		["c-one", "c-two"],
	);
	assert.equal(stale.hosts?.find((host) => host.label === "B laptop")?.roster.state, "current");

	// Hosting and outgoing clients are independent roles.
	await a.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	assert.equal(a.coordinator.read().listener.state, "listening");
	await a.coordinator.perform({ type: "peer-listener", enabled: false, host: "", port: "" });
	assert.equal(a.coordinator.read().listener.state, "off");
	assert.equal(
		a.coordinator.read().hosts?.find((host) => host.label === "B laptop")?.state,
		"connected",
		"stopping local hosting never closes an outgoing client",
	);
});

test("muting the arrival bell keeps the prominent pending alert and its single arrival signal", async (t) => {
	const aFixture = createOwnedAgentDir(t);
	const bFixture = createOwnedAgentDir(t);
	const b = await bindHost(t, bFixture.agentDir, 0);
	const bPort = b.coordinator.read().listener.port as number;
	await b.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.equal(b.coordinator.read().settings?.bellEnabled, false);

	const a = await startCoordinator(t, { agentDir: aFixture.agentDir, testHooks: hooks() });
	const hostId = await addDestination(a, "B laptop", bPort);
	const connecting = a.coordinator.perform({ type: "peer-connect", hostId });
	const keySnapshot = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		"the local first-use consent",
	);
	assert.equal(a.coordinator.decideConsent(consentsOf(keySnapshot, "server-key")[0]!.id, "approve"), true);
	const pending = await b.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length === 1,
		"the pending incoming alert while muted",
	);
	assert.equal(b.coordinator.read().settings?.bellEnabled, false);
	assert.equal(b.log.arrivals.length, 1);
	assert.equal(consentsOf(pending, "incoming")[0]?.id, b.log.arrivals[0]);
	// Redraws and snapshot replays never repeat the arrival signal.
	const before = b.log.snapshots.length;
	await b.coordinator.perform({ type: "peer-bell", enabled: false });
	assert.ok(b.log.snapshots.length > before);
	assert.equal(b.log.arrivals.length, 1);
	assert.equal(b.coordinator.decideConsent(b.log.arrivals[0]!, "approve"), true);
	await connecting;
	await waitConnected(a, "the muted-but-approved connection");
});

// --- owner-routed Close over the existing roster channel ---------------------

/** The owner run the requester's last complete roster observation named. */
function observedRun(side: StartedCoordinator): string {
	const host = side.coordinator.read().hosts?.[0];
	const hostRunId = host?.roster.hostRunId;
	assert.ok(hostRunId, "the destination has a complete current roster observation");
	return hostRunId;
}

/**
 * A live owner destination plus a connected requester: the requester holds one
 * authoritative observation of the owner's run and rows, and the owner's close
 * provider is the only thing that can act on it. No content is ever selected.
 */
async function closePair(
	t: TestContext,
	options: { readonly closeOwnedSession?: PeerCoordinatorOptions["closeOwnedSession"] } = {},
): Promise<{
	host: StartedCoordinator;
	requester: StartedCoordinator;
	hostId: string;
}> {
	const hostFixture = createOwnedAgentDir(t);
	const requesterFixture = createOwnedAgentDir(t);
	const host = await startCoordinator(t, {
		agentDir: hostFixture.agentDir,
		inventory: createFakeInventory([rowView("row-1"), rowView("row-2")]),
		testHooks: hooks(),
		...(options.closeOwnedSession === undefined ? {} : { closeOwnedSession: options.closeOwnedSession }),
	});
	await host.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const port = host.coordinator.read().listener.port as number;
	const requester = await startCoordinator(t, {
		agentDir: requesterFixture.agentDir,
		inventory: createFakeInventory(),
		testHooks: hooks(),
	});
	const hostId = await addDestination(requester, "Owner host", port);
	await connectWithApprovals(requester, host, hostId);
	await waitConnected(requester, "the owner roster observation");
	return { host, requester, hostId };
}

test("a close reaches the shared owner provider for the exact current run and row without a content selection", async (t) => {
	const calls: OwnerCloseRequest[] = [];
	const pair = await closePair(t, {
		closeOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "removed" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	// Nothing is selected and no content endpoint exists: a close never needs a
	// displayed row, a native tuple, a viewer, or a controller lease.
	assert.equal(pair.requester.coordinator.content.readContent().state, "none");
	const result = await pair.requester.coordinator.ownerClose.closeSession({
		hostId: pair.hostId,
		hostRunId,
		rowId: "row-2",
		confirmed: false,
	});
	assert.deepEqual(result, { kind: "owner-result", facts: { kind: "removed" } });
	assert.deepEqual(calls, [{ hostRunId, rowId: "row-2", confirmed: false }],
		"the exact owner run, row, and confirmation reach the shared provider");
	// The reply is never an optimistic removal: only the owner's own roster does that.
	assert.equal(pair.requester.coordinator.read().hosts?.[0]?.roster.rows?.length, 2);
	await pair.host.inventory.setRows([rowView("row-1")]);
	await pair.requester.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.roster.rows?.length === 1,
		"the owner's own removal reaches the projection",
	);
	assert.equal(pair.requester.coordinator.content.readContent().target, null,
		"no selection is ever created by a close");
});

test("an owner without a provider refuses with a fixed not-sent capability result", async (t) => {
	const pair = await closePair(t);
	const hostRunId = observedRun(pair.requester);
	assert.deepEqual(await pair.requester.coordinator.ownerClose.closeSession({
		hostId: pair.hostId,
		hostRunId,
		rowId: "row-1",
		confirmed: true,
	}), { kind: "not-sent", reason: "capability-unsupported" });
});

test("a close names one exact run and row and refuses to retarget anything else", async (t) => {
	const calls: OwnerCloseRequest[] = [];
	const pair = await closePair(t, {
		closeOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "refused" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	const target = pair.requester.coordinator.ownerClose;
	assert.deepEqual(await target.closeSession({ hostId: "not-a-host", hostRunId, rowId: "row-1", confirmed: false }),
		{ kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(await target.closeSession({ hostId: pair.hostId, hostRunId: "other-run", rowId: "row-1", confirmed: false }),
		{ kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(await target.closeSession({ hostId: pair.hostId, hostRunId, rowId: "row-9", confirmed: false }),
		{ kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(await target.closeSession({ hostId: pair.hostId, hostRunId, rowId: "row-1", confirmed: "yes" as never }),
		{ kind: "not-sent", reason: "invalid-request" });
	assert.deepEqual(calls, [], "no unusable request is ever forwarded or retargeted");
});

test("a disconnected destination cannot be addressed by a close", async (t) => {
	const calls: OwnerCloseRequest[] = [];
	const pair = await closePair(t, {
		closeOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "removed" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	await pair.requester.coordinator.perform({ type: "peer-disconnect", hostId: pair.hostId });
	assert.equal(pair.requester.coordinator.read().hosts?.[0]?.state, "disconnected");
	assert.deepEqual(await pair.requester.coordinator.ownerClose.closeSession({
		hostId: pair.hostId,
		hostRunId,
		rowId: "row-1",
		confirmed: false,
	}), { kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(calls, [], "a disconnected destination is never addressed");
});

test("this side's own receiving Revoke never blocks an outbound close", async (t) => {
	const calls: OwnerCloseRequest[] = [];
	const pair = await closePair(t, {
		closeOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "stopped-retained" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	// This test needs the OTHER direction of trust: the requester must hold a real
	// receiving permission for the owner's key. The ordinary pair above only gave
	// the owner a receiving grant for the requester, so admit a second, reverse
	// connection with the existing public pairing fixtures: the requester listens,
	// the owner connects to it and is approved. The original outbound
	// requester -> owner connection, its pin, and the owner's grant stay untouched.
	await pair.requester.coordinator.perform({
		type: "peer-listener",
		enabled: true,
		host: "127.0.0.1",
		port: "0",
	});
	const requesterPort = pair.requester.coordinator.read().listener.port;
	assert.ok(requesterPort !== null);
	assert.ok(requesterPort > 0, "the requester's listener reported its bound port");
	const reverseHostId = await addDestination(pair.host, "Requester host", requesterPort);
	await connectWithApprovals(pair.host, pair.requester, reverseHostId);
	const received = await pair.requester.log.waitFor(
		(snapshot) => {
			const peers = snapshot.trustedPeers;
			return peers !== null && peers.length === 1 && peers[0]?.hasInboundGrant === true;
		},
		"the requester's own real receiving grant for the owner",
	);
	const trusted = received.trustedPeers;
	assert.ok(trusted !== null);
	assert.equal(trusted.length, 1);
	const peerId = trusted[0]?.id;
	assert.ok(peerId !== undefined);
	const outboundBefore = pair.requester.coordinator.read().hosts?.[0];
	assert.ok(outboundBefore);
	assert.equal(outboundBefore.state, "connected");
	const outboundPin = outboundBefore.fingerprint;
	assert.ok(outboundPin, "the original outbound destination stays pinned");
	// Now the requester revokes that RECEIVING permission. It covers the reverse
	// inbound direction only and must not gate the legitimate outbound request; the
	// owner's own receiving grant for this viewer is what authorizes the close.
	await pair.requester.coordinator.perform({ type: "peer-revoke", peerId });
	assert.deepEqual(pair.requester.coordinator.read().trustedPeers, []);
	const outboundAfter = pair.requester.coordinator.read().hosts?.[0];
	assert.ok(outboundAfter);
	assert.equal(outboundAfter.state, "connected", "the revoke never tears down the outbound transport");
	assert.equal(outboundAfter.roster.state, "current", "the owner's own observations keep flowing");
	assert.equal(outboundAfter.roster.rows?.length, 2, "the exact current owner roster survives the revoke");
	assert.equal(outboundAfter.fingerprint, outboundPin, "the outbound pin is unchanged by the revoke");
	assert.deepEqual(await pair.requester.coordinator.ownerClose.closeSession({
		hostId: pair.hostId,
		hostRunId,
		rowId: "row-1",
		confirmed: true,
	}), { kind: "owner-result", facts: { kind: "stopped-retained" } });
	assert.deepEqual(calls, [{ hostRunId, rowId: "row-1", confirmed: true }]);
});

test("a removed destination cannot be addressed and its cleared pin is never reused", async (t) => {
	const calls: OwnerCloseRequest[] = [];
	const pair = await closePair(t, {
		closeOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "removed" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	// Remove clears this side's remembered key and retires the destination runtime.
	await pair.requester.coordinator.perform({ type: "peer-remove", hostId: pair.hostId });
	assert.equal(pair.requester.coordinator.read().hosts?.length, 0);
	assert.deepEqual(await pair.requester.coordinator.ownerClose.closeSession({
		hostId: pair.hostId,
		hostRunId,
		rowId: "row-1",
		confirmed: false,
	}), { kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(calls, [], "a removed destination is refused before submission");
});

test("a coordinator that is closing never submits a close", async (t) => {
	const calls: OwnerCloseRequest[] = [];
	const pair = await closePair(t, {
		closeOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "removed" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	await pair.requester.coordinator.close();
	assert.deepEqual(await pair.requester.coordinator.ownerClose.closeSession({
		hostId: pair.hostId,
		hostRunId,
		rowId: "row-1",
		confirmed: false,
	}), { kind: "not-sent", reason: "not-ready" });
	assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------------------- *
 * Default-inert native input / copy seam (optional capability)
 *
 * These cases hold the coordinator to the SEAM only: callbacks are validated
 * and closed, an owner that was given no binding publishes no native source, and
 * a display stream never turns into input or copy by itself. The composing gates
 * themselves need an owner endpoint that actually answers native IO, so they are
 * proven against the real endpoint by the parent's two-endpoint TLS integration
 * rather than by a synthesized assertion here.
 * ------------------------------------------------------------------------- */

const CONTENT_ROW = "instance-row-1";
const OWNER_COLS = 80;
const OWNER_ROWS = 24;

/** The one observed input-mode set every fixture viewport carries. */
const FIXTURE_INPUT_MODES: TerminalInputModes = Object.freeze({
	kittyFlags: 0,
	applicationCursorKeys: false,
	applicationKeypad: false,
	bracketedPaste: false,
	mouseTracking: "none",
	modifyOtherKeys: 0,
	mouseEncoding: "default",
});

/** One plain fixture viewport at exactly the row's canonical geometry. */
function fixtureViewport(cols: number, rows: number): TerminalFrame {
	return Object.freeze({
		cols,
		rows,
		// Runtime-frozen; the public frame type declares a mutable array.
		lines: Object.freeze(Array.from({ length: rows }, (_unused, index) => `row ${index}`)) as string[],
		cursor: Object.freeze({ column: 0, row: 0, visible: true }),
	});
}

/** A caller expectation. A synthesized source is never authority by itself. */
function inputSourceFixture(overrides: Partial<NativeIoSource> = {}): NativeIoSource {
	return {
		hostRunId: "run-fixture",
		sessionId: CONTENT_ROW,
		nativeSession: { sessionId: `conversation-${CONTENT_ROW}`, epoch: 3 },
		geometry: { cols: OWNER_COLS, rows: OWNER_ROWS, revision: 0 },
		viewerRevision: 1,
		sourceToken: "token-fixture",
		...overrides,
	};
}

function inputRequestFixture(overrides: Partial<PeerNativeInputRequest> = {}): PeerNativeInputRequest {
	return {
		hostId: "destination-fixture",
		selectionGeneration: 1,
		subscriptionId: "subscription-fixture",
		source: inputSourceFixture(),
		inputModes: FIXTURE_INPUT_MODES,
		kind: "keyboard",
		text: "a",
		...overrides,
	};
}

interface OwnerInventoryWatch {
	listener: OwningHostInventoryListener;
	active: boolean;
}

interface OwnerContentWatch {
	listener: OwningHostSessionContentListener;
	active: boolean;
}

interface OwnerViewerRecord {
	readonly viewerId: string;
	sessionId: string | undefined;
	cols: number | undefined;
	rows: number | undefined;
	revision: number;
}

/**
 * The narrowest read-only owning-host stand-in this file needs: ONE owner run
 * identity shared by the metadata inventory watch and one row's native viewport,
 * plus the manager's own viewer registration. It has no session operation to
 * call, so a content endpoint that needed one could never pass these cases.
 */
class FakeContentOwner implements InventorySource, SessionContentSource {
	readonly runId = `run-${Math.random().toString(36).slice(2, 10)}`;
	readonly rows: readonly string[];
	/** Every capability call, in order, for inertness assertions. */
	readonly calls: string[] = [];
	// The initial authoritative inventory is revision one, as the roster wire requires.
	#revision = 1;
	#sequence = 0;
	#nextViewerId = 1;
	readonly #inventoryWatches = new Set<OwnerInventoryWatch>();
	readonly #contentWatches = new Set<OwnerContentWatch>();
	readonly #viewers = new Map<string, OwnerViewerRecord>();

	constructor(rows: readonly string[]) {
		this.rows = [...rows];
	}

	get liveViewers(): number {
		return this.#viewers.size;
	}

	// ------------------------------------------------------------- metadata side

	watchInventory(listener: OwningHostInventoryListener): OwningHostInventoryWatch | undefined {
		this.calls.push("watchInventory");
		if (typeof listener !== "function") throw new TypeError("inventory listener must be callable");
		const watch: OwnerInventoryWatch = { listener, active: true };
		this.#inventoryWatches.add(watch);
		return Object.freeze({
			snapshot: this.#inventorySnapshot(),
			unsubscribe: (): void => {
				if (!watch.active) return;
				watch.active = false;
				this.#inventoryWatches.delete(watch);
			},
		});
	}

	// -------------------------------------------------------------- content side

	readInventorySnapshot(): OwningHostInventorySnapshot | undefined {
		this.calls.push("readInventorySnapshot");
		return this.#inventorySnapshot();
	}

	watchSessionContent(
		sessionId: string,
		listener: OwningHostSessionContentListener,
	): OwningHostSessionContentWatch | undefined {
		this.calls.push(`watchSessionContent:${sessionId}`);
		if (typeof listener !== "function") throw new TypeError("content listener must be callable");
		if (!this.rows.includes(sessionId)) return undefined;
		const watch: OwnerContentWatch = { listener, active: true };
		this.#contentWatches.add(watch);
		return Object.freeze({
			snapshot: this.#capture(sessionId),
			unsubscribe: (): void => {
				if (!watch.active) return;
				watch.active = false;
				this.#contentWatches.delete(watch);
			},
		});
	}

	openViewer(): SessionViewerState | undefined {
		this.calls.push("openViewer");
		const viewer: OwnerViewerRecord = {
			viewerId: `viewer-${this.#nextViewerId++}`,
			sessionId: undefined,
			cols: undefined,
			rows: undefined,
			revision: 0,
		};
		this.#viewers.set(viewer.viewerId, viewer);
		return this.#viewerState(viewer);
	}

	readViewer(viewerId: string): SessionViewerState | undefined {
		const viewer = this.#viewers.get(viewerId);
		return viewer === undefined ? undefined : this.#viewerState(viewer);
	}

	updateViewer(viewerId: string, update: SessionViewerUpdate = {}): SessionViewerUpdateResult {
		this.calls.push(`updateViewer:${viewerId}`);
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) return { applied: false, reason: "unknown-viewer" };
		if (update.expectedRevision !== undefined && update.expectedRevision !== viewer.revision) {
			return { applied: false, reason: "stale" };
		}
		if (update.sessionId !== undefined) viewer.sessionId = update.sessionId ?? undefined;
		if (update.cols !== undefined) viewer.cols = update.cols;
		if (update.rows !== undefined) viewer.rows = update.rows;
		viewer.revision += 1;
		return { applied: true, state: this.#viewerState(viewer) };
	}

	closeViewer(viewerId: string): boolean {
		this.calls.push(`closeViewer:${viewerId}`);
		return this.#viewers.delete(viewerId);
	}

	// ----------------------------------------------------------------- internals

	#inventorySnapshot(): OwningHostInventorySnapshot {
		// The same synthetic row views the inventory fixtures own, on this run.
		const rows: NativeInstanceView[] = this.rows.map((id) => rowView(id));
		return Object.freeze({
			hostRunId: this.runId,
			revision: this.#revision,
			rows: Object.freeze(rows),
		});
	}

	#capture(sessionId: string): OwningHostSessionContentSnapshot {
		this.#sequence += 1;
		const geometry: SessionGeometry = Object.freeze({ cols: OWNER_COLS, rows: OWNER_ROWS, revision: 0 });
		return Object.freeze({
			hostRunId: this.runId,
			sessionId,
			nativeSession: Object.freeze({ sessionId: `conversation-${sessionId}`, epoch: 3 }),
			sequence: this.#sequence,
			geometry,
			frame: fixtureViewport(geometry.cols, geometry.rows),
			inputModes: FIXTURE_INPUT_MODES,
		});
	}

	#viewerState(viewer: OwnerViewerRecord): SessionViewerState {
		return Object.freeze({
			viewerId: viewer.viewerId,
			sessionId: viewer.sessionId,
			cols: viewer.cols,
			rows: viewer.rows,
			revision: viewer.revision,
		});
	}
}

interface ContentSide {
	readonly coordinator: ReturnType<typeof createPeerCoordinator>;
	readonly log: SnapshotLog;
}

/**
 * One coordinator with the content contracts wired. `contentSource` and
 * `nativeIo` are optional on purpose: omitting them is the metadata-only,
 * display-only coordinator the surrounding cases already rely on.
 */
async function startContentSide(
	t: TestContext,
	options: {
		readonly agentDir: string;
		readonly inventory: FakeContentOwner;
		readonly contentSource?: FakeContentOwner;
		readonly nativeIo?: PeerCoordinatorOptions["nativeIo"];
		readonly listen?: boolean;
	},
): Promise<ContentSide> {
	const log = createSnapshotLog();
	const coordinator = createPeerCoordinator({
		agentDir: options.agentDir,
		inventory: options.inventory,
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
		testHooks: hooks(),
		...(options.contentSource === undefined ? {} : { contentSource: options.contentSource }),
		...(options.nativeIo === undefined ? {} : { nativeIo: options.nativeIo }),
	});
	t.after(async () => {
		try {
			await coordinator.close();
		} catch {
			// A rejected close is this test's own observed outcome, never a hook failure.
		}
	});
	await coordinator.start();
	if (options.listen === true) {
		await coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
		assert.equal(coordinator.read().listener.state, "listening");
	}
	return { coordinator, log };
}

/** Wait for one honest content state through the real reconciler. */
async function waitForContentState(
	side: Pick<ContentSide, "coordinator">,
	state: PeerContentObservation["state"],
	message: string,
	timeoutMs = 10_000,
): Promise<PeerContentObservation> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const observation = side.coordinator.content.readContent();
		if (observation.state === state) return observation;
		if (Date.now() > deadline) {
			throw new Error(
				`timed out waiting for ${message} (state=${observation.state}, reason=${observation.reason ?? "none"})`,
			);
		}
		await delay(10);
	}
}

/** One owner that serves one synthetic row's viewport over the real listener. */
async function startContentOwner(t: TestContext, nativeIo?: PeerCoordinatorOptions["nativeIo"]): Promise<{
	readonly side: ContentSide;
	readonly source: FakeContentOwner;
	readonly port: number;
}> {
	const source = new FakeContentOwner([CONTENT_ROW]);
	const side = await startContentSide(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		inventory: source,
		contentSource: source,
		listen: true,
		...(nativeIo === undefined ? {} : { nativeIo }),
	});
	const port = side.coordinator.read().listener.port;
	assert.ok(port, "the owner listener did not report its owned port");
	return { side, source, port };
}

/** Viewer -> owner: the viewer requests the exact owner run and row. */
async function connectContentStream(
	t: TestContext,
	owner: ContentSide,
	viewerOptions: {
		readonly nativeIo?: PeerCoordinatorOptions["nativeIo"];
	},
): Promise<{
	readonly viewer: ContentSide;
	readonly hostId: string;
	readonly observation: PeerContentObservation;
}> {
	const ownerPort = owner.coordinator.read().listener.port;
	assert.ok(ownerPort, "the owner listener did not report its owned port");
	const viewer = await startContentSide(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		inventory: new FakeContentOwner([]),
		...(viewerOptions.nativeIo === undefined ? {} : { nativeIo: viewerOptions.nativeIo }),
	});
	const hostId = await addDestination(viewer, "Owner laptop", ownerPort);
	await connectWithApprovals(viewer, owner, hostId);
	await waitConnected(viewer, "the viewer's connected metadata roster");
	const host = viewer.coordinator.read().hosts?.[0];
	assert.ok(host, "the destination must be observed before selecting its row");
	assert.ok(host.roster.hostRunId, "the viewer must preserve the owner run identity");
	viewer.coordinator.content.selectContent({
		hostId,
		hostRunId: host.roster.hostRunId,
		rowId: CONTENT_ROW,
		selectionGeneration: 1,
		cols: 40,
		rows: 12,
	});
	const observation = await waitForContentState(viewer, "current", "the selected content stream");
	return { viewer, hostId, observation };
}

test("native IO callbacks are refused unless both are present, and adding them creates nothing", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const inventory = createFakeInventory();
	const base = {
		agentDir: fixture.agentDir,
		inventory,
		onChange: () => undefined,
		onIncomingConsentArrival: () => undefined,
	};
	const malformed: unknown[] = [
		null,
		true,
		"callbacks",
		{ authorizeInput: () => true },
		{ onCopy: () => undefined },
		{ authorizeInput: true, onCopy: () => undefined },
		{ authorizeInput: () => true, onCopy: "onCopy" },
	];
	for (const value of malformed) {
		// A partially or wrongly shaped option is closed at construction: it can
		// never look like native IO support this coordinator cannot honour.
		assert.throws(
			() => createPeerCoordinator({ ...base, nativeIo: value as PeerCoordinatorOptions["nativeIo"] }),
			TypeError,
		);
	}
	assert.equal(existsSync(fixture.sessionHostDir), false, "a refused option creates no local state");

	// A display-only controller implementation stays valid: both native IO members
	// are optional, so no existing caller or fake has to grow them.
	const displayOnly: PeerContentController = {
		selectContent: () => undefined,
		updateContentViewport: () => undefined,
		readContent: () => ({ target: null, state: "none", view: undefined, reason: null }),
	};
	assert.equal(displayOnly.readNativeInputTarget, undefined);
	assert.equal(displayOnly.sendNativeInput, undefined);

	// The absent default: the exact legacy display-only controller, with both
	// native IO primitives inert before and after start.
	const legacy = createPeerCoordinator(base);
	t.after(async () => {
		try {
			await legacy.close();
		} catch {
			// A rejected close is an observed outcome, never a hook failure.
		}
	});
	assert.equal(legacy.content.readNativeInputTarget?.(), undefined);
	assert.deepEqual(
		await legacy.content.sendNativeInput?.(inputRequestFixture()),
		{ status: "not-sent", reason: "not-negotiated" },
	);
	await legacy.start();
	assert.equal(legacy.content.readNativeInputTarget?.(), undefined);
	assert.deepEqual(
		await legacy.content.sendNativeInput?.(inputRequestFixture()),
		{ status: "not-sent", reason: "not-negotiated" },
	);
});

test("an owner given no callback binding publishes no native source and admits no input", async (t) => {
	const owner = await startContentOwner(t);
	const proofs: PeerNativeInputTarget[] = [];
	const copies: PeerNativeCopyReceipt[] = [];
	const { viewer, hostId, observation } = await connectContentStream(t, owner.side, {
		nativeIo: {
			authorizeInput: (target) => {
				proofs.push(target);
				return true;
			},
			onCopy: (receipt) => {
				copies.push(receipt);
			},
		},
	});
	const view = observation.view;
	assert.ok(view, "the selected stream must publish one complete view");
	assert.equal(view.hostId, hostId);
	assert.equal(view.selectionGeneration, 1);
	assert.equal(view.snapshot.meta.sessionId, CONTENT_ROW);
	// The owner endpoint was constructed without the native IO binding, so the
	// published viewport carries no native source at all: the display path is byte
	// for byte the one it always was.
	assert.equal(view.snapshot.meta.inputSource, undefined);
	assert.ok(owner.source.calls.includes(`watchSessionContent:${CONTENT_ROW}`));
	assert.equal(owner.source.liveViewers, 1, "the selected stream owns exactly one owner viewer");
	// No target can be described, no proof is ever consulted, and no copy can be
	// invented, even though this side supplied explicit callbacks.
	assert.equal(viewer.coordinator.content.readNativeInputTarget?.(), undefined);
	assert.deepEqual(
		await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
			hostId,
			subscriptionId: view.snapshot.meta.subscriptionId,
			source: inputSourceFixture({ hostRunId: view.snapshot.meta.hostRunId }),
		})),
		{ status: "not-sent", reason: "not-ready" },
	);
	assert.deepEqual(proofs, [], "no proof is consulted without a provable current target");
	assert.deepEqual(copies, [], "no copy is invented");
	// Clearing the selection is the unchanged legacy path.
	viewer.coordinator.content.selectContent(null);
	assert.equal(viewer.coordinator.content.readContent().state, "none");
});

test("an owner-side callback binding still serves the same display-only stream", async (t) => {
	// The owner side receives the forwarded explicit enable; that must not make it
	// refuse, publish, or require anything the plain display path did not.
	const owner = await startContentOwner(t, {
		authorizeInput: () => true,
		onCopy: () => undefined,
	});
	const { viewer, hostId, observation } = await connectContentStream(t, owner.side, {});
	const view = observation.view;
	assert.ok(view, "the owner-side binding must not disturb the display stream");
	assert.equal(view.hostId, hostId);
	assert.equal(view.snapshot.meta.sessionId, CONTENT_ROW);
	// This viewer supplied no callbacks of its own, so it offers nothing and the
	// coordinator's native IO seam stays entirely closed on this side.
	assert.equal(viewer.coordinator.content.readNativeInputTarget?.(), undefined);
	assert.deepEqual(
		await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture()),
		{ status: "not-sent", reason: "not-negotiated" },
	);
});

/* ------------------------------------------------------------------------- *
 * Controlled content-protocol fixture
 *
 * The selected-stream endpoint is exercised through a scripted content-lane peer
 * that this file owns, substituted for the real channel through the existing
 * fixture seam. The destination, its metadata channel, the pin, the roster
 * observation, and this side's identity all stay real; only the content-lane
 * bytes are scripted, so the coordinator's own fences and its composed per-write
 * gate are what decides every input write and every copy delivery.
 * ------------------------------------------------------------------------- */

interface ControlledContentLane {
	/** The channel the coordinator attached: everything it wrote, in order. */
	readonly received: SessionContentFrame[];
	/** The subscription the endpoint itself named. */
	readonly subscriptionId: string;
	/** Publish one complete viewport carrying an explicit native input source. */
	publish(options: {
		readonly sequence: number;
		readonly source: NativeIoSource;
		readonly line?: string;
	}): void;
	/** Emit one atomically assembled native text copy. */
	copy(options: {
		readonly sequence: number;
		readonly dispatchId: number;
		readonly text: string;
		readonly source: NativeIoSource;
	}): void;
	framesOfType(type: SessionContentFrame["type"]): SessionContentFrame[];
}

/** One scripted content-lane channel that answers the viewer's own handshake. */
class FakeContentLane implements PeerByteChannel {
	readonly lane = "content" as const;
	readonly peerKey: PeerKey;
	readonly label: string | null = "content";
	readonly received: SessionContentFrame[] = [];
	readonly #bounds = resolveSessionContentBounds();
	readonly #handlers = new Set<(bytes: Buffer) => void>();
	readonly #closed: Promise<PeerChannelClose>;
	#finish: (value: PeerChannelClose) => void = () => undefined;
	#done = false;
	#subscriptionId: string | null = null;

	constructor(peerKey: PeerKey) {
		this.peerKey = peerKey;
		this.#closed = new Promise<PeerChannelClose>((resolve) => {
			this.#finish = resolve;
		});
		// Nobody has to await a local close for the fixture to be usable.
		this.#closed.catch(() => undefined);
	}

	get bufferedAmount(): number {
		return 0;
	}

	get closed(): Promise<PeerChannelClose> {
		return this.#closed;
	}

	get subscriptionId(): string {
		assert.ok(this.#subscriptionId, "the endpoint has not subscribed yet");
		return this.#subscriptionId;
	}

	send(bytes: Uint8Array): Promise<void> {
		if (this.#done) return Promise.reject(new Error("content lane closed"));
		const frame = decodeSessionContentFrame(Buffer.from(bytes), this.#bounds);
		this.received.push(frame);
		// Answer only what the endpoint's own handshake requires, exactly as the
		// real owner would: nothing is volunteered and no viewport is invented.
		switch (frame.type) {
			case "hello": {
				const native = frame.capabilities.includes(SESSION_CONTENT_NATIVE_IO_CAPABILITY);
				this.deliverBytes(encodeSessionContentFrame({
					type: "hello_ack",
					service: SESSION_CONTENT_SERVICE,
					major: SESSION_CONTENT_MAJOR,
					minor: SESSION_CONTENT_MINOR,
					capabilities: native
						? [SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_IO_CAPABILITY]
						: [SESSION_CONTENT_REQUIRED_CAPABILITY],
				}, this.#bounds));
				return Promise.resolve();
			}
			case "subscribe": {
				this.#subscriptionId = frame.subscriptionId;
				this.deliverBytes(encodeSessionContentFrame({
					type: "subscribed",
					subscriptionId: frame.subscriptionId,
					sessionId: frame.sessionId,
					hostRunId: frame.hostRunId,
				}, this.#bounds));
				return Promise.resolve();
			}
			case "unsubscribe": {
				this.deliverBytes(encodeSessionContentFrame({
					type: "unsubscribed",
					subscriptionId: frame.subscriptionId,
				}, this.#bounds));
				return Promise.resolve();
			}
			default:
				return Promise.resolve();
		}
	}

	close(): Promise<void> {
		if (!this.#done) {
			this.#done = true;
			this.#finish(Object.freeze({ code: 1000, reason: "" }));
		}
		return Promise.resolve();
	}

	onMessage(handler: (bytes: Buffer) => void): () => void {
		this.#handlers.add(handler);
		return () => {
			this.#handlers.delete(handler);
		};
	}

	deliverBytes(bytes: Buffer): void {
		if (this.#done) return;
		for (const handler of [...this.#handlers]) handler(bytes);
	}

	framesOfType(type: SessionContentFrame["type"]): SessionContentFrame[] {
		return this.received.filter((frame) => frame.type === type);
	}
}

interface ContentLaneFixture {
	readonly lanes: FakeContentLane[];
	/** The fixture seam: substitutes ONLY this client's content lane. */
	readonly hook: (channel: PeerByteChannel) => PeerByteChannel;
	readonly latest: () => FakeContentLane;
}

/**
 * One content-lane substitution. Each content upgrade of the destination client
 * gets its own scripted peer, so a replacement selection is a different lane.
 */
function contentLaneFixture(): ContentLaneFixture {
	const lanes: FakeContentLane[] = [];
	return {
		lanes,
		hook: (channel) => {
			if (channel.lane !== "content") return channel;
			const lane = new FakeContentLane(channel.peerKey);
			lanes.push(lane);
			// The real upgrade is retired locally; the scripted peer speaks for it.
			void channel.close();
			return lane;
		},
		latest: () => {
			const lane = lanes[lanes.length - 1];
			assert.ok(lane, "no content lane was substituted");
			return lane;
		},
	};
}

/** One published viewport at the source's own geometry. */
function sourceViewport(source: NativeIoSource, line?: string): TerminalFrame {
	const rows = source.geometry.rows;
	const lines = Array.from({ length: rows }, (_unused, index) => `row ${index}`);
	if (line !== undefined && lines.length > 0) lines[0] = line;
	return {
		cols: source.geometry.cols,
		rows,
		lines,
		cursor: { column: 0, row: 0, visible: true },
	};
}

function contentLane(lane: FakeContentLane): ControlledContentLane {
	return {
		received: lane.received,
		get subscriptionId(): string {
			return lane.subscriptionId;
		},
		publish: (options): void => {
			// One complete, immutable transfer: begin, every chunk, then end.
			const built = buildSessionContentTransfer({
				subscriptionId: lane.subscriptionId,
				transferId: `transfer-${options.sequence}`,
				hostRunId: options.source.hostRunId,
				sessionId: options.source.sessionId,
				nativeSession: options.source.nativeSession,
				sequence: options.sequence,
				geometry: options.source.geometry,
				inputModes: FIXTURE_INPUT_MODES,
				frame: sourceViewport(options.source, options.line),
				inputSource: options.source,
			});
			for (const bytes of built.frames) lane.deliverBytes(bytes);
		},
		copy: (options): void => {
			const built = buildNativeCopyInline({
				subscriptionId: lane.subscriptionId,
				copyId: `copy-${options.sequence}`,
				sequence: options.sequence,
				source: options.source,
				dispatchId: options.dispatchId,
				event: {
					kind: "copy",
					encoded: Buffer.from(options.text, "utf8").toString("base64"),
					sessionId: options.source.nativeSession.sessionId,
					sessionEpoch: options.source.nativeSession.epoch,
				},
			});
			for (const bytes of built.frames) lane.deliverBytes(bytes);
		},
		framesOfType: (type): SessionContentFrame[] => lane.framesOfType(type),
	};
}

/** Start one viewer whose content lane is the scripted peer above. */
async function startScriptedSide(
	t: TestContext,
	options: {
		readonly agentDir: string;
		readonly nativeIo: PeerCoordinatorOptions["nativeIo"];
		readonly lanes: ContentLaneFixture;
	},
): Promise<ContentSide> {
	const log = createSnapshotLog();
	const coordinator = createPeerCoordinator({
		agentDir: options.agentDir,
		inventory: new FakeContentOwner([]),
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
		testHooks: { ...hooks(), wrapClientChannel: options.lanes.hook },
		nativeIo: options.nativeIo,
	});
	t.after(async () => {
		try {
			await coordinator.close();
		} catch {
			// A rejected close is this test's own observed outcome, never a hook failure.
		}
	});
	await coordinator.start();
	return { coordinator, log };
}

/** Select the owner's one row and wait until the scripted lane subscribed. */
async function selectScriptedContent(
	t: TestContext,
	owner: ContentSide,
	lanes: ContentLaneFixture,
	nativeIo: PeerCoordinatorOptions["nativeIo"],
): Promise<{
	readonly viewer: ContentSide;
	readonly hostId: string;
	readonly runId: string;
	readonly lane: ControlledContentLane;
}> {
	const ownerPort = owner.coordinator.read().listener.port;
	assert.ok(ownerPort, "the owner listener did not report its owned port");
	const viewer = await startScriptedSide(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		nativeIo,
		lanes,
	});
	const hostId = await addDestination(viewer, "Owner laptop", ownerPort);
	await connectWithApprovals(viewer, owner, hostId);
	await waitConnected(viewer, "the viewer's connected metadata roster");
	const host = viewer.coordinator.read().hosts?.[0];
	assert.ok(host, "the destination must be observed before selecting its row");
	assert.ok(host.roster.hostRunId, "the viewer must preserve the owner run identity");
	viewer.coordinator.content.selectContent({
		hostId,
		hostRunId: host.roster.hostRunId,
		rowId: CONTENT_ROW,
		selectionGeneration: 1,
		cols: 40,
		rows: 12,
	});
	const deadline = Date.now() + 10_000;
	for (;;) {
		const lane = lanes.lanes[lanes.lanes.length - 1];
		if (lane !== undefined && lane.received.some((frame) => frame.type === "subscribe")) break;
		if (Date.now() > deadline) throw new Error("the scripted content lane never received a subscription");
		await delay(10);
	}
	return { viewer, hostId, runId: host.roster.hostRunId, lane: contentLane(lanes.latest()) };
}

/** Wait until the coordinator publishes the scripted view as its current stream. */
async function waitForScriptedContent(
	viewer: ContentSide,
	message: string,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (viewer.coordinator.content.readContent().state === "current") return;
		if (Date.now() > deadline) {
			const observation = viewer.coordinator.content.readContent();
			throw new Error(`timed out waiting for ${message} (state=${observation.state}, reason=${observation.reason ?? "none"})`);
		}
		await delay(10);
	}
}

test("native input binds the exact current target and refuses stale or foreign requests", async (t) => {
	const owner = await startContentOwner(t);
	const proofs: PeerNativeInputTarget[] = [];
	const { viewer, hostId, runId, lane } = await selectScriptedContent(t, owner.side, contentLaneFixture(), {
		authorizeInput: (target) => {
			proofs.push(target);
			return true;
		},
		onCopy: () => undefined,
	});
	const source = inputSourceFixture({ hostRunId: runId });
	lane.publish({ sequence: 1, source });
	await waitForScriptedContent(viewer, "the scripted native viewport");

	// The described target is this endpoint's own whole target: the saved
	// destination handle, this selection generation, this subscription, and the
	// exact published source and modes.
	const target = viewer.coordinator.content.readNativeInputTarget?.();
	assert.ok(target, "a negotiated current stream must describe a target");
	assert.equal(target.hostId, hostId);
	assert.equal(target.selectionGeneration, 1);
	assert.equal(target.subscriptionId, lane.subscriptionId);
	assert.deepEqual(target.source, source);
	assert.deepEqual(target.inputModes, FIXTURE_INPUT_MODES);

	const exact = inputRequestFixture({ hostId, subscriptionId: lane.subscriptionId, source });
	// Every way of naming something other than the exact current target is refused
	// before any write, and no proof is consulted for a request that cannot be the
	// current one.
	const stale: PeerNativeInputRequest[] = [
		{ ...exact, hostId: `${hostId}-other` },
		{ ...exact, selectionGeneration: 2 },
		{ ...exact, subscriptionId: "subscription-other" },
		{ ...exact, source: inputSourceFixture({ hostRunId: runId, sourceToken: "token-other" }) },
		{ ...exact, inputModes: { ...FIXTURE_INPUT_MODES, kittyFlags: 1 } },
	];
	for (const request of stale) {
		const result = await viewer.coordinator.content.sendNativeInput?.(request);
		assert.equal(result?.status, "not-sent", "a stale or foreign request is never submitted");
	}
	assert.equal(lane.framesOfType("input").length, 0, "no stale request reached the wire");
	assert.equal(proofs.length, 0, "no proof is consulted for a request that is not the exact current target");

	// The exact request is admitted, proven per write, and written with the
	// CALLER's expected source (never a re-read of the owner's current facts).
	const submitted = await viewer.coordinator.content.sendNativeInput?.(exact);
	assert.deepEqual(submitted, { status: "submitted" });
	const written = lane.framesOfType("input");
	assert.equal(written.length, 1);
	const frame = written[0];
	assert.ok(frame && frame.type === "input");
	assert.deepEqual(frame.source, source);
	assert.deepEqual(frame.inputModes, FIXTURE_INPUT_MODES);
	assert.equal(frame.kind, "keyboard");
	assert.equal(frame.data, Buffer.from("a", "utf8").toString("base64"));
	assert.ok(proofs.length >= 2, "the dynamic proof gates admission and the protected write");
	for (const proof of proofs) {
		assert.equal(proof.hostId, hostId);
		assert.equal(proof.subscriptionId, lane.subscriptionId);
		assert.deepEqual(proof.source, source);
	}
});

test("a withdrawn dynamic proof withholds the remaining pages of one paste", async (t) => {
	const owner = await startContentOwner(t);
	let calls = 0;
	const { viewer, hostId, runId, lane } = await selectScriptedContent(t, owner.side, contentLaneFixture(), {
		authorizeInput: () => {
			calls += 1;
			// Admitted for the caller's own proof, the endpoint's admission, and the
			// FIRST page only: the owner's written source stops being authorized while
			// the paste is still in flight.
			return calls <= 3;
		},
		onCopy: () => undefined,
	});
	const source = inputSourceFixture({ hostRunId: runId });
	lane.publish({ sequence: 1, source });
	await waitForScriptedContent(viewer, "the scripted native viewport");

	const result = await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId,
		subscriptionId: lane.subscriptionId,
		source,
		kind: "paste",
		// Well past one bounded chunk, so the operation is several protected writes.
		text: "p".repeat(100_000),
	}));
	// Bytes already written can never be reported as unsent.
	assert.deepEqual(result, { status: "unknown" });
	assert.equal(lane.framesOfType("input_begin").length, 1, "the first page was admitted and written");
	assert.equal(lane.framesOfType("input_chunk").length, 0, "no later page was written");
	assert.equal(lane.framesOfType("input_end").length, 0, "the operation was never completed");

	// The refusal is not sticky: a later, separately proven input is admitted.
	calls = 0;
	const recovered = await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId,
		subscriptionId: lane.subscriptionId,
		source,
	}));
	assert.deepEqual(recovered, { status: "submitted" });
});

test("a selection or source change during the proof refuses the write", async (t) => {
	// Reentry variant one: the caller's own proof replaces the selection and still
	// claims success. Nothing may be written for facts that moved underneath it.
	let clearingSide: ContentSide | undefined;
	const clearOnProof: PeerCoordinatorOptions["nativeIo"] = {
		authorizeInput: () => {
			clearingSide?.coordinator.content.selectContent(null);
			return true;
		},
		onCopy: () => undefined,
	};
	const firstOwner = await startContentOwner(t);
	const first = await selectScriptedContent(t, firstOwner.side, contentLaneFixture(), clearOnProof);
	clearingSide = first.viewer;
	const firstSource = inputSourceFixture({ hostRunId: first.runId });
	first.lane.publish({ sequence: 1, source: firstSource });
	await waitForScriptedContent(first.viewer, "the scripted native viewport");
	const cleared = await first.viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId: first.hostId,
		subscriptionId: first.lane.subscriptionId,
		source: firstSource,
	}));
	assert.deepEqual(cleared, { status: "not-sent", reason: "stale-source" });
	assert.equal(first.lane.framesOfType("input").length, 0, "a reentrant selection change writes nothing");
	assert.equal(first.viewer.coordinator.content.readContent().state, "none");

	// Reentry variant two: the proof publishes a NEWER source for the same stream,
	// so the caller's exact expected source no longer describes what is current.
	const secondOwner = await startContentOwner(t);
	let publisher: ControlledContentLane | undefined;
	let secondSourceRef: NativeIoSource | undefined;
	let swapArmed = false;
	const swapOnProof: PeerCoordinatorOptions["nativeIo"] = {
		authorizeInput: () => {
			if (!swapArmed) return true;
			swapArmed = false;
			assert.ok(publisher);
			assert.ok(secondSourceRef);
			publisher.publish({
				sequence: 2,
				source: { ...secondSourceRef, sourceToken: "token-B", viewerRevision: 2 },
			});
			return true;
		},
		onCopy: () => undefined,
	};
	const second = await selectScriptedContent(t, secondOwner.side, contentLaneFixture(), swapOnProof);
	publisher = second.lane;
	const secondSource = inputSourceFixture({ hostRunId: second.runId });
	secondSourceRef = secondSource;
	second.lane.publish({ sequence: 1, source: secondSource });
	await waitForScriptedContent(second.viewer, "the scripted native viewport");
	swapArmed = true;
	const swapped = await second.viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId: second.hostId,
		subscriptionId: second.lane.subscriptionId,
		source: secondSource,
	}));
	assert.deepEqual(swapped, { status: "not-sent", reason: "stale-source" });
	assert.equal(second.lane.framesOfType("input").length, 0, "an exact A -> B change writes nothing for A");
});

test("unchanged-source output keeps typing, and copies reach only the current initiating endpoint", async (t) => {
	const owner = await startContentOwner(t);
	const receipts: PeerNativeCopyReceipt[] = [];
	const { viewer, hostId, runId, lane } = await selectScriptedContent(t, owner.side, contentLaneFixture(), {
		authorizeInput: () => true,
		onCopy: (receipt) => {
			receipts.push(receipt);
		},
	});
	const source = inputSourceFixture({ hostRunId: runId });
	lane.publish({ sequence: 1, source });
	await waitForScriptedContent(viewer, "the scripted native viewport");
	const exact = inputRequestFixture({ hostId, subscriptionId: lane.subscriptionId, source });
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact), { status: "submitted" });

	// Ordinary terminal output: a fresh transfer, sequence, and frame with the SAME
	// written source. Typing must not be interrupted by the new snapshot object.
	lane.publish({ sequence: 2, source, line: "fresh output" });
	await delay(50);
	const afterOutput = viewer.coordinator.content.readContent();
	assert.equal(afterOutput.state, "current");
	assert.equal(afterOutput.view?.snapshot.meta.sequence, 2);
	assert.deepEqual(viewer.coordinator.content.readNativeInputTarget?.()?.source, source);
	const afterExact = await viewer.coordinator.content.sendNativeInput?.(exact);
	assert.deepEqual(afterExact, { status: "submitted" }, "an unchanged written source keeps typing");

	// Two async copies of the same initiator, emitted with DESCENDING dispatch ids:
	// emission order (the copy sequence), never a dispatch-id heuristic, decides.
	lane.copy({ sequence: 1, dispatchId: 7, text: "later input copy", source });
	lane.copy({ sequence: 2, dispatchId: 3, text: "earlier input copy", source });
	assert.equal(receipts.length, 2, "both copies are delivered");
	assert.deepEqual(receipts.map((receipt) => receipt.dispatchId), [7, 3]);
	for (const receipt of receipts) {
		assert.equal(receipt.hostId, hostId);
		assert.equal(receipt.selectionGeneration, 1);
		assert.equal(receipt.subscriptionId, lane.subscriptionId);
		assert.deepEqual(receipt.source, source);
		assert.equal(receipt.event.kind, "copy");
	}
	// The payload is the producer's own opaque base64 text, never an OSC 52
	// sequence or a local clipboard write.
	const encoded = receipts.map((receipt) => (
		receipt.event.kind === "copy" ? receipt.event.encoded : ""
	));
	assert.deepEqual(encoded, [
		Buffer.from("later input copy", "utf8").toString("base64"),
		Buffer.from("earlier input copy", "utf8").toString("base64"),
	]);
	for (const value of encoded) {
		assert.equal(Buffer.from(value, "base64").toString("utf8").includes("\u001b"), false);
	}

	// A copy whose source is no longer the current stream is dropped, not
	// rebroadcast: A -> B makes the old A copy unroutable.
	const sourceB: NativeIoSource = { ...source, sourceToken: "token-B", viewerRevision: 2 };
	lane.publish({ sequence: 3, source: sourceB });
	await delay(50);
	lane.copy({ sequence: 3, dispatchId: 9, text: "stale source copy", source });
	assert.equal(receipts.length, 2, "a copy from a replaced source is never delivered");

	// Retirement and selection loss stop both directions for good.
	viewer.coordinator.content.selectContent(null);
	const retiredTarget = viewer.coordinator.content.readNativeInputTarget?.();
	assert.equal(retiredTarget, undefined);
	const afterRetire = await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId,
		subscriptionId: lane.subscriptionId,
		source: sourceB,
	}));
	assert.equal(afterRetire?.status, "not-sent");
	lane.copy({ sequence: 4, dispatchId: 11, text: "after retirement", source: sourceB });
	await delay(50);
	assert.equal(receipts.length, 2, "no copy is delivered after retirement");
});

test("source ABA during coordinator admission cannot revive the old request", async (t) => {
	const owner = await startContentOwner(t);
	let transition: (() => void) | undefined;
	const { viewer, hostId, runId, lane } = await selectScriptedContent(t, owner.side, contentLaneFixture(), {
		authorizeInput: () => {
			// The caller's own proof runs arbitrary code: here it replaces the written
			// source and restores it again before returning `true`.
			const action = transition;
			transition = undefined;
			action?.();
			return true;
		},
		onCopy: () => undefined,
	});
	const source = inputSourceFixture({ hostRunId: runId });
	lane.publish({ sequence: 1, source });
	await waitForScriptedContent(viewer, "the scripted native viewport");
	transition = () => {
		lane.publish({ sequence: 2, source: { ...source, sourceToken: "token-B", viewerRevision: 2 } });
		lane.publish({ sequence: 3, source });
	};
	// Present equality alone would look unchanged here; the semantic generation
	// advanced twice, so this admission can never be written.
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId,
		subscriptionId: lane.subscriptionId,
		source,
	})), { status: "not-sent", reason: "stale-source" });
	assert.equal(lane.framesOfType("input").length, 0);

	// A second, differently-tokened A -> B -> A is refused the same way, and a later
	// request that is proven against the settled lifetime is still served: the fence
	// is not a blanket refusal of every input after any publication.
	transition = () => {
		lane.publish({ sequence: 4, source: { ...source, sourceToken: "token-C", viewerRevision: 3 } });
		lane.publish({ sequence: 5, source });
	};
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId,
		subscriptionId: lane.subscriptionId,
		source,
	})), { status: "not-sent", reason: "stale-source" });
	assert.equal(lane.framesOfType("input").length, 0);
	const served = await viewer.coordinator.content.sendNativeInput?.(inputRequestFixture({
		hostId,
		subscriptionId: lane.subscriptionId,
		source,
	}));
	assert.deepEqual(served, { status: "submitted" });
	assert.equal(lane.framesOfType("input").length, 1);
});

test("viewer Remote input/copy Off refuses input and drops copies without touching the connection or lane", async (t) => {
	const owner = await startContentOwner(t);
	const lanes = contentLaneFixture();
	const proofs: PeerNativeInputTarget[] = [];
	const receipts: PeerNativeCopyReceipt[] = [];
	const { viewer, hostId, runId, lane } = await selectScriptedContent(t, owner.side, lanes, {
		authorizeInput: (target) => {
			proofs.push(target);
			return true;
		},
		onCopy: (receipt) => {
			receipts.push(receipt);
		},
	});
	const source = inputSourceFixture({ hostRunId: runId });
	lane.publish({ sequence: 1, source });
	await waitForScriptedContent(viewer, "the scripted native viewport");
	const exact = inputRequestFixture({ hostId, subscriptionId: lane.subscriptionId, source });
	// Production default: a fresh viewer forwards input with no injected opt-in.
	const initial = viewer.coordinator.content.readViewerNativeInputPolicy?.();
	assert.equal(initial?.enabled, true);
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact), { status: "submitted" });
	lane.copy({ sequence: 1, dispatchId: 1, text: "while on", source });
	assert.equal(receipts.length, 1);
	const hellos = lane.framesOfType("hello").length;
	const subscribes = lane.framesOfType("subscribe").length;

	await viewer.coordinator.perform({ type: "peer-viewer-native-input", enabled: false });
	const off = viewer.coordinator.read();
	assert.equal(off.settings?.viewerNativeInputEnabled, false);
	assert.equal(off.settings?.remoteHistoryDeleteEnabled, true, "the owner policy is a separate setting");
	const offPolicy = viewer.coordinator.content.readViewerNativeInputPolicy?.();
	assert.equal(offPolicy?.enabled, false);
	assert.ok(initial !== undefined && offPolicy !== undefined && offPolicy.generation > initial.generation,
		"an actual change advances the policy generation");
	// Nothing is described, no proof is consulted, nothing is written, and a
	// completed copy is dropped instead of reaching the clipboard callback.
	const proofsBefore = proofs.length;
	assert.equal(viewer.coordinator.content.readNativeInputTarget?.(), undefined);
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact),
		{ status: "not-sent", reason: "unauthorized" });
	assert.equal(proofs.length, proofsBefore, "Off refuses before the caller's proof runs");
	assert.equal(lane.framesOfType("input").length, 1, "nothing new reached the wire while Off");
	lane.copy({ sequence: 2, dispatchId: 2, text: "while off", source });
	assert.equal(receipts.length, 1, "Off suppresses copy delivery");
	// The viewing connection, the selected stream, the owner, and the content lane
	// are untouched: no disconnect, revoke, reconnect, or re-negotiation.
	assert.equal(off.hosts?.[0]?.state, "connected");
	assert.equal(viewer.coordinator.content.readContent().state, "current");
	assert.equal(lanes.lanes.length, 1, "no new content lane was opened");
	assert.equal(lane.framesOfType("hello").length, hellos);
	assert.equal(lane.framesOfType("subscribe").length, subscribes);
	assert.equal(lane.framesOfType("unsubscribe").length, 0);
	assert.equal(owner.side.coordinator.read().listener.state, "listening", "the owner keeps hosting");
	assert.equal(owner.side.coordinator.read().trustedPeers?.[0]?.hasInboundGrant, true, "no grant is revoked");

	// Back On: the same live stream serves a freshly proven request again.
	await viewer.coordinator.perform({ type: "peer-viewer-native-input", enabled: true });
	const onPolicy = viewer.coordinator.content.readViewerNativeInputPolicy?.();
	assert.equal(onPolicy?.enabled, true);
	assert.ok(offPolicy !== undefined && onPolicy !== undefined && onPolicy.generation > offPolicy.generation);
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact), { status: "submitted" });
	assert.equal(lane.framesOfType("input").length, 2);
	lane.copy({ sequence: 3, dispatchId: 3, text: "on again", source });
	assert.equal(receipts.length, 2);
	assert.equal(lanes.lanes.length, 1);
});

test("a viewer preference Off -> On inside the caller's proof never revives that admission", async (t) => {
	const owner = await startContentOwner(t);
	let toggling: ContentSide | undefined;
	let transition: "off" | "off-on" | undefined;
	const { viewer, hostId, runId, lane } = await selectScriptedContent(t, owner.side, contentLaneFixture(), {
		authorizeInput: () => {
			const action = transition;
			transition = undefined;
			if (action !== undefined && toggling !== undefined) {
				// The caller's own proof is arbitrary code: it changes the saved viewer
				// preference synchronously and still claims success.
				void toggling.coordinator.perform({ type: "peer-viewer-native-input", enabled: false });
				if (action === "off-on") {
					void toggling.coordinator.perform({ type: "peer-viewer-native-input", enabled: true });
				}
			}
			return true;
		},
		onCopy: () => undefined,
	});
	toggling = viewer;
	const source = inputSourceFixture({ hostRunId: runId });
	lane.publish({ sequence: 1, source });
	await waitForScriptedContent(viewer, "the scripted native viewport");
	const exact = inputRequestFixture({ hostId, subscriptionId: lane.subscriptionId, source });

	transition = "off-on";
	// The preference reads On again after the proof returns, but its generation
	// moved twice, so this admission can never be written.
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact),
		{ status: "not-sent", reason: "stale-source" });
	assert.equal(viewer.coordinator.read().settings?.viewerNativeInputEnabled, true);
	assert.equal(lane.framesOfType("input").length, 0, "an Off -> On ABA writes nothing for the old admission");

	transition = "off";
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact),
		{ status: "not-sent", reason: "unauthorized" });
	assert.equal(lane.framesOfType("input").length, 0);
	assert.equal(viewer.coordinator.read().settings?.viewerNativeInputEnabled, false);

	// A request proven after the preference settled On again is served normally.
	await viewer.coordinator.perform({ type: "peer-viewer-native-input", enabled: true });
	assert.deepEqual(await viewer.coordinator.content.sendNativeInput?.(exact), { status: "submitted" });
	assert.equal(lane.framesOfType("input").length, 1);
});

test("an owner host's own viewer preference Off never changes what it serves to another viewer", async (t) => {
	// The owner host turned its OWN viewer preference Off. Its owner endpoint was
	// fixed at start from the coordinator's callbacks, so another host's view of it
	// is served exactly as before, and that other viewer's preference is its own.
	const owner = await startContentOwner(t, { authorizeInput: () => true, onCopy: () => undefined });
	await owner.side.coordinator.perform({ type: "peer-viewer-native-input", enabled: false });
	assert.equal(owner.side.coordinator.read().settings?.viewerNativeInputEnabled, false);
	const { viewer, observation } = await connectContentStream(t, owner.side, {
		nativeIo: { authorizeInput: () => true, onCopy: () => undefined },
	});
	assert.ok(observation.view, "the remote viewer still receives the stream");
	assert.equal(observation.view.snapshot.meta.sessionId, CONTENT_ROW);
	assert.equal(viewer.coordinator.read().settings?.viewerNativeInputEnabled, true,
		"another viewer's preference is independent");
	assert.equal(viewer.coordinator.content.readViewerNativeInputPolicy?.().enabled, true);
	assert.equal(owner.side.coordinator.read().listener.state, "listening");
	assert.equal(owner.side.coordinator.read().trustedPeers?.[0]?.hasInboundGrant, true);
});

test("viewer input/copy, owner history-deletion, and remote review opt-in persist independently and create no identity", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const preferencesPolicy = createPeerProtectionTestPolicy();
	const open = async (): Promise<{ coordinator: ReturnType<typeof createPeerCoordinator>; log: SnapshotLog }> => {
		const log = createSnapshotLog();
		const coordinator = createPeerCoordinator({
			agentDir: fixture.agentDir,
			inventory: createFakeInventory(),
			onChange: log.onChange,
			onIncomingConsentArrival: log.onArrival,
			testHooks: { preferencesPermissions: preferencesPolicy, peerStatePermissions: createPeerProtectionTestPolicy() },
			nativeIo: { authorizeInput: () => true, onCopy: () => undefined },
		});
		t.after(async () => {
			try {
				await coordinator.close();
			} catch {
				// A rejected close is an observed outcome, never a hook failure.
			}
		});
		// Before start nothing is loaded, so every policy fact is fail-closed Off.
		assert.equal(coordinator.readRemoteHistoryDeleteEnabled(), false);
		assert.equal(coordinator.readRemoteReviewSettingsEnabled(), false);
		assert.equal(coordinator.content.readViewerNativeInputPolicy?.().enabled, false);
		await coordinator.start();
		return { coordinator, log };
	};

	const first = await open();
	assert.equal(first.coordinator.read().settings?.viewerNativeInputEnabled, true);
	assert.equal(first.coordinator.read().settings?.remoteHistoryDeleteEnabled, true);
	assert.equal(first.coordinator.read().settings?.remoteReviewSettingsEnabled, false);
	assert.equal(first.coordinator.readRemoteHistoryDeleteEnabled(), true);
	assert.equal(first.coordinator.readRemoteReviewSettingsEnabled(), false);
	assert.equal(first.coordinator.content.readViewerNativeInputPolicy?.().enabled, true);

	await first.coordinator.perform({ type: "peer-viewer-native-input", enabled: false });
	let raw = readPreferencesJson(fixture);
	assert.equal(raw.viewerNativeInputEnabled, false, "the viewer Off is written before it is published");
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteHistoryDeleteEnabled"), false);
	assert.equal(first.coordinator.readRemoteHistoryDeleteEnabled(), true, "viewer Off never changes the owner policy");
	await first.coordinator.perform({ type: "peer-remote-history-delete", enabled: false });
	assert.equal(first.coordinator.readRemoteHistoryDeleteEnabled(), false);
	assert.equal(first.coordinator.read().settings?.remoteHistoryDeleteEnabled, false);
	assert.equal(first.coordinator.read().settings?.viewerNativeInputEnabled, false);
	// The independent Review-configuration opt-in is a sparse On; it changes no
	// identity, listener, viewer preference, or owner history policy.
	await first.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	raw = readPreferencesJson(fixture);
	assert.equal(raw.remoteReviewSettingsEnabled, true, "the remote review opt-in On is written sparse");
	assert.equal(first.coordinator.readRemoteReviewSettingsEnabled(), true);
	assert.equal(first.coordinator.read().settings?.remoteReviewSettingsEnabled, true);
	assert.equal(first.coordinator.readRemoteHistoryDeleteEnabled(), false);
	assert.equal(first.coordinator.read().settings?.viewerNativeInputEnabled, false);
	assert.equal(first.coordinator.read().settings?.bellEnabled, true);
	assert.equal(first.coordinator.read().settings?.autoReconnect, false);
	// Settings alone create no identity, key directory, or listener.
	assert.equal(existsSync(fixture.peersDir), false);
	assert.equal(existsSync(fixture.statePath), false);
	assert.equal(first.coordinator.read().identityFingerprint, null);
	assert.equal(first.coordinator.read().listener.state, "off");

	// Every unrelated command preserves the explicit Offs and the sparse On.
	await first.coordinator.perform({ type: "peer-bell", enabled: false });
	await first.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	await first.coordinator.perform({ type: "peer-add", label: "Kept", host: "127.0.0.1", port: "40060" });
	await first.coordinator.perform({ type: "peer-listener", enabled: false, host: "127.0.0.1", port: "40061" });
	raw = readPreferencesJson(fixture);
	assert.equal(raw.viewerNativeInputEnabled, false);
	assert.equal(raw.remoteHistoryDeleteEnabled, false);
	assert.equal(raw.remoteReviewSettingsEnabled, true);
	assert.equal(raw.bellEnabled, false);
	assert.equal(raw.autoReconnect, true);

	// A malformed command changes nothing and reports the fixed refusal.
	await first.coordinator.perform({ type: "peer-viewer-native-input", enabled: "yes" } as never);
	assert.match(first.coordinator.read().notice ?? "", /ignored/);
	await first.coordinator.perform({ type: "peer-remote-history-delete" } as never);
	await first.coordinator.perform({ type: "peer-remote-review-settings" } as never);
	assert.equal(first.coordinator.read().settings?.viewerNativeInputEnabled, false);
	assert.equal(first.coordinator.read().settings?.remoteHistoryDeleteEnabled, false);
	assert.equal(first.coordinator.read().settings?.remoteReviewSettingsEnabled, true);

	// A failed save keeps the existing semantics: nothing unsaved takes effect.
	preferencesPolicy.fail = (call) => call.operation === "protectCreatedFile";
	await first.coordinator.perform({ type: "peer-viewer-native-input", enabled: true });
	await first.coordinator.perform({ type: "peer-remote-history-delete", enabled: true });
	await first.coordinator.perform({ type: "peer-remote-review-settings", enabled: false });
	assert.equal(first.coordinator.read().settings?.viewerNativeInputEnabled, false);
	assert.equal(first.coordinator.read().settings?.remoteHistoryDeleteEnabled, false);
	assert.equal(first.coordinator.read().settings?.remoteReviewSettingsEnabled, true);
	assert.equal(first.coordinator.content.readViewerNativeInputPolicy?.().enabled, false);
	assert.equal(first.coordinator.readRemoteHistoryDeleteEnabled(), false);
	assert.equal(first.coordinator.readRemoteReviewSettingsEnabled(), true);
	assert.match(first.coordinator.read().notice ?? "", /could not be saved/);
	preferencesPolicy.fail = null;

	// Explicit Offs and the sparse On are remembered across a restart; a closed
	// coordinator is fail-closed Off for every policy fact.
	await first.coordinator.close();
	assert.equal(first.coordinator.readRemoteHistoryDeleteEnabled(), false);
	assert.equal(first.coordinator.readRemoteReviewSettingsEnabled(), false);
	assert.equal(first.coordinator.content.readViewerNativeInputPolicy?.().enabled, false);
	const second = await open();
	assert.equal(second.coordinator.read().settings?.viewerNativeInputEnabled, false);
	assert.equal(second.coordinator.read().settings?.remoteHistoryDeleteEnabled, false);
	assert.equal(second.coordinator.read().settings?.remoteReviewSettingsEnabled, true);
	assert.equal(second.coordinator.readRemoteHistoryDeleteEnabled(), false);
	assert.equal(second.coordinator.readRemoteReviewSettingsEnabled(), true);
	assert.equal(second.coordinator.content.readViewerNativeInputPolicy?.().enabled, false);
	assert.equal(second.coordinator.read().hosts?.[0]?.label, "Kept");

	// Turning the opt-in back Off returns to the sparse absent form without
	// touching identity, grants, listener, or any other saved setting.
	await second.coordinator.perform({ type: "peer-remote-review-settings", enabled: false });
	raw = readPreferencesJson(fixture);
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteReviewSettingsEnabled"), false);
	assert.equal(second.coordinator.readRemoteReviewSettingsEnabled(), false);
	assert.equal(second.coordinator.read().settings?.viewerNativeInputEnabled, false);
	assert.equal(second.coordinator.read().settings?.remoteHistoryDeleteEnabled, false);
	assert.equal(second.coordinator.read().listener.state, "off");
	assert.equal(existsSync(fixture.statePath), false, "the opt-in never creates an identity");
});

test("saving the remote review opt-in does not persist an unrelated session-only change", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const policy = createPeerProtectionTestPolicy();
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: { preferencesPermissions: policy, peerStatePermissions: createPeerProtectionTestPolicy() },
	});
	await side.coordinator.perform({ type: "peer-bell", enabled: false });
	const saved = readPreferencesJson(fixture);

	policy.fail = (call) => call.operation === "protectCreatedFile";
	await side.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	assert.equal(side.coordinator.read().settings?.autoReconnect, true);
	assert.deepEqual(readPreferencesJson(fixture), saved);
	policy.fail = null;

	await side.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), true);
	assert.deepEqual(readPreferencesJson(fixture), { ...saved, remoteReviewSettingsEnabled: true });
	assert.equal(side.coordinator.read().settings?.autoReconnect, true);
});

/** The Windows well-known NULL SID: a fixed placeholder with no real
 * account behind it — never Everyone, Users, or any logon-capable principal. */
const NULL_SID = "S-1-0-0";

function systemIcacls(): string {
	const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
	assert.ok(systemRoot !== undefined && systemRoot !== "", "SystemRoot is available on Windows");
	return join(systemRoot, "System32", "icacls.exe");
}

function proveRealOwnedParent(parent: string): { dev: bigint; ino: bigint } {
	const stats = lstatSync(parent, { bigint: true });
	assert.equal(stats.isSymbolicLink(), false, "the refusal target is not a link");
	assert.ok(stats.isDirectory(), "the refusal target is a real directory");
	return { dev: stats.dev, ino: stats.ino };
}

/**
 * Makes the shared `session-host` parent fail the real injected policy's
 * owner-controlled check and returns its exact restore. POSIX keeps the
 * original `0777` chmod refusal and `0700` restore timing and values
 * unchanged. On Windows a chmod cannot change an ACL, so the same refusal
 * is produced natively with one non-inheriting explicit allow write-data
 * (WD, numeric 2) ACE for the NULL SID, applied through the fixed system
 * `icacls.exe` with bounded arguments to only the fixture's canonical,
 * positively identified, real owned `sessionHostDir`. Before the grant and
 * again before the removal the exact same directory is re-proven by
 * unchanged bigint dev+ino and no link; the original descriptor must start
 * owner-controlled with no NULL SID; the added ACE is observed from the
 * native descriptor evidence (explicit allow, rights 2, no inherit or
 * propagate flags, not inherited) and classifies as `unsafe-permissions`.
 * Removal runs on failure paths too, only on the same verified directory,
 * only because the original descriptor carried no NULL SID, and the
 * restored ACE set must deep-equal the original. Errors are never
 * suppressed.
 */
function refuseOwnerControlledParent(fixture: AgentFixture): () => void {
	const parent = fixture.sessionHostDir;
	if (process.platform !== "win32") {
		chmodSync(parent, 0o777);
		return () => { chmodSync(parent, 0o700); };
	}
	const baseline = proveRealOwnedParent(parent);
	const before = inspectPeerStateAcl(parent);
	assert.ok(before !== null, "the native helper observes this test's own fixture");
	assert.equal(classifyOwnerControlledAclEvidence(before.evidence, before.currentSid), null,
		"the parent starts owner-controlled under the real native policy");
	assert.equal(before.evidence.aces.some((ace) => ace.sid === NULL_SID), false,
		"the original parent descriptor carries no NULL SID");
	const originalAces = before.evidence.aces.map((ace) => ({ ...ace }));
	const sameParent = (): void => {
		assert.deepEqual(proveRealOwnedParent(parent), baseline,
			"the refusal target is still the same real owned non-link directory");
	};
	const remove = (): void => {
		sameParent();
		// The original descriptor carried no NULL SID (proven above), so
		// removing every NULL SID grant restores exactly that state.
		execFileSync(systemIcacls(), [parent, "/remove:g", `*${NULL_SID}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
		sameParent();
		const restored = inspectPeerStateAcl(parent);
		assert.ok(restored !== null);
		assert.equal(restored.evidence.aces.some((ace) => ace.sid === NULL_SID), false,
			"the NULL SID grant is gone from the exact same directory");
		assert.deepEqual(restored.evidence.aces, originalAces, "the original parent ACL is fully restored");
		assert.equal(classifyOwnerControlledAclEvidence(restored.evidence, restored.currentSid), null,
			"the parent is owner-controlled again");
	};
	try {
		execFileSync(systemIcacls(), [parent, "/grant", `*${NULL_SID}:(WD)`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
		sameParent();
		const granted = inspectPeerStateAcl(parent);
		assert.ok(granted !== null);
		const nullSid = granted.evidence.aces.filter((ace) => ace.sid === NULL_SID);
		assert.equal(nullSid.length, 1, "exactly one NULL SID ACE was added");
		const expected: WindowsAclAceEvidence = { sid: NULL_SID, aceType: "allow", rights: 2, inherit: 0, propagate: 0, inherited: false };
		assert.deepEqual(nullSid[0], expected, "the grant is one non-inheriting explicit allow write-data ACE");
		assert.equal(classifyOwnerControlledAclEvidence(granted.evidence, granted.currentSid), "unsafe-permissions",
			"the real native policy classifies the granted parent as unsafe permissions");
	} catch (error) {
		remove();
		throw error;
	}
	return remove;
}

/** The refused protection never repairs the object it refused. */
function assertRefusedParentNotRepaired(fixture: AgentFixture): void {
	if (process.platform === "win32") {
		const observed = inspectPeerStateAcl(fixture.sessionHostDir);
		assert.ok(observed !== null);
		assert.ok(observed.evidence.aces.some((ace) => ace.sid === NULL_SID && ace.aceType === "allow" && ace.rights === 2),
			"the refused native protection never repairs the parent ACL");
		return;
	}
	assert.equal(lstatSync(fixture.sessionHostDir).mode & 0o777, 0o777,
		"the refused POSIX protection never repairs the parent mode");
}

test("a detected parent protection refusal closes the remote review opt-in before publication", async (t) => {
	const fixture = createOwnedAgentDir(t);
	// The shared-parent refusal runs on the real injected policy on both
	// platforms (issue #833): the original `0777` chmod refusal on POSIX, and
	// on Windows one non-inheriting NULL SID write-data grant that the real
	// native policy classifies as unsafe permissions.
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: {
			preferencesPermissions: createPeerProtectionTestPolicy(),
			peerStatePermissions: createPeerProtectionTestPolicy(),
		},
	});
	await side.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), true);
	const saved = readFileSync(fixture.preferencesPath);

	// The existing session-host parent stops meeting owner-controlled protection.
	// The next save detects that refusal before publication, so the loaded On must
	// stop being authority even though the preferences handle is still readable.
	const restoreParent = refuseOwnerControlledParent(fixture);
	try {
		await side.coordinator.perform({ type: "peer-bell", enabled: false });
		assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), false,
			"a detected parent protection refusal closes the remote review opt-in");
		const settings = side.coordinator.read().settings;
		assert.ok(settings);
		assert.equal(Object.prototype.hasOwnProperty.call(settings, "remoteReviewSettingsEnabled"), false,
			"the snapshot omits the opt-in rather than publishing stale On authority");
		assert.equal(settings?.bellEnabled, true, "an unrelated saved row keeps its prior value");
		assert.equal(settings?.viewerNativeInputEnabled, true);
		assert.equal(settings?.remoteHistoryDeleteEnabled, true);
		assert.deepEqual(readFileSync(fixture.preferencesPath), saved, "the refused save published nothing");
		assertRefusedParentNotRepaired(fixture);
	} finally {
		restoreParent();
	}
});

test("a trust-side session-host refusal closes the remote review opt-in before Connect opens a socket", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const port = await reserveLoopbackPort(t);
	// The second shared-parent refusal fixture: the same real-policy
	// mechanism as the first — POSIX chmod refusal, Windows NULL SID
	// write-data grant through the fixed system icacls.
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: {
			preferencesPermissions: createPeerProtectionTestPolicy(),
			peerStatePermissions: createPeerProtectionTestPolicy(),
		},
	});
	await side.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	const hostId = await addDestination(side, "Unsuppressed", port);
	assert.equal(side.coordinator.read().hosts?.find((candidate) => candidate.id === hostId)?.reconnectSuppressed, false);
	const saved = readFileSync(fixture.preferencesPath);

	// The trust store is still uninitialized. Its identity initialization shares the
	// same session-host parent as the loaded preferences, so a refusal there is
	// authority loss for the opt-in even though the settings store reported nothing.
	const restoreParent = refuseOwnerControlledParent(fixture);
	try {
		await side.coordinator.perform({ type: "peer-connect", hostId });
		const snapshot = side.coordinator.read();
		assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), false,
			"a trust-side session-host refusal closes the remote review opt-in");
		const settings = snapshot.settings;
		assert.ok(settings);
		assert.equal(Object.prototype.hasOwnProperty.call(settings, "remoteReviewSettingsEnabled"), false,
			"the snapshot omits the opt-in rather than publishing stale On authority");
		assert.equal(settings?.bellEnabled, true, "an unrelated saved row keeps its prior value");
		assert.equal(settings?.viewerNativeInputEnabled, true);
		assert.equal(settings?.remoteHistoryDeleteEnabled, true);
		assert.ok(snapshot.storage?.problems.some((problem) => problem.store === "trust"
			&& problem.object === "session-host" && problem.reason !== null),
			"the refusal is reported on the trust side and names the shared parent");
		assert.equal(snapshot.listener.state, "off");
		assert.equal(existsSync(fixture.statePath), false, "no identity was published");
		const host = snapshot.hosts?.find((candidate) => candidate.id === hostId);
		assert.ok(host);
		assert.equal(host.state, "error");
		assert.match(host.message ?? "", /identity|storage/i, "Connect stopped before reaching the transport");
		assert.deepEqual(readFileSync(fixture.preferencesPath), saved, "Connect never rewrote preferences");
		await assertRefused(port);
		assertRefusedParentNotRepaired(fixture);
	} finally {
		restoreParent();
	}
});

/**
 * Windows refuses to rename a directory that contains a file with an open
 * handle (EPERM), so on Windows the late parent replacement in the two
 * fixtures below cannot run while the store's protected temporary is still
 * open at protectCreatedFile time. POSIX keeps the original timing: the
 * fixture swaps the parent directly inside the real protectCreatedFile
 * call, and run() is a pass-through that installs no fs observation.
 * On Windows this narrowly scoped, synchronous, test-local observation
 * replaces fs.openSync and fs.closeSync on the mutable node:fs
 * module object (the object the compiled stores call through) for exactly
 * one store operation. It records only real successful opens, and the real
 * protectCreatedFile call arms the fixture by binding the descriptor
 * already open for that exact temporary path — no suffix guessing. The
 * fixture's real parent swap then runs exactly once, immediately after the
 * real closeSync of that exact descriptor succeeds and before the store's
 * next receipt check. Results are never synthesized and failures are never
 * intercepted; bindings clear on close, and the real fs functions are
 * always restored, including when the operation throws.
 */
function createLateSwapAfterProtectedTempClose(t: TestContext): {
	/** Bind the one real swap to the exact temporary path recorded by the
	 * store's real protectCreatedFile call. */
	arm(path: string, swap: () => void): void;
	/** Run one real store operation with the observation installed, always
	 * restoring the real fs.openSync and fs.closeSync afterwards. */
	run<A>(operation: () => Promise<A>): Promise<A>;
} {
	const openDescriptors = new Map<string, number>();
	let armedDescriptor: number | undefined;
	let armedSwap: (() => void) | undefined;
	let swapRan = false;
	return {
		arm(path, swap) {
			if (swapRan || armedSwap !== undefined) return;
			const descriptor = openDescriptors.get(path);
			// Only a real successful open of this exact path can bind; a
			// missing binding leaves the fixture's own assertion failing.
			if (descriptor === undefined) return;
			armedDescriptor = descriptor;
			armedSwap = swap;
		},
		async run<A>(operation: () => Promise<A>): Promise<A> {
			// Off Windows nothing is observed: POSIX never needed the delay.
			if (process.platform !== "win32") return await operation();
			const realOpenSync = fs.openSync;
			const realCloseSync = fs.closeSync;
			const openMock = t.mock.method(fs, "openSync", ((...args: unknown[]): number => {
				const descriptor = (realOpenSync as unknown as (...rest: unknown[]) => number)(...args);
				if (typeof args[0] === "string") openDescriptors.set(args[0], descriptor);
				return descriptor;
			}) as unknown as typeof fs.openSync);
			const closeMock = t.mock.method(fs, "closeSync", ((descriptor: number): void => {
				realCloseSync(descriptor);
				for (const [path, openDescriptor] of openDescriptors) {
					if (openDescriptor === descriptor) openDescriptors.delete(path);
				}
				if (!swapRan && armedSwap !== undefined && descriptor === armedDescriptor) {
					const swap = armedSwap;
					armedDescriptor = undefined;
					armedSwap = undefined;
					swapRan = true;
					swap();
				}
			}) as unknown as typeof fs.closeSync);
			try {
				return await operation();
			} finally {
				openMock.mock.restore();
				closeMock.mock.restore();
			}
		},
	};
}

test("a trust-side late state-directory receipt refusal closes the remote review opt-in before publishing", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const trustPolicy = createPeerProtectionTestPolicy();
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: { preferencesPermissions: createPeerProtectionTestPolicy(), peerStatePermissions: trustPolicy },
	});
	await side.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	const port = await reserveLoopbackPort(t);
	const hostId = await addDestination(side, "Late parent replacement", port);
	const saved = readFileSync(fixture.preferencesPath);
	const replacedParent = `${fixture.sessionHostDir}.replaced`;
	const lateSwap = createLateSwapAfterProtectedTempClose(t);
	let replaced = false;
	trustPolicy.fail = (call) => {
		if (call.operation !== "protectCreatedFile" || replaced) return false;
		const swap = (): void => {
			// Replace the shared parent after identity initialization captured its receipt,
			// then move both children into the replacement so their own receipts still
			// match. Only the late state-directory fence can detect this replacement.
			const parentBefore = lstatSync(fixture.sessionHostDir);
			const peersBefore = lstatSync(fixture.peersDir);
			const preferencesBefore = lstatSync(fixture.preferencesDir);
			renameSync(fixture.sessionHostDir, replacedParent);
			mkdirSync(fixture.sessionHostDir, { mode: 0o700 });
			renameSync(join(replacedParent, "peers"), join(fixture.sessionHostDir, "peers"));
			renameSync(join(replacedParent, "peer-preferences"), join(fixture.sessionHostDir, "peer-preferences"));
			// The swap completed only if every move landed: each exact child
			// kept its dev/ino identity under the new parent, and the shared
			// parent is a different object.
			const peersAfter = lstatSync(fixture.peersDir);
			const preferencesAfter = lstatSync(fixture.preferencesDir);
			assert.equal(peersAfter.dev, peersBefore.dev);
			assert.equal(peersAfter.ino, peersBefore.ino);
			assert.equal(preferencesAfter.dev, preferencesBefore.dev);
			assert.equal(preferencesAfter.ino, preferencesBefore.ino);
			assert.notEqual(lstatSync(fixture.sessionHostDir).ino, parentBefore.ino);
			replaced = true;
		};
		if (process.platform === "win32") {
			// Windows refuses the parent rename while the identity temporary
			// is still open, so arm on this exact real protectCreatedFile
			// call: the swap runs once immediately after the real close of
			// this exact descriptor, before the store's next receipt check.
			lateSwap.arm(call.path, swap);
		} else {
			// POSIX keeps the original timing: the swap runs here, inside
			// the real protectCreatedFile call.
			swap();
		}
		return false;
	};

	await lateSwap.run(() => side.coordinator.perform({ type: "peer-connect", hostId }));
	assert.equal(replaced, true);
	const snapshot = side.coordinator.read();
	assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), false,
		"a late trust-side parent receipt refusal closes the remote review opt-in");
	const settings = snapshot.settings;
	assert.ok(settings);
	assert.equal(Object.prototype.hasOwnProperty.call(settings, "remoteReviewSettingsEnabled"), false,
		"the snapshot omits the opt-in rather than publishing stale On authority");
	assert.equal(settings?.bellEnabled, true, "an unrelated saved row keeps its prior value");
	assert.equal(settings?.viewerNativeInputEnabled, true);
	assert.equal(settings?.remoteHistoryDeleteEnabled, true);
	assert.ok(snapshot.storage?.problems.some((problem) => problem.store === "trust"
		&& problem.reason === "changed" && problem.object === "session-host"),
		"the late trust-side fence reports the changed shared parent");
	assert.equal(existsSync(fixture.statePath), false, "no identity was published");
	const host = snapshot.hosts?.find((candidate) => candidate.id === hostId);
	assert.ok(host);
	assert.equal(host.state, "error");
	assert.match(host.message ?? "", /identity|storage/i, "Connect stopped before reaching the transport");
	assert.deepEqual(readFileSync(fixture.preferencesPath), saved, "Connect never rewrote preferences");
});

test("a late state-directory receipt refusal closes the remote review opt-in without publishing", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const policy = createPeerProtectionTestPolicy();
	const side = await startCoordinator(t, {
		agentDir: fixture.agentDir,
		testHooks: { preferencesPermissions: policy, peerStatePermissions: createPeerProtectionTestPolicy() },
	});
	await side.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	const saved = readFileSync(fixture.preferencesPath);
	const replacedParent = `${fixture.sessionHostDir}.replaced`;
	const lateSwap = createLateSwapAfterProtectedTempClose(t);
	let replaced = false;
	policy.fail = (call) => {
		if (call.operation !== "protectCreatedFile" || replaced) return false;
		const swap = (): void => {
			// Replace only the shared state directory, then move the still-receipt-matching
			// preferences directory into it. The temp file and preferences directory keep
			// their receipts; only the late state-directory fence fails.
			const parentBefore = lstatSync(fixture.sessionHostDir);
			const preferencesBefore = lstatSync(fixture.preferencesDir);
			renameSync(fixture.sessionHostDir, replacedParent);
			mkdirSync(fixture.sessionHostDir, { mode: 0o700 });
			renameSync(join(replacedParent, "peer-preferences"), join(fixture.sessionHostDir, "peer-preferences"));
			// The swap completed only if every move landed: the exact child
			// kept its dev/ino identity under the new parent, and the shared
			// parent is a different object.
			const preferencesAfter = lstatSync(fixture.preferencesDir);
			assert.equal(preferencesAfter.dev, preferencesBefore.dev);
			assert.equal(preferencesAfter.ino, preferencesBefore.ino);
			assert.notEqual(lstatSync(fixture.sessionHostDir).ino, parentBefore.ino);
			replaced = true;
		};
		if (process.platform === "win32") {
			// Windows refuses the parent rename while the protected temporary
			// is still open, so arm on this exact real protectCreatedFile
			// call: the swap runs once immediately after the real close of
			// this exact descriptor, before the store's next receipt check.
			lateSwap.arm(call.path, swap);
		} else {
			// POSIX keeps the original timing: the swap runs here, inside
			// the real protectCreatedFile call.
			swap();
		}
		return false;
	};

	await lateSwap.run(() => side.coordinator.perform({ type: "peer-bell", enabled: false }));
	assert.equal(replaced, true);
	assert.equal(side.coordinator.readRemoteReviewSettingsEnabled(), false,
		"a late parent receipt refusal closes the remote review opt-in");
	const settings = side.coordinator.read().settings;
	assert.ok(settings);
	assert.equal(Object.prototype.hasOwnProperty.call(settings, "remoteReviewSettingsEnabled"), false,
		"the snapshot omits the opt-in rather than publishing stale On authority");
	assert.equal(settings?.bellEnabled, true, "the prior unrelated value is preserved");
	assert.equal(settings?.viewerNativeInputEnabled, true);
	assert.equal(settings?.remoteHistoryDeleteEnabled, true);
	assert.ok(side.coordinator.read().storage?.problems.some((problem) => problem.store === "settings"
		&& problem.reason === "changed" && problem.object === "session-host"),
		"the late fence reports the changed shared parent");
	assert.deepEqual(readFileSync(fixture.preferencesPath), saved, "the failed save did not publish");
});

test("unavailable protected preferences close viewer native I/O after a post-commit failure", async (t) => {
	for (const command of [
		{ type: "peer-viewer-native-input", enabled: false },
		{ type: "peer-bell", enabled: true },
	] as const) {
		const fixture = createOwnedAgentDir(t);
		const policy = createPeerProtectionTestPolicy();
		const log = createSnapshotLog();
		const coordinator = createPeerCoordinator({
			agentDir: fixture.agentDir,
			inventory: createFakeInventory(),
			onChange: log.onChange,
			onIncomingConsentArrival: log.onArrival,
			testHooks: { ...hooks(), preferencesPermissions: policy },
			nativeIo: { authorizeInput: () => true, onCopy: () => undefined },
		});
		t.after(async () => {
			try { await coordinator.close(); } catch { /* observed shutdown outcome */ }
		});
		await coordinator.start();
		await coordinator.perform({ type: "peer-bell", enabled: false });
		await coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
		const before = coordinator.content.readViewerNativeInputPolicy?.();
		assert.ok(before !== undefined && before.enabled, "valid protected settings permit viewer input");
		assert.equal(coordinator.readRemoteHistoryDeleteEnabled(), true);
		assert.equal(coordinator.readRemoteReviewSettingsEnabled(), true);

		// The rename has published bytes before this final protection check fails.
		// The protected handle is now unusable, not a new default-On document.
		policy.fail = (call) => call.operation === "assertPrivateFile";
		await coordinator.perform(command);
		const after = coordinator.content.readViewerNativeInputPolicy?.();
		assert.ok(after !== undefined);
		assert.equal(after.enabled, false, "unavailable protected settings never leave viewer input/copy On");
		assert.ok(after.generation > before.generation, "storage loss retires existing input admissions");
		assert.equal(coordinator.readRemoteHistoryDeleteEnabled(), false, "the owner policy also fails closed");
		assert.equal(coordinator.readRemoteReviewSettingsEnabled(), false, "the remote review opt-in also fails closed");
		const unavailableSettings = coordinator.read().settings;
		assert.ok(unavailableSettings);
		assert.equal(Object.prototype.hasOwnProperty.call(unavailableSettings, "remoteReviewSettingsEnabled"), false,
			"a poisoned handle omits the opt-in from the snapshot");
		assert.equal(unavailableSettings?.bellEnabled, false, "unrelated rows keep their own saved values");
		assert.equal(unavailableSettings?.viewerNativeInputEnabled, true);
		assert.equal(coordinator.read().settings?.bellEnabled, false, "legacy unsaved preference semantics stay unchanged");
		assert.match(coordinator.read().notice ?? "", /could not be saved/);
		const published = readFileSync(fixture.preferencesPath);

		policy.fail = null;
		await coordinator.perform({ type: "peer-viewer-native-input", enabled: true });
		await coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
		assert.equal(coordinator.content.readViewerNativeInputPolicy?.().enabled, false,
			"an unusable handle cannot automatically re-enable input/copy");
		assert.equal(coordinator.readRemoteReviewSettingsEnabled(), false,
			"an unusable handle cannot revive the remote review opt-in");
		assert.deepEqual(readFileSync(fixture.preferencesPath), published, "no repair or replacement of the unavailable document");
	}
});

test("a present malformed flag makes settings unavailable, untouched, and both facts Off", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const seed = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	await seed.coordinator.perform({ type: "peer-bell", enabled: false });
	await seed.coordinator.close();
	const document = { ...readPreferencesJson(fixture), viewerNativeInputEnabled: "false" };
	// Same protected inode, only its bytes replaced, exactly as a damaged file would be.
	writeFileSync(fixture.preferencesPath, `${JSON.stringify(document)}\n`);
	const before = readFileSync(fixture.preferencesPath);

	const log = createSnapshotLog();
	const coordinator = createPeerCoordinator({
		agentDir: fixture.agentDir,
		inventory: createFakeInventory(),
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
		testHooks: hooks(),
		nativeIo: { authorizeInput: () => true, onCopy: () => undefined },
	});
	t.after(async () => {
		try {
			await coordinator.close();
		} catch {
			// A rejected close is an observed outcome, never a hook failure.
		}
	});
	await coordinator.start();
	assert.equal(coordinator.read().status, "unavailable");
	assert.equal(coordinator.read().settings, null, "a malformed flag is never displayed as its default");
	assert.equal(coordinator.readRemoteHistoryDeleteEnabled(), false);
	assert.equal(coordinator.readRemoteReviewSettingsEnabled(), false);
	assert.equal(coordinator.content.readViewerNativeInputPolicy?.().enabled, false);
	await coordinator.perform({ type: "peer-viewer-native-input", enabled: true });
	await coordinator.perform({ type: "peer-remote-history-delete", enabled: true });
	await coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	assert.match(coordinator.read().notice ?? "", /unavailable/);
	assert.deepEqual(readFileSync(fixture.preferencesPath), before, "the refused document is never repaired");
});

test("a malformed remote review opt-in fails closed and stays untouched", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const seed = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	await seed.coordinator.perform({ type: "peer-bell", enabled: false });
	await seed.coordinator.close();
	const document = { ...readPreferencesJson(fixture), remoteReviewSettingsEnabled: "true" };
	// Same protected inode, only its bytes replaced, exactly as a damaged file would be.
	writeFileSync(fixture.preferencesPath, `${JSON.stringify(document)}\n`);
	const before = readFileSync(fixture.preferencesPath);

	const coordinator = await startCoordinator(t, { agentDir: fixture.agentDir, testHooks: hooks() });
	assert.equal(coordinator.coordinator.read().status, "unavailable");
	assert.equal(coordinator.coordinator.read().settings, null, "a malformed opt-in is never displayed as Off authority");
	assert.equal(coordinator.coordinator.readRemoteReviewSettingsEnabled(), false,
		"a malformed opt-in is never live authority");
	await coordinator.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	assert.match(coordinator.coordinator.read().notice ?? "", /unavailable/);
	assert.deepEqual(readFileSync(fixture.preferencesPath), before, "the refused document is never repaired");
});

test("a throwing request accessor is a malformed-input refusal, not a rejection", async (t) => {
	const fixture = createOwnedAgentDir(t);
	const log = createSnapshotLog();
	const coordinator = createPeerCoordinator({
		agentDir: fixture.agentDir,
		inventory: createFakeInventory(),
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
		testHooks: hooks(),
		nativeIo: { authorizeInput: () => true, onCopy: () => undefined },
	});
	t.after(async () => {
		try {
			await coordinator.close();
		} catch {
			// A rejected close is an observed outcome, never a hook failure.
		}
	});
	await coordinator.start();
	const hostile = {
		get hostId(): string {
			throw new Error("hostile accessor");
		},
	};
	const result = await coordinator.content.sendNativeInput?.(hostile as unknown as PeerNativeInputRequest);
	assert.deepEqual(result, { status: "not-sent", reason: "invalid-input" });
	// A nested accessor is refused the same way.
	const nested = inputRequestFixture();
	const nestedHostile = {
		...nested,
		get source(): never {
			throw new Error("hostile nested accessor");
		},
	};
	const nestedResult = await coordinator.content.sendNativeInput?.(
		nestedHostile as unknown as PeerNativeInputRequest,
	);
	assert.deepEqual(nestedResult, { status: "not-sent", reason: "invalid-input" });
});

/* ------------------------------------------------------------------------- *
 * Rowless owner create over the existing roster channel.
 *
 * These cases use the REAL TLS loopback pair, the real roster bridge, and the
 * real coordinator, with an in-memory authoritative inventory standing in for the
 * session manager. The owner here starts with an EMPTY roster on purpose: a
 * first child is exactly the rowless case, so no row, selection, native tuple,
 * viewer, or display fact may be required anywhere on the path.
 * ------------------------------------------------------------------------- */

/**
 * An owner destination with an EMPTY current roster plus a connected requester
 * that holds one authoritative observation of the owner's run.
 */
async function createPair(
	t: TestContext,
	options: { readonly createOwnedSession?: PeerCoordinatorOptions["createOwnedSession"] } = {},
): Promise<{ host: StartedCoordinator; requester: StartedCoordinator; hostId: string }> {
	const hostFixture = createOwnedAgentDir(t);
	const requesterFixture = createOwnedAgentDir(t);
	const host = await startCoordinator(t, {
		agentDir: hostFixture.agentDir,
		inventory: createFakeInventory([]),
		testHooks: hooks(),
		...(options.createOwnedSession === undefined ? {} : { createOwnedSession: options.createOwnedSession }),
	});
	await host.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const port = host.coordinator.read().listener.port as number;
	const requester = await startCoordinator(t, {
		agentDir: requesterFixture.agentDir,
		inventory: createFakeInventory(),
		testHooks: hooks(),
	});
	const hostId = await addDestination(requester, "Owner host", port);
	await connectWithApprovals(requester, host, hostId);
	await waitConnected(requester, "the owner's empty current roster observation");
	return { host, requester, hostId };
}

test("a create reaches the shared owner provider for the exact observed run and workspace, with no row or selection", async (t) => {
	const calls: OwnerCreateRequest[] = [];
	const pair = await createPair(t, {
		createOwnedSession: async (request, stillAuthorized) => {
			calls.push(request);
			assert.equal(stillAuthorized(), true, "the provider is handed the owner's live re-proof");
			return { kind: "started", hostRunId: request.hostRunId, rowId: "native-1" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	const workspace = "/srv/owner/first child";
	// Nothing is selected, displayed, or projected as a row yet.
	assert.equal(pair.requester.coordinator.content.readContent().state, "none");
	assert.deepEqual(pair.requester.coordinator.read().hosts?.[0]?.roster.rows, []);
	const result = await pair.requester.coordinator.ownerCreate.createSession(
		{ hostId: pair.hostId, hostRunId, workspace },
		{ stillCurrent: () => true },
	);
	assert.deepEqual(result, {
		kind: "owner-result",
		facts: { kind: "started", hostRunId, rowId: "native-1" },
	});
	assert.deepEqual(calls, [{ hostRunId, workspace }],
		"the exact observed run and canonical workspace reach the shared provider");
	// A result is never an optimistic local row, selection, or focus change.
	assert.deepEqual(pair.requester.coordinator.read().hosts?.[0]?.roster.rows, []);
	assert.equal(pair.requester.coordinator.content.readContent().target, null);
	// Only the owner's own authoritative roster can add the new row.
	await pair.host.inventory.setRows([rowView("native-1")]);
	await pair.requester.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.roster.rows?.length === 1,
		"the owner's own new row reaches the projection",
	);
	assert.deepEqual(pair.requester.coordinator.read().hosts?.[0]?.roster.rows?.map((row) => row.id), ["native-1"]);
});

test("an owner without a create provider refuses with a fixed not-sent capability result", async (t) => {
	const pair = await createPair(t);
	const hostRunId = observedRun(pair.requester);
	assert.deepEqual(await pair.requester.coordinator.ownerCreate.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/owner/child" },
		{ stillCurrent: () => true },
	), { kind: "not-sent", reason: "capability-unsupported" });
});

test("a create names one exact run, destination, and workspace and refuses to retarget anything else", async (t) => {
	const calls: OwnerCreateRequest[] = [];
	const pair = await createPair(t, {
		createOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "refused" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	const target = pair.requester.coordinator.ownerCreate;
	const stillCurrent = { stillCurrent: () => true };
	assert.deepEqual(await target.createSession(
		{ hostId: "not-a-host", hostRunId, workspace: "/srv/owner/child" }, stillCurrent),
	{ kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId: "other-run", workspace: "/srv/owner/child" }, stillCurrent),
	{ kind: "not-sent", reason: "target-unavailable" },
	"the run is required input and is never rewritten to a newer one");
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "" }, stillCurrent),
	{ kind: "not-sent", reason: "invalid-request" });
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/\u0000bad" }, stillCurrent),
	{ kind: "not-sent", reason: "invalid-request" });
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: 7 as never }, stillCurrent),
	{ kind: "not-sent", reason: "invalid-request" });
	// The caller's own written-form/run/workspace proof is required, not optional.
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/owner/child" }, {} as never),
	{ kind: "not-sent", reason: "invalid-request" });
	// A proof that no longer holds refuses the request before submission.
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/owner/child" },
		{ stillCurrent: () => false }),
	{ kind: "not-sent", reason: "target-unavailable" });
	// A throwing proof is no proof at all.
	assert.deepEqual(await target.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/owner/child" },
		{ stillCurrent: () => { throw new Error("synthetic form fence failure"); } }),
	{ kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(calls, [], "no unusable or unproved request is ever forwarded or retargeted");
});

test("a disconnected destination cannot be addressed by a create", async (t) => {
	const calls: OwnerCreateRequest[] = [];
	const pair = await createPair(t, {
		createOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "started", hostRunId: request.hostRunId, rowId: "native-1" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	await pair.requester.coordinator.perform({ type: "peer-disconnect", hostId: pair.hostId });
	assert.equal(pair.requester.coordinator.read().hosts?.[0]?.state, "disconnected");
	assert.deepEqual(await pair.requester.coordinator.ownerCreate.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/owner/child" },
		{ stillCurrent: () => true },
	), { kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(calls, [], "a disconnected destination is never addressed");
});

test("a coordinator that is closing never submits a create", async (t) => {
	const calls: OwnerCreateRequest[] = [];
	const pair = await createPair(t, {
		createOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "started", hostRunId: request.hostRunId, rowId: "native-1" };
		},
	});
	const hostRunId = observedRun(pair.requester);
	await pair.requester.coordinator.close();
	assert.deepEqual(await pair.requester.coordinator.ownerCreate.createSession(
		{ hostId: pair.hostId, hostRunId, workspace: "/srv/owner/child" },
		{ stillCurrent: () => true },
	), { kind: "not-sent", reason: "not-ready" });
	assert.deepEqual(calls, []);
});

test("a create is never submitted for a run the destination no longer observes", async (t) => {
	const calls: OwnerCreateRequest[] = [];
	const pair = await createPair(t, {
		createOwnedSession: async (request) => {
			calls.push(request);
			return { kind: "started", hostRunId: request.hostRunId, rowId: "native-1" };
		},
	});
	const runA = observedRun(pair.requester);
	// The owner's manager is replaced by a new run, exactly as a restarted host's
	// would be, and the same destination adopts it through an explicit reconnect.
	pair.host.inventory.setRun("owner-run-b");
	await pair.requester.coordinator.perform({ type: "peer-disconnect", hostId: pair.hostId });
	await pair.requester.coordinator.perform({ type: "peer-connect", hostId: pair.hostId });
	const adopted = await pair.requester.log.waitFor(
		(snapshot) => snapshot.hosts?.[0]?.roster.state === "current"
			&& snapshot.hosts[0].roster.hostRunId === "owner-run-b",
		"the destination's adopted owner run",
	);
	assert.equal(adopted.hosts?.[0]?.roster.hostRunId, "owner-run-b");
	assert.notEqual(observedRun(pair.requester), runA, "the observed run really changed");
	// A request built from the previous observation is refused before submission,
	// even though the caller's own proof still answers true.
	assert.deepEqual(await pair.requester.coordinator.ownerCreate.createSession(
		{ hostId: pair.hostId, hostRunId: runA, workspace: "/srv/owner/old-run" },
		{ stillCurrent: () => true },
	), { kind: "not-sent", reason: "target-unavailable" });
	assert.deepEqual(calls, [], "no create frame is submitted for a run this side no longer observes");
});
