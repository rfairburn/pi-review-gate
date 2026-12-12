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
 *   - nothing about the marker's path, the route's contents, or any token
 *     surfaces in an outcome;
 *   - #911/#912: the Windows daemon inbox announcement rides the SAME frame only
 *     for an argv-marked Windows root `SessionStart` whose route read produced a
 *     usable Claude bootstrap, and nothing else ever attaches it.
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
  CLAUDE_INBOX_SOCKET_ENV,
  CLAUDE_INBOX_TOKEN_ENV,
} from "../src/session-host/native-claude-inbox-announcement";
import { CLAUDE_INBOX_PROVABLE_PLATFORMS } from "../src/session-host/native-claude-inbox-delivery";
import { WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS } from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import {
  CLAUDE_STATUS_LINE_RELAY_ARG,
  MAX_NATIVE_HOOK_FRAME_BYTES,
  NATIVE_HOOK_BOOTSTRAP_ENV,
  decodeNativeHookFrame,
  readNativeHookClaudeInboxAttachment,
  readNativeHookWindowsClaudeDaemonAttachment,
  type NativeHookBootstrap,
} from "../src/session-host/native-hook-protocol";
import {
  CLAUDE_ATTACH_ROUTE_ENV,
  CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS,
  CLAUDE_ATTACH_ROUTE_ARG,
  CLAUDE_HOOK_MARKED_ACK_BUDGET_MS,
  CLAUDE_HOOK_MARKED_CONNECT_BUDGET_MS,
  CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS,
  CLAUDE_HOOK_PROVIDER_TIMEOUT_MS,
  NATIVE_HOOK_ACK_TIMEOUT_MS,
  NATIVE_HOOK_CONNECT_TIMEOUT_MS,
  NATIVE_HOOK_STDIN_TIMEOUT_MS,
  runNativeHookRelay,
  selectNativeHookRelayInvocation,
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

/**
 * #912: the argv channel. A hosted Windows provider fork reproduces the command
 * this host generated but drops the host's per-launch environment, so the route
 * pointer has to arrive in argv — and a pointer that cannot be trusted has to
 * stop the child, because the only credential left in reach is a dead host
 * generation's.
 *
 * The channel is Windows-only and closed: the pointer is validated by the same
 * carrier rule the host applied, so these cases use the store's own Windows seed
 * spelling and an explicit Windows launch, while every legacy case above keeps
 * `ROUTE_PATH` and the environment marker it has always used. None of this needs
 * a Windows runner: the broker dial is faked and the platform is an option.
 */
const WINDOWS_ROUTE_PATH = "C:\\state\\native-claude-attach-route\\0123456789abcdef0123456789abcdef.seed.json";

function argvLocator(routePath?: string, statusLine = false): string[] {
  return [
    ...(statusLine ? [CLAUDE_STATUS_LINE_RELAY_ARG] : []),
    ...(routePath === undefined ? [] : [CLAUDE_ATTACH_ROUTE_ARG, routePath]),
  ];
}

test("#912 an argv locator authenticates from the route only, on a Windows launch", async () => {
  const seen: string[] = [];
  const outcome = await runNativeHookRelay({
    // The fork's whole environment: nothing this host marked.
    env: {},
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }, (routePath) => seen.push(routePath)),
  });
  assert.equal(outcome.status, "accepted");
  assert.deepEqual(seen, [WINDOWS_ROUTE_PATH], "the pointer is read exactly as the host wrote it");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
  assert.ok(dialed[0]!.lines.join("").includes(FRESH.token), "the current host's route credential authenticates the report");
});

test("#912 an argv locator drives the statusLine role too, and the two flags are order-free", async () => {
  for (const argv of [
    argvLocator(WINDOWS_ROUTE_PATH, true),
    [CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH, CLAUDE_STATUS_LINE_RELAY_ARG],
  ]) {
    dialed.length = 0;
    const outcome = await runNativeHookRelay({
      env: {},
      argv,
      platform: "win32",
      stdin: relayInput(STATUS_LINE),
      connect: fakeConnect(),
      readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
    });
    assert.equal(outcome.status, "accepted", JSON.stringify(argv));
    assert.equal(outcome.delivered, "claude-status-line", "the flag in argv selects the statusLine role");
    const line = dialed[0]!.lines.join("");
    assert.equal((JSON.parse(line) as { type: string }).type, "claude_status_line");
    assert.ok(line.includes(FRESH.token));
  }
});

