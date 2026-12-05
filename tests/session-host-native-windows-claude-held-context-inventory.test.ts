/**
 * #912: the explicit Windows held-context inventory OBSERVATION producer in
 * ./native-windows-claude-daemon-inventory.
 *
 * Portable cases (every platform) drive the fixture entry point with an
 * injected no-follow filesystem and fake held-context runner receipts: one
 * exact driver and spec shape built from one snapshot, one deadline through
 * both legs, closed receipts only, unchanged context across legs, and an
 * answer that can never become an issued selection, a Resume fallback, or a
 * sender. Each spec the producer builds is also handed to the REAL runner's
 * launch renderer, so its command line, environment, and held-object count
 * are checked against the reviewed runner ABI rather than restated.
 *
 * The native case (`win32` only) runs the production entry point over the
 * production native filesystem with the real held-context runner through the
 * trusted System32 Windows PowerShell 5.1, against an owned temporary fixture
 * whose executable is a hand-built PE32+ console image that prints one fixed
 * version line or one fixed synthetic inventory row. No Claude build,
 * provider account, credential, network, or configuration outside the fixture
 * root is used, and nothing here claims live Claude parity or compatibility.
 *
 * This suite also owns the attach-selector commitment cases (#912): the pure
 * evaluator, the mint/commit refusals, and the one-use native commitment flow
 * over the same owned fixture and the same declared native case.
 */
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as inventoryModule from "../src/session-host/native-windows-claude-daemon-inventory";
import { WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS as SHARED_INVENTORY_ARGS } from "../src/session-host/native-windows-claude-agents-inventory-args";
import {
  WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS,
  buildWindowsClaudeDaemonLegEnvironment,
  observeWindowsNativeClaudeHeldContextInventory,
  observeWindowsNativeClaudeHeldContextInventoryFixture,
  previewWindowsClaudeDaemonAttachInvocationFixture,
  readWindowsClaudeDaemonProcessIncarnation,
  resolveWindowsNativeClaudeDaemonInventory,
  selectWindowsClaudeDaemonConfig,
  type WindowsClaudeDaemonFileSystem,
  type WindowsClaudeDaemonInventoryOutcome,
  type WindowsClaudeHeldContextInventoryFixtureRequest,
  type WindowsClaudeHeldContextInventoryObservation,
  type WindowsClaudeHeldContextInventoryRequest,
} from "../src/session-host/native-windows-claude-daemon-inventory";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_ARGS,
  WINDOWS_CLAUDE_HELD_CONTEXT_BINDING,
  WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS,
  type WindowsClaudeHeldContextRunBounds,
  type WindowsClaudeHeldContextRunReceipt,
  type WindowsClaudeHeldContextRunSpec,
  type WindowsClaudeHeldContextRunner,
} from "../src/session-host/native-windows-claude-held-context-contract";
import {
  buildWindowsClaudeHeldContextRunnerLaunch,
  createWindowsClaudeHeldContextRunner,
  isReviewedWindowsClaudeHeldContextRunner,
} from "../src/session-host/native-windows-claude-held-context-runner";
import {
  consumeWindowsNativeClaudeAttachSelectorCommitment,
  evaluateWindowsClaudeAttachSelectorBinding,
  mintWindowsNativeClaudeAttachSelectorCommitment,
  retainWindowsClaudeAttachSelector,
  type WindowsClaudeAttachSelectorCommitmentTarget,
  type WindowsClaudeAttachSelectorRouteReader,
} from "../src/session-host/native-windows-claude-attach-selector-commitment";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  type NativeClaudeAttachRoute,
  type NativeClaudeAttachRouteReadResult,
} from "../src/session-host/native-claude-attach-routing-store";
import { NATIVE_HOOK_BOOTSTRAP_ENV } from "../src/session-host/native-hook-protocol";
import { resolveWindowsClaudePowerShell } from "../src/session-host/native-windows-claude-host-composition";
import {
  WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  windowsClaudeTargetAncestors,
  type WindowsFileFacts,
  type WindowsFileHandle,
} from "../src/session-host/native-windows-claude-version-probe";
import { createWindowsClaudeVersionRunner } from "../src/session-host/native-windows-claude-version-runner";
import { syntheticClaudeImage } from "./native-windows-claude-synthetic-image";

/* ------------------------------------------------------------- fixtures */

const SESSION = "0b6e3c1a-5f2d-4c8e-9a7b-1d2e3f405162";
const SHORT = "7c5dcf5d";
const WIN32 = "win32" as NodeJS.Platform;
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";

/* ------------------------------------------------ attach-selector commitment */

// The approved route storage's exact-tuple comparator uses this host's own path
// semantics, so the portable fixture uses the host's canonical workspace spelling.
const COMMIT_WORKSPACE = process.platform === "win32" ? "C:\\work\\project" : "/work/project";
const COMMIT_LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const COMMIT_SLOT = "slot-1";
const COMMIT_GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const COMMIT_OTHER_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const COMMIT_PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const COMMIT_IMAGE = Object.freeze({
  file: "C:\\claude\\claude.exe",
  dev: "1", ino: "2", size: "3", mtimeNs: "4", ctimeNs: "5", birthtimeNs: "6",
});
const COMMIT_MCP_BOOTSTRAP = Object.freeze({
  version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: COMMIT_PIPE, generation: COMMIT_GENERATION,
  instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: "a".repeat(64),
});
const COMMIT_STATUS_BOOTSTRAP = Object.freeze({
  version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: COMMIT_PIPE, generation: COMMIT_GENERATION,
  instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: "b".repeat(64),
});

const DIR = "C:\\Users\\dev\\AppData\\Local\\Programs\\Claude";
const FILE = `${DIR}\\claude.exe`;
const ANCESTORS = windowsClaudeTargetAncestors(FILE)!;
const WORKSPACE = "C:\\work\\project";
const WORKSPACE_CHAIN = ["C:\\", "C:\\work", WORKSPACE];
const ANCHOR = "README.md";
const CONFIG_DIR = "C:\\Users\\dev\\claude-config";
const CONFIG_CHAIN = ["C:\\", "C:\\Users", "C:\\Users\\dev", CONFIG_DIR];
const CONFIG_FILE = `${CONFIG_DIR}\\.claude.json`;
/** ancestors + executable + workspace chain + anchor + configuration chain + file. */
const HELD_OBJECTS = ANCESTORS.length + 1 + WORKSPACE_CHAIN.length + 1 + CONFIG_CHAIN.length + 1;

/** FILETIME-exact (multiples of 100 ns). */
const MTIME = 1_700_000_000_000_000_000n;
const CTIME = 1_700_000_000_000_000_000n;
const BTIME = 1_600_000_000_000_000_000n;
const IDENTITY = Object.freeze({ dev: 7n, ino: 9001n, size: 8192n, mtimeNs: MTIME, ctimeNs: CTIME });

const SECRETS = ["sk-ant-secret-value", "oauth-secret-value", "settlement-secret-value"];
const SOURCE_ENV: NodeJS.ProcessEnv = Object.freeze({
  SystemRoot: "C:\\Windows",
  SystemDrive: "C:",
  windir: "C:\\Windows",
  TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  PATH: "C:\\Windows\\System32;C:\\Users\\dev\\evil",
  USERPROFILE: "C:\\Users\\dev",
  ANTHROPIC_API_KEY: SECRETS[0],
  CLAUDE_CODE_OAUTH_TOKEN: SECRETS[1],
  PI_REVIEW_GATE_SETTLEMENT_SECRET: SECRETS[2],
  CLAUDE_CONFIG_DIR: CONFIG_DIR,
});

/** A PE32+ AMD64 console header, large enough for the classifier. */
function pe(): Buffer {
  const bytes = Buffer.alloc(8192);
  const at = 0x80;
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(at, 0x3c);
  bytes.writeUInt32LE(0x00004550, at);
  bytes.writeUInt16LE(0x8664, at + 4);
  bytes.writeUInt16LE(5, at + 6);
  bytes.writeUInt16LE(240, at + 20);
  bytes.writeUInt16LE(0x0022, at + 22);
  bytes.writeUInt16LE(0x20b, at + 24);
  bytes.writeUInt16LE(3, at + 24 + 68);
  return bytes;
}

interface FakeObject {
  kind: WindowsFileFacts["kind"];
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  bytes?: Buffer;
}

const dir = (ino: number): FakeObject =>
  ({ kind: "directory", dev: 7n, ino: BigInt(ino), size: 0n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME });
const file = (ino: number, size: bigint, bytes?: Buffer): FakeObject =>
  ({ kind: "file", dev: 7n, ino: BigInt(ino), size, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME, bytes });

function errno(code: string): Error {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/** A no-follow filesystem of exactly the paths a test declares. */
class FakeFs implements WindowsClaudeDaemonFileSystem {
  readonly objects = new Map<string, FakeObject>();
  readonly reparseTargets = new Map<string, string>();
  readonly lstatCalls: string[] = [];
  readonly openCalls: string[] = [];

  async lstat(path: string): Promise<WindowsFileFacts> {
    this.lstatCalls.push(path);
    const object = this.objects.get(path);
    if (object === undefined) throw errno("ENOENT");
    const { kind, dev, ino, size, mtimeNs, ctimeNs, birthtimeNs } = object;
    return { kind, dev, ino, size, mtimeNs, ctimeNs, birthtimeNs };
  }

  async realpath(path: string): Promise<string> {
    const target = this.reparseTargets.get(path);
    if (target !== undefined) return target;
    if (!this.objects.has(path)) throw errno("ENOENT");
    return path;
  }

  async open(path: string): Promise<WindowsFileHandle> {
    this.openCalls.push(path);
    const object = this.objects.get(path);
    if (object === undefined || object.kind !== "file") throw errno("ENOENT");
    return {
      stat: async () => this.lstat(path),
      read: async (position: number, length: number) =>
        (object.bytes ?? Buffer.alloc(Number(object.size))).subarray(position, position + length),
      close: async () => undefined,
    };
  }
}

function trustedFs(): FakeFs {
  const fs = new FakeFs();
  ANCESTORS.forEach((path, index) => fs.objects.set(path, dir(index + 1)));
  fs.objects.set(FILE, file(9001, 8192n, pe()));
  fs.objects.set("C:\\work", dir(200));
  fs.objects.set(WORKSPACE, dir(201));
  fs.objects.set(`${WORKSPACE}\\${ANCHOR}`, file(202, 10n));
  fs.objects.set(CONFIG_DIR, dir(500));
  fs.objects.set(CONFIG_FILE, file(700, 3n));
  return fs;
}

/* ------------------------------------------------------------ runner fake */

interface HeldCall {
  readonly spec: WindowsClaudeHeldContextRunSpec;
  readonly bounds: WindowsClaudeHeldContextRunBounds;
  readonly now: () => number;
  readonly signal: AbortSignal | undefined;
}

type HeldAnswer = (call: HeldCall) => unknown;

function heldRunner(answer: HeldAnswer, calls: HeldCall[] = []): WindowsClaudeHeldContextRunner {
  return Object.freeze({
    binding: WINDOWS_CLAUDE_HELD_CONTEXT_BINDING,
    run: async (spec: WindowsClaudeHeldContextRunSpec, bounds: WindowsClaudeHeldContextRunBounds, now: () => number, signal?: AbortSignal) => {
      calls.push({ spec, bounds, now, signal });
      return answer({ spec, bounds, now, signal }) as WindowsClaudeHeldContextRunReceipt;
    },
  });
}

function evidence(heldObjects = HELD_OBJECTS, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    binding: "held-before-create-through-settlement",
    checkpoints: ["before-create", "before-resume", "after-settlement"],
    image: "exact-path-held-read-share-fingerprint-rechecked",
    ancestors: "non-reparse-held-no-delete-share-rechecked",
    workspace: "exact-canonical-path-held-non-empty-anchor-held-rechecked",
    config: "exact-canonical-file-held-read-share-only-stamps-rechecked",
    cwdMode: "image-parent",
    childParameters: "suspended-cwd-environment-command-line-exact",
    heldObjects,
    authority: "none",
    ...over,
  };
}

function heldExited(stdout: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    exactChild: "exited",
    launch: "suspended-image-name-matched",
    ownedHandles: "closed",
    descendants: "witnessed-empty",
    kind: "completed",
    stdout,
    outputBytes: Buffer.byteLength(stdout, "utf8"),
    // The fixture clock stays at START: a possible capture instant is no later than arrival.
    captureCompletedAt: START,
    heldContext: evidence(),
    ...over,
  };
}

