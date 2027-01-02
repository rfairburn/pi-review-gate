/**
 * #682: bounded native Claude inbox send primitive.
 *
 * Everything runs against owned mock Unix sockets in a private scratch
 * directory, plus an in-process fake transport for deadline, disconnect, and
 * reply-byte timing that a real socket cannot produce deterministically. No
 * Claude CLI, provider account, credential, or live prompt is used, and the
 * module is exercised standalone: it is not wired into any host.
 *
 * Wire bytes are asserted exactly against the proven Claude Code 2.1.330
 * inbox format: {"type":"auth","token"} then
 * {"type":"user","session_id","message":{"role":"user","content"}} as NDJSON.
 */
import assert from "node:assert/strict";
import {
  type BigIntStats,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Duplex } from "node:stream";
import { inspect } from "node:util";
import test, { after, afterEach } from "node:test";

import {
  CLAUDE_INBOX_MAX_TEXT_BYTES,
  CLAUDE_INBOX_MIN_CLI_VERSION,
  CLAUDE_INBOX_SUPPORTED_PLATFORMS,
  CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
  createClaudeInboxSendCapability,
  createClaudeWindowsBorrowedInboxSendCapability,
  isClaudeInboxSupportedCliVersion,
  sendClaudeInboxMessage,
  setClaudeInboxConnectorForTests,
  setClaudeInboxLstatForTests,
  setClaudeInboxPlatformForTests,
  type ClaudeInboxCapabilityInput,
  type ClaudeInboxSendCapability,
  type ClaudeInboxSendResult,
  type ClaudeWindowsBorrowedInboxBudget,
  type ClaudeWindowsBorrowedInboxCapabilityInput,
  type ClaudeWindowsBorrowedInboxOutcome,
  type ClaudeWindowsBorrowedInboxSend,
} from "../src/session-host/native-claude-inbox-delivery";
import { CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV, selectClaudeInboxAnnouncement } from "../src/session-host/native-claude-inbox-announcement";
import { sanitizeNativeHookProviderInput, type NativeHookEventMetadata } from "../src/session-host/native-hook-protocol";
import {
  WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM,
  selectWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import { createWindowsClaudeDaemonInboxPipeSend } from "../src/session-host/native-windows-claude-daemon-inbox-pipe-send";
import { WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION } from "../src/session-host/native-windows-claude-daemon-inventory";
import { encodeWindowsClaudeInboxBorrowedFrames } from "../src/session-host/native-windows-claude-inbox-frames";

// Mock transport tests run only where the sender supports the endpoint check.
const posix = CLAUDE_INBOX_SUPPORTED_PLATFORMS.includes(process.platform);
const SESSION_ID = "0f6b3c9e-1d2a-4b5c-8d7e-9f0a1b2c3d4e";
// Opaque fixture with whitespace, a newline, and non-ASCII: framing must
// preserve it exactly without assuming a provider token alphabet.
const HOOK_TOKEN = "HOOK-TOKEN-SECRET-682\n \u00e9 \u{1f511}";
const MESSAGE = "SECRET-MESSAGE-682\nsecond line é \u{1f600} \"quoted\"";


const scratch = posix ? mkdtempSync(join(tmpdir(), "pi-cib-")) : "";
let nameSeq = 0;
after(() => {
  if (posix) rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => {
  setClaudeInboxConnectorForTests(undefined);
  setClaudeInboxLstatForTests(undefined);
  setClaudeInboxPlatformForTests(undefined);
});

interface MockInbox {
  readonly path: string;
  readonly server: Server;
  readonly received: Buffer[];
  connections: number;
  readonly ended: Promise<void>;
  readonly sockets: Set<Socket>;
  close(): Promise<void>;
}

/** Busy-wait synchronously, so no timer callback can run meanwhile. */
function spin(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* spin */ }
}

function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Owned mock inbox: reads everything, writes zero bytes, like the evidenced endpoint. */
async function mockInbox(onConnection?: (socket: Socket) => void, directory = scratch): Promise<MockInbox> {
  const path = join(directory, `in${nameSeq++}.sock`);
  const received: Buffer[] = [];
  let resolveEnded!: () => void;
  const ended = new Promise<void>((resolve) => { resolveEnded = resolve; });
  const sockets = new Set<Socket>();
  const inbox: MockInbox = {
    path,
    sockets,
    received,
    connections: 0,
    ended,
    server: createServer((socket) => {
      inbox.connections += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      if (onConnection !== undefined) {
        onConnection(socket);
        return;
      }
      socket.on("data", (chunk: Buffer) => received.push(chunk));
      socket.on("end", () => resolveEnded());
    }),
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      inbox.server.close(() => resolve());
    }),
  };
  await new Promise<void>((resolve) => inbox.server.listen(path, resolve));
  return inbox;
}

function identityOf(path: string): ClaudeInboxCapabilityInput["endpoint"] {
  const stats = lstatSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino, uid: Number(stats.uid) };
}

function inputFor(path: string, overrides: Partial<ClaudeInboxCapabilityInput> = {}): ClaudeInboxCapabilityInput {
  return {
    launchId: "launch-682",
    sessionId: SESSION_ID,
    socketPath: path,
    endpoint: identityOf(path),
    hookToken: HOOK_TOKEN,
    claudeVersion: "2.1.330",
    isCurrent: () => true,
    ...overrides,
  };
}

function capabilityFor(path: string, overrides: Partial<ClaudeInboxCapabilityInput> = {}): ClaudeInboxSendCapability {
  const result = createClaudeInboxSendCapability(inputFor(path, overrides));
  assert.equal(result.ok, true, `capability should build: ${JSON.stringify(result)}`);
  return (result as { capability: ClaudeInboxSendCapability }).capability;
}

function assertNoSecrets(value: unknown, path?: string): void {
  const text = `${JSON.stringify(value)} ${inspect(value, { depth: 10 })}`;
  assert.doesNotMatch(text, /HOOK-TOKEN-SECRET-682/);
  assert.doesNotMatch(text, /SECRET-MESSAGE-682/);
  if (path !== undefined) assert.equal(text.includes(path), false, "names no socket path");
}

/** Fake transport whose timing the test controls. */
class FakeSocket extends Duplex {
  readonly writes: Buffer[] = [];
  holdWrites = false;
  writeSpinMs = 0;
  /** Counts entry into `end()` — the write path's only `end(payload)` call. */
  endCalls = 0;
  /** Runs (on the next turn) after the first write reaches the transport. */
  afterFirstWrite: ((socket: FakeSocket) => void) | undefined;
  destroyedByClient = false;
  constructor() {
    super({ allowHalfOpen: false });
  }
  _read(): void {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override end(...args: any[]): this {
    this.endCalls += 1;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument
    return super.end(...args);
  }
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.writes.push(chunk);
    if (this.writes.length === 1 && this.afterFirstWrite !== undefined) {
      const hook = this.afterFirstWrite;
      setImmediate(() => hook(this));
    }
    if (this.writeSpinMs > 0) spin(this.writeSpinMs);
    if (!this.holdWrites) callback();
  }
  _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.destroyedByClient = true;
    callback(error);
  }
}

