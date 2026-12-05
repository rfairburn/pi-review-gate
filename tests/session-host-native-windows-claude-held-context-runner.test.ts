/**
 * #912 prerequisite: the inert Windows held-context exact-image runner.
 *
 * Portable cases (every platform) inject the spawn seam and check rendering,
 * admission, the record grammar, the contract decoder, the binding split from
 * the version-only runner, abort and bound handling, and that no product
 * module imports the new code. Native cases (`win32` only) run the real
 * runner through stock System32 Windows PowerShell 5.1 against owned
 * temporary fixtures: a minimal hand-built PE32+ console image, and a copy of
 * the running Node executable (whose `agents` script is a fixture file in its
 * own directory) that probes the held objects from inside the job. No Claude
 * build, provider account, network, installation, or configuration outside
 * the fixture root is used, and nothing here claims live Claude parity.
 */
import assert from "node:assert/strict";
import { spawn as nodeSpawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { inflateRawSync } from "node:zlib";

import { resolveWindowsClaudePowerShell } from "../src/session-host/native-windows-claude-host-composition";
import {
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BINDING,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_OUT_OF_RANGE_EXIT,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_PRE_RESUME_STAGES,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE,
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_UNSETTLED_STAGES,
  buildWindowsClaudeHeldAttachClientLaunch,
  buildWindowsClaudePrivateAttachContextSource,
  classifyWindowsClaudeHeldAttachClientExit,
  startWindowsClaudeHeldAttachClient,
  type WindowsClaudeHeldAttachClientPtyOptions,
  type WindowsClaudeHeldAttachClientReceipt,
  type WindowsClaudeHeldAttachClientSpec,
} from "../src/session-host/native-windows-claude-held-context-attach-client";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_BINDING,
  decodeWindowsClaudeHeldContextRunReceipt,
  windowsClaudeHeldContextRun,
  windowsClaudeHeldWorkspaceLegEnvironment,
  type WindowsClaudeHeldContextRunReceipt,
  type WindowsClaudeHeldContextRunSpec,
} from "../src/session-host/native-windows-claude-held-context-contract";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE,
  WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE,
  WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE,
  WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT,
  WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE,
  buildWindowsClaudeHeldContextRunnerLaunch,
  classifyWindowsClaudeHeldContextRunnerExit,
  createWindowsClaudeHeldContextRunner,
  windowsClaudeHeldContextRecordCap,
} from "../src/session-host/native-windows-claude-held-context-runner";
import {
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  buildWindowsClaudeDaemonLegEnvironment,
  selectWindowsClaudeDaemonConfig,
} from "../src/session-host/native-windows-claude-daemon-inventory";
import {
  WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  buildWindowsClaudeVersionEnvironment,
  windowsClaudeTargetAncestors,
  windowsExactImageRun,
} from "../src/session-host/native-windows-claude-version-probe";
import { createWindowsClaudeVersionRunner } from "../src/session-host/native-windows-claude-version-runner";
import { OwnedPtyRun } from "./android-native-acceptance/owned-pty-run";

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";
const DIR = "C:\\Users\\dev\\AppData\\Local\\Programs\\Claude";
const FILE = `${DIR}\\claude.exe`;
const ANCESTORS = windowsClaudeTargetAncestors(FILE)!;
const WORKSPACE = "D:\\work\\repo";
const PROFILE = "C:\\Users\\dev";
const CONFIG_DIR = "C:\\Users\\dev\\cfg";
const SECRETS = ["sk-ant-secret-value", "oauth-secret-value"];
const SOURCE_ENV = Object.freeze({
  SystemRoot: "C:\\Windows",
  SystemDrive: "C:",
  windir: "C:\\Windows",
  TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  PATH: "C:\\Windows\\System32",
  ANTHROPIC_API_KEY: SECRETS[0],
  CLAUDE_CODE_OAUTH_TOKEN: SECRETS[1],
});
const IMAGE = Object.freeze({
  dev: 3_221_225_473n, ino: 0x0001_0000_0000_2345n, size: 8192n,
  mtimeNs: 1_700_000_000_123_456_700n, ctimeNs: 1_700_000_100_000_000_000n, birthtimeNs: 1_600_000_000_000_000_000n,
});
const VERIFIED = Object.freeze({ dev: IMAGE.dev, ino: IMAGE.ino, size: IMAGE.size, mtimeNs: IMAGE.mtimeNs, ctimeNs: IMAGE.ctimeNs });
const CONFIG_FILE_ID = Object.freeze({
  dev: 3_221_225_473n, ino: 777n, size: 42n,
  mtimeNs: 1_700_000_200_000_000_000n, ctimeNs: 1_700_000_200_000_000_000n, birthtimeNs: 1_650_000_000_000_000_000n,
});

function chainIds(length: number, base: number) {
  return Object.freeze(Array.from({ length }, (_unused, index) => Object.freeze({
    dev: 3_221_225_473n, ino: BigInt(base + index), birthtimeNs: 1_500_000_000_000_000_000n + BigInt(index) * 100n,
  })));
}

type Basis = "config-dir" | "user-profile";
type Leg = "version" | "inventory";

function legEnv(leg: Leg, basis: Basis): Readonly<Record<string, string>> {
  const watch = selectWindowsClaudeDaemonConfig(basis === "config-dir" ? { CLAUDE_CONFIG_DIR: CONFIG_DIR } : { USERPROFILE: PROFILE })!;
  return buildWindowsClaudeDaemonLegEnvironment(SOURCE_ENV, leg, watch)!;
}

function spec(leg: Leg = "inventory", basis: Basis = "config-dir", overrides: Record<string, unknown> = {}): WindowsClaudeHeldContextRunSpec {
  const dir = basis === "config-dir" ? CONFIG_DIR : PROFILE;
  const dirChainLength = dir.split("\\").length;
  return Object.freeze({
    leg,
    file: FILE,
    args: Object.freeze(leg === "version" ? ["--version"] : ["agents", "--json", "--all"]),
    cwdMode: "image-parent",
    cwd: DIR,
    env: legEnv(leg, basis),
    verified: VERIFIED,
    image: IMAGE,
    ancestorIdentities: chainIds(ANCESTORS.length, 100),
    workspace: WORKSPACE,
    workspaceIdentities: chainIds(3, 200),
    workspaceAnchor: Object.freeze({ name: "README.md", identity: Object.freeze({ dev: 3_221_225_473n, ino: 900n, birthtimeNs: 1_550_000_000_000_000_000n }) }),
    config: Object.freeze({
      basis, dir, file: `${dir}\\.claude.json`, dirIdentities: chainIds(dirChainLength, 300), fileIdentity: CONFIG_FILE_ID,
    }),
    ...overrides,
  }) as WindowsClaudeHeldContextRunSpec;
}

/** The same spec in held-workspace mode: cwd is the workspace and the environment adds exactly PWD = workspace. */
function wsSpec(leg: Leg = "inventory", basis: Basis = "config-dir", overrides: Record<string, unknown> = {}): WindowsClaudeHeldContextRunSpec {
  return spec(leg, basis, { cwdMode: "held-workspace", cwd: WORKSPACE, env: { ...legEnv(leg, basis), PWD: WORKSPACE }, ...overrides });
}

const BOUNDS = Object.freeze({ deadline: 5_000, cleanupMs: 1_000, maxOutputBytes: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES });
const VERSION_BOUNDS = Object.freeze({ ...BOUNDS, maxOutputBytes: WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES });

function launch(overrides: Partial<Parameters<typeof buildWindowsClaudeHeldContextRunnerLaunch>[0]> = {}) {
  return buildWindowsClaudeHeldContextRunnerLaunch({
    powershellPath: POWERSHELL, spec: spec(), bounds: BOUNDS, counterDeadlineMs: 123_456.5, nonce: NONCE, ...overrides,
  });
}

function decodeUtf16(source: string, name: string): string {
  const match = new RegExp(`\\$${name}=HcS '([A-Za-z0-9+/=]*)'`, "u").exec(source);
  assert.ok(match, `${name} literal present`);
  return Buffer.from(match[1]!, "base64").toString("utf16le");
}

function list(source: string, name: string): string[] {
  const match = new RegExp(`\\$${name}=@\\(([^)]*)\\)`, "u").exec(source);
  assert.ok(match, `${name} list present`);
  return match[1]!.split(",").map((entry) => /^'([^']*)'$/u.exec(entry)![1]!);
}

function targetEnvOf(source: string): Record<string, string> {
  const envBase64 = /\$EnvB=\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)/u.exec(source)![1]!;
  const block = Buffer.from(envBase64, "base64").toString("utf16le");
  assert.ok(block.endsWith("\u0000\u0000"));
  return Object.fromEntries(block.slice(0, -2).split("\u0000").map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
}

/* ------------------------------------------------------------- rendering */

test("render: each leg's fixed argv, exact leg environment, and every held chain", () => {
  const inventory = launch();
  assert.equal(decodeUtf16(inventory.source, "CmdLine"), `"${FILE}" agents --json --all`);
  assert.equal(decodeUtf16(inventory.source, "Cwd"), DIR);
  assert.equal(decodeUtf16(inventory.source, "CfgFile"), `${CONFIG_DIR}\\.claude.json`);
  assert.deepEqual(list(inventory.source, "WsP").map((entry) => Buffer.from(entry, "base64").toString("utf16le")), ["D:\\", "D:\\work", WORKSPACE]);
  assert.deepEqual(list(inventory.source, "CdP").map((entry) => Buffer.from(entry, "base64").toString("utf16le")),
    ["C:\\", "C:\\Users", "C:\\Users\\dev", CONFIG_DIR]);
  assert.deepEqual(list(inventory.source, "AncP").map((entry) => Buffer.from(entry, "base64").toString("utf16le")), ANCESTORS);
  assert.equal(decodeUtf16(inventory.source, "Anchor"), `${WORKSPACE}\\README.md`);
  assert.match(inventory.source, /\$AnchorE=@\{V='3221225473';I='900';B='\d+'\}/u);
  // Ancestors + executable + workspace chain + workspace anchor + configuration chain + .claude.json.
  assert.equal(inventory.heldObjects, ANCESTORS.length + 1 + 3 + 1 + 4 + 1);
  assert.match(inventory.source, new RegExp(`\\$Held\\.Count -ne ${inventory.heldObjects}\\)`, "u"));
  assert.doesNotMatch(inventory.source, /__[A-Z0-9_]+__/u, "every placeholder is bound");
  const target = targetEnvOf(inventory.source);
  assert.deepEqual(target, { ...legEnv("inventory", "config-dir") });
  assert.equal(target.CLAUDE_CONFIG_DIR, CONFIG_DIR);
  assert.equal(target.USERPROFILE, "");
  for (const secret of SECRETS) assert.ok(!JSON.stringify(target).includes(secret), "no ambient credential reaches the target");
  assert.equal(inventory.helperBaseEnv.CLAUDE_CONFIG_DIR, undefined, "the helper base never carries the configuration name");

  const profile = launch({ spec: spec("inventory", "user-profile") });
  assert.equal(targetEnvOf(profile.source).USERPROFILE, PROFILE);
  assert.equal(targetEnvOf(profile.source).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(profile.helperBaseEnv.USERPROFILE, "");

  const version = launch({ spec: spec("version", "config-dir"), bounds: VERSION_BOUNDS });
  assert.equal(decodeUtf16(version.source, "CmdLine"), `"${FILE}" --version`);
  assert.deepEqual(targetEnvOf(version.source), { ...buildWindowsClaudeVersionEnvironment(SOURCE_ENV)! });
  assert.ok(version.startupFrame.subarray(0, 18).toString("ascii").startsWith("PRG-WHC1 "));
});

test("render: anything but one exact held-context run is refused before anything is rendered", () => {
  const cases: Array<[string, () => unknown]> = [
    ["pwsh, not stock 5.1", () => launch({ powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" })],
    ["bad nonce", () => launch({ nonce: "XYZ" })],
    ["unknown leg", () => launch({ spec: spec("inventory", "config-dir", { leg: "attach" }) })],
    ["version argv on inventory leg", () => launch({ spec: spec("inventory", "config-dir", { args: ["--version"] }) })],
    ["extra argument", () => launch({ spec: spec("inventory", "config-dir", { args: ["agents", "--json", "--all", "--x"] }) })],
    ["attach argv", () => launch({ spec: spec("inventory", "config-dir", { args: ["attach", "abcdef01"] }) })],
    ["cmd shim", () => launch({ spec: spec("inventory", "config-dir", { file: `${DIR}\\claude.cmd` }) })],
    ["cwd not parent", () => launch({ spec: spec("inventory", "config-dir", { cwd: WORKSPACE }) })],
    ["image differs from verification", () => launch({ spec: spec("inventory", "config-dir", { verified: { ...VERIFIED, ctimeNs: VERIFIED.ctimeNs + 100n } }) })],
    ["verification missing", () => launch({ spec: spec("inventory", "config-dir", { verified: null }) })],
    ["short ancestor chain", () => launch({ spec: spec("inventory", "config-dir", { ancestorIdentities: chainIds(ANCESTORS.length - 1, 100) }) })],
    ["workspace UNC", () => launch({ spec: spec("inventory", "config-dir", { workspace: "\\\\server\\share\\repo" }) })],
    ["workspace bare root", () => launch({ spec: spec("inventory", "config-dir", { workspace: "D:\\", workspaceIdentities: chainIds(1, 200) }) })],
    ["workspace short name", () => launch({ spec: spec("inventory", "config-dir", { workspace: "D:\\work\\REPO~1" }) })],
    ["short workspace chain", () => launch({ spec: spec("inventory", "config-dir", { workspaceIdentities: chainIds(2, 200) }) })],
    ["no workspace anchor (an empty workspace cannot be leased)", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: undefined }) })],
    ["anchor is a nested path", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { ...spec().workspaceAnchor, name: "src\\index.ts" } }) })],
    ["anchor is a parent reference", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { ...spec().workspaceAnchor, name: ".." } }) })],
    ["anchor is empty", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { ...spec().workspaceAnchor, name: "" } }) })],
    ["anchor is a device name", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { ...spec().workspaceAnchor, name: "nul.txt" } }) })],
    ["anchor is a short name", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { ...spec().workspaceAnchor, name: "READ~1.MD" } }) })],
    ["anchor is a stream", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { ...spec().workspaceAnchor, name: "a:b" } }) })],
    ["anchor identity malformed", () => launch({ spec: spec("inventory", "config-dir", { workspaceAnchor: { name: "README.md", identity: { dev: 1n, ino: 0n, birthtimeNs: 0n } } }) })],
    ["config basename", () => launch({ spec: spec("inventory", "config-dir", { config: { ...spec().config, file: `${CONFIG_DIR}\\.claude.json.bak` } }) })],
    ["config other dir", () => launch({ spec: spec("inventory", "config-dir", { config: { ...spec().config, file: `${PROFILE}\\.claude.json` } }) })],
    ["config empty file", () => launch({ spec: spec("inventory", "config-dir", { config: { ...spec().config, fileIdentity: { ...CONFIG_FILE_ID, size: 0n } } }) })],
    ["config unknown basis", () => launch({ spec: spec("inventory", "config-dir", { config: { ...spec().config, basis: "home" } }) })],
    ["config basis mismatch", () => launch({ spec: spec("inventory", "config-dir", { config: { ...spec().config, basis: "user-profile" } }) })],
    ["env carries a credential", () => launch({ spec: spec("inventory", "config-dir", { env: { ...legEnv("inventory", "config-dir"), ANTHROPIC_API_KEY: SECRETS[0] } }) })],
    ["inventory env lacks config name", () => launch({ spec: spec("inventory", "config-dir", { env: legEnv("version", "config-dir") }) })],
    ["version env carries config name", () => launch({ spec: spec("version", "config-dir", { env: legEnv("inventory", "config-dir") }), bounds: VERSION_BOUNDS })],
    ["config name points elsewhere", () => launch({ spec: spec("inventory", "config-dir", { env: { ...legEnv("inventory", "config-dir"), CLAUDE_CONFIG_DIR: PROFILE } }) })],
    ["hook marker", () => launch({ spec: spec("inventory", "config-dir", { env: { ...legEnv("inventory", "config-dir"), PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP: "x" } }) })],
    ["version leg over version cap", () => launch({ spec: spec("version"), bounds: { ...BOUNDS } })],
    ["inventory over cap", () => launch({ bounds: { ...BOUNDS, maxOutputBytes: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES + 1 } })],
    ["cleanup over cap", () => launch({ bounds: { ...BOUNDS, cleanupMs: 1_001 } })],
    ["non-FILETIME time", () => launch({ spec: spec("inventory", "config-dir", { config: { ...spec().config, fileIdentity: { ...CONFIG_FILE_ID, mtimeNs: CONFIG_FILE_ID.mtimeNs + 1n } } }) })],
  ];
  for (const [name, attempt] of cases) assert.throws(attempt, Error, name);
});