const VERSION_STDOUT = "2.1.336 (Claude Code)\r\n";

function liveRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: 4242,
    id: SHORT,
    cwd: WORKSPACE,
    kind: "background",
    startedAt: 1_796_000_000_000,
    sessionId: SESSION,
    name: "flaky-test-fix",
    status: "idle",
    state: "done",
    ...overrides,
  };
}

const inventory = (...rows: unknown[]): string => `${JSON.stringify(rows, null, 2)}\n`;
const INVENTORY_STDOUT = inventory(liveRow());

/** Both legs answer exactly; `inventoryAnswer` overrides the inventory leg. */
function bothLegs(inventoryAnswer: HeldAnswer = () => heldExited(INVENTORY_STDOUT)): HeldAnswer {
  return (call) => call.spec.leg === "inventory" ? inventoryAnswer(call) : heldExited(VERSION_STDOUT);
}

const START = 1_000;

type Overrides = Partial<Record<keyof WindowsClaudeHeldContextInventoryFixtureRequest, unknown>>;

function request(overrides: Overrides = {}): WindowsClaudeHeldContextInventoryFixtureRequest {
  return {
    file: FILE,
    identity: IDENTITY,
    env: { ...SOURCE_ENV },
    cwdMode: "image-parent",
    cwd: DIR,
    sessionId: SESSION,
    workspace: WORKSPACE,
    workspaceAnchor: ANCHOR,
    runner: heldRunner(bothLegs()),
    fs: trustedFs(),
    platform: WIN32,
    clock: () => START,
    ...overrides,
  } as WindowsClaudeHeldContextInventoryFixtureRequest;
}

interface Harness {
  readonly fs: FakeFs;
  readonly calls: HeldCall[];
  readonly observation: WindowsClaudeHeldContextInventoryObservation;
}

async function observeWith(answer: HeldAnswer, overrides: Overrides = {}): Promise<Harness> {
  const fs = (overrides.fs as FakeFs | undefined) ?? trustedFs();
  const calls: HeldCall[] = [];
  const observation = await observeWindowsNativeClaudeHeldContextInventoryFixture(request({
    ...overrides, fs, runner: heldRunner(answer, calls),
  }));
  return { fs, calls, observation };
}

const unknownOf = (reason: string, source = "fixture") => ({ observation: "unknown", source, authority: "none", reason });

const bigintJson = (value: unknown): string => JSON.stringify(value, (_key, entry: unknown) =>
  typeof entry === "bigint" ? `${entry}n` : entry);

/** The fixture preview and incarnation gates must refuse anything not issued. */
async function assertNeverIssued(value: unknown, fs: WindowsClaudeDaemonFileSystem): Promise<void> {
  const expectation = { file: FILE, identity: IDENTITY, cwd: DIR, workspace: WORKSPACE, sessionId: SESSION, env: { ...SOURCE_ENV } };
  const selection = value as WindowsClaudeDaemonInventoryOutcome;
  assert.deepEqual(await previewWindowsClaudeDaemonAttachInvocationFixture(selection, { expectation, clock: () => START, fs }),
    { status: "refused", reason: "not-an-issued-exact-live-job" });
  assert.deepEqual(await readWindowsClaudeDaemonProcessIncarnation(selection, { expectation, clock: () => START, fs }),
    { status: "refused", reason: "not-an-issued-exact-live-job" });
}

/* ------------------------------------------------------------ positive */

test("one exact fixture observation: both held legs from one snapshot, the real runner ABI, and no authority", async () => {
  const controller = new AbortController();
  const { fs, calls, observation } = await observeWith(bothLegs(), { signal: controller.signal });
  assert.equal(observation.observation, "held-context-inventory", JSON.stringify(observation));
  if (observation.observation !== "held-context-inventory") return;

  // The answer: provider-printed row facts only, every non-claim stated, nothing issuable.
  assert.equal(observation.source, "fixture");
  assert.equal(observation.authority, "none");
  assert.deepEqual(observation.limits, {
    attach: "not-authorized",
    resumeFallback: "not-authorized",
    sender: "not-authorized",
    childConfigUse: "unproven",
    daemonWorkspace: "unproven",
    daemonProcess: "not-owned",
    probeCwd: "image-parent",
  });
  assert.deepEqual(observation.row, {
    state: "process-printed", pid: 4242, providerStatus: "idle", providerState: "done", startedAtMs: 1_796_000_000_000,
  });
  assert.equal(observation.sessionId, SESSION);
  assert.equal(observation.workspace, WORKSPACE);
  assert.equal(observation.providerVersion, "2.1.336");
  assert.deepEqual(observation.image, {
    file: FILE, dev: "7", ino: "9001", size: "8192", mtimeNs: String(MTIME), ctimeNs: String(CTIME), birthtimeNs: String(BTIME),
  });
  assert.equal(observation.heldContext.version.heldObjects, HELD_OBJECTS);
  assert.equal(observation.heldContext.inventory.heldObjects, HELD_OBJECTS);
  assert.equal(observation.heldContext.inventory.authority, "none");
  assert.ok(Object.isFrozen(observation) && Object.isFrozen(observation.limits) && Object.isFrozen(observation.row));
  assert.equal("outcome" in observation, false, "never shaped like a resolver outcome");
  assert.equal("selector" in observation, false);
  assert.ok(!JSON.stringify(observation).includes(SHORT), "no short id, so nothing an attach could be rendered from");
  for (const secret of SECRETS) assert.ok(!JSON.stringify(observation).includes(secret));
  await assertNeverIssued(observation, fs);

  // One exact driver: version first, then inventory, each with its frozen argv and one shared deadline.
  assert.deepEqual(calls.map((call) => call.spec.leg), ["version", "inventory"]);
  const [version, inventoryCall] = calls as [HeldCall, HeldCall];
  assert.equal(version.spec.args, WINDOWS_CLAUDE_HELD_CONTEXT_ARGS.version);
  assert.equal(inventoryCall.spec.args, WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS, "the shared frozen argv, not a copy");
  assert.equal(version.bounds.deadline, START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS);
  assert.equal(inventoryCall.bounds.deadline, version.bounds.deadline, "one deadline through both legs");
  assert.equal(version.bounds.cleanupMs, WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS);
  assert.equal(version.bounds.maxOutputBytes, WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES);
  assert.equal(inventoryCall.bounds.maxOutputBytes, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
  assert.equal(version.signal, controller.signal, "the caller's signal reaches the held runner");
  assert.equal(version.now(), START);

  // One snapshot: both specs share the very identity objects; only leg, argv, and env differ.
  for (const key of ["file", "cwdMode", "cwd", "verified", "image", "ancestorIdentities", "workspace", "workspaceIdentities", "workspaceAnchor", "config"] as const) {
    assert.equal(inventoryCall.spec[key], version.spec[key], `${key} is one snapshot`);
  }
  assert.deepEqual(version.spec.verified, IDENTITY);
  assert.deepEqual(version.spec.image, { ...IDENTITY, birthtimeNs: BTIME });
  assert.equal(version.spec.cwd, DIR);
  assert.equal(version.spec.cwdMode, "image-parent");
  assert.equal("PWD" in version.spec.env || "PWD" in inventoryCall.spec.env, false, "image-parent carries no PWD");
  assert.deepEqual(version.spec.workspaceAnchor, { name: ANCHOR, identity: { dev: 7n, ino: 202n, birthtimeNs: BTIME } });
  assert.deepEqual(version.spec.workspaceIdentities.map((entry) => entry.ino), [1n, 200n, 201n]);
  assert.equal(version.spec.config.basis, "config-dir");
  assert.equal(version.spec.config.file, CONFIG_FILE);
  assert.deepEqual(version.spec.config.fileIdentity, { dev: 7n, ino: 700n, size: 3n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME });
  const watch = selectWindowsClaudeDaemonConfig(SOURCE_ENV)!;
  assert.deepEqual(version.spec.env, buildWindowsClaudeDaemonLegEnvironment(SOURCE_ENV, "version", watch));
  assert.deepEqual(inventoryCall.spec.env, buildWindowsClaudeDaemonLegEnvironment(SOURCE_ENV, "inventory", watch));
  assert.equal(inventoryCall.spec.env.CLAUDE_CONFIG_DIR, CONFIG_DIR);
  assert.equal("CLAUDE_CONFIG_DIR" in version.spec.env, false);
  for (const secret of SECRETS) assert.ok(!bigintJson(calls.map((call) => call.spec)).includes(secret), "no credential reaches a spec");

  // The reviewed runner's own renderer accepts each spec exactly, with the same held-object count.
  for (const call of calls) {
    const launch = buildWindowsClaudeHeldContextRunnerLaunch({
      powershellPath: POWERSHELL, spec: call.spec, bounds: call.bounds, counterDeadlineMs: 123_456.5, nonce: NONCE,
    });
    assert.equal(launch.heldObjects, HELD_OBJECTS, `${call.spec.leg} renders every held object`);
    assert.deepEqual(launch.env, call.spec.env);
  }
  // Exactly the one image proof, and the anchor was observed, never listed.
  assert.deepEqual(fs.openCalls, [FILE]);
  assert.ok(fs.lstatCalls.includes(`${WORKSPACE}\\${ANCHOR}`));
});

test("a printed absence is an observation, never a Resume fallback or a stopped verdict", async () => {
  for (const [stdout, reason] of [
    [inventory(), "no-entry"],
    [inventory(liveRow({ pid: undefined, status: undefined, state: "stopped" })), "exact-job-not-live"],
  ] as const) {
    const { fs, observation } = await observeWith(bothLegs(() => heldExited(stdout)));
    assert.equal(observation.observation, "held-context-inventory", reason);
    if (observation.observation !== "held-context-inventory") continue;
    assert.deepEqual(observation.row, { state: "no-process-printed", reason });
    assert.equal(observation.limits.resumeFallback, "not-authorized");
    assert.equal("outcome" in observation, false, "not the resolver's no-matching-live-job");
    await assertNeverIssued(observation, fs);
  }
  // A just-created job with no process evidence is unknown, never absent.
  const working = await observeWith(bothLegs(() => heldExited(inventory(liveRow({ pid: undefined, status: undefined, state: "working" })))));
  assert.deepEqual(working.observation, unknownOf("job-state-without-process-evidence"));
  // A workspace mismatch or unreadable inventory stays unknown.
  const elsewhere = await observeWith(bothLegs(() => heldExited(inventory(liveRow({ cwd: "C:\\work\\Project" })))));
  assert.deepEqual(elsewhere.observation, unknownOf("workspace-mismatch"));
  const garbage = await observeWith(bothLegs(() => heldExited("not json\n")));
  assert.deepEqual(garbage.observation, unknownOf("inventory-unrecognized"));
});

test("the user-profile basis selects .claude.json from USERPROFILE without reading credentials", async () => {
  const fs = trustedFs();
  fs.objects.set("C:\\Users\\dev\\.claude.json", file(701, 5n));
  let credentialReads = 0;
  const env: Record<string, unknown> = { ...SOURCE_ENV };
  delete env.CLAUDE_CONFIG_DIR;
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    Object.defineProperty(env, name, { enumerable: true, get: () => { credentialReads += 1; return "secret"; } });
  }
  const profileHeld = ANCESTORS.length + 1 + WORKSPACE_CHAIN.length + 1 + 3 + 1;
  // A receipt reporting the config-dir spec's count does not match this spec: unknown.
  const mismatched = await observeWith(bothLegs(), { fs, env });
  assert.deepEqual(mismatched.observation, unknownOf("runner-unsettled"));
  const { calls, observation } = await observeWith((call) => heldExited(
    call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT, { heldContext: evidence(profileHeld) },
  ), { fs, env });
  assert.equal(observation.observation, "held-context-inventory", JSON.stringify(observation));
  assert.equal(credentialReads, 0, "credential values are never read");
  const inventoryCall = calls[1]!;
  assert.equal(inventoryCall.spec.config.basis, "user-profile");
  assert.equal(inventoryCall.spec.config.file, "C:\\Users\\dev\\.claude.json");
  assert.equal(inventoryCall.spec.env.USERPROFILE, "C:\\Users\\dev");
  assert.equal(calls[0]!.spec.env.USERPROFILE, "", "the build check carries no configuration name");
  for (const call of calls) {
    assert.equal(buildWindowsClaudeHeldContextRunnerLaunch({
      powershellPath: POWERSHELL, spec: call.spec, bounds: call.bounds, counterDeadlineMs: 1_000.5, nonce: NONCE,
    }).heldObjects, profileHeld);
  }
});

/* ----------------------------------------------- working-directory mode */

