/**
 * #911/#912 focused synthetic tests: the marked Claude relay entrypoints and
 * their Windows argv route-read deadlines.
 *
 * Portable: no provider, broker, filesystem route, or credential is involved.
 * The three relays are driven through their exported runners with injected
 * route readers and fake dials. (Each relay's production entrypoint reads a
 * Windows argv seed through the direct local Node reader,
 * ./native-claude-attach-route-windows-local-read; its exact and wrong-route
 * cases live in the Windows-native companion suite.) They pin:
 *
 *   - only the closed Windows argv locator on a Windows launch selects the
 *     `windows-argv` channel and its bounded budget; the environment marker and
 *     the unmarked lane keep exactly what they had;
 *   - a refused, missing, stale, or late route sends nothing and never falls
 *     back to the inline credential;
 *   - the observer hook's one absolute Windows deadline bounds route read,
 *     stdin, connect, and acknowledgement together, inside the unchanged
 *     provider ceiling, with a stalled reader;
 *   - the review hook keeps its own ceilings and bounds a Windows argv read even
 *     when its route budget option is non-positive;
 *   - the MCP lane never starts a second Windows argv read while one is in flight.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as net from "node:net";
import { PassThrough, Readable, Writable } from "node:stream";
import test, { afterEach } from "node:test";

import type { NativeClaudeAttachRoute as StoreRoute } from "../src/session-host/native-claude-attach-routing-store";
import { NATIVE_HOOK_TIMEOUT_SECONDS } from "../src/session-host/native-hook-launch-prep";
import { NATIVE_HOOK_BOOTSTRAP_ENV, type NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import {
  CLAUDE_ATTACH_ROUTE_ARG,
  CLAUDE_ATTACH_ROUTE_ENV,
  CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS,
  CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS,
  CLAUDE_HOOK_MARKED_ACK_BUDGET_MS,
  CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS,
  CLAUDE_HOOK_PROVIDER_TIMEOUT_MS,
  CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS,
  runNativeHookRelay,
  type ClaudeAttachRouteReadContext,
  type NativeClaudeAttachRoute as HookRoute,
} from "../src/session-host/native-hook-relay";
import {
  NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS,
  runNativeMcpRelay,
  type NativeMcpClaudeAttachRouteReadContext,
} from "../src/session-host/native-mcp-relay";
import { NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV, type NativeReviewBootstrap } from "../src/session-host/native-review-hook-protocol";
import {
  CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS as REVIEW_ROUTE_READ_TIMEOUT_MS,
  CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS as REVIEW_WINDOWS_ARGV_READ_TIMEOUT_MS,
  runNativeReviewHookRelay,
  type ClaudeAttachRouteReadContext as ReviewReadContext,
} from "../src/session-host/native-review-hook-relay";

/* ------------------------------------------------------------------ fixtures */

const OBSOLETE_GENERATION = "11111111-1111-4111-8111-111111111111";
const FRESH_GENERATION = "22222222-2222-4222-8222-222222222222";

/** A seed spelled exactly as the Windows store derives it. */
const SEED = `C:\\state\\native-claude-attach-route\\${"a".repeat(32)}.seed.json`;
const POSIX_ROUTE = "/prg-state/attach-route.json";

const OBSOLETE: NativeHookBootstrap = {
  version: 1, socketPath: "/prg-obsolete-host/broker.sock", generation: OBSOLETE_GENERATION,
  instanceId: "33333333-3333-4333-8333-333333333333", backend: "claude", token: "a".repeat(64),
};
const FRESH: NativeHookBootstrap = {
  version: 1, socketPath: "/prg-current-host/broker.sock", generation: FRESH_GENERATION,
  instanceId: "44444444-4444-4444-8444-444444444444", backend: "claude", token: "b".repeat(64),
};
const FRESH_ROUTE: HookRoute = { generation: FRESH_GENERATION, hook: FRESH };

const REVIEW_OBSOLETE: NativeReviewBootstrap = {
  version: 1, socketPath: "/prg-obsolete-host/broker.sock", generation: OBSOLETE_GENERATION,
  instanceId: "33333333-3333-4333-8333-333333333333", backend: "claude", token: "c".repeat(64),
};
const REVIEW_FRESH: NativeReviewBootstrap = {
  version: 1, socketPath: "/prg-current-host/broker.sock", generation: FRESH_GENERATION,
  instanceId: "44444444-4444-4444-8444-444444444444", backend: "claude", token: "d".repeat(64),
};

