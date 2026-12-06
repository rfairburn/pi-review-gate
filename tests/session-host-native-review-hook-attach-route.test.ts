/**
 * #912 focused tests: the BLOCKING review hook's side of the durable Claude
 * attach route.
 *
 * After a host restart, a surviving Claude background job still runs the review
 * command the previous host installed, and its inline review bootstrap names a
 * broker endpoint and token that died with that host. These tests drive the
 * exported relay runner directly — a fake local dial plus an injected canonical
 * route reader, never a real broker, provider, or filesystem route — and pin
 * what the provider sees:
 *
 *   - no marker is exactly the pre-#912 inline lane;
 *   - a marked route authenticates ONLY with the current host's fresh review
 *     bootstrap, for the held verdict request and for the Claude tool-observation
 *     lane alike;
 *   - a marked route that is missing, unreadable, expired, malformed, or that
 *     carries no `review` credential is exactly `unconfigured`: the standard
 *     "this turn was not reviewed" notice, never an allow, never a block, and
 *     never the obsolete credential;
 *   - the Codex lane never consults the route;
 *   - the marker's path and every token never reach the provider's stdout.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import test, { afterEach } from "node:test";

import {
  NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV,
  NATIVE_REVIEW_TOOL_OBSERVATION_ACK,
  type NativeReviewBootstrap,
} from "../src/session-host/native-review-hook-protocol";
import {
  CLAUDE_ATTACH_ROUTE_ENV,
  CLAUDE_ATTACH_ROUTE_ARG,
  nativeReviewUnavailableMessage,
  runNativeReviewHookRelay,
  selectNativeReviewHookRelayArgvRoute,
  type NativeClaudeAttachRoute,
  type NativeReviewHookRelayOptions,
  type ReadClaudeAttachRoute,
} from "../src/session-host/native-review-hook-relay";

const OBSOLETE_GENERATION = "11111111-1111-4111-8111-111111111111";
const FRESH_GENERATION = "22222222-2222-4222-8222-222222222222";
const OBSOLETE_INSTANCE = "33333333-3333-4333-8333-333333333333";
const FRESH_INSTANCE = "44444444-4444-4444-8444-444444444444";
const OBSOLETE_TOKEN = "a".repeat(64);
const FRESH_TOKEN = "b".repeat(64);

/** The previous host's review bootstrap: a dead broker, still in the environment. */
const OBSOLETE: NativeReviewBootstrap = {
  version: 1,
  socketPath: "/prg-obsolete-host/broker.sock",
  generation: OBSOLETE_GENERATION,
  instanceId: OBSOLETE_INSTANCE,
  backend: "claude",
  token: OBSOLETE_TOKEN,
};

/** The current host's review bootstrap, as the durable route carries it. */
const FRESH: NativeReviewBootstrap = {
  version: 1,
  socketPath: "/prg-current-host/broker.sock",
  generation: FRESH_GENERATION,
  instanceId: FRESH_INSTANCE,
  backend: "claude",
  token: FRESH_TOKEN,
};

/** A route pointer is a path only; nothing in these tests ever opens it. */
const ROUTE_PATH = "/prg-state/attach-route.json";

const ALLOW = Buffer.from('{"version":1,"type":"native_review_response","action":"allow"}\n', "utf8");
const TOOL_ACK = Buffer.from(NATIVE_REVIEW_TOOL_OBSERVATION_ACK, "utf8");

interface Dialed {
  readonly socketPath: string;
  readonly lines: string[];
}

const dialed: Dialed[] = [];
const sockets = new Set<net.Socket>();
const children = new Set<ReturnType<typeof spawn>>();
const childRoots = new Set<string>();

/** A genuine compiled relay entrypoint, spawned as its own short-lived child. */
const compiledReviewRelay = path.join(__dirname, "..", "src", "session-host", "native-review-hook-relay.js");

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
    child.stdin.end(Buffer.from(JSON.stringify(STOP_INPUT), "utf8"));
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

