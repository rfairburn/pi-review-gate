/**
 * #912 focused tests: the hook side of the durable Claude attach route.
 *
 * A Claude conversation that outlives its host keeps the hook command the
 * previous host installed, and the inline bootstrap in its environment names a
 * broker endpoint and token that died with that host. These tests drive the
 * exported relay runner directly — with a fake local dial and an injected
 * canonical route reader, never a real broker, provider, or filesystem route —
 * and pin the lane's whole contract:
 *
 *   - no marker is exactly the pre-#912 inline lane, byte for byte;
 *   - a marked route authenticates ONLY with the current host's fresh observer
 *     bootstrap, including for the display-only statusLine command;
 *   - a marked route that is missing, unreadable, expired, malformed, or that
 *     carries no usable Claude observer bootstrap delivers NOTHING — no event,
 *     no failure frame, and never the obsolete credential;
 *   - a non-Claude inline bootstrap (the Codex lane) never consults the route;
 *   - the marker's path, the route's contents, and every token never surface.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Readable } from "node:stream";
import test, { afterEach } from "node:test";

import { NATIVE_HOOK_TIMEOUT_SECONDS } from "../src/session-host/native-hook-launch-prep";
import {
  NATIVE_HOOK_BOOTSTRAP_ENV,
  type NativeHookBootstrap,
} from "../src/session-host/native-hook-protocol";
import {
  CLAUDE_ATTACH_ROUTE_ENV,
  CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS,
  CLAUDE_HOOK_MARKED_ACK_BUDGET_MS,
  CLAUDE_HOOK_MARKED_CONNECT_BUDGET_MS,
  CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS,
  CLAUDE_HOOK_PROVIDER_TIMEOUT_MS,
  NATIVE_HOOK_ACK_TIMEOUT_MS,
  NATIVE_HOOK_CONNECT_TIMEOUT_MS,
  NATIVE_HOOK_STDIN_TIMEOUT_MS,
  runNativeHookRelay,
  type NativeClaudeAttachRoute,
  type ReadClaudeAttachRoute,
} from "../src/session-host/native-hook-relay";

const OBSOLETE_GENERATION = "11111111-1111-4111-8111-111111111111";
const FRESH_GENERATION = "22222222-2222-4222-8222-222222222222";
const OBSOLETE_INSTANCE = "33333333-3333-4333-8333-333333333333";
const FRESH_INSTANCE = "44444444-4444-4444-8444-444444444444";
const OBSOLETE_TOKEN = "a".repeat(64);
const FRESH_TOKEN = "b".repeat(64);
const ROOT_SESSION_ID = "55555555-5555-4555-8555-555555555555";

/** The previous host's bootstrap: a dead broker, still in the provider's environment. */
const OBSOLETE: NativeHookBootstrap = {
  version: 1,
  socketPath: "/prg-obsolete-host/broker.sock",
  generation: OBSOLETE_GENERATION,
  instanceId: OBSOLETE_INSTANCE,
  backend: "claude",
  token: OBSOLETE_TOKEN,
};

/** The current host's bootstrap, as the durable route carries it. */
const FRESH: NativeHookBootstrap = {
  version: 1,
  socketPath: "/prg-current-host/broker.sock",
  generation: FRESH_GENERATION,
  instanceId: FRESH_INSTANCE,
  backend: "claude",
  token: FRESH_TOKEN,
};

/** A route pointer is a path only; nothing in these tests ever opens it. */
const ROUTE_PATH = "/prg-state/attach-route.json";

const ACK = Buffer.from('{"version":1,"type":"native_hook_ack","accepted":true}\n', "utf8");

interface Dialed {
  readonly socketPath: string;
  readonly lines: string[];
}

const dialed: Dialed[] = [];
const sockets = new Set<net.Socket>();
const children = new Set<ReturnType<typeof spawn>>();
const childRoots = new Set<string>();

/** A genuine compiled relay entrypoint, spawned as its own short-lived child. */
const compiledObserverRelay = path.join(__dirname, "..", "src", "session-host", "native-hook-relay.js");

function childRoot(): string {
  const directory = fs.mkdtempSync(path.join(process.cwd(), ".prg-attach-route-child-"));
  childRoots.add(directory);
  return directory;
}

interface ChildOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Spawns a real Node child that drives the exported runner with this lane's
 * production streams and NO keepalive of any kind: the only thing that may keep
 * it alive is the durable-route deadline itself. `net.createConnection` is
 * replaced so any broker dial at all becomes visible on stderr.
 */
