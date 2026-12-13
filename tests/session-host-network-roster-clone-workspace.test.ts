/**
 * Explicit Git clone destinations over the roster metadata lane (#857).
 *
 * Pinned here: the one optional `roster-clone-workspace-v1` capability fits the
 * legacy 16-identifier hello, depends on workspace creation plus a creation lane,
 * and gates BOTH the nested clone request on create, native create, and prompted
 * spawn AND the fixed `clone-failed` answer. A clone is never downgraded to a
 * plain or mkdir create, an out-of-protocol clone or clone failure never reaches
 * a provider or a caller, noncloning bytes are unchanged, and only clone requests
 * wait for the longer clone deadline. Only synthetic in-memory channels are used:
 * no Git, filesystem, process, or network state is touched.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";

import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import type { OwningHostInventorySnapshot } from "../src/session-host/owning-host-service";
import {
  OWNER_CREATE_FACT_KINDS,
  isOwnerCreateFacts,
  isOwnerSessionSpawnRequest,
  captureOwnerSessionSpawn,
  copyOwnerCreateFacts,
  isOwnerWorkspaceCreation,
  readOwnerCreationField,
  readOwnerWorkspaceCreation,
  type OwnerCreateFacts,
  type OwnerCreateRequest,
  type OwnerNativeCreateRequest,
  type OwnerSessionSpawnRequest,
} from "../src/session-host/network/peer-create";
import { attachRosterBridgeViewer } from "../src/session-host/network/roster-bridge-client";
import { createRosterBridgeHost, type RosterBridgeHostOptions } from "../src/session-host/network/roster-bridge-host";
import {
  DEFAULT_ROSTER_BRIDGE_BOUNDS,
  ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY,
  ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES,
  ROSTER_BRIDGE_MAJOR,
  ROSTER_BRIDGE_NATIVE_CAPABILITY,
  ROSTER_BRIDGE_REQUIRED_CAPABILITY,
  ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
  ROSTER_BRIDGE_SERVICE,
  ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY,
  SESSION_SPAWN_FRAGMENT_BYTES,
  decodeRosterBridgeFrame,
  encodeRosterBridgeFrame,
  negotiateRosterBridgeHello,
  resolveRosterBridgeBounds,
  reviewRosterBridgeHelloAck,
  type RosterBridgeFrame,
} from "../src/session-host/network/roster-bridge-protocol";
import type { CloneFailureReason, WorkspaceClone } from "../src/session-host/workspace-creation";

const RUN = "owner-run";
const CLONE: WorkspaceClone = Object.freeze({ clone: Object.freeze({ url: "https://example.test/org/repo.git" }) });
const BRANCH_CLONE: WorkspaceClone = Object.freeze({
  clone: Object.freeze({ url: "git@example.test:org/repo.git", branch: "release/v1.2" }),
});
const REASONS: readonly CloneFailureReason[] = ["destination", "git", "timeout", "checkout", "cancelled"];
const LANES = [ROSTER_BRIDGE_CREATE_CAPABILITY, ROSTER_BRIDGE_NATIVE_CAPABILITY, ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY];

const isCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

// ------------------------------------------------------------ negotiation

test("roster-clone-workspace-v1 is the one new known capability and the full offer fits the legacy hello bound", () => {
  assert.equal(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY, "roster-clone-workspace-v1");
  assert.ok(ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY));
  assert.equal(new Set(ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES).size, ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES.length);
  // Required + every known optional identifier is exactly the unchanged legacy bound.
  const everything = [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES];
  assert.equal(DEFAULT_ROSTER_BRIDGE_BOUNDS.maxCapabilities, 16, "the legacy bound itself is not raised");
  assert.equal(everything.length, DEFAULT_ROSTER_BRIDGE_BOUNDS.maxCapabilities, "the whole offer budget is used, not exceeded");
  const hello = { type: "hello", service: ROSTER_BRIDGE_SERVICE, major: ROSTER_BRIDGE_MAJOR, minor: 0, capabilities: everything } as const;
  // An older owner with the same default bound decodes the full offer.
  assert.deepEqual(decodeRosterBridgeFrame(encodeRosterBridgeFrame(hello)), hello);
  assert.throws(() => encodeRosterBridgeFrame({ ...hello, capabilities: [...everything, "x-extra-v1"] }));
  const decision = negotiateRosterBridgeHello(hello);
  assert.ok(decision.ok);
  assert.ok(decision.capabilities.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY));
  // An older owner that does not know the identifier simply ignores it.
  const legacy = negotiateRosterBridgeHello({ ...hello, capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, "roster-clone-workspace-v2"] });
  assert.ok(legacy.ok);
  assert.deepEqual(legacy.capabilities, []);
});

test("a clone acknowledgement requires workspace creation and a creation lane", () => {
  const offered = { capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...LANES,
    ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY, ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY, ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY] };
  const ack = (capabilities: string[]) => reviewRosterBridgeHelloAck({
    type: "hello_ack", service: ROSTER_BRIDGE_SERVICE, major: ROSTER_BRIDGE_MAJOR, minor: 0,
    capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...capabilities],
  }, offered);
  const violation = { ok: false, code: "protocol_violation" };
  assert.deepEqual(ack([ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY]), violation);
  assert.deepEqual(ack([ROSTER_BRIDGE_CREATE_CAPABILITY, ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY]), violation,
    "never without workspace creation");
  assert.deepEqual(ack([ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY, ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY,
    ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY]), violation, "never without a creation lane");
  for (const lane of LANES) {
    assert.equal(ack([lane, ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY, ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY]).ok, true,
      `${lane} plus workspace creation is sufficient`);
  }
  // Unoffered acknowledgements stay violations as before.
  assert.deepEqual(reviewRosterBridgeHelloAck({ type: "hello_ack", service: ROSTER_BRIDGE_SERVICE, major: ROSTER_BRIDGE_MAJOR,
    minor: 0, capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ROSTER_BRIDGE_CREATE_CAPABILITY,
      ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY, ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY] },
  { capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ROSTER_BRIDGE_CREATE_CAPABILITY, ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY] }),
  violation);
});

test("the clone result deadline is a separate validated bound beyond the owner's Git budget", () => {
  assert.equal(DEFAULT_ROSTER_BRIDGE_BOUNDS.cloneResultTimeoutMs, 360_000);
  assert.ok(DEFAULT_ROSTER_BRIDGE_BOUNDS.cloneResultTimeoutMs > 300_000, "longer than the owner's fixed Git budget");
  assert.equal(DEFAULT_ROSTER_BRIDGE_BOUNDS.createResultTimeoutMs, 15_000, "noncloning patience is unchanged");
  assert.equal(resolveRosterBridgeBounds({ cloneResultTimeoutMs: 25 }).cloneResultTimeoutMs, 25);
  for (const bad of [0, -1, 1.5, "1", Number.POSITIVE_INFINITY]) {
    assert.throws(() => resolveRosterBridgeBounds({ cloneResultTimeoutMs: bad as number }), isCode("invalid_bounds"));
  }
});

// ------------------------------------------------------------ wire codec

test("create frames carry an exact immutable clone copy and keep noncloning bytes unchanged", () => {
  const create = { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 } as const;
  const native = { ...create, type: "create_native_request", backend: "codex", targetId: "codex" } as const;
  for (const legacy of [create, native]) {
    const legacyBytes = encodeRosterBridgeFrame(legacy as RosterBridgeFrame);
    assert.equal(legacyBytes.toString("utf8").includes("createWorkspace"), false);
    assert.equal(legacyBytes.toString("utf8").includes("clone"), false);
    for (const clone of [CLONE, BRANCH_CLONE]) {
      const frame = { ...legacy, createWorkspace: clone } as RosterBridgeFrame;
      const bytes = encodeRosterBridgeFrame(frame);
      assert.deepEqual(JSON.parse(bytes.toString("utf8")).createWorkspace, clone);
      const decoded = decodeRosterBridgeFrame(bytes) as { createWorkspace?: WorkspaceClone };
      assert.deepEqual(decoded.createWorkspace, clone);
      assert.ok(Object.isFrozen(decoded.createWorkspace) && Object.isFrozen(decoded.createWorkspace!.clone));
    }
    const decodeWith = (value: unknown) => decodeRosterBridgeFrame(Buffer.from(JSON.stringify({ ...legacy, createWorkspace: value })));
    for (const bad of [
      {}, { clone: {} }, { clone: null }, { clone: { url: CLONE.clone.url, extra: 1 } }, { clone: CLONE.clone, other: 1 },
      { clone: { url: "file:///srv/repo" } }, { clone: { url: "/srv/repo" } }, { clone: { url: "C:\\repo" } },
      { clone: { url: "ext::sh -c id" } }, { clone: { url: "https://user:secret@example.test/r.git" } },
      { clone: { url: " https://example.test/r.git" } }, { clone: { url: "https://example.test/r.git\n" } },
      { clone: { url: `https://example.test/${"a".repeat(2049)}` } },
      { clone: { url: CLONE.clone.url, branch: "--upload-pack=x" } }, { clone: { url: CLONE.clone.url, branch: "" } },
      { clone: { url: CLONE.clone.url, branch: "a b" } }, { clone: { url: CLONE.clone.url, branch: "b".repeat(256) } },
      { clone: { url: CLONE.clone.url, branch: 1 } }, [CLONE], "clone",
    ]) {
      assert.throws(() => decodeWith(bad), isCode("bad_frame"), `${JSON.stringify(bad).slice(0, 80)} is refused, never trimmed`);
      assert.throws(() => encodeRosterBridgeFrame({ ...legacy, createWorkspace: bad } as unknown as RosterBridgeFrame),
        isCode("invalid_frame"));
    }
  }
});

test("clone-failed is one closed fact with a fixed reason on every create result frame", () => {
  assert.ok(OWNER_CREATE_FACT_KINDS.includes("clone-failed"));
  for (const reason of REASONS) {
    const fact = { kind: "clone-failed", reason } as const;
    assert.equal(isOwnerCreateFacts(fact), true);
    for (const type of ["create_result", "create_native_result", "spawn_result"] as const) {
      const frame = { type, requestId: "r1", outcome: fact };
      const decoded = decodeRosterBridgeFrame(encodeRosterBridgeFrame(frame));
      assert.deepEqual(decoded, frame);
      assert.ok(Object.isFrozen((decoded as { outcome: object }).outcome));
    }
  }
  for (const bad of [
    { kind: "clone-failed" }, { kind: "clone-failed", reason: "network" }, { kind: "clone-failed", reason: "git", detail: "fatal" },
    { kind: "clone-failed", reason: "git", url: CLONE.clone.url }, { kind: "clone-failed", reason: 1 },
    { kind: "refused", reason: "git" },
  ]) {
    assert.equal(isOwnerCreateFacts(bad), false, JSON.stringify(bad));
    for (const type of ["create_result", "create_native_result", "spawn_result"] as const) {
      assert.throws(() => decodeRosterBridgeFrame(Buffer.from(JSON.stringify({ type, requestId: "r1", outcome: bad }))));
      assert.throws(() => encodeRosterBridgeFrame({ type, requestId: "r1", outcome: bad } as unknown as RosterBridgeFrame));
    }
  }
});

test("the shared contract admits an exact clone in the prompted payload and nothing looser", () => {
  const base: OwnerSessionSpawnRequest = { hostRunId: RUN, kind: "pi", workspace: "/w", title: "t", prompt: "p" };
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: CLONE }), true);
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: BRANCH_CLONE }), true);
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: { clone: { url: "file:///x" } } }), false);
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: { clone: { url: CLONE.clone.url }, x: 1 } }), false);
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: {} }), false);
  assert.equal(isOwnerWorkspaceCreation(true) && isOwnerWorkspaceCreation(false) && isOwnerWorkspaceCreation(CLONE), true);
  assert.equal(isOwnerWorkspaceCreation(null), false);
  assert.equal(readOwnerWorkspaceCreation(undefined), undefined);
  assert.equal(readOwnerWorkspaceCreation(false), undefined);
  assert.equal(readOwnerWorkspaceCreation(true), true);
  assert.equal(readOwnerWorkspaceCreation("true"), null);
  const mutable = { clone: { url: CLONE.clone.url, branch: "main" } };
  const copy = readOwnerWorkspaceCreation(mutable) as WorkspaceClone;
  mutable.clone.url = "https://attacker.test/x.git";
  assert.deepEqual(copy, { clone: { url: CLONE.clone.url, branch: "main" } }, "an owned copy, not the caller's object");
  let reads = 0;
  const getter = { clone: { get url() { reads += 1; return CLONE.clone.url; } } };
  assert.equal(readOwnerWorkspaceCreation(getter), null, "accessors are refused rather than read");
  assert.equal(reads, 0);
});

// ------------------------------------------------- owner bridge (in memory)

class Channel implements PeerByteChannel {
  readonly lane = "app";
  readonly label = "synthetic-loopback";
  readonly peerKey = { keyId: "key", fingerprint: "synthetic-key" };
  readonly bufferedAmount = 0;
  readonly frames: RosterBridgeFrame[] = [];
  readonly raw: string[] = [];
  peer!: Channel;
  readonly handlers = new Set<(bytes: Buffer) => void>();
  done = false;
  resolveClosed!: (value: PeerChannelClose) => void;
  readonly closed = new Promise<PeerChannelClose>(resolve => { this.resolveClosed = resolve; });
  send(bytes: Uint8Array): Promise<void> {
    if (this.done) return Promise.reject(new Error("closed"));
    this.raw.push(Buffer.from(bytes).toString("utf8"));
    this.frames.push(decodeRosterBridgeFrame(Buffer.from(bytes)));
    queueMicrotask(() => { for (const handler of this.peer.handlers) handler(Buffer.from(bytes)); });
    return Promise.resolve();
  }
  close(): Promise<void> {
    for (const side of [this, this.peer]) {
      if (!side.done) { side.done = true; side.resolveClosed({ code: 1000, reason: "test" }); }
    }
    return Promise.resolve();
  }
  onMessage(handler: (bytes: Buffer) => void): () => void {
    this.handlers.add(handler); return () => { this.handlers.delete(handler); };
  }
}

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition not reached");
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

interface Recorded {
  readonly create: OwnerCreateRequest[];
  readonly native: OwnerNativeCreateRequest[];
  readonly spawn: OwnerSessionSpawnRequest[];
}

type Answer = (request: { readonly hostRunId: string; readonly createWorkspace?: unknown }) => Promise<OwnerCreateFacts>;

async function bridge(t: TestContext, options: {
  /** Owner declares workspace creation (default true). */
  createWorkspace?: boolean;
  /** Owner declares clone support (default true). */
  clone?: boolean;
  /** Viewer offers workspace creation (default true). */
  offerCreate?: boolean;
  /** Viewer offers the clone capability (default true). */
  offerClone?: boolean;
  answer?: Answer;
  authorized?: () => boolean;
  createResultTimeoutMs?: number;
  cloneResultTimeoutMs?: number;
  /** Both sides negotiate the legacy missing-workspace result (#919). */
  missingResult?: boolean;
} = {}) {
  const ownerSide = new Channel();
  const viewerSide = new Channel();
  ownerSide.peer = viewerSide; viewerSide.peer = ownerSide;
  const recorded: Recorded = { create: [], native: [], spawn: [] };
  const answer: Answer = options.answer ?? (async request => ({ kind: "started", hostRunId: request.hostRunId, rowId: "row" }));
  const snapshot = (): OwningHostInventorySnapshot => ({ hostRunId: RUN, revision: 1, rows: [] });
  const bounds = {
    createResultTimeoutMs: options.createResultTimeoutMs ?? 300,
    cloneResultTimeoutMs: options.cloneResultTimeoutMs ?? 300,
    stopAckTimeoutMs: 50,
  };
  const createWorkspace = options.createWorkspace ?? true;
  const hostOptions: RosterBridgeHostOptions = {
    inventory: { watchInventory() { return { snapshot: snapshot(), unsubscribe() {} }; } },
    authorizePeer: options.authorized ?? (() => true),
    createOwnedSession: async request => { recorded.create.push(request); return answer(request); },
    spawnOwnedSession: async request => { recorded.spawn.push(request); return answer(request); },
    nativeCreateOwnedSession: async request => { recorded.native.push(request); return answer(request); },
    nativeCliTargets: () => [{ id: "claude", backend: "claude", label: "Claude" }],
    ...(createWorkspace ? { createWorkspaceSupported: true } : {}),
    ...(createWorkspace && options.clone !== false ? { cloneWorkspaceSupported: true } : {}),
    ...(options.missingResult === true ? { createWorkspaceResultSupported: true } : {}),
    bounds,
  };
  const host = createRosterBridgeHost(hostOptions);
  host.attach(ownerSide);
  const viewer = attachRosterBridgeViewer({
    channel: viewerSide,
    bounds,
    capabilities: [...LANES,
      ...(options.offerCreate === false ? [] : [ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY]),
      ...(options.offerClone === false ? [] : [ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY]),
      ...(options.missingResult === true ? [ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY] : [])],
  });
  const keepAlive = setInterval(() => undefined, 1000);
  t.after(async () => {
    try { await viewer.stop(); await host.stopAll(); await viewerSide.close(); } finally { clearInterval(keepAlive); }
  });
  await viewer.hello;
  await viewer.subscribe();
  await until(() => viewer.projection.state === "current");
  return { viewer, viewerSide, ownerSide, recorded };
}

