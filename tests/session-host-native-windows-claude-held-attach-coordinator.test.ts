/**
 * #912: the inert held attach coordinator
 * (`attemptWindowsClaudeHeldAttachClient`): one genuine native held-workspace
 * observation, the exact saved private route through the bounded Windows
 * reader, the one-use selector commitment, and a fully validated held
 * attach-client attempt that is then REFUSED at the handoff
 * (`selector-transport-unavailable`): the held attach-client boundary has no
 * private selector transport or pre-resume veto yet, so nothing is dispatched.
 *
 * Portable cases (every platform) cover admission, the platform gate, and the
 * inertness of the module (no product caller, no process, terminal, file, or
 * publication API, and no launch call). On non-Windows hosts the gate refuses
 * before anything else; that skip of the native chain is not Windows evidence.
 *
 * Native cases (`win32` only) run the whole chain up to the handoff with no
 * fake seam: the real held-context runner observes an owned fixture whose
 * executable is a hand-built PE32+ console image (it prints one fixed version
 * line or one fixed synthetic inventory row, and nothing else), the route
 * store's own writer publishes the exact route under an owned private state
 * root, and the bounded reader reads it through its trusted helper. No Claude
 * build, provider account, credential, network, daemon, terminal, or
 * configuration outside the owned root is used.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-windows-claude-held-attach-coordinator.test.js
 */
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { after } from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachSeedPath,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  observeWindowsNativeClaudeHeldContextInventory,
  type WindowsClaudeHeldContextInventoryObservation,
} from "../src/session-host/native-windows-claude-daemon-inventory";
import {
  WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS,
  attemptWindowsClaudeHeldAttachClient,
  type WindowsClaudeHeldAttachAttemptInput,
  type WindowsClaudeHeldAttachAttemptResult,
} from "../src/session-host/native-windows-claude-held-attach-coordinator";
import { windowsNativeClaudeAttachSelectorFreshUntil } from "../src/session-host/native-windows-claude-attach-selector-commitment";
import { createWindowsClaudeHeldContextRunner } from "../src/session-host/native-windows-claude-held-context-runner";
import { resolveWindowsClaudePowerShell } from "../src/session-host/native-windows-claude-host-composition";
import { proveWindowsNativeMcpAncestry } from "../src/session-host/native-mcp-relay";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { windowsClaudeTargetAncestors } from "../src/session-host/native-windows-claude-version-probe";
import { syntheticClaudeImage } from "./native-windows-claude-synthetic-image";

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native held attach requires a Windows host; a POSIX skip is not Windows evidence" };

const SESSION = "0b6e3c1a-5f2d-4c8e-9a7b-1d2e3f405162";
const OTHER_SESSION = "9d1f2e3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
const SHORT = "7c5dcf5d";
const SLOT = "slot-1";
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const OTHER_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const MCP_TOKEN = "a".repeat(64);
const STATUS_TOKEN = "b".repeat(64);
const VERSION_STDOUT = "2.1.336 (Claude Code)\r\n";
const ANCHOR_NAME = "anchor.txt";

/* ------------------------------------------------------------- portable */

function shapedInput(overrides: Record<string, unknown> = {}): WindowsClaudeHeldAttachAttemptInput {
  return {
    observation: { observation: "held-context-inventory", source: "native", authority: "none" },
    target: { launchId: "0123456789abcdef0123456789abcdef", workspace: "C:\\work\\project", slotId: SLOT, providerConversationId: SESSION },
    expected: { bootstrapGeneration: GENERATION, config: { basis: "config-dir", dir: "C:\\work\\config" } },
    route: { seedPath: "C:\\state\\native-claude-attach\\0123456789abcdef0123456789abcdef.seed" },
    isCurrent: () => true,
    powershellPath: resolveWindowsClaudePowerShell() ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ...overrides,
  } as WindowsClaudeHeldAttachAttemptInput;
}