test("sends one auth frame then one user frame with the exact session id and reports only sent_unconfirmed", { skip: !posix }, async () => {
  const directory = join(scratch, `group${nameSeq++}`);
  mkdirSync(directory);
  chmodSync(directory, 0o775);
  const inbox = await mockInbox(undefined, directory);
  try {
    const result = await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE);
    // Check the outcome first so a regression refuses visibly instead of
    // leaving the peer wait pending.
    assert.equal(result.disposition, "sent_unconfirmed", JSON.stringify(result));
    await within(inbox.ended, 5000, "peer end-of-stream");
    const wire = Buffer.concat(inbox.received).toString("utf8");
    assert.deepEqual(result, {
      disposition: "sent_unconfirmed",
      placement: "unconfirmed",
      launchId: "launch-682",
      bytesWritten: Buffer.byteLength(wire, "utf8"),
    });
    assert.equal(inbox.connections, 1);
    // Exact bytes, written out by hand (not via JSON.stringify): the auth frame
    // carries only type and token (no session_id); the user frame carries the
    // exact session id and the text as message content; newlines inside the
    // token and text stay escaped, so there are exactly two lines.
    const expected =
      '{"type":"auth","token":"HOOK-TOKEN-SECRET-682\\n \u00e9 \u{1f511}"}\n'
      + `{"type":"user","session_id":"${SESSION_ID}","message":{"role":"user","content":`
      + '"SECRET-MESSAGE-682\\nsecond line \u00e9 \u{1f600} \\"quoted\\""}}\n';
    assert.equal(wire, expected);
    assert.equal(wire.split("\n").length, 3, "exactly two newline-terminated frames");
    assertNoSecrets(result, inbox.path);
    assert.equal(Object.isFrozen(result), true);
  } finally {
    await inbox.close();
  }
});

test("capability construction refuses invalid or unsupported binding inputs", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    const good = inputFor(inbox.path);
    const cases: [string, Partial<ClaudeInboxCapabilityInput> | Record<string, unknown>, string][] = [
      ["empty launch id", { launchId: "" }, "invalid_launch_id"],
      ["launch id with spaces", { launchId: "a b" }, "invalid_launch_id"],
      ["session alias", { sessionId: "latest" }, "invalid_session_id"],
      ["braced session", { sessionId: `{${SESSION_ID}}` }, "invalid_session_id"],
      ["relative socket path", { socketPath: "inbox.sock" }, "invalid_socket_path"],
      ["non-normalized path", { socketPath: `${scratch}/../x.sock` }, "invalid_socket_path"],
      ["overlong path", { socketPath: `/${"a".repeat(200)}` }, "invalid_socket_path"],
      ["nul in path", { socketPath: "/tmp/a\0b" }, "invalid_socket_path"],
      ["numeric inode", { endpoint: { dev: 1, ino: 2, uid: 0 } }, "invalid_endpoint_identity"],
      ["missing endpoint", { endpoint: undefined }, "invalid_endpoint_identity"],
      ["empty token", { hookToken: "" }, "invalid_hook_token"],
      ["non-string token", { hookToken: 42 as unknown as string }, "invalid_hook_token"],
      ["lone surrogate in token", { hookToken: "\ud800" }, "invalid_hook_token"],
      ["oversize multibyte token", { hookToken: "\u00e9".repeat(2049) }, "invalid_hook_token"],
      ["CLI version below the floor", { claudeVersion: "2.1.329" }, "unsupported_cli_version"],
      ["older minor CLI version", { claudeVersion: "2.0.999" }, "unsupported_cli_version"],
      ["prerelease CLI version", { claudeVersion: "2.1.331-beta.1" }, "unsupported_cli_version"],
      ["build-tagged CLI version", { claudeVersion: "2.1.331+build" }, "unsupported_cli_version"],
      ["leading-zero CLI version", { claudeVersion: "2.01.331" }, "unsupported_cli_version"],
      ["two-component CLI version", { claudeVersion: "2.2" }, "unsupported_cli_version"],
      ["non-string CLI version", { claudeVersion: 2 as unknown as string }, "unsupported_cli_version"],
      ["missing CLI version", { claudeVersion: undefined }, "unsupported_cli_version"],
      ["missing current predicate", { isCurrent: undefined }, "invalid_current_predicate"],
    ];
    for (const [label, override, reason] of cases) {
      const result = createClaudeInboxSendCapability({ ...good, ...override } as ClaudeInboxCapabilityInput);
      assert.deepEqual(result, { ok: false, reason }, label);
      assertNoSecrets(result);
    }
  } finally {
    await inbox.close();
  }
});

test("only a host-minted capability sends, and it never serializes its secret", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    const capability = capabilityFor(inbox.path);
    assertNoSecrets(capability, inbox.path);
    assert.deepEqual(Object.keys(capability), []);
    for (const forged of [{}, null, Object.create(Object.getPrototypeOf(capability)), inputFor(inbox.path)]) {
      const result = await sendClaudeInboxMessage(forged as ClaudeInboxSendCapability, MESSAGE);
      assert.deepEqual(result, { disposition: "refused", reason: "invalid_capability" });
    }
    assert.equal(inbox.connections, 0);
  } finally {
    await inbox.close();
  }
});

test("pre-I/O refusals never connect: message, limits, options, currency, cancellation, platform", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    let current = true;
    const capability = capabilityFor(inbox.path, { isCurrent: () => current });
    const aborted = new AbortController();
    aborted.abort();
    const expectRefused = async (label: string, run: () => Promise<ClaudeInboxSendResult>, reason: string) => {
      const result = await run();
      assert.deepEqual(result, { disposition: "refused", reason }, label);
      assertNoSecrets(result, inbox.path);
    };
    await expectRefused("empty", () => sendClaudeInboxMessage(capability, ""), "invalid_message");
    await expectRefused("non-string", () => sendClaudeInboxMessage(capability, 42 as unknown as string), "invalid_message");
    await expectRefused("lone surrogate", () => sendClaudeInboxMessage(capability, "a\ud800b"), "invalid_message");
    await expectRefused("oversize", () => sendClaudeInboxMessage(capability, "x".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES + 1)), "message_too_large");
    await expectRefused("oversize before Unicode validation", () => sendClaudeInboxMessage(capability, "\ud800" + "x".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES)), "message_too_large");
    await expectRefused("oversize multibyte", () => sendClaudeInboxMessage(capability, "é".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES / 2 + 1)), "message_too_large");
    await expectRefused("escape-expanded frame", () => sendClaudeInboxMessage(capability, "\u0001".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES)), "message_too_large");
    await expectRefused("deadline too small", () => sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: 1 }), "invalid_options");
    await expectRefused("deadline too large", () => sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: 10 * 60_000 }), "invalid_options");
    await expectRefused("fractional deadline", () => sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: 100.5 }), "invalid_options");
    await expectRefused("pre-aborted", () => sendClaudeInboxMessage(capability, MESSAGE, { signal: aborted.signal }), "cancelled");
    current = false;
    await expectRefused("not current", () => sendClaudeInboxMessage(capability, MESSAGE), "not_current");
    current = true;
    const throwing = capabilityFor(inbox.path, { isCurrent: () => { throw new Error(HOOK_TOKEN); } });
    await expectRefused("current predicate throws", () => sendClaudeInboxMessage(throwing, MESSAGE), "not_current");
    for (const platform of ["win32", "darwin", "aix", "freebsd"] as NodeJS.Platform[]) {
      setClaudeInboxPlatformForTests(platform);
      await expectRefused(`platform ${platform}`, () => sendClaudeInboxMessage(capability, MESSAGE), "unsupported_platform");
    }
    setClaudeInboxPlatformForTests(undefined);
    assert.equal(inbox.connections, 0, "no refusal opened a connection");
  } finally {
    await inbox.close();
  }
});