/** Both legs answer exactly, each reporting the mode its own spec asked for. */
const modeMatched: HeldAnswer = (call) => heldExited(
  call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT, { heldContext: evidence(HELD_OBJECTS, { cwdMode: call.spec.cwdMode }) },
);

test("held-workspace: both legs run from the exact held workspace with exactly PWD added; the caller's PWD is never read", async () => {
  let pwdReads = 0;
  const env = { ...SOURCE_ENV } as Record<string, unknown>;
  for (const name of ["PWD", "pwd", "OLDPWD"]) {
    Object.defineProperty(env, name, { enumerable: true, get: () => { pwdReads += 1; return "C:\\stale\\checkout"; } });
  }
  const { fs, calls, observation } = await observeWith(modeMatched, { cwdMode: "held-workspace", cwd: WORKSPACE, env });
  assert.equal(observation.observation, "held-context-inventory", JSON.stringify(observation));
  if (observation.observation !== "held-context-inventory") return;
  assert.equal(pwdReads, 0, "no caller PWD value (any casing) is ever read");
  assert.deepEqual(calls.map((call) => call.spec.leg), ["version", "inventory"]);
  const watch = selectWindowsClaudeDaemonConfig(SOURCE_ENV)!;
  for (const call of calls) {
    assert.equal(call.spec.cwdMode, "held-workspace");
    assert.equal(call.spec.cwd, WORKSPACE, `${call.spec.leg}: cwd is the exact workspace`);
    assert.equal(call.spec.workspace, WORKSPACE);
    // Exactly the reviewed leg environment plus PWD = the workspace: no other value, no auth or global setting.
    assert.deepEqual(call.spec.env, { ...buildWindowsClaudeDaemonLegEnvironment(SOURCE_ENV, call.spec.leg, watch)!, PWD: WORKSPACE });
    assert.ok(Object.isFrozen(call.spec.env));
    for (const secret of SECRETS) assert.ok(!JSON.stringify(call.spec.env).includes(secret));
    assert.ok(!JSON.stringify(call.spec.env).includes("stale"));
    // The reviewed runner renders exactly this spec: same held objects, exact environment.
    const launch = buildWindowsClaudeHeldContextRunnerLaunch({
      powershellPath: POWERSHELL, spec: call.spec, bounds: call.bounds, counterDeadlineMs: 123_456.5, nonce: NONCE,
    });
    assert.equal(launch.heldObjects, HELD_OBJECTS);
    assert.equal(launch.cwdMode, "held-workspace");
    assert.deepEqual(launch.env, call.spec.env);
    assert.equal(launch.helperBaseEnv.PWD, undefined, "the helper never sees PWD");
  }
  // No new authority: only the probe-cwd description changes.
  const isolated = await observeWith(modeMatched);
  assert.equal(isolated.observation.observation, "held-context-inventory");
  if (isolated.observation.observation !== "held-context-inventory") return;
  assert.deepEqual(observation.limits, { ...isolated.observation.limits, probeCwd: "held-workspace" });
  assert.equal(isolated.observation.limits.probeCwd, "image-parent");
  assert.deepEqual(Object.keys(observation).sort(), Object.keys(isolated.observation).sort(), "the same closed answer shape");
  assert.equal(observation.authority, "none");
  assert.equal(observation.limits.attach, "not-authorized");
  assert.equal(observation.limits.daemonWorkspace, "unproven");
  assert.ok(Object.isFrozen(observation.limits));
  assert.equal("outcome" in observation, false);
  assert.ok(!JSON.stringify(observation).includes(SHORT));
  await assertNeverIssued(observation, fs);
});

test("held-workspace: a leg receipt for any other mode is a downgrade and stays unknown", async () => {
  const cases: Array<[string, string, (call: HeldCall) => unknown]> = [
    ["image-parent evidence for a held-workspace request", "held-workspace", (call) => heldExited(
      call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT, { heldContext: evidence(HELD_OBJECTS, { cwdMode: "image-parent" }) })],
    ["held-workspace evidence for an image-parent request", "image-parent", (call) => heldExited(
      call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT, { heldContext: evidence(HELD_OBJECTS, { cwdMode: "held-workspace" }) })],
    ["evidence with no mode", "held-workspace", (call) => {
      const { cwdMode: _mode, ...modeless } = evidence();
      return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT, { heldContext: modeless });
    }],
    ["evidence with no child-parameters proof", "held-workspace", (call) => {
      const { childParameters: _params, ...unproven } = evidence(HELD_OBJECTS, { cwdMode: "held-workspace" });
      return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT, { heldContext: unproven });
    }],
  ];
  for (const [name, cwdMode, answer] of cases) {
    const cwd = cwdMode === "held-workspace" ? WORKSPACE : DIR;
    const { calls, observation } = await observeWith(answer, { cwdMode, cwd });
    assert.deepEqual(observation, unknownOf("runner-unsettled"), name);
    assert.equal(calls.length, 1, `${name}: the inventory leg never runs after a downgraded build check`);
  }
  // Only the inventory leg downgraded: still unknown, never a partial answer.
  const late = await observeWith((call) => call.spec.leg === "version"
    ? heldExited(VERSION_STDOUT, { heldContext: evidence(HELD_OBJECTS, { cwdMode: "held-workspace" }) })
    : heldExited(INVENTORY_STDOUT), { cwdMode: "held-workspace", cwd: WORKSPACE });
  assert.deepEqual(late.observation, unknownOf("runner-unsettled"));
  assert.equal(late.calls.length, 2);
});

/* ------------------------------------------------------------ one driver */

test("only a runner declaring the held-context binding drives it; the version-only ABI is refused before anything is touched", async () => {
  const cases: Array<[string, unknown]> = [
    ["missing", undefined],
    ["version-only fake", { binding: "exact-image-no-fallback", run: async () => heldExited(VERSION_STDOUT) }],
    ["reviewed version-only runner", createWindowsClaudeVersionRunner({ powershellPath: POWERSHELL })],
    ["generic", { binding: "pathname-spawn", run: async () => heldExited(VERSION_STDOUT) }],
    ["binding without run", { binding: WINDOWS_CLAUDE_HELD_CONTEXT_BINDING }],
  ];
  for (const [name, runner] of cases) {
    const fs = trustedFs();
    const observation = await observeWindowsNativeClaudeHeldContextInventoryFixture(request({ fs, runner }));
    assert.deepEqual(observation, unknownOf("runner-unavailable"), name);
    assert.equal(fs.lstatCalls.length + fs.openCalls.length, 0, `${name}: nothing observed`);
  }
});

test("the production entry observes only through the native filesystem, platform, and clock", async () => {
  const calls: HeldCall[] = [];
  const base = request({ runner: heldRunner(bothLegs(), calls) });
  const { fs: _fs, platform: _platform, clock: _clock, ...production } = base;
  for (const seam of [{ fs: trustedFs() }, { platform: WIN32 }, { clock: () => START }]) {
    const observation = await observeWindowsNativeClaudeHeldContextInventory({ ...production, ...seam } as WindowsClaudeHeldContextInventoryRequest);
    assert.deepEqual(observation, unknownOf("invalid-request", "native"), Object.keys(seam)[0]);
  }
  // Without seams, a structural stub is still not the reviewed native runner.
  const native = await observeWindowsNativeClaudeHeldContextInventory(production as WindowsClaudeHeldContextInventoryRequest);
  assert.deepEqual(native, unknownOf("runner-unavailable", "native"));
  assert.equal(calls.length, 0, "no leg runs through an unreviewed driver");
  // The reviewed runner reaches this host's real filesystem: the fixture paths are not
  // a trusted chain here (or the host is not Windows), so nothing is run.
  const reviewed = await observeWindowsNativeClaudeHeldContextInventory({
    ...production, runner: createWindowsClaudeHeldContextRunner({ powershellPath: POWERSHELL }),
  } as WindowsClaudeHeldContextInventoryRequest);
  assert.equal(reviewed.observation, "unknown");
  assert.equal(reviewed.source, "native");
  if (process.platform !== "win32") assert.deepEqual(reviewed, unknownOf("unsupported-platform", "native"));
  // The fixture entry never accepts a missing filesystem.
  assert.deepEqual(await observeWindowsNativeClaudeHeldContextInventoryFixture({ ...production } as WindowsClaudeHeldContextInventoryFixtureRequest),
    unknownOf("invalid-request"));
  // The older resolver's production entry still refuses as before.
  assert.deepEqual(await resolveWindowsNativeClaudeDaemonInventory({
    file: FILE, identity: IDENTITY, env: { ...SOURCE_ENV }, cwd: DIR, sessionId: SESSION, workspace: WORKSPACE,
    platform: WIN32, fs: trustedFs(), runner: { binding: "exact-image-no-fallback", run: async () => ({ exactChild: "not-created" }) },
  }), { outcome: "unavailable", reason: "inventory-context-unproven" });
});

test("the native entry requires the reviewed native runner instance, refused before anything is observed or invoked", async () => {
  let spawns = 0;
  const seamed = createWindowsClaudeHeldContextRunner({
    powershellPath: POWERSHELL,
    spawn: () => { spawns += 1; throw new Error("never spawned"); },
  });
  const stubCalls: HeldCall[] = [];
  const cases: Array<[string, unknown]> = [
    ["correctly labelled stub", heldRunner(bothLegs(), stubCalls)],
    ["reviewed runner with an injected spawn", seamed],
    ["reviewed runner with an injected nonce", createWindowsClaudeHeldContextRunner({ powershellPath: POWERSHELL, nonce: () => NONCE })],
    ["copy of a reviewed runner", { ...createWindowsClaudeHeldContextRunner({ powershellPath: POWERSHELL }) }],
    ["version-only reviewed runner", createWindowsClaudeVersionRunner({ powershellPath: POWERSHELL })],
  ];
  for (const [name, runner] of cases) {
    const { fs: _fs, platform: _platform, clock: _clock, ...production } = request({ runner });
    const observation = await observeWindowsNativeClaudeHeldContextInventory(production as WindowsClaudeHeldContextInventoryRequest);
    assert.deepEqual(observation, unknownOf("runner-unavailable", "native"), name);
  }
  assert.equal(stubCalls.length, 0, "the stub is never invoked");
  assert.equal(spawns, 0, "nothing is spawned");
  // The same stub still drives the fixture entry, which is labelled and can issue nothing.
  const fixture = await observeWith(bothLegs());
  assert.equal(fixture.observation.source, "fixture");
  // There is no public registrar: membership lives in the runner module's own private registry.
  assert.equal("claimWindowsClaudeHeldContextNativeRunnerRegistrar" in inventoryModule, false);
  const untrusted = createWindowsClaudeHeldContextRunner({ powershellPath: String.raw`C:\Fixture\System32\WindowsPowerShell\v1.0\powershell.exe` });
  for (const runner of [heldRunner(bothLegs()), seamed, { ...untrusted }]) {
    assert.equal(isReviewedWindowsClaudeHeldContextRunner(runner), false);
  }
  // A default factory instance for a shape-matching but untrusted helper path is not the reviewed
  // native runner on Windows (off Windows the platform refuses it first; nothing runs either way).
  const { fs: _fs, platform: _platform, clock: _clock, ...production } = request({ runner: untrusted });
  assert.deepEqual(await observeWindowsNativeClaudeHeldContextInventory(production as WindowsClaudeHeldContextInventoryRequest),
    unknownOf(process.platform === "win32" ? "runner-unavailable" : "unsupported-platform", "native"));
  const root = join(__dirname, "..", "..", "src");
  const mentions: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) { walk(child); continue; }
      if (entry.name.endsWith(".ts") && readFileSync(child, "utf8").includes("claimWindowsClaudeHeldContextNativeRunnerRegistrar")) mentions.push(entry.name);
    }
  };
  walk(root);
  assert.deepEqual(mentions, [], "no registrar remains anywhere");
});

/* ------------------------------------------------------- closed receipts */