/** A dial that records the endpoint and every byte written, then answers. */
function fakeConnect(answer: Buffer = ALLOW): (socketPath: string) => net.Socket {
  return (socketPath: string) => {
    const socket = new net.Socket();
    const entry: Dialed = { socketPath, lines: [] };
    dialed.push(entry);
    sockets.add(socket);
    socket.write = ((chunk: unknown): boolean => {
      entry.lines.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      setImmediate(() => socket.emit("data", answer));
      return true;
    }) as typeof socket.write;
    setImmediate(() => socket.emit("connect"));
    return socket;
  };
}

class CapturingStdout {
  text = "";
  write(chunk: string | Uint8Array): boolean {
    this.text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }
}

function relayStdin(value: unknown): Readable {
  return Readable.from([Buffer.from(JSON.stringify(value), "utf8")]);
}

const STOP_INPUT = {
  hook_event_name: "Stop",
  session_id: "session-root",
  turn_id: "turn-7",
  stop_hook_active: false,
  last_assistant_message: "I finished the change.",
  cwd: "/workspace/project",
  // Never selected, never framed, never printed.
  prompt: "SECRET PROMPT",
  transcript_path: "/secret/transcript.jsonl",
};

const POST_TOOL_USE = {
  hook_event_name: "PostToolUse",
  session_id: "root-session",
  prompt_id: "prompt_One-2",
  tool_use_id: "toolu_exact",
  tool_name: "Bash",
  tool_input: { command: "npm run check:static" },
  tool_response: { stdout: "checks passed", stderr: "" },
  transcript_path: "/secret/transcript.jsonl",
};

function envWith(inline: NativeReviewBootstrap | undefined, routePath: string | undefined): NodeJS.ProcessEnv {
  return {
    ...(inline === undefined ? {} : { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: JSON.stringify(inline) }),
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

const notice = (reason: string): string => `${JSON.stringify({ systemMessage: nativeReviewUnavailableMessage(reason as never) })}\n`;

/** Runs the relay with a captured stdout and returns the provider-visible text. */
async function run(
  options: Omit<NativeReviewHookRelayOptions, "stdout" | "event" | "stdin"> & {
    readonly event?: string;
    readonly stdin?: NodeJS.ReadableStream;
  },
): Promise<{ outcome: Awaited<ReturnType<typeof runNativeReviewHookRelay>>; stdout: CapturingStdout }> {
  const stdout = new CapturingStdout();
  const outcome = await runNativeReviewHookRelay({
    stdin: relayStdin(STOP_INPUT),
    event: "Stop",
    watchdog: { pollMs: 0, deadlineMs: 0 },
    ...options,
    stdout: stdout as unknown as Writable,
  });
  return { outcome, stdout };
}

test("no route marker is exactly the pre-#912 inline lane", async () => {
  const reader = countingReader({ review: FRESH });
  const { outcome, stdout } = await run({
    env: envWith(OBSOLETE, undefined),
    connect: fakeConnect(),
    readClaudeAttachRoute: reader,
  });
  assert.deepEqual(outcome, { status: "allow" });
  assert.equal(stdout.text, "");
  assert.equal(reader.calls, 0, "an unmarked hook never consults a route");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [OBSOLETE.socketPath]);
  assert.ok(dialed[0]!.lines.join("").includes(OBSOLETE_TOKEN));
});

test("a marked route authenticates the held request with the fresh review bootstrap only", async () => {
  const seen: string[] = [];
  const { outcome, stdout } = await run({
    // BOTH markers: the long-lived provider still carries the dead host's value.
    env: envWith(OBSOLETE, ROUTE_PATH),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, review: FRESH }, (path) => seen.push(path)),
  });
  assert.deepEqual(outcome, { status: "allow" });
  assert.equal(stdout.text, "", "a genuine allow from the current host stays silent");
  assert.deepEqual(seen, [ROUTE_PATH], "the reader gets exactly the marker's path, once");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath],
    "the current host's endpoint is the only one dialed");
  const raw = dialed[0]!.lines.join("");
  assert.ok(raw.includes(FRESH_TOKEN) && raw.includes(FRESH_GENERATION) && raw.includes(FRESH_INSTANCE),
    "the request authenticates with the route's credential");
  assert.equal(raw.includes(OBSOLETE_TOKEN), false, "the obsolete token never reaches the wire");
  assert.equal(raw.includes(OBSOLETE_GENERATION), false);
  assert.equal(raw.includes(ROUTE_PATH), false, "the route path never reaches the wire");
});