test("fails closed when the path no longer names the owned endpoint identity", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    const owned = identityOf(inbox.path);
    const send = (overrides: Partial<ClaudeInboxCapabilityInput>) =>
      sendClaudeInboxMessage(capabilityFor(inbox.path, overrides), MESSAGE);
    assert.deepEqual(await send({ endpoint: { ...owned, ino: owned.ino + 1n } }), { disposition: "refused", reason: "endpoint_mismatch" });
    assert.deepEqual(await send({ endpoint: { ...owned, dev: owned.dev + 1n } }), { disposition: "refused", reason: "endpoint_mismatch" });
    assert.deepEqual(await send({ endpoint: { ...owned, uid: owned.uid + 1 } }), { disposition: "refused", reason: "endpoint_mismatch" });

    const link = join(scratch, `ln${nameSeq++}.sock`);
    symlinkSync(inbox.path, link);
    const viaLink = await sendClaudeInboxMessage(capabilityFor(inbox.path, { socketPath: link }), MESSAGE);
    assert.deepEqual(viaLink, { disposition: "refused", reason: "endpoint_mismatch" }, "a symlink is never followed");

    const file = join(scratch, `f${nameSeq++}.sock`);
    writeFileSync(file, "");
    const regular = await sendClaudeInboxMessage(capabilityFor(inbox.path, { socketPath: file, endpoint: identityOf(file) }), MESSAGE);
    assert.deepEqual(regular, { disposition: "refused", reason: "endpoint_mismatch" });

    const missing = await sendClaudeInboxMessage(capabilityFor(inbox.path, { socketPath: join(scratch, "absent.sock") }), MESSAGE);
    assert.deepEqual(missing, { disposition: "refused", reason: "endpoint_unavailable" });
    assert.equal(inbox.connections, 0);
  } finally {
    await inbox.close();
  }
});

test("re-checks endpoint and currency after connect, before any byte is written", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    let current = true;
    let fake!: FakeSocket;
    setClaudeInboxConnectorForTests(() => {
      fake = new FakeSocket();
      setImmediate(() => { current = false; fake.emit("connect"); });
      return fake;
    });
    const stale = await sendClaudeInboxMessage(capabilityFor(inbox.path, { isCurrent: () => current }), MESSAGE);
    assert.deepEqual(stale, { disposition: "refused", reason: "not_current" });
    assert.equal(fake.writes.length, 0);

    const capability = capabilityFor(inbox.path);
    setClaudeInboxConnectorForTests(() => {
      fake = new FakeSocket();
      setImmediate(() => { unlinkSync(inbox.path); fake.emit("connect"); });
      return fake;
    });
    const swapped = await sendClaudeInboxMessage(capability, MESSAGE);
    assert.deepEqual(swapped, { disposition: "refused", reason: "endpoint_unavailable" });
    assert.equal(fake.writes.length, 0);
    assert.equal(fake.destroyedByClient, true);
  } finally {
    await inbox.close();
  }
});

test("deadline, disconnect, cancellation, and reply bytes map to refused before writing and unknown after", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    const capability = capabilityFor(inbox.path);
    let fake!: FakeSocket;
    const install = (script: (socket: FakeSocket) => void) => setClaudeInboxConnectorForTests(() => {
      fake = new FakeSocket();
      script(fake);
      return fake;
    });

    install(() => undefined); // never connects
    const started = Date.now();
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: 100 }), { disposition: "refused", reason: "deadline_exceeded" });
    assert.ok(Date.now() - started < 2000, "deadline bounds the attempt");
    assert.equal(fake.destroyedByClient, true);

    install((socket) => setImmediate(() => socket.destroy(new Error(`ECONNREFUSED ${HOOK_TOKEN}`))));
    const refusedConnect = await sendClaudeInboxMessage(capability, MESSAGE);
    assert.deepEqual(refusedConnect, { disposition: "refused", reason: "connect_failed" });
    assertNoSecrets(refusedConnect);

    install(() => { throw new Error("connector failure"); });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE), { disposition: "refused", reason: "connect_failed" });

    const unknown = (reason: string) => ({ disposition: "unknown", reason, launchId: "launch-682" });

    install((socket) => { socket.holdWrites = true; setImmediate(() => socket.emit("connect")); });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: 100 }), unknown("deadline_exceeded"));
    assert.ok(fake.writes.length > 0, "bytes were handed over, so the outcome is unknown, not refused");

    install((socket) => {
      socket.holdWrites = true;
      socket.afterFirstWrite = (written) => written.destroy(new Error("EPIPE"));
      setImmediate(() => socket.emit("connect"));
    });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE), unknown("disconnected"));

    install((socket) => {
      socket.holdWrites = true;
      socket.afterFirstWrite = (written) => written.push(Buffer.from("ok\n"));
      setImmediate(() => socket.emit("connect"));
    });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE), unknown("unexpected_reply"));

    install((socket) => setImmediate(() => socket.push(Buffer.from("x"))));
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE), { disposition: "refused", reason: "unexpected_reply" });

    const controller = new AbortController();
    // An earlier listener on a shared signal must not be able to suppress cancellation.
    controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
    install((socket) => {
      socket.holdWrites = true;
      socket.afterFirstWrite = () => controller.abort();
      setImmediate(() => socket.emit("connect"));
    });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { signal: controller.signal, deadlineMs: 1000 }), unknown("cancelled"));

    const early = new AbortController();
    install(() => setImmediate(() => early.abort()));
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { signal: early.signal }), { disposition: "refused", reason: "cancelled" });
    assert.equal(fake.writes.length, 0);
    assert.equal(inbox.connections, 0, "fake transport never touched the real inbox");
  } finally {
    await inbox.close();
  }
});

test("a peer that drops the connection never yields a delivery claim and nothing is logged", { skip: !posix }, async () => {
  const inbox = await mockInbox((socket) => socket.destroy());
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  // Console only: the node:test reporter itself writes to process.stdout.
  let logged = 0;
  const count = () => { logged += 1; return true; };
  try {
    console.log = console.error = console.warn = console.info = console.debug = count;
    const result = await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE);
    Object.assign(console, originals);
    // Depending on when the drop is observed: before any byte (refused,
    // connect_failed), after bytes (unknown), or after the flush
    // (sent_unconfirmed, still unconfirmed). Never a delivery claim.
    assert.ok(
      result.disposition === "sent_unconfirmed"
        || result.disposition === "unknown"
        || (result.disposition === "refused" && result.reason === "connect_failed"),
      JSON.stringify(result),
    );
    if (result.disposition === "sent_unconfirmed") assert.equal(result.placement, "unconfirmed");
    assertNoSecrets(result, inbox.path);
    assert.equal(logged, 0, "the primitive logs nothing");
  } finally {
    Object.assign(console, originals);
    await inbox.close();
  }
});

test("refuses a matching socket whose namespace another user could replace, before any byte", { skip: !posix }, async () => {
  const cases: [string, number][] = [["world-writable parent", 0o777], ["other-write only", 0o702]];
  for (const [label, mode] of cases) {
    const directory = join(scratch, `open${nameSeq++}`);
    mkdirSync(directory);
    chmodSync(directory, mode);
    const inbox = await mockInbox(undefined, directory);
    try {
      const result = await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE);
      assert.deepEqual(result, { disposition: "refused", reason: "endpoint_unprotected" }, label);
      assert.equal(inbox.connections, 0, `${label}: no connection, so no token or message left the process`);
    } finally {
      await inbox.close();
    }
  }

  const real = join(scratch, `real${nameSeq++}`);
  mkdirSync(real, { mode: 0o700 });
  const aliased = join(scratch, `alias${nameSeq++}`);
  symlinkSync(real, aliased);
  const inbox = await mockInbox(undefined, real);
  try {
    const viaAlias = join(aliased, inbox.path.slice(real.length + 1));
    const result = await sendClaudeInboxMessage(capabilityFor(inbox.path, { socketPath: viaAlias }), MESSAGE);
    assert.deepEqual(result, { disposition: "refused", reason: "endpoint_unprotected" }, "a symlinked ancestor is refused");
    assert.equal(inbox.connections, 0);
  } finally {
    await inbox.close();
  }
});

test("accepts an owned socket under a sticky world-writable parent", { skip: !posix }, async () => {
  const directory = join(scratch, `sticky${nameSeq++}`);
  mkdirSync(directory);
  chmodSync(directory, 0o1777);
  const inbox = await mockInbox(undefined, directory);
  try {
    const result = await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE);
    assert.equal(result.disposition, "sent_unconfirmed", JSON.stringify(result));
    await within(inbox.ended, 5000, "peer end-of-stream");
    assert.equal(inbox.connections, 1);
  } finally {
    await inbox.close();
  }
});

