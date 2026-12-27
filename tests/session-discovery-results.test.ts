import assert from "node:assert/strict";
import { test } from "node:test";
import { registerSessionHostsTool, sessionHostsResult } from "../src/session-host/hosts-tool";
import { registerSessionPeerTools, sessionPeersToolDefinition } from "../src/session-host/session-peer-tools";
import { createNativeSessionToolDelegate } from "../src/session-host/native-session-tool-delegate";
import { publishSessionHostSpawnCapability, revokeSessionHostSpawnCapability, type SessionHostSpawnCapability } from "../src/session-host/spawn-capability";
import type { NativeMcpLaneContext } from "../src/session-host/instances";
import type { SessionPeer } from "../src/session-host/session-peer";

const ownHostId = `h_${"a".repeat(43)}`;
const hostId = `h_${"b".repeat(43)}`;
const peer: SessionPeer = {
  hostId, sessionId: `s_${"b".repeat(43)}`, hostName: "Studio", workspace: "/Docs", sessionName: "Notes",
  activity: "busy", activeTasks: 1, activeShells: null, harness: "claude", available: false, model: null,
};
const local = { ...peer, hostId: ownHostId, sessionId: `s_${"a".repeat(43)}`, workspace: "/excluded" };
const remote = {
  hostId, id: "spawn-id", label: "Studio", kinds: ["claude"], platform: "linux", arch: "arm64",
  resources: { freeMemoryBytes: 100, cpuUsagePercent: 50, volumes: [{ mount: "/data", freeBytes: 0 }] },
} as const;
const snapshot = {
  ownHostId, ownHostName: "excluded", ownPlatform: "darwin", ownArch: "x64", ownKinds: ["pi"],
  ownResources: { volumes: [{ mount: "/excluded", freeBytes: 123 }] },
  hosts: [remote, { id: "excluded", label: "excluded", kinds: ["claude"] }],
} as const;
const capability: SessionHostSpawnCapability = {
  routing: true, titleColumns: 30, spawn: async () => { throw new Error("unexpected spawn"); },
  inspectHosts: async () => ({ outcome: "complete", snapshot }),
  messaging: {
    peers: async () => ({ outcome: "partial", ownHostId, peers: [local, peer] }),
    send: async () => { throw new Error("unexpected send"); },
  },
};

test("Pi, Claude and Codex omit nonmatches from both discovery results and retain counts", async () => {
  const tools = new Map<string, (id: string, params: unknown) => Promise<Record<string, unknown>>>();
  const pi = { registerTool(tool: { name: string; execute: Parameters<typeof tools.set>[1] }) { tools.set(tool.name, tool.execute); } };
  publishSessionHostSpawnCapability(capability);
  try {
    registerSessionPeerTools(pi, capability);
    registerSessionHostsTool(pi, capability);
    for (const [name, args, expected] of [
      ["SessionHosts", { platform: "linux", own: false, harness: "claude" }, { hosts: [remote], excludedCount: 2 }],
      ["SessionPeers", { workspace: "docs", own: false, available: false }, { outcome: "partial", peers: [peer], excludedCount: 1 }],
      ["SessionHosts", { arch: "ia32" }, { hosts: [], excludedCount: 3 }],
      ["SessionPeers", { activity: "idle" }, { outcome: "partial", peers: [], excludedCount: 2 }],
    ] as const) {
      const result = await tools.get(name)!("call", args);
      assert.deepEqual(result.structuredContent, expected);
      assert.deepEqual(result.details, expected);
      const text = (result.content as { text: string }[])[0]!.text;
      assert.doesNotMatch(JSON.stringify(result), /excluded["/]|darwin|ownKinds|ownHostId|ownArch|ownResources/);
      assert.ok(!text.includes(ownHostId));
      assert.match(text, /excludedCount/);
      if (name === "SessionPeers") assert.match(text, /PARTIAL/);
      if ("arch" in args || "activity" in args) assert.match(text, /no .*match/i);
      for (const backend of ["claude", "codex"] as const) {
        const signal = new AbortController().signal;
        const run = { signal, isCurrent: () => true };
        const context: NativeMcpLaneContext = {
          rowId: "row", workspace: "/work", conversationId: "conversation", backend, ...run, run,
        };
        const delegate = createNativeSessionToolDelegate({ resolveHost: () => ({ owner: { ...context, run }, capability }) });
        assert.deepEqual(await delegate.callTool(context, { name, arguments: args }), {
          content: result.content, structuredContent: expected, isError: false,
        });
      }
    }
  } finally { revokeSessionHostSpawnCapability(capability); }
});

test("local host filters use the owner's label and distinguish no hosts from no match", () => {
  const localOnly = sessionHostsResult(snapshot, { own: true, hostName: "EXCL" });
  assert.deepEqual(localOnly.structuredContent, {
    ownHostId, ownKinds: ["pi"], ownPlatform: "darwin", ownArch: "x64", ownResources: snapshot.ownResources,
    hosts: [], excludedCount: 2,
  });
  assert.doesNotMatch(JSON.stringify(localOnly.content), /Studio|spawn-id/);
  const empty = sessionHostsResult({ ownKinds: [], hosts: [] }, { own: false });
  assert.deepEqual(empty.structuredContent, { hosts: [], excludedCount: 0 });
  assert.match(JSON.stringify(empty.content), /no hosts to list/i);
});

test("peer filters do not turn an empty or unknown listing into a no-match claim", async () => {
  for (const outcome of ["complete", "partial", "refused", "unavailable"] as const) {
    const definition = sessionPeersToolDefinition({ ...capability, messaging: {
      ...capability.messaging!, peers: async () => ({ outcome, peers: [] }),
    } })!;
    const result = await definition.execute({ sessionName: "example" });
    assert.deepEqual(result.structuredContent, { outcome, peers: [], excludedCount: 0 });
    assert.doesNotMatch(JSON.stringify(result.content), /no .*matched/i);
  }
});
