import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import test, { type TestContext } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import type { OwnedCodexBackendReady, OwnedCodexBackendStatus } from "../src/session-host/native-codex-backend";
import {
  prepareNamedNativeCodexThread,
  type NamedNativeCodexThreadAttempt,
  type PrepareNamedNativeCodexThreadOptions,
} from "../src/session-host/native-codex-named-start";

const TOKEN = "synthetic-named-start-bearer";
const WORKSPACE = path.resolve("named-start-fixture-workspace");
const OTHER_WORKSPACE = path.resolve("unrelated-fixture-workspace");
const THREAD = "019a0000-0000-7000-8000-000000000903";
const UNRELATED = "019a0000-0000-7000-8000-000000000904";
const SESSION = "019a0000-0000-7000-8000-000000000905";
const TITLE = '  Plan "A" — 日本語 🚀\u2003';
const CANONICAL_TITLE = 'Plan "A" — 日本語 🚀';
const BOUNDED = { timeout: 5_000 };
const HANDSHAKE = ["initialize", "initialized"];
const START = [...HANDSHAKE, "thread/start"];
const NAME = [...START, "thread/name/set"];
const READ = [...NAME, "thread/read"];

type Frame = Record<string, unknown>;
type Handler = (frame: Frame, socket: WebSocket) => void;

function root(id = THREAD): Frame {
  return {
    id, sessionId: SESSION, cwd: WORKSPACE, source: "vscode", parentThreadId: null, forkedFromId: null,
    ephemeral: false, historyMode: "paginated", status: { type: "idle" }, preview: "", turns: [], name: null,
  };
}

function fixture(endpoint: string, overrides: Partial<PrepareNamedNativeCodexThreadOptions> = {}) {
  const identity = { leaseId: "owned-new-backend", generation: 1 };
  const status: { -readonly [K in keyof OwnedCodexBackendStatus]: OwnedCodexBackendStatus[K] } = {
    identity, phase: "ready", ready: true, stopRequested: false, exitObserved: false, settled: false,
    readinessFailure: undefined, childWitnessed: true, spawnObserved: true, spawnFailureObserved: false,
    stdoutEnded: false, stderrEnded: false, terminationAttempted: false, terminationFailed: false,
    forceEscalationAttempted: false, childErrorObserved: false, readerErrorObserved: false,
  };
  const ready: OwnedCodexBackendReady = {
    endpoint, readObserverBearer: () => TOKEN, createTuiConnection: () => assert.fail("No TUI lane"),
  };
  const controller = new AbortController();
  const options: PrepareNamedNativeCodexThreadOptions = {
    lease: { identity, readiness: Promise.resolve(ready), status: () => ({ ...status }) },
    workspace: WORKSPACE, title: TITLE, isCurrent: () => true, signal: controller.signal, timeoutMs: 2_000,
    ...overrides,
  };
  return { options, status, ready, controller };
}

async function fakeBackend(t: TestContext, handlers: Readonly<Record<string, Handler>> = {}) {
  const frames: Frame[] = [];
  const upgrades: Frame[] = [];
  const peerClosures: Promise<unknown>[] = [];
  const other = { ...root(UNRELATED), name: "Existing thread" };
  const store = new Map<string, Frame>([[UNRELATED, other]]);
  const server = new WebSocketServer({
    host: "127.0.0.1", port: 0,
    verifyClient: ({ req }: { req: IncomingMessage }) => {
      upgrades.push({ url: req.url, authorization: req.headers.authorization });
      return req.url === "/rpc" && req.headers.authorization === `Bearer ${TOKEN}`;
    },
  });
  t.after(async () => {
    // Backstop for an assertion failure. Passing paths prove actual close before this hook.
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.equal(server.address(), null);
  });
  server.on("connection", (socket) => {
    peerClosures.push(once(socket, "close"));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      const method = String(frame.method);
      if (Object.hasOwn(handlers, method)) return handlers[method]!(frame, socket);
      if (method === "initialize") ok(socket, frame, { userAgent: "synthetic app server" });
      if (method === "thread/start") {
        assert.equal(store.has(THREAD), false, "no retry/duplicate");
        const thread = root();
        store.set(THREAD, thread);
        ok(socket, frame, { thread, cwd: WORKSPACE });
      }
      if (method === "thread/name/set") {
        const { threadId, name } = frame.params as { threadId: string; name: string };
        const thread = store.get(threadId);
        assert.ok(thread);
        // The synthetic provider only needs the whitespace characters used by these fixtures.
        store.set(threadId, { ...thread, name: name.replace(/^[ \u2003]+|[ \u2003]+$/g, "") });
        ok(socket, frame, {});
      }
      if (method === "thread/read") {
        const { threadId } = frame.params as { threadId: string };
        ok(socket, frame, { thread: store.get(threadId) });
      }
    });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    endpoint: `ws://127.0.0.1:${address.port}`, frames, upgrades, store, other,
    methods: () => frames.map((frame) => frame.method),
    async settled() {
      await Promise.all(peerClosures);
      assert.equal(server.clients.size, 0);
    },
  };
}

