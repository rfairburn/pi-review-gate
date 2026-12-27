import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionPeerDirectory, type SessionPeerNetwork } from "../src/session-host/session-peer-directory";
import { isSessionPeer, sessionPeerHostId, type SessionPeer, type SessionPeerEnvelope } from "../src/session-host/session-peer";
import type { NativeStatusSupportMap } from "../src/session-host/native-status";

const remote = sessionPeerHostId("remote");
function fixture(backend: SessionPeer["harness"]) {
  const row = {
    id: "worker", label: "Worker", backend, workspace: "/work", lifecycle: "alive" as const, hasLiveProcess: true,
    busy: false as boolean | null, pendingInput: false, inputSurface: false,
    activeTasks: 0 as number | null, activeShells: 0 as number | null, statusSupport: undefined as NativeStatusSupportMap | undefined,
  };
  const source = { ...row, id: "source", label: "Source" };
  const delivered: SessionPeerEnvelope[] = [];
  const network: SessionPeerNetwork = {
    hostId: sessionPeerHostId("host"), hostName: "host", signal: new AbortController().signal,
    hosts: () => [remote], destination: () => undefined,
    message: async () => ({ type: "list", listing: { outcome: "complete", peers: [] } }),
  };
  const directory = new SessionPeerDirectory({
    rows: () => [source, row], network: () => network, runId: () => "run",
    target: id => ({ harness: backend, conversationId: id, current: () => true, available: true,
      deliver: async envelope => { delivered.push(envelope); return "accepted"; } }),
  });
  const client = directory.client(source.id, () => true);
  const read = async () => (await client.peers()).peers[0]!;
  return { directory, network, row, client, read, delivered };
}

test("SessionPeers tracks foreground and background transitions on each harness without changing delivery", async () => {
  for (const harness of ["pi", "claude", "codex"] as const) {
    const { row, client, read, delivered } = fixture(harness);
    const initial = await read();
    for (const [busy, tasks, shells, activity] of [
      [false, 0, 0, "idle"], [false, 0, 1, "background"], [false, 3, null, "background"],
      [true, 3, 1, "busy"], [true, null, null, "busy"], [false, null, 0, "unknown"],
      [false, 0, null, "unknown"], [null, 0, 0, "unknown"], [false, 0, 0, "idle"],
    ] as const) {
      row.busy = busy;
      row.activeTasks = tasks;
      row.activeShells = shells;
      const peer = await read();
      assert.deepEqual(peer, { ...initial, activity, activeTasks: tasks, activeShells: shells, available: true });
      assert.ok(isSessionPeer(peer));
    }
    row.activeShells = 1;
    assert.equal(await client.send({ hostId: initial.hostId, sessionId: initial.sessionId, message: "hello" }), "accepted");
    assert.equal(delivered.length, 1);
    assert.ok(!Object.hasOwn(delivered[0]!.from, "activeTasks"));
    assert.ok(!Object.hasOwn(delivered[0]!.from, "activeShells"));
  }
});

test("a pending input is not foreground rest and unsupported counts do not imply idle", async () => {
  const { row, read } = fixture("codex");
  row.pendingInput = true;
  assert.equal((await read()).activity, "unknown");
  row.activeShells = 1;
  assert.equal((await read()).activity, "busy");
  row.pendingInput = false;
  row.statusSupport = { tasks: "unsupported", shells: "unsupported", input: "unsupported" };
  const peer = await read();
  assert.equal(peer.activity, "unknown");
  assert.equal(peer.activeTasks, null);
  assert.equal(peer.activeShells, null);
});

test("remote discovery sends counts only on request and interprets legacy idle as unknown", async () => {
  const { directory, network, row, read } = fixture("claude");
  row.activeTasks = 2;
  const rich = await directory.receive(remote, { type: "list", background: true }, network.signal);
  const legacy = await directory.receive(remote, { type: "list" }, network.signal);
  assert.ok(rich.type === "list" && legacy.type === "list");
  assert.deepEqual(rich.listing.peers[1], await read());
  const old = legacy.listing.peers[1]!;
  assert.equal(old.activity, "idle");
  assert.ok(!Object.hasOwn(old, "activeTasks") && !Object.hasOwn(old, "activeShells"));
  const oldRemote = { ...old, hostId: remote };
  network.message = async () => ({ type: "list", listing: { outcome: "complete", peers: [oldRemote] } });
  const listed = await directory.client("source", () => true).peers();
  assert.deepEqual(listed.peers[1], { ...oldRemote, activity: "unknown", activeTasks: null, activeShells: null });
  assert.equal(listed.outcome, "complete");
});

test("listing validation requires an exact pair of nullable counts and consistent idle/background claims", async () => {
  const peer = await fixture("pi").read();
  for (const change of [
    { activeTasks: undefined }, { activeShells: -1 }, { activeTasks: 1.5 }, { activeShells: Number.MAX_SAFE_INTEGER + 1 },
    { activeTasks: 1 }, { activeShells: null }, { activity: "background" }, { taskTitle: "not public" },
  ]) assert.equal(isSessionPeer({ ...peer, ...change }), false);
});
