/**
 * Focused suite for the native named-pipe Claude daemon-inbox send callback
 * (`native-windows-claude-daemon-inbox-pipe-send.ts`).
 *
 * The happy path and every refusal-before-the-write are exercised against a
 * real Node local named pipe the test owns and serves itself: the announced
 * `\\.\pipe\LOCAL\<segment>` address is a genuine listener, so "zero bytes" and
 * "exactly the fixed two frames, once" are observed on the wire, not modelled.
 * The only modelled piece is a pipe whose write stalls or faults after it was
 * entered, which no honest listener can offer deterministically: there the suite
 * drives one deterministic duplex stand-in through the module's own connector
 * seam, so the post-write `unknown` mappings are exact rather than raced.
 *
 * Nothing here signs into a provider, spawns a helper, or touches a real
 * Claude process: the callback is minted from a genuine owner-branded
 * announcement candidate the real selector produces for a root `SessionStart`,
 * and the whole suite is pure Node I/O. The I/O cases run wherever the transport
 * itself reports that it can serve an announced LOCAL pipe; that skip is the
 * module's own typed refusal rather than a platform literal, so this file stays
 * platform-neutral in text.
 */
import assert from "node:assert/strict";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { Duplex } from "node:stream";
import { inspect } from "node:util";
import test, { afterEach } from "node:test";

import {
  CLAUDE_INBOX_SOCKET_ENV,
  CLAUDE_INBOX_TOKEN_ENV,
} from "../src/session-host/native-claude-inbox-announcement";
import {
  CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
  createClaudeWindowsBorrowedInboxSendCapability,
  sendClaudeInboxMessage,
  type ClaudeWindowsBorrowedInboxBudget,
  type ClaudeWindowsBorrowedInboxOutcome,
} from "../src/session-host/native-claude-inbox-delivery";
import {
  WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM,
  selectWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import { encodeWindowsClaudeInboxBorrowedFrames } from "../src/session-host/native-windows-claude-inbox-frames";
import {
  createWindowsClaudeDaemonInboxPipeSend,
  type WindowsClaudeDaemonInboxPipeSendInput,
  type WindowsClaudeDaemonInboxPipeSendResult,
} from "../src/session-host/native-windows-claude-daemon-inbox-pipe-send";
import { sanitizeNativeHookProviderInput, type NativeHookEventMetadata } from "../src/session-host/native-hook-protocol";

const SESSION = "0f6b3c9e-1d2a-4b5c-8d7e-9f0a1b2c3d4e";
const OTHER_SESSION = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const TOKEN = "fixture+hk/token=with_allowed.chars~1";
const CONTENT = "pipe fixture \u00e9 \"quoted\" \\ backslash and\nnewline\ttab\u0001";
const FRAMES = encodeWindowsClaudeInboxBorrowedFrames(SESSION, TOKEN, CONTENT)!;
const TEXT_BYTES = Buffer.byteLength(CONTENT, "utf8");

function rootStart(sessionId: string): NativeHookEventMetadata {
  const result = sanitizeNativeHookProviderInput({ hook_event_name: "SessionStart", session_id: sessionId, source: "startup" });
  assert.equal(result.ok, true);
  return (result as { ok: true; metadata: NativeHookEventMetadata }).metadata;
}

/** A genuine owner-branded candidate for one endpoint, from the real selector. */
function candidateFor(endpoint: string, sessionId = SESSION): WindowsClaudeDaemonInboxAnnouncementCandidate {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement(
    "claude",
    rootStart(sessionId),
    { [CLAUDE_INBOX_SOCKET_ENV]: endpoint, [CLAUDE_INBOX_TOKEN_ENV]: TOKEN },
    WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM,
  );
  assert.ok(candidate, "the fixture announcement selects");
  return candidate;
}

function mint(input: {
  readonly candidate: unknown;
  readonly sessionId?: string;
  readonly isCurrent?: unknown;
}): WindowsClaudeDaemonInboxPipeSendResult {
  return createWindowsClaudeDaemonInboxPipeSend({
    candidate: input.candidate,
    sessionId: input.sessionId ?? SESSION,
    isCurrent: input.isCurrent ?? (() => true),
  } as unknown as WindowsClaudeDaemonInboxPipeSendInput);
}

function budget(ms = 5_000, signal: AbortSignal = new AbortController().signal): ClaudeWindowsBorrowedInboxBudget {
  return Object.freeze({ expiresAt: performance.now() + ms, signal });
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(predicate: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (predicate()) return true;
    if (performance.now() >= deadline) return false;
    await delay(10);
  }
}

/* -------------------------------------------------- the owned pipe fixture */

interface PipeServer {
  readonly endpoint: string;
  accepts(): number;
  received(): Buffer;
  close(): Promise<void>;
}

const servers: PipeServer[] = [];
let pipeCounter = 0;

/** Serve one unique announced LOCAL pipe for the duration of one case. */
async function serve(): Promise<PipeServer> {
  pipeCounter += 1;
  const endpoint = `\\\\.\\pipe\\LOCAL\\prg-dip-${process.pid}-${pipeCounter}`;
  const sockets: net.Socket[] = [];
  const chunks: Buffer[] = [];
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted += 1;
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => resolve());
  });
  const fixture: PipeServer = {
    endpoint,
    accepts: () => accepted,
    received: () => Buffer.concat(chunks),
    close: async (): Promise<void> => {
      for (const socket of sockets.splice(0)) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of servers.splice(0)) await fixture.close();
});

