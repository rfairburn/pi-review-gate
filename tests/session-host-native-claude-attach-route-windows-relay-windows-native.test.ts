/**
 * Native Windows proofs for the ordinary local attach-route reader wired into
 * the marked Claude relay entrypoints (#911/#912).
 *
 * Every case runs the SHIPPED compiled entrypoints (or, for the MCP lane, the
 * exported runner with its production default reader) against real NTFS route
 * fixtures published by the route store's own writer under the production
 * policy, and reads them through the ordinary local reader
 * (./native-claude-attach-route-windows-local-read). The only "broker" is a controlled
 * local named pipe owned by the test, which records what it is sent and
 * answers with a fixed acknowledgement or verdict: no live provider, account,
 * credential, or network is involved, and no host or launcher opt-in exists.
 * Every token is a synthetic fixture. Fixtures live under a fresh owned root
 * created private at creation and removed after each case, beneath the first
 * local parent (LOCALAPPDATA, else the temporary directory) where the
 * unmodified store itself proves a fresh protected probe root. Every case skips
 * on other platforms.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-claude-attach-route-windows-relay-windows-native.test.js
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachSeed,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import { CLAUDE_ATTACH_ROUTE_ARG, CLAUDE_ATTACH_ROUTE_ENV, CLAUDE_HOOK_PROVIDER_TIMEOUT_MS } from "../src/session-host/native-hook-relay";
import { NATIVE_HOOK_BOOTSTRAP_ENV } from "../src/session-host/native-hook-protocol";
import { runNativeMcpRelay } from "../src/session-host/native-mcp-relay";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native NTFS relay proof requires a Windows host; a POSIX skip is not Windows evidence" };
const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const OBSOLETE_GENERATION = "11111111-1111-4111-8111-111111111111";
const STATUS_INSTANCE = "22222222-3333-4444-8555-666666666666";
const MCP_INSTANCE = "11111111-2222-4333-8444-555555555555";
const REVIEW_INSTANCE = "33333333-4444-4555-8666-777777777777";
const SECRET_CANARY = "sk-ant-fixture-not-a-real-credential";
const ACK = Buffer.from('{"version":1,"type":"native_hook_ack","accepted":true}\n', "utf8");
const ALLOW = Buffer.from('{"version":1,"type":"native_review_response","action":"allow"}\n', "utf8");
const SESSION_START = { hook_event_name: "SessionStart", session_id: "55555555-5555-4555-8555-555555555555", source: "startup" };
const STOP_INPUT = {
  hook_event_name: "Stop", session_id: "session-root", turn_id: "turn-7", stop_hook_active: false,
  last_assistant_message: "I finished the change.", cwd: "/workspace/project",
};

const compiled = (name: string): string => join(__dirname, "..", "src", "session-host", `${name}.js`);
const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });
const storage = (): NativeClaudeAttachStorageOptions => ({ windowsPermissions: production() });
const ms = (value: number): string => `${Math.round(value)} ms`;
const pipeName = (): string => `\\\\.\\pipe\\prg-st-${randomBytes(16).toString("hex")}`;
const token = (): string => randomBytes(32).toString("hex");

let verifiedParent: string | undefined;

/**
 * Whether the unmodified production store proves a fresh protected state root
 * beneath `parent`: a probe root this test creates private at creation, one
 * read-only store call (`absent` only after the store's complete state-root
 * fence accepted), then removal of exactly that probe root. A definite creator
 * `failed` (nothing was created) rejects only this candidate; an `existing` or
 * `created-unverified` probe path is never adopted or removed (fail closed).
 */
