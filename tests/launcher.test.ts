import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { after, afterEach, test } from "node:test";
import {
  automaticReviewEnabled,
  externalAgentCatalog,
  loadConfig,
  normalizeConfig,
  resolveReviewers,
  resolvedWorkerResources,
  resolvedWorkerRoute,
} from "../src/config";
import { persistSubtasksViewPreference } from "../src/settings/persistence";
import { piAgentConfigPath, reviewGateConfigCandidates } from "../src/config-path";
import { extensionFromArgs, isCompiledExtension, writeFakeNpm } from "./launcher-prepare-fixtures";
import { capturePreparedLauncherState, seedPreparedLauncherState } from "./helpers/prepared-launcher-state";
import type { PreparedLauncherState, PreparedLauncherStateMode } from "./helpers/prepared-launcher-state";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { applyDirectoryWriteDeny, currentNumericSid, removeDirectoryWriteDeny } from "./helpers/windows-fixture-deny";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Native Windows launcher tier (issue 833). The persistent launcher contracts
// below launch the genuine production Windows implementation: the Node helper
// that `scripts/pi-review-gate.cmd` hands every launch to, executed as
// `process.execPath scripts/pi-review-gate-launcher.cjs` with shell-free
// spawning exactly like the pipeline tier in tests/launcher-cmd.test.ts. On
// win32 the recording child is a real fixture `pi.cmd` invoking a sibling
// Node script that records the exact original child environment values and
// LF-terminated argv bytes — never synthesized values — into the same capture
// files the bash mock writes, so every original assertion reads identical
// bytes on both platforms. POSIX keeps the actual bash mocks, the
// `scripts/pi-review-gate.sh` invocation, and every original assertion
// unchanged.
// ---------------------------------------------------------------------------
const isWindows = process.platform === "win32";
const launcherHelperPath = resolve("scripts/pi-review-gate-launcher.cjs");

/**
 * The native Windows fake pi: an npm-style `pi.cmd` shim invoking a sibling
 * Node recorder. For every variable any case's bash mock records (or the
 * `unset` sentinel bash's `${VAR:-unset}` would write for an absent one) the
 * recorder writes the exact `process.env` value the child received, and argv
 * as LF-terminated bytes, into the same capture files.
 */
async function writeWindowsFakePi(bin: string): Promise<void> {
  await writeFile(join(bin, "pi-capture.cjs"), [
    "const fs = require(\"node:fs\");",
    "const path = require(\"node:path\");",
    "const capture = process.env.CAPTURE_DIR;",
    "const envOrUnset = (name) => process.env[name] ?? \"unset\";",
    "for (const [file, name] of [",
    "  [\"config-env\", \"PI_REVIEW_GATE_CONFIG\"],",
    "  [\"disabled-env\", \"PI_REVIEW_GATE_DISABLED\"],",
    "  [\"scheduler-env\", \"PI_REVIEW_GATE_SCHEDULER\"],",
    "  [\"codemode-env\", \"PI_REVIEW_GATE_CODEMODE_DEFAULT\"],",
    "  [\"agentdir-env\", \"PI_CODING_AGENT_DIR\"],",
    "]) {",
    "  fs.writeFileSync(path.join(capture, file), envOrUnset(name));",
    "}",
    "fs.writeFileSync(",
    "  path.join(capture, \"args\"),",
    "  process.argv.slice(2).map((arg) => `${arg}\\n`).join(\"\"),",
    ");",
  ].join("\n"), "utf8");
  await writeFile(join(bin, "pi.cmd"), "@ECHO off\r\nnode \"%~dp0pi-capture.cjs\" %*\r\n", "utf8");
}

let windowsDdgsBase: string | undefined;
let windowsDdgsVenvPath: string | undefined;
let preparedTemplate: Promise<PreparedLauncherState> | undefined;
let preparedTemplateRoot: string | undefined;
let bootstrapFixture: { agentDir: string; root: string; home: string } | undefined;

/**
 * The one lazily shared, genuinely provisioned temporary DDGS venv every
 * native Windows launch targets. Its directory does not exist before the
 * first normal launch, so the product's own provisioning creates the venv
 * and installs exactly the pinned wheel there once; every later launch
 * revalidates that same real environment through the product path. Nothing
 * is installed machine-wide, and the owned base directory is removed in
 * `after()`.
 */
function sharedWindowsDdgsVenv(): string {
  if (windowsDdgsVenvPath === undefined) {
    windowsDdgsBase = mkdtempSync(join(tmpdir(), "pi-review-launcher-native-ddgs-"));
    windowsDdgsVenvPath = join(windowsDdgsBase, "ddgs");
  }
  return windowsDdgsVenvPath;
}

afterEach(async () => {
  if (!isWindows || preparedTemplate !== undefined || bootstrapFixture === undefined) return;
  const fixture = bootstrapFixture;
  bootstrapFixture = undefined;
  try {
    const state = await capturePreparedLauncherState(fixture);
    preparedTemplate = Promise.resolve(state);
    preparedTemplateRoot = fixture.root;
  } catch {
    // A filtered or failed bootstrap can use the lazy template instead.
  }
});

after(async () => {
  if (preparedTemplate) await preparedTemplate.catch(() => undefined);
  if (preparedTemplateRoot) await rm(preparedTemplateRoot, { recursive: true, force: true });
  if (windowsDdgsBase !== undefined) {
    await rm(windowsDdgsBase, { recursive: true, force: true });
  }
});

/**
 * Native Windows mode evidence (issue 833). win32 stat mode bits mirror only
 * the read-only attribute: every writable path reports 0o666 no matter which
 * POSIX mode the creator requested, because the launcher's POSIX permission
 * modes are requested for parity and are no-ops under Windows ACLs
 * (docs/development.md, launcher section). This assertion pins that actual
 * host-reported value verbatim — no skip, no normalized POSIX expectation —
 * and it is host behavior only, explicitly not evidence of Windows ACL
 * privacy. Pre-existing paths use before/after comparisons of the same
 * host-reported bits. Every original POSIX 0600/0700/0755 assertion stays
 * exactly as written for POSIX.
 */
async function assertWindowsHostMode(path: string, label: string): Promise<void> {
  assert.equal(
    (await stat(path)).mode & 0o777,
    0o666,
    `${label}: win32 actually reports 0666 for a writable path (host bits only, not evidence of Windows ACL privacy)`,
  );
}

/**
 * The privacy contract is the mode the production launcher requests, and
 * Windows executes the identical create/chmod calls with the identical
 * arguments; only the ACL layer ignores the bits. This narrowly scoped
 * source-contract check preserves that real request evidence beside the
 * win32 host-mode pins: 0700 on each created directory level, an exclusive
 * 0600 temporary creation, and an explicit 0600 chmod before publication.
 * Single-line matches tolerate LF or CRLF checkouts.
 */
async function assertLauncherRequestsPrivateModes(): Promise<void> {
  const source = await readFile(launcherHelperPath, "utf8");
  assert.match(source, /fs\.mkdirSync\(level, \{ mode: 0o700 \}\);/,
    "the launcher must request mode 0700 when creating each missing agent-directory level");
  assert.match(source, /fs\.openSync\(tmp, "wx", 0o600\);/,
    "the launcher must create the temporary config exclusively with mode 0600");
  assert.match(source, /fs\.chmodSync\(tmp, 0o600\);/,
    "the launcher must chmod the temporary config to mode 0600 before publishing it");
}

/**
 * The settings-persistence half of the same request evidence: the atomic
 * rewrite derives its target mode from the existing file and falls back to
 * 0600 whenever that mode is group/world-accessible — which every
 * 0666-reporting win32 file is — then requests it on the exclusive
 * temporary. Narrowly scoped single-line source-contract matches.
 */
async function assertSettingsPersistenceRequestsPrivateMode(): Promise<void> {
  const source = await readFile(resolve("src/settings/persistence.ts"), "utf8");
  assert.match(source, /const targetMode = mode !== 0 && \(mode & 0o077\) === 0 \? mode : 0o600;/,
    "settings persistence must fall back to a 0600 target mode for a group/world-accessible existing file");
  assert.match(source, /await handle\.chmod\(targetMode\);/,
    "settings persistence must request the target mode on the exclusive temporary before publishing");
}

/**
 * The shared application-state half of the same request evidence (issue 833):
 * the production prepare-application.cjs module the Windows launcher helper
 * requires creates the agent-directory .pi-review-gate state root together
 * with its application level through one recursive private request, so a
 * single-line match pins that exact 0700 argument.
 * Single-line matches tolerate LF or CRLF checkouts.
 */
async function assertSharedStateRequestsPrivateMode(): Promise<void> {
  const source = await readFile(resolve("scripts/prepare-application.cjs"), "utf8");
  assert.match(source, /fs\.mkdirSync\(resolvedTarget, \{ recursive: true, mode: 0o700 \}\);/,
    "the shared application-state preparation must request mode 0700 when creating the .pi-review-gate state root and its application level");
}

/** The exact zero-model default the launcher writes on first launch (issue 32). */
const zeroModelDefaultConfig = {
  enabled: true,
  review: { activeReviewers: [] },
  externalAgents: {},
  execution: {
    workerResources: {},
    routes: { execute: [], research: [] },
  },
};

interface LauncherFixture {
  root: string;
  home: string;
  bin: string;
  capture: string;
  ddgsVenv: string;
  /** Native Pi agent directory: the default (primary) config location. */
  agentDir: string;
  /** Default (primary) config: the native Pi agent directory + review-gate.json. */
  defaultConfigPath: string;
  /** Sole implicit compatibility fallback (issue 94). */
  fallbackConfigPath: string;
  /** The pre-#94 location: removed, never discovered or initialized. */
  removedConfigPath: string;
}

async function makeLauncherFixture(prefix: string, options: { warm?: PreparedLauncherStateMode; bootstrap?: boolean; skills?: boolean } = {}): Promise<LauncherFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const capture = join(root, "capture");
  const ddgsVenv = join(root, "ddgs");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(capture, { recursive: true }),
    mkdir(join(ddgsVenv, "bin"), { recursive: true }),
  ]);
  const piPath = join(bin, "pi");
  const ddgsPythonPath = join(ddgsVenv, "bin", "python");
  if (isWindows) {
    // A real pi.cmd invoking a sibling Node recorder replaces the bash mock;
    // the shared venv seam below replaces the stub interpreter.
    await writeWindowsFakePi(bin);
  } else {
    await writeFile(ddgsPythonPath, "#!/usr/bin/env bash\nexit 0\n", "utf8");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_CONFIG:-unset}\" > \"$CAPTURE_DIR/config-env\"",
      "printf '%s\\n' \"$@\" > \"$CAPTURE_DIR/args\"",
    ].join("\n"), "utf8");
  }
  // The shared preparation engine resolves PATH's npm through its public JS
  // entry; this synthetic installation behaves like a real locked install.
  await writeFakeNpm(bin);
  if (isWindows) {
    // The Windows resolver looks for the npm PATH entry (npm.cmd) first and
    // then validates and directly runs the sibling npm package CLI that
    // writeFakeNpm staged beside it.
    await writeFile(join(bin, "npm.cmd"), "@ECHO off\r\nrem resolved through the sibling npm package CLI\r\n", "utf8");
  } else {
    await Promise.all([chmod(piPath, 0o755), chmod(ddgsPythonPath, 0o755)]);
  }
  const fixture = {
    root,
    home,
    bin,
    capture,
    ddgsVenv,
    agentDir: join(home, ".pi", "agent"),
    defaultConfigPath: join(home, ".pi", "agent", "review-gate.json"),
    fallbackConfigPath: join(home, ".config", "pi-review-gate", "config.json"),
    removedConfigPath: join(home, ".config", "pi", "review-gate.json"),
  };
  if (options.bootstrap) bootstrapFixture = fixture;
  if (isWindows && options.warm !== undefined) {
    await seedPreparedLauncherState(fixture, await ensurePreparedTemplate(), options.warm, { skills: options.skills });
  }
  return fixture;
}

function launcherEnv(fixture: LauncherFixture, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Sanitize inherited gate variables so the tests observe the launcher's own
  // resolution (and role-sensitive behavior stays at its default).
  delete env.PI_REVIEW_GATE_CONFIG;
  delete env.PI_CODING_AGENT_DIR;
  delete env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete env.PI_REVIEW_GATE_DISABLED;
  // Hermeticity for the wrapper-owned codemode default: tests that verify the
  // export set it explicitly (including its inherited-value override).
  delete env.PI_REVIEW_GATE_CODEMODE_DEFAULT;
  return {
    ...env,
    HOME: fixture.home,
    // On win32, os.homedir() consults USERPROFILE, so the fixture home must
    // be native-recognized; PATH uses the native delimiter and the DDGS venv
    // is the one lazily shared real temporary venv instead of a bash stub.
    ...(isWindows ? { USERPROFILE: fixture.home } : {}),
    PATH: `${fixture.bin}${isWindows ? ";" : ":"}${process.env.PATH ?? ""}`,
    CAPTURE_DIR: fixture.capture,
    PI_REVIEW_GATE_DDGS_VENV: isWindows ? sharedWindowsDdgsVenv() : fixture.ddgsVenv,
    ...overrides,
  };
}

