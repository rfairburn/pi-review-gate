/**
 * #682 native MCP lane: closed broker family, broker registration, and the
 * stdio relay entry.
 *
 * Everything here runs against real local sockets of a real broker, with
 * owned test fixtures under the worker root: an injected recording endpoint,
 * private bootstrap files, and one genuine compiled relay child. No provider
 * CLI, model, approval, configuration, or authority state is used.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { afterEach, type TestContext } from "node:test";

import {
  __test as brokerTest,
  createStatusBroker,
  type NativeMcpStatusBroker,
  type StatusBrokerStatusHandlers,
} from "../src/session-host/broker";
import { __test as endpointTest } from "../src/session-host/local-endpoint";
import {
  MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION,
  MAX_NATIVE_MCP_REQUEST_FRAME_BYTES,
  NativeMcpFrameReader,
  decodeNativeMcpBootstrap,
  decodeNativeMcpClientFrame,
  decodeNativeMcpHello,
  decodeNativeMcpServerFrame,
  encodeNativeMcpBootstrap,
  encodeNativeMcpClientFrame,
  encodeNativeMcpHello,
  encodeNativeMcpStartupCatalog,
  type NativeMcpBootstrap,
} from "../src/session-host/native-mcp-protocol";
import type { NativeClaudeAttachRoute } from "../src/session-host/native-claude-attach-routing-store";
import {
  CLAUDE_ATTACH_ROUTE_ARG,
  NATIVE_MCP_BOOTSTRAP_FILE_NAME,
  NATIVE_MCP_RELAY_BOOTSTRAP_FLAG,
  NATIVE_MCP_STARTUP_CATALOG_FILE_NAME,
  flushNativeMcpOutput,
  isProtectedNativeMcpSocketPath,
  openNativeMcpBrokerLane,
  type NativeMcpPathStats,
  readNativeMcpBootstrapFile,
  readNativeMcpStartupCatalogFile,
  runNativeMcpRelay,
  selectNativeMcpRelayCredentialArgv,
  type NativeMcpBrokerLane,
  type NativeMcpLaneOpenResult,
  NativeMcpRecoveringLane,
  type NativeMcpRecoveryTimings,
  type NativeMcpRelayLane,
  type NativeMcpRelayOutcome,
} from "../src/session-host/native-mcp-relay";
import {
  NATIVE_MCP_ERROR,
  type NativeMcpCallToolRequest,
  type NativeMcpCallToolResult,
  type NativeMcpListToolsRequest,
  type NativeMcpStdioSession,
  type NativeMcpToolDescriptor,
  type NativeMcpToolEndpoint,
} from "../src/session-host/native-mcp-stdio";
import { encodeNativeHookFrame } from "../src/session-host/native-hook-protocol";
import { encodeFrame } from "../src/session-host/protocol";
import { withPeerStorageDiagnostic } from "../src/session-host/network/peer-storage-diagnostics";
import * as payloadTransport from "../src/session-host/payload";

type Json = Record<string, any>;

const INSTANCE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INSTANCE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const INSTANCE_PI = "11111111-1111-4111-8111-111111111111";

const WINDOWS_PIPE_ADDRESS = /^\\\\\.\\pipe\\prg-st-[0-9a-f]{32}$/;
/** Cases that need a usable private bootstrap: the reader refuses every Windows bootstrap by design. */
const posixBootstrap = { skip: process.platform === "win32" ? "Private bootstrap requires POSIX ownership checks" : false };
// A marked launch's endpoint is this host's own broker endpoint, so the route
// round trip runs where that endpoint is a Windows named pipe. The closed argv
// rule and both refusal branches are proven portably, without a broker.
const WINDOWS_ONLY = { skip: process.platform === "win32" ? false : "The route's broker endpoint is this host's own, and the marked launch names a Windows pipe" };

// The worker root is longer than a Unix socket address allows. Keep every
// socket inode under the root and express only the bind/connect address
// relatively (the same fixture approach as the native hook lane tests).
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

const originalServerListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]): net.Server {
  args[0] = rootRelativeSocketArgument(args[0]);
  return Reflect.apply(originalServerListen, this, args) as net.Server;
} as typeof net.Server.prototype.listen;

const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
  if (Array.isArray(args[0]) && args[0].length > 0) args[0][0] = rootRelativeSocketArgument(args[0][0]);
  else if (typeof args[0] === "string") args[0] = { path: rootRelativeSocketAddress(args[0]) };
  else args[0] = rootRelativeSocketArgument(args[0]);
  return Reflect.apply(originalSocketConnect, this, args) as net.Socket;
} as typeof net.Socket.prototype.connect;

const brokers = new Set<NativeMcpStatusBroker>();
const scratchDirectories = new Set<string>();
const sockets = new Set<net.Socket>();

function makeScratch(prefix: string, root = process.cwd()): string {
  const directory = fs.mkdtempSync(path.join(root, prefix));
  fs.chmodSync(directory, 0o700);
  scratchDirectories.add(directory);
  return directory;
}

let socketScratchBase: string | undefined;

/**
 * Where positive POSIX socket fixtures may live. The relay (correctly) refuses
 * a socket another local user could replace, so a fixture under the checkout
 * only works when the checkout's ancestry passes that same production walk.
 * Probe it once with a private directory and a stand-in socket leaf: keep the
 * fixtures in the workspace when it qualifies, otherwise use canonical /tmp
 * (deliberately not os.tmpdir(): TMPDIR may point back into the checkout
 * that just failed). Positive bootstrap files use the same root, since the
 * reader applies the same walk.
 */
function socketScratchRoot(): string {
  if (process.platform === "win32") return process.cwd();
  if (socketScratchBase === undefined) {
    const probe = fs.mkdtempSync(path.join(process.cwd(), ".prg-mcp-probe-"));
    try {
      fs.chmodSync(probe, 0o700);
      const leaf = path.join(probe, "s.sock");
      const uid = BigInt(process.getuid!());
      const usable = isProtectedNativeMcpSocketPath(leaf, {
        lstat: (target) => target === leaf
          ? { uid, mode: 0o140700n, isDirectory: () => false, isSocket: () => true }
          : fs.lstatSync(target, { bigint: true }),
      });
      socketScratchBase = usable ? process.cwd() : fs.realpathSync("/tmp");
    } finally {
      fs.rmdirSync(probe);
    }
  }
  return socketScratchBase;
}

function makeProtectedScratch(prefix: string): string {
  return makeScratch(prefix, socketScratchRoot());
}

async function makeBroker(): Promise<NativeMcpStatusBroker> {
  endpointTest.setSocketPathLimitForTests(4096);
  const broker = await createStatusBroker({ socketRoot: makeProtectedScratch(".prg-mcp-") });
  brokers.add(broker);
  return broker;
}

afterEach(async () => {
  brokerTest.setNativeMcpInFlightLimitForTests(undefined);
  endpointTest.setSocketPathLimitForTests(undefined);
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const broker of brokers) {
    try {
      await broker.dispose();
    } catch {
      // Cleanup never masks an assertion; disposal is idempotent.
    }
  }
  brokers.clear();
  for (const directory of scratchDirectories) fs.rmSync(directory, { recursive: true, force: true });
  scratchDirectories.clear();
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const TOOLS: NativeMcpToolDescriptor[] = [
  { name: "SubtasksStart", description: "start", inputSchema: { type: "object" } },
  { name: "SubtasksInspect", description: "inspect", inputSchema: { type: "object" } },
];

/** Recording endpoint: the only thing the lane may reach. */
class RecordingEndpoint implements NativeMcpToolEndpoint {
  readonly listCalls: NativeMcpListToolsRequest[] = [];
  readonly calls: NativeMcpCallToolRequest[] = [];
  readonly held: Array<Deferred<NativeMcpCallToolResult | undefined>> = [];
  hold = false;
  respond: (request: NativeMcpCallToolRequest) => Promise<NativeMcpCallToolResult | undefined> = async (request) => ({
    content: [{ type: "text", text: `ran ${request.name}` }],
    isError: false,
  });

  async listTools(request: NativeMcpListToolsRequest): Promise<readonly NativeMcpToolDescriptor[]> {
    this.listCalls.push(request);
    return TOOLS;
  }

  callTool(request: NativeMcpCallToolRequest): Promise<NativeMcpCallToolResult | undefined> {
    this.calls.push(request);
    if (this.hold) {
      const pending = deferred<NativeMcpCallToolResult | undefined>();
      this.held.push(pending);
      return pending.promise;
    }
    return this.respond(request);
  }
}

/** Raw broker client for exercising the wire family directly. */
class RawClient {
  readonly frames: Json[] = [];
  closed = false;
  private buffer = "";

  constructor(readonly socket: net.Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        this.frames.push(JSON.parse(this.buffer.slice(0, newline)));
        this.buffer = this.buffer.slice(newline + 1);
      }
    });
    socket.on("close", () => { this.closed = true; });
  }

  write(text: string): void {
    this.socket.write(text);
  }

  request(seq: number, op: "list" | "call", name?: string, args: Json = {}): void {
    this.write(op === "list"
      ? encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq, op })
      : encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq, op, name: name!, arguments: args }));
  }

  response(seq: number): Json | undefined {
    return this.frames.find((frame) => frame.type === "native_mcp_response" && frame.seq === seq);
  }
}

async function rawConnect(address: string): Promise<RawClient> {
  const socket = net.connect({ path: address });
  sockets.add(socket);
  socket.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  return new RawClient(socket);
}

function helloLine(bootstrap: NativeMcpBootstrap, overrides: Partial<Record<"instanceId" | "generation" | "backend" | "token", string>> = {}): string {
  return `${JSON.stringify({
    version: 1,
    type: "native_mcp_hello",
    instanceId: overrides.instanceId ?? bootstrap.instanceId,
    generation: overrides.generation ?? bootstrap.generation,
    backend: overrides.backend ?? bootstrap.backend,
    token: overrides.token ?? bootstrap.token,
  })}\n`;
}

async function authenticate(bootstrap: NativeMcpBootstrap): Promise<RawClient> {
  const client = await rawConnect(bootstrap.socketPath);
  client.write(encodeNativeMcpHello(bootstrap));
  await waitFor(() => client.frames.length > 0 || client.closed, "ready or close");
  assert.deepEqual(client.frames[0], { version: 1, type: "native_mcp_ready" }, "the lane authenticates");
  return client;
}

/** Sends one hello and expects a silent close: no ready, no frame, nothing echoed. */
async function expectRefused(address: string, line: string, label: string): Promise<void> {
  const client = await rawConnect(address);
  client.write(line);
  await waitFor(() => client.closed, `${label} closed`);
  assert.deepEqual(client.frames, [], `${label}: closed silently without ready`);
}

function writeBootstrapFile(bootstrap: NativeMcpBootstrap, content?: string): string {
  const directory = makeProtectedScratch(".prg-mcp-bs-");
  const file = path.join(directory, "bootstrap.json");
  fs.writeFileSync(file, content ?? encodeNativeMcpBootstrap(bootstrap), { mode: 0o600, flag: "wx" });
  return file;
}

interface McpLaneCounts {
  inFlight: number;
  activeConnections: number;
  sources: number;
}

/** Focused test-only introspection; it exposes no token, request, or result data. */
function laneCounts(broker: NativeMcpStatusBroker): McpLaneCounts {
  return (broker as unknown as { __nativeMcpLaneCountsForTests(): McpLaneCounts }).__nativeMcpLaneCountsForTests();
}

function piHandlers(): StatusBrokerStatusHandlers {
  return { onStatus: () => undefined, onDisconnect: () => undefined };
}

// ---------------------------------------------------------------------------
// Closed wire family

test("the bootstrap record is canonical and closed, and no hook or Pi record parses as one", () => {
  const bootstrap: NativeMcpBootstrap = {
    version: 1,
    type: "native_mcp_bootstrap",
    socketPath: "/tmp/prg-st-x/s.sock",
    generation: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
    instanceId: INSTANCE_A,
    backend: "claude",
    token: "a".repeat(64),
  };
  const encoded = encodeNativeMcpBootstrap(bootstrap);
  assert.ok(encoded.endsWith("\n"));
  assert.deepEqual(decodeNativeMcpBootstrap(encoded), bootstrap);

  const parsed = JSON.parse(encoded);
  const variants = [
    JSON.stringify(parsed, null, 1) + "\n", // whitespace
    JSON.stringify({ ...parsed }), // no trailing newline
    `${encoded}\n`, // trailing data
    JSON.stringify({ token: parsed.token, ...parsed }) + "\n", // reordered
    encoded.replace(`"version":1,`, `"version":1,"version":1,`), // duplicate key
    JSON.stringify({ ...parsed, extra: true }) + "\n",
    JSON.stringify({ ...parsed, type: "native_hook_bootstrap" }) + "\n",
    JSON.stringify({ ...parsed, backend: "pi" }) + "\n",
    JSON.stringify({ ...parsed, token: "A".repeat(63) }) + "\n",
    JSON.stringify({ ...parsed, socketPath: "relative/s.sock" }) + "\n",
  ];
  for (const variant of variants) assert.equal(decodeNativeMcpBootstrap(variant), undefined, variant);
  // A native hook bootstrap (no `type`) is never a native MCP bootstrap.
  const { type: _type, ...hookShaped } = parsed;
  assert.equal(decodeNativeMcpBootstrap(`${JSON.stringify(hookShaped)}\n`), undefined);
});

test("hello, client, and server frames are strictly typed with closed keys", () => {
  const bootstrap: NativeMcpBootstrap = {
    version: 1, type: "native_mcp_bootstrap", socketPath: "/tmp/s", generation: "abc", instanceId: INSTANCE_A, backend: "codex", token: "b".repeat(64),
  };
  const hello = encodeNativeMcpHello(bootstrap);
  assert.deepEqual(decodeNativeMcpHello(hello), {
    version: 1, type: "native_mcp_hello", instanceId: INSTANCE_A, generation: "abc", backend: "codex", token: "b".repeat(64),
  });
  assert.equal(decodeNativeMcpHello(hello.replace(`"backend":"codex"`, `"backend":"codex","socketPath":"/x"`)), undefined);
  assert.equal(decodeNativeMcpHello(hello.replace("native_mcp_hello", "hello")), undefined);

  assert.deepEqual(decodeNativeMcpClientFrame(`{"version":1,"type":"native_mcp_request","seq":1,"op":"list"}`),
    { version: 1, type: "native_mcp_request", seq: 1, op: "list" });
  assert.deepEqual(decodeNativeMcpClientFrame(`{"version":1,"type":"native_mcp_request","seq":2,"op":"call","name":"X","arguments":{"a":1}}`),
    { version: 1, type: "native_mcp_request", seq: 2, op: "call", name: "X", arguments: { a: 1 } });
  // #682: one optional bounded tool-use matching key may ride a call.
  assert.deepEqual(decodeNativeMcpClientFrame(`{"version":1,"type":"native_mcp_request","seq":3,"op":"call","name":"X","arguments":{},"toolUseId":"toolu_01AB-c_9"}`),
    { version: 1, type: "native_mcp_request", seq: 3, op: "call", name: "X", arguments: {}, toolUseId: "toolu_01AB-c_9" });
  for (const bad of [
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"toolUseId":""}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"toolUseId":"a b"}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"toolUseId":7}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"toolUseId":"${"t".repeat(129)}"}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"list","toolUseId":"toolu_1"}`,
  ]) assert.equal(decodeNativeMcpClientFrame(bad), undefined, bad);
  for (const bad of [
    `{"version":1,"type":"native_mcp_request","seq":0,"op":"list"}`,
    `{"version":1,"type":"native_mcp_request","seq":1.5,"op":"list"}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"list","name":"X"}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":[]}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"","arguments":{}}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"${"n".repeat(129)}","arguments":{}}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"_meta":{}}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"clientInfo":{}}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"exec"}`,
    `{"version":1,"type":"native_mcp_cancel","seq":1,"reason":"x"}`,
    `{"version":2,"type":"native_mcp_cancel","seq":1}`,
  ]) assert.equal(decodeNativeMcpClientFrame(bad), undefined, bad);

  assert.deepEqual(decodeNativeMcpServerFrame(`{"version":1,"type":"native_mcp_ready"}`), { version: 1, type: "native_mcp_ready" });
  assert.equal(decodeNativeMcpServerFrame(`{"version":1,"type":"native_mcp_response","seq":1,"outcome":"error","code":"retry"}`), undefined);
  assert.equal(decodeNativeMcpServerFrame(`{"version":1,"type":"native_mcp_response","seq":1,"outcome":"result","result":[]}`), undefined);
  assert.equal(decodeNativeMcpServerFrame(`{"version":1,"type":"native_mcp_ready","token":"x"}`), undefined);

  // A non-finite number would silently become null on the wire: refused instead.
  assert.throws(() => encodeNativeMcpClientFrame({
    version: 1, type: "native_mcp_request", seq: 1, op: "call", name: "X", arguments: { n: JSON.parse("1e400") },
  }), TypeError);
  assert.throws(() => encodeNativeMcpClientFrame({
    version: 1, type: "native_mcp_request", seq: 1, op: "call", name: "X", arguments: { big: "x".repeat(MAX_NATIVE_MCP_REQUEST_FRAME_BYTES) },
  }), RangeError);
});

test("the frame reader bounds partial frames before decoding and rejects invalid UTF-8", () => {
  const lines: string[] = [];
  const reader = new NativeMcpFrameReader(16);
  assert.equal(reader.push(Buffer.from("abc"), (line) => { lines.push(line); return true; }), "ok");
  assert.equal(reader.push(Buffer.from("de\nfg\n"), (line) => { lines.push(line); return true; }), "ok");
  assert.deepEqual(lines, ["abcde", "fg"]);
  const exact = new NativeMcpFrameReader(16);
  const exactLines: string[] = [];
  assert.equal(exact.push(Buffer.from(`${"y".repeat(15)}\n`), (line) => { exactLines.push(line); return true; }), "ok", "15 bytes plus the newline fit 16");
  assert.deepEqual(exactLines, ["y".repeat(15)]);
  // A byte-at-a-time sender at the exact bound is framed through one growing
  // buffer; one more byte overflows.
  const fragmented = new NativeMcpFrameReader(2049);
  const fragments: string[] = [];
  const collect = (line: string): boolean => { fragments.push(line); return true; };
  const byte = Buffer.from("a");
  for (let i = 0; i < 2048; i += 1) assert.equal(fragmented.push(byte, collect), "ok");
  assert.deepEqual(fragments, []);
  assert.equal(fragmented.push(Buffer.from("\nz\n"), collect), "ok");
  assert.deepEqual(fragments, ["a".repeat(2048), "z"]);
  const overByOne = new NativeMcpFrameReader(2049);
  for (let i = 0; i < 2048; i += 1) assert.equal(overByOne.push(byte, () => true), "ok");
  assert.equal(overByOne.push(byte, () => true), "overflow");
  assert.equal(reader.push(Buffer.from("x".repeat(16)), () => true), "overflow", "16 bytes plus the newline exceed 16");
  assert.equal(reader.push(Buffer.from("\n"), () => true), "overflow", "overflow is terminal");
  const utf8 = new NativeMcpFrameReader(16);
  assert.equal(utf8.push(Buffer.from([0xff, 0x0a]), () => true), "invalid_utf8");
  const stop = new NativeMcpFrameReader(16);
  const seen: string[] = [];
  assert.equal(stop.push(Buffer.from("a\nb\n"), (line) => { seen.push(line); return false; }), "stopped");
  assert.deepEqual(seen, ["a"], "bytes after a stop are never decoded");
  const bomReader = new NativeMcpFrameReader(64);
  const bomLines: string[] = [];
  bomReader.push(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`{"version":1,"type":"native_mcp_ready"}\n`)]), (line) => { bomLines.push(line); return true; });
  assert.equal(bomLines[0]!.charCodeAt(0), 0xfeff, "a leading BOM is preserved, never stripped");
  assert.equal(decodeNativeMcpServerFrame(bomLines[0]!), undefined, "and the strict parse refuses it");
});

// ---------------------------------------------------------------------------
// Broker lane

test("an authenticated lane delivers only the operation, name, arguments, and signal", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  assert.equal(registration.bootstrap.socketPath, broker.socketPath, "the existing listener, no new address");
  assert.equal(registration.bootstrap.generation, broker.generation);
  const client = await authenticate(registration.bootstrap);

  client.request(1, "list");
  client.request(2, "call", "SubtasksStart", { kind: "execute", nested: { a: [1, 2] } });
  await waitFor(() => client.response(1) !== undefined && client.response(2) !== undefined, "responses");
  assert.deepEqual(client.response(1), { version: 1, type: "native_mcp_response", seq: 1, outcome: "result", result: { tools: TOOLS } });
  assert.deepEqual(client.response(2), {
    version: 1, type: "native_mcp_response", seq: 2, outcome: "result",
    result: { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false },
  });
  assert.equal(endpoint.listCalls.length, 1);
  assert.deepEqual(Object.keys(endpoint.listCalls[0]!), ["signal"]);
  assert.equal(endpoint.calls.length, 1);
  assert.deepEqual(Object.keys(endpoint.calls[0]!).sort(), ["arguments", "name", "signal"]);
  assert.equal(endpoint.calls[0]!.name, "SubtasksStart");
  assert.deepEqual(endpoint.calls[0]!.arguments, { kind: "execute", nested: { a: [1, 2] } });

  endpoint.respond = async () => undefined;
  client.request(3, "call", "Nope");
  await waitFor(() => client.response(3) !== undefined, "unknown tool");
  endpoint.respond = async () => { throw new Error("SECRET owner failure"); };
  client.request(4, "call", "SubtasksStart");
  await waitFor(() => client.response(4) !== undefined, "failure");
  assert.equal(client.response(3)!.code, "unknown_tool");
  assert.deepEqual(client.response(4), { version: 1, type: "native_mcp_response", seq: 4, outcome: "error", code: "failed" });
  assert.equal(JSON.stringify(client.frames).includes("SECRET"), false, "owner failure text never crosses");
  assert.deepEqual(laneCounts(broker), { inFlight: 0, activeConnections: 1, sources: 1 });
});

