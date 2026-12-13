/**
 * Focused real-socket tests for the authenticated bounded local status broker
 * (src/session-host/broker.ts, issue #323).
 *
 * These tests exercise real local net server/client Unix sockets, scoped
 * transport-branch seams, and a guarded real Windows named pipe against the
 * broker and shared protocol. They are focused IPC checks; they do not claim
 * completion of native-host integration.
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test, { afterEach } from "node:test";
import { __test as brokerTest, createStatusBroker as createStatusBrokerImpl, type StatusBroker, type StatusBrokerOptions } from "../src/session-host/broker";
import type { NativeReviewStatusBroker } from "../src/session-host/broker";
import { decodeNativeHookAck, encodeNativeHookFrame, type NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import { decodeNativeMcpServerFrame, encodeNativeMcpHello, type NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import {
  decodeNativeReviewServerFrame,
  encodeNativeReviewRequestFrame,
  type NativeReviewBootstrap,
} from "../src/session-host/native-review-hook-protocol";
import {
  type SessionHostBootstrap,
  type SessionHostNativeSession,
  type SessionHostStatus,
  MAX_STATUS_FRAME_BYTES,
  decodeFrame,
  encodeFrame,
  parseBootstrap,
  parseShutdownAck,
  type SessionSpawnInput,
  type SessionSpawnOutcome,
} from "../src/session-host/protocol";
import { __test as payloadTest, stageSessionHostPayload, type StagedSessionHostPayload } from "../src/session-host/payload";
import {
  SessionHostsResultAssembler,
  type SessionHostHostsResult,
  type SessionHostsSnapshot,
} from "../src/session-host/protocol";

// #911/#912: the Windows Claude protected daemon inbox announcement cases ride
// this already Windows-classified entry point so they run wherever it runs
// (full-file on the Windows acceptance job, and in the Linux/macOS full suite).
// They reuse this file's bind/connect address shim and keep their own cleanup
// scoped inside their own suite.
import "./native-windows-claude-daemon-inbox-announcement.cases";
import "./session-host-native-windows-claude-daemon-inbox-announcement.cases";

const INSTANCE_A = "11111111-1111-4111-8111-111111111111";
const INSTANCE_B = "22222222-2222-4222-8222-222222222222";
const INSTANCE_C = "33333333-3333-4333-8333-333333333333";
const WINDOWS_PIPE_ADDRESS = /^\\\\\.\\pipe\\prg-st-[0-9a-f]{32}$/;

// The isolated worker root is deliberately longer than macOS's sun_path. The
// tests still create every socket inode below this root: only the address sent
// to bind/connect is expressed relative to the already-rooted process cwd.
function rootRelativeSocketAddress(address: string): string {
  if (WINDOWS_PIPE_ADDRESS.test(address)) return address;
  const relative = path.relative(process.cwd(), address);
  if (path.isAbsolute(address) && relative && relative !== ".." && !relative.startsWith(`..${path.sep}`)
    && Buffer.byteLength(address, "utf8") > 100) return `./${relative}`;
  return address;
}

function rootRelativeSocketArgument(value: unknown): unknown {
  if (typeof value === "string") return rootRelativeSocketAddress(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const options = value as Record<string, unknown>;
    if (typeof options.path === "string") return { ...options, path: rootRelativeSocketAddress(options.path) };
  }
  return value;
}

function rootRelativeSocketConnectArgument(value: unknown): unknown {
  if (Array.isArray(value) && value.length > 0) {
    // Node normalizes net.connect(string) into an options array carrying a
    // private symbol marker; mutate only the path option to preserve it.
    value[0] = rootRelativeSocketArgument(value[0]);
    return value;
  }
  if (typeof value === "string") return { path: rootRelativeSocketAddress(value) };
  return rootRelativeSocketArgument(value);
}

const originalServerListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]): net.Server {
  args[0] = rootRelativeSocketArgument(args[0]);
  return Reflect.apply(originalServerListen, this, args) as net.Server;
} as typeof net.Server.prototype.listen;

const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
  args[0] = rootRelativeSocketConnectArgument(args[0]);
  return Reflect.apply(originalSocketConnect, this, args) as net.Socket;
} as typeof net.Socket.prototype.connect;

const SOCKET_CLOSE_DEADLINE_MS = 4000;
const ALLOWED_REJECTION_ERROR_CODES = ["EPIPE", "ECONNRESET"] as const;

interface TrackedClient {
  errors: Error[];
  expectedErrors: Set<Error>;
  errorWaiters: Set<(error: Error) => void>;
  closeWaiters: Set<(hadError: boolean) => void>;
  closePromise: Promise<void>;
  resolveClose: () => void;
  closed: boolean;
  closedWithError: boolean;
  cleanupStarted: boolean;
}

const clients = new Map<net.Socket, TrackedClient>();
const brokers = new Set<StatusBroker>();
const replacementServers = new Set<net.Server>();
const replacementServerErrors = new Map<net.Server, Error[]>();
const replacementServerCleanupStarted = new Set<net.Server>();
interface OwnedEntryIdentity { dev: number; ino: number; }
const ownedFiles = new Map<string, OwnedEntryIdentity>();
const ownedDirectories = new Map<string, OwnedEntryIdentity>();

function trackClient(socket: net.Socket): net.Socket {
  let resolveClose!: () => void;
  const closePromise = new Promise<void>((resolve) => { resolveClose = resolve; });
  const state: TrackedClient = {
    errors: [],
    expectedErrors: new Set(),
    errorWaiters: new Set(),
    closeWaiters: new Set(),
    closePromise,
    resolveClose,
    closed: false,
    closedWithError: false,
    cleanupStarted: false,
  };
  clients.set(socket, state);
  socket.on("error", (error: Error) => {
    if (!state.cleanupStarted) state.errors.push(error);
    for (const waiter of [...state.errorWaiters]) waiter(error);
  });
  socket.on("close", (hadError: boolean) => {
    state.closed = true;
    state.closedWithError = hadError;
    state.resolveClose();
    for (const waiter of [...state.closeWaiters]) waiter(hadError);
  });
  return socket;
}

function expectClientClose(
  socket: net.Socket,
  write?: () => void,
  allowedErrorCodes: readonly string[] = [],
  timeoutMs = SOCKET_CLOSE_DEADLINE_MS,
): Promise<void> {
  const state = clients.get(socket);
  if (!state) throw new Error("test helper: socket was not registered for cleanup");
  const allowed = new Set(allowedErrorCodes);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      state.errorWaiters.delete(onError);
      state.closeWaiters.delete(onClose);
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && allowed.has(code)) {
        state.expectedErrors.add(error);
        return;
      }
      finish(new Error(`test helper: unexpected socket error ${code ?? "unknown"}`, { cause: error }));
    };
    const onClose = (hadError: boolean) => {
      if (hadError && state.expectedErrors.size === 0) {
        finish(new Error("test helper: socket closed with an unclassified error"));
      } else {
        finish();
      }
    };
    state.errorWaiters.add(onError);
    state.closeWaiters.add(onClose);
    for (const error of state.errors) {
      if (!state.expectedErrors.has(error)) onError(error);
      if (settled) return;
    }
    if (state.closed) {
      if (write) finish(new Error("test helper: socket closed before the expected write"));
      else if (state.closedWithError && state.expectedErrors.size === 0) {
        finish(new Error("test helper: socket closed with an unclassified error"));
      } else finish();
      return;
    }
    timer = setTimeout(() => finish(new Error("test helper: socket did not close before its deadline")), timeoutMs);
    if (write) {
      try {
        write();
      } catch (error) {
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
        if (code && allowed.has(code) && error instanceof Error) state.expectedErrors.add(error);
        else finish(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });
}

function expectBrokerRejection(socket: net.Socket, write: () => void): Promise<void> {
  return expectClientClose(socket, write, ALLOWED_REJECTION_ERROR_CODES);
}

function ownFile(file: string): string {
  const stats = fs.lstatSync(file);
  if (stats.isDirectory()) throw new Error(`test fixture expected an owned file: ${file}`);
  ownedFiles.set(file, { dev: stats.dev, ino: stats.ino });
  return file;
}

function ownDirectory(directory: string): string {
  const stats = fs.lstatSync(directory);
  if (!stats.isDirectory()) throw new Error(`test fixture expected an owned directory: ${directory}`);
  ownedDirectories.set(directory, { dev: stats.dev, ino: stats.ino });
  return directory;
}

function trackReplacementServer(server: net.Server): net.Server {
  replacementServers.add(server);
  replacementServerErrors.set(server, []);
  server.on("error", (error: Error) => {
    if (!replacementServerCleanupStarted.has(server)) replacementServerErrors.get(server)?.push(error);
  });
  return server;
}

async function createStatusBroker(options?: StatusBrokerOptions): Promise<StatusBroker> {
  brokerTest.setSocketPathLimitForTests(4096);
  const broker = await createStatusBrokerImpl(options);
  brokers.add(broker);
  if (!WINDOWS_PIPE_ADDRESS.test(broker.socketPath)) {
    ownDirectory(path.dirname(broker.socketPath));
    ownFile(broker.socketPath);
  }
  return broker;
}

interface FilesystemCall {
  name: string;
  args: unknown[];
}

async function withFilesystemCallSpy<T>(run: (calls: FilesystemCall[]) => Promise<T>): Promise<T> {
  const fsModule = require("node:fs") as Record<string, unknown>;
  const names = [
    "chmodSync", "linkSync", "lstatSync", "mkdirSync", "renameSync", "rmdirSync",
    "statSync", "unlinkSync", "mkdtempSync", "realpathSync",
  ];
  const calls: FilesystemCall[] = [];
  const originals = new Map<string, unknown>();
  for (const name of names) {
    const original = fsModule[name];
    if (typeof original !== "function") throw new Error(`test setup: node:fs.${name} is unavailable`);
    originals.set(name, original);
    fsModule[name] = (...args: unknown[]) => {
      calls.push({ name, args });
      return Reflect.apply(original, fsModule, args);
    };
  }
  try {
    return await run(calls);
  } finally {
    for (const [name, original] of originals) fsModule[name] = original;
  }
}

async function withDeadline<T>(promise: Promise<T>, label: string, timeoutMs = SOCKET_CLOSE_DEADLINE_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`test cleanup: ${label} exceeded its deadline`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

afterEach(async () => {
  for (const handle of stagedPayloadOwnership.splice(0)) {
    try {
      handle.discard(); // Releases the continuity pin; preserved/replaced entries stay put.
    } catch {
      // Teardown releases ownership only; it never asserts on payload state.
    }
  }
  brokerTest.setSpawnTimeoutForTests(undefined);
  brokerTest.setSocketPathLimitForTests(undefined);
  brokerTest.setPlatformForTests(undefined);
  brokerTest.setCreateServerForTests(undefined);
  brokerTest.setWindowsPipeTimeoutsForTests(undefined, undefined);
  const unexpectedErrors = [
    ...[...clients.values()].flatMap((state) => {
      const errors = state.errors.filter((error) => !state.expectedErrors.has(error));
      if (state.closedWithError && state.expectedErrors.size === 0) {
        errors.push(new Error("client socket closed with an unclassified error"));
      }
      return errors;
    }),
    ...[...replacementServerErrors.values()].flat(),
  ];
  for (const state of clients.values()) state.cleanupStarted = true;
  for (const server of replacementServers) replacementServerCleanupStarted.add(server);

  const cleanupErrors: Error[] = [];
  for (const broker of brokers) {
    try { await withDeadline(broker.dispose(), "broker dispose"); }
    catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
  }
  for (const socket of clients.keys()) {
    if (!socket.destroyed) socket.destroy();
  }
  for (const server of replacementServers) {
    if (!server.listening) continue;
    try {
      await withDeadline(new Promise<void>((resolve, reject) => {
        try {
          server.close((error) => error ? reject(error) : resolve());
        } catch (error) {
          reject(error);
        }
      }), "replacement server close");
    } catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
  }
  try {
    await withDeadline(Promise.all([...clients.values()].map((state) => state.closePromise)).then(() => undefined), "client close");
  } catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }

  for (const [file, identity] of ownedFiles) {
    try {
      const stats = fs.lstatSync(file);
      if (stats.dev === identity.dev && stats.ino === identity.ino && !stats.isDirectory()) fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
  for (const [directory, identity] of [...ownedDirectories].sort(([left], [right]) => right.length - left.length)) {
    try {
      const stats = fs.lstatSync(directory);
      if (stats.dev === identity.dev && stats.ino === identity.ino && stats.isDirectory()) fs.rmdirSync(directory);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  clients.clear();
  brokers.clear();
  replacementServers.clear();
  replacementServerErrors.clear();
  replacementServerCleanupStarted.clear();
  ownedFiles.clear();
  ownedDirectories.clear();
  if (unexpectedErrors.length > 0 || cleanupErrors.length > 0) {
    throw new AggregateError([...unexpectedErrors, ...cleanupErrors], "test fixture errors or cleanup failures");
  }
});

function disposeBroker(broker: StatusBroker, label = "broker dispose"): Promise<void> {
  return withDeadline(broker.dispose(), label);
}

async function listenReplacementServer(server: net.Server, socketPath: string): Promise<void> {
  const listening = once(server, "listening");
  server.listen(socketPath);
  await withDeadline(listening.then(() => undefined), "replacement server listen");
}

function statusFrame(bootstrap: SessionHostBootstrap, fields: {
  sequence: number;
  instanceId?: string;
  generation?: string;
  busy?: boolean | null;
  pendingInput?: boolean | null;
  inputSurface?: boolean;
  activity?: string[];
  nativeSession?: SessionHostNativeSession | null;
}): SessionHostStatus {
  return {
    version: 1,
    type: "status",
    instanceId: fields.instanceId ?? bootstrap.instanceId,
    generation: fields.generation ?? bootstrap.generation,
    sequence: fields.sequence,
    busy: fields.busy ?? null,
    pendingInput: fields.pendingInput ?? null,
    inputSurface: fields.inputSurface ?? false,
    activity: fields.activity ?? [],
    ...(fields.nativeSession === undefined ? {} : { nativeSession: fields.nativeSession }),
  };
}

function helloFrame(bootstrap: SessionHostBootstrap, overrides?: {
  instanceId?: string;
  generation?: string;
  token?: string;
  capabilities?: string[];
}) {
  return {
    version: 1 as const,
    type: "hello" as const,
    instanceId: overrides?.instanceId ?? bootstrap.instanceId,
    generation: overrides?.generation ?? bootstrap.generation,
    token: overrides?.token ?? bootstrap.token,
    ...(overrides?.capabilities === undefined ? {} : { capabilities: overrides.capabilities }),
  };
}

/** Ownership handles staged by this test, released in teardown so no pin outlives its test. */
const stagedPayloadOwnership: StagedSessionHostPayload[] = [];

/** Stages one exact prompt in the registration's private namespace and returns only its wire reference. */
function spawnPayload(bootstrap: SessionHostBootstrap, prompt: string): { name: string; size: number; sha256: string } {
  assert.equal(typeof bootstrap.payloadDir, "string", "the production broker advertises a payload namespace");
  const staged = stageSessionHostPayload(bootstrap.payloadDir as string, JSON.stringify(prompt));
  stagedPayloadOwnership.push(staged);
  return staged.descriptor;
}

interface Recorded {
  statuses: SessionHostStatus[];
  disconnects: number;
  throwOnStatusOnce: boolean;
  throwOnDisconnect: boolean;
  handlers: { onStatus: (status: SessionHostStatus) => void; onDisconnect: () => void };
}

function recording(): Recorded {
  const recorded: Recorded = {
    statuses: [],
    disconnects: 0,
    throwOnStatusOnce: false,
    throwOnDisconnect: false,
    handlers: { onStatus: () => undefined, onDisconnect: () => undefined },
  };
  recorded.handlers.onStatus = (status) => {
    recorded.statuses.push(status);
    if (recorded.throwOnStatusOnce) {
      recorded.throwOnStatusOnce = false;
      throw new Error("callback intentionally threw");
    }
  };
  recorded.handlers.onDisconnect = () => {
    recorded.disconnects += 1;
    if (recorded.throwOnDisconnect) throw new Error("disconnect callback intentionally threw");
  };
  return recorded;
}

async function connectClient(socketPath: string): Promise<net.Socket> {
  const socket = trackClient(net.connect(socketPath));
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onConnect = () => finish();
    const onError = (error: Error) => finish(error);
    const onClose = () => finish(new Error("test helper: socket closed before connecting"));
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
    timer = setTimeout(() => finish(new Error("test helper: socket connection timed out")), SOCKET_CLOSE_DEADLINE_MS);
  });
  return socket;
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("test helper: waitFor exceeded its deadline");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A unique, test-owned socket root directory (name kept short for the macOS socket limit). */
function makeSocketRoot(): string {
  return ownDirectory(fs.mkdtempSync(path.join(os.tmpdir(), "prg-bt-")));
}