test("render: held-workspace mode runs from the exact held workspace with exactly PWD added, and binds it to the held chain", () => {
  for (const [leg, basis, bounds] of [["inventory", "config-dir", BOUNDS], ["inventory", "user-profile", BOUNDS], ["version", "config-dir", VERSION_BOUNDS]] as const) {
    const held = launch({ spec: wsSpec(leg, basis), bounds });
    const isolated = launch({ spec: spec(leg, basis), bounds });
    assert.equal(decodeUtf16(held.source, "Cwd"), WORKSPACE, `${leg}/${basis}: cwd is the workspace`);
    assert.equal(decodeUtf16(isolated.source, "Cwd"), DIR, `${leg}/${basis}: image-parent is unchanged`);
    assert.match(held.source, /\$CwdMode='held-workspace'/u);
    assert.match(isolated.source, /\$CwdMode='image-parent'/u);
    assert.equal(held.cwdMode, "held-workspace");
    assert.equal(isolated.cwdMode, "image-parent");
    // Exactly one added entry, PWD = the workspace; nothing else differs, and the helper never sees it.
    const heldEnv = targetEnvOf(held.source);
    const isolatedEnv = targetEnvOf(isolated.source);
    assert.deepEqual(heldEnv, { ...isolatedEnv, PWD: WORKSPACE });
    assert.equal("PWD" in isolatedEnv, false, "image-parent carries no PWD");
    assert.deepEqual(held.env, heldEnv);
    assert.deepEqual(held.helperBaseEnv, isolated.helperBaseEnv);
    assert.equal(held.helperBaseEnv.PWD, undefined);
    // Same held objects, same fixed command line.
    assert.equal(held.heldObjects, isolated.heldObjects);
    assert.equal(decodeUtf16(held.source, "CmdLine"), decodeUtf16(isolated.source, "CmdLine"));
    assert.deepEqual(list(held.source, "WsP"), list(isolated.source, "WsP"));
  }
});

test("render: a missing, unknown, or mismatched working-directory mode, cwd alias, or PWD is refused before anything is rendered", () => {
  const { cwdMode: _mode, ...modeless } = wsSpec() as unknown as Record<string, unknown>;
  const wsEnv = { ...legEnv("inventory", "config-dir"), PWD: WORKSPACE };
  const cases: Array<[string, Record<string, unknown> | WindowsClaudeHeldContextRunSpec]> = [
    ["no mode (never defaulted)", modeless],
    ["undefined mode", wsSpec("inventory", "config-dir", { cwdMode: undefined })],
    ["unknown mode", wsSpec("inventory", "config-dir", { cwdMode: "inherit" })],
    ["attach mode", wsSpec("inventory", "config-dir", { cwdMode: "attach" })],
    ["case variant of a mode", wsSpec("inventory", "config-dir", { cwdMode: "Held-Workspace" })],
    ["mode as a boxed string", wsSpec("inventory", "config-dir", { cwdMode: new String("held-workspace") })],
    // Mode downgrade or upgrade by cwd: each mode admits exactly its own directory.
    ["held-workspace from the image parent", wsSpec("inventory", "config-dir", { cwd: DIR })],
    ["image-parent from the workspace", spec("inventory", "config-dir", { cwd: WORKSPACE, env: wsEnv })],
    ["image-parent with PWD", spec("inventory", "config-dir", { env: { ...legEnv("inventory", "config-dir"), PWD: DIR } })],
    // Aliases of the workspace are never the workspace.
    ["cwd case variant", wsSpec("inventory", "config-dir", { cwd: "D:\\work\\Repo", env: { ...wsEnv, PWD: "D:\\work\\Repo" } })],
    ["cwd trailing separator", wsSpec("inventory", "config-dir", { cwd: `${WORKSPACE}\\`, env: { ...wsEnv, PWD: `${WORKSPACE}\\` } })],
    ["cwd forward slashes", wsSpec("inventory", "config-dir", { cwd: "D:/work/repo" })],
    ["cwd device namespace", wsSpec("inventory", "config-dir", { cwd: `\\\\?\\${WORKSPACE}` })],
    ["cwd short name", wsSpec("inventory", "config-dir", { cwd: "D:\\work\\REPO~1" })],
    ["cwd parent of the workspace", wsSpec("inventory", "config-dir", { cwd: "D:\\work" })],
    ["cwd child of the workspace", wsSpec("inventory", "config-dir", { cwd: `${WORKSPACE}\\src` })],
    ["cwd as a boxed string", wsSpec("inventory", "config-dir", { cwd: new String(WORKSPACE) })],
    // PWD: exactly one own entry, exactly the workspace, never stale, never a variant.
    ["missing PWD", wsSpec("inventory", "config-dir", { env: legEnv("inventory", "config-dir") })],
    ["stale PWD", wsSpec("inventory", "config-dir", { env: { ...wsEnv, PWD: "C:\\stale\\checkout" } })],
    ["PWD with a trailing separator", wsSpec("inventory", "config-dir", { env: { ...wsEnv, PWD: `${WORKSPACE}\\` } })],
    ["PWD case variant", wsSpec("inventory", "config-dir", { env: { ...wsEnv, PWD: "D:\\work\\Repo" } })],
    ["empty PWD", wsSpec("inventory", "config-dir", { env: { ...wsEnv, PWD: "" } })],
    ["lowercase pwd name", wsSpec("inventory", "config-dir", { env: { ...legEnv("inventory", "config-dir"), pwd: WORKSPACE } })],
    ["PWD plus lowercase pwd", wsSpec("inventory", "config-dir", { env: { ...wsEnv, pwd: WORKSPACE } })],
    ["OLDPWD", wsSpec("inventory", "config-dir", { env: { ...wsEnv, OLDPWD: "C:\\stale" } })],
    ["credential beside PWD", wsSpec("inventory", "config-dir", { env: { ...wsEnv, ANTHROPIC_API_KEY: SECRETS[0] } })],
    ["version leg missing PWD", wsSpec("version", "config-dir", { env: legEnv("version", "config-dir") })],
  ];
  for (const [name, runSpec] of cases) {
    const bounds = (runSpec as { leg?: unknown }).leg === "version" ? VERSION_BOUNDS : BOUNDS;
    assert.throws(() => launch({ spec: runSpec as WindowsClaudeHeldContextRunSpec, bounds }), Error, name);
  }
  // A PWD getter that lies after the first read: the rendered value is the workspace, never a later read.
  let reads = 0;
  const lying = { ...legEnv("inventory", "config-dir") } as Record<string, string>;
  Object.defineProperty(lying, "PWD", { enumerable: true, get: () => { reads += 1; return reads === 1 ? WORKSPACE : "C:\\stale"; } });
  const rendered = launch({ spec: wsSpec("inventory", "config-dir", { env: lying }) });
  assert.equal(reads, 1, "PWD is read exactly once");
  assert.equal(targetEnvOf(rendered.source).PWD, WORKSPACE);
  assert.doesNotThrow(() => launch({ spec: wsSpec() }));
});

test("render: argv is compared from the trusted tuple and environment names are refused before any value is read", () => {
  // A sparse three-slot argv, and wrong argv behind overridden array methods, never pass.
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { args: new Array(3) }) }), Error, "sparse argv");
  const lyingArgs = ["--x", "--y", "--z"];
  Object.defineProperty(lyingArgs, "some", { value: () => false });
  Object.defineProperty(lyingArgs, "every", { value: () => true });
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { args: lyingArgs }) }), Error, "overridden some()");
  const inheritedArgs = Object.setPrototypeOf(new Array(3), Object.assign(Object.create(Array.prototype), {
    0: "agents", 1: "--json", 2: "--all",
  })) as unknown[];
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { args: inheritedArgs }) }), Error, "inherited argv");

  // An inherited PATH standing in for the own pinned-empty entry, beside a credential getter.
  let credentialReads = 0;
  const { PATH: _omitted, ...withoutPath } = legEnv("inventory", "config-dir");
  const inheritedPath = Object.assign(Object.create({ PATH: "" }) as Record<string, string>, withoutPath);
  Object.defineProperty(inheritedPath, "ANTHROPIC_API_KEY", { enumerable: true, get: () => { credentialReads += 1; return SECRETS[0]; } });
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { env: inheritedPath }) }), Error, "inherited PATH plus a credential");
  // Every own allowlisted name present, plus a credential getter: refused on the name alone.
  const extra = { ...legEnv("inventory", "config-dir") } as Record<string, string>;
  Object.defineProperty(extra, "CLAUDE_CODE_OAUTH_TOKEN", { enumerable: true, get: () => { credentialReads += 1; return SECRETS[1]; } });
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { env: extra }) }), Error, "extra credential name");
  // An inherited PATH alone (no extra key) is a missing own entry, not a match.
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", {
    env: Object.assign(Object.create({ PATH: "" }) as Record<string, string>, withoutPath),
  }) }), Error, "inherited PATH alone");
  assert.equal(credentialReads, 0, "no credential value was ever read");
  // A case variant of an allowlisted name is not that name.
  const { SystemRoot: systemRoot, ...withoutRoot } = legEnv("inventory", "config-dir");
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { env: { ...withoutRoot, SYSTEMROOT: systemRoot } }) }), Error, "case variant");
  // The exact own environment still renders.
  assert.doesNotThrow(() => launch());
});

test("render: identity chains are validated from own indices and never through caller array methods", () => {
  const valid = chainIds(3, 200);
  // An invalid entry hidden behind a map() that hands back a valid chain.
  const poisoned = valid.map((entry) => ({ ...entry })) as Array<Record<string, unknown>>;
  poisoned[1] = { ...poisoned[1], ino: "1');Remove-Item x;('" };
  Object.defineProperty(poisoned, "map", { value: (callback: (value: unknown, index: number) => unknown) => valid.map(callback) });
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { workspaceIdentities: poisoned }) }), Error, "overridden map()");
  // A missing own index, even with an inherited stand-in.
  const sparse = new Array(3) as unknown[];
  sparse[0] = valid[0];
  sparse[2] = valid[2];
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { workspaceIdentities: sparse }) }), Error, "missing own index");
  const inherited = Object.setPrototypeOf([valid[0], undefined, valid[2]], Object.assign(Object.create(Array.prototype), { 1: valid[1] })) as unknown[];
  delete inherited[1];
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { ancestorIdentities: inherited }) }), Error, "inherited index");
  // The configuration-directory chain goes through the same validation.
  const base = spec();
  const configIds = base.config.dirIdentities.map((entry) => ({ ...entry })) as Array<Record<string, unknown>>;
  configIds[0] = { ...configIds[0], dev: -1n };
  Object.defineProperty(configIds, "map", { value: (callback: (value: unknown, index: number) => unknown) => base.config.dirIdentities.map(callback) });
  assert.throws(() => launch({ spec: spec("inventory", "config-dir", { config: { ...base.config, dirIdentities: configIds } }) }), Error, "config-dir map()");
});

test("render: the configuration file is read once and the helper holds only the selected .claude.json", () => {
  for (const basis of ["config-dir", "user-profile"] as const) {
    const base = spec("inventory", basis);
    const selected = base.config.file;
    let reads = 0;
    const config = { ...base.config } as Record<string, unknown>;
    Object.defineProperty(config, "file", {
      enumerable: true,
      get: () => { reads += 1; return reads <= 2 ? selected : `${base.config.dir}\\other.json`; },
    });
    const rendered = launch({ spec: spec("inventory", basis, { config }) });
    assert.equal(reads, 1, `${basis}: the caller's file is read exactly once`);
    assert.equal(decodeUtf16(rendered.source, "CfgFile"), selected, `${basis}: the held file is the selected .claude.json`);
    assert.ok(selected.endsWith("\\.claude.json"));
  }
});