async function runLauncher(args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<{ stdout: string; stderr: string }> {
  if (isWindows) {
    // The production Windows helper exactly as the .cmd entry point invokes
    // it, with shell-free spawning.
    return execFileAsync(process.execPath, [launcherHelperPath, ...args], { env, ...(cwd ? { cwd } : {}) });
  }
  return execFileAsync(resolve("scripts/pi-review-gate.sh"), args, { env, ...(cwd ? { cwd } : {}) });
}

function ensurePreparedTemplate(): Promise<PreparedLauncherState> {
  if (preparedTemplate === undefined) {
    preparedTemplate = (async () => {
      const fixture = await makeLauncherFixture("pi-review-launcher-template-");
      preparedTemplateRoot = fixture.root;
      await runLauncher(["--model", "template"], launcherEnv(fixture));
      return capturePreparedLauncherState(fixture);
    })();
  }
  return preparedTemplate;
}

async function runLauncherWithUmask(
  umask: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(
    "bash",
    ["-c", "umask \"$1\"; exec bash \"$2\" \"${@:3}\"", "launcher", umask, resolve("scripts/pi-review-gate.sh"), ...args],
    { env },
  );
}

async function capturedConfigPath(fixture: LauncherFixture): Promise<string> {
  return readFile(join(fixture.capture, "config-env"), "utf8");
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

/**
 * Pre-#151 migration fixtures: byte-exact historical content except the
 * redacted execution fixture, whose original published digest remains pinned
 * in the launcher. Independent of later shipped-skill edits such as #179's.
 */
async function historicalFixture(installedPath: string): Promise<string> {
  return readFile(join(resolve("tests", "fixtures", "skill-migration"), ...installedPath.split("/")), "utf8");
}

async function assertNoTempLitter(dir: string): Promise<void> {
  const entries = await readdir(dir);
  assert.ok(
    !entries.some((entry) => entry.startsWith(".config.json.")),
    `temporary config files left behind in ${dir}: ${entries.join(", ")}`,
  );
}

/** Creates the pre-#94 config at the removed location; negative coverage only. */
async function writeRemovedConfig(fixture: LauncherFixture, body = "{}\n"): Promise<void> {
  await mkdir(join(fixture.removedConfigPath, ".."), { recursive: true });
  await writeFile(fixture.removedConfigPath, body, "utf8");
}

test("persistent launcher uses the compatibility fallback config and forwards arguments", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-fallback-use-", { bootstrap: true });
  const prior = '{"enabled":true,"marker":"fallback"}\n';
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, prior, "utf8");
  // On win32 the fixture's pi.cmd recorder already captures config-env,
  // disabled-env, and argv with identical bytes; POSIX keeps the bash mock.
  if (!isWindows) {
    const piPath = join(fixture.bin, "pi");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_CONFIG:-unset}\" > \"$CAPTURE_DIR/config-env\"",
      "printf '%s' \"${PI_REVIEW_GATE_DISABLED:-unset}\" > \"$CAPTURE_DIR/disabled-env\"",
      "printf '%s\\n' \"$@\" > \"$CAPTURE_DIR/args\"",
    ].join("\n"), "utf8");
    await chmod(piPath, 0o755);
  }

  const result = await runLauncher(["--model", "example", "--tools", "read,bash"], launcherEnv(fixture, {
    // Inherited from a parent session: sanitization must still override it.
    PI_REVIEW_GATE_CONFIG: "/wrong/config.json",
  }));

  assert.match(result.stdout, new RegExp(escapeRegExp(fixture.fallbackConfigPath)));
  assert.doesNotMatch(result.stdout, /will not activate/);
  assert.equal(await readFile(join(fixture.capture, "config-env"), "utf8"), fixture.fallbackConfigPath);
  assert.equal(await readFile(join(fixture.capture, "disabled-env"), "utf8"), "unset");
  assert.equal(
    await readFile(join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "SKILL.md"), "utf8"),
    await readFile(resolve("skills/pi-review-gate-orchestrator/SKILL.md"), "utf8"),
  );
  assert.equal(
    await readFile(join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "references", "recovery.md"), "utf8"),
    await readFile(resolve("skills/pi-review-gate-orchestrator/references/recovery.md"), "utf8"),
  );
  assert.equal(
    await readFile(join(fixture.home, ".agents", "skills", "pi-review-gate-completion", "SKILL.md"), "utf8"),
    await readFile(resolve("skills/pi-review-gate-completion/SKILL.md"), "utf8"),
    "the completion skill must be installed from its packaged source",
  );
  // The launcher no longer bakes the orchestrator prompt in with
  // --append-system-prompt: the extension owns the operating-mode segment.
  const launch = extensionFromArgs(await readFile(join(fixture.capture, "args"), "utf8"));
  assert.equal(isCompiledExtension(launch.extension), true, "the prepared extension entry is passed to pi");
  assert.deepEqual(launch.forwarded, ["--model", "example", "--tools", "read,bash"]);
});

test("persistent launcher honors the PI_REVIEW_GATE_DISABLED kill switch", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-disabled-", { warm: "all", skills: true });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");
  if (!isWindows) {
    const piPath = join(fixture.bin, "pi");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_CONFIG:-unset}\" > \"$CAPTURE_DIR/config-env\"",
      "printf '%s' \"${PI_REVIEW_GATE_DISABLED:-unset}\" > \"$CAPTURE_DIR/disabled-env\"",
    ].join("\n"), "utf8");
    await chmod(piPath, 0o755);
  }

  const result = await runLauncher(["--model", "example"], launcherEnv(fixture, {
    // Inherited from a parent session: sanitization must still override it
    // even with the kill switch active.
    PI_REVIEW_GATE_CONFIG: "/wrong/config.json",
    // Kill switch set by the user:
    PI_REVIEW_GATE_DISABLED: "1",
  }));

  assert.match(result.stdout, /PI_REVIEW_GATE_DISABLED is set; the review gate will not activate/);
  // The kill switch must reach the pi child (and therefore the extension),
  // which disables the gate; the launcher must no longer strip it.
  assert.equal(await readFile(join(fixture.capture, "disabled-env"), "utf8"), "1");
  // Persistent config resolution/sanitization still applies while disabled.
  assert.equal(await readFile(join(fixture.capture, "config-env"), "utf8"), fixture.fallbackConfigPath);
});

test("persistent launcher clears an inherited scheduler flag and honors --scheduler", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-scheduler-", { warm: "all", skills: true });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");
  if (!isWindows) {
    const piPath = join(fixture.bin, "pi");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_SCHEDULER:-unset}\" > \"$CAPTURE_DIR/scheduler-env\"",
      "printf '%s\\n' \"$@\" > \"$CAPTURE_DIR/args\"",
    ].join("\n"), "utf8");
    await chmod(piPath, 0o755);
  }

  // Hermetic base: the host environment never contributes the flag.
  const envFor = (overrides: NodeJS.ProcessEnv = {}) => {
    const base = launcherEnv(fixture);
    delete base.PI_REVIEW_GATE_SCHEDULER;
    return { ...base, ...overrides };
  };

  // Inherited from a parent launched with --scheduler: an unflagged launch
  // must start Off — the inherited value is cleared, never forwarded.
  await runLauncher(["--model", "example"], envFor({ PI_REVIEW_GATE_SCHEDULER: "1" }));
  assert.equal(
    await readFile(join(fixture.capture, "scheduler-env"), "utf8"),
    "unset",
    "an inherited scheduler flag must not leak into an unflagged launch",
  );

  // The explicit flag opts in for exactly this launch, with or without an
  // inherited value, and is never forwarded to pi.
  const assertFlaggedLaunch = async (label: string) => {
    assert.equal(
      await readFile(join(fixture.capture, "scheduler-env"), "utf8"),
      "1",
      `--scheduler exports the flag for this launch (${label})`,
    );
    const launch = extensionFromArgs(await readFile(join(fixture.capture, "args"), "utf8"));
    assert.equal(isCompiledExtension(launch.extension), true);
    assert.deepEqual(
      launch.forwarded,
      ["--model", "example"],
      "--scheduler is consumed by the launcher and never forwarded to pi",
    );
  };

  await runLauncher(["--scheduler", "--model", "example"], envFor({ PI_REVIEW_GATE_SCHEDULER: "1" }));
  await assertFlaggedLaunch("inherited value present");

  await runLauncher(["--scheduler", "--model", "example"], envFor());
  await assertFlaggedLaunch("no inherited value");
});

test("persistent launcher exports the wrapper codemode default without rewriting tool arguments", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-codemode-", { warm: "all", skills: true });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");
  if (!isWindows) {
    const piPath = join(fixture.bin, "pi");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_CODEMODE_DEFAULT:-unset}\" > \"$CAPTURE_DIR/codemode-env\"",
      "printf '%s\\n' \"$@\" > \"$CAPTURE_DIR/args\"",
    ].join("\n"), "utf8");
    await chmod(piPath, 0o755);
  }

  const result = await runLauncher(
    ["--model", "example", "--tools", "read,bash", "--exclude-tools", "bash", "--no-extensions"],
    // An inherited value must not survive: the wrapper owns the normal-launch
    // default (the same scoped overwriting as PI_REVIEW_GATE_CONFIG).
    launcherEnv(fixture, { PI_REVIEW_GATE_CODEMODE_DEFAULT: "0" }),
  );

  assert.equal(
    await readFile(join(fixture.capture, "codemode-env"), "utf8"),
    "1",
    "normal launches must export the wrapper's scoped codemode default",
  );
  // Tool restrictions reach pi byte-exact: the wrapper default must never
  // append or replace a pi tool argument (Pi's --tools replaces the
  // selection; the extension enables codemode only when Pi's
  // policy-filtered tool set still contains it).
  const launch = extensionFromArgs(await readFile(join(fixture.capture, "args"), "utf8"));
  assert.equal(isCompiledExtension(launch.extension), true);
  assert.deepEqual(launch.forwarded, ["--model", "example", "--tools", "read,bash", "--exclude-tools", "bash", "--no-extensions"]);
  assert.doesNotMatch(result.stdout, /--tools/, "the wrapper must not inject pi tool flags");
});

test("persistent launcher management passthrough (including native pi mcp) skips setup and never sets the codemode flag", async () => {
  // Every management-invocation form, including Pi 1.0's native `pi mcp`
  // management (`pi mcp` shell commands do not load extensions), must behave
  // exactly like `exec pi` before any wrapper setup: no config resolution or
  // initialization, no build, no DDGS or skill publication, and never the
  // launcher's codemode export.
  const forms: string[][] = [
    ["list"],
    ["mcp"],
    ["mcp", "add", "docs", "--url", "https://example.com/mcp"],
  ];
  for (const args of forms) {
    const fixture = await makeLauncherFixture(`pi-review-launcher-mgmt-${args[0]}-`);
    if (!isWindows) {
      const piPath = join(fixture.bin, "pi");
      await writeFile(piPath, [
        "#!/usr/bin/env bash",
        "printf '%s' \"${PI_REVIEW_GATE_CODEMODE_DEFAULT:-unset}\" > \"$CAPTURE_DIR/codemode-env\"",
        "printf '%s\\n' \"$@\" > \"$CAPTURE_DIR/args\"",
      ].join("\n"), "utf8");
      await chmod(piPath, 0o755);
    }

    // exec pi parity for the environment: an inherited value reaches pi
    // untouched (the passthrough never rewrites it, never exports the
    // default, and never strips it).
    await runLauncher(args, launcherEnv(fixture, { PI_REVIEW_GATE_CODEMODE_DEFAULT: "0" }));
    assert.equal(
      await readFile(join(fixture.capture, "codemode-env"), "utf8"),
      "0",
      `management passthrough keeps the inherited environment (${args.join(" ")})`,
    );
    assert.equal(
      await readFile(join(fixture.capture, "args"), "utf8"),
      `${args.join("\n")}\n`,
      "management passthrough forwards the arguments untouched (no extension flag)",
    );
    assert.equal(
      await pathExists(join(fixture.home, ".pi")),
      false,
      "management passthrough must not initialize the config",
    );
    assert.equal(
      await pathExists(join(fixture.home, ".agents")),
      false,
      "management passthrough must not publish the skills",
    );
  }

  // With no inherited value the passthrough exports nothing: the launcher
  // itself never sets the flag for a management invocation.
  const fixture = await makeLauncherFixture("pi-review-launcher-mgmt-clean-");
  if (!isWindows) {
    const piPath = join(fixture.bin, "pi");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_CODEMODE_DEFAULT:-unset}\" > \"$CAPTURE_DIR/codemode-env\"",
      "printf '%s\\n' \"$@\" > \"$CAPTURE_DIR/args\"",
    ].join("\n"), "utf8");
    await chmod(piPath, 0o755);
  }
  await runLauncher(["list"], launcherEnv(fixture));
  assert.equal(
    await readFile(join(fixture.capture, "codemode-env"), "utf8"),
    "unset",
    "a clean management invocation must not gain the codemode default",
  );
});

