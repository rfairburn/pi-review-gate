/**
 * #912: the ordinary Windows Claude daemon inventory read — portable cases.
 *
 * The classifier, the configuration binding, and the Windows floor are driven
 * as pure functions over synthetic provider output; the ordinary exact-job
 * reader (`readWindowsClaudeAgentJob`) is pinned structurally and through its
 * refusals that start nothing. No Claude binary, provider, credential,
 * network, or PowerShell is touched, and nothing here claims live Windows
 * behavior.
 *
 * This is a non-entrypoint support module: its cases are registered by the
 * already-classified tests/session-host-native-windows-claude-version-probe.test
 * suite, which imports it, so the shared Windows coverage manifest needs no new
 * entry for them.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION,
  classifyNativeClaudeAgentsInventory,
  isClaudeDaemonAttachSupportedVersion,
} from "../src/session-host/native-claude-daemon-attach";
import {
  WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS,
  buildWindowsClaudeDaemonInventoryEnvironment,
  classifyWindowsNativeClaudeAgentsInventory,
  isWindowsClaudeDaemonInventorySupportedVersion,
  readWindowsClaudeAgentJob,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
  type WindowsClaudeDaemonInventoryOutcome,
} from "../src/session-host/native-windows-claude-daemon-inventory";
import { buildWindowsClaudeVersionEnvironment } from "../src/session-host/native-windows-claude-version-probe";

/* ------------------------------------------------------------- fixtures */

const SESSION = "0b6e3c1a-5f2d-4c8e-9a7b-1d2e3f405162";
const OTHER_SESSION = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const SHORT = "7c5dcf5d";
const FILE = "C:\\Users\\dev\\AppData\\Local\\Programs\\Claude\\claude.exe";
const WORKSPACE = "C:\\work\\project";
const CONFIG_DIR = "C:\\Users\\dev\\claude-config";
const CONFIG_FILE = `${CONFIG_DIR}\\.claude.json`;

const SOURCE_ENV: NodeJS.ProcessEnv = Object.freeze({
  SystemRoot: "C:\\Windows",
  SYSTEMDRIVE: "C:",
  windir: "C:\\Windows",
  TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  PATH: "C:\\Windows\\System32;C:\\Users\\dev\\evil",
  USERPROFILE: "C:\\Users\\dev",
  USERNAME: "dev",
  HOME: "C:\\Users\\dev",
  ComSpec: "C:\\Windows\\system32\\cmd.exe",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  ANTHROPIC_API_KEY: "sk-ant-secret-value",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-value",
  OPENAI_API_KEY: "sk-openai-secret",
  PI_REVIEW_GATE_SETTLEMENT_SECRET: "settlement-secret-value",
  NODE_OPTIONS: "--require evil",
});
const CONFIG_ENV: NodeJS.ProcessEnv = Object.freeze({ ...SOURCE_ENV, CLAUDE_CONFIG_DIR: CONFIG_DIR });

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

function inventory(...rows: unknown[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

function classify(stdout: string, workspace = WORKSPACE): WindowsClaudeDaemonInventoryOutcome {
  return classifyWindowsNativeClaudeAgentsInventory(stdout, { sessionId: SESSION, workspace });
}

/* --------------------------------------------------------------- facts */

test("the Windows floor is the one observed Windows build, independent of the POSIX floor", () => {
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION, "2.1.336");
  assert.equal(CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION, "2.1.334");
  // The POSIX-admitted 2.1.334/2.1.335 builds are NOT admitted on Windows:
  // nothing was observed there, and no parity is claimed for them.
  for (const version of ["2.1.334", "2.1.335"]) {
    assert.equal(isClaudeDaemonAttachSupportedVersion(version), true, `${version} POSIX`);
    assert.equal(isWindowsClaudeDaemonInventorySupportedVersion(version), false, `${version} Windows`);
  }
  for (const version of ["2.1.336", "2.1.337", "2.1.1000", "2.2.0", "3.0.0"]) {
    assert.equal(isWindowsClaudeDaemonInventorySupportedVersion(version), true, version);
  }
  for (const version of ["2.1.336-beta.1", "2.01.336", "2.1.336.1", "", "v2.1.336", undefined, 21336]) {
    assert.equal(isWindowsClaudeDaemonInventorySupportedVersion(version), false, String(version));
  }
});

test("the one fixed argv and the reader's bounds", () => {
  assert.deepEqual(WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS, ["agents", "--json", "--all"]);
  assert.ok(Object.isFrozen(WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS));
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 1024 * 1024);
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS, 10_000);
});