test("a marked route with no canonical reader wired is the standard not-reviewed notice", async () => {
  const { outcome, stdout } = await run({ env: envWith(OBSOLETE, ROUTE_PATH), connect: fakeConnect() });
  assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" });
  assert.equal(stdout.text, notice("unconfigured"));
  assert.equal(stdout.text.includes('"decision"'), false, "an unusable route never becomes a decision");
  assert.equal(stdout.text.includes(OBSOLETE_TOKEN), false);
  assert.equal(stdout.text.includes(ROUTE_PATH), false);
  assert.equal(dialed.length, 0, "no endpoint is dialed, fresh or obsolete");
});

test("an unusable marker value never reaches the canonical reader", async () => {
  const markers = ["", " ", "relative/attach-route.json", `.${ROUTE_PATH}`, `${ROUTE_PATH}\n`, `\0${ROUTE_PATH}`, "x".repeat(8192)];
  for (const marker of markers) {
    const reader = countingReader({ review: FRESH });
    const { outcome, stdout } = await run({
      env: envWith(OBSOLETE, marker),
      connect: fakeConnect(),
      readClaudeAttachRoute: reader,
    });
    assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" }, JSON.stringify(marker));
    assert.equal(stdout.text, notice("unconfigured"), JSON.stringify(marker));
    assert.equal(reader.calls, 0, `${JSON.stringify(marker)}: never handed to the reader`);
    assert.equal(dialed.length, 0, `${JSON.stringify(marker)}: nothing is dialed`);
  }
});

/**
 * #912: the argv channel. A hosted Windows provider fork reproduces the command
 * this host generated for the review hook but drops the host's per-launch
 * environment, so the pointer has to arrive after the provider event name in
 * argv — and a pointer that cannot be trusted has to end this in the standard
 * not-reviewed notice, never in the previous host generation's credential.
 *
 * The channel is Windows-only and closed: the pointer is validated by the same
 * carrier rule the host applied, so these cases use the store's own Windows seed
 * spelling and an explicit Windows launch, while every legacy case above keeps
 * `ROUTE_PATH` and the environment marker it has always used. None of this needs
 * a Windows runner: the broker dial is faked and the platform is an option.
 */
const WINDOWS_ROUTE_PATH = "C:\\state\\native-claude-attach-route\\0123456789abcdef0123456789abcdef.seed.json";

function argvLocator(routePath?: string): string[] {
  return routePath === undefined ? ["Stop"] : ["Stop", CLAUDE_ATTACH_ROUTE_ARG, routePath];
}

test("#912 an argv locator authenticates the held request with the route's fresh bootstrap only", async () => {
  const seen: string[] = [];
  const { outcome, stdout } = await run({
    // The fork's whole environment: nothing this host marked.
    env: {},
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, review: FRESH }, (routePath) => seen.push(routePath)),
  });
  assert.deepEqual(outcome, { status: "allow" });
  assert.equal(stdout.text, "");
  assert.deepEqual(seen, [WINDOWS_ROUTE_PATH], "the pointer is read exactly as the host wrote it");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
  assert.ok(dialed[0]!.lines.join("").includes(FRESH.token), "the current host's route credential authenticates the review");
});