test("#912 every marked-but-unclosed invocation stops the child, whatever else it carries", async () => {
  const broken: Array<{ label: string; argv: string[]; platform?: NodeJS.Platform }> = [
    { label: "no operand", argv: [CLAUDE_ATTACH_ROUTE_ARG] },
    { label: "an empty operand", argv: [CLAUDE_ATTACH_ROUTE_ARG, ""] },
    { label: "an operand that is another flag", argv: [CLAUDE_ATTACH_ROUTE_ARG, CLAUDE_STATUS_LINE_RELAY_ARG] },
    { label: "two pointers", argv: [CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH, CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH] },
    { label: "the `--flag=value` spelling", argv: [`${CLAUDE_ATTACH_ROUTE_ARG}=${WINDOWS_ROUTE_PATH}`] },
    // A valid pair sharing the command line with a token this child was never
    // given: the pointer could belong to a different command, so nothing guesses.
    { label: "an extra token", argv: [...argvLocator(WINDOWS_ROUTE_PATH), "surprise"] },
    // A repeated statusLine flag is not the command this host generated.
    { label: "a repeated statusLine flag", argv: [CLAUDE_STATUS_LINE_RELAY_ARG, ...argvLocator(WINDOWS_ROUTE_PATH, true)] },
    // Not a Windows launch: this channel exists for the Windows fork and nowhere
    // else, so a POSIX child is refused rather than silently reinterpreted.
    { label: "a POSIX launch", argv: argvLocator(WINDOWS_ROUTE_PATH), platform: "linux" },
    // A POSIX pointer, whatever the launch calls itself.
    { label: "a POSIX pointer", argv: argvLocator(ROUTE_PATH) },
    // The route sibling rather than the seed.
    { label: "the route sibling", argv: argvLocator(WINDOWS_ROUTE_PATH.replace(".seed.json", ".json")) },
  ];
  // A legacy Codex inline bootstrap: a working-looking credential this child can
  // reach, which must not become a way past a broken argv marker.
  const codexInline: NativeHookBootstrap = { ...OBSOLETE, backend: "codex" };
  for (const caseOf of broken) {
    for (const inline of [undefined, OBSOLETE, codexInline]) {
      dialed.length = 0;
      const reader = countingReader({ generation: FRESH_GENERATION, hook: FRESH });
      const outcome = await runNativeHookRelay({
        // A legacy Codex inline bootstrap is the case that matters most: this
        // child has a working-looking credential within reach, and a broken argv
        // marker must still stop it instead of letting the old shortcut answer.
        env: envWith(inline, undefined),
        argv: caseOf.argv,
        platform: caseOf.platform ?? "win32",
        stdin: relayInput(SESSION_START),
        connect: fakeConnect(),
        readClaudeAttachRoute: reader,
      });
      const label = `${caseOf.label} with ${inline === undefined ? "no" : inline.backend} inline`;
      assert.equal(outcome.status, "unconfigured", `${label}: marked, unusable, silent`);
      assert.deepEqual(dialed, [], `${label}: nothing is dialed`);
      assert.equal(reader.calls, 0, `${label}: no pointer is guessed at`);
    }
  }
  // Two channels, one well-formed pointer each: the conflict is refused the same
  // way, even though both values are individually acceptable.
  dialed.length = 0;
  const conflicted = await runNativeHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: countingReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(conflicted.status, "unconfigured", "two pointers for one launch is a conflict");
  assert.deepEqual(dialed, []);
  // The child's own parser agrees with the relay on every one of these shapes.
  assert.deepEqual(selectNativeHookRelayInvocation([CLAUDE_ATTACH_ROUTE_ARG]).route, { kind: "invalid" });
  assert.deepEqual(selectNativeHookRelayInvocation(argvLocator(WINDOWS_ROUTE_PATH)).route, { kind: "path", path: WINDOWS_ROUTE_PATH });
  assert.deepEqual(selectNativeHookRelayInvocation([...argvLocator(WINDOWS_ROUTE_PATH), "surprise"]).route, { kind: "invalid" });
  assert.deepEqual(selectNativeHookRelayInvocation([`${CLAUDE_ATTACH_ROUTE_ARG}=${WINDOWS_ROUTE_PATH}`]).route, { kind: "invalid" });
  assert.equal(
    selectNativeHookRelayInvocation([CLAUDE_STATUS_LINE_RELAY_ARG, ...argvLocator(WINDOWS_ROUTE_PATH, true)]).claudeStatusLine,
    false,
  );
  assert.deepEqual(
    selectNativeHookRelayInvocation([CLAUDE_STATUS_LINE_RELAY_ARG, ...argvLocator(WINDOWS_ROUTE_PATH, true)]).route,
    { kind: "invalid" },
  );
  // The two legitimate orders of the closed shape stay legitimate.
  assert.equal(selectNativeHookRelayInvocation(argvLocator(WINDOWS_ROUTE_PATH, true)).claudeStatusLine, true);
  assert.equal(
    selectNativeHookRelayInvocation([CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH, CLAUDE_STATUS_LINE_RELAY_ARG]).claudeStatusLine,
    true,
  );
});

