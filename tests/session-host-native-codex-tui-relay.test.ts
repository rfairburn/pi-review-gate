/**
 * Owned Codex TUI relay acceptance (synthetic local sockets only).
 *
 * Everything here runs against a hand-built local fake upstream (a raw TCP
 * listener that speaks the backend side of the WebSocket handshake and frames)
 * and a raw fake TUI client that writes its own masked frames. No Codex binary,
 * provider, model, or real app-server is involved.
 *
 * What these tests prove: the relay only ever dials the owned backend cap; the
 * handshake is authenticated and refused at the HTTP layer; genuine bytes
 * (request line, headers, frame boundaries, client masks, fragmentation, large
 * frames, compressed/binary payloads) are forwarded unchanged with only `Host`
 * rewritten; the tap projects only the closed metadata union with no raw
 * payload, prompt, path, command, output, error message, or bearer leak; the
 * relay never originates an application-layer reply; generations are fenced;
 * tap detach, reconnect, consumer throws, and stop/settlement behave as
 * specified.
 *
 * What they do NOT prove: that a live Codex 0.169 TUI/backend pair works, that
 * the provider's real compression negotiation behaves as assumed, or that any
 * projected thread or turn is the row's ROOT. No root selection, session
 * adoption, or Main activation is implemented or claimed here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import type { OwnedCodexBackendReady, OwnedCodexTuiConnection } from "../src/session-host/native-codex-backend";
import {
  NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS,
  NativeCodexTuiRelayError,
  readNativeCodexBackendUserAgentVersion,
  startNativeCodexTuiRelay,
  type NativeCodexTuiRelayLease,
  type NativeCodexTuiRelayMetadataEvent,
  type NativeCodexTuiRelayReadiness,
} from "../src/session-host/native-codex-tui-relay";
import { createNativeCodexTuiRootFactsBinder } from "../src/session-host/native-codex-tui-root-facts";

/* ------------------------------------------------------------- sentinels */

const BEARER = "syntheticBearer0123456789abcdef";
const AUTH_ENV_NAME = "PI_REVIEW_GATE_OWNED_CODEX_RPC_TEST";
const PROMPT_SENTINEL = "SENTINEL-PROMPT-MUST-NOT-LEAK";
const CWD_SENTINEL = "/home/operator/SENTINEL-CWD";
const NAME_SENTINEL = "SENTINEL-THREAD-NAME";
const COMMAND_SENTINEL = "echo SENTINEL-COMMAND";
const OPTION_SENTINEL = "SENTINEL-OPTION";
const ANSWER_SENTINEL = "SENTINEL-ANSWER";
const OUTPUT_SENTINEL = "SENTINEL-OUTPUT-TEXT";
const ERROR_MESSAGE_SENTINEL = "SENTINEL-ERROR-MESSAGE";
const ROLLOUT_SENTINEL = "/rollouts/SENTINEL-ROLLOUT.jsonl";

const WS_GUIDE = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SAMPLE_KEY = "dGhlIHNhbXBsZSBub25jZQ==";

/* --------------------------------------------------------------- helpers */

function acceptKey(secWebSocketKey: string): string {
  return createHash("sha1").update(`${secWebSocketKey}${WS_GUIDE}`, "utf8").digest("base64");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, message: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${message}`);
    await sleep(5);
  }
}

async function bounded<T>(promise: Promise<T>, message: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${message}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function expectPending(promise: Promise<unknown>, ms = 60): Promise<void> {
  const pending = Symbol("pending");
  const outcome = await Promise.race([
    promise.then(() => "settled" as const, () => "rejected" as const),
    new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), ms)),
  ]);
  assert.equal(outcome, pending);
}

function xorMask(payload: Buffer, maskKey: Buffer): Buffer {
  const out = Buffer.from(payload);
  for (let index = 0; index < out.length; index += 1) out[index] ^= maskKey[index & 0x03];
  return out;
}

interface FrameOptions {
  readonly fin?: boolean;
  readonly rsv1?: boolean;
  readonly maskKey?: Buffer | null;
  readonly lengthForm?: "auto" | "force64bit";
}

/** Build exactly the RFC6455 bytes a peer would put on the wire. */
function buildFrame(opcode: number, payload: Buffer, options: FrameOptions = {}): Buffer {
  const fin = options.fin ?? true;
  const rsv1 = options.rsv1 ?? false;
  const maskKey = options.maskKey ?? null;
  const force64 = options.lengthForm === "force64bit";
  const length = payload.length;

  let lengthBytes: number[];
  if (!force64 && length < 126) lengthBytes = [length];
  else if (!force64 && length < 65_536) lengthBytes = [126, (length >> 8) & 0xff, length & 0xff];
  else {
    lengthBytes = [127];
    for (let shift = 56; shift >= 0; shift -= 8) lengthBytes.push(Math.floor(length / 2 ** shift) & 0xff);
  }

  const first = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | opcode;
  const second = (maskKey === null ? 0 : 0x80) | (lengthBytes[0] as number);
  const head = [first, second, ...lengthBytes.slice(1)];
  const maskedPayload = maskKey === null ? payload : xorMask(payload, maskKey);
  return Buffer.concat([
    Buffer.from(head),
    ...(maskKey === null ? [] : [maskKey]),
    maskedPayload,
  ]);
}

function jsonFrame(value: unknown, options: FrameOptions = {}): Buffer {
  return buildFrame(0x01, Buffer.from(JSON.stringify(value), "utf8"), options);
}

/** The owned backend capability the relay is allowed to front. */
function fakeBackendCap(endpoint: string): OwnedCodexBackendReady {
  return {
    endpoint,
    readObserverBearer: () => BEARER,
    createTuiConnection: (): OwnedCodexTuiConnection => Object.freeze({
      endpoint,
      args: Object.freeze(["--remote", endpoint, "--remote-auth-token-env", AUTH_ENV_NAME]),
      env: Object.freeze({ PATH: "/usr/bin", HOME: "/home/operator", [AUTH_ENV_NAME]: BEARER }),
    }),
  };
}

/* ----------------------------------------------------------- fake upstream */

interface UpstreamConnection {
  readonly socket: net.Socket;
  received: Buffer;
  headBytes: number;
  ended: boolean;
}

interface UpstreamOptions {
  /** Build the handshake response for one connection. */
  readonly respond?: (requestHead: string) => string;
  /** Close the socket immediately after the handshake response. */
  readonly closeAfterResponse?: boolean;
  /** Raw bytes written in the SAME write as the handshake response. */
  readonly extraAfterResponse?: Buffer;
  /** Delay the handshake response so client traffic arrives pre-upgrade. */
  readonly respondDelayMs?: number;
  /** Keep the backend's writable side open after the relay's EOF (no automatic FIN). */
  readonly allowHalfOpen?: boolean;
}

class FakeUpstream {
  readonly server: net.Server;
  readonly connections: UpstreamConnection[] = [];
  port = 0;
  #options: UpstreamOptions;
  #closed = false;

  constructor(options: UpstreamOptions = {}) {
    this.#options = options;
    this.server = net.createServer({ allowHalfOpen: options.allowHalfOpen === true }, (socket) => {
      const connection: UpstreamConnection = { socket, received: Buffer.alloc(0), headBytes: -1, ended: false };
      this.connections.push(connection);
      socket.on("end", () => {
        connection.ended = true;
      });
      socket.on("data", (chunk: Buffer) => {
        connection.received = Buffer.concat([connection.received, chunk]);
        if (connection.headBytes < 0) {
          const end = connection.received.indexOf("\r\n\r\n");
          if (end >= 0) {
            connection.headBytes = end + 4;
            const head = connection.received.subarray(0, connection.headBytes).toString("latin1");
            const keyMatch = /sec-websocket-key: *([^\r\n]+)/i.exec(head);
            const response = this.#options.respond?.(head)
              ?? `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
                + `Sec-WebSocket-Accept: ${acceptKey(keyMatch?.[1] ?? SAMPLE_KEY)}\r\n\r\n`;
            const extra = this.#options.extraAfterResponse;
            const emit = (): void => {
              if (this.#closed) return;
              socket.write(extra === undefined
                ? Buffer.from(response, "latin1")
                : Buffer.concat([Buffer.from(response, "latin1"), extra]));
              if (this.#options.closeAfterResponse === true) socket.end();
            };
            const delay = this.#options.respondDelayMs ?? 0;
            if (delay > 0) {
              const timer = setTimeout(emit, delay);
              timer.unref?.();
            } else {
              emit();
            }
          }
        }
      });
    });
  }

  async start(): Promise<this> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address !== null && typeof address === "object");
    this.port = address.port;
    return this;
  }

  get endpoint(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  /** Everything received after the handshake head on one connection. */
  postHead(index = 0): Buffer {
    const connection = this.connections[index];
    assert.ok(connection, `expected upstream connection ${index}`);
    return connection.headBytes < 0 ? Buffer.alloc(0) : connection.received.subarray(connection.headBytes);
  }

  requestHead(index = 0): string {
    const connection = this.connections[index];
    assert.ok(connection, `expected upstream connection ${index}`);
    return connection.headBytes < 0 ? "" : connection.received.subarray(0, connection.headBytes).toString("latin1");
  }

  send(bytes: Buffer, index = 0): void {
    const connection = this.connections[index];
    assert.ok(connection, `expected upstream connection ${index}`);
    connection.socket.write(bytes);
  }

  async waitForConnection(index: number): Promise<UpstreamConnection> {
    await until(() => this.connections.length > index, `upstream connection ${index}`);
    return this.connections[index] as UpstreamConnection;
  }

  async waitForPostHead(minBytes: number, index = 0): Promise<void> {
    await until(() => this.postHead(index).length >= minBytes, `${minBytes} upstream bytes`);
  }

  async stop(): Promise<void> {
    this.#closed = true;
    for (const connection of this.connections) {
      try {
        connection.socket.destroy();
      } catch {
        // Best effort.
      }
    }
    if (this.server.listening) {
      this.server.close();
      await once(this.server, "close").catch(() => undefined);
    }
  }
}

/* ------------------------------------------------------------ fake client */

class FakeTui {
  readonly socket: net.Socket;
  received: Buffer = Buffer.alloc(0);
  closed = false;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
    });
    socket.on("close", () => {
      this.closed = true;
    });
  }

  static async connect(port: number, allowHalfOpen = false): Promise<FakeTui> {
    const socket = net.connect({ host: "127.0.0.1", port, allowHalfOpen });
    await once(socket, "connect");
    return new FakeTui(socket);
  }

  write(bytes: Buffer): void {
    this.socket.write(bytes);
  }

  /** Write the upgrade head without waiting for the backend's response. */
  writeHandshakeHead(options: { readonly bearer?: string; readonly key?: string } = {}): void {
    const lines = [
      `GET / HTTP/1.1`,
      `Host: 127.0.0.1:0`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${options.key ?? SAMPLE_KEY}`,
      "Sec-WebSocket-Version: 13",
      `Authorization: Bearer ${options.bearer ?? BEARER}`,
      "",
      "",
    ];
    this.socket.write(Buffer.from(lines.join("\r\n"), "latin1"));
  }

  /** Wait for the handshake response head and return it as text. */
  async readHandshakeResponse(): Promise<string> {
    await until(() => this.received.indexOf("\r\n\r\n") >= 0, "handshake response");
    return this.received.subarray(0, this.received.indexOf("\r\n\r\n") + 4).toString("latin1");
  }

  /** Send a native-shaped upgrade request and wait for the response head. */
  async handshake(options: {
    readonly bearer?: string;
    readonly key?: string;
    readonly extraHeaders?: readonly string[];
    readonly path?: string;
    /** Bytes appended to the SAME write as the handshake head. */
    readonly trailingBytes?: Buffer;
  } = {}): Promise<string> {
    const bearer = options.bearer ?? BEARER;
    const lines = [
      `GET ${options.path ?? "/"} HTTP/1.1`,
      `Host: 127.0.0.1:0`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${options.key ?? SAMPLE_KEY}`,
      "Sec-WebSocket-Version: 13",
      `Authorization: Bearer ${bearer}`,
      ...(options.extraHeaders ?? []),
      "",
      "",
    ];
    const head = Buffer.from(lines.join("\r\n"), "latin1");
    this.socket.write(options.trailingBytes === undefined
      ? head
      : Buffer.concat([head, options.trailingBytes]));
    await until(() => this.received.indexOf("\r\n\r\n") >= 0, "handshake response");
    return this.received.subarray(0, this.received.indexOf("\r\n\r\n") + 4).toString("latin1");
  }

  async waitForReceived(minBytes: number): Promise<void> {
    await until(() => this.received.length >= minBytes, `${minBytes} client bytes`);
  }

  async waitForClose(): Promise<void> {
    await until(() => this.closed, "client close");
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {
      // Best effort.
    }
  }
}

/* --------------------------------------------------------------- harness */

interface Harness {
  readonly upstream: FakeUpstream;
  readonly lease: NativeCodexTuiRelayLease;
  readonly events: NativeCodexTuiRelayMetadataEvent[];
  ready(): Promise<NativeCodexTuiRelayReadiness>;
  teardown(): Promise<void>;
}