test("#912 every marked-but-unclosed invocation is the not-reviewed notice, whatever else the child carries", async () => {
  const codexInline: NativeReviewBootstrap = { ...OBSOLETE, backend: "codex" };
  const broken: Array<{ label: string; argv: string[]; platform?: NodeJS.Platform }> = [
    { label: "no operand", argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG] },
    { label: "an empty operand", argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, ""] },
    { label: "an operand that is another flag", argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, CLAUDE_ATTACH_ROUTE_ARG] },
    { label: "two pointers", argv: ["Stop", CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH, CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH] },
    { label: "the `--flag=value` spelling", argv: [`${CLAUDE_ATTACH_ROUTE_ARG}=${WINDOWS_ROUTE_PATH}`] },
    // A marker that is not in the slot this host generated: the pointer is here,
    // but the command line is not this command, so nothing is inferred from it.
    { label: "a misplaced marker", argv: [CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH, "Stop"] },
    { label: "an extra token", argv: [...argvLocator(WINDOWS_ROUTE_PATH), "surprise"] },
    // A tool-observation event is a legitimate first token; an unknown one is not.
    { label: "an unknown event name", argv: ["NotAnEvent", CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH] },
    // Not a Windows launch, or not a Windows pointer: this channel exists for the
    // Windows fork and nowhere else.
    { label: "a POSIX launch", argv: argvLocator(WINDOWS_ROUTE_PATH), platform: "linux" },
    { label: "a POSIX pointer", argv: argvLocator(ROUTE_PATH) },
    // The route sibling rather than the seed.
    { label: "the route sibling", argv: argvLocator(WINDOWS_ROUTE_PATH.replace(".seed.json", ".json")) },
  ];
  for (const caseOf of broken) {
    for (const inline of [undefined, OBSOLETE, codexInline]) {
      dialed.length = 0;
      const reader = countingReader({ review: FRESH });
      const { outcome, stdout } = await run({
        // A legacy Codex inline bootstrap is the case that matters most: this
        // child has a working-looking credential within reach, and a broken argv
        // marker must still stop it instead of letting the old shortcut answer.
        env: envWith(inline, undefined),
        argv: caseOf.argv,
        platform: caseOf.platform ?? "win32",
        connect: fakeConnect(),
        readClaudeAttachRoute: reader,
      });
      const label = `${caseOf.label} with ${inline === undefined ? "no" : inline.backend} inline`;
      assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" }, label);
      assert.equal(stdout.text, notice("unconfigured"), label);
      assert.equal(reader.calls, 0, `${label}: no pointer is guessed at`);
      assert.deepEqual(dialed, [], `${label}: nothing is dialed, fresh or obsolete`);
      assert.equal(stdout.text.includes(OBSOLETE_TOKEN), false, `${label}: no credential surfaces`);
    }
  }
  // Two channels, one well-formed pointer each: a conflict, refused the same way.
  dialed.length = 0;
  const conflicted = await run({
    env: envWith(OBSOLETE, ROUTE_PATH),
    argv: argvLocator(WINDOWS_ROUTE_PATH),
    platform: "win32",
    connect: fakeConnect(),
    readClaudeAttachRoute: countingReader({ review: FRESH }),
  });
  assert.deepEqual(conflicted.outcome, { status: "unavailable", reason: "unconfigured" }, "two pointers for one launch is a conflict");
  assert.deepEqual(dialed, []);
  // The child's own parser agrees with the relay on every one of these shapes.
  assert.deepEqual(selectNativeReviewHookRelayArgvRoute(argvLocator(WINDOWS_ROUTE_PATH)), { kind: "path", path: WINDOWS_ROUTE_PATH });
  assert.deepEqual(selectNativeReviewHookRelayArgvRoute(["Stop"]), { kind: "absent" });
  assert.deepEqual(selectNativeReviewHookRelayArgvRoute(["Stop", CLAUDE_ATTACH_ROUTE_ARG]), { kind: "invalid" });
  assert.deepEqual(selectNativeReviewHookRelayArgvRoute([CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH, "Stop"]), { kind: "invalid" });
  assert.deepEqual(selectNativeReviewHookRelayArgvRoute([`${CLAUDE_ATTACH_ROUTE_ARG}=${WINDOWS_ROUTE_PATH}`]), { kind: "invalid" });
  // A PostToolUse event is this lane's other legitimate first token.
  assert.deepEqual(selectNativeReviewHookRelayArgvRoute(["PostToolUse", CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_PATH]),
    { kind: "path", path: WINDOWS_ROUTE_PATH });
});

