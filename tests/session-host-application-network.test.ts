/**
 * Application events of the network lane: relay forwarding, stale and recovered
 * rosters, and roster propagation, joined across hosts by opaque ids only.
 *
 * The A-B-C case uses real loopback TLS coordinators. The others use linked
 * in-memory channels. Every host here shares one process, so one observer sees
 * what each host would have written to its own log.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

import { applicationId, observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import { peerKeyFromSpki, type PeerKey } from "../src/session-host/network/identity";
import { PeerRoutes } from "../src/session-host/network/peer-routes";
import { peerError } from "../src/session-host/network/protocol";
import { attachRosterBridgeViewer } from "../src/session-host/network/roster-bridge-client";
import { createRosterBridgeHost } from "../src/session-host/network/roster-bridge-host";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { sessionPeerHostId, type SessionPeerEnvelope } from "../src/session-host/session-peer";
import {
	SECRET_AGENT_DIR,
	SECRET_WORKSPACE,
	consentsOf,
	createFakeInventory,
	createOwnedAgentDir,
	delay,
	rowView,
	startCoordinator,
	type StartedCoordinator,
} from "./session-host-network-peer-coordinator-helpers";
import { createPeerCoordinatorTestPolicy } from "./session-host-network-peer-state-fixtures";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

function observe(t: TestContext): ObservedEvent[] {
	const events: ObservedEvent[] = [];
	t.after(observeApplicationEvents((event) => events.push(event)));
	return events;
}

/** The first record matching every given field; failure lists what was recorded. */
function find(events: readonly ObservedEvent[], fields: Partial<ObservedEvent>, from = 0): ObservedEvent {
	const match = events.slice(from).find((event) => Object.entries(fields)
		.every(([key, value]) => event[key as keyof ObservedEvent] === value));
	assert.ok(match, `no event with ${JSON.stringify(fields)} in\n${events.slice(from).map((e) => JSON.stringify(e)).join("\n")}`);
	return match;
}

/** A sender records its last frame only once that write settles, which can follow the receipt. */
async function eventually(events: readonly ObservedEvent[], fields: Partial<ObservedEvent>, from = 0): Promise<ObservedEvent> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			return find(events, fields, from);
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await delay(10);
		}
	}
}

const IDENTIFIERS = ["sessionId", "conversationId", "previousId", "correlationId", "parentId", "peerId", "ownerId", "relayId",
	"hostRunId", "executionId", "taskId"];

/** Ids are fingerprints, and nothing a peer or user wrote appears anywhere. */
function assertMetadataOnly(events: readonly ObservedEvent[], secrets: readonly string[]): void {
	assert.ok(events.length > 0);
	for (const event of events) {
		for (const [key, value] of Object.entries(event)) {
			if (IDENTIFIERS.includes(key)) assert.match(String(value), /^[a-f0-9]{24}$/, key);
			else assert.ok(typeof value === "number" || /^[a-z][a-z._-]*$/.test(String(value)), `${key}=${String(value)}`);
		}
	}
	const text = JSON.stringify(events);
	for (const secret of secrets) assert.equal(text.includes(secret), false, `a record contains ${secret}`);
}

// ------------------------------------------------------------ real TLS relay

async function listen(side: StartedCoordinator, port = "0"): Promise<string> {
	await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port });
	const listener = side.coordinator.read().listener;
	assert.equal(listener.state, "listening", listener.message ?? "loopback listener unavailable");
	return String(listener.port);
}

async function connect(dialer: StartedCoordinator, owner: StartedCoordinator, label: string, port: string): Promise<string> {
	await dialer.coordinator.perform({ type: "peer-add", label, host: "127.0.0.1", port });
	const hostId = dialer.coordinator.read().hosts?.find((host) => host.label === label)?.id;
	assert.ok(hostId);
	const connecting = dialer.coordinator.perform({ type: "peer-connect", hostId });
	const key = consentsOf(await dialer.log.waitFor((s) => consentsOf(s, "server-key").length > 0, "the key prompt"), "server-key")[0];
	assert.ok(key && dialer.coordinator.decideConsent(key.id, "approve"));
	const grant = consentsOf(await owner.log.waitFor((s) => consentsOf(s, "incoming").length > 0, "the grant prompt"), "incoming")[0];
	assert.ok(grant && owner.coordinator.decideConsent(grant.id, "approve"));
	await connecting;
	await dialer.log.waitFor((s) => s.hosts?.some((h) => h.id === hostId && h.roster.state === "current") === true, `${label} current`);
	return hostId;
}

