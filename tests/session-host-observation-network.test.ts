import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { HostObservation } from "../src/session-host/host-observation";
import type {
  OwningHostInventoryRow,
  OwningHostInventorySnapshot,
  OwningHostInventoryWatch,
} from "../src/session-host/owning-host-service";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import {
  createPeerCoordinator,
  type PeerCoordinatorOptions,
  type PeerCoordinatorTestHooks,
} from "../src/session-host/network/peer-coordinator";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { createPeerCoordinatorTestPolicy, useNativePeerProtection } from "./session-host-network-peer-state-fixtures";
import {
  consentsOf,
  createFakeInventory,
  createOwnedAgentDir,
  createSnapshotLog,
  rowView,
} from "./session-host-network-peer-coordinator-helpers";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import {
  attachRosterBridgeViewer,
  type RosterBridgeViewer,
} from "../src/session-host/network/roster-bridge-client";
import {
  createRosterBridgeHost,
  type RosterBridgeHost,
  type RosterBridgeHostOptions,
  type RosterBridgeInventorySource,
} from "../src/session-host/network/roster-bridge-host";
import {
  ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR,
  ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY,
  ROSTER_BRIDGE_HOST_OBSERVATION_MINOR,
  ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES,
  ROSTER_BRIDGE_RECOVER_MINOR,
  buildRosterBridgeTransfer,
  decodeRosterBridgeFrame,
  isRosterBridgeProtocolError,
  resolveRosterBridgeBounds,
  type RosterBridgeBounds,
  type RosterBridgeFrame,
} from "../src/session-host/network/roster-bridge-protocol";

const OWNER_RUN = "11111111-1111-4111-8111-111111111111";
const OBSERVATION_CAPABILITY = ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY;

shareWindowsAclHelper();

/** A small, finite inventory watch; these tests intentionally have no rows. */
function fixedSource(): RosterBridgeInventorySource {
  let revision = 0;
  return {
    watchInventory(): OwningHostInventoryWatch {
      const snapshot: OwningHostInventorySnapshot = Object.freeze({
        hostRunId: OWNER_RUN,
        revision: (revision += 1),
        rows: Object.freeze([]),
      });
      return { snapshot, unsubscribe(): void {} };
    },
  };
}

interface PushableSource {
  readonly source: RosterBridgeInventorySource;
  push(rows: readonly OwningHostInventoryRow[]): void;
}

function pushableSource(initialRows: readonly OwningHostInventoryRow[] = []): PushableSource {
  let revision = 0;
  let rows = initialRows;
  let listener: ((snapshot: OwningHostInventorySnapshot | undefined) => void) | undefined;
  const capture = (): OwningHostInventorySnapshot => Object.freeze({
    hostRunId: OWNER_RUN,
    revision: (revision += 1),
    rows: Object.freeze([...rows]),
  });
  return {
    source: {
      watchInventory(notify): OwningHostInventoryWatch {
        listener = notify;
        return { snapshot: capture(), unsubscribe(): void { listener = undefined; } };
      },
    },
    push(nextRows: readonly OwningHostInventoryRow[]): void {
      rows = nextRows;
      listener?.(capture());
    },
  };
}

/** Message-boundary-preserving in-memory transport, with no sockets or files. */
class Loopback implements PeerByteChannel {
  readonly peerKey: { keyId: string; fingerprint: string };
  readonly lane = "app";
  readonly label: string;
  readonly sent: Buffer[] = [];
  peer: Loopback | null = null;
  #handlers = new Set<(bytes: Buffer) => void>();
  #closed: Promise<PeerChannelClose>;
  #resolveClosed!: (value: PeerChannelClose) => void;
  #settled = false;

  constructor(name: string, keyId: string) {
    this.label = name;
    this.peerKey = { keyId, fingerprint: `synthetic-${keyId}` };
    this.#closed = new Promise<PeerChannelClose>((resolve) => { this.#resolveClosed = resolve; });
  }

  get closed(): Promise<PeerChannelClose> {
    return this.#closed;
  }

  get bufferedAmount(): number {
    return 0;
  }