test("wrong, stale, released, cross-family, and mismatched proofs never reach the endpoint", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const hook = broker.registerNativeHookSource(INSTANCE_A, "claude", { onEvent: () => undefined, onFailure: () => undefined });
  const otherEndpoint = new RecordingEndpoint();
  const other = broker.registerNativeMcpSource(INSTANCE_B, "claude", otherEndpoint);
  const pi = broker.register(INSTANCE_PI, piHandlers());
  const otherBroker = await makeBroker();
  const foreign = otherBroker.registerNativeMcpSource(INSTANCE_A, "claude", new RecordingEndpoint());
  const address = broker.socketPath;
  const bootstrap = registration.bootstrap;

  await expectRefused(address, helloLine(bootstrap, { token: "0".repeat(64) }), "wrong token");
  await expectRefused(address, helloLine(bootstrap, { token: hook.bootstrap.token }), "hook token");
  await expectRefused(address, helloLine(bootstrap, { token: pi.bootstrap.token }), "Pi token");
  await expectRefused(address, helloLine(bootstrap, { token: other.bootstrap.token }), "another row's token");
  await expectRefused(address, helloLine(bootstrap, { backend: "codex" }), "backend mismatch");
  await expectRefused(address, helloLine(bootstrap, { generation: otherBroker.generation }), "stale generation");
  await expectRefused(address, encodeNativeMcpHello(foreign.bootstrap), "another host generation's bootstrap");
  await expectRefused(address, helloLine(bootstrap, { instanceId: INSTANCE_PI, token: pi.bootstrap.token }), "Pi registration id");
  await expectRefused(address, helloLine(bootstrap, { instanceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }), "unknown id");

  // The MCP token authenticates nothing in the other two families.
  await expectRefused(address, encodeFrame({
    version: 1, type: "hello", instanceId: INSTANCE_PI, generation: broker.generation, token: bootstrap.token,
  } as never), "MCP token as a Pi hello");
  await expectRefused(address, encodeNativeHookFrame({
    version: 1, type: "native_hook_event", instanceId: INSTANCE_A, generation: broker.generation, backend: "claude",
    token: bootstrap.token, hook_event_name: "SessionStart",
  }), "MCP token as a hook event");

  registration.release();
  await expectRefused(address, encodeNativeMcpHello(bootstrap), "released registration");

  assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0);
  assert.equal(otherEndpoint.calls.length + otherEndpoint.listCalls.length, 0);
  // The still-valid neighbour lane is untouched by every refusal.
  const neighbour = await authenticate(other.bootstrap);
  neighbour.request(1, "list");
  await waitFor(() => neighbour.response(1) !== undefined, "neighbour list");
  assert.equal(otherEndpoint.listCalls.length, 1);
});

test("a non-Codex lane: the first authenticated connection wins, with no takeover and no re-admission after close", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const first = await authenticate(registration.bootstrap);
  endpoint.hold = true;
  first.request(1, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === 1, "first call delivered");

  await expectRefused(broker.socketPath, encodeNativeMcpHello(registration.bootstrap), "takeover attempt");
  assert.equal(first.closed, false);
  assert.equal(endpoint.calls[0]!.signal.aborted, false, "a refused takeover does not disturb in-flight work");
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "done" }] });
  await waitFor(() => first.response(1) !== undefined, "first response");

  first.socket.destroy();
  await waitFor(() => laneCounts(broker).activeConnections === 0, "lane closed");
  await expectRefused(broker.socketPath, encodeNativeMcpHello(registration.bootstrap), "re-hello after close");
  assert.equal(endpoint.calls.length, 1);
});

test("#839: a Codex lane admits one connection per provider thread within its bounds; none takes over another", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint);
  const first = await authenticate(registration.bootstrap);
  endpoint.hold = true;
  first.request(1, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === 1, "first call delivered");

  // The native Codex CLI starts one stdio server per loaded thread: a further
  // authenticated hello is admitted beside the first, which is untouched.
  const second = await authenticate(registration.bootstrap);
  assert.equal(first.closed, false);
  assert.equal(endpoint.calls[0]!.signal.aborted, false, "a further connection does not disturb in-flight work");
  second.write(encodeNativeMcpClientFrame({
    version: 1, type: "native_mcp_request", seq: 1, op: "call", name: "SubtasksInspect", arguments: {}, threadId: "thread-b",
  }));
  await waitFor(() => endpoint.calls.length === 2, "second connection's call delivered");
  assert.deepEqual(Object.keys(endpoint.calls[1]!).sort(), ["arguments", "name", "signal", "threadId"]);
  assert.equal(endpoint.calls[1]!.threadId, "thread-b");
  assert.equal("threadId" in endpoint.calls[0]!, false, "a call without the key carries none");
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "done" }] });
  endpoint.held[1]!.resolve({ content: [{ type: "text", text: "done" }] });
  await waitFor(() => first.response(1) !== undefined && second.response(1) !== undefined, "both responses");

  // At most 16 open at once; closing one makes room for another.
  const more: RawClient[] = [];
  for (let index = 2; index < 16; index += 1) more.push(await authenticate(registration.bootstrap));
  assert.equal(laneCounts(broker).activeConnections, 16);
  await expectRefused(broker.socketPath, encodeNativeMcpHello(registration.bootstrap), "a seventeenth connection");
  assert.equal(first.closed, false);
  second.socket.destroy();
  await waitFor(() => laneCounts(broker).activeConnections === 15, "one connection closed");
  more.push(await authenticate(registration.bootstrap));

  // Release closes every connection of the registration and admits none after.
  registration.release();
  await waitFor(() => first.closed && more.every((client) => client.closed), "every connection closed");
  await expectRefused(broker.socketPath, encodeNativeMcpHello(registration.bootstrap), "a hello after release");
});

test("#839: the Codex thread key is Codex-only at the broker, and its shape is closed", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const raw = await authenticate(registration.bootstrap);
  raw.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq: 1, op: "call", name: "SubtasksStart", arguments: {}, threadId: "thread-a" }));
  await waitFor(() => raw.closed, "a non-Codex lane closes on the extra field");
  assert.equal(endpoint.calls.length, 0, "the endpoint is never reached");

  assert.deepEqual(decodeNativeMcpClientFrame(`{"version":1,"type":"native_mcp_request","seq":3,"op":"call","name":"X","arguments":{},"threadId":"019a0000-0000-7000-8000-00000000000b"}`),
    { version: 1, type: "native_mcp_request", seq: 3, op: "call", name: "X", arguments: {}, threadId: "019a0000-0000-7000-8000-00000000000b" });
  for (const line of [
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"threadId":""}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"threadId":"a b"}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"threadId":7}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"call","name":"X","arguments":{},"threadId":"${"t".repeat(129)}"}`,
    `{"version":1,"type":"native_mcp_request","seq":1,"op":"list","threadId":"thread-a"}`,
  ]) {
    assert.equal(decodeNativeMcpClientFrame(line), undefined, line);
  }
});

test("registration is separate, revocable, and refused beside a Pi row or a duplicate lane", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_A, "pi" as never, endpoint), /backend/);
  assert.throws(() => broker.registerNativeMcpSource("not an id", "claude", endpoint), /malformed/);
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_A, "claude", {} as never), /endpoint/);

  broker.register(INSTANCE_PI, piHandlers());
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_PI, "claude", endpoint), /separate family/);

  const first = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint), /already exists/);
  assert.throws(() => broker.register(INSTANCE_A, piHandlers()), /native MCP source/);
  // The same launch's hook observer coexists with its tool lane.
  broker.registerNativeHookSource(INSTANCE_A, "claude", { onEvent: () => undefined, onFailure: () => undefined });

  first.release();
  first.release();
  const second = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  assert.notEqual(second.bootstrap.token, first.bootstrap.token, "a re-registration gets a fresh token");
  await expectRefused(broker.socketPath, encodeNativeMcpHello(first.bootstrap), "the previous token");
  await authenticate(second.bootstrap);

  await broker.dispose();
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_B, "claude", endpoint), /disposed/);
});

test("in-flight bounds answer busy before delivery, per connection and broker-wide", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(registration.bootstrap);
  for (let seq = 1; seq <= MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION + 1; seq += 1) client.request(seq, "call", "SubtasksStart");
  const busySeq = MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION + 1;
  await waitFor(() => client.response(busySeq) !== undefined, "busy");
  assert.equal(client.response(busySeq)!.code, "busy");
  assert.equal(endpoint.calls.length, MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION, "the refused request never reached the endpoint");
  for (const held of endpoint.held) held.resolve({ content: [] });
  await waitFor(() => laneCounts(broker).inFlight === 0, "slots released");

  brokerTest.setNativeMcpInFlightLimitForTests(1);
  const otherEndpoint = new RecordingEndpoint();
  const other = broker.registerNativeMcpSource(INSTANCE_B, "claude", otherEndpoint);
  const otherClient = await authenticate(other.bootstrap);
  client.request(20, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION + 1, "global slot taken");
  otherClient.request(1, "list");
  await waitFor(() => otherClient.response(1) !== undefined, "global busy");
  assert.equal(otherClient.response(1)!.code, "busy");
  assert.equal(otherEndpoint.listCalls.length, 0);
});

test("cancel aborts the endpoint signal and the one response still settles the seq", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(registration.bootstrap);
  client.request(5, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === 1, "delivered");
  client.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_cancel", seq: 5 }));
  await waitFor(() => endpoint.calls[0]!.signal.aborted, "aborted");
  client.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_cancel", seq: 5 }));
  client.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_cancel", seq: 2 }));
  await settle();
  assert.equal(client.closed, false, "a repeated or crossing cancel changes nothing");
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "late" }] });
  await waitFor(() => client.response(5) !== undefined, "response");
  assert.equal(client.frames.filter((frame) => frame.seq === 5).length, 1);
  assert.equal(endpoint.calls.length, 1);
});

test("protocol violations and oversized frames close the lane and abort in-flight work", async () => {
  const cases: Array<[string, (client: RawClient) => void]> = [
    ["seq reuse", (client) => client.request(1, "list")],
    ["seq regression", (client) => { client.request(5, "list"); client.request(4, "list"); }],
    ["cancel of an unsent seq", (client) => client.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_cancel", seq: 99 }))],
    ["unknown frame", (client) => client.write(`{"version":1,"type":"native_mcp_request","seq":7,"op":"exec"}\n`)],
    ["a Pi frame after auth", (client) => client.write(`{"version":1,"type":"hello"}\n`)],
    ["invalid UTF-8", (client) => client.socket.write(Buffer.from([0xff, 0x0a]))],
    ["oversized frame", (client) => client.write("x".repeat(MAX_NATIVE_MCP_REQUEST_FRAME_BYTES))],
    ["BOM-prefixed frame", (client) => client.write(`\uFEFF${encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq: 9, op: "list" })}`)],
  ];
  for (const [label, violate] of cases) {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    endpoint.hold = true;
    const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
    const client = await authenticate(registration.bootstrap);
    client.request(1, "call", "SubtasksStart");
    await waitFor(() => endpoint.calls.length === 1, `${label}: delivered`);
    violate(client);
    await waitFor(() => client.closed, `${label}: closed`);
    assert.equal(endpoint.calls[0]!.signal.aborted, true, `${label}: in-flight signal aborted`);
    endpoint.held[0]!.resolve({ content: [] });
    await settle(10);
    assert.equal(client.response(1), undefined, `${label}: a late result is dropped`);
    assert.equal(endpoint.calls.length, 1, `${label}: nothing replayed`);
    assert.deepEqual(laneCounts(broker), { inFlight: 0, activeConnections: 0, sources: 1 });
  }
});

test("release and dispose abort in-flight endpoint signals and drop late results", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(registration.bootstrap);
  client.request(1, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === 1, "delivered");
  registration.release();
  await waitFor(() => client.closed, "release closes the lane");
  assert.equal(endpoint.calls[0]!.signal.aborted, true);
  endpoint.held[0]!.resolve({ content: [] });
  await settle(10);
  assert.deepEqual(client.frames, [{ version: 1, type: "native_mcp_ready" }]);
  assert.deepEqual(laneCounts(broker), { inFlight: 0, activeConnections: 0, sources: 0 });

  const disposeBroker = await makeBroker();
  const disposeEndpoint = new RecordingEndpoint();
  disposeEndpoint.hold = true;
  const disposeRegistration = disposeBroker.registerNativeMcpSource(INSTANCE_B, "codex", disposeEndpoint);
  const disposeClient = await authenticate(disposeRegistration.bootstrap);
  disposeClient.request(1, "list");
  disposeClient.request(2, "call", "SubtasksInspect");
  await waitFor(() => disposeEndpoint.calls.length === 1, "delivered before dispose");
  await disposeBroker.dispose();
  await waitFor(() => disposeClient.closed, "dispose closes the lane");
  assert.equal(disposeEndpoint.calls[0]!.signal.aborted, true);
});

test("disposal aborts MCP work before waiting for Pi payload cleanup", async (t) => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const { bootstrap } = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(bootstrap);
  client.request(1, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === 1, "MCP call delivered");

  // Hold one unrelated Pi payload cleanup open for the whole disposal.
  const cleanup = deferred<void>();
  const discard = t.mock.method(payloadTransport, "discardSessionHostPayload", () => cleanup.promise);
  const { instanceId, generation, token } = broker.register(INSTANCE_PI, piHandlers()).bootstrap;
  const pi = await rawConnect(broker.socketPath);
  pi.write(encodeFrame({ version: 1, type: "hello", instanceId, generation, token }) + encodeFrame({
    version: 1, type: "spawn_request", instanceId, generation, token,
    requestId: INSTANCE_B, workspace: process.cwd(), title: "Refused fixture",
    payload: { name: `p-${"a".repeat(32)}.json`, size: 1, sha256: "b".repeat(64) },
  } as never));
  await waitFor(() => discard.mock.callCount() === 1, "Pi cleanup held open");

  const { signal } = endpoint.calls[0]!;
  let revokedWhenAborted: boolean | undefined;
  let reentered: Promise<void> | undefined;
  signal.addEventListener("abort", () => {
    revokedWhenAborted = laneCounts(broker).sources === 0;
    reentered = broker.dispose();
  }, { once: true });
  const disposal = broker.dispose();
  try {
    assert.equal(signal.aborted, true, "abort does not wait for Pi cleanup");
    assert.equal(revokedWhenAborted, true, "every MCP registration was revoked before any abort");
    assert.equal(reentered, disposal, "reentrant disposal joins the same teardown");
    assert.equal(laneCounts(broker).inFlight, 1, "the owner has not settled yet, so its slot stays held");
    await waitFor(() => client.closed, "lane closed while cleanup is pending");
  } finally {
    endpoint.held[0]!.resolve({ content: [] });
    cleanup.resolve(undefined);
    await disposal;
  }
  assert.equal(client.response(1), undefined, "the late result was dropped");
  assert.equal(laneCounts(broker).inFlight, 0, "the slot returned once the owner settled");
});

test("peer EOF aborts native MCP work even while a reply is backpressured", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const { bootstrap } = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(bootstrap);
  // Stop reading so the first reply backs up inside the broker.
  client.socket.pause();
  client.request(1, "call", "SubtasksStart");
  client.request(2, "call", "SubtasksInspect");
  await waitFor(() => endpoint.calls.length === 2, "both calls delivered");
  try {
    endpoint.held[0]!.resolve({ content: [{ type: "text", text: "r".repeat(8 * 1024 * 1024) }] });
    await waitFor(() => laneCounts(broker).inFlight === 1, "large reply queued");
    assert.equal(endpoint.calls[1]!.signal.aborted, false);
    client.socket.end();
    await waitFor(() => endpoint.calls[1]!.signal.aborted, "peer EOF aborts the held call without draining the reply");
    assert.equal(laneCounts(broker).inFlight, 1, "the aborted call still holds its slot");
    assert.equal(laneCounts(broker).activeConnections, 0, "the lane is closed");
  } finally {
    endpoint.held[1]!.resolve({ content: [] });
  }
  await waitFor(() => laneCounts(broker).inFlight === 0, "slot returned once the endpoint settles");
  assert.equal(endpoint.calls.length, 2, "nothing replayed");
});

test("the broker caps queued replies in UTF-8 bytes", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const { bootstrap } = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(bootstrap);
  client.socket.pause();
  for (let seq = 1; seq <= 3; seq += 1) client.request(seq, "call", "SubtasksInspect");
  await waitFor(() => endpoint.calls.length === 3, "three calls delivered");
  // U+0800 is 3 UTF-8 bytes but 1 UTF-16 unit. Each reply (~15 MiB) fits the
  // 16 MiB frame bound alone; three queued replies exceed the 32 MiB cap in
  // bytes, though only ~15 Mi units counted as strings.
  const text = "\u0800".repeat(5 * 1024 * 1024);
  for (const held of endpoint.held) held.resolve({ content: [{ type: "text", text }] });
  await waitFor(() => laneCounts(broker).activeConnections === 0, "queued UTF-8 bytes close the lane", 10_000);
  assert.equal(client.response(1), undefined, "the paused reader never resumed");
});

test("a closed lane keeps its broker-wide slots until the endpoint actually settles", async () => {
  brokerTest.setNativeMcpInFlightLimitForTests(1);
  const broker = await makeBroker();
  const slow = new RecordingEndpoint();
  slow.hold = true;
  const first = broker.registerNativeMcpSource(INSTANCE_A, "claude", slow);
  const firstClient = await authenticate(first.bootstrap);
  firstClient.request(1, "call", "SubtasksStart");
  await waitFor(() => slow.calls.length === 1, "slow call delivered");

  first.release();
  await waitFor(() => firstClient.closed, "released lane closed");
  assert.equal(slow.calls[0]!.signal.aborted, true, "the owner was told to stop");
  assert.deepEqual(laneCounts(broker), { inFlight: 1, activeConnections: 0, sources: 0 }, "but its slot stays counted");

  const nextEndpoint = new RecordingEndpoint();
  const next = broker.registerNativeMcpSource(INSTANCE_B, "claude", nextEndpoint);
  const nextClient = await authenticate(next.bootstrap);
  nextClient.request(1, "list");
  nextClient.request(2, "call", "SubtasksStart");
  await waitFor(() => nextClient.response(2) !== undefined, "busy while old work runs");
  assert.equal(nextClient.response(1)!.code, "busy");
  assert.equal(nextClient.response(2)!.code, "busy");
  assert.equal(nextEndpoint.listCalls.length + nextEndpoint.calls.length, 0, "no dispatch past the global bound");

  slow.held[0]!.resolve({ content: [{ type: "text", text: "finished after abort" }] });
  await waitFor(() => laneCounts(broker).inFlight === 0, "slot returned on settlement");
  assert.equal(firstClient.response(1), undefined, "the late result is still dropped");
  nextClient.request(3, "call", "SubtasksStart");
  await waitFor(() => nextClient.response(3) !== undefined, "admission resumes");
  assert.equal(nextClient.response(3)!.outcome, "result");
  assert.equal(nextEndpoint.calls.length, 1);
});

test("a BOM-prefixed hello is not a native MCP hello", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  await expectRefused(broker.socketPath, `\uFEFF${encodeNativeMcpHello(registration.bootstrap)}`, "BOM-prefixed hello");
  await authenticate(registration.bootstrap);
});

test("an oversized completed call is reported as result_too_large, never as not run", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.respond = async () => ({ content: [{ type: "text", text: "x".repeat(17 * 1024 * 1024) }] });
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = await authenticate(registration.bootstrap);
  client.request(1, "call", "SubtasksStart");
  await waitFor(() => client.response(1) !== undefined, "withheld response", 10_000);
  assert.deepEqual(client.response(1), { version: 1, type: "native_mcp_response", seq: 1, outcome: "error", code: "result_too_large" });
});

// ---------------------------------------------------------------------------
// Bootstrap file reader

test("the bootstrap file is read once only when private, owned, regular, single-link, bounded, and canonical", posixBootstrap, async () => {
  const broker = await makeBroker();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", new RecordingEndpoint());
  const bootstrap = registration.bootstrap;

  const valid = writeBootstrapFile(bootstrap);
  assert.deepEqual(readNativeMcpBootstrapFile(valid), { ok: true, bootstrap });
  assert.equal(fs.existsSync(valid), false, "a valid bootstrap is consumed");
  assert.deepEqual(readNativeMcpBootstrapFile(valid), { ok: false, reason: "file_invalid" }, "and cannot be read twice");

  assert.deepEqual(readNativeMcpBootstrapFile("relative/bootstrap.json"), { ok: false, reason: "path_invalid" });

  const groupReadable = writeBootstrapFile(bootstrap);
  fs.chmodSync(groupReadable, 0o640);
  assert.deepEqual(readNativeMcpBootstrapFile(groupReadable), { ok: false, reason: "file_invalid" });
  assert.equal(fs.existsSync(groupReadable), true, "a refused file is left for its owner");

  const openParent = writeBootstrapFile(bootstrap);
  fs.chmodSync(path.dirname(openParent), 0o755);
  assert.deepEqual(readNativeMcpBootstrapFile(openParent), { ok: false, reason: "parent_invalid" });

  const target = writeBootstrapFile(bootstrap);
  const symlink = path.join(path.dirname(target), "link.json");
  fs.symlinkSync(target, symlink);
  assert.deepEqual(readNativeMcpBootstrapFile(symlink), { ok: false, reason: "file_invalid" });

  const linked = writeBootstrapFile(bootstrap);
  fs.linkSync(linked, path.join(path.dirname(linked), "alias.json"));
  assert.deepEqual(readNativeMcpBootstrapFile(linked), { ok: false, reason: "file_invalid" });

  const fifoDirectory = makeProtectedScratch(".prg-mcp-bs-");
  const fifo = path.join(fifoDirectory, "bootstrap.json");
  const made = spawn("mkfifo", ["-m", "600", fifo], { stdio: "ignore" });
  const fifoCode = await new Promise<number | null>((resolve) => { made.on("close", resolve); made.on("error", () => resolve(null)); });
  if (fifoCode === 0) assert.deepEqual(readNativeMcpBootstrapFile(fifo), { ok: false, reason: "file_invalid" });

  const oversized = writeBootstrapFile(bootstrap, "x".repeat(4097));
  assert.deepEqual(readNativeMcpBootstrapFile(oversized), { ok: false, reason: "file_invalid" });

  const pretty = writeBootstrapFile(bootstrap, `${JSON.stringify(bootstrap, null, 2)}\n`);
  assert.deepEqual(readNativeMcpBootstrapFile(pretty), { ok: false, reason: "record_invalid" });
  assert.equal(fs.existsSync(pretty), true);

  const { type: _type, ...hookShaped } = bootstrap;
  const hookRecord = writeBootstrapFile(bootstrap, `${JSON.stringify(hookShaped)}\n`);
  assert.deepEqual(readNativeMcpBootstrapFile(hookRecord), { ok: false, reason: "record_invalid" });

  const notUtf8 = writeBootstrapFile(bootstrap, "");
  fs.writeFileSync(notUtf8, Buffer.from([0xff, 0xfe, 0x0a]));
  assert.deepEqual(readNativeMcpBootstrapFile(notUtf8), { ok: false, reason: "record_invalid" });

  // A BOM is never part of the canonical encoding, so it is refused, not stripped.
  const bom = writeBootstrapFile(bootstrap, `\uFEFF${encodeNativeMcpBootstrap(bootstrap)}`);
  assert.equal(fs.readFileSync(bom)[0], 0xef, "the fixture really starts with a UTF-8 BOM");
  assert.deepEqual(readNativeMcpBootstrapFile(bom), { ok: false, reason: "record_invalid" });
  assert.equal(fs.existsSync(bom), true);
});

test("a bootstrap beneath a replaceable ancestor is refused before any file lookup and left untouched", posixBootstrap, async () => {
  const broker = await makeBroker();
  const { bootstrap } = broker.registerNativeMcpSource(INSTANCE_A, "claude", new RecordingEndpoint());
  const file = writeBootstrapFile(bootstrap);
  const parent = path.dirname(file);
  const grandparent = path.dirname(parent);
  const lookups: string[] = [];
  // The real tree, except one ancestor reported world-writable and non-sticky,
  // with no private directory above it (a tree the worker root cannot hold).
  const replaceable = (target: string): NativeMcpPathStats => {
    lookups.push(target);
    const real = fs.lstatSync(target, { bigint: true });
    if (target === grandparent) return { uid: real.uid, mode: 0o40777n, isDirectory: () => true, isSocket: () => false };
    const shieldStripped = target !== parent && (real.mode & 0o077n) === 0n ? real.mode | 0o055n : real.mode;
    return { uid: real.uid, mode: shieldStripped, isDirectory: () => real.isDirectory(), isSocket: () => real.isSocket() };
  };
  assert.deepEqual(readNativeMcpBootstrapFile(file, { ancestryLstat: replaceable }), { ok: false, reason: "parent_invalid" });
  assert.equal(lookups.includes(file), false, "the file itself was never looked up");
  assert.equal(fs.existsSync(file), true, "a refused bootstrap is never consumed");

  // A symlinked ancestor on the real filesystem is refused the same way.
  const viaLink = path.join(makeProtectedScratch(".prg-mcp-ln-"), "via");
  fs.symlinkSync(parent, viaLink);
  assert.deepEqual(readNativeMcpBootstrapFile(path.join(viaLink, path.basename(file))), { ok: false, reason: "parent_invalid" });
  assert.equal(fs.existsSync(file), true);

  // The same file through its protected real path is valid (and consumed).
  assert.deepEqual(readNativeMcpBootstrapFile(file), { ok: true, bootstrap });
  assert.equal(fs.existsSync(file), false);
});

test("an unverifiable Windows bootstrap is refused without consumption", async () => {
  const broker = await makeBroker();
  const { bootstrap } = broker.registerNativeMcpSource(INSTANCE_A, "claude", new RecordingEndpoint());
  const file = writeBootstrapFile(bootstrap);
  // Deterministic on every host: a Windows policy that can prove nothing
  // (the trusted helper's own `protection-unsupported` diagnostic).
  const unsupported = (): never => { throw withPeerStorageDiagnostic(new Error("unsupported"), "protection-unsupported"); };
  const permissions = {
    assertOwnerControlledDirectory: unsupported,
    assertPrivateDirectory: unsupported,
    assertPrivateFile: unsupported,
    protectCreatedDirectory: unsupported,
    protectCreatedFile: unsupported,
  };
  assert.deepEqual(readNativeMcpBootstrapFile(file, { platform: "win32", permissions }), { ok: false, reason: "platform_unverifiable" });
  assert.equal(fs.existsSync(file), true, "an unverifiable Windows bootstrap is never read or consumed");
  // The default policy is the real trusted helper. Only where it cannot run
  // at all is its outcome fixed; on real Windows it depends on the fixture's DACL.
  if (process.platform !== "win32") {
    assert.deepEqual(readNativeMcpBootstrapFile(file, { platform: "win32" }), { ok: false, reason: "platform_unverifiable" });
    assert.equal(fs.existsSync(file), true);
  }
});

// ---------------------------------------------------------------------------
// stdio -> relay -> real broker -> injected endpoint

class StdioClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Json[] = [];
  private buffer = "";

  constructor() {
    this.output.setEncoding("utf8");
    this.output.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        this.frames.push(JSON.parse(this.buffer.slice(0, newline)));
        this.buffer = this.buffer.slice(newline + 1);
      }
    });
  }

  send(message: Json): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  async response(id: number | string, label = `response ${id}`): Promise<Json> {
    await waitFor(() => this.frames.some((frame) => frame.id === id), label);
    return this.frames.find((frame) => frame.id === id)!;
  }

  async initialize(): Promise<Json> {
    this.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claimed-owner", version: "9" } } });
    const result = await this.response(0);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return result;
  }
}

interface StartedRelay {
  outcome: Promise<NativeMcpRelayOutcome>;
  started: Promise<{ session: NativeMcpStdioSession; lane: NativeMcpRelayLane }>;
}

interface RelaySeams {
  readonly connect?: (socketPath: string) => net.Socket;
  readonly recovery?: NativeMcpRecoveryTimings;
}

function startRelay(file: string, client: StdioClient, env: NodeJS.ProcessEnv = {}, seams: RelaySeams = {}): StartedRelay {
  const started = deferred<{ session: NativeMcpStdioSession; lane: NativeMcpRelayLane }>();
  const outcome = runNativeMcpRelay({
    argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, file],
    env,
    input: client.input,
    output: client.output,
    connect: seams.connect,
    recovery: seams.recovery,
    onStarted: (session, lane) => started.resolve({ session, lane }),
  });
  void outcome.then((value) => { if (value.status !== "ended") started.reject(new Error(value.status)); });
  return { outcome, started: started.promise };
}

test("stdio -> relay -> real broker -> endpoint forwards only validated operations", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const file = writeBootstrapFile(registration.bootstrap);
  const client = new StdioClient();
  const relay = startRelay(file, client);
  await relay.started;
  assert.equal(fs.existsSync(file), false, "the relay consumed its bootstrap");

  const init = await client.initialize();
  assert.equal(init.result.serverInfo.name, "pi-review-gate");
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { progressToken: "p" } } });
  assert.deepEqual((await client.response(1)).result, { tools: TOOLS });
  client.send({
    jsonrpc: "2.0", id: "call-1", method: "tools/call",
    params: { name: "SubtasksStart", arguments: { kind: "execute", prompt: "do it" }, _meta: { progressToken: 7, owner: "claimed" } },
  });
  assert.deepEqual((await client.response("call-1")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });

  assert.equal(endpoint.calls.length, 1);
  assert.deepEqual(Object.keys(endpoint.calls[0]!).sort(), ["arguments", "name", "signal"], "no id, _meta, or clientInfo crosses");
  assert.deepEqual(endpoint.calls[0]!.arguments, { kind: "execute", prompt: "do it" });
  assert.equal(JSON.stringify(endpoint.calls[0]!.arguments).includes("claimed"), false);

  // #682: Claude's `_meta["claudecode/toolUseId"]` crosses relay and broker as the one
  // bounded matching key, and nothing else from `_meta` does.
  client.send({
    jsonrpc: "2.0", id: "call-2", method: "tools/call",
    params: { name: "SubtasksStart", arguments: {}, _meta: { "claudecode/toolUseId": "toolu_01XYZ", owner: "claimed" } },
  });
  assert.deepEqual((await client.response("call-2")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  assert.equal(endpoint.calls.length, 2);
  assert.deepEqual(Object.keys(endpoint.calls[1]!).sort(), ["arguments", "name", "signal", "toolUseId"]);
  assert.equal(endpoint.calls[1]!.toolUseId, "toolu_01XYZ");

  endpoint.respond = async () => undefined;
  client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "Missing" } });
  assert.equal((await client.response(2)).error.code, NATIVE_MCP_ERROR.invalidParams);
  endpoint.respond = async () => { throw new Error("SECRET"); };
  client.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "SubtasksStart" } });
  const failed = await client.response(3);
  assert.equal(failed.error.code, NATIVE_MCP_ERROR.internalError);
  assert.match(failed.error.message, /not retried and its effects are unknown/);
  // Raw text: the stdio parser yields Infinity, which JSON would silently
  // re-encode as null. The relay refuses to send it, and says nothing ran.
  const callsBefore = endpoint.calls.length;
  client.input.write(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"SubtasksStart","arguments":{"n":1e400}}}\n`);
  const unencodable = await client.response(4);
  assert.equal(unencodable.result.isError, true);
  assert.match(unencodable.result.content[0].text, /not sent and nothing ran/);
  assert.equal(endpoint.calls.length, callsBefore, "an unfaithful request never reaches the endpoint");

  client.input.end();
  const outcome = await relay.outcome;
  assert.deepEqual(outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  await waitFor(() => laneCounts(broker).activeConnections === 0, "lane closed with the session");
  assert.equal(JSON.stringify(client.frames).includes(registration.bootstrap.token), false);
});