/* ------------------------------------------- the deterministic write model */

/**
 * A duplex whose write never settles once entered, so the post-write mappings
 * are decided by the attempt's own deadline, cancellation, and error handling
 * rather than by a race against a real reader. It retains the caller's OWN
 * chunk (as a real stalled write does), so a settlement that mutated the
 * buffer the pending write still owns is visible here.
 */
class StallSocket extends Duplex {
  readonly entered: Buffer[] = [];

  override _read(): void { /* the inbox answers no inbound bytes */ }

  override _write(chunk: Buffer, _encoding: unknown, _callback: (error?: Error | null) => void): void {
    this.entered.push(chunk);
    // Deliberately never settles: the payload is entered and stays unflushed.
  }

  override _final(callback: (error?: Error | null) => void): void { callback(); }

  /** Report the entered write as fully flushed, so a real `finish` can follow. */
  flush(): void { this.emit("finish"); }

  /** The bytes the entered write still points at, exactly as the writer sees them. */
  pending(): Buffer { return Buffer.concat(this.entered); }
}

/** One connector seam that records every pipe the attempt tried to open. */
function modelled(): { stubs: StallSocket[]; connect: (endpoint: string) => Duplex } {
  const stubs: StallSocket[] = [];
  return {
    stubs,
    connect: (_endpoint: string): Duplex => {
      const stub = new StallSocket();
      stubs.push(stub);
      // A real connector reports the connection asynchronously.
      setTimeout(() => {
        if (!stub.destroyed) stub.emit("connect");
      }, 0);
      return stub;
    },
  };
}

/* ------------------------------------------------------------- capability */

const capability = mint({ candidate: candidateFor("\\\\.\\pipe\\LOCAL\\prg-dip-capability-probe") });
// The transport's own platform rule, read through its exported constant: on the
// platform it serves, every case runs and a mint regression fails outright.
const WINDOWS_HOST = process.platform === WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM;
const SKIP = WINDOWS_HOST ? false : "the native named-pipe transport serves only the platform whose provider announces a LOCAL pipe";

/* ------------------------------------------------------------------ cases */

test("a valid announced candidate mints on the platform the transport serves", { skip: SKIP }, () => {
  assert.ok(capability.ok, capability.ok ? "" : `the probe refused with ${capability.reason}`);
});