test("the classifier reads the observed live Windows row and exposes only provider-printed facts", () => {
  // The observed live shape: kind background, status idle, state done, WITH a pid.
  const outcome = classify(inventory(liveRow()));
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome !== "exact-live-job") return;
  assert.deepEqual(outcome.selector, { kind: "short-id", value: SHORT });
  assert.equal(outcome.sessionId, SESSION);
  assert.equal(outcome.workspace, WORKSPACE);
  assert.equal(outcome.pid, 4242);
  assert.equal(outcome.providerStatus, "idle");
  assert.equal(outcome.providerState, "done");
  assert.equal("waitingFor" in outcome, false, "no invented waitingFor");
  assert.equal("name" in outcome, false, "the session name is never exposed");
  assert.equal("providerVersion" in outcome, false, "a pure classification proves no build");
  assert.equal("image" in outcome, false, "a pure classification proves no image");
  assert.equal("lifecycle" in outcome, false, "a pure classification proves no lifecycle");
  assert.ok(Object.isFrozen(outcome) && Object.isFrozen(outcome.selector));

  const waiting = classify(inventory(liveRow({ status: "waiting", state: "blocked", waitingFor: "permission prompt" })));
  assert.equal(waiting.outcome, "exact-live-job");
  if (waiting.outcome === "exact-live-job") {
    assert.equal(waiting.waitingFor, "permission prompt");
    assert.equal(waiting.providerState, "blocked");
  }
  // A live pid with a documented status is the live-process evidence, whatever
  // the state string says: the observed live row printed state "done".
  for (const state of ["working", "blocked", "done", "failed", "stopped"]) {
    assert.equal(classify(inventory(liveRow({ state }))).outcome, "exact-live-job", state);
  }
});

test("a PID- and status-less Windows row is ended only for a safely terminal state", () => {
  const ended = { outcome: "no-matching-live-job", reason: "exact-job-not-live" } as const;
  for (const state of ["done", "stopped"]) {
    const row = liveRow({ state });
    delete row.pid;
    delete row.status;
    assert.deepEqual(classify(inventory(row)), ended, state);
  }
  // Observed on Windows: right after background creation the exact row reports
  // state=working with NO pid and NO status, before the image's pid appears.
  // That is never "stopped" and never an ordinary resume. The POSIX resolver's
  // answer differs, so the divergence is deliberate rather than inherited.
  for (const state of ["working", "blocked", "failed"]) {
    const row = liveRow({ state });
    delete row.pid;
    delete row.status;
    assert.deepEqual(classify(inventory(row)), {
      outcome: "unavailable", reason: "job-state-without-process-evidence",
    }, state);
    // The same shape through the reviewed POSIX resolver, on a row written the
    // way a POSIX inventory writes it: the divergence is deliberate, not inherited.
    const posixRow = liveRow({ state, cwd: "/work/project" });
    delete posixRow.pid;
    delete posixRow.status;
    assert.deepEqual(
      classifyNativeClaudeAgentsInventory(inventory(posixRow), { sessionId: SESSION, workspace: "/work/project" }),
      { outcome: "no-matching-live-job", reason: "exact-job-not-live" },
      `the POSIX answer for ${state} stays as reviewed`,
    );
  }
  // Half process evidence is an unknown shape, never a guess in either direction.
  const pidOnly = liveRow();
  delete pidOnly.status;
  assert.deepEqual(classify(inventory(pidOnly)), { outcome: "unavailable", reason: "inventory-unrecognized" });
  const statusOnly = liveRow();
  delete statusOnly.pid;
  assert.deepEqual(classify(inventory(statusOnly)), { outcome: "unavailable", reason: "inventory-unrecognized" });
  const notLiveWithCause = liveRow({ state: "done", waitingFor: "input needed" });
  delete notLiveWithCause.pid;
  delete notLiveWithCause.status;
  assert.deepEqual(classify(inventory(notLiveWithCause)), { outcome: "unavailable", reason: "inventory-unrecognized" });
});