async function storeVerdictBeneath(parent: string): Promise<string> {
  const probe = join(parent, `prg-attach-rl-probe-${randomBytes(6).toString("hex")}`);
  const made = creator.createPrivateStateDirectory(probe);
  if (made.outcome === "failed") return `probe creation failed:${made.reason ?? "?"}`;
  if (made.outcome !== "created-protected") {
    return assert.fail(`probe root ${made.outcome} (${made.reason ?? "?"}): neither adopted nor removed`);
  }
  const stateRoot = join(probe, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome !== "created-protected" && madeState.outcome !== "failed") {
    return assert.fail(`probe state root ${madeState.outcome} (${madeState.reason ?? "?"}): neither adopted nor removed; containing probe left in place`);
  }
  try {
    if (madeState.outcome === "failed") return `probe state root creation failed:${madeState.reason ?? "?"}`;
    const read = await readNativeClaudeAttachSeed(stateRoot, "0123456789abcdef0123456789abcdef", {}, storage());
    return read.status === "absent" ? "absent" : `${read.status}:${"reason" in read ? read.reason : "?"}`;
  } finally {
    // Only the exact directories this probe proved it created, and only while
    // empty: unexpected contents fail the cleanup instead of being deleted.
    if (madeState.outcome === "created-protected") rmdirSync(stateRoot);
    rmdirSync(probe);
    assert.equal(existsSync(probe), false, "the probe root was removed");
  }
}

/**
 * The first local parent beneath which the unmodified store itself proves a
 * fresh protected state root: LOCALAPPDATA, else the temporary directory. The
 * store consults nothing above its own state root, so a candidate is admitted on
 * the store's own verdict alone. No candidate proving is a failure, never a skip.
 */
async function provenParent(): Promise<string> {
  if (verifiedParent !== undefined) return verifiedParent;
  const tried: string[] = [];
  for (const [label, candidate] of [["LOCALAPPDATA", process.env.LOCALAPPDATA], ["temporary directory", tmpdir()]] as const) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    const verdict = await storeVerdictBeneath(canonical);
    tried.push(`${label}: store ${verdict}`);
    if (verdict === "absent") return (verifiedParent = canonical);
  }
  return assert.fail(`the unmodified store proved a protected root beneath neither LOCALAPPDATA nor the temporary directory (${tried.join("; ")})`);
}

/** A fresh private state root beneath a proven parent, removed after the case. */
async function ownedStateRoot(t: { after(fn: () => void | Promise<void>): void; diagnostic(message: string): void }): Promise<string> {
  const root = join(await provenParent(), `prg-attach-rl-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  // The nested state root is proven before any recursive teardown exists: a
  // definite failure created nothing, so only the empty owned root is removed;
  // an existing or unverified object leaves the tree untouched.
  const stateRoot = join(root, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome === "failed") rmdirSync(root);
  assert.equal(madeState.outcome, "created-protected",
    `fixture state root ${madeState.outcome} (${madeState.reason ?? "?"}); no recursive cleanup of ${root}`);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "the owned root was removed");
    t.diagnostic("owned fixture root removed");
  });
  return stateRoot;
}

/** Grant a broad principal a right on one of this test's own objects. */
function broaden(target: string, grant: string): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  execFileSync(join(systemRoot, "System32", "icacls.exe"), [target, "/grant", `*S-1-5-11:${grant}`],
    { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

/**
 * A fresh private state root beneath this test's own Modify-granting operator
 * parent (created and broadened by this test, never a real operator directory).
 * Teardown is gated on what this test actually proved it created: recursive
 * removal only after `created-protected`, nonrecursive removal of the known
 * empty fixtures after a definite failure, and an ambiguous outcome (`existing`
 * or `created-unverified`) leaves the subtree untouched.
 */
async function ownedStateRootBeneathModifyParent(t: { after(fn: () => void | Promise<void>): void; diagnostic(message: string): void }): Promise<string> {
  const root = join(await provenParent(), `prg-attach-rl-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  const operatorParent = join(root, "operator-parent");
  let operatorMade = false;
  let cleanup: "empty-only" | "retain" | "recursive" = "empty-only";
  t.after(() => {
    if (cleanup === "retain") return;
    if (cleanup === "recursive") {
      rmSync(root, { recursive: true, force: true });
    } else {
      if (operatorMade) rmdirSync(operatorParent);
      rmdirSync(root);
    }
    assert.equal(existsSync(root), false, "the owned root was removed");
    t.diagnostic("owned fixture root removed");
  });
  mkdirSync(operatorParent);
  operatorMade = true;
  broaden(operatorParent, "(OI)(CI)M");
  const stateRoot = join(operatorParent, "session-host");
  cleanup = "retain";
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome === "failed") cleanup = "empty-only";
  assert.equal(madeState.outcome, "created-protected",
    `fixture state root ${madeState.outcome} (${madeState.reason ?? "?"}); no recursive cleanup of ${root}`);
  cleanup = "recursive";
  return stateRoot;
}