test("admission: malformed input, or any caller-supplied helper environment, is refused before any read or mint", async () => {
  const cases: Array<[string, unknown]> = [
    ["null", null],
    ["no observation", shapedInput({ observation: undefined })],
    ["target not an object", shapedInput({ target: "slot-1" })],
    ["no generation", shapedInput({ expected: { bootstrapGeneration: "", config: { basis: "config-dir", dir: "C:\\c" } } })],
    ["unknown config basis", shapedInput({ expected: { bootstrapGeneration: GENERATION, config: { basis: "pwd", dir: "C:\\c" } } })],
    ["no seed path", shapedInput({ route: { seedPath: "" } })],
    // The reader helper's environment is built from the host only: extra keys,
    // case variants, or a whole caller environment never reach the helper.
    ["caller helper environment", shapedInput({ route: { seedPath: "C:\\s", helperEnvironment: { SystemRoot: "C:\\Windows" } } })],
    ["caller module path", shapedInput({ route: { seedPath: "C:\\s", helperEnvironment: { PSModulePath: "C:\\evil", psmodulepath: "C:\\evil" } } })],
    ["extra route field", shapedInput({ route: { seedPath: "C:\\s", fallback: "store" } })],
    ["veto not a function", shapedInput({ isCurrent: true })],
    ["signal not an AbortSignal", shapedInput({ signal: { aborted: false } })],
  ];
  for (const [label, input] of cases) {
    let vetoes = 0;
    const value = input !== null && typeof input === "object"
      ? { ...(input as object), ...(typeof (input as { isCurrent?: unknown }).isCurrent === "function" ? { isCurrent: () => { vetoes += 1; return true; } } : {}) }
      : input;
    assert.deepEqual(await attemptWindowsClaudeHeldAttachClient(value as never), { status: "refused", reason: "invalid-input", spent: false }, label);
    assert.equal(vetoes, 0, `${label}: refused before the owner veto`);
  }
  // A throwing getter is a refusal, never an exception.
  const hostile = shapedInput();
  Object.defineProperty(hostile, "target", { get() { throw new Error("hostile"); } });
  assert.deepEqual(await attemptWindowsClaudeHeldAttachClient(hostile), { status: "refused", reason: "invalid-input", spent: false });
});

test("platform: off Windows the gate refuses every well-shaped request before anything runs", { skip: IS_WINDOWS ? "Windows host" : false }, async () => {
  let vetoes = 0;
  assert.deepEqual(
    await attemptWindowsClaudeHeldAttachClient(shapedInput({ isCurrent: () => { vetoes += 1; return true; } })),
    { status: "refused", reason: "unsupported-platform", spent: false },
  );
  assert.equal(vetoes, 0);
});

test("platform: only the host-resolved trusted System32 PowerShell is accepted", { skip: IS_WINDOWS ? false : "Windows host required" }, async () => {
  assert.deepEqual(
    await attemptWindowsClaudeHeldAttachClient(shapedInput({ powershellPath: "C:\\Tools\\powershell.exe" })),
    { status: "refused", reason: "unsupported-platform", spent: false },
  );
});

test("refusals before the mint: a hand-built observation, an aborted signal, or a changed owner", { skip: IS_WINDOWS ? false : "Windows host required" }, async () => {
  // A structurally labelled observation retained nothing: refused by the commitment before any route read.
  assert.deepEqual(
    await attemptWindowsClaudeHeldAttachClient(shapedInput()),
    { status: "refused", reason: "not-a-native-held-workspace-observation", spent: false },
  );
  const full = shapedInput({
    observation: {
      observation: "held-context-inventory", source: "native", authority: "none",
      limits: { probeCwd: "held-workspace" }, row: { state: "process-printed" },
    },
  });
  assert.equal(windowsNativeClaudeAttachSelectorFreshUntil(full.observation), undefined, "a hand-built observation has no freshness");
  assert.deepEqual(await attemptWindowsClaudeHeldAttachClient(full), { status: "refused", reason: "no-retained-selector", spent: false });
  // A no-process row is never a Resume fallback or a stop: refused before any route read.
  assert.deepEqual(
    await attemptWindowsClaudeHeldAttachClient(shapedInput({
      observation: {
        observation: "held-context-inventory", source: "native", authority: "none",
        limits: { probeCwd: "held-workspace" }, row: { state: "no-process-printed", reason: "no-row" },
      },
    })),
    { status: "refused", reason: "no-live-process", spent: false },
  );
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(
    await attemptWindowsClaudeHeldAttachClient({ ...full, signal: controller.signal }),
    { status: "refused", reason: "aborted", spent: false },
  );
  for (const veto of [() => false, () => { throw new Error("veto"); }, () => 1 as unknown as boolean]) {
    assert.deepEqual(
      await attemptWindowsClaudeHeldAttachClient({ ...full, isCurrent: veto }),
      { status: "refused", reason: "owner-changed", spent: false },
    );
  }
});