for (const backend of ["codex", "claude"] as const) {
  test(`#857 ${backend} bootstrap selects the relay deadline for ordinary and clone calls`, posixBootstrap, async (t) => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    endpoint.hold = true;
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint);
    const client = new StdioClient();
    const relay = startRelay(writeBootstrapFile(registration.bootstrap), client);
    try {
      const { session } = await relay.started;
      await client.initialize();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      try {
        for (const [id, createWorkspace] of [true, { clone: { url: "https://example.org/sample.git" } }].entries()) {
          client.send({ jsonrpc: "2.0", id: id + 1, method: "tools/call", params: {
            name: "SessionSpawn", arguments: { title: "test", prompt: "hello", workspace: "/dst", createWorkspace },
          } });
        }
        assert.equal(session.inFlightCount, 2);
        t.mock.timers.tick(60_000);
      } finally {
        t.mock.timers.reset();
      }
      // A later request on the same socket proves the broker has processed
      // both calls and any cancellation sent at the deadline.
      client.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      assert.deepEqual((await client.response(3)).result, { tools: TOOLS });
      assert.deepEqual(endpoint.calls.map((call) => call.signal.aborted), [backend === "codex", false]);
      for (const call of endpoint.held) call.resolve({ content: [{ type: "text", text: "done" }] });
      await waitFor(() => session.inFlightCount === 0, "both owner calls settled");
      if (backend === "codex") assert.match((await client.response(1)).error.message, /unknown/);
      else assert.equal((await client.response(1)).result.content[0].text, "done");
      assert.equal((await client.response(2)).result.content[0].text, "done");
    } finally {
      for (const call of endpoint.held) call.resolve(undefined);
      client.input.end();
      await relay.outcome;
    }
  });
}

test("MCP cancellation crosses as one cancel; stdin end aborts in-flight work at the owner", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const client = new StdioClient();
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client);
  await relay.started;
  await client.initialize();

  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksStart" } });
  await waitFor(() => endpoint.calls.length === 1, "delivered");
  client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  await waitFor(() => endpoint.calls[0]!.signal.aborted, "owner signal aborted by cancel");
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "late" }] });
  await settle();
  assert.equal(client.frames.some((frame) => frame.id === 1), false, "a cancelled request gets no response");

  client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "SubtasksStart" } });
  await waitFor(() => endpoint.calls.length === 2, "second delivered");
  client.input.end();
  await relay.outcome;
  await waitFor(() => endpoint.calls[1]!.signal.aborted, "stdin end aborts in-flight owner work");
  assert.equal(endpoint.calls.length, 2, "nothing replayed");
});

test("revocation mid-call is an unknown outcome, later calls are not sent, and nothing is replayed", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint);
  const client = new StdioClient();
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client);
  const { lane } = await relay.started;
  await client.initialize();

  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksStart" } });
  await waitFor(() => endpoint.calls.length === 1, "delivered");
  registration.release();
  const lost = await client.response(1);
  assert.equal(lost.error.code, NATIVE_MCP_ERROR.internalError);
  assert.match(lost.error.message, /not retried and its effects are unknown/);
  assert.equal(endpoint.calls[0]!.signal.aborted, true);
  assert.equal(lane.isClosed, true);

  client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "SubtasksStart" } });
  const notSent = await client.response(2);
  assert.equal(notSent.result.isError, true);
  assert.match(notSent.result.content[0].text, /not sent and nothing ran/);
  client.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal((await client.response(3)).error.code, NATIVE_MCP_ERROR.internalError);
  assert.equal(endpoint.calls.length, 1, "no reconnect and no replay");

  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: true });
});

test("the relay fails closed on worker roles, bad argv, invalid or stale bootstraps", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const run = (argv: string[], env: NodeJS.ProcessEnv = {}): Promise<NativeMcpRelayOutcome> =>
    runNativeMcpRelay({ argv, env, input: new PassThrough(), output: new PassThrough() });

  const untouched = writeBootstrapFile(registration.bootstrap);
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, untouched], { PI_REVIEW_GATE_RUNTIME_ROLE: "executor" }), { status: "worker_role" });
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, untouched], { pi_review_gate_executor_tool_catalog: "" }), { status: "worker_role" });
  assert.equal(fs.existsSync(untouched), true, "a worker-role refusal never reads the bootstrap");

  assert.deepEqual(await run([]), { status: "usage" });
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG]), { status: "usage" });
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, untouched, "--extra"]), { status: "usage" });
  assert.deepEqual(await run(["--bootstrap", untouched]), { status: "usage" });
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, `${untouched}.missing`]), { status: "bootstrap_invalid" });

  // A forged token in an otherwise valid private file is refused by the broker.
  const forged = writeBootstrapFile({ ...registration.bootstrap, token: "f".repeat(64) });
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, forged]), { status: "refused" });
  registration.release();
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, untouched]), { status: "refused" }, "a released bootstrap is stale");
  await broker.dispose();
  const gone = writeBootstrapFile({ ...registration.bootstrap });
  // The disposed broker's socket no longer exists: refused before any connect.
  assert.deepEqual(await run([NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, gone]), { status: "unprotected" });
  assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0);
});

/**
 * #912: a hosted Windows Claude launch carries its credential POINTER in the
 * argv the provider reproduces verbatim, and it stages no bootstrap file at all.
 * These cases pin both halves of that contract on the MCP lane: the closed argv
 * rule (nothing else is accepted, and a marker that could name two things is
 * refused rather than guessed), and the fact that the pointer really is a
 * credential source — the relay authenticates from the route read it names.
 */
test("#912 the MCP lane takes exactly one closed credential channel, and a broken locator is usage", async () => {
  const seed = `C:\\state\\native-claude-attach-route\\${"a".repeat(32)}.seed.json`;
  const pair = [CLAUDE_ATTACH_ROUTE_ARG, seed];
  const bootstrapPair = [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, "B:\\launch\\native-mcp-bootstrap.json"];

  // The two accepted channels, read apart from the environment.
  assert.deepEqual(selectNativeMcpRelayCredentialArgv(pair), { kind: "route", seedPath: seed });
  assert.deepEqual(selectNativeMcpRelayCredentialArgv(bootstrapPair),
    { kind: "bootstrap", bootstrapFile: "B:\\launch\\native-mcp-bootstrap.json" });
  // Every other shape: a missing operand, a repeated or extra token, both
  // channels in one invocation, an unrelated flag, or nothing at all.
  for (const broken of [
    [], [CLAUDE_ATTACH_ROUTE_ARG], [CLAUDE_ATTACH_ROUTE_ARG, seed, "extra"], [...pair, ...pair],
    [...pair, ...bootstrapPair], [...bootstrapPair, ...pair], ["--claude-attach-routes", seed],
    [CLAUDE_ATTACH_ROUTE_ARG, ""], [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG],
    // A route marker shoved into the bootstrap operand slot names no file. Both
    // spellings are refused where they appear, rather than carried onward as a
    // plausible filename.
    [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, CLAUDE_ATTACH_ROUTE_ARG],
    [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, `${CLAUDE_ATTACH_ROUTE_ARG}=${seed}`],
  ]) {
    assert.deepEqual(selectNativeMcpRelayCredentialArgv(broken), { kind: "usage" }, JSON.stringify(broken));
  }

  // The relay answers the same closed refusal, and does it before any filesystem
  // or broker effect: a marked launch with a broken pointer dials nothing.
  const run = (argv: string[], env: NodeJS.ProcessEnv = {}, platform?: NodeJS.Platform): Promise<NativeMcpRelayOutcome> =>
    runNativeMcpRelay({ argv, env, platform, input: new PassThrough(), output: new PassThrough() });
  for (const broken of [[CLAUDE_ATTACH_ROUTE_ARG], [...pair, "extra"], [...pair, ...pair], [CLAUDE_ATTACH_ROUTE_ARG, ""]]) {
    assert.deepEqual(await run(broken, {}, "win32"), { status: "usage" }, JSON.stringify(broken));
  }
  // The channel is Windows-only and carries the store's own seed spelling, so a
  // pointer that could not have come from this host's Windows store is refused
  // here rather than carried to the seed reader. The platform is an option, so
  // both branches are proven on every runner.
  assert.deepEqual(await run([CLAUDE_ATTACH_ROUTE_ARG, "C:\\Users\\op\\native-mcp-bootstrap.json"], {}, "win32"),
    { status: "usage" }, "a Windows path that is not the store's seed is refused");
  assert.deepEqual(await run([CLAUDE_ATTACH_ROUTE_ARG, "C:\\state\\native-claude-attach-route\\0123456789abcdef0123456789abcdef.json"], {}, "win32"),
    { status: "usage" }, "the route sibling is refused");
  assert.deepEqual(await run(pair, {}, "linux"), { status: "usage" }, "a POSIX launch is not this channel");
  assert.deepEqual(await run([CLAUDE_ATTACH_ROUTE_ARG, "/home/u/state/native-claude-attach-route/0123456789abcdef0123456789abcdef.seed.json"], {}, "win32"),
    { status: "usage" }, "a POSIX pointer is refused");
  // Two pointers for one launch is a conflict, never a precedence or a merge. The
  // bootstrap-file pair beside the environment marker stays the existing route
  // mode (that launch has a bootstrap file by construction); only the argv
  // locator duplicates the channel, because it names a route of its own.
  assert.deepEqual(await run(pair, { PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE: seed }, "win32"), { status: "usage" });
  // A misplaced marker is the same hazard in its sharpest form: the bootstrap
  // lane's legacy environment route deliberately skips bootstrap-file
  // validation, so a marker left standing as a filename would let this
  // ambiguous invocation consume a route the host never staged for it. The
  // invocation is refused, and no credential source is read at all.
  for (const marker of [CLAUDE_ATTACH_ROUTE_ARG, `${CLAUDE_ATTACH_ROUTE_ARG}=${seed}`]) {
    const input = new PassThrough();
    input.end();
    let reads = 0;
    const result = await runNativeMcpRelay({
      argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, marker],
      env: { PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE: seed },
      platform: "win32",
      input,
      output: new PassThrough(),
      readClaudeAttachRoute: async () => { reads += 1; return undefined; },
    });
    assert.deepEqual(result, { status: "usage" }, JSON.stringify(marker));
    assert.equal(reads, 0, "a misplaced marker must not select the environment route");
  }
});

test("#912 a marked MCP launch authenticates from its route read and reads no credential file", WINDOWS_ONLY, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const seed = `C:\\state\\native-claude-attach-route\\${"b".repeat(32)}.seed.json`;
  const route: NativeClaudeAttachRoute = {
    version: 1,
    launchId: "b".repeat(32),
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    launchSecretSha256: "c".repeat(64),
    workspace: "/work/project",
    slotId: "slot-1",
    providerConversationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    ownerConversationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    mcpBootstrap: registration.bootstrap,
    statusBootstrap: {
      version: 1, socketPath: registration.bootstrap.socketPath, generation: registration.bootstrap.generation,
      instanceId: registration.bootstrap.instanceId, backend: "claude", token: "d".repeat(64),
    },
  };
  const readAttempts: string[] = [];
  const client = new StdioClient();
  const outcome = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seed],
    env: {},
    platform: "win32",
    input: client.input,
    output: client.output,
    readClaudeAttachRoute: async (seedPath) => {
      readAttempts.push(seedPath);
      return route;
    },
  });
  void outcome.then((value) => { if (value.status !== "ended") throw new Error(value.status); });

  const init = await client.initialize();
  assert.equal(init.result.serverInfo.name, "pi-review-gate", "the route's own bootstrap authenticated the lane");
  assert.deepEqual(readAttempts, [seed], "the locator is read exactly as the host wrote it");
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  assert.deepEqual((await client.response(1)).result, { tools: TOOLS });
  assert.equal(endpoint.listCalls.length, 1);

  client.input.end();
  await outcome;
  registration.release();
  await broker.dispose();
});