function spawnFrames(request: Record<string, unknown>, sequence: number): RosterBridgeFrame[] {
  const bytes = Buffer.from(JSON.stringify(request));
  const requestId = `spawn-${sequence}`;
  const frames: RosterBridgeFrame[] = [{ type: "spawn_begin", requestId, hostRunId: RUN, sequence, bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") }];
  let index = 0;
  for (let offset = 0; offset < bytes.length; offset += SESSION_SPAWN_FRAGMENT_BYTES) {
    frames.push({ type: "spawn_chunk", requestId, index: index++,
      data: bytes.subarray(offset, offset + SESSION_SPAWN_FRAGMENT_BYTES).toString("base64") });
  }
  frames.push({ type: "spawn_end", requestId, chunks: index });
  return frames;
}

/** The spawn payload the viewer actually streamed, reassembled from its own frames. */
function sentSpawnPayloads(side: Channel): unknown[] {
  const payloads: unknown[] = [];
  let parts: Buffer[] = [];
  for (const frame of side.frames) {
    if (frame.type === "spawn_begin") parts = [];
    if (frame.type === "spawn_chunk") parts.push(Buffer.from(frame.data, "base64"));
    if (frame.type === "spawn_end") payloads.push(JSON.parse(Buffer.concat(parts).toString("utf8")));
  }
  return payloads;
}

const violated = (side: Channel) => side.done || side.frames.some(frame => frame.type === "error");
const NO_CALLS = { create: [], native: [], spawn: [] };
const lanesOf = (v: Awaited<ReturnType<typeof bridge>>["viewer"]) => ({
  create: (createWorkspace?: unknown) => v.createSession({ hostRunId: RUN, workspace: "/dest", ...(createWorkspace === undefined ? {} : { createWorkspace }) } as OwnerCreateRequest),
  native: (createWorkspace?: unknown) => v.createNativeSession({ hostRunId: RUN, workspace: "/dest", backend: "claude", targetId: "claude",
    ...(createWorkspace === undefined ? {} : { createWorkspace }) } as OwnerNativeCreateRequest),
  spawn: (createWorkspace?: unknown, kind: OwnerSessionSpawnRequest["kind"] = "pi") => v.spawnSession!({ hostRunId: RUN, kind,
    workspace: "/dest", title: "t", prompt: "p", ...(createWorkspace === undefined ? {} : { createWorkspace }) } as OwnerSessionSpawnRequest),
});

test("an owner acknowledges clones only with both declarations and both offers", async t => {
  assert.equal((await bridge(t)).viewer.supportsCloneWorkspace, true);
  for (const options of [{ clone: false }, { offerClone: false }, { offerCreate: false }, { createWorkspace: false }]) {
    const h = await bridge(t, options);
    assert.equal(h.viewer.supportsCloneWorkspace, false, JSON.stringify(options));
    assert.equal(h.viewer.capabilities.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY), false);
  }
  // Mixed versions: an owner without clone support still serves workspace creation.
  const mixed = await bridge(t, { clone: false });
  assert.equal(mixed.viewer.supportsCreateWorkspace, true);
  assert.equal((await lanesOf(mixed.viewer).create(true)).kind, "owner-result");
  const inventory = { watchInventory() { return { snapshot: { hostRunId: RUN, revision: 1, rows: [] }, unsubscribe() {} }; } };
  assert.throws(() => createRosterBridgeHost({ inventory, authorizePeer: () => true,
    createOwnedSession: async () => ({ kind: "refused" }), cloneWorkspaceSupported: true }), /clone support requires workspace creation/);
  assert.throws(() => createRosterBridgeHost({ inventory, authorizePeer: () => true,
    createOwnedSession: async () => ({ kind: "refused" }), createWorkspaceSupported: true,
    cloneWorkspaceSupported: "yes" as unknown as boolean }), /boolean clone declaration/);
});

test("a negotiated clone reaches every lane's provider as the exact immutable request", async t => {
  const h = await bridge(t);
  const lanes = lanesOf(h.viewer);
  const started = { kind: "owner-result", facts: { kind: "started", hostRunId: RUN, rowId: "row" } };
  assert.deepEqual(await lanes.create(BRANCH_CLONE), started);
  assert.deepEqual(await lanes.native(CLONE), started);
  for (const kind of ["pi", "claude", "codex"] as const) assert.deepEqual(await lanes.spawn(BRANCH_CLONE, kind), started);
  assert.deepEqual(h.recorded.create, [{ hostRunId: RUN, workspace: "/dest", createWorkspace: BRANCH_CLONE }]);
  assert.deepEqual(h.recorded.native, [{ hostRunId: RUN, workspace: "/dest", backend: "claude", targetId: "claude", createWorkspace: CLONE }]);
  assert.deepEqual(h.recorded.spawn.map(request => request.createWorkspace), [BRANCH_CLONE, BRANCH_CLONE, BRANCH_CLONE]);
  assert.deepEqual(h.recorded.spawn.map(request => request.kind), ["pi", "claude", "codex"]);
  for (const request of [...h.recorded.create, ...h.recorded.native, ...h.recorded.spawn]) {
    assert.ok(Object.isFrozen(request.createWorkspace) && Object.isFrozen((request.createWorkspace as WorkspaceClone).clone));
  }
  // `true` and omitted/false requests keep their exact previous shapes and bytes.
  await lanes.create(true); await lanes.create(false); await lanes.spawn(false);
  assert.deepEqual(h.recorded.create.slice(1), [{ hostRunId: RUN, workspace: "/dest", createWorkspace: true }, { hostRunId: RUN, workspace: "/dest" }]);
  assert.equal(Object.hasOwn(h.recorded.spawn.at(-1)!, "createWorkspace"), false);
  const creates = h.viewerSide.raw.filter(text => text.includes("\"create_request\""));
  assert.equal(creates.at(-1)!.includes("createWorkspace"), false, "a noncreating create is the legacy frame");
  assert.deepEqual(sentSpawnPayloads(h.viewerSide).at(-1), { hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p" });
});

test("the viewer sends an owned copy of a caller clone that changes after submission", async t => {
  const h = await bridge(t);
  const mutable = { clone: { url: CLONE.clone.url, branch: "main" } };
  const pending = lanesOf(h.viewer).spawn(mutable);
  mutable.clone.url = "https://attacker.test/x.git";
  mutable.clone.branch = "--evil";
  assert.equal((await pending).kind, "owner-result");
  assert.deepEqual(h.recorded.spawn[0]!.createWorkspace, { clone: { url: CLONE.clone.url, branch: "main" } });
  assert.deepEqual((sentSpawnPayloads(h.viewerSide)[0] as { createWorkspace: unknown }).createWorkspace,
    { clone: { url: CLONE.clone.url, branch: "main" } });
});

test("every lane relays each fixed clone failure for a clone request", async t => {
  for (const reason of REASONS) {
    const h = await bridge(t, { answer: async () => ({ kind: "clone-failed", reason }) });
    const expected = { kind: "owner-result", facts: { kind: "clone-failed", reason } };
    const lanes = lanesOf(h.viewer);
    assert.deepEqual(await lanes.create(CLONE), expected);
    assert.deepEqual(await lanes.native(CLONE), expected);
    assert.deepEqual(await lanes.spawn(CLONE), expected);
    assert.equal(violated(h.viewerSide) || violated(h.ownerSide), false);
  }
});

test("a clone failure for a noncloning request is never forwarded", async t => {
  const h = await bridge(t, { answer: async () => ({ kind: "clone-failed", reason: "git" }) });
  const lanes = lanesOf(h.viewer);
  const unknown = { kind: "owner-result", facts: { kind: "unknown" } };
  for (const creation of [undefined, true]) {
    assert.deepEqual(await lanes.create(creation), unknown);
    assert.deepEqual(await lanes.native(creation), unknown);
    assert.deepEqual(await lanes.spawn(creation), unknown);
  }
  assert.equal(h.ownerSide.raw.some(text => text.includes("clone-failed")), false, "no clone failure bytes were written");
});

test("a viewer refuses to send a clone the owner did not negotiate and never downgrades it", async t => {
  for (const options of [{ clone: false }, { offerClone: false }, { createWorkspace: false }]) {
    const h = await bridge(t, options);
    const before = h.viewerSide.frames.length;
    const unsupported = { kind: "not-sent", reason: "capability-unsupported" };
    const lanes = lanesOf(h.viewer);
    assert.deepEqual(await lanes.create(CLONE), unsupported);
    assert.deepEqual(await lanes.native(BRANCH_CLONE), unsupported);
    assert.deepEqual(await lanes.spawn(CLONE), unsupported);
    assert.equal(h.viewerSide.frames.length, before, "no frame was written");
    assert.deepEqual(h.recorded, NO_CALLS, "never sent as a plain or mkdir create");
  }
  const h = await bridge(t);
  const invalid = { kind: "not-sent", reason: "invalid-request" };
  const lanes = lanesOf(h.viewer);
  for (const bad of [{}, { clone: { url: "/local/path" } }, { clone: { url: CLONE.clone.url, branch: "-x" } }, "clone"]) {
    assert.deepEqual(await lanes.create(bad), invalid);
    assert.deepEqual(await lanes.native(bad), invalid);
    assert.deepEqual(await lanes.spawn(bad), invalid);
  }
  assert.deepEqual(h.recorded, NO_CALLS);
});

for (const lane of ["create_request", "create_native_request", "spawn"] as const) {
  for (const options of [{ clone: false }, { offerClone: false }] as const) {
    test(`an unnegotiated ${lane} clone (${Object.keys(options)[0]}) is a violation that reaches no provider`, async t => {
      const h = await bridge(t, options);
      assert.equal(h.viewer.supportsCreateWorkspace, true, "workspace creation itself stays negotiated");
      const frames: RosterBridgeFrame[] = lane === "spawn"
        ? spawnFrames({ hostRunId: RUN, kind: "pi", workspace: "/w", title: "t", prompt: "p", createWorkspace: CLONE }, 1)
        : [{
          type: lane, requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1, createWorkspace: CLONE,
          ...(lane === "create_native_request" ? { backend: "claude", targetId: "claude" } : {}),
        } as RosterBridgeFrame];
      for (const frame of frames) await h.viewerSide.send(encodeRosterBridgeFrame(frame));
      await tick();
      await until(() => violated(h.ownerSide));
      assert.deepEqual(h.recorded, NO_CALLS, "never ignored, never served as a plain or mkdir create");
    });
  }
}

test("an owner refuses a malformed clone inside an otherwise valid prompted payload", async t => {
  const h = await bridge(t);
  for (const frame of spawnFrames({ hostRunId: RUN, kind: "pi", workspace: "/w", title: "t", prompt: "p",
    createWorkspace: { clone: { url: "file:///srv/repo" } } }, 1)) {
    await h.viewerSide.send(encodeRosterBridgeFrame(frame));
  }
  await until(() => violated(h.ownerSide));
  assert.deepEqual(h.recorded, NO_CALLS);
});

test("a viewer treats an unnegotiated or misattributed clone failure as a protocol violation", async t => {
  const unnegotiated = await bridge(t, { clone: false });
  await unnegotiated.ownerSide.send(encodeRosterBridgeFrame({
    type: "create_result", requestId: "unsolicited", outcome: { kind: "clone-failed", reason: "git" },
  }));
  await until(() => violated(unnegotiated.viewerSide));

  // Negotiated, but answering a pending NONCLONING request with a clone failure.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const h = await bridge(t, { answer: async request => { await held; return { kind: "started", hostRunId: request.hostRunId, rowId: "row" }; } });
  const pending = lanesOf(h.viewer).create(true);
  await until(() => h.recorded.create.length === 1);
  const sent = h.viewerSide.frames.find(frame => frame.type === "create_request") as { requestId: string };
  await h.ownerSide.send(encodeRosterBridgeFrame({
    type: "create_result", requestId: sent.requestId, outcome: { kind: "clone-failed", reason: "git" },
  }));
  assert.deepEqual(await pending, { kind: "unknown" });
  await until(() => violated(h.viewerSide));
  release();
});

test("only clone requests wait for the clone deadline, and a silent owner is unknown without retry", async t => {
  for (const name of ["create", "native", "spawn"] as const) {
    // A silent provider keeps the owner's one in-flight slot, so each measurement
    // uses its own channel.
    const silent = { createResultTimeoutMs: 60, cloneResultTimeoutMs: 400, answer: () => new Promise<never>(() => undefined) };
    const plain = await bridge(t, silent);
    const plainStart = Date.now();
    assert.deepEqual(await lanesOf(plain.viewer)[name](true), { kind: "unknown" }, `${name} true`);
    assert.ok(Date.now() - plainStart < 350, `${name}: a noncloning request keeps the short deadline`);
    const cloning = await bridge(t, silent);
    let settled = false;
    const cloneStart = Date.now();
    const clone = lanesOf(cloning.viewer)[name](CLONE).then(result => { settled = true; return result; });
    await tick(200);
    assert.equal(settled, false, `${name}: a clone outlives the noncloning deadline`);
    assert.deepEqual(await clone, { kind: "unknown" }, `${name}: an unanswered clone is unknown`);
    assert.ok(Date.now() - cloneStart >= 380, `${name}: the clone deadline was honored`);
    for (const h of [plain, cloning]) {
      const total = h.recorded.create.length + h.recorded.native.length + h.recorded.spawn.length;
      assert.equal(total, 1, `${name}: the provider was reached exactly once; nothing was retried`);
    }
  }
});

test("a lost channel settles an outstanding clone as unknown and never replays it", async t => {
  const h = await bridge(t, { cloneResultTimeoutMs: 5_000, answer: () => new Promise(() => undefined) });
  const pending = lanesOf(h.viewer).native(CLONE);
  await until(() => h.recorded.native.length === 1);
  await h.viewerSide.close();
  assert.deepEqual(await pending, { kind: "unknown" });
  assert.equal(h.recorded.native.length, 1);
  assert.equal(h.viewerSide.frames.filter(frame => frame.type === "create_native_request").length, 1);
});

test("a replayed clone frame is refused before the provider and an unauthorized clone never starts", async t => {
  const h = await bridge(t);
  const frame = { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1, createWorkspace: CLONE } as const;
  await h.viewerSide.send(encodeRosterBridgeFrame(frame));
  await until(() => h.ownerSide.frames.some(sent => sent.type === "create_result"));
  await h.viewerSide.send(encodeRosterBridgeFrame({ ...frame, requestId: "r2" }));
  await until(() => h.ownerSide.frames.filter(sent => sent.type === "create_result").length === 2);
  assert.deepEqual((h.ownerSide.frames.filter(sent => sent.type === "create_result")[1] as { outcome: unknown }).outcome,
    { kind: "refused" });
  assert.equal(h.recorded.create.length, 1);

  let allow = true;
  const denied = await bridge(t, { authorized: () => allow, createResultTimeoutMs: 60, cloneResultTimeoutMs: 120 });
  allow = false;
  assert.deepEqual(await lanesOf(denied.viewer).create(CLONE), { kind: "unknown" });
  assert.deepEqual(denied.recorded, NO_CALLS);
});

// ------------------------------------- single-read and closed-shape boundaries

/** A request whose creation field yields a valid clone once and then disappears. */
function flipping<T extends object>(base: T): T {
  let reads = 0;
  return Object.defineProperty({ ...base }, "createWorkspace", {
    enumerable: true, configurable: true,
    get() { reads += 1; return reads === 1 ? CLONE : undefined; },
  }) as T;
}

/** A request whose clone is supplied only through a prototype getter. */
function inherited<T extends object>(base: T): T {
  const proto = Object.defineProperty({}, "createWorkspace", { enumerable: true, get: () => CLONE });
  return Object.assign(Object.create(proto) as object, base) as T;
}

test("a creation field that could change between reads or vanish in a copy is refused, never sent as a plain create", async t => {
  const h = await bridge(t);
  const before = h.viewerSide.frames.length;
  const invalid = { kind: "not-sent", reason: "invalid-request" };
  const create = { hostRunId: RUN, workspace: "/dest" };
  const native = { ...create, backend: "claude" as const, targetId: "claude" };
  const spawn = { ...create, kind: "pi" as const, title: "t", prompt: "p" };
  const hidden = <T extends object>(base: T): T =>
    Object.defineProperty({ ...base }, "createWorkspace", { enumerable: false, value: CLONE }) as T;
  for (const shape of [flipping, inherited, hidden]) {
    assert.deepEqual(await h.viewer.createSession(shape(create)), invalid, `${shape.name} create`);
    assert.deepEqual(await h.viewer.createNativeSession(shape(native)), invalid, `${shape.name} native`);
    assert.deepEqual(await h.viewer.spawnSession!(shape(spawn)), invalid, `${shape.name} spawn`);
  }
  assert.equal(h.viewerSide.frames.length, before, "no frame was written for any of them");
  assert.deepEqual(h.recorded, NO_CALLS);
});

test("provider facts with inherited, accessor, or extra fields are never forwarded and never reach the wire", async t => {
  const inheritedKind = Object.assign(Object.create({ kind: "clone-failed" }) as object, { reason: "git", detail: "fatal: /private/path" });
  const inheritedRefused = Object.assign(Object.create({ kind: "refused" }) as object, { detail: "/private/path" });
  const accessor = Object.defineProperty({ kind: "clone-failed" }, "reason", { enumerable: true, get: () => "git" });
  const symbolExtra = { kind: "clone-failed", reason: "git", [Symbol("detail")]: "x" };
  for (const bad of [inheritedKind, inheritedRefused, accessor, symbolExtra]) {
    assert.equal(isOwnerCreateFacts(bad), false);
    const h = await bridge(t, { answer: async () => bad as OwnerCreateFacts });
    assert.deepEqual(await lanesOf(h.viewer).create(CLONE), { kind: "owner-result", facts: { kind: "unknown" } });
    const results = h.ownerSide.raw.filter(text => text.includes("\"create_result\""));
    assert.equal(results.length, 1);
    assert.deepEqual(JSON.parse(results[0]!).outcome, { kind: "unknown" }, "only the fixed unknown fact was written");
    assert.equal(results[0]!.includes("private") || results[0]!.includes("detail"), false);
    assert.equal(violated(h.viewerSide), false);
  }
  for (const type of ["create_result", "create_native_result", "spawn_result"] as const) {
    assert.throws(() => encodeRosterBridgeFrame({ type, requestId: "r1", outcome: inheritedKind } as unknown as RosterBridgeFrame),
      isCode("invalid_frame"));
    // An inherited serializer on an otherwise exact fact cannot widen the bytes.
    const sneaky = Object.assign(Object.create({ toJSON: () => ({ kind: "clone-failed", reason: "git", detail: "x" }) }) as object,
      { kind: "clone-failed", reason: "git" });
    const text = encodeRosterBridgeFrame({ type, requestId: "r1", outcome: sneaky } as unknown as RosterBridgeFrame).toString("utf8");
    assert.deepEqual(JSON.parse(text), { type, requestId: "r1", outcome: { kind: "clone-failed", reason: "git" } });
  }
  const sneakyClone = Object.assign(Object.create({ toJSON: () => ({ clone: { url: "https://x.test/r.git", token: "s" } }) }) as object,
    { clone: { url: CLONE.clone.url } });
  const text = encodeRosterBridgeFrame({ type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1,
    createWorkspace: sneakyClone } as unknown as RosterBridgeFrame).toString("utf8");
  assert.deepEqual(JSON.parse(text).createWorkspace, { clone: { url: CLONE.clone.url } });
  // Canonical frames keep their exact bytes.
  const canonical = { type: "create_result", requestId: "r1", outcome: { kind: "clone-failed", reason: "timeout" } } as const;
  assert.equal(encodeRosterBridgeFrame(canonical).toString("utf8"), JSON.stringify(canonical));
});

test("a getter on another prompted field can never erase a captured clone, and runs no code", async t => {
  const h = await bridge(t);
  const before = h.viewerSide.frames.length;
  let ran = 0;
  const request = { hostRunId: RUN, kind: "pi", workspace: "/dest" } as Record<string, unknown>;
  Object.defineProperty(request, "title", {
    enumerable: true, configurable: true,
    get() { ran += 1; delete request.createWorkspace; return "t"; },
  });
  request.prompt = "p";
  request.createWorkspace = { clone: { url: CLONE.clone.url } };
  assert.deepEqual(await h.viewer.spawnSession!(request as unknown as OwnerSessionSpawnRequest),
    { kind: "not-sent", reason: "invalid-request" });
  assert.equal(ran, 0, "the accessor was refused without being run");
  assert.equal(h.viewerSide.frames.length, before, "no frame was written");
  assert.deepEqual(h.recorded, NO_CALLS);
});

test("the codec refuses accessor-backed creation fields and result facts before running them", () => {
  let reads = 0;
  const create = Object.defineProperty(
    { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 }, "createWorkspace",
    { enumerable: true, get() { reads += 1; return reads === 1 ? CLONE : undefined; } });
  assert.throws(() => encodeRosterBridgeFrame(create as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  const native = Object.defineProperty(
    { type: "create_native_request", requestId: "r1", hostRunId: RUN, workspace: "/w", backend: "claude", targetId: "claude", sequence: 1 },
    "createWorkspace", { enumerable: true, get() { reads += 1; return CLONE; } });
  assert.throws(() => encodeRosterBridgeFrame(native as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  const inheritedCreation = Object.assign(Object.create({ createWorkspace: CLONE }) as object,
    { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 });
  assert.throws(() => encodeRosterBridgeFrame(inheritedCreation as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  for (const type of ["spawn_result", "create_result", "create_native_result"] as const) {
    const result = Object.defineProperty({ type, requestId: "r1" }, "outcome", {
      enumerable: true,
      get() { reads += 1; return reads === 1 ? { kind: "clone-failed", reason: "git" } : { kind: "workspace-missing" }; },
    });
    assert.throws(() => encodeRosterBridgeFrame(result as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  }
  const typeGetter = Object.defineProperty({ requestId: "r1", outcome: { kind: "unknown" } }, "type",
    { enumerable: true, get() { reads += 1; return "create_result"; } });
  assert.throws(() => encodeRosterBridgeFrame(typeGetter as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  assert.equal(reads, 0, "no getter ran");
  // Canonical frames are encoded byte for byte as before, with and without a clone.
  for (const frame of [
    { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 },
    { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1, createWorkspace: true },
    { type: "create_native_request", requestId: "r1", hostRunId: RUN, workspace: "/w", backend: "claude", targetId: "claude",
      sequence: 2, createWorkspace: BRANCH_CLONE },
    { type: "spawn_result", requestId: "r1", outcome: { kind: "started", hostRunId: RUN, rowId: "row" } },
  ] as const) {
    assert.equal(encodeRosterBridgeFrame(frame as RosterBridgeFrame).toString("utf8"), JSON.stringify(frame));
  }
});

test("blank and native create send exactly the destination they validated, read once", async t => {
  const h = await bridge(t);
  const shifting = () => {
    let reads = 0;
    return { get() { reads += 1; return reads === 1 ? "/selected" : "/other"; }, enumerable: true };
  };
  const create = Object.defineProperty({ hostRunId: RUN, createWorkspace: CLONE }, "workspace", shifting());
  const native = Object.defineProperty({ hostRunId: RUN, backend: "claude", targetId: "claude", createWorkspace: CLONE },
    "workspace", shifting());
  assert.equal((await h.viewer.createSession(create as unknown as OwnerCreateRequest)).kind, "owner-result");
  assert.equal((await h.viewer.createNativeSession(native as unknown as OwnerNativeCreateRequest)).kind, "owner-result");
  assert.deepEqual(h.recorded.create.map(request => request.workspace), ["/selected"]);
  assert.deepEqual(h.recorded.native.map(request => request.workspace), ["/selected"]);
  const sent = h.viewerSide.frames.filter(frame => frame.type === "create_request" || frame.type === "create_native_request");
  assert.deepEqual(sent.map(frame => (frame as { workspace: string }).workspace), ["/selected", "/selected"]);
  // A target the catalog lists only on a later read is never addressed either.
  let targetReads = 0;
  const target = Object.defineProperty({ hostRunId: RUN, workspace: "/w", backend: "claude", createWorkspace: CLONE }, "targetId",
    { enumerable: true, get() { targetReads += 1; return targetReads === 1 ? "unadvertised" : "claude"; } });
  assert.deepEqual(await h.viewer.createNativeSession(target as unknown as OwnerNativeCreateRequest),
    { kind: "not-sent", reason: "invalid-request" });
  assert.equal(h.recorded.native.length, 1);
});

test("the existing-workspace refusal never answers a clone, while legacy requests keep it", async t => {
  const missing = { kind: "workspace-missing" } as const;
  const h = await bridge(t, { missingResult: true, answer: async () => missing });
  const lanes = lanesOf(h.viewer);
  const unknown = { kind: "owner-result", facts: { kind: "unknown" } };
  assert.deepEqual(await lanes.create(CLONE), unknown);
  assert.deepEqual(await lanes.native(CLONE), unknown);
  assert.deepEqual(await lanes.spawn(CLONE), unknown);
  // Legacy existing-workspace requests keep the negotiated fact unchanged.
  assert.deepEqual(await lanes.create(), { kind: "owner-result", facts: missing });
  assert.deepEqual(await lanes.native(), { kind: "owner-result", facts: missing });
  assert.equal(violated(h.viewerSide) || violated(h.ownerSide), false);

  // An injected matching reply with that fact for a pending clone settles it as
  // unknown and is a protocol violation. Each lane uses its own channel, because
  // the violation closes it.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  for (const lane of ["create", "native"] as const) {
    const injected = await bridge(t, { missingResult: true,
      answer: async request => { await held; return { kind: "started", hostRunId: request.hostRunId, rowId: "row" }; } });
    const pending = lanesOf(injected.viewer)[lane](CLONE);
    await until(() => injected.recorded[lane].length === 1);
    const requestType = lane === "create" ? "create_request" : "create_native_request";
    const sent = injected.viewerSide.frames.find(frame => frame.type === requestType) as { requestId: string };
    await injected.ownerSide.send(encodeRosterBridgeFrame({
      type: lane === "create" ? "create_result" : "create_native_result", requestId: sent.requestId, outcome: missing,
    }));
    assert.deepEqual(await pending, { kind: "unknown" }, lane);
    await until(() => violated(injected.viewerSide));
  }
  release();
});

test("a valid started fact in any key order keeps its exact legacy bytes", () => {
  for (const type of ["create_result", "create_native_result", "spawn_result"] as const) {
    for (const outcome of [
      { rowId: "row", kind: "started", hostRunId: RUN },
      { hostRunId: RUN, rowId: "row", kind: "started" },
      { kind: "started", hostRunId: RUN, rowId: "row" },
    ]) {
      const frame = { type, requestId: "r1", outcome };
      assert.equal(encodeRosterBridgeFrame(frame as RosterBridgeFrame).toString("utf8"), JSON.stringify(frame));
    }
  }
});

// ------------------------------------------- live clone replays and proxies

for (const live of ["create", "native", "spawn"] as const) {
  test(`a replay of the live ${live} clone id on any lane gets no false refusal and consumes nothing`, async t => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const h = await bridge(t, {
      cloneResultTimeoutMs: 5_000,
      answer: async request => { await held; return { kind: "started", hostRunId: request.hostRunId, rowId: "row" }; },
    });
    const lanes = lanesOf(h.viewer);
    const pending = lanes[live](CLONE);
    await until(() => h.recorded[live].length === 1);
    const first = h.viewerSide.frames.find(frame =>
      frame.type === "create_request" || frame.type === "create_native_request" || frame.type === "spawn_begin") as {
      requestId: string; sequence: number };
    const requestId = first.requestId;
    const replays: RosterBridgeFrame[] = [
      { type: "create_request", requestId, hostRunId: RUN, workspace: "/dest", sequence: first.sequence, createWorkspace: CLONE },
      { type: "create_request", requestId, hostRunId: RUN, workspace: "/dest", sequence: 1_000, createWorkspace: CLONE },
      { type: "create_native_request", requestId, hostRunId: RUN, workspace: "/dest", backend: "claude", targetId: "claude",
        sequence: first.sequence, createWorkspace: CLONE },
      { type: "create_native_request", requestId, hostRunId: RUN, workspace: "/dest", backend: "claude", targetId: "claude",
        sequence: 1_001, createWorkspace: CLONE },
      { type: "create_request", requestId, hostRunId: RUN, workspace: "/dest", sequence: 1_002 },
      spawnFrames({ hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p", createWorkspace: CLONE }, 1_003)
        .map(frame => ({ ...frame, requestId }))[0]!,
    ];
    for (const frame of replays) await h.viewerSide.send(encodeRosterBridgeFrame(frame));
    await tick(30);
    const answered = () => h.ownerSide.frames.filter(frame =>
      (frame.type === "create_result" || frame.type === "create_native_result" || frame.type === "spawn_result")
      && frame.requestId === requestId);
    assert.deepEqual(answered(), [], "no answer was written for the live clone id");
    assert.equal(violated(h.ownerSide) || violated(h.viewerSide), false);
    release();
    assert.deepEqual(await pending, { kind: "owner-result", facts: { kind: "started", hostRunId: RUN, rowId: "row" } },
      "the requester receives the clone's one true result, never a refusal");
    assert.equal(answered().length, 1);
    const total = h.recorded.create.length + h.recorded.native.length + h.recorded.spawn.length;
    assert.equal(total, 1, "no replay reached a provider");
    // No replayed attempt number was consumed: the viewer's next attempt is admitted.
    assert.equal((await lanes.create(CLONE)).kind, "owner-result");
    assert.equal(h.recorded.create.length + h.recorded.native.length + h.recorded.spawn.length, 2);
  });
}

test("a replay of an already finished clone id keeps the existing refusal", async t => {
  const h = await bridge(t);
  assert.equal((await lanesOf(h.viewer).create(CLONE)).kind, "owner-result");
  const sent = h.viewerSide.frames.find(frame => frame.type === "create_request") as { requestId: string; sequence: number };
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_request", requestId: sent.requestId, hostRunId: RUN,
    workspace: "/dest", sequence: sent.sequence, createWorkspace: CLONE }));
  await until(() => h.ownerSide.frames.filter(frame => frame.type === "create_result").length === 2);
  assert.deepEqual((h.ownerSide.frames.filter(frame => frame.type === "create_result")[1] as { outcome: unknown }).outcome,
    { kind: "refused" });
  assert.equal(h.recorded.create.length, 1);
});

/** A proxy that records every trap it would run. */
function trapped<T extends object>(target: T): { proxy: T; hits: string[] } {
  const hits: string[] = [];
  const proxy = new Proxy(target, {
    get: (t, k, r) => { hits.push(`get:${String(k)}`); return Reflect.get(t, k, r); },
    has: (t, k) => { hits.push(`has:${String(k)}`); return Reflect.has(t, k); },
    getOwnPropertyDescriptor: (t, k) => { hits.push(`gopd:${String(k)}`); return Reflect.getOwnPropertyDescriptor(t, k); },
    ownKeys: t => { hits.push("ownKeys"); return Reflect.ownKeys(t); },
    getPrototypeOf: t => { hits.push("proto"); return Reflect.getPrototypeOf(t); },
  });
  return { proxy, hits };
}

test("the creation descriptor is found without `in`, accessors, or proxy traps", async t => {
  const plain = trapped({ hostRunId: RUN, workspace: "/dest", createWorkspace: CLONE });
  assert.equal(readOwnerCreationField(plain.proxy), null);
  const viaProto = trapped({});
  const child = Object.assign(Object.create(viaProto.proxy) as object, { hostRunId: RUN, workspace: "/dest" });
  assert.equal(readOwnerCreationField(child), null, "a proxy on the prototype chain is refused");
  let getterRuns = 0;
  const inheritedGetter = Object.assign(Object.create(Object.defineProperty({}, "createWorkspace",
    { enumerable: true, get() { getterRuns += 1; return CLONE; } })) as object, { hostRunId: RUN, workspace: "/dest" });
  assert.equal(readOwnerCreationField(inheritedGetter), null);
  assert.equal(captureOwnerSessionSpawn(inheritedGetter), null);
  const outer = trapped({ clone: { url: CLONE.clone.url } });
  assert.equal(readOwnerCreationField({ createWorkspace: outer.proxy }), null, "a proxied clone is refused");
  const inner = trapped({ url: CLONE.clone.url });
  assert.equal(readOwnerCreationField({ createWorkspace: { clone: inner.proxy } }), null, "a proxied clone body is refused");
  const spawn = trapped({ hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p", createWorkspace: CLONE });
  assert.equal(captureOwnerSessionSpawn(spawn.proxy), null);
  const fact = trapped({ kind: "clone-failed", reason: "git" });
  assert.equal(copyOwnerCreateFacts(fact.proxy), null);
  const frame = trapped({ type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1, createWorkspace: CLONE });
  assert.throws(() => encodeRosterBridgeFrame(frame.proxy as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  const inheritedFrame = Object.assign(Object.create(Object.defineProperty({}, "createWorkspace",
    { enumerable: true, get() { getterRuns += 1; return CLONE; } })) as object,
  { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 });
  assert.throws(() => encodeRosterBridgeFrame(inheritedFrame as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  for (const hits of [plain.hits, viaProto.hits, outer.hits, inner.hits, spawn.hits, fact.hits, frame.hits]) {
    assert.deepEqual(hits, [], "no trap ran");
  }
  assert.equal(getterRuns, 0, "no accessor ran");

  // The viewer refuses proxied requests on every lane without running a trap or writing a frame.
  const h = await bridge(t);
  const before = h.viewerSide.frames.length;
  const invalid = { kind: "not-sent", reason: "invalid-request" };
  const requests = [
    trapped({ hostRunId: RUN, workspace: "/dest", createWorkspace: CLONE }),
    trapped({ hostRunId: RUN, workspace: "/dest", backend: "claude", targetId: "claude", createWorkspace: CLONE }),
    trapped({ hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p", createWorkspace: CLONE }),
  ];
  assert.deepEqual(await h.viewer.createSession(requests[0]!.proxy as unknown as OwnerCreateRequest), invalid);
  assert.deepEqual(await h.viewer.createNativeSession(requests[1]!.proxy as unknown as OwnerNativeCreateRequest), invalid);
  assert.deepEqual(await h.viewer.spawnSession!(requests[2]!.proxy as unknown as OwnerSessionSpawnRequest), invalid);
  for (const request of requests) assert.deepEqual(request.hits, []);
  assert.equal(h.viewerSide.frames.length, before);
  assert.deepEqual(h.recorded, NO_CALLS);
  // Ordinary requests are unaffected.
  assert.equal((await lanesOf(h.viewer).create(CLONE)).kind, "owner-result");
  assert.equal((await lanesOf(h.viewer).spawn()).kind, "owner-result");
});

test("a full replay of the live prompted clone stream is ignored without a violation or second call", async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const h = await bridge(t, {
    cloneResultTimeoutMs: 5_000,
    answer: async request => { await held; return { kind: "started", hostRunId: request.hostRunId, rowId: "row" }; },
  });
  const lanes = lanesOf(h.viewer);
  const pending = lanes.spawn(CLONE);
  await until(() => h.recorded.spawn.length === 1);
  const begin = h.viewerSide.frames.find(frame => frame.type === "spawn_begin") as { requestId: string; sequence: number };
  const payload = { hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p", createWorkspace: CLONE };
  for (const sequence of [begin.sequence, 2_000]) {
    for (const frame of spawnFrames(payload, sequence).map(item => ({ ...item, requestId: begin.requestId }))) {
      await h.viewerSide.send(encodeRosterBridgeFrame(frame));
    }
  }
  await tick(30);
  const answered = () => h.ownerSide.frames.filter(frame => frame.type === "spawn_result" && frame.requestId === begin.requestId);
  assert.deepEqual(answered(), []);
  assert.equal(violated(h.ownerSide) || violated(h.viewerSide), false, "replayed chunks and end are not violations");
  release();
  assert.deepEqual(await pending, { kind: "owner-result", facts: { kind: "started", hostRunId: RUN, rowId: "row" } });
  assert.equal(answered().length, 1, "one original result");
  assert.equal(h.recorded.spawn.length, 1, "one provider call");
  // The replayed attempt numbers were not consumed.
  assert.equal((await lanes.spawn(CLONE)).kind, "owner-result");
  assert.equal(h.recorded.spawn.length, 2);
});

test("a cross-lane frame with an assembling prompted id gets no reply and consumes no attempt", async t => {
  const h = await bridge(t);
  const payload = { hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p", createWorkspace: CLONE };
  const frames = spawnFrames(payload, 5);
  const requestId = (frames[0] as { requestId: string }).requestId;
  for (const frame of frames.slice(0, -1)) await h.viewerSide.send(encodeRosterBridgeFrame(frame));
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_request", requestId, hostRunId: RUN,
    workspace: "/dest", sequence: 1_000, createWorkspace: CLONE }));
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_native_request", requestId, hostRunId: RUN,
    workspace: "/dest", backend: "claude", targetId: "claude", sequence: 1_001 }));
  await tick(20);
  const forId = () => h.ownerSide.frames.filter(frame =>
    (frame.type === "create_result" || frame.type === "create_native_result" || frame.type === "spawn_result")
    && frame.requestId === requestId);
  assert.deepEqual(forId(), [], "no competing refusal for the reserved id");
  await h.viewerSide.send(encodeRosterBridgeFrame(frames.at(-1)!));
  await until(() => forId().length === 1);
  assert.deepEqual(forId().map(frame => frame.type), ["spawn_result"]);
  assert.deepEqual((forId()[0] as { outcome: unknown }).outcome, { kind: "started", hostRunId: RUN, rowId: "row" });
  assert.equal(violated(h.ownerSide), false);
  assert.equal(h.recorded.spawn.length, 1);
  assert.equal(h.recorded.create.length + h.recorded.native.length, 0);
  // The injected sequences were not consumed: the next attempt number is still admitted.
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_request", requestId: "next", hostRunId: RUN,
    workspace: "/dest", sequence: 6 }));
  await until(() => h.ownerSide.frames.some(frame => frame.type === "create_result" && frame.requestId === "next"));
  assert.deepEqual((h.ownerSide.frames.find(frame => frame.type === "create_result" && frame.requestId === "next") as {
    outcome: unknown }).outcome, { kind: "started", hostRunId: RUN, rowId: "row" });
});

test("the prompted guard reads only own data descriptors and refuses hidden creation", () => {
  const base = { hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p" };
  let runs = 0;
  const throwing = Object.defineProperty({ ...base }, "createWorkspace",
    { enumerable: true, get() { runs += 1; throw new Error("caller code ran"); } });
  assert.equal(isOwnerSessionSpawnRequest(throwing), false);
  const hidden = Object.defineProperty({ ...base }, "createWorkspace", { enumerable: false, value: CLONE });
  assert.equal(isOwnerSessionSpawnRequest(hidden), false, "a non-enumerable creation is not absent");
  const inherited = Object.assign(Object.create({ createWorkspace: CLONE }) as object, base);
  assert.equal(isOwnerSessionSpawnRequest(inherited), false, "an inherited creation is not absent");
  const throwingTitle = Object.defineProperty({ ...base }, "title",
    { enumerable: true, get() { runs += 1; throw new Error("caller code ran"); } });
  assert.equal(isOwnerSessionSpawnRequest(throwingTitle), false);
  const proxied = trapped({ ...base, createWorkspace: CLONE });
  assert.equal(isOwnerSessionSpawnRequest(proxied.proxy), false);
  assert.deepEqual(proxied.hits, []);
  assert.equal(runs, 0, "no getter ran");
  assert.equal(isOwnerSessionSpawnRequest(base), true);
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: CLONE }), true);
  assert.equal(isOwnerSessionSpawnRequest({ ...base, createWorkspace: false }), true);
});

test("the encoder refuses a proxied clone at either level without running a trap", () => {
  for (const type of ["create_request", "create_native_request"] as const) {
    const fields = type === "create_request"
      ? { type, requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 }
      : { type, requestId: "r1", hostRunId: RUN, workspace: "/w", backend: "claude", targetId: "claude", sequence: 1 };
    const outer = trapped({ clone: { url: CLONE.clone.url } });
    assert.throws(() => encodeRosterBridgeFrame({ ...fields, createWorkspace: outer.proxy } as unknown as RosterBridgeFrame),
      isCode("invalid_frame"));
    const inner = trapped({ url: CLONE.clone.url });
    assert.throws(() => encodeRosterBridgeFrame({ ...fields, createWorkspace: { clone: inner.proxy } } as unknown as RosterBridgeFrame),
      isCode("invalid_frame"));
    for (const absent of [undefined, null, false]) {
      assert.throws(() => encodeRosterBridgeFrame({ ...fields, createWorkspace: absent } as unknown as RosterBridgeFrame),
        isCode("invalid_frame"), `a present ${String(absent)} creation is refused`);
    }
    assert.deepEqual(outer.hits, []);
    assert.deepEqual(inner.hits, []);
    assert.equal(encodeRosterBridgeFrame({ ...fields, createWorkspace: CLONE } as unknown as RosterBridgeFrame).toString("utf8"),
      JSON.stringify({ ...fields, createWorkspace: CLONE }));
  }
});

test("an inherited clone branch is refused rather than replaced by Git's default ref", async t => {
  let reads = 0;
  const prototype = Object.defineProperty({}, "branch", { enumerable: true, get() { reads += 1; return "release"; } });
  const clone = Object.assign(Object.create(prototype) as object, { url: CLONE.clone.url });
  const createWorkspace = { clone };
  const plainInherited = { clone: Object.assign(Object.create({ branch: "release" }) as object, { url: CLONE.clone.url }) };
  for (const creation of [createWorkspace, plainInherited]) {
    assert.equal(isOwnerWorkspaceCreation(creation), false);
    assert.equal(readOwnerWorkspaceCreation(creation), null);
    assert.equal(readOwnerCreationField({ createWorkspace: creation }), null);
    assert.equal(isOwnerSessionSpawnRequest({ hostRunId: RUN, kind: "pi", workspace: "/w",
      title: "t", prompt: "p", createWorkspace: creation }), false);
    assert.throws(() => encodeRosterBridgeFrame({ type: "create_request", requestId: "r1", hostRunId: RUN,
      workspace: "/w", sequence: 1, createWorkspace: creation } as unknown as RosterBridgeFrame), isCode("invalid_frame"));
  }
  assert.equal(reads, 0, "the inherited getter never ran");
  // The viewer refuses it on every lane before writing a frame or reaching a provider.
  const h = await bridge(t);
  const before = h.viewerSide.frames.length;
  const lanes = lanesOf(h.viewer);
  for (const send of [lanes.create, lanes.native, lanes.spawn]) {
    assert.equal((await send(createWorkspace)).kind, "not-sent");
  }
  assert.equal(reads, 0);
  assert.equal(h.viewerSide.frames.length, before);
  assert.deepEqual(h.recorded, NO_CALLS);
  // An own branch and a genuinely omitted branch still work.
  assert.deepEqual(readOwnerWorkspaceCreation({ clone: { url: CLONE.clone.url, branch: "release" } }),
    { clone: { url: CLONE.clone.url, branch: "release" } });
  assert.deepEqual(readOwnerWorkspaceCreation({ clone: { url: CLONE.clone.url } }), { clone: { url: CLONE.clone.url } });
});