test("Windows workspace case is never folded and a non-Windows target is refused", () => {
  const mismatch = { outcome: "unavailable", reason: "workspace-mismatch" } as const;
  for (const cwd of [
    "c:\\work\\project", "C:\\WORK\\project", "C:\\work\\project\\", "C:\\work\\project\\sub",
    "\\\\server\\share\\project", "C:/work/project", "relative\\project",
  ]) {
    assert.deepEqual(classify(inventory(liveRow({ cwd }))), mismatch, cwd);
  }
  const invalid = { outcome: "unavailable", reason: "invalid-request" } as const;
  // A well-formed Windows path that is simply not this job's workspace is a
  // mismatch; only a path this module could never hold is a malformed request.
  for (const workspace of ["C:\\work\\project\\project", "C:\\work\\other", "D:\\work\\project"]) {
    assert.deepEqual(classify(inventory(liveRow()), workspace), mismatch, workspace);
  }
  for (const workspace of [
    "C:\\work\\project\\", "C:\\work\\.", "C:\\work\\..\\work\\project", "C:\\", "C:", "C:/work/project",
    "\\\\?\\C:\\work", "C:\\work\\con\\x", "C:\\work\\short~1", "C:\\work\\trailing.", "/work/project",
    "", 3, undefined,
  ]) {
    assert.deepEqual(
      classifyWindowsNativeClaudeAgentsInventory(inventory(liveRow()), { sessionId: SESSION, workspace: workspace as string }),
      invalid, String(workspace),
    );
  }
  for (const sessionId of [SESSION.toUpperCase(), SHORT, "", "not-a-uuid"]) {
    assert.deepEqual(
      classifyWindowsNativeClaudeAgentsInventory(inventory(liveRow()), { sessionId, workspace: WORKSPACE }),
      invalid, String(sessionId),
    );
  }
});