interface Credentials {
  readonly pipe: string;
  readonly generation: string;
  readonly statusToken: string;
  readonly mcpToken: string;
  readonly reviewToken: string;
}

function credentials(generation = GENERATION): Credentials {
  return { pipe: pipeName(), generation, statusToken: token(), mcpToken: token(), reviewToken: token() };
}

function routeInput(c: Credentials): NativeClaudeAttachRouteInput {
  return {
    workspace: "C:\\work\\project",
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: c.pipe, generation: c.generation,
      instanceId: MCP_INSTANCE, backend: "claude", token: c.mcpToken,
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: c.pipe, generation: c.generation,
      instanceId: STATUS_INSTANCE, backend: "claude", token: c.statusToken,
    },
    reviewBootstrap: {
      version: 1, socketPath: c.pipe, generation: c.generation, instanceId: REVIEW_INSTANCE, backend: "claude", token: c.reviewToken,
    },
  } as NativeClaudeAttachRouteInput;
}

async function createdSeed(stateRoot: string): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, storage());
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

async function publish(stateRoot: string, seed: NativeClaudeAttachSeed, c: Credentials, revision: number): Promise<void> {
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(c), {}, storage()), { status: "published", revision });
}

function seedFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

/** A controlled local pipe "broker": records every line it receives and answers each connection once. */
interface ControlledBroker {
  readonly pipe: string;
  readonly lines: string[];
  connections: number;
  close(): Promise<void>;
}

async function controlledBroker(
  t: { after(fn: () => void | Promise<void>): void },
  pipe: string,
  answer: Buffer | "hang-up",
): Promise<ControlledBroker> {
  const sockets = new Set<net.Socket>();
  const broker: ControlledBroker = {
    pipe,
    lines: [],
    connections: 0,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
  const server = net.createServer((socket) => {
    broker.connections += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
    let buffered = "";
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const newline = buffered.indexOf("\n");
      if (newline === -1) return;
      broker.lines.push(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (answer === "hang-up") socket.destroy();
      else socket.write(answer);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe, () => resolve());
  });
  let closed = false;
  t.after(async () => {
    if (closed) return;
    closed = true;
    await broker.close();
  });
  return broker;
}

/** The relay child's environment: this host's system names and profile, plus values that must never be used or copied. */
function relayEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const pick = (name: string): Record<string, string> => (process.env[name] === undefined ? {} : { [name]: process.env[name]! });
  return {
    ...pick("SystemRoot"), ...pick("SystemDrive"), ...pick("windir"), ...pick("TEMP"), ...pick("TMP"),
    ...pick("USERPROFILE"), ...pick("PATH"), ...pick("PATHEXT"),
    ANTHROPIC_API_KEY: SECRET_CANARY,
    ...extra,
  };
}

interface ChildRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly wallMs: number;
}

function runChild(args: readonly string[], env: NodeJS.ProcessEnv, stdin: unknown, children: Set<ChildProcess>): Promise<ChildRun> {
  return new Promise<ChildRun>((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [...args], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr, wallMs: performance.now() - started });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(Buffer.from(JSON.stringify(stdin), "utf8"));
  });
}