test("source: one no-follow open per held object, no delete sharing, read-only sharing for files, no content read", () => {
  const source = launch().source;
  const opens = [...source.matchAll(/\$K::CreateFileW\(([^\n]*)\)/gu)];
  assert.equal(opens.length, 1, "every held object goes through the one HcHold open");
  assert.match(opens[0]![0], /CreateFileW\(\(HcW \$path\),0x100081,\$share,\$Z,3,\$flags,\$Z\)/u);
  assert.match(source, /\$share=if\(\$kind -ceq 'F'\)\{1\}else\{3\};\$flags=if\(\$kind -ceq 'F'\)\{0x00200000\}else\{0x02200000\}/u,
    "files share read only, directories and the anchor read/write; every open targets the reparse point itself");
  assert.match(source, /HcHold \$CfgFile 'F' \$CfgE 'config-file'/u);
  assert.match(source, /HcHold \$File 'F' \$ImgE 'image'/u);
  assert.match(source, /HcChain \$WsP \$WsV \$WsI \$WsB 'workspace'\nHcHold \$Anchor 'A' \$AnchorE 'workspace-anchor'/u,
    "the workspace anchor is held right after the workspace chain, keeping the workspace non-empty");
  assert.match(source, /function HcAnyOk\(\$f,\$e\)\{\$null -ne \$f -and \(\$f\.A -band 0x400\) -eq 0 -and/u, "the anchor is never a reparse point");
  assert.match(source, /HcHold \(HcS \$ps\[\$ix\]\) 'D' /u);
  for (const forbidden of ["ReadFile", "WriteFile", "DeleteFile", "MoveFile", "SetFileInformation", "OpenProcess", "Add-Type", "Start-Process", "Invoke-Expression"]) {
    assert.ok(!source.includes(forbidden), `no ${forbidden}`);
  }
  // Only the two child pipes are ever wrapped in a stream.
  assert.deepEqual([...source.matchAll(/SafeFileHandle\]::new\((\$\w+),/gu)].map((match) => match[1]), ["$OutR", "$ErrR"]);
  assert.match(source, /\$e\.N='\\\\\?\\'\+\$path/u, "every object's canonical spelling is \\\\?\\ plus the requested path");
  assert.match(source, /HcSame \(HcFinal \$h 0\) \$e\.N/u, "the normalized DOS path read from the handle must match exactly");
});

test("source: every held chain root must be NTFS by a handle query, before any child exists", () => {
  const template = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE;
  assert.match(template, /function HcNtfs\(\[IntPtr\]\$h\)\{try\{\$fs=\[byte\[\]\]::new\(64\);if\(-not \$K::GetVolumeInformationByHandleW\(\$h,\$Z,0,\$Z,\$Z,\$Z,\$fs,32\)\)\{return \$false\};HcSame \(\(\[Text\.Encoding\]::Unicode\.GetString\(\$fs\)\)\.Split\(\[char\]0\)\[0\]\) 'NTFS'\}catch\{return \$false\}\}/u,
    "the file-system name comes from the retained handle and must be exactly NTFS; any failure is false");
  assert.match(template, /HcDef 'GetVolumeInformationByHandleW' \$TF @\(\$TI,\$TI,\$TN,\$TI,\$TI,\$TI,\$TY,\$TN\)/u);
  const hold = template.slice(template.indexOf("function HcHold("), template.indexOf("function HcChain("));
  const gate = hold.indexOf("if($kind -ceq 'D' -and $path.Length -eq 3 -and -not (HcNtfs $h)){HcNotCreated 'unsupported-filesystem'}");
  assert.ok(gate > hold.indexOf("HcSame (HcFinal $h 0) $e.N") && gate < hold.indexOf("$Held.Add($e)"),
    "the root gate runs on the opened, canonical handle before it is accepted as held");
  assert.match(template, /function HcChain\(\$ps,\$vs,\$is,\$bs,\[string\]\$stage\)\{for\(\$ix=0;\$ix -lt \$ps\.Count;\$ix\+\+\)\{HcHold \(HcS \$ps\[\$ix\]\) 'D' /u,
    "every chain element, starting with its root, is held as a directory");
  const create = template.indexOf("$Made=$K::CreateProcessW(");
  for (const chain of ["HcChain $AncP $AncV $AncI $AncB 'ancestor'", "HcChain $WsP $WsV $WsI $WsB 'workspace'", "HcChain $CdP $CdV $CdI $CdB 'config-dir'"]) {
    const index = template.indexOf(chain);
    assert.ok(index > 0 && index < create, `${chain} precedes CreateProcessW`);
  }
  // Every rendered chain starts at its three-character drive root, so each root reaches the gate.
  const source = launch().source;
  for (const name of ["AncP", "WsP", "CdP"]) {
    const list = new RegExp(`\\$${name}=@\\(([^)]*)\\)`, "u").exec(source);
    assert.ok(list, `${name} rendered`);
    const paths = [...list[1]!.matchAll(/'([A-Za-z0-9+/=]*)'/gu)].map((match) => Buffer.from(match[1]!, "base64").toString("utf16le"));
    assert.ok(paths.length > 0, `${name} non-empty`);
    assert.match(paths[0]!, /^[A-Z]:\\$/u, `${name} starts at a drive root`);
    assert.ok(paths.slice(1).every((path) => path.length > 3), `${name}: only the root has length 3`);
  }
});

test("source: held context is rechecked before create, before resume, and after the owned job settled, before any close", () => {
  const source = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE;
  const at = (needle: string): number => {
    const index = source.indexOf(needle);
    assert.ok(index >= 0, `present: ${needle}`);
    return index;
  };
  const beforeCreate = at("if(-not (HcHeldTrue)){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'context-changed'}");
  const create = at("$Made=$K::CreateProcessW(");
  const imageMismatch = at("HcPreResume 'image-mismatch'");
  const beforeResume = at("if(-not (HcHeldTrue)){HcPreResume 'context-changed'}");
  const resume = at("$Prev=$K::ResumeThread($HThread)");
  assert.ok(beforeCreate < create && create < imageMismatch && imageMismatch < beforeResume && beforeResume < resume);
  const teardown = source.slice(at("function HcTeardown"), at("function HcUnsettled"));
  const witness = teardown.indexOf("$empty=$true");
  const drained = teardown.indexOf("HcDrain $ErrSt $CleanEnd");
  const post = teardown.indexOf("if($ok){$Flag.PostOk=(HcHeldTrue)}");
  const close = teardown.indexOf("foreach($h in @($Owned.ToArray())){if(-not $K::CloseHandle($h))");
  assert.ok(witness > 0 && witness < drained && drained < post && post < close,
    "the after-settlement recheck follows the empty-job witness and drains and precedes every close");
  const final = source.slice(at("if(-not (HcTeardown $SettleAt))"));
  assert.ok(final.indexOf("if(-not $Flag.PostOk){HcEmit 'LOST after-settlement") < final.indexOf("HcEmit ('EXITED '"));
  assert.match(source, /function HcHeldTrue\{\$r=HcHeldOk;\$r -is \[bool\] -and \$r\}/u, "only a single literal true passes");
});

test("source: the cwd is one held directory handle in either mode and the suspended child's parameters are exact before resume", () => {
  const source = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE;
  const at = (needle: string): number => {
    const index = source.indexOf(needle);
    assert.ok(index >= 0, `present: ${needle}`);
    return index;
  };
  // Binding: the last held ancestor (image-parent) or the last held workspace-chain directory (held-workspace), nothing else.
  // Held order: ancestors, image, workspace chain, anchor, ...: index AncP.Count-1 is the image's parent and
  // AncP.Count+WsP.Count is the workspace itself; the canonical-name check below proves the arithmetic.
  assert.ok(at("HcChain $AncP $AncV $AncI $AncB 'ancestor'\nHcHold $File 'F' $ImgE 'image'") >= 0);
  assert.ok(at("HcChain $WsP $WsV $WsI $WsB 'workspace'\nHcHold $Anchor 'A' $AnchorE 'workspace-anchor'") >= 0);
  const bind = at("if($CwdMode -ceq 'image-parent'){$CwdE=$Held[$AncP.Count-1]}elseif($CwdMode -ceq 'held-workspace'){$CwdE=$Held[$AncP.Count+$WsP.Count]}");
  const unbound = at("if($null -eq $CwdE -or $CwdE.K -cne 'D' -or -not (HcSame $CwdE.N $CwdN)){HcNotCreated 'cwd-unbound'}");
  const create = at("$Made=$K::CreateProcessW(");
  assert.ok(at("if($Held.Count -ne __HELD_COUNT__)") < bind && bind < unbound && unbound < create);
  assert.match(source, /\$CwdN='\\\\\?\\'\+\$Cwd;/u);
  // Every checkpoint rechecks the binding from the cwd's own held handle.
  assert.match(source, /function HcHeldOk\{[^\n]*if\(\$null -eq \$CwdE -or -not \(HcSame \(HcFinal \$CwdE\.H 0\) \$CwdN\)\)\{return \$false\}/u);
  // CreateProcessW receives exactly that cwd.
  assert.match(source, /\$CwdW=HcW \$Cwd;/u);
  assert.match(source, /CreateProcessW\(\$FileW,\$CmdW,\$Z,\$Z,\$true,0x08080404,\$EnvB,\$CwdW,\$Si,\$Pi\)/u);
  // The suspended child's own parameters: normalized, current directory = cwd + '\', exact command line, exact block.
  const params = source.slice(at("function HcParamsOk{"), at("function HcParamsTrue{"));
  assert.match(params, /NtQueryInformationProcess\(\$HProc,0,\$pbi,48,\$rl\) -ne 0 -or \$rl\[0\] -ne 48/u);
  assert.match(params, /-band 1\) -eq 0\)\{return \$false\}/u, "only normalized parameters are read");
  assert.match(params, /HcUstr \$par 0x38 \(\[Text\.Encoding\]::Unicode\.GetBytes\(\$CwdDos\)\)/u);
  // Windows records a directory with one trailing separator; a drive-root image parent already ends in one.
  assert.match(source, /\$CwdDos=if\(\$Cwd\.EndsWith\('\\'\)\)\{\$Cwd\}else\{\$Cwd\+'\\'\};/u);
  assert.match(params, /HcUstr \$par 0x70 \(\[Text\.Encoding\]::Unicode\.GetBytes\(\$CmdLine\)\)/u);
  assert.match(params, /\[BitConverter\]::ToInt64\(\$par,0x3F0\) -ne \$EnvB\.Length/u);
  assert.match(params, /HcBytesEq \(HcRead \(\[BitConverter\]::ToInt64\(\$par,0x80\)\) \$EnvB\.Length\) \$EnvB/u);
  assert.match(source, /function HcParamsTrue\{\$r=HcParamsOk;\$r -is \[bool\] -and \$r\}/u);
  const imageMismatch = at("HcPreResume 'image-mismatch'");
  const childParams = at("if(-not (HcParamsTrue)){HcPreResume 'child-parameters'}");
  const beforeResume = at("if(-not (HcHeldTrue)){HcPreResume 'context-changed'}");
  const resume = at("$Prev=$K::ResumeThread($HThread)");
  assert.ok(create < imageMismatch && imageMismatch < childParams && childParams < beforeResume && beforeResume < resume);
  // Reading the child is through the owned process handle only; nothing writes to it.
  assert.equal([...source.matchAll(/ReadProcessMemory\(\$HProc,/gu)].length, 1);
  for (const forbidden of ["WriteProcessMemory", "OpenProcess", "VirtualAllocEx", "CreateRemoteThread", "SetCurrentDirectory"]) {
    assert.ok(!source.includes(forbidden), `no ${forbidden}`);
  }
  assert.match(source, /CWD='\+\$CwdMode\+' PARAMS=cwd,environment,command-line CHECKS=/u);
});

/* -------------------------------------------------------------- receipts */

const HELD = launch().heldObjects;

function exitedRecord(fields: { kind?: string; bytes?: number; capture?: string; total?: number; held?: number; out?: string; checks?: string; cwd?: string; params?: string } = {}): string {
  const out = fields.out ?? Buffer.from("[]\n").toString("base64");
  return `PRG-WHC1 ${NONCE} EXITED ${fields.kind ?? "completed"} BYTES=${fields.bytes ?? 3} CAPTURE=${fields.capture ?? "40"} TOTAL=${fields.total ?? 50} ACTIVE=0 LISTED=0 HELD=${fields.held ?? HELD} CWD=${fields.cwd ?? "image-parent"} PARAMS=${fields.params ?? "cwd,environment,command-line"} CHECKS=${fields.checks ?? "before-create,before-resume,after-settlement"} OUT=${out}\n`;
}

function exitOf(stdout: string, code: number | null, signal: string | null = null, cwdMode: string = "image-parent") {
  return {
    stdout: Buffer.from(stdout, "ascii"), code, signal, receivedAt: 1_000, nonce: NONCE, maxOutputBytes: BOUNDS.maxOutputBytes, heldObjects: HELD,
    cwdMode: cwdMode as "image-parent" | "held-workspace",
  };
}

test("receipts: only the exact record, nonce, exit code, checkpoints, and held count yield held-context evidence", () => {
  const positive = classifyWindowsClaudeHeldContextRunnerExit(exitOf(exitedRecord(), 0));
  assert.equal(positive.exactChild, "exited");
  if (positive.exactChild !== "exited") return;
  assert.equal(positive.stdout, "[]\n");
  assert.equal(positive.launch, "suspended-image-name-matched");
  assert.equal(positive.descendants, "witnessed-empty");
  assert.equal(positive.heldContext.heldObjects, HELD);
  assert.deepEqual([...positive.heldContext.checkpoints], ["before-create", "before-resume", "after-settlement"]);
  assert.equal(positive.heldContext.authority, "none");
  assert.deepEqual(decodeWindowsClaudeHeldContextRunReceipt(positive), positive, "the contract decoder accepts the runner's own receipt");

  const unsettled = (stdout: string, code: number | null, signal: string | null = null): void => {
    assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(stdout, code, signal)).exactChild, "unsettled", stdout);
  };
  unsettled(exitedRecord({ held: HELD - 1 }), 0);
  unsettled(exitedRecord({ checks: "before-create,before-resume" }), 0);
  unsettled(exitedRecord(), WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["not-created"]!);
  unsettled(exitedRecord().replace(NONCE, "f".repeat(32)), 0);
  unsettled(exitedRecord().replace("ACTIVE=0 LISTED=0 ", ""), 0);
  unsettled(exitedRecord() + exitedRecord(), 0);
  unsettled(exitedRecord(), 0, "SIGTERM");
  unsettled(exitedRecord({ kind: "timeout", out: "AAAA" }), 0);
  unsettled(`PRG-WHC1 ${NONCE} LOST after-settlement ACTIVE=0 LISTED=0\n`, 0);
  unsettled(`PRG-WHC1 ${NONCE} UNSETTLED teardown\n`, WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT.unsettled!);
  // The version-only runner's record is not this runner's record.
  unsettled(`PRG-WVR1 ${NONCE} EXITED completed BYTES=3 CAPTURE=40 TOTAL=50 ACTIVE=0 LISTED=0 OUT=W10K\n`, 0);

  assert.deepEqual(classifyWindowsClaudeHeldContextRunnerExit(exitOf(`PRG-WHC1 ${NONCE} LOST after-settlement ACTIVE=0 LISTED=0\n`,
    WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["context-lost"]!)), { exactChild: "context-lost", ownedHandles: "closed", descendants: "witnessed-empty" });
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(`PRG-WHC1 ${NONCE} PRERESUME context-changed ACTIVE=0 LISTED=0\n`,
    WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["terminated-before-resume"]!)).exactChild, "terminated-before-resume");
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(`PRG-WHC1 ${NONCE} NOTCREATED workspace-canonical\n`,
    WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["not-created"]!)).exactChild, "not-created");
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(`PRG-WHC1 ${NONCE} UNSETTLED create-uncertain\n`,
    WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT.unsettled!)).exactChild, "spawn-uncertain");
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf("", 0x5052_4800 + 57)).exactChild, "not-created");
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf("", 0)).exactChild, "spawn-uncertain");
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit({ get stdout(): Buffer { throw new Error("x"); } } as never).exactChild, "unsettled");
});

test("receipts: the record must report exactly the spec's working-directory mode and the exact child parameters (no downgrade)", () => {
  const heldWorkspace = classifyWindowsClaudeHeldContextRunnerExit(exitOf(exitedRecord({ cwd: "held-workspace" }), 0, null, "held-workspace"));
  assert.equal(heldWorkspace.exactChild, "exited");
  if (heldWorkspace.exactChild !== "exited") return;
  assert.equal(heldWorkspace.heldContext.cwdMode, "held-workspace");
  assert.equal(heldWorkspace.heldContext.childParameters, "suspended-cwd-environment-command-line-exact");
  assert.equal(heldWorkspace.heldContext.authority, "none");
  assert.deepEqual(decodeWindowsClaudeHeldContextRunReceipt(heldWorkspace), heldWorkspace);
  const isolated = classifyWindowsClaudeHeldContextRunnerExit(exitOf(exitedRecord(), 0));
  assert.equal(isolated.exactChild === "exited" && isolated.heldContext.cwdMode, "image-parent");

  const unsettled = (name: string, stdout: string, cwdMode: string): void => {
    assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(stdout, 0, null, cwdMode)).exactChild, "unsettled", name);
  };
  unsettled("downgrade: image-parent record for a held-workspace spec", exitedRecord(), "held-workspace");
  unsettled("upgrade: held-workspace record for an image-parent spec", exitedRecord({ cwd: "held-workspace" }), "image-parent");
  unsettled("unknown record mode", exitedRecord({ cwd: "inherit" }), "held-workspace");
  unsettled("unknown spec mode", exitedRecord({ cwd: "held-workspace" }), "inherit");
  unsettled("partial child parameters", exitedRecord({ cwd: "held-workspace", params: "cwd,environment" }), "held-workspace");
  unsettled("no child parameters", exitedRecord({ cwd: "held-workspace" }).replace(" PARAMS=cwd,environment,command-line", ""), "held-workspace");
  unsettled("no mode field", exitedRecord().replace(" CWD=image-parent", ""), "image-parent");
  // The child-parameters refusal is a before-resume termination, never evidence.
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(`PRG-WHC1 ${NONCE} PRERESUME child-parameters ACTIVE=0 LISTED=0\n`,
    WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["terminated-before-resume"]!, null, "held-workspace")).exactChild, "terminated-before-resume");
  assert.equal(classifyWindowsClaudeHeldContextRunnerExit(exitOf(`PRG-WHC1 ${NONCE} NOTCREATED cwd-unbound\n`,
    WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["not-created"]!, null, "held-workspace")).exactChild, "not-created");
});

test("contract: the decoder refuses tampered evidence and the version-only shape; bindings never substitute", () => {
  const positive = classifyWindowsClaudeHeldContextRunnerExit(exitOf(exitedRecord(), 0)) as Extract<WindowsClaudeHeldContextRunReceipt, { exactChild: "exited" }>;
  const tamper = (heldContext: unknown): unknown => decodeWindowsClaudeHeldContextRunReceipt({ ...positive, heldContext });
  assert.equal(tamper(undefined), null, "a version-only exited receipt carries no held context");
  assert.equal(tamper({ ...positive.heldContext, authority: "attach" }), null);
  assert.equal(tamper({ ...positive.heldContext, checkpoints: ["before-create"] }), null);
  assert.equal(tamper({ ...positive.heldContext, heldObjects: 1.5 }), null);
  assert.equal(tamper({ ...positive.heldContext, heldObjects: 7 }), null, "every lease holds at least eight objects");
  const { cwdMode: _cwdMode, ...modeless } = positive.heldContext;
  assert.equal(tamper(modeless), null, "evidence without a working-directory mode");
  assert.equal(tamper({ ...positive.heldContext, cwdMode: "inherit" }), null);
  assert.equal(tamper({ ...positive.heldContext, cwdMode: new String("held-workspace") }), null);
  const { childParameters: _params, ...unparametered } = positive.heldContext;
  assert.equal(tamper(unparametered), null, "evidence without the child-parameters proof");
  assert.equal(tamper({ ...positive.heldContext, childParameters: "unverified" }), null);
  assert.equal((decodeWindowsClaudeHeldContextRunReceipt({ ...positive, heldContext: { ...positive.heldContext, cwdMode: "held-workspace" } }) as typeof positive)
    .heldContext.cwdMode, "held-workspace", "the decoder reports the mode as given; the consumer compares it with its own request");
  // A sparse three-slot array, or wrong values behind an overridden some(), never becomes the canonical tuple.
  assert.equal(tamper({ ...positive.heldContext, checkpoints: new Array(3) }), null);
  const lying = ["after-settlement", "before-resume", "before-create"];
  Object.defineProperty(lying, "some", { value: () => false });
  Object.defineProperty(lying, "every", { value: () => true });
  assert.equal(tamper({ ...positive.heldContext, checkpoints: lying }), null);
  const inherited = Object.setPrototypeOf(new Array(3), Object.assign(Object.create(Array.prototype), {
    0: "before-create", 1: "before-resume", 2: "after-settlement",
  })) as unknown[];
  assert.equal(tamper({ ...positive.heldContext, checkpoints: inherited }), null, "only own indices count");
  assert.notEqual(tamper({ ...positive.heldContext, checkpoints: ["before-create", "before-resume", "after-settlement"] }), null);
  assert.equal(decodeWindowsClaudeHeldContextRunReceipt({ ...positive, descendants: "unproven" }), null);
  assert.equal(decodeWindowsClaudeHeldContextRunReceipt({ exactChild: "context-lost", ownedHandles: "open", descendants: "witnessed-empty" }), null);
  assert.equal(decodeWindowsClaudeHeldContextRunReceipt({ get exactChild(): string { throw new Error("x"); } }), null);

  const held = createWindowsClaudeHeldContextRunner({ powershellPath: POWERSHELL });
  const version = createWindowsClaudeVersionRunner({ powershellPath: POWERSHELL });
  assert.equal(held.binding, WINDOWS_CLAUDE_HELD_CONTEXT_BINDING);
  assert.ok(Object.isFrozen(held));
  assert.equal(windowsExactImageRun(held), null, "the version probe and current resolver can never run the held-context runner");
  assert.equal(windowsClaudeHeldContextRun(version), null, "the version-only runner is never a held-context fallback");
  assert.equal(windowsClaudeHeldContextRun({ binding: WINDOWS_CLAUDE_HELD_CONTEXT_BINDING }), null);
  assert.equal(typeof windowsClaudeHeldContextRun(held), "function");
});