test("#912 a marked MCP launch whose route cannot be read dials nothing and forwards no tool call", WINDOWS_ONLY, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const seed = `C:\\state\\native-claude-attach-route\\${"e".repeat(32)}.seed.json`;
  const client = new StdioClient();
  const outcome = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seed],
    env: {},
    platform: "win32",
    input: client.input,
    output: client.output,
    // The store's own answer for a seed that is absent, expired, or unreadable.
    readClaudeAttachRoute: async () => undefined,
  });
  void registration;
  client.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksInspect", arguments: { id: "x" } } });
  // The tool call is never answered: no credential, no lane, no forward.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0, "an unreadable route authenticates nothing");
  // The stdio session answers `initialize` from its own descriptors; the tool
  // call is what needs a broker, and it is never answered without a credential.
  assert.equal(client.frames.some((frame) => frame.id === 1), false, "the relay answers no tool call it cannot authenticate");
  client.input.end();
  const settled = await Promise.race([
    outcome.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
  ]);
  assert.ok(settled, "closing the client's stdin ends a relay that never authenticated");
  await broker.dispose();
});

test("the socket-path walk accepts group-writable ancestors but requires a private socket directory", () => {
  const me = 1000n;
  type Entry = { uid: bigint; mode: number; kind: "dir" | "socket" | "symlink" };
  // The walk is host-generic: it demands a normalized absolute path, then walks
  // from the filesystem root down, and it reads every uid/mode from the
  // injected lstat. So the fixtures use the host's own root spelling — on
  // Windows a drive-qualified, backslash-normalized local path under "C:\",
  // where a POSIX spelling resolves to "C:\srv\…" and is refused as
  // non-normalized — and the same rule table is exercised on either host.
  const windows = process.platform === "win32";
  const SEP = windows ? "\\" : "/";
  const ROOT = windows ? "C:\\" : "/";
  const under = (...parts: string[]): string =>
    parts.reduce((parent, part) => parent + (parent.endsWith(SEP) ? "" : SEP) + part, ROOT);
  const SRV = under("srv");
  const A = under("srv", "a");
  const B = under("srv", "a", "b");
  const LEAF = under("srv", "a", "b", "s.sock");
  const SHIELDED_LEAF = under("srv", "a", "b", "c", "s.sock");
  const UNNORMALIZED = windows ? "C:\\srv\\a\\b\\..\\b\\s.sock" : "/srv/a/b/../b/s.sock";
  const check = (tree: Record<string, Entry>, socketPath = LEAF): boolean =>
    isProtectedNativeMcpSocketPath(socketPath, {
      uid: me,
      lstat: (p): NativeMcpPathStats => {
        const entry = tree[p];
        if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return {
          uid: entry.uid,
          mode: BigInt(entry.mode),
          isDirectory: () => entry.kind === "dir",
          isSocket: () => entry.kind === "socket",
        };
      },
    });
  const base = (): Record<string, Entry> => ({
    [ROOT]: { uid: 0n, mode: 0o755, kind: "dir" },
    [SRV]: { uid: 0n, mode: 0o755, kind: "dir" },
    [A]: { uid: me, mode: 0o755, kind: "dir" },
    [B]: { uid: me, mode: 0o700, kind: "dir" },
    [LEAF]: { uid: me, mode: 0o755, kind: "socket" },
  });
  assert.equal(check(base()), true, "a root/self-owned, non-writable chain to a private directory");

  // The reviewer's case: a writable, non-sticky ancestor with no shield above.
  const writableAncestor = base();
  writableAncestor[SRV] = { uid: 0n, mode: 0o777, kind: "dir" };
  assert.equal(check(writableAncestor), false, "a world-writable ancestor makes the path replaceable");
  const groupWritable = base();
  groupWritable[A] = { uid: me, mode: 0o775, kind: "dir" };
  assert.equal(check(groupWritable), true, "group write on an ancestor (umask 0002) is the operator's choice (#1045)");
  const groupWritableRoot = base();
  groupWritableRoot[SRV] = { uid: 0n, mode: 0o775, kind: "dir" };
  assert.equal(check(groupWritableRoot), true, "a group-writable root-owned ancestor is accepted too");
  const groupWritableLeafDir = base();
  groupWritableLeafDir[B] = { uid: me, mode: 0o770, kind: "dir" };
  assert.equal(check(groupWritableLeafDir), false, "the socket's own directory must still be private");

  const sticky = base();
  sticky[SRV] = { uid: 0n, mode: 0o1777, kind: "dir" };
  assert.equal(check(sticky), true, "a sticky shared directory (like /tmp) protects entries it does not own");

  // A private ancestor shields everything below it, whatever the lower modes.
  const shielded: Record<string, Entry> = {
    [ROOT]: { uid: 0n, mode: 0o755, kind: "dir" },
    [SRV]: { uid: 0n, mode: 0o1777, kind: "dir" },
    [A]: { uid: me, mode: 0o700, kind: "dir" },
    [B]: { uid: me, mode: 0o775, kind: "dir" },
    [under("srv", "a", "b", "c")]: { uid: me, mode: 0o700, kind: "dir" },
    [SHIELDED_LEAF]: { uid: me, mode: 0o755, kind: "socket" },
  };
  assert.equal(check(shielded, SHIELDED_LEAF), true, "others cannot search into a private ancestor");
  const shieldBelowWritable = { ...shielded, [SRV]: { uid: 0n, mode: 0o777, kind: "dir" as const } };
  assert.equal(check(shieldBelowWritable, SHIELDED_LEAF), false, "a shield that is itself replaceable shields nothing");

  const symlink = base();
  symlink[A] = { uid: me, mode: 0o755, kind: "symlink" };
  assert.equal(check(symlink), false, "a symlinked component is never followed");
  const foreign = base();
  foreign[A] = { uid: 2000n, mode: 0o755, kind: "dir" };
  assert.equal(check(foreign), false, "a component owned by another user is refused");
  const openSocketDirectory = base();
  openSocketDirectory[B] = { uid: me, mode: 0o750, kind: "dir" };
  assert.equal(check(openSocketDirectory), false, "the socket's own directory must be private");
  const foreignSocket = base();
  foreignSocket[LEAF] = { uid: 2000n, mode: 0o755, kind: "socket" };
  assert.equal(check(foreignSocket), false, "the socket must be owned by this user");
  const notSocket = base();
  notSocket[LEAF] = { uid: me, mode: 0o600, kind: "dir" };
  assert.equal(check(notSocket), false);
  assert.equal(check(base(), UNNORMALIZED), false, "only a normalized absolute path");
  assert.equal(check(base(), "relative/s.sock"), false);
  assert.equal(check(base(), under("srv", "a", "b", "missing.sock")), false, "a missing socket is not trusted");

  if (windows) {
    // A POSIX spelling is not a normalized Windows absolute path: it resolves
    // to "C:\srv\…", so the walk refuses it before the first component.
    assert.equal(check(base(), "/srv/a/b/s.sock"), false, "only the host's own absolute spelling");
    // The broker's own Windows endpoint is a local named pipe, never a
    // filesystem path: this walk cannot stat it, and it is not the rule the
    // Windows lane applies (the lane trusts exactly the generated
    // \\.\pipe\prg-st-<hex> address, which the Windows bootstrap suite pins).
    assert.equal(check(base(), `\\\\.\\pipe\\prg-st-${"0".repeat(32)}`), false, "a named pipe is not a walkable filesystem path");
  }
});

test("the relay never connects to an unprotected broker path, and does connect to a protected one", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const { bootstrap } = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const transportDir = path.dirname(broker.socketPath);
  let attempts = 0;
  const countingConnect = (address: string): net.Socket => { attempts += 1; return net.connect({ path: address }); };

  fs.chmodSync(transportDir, 0o755);
  try {
    assert.deepEqual(await openNativeMcpBrokerLane(bootstrap, { connect: countingConnect }), { ok: false, reason: "unprotected" });
  } finally {
    fs.chmodSync(transportDir, 0o700);
  }
  const symlinkDir = makeScratch(".prg-mcp-ln-");
  const linked = path.join(symlinkDir, "via");
  fs.symlinkSync(transportDir, linked);
  assert.deepEqual(await openNativeMcpBrokerLane({ ...bootstrap, socketPath: path.join(linked, path.basename(broker.socketPath)) }, { connect: countingConnect }),
    { ok: false, reason: "unprotected" });
  assert.equal(attempts, 0, "no connection was attempted, so no hello (token) was ever sent");

  // A protected path whose connect fails is unreachable (nothing was delivered).
  const failingConnect = (): net.Socket => net.connect({ path: path.join(makeScratch(".prg-mcp-none-"), "absent.sock") });
  assert.deepEqual(await openNativeMcpBrokerLane(bootstrap, { connect: failingConnect }), { ok: false, reason: "unreachable" });

  // The same bootstrap through the protected real path authenticates.
  const opened = await openNativeMcpBrokerLane(bootstrap, { connect: countingConnect });
  assert.equal(opened.ok, true);
  assert.equal(attempts, 1);
  (opened as { lane: NativeMcpBrokerLane }).lane.close();
  assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0);
});

test("the exported lane enforces its own pending bound before using a seq or sending a byte", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  endpoint.hold = true;
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const opened = await openNativeMcpBrokerLane(registration.bootstrap);
  assert.equal(opened.ok, true);
  const lane = (opened as { lane: NativeMcpBrokerLane }).lane;
  const signal = new AbortController().signal;
  const held = Array.from({ length: MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION }, () =>
    lane.callTool({ name: "SubtasksStart", arguments: {}, signal }).catch(() => undefined));
  await waitFor(() => endpoint.calls.length === MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION, "held calls at the broker");
  assert.equal(lane.pendingCount, MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION);

  // Refused locally and synchronously: no pending entry, seq, or byte is
  // created (the broker's own bound would also answer busy, but only after a send).
  const refusing = lane.callTool({ name: "SubtasksStart", arguments: {}, signal });
  assert.equal(lane.pendingCount, MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION, "refused before a pending entry exists");
  const refused = await refusing;
  assert.equal(refused?.isError, true);
  assert.match(String(refused?.content[0]?.text), /busy; the call was not run/);
  await assert.rejects(lane.listTools({ signal }), "a refused list is not a result");
  assert.equal(lane.pendingCount, MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION, "nothing was added");
  await settle();
  assert.equal(endpoint.calls.length, MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION, "nothing reached the broker");
  assert.equal(endpoint.listCalls.length, 0);

  // A freed slot admits the next call, with the next unused seq.
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "one done" }] });
  await waitFor(() => lane.pendingCount === MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION - 1, "slot freed");
  void lane.callTool({ name: "SubtasksInspect", arguments: {}, signal }).catch(() => undefined);
  await waitFor(() => endpoint.calls.length === MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION + 1, "admitted after a slot freed");

  lane.close();
  for (const pending of endpoint.held) pending.resolve({ content: [] });
  await Promise.all(held);
});

/** A scripted local socket fixture standing in for a misbehaving broker. */
async function scriptedServer(onConnection: (socket: net.Socket) => void): Promise<{ address: string; close(): Promise<void> }> {
  const address = process.platform === "win32"
    ? `\\\\.\\pipe\\prg-st-${randomBytes(16).toString("hex")}`
    : path.join(makeProtectedScratch(".prg-mcp-srv-"), "s.sock");
  const own = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    sockets.add(socket);
    own.add(socket);
    onConnection(socket);
    // Keep the fixture flowing so a peer close is always observed.
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(address, resolve));
  return {
    address,
    close: () => new Promise<void>((resolve) => {
      for (const socket of own) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

test("the relay lane bounds its handshake and closes on untrustworthy broker output", async () => {
  const bootstrapFor = (address: string): NativeMcpBootstrap => ({
    version: 1, type: "native_mcp_bootstrap", socketPath: address, generation: "abc", instanceId: INSTANCE_A, backend: "claude", token: "c".repeat(64),
  });
  const ready = `{"version":1,"type":"native_mcp_ready"}\n`;

  const silent = await scriptedServer(() => undefined);
  assert.deepEqual(await openNativeMcpBrokerLane(bootstrapFor(silent.address), { readyMs: 50 }), { ok: false, reason: "timeout" });
  await silent.close();

  const closing = await scriptedServer((socket) => socket.once("data", () => socket.destroy()));
  assert.deepEqual(await openNativeMcpBrokerLane(bootstrapFor(closing.address)), { ok: false, reason: "refused" });
  await closing.close();

  for (const reply of [`{"version":1,"type":"native_mcp_response","seq":1,"outcome":"error","code":"busy"}\n`, `${ready}{"x":1}\n`, "x".repeat(200)]) {
    const garbage = await scriptedServer((socket) => socket.once("data", () => socket.write(reply)));
    assert.deepEqual(await openNativeMcpBrokerLane(bootstrapFor(garbage.address)), { ok: false, reason: "protocol" }, reply);
    await garbage.close();
  }

  // After ready, an uncorrelated answer makes the stream untrustworthy: the
  // in-flight call becomes an unknown outcome and nothing is resent.
  const received: string[] = [];
  const uncorrelated = await scriptedServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received.push(chunk);
      if (received.length === 1) socket.write(ready);
      else socket.write(`{"version":1,"type":"native_mcp_response","seq":99,"outcome":"error","code":"failed"}\n`);
    });
  });
  const opened = await openNativeMcpBrokerLane(bootstrapFor(uncorrelated.address));
  assert.equal(opened.ok, true);
  const lane = (opened as { lane: NativeMcpBrokerLane }).lane;
  await assert.rejects(lane.callTool({ name: "SubtasksStart", arguments: {}, signal: new AbortController().signal }));
  assert.equal(lane.isClosed, true);
  const notSent = await lane.callTool({ name: "SubtasksStart", arguments: {}, signal: new AbortController().signal });
  assert.equal(notSent?.isError, true);
  assert.equal(received.join("").split("\n").filter((line) => line.includes("native_mcp_request")).length, 1, "the call was sent once");
  await uncorrelated.close();
});

// ---------------------------------------------------------------------------
// Genuine compiled relay child

function writeSocketPathPreload(): string {
  const directory = makeScratch(".prg-mcp-pre-");
  const file = path.join(directory, "socket-path-shim.cjs");
  fs.writeFileSync(file, `
const net = require("node:net");
const path = require("node:path");
const original = net.Socket.prototype.connect;
function shorten(address) {
  if (typeof address !== "string" || !path.isAbsolute(address) || Buffer.byteLength(address, "utf8") <= 100) return address;
  const relative = path.relative(process.cwd(), address);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep)) return address;
  return "./" + relative;
}
net.Socket.prototype.connect = function (...args) {
  if (Array.isArray(args[0]) && args[0].length > 0) {
    const first = args[0][0];
    if (typeof first === "string") args[0][0] = { path: shorten(first) };
    else if (first && typeof first === "object" && typeof first.path === "string") args[0][0] = { ...first, path: shorten(first.path) };
  } else if (typeof args[0] === "string") args[0] = { path: shorten(args[0]) };
  else if (args[0] && typeof args[0] === "object" && typeof args[0].path === "string") args[0] = { ...args[0], path: shorten(args[0].path) };
  return original.apply(this, args);
};
`, { mode: 0o600 });
  return file;
}

test("the genuine compiled relay serves MCP over its own stdio and keeps secrets out of argv, env, and output", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const file = writeBootstrapFile(registration.bootstrap);
  const entry = path.join(__dirname, "..", "src", "session-host", "native-mcp-relay.js");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", NODE_OPTIONS: `--require=${writeSocketPathPreload()}` };
  const argv = [entry, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, file];
  assert.equal(JSON.stringify([argv, env]).includes(registration.bootstrap.token), false, "the token is in neither argv nor env");

  const child = spawn(process.execPath, argv, { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  const frames = (): Json[] => stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const send = (message: Json): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };

  send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  await waitFor(() => frames().some((frame) => frame.id === 0), "child initialize", 8000);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksInspect", arguments: { id: "x" } } });
  await waitFor(() => frames().some((frame) => frame.id === 1), "child call", 8000);
  assert.deepEqual(frames().find((frame) => frame.id === 1)!.result, { content: [{ type: "text", text: "ran SubtasksInspect" }], isError: false });
  assert.deepEqual(endpoint.calls.map((call) => [call.name, call.arguments]), [["SubtasksInspect", { id: "x" }]]);
  assert.equal(fs.existsSync(file), false, "the child consumed its bootstrap");

  child.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(stderr, "");
  assert.equal(stdout.includes(registration.bootstrap.token), false);
  assert.ok(frames().every((frame) => frame.jsonrpc === "2.0"), "stdout carries MCP messages only");
  await waitFor(() => laneCounts(broker).activeConnections === 0, "child lane closed");

  // A startup refusal writes exactly one closed code and nothing secret.
  const refusedFile = writeBootstrapFile(registration.bootstrap);
  const refused = spawn(process.execPath, [entry, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, refusedFile], {
    cwd: process.cwd(), env: { ...env, PI_REVIEW_GATE_RUNTIME_ROLE: "executor" }, stdio: ["pipe", "pipe", "pipe"],
  });
  let refusedErr = "";
  let refusedOut = "";
  refused.stderr.setEncoding("utf8");
  refused.stdout.setEncoding("utf8");
  refused.stderr.on("data", (chunk: string) => { refusedErr += chunk; });
  refused.stdout.on("data", (chunk: string) => { refusedOut += chunk; });
  const refusedCode = await new Promise<number | null>((resolve) => refused.once("close", resolve));
  assert.equal(refusedCode, 1);
  assert.equal(refusedErr, "pi-review-gate native MCP relay: worker_role\n");
  assert.equal(refusedOut, "");
  assert.equal(fs.existsSync(refusedFile), true);
});

test("the output flush barrier waits for accepted bytes and never reports a failed flush as clean", async () => {
  let release: (() => void) | undefined;
  const slow = new Writable({ write(_chunk, _encoding, callback) { release = () => callback(); } });
  slow.write("pending reply");
  let flushed: boolean | undefined;
  void flushNativeMcpOutput(slow, 2000).then((value) => { flushed = value; });
  await settle(30);
  assert.equal(flushed, undefined, "no exit while an accepted write is still pending");
  release!();
  await settle(10);
  assert.equal(flushed, undefined, "the barrier write is ordered behind the pending one");
  // The empty barrier write itself reaches _write next; complete it too.
  release!();
  await waitFor(() => flushed === true, "flushed after the pending write completed");

  const stuck = new Writable({ write() { /* never completes */ } });
  stuck.write("never flushed");
  assert.equal(await flushNativeMcpOutput(stuck, 30), false, "an unreadable pipe is bounded and not clean");

  // The deadline alone must keep a process alive until it settles: in a fresh
  // process with no other handle, a stuck stream still yields `false`.
  const relayModule = path.join(__dirname, "..", "src", "session-host", "native-mcp-relay.js");
  const script = `
    const { Writable } = require("node:stream");
    const { flushNativeMcpOutput } = require(${JSON.stringify(relayModule)});
    const stuck = new Writable({ write() {} });
    stuck.write("never flushed");
    flushNativeMcpOutput(stuck, 50).then((flushed) => process.stdout.write("settled:" + flushed));
  `;
  const isolated = spawn(process.execPath, ["-e", script], { cwd: process.cwd(), env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  let isolatedOut = "";
  isolated.stdout.setEncoding("utf8");
  isolated.stdout.on("data", (chunk: string) => { isolatedOut += chunk; });
  isolated.stderr.resume();
  assert.equal(await new Promise<number | null>((resolve) => isolated.once("close", resolve)), 0);
  assert.equal(isolatedOut, "settled:false", "the bounded deadline settled instead of the loop draining first");

  const failing = new Writable({ write(_chunk, _encoding, callback) { callback(new Error("EPIPE")); } });
  failing.on("error", () => undefined);
  assert.equal(await flushNativeMcpOutput(failing, 2000), false, "a write error is not clean");

  const done = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  done.end();
  await settle(5);
  assert.equal(await flushNativeMcpOutput(done, 2000), true, "nothing pending on a finished stream is clean");
});

test("the compiled relay flushes a reply already handed to stdout before exiting", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const payload = "r".repeat(4 * 1024 * 1024);
  endpoint.respond = async () => ({ content: [{ type: "text", text: payload }] });
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const file = writeBootstrapFile(registration.bootstrap);
  const entry = path.join(__dirname, "..", "src", "session-host", "native-mcp-relay.js");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", NODE_OPTIONS: `--require=${writeSocketPathPreload()}` };
  const child = spawn(process.execPath, [entry, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, file], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const ended = new Promise<void>((resolve) => child.stdout.once("end", () => resolve()));
  // Pull-mode reading: with no 'data' listener the parent stops reading at its
  // buffer bound, so the child's pipe really fills.
  const pull = (): void => {
    let chunk: Buffer | null;
    while ((chunk = child.stdout.read() as Buffer | null) !== null) chunks.push(chunk);
  };
  const text = (): string => Buffer.concat(chunks).toString("utf8");
  const send = (message: Json): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };

  send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  await waitFor(() => { pull(); return text().includes(`"id":0`); }, "initialize", 8000);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  // Stop reading, let the large reply start, then close the session while
  // most of that reply is still pending inside the child.
  send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksStart" } });
  await waitFor(() => endpoint.calls.length === 1, "large call delivered", 8000);
  await waitFor(() => child.stdout.readableLength > 0, "reply started", 8000);
  await settle(200);
  child.kill("SIGTERM");
  await settle(300);
  // Resume reading, still in pull mode only.
  child.stdout.on("readable", pull);
  pull();

  assert.equal(await exited, 0, "a flushed reply is a clean exit");
  await ended;
  assert.equal((text().match(/r/g) ?? []).length >= payload.length, true, `received ${(text().match(/r/g) ?? []).length} of ${payload.length} payload bytes`);
  assert.equal(stderr, "");
  assert.ok(text().endsWith("\n"), "the final frame is complete");
  const reply = text().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Json).find((frame) => frame.id === 1);
  assert.ok(reply, "the whole reply frame arrived");
  assert.equal(reply!.result.content[0].text.length, payload.length);
});