test("persistent launcher refreshes stale installed orchestrator and completion skills", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-skill-", { warm: "all" });
  const installedSkill = join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "SKILL.md");
  const installedRecovery = join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "references", "recovery.md");
  const installedCompletion = join(fixture.home, ".agents", "skills", "pi-review-gate-completion", "SKILL.md");
  await Promise.all([
    mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true }),
    mkdir(join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "references"), { recursive: true }),
    mkdir(join(fixture.home, ".agents", "skills", "pi-review-gate-completion"), { recursive: true }),
  ]);
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");
  await writeFile(installedSkill, "stale\n", "utf8");
  await writeFile(installedRecovery, "stale recovery\n", "utf8");
  await writeFile(installedCompletion, "stale completion skill\n", "utf8");

  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(
    await readFile(installedSkill, "utf8"),
    await readFile(resolve("skills/pi-review-gate-orchestrator/SKILL.md"), "utf8"),
  );
  assert.equal(
    await readFile(installedRecovery, "utf8"),
    await readFile(resolve("skills/pi-review-gate-orchestrator/references/recovery.md"), "utf8"),
  );
  assert.equal(
    await readFile(installedCompletion, "utf8"),
    await readFile(resolve("skills/pi-review-gate-completion/SKILL.md"), "utf8"),
    "a stale completion skill must be atomically refreshed from its packaged source",
  );
  for (const name of ["pi-review-gate-execution", "pi-review-gate-research"]) {
    assert.equal(
      await readFile(join(fixture.home, ".agents", "skills", name, "SKILL.md"), "utf8"),
      await readFile(resolve(`skills/${name}/SKILL.md`), "utf8"),
      `the ${name} skill must be provisioned alongside the orchestrator skill`,
    );
  }
  assert.match(result.stdout, /pi-review-gate orchestrator skill: /);
  assert.match(result.stdout, /pi-review-gate execution skill: /);
  assert.match(result.stdout, /pi-review-gate research skill: /);
  assert.match(result.stdout, /pi-review-gate completion skill: /);
});

test("persistent launcher preserves unrelated custom skills under ~/.agents/skills", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-custom-skill-", { warm: "all" });
  const customSkill = join(fixture.home, ".agents", "skills", "my-custom-skill", "SKILL.md");
  const customContent = "---\nname: my-custom-skill\ndescription: user-owned skill\n---\nuser-owned\n";
  await Promise.all([
    mkdir(join(customSkill, ".."), { recursive: true }),
    mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true }),
  ]);
  await writeFile(customSkill, customContent, "utf8");
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");

  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(
    await readFile(customSkill, "utf8"),
    customContent,
    "unrelated custom skills must be preserved untouched by provisioning",
  );
  for (const name of ["pi-review-gate-orchestrator", "pi-review-gate-execution", "pi-review-gate-research", "pi-review-gate-completion"]) {
    assert.equal(
      await readFile(join(fixture.home, ".agents", "skills", name, "SKILL.md"), "utf8"),
      await readFile(resolve(`skills/${name}/SKILL.md`), "utf8"),
      `the ${name} skill must still be provisioned alongside the custom skill`,
    );
  }
  // Issue 151: a fresh launch installs the namespaced skills only — the
  // generic pre-#151 locations are never created by provisioning.
  for (const generic of ["orchestrator", "execution", "research", "completion"]) {
    assert.equal(
      await pathExists(join(fixture.home, ".agents", "skills", generic)),
      false,
      `a fresh launch must not create the generic ${generic} skill location`,
    );
  }
  assert.match(result.stdout, /pi-review-gate orchestrator skill: /);
  assert.match(result.stdout, /pi-review-gate execution skill: /);
  assert.match(result.stdout, /pi-review-gate research skill: /);
  assert.match(result.stdout, /pi-review-gate completion skill: /);
});

test("persistent launcher migrates proven pre-#151 generic skill copies and preserves modified or unrelated files (#151)", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-skill-migration-", { warm: "all" });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");

  const skillsDir = join(fixture.home, ".agents", "skills");
  // Proven unmodified package-owned copies at the pre-#151 generic
  // locations: historical fixtures are byte-exact except the redacted
  // execution fixture, which must be preserved because its digest differs
  // from the originally published execution copy.
  const priorOrchestrator = join(skillsDir, "orchestrator", "SKILL.md");
  const priorRecovery = join(skillsDir, "orchestrator", "references", "recovery.md");
  const priorExecution = join(skillsDir, "execution", "SKILL.md");
  const modifiedResearch = join(skillsDir, "research", "SKILL.md");
  const unrelatedFile = join(skillsDir, "execution", "user-notes.md");
  await Promise.all([
    mkdir(join(skillsDir, "orchestrator", "references"), { recursive: true }),
    mkdir(join(skillsDir, "execution"), { recursive: true }),
    mkdir(join(skillsDir, "research"), { recursive: true }),
  ]);
  const researchContent = (await historicalFixture("research/SKILL.md")) + "\nuser customized this copy\n";
  await Promise.all([
    writeFile(priorOrchestrator, await historicalFixture("orchestrator/SKILL.md"), "utf8"),
    writeFile(priorRecovery, await historicalFixture("orchestrator/references/recovery.md"), "utf8"),
    writeFile(priorExecution, await historicalFixture("execution/SKILL.md"), "utf8"),
    writeFile(modifiedResearch, researchContent, "utf8"),
    writeFile(unrelatedFile, "user notes\n", "utf8"),
  ]);

  const result = await runLauncher([], launcherEnv(fixture));

  // The namespaced skills are provisioned regardless.
  for (const name of ["pi-review-gate-orchestrator", "pi-review-gate-execution", "pi-review-gate-research", "pi-review-gate-completion"]) {
    assert.equal(
      await readFile(join(fixture.home, ".agents", "skills", name, "SKILL.md"), "utf8"),
      await readFile(resolve(`skills/${name}/SKILL.md`), "utf8"),
      `the ${name} skill must be provisioned during the migration launch`,
    );
  }
  // Only proven unmodified package-owned copies are removed.
  for (const removed of [priorOrchestrator, priorRecovery]) {
    assert.equal(await pathExists(removed), false, `the proven prior copy must be migrated away: ${removed}`);
  }
  assert.equal(await readFile(priorExecution, "utf8"), await historicalFixture("execution/SKILL.md"),
    "the redacted fixture is not the originally published execution copy and must be preserved");
  // A modified old copy is ambiguous or user-owned: preserved untouched.
  assert.equal(await readFile(modifiedResearch, "utf8"), researchContent, "a modified generic copy must be preserved");
  // Unrelated files under the old directories are preserved, and no
  // directory is ever removed.
  assert.equal(await readFile(unrelatedFile, "utf8"), "user notes\n", "unrelated files under old skill directories must be preserved");
  assert.equal(await pathExists(join(skillsDir, "orchestrator")), true, "old directories are never removed");
  assert.match(result.stderr, /removed the unmodified prior copy/);
  assert.match(result.stdout, /pi-review-gate orchestrator skill: /);
});

test("persistent launcher preserves customized generic copies that normalize to shipped content and keeps recovery.md for a customized orchestrator (#154)", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-skill-ownership-", { warm: "all" });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");

  const skillsDir = join(fixture.home, ".agents", "skills");
  // Regression cases for the ownership proof (issue 154): content that a
  // transform-before-compare proof would wrongly classify as unmodified.
  const fullyRenamedExecution = join(skillsDir, "execution", "SKILL.md");
  const partiallyRenamedOrchestrator = join(skillsDir, "orchestrator", "SKILL.md");
  const genericRecovery = join(skillsDir, "orchestrator", "references", "recovery.md");
  await Promise.all([
    mkdir(join(skillsDir, "orchestrator", "references"), { recursive: true }),
    mkdir(join(skillsDir, "execution"), { recursive: true }),
  ]);
  // Fully renamed: the user placed the current namespaced execution skill
  // content at the generic path themselves. It normalizes to the shipped
  // text under the old rename transform, but its bytes are not the
  // historical generic copy (whose frontmatter name was `execution`), so it
  // must be preserved.
  const executionCopy = await readFile(resolve("skills/pi-review-gate-execution/SKILL.md"), "utf8");
  // Partially renamed and customized: the frontmatter name already carries
  // the namespace, one role-skill link was already namespaced, but the other
  // link and an added note are user customization. No proof of historical
  // identity exists, so it must be preserved.
  const orchestratorCustom = (await readFile(resolve("skills/pi-review-gate-orchestrator/SKILL.md"), "utf8"))
    .split("name: pi-review-gate-orchestrator").join("name: orchestrator")
    .split("../pi-review-gate-execution/SKILL.md").join("../execution/SKILL.md")
    + "\nuser customized this copy\n";
  // The true historical recovery bytes (recovery.md carried no namespacing
  // edits, so the fixture is byte-exact) support the customized generic
  // orchestrator SKILL.md above: deleting them would break the customized
  // skill's reference, so the pairing gate must preserve them.
  const recoveryCopy = await historicalFixture("orchestrator/references/recovery.md");
  await Promise.all([
    writeFile(fullyRenamedExecution, executionCopy, "utf8"),
    writeFile(partiallyRenamedOrchestrator, orchestratorCustom, "utf8"),
    writeFile(genericRecovery, recoveryCopy, "utf8"),
  ]);

  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(await readFile(fullyRenamedExecution, "utf8"), executionCopy, "a fully renamed generic copy must be preserved");
  assert.equal(await readFile(partiallyRenamedOrchestrator, "utf8"), orchestratorCustom, "a partially renamed customized generic copy must be preserved");
  assert.equal(await readFile(genericRecovery, "utf8"), recoveryCopy, "recovery.md must be preserved while the customized generic orchestrator SKILL.md remains");
  assert.doesNotMatch(result.stderr, /removed the unmodified prior copy/);
});

test("persistent launcher removes recovery.md together with a proven generic orchestrator SKILL.md (#154)", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-skill-paired-", { warm: "all" });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");

  const skillsDir = join(fixture.home, ".agents", "skills");
  // Historical generic orchestrator pair (immutable fixtures): when the
  // SKILL.md is proven unmodified and removed, the proven recovery.md goes
  // with it.
  const priorOrchestrator = join(skillsDir, "orchestrator", "SKILL.md");
  const priorRecovery = join(skillsDir, "orchestrator", "references", "recovery.md");
  await mkdir(join(skillsDir, "orchestrator", "references"), { recursive: true });
  await Promise.all([
    writeFile(priorOrchestrator, await historicalFixture("orchestrator/SKILL.md"), "utf8"),
    writeFile(priorRecovery, await historicalFixture("orchestrator/references/recovery.md"), "utf8"),
  ]);

  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(await pathExists(priorOrchestrator), false, "the proven generic orchestrator SKILL.md must be migrated away");
  assert.equal(await pathExists(priorRecovery), false, "the proven generic recovery.md must be removed with its paired SKILL.md");
  assert.match(result.stderr, /removed the unmodified prior copy/);
});

test("persistent launcher never deletes through a symlinked legacy skill path (#151)", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-skill-alias-", { warm: "all" });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");

  const skillsDir = join(fixture.home, ".agents", "skills");
  // User alias: the legacy orchestrator directory points at the namespaced
  // one (a natural way to keep the old discoverable name working). The
  // publish loop then writes the namespaced files the alias resolves to.
  await mkdir(skillsDir, { recursive: true });
  // On win32, plant the junction over a genuine existing target directory
  // (POSIX leaves the alias dangling until the publish, as before):
  // lstat reports the junction as a symlink (asserted below) and realpath
  // below must return exactly the namespaced skill directory.
  if (isWindows) await mkdir(join(skillsDir, "pi-review-gate-orchestrator"));
  await symlink(join(skillsDir, "pi-review-gate-orchestrator"), join(skillsDir, "orchestrator"), isWindows ? "junction" : "dir");

  const result = await runLauncher([], launcherEnv(fixture));

  // The freshly published namespaced files must survive the migration: no
  // deletion may land on them through the alias.
  assert.equal(
    await readFile(join(skillsDir, "pi-review-gate-orchestrator", "SKILL.md"), "utf8"),
    await readFile(resolve("skills/pi-review-gate-orchestrator/SKILL.md"), "utf8"),
    "the namespaced skill must not be deleted through the aliased legacy path",
  );
  assert.equal(
    await readFile(join(skillsDir, "pi-review-gate-orchestrator", "references", "recovery.md"), "utf8"),
    await readFile(resolve("skills/pi-review-gate-orchestrator/references/recovery.md"), "utf8"),
    "the namespaced recovery runbook must not be deleted through the aliased legacy path",
  );
  // The alias itself is user-owned indirection: preserved untouched.
  assert.equal((await lstat(join(skillsDir, "orchestrator"))).isSymbolicLink(), true, "the user's alias symlink must be preserved");
  if (isWindows) {
    assert.equal(
      await realpath(join(skillsDir, "orchestrator")),
      await realpath(join(skillsDir, "pi-review-gate-orchestrator")),
      "the junction must resolve to exactly the namespaced skill directory",
    );
  }
  // No migration may claim a removal in this state.
  assert.doesNotMatch(result.stderr, /removed the unmodified prior copy/);
});