test("an abort raised from either currency check is honored before any byte", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    const first = new AbortController();
    const abortOnFirst = capabilityFor(inbox.path, { isCurrent: () => { first.abort(); return true; } });
    assert.deepEqual(await sendClaudeInboxMessage(abortOnFirst, MESSAGE, { signal: first.signal }), { disposition: "refused", reason: "cancelled" });
    assert.equal(inbox.connections, 0, "the pre-connect abort is seen before connecting");

    let fake!: FakeSocket;
    setClaudeInboxConnectorForTests(() => {
      fake = new FakeSocket();
      setImmediate(() => fake.emit("connect"));
      return fake;
    });
    const second = new AbortController();
    let calls = 0;
    const abortOnSecond = capabilityFor(inbox.path, {
      isCurrent: () => { calls += 1; if (calls === 2) second.abort(); return true; },
    });
    assert.deepEqual(await sendClaudeInboxMessage(abortOnSecond, MESSAGE, { signal: second.signal }), { disposition: "refused", reason: "cancelled" });
    assert.equal(calls, 2);
    assert.equal(fake.writes.length, 0, "the post-connect abort stops the write");
    assert.equal(fake.writableEnded, false);
  } finally {
    await inbox.close();
  }
});

test("a deadline that expires during synchronous checks or the write is never reported as sent", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    let fake!: FakeSocket;
    let writeSpinMs = 0;
    let connectorCalls = 0;
    setClaudeInboxConnectorForTests(() => {
      connectorCalls += 1;
      fake = new FakeSocket();
      fake.writeSpinMs = writeSpinMs;
      setImmediate(() => fake.emit("connect"));
      return fake;
    });
    const slowFirstCheck = capabilityFor(inbox.path, { isCurrent: () => { spin(120); return true; } });
    assert.deepEqual(await sendClaudeInboxMessage(slowFirstCheck, MESSAGE, { deadlineMs: 50 }), { disposition: "refused", reason: "deadline_exceeded" });
    assert.equal(connectorCalls, 0, "expiry during preflight stops the connection");

    let calls = 0;
    const slowFinalCheck = capabilityFor(inbox.path, {
      isCurrent: () => { calls += 1; if (calls === 2) spin(120); return true; },
    });
    assert.deepEqual(await sendClaudeInboxMessage(slowFinalCheck, MESSAGE, { deadlineMs: 50 }), { disposition: "refused", reason: "deadline_exceeded" });
    assert.equal(fake.writes.length, 0, "expiry during the final validation stops the write");

    // #1020 review pass 3: the caller's guard is host code too. It returns
    // true but runs past the deadline on the second guard read after the
    // capability's final isCurrent(); the recheck after the guard must end
    // the attempt before any byte is entered.
    let finalChecks = 0;
    let readsAfterFinal = 0;
    const lateGuard = capabilityFor(inbox.path, { isCurrent: () => { finalChecks += 1; return true; } });
    assert.deepEqual(await sendClaudeInboxMessage(lateGuard, MESSAGE, {
      deadlineMs: 50,
      preWriteGuard: () => {
        if (finalChecks < 2) return true;
        readsAfterFinal += 1;
        if (readsAfterFinal >= 2) spin(120);
        return true;
      },
    }), { disposition: "refused", reason: "deadline_exceeded" },
      "a guard that outruns the deadline is rechecked after it returns");
    assert.equal(readsAfterFinal, 2, "the post-guard recheck followed the late guard read");
    assert.equal(fake.endCalls, 0, "the socket never entered end()");
    assert.equal(fake.writes.length, 0, "no byte was entered");

    writeSpinMs = 120;
    const result = await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE, { deadlineMs: 50 });
    assert.deepEqual(result, { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-682" });
    assert.ok(fake.writes.length > 0, "bytes were handed over before expiry was observed");
    assert.equal(inbox.connections, 0);
  } finally {
    await inbox.close();
  }
});

test("a stalled endpoint lookup is bounded by the deadline and cancellation, and never continues later", { skip: !posix }, async () => {
  const inbox = await mockInbox();
  try {
    let connectorCalls = 0;
    let connected = false;
    let fake: FakeSocket | undefined;
    setClaudeInboxConnectorForTests(() => {
      connectorCalls += 1;
      const socket = new FakeSocket();
      fake = socket;
      setImmediate(() => { connected = true; socket.emit("connect"); });
      return socket;
    });
    const real = (path: string): Promise<BigIntStats> => lstat(path, { bigint: true });
    const pending: (() => void)[] = [];
    let lookupCalls = 0;
    let stallActive = true;
    /** When set, only a lookup of exactly this path stalls. */
    let stallAt: string | undefined;
    // A stalled lookup captures a real stat now and withholds it until released.
    const lookup = (path: string): Promise<BigIntStats> => {
      lookupCalls += 1;
      if (!stallActive || (stallAt !== undefined && path !== stallAt)) return real(path);
      const stats = lstatSync(path, { bigint: true });
      return new Promise((resolve) => { pending.push(() => resolve(stats)); });
    };
    // Deliver the withheld (successful) result after the attempt settled: the
    // walk must stop there and never start another lookup, connect, or write.
    const releaseAndSettle = async () => {
      assert.equal(pending.length, 1, "exactly one lookup was in flight");
      const calls = lookupCalls;
      stallActive = false;
      for (const release of pending.splice(0)) release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(lookupCalls, calls, "a settled attempt never starts another lookup");
    };

    // The first (pre-connect) lookup never completes in time.
    setClaudeInboxLstatForTests(lookup);
    let started = performance.now();
    assert.deepEqual(await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE, { deadlineMs: 100 }), { disposition: "refused", reason: "deadline_exceeded" });
    assert.ok(performance.now() - started < 1000, "the deadline bounds a stalled lookup");
    assert.equal(connectorCalls, 0);
    await releaseAndSettle();
    assert.equal(connectorCalls, 0, "a late lookup result never continues the attempt");

    // The post-connect recheck stalls on the first ancestor ("/"), covering the
    // stop check inside the namespace walk; the first case covers the socket stat.
    stallActive = true;
    stallAt = "/";
    setClaudeInboxLstatForTests((path) => (connected ? lookup(path) : real(path)));
    started = performance.now();
    assert.deepEqual(await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE, { deadlineMs: 100 }), { disposition: "refused", reason: "deadline_exceeded" });
    assert.ok(performance.now() - started < 1000);
    assert.equal(connectorCalls, 1);
    assert.equal(fake?.writes.length, 0, "no byte before the recheck completes");
    await releaseAndSettle();
    assert.equal(fake?.writes.length, 0, "a late recheck result never writes");

    // Cancellation also bounds a stalled lookup.
    connected = false;
    stallActive = true;
    stallAt = undefined;
    setClaudeInboxLstatForTests(lookup);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    started = performance.now();
    assert.deepEqual(await sendClaudeInboxMessage(capabilityFor(inbox.path), MESSAGE, { signal: controller.signal }), { disposition: "refused", reason: "cancelled" });
    assert.ok(performance.now() - started < 1000);
    await releaseAndSettle();
    assert.equal(connectorCalls, 1, "no connection after cancellation");
    assert.equal(inbox.connections, 0);
  } finally {
    await inbox.close();
  }
});