function ok(socket: WebSocket, frame: Frame, result: Frame): void {
  // Codex responses can omit jsonrpc.
  socket.send(JSON.stringify({ id: frame.id, result }));
}

function refused(frame: Frame, socket: WebSocket): void {
  socket.send(JSON.stringify({ id: frame.id, error: { code: -32602, message: `private ${TITLE} ${WORKSPACE}` } }));
}

type Backend = Awaited<ReturnType<typeof fakeBackend>>;

async function settled(attempt: NamedNativeCodexThreadAttempt, backend: Backend, signal: AbortSignal) {
  const result = await attempt.outcome;
  await attempt.socketClosed;
  await backend.settled();
  assert.deepEqual(getEventListeners(signal, "abort"), []);
  return result;
}

test("named Codex start uses one private connector, verifies its stored title, and waits for real local close", BOUNDED, async (t) => {
  const backend = await fakeBackend(t, {
    "thread/start": (frame, socket) => {
      // Neither a notification, a wrong-id response, nor a server request reusing
      // our id can propose an existing native target or consume a provider callback.
      socket.send(JSON.stringify({ method: "thread/started", params: { thread: backend.other } }));
      socket.send(JSON.stringify({ id: "foreign", result: { cwd: WORKSPACE, thread: backend.other } }));
      socket.send(JSON.stringify({ id: frame.id, method: "item/tool/requestUserInput", params: { threadId: UNRELATED } }));
      const thread = root();
      backend.store.set(THREAD, thread);
      ok(socket, frame, { thread, cwd: WORKSPACE });
    },
  });
  const { options } = fixture(backend.endpoint);
  const attempt = prepareNamedNativeCodexThread(options);
  let clientClosed = false;
  void attempt.socketClosed.then(() => { clientClosed = true; });
  assert.deepEqual(await attempt.outcome, { kind: "ready", conversationId: THREAD, workspace: WORKSPACE });
  assert.equal(clientClosed, true);
  await settled(attempt, backend, options.signal);
  assert.deepEqual(backend.upgrades, [{ url: "/rpc", authorization: `Bearer ${TOKEN}` }]);
  assert.deepEqual(backend.methods(), READ);
  assert.equal(new Set(backend.frames.filter((frame) => "id" in frame).map((frame) => frame.id)).size, 4);
  assert.deepEqual(backend.frames[0]?.params, {
    clientInfo: { name: "codex-backend", title: null, version: "session-host" },
    capabilities: {
      experimentalApi: true, requiredHumanApproval: false,
      optOutNotificationMethods: [
        "item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/plan/delta",
        "command/exec/outputDelta", "item/commandExecution/outputDelta", "process/outputDelta",
        "rawResponseItem/completed", "rawResponse/completed",
      ],
    },
  });
  assert.deepEqual(backend.frames[1], { jsonrpc: "2.0", method: "initialized" });
  assert.deepEqual(backend.frames[2]?.params, { cwd: WORKSPACE, historyMode: "paginated", ephemeral: false });
  assert.deepEqual(backend.frames[3]?.params, { threadId: THREAD, name: TITLE });
  assert.deepEqual(backend.frames[4]?.params, { threadId: THREAD, includeTurns: false });
  assert.deepEqual(backend.store.get(THREAD), { ...root(), name: CANONICAL_TITLE });
  assert.equal(backend.store.get(UNRELATED), backend.other);
  assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
    kind: "failed", reason: "already-attempted", startMayHaveRun: false,
  });
  assert.equal(backend.upgrades.length, 1);
});

