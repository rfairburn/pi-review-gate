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
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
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
import { Duplex, PassThrough } from "node:stream";
import { inspect } from "node:util";
import test, { after, afterEach } from "node:test";

import {
  CLAUDE_INBOX_MAX_TEXT_BYTES,
  CLAUDE_INBOX_MIN_CLI_VERSION,
  CLAUDE_INBOX_SUPPORTED_PLATFORMS,
  CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
  createClaudeInboxSendCapability,
  createClaudeWindowsBorrowedInboxSendCapability,
  createClaudeWindowsCustodyInboxSendCapability,
  isClaudeInboxSupportedCliVersion,
  sendClaudeInboxMessage,
  setClaudeInboxConnectorForTests,
  setClaudeInboxLstatForTests,
  setClaudeInboxPlatformForTests,
  type ClaudeInboxCapabilityInput,
  type ClaudeInboxSendCapability,
  type ClaudeInboxSendResult,
} from "../src/session-host/native-claude-inbox-delivery";
import { CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV, selectClaudeInboxAnnouncement } from "../src/session-host/native-claude-inbox-announcement";
import { sanitizeNativeHookProviderInput, type NativeHookEventMetadata } from "../src/session-host/native-hook-protocol";
import {
  selectWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import { WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION } from "../src/session-host/native-windows-claude-daemon-inventory";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT,
  encodeWindowsClaudeInboxBorrowedFrames,
  type WindowsClaudeInboxBorrowedTransportSpawn,
} from "../src/session-host/native-windows-claude-inbox-borrowed-transport";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN,
  mintWindowsClaudeInboxBorrowedSendCapability,
  type WindowsClaudeInboxBorrowedSenderInput,
  type WindowsClaudeInboxBorrowedSenderSeams,
} from "../src/session-host/native-windows-claude-inbox-borrowed-sender";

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
  borrowedSpawn = undefined;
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
  /** Runs (on the next turn) after the first write reaches the transport. */
  afterFirstWrite: ((socket: FakeSocket) => void) | undefined;
  destroyedByClient = false;
  constructor() {
    super({ allowHalfOpen: false });
  }
  _read(): void {}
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
  const inbox = await mockInbox();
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
  const cases: [string, number][] = [["world-writable parent", 0o777], ["group-writable parent", 0o770]];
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
 * The borrowed capability through the existing opaque callback API, driven by a
 * scripted in-memory helper behind the borrowed transport's spawn seam. Synthetic
 * constants only: nothing is spawned, no PowerShell runs, no pipe, daemon, or
 * provider is contacted, and no credential is used.
 *
 * Provenance: these are the retained delivery tests of the earlier borrowed
 * capability design (minted inside this module), ported onto the inert callback
 * adapter (`mintWindowsClaudeInboxBorrowedSendCapability`) that mints the delivery
 * module's opaque capability, with the same observable send results, spawn,
 * write, kill, and host-predicate counts. Where the callback API differs, the
 * port is stated inline: the adapter takes `candidate` for `announcement`, builds
 * the frozen helper environment from a host-environment seam instead of taking a
 * `helperEnvironment` callback, and names its own mint refusals
 * (`invalid_candidate`, `invalid_powershell`, `invalid_environment`).
 */
const BORROWED_TOKEN = "BORROWED-TOKEN-SECRET-911";
const BORROWED_ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-borrowed-911";
const BORROWED_PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const BORROWED_READY = "READY P=4242 C=134000000000000000 T=1234";
const BORROWED_FRAME_BYTES = encodeWindowsClaudeInboxBorrowedFrames(SESSION_ID, BORROWED_TOKEN, MESSAGE)!.length;
const BORROWED_TEXT_BYTES = Buffer.byteLength(MESSAGE, "utf8");
const BORROWED_DEADLINE_MS = 10_000;

/** The spawn seam the next minted borrowed capability uses (set by `borrowedHelper`). */
let borrowedSpawn: WindowsClaudeInboxBorrowedTransportSpawn | undefined;

function borrowedPin(): Record<string, string> {
  return {
    Pid: "4242",
    CreatedTicks: "134000000000000000",
    ImageFile: "C:\\Program Files\\Synthetic\\fixture.exe",
    ImageDev: "4294967295",
    ImageIno: "18446744073709551615",
    ImageSize: "123456",
    ImageMtimeNs: "1700000000123456700",
    ImageCtimeNs: "1700000000123456800",
    ImageBirthTicks: "133000000000000000",
    SessionId: SESSION_ID,
    Workspace: "C:\\Synthetic\\workspace",
    Slot: "slot-911",
    Currency: "7",
  };
}