const SESSION_START = { hook_event_name: "SessionStart", session_id: "55555555-5555-4555-8555-555555555555", source: "startup" };
const STOP_INPUT = { hook_event_name: "Stop", session_id: "session-root", turn_id: "turn-7", stop_hook_active: false, last_assistant_message: "done" };
const ACK = Buffer.from('{"version":1,"type":"native_hook_ack","accepted":true}\n', "utf8");
const ALLOW = Buffer.from('{"version":1,"type":"native_review_response","action":"allow"}\n', "utf8");

const sockets = new Set<net.Socket>();
const dialed: string[] = [];

afterEach(() => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  dialed.length = 0;
});

function input(value: unknown): Readable {
  return Readable.from([Buffer.from(JSON.stringify(value), "utf8")]);
}

/** A dial that records the endpoint and answers `answer`, or nothing at all when `answer` is undefined. */
function fakeConnect(answer: Buffer | undefined, connects = true): (socketPath: string) => net.Socket {
  return (socketPath: string) => {
    dialed.push(socketPath);
    const socket = new net.Socket();
    sockets.add(socket);
    socket.write = ((): boolean => {
      if (answer !== undefined) setImmediate(() => socket.emit("data", answer));
      return true;
    }) as typeof socket.write;
    if (connects) setImmediate(() => socket.emit("connect"));
    return socket;
  };
}

class CapturingStdout extends Writable {
  text = "";
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.text += chunk.toString("utf8");
    done();
  }
}

/** Synchronously occupy the event loop for `ms`, so a timer due inside it cannot run first. */
function blockEventLoop(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* deliberately busy */ }
}

test("the Windows argv route read budget is one value in all three relays", () => {
  assert.equal(REVIEW_WINDOWS_ARGV_READ_TIMEOUT_MS, CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS);
  assert.equal(NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS, CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS);
  assert.equal(CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS, 2_200);
  // The POSIX / environment-marker budgets are unchanged.
  assert.equal(CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS, 250);
  assert.equal(REVIEW_ROUTE_READ_TIMEOUT_MS, 1_000);
});

test("loading a hook relay loads neither the route carrier, the route store, nor the local reader", () => {
  const lazy = [
    require.resolve("../src/session-host/native-claude-attach-route-carrier"),
    require.resolve("../src/session-host/native-claude-attach-routing-store"),
    require.resolve("../src/session-host/native-claude-attach-route-windows-local-read"),
  ];
  for (const relay of [
    require.resolve("../src/session-host/native-hook-relay"),
    require.resolve("../src/session-host/native-review-hook-relay"),
  ]) {
    execFileSync(process.execPath, ["-e", `
      const [relay, ...lazy] = process.argv.slice(1);
      require(relay);
      require("node:assert/strict").deepEqual(lazy.filter((path) => require.cache[path] !== undefined), []);
    `, relay, ...lazy], { timeout: 15_000, windowsHide: true });
  }
});

test("the observer hook's one Windows argv deadline sits inside the unchanged provider ceiling", () => {
  assert.equal(CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, NATIVE_HOOK_TIMEOUT_SECONDS * 1000, "the provider ceiling is the generated hook value");
  assert.equal(CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, 5_000, "the provider ceiling did not grow");
  assert.ok(CLAUDE_HOOK_PROVIDER_TIMEOUT_MS - CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS >= 1_000,
    "at least one second stays for Node startup, module load, and exit");
  const afterRead = CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS - CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS;
  assert.ok(afterRead >= CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS + 500,
    `a full read still leaves stdin its own stage and room to connect and acknowledge (${afterRead} ms)`);
  assert.ok(afterRead < CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS + CLAUDE_HOOK_MARKED_ACK_BUDGET_MS * 2,
    "the per-stage caps, not the stage sum, are what keep the attempt inside its deadline");
});

/* ------------------------------------------------------- observer hook relay */