test("#682: the sender floor admits 2.1.330 and newer stable versions only", () => {
  assert.equal(CLAUDE_INBOX_MIN_CLI_VERSION, "2.1.330");
  for (const version of ["2.1.330", "2.1.331", "2.1.1000", "2.2.0", "3.0.0"]) {
    assert.equal(isClaudeInboxSupportedCliVersion(version), true, version);
  }
  for (const version of [
    "2.1.329", "2.0.999", "1.99.999", "2.1.33", "0.0.0",
    "2.1", "2.1.330.0", "v2.1.330", "2.1.330-beta", "2.1.331+build", "02.1.330", "2.1.0330",
    "2.1.330 ", "2.1.330\n", "", undefined, null, 2.1,
  ]) {
    assert.equal(isClaudeInboxSupportedCliVersion(version), false, JSON.stringify(version));
  }
});

test("#682: capability construction admits 2.1.330 and newer stable versions only; nothing else about the binding relaxes", () => {
  // Pure construction: a synthetic, well-formed binding; nothing is bound, connected, or written.
  const synthetic: ClaudeInboxCapabilityInput = {
    launchId: "launch-682",
    sessionId: SESSION_ID,
    socketPath: "/synthetic/prg-inbox.sock",
    endpoint: { dev: 1n, ino: 2n, uid: 0 },
    hookToken: HOOK_TOKEN,
    claudeVersion: CLAUDE_INBOX_MIN_CLI_VERSION,
    isCurrent: () => true,
  };
  for (const claudeVersion of ["2.1.330", "2.1.331", "2.1.1000", "2.2.0", "3.0.0"]) {
    const result = createClaudeInboxSendCapability({ ...synthetic, claudeVersion });
    assert.equal(result.ok, true, claudeVersion);
    assertNoSecrets(result);
    assert.deepEqual(createClaudeInboxSendCapability({ ...synthetic, claudeVersion, hookToken: "" }),
      { ok: false, reason: "invalid_hook_token" }, claudeVersion);
    assert.deepEqual(createClaudeInboxSendCapability({ ...synthetic, claudeVersion, sessionId: "latest" }),
      { ok: false, reason: "invalid_session_id" }, claudeVersion);
    assert.deepEqual(createClaudeInboxSendCapability({ ...synthetic, claudeVersion, isCurrent: undefined as unknown as () => boolean }),
      { ok: false, reason: "invalid_current_predicate" }, claudeVersion);
  }
  for (const claudeVersion of [
    "2.1.329", "2.0.999", "1.99.999", "2.1.331-beta.1", "2.1.331+build", "2.01.331", "2.2", "v2.2.0", "2.2.0 ", "",
    undefined, 2.2,
  ]) {
    assert.deepEqual(
      createClaudeInboxSendCapability({ ...synthetic, claudeVersion: claudeVersion as unknown as string }),
      { ok: false, reason: "unsupported_cli_version" },
      JSON.stringify(claudeVersion),
    );
  }
});

/* ------------------------------------------------- #911/#912 Windows borrowed */

/*
 * The Windows borrowed capability as production mints it: directly over ONE
 * trusted host send callback (`createClaudeWindowsBorrowedInboxSendCapability`).
 * The instance manager hands it the Node pipe-send callback of the exact
 * authenticated announcement; here a scripted in-memory callback stands in for
 * it, so every delivery-module check (platform, message, options, currency,
 * deadline, cancellation, outcome mapping, single invocation) is observed
 * exactly. Nothing is spawned, no provider is contacted, and no credential is
 * used. One composed case, on the platform the pipe transport serves, sends
 * through the real pipe-send callback to an owned Node LOCAL pipe.
 */
const BORROWED_TOKEN = "fixture+hk/borrowed.token=911~1";
const BORROWED_DEADLINE_MS = 10_000;
const BORROWED_TEXT_BYTES = Buffer.byteLength(MESSAGE, "utf8");
const BORROWED_SENT: ClaudeWindowsBorrowedInboxOutcome = Object.freeze({ disposition: "sent_unconfirmed", bytesWritten: BORROWED_TEXT_BYTES });

interface BorrowedCall {
  readonly text: string;
  readonly budget: ClaudeWindowsBorrowedInboxBudget;
}

interface BorrowedCallback {
  readonly calls: BorrowedCall[];
  readonly send: ClaudeWindowsBorrowedInboxSend;
}

/** A scripted host callback: records every invocation and answers from `answer`. */
function borrowedCallback(
  answer: (call: BorrowedCall) => Promise<ClaudeWindowsBorrowedInboxOutcome> = () => Promise.resolve(BORROWED_SENT),
): BorrowedCallback {
  const calls: BorrowedCall[] = [];
  return {
    calls,
    send: (text, budget) => {
      const call: BorrowedCall = { text, budget };
      calls.push(call);
      return answer(call);
    },
  };
}

type BorrowedInputFields = Partial<Record<keyof ClaudeWindowsBorrowedInboxCapabilityInput, unknown>>;

function borrowedInput(send: unknown, extra: BorrowedInputFields = {}): ClaudeWindowsBorrowedInboxCapabilityInput {
  return {
    launchId: "launch-911",
    sessionId: SESSION_ID,
    claudeVersion: CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
    isCurrent: () => true,
    send,
    ...extra,
  } as ClaudeWindowsBorrowedInboxCapabilityInput;
}

/** Mint the direct borrowed capability and select the Windows send route. */
function mintBorrowed(send: ClaudeWindowsBorrowedInboxSend, extra: BorrowedInputFields = {}): ClaudeInboxSendCapability {
  setClaudeInboxPlatformForTests("win32");
  const minted = createClaudeWindowsBorrowedInboxSendCapability(borrowedInput(send, extra));
  assert.equal(minted.ok, true, JSON.stringify(minted));
  return (minted as { ok: true; capability: ClaudeInboxSendCapability }).capability;
}

/** No token, endpoint, or message anywhere in a value or its rendering. */
function assertNoBorrowedSecrets(value: unknown): void {
  const text = `${JSON.stringify(value)} ${inspect(value, { depth: 10, showHidden: true })}`;
  for (const secret of [BORROWED_TOKEN, "prg-cib-911", "SECRET-MESSAGE-682"]) {
    assert.equal(text.includes(secret), false, `names ${secret}`);
  }
}

function rootStart(sessionId: string): NativeHookEventMetadata {
  const result = sanitizeNativeHookProviderInput({ hook_event_name: "SessionStart", session_id: sessionId, source: "startup" });
  assert.equal(result.ok, true);
  return (result as { ok: true; metadata: NativeHookEventMetadata }).metadata;
}

function borrowedAnnouncement(endpoint: string, sessionId = SESSION_ID): WindowsClaudeDaemonInboxAnnouncementCandidate {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement(
    "claude",
    rootStart(sessionId),
    { [CLAUDE_INBOX_SOCKET_ENV]: endpoint, [CLAUDE_INBOX_TOKEN_ENV]: BORROWED_TOKEN },
    "win32",
  );
  assert.ok(candidate);
  return candidate;
}