test("the compiled relay exits nonzero with a fixed code when the stdio session closes abnormally", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const file = writeBootstrapFile(registration.bootstrap);
  const entry = path.join(__dirname, "..", "src", "session-host", "native-mcp-relay.js");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", NODE_OPTIONS: `--require=${writeSocketPathPreload()}` };
  const child = spawn(process.execPath, [entry, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, file], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } })}\n`);
  await waitFor(() => stdout.includes(`"id":0`), "initialize", 8000);
  // Invalid UTF-8 makes the byte stream untrustworthy: the adapter answers
  // once with an uncorrelated error and closes the session.
  child.stdin.write(Buffer.from([0xff, 0xfe, 0x0a]));

  assert.equal(await exited, 1, "an abnormal closure is never a clean exit");
  assert.equal(stderr, "pi-review-gate native MCP relay: invalid_encoding\n");
  assert.ok(stdout.endsWith("\n"), "the error frame is complete");
  const frames = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Json);
  assert.deepEqual(frames.at(-1), { jsonrpc: "2.0", id: null, error: { code: NATIVE_MCP_ERROR.parseError, message: "Parse error" } });
  assert.equal(stdout.includes(registration.bootstrap.token) || stderr.includes(registration.bootstrap.token), false);
  assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0);
});

test("#682: the Claude tool-use key is Claude-only — a Codex relay never forwards it and a Codex lane rejects it", posixBootstrap, async () => {
  for (const backend of ["claude", "codex"] as const) {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint);
    const client = new StdioClient();
    const relay = startRelay(writeBootstrapFile(registration.bootstrap), client);
    await relay.started;
    await client.initialize();
    client.send({
      jsonrpc: "2.0", id: "meta-call", method: "tools/call",
      params: { name: "SubtasksStart", arguments: {}, _meta: { "claudecode/toolUseId": "toolu_01META" } },
    });
    assert.deepEqual((await client.response("meta-call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
    assert.equal(endpoint.calls.length, 1, backend);
    assert.deepEqual(Object.keys(endpoint.calls[0]!).sort(),
      backend === "claude" ? ["arguments", "name", "signal", "toolUseId"] : ["arguments", "name", "signal"],
      `${backend}: the same metadata-bearing stdio call`);
    if (backend === "claude") assert.equal(endpoint.calls[0]!.toolUseId, "toolu_01META");
    client.input.end();
    await relay.outcome;
  }

  // #839: the Codex thread key is Codex-only in the other direction: a Claude relay
  // never forwards `_meta.threadId`, and a Codex relay forwards only that key.
  for (const backend of ["claude", "codex"] as const) {
    const threadBroker = await makeBroker();
    const threadEndpoint = new RecordingEndpoint();
    const threadRegistration = threadBroker.registerNativeMcpSource(INSTANCE_A, backend, threadEndpoint);
    const threadClient = new StdioClient();
    const threadRelay = startRelay(writeBootstrapFile(threadRegistration.bootstrap), threadClient);
    await threadRelay.started;
    await threadClient.initialize();
    threadClient.send({
      jsonrpc: "2.0", id: "thread-call", method: "tools/call",
      params: { name: "SubtasksStart", arguments: {}, _meta: { threadId: "019a0000-0000-7000-8000-00000000000b", sessionId: "s", callId: "c" } },
    });
    assert.deepEqual((await threadClient.response("thread-call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
    assert.deepEqual(Object.keys(threadEndpoint.calls[0]!).sort(),
      backend === "codex" ? ["arguments", "name", "signal", "threadId"] : ["arguments", "name", "signal"], backend);
    if (backend === "codex") assert.equal(threadEndpoint.calls[0]!.threadId, "019a0000-0000-7000-8000-00000000000b");
    threadClient.input.end();
    await threadRelay.outcome;
  }

  // At the broker, a Codex lane still treats the field as an unexpected one.
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint);
  const raw = await authenticate(registration.bootstrap);
  raw.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq: 1, op: "call", name: "SubtasksStart", arguments: {}, toolUseId: "toolu_01X" }));
  await waitFor(() => raw.closed, "the Codex lane closes on the extra field");
  assert.equal(endpoint.calls.length, 0, "the endpoint is never reached");
  assert.equal(raw.response(1), undefined);
});

// ---------------------------------------------------------------------------
// #911: opted-in Claude continuity — repeat bootstrap reads, concurrent and
// later relays, and broker-leg recovery without replay.

const INSTANCE_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** Short recovery timings so recovery is observable inside a focused test. */
const FAST_RECOVERY: NativeMcpRecoveryTimings = { initialDelayMs: 20, maxDelayMs: 80, maxConsecutiveFailures: 4, sendWaitMs: 2000 };

/** Records every broker socket a relay dials, so a test can sever one leg. */
function recordingConnect(): { readonly connect: (address: string) => net.Socket; readonly opened: net.Socket[] } {
  const opened: net.Socket[] = [];
  return {
    opened,
    connect: (address) => {
      const socket = net.createConnection({ path: address });
      opened.push(socket);
      sockets.add(socket);
      return socket;
    },
  };
}

function continuityBootstrapSample(): NativeMcpBootstrap {
  return {
    version: 1,
    type: "native_mcp_bootstrap",
    socketPath: "/tmp/prg-st-x/s.sock",
    generation: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
    instanceId: INSTANCE_A,
    backend: "claude",
    token: "a".repeat(64),
  };
}

test("#911: the continuity field is canonical, last, Claude-only, and absent from every legacy record", () => {
  const legacy = continuityBootstrapSample();
  const legacyEncoded = encodeNativeMcpBootstrap(legacy);
  assert.equal(legacyEncoded.includes("claudeContinuity"), false, "a legacy record keeps its exact bytes");
  const continuity: NativeMcpBootstrap = { ...legacy, claudeContinuity: true };
  const encoded = encodeNativeMcpBootstrap(continuity);
  assert.equal(encoded, `${legacyEncoded.slice(0, -2)},"claudeContinuity":true}\n`, "the optional key is canonical and last");
  assert.deepEqual(decodeNativeMcpBootstrap(encoded), continuity);
  assert.equal(encodeNativeMcpHello(continuity), encodeNativeMcpHello(legacy), "the hello is unchanged");

  const parsed = JSON.parse(encoded);
  const { claudeContinuity: _flag, ...withoutFlag } = parsed;
  const variants = [
    JSON.stringify({ ...withoutFlag, claudeContinuity: false }) + "\n",
    JSON.stringify({ ...withoutFlag, claudeContinuity: "true" }) + "\n",
    JSON.stringify({ ...withoutFlag, claudeContinuity: 1 }) + "\n",
    JSON.stringify({ ...withoutFlag, claudeContinuity: null }) + "\n",
    JSON.stringify({ claudeContinuity: true, ...withoutFlag }) + "\n", // reordered
    JSON.stringify({ ...withoutFlag, backend: "codex", claudeContinuity: true }) + "\n", // Codex never carries it
  ];
  for (const variant of variants) assert.equal(decodeNativeMcpBootstrap(variant), undefined, variant);
  assert.throws(() => encodeNativeMcpBootstrap({ ...legacy, backend: "codex", claudeContinuity: true }), TypeError);
});

test("#911: continuity is an explicit Claude-only registration option; absence keeps the legacy bootstrap", async () => {
  const broker = await makeBroker();
  const legacy = broker.registerNativeMcpSource(INSTANCE_A, "claude", new RecordingEndpoint());
  assert.equal("claudeContinuity" in legacy.bootstrap, false);
  const codex = broker.registerNativeMcpSource(INSTANCE_B, "codex", new RecordingEndpoint(), {});
  assert.equal("claudeContinuity" in codex.bootstrap, false);
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_C, "codex", new RecordingEndpoint(), { claudeContinuity: true }),
    /only for a claude source/);
  for (const malformed of [{ claudeContinuity: false }, { claudeContinuity: "true" }, null, [], 1]) {
    assert.throws(() => broker.registerNativeMcpSource(INSTANCE_C, "claude", new RecordingEndpoint(), malformed as never),
      /options are malformed/, JSON.stringify(malformed));
  }
  assert.equal(laneCounts(broker).sources, 2, "a refused registration leaves no record");
  const opted = broker.registerNativeMcpSource(INSTANCE_C, "claude", new RecordingEndpoint(), { claudeContinuity: true });
  assert.equal(opted.bootstrap.claudeContinuity, true);
  assert.deepEqual(decodeNativeMcpBootstrap(encodeNativeMcpBootstrap(opted.bootstrap)), opted.bootstrap);
});

test("#911: a continuity lane admits concurrent and later relays within its bound, evicts no live one, and release ends all", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const { bootstrap } = registration;
  const limit = brokerTest.nativeMcpClaudeContinuityConnectionLimit;
  assert.ok(limit >= 3, "at least the three concurrent relays a real Agents view started");
  assert.equal(registration.liveConnection?.(), undefined);

  const first = await authenticate(bootstrap);
  endpoint.hold = true;
  first.request(1, "call", "SubtasksStart");
  await waitFor(() => endpoint.calls.length === 1, "first call delivered");
  const others: RawClient[] = [];
  for (let index = 1; index < limit; index += 1) others.push(await authenticate(bootstrap));
  assert.equal(laneCounts(broker).activeConnections, limit);
  // At the bound only an EXACTLY authenticated hello learns the refusal is temporary.
  const saturated = await rawConnect(broker.socketPath);
  saturated.write(encodeNativeMcpHello(bootstrap));
  await waitFor(() => saturated.closed, "a hello beyond the concurrent bound is closed");
  assert.deepEqual(saturated.frames, [{ version: 1, type: "native_mcp_capacity" }], "one capacity frame, never ready");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { token: "c".repeat(64) }), "wrong token at the bound");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { generation: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" }), "stale generation at the bound");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { backend: "codex" }), "backend mismatch at the bound");
  assert.equal(laneCounts(broker).activeConnections, limit, "a capacity refusal is never admitted");
  assert.equal(first.closed, false, "the incumbent is never evicted");
  assert.equal(endpoint.calls[0]!.signal.aborted, false, "nor is its in-flight work disturbed");
  for (const other of others) assert.equal(other.closed, false);

  // Each connection is its own correlation space; closing one is exact.
  others[0]!.request(1, "call", "SubtasksInspect");
  await waitFor(() => endpoint.calls.length === 2, "second connection's call delivered");
  others[0]!.socket.destroy();
  await waitFor(() => endpoint.calls[1]!.signal.aborted, "the closed connection's call is aborted");
  assert.equal(endpoint.calls[0]!.signal.aborted, false, "another connection's call is untouched");
  await waitFor(() => laneCounts(broker).activeConnections === limit - 1, "slot freed");

  // No lifetime budget: far more later connections than the bound are admitted one at a time.
  for (let cycle = 0; cycle < limit * 3; cycle += 1) {
    const later = await authenticate(bootstrap);
    later.request(1, "list");
    await waitFor(() => later.response(1) !== undefined, `later connection ${cycle} answered`);
    later.socket.destroy();
    await waitFor(() => laneCounts(broker).activeConnections === limit - 1, `later connection ${cycle} closed`);
  }
  assert.equal(endpoint.listCalls.length, limit * 3);
  assert.equal(typeof registration.liveConnection?.(), "object");

  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "done" }] });
  await waitFor(() => first.response(1) !== undefined, "the incumbent's answer arrives on its own connection");
  assert.deepEqual(first.response(1)!.result, { content: [{ type: "text", text: "done" }] });

  // Free slots never weaken authentication.
  await expectRefused(broker.socketPath, helloLine(bootstrap, { token: "b".repeat(64) }), "wrong token");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { generation: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" }), "stale generation");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { backend: "codex" }), "backend mismatch");

  registration.release();
  await waitFor(() => first.closed && others.slice(1).every((other) => other.closed), "release closes every connection");
  await expectRefused(broker.socketPath, encodeNativeMcpHello(bootstrap), "hello after release");
  assert.equal(registration.liveConnection?.(), undefined);
  assert.equal(laneCounts(broker).activeConnections, 0);
  endpoint.held[1]!.resolve({ content: [{ type: "text", text: "late" }] });
  await settle();
  assert.equal(endpoint.calls.length, 2, "nothing replayed");
});

test("#911: concurrent and later relays share one continuity bootstrap; stale ones serve nothing and legacy stays one-shot", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const file = writeBootstrapFile(registration.bootstrap);
  for (let read = 0; read < 3; read += 1) {
    assert.deepEqual(readNativeMcpBootstrapFile(file), { ok: true, bootstrap: registration.bootstrap }, `repeat read ${read + 1}`);
  }
  assert.equal(fs.existsSync(file), true, "a continuity bootstrap is never consumed");

  const clients = [new StdioClient(), new StdioClient(), new StdioClient()];
  const relays = clients.map((client) => startRelay(file, client, {}, { recovery: FAST_RECOVERY }));
  const started = await Promise.all(relays.map((relay) => relay.started));
  for (const { lane } of started) assert.ok(lane instanceof NativeMcpRecoveringLane);
  for (const [index, client] of clients.entries()) {
    await client.initialize();
    client.send({
      jsonrpc: "2.0", id: "call", method: "tools/call",
      params: { name: "SubtasksStart", arguments: {}, _meta: { "claudecode/toolUseId": `toolu_0${index}` } },
    });
    assert.deepEqual((await client.response("call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  }
  assert.deepEqual(endpoint.calls.map((call) => call.toolUseId), ["toolu_00", "toolu_01", "toolu_02"]);
  assert.equal(laneCounts(broker).activeConnections, 3);

  // A later relay neither disturbs a call held on the first nor is refused.
  endpoint.hold = true;
  clients[0]!.send({ jsonrpc: "2.0", id: "held", method: "tools/call", params: { name: "SubtasksStart" } });
  await waitFor(() => endpoint.calls.length === 4, "held call delivered");
  const later = new StdioClient();
  const laterRelay = startRelay(file, later, {}, { recovery: FAST_RECOVERY });
  await laterRelay.started;
  await later.initialize();
  later.send({ jsonrpc: "2.0", id: "list", method: "tools/list" });
  assert.deepEqual((await later.response("list")).result, { tools: TOOLS });
  assert.equal(endpoint.calls[3]!.signal.aborted, false);
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "held done" }] });
  assert.deepEqual((await clients[0]!.response("held")).result, { content: [{ type: "text", text: "held done" }], isError: false });

  for (const client of [...clients, later]) client.input.end();
  for (const relay of [...relays, laterRelay]) {
    assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  }
  await waitFor(() => laneCounts(broker).activeConnections === 0, "every relay lane closed");
  assert.equal(fs.existsSync(file), true, "the owner's cleanup, not a relay, removes the bootstrap");

  // Released: the file is still private and readable, but the broker refuses
  // every hello. That silent refusal is not a positive release indicator, so
  // the relay keeps its stdio server alive, yet nothing ever reaches the owner.
  registration.release();
  const callsBefore = endpoint.calls.length;
  const staleClient = new StdioClient();
  const staleRelay = startRelay(file, staleClient, {}, { recovery: { ...FAST_RECOVERY, maxConsecutiveFailures: 2 } });
  const { lane: staleLane } = await staleRelay.started;
  await staleClient.initialize();
  await waitFor(() => (staleLane as NativeMcpRecoveringLane).dormant, "the released relay's first burst is exhausted");
  staleClient.send({ jsonrpc: "2.0", id: "stale", method: "tools/call", params: { name: "SubtasksStart" } });
  assert.match((await staleClient.response("stale")).result.content[0].text, /not sent and nothing ran/);
  assert.equal(endpoint.calls.length, callsBefore, "a released continuity bootstrap is stale");
  staleClient.input.end();
  assert.deepEqual(await staleRelay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });

  // A legacy Claude bootstrap keeps its one-shot consumption.
  const legacy = broker.registerNativeMcpSource(INSTANCE_B, "claude", new RecordingEndpoint());
  const legacyFile = writeBootstrapFile(legacy.bootstrap);
  assert.deepEqual(readNativeMcpBootstrapFile(legacyFile), { ok: true, bootstrap: legacy.bootstrap });
  assert.equal(fs.existsSync(legacyFile), false);
  assert.deepEqual(readNativeMcpBootstrapFile(legacyFile), { ok: false, reason: "file_invalid" });
});

test("#911: a lost broker leg is re-established; the possibly-sent call is never replayed and the next call succeeds", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const dial = recordingConnect();
  const client = new StdioClient();
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, { connect: dial.connect, recovery: FAST_RECOVERY });
  const { lane } = await relay.started;
  assert.ok(lane instanceof NativeMcpRecoveringLane);
  await client.initialize();
  await waitFor(() => lane.connected, "the first leg is authenticated");

  endpoint.hold = true;
  client.send({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "SubtasksStart", arguments: {}, _meta: { "claudecode/toolUseId": "toolu_01LOST" } },
  });
  await waitFor(() => endpoint.calls.length === 1, "delivered");
  dial.opened[0]!.destroy();
  const lost = await client.response(1);
  assert.equal(lost.error.code, NATIVE_MCP_ERROR.internalError);
  assert.match(lost.error.message, /not retried and its effects are unknown/);
  await waitFor(() => endpoint.calls[0]!.signal.aborted, "the broker aborted the lost connection's work");
  await waitFor(() => lane.recoveries === 1 && lane.connected, "a fresh connection under the same registration");
  assert.equal(dial.opened.length, 2);

  endpoint.hold = false;
  client.send({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "SubtasksStart", arguments: {}, _meta: { "claudecode/toolUseId": "toolu_01NEXT" } },
  });
  assert.deepEqual((await client.response(2)).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  assert.deepEqual(endpoint.calls.map((call) => call.toolUseId), ["toolu_01LOST", "toolu_01NEXT"], "the lost call was never replayed");
  assert.equal(laneCounts(broker).activeConnections, 1, "the old connection is gone, not lingering");

  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "late" }] });
  await settle();
  assert.equal(client.frames.filter((frame) => frame.id === 1).length, 1, "a late owner result never reaches the client");

  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  await waitFor(() => laneCounts(broker).activeConnections === 0, "lane closed with the session");
});

test("#911: stdio requests arriving while the leg is down await recovery, only for a bounded time", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const file = writeBootstrapFile(registration.bootstrap);

  // Awaited: a request sent while disconnected is sent once on the replacement.
  {
    const dial = recordingConnect();
    const client = new StdioClient();
    const relay = startRelay(file, client, {}, { connect: dial.connect, recovery: { ...FAST_RECOVERY, initialDelayMs: 250 } });
    const { lane } = await relay.started;
    const recovering = lane as NativeMcpRecoveringLane;
    await client.initialize();
    await waitFor(() => recovering.connected, "the first leg is authenticated");
    dial.opened[0]!.destroy();
    await waitFor(() => !recovering.connected, "leg observed down");
    client.send({ jsonrpc: "2.0", id: "list", method: "tools/list" });
    client.send({ jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "SubtasksStart" } });
    await waitFor(() => recovering.pendingCount === 2, "both requests wait for the replacement");
    assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0, "nothing is sent while no connection is up");
    assert.deepEqual((await client.response("list")).result, { tools: TOOLS });
    assert.deepEqual((await client.response("call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
    assert.equal(recovering.recoveries, 1);
    assert.equal(endpoint.calls.length, 1);
    assert.equal(endpoint.listCalls.length, 1);
    client.input.end();
    await relay.outcome;
  }

  // Bounded: when the replacement is not ready in time the request is "not sent".
  {
    const dial = recordingConnect();
    const client = new StdioClient();
    const relay = startRelay(file, client, {}, { connect: dial.connect, recovery: { ...FAST_RECOVERY, initialDelayMs: 600, sendWaitMs: 60 } });
    const { lane } = await relay.started;
    const recovering = lane as NativeMcpRecoveringLane;
    await client.initialize();
    await waitFor(() => recovering.connected, "the first leg is authenticated");
    const before = endpoint.calls.length;
    dial.opened[0]!.destroy();
    await waitFor(() => !recovering.connected, "leg observed down");
    client.send({ jsonrpc: "2.0", id: "late", method: "tools/call", params: { name: "SubtasksStart" } });
    const notSent = await client.response("late");
    assert.equal(notSent.result.isError, true);
    assert.match(notSent.result.content[0].text, /not sent and nothing ran/);
    assert.equal(endpoint.calls.length, before, "the timed-out request never reached the owner");
    await waitFor(() => recovering.connected, "recovered afterwards");
    client.send({ jsonrpc: "2.0", id: "fresh", method: "tools/call", params: { name: "SubtasksStart" } });
    assert.deepEqual((await client.response("fresh")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
    assert.equal(endpoint.calls.length, before + 1, "only the fresh request ran");
    client.input.end();
    await relay.outcome;
  }
});

test("#911: saturation past the failure budget never strands a live relay; a freed slot serves its next fresh call", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const limit = brokerTest.nativeMcpClaudeContinuityConnectionLimit;
  // Recovery dials are held until the filler owns the freed slot, so the race
  // below never depends on runner scheduling; later dials connect at once.
  const opened: net.Socket[] = [];
  const allowRecoveryDial = deferred<void>();
  const client = new StdioClient();
  const budget = 3;
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, {
    connect: (address) => {
      const socket = new net.Socket();
      const first = opened.length === 0;
      opened.push(socket);
      sockets.add(socket);
      if (first) socket.connect({ path: address });
      else void allowRecoveryDial.promise.then(() => { if (!socket.destroyed) socket.connect({ path: address }); });
      return socket;
    },
    recovery: { initialDelayMs: 150, maxDelayMs: 150, maxConsecutiveFailures: budget, sendWaitMs: 60 },
  });
  const { lane } = await relay.started;
  const recovering = lane as NativeMcpRecoveringLane;
  await client.initialize();
  await waitFor(() => recovering.connected, "the first leg is authenticated");
  const incumbents: RawClient[] = [];
  for (let index = 1; index < limit; index += 1) incumbents.push(await authenticate(registration.bootstrap));

  // The relay loses its leg and another relay takes the freed slot before it returns.
  opened[0]!.destroy();
  await waitFor(() => laneCounts(broker).activeConnections === limit - 1, "the relay's slot freed");
  const filler = await authenticate(registration.bootstrap);
  incumbents.push(filler);
  assert.equal(laneCounts(broker).activeConnections, limit);
  allowRecoveryDial.resolve(undefined);

  // Held saturated for twice the failure budget: each attempt is answered "capacity", never counted.
  await waitFor(() => opened.length >= 1 + 2 * budget, "capacity-refused attempts past the budget", 6000);
  assert.equal(recovering.isClosed, false, "a live registration's relay keeps recovering");
  assert.equal(recovering.recoveries, 0);
  // A request made while saturated waits only its own bounded time, and nothing runs.
  client.send({ jsonrpc: "2.0", id: "saturated", method: "tools/call", params: { name: "SubtasksStart" } });
  assert.match((await client.response("saturated")).result.content[0].text, /not sent and nothing ran/);
  assert.equal(endpoint.calls.length, 0);
  for (const incumbent of incumbents) assert.equal(incumbent.closed, false, "no incumbent is evicted");

  // One slot frees: the original stdio session's next fresh call succeeds.
  filler.socket.destroy();
  await waitFor(() => recovering.connected, "recovered into the freed slot", 6000);
  assert.equal(recovering.recoveries, 1);
  client.send({ jsonrpc: "2.0", id: "fresh", method: "tools/call", params: { name: "SubtasksStart" } });
  assert.deepEqual((await client.response("fresh")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  assert.equal(endpoint.calls.length, 1, "only the fresh call ran; the saturated one was never replayed");
  for (const incumbent of incumbents.slice(0, -1)) assert.equal(incumbent.closed, false);

  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
});

test("#911: a capacity frame is retryable only on a continuity open; on a legacy Claude or Codex open it is a protocol error", async () => {
  const capacity = `{"version":1,"type":"native_mcp_capacity"}\n`;
  const server = await scriptedServer((socket) => socket.once("data", () => socket.end(capacity)));
  const base: NativeMcpBootstrap = { ...continuityBootstrapSample(), socketPath: server.address };
  assert.deepEqual(await openNativeMcpBrokerLane({ ...base, claudeContinuity: true }), { ok: false, reason: "capacity" });
  assert.deepEqual(await openNativeMcpBrokerLane(base), { ok: false, reason: "protocol" }, "legacy Claude");
  assert.deepEqual(await openNativeMcpBrokerLane({ ...base, backend: "codex" }), { ok: false, reason: "protocol" }, "legacy Codex");
  assert.deepEqual(await openNativeMcpBrokerLane({ ...base, backend: "codex", codexContinuity: true }), { ok: false, reason: "capacity" }, "Codex continuity");
  await server.close();
});

test("#911: after release a recovery burst ends dormant, never terminal, with no follower attempts until a fresh request", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const dial = recordingConnect();
  const client = new StdioClient();
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, {
    connect: dial.connect,
    recovery: { initialDelayMs: 10, maxDelayMs: 20, maxConsecutiveFailures: 3, sendWaitMs: 2000 },
  });
  const { lane } = await relay.started;
  const recovering = lane as NativeMcpRecoveringLane;
  await client.initialize();
  await waitFor(() => recovering.connected, "the first leg is authenticated");
  registration.release();
  await waitFor(() => recovering.dormant, "the recovery burst is exhausted");
  assert.equal(lane.isClosed, false, "an ambiguous silent refusal is never terminal");
  assert.equal(dial.opened.length, 1 + 3, "exactly the bounded refused attempts");
  await settle(150);
  assert.equal(dial.opened.length, 4, "no follower attempt while dormant");
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksStart" } });
  assert.match((await client.response(1)).result.content[0].text, /not sent and nothing ran/);
  assert.equal(dial.opened.length, 4 + 3, "the fresh request started exactly one more bounded burst");
  assert.equal(recovering.dormant, true);
  await settle(150);
  assert.equal(dial.opened.length, 7, "and no follower attempt after it");
  assert.equal(endpoint.calls.length, 0);
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  assert.equal(laneCounts(broker).activeConnections, 0);
});

test("#911: session end cancels a recovery attempt in progress and answers a waiting request as not sent", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint, { claudeContinuity: true });
  const opened: net.Socket[] = [];
  // The first dial reaches the broker; every later one stalls before connecting.
  const connect = (address: string): net.Socket => {
    const socket = opened.length === 0 ? net.createConnection({ path: address }) : new net.Socket();
    opened.push(socket);
    sockets.add(socket);
    return socket;
  };
  const client = new StdioClient();
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, { connect, recovery: { ...FAST_RECOVERY, initialDelayMs: 5 } });
  const { lane } = await relay.started;
  await client.initialize();
  await waitFor(() => (lane as NativeMcpRecoveringLane).connected, "the first leg is authenticated");
  opened[0]!.destroy();
  await waitFor(() => opened.length === 2, "a recovery attempt is in progress");
  let settledValue: unknown;
  const waiting = (lane as NativeMcpRecoveringLane)
    .callTool({ name: "SubtasksStart", arguments: {}, signal: new AbortController().signal })
    .then((value) => { settledValue = value; });
  await settle();
  assert.equal(settledValue, undefined, "the request waits");
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  await waiting;
  assert.match(JSON.stringify(settledValue), /not sent and nothing ran/);
  assert.equal(opened[1]!.destroyed, true, "the in-progress attempt was abandoned");
  await settle(100);
  assert.equal(opened.length, 2, "no attempt after disposal");
  assert.equal(endpoint.calls.length, 0);
});

test("#911: an untrusted endpoint is rechecked at the capped backoff without dormancy; only a first protocol failure is terminal", async () => {
  const attempts: number[] = [];
  const untrusted = new NativeMcpRecoveringLane(undefined, async () => {
    attempts.push(Date.now());
    return { ok: false, reason: "unprotected" };
  }, { initialDelayMs: 10, maxDelayMs: 40, maxConsecutiveFailures: 2, sendWaitMs: 50 });
  await waitFor(() => attempts.length >= 6, "rechecks continue past the failure budget");
  assert.equal(untrusted.isClosed, false);
  assert.equal(untrusted.dormant, false);
  assert.equal(untrusted.startupFailure, undefined, "an untrusted first attempt is not a startup failure");
  for (let index = 1; index < attempts.length; index += 1) {
    assert.ok(attempts[index]! - attempts[index - 1]! >= 8, "rechecks are paced by the backoff, never a spin");
  }
  untrusted.close();
  const seen = attempts.length;
  await settle(150);
  assert.equal(attempts.length, seen, "close cancels the recheck schedule");

  let protocolAttempts = 0;
  const violating = new NativeMcpRecoveringLane(undefined, async () => {
    protocolAttempts += 1;
    return { ok: false, reason: "protocol" };
  }, { initialDelayMs: 10, maxDelayMs: 40 });
  await violating.closed;
  assert.equal(violating.startupFailure, "protocol");
  await settle(60);
  assert.equal(protocolAttempts, 1);
});

test("#911: a legacy Claude relay still never reconnects after losing its leg", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "claude", endpoint);
  const dial = recordingConnect();
  const client = new StdioClient();
  const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, { connect: dial.connect, recovery: FAST_RECOVERY });
  const { lane } = await relay.started;
  assert.equal(lane instanceof NativeMcpRecoveringLane, false);
  await client.initialize();
  dial.opened[0]!.destroy();
  await waitFor(() => lane.isClosed, "lane closed");
  await settle(150);
  assert.equal(dial.opened.length, 1, "no reconnect");
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksStart" } });
  assert.match((await client.response(1)).result.content[0].text, /not sent and nothing ran/);
  // And the broker still refuses any re-hello for the spent legacy registration.
  await expectRefused(broker.socketPath, encodeNativeMcpHello(registration.bootstrap), "legacy re-hello");
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: true });
  assert.equal(endpoint.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Codex continuity: an explicitly opted-in Codex registration gets the same
// non-consuming bootstrap and broker-leg recovery, keeps its concurrent bound
// and thread key, and has no lifetime admission budget. Dormant recovery
// (both providers): an exhausted burst stops retrying but stays resumable.

const THREAD_A = "019a0000-0000-7000-8000-00000000000a";
const THREAD_B = "019a0000-0000-7000-8000-00000000000b";

function codexCallFrame(seq: number, threadId: string): string {
  return encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq, op: "call", name: "SubtasksStart", arguments: {}, threadId });
}

test("Codex continuity: the field is canonical, last, Codex-only, and absent from every legacy record", () => {
  const legacy: NativeMcpBootstrap = { ...continuityBootstrapSample(), backend: "codex" };
  const legacyEncoded = encodeNativeMcpBootstrap(legacy);
  assert.equal(legacyEncoded.includes("Continuity"), false, "a legacy Codex record keeps its exact bytes");
  const continuity: NativeMcpBootstrap = { ...legacy, codexContinuity: true };
  const encoded = encodeNativeMcpBootstrap(continuity);
  assert.equal(encoded, `${legacyEncoded.slice(0, -2)},"codexContinuity":true}\n`, "the optional key is canonical and last");
  assert.deepEqual(decodeNativeMcpBootstrap(encoded), continuity);
  assert.equal(encodeNativeMcpHello(continuity), encodeNativeMcpHello(legacy), "the hello is unchanged");

  const { codexContinuity: _flag, ...withoutFlag } = JSON.parse(encoded);
  const variants = [
    JSON.stringify({ ...withoutFlag, codexContinuity: false }) + "\n",
    JSON.stringify({ ...withoutFlag, codexContinuity: "true" }) + "\n",
    JSON.stringify({ ...withoutFlag, codexContinuity: null }) + "\n",
    JSON.stringify({ codexContinuity: true, ...withoutFlag }) + "\n", // reordered
    JSON.stringify({ ...withoutFlag, backend: "claude", codexContinuity: true }) + "\n", // Claude never carries it
    JSON.stringify({ ...withoutFlag, claudeContinuity: true }) + "\n", // nor Codex the Claude field
    JSON.stringify({ ...withoutFlag, codexContinuity: true, claudeContinuity: true }) + "\n",
  ];
  for (const variant of variants) assert.equal(decodeNativeMcpBootstrap(variant), undefined, variant);
  assert.throws(() => encodeNativeMcpBootstrap({ ...legacy, backend: "claude", codexContinuity: true }), TypeError);
});

test("Codex continuity: an explicit Codex-only registration option; absence keeps the legacy bootstrap", async () => {
  const broker = await makeBroker();
  const legacy = broker.registerNativeMcpSource(INSTANCE_A, "codex", new RecordingEndpoint());
  assert.equal("codexContinuity" in legacy.bootstrap, false);
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_B, "claude", new RecordingEndpoint(), { codexContinuity: true }),
    /only for a codex source/);
  assert.throws(() => broker.registerNativeMcpSource(INSTANCE_B, "codex", new RecordingEndpoint(), { codexContinuity: true, claudeContinuity: true }),
    /only for a claude source/);
  for (const malformed of [{ codexContinuity: false }, { codexContinuity: "true" }, { codexContinuity: 1 }]) {
    assert.throws(() => broker.registerNativeMcpSource(INSTANCE_B, "codex", new RecordingEndpoint(), malformed as never),
      /options are malformed/, JSON.stringify(malformed));
  }
  assert.equal(laneCounts(broker).sources, 1, "a refused registration leaves no record");
  const opted = broker.registerNativeMcpSource(INSTANCE_B, "codex", new RecordingEndpoint(), { codexContinuity: true });
  assert.equal(opted.bootstrap.codexContinuity, true);
  assert.equal("claudeContinuity" in opted.bootstrap, false);
  assert.deepEqual(decodeNativeMcpBootstrap(encodeNativeMcpBootstrap(opted.bootstrap)), opted.bootstrap);
});

test("Codex continuity: the concurrent bound and thread key stay, no live relay is evicted, and there is no lifetime admission budget", async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const { bootstrap } = registration;
  const limit = brokerTest.nativeMcpCodexConnectionLimit;
  const budget = brokerTest.nativeMcpCodexAdmissionLimit;

  const first = await authenticate(bootstrap);
  endpoint.hold = true;
  first.write(codexCallFrame(1, THREAD_A));
  await waitFor(() => endpoint.calls.length === 1, "first call delivered");
  assert.equal(endpoint.calls[0]!.threadId, THREAD_A, "the thread matching key reaches the owner unchanged");
  const others: RawClient[] = [];
  for (let index = 1; index < limit; index += 1) others.push(await authenticate(bootstrap));
  assert.equal(laneCounts(broker).activeConnections, limit);
  const saturated = await rawConnect(broker.socketPath);
  saturated.write(encodeNativeMcpHello(bootstrap));
  await waitFor(() => saturated.closed, "a hello beyond the concurrent bound is closed");
  assert.deepEqual(saturated.frames, [{ version: 1, type: "native_mcp_capacity" }], "one capacity frame, never ready");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { token: "c".repeat(64) }), "wrong token at the bound");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { generation: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" }), "stale generation at the bound");
  await expectRefused(broker.socketPath, helloLine(bootstrap, { backend: "claude" }), "backend mismatch at the bound");
  assert.equal(first.closed, false, "the incumbent is never evicted");
  assert.equal(endpoint.calls[0]!.signal.aborted, false, "nor is its in-flight work disturbed");

  // Far more sequential admissions than a legacy Codex lane's lifetime budget.
  others[0]!.socket.destroy();
  await waitFor(() => laneCounts(broker).activeConnections === limit - 1, "slot freed");
  for (let cycle = 0; cycle <= budget; cycle += 1) {
    const later = await authenticate(bootstrap);
    later.socket.destroy();
    await waitFor(() => laneCounts(broker).activeConnections === limit - 1, `later connection ${cycle} closed`);
  }
  endpoint.hold = false;
  const last = await authenticate(bootstrap);
  last.write(codexCallFrame(1, THREAD_B));
  await waitFor(() => last.response(1) !== undefined, "a connection past the legacy budget is served");
  assert.equal(endpoint.calls[1]!.threadId, THREAD_B);
  assert.equal(first.closed, false);

  registration.release();
  await waitFor(() => first.closed && last.closed && others.slice(1).every((other) => other.closed), "release closes every connection");
  await expectRefused(broker.socketPath, encodeNativeMcpHello(bootstrap), "hello after release");
  assert.equal(laneCounts(broker).activeConnections, 0);
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "late" }] });
  await settle();
  assert.equal(endpoint.calls.length, 2, "nothing replayed");
});

test("Codex legacy: a non-opted Codex lane keeps its silent concurrent bound and its lifetime admission budget", async () => {
  const broker = await makeBroker();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", new RecordingEndpoint());
  const { bootstrap } = registration;
  const limit = brokerTest.nativeMcpCodexConnectionLimit;
  const budget = brokerTest.nativeMcpCodexAdmissionLimit;
  const open: RawClient[] = [];
  for (let index = 0; index < limit; index += 1) open.push(await authenticate(bootstrap));
  await expectRefused(broker.socketPath, encodeNativeMcpHello(bootstrap), "legacy Codex at its concurrent bound (no capacity frame)");
  for (const client of open) client.socket.destroy();
  await waitFor(() => laneCounts(broker).activeConnections === 0, "all closed");
  for (let cycle = limit; cycle < budget; cycle += 1) {
    const later = await authenticate(bootstrap);
    later.socket.destroy();
    await waitFor(() => laneCounts(broker).activeConnections === 0, `legacy connection ${cycle} closed`);
  }
  await expectRefused(broker.socketPath, encodeNativeMcpHello(bootstrap), "legacy Codex past its lifetime budget");
  registration.release();
});

test("Codex continuity: relays reread one protected bootstrap, a lost leg recovers without replay, and only the thread key crosses", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const file = writeBootstrapFile(registration.bootstrap);
  for (let read = 0; read < 3; read += 1) {
    assert.deepEqual(readNativeMcpBootstrapFile(file), { ok: true, bootstrap: registration.bootstrap }, `repeat read ${read + 1}`);
  }
  assert.equal(fs.existsSync(file), true, "a Codex continuity bootstrap is never consumed");
  const codexCall = (client: StdioClient, id: string, threadId: string): void => client.send({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "SubtasksStart", arguments: {}, _meta: { threadId, sessionId: "s", "claudecode/toolUseId": "toolu_x" } },
  });

  // Two per-thread relays from the same configuration, concurrently.
  const dial = recordingConnect();
  const clientA = new StdioClient();
  const clientB = new StdioClient();
  const relayA = startRelay(file, clientA, {}, { connect: dial.connect, recovery: FAST_RECOVERY });
  const relayB = startRelay(file, clientB, {}, { recovery: FAST_RECOVERY });
  const { lane } = await relayA.started;
  const { lane: laneB } = await relayB.started;
  assert.ok(lane instanceof NativeMcpRecoveringLane);
  assert.ok(laneB instanceof NativeMcpRecoveringLane);
  await clientA.initialize();
  await clientB.initialize();
  codexCall(clientA, "a1", THREAD_A);
  assert.deepEqual((await clientA.response("a1")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  codexCall(clientB, "b1", THREAD_B);
  assert.deepEqual((await clientB.response("b1")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });

  // Relay A's leg dies with a call possibly sent: it is answered unknown, never re-sent.
  endpoint.hold = true;
  codexCall(clientA, "lost", THREAD_A);
  await waitFor(() => endpoint.calls.length === 3, "lost call delivered");
  dial.opened[0]!.destroy();
  const lost = await clientA.response("lost");
  assert.equal(lost.error.code, NATIVE_MCP_ERROR.internalError);
  assert.match(lost.error.message, /not retried and its effects are unknown/);
  await waitFor(() => lane.recoveries === 1 && lane.connected, "a fresh connection under the same registration");
  assert.equal(laneB.recoveries, 0, "the other thread's relay is undisturbed");
  endpoint.hold = false;
  codexCall(clientA, "next", THREAD_A);
  assert.deepEqual((await clientA.response("next")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });

  // A replacement relay process rereads the same bootstrap after another exits.
  clientB.input.end();
  assert.deepEqual(await relayB.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  const clientC = new StdioClient();
  const relayC = startRelay(file, clientC, {}, { recovery: FAST_RECOVERY });
  await relayC.started;
  await clientC.initialize();
  codexCall(clientC, "c1", THREAD_B);
  assert.deepEqual((await clientC.response("c1")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });

  assert.deepEqual(endpoint.calls.map((call) => call.threadId), [THREAD_A, THREAD_B, THREAD_A, THREAD_A, THREAD_B], "the lost call was never replayed");
  for (const call of endpoint.calls) assert.deepEqual(Object.keys(call).sort(), ["arguments", "name", "signal", "threadId"], "only the thread key crosses");
  endpoint.held[0]!.resolve({ content: [{ type: "text", text: "late" }] });
  await settle();
  assert.equal(clientA.frames.filter((frame) => frame.id === "lost").length, 1, "a late owner result never reaches the client");

  clientA.input.end();
  clientC.input.end();
  for (const relay of [relayA, relayC]) {
    assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  }
  await waitFor(() => laneCounts(broker).activeConnections === 0, "every relay lane closed");
  assert.equal(fs.existsSync(file), true, "the owner's cleanup, not a relay, removes the bootstrap");
});

test("Codex legacy: a non-opted Codex relay still consumes its bootstrap once and never reconnects", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint);
  const file = writeBootstrapFile(registration.bootstrap);
  const dial = recordingConnect();
  const client = new StdioClient();
  const relay = startRelay(file, client, {}, { connect: dial.connect, recovery: FAST_RECOVERY });
  const { lane } = await relay.started;
  assert.equal(lane instanceof NativeMcpRecoveringLane, false);
  assert.equal(fs.existsSync(file), false, "the legacy bootstrap is consumed");
  await client.initialize();
  dial.opened[0]!.destroy();
  await waitFor(() => lane.isClosed, "lane closed");
  await settle(150);
  assert.equal(dial.opened.length, 1, "no reconnect");
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "SubtasksStart", _meta: { threadId: THREAD_A } } });
  assert.match((await client.response(1)).result.content[0].text, /not sent and nothing ran/);
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: true });
  assert.equal(endpoint.calls.length, 0);
});

/** Dials the broker, or (while `blocked`) a path nothing listens on, so a leg is unreachable on demand. */
function blockableConnect(): { readonly connect: (address: string) => net.Socket; readonly opened: net.Socket[]; blocked: boolean } {
  const unreachable = path.join(makeProtectedScratch(".prg-mcp-gone-"), "gone.sock");
  const state = {
    opened: [] as net.Socket[],
    blocked: false,
    connect: (address: string): net.Socket => {
      const socket = net.createConnection({ path: state.blocked ? unreachable : address });
      socket.on("error", () => undefined);
      state.opened.push(socket);
      sockets.add(socket);
      return socket;
    },
  };
  return state;
}

for (const backend of ["claude", "codex"] as const) {
  const optIn = backend === "claude" ? { claudeContinuity: true as const } : { codexContinuity: true as const };
  const meta = (key: string): Json => backend === "claude" ? { "claudecode/toolUseId": `toolu_${key}` } : { threadId: THREAD_A };

  test(`dormant recovery (${backend}): an exhausted burst stops retrying, keeps stdio alive, and a fresh request restarts one bounded burst without replay`, posixBootstrap, async () => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint, optIn);
    const dial = blockableConnect();
    const budget = 3;
    const client = new StdioClient();
    const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, {
      connect: dial.connect,
      recovery: { initialDelayMs: 20, maxDelayMs: 40, maxConsecutiveFailures: budget, sendWaitMs: 2000 },
    });
    const { lane } = await relay.started;
    const recovering = lane as NativeMcpRecoveringLane;
    assert.ok(recovering instanceof NativeMcpRecoveringLane);
    await client.initialize();

    // A call possibly sent on the leg that then dies, while the broker becomes unreachable.
    endpoint.hold = true;
    client.send({ jsonrpc: "2.0", id: "lost", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("lost") } });
    await waitFor(() => endpoint.calls.length === 1, "delivered");
    dial.blocked = true;
    dial.opened[0]!.destroy();
    assert.match((await client.response("lost")).error.message, /not retried and its effects are unknown/);
    await waitFor(() => recovering.dormant, "the recovery burst is exhausted");
    assert.equal(dial.opened.length, 1 + budget, "exactly one bounded burst");
    assert.equal(recovering.isClosed, false, "exhaustion is not terminal");
    await settle(200);
    assert.equal(dial.opened.length, 1 + budget, "no background retry churn while dormant");

    // A fresh request while still unreachable: one more bounded burst, then "not sent".
    client.send({ jsonrpc: "2.0", id: "down", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("down") } });
    assert.match((await client.response("down")).result.content[0].text, /not sent and nothing ran/);
    assert.equal(dial.opened.length, 1 + 2 * budget);
    assert.equal(recovering.dormant, true);
    await settle(200);
    assert.equal(dial.opened.length, 1 + 2 * budget, "dormant again, still no churn");

    // Reachable again: the next fresh request restarts the burst and is sent once on the new leg.
    dial.blocked = false;
    endpoint.hold = false;
    client.send({ jsonrpc: "2.0", id: "fresh", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("fresh") } });
    assert.deepEqual((await client.response("fresh")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
    assert.equal(dial.opened.length, 1 + 2 * budget + 1, "the fresh burst's first attempt connected at once");
    assert.equal(recovering.recoveries, 1);
    assert.equal(recovering.dormant, false);
    assert.equal(endpoint.calls.length, 2, "only the lost and the fresh call ever reached the owner");
    if (backend === "claude") {
      assert.deepEqual(endpoint.calls.map((call) => call.toolUseId), ["toolu_lost", "toolu_fresh"]);
    } else {
      assert.deepEqual(endpoint.calls.map((call) => call.threadId), [THREAD_A, THREAD_A]);
    }
    endpoint.held[0]!.resolve({ content: [{ type: "text", text: "late" }] });
    await settle();
    assert.equal(client.frames.filter((frame) => frame.id === "lost").length, 1, "a late owner result never reaches the client");

    client.input.end();
    assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
    await waitFor(() => laneCounts(broker).activeConnections === 0, "lane closed with the session");
  });

  test(`first-open failure (${backend}): a recoverable one keeps the opted-in stdio server alive; legacy and protocol failures still end it`, posixBootstrap, async () => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint, optIn);
    const dial = blockableConnect();
    dial.blocked = true;
    const client = new StdioClient();
    const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, {
      connect: dial.connect,
      recovery: { initialDelayMs: 20, maxDelayMs: 40, maxConsecutiveFailures: 2, sendWaitMs: 2000 },
    });
    const { lane } = await relay.started;
    const recovering = lane as NativeMcpRecoveringLane;
    assert.ok(recovering instanceof NativeMcpRecoveringLane, "the relay started with no active connection");
    assert.equal(recovering.connected, false);
    await client.initialize();
    await waitFor(() => recovering.dormant, "the initial burst is exhausted");
    assert.equal(dial.opened.length, 2, "the first open is the first attempt of the first bounded burst");
    dial.blocked = false;
    client.send({ jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("call") } });
    assert.deepEqual((await client.response("call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
    assert.equal(recovering.recoveries, 1);
    assert.equal(endpoint.calls.length, 1);
    client.input.end();
    assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });

    // A legacy bootstrap of the same family keeps its startup failure.
    const legacy = broker.registerNativeMcpSource(INSTANCE_B, backend, new RecordingEndpoint());
    dial.blocked = true;
    assert.deepEqual(await runNativeMcpRelay({
      argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, writeBootstrapFile(legacy.bootstrap)],
      env: {}, input: new PassThrough(), output: new PassThrough(), connect: dial.connect,
    }), { status: "unreachable" });

    // A protocol violation on an opted-in first open still fails closed.
    const server = await scriptedServer((socket) => socket.once("data", () => socket.end(`{"version":1,"type":"nope"}\n`)));
    const scripted: NativeMcpBootstrap = { ...registration.bootstrap, socketPath: server.address };
    assert.deepEqual(await runNativeMcpRelay({
      argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, writeBootstrapFile(scripted)],
      env: {}, input: new PassThrough(), output: new PassThrough(),
    }), { status: "protocol" });
    await server.close();
  });
}

/** A proxy in front of the broker that forwards the relay's bytes at once but withholds the broker's until released. */
async function holdingProxy(target: string): Promise<{ readonly address: string; readonly relayLines: () => Json[]; release(): void; close(): Promise<void> }> {
  const address = path.join(makeProtectedScratch(".prg-mcp-proxy-"), "p.sock");
  let relayText = "";
  let released = false;
  const held: Array<() => void> = [];
  const peers = new Set<net.Socket>();
  const server = net.createServer((downstream) => {
    peers.add(downstream);
    sockets.add(downstream);
    downstream.on("error", () => undefined);
    const upstream = net.createConnection({ path: target });
    peers.add(upstream);
    sockets.add(upstream);
    upstream.on("error", () => undefined);
    downstream.on("data", (chunk: Buffer) => { relayText += chunk.toString("utf8"); upstream.write(chunk); });
    upstream.on("data", (chunk: Buffer) => {
      if (released) downstream.write(chunk);
      else held.push(() => downstream.write(chunk));
    });
    upstream.on("close", () => downstream.destroy());
    downstream.on("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(address, resolve));
  return {
    address,
    relayLines: () => relayText.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line)),
    release: () => {
      released = true;
      for (const write of held.splice(0)) write();
    },
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const peer of peers) peer.destroy();
    }),
  };
}

for (const backend of ["claude", "codex"] as const) {
  const optIn = backend === "claude" ? { claudeContinuity: true as const } : { codexContinuity: true as const };
  const meta = (key: string): Json => backend === "claude" ? { "claudecode/toolUseId": `toolu_${key}` } : { threadId: THREAD_A };
  const ran = { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false };

  test(`absent socket leaf (${backend}): failed discovery recovers on the same stdio without another request; legacy still refuses`, posixBootstrap, async () => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint, optIn);
    const socketPath = registration.bootstrap.socketPath;
    const away = `${socketPath}.away`;
    const file = writeBootstrapFile(registration.bootstrap);
    fs.renameSync(socketPath, away);
    try {
      const dial = recordingConnect();
      const client = new StdioClient();
      const relay = startRelay(file, client, {}, {
        connect: dial.connect,
        recovery: { initialDelayMs: 20, maxDelayMs: 40, maxConsecutiveFailures: 3, sendWaitMs: 2000 },
      });
      const { lane } = await relay.started;
      const recovering = lane as NativeMcpRecoveringLane;
      assert.ok(recovering instanceof NativeMcpRecoveringLane, "the relay did not exit");
      await client.initialize();
      await waitFor(() => recovering.dormant, "the burst against the absent leaf is exhausted");
      assert.equal(dial.opened.length, 0, "nothing is dialed while the socket leaf is absent");
      assert.equal(recovering.isClosed, false);

      client.send({ jsonrpc: "2.0", id: "initial-list", method: "tools/list" });
      assert.equal((await client.response("initial-list")).error.code, NATIVE_MCP_ERROR.internalError);
      assert.equal(dial.opened.length, 0, "discovery did not dial a missing socket");
      fs.renameSync(away, socketPath);
      await waitFor(() => client.frames.some((frame) => frame.method === "notifications/tools/list_changed"),
        "broker recovery is announced without another client request");
      assert.equal(endpoint.listCalls.length, 0, "the failed discovery was not replayed");
      client.send({ jsonrpc: "2.0", id: "relist", method: "tools/list" });
      assert.deepEqual((await client.response("relist")).result.tools.map((tool: Json) => tool.name),
        TOOLS.map((tool) => tool.name));
      client.send({ jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("call") } });
      assert.deepEqual((await client.response("call")).result, ran);
      assert.equal(dial.opened.length, 1, "dialed only once the full endpoint check passed");
      assert.equal(endpoint.calls.length, 1);
      client.input.end();
      assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });

      // A legacy bootstrap of the same family: an absent leaf is still `unprotected`, with no dial.
      const legacy = broker.registerNativeMcpSource(INSTANCE_B, backend, new RecordingEndpoint());
      fs.renameSync(socketPath, away);
      const legacyDial = recordingConnect();
      assert.deepEqual(await runNativeMcpRelay({
        argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, writeBootstrapFile(legacy.bootstrap)],
        env: {}, input: new PassThrough(), output: new PassThrough(), connect: legacyDial.connect,
      }), { status: "unprotected" });
      assert.equal(legacyDial.opened.length, 0);
    } finally {
      if (fs.existsSync(away)) fs.renameSync(away, socketPath);
    }

    // An untrusted parent still ends a legacy relay of the same family on its first attempt, with no dial.
    const open = path.join(makeProtectedScratch(".prg-mcp-open-"), "shared");
    fs.mkdirSync(open, { mode: 0o755 });
    fs.chmodSync(open, 0o755);
    const untrustedDial = recordingConnect();
    const legacyUntrusted = broker.registerNativeMcpSource(INSTANCE_PI, backend, new RecordingEndpoint());
    const untrusted: NativeMcpBootstrap = { ...legacyUntrusted.bootstrap, socketPath: path.join(open, "s.sock") };
    assert.deepEqual(await runNativeMcpRelay({
      argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, writeBootstrapFile(untrusted)],
      env: {}, input: new PassThrough(), output: new PassThrough(), connect: untrustedDial.connect,
    }), { status: "unprotected" });
    assert.equal(untrustedDial.opened.length, 0);
  });

  test(`untrusted socket parent (${backend}): opted-in stdio survives with no dial, then recovers and announces rediscovery without a tool request`, posixBootstrap, async () => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint, optIn);
    // The actual broker socket, whose own parent directory is made temporarily non-private (0755), so the trust check refuses it.
    const transportDir = path.dirname(registration.bootstrap.socketPath);
    const file = writeBootstrapFile(registration.bootstrap);
    const dial = recordingConnect();
    const client = new StdioClient();
    const announcements = (): number => client.frames.filter((frame) => frame.method === "notifications/tools/list_changed").length;
    const listNames = async (id: string): Promise<string[]> => {
      client.send({ jsonrpc: "2.0", id, method: "tools/list" });
      return (await client.response(id)).result.tools.map((tool: Json) => tool.name);
    };
    fs.chmodSync(transportDir, 0o755);
    try {
      const relay = startRelay(file, client, {}, {
        connect: dial.connect,
        recovery: { initialDelayMs: 10, maxDelayMs: 40, maxConsecutiveFailures: 2, sendWaitMs: 150 },
      });
      // The same stdio initializes at once and advertises rediscovery.
      const init = await client.initialize();
      assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } });
      const { lane } = await relay.started;
      const recovering = lane as NativeMcpRecoveringLane;
      assert.ok(recovering instanceof NativeMcpRecoveringLane, "an untrusted first attempt does not end the relay");

      // Well past the failure budget at the capped delay: still rechecking, never dormant, nothing dialed.
      await settle(300);
      assert.equal(dial.opened.length, 0, "no dial (so no hello or token) while the path is untrusted");
      assert.equal(recovering.isClosed, false);
      assert.equal(recovering.startupFailure, undefined);
      assert.equal(recovering.dormant, false, "an untrusted endpoint is rechecked like capacity, not counted toward the burst");
      assert.equal(recovering.connected, false);

      // A request meanwhile waits only its bound and is answered "not sent"; it is never replayed.
      client.send({ jsonrpc: "2.0", id: "waiting", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("waiting") } });
      assert.match((await client.response("waiting")).result.content[0].text, /not sent and nothing ran/);
      assert.equal(dial.opened.length, 0);
      assert.equal(announcements(), 0);

      // Trust restored: recovery picks it up by itself and announces rediscovery.
      fs.chmodSync(transportDir, 0o700);
      await waitFor(() => announcements() === 1, "notifications/tools/list_changed after trust returns");
      assert.equal(recovering.connected, true);
      assert.equal(recovering.recoveries, 1);
      assert.equal(dial.opened.length, 1, "dialed only once the endpoint check passed");
      assert.equal(endpoint.calls.length + endpoint.listCalls.length, 0, "no tool request kicked recovery and nothing was replayed");
      assert.deepEqual(await listNames("list"), TOOLS.map((tool) => tool.name));
      assert.equal(endpoint.listCalls.length, 1);

      // Trust lost again while the leg drops: the leg is not redialed until trust returns, then announced again.
      fs.chmodSync(transportDir, 0o755);
      dial.opened[0]!.destroy();
      await waitFor(() => !recovering.connected, "the leg dropped");
      await settle(300);
      assert.equal(dial.opened.length, 1, "no redial while untrusted");
      assert.equal(recovering.dormant, false);
      fs.chmodSync(transportDir, 0o700);
      await waitFor(() => announcements() === 2, "a second rediscovery announcement");
      assert.equal(dial.opened.length, 2);
      assert.deepEqual(await listNames("relist"), TOOLS.map((tool) => tool.name));
      assert.equal(endpoint.calls.length, 0, "the waiting call never reached the owner");

      client.input.end();
      assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
    } finally {
      if (fs.existsSync(transportDir)) fs.chmodSync(transportDir, 0o700);
      if (!client.input.writableEnded) client.input.end();
    }
  });

  test(`late first ready (${backend}): failed discovery is announced without a second dial`, posixBootstrap, async (t) => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint, optIn);
    const proxy = await holdingProxy(registration.bootstrap.socketPath);
    const client = new StdioClient();
    t.after(() => {
      client.input.destroy();
      return proxy.close();
    });
    const dial = recordingConnect();
    const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, {
      connect: () => dial.connect(proxy.address),
      recovery: { ...FAST_RECOVERY, sendWaitMs: 100 },
    });
    await client.initialize();
    const { lane } = await relay.started;
    assert.ok(lane instanceof NativeMcpRecoveringLane);
    await waitFor(() => laneCounts(broker).activeConnections === 1, "first hello admitted, ready withheld");
    assert.equal(lane.connected, false);
    const announcements = () => client.frames.filter((frame) => frame.method === "notifications/tools/list_changed").length;
    client.send({ jsonrpc: "2.0", id: "early-list", method: "tools/list" });
    assert.equal((await client.response("early-list")).error.code, NATIVE_MCP_ERROR.internalError);
    assert.equal(announcements(), 0, "the pending handshake has not announced rediscovery");

    proxy.release();
    await waitFor(() => announcements() === 1, "first ready announces rediscovery before another client request");
    assert.equal(dial.opened.length, 1);
    assert.equal(lane.recoveries, 0, "a delayed first connection is not a redial");
    assert.equal(endpoint.listCalls.length, 0, "the failed list was not replayed");
    client.send({ jsonrpc: "2.0", id: "relist", method: "tools/list" });
    assert.deepEqual((await client.response("relist")).result.tools.map((tool: Json) => tool.name),
      TOOLS.map((tool) => tool.name));
    assert.equal(endpoint.listCalls.length, 1);
    assert.equal(announcements(), 1);
    client.input.end();
    assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  });

  test(`stalled ready (${backend}): opted-in stdio initializes while the broker withholds ready, and no tool request is sent before it`, posixBootstrap, async (t) => {
    const broker = await makeBroker();
    const endpoint = new RecordingEndpoint();
    const registration = broker.registerNativeMcpSource(INSTANCE_A, backend, endpoint, optIn);
    const proxy = await holdingProxy(registration.bootstrap.socketPath);
    const client = new StdioClient();
    // Teardown even when an assertion fails, so the listening proxy never outlives the test.
    t.after(() => {
      client.input.destroy();
      return proxy.close();
    });
    const relay = startRelay(writeBootstrapFile(registration.bootstrap), client, {}, {
      connect: () => {
        const socket = net.createConnection({ path: proxy.address });
        sockets.add(socket);
        return socket;
      },
      recovery: { ...FAST_RECOVERY, sendWaitMs: 5000 },
    });
    // initialize first: its bounded response wait fails fast if stdio were gated on the broker's ready.
    const initialized = await client.initialize();
    assert.equal(typeof initialized.result, "object", "initialize completes without waiting for the broker's ready");
    const { lane } = await relay.started;
    const recovering = lane as NativeMcpRecoveringLane;
    await waitFor(() => laneCounts(broker).activeConnections === 1, "the broker admitted the hello; its ready is withheld");
    assert.equal(recovering.connected, false);

    client.send({ jsonrpc: "2.0", id: "early", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("early") } });
    await waitFor(() => recovering.pendingCount === 1, "the request waits for an authenticated connection");
    await settle(100);
    assert.equal(endpoint.calls.length, 0, "nothing reached the owner before ready");
    assert.deepEqual(proxy.relayLines().map((line) => line.type), ["native_mcp_hello"], "only the hello crossed before ready");

    proxy.release();
    assert.deepEqual((await client.response("early")).result, ran, "sent once, after ready");
    assert.equal(recovering.recoveries, 0, "the first attempt is not a recovery");
    assert.equal(client.frames.some((frame) => frame.method === "notifications/tools/list_changed"), false,
      "a successful first connection without failed discovery needs no notification");
    client.send({ jsonrpc: "2.0", id: "fresh", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: meta("fresh") } });
    assert.deepEqual((await client.response("fresh")).result, ran);
    assert.equal(endpoint.calls.length, 2);
    assert.deepEqual(proxy.relayLines().map((line) => line.type), ["native_mcp_hello", "native_mcp_request", "native_mcp_request"]);

    client.input.end();
    assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  });
}

// ---------------------------------------------------------------------------
// #911: the Codex startup catalog across an unavailable first broker ready

/** The host's fixed metadata-only startup catalog in these cases; deliberately not the broker's own TOOLS answer. */
const STARTUP_TOOLS: NativeMcpToolDescriptor[] = [
  { name: "SubtasksStart", description: "fixed start metadata", inputSchema: { type: "object", properties: { task: { type: "string" } } } },
  { name: "SubtasksWatch", description: "fixed watch metadata", inputSchema: { type: "object" } },
];

function startupCatalogText(bootstrap: NativeMcpBootstrap, tools: NativeMcpToolDescriptor[] = STARTUP_TOOLS): string {
  return encodeNativeMcpStartupCatalog({
    version: 1, type: "native_mcp_startup_catalog", backend: "codex",
    instanceId: bootstrap.instanceId, generation: bootstrap.generation, tools,
  });
}

/** One private launch directory as launch preparation stages it: the fixed bootstrap name and, optionally, the catalog beside it. */
function writeLaunchFiles(
  bootstrap: NativeMcpBootstrap,
  /** `null`: no catalog file (an explicit `undefined` would take the default). */
  catalog: string | null = startupCatalogText(bootstrap),
  bootstrapName = NATIVE_MCP_BOOTSTRAP_FILE_NAME,
): { readonly bootstrapFile: string; readonly catalogFile: string } {
  const directory = makeProtectedScratch(".prg-mcp-launch-");
  const bootstrapFile = path.join(directory, bootstrapName);
  const catalogFile = path.join(directory, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
  fs.writeFileSync(bootstrapFile, encodeNativeMcpBootstrap(bootstrap), { mode: 0o600, flag: "wx" });
  if (catalog !== null) fs.writeFileSync(catalogFile, catalog, { mode: 0o600, flag: "wx" });
  return { bootstrapFile, catalogFile };
}

const startupNames = (frame: Json): string[] => frame.result.tools.map((tool: Json) => tool.name);

test("#911 Codex startup catalog: a held first ready keeps the same stdio session and authored metadata; exactly one call after ready, nothing replayed", posixBootstrap, async (t) => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const { bootstrapFile, catalogFile } = writeLaunchFiles(registration.bootstrap);
  const proxy = await holdingProxy(registration.bootstrap.socketPath);
  const client = new StdioClient();
  t.after(() => {
    client.input.destroy();
    return proxy.close();
  });
  const dial = recordingConnect();
  const relay = startRelay(bootstrapFile, client, {}, {
    connect: () => dial.connect(proxy.address),
    recovery: { ...FAST_RECOVERY, sendWaitMs: 100 },
  });
  await client.initialize();
  const { lane } = await relay.started;
  assert.ok(lane instanceof NativeMcpRecoveringLane);
  await waitFor(() => laneCounts(broker).activeConnections === 1, "the hello was admitted; its ready is withheld");

  // The first startup listing cannot acquire the broker: the fixed metadata answers it instead of -32603.
  client.send({ jsonrpc: "2.0", id: "startup-list", method: "tools/list" });
  const startup = await client.response("startup-list");
  assert.equal(startup.error, undefined, "no startup error that would make the client end this server");
  assert.deepEqual(startup.result.tools, STARTUP_TOOLS, "exactly the launch's authored metadata");
  assert.equal(lane.startupCatalogServed, true);
  assert.equal(endpoint.listCalls.length, 0, "the owner was never reached");
  assert.deepEqual(proxy.relayLines().map((line) => line.type), ["native_mcp_hello"], "no request crossed before ready");

  // A call before ready still waits for the authenticated broker and is answered "not sent"; it is never replayed.
  client.send({ jsonrpc: "2.0", id: "early-call", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: { threadId: THREAD_A } } });
  assert.match((await client.response("early-call")).result.content[0].text, /not sent and nothing ran/);
  assert.equal(endpoint.calls.length, 0);

  // The late ready arrives on the SAME first connection: no second dial, rediscovery announced, nothing replayed.
  proxy.release();
  await waitFor(() => lane.connected, "the late ready was adopted");
  await waitFor(() => client.frames.some((frame) => frame.method === "notifications/tools/list_changed"), "rediscovery announced");
  assert.equal(dial.opened.length, 1, "the same relay leg; no redial");
  assert.equal(lane.recoveries, 0);
  assert.equal(endpoint.listCalls.length + endpoint.calls.length, 0, "neither the listing nor the early call was replayed");

  // The client keeps its startup catalog and calls: exactly one call reaches the owner through the broker.
  client.send({ jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "SubtasksStart", arguments: { task: "x" }, _meta: { threadId: THREAD_A } } });
  assert.deepEqual((await client.response("call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  assert.equal(endpoint.calls.length, 1);
  assert.deepEqual(endpoint.calls[0]!.arguments, { task: "x" });
  assert.equal(endpoint.calls[0]!.threadId, THREAD_A);
  assert.deepEqual(proxy.relayLines().filter((line) => line.type === "native_mcp_request").map((line) => line.op), ["call"]);

  // Any later listing is the ordinary live path: the broker's own answer, never the startup catalog.
  client.send({ jsonrpc: "2.0", id: "relist", method: "tools/list" });
  assert.deepEqual(startupNames(await client.response("relist")), TOOLS.map((tool) => tool.name));
  assert.equal(endpoint.listCalls.length, 1);

  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  assert.equal(fs.existsSync(catalogFile), true, "the relay never consumes the catalog; the lease removes it");
  assert.equal(fs.existsSync(bootstrapFile), true);
});

test("#911 Codex startup catalog: after an offline answer the relay keeps capped rechecks until a live lane, with no dial while untrusted", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const { bootstrapFile } = writeLaunchFiles(registration.bootstrap);
  const dial = blockableConnect();
  dial.blocked = true;
  const client = new StdioClient();
  const relay = startRelay(bootstrapFile, client, {}, {
    connect: dial.connect,
    recovery: { initialDelayMs: 10, maxDelayMs: 40, maxConsecutiveFailures: 2, sendWaitMs: 2000 },
  });
  const { lane } = await relay.started;
  const recovering = lane as NativeMcpRecoveringLane;
  await client.initialize();
  await waitFor(() => recovering.dormant, "the first burst is exhausted before discovery");

  // The first listing restarts one burst, which also fails: the startup catalog answers, and rechecks continue.
  client.send({ jsonrpc: "2.0", id: "startup-list", method: "tools/list" });
  assert.deepEqual((await client.response("startup-list")).result.tools, STARTUP_TOOLS);
  const attemptsAtAnswer = dial.opened.length;
  await waitFor(() => dial.opened.length >= attemptsAtAnswer + 3, "capped rechecks keep running without a request");
  assert.equal(recovering.dormant, false, "an offline answer is still failed discovery: never dormant");

  dial.blocked = false;
  await waitFor(() => client.frames.some((frame) => frame.method === "notifications/tools/list_changed"), "recovered by itself");
  assert.equal(recovering.connected, true);
  const settledDials = dial.opened.length;
  await settle(150);
  assert.equal(dial.opened.length, settledDials, "rechecks stop once a live lane exists");
  client.send({ jsonrpc: "2.0", id: "call", method: "tools/call", params: { name: "SubtasksStart", arguments: {}, _meta: { threadId: THREAD_A } } });
  assert.deepEqual((await client.response("call")).result, { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false });
  assert.equal(endpoint.calls.length, 1);
  assert.equal(endpoint.listCalls.length, 0, "the startup listing was never replayed");
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
});

test("#911 Codex startup catalog: a reachable broker answers startup discovery itself, and a dispatched failure is never rewritten", posixBootstrap, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  let failNextList = true;
  endpoint.listTools = async (request) => {
    endpoint.listCalls.push(request);
    if (failNextList) {
      failNextList = false;
      throw new Error("owner discovery failed");
    }
    return TOOLS;
  };
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const { bootstrapFile } = writeLaunchFiles(registration.bootstrap);
  const client = new StdioClient();
  const relay = startRelay(bootstrapFile, client, {}, { recovery: FAST_RECOVERY });
  const { lane } = await relay.started;
  await client.initialize();
  await waitFor(() => (lane as NativeMcpRecoveringLane).connected, "the first ready arrived");
  client.send({ jsonrpc: "2.0", id: "startup-list", method: "tools/list" });
  assert.equal((await client.response("startup-list")).error.code, NATIVE_MCP_ERROR.internalError, "the owner's failure, as answered");
  assert.equal((lane as NativeMcpRecoveringLane).startupCatalogServed, false);
  client.send({ jsonrpc: "2.0", id: "list", method: "tools/list" });
  assert.deepEqual(startupNames(await client.response("list")), TOOLS.map((tool) => tool.name), "the broker's own catalog");
  assert.equal(endpoint.listCalls.length, 2, "each listing was sent once");
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
});

test("#911 Codex startup catalog: the reader refuses wrong roles, paths, records, bindings, and protection before trusting anything", posixBootstrap, async () => {
  const broker = await makeBroker();
  const codex = broker.registerNativeMcpSource(INSTANCE_A, "codex", new RecordingEndpoint(), { codexContinuity: true }).bootstrap;
  const legacyCodex = broker.registerNativeMcpSource(INSTANCE_B, "codex", new RecordingEndpoint()).bootstrap;
  const claude = broker.registerNativeMcpSource(INSTANCE_C, "claude", new RecordingEndpoint(), { claudeContinuity: true }).bootstrap;

  const good = writeLaunchFiles(codex);
  assert.deepEqual(readNativeMcpStartupCatalogFile(good.bootstrapFile, codex), { ok: true, tools: STARTUP_TOOLS });

  // Wrong role: only a Codex continuity bootstrap ever reads one.
  assert.deepEqual(readNativeMcpStartupCatalogFile(good.bootstrapFile, legacyCodex), { ok: false, reason: "not_applicable" });
  assert.deepEqual(readNativeMcpStartupCatalogFile(good.bootstrapFile, claude), { ok: false, reason: "not_applicable" });
  // Wrong path: only the launch directory's fixed bootstrap name.
  const renamed = writeLaunchFiles(codex, startupCatalogText(codex), "bootstrap.json");
  assert.deepEqual(readNativeMcpStartupCatalogFile(renamed.bootstrapFile, codex), { ok: false, reason: "not_applicable" });
  // Absent.
  const absent = writeLaunchFiles(codex, null);
  assert.deepEqual(readNativeMcpStartupCatalogFile(absent.bootstrapFile, codex), { ok: false, reason: "file_invalid" });
  // Another launch's (or generation's) catalog.
  const foreign = writeLaunchFiles(codex, startupCatalogText({ ...codex, generation: randomUUIDLike() }));
  assert.deepEqual(readNativeMcpStartupCatalogFile(foreign.bootstrapFile, codex), { ok: false, reason: "mismatch" });
  const otherRow = writeLaunchFiles(codex, startupCatalogText({ ...codex, instanceId: INSTANCE_B }));
  assert.deepEqual(readNativeMcpStartupCatalogFile(otherRow.bootstrapFile, codex), { ok: false, reason: "mismatch" });
  // Non-canonical, malformed, foreign-family, or empty records.
  const canonical = startupCatalogText(codex);
  for (const [label, text] of [
    ["whitespace", canonical.replace("{", "{ ")],
    ["no newline", canonical.slice(0, -1)],
    ["bom", `\ufeff${canonical}`],
    ["claude backend", canonical.replace('"backend":"codex"', '"backend":"claude"')],
    ["empty tools", startupCatalogText(codex).replace(/"tools":\[.*\]/u, '"tools":[]')],
    ["extra tool key", canonical.replace('"name":"SubtasksWatch"', '"name":"SubtasksWatch","annotations":{}')],
    ["token-bearing", canonical.replace('"tools"', `"token":"${"a".repeat(64)}","tools"`)],
  ] as const) {
    const files = writeLaunchFiles(codex, text);
    assert.deepEqual(readNativeMcpStartupCatalogFile(files.bootstrapFile, codex), { ok: false, reason: "record_invalid" }, label);
  }
  // Protection: a readable-by-others file, a symlink, and a hard-linked file.
  const loose = writeLaunchFiles(codex);
  fs.chmodSync(loose.catalogFile, 0o644);
  assert.deepEqual(readNativeMcpStartupCatalogFile(loose.bootstrapFile, codex), { ok: false, reason: "file_invalid" });
  const linked = writeLaunchFiles(codex, null);
  fs.symlinkSync(good.catalogFile, linked.catalogFile);
  assert.deepEqual(readNativeMcpStartupCatalogFile(linked.bootstrapFile, codex), { ok: false, reason: "file_invalid" });
  const hard = writeLaunchFiles(codex, null);
  fs.linkSync(good.catalogFile, hard.catalogFile);
  assert.deepEqual(readNativeMcpStartupCatalogFile(hard.bootstrapFile, codex), { ok: false, reason: "file_invalid" });
  fs.unlinkSync(hard.catalogFile);
  // A launch directory others can enter: refused before the file is looked up.
  const open = writeLaunchFiles(codex);
  fs.chmodSync(path.dirname(open.catalogFile), 0o755);
  assert.deepEqual(readNativeMcpStartupCatalogFile(open.bootstrapFile, codex), { ok: false, reason: "parent_invalid" });
  fs.chmodSync(path.dirname(open.catalogFile), 0o700);
  assert.equal(fs.readFileSync(good.catalogFile, "utf8"), canonical, "nothing was consumed or changed");
});

test("#911 Codex startup catalog: refused catalogs, Claude, and legacy relays keep the unchanged startup failure", posixBootstrap, async (t) => {
  const broker = await makeBroker();
  const proxies: Array<Awaited<ReturnType<typeof holdingProxy>>> = [];
  const clients: StdioClient[] = [];
  t.after(async () => {
    for (const client of clients) client.input.destroy();
    for (const proxy of proxies) await proxy.close();
  });
  const startupError = async (bootstrap: NativeMcpBootstrap, file: string): Promise<void> => {
    const proxy = await holdingProxy(bootstrap.socketPath);
    proxies.push(proxy);
    const client = new StdioClient();
    clients.push(client);
    const relay = startRelay(file, client, {}, {
      connect: () => recordingConnect().connect(proxy.address),
      recovery: { ...FAST_RECOVERY, sendWaitMs: 80 },
    });
    await client.initialize();
    const { lane } = await relay.started;
    client.send({ jsonrpc: "2.0", id: "startup-list", method: "tools/list" });
    assert.equal((await client.response("startup-list")).error.code, NATIVE_MCP_ERROR.internalError);
    if (lane instanceof NativeMcpRecoveringLane) assert.equal(lane.startupCatalogServed, false);
    client.input.end();
    await relay.outcome;
  };
  const codex = broker.registerNativeMcpSource(INSTANCE_A, "codex", new RecordingEndpoint(), { codexContinuity: true }).bootstrap;
  // A refused catalog: another generation's.
  await startupError(codex, writeLaunchFiles(codex, startupCatalogText({ ...codex, generation: randomUUIDLike() })).bootstrapFile);
  // No catalog at all.
  await startupError(codex, writeLaunchFiles(codex, null).bootstrapFile);
  // A Claude continuity relay beside a Codex-shaped catalog for its own ids: never read.
  const claude = broker.registerNativeMcpSource(INSTANCE_B, "claude", new RecordingEndpoint(), { claudeContinuity: true }).bootstrap;
  await startupError(claude, writeLaunchFiles(claude, startupCatalogText(claude)).bootstrapFile);

  // A legacy Codex relay still ends on its failed first open, catalog or not.
  const legacy = broker.registerNativeMcpSource(INSTANCE_C, "codex", new RecordingEndpoint()).bootstrap;
  const legacyDial = blockableConnect();
  legacyDial.blocked = true;
  assert.deepEqual(await runNativeMcpRelay({
    argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, writeLaunchFiles(legacy, startupCatalogText(legacy)).bootstrapFile],
    env: {}, input: new PassThrough(), output: new PassThrough(), connect: legacyDial.connect,
  }), { status: "unreachable" });

  // A first-attempt protocol violation still ends a catalog-bearing Codex relay.
  const server = await scriptedServer((socket) => socket.once("data", () => socket.end(`{"version":1,"type":"nope"}\n`)));
  const scripted: NativeMcpBootstrap = { ...codex, socketPath: server.address };
  assert.deepEqual(await runNativeMcpRelay({
    argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, writeLaunchFiles(scripted).bootstrapFile],
    env: {}, input: new PassThrough(), output: new PassThrough(),
  }), { status: "protocol" });
  await server.close();
});

function keepMockRecoveryTestAlive(t: TestContext): void {
  // Unlike the real relay, the in-memory lane has no stdio handle keeping the
  // loop alive while it waits on its intentionally unref'ed request timer.
  const keepAlive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(keepAlive));
}

test("#911 Codex startup catalog: the lane falls back only for the first unsent listing — never a cancelled, busy, closed, or later one", { timeout: 5_000 }, async (t) => {
  keepMockRecoveryTestAlive(t);
  const pending = (): Promise<NativeMcpLaneOpenResult> => new Promise(() => undefined);
  const timings: NativeMcpRecoveryTimings = { initialDelayMs: 10, maxDelayMs: 20, maxConsecutiveFailures: 2, sendWaitMs: 40 };
  const startup = { startupCatalog: STARTUP_TOOLS };
  const listOnce = (lane: NativeMcpRecoveringLane, signal = new AbortController().signal) => lane.listTools({ signal });

  // Cancelled first listing: rejected; and the claim is spent, so a later one also fails.
  const cancelled = new NativeMcpRecoveringLane(undefined, pending, timings, startup);
  const controller = new AbortController();
  const first = listOnce(cancelled, controller.signal);
  controller.abort();
  await assert.rejects(first);
  await assert.rejects(listOnce(cancelled), "only the first listing may fall back");
  assert.equal(cancelled.startupCatalogServed, false);
  cancelled.close();

  // Busy: the first listing finds the per-connection waiting bound full.
  const busy = new NativeMcpRecoveringLane(undefined, pending, { ...timings, sendWaitMs: 5000 }, startup);
  const waitingCalls = Array.from({ length: MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION }, () =>
    busy.callTool({ name: "SubtasksStart", arguments: {}, signal: new AbortController().signal }));
  await assert.rejects(listOnce(busy));
  assert.equal(busy.startupCatalogServed, false);
  busy.close();
  for (const result of await Promise.all(waitingCalls)) assert.match(String((result as Json).content[0].text), /not sent and nothing ran/);

  // A first-attempt protocol failure closes the lane: no fallback.
  const protocol = new NativeMcpRecoveringLane(undefined, async () => ({ ok: false, reason: "protocol" }), timings, startup);
  await waitFor(() => protocol.isClosed, "protocol closed the lane");
  await assert.rejects(listOnce(protocol));
  assert.equal(protocol.startupFailure, "protocol");
  assert.equal(protocol.startupCatalogServed, false);

  // Without a catalog the first unsent listing fails exactly as before.
  const bare = new NativeMcpRecoveringLane(undefined, pending, timings);
  await assert.rejects(listOnce(bare));
  bare.close();

  // The first unsent listing: fresh copies of the catalog, then the claim is spent; calls never use it.
  const served = new NativeMcpRecoveringLane(undefined, pending, timings, startup);
  const answer = await listOnce(served);
  assert.deepEqual(answer, STARTUP_TOOLS);
  (answer[0] as { name: string }).name = "Mutated";
  assert.equal(served.startupCatalogServed, true);
  await assert.rejects(listOnce(served), "a second listing takes the ordinary path");
  const notSent = await served.callTool({ name: "SubtasksStart", arguments: {}, signal: new AbortController().signal });
  assert.match(String((notSent as Json).content[0].text), /not sent and nothing ran/);
  served.close();
  assert.equal(STARTUP_TOOLS[0]!.name, "SubtasksStart", "the caller's catalog is untouched");
});

function randomUUIDLike(): string {
  const hex = randomBytes(16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

test("#911 Codex startup catalog: a registration released before its first ready never yields the offline catalog", posixBootstrap, async (t) => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const { bootstrapFile } = writeLaunchFiles(registration.bootstrap);
  const proxy = await holdingProxy(registration.bootstrap.socketPath);
  const client = new StdioClient();
  t.after(() => {
    client.input.destroy();
    return proxy.close();
  });
  const relay = startRelay(bootstrapFile, client, {}, {
    connect: () => recordingConnect().connect(proxy.address),
    recovery: { initialDelayMs: 10, maxDelayMs: 20, maxConsecutiveFailures: 3, sendWaitMs: 150 },
  });
  await client.initialize();
  const { lane } = await relay.started;
  assert.ok(lane instanceof NativeMcpRecoveringLane);
  await waitFor(() => laneCounts(broker).activeConnections === 1, "the hello was admitted; its ready is withheld");
  // Revocation releases the registration: the broker closes the held hello and refuses every later one.
  registration.release();
  await waitFor(() => laneCounts(broker).activeConnections === 0, "the held connection was closed by the release");
  client.send({ jsonrpc: "2.0", id: "startup-list", method: "tools/list" });
  assert.equal((await client.response("startup-list")).error.code, NATIVE_MCP_ERROR.internalError, "the refusal stands");
  assert.equal(lane.startupCatalogServed, false);
  assert.equal(endpoint.listCalls.length + endpoint.calls.length, 0);
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
});

test("#911 Codex startup catalog: a catalog withdrawn after relay startup is re-verified away before it could answer", posixBootstrap, async (t) => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_A, "codex", endpoint, { codexContinuity: true });
  const { bootstrapFile, catalogFile } = writeLaunchFiles(registration.bootstrap);
  const proxy = await holdingProxy(registration.bootstrap.socketPath);
  const client = new StdioClient();
  t.after(() => {
    client.input.destroy();
    return proxy.close();
  });
  const relay = startRelay(bootstrapFile, client, {}, {
    connect: () => recordingConnect().connect(proxy.address),
    recovery: { ...FAST_RECOVERY, sendWaitMs: 100 },
  });
  await client.initialize();
  const { lane } = await relay.started;
  assert.ok(lane instanceof NativeMcpRecoveringLane);
  await waitFor(() => laneCounts(broker).activeConnections === 1, "held first ready");
  // The host's withdrawal at revocation (the lease removes the file).
  fs.unlinkSync(catalogFile);
  client.send({ jsonrpc: "2.0", id: "startup-list", method: "tools/list" });
  assert.equal((await client.response("startup-list")).error.code, NATIVE_MCP_ERROR.internalError);
  assert.equal(lane.startupCatalogServed, false);
  client.input.end();
  assert.deepEqual(await relay.outcome, { status: "ended", reason: "input_ended", laneClosedFirst: false });
});

test("#911 Codex startup catalog: refusal, protocol failure and withdrawal suppress fallback; connection capacity does not", { timeout: 5_000 }, async (t) => {
  keepMockRecoveryTestAlive(t);
  const timings: NativeMcpRecoveryTimings = { initialDelayMs: 5, maxDelayMs: 10, maxConsecutiveFailures: 2, sendWaitMs: 60 };
  const listOnce = (lane: NativeMcpRecoveringLane) => lane.listTools({ signal: new AbortController().signal });
  const pending = new Promise<NativeMcpLaneOpenResult>(() => undefined);
  /** Answers `first` once, then whatever `rest` gives (an endless pending handshake by default). */
  const sequence = (first: NativeMcpLaneOpenResult, rest: () => Promise<NativeMcpLaneOpenResult> = () => pending) => {
    let calls = 0;
    return async (): Promise<NativeMcpLaneOpenResult> => (calls++ === 0 ? first : rest());
  };

  {
    const reason = "refused" as const;
    // Persistent: every attempt answers it, including through the listing's wait and any dormancy.
    const persistent = new NativeMcpRecoveringLane(undefined, async () => ({ ok: false, reason }), timings, { startupCatalog: STARTUP_TOOLS });
    await assert.rejects(listOnce(persistent), `persistent ${reason}`);
    assert.equal(persistent.startupCatalogServed, false);
    persistent.close();
    // Once, then a held handshake: the earlier explicit answer still stands.
    const once = new NativeMcpRecoveringLane(undefined, sequence({ ok: false, reason }), timings, { startupCatalog: STARTUP_TOOLS });
    await settle(20);
    await assert.rejects(listOnce(once), `${reason} then held`);
    assert.equal(once.startupCatalogServed, false);
    once.close();
  }

  // A protocol answer on a later attempt (not the first, so the lane stays open) also suppresses it.
  const lateProtocol = new NativeMcpRecoveringLane(undefined,
    sequence({ ok: false, reason: "unreachable" }, async () => ({ ok: false, reason: "protocol" })), timings, { startupCatalog: STARTUP_TOOLS });
  await waitFor(() => lateProtocol.dormant, "the burst ended");
  assert.equal(lateProtocol.isClosed, false);
  await assert.rejects(listOnce(lateProtocol));
  assert.equal(lateProtocol.startupCatalogServed, false);
  lateProtocol.close();

  // Temporary unavailability (including authenticated connection capacity) still serves it.
  for (const reason of ["unreachable", "unprotected", "timeout", "capacity"] as const) {
    const unavailable = new NativeMcpRecoveringLane(undefined, async () => ({ ok: false, reason }), timings, { startupCatalog: STARTUP_TOOLS });
    assert.deepEqual(await listOnce(unavailable), STARTUP_TOOLS, reason);
    unavailable.close();
  }

  // The launch must still confirm the catalog right before it answers.
  for (const [label, confirm] of [["withdrawn", () => false], ["unreadable", () => { throw new Error("gone"); }]] as const) {
    const unconfirmed = new NativeMcpRecoveringLane(undefined, () => pending, timings,
      { startupCatalog: STARTUP_TOOLS, confirmStartupCatalog: confirm as () => boolean });
    await assert.rejects(listOnce(unconfirmed), label);
    assert.equal(unconfirmed.startupCatalogServed, false);
    unconfirmed.close();
  }
  let confirmations = 0;
  const confirmed = new NativeMcpRecoveringLane(undefined, () => pending, timings,
    { startupCatalog: STARTUP_TOOLS, confirmStartupCatalog: () => { confirmations += 1; return true; } });
  assert.deepEqual(await listOnce(confirmed), STARTUP_TOOLS);
  assert.equal(confirmations, 1, "confirmed once, immediately before answering");
  confirmed.close();
});