function hookReader(route: HookRoute | undefined, contexts: ClaudeAttachRouteReadContext[], delayMs = 0) {
  return (path: string, context?: ClaudeAttachRouteReadContext): Promise<HookRoute | undefined> => {
    void path;
    contexts.push(context!);
    return new Promise((resolve) => setTimeout(() => resolve(route), delayMs));
  };
}

test("hook: only the Windows argv locator selects the bounded Windows channel; POSIX and environment markers are unchanged", async () => {
  const contexts: ClaudeAttachRouteReadContext[] = [];
  const windows = await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32",
    stdin: input(SESSION_START), connect: fakeConnect(ACK), readClaudeAttachRoute: hookReader(FRESH_ROUTE, contexts),
  });
  assert.deepEqual(windows, { status: "accepted", delivered: "event" });
  assert.equal(contexts[0]!.channel, "windows-argv");
  assert.ok(contexts[0]!.deadlineMs <= CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS
    && contexts[0]!.deadlineMs > CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS - 250, JSON.stringify(contexts[0]));

  for (const platform of ["linux", "darwin", "win32"] as const) {
    const before = contexts.length;
    const outcome = await runNativeHookRelay({
      env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE), [CLAUDE_ATTACH_ROUTE_ENV]: POSIX_ROUTE },
      argv: [], platform, stdin: input(SESSION_START), connect: fakeConnect(ACK),
      readClaudeAttachRoute: hookReader(FRESH_ROUTE, contexts),
    });
    assert.deepEqual(outcome, { status: "accepted", delivered: "event" }, platform);
    assert.deepEqual(contexts.slice(before), [{ channel: "environment", deadlineMs: CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS }],
      `${platform}: the environment marker keeps its reader channel and budget`);
  }
  assert.deepEqual(dialed, [FRESH.socketPath, FRESH.socketPath, FRESH.socketPath, FRESH.socketPath]);

  // Unmarked: the route is never consulted, exactly as before.
  const before = contexts.length;
  dialed.length = 0;
  const unmarked = await runNativeHookRelay({
    env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE) }, argv: [], platform: "win32",
    stdin: input(SESSION_START), connect: fakeConnect(ACK), readClaudeAttachRoute: hookReader(FRESH_ROUTE, contexts),
  });
  assert.deepEqual(unmarked, { status: "accepted", delivered: "event" });
  assert.equal(contexts.length, before);
  assert.deepEqual(dialed, [OBSOLETE.socketPath]);
});

test("hook: a refused, missing, stale, or conflicted Windows marker sends nothing and never borrows the inline credential", async () => {
  const contexts: ClaudeAttachRouteReadContext[] = [];
  const inline = { [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE) };
  const attempts: Array<[string, Parameters<typeof runNativeHookRelay>[0]]> = [
    ["route sibling", { argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED.replace(".seed.json", ".json")], platform: "win32" }],
    ["posix launch", { argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "linux" }],
    ["conflict", { argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", env: { ...inline, [CLAUDE_ATTACH_ROUTE_ENV]: SEED } }],
    ["inline form", { argv: [`${CLAUDE_ATTACH_ROUTE_ARG}=${SEED}`], platform: "win32" }],
  ];
  for (const [label, options] of attempts) {
    const outcome = await runNativeHookRelay({
      env: inline, stdin: input(SESSION_START), connect: fakeConnect(ACK),
      readClaudeAttachRoute: hookReader(FRESH_ROUTE, contexts), ...options,
    });
    assert.deepEqual(outcome, { status: "unconfigured" }, label);
  }
  assert.equal(contexts.length, 0, "a refused marker never reaches any reader");
  // Missing or refused route (the adaptor's `undefined`), and a route whose
  // declared generation disagrees with its own credential.
  for (const route of [undefined, { generation: OBSOLETE_GENERATION, hook: FRESH }, { generation: FRESH_GENERATION }]) {
    const outcome = await runNativeHookRelay({
      env: inline, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32",
      stdin: input(SESSION_START), connect: fakeConnect(ACK), readClaudeAttachRoute: hookReader(route, contexts),
    });
    assert.deepEqual(outcome, { status: "unconfigured" }, JSON.stringify(route));
  }
  assert.deepEqual(dialed, [], "nothing was dialed, and never the obsolete endpoint");
});

test("hook: a stalled Windows argv reader is cut at its bounded attempt and sends nothing", async () => {
  const contexts: ClaudeAttachRouteReadContext[] = [];
  const started = performance.now();
  const outcome = await runNativeHookRelay({
    env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE) }, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32",
    stdin: input(SESSION_START), connect: fakeConnect(ACK),
    readClaudeAttachRoute: (path, context) => { void path; contexts.push(context!); return new Promise(() => undefined); },
  });
  const elapsed = performance.now() - started;
  assert.deepEqual(outcome, { status: "unconfigured" });
  assert.deepEqual(dialed, []);
  assert.ok(elapsed >= CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS - 20, `the read had its whole attempt (${Math.round(elapsed)} ms)`);
  assert.ok(elapsed < CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS + 400, `and no more (${Math.round(elapsed)} ms)`);
  // A non-positive route budget never unbounds a Windows argv read.
  const unbounded = performance.now();
  const capped = await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { routeMs: 0 },
    stdin: input(SESSION_START), connect: fakeConnect(ACK),
    readClaudeAttachRoute: (path, context) => { void path; contexts.push(context!); return new Promise(() => undefined); },
  });
  assert.deepEqual(capped, { status: "unconfigured" });
  const cappedElapsed = performance.now() - unbounded;
  assert.ok(cappedElapsed < CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS + 300, `capped at the absolute deadline (${Math.round(cappedElapsed)} ms)`);
  assert.ok(contexts[1]!.deadlineMs >= 1 && contexts[1]!.deadlineMs <= CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS, JSON.stringify(contexts[1]));
});

