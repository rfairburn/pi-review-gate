import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decodePeerMessagingFrame,
  encodePeerMessagingResponse,
  validatePeerMessagingResponse,
} from "../src/session-host/network/peer-messaging";
import {
  MAX_STATUS_FRAME_BYTES,
  SessionPeerListAssembler,
  encodeSessionPeerListFrames,
  parsePeerListResult,
} from "../src/session-host/protocol";
import { SessionPeerDirectory, type SessionPeerNetwork } from "../src/session-host/session-peer-directory";
import {
  isLocalSessionPeerListing,
  isSessionPeerListing,
  sessionPeerHostId,
  type LocalSessionPeerListing,
  type SessionPeer,
  type SessionPeerTarget,
} from "../src/session-host/session-peer";
import { sessionPeersToolDefinition } from "../src/session-host/session-peer-tools";
import type { SessionHostSpawnCapability } from "../src/session-host/spawn-capability";

const OWN_HOST_ID = sessionPeerHostId("own-host");
const REMOTE_HOST_ID = sessionPeerHostId("remote-host");

function peer(index = 0): SessionPeer {
  return {
    hostId: index === 0 ? REMOTE_HOST_ID : sessionPeerHostId(`peer-${index}`),
    sessionId: `s_${String(index).padStart(43, "0")}`,
    hostName: "peer-host",
    sessionName: `peer-${index}`,
    harness: "pi",
    model: null,
    workspace: `/work/${"x".repeat(900)}`,
    activity: "idle",
    available: true,
  };
}

function directoryFixture() {
  const rows = [
    { id: "source", label: "source", workspace: "/work", backend: "pi" as const, lifecycle: "alive" as const, hasLiveProcess: true, busy: false },
    { id: "other", label: "other", workspace: "/work", backend: "claude" as const, lifecycle: "alive" as const, hasLiveProcess: true, busy: false },
  ];
  const targets = new Map<string, SessionPeerTarget>(rows.map(row => [row.id, {
    conversationId: `conversation-${row.id}`,
    harness: row.backend,
    available: true,
    current: () => true,
    deliver: async () => "accepted",
  }]));
  const controller = new AbortController();
  let network: SessionPeerNetwork = {
    hostId: OWN_HOST_ID,
    hostName: "own-host",
    signal: controller.signal,
    hosts: () => [],
    destination: () => undefined,
    message: async () => { throw new Error("unexpected network request"); },
  };
  const directory = new SessionPeerDirectory({
    network: () => network,
    rows: () => rows,
    target: id => targets.get(id),
    runId: () => "run",
  });
  return {
    directory,
    controller,
    setNetwork(value: SessionPeerNetwork): void { network = value; },
  };
}

describe("trusted local SessionPeers own-host identity", () => {
  it("distinguishes the local variant from the strict network listing validator", () => {
    const original: LocalSessionPeerListing = { outcome: "complete", peers: [peer()] };
    const local = { ...original, ownHostId: OWN_HOST_ID };
    assert.equal(isSessionPeerListing(original), true);
    assert.equal(isLocalSessionPeerListing(original), true);
    assert.equal(isSessionPeerListing(local), false);
    assert.equal(isLocalSessionPeerListing(local), true);
    assert.equal(isLocalSessionPeerListing({ ...local, ownHostId: "not-a-host-id" }), false);
    assert.equal(isLocalSessionPeerListing({ ...local, extra: true }), false);
    assert.equal(validatePeerMessagingResponse("list", {
      type: "list",
      listing: local,
    }, OWN_HOST_ID), null);
  });

  it("adds the directory network host id to complete and partial local listings only", async () => {
    const { directory, controller, setNetwork } = directoryFixture();
    const client = directory.client("source", () => true);
    const complete = await client.peers();
    assert.equal(complete.outcome, "complete");
    assert.equal(complete.ownHostId, OWN_HOST_ID);

    setNetwork({
      hostId: OWN_HOST_ID,
      hostName: "own-host",
      signal: controller.signal,
      hosts: () => [REMOTE_HOST_ID],
      destination: () => undefined,
      message: async () => ({ type: "list", listing: { outcome: "unavailable", peers: [] } }),
    });
    const partial = await client.peers();
    assert.equal(partial.outcome, "partial");
    assert.equal(partial.ownHostId, OWN_HOST_ID);

    const received = await directory.receive(REMOTE_HOST_ID, { type: "list" }, controller.signal);
    assert.equal(received.type, "list");
    if (received.type !== "list") return;
    assert.equal(Object.hasOwn(received.listing, "ownHostId"), false);
    assert.equal(isSessionPeerListing(received.listing), true);
    const wire = decodePeerMessagingFrame(encodePeerMessagingResponse(7, received));
    assert.ok(wire && wire.type === "response");
    assert.ok(validatePeerMessagingResponse("list", wire.body, OWN_HOST_ID));
  });

  it("carries ownHostId on page zero and preserves it through bounded page assembly", () => {
    const identity = {
      instanceId: "11111111-1111-4111-8111-111111111111",
      generation: "22222222-2222-4222-8222-222222222222",
      token: "a".repeat(64),
      requestId: "33333333-3333-4333-8333-333333333333",
    };
    const listing: LocalSessionPeerListing = {
      outcome: "complete",
      peers: Array.from({ length: 40 }, (_, index) => ({
        ...peer(index), activity: "background", activeTasks: index + 1, activeShells: null,
      })),
      ownHostId: OWN_HOST_ID,
    };
    const frames = encodeSessionPeerListFrames(identity, listing);
    assert.ok(frames.length > 1);
    const pages = frames.map(frame => {
      assert.ok(Buffer.byteLength(frame, "utf8") <= MAX_STATUS_FRAME_BYTES);
      const page = parsePeerListResult(JSON.parse(frame));
      assert.ok(page);
      return page;
    });
    assert.equal(pages[0]!.ownHostId, OWN_HOST_ID);
    assert.ok(pages.slice(1).every(page => !Object.hasOwn(page, "ownHostId")));
    const assembler = new SessionPeerListAssembler(identity.requestId);
    let step: ReturnType<SessionPeerListAssembler["accept"]> = { status: "pending" };
    for (const page of pages) step = assembler.accept(page);
    assert.equal(step.status, "done");
    assert.deepEqual(step.status === "done" ? step.listing : undefined, listing);

    const first = JSON.parse(frames[0]!);
    assert.equal(parsePeerListResult({ ...first, ownHostId: "bad" }), undefined);
    const later = JSON.parse(frames[1]!);
    assert.equal(parsePeerListResult({ ...later, ownHostId: OWN_HOST_ID }), undefined);

    const oldFrames = encodeSessionPeerListFrames(identity, { outcome: "complete", peers: [peer()] });
    assert.equal(Object.hasOwn(JSON.parse(oldFrames[0]!), "ownHostId"), false);
  });

  it("accepts the local variant in the canonical handler without changing tool output", async () => {
    const original = { outcome: "complete", peers: [peer()] } as const;
    const local: LocalSessionPeerListing = { ...original, ownHostId: OWN_HOST_ID };
    for (const listing of [original, local]) {
      const capability: SessionHostSpawnCapability = {
        titleColumns: 30,
        spawn: async () => "started",
        messaging: {
          peers: async () => listing,
          send: async () => "accepted",
        },
      };
      const result = await sessionPeersToolDefinition(capability)!.execute({});
      assert.deepEqual(result.structuredContent, { outcome: "complete", peers: [
        { ...peer(), activity: "unknown", activeTasks: null, activeShells: null },
      ] });
      assert.equal(JSON.stringify(result).includes(OWN_HOST_ID), false);
    }
  });
});
