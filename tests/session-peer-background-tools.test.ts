/**
 * #1343: SessionPeers reports background work. These cases drive the real
 * shared handler through Pi registration and the Claude/Codex lane delegate,
 * plus the real managed review evidence projection, with an in-memory client.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { NativeMcpLaneContext } from "../src/session-host/instances";
import { projectClaudeManagedToolResult } from "../src/session-host/native-review-managed-evidence";
import { createNativeSessionToolDelegate } from "../src/session-host/native-session-tool-delegate";
import { sessionPeerHostId, type SessionPeer } from "../src/session-host/session-peer";
import { registerSessionPeerTools, sessionPeersOutputSchema } from "../src/session-host/session-peer-tools";
import {
  publishSessionHostSpawnCapability,
  revokeSessionHostSpawnCapability,
  type SessionHostSpawnCapability,
} from "../src/session-host/spawn-capability";

const OWN = sessionPeerHostId("own");
const REMOTE = sessionPeerHostId("remote");

function peer(sessionName: string, hostId: string, state: Pick<SessionPeer, "activity"> & Partial<SessionPeer>): SessionPeer {
  return {
    hostId, sessionId: `s_${sessionName.padEnd(43, "_")}`, hostName: "Box", sessionName, harness: "pi",
    model: null, workspace: "/work", available: true, ...state,
  };
}

const PEERS: readonly SessionPeer[] = [
  peer("idle", OWN, { activity: "idle", activeTasks: 0, activeShells: 0 }),
  peer("tasks", OWN, { activity: "background", activeTasks: 2, activeShells: 0 }),
  // One positive count is enough, and background work does not change availability.
  peer("shells", OWN, { activity: "background", activeTasks: null, activeShells: 1, available: false }),
  peer("remote-tasks", REMOTE, { activity: "background", activeTasks: 1, activeShells: 0 }),
  peer("busy", OWN, { activity: "busy", activeTasks: 3, activeShells: 1 }),
  peer("unknown", OWN, { activity: "unknown", activeTasks: 0, activeShells: null }),
  // Rows from a host that predates the counts.
  peer("legacy-idle", OWN, { activity: "idle" }),
  peer("legacy-busy", REMOTE, { activity: "busy" }),
];

interface Listing {
  readonly outcome: string;
  readonly peers: readonly SessionPeer[];
  readonly excludedCount?: number;
}

/** One listing, proved identical on Pi, Claude and Codex, and between its text and structured forms. */
async function list(args: Record<string, unknown>): Promise<Listing> {
  const capability: SessionHostSpawnCapability = {
    titleColumns: 30,
    spawn: async () => { throw new Error("unexpected spawn"); },
    messaging: {
      peers: async () => ({ outcome: "complete", ownHostId: OWN, peers: PEERS }),
      send: async () => { throw new Error("unexpected send"); },
    },
  };
  const tools = new Map<string, (id: string, params: unknown) => Promise<Record<string, unknown>>>();
  publishSessionHostSpawnCapability(capability);
  try {
    registerSessionPeerTools({
      registerTool(tool: { name: string; execute: Parameters<typeof tools.set>[1] }) { tools.set(tool.name, tool.execute); },
    }, capability);
    const result = await tools.get("SessionPeers")!("call", args);
    const listing = result.structuredContent as Listing;
    assert.deepEqual(result.details, listing);
    const text = (result.content as { text: string }[])[0]!.text;
    assert.deepEqual(JSON.parse(text.slice(text.indexOf("{"))), listing);
    for (const backend of ["claude", "codex"] as const) {
      const run = { signal: new AbortController().signal, isCurrent: () => true };
      const context: NativeMcpLaneContext = {
        rowId: "row", workspace: "/work", conversationId: "conversation", backend, ...run, run,
      };
      const delegate = createNativeSessionToolDelegate({ resolveHost: () => ({ owner: { ...context, run }, capability }) });
      assert.deepEqual(await delegate.callTool(context, { name: "SessionPeers", arguments: args }), {
        content: result.content, structuredContent: listing, isError: false,
      }, backend);
    }
    return listing;
  } finally { revokeSessionHostSpawnCapability(capability); }
}