test("a relayed roster, its lost hub, and its recovery join across the owner, hub, and viewer", async (t) => {
	const events = observe(t);
	const start = (rows: ReturnType<typeof rowView>[]) => startCoordinator(t, {
		agentDir: createOwnedAgentDir(t).agentDir,
		inventory: createFakeInventory(rows),
		testHooks: {
			autoReconnectDelaysMs: [25],
			preferencesPermissions: createPeerCoordinatorTestPolicy(),
			peerStatePermissions: createPeerCoordinatorTestPolicy(),
		},
	});
	const owner = await start([rowView("owner-row")]);
	const hub = await start([]);
	const viewer = await start([]);

	await connect(hub, owner, "Secret Owner", await listen(owner));
	await hub.coordinator.perform({ type: "peer-relay-hosts", enabled: true });
	await owner.coordinator.perform({ type: "peer-allow-host-relay", enabled: true });
	const hubPort = await listen(hub);
	const relayStart = events.length;
	await connect(viewer, hub, "Secret Hub", hubPort);
	const relayed = (snapshot: PeerUiSnapshot): PeerUiHost | undefined =>
		snapshot.hosts?.find((host) => host.roster.rows?.some((row) => row.id === "owner-row"));
	await viewer.log.waitFor((s) => relayed(s)?.roster.state === "current", "the relayed roster");

	// Hub: which owner it carried for which viewer. Owner: the hub it answered.
	const forwarded = find(events, { event: "network.relay", outcome: "forwarded" }, relayStart);
	const view = { ownerId: forwarded.ownerId, relayId: forwarded.relayId };
	assert.ok(view.ownerId && view.relayId && forwarded.peerId);
	assert.equal(new Set([view.ownerId, view.relayId, forwarded.peerId]).size, 3, "three distinct hosts");
	find(events, { event: "network.route", outcome: "sent", ...view, peerId: forwarded.peerId }, relayStart);
	find(events, { event: "network.route", outcome: "received", current: "relay", ...view }, relayStart);
	find(events, { event: "network.relay", outcome: "started", peerId: view.relayId, ...view }, relayStart);
	find(events, { event: "network.relay", outcome: "accepted", peerId: view.relayId, ...view }, relayStart);

	// Propagation: the viewer's receipt names the exact transfer the owner sent to the hub.
	const received = find(events, { event: "network.roster", outcome: "received", ownerId: view.ownerId, entries: 1 }, relayStart);
	const sent = await eventually(events, { event: "network.roster", outcome: "sent", correlationId: received.correlationId }, relayStart);
	assert.equal(sent.peerId, view.relayId, "the owner sent it to the hub, not to the viewer");
	for (const key of ["parentId", "hostRunId", "revision", "entries", "bytes"] as const) assert.equal(sent[key], received[key], key);
	assert.equal(received.level, "info");

	// The hub goes away and stays away for several retries. A refused loopback
	// connection takes about two seconds on Windows, so these waits are longer.
	await viewer.coordinator.perform({ type: "peer-auto-reconnect", enabled: true });
	const lost = events.length;
	await hub.coordinator.perform({ type: "peer-listener", enabled: false, host: "127.0.0.1", port: hubPort });
	const retries = (): readonly ObservedEvent[] => events.slice(lost).filter((e) => e.event === "network.recovery" && e.outcome === "deferred"
		&& e.ownerId === view.relayId);
	await viewer.log.waitFor(() => retries().length >= 3, "repeated reconnect attempts", 30_000);
	const stale = find(events, { event: "network.stale", ownerId: view.ownerId }, lost);
	assert.equal(stale.relayId, view.relayId, "the stale owner names the relay it was reached through");
	assert.equal(stale.hostRunId, received.hostRunId);
	assert.equal(stale.entries, 1);
	const dropped = find(events, { event: "network.connection", outcome: "disconnected", level: "warn", ownerId: view.relayId }, lost);
	const opened = find(events, { event: "network.connection", outcome: "connected", correlationId: dropped.correlationId }, relayStart);
	assert.equal(opened.ownerId, view.relayId, "a loss shares its connection's id");
	assert.deepEqual(retries().slice(0, 3).map((e) => [e.attempt, e.level]), [[1, "info"], [2, "debug"], [3, "debug"]],
		"every attempt is counted, only the first is above debug");
	const failures = events.slice(lost).filter((e) => e.event === "network.connection" && e.outcome === "failed");
	for (const [index, failure] of failures.entries()) {
		const repeated = index > 0 && failures[index - 1]?.reason === failure.reason;
		assert.equal(failure.level, repeated ? "debug" : "warn");
	}

	const back = events.length;
	await listen(hub, hubPort);
	await viewer.log.waitFor(() => events.slice(back).some((e) => e.event === "network.recovery"
		&& e.outcome === "recovered" && e.ownerId === view.ownerId), "the recovered relayed roster", 30_000);
	const recovered = find(events, { event: "network.recovery", outcome: "recovered", ownerId: view.ownerId }, back);
	assert.equal(recovered.correlationId, stale.correlationId, "one interruption, even over a replaced route");
	assert.equal(recovered.relayId, view.relayId);
	assert.ok((recovered.durationMs ?? 0) >= 50, `two 25 ms retries passed, got ${recovered.durationMs}`);
	const reconnected = find(events, { event: "network.connection", outcome: "connected", reason: "reconnected" }, back);
	assert.ok((reconnected.attempt ?? 0) >= 3);

	assertMetadataOnly(events, ["Secret", "owner-row", "127.0.0.1", SECRET_WORKSPACE, SECRET_AGENT_DIR,
		viewer.coordinator.read().identityFingerprint ?? "?", hub.coordinator.read().identityFingerprint ?? "?"]);
});

