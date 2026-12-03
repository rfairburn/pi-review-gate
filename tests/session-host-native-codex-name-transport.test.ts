import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import type { IncomingMessage } from "node:http";
import test, { type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import type { OwnedCodexBackendReady, OwnedCodexBackendStatus } from "../src/session-host/native-codex-backend";
import {
  renameNativeCodexThread,
  type NativeCodexThreadRenameAttempt,
  type NativeCodexThreadRenameOptions,
} from "../src/session-host/native-codex-name-transport";

const TOKEN = "synthetic-name-capability";
const THREAD = "019a0000-0000-7000-8000-00000000c903";
const OTHER_THREAD = "019a0000-0000-7000-8000-00000000c904";
const NAME = 'Plan "A" — 日本語 \u{1F680}';
const BOUNDED_TEST = { timeout: 4_000 };

type Frame = Record<string, unknown>;
type Handler = (frame: Frame, socket: WebSocket) => void;

async function fakeBackend(
  t: TestContext,
  rename: Handler = (frame, socket) => reply(socket, frame, { result: {} }),
  initialize: Handler = (frame, socket) => reply(socket, frame, { result: { userAgent: "synthetic" } }),
) {
  const frames: Frame[] = [];
  const upgrades: { url: string | undefined; authorization: string | undefined }[] = [];
  const peerClosures: Promise<unknown>[] = [];
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: ({ req }: { req: IncomingMessage }) => {
      upgrades.push({ url: req.url, authorization: req.headers.authorization });
      return req.url === "/rpc" && req.headers.authorization === `Bearer ${TOKEN}`;
    },
  });
  t.after(async () => {
    // Failure-path backstop; on passing paths settled() already proved zero clients.
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.equal(server.address(), null);
  });
  server.on("connection", (socket) => {
    peerClosures.push(once(socket, "close"));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      if (frame.method === "initialize") initialize(frame, socket);
      if (frame.method === "thread/name/set") rename(frame, socket);
    });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `ws://127.0.0.1:${address.port}`;
  return {
    frames, upgrades, endpoint,
    methods: () => frames.map((frame) => frame.method),
    async settled() {
      await Promise.all(peerClosures);
      assert.equal(server.clients.size, 0);
    },
  };
}

function reply(socket: WebSocket, frame: Frame, payload: Frame): void {
  socket.send(JSON.stringify({ id: frame.id, ...payload })); // Codex can omit jsonrpc.
}

function fixture(endpoint: string, overrides: Partial<NativeCodexThreadRenameOptions> = {}) {
  const identity = { leaseId: "row-codex-lease", generation: 3 };
  const status: { -readonly [K in keyof OwnedCodexBackendStatus]: OwnedCodexBackendStatus[K] } = {
    identity, phase: "ready", ready: true, stopRequested: false, exitObserved: false, settled: false,
    readinessFailure: undefined, childWitnessed: true, spawnObserved: true, spawnFailureObserved: false,
    stdoutEnded: false, stderrEnded: false, terminationAttempted: false, terminationFailed: false,
    forceEscalationAttempted: false, childErrorObserved: false, readerErrorObserved: false,
  };
  const ready: OwnedCodexBackendReady = {
    endpoint, readObserverBearer: () => TOKEN, createTuiConnection: () => assert.fail("TUI lane must not be read"),
  };
  const controller = new AbortController();
  const options: NativeCodexThreadRenameOptions = {
    lease: { identity, readiness: Promise.resolve(ready), status: () => ({ ...status }) },
    threadId: THREAD, name: NAME, isCurrent: () => true, signal: controller.signal, timeoutMs: 2_000,
    ...overrides,
  };
  return { options, status, ready, controller };
}

type FakeBackend = Awaited<ReturnType<typeof fakeBackend>>;

async function settled(attempt: NativeCodexThreadRenameAttempt, backend: FakeBackend, signal?: AbortSignal) {
  const outcome = await attempt.outcome;
  await attempt.socketClosed;
  await backend.settled();
  if (signal) assert.deepEqual(getEventListeners(signal, "abort"), []);
  return outcome;
}

const HANDSHAKE = ["initialize", "initialized"];
const RENAME = [...HANDSHAKE, "thread/name/set"];