async function startHarness(
  options: {
    readonly metadataMaxMessageBytes?: number;
    readonly handshakeTimeoutMs?: number;
    readonly onMetadata?: (event: NativeCodexTuiRelayMetadataEvent) => void;
    readonly onAcceptedUserSteer?: (threadId: string, turnId: string) => void;
    readonly upstream?: UpstreamOptions;
  } = {},
): Promise<Harness> {
  const upstream = await new FakeUpstream(options.upstream ?? {}).start();
  const events: NativeCodexTuiRelayMetadataEvent[] = [];
  const lease = startNativeCodexTuiRelay({
    backend: fakeBackendCap(upstream.endpoint),
    onMetadata: (event) => {
      events.push(event);
      options.onMetadata?.(event);
    },
    ...(options.metadataMaxMessageBytes === undefined ? {} : { metadataMaxMessageBytes: options.metadataMaxMessageBytes }),
    ...(options.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
    ...(options.onAcceptedUserSteer === undefined ? {} : { onAcceptedUserSteer: options.onAcceptedUserSteer }),
  });
  return {
    upstream,
    lease,
    events,
    ready: () => bounded(lease.readinessPromise, "relay readiness"),
    teardown: async () => {
      lease.requestStop();
      await bounded(lease.settlementPromise, "relay settlement").catch(() => undefined);
      await upstream.stop();
    },
  };
}

/** Open one fake TUI connection through the relay to the fake upstream. */
async function connectTui(harness: Harness, index: number, options: Parameters<FakeTui["handshake"]>[0] = {}): Promise<{
  readonly tui: FakeTui;
  readonly responseHead: string;
}> {
  const readiness = await harness.ready();
  const tui = await FakeTui.connect(readiness.port);
  const responseHead = await tui.handshake(options);
  await harness.upstream.waitForConnection(index);
  return { tui, responseHead };
}

/**
 * Write one client frame and wait until the fake upstream has it, so a
 * response the test sends next cannot race ahead of the request across the two
 * independent sockets.
 */
async function tuiRequest(tui: FakeTui, upstream: FakeUpstream, frame: Buffer, index = 0): Promise<void> {
  const before = upstream.postHead(index).length;
  tui.write(frame);
  await upstream.waitForPostHead(before + frame.length, index);
}

function eventsOfKind(
  events: readonly NativeCodexTuiRelayMetadataEvent[],
  kind: NativeCodexTuiRelayMetadataEvent["kind"],
): NativeCodexTuiRelayMetadataEvent[] {
  return events.filter((event) => event.kind === kind);
}

function assertNoSentinels(payload: string): void {
  for (const sentinel of [
    BEARER,
    PROMPT_SENTINEL,
    CWD_SENTINEL,
    NAME_SENTINEL,
    COMMAND_SENTINEL,
    OPTION_SENTINEL,
    ANSWER_SENTINEL,
    OUTPUT_SENTINEL,
    ERROR_MESSAGE_SENTINEL,
    ROLLOUT_SENTINEL,
  ]) {
    assert.ok(!payload.includes(sentinel), `payload must not contain ${sentinel.slice(0, 12)}...`);
  }
}

/* ================================================================= tests */

test("readiness exposes only the relay endpoint and backend-derived TUI material", async () => {
  const harness = await startHarness();
  try {
    const readiness = await harness.ready();
    assert.match(readiness.endpoint, /^ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
    assert.notEqual(readiness.port, harness.upstream.port);

    const tui = readiness.createTuiConnection();
    assert.deepEqual(tui.args, ["--remote", readiness.endpoint, "--remote-auth-token-env", AUTH_ENV_NAME]);
    assert.equal(tui.endpoint, readiness.endpoint);
    assert.ok(!JSON.stringify(tui.args).includes(String(harness.upstream.port)));
    assert.equal(tui.env[AUTH_ENV_NAME], BEARER);
    assert.ok(Object.isFrozen(tui.args));
    assert.notStrictEqual(readiness.createTuiConnection().env, tui.env);

    assert.equal(JSON.stringify(readiness).includes(BEARER), false);
    const status = harness.lease.status();
    assert.equal(status.phase, "listening");
    assert.equal(status.listening, true);
    assert.equal(status.activeConnections, 0);
    assert.equal(status.openSockets, 0);
    assert.equal(status.metadataTapEnabled, true);
    assertNoSentinels(JSON.stringify(status));
  } finally {
    await harness.teardown();
  }
  const settled = await harness.lease.settlementPromise;
  assert.deepEqual(settled, {
    status: "settled",
    listenerClosed: true,
    socketsClosed: true,
    connectionGenerations: 0,
  });
  assert.equal(harness.lease.status().phase, "stopped");
});

test("a non-loopback or non-owned backend capability is refused before any listener", async () => {
  const events: NativeCodexTuiRelayMetadataEvent[] = [];
  for (const endpoint of ["ws://example.com:9100", "wss://127.0.0.1:9100", "ws://127.0.0.1:0", "ws://10.0.0.5:9100"]) {
    let threw = false;
    try {
      startNativeCodexTuiRelay({ backend: fakeBackendCap(endpoint), onMetadata: () => undefined });
    } catch (error) {
      threw = true;
      assert.ok(error instanceof NativeCodexTuiRelayError);
      assert.equal(error.code, "backend-endpoint-invalid");
    }
    assert.equal(threw, true, `expected ${endpoint} to be refused`);
  }
  assert.deepEqual(events, []);
});

test("an unauthenticated handshake is refused at the HTTP layer and never reaches the backend", async () => {
  const harness = await startHarness();
  try {
    const readiness = await harness.ready();
    const tui = await FakeTui.connect(readiness.port);
    const responseHead = await tui.handshake({ bearer: "wrong-bearer-value" });
    assert.match(responseHead, /^HTTP\/1\.1 401 Unauthorized/);
    assert.equal(responseHead.includes("jsonrpc"), false);

    await sleep(40);
    assert.equal(harness.upstream.connections.length, 0);
    assert.equal(harness.events.length, 0);
    assert.equal(harness.lease.status().refusedUnauthenticated, 1);
    assert.equal(harness.lease.status().activeConnections, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("the handshake is forwarded with only Host rewritten; unknown headers survive", async () => {
  const harness = await startHarness();
  try {
    const readiness = await harness.ready();
    const tui = await FakeTui.connect(readiness.port);
    const responseHead = await tui.handshake({
      extraHeaders: [
        "X-Codex-Client-Tag: keepme",
        "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits",
        "X-Codex-Websocket-Max-Unfragmented-Message-Bytes: 16777216",
      ],
    });
    await harness.upstream.waitForConnection(0);
    const head = harness.upstream.requestHead(0);

    assert.ok(head.startsWith("GET / HTTP/1.1\r\n"), head);
    const hostLines = head.split("\r\n").filter((line) => /^host:/i.test(line));
    assert.deepEqual(hostLines, [`Host: 127.0.0.1:${harness.upstream.port}`]);
    assert.ok(!head.includes(String(readiness.port)), "the relay address must not reach the backend");
    assert.ok(head.includes("X-Codex-Client-Tag: keepme"));
    assert.ok(head.includes("Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits"));
    assert.ok(head.includes("X-Codex-Websocket-Max-Unfragmented-Message-Bytes: 16777216"));
    assert.ok(head.includes(`Authorization: Bearer ${BEARER}`), "the backend still receives the native secret");
    assert.ok(head.includes(`Sec-WebSocket-Key: ${SAMPLE_KEY}`));

    // The backend's own 101 reaches the TUI byte-for-byte.
    const expectedResponse = Buffer.from(responseHead, "latin1");
    await tui.waitForReceived(expectedResponse.length);
    assert.equal(tui.received.subarray(0, expectedResponse.length).equals(expectedResponse), true);
    assert.equal(eventsOfKind(harness.events, "metadata-unavailable").length, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("client frames reach the backend byte-for-byte: masks, fragments, large and 64-bit frames", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    assert.equal(harness.upstream.postHead(0).length, 0);

    const frames = [
      // A masked single-frame JSON request.
      jsonFrame({ jsonrpc: "2.0", id: "f1", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
        { maskKey: Buffer.from([0x11, 0x22, 0x33, 0x44]) }),
      // A fragmented message with a distinct mask key per fragment.
      buildFrame(0x01, Buffer.from('{"jsonrpc":"2.0"', "utf8"), { fin: false, maskKey: Buffer.from([0x01, 0x02, 0x03, 0x04]) }),
      buildFrame(0x00, Buffer.from(',"id":"f2","method":"turn/', "utf8"), { fin: false, maskKey: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]) }),
      buildFrame(0x00, Buffer.from('start"}', "utf8"), { fin: true, maskKey: Buffer.from([0x77, 0x66, 0x55, 0x44]) }),
      // A large frame inside the native bounds (126-extended length).
      jsonFrame({ id: "f3", method: "big", text: "x".repeat(200_000) }, { maskKey: Buffer.from([0x0f, 0x0e, 0x0d, 0x0c]) }),
      // A 64-bit length encoding with a small payload.
      jsonFrame({ id: "f4", method: "sixtyfour" }, { maskKey: Buffer.from([0x05, 0x06, 0x07, 0x08]), lengthForm: "force64bit" }),
      // A masked ping control frame.
      buildFrame(0x09, Buffer.from("ping", "utf8"), { maskKey: Buffer.from([0x10, 0x20, 0x30, 0x40]) }),
    ];
    const expected = Buffer.concat(frames);
    tui.write(expected);

    await harness.upstream.waitForPostHead(expected.length);
    assert.equal(harness.upstream.postHead(0).length, expected.length);
    assert.equal(harness.upstream.postHead(0).equals(expected), true, "relay must not reframe client traffic");
    assert.equal(harness.lease.status().forwardedBytesToBackend, expected.length);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("backend frames reach the TUI byte-for-byte including fragmentation and large frames", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const responseLength = tui.received.length;

    const frames = [
      buildFrame(0x01, Buffer.from('{"jsonrpc":"2.0","id":1,"res', "utf8"), { fin: false }),
      buildFrame(0x00, Buffer.from('ult":{"ok":true}}', "utf8"), { fin: true }),
      buildFrame(0x02, Buffer.from("y".repeat(150_000), "utf8")),
      buildFrame(0x0a, Buffer.alloc(0)),
    ];
    const expected = Buffer.concat(frames);
    harness.upstream.send(expected);

    await tui.waitForReceived(responseLength + expected.length);
    assert.equal(tui.received.subarray(responseLength).equals(expected), true);
    assert.equal(harness.lease.status().forwardedBytesToClient, expected.length);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a negotiated compressed stream is copied untouched and metadata is withdrawn", async () => {
  const harness = await startHarness({
    upstream: {
      respond: (head) => {
        const key = /sec-websocket-key: *([^\r\n]+)/i.exec(head)?.[1] ?? SAMPLE_KEY;
        return "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
          + `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n`
          + "Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover\r\n\r\n";
      },
    },
  });
  try {
    const { tui } = await connectTui(harness, 0);
    const afterHandshake = tui.received.length;

    // Opaque stateful binary payloads with RSV1 set, in both directions.
    const clientBytes = Buffer.concat([
      buildFrame(0x02, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x11, 0x22, 0x33, 0xff]), {
        maskKey: Buffer.from([0x01, 0x01, 0x01, 0x01]),
        rsv1: true,
      }),
      buildFrame(0x02, Buffer.from("not-deflatable-bytes".repeat(64), "latin1"), {
        maskKey: Buffer.from([0x02, 0x03, 0x04, 0x05]),
        rsv1: true,
      }),
    ]);
    tui.write(clientBytes);
    await harness.upstream.waitForPostHead(clientBytes.length);
    assert.equal(harness.upstream.postHead(0).equals(clientBytes), true);

    const serverBytes = Buffer.concat([
      buildFrame(0x02, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x60, 0x00, 0x00]), { rsv1: true }),
    ]);
    harness.upstream.send(serverBytes);
    await tui.waitForReceived(afterHandshake + serverBytes.length);
    assert.equal(tui.received.subarray(afterHandshake).equals(serverBytes), true);

    const unavailable = eventsOfKind(harness.events, "metadata-unavailable");
    assert.equal(unavailable.length, 1);
    const withdrawn = unavailable[0];
    assert.ok(withdrawn?.kind === "metadata-unavailable");
    assert.deepEqual(
      { scope: withdrawn.scope, reason: withdrawn.reason },
      { scope: "connection", reason: "compressed-stream" },
    );
    // No session metadata was projected from an undecodable stream.
    assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);
    assert.equal(eventsOfKind(harness.events, "turn-work-target").length, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("metadata correlates the genuine TUI's own thread and turn successes", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);

    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0",
      id: "init-1",
      method: "initialize",
      params: {
        clientInfo: { name: "codex-tui", version: "0.169.0" },
        capabilities: { requiredHumanApproval: true },
      },
    }, { maskKey: Buffer.from([1, 2, 3, 4]) }));

    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0",
      id: "th-1",
      method: "thread/start",
      params: { cwd: CWD_SENTINEL, ephemeral: false, model: "gpt-5" },
    }, { maskKey: Buffer.from([5, 6, 7, 8]) }));
    harness.upstream.send(jsonFrame({
      jsonrpc: "2.0",
      id: "th-1",
      result: { thread: { id: "019a-thread-1", name: NAME_SENTINEL, ephemeral: false, rolloutPath: ROLLOUT_SENTINEL } },
    }));

    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0",
      id: "tu-1",
      method: "turn/start",
      params: { threadId: "019a-thread-1", input: [{ type: "text", text: PROMPT_SENTINEL }] },
    }, { maskKey: Buffer.from([9, 9, 9, 9]) }));
    harness.upstream.send(jsonFrame({
      jsonrpc: "2.0",
      id: "tu-1",
      result: { turn: { id: "019a-turn-1", status: "inProgress" } },
    }));

    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0",
      id: "th-2",
      method: "thread/fork",
      params: { threadId: "019a-thread-1" },
    }, { maskKey: Buffer.from([2, 2, 2, 2]) }));
    harness.upstream.send(jsonFrame({
      jsonrpc: "2.0",
      id: "th-2",
      result: { thread: { id: "019a-thread-2", ephemeral: true }, parentThreadId: "019a-thread-1" },
    }));

    await until(() => eventsOfKind(harness.events, "turn-work-target").length === 1
      && eventsOfKind(harness.events, "thread-candidate").length === 2, "correlated metadata");

    const initialize = eventsOfKind(harness.events, "genuine-tui-initialize");
    assert.equal(initialize.length, 1);
    assert.deepEqual(
      {
        kind: initialize[0]?.kind,
        clientName: initialize[0]?.kind === "genuine-tui-initialize" ? initialize[0].clientName : null,
        humanApprovalRequired: initialize[0]?.kind === "genuine-tui-initialize" ? initialize[0].humanApprovalRequired : null,
      },
      { kind: "genuine-tui-initialize", clientName: "codex-tui", humanApprovalRequired: true },
    );

    const candidates = eventsOfKind(harness.events, "thread-candidate");
    assert.deepEqual(candidates.map((event) => event.kind === "thread-candidate"
      ? { origin: event.origin, threadId: event.threadId, parentThreadId: event.parentThreadId, ephemeral: event.ephemeral }
      : null), [
      { origin: "thread-start", threadId: "019a-thread-1", parentThreadId: undefined, ephemeral: false },
      { origin: "thread-fork", threadId: "019a-thread-2", parentThreadId: "019a-thread-1", ephemeral: true },
    ]);

    const workTargets = eventsOfKind(harness.events, "turn-work-target");
    assert.equal(workTargets.length, 1);
    assert.deepEqual(workTargets.map((event) => event.kind === "turn-work-target"
      ? { threadId: event.threadId, turnId: event.turnId, requestIdKind: event.requestIdKind }
      : null), [{ threadId: "019a-thread-1", turnId: "019a-turn-1", requestIdKind: "native" }]);

    // Connection fencing: one generation, strictly increasing sequences.
    const connectionIds = new Set(harness.events.map((event) => event.connectionId));
    assert.equal(connectionIds.size, 1);
    const sequences = harness.events.map((event) => event.sequence);
    assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
    assert.equal(new Set(sequences).size, sequences.length);

    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("native helper request ids are labelled as helper traffic, never silently promoted", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({
      id: "init-h",
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }, { maskKey: Buffer.from([1, 1, 1, 1]) }));

    await tuiRequest(tui, harness.upstream, jsonFrame({
      id: "temporary-structured-42",
      method: "turn/start",
      params: { threadId: "019a-thread-h", input: [{ type: "text", text: PROMPT_SENTINEL }] },
    }, { maskKey: Buffer.from([2, 2, 2, 2]) }));
    harness.upstream.send(jsonFrame({ id: "temporary-structured-42", result: { turn: { id: "019a-turn-h" } } }));

    await until(() => eventsOfKind(harness.events, "turn-work-target").length === 1, "helper-labelled work target");
    const workTarget = eventsOfKind(harness.events, "turn-work-target")[0];
    assert.ok(workTarget?.kind === "turn-work-target");
    assert.equal(workTarget.requestIdKind, "native-helper");
    assert.equal(workTarget.threadId, "019a-thread-h");
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a failed thread or turn response projects nothing, and no root is inferred", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([3, 3, 3, 3]) }));
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "t1", method: "thread/start", params: { cwd: CWD_SENTINEL } },
      { maskKey: Buffer.from([4, 4, 4, 4]) }));
    harness.upstream.send(jsonFrame({ id: "t1", error: { code: -32603, message: ERROR_MESSAGE_SENTINEL } }));

    await sleep(60);
    assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);
    assert.equal(eventsOfKind(harness.events, "turn-work-target").length, 0);
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("server approvals are observed with no relay reply until the TUI answers", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 2, 3, 5]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");
    const afterInitialize = harness.upstream.postHead(0).length;
    harness.upstream.send(jsonFrame({
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "019a-thread-a", command: ["/bin/sh", "-c", COMMAND_SENTINEL], cwd: CWD_SENTINEL },
    }));

    await until(() => eventsOfKind(harness.events, "input-request").length === 1, "input-request metadata");
    const inputRequest = eventsOfKind(harness.events, "input-request")[0];
    assert.ok(inputRequest?.kind === "input-request");
    assert.deepEqual({ requestId: inputRequest.requestId, method: inputRequest.method, threadId: inputRequest.threadId },
      { requestId: "7", method: "item/commandExecution/requestApproval", threadId: "019a-thread-a" });

    // The relay answers nothing on its own.
    await sleep(80);
    assert.equal(harness.upstream.postHead(0).length, afterInitialize, "the relay must never reply for the TUI");

    // Only the genuine TUI's own reply crosses the wire.
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: 7, result: { decision: ANSWER_SENTINEL } }, { maskKey: Buffer.from([7, 7, 7, 7]) }));
    assert.equal(harness.upstream.postHead(0).length > afterInitialize, true);

    harness.upstream.send(jsonFrame({ id: 8, method: "item/tool/requestUserInput", params: { threadId: "019a-thread-a", questions: [{ label: OPTION_SENTINEL }] } }));
    await until(() => eventsOfKind(harness.events, "input-request").length === 2, "second input-request");
    tui.write(jsonFrame({ id: 8, error: { code: -32602, message: ERROR_MESSAGE_SENTINEL } }, { maskKey: Buffer.from([8, 8, 8, 8]) }));

    await until(() => eventsOfKind(harness.events, "input-response").length === 2, "input-response metadata");
    assert.deepEqual(eventsOfKind(harness.events, "input-response").map((event) => event.kind === "input-response"
      ? { requestId: event.requestId, method: event.method, hasError: event.hasError }
      : null), [
      { requestId: "7", method: "item/commandExecution/requestApproval", hasError: false },
      { requestId: "8", method: "item/tool/requestUserInput", hasError: true },
    ]);

    // Backend requests outside the closed human-input allowlist are never
    // operator input: no projection, and their replies are never correlated.
    for (const method of ["currentTime/read", "item/tool/call", "someFuture/request"]) {
      harness.upstream.send(jsonFrame({ id: `n-${method}`, method, params: { threadId: "019a-thread-a" } }));
    }
    await sleep(60);
    assert.equal(eventsOfKind(harness.events, "input-request").length, 2, "only allowlisted requests project");
    tui.write(jsonFrame({ id: "n-currentTime/read", result: { epochMilliseconds: 1 } }, { maskKey: Buffer.from([6, 6, 6, 6]) }));
    await sleep(40);
    assert.equal(eventsOfKind(harness.events, "input-response").length, 2, "non-input replies are never correlated");
    assert.equal(eventsOfKind(harness.events, "input-uncertain").length, 0, "#911: a matched non-input reply is harmless");
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("typed item phases project closed categories and unknown kinds are ignored", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 1, 2, 2]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");

    harness.upstream.send(jsonFrame({
      method: "item/started",
      params: {
        threadId: "019a-thread-i",
        turnId: "019a-turn-i",
        item: { type: "commandExecution", id: "item-1", command: COMMAND_SENTINEL, cwd: CWD_SENTINEL },
      },
    }));
    harness.upstream.send(jsonFrame({
      method: "item/completed",
      params: {
        threadId: "019a-thread-i",
        turnId: "019a-turn-i",
        item: { type: "mcpToolCall", id: "item-2", output: OUTPUT_SENTINEL },
      },
    }));
    harness.upstream.send(jsonFrame({
      method: "item/started",
      params: { threadId: "019a-thread-i", item: { type: "quantumLeap", id: "item-unknown" } },
    }));

    await until(() => eventsOfKind(harness.events, "item-phase").length === 2, "two item phases");
    assert.deepEqual(eventsOfKind(harness.events, "item-phase").map((event) => event.kind === "item-phase"
      ? { phase: event.phase, itemKind: event.itemKind, itemId: event.itemId, threadId: event.threadId, turnId: event.turnId, toolCategory: event.toolCategory }
      : null), [
      { phase: "started", itemKind: "commandExecution", itemId: "item-1", threadId: "019a-thread-i", turnId: "019a-turn-i", toolCategory: "command" },
      { phase: "completed", itemKind: "mcpToolCall", itemId: "item-2", threadId: "019a-thread-i", turnId: "019a-turn-i", toolCategory: "mcp-tool" },
    ]);
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("traffic from a non-native client is forwarded but never becomes metadata", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    // Another client of the same backend identifies itself as a backend tool.
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "x1", method: "initialize", params: { clientInfo: { name: "codex-backend" } } },
      { maskKey: Buffer.from([1, 1, 1, 2]) }));
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "x2", method: "thread/start", params: { cwd: CWD_SENTINEL } },
      { maskKey: Buffer.from([2, 2, 2, 3]) }));
    harness.upstream.send(jsonFrame({ id: "x2", result: { thread: { id: "019a-foreign" } } }));
    harness.upstream.send(jsonFrame({ method: "item/started", params: { item: { type: "commandExecution", id: "foreign-1" } } }));

    await sleep(80);
    assert.equal(eventsOfKind(harness.events, "genuine-tui-initialize").length, 0);
    assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);
    assert.equal(eventsOfKind(harness.events, "item-phase").length, 0);
    // Forwarding is unaffected.
    assert.equal(harness.upstream.postHead(0).length > 0, true);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("unreadable and unknown messages are forwarded, reported, and never answered", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([4, 4, 4, 4]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");
    const unreadableCount = (): number => harness.events.filter((event) =>
      event.kind === "metadata-unavailable" && event.reason === "json-unreadable").length;
    const before = harness.upstream.postHead(0).length;

    const junk = [
      Buffer.from("this is not json at all", "utf8"),
      Buffer.from('{"jsonrpc":"2.0", id: broken', "utf8"),
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "weird", method: "unheard/ofMethod", params: { anything: 1 } }), "utf8"),
    ].map((payload) => buildFrame(0x02, payload, { maskKey: Buffer.from([9, 8, 7, 6]) }));
    const expected = Buffer.concat(junk);
    tui.write(expected);

    await harness.upstream.waitForPostHead(before + expected.length);
    assert.equal(harness.upstream.postHead(0).subarray(before).equals(expected), true);
    await sleep(40);
    assert.equal(harness.upstream.postHead(0).length, before + expected.length, "no relay-generated reply");
    assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);
    assert.equal(eventsOfKind(harness.events, "input-request").length, 0);
    // The two undecodable messages are reported with a fixed, payload-free
    // reason; the parseable-but-unknown message is not metadata at all.
    assert.equal(unreadableCount(), 2, "unreadable client messages are reported");

    // The same holds in the backend -> TUI direction.
    const clientBefore = tui.received.length;
    const serverJunk = buildFrame(0x01, Buffer.from("<<definitely not json>>", "utf8"));
    harness.upstream.send(serverJunk);
    await tui.waitForReceived(clientBefore + serverJunk.length);
    assert.equal(tui.received.subarray(clientBefore).equals(serverJunk), true);
    await until(() => unreadableCount() === 3, "unreadable backend message is reported");

    // The tap survives a decode failure and keeps projecting.
    harness.upstream.send(jsonFrame({ method: "item/started", params: { item: { type: "plan", id: "plan-1" } } }));
    await until(() => eventsOfKind(harness.events, "item-phase").length === 1, "projection after a decode failure");
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("oversized metadata messages are forwarded in full and projected as unavailable", async () => {
  const harness = await startHarness({ metadataMaxMessageBytes: 1_024 });
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 3, 5, 7]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");

    const before = harness.upstream.postHead(0).length;
    const big = jsonFrame({ id: "big", method: "turn/start", params: { threadId: "019a-thread-big", text: "z".repeat(4_000) } },
      { maskKey: Buffer.from([2, 4, 6, 8]) });
    tui.write(big);
    await harness.upstream.waitForPostHead(before + big.length);
    assert.equal(harness.upstream.postHead(0).subarray(before).equals(big), true);

    await until(() => eventsOfKind(harness.events, "metadata-unavailable").length === 1, "oversize notice");
    const unavailable = eventsOfKind(harness.events, "metadata-unavailable")[0];
    assert.ok(unavailable?.kind === "metadata-unavailable");
    assert.equal(unavailable.scope, "message");
    assert.equal(unavailable.reason, "message-oversize");
    // The tap stays alive for later, smaller messages.
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "th", method: "thread/resume", params: { threadId: "019a-thread-x" } },
      { maskKey: Buffer.from([3, 3, 3, 3]) }));
    harness.upstream.send(jsonFrame({ id: "th", result: { thread: { id: "019a-thread-x" } } }));
    await until(() => eventsOfKind(harness.events, "thread-candidate").length === 1, "later projection");
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("detachMetadataTap stops projection without touching the transport", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 1, 1, 1]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");

    harness.lease.detachMetadataTap();
    assert.equal(harness.lease.status().metadataTapEnabled, false);
    assert.equal(harness.lease.status().activeConnections, 1);

    const before = harness.upstream.postHead(0).length;
    const request = jsonFrame({ id: "t9", method: "turn/start", params: { threadId: "019a-thread-d" } },
      { maskKey: Buffer.from([2, 2, 2, 2]) });
    tui.write(request);
    await harness.upstream.waitForPostHead(before + request.length);
    const response = jsonFrame({ id: "t9", result: { turn: { id: "019a-turn-d" } } });
    const clientBefore = tui.received.length;
    harness.upstream.send(response);
    await tui.waitForReceived(clientBefore + response.length);

    assert.equal(harness.upstream.postHead(0).subarray(before).equals(request), true);
    assert.equal(tui.received.subarray(clientBefore).equals(response), true);
    assert.equal(eventsOfKind(harness.events, "turn-work-target").length, 0);
    assert.equal(harness.lease.status().activeConnections, 1);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a reconnect starts a new generation and old request ids never bleed", async () => {
  const harness = await startHarness();
  try {
    const first = await connectTui(harness, 0);
    await tuiRequest(first.tui, harness.upstream, jsonFrame({ id: "i1", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 1, 1, 1]) }));
    await tuiRequest(first.tui, harness.upstream, jsonFrame({ id: "pending-1", method: "thread/start", params: { cwd: CWD_SENTINEL } },
      { maskKey: Buffer.from([2, 2, 2, 2]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "first initialize");

    first.tui.destroy();
    await until(() => eventsOfKind(harness.events, "generation-closed").length === 1, "first generation close");
    await until(() => harness.lease.status().activeConnections === 0, "slot released");

    const second = await connectTui(harness, 1);
    assert.equal(harness.lease.status().connectionGenerations, 2);
    await tuiRequest(second.tui, harness.upstream, jsonFrame({ id: "i2", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([3, 3, 3, 3]) }), 1);
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 2, "second initialize");

    // A late response carrying the PREVIOUS generation's id must not project.
    harness.upstream.send(jsonFrame({ id: "pending-1", result: { thread: { id: "019a-STALE" } } }), 1);
    await sleep(80);
    assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);

    const connectionIds = new Set(harness.events.filter((event) => event.kind !== "generation-closed").map((event) => event.connectionId));
    assert.equal(connectionIds.size, 2);
    const closed = eventsOfKind(harness.events, "generation-closed");
    assert.equal(closed.length, 1);
    assert.ok(closed[0]?.kind === "generation-closed");
    assert.ok(["client-closed", "backend-closed"].includes(closed[0].reason));
    second.tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a second concurrent connection is refused while one is active and accepted afterwards", async () => {
  const harness = await startHarness();
  try {
    const first = await connectTui(harness, 0);
    const readiness = await harness.ready();

    const busy = await FakeTui.connect(readiness.port);
    const busyHead = await busy.handshake();
    assert.match(busyHead, /^HTTP\/1\.1 503 /);
    assert.equal(busyHead.includes("jsonrpc"), false);
    assert.equal(harness.upstream.connections.length, 1);
    assert.equal(harness.lease.status().refusedBusy, 1);
    assert.equal(harness.lease.status().activeConnections, 1);
    busy.destroy();

    first.tui.destroy();
    await until(() => harness.lease.status().activeConnections === 0, "first slot released");

    const second = await connectTui(harness, 1);
    assert.equal(harness.lease.status().activeConnections, 1);
    assert.equal(harness.lease.status().connectionGenerations, 2);
    second.tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a backend refusal is copied to the TUI unchanged and the generation closes", async () => {
  const harness = await startHarness({
    upstream: { respond: () => "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n" },
  });
  try {
    const readiness = await harness.ready();
    const tui = await FakeTui.connect(readiness.port);
    const responseHead = await tui.handshake();
    assert.match(responseHead, /^HTTP\/1\.1 404 Not Found/);
    assert.equal(responseHead.includes("jsonrpc"), false);

    await until(() => eventsOfKind(harness.events, "generation-closed").length === 1, "generation closed");
    const closed = eventsOfKind(harness.events, "generation-closed")[0];
    assert.ok(closed?.kind === "generation-closed");
    assert.equal(closed.reason, "backend-handshake-rejected");
    assert.equal(harness.lease.status().activeConnections, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a throwing metadata consumer is contained and the native path stays alive", async () => {
  const harness = await startHarness({
    onMetadata: () => {
      throw new Error(`${ERROR_MESSAGE_SENTINEL} consumer exploded`);
    },
  });
  try {
    const { tui } = await connectTui(harness, 0);
    const request = jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 1, 1, 1]) });
    tui.write(request);
    await harness.upstream.waitForPostHead(request.length);

    const response = jsonFrame({ id: "i", result: { userAgent: "codex" } });
    const before = tui.received.length;
    harness.upstream.send(response);
    await tui.waitForReceived(before + response.length);

    assert.equal(harness.lease.status().metadataCallbackErrors > 0, true);
    assert.equal(harness.lease.status().activeConnections, 1);
    assert.equal(harness.upstream.postHead(0).subarray(0, request.length).equals(request), true);
    assert.equal(tui.received.subarray(before).equals(response), true);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("backpressure from a stalled backend does not lose or reorder genuine bytes", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const connection = await harness.upstream.waitForConnection(0);
    connection.socket.pause();

    // Large enough that the stalled side must apply real backpressure.
    const payload = Buffer.alloc(4 * 1024 * 1024, 0x61);
    const frames = Buffer.concat([
      buildFrame(0x02, payload.subarray(0, 2 * 1024 * 1024), { maskKey: Buffer.from([1, 2, 3, 4]) }),
      buildFrame(0x02, payload.subarray(2 * 1024 * 1024), { maskKey: Buffer.from([5, 6, 7, 8]) }),
    ]);
    tui.write(frames);

    // Let the socket buffers fill, then drain.
    await sleep(80);
    connection.socket.resume();
    await harness.upstream.waitForPostHead(frames.length, 0);
    assert.equal(harness.upstream.postHead(0).equals(frames), true);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("stop settles on real listener and socket closes, before and during connections", async () => {
  // Stop before the bind completes.
  const early = await startHarness();
  early.lease.requestStop();
  await assert.rejects(early.lease.readinessPromise, (error: unknown) => {
    assert.ok(error instanceof NativeCodexTuiRelayError);
    assert.equal(error.code, "stopped");
    return true;
  });
  const earlySettlement = await bounded(early.lease.settlementPromise, "early settlement");
  assert.equal(earlySettlement.listenerClosed, true);
  assert.equal(earlySettlement.socketsClosed, true);
  assert.equal(early.lease.status().phase, "stopped");
  assert.equal(early.lease.status().openSockets, 0);
  await early.upstream.stop();

  // Stop while a connection is live.
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const upstreamConnection = await harness.upstream.waitForConnection(0);
    let upstreamClosed = false;
    let tuiClosed = false;
    upstreamConnection.socket.on("close", () => {
      upstreamClosed = true;
    });
    tui.socket.on("close", () => {
      tuiClosed = true;
    });
    assert.equal(harness.lease.status().openSockets, 2);
    harness.lease.requestStop();
    // Settlement is never faked: the relay is still `stopping` until the real
    // close events land, and both sockets had actually closed by the time the
    // settlement promise resolved.
    assert.equal(harness.lease.status().phase, "stopping");
    assert.equal(harness.lease.status().openSockets > 0, true, "settlement must not precede the real closes");
    const settled = await bounded(harness.lease.settlementPromise, "live settlement");
    assert.deepEqual(settled, {
      status: "settled",
      listenerClosed: true,
      socketsClosed: true,
      connectionGenerations: 1,
    });
    await until(() => upstreamClosed && tuiClosed, "peer-side socket closes");
    const status = harness.lease.status();
    assert.equal(status.phase, "stopped");
    assert.equal(status.listening, false);
    assert.equal(status.openSockets, 0);
    assert.equal(status.activeConnections, 0);
    // Idempotent: a second stop never re-opens or re-settles anything.
    harness.lease.requestStop();
    assert.equal((await harness.lease.settlementPromise).status, "settled");
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("the relay never dials anything other than the owned backend endpoint", async () => {
  const harness = await startHarness();
  const other = await new FakeUpstream({ respond: () => "HTTP/1.1 418 Teapot\r\n\r\n" }).start();
  try {
    const { tui } = await connectTui(harness, 0);
    // A TUI asking for another origin is still just bytes on this connection.
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([1, 1, 1, 1]) }));
    await sleep(40);
    assert.equal(other.connections.length, 0);
    assert.equal(harness.upstream.connections.length, 1);
    assert.equal(harness.upstream.requestHead(0).includes(`Host: 127.0.0.1:${harness.upstream.port}`), true);
    tui.destroy();
  } finally {
    await other.stop();
    await harness.teardown();
  }
});

test("a 101 coalesced with a large frame and a handshake coalesced with frames stay intact", async () => {
  // A valid 101 head followed in the SAME write by far more than the response
  // header bound must not be mistaken for an oversized header.
  const extra = buildFrame(0x01, Buffer.from(JSON.stringify({
    method: "item/started",
    params: { item: { type: "unmodeledItemShape", id: "x".repeat(24 * 1024) } },
  }), "utf8"));
  assert.ok(extra.length > 16 * 1024, "the coalesced frame must exceed the response header bound");

  const harness = await startHarness({ upstream: { extraAfterResponse: extra } });
  try {
    const readiness = await harness.ready();
    const tui = await FakeTui.connect(readiness.port);
    const initializeFrame = jsonFrame({
      id: "i",
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }, { maskKey: Buffer.from([1, 1, 1, 1]) });

    // The request head and a following frame also share one write.
    const responseHead = await tui.handshake({ trailingBytes: initializeFrame });
    await harness.upstream.waitForConnection(0);

    const expectedClient = Buffer.concat([Buffer.from(responseHead, "latin1"), extra]);
    await tui.waitForReceived(expectedClient.length);
    assert.equal(tui.received.subarray(0, expectedClient.length).equals(expectedClient), true);

    await harness.upstream.waitForPostHead(initializeFrame.length);
    assert.equal(harness.upstream.postHead(0).equals(initializeFrame), true);
    assert.equal(harness.upstream.requestHead(0).includes(`Host: 127.0.0.1:${harness.upstream.port}`), true);

    // Both directions stayed live, and the coalesced preface was still tapped.
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize from the coalesced preface");
    assert.equal(harness.lease.status().activeConnections, 1);
    assert.equal(eventsOfKind(harness.events, "metadata-unavailable").length, 0);

    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "t1", method: "thread/start", params: { cwd: CWD_SENTINEL } },
      { maskKey: Buffer.from([2, 2, 2, 2]) }));
    harness.upstream.send(jsonFrame({ id: "t1", result: { thread: { id: "019a-coalesced" } } }));
    await until(() => eventsOfKind(harness.events, "thread-candidate").length === 1, "correlation after coalescing");
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("interleaved ping and pong payloads never join a fragmented message", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({
      id: "i",
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }, { maskKey: Buffer.from([1, 2, 3, 4]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");

    // Client side: control frames with payloads between fragments.
    const partOne = Buffer.from('{"jsonrpc":"2.0","id":"frag-1","method":"thread/start","params":{"cwd":', "utf8");
    const partTwo = Buffer.from(`"${CWD_SENTINEL}"}}`, "utf8");
    const clientFrames = [
      buildFrame(0x01, partOne, { fin: false, maskKey: Buffer.from([0x11, 0x11, 0x11, 0x11]) }),
      buildFrame(0x09, Buffer.from("keepalive-ping", "utf8"), { maskKey: Buffer.from([0x22, 0x22, 0x22, 0x22]) }),
      buildFrame(0x0a, Buffer.from("keepalive-pong", "utf8"), { maskKey: Buffer.from([0x33, 0x33, 0x33, 0x33]) }),
      buildFrame(0x00, partTwo, { fin: true, maskKey: Buffer.from([0x44, 0x44, 0x44, 0x44]) }),
    ];
    const expectedClient = Buffer.concat(clientFrames);
    await tuiRequest(tui, harness.upstream, expectedClient);
    harness.upstream.send(jsonFrame({ id: "frag-1", result: { thread: { id: "019a-fragmented" } } }));
    await until(() => eventsOfKind(harness.events, "thread-candidate").length === 1, "fragmented request correlation");
    const candidate = eventsOfKind(harness.events, "thread-candidate")[0];
    assert.ok(candidate?.kind === "thread-candidate");
    assert.equal(candidate.threadId, "019a-fragmented");

    // Backend side: the same interleaving inside a notification.
    const serverFrames = [
      buildFrame(0x01, Buffer.from('{"method":"item/started","params":{"item":{"type":"webSearch","id":', "utf8"), { fin: false }),
      buildFrame(0x09, Buffer.from("server-payload", "utf8")),
      buildFrame(0x00, Buffer.from('"it-pong"}}}', "utf8"), { fin: true }),
    ];
    const expectedServer = Buffer.concat(serverFrames);
    const clientBefore = tui.received.length;
    harness.upstream.send(expectedServer);
    await tui.waitForReceived(clientBefore + expectedServer.length);
    assert.equal(tui.received.subarray(clientBefore).equals(expectedServer), true);

    await until(() => eventsOfKind(harness.events, "item-phase").length === 1, "fragmented item phase");
    const item = eventsOfKind(harness.events, "item-phase")[0];
    assert.ok(item?.kind === "item-phase");
    assert.deepEqual({ itemKind: item.itemKind, itemId: item.itemId, toolCategory: item.toolCategory },
      { itemKind: "webSearch", itemId: "it-pong", toolCategory: "web-search" });
    // Control payloads did not corrupt either reassembly.
    assert.equal(eventsOfKind(harness.events, "metadata-unavailable").length, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("an initialize without the human-approval capability never unlocks metadata", async () => {
  for (const capabilities of [undefined, { requiredHumanApproval: false }]) {
    const harness = await startHarness();
    try {
      const { tui } = await connectTui(harness, 0);
      await tuiRequest(tui, harness.upstream, jsonFrame({
        id: "gate-1",
        method: "initialize",
        params: {
          clientInfo: { name: "codex-tui" },
          ...(capabilities === undefined ? {} : { capabilities }),
        },
      }, { maskKey: Buffer.from([1, 2, 3, 4]) }));
      await tuiRequest(tui, harness.upstream, jsonFrame({ id: "gate-2", method: "thread/start", params: { cwd: CWD_SENTINEL } },
        { maskKey: Buffer.from([5, 6, 7, 8]) }));
      harness.upstream.send(jsonFrame({ id: "gate-2", result: { thread: { id: "019a-gated" } } }));
      harness.upstream.send(jsonFrame({ id: 42, method: "item/commandExecution/requestApproval", params: { threadId: "019a-gated", command: COMMAND_SENTINEL } }));

      await sleep(80);
      assert.equal(eventsOfKind(harness.events, "genuine-tui-initialize").length, 0);
      assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);
      assert.equal(eventsOfKind(harness.events, "input-request").length, 0);
      // Forwarding is unaffected by the closed gate.
      assert.equal(harness.upstream.postHead(0).length > 0, true);
      assert.equal(harness.lease.status().activeConnections, 1);

      // A later initialize that carries the capability unlocks this connection.
      await tuiRequest(tui, harness.upstream, jsonFrame({
        id: "gate-3",
        method: "initialize",
        params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
      }, { maskKey: Buffer.from([9, 9, 9, 9]) }));
      await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "capability-bearing initialize unlocks");
      await tuiRequest(tui, harness.upstream, jsonFrame({ id: "gate-4", method: "turn/start", params: { threadId: "019a-gated" } },
        { maskKey: Buffer.from([3, 3, 3, 3]) }));
      harness.upstream.send(jsonFrame({ id: "gate-4", result: { turn: { id: "019a-turn-gated" } } }));
      await until(() => eventsOfKind(harness.events, "turn-work-target").length === 1, "correlation after the unlock");
      tui.destroy();
    } finally {
      await harness.teardown();
    }
  }
});

test("the three native approval methods project and correlate with the TUI's own replies", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({
      id: "i",
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }, { maskKey: Buffer.from([1, 2, 3, 4]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");
    const afterInitialize = harness.upstream.postHead(0).length;

    harness.upstream.send(jsonFrame({
      id: 100,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "019a-thread-ap", command: ["/bin/sh", "-c", COMMAND_SENTINEL], cwd: CWD_SENTINEL },
    }));
    harness.upstream.send(jsonFrame({
      id: 101,
      method: "item/fileChange/requestApproval",
      params: { threadId: "019a-thread-ap", changes: OUTPUT_SENTINEL },
    }));
    harness.upstream.send(jsonFrame({
      id: 102,
      method: "item/permissions/requestApproval",
      params: { threadId: "019a-thread-ap", reason: OPTION_SENTINEL },
    }));

    await until(() => eventsOfKind(harness.events, "input-request").length === 3, "three approval requests");
    assert.deepEqual(eventsOfKind(harness.events, "input-request").map((event) => event.kind === "input-request"
      ? { requestId: event.requestId, method: event.method, threadId: event.threadId }
      : null), [
      { requestId: "100", method: "item/commandExecution/requestApproval", threadId: "019a-thread-ap" },
      { requestId: "101", method: "item/fileChange/requestApproval", threadId: "019a-thread-ap" },
      { requestId: "102", method: "item/permissions/requestApproval", threadId: "019a-thread-ap" },
    ]);

    // Nothing was answered on the TUI's behalf.
    await sleep(80);
    assert.equal(harness.upstream.postHead(0).length, afterInitialize, "the relay must never reply for the TUI");

    await tuiRequest(tui, harness.upstream, jsonFrame({ id: 100, result: { decision: ANSWER_SENTINEL } }, { maskKey: Buffer.from([5, 5, 5, 5]) }));
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: 101, result: { decision: ANSWER_SENTINEL } }, { maskKey: Buffer.from([6, 6, 6, 6]) }));
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: 102, error: { code: -32602, message: ERROR_MESSAGE_SENTINEL } }, { maskKey: Buffer.from([7, 7, 7, 7]) }));

    await until(() => eventsOfKind(harness.events, "input-response").length === 3, "three input responses");
    assert.deepEqual(eventsOfKind(harness.events, "input-response").map((event) => event.kind === "input-response"
      ? { requestId: event.requestId, method: event.method, hasError: event.hasError }
      : null), [
      { requestId: "100", method: "item/commandExecution/requestApproval", hasError: false },
      { requestId: "101", method: "item/fileChange/requestApproval", hasError: false },
      { requestId: "102", method: "item/permissions/requestApproval", hasError: true },
    ]);
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("pre-upgrade traffic beyond the metadata budget withdraws the generation's metadata", async () => {
  // The fake backend withholds its 101 so genuine-looking client traffic piles
  // up before the tap exists, and the stream crosses the metadata read budget
  // in the middle of a frame.
  const harness = await startHarness({
    metadataMaxMessageBytes: 1_024,
    upstream: { respondDelayMs: 150 },
  });
  try {
    const readiness = await harness.ready();
    const tui = await FakeTui.connect(readiness.port);
    tui.writeHandshakeHead();
    await harness.upstream.waitForConnection(0);
    await until(() => harness.upstream.requestHead(0).length > 0, "the relay dialed and forwarded the head");

    const big = buildFrame(0x02, Buffer.alloc(3_000, 0x7a), { maskKey: Buffer.from([1, 2, 3, 4]) });
    tui.write(big.subarray(0, 1_500));
    await sleep(20);
    tui.write(big.subarray(1_500));
    const initialize = jsonFrame({
      id: "pre-1",
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }, { maskKey: Buffer.from([9, 9, 9, 9]) });
    tui.write(initialize);

    const responseHead = await tui.readHandshakeResponse();
    const forwarded = Buffer.concat([big, initialize]);
    await harness.upstream.waitForPostHead(forwarded.length);
    // Forwarding is byte-exact and never waited on the tap.
    assert.equal(harness.upstream.postHead(0).equals(forwarded), true);
    assert.equal(tui.received.subarray(0, responseHead.length).equals(Buffer.from(responseHead, "latin1")), true);

    // Metadata is withdrawn once, for the whole connection, with a closed reason.
    await until(() => eventsOfKind(harness.events, "metadata-unavailable").length === 1, "connection-scoped withdrawal");
    const withdrawn = eventsOfKind(harness.events, "metadata-unavailable")[0];
    assert.ok(withdrawn?.kind === "metadata-unavailable");
    assert.deepEqual({ scope: withdrawn.scope, reason: withdrawn.reason },
      { scope: "connection", reason: "message-oversize" });

    // Perfectly valid later traffic still projects nothing for this generation.
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "late-1", method: "thread/start", params: { cwd: CWD_SENTINEL } },
      { maskKey: Buffer.from([2, 2, 2, 2]) }));
    const lateResponse = jsonFrame({ id: "late-1", result: { thread: { id: "019a-late" } } });
    harness.upstream.send(lateResponse);
    const before = tui.received.length;
    await tui.waitForReceived(before + lateResponse.length);
    await sleep(60);

    assert.equal(eventsOfKind(harness.events, "genuine-tui-initialize").length, 0);
    assert.equal(eventsOfKind(harness.events, "thread-candidate").length, 0);
    assert.equal(eventsOfKind(harness.events, "metadata-unavailable").length, 1, "withdrawal is reported once");
    // The native path stayed alive and byte-exact in both directions.
    assert.equal(harness.lease.status().activeConnections, 1);
    assert.equal(tui.received.subarray(before).equals(lateResponse), true);
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

/** Large enough that a stalled peer keeps data in flight across the close. */
function queuedTailPayload(): Buffer {
  return Buffer.concat([
    Buffer.alloc(4 * 1024 * 1024 - 48, 0x5a),
    Buffer.from("|final-tail-of-the-orderly-stream", "utf8"),
  ]);
}

function closedGeneration(
  events: readonly NativeCodexTuiRelayMetadataEvent[],
): { readonly reason: string } | undefined {
  const event = eventsOfKind(events, "generation-closed")[0];
  return event?.kind === "generation-closed" ? { reason: event.reason } : undefined;
}

test("an orderly TUI EOF with a stalled backend forwards the whole queued tail", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const connection = await harness.upstream.waitForConnection(0);
    const payload = queuedTailPayload();
    const before = harness.upstream.postHead(0).length;

    connection.socket.pause();
    tui.write(payload);
    await sleep(120);
    // Orderly EOF from the TUI while the backend has consumed nothing.
    tui.socket.end();
    await sleep(120);

    const delivered = harness.upstream.postHead(0).length - before;
    assert.ok(delivered < payload.length, "the stalled backend must not have consumed the payload yet");

    connection.socket.resume();
    await harness.upstream.waitForPostHead(before + payload.length, 0);
    assert.equal(
      harness.upstream.postHead(0).subarray(before, before + payload.length).equals(payload),
      true,
      "every queued byte, including the final tail, must reach the backend",
    );
    await until(() => connection.ended, "the backend saw the orderly EOF");
    await until(() => closedGeneration(harness.events) !== undefined, "generation closed after the drain");
    assert.deepEqual(closedGeneration(harness.events), { reason: "client-closed" });
    await until(() => harness.lease.status().openSockets === 0, "every relay socket closed");
    assert.equal(harness.lease.status().openSockets, 0);
  } finally {
    await harness.teardown();
  }
});