test("inert: no product module imports the held-context runner or its contract", () => {
  const root = join(__dirname, "..", "..", "src");
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.name.endsWith(".ts") || entry.name.startsWith("native-windows-claude-held-context-")) continue;
      const text = readFileSync(path, "utf8");
      // The one declared consumer: the inert daemon inventory module's explicit,
      // authority-free held-context observation reads the contract and the
      // runner's reviewed-instance check only (it never constructs a runner).
      // Nothing imports that module from a product path (see the held-context
      // inventory suite).
      if (entry.name === "native-windows-claude-daemon-inventory.ts") {
        const code = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
        if (/createWindowsClaudeHeldContextRunner|buildWindowsClaudeHeldContextRunnerLaunch/u.test(code)) offenders.push(path);
        continue;
      }
      // The inert selector commitment pins the observed inventory spec. The
      // inert held attach coordinator and ConPTY adapter use the contract and
      // the reviewed attach client renderer. None imports the runner module,
      // constructs a runner, or renders a runner launch.
      if (entry.name === "native-windows-claude-attach-selector-commitment.ts" || entry.name === "native-windows-claude-held-attach-coordinator.ts"
        || entry.name === "native-windows-claude-held-attach-conpty.ts") {
        const code = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
        if (/native-windows-claude-held-context-runner"|createWindowsClaudeHeldContextRunner|buildWindowsClaudeHeldContextRunnerLaunch/u.test(code)) {
          offenders.push(path);
        }
        continue;
      }
      if (/native-windows-claude-held-context-/u.test(text)) offenders.push(path);
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
  // The reverse dependency is forbidden: neither held-context module imports the inventory module.
  for (const name of ["native-windows-claude-held-context-runner.ts", "native-windows-claude-held-context-contract.ts"]) {
    const code = readFileSync(join(root, "session-host", name), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    assert.doesNotMatch(code, /native-windows-claude-daemon-inventory"/u, name);
  }
});

/* ---------------------------------------------------------------- runner */

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kills = 0;
  frame: Buffer = Buffer.alloc(0);
  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => { this.frame = Buffer.concat([this.frame, chunk]); });
  }
  kill(): boolean {
    this.kills += 1;
    return true;
  }
  finish(stdout: string | Buffer, code: number | null, signal: string | null = null): void {
    this.stdout.end(stdout);
    this.stderr.end("diagnostic noise\n");
    setImmediate(() => {
      this.emit("exit", code, signal);
      this.emit("close", code, signal);
    });
  }
}

type Behavior = (child: FakeChild) => void;

function fakeRunner(behavior: Behavior, duringSpawn?: () => void) {
  const calls: Array<{ file: string; args: readonly string[]; options: SpawnOptions }> = [];
  const children: FakeChild[] = [];
  const spawn = (file: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    calls.push({ file, args, options });
    const child = new FakeChild();
    children.push(child);
    duringSpawn?.();
    setImmediate(() => behavior(child));
    return child as unknown as ChildProcess;
  };
  const instance = createWindowsClaudeHeldContextRunner({
    powershellPath: POWERSHELL, spawn, counterNs: () => 9_000_000_000n, nonce: () => NONCE, userProfile: () => PROFILE,
  });
  return { instance, calls, children };
}

const spawned = (then: Behavior): Behavior => (child) => {
  child.emit("spawn");
  if (child.stdin.writableFinished) then(child);
  else child.stdin.once("finish", () => then(child));
};

test("runner: one hidden PowerShell spawn; the helper never sees the configuration name; record becomes the receipt", async () => {
  const { instance, calls, children } = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)));
  const receipt = await instance.run(spec(), BOUNDS, () => 0);
  assert.equal(receipt.exactChild, "exited");
  assert.equal(calls.length, 1);
  const { file, options } = calls[0]!;
  assert.equal(file, POWERSHELL);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, false);
  assert.deepEqual(options.env, { ...buildWindowsClaudeVersionEnvironment(SOURCE_ENV)!, USERPROFILE: PROFILE });
  assert.equal((options.env as Record<string, string>).CLAUDE_CONFIG_DIR, undefined);
  const expected = buildWindowsClaudeHeldContextRunnerLaunch({
    powershellPath: POWERSHELL, spec: spec(), bounds: BOUNDS, counterDeadlineMs: 9_000 + 5_000, nonce: NONCE,
  });
  assert.ok(children[0]!.frame.equals(expected.startupFrame));
  assert.equal(targetEnvOf(children[0]!.frame.toString("ascii")).CLAUDE_CONFIG_DIR, CONFIG_DIR);
});

test("runner: held-workspace never reads the host PWD, never gives the helper PWD, and refuses a downgraded record", async () => {
  const hostPwd = process.env.PWD;
  process.env.PWD = "C:\\stale\\host\\checkout";
  try {
    const { instance, calls, children } = fakeRunner(spawned((child) => child.finish(exitedRecord({ cwd: "held-workspace" }), 0)));
    const receipt = await instance.run(wsSpec(), BOUNDS, () => 0);
    assert.equal(receipt.exactChild, "exited");
    assert.equal(receipt.exactChild === "exited" && receipt.heldContext.cwdMode, "held-workspace");
    const helperEnv = calls[0]!.options.env as Record<string, string>;
    assert.deepEqual(helperEnv, { ...buildWindowsClaudeVersionEnvironment(SOURCE_ENV)!, USERPROFILE: PROFILE }, "the helper's environment is unchanged by the mode");
    assert.equal(Object.keys(helperEnv).some((name) => name.toUpperCase() === "PWD"), false);
    const frame = children[0]!.frame.toString("ascii");
    assert.equal(targetEnvOf(frame).PWD, WORKSPACE, "the target's PWD is the held workspace, never the host's");
    assert.ok(!frame.includes(Buffer.from("C:\\stale\\host\\checkout", "utf16le").toString("base64")));
    // The same run answered with an image-parent record is a downgrade: never a receipt.
    const downgraded = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)));
    assert.equal((await downgraded.instance.run(wsSpec(), BOUNDS, () => 0)).exactChild, "unsettled");
    // A mismatched held-workspace spec starts nothing.
    const refused = fakeRunner(spawned((child) => child.finish(exitedRecord({ cwd: "held-workspace" }), 0)));
    assert.equal((await refused.instance.run(wsSpec("inventory", "config-dir", { cwd: DIR }), BOUNDS, () => 0)).exactChild, "not-created");
    assert.equal((await refused.instance.run(wsSpec("inventory", "config-dir", { env: { ...legEnv("inventory", "config-dir"), PWD: "C:\\stale\\host\\checkout" } }), BOUNDS, () => 0)).exactChild, "not-created");
    assert.equal(refused.calls.length, 0, "nothing is spawned for a mismatched mode, cwd, or PWD");
  } finally {
    if (hostPwd === undefined) delete process.env.PWD;
    else process.env.PWD = hostPwd;
  }
});

test("runner: abort, deadline, flood, and late close never become a clean result", async () => {
  // Aborted before the run: nothing is spawned.
  const pre = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)));
  assert.equal((await pre.instance.run(spec(), BOUNDS, () => 0, AbortSignal.abort())).exactChild, "not-created");
  assert.equal(pre.calls.length, 0);
  // An invalid spec or a passed deadline starts nothing.
  assert.equal((await pre.instance.run(spec("inventory", "config-dir", { args: ["--help"] }), BOUNDS, () => 0)).exactChild, "not-created");
  assert.equal((await pre.instance.run(spec(), BOUNDS, () => 6_000)).exactChild, "not-created");
  assert.equal(pre.calls.length, 0);
  // Aborted in flight: the helper is killed by its handle and the answer is unsettled.
  const controller = new AbortController();
  const inflight = fakeRunner(spawned(() => controller.abort()));
  assert.equal((await inflight.instance.run(spec(), BOUNDS, () => 0, controller.signal)).exactChild, "unsettled");
  assert.equal(inflight.children[0]!.kills, 1);
  // A flood beyond the leg's record cap is killed and unsettled.
  const flood = fakeRunner(spawned((child) => child.finish(Buffer.alloc(windowsClaudeHeldContextRecordCap(VERSION_BOUNDS.maxOutputBytes) + 1, 0x41), 0)));
  assert.equal((await flood.instance.run(spec("version"), VERSION_BOUNDS, () => 0)).exactChild, "unsettled");
  assert.equal(flood.children[0]!.kills, 1);
  // A cap that grows after its first (validated) read: the parent keeps the validated cap, so the same flood is killed.
  let capReads = 0;
  const shiftingBounds = {
    deadline: VERSION_BOUNDS.deadline,
    cleanupMs: VERSION_BOUNDS.cleanupMs,
    get maxOutputBytes() { capReads += 1; return capReads === 1 ? VERSION_BOUNDS.maxOutputBytes : BOUNDS.maxOutputBytes; },
  };
  assert.ok(BOUNDS.maxOutputBytes > VERSION_BOUNDS.maxOutputBytes);
  const shifting = fakeRunner(spawned((child) => child.finish(Buffer.alloc(windowsClaudeHeldContextRecordCap(VERSION_BOUNDS.maxOutputBytes) + 1, 0x41), 0)));
  assert.equal((await shifting.instance.run(spec("version"), shiftingBounds, () => 0)).exactChild, "unsettled");
  assert.equal(shifting.children[0]!.kills, 1, "killed against the validated cap");
  assert.equal(capReads, 1, "the caller's cap is read exactly once");
  // A valid record observed at or after the final deadline is unsettled.
  let clock = 0;
  const late = fakeRunner(spawned((child) => { clock = 6_000; child.finish(exitedRecord(), 0); }));
  assert.equal((await late.instance.run(spec(), BOUNDS, () => clock)).exactChild, "unsettled");
  // A throwing spawn is uncertain; an error before `spawn` is not-created.
  const throwing = createWindowsClaudeHeldContextRunner({
    powershellPath: POWERSHELL, spawn: () => { throw new Error("x"); }, nonce: () => NONCE, userProfile: () => PROFILE,
  });
  assert.equal((await throwing.run(spec(), BOUNDS, () => 0)).exactChild, "spawn-uncertain");
  const failed = fakeRunner((child) => child.emit("error", new Error("ENOENT")));
  assert.equal((await failed.instance.run(spec(), BOUNDS, () => 0)).exactChild, "not-created");
  // A missing helper USERPROFILE starts nothing (below).
});

test("runner: an abort raised during the spawn, or swallowed by another listener, never yields a receipt", async () => {
  // Aborted synchronously inside the spawn call, then the helper writes a valid record anyway.
  const during = new AbortController();
  const raced = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)), () => during.abort());
  const racedReceipt = await raced.instance.run(spec(), BOUNDS, () => 0, during.signal);
  assert.ok(racedReceipt.exactChild === "unsettled" || racedReceipt.exactChild === "spawn-uncertain", racedReceipt.exactChild);
  assert.ok(raced.children[0]!.kills >= 1, "the helper is killed by its exact handle");
  // An earlier listener calls stopImmediatePropagation(); the runner still observes the abort.
  const swallowed = new AbortController();
  swallowed.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
  const quiet = fakeRunner(spawned((child) => {
    swallowed.abort();
    child.finish(exitedRecord(), 0);
  }));
  assert.equal((await quiet.instance.run(spec(), BOUNDS, () => 0, swallowed.signal)).exactChild, "unsettled");
  assert.ok(quiet.children[0]!.kills >= 1);
  // Even if no listener fires before `close`, close rechecks the signal before accepting a record.
  const late = new AbortController();
  const lateAbort = fakeRunner(spawned((child) => {
    child.stdout.end(exitedRecord());
    child.stderr.end();
    setImmediate(() => {
      Object.defineProperty(late.signal, "aborted", { get: () => true });
      child.emit("close", 0, null);
    });
  }));
  const startedAt = performance.now();
  assert.equal((await lateAbort.instance.run(spec(), BOUNDS, () => 0, late.signal)).exactChild, "unsettled");
  assert.ok(performance.now() - startedAt < 2_000, "decided by the close-time recheck, not by the watchdog");
  assert.equal(lateAbort.children[0]!.kills, 0, "nothing was left to kill: the helper had already closed");
});

test("runner: a throwing or non-finite clock after the spawn resolves a bounded uncertain receipt", async () => {
  // The first two reads happen before the spawn; the third arms the watchdog; the fourth stamps `close`.
  const clockFailingAt = (call: number, failure: "throw" | "nan") => {
    let calls = 0;
    return (): number => {
      calls += 1;
      if (calls < call) return 0;
      if (failure === "throw") throw new Error("clock failed");
      return Number.NaN;
    };
  };
  for (const failure of ["throw", "nan"] as const) {
    const arming = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)));
    const armed = await arming.instance.run(spec(), BOUNDS, clockFailingAt(3, failure));
    assert.ok(armed.exactChild === "spawn-uncertain" || armed.exactChild === "unsettled", `${failure}: ${armed.exactChild}`);
    assert.equal(arming.children[0]!.kills, 1, `${failure}: the helper is killed when the watchdog cannot be armed`);
    const closing = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)));
    assert.equal((await closing.instance.run(spec(), BOUNDS, clockFailingAt(4, failure))).exactChild, "unsettled", failure);
  }
  // The arming read itself aborts and returns a finite time, or returns exactly the run deadline:
  // the watchdog is never armed, the startup frame is never sent, and the helper is killed once.
  const uncertainArming = async (name: string, third: (controller: AbortController) => number): Promise<void> => {
    const controller = new AbortController();
    let calls = 0;
    const clock = (): number => {
      calls += 1;
      return calls === 3 ? third(controller) : 0;
    };
    const run = fakeRunner(spawned((child) => child.finish(exitedRecord(), 0)));
    const receipt = await run.instance.run(spec(), BOUNDS, clock, controller.signal);
    assert.ok(receipt.exactChild === "spawn-uncertain" || receipt.exactChild === "unsettled", `${name}: ${receipt.exactChild}`);
    assert.equal(run.children[0]!.kills, 1, `${name}: exactly one helper kill`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.children[0]!.frame.length, 0, `${name}: no startup frame`);
  };
  await uncertainArming("abort at arming", (controller) => { controller.abort(); return 0; });
  await uncertainArming("deadline at arming", () => BOUNDS.deadline);
});

test("runner: a missing helper USERPROFILE starts nothing", async () => {
  const noProfile = createWindowsClaudeHeldContextRunner({ powershellPath: POWERSHELL, spawn: () => { throw new Error("never"); }, userProfile: () => undefined });
  assert.equal((await noProfile.run(spec(), BOUNDS, () => 0)).exactChild, "not-created");
});

/* ---------------------------------------------------------------- native */

/**
 * A minimal 64-bit PE32+ console image whose entry point is `xor eax,eax; ret`
 * (exit code 0, no output, no imports): an exact, contained fixture executable.
 */
function tinyConsoleImage(): Buffer {
  const image = Buffer.alloc(0x400);
  image.write("MZ", 0, "ascii");
  image.writeUInt32LE(0x40, 0x3c);
  image.write("PE\0\0", 0x40, "latin1");
  const coff = 0x44;
  image.writeUInt16LE(0x8664, coff); // AMD64
  image.writeUInt16LE(1, coff + 2); // one section
  image.writeUInt16LE(0xf0, coff + 16); // optional header size
  image.writeUInt16LE(0x0023, coff + 18); // relocs stripped | executable | large address aware
  const opt = 0x58;
  image.writeUInt16LE(0x20b, opt); // PE32+
  image.writeUInt32LE(0x200, opt + 4); // size of code
  image.writeUInt32LE(0x1000, opt + 16); // entry point
  image.writeUInt32LE(0x1000, opt + 20); // base of code
  image.writeBigUInt64LE(0x1_4000_0000n, opt + 24); // image base
  image.writeUInt32LE(0x1000, opt + 32); // section alignment
  image.writeUInt32LE(0x200, opt + 36); // file alignment
  image.writeUInt16LE(6, opt + 40); // OS version
  image.writeUInt16LE(6, opt + 48); // subsystem version
  image.writeUInt32LE(0x2000, opt + 56); // size of image
  image.writeUInt32LE(0x200, opt + 60); // size of headers
  image.writeUInt16LE(3, opt + 68); // WINDOWS_CUI
  image.writeUInt16LE(0x8100, opt + 70); // NX compatible, terminal-server aware
  image.writeBigUInt64LE(0x10_0000n, opt + 72);
  image.writeBigUInt64LE(0x1000n, opt + 80);
  image.writeBigUInt64LE(0x10_0000n, opt + 88);
  image.writeBigUInt64LE(0x1000n, opt + 96);
  image.writeUInt32LE(16, opt + 108); // data directories (all empty)
  const section = opt + 0xf0;
  image.write(".text", section, "ascii");
  image.writeUInt32LE(0x10, section + 8); // virtual size
  image.writeUInt32LE(0x1000, section + 12); // virtual address
  image.writeUInt32LE(0x200, section + 16); // raw size
  image.writeUInt32LE(0x200, section + 20); // raw pointer
  image.writeUInt32LE(0x6000_0020, section + 36); // code | execute | read
  Buffer.from([0x31, 0xc0, 0xc3]).copy(image, 0x200);
  return image;
}