test("#912 an argv-marked child never authenticates with, or borrows ordering from, an inherited inline credential", async () => {
  // The fork dropped the per-launch environment, so any inline marker it still
  // carries belongs to another launch. The route is the only source, and a route
  // that cannot be read delivers nothing.
  dialed.length = 0;
  const unauthenticated = await runNativeHookRelay({
    env: envWith(OBSOLETE, undefined),
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: async () => undefined,
  });
  assert.equal(unauthenticated.status, "unconfigured");
  assert.deepEqual(dialed, [], "the obsolete credential is never dialed");
});

test("#912 an argv-marked child does not borrow the statusLine ordering bit from an inherited inline credential", async () => {
  // That bit describes the launch that staged this hook's command. In a forked
  // child, any inline marker present belongs to some other launch, so the route's
  // own value is the only one this child may report.
  dialed.length = 0;
  const authenticated = await runNativeHookRelay({
    env: envWith({ ...FRESH, claudeStatusLineOrdering: true } as NativeHookBootstrap, undefined),
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(authenticated.status, "accepted");
  assert.equal(dialed.map((entry) => entry.lines.join(""))[0]!.includes('"relayStartedAtMs"'), false,
    "an inherited inline marker cannot claim this child's launch staged a statusLine");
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
  // Both legs are timed on the monotonic clock Node's own timers run on
  // (`performance.now()`), never the wall clock, which can step or slew under a
  // running test. That clock is not quite the timers' own view of it, though: a
  // stage timer is armed against libuv's loop time, which is truncated to whole
  // milliseconds, and it fires once that truncated time has advanced by the full
  // stage. Measured from any instant before the timer was armed, a stage of N ms is
  // therefore strictly longer than N - 1 ms and may be shorter than N (#1032: CI
  // measured 1499ms for the legacy 1500ms acknowledgement stage on the wall clock).
  // The lower bound below is that guarantee exactly; it still separates the legacy
  // stage from the marked budget by hundreds of milliseconds.
  const NODE_TIMER_RESOLUTION_MS = 1;
  try {
    const markedStart = performance.now();
    const marked = await runNativeHookRelay({
      env: envWith(OBSOLETE, ROUTE_PATH),
      stdin: relayInput(SESSION_START),
      connect: silentConnect,
      readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
    });
    const markedElapsed = performance.now() - markedStart;
    assert.deepEqual(marked, { status: "ack-timeout", delivered: "event" });

    const legacyStart = performance.now();
    const legacy = await runNativeHookRelay({
      env: envWith(OBSOLETE, undefined),
      stdin: relayInput(SESSION_START),
      connect: silentConnect,
      readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
    });
    const legacyElapsed = performance.now() - legacyStart;
    assert.deepEqual(legacy, { status: "ack-timeout", delivered: "event" });

    assert.ok(legacyElapsed > NATIVE_HOOK_ACK_TIMEOUT_MS - NODE_TIMER_RESOLUTION_MS,
      `legacy kept its own ${NATIVE_HOOK_ACK_TIMEOUT_MS}ms stage (${legacyElapsed.toFixed(3)}ms)`);
    assert.ok(markedElapsed < legacyElapsed, `the marked path traded stage time for the route read (${markedElapsed.toFixed(3)} < ${legacyElapsed.toFixed(3)})`);
    assert.ok(markedElapsed < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `marked attempt ${markedElapsed.toFixed(3)}ms stayed inside the ceiling`);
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

/**
 * #911/#912: the one composition this relay owns — the announced Windows Claude
 * daemon inbox as the separate `claude_windows_daemon_announcement` attachment
 * of the SAME authenticated frame.
 *
 * The narrow gate: only an attempt whose credentials came from the closed
 * Windows argv route locator, on a Windows launch, for a Claude root
 * `SessionStart`, may hand its broker the announced pipe address and hook token
 * this hook inherited in its own ENVIRONMENT. Everything else attaches nothing —
 * an absent or malformed announcement, a subagent, another event kind, a
 * statusLine run, another backend, an unmarked or inline launch, a route that
 * produced no usable bootstrap, or a route reached by the per-launch environment
 * marker instead of the locator — and in every case the ordinary event is still
 * delivered and no credential ever reaches an outcome. The announced pipe is
 * never opened, no provider is involved, and every value is a synthetic
 * non-secret fixture.
 */

const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\claude-1000-inbox-fixture";
const DAEMON_TOKEN = "fixture+hk/token=not-a-secret";
const POSIX_SOCKET = "/tmp/claude-1000/messaging-fixture.sock";
const WINDOWS_ATTACHMENT_FIELD = "claude_windows_daemon_announcement";
const POSIX_ATTACHMENT_FIELD = "claude_inbox_announcement";

/** The two provider environment names a daemon announcement may come from. */
function inboxEnv(endpoint?: string, hookToken?: string): NodeJS.ProcessEnv {
  return {
    ...(endpoint === undefined ? {} : { [CLAUDE_INBOX_SOCKET_ENV]: endpoint }),
    ...(hookToken === undefined ? {} : { [CLAUDE_INBOX_TOKEN_ENV]: hookToken }),
  };
}

function wireFrame(wire: string): Record<string, unknown> | undefined {
  return wire === "" ? undefined : JSON.parse(wire) as Record<string, unknown>;
}

/**
 * One argv-marked Windows attempt over the same fake dial as every other case
 * here: the locator, the Windows launch, a usable route, and whatever
 * environment and stdin document the case is about. `route: null` is the closed
 * way to say the canonical reader returns nothing at all.
 */
async function windowsArgvAttempt(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinValue?: unknown;
  readonly route?: NativeClaudeAttachRoute | null;
} = {}) {
  dialed.length = 0;
  const outcome = await runNativeHookRelay({
    env: { ...(options.env ?? {}) },
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    stdin: relayInput(options.stdinValue ?? SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader(
      options.route === null ? undefined : options.route ?? { generation: FRESH_GENERATION, hook: FRESH },
    ),
  });
  const wire = dialed[0]?.lines.join("") ?? "";
  return { outcome, wire, frame: wireFrame(wire) };
}

test("#911 an argv-marked Windows root SessionStart attaches the announced daemon inbox to its own authenticated frame", async () => {
  const { outcome, wire, frame } = await windowsArgvAttempt({ env: inboxEnv(DAEMON_ENDPOINT, DAEMON_TOKEN) });
  assert.equal(outcome.status, "accepted");
  assert.equal(outcome.delivered, "event");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath],
    "the route's broker stays the only endpoint dialed");
  assert.equal(frame?.type, "native_hook_event");
  assert.equal(frame?.session_id, ROOT_SESSION_ID, "the attachment is bound to this frame's own session and never repeats it");
  assert.deepEqual(frame?.[WINDOWS_ATTACHMENT_FIELD], { endpoint: DAEMON_ENDPOINT, hook_token: DAEMON_TOKEN });
  assert.equal(frame?.[POSIX_ATTACHMENT_FIELD], undefined, "one frame never carries both attachment families");
  assert.ok(wire.includes(FRESH.token) && wire.includes(FRESH.generation) && wire.includes(FRESH.instanceId));
  assert.equal(wire.includes(OBSOLETE_TOKEN), false, "the obsolete inline credential stays off the wire");
  assert.equal(wire.includes(ROUTE_PATH) || wire.includes(WINDOWS_ROUTE_PATH), false, "no marker path ever reaches the wire");
  // The landed decoder and broker lane admit exactly this shape, and read it only
  // through the Windows accessor: the #682 accessor stays empty for it, and the
  // attachment never reaches the rebuilt frame or the callback event.
  const decoded = decodeNativeHookFrame(wire);
  assert.equal(decoded?.kind, "event", "the attached frame is a valid authenticated event frame");
  assert.deepEqual(readNativeHookWindowsClaudeDaemonAttachment(decoded!), { endpoint: DAEMON_ENDPOINT, hook_token: DAEMON_TOKEN });
  assert.equal(readNativeHookClaudeInboxAttachment(decoded!), undefined, "the POSIX accessor cannot read a Windows attachment");
  if (decoded?.kind === "event") {
    assert.equal((decoded.frame as unknown as Record<string, unknown>)[WINDOWS_ATTACHMENT_FIELD], undefined,
      "the rebuilt frame never carries the attachment");
    assert.equal((decoded.event as unknown as Record<string, unknown>)[WINDOWS_ATTACHMENT_FIELD], undefined,
      "nor does the callback event a host receives");
  }
});

test("#911 nothing but a genuine announced Windows root SessionStart attaches, and the ordinary event always survives", async () => {
  const cases: readonly {
    readonly label: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdinValue?: unknown;
    /**
     * A valid #682 POSIX announcement is never a Windows daemon inbox, but it is
     * not refused either: the stock POSIX selection runs first, on its own
     * platform rule (the host's process platform, not this attempt's), so on a
     * provable POSIX host it attaches through the separate POSIX family.
     */
    readonly posixFallback?: { readonly socket_path: string; readonly hook_token: string };
  }[] = [
    { label: "no announcement in the environment" },
    { label: "only the endpoint", env: inboxEnv(DAEMON_ENDPOINT) },
    { label: "only the token", env: inboxEnv(undefined, DAEMON_TOKEN) },
    {
      label: "a POSIX socket address",
      env: inboxEnv(POSIX_SOCKET, DAEMON_TOKEN),
      posixFallback: { socket_path: POSIX_SOCKET, hook_token: DAEMON_TOKEN },
    },
    { label: "an empty pipe segment", env: inboxEnv("\\\\.\\pipe\\LOCAL\\", DAEMON_TOKEN) },
    { label: "a trailing dot segment", env: inboxEnv("\\\\.\\pipe\\LOCAL\\fixture.", DAEMON_TOKEN) },
    { label: "a nested pipe segment", env: inboxEnv("\\\\.\\pipe\\LOCAL\\a\\b", DAEMON_TOKEN) },
    { label: "the wrong-case prefix", env: inboxEnv("\\\\.\\PIPE\\LOCAL\\fixture", DAEMON_TOKEN) },
    { label: "a token below the bound", env: inboxEnv(DAEMON_ENDPOINT, "short") },
    { label: "a token outside the alphabet", env: inboxEnv(DAEMON_ENDPOINT, "bad token!") },
    // A valid announcement the composition's own scope still refuses: a subagent
    // is not a root, and every other event kind is not a SessionStart.
    {
      label: "a subagent SessionStart",
      env: inboxEnv(DAEMON_ENDPOINT, DAEMON_TOKEN),
      stdinValue: { ...SESSION_START, agent_id: "agent-fixture-1", agent_type: "worker" },
    },
    {
      label: "a non-SessionStart event",
      env: inboxEnv(DAEMON_ENDPOINT, DAEMON_TOKEN),
      stdinValue: { hook_event_name: "PreToolUse", session_id: ROOT_SESSION_ID, tool_name: "bash", tool_use_id: "toolu-fixture" },
    },
    // Provider stdin is never a credential source: a forged attachment field is
    // one of the arbitrary hook fields the selection already drops.
    {
      label: "a forged stdin announcement",
      stdinValue: { ...SESSION_START, [WINDOWS_ATTACHMENT_FIELD]: { endpoint: DAEMON_ENDPOINT, hook_token: DAEMON_TOKEN } },
    },
  ];
  for (const caseOf of cases) {
    const { outcome, wire, frame } = await windowsArgvAttempt({ env: caseOf.env, stdinValue: caseOf.stdinValue });
    assert.equal(outcome.status, "accepted", `${caseOf.label}: the ordinary event is still delivered`);
    assert.equal(outcome.delivered, "event", caseOf.label);
    assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath], caseOf.label);
    assert.equal(frame?.[WINDOWS_ATTACHMENT_FIELD], undefined, `${caseOf.label}: no Windows daemon inbox attached`);
    if (caseOf.posixFallback !== undefined && CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(process.platform)) {
      // Exactly the #682 stock attachment, never a Windows field beside it, and
      // the Windows daemon endpoint never reaches the wire.
      assert.deepEqual(frame?.[POSIX_ATTACHMENT_FIELD], caseOf.posixFallback, `${caseOf.label}: the stock POSIX path attaches`);
      assert.equal(wire.includes(DAEMON_ENDPOINT), false, `${caseOf.label}: no Windows endpoint on the wire`);
      continue;
    }
    assert.equal(frame?.[POSIX_ATTACHMENT_FIELD], undefined, `${caseOf.label}: no POSIX substitution either`);
    // A refused announcement never reaches the wire in any form, and a forged
    // stdin value never becomes one.
    const refused = new Set<string | undefined>([
      caseOf.env?.[CLAUDE_INBOX_SOCKET_ENV],
      caseOf.env?.[CLAUDE_INBOX_TOKEN_ENV],
      DAEMON_ENDPOINT,
      DAEMON_TOKEN,
    ]);
    for (const value of refused) {
      if (value === undefined) continue;
      assert.equal(wire.includes(value), false, `${caseOf.label}: a refused value stays off the wire`);
    }
  }
});

test("#911 an unmarked, inline, environment-marked, Codex, or statusLine attempt never announces a Windows daemon inbox", async () => {
  const announced = inboxEnv(DAEMON_ENDPOINT, DAEMON_TOKEN);

  // The unmarked inline lane, on a Windows launch: exactly the pre-#912 child,
  // announcement present and nothing attached.
  dialed.length = 0;
  const inline = await runNativeHookRelay({
    env: { ...envWith(OBSOLETE, undefined), ...announced },
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(inline.status, "accepted");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [OBSOLETE.socketPath]);
  assert.equal(wireFrame(dialed[0]!.lines.join(""))?.[WINDOWS_ATTACHMENT_FIELD], undefined,
    "an unmarked launch has no route to announce through");
  assert.equal(dialed[0]!.lines.join("").includes(DAEMON_TOKEN), false);

  // The per-launch environment marker: same route read, same Windows launch, and
  // still nothing attached — the daemon announcement is the locator's channel.
  dialed.length = 0;
  const environmentMarked = await runNativeHookRelay({
    env: { ...envWith(OBSOLETE, ROUTE_PATH), ...announced },
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(environmentMarked.status, "accepted");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
  assert.equal(wireFrame(dialed[0]!.lines.join(""))?.[WINDOWS_ATTACHMENT_FIELD], undefined,
    "the environment marker keeps exactly the shape it had before this attachment");
  assert.equal(dialed[0]!.lines.join("").includes(DAEMON_TOKEN), false);

  // A locator whose route produced no usable bootstrap delivers nothing at all:
  // an announcement in reach is never a fallback credential or a partial frame.
  for (const route of [null, { generation: OBSOLETE_GENERATION, hook: FRESH } satisfies NativeClaudeAttachRoute]) {
    dialed.length = 0;
    const failed = await windowsArgvAttempt({ env: announced, route });
    assert.deepEqual(failed.outcome, { status: "unconfigured" },
      route === null ? "unreadable route" : `route generation ${route.generation}`);
    assert.deepEqual(dialed, [], "nothing is dialed, with or without an announcement in reach");
  }

  // A non-Claude backend never reaches the Claude-only announcement.
  dialed.length = 0;
  const codex = await runNativeHookRelay({
    env: { ...envWith({ ...OBSOLETE, backend: "codex" } as NativeHookBootstrap, undefined), ...announced },
    platform: "win32",
    stdin: relayInput({ hook_event_name: "SessionStart", session_id: "s-1", source: "startup" }),
    connect: fakeConnect(),
    readClaudeAttachRoute: countingReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(codex.status, "accepted");
  assert.equal(wireFrame(dialed[0]!.lines.join(""))?.[WINDOWS_ATTACHMENT_FIELD], undefined,
    "the Codex lane has no Claude daemon announcement");

  // The statusLine role is a display-only lane, never a root SessionStart.
  dialed.length = 0;
  const statusLine = await runNativeHookRelay({
    env: announced,
    argv: argvLocator(WINDOWS_ROUTE_PATH, true),
    platform: "win32",
    stdin: relayInput(STATUS_LINE),
    connect: fakeConnect(),
    claudeStatusLine: true,
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(statusLine.status, "accepted");
  assert.equal(statusLine.delivered, "claude-status-line");
  const statusLineWire = dialed[0]!.lines.join("");
  assert.equal(wireFrame(statusLineWire)?.type, "claude_status_line");
  assert.equal(wireFrame(statusLineWire)?.[WINDOWS_ATTACHMENT_FIELD], undefined,
    "a statusLine frame is not a root SessionStart");
  assert.equal(statusLineWire.includes(DAEMON_TOKEN), false);
});

test("#911 a Windows daemon attachment that does not fit the unchanged bound is dropped, never the event it rode on", async () => {
  // The largest token the Windows rule accepts is enough on its own to overflow
  // the frame bound, which is exactly the case the attachment must lose.
  const oversizedToken = "a".repeat(WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS);
  const { outcome, wire, frame } = await windowsArgvAttempt({ env: inboxEnv(DAEMON_ENDPOINT, oversizedToken) });
  assert.equal(outcome.status, "accepted");
  assert.equal(outcome.delivered, "event", "the ordinary event is what survives");
  assert.equal(frame?.[WINDOWS_ATTACHMENT_FIELD], undefined, "the attachment is the optional part of the frame");
  assert.equal(frame?.session_id, ROOT_SESSION_ID, "and it is dropped whole, not truncated");
  assert.equal(wire.includes(oversizedToken), false, "a refused attachment never reaches the wire either");
  assert.ok(Buffer.byteLength(wire, "utf8") <= MAX_NATIVE_HOOK_FRAME_BYTES, "the unchanged frame bound held");
});

test("#911 a near-limit Windows attachment is dropped before the ordinary event's ordering stamp is touched", async () => {
  // A route that carries its own ordering flag stamps this Windows attempt's
  // root SessionStart, so the fallback order is observable: a stamp-stripping
  // retry would send the announcement and silently cost the host its staleness
  // evidence for this edge.
  const stampedRoute: NativeClaudeAttachRoute = {
    generation: FRESH_GENERATION,
    hook: { ...FRESH, claudeStatusLineOrdering: true } as NativeHookBootstrap,
  };
  // The two shapes this attempt can send with no attachment, measured from the
  // relay itself, so the fixture lands inside the one byte window that matters.
  const stampedWire = (await windowsArgvAttempt({ route: stampedRoute })).wire;
  const unstampedWire = (await windowsArgvAttempt({})).wire;
  assert.ok(stampedWire.includes('"relayStartedAtMs"'), "the route's own ordering flag stamps this Windows event");
  assert.equal(unstampedWire.includes('"relayStartedAtMs"'), false);
  const attachmentMemberBytes = (tokenChars: number): number => Buffer.byteLength(JSON.stringify({
    [WINDOWS_ATTACHMENT_FIELD]: { endpoint: DAEMON_ENDPOINT, hook_token: "a".repeat(tokenChars) },
  }), "utf8") - 2; // the member itself, without the wrapping braces
  const attachedBytes = (baseWire: string, tokenChars: number): number =>
    Buffer.byteLength(baseWire, "utf8") + 1 + attachmentMemberBytes(tokenChars);
  const tokenChars = MAX_NATIVE_HOOK_FRAME_BYTES
    - Buffer.byteLength(stampedWire, "utf8") - 1 - attachmentMemberBytes(0) + 1;
  assert.ok(tokenChars >= 8 && tokenChars <= WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS,
    `the fixture stays a valid announced token (${tokenChars} characters)`);
  assert.ok(attachedBytes(stampedWire, tokenChars) > MAX_NATIVE_HOOK_FRAME_BYTES,
    "the stamped event plus this announcement cannot fit");
  assert.ok(attachedBytes(unstampedWire, tokenChars) <= MAX_NATIVE_HOOK_FRAME_BYTES,
    "the same announcement would have fit only if the stamp were removed first");

  const announced = inboxEnv(DAEMON_ENDPOINT, "a".repeat(tokenChars));
  const { outcome, wire, frame } = await windowsArgvAttempt({ env: announced, route: stampedRoute });
  assert.equal(outcome.status, "accepted");
  assert.equal(outcome.delivered, "event");
  assert.equal(frame?.[WINDOWS_ATTACHMENT_FIELD], undefined, "the optional announcement is what is dropped");
  assert.ok(wire.includes('"relayStartedAtMs"'), "the ordinary event keeps its ordering stamp");
  assert.equal(frame?.session_id, ROOT_SESSION_ID, "and the event itself is intact");
  assert.ok(Buffer.byteLength(wire, "utf8") <= MAX_NATIVE_HOOK_FRAME_BYTES);

  // The same announcement on the same-sized unstamped event does attach, which
  // is exactly the send the stamp-stripping fallback would have made here.
  const unstamped = await windowsArgvAttempt({ env: announced });
  assert.deepEqual(unstamped.frame?.[WINDOWS_ATTACHMENT_FIELD],
    { endpoint: DAEMON_ENDPOINT, hook_token: "a".repeat(tokenChars) },
    "the window is real: only the unstamped frame had room for this attachment");
});

test("#911 the #682 POSIX attachment keeps its own selection, and one frame never carries both families", async () => {
  // An environment-marked route with POSIX announcement values: the #682 lane
  // exactly as it was, and never a Windows daemon field beside it.
  dialed.length = 0;
  const outcome = await runNativeHookRelay({
    env: { ...envWith(OBSOLETE, ROUTE_PATH), ...inboxEnv(POSIX_SOCKET, DAEMON_TOKEN) },
    platform: "linux",
    stdin: relayInput(SESSION_START),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.equal(outcome.status, "accepted");
  const frame = wireFrame(dialed[0]!.lines.join(""))!;
  assert.equal(frame[WINDOWS_ATTACHMENT_FIELD], undefined, "a POSIX-marked route never attaches a Windows daemon inbox");
  const posixAttached = frame[POSIX_ATTACHMENT_FIELD] !== undefined;
  assert.equal(posixAttached, CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(process.platform),
    "the #682 attachment still follows its own platform rule, unchanged by this composition");
  if (posixAttached) {
    assert.deepEqual(frame[POSIX_ATTACHMENT_FIELD], { socket_path: POSIX_SOCKET, hook_token: DAEMON_TOKEN });
  }
});

test("#911 the announced inbox never surfaces in an outcome", async () => {
  const outcome = await runNativeHookRelay({
    env: { ...envWith(OBSOLETE, undefined), ...inboxEnv(DAEMON_ENDPOINT, DAEMON_TOKEN) },
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    stdin: relayInput(SESSION_START),
    connect: () => {
      throw new Error("fixture dial failure");
    },
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, hook: FRESH }),
  });
  assert.deepEqual(outcome, { status: "unreachable", delivered: "event" });
  const rendered = JSON.stringify(outcome);
  for (const secret of [DAEMON_ENDPOINT, DAEMON_TOKEN, WINDOWS_ROUTE_PATH, ROUTE_PATH, FRESH_TOKEN, OBSOLETE_TOKEN]) {
    assert.equal(rendered.includes(secret), false, `outcome ${rendered} must not carry ${secret}`);
  }
});