function runStandaloneChild(source: string, env: NodeJS.ProcessEnv): Promise<ChildOutcome> {
  const directory = childRoot();
  const script = path.join(directory, "route-attempt.cjs");
  fs.writeFileSync(script, `const net = require("node:net");
net.createConnection = () => { process.stderr.write("DIAL\\n"); return new net.Socket(); };
${source}
`, { mode: 0o600 });
  return new Promise<ChildOutcome>((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { children.delete(child); resolve({ code, stdout, stderr }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(Buffer.from(JSON.stringify(SESSION_START), "utf8"));
  });
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  dialed.length = 0;
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // Cleanup never masks an assertion.
    }
  }
  children.clear();
  for (const directory of childRoots) fs.rmSync(directory, { recursive: true, force: true });
  childRoots.clear();
});

/**
 * A dial that records the endpoint and the exact bytes written, then answers
 * with the fixed acknowledgement. A refused relay must never appear here.
 */
function fakeConnect(): (socketPath: string) => net.Socket {
  return (socketPath: string) => {
    const socket = new net.Socket();
    const entry: Dialed = { socketPath, lines: [] };
    dialed.push(entry);
    sockets.add(socket);
    socket.write = ((chunk: unknown): boolean => {
      entry.lines.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      setImmediate(() => socket.emit("data", ACK));
      return true;
    }) as typeof socket.write;
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
}

function relayInput(value: unknown): Readable {
  return Readable.from([Buffer.from(JSON.stringify(value), "utf8")]);
}

const SESSION_START = {
  hook_event_name: "SessionStart",
  session_id: ROOT_SESSION_ID,
  source: "startup",
};

const STATUS_LINE = { session_id: ROOT_SESSION_ID, session_name: "attach-route-fixture" };

function envWith(inline: NativeHookBootstrap | undefined, routePath: string | undefined): NodeJS.ProcessEnv {
  return {
    ...(inline === undefined ? {} : { [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(inline) }),
    ...(routePath === undefined ? {} : { [CLAUDE_ATTACH_ROUTE_ENV]: routePath }),
  };
}

function routeReader(
  route: NativeClaudeAttachRoute | undefined,
  seen?: (path: string) => void,
): ReadClaudeAttachRoute {
  return (path: string) => {
    seen?.(path);
    return route;
  };
}

function countingReader(route: NativeClaudeAttachRoute | undefined): ReadClaudeAttachRoute & { calls: number } {
  const reader = ((path: string) => {
    reader.calls += 1;
    void path;
    return route;
  }) as ReadClaudeAttachRoute & { calls: number };
  reader.calls = 0;
  return reader;
}

test("no route marker is exactly the pre-#912 inline lane", async () => {
  const reader = countingReader({ hook: FRESH });
  const outcome = await runNativeHookRelay({
    env: envWith(OBSOLETE, undefined),
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: reader,
  });
  assert.equal(outcome.status, "accepted");
  assert.equal(reader.calls, 0, "an unmarked hook never consults a route");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [OBSOLETE.socketPath]);
  assert.ok(dialed[0]!.lines.join("").includes(OBSOLETE_TOKEN));
});

test("a marked route authenticates with the current host's fresh bootstrap only", async () => {
  const seen: string[] = [];
  const outcome = await runNativeHookRelay({
    // BOTH markers: the long-lived provider still carries the dead host's value.
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }, (path) => seen.push(path)),
  });
  assert.equal(outcome.status, "accepted");
  assert.deepEqual(seen, [ROUTE_PATH], "the reader gets exactly the marker's path, once");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath],
    "the current host's endpoint is the only one dialed");
  const raw = dialed[0]!.lines.join("");
  assert.ok(raw.includes(FRESH_TOKEN) && raw.includes(FRESH_GENERATION) && raw.includes(FRESH_INSTANCE),
    "the frame authenticates with the route's credential");
  assert.equal(raw.includes(OBSOLETE_TOKEN), false, "the obsolete token never reaches the wire");
  assert.equal(raw.includes(OBSOLETE_GENERATION), false);
  assert.equal(raw.includes(OBSOLETE_INSTANCE), false);
  assert.equal(raw.includes(ROUTE_PATH), false, "the route path never reaches the wire");
});

/**
 * The ordering flag describes the hook the surviving job actually runs, not the
 * broker generation that issued the route. Both mismatches are pinned: a fresh
 * registration must not disable ordering for a job that has a status line, and
 * must not enable it for an older job that never staged one — while the
 * endpoint, token, generation, and instance id come from the route in both.
 */