test("#911/#912 borrowed: one send invokes the callback exactly once with a native dependent signal; an uncertain attempt is never replayed", async () => {
  let checks = 0;
  const callback = borrowedCallback();
  const capability = mintBorrowed(callback.send, { isCurrent: () => { checks += 1; return true; } });
  assert.equal(checks, 1, "checked at minting");
  assert.equal(callback.calls.length, 0, "minting never invokes the callback");
  const caller = new AbortController();
  const before = performance.now();
  const result = await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: caller.signal });
  assert.deepEqual(result, { disposition: "sent_unconfirmed", placement: "unconfirmed", launchId: "launch-911", bytesWritten: BORROWED_TEXT_BYTES });
  assert.equal(Object.isFrozen(result), true);
  assertNoBorrowedSecrets(result);
  assert.equal(checks, 2, "rechecked once, immediately before the callback");
  assert.equal(callback.calls.length, 1, "exactly one attempt");
  const { text, budget } = callback.calls[0]!;
  assert.equal(text, MESSAGE);
  assert.equal(Object.isFrozen(budget), true);
  assert.deepEqual(Reflect.ownKeys(budget).sort(), ["expiresAt", "signal"]);
  assert.ok(budget.expiresAt >= before + BORROWED_DEADLINE_MS && budget.expiresAt <= performance.now() + BORROWED_DEADLINE_MS, "the absolute expiry is fixed at entry");
  // The callback only ever sees a native dependent signal, never the caller's object.
  assert.notEqual(budget.signal, caller.signal);
  assert.equal(Object.getPrototypeOf(budget.signal), AbortSignal.prototype);
  assert.equal(budget.signal.aborted, false);
  caller.abort();
  assert.equal(budget.signal.aborted, true, "the dependent signal follows the caller's");

  // No replay: an uncertain attempt is reported once and never retried; a later send is one
  // fresh attempt of its own with its own text, never a repeat of the earlier one.
  const uncertain = borrowedCallback(() => Promise.resolve({ disposition: "unknown", reason: "disconnected" }));
  const once = mintBorrowed(uncertain.send);
  assert.deepEqual(await sendClaudeInboxMessage(once, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }),
    { disposition: "unknown", reason: "disconnected", launchId: "launch-911" });
  assert.equal(uncertain.calls.length, 1, "an uncertain attempt is never retried");
  assert.deepEqual(await sendClaudeInboxMessage(once, "second message", { deadlineMs: BORROWED_DEADLINE_MS }),
    { disposition: "unknown", reason: "disconnected", launchId: "launch-911" });
  assert.deepEqual(uncertain.calls.map((call) => call.text), [MESSAGE, "second message"], "one invocation per send");
});

test("#911/#912 borrowed: a stale, throwing, or merely truthy host predicate refuses at minting and before the callback", async () => {
  for (const [name, isCurrent] of [
    ["stale", () => false],
    ["throws", () => { throw new Error("revoked"); }],
    ["truthy, not true", () => "yes"],
  ] as const) {
    const callback = borrowedCallback();
    setClaudeInboxPlatformForTests("win32");
    assert.deepEqual(createClaudeWindowsBorrowedInboxSendCapability(borrowedInput(callback.send, { isCurrent })), { ok: false, reason: "not_current" }, name);
    // Current at minting, then the same predicate shape at send time: refused, the callback never runs.
    let calls = 0;
    const capability = mintBorrowed(callback.send, { isCurrent: () => (++calls === 1 ? true : isCurrent()) });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" }, name);
    assert.equal(calls, 2, `${name}: checked at minting and before the callback`);
    assert.equal(callback.calls.length, 0, `${name}: the callback never ran`);
  }
  // A row retired after minting stays refused on every later send.
  let live = true;
  const callback = borrowedCallback();
  const capability = mintBorrowed(callback.send, { isCurrent: () => live });
  live = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
  }
  assert.equal(callback.calls.length, 0);
});

test("#911/#912 borrowed: cancellation and the deadline refuse before the callback; afterwards they are unknown and a late outcome is never credited", async () => {
  // Already cancelled: refused before the callback.
  const aborted = new AbortController();
  aborted.abort();
  let callback = borrowedCallback();
  let capability = mintBorrowed(callback.send);
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { signal: aborted.signal }), { disposition: "refused", reason: "cancelled" });
  assert.equal(callback.calls.length, 0);

  // Cancelled inside the host predicate's own check before the callback: refused, never invoked.
  const atCheck = new AbortController();
  let calls = 0;
  callback = borrowedCallback();
  capability = mintBorrowed(callback.send, { isCurrent: () => { if (++calls === 2) atCheck.abort(); return true; } });
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: atCheck.signal }),
    { disposition: "refused", reason: "cancelled" });
  assert.equal(callback.calls.length, 0, "a cancellation inside the currency check never reaches the callback");

  // A deadline spent inside the host predicate: refused, never invoked.
  calls = 0;
  callback = borrowedCallback();
  capability = mintBorrowed(callback.send, { isCurrent: () => { if (++calls === 2) spin(150); return true; } });
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: 100 }), { disposition: "refused", reason: "deadline_exceeded" });
  assert.equal(callback.calls.length, 0);

  // Cancelled while the callback runs, then it reports success: unknown, never credited.
  const during = new AbortController();
  callback = borrowedCallback(() => { during.abort(); return Promise.resolve(BORROWED_SENT); });
  const cancelled = await sendClaudeInboxMessage(mintBorrowed(callback.send), MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: during.signal });
  assert.deepEqual(cancelled, { disposition: "unknown", reason: "cancelled", launchId: "launch-911" });
  assertNoBorrowedSecrets(cancelled);
  assert.equal(callback.calls.length, 1);
  // A callback that throws after cancellation may have started its attempt: unknown, not refused.
  const thrown = new AbortController();
  callback = borrowedCallback(() => { thrown.abort(); throw new Error("fault"); });
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(callback.send), MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: thrown.signal }),
    { disposition: "unknown", reason: "cancelled", launchId: "launch-911" });

  // A success observed at or after the expiry is never credited.
  callback = borrowedCallback(() => { spin(150); return Promise.resolve(BORROWED_SENT); });
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(callback.send), MESSAGE, { deadlineMs: 100 }),
    { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-911" });

  // The caller's wait ends at the deadline even if the callback never settles; a late success
  // is ignored and a late rejection is still observed (no unhandled rejection).
  const expired = { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-911" };
  const started = performance.now();
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(() => new Promise(() => undefined)), MESSAGE, { deadlineMs: 100 }), expired);
  assert.ok(performance.now() - started < 5_000, "bounded by the caller's deadline");
  let settle: ((outcome: ClaudeWindowsBorrowedInboxOutcome) => void) | undefined;
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(() => new Promise((resolve) => { settle = resolve; })), MESSAGE, { deadlineMs: 100 }), expired);
  settle!(BORROWED_SENT);
  let fail: ((error: unknown) => void) | undefined;
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(() => new Promise((_resolve, reject) => { fail = reject; })), MESSAGE, { deadlineMs: 100 }), expired);
  fail!(new Error("late"));
  await new Promise((resolve) => setImmediate(resolve));
});

test("#911/#912 borrowed: the callback's closed outcomes map exactly; anything malformed, thrown, rejected, or hostile is unknown, never sent or refused", async () => {
  const run = async (answer: () => Promise<ClaudeWindowsBorrowedInboxOutcome>): Promise<ClaudeInboxSendResult> => {
    const callback = borrowedCallback(answer);
    const result = await sendClaudeInboxMessage(mintBorrowed(callback.send), MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS });
    assert.equal(callback.calls.length, 1, "exactly one invocation");
    assertNoBorrowedSecrets(result);
    return result;
  };
  // Proven not-sent refusals keep their fixed public reason; uncertain outcomes keep theirs.
  for (const reason of ["connect_failed", "endpoint_unavailable", "endpoint_mismatch", "endpoint_unprotected", "not_current", "invalid_message", "message_too_large", "invalid_options", "cancelled", "deadline_exceeded"] as const) {
    assert.deepEqual(await run(() => Promise.resolve({ disposition: "refused", reason })), { disposition: "refused", reason }, reason);
  }
  for (const reason of ["disconnected", "unexpected_reply", "deadline_exceeded", "cancelled"] as const) {
    assert.deepEqual(await run(() => Promise.resolve({ disposition: "unknown", reason })), { disposition: "unknown", reason, launchId: "launch-911" }, reason);
  }
  const unknown = { disposition: "unknown", reason: "disconnected", launchId: "launch-911" };
  const hostileThen = {};
  Object.defineProperty(hostileThen, "then", { get: () => { throw new Error("boom"); } });
  const hostilePromise = Promise.resolve(BORROWED_SENT);
  Object.defineProperty(hostilePromise, "constructor", { get: () => { throw new Error("boom"); } });
  const accessorOutcome = {};
  Object.defineProperty(accessorOutcome, "disposition", { get: () => { throw new Error("boom"); } });
  const accessorBytes = { disposition: "sent_unconfirmed" };
  Object.defineProperty(accessorBytes, "bytesWritten", { get: () => { throw new Error("boom"); } });
  for (const [name, answer] of [
    ["throws", () => { throw new Error("boom"); }],
    ["rejects", () => Promise.reject(new Error("boom"))],
    ["null", () => Promise.resolve(null)],
    ["string", () => Promise.resolve("sent_unconfirmed")],
    ["made-up refusal", () => Promise.resolve({ disposition: "refused", reason: "made_up" })],
    ["made-up unknown", () => Promise.resolve({ disposition: "unknown", reason: "made_up" })],
    ["zero bytes", () => Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: 0 })],
    ["negative bytes", () => Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: -1 })],
    ["fractional bytes", () => Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: 1.5 })],
    ["string bytes", () => Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: "9" })],
    ["delivered", () => Promise.resolve({ disposition: "delivered" })],
    ["hostile then", () => hostileThen],
    ["hostile promise constructor", () => hostilePromise],
    ["throwing disposition", () => Promise.resolve(accessorOutcome)],
    ["throwing byte count", () => Promise.resolve(accessorBytes)],
  ] as const) {
    assert.deepEqual(await run(answer as unknown as () => Promise<ClaudeWindowsBorrowedInboxOutcome>), unknown, name);
  }
});