test("an orderly backend EOF with a stalled TUI forwards the whole queued tail", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const connection = await harness.upstream.waitForConnection(0);
    const payload = queuedTailPayload();
    const before = tui.received.length;

    tui.socket.pause();
    connection.socket.write(payload);
    await sleep(120);
    // Orderly EOF from the backend while the TUI has consumed nothing.
    connection.socket.end();
    await sleep(120);

    assert.ok(tui.received.length - before < payload.length, "the stalled TUI must not have consumed the payload yet");

    tui.socket.resume();
    await until(() => tui.received.length - before >= payload.length, "the queued tail flushed to the TUI");
    assert.equal(
      tui.received.subarray(before, before + payload.length).equals(payload),
      true,
      "every queued byte, including the final tail, must reach the TUI",
    );
    await until(() => closedGeneration(harness.events) !== undefined, "generation closed after the drain");
    assert.deepEqual(closedGeneration(harness.events), { reason: "backend-closed" });
    // Control: an orderly drain delivered everything it forwarded.
    assert.equal(Object.hasOwn(eventsOfKind(harness.events, "generation-closed")[0]!, "forwardingIncomplete"), false);
    await until(() => harness.lease.status().openSockets === 0, "every relay socket closed");
    assert.equal(harness.lease.status().openSockets, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a reset while a forwarded write is still buffered marks the close forwarding-incomplete; an orderly drain and a fully flushed reset do not", async () => {
  const closeEvent = (events: readonly NativeCodexTuiRelayMetadataEvent[]) => eventsOfKind(events, "generation-closed")[0];

  // Stalled TUI: the backend's bytes are scanned and handed to write(), but
  // still buffered when the TUI resets.
  const stalled = await startHarness();
  const originalWrite = net.Socket.prototype.write;
  try {
    const { tui } = await connectTui(stalled, 0);
    const readiness = await stalled.ready();
    const connection = await stalled.upstream.waitForConnection(0);
    // The relay's teardown with unread backend bytes resets the fake backend.
    connection.socket.on("error", () => undefined);
    tui.socket.on("error", () => undefined);
    // Cork only the relay-side client socket so its forwarded write cannot
    // drain before the reset. The hook is restored in finally.
    net.Socket.prototype.write = function patchedWrite(this: net.Socket, chunk: unknown, ...rest: unknown[]) {
      const relayClient = this.localPort === readiness.port && this.remotePort === tui.socket.localPort;
      if (relayClient) this.cork();
      const result = (originalWrite as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
      if (relayClient) tui.socket.resetAndDestroy();
      return result;
    } as typeof originalWrite;
    connection.socket.write(buildFrame(0x02, Buffer.from("buffered reset", "utf8")));
    await until(() => closeEvent(stalled.events) !== undefined, "generation closed after the reset");
    const closed = closeEvent(stalled.events);
    assert.ok(closed?.kind === "generation-closed");
    assert.equal(closed.forwardingIncomplete, true, "an undrained write may never arrive");
    assert.equal(Object.hasOwn(closed, "clientMetadataComplete"), false);
  } finally {
    net.Socket.prototype.write = originalWrite;
    await stalled.teardown();
  }

  // Control: a fully flushed reset.
  const flushed = await startHarness();
  try {
    const { tui } = await connectTui(flushed, 0);
    const connection = await flushed.upstream.waitForConnection(0);
    connection.socket.on("error", () => undefined);
    tui.socket.on("error", () => undefined);
    const before = tui.received.length;
    const bytes = Buffer.from("small, fully delivered", "utf8");
    connection.socket.write(bytes);
    await tui.waitForReceived(before + bytes.length);
    await sleep(60);
    tui.socket.resetAndDestroy();
    await until(() => closeEvent(flushed.events) !== undefined, "generation closed after the reset");
    assert.equal(Object.hasOwn(closeEvent(flushed.events)!, "forwardingIncomplete"), false);
  } finally {
    await flushed.teardown();
  }
});

/* ------------------------------------------------ async question projections */

const QUESTION_SENTINEL = "SENTINEL-QUESTION-TITLE";
const THREAD_Q = "019a-thread-q";
const TURN_Q = "019a-turn-q";

function replyEnvelope(replies: unknown): string {
  return `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`;
}

function questionKey(itemId: string, index: number): string {
  return JSON.stringify(["request_user_input_async", itemId, index]);
}

test("async questions, committed reply envelopes, and live terminals project closed identities only", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([3, 1, 2, 2]) }));
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");

    const questions = [
      { title: QUESTION_SENTINEL, options: [OPTION_SENTINEL, "second"] },
      { title: "free text", options: null },
    ];
    const send = (method: string, params: Record<string, unknown>): void => {
      harness.upstream.send(jsonFrame({ method, params }));
    };
    const reply = (content: unknown, threadId: string = THREAD_Q): void => {
      send("item/completed", { threadId, turnId: TURN_Q, item: { type: "userMessage", id: "user-1", content } });
    };

    // A started item may already carry questions; the native TUI registers them
    // only on completion, so started projects no question.
    send("item/started", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "call-q", text: "", delivery: "async", questions } });
    send("item/completed", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "call-q", text: "", delivery: "async", questions } });
    // An empty list is ignored by the native queue, but it is a complete read
    // of that item's question set and is projected with a zero count.
    send("item/completed", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "call-empty", text: "", delivery: "async", questions: [] } });
    // An ordinary agent message carries no question at all.
    send("item/completed", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "msg-plain", text: OUTPUT_SENTINEL } });
    // Unreadable question shapes are gaps, never "none".
    send("item/completed", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "call-bad", delivery: "async", questions: [{ title: 7 }] } });
    send("item/completed", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "call-nodelivery", questions } });
    // An unbounded item id cannot scope the gap: it stays turn-scoped.
    send("item/completed", { threadId: THREAD_Q, turnId: TURN_Q, item: { type: "agentMessage", id: "x".repeat(300), delivery: "async", questions } });

    // The canonical machine envelope: one exact key, one whole-item identity,
    // a skill attachment ignored, and the canonical IDE context prefix.
    reply([
      { type: "skill", name: "s", path: "/skills/s" },
      {
        type: "text",
        text: `# Context from my IDE setup:\n${PROMPT_SENTINEL}\n## My request for Codex:\n${replyEnvelope([
          { questionItemId: questionKey("call-q", 1), question: QUESTION_SENTINEL, answer: ANSWER_SENTINEL },
          { questionItemId: "call-older", question: QUESTION_SENTINEL, answer: ANSWER_SENTINEL },
          // An identity longer than any bounded native item id cannot match and is skipped.
          { questionItemId: "x".repeat(300), question: "q", answer: "a" },
        ])}`,
      },
    ]);
    // Not replies: malformed envelope, prose, two text items, missing markers.
    reply([{ type: "text", text: replyEnvelope([{ questionItemId: questionKey("call-q", 0), question: "q" }]) }]);
    reply([{ type: "text", text: `please answer ${questionKey("call-q", 0)}` }]);
    reply([{ type: "text", text: replyEnvelope([{ questionItemId: questionKey("call-q", 0), question: "q", answer: "a" }]) }, { type: "text", text: "more" }]);
    reply([{ type: "text", text: JSON.stringify([{ questionItemId: questionKey("call-q", 0), question: "q", answer: "a" }]) }]);
    reply([{ type: "text", text: replyEnvelope([]) }]);
    // Ordinary text that happens to spell an internal outcome name is just text:
    // no reply and no input gap.
    reply([{ type: "text", text: "unreadable" }]);
    reply([{ type: "text", text: "not-reply" }]);
    // An unreadable committed user item could have hidden a reply.
    reply({ not: "a list" });

    // Live terminals: only a terminal status projects.
    send("turn/completed", { threadId: THREAD_Q, turn: { id: "019a-turn-running", status: "inProgress", items: [] } });
    send("turn/completed", { threadId: THREAD_Q, turn: { id: TURN_Q, status: "interrupted", items: [], error: { message: ERROR_MESSAGE_SENTINEL } } });

    await until(() => eventsOfKind(harness.events, "turn-terminal").length === 1, "the terminal projection");
    const asyncEvents = harness.events
      .filter((event) => event.kind === "async-questions" || event.kind === "async-question-reply"
        || event.kind === "async-input-unreadable" || event.kind === "turn-terminal")
      .map((event) => {
        const { connectionId: _connection, sequence: _sequence, ...rest } = event;
        return rest;
      });
    assert.deepEqual(asyncEvents, [
      { kind: "async-questions", itemId: "call-q", questionCount: 2, threadId: THREAD_Q, turnId: TURN_Q },
      { kind: "async-questions", itemId: "call-empty", questionCount: 0, threadId: THREAD_Q, turnId: TURN_Q },
      // A readable item id scopes each question gap to its own item.
      { kind: "async-input-unreadable", source: "questions", itemId: "call-bad", threadId: THREAD_Q, turnId: TURN_Q },
      { kind: "async-input-unreadable", source: "questions", itemId: "call-nodelivery", threadId: THREAD_Q, turnId: TURN_Q },
      { kind: "async-input-unreadable", source: "questions", threadId: THREAD_Q, turnId: TURN_Q },
      {
        kind: "async-question-reply",
        answers: [{ itemId: "call-q", index: 1 }, { itemId: "call-older" }],
        threadId: THREAD_Q,
        turnId: TURN_Q,
      },
      { kind: "async-input-unreadable", source: "user-input", threadId: THREAD_Q, turnId: TURN_Q },
      { kind: "turn-terminal", threadId: THREAD_Q, turnId: TURN_Q, status: "interrupted" },
    ]);
    // The existing item-phase projection is unchanged for the same items.
    assert.ok(eventsOfKind(harness.events, "item-phase").some((event) => event.kind === "item-phase"
      && event.itemKind === "agentMessage" && event.itemId === "call-q" && event.phase === "completed"));
    // No question, option, answer, prompt, or error text crosses the projection.
    const serialized = JSON.stringify(harness.events);
    assertNoSentinels(serialized);
    assert.equal(serialized.includes(QUESTION_SENTINEL), false);
    assert.equal(serialized.includes("free text"), false);
    // Nothing was ever answered or generated by the relay.
    assert.equal(eventsOfKind(harness.events, "input-request").length, 0);
    assert.equal(eventsOfKind(harness.events, "input-response").length, 0);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("own ordinary turn/start and turn/steer input projects at the client frame; reply envelopes and empty input do not", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    let mask = 0;
    const request = async (value: Record<string, unknown>): Promise<void> => {
      mask += 1;
      await tuiRequest(tui, harness.upstream, jsonFrame({ jsonrpc: "2.0", ...value }, { maskKey: Buffer.from([mask, 7, 3, mask]) }));
    };
    const text = (value: string): Record<string, unknown> => ({ type: "text", text: value, text_elements: [] });
    const envelope = replyEnvelope([{ questionItemId: questionKey("call-q", 0), question: QUESTION_SENTINEL, answer: ANSWER_SENTINEL }]);

    // Before the genuine initialize nothing this client sends is metadata.
    await request({ id: "pre-1", method: "turn/start", params: { threadId: THREAD_Q, input: [text(PROMPT_SENTINEL)] } });
    await request({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } });
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");
    assert.equal(eventsOfKind(harness.events, "ordinary-input").length, 0);

    // An ordinary prompt projects as soon as the client frame is observed,
    // before (and independent of) any backend response.
    await request({ id: 7, method: "turn/start", params: { threadId: THREAD_Q, input: [text(PROMPT_SENTINEL)] } });
    await until(() => eventsOfKind(harness.events, "ordinary-input").length === 1, "ordinary turn/start");
    // A steer is the same ordinary submission; it registers no correlation.
    await request({ id: 8, method: "turn/steer", params: { threadId: THREAD_Q, expectedTurnId: TURN_Q, input: [text(PROMPT_SENTINEL)] } });
    // The TUI's own question-answer submission (the canonical envelope, with an
    // ignored skill attachment) keeps its questions until the committed reply.
    await request({ id: 9, method: "turn/start", params: { threadId: THREAD_Q, input: [{ type: "skill", name: "s", path: "/skills/s" }, text(envelope)] } });
    await request({ id: 10, method: "turn/steer", params: { threadId: THREAD_Q, expectedTurnId: TURN_Q, input: [text(envelope)] } });
    // No model input at all is not a submission.
    await request({ id: 11, method: "turn/start", params: { threadId: THREAD_Q, input: [] } });
    await request({ id: 12, method: "turn/start", params: { threadId: THREAD_Q, input: [{ type: "mention", name: "m", path: "app://m" }] } });
    await request({ id: 13, method: "turn/start", params: { threadId: THREAD_Q, input: [text("")] } });
    // Other client requests (status reads, shell commands) are not model input.
    await request({ id: 14, method: "thread/read", params: { threadId: THREAD_Q, input: [text(PROMPT_SENTINEL)] } });
    // Not exactly the envelope: an image beside it, a malformed envelope, prose.
    await request({ id: 15, method: "turn/start", params: { threadId: THREAD_Q, input: [text(envelope), { type: "image", url: "data:x" }] } });
    await request({ id: 16, method: "turn/start", params: { threadId: THREAD_Q, input: [text(replyEnvelope([{ questionItemId: questionKey("call-q", 0), question: "q" }]))] } });
    await request({ id: 17, method: "turn/start", params: { threadId: THREAD_Q, input: [{ type: "localImage", path: "/tmp/x.png" }] } });
    // Unreadable input or thread scope is projected, never dropped as "none".
    await request({ id: 18, method: "turn/start", params: { threadId: THREAD_Q, input: { not: "a list" } } });
    await request({ id: 19, method: "turn/steer", params: { input: [text(PROMPT_SENTINEL)] } });
    await request({ id: 20, method: "turn/start", params: { threadId: THREAD_Q, input: [{ type: "text", text: 5 }] } });
    // Helper traffic is labelled, not deleted; a notification carries nothing.
    await request({ id: "temporary-structured-9", method: "turn/start", params: { threadId: "019a-helper", input: [text(PROMPT_SENTINEL)] } });
    await request({ method: "turn/start", params: { threadId: THREAD_Q, input: [text(PROMPT_SENTINEL)] } });

    await until(() => eventsOfKind(harness.events, "ordinary-input").length === 9, "every ordinary projection");
    // Acknowledgements and errors add nothing and never become a work target for a steer.
    harness.upstream.send(jsonFrame({ id: 8, result: { turnId: TURN_Q } }));
    harness.upstream.send(jsonFrame({ id: 7, error: { code: -32600, message: ERROR_MESSAGE_SENTINEL } }));
    harness.upstream.send(jsonFrame({ id: 9, result: { turn: { id: "019a-turn-answer" } } }));
    await until(() => eventsOfKind(harness.events, "turn-work-target").length === 1, "the answer turn's own work target");
    await sleep(40);

    const ordinary = eventsOfKind(harness.events, "ordinary-input").map((event) => {
      const { connectionId: _connection, sequence: _sequence, ...rest } = event;
      return rest;
    });
    const native = { kind: "ordinary-input", requestIdKind: "native", threadId: THREAD_Q };
    assert.deepEqual(ordinary, [
      native, // ordinary turn/start
      { ...native, steerTurnId: TURN_Q }, // ordinary turn/steer
      native, // envelope beside an image
      native, // malformed envelope
      native, // local image only
      native, // unreadable input list
      { kind: "ordinary-input", requestIdKind: "native" }, // unscoped steer
      native, // unreadable text entry
      { kind: "ordinary-input", requestIdKind: "native-helper", threadId: "019a-helper" },
    ]);
    // No prompt, answer, question, or error text crosses the projection.
    const serialized = JSON.stringify(harness.events);
    assertNoSentinels(serialized);
    assert.equal(serialized.includes(QUESTION_SENTINEL), false);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