test("rename acknowledgement policy fences request, host generation, and current native epoch", () => {
  const expected = {
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    expectedSessionId: "native-one",
    expectedSessionEpoch: 7,
  };
  const ack = {
    version: 1 as const,
    type: "rename_result" as const,
    instanceId: INSTANCE_A,
    generation: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ...expected,
    sessionId: "native-one",
    sessionEpoch: 7,
    outcome: "renamed" as const,
    reason: "none" as const,
  };
  const current = { sessionId: "native-one", epoch: 7, name: "title" };
  assert.equal(brokerTest.classifyRenameAck(ack, expected, INSTANCE_A, ack.generation, current), "matching");
  assert.equal(brokerTest.classifyRenameAck(ack, expected, INSTANCE_A, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", current), "invalid");
  assert.equal(brokerTest.classifyRenameAck({ ...ack, expectedSessionEpoch: 8 }, expected, INSTANCE_A, ack.generation, current), "invalid");
  assert.equal(brokerTest.classifyRenameAck({ ...ack, requestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, expected, INSTANCE_A, ack.generation, current), "invalid");
  assert.equal(
    brokerTest.classifyRenameAck(ack, expected, INSTANCE_A, ack.generation, { sessionId: "native-two", epoch: 8, name: "other" }),
    "stale-session",
  );
});

test("shutdown acknowledgement policy binds the request and refuses stale session success", () => {
  const expected = {
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    expectedSessionId: "native-one",
    expectedSessionEpoch: 7,
  };
  const ack = {
    version: 1 as const,
    type: "shutdown_result" as const,
    instanceId: INSTANCE_A,
    generation: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ...expected,
    outcome: "requested" as const,
    reason: "none" as const,
  };
  assert.deepEqual(parseShutdownAck(ack), ack);
  assert.equal(brokerTest.classifyShutdownAck(ack, expected, INSTANCE_A, ack.generation, {
    sessionId: "native-one", epoch: 7, name: "title",
  }), "matching");
  assert.equal(brokerTest.classifyShutdownAck(ack, expected, INSTANCE_A, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", {
    sessionId: "native-one", epoch: 7, name: "title",
  }), "invalid");
  assert.equal(brokerTest.classifyShutdownAck(ack, { ...expected, expectedSessionEpoch: 8 }, INSTANCE_A, ack.generation, {
    sessionId: "native-one", epoch: 7, name: "title",
  }), "invalid");
  assert.equal(brokerTest.classifyShutdownAck(ack, expected, INSTANCE_A, ack.generation, {
    sessionId: "native-two", epoch: 8, name: "other",
  }), "stale-session");
});

test("Windows transport uses a fresh local pipe and disposes only its own listen handle", async () => {
  const server = new net.Server();
  let listenAddress = "";
  let closeCalls = 0;
  Object.defineProperty(server, "listen", {
    value: (...args: unknown[]) => {
      listenAddress = args[0] as string;
      setImmediate(() => (args[1] as () => void)());
      return server;
    },
  });
  Object.defineProperty(server, "close", {
    value: (callback?: (error?: Error) => void) => {
      closeCalls += 1;
      setImmediate(() => {
        server.emit("close");
        callback?.();
      });
      return server;
    },
  });
  brokerTest.setPlatformForTests("win32");
  brokerTest.setCreateServerForTests(() => server);

  await withFilesystemCallSpy(async (filesystemCalls) => {
    // A relative socketRoot would fail on POSIX. Windows must not consult it or
    // touch filesystem permission/path APIs for the named-pipe address.
    const broker = await createStatusBrokerImpl({ socketRoot: "relative/unused" });
    brokers.add(broker);
    assert.match(listenAddress, WINDOWS_PIPE_ADDRESS);
    assert.equal(broker.socketPath, listenAddress);
    const registration = broker.register(INSTANCE_A, recording().handlers);
    assert.deepEqual(parseBootstrap(registration.bootstrap), registration.bootstrap);

    await disposeBroker(broker);
    assert.equal(closeCalls, 1, "the broker closes its own successful listen handle exactly once");
    assert.deepEqual(
      filesystemCalls.filter((call) => call.args.some((arg) => typeof arg === "string" && arg.includes("pipe"))),
      [],
      "named-pipe bind and disposal never inspect, unlink, or rename the pipe address as a filesystem path",
    );
    assert.deepEqual(
      filesystemCalls.filter((call) => ["linkSync", "renameSync", "statSync", "unlinkSync"].includes(call.name)),
      [],
      "the named-pipe transport performs no filesystem endpoint observation or cleanup",
    );
    assert.ok(
      filesystemCalls.every((call) => ["chmodSync", "lstatSync", "mkdtempSync", "realpathSync", "rmdirSync"].includes(call.name)),
      "only the private payload namespace uses temp-directory lifecycle APIs on Windows",
    );
  });
});

test("Windows named-pipe listen collision refuses adoption and never closes a foreign server", async () => {
  const server = new net.Server();
  let listenAddress = "";
  let closeCalls = 0;
  Object.defineProperty(server, "listen", {
    value: (...args: unknown[]) => {
      listenAddress = args[0] as string;
      setImmediate(() => server.emit("error", Object.assign(new Error("pipe already exists"), { code: "EADDRINUSE" })));
      return server;
    },
  });
  Object.defineProperty(server, "close", {
    value: () => {
      closeCalls += 1;
      return server;
    },
  });
  brokerTest.setPlatformForTests("win32");
  brokerTest.setCreateServerForTests(() => server);

  await withFilesystemCallSpy(async (filesystemCalls) => {
    await assert.rejects(
      createStatusBrokerImpl({ socketRoot: "relative/unused" }),
      /could not listen \(code EADDRINUSE\)/,
    );
    assert.match(listenAddress, WINDOWS_PIPE_ADDRESS);
    assert.equal(closeCalls, 0, "a failed bind never adopts or closes the existing endpoint");
    assert.deepEqual(filesystemCalls, [], "a collision performs no filesystem cleanup or permission calls");
  });
});

test("Windows pipe disposal reports a listen-handle close failure", async () => {
  const server = new net.Server();
  Object.defineProperty(server, "listen", {
    value: (...args: unknown[]) => {
      setImmediate(() => (args[1] as () => void)());
      return server;
    },
  });
  Object.defineProperty(server, "close", {
    value: (callback?: (error?: Error) => void) => {
      setImmediate(() => callback?.(Object.assign(new Error("close failed"), { code: "EIO" })));
      return server;
    },
  });
  brokerTest.setPlatformForTests("win32");
  brokerTest.setCreateServerForTests(() => server);

  const broker = await createStatusBrokerImpl();
  await assert.rejects(broker.dispose(), /listen handle could not be closed \(code EIO\)/);
});

test("Windows named-pipe listen timeout is bounded and does not claim an endpoint", async () => {
  const server = new net.Server();
  let closeCalls = 0;
  Object.defineProperty(server, "listen", { value: () => server });
  Object.defineProperty(server, "close", {
    value: () => {
      closeCalls += 1;
      return server;
    },
  });
  brokerTest.setPlatformForTests("win32");
  brokerTest.setCreateServerForTests(() => server);
  brokerTest.setWindowsPipeTimeoutsForTests(20, 20);

  await assert.rejects(
    createStatusBrokerImpl(),
    /named-pipe broker listen timed out after 20ms/,
  );
  assert.equal(closeCalls, 0, "without a successful listen callback no handle is assumed to be owned");
});

test("late Windows pipe listen success is fenced and its owned handle is closed", async () => {
  const server = new net.Server();
  let listenCallback: (() => void) | undefined;
  let closeCalls = 0;
  Object.defineProperty(server, "listen", {
    value: (_address: string, callback: () => void) => {
      listenCallback = callback;
      return server;
    },
  });
  Object.defineProperty(server, "close", {
    value: (callback?: (error?: Error) => void) => {
      closeCalls += 1;
      setImmediate(() => {
        server.emit("close");
        callback?.();
      });
      return server;
    },
  });
  brokerTest.setPlatformForTests("win32");
  brokerTest.setCreateServerForTests(() => server);
  brokerTest.setWindowsPipeTimeoutsForTests(20, 50);

  await assert.rejects(createStatusBrokerImpl(), /listen timed out after 20ms/);
  assert.equal(typeof listenCallback, "function");
  const closed = once(server, "close").then(() => undefined);
  listenCallback!();
  await withDeadline(closed, "late Windows pipe listener close");
  assert.equal(closeCalls, 1, "a late successful bind is closed using only its own server handle");
});

test("Windows pipe close timeout stays rejected when its callback arrives late", async () => {
  const server = new net.Server();
  let closeCallback: ((error?: Error) => void) | undefined;
  let closeCalls = 0;
  Object.defineProperty(server, "listen", {
    value: (_address: string, callback: () => void) => {
      setImmediate(callback);
      return server;
    },
  });
  Object.defineProperty(server, "close", {
    value: (callback?: (error?: Error) => void) => {
      closeCalls += 1;
      closeCallback = callback;
      return server;
    },
  });
  brokerTest.setPlatformForTests("win32");
  brokerTest.setCreateServerForTests(() => server);
  brokerTest.setWindowsPipeTimeoutsForTests(50, 20);

  const broker = await createStatusBrokerImpl();
  const disposal = broker.dispose();
  await assert.rejects(disposal, /listen handle close timed out after 20ms/);
  assert.equal(typeof closeCallback, "function");

  // A later close event is observed, but the already-timed-out promise and
  // its result are not rewritten by a stale close callback.
  server.emit("close");
  closeCallback!();
  await assert.rejects(broker.dispose(), /listen handle close timed out after 20ms/);
  assert.equal(closeCalls, 1, "late callback does not issue a second close");
});

test("real Windows Node named pipe accepts the authenticated protocol and closes on dispose", {
  skip: process.platform !== "win32",
}, async () => {
  const broker = await createStatusBrokerImpl();
  brokers.add(broker);
  assert.match(broker.socketPath, WINDOWS_PIPE_ADDRESS);
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(registration.bootstrap.socketPath);
  client.write(`${JSON.stringify(helloFrame(registration.bootstrap))}\n`);
  client.write(`${JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 }))}\n`);
  await waitFor(() => recorded.statuses.length === 1);
  assert.equal(recorded.statuses[0]?.sequence, 1);

  const closed = expectClientClose(client);
  await disposeBroker(broker);
  await closed;
  await new Promise<void>((resolve, reject) => {
    const probe = net.connect(broker.socketPath);
    probe.once("connect", () => {
      probe.destroy();
      reject(new Error("disposed Windows pipe accepted a new client"));
    });
    probe.once("error", () => resolve());
  });
});

test("broker creates a private 0700 transport, owns its 0600 socket, and cleans up while preserving unknown files", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeSocketRoot();
  const marker = path.join(root, "unknown-sibling-entry.txt");
  fs.writeFileSync(marker, "untouched");
  ownFile(marker);
  const broker = await createStatusBroker({ socketRoot: root });

  // The transport dir lives inside the supplied root and is private.
  const transportDir = path.dirname(broker.socketPath);
  const transportStats = fs.statSync(transportDir);
  assert.equal(transportStats.mode & 0o777, 0o700);
  const socketStats = fs.lstatSync(broker.socketPath);
  assert.equal(socketStats.isSocket(), true);
  assert.equal(socketStats.mode & 0o777, 0o600);
  // Bootstrap validates against the shared contract.
  const registration = broker.register(INSTANCE_A, recording().handlers);
  assert.deepEqual(parseBootstrap(registration.bootstrap), registration.bootstrap);
  // Unknown concurrent file inside the broker's own transport directory.
  const unknownInTransport = path.join(transportDir, "concurrent-unknown");
  fs.writeFileSync(unknownInTransport, "keep me");
  ownFile(unknownInTransport);

  await disposeBroker(broker);
  assert.equal(fs.existsSync(broker.socketPath), false, "own socket file removed");
  assert.equal(fs.existsSync(transportDir), true, "unknown transport-dir entry preserved");
  assert.equal(fs.readFileSync(unknownInTransport, "utf8"), "keep me");
  assert.equal(fs.existsSync(marker), true, "unknown sibling entry preserved");
  assert.throws(() => broker.register(INSTANCE_B, recording().handlers), /disposed/);
  await disposeBroker(broker, "idempotent broker dispose");
});

test("broker cleanup preserves a different socket inode that appears at its former path", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeSocketRoot();
  const broker = await createStatusBroker({ socketRoot: root });
  const socketPath = broker.socketPath;
  const transportDir = path.dirname(socketPath);
  const replacement = trackReplacementServer(net.createServer());
  // Simulate a concurrent owner replacing the pathname after our socket was
  // unlinked. Cleanup must compare inode ownership, not merely socket type.
  fs.unlinkSync(socketPath);
  await listenReplacementServer(replacement, socketPath);
  ownFile(socketPath);

  await disposeBroker(broker);
  assert.equal(fs.lstatSync(socketPath).isSocket(), true, "the replacement socket remains untouched");
  assert.equal(fs.existsSync(transportDir), true, "the directory stays while it contains the replacement");
});

test("broker cleanup preserves an unknown directory at the socket pathname", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeSocketRoot();
  const broker = await createStatusBroker({ socketRoot: root });
  const socketPath = broker.socketPath;
  fs.unlinkSync(socketPath);
  fs.mkdirSync(socketPath);
  ownDirectory(socketPath);
  const marker = path.join(socketPath, "keep.txt");
  fs.writeFileSync(marker, "preserve directory");
  ownFile(marker);

  await disposeBroker(broker);
  assert.equal(fs.lstatSync(socketPath).isDirectory(), true);
  assert.equal(fs.readFileSync(marker, "utf8"), "preserve directory");
});

test("broker restoration never overwrites a concurrent destination", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeSocketRoot();
  const broker = await createStatusBroker({ socketRoot: root });
  const socketPath = broker.socketPath;
  const transportDir = path.dirname(socketPath);
  const concurrentMarker = path.join(socketPath, "concurrent.txt");
  let quarantineEntry: string | undefined;
  try {
    fs.unlinkSync(socketPath);
    fs.writeFileSync(socketPath, "quarantined replacement");
    ownFile(socketPath);

    // dispose stages the replacement synchronously and leaves its directory
    // guard in place until the server's asynchronous close callback.
    const beforeTeardown = new Set(fs.readdirSync(transportDir));
    const disposing = disposeBroker(broker, "concurrent broker dispose");
    const quarantineDirs = fs.readdirSync(transportDir)
      .filter((name) => name.startsWith(".dispose-") && !beforeTeardown.has(name));
    for (const name of quarantineDirs) {
      const entry = path.join(transportDir, name, "entry");
      ownDirectory(path.dirname(entry));
      if (fs.existsSync(entry)) {
        const ownedEntry = ownFile(entry);
        if (quarantineDirs.length === 1) quarantineEntry = ownedEntry;
      }
    }
    assert.equal(quarantineDirs.length, 1, "staging created one owned quarantine directory");
    assert.equal(fs.lstatSync(socketPath).isDirectory(), true, "teardown guard is installed");
    fs.rmdirSync(socketPath);
    fs.mkdirSync(socketPath);
    ownDirectory(socketPath);
    fs.writeFileSync(concurrentMarker, "concurrent destination");
    ownFile(concurrentMarker);

    await disposing;
    assert.equal(fs.readFileSync(concurrentMarker, "utf8"), "concurrent destination");
    assert.ok(quarantineEntry, "the displaced test entry remains in its owned quarantine");
    assert.equal(
      fs.readFileSync(quarantineEntry, "utf8"),
      "quarantined replacement",
    );
  } finally {
    try { await disposeBroker(broker, "broker dispose in test finally"); } catch { /* afterEach also reports failed fixture disposal */ }
  }
});

test("broker authenticates a valid hello then delivers bounded status snapshots without extra fields", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);

  // Status before hello must be rejected.
  await expectBrokerRejection(client, () => {
    client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  });
  assert.equal(recorded.statuses.length, 0);
  assert.equal(recorded.disconnects, 0);

  // A fresh client with the exact bootstrap hello authenticates.
  const good = await connectClient(broker.socketPath);
  good.write(JSON.stringify({
    version: 1,
    type: "hello",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
  }) + "\n");
  good.write(JSON.stringify({
    ...statusFrame(registration.bootstrap, { sequence: 2 }),
    toolArgs: "never exposed to snapshot consumers",
  }) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const status = recorded.statuses[0];
  assert.equal(status.sequence, 2);
  assert.equal(status.instanceId, INSTANCE_A);
  assert.equal(status.type, "status");
  assert.deepEqual(Object.keys(status).sort(), [
    "activity", "busy", "generation", "inputSurface", "instanceId", "pendingInput", "sequence", "type", "version",
  ], "snapshot callbacks never carry raw frames or unknown fields");
  assert.equal(recorded.disconnects, 0);
});