const names = (listing: Listing): string[] => listing.peers.map(entry => entry.sessionName);

describe("SessionPeers background activity (#1343)", () => {
  it("gives every peer both counts and changes only an unconfirmed legacy idle row", async () => {
    const listing = await list({});
    assert.deepEqual(listing, {
      outcome: "complete",
      peers: [
        ...PEERS.slice(0, 6),
        { ...PEERS[6], activity: "unknown", activeTasks: null, activeShells: null },
        { ...PEERS[7], activeTasks: null, activeShells: null },
      ],
    });
  });

  it("combines the background filter with own and available", async () => {
    const own = await list({ activity: "background", own: true });
    assert.deepEqual(own, { outcome: "complete", peers: [PEERS[1], PEERS[2]], excludedCount: 6 });
    assert.deepEqual(names(await list({ activity: "background", own: false })), ["remote-tasks"]);
    assert.deepEqual(names(await list({ activity: "background", own: true, available: true })), ["tasks"]);
    assert.deepEqual(names(await list({ activity: "background", available: false })), ["shells"]);
  });

  it("matches idle only on confirmed zero counts, and keeps busy and unknown apart", async () => {
    assert.deepEqual(names(await list({ activity: "idle" })), ["idle"]);
    assert.deepEqual(names(await list({ activity: "busy" })), ["busy", "legacy-busy"]);
    assert.deepEqual(names(await list({ activity: "unknown" })), ["unknown", "legacy-idle"]);
  });

  it("declares exactly the fields it returns, with nullable counts", async () => {
    const items = (sessionPeersOutputSchema().properties as { peers: { items: {
      required: string[]; properties: Record<string, Record<string, unknown>>;
    } } }).peers.items;
    assert.deepEqual([...items.required].sort(), Object.keys(items.properties).sort());
    for (const entry of (await list({})).peers) assert.deepEqual(Object.keys(entry).sort(), [...items.required].sort());
    for (const name of ["activeTasks", "activeShells"]) {
      assert.deepEqual(items.properties[name]!.type, ["integer", "null"]);
      assert.equal(items.properties[name]!.minimum, 0);
    }
    assert.deepEqual(items.properties.activity!.enum, ["idle", "busy", "background", "unknown"]);
  });
});

describe("SessionPeers background review evidence (#1343)", () => {
  it("keeps activity and counts without labels", async () => {
    const listing = await list({ activity: "background", own: true });
    const projected = projectClaudeManagedToolResult(
      "SessionPeers", { structuredContent: { outcome: listing.outcome, peers: listing.peers } }, false, () => {},
    );
    assert.deepEqual(projected, {
      outcome: "complete",
      peers: listing.peers.map(({ hostId, sessionId, harness, activity, activeTasks, activeShells, available }) =>
        ({ hostId, sessionId, harness, activity, activeTasks, activeShells, available })),
    });
  });

  it("drops a malformed count and marks the evidence incomplete", () => {
    // No label is present, so only the counts can mark the projection incomplete.
    const base = { hostId: OWN, sessionId: PEERS[0]!.sessionId, harness: "pi", activity: "background", available: true };
    const project = (activeTasks: unknown): { peers: unknown; lost: boolean } => {
      let lost = false;
      const projected = projectClaudeManagedToolResult("SessionPeers", {
        structuredContent: { outcome: "complete", peers: [{ ...base, activeTasks, activeShells: 1 }] },
      }, false, () => { lost = true; });
      return { peers: projected!.peers, lost };
    };
    for (const count of [0, 2, null]) {
      assert.deepEqual(project(count), { peers: [{ ...base, activeTasks: count, activeShells: 1 }], lost: false });
    }
    for (const count of [-1, 1.5, "2", "private text"]) {
      assert.deepEqual(project(count), { peers: [{ ...base, activeShells: 1 }], lost: true }, String(count));
    }
  });
});