test("inert: no product module imports the coordinator, and it has no launch, process, terminal, file, or publication API", () => {
  const root = join(__dirname, "..", "..", "src");
  const name = "native-windows-claude-held-attach-coordinator.ts";
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.name.endsWith(".ts") || entry.name === name) continue;
      if (/native-windows-claude-held-attach-coordinator|attemptWindowsClaudeHeldAttachClient/u.test(readFileSync(path, "utf8"))) offenders.push(path);
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
  const code = readFileSync(join(root, "session-host", name), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  // Never dispatched: the launch boundary's start is not even imported, and no
  // spawn, terminal, or pseudoconsole surface exists here.
  assert.doesNotMatch(code, /startWindowsClaudeHeldAttachClient|spawnPty|node-pty|child_process|node:fs|\.write\(|process\.kill|\.kill\(/u);
  assert.doesNotMatch(code, /writeNativeClaudeAttachRoute|createNativeClaudeAttachSeed|readNativeClaudeAttachRouteForLaunch|observeWindowsNativeClaudeHeldContextInventory|lstat|realpath|statSync/u);
  // The bounded reader is the only route source, its helper environment comes
  // from the reviewed builder over the host environment, and the reviewed
  // renderer validates the pinned spec exactly once.
  assert.equal([...code.matchAll(/readNativeClaudeAttachRouteWindowsBounded\(/gu)].length, 1);
  assert.match(code, /buildWindowsClaudeCustodySupervisorEnvironment\(process\.env, process\.env\.USERPROFILE\)/u);
  assert.equal([...code.matchAll(/buildWindowsClaudePrivateAttachContextSource\(spec\)/gu)].length, 1);
  assert.doesNotMatch(code, /buildWindowsClaudeHeldAttachClientLaunch|startWindowsConptyInteractiveBridge/u);
  // The only outcome is a closed refusal; no result ever names the selector.
  assert.doesNotMatch(code, /status: "(?:started|spawn-uncertain)"/u);
});

/* --------------------------------------------------------------- native */

const creator = IS_WINDOWS
  ? require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
    createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
  }
  : undefined;

const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });
const storage = (): NativeClaudeAttachStorageOptions => ({ windowsPermissions: production() });

const ms = (value: number): string => `${Math.round(value)} ms`;

function provenParent(): string {
  for (const candidate of [tmpdir(), process.env.LOCALAPPDATA]) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    if (proveWindowsNativeMcpAncestry(canonical, production()) === "proven") return canonical;
  }
  return assert.fail("the unmodified policy proved neither the temporary directory nor LOCALAPPDATA");
}

interface ChainFixture {
  readonly root: string;
  readonly exe: string;
  readonly workspace: string;
  readonly configDir: string;
  readonly otherConfigDir: string;
  /** Selected only by the case that changes it after its observation. */
  readonly mutableConfigDir: string;
  readonly stateRoot: string;
  readonly seed: NativeClaudeAttachSeed;
  readonly otherSeed: NativeClaudeAttachSeed;
}

let sharedFixture: Promise<ChainFixture> | undefined;
/** Recorded the moment the private root is created, so a later setup failure still removes exactly it. */
let ownedRoot: string | undefined;

/**
 * The one owned chain fixture every native case shares (publishing through the
 * store's per-object Windows proofs is slow), removed once after the suite.
 */
function chainFixture(): Promise<ChainFixture> {
  sharedFixture ??= makeChainFixture();
  return sharedFixture;
}

after(() => {
  if (ownedRoot === undefined) return;
  rmSync(ownedRoot, { recursive: true, force: true });
  assert.equal(existsSync(ownedRoot), false, "the owned fixture root was removed");
});

