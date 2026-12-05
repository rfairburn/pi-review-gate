/**
 * Native Windows proofs for the bounded attach-route reader wired into the
 * marked Claude relay entrypoints (#911/#912).
 *
 * Every case runs the SHIPPED compiled entrypoints (or, for the MCP lane, the
 * exported runner with its production default reader) against real NTFS route
 * fixtures published by the route store's own writer under the production
 * policy, and reads them through the real trusted helper (System32 Windows
 * PowerShell 5.1, allowlisted environment). The only "broker" is a controlled
 * local named pipe owned by the test, which records what it is sent and
 * answers with a fixed acknowledgement or verdict: no live provider, account,
 * credential, or network is involved, and no host or launcher opt-in exists.
 * Every token is a synthetic fixture. Fixtures live under a fresh owned root
 * created private at creation and removed after each case. Every case skips on
 * other platforms.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-claude-attach-route-windows-relay-windows-native.test.js
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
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
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import { NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER } from "../src/session-host/native-claude-attach-route-windows-reader";
import { CLAUDE_ATTACH_ROUTE_ARG, CLAUDE_ATTACH_ROUTE_ENV, CLAUDE_HOOK_PROVIDER_TIMEOUT_MS } from "../src/session-host/native-hook-relay";
import { NATIVE_HOOK_BOOTSTRAP_ENV } from "../src/session-host/native-hook-protocol";
import { proveWindowsNativeMcpAncestry, runNativeMcpRelay } from "../src/session-host/native-mcp-relay";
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

function provenParent(): string {
  if (verifiedParent !== undefined) return verifiedParent;
  for (const candidate of [tmpdir(), process.env.LOCALAPPDATA]) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    if (proveWindowsNativeMcpAncestry(canonical, production()) === "proven") return (verifiedParent = canonical);
  }
  return assert.fail("the unmodified policy proved neither the temporary directory nor LOCALAPPDATA");
}

/** A fresh private state root beneath a proven parent, removed after the case. */
function ownedStateRoot(t: { after(fn: () => void | Promise<void>): void; diagnostic(message: string): void }): string {
  const root = join(provenParent(), `prg-attach-rl-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "the owned root was removed");
    t.diagnostic("owned fixture root removed");
  });
  const stateRoot = join(root, "session-host");
  assert.deepEqual(creator.createPrivateStateDirectory(stateRoot), { outcome: "created-protected" });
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assertQuiet(run: ChildRun, secrets: readonly string[], label: string): void {
  assert.equal(run.code, 0, `${label}: exit ${run.code}`);
  assert.equal(run.stdout, "", `${label}: an observer never writes stdout`);
  assert.equal(run.stderr, "", `${label}: an observer never writes stderr`);
  for (const secret of secrets) assert.equal(`${run.stdout}${run.stderr}`.includes(secret), false, `${label}: no secret in output`);
}

test("real Windows observer CLI: a cold argv-marked run authenticates from the current route only, and a rearmed route moves it", native, async (t) => {
  const stateRoot = ownedStateRoot(t);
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

test("real Windows observer CLI: missing, invalid, conflicted, unprotected, or stale-only routes send nothing and never fall back", native, async (t) => {
  const stateRoot = ownedStateRoot(t);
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
    ["no trusted system root for the helper", [relay, CLAUDE_ATTACH_ROUTE_ARG, exact], { ...env, SystemRoot: "", windir: "" }],
  ];
  for (const [label, args, caseEnv] of cases) {
    const run = await runChild(args, caseEnv, SESSION_START, children);
    assertQuiet(run, [c.statusToken, obsoleteToken, SECRET_CANARY, owner.secret], label);
    assert.ok(run.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `${label}: ${ms(run.wallMs)}`);
    t.diagnostic(`${label}: refused in ${ms(run.wallMs)}`);
  }
  // An unprotected route (another principal may read it): refused, never repaired.
  execFileSync(join(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows", "System32", "icacls.exe"),
    [nativeClaudeAttachRoutePath(stateRoot, owner.launchId)!, "/grant", "*S-1-5-11:(R)"], { stdio: "ignore", timeout: 30_000, windowsHide: true });
  const broadened = await runChild([relay, CLAUDE_ATTACH_ROUTE_ARG, exact], env, SESSION_START, children);
  assertQuiet(broadened, [c.statusToken, obsoleteToken, SECRET_CANARY], "broadened route");
  assert.equal(current.connections, 0, "no refused attempt reached the current broker");
  assert.equal(obsolete.connections, 0, "no refused attempt fell back to the obsolete inline credential");
});

test("real Windows observer relay: a stalled native helper ends the attempt inside the provider ceiling and dials nothing", native, async (t) => {
  const stateRoot = ownedStateRoot(t);
  const children = childTracker(t);
  const seed = await createdSeed(stateRoot);
  const c = credentials();
  await publish(stateRoot, seed, c, 1);
  const current = await controlledBroker(t, c.pipe, ACK);
  // The production relay runner and the production adaptor, with ONE test seam:
  // the reader's own stall point, which only delays the real helper while it
  // holds every handle. Its pid and stall marker are reported for the checks.
  const script = [
    "const relay = require(process.env.PRG_RELAY);",
    "const adaptor = require(process.env.PRG_ADAPTOR);",
    "const { spawn } = require('node:child_process');",
    "const probe = { stall: { at: 'after-open', ms: 15000 }, spawn: (file, args, options) => {",
    "  const child = spawn(file, [...args], options);",
    "  process.stderr.write('HELPER ' + child.pid + '\\n');",
    "  child.stderr.on('data', (chunk) => { if (String(chunk).includes(process.env.PRG_STALL)) process.stderr.write('STALLED\\n'); });",
    "  return child; } };",
    "void relay.runNativeHookRelay({",
    "  readClaudeAttachRoute: (seedPath, context) => adaptor.readNativeClaudeAttachRouteForWindowsRelay(seedPath, { deadlineAtMs: context.deadlineAtMs }, { probe })",
    "    .then((route) => route && { hook: route.statusBootstrap, generation: route.statusBootstrap.generation }),",
    "}).then((outcome) => { process.stderr.write('OUTCOME ' + JSON.stringify(outcome) + '\\n'); process.exit(0); },",
    "  () => { process.stderr.write('REJECTED\\n'); process.exit(0); });",
  ].join("\n");
  const run = await runChild(["-e", script, "relay-attempt", CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)], {
    ...relayEnvironment(),
    PRG_RELAY: compiled("native-hook-relay"),
    PRG_ADAPTOR: compiled("native-claude-attach-route-windows-relay-read"),
    PRG_STALL: NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER,
  }, SESSION_START, children);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /STALLED/u, "the real helper reached its stall point while holding the chain");
  assert.match(run.stderr, /OUTCOME \{"status":"unconfigured"\}/u);
  assert.equal(current.connections, 0, "a late route dispatches nothing");
  assert.ok(run.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `stalled attempt process wall ${ms(run.wallMs)} inside the provider ceiling`);
  for (const secret of [c.statusToken, SECRET_CANARY, seed.secret]) assert.equal(run.stderr.includes(secret), false);
  const pid = Number(/HELPER (\d+)/u.exec(run.stderr)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const settleBy = performance.now() + 3_000;
  while (alive(pid) && performance.now() < settleBy) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(pid), false, "the stalled helper was terminated");
  t.diagnostic(`stalled observer attempt: process wall ${ms(run.wallMs)}`);
});

test("real Windows review CLI: an argv-marked Stop authenticates from the current route's review credential", native, async (t) => {
  const stateRoot = ownedStateRoot(t);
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

test("real Windows MCP relay process: stdin EOF while the native helper is stalled terminates it before exit and dials nothing", native, async (t) => {
  const stateRoot = ownedStateRoot(t);
  const children = childTracker(t);
  const seed = await createdSeed(stateRoot);
  const c = credentials();
  await publish(stateRoot, seed, c, 1);
  const current = await controlledBroker(t, c.pipe, "hang-up");
  // The production MCP runner, its Windows argv read wiring (deadline and
  // shutdown signal), and the production adaptor, driven the way the CLI drives
  // them (`runNativeMcpRelay(...)` then exit). The ONE test seam is the reader's
  // stall point, which only delays the real helper while it holds every handle;
  // the spawn wrapper only reports the helper's pid, stall, and close.
  const script = [
    "const relay = require(process.env.PRG_RELAY);",
    "const adaptor = require(process.env.PRG_ADAPTOR);",
    "const { spawn } = require('node:child_process');",
    "const probe = { stall: { at: 'after-open', ms: 15000 }, spawn: (file, args, options) => {",
    "  const child = spawn(file, [...args], options);",
    "  process.stderr.write('HELPER ' + child.pid + '\\n');",
    "  child.stderr.on('data', (chunk) => { if (String(chunk).includes(process.env.PRG_STALL)) process.stderr.write('STALLED\\n'); });",
    "  child.once('close', () => process.stderr.write('HELPER-CLOSED\\n'));",
    "  return child; } };",
    "void relay.runNativeMcpRelay({",
    "  readClaudeAttachRoute: (seedPath, context) => adaptor.readNativeClaudeAttachRouteForWindowsRelay(seedPath,",
    "    { deadlineAtMs: context.deadlineAtMs, signal: context.signal }, { probe }),",
    "  connect: () => { process.stderr.write('DIAL\\n'); throw new Error('no dial'); },",
    "}).then((outcome) => { process.stderr.write('OUTCOME ' + JSON.stringify(outcome) + '\\n'); process.exit(0); },",
    "  () => { process.stderr.write('REJECTED\\n'); process.exit(0); });",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script, "relay-attempt", CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)], {
    cwd: process.cwd(),
    env: {
      ...relayEnvironment(),
      PRG_RELAY: compiled("native-mcp-relay"),
      PRG_ADAPTOR: compiled("native-claude-attach-route-windows-relay-read"),
      PRG_STALL: NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER,
    },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
  });
  children.add(child);
  child.stdout.resume();
  child.stdin.on("error", () => undefined);
  let stderr = "";
  let eofAt = Number.NaN;
  // Watchdogs independent of the event under test. If the stall marker never
  // arrives, stdin is closed anyway so the relay can clean up, but `eofAt`
  // stays unset and the test still fails; a relay that does not exit after EOF
  // is killed so the test reaches its assertions and fixture teardown.
  const fallbackEof = setTimeout(() => child.stdin.end(), 5_000);
  const forceClose = setTimeout(() => {
    try { child.kill(); } catch { /* already gone */ }
  }, 10_000);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    if (Number.isNaN(eofAt) && !child.stdin.writableEnded && stderr.includes("STALLED")) {
      eofAt = performance.now();
      child.stdin.end();
    }
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => { children.delete(child); resolve(exitCode); });
  }).finally(() => {
    clearTimeout(fallbackEof);
    clearTimeout(forceClose);
  });
  const exitedAt = performance.now();
  assert.ok(!Number.isNaN(eofAt), `the real helper reached its stall point: ${stderr}`);
  assert.equal(code, 0, stderr);
  assert.match(stderr, /OUTCOME \{"status":"ended","reason":"input_ended"/u);
  assert.ok(stderr.indexOf("HELPER-CLOSED") !== -1 && stderr.indexOf("HELPER-CLOSED") < stderr.indexOf("OUTCOME"),
    "the stalled helper closed before the relay returned and the process exited");
  assert.equal(stderr.includes("DIAL"), false, "nothing was dialed");
  assert.equal(current.connections, 0);
  const pid = Number(/HELPER (\d+)/u.exec(stderr)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.equal(alive(pid), false, "no helper survives the relay");
  assert.ok(exitedAt - eofAt < 1_500, `EOF to exit ${ms(exitedAt - eofAt)}: cancelled, not left to its deadline`);
  for (const secret of [c.mcpToken, c.statusToken, SECRET_CANARY, seed.secret]) assert.equal(stderr.includes(secret), false);
  t.diagnostic(`MCP EOF during a stalled helper: exit ${ms(exitedAt - eofAt)} after EOF`);
});

test("real Windows MCP relay: the production reader authenticates the hello from the current route, and a missing route dials nothing", native, async (t) => {
  const stateRoot = ownedStateRoot(t);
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