/** A synthetic same-user host environment the adapter freezes its helper environment from. */
function borrowedHostEnvironment(): Record<string, string> {
  return {
    SystemRoot: "C:\\Windows",
    SystemDrive: "C:",
    windir: "C:\\Windows",
    TEMP: "C:\\Users\\fixture\\AppData\\Local\\Temp",
    TMP: "C:\\Users\\fixture\\AppData\\Local\\Temp",
    USERPROFILE: "C:\\Users\\fixture",
    PATH: "C:\\Windows\\System32",
  };
}

function rootStart(sessionId: string): NativeHookEventMetadata {
  const result = sanitizeNativeHookProviderInput({ hook_event_name: "SessionStart", session_id: sessionId, source: "startup" });
  assert.equal(result.ok, true);
  return (result as { ok: true; metadata: NativeHookEventMetadata }).metadata;
}

function borrowedAnnouncement(sessionId = SESSION_ID): WindowsClaudeDaemonInboxAnnouncementCandidate {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement(
    "claude",
    rootStart(sessionId),
    { [CLAUDE_INBOX_SOCKET_ENV]: BORROWED_ENDPOINT, [CLAUDE_INBOX_TOKEN_ENV]: BORROWED_TOKEN },
    "win32",
  );
  assert.ok(candidate);
  return candidate;
}

type BorrowedInputFields = Partial<Record<keyof WindowsClaudeInboxBorrowedSenderInput, unknown>>;

function borrowedInput(extra: BorrowedInputFields = {}): WindowsClaudeInboxBorrowedSenderInput {
  return {
    optIn: WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN,
    launchId: "launch-911",
    claudeVersion: CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
    candidate: borrowedAnnouncement(),
    pin: borrowedPin(),
    isCurrent: () => true,
    authorize: () => true,
    powershellPath: BORROWED_PS,
    ...extra,
  } as WindowsClaudeInboxBorrowedSenderInput;
}

/** Mint through the adapter with the default transport cleanup (no `cleanupMs` seam). */
function mintBorrowedResult(extra: BorrowedInputFields = {}, seams: Partial<WindowsClaudeInboxBorrowedSenderSeams> = {}) {
  return mintWindowsClaudeInboxBorrowedSendCapability(borrowedInput(extra), {
    environment: borrowedHostEnvironment(),
    ...(borrowedSpawn === undefined ? {} : { spawn: borrowedSpawn }),
    ...seams,
  });
}

function mintBorrowed(extra: BorrowedInputFields = {}, seams: Partial<WindowsClaudeInboxBorrowedSenderSeams> = {}): ClaudeInboxSendCapability {
  const minted = mintBorrowedResult(extra, seams);
  assert.equal(minted.ok, true, JSON.stringify(minted));
  return (minted as { ok: true; capability: ClaudeInboxSendCapability }).capability;
}

interface BorrowedEmit {
  /** One record bound to the helper's own nonce. */
  line(body: string): void;
  /** Raw stdout bytes (for forged records). */
  raw(text: string): void;
  close(code: number | null): void;
}

interface BorrowedSeen {
  spawns: number;
  kills: number;
  /** Whether the helper has closed (its exit and close events were emitted). */
  exited: boolean;
  writes: Buffer[];
  args: string[][];
  envs: unknown[];
  closed: Promise<void>;
}

/**
 * A scripted borrowed helper: `afterFrame` runs once the startup frame and
 * endpoint line arrive, `afterGrant` once a later stdin write (the grant)
 * arrives. `kill` closes it, after `killDelayMs` when set (a slow exit, so the
 * transport's bounded cleanup is still running). The nonce is read from the
 * SHA-pinned source on its stdin, exactly where the real helper gets it.
 */