test("anything but an exact closed successful receipt for this spec stays unknown", async () => {
  const late = START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;
  const cases: Array<[string, unknown, string]> = [
    ["unsettled", { exactChild: "unsettled" }, "runner-unsettled"],
    ["spawn-uncertain", { exactChild: "spawn-uncertain" }, "runner-unsettled"],
    ["not-created", { exactChild: "not-created" }, "runner-refused"],
    ["context-lost", { exactChild: "context-lost", ownedHandles: "closed", descendants: "witnessed-empty" }, "held-context-lost"],
    ["context-lost with open handles", { exactChild: "context-lost", ownedHandles: "open", descendants: "witnessed-empty" }, "runner-unsettled"],
    ["held count too low", heldExited("", { heldContext: evidence(HELD_OBJECTS - 1) }), "runner-unsettled"],
    ["held count too high", heldExited("", { heldContext: evidence(HELD_OBJECTS + 1) }), "runner-unsettled"],
    ["authority claimed", heldExited("", { heldContext: evidence(HELD_OBJECTS, { authority: "attach" }) }), "runner-unsettled"],
    ["checkpoint missing", heldExited("", { heldContext: evidence(HELD_OBJECTS, { checkpoints: ["before-create", "before-resume"] }) }), "runner-unsettled"],
    ["version-only receipt shape", (() => { const receipt = heldExited(""); delete receipt.heldContext; return receipt; })(), "runner-unsettled"],
    ["owned handles open", heldExited("", { ownedHandles: "open" }), "runner-unsettled"],
    ["teardown unproven", heldExited("", { descendants: "unproven" }), "runner-unsettled"],
    ["unknown kind", heldExited("", { kind: "stopped" }), "runner-unsettled"],
    ["not an object", "exited", "runner-unsettled"],
    ["capture after arrival (and at the deadline)", heldExited("", { captureCompletedAt: late }), "runner-unsettled"],
    ["timeout kind", heldExited("", { kind: "timeout", stdout: "" }), "LEG-timeout"],
    ["abnormal exit", heldExited("", { kind: "abnormal-exit", stdout: "" }), "LEG-abnormal-exit"],
    ["terminated before resume", { exactChild: "terminated-before-resume", ownedHandles: "closed", descendants: "witnessed-empty" }, "LEG-launch-unverified"],
  ];
  for (const leg of ["version", "inventory"] as const) {
    for (const [name, receipt, reason] of cases) {
      const answer: HeldAnswer = (call) => call.spec.leg === leg
        ? receipt
        : heldExited(call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT);
      const { calls, observation } = await observeWith(answer);
      assert.deepEqual(observation, unknownOf(reason.replace("LEG", leg)), `${leg}: ${name}`);
      assert.equal(calls.length, leg === "version" ? 1 : 2, `${leg}: ${name}: no later leg`);
    }
  }
  // A rejecting or throwing runner was invoked: its child's fate is unknown.
  for (const run of [async () => { throw new Error("boom"); }, () => { throw new Error("sync"); }]) {
    const runner = { binding: WINDOWS_CLAUDE_HELD_CONTEXT_BINDING, run };
    assert.deepEqual(await observeWindowsNativeClaudeHeldContextInventoryFixture(request({ runner })), unknownOf("runner-unsettled"));
  }
  // A possible capture (no later than arrival) at or past the deadline is a timeout.
  for (const leg of ["version", "inventory"] as const) {
    let now = START;
    const { observation } = await observeWith((call) => {
      if (call.spec.leg !== leg) return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT);
      now = late + 1;
      return heldExited("", { captureCompletedAt: late });
    }, { clock: () => now });
    assert.deepEqual(observation, unknownOf(`${leg}-timeout`), `${leg}: capture at the deadline`);
  }
  // An unadmitted build never reads the inventory.
  const old = await observeWith((call) => heldExited(call.spec.leg === "version" ? "2.1.335 (Claude Code)\n" : INVENTORY_STDOUT));
  assert.deepEqual(old.observation, unknownOf("unverified-build"));
  assert.equal(old.calls.length, 1);
});

test("a capture instant later than the receipt's arrival is impossible, so the leg stays unknown", async () => {
  for (const leg of ["version", "inventory"] as const) {
    const { calls, observation } = await observeWith((call) => heldExited(
      call.spec.leg === "version" ? VERSION_STDOUT : inventory(),
      call.spec.leg === leg ? { captureCompletedAt: START + 500 } : {},
    ));
    assert.deepEqual(observation, unknownOf("runner-unsettled"), `${leg}: future capture`);
    assert.equal(calls.length, leg === "version" ? 1 : 2);
  }
  // Not even an empty inventory (an absence) is published from such a receipt; a
  // capture before the leg started is still a timeout, as before.
  const early = await observeWith((call) => heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory(), { captureCompletedAt: START - 1 }));
  assert.deepEqual(early.observation, unknownOf("version-timeout"));
  // A capture exactly at arrival on an advancing clock is accepted.
  let now = START;
  const advancing = await observeWith((call) => {
    now += 10;
    return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory(), { captureCompletedAt: now });
  }, { clock: () => now });
  assert.equal(advancing.observation.observation, "held-context-inventory", JSON.stringify(advancing.observation));
});

test("a cancelled, never-answering, or late leg is unknown, never stopped", async () => {
  // Aborted before anything: clean, and nothing is observed or run.
  const already = new AbortController();
  already.abort();
  const before = await observeWith(bothLegs(), { signal: already.signal });
  assert.deepEqual(before.observation, unknownOf("aborted"));
  assert.equal(before.calls.length, 0);

  // Aborted while the inventory leg is in flight and never answers.
  const controller = new AbortController();
  const inFlight = await observeWith(bothLegs((call) => {
    assert.equal(call.signal, controller.signal);
    queueMicrotask(() => controller.abort());
    return new Promise(() => undefined);
  }), { signal: controller.signal });
  assert.deepEqual(inFlight.observation, unknownOf("runner-unsettled"));

  // A receipt that finishes past the cleanup budget is not evidence, even an exact one.
  let now = START;
  const lateAnswer = await observeWith(bothLegs(() => {
    now = START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS + WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS + 1;
    return heldExited(INVENTORY_STDOUT);
  }), { clock: () => now });
  assert.deepEqual(lateAnswer.observation, unknownOf("runner-unsettled"));

  // An exact receipt answered inside the budget but after the deadline publishes nothing.
  now = START;
  const pastDeadline = await observeWith(bothLegs(() => {
    now = START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;
    return heldExited(INVENTORY_STDOUT);
  }), { clock: () => now });
  assert.equal(pastDeadline.observation.observation, "unknown");
  assert.ok(["timeout", "inventory-timeout"].includes((pastDeadline.observation as { reason: string }).reason));
});

/* ------------------------------------------------------ context admission */

test("missing, malformed, or unrepresentable context is unknown and runs nothing", async () => {
  const cases: Array<[string, (fs: FakeFs) => void, Overrides, string]> = [
    ["missing configuration", (fs) => fs.objects.delete(CONFIG_FILE), {}, "config-uninitialized"],
    ["empty configuration", (fs) => fs.objects.set(CONFIG_FILE, file(700, 0n)), {}, "config-uninitialized"],
    ["missing anchor", (fs) => fs.objects.delete(`${WORKSPACE}\\${ANCHOR}`), {}, "workspace-anchor-unproven"],
    ["linked anchor", (fs) => fs.objects.set(`${WORKSPACE}\\${ANCHOR}`, { ...file(202, 10n), kind: "link" }), {}, "workspace-anchor-unproven"],
    ["anchor reached through a reparse point", (fs) => fs.reparseTargets.set(`${WORKSPACE}\\${ANCHOR}`, "D:\\elsewhere"), {}, "workspace-anchor-unproven"],
    ["anchor on another volume", (fs) => fs.objects.set(`${WORKSPACE}\\${ANCHOR}`, { ...file(202, 10n), dev: 8n }), {}, "workspace-anchor-unproven"],
    ["missing workspace", (fs) => fs.objects.delete(WORKSPACE), {}, "workspace-path-unproven"],
    ["workspace junction", (fs) => fs.reparseTargets.set("C:\\work", "D:\\real-work"), {}, "workspace-path-unproven"],
    ["workspace is a file", (fs) => fs.objects.set(WORKSPACE, file(201, 1n)), {}, "workspace-path-unproven"],
    ["config-dir junction", (fs) => fs.reparseTargets.set(CONFIG_DIR, "D:\\cfg"), {}, "config-path-unproven"],
    ["image ancestor not canonically spelled", (fs) => fs.reparseTargets.set("C:\\Users\\dev\\AppData", "C:\\Users\\dev\\APPDATA"), {}, "untrusted-path"],
    ["image not canonically spelled", (fs) => fs.reparseTargets.set(FILE, `${DIR}\\Claude.exe`), {}, "untrusted-target"],
    ["image fingerprint mismatch", () => undefined, { identity: { ...IDENTITY, ctimeNs: CTIME + 100n } }, "target-identity-mismatch"],
    ["not FILETIME-exact", (fs) => fs.objects.set(CONFIG_FILE, { ...file(700, 3n), mtimeNs: MTIME + 1n }), {}, "inventory-context-unproven"],
    ["id beyond u64", (fs) => fs.objects.set(WORKSPACE, { ...dir(201), ino: 1n << 64n }), {}, "inventory-context-unproven"],
    ["anchor with a separator", () => undefined, { workspaceAnchor: "sub\\README.md" }, "invalid-request"],
    ["anchor dot-dot", () => undefined, { workspaceAnchor: ".." }, "invalid-request"],
    ["empty anchor", () => undefined, { workspaceAnchor: "" }, "invalid-request"],
    ["no anchor", () => undefined, { workspaceAnchor: undefined }, "invalid-request"],
    ["identity beyond u64", () => undefined, { identity: { ...IDENTITY, ino: 1n << 64n } }, "invalid-request"],
    ["cwd is not the image parent", () => undefined, { cwd: WORKSPACE }, "invalid-request"],
    ["no working-directory mode (never defaulted)", () => undefined, { cwdMode: undefined }, "invalid-request"],
    ["unknown working-directory mode", () => undefined, { cwdMode: "inherit" }, "invalid-request"],
    ["held-workspace from the image parent", () => undefined, { cwdMode: "held-workspace", cwd: DIR }, "invalid-request"],
    ["held-workspace from a case variant", () => undefined, { cwdMode: "held-workspace", cwd: "C:\\work\\Project" }, "invalid-request"],
    ["held-workspace from a trailing separator", () => undefined, { cwdMode: "held-workspace", cwd: `${WORKSPACE}\\` }, "invalid-request"],
    ["held-workspace from the workspace's parent", () => undefined, { cwdMode: "held-workspace", cwd: "C:\\work" }, "invalid-request"],
    ["held-workspace with no cwd", () => undefined, { cwdMode: "held-workspace", cwd: undefined }, "invalid-request"],
    ["hook marker in the environment", () => undefined, { env: { ...SOURCE_ENV, [NATIVE_HOOK_BOOTSTRAP_ENV.toLowerCase()]: "1" } }, "invalid-request"],
    ["non-Windows host", () => undefined, { platform: "linux" }, "unsupported-platform"],
  ];
  for (const [name, mutate, overrides, reason] of cases) {
    const fs = trustedFs();
    mutate(fs);
    const { calls, observation } = await observeWith(bothLegs(), { ...overrides, fs });
    assert.deepEqual(observation, unknownOf(reason), name);
    assert.equal(calls.length, 0, `${name}: no leg runs`);
  }
});

test("context that changes between or after legs is stale and stays unknown", async () => {
  const cases: Array<[string, "version" | "inventory", (fs: FakeFs) => void, string]> = [
    ["configuration stamp after the build check", "version", (fs) => fs.objects.set(CONFIG_FILE, { ...file(700, 3n), mtimeNs: MTIME + 100n }), "config-mutated"],
    ["configuration removed after the build check", "version", (fs) => fs.objects.delete(CONFIG_FILE), "config-mutated"],
    ["anchor replaced after the build check", "version", (fs) => fs.objects.set(`${WORKSPACE}\\${ANCHOR}`, file(299, 10n)), "inventory-context-unproven"],
    ["workspace replaced after the build check", "version", (fs) => fs.objects.set(WORKSPACE, dir(298)), "inventory-context-unproven"],
    ["image replaced after the build check", "version", (fs) => fs.objects.set(FILE, file(9002, 8192n, pe())), "target-changed"],
    ["configuration stamp after the inventory", "inventory", (fs) => fs.objects.set(CONFIG_FILE, { ...file(700, 3n), ctimeNs: CTIME + 100n }), "config-mutated"],
    ["anchor replaced after the inventory", "inventory", (fs) => fs.objects.set(`${WORKSPACE}\\${ANCHOR}`, file(299, 10n)), "inventory-context-unproven"],
    ["configuration birth time only, after the inventory", "inventory", (fs) => fs.objects.set(CONFIG_FILE, { ...file(700, 3n), birthtimeNs: BTIME + 100n }), "config-mutated"],
    ["configuration birth time only, after the build check", "version", (fs) => fs.objects.set(CONFIG_FILE, { ...file(700, 3n), birthtimeNs: BTIME + 100n }), "config-mutated"],
    ["image ancestor respelled (case only) after the build check", "version", (fs) => fs.reparseTargets.set("C:\\Users\\dev\\AppData", "C:\\Users\\dev\\APPDATA"), "target-changed"],
    ["image respelled (case only) after the inventory", "inventory", (fs) => fs.reparseTargets.set(FILE, `${DIR}\\Claude.exe`), "target-changed"],
  ];
  for (const [name, leg, mutate, reason] of cases) {
    const fs = trustedFs();
    const { calls, observation } = await observeWith((call) => {
      if (call.spec.leg === leg) mutate(fs);
      return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT);
    }, { fs });
    assert.deepEqual(observation, unknownOf(reason), name);
    assert.equal(calls.length, leg === "version" ? 1 : 2, `${name}: no leg after a stale context`);
  }
});