test("a route-resolved bootstrap keeps Claude statusLine ordering and stamping", async () => {
  const cases = [
    { inline: { ...OBSOLETE, claudeStatusLineOrdering: true } as NativeHookBootstrap, route: FRESH, stamped: true },
    { inline: OBSOLETE, route: { ...FRESH, claudeStatusLineOrdering: true } as NativeHookBootstrap, stamped: false },
  ] as const;
  for (const { inline, route, stamped } of cases) {
    const label = stamped ? "job has a status line" : "job never staged one";
    dialed.length = 0;
    const event = await runNativeHookRelay({
      env: envWith(inline, ROUTE_PATH),
      stdin: relayInput(SESSION_START),
      connect: fakeConnect(),
      readClaudeAttachRoute: routeReader({ generation: route.generation, hook: route }),
    });
    assert.equal(event.status, "accepted", `event via route (${label})`);
    assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
    const raw = dialed[0]!.lines.join("");
    assert.equal(raw.includes('"relayStartedAtMs"'), stamped,
      `the original launch's ordering flag decides the stamp (${label})`);
    assert.ok(raw.includes(FRESH.token) && raw.includes(FRESH.generation) && raw.includes(FRESH.instanceId),
      `ordering never buys the old credential a place on the wire (${label})`);
    assert.equal(raw.includes(OBSOLETE_TOKEN), false, `(${label})`);
    assert.equal(raw.includes(OBSOLETE_GENERATION), false, `(${label})`);
    assert.equal(raw.includes(OBSOLETE_INSTANCE), false, `(${label})`);

    dialed.length = 0;
    const statusLine = await runNativeHookRelay({
      env: envWith(inline, ROUTE_PATH),
      stdin: relayInput(STATUS_LINE),
      connect: fakeConnect(),
      claudeStatusLine: true,
      readClaudeAttachRoute: routeReader({ generation: route.generation, hook: route }),
    });
    assert.equal(statusLine.status, "accepted", "the statusLine command resolves the route too");
    assert.equal(statusLine.delivered, "claude-status-line");
    const line = dialed[0]!.lines.join("");
    assert.equal((JSON.parse(line) as { type: string }).type, "claude_status_line");
    assert.ok(line.includes(route.token) && line.includes(route.generation), `(${label})`);
    assert.equal(line.includes(OBSOLETE_TOKEN), false, "a statusLine never falls back to the dead host");
  }
});

test("a marked route with no canonical reader wired delivers nothing", async () => {
  const outcome = await runNativeHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
  });
  assert.deepEqual(outcome, { status: "unconfigured" }, "the closed outcome carries no path or reason");
  assert.equal(dialed.length, 0, "no endpoint is dialed, fresh or obsolete");
});

test("an unusable marker value never reaches the canonical reader", async () => {
  const markers = ["", " ", "relative/attach-route.json", `.${ROUTE_PATH}`, `${ROUTE_PATH}\n`, `\0${ROUTE_PATH}`, "x".repeat(8192)];
  for (const marker of markers) {
    const reader = countingReader({ hook: FRESH });
    const outcome = await runNativeHookRelay({
      env: envWith(OBSOLETE, marker),
      stdin: relayInput(SESSION_START),
      connect: fakeConnect(),
      readClaudeAttachRoute: reader,
    });
    assert.deepEqual(outcome, { status: "unconfigured" }, JSON.stringify(marker));
    assert.equal(reader.calls, 0, `${JSON.stringify(marker)}: never handed to the reader`);
    assert.equal(dialed.length, 0, `${JSON.stringify(marker)}: nothing is dialed`);
  }
});

test("a missing, unreadable, or malformed route never reuses the obsolete credential", async () => {
  const malformed: readonly (NativeClaudeAttachRoute | undefined)[] = [
    undefined,
    {},
    { hook: undefined },
    { hook: {} as unknown as NativeHookBootstrap },
    { hook: { ...FRESH, token: "not-a-token" } },
    { hook: { ...FRESH, token: "" } },
    { hook: { ...FRESH, socketPath: "relative/broker.sock" } },
    { hook: { ...FRESH, version: 2 as unknown as 1 } },
    { hook: { ...FRESH, extra: 1 } as unknown as NativeHookBootstrap },
    { hook: { ...FRESH, backend: "codex" } },
    { hook: null as unknown as NativeHookBootstrap },
    { hook: ROUTE_PATH as unknown as NativeHookBootstrap },
  ];
  for (const route of malformed) {
    const label = route === undefined ? "undefined" : JSON.stringify(route);
    const outcome = await runNativeHookRelay({
      env: envWith(OBSOLETE, ROUTE_PATH),
      stdin: relayInput(SESSION_START),
      connect: fakeConnect(),
      readClaudeAttachRoute: routeReader(route),
    });
    assert.deepEqual(outcome, { status: "unconfigured" }, label);
    assert.equal(dialed.length, 0, `${label}: no dial at all`);
  }
});