test("orchestrator prompt names the operation-specific tools and current steering contract", async () => {
  const prompt = await readFile(resolve("scripts/orchestrator-system-prompt.md"), "utf8");
  assert.match(prompt, /`SubtasksStart`/);
  assert.match(prompt, /kind: "research"/);
  assert.match(prompt, /`SubtasksInspect`/);
  assert.match(prompt, /`SubtasksWatch`/);
  assert.match(prompt, /`SubtasksContinue`/);
  assert.match(prompt, /`SubtasksSteer`/);
  assert.match(prompt, /separate, isolated Git worktree/);
  assert.match(prompt, /guarded three-way merge\/integration/);
  assert.match(prompt, /captured base, the current main workspace, and the accepted task result/);
  assert.doesNotMatch(prompt, /ExecuteSubtasks/);
  assert.doesNotMatch(prompt, /`dispatch`/);
  assert.match(prompt, /durably queued for the next executor handoff/);
  assert.doesNotMatch(prompt, /execute_subtasks/);
  assert.match(prompt, /pass that checkout as the group's `workspace`/);
  assert.match(prompt, /must never instruct the worker to check it out or commit on it/);
  assert.match(prompt, /detached-HEAD managed worktrees at synthetic captured bases/);
  assert.match(prompt, /the harness owns checkpointing and landing/);
  assert.doesNotMatch(prompt, /live-turn-only/);
  assert.doesNotMatch(prompt, /delegation overhead/);
  assert.doesNotMatch(prompt, /You may directly handle/);
});

test("orchestrator skill explains worktree isolation and three-way landing", async () => {
  const skill = await readFile(resolve("skills/pi-review-gate-orchestrator/SKILL.md"), "utf8");
  assert.match(skill, /separate, isolated Git worktree/);
  assert.match(skill, /Siblings do not share a working directory/);
  assert.match(skill, /guarded three-way merge\/integration/);
  assert.match(skill, /captured base, the current main workspace, and the accepted worker result/);
  assert.match(skill, /diff3 conflict markers/);
  assert.match(skill, /references\/recovery\.md/);
  // Branch ownership stays with the target checkout; workers stay detached.
  assert.match(skill, /prepare the task's named issue branch there/);
  assert.match(skill, /Never instruct a worker to check out, create, or switch to that branch/);
  assert.match(skill, /detached HEAD at a synthetic captured base/);
  assert.match(skill, /the harness owns checkpointing and landing/);
  assert.match(skill, /commits, checkpoints, and landings are harness-owned/);
});

test("orchestrator guidance favors beneficial parallelism and bounded tasks without forcing concurrency", async () => {
  // Policy-presence check on the shipped orchestrator surfaces. These checks
  // validate wording and wiring only; they are not evidence that a model
  // consistently chooses beneficial parallelism.
  const skill = await readFile(resolve("skills/pi-review-gate-orchestrator/SKILL.md"), "utf8");
  for (const phrase of [
    "Shape concurrency from dependencies and benefit, not from available capacity",
    "not a utilization target",
    "no minimum task count",
    "waiting or serial execution is correct when no useful independent work is ready",
    "one concrete, coherent outcome per subtask",
    "without assuming advance knowledge of which model will serve the worker",
    "shared contracts are settled",
    "not automatic cancellation or a rigid limit",
  ]) {
    assert.ok(skill.includes(phrase), `orchestrator skill missing: ${phrase}`);
  }
  const prompt = await readFile(resolve("scripts/orchestrator-system-prompt.md"), "utf8");
  for (const phrase of [
    "opportunity, not a utilization target",
    "one concrete, coherent outcome",
    "without assuming which model will serve the worker",
    "shared contracts are settled",
  ]) {
    assert.ok(prompt.includes(phrase), `orchestrator prompt missing: ${phrase}`);
  }
  // Prose wraps at the column limit, so match on whitespace-normalized text.
  const docs = (await readFile(resolve("docs/delegated-execution.md"), "utf8")).replace(/\s+/g, " ");
  for (const phrase of [
    "## Task construction and parallelism",
    "there is no minimum task count",
    "do not prove a model consistently chooses beneficial parallelism",
    "declining slot-filling, redundant research, speculative artifacts",
    "legitimate waiting when nothing useful is ready",
  ]) {
    assert.ok(docs.includes(phrase), `delegated-execution docs missing: ${phrase}`);
  }
  // The guidance must not introduce the anti-patterns it forbids: mandated
  // task counts, mandatory research, or timeout-based cancellation.
  for (const [name, text] of [["skill", skill], ["prompt", prompt]] as const) {
    assert.doesNotMatch(text, /at least \d+ tasks|minimum of \d+ tasks/i, `${name} mandates a task count`);
    assert.doesNotMatch(text, /mandatory research/i, `${name} mandates research`);
    assert.doesNotMatch(text, /cancels? after \d+/i, `${name} introduces timeout cancellation`);
  }
  assert.doesNotMatch(docs, /at least \d+ tasks|minimum of \d+ tasks/i, "docs mandate a task count");
  assert.doesNotMatch(docs, /mandatory research/i, "docs mandate research");
});

test("orchestrator recovery reference covers recoverable execution states", async () => {
  const recovery = await readFile(resolve("skills/pi-review-gate-orchestrator/references/recovery.md"), "utf8");
  for (const phrase of [
    "SubtasksInspect",
    "SubtasksContinue",
    "SubtasksSteer",
    "SubtasksInterrupt",
    "SubtasksForceMerge",
    "SubtasksMarkClean",
    "paused_recoverable",
    "stopped_for_application_exit",
    "recovery_required",
    "interrupt_with_merge",
    "three-way",
    "diff3",
    "same session file",
    // Detached-worktree branch-checkout damage: verified current-capability salvage.
    "detached HEAD was replaced by a branch checkout",
    "refs/pi-review-gate/waves/<waveId>/base",
    "moves HEAD and the working tree to that commit's tree",
    "Branch creation without a start point",
    "update-ref refs/pi-review-gate/waves/<waveId>/salvage/<taskId>",
    "salvage/<taskId>-stash <stashSha>",
    "stash push --include-untracked",
    "stash show --binary -p <stashSha>",
    "the stash still records the index state in its second parent",
    "diff --binary <stashSha>\\^1 <stashSha>\\^2",
    "show --binary <stashSha>\\^3",
    "diff --binary <runStartCommit> <runTipCommit>",
    "fails with \"unknown revision\"",
    "the only path for salvaged uncommitted content is the user-authorized manual application",
    "bare form: detaches at the current commit; the working tree does not change",
    "Never use `git checkout --detach <sha>` here",
    "exporting alone has placed nothing anywhere",
    "must never be applied into the target checkout",
    "checkout --detach",
    "does not create, verify, or revalidate any durable harness checkpoint",
    "Manual mechanical salvage",
    "user-authorized manual recovery",
    "git merge-base HEAD <baseCommit>",
    "Never run `git reset --hard`",
    // Failed checkpoint staging (#179): pre-review failure class, in-place
    // continuation versus mechanical salvage, and the sample instruction
    // contract with its explicit prohibitions.
    "## Recover a failed checkpoint staging",
    "Staging happens \\*\\*before review of that turn\\*\\*",
    "the task stops at the checkpointing stage with no newly verified candidate",
    "No recovery step may claim to have read or restored hidden model state",
    "`SubtasksContinue` with explicit `inPlace: true`",
    "attempts to finish a stopped execute task in its exact retained worktree",
    "A `failed_critical` state is",
    "session is genuinely available; otherwise a fresh turn sees the retained",
    "transfers the identified retained work into main for manual inspection",
    "It never asserts review success,",
    "it never replaces inspecting main afterward",
    "### Sample task instructions for checkpoint-sensitive work",
    "Treat everything you did not create as unknown",
    "positively identify as a disposable artifact this task created",
    "Do not run blanket `git clean`, `git reset --hard`, or any branch checkout in",
    "Then finish only the remaining requested work; do not redo completed parts.",
    "Run the validation that actually covers your change before reporting it.",
    "recheck ownership before each removal and report any file whose ownership is",
    "and never delete unknown or user-owned files.",
    "Do not claim recovered hidden model state",
    "failed checkpoint staging has its own runbook below",
  ]) assert.match(recovery, new RegExp(phrase));
});

test("persistent launcher first launch creates a private zero-model default config in the Pi agent directory", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-first-");

  // Pi's own agent-directory contents must stay untouched by initialization.
  const piSettings = join(fixture.home, ".pi", "settings.json");
  await mkdir(join(fixture.home, ".pi"), { recursive: true });
  await writeFile(piSettings, '{"pi":"owns this"}\n', "utf8");
  const preExistingPiMode = (await stat(join(fixture.home, ".pi"))).mode & 0o777;

  // An inherited PI_REVIEW_GATE_CONFIG must not redirect the first launch:
  // sanitization still applies, and initialization targets the default path.
  const result = await runLauncher(["--model", "example"], launcherEnv(fixture, {
    PI_REVIEW_GATE_CONFIG: "/wrong/config.json",
  }));

  assert.match(result.stderr, /no persistent config found; created default zero-model config at/);
  assert.match(result.stderr, /no reviewers or workers are selected yet; configure them with \/review-settings/);
  assert.equal(await capturedConfigPath(fixture), fixture.defaultConfigPath);
  assert.match(result.stdout, new RegExp(escapeRegExp(fixture.defaultConfigPath)));

  const fileStat = await stat(fixture.defaultConfigPath);
  assert.ok(fileStat.isFile(), "default config must be a regular file");
  const agentDirStat = await stat(fixture.agentDir);
  assert.ok(agentDirStat.isDirectory());
  if (isWindows) {
    // Pin the actual host-reported 0666 for both freshly created paths and
    // keep the real request evidence (0700 mkdir, exclusive 0600 temp,
    // 0600 chmod) that the ACL layer ignores but the code still executes.
    await assertWindowsHostMode(fixture.defaultConfigPath, "new config file");
    await assertWindowsHostMode(fixture.agentDir, "new agent directory");
    await assertLauncherRequestsPrivateModes();
  } else {
    assert.equal(fileStat.mode & 0o777, 0o600, "new config file must be private (0600)");
    assert.equal(agentDirStat.mode & 0o777, 0o700, "new agent directory must be private (0700)");
  }
  // A pre-existing .pi (Pi's own directory) keeps its mode: initialization
  // only creates missing levels and never re-chmods existing ones. This
  // before/after comparison of the same host-reported bits holds natively
  // on both platforms.
  assert.equal((await stat(join(fixture.home, ".pi"))).mode & 0o777, preExistingPiMode);
  // Unrelated Pi contents must be preserved untouched.
  assert.equal(await readFile(piSettings, "utf8"), '{"pi":"owns this"}\n');

  const generated = JSON.parse(await readFile(fixture.defaultConfigPath, "utf8")) as unknown;
  assert.deepEqual(generated, zeroModelDefaultConfig);
  assert.equal(await pathExists(fixture.fallbackConfigPath), false,
    "first launch must not create the compatibility fallback config");
  assert.equal(await pathExists(fixture.removedConfigPath), false,
    "first launch must not create the removed ~/.config/pi/review-gate.json location");
  await assertNoTempLitter(fixture.agentDir);
});

test("persistent launcher subsequent launch preserves an existing default config", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-second-", { warm: "all", skills: true });
  const prior = '{"enabled":true,"retainBundles":"always","reviewerTimeoutMs":123456}\n';
  await mkdir(fixture.agentDir, { recursive: true });
  await writeFile(fixture.defaultConfigPath, prior, "utf8");

  const result = await runLauncher([], launcherEnv(fixture));

  assert.doesNotMatch(result.stderr, /created default zero-model config/);
  assert.equal(await capturedConfigPath(fixture), fixture.defaultConfigPath);
  assert.equal(await readFile(fixture.defaultConfigPath, "utf8"), prior, "existing config must not be rewritten");
  const entries = (await readdir(fixture.agentDir))
    .filter((name) => name !== ".pi-review-gate" && name !== "session-host");
  assert.deepEqual(entries, ["review-gate.json"]);
});

test("persistent launcher keeps fallback discovery and does not initialize when a fallback exists", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-fallback-keep-", { warm: "all", skills: true });
  const prior = '{"enabled":true,"marker":"fallback"}\n';
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, prior, "utf8");

  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(await capturedConfigPath(fixture), fixture.fallbackConfigPath);
  assert.equal(await readFile(fixture.fallbackConfigPath, "utf8"), prior);
  assert.equal(
    await pathExists(fixture.defaultConfigPath),
    false,
    "a present fallback config must not trigger default initialization",
  );
});