test("native Codex rename writes exactly one authenticated exact-thread request; ignores server methods and other ids", BOUNDED_TEST, async (t) => {
  const backend = await fakeBackend(t, (frame, socket) => {
    reply(socket, frame, { method: "item/tool/requestUserInput", params: { threadId: THREAD }, result: {} });
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: THREAD, name: "Not evidence" } }));
    socket.send(JSON.stringify({ id: "wrong-id", result: {} }));
    reply(socket, frame, { result: {} });
  });
  const { options } = fixture(backend.endpoint);
  assert.deepEqual(await settled(renameNativeCodexThread(options), backend, options.signal), { kind: "accepted" });
  assert.deepEqual(backend.upgrades, [{ url: "/rpc", authorization: `Bearer ${TOKEN}` }]);
  assert.deepEqual(backend.methods(), RENAME);
  const [initialize, initialized, rename] = backend.frames;
  assert.equal((initialize?.params as { clientInfo: Frame }).clientInfo.name, "codex-backend");
  assert.notEqual((initialize?.params as { capabilities: Frame }).capabilities.experimentalApi, true);
  assert.deepEqual(initialized, { jsonrpc: "2.0", method: "initialized" });
  assert.equal(typeof rename?.id, "string");
  assert.notEqual(rename?.id, initialize?.id);
  assert.deepEqual(rename, { jsonrpc: "2.0", id: rename?.id, method: "thread/name/set", params: { threadId: THREAD, name: NAME } });
});

test("native Codex rename refuses invalid admission, stale leases and non-private endpoints without dialing", BOUNDED_TEST, async (t) => {
  const backend = await fakeBackend(t);
  const { options, status, ready, controller } = fixture(backend.endpoint);
  const refused = async (input: NativeCodexThreadRenameOptions, reason: string) => {
    assert.deepEqual(await settled(renameNativeCodexThread(input), backend, input.signal), { kind: "not-sent", reason });
  };
  for (const threadId of ["latest", ` ${THREAD}`, `${THREAD}\n`]) await refused({ ...options, threadId }, "invalid-input");
  for (const name of ["", " x ", "line\nbreak", "x".repeat(257), "high\uD800", "low\uDC00"]) {
    await refused({ ...options, name }, "invalid-input");
  }
  await refused({ ...options, isCurrent: undefined as never }, "invalid-input");
  await refused({ ...options, isCurrent: () => false }, "not-current");
  for (const flag of ["stopRequested", "exitObserved", "settled"] as const) {
    status[flag] = true;
    await refused(options, "not-current");
    status[flag] = false;
  }
  await refused({ ...options, lease: { ...options.lease, readiness: Promise.resolve({ ...ready, endpoint: backend.endpoint.replace("127.0.0.1", "localhost") }) } }, "endpoint-invalid");
  await refused({ ...options, lease: { ...options.lease, readiness: Promise.resolve({ ...ready, readObserverBearer: () => "" }) } }, "endpoint-invalid");
  controller.abort();
  await refused(options, "aborted");
  assert.deepEqual(backend.upgrades, []);
  assert.deepEqual(backend.frames, []);
});

test("native Codex rename refuses a switch or lease retirement at the write edge", BOUNDED_TEST, async (t) => {
  for (const cause of ["switch", "generation", "abort", "throw"] as const) {
    let afterInitialize = false;
    let guardsAfterInitialize = 0;
    let rowThread = THREAD;
    const backend = await fakeBackend(t, undefined, (frame, socket) => {
      afterInitialize = true;
      reply(socket, frame, { result: {} });
    });
    const { options, status, controller } = fixture(backend.endpoint, {
      isCurrent: () => {
        // First guard after the initialize reply permits the initialized notification.
        // Refuse or retire synchronously in the very next guard, at the rename write.
        if (afterInitialize && ++guardsAfterInitialize === 2) {
          if (cause === "switch") rowThread = OTHER_THREAD;
          if (cause === "generation") status.identity = { ...status.identity, generation: status.identity.generation + 1 };
          if (cause === "abort") controller.abort();
          if (cause === "throw") throw new Error("private host detail");
        }
        return rowThread === THREAD;
      },
    });
    assert.deepEqual(await settled(renameNativeCodexThread(options), backend, options.signal), {
      kind: "not-sent", reason: cause === "abort" ? "aborted" : "not-current",
    }, cause);
    assert.equal(guardsAfterInitialize, 2, cause);
    assert.deepEqual(backend.methods(), HANDSHAKE, cause);
  }
});