test("hook: a slow read, stalled stdin, and a silent broker still end inside the one Windows deadline", async () => {
  // The read takes nearly its whole attempt, stdin never ends, and the broker
  // accepts but never acknowledges: each later stage is capped at what remains
  // of the one deadline, so the attempt ends at it rather than at the stage sum.
  const keepalive = setInterval(() => undefined, 1_000);
  try {
    const started = performance.now();
    const stdin = new PassThrough();
    const outcome = await runNativeHookRelay({
      env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32",
      stdin, connect: fakeConnect(undefined),
      readClaudeAttachRoute: hookReader(FRESH_ROUTE, [], CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS - 150),
    });
    const elapsed = performance.now() - started;
    assert.deepEqual(outcome, { status: "ack-timeout", delivered: "failure", failure: "input-timeout" });
    assert.deepEqual(dialed, [FRESH.socketPath], "the current route's endpoint, never the obsolete one");
    const stageSum = CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS - 150 + CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS + CLAUDE_HOOK_MARKED_ACK_BUDGET_MS;
    assert.ok(stageSum > CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS, "uncapped stages would overrun the deadline");
    assert.ok(elapsed >= CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS - 100, `ran to the deadline (${Math.round(elapsed)} ms)`);
    assert.ok(elapsed < CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS + 250, `and stopped there (${Math.round(elapsed)} ms)`);
  } finally {
    clearInterval(keepalive);
  }
});

test("hook: the environment marker keeps its pre-existing stage budgets and clock", async () => {
  const keepalive = setInterval(() => undefined, 1_000);
  try {
    const started = performance.now();
    const outcome = await runNativeHookRelay({
      env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE), [CLAUDE_ATTACH_ROUTE_ENV]: POSIX_ROUTE }, argv: [], platform: "linux",
      stdin: new PassThrough(), connect: fakeConnect(undefined), readClaudeAttachRoute: hookReader(FRESH_ROUTE, []),
    });
    const elapsed = performance.now() - started;
    assert.deepEqual(outcome, { status: "ack-timeout", delivered: "failure", failure: "input-timeout" });
    // Stdin and acknowledgement each ran their whole marked stage: no absolute cap.
    assert.ok(elapsed >= CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS + CLAUDE_HOOK_MARKED_ACK_BUDGET_MS - 50, `${Math.round(elapsed)} ms`);
  } finally {
    clearInterval(keepalive);
  }
});

