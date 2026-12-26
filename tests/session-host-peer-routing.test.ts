/**
 * Real loopback peer coordinators with isolated trust stores and TLS pairing.
 * Only the inventory and owner-side Review and rename handlers are synthetic.
 */
import assert from "node:assert/strict";
import * as rosterBridge from "../src/session-host/network/roster-bridge-client";
import { decodeRosterBridgeFrame, encodeRosterBridgeFrame } from "../src/session-host/network/roster-bridge-protocol";
import { SessionPeerDirectory } from "../src/session-host/session-peer-directory";
import type { SessionPeerEnvelope } from "../src/session-host/session-peer";
import { SidebarController } from "../src/session-host/sidebar";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
	createPeerCoordinator,
	type PeerCoordinatorOptions,
	type PeerCoordinatorTestHooks,
} from "../src/session-host/network/peer-coordinator";
import type {
	OwnerRenameHandler,
	OwnerRenameRequest,
} from "../src/session-host/network/peer-rename";
import type { OwnerReviewSettingsHandler } from "../src/session-host/network/peer-review-settings";
import type {
	PeerUiCommand,
	PeerUiHost,
	PeerUiSnapshot,
	PeerUiTrustedPeer,
} from "../src/session-host/peer-ui-protocol";
import { createPeerCoordinatorTestPolicy, useNativePeerProtection } from "./session-host-network-peer-state-fixtures";
import {
	consentsOf,
	createFakeInventory,
	createSnapshotLog,
	delay,
	rowView,
	type FakeInventory,
	type SnapshotLog,
} from "./session-host-network-peer-coordinator-helpers";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

type RoutingToggle = "bidirectionalSyncEnabled" | "relayHostsEnabled" | "allowHostRelay";

type RoutingCommandType = "peer-bidirectional-sync" | "peer-relay-hosts" | "peer-allow-host-relay";

const ROUTING_COMMAND: Readonly<Record<RoutingToggle, RoutingCommandType>> = Object.freeze({
	bidirectionalSyncEnabled: "peer-bidirectional-sync",
	relayHostsEnabled: "peer-relay-hosts",
	allowHostRelay: "peer-allow-host-relay",
});

function routingHosts(snapshot: PeerUiSnapshot): readonly PeerUiHost[] {
	return snapshot.hosts ?? [];
}

function routingCommand(toggle: RoutingToggle, enabled: boolean): PeerUiCommand {
	return { type: ROUTING_COMMAND[toggle], enabled };
}

function hooks(): PeerCoordinatorTestHooks {
	return { preferencesPermissions: createPeerCoordinatorTestPolicy(), peerStatePermissions: createPeerCoordinatorTestPolicy() };
}

/** One synthetic owner Review configuration envelope, opaque on the owner side. */
const OWNER_ENVELOPE = new TextEncoder().encode(JSON.stringify({
	owner: { model: "owner-model", note: "日本語 ünïcödé" },
}));

/** One synthetic viewer-authored envelope to save. */
const VIEWER_ENVELOPE = new TextEncoder().encode(JSON.stringify({
	viewer: { model: "chosen-model", gate: { enabled: true } },
}));

interface ReviewProvider {
	readonly handler: OwnerReviewSettingsHandler;
	readonly calls: Array<{ kind: string; hostRunId: string; payload: Uint8Array | undefined; peerKeyFingerprint: string }>;
}

function reviewProvider(): ReviewProvider {
	const calls: ReviewProvider["calls"] = [];
	const handler: OwnerReviewSettingsHandler = (request) => {
		calls.push({
			kind: request.kind,
			hostRunId: request.hostRunId,
			payload: request.payload,
			peerKeyFingerprint: request.peerKey.fingerprint,
		});
		if (request.kind === "load") return { kind: "accepted", payload: OWNER_ENVELOPE };
		return { kind: "accepted" };
	};
	return { handler, calls };
}

interface RenameProvider {
	readonly handler: OwnerRenameHandler;
	readonly calls: OwnerRenameRequest[];
}

/** A scripted owner rename lane: records the exact request, reports `renamed`. */
function renameProvider(): RenameProvider {
	const calls: OwnerRenameRequest[] = [];
	return {
		calls,
		handler: async (request) => {
			calls.push(request);
			return { kind: "renamed" };
		},
	};
}

const PROVEN = Object.freeze({ stillCurrent: (): boolean => true });

interface Side {
	readonly directory: SessionPeerDirectory;
	readonly deliveries: Array<{ target: string; envelope: SessionPeerEnvelope }>;
	readonly coordinator: ReturnType<typeof createPeerCoordinator>;
	readonly log: SnapshotLog;
	readonly inventory: FakeInventory;
	/** This side's own inventory run: the identity its roster observations carry. */
	readonly runId: string;
	readonly agentDir: string;
}

function inventoryRunId(inventory: FakeInventory): string {
	const watch = inventory.watchInventory(() => undefined);
	assert.ok(watch !== undefined && watch.snapshot !== undefined, "the fixture inventory is observable");
	const runId = watch.snapshot.hostRunId;
	watch.unsubscribe();
	return runId;
}

/**
 * A side's identity fingerprint is only established by an explicit Enable or
 * Connect (startup never generates one), so callers read it after that side
 * has listened or dialed — never right after `start()`.
 */
function identity(side: Side): string {
	const fingerprint = side.coordinator.read().identityFingerprint;
	assert.ok(fingerprint, "the side has an identity fingerprint once it has listened or dialed");
	return fingerprint;
}

/**
 * One fixture directory with exactly ONE teardown hook, registered when the
 * directory is first created. The hook closes the MOST RECENTLY opened
 * coordinator (a rejection surfaces — an unconfirmed network shutdown is
 * never swallowed) and removes the directory in `finally` so cleanup runs
 * either way. A persistence reopen replaces the tracked coordinator BEFORE
 * `start()` — so even a failed startup leaves the replacement (and its
 * directory) owned by the single hook — and never registers a second hook
 * against the same directory.
 */
interface SideStorage {
	readonly root: string;
	current?: ReturnType<typeof createPeerCoordinator>;
}

async function startSide(
	t: TestContext,
	options: {
		readonly inventory?: FakeInventory;
		readonly reviewSettingsProvider?: OwnerReviewSettingsHandler;
		readonly renameOwnedSession?: OwnerRenameHandler;
		readonly reuse?: SideStorage;
		/** Owner-create providers and declarations, passed through unchanged. */
		readonly ownerCreate?: Partial<PeerCoordinatorOptions>;
		/** Retry clock or delays, added to the shared protection hooks. */
		readonly retryHooks?: PeerCoordinatorTestHooks;
	},
): Promise<Side & { readonly storage: SideStorage }> {
	const storage: SideStorage = options.reuse ?? {
		root: realpathSync(mkdtempSync(join(tmpdir(), "prg-peer-routing-"))),
	};
	const agentDir = join(storage.root, "agent");
	if (options.reuse === undefined) {
		t.after(async () => {
			try {
				await storage.current?.close();
			} finally {
				rmSync(storage.root, { recursive: true, force: true });
			}
		});
		chmodSync(storage.root, 0o700);
		mkdirSync(agentDir, { mode: 0o700 });
	}
	const log = createSnapshotLog();
	const inventory = options.inventory ?? createFakeInventory();
	const deliveries: Side["deliveries"] = [];
	const rows = (["pi", "claude", "codex"] as const).map(backend => ({
		id: backend, backend, label: backend, lifecycle: "alive" as const, hasLiveProcess: true, workspace: "/test", busy: false,
	}));
	const directory: SessionPeerDirectory = new SessionPeerDirectory({
		network: () => coordinator.readSessionMessaging(),
		rows: () => rows, runId: () => inventoryRunId(inventory),
		target: id => {
			const row = rows.find(row => row.id === id);
			if (!row) return;
			return {
				harness: row.backend, available: true, current: () => true, conversationId: row.id,
				deliver: async envelope => {
					deliveries.push({ target: id, envelope });
					return "accepted";
				},
			};
		},
	});
	const coordinator = createPeerCoordinator({
		onSessionMessage: (from, request, signal) => directory.receive(from, request, signal),
		agentDir,
		inventory,
		onChange: log.onChange,
		onIncomingConsentArrival: log.onArrival,
		testHooks: { ...hooks(), ...options.retryHooks },
		...(options.reviewSettingsProvider === undefined
			? {}
			: { reviewSettingsProvider: options.reviewSettingsProvider }),
		...(options.renameOwnedSession === undefined
			? {}
			: { renameOwnedSession: options.renameOwnedSession }),
		...options.ownerCreate,
	} as PeerCoordinatorOptions);
	storage.current = coordinator;
	await coordinator.start();
	await log.waitFor(
		(snapshot) => snapshot.status === "ready" && snapshot.settings !== null,
		"a ready snapshot with settings",
	);
	return { coordinator, directory, deliveries, log, inventory, agentDir, storage, runId: inventoryRunId(inventory) };
}