function childTracker(t: { after(fn: () => void): void }): Set<ChildProcess> {
  const children = new Set<ChildProcess>();
  t.after(() => {
    for (const child of children) {
      try { child.kill(); } catch { /* already gone */ }
    }
    children.clear();
  });
  return children;
}

function assertQuiet(run: ChildRun, secrets: readonly string[], label: string): void {
  assert.equal(run.code, 0, `${label}: exit ${run.code}`);
  assert.equal(run.stdout, "", `${label}: an observer never writes stdout`);
  assert.equal(run.stderr, "", `${label}: an observer never writes stderr`);
  for (const secret of secrets) assert.equal(`${run.stdout}${run.stderr}`.includes(secret), false, `${label}: no secret in output`);
}

test("real Windows observer CLI: a cold argv-marked run authenticates from the current route only, and a rearmed route moves it", native, async (t) => {
  const stateRoot = await ownedStateRoot(t);
  const children = childTracker(t);
  const seed = await createdSeed(stateRoot);
  const first = credentials();
  await publish(stateRoot, seed, first, 1);
  const current = await controlledBroker(t, first.pipe, ACK);
  // The previous host generation's inline credential, still in the child's
  // environment, names a live pipe of its own: it must never be dialed.
  const obsoletePipe = pipeName();
  const obsolete = await controlledBroker(t, obsoletePipe, ACK);
  const obsoleteToken = token();
  const env = relayEnvironment({
    [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify({
      version: 1, socketPath: obsoletePipe, generation: OBSOLETE_GENERATION, instanceId: STATUS_INSTANCE, backend: "claude", token: obsoleteToken,
    }),
  });
  const seedPath = seedFile(stateRoot, seed);
  const timings: string[] = [];

  const cold = await runChild([compiled("native-hook-relay"), CLAUDE_ATTACH_ROUTE_ARG, seedPath], env, SESSION_START, children);
  assertQuiet(cold, [first.statusToken, obsoleteToken, SECRET_CANARY, seed.secret], "cold run");
  assert.equal(current.lines.length, 1, "exactly one frame reached the current route's broker");
  const frame = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(frame.type, "native_hook_event");
  assert.equal(frame.hook_event_name, "SessionStart");
  assert.equal(frame.token, first.statusToken, "authenticated with the route's own status credential");
  assert.equal(frame.generation, GENERATION);
  assert.equal(frame.instanceId, STATUS_INSTANCE);
  assert.equal(Object.hasOwn(frame, "claude_windows_daemon_announcement"), false, "no announcement was offered, so none rides");
  assert.equal(obsolete.connections, 0, "the obsolete inline credential is never used");
  assert.ok(cold.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `cold process wall ${ms(cold.wallMs)} inside the provider ceiling`);
  timings.push(`cold observer CLI (spawn to exit): ${ms(cold.wallMs)}`);

  // Rearm: the store republishes this launch for the next host generation on a
  // new pipe. The previous generation's broker stays up and must hear nothing.
  const next = credentials(NEXT_GENERATION);
  await publish(stateRoot, seed, next, 2);
  const rearmedBroker = await controlledBroker(t, next.pipe, ACK);
  // Preserve Windows' normal system variables. Node 24 can abort during its
  // RNG initialization with these blank, before it loads the relay at all.
  const rearmed = await runChild([compiled("native-hook-relay"), CLAUDE_ATTACH_ROUTE_ARG, seedPath], env, SESSION_START, children);
  assertQuiet(rearmed, [next.statusToken, first.statusToken, obsoleteToken, SECRET_CANARY, seed.secret], "rearmed run");
  assert.equal(rearmedBroker.lines.length, 1);
  const rearmedFrame = JSON.parse(rearmedBroker.lines[0]!) as Record<string, unknown>;
  assert.equal(rearmedFrame.token, next.statusToken);
  assert.equal(rearmedFrame.generation, NEXT_GENERATION);
  assert.equal(current.lines.length, 1, "the previous generation's broker heard nothing more");
  assert.equal(obsolete.connections, 0);
  assert.ok(rearmed.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS);
  timings.push(`rearmed observer CLI (spawn to exit): ${ms(rearmed.wallMs)}`);
  for (const line of timings) t.diagnostic(line);
});

test("real Windows observer CLI: missing, invalid, conflicted, or stale-only routes send nothing and never fall back", native, async (t) => {
  const stateRoot = await ownedStateRoot(t);
  const children = childTracker(t);
  const owner = await createdSeed(stateRoot);
  const routeless = await createdSeed(stateRoot);
  const c = credentials();
  await publish(stateRoot, owner, c, 1);
  const current = await controlledBroker(t, c.pipe, ACK);
  const obsoletePipe = pipeName();
  const obsolete = await controlledBroker(t, obsoletePipe, ACK);
  const obsoleteToken = token();
  const inline = JSON.stringify({
    version: 1, socketPath: obsoletePipe, generation: OBSOLETE_GENERATION, instanceId: STATUS_INSTANCE, backend: "claude", token: obsoleteToken,
  });
  const env = relayEnvironment({ [NATIVE_HOOK_BOOTSTRAP_ENV]: inline });
  const exact = seedFile(stateRoot, owner);
  const relay = compiled("native-hook-relay");
  const cases: Array<[string, readonly string[], NodeJS.ProcessEnv]> = [
    ["seed without a route", [relay, CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)], env],
    ["route sibling instead of the seed", [relay, CLAUDE_ATTACH_ROUTE_ARG, nativeClaudeAttachRoutePath(stateRoot, owner.launchId)!], env],
    ["case variant", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact.toUpperCase()], env],
    ["forward slashes", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact.replace(/\\/gu, "/")], env],
    ["extra token", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact, "--extra"], env],
    ["inline pair form", [relay, `${CLAUDE_ATTACH_ROUTE_ARG}=${exact}`], env],
    ["argv and environment marker together", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact], { ...env, [CLAUDE_ATTACH_ROUTE_ENV]: exact }],
  ];
  for (const [label, args, caseEnv] of cases) {
    const run = await runChild(args, caseEnv, SESSION_START, children);
    assertQuiet(run, [c.statusToken, obsoleteToken, SECRET_CANARY, owner.secret], label);
    assert.ok(run.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `${label}: ${ms(run.wallMs)}`);
    t.diagnostic(`${label}: refused in ${ms(run.wallMs)}`);
  }
  // An exact path alone does not authorize an invalid route document.
  writeFileSync(nativeClaudeAttachRoutePath(stateRoot, owner.launchId)!, "{}\n");
  const corrupt = await runChild([relay, CLAUDE_ATTACH_ROUTE_ARG, exact], env, SESSION_START, children);
  assertQuiet(corrupt, [c.statusToken, obsoleteToken, SECRET_CANARY], "corrupt route");
  assert.equal(current.connections, 0, "no refused attempt reached the current broker");
  assert.equal(obsolete.connections, 0, "no refused attempt fell back to the obsolete inline credential");
});