test("a route whose declared host generation disagrees with its own credential is refused", async () => {
  for (const generation of [OBSOLETE_GENERATION, `${FRESH_GENERATION}0`, "", 7 as unknown as string]) {
    const outcome = await runNativeHookRelay({
      env: envWith(OBSOLETE, ROUTE_PATH),
      stdin: relayInput(SESSION_START),
      connect: fakeConnect(),
      readClaudeAttachRoute: routeReader({ generation, hook: FRESH }),
    });
    assert.deepEqual(outcome, { status: "unconfigured" }, String(generation));
    assert.equal(dialed.length, 0);
  }
  // The declared generation is optional: the credential's own is authoritative.
  const bare = await runNativeHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ hook: FRESH }),
  });
  assert.equal(bare.status, "accepted");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
});

test("a reader that throws, rejects, or never settles is bounded and delivers nothing", async () => {
  const readers: readonly ReadClaudeAttachRoute[] = [
    () => {
      throw new Error("fixture reader throw");
    },
    () => Promise.reject(new Error("fixture reader rejection")),
    () => new Promise<NativeClaudeAttachRoute>(() => undefined),
  ];
  for (const [index, readClaudeAttachRoute] of readers.entries()) {
    const started = Date.now();
    const outcome = await runNativeHookRelay({
      env: envWith(OBSOLETE, ROUTE_PATH),
      stdin: relayInput(SESSION_START),
      connect: fakeConnect(),
      timeouts: { routeMs: 50 },
      readClaudeAttachRoute,
    });
    assert.deepEqual(outcome, { status: "unconfigured" }, `reader ${index}`);
    assert.equal(dialed.length, 0, `reader ${index}: nothing is dialed`);
    assert.ok(Date.now() - started < 5_000, `reader ${index}: bounded by its own deadline`);
  }
  // The shipped default is a real deadline, not an unbounded await.
  assert.ok(CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS > 0);
  const late = await runNativeHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    timeouts: { routeMs: 1 },
    readClaudeAttachRoute: () => new Promise<NativeClaudeAttachRoute>((resolve) => {
      setTimeout(() => resolve({ hook: FRESH }), 50).unref?.();
    }),
  });
  assert.deepEqual(late, { status: "unconfigured" }, "a late route is not usable on this attempt");
});

test("a route read may be asynchronous and still authenticate the fresh bootstrap", async () => {
  const outcome = await runNativeHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: async () => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1);
        timer.unref?.();
      });
      return { generation: FRESH_GENERATION, hook: FRESH };
    },
  });
  assert.equal(outcome.status, "accepted");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
});