test("hook: a Windows argv route observed after its read deadline is refused, even when it beats the timer", async () => {
  const contexts: ClaudeAttachRouteReadContext[] = [];
  const outcome = await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { routeMs: 50 },
    stdin: input(SESSION_START), connect: fakeConnect(ACK),
    readClaudeAttachRoute: (path, context) => {
      void path;
      contexts.push(context!);
      // The read "succeeds", but only after its deadline: the event loop is
      // held, so the relay's own timer could not fire first.
      blockEventLoop(80);
      return FRESH_ROUTE;
    },
  });
  assert.deepEqual(outcome, { status: "unconfigured" });
  assert.deepEqual(dialed, [], "a late route dispatches nothing");
  assert.equal(contexts[0]!.channel, "windows-argv");
  assert.equal(contexts[0]!.deadlineMs, 50);
  assert.equal(typeof contexts[0]!.deadlineAtMs, "number", "the read carries one absolute deadline for the reader");
});

test("hook: a connect delivered after the Windows deadline but before its timer writes nothing", async () => {
  const writes: string[] = [];
  const outcome = await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { windowsArgvTotalMs: 300 },
    stdin: input(SESSION_START), readClaudeAttachRoute: hookReader(FRESH_ROUTE, []),
    connect: (socketPath) => {
      dialed.push(socketPath);
      const socket = new net.Socket();
      sockets.add(socket);
      socket.write = ((chunk: unknown): boolean => { writes.push(String(chunk)); return true; }) as typeof socket.write;
      // Past the 300 ms deadline before the connect callback runs; the held
      // event loop keeps the (expired) connect timer from running first.
      setImmediate(() => { blockEventLoop(350); socket.emit("connect"); });
      return socket;
    },
  });
  assert.deepEqual(outcome, { status: "unreachable", delivered: "event" });
  assert.deepEqual(dialed, [FRESH.socketPath], "the dial started inside the deadline");
  assert.deepEqual(writes, [], "but no authenticated frame was written after it");
});

test("hook: an acknowledgement delivered after the Windows deadline but before its timer is not accepted", async () => {
  const writes: string[] = [];
  const outcome = await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { windowsArgvTotalMs: 300 },
    stdin: input(SESSION_START), readClaudeAttachRoute: hookReader(FRESH_ROUTE, []),
    connect: (socketPath) => {
      dialed.push(socketPath);
      const socket = new net.Socket();
      sockets.add(socket);
      socket.write = ((chunk: unknown): boolean => {
        writes.push(String(chunk));
        setImmediate(() => { blockEventLoop(350); socket.emit("data", ACK); });
        return true;
      }) as typeof socket.write;
      setImmediate(() => socket.emit("connect"));
      return socket;
    },
  });
  assert.deepEqual(outcome, { status: "ack-timeout", delivered: "event" });
  assert.equal(writes.length, 1, "the frame went out inside the deadline");
});

test("hook: the read deadline is derived from the attempt's one deadline on the same clock, never past it", async () => {
  const contexts: ClaudeAttachRouteReadContext[] = [];
  const calledAt: number[] = [];
  const before = performance.now();
  await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { windowsArgvTotalMs: 400 },
    stdin: input(SESSION_START), connect: fakeConnect(ACK),
    readClaudeAttachRoute: (path, context) => {
      void path;
      calledAt.push(performance.now());
      contexts.push(context!);
      return Promise.resolve(FRESH_ROUTE);
    },
  });
  const context = contexts[0]!;
  const deadlineAtMs = context.deadlineAtMs!;
  // The attempt's deadline is (attempt start + 400) with before <= attempt
  // start <= the reader call; the read's absolute deadline never exceeds it.
  assert.ok(deadlineAtMs <= calledAt[0]! + 400, JSON.stringify({ before, calledAt, context }));
  assert.ok(deadlineAtMs >= before + 400 - 1, JSON.stringify({ before, calledAt, context }));
  assert.ok(context.deadlineMs >= 1 && context.deadlineMs <= 400);
  assert.ok(deadlineAtMs > calledAt[0]! - 1, "the deadline is on the reader's performance.now() clock");
});