async function listen(side: Side): Promise<number> {
	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
	const state = side.coordinator.read().listener;
	assert.equal(state.state, "listening", state.message ?? "owned loopback listener unavailable");
	const port = state.port;
	assert.ok(port, "the listener bound a loopback port");
	return port;
}

/**
 * Real authenticated pairing: the dialer approves the first-use server key and
 * the listener approves the directional incoming grant; the dialer ends with a
 * connected destination whose owner roster is current.
 */
async function pair(
	dialer: Side,
	listener: Side,
	label: string,
): Promise<{ readonly hostId: string; readonly hostRunId: string }> {
	const listenerState = listener.coordinator.read().listener;
	assert.equal(listenerState.state, "listening");
	const port = listenerState.port;
	assert.ok(port);
	await dialer.coordinator.perform({ type: "peer-add", label, host: "127.0.0.1", port: String(port) });
	const hostId = dialer.coordinator.read().hosts?.find((host) => host.label === label)?.id;
	assert.ok(hostId, `the ${label} destination was saved`);
	const connecting = dialer.coordinator.perform({ type: "peer-connect", hostId });
	const withKey = await dialer.log.waitFor(
		(snapshot) => consentsOf(snapshot, "server-key").length > 0,
		`${label}: the local first-use key consent`,
	);
	const keyConsent = consentsOf(withKey, "server-key")[0];
	assert.ok(keyConsent);
	assert.equal(dialer.coordinator.decideConsent(keyConsent.id, "approve"), true);
	const withIncoming = await listener.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").length > 0,
		`${label}: the directional grant consent`,
	);
	const incoming = consentsOf(withIncoming, "incoming")[0];
	assert.ok(incoming);
	assert.equal(listener.coordinator.decideConsent(incoming.id, "approve"), true);
	await connecting;
	const connected = await dialer.log.waitFor(
		(snapshot) => snapshot.hosts?.some((host) => host.id === hostId
			&& host.state === "connected" && host.roster.state === "current") === true,
		`${label}: connected with a current roster`,
	);
	const host = connected.hosts?.find((candidate) => candidate.id === hostId);
	assert.ok(host?.roster.hostRunId, "the paired owner run is observed");
	return { hostId, hostRunId: host.roster.hostRunId };
}

async function setRouting(side: Side, toggle: RoutingToggle, enabled: boolean): Promise<void> {
	await side.coordinator.perform(routingCommand(toggle, enabled));
	await side.log.waitFor(
		(snapshot) => snapshot.settings?.[toggle] === enabled,
		`${toggle} became ${enabled ? "On" : "Off"}`,
	);
}

/** The dialer approves the pending reverse `incoming` consent naming the counterpart. */
async function approveReverseConsent(dialer: Side, counterpartFingerprint: string): Promise<void> {
	const withConsent = await dialer.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").some((consent) => consent.fingerprint === counterpartFingerprint),
		"the explicit reverse incoming consent on the dialer",
	);
	const consent = consentsOf(withConsent, "incoming").find((candidate) => candidate.fingerprint === counterpartFingerprint);
	assert.ok(consent, "the reverse consent names the counterpart identity");
	assert.equal(dialer.coordinator.decideConsent(consent.id, "approve"), true);
}

function hostByRun(snapshot: PeerUiSnapshot, runId: string): PeerUiHost | undefined {
	return routingHosts(snapshot).find((host) => host.roster.hostRunId === runId);
}

function hostsForOrigin(snapshot: PeerUiSnapshot, fingerprint: string): readonly PeerUiHost[] {
	return routingHosts(snapshot).filter((host) => host.fingerprint === fingerprint);
}

function trustedEntry(side: Side, fingerprint: string): PeerUiTrustedPeer | undefined {
	return side.coordinator.read().trustedPeers?.find((peer) => peer.fingerprint === fingerprint);
}

function waitForHost(
	side: Side,
	message: string,
	predicate: (host: PeerUiHost) => boolean,
): Promise<PeerUiHost> {
	return side.log.waitFor(
		(snapshot) => routingHosts(snapshot).some((host) => predicate(host)),
		message,
	).then((snapshot) => routingHosts(snapshot).find((host) => predicate(host))!);
}

function waitForNoHost(side: Side, message: string, predicate: (host: PeerUiHost) => boolean): Promise<void> {
	return side.log.waitFor((snapshot) => !routingHosts(snapshot).some((host) => predicate(host)), message)
		.then(() => undefined);
}

/**
 * A premature projection is a disclosure even if it is later withdrawn, and
 * an identity-only row is a disclosure even before any roster arrives: scan
 * the viewer's WHOLE snapshot history and require that NO host ever named
 * the origin by identity fingerprint or by its inventory run.
 */
function assertOriginNeverProjected(viewer: Side, origin: Side, message: string): void {
	const fingerprint = identity(origin);
	assert.equal(
		viewer.log.snapshots.some((snapshot) => routingHosts(snapshot).some(
			(host) => host.fingerprint === fingerprint || host.roster.hostRunId === origin.runId,
		)), false, message,
	);
}

interface RelayFixture {
	readonly a: Side;
	readonly b: Side;
	readonly c: Side;
	/** C's saved destination handle for B (disconnect/reconnect target). */
	readonly cToBHostId: string;
}

/**
 * The real A–B–C topology: both dialers paired to hub B over real TLS with
 * both human consents each, and BOTH C–B bidirectional toggles On so C holds
 * an UNAPPROVED reverse prompt. C carries one synthetic roster row ("c1") so a
 * synced/relayed roster is positively identifiable. The reverse prompt is
 * deliberately left pending and the relay opt-ins are NOT applied — each test
 * drives the pending-state gate, the approval, and the relay toggles itself.
 */
async function relayFixture(
	t: TestContext,
	options: {
		readonly reviewProvider?: OwnerReviewSettingsHandler;
		readonly renameProvider?: OwnerRenameHandler;
		readonly ownerCreate?: Partial<PeerCoordinatorOptions>;
		/** Retry hooks for A, the viewer. */
		readonly retryHooks?: PeerCoordinatorTestHooks;
	} = {},
): Promise<RelayFixture> {
	const a = await startSide(t, {
		inventory: createFakeInventory([]),
		...(options.retryHooks === undefined ? {} : { retryHooks: options.retryHooks }),
	});
	const b = await startSide(t, { inventory: createFakeInventory([]) });
	const c = await startSide(t, {
		inventory: createFakeInventory([rowView("c1")]),
		...(options.reviewProvider === undefined ? {} : { reviewSettingsProvider: options.reviewProvider }),
		...(options.renameProvider === undefined ? {} : { renameOwnedSession: options.renameProvider }),
		...(options.ownerCreate === undefined ? {} : { ownerCreate: options.ownerCreate }),
	});
	await listen(b);
	await pair(a, b, "Hub B");
	const { hostId: cToBHostId } = await pair(c, b, "Hub B");
	await setRouting(c, "bidirectionalSyncEnabled", true);
	await setRouting(b, "bidirectionalSyncEnabled", true);
	// The prompt exists on the dialer; approval is the test's to sequence.
	await c.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").some((consent) => consent.fingerprint === identity(b)),
		"C's pending reverse incoming consent",
	);
	return { a, b, c, cToBHostId };
}

/** C approves the pending reverse prompt; B's reverse view of C becomes current. */
async function completeReverse(fixture: RelayFixture): Promise<void> {
	const { b, c } = fixture;
	await approveReverseConsent(c, identity(b));
	await waitForHost(b, "B's reverse entry for C", (host) => host.roster.hostRunId === c.runId
		&& host.state === "connected" && host.roster.state === "current" && host.relayLabel === undefined);
}

/** Relay every grant ON: C opts in, then B advertises. Returns A's relayed C. */
async function openRelay(fixture: RelayFixture): Promise<PeerUiHost> {
	const { b, c } = fixture;
	await setRouting(c, "allowHostRelay", true);
	await setRouting(b, "relayHostsEnabled", true);
	return waitForHost(fixture.a, "A's relayed entry for C", (host) => host.fingerprint === identity(c)
		&& host.roster.hostRunId === c.runId
		&& host.state === "connected" && host.roster.state === "current" && host.relayLabel === "Hub B");
}