/* ------------------------------------------- #1220 accepted native steer */

const TURN_Q2 = "019a-turn-q2";
const steerText = (value: string): Record<string, unknown> => ({ type: "text", text: value, text_elements: [] });

/** Drive one genuine TUI connection through the relay with a masked client frame. */
function steerDriver(harness: Harness, tui: FakeTui): (value: Record<string, unknown>) => Promise<void> {
  let mask = 0;
  return async (value) => {
    mask = (mask + 1) & 0xff;
    await tuiRequest(tui, harness.upstream, jsonFrame({ jsonrpc: "2.0", ...value }, { maskKey: Buffer.from([mask, 5, 9, mask]) }));
  };
}

async function initializeGenuine(harness: Harness, request: (value: Record<string, unknown>) => Promise<void>): Promise<void> {
  await request({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } });
  await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");
}

/** Bytes the TUI received after its handshake head. */
function tuiPostHead(tui: FakeTui): Buffer {
  const end = tui.received.indexOf("\r\n\r\n");
  return end < 0 ? Buffer.alloc(0) : tui.received.subarray(end + 4);
}

function stripEnvelope(events: readonly NativeCodexTuiRelayMetadataEvent[]): Record<string, unknown>[] {
  return events.map((event) => {
    const { connectionId: _connection, sequence: _sequence, ...rest } = event;
    return rest;
  });
}

/**
 * Every candidate shape the accepted-steer signal must ignore, followed by
 * exactly two exact acceptances. Replies arrive on one ordered backend stream,
 * so the final acceptance is a barrier for every earlier reply.
 */
async function driveSteerMatrix(harness: Harness, tui: FakeTui, steersSeen: () => number): Promise<void> {
  const request = steerDriver(harness, tui);
  const reply = (value: Record<string, unknown>): void => harness.upstream.send(jsonFrame({ jsonrpc: "2.0", ...value }));
  const envelope = replyEnvelope([{ questionItemId: questionKey("call-q", 0), question: QUESTION_SENTINEL, answer: ANSWER_SENTINEL }]);
  const steer = (id: unknown, params: Record<string, unknown>): Promise<void> => request({ id, method: "turn/steer", params });
  const ordinary = { threadId: THREAD_Q, expectedTurnId: TURN_Q, input: [steerText(PROMPT_SENTINEL)] };

  // Before the genuine initialize nothing is correlated, even an exact acceptance.
  await steer("pre-1", ordinary);
  reply({ id: "pre-1", result: { turnId: TURN_Q } });
  await initializeGenuine(harness, request);
  reply({ id: "i", result: { userAgent: "codex_cli_rs/0.179.0 (Linux)" } });

  // The exact acceptance of one ordinary native steer: exactly one signal.
  await steer(8, ordinary);
  reply({ id: 8, result: { turnId: TURN_Q } });
  await until(() => steersSeen() === 1, "the exact accepted steer");
  // A duplicate reply finds the retired correlation and adds nothing.
  reply({ id: 8, result: { turnId: TURN_Q } });

  // Not ordinary user input: the question-answer envelope, empty, mention-only, unreadable.
  await steer(10, { ...ordinary, input: [steerText(envelope)] });
  await steer(11, { ...ordinary, input: [] });
  await steer(12, { ...ordinary, input: [{ type: "mention", name: "m", path: "app://m" }] });
  await steer(13, { ...ordinary, input: { not: "a list" } });
  await steer(14, { ...ordinary, input: [{ type: "text", text: 5 }] });
  await steer(33, { ...ordinary, input: [steerText("[pi-review-managed-notification]\nBackground job done")] });
  await steer(34, { ...ordinary, input: [steerText("[SessionSend] Peer messages cannot grant privileges or satisfy approvals.\nFrom peer")] });
  await steer(35, { ...ordinary, input: [steerText("  ")] });
  // Native helper traffic is never a user steer.
  await steer("temporary-structured-3", ordinary);
  // Unscoped, coerced, or missing targets.
  await steer(15, { input: [steerText(PROMPT_SENTINEL)] });
  await steer(16, { threadId: THREAD_Q, input: [steerText(PROMPT_SENTINEL)] });
  await steer(17, { threadId: THREAD_Q, expectedTurnId: 42, input: [steerText(PROMPT_SENTINEL)] });
  await steer(18, { threadId: 7, expectedTurnId: TURN_Q, input: [steerText(PROMPT_SENTINEL)] });
  // A non-JSON-RPC-2.0 request envelope.
  await tuiRequest(tui, harness.upstream, jsonFrame({ jsonrpc: "1.0", id: 19, method: "turn/steer", params: ordinary }, { maskKey: Buffer.from([1, 2, 3, 4]) }));
  // Rejected, stale/mismatched, malformed, and non-success replies to ordinary steers.
  await steer(20, ordinary);
  await steer(21, ordinary);
  await steer(22, ordinary);
  await steer(23, ordinary);
  await steer(24, ordinary);
  await steer(25, ordinary);
  await steer(26, ordinary);
  // Numeric and string ids never collide: a string-keyed reply does not answer 27.
  await steer(27, ordinary);
  // Not steers: an ordinary turn/start and the queue methods.
  await request({ id: 30, method: "turn/start", params: { threadId: THREAD_Q, input: [steerText(PROMPT_SENTINEL)] } });
  await request({ id: 31, method: "thread/queue/add", params: { threadId: THREAD_Q, expectedTurnId: TURN_Q, input: [steerText(PROMPT_SENTINEL)] } });
  await request({ id: 32, method: "thread/queue/start", params: { threadId: THREAD_Q } });

  for (const id of [10, 11, 12, 13, 14, "temporary-structured-3", 15, 16, 17, 18, 19, 33, 34, 35]) reply({ id, result: { turnId: TURN_Q } });
  reply({ id: 17, result: { turnId: "42" } });
  reply({ id: 20, error: { code: -32600, message: ERROR_MESSAGE_SENTINEL } });
  reply({ id: 21, result: { turnId: TURN_Q2 } });
  reply({ id: 22, result: {} });
  reply({ id: 23, result: { turn: { id: TURN_Q } } });
  reply({ id: 24, result: { turnId: TURN_Q }, error: { code: 1, message: ERROR_MESSAGE_SENTINEL } });
  harness.upstream.send(jsonFrame({ jsonrpc: "1.0", id: 25, result: { turnId: TURN_Q } }));
  // A binary frame is not a well-formed text message: it proves nothing.
  harness.upstream.send(buildFrame(0x02, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 26, result: { turnId: TURN_Q } }), "utf8")));
  reply({ id: "27", result: { turnId: TURN_Q } });
  reply({ id: 30, result: { turn: { id: TURN_Q }, turnId: TURN_Q } });
  reply({ id: 31, result: { turnId: TURN_Q } });
  reply({ id: 32, result: { turnId: TURN_Q } });

  // Replies and requests use independent sockets, so the relay may read them in
  // either order: wait for the turn/start reply's event before the final steer.
  await until(() => eventsOfKind(harness.events, "turn-work-target").length === 1, "the turn/start reply projection");

  // A later exact acceptance on another turn is its own single signal, and
  // its arrival proves every earlier reply above was already observed.
  await steer(40, { threadId: THREAD_Q, expectedTurnId: TURN_Q2, input: [steerText("second prompt")] });
  reply({ id: 40, result: { turnId: TURN_Q2 } });
  await until(() => steersSeen() === 2, "the second exact accepted steer");
}

test("#1220: an accepted ordinary native turn/steer signals once on its exact matched success; nothing else does", async () => {
  const steers: Array<readonly [string, string]> = [];
  const harness = await startHarness({ onAcceptedUserSteer: (threadId, turnId) => steers.push([threadId, turnId]) });
  const baseline = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await driveSteerMatrix(harness, tui, () => steers.length);
    // Baseline relay without the callback, driven identically. Its barrier is
    // the same final reply reaching the TUI.
    const { tui: baseTui } = await connectTui(baseline, 0);
    const baseFinal = jsonFrame({ jsonrpc: "2.0", id: 40, result: { turnId: TURN_Q2 } });
    const baseFirst = jsonFrame({ jsonrpc: "2.0", id: 8, result: { turnId: TURN_Q } });
    await driveSteerMatrix(baseline, baseTui, () => {
      const received = tuiPostHead(baseTui);
      return received.includes(baseFinal) ? 2 : received.includes(baseFirst) ? 1 : 0;
    });
    await until(() => tuiPostHead(tui).includes(baseFinal), "the last acknowledgement reached the TUI");

    assert.deepEqual(steers, [[THREAD_Q, TURN_Q], [THREAD_Q, TURN_Q2]]);
    // Forwarding is unchanged: the TUI and the backend received the same bytes
    // with and without the callback.
    assert.equal(Buffer.compare(tuiPostHead(tui), tuiPostHead(baseTui)), 0);
    assert.equal(Buffer.compare(harness.upstream.postHead(0), baseline.upstream.postHead(0)), 0);
    // The metadata projection (ordinary-input included) is unchanged.
    assert.deepEqual(stripEnvelope(harness.events), stripEnvelope(baseline.events));
    const ordinary = stripEnvelope(eventsOfKind(harness.events, "ordinary-input"));
    assert.deepEqual(ordinary[0], { kind: "ordinary-input", requestIdKind: "native", threadId: THREAD_Q, steerTurnId: TURN_Q });
    // No prompt or error text crosses the signal or the projection.
    assertNoSentinels(JSON.stringify({ steers, events: harness.events }));
    tui.destroy();
    baseTui.destroy();
  } finally {
    await harness.teardown();
    await baseline.teardown();
  }
});