test("#911/#912 borrowed: minting refuses invalid scope, version, or inputs; a look-alike or another family never reaches the callback", async () => {
  const callback = borrowedCallback();
  const refusedWith = (extra: BorrowedInputFields): unknown => createClaudeWindowsBorrowedInboxSendCapability(borrowedInput(callback.send, extra));
  // The borrowed floor is the verified daemon inventory floor, not the shared inbox floor.
  assert.equal(CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION, WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION);
  for (const claudeVersion of ["2.1.336", "2.1.400", "2.2.0", "3.0.0"]) {
    const minted = createClaudeWindowsBorrowedInboxSendCapability(borrowedInput(callback.send, { claudeVersion }));
    assert.equal(minted.ok, true, claudeVersion);
    assertNoBorrowedSecrets(minted);
  }
  for (const claudeVersion of ["2.1.335", "2.1.330", CLAUDE_INBOX_MIN_CLI_VERSION, "2.1.336-beta", "2.1.336+build", "v2.1.336", "2.1.336 ", "", undefined, null, 2.2]) {
    assert.deepEqual(refusedWith({ claudeVersion }), { ok: false, reason: "unsupported_cli_version" }, JSON.stringify(claudeVersion));
  }
  for (const launchId of ["", "-leading", "has space", "x".repeat(129), undefined, 7]) {
    assert.deepEqual(refusedWith({ launchId }), { ok: false, reason: "invalid_launch_id" }, JSON.stringify(launchId));
  }
  // Only the exact canonical lowercase session the inbox was announced for.
  for (const sessionId of [SESSION_ID.toUpperCase(), "latest", "", undefined, 7]) {
    assert.deepEqual(refusedWith({ sessionId }), { ok: false, reason: "invalid_session_id" }, JSON.stringify(sessionId));
  }
  for (const fields of [{ isCurrent: undefined }, { isCurrent: true }, { send: undefined }, { send: {} }] as BorrowedInputFields[]) {
    assert.deepEqual(refusedWith(fields), { ok: false, reason: "invalid_current_predicate" });
  }
  // A hostile or absent input object never throws through; each field is read once.
  const hostile = new Proxy({}, { get: () => { throw new Error("hostile"); } });
  assert.deepEqual(createClaudeWindowsBorrowedInboxSendCapability(hostile as never), { ok: false, reason: "invalid_launch_id" });
  assert.deepEqual(createClaudeWindowsBorrowedInboxSendCapability(null as never), { ok: false, reason: "invalid_launch_id" });
  const throwingSend = borrowedInput(callback.send);
  Object.defineProperty(throwingSend, "send", { enumerable: true, get: () => { throw new Error("hostile"); } });
  assert.deepEqual(createClaudeWindowsBorrowedInboxSendCapability(throwingSend), { ok: false, reason: "invalid_launch_id" });
  let reads = 0;
  const counted = borrowedInput(callback.send);
  Object.defineProperty(counted, "isCurrent", { enumerable: true, get: () => { reads += 1; return () => true; } });
  assert.equal(createClaudeWindowsBorrowedInboxSendCapability(counted).ok, true);
  assert.equal(reads, 1, "the predicate field is read once");
  assert.equal(callback.calls.length, 0, "no mint or refusal invoked the callback");

  // A look-alike is refused by the brand check; another family keeps its own route.
  const minted = mintBorrowed(callback.send);
  const lookAlike = Object.freeze(Object.create(Object.getPrototypeOf(minted) as object)) as ClaudeInboxSendCapability;
  assert.deepEqual(await sendClaudeInboxMessage(lookAlike, MESSAGE), { disposition: "refused", reason: "invalid_capability" });
  assert.deepEqual(await sendClaudeInboxMessage({} as ClaudeInboxSendCapability, MESSAGE), { disposition: "refused", reason: "invalid_capability" });
  const posixCapability = createClaudeInboxSendCapability({
    launchId: "launch-posix",
    sessionId: SESSION_ID,
    socketPath: "/synthetic/prg-inbox.sock",
    endpoint: { dev: 1n, ino: 2n, uid: 0 },
    hookToken: HOOK_TOKEN,
    claudeVersion: CLAUDE_INBOX_MIN_CLI_VERSION,
    isCurrent: () => true,
  });
  assert.ok(posixCapability.ok);
  assert.deepEqual(await sendClaudeInboxMessage(posixCapability.capability, MESSAGE), { disposition: "refused", reason: "unsupported_platform" },
    "the POSIX socket route never serves the Windows platform");
  assert.equal(callback.calls.length, 0, "no other family reached the borrowed callback");
});

test("#911/#912 borrowed: opaque and private; refused off Windows; message, option, and signal refusals never reach the callback", async () => {
  const callback = borrowedCallback();
  const capability = mintBorrowed(callback.send);
  assert.deepEqual(Reflect.ownKeys(capability), []);
  assert.equal(Object.isFrozen(capability), true);
  assert.equal(JSON.stringify(capability), "\"[ClaudeInboxSendCapability]\"");
  assert.equal(inspect(capability), "[ClaudeInboxSendCapability]");

  // Off Windows: refused before the callback.
  for (const platform of ["linux", "darwin"] as const) {
    setClaudeInboxPlatformForTests(platform);
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "unsupported_platform" });
  }
  setClaudeInboxPlatformForTests("win32");

  // Local message refusals.
  for (const [text, reason] of [
    ["", "invalid_message"],
    ["lone \ud800", "invalid_message"],
    [7, "invalid_message"],
    ["x".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES + 1), "message_too_large"],
    ["é".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES / 2 + 1), "message_too_large"],
  ] as const) {
    assert.deepEqual(await sendClaudeInboxMessage(capability, text as string, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason }, JSON.stringify(text).slice(0, 40));
  }

  // Hostile options and forged signals: throwing reads, proxies, and non-native or copied signal state.
  const throwingDeadline = {};
  Object.defineProperty(throwingDeadline, "deadlineMs", { enumerable: true, get: () => { throw new Error("boom"); } });
  const throwingSignal = {};
  Object.defineProperty(throwingSignal, "signal", { enumerable: true, get: () => { throw new Error("boom"); } });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const real = new AbortController().signal;
  const copied = Object.create(AbortSignal.prototype) as AbortSignal;
  for (const key of Reflect.ownKeys(real)) Object.defineProperty(copied, key, Object.getOwnPropertyDescriptor(real, key)!);
  for (const [index, options] of [
    null,
    7,
    throwingDeadline,
    throwingSignal,
    new Proxy({}, { get: () => { throw new Error("boom"); } }),
    revoked.proxy,
    { deadlineMs: 10 },
    { deadlineMs: 0 },
    { deadlineMs: 30_001 },
    { deadlineMs: 1.5 },
    { deadlineMs: null },
    { signal: {} },
    { signal: { aborted: false } },
    { signal: Object.create(AbortSignal.prototype) },
    { signal: Object.create(new AbortController().signal) },
    { signal: copied },
    { signal: new Proxy(real, {}) },
    { signal: new Proxy(real, { get: () => false }) },
  ].entries()) {
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, options as never), { disposition: "refused", reason: "invalid_options" }, `hostile options #${index}`);
  }
  // A genuine signal whose `aborted` is shadowed is read natively: still cancelled.
  const shadowed = new AbortController();
  shadowed.abort();
  Object.defineProperty(shadowed.signal, "aborted", { value: false });
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: shadowed.signal }), { disposition: "refused", reason: "cancelled" });
  assert.equal(callback.calls.length, 0, "no refusal invoked the callback");

  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: real }),
    { disposition: "sent_unconfirmed", placement: "unconfirmed", launchId: "launch-911", bytesWritten: BORROWED_TEXT_BYTES });
  assert.equal(callback.calls.length, 1);
});