/**
 * The bounded wait every expected-SUCCESS Review load shares before sending:
 * the current relayed entry whose Review description is actually On for the
 * exact run (the policy is published separately from the roster, and the
 * coordinator refuses a load until this is observed). Returns the handle to
 * use for the request.
 */
function waitForRelayReviewOn(a: Side, c: Side): Promise<PeerUiHost> {
	return waitForHost(a, "the relayed entry with C's Review opt-in described On", (host) => host.fingerprint === identity(c)
		&& host.roster.hostRunId === c.runId
		&& host.state === "connected" && host.roster.state === "current" && host.relayLabel === "Hub B"
		&& host.reviewSettings?.supported === true && host.reviewSettings.enabled === true);
}

/** Relay ON plus the shared Review-On wait; the handle every later request uses. */
async function openRelayReviewOn(fixture: RelayFixture): Promise<PeerUiHost> {
	await openRelay(fixture);
	return waitForRelayReviewOn(fixture.a, fixture.c);
}

// ---------------------------------------------------------------------------
// Toggles: defaults, commands, persistence
// ---------------------------------------------------------------------------

test("the three #788 routing toggles default Off, round-trip through their commands, and persist across a reopen", async (t) => {
	useNativePeerProtection(t);
	const side = await startSide(t, {});

	const initial = side.log.latest().settings;
	assert.ok(initial);
	// Default Off preserves today's one-way, non-relaying behavior.
	assert.equal(initial.bidirectionalSyncEnabled, false);
	assert.equal(initial.relayHostsEnabled, false);
	assert.equal(initial.allowHostRelay, false);

	await setRouting(side, "bidirectionalSyncEnabled", true);
	await setRouting(side, "relayHostsEnabled", true);
	await setRouting(side, "allowHostRelay", true);
	const on = side.log.latest().settings;
	assert.ok(on?.bidirectionalSyncEnabled && on.relayHostsEnabled && on.allowHostRelay);

	// Reopen FIRST with all three On: every saved true value must persist —
	// including allowHostRelay, whose Off transition is only tested after.
	await side.coordinator.close();
	const reopened = await startSide(t, { reuse: side.storage });
	const persisted = reopened.log.latest().settings;
	assert.equal(persisted?.bidirectionalSyncEnabled, true);
	assert.equal(persisted?.relayHostsEnabled, true);
	assert.equal(persisted?.allowHostRelay, true);

	// Independent toggles: turning one Off leaves the other two untouched,
	// and the mixed state persists too.
	await setRouting(reopened, "allowHostRelay", false);
	const mixed = reopened.log.latest().settings;
	assert.equal(mixed?.bidirectionalSyncEnabled, true);
	assert.equal(mixed?.relayHostsEnabled, true);
	assert.equal(mixed?.allowHostRelay, false);
	await reopened.coordinator.close();
	const reopenedAgain = await startSide(t, { reuse: side.storage });
	const persistedMixed = reopenedAgain.log.latest().settings;
	assert.equal(persistedMixed?.bidirectionalSyncEnabled, true);
	assert.equal(persistedMixed?.relayHostsEnabled, true);
	assert.equal(persistedMixed?.allowHostRelay, false);
});

// ---------------------------------------------------------------------------
// Bidirectional synchronization: consent gate, grant, reverse projection
// ---------------------------------------------------------------------------

test("bidirectional sync asks the dialer for an explicit incoming consent only when BOTH sides enable it, exposes nothing while it is pending, and approval opens the reverse direction over the one connection", async (t) => {
	const a = await startSide(t, { inventory: createFakeInventory([rowView("a1")]) });
	const b = await startSide(t, {});
	await listen(b);
	await pair(a, b, "Hub B");

	// The established directions are unchanged by mere connection: A holds no
	// inbound grant for B, and B sees no logical origin beyond its saved one.
	assert.equal(trustedEntry(a, identity(b)), undefined, "connecting alone grants nothing inbound");
	assert.equal(trustedEntry(b, identity(a))?.hasInboundGrant, true, "the pairing grant is the viewer direction");
	assert.equal(hostByRun(b.log.latest(), a.runId), undefined, "no reverse origin before approval");
	assert.equal(a.coordinator.read().consents.length, 0);

	// Either side ALONE never produces a reverse consent: the listener On…
	await setRouting(b, "bidirectionalSyncEnabled", true);
	await delay(400);
	assert.equal(consentsOf(a.log.latest(), "incoming").length, 0, "the listener's own toggle is not a request");
	assert.equal(consentsOf(b.log.latest(), "incoming").length, 0, "the listener is asked nothing");
	await setRouting(b, "bidirectionalSyncEnabled", false);

	// …and the dialer On…
	await setRouting(a, "bidirectionalSyncEnabled", true);
	await delay(400);
	assert.equal(consentsOf(a.log.latest(), "incoming").length, 0, "the dialer's own toggle is not a request");

	// …both On: exactly one existing-kind `incoming` consent appears on the DIALER.
	await setRouting(b, "bidirectionalSyncEnabled", true);
	const withConsent = await a.log.waitFor(
		(snapshot) => consentsOf(snapshot, "incoming").some((consent) => consent.fingerprint === identity(b)),
		"the reverse incoming consent on the dialer",
	);
	assert.equal(consentsOf(withConsent, "incoming").length, 1, "exactly one reverse consent");
	assert.equal(consentsOf(withConsent, "incoming")[0]?.fingerprint, identity(b));

	// While the prompt is unresolved, nothing is exposed in either direction.
	await delay(400);
	assert.equal(trustedEntry(a, identity(b)), undefined, "a pending prompt is not a grant");
	assertOriginNeverProjected(b, a, "a pending prompt exposes no reverse origin");

	await approveReverseConsent(a, identity(b));
	assert.equal(trustedEntry(a, identity(b))?.hasInboundGrant, true, "the approval is the inbound grant");

	// B now holds A as a reverse logical origin on the SAME single connection:
	// connected, current roster, no relay label, and no second saved destination.
	const reverse = await waitForHost(b, "B's reverse entry for A", (host) => host.roster.hostRunId === a.runId
		&& host.state === "connected" && host.roster.state === "current");
	assert.equal(reverse.relayLabel, undefined, "a reverse origin is not a relayed one");
	assert.ok(reverse.roster.rows?.some((row) => row.id === "a1"), "A's sessions synced in the reverse direction");
	assert.equal(routingHosts(b.log.latest()).length, 1, "B opened no second outbound destination");
	// A's own view of B stays a single direct entry with no relay label.
	const directB = hostByRun(a.log.latest(), b.runId);
	assert.ok(directB);
	assert.equal(directB.state, "connected");
	assert.equal(directB.relayLabel, undefined, "a direct origin never gains a relay label");
	assert.equal(hostsForOrigin(a.log.latest(), identity(b)).length, 1, "no duplicate entry for B");
});

// ---------------------------------------------------------------------------
// Relay: grant matrix and projection
// ---------------------------------------------------------------------------

test("A discovers C through hub B only with every relay grant AND the resolved reverse approval, projected once under C's own identity with B's relay label", async (t) => {
	const fixture = await relayFixture(t);
	const { a, b, c } = fixture;

	// Before any relay toggle: A sees exactly its one direct entry for B.
	assert.equal(routingHosts(a.log.latest()).length, 1);
	assert.equal(hostByRun(a.log.latest(), c.runId), undefined);

	// Both relay opt-ins On while C's reverse prompt is still PENDING expose
	// nothing: no reverse grant, no reverse roster on B, no projection on A.
	await setRouting(b, "relayHostsEnabled", true);
	await setRouting(c, "allowHostRelay", true);
	await delay(400);
	assert.equal(trustedEntry(c, identity(b)), undefined, "a pending reverse prompt is not a grant");
	assertOriginNeverProjected(b, c, "the relay opt-ins alone expose no reverse origin on B");
	assertOriginNeverProjected(a, c, "the relay opt-ins alone project nothing to A");

	// Resolving the approval with both opt-ins On is what exposes C.
	await completeReverse(fixture);
	const relayed = await waitForHost(a, "A's relayed entry for C", (host) => host.fingerprint === identity(c)
		&& host.roster.hostRunId === c.runId
		&& host.state === "connected" && host.roster.state === "current" && host.relayLabel === "Hub B");
	assert.notEqual(relayed.label, "Hub B", "the relayed host is presented under its own name, not the relay's");
	assert.ok(relayed.roster.rows?.some((row) => row.id === "c1"), "C's sessions are visible through the relay");
	assert.equal(hostsForOrigin(a.log.latest(), identity(c)).length, 1, "deduplicated by origin identity");

	// The viewer never pairs with the origin: A's trust list holds no C entry.
	assert.equal(trustedEntry(a, identity(c)), undefined, "A granted nothing directly to C");

	// Direct and reverse origins carry no relay label anywhere.
	const directB = hostByRun(a.log.latest(), b.runId);
	assert.ok(directB);
	assert.equal(directB.relayLabel, undefined);
	const reverseC = hostByRun(b.log.latest(), c.runId);
	assert.ok(reverseC);
	assert.equal(reverseC.relayLabel, undefined, "B's own reverse view of C is not relayed");
});