  frames(): RosterBridgeFrame[] {
    return this.sent.map((bytes) => decodeRosterBridgeFrame(bytes));
  }

  send(bytes: Uint8Array): Promise<void> {
    if (this.#settled) return Promise.reject(new Error("synthetic channel closed"));
    const copy = Buffer.from(bytes);
    this.sent.push(copy);
    const peer = this.peer;
    if (peer !== null) queueMicrotask(() => peer.deliver(copy));
    return Promise.resolve();
  }

  close(): Promise<void> {
    if (!this.#settled) {
      this.#settled = true;
      this.#resolveClosed({ code: 1000, reason: "synthetic stop" });
    }
    const peer = this.peer;
    if (peer !== null && !peer.#settled) {
      peer.#settled = true;
      peer.#resolveClosed({ code: 1000, reason: "synthetic stop" });
    }
    return Promise.resolve();
  }

  onMessage(handler: (bytes: Buffer) => void): () => void {
    this.#handlers.add(handler);
    return () => { this.#handlers.delete(handler); };
  }

  deliver(bytes: Buffer): void {
    for (const handler of [...this.#handlers]) handler(bytes);
  }
}

interface Harness {
  readonly host: RosterBridgeHost;
  readonly viewer: RosterBridgeViewer;
  readonly ownerSide: Loopback;
  stop(): Promise<void>;
}

function harness(options: {
  readonly owner?: Partial<RosterBridgeHostOptions>;
  readonly inventory?: RosterBridgeInventorySource;
  readonly viewerCapabilities?: readonly string[];
  readonly bounds?: Partial<RosterBridgeBounds>;
} = {}): Harness {
  const bounds = {
    handshakeTimeoutMs: 500,
    snapshotStartTimeoutMs: 500,
    transferIdleTimeoutMs: 500,
    stopAckTimeoutMs: 200,
    helloTimeoutMs: 500,
    ...options.bounds,
  };
  const host = createRosterBridgeHost({
    inventory: options.inventory ?? fixedSource(),
    authorizePeer: () => true,
    bounds,
    ...(options.owner ?? {}),
  });
  const ownerSide = new Loopback("owner", "owner-key");
  const viewerSide = new Loopback("viewer", "viewer-key");
  ownerSide.peer = viewerSide;
  viewerSide.peer = ownerSide;
  host.attach(ownerSide);
  const viewer = attachRosterBridgeViewer({
    channel: viewerSide,
    bounds,
    ...(options.viewerCapabilities === undefined || options.viewerCapabilities.length === 0
      ? {}
      : { capabilities: options.viewerCapabilities }),
  });
  return {
    host,
    viewer,
    ownerSide,
    async stop(): Promise<void> {
      await viewer.stop().catch(() => undefined);
      await host.stopAll().catch(() => undefined);
      await ownerSide.close();
    },
  };
}

function observation(volumeCount: number, freeMemoryBytes = 1_000): HostObservation {
  return {
    platform: "linux",
    arch: "x64",
    resources: {
      freeMemoryBytes,
      cpuUsagePercent: 12.5,
      volumes: Array.from({ length: volumeCount }, (_unused, index) => ({
        mount: `/mnt/owner-${index}-${"x".repeat(80)}`,
        freeBytes: 10_000 + index,
      })),
    },
  };
}

const SMALL_FRAME_BOUNDS: Partial<RosterBridgeBounds> = {
  maxFrameBytes: 2_048,
  maxPageBytes: 1_024,
  maxSnapshotBytes: 65_536,
  maxSnapshotRows: 1,
  maxRowsPerPage: 1,
};

function expectProtocolCode(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(isRosterBridgeProtocolError(error));
    assert.equal(error.code, code);
    return true;
  });
}

test("an oversized owner observation roundtrips whole through negotiated observation parts", async () => {
  const expected = observation(80);
  const h = harness({
    owner: { hostObservation: async () => expected },
    viewerCapabilities: [OBSERVATION_CAPABILITY],
    bounds: SMALL_FRAME_BOUNDS,
  });
  try {
    await h.viewer.hello;
    assert.equal(h.viewer.supportsHostObservation, true);
    assert.equal(h.viewer.supportsNative, false, "the observation lane is independent of native support");
    const projection = await h.viewer.subscribe();
    assert.equal(projection.state, "current");
    assert.deepEqual(projection.hostObservation, expected);

    const frames = h.ownerSide.frames();
    const parts = frames.filter((frame): frame is Extract<RosterBridgeFrame, { type: "snapshot_observation" }> => (
      frame.type === "snapshot_observation"
    ));
    assert.ok(parts.length > 1, "the test must force more than one observation part");
    assert.equal(parts.at(-1)?.last, true);
    assert.deepEqual(parts.map((part) => part.partIndex), parts.map((_part, index) => index));
    const end = frames.at(-1);
    assert.ok(end?.type === "snapshot_end");
    assert.equal(end.hostObservation, undefined, "the oversized value is not duplicated inline");
    assert.ok(h.ownerSide.sent.every((bytes) => bytes.length <= SMALL_FRAME_BOUNDS.maxFrameBytes!));
    assert.equal(projection.rows.length, 0);
  } finally {
    await h.stop();
  }
});

test("an explicit resync samples the owner observation again", async () => {
  let calls = 0;
  const h = harness({
    owner: {
      hostObservation: async () => {
        calls += 1;
        return observation(2, calls === 1 ? 1_000 : 2_000);
      },
    },
    viewerCapabilities: [OBSERVATION_CAPABILITY],
  });
  try {
    await h.viewer.hello;
    const first = await h.viewer.subscribe();
    assert.equal(first.hostObservation?.resources?.freeMemoryBytes, 1_000);
    const second = await h.viewer.resync();
    assert.equal(calls, 2);
    assert.equal(second.hostObservation?.resources?.freeMemoryBytes, 2_000);
  } finally {
    await h.stop();
  }
});

for (const recovers of [true, false]) {
  test(`a full hello negotiates observation by its minor ${recovers ? "with" : "without"} owner recovery`, async () => {
    const expected = observation(2);
    const h = harness({
      owner: {
        hostObservation: async () => expected,
        ...(recovers ? { recoverOwnedSession: async () => ({ kind: "failed" as const }) } : {}),
      },
      viewerCapabilities: [...ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES, OBSERVATION_CAPABILITY],
    });
    try {
      await h.viewer.hello;
      const ack = h.ownerSide.frames()[0];
      assert.ok(ack?.type === "hello_ack");
      assert.equal(ack.capabilities.includes(OBSERVATION_CAPABILITY), false);
      assert.equal(
        ack.minor,
        ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR | ROSTER_BRIDGE_HOST_OBSERVATION_MINOR
          | (recovers ? ROSTER_BRIDGE_RECOVER_MINOR : 0),
      );
      assert.equal(h.viewer.supportsRecover, recovers);
      assert.equal(h.viewer.supportsHostObservation, true);
      assert.deepEqual((await h.viewer.subscribe()).hostObservation, expected);
    } finally {
      await h.stop();
    }
  });
}

test("a newer inventory revision publishes newest rows with the asynchronous observation read", async () => {
  const source = pushableSource([rowView("old-row")]);
  let calls = 0;
  let releaseFirst!: (value: HostObservation) => void;
  let markStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const firstObservation = new Promise<HostObservation>((resolve) => { releaseFirst = resolve; });
  const h = harness({
    inventory: source.source,
    owner: {
      hostObservation: () => {
        calls += 1;
        if (calls === 1) {
          markStarted();
          return firstObservation;
        }
        return Promise.resolve(observation(2, 2_000));
      },
    },
    viewerCapabilities: [OBSERVATION_CAPABILITY],
  });
  try {
    await h.viewer.hello;
    const pending = h.viewer.subscribe();
    await firstStarted;
    source.push([rowView("new-row")]);
    releaseFirst(observation(2, 1_000));
    const projected = await pending;
    assert.deepEqual(projected.rows.map((row) => row.id), ["new-row"]);
    assert.equal(projected.hostObservation?.resources?.freeMemoryBytes, 1_000);
    assert.equal(calls, 1, "the pending revision uses the facts read for this transfer");
    source.push([rowView("later-row")]);
    for (let i = 0; i < 20 && h.viewer.projection.rows?.[0]?.id !== "later-row"; ++i) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(h.viewer.projection.rows?.[0]?.id, "later-row");
    assert.equal(calls, 1, "ordinary status pushes reuse this subscription's observation");
    assert.equal(h.viewer.projection.hostObservation?.resources?.freeMemoryBytes, 1_000);
  } finally {
    await h.stop();
  }
});

test("a hung optional observation is omitted before the viewer start deadline", async () => {
  const h = harness({
    inventory: pushableSource([rowView("row-1")]).source,
    owner: { hostObservation: () => new Promise<HostObservation>(() => {}) },
    viewerCapabilities: [OBSERVATION_CAPABILITY],
    // The harness gives this exact bounds object to both owner and viewer.
    bounds: { snapshotStartTimeoutMs: 120 },
  });
  // Unlike a real socket, Loopback doesn't keep Node alive while the bridge's
  // unref'ed observation and snapshot timers are the only pending work.
  const keepAlive = setTimeout(() => {}, 2_000);
  try {
    await h.viewer.hello;
    const projection = await h.viewer.subscribe();
    assert.equal(projection.state, "current");
    assert.deepEqual(projection.rows.map((row) => row.id), ["row-1"]);
    assert.equal(projection.hostObservation, null);
  } finally {
    clearTimeout(keepAlive);
    await h.stop();
  }
});

test("a legacy viewer keeps the old snapshot shape and receives no observation", async () => {
  const h = harness({
    owner: { hostObservation: async () => observation(2) },
    // No observation capability is offered by this viewer.
  });
  try {
    await h.viewer.hello;
    const projection = await h.viewer.subscribe();
    assert.equal(projection.state, "current");
    assert.equal(projection.hostObservation, null);
    assert.equal(h.viewer.supportsHostObservation, false);
    assert.ok(!h.ownerSide.frames().some((frame) => frame.type === "snapshot_observation"));
    const end = h.ownerSide.frames().at(-1);
    assert.ok(end?.type === "snapshot_end");
    assert.equal(end.hostObservation, undefined);
  } finally {
    await h.stop();
  }
});

test("pagination preserves a fitting native catalog and refuses aggregate overflow", () => {
  const bounds = resolveRosterBridgeBounds(SMALL_FRAME_BOUNDS);
  const target = { id: "target-1", backend: "claude", label: "Target One" } as const;
  const built = buildRosterBridgeTransfer({
    subscriptionId: "sub-1",
    transferId: "transfer-1",
    hostRunId: OWNER_RUN,
    revision: 1,
    rows: [],
    nativeCliTargets: [target],
    hostObservation: observation(80),
    bounds,
  });
  const frames = built.frames.map((bytes) => decodeRosterBridgeFrame(bytes, bounds));
  const parts = frames.filter((frame) => frame.type === "snapshot_observation");
  assert.ok(parts.length > 1);
  const end = frames.at(-1);
  assert.ok(end?.type === "snapshot_end");
  assert.deepEqual(end.nativeCliTargets, [target]);

  expectProtocolCode(() => buildRosterBridgeTransfer({
    subscriptionId: "sub-1",
    transferId: "transfer-2",
    hostRunId: OWNER_RUN,
    revision: 1,
    rows: [],
    hostObservation: observation(80),
    bounds: resolveRosterBridgeBounds({ ...SMALL_FRAME_BOUNDS, maxSnapshotBytes: 4_096 }),
  }), "snapshot_too_large");
});

interface CoordinatorSide {
  readonly coordinator: ReturnType<typeof createPeerCoordinator>;
  readonly log: ReturnType<typeof createSnapshotLog>;
}

function coordinatorHooks(): PeerCoordinatorTestHooks {
  return {
    preferencesPermissions: createPeerCoordinatorTestPolicy(),
    peerStatePermissions: createPeerCoordinatorTestPolicy(),
  };
}

async function startCoordinator(
  t: TestContext,
  hostObservation?: PeerCoordinatorOptions["hostObservation"],
): Promise<CoordinatorSide> {
  const log = createSnapshotLog();
  const coordinator = createPeerCoordinator({
    agentDir: createOwnedAgentDir(t).agentDir,
    inventory: createFakeInventory(),
    onChange: log.onChange,
    onIncomingConsentArrival: log.onArrival,
    testHooks: coordinatorHooks(),
    ...(hostObservation === undefined ? {} : { hostObservation }),
  });
  t.after(async () => {
    await coordinator.close().catch(() => undefined);
  });
  await coordinator.start();
  return { coordinator, log };
}

async function addCoordinatorDestination(side: CoordinatorSide, label: string, port: number): Promise<string> {
  await side.coordinator.perform({ type: "peer-add", label, host: "127.0.0.1", port: String(port) });
  const host = side.coordinator.read().hosts?.find((candidate) => candidate.label === label);
  assert.ok(host, "the destination was saved");
  return host.id;
}

async function connectCoordinators(client: CoordinatorSide, owner: CoordinatorSide, hostId: string): Promise<void> {
  const connecting = client.coordinator.perform({ type: "peer-connect", hostId });
  const withKey = await client.log.waitFor(
    (snapshot) => consentsOf(snapshot, "server-key").length > 0,
    "the local first-use server-key consent",
  );
  const keyConsent = consentsOf(withKey, "server-key")[0];
  assert.ok(keyConsent);
  assert.equal(client.coordinator.decideConsent(keyConsent.id, "approve"), true);
  const withIncoming = await owner.log.waitFor(
    (snapshot) => consentsOf(snapshot, "incoming").length > 0,
    "the owner's receiving consent",
  );
  const incoming = consentsOf(withIncoming, "incoming")[0];
  assert.ok(incoming);
  assert.equal(owner.coordinator.decideConsent(incoming.id, "approve"), true);
  await connecting;
}

function coordinatorHost(snapshot: PeerUiSnapshot, hostId: string): PeerUiHost {
  const host = snapshot.hosts?.find((candidate) => candidate.id === hostId);
  assert.ok(host, "the destination is in the snapshot");
  return host;
}

test("a relay carries the destination's resource measurements, never the hub's", async (t) => {
  const owner = await startCoordinator(t, async () => observation(2, 1000));
  const hub = await startCoordinator(t, async () => observation(1, 2000));
  const requester = await startCoordinator(t);
  async function listen(side: CoordinatorSide): Promise<number> {
    await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
    return side.coordinator.read().listener.port as number;
  }
  const port = await listen(owner);
  await connectCoordinators(hub, owner, await addCoordinatorDestination(hub, "Owner", port));
  await hub.coordinator.perform({ type: "peer-relay-hosts", enabled: true });
  await owner.coordinator.perform({ type: "peer-allow-host-relay", enabled: true });
  const ownerId = await addCoordinatorDestination(requester, "Owner", port);
  await connectCoordinators(requester, owner, ownerId);
  await requester.coordinator.perform({ type: "peer-disconnect", hostId: ownerId });
  const hubId = await addCoordinatorDestination(requester, "Hub", await listen(hub));
  await connectCoordinators(requester, hub, hubId);
  const current = await requester.log.waitFor(snapshot => snapshot.hosts?.some(host =>
    host.id === ownerId && host.relayLabel === "Hub" && host.roster.state === "current") === true
    && snapshot.hosts.some(host => host.id === hubId && host.roster.state === "current"), "relayed measurements");
  assert.deepEqual(coordinatorHost(current, ownerId).hostObservation, observation(2, 1000));
  assert.deepEqual(coordinatorHost(current, hubId).hostObservation, observation(1, 2000));
});

test("the coordinator exposes and refreshes owner observations without native support", async (t) => {
  useNativePeerProtection(t);
  let calls = 0;
  const owner = await startCoordinator(t, async () => {
    calls += 1;
    return observation(2, calls === 1 ? 1_000 : 2_000);
  });
  await owner.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
  const port = owner.coordinator.read().listener.port;
  assert.equal(typeof port, "number");
  const requester = await startCoordinator(t);
  const hostId = await addCoordinatorDestination(requester, "Observation owner", port as number);
  await connectCoordinators(requester, owner, hostId);
  const current = await requester.log.waitFor((snapshot) => {
    const host = snapshot.hosts?.find((candidate) => candidate.id === hostId);
    return host?.state === "connected" && host.roster.state === "current"
      && host.hostObservation?.resources?.freeMemoryBytes === 1_000;
  }, "the coordinator's owner observation");
  const host = coordinatorHost(current, hostId);
  assert.deepEqual(host.hostObservation, observation(2, 1_000));
  assert.equal(host.nativeCli?.supported, false, "Pi-only observation needs no native catalog");

  const refresh = requester.coordinator.ownerCreate.refreshNativeTargets;
  assert.equal(typeof refresh, "function");
  const result = await refresh!(hostId);
  assert.equal(result.kind, "refreshed");
  assert.equal(calls, 2, "the existing refresh seam resamples the owner exactly once");
  const refreshed = await requester.log.waitFor((snapshot) => {
    const candidate = snapshot.hosts?.find((entry) => entry.id === hostId);
    return candidate?.hostObservation?.resources?.freeMemoryBytes === 2_000;
  }, "the refreshed coordinator observation");
  assert.equal(coordinatorHost(refreshed, hostId).hostObservation?.resources?.freeMemoryBytes, 2_000);
});

test("Host resources keeps both direct links stable during refresh in a bidirectional relay chain", async (t) => {
  async function machine(base: number) {
    let sample = base;
    const side = await startCoordinator(t, async () => observation(1, ++sample));
    await side.coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: "0" });
    return { ...side, port: side.coordinator.read().listener.port!, sample: () => sample };
  }
  const mac = await machine(1000);
  const linux = await machine(2000);
  const windows = await machine(3000);
  const links = [];
  for (const [client, owner, name] of [
    [mac, linux, "Linux"], [linux, mac, "Mac"], [windows, linux, "Linux"], [linux, windows, "Windows"],
  ] as const) {
    const id = await addCoordinatorDestination(client, name, owner.port);
    await connectCoordinators(client, owner, id);
    links.push({ client, owner, id });
  }
  for (const side of [mac, linux, windows]) {
    await side.coordinator.perform({ type: "peer-bidirectional-sync", enabled: true });
    await side.coordinator.perform({ type: "peer-allow-host-relay", enabled: true });
  }
  await linux.coordinator.perform({ type: "peer-relay-hosts", enabled: true });
  for (const [client, owner] of [[mac, windows], [windows, mac]] as const) {
    const fingerprint = owner.coordinator.read().identityFingerprint;
    const current = await client.log.waitFor(snapshot => snapshot.hosts?.some(host =>
      host.fingerprint === fingerprint && host.relayLabel === "Linux" && host.roster.state === "current"
    ) === true, "the other endpoint through Linux");
    const remote = current.hosts!.find(host => host.fingerprint === fingerprint)!;
    links.push({ client, owner, id: remote.id });
  }
  for (const { client, owner, id } of links) {
    const before = coordinatorHost(client.coordinator.read(), id);
    assert.ok(before.roster.hostRunId);
    for (const action of ["open", "Refresh"]) {
      const start = client.log.snapshots.length;
      const previous = owner.sample();
      const result = await client.coordinator.ownerCreate.refreshNativeTargets!(id);
      assert.equal(result.kind, "refreshed");
      assert.ok(owner.sample() > previous, action + " must sample the selected owner");
      const after = coordinatorHost(client.coordinator.read(), id);
      assert.deepEqual(after.hostObservation, observation(1, owner.sample()));
      // The pane checks every published snapshot, not just the final result.
      for (const snapshot of client.log.snapshots.slice(start)) {
        const host = coordinatorHost(snapshot, id);
        assert.equal(host.state, "connected");
        assert.equal(host.fingerprint, before.fingerprint);
        assert.equal(host.roster.hostRunId, before.roster.hostRunId, action + " changed " + before.label);
        assert.equal(host.relayLabel, before.relayLabel);
      }
    }
  }
});