test("#911/#912 borrowed: the direct mint over the real pipe-send callback writes the fixed frames once to the announced LOCAL pipe", {
  skip: process.platform === WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM ? false : "the Node pipe-send callback serves only the platform whose provider announces a LOCAL pipe",
  timeout: 60_000,
}, async () => {
  const endpoint = `\\\\.\\pipe\\LOCAL\\prg-cib-911-${process.pid}`;
  const chunks: Buffer[] = [];
  const sockets: Socket[] = [];
  let accepted = 0;
  const server = createServer((socket) => {
    accepted += 1;
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => resolve());
  });
  try {
    let live = true;
    const isCurrent = (): boolean => live;
    // The instance manager's composition: one pipe-send callback per accepted announcement,
    // minted into the borrowed capability for the same session and currency.
    const send = createWindowsClaudeDaemonInboxPipeSend({ candidate: borrowedAnnouncement(endpoint), sessionId: SESSION_ID, isCurrent });
    assert.ok(send.ok, send.ok ? "" : send.reason);
    const created = createClaudeWindowsBorrowedInboxSendCapability({
      launchId: "launch-911", sessionId: SESSION_ID, claudeVersion: CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION, isCurrent, send: send.send,
    });
    assert.ok(created.ok);
    const frames = encodeWindowsClaudeInboxBorrowedFrames(SESSION_ID, BORROWED_TOKEN, MESSAGE)!;
    const result = await sendClaudeInboxMessage(created.capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS });
    assert.deepEqual(result, { disposition: "sent_unconfirmed", placement: "unconfirmed", launchId: "launch-911", bytesWritten: BORROWED_TEXT_BYTES });
    assertNoBorrowedSecrets(result);
    const until = performance.now() + 10_000;
    while (Buffer.concat(chunks).length < frames.length && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(Buffer.concat(chunks).equals(frames), "exactly the fixed two frames, once");
    assert.equal(accepted, 1, "one connection for one send");

    // Valid text whose fixed frame encoding exceeds a frame is refused with no connection.
    const escaped = "\u0001".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES);
    assert.equal(encodeWindowsClaudeInboxBorrowedFrames(SESSION_ID, BORROWED_TOKEN, escaped), null);
    assert.deepEqual(await sendClaudeInboxMessage(created.capability, escaped, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "message_too_large" });
    // A retired row is refused before the callback with no connection.
    live = false;
    assert.deepEqual(await sendClaudeInboxMessage(created.capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
    assert.equal(accepted, 1, "no further connection");
    assert.ok(Buffer.concat(chunks).equals(frames), "no further bytes");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("#911/#912 borrowed: inert in production except the run inbox slot's one direct mint over the ordinary pipe-send callback", () => {
  // The one product mint is the host's ordinary callback: the run's inbox slot mints exactly
  // once, from the Node pipe-send callback of the exact authenticated Windows announcement, and
  // no other product source mints a borrowed capability at all.
  const root = join(__dirname, "..", "..", "src");
  const delivery = join(root, "session-host", "native-claude-inbox-delivery.ts");
  const ordinaryCaller = join(root, "session-host", "native-claude-inbox-slot.ts");
  const pipeSend = join(root, "session-host", "native-windows-claude-daemon-inbox-pipe-send.ts");
  const listTs = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? listTs(full) : entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
  const pipeSendCallers: string[] = [];
  for (const file of listTs(root)) {
    if (file === delivery) continue;
    const text = readFileSync(file, "utf8");
    if (file === ordinaryCaller) {
      assert.equal(count(text, "createClaudeWindowsBorrowedInboxSendCapability"), 2, "the inbox slot imports the mint and calls it once");
      assert.equal(count(text, "createClaudeWindowsBorrowedInboxSendCapability({"), 1);
      assert.equal(count(text, "createWindowsClaudeDaemonInboxPipeSend("), 1, "one ordinary pipe-send callback per accepted announcement");
      assert.match(text, /^import \{ createWindowsClaudeDaemonInboxPipeSend \} from "\.\/native-windows-claude-daemon-inbox-pipe-send";\r?$/mu);
      assert.match(
        text,
        /const send = createWindowsClaudeDaemonInboxPipeSend\(\{ candidate, sessionId: binding\.sessionId, isCurrent \}\);\s+const created = send\.ok \? createClaudeWindowsBorrowedInboxSendCapability\(\{\s+launchId: binding\.launchId, sessionId: binding\.sessionId, claudeVersion: version, isCurrent, send: send\.send,\s+\}\) : undefined;/u,
        "the only product mint sends through the exact announcement's own pipe-send callback, bound to the same session and currency",
      );
    } else {
      assert.equal(text.includes("createClaudeWindowsBorrowedInboxSendCapability"), false, `${file} must not mint a borrowed capability`);
      if (file !== pipeSend && text.includes("native-windows-claude-daemon-inbox-pipe-send")) pipeSendCallers.push(file);
    }
  }
  assert.deepEqual(pipeSendCallers, [], "only the inbox slot reaches the ordinary pipe-send callback");
  // The ordinary callback is ordinary Node socket I/O: it imports only delivery types (never the
  // mint), and no helper process or custody script.
  const pipeSendText = readFileSync(pipeSend, "utf8");
  const pipeSendImports = [...pipeSendText.matchAll(/^import (?:type )?\{?([\s\S]*?)\}? from "([^"]+)";\r?$/gmu)];
  assert.deepEqual(pipeSendImports.map((m) => m[2]).sort(), [
    "./native-claude-inbox-delivery",
    "./native-windows-claude-daemon-inbox-announcement",
    "./native-windows-claude-inbox-frames",
    "node:events",
    "node:net",
    "node:perf_hooks",
    "node:stream",
  ]);
  const deliveryImport = pipeSendImports.find((m) => m[2] === "./native-claude-inbox-delivery")![1]!;
  for (const name of deliveryImport.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "")) {
    assert.match(name, /^type \w+$/u, "the ordinary callback imports delivery types only, never a mint");
  }
  // No module cycle: the delivery module imports none of the Windows sender's dependencies.
  const deliveryImports = [...readFileSync(delivery, "utf8").matchAll(/^import [\s\S]*? from "([^"]+)";\r?$/gmu)].map((m) => m[1]!);
  assert.ok(deliveryImports.length > 0);
  for (const dependency of deliveryImports) {
    assert.ok(!/daemon-inbox|inbox-frames|custody|version-probe|version-runner|host-composition/u.test(dependency), dependency);
  }
});