/** One owned private root: the synthetic image, workspace, configurations, and the route store. */
async function makeChainFixture(): Promise<ChainFixture> {
  // An exclusively allocated parent is owned before the ACL helper runs, so a
  // partially created (or unverified) fixture is still removed by teardown.
  ownedRoot = mkdtempSync(join(provenParent(), "prg-wha-co-"));
  const root = join(ownedRoot, "fixture");
  assert.deepEqual(creator!.createPrivateStateDirectory(root), { outcome: "created-protected" });
  assert.equal(realpathSync.native(root), root, "the owned root is spelled canonically");
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  const configDir = join(root, "config");
  const otherConfigDir = join(root, "config-other");
  const mutableConfigDir = join(root, "config-mutable");
  for (const path of [bin, workspace, configDir, otherConfigDir, mutableConfigDir]) mkdirSync(path);
  writeFileSync(join(workspace, ANCHOR_NAME), "workspace anchor\n");
  writeFileSync(join(configDir, ".claude.json"), "{\"fixture\":true}\n");
  writeFileSync(join(otherConfigDir, ".claude.json"), "{\"fixture\":\"other\"}\n");
  writeFileSync(join(mutableConfigDir, ".claude.json"), "{\"fixture\":\"mutable\"}\n");
  const row = {
    pid: 4242, id: SHORT, cwd: workspace, kind: "background", startedAt: 1_796_000_000_000, sessionId: SESSION,
    name: "flaky-test-fix", status: "idle", state: "done",
  };
  const exe = join(bin, "fixture.exe");
  writeFileSync(exe, syntheticClaudeImage(VERSION_STDOUT, `${JSON.stringify([row], null, 2)}\n`));
  const stateRoot = join(root, "session-host");
  assert.deepEqual(creator!.createPrivateStateDirectory(stateRoot), { outcome: "created-protected" });
  const seed = await createdSeed(stateRoot);
  const otherSeed = await createdSeed(stateRoot);
  await publish(stateRoot, seed, routeInput(workspace, SLOT), 1);
  await publish(stateRoot, otherSeed, routeInput(workspace, "slot-2"), 1);
  return { root, exe, workspace, configDir, otherConfigDir, mutableConfigDir, stateRoot, seed, otherSeed };
}

async function createdSeed(stateRoot: string): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, storage());
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

function routeInput(workspace: string, slotId: string): NativeClaudeAttachRouteInput {
  return {
    workspace,
    slotId,
    providerConversationId: SESSION,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: PIPE, generation: GENERATION,
      instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: MCP_TOKEN,
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: PIPE, generation: GENERATION,
      instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: STATUS_TOKEN,
    },
  } as NativeClaudeAttachRouteInput;
}

async function publish(stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput, revision: number): Promise<void> {
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, input, {}, storage()), { status: "published", revision });
}