test("a seam that reuses and mutates one stat object cannot move the observed baseline", async () => {
  const fs = trustedFs();
  // The same object for every lstat of the selected configuration file.
  const shared: WindowsFileFacts = { kind: "file", dev: 7n, ino: 700n, size: 3n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME };
  const lstat = fs.lstat.bind(fs);
  fs.lstat = async (path: string) => path === CONFIG_FILE ? shared : lstat(path);
  const { calls, observation } = await observeWith((call) => {
    if (call.spec.leg === "inventory") (shared as { birthtimeNs: bigint }).birthtimeNs = BTIME + 100n;
    return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : INVENTORY_STDOUT);
  }, { fs });
  assert.deepEqual(observation, unknownOf("config-mutated"));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.spec.config.fileIdentity.birthtimeNs, BTIME, "the spec kept the value observed before either leg");
});

test("a deadline clock that stops being finite or runs backwards fails closed", async () => {
  // Becomes NaN while the (otherwise exact) empty-inventory receipt is being decoded.
  let now = START;
  const nan = await observeWith((call) => {
    const receipt = heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory());
    if (call.spec.leg !== "inventory") return receipt;
    const stdout = receipt.stdout;
    Object.defineProperty(receipt, "stdout", { enumerable: true, get: () => { now = Number.NaN; return stdout; } });
    return receipt;
  }, { clock: () => now });
  assert.deepEqual(nan.observation, unknownOf("runner-unsettled"), "never no-process-printed");
  // Runs backwards after the build check.
  now = START + 100;
  const backwards = await observeWith((call) => {
    if (call.spec.leg === "version") now = START;
    return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory(), { captureCompletedAt: START });
  }, { clock: () => now });
  assert.deepEqual(backwards.observation, unknownOf("runner-unsettled"));
  // Invalid before anything was invoked: nothing runs.
  for (const reading of [Number.NaN, Number.POSITIVE_INFINITY, "1000" as unknown as number]) {
    const early = await observeWith(bothLegs(), { clock: () => reading });
    assert.deepEqual(early.observation, unknownOf("invalid-request"), String(reading));
    assert.equal(early.calls.length, 0);
  }
});

test("malformed filesystem facts observed after a leg are unproven, never a matching stamp", async () => {
  const fs = trustedFs();
  // A same-digit string serializes exactly like the original inode.
  const { calls, observation } = await observeWith((call) => {
    if (call.spec.leg === "inventory") fs.objects.set(CONFIG_DIR, { ...dir(500), ino: String(500n) as unknown as bigint });
    return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory());
  }, { fs });
  assert.deepEqual(observation, unknownOf("config-path-unproven"), "never no-process-printed");
  assert.equal(calls.length, 2);
  // An unknown kind is just as malformed.
  const kindFs = trustedFs();
  const kind = await observeWith((call) => {
    if (call.spec.leg === "inventory") kindFs.objects.set(CONFIG_DIR, { ...dir(500), kind: "junction" as unknown as "directory" });
    return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory());
  }, { fs: kindFs });
  assert.deepEqual(kind.observation, unknownOf("config-path-unproven"));
});

test("the deadline is sampled again at publication, after synchronous classification", async () => {
  const deadline = START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;
  // Count the samples of one exact empty-inventory observation, noting which follow the inventory leg.
  const samples: number[] = [];
  let legs = 0;
  const counted = await observeWith((call) => {
    legs += 1;
    return heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory());
  }, { clock: () => { samples.push(legs); return START; } });
  assert.equal(counted.observation.observation, "held-context-inventory", JSON.stringify(counted.observation));
  const total = samples.length;
  assert.ok(total >= 2 && samples[total - 1] === 2 && samples[total - 2] === 2, "the last two samples follow the inventory leg");
  // In bounds through the pre-classification sample; at the deadline only on the publication sample.
  let index = 0;
  const atPublication = await observeWith(
    (call) => heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory()),
    { clock: () => { index += 1; return index >= total ? deadline : START; } },
  );
  assert.deepEqual(atPublication.observation, unknownOf("inventory-timeout"), "never no-process-printed");
  assert.equal(index, total, "no further sample after the publication check");
  assert.equal(atPublication.calls.length, 2);
  // The pre-classification sample still refuses on its own.
  index = 0;
  const beforeClassification = await observeWith(
    (call) => heldExited(call.spec.leg === "version" ? VERSION_STDOUT : inventory()),
    { clock: () => { index += 1; return index >= total - 1 ? deadline : START; } },
  );
  assert.deepEqual(beforeClassification.observation, unknownOf("inventory-timeout"));
  assert.equal(index, total - 1);
});

/* ------------------------------------------------------------ structure */

// A quote-independent reference to the producer module. The negative lookahead
// keeps the neutral shape module ("...-inventory-shape") a distinct name, so this
// matches the producer itself in any load form: a double- or single-quoted import,
// a namespace import, a re-export, a `require`, or a dynamic `import`.
const inventoryProducerReference = /native-windows-claude-daemon-inventory(?![\w-])/u;