test("one call writes the fixed two frames, once, to the announced pipe", { skip: SKIP, timeout: 60_000 }, async () => {
  const server = await serve();
  let predicateCalls = 0;
  const created = mint({
    candidate: candidateFor(server.endpoint),
    isCurrent: () => {
      predicateCalls += 1;
      return true;
    },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  assert.deepEqual(await created.send(CONTENT, budget()), { disposition: "sent_unconfirmed", bytesWritten: TEXT_BYTES });
  assert.ok(await until(() => server.received().length >= FRAMES.length), "the announced pipe received the payload");
  assert.ok(server.received().equals(FRAMES), "exactly the fixed two frames, once");
  assert.equal(server.accepts(), 1, "one connection per call");
  assert.equal(predicateCalls, 2, "the host predicate runs at entry and again at the write fence");

  // A later call is a fresh single attempt, never a retry of the settled one.
  assert.equal((await created.send("second message", budget())).disposition, "sent_unconfirmed");
  assert.equal(server.accepts(), 2);
});

test("a row retired between the connect and the write fence writes zero bytes", { skip: SKIP, timeout: 60_000 }, async () => {
  const server = await serve();
  let calls = 0;
  const created = mint({
    candidate: candidateFor(server.endpoint),
    // Current at entry, revoked by the time the single write fence is reached.
    isCurrent: () => {
      calls += 1;
      return calls < 2;
    },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.deepEqual(await created.send(CONTENT, budget()), { disposition: "refused", reason: "not_current" });
  assert.equal(calls, 2, "the predicate ran at entry and again at the write fence, which only the established connection reaches");
  assert.ok(await until(() => server.accepts() >= 1, 2_000), "the announced pipe saw the connection");
  await delay(200);
  assert.equal(server.accepts(), 1, "one connection only");
  assert.equal(server.received().length, 0, "zero bytes after the revoked write fence");
});

test("a borrowed send whose guard flips while the pipe is still connecting writes zero bytes", { skip: SKIP, timeout: 60_000 }, async () => {
  // The #1020 peer guard rides the budget to the transport's own write fence:
  // the borrowed capability wraps this modelled transport, and the guard
  // refusal happens where the transport still knows no byte was written.
  const model = modelled();
  const transport = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor("\\\\.\\pipe\\LOCAL\\prg-dip-guard-fence"), sessionId: SESSION, isCurrent: () => true },
    { connect: model.connect },
  );
  assert.equal(transport.ok, true);
  if (!transport.ok) return;
  let open = true;
  const minted = createClaudeWindowsBorrowedInboxSendCapability({
    launchId: "ab".repeat(16),
    sessionId: SESSION,
    claudeVersion: CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
    isCurrent: () => true,
    send: (text, borrowedBudget) => transport.send(text, borrowedBudget),
  });
  assert.equal(minted.ok, true);
  if (!minted.ok) return;
  const attempt = sendClaudeInboxMessage(minted.capability, CONTENT, {
    deadlineMs: 5_000,
    preWriteGuard: () => open,
  });
  // A human wait is observed while the pipe is still connecting.
  open = false;
  assert.deepEqual(await attempt, { disposition: "refused", reason: "not_current" });
  assert.equal(model.stubs.length, 1, "one attempt, never a retry");
  assert.equal(model.stubs[0]!.entered.length, 0, "the guard was re-read at the write fence: zero entered writes");
});

test("a stale row, a cancelled signal, and a spent budget refuse before any connection", { skip: SKIP, timeout: 60_000 }, async () => {
  const server = await serve();
  const outcomes: ClaudeWindowsBorrowedInboxOutcome[] = [];
  const stale = mint({ candidate: candidateFor(server.endpoint), isCurrent: () => false });
  assert.equal(stale.ok, true);
  if (stale.ok) outcomes.push(await stale.send(CONTENT, budget()));

  const cancelled = new AbortController();
  cancelled.abort();
  const minted = mint({ candidate: candidateFor(server.endpoint) });
  assert.equal(minted.ok, true);
  if (minted.ok) {
    outcomes.push(await minted.send(CONTENT, budget(5_000, cancelled.signal)));
    outcomes.push(await minted.send(CONTENT, { expiresAt: performance.now() - 1, signal: new AbortController().signal }));
  }
  assert.deepEqual(outcomes, [
    { disposition: "refused", reason: "not_current" },
    { disposition: "refused", reason: "cancelled" },
    { disposition: "refused", reason: "deadline_exceeded" },
  ]);
  assert.equal(server.accepts(), 0, "nothing connected");
  assert.equal(server.received().length, 0, "nothing was written");
});

test("an endpoint with no server is refused once, with no retry and no fallback", { skip: SKIP, timeout: 60_000 }, async () => {
  pipeCounter += 1;
  const endpoint = `\\\\.\\pipe\\LOCAL\\prg-dip-absent-${process.pid}-${pipeCounter}`;
  const created = mint({ candidate: candidateFor(endpoint) });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const started = performance.now();
  assert.deepEqual(await created.send(CONTENT, budget(10_000)), { disposition: "refused", reason: "connect_failed" });
  assert.ok(performance.now() - started < 10_000, "the attempt settled on its own failure");
});

test("an unusable message or budget is refused before the pipe is opened", { skip: SKIP, timeout: 60_000 }, async () => {
  const server = await serve();
  const created = mint({ candidate: candidateFor(server.endpoint) });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.deepEqual(await created.send("", budget()), { disposition: "refused", reason: "invalid_message" });
  assert.deepEqual(await created.send("x".repeat(65_537), budget()), { disposition: "refused", reason: "message_too_large" });
  assert.deepEqual(await created.send(CONTENT, { expiresAt: Number.NaN, signal: new AbortController().signal }), { disposition: "refused", reason: "invalid_options" });
  assert.deepEqual(await created.send(CONTENT, { expiresAt: performance.now() + 5_000, signal: { aborted: false } as unknown as AbortSignal }), { disposition: "refused", reason: "invalid_options" });
  const hostileBudget = {};
  Object.defineProperty(hostileBudget, "expiresAt", { enumerable: true, get: (): number => { throw new Error("fixture"); } });
  assert.deepEqual(await created.send(CONTENT, hostileBudget as ClaudeWindowsBorrowedInboxBudget), { disposition: "refused", reason: "invalid_options" });
  assert.equal(server.accepts(), 0, "no attempt was made");
});

test("an announcement, session, predicate, or seam that is not the host's own is refused at mint", { skip: SKIP, timeout: 60_000 }, () => {
  const endpoint = "\\\\.\\pipe\\LOCAL\\prg-dip-mint-only";
  // A well-shaped record with the same values is not the branded announcement.
  const lookAlike = { sessionId: SESSION, endpoint, hookToken: TOKEN } as unknown as WindowsClaudeDaemonInboxAnnouncementCandidate;
  assert.deepEqual(mint({ candidate: lookAlike }), { ok: false, reason: "invalid_candidate" });
  assert.deepEqual(mint({ candidate: null }), { ok: false, reason: "invalid_candidate" });
  assert.deepEqual(createWindowsClaudeDaemonInboxPipeSend(null as unknown as WindowsClaudeDaemonInboxPipeSendInput), { ok: false, reason: "invalid_candidate" });
  // The announced session must be the exact session the callback is bound to.
  assert.deepEqual(mint({ candidate: candidateFor(endpoint, OTHER_SESSION) }), { ok: false, reason: "invalid_session_id" });
  assert.deepEqual(mint({ candidate: candidateFor(endpoint), sessionId: OTHER_SESSION }), { ok: false, reason: "invalid_session_id" });
  assert.deepEqual(mint({ candidate: candidateFor(endpoint), sessionId: 7 as unknown as string }), { ok: false, reason: "invalid_session_id" });
  // A predicate that cannot answer literally is not the host's in-memory check.
  assert.deepEqual(mint({ candidate: candidateFor(endpoint), isCurrent: "yes" }), { ok: false, reason: "invalid_current_predicate" });
  assert.deepEqual(mint({ candidate: candidateFor(endpoint), isCurrent: () => undefined }).ok, true);
  // Only a connector seam of the right shape is admitted.
  assert.deepEqual(createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    { connect: "no" as unknown as (pipe: string) => Duplex },
  ), { ok: false, reason: "invalid_seams" });
});

test("uncertainty after the write was entered is unknown, and never retried", { skip: SKIP, timeout: 60_000 }, async () => {
  const endpoint = "\\\\.\\pipe\\LOCAL\\prg-dip-modelled";

  // The deadline arrives with the payload entered but not flushed.
  const stalled = modelled();
  const withDeadline = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    { connect: stalled.connect },
  );
  assert.equal(withDeadline.ok, true);
  if (!withDeadline.ok) return;
  assert.deepEqual(await withDeadline.send(CONTENT, budget(150)), { disposition: "unknown", reason: "deadline_exceeded" });
  assert.equal(stalled.stubs.length, 1, "exactly one attempt, never a retry");
  assert.ok(stalled.stubs[0]!.pending().equals(FRAMES), "the whole payload was entered once, and settling unknown never rewrote it");

  // Cancellation arrives at the same point.
  const cancelledModel = modelled();
  const byCancel = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    { connect: cancelledModel.connect },
  );
  assert.equal(byCancel.ok, true);
  if (!byCancel.ok) return;
  const controller = new AbortController();
  const cancelling = byCancel.send(CONTENT, budget(5_000, controller.signal));
  await delay(30);
  controller.abort();
  assert.deepEqual(await cancelling, { disposition: "unknown", reason: "cancelled" });
  assert.equal(cancelledModel.stubs.length, 1);
  // The write was entered and the socket may still own it: settlement must not
  // mutate the buffer, or the peer would read zeros instead of the frames.
  assert.ok(cancelledModel.stubs[0]!.pending().equals(FRAMES), "cancellation left the entered payload intact");

  // The pipe faults after the write was entered.
  const broken = modelled();
  const byError = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    { connect: broken.connect },
  );
  assert.equal(byError.ok, true);
  if (!byError.ok) return;
  const failed = byError.send(CONTENT, budget());
  await delay(30);
  broken.stubs[0]!.emit("error", new Error("fixture"));
  assert.deepEqual(await failed, { disposition: "unknown", reason: "disconnected" });
  assert.equal(broken.stubs.length, 1);
  assert.ok(broken.stubs[0]!.pending().equals(FRAMES), "a post-write fault left the entered payload intact");

  // A write that only settles after the deadline is never credited.
  const late = modelled();
  const byLateSuccess = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    { connect: late.connect },
  );
  assert.equal(byLateSuccess.ok, true);
  if (!byLateSuccess.ok) return;
  const lateOutcome = byLateSuccess.send(CONTENT, budget(120));
  await delay(220);
  late.stubs[0]!.flush();
  assert.deepEqual(await lateOutcome, { disposition: "unknown", reason: "deadline_exceeded" });
  assert.ok(late.stubs[0]!.pending().equals(FRAMES), "a late settlement left the entered payload intact");

  // A write that settles in time is credited with the message's own byte count.
  const clean = modelled();
  const bySuccess = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    { connect: clean.connect },
  );
  assert.equal(bySuccess.ok, true);
  if (!bySuccess.ok) return;
  const succeeded = bySuccess.send(CONTENT, budget());
  await delay(30);
  clean.stubs[0]!.flush();
  assert.deepEqual(await succeeded, { disposition: "sent_unconfirmed", bytesWritten: TEXT_BYTES });
  assert.equal(clean.stubs.length, 1);
  // Once the whole write completed, no native write can own the buffer: the
  // token-bearing frames are wiped rather than left for the caller's heap.
  assert.ok(clean.stubs[0]!.pending().equals(Buffer.alloc(FRAMES.length)), "a completed write wiped the frames");
});