test("hook: the Windows argv total budget can only be narrowed", async () => {
  const contexts: ClaudeAttachRouteReadContext[] = [];
  for (const windowsArgvTotalMs of [60_000, 0, -1, Number.NaN]) {
    await runNativeHookRelay({
      env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { windowsArgvTotalMs },
      stdin: input(SESSION_START), connect: fakeConnect(ACK), readClaudeAttachRoute: hookReader(FRESH_ROUTE, contexts),
    });
  }
  assert.ok(contexts.every((context) => context.deadlineMs <= CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS));
  const narrowed: ClaudeAttachRouteReadContext[] = [];
  await runNativeHookRelay({
    env: {}, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32", timeouts: { windowsArgvTotalMs: 400 },
    stdin: input(SESSION_START), connect: fakeConnect(ACK), readClaudeAttachRoute: hookReader(FRESH_ROUTE, narrowed),
  });
  assert.ok(narrowed[0]!.deadlineMs <= 400, JSON.stringify(narrowed[0]));
});

/* A Windows-shaped route bootstrap, and the retired #682 marker name a stale environment may still carry. */
const LEGACY_BOOTSTRAP: NativeHookBootstrap = {
  version: 1, socketPath: "\\\\.\\pipe\\prg-st-00112233445566778899aabbccddeeff", generation: "abcdef33-3333-4333-8333-333333333333",
  instanceId: "22222222-2222-4222-8222-222222222222", backend: "claude", token: "0f1e2d3c".repeat(8),
};
const LEGACY_MARKER_ENV = "PI_REVIEW_GATE_WINDOWS_CLAUDE_HOOK";
const LEGACY_MARKER = JSON.stringify({
  pipe: "\\\\.\\pipe\\prg682-hook-0123456789abcdef0123456789abcdef", runId: "run-7.test:a_b",
  instanceId: LEGACY_BOOTSTRAP.instanceId, generation: LEGACY_BOOTSTRAP.generation,
});
const LEGACY_SESSION_START = { hook_event_name: "SessionStart", session_id: "1111abcd-1111-4111-8111-11111111eeee", source: "startup" };

test("hook: the removed Windows supervisor channel is never dialed, with or without the argv route", async () => {
  const legacyEnv = {
    [LEGACY_MARKER_ENV]: LEGACY_MARKER,
    CLAUDE_CODE_MESSAGING_SOCKET: "\\\\.\\pipe\\LOCAL\\claude-inbox.seg_1",
    CLAUDE_CODE_MESSAGING_TOKEN: "inert+INBOX/token=_.~-0123456789",
  };
  // Argv-marked root SessionStart: only the ordinary broker is dialed.
  const outcome = await runNativeHookRelay({
    env: { ...legacyEnv }, argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], platform: "win32",
    stdin: input(LEGACY_SESSION_START), connect: fakeConnect(ACK),
    readClaudeAttachRoute: hookReader({ generation: LEGACY_BOOTSTRAP.generation, hook: LEGACY_BOOTSTRAP }, []),
  });
  assert.deepEqual(outcome, { status: "accepted", delivered: "event" });
  assert.deepEqual(dialed, [LEGACY_BOOTSTRAP.socketPath], "only the ordinary broker");

  // The same stale marker beside an inline (unmarked) credential: still only the
  // ordinary broker; no side pipe named by the marker is ever contacted.
  dialed.length = 0;
  const inline = await runNativeHookRelay({
    env: { ...legacyEnv, [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(LEGACY_BOOTSTRAP) }, argv: [], platform: "win32",
    stdin: input(LEGACY_SESSION_START), connect: fakeConnect(ACK),
  });
  assert.equal(inline.status, "accepted");
  assert.deepEqual(dialed, [LEGACY_BOOTSTRAP.socketPath], "the retired marker opens no second channel");
});

/* --------------------------------------------------------- review hook relay */