test("one shared argv literal and no import cycle", () => {
  assert.equal(WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS, SHARED_INVENTORY_ARGS);
  assert.equal(WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS, SHARED_INVENTORY_ARGS);
  assert.equal(WINDOWS_CLAUDE_HELD_CONTEXT_ARGS.inventory, SHARED_INVENTORY_ARGS);
  assert.deepEqual(SHARED_INVENTORY_ARGS, ["agents", "--json", "--all"]);
  assert.ok(Object.isFrozen(SHARED_INVENTORY_ARGS));
  const src = join(__dirname, "..", "..", "src", "session-host");
  const code = (name: string): string => readFileSync(join(src, name), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  const args = code("native-windows-claude-agents-inventory-args.ts");
  assert.doesNotMatch(args, /\bimport\b|require\(/u, "the shared literal module imports nothing");
  assert.doesNotMatch(code("native-windows-claude-held-context-contract.ts"), /native-windows-claude-daemon-inventory/u,
    "the contract no longer imports the inventory module");
  const inventory = code("native-windows-claude-daemon-inventory.ts");
  assert.match(inventory, /from "\.\/native-windows-claude-held-context-contract"/u);
  // Its one runner import is the reviewed-instance check; it constructs no runner and starts nothing itself.
  assert.match(inventory, /import \{ isReviewedWindowsClaudeHeldContextRunner \} from "\.\/native-windows-claude-held-context-runner";/u);
  assert.doesNotMatch(inventory, /createWindowsClaudeHeldContextRunner|native-windows-claude-version-runner|\bspawn(?:Sync)?\s*\(|execFileSync|execSync|(?<![.\w])exec\s*\(|shell:\s*true|powershell|cmd\.exe|node-pty/iu,
    "the producer composes no runner, renders no shell, and starts no process beyond the one exact-job read below");
  // The producer's one and only process effect is the ordinary exact-job read's
  // bounded direct inventory run: the allowed `execFile` import is the producer's
  // ONLY child-process dependency, it has one call site, and no other process API
  // appears. The held-context observation path therefore stays runner-only.
  assert.match(inventory, /^import \{ execFile \} from "node:child_process";$/mu, "it imports execFile alone");
  // Any further `child_process` reference in the comment-stripped producer — a
  // `require("node:child_process").fork(...)`, a second or namespace import, or a
  // bare `require("child_process")` — raises this count above one.
  assert.equal([...inventory.matchAll(/child_process/gu)].length, 1,
    "the pinned execFile import is the producer's only child-process module reference");
  assert.equal([...inventory.matchAll(/\bexecFile\s*\(/gu)].length, 1, "one execFile call site in the whole producer");
  // The exact-job reader itself: the shared frozen inventory argv, one bounded
  // same-profile run in the caller's workspace, and a signal-0 liveness check.
  const exactJobStart = inventory.indexOf("export async function readWindowsClaudeAgentJob(");
  assert.notEqual(exactJobStart, -1, "the ordinary exact-job reader exists");
  const exactJobEnd = inventory.slice(exactJobStart).search(/\r?\n\}\r?\n/u);
  assert.notEqual(exactJobEnd, -1, "the ordinary exact-job reader body ends");
  const exactJobRead = inventory.slice(exactJobStart, exactJobStart + exactJobEnd);
  assert.match(exactJobRead, /execFile\(request\.file, \[\.\.\.WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS\],/u, "it runs the shared frozen inventory argv");
  assert.match(exactJobRead, /cwd: request\.workspace/u);
  assert.match(exactJobRead, /shell: false/u);
  assert.match(exactJobRead, /windowsHide: true/u);
  assert.match(exactJobRead, /timeout: WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS/u);
  assert.match(exactJobRead, /maxBuffer: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES/u);
  // Same-profile environment: the reader binds the selected configuration from
  // the caller's env, builds the inventory leg environment for that configuration,
  // and hands exactly that environment (plus the workspace `PWD`) to the run, so
  // the child never inherits the host environment and queries another configuration.
  assert.match(exactJobRead, /const config = selectWindowsClaudeDaemonConfig\(request\.env\);/u,
    "the configuration basis comes from the caller's env");
  assert.match(exactJobRead, /const env = buildWindowsClaudeDaemonLegEnvironment\(request\.env, "inventory", config\);/u,
    "the leg environment is built for that configuration and the inventory leg");
  assert.match(exactJobRead, /env: \{ \.\.\.env, PWD: request\.workspace \},/u,
    "the run receives the pinned leg environment, never the host environment");
  assert.equal([...exactJobRead.matchAll(/^\s*env:/gmu)].length, 1, "one environment option, the pinned leg environment");
  assert.deepEqual([...exactJobRead.matchAll(/process\.kill\(([^)]*)\)/gu)].map((match) => match[1].replace(/\s+/gu, " ")), ["job.pid, 0"],
    "its only signal is the signal-0 liveness check");
  // The ordinary path runs no version probe, no held-context leg, and no selection commitment.
  assert.doesNotMatch(exactJobRead, /WINDOWS_CLAUDE_VERSION|windowsExactImageRun|classifyWindowsNativeExecutable|HeldContext|AttachSelector|retainWindowsClaudeAttachSelector/u,
    "the exact-job read starts the bounded inventory command and nothing else");
  // No cycle: neither held-context module, nor the shape module, imports the inventory module.
  for (const name of ["native-windows-claude-held-context-runner.ts", "native-windows-claude-held-context-contract.ts", "native-windows-claude-daemon-inventory-shape.ts"]) {
    assert.doesNotMatch(code(name), inventoryProducerReference, name);
  }
  const shape = code("native-windows-claude-daemon-inventory-shape.ts");
  assert.deepEqual([...shape.matchAll(/from "([^"]+)"/gu)].map((match) => match[1]), ["node:path", "./native-windows-claude-version-probe"]);
  // The moved names are re-exported unchanged.
  for (const name of ["WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS", "WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES",
    "buildWindowsClaudeDaemonLegEnvironment", "selectWindowsClaudeDaemonConfig", "windowsClaudeDaemonDirectoryPath"]) {
    assert.ok(name in inventoryModule, name);
  }
});

test("inert: no product path imports the producer, its contract, or the shared literal", () => {
  const root = join(__dirname, "..", "..", "src");
  // Exemptions bind to canonical src/session-host paths, never to basenames: a
  // same-named file elsewhere under src inherits no exemption.
  const sessionHostPath = (name: string): string => join(root, "session-host", name);
  // The attach-selector commitment module is the private retention sink: the
  // producer registers a native held-workspace live selector into it through a
  // one-shot provenance proof, and no selector getter exists. The commitment
  // module dynamically loads only that proof verifier; it starts and contacts
  // nothing, and no OTHER product path imports it (asserted below), so the
  // producer stays inert.
  const commitment = "native-windows-claude-attach-selector-commitment.ts";
  const allowed = new Set([
    "native-windows-claude-daemon-inventory.ts",
    "native-windows-claude-held-context-contract.ts",
    "native-windows-claude-held-context-runner.ts",
    // The inert attach client reuses the runner's binders; its own suite checks there is no product caller.
    "native-windows-claude-held-context-attach-client.ts",
    // The inert held attach coordinator composes the commitment and the attach
    // client; its own suite checks there is no product caller.
    "native-windows-claude-held-attach-coordinator.ts",
    // The inert held attach ConPTY adapter claims one issued grant and renders
    // its pinned context; its own suite checks there is no product caller.
    "native-windows-claude-held-attach-conpty.ts",
    "native-windows-claude-agents-inventory-args.ts",
    "native-windows-claude-daemon-inventory-shape.ts",
    commitment,
  ].map(sessionHostPath));
  // The ordinary Windows launcher is the one product caller, and only of the
  // exact-job reader: `readWindowsClaudeAgentJob`, the fixed bounded same-profile
  // direct inventory run. The strict held runner, selector, and artifact surface
  // stays unreachable from it, so the held-context producer stays inert.
  const ordinaryCaller = sessionHostPath("native-cli-launch.ts");
  const strictSurface = /native-windows-claude-held-context-|native-windows-claude-held-attach-|native-windows-claude-agents-inventory-args|native-windows-claude-daemon-inventory-shape|native-windows-claude-attach-selector-commitment|observeWindowsNativeClaudeHeldContextInventory|resolveWindowsNativeClaudeDaemonInventory|previewWindowsClaudeDaemonAttachInvocation|readWindowsClaudeDaemonProcessIncarnation|retainWindowsClaudeAttachSelector|WINDOWS_CLAUDE_HELD_CONTEXT|WindowsClaudeHeldContext/u;
  const offenders: string[] = [];
  const ordinaryCallers: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) { walk(child); continue; }
      if (!entry.name.endsWith(".ts") || allowed.has(child)) continue;
      const text = readFileSync(child, "utf8");
      const productCode = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
      if (!inventoryProducerReference.test(productCode)
        && !/native-windows-claude-daemon-inventory-shape|native-windows-claude-agents-inventory-args|native-windows-claude-held-context-|observeWindowsNativeClaudeHeldContextInventory/u.test(text)) continue;
      if (child !== ordinaryCaller) { offenders.push(child); continue; }
      ordinaryCallers.push(child);
      // The launcher's ONLY reference to the producer module is the runtime named
      // import of the exact-job reader. A namespace import, a re-export, a
      // `require`, or a dynamic `import` of the same module would reach the
      // re-exported shared literal and the strict held-context surface through it,
      // so the comment-stripped launcher may mention that module exactly once.
      assert.match(productCode, /^import \{ readWindowsClaudeAgentJob \} from "\.\/native-windows-claude-daemon-inventory";$/mu,
        "the launcher's one reference is the runtime named import of the exact-job reader");
      assert.equal([...productCode.matchAll(/native-windows-claude-daemon-inventory/gu)].length, 1,
        "the launcher loads the producer module exactly once and never namespace-imports, re-exports, requires, or dynamically imports it");
      assert.doesNotMatch(productCode, strictSurface,
        "the ordinary launcher never reaches the strict held-context producer, its contract, the shared literal, or the retention sink");
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
  assert.deepEqual(ordinaryCallers, [ordinaryCaller],"the ordinary launcher is the only product caller of the producer");
  // The retention sink starts no process, opens no provider contact, and
  // infers no daemon identity.
  const commitmentCode = readFileSync(join(root, "session-host", commitment), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  assert.doesNotMatch(commitmentCode,
    /child_process|node-pty|spawn\(|execFile|CreateProcess|OpenProcess|GetProcessTimes|QueryFullProcessImageName/u,
    "the retention sink starts and contacts no process");
  // The producer, the inert held attach coordinator, and the inert held attach
  // ConPTY adapter (which only claims an issued grant) are the ONLY importers:
  // the private retention sink is not reachable from any product activation
  // path (the coordinator and adapter suites assert nothing imports them).
  const importers: string[] = [];
  const walkImporters = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) { walkImporters(child); continue; }
      if (!entry.name.endsWith(".ts")) continue;
      // Quote-independent and comment-stripped: any load form of the sink module
      // (a double- or single-quoted import under any binding name, a re-export, a
      // `require`, or a dynamic `import`) counts, so an ordinary launcher
      // dependency cannot reach the private selector through a differently
      // written import.
      const productCode = readFileSync(child, "utf8")
        .replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
      if (/native-windows-claude-attach-selector-commitment(?![\w-])/u.test(productCode)) importers.push(child);
    }
  };
  walkImporters(root);
  assert.deepEqual(importers.sort(), [
    "native-windows-claude-daemon-inventory.ts", "native-windows-claude-held-attach-conpty.ts", "native-windows-claude-held-attach-coordinator.ts",
  ].map(sessionHostPath).sort(), "only the inert producer, the inert coordinator, and the inert held attach ConPTY adapter import the private retention sink");
});

/* ----------------------------------------- attach-selector commitment cases */

function commitTarget(overrides: Partial<WindowsClaudeAttachSelectorCommitmentTarget> = {}): WindowsClaudeAttachSelectorCommitmentTarget {
  return {
    launchId: COMMIT_LAUNCH_ID,
    workspace: COMMIT_WORKSPACE,
    slotId: COMMIT_SLOT,
    providerConversationId: SESSION,
    ...overrides,
  };
}

function commitRoute(overrides: Record<string, unknown> = {}): NativeClaudeAttachRoute {
  return {
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    launchId: COMMIT_LAUNCH_ID,
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    launchSecretSha256: "a".repeat(64),
    workspace: COMMIT_WORKSPACE,
    slotId: COMMIT_SLOT,
    providerConversationId: SESSION,
    ownerConversationId: SESSION,
    mcpBootstrap: COMMIT_MCP_BOOTSTRAP,
    statusBootstrap: COMMIT_STATUS_BOOTSTRAP,
    ...overrides,
  } as unknown as NativeClaudeAttachRoute;
}

function commitLoaded(value: NativeClaudeAttachRoute): NativeClaudeAttachRouteReadResult {
  return { status: "loaded", route: value };
}

function commitReaderFor(value: NativeClaudeAttachRoute | NativeClaudeAttachRouteReadResult): WindowsClaudeAttachSelectorRouteReader {
  return async () => (value && typeof value === "object" && "status" in value ? value : commitLoaded(value));
}

const commitFacts = (overrides: Record<string, unknown> = {}) => ({
  selector: SHORT,
  sessionId: SESSION,
  workspace: COMMIT_WORKSPACE,
  providerVersion: "2.1.336",
  image: COMMIT_IMAGE,
  configStamp: "stamp",
  issuedAtMs: 1_000,
  ...overrides,
});

/** A hand-built held-context observation. Only the discriminant fields matter to the commitment. */
function commitObservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    observation: "held-context-inventory",
    source: "native",
    authority: "none",
    limits: { probeCwd: "held-workspace" },
    row: { state: "process-printed" },
    ...overrides,
  };
}

test("commitment evaluator: the exact tuple, launch reference, generation, and freshness all commit", () => {
  const result = evaluateWindowsClaudeAttachSelectorBinding({
    facts: commitFacts(), target: commitTarget(), route: commitRoute(), now: 1_000 + 4_999, maxAgeMs: 5_000,
  });
  assert.deepEqual(result, { ok: true, bootstrapGeneration: COMMIT_GENERATION });
});

test("commitment evaluator: each tuple part, the launch reference, and the generation are required", () => {
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts(), target: commitTarget({ slotId: "slot-2" }), route: commitRoute(), now: 1_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "route-mismatch" },
  );
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({
      facts: commitFacts(), target: commitTarget(), route: commitRoute({ providerConversationId: "11111111-2222-4333-8444-555555555555" }), now: 1_000, maxAgeMs: 5_000,
    }),
    { ok: false, reason: "route-mismatch" },
  );
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({
      facts: commitFacts(), target: commitTarget(), route: commitRoute({ launchId: "ffffffffffffffffffffffffffffffff" }), now: 1_000, maxAgeMs: 5_000,
    }),
    { ok: false, reason: "route-mismatch" },
  );
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({
      facts: commitFacts(),
      target: commitTarget(),
      route: commitRoute({ mcpBootstrap: { ...COMMIT_MCP_BOOTSTRAP, generation: COMMIT_OTHER_GENERATION } }),
      now: 1_000,
      maxAgeMs: 5_000,
    }),
    { ok: false, reason: "route-mismatch" },
  );
});

test("commitment evaluator: the observation's session and workspace must equal the target's", () => {
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts({ sessionId: "11111111-2222-4333-8444-555555555555" }), target: commitTarget(), route: commitRoute(), now: 1_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "observation-mismatch" },
  );
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts({ workspace: "C:\\other" }), target: commitTarget(), route: commitRoute(), now: 1_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "observation-mismatch" },
  );
});

test("commitment evaluator: freshness is required and a negative or over-age observation is stale", () => {
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts({ issuedAtMs: 0 }), target: commitTarget(), route: commitRoute(), now: 10_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "stale" },
  );
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts({ issuedAtMs: 2_000 }), target: commitTarget(), route: commitRoute(), now: 1_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "stale" },
  );
});

test("commitment evaluator: a malformed selector or shape is invalid, never a match", () => {
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts({ selector: "not-a-short-id" }), target: commitTarget(), route: commitRoute(), now: 1_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "invalid-input" },
  );
  assert.deepEqual(
    evaluateWindowsClaudeAttachSelectorBinding({ facts: commitFacts(), target: commitTarget(), route: null as unknown as NativeClaudeAttachRoute, now: 1_000, maxAgeMs: 5_000 }),
    { ok: false, reason: "invalid-input" },
  );
});

test("commitment mint: a fixture, unknown, or image-parent observation is not the native held-workspace observation", async () => {
  const readRoute = commitReaderFor(commitRoute());
  assert.deepEqual(
    await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: commitObservation({ source: "fixture" }), target: commitTarget(), readRoute }),
    { status: "refused", reason: "not-a-native-held-workspace-observation" },
  );
  assert.deepEqual(
    await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: { observation: "unknown", source: "native", authority: "none", reason: "timeout" }, target: commitTarget(), readRoute }),
    { status: "refused", reason: "not-a-native-held-workspace-observation" },
  );
  assert.deepEqual(
    await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: commitObservation({ limits: { probeCwd: "image-parent" } }), target: commitTarget(), readRoute }),
    { status: "refused", reason: "not-a-native-held-workspace-observation" },
  );
});

test("commitment mint: a no-process row is refused before any route is read", async () => {
  let reads = 0;
  const result = await mintWindowsNativeClaudeAttachSelectorCommitment({
    observation: commitObservation({ row: { state: "no-process-printed", reason: "no-entry" } }),
    target: commitTarget(),
    readRoute: async () => { reads += 1; return commitLoaded(commitRoute()); },
  });
  assert.deepEqual(result, { status: "refused", reason: "no-live-process" });
  assert.equal(reads, 0, "the route is never read for a no-process row");
});

test("commitment mint: registering a fabricated native observation grants nothing", async () => {
  const observation = commitObservation();
  await retainWindowsClaudeAttachSelector(observation, {
    ...commitFacts(), issuedAtMs: performance.now(), maxAgeMs: 5_000,
    // A hand-built pinned context: still nothing without the producer's one-shot proof.
    heldContext: { leg: "inventory", cwdMode: "held-workspace" } as never,
  });
  let routeRead = false;
  const result = await mintWindowsNativeClaudeAttachSelectorCommitment({
    observation,
    target: commitTarget(),
    readRoute: async () => { routeRead = true; return commitLoaded(commitRoute()); },
  });
  assert.deepEqual(result, { status: "refused", reason: "no-retained-selector" });
  assert.equal(routeRead, false);
});

test("commitment mint: an unretained or copied native observation has no selector to bind", async () => {
  assert.deepEqual(
    await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: commitObservation(), target: commitTarget(), readRoute: commitReaderFor(commitRoute()) }),
    { status: "refused", reason: "no-retained-selector" },
  );
  assert.deepEqual(
    await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: { ...commitObservation() }, target: commitTarget(), readRoute: commitReaderFor(commitRoute()) }),
    { status: "refused", reason: "no-retained-selector" },
  );
});