// ---------------------------------------------------------------------------
// Relayed owner operations: rename plus the real Review-settings exchange
// ---------------------------------------------------------------------------

test("A renames and reads/saves C's Review settings through B, and C's providers see B's authorized identity, not A", async (t) => {
	const provider = reviewProvider();
	const rename = renameProvider();
	const fixture = await relayFixture(t, { reviewProvider: provider.handler, renameProvider: rename.handler });
	const { a, b, c } = fixture;
	await c.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	await completeReverse(fixture);
	await openRelay(fixture);

	// The relayed entry projects the origin's rename capability, and the
	// Review-On description is observed before any expected-success load.
	const ready = await waitForHost(a, "the relayed entry with rename support and Review On", (host) => host.fingerprint === identity(c)
		&& host.roster.hostRunId === c.runId
		&& host.state === "connected" && host.roster.state === "current" && host.relayLabel === "Hub B"
		&& host.renameSupported === true
		&& host.reviewSettings?.supported === true && host.reviewSettings.enabled === true);

	// A real non-Review owner operation: rename C's row through the relay.
	const row = ready.roster.rows?.find((candidate) => candidate.id === "c1");
	assert.ok(row?.nativeSession, "the relayed roster carries C's native tuple");
	const renamed = await a.coordinator.ownerRename.renameSession({
		hostId: ready.id,
		hostRunId: c.runId,
		rowId: "c1",
		expectedSessionId: row.nativeSession.sessionId,
		expectedSessionEpoch: row.nativeSession.epoch,
		name: "Relayed rename",
	}, PROVEN);
	assert.deepEqual(renamed, { kind: "owner-result", facts: { kind: "renamed" } },
		"the rename reached C through B");
	assert.equal(rename.calls.length, 1);
	assert.equal(rename.calls[0]?.rowId, "c1");
	assert.equal(rename.calls[0]?.hostRunId, c.runId, "the exact origin run");

	const loaded = await a.coordinator.loadRemoteReviewSettings(
		{ hostId: ready.id, hostRunId: c.runId }, PROVEN,
	);
	assert.deepEqual(loaded, { kind: "owner-result", outcome: { kind: "loaded", payload: OWNER_ENVELOPE } },
		"the owner's exact bytes arrive over the relayed route");
	const saved = await a.coordinator.saveRemoteReviewSettings(
		{ hostId: ready.id, hostRunId: c.runId, payload: VIEWER_ENVELOPE }, PROVEN,
	);
	assert.deepEqual(saved, { kind: "owner-result", outcome: { kind: "accepted" } });

	assert.equal(provider.calls.length, 2, "one load and one save reached C's real provider");
	for (const call of provider.calls) {
		assert.equal(call.hostRunId, c.runId, "the exact origin run");
		assert.equal(call.peerKeyFingerprint, identity(b),
			"B forwarded with its own authorized access; C never learns A as a peer key");
	}
	assert.equal(provider.calls[0]?.kind, "load");
	assert.equal(provider.calls[0]?.payload, undefined, "a load carries no payload");
	assert.deepEqual(provider.calls[1]?.payload, VIEWER_ENVELOPE, "exactly A's bytes, unduplicated");
});

test("disabling only C's remote Review settings refuses the relayed reads and saves while rename and every other relay access stay", async (t) => {
	const provider = reviewProvider();
	const rename = renameProvider();
	const fixture = await relayFixture(t, { reviewProvider: provider.handler, renameProvider: rename.handler });
	const { a, c } = fixture;
	await c.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	await completeReverse(fixture);
	const ready = await openRelayReviewOn(fixture);

	const renameVia = async (name: string): Promise<void> => {
		const current = await waitForHost(a, "the current relayed entry for C", (host) => host.fingerprint === identity(c)
			&& host.roster.hostRunId === c.runId && host.state === "connected" && host.roster.state === "current");
		const row = current.roster.rows?.find((candidate) => candidate.id === "c1");
		assert.ok(row?.nativeSession);
		assert.deepEqual(await a.coordinator.ownerRename.renameSession({
			hostId: current.id,
			hostRunId: c.runId,
			rowId: "c1",
			expectedSessionId: row.nativeSession.sessionId,
			expectedSessionEpoch: row.nativeSession.epoch,
			name,
		}, PROVEN), { kind: "owner-result", facts: { kind: "renamed" } });
	};

	// Baseline: both lanes work through the relay.
	assert.deepEqual(await a.coordinator.loadRemoteReviewSettings(
		{ hostId: ready.id, hostRunId: c.runId }, PROVEN,
	), { kind: "owner-result", outcome: { kind: "loaded", payload: OWNER_ENVELOPE } });
	await renameVia("Before opt-out");
	const reviewCalls = provider.calls.length;
	const renameCalls = rename.calls.length;

	await c.coordinator.perform({ type: "peer-remote-review-settings", enabled: false });
	// The relayed entry STAYS — connected, current, relayed, rename-capable — only Review is Off.
	const off = await waitForHost(a, "the relayed Off Review-settings description", (host) => host.fingerprint === identity(c)
		&& host.roster.hostRunId === c.runId
		&& host.reviewSettings?.supported === true && host.reviewSettings.enabled === false
		&& host.state === "connected" && host.roster.state === "current" && host.relayLabel === "Hub B");
	assert.ok(off.roster.rows?.some((row) => row.id === "c1"), "the relayed roster remains available");

	// A real non-Review owner operation still succeeds after the Review opt-out.
	await renameVia("After opt-out");
	assert.equal(rename.calls.length, renameCalls + 1, "the relayed rename reached C after the Review opt-out");

	assert.deepEqual(await a.coordinator.loadRemoteReviewSettings(
		{ hostId: off.id, hostRunId: c.runId }, PROVEN,
	), { kind: "not-sent", reason: "target-unavailable" }, "the relay does not restore the origin's opt-out");
	assert.deepEqual(await a.coordinator.saveRemoteReviewSettings(
		{ hostId: off.id, hostRunId: c.runId, payload: VIEWER_ENVELOPE }, PROVEN,
	), { kind: "not-sent", reason: "target-unavailable" });
	assert.equal(provider.calls.length, reviewCalls, "the opted-out owner is asked nothing more");
});

// ---------------------------------------------------------------------------
// Direct preference and fallback
// ---------------------------------------------------------------------------

test("a new saved destination at capacity displaces a relay until a slot reopens", async (t) => {
	const fixture = await relayFixture(t);
	const { a, c } = fixture;
	await completeReverse(fixture);
	await openRelay(fixture);
	for (let i = 1; i <= 63; i++) {
		await a.coordinator.perform({ type: "peer-add", label: `Saved ${i}`, host: "127.0.0.1", port: String(10000 + i) });
		assert.equal(routingHosts(a.coordinator.read()).length, Math.min(64, 2 + i));
	}
	const full = routingHosts(a.coordinator.read());
	assert.ok(!full.some((host) => host.roster.hostRunId === c.runId));
	const last = full.find((host) => host.label === "Saved 63");
	assert.ok(last);
	await a.coordinator.perform({ type: "peer-remove", hostId: last.id });
	await waitForHost(a, "the still-advertised roster returns", (host) => host.roster.hostRunId === c.runId
		&& host.relayLabel === "Hub B" && host.roster.state === "current");
	assert.equal(routingHosts(a.coordinator.read()).length, 64);
});