const NATIVE = process.platform === "win32";
/** The fixture workspace's anchor entry. */
const ANCHOR = "anchor.txt";

interface Fixture {
  readonly root: string;
  readonly exe: string;
  readonly workspace: string;
  readonly configDir: string;
  readonly configFile: string;
  readonly profile: string;
}

/** An owned fixture root under the (wrapper-provided) temporary directory, spelled canonically. */
function makeFixture(executable: (target: string) => void, exeName = "fixture.exe"): Fixture {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "prg-whc-"));
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  const configDir = join(root, "config");
  const profile = join(root, "profile");
  for (const dir of [bin, workspace, configDir, profile]) mkdirSync(dir);
  const exe = join(bin, exeName);
  executable(exe);
  writeFileSync(join(workspace, ANCHOR), "workspace anchor\n");
  writeFileSync(join(configDir, ".claude.json"), "{\"fixture\":true}\n");
  writeFileSync(join(profile, ".claude.json"), "{\"fixture\":\"profile\"}\n");
  return { root, exe, workspace, configDir, configFile: join(configDir, ".claude.json"), profile };
}

function disposeFixture(fixture: Fixture, extraLinks: readonly string[] = []): void {
  for (const link of extraLinks) { try { unlinkSync(link); } catch { /* reported by the existence check */ } }
  rmSync(fixture.root, { recursive: true, force: true });
  assert.equal(existsSync(fixture.root), false, "the fixture root was removed");
}

function dirIdentity(path: string) {
  const stats = lstatSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
}

function chainOf(dir: string): string[] {
  const root = dir.slice(0, 3);
  const parts = dir.slice(3).split("\\");
  return [root, ...parts.map((_part, index) => `${root}${parts.slice(0, index + 1).join("\\")}`)];
}

function fileIdentity(path: string) {
  const stats = lstatSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs, birthtimeNs: stats.birthtimeNs };
}

function nativeSourceEnv(): Record<string, string> {
  const source: Record<string, string> = {};
  for (const name of ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP"]) {
    const value = process.env[name];
    if (value !== undefined) source[name] = value;
  }
  return source;
}