test("the shared row contract still refuses an unreadable inventory as a whole", () => {
  const unrecognized = { outcome: "unavailable", reason: "inventory-unrecognized" } as const;
  for (const stdout of ["", "not json", "{}", JSON.stringify({ sessions: [liveRow()] }), "null", "[1]", "[[]]", "[null]"]) {
    assert.deepEqual(classify(stdout), unrecognized, JSON.stringify(stdout));
  }
  const bad: Record<string, unknown>[] = [
    liveRow({ kind: "daemon" }),
    liveRow({ kind: null }),
    liveRow({ sessionId: 42 }),
    liveRow({ id: "7C5DCF5D" }),
    liveRow({ id: "7c5dcf5d0" }),
    liveRow({ cwd: null }),
    liveRow({ state: "running" }),
    liveRow({ status: "shell" }),
    liveRow({ status: "IDLE" }),
    liveRow({ pid: 0 }),
    liveRow({ pid: -5 }),
    liveRow({ pid: 1.5 }),
    liveRow({ pid: "4242" }),
    liveRow({ status: "idle", waitingFor: "permission prompt" }),
    liveRow({ status: "waiting", waitingFor: "something new" }),
  ];
  for (const row of bad) {
    assert.deepEqual(classify(JSON.stringify([row])), unrecognized, JSON.stringify(row));
  }
  // An unattributed row could be the requested session: never absence.
  const unattributed = liveRow({ id: "0000aaaa" });
  delete unattributed.sessionId;
  assert.deepEqual(classify(inventory(unattributed)), { outcome: "unavailable", reason: "unattributed-session" });
  assert.deepEqual(classify(inventory(liveRow(), unattributed)), { outcome: "unavailable", reason: "unattributed-session" });
  // Selector uniqueness is only authoritative over the complete set.
  assert.deepEqual(classify(inventory(liveRow(), liveRow({ sessionId: OTHER_SESSION }))),
    { outcome: "unavailable", reason: "ambiguous-selector" });
  assert.deepEqual(classify(inventory(liveRow(), liveRow({ sessionId: SESSION.toUpperCase() }))),
    { outcome: "unavailable", reason: "ambiguous-session" });
  assert.deepEqual(classify(inventory(liveRow({ sessionId: OTHER_SESSION }))),
    { outcome: "no-matching-live-job", reason: "no-entry" });
  assert.deepEqual(
    classify(inventory({ pid: 11, cwd: WORKSPACE, kind: "interactive", sessionId: SESSION, status: "busy" })),
    // #953: the exact interactive conversation in the exact workspace is the
    // positive "Claude still reports it open" answer the automatic restore waits
    // on — on Windows exactly as on POSIX. It is never attach evidence (it
    // carries no selector and no PID) and never a resume.
    { outcome: "exact-interactive-session", sessionId: SESSION, workspace: WORKSPACE },
  );
  const windowsInteractive = classify(inventory(
    { pid: 11, cwd: WORKSPACE, kind: "interactive", sessionId: SESSION, status: "busy" },
  ));
  assert.ok(Object.isFrozen(windowsInteractive), "the typed outcome is frozen like every other");
  assert.equal("selector" in windowsInteractive, false, "an interactive session is never an attach selector");
  assert.equal("pid" in windowsInteractive, false, "no provider process fact is exposed");
  // Waiting widens nothing: the interactive answer is still bound to the exact
  // workspace (ordinal, case never folded), one attributed row, and one match.
  assert.deepEqual(
    classify(inventory({ pid: 11, cwd: "C:\\work\\other", kind: "interactive", sessionId: SESSION, status: "busy" })),
    { outcome: "unavailable", reason: "workspace-mismatch" },
  );
  assert.deepEqual(
    classify(inventory(
      { pid: 11, cwd: WORKSPACE, kind: "interactive", sessionId: SESSION, status: "busy" },
      { pid: 12, cwd: WORKSPACE, kind: "interactive", sessionId: SESSION, status: "busy" },
    )),
    { outcome: "unavailable", reason: "ambiguous-session" },
  );
  assert.deepEqual(
    classify(inventory({ pid: 11, cwd: WORKSPACE, kind: "interactive", sessionId: SESSION, status: "busy" },
      { pid: 12, cwd: WORKSPACE, kind: "interactive", status: "busy" })),
    { outcome: "unavailable", reason: "unattributed-session" },
  );
  // Every other not-attachable shape keeps its existing generic refusal: an
  // id-less background row stays unreadable output, and the closed
  // `session-not-attachable` reason is still reachable for a non-interactive,
  // non-background row shape.
  assert.equal(
    classify(inventory({ pid: 11, cwd: WORKSPACE, kind: "interactive", sessionId: OTHER_SESSION, status: "busy" }))
      .outcome, "no-matching-live-job",
    "an interactive row for another conversation is still just no entry here",
  );
});

/* ------------------------------------------------- configuration binding */