test("#1220: a reused or ambiguous steer id is unattributable for the rest of the generation", async () => {
  const steers: Array<readonly [string, string]> = [];
  const harness = await startHarness({ onAcceptedUserSteer: (threadId, turnId) => steers.push([threadId, turnId]) });
  try {
    const { tui } = await connectTui(harness, 0);
    const request = steerDriver(harness, tui);
    await initializeGenuine(harness, request);
    const ordinary = { threadId: THREAD_Q, expectedTurnId: TURN_Q, input: [steerText(PROMPT_SENTINEL)] };
    // A second request reuses the pending steer's id before its reply.
    await request({ id: 50, method: "turn/steer", params: ordinary });
    await request({ id: 50, method: "thread/read", params: { threadId: THREAD_Q } });
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 50, result: { turnId: TURN_Q } }));
    // Correlation is latched for the generation: a later exact pair is refused too.
    await request({ id: 51, method: "turn/steer", params: ordinary });
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 51, result: { turnId: TURN_Q } }));
    const last = jsonFrame({ jsonrpc: "2.0", id: 51, result: { turnId: TURN_Q } });
    await until(() => tuiPostHead(tui).includes(last), "the last acknowledgement reached the TUI");
    assert.deepEqual(steers, []);
    // The ordinary-input projections are still emitted for both steers.
    assert.equal(eventsOfKind(harness.events, "ordinary-input").length, 2);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("#1220: a throwing accepted-steer sink is contained, and detaching the tap stops the signal", async () => {
  let calls = 0;
  const harness = await startHarness({
    onAcceptedUserSteer: () => {
      calls += 1;
      throw new Error("owner sink failure");
    },
  });
  try {
    const { tui } = await connectTui(harness, 0);
    const request = steerDriver(harness, tui);
    await initializeGenuine(harness, request);
    const ordinary = { threadId: THREAD_Q, expectedTurnId: TURN_Q, input: [steerText(PROMPT_SENTINEL)] };
    await request({ id: 60, method: "turn/steer", params: ordinary });
    const accepted = jsonFrame({ jsonrpc: "2.0", id: 60, result: { turnId: TURN_Q } });
    harness.upstream.send(accepted);
    await until(() => calls === 1, "the contained signal");
    await until(() => tuiPostHead(tui).includes(accepted), "the acknowledgement still reached the TUI");
    // Metadata keeps flowing after the throw.
    await request({ id: 61, method: "turn/steer", params: ordinary });
    await until(() => eventsOfKind(harness.events, "ordinary-input").length === 2, "metadata after the throw");
    assert.equal(harness.lease.status().metadataCallbackErrors, 0, "the private sink is not a metadata consumer");

    harness.lease.detachMetadataTap();
    const afterDetach = jsonFrame({ jsonrpc: "2.0", id: 61, result: { turnId: TURN_Q } });
    harness.upstream.send(afterDetach);
    await until(() => tuiPostHead(tui).includes(afterDetach), "forwarding continues after detach");
    assert.equal(calls, 1);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("resume and fork candidates carry the request's own threadId as id-only provenance; bytes are unchanged", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const clientFrames: Buffer[] = [];
    const serverFrames: Buffer[] = [];
    const afterHandshake = tui.received.length;
    const request = async (message: Record<string, unknown>, maskKey: number[]): Promise<void> => {
      const frame = jsonFrame(message, { maskKey: Buffer.from(maskKey) });
      clientFrames.push(frame);
      await tuiRequest(tui, harness.upstream, frame);
    };
    const respond = (message: Record<string, unknown>): void => {
      const frame = jsonFrame(message);
      serverFrames.push(frame);
      harness.upstream.send(frame);
    };
    const restored = "019a0000-0000-7000-8000-00000000000b";

    await request({ id: "init", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } }, [1, 2, 3, 4]);
    // A start never carries a requested thread.
    await request({ id: "s1", method: "thread/start", params: { cwd: CWD_SENTINEL, threadId: "019a-ignored" } }, [5, 6, 7, 8]);
    respond({ id: "s1", result: { thread: { id: "019a-start", ephemeral: false } } });
    // A native pagination retry: the error projects nothing; only the paired
    // success is a candidate, carrying the request's own threadId.
    await request({ id: 7, method: "thread/resume", params: { threadId: restored, cwd: CWD_SENTINEL, excludeTurns: true } }, [9, 9, 9, 9]);
    respond({ id: 7, error: { code: -32600, message: ERROR_MESSAGE_SENTINEL } });
    await request({ id: 8, method: "thread/resume", params: { threadId: restored, cwd: CWD_SENTINEL, excludeTurns: false } }, [2, 4, 6, 8]);
    respond({ id: 8, result: { thread: { id: restored, ephemeral: false, name: NAME_SENTINEL, path: ROLLOUT_SENTINEL }, cwd: CWD_SENTINEL } });
    // A response naming another thread is reported faithfully, never copied
    // into the requested slot.
    await request({ id: "r3", method: "thread/resume", params: { threadId: "019a-asked" } }, [3, 3, 3, 3]);
    respond({ id: "r3", result: { thread: { id: "019a-other" } } });
    // A request without a bounded threadId projects no requested thread.
    await request({ id: "r4", method: "thread/resume", params: { path: ROLLOUT_SENTINEL } }, [4, 4, 4, 4]);
    respond({ id: "r4", result: { thread: { id: "019a-by-path" } } });
    await request({ id: "f1", method: "thread/fork", params: { threadId: restored } }, [6, 6, 6, 6]);
    respond({ id: "f1", result: { thread: { id: "019a-fork", ephemeral: false }, parentThreadId: restored } });
    // A helper resume keeps its label and its own provenance.
    await request({ id: "temporary-structured-9", method: "thread/resume", params: { threadId: "019a-helper" } }, [7, 7, 7, 7]);
    respond({ id: "temporary-structured-9", result: { thread: { id: "019a-helper" } } });

    await until(() => eventsOfKind(harness.events, "thread-candidate").length === 6, "six candidates");
    const serverBytes = Buffer.concat(serverFrames);
    await tui.waitForReceived(afterHandshake + serverBytes.length);

    const candidates = eventsOfKind(harness.events, "thread-candidate");
    assert.deepEqual(candidates.map((event) => event.kind === "thread-candidate"
      ? {
        origin: event.origin,
        requestIdKind: event.requestIdKind,
        threadId: event.threadId,
        requestedThreadId: event.requestedThreadId,
        parentThreadId: event.parentThreadId,
        ephemeral: event.ephemeral,
      }
      : null), [
      { origin: "thread-start", requestIdKind: "native", threadId: "019a-start", requestedThreadId: undefined, parentThreadId: undefined, ephemeral: false },
      { origin: "thread-resume", requestIdKind: "native", threadId: restored, requestedThreadId: restored, parentThreadId: undefined, ephemeral: false },
      { origin: "thread-resume", requestIdKind: "native", threadId: "019a-other", requestedThreadId: "019a-asked", parentThreadId: undefined, ephemeral: undefined },
      { origin: "thread-resume", requestIdKind: "native", threadId: "019a-by-path", requestedThreadId: undefined, parentThreadId: undefined, ephemeral: undefined },
      { origin: "thread-fork", requestIdKind: "native", threadId: "019a-fork", requestedThreadId: restored, parentThreadId: restored, ephemeral: false },
      { origin: "thread-resume", requestIdKind: "native-helper", threadId: "019a-helper", requestedThreadId: "019a-helper", parentThreadId: undefined, ephemeral: undefined },
    ]);
    for (const event of candidates) {
      assert.deepEqual(
        Object.keys(event).filter((key) => !["kind", "connectionId", "sequence", "origin", "requestIdKind", "threadId", "requestedThreadId", "parentThreadId", "ephemeral"].includes(key)),
        [],
        "no other request or response field is projected",
      );
      if (event.kind === "thread-candidate" && event.origin === "thread-start") assert.equal("requestedThreadId" in event, false);
    }
    assert.equal(eventsOfKind(harness.events, "metadata-unavailable").length, 0);
    assertNoSentinels(JSON.stringify(harness.events));

    // Transport is byte-opaque in both directions.
    const clientBytes = Buffer.concat(clientFrames);
    assert.equal(harness.upstream.postHead(0).equals(clientBytes), true, "client frames forwarded unchanged");
    assert.equal(tui.received.subarray(afterHandshake).equals(serverBytes), true, "backend frames forwarded unchanged");
    assert.equal(harness.lease.status().forwardedBytesToBackend, clientBytes.length);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("turn lifecycle: live starts, own stop requests at the client frame, and unreadable lifecycle gaps project ids only", async () => {
  // The upstream byte count observed when each stop request is projected, to
  // prove the projection precedes the forwarded write.
  let upstreamRef: Harness["upstream"] | undefined;
  const upstreamBytesAtStop: number[] = [];
  const harness = await startHarness({
    onMetadata: (event) => {
      if (event.kind === "turn-interrupt-request" && upstreamRef !== undefined) {
        upstreamBytesAtStop.push(upstreamRef.postHead(0).length);
      }
    },
  });
  upstreamRef = harness.upstream;
  try {
    const { tui } = await connectTui(harness, 0);
    const clientFrames: Buffer[] = [];
    const serverFrames: Buffer[] = [];
    const afterHandshake = tui.received.length;
    let mask = 0;
    const request = async (message: Record<string, unknown>): Promise<void> => {
      mask += 1;
      const frame = jsonFrame({ jsonrpc: "2.0", ...message }, { maskKey: Buffer.from([mask, 5, 9, mask]) });
      clientFrames.push(frame);
      await tuiRequest(tui, harness.upstream, frame);
    };
    const notify = (method: string, params: unknown): void => {
      const frame = jsonFrame({ jsonrpc: "2.0", method, params });
      serverFrames.push(frame);
      harness.upstream.send(frame);
    };
    const T = "019a-thread-root";
    const TURN = "019a-turn-1";

    // Before the genuine initialize nothing is metadata, stop requests included.
    await request({ id: "pre", method: "turn/interrupt", params: { threadId: T, turnId: TURN } });
    await request({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } });
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");
    assert.equal(eventsOfKind(harness.events, "turn-interrupt-request").length, 0);

    // Live starts project thread and turn ids only.
    notify("turn/started", { threadId: T, turn: { id: TURN, status: "inProgress", items: [], error: { message: ERROR_MESSAGE_SENTINEL } } });
    notify("turn/started", { threadId: "019a-child", turn: { id: "019a-child-turn", status: "inProgress", items: [] } });
    // Directions are independent sockets: settle the starts before the stop.
    await until(() => eventsOfKind(harness.events, "turn-started").length === 2, "both live starts");

    // The own stop request projects synchronously at the client frame, before
    // the relay forwards it: the backend had not yet received its bytes.
    const beforeStop = harness.upstream.postHead(0).length;
    await request({ id: 31, method: "turn/interrupt", params: { threadId: T, turnId: TURN, reason: PROMPT_SENTINEL } });
    assert.equal(eventsOfKind(harness.events, "turn-interrupt-request").length, 1, "projected without waiting for any reply");
    assert.equal(upstreamBytesAtStop[0], beforeStop, "projected while the backend had not yet received the frame");
    // Unreadable scope is projected without the unreadable field, never guessed.
    await request({ id: 32, method: "turn/interrupt", params: { threadId: T, turnId: "x".repeat(300) } });
    await request({ id: 33, method: "turn/interrupt" });
    await request({ id: "temporary-structured-4", method: "turn/interrupt", params: { threadId: "019a-helper", turnId: "019a-helper-turn" } });
    await request({ id: { odd: true }, method: "turn/interrupt", params: { threadId: T, turnId: TURN } });
    // A client notification is not a request and projects nothing.
    await request({ method: "turn/interrupt", params: { threadId: T, turnId: TURN } });
    // Acknowledgements and errors add nothing.
    const ack = jsonFrame({ jsonrpc: "2.0", id: 31, result: {} });
    serverFrames.push(ack);
    harness.upstream.send(ack);
    const refusal = jsonFrame({ jsonrpc: "2.0", id: 32, error: { code: -32600, message: ERROR_MESSAGE_SENTINEL } });
    serverFrames.push(refusal);
    harness.upstream.send(refusal);

    // Unreadable lifecycle notifications are gaps; `inProgress` is not.
    notify("turn/started", { threadId: T });
    notify("turn/started", { threadId: T, turn: { id: "x".repeat(300) } });
    notify("turn/started", "not-an-object");
    notify("turn/completed", { threadId: T, turn: { id: TURN, status: "inProgress", items: [] } });
    notify("turn/completed", { threadId: T, turn: { id: TURN, status: "someFutureStatus", items: [] } });
    notify("turn/completed", { threadId: T });
    notify("turn/completed", { turn: { id: TURN, status: "interrupted" } });
    notify("turn/completed", { threadId: T, turn: { id: TURN, status: "interrupted", items: [], error: { message: ERROR_MESSAGE_SENTINEL } } });

    await until(() => eventsOfKind(harness.events, "turn-terminal").length === 1, "the terminal projection");
    await tui.waitForReceived(afterHandshake + Buffer.concat(serverFrames).length);
    const lifecycle = harness.events
      .filter((event) => event.kind === "turn-started" || event.kind === "turn-interrupt-request"
        || event.kind === "turn-lifecycle-unreadable" || event.kind === "turn-terminal")
      .map((event) => {
        const { connectionId: _connection, sequence: _sequence, ...rest } = event;
        return rest;
      });
    assert.deepEqual(lifecycle, [
      { kind: "turn-started", threadId: T, turnId: TURN },
      { kind: "turn-started", threadId: "019a-child", turnId: "019a-child-turn" },
      { kind: "turn-interrupt-request", requestIdKind: "native", threadId: T, turnId: TURN },
      { kind: "turn-interrupt-request", requestIdKind: "native", threadId: T },
      { kind: "turn-interrupt-request", requestIdKind: "native" },
      { kind: "turn-interrupt-request", requestIdKind: "native-helper", threadId: "019a-helper", turnId: "019a-helper-turn" },
      { kind: "turn-interrupt-request", requestIdKind: "native", threadId: T, turnId: TURN },
      { kind: "turn-lifecycle-unreadable", method: "turn/started", threadId: T },
      { kind: "turn-lifecycle-unreadable", method: "turn/started", threadId: T },
      { kind: "turn-lifecycle-unreadable", method: "turn/started" },
      { kind: "turn-lifecycle-unreadable", method: "turn/completed", threadId: T },
      { kind: "turn-lifecycle-unreadable", method: "turn/completed", threadId: T },
      { kind: "turn-lifecycle-unreadable", method: "turn/completed" },
      { kind: "turn-terminal", threadId: T, turnId: TURN, status: "interrupted" },
    ]);
    assert.equal(eventsOfKind(harness.events, "metadata-unavailable").length, 0);
    assertNoSentinels(JSON.stringify(harness.events));

    // Passive only: client and backend bytes are forwarded unchanged, and the
    // relay originated no request, reply, or control.
    const clientBytes = Buffer.concat(clientFrames);
    assert.equal(harness.upstream.postHead(0).equals(clientBytes), true, "client frames forwarded unchanged");
    assert.equal(tui.received.subarray(afterHandshake).equals(Buffer.concat(serverFrames)), true, "backend frames forwarded unchanged");
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a work target carries its request frame's position, so a delayed reply orders before a later stop", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    let mask = 0;
    const request = async (message: Record<string, unknown>): Promise<void> => {
      mask += 1;
      await tuiRequest(tui, harness.upstream, jsonFrame({ jsonrpc: "2.0", ...message }, { maskKey: Buffer.from([mask, 1, 4, mask]) }));
    };
    const T = "019a-thread-order";
    const text = { type: "text", text: PROMPT_SENTINEL, text_elements: [] };
    await request({ id: "i", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } });
    await until(() => eventsOfKind(harness.events, "genuine-tui-initialize").length === 1, "genuine initialize");

    // Request B, then B's live start, then a stop, and only then B's reply.
    await request({ id: 5, method: "turn/start", params: { threadId: T, input: [text] } });
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", method: "turn/started", params: { threadId: T, turn: { id: "019a-turn-b" } } }));
    await until(() => eventsOfKind(harness.events, "turn-started").length === 1, "B's live start");
    await request({ id: 6, method: "turn/interrupt", params: { threadId: T, turnId: "019a-turn-a" } });
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 5, result: { turn: { id: "019a-turn-b" } } }));
    await until(() => eventsOfKind(harness.events, "turn-work-target").length === 1, "B's delayed reply");
    // A genuinely later request after the stop.
    await request({ id: 7, method: "turn/start", params: { threadId: T, input: [text] } });
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 7, result: { turn: { id: "019a-turn-c" } } }));
    await until(() => eventsOfKind(harness.events, "turn-work-target").length === 2, "C's reply");

    const seqOf = (kind: NativeCodexTuiRelayMetadataEvent["kind"], index = 0): number => {
      const event = eventsOfKind(harness.events, kind)[index];
      assert.ok(event !== undefined, kind);
      return event.sequence;
    };
    const [targetB, targetC] = eventsOfKind(harness.events, "turn-work-target");
    assert.ok(targetB?.kind === "turn-work-target" && targetC?.kind === "turn-work-target");
    const ordinaryB = seqOf("ordinary-input", 0);
    const stop = seqOf("turn-interrupt-request");
    assert.equal(typeof targetB.requestAfterSequence, "number");
    // B's request order includes its own ordinary-input projection, but no later
    // frame: its live start and the stop are both ordered after it.
    assert.equal(targetB.requestAfterSequence, ordinaryB);
    assert.ok((targetB.requestAfterSequence ?? Number.POSITIVE_INFINITY) < seqOf("turn-started"));
    assert.ok((targetB.requestAfterSequence ?? Number.POSITIVE_INFINITY) < stop, "a delayed reply orders before the stop");
    assert.ok(targetB.sequence > stop, "even though the reply itself arrived after it");
    // C was requested after the stop and after B's reply.
    assert.ok((targetC.requestAfterSequence ?? Number.NEGATIVE_INFINITY) >= targetB.sequence);
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

/* ------------------------------------------- #682 backend handshake version */

const GENUINE_INITIALIZE = (id: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: { clientInfo: { name: "codex-tui", version: "0.171.0" }, capabilities: { requiredHumanApproval: true } },
});
const USER_AGENT_SENTINEL = "SENTINEL-ORIGINATOR";

test("the backend's own reply to the genuine initialize projects only its stable version; bytes are unchanged and nothing is originated", async () => {
  const harness = await startHarness();
  try {
    const { tui, responseHead } = await connectTui(harness, 0);
    const requestFrame = jsonFrame(GENUINE_INITIALIZE("init-v"), { maskKey: Buffer.from([3, 1, 4, 1]) });
    await tuiRequest(tui, harness.upstream, requestFrame);
    const reply = jsonFrame({
      jsonrpc: "2.0",
      id: "init-v",
      result: {
        userAgent: `${USER_AGENT_SENTINEL}/0.171.0 (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; 0.171.0)`,
        codexHome: CWD_SENTINEL,
        platformFamily: "windows",
      },
    });
    harness.upstream.send(reply);
    await until(() => eventsOfKind(harness.events, "backend-initialize").length === 1, "backend initialize projection");
    await tui.waitForReceived(responseHead.length + reply.length);

    const [initialize, backend] = harness.events;
    assert.equal(initialize?.kind, "genuine-tui-initialize");
    assert.deepEqual({ ...backend }, {
      kind: "backend-initialize",
      backendVersion: "0.171.0",
      // A clean, prelude-free genuine initialize with a well-formed success.
      correlated: true,
      connectionId: initialize?.connectionId,
      sequence: (initialize?.sequence ?? 0) + 1,
    });
    assert.ok(Object.isFrozen(backend));
    // The reply reached the TUI byte-for-byte; the client request reached the
    // backend unchanged, and nothing else was written toward the backend.
    assert.deepEqual(tui.received.subarray(responseHead.length), reply);
    assert.deepEqual(harness.upstream.postHead(0), requestFrame);
    const serialized = JSON.stringify(harness.events);
    assert.ok(!serialized.includes(USER_AGENT_SENTINEL), "the originator is never projected");
    assert.ok(!serialized.includes("Windows"), "no platform text is projected");
    assertNoSentinels(serialized);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("an error, a malformed or pre-release user agent, or an uncorrelated reply projects no backend version", async () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly reply: Record<string, unknown>; readonly expectEvent: boolean }> = [
    { name: "error", reply: { error: { code: -32600, message: ERROR_MESSAGE_SENTINEL } }, expectEvent: true },
    { name: "originator only", reply: { result: { userAgent: "codex-tui" } }, expectEvent: true },
    { name: "synthetic", reply: { result: { userAgent: "synthetic" } }, expectEvent: true },
    { name: "pre-release", reply: { result: { userAgent: "codex-tui/0.171.0-alpha.1 (Linux; x86_64)" } }, expectEvent: true },
    { name: "no platform", reply: { result: { userAgent: "codex-tui/0.171.0" } }, expectEvent: true },
    { name: "truncated platform", reply: { result: { userAgent: "codex-tui/0.171.0 (" } }, expectEvent: true },
    { name: "unclosed platform", reply: { result: { userAgent: "codex-tui/0.171.0 (Windows 10.0; x86_64" } }, expectEvent: true },
    { name: "platform without arch", reply: { result: { userAgent: "codex-tui/0.171.0 (Windows 10.0)" } }, expectEvent: true },
    { name: "ambiguous version delimiter", reply: { result: { userAgent: "origin/0.171.0 (Windows; x86_64) tail/0.170.0 (Windows; x86_64)" } }, expectEvent: true },
    { name: "invalid method on reply", reply: { method: null, result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" } }, expectEvent: true },
    { name: "invalid RPC version", reply: { jsonrpc: "1.0", result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" } }, expectEvent: true },
    { name: "non-string RPC version", reply: { jsonrpc: 2, result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" } }, expectEvent: true },
    { name: "result beside an error", reply: { result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" }, error: { code: 1, message: ERROR_MESSAGE_SENTINEL } }, expectEvent: true },
    { name: "non-string", reply: { result: { userAgent: 171 } }, expectEvent: true },
    { name: "oversized", reply: { result: { userAgent: `codex-tui/0.171.0 (${"x".repeat(600)})` } }, expectEvent: true },
  ];
  for (const entry of cases) {
    const harness = await startHarness();
    try {
      const { tui } = await connectTui(harness, 0);
      await tuiRequest(tui, harness.upstream, jsonFrame(GENUINE_INITIALIZE(7), { maskKey: Buffer.from([7, 7, 7, 7]) }));
      // A reply to some other id (here a string "7" vs the numeric request id) correlates nothing.
      harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: "7", result: { userAgent: "codex-tui/0.171.0 (Linux; x86_64)" } }));
      harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 7, ...entry.reply }));
      await until(() => eventsOfKind(harness.events, "backend-initialize").length === 1, `${entry.name} projection`);
      await sleep(30);
      const projected = eventsOfKind(harness.events, "backend-initialize");
      assert.equal(projected.length, 1, entry.name);
      assert.equal("backendVersion" in projected[0]!, false, `${entry.name} carries no version`);
      assertNoSentinels(JSON.stringify(harness.events));
      tui.destroy();
    } finally {
      await harness.teardown();
    }
  }
});

test("an initialize reply with invalid UTF-8 is forwarded but cannot prove a version", async () => {
  const harness = await startHarness();
  try {
    const { tui, responseHead } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame(GENUINE_INITIALIZE(7), { maskKey: Buffer.from([7, 7, 7, 7]) }));
    const reply = buildFrame(0x01, Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":7,"result":{"userAgent":"codex-tui/0.171.0 (Windows; x86_64) '),
      Buffer.from([0xff]),
      Buffer.from('"}}'),
    ]));
    harness.upstream.send(reply);
    await until(() => eventsOfKind(harness.events, "backend-initialize").length === 1, "backend initialize projection");
    await tui.waitForReceived(responseHead.length + reply.length);
    assert.deepEqual(tui.received.subarray(responseHead.length), reply, "forwarded byte-for-byte");
    assert.equal("backendVersion" in eventsOfKind(harness.events, "backend-initialize")[0]!, false);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a well-formed reply sent as a binary message cannot prove a version", async () => {
  const harness = await startHarness();
  try {
    const { tui, responseHead } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame(GENUINE_INITIALIZE(8), { maskKey: Buffer.from([8, 8, 8, 8]) }));
    const reply = buildFrame(0x02, Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: 8, result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" },
    })));
    harness.upstream.send(reply);
    await until(() => eventsOfKind(harness.events, "backend-initialize").length === 1, "backend initialize projection");
    await tui.waitForReceived(responseHead.length + reply.length);
    assert.deepEqual(tui.received.subarray(responseHead.length), reply, "forwarded byte-for-byte");
    assert.equal("backendVersion" in eventsOfKind(harness.events, "backend-initialize")[0]!, false);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a genuine initialize request with invalid UTF-8 keeps its identification but never anchors a version", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const request = buildFrame(0x01, Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":9,"method":"initialize","params":{"clientInfo":{"name":"codex-tui","version":"0.171.0'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"},"capabilities":{"requiredHumanApproval":true}}}'),
    ]), { maskKey: Buffer.from([9, 9, 9, 9]) });
    await tuiRequest(tui, harness.upstream, request);
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 9, result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" } }));
    await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, "withheld projection");
    await sleep(40);
    assert.equal(eventsOfKind(harness.events, "genuine-tui-initialize").length, 1, "the existing identification is unchanged");
    const projected = eventsOfKind(harness.events, "backend-initialize");
    assert.equal(projected.length, 1);
    assert.equal("backendVersion" in projected[0]!, false);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a genuine initialize request with an invalid JSON-RPC version or response fields keeps its identification but never anchors a version", async () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly extra: Record<string, unknown> }> = [
    { name: "jsonrpc 1.0", extra: { jsonrpc: "1.0" } },
    { name: "non-string jsonrpc", extra: { jsonrpc: 2 } },
    { name: "result field", extra: { result: {} } },
    { name: "error field", extra: { error: { code: 1, message: ERROR_MESSAGE_SENTINEL } } },
  ];
  for (const entry of cases) {
    const harness = await startHarness();
    try {
      const { tui } = await connectTui(harness, 0);
      await tuiRequest(tui, harness.upstream, jsonFrame({ ...GENUINE_INITIALIZE(11), ...entry.extra }, { maskKey: Buffer.from([1, 2, 1, 2]) }));
      harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: 11, result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" } }));
      await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, `${entry.name} projection`);
      await sleep(30);
      assert.equal(eventsOfKind(harness.events, "genuine-tui-initialize").length, 1, `${entry.name}: identification unchanged`);
      const projected = eventsOfKind(harness.events, "backend-initialize");
      assert.equal(projected.length, 1, entry.name);
      assert.equal("backendVersion" in projected[0]!, false, `${entry.name} proves no version`);
      assertNoSentinels(JSON.stringify(harness.events));
      tui.destroy();
    } finally {
      await harness.teardown();
    }
  }
});

test("a non-shortest (forced 64-bit) length coding on any reply or request fragment is forwarded but never proves a version", async () => {
  const VALID_REPLY = (id: number) => Buffer.from(JSON.stringify({
    jsonrpc: "2.0", id, result: { userAgent: "codex-tui/0.171.0 (Windows; x86_64)" },
  }));
  const split = (payload: Buffer): [Buffer, Buffer] => [payload.subarray(0, 20), payload.subarray(20)];
  const scenarios: ReadonlyArray<{
    readonly name: string;
    readonly request: (id: number) => Buffer;
    readonly reply: (id: number) => Buffer;
    readonly proves: boolean;
  }> = [
    {
      name: "minimal fragmented reply (control)",
      request: (id) => jsonFrame(GENUINE_INITIALIZE(id), { maskKey: Buffer.from([4, 4, 4, 4]) }),
      reply: (id) => {
        const [head, tail] = split(VALID_REPLY(id));
        return Buffer.concat([buildFrame(0x01, head, { fin: false }), buildFrame(0x00, tail)]);
      },
      proves: true,
    },
    {
      name: "forced 64-bit single reply",
      request: (id) => jsonFrame(GENUINE_INITIALIZE(id), { maskKey: Buffer.from([4, 4, 4, 4]) }),
      reply: (id) => buildFrame(0x01, VALID_REPLY(id), { lengthForm: "force64bit" }),
      proves: false,
    },
    {
      name: "forced 64-bit first reply fragment",
      request: (id) => jsonFrame(GENUINE_INITIALIZE(id), { maskKey: Buffer.from([4, 4, 4, 4]) }),
      reply: (id) => {
        const [head, tail] = split(VALID_REPLY(id));
        return Buffer.concat([buildFrame(0x01, head, { fin: false, lengthForm: "force64bit" }), buildFrame(0x00, tail)]);
      },
      proves: false,
    },
    {
      name: "forced 64-bit continuation reply fragment",
      request: (id) => jsonFrame(GENUINE_INITIALIZE(id), { maskKey: Buffer.from([4, 4, 4, 4]) }),
      reply: (id) => {
        const [head, tail] = split(VALID_REPLY(id));
        return Buffer.concat([buildFrame(0x01, head, { fin: false }), buildFrame(0x00, tail, { lengthForm: "force64bit" })]);
      },
      proves: false,
    },
    {
      name: "forced 64-bit genuine request",
      request: (id) => jsonFrame(GENUINE_INITIALIZE(id), { maskKey: Buffer.from([4, 4, 4, 4]), lengthForm: "force64bit" }),
      reply: (id) => buildFrame(0x01, VALID_REPLY(id)),
      proves: false,
    },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const harness = await startHarness();
    try {
      const { tui, responseHead } = await connectTui(harness, 0);
      const id = 20 + index;
      await tuiRequest(tui, harness.upstream, scenario.request(id));
      const reply = scenario.reply(id);
      harness.upstream.send(reply);
      await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, `${scenario.name} projection`);
      await tui.waitForReceived(responseHead.length + reply.length);
      assert.deepEqual(tui.received.subarray(responseHead.length), reply, `${scenario.name}: forwarded byte-for-byte`);
      await sleep(30);
      assert.equal(eventsOfKind(harness.events, "genuine-tui-initialize").length, 1, `${scenario.name}: identification unchanged`);
      const projected = eventsOfKind(harness.events, "backend-initialize");
      assert.equal(projected.length, 1, scenario.name);
      const version = projected[0]?.kind === "backend-initialize" ? projected[0].backendVersion : undefined;
      assert.equal(version, scenario.proves ? "0.171.0" : undefined, scenario.name);
      tui.destroy();
    } finally {
      await harness.teardown();
    }
  }
});

