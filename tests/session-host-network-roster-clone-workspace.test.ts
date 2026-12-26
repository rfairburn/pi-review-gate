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
  readOwnerCreationField,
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
  ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY,
  ROSTER_BRIDGE_RECOVER_CAPABILITY,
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
const REASONS: readonly CloneFailureReason[] = ["destination", "git", "timeout", "cancelled"];
const LANES = [ROSTER_BRIDGE_CREATE_CAPABILITY, ROSTER_BRIDGE_NATIVE_CAPABILITY, ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY];

const STARTED = { kind: "started", hostRunId: RUN, rowId: "row" } as const;
const RESULT_TYPES = ["create_result", "create_native_result", "spawn_result"] as const;
const CREATE = { hostRunId: RUN, workspace: "/dest" } as const;
const NATIVE = { ...CREATE, backend: "claude", targetId: "claude" } as const;
const SPAWN = { hostRunId: RUN, kind: "pi", workspace: "/dest", title: "t", prompt: "p" } as const;
const CREATE_FRAME = { type: "create_request", requestId: "r1", hostRunId: RUN, workspace: "/w", sequence: 1 } as const;
const NATIVE_FRAME = { ...CREATE_FRAME, type: "create_native_request", backend: "claude", targetId: "claude" } as const;
const encode = (frame: object) => encodeRosterBridgeFrame(frame as RosterBridgeFrame);
const isCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

// ------------------------------------------------------------ negotiation

test("roster-clone-workspace-v1 is the one new known capability and the full offer fits the legacy hello bound", () => {
  assert.equal(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY, "roster-clone-workspace-v1");
  assert.ok(ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY));
  assert.equal(new Set(ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES).size, ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES.length);
  // Required + every optional identifier a full hello names is exactly the unchanged
  // legacy bound; that is why a full hello offers recovery (#922) and the callback
  // pause (#1060) by its minor.
  const everything = [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES]
    .filter((capability) => capability !== ROSTER_BRIDGE_RECOVER_CAPABILITY
      && capability !== ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY);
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
  for (const legacy of [CREATE_FRAME, NATIVE_FRAME]) {
    const legacyBytes = encode(legacy);
    assert.equal(legacyBytes.toString("utf8").includes("createWorkspace"), false);
    assert.equal(legacyBytes.toString("utf8").includes("clone"), false);
    for (const clone of [CLONE, BRANCH_CLONE]) {
      const bytes = encode({ ...legacy, createWorkspace: clone });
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
      assert.throws(() => encode({ ...legacy, createWorkspace: bad }), isCode("invalid_frame"));
    }
  }
});