test("native Codex rename bounds lease readiness and handshake; refusal never falls back or writes a rename", BOUNDED_TEST, async (t) => {
  const backend = await fakeBackend(t, undefined, () => { /* silent initialize */ });
  const { options, ready } = fixture(backend.endpoint);
  const pendingLease = { ...options.lease, readiness: new Promise<OwnedCodexBackendReady>(() => {}) };
  const pendingController = new AbortController();
  const pending = renameNativeCodexThread({ ...options, lease: pendingLease, signal: pendingController.signal });
  assert.equal(getEventListeners(pendingController.signal, "abort").length, 1);
  pendingController.abort();
  assert.deepEqual(await settled(pending, backend, pendingController.signal), { kind: "not-sent", reason: "aborted" });
  assert.deepEqual(await settled(renameNativeCodexThread({ ...options, lease: pendingLease, timeoutMs: 20 }), backend, options.signal), { kind: "not-sent", reason: "timeout" });
  const failedLease = { ...options.lease, readiness: Promise.reject(new Error("private readiness failure")) };
  assert.deepEqual(await settled(renameNativeCodexThread({ ...options, lease: failedLease }), backend, options.signal), { kind: "not-sent", reason: "readiness-failed" });
  assert.deepEqual(backend.upgrades, []);

  const wrongBearer = { ...options.lease, readiness: Promise.resolve({ ...ready, readObserverBearer: () => "incorrect" }) };
  assert.deepEqual(await settled(renameNativeCodexThread({ ...options, lease: wrongBearer }), backend, options.signal), { kind: "not-sent", reason: "connection" });
  assert.deepEqual(backend.frames, []);
  assert.deepEqual(await settled(renameNativeCodexThread({ ...options, timeoutMs: 400 }), backend, options.signal), { kind: "not-sent", reason: "timeout" });
  assert.deepEqual(backend.methods(), ["initialize"]);
  assert.equal(backend.upgrades.length, 2);
});

test("native Codex rename never treats a contradictory, nonempty, foreign, or error reply as an ack or replays", BOUNDED_TEST, async (t) => {
  const providerError = { code: -32603, message: "private provider detail" };
  for (const response of [
    { jsonrpc: "2.0", result: {}, error: providerError },
    { result: { name: NAME } },
    { result: [] },
    { jsonrpc: "1.0", result: {} },
    { error: providerError },
  ]) {
    const backend = await fakeBackend(t, (frame, socket) => reply(socket, frame, response));
    const { options } = fixture(backend.endpoint);
    assert.deepEqual(await settled(renameNativeCodexThread(options), backend, options.signal), { kind: "unknown", reason: "unconfirmed-reply" });
    assert.deepEqual(backend.methods(), RENAME);
    assert.equal(backend.upgrades.length, 1);
  }
});

test("native Codex rename stays unknown on loss, abort, a switched row, or uncorrelated traffic", BOUNDED_TEST, async (t) => {
  for (const cause of ["connection", "aborted", "not-current", "timeout"] as const) {
    let selection = 3;
    const backend = await fakeBackend(t, (frame, socket) => {
      if (cause === "connection") socket.terminate();
      if (cause === "aborted") controller.abort();
      if (cause === "not-current") {
        selection += 2; // away and back to the same thread, but a new selection epoch
        reply(socket, frame, { jsonrpc: "2.0", result: {} });
      }
      if (cause === "timeout") {
        socket.send(JSON.stringify({ id: "not-our-id", result: {} }));
        reply(socket, frame, { method: "item/tool/requestUserInput", params: {}, result: {} });
        socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: THREAD, name: NAME } }));
      }
    });
    const { options, controller } = fixture(backend.endpoint, { isCurrent: () => selection === 3, timeoutMs: 450 });
    assert.deepEqual(await settled(renameNativeCodexThread(options), backend, options.signal), { kind: "unknown", reason: cause });
    assert.deepEqual(backend.methods(), RENAME, cause);
    assert.equal(backend.upgrades.length, 1, cause);
  }
});

test("native Codex rename does not accept a correlated ack past its monotonic deadline", BOUNDED_TEST, async (t) => {
  let now = 10;
  t.mock.method(performance, "now", () => now);
  const backend = await fakeBackend(t, (frame, socket) => {
    now += 5_000;
    reply(socket, frame, { result: {} });
  });
  const { options } = fixture(backend.endpoint, { timeoutMs: 5_000 });
  // The test itself is bounded below the wall timer. Only the reply-time
  // deadline check can classify this otherwise valid acknowledgement as late.
  assert.deepEqual(await settled(renameNativeCodexThread(options), backend, options.signal), { kind: "unknown", reason: "timeout" });
  assert.deepEqual(backend.methods(), RENAME);
  assert.equal(backend.upgrades.length, 1);
});