test("review: the Windows argv locator gets the bounded cold-read budget, the environment marker keeps its own", async () => {
  const contexts: ReviewReadContext[] = [];
  const reader = (path: string, context?: ReviewReadContext) => {
    void path;
    contexts.push(context!);
    return { generation: FRESH_GENERATION, review: REVIEW_FRESH };
  };
  const stdout = new CapturingStdout();
  const windows = await runNativeReviewHookRelay({
    env: {}, argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, SEED], event: "Stop", platform: "win32",
    stdin: input(STOP_INPUT), stdout, connect: fakeConnect(ALLOW), readClaudeAttachRoute: reader,
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  assert.equal(windows.status, "allow");
  const environment = await runNativeReviewHookRelay({
    env: { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: JSON.stringify(REVIEW_OBSOLETE), [CLAUDE_ATTACH_ROUTE_ENV]: POSIX_ROUTE },
    argv: ["Stop"], event: "Stop", platform: "linux",
    stdin: input(STOP_INPUT), stdout: new CapturingStdout(), connect: fakeConnect(ALLOW), readClaudeAttachRoute: reader,
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  assert.equal(environment.status, "allow");
  assert.deepEqual(contexts.map(({ channel, deadlineMs }) => ({ channel, deadlineMs })), [
    { channel: "windows-argv", deadlineMs: REVIEW_WINDOWS_ARGV_READ_TIMEOUT_MS },
    { channel: "environment", deadlineMs: REVIEW_ROUTE_READ_TIMEOUT_MS },
  ]);
  assert.equal(typeof contexts[0]!.deadlineAtMs, "number", "the Windows argv read carries one absolute deadline");
  assert.equal(Object.hasOwn(contexts[1]!, "deadlineAtMs"), false, "the environment marker's read is unchanged");
  assert.deepEqual(dialed, [REVIEW_FRESH.socketPath, REVIEW_FRESH.socketPath]);
});

test("review: a stalled Windows argv read is bounded even with a non-positive route budget, and is the not-reviewed notice", async () => {
  const contexts: ReviewReadContext[] = [];
  const stdout = new CapturingStdout();
  const started = performance.now();
  const outcome = await runNativeReviewHookRelay({
    env: { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: JSON.stringify(REVIEW_OBSOLETE) },
    argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, SEED], event: "Stop", platform: "win32", timeouts: { routeMs: 0 },
    stdin: input(STOP_INPUT), stdout, connect: fakeConnect(ALLOW),
    readClaudeAttachRoute: (path, context) => { void path; contexts.push(context!); return new Promise(() => undefined); },
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  const elapsed = performance.now() - started;
  assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" });
  assert.deepEqual(contexts.map(({ channel, deadlineMs }) => ({ channel, deadlineMs })),
    [{ channel: "windows-argv", deadlineMs: REVIEW_WINDOWS_ARGV_READ_TIMEOUT_MS }]);
  assert.deepEqual(dialed, [], "never the obsolete review credential");
  assert.ok(elapsed >= REVIEW_WINDOWS_ARGV_READ_TIMEOUT_MS - 20 && elapsed < REVIEW_WINDOWS_ARGV_READ_TIMEOUT_MS + 400, `${Math.round(elapsed)} ms`);
  assert.equal(stdout.text.includes(SEED), false);
  // A refused locator reads nothing and sends nothing.
  const refused = await runNativeReviewHookRelay({
    env: {}, argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, SEED.replace(".seed.json", ".json")], event: "Stop", platform: "win32",
    stdin: input(STOP_INPUT), stdout: new CapturingStdout(), connect: fakeConnect(ALLOW),
    readClaudeAttachRoute: (path, context) => { void path; contexts.push(context!); return undefined; },
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  assert.deepEqual(refused, { status: "unavailable", reason: "unconfigured" });
  assert.equal(contexts.length, 1);
  assert.deepEqual(dialed, []);
});

test("review: a Windows argv route observed after its read deadline is the not-reviewed notice", async () => {
  const contexts: ReviewReadContext[] = [];
  const outcome = await runNativeReviewHookRelay({
    env: {}, argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, SEED], event: "Stop", platform: "win32", timeouts: { routeMs: 50 },
    stdin: input(STOP_INPUT), stdout: new CapturingStdout(), connect: fakeConnect(ALLOW),
    readClaudeAttachRoute: (path, context) => {
      void path;
      contexts.push(context!);
      blockEventLoop(80);
      return { generation: FRESH_GENERATION, review: REVIEW_FRESH };
    },
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" });
  assert.deepEqual(dialed, []);
  assert.equal(typeof contexts[0]!.deadlineAtMs, "number");
});

/* ----------------------------------------------------------------- MCP relay */

test("MCP: the Windows argv locator reads bounded and single-flight; the environment marker keeps its reader", async () => {
  const contexts: NativeMcpClaudeAttachRouteReadContext[] = [];
  let release: ((route: StoreRoute | undefined) => void) | undefined;
  let calls = 0;
  const stdin = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const started = performance.now();
  const relay = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], env: {}, platform: "win32", input: stdin, output,
    connect: () => { throw new Error("no dial without a route"); },
    // Fast recovery: many open attempts while the first read is still in flight.
    recovery: { initialDelayMs: 20, maxDelayMs: 40, maxConsecutiveFailures: 1_000 },
    readClaudeAttachRoute: (path, context) => {
      void path;
      calls += 1;
      contexts.push(context!);
      return new Promise((resolve) => {
        release = resolve;
        context!.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS + 800));
  assert.equal(calls, 1, "no second helper read starts while the first is in flight, across many open attempts");
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0]!.channel, "windows-argv");
  assert.equal(contexts[0]!.deadlineMs, NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS);
  assert.equal(typeof contexts[0]!.deadlineAtMs, "number");
  assert.ok(contexts[0]!.signal instanceof AbortSignal && !contexts[0]!.signal.aborted);
  // Once the first read settles (with nothing), the next attempt may read again.
  release?.(undefined);
  const deadline = performance.now() + 2_000;
  while (calls < 2 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls >= 2, "a settled read frees the single slot");
  assert.ok(performance.now() - started > NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS);
  release?.(undefined);
  stdin.end();
  const outcome = await relay;
  assert.equal(outcome.status, "ended");

  // The environment marker: the injected reader sees the environment channel.
  const envContexts: NativeMcpClaudeAttachRouteReadContext[] = [];
  const envStdin = new PassThrough();
  const envOutput = new PassThrough();
  envOutput.resume();
  const envRelay = runNativeMcpRelay({
    argv: ["--bootstrap-file", "/prg/launch/native-mcp-bootstrap.json"], env: { [CLAUDE_ATTACH_ROUTE_ENV]: POSIX_ROUTE },
    platform: "linux", input: envStdin, output: envOutput,
    recovery: { initialDelayMs: 1_000, maxDelayMs: 1_000, maxConsecutiveFailures: 1 },
    readClaudeAttachRoute: async (path, context) => { void path; envContexts.push(context!); return undefined; },
  });
  const envDeadline = performance.now() + 2_000;
  while (envContexts.length === 0 && performance.now() < envDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
  envStdin.end();
  await envRelay;
  assert.deepEqual(envContexts[0], { channel: "environment", deadlineMs: 0 });
});

test("MCP: stdin EOF cancels an in-flight Windows argv read, and the relay returns only after it settled", async () => {
  let signal: AbortSignal | undefined;
  let settledAt = Number.POSITIVE_INFINITY;
  const stdin = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const relay = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], env: {}, platform: "win32", input: stdin, output,
    connect: (socketPath) => { dialed.push(socketPath); throw new Error("no dial"); },
    readClaudeAttachRoute: (path, context) => {
      void path;
      signal = context.signal;
      // A reader that, like the production one, terminates its helper on abort
      // and settles once that cleanup is over (here, 150 ms later).
      return new Promise((resolve) => {
        context.signal?.addEventListener("abort", () => setTimeout(() => {
          settledAt = performance.now();
          resolve({ mcpBootstrap: { generation: FRESH_GENERATION } } as unknown as StoreRoute);
        }, 150), { once: true });
      });
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(signal !== undefined && !signal.aborted, "the read is in flight");
  stdin.end();
  const outcome = await relay;
  const returnedAt = performance.now();
  assert.equal(outcome.status, "ended");
  assert.equal(signal.aborted, true, "shutdown cancelled the read");
  assert.ok(settledAt <= returnedAt, "the relay returned only after the read's cleanup settled");
  assert.deepEqual(dialed, [], "a route answered after cancellation dispatches nothing");
});

test("MCP: a reader that ignores cancellation delays shutdown no longer than its deadline plus a short grace", async () => {
  const stdin = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const started = performance.now();
  const relay = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, SEED], env: {}, platform: "win32", input: stdin, output,
    connect: (socketPath) => { dialed.push(socketPath); throw new Error("no dial"); },
    readClaudeAttachRoute: () => new Promise(() => undefined),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  stdin.end();
  assert.equal((await relay).status, "ended");
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS - 50, `waited for the read's own deadline (${Math.round(elapsed)} ms)`);
  assert.ok(elapsed < NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS + 600, `and not much longer (${Math.round(elapsed)} ms)`);
  assert.deepEqual(dialed, []);
});