test("a missing, unreadable, or malformed route never synthesizes review authority", async () => {
  const malformed: readonly (NativeClaudeAttachRoute | undefined)[] = [
    undefined,
    {},
    { review: undefined },
    // A full shared route that carries only the observer credential: the review
    // lane takes nothing from it and never decides the turn.
    { hook: FRESH } as unknown as NativeClaudeAttachRoute,
    { review: {} as unknown as NativeReviewBootstrap },
    { review: { ...FRESH, token: "not-a-token" } },
    { review: { ...FRESH, instanceId: "" } },
    { review: { ...FRESH, socketPath: "relative/broker.sock" } },
    { review: { ...FRESH, version: 2 as unknown as 1 } },
    { review: { ...FRESH, extra: 1 } as unknown as NativeReviewBootstrap },
    { review: { ...FRESH, backend: "codex" } },
    { review: null as unknown as NativeReviewBootstrap },
    { review: ROUTE_PATH as unknown as NativeReviewBootstrap },
  ];
  for (const route of malformed) {
    const label = route === undefined ? "undefined" : JSON.stringify(route);
    const { outcome, stdout } = await run({
      env: envWith(OBSOLETE, ROUTE_PATH),
      connect: fakeConnect(),
      readClaudeAttachRoute: routeReader(route),
    });
    assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" }, label);
    assert.equal(stdout.text, notice("unconfigured"), label);
    assert.equal(stdout.text.includes('"decision"'), false, `${label}: no fabricated allow or block`);
    assert.equal(dialed.length, 0, `${label}: no dial at all`);
  }
});

test("a route whose declared host generation disagrees with its own credential is refused", async () => {
  for (const generation of [OBSOLETE_GENERATION, `${FRESH_GENERATION}0`, "", 7 as unknown as string]) {
    const { outcome } = await run({
      env: envWith(OBSOLETE, ROUTE_PATH),
      connect: fakeConnect(),
      readClaudeAttachRoute: routeReader({ generation, review: FRESH }),
    });
    assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" }, String(generation));
    assert.equal(dialed.length, 0);
  }
  // The declared generation is optional: the credential's own is authoritative.
  const bare = await run({
    env: envWith(OBSOLETE, ROUTE_PATH),
    connect: fakeConnect(),
    readClaudeAttachRoute: routeReader({ review: FRESH }),
  });
  assert.deepEqual(bare.outcome, { status: "allow" });
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
});

test("a reader that throws, rejects, or never settles is bounded and decides nothing", async () => {
  const readers: readonly ReadClaudeAttachRoute[] = [
    () => {
      throw new Error("fixture reader throw");
    },
    () => Promise.reject(new Error("fixture reader rejection")),
    () => new Promise<NativeClaudeAttachRoute>(() => undefined),
  ];
  for (const [index, readClaudeAttachRoute] of readers.entries()) {
    const started = Date.now();
    const { outcome, stdout } = await run({
      env: envWith(OBSOLETE, ROUTE_PATH),
      connect: fakeConnect(),
      timeouts: { routeMs: 50 },
      readClaudeAttachRoute,
    });
    assert.deepEqual(outcome, { status: "unavailable", reason: "unconfigured" }, `reader ${index}`);
    assert.equal(stdout.text, notice("unconfigured"), `reader ${index}`);
    assert.equal(dialed.length, 0, `reader ${index}: nothing is dialed`);
    assert.ok(Date.now() - started < 5_000, `reader ${index}: bounded by its own deadline`);
  }
});

test("a route read may be asynchronous and still authenticate the fresh bootstrap", async () => {
  const { outcome } = await run({
    env: envWith(OBSOLETE, ROUTE_PATH),
    connect: fakeConnect(),
    readClaudeAttachRoute: async () => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1);
        timer.unref?.();
      });
      return { generation: FRESH_GENERATION, review: FRESH };
    },
  });
  assert.deepEqual(outcome, { status: "allow" });
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
});