function nativeSpec(fixture: Fixture, leg: Leg, basis: Basis, overrides: Record<string, unknown> = {}): WindowsClaudeHeldContextRunSpec {
  const dir = basis === "config-dir" ? fixture.configDir : fixture.profile;
  const watch = selectWindowsClaudeDaemonConfig(basis === "config-dir" ? { CLAUDE_CONFIG_DIR: dir } : { USERPROFILE: dir })!;
  const image = fileIdentity(fixture.exe);
  const ancestors = windowsClaudeTargetAncestors(fixture.exe)!;
  const workspace = (overrides.workspace as string | undefined) ?? fixture.workspace;
  return {
    leg,
    file: fixture.exe,
    args: leg === "version" ? ["--version"] : ["agents", "--json", "--all"],
    cwdMode: "image-parent",
    cwd: ancestors[ancestors.length - 1]!,
    env: buildWindowsClaudeDaemonLegEnvironment(nativeSourceEnv(), leg, watch)!,
    verified: { dev: image.dev, ino: image.ino, size: image.size, mtimeNs: image.mtimeNs, ctimeNs: image.ctimeNs },
    image,
    ancestorIdentities: ancestors.map(dirIdentity),
    workspace,
    workspaceIdentities: chainOf(workspace).map((path) => {
      // Identities of what the spelling resolves to when followed: the runner must still refuse a reparse point.
      const stats = statSync(path, { bigint: true });
      return { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
    }),
    workspaceAnchor: { name: ANCHOR, identity: dirIdentity(join(fixture.workspace, ANCHOR)) },
    config: { basis, dir, file: `${dir}\\.claude.json`, dirIdentities: chainOf(dir).map((path) => {
      const stats = statSync(path, { bigint: true });
      return { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
    }), fileIdentity: fileIdentity(`${dir}\\.claude.json`) },
    ...overrides,
  } as WindowsClaudeHeldContextRunSpec;
}

function nativeRunner(): {
  run: (spec: WindowsClaudeHeldContextRunSpec, maxOutputBytes: number, deadlineMs?: number) => Promise<WindowsClaudeHeldContextRunReceipt>;
  records: () => string;
  spawns: () => number;
} {
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
  const captured: Buffer[] = [];
  let spawns = 0;
  const runner = createWindowsClaudeHeldContextRunner({
    powershellPath,
    // The production spawn, observed: the extra listener only copies the helper's own record for diagnostics.
    spawn: (file, args, options) => {
      spawns += 1;
      const child = nodeSpawn(file, [...args], options);
      child.stdout?.on("data", (chunk: Buffer) => { captured.push(chunk); });
      return child;
    },
  });
  return {
    run: (runSpec, maxOutputBytes, deadlineMs = 20_000) => {
      captured.length = 0;
      const start = performance.now();
      return runner.run(runSpec, { deadline: start + deadlineMs, cleanupMs: 1_000, maxOutputBytes }, () => performance.now());
    },
    records: () => Buffer.concat(captured).toString("ascii").slice(0, 512),
    spawns: () => spawns,
  };
}

/**
 * The held-workspace twin of {@linkcode nativeSpec}, built the way the
 * inventory producer builds it: the reviewed leg environment from `sourceEnv`
 * (which reads allowlisted names only, so any caller `PWD` is dropped) plus
 * exactly `PWD` = the workspace through the contract's own helper.
 */
function nativeWsSpec(
  fixture: Fixture, leg: Leg, basis: Basis, sourceEnv: Record<string, string> = nativeSourceEnv(), overrides: Record<string, unknown> = {},
): WindowsClaudeHeldContextRunSpec {
  const base = nativeSpec(fixture, leg, basis);
  const dir = basis === "config-dir" ? fixture.configDir : fixture.profile;
  const watch = selectWindowsClaudeDaemonConfig(basis === "config-dir" ? { CLAUDE_CONFIG_DIR: dir } : { USERPROFILE: dir })!;
  return {
    ...base,
    cwdMode: "held-workspace",
    cwd: fixture.workspace,
    env: windowsClaudeHeldWorkspaceLegEnvironment(buildWindowsClaudeDaemonLegEnvironment(sourceEnv, leg, watch)!, fixture.workspace),
    ...overrides,
  } as WindowsClaudeHeldContextRunSpec;
}

/**
 * The `agents` fixture script for a copied Node image: it reports the child's
 * own working directory, `PWD`, and complete environment as seen from inside
 * the owned job, and drops one marker per run so a refused run can be shown
 * to have started no child.
 */
function cwdReportScript(markerDir: string): string {
  return [
    "const fs = require('fs'), path = require('path');",
    `fs.writeFileSync(path.join(${JSON.stringify(markerDir)}, 'ran-' + process.pid), 'ran');`,
    "process.stdout.write(JSON.stringify({ cwd: process.cwd(), hasPwd: Object.prototype.hasOwnProperty.call(process.env, 'PWD'), pwd: process.env.PWD ?? null, env: process.env }));",
  ].join("\n");
}

interface CwdReport {
  readonly cwd: string;
  readonly hasPwd: boolean;
  readonly pwd: string | null;
  readonly env: Record<string, string>;
}

test("native: held-context version and inventory legs hold exact paths through owned settlement", { skip: process.platform !== "win32" }, async () => {
  assert.ok(NATIVE);
  const fixture = makeFixture((target) => writeFileSync(target, tinyConsoleImage()));
  try {
    const native = nativeRunner();
    for (const [leg, basis, cap] of [
      ["version", "config-dir", WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES],
      ["inventory", "config-dir", WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES],
      ["inventory", "user-profile", WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES],
    ] as const) {
      const runSpec = nativeSpec(fixture, leg, basis);
      const expectedHeld = windowsClaudeTargetAncestors(fixture.exe)!.length + 1 + chainOf(fixture.workspace).length + 1
        + chainOf(runSpec.config.dir).length + 1;
      const receipt = await native.run(runSpec, cap);
      assert.equal(receipt.exactChild, "exited", `${leg}/${basis}: ${native.records()}`);
      if (receipt.exactChild !== "exited") continue;
      assert.equal(receipt.kind, "completed");
      assert.equal(receipt.stdout, "");
      assert.equal(receipt.outputBytes, 0);
      assert.equal(receipt.launch, "suspended-image-name-matched");
      assert.equal(receipt.ownedHandles, "closed");
      assert.equal(receipt.descendants, "witnessed-empty");
      assert.equal(receipt.heldContext.heldObjects, expectedHeld);
      assert.deepEqual([...receipt.heldContext.checkpoints], ["before-create", "before-resume", "after-settlement"]);
      assert.equal(receipt.heldContext.authority, "none");
    }
    // Every handle was released: the held directories and files can be renamed again.
    renameSync(fixture.workspace, `${fixture.workspace}-after`);
    renameSync(fixture.configFile, `${fixture.configFile}.after`);
    renameSync(fixture.exe, `${fixture.exe}.after`);
  } finally {
    disposeFixture(fixture);
  }
});

test("native: from inside the job, held objects refuse writers, rename, and replacement while readers still open", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  try {
    // The exact image is a copy of this Node; its `agents` argv names a fixture script in its own cwd.
    const script = [
      "const fs = require('fs');",
      `const cfg = ${JSON.stringify(fixture.configFile)}, ws = ${JSON.stringify(fixture.workspace)};`,
      `const cdir = ${JSON.stringify(fixture.configDir)}, exe = ${JSON.stringify(fixture.exe)};`,
      "const attempt = (fn) => { try { const fd = fn(); if (typeof fd === 'number') fs.closeSync(fd); return 'allowed'; } catch (e) { return String(e.code); } };",
      "const replace = () => { fs.writeFileSync(cfg + '.new', '{}'); try { fs.renameSync(cfg + '.new', cfg); } finally { try { fs.unlinkSync(cfg + '.new'); } catch {} } };",
      "process.stdout.write(JSON.stringify({",
      "  configRead: attempt(() => fs.openSync(cfg, 'r')),",
      "  configWrite: attempt(() => fs.openSync(cfg, 'r+')),",
      "  configRename: attempt(() => fs.renameSync(cfg, cfg + '.moved')),",
      "  configDelete: attempt(() => fs.unlinkSync(cfg)),",
      "  configReplace: attempt(replace),",
      "  workspaceRename: attempt(() => fs.renameSync(ws, ws + '-moved')),",
      "  configDirRename: attempt(() => fs.renameSync(cdir, cdir + '-moved')),",
      "  imageRename: attempt(() => fs.renameSync(exe, exe + '.moved')),",
      "}));",
    ].join("\n");
    writeFileSync(join(fixture.root, "bin", "agents"), script);
    const before = readFileSync(fixture.configFile);
    const native = nativeRunner();

    const version = await native.run(nativeSpec(fixture, "version", "config-dir"), WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES, 30_000);
    assert.equal(version.exactChild, "exited", native.records());
    assert.equal(version.exactChild === "exited" && version.kind, "completed");
    assert.match(version.exactChild === "exited" ? version.stdout : "", /^v\d+\.\d+\.\d+\r?\n$/u, "the exact fixture image's stdout is captured");

    const inventory = await native.run(nativeSpec(fixture, "inventory", "config-dir"), WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 30_000);
    assert.equal(inventory.exactChild, "exited", native.records());
    if (inventory.exactChild !== "exited") return;
    assert.equal(inventory.kind, "completed");
    const probes = JSON.parse(inventory.stdout) as Record<string, string>;
    assert.equal(probes.configRead, "allowed", "read-only sharing still admits readers");
    for (const name of ["configWrite", "configRename", "configDelete", "configReplace", "workspaceRename", "configDirRename", "imageRename"]) {
      assert.notEqual(probes[name], "allowed", `${name} is refused while held (${probes[name]})`);
    }
    assert.ok(readFileSync(fixture.configFile).equals(before), "the configuration is unchanged");
    assert.equal(existsSync(`${fixture.configFile}.new`), false);
    assert.equal(existsSync(`${fixture.workspace}-moved`), false);
  } finally {
    disposeFixture(fixture);
  }
});

test("native: a junction in the workspace or configuration chain is refused before any child exists", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeFixture((target) => writeFileSync(target, tinyConsoleImage()));
  const wsLink = join(fixture.root, "ws-link");
  const cfgLink = join(fixture.root, "cfg-link");
  try {
    symlinkSync(fixture.workspace, wsLink, "junction");
    symlinkSync(fixture.configDir, cfgLink, "junction");
    const native = nativeRunner();
    const viaWorkspace = await native.run(nativeSpec(fixture, "inventory", "config-dir", { workspace: wsLink }), WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
    assert.equal(viaWorkspace.exactChild, "not-created", native.records());
    assert.match(native.records(), /NOTCREATED workspace-identity\n$/u);

    const linked = nativeSpec(fixture, "inventory", "config-dir");
    const cfgSpec = { ...linked, env: { ...linked.env, CLAUDE_CONFIG_DIR: cfgLink },
      config: { ...linked.config, dir: cfgLink, file: `${cfgLink}\\.claude.json`, dirIdentities: chainOf(cfgLink).map((path) => {
        const stats = statSync(path, { bigint: true });
        return { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
      }) } } as WindowsClaudeHeldContextRunSpec;
    const viaConfig = await native.run(cfgSpec, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
    assert.equal(viaConfig.exactChild, "not-created", native.records());
    assert.match(native.records(), /NOTCREATED config-dir-identity\n$/u);
  } finally {
    disposeFixture(fixture, [wsLink, cfgLink]);
  }
});

test("native: identity, fingerprint, and spelling mismatches are refused before any child exists", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeFixture((target) => writeFileSync(target, tinyConsoleImage()));
  try {
    const native = nativeRunner();
    const base = nativeSpec(fixture, "inventory", "config-dir");
    const cases: Array<[string, WindowsClaudeHeldContextRunSpec, RegExp]> = [
      ["configuration stamp", { ...base, config: { ...base.config, fileIdentity: { ...base.config.fileIdentity, mtimeNs: base.config.fileIdentity.mtimeNs + 100n } } },
        /NOTCREATED config-file-identity\n$/u],
      ["executable fingerprint", { ...base, verified: { ...base.verified, ctimeNs: base.verified.ctimeNs + 100n }, image: { ...base.image, ctimeNs: base.image.ctimeNs + 100n } },
        /NOTCREATED image-identity\n$/u],
      ["workspace case variant", nativeSpec(fixture, "inventory", "config-dir", { workspace: join(fixture.root, "WorkSpace") }),
        /NOTCREATED workspace-canonical\n$/u],
      ["workspace identity", { ...base, workspaceIdentities: [...base.workspaceIdentities.slice(0, -1), { ...base.workspaceIdentities.at(-1)!, ino: base.workspaceIdentities.at(-1)!.ino + 1n }] },
        /NOTCREATED workspace-identity\n$/u],
      ["missing workspace anchor", { ...base, workspaceAnchor: { ...base.workspaceAnchor, name: "absent.txt" } },
        /NOTCREATED workspace-anchor-open\n$/u],
      ["workspace anchor identity", { ...base, workspaceAnchor: { ...base.workspaceAnchor, identity: { ...base.workspaceAnchor.identity, ino: base.workspaceAnchor.identity.ino + 1n } } },
        /NOTCREATED workspace-anchor-identity\n$/u],
    ];
    for (const [name, runSpec, record] of cases) {
      const receipt = await native.run(runSpec, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
      assert.equal(receipt.exactChild, "not-created", `${name}: ${native.records()}`);
      assert.match(native.records(), record, name);
    }
    // A missing configuration file is never created or repaired.
    unlinkSync(fixture.configFile);
    const missing = await native.run(base, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
    assert.equal(missing.exactChild, "not-created", native.records());
    assert.match(native.records(), /NOTCREATED config-file-open\n$/u);
    assert.equal(existsSync(fixture.configFile), false);
  } finally {
    disposeFixture(fixture);
  }
});

/**
 * Same-user in-place junction conversion of one directory, through stock
 * Windows PowerShell 5.1 with in-memory kernel32 calls (no compiler, no file):
 * `FSCTL_SET_REPARSE_POINT` with a mount-point buffer, once through a handle
 * opened only for `FILE_WRITE_ATTRIBUTES` (share modes do not govern it) and
 * once through `GENERIC_WRITE`. Prints `attrs=<result> write=<result>`.
 */
const JUNCTION_ATTACK = String.raw`
$ErrorActionPreference='Stop'
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgAtk'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgAtk').DefineType('PrgAtkK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function D([string]$n,[Type]$r,[Type[]]$p){$mb=$TB.DefineMethod($n,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$r,$p);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernel32.dll'),$DF,[object[]]@($true,$n)))}
D 'CreateFileW' ([IntPtr]) @([byte[]],[int],[int],[IntPtr],[int],[int],[IntPtr])
D 'DeviceIoControl' ([bool]) @([IntPtr],[int],[byte[]],[int],[IntPtr],[int],[int[]],[IntPtr])
D 'CloseHandle' ([bool]) @([IntPtr])
$K=$TB.CreateType()
$Dir=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__DIR__'))
$Tgt=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__TGT__'))
$Sub=[Text.Encoding]::Unicode.GetBytes('\??\'+$Tgt);$L=$Sub.Length
$Data=[byte[]]::new(8+$L+4)
[BitConverter]::GetBytes([uint16]$L).CopyTo($Data,2);[BitConverter]::GetBytes([uint16]($L+2)).CopyTo($Data,4);$Sub.CopyTo($Data,8)
$Buf=[byte[]]::new(8+$Data.Length);[BitConverter]::GetBytes([uint32]2684354563).CopyTo($Buf,0);[BitConverter]::GetBytes([uint16]$Data.Length).CopyTo($Buf,4);$Data.CopyTo($Buf,8)
function T([int]$access){$h=$K::CreateFileW([Text.Encoding]::Unicode.GetBytes($Dir+[char]0),$access,7,[IntPtr]::Zero,3,0x02200000,[IntPtr]::Zero);if($h.ToInt64() -eq -1){return 'open-'+[Runtime.InteropServices.Marshal]::GetLastWin32Error()};$r=[int[]]::new(1);$ok=$K::DeviceIoControl($h,0x000900A4,$Buf,$Buf.Length,[IntPtr]::Zero,0,$r,[IntPtr]::Zero);$e=[Runtime.InteropServices.Marshal]::GetLastWin32Error();[void]$K::CloseHandle($h);if($ok){'SET'}else{'fsctl-'+$e}}
$A=T 0x100100
$W=if($A -ceq 'SET'){'skipped'}else{T 0x40000000}
[Console]::Out.Write('attrs='+$A+' write='+$W)
`;

function attemptJunction(powershellPath: string, dir: string, target: string): string {
  const script = JUNCTION_ATTACK
    .replace("__DIR__", Buffer.from(dir, "utf16le").toString("base64"))
    .replace("__TGT__", Buffer.from(target, "utf16le").toString("base64"))
    .trim();
  const result = spawnSync(powershellPath, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf8", timeout: 30_000, windowsHide: true,
  });
  assert.equal(result.error, undefined, "the attack helper ran");
  return result.stdout.trim();
}

test("native: a held workspace stays non-empty, so in-place junction conversion fails while it is still listable", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  const signal = join(fixture.root, "signal");
  const ready = join(signal, "ready");
  const done = join(signal, "done");
  const control = join(fixture.root, "control");
  const elsewhere = join(fixture.root, "elsewhere");
  try {
    mkdirSync(signal);
    mkdirSync(control);
    mkdirSync(elsewhere);
    const powershellPath = resolveWindowsClaudePowerShell();
    assert.ok(powershellPath, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
    // Positive control: the same attack converts an owned EMPTY directory that nothing holds.
    assert.match(attemptJunction(powershellPath, control, elsewhere), /^attrs=SET /u, "the attack is real");
    assert.ok(lstatSync(control).isSymbolicLink(), "the unheld empty control became a junction");
    unlinkSync(control);

    // The job's child pauses while the runner holds every object, then lists the workspace.
    const script = [
      "const fs = require('fs');",
      `const ws = ${JSON.stringify(fixture.workspace)}, ready = ${JSON.stringify(ready)}, done = ${JSON.stringify(done)};`,
      "const pause = new Int32Array(new SharedArrayBuffer(4));",
      "fs.writeFileSync(ready, 'held');",
      "const until = Date.now() + 20000;",
      "while (!fs.existsSync(done) && Date.now() < until) Atomics.wait(pause, 0, 0, 20);",
      "process.stdout.write(JSON.stringify({ released: fs.existsSync(done), listing: fs.readdirSync(ws) }));",
    ].join("\n");
    writeFileSync(join(fixture.root, "bin", "agents"), script);
    const native = nativeRunner();
    const pending = native.run(nativeSpec(fixture, "inventory", "config-dir"), WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 45_000);
    let attack = "not-attempted";
    let receipt: Awaited<typeof pending> | undefined;
    try {
      const waitUntil = performance.now() + 30_000;
      while (!existsSync(ready) && performance.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(existsSync(ready), "the child started inside the held lease");
      attack = attemptJunction(powershellPath, fixture.workspace, elsewhere);
    } finally {
      // Release the child, then wait for the bounded run to settle before the fixture is disposed.
      try { writeFileSync(done, "go"); } finally { receipt = await pending; }
    }
    assert.ok(receipt);
    // ERROR_DIR_NOT_EMPTY (145) for both access routes: the anchor keeps the workspace non-empty.
    assert.equal(attack, "attrs=fsctl-145 write=fsctl-145", `in-place conversion while held: ${attack}`);
    assert.equal(receipt.exactChild, "exited", native.records());
    if (receipt.exactChild !== "exited") return;
    assert.equal(receipt.kind, "completed");
    const seen = JSON.parse(receipt.stdout) as { released: boolean; listing: string[] };
    assert.equal(seen.released, true);
    assert.deepEqual(seen.listing, [ANCHOR], "ordinary listing of the held workspace still works");
    assert.equal(receipt.heldContext.workspace, "exact-canonical-path-held-non-empty-anchor-held-rechecked");
    assert.ok(lstatSync(fixture.workspace).isDirectory() && !lstatSync(fixture.workspace).isSymbolicLink());
  } finally {
    disposeFixture(fixture, [control]);
  }
});

test("native: held-workspace mode runs the owned child from the exact held workspace with PWD equal to it, whatever the caller's PWD", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  const markers = join(fixture.root, "markers");
  const hostPwd = process.env.PWD;
  try {
    mkdirSync(markers);
    const bin = join(fixture.root, "bin");
    // The same reporter in both candidate working directories: the image's parent and the workspace.
    writeFileSync(join(bin, "agents"), cwdReportScript(markers));
    writeFileSync(join(fixture.workspace, "agents"), cwdReportScript(markers));
    const native = nativeRunner();
    const hostile = "C:\\stale\\hostile\\checkout";
    // The host's own PWD is hostile too: the helper never forwards it and the target never sees it.
    process.env.PWD = hostile;
    const callerEnvs: Array<[string, Record<string, string>]> = [
      ["caller PWD missing", nativeSourceEnv()],
      ["caller PWD hostile", {
        ...nativeSourceEnv(), PWD: hostile, pwd: hostile, OLDPWD: hostile,
        NODE_OPTIONS: "--require C:\\nonexistent-hostile-preload.js", ANTHROPIC_API_KEY: "sk-ant-fixture-never-forwarded",
      }],
    ];
    for (const [name, sourceEnv] of callerEnvs) {
      const version = await native.run(nativeWsSpec(fixture, "version", "config-dir", sourceEnv), WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES, 30_000);
      assert.equal(version.exactChild, "exited", `${name}: ${native.records()}`);
      if (version.exactChild !== "exited") continue;
      assert.equal(version.kind, "completed", name);
      assert.match(version.stdout, /^v\d+\.\d+\.\d+\r?\n$/u, `${name}: the exact image still answers the fixed version argv`);
      assert.equal(version.heldContext.cwdMode, "held-workspace");
      assert.equal(version.heldContext.childParameters, "suspended-cwd-environment-command-line-exact");

      for (const basis of ["config-dir", "user-profile"] as const) {
        const runSpec = nativeWsSpec(fixture, "inventory", basis, sourceEnv);
        const receipt = await native.run(runSpec, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 30_000);
        assert.equal(receipt.exactChild, "exited", `${name}/${basis}: ${native.records()}`);
        if (receipt.exactChild !== "exited") continue;
        assert.equal(receipt.kind, "completed", `${name}/${basis}`);
        assert.equal(receipt.heldContext.cwdMode, "held-workspace");
        assert.equal(receipt.heldContext.authority, "none");
        const report = JSON.parse(receipt.stdout) as CwdReport;
        // Reported by the owned child itself: its actual cwd and PWD are exactly the held workspace.
        assert.equal(report.cwd, fixture.workspace, `${name}/${basis}: actual cwd`);
        assert.equal(report.hasPwd, true);
        assert.equal(report.pwd, fixture.workspace, `${name}/${basis}: actual PWD`);
        assert.equal(report.pwd, report.cwd, "cwd and PWD agree exactly");
        // The child's whole environment is exactly the spec's: PWD is the only addition, nothing hostile arrived.
        assert.deepEqual(report.env, { ...runSpec.env }, `${name}/${basis}: exact environment`);
        const seen = JSON.stringify(report.env);
        for (const leak of [hostile, "nonexistent-hostile-preload", "sk-ant-fixture-never-forwarded", "OLDPWD", "NODE_OPTIONS"]) {
          assert.ok(!seen.includes(leak), `${name}/${basis}: ${leak} never reaches the child`);
        }
      }
    }

    // Positive control: the same reporter in image-parent mode reports the image's parent and no PWD,
    // so the held-workspace answer above is the mode's effect, not a hardwired fixture value.
    const control = await native.run(nativeSpec(fixture, "inventory", "config-dir"), WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 30_000);
    assert.equal(control.exactChild, "exited", native.records());
    if (control.exactChild === "exited") {
      assert.equal(control.heldContext.cwdMode, "image-parent");
      const report = JSON.parse(control.stdout) as CwdReport;
      assert.equal(report.cwd, bin, "image-parent control: actual cwd is the executable's parent");
      assert.equal(report.hasPwd, false, "image-parent control: no PWD");
    }
    assert.equal(readdirSync(markers).length, 5, "every positive run started exactly one owned child");
    assert.equal(readFileSync(fixture.configFile, "utf8"), "{\"fixture\":true}\n", "the held configuration was never written");
  } finally {
    if (hostPwd === undefined) delete process.env.PWD;
    else process.env.PWD = hostPwd;
    disposeFixture(fixture);
  }
});

test("native: a workspace alias or a mismatched cwd or PWD is refused before any child exists", { skip: process.platform !== "win32" }, async () => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  const markers = join(fixture.root, "markers");
  const wsLink = join(fixture.root, "ws-link");
  try {
    mkdirSync(markers);
    writeFileSync(join(fixture.workspace, "agents"), cwdReportScript(markers));
    writeFileSync(join(fixture.root, "bin", "agents"), cwdReportScript(markers));
    symlinkSync(fixture.workspace, wsLink, "junction");
    const native = nativeRunner();
    const exact = nativeWsSpec(fixture, "inventory", "config-dir");
    const variant = join(fixture.root, "WorkSpace");
    const ancestors = windowsClaudeTargetAncestors(fixture.exe)!;

    // Refused by admission: the helper itself is never spawned.
    const admission: Array<[string, WindowsClaudeHeldContextRunSpec]> = [
      ["cwd case variant of the workspace", { ...exact, cwd: variant }],
      ["cwd with a trailing separator", { ...exact, cwd: `${fixture.workspace}\\` }],
      ["held-workspace from the image parent", { ...exact, cwd: ancestors[ancestors.length - 1]! }],
      ["image-parent from the workspace", { ...exact, cwdMode: "image-parent" }],
      ["stale PWD", { ...exact, env: { ...exact.env, PWD: join(fixture.root, "stale") } }],
      ["PWD alias of the workspace", { ...exact, env: { ...exact.env, PWD: variant } }],
      ["missing PWD", { ...exact, env: nativeSpec(fixture, "inventory", "config-dir").env }],
      ["missing mode", { ...exact, cwdMode: undefined } as unknown as WindowsClaudeHeldContextRunSpec],
    ];
    for (const [name, runSpec] of admission) {
      const receipt = await native.run(runSpec, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
      assert.equal(receipt.exactChild, "not-created", name);
    }
    assert.equal(native.spawns(), 0, "no helper was spawned for any admission refusal");

    // Aliases that name the same directory: the helper refuses them from its own handles before CreateProcessW.
    const aliases: Array<[string, WindowsClaudeHeldContextRunSpec, RegExp]> = [
      ["case-variant workspace", nativeWsSpec(fixture, "inventory", "config-dir", nativeSourceEnv(), {
        workspace: variant, cwd: variant, env: { ...exact.env, PWD: variant },
        workspaceIdentities: chainOf(variant).map((path) => {
          const stats = statSync(path, { bigint: true });
          return { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
        }),
      }), /NOTCREATED workspace-canonical\n$/u],
      ["junction to the workspace", nativeWsSpec(fixture, "inventory", "config-dir", nativeSourceEnv(), {
        workspace: wsLink, cwd: wsLink, env: { ...exact.env, PWD: wsLink },
        workspaceIdentities: chainOf(wsLink).map((path) => {
          const stats = statSync(path, { bigint: true });
          return { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
        }),
      }), /NOTCREATED workspace-identity\n$/u],
    ];
    for (const [name, runSpec, record] of aliases) {
      const receipt = await native.run(runSpec, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
      assert.equal(receipt.exactChild, "not-created", `${name}: ${native.records()}`);
      assert.match(native.records(), record, name);
    }
    assert.equal(native.spawns(), aliases.length, "only the alias cases reached the helper");
    assert.deepEqual(readdirSync(markers), [], "no exact child ever ran");

    // Control: the exact spec does start the child.
    const receipt = await native.run(exact, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 30_000);
    assert.equal(receipt.exactChild, "exited", native.records());
    assert.equal(readdirSync(markers).length, 1);
  } finally {
    disposeFixture(fixture, [wsLink]);
  }
});

/* ============================================== held attach-client boundary (#912) */

/*
 * The inert attach-client launch boundary reuses this runner's binders. Its
 * portable cases check rendering, admission, the exit-code grammar, the start
 * seam, and inertness; its native cases (win32 only) start the real wrapper
 * as the root of a real pinned node-pty bundled-ConPTY terminal against owned
 * temporary fixtures: a copy of the running Node executable whose `attach`
 * script lives in the held workspace. No Claude build, daemon, provider
 * account, network, or configuration outside the fixture root is used, and
 * nothing here claims live Claude attach parity.
 */

const SELECTOR = "abcdef01";
const PROFILE_HOST = "C:\\Users\\dev";

function attachSpec(overrides: Record<string, unknown> = {}): WindowsClaudeHeldAttachClientSpec {
  const { leg: _leg, args: _args, ...base } = wsSpec("inventory", "config-dir");
  return {
    ...base,
    cwdMode: "held-workspace",
    args: Object.freeze(["attach", SELECTOR]),
    selector: Object.freeze({ kind: "short-id", value: SELECTOR }),
    ...overrides,
  } as WindowsClaudeHeldAttachClientSpec;
}

function attachLaunch(overrides: Partial<Parameters<typeof buildWindowsClaudeHeldAttachClientLaunch>[0]> = {}) {
  return buildWindowsClaudeHeldAttachClientLaunch({
    powershellPath: POWERSHELL, spec: attachSpec(), counterDeadlineMs: 123_456.5, userProfile: PROFILE_HOST, ...overrides,
  });
}

/** The launch-specific part of the wrapper source: the template with the three shared runner segments removed. */
function attachOwnPart(): string {
  return WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE
    .replace(WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE, "")
    .replace(WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE, "")
    .replace(WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE, "");
}

test("attach client: renders exactly attach <selector> from the held workspace and reuses the runner's binders verbatim", () => {
  const launch = attachLaunch();
  assert.equal(launch.binding, WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BINDING);
  assert.notEqual(launch.binding, WINDOWS_CLAUDE_HELD_CONTEXT_BINDING);
  // Direct reuse: each reviewed runner segment appears once, byte for byte, in both templates.
  for (const segment of [WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE, WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE, WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE]) {
    assert.equal(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE.split(segment).length, 2, "attach template embeds the segment once");
    assert.equal(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE.split(segment).length, 2, "runner template embeds the segment once");
  }
  assert.equal(decodeUtf16(launch.source, "CmdLine"), `"${FILE}" attach ${SELECTOR}`);
  assert.equal(launch.clientCommandLine, `"${FILE}" attach ${SELECTOR}`);
  assert.equal(decodeUtf16(launch.source, "Cwd"), WORKSPACE);
  assert.match(launch.source, /\$CwdMode='held-workspace'/u);
  assert.equal(decodeUtf16(launch.source, "CfgFile"), `${CONFIG_DIR}\\.claude.json`);
  assert.equal(decodeUtf16(launch.source, "Anchor"), `${WORKSPACE}\\README.md`);
  assert.equal(launch.heldObjects, ANCESTORS.length + 1 + 3 + 1 + 4 + 1);
  assert.match(launch.source, new RegExp(`\\$Held\\.Count -ne ${launch.heldObjects}\\)`, "u"));
  assert.doesNotMatch(launch.source, /__[A-Z0-9_]+__/u, "every placeholder is bound");
  // The client environment is the reviewed inventory leg environment plus exactly PWD = the held workspace.
  const target = targetEnvOf(launch.source);
  assert.deepEqual(target, { ...legEnv("inventory", "config-dir"), PWD: WORKSPACE });
  assert.deepEqual({ ...launch.clientEnv }, target);
  // The wrapper's own environment never carries the configuration name or PWD.
  assert.equal(launch.wrapperEnv.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(launch.wrapperEnv.PWD, undefined);
  assert.equal(launch.wrapperEnv.USERPROFILE, PROFILE_HOST);
  assert.equal(launch.wrapperCwd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0");
  // The bootstrap inflates exactly the pinned source.
  assert.equal(launch.file, POWERSHELL);
  assert.deepEqual(launch.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  assert.equal(bootstrap, launch.bootstrap);
  const deflated = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/u.exec(bootstrap)![1]!;
  assert.equal(inflateRawSync(Buffer.from(deflated, "base64")).toString("ascii"), launch.source);
  assert.match(bootstrap, new RegExp(`-cne '${launch.sourceSha256}'`, "u"));
  assert.ok(launch.commandLineLength <= 32_766, `command line ${launch.commandLineLength}`);
  // No ambient credential reaches argv, the rendered source, or either environment.
  const surfaces = [launch.bootstrap, launch.source, launch.args.join(" "), JSON.stringify(launch.wrapperEnv), JSON.stringify(launch.clientEnv)];
  for (const secret of SECRETS) for (const surface of surfaces) assert.ok(!surface.includes(secret));
});

test("attach client: the launch-specific source inherits the terminal, owns a client-only no-breakaway job, and has no fallback", () => {
  const own = attachOwnPart();
  // Suspended, Unicode environment, extended startup info; never CREATE_NO_WINDOW, a new or detached console, or breakaway.
  assert.match(own, /CreateProcessW\(\$FileW,\$CmdW,\$Z,\$Z,\$false,0x00080404,\$EnvB,\$CwdW,\$Si,\$Pi\)/u, "no handle inheritance");
  assert.equal((own.match(/CreateProcessW\(/gu) ?? []).length, 1);
  assert.doesNotMatch(own, /CopyTo\(\$Si,60\)/u, "no STARTF flags (no redirected standard handles)");
  assert.doesNotMatch(own, /0x20002|CreatePipe|SetHandleInformation|AssignProcessToJobObject|Diagnostics\.Process|Start-Process|cmd\.exe|ShellExecute/u);
  assert.match(own, /GetBytes\(\[int\]0x2000\)\.CopyTo\(\$Lim,16\)/u, "exactly KILL_ON_JOB_CLOSE");
  assert.match(own, /ToUInt32\(\$LimR,16\) -eq 0x2000/u, "the limit is read back exactly (no breakaway-ok or silent breakaway)");
  assert.match(own, /UpdateProcThreadAttribute\(\$AttrList,0,\[IntPtr\]0x2000D,\$JList/u, "created directly into the job");
  // Ctrl+C is ignored by the wrapper only after the client exists, and every before-resume check precedes ResumeThread.
  const order = ["CreateProcessW(", "SetConsoleCtrlHandler($Z,$true)", "IsProcessInJob(", "QueryFullProcessImageNameW(", "HcParamsTrue", "HaConsoleTrue", "HaPreResume 'context-changed'", "HaPreResume 'deadline'", "ResumeThread("];
  let at = -1;
  for (const marker of order) {
    const next = own.indexOf(marker, at + 1);
    assert.ok(next > at, `${marker} follows the previous check`);
    at = next;
  }
  // The held context is rechecked before create and released only after resume.
  assert.ok(own.indexOf("HcNotCreated 'context-changed'") < own.indexOf("CreateProcessW("));
  assert.ok(own.indexOf("foreach($e in @($Held.ToArray())){[void](HcClose $e.H)}") > own.indexOf("ResumeThread("));
  // A terminal is required: all three standard handles must be console handles of the wrapper's own console.
  assert.match(own, /foreach\(\$n in @\(-10,-11,-12\)\).*GetConsoleMode.*HcNotCreated 'console'/u);
  // Nothing is ever written to the terminal by the wrapper.
  assert.doesNotMatch(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE, /Write-Host|Write-Output|OpenStandardOutput|\[Console\]::Write/u);
});

test("attach client: anything but one strict short-id selector, exact argv, and the exact held workspace is refused before rendering", () => {
  const exact = attachSpec();
  const cases: Array<[string, () => unknown]> = [
    ["pwsh, not stock 5.1", () => attachLaunch({ powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" })],
    ["uppercase selector", () => attachLaunch({ spec: attachSpec({ selector: { kind: "short-id", value: "ABCDEF01" }, args: ["attach", "ABCDEF01"] }) })],
    ["seven hex", () => attachLaunch({ spec: attachSpec({ selector: { kind: "short-id", value: "abcdef0" }, args: ["attach", "abcdef0"] }) })],
    ["nine hex", () => attachLaunch({ spec: attachSpec({ selector: { kind: "short-id", value: "abcdef012" }, args: ["attach", "abcdef012"] }) })],
    ["session UUID", () => attachLaunch({ spec: attachSpec({ selector: { kind: "short-id", value: "12345678-1234-1234-1234-123456789abc" }, args: ["attach", "12345678-1234-1234-1234-123456789abc"] }) })],
    ["session name", () => attachLaunch({ spec: attachSpec({ selector: { kind: "short-id", value: "my-session" }, args: ["attach", "my-session"] }) })],
    ["name kind", () => attachLaunch({ spec: attachSpec({ selector: { kind: "name", value: SELECTOR } }) })],
    ["missing selector", () => attachLaunch({ spec: attachSpec({ selector: undefined }) })],
    ["argv without selector", () => attachLaunch({ spec: attachSpec({ args: ["attach"] }) })],
    ["argv for another selector", () => attachLaunch({ spec: attachSpec({ args: ["attach", "abcdef02"] }) })],
    ["extra argument", () => attachLaunch({ spec: attachSpec({ args: ["attach", SELECTOR, "--x"] }) })],
    ["inventory argv", () => attachLaunch({ spec: attachSpec({ args: ["agents", "--json", "--all"] }) })],
    ["sparse argv", () => attachLaunch({ spec: attachSpec({ args: (() => { const a: string[] = []; a.length = 2; a[1] = SELECTOR; return a; })() }) })],
    ["image-parent mode", () => attachLaunch({ spec: attachSpec({ cwdMode: "image-parent", cwd: DIR, env: legEnv("inventory", "config-dir") }) })],
    ["cwd alias", () => attachLaunch({ spec: attachSpec({ cwd: "D:\\WORK\\repo" }) })],
    ["cwd trailing separator", () => attachLaunch({ spec: attachSpec({ cwd: `${WORKSPACE}\\` }) })],
    ["missing PWD", () => attachLaunch({ spec: attachSpec({ env: legEnv("inventory", "config-dir") }) })],
    ["stale PWD", () => attachLaunch({ spec: attachSpec({ env: { ...legEnv("inventory", "config-dir"), PWD: "D:\\stale" } }) })],
    ["version environment", () => attachLaunch({ spec: attachSpec({ env: { ...legEnv("version", "config-dir"), PWD: WORKSPACE } }) })],
    ["credential name", () => attachLaunch({ spec: attachSpec({ env: { ...exact.env, ANTHROPIC_API_KEY: SECRETS[0] } }) })],
    ["fingerprint drift", () => attachLaunch({ spec: attachSpec({ verified: { ...VERIFIED, size: VERIFIED.size + 1n } }) })],
    ["cmd shim", () => attachLaunch({ spec: attachSpec({ file: `${DIR}\\claude.cmd` }) })],
    ["no workspace anchor", () => attachLaunch({ spec: attachSpec({ workspaceAnchor: undefined }) })],
    ["wrong configuration file", () => attachLaunch({ spec: attachSpec({ config: { ...exact.config, file: `${CONFIG_DIR}\\settings.json` } }) })],
    ["relative helper profile", () => attachLaunch({ userProfile: "dev" })],
    ["bad deadline", () => attachLaunch({ counterDeadlineMs: Number.NaN })],
  ];
  for (const [name, build] of cases) assert.throws(build, Error, name);
  // Control: the exact spec renders.
  assert.equal(attachLaunch().clientCommandLine, `"${FILE}" attach ${SELECTOR}`);
});

test("attach client: only reserved wrapper exit codes become receipts; a client run maps its own exit code", () => {
  const base = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE;
  const exited = classifyWindowsClaudeHeldAttachClientExit(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE + 7);
  assert.equal(exited.client, "exited");
  if (exited.client === "exited") {
    assert.equal(exited.exitCode, 7);
    assert.equal(exited.descendants, "witnessed-empty");
    assert.equal(exited.evidence.authority, "none");
    assert.equal(exited.evidence.job, "client-only-kill-on-close-no-breakaway");
    assert.equal(exited.evidence.console, "inherited-terminal-console-no-redirected-std-handles");
    assert.deepEqual([...exited.evidence.checkpoints], ["before-create", "before-resume"]);
    assert.ok(Object.isFrozen(exited) && Object.isFrozen(exited.evidence));
  }
  assert.deepEqual(classifyWindowsClaudeHeldAttachClientExit(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE).client, "exited");
  const oor = classifyWindowsClaudeHeldAttachClientExit(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_OUT_OF_RANGE_EXIT);
  assert.equal(oor.client === "exited" && oor.exitCode, "out-of-range");
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES.forEach((stage, index) => {
    assert.deepEqual(classifyWindowsClaudeHeldAttachClientExit(base + 0x01 + index), { client: "not-created", stage });
  });
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_PRE_RESUME_STAGES.forEach((stage, index) => {
    assert.deepEqual(classifyWindowsClaudeHeldAttachClientExit(base + 0x40 + index),
      { client: "terminated-before-resume", stage, ownedHandles: "closed", descendants: "witnessed-empty" });
  });
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_UNSETTLED_STAGES.forEach((stage, index) => {
    assert.deepEqual(classifyWindowsClaudeHeldAttachClientExit(base + 0x60 + index), { client: "unsettled", stage });
  });
  assert.deepEqual(classifyWindowsClaudeHeldAttachClientExit(base + 0x50), { client: "not-created", stage: "bootstrap" });
  assert.ok(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES.length < 0x40 - 0x01);
  assert.ok(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_PRE_RESUME_STAGES.length <= 0x10);
  assert.ok(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_UNSETTLED_STAGES.length <= 0x1e);
  // A wrapper ended any other way (a closed terminal, a plain exit, a status code) is never a clean receipt.
  for (const code of [0, 1, 7, 0xc000013a, -1073741510, WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE + 0x100, base, base + 0x7f, Number.NaN, null, "0", undefined]) {
    assert.equal(classifyWindowsClaudeHeldAttachClientExit(code).client, "unsettled", String(code));
  }
});

test("private attach context: renders the exact held inventory context with only the fixed attach prefix", () => {
  const result = buildWindowsClaudePrivateAttachContextSource(wsSpec());
  const encoded = /\$CmdLine=HcS '([A-Za-z0-9+/=]+)'/u.exec(result.contextSource)?.[1];
  assert.ok(encoded);
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), `"${FILE}" attach`);
  assert.equal(result.file, FILE);
  assert.equal(result.cwd, WORKSPACE);
  assert.equal(result.binderSource, WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE);
  assert.equal(result.interopSource, WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE);
  assert.match(result.contextSource, /HcHold \$File 'F'.*'image'/u);
  assert.match(result.contextSource, /HcHold \$Anchor 'A'.*'workspace-anchor'/u);
  assert.match(result.contextSource, /HcHold \$CfgFile 'F'.*'config-file'/u);
  assert.equal(Object.isFrozen(result), true);
  assert.ok(!JSON.stringify(result).includes(SELECTOR));
  assert.throws(() => buildWindowsClaudePrivateAttachContextSource(spec()), /held-workspace inventory/u);
  assert.throws(() => buildWindowsClaudePrivateAttachContextSource(wsSpec("version")), /held-workspace inventory/u);
  assert.throws(() => buildWindowsClaudePrivateAttachContextSource(wsSpec("inventory", "config-dir", { args: ["attach", SELECTOR] })), /exact inventory argv/u);
  assert.throws(() => buildWindowsClaudePrivateAttachContextSource(wsSpec("inventory", "config-dir", { cwd: DIR })), /cwd must be exactly/u);
  assert.throws(() => buildWindowsClaudePrivateAttachContextSource(wsSpec("inventory", "config-dir", {
    env: { ...legEnv("inventory", "config-dir"), PWD: DIR },
  })), /env must be the exact inventory leg environment/u);
});

test("native: private attach command assembly consumes one exact short operand without emitting it", { skip: process.platform !== "win32" }, () => {
  const trusted = resolveWindowsClaudePowerShell();
  assert.ok(trusted, "trusted System32 Windows PowerShell required");
  const binding = buildWindowsClaudePrivateAttachContextSource(wsSpec());
  // A pure script check: no file hold, no provider and no process creation
  // from this source. Only the test's trusted PowerShell evaluates it.
  const script = String.raw`
$ErrorActionPreference='Stop'
${binding.binderSource}
${binding.operandSource}
$File='C:\Fixture\claude.exe';$CmdLine='"C:\Fixture\claude.exe" attach'
$bad=@($null,7,'ABCDEF01','abcdef0','abcdef012',('abcdef01'+[char]10),'--resume','abcdef01 extra')
foreach($x in $bad){$HaPrivateOperand.Consumed=$false;if($null -ne (HaTakePrivateAttachCommand $x) -or -not $HaPrivateOperand.Consumed){exit 2}}
$HaPrivateOperand.Consumed=$false
$CmdLine='"C:\Fixture\claude.exe" --resume';if($null -ne (HaTakePrivateAttachCommand 'abcdef01')){exit 3}
$HaPrivateOperand.Consumed=$false
$CmdLine='"C:\Fixture\claude.exe" attach';$built=HaTakePrivateAttachCommand 'abcdef01'
if($built -cne '"C:\Fixture\claude.exe" attach abcdef01' -or $null -ne (HaTakePrivateAttachCommand 'abcdef02')){exit 4}
[Console]::Out.WriteLine('private-attach-command-verified')`;
  const result = spawnSync(trusted, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    timeout: 15_000, windowsHide: true, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.error?.message ?? `PowerShell status ${result.status}`);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim(), "private-attach-command-verified");
});

class FakeAttachPty {
  exitListener?: (event: { exitCode: number }) => void;
  onExit(listener: (event: { exitCode: number }) => void): void { this.exitListener = listener; }
}

test("attach client: start refuses off Windows, for an untrusted helper path, or out-of-range bounds, and spawns nothing", async () => {
  const calls: Array<{ file: string; args: string[]; options: WindowsClaudeHeldAttachClientPtyOptions }> = [];
  const spawnPty = (file: string, args: string[], options: WindowsClaudeHeldAttachClientPtyOptions): FakeAttachPty => {
    calls.push({ file, args, options });
    return new FakeAttachPty();
  };
  const trusted = process.platform === "win32" ? resolveWindowsClaudePowerShell() ?? POWERSHELL : POWERSHELL;
  const base = { powershellPath: trusted, spawnPty, spec: attachSpec(), startupMs: 10_000, cols: 100, rows: 30, userProfile: () => PROFILE_HOST };
  const refusals: Array<Record<string, unknown>> = [
    { powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\..\\v1.0\\powershell.exe" },
    { startupMs: 0 }, { startupMs: 30_001 }, { startupMs: 1.5 }, { cols: 0 }, { rows: 1001 },
    { spec: attachSpec({ cwd: "D:\\WORK\\repo" }) }, { userProfile: () => undefined }, { spawnPty: undefined },
  ];
  for (const override of refusals) {
    assert.deepEqual(startWindowsClaudeHeldAttachClient({ ...base, ...override } as never), { status: "refused" }, JSON.stringify(Object.keys(override)));
  }
  if (process.platform !== "win32") {
    assert.deepEqual(startWindowsClaudeHeldAttachClient(base), { status: "refused" }, "never starts off Windows");
    assert.equal(calls.length, 0);
    return;
  }
  assert.equal(calls.length, 0);
  const thrown = startWindowsClaudeHeldAttachClient({ ...base, spawnPty: () => { throw new Error("spawn failed"); } });
  assert.deepEqual(thrown, { status: "spawn-uncertain" });
  const started = startWindowsClaudeHeldAttachClient(base);
  assert.equal(started.status, "started");
  if (started.status !== "started") return;
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call!.file, trusted);
  assert.equal(call!.args[3], "-EncodedCommand");
  assert.deepEqual({ ...call!.options, env: undefined }, {
    name: "xterm-256color", cols: 100, rows: 30, cwd: trusted.slice(0, trusted.lastIndexOf("\\")), env: undefined, useConptyDll: true,
  });
  assert.equal(call!.options.env.PWD, undefined);
  assert.equal(call!.options.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(call!.options.env.USERPROFILE, PROFILE_HOST);
  assert.ok(started.pty.exitListener, "the exit listener is attached in the spawn turn");
  started.pty.exitListener!({ exitCode: WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE + 0x01 + WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES.indexOf("console") });
  assert.deepEqual(await started.outcome, { client: "not-created", stage: "console" });
});

test("inert: no product module imports the attach client, and it starts nothing of its own", () => {
  const root = join(__dirname, "..", "..", "src");
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      // The inert coordinator and the inert ConPTY adapter are the composers;
      // their own suites check that no product module imports them.
      if (!entry.name.endsWith(".ts") || entry.name === "native-windows-claude-held-context-attach-client.ts"
        || entry.name === "native-windows-claude-held-attach-coordinator.ts" || entry.name === "native-windows-claude-held-attach-conpty.ts") continue;
      if (/native-windows-claude-held-context-attach-client|startWindowsClaudeHeldAttachClient/u.test(readFileSync(path, "utf8"))) offenders.push(path);
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
  const code = readFileSync(join(root, "session-host", "native-windows-claude-held-context-attach-client.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  assert.doesNotMatch(code, /child_process|node-pty|native-windows-claude-daemon-inventory"|resolveNativeClaudeDaemonAttach|buildNativeClaudeAttachInvocation|agents --json/u);
  // Its one daemon-attach import is the selector TYPE (erased): no resolver, inventory, or route lookup.
  assert.deepEqual([...code.matchAll(/^import[^;]*from "\.\/native-claude-daemon-attach";$/gmu)].map((match) => match[0]),
    ['import type { NativeClaudeAttachSelector } from "./native-claude-daemon-attach";']);
  // The reviewed runner and its contract never import the attach client (no reverse dependency).
  for (const name of ["native-windows-claude-held-context-runner.ts", "native-windows-claude-held-context-contract.ts"]) {
    assert.doesNotMatch(readFileSync(join(root, "session-host", name), "utf8"), /held-context-attach-client/u, name);
  }
});

/* ------------------------------------------------------- attach native */

interface AttachMarker {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly pwd: string | null;
  readonly env: Record<string, string>;
  readonly tty: readonly boolean[];
  readonly pid: number;
}

/**
 * The synthetic attach client for a copied Node image: Node runs `attach` from
 * the client's working directory, so it only exists in the held workspace. It
 * records what it saw, prints one ready line on its terminal, and then either
 * echoes one terminal line and exits 7 (`echo`), or starts one grandchild in
 * its own job and waits (`hold`).
 */
function attachClientScript(markerDir: string): string {
  return [
    "const fs = require('fs'), path = require('path'), cp = require('child_process');",
    `const markers = ${JSON.stringify(markerDir)};`,
    "const mode = fs.readFileSync(path.join(markers, 'mode'), 'utf8').trim();",
    "fs.writeFileSync(path.join(markers, 'ran-' + process.pid), JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(),",
    "  pwd: process.env.PWD ?? null, env: process.env, tty: [!!process.stdin.isTTY, !!process.stdout.isTTY, !!process.stderr.isTTY], pid: process.pid }));",
    "if (mode === 'hold') {",
    "  const grandchild = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
    "  fs.writeFileSync(path.join(markers, 'grandchild'), String(grandchild.pid));",
    "}",
    "process.stdout.write('ATTACH-READY ' + process.argv[2] + '\\r\\n');",
    "let buffer = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  const end = buffer.search(/[\\r\\n]/);",
    "  if (end < 0) return;",
    "  process.stdout.write('ATTACH-ECHO ' + buffer.slice(0, end) + '\\r\\n');",
    "  if (mode === 'echo') setTimeout(() => process.exit(7), 50);",
    "});",
  ].join("\n");
}

function nativeAttachSpec(fixture: Fixture, overrides: Record<string, unknown> = {}): WindowsClaudeHeldAttachClientSpec {
  const { leg: _leg, args: _args, ...base } = nativeWsSpec(fixture, "inventory", "config-dir");
  return {
    ...base,
    cwdMode: "held-workspace",
    args: ["attach", SELECTOR],
    selector: { kind: "short-id", value: SELECTOR },
    ...overrides,
  } as WindowsClaudeHeldAttachClientSpec;
}

interface NodePtyModule {
  spawn(file: string, args: string[], options: Record<string, unknown>): import("@lydell/node-pty").IPty;
}

function loadNodePty(): NodePtyModule {
  return createRequire(__filename)("@lydell/node-pty") as NodePtyModule;
}

async function waitUntil(predicate: () => boolean, label: string, boundMs = 20_000): Promise<void> {
  const end = performance.now() + boundMs;
  while (!predicate()) {
    if (performance.now() >= end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Whether `pid` names a live process (libuv answers ESRCH for an exited one). */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

interface AttachPtyRun {
  readonly run: OwnedPtyRun;
  readonly output: () => string;
  readonly receipt: Promise<WindowsClaudeHeldAttachClientReceipt>;
  readonly pty: import("@lydell/node-pty").IPty;
}

/** Start one attach client as the root of a real owned bundled-ConPTY terminal; the run's teardown is the caller's. */
function startAttachInPty(spec: WindowsClaudeHeldAttachClientSpec, startupMs = 20_000): AttachPtyRun | { readonly status: string } {
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
  const nodePty = loadNodePty();
  const run = new OwnedPtyRun("prg-wha-");
  let output = "";
  const started = startWindowsClaudeHeldAttachClient({
    powershellPath,
    spawnPty: (file, args, options) => {
      const child = nodePty.spawn(file, args, { ...options });
      // Captures the exact handle and its owned reader in the spawn turn, before any exit can be dispatched.
      run.attach(child, (chunk) => { output += chunk; });
      return child;
    },
    spec,
    startupMs,
    cols: 120,
    rows: 30,
  });
  if (started.status !== "started") {
    rmSync(run.root, { recursive: true, force: true });
    return { status: started.status };
  }
  return { run, output: () => output, receipt: started.outcome, pty: started.pty };
}

/** Wait for the client's own terminal output; a wrapper that ended first fails with its receipt and the terminal tail. */
async function waitForOutput(attach: AttachPtyRun, text: string, label: string): Promise<void> {
  let ended: WindowsClaudeHeldAttachClientReceipt | undefined;
  void attach.receipt.then((receipt) => { ended = receipt; });
  await waitUntil(() => attach.output().includes(text) || ended !== undefined, label);
  if (!attach.output().includes(text)) {
    throw new Error(`${label}: the wrapper ended first (${JSON.stringify(ended)}); terminal tail ${JSON.stringify(attach.output().slice(-300))}`);
  }
}

async function settleAttach(t: TestContext, attach: AttachPtyRun): Promise<void> {
  attach.run.assertionsPassed = true;
  await attach.run.settle(t);
}

/**
 * The receipt, but only after the owned terminal confirmed its own exit within
 * `boundMs` (the fixture's bounded wait). A lost exit or a client that never
 * exits throws instead of hanging, so the caller's `finally` runs the owned cleanup.
 */
async function boundedReceipt(attach: AttachPtyRun, boundMs = 30_000): Promise<WindowsClaudeHeldAttachClientReceipt> {
  if (!(await attach.run.awaitExit(boundMs))) throw new Error(`the owned attach terminal did not exit within ${boundMs} ms`);
  return attach.receipt;
}

/**
 * The owned child's close code within `boundMs`. On timeout only that exact
 * ChildProcess handle is terminated and its close awaited (bounded) before the
 * call throws; no PID is signalled.
 */
async function boundedClose(child: ChildProcess, boundMs = 30_000): Promise<number | null> {
  const closed = new Promise<number | null>((resolve) => child.once("close", (code: number | null) => resolve(code)));
  const within = <T>(promise: Promise<T>, ms: number): Promise<{ readonly value: T } | undefined> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    void promise.then((value) => { clearTimeout(timer); resolve({ value }); });
  });
  const first = await within(closed, boundMs);
  if (first !== undefined) return first.value;
  child.kill();
  const reaped = await within(closed, 10_000);
  throw new Error(`the owned child did not close within ${boundMs} ms (terminated by its handle; reaped=${reaped !== undefined})`);
}

test("native: the attach client runs the exact held client on the caller's terminal and settles its client-only job", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  const markers = join(fixture.root, "markers");
  try {
    mkdirSync(markers);
    writeFileSync(join(markers, "mode"), "echo");
    writeFileSync(join(fixture.workspace, "attach"), attachClientScript(markers));
    const spec = nativeAttachSpec(fixture);
    const attach = startAttachInPty(spec);
    assert.ok("run" in attach, "the exact attach client started");
    try {
      // Real terminal I/O: the client's own banner arrives on the pseudoconsole, and a line typed there reaches it.
      await waitForOutput(attach, `ATTACH-READY ${SELECTOR}`, "the client's ready line on the terminal");
      attach.pty.write("ping-912\r");
      await waitForOutput(attach, "ATTACH-ECHO ping-912", "the client's echo of terminal input");
      const receipt = await boundedReceipt(attach);
      assert.equal(receipt.client, "exited", `${JSON.stringify(receipt)} ${JSON.stringify(attach.output().slice(-400))}`);
      if (receipt.client === "exited") {
        assert.equal(receipt.exitCode, 7, "the client's own exit code");
        assert.equal(receipt.descendants, "witnessed-empty");
        assert.equal(receipt.evidence.authority, "none");
      }
    } finally {
      await settleAttach(t, attach);
    }
    const ran = readdirSync(markers).filter((name) => name.startsWith("ran-"));
    assert.equal(ran.length, 1, "exactly one client ran");
    const marker = JSON.parse(readFileSync(join(markers, ran[0]!), "utf8")) as AttachMarker;
    // Reported by the client itself: exact argv, the held workspace as cwd and PWD, its exact environment, and a terminal.
    assert.deepEqual(marker.argv, [join(fixture.workspace, "attach"), SELECTOR]);
    assert.equal(marker.cwd, fixture.workspace);
    assert.equal(marker.pwd, fixture.workspace);
    assert.deepEqual(marker.env, { ...spec.env });
    assert.deepEqual(marker.tty, [true, true, true], "stdin, stdout, and stderr are the inherited terminal");
    assert.equal(alive(marker.pid), false, "the client is gone");
    assert.equal(readFileSync(fixture.configFile, "utf8"), "{\"fixture\":true}\n", "the held configuration was never written");
    // Every held handle was released: the held objects can be renamed again.
    renameSync(fixture.configFile, `${fixture.configFile}.after`);
    renameSync(fixture.exe, `${fixture.exe}.after`);
    renameSync(fixture.workspace, `${fixture.workspace}-after`);
  } finally {
    disposeFixture(fixture);
  }
});

test("native: a pipe-captured launch, or a held image, configuration, or workspace that changed, starts no attach client", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  const markers = join(fixture.root, "markers");
  try {
    mkdirSync(markers);
    writeFileSync(join(markers, "mode"), "echo");
    writeFileSync(join(fixture.workspace, "attach"), attachClientScript(markers));
    const powershellPath = resolveWindowsClaudePowerShell()!;

    // No terminal: the same exact launch over private pipes refuses before holding or creating anything.
    const launch = buildWindowsClaudeHeldAttachClientLaunch({
      powershellPath, spec: nativeAttachSpec(fixture), counterDeadlineMs: Number(process.hrtime.bigint()) / 1e6 + 20_000,
      userProfile: process.env.USERPROFILE!,
    });
    const piped = nodeSpawn(launch.file, [...launch.args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...launch.wrapperEnv }, cwd: launch.wrapperCwd });
    let pipedOut = "";
    piped.stdout!.on("data", (chunk: Buffer) => { pipedOut += chunk.toString("latin1"); });
    piped.stderr!.on("data", () => { /* drained */ });
    piped.stdin!.end();
    const pipedCode = await boundedClose(piped);
    assert.deepEqual(classifyWindowsClaudeHeldAttachClientExit(pipedCode), { client: "not-created", stage: "console" });
    assert.equal(pipedOut, "", "the wrapper writes nothing");

    // Admission: an aliased cwd is refused before any terminal is created.
    assert.deepEqual(startAttachInPty(nativeAttachSpec(fixture, { cwd: join(fixture.root, "WorkSpace") })), { status: "refused" });

    // Each held object changed after the caller's verification: refused from the wrapper's own handles, before CreateProcessW.
    const changes: Array<[string, () => WindowsClaudeHeldAttachClientSpec, string]> = [
      ["configuration rewritten", () => {
        const spec = nativeAttachSpec(fixture);
        writeFileSync(fixture.configFile, "{\"fixture\":\"changed\"}\n");
        return spec;
      }, "config-file-identity"],
      ["image stamps moved", () => {
        const spec = nativeAttachSpec(fixture);
        utimesSync(fixture.exe, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
        return spec;
      }, "image-identity"],
      ["workspace anchor replaced", () => {
        const spec = nativeAttachSpec(fixture);
        const anchor = join(fixture.workspace, ANCHOR);
        unlinkSync(anchor);
        writeFileSync(anchor, "replacement anchor\n");
        return spec;
      }, "workspace-anchor-identity"],
      ["startup deadline already spent", () => nativeAttachSpec(fixture), "deadline"],
    ];
    for (const [name, makeSpec, stage] of changes) {
      const attach = startAttachInPty(makeSpec(), stage === "deadline" ? 1 : 20_000);
      assert.ok("run" in attach, name);
      try {
        assert.deepEqual(await boundedReceipt(attach), { client: "not-created", stage }, name);
      } finally {
        await settleAttach(t, attach);
      }
    }
    assert.deepEqual(readdirSync(markers).filter((name) => name.startsWith("ran-")), [], "no attach client ever ran");

    // Control: the exact current spec does run the client.
    const control = startAttachInPty(nativeAttachSpec(fixture));
    assert.ok("run" in control);
    try {
      await waitForOutput(control, `ATTACH-READY ${SELECTOR}`, "the control client's ready line");
      control.pty.write("done\r");
      const receipt = await boundedReceipt(control);
      assert.equal(receipt.client === "exited" && receipt.exitCode, 7, JSON.stringify(receipt));
    } finally {
      await settleAttach(t, control);
    }
    assert.equal(readdirSync(markers).filter((name) => name.startsWith("ran-")).length, 1);
  } finally {
    disposeFixture(fixture);
  }
});

test("native: closing the owned terminal ends the attach client and its job while a separate synthetic process stays alive", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = makeFixture((target) => copyFileSync(process.execPath, target), "node.exe");
  const markers = join(fixture.root, "markers");
  // A separate synthetic process this test owns by handle, outside any attach job.
  const separate = nodeSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  try {
    mkdirSync(markers);
    writeFileSync(join(markers, "mode"), "hold");
    writeFileSync(join(fixture.workspace, "attach"), attachClientScript(markers));
    await new Promise<void>((resolve, reject) => { separate.once("spawn", () => resolve()); separate.once("error", reject); });
    const attach = startAttachInPty(nativeAttachSpec(fixture));
    assert.ok("run" in attach);
    let clientPid = 0;
    let grandchildPid = 0;
    let timedOut = false;
    try {
      await waitForOutput(attach, `ATTACH-READY ${SELECTOR}`, "the held client's ready line");
      await waitUntil(() => existsSync(join(markers, "grandchild")), "the client's grandchild");
      grandchildPid = Number(readFileSync(join(markers, "grandchild"), "utf8"));
      const ran = readdirSync(markers).filter((name) => name.startsWith("ran-"));
      clientPid = (JSON.parse(readFileSync(join(markers, ran[0]!), "utf8")) as AttachMarker).pid;
      assert.ok(alive(clientPid) && alive(grandchildPid), "the client and its grandchild are running");
      // This client never exits: the bounded receipt wait times out instead of hanging...
      await assert.rejects(boundedReceipt(attach, 1_000), /did not exit within 1000 ms/u);
      timedOut = true;
    } finally {
      // ...and the timeout path reaches the owned cleanup: the fixture asks the child to leave, waits its
      // bound, then closes the exact owned terminal session (no PID is signalled) and settles its reader.
      await settleAttach(t, attach);
    }
    assert.ok(timedOut, "the bounded wait timed out");
    assert.ok(attach.run.exit !== undefined, "the owned terminal confirmed its own exit during cleanup");
    assert.equal((await attach.receipt).client, "unsettled", "a closed terminal is never a clean client receipt");
    // The wrapper's job handle was the last one: KILL_ON_JOB_CLOSE ended the client and its grandchild.
    await waitUntil(() => !alive(clientPid) && !alive(grandchildPid), "the client and its grandchild to end", 15_000);
    assert.equal(separate.exitCode, null, "the separate synthetic process is still running");
    assert.equal(separate.signalCode, null);
    assert.ok(alive(separate.pid!), "the separate synthetic process is alive");
  } finally {
    if (separate.exitCode === null && separate.signalCode === null) {
      separate.kill();
      await boundedClose(separate, 10_000);
    }
    disposeFixture(fixture);
  }
});