test("clone-failed is one closed fact with a fixed reason on every create result frame", () => {
  assert.ok(OWNER_CREATE_FACT_KINDS.includes("clone-failed"));
  for (const reason of REASONS) {
    const fact = { kind: "clone-failed", reason } as const;
    assert.equal(isOwnerCreateFacts(fact), true);
    for (const type of RESULT_TYPES) {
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
    for (const type of RESULT_TYPES) {
      assert.throws(() => decodeRosterBridgeFrame(Buffer.from(JSON.stringify({ type, requestId: "r1", outcome: bad }))));
      assert.throws(() => encode({ type, requestId: "r1", outcome: bad }));
    }
  }
});

/** Hostile creation input; every proxy trap hit and getter run is recorded. */
function hostile() {
  const hits: string[] = [];
  let runs = 0;
  const trap = <T extends object>(target: T): T => new Proxy(target, {
    get: (t, k, r) => { hits.push(`get:${String(k)}`); return Reflect.get(t, k, r); },
    has: (t, k) => { hits.push(`has:${String(k)}`); return Reflect.has(t, k); },
    getOwnPropertyDescriptor: (t, k) => { hits.push(`gopd:${String(k)}`); return Reflect.getOwnPropertyDescriptor(t, k); },
    ownKeys: t => { hits.push("ownKeys"); return Reflect.ownKeys(t); },
    getPrototypeOf: t => { hits.push("proto"); return Reflect.getPrototypeOf(t); },
  });
  const getter = (value: unknown): PropertyDescriptor => ({ enumerable: true, configurable: true, get() { runs += 1; return value; } });
  const url = CLONE.clone.url;
  const values: Record<string, unknown> = {
    "proxied clone": trap({ clone: { url } }),
    "proxied clone body": { clone: trap({ url }) },
    "accessor url": { clone: Object.defineProperty({}, "url", getter(url)) },
    // Git's default ref must never silently replace a branch the caller did supply.
    "inherited branch accessor": { clone: Object.assign(Object.create(Object.defineProperty({}, "branch", getter("release"))) as object, { url }) },
    "inherited branch": { clone: Object.assign(Object.create({ branch: "release" }) as object, { url }) },
  };
  /** Request shapes whose otherwise valid clone a copy could drop or a later read could change. */
  const shapes: Record<string, (base: object) => object> = {
    accessor: base => Object.defineProperty({ ...base }, "createWorkspace", getter(CLONE)),
    "inherited accessor": base => Object.assign(Object.create(Object.defineProperty({}, "createWorkspace", getter(CLONE))) as object, base),
    inherited: base => Object.assign(Object.create({ createWorkspace: CLONE }) as object, base),
    hidden: base => Object.defineProperty({ ...base }, "createWorkspace", { enumerable: false, value: CLONE }),
    proxied: base => trap({ ...base, createWorkspace: CLONE }),
    "proxied prototype": base => Object.assign(Object.create(trap({})) as object, base),
  };
  return { hits, runs: () => runs, getter, values, shapes };
}

test("the shared creation reader returns owned immutable data and the prompted contract admits nothing looser", () => {
  const read = (value: unknown) => {
    const result = readOwnerCreationField({ createWorkspace: value });
    return result === null ? null : result.creation;
  };
  assert.deepEqual(readOwnerCreationField({}), { creation: undefined });
  assert.equal(read(undefined), undefined);
  assert.equal(read(false), undefined);
  assert.equal(read(true), true);
  assert.equal(read("true"), null);
  assert.equal(read(null), null);
  assert.deepEqual(read({ clone: { url: CLONE.clone.url, branch: "release" } }), { clone: { url: CLONE.clone.url, branch: "release" } });
  assert.deepEqual(read({ clone: { url: CLONE.clone.url } }), { clone: { url: CLONE.clone.url } }, "an omitted branch stays omitted");
  const mutable = { clone: { url: CLONE.clone.url, branch: "main" } };
  const copy = read(mutable) as WorkspaceClone;
  mutable.clone.url = "https://attacker.test/x.git";
  assert.deepEqual(copy, { clone: { url: CLONE.clone.url, branch: "main" } }, "an owned copy, not the caller's object");
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy.clone));
  for (const createWorkspace of [CLONE, BRANCH_CLONE, true, false]) {
    assert.equal(isOwnerSessionSpawnRequest({ ...SPAWN, createWorkspace }), true);
  }
  assert.equal(isOwnerSessionSpawnRequest(SPAWN), true);
  for (const createWorkspace of [{ clone: { url: "file:///x" } }, { clone: { url: CLONE.clone.url }, x: 1 }, {}, undefined]) {
    assert.equal(isOwnerSessionSpawnRequest({ ...SPAWN, createWorkspace }), false, JSON.stringify(createWorkspace));
  }
});

test("the creation reader, prompted guard, and encoder refuse hostile creation without running caller code", () => {
  const { hits, runs, getter, values, shapes } = hostile();
  for (const [name, createWorkspace] of Object.entries(values)) {
    assert.equal(readOwnerCreationField({ createWorkspace }), null, name);
    assert.equal(isOwnerSessionSpawnRequest({ ...SPAWN, createWorkspace }), false, name);
    for (const frame of [CREATE_FRAME, NATIVE_FRAME]) {
      assert.throws(() => encode({ ...frame, createWorkspace }), isCode("invalid_frame"), `${name} ${frame.type}`);
    }
  }
  for (const [name, shape] of Object.entries(shapes)) {
    assert.equal(readOwnerCreationField(shape(CREATE)), null, name);
    assert.equal(captureOwnerSessionSpawn(shape(SPAWN)), null, name);
    for (const frame of [CREATE_FRAME, NATIVE_FRAME]) {
      assert.throws(() => encode(shape(frame)), isCode("invalid_frame"), `${name} ${frame.type}`);
    }
  }
  // A getter on any other prompted field is refused unrun, so it can never erase a captured clone.
  assert.equal(isOwnerSessionSpawnRequest(Object.defineProperty({ ...SPAWN, createWorkspace: CLONE }, "title", getter("t"))), false);
  assert.deepEqual(hits, [], "no trap ran");
  assert.equal(runs(), 0, "no getter ran");
});