test("a connector that cannot produce a pipe is a proven no-write", { skip: SKIP, timeout: 60_000 }, async () => {
  const endpoint = "\\\\.\\pipe\\LOCAL\\prg-dip-throwing";
  let calls = 0;
  const throwing = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    {
      connect: () => {
        calls += 1;
        throw new Error("fixture");
      },
    },
  );
  assert.equal(throwing.ok, true);
  if (!throwing.ok) return;
  assert.deepEqual(await throwing.send(CONTENT, budget()), { disposition: "refused", reason: "connect_failed" });
  assert.equal(calls, 1, "one connection attempt only");

  // A pipe that dies before the connection is established is also a proven no-write.
  const dying = new StallSocket();
  const beforeConnect = createWindowsClaudeDaemonInboxPipeSend(
    { candidate: candidateFor(endpoint), sessionId: SESSION, isCurrent: () => true },
    {
      connect: () => {
        setTimeout(() => dying.emit("error", new Error("fixture")), 0);
        return dying;
      },
    },
  );
  assert.equal(beforeConnect.ok, true);
  if (!beforeConnect.ok) return;
  assert.deepEqual(await beforeConnect.send(CONTENT, budget()), { disposition: "refused", reason: "connect_failed" });
  assert.deepEqual(dying.entered, [], "nothing was entered");
});

test("a result never carries the token, the endpoint, or the message", { skip: SKIP, timeout: 60_000 }, async () => {
  const server = await serve();
  const created = mint({ candidate: candidateFor(server.endpoint), isCurrent: () => false });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const outcome = await created.send(CONTENT, budget());
  assert.deepEqual(outcome, { disposition: "refused", reason: "not_current" });
  for (const rendered of [JSON.stringify(outcome), inspect(outcome, { showHidden: true, depth: 5 }), String(outcome)]) {
    assert.ok(!rendered.includes(TOKEN), rendered);
    assert.ok(!rendered.includes(server.endpoint), rendered);
    assert.ok(!rendered.includes(CONTENT), rendered);
  }
  assert.equal(server.accepts(), 0, "no connection was made");
});