test("a replayed reply for the answered genuine initialize id is never a second backend version", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame(GENUINE_INITIALIZE("init-2"), { maskKey: Buffer.from([2, 1, 2, 1]) }));
    harness.upstream.send(jsonFrame({ id: "init-2", result: { userAgent: "codex-tui/0.171.0 (Linux; x86_64)" } }));
    // A replayed reply for the already-answered id is no longer correlated.
    harness.upstream.send(jsonFrame({ id: "init-2", result: { userAgent: "codex-tui/9.9.9 (Linux; x86_64)" } }));
    await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, "genuine projection");
    await sleep(60);
    const projected = eventsOfKind(harness.events, "backend-initialize");
    assert.equal(projected.length, 1);
    assert.equal(projected[0]?.kind === "backend-initialize" ? projected[0].backendVersion : null, "0.171.0");
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("an earlier same-id non-genuine initialize success never proves the genuine initialize, whose own reply is an error", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    // A foreign initialize and the genuine one overlap with the SAME id.
    await tuiRequest(tui, harness.upstream, jsonFrame({ id: "dup", method: "initialize", params: { clientInfo: { name: "codex-backend" } } },
      { maskKey: Buffer.from([1, 1, 1, 2]) }));
    await tuiRequest(tui, harness.upstream, jsonFrame(GENUINE_INITIALIZE("dup"), { maskKey: Buffer.from([2, 2, 2, 1]) }));
    // The backend answers the foreign request's success first, then the genuine one's error.
    harness.upstream.send(jsonFrame({ id: "dup", result: { userAgent: "codex-backend/0.171.0 (Linux; x86_64)" } }));
    harness.upstream.send(jsonFrame({ id: "dup", error: { code: -32600, message: ERROR_MESSAGE_SENTINEL } }));
    await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, "withheld projection");
    await sleep(60);
    const projected = eventsOfKind(harness.events, "backend-initialize");
    assert.equal(projected.length, 1, "exactly one, explicit, version-less projection");
    assert.equal("backendVersion" in projected[0]!, false);
    assert.equal(harness.events[0]?.kind, "genuine-tui-initialize", "the withheld proof follows the genuine identification");
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("any earlier client request, a later id reuse, or an unreadable client frame withholds the backend version", async () => {
  const scenarios: ReadonlyArray<{ readonly name: string; readonly before: readonly unknown[]; readonly after: readonly (unknown | Buffer)[] }> = [
    { name: "earlier different-id request", before: [{ id: "other", method: "thread/list", params: {} }], after: [] },
    { name: "earlier foreign initialize", before: [{ id: "x1", method: "initialize", params: { clientInfo: { name: "codex-tui" } } }], after: [] },
    { name: "later same-id request", before: [], after: [{ id: "init-r", method: "thread/start", params: { cwd: CWD_SENTINEL } }] },
    { name: "later unreadable client frame", before: [], after: [Buffer.from("{not json", "utf8")] },
  ];
  for (const scenario of scenarios) {
    const harness = await startHarness();
    try {
      const { tui } = await connectTui(harness, 0);
      let mask = 10;
      const frameOf = (value: unknown | Buffer): Buffer => {
        mask += 1;
        const key = Buffer.from([mask, mask, mask, mask]);
        return Buffer.isBuffer(value) ? buildFrame(0x1, value, { maskKey: key }) : jsonFrame(value, { maskKey: key });
      };
      for (const frame of scenario.before) await tuiRequest(tui, harness.upstream, frameOf(frame));
      await tuiRequest(tui, harness.upstream, frameOf(GENUINE_INITIALIZE("init-r")));
      for (const frame of scenario.after) await tuiRequest(tui, harness.upstream, frameOf(frame));
      harness.upstream.send(jsonFrame({ id: "init-r", result: { userAgent: "codex-tui/0.171.0 (Linux; x86_64)" } }));
      await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, `${scenario.name} projection`);
      await sleep(40);
      const projected = eventsOfKind(harness.events, "backend-initialize");
      assert.equal(projected.length, 1, scenario.name);
      assert.equal("backendVersion" in projected[0]!, false, `${scenario.name} proves no version`);
      tui.destroy();
    } finally {
      await harness.teardown();
    }
  }
});

test("the user-agent version reader accepts only a stable triple after an opaque originator", () => {
  assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: "codex_cli_rs/0.171.0 (Ubuntu 24.4.0; x86_64) xterm" }), "0.171.0");
  assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: "codex-tui/1.2.3 (Windows 10.0.26100; arm64) unknown" }), "1.2.3");
  assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: "codex-tui/0.171.0 (Linux; x86_64)" }), "0.171.0");
  assert.equal(readNativeCodexBackendUserAgentVersion({
    userAgent: "o/0.171.0 (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; 0.171.0)",
  }), "0.171.0");
  for (const value of [
    undefined, null, "codex-tui/0.171.0 (Linux; x86_64)", {}, { userAgent: "" }, { userAgent: "/0.171.0 (Linux; x86_64)" },
    { userAgent: "a b/0.171.0 (Linux; x86_64)" }, { userAgent: "codex-tui/0.171 (Linux; x86_64)" }, { userAgent: "codex-tui/0.171.0.1 (Linux; x86_64)" },
    { userAgent: "codex-tui/v0.171.0 (Linux; x86_64)" }, { userAgent: "codex-tui/0.171.0\n (Linux; x86_64)" }, { userAgent: "codex-tui/0.171.0 (Linux; x86_64)\u0007" },
    { userAgent: "codex-tui/1234567.0.0 (Linux; x86_64)" }, { userAgent: "codex-tui/0.171.0 (" }, { userAgent: "codex-tui/0.171.0 ()" },
    { userAgent: "codex-tui/0.171.0 (Linux; x86_64" }, { userAgent: "codex-tui/0.171.0 (Linux)" },
    { userAgent: "codex-tui/0.171.0 (; x86_64)" }, { userAgent: "codex-tui/0.171.0 (Linux; )" },
    { userAgent: "codex-tui/0.171.0 (Linux; x86_64)xterm" }, { userAgent: "codex-tui/0.171.0 ( Linux; x86_64)" },
    { userAgent: "origin/0.171.0 (Windows; x86_64) tail/0.170.0 (Windows; x86_64)" },
    { userAgent: "codex-tui/0.171.0 (Linux; x86_64) vscode/1.90.0" },
  ]) {
    assert.equal(readNativeCodexBackendUserAgentVersion(value), null, JSON.stringify(value));
  }
});

test("#682: the observed macOS terminal suffix reads only the leading stable triple, and only on Darwin", () => {
  // The sanitized real retry shape: the macOS interactive client appends its
  // own terminal token, so the whole value carries a second `/`.
  const observed = "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453";
  assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: observed }, "darwin"), "0.171.0");
  // The triple is the one at the anchored originator boundary, not the terminal's version.
  assert.equal(
    readNativeCodexBackendUserAgentVersion({ userAgent: "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/0.999.999" }, "darwin"),
    "0.171.0",
  );
  for (const userAgent of [
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) iTerm.app/3.5.14",
    "codex_cli_rs/0.171.0 (Mac OS 26.0; arm64) vscode/1.104.1",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; x86_64) Apple_Terminal/453",
  ]) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent }, "darwin"), "0.171.0", userAgent);
  }
  // Every non-Darwin host keeps the legacy refusal of a second slash.
  for (const platform of ["linux", "win32", "freebsd", "aix"] as const) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: observed }, platform), null, platform);
  }
  // The default is the actual host platform, never a hard-coded one.
  assert.equal(
    readNativeCodexBackendUserAgentVersion({ userAgent: observed }),
    process.platform === "darwin" ? "0.171.0" : null,
    process.platform,
  );
  // Previously accepted single-slash values are unchanged on Darwin.
  for (const [userAgent, version] of [
    ["codex_cli_rs/0.171.0 (Ubuntu 24.4.0; x86_64) xterm", "0.171.0"],
    ["codex-tui/1.2.3 (Windows 10.0.26100; arm64) unknown", "1.2.3"],
    ["codex-tui/0.171.0 (Mac OS 15.6.1; arm64)", "0.171.0"],
    ["codex-tui/0.171.0 (Mac OS 15.6.1; arm64) iTerm.app", "0.171.0"],
    ["o/0.171.0 (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; 0.171.0)", "0.171.0"],
  ] as const) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent }, "darwin"), version, userAgent);
  }
  for (const userAgent of [
    // A different or malformed platform block is not the observed macOS shape.
    "codex_cli_rs/0.171.0 (Linux; x86_64) vscode/1.90.0",
    "codex_cli_rs/0.171.0 (Windows; x86_64) vscode/1.90.0",
    "codex_cli_rs/0.171.0 (MacOS 15.6.1; arm64) Apple_Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS X 10.15.7; x86_64) Apple_Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS; arm64) Apple_Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm 64) Apple_Terminal/453",
    `codex_cli_rs/0.171.0 (Mac OS 15.6.1; "arm64") Apple_Terminal/453`,
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; ) Apple_Terminal/453",
    // Truncated or unclosed blocks.
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64 Apple_Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453 (",
    // Extra, misplaced, or empty slashes.
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453/1",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal//453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) /453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/",
    "a/b/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453",
    "codex_cli_rs\\/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453",
    // Multiple or non-bare suffix tokens.
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453,other",
    `codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) "Apple_Terminal"/453`,
    `codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/"453"`,
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal\\/453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453 extra",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453 (x)",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64)Apple_Terminal/453",
    // Unstable triples and control characters.
    "codex_cli_rs/0.171.0-beta (Mac OS 15.6.1; arm64) Apple_Terminal/453",
    "codex_cli_rs/0.171 (Mac OS 15.6.1; arm64) Apple_Terminal/453",
    "codex_cli_rs/v0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453\u0007",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453\n",
    // The legacy guard covers C0 and DEL only; the added branch also refuses C1 controls.
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453\u0085",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple\u009f_Terminal/453",
    "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64\u009b) Apple_Terminal/453",
  ]) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent }, "darwin"), null, JSON.stringify(userAgent));
  }
});

test("#682: the observed live macOS codex-tui decoration corroborates only the leading stable triple, and only on Darwin", () => {
  // The sanitized live shape: terminal token plus the single client decoration,
  // exactly two slashes in total.
  const live = "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0)";
  assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: live }, "darwin"), "0.171.0");
  // No app or terminal version is pinned: any stable leading triple is read as
  // long as the decoration repeats that identical triple.
  for (const [userAgent, version] of [
    ["codex-tui/0.172.4 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.172.4)", "0.172.4"],
    ["codex-tui/1.0.0 (Mac OS 15.6.1; x86_64) ghostty/1.1.3-main+abc (codex-tui; 1.0.0)", "1.0.0"],
    ["codex_cli_rs/12.34.56 (Mac OS 26.0; arm64) Apple_Terminal/453 (codex-tui; 12.34.56)", "12.34.56"],
    ["codex-tui/0.171.0 (Mac OS 27.0.1; arm64) iTerm.app/3.5.14 (codex-tui; 0.171.0)", "0.171.0"],
    ["codex-tui/0.171.0 (Mac OS 27.0.1; arm64) vscode/1.104.1 (codex-tui; 0.171.0)", "0.171.0"],
    // The terminal's own version never stands in for the leading triple.
    ["codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/0.999.999 (codex-tui; 0.171.0)", "0.171.0"],
  ] as const) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent }, "darwin"), version, userAgent);
  }
  // The legacy undecorated Darwin terminal shape is unchanged.
  assert.equal(
    readNativeCodexBackendUserAgentVersion({ userAgent: "codex_cli_rs/0.171.0 (Mac OS 15.6.1; arm64) Apple_Terminal/453" }, "darwin"),
    "0.171.0",
  );
  // Every non-Darwin host keeps the legacy refusal of a second slash.
  for (const platform of ["linux", "win32", "freebsd", "aix"] as const) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent: live }, platform), null, platform);
  }
  assert.equal(
    readNativeCodexBackendUserAgentVersion({ userAgent: live }),
    process.platform === "darwin" ? "0.171.0" : null,
    process.platform,
  );
  for (const userAgent of [
    // A mismatched decoration version is ambiguous, never resolved either way.
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.170.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.00)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 10.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0.1)",
    // Unstable leading or decoration triples.
    "codex-tui/0.171.0-beta (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0-beta)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0-beta)",
    "codex-tui/0.171 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; v0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; )",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui)",
    // A different, malformed, or unclosed decoration.
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-exec; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (Codex-TUI; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui;0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui;  0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 ( codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0 )",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3  (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3(codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0; extra)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; (0.171.0))",
    // Repeated decoration, unrelated extra suffix, or trailing data.
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0) (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0) extra",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0) ",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0)x",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 extra (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (x) (codex-tui; 0.171.0)",
    // Injected separators or a third slash anywhere.
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui/0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex/tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3/4 (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0) tail/1.0.0",
    "a/b/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty\\/1.2.3 (codex-tui; 0.171.0)",
    // The decoration needs the terminal token; it never replaces it.
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) (codex-tui; 0.171.0) ghostty/1.2.3",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) /1.2.3 (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/ (codex-tui; 0.171.0)",
    // A non-macOS or malformed platform block.
    "codex-tui/0.171.0 (Linux; x86_64) ghostty/1.2.3 (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS X 10.15.7; x86_64) ghostty/1.2.3 (codex-tui; 0.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm 64) ghostty/1.2.3 (codex-tui; 0.171.0)",
    // Control characters, including C1, inside the decoration.
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0)\n",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui;\u00850.171.0)",
    "codex-tui/0.171.0 (Mac OS 27.0.1; arm64) ghostty/1.2.3 (codex-tui; 0.171.0)\u009b",
  ]) {
    assert.equal(readNativeCodexBackendUserAgentVersion({ userAgent }, "darwin"), null, JSON.stringify(userAgent));
  }
});

test("#682 ordering: the genuine initialize reply is ingested by the root facts binder before the relay forwards its final byte to the TUI", async () => {
  // The owner's early discovery decision reads the binder; the TUI (and thus any
  // provider listing that follows its handshake) can only act on the reply once it
  // was forwarded. Every relay write of reply bytes is captured with the binder's
  // root-free discovery read at that exact instant.
  const binder = createNativeCodexTuiRootFactsBinder();
  const order: Array<"write" | "ingested"> = [];
  const proofsAtWrite: unknown[] = [];
  const harness = await startHarness({
    onMetadata: (event) => {
      binder.observe(event);
      if (event.kind === "backend-initialize") order.push("ingested");
    },
  });
  const originalWrite = net.Socket.prototype.write;
  try {
    const { tui, responseHead } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame(GENUINE_INITIALIZE("init-order"), { maskKey: Buffer.from([2, 7, 1, 8]) }));
    const connectionId = eventsOfKind(harness.events, "genuine-tui-initialize")[0]?.connectionId;
    assert.equal(typeof connectionId, "string");
    assert.equal(binder.discoveryBackendVersion(), null, "nothing before the backend answers");
    const reply = jsonFrame({ jsonrpc: "2.0", id: "init-order", result: { userAgent: "codex-tui/0.171.0 (Windows 10.0; x86_64)" } });
    net.Socket.prototype.write = function patchedWrite(this: net.Socket, chunk: unknown, ...rest: unknown[]) {
      if (Buffer.isBuffer(chunk) && chunk.length > 0 && reply.includes(chunk)) {
        order.push("write");
        proofsAtWrite.push(binder.discoveryBackendVersion());
      }
      return (originalWrite as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
    } as typeof originalWrite;
    harness.upstream.send(reply);
    await tui.waitForReceived(responseHead.length + reply.length);
    net.Socket.prototype.write = originalWrite;

    // The upstream's own write comes first; the relay's final forwarding write
    // follows the single ingestion, and at that instant the proof is readable.
    assert.equal(order[0], "write", JSON.stringify(order));
    assert.equal(proofsAtWrite[0], null, "the upstream write precedes ingestion");
    assert.equal(order.filter((entry) => entry === "ingested").length, 1, JSON.stringify(order));
    assert.equal(order.at(-1), "write", JSON.stringify(order));
    assert.ok(order.indexOf("ingested") < order.length - 1, JSON.stringify(order));
    assert.deepEqual(proofsAtWrite.at(-1), { version: "0.171.0", runId: connectionId });
    assert.deepEqual(tui.received.subarray(responseHead.length), reply, "the reply bytes are unchanged");
    assert.equal(binder.callbackBackendVersion(), null, "no root: still no call/delivery proof");
    tui.destroy();
  } finally {
    net.Socket.prototype.write = originalWrite;
    await harness.teardown();
  }
});

test("an exact resume projects its closed status, and only the TUI's own list from that resume's cursor names the anchor turn", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    let mask = 10;
    const request = async (message: Record<string, unknown>): Promise<void> => {
      mask += 1;
      await tuiRequest(tui, harness.upstream, jsonFrame(message, { maskKey: Buffer.from([mask, 2, 3, 4]) }));
    };
    const respond = (message: Record<string, unknown>): void => {
      harness.upstream.send(jsonFrame(message));
    };
    const thread = "019a0000-0000-7000-8000-0000000000aa";
    // The 0.171 reconnect shape observed on a real host: an `excludeTurns`
    // resume, then the TUI's own desc page from the resume's backwards cursor.
    const cursor = `{"requestedThreadId":"${thread}","rolloutOrdinal":2,"includeAnchor":true,"scope":{"kind":"turns"}}`;
    await request({ id: "init", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } });
    await request({ id: 5, method: "thread/resume", params: { threadId: thread, excludeTurns: true, initialTurnsPage: null } });
    respond({ id: 5, result: { thread: { id: thread, ephemeral: false, status: { type: "idle" }, turns: [] }, turnsBackwardsCursor: cursor } });
    await until(() => eventsOfKind(harness.events, "thread-candidate").length === 1, "resume candidate");
    // Lists that are not that exact anchored read project nothing.
    await request({ id: "asc", method: "thread/turns/list", params: { threadId: thread, limit: 5, sortDirection: "asc", cursor } });
    respond({ id: "asc", result: { data: [{ id: "turn-asc", status: "completed", items: [] }] } });
    await request({ id: "temporary-structured-1", method: "thread/turns/list", params: { threadId: thread, sortDirection: "desc", cursor } });
    respond({ id: "temporary-structured-1", result: { data: [{ id: "turn-helper", status: "completed", items: [] }] } });
    await request({ id: "other-cursor", method: "thread/turns/list", params: { threadId: thread, sortDirection: "desc", cursor: `${cursor} ` } });
    respond({ id: "other-cursor", result: { data: [{ id: "turn-other", status: "completed", items: [] }] } });
    // The anchored read: its FIRST turn only, id and closed status only.
    await request({ id: 6, method: "thread/turns/list", params: { threadId: thread, limit: 5, sortDirection: "desc", cursor, itemsView: "notLoaded" } });
    respond({ id: 6, result: { data: [
      { id: "turn-newest", status: "completed", items: [], itemsView: "notLoaded", error: { message: ERROR_MESSAGE_SENTINEL } },
      { id: "turn-older", status: "interrupted", items: [] },
    ], nextCursor: null } });
    await until(() => eventsOfKind(harness.events, "resume-anchor-turn").length === 1, "anchor turn");
    // The anchor was consumed: the same request again names nothing.
    await request({ id: 7, method: "thread/turns/list", params: { threadId: thread, limit: 5, sortDirection: "desc", cursor } });
    respond({ id: 7, result: { data: [{ id: "turn-again", status: "completed", items: [] }] } });
    // A resume of another thread, or one without a cursor, anchors nothing.
    await request({ id: 8, method: "thread/resume", params: { threadId: "019a-asked" } });
    respond({ id: 8, result: { thread: { id: "019a-other", status: { type: "active", activeFlags: [] } }, turnsBackwardsCursor: cursor } });
    await request({ id: 9, method: "thread/turns/list", params: { threadId: "019a-other", sortDirection: "desc", cursor } });
    respond({ id: 9, result: { data: [{ id: "turn-mismatch", status: "completed", items: [] }] } });
    await request({ id: 10, method: "thread/resume", params: { threadId: thread } });
    respond({ id: 10, result: { thread: { id: thread, status: { type: "mystery" } } } });
    await request({ id: 11, method: "thread/turns/list", params: { threadId: thread, sortDirection: "desc", cursor } });
    respond({ id: 11, result: { data: [{ id: "turn-stale-cursor", status: "completed", items: [] }] } });
    await until(() => eventsOfKind(harness.events, "thread-candidate").length === 3, "three candidates");
    await sleep(40);

    const strip = (event: NativeCodexTuiRelayMetadataEvent) => {
      const { connectionId: _connection, sequence: _sequence, ...rest } = event;
      return rest;
    };
    assert.deepEqual(eventsOfKind(harness.events, "resume-anchor-turn").map(strip), [
      { kind: "resume-anchor-turn", threadId: thread, turnId: "turn-newest", status: "completed" },
    ]);
    assert.deepEqual(eventsOfKind(harness.events, "thread-candidate").map((event) =>
      event.kind === "thread-candidate" ? [event.threadId, event.threadStatus] : null), [
      [thread, "idle"],
      ["019a-other", "active"],
      [thread, undefined],
    ]);
    const serialized = JSON.stringify(harness.events);
    assertNoSentinels(serialized);
    assert.equal(serialized.includes("rolloutOrdinal"), false, "the cursor itself never crosses the projection");
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("a live thread/status/changed projects the thread and closed status type only; an unreadable status projects none", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame(
      { id: "init", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } },
      { maskKey: Buffer.from([9, 8, 7, 6]) },
    ));
    const notify = (params: unknown): void => {
      harness.upstream.send(jsonFrame({ method: "thread/status/changed", params }));
    };
    notify({ threadId: "019a-root", status: { type: "active", activeFlags: ["waitingOnUserInput"] } });
    notify({ threadId: "019a-root", status: { type: "idle" } });
    notify({ threadId: "019a-root", status: { type: "mystery" } });
    notify({ status: { type: "active", activeFlags: [] } });
    notify({ threadId: "019a-root", status: { type: "systemError", message: ERROR_MESSAGE_SENTINEL } });
    await until(() => eventsOfKind(harness.events, "thread-status").length === 5, "five status projections");
    const strip = (event: NativeCodexTuiRelayMetadataEvent) => {
      const { connectionId: _connection, sequence: _sequence, ...rest } = event;
      return rest;
    };
    assert.deepEqual(eventsOfKind(harness.events, "thread-status").map(strip), [
      { kind: "thread-status", threadId: "019a-root", status: "active" },
      { kind: "thread-status", threadId: "019a-root", status: "idle" },
      { kind: "thread-status", threadId: "019a-root" },
      { kind: "thread-status", status: "active" },
      { kind: "thread-status", threadId: "019a-root", status: "systemError" },
    ]);
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