test("the Claude tool-observation lane reports through the route's fresh endpoint", async () => {
  const receipt = await runNativeReviewHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayStdin(POST_TOOL_USE),
    event: "PostToolUse",
    stdout: new CapturingStdout() as unknown as Writable,
    connect: fakeConnect(TOOL_ACK),
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, review: FRESH }),
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  assert.deepEqual(receipt, { status: "observation-acknowledged" });
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [FRESH.socketPath]);
  const raw = dialed[0]!.lines.join("");
  assert.ok(raw.includes(FRESH_TOKEN));
  assert.equal(raw.includes(OBSOLETE_TOKEN), false);

  // An unusable route drops the observation silently, exactly like a missing
  // bootstrap: this lane never reports a failure to the provider.
  dialed.length = 0;
  const dropped = new CapturingStdout();
  const lost = await runNativeReviewHookRelay({
    env: envWith(OBSOLETE, ROUTE_PATH),
    stdin: relayStdin(POST_TOOL_USE),
    event: "PostToolUse",
    stdout: dropped as unknown as Writable,
    connect: fakeConnect(TOOL_ACK),
    readClaudeAttachRoute: routeReader(undefined),
    watchdog: { pollMs: 0, deadlineMs: 0 },
  });
  assert.deepEqual(lost, { status: "unavailable" });
  assert.equal(dropped.text, "", "the tool lane stays silent");
  assert.equal(dialed.length, 0, "the obsolete endpoint is never dialed");
});

test("the Codex lane never consults the Claude route", async () => {
  const codex: NativeReviewBootstrap = { ...OBSOLETE, backend: "codex" };
  const reader = countingReader({ review: FRESH });
  const { outcome } = await run({
    env: envWith(codex, ROUTE_PATH),
    connect: fakeConnect(),
    readClaudeAttachRoute: reader,
  });
  assert.deepEqual(outcome, { status: "allow" });
  assert.equal(reader.calls, 0, "the Claude route is not a Codex channel");
  assert.deepEqual(dialed.map((entry) => entry.socketPath), [codex.socketPath]);
});

test("nothing about the route or its credentials reaches the provider's stdout", async () => {
  const { outcome, stdout } = await run({
    env: envWith(OBSOLETE, ROUTE_PATH),
    connect: () => {
      throw new Error("fixture dial failure");
    },
    readClaudeAttachRoute: routeReader({ generation: FRESH_GENERATION, review: FRESH }),
  });
  assert.deepEqual(outcome, { status: "unavailable", reason: "unreachable" });
  const rendered = `${JSON.stringify(outcome)}${stdout.text}`;
  for (const secret of [ROUTE_PATH, FRESH_TOKEN, OBSOLETE_TOKEN, FRESH.socketPath, OBSOLETE.socketPath]) {
    assert.equal(rendered.includes(secret), false, "the notice names no path, token, or endpoint");
  }
});

/**
 * The route deadline is the only handle this genuine child has. A reader that
 * never settles must still be answered: an early zero exit with no output is
 * indistinguishable, to the provider, from a quiet allow — the one outcome this
 * lane's contract forbids.
 */
test("a standalone hook child with a never-settling route reader still writes the notice", async () => {
  const started = Date.now();
  const { code, stdout, stderr } = await runStandaloneChild(`
const { runNativeReviewHookRelay } = require(process.env.PRG_RELAY_MODULE);
const finish = () => { process.exitCode = 0; };
void runNativeReviewHookRelay({
  stdin: process.stdin,
  stdout: process.stdout,
  event: "Stop",
  readClaudeAttachRoute: () => new Promise(() => undefined),
}).then(finish, finish);
`, {
    ...process.env,
    [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: JSON.stringify(OBSOLETE),
    [CLAUDE_ATTACH_ROUTE_ENV]: ROUTE_PATH,
    PRG_RELAY_MODULE: compiledReviewRelay,
  });
  assert.equal(code, 0, `exit ${code}, stderr ${JSON.stringify(stderr)}`);
  assert.equal(stdout, notice("unconfigured"), "exactly one not-reviewed notice, on the real stdout");
  assert.equal(stdout.includes('"decision"'), false, "never a decision");
  assert.equal(stderr.includes("DIAL"), false, "the obsolete broker endpoint is never dialed");
  assert.equal(stdout.includes(ROUTE_PATH), false);
  assert.equal(stdout.includes(OBSOLETE_TOKEN), false);
  assert.ok(Date.now() - started >= 500, "the attempt ran its own route deadline");
});