test("registration rename is identity-fenced, authenticated, acknowledged, and bounded", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const unavailable = await registration.rename({
    expectedSessionId: "native-one",
    expectedSessionEpoch: 1,
    name: "title",
  });
  assert.equal(unavailable.status, "unavailable", "rename cannot guess before native metadata is observed");

  const client = await connectClient(broker.socketPath);
  const outbound: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      const decoded = decodeFrame(line);
      if (decoded) outbound.push(decoded as unknown as Record<string, unknown>);
    }
  });
  const nativeSession = { sessionId: "native-one", epoch: 4, name: "original title" };
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1, nativeSession })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  const overLimit = await registration.rename({
    expectedSessionId: nativeSession.sessionId,
    expectedSessionEpoch: nativeSession.epoch,
    name: "x".repeat(1025),
  });
  assert.equal(overLimit.status, "invalid-name", "oversized persisted input is rejected rather than clipped");
  assert.equal(outbound.some((frame) => frame.type === "rename_request"), false, "invalid names never enter the wire queue");

  const renamedPromise = registration.rename({
    expectedSessionId: nativeSession.sessionId,
    expectedSessionEpoch: nativeSession.epoch,
    name: "persisted native title",
  });
  await waitFor(() => outbound.some((frame) => frame.type === "rename_request"));
  const request = outbound.find((frame) => frame.type === "rename_request")!;
  assert.equal(request.instanceId, INSTANCE_A);
  assert.equal(request.generation, registration.bootstrap.generation);
  assert.equal(request.token, registration.bootstrap.token, "only the authenticated command carries the capability");
  assert.equal(request.expectedSessionId, nativeSession.sessionId);
  assert.equal(request.expectedSessionEpoch, nativeSession.epoch);
  assert.equal(request.name, "persisted native title", "the full bounded name is not clipped");

  const ack = {
    version: 1,
    type: "rename_result",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    requestId: request.requestId,
    expectedSessionId: nativeSession.sessionId,
    expectedSessionEpoch: nativeSession.epoch,
    sessionId: nativeSession.sessionId,
    sessionEpoch: nativeSession.epoch,
    outcome: "renamed",
    reason: "none",
  };
  client.write(JSON.stringify(ack) + "\n");
  const result = await renamedPromise;
  assert.equal(result.status, "renamed");
  assert.equal(result.requestId, request.requestId);
  assert.equal(result.observedSessionId, nativeSession.sessionId);
  assert.equal(result.observedSessionEpoch, nativeSession.epoch);
  assert.equal("name" in result, false, "the asynchronous result does not echo title content");
  assert.equal("token" in result, false, "the capability never reaches callback results");
});

test("registration shutdown is authenticated, idempotent, session-fenced, and never an exit result", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  assert.equal((await registration.shutdown()).status, "unavailable", "unknown session metadata cannot be guessed");

  const client = await connectClient(broker.socketPath);
  const outbound: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      const decoded = decodeFrame(line);
      if (decoded) outbound.push(decoded as unknown as Record<string, unknown>);
    }
  });
  const nativeSession = { sessionId: "native-shutdown", epoch: 12, name: "private title" };
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1, nativeSession })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  const pending = registration.shutdown();
  assert.equal(registration.shutdown(), pending, "repeated host Quit shares one terminal request/result");
  await waitFor(() => outbound.some((frame) => frame.type === "shutdown_request"));
  const request = outbound.find((frame) => frame.type === "shutdown_request")!;
  assert.equal(request.instanceId, INSTANCE_A);
  assert.equal(request.generation, registration.bootstrap.generation);
  assert.equal(request.token, registration.bootstrap.token, "only the authenticated command carries the capability");
  assert.equal(request.expectedSessionId, nativeSession.sessionId);
  assert.equal(request.expectedSessionEpoch, nativeSession.epoch);

  client.write(JSON.stringify({
    version: 1,
    type: "shutdown_result",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    requestId: request.requestId,
    expectedSessionId: nativeSession.sessionId,
    expectedSessionEpoch: nativeSession.epoch,
    outcome: "requested",
    reason: "none",
  }) + "\n");
  const result = await pending;
  assert.deepEqual(result, { requestId: request.requestId, status: "requested" });
  assert.deepEqual(Object.keys(result).sort(), ["requestId", "status"]);
  assert.equal(recorded.disconnects, 0, "request acknowledgement does not infer reporter or PTY exit");
  assert.equal(client.destroyed, false, "the request can be acknowledged while the reporter remains connected");
  client.destroy();
  await waitFor(() => recorded.disconnects === 1);
});

test("pending Stop fences new SessionSpawn requests until an idle-only rejection is confirmed", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let spawnCalls = 0;
  let statuses = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => { statuses += 1; },
    onDisconnect: () => undefined,
    onSpawnRequest: () => {
      spawnCalls += 1;
      return Promise.resolve("started");
    },
  });
  const client = await connectClient(broker.socketPath);
  const outbound: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = decodeFrame(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      if (message) outbound.push(message as unknown as Record<string, unknown>);
    }
  });
  const nativeSession = { sessionId: "native-stop-fence", epoch: 3, name: "Parent" };
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never)
    + encodeFrame(statusFrame(registration.bootstrap, { sequence: 1, nativeSession }) as never));
  await waitFor(() => statuses === 1);
  const stopping = registration.shutdown({ requireIdle: true });
  await waitFor(() => outbound.some((frame) => frame.type === "shutdown_request"));
  const shutdown = outbound.find((frame) => frame.type === "shutdown_request")!;
  const blockedSpawnPrompt = "This must not launch during Stop.";
  const blockedPayload = spawnPayload(registration.bootstrap, blockedSpawnPrompt);
  const blockedSpawn = {
    version: 1,
    type: "spawn_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    workspace: "/existing workspace",
    title: "Blocked while stopping",
    payload: blockedPayload,
  };
  client.write(encodeFrame(blockedSpawn as never));
  await waitFor(() => outbound.some((frame) => frame.type === "spawn_result" && frame.requestId === blockedSpawn.requestId));
  assert.equal(outbound.find((frame) => frame.type === "spawn_result" && frame.requestId === blockedSpawn.requestId)?.outcome,
    "failed", "the broker refuses the request without invoking the host while shutdown is pending");
  assert.equal(spawnCalls, 0);
  await waitFor(() => !fs.existsSync(path.join(registration.bootstrap.payloadDir as string, blockedPayload.name)));
  assert.equal(fs.existsSync(path.join(registration.bootstrap.payloadDir as string, blockedPayload.name)), false,
    "a definitely rejected request discards only its exact verified staged payload");
  assert.equal(fs.existsSync(registration.bootstrap.payloadDir as string), true,
    "the active registration keeps its namespace for later requests");

  client.write(encodeFrame({
    version: 1,
    type: "shutdown_result",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    requestId: shutdown.requestId,
    expectedSessionId: nativeSession.sessionId,
    expectedSessionEpoch: nativeSession.epoch,
    outcome: "rejected",
    reason: "not-idle",
  } as never));
  assert.equal((await stopping).status, "not-idle");

  const retryPrompt = "Retry after the idle-only rejection.";
  const retry = {
    ...blockedSpawn,
    requestId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    payload: spawnPayload(registration.bootstrap, retryPrompt),
  };
  client.write(encodeFrame(retry as never));
  await waitFor(() => outbound.some((frame) => frame.type === "spawn_result" && frame.requestId === retry.requestId));
  assert.equal(outbound.find((frame) => frame.type === "spawn_result" && frame.requestId === retry.requestId)?.outcome,
    "started", "a positively rejected idle-only preflight restores spawn admission");
  assert.equal(spawnCalls, 1);
  assert.equal(outbound.find((frame) => frame.type === "spawn_result" && frame.requestId === blockedSpawn.requestId)?.outcome,
    "failed", "the request rejected during Stop remains deduplicated after recovery");

  await disposeBroker(broker);
});

test("shutdown acknowledgements arriving after a session change are rejected", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      const decoded = decodeFrame(line);
      if (decoded) outbound.push(decoded as unknown as Record<string, unknown>);
    }
  });
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1,
    nativeSession: { sessionId: "native-one", epoch: 4, name: "title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const pending = registration.shutdown();
  await waitFor(() => outbound.some((frame) => frame.type === "shutdown_request"));
  const request = outbound.find((frame) => frame.type === "shutdown_request")!;
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 2,
    nativeSession: { sessionId: "native-two", epoch: 5, name: "new title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  client.write(JSON.stringify({
    version: 1,
    type: "shutdown_result",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    requestId: request.requestId,
    expectedSessionId: "native-one",
    expectedSessionEpoch: 4,
    outcome: "requested",
    reason: "none",
  }) + "\n");
  assert.equal((await pending).status, "rejected", "a stale requested acknowledgement cannot cross conversation epochs");
});

test("real disconnect before shutdown acknowledgement returns disconnected", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1,
    nativeSession: { sessionId: "native-one", epoch: 1, name: "title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const pending = registration.shutdown();
  client.destroy();
  const result = await pending;
  assert.equal(result.status, "disconnected");
  assert.equal(recorded.disconnects, 1, "only the actual reporter socket disconnect is observed here");
});

test("shutdown acknowledgement timeout retires the silent authenticated connection", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1,
    nativeSession: { sessionId: "native-one", epoch: 1, name: "title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const result = await registration.shutdown();
  assert.equal(result.status, "timeout");
  await waitFor(() => recorded.disconnects === 1);
  assert.equal(recorded.disconnects, 1, "broker retired the silent authenticated connection");
});

test("rename rejects stale broker metadata and fails closed on a mismatched acknowledgement tuple", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      const decoded = decodeFrame(line);
      if (decoded) outbound.push(decoded as unknown as Record<string, unknown>);
    }
  });
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1,
    nativeSession: { sessionId: "native-one", epoch: 5, name: "title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const stale = await registration.rename({
    expectedSessionId: "native-one",
    expectedSessionEpoch: 4,
    name: "must not be sent",
  });
  assert.equal(stale.status, "stale-session");
  assert.equal(outbound.some((frame) => frame.type === "rename_request"), false, "stale expected epoch is rejected locally");

  const pending = registration.rename({
    expectedSessionId: "native-one",
    expectedSessionEpoch: 5,
    name: "pending title",
  });
  await waitFor(() => outbound.some((frame) => frame.type === "rename_request"));
  const request = outbound.find((frame) => frame.type === "rename_request")!;
  const mismatchedAck = JSON.stringify({
    version: 1,
    type: "rename_result",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    requestId: request.requestId,
    expectedSessionId: "native-one",
    expectedSessionEpoch: 6,
    sessionId: "native-one",
    sessionEpoch: 6,
    outcome: "rejected",
    reason: "stale-session",
  }) + "\n";
  const closed = expectBrokerRejection(client, () => client.write(mismatchedAck));
  const failed = await pending;
  await closed;
  assert.equal(failed.status, "disconnected", "an acknowledgement for a different expected tuple cannot satisfy the request");
  assert.equal(failed.requestId, request.requestId);
});

test("a successful rename acknowledgement cannot outlive the broker's current session epoch", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      const decoded = decodeFrame(line);
      if (decoded) outbound.push(decoded as unknown as Record<string, unknown>);
    }
  });
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1,
    nativeSession: { sessionId: "native-one", epoch: 5, name: "title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const pending = registration.rename({
    expectedSessionId: "native-one",
    expectedSessionEpoch: 5,
    name: "persisted title",
  });
  await waitFor(() => outbound.some((frame) => frame.type === "rename_request"));
  const request = outbound.find((frame) => frame.type === "rename_request")!;

  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 2,
    nativeSession: { sessionId: "native-two", epoch: 6, name: "new session" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  client.write(JSON.stringify({
    version: 1,
    type: "rename_result",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    requestId: request.requestId,
    expectedSessionId: "native-one",
    expectedSessionEpoch: 5,
    sessionId: "native-one",
    sessionEpoch: 5,
    outcome: "renamed",
    reason: "none",
  }) + "\n");
  const result = await pending;
  assert.equal(result.status, "stale-session", "late success is not accepted for a replaced native session");
  assert.equal(result.observedSessionId, "native-two");
  assert.equal(result.observedSessionEpoch, 6);
});

test("rename has a per-registration in-flight cap and disposal resolves pending work", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1,
    nativeSession: { sessionId: "native-one", epoch: 1, name: "title" },
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  const pending = Array.from({ length: 4 }, (_, index) => registration.rename({
    expectedSessionId: "native-one",
    expectedSessionEpoch: 1,
    name: `title ${index}`,
  }));
  const shutdown = registration.shutdown();
  const capped = await registration.rename({
    expectedSessionId: "native-one",
    expectedSessionEpoch: 1,
    name: "fifth title",
  });
  assert.equal(capped.status, "busy");
  assert.equal((await shutdown).status, "busy", "shutdown shares the bounded four-frame control write queue");
  await disposeBroker(broker);
  assert.deepEqual((await Promise.all(pending)).map((result) => result.status), ["disconnected", "disconnected", "disconnected", "disconnected"]);
});

test("wrong token, wrong generation, and cross-instance tokens are rejected without disconnect callbacks", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recordedA = recording();
  const registrationA = broker.register(INSTANCE_A, recordedA.handlers);
  const recordedB = recording();
  const registrationB = broker.register(INSTANCE_B, recordedB.handlers);

  const wrongToken = await connectClient(broker.socketPath);
  await expectBrokerRejection(wrongToken, () => {
    wrongToken.write(JSON.stringify(helloFrame(registrationA.bootstrap, { token: registrationB.bootstrap.token })) + "\n");
  });

  const wrongGeneration = await connectClient(broker.socketPath);
  await expectBrokerRejection(wrongGeneration, () => {
    wrongGeneration.write(JSON.stringify(helloFrame(registrationA.bootstrap, { generation: "99999999-9999-4999-8999-999999999999" })) + "\n");
  });

  const crossInstance = await connectClient(broker.socketPath);
  await expectBrokerRejection(crossInstance, () => {
    crossInstance.write(JSON.stringify(helloFrame(registrationB.bootstrap, { instanceId: INSTANCE_A })) + "\n");
  });

  const unknownInstance = await connectClient(broker.socketPath);
  await expectBrokerRejection(unknownInstance, () => {
    unknownInstance.write(JSON.stringify(helloFrame({ ...registrationA.bootstrap, instanceId: INSTANCE_C })) + "\n");
  });

  assert.equal(recordedA.statuses.length, 0);
  assert.equal(recordedA.disconnects, 0);
  assert.equal(recordedB.statuses.length, 0);
  assert.equal(recordedB.disconnects, 0);

  // The broker remains fully usable afterwards.
  const good = await connectClient(broker.socketPath);
  good.write(JSON.stringify(helloFrame(registrationA.bootstrap)) + "\n");
  good.write(JSON.stringify(statusFrame(registrationA.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recordedA.statuses.length === 1);
});

test("repeated hello after authentication is rejected as a protocol violation", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  await expectBrokerRejection(client, () => {
    client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  });
  // The connection actually went away, so its disconnect is reported.
  await waitFor(() => recorded.disconnects === 1);
  assert.equal(recorded.statuses.length, 0);
});

test("non-monotonic sequences are rejected; the last sequence is retained across reconnect and reload", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const first = await connectClient(broker.socketPath);
  first.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  first.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  first.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2 })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  assert.deepEqual(recorded.statuses.map((s) => s.sequence), [1, 2]);

  // Stale duplicates: sequence 2 again, then an older reload frame (1).
  await expectBrokerRejection(first, () => {
    first.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2 })) + "\n");
    first.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  });
  await waitFor(() => recorded.disconnects === 1);
  assert.equal(recorded.statuses.length, 2);

  // Reconnect: the retained lastSequence (2) governs; 3 is fresh, 2 is stale.
  const second = await connectClient(broker.socketPath);
  second.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  second.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 3 })) + "\n");
  await waitFor(() => recorded.statuses.length === 3);
  const third = await connectClient(broker.socketPath);
  await expectBrokerRejection(third, () => {
    third.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    third.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 3 })) + "\n");
  });
  assert.equal(recorded.statuses.length, 3);
  assert.equal(recorded.disconnects, 2);
});

test("status identity and generation mismatches are rejected", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  await expectBrokerRejection(client, () => {
    client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1, instanceId: INSTANCE_B })) + "\n");
  });
  const client2 = await connectClient(broker.socketPath);
  await expectBrokerRejection(client2, () => {
    client2.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    client2.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2, generation: "44444444-4444-4444-8444-444444444444" })) + "\n");
  });
  assert.equal(recorded.statuses.length, 0);
  assert.equal(recorded.disconnects, 2, "the currently-owned connection really did go away");
});

test("a fresh valid hello supersedes the old authenticated socket silently", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const first = await connectClient(broker.socketPath);
  first.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  first.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded.statuses.length === 1, 1000);
  // Replacement arrives on a separate socket.
  const second = await connectClient(broker.socketPath);
  second.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  await expectClientClose(first);
  assert.equal(recorded.disconnects, 0, "replacement never reports a disconnect");

  // The current owner continues monotonically from the replaced connection.
  second.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2 })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  assert.deepEqual(recorded.statuses.map((status) => status.sequence), [1, 2]);
  assert.equal(recorded.disconnects, 0);

  // Closing the current owner reports the real disconnect exactly once.
  second.destroy();
  await waitFor(() => recorded.disconnects === 1);
});