test("the Codex lane never consults the Claude route", async () => {
  const codex: NativeHookBootstrap = { ...OBSOLETE, backend: "codex" };
  const reader = countingReader({ hook: FRESH });
  const outcome = await runNativeHookRelay({
    env: envWith(codex, ROUTE_PATH),
    stdin: relayInput({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup" }),
    connect: fakeConnect(),
    readClaudeAttachRoute: reader,
  });
  assert.equal(outcome.status, "accepted");
  assert.equal(reader.calls, 0, "the Claude route is not a Codex channel");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [codex.socketPath]);
});

test("nothing about the route or its credentials surfaces in an outcome", async () => {
  const outcome = await runNativeHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayInput(SESSION_START),
    connect: () => {
      throw new Error("fixture dial failure");
    },
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.deepEqual(outcome, { status: "unreachable", delivered: "event" });
  const rendered = JSON.stringify(outcome);
  for (const secret of [ROUTE_PATH, FRESH_TOKEN, OBSOLETE_TOKEN, FRESH.socketPath, OBSOLETE.socketPath]) {
    assert.equal(rendered.includes(secret), false, `outcome ${rendered} must not carry a secret`);
  }
});

test("a marked attempt's sequential stage budgets stay inside the provider's command-hook ceiling", () => {
  // The provider kills the whole child at its own hook timeout, so the route
  // read, the stdin read, the connect, and the acknowledgement have to share
  // that one ceiling even though they run one after another.
  const marked = CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS
    + CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS + CLAUDE_HOOK_MARKED_CONNECT_BUDGET_MS + CLAUDE_HOOK_MARKED_ACK_BUDGET_MS;
  assert.ok(marked < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `marked stage budgets sum to ${marked}ms`);
  assert.ok(CLAUDE_HOOK_PROVIDER_TIMEOUT_MS - marked >= 1_000,
    "the remainder is startup, module load, and exit room, not slack to overrun into");
  // That ceiling is the very value the host writes into the generated hook config.
  assert.equal(CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, NATIVE_HOOK_TIMEOUT_SECONDS * 1000);
  // The legacy path is untouched: same constants, same clock as before #912.
  assert.equal(NATIVE_HOOK_STDIN_TIMEOUT_MS, 1_500);
  assert.equal(NATIVE_HOOK_CONNECT_TIMEOUT_MS, 1_500);
  assert.equal(NATIVE_HOOK_ACK_TIMEOUT_MS, 1_500);
});

test("a marked attempt whose broker never answers ends inside that ceiling", async () => {
  // A real listener that accepts and then says nothing at all, so the
  // acknowledgement stage runs out on its own budget. Same attempt, marked and
  // unmarked: the marked one must finish earlier, and never later than the
  // provider's ceiling.
  const silent = net.createServer();
  const accepted = new Set<net.Socket>();
  silent.on("connection", (socket) => {
    accepted.add(socket);
    socket.once("close", () => accepted.delete(socket));
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const port = (silent.address() as { port: number }).port;
  const silentConnect = () => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    sockets.add(socket);
    return socket;
  };
  // This lane's own stage timers are unref'd, exactly as they have always been:
  // in a real hook child the live provider stdin is what keeps the process alive
  // until one of them fires. A finished test stream is not, so the attempt is
  // given the same keepalive here.
  const keepalive = setInterval(() => undefined, 1_000);
  try {
    const markedStart = Date.now();
    const marked = await runNativeHookRelay({
      env: envWith(OBSOLETE, ROUTE_PATH),
      stdin: relayInput(SESSION_START),
      connect: silentConnect,
      readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
    });
    const markedElapsed = Date.now() - markedStart;
    assert.deepEqual(marked, { status: "ack-timeout", delivered: "event" });

    const legacyStart = Date.now();
    const legacy = await runNativeHookRelay({
      env: envWith(OBSOLETE, undefined),
      stdin: relayInput(SESSION_START),
      connect: silentConnect,
      readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
    });
    const legacyElapsed = Date.now() - legacyStart;
    assert.deepEqual(legacy, { status: "ack-timeout", delivered: "event" });

    assert.ok(legacyElapsed >= NATIVE_HOOK_ACK_TIMEOUT_MS, `legacy kept its own ${NATIVE_HOOK_ACK_TIMEOUT_MS}ms stage (${legacyElapsed}ms)`);
    assert.ok(markedElapsed < legacyElapsed, `the marked path traded stage time for the route read (${markedElapsed} < ${legacyElapsed})`);
    assert.ok(markedElapsed < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `marked attempt ${markedElapsed}ms stayed inside the ceiling`);
  } finally {
    clearInterval(keepalive);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    // The listener counts its own accepted side of each connection, so closing
    // it waits on those too: both sides go down before the listener closes.
    for (const socket of accepted) socket.destroy();
    accepted.clear();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});

/**
 * The route deadline is the only handle this genuine child has. A reader that
 * never settles must still be answered: a hook that exits early and silently
 * leaves the host with no edge and no way to tell why, which is exactly what an
 * expired route has to report instead.
 */
test("a standalone hook child with a never-settling route reader still reaches its deadline", async () => {
  const started = Date.now();
  const { code, stdout, stderr } = await runStandaloneChild(`
const { runNativeHookRelay } = require(process.env.PRG_RELAY_MODULE);
void runNativeHookRelay({
  stdin: process.stdin,
  readClaudeAttachRoute: () => new Promise(() => undefined),
}).then(
  (outcome) => { process.stderr.write("OUTCOME " + JSON.stringify(outcome) + "\\n"); process.exit(0); },
  () => { process.stderr.write("REJECTED\\n"); process.exit(0); },
);
`, {
    ...process.env,
    [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE),
    [CLAUDE_ATTACH_ROUTE_ENV]: ROUTE_PATH,
    PRG_RELAY_MODULE: compiledObserverRelay,
  });
  assert.equal(code, 0, `exit ${code}, stderr ${JSON.stringify(stderr)}`);
  assert.equal(stderr.includes("REJECTED"), false);
  assert.match(stderr, /OUTCOME \{"status":"unconfigured"\}/, "the deadline produced the closed outcome");
  assert.equal(stdout, "", "an observer never writes stdout");
  assert.equal(stderr.includes("DIAL"), false, "the obsolete broker endpoint is never dialed");
  assert.equal(`${stdout}${stderr}`.includes(ROUTE_PATH), false, "the closed outcome names no path");
  assert.ok(Date.now() - started >= 200, "the attempt ran its own route deadline");
});
