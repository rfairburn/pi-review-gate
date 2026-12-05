/**
 * #911/#912: the INERT opaque callback adapter from the borrowed Claude inbox
 * transport onto the existing branded send capability and
 * `sendClaudeInboxMessage`.
 *
 * Portable: every case drives the real adapter, the real delivery dispatch,
 * and the real transport through a scripted spawn seam with an injected host
 * platform; no PowerShell, process, pipe, provider, account, credential, or
 * real inbox is involved. All values are synthetic.
 */

import assert from "node:assert/strict";
import { type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach, beforeEach } from "node:test";

import {
  createClaudeWindowsBorrowedInboxSendCapability,
  sendClaudeInboxMessage,
  setClaudeInboxPlatformForTests,
  type ClaudeInboxSendCapability,
  type ClaudeWindowsBorrowedInboxBudget,
  type ClaudeWindowsBorrowedInboxOutcome,
} from "../src/session-host/native-claude-inbox-delivery";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS,
  WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN,
  mintWindowsClaudeInboxBorrowedSendCapability,
  type WindowsClaudeInboxBorrowedSenderInput,
  type WindowsClaudeInboxBorrowedSenderSeams,
} from "../src/session-host/native-windows-claude-inbox-borrowed-sender";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT,
  encodeWindowsClaudeInboxBorrowedFrames,
  type WindowsClaudeInboxBorrowedTransportSpawn,
} from "../src/session-host/native-windows-claude-inbox-borrowed-transport";
import type { WindowsClaudeInboxBorrowedPin } from "../src/session-host/native-windows-claude-inbox-borrowed";
import { CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV } from "../src/session-host/native-claude-inbox-announcement";
import {
  selectWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";

/** An authentic owner-branded root-session announcement, as the hook relay selects it. */
function borrowedAnnouncement(sessionId = SESSION, endpoint = ENDPOINT, token = TOKEN): WindowsClaudeDaemonInboxAnnouncementCandidate {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement(
    "claude",
    { hook_event_name: "SessionStart", session_id: sessionId },
    { [CLAUDE_INBOX_SOCKET_ENV]: endpoint, [CLAUDE_INBOX_TOKEN_ENV]: token },
    "win32",
  );
  assert.ok(candidate !== undefined, "the synthetic announcement is selected");
  return candidate;
}

const PROJECT_ROOT = path.join(__dirname, "..", "..");
const SESSION_HOST = path.join(PROJECT_ROOT, "src", "session-host");
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";
const SESSION = "01234567-89ab-cdef-0123-456789abcdef";
const TOKEN = "synthetic-token_123";
const ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-inbox";
const CONTENT = "synthetic \"quoted\" \\ text\nline\t\u0001 \u00e9 \ud83d\ude00";
const VERSION = "2.1.336";
const TEXT_BYTES = Buffer.byteLength(CONTENT, "utf8");
const READY_BODY = "READY P=4242 C=134000000000000000 T=1234";
const EXPECTED_BYTES = encodeWindowsClaudeInboxBorrowedFrames(SESSION, TOKEN, CONTENT)!.length;
const SEND = { deadlineMs: 10_000 } as const;

function basePin(): Record<string, string> {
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
    SessionId: SESSION,
    Workspace: "C:\\Synthetic\\workspace",
    Slot: "slot-1",
    Currency: "7",
  };
}

/** A synthetic host environment: allowlisted values, a profile, and an unrelated secret that must never be read. */
function hostEnvironment(reads: string[] = []): Record<string, string> {
  const env: Record<string, string> = {
    SystemRoot: "C:\\Windows",
    SystemDrive: "C:",
    windir: "C:\\Windows",
    TEMP: "C:\\Users\\synthetic\\AppData\\Local\\Temp",
    TMP: "C:\\Users\\synthetic\\AppData\\Local\\Temp",
    USERPROFILE: "C:\\Users\\synthetic",
    PATH: "C:\\Windows\\System32",
  };
  for (const name of ["ANTHROPIC_API_KEY", "SYNTHETIC_PROVIDER_TOKEN"]) {
    Object.defineProperty(env, name, { enumerable: true, configurable: true, get: () => { reads.push(name); return "synthetic-secret"; } });
  }
  return env;
}

const FROZEN_ENV = Object.freeze({
  SystemRoot: "C:\\Windows",
  SystemDrive: "C:",
  windir: "C:\\Windows",
  TEMP: "C:\\Users\\synthetic\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\synthetic\\AppData\\Local\\Temp",
  HOMEDRIVE: "",
  HOMEPATH: "",
  LOGONSERVER: "",
  PATH: "",
  USERDOMAIN: "",
  USERNAME: "",
  USERPROFILE: "C:\\Users\\synthetic",
});