// ------------------------------------------------------------ linked channels

function newKey(): PeerKey {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	return peerKeyFromSpki(publicKey.export({ type: "spki", format: "der" }));
}

/** Two linked channel ends; `[0]` reports `right` as its peer and `[1]` reports `left`. */
function linked(left: PeerKey, right: PeerKey): [PeerByteChannel, PeerByteChannel] {
	const make = (peerKey: PeerKey) => {
		const handlers = new Set<(bytes: Buffer) => void>();
		let open = true;
		let settle: (info: PeerChannelClose) => void = () => undefined;
		const closed = new Promise<PeerChannelClose>((resolve) => { settle = resolve; });
		const end = {
			other: undefined as undefined | { deliver(bytes: Buffer): void; end(): void },
			deliver: (bytes: Buffer): void => { if (open) for (const handler of [...handlers]) handler(bytes); },
			end: (): void => { open = false; settle({ code: 1000, reason: "" }); },
			channel: {
				peerKey, lane: "app" as const, routes: true, messaging: true, label: null, bufferedAmount: 0, closed,
				send: async (bytes: Uint8Array): Promise<void> => {
					if (!open) throw peerError("CHANNEL_NOT_OPEN");
					const copy = Buffer.from(bytes);
					setImmediate(() => end.other?.deliver(copy));
				},
				close: async (): Promise<void> => {
					end.end();
					setImmediate(() => end.other?.end());
				},
				onMessage: (handler: (bytes: Buffer) => void) => {
					handlers.add(handler);
					return () => { handlers.delete(handler); };
				},
			},
		};
		return end;
	};
	const a = make(right);
	const b = make(left);
	a.other = b;
	b.other = a;
	return [a.channel, b.channel];
}