test("intentional release closes the active connection without a disconnect callback and rejects later hellos", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded.statuses.length === 1, 1000);
  registration.release();
  await expectClientClose(client);
  assert.equal(recorded.disconnects, 0, "intentional release is not a disconnect");
  assert.equal(recorded.statuses.length, 1, "the connection was authenticated before release");

  // New hellos after release are stale; the released peer is already closed.
  const stale = await connectClient(broker.socketPath);
  await expectBrokerRejection(stale, () => {
    stale.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  });
  assert.equal(recorded.disconnects, 0);

  // Re-registering after release works and authenticates independently.
  const recorded2 = recording();
  const registration2 = broker.register(INSTANCE_A, recorded2.handlers);
  assert.notEqual(registration2.bootstrap.token, registration.bootstrap.token);
  const fresh = await connectClient(broker.socketPath);
  fresh.write(JSON.stringify(helloFrame(registration2.bootstrap)) + "\n");
  fresh.write(JSON.stringify(statusFrame(registration2.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded2.statuses.length === 1);
});

test("a stale input-framing registration option is refused before any token, namespace, or entry exists", async () => {
  // The closed input-framing option was removed with the framing itself (#933).
  // A caller that still passes it — with the old boolean true included — is
  // refused outright rather than silently ignored, so a stale request can never
  // half-register a row or describe a mode that no longer exists.
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const refused: unknown[] = [
    { inputOriginFraming: true },
    { inputOriginFraming: false },
    { inputOriginFraming: "yes" },
    { inputOriginFraming: 1 },
    { inputOriginFraming: null },
    { inputOriginFraming: true, extra: true },
    // The old broker read the marker through normal property lookup, so a hidden
    // or inherited one was just as stale, and its own-key census must not miss a
    // non-enumerable or symbol option either.
    Object.defineProperty({}, "inputOriginFraming", { value: 1 }),
    Object.defineProperty({}, "inputOriginFraming", { value: true, enumerable: false }),
    Object.create({ inputOriginFraming: true }),
    Object.create({ inputOriginFraming: 1 }),
    Object.defineProperty({}, Symbol("option"), { value: 1 }),
    { unknownMode: true },
    [],
    "true",
    1,
    null,
  ];
  for (const options of refused) {
    assert.throws(
      () => broker.register(INSTANCE_A, recording().handlers, options as never),
      /session-host/,
      `refuses the registration option shape: ${
        options !== null && typeof options === "object" && "inputOriginFraming" in options
          ? "a marker hidden from Object.keys"
          : JSON.stringify(options)
      }`,
    );
  }
  // What the closed rule has always accepted stays accepted: absence, and an
  // object that genuinely carries no own key and no marker anywhere.
  const emptyRecorded = recording();
  const emptyOptions = broker.register(INSTANCE_B, emptyRecorded.handlers, {});
  assert.equal(Object.hasOwn(emptyOptions.bootstrap, "inputOriginFraming"), false,
    "an explicitly empty option object keeps the ordinary marker-free bootstrap");
  const bareObject = broker.register("55555555-5555-4555-8555-555555555555", recording().handlers,
    Object.create(Object.prototype));
  assert.equal(Object.hasOwn(bareObject.bootstrap, "inputOriginFraming"), false,
    "an object with no own key and no inherited marker is ordinary absence");
  // Nothing half-registered: the same id still registers cleanly, and the refusal
  // never consumed or replaced a token.
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  assert.equal(Object.hasOwn(registration.bootstrap, "inputOriginFraming"), false,
    "a refused option never records the removed mode");
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  await disposeBroker(broker);
});

test("an ordinary registration carries no input-framing marker and round-trips the shared parser", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const registration = broker.register(INSTANCE_A, recording().handlers);
  assert.equal(Object.hasOwn(registration.bootstrap, "inputOriginFraming"), false,
    "the broker never records the removed mode in a bootstrap it issues");
  assert.deepEqual(parseBootstrap(registration.bootstrap), registration.bootstrap,
    "the bootstrap the host hands the child round-trips through the shared parser");
  await disposeBroker(broker);
});

test("parseBootstrap refuses a bootstrap that still carries the removed input-framing marker", () => {
  const base: SessionHostBootstrap = {
    version: 1,
    socketPath: "/tmp/prg-broker-bootstrap.sock",
    token: "a".repeat(64),
    instanceId: INSTANCE_A,
    generation: INSTANCE_B,
  };
  // Fail closed, including for the value the removed mode once admitted: there is
  // no mode to grant, so a stale marker rejects the whole bootstrap.
  for (const mode of [1, 0, 2, -1, 1.5, "1", true, false, null, {}, [], "one"]) {
    assert.equal(parseBootstrap({ ...base, inputOriginFraming: mode }), undefined,
      `a bootstrap carrying the removed marker rejects whole: ${JSON.stringify(mode)}`);
  }
  const ordinary = parseBootstrap(base);
  assert.ok(ordinary, "an ordinary bootstrap still parses");
  assert.equal(Object.hasOwn(ordinary, "inputOriginFraming"), false, "absence is the ordinary bootstrap");
});

test("duplicate active registration fails before the token is overwritten", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  assert.throws(
    () => broker.register(INSTANCE_A, recording().handlers),
    /already exists/,
  );
  // The first registration's token still authenticates: nothing was overwritten.
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
});

test("unauthenticated connections are dropped after the auth deadline", async (t) => {
  // The production deadline is deliberately long (#836); this case pins the
  // drop behavior itself with a short deadline.
  brokerTest.setAuthDeadlineForTests(2000);
  t.after(() => brokerTest.setAuthDeadlineForTests(undefined));
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  await expectClientClose(client, undefined, [], SOCKET_CLOSE_DEADLINE_MS);
  assert.equal(client.destroyed, true, "unauth connection was closed by the auth deadline");
  assert.equal(recorded.statuses.length, 0);
  assert.equal(recorded.disconnects, 0, "never-authenticated sockets never report disconnects");
  // The broker still accepts a fresh authenticated client.
  const recordedC = recording();
  const registration = broker.register(INSTANCE_C, recordedC.handlers);
  const fresh = await connectClient(broker.socketPath);
  fresh.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  fresh.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1, instanceId: INSTANCE_C })) + "\n");
  await waitFor(() => recordedC.statuses.length === 1);
});

test("the unauthenticated backlog is bounded (32 pending beyond active authenticated connections)", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  // One authenticated connection stays active (not counted against the bound).
  const authed = await connectClient(broker.socketPath);
  authed.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  authed.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const pending: net.Socket[] = [];
  for (let index = 0; index < 32; index += 1) {
    pending.push(await connectClient(broker.socketPath));
  }
  const overCap = await connectClient(broker.socketPath);
  await expectClientClose(overCap);
  assert.equal(overCap.destroyed, true, "the 33rd pending unauth connection is rejected");
  const closing = [authed, ...pending].map((socket) => expectClientClose(socket));
  await disposeBroker(broker);
  await Promise.all(closing);
  assert.equal(authed.destroyed, true);
  for (const socket of pending) assert.equal(socket.destroyed, true);
});

test("bounded byte framing handles partial and coalesced frames across multibyte boundaries", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const hello = JSON.stringify(helloFrame(registration.bootstrap)) + "\n";
  const emojiActivity = "🚀🚀🚀"; // multibyte code points inside one bounded line
  const frame1 = JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1, activity: [emojiActivity] })) + "\n";
  const frame2 = JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2 })) + "\n";
  const frame3 = JSON.stringify(statusFrame(registration.bootstrap, { sequence: 3 })) + "\n";

  // Partial delivery: split the status frame exactly inside a multibyte code point.
  const helloBytes = Buffer.from(hello, "utf8");
  client.write(helloBytes.subarray(0, 10));
  client.write(helloBytes.subarray(10));
  const frame1Bytes = Buffer.from(frame1, "utf8");
  const frame2Bytes = Buffer.from(frame2, "utf8");
  const frame3Bytes = Buffer.from(frame3, "utf8");
  const emojiOffset = frame1Bytes.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(emojiOffset > 0, "the encoded activity contains the expected multibyte code point");
  client.write(frame1Bytes.subarray(0, emojiOffset + 2));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Coalesce two complete frames and a partial third frame in one large chunk.
  // The broker must retain only the bounded trailing fragment, not this chunk.
  client.write(Buffer.concat([
    frame1Bytes.subarray(emojiOffset + 2),
    frame2Bytes,
    frame3Bytes.subarray(0, frame3Bytes.length - 1),
  ]));
  await waitFor(() => recorded.statuses.length === 2);
  client.write(Buffer.from("\n"));
  await waitFor(() => recorded.statuses.length === 3);
  assert.deepEqual(recorded.statuses.map((s) => s.sequence), [1, 2, 3]);
  assert.deepEqual(recorded.statuses[0].activity, [emojiActivity]);
});

test("the frame byte limit includes the newline for complete and partial frames", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const exact = await connectClient(broker.socketPath);
  exact.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");

  const validBody = JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 }));
  const maxBody = MAX_STATUS_FRAME_BYTES - 1;
  const exactBody = validBody + " ".repeat(maxBody - Buffer.byteLength(validBody, "utf8"));
  assert.equal(Buffer.byteLength(exactBody, "utf8") + 1, MAX_STATUS_FRAME_BYTES);
  exact.write(exactBody + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  const tooLargeComplete = await connectClient(broker.socketPath);
  const overBody = JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2 }));
  const overCompleteBody = overBody + " ".repeat(MAX_STATUS_FRAME_BYTES - Buffer.byteLength(overBody, "utf8"));
  assert.equal(Buffer.byteLength(overCompleteBody, "utf8") + 1, MAX_STATUS_FRAME_BYTES + 1);
  await expectBrokerRejection(tooLargeComplete, () => {
    tooLargeComplete.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    tooLargeComplete.write(overCompleteBody + "\n");
  });

  const tooLargePartial = await connectClient(broker.socketPath);
  const partialBody = JSON.stringify(statusFrame(registration.bootstrap, { sequence: 3 }));
  const maxPartialBody = partialBody + " ".repeat(MAX_STATUS_FRAME_BYTES - Buffer.byteLength(partialBody, "utf8"));
  assert.equal(Buffer.byteLength(maxPartialBody, "utf8") + 1, MAX_STATUS_FRAME_BYTES + 1);
  await expectBrokerRejection(tooLargePartial, () => {
    tooLargePartial.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    tooLargePartial.write(maxPartialBody);
  });

  assert.deepEqual(recorded.statuses.map((status) => status.sequence), [1]);
});

test("malformed, control-carrying, and oversized frames are rejected without snapshot callbacks", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);

  const malformed = await connectClient(broker.socketPath);
  await expectBrokerRejection(malformed, () => malformed.write("definitely not json\n"));

  const invalidUtf8 = await connectClient(broker.socketPath);
  await expectBrokerRejection(invalidUtf8, () => invalidUtf8.write(Buffer.from([0xff, 0x0a])));

  // Forbidden terminal controls (C0/DEL/C1) in activity are rejected through
  // the shared protocol validator, never stripped silently.
  const controls = await connectClient(broker.socketPath);
  await expectBrokerRejection(controls, () => {
    controls.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    controls.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1, activity: ["bad\x1b[31mcolor\u009bdark\x7f"] })) + "\n");
  });

  // An oversized unterminated frame is bounded in bytes before decoding.
  const oversized = await connectClient(broker.socketPath);
  await expectBrokerRejection(oversized, () => {
    oversized.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    oversized.write("x".repeat(MAX_STATUS_FRAME_BYTES + 1));
  });

  // An oversized-assembled frame arriving in two writes is rejected too.
  const oversizedSplit = await connectClient(broker.socketPath);
  await expectBrokerRejection(oversizedSplit, () => {
    oversizedSplit.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
    oversizedSplit.write("y".repeat(10000));
    oversizedSplit.write("y".repeat(10000));
  });

  assert.equal(recorded.statuses.length, 0);
  // Authenticated, protocol-violating connections did go away.
});

test("snapshot consumer throws are contained; the broker keeps serving", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  recorded.throwOnStatusOnce = true;
  recorded.throwOnDisconnect = true;
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2 })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  assert.deepEqual(recorded.statuses.map((s) => s.sequence), [1, 2], "both frames delivered despite the throwing consumer");

  // A throwing disconnect handler must not disturb the broker either.
  const client2 = await connectClient(broker.socketPath);
  client2.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client2.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 3 })) + "\n");
  await waitFor(() => recorded.statuses.length === 3);
  client2.destroy();
  await waitFor(() => recorded.disconnects === 1);
  const after = await connectClient(broker.socketPath);
  after.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  after.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 4 })) + "\n");
  await waitFor(() => recorded.statuses.length === 4);
});

test("dispose clears pending unauth clients, timers, and the transport without touching unknown files", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeSocketRoot();
  const broker = await createStatusBroker({ socketRoot: root });
  const registration = broker.register(INSTANCE_A, recording().handlers);
  const authed = await connectClient(broker.socketPath);
  authed.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  const pending1 = await connectClient(broker.socketPath);
  const pending2 = await connectClient(broker.socketPath);
  const unknown = path.join(path.dirname(broker.socketPath), "unknown-concurrent-entry");
  fs.writeFileSync(unknown, "preserve");
  ownFile(unknown);
  const closed = Promise.all([authed, pending1, pending2].map((socket) => expectClientClose(socket)));
  await disposeBroker(broker);
  await closed;
  assert.equal(authed.destroyed, true);
  assert.equal(pending1.destroyed, true);
  assert.equal(pending2.destroyed, true);
  assert.equal(fs.existsSync(broker.socketPath), false);
  assert.equal(fs.existsSync(unknown), true, "unknown concurrent entry preserved");
  assert.equal(fs.existsSync(path.dirname(broker.socketPath)), true, "non-empty owned dir preserved");
  await disposeBroker(broker, "idempotent broker dispose");
});

test("invalid socket roots fail clearly without adopting or unlinking anything", {
  skip: process.platform === "win32",
}, async () => {
  const missingRoot = path.join(os.tmpdir(), `prg-broker-missing-${Date.now()}`);
  await assert.rejects(
    createStatusBroker({ socketRoot: missingRoot }),
    /must already exist/,
  );
  await assert.rejects(
    createStatusBroker({ socketRoot: "relative/socket/root" }),
    /absolute/,
  );
  // A root path too long for a real Unix socket fails clearly.
  const root = makeSocketRoot();
  const deepRoot = path.join(root, "x".repeat(110));
  fs.mkdirSync(deepRoot);
  ownDirectory(deepRoot);
  brokerTest.setSocketPathLimitForTests(undefined);
  await assert.rejects(
    createStatusBrokerImpl({ socketRoot: deepRoot }),
    /Unix-socket limit/,
  );
  assert.equal(fs.readdirSync(deepRoot).length, 0, "the failed attempt left nothing behind");
});

test("authenticated status forwards bounded owned-work counts unchanged, degrading invalid values to unknown", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");

  client.write(JSON.stringify({
    ...statusFrame(registration.bootstrap, { sequence: 1 }),
    backgroundTasks: 2,
    backgroundShells: 0,
    activeTasks: 0,
    activeShells: 3,
  }) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  assert.equal(recorded.statuses[0]!.backgroundTasks, 2, "an observed count reaches the authenticated consumer");
  assert.equal(recorded.statuses[0]!.backgroundShells, 0);
  assert.equal(recorded.statuses[0]!.activeTasks, 0, "activity intent is forwarded independently of ownership");
  assert.equal(recorded.statuses[0]!.activeShells, 3);

  client.write(JSON.stringify({
    ...statusFrame(registration.bootstrap, { sequence: 2 }),
    backgroundTasks: -1,
    backgroundShells: "3",
    activeTasks: Number.NaN,
    activeShells: 1.5,
  }) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  assert.equal(recorded.statuses[1]!.backgroundTasks, null, "an invalid count is unknown, never zero");
  assert.equal(recorded.statuses[1]!.backgroundShells, null);
  assert.equal(recorded.statuses[1]!.activeTasks, null, "invalid intent is unknown, never zero");
  assert.equal(recorded.statuses[1]!.activeShells, null);

  await disposeBroker(broker);
});

test("authenticated SessionSpawn is routed once and returns only a correlated launch outcome", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let resolveSpawn!: (outcome: SessionSpawnOutcome) => void;
  const hostOperation = new Promise<SessionSpawnOutcome>((resolve) => { resolveSpawn = resolve; });
  const received: SessionSpawnInput[] = [];
  let calls = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: (input) => {
      calls += 1;
      received.push(input);
      return hostOperation;
    },
  });
  const client = await connectClient(broker.socketPath);
  const replies: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      const message = decodeFrame(line);
      if (message) replies.push(message as unknown as Record<string, unknown>);
    }
  });
  const requestPrompt = [
    "BEGIN broker long prompt",
    "--session must remain prompt text",
    "Multibyte 日本語 — quotes \"exact\" — newlines preserved.",
    "MIDDLE".repeat(1_500),
    "END broker long prompt",
    "",
  ].join("\n");
  assert.ok(Buffer.byteLength(requestPrompt, "utf8") > 8192);
  const request = {
    version: 1 as const,
    type: "spawn_request" as const,
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspace: "/existing workspace",
    title: "A long friendly title " + "x".repeat(280),
    payload: spawnPayload(registration.bootstrap, requestPrompt),
  };
  const encoded = encodeFrame(request as never);
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encoded + encoded);
  await waitFor(() => calls === 1);
  assert.deepEqual(received, [{ workspace: request.workspace, title: request.title, prompt: requestPrompt }]);
  assert.equal(Object.hasOwn(received[0]!, "token"), false, "the credential never reaches the host callback");
  assert.equal(replies.length, 0, "the broker waits for the host's actual launch decision");

  resolveSpawn("started");
  await waitFor(() => replies.length === 1);
  assert.deepEqual(replies[0], {
    version: 1,
    type: "spawn_result",
    instanceId: request.instanceId,
    generation: request.generation,
    requestId: request.requestId,
    outcome: "started",
  });
  assert.equal(JSON.stringify(replies).includes(requestPrompt), false, "the reply never echoes prompt content");
  assert.equal(JSON.stringify(replies).includes(request.payload.name), false, "the reply never echoes the private payload reference");
  client.write(encoded); // A completed exact replay is acknowledged without launching twice.
  await waitFor(() => replies.length === 2);
  assert.equal(calls, 1);
  await disposeBroker(broker);
});