test("commitment mint: a malformed target or reader is invalid input", async () => {
  const good = commitObservation();
  for (const [name, input] of [
    ["bad launch id", { observation: good, target: commitTarget({ launchId: "nope" }), readRoute: commitReaderFor(commitRoute()) }],
    ["empty slot", { observation: good, target: commitTarget({ slotId: "" }), readRoute: commitReaderFor(commitRoute()) }],
    ["bad uuid", { observation: good, target: commitTarget({ providerConversationId: "not-a-uuid" }), readRoute: commitReaderFor(commitRoute()) }],
    ["missing reader", { observation: good, target: commitTarget(), readRoute: undefined }],
  ] as const) {
    const result = await mintWindowsNativeClaudeAttachSelectorCommitment(input as never);
    assert.deepEqual(result, { status: "refused", reason: "invalid-input" }, name);
  }
});

test("commitment mint: an unretained observation refuses before any saved route is read", async () => {
  let reads = 0;
  const readRoute = async () => { reads += 1; return commitLoaded(commitRoute()); };
  const cases = [
    [commitObservation(), "no-retained-selector"],
    [{ ...commitObservation() }, "no-retained-selector"],
    [commitObservation({ source: "fixture" }), "not-a-native-held-workspace-observation"],
  ] as const;
  for (const [value, reason] of cases) {
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: value, target: commitTarget(), readRoute }),
      { status: "refused", reason },
    );
  }
  assert.equal(reads, 0, "no route is read without a retained selector");
});

test("commitment mint: an unretained observation is refused even with a matching route", async () => {
  const result = await mintWindowsNativeClaudeAttachSelectorCommitment({
    observation: commitObservation(),
    target: commitTarget(),
    readRoute: commitReaderFor(commitRoute()),
  });
  assert.deepEqual(result, { status: "refused", reason: "no-retained-selector" });
});

test("commitment commit: an unknown handle and a malformed input are refused", async () => {
  assert.deepEqual(
    await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: { brand: "windows-claude-attach-selector-commitment" } as never }),
    { status: "refused", reason: "unknown-commitment" },
  );
  assert.deepEqual(
    await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: "not-a-token" as never }),
    { status: "refused", reason: "invalid-input" },
  );
  assert.deepEqual(
    await consumeWindowsNativeClaudeAttachSelectorCommitment(null as never),
    { status: "refused", reason: "invalid-input" },
  );
});

/* --------------------------------------------------------------- native */

const ANCHOR_NAME = "anchor.txt";

interface NativeFixture {
  readonly root: string;
  readonly exe: string;
  readonly workspace: string;
  readonly configDir: string;
  readonly profile: string;
}

/** An owned fixture root under the (wrapper-provided) temporary directory, spelled canonically. */
function makeNativeFixture(): NativeFixture {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "prg-whci-"));
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  const configDir = join(root, "config");
  const profile = join(root, "profile");
  for (const path of [bin, workspace, configDir, profile]) mkdirSync(path);
  writeFileSync(join(workspace, ANCHOR_NAME), "workspace anchor\n");
  writeFileSync(join(configDir, ".claude.json"), "{\"fixture\":true}\n");
  writeFileSync(join(profile, ".claude.json"), "{\"fixture\":\"profile\"}\n");
  const exe = join(bin, "fixture.exe");
  writeFileSync(exe, syntheticClaudeImage(VERSION_STDOUT, inventory(liveRow({ cwd: workspace }))));
  return { root, exe, workspace, configDir, profile };
}

function nativeSourceEnv(): Record<string, string> {
  const source: Record<string, string> = {};
  for (const name of ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP"]) {
    const value = process.env[name];
    if (value !== undefined) source[name] = value;
  }
  return source;
}

test("native: an exact held-context observation over owned synthetic fixtures through the real runner", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeNativeFixture();
  try {
    const powershellPath = resolveWindowsClaudePowerShell();
    assert.ok(powershellPath, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
    const runner = createWindowsClaudeHeldContextRunner({ powershellPath });
    const stats = lstatSync(fixture.exe, { bigint: true });
    const identity = { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs };
    const ancestors = windowsClaudeTargetAncestors(fixture.exe)!;
    const chainLength = (path: string): number => path.split("\\").length;
    let heldObservation: WindowsClaudeHeldContextInventoryObservation | undefined;
    for (const [basis, selection, cwdMode] of [
      ["config-dir", { CLAUDE_CONFIG_DIR: fixture.configDir }, "image-parent"],
      ["user-profile", { USERPROFILE: fixture.profile }, "image-parent"],
      // The exact held workspace as cwd and PWD; a stale caller PWD beside it is never read or forwarded.
      ["config-dir", { CLAUDE_CONFIG_DIR: fixture.configDir, PWD: "C:\\stale\\hostile\\checkout" }, "held-workspace"],
      ["user-profile", { USERPROFILE: fixture.profile }, "held-workspace"],
    ] as const) {
      const observation = await observeWindowsNativeClaudeHeldContextInventory({
        file: fixture.exe,
        identity,
        // A fake credential beside the selection: it never reaches the target or the observation.
        env: { ...nativeSourceEnv(), ...selection, ANTHROPIC_API_KEY: "sk-ant-fixture-never-forwarded" },
        cwdMode,
        cwd: cwdMode === "held-workspace" ? fixture.workspace : ancestors[ancestors.length - 1]!,
        sessionId: SESSION,
        workspace: fixture.workspace,
        workspaceAnchor: ANCHOR_NAME,
        runner,
        timeoutMs: 30_000,
      });
      assert.equal(observation.observation, "held-context-inventory", `${basis}/${cwdMode}: ${JSON.stringify(observation)}`);
      if (observation.observation !== "held-context-inventory") continue;
      // Both legs' receipts confirm the requested mode from the suspended child's own parameters.
      assert.equal(observation.heldContext.version.cwdMode, cwdMode);
      assert.equal(observation.heldContext.inventory.cwdMode, cwdMode);
      assert.equal(observation.heldContext.inventory.childParameters, "suspended-cwd-environment-command-line-exact");
      assert.ok(!JSON.stringify(observation).includes("stale"));
      const configDir = basis === "config-dir" ? fixture.configDir : fixture.profile;
      const expectedHeld = ancestors.length + 1 + chainLength(fixture.workspace) + 1 + chainLength(configDir) + 1;
      assert.equal(observation.source, "native");
      assert.equal(observation.authority, "none");
      assert.equal(observation.providerVersion, "2.1.336");
      assert.deepEqual(observation.row, {
        state: "process-printed", pid: 4242, providerStatus: "idle", providerState: "done", startedAtMs: 1_796_000_000_000,
      });
      assert.equal(observation.heldContext.version.heldObjects, expectedHeld, basis);
      assert.equal(observation.heldContext.inventory.heldObjects, expectedHeld, basis);
      assert.deepEqual([...observation.heldContext.inventory.checkpoints], ["before-create", "before-resume", "after-settlement"]);
      assert.equal(observation.limits.probeCwd, cwdMode);
      assert.equal(observation.limits.attach, "not-authorized");
      assert.ok(!JSON.stringify(observation).includes("sk-ant-fixture-never-forwarded"));
      assert.ok(!JSON.stringify(observation).includes(SHORT));
      // The final held-workspace observation is the commitment's private-retention subject.
      if (cwdMode === "held-workspace" && basis === "user-profile") heldObservation = observation;
    }
    // ---- attach-selector commitment: private retention, one-use binding ----
    assert.ok(heldObservation !== undefined, "a live held-workspace observation was captured");
    if (heldObservation === undefined) return;
    const observedHeld = (): Promise<WindowsClaudeHeldContextInventoryObservation> => observeWindowsNativeClaudeHeldContextInventory({
      file: fixture.exe,
      identity,
      env: { ...nativeSourceEnv(), USERPROFILE: fixture.profile, ANTHROPIC_API_KEY: "sk-ant-fixture-never-forwarded" },
      cwdMode: "held-workspace",
      cwd: fixture.workspace,
      sessionId: SESSION,
      workspace: fixture.workspace,
      workspaceAnchor: ANCHOR_NAME,
      runner,
      timeoutMs: 30_000,
    });
    const freshHeld = async (): Promise<Extract<WindowsClaudeHeldContextInventoryObservation, { observation: "held-context-inventory" }>> => {
      const observation = await observedHeld();
      assert.equal(observation.observation, "held-context-inventory", JSON.stringify(observation));
      if (observation.observation !== "held-context-inventory") assert.fail("the native held-workspace observation must succeed");
      return observation;
    };
    const heldTarget = commitTarget({ workspace: fixture.workspace });
    const savedRoute = commitRoute({ workspace: fixture.workspace });

    // The public observation never carries the selector, and a copy retains nothing.
    assert.ok(!JSON.stringify(heldObservation).includes(SHORT), "the public observation carries no selector");
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({
        observation: { ...heldObservation }, target: heldTarget, readRoute: commitReaderFor(savedRoute),
      }),
      { status: "refused", reason: "no-retained-selector" },
    );

    // The saved route cannot be read, or names another exact tuple: refused at
    // mint on a genuinely retained selector, and no failure burns the commitment.
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({
        observation: heldObservation, target: heldTarget, readRoute: async () => ({ status: "absent" }),
      }),
      { status: "refused", reason: "route-unavailable" },
    );
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({
        observation: heldObservation, target: heldTarget, readRoute: async () => ({ status: "unavailable", reason: "unreadable" }),
      }),
      { status: "refused", reason: "route-unavailable" },
    );
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({
        observation: heldObservation, target: heldTarget, readRoute: commitReaderFor(commitRoute({ workspace: fixture.workspace, slotId: "slot-2" })),
      }),
      { status: "refused", reason: "route-mismatch" },
    );
    // The target is read once and snapshotted before the read: a getter that
    // flips to another slot while the route is pending cannot move the tuple.
    let liveSlot = COMMIT_SLOT;
    const mutatingTarget = {
      launchId: COMMIT_LAUNCH_ID,
      workspace: fixture.workspace,
      get slotId() { return liveSlot; },
      providerConversationId: SESSION,
    };
    const mutatingRead: WindowsClaudeAttachSelectorRouteReader = async () => {
      liveSlot = "slot-2";
      return commitLoaded(commitRoute({ workspace: fixture.workspace, slotId: "slot-2" }));
    };
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: heldObservation, target: mutatingTarget, readRoute: mutatingRead }),
      { status: "refused", reason: "route-mismatch" },
    );

    // The one owned client attempt commits with the bound grant. Both reads are
    // plain calls: the reader never receives the private commitment record.
    const unboundReads: boolean[] = [];
    const readSavedRoute: WindowsClaudeAttachSelectorRouteReader = async function (this: unknown) {
      unboundReads.push(this === undefined);
      return commitLoaded(savedRoute);
    };
    const minted = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: heldObservation, target: heldTarget, readRoute: readSavedRoute,
    });
    assert.equal(minted.status, "minted");
    if (minted.status !== "minted") return;
    const committed = await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: minted.token });
    assert.deepEqual(unboundReads, [true, true]);
    assert.equal(committed.status, "committed");
    if (committed.status !== "committed") return;
    assert.equal(committed.grant.authority, "client-attempt-only");
    assert.equal(committed.grant.selector, SHORT);
    assert.equal(committed.grant.sessionId, SESSION);
    assert.equal(committed.grant.workspace, fixture.workspace);
    assert.equal(committed.grant.slotId, COMMIT_SLOT);
    assert.equal(committed.grant.launchId, COMMIT_LAUNCH_ID);
    assert.equal(committed.grant.bootstrapGeneration, COMMIT_GENERATION);
    assert.equal(committed.grant.providerVersion, "2.1.336");
    assert.equal(committed.grant.image.file, fixture.exe);
    assert.ok(committed.grant.configStamp.length > 0);
    // The pinned held context is the exact inventory-leg held-workspace spec the
    // observation ran with, deep frozen, and the freshness instant is bounded.
    assert.equal(committed.grant.heldContext.leg, "inventory");
    assert.equal(committed.grant.heldContext.cwdMode, "held-workspace");
    assert.equal(committed.grant.heldContext.cwd, fixture.workspace);
    assert.equal(committed.grant.heldContext.file, fixture.exe);
    assert.equal(committed.grant.heldContext.env.PWD, fixture.workspace);
    assert.equal(committed.grant.heldContext.config.dir, fixture.profile);
    assert.equal(committed.grant.heldContext.workspaceAnchor.name, ANCHOR_NAME);
    assert.equal(String(committed.grant.heldContext.image.ino), committed.grant.image.ino);
    assert.ok(Object.isFrozen(committed.grant.heldContext) && Object.isFrozen(committed.grant.heldContext.env)
      && Object.isFrozen(committed.grant.heldContext.config.fileIdentity) && Object.isFrozen(committed.grant.heldContext.workspaceIdentities));
    assert.ok(!JSON.stringify(committed.grant.heldContext, (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value))
      .includes("sk-ant-fixture-never-forwarded"), "the pinned environment carries no credential");
    assert.ok(committed.grant.freshUntilMs > performance.now() && committed.grant.freshUntilMs <= performance.now() + 5_000);
    // The grant is not an attach invocation, Resume fallback, status, or daemon identity.
    assert.ok(!("args" in committed.grant) && !("pid" in committed.grant) && !("providerStatus" in committed.grant));
    assert.deepEqual(
      await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: minted.token }),
      { status: "refused", reason: "already-consumed" },
    );
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({
        observation: heldObservation, target: heldTarget, readRoute: commitReaderFor(savedRoute),
      }),
      { status: "refused", reason: "already-minted" },
    );

    // A republish with the same target tuple but a new consistent generation.
    const generationObservation = await freshHeld();
    const generationNext = commitRoute({
      workspace: fixture.workspace,
      revision: 2,
      updatedAt: "2026-01-01T00:00:01.000Z",
      mcpBootstrap: { ...COMMIT_MCP_BOOTSTRAP, generation: COMMIT_OTHER_GENERATION },
      statusBootstrap: { ...COMMIT_STATUS_BOOTSTRAP, generation: COMMIT_OTHER_GENERATION },
    });
    let generationReads = 0;
    const generationReader: WindowsClaudeAttachSelectorRouteReader = async () =>
      (++generationReads === 1 ? commitLoaded(savedRoute) : commitLoaded(generationNext));
    const generationMint = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: generationObservation, target: heldTarget, readRoute: generationReader,
    });
    assert.equal(generationMint.status, "minted");
    if (generationMint.status !== "minted") return;
    assert.deepEqual(
      await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: generationMint.token }),
      { status: "refused", reason: "route-changed" },
    );

    // An accessor-backed committed read is detached exactly once: validation and
    // fingerprinting see the SAME route snapshot, never one route each.
    const accessorObservation = await freshHeld();
    let accessorReads = 0;
    let accessorRouteGets = 0;
    const accessorReader: WindowsClaudeAttachSelectorRouteReader = async () => {
      if (++accessorReads === 1) return commitLoaded(savedRoute);
      return { status: "loaded", get route() { return ++accessorRouteGets === 1 ? generationNext : savedRoute; } };
    };
    const accessorMint = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: accessorObservation, target: heldTarget, readRoute: accessorReader,
    });
    if (accessorMint.status !== "minted") assert.fail("expected a fresh commitment");
    assert.deepEqual(
      await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: accessorMint.token }),
      { status: "refused", reason: "route-changed" },
    );
    assert.equal(accessorRouteGets, 1);

    // A republish with the SAME generation but a new revision, timestamp, and bootstrap token.
    const revisionObservation = await freshHeld();
    const revisionNext = commitRoute({
      workspace: fixture.workspace,
      revision: 2,
      updatedAt: "2026-01-01T00:00:02.000Z",
      mcpBootstrap: { ...COMMIT_MCP_BOOTSTRAP, token: "c".repeat(64) },
    });
    let revisionReads = 0;
    const revisionReader: WindowsClaudeAttachSelectorRouteReader = async () =>
      (++revisionReads === 1 ? commitLoaded(savedRoute) : commitLoaded(revisionNext));
    const revisionMint = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: revisionObservation, target: heldTarget, readRoute: revisionReader,
    });
    assert.equal(revisionMint.status, "minted");
    if (revisionMint.status !== "minted") return;
    assert.deepEqual(
      await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: revisionMint.token }),
      { status: "refused", reason: "route-changed" },
    );

    // The private Windows daemon inbox candidate is part of the bound route: an
    // unchanged candidate still commits, and a route whose ONLY difference is
    // the candidate's (synthetic) token never matches the fingerprint bound at mint.
    const candidateRoute = (hookToken: string): NativeClaudeAttachRoute => commitRoute({
      workspace: fixture.workspace,
      windowsDaemonInbox: { sessionId: SESSION, endpoint: "\\\\.\\pipe\\LOCAL\\prg-fixture-daemon", hookToken },
    });
    const sameCandidateMint = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: await freshHeld(), target: heldTarget, readRoute: commitReaderFor(candidateRoute("synthetic-token-a")),
    });
    if (sameCandidateMint.status !== "minted") assert.fail("a route carrying a valid candidate binds");
    const sameCandidateCommit = await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: sameCandidateMint.token });
    assert.equal(sameCandidateCommit.status, "committed");
    const candidateGrantJson = bigintJson(sameCandidateCommit);
    assert.ok(!candidateGrantJson.includes("synthetic-token"), "the grant carries no candidate value");
    assert.ok(!candidateGrantJson.includes("prg-fixture-daemon"), "the grant carries no candidate endpoint");
    let candidateReads = 0;
    const candidateReader: WindowsClaudeAttachSelectorRouteReader = async () =>
      commitLoaded(candidateRoute(++candidateReads === 1 ? "synthetic-token-a" : "synthetic-token-b"));
    const candidateMint = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: await freshHeld(), target: heldTarget, readRoute: candidateReader,
    });
    if (candidateMint.status !== "minted") assert.fail("expected a fresh commitment");
    const candidateCommit = await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: candidateMint.token });
    assert.deepEqual(candidateCommit, { status: "refused", reason: "route-changed" });
    assert.ok(!JSON.stringify(candidateCommit).includes("synthetic-token"), "the refusal carries no candidate value");

    // The commit read starts fresh and resolves after the reviewed freshness bound:
    // freshness is sampled only after the read and every comparison.
    const expiryObservation = await freshHeld();
    let expiryReads = 0;
    const expiryReader: WindowsClaudeAttachSelectorRouteReader = async () => {
      expiryReads += 1;
      if (expiryReads > 1) await new Promise((resolve) => { setTimeout(resolve, 5_300); });
      return commitLoaded(savedRoute);
    };
    const expiryMint = await mintWindowsNativeClaudeAttachSelectorCommitment({
      observation: expiryObservation, target: heldTarget, readRoute: expiryReader,
    });
    assert.equal(expiryMint.status, "minted", "the observation is fresh at mint");
    if (expiryMint.status !== "minted") return;
    assert.deepEqual(
      await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: expiryMint.token }),
      { status: "refused", reason: "stale" },
    );

    // A cancellation during the private retention handoff is not evidence: the
    // returned unknown has a different object identity, so it can never reach
    // the selector registered for the discarded observation.
    const commitmentModule = require("../src/session-host/native-windows-claude-attach-selector-commitment") as {
      retainWindowsClaudeAttachSelector: typeof retainWindowsClaudeAttachSelector;
    };
    const originalRetain = commitmentModule.retainWindowsClaudeAttachSelector;
    const abortController = new AbortController();
    let handoffs = 0;
    commitmentModule.retainWindowsClaudeAttachSelector = async (observationValue, retention) => {
      handoffs += 1;
      await originalRetain(observationValue, retention);
      abortController.abort();
    };
    let abortedObservation: WindowsClaudeHeldContextInventoryObservation;
    try {
      abortedObservation = await observeWindowsNativeClaudeHeldContextInventory({
        file: fixture.exe,
        identity,
        env: { ...nativeSourceEnv(), USERPROFILE: fixture.profile },
        cwdMode: "held-workspace",
        cwd: fixture.workspace,
        sessionId: SESSION,
        workspace: fixture.workspace,
        workspaceAnchor: ANCHOR_NAME,
        runner,
        signal: abortController.signal,
        timeoutMs: 30_000,
      });
    } finally {
      commitmentModule.retainWindowsClaudeAttachSelector = originalRetain;
    }
    assert.equal(handoffs, 1, "the wrapped real retention handoff ran once");
    assert.deepEqual(abortedObservation, unknownOf("aborted", "native"));
    let abortedRouteReads = 0;
    assert.deepEqual(
      await mintWindowsNativeClaudeAttachSelectorCommitment({
        observation: abortedObservation,
        target: heldTarget,
        readRoute: async () => { abortedRouteReads += 1; return commitLoaded(savedRoute); },
      }),
      { status: "refused", reason: "not-a-native-held-workspace-observation" },
    );
    assert.equal(abortedRouteReads, 0, "the aborted observation never reaches the route reader");

    // The held configuration was never written, and every handle was released.
    assert.equal(readFileSync(join(fixture.configDir, ".claude.json"), "utf8"), "{\"fixture\":true}\n");
    renameSync(fixture.workspace, `${fixture.workspace}-after`);
    renameSync(join(fixture.configDir, ".claude.json"), join(fixture.configDir, ".claude.json.after"));
    renameSync(fixture.exe, `${fixture.exe}.after`);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
    assert.equal(existsSync(fixture.root), false, "the fixture root was removed");
  }
});