test("named Codex start names a fresh thread whose start response omits name", BOUNDED, async (t) => {
  const backend = await fakeBackend(t, {
    "thread/start": (frame, socket) => {
      const thread = root();
      delete thread.name;
      backend.store.set(THREAD, thread);
      ok(socket, frame, { thread, cwd: WORKSPACE });
    },
  });
  const { options } = fixture(backend.endpoint);
  assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
    kind: "ready", conversationId: THREAD, workspace: WORKSPACE,
  });
  assert.deepEqual(backend.methods(), READ);
  assert.deepEqual(backend.frames[3]?.params, { threadId: THREAD, name: TITLE });
  assert.equal(backend.store.get(THREAD)?.name, CANONICAL_TITLE);
});

test("named Codex start preserves the 1024-byte SessionSpawn bound and uses Rust whitespace for read-back only", BOUNDED, async (t) => {
  for (const [title, expected] of [
    ["a".repeat(1024), "a".repeat(1024)], ["🚀".repeat(256), "🚀".repeat(256)],
    [" \uFEFF exact \uFEFF\u2003", "\uFEFF exact \uFEFF"],
  ] as const) {
    const backend = await fakeBackend(t);
    const { options } = fixture(backend.endpoint, { title });
    assert.equal((await settled(prepareNamedNativeCodexThread(options), backend, options.signal)).kind, "ready");
    assert.deepEqual(backend.frames[3]?.params, { threadId: THREAD, name: title });
    assert.equal(backend.store.get(THREAD)?.name, expected);
  }
});

test("named Codex start refuses invalid input, stale admission, a relay, or another store's auth", BOUNDED, async (t) => {
  const backend = await fakeBackend(t);
  const { options, status, controller, ready } = fixture(backend.endpoint);
  const refuses = async (input: PrepareNamedNativeCodexThreadOptions, reason: string) => {
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(input), backend, input.signal), {
      kind: "failed", reason, startMayHaveRun: false,
    });
  };
  for (const title of ["   ", "a".repeat(1025), "🚀".repeat(257), "line\nbreak", "\uD800", "nul\0"]) {
    await refuses({ ...options, title }, "invalid-input");
  }
  for (const workspace of ["relative", `${WORKSPACE}\0`, `${WORKSPACE}\uD800`]) {
    await refuses({ ...options, workspace }, "invalid-input");
  }
  for (const flag of ["stopRequested", "exitObserved", "settled", "readerErrorObserved"] as const) {
    status[flag] = true;
    await refuses(options, "not-current");
    status[flag] = false;
  }
  await refuses({ ...options, isCurrent: () => { throw new Error(`private ${TITLE}`); } }, "not-current");
  const withReady = (value: OwnedCodexBackendReady) => ({ ...options, lease: { ...options.lease, readiness: Promise.resolve(value) } });
  await refuses(withReady({ ...ready, endpoint: backend.endpoint.replace("127.0.0.1", "localhost") }), "endpoint-invalid");
  await refuses(withReady({ ...ready, readObserverBearer: () => "" }), "endpoint-invalid");
  await refuses(withReady({ ...ready, tuiRootFacts: {} as NonNullable<OwnedCodexBackendReady["tuiRootFacts"]> }), "endpoint-invalid");
  await refuses({ ...options, lease: { ...options.lease, readiness: Promise.reject(new Error("private readiness failure")) } }, "readiness-failed");
  assert.deepEqual(backend.upgrades, []);
  await refuses(withReady({ ...ready, readObserverBearer: () => "another-store" }), "connection");
  assert.equal(backend.upgrades.length, 1);
  controller.abort();
  await refuses(options, "aborted");
  assert.deepEqual(backend.frames, []);
});