function seedPath(fixture: ChainFixture, seed: NativeClaudeAttachSeed = fixture.seed): string {
  const path = nativeClaudeAttachSeedPath(fixture.stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

function nativeSourceEnv(): Record<string, string> {
  const source: Record<string, string> = {};
  for (const name of ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP"]) {
    const value = process.env[name];
    if (value !== undefined) source[name] = value;
  }
  return source;
}

const runners = new Map<string, ReturnType<typeof createWindowsClaudeHeldContextRunner>>();

/** One genuine native held-workspace observation of the fixture, through the reviewed runner. */
async function observe(fixture: ChainFixture, configDir = fixture.configDir): Promise<{ readonly observation: WindowsClaudeHeldContextInventoryObservation; readonly freshUntil: number }> {
  const powershellPath = resolveWindowsClaudePowerShell()!;
  let runner = runners.get(powershellPath);
  if (runner === undefined) {
    runner = createWindowsClaudeHeldContextRunner({ powershellPath });
    runners.set(powershellPath, runner);
  }
  const stats = lstatSync(fixture.exe, { bigint: true });
  assert.ok(windowsClaudeTargetAncestors(fixture.exe) !== null);
  const observation = await observeWindowsNativeClaudeHeldContextInventory({
    file: fixture.exe,
    identity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs },
    // A fake credential beside the selection never reaches the target.
    env: { ...nativeSourceEnv(), CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: "sk-ant-fixture-never-forwarded" },
    cwdMode: "held-workspace",
    cwd: fixture.workspace,
    sessionId: SESSION,
    workspace: fixture.workspace,
    workspaceAnchor: ANCHOR_NAME,
    runner,
    timeoutMs: 30_000,
  });
  assert.equal(observation.observation, "held-context-inventory", JSON.stringify(observation));
  assert.ok(!JSON.stringify(observation).includes(SHORT), "the public observation carries no selector");
  const freshUntil = windowsNativeClaudeAttachSelectorFreshUntil(observation);
  assert.ok(freshUntil !== undefined && freshUntil > performance.now() && freshUntil <= performance.now() + 5_000, "the exact freshness instant");
  return { observation, freshUntil };
}

interface AttemptHarness {
  readonly events: string[];
  readonly times: number[];
  input(overrides?: Partial<WindowsClaudeHeldAttachAttemptInput>): WindowsClaudeHeldAttachAttemptInput;
}

/** The caller's current owner, recording each veto call; `veto(n)` answers the n-th call. */
function harness(fixture: ChainFixture, observation: unknown, veto?: (call: number) => boolean): AttemptHarness {
  const events: string[] = [];
  const times: number[] = [];
  let calls = 0;
  return {
    events,
    times,
    input: (overrides = {}) => ({
      observation,
      target: { launchId: fixture.seed.launchId, workspace: fixture.workspace, slotId: SLOT, providerConversationId: SESSION },
      expected: { bootstrapGeneration: GENERATION, config: { basis: "config-dir", dir: fixture.configDir } },
      route: { seedPath: seedPath(fixture) },
      isCurrent: () => {
        calls += 1;
        events.push(`current-${calls}`);
        times.push(performance.now());
        return veto === undefined ? true : veto(calls);
      },
      powershellPath: resolveWindowsClaudePowerShell()!,
      ...overrides,
    }),
  };
}

function assertRefused(result: WindowsClaudeHeldAttachAttemptResult, reason: string, spent: boolean, label: string): void {
  assert.deepEqual(result, { status: "refused", reason, spent }, label);
  assert.ok(!JSON.stringify(result).includes(SHORT), `${label}: no refusal carries the selector`);
}

/** Bounded busy wait (the caller's synchronous veto blocking). */
function blockUntil(instant: number): void {
  while (performance.now() < instant) { /* bounded */ }
}

test("native: a genuine saved-slot observation passes every check and is refused at the selector handoff, never dispatched", native, async (t) => {
  const fixture = await chainFixture();
  const { observation, freshUntil } = await observe(fixture);
  const h = harness(fixture, observation);
  const started = performance.now();
  const result = await attemptWindowsClaudeHeldAttachClient(h.input());
  const elapsed = performance.now() - started;
  assertRefused(result, "selector-transport-unavailable", true, "complete chain");
  // The owner veto ran before the mint, after the mint, after the commit, and finally.
  assert.deepEqual(h.events, ["current-1", "current-2", "current-3", "current-4"]);
  // Timing is diagnostic only (elapsed time proves nothing about a helper run); freshness is asserted.
  t.diagnostic(`mint ${ms(h.times[1]! - h.times[0]!)}; commit ${ms(h.times[2]! - h.times[1]!)}`);
  assert.ok(h.times[3]! < freshUntil - WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS, "a startup window was still left at the final veto");
  t.diagnostic(`coordinator ${ms(elapsed)}; final veto ${ms(freshUntil - h.times[3]!)} before expiry`);
  // The observation's one commitment is spent: a second attempt never reads or mints again.
  const again = harness(fixture, observation);
  const second = performance.now();
  assertRefused(await attemptWindowsClaudeHeldAttachClient(again.input()), "already-minted", true, "second attempt");
  t.diagnostic(`second attempt ${ms(performance.now() - second)}`);
  // The held configuration was never written, and the route was never republished.
  assert.equal(readFileSync(join(fixture.configDir, ".claude.json"), "utf8"), "{\"fixture\":true}\n");
});

test("native: the pinned context is never re-observed; a configuration changed after the observation still binds the observed identities", native, async () => {
  const fixture = await chainFixture();
  const { observation } = await observe(fixture, fixture.mutableConfigDir);
  // Changed after the observation. The coordinator stats nothing: the reviewed
  // renderer binds the PINNED identities, so the chain reaches the handoff
  // (a future dispatch's wrapper re-proves them and would refuse there).
  writeFileSync(join(fixture.mutableConfigDir, ".claude.json"), "{\"fixture\":\"changed\"}\n");
  const h = harness(fixture, observation);
  const input = h.input();
  assertRefused(
    await attemptWindowsClaudeHeldAttachClient({ ...input, expected: { ...input.expected, config: { basis: "config-dir", dir: fixture.mutableConfigDir } } }),
    "selector-transport-unavailable", true, "changed configuration",
  );
});

test("native: wrong UUID, slot, route, generation, or configuration, a changed or aborting owner, and stale or spent freshness are refused", native, async (t) => {
  const fixture = await chainFixture();
  const cases: Array<{
    readonly label: string;
    readonly reason: string;
    readonly spent: boolean;
    readonly veto?: (call: number, freshUntil: number, controller: AbortController) => boolean;
    readonly overrides?: (h: AttemptHarness, controller: AbortController) => Partial<WindowsClaudeHeldAttachAttemptInput>;
    readonly before?: (freshUntil: number) => void;
    /** Refused before any route read. */
    readonly noRead?: boolean;
    readonly lastVeto?: number;
  }> = [
    {
      label: "wrong provider UUID", reason: "observation-mismatch", spent: false, noRead: true,
      overrides: (h) => ({ target: { ...h.input().target, providerConversationId: OTHER_SESSION } }),
    },
    {
      label: "wrong slot", reason: "route-mismatch", spent: false,
      overrides: (h) => ({ target: { ...h.input().target, slotId: "slot-2" } }),
    },
    {
      label: "another launch's saved route", reason: "route-mismatch", spent: false,
      overrides: () => ({ route: { seedPath: seedPath(fixture, fixture.otherSeed) } }),
    },
    {
      label: "wrong route generation", reason: "generation-mismatch", spent: true,
      overrides: (h) => ({ expected: { ...h.input().expected, bootstrapGeneration: OTHER_GENERATION } }),
    },
    {
      label: "wrong configuration", reason: "config-mismatch", spent: true,
      overrides: (h) => ({ expected: { ...h.input().expected, config: { basis: "config-dir", dir: fixture.otherConfigDir } } }),
    },
    { label: "owner changed after the mint", reason: "owner-changed", spent: true, veto: (call) => call < 2, lastVeto: 2 },
    { label: "owner changed at the final veto", reason: "owner-changed", spent: true, veto: (call) => call < 4, lastVeto: 4 },
    {
      label: "final veto aborts and answers true", reason: "aborted", spent: true, lastVeto: 4,
      veto: (call, _fresh, controller) => { if (call === 4) controller.abort(); return true; },
      overrides: (_h, controller) => ({ signal: controller.signal }),
    },
    {
      label: "final veto blocks past expiry and answers true", reason: "budget", spent: true, lastVeto: 4,
      veto: (call, freshUntil) => { if (call === 4) blockUntil(freshUntil + 50); return true; },
    },
    {
      label: "stale before the first read", reason: "stale", spent: false, noRead: true, lastVeto: 1,
      before: (freshUntil) => blockUntil(freshUntil + 50),
    },
    {
      label: "no startup window left before the first read", reason: "budget", spent: false, noRead: true, lastVeto: 1,
      before: (freshUntil) => blockUntil(freshUntil - WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS + 50),
    },
    {
      label: "startup window spent after the commit", reason: "budget", spent: true, lastVeto: 3,
      veto: (call, freshUntil) => { if (call === 3) blockUntil(freshUntil - WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS + 50); return true; },
    },
  ];
  for (const entry of cases) {
    const { observation, freshUntil } = await observe(fixture);
    const controller = new AbortController();
    const h = harness(fixture, observation, entry.veto === undefined ? undefined : (call) => entry.veto!(call, freshUntil, controller));
    entry.before?.(freshUntil);
    const started = performance.now();
    const result = await attemptWindowsClaudeHeldAttachClient(h.input(entry.overrides?.(h, controller) ?? {}));
    const elapsed = performance.now() - started;
    assertRefused(result, entry.reason, entry.spent, entry.label);
    if (entry.noRead) t.diagnostic(`${entry.label}: ${ms(elapsed)}`);
    if (entry.lastVeto !== undefined) assert.equal(h.events.at(-1), `current-${entry.lastVeto}`, `${entry.label}: stopped at veto ${entry.lastVeto}`);
  }
  // No route was republished and no configuration written by any refusal.
  assert.equal(readFileSync(join(fixture.configDir, ".claude.json"), "utf8"), "{\"fixture\":true}\n");
});