test("native: a correctly labelled stub over valid native fixture paths is refused before invocation", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeNativeFixture();
  try {
    const stats = lstatSync(fixture.exe, { bigint: true });
    const ancestors = windowsClaudeTargetAncestors(fixture.exe)!;
    const valid = {
      file: fixture.exe,
      identity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs },
      env: { ...nativeSourceEnv(), CLAUDE_CONFIG_DIR: fixture.configDir },
      cwdMode: "image-parent" as const,
      cwd: ancestors[ancestors.length - 1]!,
      sessionId: SESSION,
      workspace: fixture.workspace,
      workspaceAnchor: ANCHOR_NAME,
      timeoutMs: 30_000,
    };
    // A stub that would answer exactly what the real runner answers here, without holding or starting anything.
    const stubCalls: HeldCall[] = [];
    const forged = (call: HeldCall) => heldExited(
      call.spec.leg === "version" ? VERSION_STDOUT : inventory(liveRow({ cwd: fixture.workspace })),
      { captureCompletedAt: call.now(), heldContext: evidence(ancestors.length + 1 + fixture.workspace.split("\\").length + 1 + fixture.configDir.split("\\").length + 1) },
    );
    let spawns = 0;
    const powershellPath = resolveWindowsClaudePowerShell();
    assert.ok(powershellPath, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
    for (const [name, runner] of [
      ["labelled stub", heldRunner(forged, stubCalls)],
      ["reviewed runner with an injected spawn", createWindowsClaudeHeldContextRunner({
        powershellPath, spawn: () => { spawns += 1; throw new Error("never spawned"); },
      })],
      // The default factory, but for a shape-matching helper path that is not the host-resolved one.
      ["default runner for an untrusted helper path", createWindowsClaudeHeldContextRunner({
        powershellPath: join(fixture.root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      })],
    ] as const) {
      const observation = await observeWindowsNativeClaudeHeldContextInventory({ ...valid, runner } as WindowsClaudeHeldContextInventoryRequest);
      assert.deepEqual(observation, unknownOf("runner-unavailable", "native"), name);
    }
    assert.equal(stubCalls.length, 0, "the stub is never invoked");
    assert.equal(spawns, 0, "nothing is spawned");
    // Control: the same stub over the same paths through the fixture entry reaches its legs, labelled fixture only.
    const nativeFs: WindowsClaudeDaemonFileSystem = {
      lstat: async (path) => {
        const entry = lstatSync(path, { bigint: true });
        const kind = entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";
        return { kind, dev: entry.dev, ino: entry.ino, size: entry.size, mtimeNs: entry.mtimeNs, ctimeNs: entry.ctimeNs, birthtimeNs: entry.birthtimeNs };
      },
      realpath: async (path) => realpathSync.native(path),
      open: async (path) => {
        const bytes = readFileSync(path);
        return {
          stat: async () => {
            const entry = lstatSync(path, { bigint: true });
            return { kind: "file", dev: entry.dev, ino: entry.ino, size: entry.size, mtimeNs: entry.mtimeNs, ctimeNs: entry.ctimeNs, birthtimeNs: entry.birthtimeNs };
          },
          read: async (position: number, length: number) => bytes.subarray(position, position + length),
          close: async () => undefined,
        };
      },
    };
    const control = await observeWindowsNativeClaudeHeldContextInventoryFixture({ ...valid, runner: heldRunner(forged, stubCalls), fs: nativeFs });
    assert.equal(control.observation, "held-context-inventory", JSON.stringify(control));
    assert.equal(control.source, "fixture", "a stub's answer is never native evidence");
    assert.equal(stubCalls.length, 2);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
    assert.equal(existsSync(fixture.root), false, "the fixture root was removed");
  }
});