test("real Windows review CLI: an argv-marked Stop authenticates from the current route's review credential", native, async (t) => {
  const stateRoot = await ownedStateRoot(t);
  const children = childTracker(t);
  const seed = await createdSeed(stateRoot);
  const c = credentials();
  await publish(stateRoot, seed, c, 1);
  const current = await controlledBroker(t, c.pipe, ALLOW);
  const run = await runChild([compiled("native-review-hook-relay"), "Stop", CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)],
    relayEnvironment(), STOP_INPUT, children);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(current.lines.length, 1, "one review request reached the current route's broker");
  const request = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(request.type, "native_review_request");
  assert.equal(request.token, c.reviewToken);
  assert.equal(request.generation, GENERATION);
  assert.equal(request.instanceId, REVIEW_INSTANCE);
  for (const secret of [c.reviewToken, c.statusToken, SECRET_CANARY, seed.secret]) {
    assert.equal(`${run.stdout}${run.stderr}`.includes(secret), false, "no secret in output");
  }
  t.diagnostic(`cold review CLI (spawn to exit): ${ms(run.wallMs)}`);
  // A seed with no route: the standard not-reviewed notice, nothing dialed.
  const routeless = await createdSeed(stateRoot);
  const refused = await runChild([compiled("native-review-hook-relay"), "Stop", CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)],
    relayEnvironment(), STOP_INPUT, children);
  assert.equal(refused.code, 0);
  assert.match(refused.stdout, /automatic review unavailable for this turn \(unconfigured\)/u);
  assert.equal(current.connections, 1, "the refused attempt dialed nothing");
});