interface Emit {
  line(body: string): void;
  close(code: number | null): void;
}

interface Seen {
  spawns: number;
  kills: number;
  writes: Buffer[];
  options: SpawnOptions[];
  closes: number;
}

function scriptedSpawn(plan: { afterFrame?: (emit: Emit) => void; afterGrant?: (emit: Emit) => void } = {}): { spawn: WindowsClaudeInboxBorrowedTransportSpawn; seen: Seen } {
  const seen: Seen = { spawns: 0, kills: 0, writes: [], options: [], closes: 0 };
  const spawn: WindowsClaudeInboxBorrowedTransportSpawn = (_file, _args, options) => {
    seen.spawns += 1;
    seen.options.push(options);
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let closed = false;
    const closeWith = (code: number | null, signal: string | null): void => {
      if (closed) return;
      closed = true;
      stdout.end();
      setImmediate(() => setImmediate(() => {
        child.emit("exit", code, signal);
        child.emit("close", code, signal);
        seen.closes += 1;
      }));
    };
    const emit: Emit = {
      line: (body) => { if (!closed) stdout.write(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${NONCE} ${body}\n`); },
      close: (code) => closeWith(code, null),
    };
    Object.assign(child, { stdin, stdout, stderr, kill: () => { seen.kills += 1; closeWith(null, "SIGTERM"); return true; } });
    stdin.on("data", (chunk: Buffer) => {
      seen.writes.push(Buffer.from(chunk));
      if (seen.writes.length === 1) plan.afterFrame?.(emit);
      else plan.afterGrant?.(emit);
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, seen };
}

const sentPlan = {
  afterFrame: (emit: Emit) => emit.line(READY_BODY),
  afterGrant: (emit: Emit) => { emit.line(`SENT N=${EXPECTED_BYTES}`); emit.close(0); },
};

function input(extra: Partial<Record<keyof WindowsClaudeInboxBorrowedSenderInput, unknown>> = {}): WindowsClaudeInboxBorrowedSenderInput {
  return {
    optIn: WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN,
    launchId: "launch-1",
    claudeVersion: VERSION,
    pin: basePin(),
    candidate: borrowedAnnouncement(),
    isCurrent: () => true,
    authorize: () => true,
    powershellPath: PS,
    ...extra,
  } as WindowsClaudeInboxBorrowedSenderInput;
}

function mint(
  spawn: WindowsClaudeInboxBorrowedTransportSpawn,
  extra: Partial<Record<keyof WindowsClaudeInboxBorrowedSenderInput, unknown>> = {},
  seams: Partial<WindowsClaudeInboxBorrowedSenderSeams> = {},
): ClaudeInboxSendCapability {
  const minted = mintWindowsClaudeInboxBorrowedSendCapability(input(extra), {
    environment: hostEnvironment(),
    spawn,
    nonce: () => NONCE,
    cleanupMs: 200,
    ...seams,
  });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  return (minted as { capability: ClaudeInboxSendCapability }).capability;
}

beforeEach(() => setClaudeInboxPlatformForTests("win32"));
afterEach(() => setClaudeInboxPlatformForTests(undefined));

test("mint: only the fixed opt-in, a valid pin and candidate, a trusted PowerShell path, and a buildable environment mint; nothing spawns", () => {
  const { spawn, seen } = scriptedSpawn();
  const refused = (extra: Partial<Record<keyof WindowsClaudeInboxBorrowedSenderInput, unknown>>, seams: Partial<WindowsClaudeInboxBorrowedSenderSeams> = {}) =>
    mintWindowsClaudeInboxBorrowedSendCapability(input(extra), { environment: hostEnvironment(), spawn, ...seams });
  const cases: Array<[Partial<Record<keyof WindowsClaudeInboxBorrowedSenderInput, unknown>>, string, Partial<WindowsClaudeInboxBorrowedSenderSeams>?]> = [
    [{ optIn: undefined }, "invalid_opt_in"],
    [{ optIn: true }, "invalid_opt_in"],
    [{ optIn: `${WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_OPT_IN} ` }, "invalid_opt_in"],
    [{ pin: { ...basePin(), Pid: "0" } }, "invalid_pin"],
    [{ pin: { ...basePin(), Extra: "1" } }, "invalid_pin"],
    [{ candidate: { SessionId: "ffffffff-89ab-cdef-0123-456789abcdef", Endpoint: ENDPOINT, Token: TOKEN } }, "invalid_candidate"],
    [{ candidate: { SessionId: SESSION, Endpoint: "\\\\.\\pipe\\Global\\x", Token: TOKEN } }, "invalid_candidate"],
    [{ candidate: { SessionId: SESSION, Endpoint: ENDPOINT, Token: "bad token" } }, "invalid_candidate"],
    [{ candidate: { SessionId: SESSION, Endpoint: ENDPOINT, Token: TOKEN, Extra: "1" } }, "invalid_candidate"],
    [{ authorize: true }, "invalid_authorize"],
    [{ powershellPath: "pwsh.exe" }, "invalid_powershell"],
    [{ launchId: "bad id" }, "invalid_launch_id"],
    [{ claudeVersion: "2.1.329" }, "unsupported_cli_version"],
    // The borrowed Windows daemon floor is 2.1.336, above the shared inbox floor.
    [{ claudeVersion: "2.1.330" }, "unsupported_cli_version"],
    [{ claudeVersion: "2.1.335" }, "unsupported_cli_version"],
    // A pristine raw record with the right values is not the branded announcement.
    [{ candidate: { SessionId: SESSION, Endpoint: ENDPOINT, Token: TOKEN } }, "invalid_candidate"],
    // An authentic announcement for a different session is refused.
    [{ candidate: borrowedAnnouncement("ffffffff-89ab-cdef-0123-456789abcdef") }, "invalid_candidate"],
    [{ isCurrent: true }, "invalid_current_predicate"],
    // Review: the host predicate must return literal `true` at mint.
    [{ isCurrent: () => false }, "not_current"],
    [{ isCurrent: () => "yes" }, "not_current"],
    [{ isCurrent: () => 1 }, "not_current"],
    [{ isCurrent: () => { throw new Error("revoked"); } }, "not_current"],
    // Review: the transport's own exact renderer (the stricter shared image-binding
    // grammar) admits the pin before any capability exists: an image time off the
    // 100 ns FILETIME grid, or an image directly under a drive root, is refused at mint.
    [{ pin: { ...basePin(), ImageMtimeNs: "1700000000123456701" } }, "invalid_pin"],
    [{ pin: { ...basePin(), ImageCtimeNs: "1700000000123456801" } }, "invalid_pin"],
    [{ pin: { ...basePin(), ImageFile: "C:\\fixture.exe" } }, "invalid_pin"],
    [{}, "invalid_environment", { environment: { ...hostEnvironment(), SystemRoot: undefined } as unknown as Record<string, string> }],
    [{}, "invalid_environment", { environment: (() => { const env = hostEnvironment(); delete env.USERPROFILE; return env; })() }],
    [{}, "invalid_environment", { environment: { ...hostEnvironment(), PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP: "x" } }],
    [{}, "invalid_seams", { cleanupMs: 0 }],
    [{}, "invalid_seams", { spawn: "spawn" as unknown as WindowsClaudeInboxBorrowedTransportSpawn }],
  ];
  for (const [extra, reason, seams] of cases) {
    assert.deepEqual(refused(extra, seams), { ok: false, reason }, JSON.stringify(extra));
  }
  // A throwing accessor anywhere in the input or seams refuses instead of escaping.
  const accessor = input();
  Object.defineProperty(accessor, "pin", { enumerable: true, get: () => { throw new Error("boom"); } });
  assert.deepEqual(mintWindowsClaudeInboxBorrowedSendCapability(accessor, { environment: hostEnvironment(), spawn }), { ok: false, reason: "invalid_opt_in" });
  const seams = { environment: hostEnvironment(), spawn };
  Object.defineProperty(seams, "now", { enumerable: true, get: () => { throw new Error("boom"); } });
  assert.deepEqual(mintWindowsClaudeInboxBorrowedSendCapability(input(), seams), { ok: false, reason: "invalid_seams" });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.deepEqual(mintWindowsClaudeInboxBorrowedSendCapability(revoked.proxy as WindowsClaudeInboxBorrowedSenderInput), { ok: false, reason: "invalid_opt_in" });
  assert.equal(seen.spawns, 0, "minting never spawns");
});

test("mint: the canonical allowlisted helper environment is frozen once; no unrelated credential is ever read", async () => {
  const reads: string[] = [];
  const env = hostEnvironment(reads);
  const { spawn, seen } = scriptedSpawn(sentPlan);
  const capability = mint(spawn, {}, { environment: env });
  assert.deepEqual(reads, [], "minting read no unrelated value");
  // Later host changes cannot reach the frozen record.
  env.SystemRoot = "D:\\Elsewhere";
  env.USERPROFILE = "D:\\Elsewhere";
  const result = await sendClaudeInboxMessage(capability, CONTENT, SEND);
  assert.equal(result.disposition, "sent_unconfirmed");
  assert.deepEqual(reads, [], "sending read no unrelated value");
  assert.equal(seen.spawns, 1);
  assert.deepEqual(seen.options[0]!.env, FROZEN_ENV);
  assert.ok(!JSON.stringify(seen.options[0]).includes(TOKEN));
  assert.ok(!JSON.stringify(seen.options[0]).includes("synthetic-secret"));
});

test("end to end: one send through the existing capability API makes one attempt and reports sent_unconfirmed; no replay", async () => {
  const pins: WindowsClaudeInboxBorrowedPin[] = [];
  let currentChecks = 0;
  const { spawn, seen } = scriptedSpawn(sentPlan);
  const capability = mint(spawn, {
    isCurrent: () => { currentChecks += 1; return true; },
    authorize: (pin: WindowsClaudeInboxBorrowedPin) => { pins.push(pin); return true; },
  });
  assert.equal(JSON.stringify(capability), "\"[ClaudeInboxSendCapability]\"");
  assert.deepEqual(Object.keys(capability), []);
  const result = await sendClaudeInboxMessage(capability, CONTENT, SEND);
  assert.deepEqual(result, { disposition: "sent_unconfirmed", placement: "unconfirmed", launchId: "launch-1", bytesWritten: TEXT_BYTES });
  assert.notEqual(TEXT_BYTES, EXPECTED_BYTES, "the public count is the text, the helper receipt the frames");
  assert.equal(seen.spawns, 1);
  assert.equal(pins.length, 1, "the write-authorization edge ran once");
  assert.deepEqual({ ...pins[0] }, basePin());
  assert.ok(currentChecks >= 3, "delivery, the adapter, and the authorization edge each checked currency");
  assert.equal(seen.writes.length, 2, "the startup frame, then exactly one grant");
  // The single attempt is spent: a second send spawns nothing.
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 1, "no replay");
});

test("uncertainty: after a grant, a missing record or the helper's timeout is unknown and the capability is spent", async () => {
  const cases: Array<[(emit: Emit) => void, string]> = [
    [(emit) => emit.close(0), "disconnected"],
    [(emit) => { emit.line("UNKNOWN io"); emit.close(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT); }, "disconnected"],
    [(emit) => { emit.line("UNKNOWN timeout"); emit.close(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT); }, "deadline_exceeded"],
    [(emit) => { emit.line(`SENT N=${EXPECTED_BYTES + 1}`); emit.close(0); }, "disconnected"],
  ];
  for (const [afterGrant, reason] of cases) {
    const { spawn, seen } = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant });
    const capability = mint(spawn);
    assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "unknown", reason, launchId: "launch-1" });
    assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
    assert.equal(seen.spawns, 1, "an unknown outcome is never retried");
  }
  // Only an exact post-grant refusal is a proven no-write; the capability is still spent.
  const { spawn, seen } = scriptedSpawn({
    afterFrame: (emit) => emit.line(READY_BODY),
    afterGrant: (emit) => { emit.line("REFUSED peer-mismatch"); emit.close(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT); },
  });
  const capability = mint(spawn);
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "endpoint_mismatch" });
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 1);
});

test("options: throwing reads, proxies, and spoofed or non-native signals refuse before arming, spawn nothing, and leave the capability usable", async () => {
  const { spawn, seen } = scriptedSpawn(sentPlan);
  const capability = mint(spawn);
  const throwingDeadline = {};
  Object.defineProperty(throwingDeadline, "deadlineMs", { enumerable: true, get: () => { throw new Error("boom"); } });
  const throwingSignal = {};
  Object.defineProperty(throwingSignal, "signal", { enumerable: true, get: () => { throw new Error("boom"); } });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const real = new AbortController().signal;
  const shadowed = new AbortController();
  shadowed.abort();
  Object.defineProperty(shadowed.signal, "aborted", { value: false });
  const malformed: unknown[] = [
    null,
    7,
    throwingDeadline,
    throwingSignal,
    new Proxy({}, { get: () => { throw new Error("boom"); } }),
    revoked.proxy,
    { deadlineMs: 0 },
    { deadlineMs: 30_001 },
    { deadlineMs: 1.5 },
    { signal: { aborted: false } },
    { signal: Object.create(AbortSignal.prototype) },
    { signal: new Proxy(real, {}) },
    { signal: new Proxy(real, { get: () => false }) },
  ];
  for (const options of malformed) {
    const result = await sendClaudeInboxMessage(capability, CONTENT, options as never);
    assert.deepEqual(result, { disposition: "refused", reason: "invalid_options" });
  }
  // A genuine signal whose `aborted` is shadowed is read natively: still cancelled.
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, { ...SEND, signal: shadowed.signal }), { disposition: "refused", reason: "cancelled" });
  assert.equal(seen.spawns, 0, "nothing was armed or spawned");
  assert.equal((await sendClaudeInboxMessage(capability, CONTENT, { ...SEND, signal: real })).disposition, "sent_unconfirmed");
  assert.equal(seen.spawns, 1);
});

test("signal: the callback receives only a native dependent signal; caller cancellation before the grant is a proven not-sent", async () => {
  const budgets: ClaudeWindowsBorrowedInboxBudget[] = [];
  const created = createClaudeWindowsBorrowedInboxSendCapability({
    launchId: "launch-1",
    sessionId: SESSION,
    claudeVersion: VERSION,
    isCurrent: () => true,
    send: (_text, budget) => {
      budgets.push(budget);
      return Promise.resolve({ disposition: "refused", reason: "endpoint_unavailable" });
    },
  });
  assert.equal(created.ok, true);
  const caller = new AbortController();
  await sendClaudeInboxMessage((created as { capability: ClaudeInboxSendCapability }).capability, CONTENT, { ...SEND, signal: caller.signal });
  assert.equal(budgets.length, 1);
  const dependent = budgets[0]!.signal;
  assert.notEqual(dependent, caller.signal);
  assert.equal(Object.getPrototypeOf(dependent), AbortSignal.prototype);
  assert.ok(Object.isFrozen(budgets[0]));
  assert.equal(dependent.aborted, false);
  caller.abort();
  assert.equal(dependent.aborted, true, "the dependent signal follows the caller's");

  // Through the real transport: cancellation while the helper proves ends it before any grant.
  const cancel = new AbortController();
  const { spawn, seen } = scriptedSpawn({ afterFrame: () => cancel.abort(), afterGrant: () => assert.fail("no grant after cancellation") });
  const capability = mint(spawn);
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, { ...SEND, signal: cancel.signal }), { disposition: "refused", reason: "cancelled" });
  assert.equal(seen.spawns, 1);
  assert.equal(seen.writes.length, 1, "only the startup frame");
  assert.equal(seen.kills, 1, "only the owned helper was ended");
});

test("message: valid text whose fixed encoding exceeds a frame is message_too_large before any spawn; invalid text is refused", async () => {
  const { spawn, seen } = scriptedSpawn(sentPlan);
  const capability = mint(spawn);
  // 64 KiB of text is admitted by the shared checks, but each control escapes to six bytes.
  const escaped = "\u0001".repeat(65_536);
  assert.equal(encodeWindowsClaudeInboxBorrowedFrames(SESSION, TOKEN, escaped), null);
  assert.deepEqual(await sendClaudeInboxMessage(capability, escaped, SEND), { disposition: "refused", reason: "message_too_large" });
  assert.deepEqual(await sendClaudeInboxMessage(capability, "\\".repeat(65_536), SEND), { disposition: "refused", reason: "message_too_large" });
  assert.deepEqual(await sendClaudeInboxMessage(capability, "x".repeat(65_537), SEND), { disposition: "refused", reason: "message_too_large" });
  assert.deepEqual(await sendClaudeInboxMessage(capability, "", SEND), { disposition: "refused", reason: "invalid_message" });
  assert.deepEqual(await sendClaudeInboxMessage(capability, "lone \ud800", SEND), { disposition: "refused", reason: "invalid_message" });
  assert.deepEqual(await sendClaudeInboxMessage(capability, 7 as unknown as string, SEND), { disposition: "refused", reason: "invalid_message" });
  assert.equal(seen.spawns, 0);
  assert.equal((await sendClaudeInboxMessage(capability, CONTENT, SEND)).disposition, "sent_unconfirmed", "the capability was not spent");
});

test("expiry and currency: an expired or non-current capability spawns nothing; expiry at the authorization edge withholds the grant", async () => {
  let clock = 1_000;
  const now = () => clock;
  const expired = scriptedSpawn(sentPlan);
  const old = mint(expired.spawn, {}, { now });
  clock += WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS;
  assert.deepEqual(await sendClaudeInboxMessage(old, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(expired.seen.spawns, 0);

  let live = true;
  const stale = scriptedSpawn(sentPlan);
  const staleCapability = mint(stale.spawn, { isCurrent: () => live });
  live = false;
  assert.deepEqual(await sendClaudeInboxMessage(staleCapability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(stale.seen.spawns, 0);

  // The capability expires while the helper proves: the edge refuses and the helper is ended.
  clock = 1_000;
  let authorizations = 0;
  const edge = scriptedSpawn({
    afterFrame: (emit) => { clock += WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS; emit.line(READY_BODY); },
    afterGrant: () => assert.fail("no grant after expiry"),
  });
  const expiring = mint(edge.spawn, { authorize: () => { authorizations += 1; return true; } }, { now });
  assert.deepEqual(await sendClaudeInboxMessage(expiring, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(authorizations, 0, "the host was not asked to authorize an expired capability");
  assert.equal(edge.seen.writes.length, 1);
  assert.equal(edge.seen.kills, 1);
  assert.deepEqual(await sendClaudeInboxMessage(expiring, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(edge.seen.spawns, 1);

  // A withheld host authorization is the same proven not-sent.
  const withheld = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant") });
  const denied = mint(withheld.spawn, { authorize: () => "yes" });
  assert.deepEqual(await sendClaudeInboxMessage(denied, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
});

test("callback adapter: a throwing, rejecting, malformed, or hostile callback result is unknown; a late success is never credited", async () => {
  const send = async (result: () => Promise<ClaudeWindowsBorrowedInboxOutcome>, options: { deadlineMs: number; signal?: AbortSignal } = SEND) => {
    const created = createClaudeWindowsBorrowedInboxSendCapability({ launchId: "launch-1", sessionId: SESSION, claudeVersion: VERSION, isCurrent: () => true, send: result });
    assert.equal(created.ok, true);
    return sendClaudeInboxMessage((created as { capability: ClaudeInboxSendCapability }).capability, CONTENT, options);
  };
  const unknown = { disposition: "unknown", reason: "disconnected", launchId: "launch-1" };
  assert.deepEqual(await send(() => { throw new Error("boom"); }), unknown);
  assert.deepEqual(await send(() => Promise.reject(new Error("boom"))), unknown);
  assert.deepEqual(await send(() => Promise.resolve(null as never)), unknown);
  assert.deepEqual(await send(() => Promise.resolve({ disposition: "refused", reason: "made_up" } as never)), unknown);
  assert.deepEqual(await send(() => Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: 0 })), unknown);
  assert.deepEqual(await send(() => Promise.resolve({ disposition: "delivered" } as never)), unknown);
  const hostile = {};
  Object.defineProperty(hostile, "then", { get: () => { throw new Error("boom"); } });
  assert.deepEqual(await send(() => hostile as never), unknown);
  const hostilePromise = Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: 9 });
  Object.defineProperty(hostilePromise, "constructor", { get: () => { throw new Error("boom"); } });
  // A promise whose `constructor` read throws can only reject the adoption: never thrown, never credited.
  assert.deepEqual(await send(() => hostilePromise as never), unknown);
  const accessorOutcome = {};
  Object.defineProperty(accessorOutcome, "disposition", { get: () => { throw new Error("boom"); } });
  assert.deepEqual(await send(() => Promise.resolve(accessorOutcome as never)), unknown);
  assert.deepEqual(await send(() => Promise.resolve({ disposition: "unknown", reason: "deadline_exceeded" })), { ...unknown, reason: "deadline_exceeded" });
  // A success observed after the caller cancelled is never credited.
  const caller = new AbortController();
  assert.deepEqual(await send(() => { caller.abort(); return Promise.resolve({ disposition: "sent_unconfirmed", bytesWritten: 9 }); }, { ...SEND, signal: caller.signal }),
    { ...unknown, reason: "cancelled" });
});

test("scope: the borrowed capability is Windows-only and the adapter is inert, cycle-free, and leaves the direct and POSIX paths alone", async () => {
  const { spawn, seen } = scriptedSpawn(sentPlan);
  const capability = mint(spawn);
  for (const platform of ["linux", "darwin"] as const) {
    setClaudeInboxPlatformForTests(platform);
    assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "unsupported_platform" });
  }
  assert.equal(seen.spawns, 0);
  setClaudeInboxPlatformForTests("win32");
  // A look-alike is still refused by the existing brand check.
  assert.deepEqual(await sendClaudeInboxMessage(Object.freeze({}) as ClaudeInboxSendCapability, CONTENT, SEND), { disposition: "refused", reason: "invalid_capability" });

  const imports = (file: string): string[] =>
    [...readFileSync(path.join(SESSION_HOST, file), "utf8").matchAll(/^import [\s\S]*? from "([^"]+)";\r?$/gmu)].map((m) => m[1]!).sort();
  assert.deepEqual(imports("native-windows-claude-inbox-borrowed-sender.ts"), [
    "./native-claude-inbox-delivery",
    "./native-windows-claude-custody-scripts",
    "./native-windows-claude-daemon-inbox-announcement",
    "./native-windows-claude-inbox-borrowed",
    "./native-windows-claude-inbox-borrowed-transport",
    "./native-windows-claude-version-probe",
    "./native-windows-claude-version-runner",
    "node:perf_hooks",
  ]);
  // No module cycle: the delivery module imports none of the adapter's Windows dependencies.
  for (const dependency of imports("native-claude-inbox-delivery.ts")) {
    assert.ok(!/borrowed|version-probe|version-runner|custody-scripts|host-composition/u.test(dependency), dependency);
  }
  const sender = readFileSync(path.join(SESSION_HOST, "native-windows-claude-inbox-borrowed-sender.ts"), "utf8")
    .split("\n").filter((line) => !/^\s*(\/\*|\*|\/\/)/u.test(line)).join("\n");
  for (const absent of ["process.kill", "node:net", "node:child_process", "console.", "writeFile", "{ ...process.env", "process.env."]) {
    assert.ok(!sender.includes(absent), `the adapter must not name ${absent}`);
  }
});

test("review: a send re-entered from the host's currency check cannot start a second transport", async () => {
  const { spawn, seen } = scriptedSpawn(sentPlan);
  let calls = 0;
  let nested: Promise<unknown> | undefined;
  let capability!: ClaudeInboxSendCapability;
  capability = mint(spawn, {
    isCurrent: () => {
      calls += 1;
      // Call 1 is the mint's check; call 2 is the delivery module's check of the
      // outer send, immediately before it invokes the adapter's callback.
      if (calls === 2) nested = sendClaudeInboxMessage(capability, CONTENT, SEND);
      return true;
    },
  });
  const outer = await sendClaudeInboxMessage(capability, CONTENT, SEND);
  const inner = await nested;
  const results = [outer, inner] as Array<{ disposition: string; reason?: string }>;
  assert.equal(results.filter((result) => result.disposition === "sent_unconfirmed").length, 1);
  assert.deepEqual(outer, { disposition: "refused", reason: "not_current" }, "the outer send saw the nested consumption");
  assert.equal(seen.spawns, 1, "exactly one helper started");
  assert.equal(seen.writes.length, 2, "the startup frame and exactly one grant");
});

test("review: a capability that expires inside a host check is refused with no spawn or no grant", async () => {
  let clock = 1_000;
  const now = () => clock;
  // Expiry inside the delivery module's currency check (call 2; call 1 is the mint's):
  // the adapter's age check refuses, nothing spawned.
  let calls = 0;
  const handoff = scriptedSpawn(sentPlan);
  const early = mint(handoff.spawn, {
    isCurrent: () => {
      calls += 1;
      if (calls === 2) clock += WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS;
      return true;
    },
  }, { now });
  assert.deepEqual(await sendClaudeInboxMessage(early, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(handoff.seen.spawns, 0);

  // Expiry inside the host's authorization: the edge withholds the grant.
  clock = 1_000;
  const edge = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant after expiry") });
  const late = mint(edge.spawn, { authorize: () => { clock += WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS; return true; } }, { now });
  assert.deepEqual(await sendClaudeInboxMessage(late, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(edge.seen.spawns, 1);
  assert.equal(edge.seen.writes.length, 1, "only the startup frame was written");
  assert.equal(edge.seen.kills, 1);
});

test("review: inherited or copied signal state and a null deadline refuse before arming", async () => {
  const { spawn, seen } = scriptedSpawn(sentPlan);
  const capability = mint(spawn);
  const source = new AbortController().signal;
  const copied = Object.create(AbortSignal.prototype) as AbortSignal;
  for (const key of Reflect.ownKeys(source)) Object.defineProperty(copied, key, Object.getOwnPropertyDescriptor(source, key)!);
  for (const options of [
    { signal: Object.create(new AbortController().signal) },
    { signal: Object.create(source) },
    { signal: copied },
    { deadlineMs: null },
    { ...SEND, deadlineMs: null },
  ]) {
    assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, options as never), { disposition: "refused", reason: "invalid_options" });
  }
  assert.equal(seen.spawns, 0, "nothing was armed");
  assert.equal((await sendClaudeInboxMessage(capability, CONTENT, { signal: source, deadlineMs: 10_000 })).disposition, "sent_unconfirmed");
});

test("review: the caller's wait ends at the deadline even if the callback never settles; a late outcome is never credited", async () => {
  let settle: ((outcome: ClaudeWindowsBorrowedInboxOutcome) => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  const make = (send: () => Promise<ClaudeWindowsBorrowedInboxOutcome>) => {
    const created = createClaudeWindowsBorrowedInboxSendCapability({ launchId: "launch-1", sessionId: SESSION, claudeVersion: VERSION, isCurrent: () => true, send });
    assert.equal(created.ok, true);
    return (created as { capability: ClaudeInboxSendCapability }).capability;
  };
  const expired = { disposition: "unknown", reason: "deadline_exceeded", launchId: "launch-1" };
  const started = performance.now();
  assert.deepEqual(await sendClaudeInboxMessage(make(() => new Promise(() => {})), CONTENT, { deadlineMs: 100 }), expired);
  assert.ok(performance.now() - started < 5_000, "bounded by the deadline");
  // A late success is ignored; a late rejection is still observed (no unhandled rejection).
  assert.deepEqual(await sendClaudeInboxMessage(make(() => new Promise((resolve) => { settle = resolve; })), CONTENT, { deadlineMs: 100 }), expired);
  settle!({ disposition: "sent_unconfirmed", bytesWritten: 9 });
  assert.deepEqual(await sendClaudeInboxMessage(make(() => new Promise((_resolve, reject) => { fail = reject; })), CONTENT, { deadlineMs: 100 }), expired);
  fail!(new Error("late"));
  await new Promise((resolve) => setImmediate(resolve));
});

/** Synchronously occupy the monotonic clock for `ms` (simulated slow preparation). */
function stall(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* busy */ }
}

test("review: preparation cannot outlast the capability or the caller's absolute cutoff", async () => {
  // The capability reaches its age limit during preparation (the nonce seam): the
  // pre-spawn environment hook refuses and nothing spawns.
  let clock = 1_000;
  const aged = scriptedSpawn(sentPlan);
  const capability = mint(aged.spawn, {}, {
    now: () => clock,
    nonce: () => { clock += WINDOWS_CLAUDE_INBOX_BORROWED_SENDER_MAX_AGE_MS; return NONCE; },
  });
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(aged.seen.spawns, 0);
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "not_current" }, "still one attempt");

  // Preparation passes the caller's cutoff (deadline 200 ms less only the settle
  // headroom; the helper's cleanup is not deducted) while the nonce stalls to 250 ms:
  // nothing spawns, a proven not-sent, and the attempt is spent with no replay.
  const slow = scriptedSpawn(sentPlan);
  const slowCapability = mint(slow.spawn, {}, { nonce: () => { stall(250); return NONCE; } });
  assert.deepEqual(await sendClaudeInboxMessage(slowCapability, CONTENT, { deadlineMs: 200 }), { disposition: "refused", reason: "deadline_exceeded" });
  assert.equal(slow.seen.spawns, 0);
  assert.deepEqual(await sendClaudeInboxMessage(slowCapability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(slow.seen.spawns, 0);

  // READY arrives with too little time under the ORIGINAL cutoff (deadline 3000 ms,
  // 400 ms of preparation): a deadline recomputed after preparation would still leave
  // a grant window; the absolute cutoff does not, so no grant is written.
  const late = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant past the original cutoff") });
  const lateCapability = mint(late.spawn, {}, { nonce: () => { stall(400); return NONCE; } });
  assert.deepEqual(await sendClaudeInboxMessage(lateCapability, CONTENT, { deadlineMs: 3_000 }), { disposition: "refused", reason: "deadline_exceeded" });
  assert.equal(late.seen.spawns, 1);
  assert.equal(late.seen.writes.length, 1, "only the startup frame was written");
  assert.equal(late.seen.kills, 1);
});

test("review: the borrowed floor admits 2.1.336 and later", () => {
  const { spawn } = scriptedSpawn();
  for (const claudeVersion of ["2.1.336", "2.1.400"]) {
    const minted = mintWindowsClaudeInboxBorrowedSendCapability(input({ claudeVersion }), { environment: hostEnvironment(), spawn });
    assert.equal(minted.ok, true, claudeVersion);
  }
});

test("review: cancellation after the grant ends the caller's wait as unknown/cancelled; the helper still settles once with no replay", async () => {
  const caller = new AbortController();
  let held: Emit | undefined;
  const { spawn, seen } = scriptedSpawn({
    afterFrame: (emit) => emit.line(READY_BODY),
    afterGrant: (emit) => { held = emit; caller.abort(); },
  });
  const capability = mint(spawn);
  const result = await sendClaudeInboxMessage(capability, CONTENT, { ...SEND, signal: caller.signal });
  assert.deepEqual(result, { disposition: "unknown", reason: "cancelled", launchId: "launch-1" });
  assert.ok(held !== undefined, "the helper's record is still held when the caller's wait ends");
  assert.equal(seen.closes, 0, "the helper was not ended by the post-grant cancellation");
  assert.equal(seen.kills, 0);
  // Release the late record: the exact helper settles normally and nothing is credited or replayed.
  held!.line(`SENT N=${EXPECTED_BYTES}`);
  held!.close(0);
  for (let i = 0; i < 10 && seen.closes === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.closes, 1, "the helper closed");
  assert.equal(seen.writes.length, 2, "exactly one grant");
  assert.deepEqual(await sendClaudeInboxMessage(capability, CONTENT, SEND), { disposition: "refused", reason: "not_current" });
  assert.equal(seen.spawns, 1, "no replay");
});