test("named Codex start does not name an external, mislabeled, nonempty, or unsupported thread", BOUNDED, async (t) => {
  for (const result of [
    { cwd: OTHER_WORKSPACE, thread: root() },
    ...[
      { id: "latest" }, { cwd: OTHER_WORKSPACE }, { source: "cli" }, { name: CANONICAL_TITLE }, { name: "" }, { name: false },
      { parentThreadId: UNRELATED }, { forkedFromId: UNRELATED }, { attachedToThreadId: UNRELATED },
      { ephemeral: true }, { historyMode: "legacy" }, { historyMode: undefined },
      { preview: "Not ours" }, { turns: [{ id: UNRELATED }] }, { status: { type: "active" } },
    ].map((delta) => ({ cwd: WORKSPACE, thread: { ...root(), ...delta } })),
  ]) {
    const backend = await fakeBackend(t, { "thread/start": (frame, socket) => ok(socket, frame, result) });
    const { options } = fixture(backend.endpoint);
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
      kind: "failed", reason: "start-unconfirmed", startMayHaveRun: true,
    });
    assert.deepEqual(backend.methods(), START);
    assert.equal(backend.store.size, 1);
    assert.equal(backend.store.get(UNRELATED), backend.other);
  }
});

test("named Codex start rejects read-back without the exact UUID, session, workspace, and provider-canonical name", BOUNDED, async (t) => {
  for (const delta of [
    { id: UNRELATED }, { sessionId: UNRELATED }, { cwd: OTHER_WORKSPACE }, { parentThreadId: UNRELATED }, { source: "exec" },
    { ephemeral: true }, { historyMode: "legacy" }, { name: null }, { name: undefined }, { name: TITLE }, { name: CANONICAL_TITLE.slice(0, -1) },
  ]) {
    const backend = await fakeBackend(t, {
      "thread/read": (frame, socket) => ok(socket, frame, { thread: { ...root(), name: CANONICAL_TITLE, ...delta } }),
    });
    const { options } = fixture(backend.endpoint);
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
      kind: "failed", reason: "read-back-unconfirmed", startMayHaveRun: true,
    });
    assert.deepEqual(backend.methods(), READ);
    assert.equal(backend.upgrades.length, 1);
  }
});

test("named Codex start fails closed on provider refusals and contradictory acknowledgements without replay", BOUNDED, async (t) => {
  for (const [method, reason, methods] of [
    ["initialize", "handshake", ["initialize"]], ["thread/start", "start-unconfirmed", START],
    ["thread/name/set", "name-unconfirmed", NAME], ["thread/read", "read-back-unconfirmed", READ],
  ] as const) {
    const backend = await fakeBackend(t, { [method]: refused });
    const { options } = fixture(backend.endpoint);
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
      kind: "failed", reason, startMayHaveRun: method !== "initialize",
    });
    assert.equal((await prepareNamedNativeCodexThread(options).outcome).kind, "failed");
    assert.deepEqual(backend.methods(), methods);
    assert.equal(backend.upgrades.length, 1);
  }
  const backend = await fakeBackend(t, {
    "thread/name/set": (frame, socket) => socket.send(JSON.stringify({ id: frame.id, result: {}, error: {} })),
  });
  const { options } = fixture(backend.endpoint);
  assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
    kind: "failed", reason: "name-unconfirmed", startMayHaveRun: true,
  });
  assert.deepEqual(backend.methods(), NAME);
});

test("named Codex start fences stale writes, including retirement during the last read", BOUNDED, async (t) => {
  for (const [method, methods] of [["initialize", HANDSHAKE], ["thread/start", START], ["thread/name/set", NAME], ["thread/read", READ]] as const) {
    let guardsAfterMethod = 0;
    let atFence = false;
    const atReply = (socket: WebSocket, frame: Frame, result: Frame) => { atFence = true; ok(socket, frame, result); };
    const backend = await fakeBackend(t, {
      [method]: (frame, socket) => atReply(socket, frame,
        method === "initialize" ? { userAgent: "synthetic" }
          : method === "thread/start" ? { thread: root(), cwd: WORKSPACE }
            : method === "thread/read" ? { thread: { ...root(), name: CANONICAL_TITLE } } : {}),
      ...(method === "thread/read" ? { "thread/name/set": (frame, socket) => ok(socket, frame, {}) } : {}),
    });
    const { options, status } = fixture(backend.endpoint, {
      isCurrent: () => {
        if (atFence && ++guardsAfterMethod === (method === "initialize" ? 2 : 1)) {
          // The guard can retire the lease synchronously and still return true.
          status.identity = { ...status.identity, generation: status.identity.generation + 1 };
        }
        return true;
      },
    });
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
      kind: "failed", reason: "not-current", startMayHaveRun: method !== "initialize",
    });
    assert.deepEqual(backend.methods(), methods);
  }
});