test("persistent launcher prefers the default config over the compatibility fallback", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-precedence-", { warm: "all", skills: true });
  await mkdir(fixture.agentDir, { recursive: true });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.defaultConfigPath, '{"enabled":true,"marker":"default"}\n', "utf8");
  await writeFile(fixture.fallbackConfigPath, '{"enabled":true,"marker":"fallback"}\n', "utf8");

  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(await capturedConfigPath(fixture), fixture.defaultConfigPath);
});

test("the removed ~/.config/pi/review-gate.json location is never discovered or initialized", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-removed-", { warm: "all", skills: true });
  // Negative coverage only: a config left behind by a pre-#94 installation
  // must be ignored (no positive support remains), with no migration.
  const prior = '{"enabled":true,"marker":"removed"}\n';
  await writeRemovedConfig(fixture, prior);

  const result = await runLauncher([], launcherEnv(fixture));

  // Neither candidate exists, so the launcher initializes the Pi-agent
  // default instead of falling back to the removed location.
  assert.match(result.stderr, /created default zero-model config at/);
  assert.equal(await capturedConfigPath(fixture), fixture.defaultConfigPath);
  assert.deepEqual(JSON.parse(await readFile(fixture.defaultConfigPath, "utf8")), zeroModelDefaultConfig);
  assert.equal(await readFile(fixture.removedConfigPath, "utf8"), prior,
    "the removed location's file must be left untouched");
  assert.equal(await pathExists(fixture.fallbackConfigPath), false,
    "the compatibility fallback must not be created either");
});

test("persistent launcher honors PI_CODING_AGENT_DIR with native tilde semantics", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-agentdir-");
  const agentDir = join(fixture.home, "custom agent dir");
  const overrideConfigPath = join(agentDir, "review-gate.json");

  // On win32 the fixture's pi.cmd recorder already captures agentdir-env
  // with identical bytes; POSIX keeps the bash mock.
  if (!isWindows) {
    const piPath = join(fixture.bin, "pi");
    await writeFile(piPath, [
      "#!/usr/bin/env bash",
      "printf '%s' \"${PI_REVIEW_GATE_CONFIG:-unset}\" > \"$CAPTURE_DIR/config-env\"",
      "printf '%s' \"${PI_CODING_AGENT_DIR:-unset}\" > \"$CAPTURE_DIR/agentdir-env\"",
    ].join("\n"), "utf8");
    await chmod(piPath, 0o755);
  }

  const result = await runLauncher([], launcherEnv(fixture, { PI_CODING_AGENT_DIR: "~/custom agent dir" }));

  assert.equal(await readFile(join(fixture.capture, "agentdir-env"), "utf8"), "~/custom agent dir",
    "PI_CODING_AGENT_DIR must pass through to pi untouched");
  assert.equal(await capturedConfigPath(fixture), overrideConfigPath);
  assert.match(result.stdout, new RegExp(escapeRegExp(overrideConfigPath)));
  if (isWindows) {
    // The tilde expansion, initialization, and capture above all ran the
    // genuine production path; pin the actual host-reported 0666 for the
    // freshly created override paths and keep the real 0700/0600 request
    // evidence (host bits only, not ACL privacy).
    await assertWindowsHostMode(agentDir, "created PI_CODING_AGENT_DIR override directory");
    await assertWindowsHostMode(overrideConfigPath, "override config file");
    await assertLauncherRequestsPrivateModes();
  } else {
    assert.equal((await stat(agentDir)).mode & 0o777, 0o700);
    assert.equal((await stat(overrideConfigPath)).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(await readFile(overrideConfigPath, "utf8")), zeroModelDefaultConfig);
  // The default location under $HOME must stay untouched.
  assert.equal(await pathExists(join(fixture.home, ".pi")), false);
  await assertNoTempLitter(agentDir);
});

test("persistent launcher never replaces a malformed existing config", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-malformed-", { warm: "all", skills: true });
  const malformed = "{not json";
  await mkdir(fixture.agentDir, { recursive: true });
  await writeFile(fixture.defaultConfigPath, malformed, "utf8");

  // The launcher does not parse the config; it must still hand the malformed
  // file through untouched so the extension reports its own config error.
  const result = await runLauncher([], launcherEnv(fixture));

  assert.equal(await capturedConfigPath(fixture), fixture.defaultConfigPath);
  assert.equal(await readFile(fixture.defaultConfigPath, "utf8"), malformed, "malformed config must be preserved");
});

test("first-launch default config validates under normalization with zero reviewers and workers", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-zero-model-", { warm: "all", skills: true });
  await runLauncher([], launcherEnv(fixture));

  const raw = await readFile(fixture.defaultConfigPath, "utf8");
  const normalized = normalizeConfig(JSON.parse(raw) as unknown);
  assert.equal(normalized.enabled, true);

  // Explicitly empty selections: nothing resolves, so no model is invoked and
  // no provider or credential is requested until the user configures one.
  const resolution = resolveReviewers(normalized);
  assert.deepEqual(resolution.reviewers, []);
  assert.deepEqual(resolution.unknownIds, []);
  assert.equal(automaticReviewEnabled(normalized), false);
  assert.deepEqual(resolvedWorkerResources(normalized), []);
  assert.deepEqual(resolvedWorkerRoute(normalized, "execute"), []);
  assert.deepEqual(resolvedWorkerRoute(normalized, "research"), []);
  assert.deepEqual(externalAgentCatalog(normalized), []);

  // The actual loader entry point used at extension startup accepts the file.
  const loaded = loadConfig({ PI_REVIEW_GATE_CONFIG: fixture.defaultConfigPath });
  assert.equal(loaded.path, fixture.defaultConfigPath);
  assert.equal(loaded.config.enabled, true);
  assert.equal(automaticReviewEnabled(loaded.config), false);
});

test("first-launch default config stays usable for settings persistence", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-settings-", { warm: "all", skills: true });
  await runLauncher([], launcherEnv(fixture));

  // /review-settings writes through the same atomic update path; the
  // zero-model file must round-trip without gaining any model selection.
  const saved = await persistSubtasksViewPreference(fixture.defaultConfigPath, true);
  assert.equal(saved.ui?.subtasksViewExpanded, true);
  assert.deepEqual(resolveReviewers(saved).reviewers, []);
  assert.deepEqual(resolvedWorkerResources(saved), []);

  const updated = JSON.parse(await readFile(fixture.defaultConfigPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(updated.review, { activeReviewers: [] });
  if (isWindows) {
    // The in-process atomic rewrite ran unchanged; pin the actual
    // host-reported 0666 (host bits only, not ACL privacy) and keep the
    // real request evidence: persistence derives its target mode from the
    // existing file and falls back to 0600 for a group/world-accessible
    // mode, which every 0666-reporting win32 file is.
    await assertWindowsHostMode(fixture.defaultConfigPath, "settings-rewritten config");
    await assertSettingsPersistenceRequestsPrivateMode();
  } else {
    assert.equal((await stat(fixture.defaultConfigPath)).mode & 0o777, 0o600,
      "settings persistence must keep the private file mode");
  }
});

test("persistent launcher fails closed when the agent directory is not writable", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-perm-");
  await mkdir(fixture.agentDir, { recursive: true });
  // POSIX denies writes with the original 0500 chmod. On win32 chmod
  // carries no write semantics (a 0500 directory stays writable), so the
  // refusal is kept genuine the same way the two existing honest-refusal
  // cases prove theirs: one non-inheriting deny-write (WD) ACE for the
  // current numeric SID on exactly this one freshly created, owned, empty
  // agent directory, applied and always removed through the shared
  // tests/helpers/windows-fixture-deny.ts operations. No grant, no machine
  // change, no widened denial; both platforms must produce the identical
  // exit, temporary-file diagnostic, and no-litter outcome.
  const denySid = isWindows ? currentNumericSid() : undefined;
  if (denySid !== undefined) {
    applyDirectoryWriteDeny(fixture.agentDir, denySid);
  } else {
    await chmod(fixture.agentDir, 0o500);
  }

  try {
    await assert.rejects(
      runLauncher([], launcherEnv(fixture)),
      (error: unknown) => {
        assert.ok(isExecError(error));
        assert.equal(error.code, 2);
        assert.match(error.stderr, /could not create a temporary file/);
        return true;
      },
    );
    const entries = (await readdir(fixture.agentDir))
      .filter((name) => name !== ".pi-review-gate" && name !== "session-host");
    assert.deepEqual(entries, [], "no partial config or temp file may be left behind");
  } finally {
    if (denySid !== undefined) {
      removeDirectoryWriteDeny(fixture.agentDir, denySid);
    } else {
      await chmod(fixture.agentDir, 0o755);
    }
  }
});

test("persistent launcher fails closed over an existing invalid path at the default location", async () => {
  // A directory where the config file belongs.
  const fixture = await makeLauncherFixture("pi-review-launcher-nonreg-");
  await mkdir(fixture.defaultConfigPath, { recursive: true });
  await assert.rejects(
    runLauncher([], launcherEnv(fixture)),
    (error: unknown) => {
      assert.ok(isExecError(error));
      assert.equal(error.code, 2);
      assert.match(error.stderr, /exists but is not a regular file/);
      return true;
    },
  );
  assert.ok((await stat(fixture.defaultConfigPath)).isDirectory(), "the non-regular path must not be removed");

  // A plain file where the .pi directory belongs.
  const blocked = await makeLauncherFixture("pi-review-launcher-dotpi-");
  await writeFile(join(blocked.home, ".pi"), "not a directory\n", "utf8");
  await assert.rejects(
    runLauncher([], launcherEnv(blocked)),
    (error: unknown) => {
      assert.ok(isExecError(error));
      assert.equal(error.code, 2);
      assert.match(error.stderr, /exists but is not a directory/);
      return true;
    },
  );
});

test("first launch creates private paths even under a permissive umask", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-umask-");
  // With umask 0, naively created directories would be world-writable; every
  // directory the launcher creates (config levels and the shared application
  // state) must be private from the instant of creation.
  if (isWindows) {
    // Native Windows path for this first-launch creation-mask contract. Git
    // Bash cannot give the production Node helper a POSIX umask, so the
    // genuine helper runs exactly as runLauncher runs it (process.execPath
    // plus scripts/pi-review-gate-launcher.cjs, shell-free) with one added
    // --require preload bound to that single child process. The preload pins
    // the helper child's file creation mask to 0 and records the mask that
    // child itself observed beforehand; on Windows the default observed mask
    // is 0 and only the owner read/write bits of a mask can be set (group and
    // other bits are dropped), so the recorded zeros are the helper child's
    // real observed values, not a POSIX access guarantee.
    const preload = join(fixture.root, "windows-umask-preload.cjs");
    await writeFile(preload, [
      "\"use strict\";",
      "const fs = require(\"node:fs\");",
      "const path = require(\"node:path\");",
      "const observed = process.umask(0);",
      "fs.writeFileSync(",
      "  path.join(process.env.CAPTURE_DIR, \"child-umask.json\"),",
      "  JSON.stringify({ observed, effective: process.umask() }),",
      ");",
    ].join("\n"), "utf8");
    await execFileAsync(process.execPath, ["--require", preload, launcherHelperPath], { env: launcherEnv(fixture) });

    const maskEvidence = JSON.parse(await readFile(join(fixture.capture, "child-umask.json"), "utf8")) as {
      observed: number;
      effective: number;
    };
    assert.equal(maskEvidence.observed, 0,
      "the launcher helper child observes the win32 default file creation mask 0 before the preload pins it");
    assert.equal(maskEvidence.effective, 0,
      "the scoped child-only preload pins the launcher helper child's file creation mask to 0");

    // All four created directories and the config exist and report the actual
    // win32 host bits — the same 0666 pins the adjacent first-launch and
    // existing-directory cases keep. These bits mirror only the read-only
    // attribute; they are host behavior, explicitly not Windows ACL privacy
    // evidence.
    const sharedStateDir = join(fixture.agentDir, ".pi-review-gate");
    const applicationDir = join(sharedStateDir, "application");
    assert.ok((await stat(join(fixture.home, ".pi"))).isDirectory());
    await assertWindowsHostMode(join(fixture.home, ".pi"), "newly created .pi");
    assert.ok((await stat(fixture.agentDir)).isDirectory());
    await assertWindowsHostMode(fixture.agentDir, "newly created agent directory");
    assert.ok((await stat(sharedStateDir)).isDirectory());
    await assertWindowsHostMode(sharedStateDir, "shared state directory");
    assert.ok((await stat(applicationDir)).isDirectory());
    await assertWindowsHostMode(applicationDir, "application state directory");
    assert.ok((await stat(fixture.defaultConfigPath)).isFile());
    await assertWindowsHostMode(fixture.defaultConfigPath, "new config file");

    // Real creation-request evidence for everything the permissive-mask run
    // created: the launcher helper's unchanged 0700 mkdir, exclusive 0600
    // temp create, and 0600 chmod, plus the shared prepare-application.cjs
    // recursive 0700 request that creates the .pi-review-gate state root
    // together with its application level. The ACL layer ignores these POSIX
    // mode arguments; the requests are the contract, still not ACL proof.
    await assertLauncherRequestsPrivateModes();
    await assertSharedStateRequestsPrivateMode();
  } else {
    await runLauncherWithUmask("0", [], launcherEnv(fixture));

    assert.equal((await stat(join(fixture.home, ".pi"))).mode & 0o777, 0o700,
      "newly created .pi must be private despite umask 0");
    assert.equal((await stat(fixture.agentDir)).mode & 0o777, 0o700,
      "newly created agent directory must be private despite umask 0");
    assert.equal((await stat(join(fixture.agentDir, ".pi-review-gate"))).mode & 0o777, 0o700,
      "the shared state directory must be private despite umask 0");
    assert.equal((await stat(join(fixture.agentDir, ".pi-review-gate", "application"))).mode & 0o777, 0o700);
    assert.equal((await stat(fixture.defaultConfigPath)).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(await readFile(fixture.defaultConfigPath, "utf8")), zeroModelDefaultConfig);
});