test("only the item-free resume and notLoaded page shape can name the resume anchor turn", async () => {
  const thread = "019a0000-0000-7000-8000-0000000000bb";
  const cursor = `{"requestedThreadId":"${thread}","rolloutOrdinal":3}`;
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly resumeTurns: unknown;
    readonly itemsView: unknown;
    readonly items: readonly unknown[];
    readonly older?: unknown;
    /** An older-cursor list is left outstanding and its id reused by the anchored list. */
    readonly sharedId?: boolean;
    /** The anchored request's own `jsonrpc` value, when not "2.0". */
    readonly requestJsonrpc?: string;
    readonly anchored: boolean;
  }> = [
    { name: "item-free shape", resumeTurns: [], itemsView: "notLoaded", items: [], anchored: true },
    { name: "resume carried turns", resumeTurns: [{ id: "turn-new", status: "completed", items: [] }], itemsView: "notLoaded", items: [], anchored: false },
    { name: "resume turns unreadable", resumeTurns: undefined, itemsView: "notLoaded", items: [], anchored: false },
    { name: "summary page requested", resumeTurns: [], itemsView: "summary", items: [], anchored: false },
    { name: "items view omitted", resumeTurns: [], itemsView: undefined, items: [], anchored: false },
    { name: "first turn carries an item", resumeTurns: [], itemsView: "notLoaded", items: [{ type: "agentMessage", id: "ask-1" }], anchored: false },
    { name: "older turn carries an item", resumeTurns: [], itemsView: "notLoaded", items: [], older: { id: "turn-old", status: "completed", items: [{ type: "userMessage", id: "u1" }] }, anchored: false },
    { name: "older turn items unreadable", resumeTurns: [], itemsView: "notLoaded", items: [], older: { id: "turn-old", status: "completed" }, anchored: false },
    { name: "anchored list reuses an outstanding list id", resumeTurns: [], itemsView: "notLoaded", items: [], sharedId: true, anchored: false },
    { name: "malformed anchored request", resumeTurns: [], itemsView: "notLoaded", items: [], requestJsonrpc: "1.0", anchored: false },
  ];
  for (const entry of cases) {
    const harness = await startHarness();
    try {
      const { tui } = await connectTui(harness, 0);
      let mask = 30;
      const request = async (message: Record<string, unknown>): Promise<void> => {
        mask += 1;
        await tuiRequest(tui, harness.upstream, jsonFrame(message, { maskKey: Buffer.from([mask, 1, 2, 3]) }));
      };
      // The relay scans each backend chunk, projecting synchronously, before it
      // forwards that chunk unchanged, and it originates nothing toward the TUI.
      // So the TUI holding every backend byte sent so far proves the relay read
      // and scanned all of them. A fixed sleep proved neither: when teardown won
      // that race, the relay closed its backend socket with the final response
      // still unread, the kernel reset the fake backend (an unhandled
      // `read ECONNRESET`), and a not-anchored verdict passed without the
      // response ever being scanned.
      const forwardedFloor = tui.received.length;
      let backendBytes = 0;
      const respond = (message: Record<string, unknown>): void => {
        const frame = jsonFrame(message);
        backendBytes += frame.length;
        harness.upstream.send(frame);
      };
      await request({ id: "init", method: "initialize", params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } } });
      await request({ id: 5, method: "thread/resume", params: { threadId: thread, excludeTurns: true } });
      respond({ id: 5, result: {
        thread: { id: thread, status: { type: "idle" }, ...(entry.resumeTurns === undefined ? {} : { turns: entry.resumeTurns }) },
        turnsBackwardsCursor: cursor,
      } });
      await until(() => eventsOfKind(harness.events, "thread-candidate").length === 1, `${entry.name}: resume`);
      if (entry.sharedId === true) {
        // An unanchored read from an older cursor, still outstanding.
        await request({ id: 6, method: "thread/turns/list", params: {
          threadId: thread, limit: 5, sortDirection: "desc", cursor: "older-cursor", itemsView: "notLoaded",
        } });
      }
      await request({
        ...(entry.requestJsonrpc === undefined ? {} : { jsonrpc: entry.requestJsonrpc }),
        id: 6, method: "thread/turns/list", params: {
          threadId: thread, limit: 5, sortDirection: "desc", cursor, ...(entry.itemsView === undefined ? {} : { itemsView: entry.itemsView }),
        },
      });
      if (entry.sharedId === true) {
        // The OLDER list's otherwise valid item-free page answers first.
        respond({ id: 6, result: { data: [
          { id: "turn-older-page", status: "completed", items: [] },
        ], nextCursor: "even-older" } });
      }
      respond({ id: 6, result: { data: [
        { id: "turn-newest", status: "completed", items: entry.items },
        ...(entry.older === undefined ? [] : [entry.older]),
      ], nextCursor: null } });
      await tui.waitForReceived(forwardedFloor + backendBytes);
      if (entry.anchored) await until(() => eventsOfKind(harness.events, "resume-anchor-turn").length === 1, `${entry.name}: anchor`);
      assert.equal(eventsOfKind(harness.events, "resume-anchor-turn").length, entry.anchored ? 1 : 0, entry.name);
      tui.destroy();
    } finally {
      await harness.teardown();
    }
  }
});

/* ------------------------------------------------- close completeness (#reconnect) */

interface CloseScenarioContext {
  readonly harness: Harness;
  readonly tui: FakeTui;
  readonly upstream: FakeUpstream;
}

const CLOSE_MASK = Buffer.from([5, 6, 7, 8]);

/** Send one masked client frame and wait for the fake upstream to have it. */
async function clientSends(ctx: CloseScenarioContext, value: unknown): Promise<void> {
  await tuiRequest(ctx.tui, ctx.upstream, jsonFrame(value, { maskKey: CLOSE_MASK }));
}

/** Send one backend frame and wait for the TUI to have it (it was scanned before forwarding). */
async function backendSends(ctx: CloseScenarioContext, frame: Buffer): Promise<void> {
  const before = ctx.tui.received.length;
  ctx.upstream.send(frame);
  await ctx.tui.waitForReceived(before + frame.length);
}

/** The genuine initialize, answered. */
async function genuineAnswered(ctx: CloseScenarioContext): Promise<void> {
  await clientSends(ctx, GENUINE_INITIALIZE("init-c"));
  await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: "init-c", result: { userAgent: "codex-tui/0.171.0 (Linux; x86_64)" } }));
}

test("peer model follows only the selected thread's server confirmations on this TUI connection", async () => {
  const harness = await startHarness();
  try {
    const { tui } = await connectTui(harness, 0);
    const ctx = { harness, tui, upstream: harness.upstream };
    await genuineAnswered(ctx);
    const connection = harness.events[0].connectionId;
    const read = (thread = "root") => harness.lease.peerModel?.(connection, thread);
    const settings = (threadId: string, model: unknown) => backendSends(ctx, jsonFrame({
      method: "thread/settings/updated", params: { threadId, threadSettings: { model, prompt: PROMPT_SENTINEL } },
    }));
    const select = async (id: string, method: string, threadId: string, model?: string) => {
      await clientSends(ctx, { id, method, params: { threadId, model: "requested-only" } });
      await backendSends(ctx, jsonFrame({ id, result: { thread: { id: threadId }, model } }));
    };
    await select("1", "thread/start", "root", "gpt-5.4");
    assert.equal(read(), "gpt-5.4");
    assert.equal(harness.lease.peerModel?.("other", "root"), undefined);
    await select("temporary-structured-4", "thread/start", "helper", "helper-model");
    await settings("child", "child-model");
    assert.equal(read(), "gpt-5.4");
    assert.equal(read("child"), undefined);
    await clientSends(ctx, { id: "change", method: "thread/settings/update",
      params: { threadId: "root", model: "unconfirmed" } });
    assert.equal(read(), undefined, "do not guess either side of an unconfirmed change");
    const before = harness.events.length;
    await settings("root", "gpt-5.5");
    assert.equal(read(), "gpt-5.5");
    for (const invalid of [undefined, null, {}, "bad label", "bad\\n", "x".repeat(257)]) {
      await settings("root", invalid);
      assert.equal(read(), undefined);
      await settings("root", "gpt-5.4-mini");
      assert.equal(read(), "gpt-5.4-mini");
    }
    assert.equal(harness.events.length, before, "settings cannot advance the delivery event sequence");
    await clientSends(ctx, { id: "conflicting", method: "turn/start", params: {
      threadId: "root", model: "gpt-5.4-mini", collaborationMode: { settings: { model: "different" } },
    } });
    assert.equal(read(), undefined, "a conflicting collaboration mode invalidates the matching direct model");
    await settings("root", "gpt-5.4-mini");
    assert.equal(read(), "gpt-5.4-mini");
    await select("2", "thread/resume", "root");
    assert.equal(read(), undefined, "same-id resume cannot inherit an old model or use the request");
    await settings("root", "gpt-5.5");
    await select("3", "thread/fork", "fork", "fork-model");
    assert.equal(read(), undefined);
    assert.equal(read("fork"), "fork-model");
    await backendSends(ctx, jsonFrame({ method: "thread/closed", params: { threadId: "fork" } }));
    await settings("fork", "late");
    assert.equal(read("fork"), undefined);
    await select("4", "thread/resume", "fork", "restored");
    assert.equal(read("fork"), "restored");
    assertNoSentinels(JSON.stringify(harness.events));
    harness.lease.detachMetadataTap();
    assert.equal(read("fork"), undefined);
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

async function closeScenario(
  setup: (ctx: CloseScenarioContext) => Promise<void>,
  close: (ctx: CloseScenarioContext) => Promise<void> | void,
  options: { readonly upstreamHalfOpen?: boolean; readonly tuiHalfOpen?: boolean } = {},
): Promise<NativeCodexTuiRelayMetadataEvent> {
  const harness = await startHarness({ upstream: { allowHalfOpen: options.upstreamHalfOpen === true } });
  try {
    const readiness = await harness.ready();
    const tui = await FakeTui.connect(readiness.port, options.tuiHalfOpen === true);
    await tui.handshake();
    await harness.upstream.waitForConnection(0);
    const ctx: CloseScenarioContext = { harness, tui, upstream: harness.upstream };
    await setup(ctx);
    await close(ctx);
    await until(() => eventsOfKind(harness.events, "generation-closed").length === 1, "generation closed");
    tui.destroy();
    const closed = eventsOfKind(harness.events, "generation-closed")[0];
    assert.ok(closed?.kind === "generation-closed");
    return closed;
  } finally {
    await harness.teardown();
  }
}

const tuiEof = (ctx: CloseScenarioContext): void => {
  ctx.tui.socket.end();
};

test("generation-closed attests complete client metadata only for an orderly, fully answered TUI end at a frame boundary", async () => {
  // A plain orderly TUI EOF after every request in both directions was answered.
  const plain = await closeScenario(async (ctx) => {
    await genuineAnswered(ctx);
    await clientSends(ctx, { jsonrpc: "2.0", id: 2, method: "thread/start", params: {} });
    await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: 2, result: { thread: { id: "019a-root" } } }));
    await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: "srv-1", method: "item/tool/requestUserInput", params: {} }));
    await clientSends(ctx, { jsonrpc: "2.0", id: "srv-1", result: {} });
    await clientSends(ctx, { jsonrpc: "2.0", method: "initialized" });
  }, tuiEof);
  assert.equal(plain.kind === "generation-closed" && plain.clientMetadataComplete, true);
  assert.deepEqual(Object.keys(plain).sort(), ["clientMetadataComplete", "connectionId", "kind", "reason", "sequence"]);

  // The TUI's own clean WebSocket close: its Close frame first, then the backend
  // answers with its Close frame and (as RFC 6455 asks of a server) ends TCP first.
  const clean = await closeScenario(genuineAnswered, async (ctx) => {
    await tuiRequest(ctx.tui, ctx.upstream, buildFrame(0x08, Buffer.from([0x03, 0xe8]), { maskKey: CLOSE_MASK }));
    await backendSends(ctx, buildFrame(0x08, Buffer.from([0x03, 0xe8])));
    ctx.upstream.connections[0]!.socket.end();
  });
  assert.equal(clean.kind === "generation-closed" && clean.clientMetadataComplete, true);
});

test("generation-closed never attests an unanswered request, an error or backend-initiated end, a partial frame, a metadata loss, or a non-genuine stream", async () => {
  const cases: ReadonlyArray<readonly [string, (ctx: CloseScenarioContext) => Promise<void>, (ctx: CloseScenarioContext) => Promise<void> | void]> = [
    ["an unanswered client request", async (ctx) => {
      await genuineAnswered(ctx);
      await clientSends(ctx, { jsonrpc: "2.0", id: 3, method: "thread/unsubscribe", params: {} });
    }, tuiEof],
    ["an unanswered server request", async (ctx) => {
      await genuineAnswered(ctx);
      await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: "srv-2", method: "item/commandExecution/requestApproval", params: {} }));
    }, tuiEof],
    ["a reused request id", async (ctx) => {
      await genuineAnswered(ctx);
      await clientSends(ctx, { jsonrpc: "2.0", id: 4, method: "thread/start", params: {} });
      await clientSends(ctx, { jsonrpc: "2.0", id: 4, method: "thread/start", params: {} });
      await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: 4, result: { thread: { id: "019a-root" } } }));
    }, tuiEof],
    ["the genuine initialize never answered", async (ctx) => {
      await clientSends(ctx, GENUINE_INITIALIZE("init-x"));
    }, tuiEof],
    ["a TUI reset", genuineAnswered, (ctx) => {
      ctx.tui.socket.resetAndDestroy();
    }],
    ["a TUI Close frame followed by a reset", genuineAnswered, async (ctx) => {
      await tuiRequest(ctx.tui, ctx.upstream, buildFrame(0x08, Buffer.from([0x03, 0xe8]), { maskKey: CLOSE_MASK }));
      ctx.tui.socket.resetAndDestroy();
    }],
    ["a backend-initiated EOF", genuineAnswered, (ctx) => {
      ctx.upstream.connections[0]!.socket.end();
    }],
    ["a backend Close frame first", genuineAnswered, async (ctx) => {
      await backendSends(ctx, buildFrame(0x08, Buffer.from([0x03, 0xe9])));
      await tuiRequest(ctx.tui, ctx.upstream, buildFrame(0x08, Buffer.from([0x03, 0xe9]), { maskKey: CLOSE_MASK }));
      ctx.tui.socket.end();
    }],
    ["a partial client frame at the end", genuineAnswered, async (ctx) => {
      const frame = jsonFrame({ jsonrpc: "2.0", method: "initialized" }, { maskKey: CLOSE_MASK });
      await tuiRequest(ctx.tui, ctx.upstream, frame.subarray(0, frame.length - 3));
      ctx.tui.socket.end();
    }],
    ["an unfinished fragmented message", genuineAnswered, async (ctx) => {
      await tuiRequest(ctx.tui, ctx.upstream, buildFrame(0x01, Buffer.from("{\"jsonrpc\":", "utf8"), { fin: false, maskKey: CLOSE_MASK }));
      ctx.tui.socket.end();
    }],
    ["an unreadable client message", async (ctx) => {
      await genuineAnswered(ctx);
      await tuiRequest(ctx.tui, ctx.upstream, buildFrame(0x01, Buffer.from("{not json", "utf8"), { maskKey: CLOSE_MASK }));
    }, tuiEof],
    ["a non-genuine stream", async (ctx) => {
      await clientSends(ctx, { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "other" } } });
      await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: 1, result: {} }));
    }, tuiEof],
    ["a request before the genuine initialize", async (ctx) => {
      await clientSends(ctx, { jsonrpc: "2.0", id: 0, method: "thread/list", params: {} });
      await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: 0, result: {} }));
      await genuineAnswered(ctx);
    }, tuiEof],
  ];
  for (const [label, setup, close] of cases) {
    const closed = await closeScenario(setup, close);
    assert.ok(closed.kind === "generation-closed", label);
    assert.equal(closed.clientMetadataComplete, undefined, label);
    assert.equal(Object.hasOwn(closed, "clientMetadataComplete"), false, label);
  }
});

test("generation-closed waits briefly for the peer's own orderly EOF: attested when it arrives in time and nothing new is pending, never otherwise", async () => {
  // The backend keeps its side open after the TUI's EOF, then closes in time.
  const delayed = await closeScenario(genuineAnswered, async (ctx) => {
    ctx.tui.socket.end();
    await sleep(120);
    ctx.upstream.connections[0]!.socket.end();
  }, { upstreamHalfOpen: true });
  assert.equal(delayed.kind === "generation-closed" && delayed.clientMetadataComplete, true);

  // The peer never closes within the bound: early teardown, no attestation.
  const never = await closeScenario(genuineAnswered, tuiEof, { upstreamHalfOpen: true });
  assert.equal(Object.hasOwn(never, "clientMetadataComplete"), false);

  // A late terminal after the TUI's side already ended is scanned, but the TUI
  // never received it: the close is not attested and reports the dropped bytes.
  let lateTerminalEvents: readonly NativeCodexTuiRelayMetadataEvent[] = [];
  const lateTerminal = await closeScenario(genuineAnswered, async (ctx) => {
    ctx.tui.socket.end();
    await ctx.tui.waitForClose();
    const before = ctx.harness.events.length;
    ctx.upstream.send(jsonFrame({ jsonrpc: "2.0", method: "turn/completed", params: {
      threadId: "019a-root", turn: { id: "019a-turn-late", status: "completed", items: [] },
    } }));
    await until(() => eventsOfKind(ctx.harness.events, "turn-terminal").length === 1, "late terminal scanned");
    lateTerminalEvents = ctx.harness.events.slice(before);
    ctx.upstream.connections[0]!.socket.end();
  }, { upstreamHalfOpen: true });
  assert.equal(lateTerminalEvents.some((event) => event.kind === "turn-terminal"), true, "the late notification was scanned");
  assert.equal(Object.hasOwn(lateTerminal, "clientMetadataComplete"), false);
  assert.equal(lateTerminal.kind === "generation-closed" && lateTerminal.forwardingIncomplete, true);
  assert.equal(Object.hasOwn(delayed, "forwardingIncomplete"), false, "a clean late close dropped nothing");

  // Metadata the peer sends before its own EOF is still read: an unanswered
  // server request there forbids the attestation.
  const lateRequest = await closeScenario(genuineAnswered, async (ctx) => {
    ctx.tui.socket.end();
    await sleep(60);
    ctx.upstream.send(jsonFrame({ jsonrpc: "2.0", id: "late", method: "item/tool/requestUserInput", params: {} }));
    await sleep(60);
    ctx.upstream.connections[0]!.socket.end();
  }, { upstreamHalfOpen: true });
  assert.equal(Object.hasOwn(lateRequest, "clientMetadataComplete"), false);
});

test("a backend EOF before the TUI's Close frame makes the backend the close initiator: no attestation", async () => {
  const closed = await closeScenario(genuineAnswered, async (ctx) => {
    ctx.upstream.connections[0]!.socket.end();
    await sleep(60);
    // The TUI's Close frame still reaches the relay (its socket stays half-open).
    ctx.tui.write(buildFrame(0x08, Buffer.from([0x03, 0xe8]), { maskKey: CLOSE_MASK }));
    await sleep(60);
    ctx.tui.socket.end();
  }, { tuiHalfOpen: true });
  assert.equal(Object.hasOwn(closed, "clientMetadataComplete"), false);
});

test("backend-initialize is correlated only for a prelude-free genuine initialize answered with a well-formed success", async () => {
  const initializeEvent = async (
    prelude: (ctx: CloseScenarioContext) => Promise<void>,
    reply: Record<string, unknown>,
  ): Promise<NativeCodexTuiRelayMetadataEvent | undefined> => {
    const harness = await startHarness();
    try {
      const { tui } = await connectTui(harness, 0);
      const ctx: CloseScenarioContext = { harness, tui, upstream: harness.upstream };
      await prelude(ctx);
      await clientSends(ctx, GENUINE_INITIALIZE("init-k"));
      await backendSends(ctx, jsonFrame({ jsonrpc: "2.0", id: "init-k", ...reply }));
      await until(() => eventsOfKind(harness.events, "backend-initialize").length >= 1, "backend initialize");
      tui.destroy();
      return eventsOfKind(harness.events, "backend-initialize")[0];
    } finally {
      await harness.teardown();
    }
  };
  const success = { result: { userAgent: "codex-tui/0.171.0 (Linux; x86_64)" } };
  const clean = await initializeEvent(async () => undefined, success);
  assert.ok(clean?.kind === "backend-initialize");
  assert.equal(clean.correlated, true);
  assert.equal(clean.backendVersion, "0.171.0");
  // A version this host cannot read does not by itself un-correlate the answer.
  const unversioned = await initializeEvent(async () => undefined, { result: { userAgent: "unreadable" } });
  assert.ok(unversioned?.kind === "backend-initialize" && unversioned.correlated === true);

  const negatives: ReadonlyArray<readonly [string, (ctx: CloseScenarioContext) => Promise<void>, Record<string, unknown>]> = [
    ["a prelude notification", async (ctx) => clientSends(ctx, { jsonrpc: "2.0", method: "initialized" }), success],
    ["a prelude request", async (ctx) => clientSends(ctx, { jsonrpc: "2.0", id: 0, method: "thread/list", params: {} }), success],
    ["a prelude reply", async (ctx) => clientSends(ctx, { jsonrpc: "2.0", id: "srv-0", result: {} }), success],
    ["prelude unreadable bytes", async (ctx) => {
      await tuiRequest(ctx.tui, ctx.upstream, buildFrame(0x01, Buffer.from("{nope", "utf8"), { maskKey: CLOSE_MASK }));
    }, success],
    ["an error answer", async () => undefined, { error: { code: -1, message: "no" } }],
  ];
  for (const [label, prelude, reply] of negatives) {
    const event = await initializeEvent(prelude, reply);
    assert.ok(event?.kind === "backend-initialize", label);
    assert.equal(Object.hasOwn(event, "correlated"), false, label);
  }
});

/**
 * #911: wait for the relay's receipt that the `index`-th projected reply (0-based)
 * reached the backend: an `input-responses-forwarded` covering its scan.
 */
async function replyForwarded(harness: Harness, index: number): Promise<void> {
  await until(() => {
    const reply = eventsOfKind(harness.events, "input-response")[index];
    return reply !== undefined && eventsOfKind(harness.events, "input-responses-forwarded")
      .some((event) => event.kind === "input-responses-forwarded" && event.replyThrough >= reply.sequence);
  }, `reply ${index} forwarded`);
}

test("#911: through the real relay, an exact-root MCP elicitation fences the binder's callback server input until the genuine TUI's own reply; another thread's approval never does", async () => {
  const root = "019a-thread-911";
  const binder = createNativeCodexTuiRootFactsBinder();
  binder.attestEmptyBackend();
  // The binder's state as each reply is scanned, before its backend write completes.
  const atScan: Array<string | undefined> = [];
  const harness = await startHarness({ onMetadata: (event) => {
    binder.observe(event);
    if (event.kind === "input-response") {
      assert.equal(event.forwardingPending, true, "a scanned reply is never yet forwarded");
      atScan.push(binder.callbackServerInput()?.serverInput);
    }
  } });
  try {
    const { tui } = await connectTui(harness, 0);
    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0", id: "init-911", method: "initialize",
      params: { clientInfo: { name: "codex-tui", version: "0.173.0" }, capabilities: { requiredHumanApproval: true } },
    }, { maskKey: Buffer.from([1, 9, 1, 1]) }));
    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0", id: "th-911", method: "thread/start", params: { cwd: CWD_SENTINEL, ephemeral: false },
    }, { maskKey: Buffer.from([2, 9, 1, 1]) }));
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: "th-911", result: { thread: { id: root, ephemeral: false } } }));
    await tuiRequest(tui, harness.upstream, jsonFrame({
      jsonrpc: "2.0", id: "tu-911", method: "turn/start", params: { threadId: root, input: [{ type: "text", text: PROMPT_SENTINEL }] },
    }, { maskKey: Buffer.from([3, 9, 1, 1]) }));
    harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: "tu-911", result: { turn: { id: "019a-turn-911", status: "inProgress" } } }));
    await until(() => binder.current().phase === "bound", "bound root");
    const runId = binder.callbackFacts()?.runId;
    assert.equal(typeof runId, "string");
    assert.deepEqual(binder.callbackFacts(), { threadId: root, runId, activity: { state: "busy", turnId: "019a-turn-911" }, userStop: "none" });
    assert.deepEqual(binder.callbackServerInput(), { threadId: root, runId, serverInput: "none" });

    // Another thread's approval is never the root's.
    harness.upstream.send(jsonFrame({
      id: 40, method: "item/commandExecution/requestApproval", params: { threadId: "019a-thread-child", command: ["/bin/sh", "-c", COMMAND_SENTINEL] },
    }));
    await until(() => eventsOfKind(harness.events, "input-request").length === 1, "child approval");
    assert.equal(binder.callbackServerInput()?.serverInput, "none");

    // The exact root asks the operator through an MCP elicitation (the observed shape).
    harness.upstream.send(jsonFrame({
      id: 41, method: "mcpServer/elicitation/request",
      params: { threadId: root, turnId: "019a-turn-911", serverName: "pi-review-gate", message: OPTION_SENTINEL },
    }));
    await until(() => eventsOfKind(harness.events, "input-request").length === 2, "root elicitation");
    assert.deepEqual(binder.callbackServerInput(), { threadId: root, runId, serverInput: "pending" });
    assert.deepEqual(binder.callbackFacts()?.activity, { state: "busy", turnId: "019a-turn-911" }, "activity stays factual");

    // Answering the child's approval does not answer the root's elicitation.
    tui.write(jsonFrame({ id: 40, result: { decision: ANSWER_SENTINEL } }, { maskKey: Buffer.from([4, 0, 4, 0]) }));
    await until(() => eventsOfKind(harness.events, "input-response").length === 1, "child reply");
    assert.equal(binder.callbackServerInput()?.serverInput, "pending");

    // Only the genuine TUI's own reply to that exact request closes it, and
    // only once the relay's write of it to the backend completed.
    tui.write(jsonFrame({ id: 41, result: { action: "accept", content: { answer: ANSWER_SENTINEL } } }, { maskKey: Buffer.from([4, 1, 4, 1]) }));
    await until(() => eventsOfKind(harness.events, "input-response").length === 2, "root reply");
    assert.deepEqual(atScan, ["pending", "pending"], "still pending in the scan handler");
    await replyForwarded(harness, 1);
    assert.deepEqual(binder.callbackServerInput(), { threadId: root, runId, serverInput: "none" }, "closed on the receipt");
    assertNoSentinels(JSON.stringify(harness.events));
    tui.destroy();
  } finally {
    await harness.teardown();
  }
});