test("named Codex start remains failed on abort, timeout, socket loss, and send errors", BOUNDED, async (t) => {
  for (const reason of ["aborted", "timeout", "connection"] as const) {
    const backend = await fakeBackend(t, {
      "thread/name/set": (_frame, socket) => {
        if (reason === "aborted") controller.abort(new Error("private abort reason"));
        if (reason === "connection") socket.terminate();
        // A silent provider times out; no fallback or retry.
      },
    });
    const { options, controller } = fixture(backend.endpoint, { timeoutMs: 400 });
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
      kind: "failed", reason, startMayHaveRun: true,
    });
    assert.deepEqual(backend.methods(), NAME);
  }
  const send = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: Parameters<typeof send>) {
    if (JSON.parse(String(args[0])).method === "thread/start") throw new Error("private transport detail");
    return send.apply(this, args);
  });
  const backend = await fakeBackend(t);
  const { options } = fixture(backend.endpoint);
  assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
    kind: "failed", reason: "connection", startMayHaveRun: true,
  });
  assert.deepEqual(backend.methods(), HANDSHAKE);
});

test("named Codex start needs the final write to settle even after a valid read-back", BOUNDED, async (t) => {
  const backend = await fakeBackend(t);
  const send = WebSocket.prototype.send;
  let finishReadWrite: ((error: Error) => void) | undefined;
  let sawReadReply!: (socket: WebSocket) => void;
  const readReply = new Promise<WebSocket>((resolve) => { sawReadReply = resolve; });
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, ...args: Parameters<typeof send>) {
    const frame = JSON.parse(String(args[0])) as Frame;
    if (frame.method === "thread/read") {
      finishReadWrite = args[1] as (error: Error) => void;
      this.once("message", () => sawReadReply(this)); // after the connector's own handler
      return send.call(this, args[0], {});
    }
    return send.apply(this, args);
  });
  const { options } = fixture(backend.endpoint);
  const attempt = prepareNamedNativeCodexThread(options);
  assert.equal((await readReply).readyState, WebSocket.OPEN);
  assert.ok(finishReadWrite);
  finishReadWrite(new Error("private async write failure"));
  assert.deepEqual(await settled(attempt, backend, options.signal), {
    kind: "failed", reason: "connection", startMayHaveRun: true,
  });
  assert.deepEqual(backend.methods(), READ);
});

test("named Codex start cannot continue after its close edge or beyond the monotonic deadline", BOUNDED, async (t) => {
  for (const reason of ["aborted", "timeout"] as const) {
    let now = 10;
    const restoreClock = t.mock.method(performance, "now", () => now);
    const backend = await fakeBackend(t, {
      "thread/read": (frame, socket) => {
        if (reason === "timeout") now += 5_000;
        ok(socket, frame, { thread: { ...root(), name: CANONICAL_TITLE } });
      },
    });
    const { options, controller } = fixture(backend.endpoint, { timeoutMs: 5_000 });
    const terminate = WebSocket.prototype.terminate;
    const restoreTerminate = t.mock.method(WebSocket.prototype, "terminate", function (this: WebSocket) {
      // Retire in the interval after read-back passed but before the client close event.
      if (reason === "aborted" && this.url === `${backend.endpoint}/rpc`) queueMicrotask(() => controller.abort());
      return terminate.call(this);
    });
    assert.deepEqual(await settled(prepareNamedNativeCodexThread(options), backend, options.signal), {
      kind: "failed", reason, startMayHaveRun: true,
    });
    assert.deepEqual(backend.methods(), READ);
    restoreTerminate.mock.restore();
    restoreClock.mock.restore();
  }
});