test("the configuration is bound from validated environment names only", () => {
  assert.deepEqual(selectWindowsClaudeDaemonConfig(CONFIG_ENV), {
    basis: "config-dir",
    dir: CONFIG_DIR,
    file: CONFIG_FILE,
  });
  // Observed: the default is %USERPROFILE%\.claude.json unless CLAUDE_CONFIG_DIR
  // is nonempty, so an empty value falls back and never becomes the path.
  assert.deepEqual(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, CLAUDE_CONFIG_DIR: "" }), {
    basis: "user-profile",
    dir: "C:\\Users\\dev",
    file: "C:\\Users\\dev\\.claude.json",
  });
  // Names are case-insensitive on Windows; conflicting variants are a refusal.
  assert.equal(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, claude_config_dir: CONFIG_DIR })?.basis, "config-dir");
  assert.equal(selectWindowsClaudeDaemonConfig({ ...CONFIG_ENV, Claude_Config_Dir: "D:\\other" }), null);
  assert.equal(selectWindowsClaudeDaemonConfig({ ...CONFIG_ENV, CLAUDE_CONFIG_DIR: 7 as unknown as string }), null);
  // HOME is never consulted on Windows.
  assert.equal(selectWindowsClaudeDaemonConfig({ HOME: "C:\\Users\\dev", SystemRoot: "C:\\Windows" }), null);
  assert.equal(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, USERPROFILE: undefined }), null, "no USERPROFILE");
  for (const configDir of [
    "relative\\cfg", "C:/work", "\\\\server\\share", "\\\\?\\C:\\work", "C:\\", "C:\\cfg\\", "C:\\cfg\\.",
    "C:\\cfg\\..", "C:\\con\\cfg", "C:\\cfg~1", "C:\\cfg\\nul", "C:\\cfg\\trailing.",
  ]) {
    assert.equal(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, CLAUDE_CONFIG_DIR: configDir }), null, configDir);
  }
  assert.equal(windowsClaudeDaemonDirectoryPath("C:\\a"), "C:\\a");
  assert.equal(windowsClaudeDaemonDirectoryPath("C:\\"), null);
  assert.equal(windowsClaudeDaemonDirectoryPath("C:\\a\\b\\"), null);
});

test("the inventory environment is the allowlist plus exactly the configuration name", () => {
  const watch = selectWindowsClaudeDaemonConfig(CONFIG_ENV)!;
  const allowlist = buildWindowsClaudeVersionEnvironment(CONFIG_ENV);
  const inventoryEnv = buildWindowsClaudeDaemonInventoryEnvironment(CONFIG_ENV, watch);
  assert.ok(allowlist !== null && inventoryEnv !== null);
  assert.ok(Object.isFrozen(inventoryEnv));
  // The config-dir basis: the reviewed probe allowlist plus CLAUDE_CONFIG_DIR only.
  assert.deepEqual({ ...inventoryEnv }, { ...allowlist, CLAUDE_CONFIG_DIR: CONFIG_DIR });
  assert.equal(inventoryEnv!.USERPROFILE, "", "the config-dir basis never needs a profile");

  // The user-profile basis carries the profile and nothing else new.
  const profileWatch = selectWindowsClaudeDaemonConfig(SOURCE_ENV)!;
  const profileEnv = buildWindowsClaudeDaemonInventoryEnvironment(SOURCE_ENV, profileWatch);
  assert.ok(profileEnv !== null);
  assert.deepEqual({ ...profileEnv },
    { ...buildWindowsClaudeVersionEnvironment(SOURCE_ENV), USERPROFILE: "C:\\Users\\dev" });
  assert.equal(profileEnv!.CLAUDE_CONFIG_DIR, undefined);

  // Nothing outside the allowlist travels: no PATH, no profile names, no secret.
  for (const env of [inventoryEnv!, profileEnv!]) {
    assert.equal(env.PATH, "");
    assert.equal(env.USERNAME, "");
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.PI_REVIEW_GATE_SETTLEMENT_SECRET, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.HOME, undefined);
    assert.equal(env.ComSpec, undefined);
    assert.deepEqual(Object.keys(env).sort(), [
      ...(env.CLAUDE_CONFIG_DIR === undefined ? [] : ["CLAUDE_CONFIG_DIR"]),
      "HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SystemDrive", "SystemRoot",
      "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "windir",
    ].sort());
  }

  // Neither hook family's bootstrap marker ever travels, in any casing.
  for (const name of ["PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP", "pi_review_gate_native_review_bootstrap"]) {
    assert.equal(buildWindowsClaudeDaemonInventoryEnvironment({ ...CONFIG_ENV, [name]: "secret" }, watch), null, name);
  }
  // A composition that cannot be bound exactly is a refusal, not a fallback.
  const { SystemRoot: _omitted, ...noSystemRoot } = CONFIG_ENV;
  assert.equal(buildWindowsClaudeDaemonInventoryEnvironment(noSystemRoot, watch), null);
});