function borrowedHelper(plan: {
  afterFrame?: (emit: BorrowedEmit) => void;
  afterGrant?: (emit: BorrowedEmit) => void;
  killDelayMs?: number;
}): BorrowedSeen {
  let markClosed: () => void = () => undefined;
  const seen: BorrowedSeen = {
    spawns: 0,
    kills: 0,
    exited: false,
    writes: [],
    args: [],
    envs: [],
    closed: new Promise<void>((resolve) => { markClosed = resolve; }),
  };
  const spawn: WindowsClaudeInboxBorrowedTransportSpawn = (_file, args, options) => {
    seen.spawns += 1;
    seen.args.push([...args]);
    seen.envs.push(options.env);
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let closed = false;
    let nonce = "";
    const closeWith = (code: number | null, signal: string | null): void => {
      if (closed) return;
      closed = true;
      stdout.end();
      setImmediate(() => setImmediate(() => {
        seen.exited = true;
        child.emit("exit", code, signal);
        child.emit("close", code, signal);
        markClosed();
      }));
    };
    const emit: BorrowedEmit = {
      line: (body) => { if (!closed) stdout.write(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${nonce} ${body}\n`); },
      raw: (text) => { if (!closed) stdout.write(text); },
      close: (code) => closeWith(code, null),
    };
    const kill = (): boolean => {
      seen.kills += 1;
      if (plan.killDelayMs === undefined) closeWith(null, "SIGTERM");
      else setTimeout(() => closeWith(null, "SIGTERM"), plan.killDelayMs);
      return true;
    };
    Object.assign(child, { stdin, stdout, stderr, kill, unref: () => undefined });
    stdin.on("data", (chunk: Buffer) => {
      seen.writes.push(Buffer.from(chunk));
      if (seen.writes.length === 1) {
        nonce = /\$Nonce='([0-9a-f]{32})'/u.exec(chunk.toString("latin1"))?.[1] ?? "";
        plan.afterFrame?.(emit);
      } else {
        plan.afterGrant?.(emit);
      }
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  setClaudeInboxPlatformForTests("win32");
  borrowedSpawn = spawn;
  return seen;
}

/** No token, endpoint, message, pin value, or helper path anywhere in a value or its rendering. */
function assertNoBorrowedSecrets(value: unknown): void {
  const text = `${JSON.stringify(value)} ${inspect(value, { depth: 10, showHidden: true })}`;
  for (const secret of [BORROWED_TOKEN, "prg-synthetic-borrowed-911", "SECRET-MESSAGE-682", "4242", "134000000000000000", "slot-911", "Synthetic", "powershell"]) {
    assert.equal(text.includes(secret), false, `names ${secret}`);
  }
}

const sentBorrowed = (emit: BorrowedEmit): void => { emit.line(`SENT N=${BORROWED_FRAME_BYTES}`); emit.close(0); };

test("#911/#912 borrowed: one authorized grant and an exact local write is sent_unconfirmed, then the capability never sends again", async () => {
  const seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: sentBorrowed });
  let checks = 0;
  const pin = borrowedPin();
  const capability = mintBorrowed({ pin, isCurrent: () => { checks += 1; return true; } });
  assert.equal(checks, 1, "checked at minting");
  // Snapshot at minting: a later change to the host's pin record is never read.
  pin["Pid"] = "4243";
  pin["SessionId"] = "00000000-0000-0000-0000-000000000000";
  const result = await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS });
  assert.deepEqual(result, { disposition: "sent_unconfirmed", placement: "unconfirmed", launchId: "launch-911", bytesWritten: BORROWED_TEXT_BYTES });
  assert.equal(Object.isFrozen(result), true);
  assertNoBorrowedSecrets(result);
  assert.equal(checks, 3, "rechecked before the spawn and at the authorization edge");
  assert.equal(seen.spawns, 1);
  assert.equal(seen.writes.length, 2, "the startup frame, then exactly one grant");
  assert.equal(seen.kills, 0);
  // The endpoint, token, and message travel only on the helper's private stdin, never argv or env.
  const visible = `${JSON.stringify(seen.args)} ${JSON.stringify(seen.envs)}`;
  for (const secret of [BORROWED_TOKEN, BORROWED_ENDPOINT, "prg-synthetic-borrowed-911", "SECRET-MESSAGE-682"]) assert.equal(visible.includes(secret), false, secret);
  assert.equal(seen.writes[0]!.toString("latin1").includes(Buffer.from(BORROWED_TOKEN, "ascii").toString("base64")), false, "no credential before the grant");
  assert.match(seen.writes[1]!.toString("latin1"), new RegExp(`^G \\d+ ${SESSION_ID} ${Buffer.from(BORROWED_TOKEN, "ascii").toString("base64")} `, "u"));
  await seen.closed;

  // No replay: the same capability refuses every later attempt before anything is spawned.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
  }
  assert.equal(seen.spawns, 1);
  assert.equal(checks, 3);
});

test("#911/#912 borrowed: a stale or declining host at the authorization edge ends the helper with refused and no grant", async () => {
  const cases: Array<[string, (calls: number) => boolean, ClaudeInboxSendResult]> = [
    ["stale at edge", (calls) => calls < 3, { disposition: "refused", reason: "not_current" }],
    ["throws at edge", (calls) => { if (calls >= 3) throw new Error("revoked"); return true; }, { disposition: "refused", reason: "not_current" }],
    ["truthy, not true", (calls) => (calls >= 3 ? ("yes" as unknown as boolean) : true), { disposition: "refused", reason: "not_current" }],
  ];
  for (const [name, current, expected] of cases) {
    const seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: () => assert.fail(`${name}: no grant`) });
    let calls = 0;
    const capability = mintBorrowed({ isCurrent: () => current(++calls) });
    assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), expected, name);
    assert.equal(seen.writes.length, 1, `${name}: no grant was written`);
    assert.equal(seen.kills, 1, `${name}: the exact helper was ended`);
    await seen.closed;
  }
  // Stale before the spawn: nothing is spawned at all.
  const seen = borrowedHelper({});
  let calls = 0;
  const capability = mintBorrowed({ isCurrent: () => ++calls < 2 });
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 0);
});

test("#911/#912 borrowed: cancellation before authorization is refused and closes the edge; after it, unknown, and a late write is never credited", async () => {
  // Cancelled while the helper is still proving: refused at once, helper ended, no grant ever.
  let controller = new AbortController();
  let seen = borrowedHelper({ afterFrame: () => controller.abort(), afterGrant: () => assert.fail("no grant") });
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(), MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: controller.signal }),
    { disposition: "refused", reason: "cancelled" });
  await seen.closed;
  assert.equal(seen.kills, 1);
  assert.equal(seen.writes.length, 1);

  // Cancelled by the host predicate at the edge itself: refused, no grant.
  controller = new AbortController();
  seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: () => assert.fail("no grant") });
  let calls = 0;
  let edgeAuthorizations = 0;
  const atEdge = mintBorrowed({
    isCurrent: () => { if (++calls === 3) controller.abort(); return true; },
    authorize: () => { edgeAuthorizations += 1; return true; },
  });
  assert.deepEqual(await sendClaudeInboxMessage(atEdge, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: controller.signal }),
    { disposition: "refused", reason: "cancelled" });
  await seen.closed;
  assert.equal(seen.writes.length, 1);
  assert.equal(seen.kills, 1, "the exact helper was ended once");
  assert.equal(edgeAuthorizations, 0, "review: a cancellation inside the currency check never reaches the host's authorization");

  // Already cancelled: refused before anything is spawned, and the capability is not consumed.
  controller = new AbortController();
  controller.abort();
  seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: sentBorrowed });
  const unused = mintBorrowed();
  assert.deepEqual(await sendClaudeInboxMessage(unused, MESSAGE, { signal: controller.signal }), { disposition: "refused", reason: "cancelled" });
  assert.equal(seen.spawns, 0);

  // Cancelled after the edge authorized: the caller's wait ends as unknown; the helper's later
  // exact SENT is never credited, and nothing is retried.
  controller = new AbortController();
  let wroteLate = false;
  seen = borrowedHelper({
    afterFrame: (emit) => emit.line(BORROWED_READY),
    afterGrant: (emit) => {
      controller.abort();
      setTimeout(() => { wroteLate = true; sentBorrowed(emit); }, 50);
    },
  });
  const late = mintBorrowed();
  const result = await sendClaudeInboxMessage(late, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS, signal: controller.signal });
  assert.deepEqual(result, { disposition: "unknown", reason: "cancelled", launchId: "launch-911" });
  assert.equal(wroteLate, false, "settled before the helper's record");
  await seen.closed;
  assert.equal(wroteLate, true);
  assert.equal(seen.writes.length, 2, "exactly one grant");
  assert.deepEqual(await sendClaudeInboxMessage(late, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 1, "never replayed");
  assertNoBorrowedSecrets(result);
});

test("#911/#912 borrowed: the caller's absolute deadline bounds the helper; too short is refused, a stall after the grant is unknown", async () => {
  // Too little time for the transport's write window plus its settle margin: a definite not-sent.
  let seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: () => assert.fail("no grant") });
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(), MESSAGE, { deadlineMs: 1_000 }), { disposition: "refused", reason: "deadline_exceeded" });
  await seen.closed;
  assert.equal(seen.writes.length, 1, "no grant");

  // A helper that never reaches READY: the caller's deadline ends it as refused, never unknown.
  seen = borrowedHelper({});
  let started = performance.now();
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(), MESSAGE, { deadlineMs: 300 }), { disposition: "refused", reason: "deadline_exceeded" });
  assert.ok(performance.now() - started < 2_000);
  await seen.closed;
  assert.equal(seen.kills, 1);

  // Granted, then the helper stalls: unknown at the caller's deadline, not later. The
  // capability uses the DEFAULT 2000 ms transport cleanup, which is not deducted from the
  // write budget, so a 3500 ms deadline still leaves a grant window.
  seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: () => undefined });
  started = performance.now();
  const stalled = await sendClaudeInboxMessage(mintBorrowed(), MESSAGE, { deadlineMs: 3_500 });
  const elapsed = performance.now() - started;
  assert.deepEqual(stalled, { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-911" });
  assert.ok(elapsed >= 3_400 && elapsed < 5_000, `bounded by the caller's deadline (${elapsed} ms)`);
  // The grant's write expiry fits inside the caller's deadline with the transport's settle margin.
  const grantExpiry = Number(/^G (\d+) /u.exec(seen.writes[1]!.toString("latin1"))![1]);
  assert.ok(grantExpiry - 1234 <= 3_500 - 2_500, "the write window ends before the settle margin");
  await seen.closed;
  assert.equal(seen.kills, 1, "the transport's watchdog ended the exact helper");
});

test("#911/#912 borrowed: with the default cleanup the watchdog reports at the cutoff while the exact helper's cleanup continues; one grant, no late authority", async () => {
  // Before a grant: the helper never reaches READY and exits slowly after the kill. The
  // caller's result is the proven not-sent, reported before that helper has exited.
  // (The delivery module's own expiry would answer `unknown`: `refused` is the watchdog's.)
  let seen = borrowedHelper({ killDelayMs: 400 });
  let started = performance.now();
  assert.deepEqual(await sendClaudeInboxMessage(mintBorrowed(), MESSAGE, { deadlineMs: 300 }), { disposition: "refused", reason: "deadline_exceeded" });
  assert.ok(performance.now() - started < 2_000);
  assert.equal(seen.kills, 1);
  assert.equal(seen.exited, false, "the exact helper's cleanup is still running");
  await seen.closed;
  assert.equal(seen.writes.length, 1, "no grant");

  // After a grant: the helper stalls, ignores the kill for a while, and emits an exact SENT
  // meanwhile. The caller's result is unknown at the cutoff; the late record is never credited.
  let authorizations = 0;
  seen = borrowedHelper({
    afterFrame: (emit) => emit.line(BORROWED_READY),
    afterGrant: (emit) => { setTimeout(() => sentBorrowed(emit), 3_600); },
    killDelayMs: 400,
  });
  const granted = mintBorrowed({ authorize: () => { authorizations += 1; return true; } });
  started = performance.now();
  const stalled = await sendClaudeInboxMessage(granted, MESSAGE, { deadlineMs: 3_500 });
  const elapsed = performance.now() - started;
  assert.deepEqual(stalled, { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-911" });
  assert.ok(elapsed >= 3_400 && elapsed < 5_000, `bounded by the caller's deadline (${elapsed} ms)`);
  assert.equal(seen.kills, 1, "the transport's watchdog had already ended the exact helper");
  assert.equal(seen.exited, false, "the exact helper's cleanup is still running");
  await seen.closed;
  assert.equal(seen.kills, 1);
  assert.equal(seen.writes.length, 2, "exactly one grant");
  assert.equal(authorizations, 1, "the host authorized once, before the result");
  assert.deepEqual(await sendClaudeInboxMessage(granted, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 1, "never replayed");
  assert.equal(authorizations, 1, "no late authority");

  // READY delayed past the last moment a grant still fits (deadline 3000 ms): no grant is
  // dispatched, the refusal is a proven not-sent, and a second READY reaches no authority.
  authorizations = 0;
  seen = borrowedHelper({
    afterFrame: (emit) => {
      setTimeout(() => emit.line(BORROWED_READY), 600);
      setTimeout(() => emit.line(BORROWED_READY), 700);
    },
    afterGrant: () => assert.fail("no grant past the cutoff"),
    killDelayMs: 200,
  });
  const delayed = mintBorrowed({ authorize: () => { authorizations += 1; return true; } });
  assert.deepEqual(await sendClaudeInboxMessage(delayed, MESSAGE, { deadlineMs: 3_000 }), { disposition: "refused", reason: "deadline_exceeded" });
  await seen.closed;
  assert.equal(seen.writes.length, 1, "no grant was dispatched");
  assert.equal(seen.kills, 1);
  assert.equal(authorizations, 0, "too little time: the edge never consulted the host");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(authorizations, 0, "no late authority");
  assert.deepEqual(await sendClaudeInboxMessage(delayed, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 1);

  // Review: a slow currency check at the edge uses up the write window (deadline 3000 ms,
  // 600 ms inside `isCurrent`): the host's authorization is never consulted, the refusal
  // keeps its cause (deadline_exceeded, not not_current), and no grant is dispatched.
  authorizations = 0;
  let currencyCalls = 0;
  seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: () => assert.fail("no grant after the window") });
  const slowCheck = mintBorrowed({
    isCurrent: () => {
      currencyCalls += 1;
      if (currencyCalls === 3) {
        const until = performance.now() + 600;
        while (performance.now() < until) { /* a slow host check */ }
      }
      return true;
    },
    authorize: () => { authorizations += 1; return true; },
  });
  assert.deepEqual(await sendClaudeInboxMessage(slowCheck, MESSAGE, { deadlineMs: 3_000 }), { disposition: "refused", reason: "deadline_exceeded" });
  await seen.closed;
  assert.equal(currencyCalls, 3, "mint, delivery, and the edge each checked currency once");
  assert.equal(authorizations, 0, "the host's authorization was never consulted");
  assert.equal(seen.writes.length, 1, "no grant was dispatched");
  assert.equal(seen.kills, 1);
});

test("#911/#912 borrowed: definite not-sent records map to fixed refusals; uncertain and forged records are unknown or refused, never sent", async () => {
  const run = async (plan: Parameters<typeof borrowedHelper>[0]): Promise<{ result: ClaudeInboxSendResult; seen: BorrowedSeen }> => {
    const seen = borrowedHelper(plan);
    const result = await sendClaudeInboxMessage(mintBorrowed(), MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS });
    await seen.closed;
    assertNoBorrowedSecrets(result);
    return { result, seen };
  };
  const ready = (emit: BorrowedEmit): void => emit.line(BORROWED_READY);
  const refusedRecord = (stage: string) => (emit: BorrowedEmit): void => {
    emit.line(`REFUSED ${stage}`);
    emit.close(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT);
  };
  // Helper refusals before READY (no grant possible) and after the grant (exact post-grant stage).
  assert.deepEqual((await run({ afterFrame: refusedRecord("pipe-open") })).result, { disposition: "refused", reason: "connect_failed" });
  assert.deepEqual((await run({ afterFrame: refusedRecord("image-unbound") })).result, { disposition: "refused", reason: "endpoint_mismatch" });
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: refusedRecord("peer-mismatch") })).result, { disposition: "refused", reason: "endpoint_mismatch" });
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: refusedRecord("process-exited") })).result, { disposition: "refused", reason: "not_current" });
  // Review: the fixed public reasons stay distinct — the pinned process or row changed or
  // gone is not_current, a pipe or image that is not the pinned peer is endpoint_mismatch,
  // an unprotected pipe handle is endpoint_unprotected, and a refused grant line is invalid_message.
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: refusedRecord("changed") })).result, { disposition: "refused", reason: "not_current" });
  assert.deepEqual((await run({ afterFrame: refusedRecord("pipe-kind") })).result, { disposition: "refused", reason: "endpoint_mismatch" });
  assert.deepEqual((await run({ afterFrame: refusedRecord("pipe-inherit") })).result, { disposition: "refused", reason: "endpoint_unprotected" });
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: refusedRecord("grant") })).result, { disposition: "refused", reason: "invalid_message" });
  // Uncertain after the grant.
  const unknownDisconnected = { disposition: "unknown", reason: "disconnected", launchId: "launch-911" };
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: (emit) => { emit.line("UNKNOWN io"); emit.close(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT); } })).result, unknownDisconnected);
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: (emit) => { emit.line("UNKNOWN timeout"); emit.close(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT); } })).result,
    { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-911" });
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: (emit) => emit.close(0) })).result, unknownDisconnected);
  // Forged results: an inexact byte count, a SENT with the wrong exit, or a record with a foreign nonce.
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: (emit) => { emit.line(`SENT N=${BORROWED_FRAME_BYTES + 1}`); emit.close(0); } })).result, unknownDisconnected);
  assert.deepEqual((await run({ afterFrame: ready, afterGrant: (emit) => { emit.line(`SENT N=${BORROWED_FRAME_BYTES}`); emit.close(1); } })).result, unknownDisconnected);
  assert.deepEqual((await run({
    afterFrame: ready,
    afterGrant: (emit) => { emit.raw(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${"f".repeat(32)} SENT N=${BORROWED_FRAME_BYTES}\n`); emit.close(0); },
  })).result, unknownDisconnected);
  // Forged READY records, and an early SENT before any grant, never reach the edge: refused, no grant.
  for (const forged of [
    (emit: BorrowedEmit) => emit.line("READY P=4243 C=134000000000000000 T=1"),
    (emit: BorrowedEmit) => emit.line("READY P=4242 C=134000000000000001 T=1"),
    (emit: BorrowedEmit) => emit.raw(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${"f".repeat(32)} ${BORROWED_READY}\n`),
    (emit: BorrowedEmit) => { emit.line(`SENT N=${BORROWED_FRAME_BYTES}`); emit.close(0); },
  ]) {
    const { result, seen } = await run({ afterFrame: forged, afterGrant: () => assert.fail("no grant") });
    assert.equal(result.disposition, "refused");
    assert.equal(seen.writes.length, 1);
  }
});

test("#911/#912 borrowed: minting refuses forged, inexact, unsupported, or stale inputs; a look-alike capability never sends", async () => {
  const refusedWith = (extra: BorrowedInputFields, seams: Partial<WindowsClaudeInboxBorrowedSenderSeams> = {}): unknown => mintBorrowedResult(extra, seams);
  assert.equal(CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION, WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION);
  for (const claudeVersion of ["2.1.336", "2.1.400", "3.0.0"]) assert.equal(mintBorrowedResult({ claudeVersion }).ok, true, claudeVersion);
  for (const claudeVersion of ["2.1.335", "2.1.330", "2.1.336-beta", "v2.1.336", "", undefined]) {
    assert.deepEqual(refusedWith({ claudeVersion }), { ok: false, reason: "unsupported_cli_version" }, String(claudeVersion));
  }
  assert.deepEqual(refusedWith({ launchId: "" }), { ok: false, reason: "invalid_launch_id" });
  // Port: the adapter takes the session from the pin; the delivery mint it calls refuses a
  // non-canonical session itself.
  assert.deepEqual(createClaudeWindowsBorrowedInboxSendCapability({
    launchId: "launch-911",
    sessionId: SESSION_ID.toUpperCase(),
    claudeVersion: CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
    isCurrent: () => true,
    send: () => assert.fail("never invoked"),
  }), { ok: false, reason: "invalid_session_id" });
  assert.deepEqual(refusedWith({ isCurrent: undefined }), { ok: false, reason: "invalid_current_predicate" });
  assert.deepEqual(refusedWith({ isCurrent: () => false }), { ok: false, reason: "not_current" });
  assert.deepEqual(refusedWith({ isCurrent: () => { throw new Error("x"); } }), { ok: false, reason: "not_current" });
  // Port: `invalid_helper` is the adapter's `invalid_powershell` (path) and `invalid_environment`
  // (the frozen helper environment cannot be built from the host environment).
  assert.deepEqual(refusedWith({ powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }), { ok: false, reason: "invalid_powershell" });
  const { SystemRoot: _systemRoot, ...withoutSystemRoot } = borrowedHostEnvironment();
  assert.deepEqual(refusedWith({}, { environment: withoutSystemRoot }), { ok: false, reason: "invalid_environment" });
  // Forged announcement candidates (port: `invalid_announcement` is the adapter's
  // `invalid_candidate`): a look-alike, a POSIX candidate, and one for another session.
  const other = "1f6b3c9e-1d2a-4b5c-8d7e-9f0a1b2c3d4e";
  const posixCandidate = selectClaudeInboxAnnouncement("claude", rootStart(SESSION_ID),
    { [CLAUDE_INBOX_SOCKET_ENV]: "/synthetic/prg.sock", [CLAUDE_INBOX_TOKEN_ENV]: BORROWED_TOKEN }, "linux");
  assert.ok(posixCandidate);
  for (const candidate of [{}, Object.freeze(Object.create(null)), posixCandidate, borrowedAnnouncement(other), null]) {
    assert.deepEqual(refusedWith({ candidate }), { ok: false, reason: "invalid_candidate" });
  }
  // Inexact pins: a partial or extended record, an accessor, a binding-rule violation.
  const accessor = borrowedPin() as Record<string, string>;
  Object.defineProperty(accessor, "Pid", { get: () => "4242", enumerable: true });
  for (const pin of [
    { ...borrowedPin(), Extra: "1" },
    (() => { const p: Record<string, string> = borrowedPin(); delete p["Currency"]; return p; })(),
    accessor,
    { ...borrowedPin(), ImageFile: "C:\\fixture.exe" },
    { ...borrowedPin(), ImageMtimeNs: "1700000000123456701" },
    "4242",
  ]) {
    assert.deepEqual(refusedWith({ pin }), { ok: false, reason: "invalid_pin" }, JSON.stringify(pin));
  }
  // Port: the pin is the session authority in the callback design, so a pin for another
  // session than the selected announcement is refused as a mismatched candidate.
  assert.deepEqual(refusedWith({ pin: { ...borrowedPin(), SessionId: other } }), { ok: false, reason: "invalid_candidate" });
  // A hostile input object never throws through (port: the adapter's own first refusal is
  // `invalid_opt_in`; the delivery mint it calls refuses `invalid_launch_id`).
  const hostile = new Proxy({}, { get: () => { throw new Error("hostile"); } });
  assert.deepEqual(mintWindowsClaudeInboxBorrowedSendCapability(hostile as WindowsClaudeInboxBorrowedSenderInput), { ok: false, reason: "invalid_opt_in" });
  assert.deepEqual(createClaudeWindowsBorrowedInboxSendCapability(hostile as never), { ok: false, reason: "invalid_launch_id" });

  // A look-alike or a capability of another family is never dispatched to the borrowed route.
  const seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: sentBorrowed });
  const minted = mintBorrowed();
  const lookAlike = Object.freeze(Object.create(Object.getPrototypeOf(minted) as object)) as ClaudeInboxSendCapability;
  assert.deepEqual(await sendClaudeInboxMessage(lookAlike, MESSAGE), { disposition: "refused", reason: "invalid_capability" });
  assert.deepEqual(await sendClaudeInboxMessage({} as ClaudeInboxSendCapability, MESSAGE), { disposition: "refused", reason: "invalid_capability" });
  let commits = 0;
  const custody = createClaudeWindowsCustodyInboxSendCapability({
    launchId: "launch-custody",
    sessionId: SESSION_ID,
    claudeVersion: CLAUDE_INBOX_MIN_CLI_VERSION,
    isCurrent: () => true,
    commit: () => { commits += 1; return { status: "not-sent", code: "lane-unavailable" } as never; },
  });
  assert.ok(custody.ok);
  assert.deepEqual(await sendClaudeInboxMessage(custody.capability, MESSAGE), { disposition: "refused", reason: "endpoint_unavailable" });
  assert.equal(commits, 1, "direct custody keeps its own commit route");
  assert.equal(seen.spawns, 0, "neither reached the borrowed transport");
});