test("SessionSpawn rejects a spoofed token and deduplicates across connection supersession", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let resolveSpawn!: (outcome: SessionSpawnOutcome) => void;
  const hostOperation = new Promise<SessionSpawnOutcome>((resolve) => { resolveSpawn = resolve; });
  let calls = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: () => { calls += 1; return hostOperation; },
  });
  const spoofPrompt = "Start.";
  const request = {
    version: 1 as const,
    type: "spawn_request" as const,
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    workspace: "/existing workspace",
    title: "Hosted child",
    payload: spawnPayload(registration.bootstrap, spoofPrompt),
  };
  const spoofed = await connectClient(broker.socketPath);
  spoofed.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame({ ...request, token: "0".repeat(64) } as never));
  await expectClientClose(spoofed);
  assert.equal(calls, 0, "a valid hello does not authorize a forged per-request token");

  const first = await connectClient(broker.socketPath);
  first.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(request as never));
  await waitFor(() => calls === 1);
  const second = await connectClient(broker.socketPath);
  const replies: Record<string, unknown>[] = [];
  let buffer = "";
  second.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = decodeFrame(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      if (message) replies.push(message as unknown as Record<string, unknown>);
    }
  });
  second.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(request as never));
  await expectClientClose(first);
  assert.equal(calls, 1, "a replay on the replacement connection attaches to the in-flight request");
  resolveSpawn("started");
  await waitFor(() => replies.length === 1);
  assert.equal(replies[0]!.requestId, request.requestId);
  assert.equal(replies[0]!.outcome, "started");
  await disposeBroker(broker);
});

test("SessionSpawn timeout is an unknown result and permanently deduplicates that request id", async () => {
  brokerTest.setSpawnTimeoutForTests(25);
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let resolveSpawn!: (outcome: SessionSpawnOutcome) => void;
  const hostOperation = new Promise<SessionSpawnOutcome>((resolve) => { resolveSpawn = resolve; });
  let markHostEntered!: () => void;
  const hostEntered = new Promise<void>((resolve) => { markHostEntered = resolve; });
  let calls = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: () => { calls += 1; markHostEntered(); return hostOperation; },
  });
  const client = await connectClient(broker.socketPath);
  const replies: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = decodeFrame(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      if (message) replies.push(message as unknown as Record<string, unknown>);
    }
  });
  const timeoutPrompt = "Start.";
  const request = {
    version: 1,
    type: "spawn_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    workspace: "/existing workspace",
    title: "Hosted child",
    payload: spawnPayload(registration.bootstrap, timeoutPrompt),
  };
  const frame = encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(request as never);
  // The scenario is a host operation that was already dispatched and then
  // outlived its deadline. The broker arms that deadline before it reads the
  // staged payload and rightly never dispatches a request that timed out
  // while reading, so with a wall-clock 25ms a slow runner's read could
  // decide the outcome instead of the request. The broker's own 25ms deadline
  // callback is therefore held under test control until the real handler has
  // been entered, and only then fired.
  const deadline = takeOverBrokerSpawnDeadline(25);
  try {
    client.write(frame);
    await settlesWithin(
      hostEntered,
      () => `the broker did not invoke the host spawn handler (calls ${calls}, replies ${JSON.stringify(replies)}, `
        + `owned deadlines armed ${deadline.armedCount()})`,
      HOST_ENTERED_DEADLINE_MS,
    );
    const owned = deadline.restore();
    assert.equal(owned, 1, `the request armed exactly one broker-owned 25ms SessionSpawn deadline, saw ${owned}`);
    assert.equal(calls, 1, "the host operation was dispatched before its deadline fired");
    assert.equal(replies.length, 0, "no acknowledgement precedes the owned deadline");
    deadline.fire();
    await waitFor(() => replies.length === 1);
    assert.equal(replies[0]!.outcome, "unknown");
    client.write(encodeFrame(request as never));
    await waitFor(() => replies.length === 2);
    assert.equal(replies[1]!.outcome, "unknown");
    resolveSpawn("started"); // Late completion cannot upgrade the unknown acknowledgement.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(replies.length, 2);
    assert.equal(calls, 1);
    await disposeBroker(broker);
  } finally {
    deadline.release();
    resolveSpawn("started");
    deadline.restore();
  }
});

/** Bound on a host dispatch whose deadline is held: generous, since nothing races it any more. */
const HOST_ENTERED_DEADLINE_MS = 10_000;