test("config selection and the inventory environment leave credential values unread", () => {
  // A value that reports its own read: names are what selection and admission
  // look at, so no credential and no hook secret is ever extracted.
  const unread = { enumerable: true, get: (): never => assert.fail("credential value was read") };
  const source = Object.defineProperty({ ...CONFIG_ENV }, "ANTHROPIC_API_KEY", unread);
  const watch = selectWindowsClaudeDaemonConfig(source);
  assert.ok(watch);
  assert.ok(buildWindowsClaudeDaemonInventoryEnvironment(source, watch));
  // The refused hook marker is refused on its NAME: reading it would be the very
  // exposure the rule exists to prevent.
  Object.defineProperty(source, "PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP", unread);
  assert.equal(buildWindowsClaudeDaemonInventoryEnvironment(source, watch), null);
});

test("a live row keeps the state and the status the provider printed, side by side", () => {
  // Observed on Windows for a genuine exact successor job immediately after a
  // handoff: its exact pid beside state=blocked and status=idle. Both facts are
  // handed on unchanged; neither is turned into the other, and neither one alone
  // becomes a readiness or a stopped verdict here.
  const successor = classify(inventory(liveRow({ status: "idle", state: "blocked" })));
  assert.equal(successor.outcome, "exact-live-job");
  if (successor.outcome !== "exact-live-job") return;
  assert.equal(successor.pid, 4242);
  assert.equal(successor.providerStatus, "idle");
  assert.equal(successor.providerState, "blocked");
  for (const [status, state] of [
    ["idle", "working"], ["idle", "blocked"], ["idle", "done"], ["busy", "working"],
    ["busy", "done"], ["waiting", "blocked"], ["waiting", "working"],
  ] as const) {
    const live = classify(inventory(liveRow({ status, state })));
    assert.equal(live.outcome, "exact-live-job", `${status}/${state}`);
    if (live.outcome !== "exact-live-job") return;
    assert.equal(live.providerStatus, status, status);
    assert.equal(live.providerState, state, state);
  }
  // The initial provider startup shape is the same one a stopped job must not be
  // mistaken for: state=working with no pid is never "stopped".
  const starting = liveRow({ state: "working" });
  delete starting.pid;
  delete starting.status;
  assert.deepEqual(classify(inventory(starting)), {
    outcome: "unavailable", reason: "job-state-without-process-evidence",
  });
});

/* ------------------------------------------------ ordinary exact-job read */

const SESSION_HOST_SOURCE = join(__dirname, "..", "..", "src", "session-host");
const productCode = (name: string): string => readFileSync(join(SESSION_HOST_SOURCE, name), "utf8")
  .replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");