async function settle(): Promise<void> {
	for (let i = 0; i < 40; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("a hub reports a forwarded session message by its stable id, and a view that keeps failing only once", async (t) => {
	const events = observe(t);
	const node = (granted: () => readonly PeerKey[], accept: (channel: PeerByteChannel) => void = () => undefined) => {
		const key = newKey();
		const routes = new PeerRoutes({
			ownKey: key, label: "Secret Label", authorize: (peer) => granted().some((entry) => entry.keyId === peer.keyId),
			requestReverse: () => undefined, accept, changed: () => undefined,
			onMessage: async () => ({ type: "send", result: "accepted" }),
		});
		t.after(() => routes.close());
		return { key, routes };
	};
	const sender = node(() => [hub.key]);
	// The receiver ends every view it accepts, as a failing owner would.
	const receiver = node(() => [hub.key], (channel) => { void channel.close(); });
	const hub: ReturnType<typeof node> = node(() => [sender.key, receiver.key]);
	for (const spoke of [sender, receiver]) {
		spoke.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: false, allowHostRelay: true });
		const [dialed, accepted] = linked(spoke.key, hub.key);
		spoke.routes.attach(dialed, true);
		hub.routes.attach(accepted, false);
	}
	hub.routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: true, allowHostRelay: false });
	await settle();

	const target = sessionPeerHostId(receiver.key.keyId);
	const messageId = randomUUID();
	const address = (key: PeerKey) => ({ hostId: sessionPeerHostId(key.keyId), sessionId: `s_${"a".repeat(43)}` });
	const envelope: SessionPeerEnvelope = {
		from: {
			...address(sender.key), hostName: "Secret Host", sessionName: "Secret Session", harness: "pi", model: null,
			workspace: SECRET_WORKSPACE, activity: "idle", available: true,
		},
		to: address(receiver.key), message: "secret prompt text", messageId,
	};
	const send = () => sender.routes.message(target, { type: "send", envelope }, new AbortController().signal);
	assert.deepEqual(await send(), { type: "send", result: "accepted" });
	const relayed = find(events, { event: "network.relay", correlationId: applicationId(messageId) });
	assert.deepEqual([relayed.outcome, relayed.level, relayed.peerId, relayed.ownerId, relayed.relayId],
		["accepted", "info", applicationId(sender.key.keyId), applicationId(receiver.key.keyId), applicationId(hub.key.keyId)]);

	const views = events.length;
	for (let i = 0; i < 3; i += 1) {
		const route = sender.routes.routes().find((entry) => entry.key.keyId === receiver.key.keyId);
		assert.ok(route, "the hub advertised the receiver");
		const channel = route.open("app");
		await channel.closed;
		await settle();
	}
	const opened = events.slice(views).filter((e) => e.event === "network.relay" && e.outcome === "forwarded");
	const closed = events.slice(views).filter((e) => e.event === "network.relay" && e.outcome === "disconnected"
		&& e.relayId === applicationId(hub.key.keyId) && e.count !== undefined);
	assert.deepEqual(opened.map((e) => e.level), ["info", "debug", "debug"]);
	assert.deepEqual(closed.map((e) => e.level), ["info", "debug", "debug"]);
	assertMetadataOnly(events, ["Secret", "secret", SECRET_WORKSPACE, sender.key.keyId, receiver.key.keyId, hub.key.keyId, messageId]);
});

test("roster propagation keeps ordinary refreshes at debug and reports an oversized roster against its budget", async (t) => {
	const events = observe(t);
	const ownerKey = newKey();
	const viewerKey = newKey();
	const inventory = createFakeInventory([rowView("row-1")]);
	const bridge = createRosterBridgeHost({
		inventory, authorizePeer: () => true, bounds: { maxSnapshotBytes: 65_536 },
	});
	const [viewerEnd, ownerEnd] = linked(viewerKey, ownerKey);
	bridge.attach(ownerEnd);
	const viewer = attachRosterBridgeViewer({ channel: viewerEnd });
	t.after(async () => {
		await viewer.stop();
		await bridge.stopAll();
	});
	await viewer.hello;
	await viewer.subscribe();
	await settle();
	const propagated = (from: number) => events.slice(from).filter((e) => e.event === "network.roster")
		.map((e) => [e.outcome, e.level, e.reason, e.entries]);
	assert.deepEqual(propagated(0).sort(), [["received", "info", "snapshot", 1], ["sent", "info", "snapshot", 1]]);

	const refreshed = events.length;
	inventory.setRows([rowView("row-1", { busy: true })]);
	await settle();
	assert.deepEqual(propagated(refreshed).sort(), [["received", "debug", "propagation", 1], ["sent", "debug", "propagation", 1]]);

	const added = events.length;
	inventory.setRows([rowView("row-1"), rowView("row-2")]);
	await settle();
	assert.deepEqual(propagated(added).sort(), [["received", "info", "propagation", 2], ["sent", "info", "propagation", 2]]);

	const oversized = events.length;
	inventory.setRows(Array.from({ length: 400 }, (_, index) => rowView(`big-${index}`)));
	await settle();
	const refused = find(events, { event: "network.roster", outcome: "failed", peerId: applicationId(viewerKey.keyId) }, oversized);
	assert.deepEqual([refused.level, refused.reason, refused.entries, refused.limitBytes], ["warn", "oversized", 400, 65_536]);
	assert.ok((refused.bytes ?? 0) > 65_536, "the real size that did not fit");
	const told = find(events, { event: "network.roster", outcome: "failed", ownerId: applicationId(ownerKey.keyId) }, oversized);
	assert.deepEqual([told.reason, told.parentId], ["oversized", refused.parentId], "the viewer names the same subscription and cause");
	assertMetadataOnly(events, ["row-1", "big-", "Conversation", SECRET_WORKSPACE, SECRET_AGENT_DIR, ownerKey.keyId, viewerKey.keyId]);
});