test("pruning the serving C-to-B link refreshes A's relayed roster over the surviving B-to-C link", async (t) => {
	const fixture = await relayFixture(t);
	const { a, b, c, cToBHostId } = fixture;
	await completeReverse(fixture);
	const first = await openRelay(fixture);
	const hub = hostByRun(a.log.latest(), b.runId);
	assert.ok(hub);

	// B already has C's grant via reverse approval. Pin C on a second link.
	await listen(c);
	await b.coordinator.perform({
		type: "peer-add", label: "Direct C", host: "127.0.0.1", port: String(c.coordinator.read().listener.port),
	});
	const before = b.coordinator.read();
	const direct = (before.savedHosts ?? before.hosts)?.find((host) => host.label === "Direct C");
	assert.ok(direct);
	const connecting = b.coordinator.perform({ type: "peer-connect", hostId: direct.id });
	const prompt = await b.log.waitFor((s) => consentsOf(s, "server-key").length > 0, "B verifies C");
	const consent = consentsOf(prompt, "server-key")[0];
	assert.equal(consent.fingerprint, identity(c));
	assert.ok(b.coordinator.decideConsent(consent.id, "approve"));
	await connecting;
	await b.log.waitFor((s) => (s.savedHosts ?? s.hosts)?.some((host) => host.id === direct.id && host.roster.state === "current") === true,
		"B also has a direct connection to C");
	assert.equal(hostByRun(a.log.latest(), c.runId)?.id, first.id, "adding a standby leaves the route alone");

	await c.coordinator.perform({ type: "peer-disconnect", hostId: cToBHostId });
	c.inventory.setRows([rowView("after-switch")]);
	await waitForHost(a, "C is current on the surviving link", (host) => host.fingerprint === identity(c)
		&& host.relayLabel === "Hub B" && host.roster.state === "current"
		&& host.roster.rows?.some((row) => row.id === "after-switch") === true);
	assert.equal(hostsForOrigin(a.log.latest(), identity(c)).length, 1);
	assert.equal(hostByRun(a.log.latest(), b.runId)?.id, hub.id);
});

test("a direct A–C connection deduplicates to one origin entry preferred over the relay, and losing it falls back to the relay without duplication", async (t) => {
	const fixture = await relayFixture(t);
	const { a, c } = fixture;
	await completeReverse(fixture);
	await openRelay(fixture);

	// A now dials C directly: a second real authenticated pair.
	await listen(c);
	const direct = await pair(a, c, "C direct");
	const deduped = await a.log.waitFor(
		(snapshot) => hostsForOrigin(snapshot, identity(c)).length === 1
			&& hostsForOrigin(snapshot, identity(c))[0]?.relayLabel === undefined
			&& hostsForOrigin(snapshot, identity(c))[0]?.state === "connected",
		"one direct-preferred entry for C",
	);
	assert.equal(routingHosts(deduped).length, 2, "exactly B and C");
	assert.equal(hostsForOrigin(deduped, identity(c))[0]?.id, direct.hostId, "the surviving entry is the direct route");

	// Losing the direct route restores relay service for the SAME single entry.
	await a.coordinator.perform({ type: "peer-disconnect", hostId: direct.hostId });
	const fell = await waitForHost(a, "the relay route carries C after the direct loss", (host) => host.fingerprint === identity(c)
		&& host.relayLabel === "Hub B" && host.state === "connected" && host.roster.state === "current");
	assert.equal(hostsForOrigin(a.log.latest(), identity(c)).length, 1, "never duplicated across the switch");
	assert.ok(fell.roster.rows?.some((row) => row.id === "c1"), "C's roster stayed available through the relay");

	// Reconnecting the direct route deduplicates back to the direct entry.
	await a.coordinator.perform({ type: "peer-connect", hostId: direct.hostId });
	await a.log.waitFor(
		(snapshot) => hostsForOrigin(snapshot, identity(c)).length === 1
			&& hostsForOrigin(snapshot, identity(c))[0]?.relayLabel === undefined
			&& hostsForOrigin(snapshot, identity(c))[0]?.state === "connected",
		"the direct entry preferred again",
	);
});

// ---------------------------------------------------------------------------

// Real paired TLS links and directories. Only the final harness adapters are synthetic.
test("SessionSend reaches every harness pair through an opted-out hub and preserves reply addresses across route changes", async t => {
	const { a, b, c, cToBHostId } = await relayFixture(t);
	const toggle = (side: Side, enabled: boolean) =>
		side.coordinator.perform({ type: "peer-inter-session-communication", enabled });
	assert.equal(a.coordinator.readSessionMessaging(), undefined);
	await toggle(a, true);
	await toggle(c, true);
	assert.equal(b.coordinator.readSessionMessaging(), undefined);
	await completeReverse({ a, b, c, cToBHostId });
	const relay = await openRelay({ a, b, c, cToBHostId });
	const local = a.directory.client("pi", () => true);
	const remote = c.directory.client("claude", () => true);
	const localId = a.coordinator.readSessionMessaging()!.hostId;
	const remoteId = c.coordinator.readSessionMessaging()!.hostId;
	const visible = async () => (await local.peers()).peers.filter(peer => peer.hostId === remoteId);
	assert.deepEqual(await visible(), [], "roster visibility alone cannot authorize messaging");
	await setRouting(a, "bidirectionalSyncEnabled", true);
	assert.deepEqual(await visible(), [], "missing reverse grant");
	await approveReverseConsent(a, identity(b));
	await waitForHost(b, "B sees A", host => host.roster.hostRunId === a.runId);
	assert.deepEqual(await visible(), [], "sender is not yet shared for replies");
	await setRouting(a, "allowHostRelay", true);
	await waitForHost(c, "C sees A through B", host => host.roster.hostRunId === a.runId && !!host.relayLabel);
	const peers = await visible();
	assert.equal(peers.length, 3);
	assert.equal(a.coordinator.readSessionMessaging()?.destination(relay.id), remoteId);
	const started = await c.directory.launch("claude");
	assert.deepEqual(await a.directory.remoteLaunch(a.coordinator.readSessionMessaging()!, remoteId, c.runId, "claude"), started);
	for (const sender of ["pi", "claude", "codex"]) {
		for (const peer of peers) {
			const result = await a.directory.client(sender, () => true).send({
				hostId: remoteId, sessionId: peer.sessionId, message: "hello",
			});
			assert.equal(result, "accepted", sender + " to " + peer.harness);
			const received = c.deliveries.at(-1)!;
			assert.equal(received.target, peer.harness);
			assert.equal(received.envelope.from.hostId, localId);
			assert.equal(received.envelope.from.harness, sender);
			assert.equal(received.envelope.message, "hello");
		}
	}
	assert.equal(c.deliveries.length, 9);
	assert.equal(b.deliveries.length, 0);
	const reply = { hostId: localId, sessionId: c.deliveries[0].envelope.from.sessionId, message: "review" };
	await listen(c);
	const direct = await pair(a, c, "C direct");
	await approveReverseConsent(a, identity(c));
	await waitForHost(c, "direct A", host => host.roster.hostRunId === a.runId && !host.relayLabel);
	await setRouting(c, "allowHostRelay", false);
	assert.deepEqual(await visible(), peers, "direct messaging needs no relay opt-in");
	assert.equal(await remote.send(reply), "accepted");
	await setRouting(c, "allowHostRelay", true);
	await a.coordinator.perform({ type: "peer-disconnect", hostId: direct.hostId });
	await waitForHost(a, "relayed C after losing direct link", host => host.roster.hostRunId === c.runId && !!host.relayLabel);
	assert.deepEqual(await visible(), peers);
	await toggle(a, false);
	assert.notEqual(await remote.send(reply), "accepted");
	await toggle(a, true);
	await c.coordinator.perform({ type: "peer-disconnect", hostId: cToBHostId });
	await waitForNoHost(a, "withdrawn C", host => host.fingerprint === identity(c) && host.state === "connected");
	assert.equal(await remote.send(reply), "unavailable");
	await c.coordinator.perform({ type: "peer-connect", hostId: cToBHostId });
	await waitForHost(a, "C reappears", host => host.roster.hostRunId === c.runId && !!host.relayLabel);
	await waitForHost(c, "A reappears", host => host.roster.hostRunId === a.runId && !!host.relayLabel);
	assert.equal(await remote.send(reply), "accepted");
	assert.equal(a.deliveries.length, 2, "neither failed attempt was replayed");
	assert.equal(a.deliveries[1].target, "pi");
	assert.equal(a.deliveries[1].envelope.from.hostId, remoteId);
	const grant = trustedEntry(c, identity(b));
	assert.ok(grant?.hasInboundGrant);
	await c.coordinator.perform({ type: "peer-revoke", peerId: grant.id });
	await waitForNoHost(a, "grant revoked", host => host.fingerprint === identity(c) && host.state === "connected");
	assert.notEqual(await remote.send(reply), "accepted");
	assert.equal(a.deliveries.length, 2);
});