/** Awaits one test precondition under a real hang guard whose failure names what was observed. */
async function settlesWithin<T>(promise: Promise<T>, describe: () => string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`test precondition: ${describe()} within ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface ControlledBrokerDeadline {
  /** Broker-owned deadlines captured so far. */
  armedCount(): number;
  /** Reinstates the real `setTimeout` (idempotent) and returns the broker-owned deadlines captured. */
  restore(): number;
  /** Runs the broker's own deadline callback, exactly once. */
  fire(): void;
  /** Clears the inert stand-in handle; safe after `fire` and on failure paths. */
  release(): void;
}

/** The caller frame of a timer the broker module itself arms (compiled or source-mapped). */
const BROKER_MODULE_FRAME = /[\\/]session-host[\\/]broker\.(?:js|ts):\d+:\d+\)?$/;

/**
 * Takes over the broker's SessionSpawn deadline without changing it. Until
 * `restore`, a timer is captured only when its delay is exactly `deadlineMs`
 * and its immediate caller is the broker module; every other timer — this
 * file's guards and polls, socket and pipe I/O, the broker's other timers —
 * stays real and passes straight through. The broker gets back a real but inert
 * unref'd handle, so its own `unref`/`clearTimeout` stay real, and its genuine
 * callback runs only on `fire`. Capturing any number other than one fails the
 * test loudly instead of guessing which deadline is owned.
 */
function takeOverBrokerSpawnDeadline(deadlineMs: number): ControlledBrokerDeadline {
  const realSetTimeout = globalThis.setTimeout;
  const captured: { callback: () => void; handle: NodeJS.Timeout }[] = [];
  let installed = true;
  let fired = false;
  const intercept = function (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout {
    if (delay === deadlineMs) {
      const site: { stack?: string } = {};
      Error.captureStackTrace(site, intercept);
      const caller = site.stack?.split("\n")[1]?.trim() ?? "";
      if (BROKER_MODULE_FRAME.test(caller)) {
        // The largest delay Node accepts: never reached, and cleared by the
        // broker's own settlement or by `release`.
        const handle = realSetTimeout(() => undefined, 2_147_483_647);
        handle.unref();
        captured.push({ callback: () => callback(...args), handle });
        return handle;
      }
    }
    return realSetTimeout(callback, delay, ...args);
  };
  globalThis.setTimeout = intercept as unknown as typeof globalThis.setTimeout;
  const restore = (): number => {
    if (installed) {
      installed = false;
      const replaced = globalThis.setTimeout !== (intercept as unknown as typeof globalThis.setTimeout);
      globalThis.setTimeout = realSetTimeout;
      assert.equal(replaced, false, "nothing else replaced setTimeout during the takeover");
    }
    return captured.length;
  };
  return {
    armedCount: () => captured.length,
    restore,
    fire() {
      assert.equal(installed, false, "the real setTimeout is restored before the owned deadline fires");
      assert.equal(captured.length, 1, `exactly one owned broker deadline can fire, saw ${captured.length}`);
      assert.equal(fired, false, "a controlled deadline fires at most once");
      fired = true;
      const owned = captured[0]!;
      clearTimeout(owned.handle);
      owned.callback();
    },
    release() {
      for (const entry of captured) clearTimeout(entry.handle);
    },
  };
}

/** Collects decoded replies from one test client. */
function collectReplies(client: net.Socket): Record<string, unknown>[] {
  const replies: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = decodeFrame(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      if (message) replies.push(message as unknown as Record<string, unknown>);
    }
  });
  return replies;
}

test("routed SessionSpawn without an installed routed handler is refused before any read and never reaches the Pi-only handler", async (t) => {
  // Exercise Windows-style linked ownership on every platform.
  payloadTest.setOwnershipPinForTests(false);
  t.after(() => payloadTest.setOwnershipPinForTests(undefined));
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let legacyCalls = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: () => { legacyCalls += 1; return Promise.resolve("started"); },
  });
  assert.equal(Object.hasOwn(registration.bootstrap, "spawnRouting"), false,
    "a registration without a routed handler keeps the legacy bootstrap");
  const payloadDir = registration.bootstrap.payloadDir as string;
  const routedStage = stageSessionHostPayload(payloadDir, JSON.stringify("Routed prompt."));
  stagedPayloadOwnership.push(routedStage);
  const client = await connectClient(broker.socketPath);
  const replies = collectReplies(client);
  const routed = {
    version: 1,
    type: "spawn_routed_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    workspace: "/existing workspace",
    title: "Routed child",
    payload: routedStage.descriptor,
    kind: "codex",
  };
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(routed as never));
  await waitFor(() => replies.length === 1);
  assert.equal(replies[0]!.type, "spawn_result");
  assert.equal(replies[0]!.requestId, routed.requestId);
  assert.equal(replies[0]!.outcome, "failed", "a definite refusal: no host operation was invoked");
  // The broker consumes its verified payload name, not the producer's Windows
  // continuity pin. A definite refusal lets the producer release its own lease.
  await waitFor(() => !fs.existsSync(path.join(payloadDir, routed.payload.name)));
  routedStage.discard();
  assert.deepEqual(fs.readdirSync(payloadDir), []);
  assert.equal(legacyCalls, 0, "the selector is never dropped to launch a local Pi child");

  // A legacy-family frame smuggling a selector is malformed: the connection
  // closes and still nothing is invoked.
  const smuggledStage = stageSessionHostPayload(payloadDir, JSON.stringify("Smuggled prompt."));
  stagedPayloadOwnership.push(smuggledStage);
  const smuggledEntries = fs.readdirSync(payloadDir).sort();
  const smuggled = {
    ...routed,
    type: "spawn_request",
    requestId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    payload: smuggledStage.descriptor,
  };
  await expectClientClose(client, () => client.write(`${JSON.stringify(smuggled)}\n`));
  assert.equal(legacyCalls, 0);
  // The broker never accepted that frame, so the sender still owns its file.
  assert.deepEqual(fs.readdirSync(payloadDir).sort(), smuggledEntries,
    "a malformed frame preserves the payload and every producer-owned continuity entry");
  assert.equal(fs.readFileSync(path.join(payloadDir, smuggled.payload.name), "utf8"), JSON.stringify("Smuggled prompt."));
  smuggledStage.discard();

  // The unchanged three-field legacy request still reaches the Pi-only handler.
  const next = await connectClient(broker.socketPath);
  const nextReplies = collectReplies(next);
  const legacyStage = stageSessionHostPayload(payloadDir, JSON.stringify("Legacy prompt."));
  stagedPayloadOwnership.push(legacyStage);
  const legacy = {
    version: 1,
    type: "spawn_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    workspace: "/existing workspace",
    title: "Legacy child",
    payload: legacyStage.descriptor,
  };
  next.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(legacy as never));
  await waitFor(() => nextReplies.length === 1);
  assert.equal(nextReplies[0]!.outcome, "started");
  assert.equal(legacyCalls, 1);
  await waitFor(() => !fs.existsSync(path.join(payloadDir, legacy.payload.name)));
  legacyStage.discard();
  assert.deepEqual(fs.readdirSync(payloadDir), [], "all producer leases are released before broker disposal");
  await disposeBroker(broker);
});

test("an installed routed handler alone receives exact selectors and an exact >128 KiB prompt", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const legacyReceived: SessionSpawnInput[] = [];
  const routedReceived: SessionSpawnInput[] = [];
  let resolveRouted!: (outcome: SessionSpawnOutcome) => void;
  const routedOperation = new Promise<SessionSpawnOutcome>((resolve) => { resolveRouted = resolve; });
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: (input) => { legacyReceived.push(input); return Promise.resolve("started"); },
    onRoutedSpawnRequest: (input) => { routedReceived.push(input); return routedOperation; },
  });
  assert.equal(registration.bootstrap.spawnRouting, 1, "routed support is advertised only from an installed handler");
  assert.ok(parseBootstrap(JSON.parse(JSON.stringify(registration.bootstrap))), "the marker round-trips through the env");
  const client = await connectClient(broker.socketPath);
  const replies = collectReplies(client);
  const prompt = [
    "BEGIN broker routed prompt",
    "--host elsewhere --kind pi is prompt data",
    "日本語 — café — 🚀",
    "MIDDLE line\r\n".repeat(12_000),
    "END",
    "",
  ].join("\n");
  assert.ok(Buffer.byteLength(prompt, "utf8") > 128 * 1024);
  const host = "Büro laptop (2)";
  const routed = {
    version: 1,
    type: "spawn_routed_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "abababab-abab-4bab-8bab-abababababab",
    workspace: "/existing workspace",
    title: "Routed child",
    payload: spawnPayload(registration.bootstrap, prompt),
    host,
    kind: "claude",
  };
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(routed as never));
  await waitFor(() => routedReceived.length === 1);
  assert.deepEqual(routedReceived, [{ workspace: routed.workspace, title: routed.title, prompt, host, kind: "claude" }]);
  assert.equal(legacyReceived.length, 0, "the Pi-only handler never sees a routed request");

  // Same request id with a different selector is not an exact replay.
  const altered = await connectClient(broker.socketPath);
  await expectClientClose(altered, () => altered.write(
    encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame({ ...routed, kind: "codex" } as never),
  ));
  assert.equal(routedReceived.length, 1, "a selector-altered replay never invokes the host again");

  const current = await connectClient(broker.socketPath);
  const currentReplies = collectReplies(current);
  resolveRouted("unknown");
  // An exact replay on the current connection gets the same truthful outcome
  // and never invokes the host a second time.
  current.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(routed as never));
  await waitFor(() => currentReplies.some((reply) => reply.requestId === routed.requestId));
  assert.equal(currentReplies.find((reply) => reply.requestId === routed.requestId)!.outcome, "unknown");
  assert.equal(routedReceived.length, 1);
  const legacy = {
    version: 1,
    type: "spawn_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
    workspace: "/existing workspace",
    title: "Legacy child",
    payload: spawnPayload(registration.bootstrap, "Legacy prompt."),
  };
  current.write(encodeFrame(legacy as never));
  await waitFor(() => legacyReceived.length === 1);
  assert.deepEqual(Object.keys(legacyReceived[0]!).sort(), ["prompt", "title", "workspace"],
    "the legacy handler receives exactly the three legacy fields");
  assert.equal(routedReceived.length, 1, "a legacy request never reaches the routed handler");
  await waitFor(() => currentReplies.some((reply) => reply.requestId === legacy.requestId));
  assert.equal([...replies, ...currentReplies].some((reply) => reply.requestId === routed.requestId && reply.outcome !== "unknown"), false,
    "an unknown routed outcome is never upgraded");
  await disposeBroker(broker);
});

test("missing, tampered, or NUL payloads fail without invoking the host and replay without re-reading", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let calls = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: () => { calls += 1; return Promise.resolve("started"); },
  });
  const client = await connectClient(broker.socketPath);
  const replies: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = decodeFrame(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      if (message) replies.push(message as unknown as Record<string, unknown>);
    }
  });
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never));
  const base = {
    version: 1,
    type: "spawn_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    workspace: "/existing workspace",
    title: "Hosted child",
  };

  const missing = {
    ...base,
    requestId: "99999999-9999-4999-8999-999999999999",
    payload: { name: `p-${"9".repeat(32)}.json`, size: 12, sha256: "8".repeat(64) },
  };
  client.write(encodeFrame(missing as never));
  await waitFor(() => replies.some((frame) => frame.requestId === missing.requestId));
  assert.equal(replies.find((frame) => frame.requestId === missing.requestId)?.outcome, "failed");
  assert.equal(calls, 0, "a missing private payload never reaches the host callback");

  const tamperedPrompt = "This exact staged prompt will be tampered.";
  const tamperedPayload = spawnPayload(registration.bootstrap, tamperedPrompt);
  const tamperedPath = path.join(registration.bootstrap.payloadDir as string, tamperedPayload.name);
  const original = fs.readFileSync(tamperedPath);
  fs.writeFileSync(tamperedPath, Buffer.from("X".repeat(original.length)));
  const tampered = { ...base, requestId: "88888888-8888-4888-8888-888888888888", payload: tamperedPayload };
  client.write(encodeFrame(tampered as never));
  await waitFor(() => replies.some((frame) => frame.requestId === tampered.requestId));
  assert.equal(replies.find((frame) => frame.requestId === tampered.requestId)?.outcome, "failed");
  assert.equal(calls, 0, "a size/digest mismatch never reaches the host callback");
  assert.equal(fs.existsSync(tamperedPath), true, "a rejected payload entry is preserved, never deleted");

  // An exact replay must coalesce on the completed fingerprint before reading:
  // the consumed-or-preserved payload is never re-read and no child is created.
  client.write(encodeFrame(tampered as never));
  await waitFor(() => replies.filter((frame) => frame.requestId === tampered.requestId).length === 2);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(tamperedPath), true);

  const nulPayload = spawnPayload(registration.bootstrap, "a\0b");
  const nulPath = path.join(registration.bootstrap.payloadDir as string, nulPayload.name);
  const nul = { ...base, requestId: "77777777-7777-4777-8777-777777777777", payload: nulPayload };
  client.write(encodeFrame(nul as never));
  await waitFor(() => replies.some((frame) => frame.requestId === nul.requestId));
  assert.equal(replies.find((frame) => frame.requestId === nul.requestId)?.outcome, "failed");
  assert.equal(calls, 0, "the unchanged NUL policy rejects staged prompt text");
  assert.equal(fs.existsSync(nulPath), false, "a verified payload that decodes to invalid prompt text was still consumed");

  fs.unlinkSync(tamperedPath); // Test-owned retained fixture.
  await disposeBroker(broker);
});

test("a registered payload namespace replaced before read is rejected without invoking the host", async (t) => {
  // Exercise Windows-style linked ownership on every platform, including teardown.
  payloadTest.setOwnershipPinForTests(false);
  t.after(() => payloadTest.setOwnershipPinForTests(undefined));
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  let calls = 0;
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: () => { calls += 1; return Promise.resolve("started"); },
  });
  const originalDir = registration.bootstrap.payloadDir as string;
  const staged = stageSessionHostPayload(originalDir, JSON.stringify("original owned namespace prompt"));
  stagedPayloadOwnership.push(staged);
  const payload = staged.descriptor;
  const movedDir = `${originalDir}-moved`;
  fs.renameSync(originalDir, movedDir);
  fs.mkdirSync(originalDir, { mode: 0o700 });
  fs.chmodSync(originalDir, 0o700);
  const replacementPath = path.join(originalDir, payload.name);
  fs.copyFileSync(path.join(movedDir, payload.name), replacementPath);
  fs.chmodSync(replacementPath, 0o600);

  const client = await connectClient(broker.socketPath);
  const replies: Record<string, unknown>[] = [];
  let buffer = "";
  client.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = decodeFrame(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      if (message) replies.push(message as unknown as Record<string, unknown>);
    }
  });
  const request = {
    version: 1,
    type: "spawn_request",
    instanceId: registration.bootstrap.instanceId,
    generation: registration.bootstrap.generation,
    token: registration.bootstrap.token,
    requestId: "66666666-6666-4666-8666-666666666666",
    workspace: "/existing workspace",
    title: "Replaced namespace child",
    payload,
  };
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never) + encodeFrame(request as never));
  await waitFor(() => replies.some((frame) => frame.requestId === request.requestId));
  assert.equal(replies.find((frame) => frame.requestId === request.requestId)?.outcome, "failed");
  assert.equal(calls, 0, "the broker never reads or dispatches a payload from a replaced namespace");
  assert.ok(fs.existsSync(replacementPath), "the replacement entry is preserved, never consumed or deleted");
  assert.ok(fs.existsSync(path.join(movedDir, payload.name)), "the original owned payload is preserved under its moved namespace");

  // Remove only the test-created replacement, then restore the observed namespace
  // so its ownership handle can release both the payload and any continuity pin.
  // Production cleanup must not follow a moved namespace to guess at ownership.
  fs.unlinkSync(replacementPath);
  fs.rmdirSync(originalDir);
  fs.renameSync(movedDir, originalDir);
  staged.discard();
  assert.deepEqual(fs.readdirSync(originalDir), [], "restored ownership releases the linked pin as well as the payload");
  await disposeBroker(broker);
});

/** Read decoded broker-to-reporter frames from one tracked test client. */
function watchFrames(socket: net.Socket): { frames: ReturnType<typeof decodeFrame>[] } {
  const frames: ReturnType<typeof decodeFrame>[] = [];
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index + 1);
      buffer = buffer.slice(index + 1);
      const message = decodeFrame(line);
      if (message) frames.push(message);
    }
  });
  return { frames };
}

test("legacy reporters without the activity capability never receive a request and stay truthful unknown", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound = watchFrames(client);
  client.write(JSON.stringify(helloFrame(registration.bootstrap)) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 1 })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  assert.equal(typeof registration.requestActivity, "function");
  const result = await registration.requestActivity!();
  assert.equal(result.status, "unsupported", "the host never frames an unadvertised additive request");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(outbound.frames.some((frame) => frame?.type === "activity_request"), false);

  // No reconnect churn: the same authenticated connection still accepts a
  // later valid status.
  client.write(JSON.stringify(statusFrame(registration.bootstrap, { sequence: 2, busy: true })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  assert.equal(recorded.disconnects, 0);
});

test("authenticated activity request delivers a complete fresh snapshot and advances the shared sequence fence", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound = watchFrames(client);
  const nativeSession = { sessionId: "activity-session", epoch: 3, name: "Activity" };
  client.write(JSON.stringify(helloFrame(registration.bootstrap, { capabilities: ["activity-census"] })) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1, busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  const pending = registration.requestActivity!();
  await waitFor(() => outbound.frames.some((frame) => frame?.type === "activity_request"));
  const request = outbound.frames.find((frame) => frame?.type === "activity_request");
  assert.ok(request && request.type === "activity_request");
  assert.equal(request.instanceId, INSTANCE_A);
  assert.equal(request.generation, broker.generation);
  assert.equal(request.token, registration.bootstrap.token, "the authenticated host request carries the exact capability token");
  assert.equal(request.afterSequence, 1);
  assert.equal(request.expectedSessionId, nativeSession.sessionId);
  assert.equal(request.expectedSessionEpoch, nativeSession.epoch);

  client.write(encodeFrame({
    version: 1,
    type: "activity_result",
    instanceId: INSTANCE_A,
    generation: broker.generation,
    requestId: request.requestId,
    outcome: "complete",
    status: {
      ...statusFrame(registration.bootstrap, {
        sequence: 2, busy: true, pendingInput: false, inputSurface: false,
        activity: ["Working"], nativeSession,
      }),
      backgroundTasks: 1,
      backgroundShells: 0,
      activeTasks: 3,
      activeShells: 0,
    },
    observedSessionId: nativeSession.sessionId,
    observedSessionEpoch: nativeSession.epoch,
  }));
  assert.equal((await pending).status, "complete");
  await waitFor(() => recorded.statuses.length === 2);
  assert.equal(recorded.statuses[1]?.sequence, 2);
  assert.equal(recorded.statuses[1]?.activeTasks, 3);
  assert.equal(recorded.statuses[1]?.activeShells, 0);

  // A current pushed status after the requested snapshot is still accepted:
  // the reply must not self-invalidate the registration's monotonic fence.
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 3, busy: true, pendingInput: false, inputSurface: false, activity: ["Working"], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 3);
  assert.equal(recorded.statuses[2]?.sequence, 3);
  assert.equal(recorded.disconnects, 0);
});

test("concurrent activity requests coalesce and allow exactly one bounded follow-up", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound = watchFrames(client);
  const nativeSession = { sessionId: "coalesce-session", epoch: 1, name: "Coalesce" };
  client.write(JSON.stringify(helloFrame(registration.bootstrap, { capabilities: ["activity-census"] })) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1, busy: false, pendingInput: null, inputSurface: false, activity: [], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);

  const first = registration.requestActivity!();
  const second = registration.requestActivity!();
  await waitFor(() => outbound.frames.filter((frame) => frame?.type === "activity_request").length === 1);
  const initial = outbound.frames.find((frame) => frame?.type === "activity_request");
  assert.ok(initial && initial.type === "activity_request");
  client.write(encodeFrame({
    version: 1,
    type: "activity_result",
    instanceId: INSTANCE_A,
    generation: broker.generation,
    requestId: initial.requestId,
    outcome: "unavailable",
    observedSessionId: nativeSession.sessionId,
    observedSessionEpoch: nativeSession.epoch,
  }));
  assert.equal((await first).status, "unavailable");
  assert.equal((await second).status, "unavailable", "coalesced callers share the in-flight result");
  // The coalesced caller earns one bounded follow-up after an incomplete read.
  await waitFor(() => outbound.frames.filter((frame) => frame?.type === "activity_request").length === 2);
  const followUp = outbound.frames.filter((frame) => frame?.type === "activity_request")[1];
  assert.ok(followUp && followUp.type === "activity_request");
  assert.notEqual(followUp.requestId, initial.requestId);
  client.write(encodeFrame({
    version: 1,
    type: "activity_result",
    instanceId: INSTANCE_A,
    generation: broker.generation,
    requestId: followUp.requestId,
    outcome: "complete",
    status: statusFrame(registration.bootstrap, {
      sequence: 2, busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], nativeSession,
    }),
    observedSessionId: nativeSession.sessionId,
    observedSessionEpoch: nativeSession.epoch,
  }));
  await waitFor(() => recorded.statuses.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(outbound.frames.filter((frame) => frame?.type === "activity_request").length, 2,
    "a complete follow-up never fans out another request");
});

test("a stale or reordered activity reply never replaces a newer valid live status", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound = watchFrames(client);
  const nativeSession = { sessionId: "stale-session", epoch: 2, name: "Stale" };
  client.write(JSON.stringify(helloFrame(registration.bootstrap, { capabilities: ["activity-census"] })) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1, busy: false, pendingInput: null, inputSurface: false, activity: [], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const pending = registration.requestActivity!();
  await waitFor(() => outbound.frames.some((frame) => frame?.type === "activity_request"));
  const request = outbound.frames.find((frame) => frame?.type === "activity_request");
  assert.ok(request && request.type === "activity_request");

  // A newer valid live frame arrives while the read is in flight.
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 5, busy: true, pendingInput: null, inputSurface: false, activity: ["Working"], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 2);
  // The older complete reply must not clobber it.
  client.write(encodeFrame({
    version: 1,
    type: "activity_result",
    instanceId: INSTANCE_A,
    generation: broker.generation,
    requestId: request.requestId,
    outcome: "complete",
    status: statusFrame(registration.bootstrap, {
      sequence: 4, busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], nativeSession,
    }),
    observedSessionId: nativeSession.sessionId,
    observedSessionEpoch: nativeSession.epoch,
  }));
  assert.equal((await pending).status, "stale");
  assert.equal(recorded.statuses.length, 2);
  assert.equal(recorded.statuses[1]?.sequence, 5);

  // The same authenticated owner still accepts a later current status.
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 6, busy: true, pendingInput: null, inputSurface: false, activity: ["Working"], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 3);
  assert.equal(recorded.disconnects, 0);
});

test("activity request timeout stays truthful without reconnect churn, and a later complete reply still recovers", async () => {
  brokerTest.setActivityTimeoutForTests(40);
  try {
    const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
    const recorded = recording();
    const registration = broker.register(INSTANCE_A, recorded.handlers);
    const client = await connectClient(broker.socketPath);
    const outbound = watchFrames(client);
    const nativeSession = { sessionId: "timeout-session", epoch: 1, name: "Timeout" };
    client.write(JSON.stringify(helloFrame(registration.bootstrap, { capabilities: ["activity-census"] })) + "\n");
    client.write(JSON.stringify(statusFrame(registration.bootstrap, {
      sequence: 1, busy: false, pendingInput: null, inputSurface: false, activity: [], nativeSession,
    })) + "\n");
    await waitFor(() => recorded.statuses.length === 1);
    const pending = registration.requestActivity!();
    await waitFor(() => outbound.frames.some((frame) => frame?.type === "activity_request"));
    const request = outbound.frames.find((frame) => frame?.type === "activity_request");
    assert.ok(request && request.type === "activity_request");
    assert.equal((await pending).status, "timeout");
    assert.equal(recorded.disconnects, 0, "a read-only timeout never retires the authenticated channel");

    // A newer pushed status is accepted after the timeout.
    client.write(JSON.stringify(statusFrame(registration.bootstrap, {
      sequence: 2, busy: true, pendingInput: null, inputSurface: false, activity: ["Working"], nativeSession,
    })) + "\n");
    await waitFor(() => recorded.statuses.length === 2);

    // The timed-out read may still complete later; a genuinely newer,
    // exact-session snapshot is applied rather than discarded.
    client.write(encodeFrame({
      version: 1,
      type: "activity_result",
      instanceId: INSTANCE_A,
      generation: broker.generation,
      requestId: request.requestId,
      outcome: "complete",
      status: statusFrame(registration.bootstrap, {
        sequence: 3, busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], nativeSession,
      }),
      observedSessionId: nativeSession.sessionId,
      observedSessionEpoch: nativeSession.epoch,
    }));
    await waitFor(() => recorded.statuses.length === 3);
    assert.equal(recorded.statuses[2]?.sequence, 3, "the late complete snapshot recovers without reconnect");
    assert.equal(recorded.disconnects, 0);
  } finally {
    brokerTest.setActivityTimeoutForTests(undefined);
  }
});

test("activity result identity and exact native tuple are fenced fail closed", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const recorded = recording();
  const registration = broker.register(INSTANCE_A, recorded.handlers);
  const client = await connectClient(broker.socketPath);
  const outbound = watchFrames(client);
  const nativeSession = { sessionId: "fenced-session", epoch: 4, name: "Fenced" };
  client.write(JSON.stringify(helloFrame(registration.bootstrap, { capabilities: ["activity-census"] })) + "\n");
  client.write(JSON.stringify(statusFrame(registration.bootstrap, {
    sequence: 1, busy: false, pendingInput: null, inputSurface: false, activity: [], nativeSession,
  })) + "\n");
  await waitFor(() => recorded.statuses.length === 1);
  const pending = registration.requestActivity!();
  await waitFor(() => outbound.frames.some((frame) => frame?.type === "activity_request"));
  const request = outbound.frames.find((frame) => frame?.type === "activity_request");
  assert.ok(request && request.type === "activity_request");
  client.write(encodeFrame({
    version: 1,
    type: "activity_result",
    instanceId: INSTANCE_B, // wrong exact owner
    generation: broker.generation,
    requestId: request.requestId,
    outcome: "complete",
    status: statusFrame(registration.bootstrap, {
      sequence: 2, busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], nativeSession,
    }),
    observedSessionId: nativeSession.sessionId,
    observedSessionEpoch: nativeSession.epoch,
  }));
  await expectClientClose(client);
  assert.equal((await pending).status, "disconnected");
  assert.equal(recorded.statuses.length, 1);
});

test("a late complete reply never disturbs the coalesced follow-up still in flight", async () => {
  brokerTest.setActivityTimeoutForTests(40);
  try {
    const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
    const recorded = recording();
    const registration = broker.register(INSTANCE_A, recorded.handlers);
    const client = await connectClient(broker.socketPath);
    const outbound = watchFrames(client);
    const nativeSession = { sessionId: "late-follow-up", epoch: 1, name: "Late" };
    client.write(JSON.stringify(helloFrame(registration.bootstrap, { capabilities: ["activity-census"] })) + "\n");
    client.write(JSON.stringify(statusFrame(registration.bootstrap, {
      sequence: 1, busy: false, pendingInput: null, inputSurface: false, activity: [], nativeSession,
    })) + "\n");
    await waitFor(() => recorded.statuses.length === 1);
    const first = registration.requestActivity!();
    const second = registration.requestActivity!();
    await waitFor(() => outbound.frames.some((value) => value?.type === "activity_request"));
    const firstRequest = outbound.frames.find((value) => value?.type === "activity_request");
    assert.ok(firstRequest && firstRequest.type === "activity_request");
    assert.equal((await first).status, "timeout");
    assert.equal((await second).status, "timeout");
    await waitFor(() => outbound.frames.filter((value) => value?.type === "activity_request").length === 2);
    const followUp = outbound.frames.filter((value) => value?.type === "activity_request")[1];
    assert.ok(followUp && followUp.type === "activity_request");

    // The first, timed-out request completes late while the follow-up is
    // pending: apply it without satisfying or destroying the follow-up.
    client.write(encodeFrame({
      version: 1,
      type: "activity_result",
      instanceId: INSTANCE_A,
      generation: broker.generation,
      requestId: firstRequest.requestId,
      outcome: "complete",
      status: statusFrame(registration.bootstrap, {
        sequence: 2, busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], nativeSession,
      }),
      observedSessionId: nativeSession.sessionId,
      observedSessionEpoch: nativeSession.epoch,
    }));
    await waitFor(() => recorded.statuses.length === 2);
    assert.equal(recorded.statuses[1]?.sequence, 2);
    assert.equal(recorded.disconnects, 0);

    client.write(encodeFrame({
      version: 1,
      type: "activity_result",
      instanceId: INSTANCE_A,
      generation: broker.generation,
      requestId: followUp.requestId,
      outcome: "complete",
      status: statusFrame(registration.bootstrap, {
        sequence: 3, busy: true, pendingInput: false, inputSurface: false, activity: ["Working"], nativeSession,
      }),
      observedSessionId: nativeSession.sessionId,
      observedSessionEpoch: nativeSession.epoch,
    }));
    await waitFor(() => recorded.statuses.length === 3);
    assert.equal(recorded.statuses[2]?.sequence, 3);
    assert.equal(recorded.disconnects, 0);
  } finally {
    brokerTest.setActivityTimeoutForTests(undefined);
  }
});


// ---------------------------------------------------------------------------
// Read-only SessionHosts discovery (issue #493)
// ---------------------------------------------------------------------------

/** Byte-safe frame collector: multibyte ids may straddle socket chunks. */
function collectRawFrames(client: net.Socket): { frames: string[]; bytes: number[] } {
  const frames: string[] = [];
  const bytes: number[] = [];
  let buffered = Buffer.alloc(0);
  client.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    let newline: number;
    while ((newline = buffered.indexOf(0x0a)) >= 0) {
      const line = buffered.subarray(0, newline + 1);
      buffered = buffered.subarray(newline + 1);
      bytes.push(line.length);
      frames.push(new TextDecoder("utf-8", { fatal: true }).decode(line));
    }
  });
  return { frames, bytes };
}

function hostsRequestFrame(bootstrap: SessionHostBootstrap, requestId: string, token = bootstrap.token): string {
  return encodeFrame({
    version: 1,
    type: "hosts_request",
    instanceId: bootstrap.instanceId,
    generation: bootstrap.generation,
    token,
    requestId,
  } as never);
}

function maxHostsSnapshot(): SessionHostsSnapshot {
  return {
    ownKinds: ["pi", "claude", "codex"],
    hosts: Array.from({ length: 64 }, (_, index) => ({
      id: `${String(index).padStart(2, "0")}${index % 2 === 0 ? "\udc00".repeat(126) : "日".repeat(125) + " "}`,
      // Legal 64-byte saved labels; every eighth repeats one descriptive label.
      label: index % 8 === 0 ? "ai-inference-machine" : `host ${String(index).padStart(2, "0")} ${"x".repeat(56)}`,
      kinds: index % 3 === 0 ? ["pi", "claude", "codex"] as const : index % 3 === 1 ? ["claude"] as const : ["codex"] as const,
    })),
  };
}

function discoveryHandlers(onSessionHostsRequest: NonNullable<Parameters<StatusBroker["register"]>[1]["onSessionHostsRequest"]>, calls: { spawn: number }) {
  return {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onSpawnRequest: () => { calls.spawn += 1; return Promise.resolve("failed" as const); },
    onRoutedSpawnRequest: () => { calls.spawn += 1; return Promise.resolve("failed" as const); },
    onSessionHostsRequest,
  };
}

test("SessionHosts discovery is advertised only with installed discovery and routed-spawn handlers", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const snapshot = async () => ({ ownKinds: ["pi" as const], hosts: [] });
  const none = broker.register(INSTANCE_A, { onStatus: () => undefined, onDisconnect: () => undefined });
  const discoveryOnly = broker.register(INSTANCE_B, {
    onStatus: () => undefined, onDisconnect: () => undefined, onSessionHostsRequest: snapshot,
  });
  const both = broker.register(INSTANCE_C, discoveryHandlers(snapshot, { spawn: 0 }));
  assert.equal(Object.hasOwn(none.bootstrap, "sessionHosts"), false);
  assert.equal(Object.hasOwn(discoveryOnly.bootstrap, "sessionHosts"), false, "discovery describes routed destinations only");
  assert.equal(both.bootstrap.sessionHosts, 1);
  assert.equal(both.bootstrap.spawnRouting, 1);
  assert.deepEqual(parseBootstrap(JSON.parse(JSON.stringify(both.bootstrap))), both.bootstrap);

  // A request on a registration without the advertised capability gets one
  // definite read-only unavailable page and the connection stays usable.
  const client = await connectClient(broker.socketPath);
  const raw = collectRawFrames(client);
  client.write(encodeFrame(helloFrame(discoveryOnly.bootstrap) as never)
    + hostsRequestFrame(discoveryOnly.bootstrap, "aaaaaaaa-0000-4000-8000-000000000001"));
  await waitFor(() => raw.frames.length === 1);
  const page = decodeFrame(raw.frames[0]!) as SessionHostHostsResult;
  assert.equal(page.outcome, "unavailable");
  assert.equal(client.destroyed, false);
  await disposeBroker(broker);
});

test("SessionHosts returns a complete authenticated multi-frame snapshot of 64 long Unicode ids and max labels without spawning", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const snapshot = maxHostsSnapshot();
  const calls = { spawn: 0, hosts: 0 };
  const registration = broker.register(INSTANCE_A, discoveryHandlers(async ({ signal }) => {
    calls.hosts += 1;
    assert.equal(signal.aborted, false);
    return snapshot;
  }, calls));
  const payloadDir = registration.bootstrap.payloadDir as string;
  const client = await connectClient(broker.socketPath);
  const raw = collectRawFrames(client);
  const requestId = "bbbbbbbb-0000-4000-8000-000000000001";
  client.write(encodeFrame(helloFrame(registration.bootstrap) as never) + hostsRequestFrame(registration.bootstrap, requestId));
  const assembler = new SessionHostsResultAssembler(requestId);
  let step: ReturnType<SessionHostsResultAssembler["accept"]> = { status: "pending" };
  await waitFor(() => {
    while (raw.frames.length > 0 && step.status === "pending") {
      const page = decodeFrame(raw.frames.shift()!) as SessionHostHostsResult;
      assert.equal(page.type, "hosts_result");
      assert.equal(page.token, registration.bootstrap.token, "every page is authenticated with the registration token");
      assert.equal(page.generation, registration.bootstrap.generation);
      step = assembler.accept(page);
    }
    return step.status !== "pending";
  });
  assert.equal(step.status, "complete");
  assert.deepEqual((step as { snapshot: SessionHostsSnapshot }).snapshot, snapshot);
  assert.ok(raw.bytes.length > 1, "the snapshot needed more than one frame");
  assert.ok(raw.bytes.every((length) => length <= MAX_STATUS_FRAME_BYTES), "each page fits the existing frame cap");
  assert.equal(calls.hosts, 1);
  assert.equal(calls.spawn, 0, "discovery never reaches a spawn handler");
  assert.deepEqual(fs.readdirSync(payloadDir), [], "discovery stages and reads no payload");
  await disposeBroker(broker);
});

test("SessionHosts reports unavailable for throwing, malformed, or late handlers and closes on bad auth or reused ids", async () => {
  brokerTest.setHostsTimeoutForTests(30);
  try {
    const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
    let mode: "throw" | "malformed" | "unlabeled" | "hang" = "throw";
    const signals: AbortSignal[] = [];
    const calls = { spawn: 0 };
    const registration = broker.register(INSTANCE_A, discoveryHandlers(({ signal }) => {
      signals.push(signal);
      if (mode === "throw") throw new Error("projection unavailable");
      if (mode === "malformed") return { ownKinds: ["pi"], hosts: [{ id: "a", label: "A", kinds: ["pi"] }, { id: "a", label: "A", kinds: [] }] } as never;
      if (mode === "unlabeled") return { ownKinds: ["pi"], hosts: [{ id: "a", kinds: ["pi"] }] } as never;
      return new Promise<never>(() => undefined);
    }, calls));
    const client = await connectClient(broker.socketPath);
    const raw = collectRawFrames(client);
    client.write(encodeFrame(helloFrame(registration.bootstrap) as never));
    for (const [index, next] of (["throw", "malformed", "unlabeled", "hang"] as const).entries()) {
      mode = next;
      client.write(hostsRequestFrame(registration.bootstrap, `cccccccc-0000-4000-8000-00000000000${index}`));
      await waitFor(() => raw.frames.length === index + 1);
      const page = decodeFrame(raw.frames[index]!) as SessionHostHostsResult;
      assert.equal(page.outcome, "unavailable", `${next} handler is reported unavailable, never as an empty listing`);
      assert.equal(Object.hasOwn(page, "hosts"), false);
    }
    assert.equal(signals[3]!.aborted, true, "the deadline aborts the handler signal");

    // Reusing a request id is a protocol violation.
    await expectClientClose(client, () => client.write(hostsRequestFrame(registration.bootstrap, "cccccccc-0000-4000-8000-000000000000")));

    // A wrong token closes the connection before the handler runs.
    const before = signals.length;
    const intruder = await connectClient(broker.socketPath);
    intruder.write(encodeFrame(helloFrame(registration.bootstrap) as never));
    await expectClientClose(intruder, () => intruder.write(
      hostsRequestFrame(registration.bootstrap, "cccccccc-0000-4000-8000-000000000009", "f".repeat(64)),
    ));
    assert.equal(signals.length, before, "an unauthenticated request never reaches the discovery handler");

    // Disconnect while pending aborts the handler without a reply or spawn.
    mode = "hang";
    const last = await connectClient(broker.socketPath);
    last.write(encodeFrame(helloFrame(registration.bootstrap) as never)
      + hostsRequestFrame(registration.bootstrap, "cccccccc-0000-4000-8000-00000000000a"));
    await waitFor(() => signals.length === before + 1);
    last.destroy();
    await waitFor(() => signals[before]!.aborted);
    assert.equal(calls.spawn, 0);
    await disposeBroker(broker);
  } finally {
    brokerTest.setHostsTimeoutForTests(undefined);
  }
});

test("workspace creation is advertised only from an explicit declaration and an undeclared request is refused before any read", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const routedReceived: SessionSpawnInput[] = [];
  const declaredReceived: SessionSpawnInput[] = [];
  const undeclared = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onRoutedSpawnRequest: (input) => { routedReceived.push(input); return Promise.resolve("started"); },
  });
  assert.equal(undeclared.bootstrap.spawnRouting, 1);
  assert.equal(Object.hasOwn(undeclared.bootstrap, "spawnCreateWorkspace"), false,
    "a routed handler alone never advertises workspace creation");
  const declarationOnly = broker.register("22222222-2222-4222-8222-222222222222", {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    routedSpawnCreateWorkspace: true,
  });
  assert.equal(Object.hasOwn(declarationOnly.bootstrap, "spawnCreateWorkspace"), false,
    "a declaration without the routed handler it describes advertises nothing");
  const declared = broker.register("33333333-3333-4333-8333-333333333333", {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onRoutedSpawnRequest: (input) => { declaredReceived.push(input); return Promise.resolve("started"); },
    routedSpawnCreateWorkspace: true,
  });
  assert.equal(declared.bootstrap.spawnCreateWorkspace, 1);
  assert.deepEqual(parseBootstrap(JSON.parse(JSON.stringify(declared.bootstrap)))?.spawnCreateWorkspace, 1,
    "the marker round-trips through the env");

  const base = (bootstrap: SessionHostBootstrap, requestId: string) => ({
    version: 1,
    type: "spawn_routed_request",
    instanceId: bootstrap.instanceId,
    generation: bootstrap.generation,
    token: bootstrap.token,
    requestId,
    workspace: "/destination/new workspace",
    title: "Creating child",
    payload: spawnPayload(bootstrap, "Create prompt."),
    createWorkspace: true,
  });

  // Undeclared: a definite failure and the routed handler is never invoked.
  const client = await connectClient(broker.socketPath);
  const replies = collectReplies(client);
  const refused = base(undeclared.bootstrap, "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1");
  client.write(encodeFrame(helloFrame(undeclared.bootstrap) as never) + encodeFrame(refused as never));
  await waitFor(() => replies.length === 1);
  assert.equal(replies[0]!.outcome, "failed");
  assert.deepEqual(routedReceived, [], "an old routed handler can never silently ignore creation");

  // Declared: the exact intent reaches the handler once.
  const declaredClient = await connectClient(broker.socketPath);
  const declaredReplies = collectReplies(declaredClient);
  const accepted = { ...base(declared.bootstrap, "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2"), kind: "pi" };
  declaredClient.write(encodeFrame(helloFrame(declared.bootstrap) as never) + encodeFrame(accepted as never));
  await waitFor(() => declaredReplies.length === 1);
  assert.equal(declaredReplies[0]!.outcome, "started");
  assert.deepEqual(declaredReceived, [{
    workspace: accepted.workspace, title: accepted.title, prompt: "Create prompt.", kind: "pi", createWorkspace: true,
  }]);

  // The creation intent is part of the replay fingerprint: the same request id
  // with only the flag removed (the selector keeps the routed family) is not a replay.
  const altered = await connectClient(broker.socketPath);
  const { createWorkspace: _dropped, ...withoutCreate } = accepted;
  void _dropped;
  await expectClientClose(altered, () => altered.write(
    encodeFrame(helloFrame(declared.bootstrap) as never) + encodeFrame(withoutCreate as never),
  ));
  assert.equal(declaredReceived.length, 1, "a creation-altered replay never invokes the host again");
  await disposeBroker(broker);
});

test("#857: clone support is advertised only beside creation, and an undeclared clone is refused before any read", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const received: SessionSpawnInput[] = [];
  const routed = (input: SessionSpawnInput) => { received.push(input); return Promise.resolve("started" as const); };
  const cloneOnly = broker.register(INSTANCE_A, {
    onStatus: () => undefined, onDisconnect: () => undefined, onRoutedSpawnRequest: routed, routedSpawnCloneWorkspace: true,
  });
  assert.equal(Object.hasOwn(cloneOnly.bootstrap, "spawnCloneWorkspace"), false, "clone never stands without creation");
  const createOnly = broker.register(INSTANCE_B, {
    onStatus: () => undefined, onDisconnect: () => undefined, onRoutedSpawnRequest: routed, routedSpawnCreateWorkspace: true,
  });
  assert.equal(createOnly.bootstrap.spawnCreateWorkspace, 1);
  assert.equal(Object.hasOwn(createOnly.bootstrap, "spawnCloneWorkspace"), false, "creation alone never advertises clone");
  const both = broker.register(INSTANCE_C, {
    onStatus: () => undefined, onDisconnect: () => undefined, onRoutedSpawnRequest: routed,
    routedSpawnCreateWorkspace: true, routedSpawnCloneWorkspace: true,
  });
  assert.equal(both.bootstrap.spawnCloneWorkspace, 1);
  assert.equal(parseBootstrap(JSON.parse(JSON.stringify(both.bootstrap)))?.spawnCloneWorkspace, 1, "the marker round-trips");

  const client = await connectClient(broker.socketPath);
  const replies = collectReplies(client);
  const frame = {
    version: 1, type: "spawn_routed_request", instanceId: createOnly.bootstrap.instanceId,
    generation: createOnly.bootstrap.generation, token: createOnly.bootstrap.token,
    requestId: "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1", workspace: "/destination/clone", title: "Clone child",
    payload: spawnPayload(createOnly.bootstrap, "Clone prompt."),
    createWorkspace: { clone: { url: "https://example.test/repo.git" } },
  };
  client.write(encodeFrame(helloFrame(createOnly.bootstrap) as never) + encodeFrame(frame as never));
  await waitFor(() => replies.length === 1);
  assert.equal(replies[0]!.outcome, "failed");
  assert.equal(Object.hasOwn(replies[0]!, "cloneFailure"), false, "a refusal before any read carries no clone reason");
  assert.deepEqual(received, [], "an undeclared clone is never served as a plain creation");
  await disposeBroker(broker);
});

test("#857: a declared clone reaches the handler exactly, relays only fixed reasons for clones, and fingerprints the clone", async () => {
  const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
  const received: SessionSpawnInput[] = [];
  const answers: unknown[] = [];
  const registration = broker.register(INSTANCE_A, {
    onStatus: () => undefined,
    onDisconnect: () => undefined,
    onRoutedSpawnRequest: (input) => { received.push(input); return Promise.resolve(answers.shift() as SessionSpawnOutcome); },
    routedSpawnCreateWorkspace: true,
    routedSpawnCloneWorkspace: true,
  });
  const bootstrap = registration.bootstrap;
  const frame = (requestId: string, createWorkspace: unknown, prompt = "Clone prompt.") => ({
    version: 1, type: "spawn_routed_request", instanceId: bootstrap.instanceId, generation: bootstrap.generation,
    token: bootstrap.token, requestId, workspace: "/destination/clone", title: "Clone child",
    payload: spawnPayload(bootstrap, prompt), kind: "codex", createWorkspace,
  });
  const client = await connectClient(broker.socketPath);
  const replies = collectReplies(client);
  client.write(encodeFrame(helloFrame(bootstrap) as never));

  const clone = { clone: { url: "ssh://git@example.test:2222/team/repo.git", branch: "release/1.0" } };
  const ids = ["e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1", "e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2",
    "e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3", "e4e4e4e4-e4e4-4e4e-8e4e-e4e4e4e4e4e4"];
  // A fixed reason for a clone is relayed exactly.
  answers.push({ outcome: "failed", cloneFailure: "checkout" });
  const first = frame(ids[0]!, clone);
  client.write(encodeFrame(first as never));
  await waitFor(() => replies.length === 1);
  assert.deepEqual({ outcome: replies[0]!.outcome, cloneFailure: replies[0]!.cloneFailure }, { outcome: "failed", cloneFailure: "checkout" });
  assert.deepEqual(received[0], {
    workspace: "/destination/clone", title: "Clone child", prompt: "Clone prompt.", kind: "codex", createWorkspace: clone,
  }, "the exact clone object, never downgraded to true");
  assert.equal(Object.isFrozen(received[0]!.createWorkspace), true, "the handler receives the owned immutable copy");

  // An exact replay coalesces to the same fixed answer without another call.
  client.write(encodeFrame(first as never));
  await waitFor(() => replies.length === 2);
  assert.equal(replies[1]!.cloneFailure, "checkout");
  assert.equal(received.length, 1);

  // Malformed or extra reasons degrade to the plain definite failure, never a leak.
  answers.push({ outcome: "failed", cloneFailure: "fatal: could not read from /home/private" });
  client.write(encodeFrame(frame(ids[1]!, clone) as never));
  await waitFor(() => replies.length === 3);
  assert.equal(replies[2]!.outcome, "failed");
  assert.equal(Object.hasOwn(replies[2]!, "cloneFailure"), false);

  // A clone reason answering a non-clone request is dropped; the failure is kept.
  answers.push({ outcome: "failed", cloneFailure: "git" });
  client.write(encodeFrame(frame(ids[2]!, true) as never));
  await waitFor(() => replies.length === 4);
  assert.equal(replies[3]!.outcome, "failed");
  assert.equal(Object.hasOwn(replies[3]!, "cloneFailure"), false);
  assert.equal(received[2]!.createWorkspace, true);

  // A started clone keeps its address.
  answers.push({ outcome: "started", address: { hostId: `h_${"a".repeat(43)}`, sessionId: `s_${"b".repeat(43)}` } });
  client.write(encodeFrame(frame(ids[3]!, { clone: { url: "https://example.test/r" } }) as never));
  await waitFor(() => replies.length === 5);
  assert.equal(replies[4]!.outcome, "started");

  // The clone is part of the replay fingerprint: a changed branch under a used id is a violation.
  const altered = await connectClient(broker.socketPath);
  await expectClientClose(altered, () => altered.write(encodeFrame(helloFrame(bootstrap) as never)
    + encodeFrame({ ...first, createWorkspace: { clone: { ...clone.clone, branch: "main" } } } as never)));
  assert.equal(received.length, 4, "a clone-altered replay never invokes the host again");
  await disposeBroker(broker);
});

test("#857: only a clone waits on the longer clone deadline, and its expiry is unknown, never retried", async () => {
  brokerTest.setSpawnTimeoutForTests(30);
  brokerTest.setCloneSpawnTimeoutForTests(250);
  try {
    const broker = await createStatusBroker({ socketRoot: makeSocketRoot() });
    let calls = 0;
    const registration = broker.register(INSTANCE_A, {
      onStatus: () => undefined,
      onDisconnect: () => undefined,
      onRoutedSpawnRequest: () => { calls += 1; return new Promise<never>(() => undefined); },
      routedSpawnCreateWorkspace: true,
      routedSpawnCloneWorkspace: true,
    });
    const bootstrap = registration.bootstrap;
    const frame = (requestId: string, createWorkspace: unknown) => ({
      version: 1, type: "spawn_routed_request", instanceId: bootstrap.instanceId, generation: bootstrap.generation,
      token: bootstrap.token, requestId, workspace: "/destination/slow", title: "Slow",
      payload: spawnPayload(bootstrap, "Slow."), createWorkspace,
    });
    const client = await connectClient(broker.socketPath);
    const replies = collectReplies(client);
    const started = Date.now();
    client.write(encodeFrame(helloFrame(bootstrap) as never)
      + encodeFrame(frame("f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1", true) as never)
      + encodeFrame(frame("f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2", { clone: { url: "https://example.test/r" } }) as never));
    await waitFor(() => replies.length === 1);
    assert.equal(replies[0]!.requestId, "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1", "the plain creation keeps the ordinary deadline");
    assert.equal(replies[0]!.outcome, "unknown");
    await waitFor(() => replies.length === 2);
    assert.equal(replies[1]!.outcome, "unknown");
    assert.equal(Object.hasOwn(replies[1]!, "cloneFailure"), false, "a lost clone outcome is unknown, never a guessed reason");
    assert.ok(Date.now() - started >= 200, "the clone waited on its own deadline");
    assert.equal(calls, 2, "each request invoked the handler once");
    await disposeBroker(broker);
  } finally {
    brokerTest.setSpawnTimeoutForTests(undefined);
    brokerTest.setCloneSpawnTimeoutForTests(undefined);
  }
});

// ---------------------------------------------------------------------------
// Retained native route credentials after release and across broker generations
// ---------------------------------------------------------------------------
//
// FIXTURE-ONLY SCOPE: each case owns its brokers and registers synthetic native
// sources directly. A "retained route" is only the three exact bootstraps one
// launch was issued (status hook, MCP, review), held as serialized bytes the way
// a durable route would hold them. No provider, route file, marker, or host runs.
// These cases prove the broker's existing live-authorization fences only: a
// released exact registration authenticates nothing, a new broker generation
// never adopts old credentials even when the same instance id registers again,
// and refused probes never disturb other exact registrations.

const NATIVE_ROUTE_SESSION = "44444444-4444-4444-8444-444444444444";

type NativeRouteFamily = "hook" | "mcp" | "review";

interface RetainedNativeRoute {
  readonly hook: NativeHookBootstrap;
  readonly mcp: NativeMcpBootstrap;
  readonly review: NativeReviewBootstrap;
}

interface NativeRouteSources {
  readonly route: RetainedNativeRoute;
  readonly calls: Record<NativeRouteFamily, number>;
  release(): void;
}

function nativeRouteBroker(broker: StatusBroker): NativeReviewStatusBroker {
  return broker as NativeReviewStatusBroker;
}

/** Register one instance id in all three native families of one broker. */
function registerNativeRoute(broker: StatusBroker, instanceId: string): NativeRouteSources {
  const native = nativeRouteBroker(broker);
  const calls: Record<NativeRouteFamily, number> = { hook: 0, mcp: 0, review: 0 };
  const hook = native.registerNativeHookSource(instanceId, "claude", {
    onEvent: () => { calls.hook += 1; },
    onFailure: () => undefined,
  });
  const mcp = native.registerNativeMcpSource(instanceId, "claude", {
    listTools: async () => { calls.mcp += 1; return []; },
    callTool: async () => { calls.mcp += 1; return { content: [] }; },
  }, { claudeContinuity: true });
  const review = native.registerNativeReviewSource(instanceId, "claude", {
    onReviewRequest: async () => { calls.review += 1; return { action: "allow" }; },
  });
  return {
    route: { hook: hook.bootstrap, mcp: mcp.bootstrap, review: review.bootstrap },
    calls,
    release: () => {
      hook.release();
      mcp.release();
      review.release();
    },
  };
}

function nativeRouteHookLine(bootstrap: NativeHookBootstrap, overrides: { generation?: string; token?: string } = {}): string {
  return encodeNativeHookFrame({
    version: 1,
    type: "native_hook_event",
    instanceId: bootstrap.instanceId,
    generation: overrides.generation ?? bootstrap.generation,
    backend: bootstrap.backend,
    token: overrides.token ?? bootstrap.token,
    hook_event_name: "SessionStart",
    session_id: NATIVE_ROUTE_SESSION,
    cwd: process.cwd(),
    source: "startup",
  });
}

function nativeRouteMcpLine(bootstrap: NativeMcpBootstrap, overrides: { generation?: string; token?: string } = {}): string {
  return encodeNativeMcpHello({
    ...bootstrap,
    generation: overrides.generation ?? bootstrap.generation,
    token: overrides.token ?? bootstrap.token,
  });
}

function nativeRouteReviewLine(bootstrap: NativeReviewBootstrap, overrides: { generation?: string; token?: string } = {}): string {
  return encodeNativeReviewRequestFrame({
    version: 1,
    type: "native_review_request",
    instanceId: bootstrap.instanceId,
    generation: overrides.generation ?? bootstrap.generation,
    backend: bootstrap.backend,
    token: overrides.token ?? bootstrap.token,
    event: "Stop",
    sessionId: NATIVE_ROUTE_SESSION,
  });
}

/** The broker's refusal: a silent close with no answer bytes at all. */
async function expectNativeRouteRefusal(socketPath: string, line: string, label: string): Promise<void> {
  const socket = await connectClient(socketPath);
  let received = "";
  socket.on("data", (chunk: Buffer) => { received += chunk.toString("utf8"); });
  await expectBrokerRejection(socket, () => socket.write(line));
  assert.equal(received, "", `${label}: refused without any answer`);
}

/** One authenticated exchange: the first answer line, after which the client closes. */
async function nativeRouteAnswer(socketPath: string, line: string): Promise<string> {
  const socket = await connectClient(socketPath);
  let received = "";
  socket.on("data", (chunk: Buffer) => { received += chunk.toString("utf8"); });
  socket.write(line);
  await waitFor(() => received.includes("\n") || socket.destroyed);
  const newline = received.indexOf("\n");
  socket.destroy();
  await clients.get(socket)?.closePromise;
  assert.notEqual(newline, -1, "the broker answered the authenticated exchange");
  return received.slice(0, newline);
}

async function expectNativeRouteRefusedEverywhere(
  socketPath: string,
  route: RetainedNativeRoute,
  label: string,
  overrides: { generation?: string; token?: (family: NativeRouteFamily) => string } = {},
): Promise<void> {
  const pick = (family: NativeRouteFamily) => ({
    ...(overrides.generation === undefined ? {} : { generation: overrides.generation }),
    ...(overrides.token === undefined ? {} : { token: overrides.token(family) }),
  });
  await expectNativeRouteRefusal(socketPath, nativeRouteHookLine(route.hook, pick("hook")), `${label} (status hook)`);
  await expectNativeRouteRefusal(socketPath, nativeRouteMcpLine(route.mcp, pick("mcp")), `${label} (MCP)`);
  await expectNativeRouteRefusal(socketPath, nativeRouteReviewLine(route.review, pick("review")), `${label} (review)`);
}

async function expectNativeRouteAcceptedEverywhere(socketPath: string, route: RetainedNativeRoute): Promise<void> {
  assert.equal(decodeNativeHookAck(await nativeRouteAnswer(socketPath, nativeRouteHookLine(route.hook)))?.accepted, true);
  assert.equal(decodeNativeMcpServerFrame(await nativeRouteAnswer(socketPath, nativeRouteMcpLine(route.mcp)))?.type, "native_mcp_ready");
  assert.equal(decodeNativeReviewServerFrame(await nativeRouteAnswer(socketPath, nativeRouteReviewLine(route.review)))?.type, "native_review_response");
}

test("released exact native route registrations refuse their retained credentials while unrelated exact registrations keep authenticating", async () => {
  const broker = await createStatusBroker();
  const failed = registerNativeRoute(broker, INSTANCE_A);
  const unrelated = registerNativeRoute(broker, INSTANCE_B);
  const retainedBytes = JSON.stringify(failed.route);
  const retained = JSON.parse(retainedBytes) as RetainedNativeRoute;
  const counts = () => ({
    mcp: (broker as unknown as { __nativeMcpLaneCountsForTests(): { sources: number } }).__nativeMcpLaneCountsForTests().sources,
    review: (broker as unknown as { __nativeReviewLaneCountsForTests(): { sources: number } }).__nativeReviewLaneCountsForTests().sources,
  });
  assert.deepEqual(counts(), { mcp: 2, review: 2 });

  // The retained bytes are real credentials while their registrations are live.
  await expectNativeRouteAcceptedEverywhere(broker.socketPath, retained);
  await waitFor(() => failed.calls.hook === 1 && failed.calls.review === 1);
  const callsBeforeRelease = { ...failed.calls };

  // The owner's synchronous release of exactly these three registrations.
  failed.release();
  assert.deepEqual(counts(), { mcp: 1, review: 1 }, "only the released route's sources are gone");
  await expectNativeRouteRefusedEverywhere(broker.socketPath, retained, "retained bytes after release");
  assert.deepEqual(failed.calls, callsBeforeRelease, "no refused probe reached a released source");

  // Stale probes of another row, and cross-family use of its tokens, are refused too.
  await expectNativeRouteRefusal(broker.socketPath,
    nativeRouteReviewLine(unrelated.route.review, { token: unrelated.route.hook.token }), "a status token on the review family");
  await expectNativeRouteRefusal(broker.socketPath,
    nativeRouteHookLine(unrelated.route.hook, { token: unrelated.route.mcp.token }), "an MCP token on the status family");
  await expectNativeRouteRefusal(broker.socketPath,
    nativeRouteMcpLine(unrelated.route.mcp, { token: unrelated.route.review.token }), "a review token on the MCP family");
  await expectNativeRouteRefusal(broker.socketPath,
    nativeRouteHookLine(unrelated.route.hook, { token: retained.hook.token }), "the released row's token on another instance");
  // A repeated release is idempotent and still names only its own registrations.
  failed.release();
  assert.deepEqual(unrelated.calls, { hook: 0, mcp: 0, review: 0 }, "no refused probe reached the unrelated sources");
  assert.deepEqual(counts(), { mcp: 1, review: 1 });

  // The unrelated exact registrations are untouched and still authenticate.
  await expectNativeRouteAcceptedEverywhere(broker.socketPath, unrelated.route);
  await waitFor(() => unrelated.calls.hook === 1 && unrelated.calls.review === 1);
  assert.equal(JSON.stringify(retained), retainedBytes, "the retained bytes were presented unchanged");
  unrelated.release();
  await disposeBroker(broker);
});

test("a fresh broker generation refuses retained native route credentials even when the same instance id registers again", async () => {
  const previous = await createStatusBroker();
  const original = registerNativeRoute(previous, INSTANCE_C);
  const retainedBytes = JSON.stringify(original.route);
  const retained = JSON.parse(retainedBytes) as RetainedNativeRoute;
  original.release();
  await disposeBroker(previous);

  // The next host generation registers the SAME id in every family. Its endpoint is
  // new, so the retained credentials are presented there (the retained endpoint is gone).
  const current = await createStatusBroker();
  assert.notEqual(current.generation, retained.hook.generation);
  const reissued = registerNativeRoute(current, INSTANCE_C);
  for (const family of ["hook", "mcp", "review"] as const) {
    assert.equal(reissued.route[family].instanceId, INSTANCE_C);
    assert.equal(reissued.route[family].generation, current.generation);
  }

  await expectNativeRouteRefusedEverywhere(current.socketPath, retained, "retained bytes on a new generation");
  // Each fence alone refuses: the old generation with the new tokens, and the new
  // generation with the old tokens.
  await expectNativeRouteRefusedEverywhere(current.socketPath, reissued.route, "old generation, reissued tokens", {
    generation: retained.hook.generation,
  });
  await expectNativeRouteRefusedEverywhere(current.socketPath, reissued.route, "new generation, retained tokens", {
    token: (family) => retained[family].token,
  });
  assert.deepEqual(reissued.calls, { hook: 0, mcp: 0, review: 0 }, "no refused probe reached the reissued sources");

  // Positive control: the reissued credentials themselves authenticate.
  await expectNativeRouteAcceptedEverywhere(current.socketPath, reissued.route);
  await waitFor(() => reissued.calls.hook === 1 && reissued.calls.review === 1);
  assert.equal(JSON.stringify(retained), retainedBytes, "the retained bytes were presented unchanged");
  reissued.release();
  await disposeBroker(current);
});