test("config initialization preserves directories created by another process", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-dirmode-");
  // A directory created by another process (as Pi itself would) keeps its
  // permissions: initialization only creates what is missing and never chmods a
  // level it did not create.
  await mkdir(fixture.agentDir, { recursive: true });
  await chmod(join(fixture.home, ".pi"), 0o755);
  await chmod(fixture.agentDir, 0o755);
  const piModeBefore = (await stat(join(fixture.home, ".pi"))).mode & 0o777;
  const agentModeBefore = (await stat(fixture.agentDir)).mode & 0o777;

  await runLauncher([], launcherEnv(fixture));

  if (isWindows) {
    // The 0755 chmods above are win32 no-ops (ACLs ignore POSIX mode bits),
    // so the portable invariant is the before/after comparison of the same
    // host-reported bits on these existing paths, plus the actual
    // host-reported writable mode 0666 and the launcher's real
    // 0700/0600/0600 creation requests. Host behavior, not ACL privacy.
    assert.equal(piModeBefore, 0o666, "win32 reports 0666 for a freshly created writable directory");
    assert.equal(agentModeBefore, 0o666, "win32 reports 0666 for a freshly created writable directory");
    assert.equal((await stat(join(fixture.home, ".pi"))).mode & 0o777, piModeBefore,
      "a .pi directory created by another process must keep its host-reported mode");
    assert.equal((await stat(fixture.agentDir)).mode & 0o777, agentModeBefore,
      "an agent directory created by another process must not be chmodded by initialization");
    await assertWindowsHostMode(fixture.defaultConfigPath, "new config file");
    await assertLauncherRequestsPrivateModes();
  } else {
    assert.equal((await stat(join(fixture.home, ".pi"))).mode & 0o777, 0o755,
      "a .pi directory created by another process (as Pi would have) must keep its permissions");
    assert.equal((await stat(fixture.agentDir)).mode & 0o777, 0o755,
      "an agent directory created by another process must not be chmodded by initialization");
    assert.equal((await stat(fixture.defaultConfigPath)).mode & 0o777, 0o600);
  }
  assert.deepEqual(JSON.parse(await readFile(fixture.defaultConfigPath, "utf8")), zeroModelDefaultConfig);
});

test("a directory at a shipped-skill destination fails closed before pi starts", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-skill-dir-", { warm: "all" });
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, "{}\n", "utf8");
  const blocked = join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "SKILL.md");
  await mkdir(blocked, { recursive: true });

  await assert.rejects(
    runLauncher([], launcherEnv(fixture)),
    (error: unknown) => {
      assert.ok(isExecError(error));
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /pi-review-gate-orchestrator/u);
      return true;
    },
  );
  assert.ok((await stat(blocked)).isDirectory(), "the racing directory must not be removed");
  assert.deepEqual(await readdir(blocked), [], "no file may be published into the directory");
  assert.equal(
    await readFile(join(fixture.capture, "config-env"), "utf8").then(() => true, () => false),
    false,
    "the launcher must not start pi when skill provisioning fails",
  );
});

// ---------------------------------------------------------------------------
// scripts/ensure-ddgs.sh provisioning contracts (the POSIX launcher mechanism):
// one full isolated validation pair on a warm launch, the same full validation
// after a repair, and fail-closed behavior at every failure point.
// ---------------------------------------------------------------------------

/**
 * Scenario for the recording stub venv interpreter used to drive
 * scripts/ensure-ddgs.sh. "invalid until repaired" scenarios become valid only
 * after the stub itself served the pinned pip install, so a successful launch
 * proves the script revalidated the repaired environment instead of trusting
 * the install.
 */
type EnsureDdgsScenario = "valid" | "version-fail-first" | "post-repair-pip-invalid" | "install-fails";

function ddgsValidationStub(scenario: EnsureDdgsScenario): string {
  const repaired = '[[ -f "$CAPTURE_DIR/ddgs-installed" ]]';
  const versionCheck: Record<EnsureDdgsScenario, string[]> = {
    valid: ["exit 0"],
    "version-fail-first": [`${repaired} && exit 0`, "exit 1"],
    "post-repair-pip-invalid": [`${repaired} && exit 0`, "exit 1"],
    "install-fails": ["exit 1"],
  };
  const pipCheck: Record<EnsureDdgsScenario, string[]> = {
    valid: ["exit 0"],
    "version-fail-first": ["exit 0"],
    "post-repair-pip-invalid": ["exit 1"],
    "install-fails": ["exit 0"],
  };
  return [
    "#!/usr/bin/env bash",
    "{ printf 'CALL\\t'; printf '%s\\t' \"$@\"; printf '\\n'; } >> \"$CAPTURE_DIR/python-calls\"",
    'if [[ "$1" == "-I" && "$2" == "-c" ]]; then',
    ...versionCheck[scenario].map((line) => `  ${line}`),
    'elif [[ "$1" == "-I" && "$2" == "-m" && "$3" == "pip" && "$4" == "install" ]]; then',
    '  : > "$CAPTURE_DIR/ddgs-installed"',
    `  exit ${scenario === "install-fails" ? 7 : 0}`,
    'elif [[ "$1" == "-I" && "$2" == "-m" && "$3" == "pip" && "$4" == "check" ]]; then',
    ...pipCheck[scenario].map((line) => `  ${line}`),
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

/** Classify one recorded Python invocation by the DDGS step it represents. */
function ensureDdgsCallKind(args: string[]): "version" | "pip-check" | "install" | "other" {
  if (args[0] !== "-I") return "other";
  if (args[1] === "-c" && args[2]?.includes("import ddgs")) return "version";
  if (args[1] === "-m" && args[2] === "pip" && args[3] === "check") return "pip-check";
  if (args[1] === "-m" && args[2] === "pip" && args[3] === "install") return "install";
  return "other";
}

interface EnsureDdgsCall {
  args: string[];
  kind: ReturnType<typeof ensureDdgsCallKind>;
}

interface EnsureDdgsFixture {
  root: string;
  home: string;
  capture: string;
  venv: string;
}

async function makeEnsureDdgsFixture(prefix: string, scenario: EnsureDdgsScenario): Promise<EnsureDdgsFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "home");
  const capture = join(root, "capture");
  const venv = join(root, "ddgs");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(capture, { recursive: true }),
    mkdir(join(venv, "bin"), { recursive: true }),
  ]);
  const ddgsPython = join(venv, "bin", "python");
  await writeFile(ddgsPython, ddgsValidationStub(scenario), "utf8");
  await chmod(ddgsPython, 0o755);
  return { root, home, capture, venv };
}

async function runEnsureDdgs(fixture: EnsureDdgsFixture, cwd?: string) {
  return execFileAsync("bash", [resolve("scripts/ensure-ddgs.sh")], {
    env: { ...process.env, HOME: fixture.home, CAPTURE_DIR: fixture.capture, PI_REVIEW_GATE_DDGS_VENV: fixture.venv },
    ...(cwd ? { cwd } : {}),
  }).then(
    (result) => ({ status: 0, stdout: result.stdout, stderr: result.stderr }),
    (error: Error & { code?: number | string; stdout?: string; stderr?: string }) => ({
      status: typeof error.code === "number" ? error.code : -1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    }),
  );
}

async function recordedEnsureDdgsCalls(fixture: EnsureDdgsFixture): Promise<EnsureDdgsCall[]> {
  const raw = await readFile(join(fixture.capture, "python-calls"), "utf8");
  return raw.split("\n").filter(Boolean).map((line) => {
    const args = line.split("\t").slice(1);
    return { args, kind: ensureDdgsCallKind(args) };
  });
}

function ensureDdgsKinds(calls: EnsureDdgsCall[]): string[] {
  return calls.map((call) => call.kind);
}

function assertIsolatedEnsureDdgsCalls(calls: EnsureDdgsCall[]): void {
  for (const call of calls) {
    // Isolated mode must come first: the launcher's working directory may be an
    // untrusted reviewed repository, so cwd must not be on sys.path.
    assert.equal(call.args[0], "-I", `Python invocation not in isolated mode: ${call.args.join(" ")}`);
  }
}

async function pinnedDdgsVersion(): Promise<string> {
  const script = await readFile(resolve("scripts/ensure-ddgs.sh"), "utf8");
  const match = /^DDGS_VERSION="([^"]+)"/m.exec(script);
  assert.ok(match, "scripts/ensure-ddgs.sh must declare a quoted DDGS_VERSION pin");
  return match[1];
}

test("ensure-ddgs validates a warm environment exactly once and installs nothing", async () => {
  const fixture = await makeEnsureDdgsFixture("pi-review-ddgs-warm-", "valid");

  const result = await runEnsureDdgs(fixture);

  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /creating DDGS|installing DDGS/,
    "a warm environment must be neither created nor reinstalled");
  const calls = await recordedEnsureDdgsCalls(fixture);
  // The full isolated validation runs once: the pinned version import then the
  // dependency check. The former duplicate second pair is gone, and this exact
  // count is the contract rather than incidental output.
  assert.deepEqual(ensureDdgsKinds(calls), ["version", "pip-check"],
    "a warm launch must run exactly one version import and one pip check");
  assertIsolatedEnsureDdgsCalls(calls);
});

test("ensure-ddgs repairs an invalid environment and revalidates the full contract", async () => {
  const fixture = await makeEnsureDdgsFixture("pi-review-ddgs-provision-", "version-fail-first");
  const version = await pinnedDdgsVersion();

  const result = await runEnsureDdgs(fixture);

  assert.equal(result.status, 0, `repair must be accepted only after revalidation: ${result.stderr}`);
  assert.match(result.stderr, /installing DDGS/);
  const calls = await recordedEnsureDdgsCalls(fixture);
  assert.deepEqual(ensureDdgsKinds(calls), ["version", "install", "version", "pip-check"],
    `repair must revalidate the full contract once: ${JSON.stringify(ensureDdgsKinds(calls))}`);
  const install = calls.find((call) => call.kind === "install");
  assert.ok(install, "expected a pip install invocation");
  assert.ok(install.args.includes(`ddgs==${version}`), "the pinned ddgs version must be installed");
  for (const flag of ["--only-binary=:all:", "--no-cache-dir", "--no-input", "--disable-pip-version-check"]) {
    assert.ok(install.args.includes(flag), `the pinned resolver flags must be unchanged: missing ${flag}`);
  }
  assert.ok(install.args.includes("--upgrade"), "repair must upgrade the selected dependency graph");
  assert.equal(install.args[install.args.indexOf("--upgrade-strategy") + 1], "eager",
    "repair must eagerly resolve compatible transitive upgrades");
  assertIsolatedEnsureDdgsCalls(calls);
});

test("ensure-ddgs refuses when a repair leaves the dependency graph inconsistent", async () => {
  const fixture = await makeEnsureDdgsFixture("pi-review-ddgs-refuse-graph-", "post-repair-pip-invalid");

  const result = await runEnsureDdgs(fixture);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /is unavailable or has inconsistent dependencies; refusing to continue/);
  const calls = await recordedEnsureDdgsCalls(fixture);
  // A successful install is never acceptance on its own: the post-repair pip
  // check still fails, so the script must refuse.
  assert.deepEqual(ensureDdgsKinds(calls), ["version", "install", "version", "pip-check"],
    `a failed post-repair pip check must refuse: ${JSON.stringify(ensureDdgsKinds(calls))}`);
  assertIsolatedEnsureDdgsCalls(calls);
});

test("ensure-ddgs propagates a failing pinned install without accepting the environment", async () => {
  const fixture = await makeEnsureDdgsFixture("pi-review-ddgs-install-fail-", "install-fails");

  const result = await runEnsureDdgs(fixture);

  // set -e parity: the install's own status propagates and no post-repair
  // validation or refusal message is fabricated for it.
  assert.equal(result.status, 7, "the install's own exit status must propagate");
  assert.match(result.stderr, /installing DDGS/);
  assert.doesNotMatch(result.stderr, /refusing to continue/);
  const calls = await recordedEnsureDdgsCalls(fixture);
  assert.deepEqual(ensureDdgsKinds(calls), ["version", "install"],
    `a failed install must never be accepted: ${JSON.stringify(ensureDdgsKinds(calls))}`);
  assertIsolatedEnsureDdgsCalls(calls);
});