test("local messaging needs no listener and retains identity across a preference reload", async t => {
	const side = await startSide(t, {});
	await side.coordinator.perform({ type: "peer-inter-session-communication", enabled: true });
	const first = side.coordinator.readSessionMessaging();
	assert.ok(first);
	const client = side.directory.client("pi", () => true);
	assert.equal((await client.peers()).peers.length, 2);
	await side.coordinator.close();
	assert.ok(first.signal.aborted);
	const next = await startSide(t, { reuse: side.storage });
	assert.equal(next.coordinator.readSessionMessaging()?.hostId, first.hostId);
	await next.coordinator.perform({ type: "peer-inter-session-communication", enabled: false });
	assert.equal((await next.directory.client("pi", () => true).peers()).outcome, "refused");
});

// Single hop: never re-advertise a relayed origin
// ---------------------------------------------------------------------------

test("a host learned through a relay is never re-advertised: D behind C stays unreachable from A", async (t) => {
	const fixture = await relayFixture(t);
	const { a, b, c } = fixture;
	await completeReverse(fixture);
	await openRelay(fixture);

	// D dials C; C reverse-approves so C holds its own authorized access to D.
	const d = await startSide(t, { inventory: createFakeInventory([rowView("d1")]) });
	await listen(c);
	await pair(d, c, "Leaf C");
	await setRouting(d, "bidirectionalSyncEnabled", true);
	await approveReverseConsent(d, identity(c));

	// The second relay hop: D opts into relay, and C is willing to advertise
	// its directly connected hosts.
	await setRouting(d, "allowHostRelay", true);
	await setRouting(c, "relayHostsEnabled", true);

	// B may learn D through C: one hop from B, relayed under C's label.
	const viaC = await waitForHost(b, "B's relayed entry for D through C", (host) => host.fingerprint === identity(d)
		&& host.roster.hostRunId === d.runId
		&& host.relayLabel !== undefined);
	assert.equal(viaC.fingerprint, identity(d), "B's D entry carries D's own origin identity");

	// But B never re-advertises a host it learned through a relay: on a
	// bounded witness window A stays entirely ignorant of D.
	await delay(600);
	assertOriginNeverProjected(a, d, "single hop: no D projection reaches A");
	assert.equal(routingHosts(a.log.latest()).length, 2, "A still sees exactly B and C");
	assert.equal(trustedEntry(a, identity(d)), undefined, "A never paired with D");
});

// ---------------------------------------------------------------------------
// Revocation and loss
// ---------------------------------------------------------------------------

test("revocation, relay opt-out, and connection loss each remove the relayed origin from A, and a remembered-grant reconnect restores it", async (t) => {
	const provider = reviewProvider();
	const fixture = await relayFixture(t, { reviewProvider: provider.handler });
	const { a, b, c, cToBHostId } = fixture;
	await c.coordinator.perform({ type: "peer-remote-review-settings", enabled: true });
	await completeReverse(fixture);
	const relayed = await openRelayReviewOn(fixture);
	assert.deepEqual(await a.coordinator.loadRemoteReviewSettings(
		{ hostId: relayed.id, hostRunId: c.runId }, PROVEN,
	), { kind: "owner-result", outcome: { kind: "loaded", payload: OWNER_ENVELOPE } });

	// Every removal is proven by identity: NO entry carrying C's fingerprint
	// survives, so a lingering entry with a cleared run can never satisfy it.
	const cGone = (message: string): Promise<void> =>
		waitForNoHost(a, message, (host) => host.fingerprint === identity(c));

	// C opts out of relay: C disappears from A and its operations stop.
	await setRouting(c, "allowHostRelay", false);
	await cGone("C removed from A when C opts out of relay");
	assert.deepEqual(await a.coordinator.loadRemoteReviewSettings(
		{ hostId: relayed.id, hostRunId: c.runId }, PROVEN,
	), { kind: "not-sent", reason: "target-unavailable" });
	await setRouting(c, "allowHostRelay", true);
	await waitForRelayReviewOn(a, c);

	// The relay opts out: the same removal, from the other side.
	await setRouting(b, "relayHostsEnabled", false);
	await cGone("C removed from A when B stops relaying");
	await setRouting(b, "relayHostsEnabled", true);
	await waitForRelayReviewOn(a, c);

	// Losing the C–B connection removes the affected availability.
	await c.coordinator.perform({ type: "peer-disconnect", hostId: cToBHostId });
	await cGone("C removed when the C–B connection is lost");

	// A reconnect on remembered grants restores it with no new consent, and
	// a fresh load on the RESTORED handle succeeds before the revocation.
	await c.coordinator.perform({ type: "peer-connect", hostId: cToBHostId });
	const restored = await waitForRelayReviewOn(a, c);
	assert.equal(restored.id, relayed.id, "a returning relayed host keeps its id, so its cards keep their places (#1292)");
	assert.equal(c.coordinator.read().consents.length, 0, "the reconnect asked for no new consent");
	const loadsBeforeRevoke = provider.calls.length;
	assert.deepEqual(await a.coordinator.loadRemoteReviewSettings(
		{ hostId: restored.id, hostRunId: c.runId }, PROVEN,
	), { kind: "owner-result", outcome: { kind: "loaded", payload: OWNER_ENVELOPE } },
	"the restored relayed handle serves a load");
	assert.equal(provider.calls.length, loadsBeforeRevoke + 1);

	// C revokes B entirely: the projection and every relayed operation end.
	const trustedB = trustedEntry(c, identity(b));
	assert.ok(trustedB?.hasInboundGrant, "C's reverse approval is a revocable grant");
	await c.coordinator.perform({ type: "peer-revoke", peerId: trustedB.id });
	await cGone("C removed when C revokes B");
	assert.deepEqual(await a.coordinator.loadRemoteReviewSettings(
		{ hostId: restored.id, hostRunId: c.runId }, PROVEN,
	), { kind: "not-sent", reason: "target-unavailable" },
	"the very handle that just succeeded is refused after the revocation");
	assert.equal(provider.calls.length, loadsBeforeRevoke + 1, "the refused load reached C's provider not at all");
});

// ---------------------------------------------------------------------------
// Relayed Git clone destinations (#857)
// ---------------------------------------------------------------------------

test("A asks C through hub B to clone on every creation lane, and C receives the exact clone and answers its fixed failure", async (t) => {
	const clone = Object.freeze({ clone: Object.freeze({ url: "ssh://git@example.test:2222/org/repo.git", branch: "main" }) });
	const calls: Array<{ lane: string; request: unknown }> = [];
	let failure: "git" | null = null;
	const answer = (lane: string) => async (request: { readonly hostRunId: string }) => {
		calls.push({ lane, request });
		return failure === null
			? { kind: "started" as const, hostRunId: request.hostRunId, rowId: `${lane}-row` }
			: { kind: "clone-failed" as const, reason: failure };
	};
	const fixture = await relayFixture(t, {
		ownerCreate: {
			createOwnedSession: answer("create"),
			spawnOwnedSession: answer("spawn"),
			nativeCreateOwnedSession: answer("native"),
			nativeCliTargets: () => [{ id: "codex", backend: "codex", label: "Codex" }],
			createWorkspaceSupported: true,
			cloneWorkspaceSupported: true,
		},
	});
	const { a, c } = fixture;
	await completeReverse(fixture);
	await openRelay(fixture);
	const relayed = await waitForHost(a, "the relayed entry for C with clone support", (host) => host.fingerprint === identity(c)
		&& host.roster.hostRunId === c.runId && host.relayLabel === "Hub B"
		&& host.state === "connected" && host.roster.state === "current"
		&& host.cloneWorkspaceSupported === true && host.nativeCli?.targets.some((target) => target.id === "codex") === true);
	const controller = a.coordinator.ownerCreate;
	assert.equal(controller.supportsCloneWorkspace?.(relayed.id), true);
	const base = { hostId: relayed.id, hostRunId: c.runId, workspace: "/c/new/clone" };
	const started = (lane: string) => ({ kind: "owner-result", facts: { kind: "started", hostRunId: c.runId, rowId: `${lane}-row` } });
	assert.deepEqual(await controller.createSession({ ...base, createWorkspace: clone }, PROVEN), started("create"));
	assert.deepEqual(await controller.createNativeSession?.({ ...base, backend: "codex", targetId: "codex", createWorkspace: clone }, PROVEN),
		started("native"));
	assert.deepEqual(await controller.spawnSession?.({ ...base, kind: "claude", title: "T", prompt: "P", createWorkspace: clone }, PROVEN),
		started("spawn"));
	assert.deepEqual(calls.map((call) => [call.lane, (call.request as { createWorkspace?: unknown }).createWorkspace]),
		[["create", clone], ["native", clone], ["spawn", clone]]);
	failure = "git";
	const failed = { kind: "owner-result", facts: { kind: "clone-failed", reason: "git" } };
	assert.deepEqual(await controller.createSession({ ...base, createWorkspace: clone }, PROVEN), failed);
	assert.deepEqual(await controller.spawnSession?.({ ...base, kind: "pi", title: "T", prompt: "P", createWorkspace: clone }, PROVEN), failed);
	assert.deepEqual(await controller.createSession({ ...base, createWorkspace: true }, PROVEN),
		{ kind: "owner-result", facts: { kind: "unknown" } }, "never forwarded for a noncloning request");
});