test("the ordinary exact-job reader runs one bounded direct inventory command and nothing else", () => {
  const inventory = productCode("native-windows-claude-daemon-inventory.ts");
  // The module's one process effect is the reader's direct inventory run.
  assert.match(inventory, /^import \{ execFile \} from "node:child_process";$/mu, "it imports execFile alone");
  assert.equal([...inventory.matchAll(/child_process/gu)].length, 1, "the execFile import is its only child-process reference");
  assert.equal([...inventory.matchAll(/\bexecFile\s*\(/gu)].length, 1, "one execFile call site");
  assert.doesNotMatch(inventory, /\bspawn(?:Sync)?\s*\(|execFileSync|execSync|(?<![.\w])exec\s*\(|shell:\s*true|powershell|cmd\.exe|node-pty/iu,
    "no other process API, shell, or helper");
  assert.doesNotMatch(inventory, /native-windows-claude-version-(?:probe|runner)/u, "it runs no version probe and composes no runner");

  const start = inventory.indexOf("export async function readWindowsClaudeAgentJob(");
  assert.notEqual(start, -1, "the ordinary exact-job reader exists");
  const end = inventory.slice(start).search(/\r?\n\}\r?\n/u);
  assert.notEqual(end, -1, "the ordinary exact-job reader body ends");
  const read = inventory.slice(start, start + end);
  assert.match(read, /execFile\(request\.file, \[\.\.\.WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS\],/u, "the shared frozen inventory argv");
  assert.match(read, /cwd: request\.workspace/u);
  assert.match(read, /shell: false/u);
  assert.match(read, /windowsHide: true/u);
  assert.match(read, /timeout: WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS/u);
  assert.match(read, /maxBuffer: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES/u);
  // Same profile: the configuration basis comes from the caller's env, and the
  // run receives exactly that leg environment plus the workspace PWD, never the
  // host environment.
  assert.match(read, /const config = selectWindowsClaudeDaemonConfig\(request\.env\);/u);
  assert.match(read, /const env = buildWindowsClaudeDaemonInventoryEnvironment\(request\.env, config\);/u);
  assert.match(read, /env: \{ \.\.\.env, PWD: request\.workspace \},/u);
  assert.equal([...read.matchAll(/^\s*env:/gmu)].length, 1, "one environment option");
  assert.match(read, /classifyWindowsNativeClaudeAgentsInventory\(stdout, request\)/u, "the exact classifier decides");
  assert.deepEqual([...read.matchAll(/process\.kill\(([^)]*)\)/gu)].map((match) => match[1]!.replace(/\s+/gu, " ")), ["job.pid, 0"],
    "its only signal is the signal-0 liveness check");

  // The ordinary launcher's one reference to the module is the named runtime
  // import of this reader.
  const launcher = productCode("native-cli-launch.ts");
  assert.match(launcher, /^import \{ readWindowsClaudeAgentJob \} from "\.\/native-windows-claude-daemon-inventory";$/mu);
  assert.equal([...launcher.matchAll(/native-windows-claude-daemon-inventory/gu)].length, 1,
    "the launcher loads the module exactly once and reaches only the exact-job reader");
});

test("the ordinary exact-job reader refuses malformed or unbound requests before starting anything", async () => {
  const valid = { file: FILE, workspace: WORKSPACE, sessionId: SESSION, env: { ...CONFIG_ENV } };
  const absentConfig = `C:\\prg-inventory-absent-${randomBytes(6).toString("hex")}`;
  const { SystemRoot: _omitted, ...noSystemRoot } = CONFIG_ENV;
  const cases: Array<[string, Parameters<typeof readWindowsClaudeAgentJob>[0], string]> = [
    ["aborted", { ...valid, signal: AbortSignal.abort() }, "aborted"],
    ["relative file", { ...valid, file: "claude.exe" }, "invalid-request"],
    ["non-exe file", { ...valid, file: "C:\\Users\\dev\\claude.cmd" }, "invalid-request"],
    ["UNC file", { ...valid, file: "\\\\server\\share\\claude.exe" }, "invalid-request"],
    ["uppercase session", { ...valid, sessionId: SESSION.toUpperCase() }, "invalid-request"],
    ["short id as session", { ...valid, sessionId: SHORT }, "invalid-request"],
    ["trailing separator workspace", { ...valid, workspace: `${WORKSPACE}\\` }, "invalid-request"],
    ["POSIX workspace", { ...valid, workspace: "/work/project" }, "invalid-request"],
    ["malformed config dir", { ...valid, env: { ...CONFIG_ENV, CLAUDE_CONFIG_DIR: "relative\\cfg" } }, "invalid-request"],
    ["hook bootstrap marker", { ...valid, env: { ...CONFIG_ENV, PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP: "secret" } }, "invalid-request"],
    ["no SystemRoot", { ...valid, env: noSystemRoot }, "invalid-request"],
    // An absent configuration is refused before the query, which could create one.
    ["uninitialized config", { ...valid, env: { ...CONFIG_ENV, CLAUDE_CONFIG_DIR: absentConfig } }, "config-uninitialized"],
  ];
  for (const [label, request, reason] of cases) {
    assert.deepEqual(await readWindowsClaudeAgentJob(request), {
      outcome: "unavailable", reason: process.platform === "win32" ? reason : "unsupported-platform",
    }, label);
  }
});