test("the encoder snapshots create frames once and keeps canonical bytes", () => {
  let reads = 0;
  for (const type of RESULT_TYPES) {
    const result = Object.defineProperty({ type, requestId: "r1" }, "outcome", {
      enumerable: true,
      get() { reads += 1; return reads === 1 ? { kind: "clone-failed", reason: "git" } : { kind: "workspace-missing" }; },
    });
    assert.throws(() => encode(result), isCode("invalid_frame"));
    const inheritedKind = Object.assign(Object.create({ kind: "clone-failed" }) as object, { reason: "git" });
    assert.throws(() => encode({ type, requestId: "r1", outcome: inheritedKind }), isCode("invalid_frame"));
    // An inherited serializer on an otherwise exact fact cannot widen the bytes.
    const sneaky = Object.assign(Object.create({ toJSON: () => ({ kind: "clone-failed", reason: "git", detail: "x" }) }) as object,
      { kind: "clone-failed", reason: "git" });
    assert.deepEqual(JSON.parse(encode({ type, requestId: "r1", outcome: sneaky }).toString("utf8")),
      { type, requestId: "r1", outcome: { kind: "clone-failed", reason: "git" } });
  }
  const typeGetter = Object.defineProperty({ requestId: "r1", outcome: { kind: "unknown" } }, "type",
    { enumerable: true, get() { reads += 1; return "create_result"; } });
  assert.throws(() => encode(typeGetter), isCode("invalid_frame"));
  assert.equal(reads, 0, "no getter ran");
  const sneakyClone = Object.assign(Object.create({ toJSON: () => ({ clone: { url: "https://x.test/r.git", token: "s" } }) }) as object,
    { clone: { url: CLONE.clone.url } });
  for (const frame of [CREATE_FRAME, NATIVE_FRAME]) {
    assert.deepEqual(JSON.parse(encode({ ...frame, createWorkspace: sneakyClone }).toString("utf8")).createWorkspace,
      { clone: { url: CLONE.clone.url } });
    for (const absent of [undefined, null, false]) {
      assert.throws(() => encode({ ...frame, createWorkspace: absent }), isCode("invalid_frame"), `a present ${String(absent)} creation`);
    }
  }
  // Canonical frames, including a valid started fact in any key order, keep their exact bytes.
  const canonical: object[] = [
    CREATE_FRAME, { ...CREATE_FRAME, createWorkspace: true }, { ...CREATE_FRAME, createWorkspace: CLONE },
    { ...NATIVE_FRAME, sequence: 2, createWorkspace: BRANCH_CLONE },
    { type: "create_result", requestId: "r1", outcome: { kind: "clone-failed", reason: "timeout" } },
  ];
  for (const type of RESULT_TYPES) {
    for (const outcome of [
      { rowId: "row", kind: "started", hostRunId: RUN }, { hostRunId: RUN, rowId: "row", kind: "started" }, STARTED,
    ]) canonical.push({ type, requestId: "r1", outcome });
  }
  for (const frame of canonical) assert.equal(encode(frame).toString("utf8"), JSON.stringify(frame));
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
  /** Owner declares clone support (default true); a function is a live getter. */
  clone?: boolean | (() => boolean);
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
  if (typeof options.clone === "function") {
    Object.defineProperty(hostOptions, "cloneWorkspaceSupported", { enumerable: true, get: options.clone });
  }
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

/** A bridge whose providers answer `started` only once released. */
async function heldBridge(t: TestContext, options: Parameters<typeof bridge>[1] = {}) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const h = await bridge(t, { ...options, answer: async request => { await held; return { ...STARTED, hostRunId: request.hostRunId }; } });
  return { ...h, release };
}

const violated = (side: Channel) => side.done || side.frames.some(frame => frame.type === "error");
const NO_CALLS = { create: [], native: [], spawn: [] };
const calls = (h: { recorded: Recorded }) => h.recorded.create.length + h.recorded.native.length + h.recorded.spawn.length;
/** The first frame of one type this side sent. */
const firstSent = (side: Channel, type: string) => side.frames.find(frame => frame.type === type) as { requestId: string; sequence: number };
/** Every create result this side wrote for one request id, on any lane. */
const resultsFor = (side: Channel, requestId: string) => side.frames.filter(frame =>
  (RESULT_TYPES as readonly string[]).includes(frame.type) && (frame as { requestId?: string }).requestId === requestId);

type Viewer = ReturnType<typeof attachRosterBridgeViewer>;
type Lane = keyof typeof BASES;
const BASES = { create: CREATE, native: NATIVE, spawn: SPAWN };
const sendOn = (v: Viewer, lane: Lane, request: object) => lane === "create" ? v.createSession(request as OwnerCreateRequest)
  : lane === "native" ? v.createNativeSession(request as OwnerNativeCreateRequest) : v.spawnSession!(request as OwnerSessionSpawnRequest);
const withCreation = (base: object, createWorkspace?: unknown) => ({ ...base, ...(createWorkspace === undefined ? {} : { createWorkspace }) });
const lanesOf = (v: Viewer) => ({
  create: (createWorkspace?: unknown) => sendOn(v, "create", withCreation(CREATE, createWorkspace)),
  native: (createWorkspace?: unknown) => sendOn(v, "native", withCreation(NATIVE, createWorkspace)),
  spawn: (createWorkspace?: unknown, kind: OwnerSessionSpawnRequest["kind"] = "pi") =>
    sendOn(v, "spawn", withCreation({ ...SPAWN, kind }, createWorkspace)),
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
  const started = { kind: "owner-result", facts: STARTED };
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

test("an admitted clone is answered unknown, never clone-failed, once the owner stops declaring clones", async t => {
  let supported = true;
  let release!: () => void;
  const h = await bridge(t, {
    clone: () => supported,
    answer: () => new Promise(resolve => { release = () => resolve({ kind: "clone-failed", reason: "git" }); }),
  });
  for (const lane of ["create", "native", "spawn"] as const) {
    supported = true;
    const pending = lanesOf(h.viewer)[lane](CLONE);
    await until(() => h.recorded[lane].length === 1);
    supported = false;
    release();
    assert.deepEqual(await pending, { kind: "owner-result", facts: { kind: "unknown" } }, lane);
  }
  assert.equal(h.ownerSide.raw.some(text => text.includes("clone-failed")), false, "no clone failure bytes were written");
  assert.equal(violated(h.viewerSide) || violated(h.ownerSide), false);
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
});

test("the viewer refuses malformed and hostile creation on every lane before writing a frame", async t => {
  const h = await bridge(t);
  const { hits, runs, getter, values, shapes } = hostile();
  const before = h.viewerSide.frames.length;
  const invalid = { kind: "not-sent", reason: "invalid-request" };
  const malformed = [{}, { clone: { url: "/local/path" } }, { clone: { url: CLONE.clone.url, branch: "-x" } }, "clone", ...Object.values(values)];
  for (const lane of Object.keys(BASES) as Lane[]) {
    for (const createWorkspace of malformed) {
      assert.deepEqual(await sendOn(h.viewer, lane, { ...BASES[lane], createWorkspace }), invalid, lane);
    }
    for (const [name, shape] of Object.entries(shapes)) {
      assert.deepEqual(await sendOn(h.viewer, lane, shape(BASES[lane])), invalid, `${name} ${lane}`);
    }
  }
  // A getter on another prompted field could erase the clone after it was read; it is refused unrun.
  assert.deepEqual(await sendOn(h.viewer, "spawn", Object.defineProperty({ ...SPAWN, createWorkspace: CLONE }, "title", getter("t"))),
    invalid);
  assert.deepEqual(hits, [], "no trap ran");
  assert.equal(runs(), 0, "no getter ran");
  assert.equal(h.viewerSide.frames.length, before, "no frame was written");
  assert.deepEqual(h.recorded, NO_CALLS, "never sent as a plain or mkdir create");
  // Ordinary requests are unaffected.
  assert.equal((await lanesOf(h.viewer).create(CLONE)).kind, "owner-result");
  assert.equal((await lanesOf(h.viewer).spawn()).kind, "owner-result");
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

test("a viewer treats an unnegotiated or contradicting create result as a protocol violation", async t => {
  const unnegotiated = await bridge(t, { clone: false });
  await unnegotiated.ownerSide.send(encodeRosterBridgeFrame({
    type: "create_result", requestId: "unsolicited", outcome: { kind: "clone-failed", reason: "git" },
  }));
  await until(() => violated(unnegotiated.viewerSide));

  // Negotiated, but a matching reply contradicts the pending request's creation
  // choice: a clone failure for a noncloning request, or the existing-workspace
  // refusal for a clone. Each case uses its own channel, because the violation closes it.
  for (const [lane, creation, outcome] of [
    ["create", true, { kind: "clone-failed", reason: "git" }],
    ["create", CLONE, { kind: "workspace-missing" }],
    ["native", CLONE, { kind: "workspace-missing" }],
  ] as const) {
    const h = await heldBridge(t, { missingResult: true });
    const pending = lanesOf(h.viewer)[lane](creation);
    await until(() => h.recorded[lane].length === 1);
    const [requestType, resultType] = lane === "create"
      ? ["create_request", "create_result"] as const : ["create_native_request", "create_native_result"] as const;
    await h.ownerSide.send(encodeRosterBridgeFrame({ type: resultType, requestId: firstSent(h.viewerSide, requestType).requestId, outcome }));
    assert.deepEqual(await pending, { kind: "unknown" }, `${lane} ${outcome.kind}`);
    await until(() => violated(h.viewerSide));
    h.release();
  }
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
      assert.equal(calls(h), 1, `${name}: the provider was reached exactly once; nothing was retried`);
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

test("a replayed finished clone is refused before the provider and an unauthorized clone never starts", async t => {
  const h = await bridge(t);
  const frame = { ...CREATE_FRAME, createWorkspace: CLONE };
  const results = () => h.ownerSide.frames.filter(sent => sent.type === "create_result") as Array<{ outcome: unknown }>;
  await h.viewerSide.send(encode(frame));
  await until(() => results().length === 1);
  // Once finished: the same id and attempt number, then a new id with the spent attempt number.
  for (const replay of [frame, { ...frame, requestId: "r2" }]) await h.viewerSide.send(encode(replay));
  await until(() => results().length === 3);
  assert.deepEqual(results().map(result => result.outcome), [STARTED, { kind: "refused" }, { kind: "refused" }]);
  assert.equal(h.recorded.create.length, 1);

  let allow = true;
  const denied = await bridge(t, { authorized: () => allow, createResultTimeoutMs: 60, cloneResultTimeoutMs: 120 });
  allow = false;
  assert.deepEqual(await lanesOf(denied.viewer).create(CLONE), { kind: "unknown" });
  assert.deepEqual(denied.recorded, NO_CALLS);
});

// ------------------------------------- single-read and closed-shape boundaries

test("provider facts with inherited, accessor, extra, or proxied fields are never forwarded and never reach the wire", async t => {
  const { hits } = hostile();
  const inheritedKind = Object.assign(Object.create({ kind: "clone-failed" }) as object, { reason: "git", detail: "fatal: /private/path" });
  const inheritedRefused = Object.assign(Object.create({ kind: "refused" }) as object, { detail: "/private/path" });
  const accessor = Object.defineProperty({ kind: "clone-failed" }, "reason", { enumerable: true, get: () => "git" });
  const symbolExtra = { kind: "clone-failed", reason: "git", [Symbol("detail")]: "x" };
  const proxied = new Proxy({ kind: "clone-failed", reason: "git" }, {
    getOwnPropertyDescriptor: (target, key) => { hits.push(String(key)); return Reflect.getOwnPropertyDescriptor(target, key); },
    ownKeys: target => { hits.push("ownKeys"); return Reflect.ownKeys(target); },
  });
  for (const bad of [inheritedKind, inheritedRefused, accessor, symbolExtra, proxied]) {
    assert.equal(copyOwnerCreateFacts(bad), null);
    assert.equal(isOwnerCreateFacts(bad), false);
    const h = await bridge(t, { answer: async () => bad as OwnerCreateFacts });
    assert.deepEqual(await lanesOf(h.viewer).create(CLONE), { kind: "owner-result", facts: { kind: "unknown" } });
    const results = h.ownerSide.raw.filter(text => text.includes("\"create_result\""));
    assert.equal(results.length, 1);
    assert.deepEqual(JSON.parse(results[0]!).outcome, { kind: "unknown" }, "only the fixed unknown fact was written");
    assert.equal(results[0]!.includes("private") || results[0]!.includes("detail"), false);
    assert.equal(violated(h.viewerSide), false);
  }
  assert.deepEqual(hits, [], "no trap ran");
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
});

// ------------------------------------------------------- live clone replays

for (const live of ["create", "native", "spawn"] as const) {
  test(`a replay of the live ${live} clone id on any lane gets no false refusal and consumes nothing`, async t => {
    const h = await heldBridge(t, { cloneResultTimeoutMs: 5_000 });
    const lanes = lanesOf(h.viewer);
    const pending = lanes[live](CLONE);
    await until(() => h.recorded[live].length === 1);
    const { requestId, sequence } = firstSent(h.viewerSide,
      live === "create" ? "create_request" : live === "native" ? "create_native_request" : "spawn_begin");
    const clone = { requestId, hostRunId: RUN, workspace: "/dest", createWorkspace: CLONE };
    const replays = [
      { type: "create_request", ...clone, sequence },
      { type: "create_request", ...clone, sequence: 1_000 },
      { type: "create_native_request", ...clone, backend: "claude", targetId: "claude", sequence },
      { type: "create_native_request", ...clone, backend: "claude", targetId: "claude", sequence: 1_001 },
      { type: "create_request", requestId, hostRunId: RUN, workspace: "/dest", sequence: 1_002 },
      // The whole prompted stream (header, chunks, and end) at the live and at a fresh attempt number.
      ...[sequence, 1_003].flatMap(n => spawnFrames({ ...SPAWN, createWorkspace: CLONE }, n).map(frame => ({ ...frame, requestId }))),
    ];
    for (const frame of replays) await h.viewerSide.send(encode(frame));
    await tick(30);
    assert.deepEqual(resultsFor(h.ownerSide, requestId), [], "no answer was written for the live clone id");
    assert.equal(violated(h.ownerSide) || violated(h.viewerSide), false, "replays are never violations");
    h.release();
    assert.deepEqual(await pending, { kind: "owner-result", facts: STARTED },
      "the requester receives the clone's one true result, never a refusal");
    assert.equal(resultsFor(h.ownerSide, requestId).length, 1);
    assert.equal(calls(h), 1, "no replay reached a provider");
    // No replayed attempt number was consumed: the viewer's next attempt is admitted.
    assert.equal((await lanes[live](CLONE)).kind, "owner-result");
    assert.equal(calls(h), 2);
  });
}

test("a cross-lane frame with an assembling prompted id gets no reply and consumes no attempt", async t => {
  const h = await bridge(t);
  const frames = spawnFrames({ ...SPAWN, createWorkspace: CLONE }, 5);
  const requestId = (frames[0] as { requestId: string }).requestId;
  for (const frame of frames.slice(0, -1)) await h.viewerSide.send(encodeRosterBridgeFrame(frame));
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_request", requestId, hostRunId: RUN,
    workspace: "/dest", sequence: 1_000, createWorkspace: CLONE }));
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_native_request", requestId, hostRunId: RUN,
    workspace: "/dest", backend: "claude", targetId: "claude", sequence: 1_001 }));
  await tick(20);
  const forId = () => resultsFor(h.ownerSide, requestId);
  assert.deepEqual(forId(), [], "no competing refusal for the reserved id");
  await h.viewerSide.send(encodeRosterBridgeFrame(frames.at(-1)!));
  await until(() => forId().length === 1);
  assert.deepEqual(forId().map(frame => frame.type), ["spawn_result"]);
  assert.deepEqual((forId()[0] as { outcome: unknown }).outcome, STARTED);
  assert.equal(violated(h.ownerSide), false);
  assert.equal(h.recorded.spawn.length, 1);
  assert.equal(h.recorded.create.length + h.recorded.native.length, 0);
  // The injected sequences were not consumed: the next attempt number is still admitted.
  await h.viewerSide.send(encodeRosterBridgeFrame({ type: "create_request", requestId: "next", hostRunId: RUN,
    workspace: "/dest", sequence: 6 }));
  await until(() => h.ownerSide.frames.some(frame => frame.type === "create_result" && frame.requestId === "next"));
  assert.deepEqual((h.ownerSide.frames.find(frame => frame.type === "create_result" && frame.requestId === "next") as {
    outcome: unknown }).outcome, STARTED);
});