test("a lost relayed roster during SessionSpawn recovers on the same offer without replaying the launch", async t => {
	type Channel = rosterBridge.RosterBridgeViewerOptions["channel"];
	const viewsOfA: Channel[] = [];
	const viewsOfC: Channel[] = [];
	let calls = 0;
	const fixture = await relayFixture(t, { ownerCreate: {
		createWorkspaceSupported: true,
		cloneWorkspaceSupported: true,
		spawnOwnedSession: async request => {
			calls++;
			if (calls === 1) {
				a.inventory.setRows([rowView("after")]);
				await waitForHost(c, "A goes stale before the stream closes", host =>
					host.roster.hostRunId === a.runId && host.roster.state === "stale");
				assert.equal(viewsOfA.length, 1);
			} else if (calls === 2) {
				await viewsOfC[0].close();
			}
			return { kind: "started", hostRunId: request.hostRunId, rowId: "started" };
		},
	} });
	const { a, b, c } = fixture;
	await completeReverse(fixture);
	await setRouting(a, "bidirectionalSyncEnabled", true);
	await approveReverseConsent(a, identity(b));
	await waitForHost(b, "B sees A", host => host.roster.hostRunId === a.runId);
	a.inventory.setRows([rowView("before")]);

	// Both of B's subscriptions are established. Capture only the two relayed views.
	const attach = rosterBridge.attachRosterBridgeViewer;
	t.mock.method(rosterBridge, "attachRosterBridgeViewer", (options: rosterBridge.RosterBridgeViewerOptions) => {
		const { channel } = options;
		if (channel.peerKey.fingerprint === identity(c)) viewsOfC.push(channel);
		if (channel.peerKey.fingerprint !== identity(a)) return attach(options);
		viewsOfA.push(channel);
		if (viewsOfA.length !== 1) return attach(options);

		// Let the first snapshot through. Stall the refresh during spawn, then
		// withhold the unsubscribe acknowledgement so the viewer closes itself.
		return attach({
			...options,
			bounds: { ...options.bounds, transferIdleTimeoutMs: 1000, stopAckTimeoutMs: 500 },
			channel: {
				...channel,
				onMessage: handler => channel.onMessage(bytes => {
					if (calls > 0) {
						const { type } = decodeRosterBridgeFrame(bytes);
						if (type === "snapshot_end" || type === "unsubscribed") return;
					}
					handler(bytes);
				}),
			},
		});
	});
	const target = await openRelay(fixture);
	await setRouting(a, "allowHostRelay", true);
	const origin = await waitForHost(c, "C sees A via B", host => host.roster.hostRunId === a.runId
		&& host.roster.rows?.[0]?.id === "before");
	const start = c.log.snapshots.length;
	const spawn = () => a.coordinator.ownerCreate.spawnSession!({
		hostId: target.id, hostRunId: c.runId, workspace: "/c/clone", kind: "claude", title: "T", prompt: "P",
		createWorkspace: { clone: { url: "https://example.test/org/repo.git" } },
	}, PROVEN);
	// Losing C's view of A leaves the independent launch reply intact.
	assert.deepEqual(await spawn(), { kind: "owner-result", facts: { kind: "started", hostRunId: c.runId, rowId: "started" } });
	await waitForHost(c, "fresh A on the original route", host => host.id === origin.id
		&& host.roster.state === "current" && host.roster.rows?.[0]?.id === "after");
	const observations = c.log.snapshots.slice(start).map(snapshot => hostByRun(snapshot, a.runId));
	assert.ok(observations.every(host => host?.id === origin.id));
	assert.ok(observations.some(host => host?.roster.state === "stale" && host.roster.rows?.[0]?.id === "before"));
	assert.equal(calls, 1);
	assert.equal(viewsOfA.length, 2);

	// Losing A's view of C interrupts the request itself. A fresh roster
	// cannot establish its outcome and must not submit the launch again.
	assert.deepEqual(await spawn(), { kind: "unknown" });
	await waitForHost(a, "C restored", host => host.id === target.id && host.roster.state === "current");
	assert.equal(viewsOfC.length, 2);
	assert.equal(calls, 2);

	// Lose the replacement before it receives any snapshot. No open/refuse loop:
	// the last rows stay stale and only the backoff opens the next stream.
	await viewsOfA[1].close();
	assert.equal(viewsOfA.length, 3);
	await viewsOfA[2].close();
	await waitForHost(c, "last rows kept as stale", host => host.id === origin.id && host.roster.state === "stale");
	b.inventory.setRows([rowView("unrelated")]);
	await waitForHost(c, "unrelated update", host => host.roster.rows?.[0]?.id === "unrelated");
	assert.equal(viewsOfA.length, 3);
	await waitForHost(c, "A recovers after the backoff", host => host.id === origin.id
		&& host.roster.state === "current" && host.roster.rows?.[0]?.id === "after");
	assert.equal(viewsOfA.length, 4);
	assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// #1284: a roster that stops being current while its channel stays open
// ---------------------------------------------------------------------------

interface CatalogProbe {
	readonly ownerCreate: Partial<PeerCoordinatorOptions>;
	/** Reads so far: the owner makes exactly one for each viewer and snapshot. */
	reads: number;
	/** Fail each read, by its number, for which this answers true. */
	fails: (read: number) => boolean;
}

/** A failed catalog read ends that one subscription and leaves its channel open. */
function catalogProbe(): CatalogProbe {
	const probe: CatalogProbe = {
		reads: 0,
		fails: () => false,
		ownerCreate: {
			nativeCreateOwnedSession: async () => ({ kind: "unknown" }),
			nativeCliAvailability: true,
			nativeCliTargets: async () => {
				probe.reads++;
				if (probe.fails(probe.reads)) throw new Error("synthetic catalog failure");
				return [];
			},
		},
	};
	return probe;
}

/** The A–B–C relay with C's catalog under test control and a second viewer D. */
async function twoSpokes(t: TestContext, probe: CatalogProbe, retryHooks: PeerCoordinatorTestHooks = {}) {
	const fixture = await relayFixture(t, { ownerCreate: probe.ownerCreate, retryHooks });
	const d = await startSide(t, { inventory: createFakeInventory([]), retryHooks });
	await pair(d, fixture.b, "Hub B");
	await completeReverse(fixture);
	await openRelay(fixture);
	const spokes = [fixture.a, d];
	for (const spoke of spokes) await waitForHost(spoke, "a current relayed C", relayedRow(fixture.c, "c1"));
	return { ...fixture, spokes };
}

const relayedRow = (c: Side, row: string) => (host: PeerUiHost): boolean => host.fingerprint === identity(c)
	&& host.relayLabel === "Hub B" && host.roster.state === "current" && host.roster.rows?.[0]?.id === row;
const relayedStale = (c: Side) => (host: PeerUiHost): boolean => host.fingerprint === identity(c)
	&& host.relayLabel === "Hub B" && host.state === "connected" && host.roster.state === "stale";

test("relayed rosters that go stale after the origin reconnects recover on both spokes", async t => {
	const probe = catalogProbe();
	const { b, c, cToBHostId, spokes } = await twoSpokes(t, probe);
	await c.coordinator.perform({ type: "peer-disconnect", hostId: cToBHostId });
	for (const spoke of spokes) await waitForNoHost(spoke, "C withdrawn", host => host.fingerprint === identity(c));
	await c.coordinator.perform({ type: "peer-connect", hostId: cToBHostId });
	for (const spoke of spokes) await waitForHost(spoke, "C back through B", relayedRow(c, "c1"));

	// The hub subscribed first, so the next two reads after its own are the spokes'.
	const before = probe.reads;
	probe.fails = read => read > before + 1 && read <= before + 3;
	c.inventory.setRows([rowView("later")]);
	await waitForHost(b, "the relay is current", host => host.roster.hostRunId === c.runId
		&& host.roster.state === "current" && host.roster.rows?.[0]?.id === "later");
	for (const spoke of spokes) await waitForHost(spoke, "stale on an open stream", relayedStale(c));
	// Nothing else changes: no new row, link, grant, or advertisement.
	for (const spoke of spokes) await waitForHost(spoke, "recovered by itself", relayedRow(c, "later"));
});

test("relayed rosters recover when only the unadvertised link of the relay reconnects", async t => {
	const probe = catalogProbe();
	// A slow relink must not leave the spokes waiting out a long retry delay.
	const { b, c, spokes } = await twoSpokes(t, probe, { autoReconnectDelaysMs: [500] });
	await listen(c);
	await b.coordinator.perform({
		type: "peer-add", label: "Direct C", host: "127.0.0.1", port: String(c.coordinator.read().listener.port),
	});
	const known = b.coordinator.read();
	const direct = (known.savedHosts ?? known.hosts)?.find(host => host.label === "Direct C");
	assert.ok(direct);
	const connecting = b.coordinator.perform({ type: "peer-connect", hostId: direct.id });
	const prompt = await b.log.waitFor(snapshot => consentsOf(snapshot, "server-key").length > 0, "B verifies C");
	assert.ok(b.coordinator.decideConsent(consentsOf(prompt, "server-key")[0].id, "approve"));
	await connecting;
	await waitForHost(b, "B views C directly", host => host.id === direct.id && host.roster.state === "current");

	// Hold every catalog read down until the relay's own link has been replaced.
	probe.fails = () => true;
	c.inventory.setRows([rowView("later")]);
	for (const spoke of spokes) await waitForHost(spoke, "stale on an open stream", relayedStale(c));
	await b.coordinator.perform({ type: "peer-disconnect", hostId: direct.id });
	probe.fails = () => false;
	await b.coordinator.perform({ type: "peer-connect", hostId: direct.id });
	await waitForHost(b, "the relay is current", host => host.id === direct.id
		&& host.roster.state === "current" && host.roster.rows?.[0]?.id === "later");
	for (const spoke of spokes) await waitForHost(spoke, "recovered by itself", relayedRow(c, "later"));
});

test("a relayed roster replacement with no hello answer is retried and then recovers", async t => {
	const fixture = await relayFixture(t);
	const { a, c } = fixture;
	await completeReverse(fixture);
	const attach = rosterBridge.attachRosterBridgeViewer;
	const channels: rosterBridge.RosterBridgeViewerOptions["channel"][] = [];
	t.mock.method(rosterBridge, "attachRosterBridgeViewer", (options: rosterBridge.RosterBridgeViewerOptions) => {
		const { channel } = options;
		if (channel.peerKey.fingerprint !== identity(c)) return attach(options);
		channels.push(channel);
		if (channels.length !== 2) return attach(options);
		return attach({
			...options,
			bounds: { ...options.bounds, handshakeTimeoutMs: 200 },
			channel: { ...channel, onMessage: () => () => undefined },
		});
	});
	const origin = await openRelay(fixture);
	const start = a.log.snapshots.length;
	await channels[0].close();
	await waitForHost(a, "C recovers on the same offer", host => host.id === origin.id && relayedRow(c, "c1")(host)
		&& channels.length === 3);
	const seen = a.log.snapshots.slice(start).map(snapshot => hostByRun(snapshot, c.runId));
	assert.ok(seen.every(host => host?.id === origin.id && host.roster.rows?.[0]?.id === "c1"), "the rows never disappear");
	assert.ok(seen.some(host => host?.state === "disconnected" && host.roster.state === "stale"));
});

test("a waiting relayed roster retry ends when the relay withdraws the host", async t => {
	// A retry fires only if the test runs it, however long the withdrawal takes.
	const scheduled: number[] = [];
	const waiting = new Set<() => void>();
	const fixture = await relayFixture(t, { retryHooks: { autoRetryScheduler: (operation, delayMs) => {
		scheduled.push(delayMs);
		waiting.add(operation);
		return { cancel: () => { waiting.delete(operation); } };
	} } });
	const { a, b, c } = fixture;
	await completeReverse(fixture);
	const attach = rosterBridge.attachRosterBridgeViewer;
	const channels: rosterBridge.RosterBridgeViewerOptions["channel"][] = [];
	t.mock.method(rosterBridge, "attachRosterBridgeViewer", (options: rosterBridge.RosterBridgeViewerOptions) => {
		if (options.channel.peerKey.fingerprint === identity(c)) channels.push(options.channel);
		return attach(options);
	});
	const origin = await openRelay(fixture);
	await channels[0].close();
	assert.equal(channels.length, 2);
	await channels[1].close();
	await waitForHost(a, "a retry is waiting", host => host.id === origin.id && host.state === "disconnected"
		&& host.roster.state === "stale");
	assert.deepEqual(scheduled, [1000]);
	assert.equal(waiting.size, 1);
	await setRouting(b, "relayHostsEnabled", false);
	await waitForNoHost(a, "C withdrawn", host => host.fingerprint === identity(c));
	assert.equal(waiting.size, 0, "the withdrawal cancelled the retry");
	assert.equal(channels.length, 2, "the retry never opened a stream");
});

test("a direct roster that goes stale on an open connection recovers unless access was refused", async t => {
	const probe = catalogProbe();
	const c = await startSide(t, { inventory: createFakeInventory([rowView("c1")]), ownerCreate: probe.ownerCreate });
	const a = await startSide(t, {});
	await listen(c);
	const attach = rosterBridge.attachRosterBridgeViewer;
	let viewer: rosterBridge.RosterBridgeViewer | undefined;
	let inject: ((bytes: Buffer) => void) | undefined;
	let attached = 0;
	t.mock.method(rosterBridge, "attachRosterBridgeViewer", (options: rosterBridge.RosterBridgeViewerOptions) => {
		attached++;
		const { channel } = options;
		viewer = attach({ ...options, channel: { ...channel, onMessage: handler => {
			inject = handler;
			return channel.onMessage(handler);
		} } });
		return viewer;
	});
	const { hostId } = await pair(a, c, "Direct C");

	// Two failures in a row: the second attempt waits longer and still succeeds.
	const before = probe.reads;
	probe.fails = read => read <= before + 2;
	c.inventory.setRows([rowView("later")]);
	await waitForHost(a, "stale while connected", host => host.id === hostId && host.state === "connected" && host.roster.state === "stale");
	await waitForHost(a, "recovered on the same connection", host => host.id === hostId && host.roster.state === "current"
		&& host.roster.rows?.[0]?.id === "later" && host.message === null);
	assert.equal(probe.reads, before + 3);
	assert.equal(attached, 1);

	assert.ok(viewer?.subscriptionId && inject);
	inject(encodeRosterBridgeFrame({ type: "error", code: "not_authorized", subscriptionId: viewer.subscriptionId }));
	await waitForHost(a, "refused", host => host.id === hostId && host.roster.state === "stale");
	await delay(1500);
	assert.equal(viewer.subscriptionId, null, "a refused grant is not asked for again");
	assert.equal(probe.reads, before + 3);
});

test("a callback pause reads as paused on a remote card and on a relayed card, and an outage as down", async t => {
	const fixture = await relayFixture(t);
	const { a, b, c } = fixture;
	await completeReverse(fixture);
	await openRelay(fixture);
	const card = (side: Side): string => {
		const sidebar = new SidebarController({ workspaceBasePath: "/prg-callback-relay-missing", initialVisible: false, onAction: () => {} });
		sidebar.updateItems([]);
		sidebar.setPeerUiSnapshot(side.log.latest());
		sidebar.handleInput("\x1b[1;3D");
		return sidebar.renderRoster(40, 60).lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, "").trim())
			.filter(line => line.startsWith("callbacks")).join("|");
	};
	// B views C directly; A views C only through B.
	for (const [state, undelivered, text] of [
		["paused", 2, "callbacks paused · 2 missed"],
		["degraded", 2, "callbacks down · 2 missed"],
		["paused", 0, "callbacks paused"],
	] as const) {
		c.inventory.setRows([rowView("c1", { callbackDelivery: { state, undelivered } })]);
		for (const [side, relayLabel] of [[b, undefined], [a, "Hub B"]] as const) {
			await waitForHost(side, `${text} by ${relayLabel ?? "a direct link"}`, host => host.fingerprint === identity(c)
				&& host.relayLabel === relayLabel && host.roster.state === "current"
				&& host.roster.rows?.[0]?.callbackDelivery?.state === state
				&& host.roster.rows[0].callbackDelivery.undelivered === undelivered);
			assert.equal(card(side), text);
		}
	}
	c.inventory.setRows([rowView("c1")]);
	await waitForHost(a, "the pause ended", host => host.fingerprint === identity(c)
		&& host.roster.state === "current" && host.roster.rows?.length === 1 && host.roster.rows[0].callbackDelivery === undefined);
	assert.equal(card(a), "");
});