/**
 * Build a genuinely usable venv with a hand-written pinned DDGS distribution,
 * so the isolated-mode shadow guard below runs real Python without any
 * package-index access. The stand-in distribution is only metadata plus an
 * empty module: `pip check` has nothing to report, and the version check reads
 * the metadata version exactly as it does for the real wheel.
 */
async function syntheticDdgsVenv(root: string): Promise<string> {
  const version = await pinnedDdgsVersion();
  const venv = join(root, "real venv");
  const created = spawnSync("python3", ["-I", "-m", "venv", venv], { encoding: "utf8" });
  assert.equal(created.status, 0, `python3 -I -m venv must work: ${created.stderr}`);
  const python = join(venv, "bin", "python");
  const purelib = spawnSync(python, ["-I", "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], {
    encoding: "utf8",
  });
  assert.equal(purelib.status, 0, `the venv site-packages must resolve: ${purelib.stderr}`);
  const sitePackages = purelib.stdout.trim();
  await mkdir(join(sitePackages, "ddgs"), { recursive: true });
  await writeFile(join(sitePackages, "ddgs", "__init__.py"), `__version__ = "${version}"\n`, "utf8");
  await mkdir(join(sitePackages, `ddgs-${version}.dist-info`), { recursive: true });
  await writeFile(
    join(sitePackages, `ddgs-${version}.dist-info`, "METADATA"),
    `Metadata-Version: 2.1\nName: ddgs\nVersion: ${version}\n`,
    "utf8",
  );
  return venv;
}

/**
 * This guard needs a Python that can build a *pip-capable* venv: `python3 -m
 * venv` requires both the `venv` module and `ensurepip` (Debian/Ubuntu package
 * python3-venv ships the latter separately), and the guard's `pip check` needs
 * the pip that ensurepip installs. The probe itself runs in isolated, no-bytecode
 * mode so a read-only capability check never writes into an interpreter tree.
 * Python provisioning is an optional local prerequisite, so a Python without
 * that capability skips the guard instead of failing the suite.
 */
function python3CanBuildVenv(): boolean {
  const probe = spawnSync("python3", ["-B", "-I", "-c", "import sys, ensurepip, venv"], { stdio: "ignore" });
  return !probe.error && probe.status === 0;
}

test("ensure-ddgs keeps validation isolated from working-directory shadow modules", {
  skip: python3CanBuildVenv()
    ? false
    : "python3 with the venv and ensurepip modules is required for a real isolated-mode shadow-module guard",
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-ddgs-shadow-"));
  const home = join(root, "home");
  const capture = join(root, "capture");
  const untrusted = join(root, "untrusted reviewed checkout");
  const ddgsShadowMarker = join(root, "ddgs-shadow-ran");
  const pipShadowMarker = join(root, "pip-shadow-ran");
  const venv = await syntheticDdgsVenv(root);
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(capture, { recursive: true }),
    mkdir(untrusted, { recursive: true }),
  ]);
  // Modules that would execute on import from the working directory. A reviewed
  // repository is untrusted input, so neither validation may reach them.
  const shadow = (marker: string) => `import pathlib\npathlib.Path(${JSON.stringify(marker)}).touch()\n`;
  await writeFile(join(untrusted, "ddgs.py"), shadow(ddgsShadowMarker), "utf8");
  await writeFile(join(untrusted, "pip.py"), shadow(pipShadowMarker), "utf8");
  const fixture: EnsureDdgsFixture = { root, home, capture, venv };

  const result = await runEnsureDdgs(fixture, untrusted);

  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /creating DDGS|installing DDGS/,
    "the synthetic warm venv must validate without provisioning");
  assert.equal(await pathExists(join(capture, "python-calls")), false,
    "real Python drives this guard, so the recording stub must not be involved");
  assert.equal(await pathExists(ddgsShadowMarker), false,
    "the pinned version import must not import a reviewed repository's ddgs shadow module");
  assert.equal(await pathExists(pipShadowMarker), false,
    "the pip check must not resolve a reviewed repository's pip shadow module");

  // Negative control: the same shadows do execute without isolated mode, so the
  // assertions above are meaningful rather than vacuous.
  const control = spawnSync(join(venv, "bin", "python"), ["-c", "import ddgs"], { cwd: untrusted, encoding: "utf8" });
  assert.equal(control.status, 0, `the non-isolated control must import the shadow: ${control.stderr}`);
  assert.equal(await pathExists(ddgsShadowMarker), true,
    "the shadow module must execute when the interpreter is not isolated");
});

test("persistent launcher fails closed over an invalid default config even when the fallback is valid", async () => {
  const fixture = await makeLauncherFixture("pi-review-launcher-invalid-primary-", { warm: "all", skills: true });
  // A directory where the default config belongs must never be bypassed in
  // favor of the lower-priority compatibility fallback.
  await mkdir(fixture.defaultConfigPath, { recursive: true });
  const prior = '{"enabled":true,"marker":"fallback"}\n';
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, prior, "utf8");

  await assert.rejects(
    runLauncher([], launcherEnv(fixture)),
    (error: unknown) => {
      assert.ok(isExecError(error));
      assert.equal(error.code, 2);
      assert.match(error.stderr, /exists but is not a regular file/);
      assert.match(error.stderr, new RegExp(escapeRegExp(fixture.defaultConfigPath)));
      return true;
    },
  );
  assert.equal(
    await readFile(join(fixture.capture, "config-env"), "utf8").then(() => true, () => false),
    false,
    "the launcher must not start pi over an invalid candidate",
  );
  assert.equal(await readFile(fixture.fallbackConfigPath, "utf8"), prior,
    "the fallback must not be used or rewritten");
  assert.ok((await stat(fixture.defaultConfigPath)).isDirectory(), "the invalid path must not be removed");
});

test("persistent launcher fails closed over a dangling default config symlink even when the fallback is valid", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const fixture = await makeLauncherFixture("pi-review-launcher-dangling-primary-");
  await mkdir(fixture.agentDir, { recursive: true });
  await symlink("/nonexistent/review-gate-target", fixture.defaultConfigPath);
  const prior = '{"enabled":true,"marker":"fallback"}\n';
  await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
  await writeFile(fixture.fallbackConfigPath, prior, "utf8");

  await assert.rejects(
    runLauncher([], launcherEnv(fixture)),
    (error: unknown) => {
      assert.ok(isExecError(error));
      assert.equal(error.code, 2);
      assert.match(error.stderr, /exists but is not a regular file/);
      return true;
    },
  );
  assert.equal(
    await readFile(join(fixture.capture, "config-env"), "utf8").then(() => true, () => false),
    false,
    "a dangling higher-priority candidate must not be bypassed",
  );
});

test("persistent launcher fails closed over an invalid fallback and never initializes a competing default", async (t) => {
  // The default is absent; the compatibility fallback exists but is not a
  // usable regular file. Initialization at the default location would silently
  // create a competing default and must be refused.
  for (const kind of ["directory", "dangling-symlink"] as const) {
    // The directory case has already been asserted when the link is probed.
    if (kind === "dangling-symlink" && !canCreateTestSymlink(t, "file")) continue;
    const fixture = await makeLauncherFixture(`pi-review-launcher-invalid-fallback-${kind}-`);
    if (kind === "directory") {
      await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
      await mkdir(fixture.fallbackConfigPath, { recursive: true });
    } else {
      await mkdir(join(fixture.fallbackConfigPath, ".."), { recursive: true });
      await symlink("/nonexistent/config-target", fixture.fallbackConfigPath);
    }

    await assert.rejects(
      runLauncher([], launcherEnv(fixture)),
      (error: unknown) => {
        assert.ok(isExecError(error));
        assert.equal(error.code, 2);
        assert.match(error.stderr, /exists but is not a regular file/);
        assert.match(error.stderr, new RegExp(escapeRegExp(fixture.fallbackConfigPath)));
        return true;
      },
    );
    assert.equal(
      await pathExists(fixture.agentDir),
      false,
      "initialization must not create a competing default beside an invalid fallback",
    );
    assert.equal(
      await readFile(join(fixture.capture, "config-env"), "utf8").then(() => true, () => false),
      false,
      "the launcher must not start pi over an invalid fallback",
    );
  }
});

const POSIX_BIN_ONLY = process.platform === "win32"
  ? "npm creates POSIX bin symlinks only on macOS/Linux."
  : false;

type BinLinkKind = "relative" | "absolute" | "chain";

interface InstalledBinFixture {
  root: string;
  consumer: string;
  packageRoot: string;
  binPath: string;
  linkDir: string;
  wrapperPath: string;
  home: string;
  capture: string;
  pathBin: string;
  ddgsVenv: string;
  ddgsPython: string;
}

interface InstalledBinOptions {
  /** Make `node_modules/.bin` itself a symlink to a real bin directory. */
  symlinkedBinDir?: boolean;
}

/**
 * A genuine installed consumer layout: `consumer/node_modules/pi-review-gate`
 * holds the packaged tree (compiled `dist`, shipped scripts and skills, no
 * TypeScript sources) and `consumer/node_modules/.bin/pi-review-gate` is the
 * symlink npm creates for a public POSIX bin. The wrapper and every shared
 * helper are byte-for-byte production files; only `pi` and the DDGS interpreter
 * are recording stand-ins. Decoy helpers sit exactly where a logical
 * `dirname`/`..` root lookup would find them, so an ancestor fallback is visible.
 *
 * With `symlinkedBinDir`, the shim directory is a symlink and the package lives
 * under a `lib/` tree, so `bin/..` has two different meanings: physical (the
 * real package) and logically normalized (the decoy tree).
 */
async function makeInstalledBinFixture(
  prefix: string,
  link: BinLinkKind,
  options: InstalledBinOptions = {},
): Promise<InstalledBinFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const consumer = join(root, "consumer");
  const packageParent = options.symlinkedBinDir
    ? join(consumer, "lib", "node_modules")
    : join(consumer, "node_modules");
  const packageRoot = join(packageParent, "pi-review-gate");
  const scripts = join(packageRoot, "scripts");
  // The public entry point is always consumer/node_modules/.bin/<bin>; only
  // the directory that physically holds the link changes.
  const shimDir = join(consumer, "node_modules", ".bin");
  const linkDir = options.symlinkedBinDir ? join(consumer, "real-bin") : shimDir;
  const home = join(root, "home");
  const capture = join(root, "capture");
  const pathBin = join(root, "path-bin");
  const ddgsVenv = join(root, "ddgs");
  // Decoys exactly at the root a LOGICAL `dirname`/`..` lookup would select.
  const decoyScripts = options.symlinkedBinDir
    ? join(consumer, "node_modules", "lib", "node_modules", "pi-review-gate", "scripts")
    : join(consumer, "node_modules", "scripts");
  await Promise.all([
    mkdir(scripts, { recursive: true }),
    mkdir(join(consumer, "node_modules"), { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(capture, { recursive: true }),
    mkdir(pathBin, { recursive: true }),
    mkdir(join(ddgsVenv, "bin"), { recursive: true }),
    mkdir(decoyScripts, { recursive: true }),
  ]);
  if (options.symlinkedBinDir) {
    await mkdir(linkDir, { recursive: true });
    await symlink(join("..", "real-bin"), shimDir);
  } else {
    await mkdir(linkDir, { recursive: true });
  }
  for (const name of [
    "pi-review-gate.sh",
    "pi-review-gate-launcher.cjs",
    "prepare-application.cjs",
    "application-input.cjs",
    "application-build.cjs",
    "managed-generations.cjs",
    "setup-process.cjs",
    "shipped-skills.cjs",
  ]) {
    await writeFile(join(scripts, name), await readFile(resolve("scripts", name)));
  }
  await chmod(join(scripts, "pi-review-gate.sh"), 0o755);
  await cp(resolve("skills"), join(packageRoot, "skills"), { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    `${JSON.stringify({ name: "pi-review-gate", version: "0.1.0" })}\n`,
    "utf8",
  );
  for (const entry of ["dist/src/index.js", "dist/src/session-host/main.js", "dist/src/web/cli.js"]) {
    const segments = entry.split("/");
    await mkdir(join(packageRoot, ...segments.slice(0, -1)), { recursive: true });
    await writeFile(join(packageRoot, ...segments), "module.exports = {};\n", "utf8");
  }

  const ddgsPython = join(ddgsVenv, "bin", "python");
  await writeFile(ddgsPython, [
    "#!/bin/bash",
    'if [[ "$1" == "-I" && "$2" == "-c" && "$4" == "9.16.1" ]]; then exit 0; fi',
    'if [[ "$1" == "-I" && "$2" == "-m" && "$3" == "pip" && "$4" == "check" ]]; then exit 0; fi',
    "exit 93",
    "",
  ].join("\n"), "utf8");
  await chmod(ddgsPython, 0o755);

  const piPath = join(pathBin, "pi");
  await writeFile(piPath, [
    "#!/usr/bin/env bash",
    ': > "$CAPTURE_DIR/args"',
    'for arg in "$@"; do printf "%s\\0" "$arg" >> "$CAPTURE_DIR/args"; done',
    'printf "%s" "${PI_REVIEW_GATE_CONFIG:-unset}" > "$CAPTURE_DIR/config-env"',
    'printf "%s" "${PI_REVIEW_GATE_DDGS_PYTHON:-unset}" > "$CAPTURE_DIR/ddgs-env"',
    'printf "%s" "${PI_REVIEW_GATE_SCHEDULER:-unset}" > "$CAPTURE_DIR/scheduler-env"',
    'printf "%s" "${PI_REVIEW_GATE_CODEMODE_DEFAULT:-unset}" > "$CAPTURE_DIR/codemode-env"',
    "exit 42",
    "",
  ].join("\n"), "utf8");
  await chmod(piPath, 0o755);

  // Decoys at the logical shim root: the pre-fix lookup.
  await writeFile(
    join(decoyScripts, "pi-review-gate-launcher.cjs"),
    `require("node:fs").writeFileSync(${JSON.stringify(join(capture, "ancestor-launcher-called"))}, "called");\n`,
    "utf8",
  );
  await writeFile(
    join(decoyScripts, "prepare-application.cjs"),
    `require("node:fs").writeFileSync(${JSON.stringify(join(capture, "ancestor-prepare-called"))}, "called");\nprocess.exit(0);\n`,
    "utf8",
  );

  const wrapperPath = join(scripts, "pi-review-gate.sh");
  const relativeTarget = options.symlinkedBinDir
    ? join("..", "lib", "node_modules", "pi-review-gate", "scripts", "pi-review-gate.sh")
    : join("..", "pi-review-gate", "scripts", "pi-review-gate.sh");
  const binPath = join(shimDir, "pi-review-gate");
  if (link === "absolute") {
    await symlink(wrapperPath, join(linkDir, "pi-review-gate"));
  } else if (link === "relative") {
    await symlink(relativeTarget, join(linkDir, "pi-review-gate"));
  } else {
    await symlink("./pi-review-gate-alias", join(linkDir, "pi-review-gate"));
    await symlink(relativeTarget, join(linkDir, "pi-review-gate-alias"));
  }
  return { root, consumer, packageRoot, binPath, linkDir, wrapperPath, home, capture, pathBin, ddgsVenv, ddgsPython };
}

function installedBinEnv(fixture: InstalledBinFixture, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "PI_REVIEW_GATE_CONFIG",
    "PI_CODING_AGENT_DIR",
    "PI_REVIEW_GATE_RUNTIME_ROLE",
    "PI_REVIEW_GATE_DISABLED",
    "PI_REVIEW_GATE_DDGS_PYTHON",
    "PI_REVIEW_GATE_SCHEDULER",
    "PI_REVIEW_GATE_CODEMODE_DEFAULT",
  ]) {
    delete env[name];
  }
  return {
    ...env,
    HOME: fixture.home,
    PATH: `${fixture.pathBin}:${process.env.PATH ?? ""}`,
    CAPTURE_DIR: fixture.capture,
    PI_REVIEW_GATE_DDGS_VENV: fixture.ddgsVenv,
    // An inherited value must never win over the launcher's own resolution.
    PI_REVIEW_GATE_CONFIG: "/inherited/wrong/config.json",
    ...overrides,
  };
}