test("real Windows MCP relay: the production reader authenticates the hello from the current route, and a missing route dials nothing", native, async (t) => {
  const stateRoot = await ownedStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const c = credentials();
  await publish(stateRoot, seed, c, 1);
  const current = await controlledBroker(t, c.pipe, "hang-up");
  const dialed: string[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const started = performance.now();
  const relay = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)], env: {}, input, output,
    recovery: { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 },
    connect: (socketPath) => { dialed.push(socketPath); return net.createConnection({ path: socketPath }); },
  });
  const deadline = performance.now() + 10_000;
  while (current.lines.length === 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  const helloMs = performance.now() - started;
  input.end();
  assert.equal((await relay).status, "ended");
  assert.deepEqual(dialed, [c.pipe], "only the current route's endpoint");
  const hello = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(hello.type, "native_mcp_hello");
  assert.equal(hello.token, c.mcpToken);
  assert.equal(hello.generation, GENERATION);
  t.diagnostic(`MCP startup read to hello: ${ms(helloMs)}`);

  const routeless = await createdSeed(stateRoot);
  const refusedDials: string[] = [];
  const refusedInput = new PassThrough();
  const refusedOutput = new PassThrough();
  refusedOutput.resume();
  const refused = runNativeMcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)], env: {}, input: refusedInput, output: refusedOutput,
    recovery: { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 },
    connect: (socketPath) => { refusedDials.push(socketPath); return net.createConnection({ path: socketPath }); },
  });
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  refusedInput.end();
  assert.equal((await refused).status, "ended");
  assert.deepEqual(refusedDials, [], "a missing route dials nothing");
  assert.equal(current.connections, 1);
});

test("real Windows observer CLI: a protected route beneath a Modify-granting operator parent authenticates within the deadline", native, async (t) => {
  const stateRoot = await ownedStateRootBeneathModifyParent(t);
  const children = childTracker(t);
  const seed = await createdSeed(stateRoot);
  const c = credentials();
  await publish(stateRoot, seed, c, 1);
  const current = await controlledBroker(t, c.pipe, ACK);
  const run = await runChild(
    [compiled("native-hook-relay"), CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)],
    relayEnvironment(), SESSION_START, children,
  );
  assertQuiet(run, [c.statusToken, SECRET_CANARY, seed.secret], "operator-parent run");
  assert.equal(current.lines.length, 1, "exactly one frame reached the current route's broker");
  const frame = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(frame.token, c.statusToken, "authenticated with the route's own credential");
  // The relay's read contract is unchanged here: the bounded argv reader proves
  // the pair's path, size, identity, stamps, and document binding without
  // attesting any DACL, and an operator-managed parent that grants Modify is not
  // consulted. This is the deadline evidence that the existing reader still
  // authenticates beneath such a parent inside Claude's provider ceiling.
  assert.ok(run.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS,
    `operator-parent wall ${ms(run.wallMs)} inside the provider ceiling`);
  t.diagnostic(`operator-parent observer CLI (spawn to exit): ${ms(run.wallMs)}`);
});