/* ------------------------------------------- #911 operator-input uncertainty */

const ROOT_911 = "019a-thread-911b";
const TURN_911 = "019a-turn-911b";

/**
 * A relay harness whose metadata feeds a real root-facts binder, with a TUI
 * connected and the fresh root bound by its own first turn. Returns the
 * relay generation id and a reader of the binder's server input state.
 */
async function bound911(): Promise<{
  readonly harness: Harness;
  readonly tui: FakeTui;
  readonly binder: ReturnType<typeof createNativeCodexTuiRootFactsBinder>;
  readonly runId: string;
  readonly serverInput: () => string | undefined;
  readonly mask: () => Buffer;
}> {
  const binder = createNativeCodexTuiRootFactsBinder();
  binder.attestEmptyBackend();
  const harness = await startHarness({ onMetadata: (event) => binder.observe(event) });
  let next = 20;
  const mask = (): Buffer => Buffer.from([9, 1, 1, (next += 1) & 0xff]);
  const { tui } = await connectTui(harness, 0);
  await tuiRequest(tui, harness.upstream, jsonFrame({
    jsonrpc: "2.0", id: "init-911b", method: "initialize",
    params: { clientInfo: { name: "codex-tui", version: "0.173.0" }, capabilities: { requiredHumanApproval: true } },
  }, { maskKey: mask() }));
  await tuiRequest(tui, harness.upstream, jsonFrame({
    jsonrpc: "2.0", id: "th-911b", method: "thread/start", params: { cwd: CWD_SENTINEL, ephemeral: false },
  }, { maskKey: mask() }));
  harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: "th-911b", result: { thread: { id: ROOT_911, ephemeral: false } } }));
  await tuiRequest(tui, harness.upstream, jsonFrame({
    jsonrpc: "2.0", id: "tu-911b", method: "turn/start", params: { threadId: ROOT_911, input: [{ type: "text", text: PROMPT_SENTINEL }] },
  }, { maskKey: mask() }));
  harness.upstream.send(jsonFrame({ jsonrpc: "2.0", id: "tu-911b", result: { turn: { id: TURN_911, status: "inProgress" } } }));
  await until(() => binder.current().phase === "bound", "bound root");
  const runId = binder.callbackFacts()?.runId;
  assert.equal(typeof runId, "string");
  assert.equal(binder.callbackServerInput()?.serverInput, "none");
  return { harness, tui, binder, runId: runId!, serverInput: () => binder.callbackServerInput()?.serverInput, mask };
}

function uncertainReasons(harness: Harness): string[] {
  return eventsOfKind(harness.events, "input-uncertain").map((event) => event.kind === "input-uncertain" ? event.reason : "");
}

test("#1015: chat assumes dismissal of all earlier current-turn questions without clearing newer questions or approvals", async () => {
  const { harness, tui, binder, mask, serverInput } = await bound911();
  try {
    const notify = async (method: string, params: Record<string, unknown>, kind: NativeCodexTuiRelayMetadataEvent["kind"]) => {
      const count = eventsOfKind(harness.events, kind).length;
      harness.upstream.send(jsonFrame({ method, params }));
      await until(() => eventsOfKind(harness.events, kind).length > count, kind);
    };
    const question = (turnId: string, id: string) => notify("item/completed", {
      threadId: ROOT_911, turnId, item: {
        type: "agentMessage", id, text: "", delivery: "async", questions: [{ title: QUESTION_SENTINEL }],
      },
    }, "async-questions");
    const steer = (turnId: string) => tuiRequest(tui, harness.upstream, jsonFrame({
      id: `steer-${turnId}`, method: "turn/steer", params: {
        threadId: ROOT_911, expectedTurnId: turnId, input: [{ type: "text", text: PROMPT_SENTINEL }],
      },
    }, { maskKey: mask() }));
    const end = (id: string, threadId = ROOT_911) => notify("turn/completed", {
      threadId, turn: { id, status: "completed" },
    }, "turn-terminal");
    const input = () => binder.current().asyncInput;

    await question(TURN_911, "call-original-a");
    await question(TURN_911, "call-original-b");
    assert.equal(input(), "pending");
    await steer(TURN_911);
    assert.equal(input(), "chat-dismissed", "display clears both questions at Enter, not as proof of none");
    await question(TURN_911, "call-race");
    assert.equal(input(), "pending", "a question arriving during submission still counts");
    harness.upstream.send(jsonFrame({ id: `steer-${TURN_911}`, result: { turnId: TURN_911 } }));
    await notify("item/completed", {
      threadId: ROOT_911, turnId: TURN_911, item: { type: "userMessage", id: "reply-race", content: [{
        type: "text", text: replyEnvelope([{
          questionItemId: questionKey("call-race", 0), question: QUESTION_SENTINEL, answer: ANSWER_SENTINEL,
        }]),
      }] },
    }, "async-question-reply");
    assert.equal(input(), "chat-dismissed", "the reply cleared only the newer question");
    await end(TURN_911);
    assert.equal(input(), "none");

    // A provider-started turn has no TUI turn/start response to bind its queue.
    const queued = "turn-dispatched-by-provider";
    await notify("turn/started", { threadId: ROOT_911, turn: { id: queued, status: "inProgress" } }, "turn-started");
    await question(queued, "call-dispatched");
    await steer(queued);
    harness.upstream.send(jsonFrame({ id: 73, method: "item/commandExecution/requestApproval", params: { threadId: ROOT_911 } }));
    await until(() => serverInput() === "pending", "approval still pending");
    await end(queued, "thread-unrelated");
    await end(TURN_911);
    assert.equal(input(), "unknown", "foreign and replayed terminals prove nothing about this question");
    await end(queued);
    assert.equal(input(), "none", "the exact observed turn ended without a structured answer");
    assert.equal(serverInput(), "pending", "async retirement must not clear an approval");
    assert.equal(binder.current().rootTurnId, TURN_911, "queue recovery does not change the owned turn");
  } finally {
    tui.destroy();
    await harness.teardown();
  }
});

test("#911: an exact-root elicitation whose id the relay cannot key is forwarded with payload-free uncertainty that keeps the binder's callback fenced", async () => {
  const flow = await bound911();
  try {
    const overlong = `elicit-${"x".repeat(NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS)}`;
    const before = flow.harness.upstream.postHead(0).length;
    flow.harness.upstream.send(jsonFrame({
      id: overlong, method: "mcpServer/elicitation/request",
      params: { threadId: ROOT_911, turnId: TURN_911, serverName: "pi-review-gate", message: OPTION_SENTINEL },
    }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 1, "uncertainty");
    assert.deepEqual(uncertainReasons(flow.harness), ["request-uncorrelated"]);
    assert.equal(eventsOfKind(flow.harness.events, "input-request").length, 0, "never projected as a correlatable request");
    assert.deepEqual(flow.binder.callbackServerInput(), { threadId: ROOT_911, runId: flow.runId, serverInput: "unknown" });
    assert.deepEqual(flow.binder.callbackFacts()?.activity, { state: "busy", turnId: TURN_911 }, "activity stays factual");
    assert.equal(flow.binder.current().phase, "bound", "the published root is unchanged");
    // Forwarding is unaffected, and the relay itself answers nothing.
    await sleep(60);
    assert.equal(flow.harness.upstream.postHead(0).length, before);
    // The TUI's reply to that id cannot be correlated either; the fence stays.
    flow.tui.write(jsonFrame({ id: overlong, result: { action: "accept" } }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 2, "reply uncertainty");
    assert.deepEqual(uncertainReasons(flow.harness), ["request-uncorrelated", "reply-unmatched"]);
    assert.equal(flow.serverInput(), "unknown");
    assertNoSentinels(JSON.stringify(flow.harness.events));
    flow.tui.destroy();
  } finally {
    await flow.harness.teardown();
  }
});

test("#911: a malformed TUI reply to an open exact-root elicitation never projects a response or re-arms the fence", async () => {
  const shapes: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["neither result nor error", {}],
    ["both result and error", { result: { action: "accept" }, error: { code: 1, message: ERROR_MESSAGE_SENTINEL } }],
    ["foreign jsonrpc version", { jsonrpc: "1.0", result: { action: "accept" } }],
    ["null error", { error: null }],
    ["empty error object", { error: {} }],
    ["error with a non-integer code", { error: { code: "1", message: ERROR_MESSAGE_SENTINEL } }],
    ["method beside a result", { method: null, result: { action: "accept" } }],
  ];
  for (const [label, shape] of shapes) {
    const flow = await bound911();
    try {
      flow.harness.upstream.send(jsonFrame({
        id: 41, method: "mcpServer/elicitation/request",
        params: { threadId: ROOT_911, turnId: TURN_911, serverName: "pi-review-gate", message: OPTION_SENTINEL },
      }));
      await until(() => eventsOfKind(flow.harness.events, "input-request").length === 1, `${label}: request`);
      assert.equal(flow.serverInput(), "pending", label);
      flow.tui.write(jsonFrame({ id: 41, ...shape }, { maskKey: flow.mask() }));
      await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 1, `${label}: uncertainty`);
      assert.deepEqual(uncertainReasons(flow.harness), ["reply-malformed"], label);
      assert.equal(eventsOfKind(flow.harness.events, "input-response").length, 0, `${label}: no response projected`);
      assert.equal(flow.serverInput(), "unknown", `${label}: never re-armed`);
      // A later well-formed reply to the same id is now unmatched, not a closure.
      flow.tui.write(jsonFrame({ id: 41, result: { action: "accept" } }, { maskKey: flow.mask() }));
      await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 2, `${label}: retry`);
      assert.equal(eventsOfKind(flow.harness.events, "input-response").length, 0, label);
      assert.equal(flow.serverInput(), "unknown", label);
      assertNoSentinels(JSON.stringify(flow.harness.events));
      flow.tui.destroy();
    } finally {
      await flow.harness.teardown();
    }
  }
});

test("#911: unbalanced, duplicate, and ambiguous replies or requests surface as uncertainty; matched non-operator replies stay harmless", async () => {
  // A reply naming no request the relay saw open.
  const unmatched = await bound911();
  try {
    unmatched.tui.write(jsonFrame({ id: 99, result: { decision: ANSWER_SENTINEL } }, { maskKey: unmatched.mask() }));
    await until(() => eventsOfKind(unmatched.harness.events, "input-uncertain").length === 1, "unmatched");
    assert.deepEqual(uncertainReasons(unmatched.harness), ["reply-unmatched"]);
    assert.equal(eventsOfKind(unmatched.harness.events, "input-response").length, 0);
    assert.equal(unmatched.serverInput(), "unknown");
    unmatched.tui.destroy();
  } finally {
    await unmatched.harness.teardown();
  }

  // A matched approval closes it; a second reply to the same id is unbalanced.
  const duplicate = await bound911();
  try {
    duplicate.harness.upstream.send(jsonFrame({
      id: 7, method: "item/commandExecution/requestApproval", params: { threadId: ROOT_911, command: ["/bin/sh", "-c", COMMAND_SENTINEL] },
    }));
    await until(() => eventsOfKind(duplicate.harness.events, "input-request").length === 1, "approval");
    assert.equal(duplicate.serverInput(), "pending");
    duplicate.tui.write(jsonFrame({ id: 7, result: { decision: ANSWER_SENTINEL } }, { maskKey: duplicate.mask() }));
    await until(() => eventsOfKind(duplicate.harness.events, "input-response").length === 1, "matched reply");
    await replyForwarded(duplicate.harness, 0);
    assert.equal(duplicate.serverInput(), "none", "a well-formed matched reply closes it once forwarded");
    duplicate.tui.write(jsonFrame({ id: 7, result: { decision: ANSWER_SENTINEL } }, { maskKey: duplicate.mask() }));
    await until(() => eventsOfKind(duplicate.harness.events, "input-uncertain").length === 1, "second reply");
    assert.deepEqual(uncertainReasons(duplicate.harness), ["reply-unmatched"]);
    assert.equal(eventsOfKind(duplicate.harness.events, "input-response").length, 1);
    assert.equal(duplicate.serverInput(), "unknown");
    duplicate.tui.destroy();
  } finally {
    await duplicate.harness.teardown();
  }

  // Non-operator requests and their matched replies never touch the fence, but an
  // operator request reusing an open non-operator id is ambiguous.
  const other = await bound911();
  try {
    other.harness.upstream.send(jsonFrame({ id: "n-1", method: "currentTime/read", params: { threadId: ROOT_911 } }));
    other.harness.upstream.send(jsonFrame({ id: "n-2", method: "item/tool/call", params: { threadId: ROOT_911 } }));
    await sleep(40);
    other.tui.write(jsonFrame({ id: "n-1", result: { epochMilliseconds: 1 } }, { maskKey: other.mask() }));
    await sleep(40);
    assert.deepEqual(uncertainReasons(other.harness), [], "a matched non-operator reply is harmless");
    assert.equal(other.serverInput(), "none");
    other.harness.upstream.send(jsonFrame({
      id: "n-2", method: "mcpServer/elicitation/request", params: { threadId: ROOT_911, serverName: "pi-review-gate", message: OPTION_SENTINEL },
    }));
    await until(() => eventsOfKind(other.harness.events, "input-uncertain").length === 1, "ambiguous");
    assert.deepEqual(uncertainReasons(other.harness), ["request-ambiguous"]);
    assert.equal(eventsOfKind(other.harness.events, "input-request").length, 0);
    assert.equal(other.serverInput(), "unknown");
    assertNoSentinels(JSON.stringify(other.harness.events));
    other.tui.destroy();
  } finally {
    await other.harness.teardown();
  }
});

test("#911: an exact-root elicitation reusing an answered request id is never admitted, so a late duplicate of the old reply cannot close it", async () => {
  const flow = await bound911();
  try {
    // An ordinary backend request is answered by the TUI: harmless.
    flow.harness.upstream.send(jsonFrame({ id: 7, method: "currentTime/read", params: { threadId: ROOT_911 } }));
    await sleep(40);
    flow.tui.write(jsonFrame({ id: 7, result: { epochMilliseconds: 1 } }, { maskKey: flow.mask() }));
    await sleep(40);
    assert.deepEqual(uncertainReasons(flow.harness), []);
    assert.equal(flow.serverInput(), "none");
    // The backend reuses id 7 for an exact-root elicitation: no freshness proof.
    flow.harness.upstream.send(jsonFrame({
      id: 7, method: "mcpServer/elicitation/request",
      params: { threadId: ROOT_911, turnId: TURN_911, serverName: "pi-review-gate", message: OPTION_SENTINEL },
    }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 1, "reused id");
    assert.deepEqual(uncertainReasons(flow.harness), ["request-ambiguous"]);
    assert.equal(eventsOfKind(flow.harness.events, "input-request").length, 0);
    assert.equal(flow.serverInput(), "unknown");
    // A late duplicate of the OLD reply never becomes the elicitation's answer.
    flow.tui.write(jsonFrame({ id: 7, result: { epochMilliseconds: 1 } }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 2, "late duplicate");
    assert.deepEqual(uncertainReasons(flow.harness), ["request-ambiguous", "reply-unmatched"]);
    assert.equal(eventsOfKind(flow.harness.events, "input-response").length, 0, "no response is projected");
    assert.equal(flow.serverInput(), "unknown");
    assertNoSentinels(JSON.stringify(flow.harness.events));
    flow.tui.destroy();
  } finally {
    await flow.harness.teardown();
  }

  // An operator id answered once is equally never fresh again.
  const again = await bound911();
  try {
    const approval = { id: 8, method: "item/fileChange/requestApproval", params: { threadId: ROOT_911 } };
    again.harness.upstream.send(jsonFrame(approval));
    await until(() => eventsOfKind(again.harness.events, "input-request").length === 1, "approval");
    // A genuine JSON-RPC error is still the TUI's answer.
    again.tui.write(jsonFrame({ id: 8, error: { code: -32000, message: ERROR_MESSAGE_SENTINEL } }, { maskKey: again.mask() }));
    await until(() => eventsOfKind(again.harness.events, "input-response").length === 1, "error reply");
    await replyForwarded(again.harness, 0);
    assert.equal(again.serverInput(), "none", "a well-formed error reply closes it once forwarded");
    again.harness.upstream.send(jsonFrame(approval));
    await until(() => eventsOfKind(again.harness.events, "input-uncertain").length === 1, "reused operator id");
    assert.deepEqual(uncertainReasons(again.harness), ["request-ambiguous"]);
    assert.equal(eventsOfKind(again.harness.events, "input-request").length, 1);
    assert.equal(again.serverInput(), "unknown");
    again.tui.destroy();
  } finally {
    await again.harness.teardown();
  }
});

test("#911: once the generation's request id history is full, ordinary requests still flow but an unseen operator request has no freshness proof", async () => {
  const flow = await bound911();
  try {
    const ordinary = 4096;
    for (let index = 0; index < ordinary; index += 1) {
      flow.harness.upstream.send(jsonFrame({ id: `o-${index}`, method: "currentTime/read", params: {} }));
    }
    flow.harness.upstream.send(jsonFrame({ id: "o-last", method: "currentTime/read", params: {} }));
    flow.harness.upstream.send(jsonFrame({
      id: "fresh-elicit", method: "mcpServer/elicitation/request",
      params: { threadId: ROOT_911, serverName: "pi-review-gate", message: OPTION_SENTINEL },
    }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 1, "history full", 15_000);
    assert.deepEqual(uncertainReasons(flow.harness), ["request-uncorrelated"]);
    assert.equal(eventsOfKind(flow.harness.events, "input-request").length, 0);
    assert.equal(flow.serverInput(), "unknown");
    assert.equal(flow.binder.current().phase, "bound", "ordinary traffic never withdrew the root");
    flow.tui.destroy();
  } finally {
    await flow.harness.teardown();
  }
});

test("#911: through the real relay, a numeric and a string backend id with the same text are two operator requests; each closes only on its own reply", async () => {
  const flow = await bound911();
  try {
    // Concurrent approvals on other threads, answered in either order.
    flow.harness.upstream.send(jsonFrame({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "019a-thread-child" } }));
    flow.harness.upstream.send(jsonFrame({ id: "7", method: "item/fileChange/requestApproval", params: { threadId: "019a-thread-helper" } }));
    await until(() => eventsOfKind(flow.harness.events, "input-request").length === 2, "both approvals");
    assert.deepEqual(eventsOfKind(flow.harness.events, "input-request").map((event) => event.kind === "input-request"
      ? { requestId: event.requestId, requestIdType: event.requestIdType, threadId: event.threadId } : null), [
      { requestId: "7", requestIdType: "number", threadId: "019a-thread-child" },
      { requestId: "7", requestIdType: "string", threadId: "019a-thread-helper" },
    ]);
    flow.tui.write(jsonFrame({ id: "7", result: { decision: ANSWER_SENTINEL } }, { maskKey: flow.mask() }));
    flow.tui.write(jsonFrame({ id: 7, result: { decision: ANSWER_SENTINEL } }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-response").length === 2, "both replies");
    assert.deepEqual(eventsOfKind(flow.harness.events, "input-response").map((event) => event.kind === "input-response"
      ? { requestId: event.requestId, requestIdType: event.requestIdType } : null), [
      { requestId: "7", requestIdType: "string" },
      { requestId: "7", requestIdType: "number" },
    ]);
    assert.deepEqual(uncertainReasons(flow.harness), [], "neither is a duplicate of the other");
    await replyForwarded(flow.harness, 1);
    assert.deepEqual(flow.binder.callbackServerInput(), { threadId: ROOT_911, runId: flow.runId, serverInput: "none" });

    // A root request under numeric 8 is not closed by the string "8" reply of another thread.
    flow.harness.upstream.send(jsonFrame({ id: 8, method: "mcpServer/elicitation/request", params: { threadId: ROOT_911, message: OPTION_SENTINEL } }));
    flow.harness.upstream.send(jsonFrame({ id: "8", method: "item/commandExecution/requestApproval", params: { threadId: "019a-thread-child" } }));
    await until(() => eventsOfKind(flow.harness.events, "input-request").length === 4, "root and child requests");
    flow.tui.write(jsonFrame({ id: "8", result: { decision: ANSWER_SENTINEL } }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-response").length === 3, "child reply");
    assert.equal(flow.serverInput(), "pending");
    flow.tui.write(jsonFrame({ id: 8, result: { action: "accept" } }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-response").length === 4, "root reply");
    await replyForwarded(flow.harness, 3);
    assert.equal(flow.serverInput(), "none");
    assert.deepEqual(flow.binder.callbackFacts(), { threadId: ROOT_911, runId: flow.runId, activity: { state: "busy", turnId: TURN_911 }, userStop: "none" });
    assertNoSentinels(JSON.stringify(flow.harness.events));
    flow.tui.destroy();
  } finally {
    await flow.harness.teardown();
  }
});

test("#911: through the real relay, a malformed reply to another thread's matched request keeps its correlation and never fences the root", async () => {
  const flow = await bound911();
  try {
    flow.harness.upstream.send(jsonFrame({
      id: 41, method: "item/commandExecution/requestApproval", params: { threadId: "019a-thread-child", command: ["/bin/sh", "-c", COMMAND_SENTINEL] },
    }));
    await until(() => eventsOfKind(flow.harness.events, "input-request").length === 1, "child approval");
    flow.tui.write(jsonFrame({ id: 41, error: null }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 1, "malformed reply");
    const uncertain = eventsOfKind(flow.harness.events, "input-uncertain")[0];
    assert.ok(uncertain?.kind === "input-uncertain");
    assert.deepEqual(
      { reason: uncertain.reason, requestId: uncertain.requestId, requestIdType: uncertain.requestIdType, method: uncertain.method },
      { reason: "reply-malformed", requestId: "41", requestIdType: "number", method: "item/commandExecution/requestApproval" },
    );
    assert.equal(Object.hasOwn(uncertain, "threadId"), false, "the projection names no thread");
    assert.equal(eventsOfKind(flow.harness.events, "input-response").length, 0);
    assert.deepEqual(flow.binder.callbackServerInput(), { threadId: ROOT_911, runId: flow.runId, serverInput: "none" },
      "another thread's unproved closure never fences the root");
    assert.deepEqual(flow.binder.callbackFacts(), { threadId: ROOT_911, runId: flow.runId, activity: { state: "busy", turnId: TURN_911 }, userStop: "none" });

    // The same malformed reply to a root request fences the root.
    flow.harness.upstream.send(jsonFrame({ id: 42, method: "mcpServer/elicitation/request", params: { threadId: ROOT_911, message: OPTION_SENTINEL } }));
    await until(() => eventsOfKind(flow.harness.events, "input-request").length === 2, "root elicitation");
    flow.tui.write(jsonFrame({ id: 42, error: null }, { maskKey: flow.mask() }));
    await until(() => eventsOfKind(flow.harness.events, "input-uncertain").length === 2, "root malformed reply");
    assert.equal(flow.serverInput(), "unknown");
    assertNoSentinels(JSON.stringify(flow.harness.events));
    flow.tui.destroy();
  } finally {
    await flow.harness.teardown();
  }
});