function runInstalledEntryPoint(
  fixture: InstalledBinFixture,
  command: string,
  args: string[],
  overrides: NodeJS.ProcessEnv = {},
) {
  return spawnSync(command, args, {
    cwd: fixture.consumer,
    env: installedBinEnv(fixture, overrides),
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 256 * 1024,
  });
}

async function capturedPiArgs(fixture: InstalledBinFixture): Promise<string[]> {
  const raw = await readFile(join(fixture.capture, "args"), "utf8");
  // The fake pi writes one NUL-terminated argument per entry, so spaces and
  // empty arguments round-trip exactly.
  return raw.split("\0").slice(0, -1);
}

test("a genuine npm-style POSIX bin resolves the physical installed package root and preserves argv/exit", { skip: POSIX_BIN_ONLY }, async () => {
  for (const link of ["relative", "absolute", "chain"] as const) {
    const fixture = await makeInstalledBinFixture(`pi-review-gate-bin-${link}-`, link);
    try {
      // The public entry point is npm's symlink, never a copy of the wrapper.
      assert.equal((await lstat(fixture.binPath)).isSymbolicLink(), true, "the public bin must be a symlink");
      const args = ["--model", "two words", "", "--scheduler", "--", "-x"];
      const result = runInstalledEntryPoint(fixture, fixture.binPath, args);
      assert.ifError(result.error);
      assert.equal(result.signal, null, `the launcher must exit normally: ${result.stderr}`);
      assert.equal(result.status, 42, `the launch must preserve pi's exit status: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|Cannot find module/u,
        "the .bin launch must not fall back to the shim parent's missing helpers");

      const physicalExtension = join(await realpath(fixture.packageRoot), "dist", "src", "index.js");
      assert.match(
        result.stdout,
        new RegExp(`pi-review-gate extension: ${escapeRegExp(physicalExtension)}`),
        "the reported extension must come from the physical installed package",
      );
      assert.deepEqual(
        await capturedPiArgs(fixture),
        ["--extension", physicalExtension, "--model", "two words", "", "--", "-x"],
        "the wrapper must consume --scheduler and forward every other argument unchanged",
      );
      assert.equal(await readFile(join(fixture.capture, "config-env"), "utf8"),
        join(fixture.home, ".pi", "agent", "review-gate.json"),
        "config resolution must ignore the inherited value and use the native agent directory");
      assert.equal(await readFile(join(fixture.capture, "ddgs-env"), "utf8"), fixture.ddgsPython,
        "the prepared DDGS interpreter must be exported");
      assert.equal(await readFile(join(fixture.capture, "scheduler-env"), "utf8"), "1");
      assert.equal(await readFile(join(fixture.capture, "codemode-env"), "utf8"), "1");
      // Complete preparation ran before pi: shipped skills were published to
      // the fixture home, and no ancestor helper was executed.
      assert.equal(
        await pathExists(join(fixture.home, ".agents", "skills", "pi-review-gate-orchestrator", "SKILL.md")),
        true,
        "preparation must publish the shipped skills before the launch",
      );
      assert.equal(await pathExists(join(fixture.capture, "ancestor-launcher-called")), false);
      assert.equal(await pathExists(join(fixture.capture, "ancestor-prepare-called")), false);

      // The direct source-style entry point of the same package launches
      // identically: both forms share one physical root and one argv/exit path.
      const direct = runInstalledEntryPoint(fixture, fixture.wrapperPath, args);
      assert.ifError(direct.error);
      assert.equal(direct.status, 42, `the direct entry point must keep working: ${direct.stderr}`);
      assert.deepEqual(await capturedPiArgs(fixture),
        ["--extension", physicalExtension, "--model", "two words", "", "--", "-x"],
        "the direct and .bin entry points must launch the same physical package");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test("a symlinked consumer bin directory resolves the physical package, never a logically normalized decoy", { skip: POSIX_BIN_ONLY }, async () => {
  // `node_modules/.bin` is itself a symlink and the package lives under `lib/`,
  // so the npm link's `../lib/...` target is physical-correct but logically
  // normalizes to a different tree. Decoy helpers exist at that logical root.
  const fixture = await makeInstalledBinFixture("pi-review-gate-bin-symlinked-dir-", "relative", { symlinkedBinDir: true });
  try {
    assert.equal((await lstat(fixture.binPath)).isSymbolicLink(), true, "the public bin must be a symlink");
    const args = ["--model", "two words", "", "--scheduler", "--", "-x"];
    const result = runInstalledEntryPoint(fixture, fixture.binPath, args);
    assert.ifError(result.error);
    assert.equal(result.signal, null, `the launcher must exit normally: ${result.stderr}`);
    assert.equal(result.status, 42, `the launch must preserve pi's exit status: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|Cannot find module/u);
    const physicalExtension = join(await realpath(fixture.packageRoot), "dist", "src", "index.js");
    assert.match(
      result.stdout,
      new RegExp(`pi-review-gate extension: ${escapeRegExp(physicalExtension)}`),
      "the reported extension must come from the physical package, not a logical sibling",
    );
    assert.deepEqual(
      await capturedPiArgs(fixture),
      ["--extension", physicalExtension, "--model", "two words", "", "--", "-x"],
    );
    // The uniquely logical `bin/..` root must never supply a helper.
    assert.equal(await pathExists(join(fixture.capture, "ancestor-launcher-called")), false,
      "the logically normalized decoy launcher must not execute");
    assert.equal(await pathExists(join(fixture.capture, "ancestor-prepare-called")), false,
      "the logically normalized decoy preparation helper must not execute");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a dangling or cyclic launcher bin link fails closed at exec without starting anything", { skip: POSIX_BIN_ONLY }, async () => {
  for (const kind of ["dangling", "cycle"] as const) {
    const fixture = await makeInstalledBinFixture(`pi-review-gate-bin-${kind}-`, "relative");
    try {
      await rm(fixture.binPath, { force: true });
      if (kind === "dangling") {
        await symlink(join("..", "pi-review-gate", "scripts", "missing-launcher.sh"), fixture.binPath);
      } else {
        await symlink("pi-review-gate", fixture.binPath);
      }
      // The host refuses to open this entry point at all (ENOENT for a dangling
      // chain, ELOOP for a cycle), so the wrapper body never runs: no ancestor
      // helper can be reached and nothing may start or hang.
      const result = runInstalledEntryPoint(fixture, fixture.binPath, []);
      assert.ok(result.error, `a ${kind} entry point must fail closed`);
      assert.equal((result.error as NodeJS.ErrnoException).code, kind === "cycle" ? "ELOOP" : "ENOENT");
      assert.equal(result.status, null);
      assert.equal(await pathExists(join(fixture.capture, "ancestor-launcher-called")), false);
      assert.equal(await pathExists(join(fixture.capture, "ancestor-prepare-called")), false);
      assert.equal(await pathExists(join(fixture.capture, "args")), false, "pi must not start");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test("a launcher bin chain longer than the resolution bound fails closed with a diagnostic", { skip: POSIX_BIN_ONLY }, async () => {
  const fixture = await makeInstalledBinFixture("pi-review-gate-bin-chain-", "relative");
  try {
    const binDir = fixture.linkDir;
    await rm(fixture.binPath, { force: true });
    // Seventeen links: the host itself still opens the entry point (its limit is
    // higher), so the wrapper runs and must refuse the chain itself, bounded,
    // before locating any helper.
    const names = ["pi-review-gate", ...Array.from({ length: 16 }, (_, index) => `pi-review-gate-chain-${index + 1}`)];
    for (let index = 0; index < names.length; index += 1) {
      const target = index === names.length - 1
        ? join("..", "pi-review-gate", "scripts", "pi-review-gate.sh")
        : `./${names[index + 1]}`;
      await symlink(target, join(binDir, names[index]));
    }
    const result = runInstalledEntryPoint(fixture, join(binDir, "pi-review-gate"), []);
    assert.ifError(result.error);
    assert.equal(result.signal, null, "resolution must not hang");
    assert.equal(result.status, 1, `an over-long chain must fail closed: ${result.stderr}`);
    assert.match(result.stderr, /^pi-review-gate: cannot resolve the launcher entry point \(too many symlink levels\)/mu);
    assert.equal(await pathExists(join(fixture.capture, "ancestor-launcher-called")), false);
    assert.equal(await pathExists(join(fixture.capture, "ancestor-prepare-called")), false);
    assert.equal(await pathExists(join(fixture.capture, "args")), false, "pi must not start");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a launcher environment without readlink fails closed instead of guessing a package root", { skip: POSIX_BIN_ONLY }, async () => {
  const fixture = await makeInstalledBinFixture("pi-review-gate-bin-no-readlink-", "relative");
  const emptyPath = join(fixture.root, "empty-path");
  try {
    await mkdir(emptyPath, { recursive: true });
    // Invoke through bash so the wrapper body runs with a PATH that has no
    // readlink: an unresolved npm bin link must not be guessed or skipped.
    const result = runInstalledEntryPoint(fixture, "/bin/bash", [fixture.binPath], { PATH: emptyPath });
    assert.ifError(result.error);
    assert.equal(result.signal, null, "resolution must not hang");
    assert.equal(result.status, 1, `an unresolvable link must fail closed: ${result.stderr}`);
    assert.match(result.stderr, /^pi-review-gate: cannot resolve the launcher symlink \(readlink failed\)/mu);
    assert.equal(await pathExists(join(fixture.capture, "ancestor-launcher-called")), false);
    assert.equal(await pathExists(join(fixture.capture, "ancestor-prepare-called")), false);
    assert.equal(await pathExists(join(fixture.capture, "args")), false, "pi must not start");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

function isExecError(value: unknown): value is Error & { code: number; stderr: string } {
  return typeof value === "object" && value !== null && "code" in value && "stderr" in value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}