test("#911/#912 borrowed: opaque and private; refused off Windows; pre-spawn refusals do not consume; inert in production", async () => {
  const minted = mintBorrowed();
  assert.deepEqual(Reflect.ownKeys(minted), []);
  assert.equal(Object.isFrozen(minted), true);
  assert.equal(JSON.stringify(minted), "\"[ClaudeInboxSendCapability]\"");
  assert.equal(inspect(minted), "[ClaudeInboxSendCapability]");
  assertNoBorrowedSecrets(minted);
  assertNoBorrowedSecrets(mintBorrowedResult());

  // Off Windows: refused before anything is spawned.
  const seen = borrowedHelper({ afterFrame: (emit) => emit.line(BORROWED_READY), afterGrant: sentBorrowed });
  const capability = mintBorrowed();
  setClaudeInboxPlatformForTests("linux");
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }), { disposition: "refused", reason: "unsupported_platform" });
  setClaudeInboxPlatformForTests("win32");
  // Local message and option refusals never spawn and never consume the single attempt.
  for (const [text, options, reason] of [
    ["", {}, "invalid_message"],
    ["\ud800", {}, "invalid_message"],
    ["x".repeat(CLAUDE_INBOX_MAX_TEXT_BYTES + 1), {}, "message_too_large"],
    [MESSAGE, { deadlineMs: 10 }, "invalid_options"],
    [MESSAGE, { signal: {} as AbortSignal }, "invalid_options"],
  ] as const) {
    assert.deepEqual(await sendClaudeInboxMessage(capability, text, options), { disposition: "refused", reason });
  }
  assert.equal(seen.spawns, 0);
  assert.deepEqual(await sendClaudeInboxMessage(capability, MESSAGE, { deadlineMs: BORROWED_DEADLINE_MS }),
    { disposition: "sent_unconfirmed", placement: "unconfirmed", launchId: "launch-911", bytesWritten: BORROWED_TEXT_BYTES });
  await seen.closed;
  assert.equal(seen.spawns, 1);

  // Inert: no product source reaches the experimental helper adapter (and so its spawn seam).
  // The one product mint is the host's ordinary callback: the instance manager mints exactly
  // once, from the Node pipe-send callback of the exact authenticated Windows announcement, and
  // no other product source mints a borrowed capability at all.
  const root = join(__dirname, "..", "..", "src");
  const delivery = join(root, "session-host", "native-claude-inbox-delivery.ts");
  const adapter = join(root, "session-host", "native-windows-claude-inbox-borrowed-sender.ts");
  const ordinaryCaller = join(root, "session-host", "instances.ts");
  const pipeSend = join(root, "session-host", "native-windows-claude-daemon-inbox-pipe-send.ts");
  const listTs = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? listTs(full) : entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
  const pipeSendCallers: string[] = [];
  for (const file of listTs(root)) {
    if (file === delivery || file === adapter) continue;
    const text = readFileSync(file, "utf8");
    if (file === ordinaryCaller) {
      assert.equal(count(text, "createClaudeWindowsBorrowedInboxSendCapability"), 2, "the instance manager imports the mint and calls it once");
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
    assert.equal(text.includes("mintWindowsClaudeInboxBorrowedSendCapability"), false, `${file} must not mint through the adapter`);
    assert.equal(text.includes("native-windows-claude-inbox-borrowed-sender"), false, `${file} must not import the adapter`);
  }
  assert.deepEqual(pipeSendCallers, [], "only the instance manager reaches the ordinary pipe-send callback");
  // The ordinary callback is ordinary Node socket I/O: it imports only delivery types (never the
  // mint), and no helper process, borrowed transport, or custody script.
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
});
