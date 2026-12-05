import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { createStatusBroker } from "../src/session-host/broker";
import { NATIVE_CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-claude-attach-route-carrier";
import { NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME } from "../src/session-host/native-claude-attach-routing-store";
import { selectNativeHookRelayInvocation } from "../src/session-host/native-hook-relay";
import {
  NATIVE_HOOK_BOOTSTRAP_ENV,
  encodeNativeHookBootstrapEnv,
  parseNativeHookBootstrapEnv,
  type ClaudeStatusLineObservation,
  type NativeHookBootstrap,
} from "../src/session-host/native-hook-protocol";
import { RUNTIME_ROLE_ENV } from "../src/session-host/launch";
import {
  createNativeCliLauncher,
  scanNativeArgPositions,
  type NativeCliLauncher,
} from "../src/session-host/native-cli-launch";
import {
  CLAUDE_NATIVE_HOOK_EVENTS,
  CODEX_NATIVE_HOOK_EVENTS,
  NATIVE_HOOK_TIMEOUT_SECONDS,
  prepareNativeHookLaunch,
  renderWindowsClaudeStatusLineCommand,
  type NativeHookArtifactLease,
  type NativeHookLaunchOutcome,
  type NativeHookLaunchPreparationInput,
} from "../src/session-host/native-hook-launch-prep";
import { resolveWindowsClaudePowerShell } from "../src/session-host/native-windows-claude-host-composition";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
  claudeObserverLaunchArtifactEnvelope,
  readWindowsProtectedArtifactRequest,
} from "../src/session-host/native-hook-launch-prep";
import {
  WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX,
  WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER,
  validateWindowsLaunchArtifactEnvelope,
  verifyWindowsLaunchArtifactProof,
} from "../src/session-host/native-windows-launch-artifact-lease";

/**
 * Per-launch native status hook preparation (issue #277, launch-preparation
 * slice). Everything here is synthetic: no provider CLI is ever executed, no
 * provider configuration, trust record, or credential is read or written, and
 * no artifact is created inside this repository — every fixture and every
 * staged artifact lives under the system temporary directory.
 */
const helperModule = require(resolve("scripts/pi-review-gate-launcher.cjs")) as {
  cmdQuote: (arg: string) => string;
  resolveTrustedWindowsCmd: (parentEnvironment?: NodeJS.ProcessEnv) => string | null;
};

const INSTANCE_ID = "11111111-1111-4111-8111-111111111111";
const GENERATION = "22222222-2222-4222-8222-222222222222";
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

function bootstrapFor(backend: "claude" | "codex", token = TOKEN): NativeHookBootstrap {
  return {
    version: 1,
    socketPath: "/tmp/prg-synthetic-status-broker.sock",
    generation: GENERATION,
    instanceId: INSTANCE_ID,
    backend,
    token,
  };
}

/**
 * The descriptor platform the launch adapter is exercised under. A POSIX host
 * keeps the established macOS descriptor; a Windows host must use its own
 * platform, because a POSIX descriptor reads a backslash path as a bare
 * command string and Windows discovery selects only PATHEXT candidates.
 */
const LAUNCHER_PLATFORM: NodeJS.Platform = process.platform === "win32" ? "win32" : "darwin";

/** A provider CLI placeholder name the host-native discovery actually selects. */
function cliFileName(name: "claude" | "codex"): string {
  return LAUNCHER_PLATFORM === "win32" ? `${name}.exe` : name;
}

/** Path-aware containment: `path` lies strictly below `root` on this host. */
function assertStrictlyInside(root: string, path: string, message?: string): void {
  const below = relative(root, path);
  assert.ok(
    below.length > 0 && below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below),
    message ?? `${path} lies strictly inside ${root}`,
  );
}

type OwnedFixtureKind =
  /** A test-created file (a replacement, a renamed original, a foreign entry). */
  | "file"
  /** A directory emptied by the steps registered after it; removed non-recursively. */
  | "directory"
  /** A test-created symlink or Windows junction; unlinked without following it. */
  | "link"
  /** A tree the test moved out of an owned namespace; removed recursively, links never followed. */
  | "tree";

/**
 * Failure-safe teardown for one fixture. Every lease is released first (lease
 * cleanup is idempotent, so a test that already released it is unaffected),
 * then only the test-owned objects registered here are removed, newest first,
 * whether the test body passed or failed. Nothing unregistered outside the
 * fixture's own temp tree is ever touched.
 */
interface FixtureOwnership {
  /**
   * Record the lease of any prepared outcome and return the outcome unchanged.
   * Call it on every preparation result and every `descriptor.nativeHook`
   * BEFORE asserting what it should be, so an unexpected arming (a regression
   * the assertion then reports) is still released by teardown.
   */
  track<T extends NativeHookLaunchOutcome | undefined>(outcome: T): T;
  own(path: string, kind: OwnedFixtureKind): string;
}

async function removeOwned(path: string, kind: OwnedFixtureKind): Promise<void> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (kind === "link") {
    if (!stats.isSymbolicLink()) throw new Error(`refusing to unlink ${path}: it is no longer a link`);
    // A Windows junction is a directory reparse point; `unlink` removes the
    // link itself and never reaches its target.
    await unlink(path);
    return;
  }
  if (stats.isSymbolicLink()) throw new Error(`refusing to remove ${path} as a ${kind}: it is now a link`);
  if (kind === "file") await unlink(path);
  else if (kind === "directory") await rmdir(path);
  else await rm(path, { recursive: true, force: true });
}

/** One hermetic temp tree, always outside the repository worktree. */
async function fixture(run: (root: string, bin: string, owned: FixtureOwnership) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-hook-prep-")));
  const leases: NativeHookArtifactLease[] = [];
  const registered: { path: string; kind: OwnedFixtureKind }[] = [];
  const owned: FixtureOwnership = {
    track(outcome) {
      if (outcome?.observation === "prepared") leases.push(outcome.lease);
      return outcome;
    },
    own(path, kind) {
      registered.push({ path, kind });
      return path;
    },
  };
  let failure: { error: unknown } | undefined;
  try {
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    await run(root, bin, owned);
  } catch (error) {
    failure = { error };
  }
  const teardownErrors: unknown[] = [];
  for (const lease of leases) {
    try { await lease.cleanup(); } catch (error) { teardownErrors.push(error); }
  }
  for (const { path, kind } of [...registered].reverse()) {
    try { await removeOwned(path, kind); } catch (error) { teardownErrors.push(error); }
  }
  try { await rm(root, { recursive: true, force: true }); } catch (error) { teardownErrors.push(error); }
  if (failure !== undefined) {
    // The original failure stays the reported one; teardown problems are
    // still made visible rather than silently swallowed.
    for (const error of teardownErrors) console.error("native-hook-prep fixture teardown:", error);
    throw failure.error;
  }
  if (teardownErrors.length > 0) throw new AggregateError(teardownErrors, "native-hook-prep fixture teardown failed");
}

async function fakeExecutable(path: string): Promise<void> {
  await writeFile(path, "#!/bin/sh\necho never invoked\n");
  await chmod(path, 0o755);
}

function configWith(externalAgents: Record<string, unknown>): ReviewGateConfig {
  return normalizeConfig({ enabled: true, externalAgents });
}

/** The same scan the launch adapter itself uses; there is no second parser here. */
const scanFor = (backend: "claude" | "codex", args: readonly string[]) =>
  scanNativeArgPositions(backend, args, "synthetic-target");

function preparationInput(
  backend: "claude" | "codex",
  args: readonly string[],
  overrides: Partial<NativeHookLaunchPreparationInput> = {},
): NativeHookLaunchPreparationInput {
  return {
    backend,
    bootstrap: bootstrapFor(backend),
    platform: "darwin",
    args,
    scan: scanFor(backend, args),
    env: { PATH: "/usr/bin" },
    ...overrides,
  };
}

/** How many of this product's artifact roots currently exist in the system temp dir. */
function hookArtifactRootCount(): number {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith("prg-native-hook-")).length;
  } catch {
    return 0;
  }
}

function prepared(outcome: NativeHookLaunchOutcome | undefined) {
  assert.equal(outcome?.observation, "prepared", `expected a prepared outcome, got ${String(outcome?.observation)}`);
  if (outcome?.observation !== "prepared") throw new Error("unreachable");
  return outcome;
}

function unavailable(outcome: NativeHookLaunchOutcome | undefined) {
  assert.equal(outcome?.observation, "unavailable", `expected an unavailable outcome, got ${String(outcome?.observation)}`);
  if (outcome?.observation !== "unavailable") throw new Error("unreachable");
  return outcome;
}

/** Decode one `key="<basic string>"` field out of a generated TOML override value. */
function decodeTomlField(value: string, key: string): string {
  const marker = `${key}="`;
  const start = value.indexOf(marker);
  assert.notEqual(start, -1, `${key} is present in ${value}`);
  let out = "";
  for (let index = start + marker.length; index < value.length; index += 1) {
    const character = value[index];
    if (character === "\\") {
      const next = value[index + 1];
      if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else if (next === "t") out += "\t";
      else if (next === "n") out += "\n";
      else throw new Error(`unsupported escape ${String(next)}`);
      index += 1;
      continue;
    }
    if (character === '"') return out;
    out += character;
  }
  throw new Error(`unterminated ${key} string`);
}

// ---------------------------------------------------------------------------
// Claude acquisition
// ---------------------------------------------------------------------------

test("a Claude launch with no operator --settings stages one hooks-only settings file and adds exactly one flag", async () => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node");
    const relay = join(bin, "native-hook-relay.js");
    await fakeExecutable(node);
    await writeFile(relay, "// never invoked\n");
    const outcome = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], {
      entrypoints: { nodeExecutable: node, relayEntry: relay },
    }))));
    assert.equal(outcome.route, "claude-settings-file");
    assert.equal(outcome.backend, "claude");
    assert.equal(outcome.args.length, 2);
    assert.equal(outcome.args[0], "--settings");
    const root = outcome.lease.root;
    assert.ok(root !== null);
    assertStrictlyInside(root, outcome.args[1]!, "the staged settings file lies inside its own owned root");

    const staged = JSON.parse(readFileSync(outcome.args[1]!, "utf8")) as Record<string, unknown>;
    // Only the hooks key: every other settings layer and key the operator owns
    // keeps its own value, because nothing else is declared at all.
    assert.deepEqual(Object.keys(staged), ["hooks"]);
    const events = staged.hooks as Record<string, { hooks: Record<string, unknown>[] }[]>;
    assert.deepEqual(Object.keys(events), [...CLAUDE_NATIVE_HOOK_EVENTS]);
    for (const event of CLAUDE_NATIVE_HOOK_EVENTS) {
      const groups = events[event]!;
      assert.equal(groups.length, 1);
      assert.equal(groups[0]!.hooks.length, 1);
      const entry = groups[0]!.hooks[0]!;
      assert.equal(entry.type, "command");
      assert.equal(entry.command, node);
      assert.deepEqual(entry.args, [relay]);
      assert.equal(entry.timeout, NATIVE_HOOK_TIMEOUT_SECONDS);
      // An observer can never block, deny, or override the provider's own flow.
      assert.equal(entry.onFailure, "continue");
    }

    // No secret, no identity, no provider data inside the artifact.
    const text = readFileSync(outcome.args[1]!, "utf8");
    for (const secret of [TOKEN, INSTANCE_ID, GENERATION, "/tmp/prg-synthetic-status-broker.sock"]) {
      assert.ok(!text.includes(secret), `${secret} never enters the staged settings file`);
    }

    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
    assert.equal(cleanup.removed.length, 2, "the staged file and its own root");
    assert.ok(!existsSync(outcome.args[1]!));
    assert.ok(!existsSync(root));
    // Idempotent: a second release reports the same result and touches nothing.
    assert.deepEqual(await outcome.lease.cleanup(), cleanup);
  });
});

test("Claude stages the unchanged POSIX statusLine command and title ordering", async () => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node.exe");
    const relay = join(bin, "relay with 'quotes'.js");
    await fakeExecutable(node);
    await writeFile(relay, "// never invoked\n");
    for (const platform of ["linux", "darwin"] as const) {
      const result = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], {
        platform, claudeStatusLine: true, entrypoints: { nodeExecutable: node, relayEntry: relay },
      }))));
      assert.deepEqual(result.args, ["--settings", join(result.lease.root!, "claude-hook-settings.json")]);
      const settings = JSON.parse(readFileSync(result.args[1]!, "utf8"));
      const marker = parseNativeHookBootstrapEnv(result.environment[NATIVE_HOOK_BOOTSTRAP_ENV]);
      assert.ok(marker);
      assert.equal(result.claudeStatusLinePrepared, true);
      assert.equal(marker.claudeStatusLineOrdering, true);
      assert.deepEqual(settings.statusLine, {
        type: "command",
        command: `'${node}' '${relay.replace(/'/gu, "'\\''")}' '--claude-status-line'`,
      });
      assert.deepEqual((await result.lease.cleanup()).preserved, []);
    }
  });
});

test("the Windows Claude renderer emits one literal drive-qualified command and argument", () => {
  assert.equal(renderWindowsClaudeStatusLineCommand({
    nodeExecutable: "C:\\Program Files\\Node (test) & tool.exe",
    relayEntry: "d:/Claude's Cafe\u0301 日本語 ２/.host/native-hook-relay.js",
  }), `C:/"Program Files/Node (test) & tool.exe" "d:/Claude's Cafe\u0301 日本語 ２/.host/native-hook-relay.js" --claude-status-line`);
});

test("the Windows Claude renderer refuses nonliteral paths in either command position", () => {
  const nodeExecutable = "C:\\bin\\node.exe";
  const relayEntry = "D:/relay.js";
  for (const path of [
    "", "node.exe", "C:node.exe", "C:/", "/bin/node.exe", "\\bin\\node.exe",
    "\\\\server\\share\\node.exe", "\\\\?\\C:\\bin\\node.exe", "C://bin/node.exe", "C:/bin/../node.exe",
    "C:/bin. /node.exe", "C:/bin./node.exe", "C:/node.exe:stream",
    ...['"', '“', '”', '„', '‟', '$', '`', '%', '!', ';', '|', '<', '>', '*', '?',
      '\t', '\x00', '\x7f', '\u0085', '\u00a0', '\u202e'].map((char) => `C:/bin/${char}node.exe`),
    ...['\n', '\r', '\r\n', '\u2028', '\u2029'].map((suffix) => `C:/bin/node.exe${suffix}`),
  ]) {
    assert.equal(renderWindowsClaudeStatusLineCommand({ nodeExecutable: path, relayEntry }), undefined,
      `refuses executable ${JSON.stringify(path)}`);
    assert.equal(renderWindowsClaudeStatusLineCommand({ nodeExecutable, relayEntry: path }), undefined,
      `refuses relay ${JSON.stringify(path)}`);
  }
});

/**
 * #912: the store's own seed spelling, used as the marked launch's pointer. No
 * case here opens it: the carrier validates the string and the child's reader
 * owns the file, so a synthetic path is the honest fixture for both.
 */
const WINDOWS_ROUTE_SEED
  = `C:\\Users\\op\\AppData\\Local\\pi-review-gate\\state\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\0123456789abcdef0123456789abcdef.seed.json`;

test("the Windows Claude renderer appends the route locator byte for byte, and refuses what it cannot quote", () => {
  const entrypoints = {
    nodeExecutable: "C:\\Program Files\\Node (test) & tool.exe",
    relayEntry: "d:/Claude's Cafe\u0301 日本語 ２/.host/native-hook-relay.js",
  };
  const unmarked = renderWindowsClaudeStatusLineCommand(entrypoints);
  const marked = renderWindowsClaudeStatusLineCommand(entrypoints, WINDOWS_ROUTE_SEED);
  assert.ok(unmarked !== undefined && marked !== undefined, "both render");
  // An unmarked command is a literal prefix of the marked one: the two existing
  // positions do not move, and nothing else is added.
  assert.ok(marked.startsWith(`${unmarked} `), "the locator is appended, not woven in");
  assert.equal(marked.endsWith(` ${NATIVE_CLAUDE_ATTACH_ROUTE_ARG} "${WINDOWS_ROUTE_SEED}"`), true,
    "the pointer keeps the store's backslash spelling inside one quoted token");
  // Split the rendered command the way a shell would, and hand the tail to the
  // child's own parser: the pointer it recovers is the caller's exact string.
  const tokens = (marked.match(/"[^"]*"|[^ "]+/gu) ?? []).map((token) => token.replace(/^"|"$/gu, ""));
  const from = tokens.indexOf("--claude-status-line");
  assert.ok(from >= 0, "the statusLine flag is still there");
  assert.deepEqual(selectNativeHookRelayInvocation(tokens.slice(from)).route, { kind: "path", path: WINDOWS_ROUTE_SEED });
  // A pointer this grammar cannot quote is refused outright. A marked launch
  // never receives an unmarked `statusLine`, whose only credential could be a
  // previous host generation's.
  for (const unquotable of [
    WINDOWS_ROUTE_SEED.replace("state", "state$home"), WINDOWS_ROUTE_SEED.replace("state", "state`x"),
    WINDOWS_ROUTE_SEED.replace("state", "state\"x"), WINDOWS_ROUTE_SEED.replace("state", "state%x"),
    WINDOWS_ROUTE_SEED.replace("state", "state;x"), WINDOWS_ROUTE_SEED.replace("state", "state|x"),
  ]) {
    assert.equal(renderWindowsClaudeStatusLineCommand(entrypoints, unquotable), undefined, JSON.stringify(unquotable));
  }
  // The same refusal applies to the two command positions, with or without a route.
  assert.equal(renderWindowsClaudeStatusLineCommand({ nodeExecutable: "node.exe", relayEntry: "D:/r.js" }, WINDOWS_ROUTE_SEED), undefined);
});

test("#912 a marked Windows Claude launch carries the locator in every hook and stages no inline credential", async () => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node.exe");
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const marked = {
      platform: "win32" as const,
      claudeStatusLine: true,
      entrypoints: { nodeExecutable: node, relayEntry: relay },
      claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED,
      bootstrap: { ...bootstrapFor("claude"), claudeStatusLineOrdering: true as const },
    };
    const settings = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], marked))));
    const plugin = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", ["--settings", "/op/s.json"], marked))));
    assert.equal(settings.route, "claude-settings-file");
    assert.equal(plugin.route, "claude-plugin-dir");
    for (const [outcome, file] of [
      [settings, settings.args[1]!] as const,
      [plugin, join(plugin.args[1]!, "hooks", "hooks.json")] as const,
    ]) {
      const staged = JSON.parse(readFileSync(file, "utf8")) as {
        hooks: Record<string, { hooks: { type: string; command: string; args: string[] }[] }[]>;
        statusLine?: { type: string; command: string };
      };
      for (const event of CLAUDE_NATIVE_HOOK_EVENTS) {
        const entry = staged.hooks[event]![0]!.hooks[0]!;
        // The pointer joins the relay's own argv as one pair, so the provider
        // hands it to the child verbatim.
        assert.deepEqual(entry.args, [relay, NATIVE_CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_SEED], event);
      }
      // The Windows `statusLine` command only exists when this fixture's own
      // paths are Windows paths: on a POSIX runner the staged artifacts are real,
      // but the command grammar this renderer owns refuses POSIX spellings, and
      // an unrenderable command is omitted rather than approximated. The locator
      // in the exec-form hooks above is unaffected: it is argv data, not shell.
      if (outcome === settings && process.platform === "win32") {
        assert.equal(outcome.claudeStatusLinePrepared, true);
        assert.equal(staged.statusLine?.command.endsWith(` ${NATIVE_CLAUDE_ATTACH_ROUTE_ARG} "${WINDOWS_ROUTE_SEED}"`), true,
          "the generated statusLine carries the same pointer, unaltered");
      } else {
        assert.equal(outcome.claudeStatusLinePrepared, undefined, "no Windows statusLine for a plugin route or POSIX fixture paths");
        assert.equal(staged.statusLine, undefined);
      }
      // The route is this launch's ONLY credential source: no inline marker is
      // serialized into the child environment, and no token appears anywhere in
      // the outcome or the staged artifact.
      assert.deepEqual(Object.keys(outcome.environment), [], "a marked launch stages no inline bootstrap marker");
      const text = `${JSON.stringify(outcome)}\n${readFileSync(file, "utf8")}`;
      for (const secret of [TOKEN, INSTANCE_ID, GENERATION]) {
        assert.ok(!text.includes(secret), `${secret} never enters a marked launch's command, environment, or artifact`);
      }
      await outcome.lease.cleanup();
    }
  });
});

test("#912 an unusable route locator declines the hook lane closed, with nothing staged", async (t) => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node.exe");
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: node, relayEntry: relay };
    // Every marked-but-uncarriable request declines the lane: the route sibling
    // instead of the seed, a POSIX pointer on a POSIX launch (whose provider
    // child already has the environment marker, so an ignored opt-in would look
    // like a carried route), and a pointer for a Codex launch, where no hosted
    // Claude child exists to receive it.
    const unusable: Array<{ backend?: "claude" | "codex"; overrides: Partial<NativeHookLaunchPreparationInput> }> = [
      { overrides: { claudeAttachRouteSeedPath: `C:\\state\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\0123456789abcdef0123456789abcdef.json` } },
      { overrides: { platform: "darwin", claudeAttachRouteSeedPath: "/home/u/state/native-claude-attach-route/x.seed.json" } },
      { backend: "codex", overrides: { claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED } },
      { overrides: { claudeAttachRouteSeedPath: "\\\\server\\share\\native-claude-attach-route\\0123456789abcdef0123456789abcdef.seed.json" } },
      { overrides: { claudeAttachRouteSeedPath: "" } },
    ];
    // "Nothing was staged" is measured on this lane's own one root-creation
    // call, not on a count of the shared system temp directory: other test files
    // run in parallel and create or remove `prg-native-hook-*` roots at any
    // moment, which can move that count without this lane staging anything. The
    // builtin `fs` exports object is what the product module's named import
    // resolves through at call time, so the mock observes the real call site
    // (`require`, not a namespace import, because `esModuleInterop` would hand
    // this file a copy). The original implementation still runs.
    const fs = require("node:fs") as typeof import("node:fs");
    const createRoot = t.mock.method(fs, "mkdtempSync");
    try {
      for (const caseOf of unusable) {
        const outcome = unavailable(await prepareNativeHookLaunch(preparationInput(caseOf.backend ?? "claude", [], {
          platform: "win32", claudeStatusLine: true, entrypoints, ...caseOf.overrides,
        })));
        assert.equal(outcome.reason, "attach-route-locator-unusable", JSON.stringify(caseOf.overrides));
        assert.equal(createRoot.mock.callCount(), 0, `${JSON.stringify(caseOf.overrides)}: a refusal stages nothing`);
      }
      const ordinary = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], {
        platform: "win32", claudeStatusLine: true, entrypoints,
      }))));
      // The same preparation that DOES stage, counted by the same observation:
      // without this the zero assertions above would pass for the wrong reason.
      assert.ok(createRoot.mock.callCount() > 0, "an unmarked launch creates its root through the call this test watches");
      assert.deepEqual(ordinary.environment[NATIVE_HOOK_BOOTSTRAP_ENV] !== undefined, true, "an unmarked launch keeps its marker");
      const staged = JSON.parse(readFileSync(ordinary.args[1]!, "utf8")) as {
        hooks: Record<string, { hooks: { args: string[] }[] }[]>;
      };
      for (const event of CLAUDE_NATIVE_HOOK_EVENTS) {
        assert.deepEqual(staged.hooks[event]![0]!.hooks[0]!.args, [relay], "an unmarked hook argv gains nothing");
      }
      await ordinary.lease.cleanup();
    } finally {
      createRoot.mock.restore();
    }
  });
});

/** Run the staged candidate with UTF-8 statusLine JSON directly on the shell's stdin. */
function executeStatusLine(shell: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(shell, args, { cwd, env, windowsHide: true, timeout: 8_000 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else {
        try {
          assert.equal(stdout, "");
          assert.equal(stderr, "");
          resolve();
        } catch (error) {
          reject(error);
        }
      }
    });
    child.stdin?.on("error", () => { /* execFile and the observed broker delivery decide success. */ });
    child.stdin?.end(input, "utf8");
  });
}

// Shell qualification only. Run on native Windows with
// PI_REVIEW_GATE_PROBE_WINDOWS_CLAUDE_STATUS_LINE=1 and both documented shells.
// This uses the launch artifact but never runs Claude or edits provider settings.
test("native Windows: probe the staged Claude statusLine through both documented shells", {
  skip: process.platform !== "win32" ? "requires native Windows shells and named pipe"
    : process.env.PI_REVIEW_GATE_PROBE_WINDOWS_CLAUDE_STATUS_LINE !== "1" && "opt-in Windows statusLine qualification probe",
  timeout: 45_000,
}, async (t) => {
  await fixture(async (root, bin, owned) => {
    const node = join(bin, "node (test) & 日本語.exe");
    await copyFile(process.execPath, node);
    const relayDir = owned.own(join(root, "relay's Cafe\u0301 ２ & files"), "link");
    await symlink(resolve(__dirname, "../src/session-host"), relayDir, "junction");
    const cli = join(bin, "claude.exe");
    await fakeExecutable(cli);
    const launcher = createNativeCliLauncher(configWith({
      fixture: { adapter: "claude-cli", command: cli, review: {} },
    }), {
      platform: "win32",
      nativeHookPreparation: (input) => prepareNativeHookLaunch({
        ...input, entrypoints: { nodeExecutable: node, relayEntry: join(relayDir, "native-hook-relay.js") },
      }),
    });
    const broker = await createStatusBroker();
    try {
      const observations: ClaudeStatusLineObservation[] = [];
      let ordinaryDeliveries = 0;
      const registration = broker.registerNativeHookSource(INSTANCE_ID, "claude", {
        onEvent: () => { ordinaryDeliveries += 1; },
        onFailure: () => { ordinaryDeliveries += 1; },
        onClaudeStatusLine: (data) => { observations.push(data); },
      });
      assert.match(registration.bootstrap.socketPath, /^\\\\\.\\pipe\\/u);
      const descriptor = await launcher("claude", {
        workspace: root, env: process.env, targetId: "external:fixture",
        nativeHook: { bootstrap: registration.bootstrap, claudeStatusLine: true },
      });
      const result = prepared(owned.track(descriptor.nativeHook));
      assert.equal(result.route, "claude-settings-file");
      assert.deepEqual(descriptor.args, ["--settings", result.args[1]]);
      assert.equal(result.claudeStatusLinePrepared, true);
      const marker = parseNativeHookBootstrapEnv(descriptor.env[NATIVE_HOOK_BOOTSTRAP_ENV]);
      assert.deepEqual(marker, { ...registration.bootstrap, claudeStatusLineOrdering: true });
      assert.ok(marker);
      const text = readFileSync(result.args[1]!, "utf8");
      assert.ok(!text.includes(registration.bootstrap.token));
      const settings = JSON.parse(text);
      assert.deepEqual(Object.keys(settings), ["hooks", "statusLine"]);
      assert.equal(settings.statusLine.type, "command");
      const command: unknown = settings.statusLine.command;
      assert.ok(typeof command === "string" && command.length > 0);
      const testShell = async (shell: string, args: string[], title: string): Promise<void> => {
        const count = observations.length;
        const data = JSON.stringify({ session_id: INSTANCE_ID, session_name: title, transcript_path: "not read" });
        await executeStatusLine(shell, args, descriptor.cwd, descriptor.env, data);
        const observed = observations[count];
        assert.equal(observations.length, count + 1);
        assert.equal(observed?.session_id, INSTANCE_ID);
        assert.equal(observed?.session_name, title);
        const wrong = encodeNativeHookBootstrapEnv({ ...marker, token: "0".repeat(64) });
        await executeStatusLine(shell, args, descriptor.cwd, { ...descriptor.env, [NATIVE_HOOK_BOOTSTRAP_ENV]: wrong }, data);
        assert.equal(observations.length, count + 1, "the same command with a foreign bearer cannot publish a title");
        assert.equal(ordinaryDeliveries, 0, "neither invocation delivers a hook event or failure");
      };
      await t.test("System32 Windows PowerShell", async () => {
        const shell = resolveWindowsClaudePowerShell();
        assert.ok(shell, "System32 Windows PowerShell 5.1 is required for qualification");
        await testShell(shell, ["-NoProfile", "-NonInteractive", "-Command", command], "PowerShell — 日本語 Cafe\u0301");
      });
      const bash = [process.env.CLAUDE_CODE_GIT_BASH_PATH,
        ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
          .filter((path): path is string => !!path).map((path) => join(path, "Git", "bin", "bash.exe")),
      ].find((path): path is string => !!path && isAbsolute(path) && existsSync(path));
      await t.test("Git for Windows Bash", async () => {
        assert.ok(bash, "the qualification probe requires Git for Windows Bash");
        await testShell(bash, ["--noprofile", "--norc", "-c", command], "Git Bash — 日本語");
      });
    } finally {
      await broker.dispose();
    }
  });
});

test("staged artifacts are private", {
  // Only the mode bits are POSIX-specific; the ownership and replacement rules
  // below run on every platform.
  skip: process.platform === "win32" ? "POSIX permission bits; Windows chmod does not express private modes" : false,
}, async () => {
  await fixture(async (_root, bin, owned) => {
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: process.execPath, relayEntry: relay };
    const outcome = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { entrypoints }))));
    const root = outcome.lease.root as string;
    assert.equal(statSync(root).mode & 0o777, 0o700, "the owned root is private");
    assert.equal(statSync(outcome.args[1]!).mode & 0o777, 0o600, "the staged settings file is private");
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
  });
});

test("cleanup removes only its own inodes and preserves a foreign or replaced entry", async () => {
  await fixture(async (_root, bin, owned) => {
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: process.execPath, relayEntry: relay };
    const outcome = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { entrypoints }))));
    const root = outcome.lease.root as string;

    // An entry this namespace never created is never deleted, and its presence
    // keeps the root itself in place.
    owned.own(root, "directory");
    const foreign = owned.own(join(root, "someone-else-s-file"), "file");
    await writeFile(foreign, "not ours\n", { flag: "wx" });
    const cleanup = await outcome.lease.cleanup();
    assert.ok(existsSync(foreign), "an unknown entry survives");
    assert.equal(readFileSync(foreign, "utf8"), "not ours\n", "the foreign entry is untouched");
    assert.ok(existsSync(root), "a root that no longer holds only our entries survives");
    assert.ok(!existsSync(outcome.args[1]!), "our own file is still removed");
    assert.deepEqual(cleanup.preserved, [root]);

    // A replaced entry is not ours any more: its path is preserved, not unlinked.
    const second = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { entrypoints }))));
    const secondRoot = owned.own(second.lease.root as string, "directory");
    const secondFile = second.args[1]!;
    const ownedIdentity = await lstat(secondFile, { bigint: true });
    // Fixture precondition: a freed inode may be reused by the next create, so
    // the "replacement" could be the very object the lease owns. The owned
    // file is renamed to a test-owned sibling instead of unlinked, which keeps
    // it allocated on every platform, and only then is the replacement
    // created exclusively at the original path.
    const movedOriginal = owned.own(`${secondFile}.moved-original`, "file");
    await rename(secondFile, movedOriginal);
    const replacement = owned.own(secondFile, "file");
    await writeFile(replacement, "replaced by someone else\n", { flag: "wx" });
    const replacementIdentity = await lstat(replacement, { bigint: true });
    assert.ok(
      replacementIdentity.dev !== ownedIdentity.dev || replacementIdentity.ino !== ownedIdentity.ino,
      "the fixture really replaced the owned object before the lease is released",
    );
    const secondCleanup = await second.lease.cleanup();
    assert.ok(existsSync(secondFile), "a replaced entry is never unlinked");
    assert.equal(readFileSync(secondFile, "utf8"), "replaced by someone else\n", "the replacement survives intact");
    assert.ok(existsSync(movedOriginal), "an entry at a path the lease never recorded is never touched");
    assert.ok(existsSync(secondRoot), "the root survives its own preserved entry");
    assert.ok(secondCleanup.preserved.includes(secondFile));
    assert.ok(secondCleanup.preserved.includes(secondRoot));
    assert.ok(!secondCleanup.removed.includes(secondFile));
    // The registered replacement, renamed original, foreign file, and both
    // roots are removed by the fixture teardown, pass or fail.
  });
});

test("an operator --settings in real option position switches to the approved hooks-only plugin fallback", async () => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node");
    const relay = join(bin, "native-hook-relay.js");
    const cli = join(bin, cliFileName("claude"));
    await fakeExecutable(node);
    await fakeExecutable(cli);
    await writeFile(relay, "// never invoked\n");
    const operatorSettings = [
      "--settings", "/operator/my-settings.json",
      "--plugin-dir", "/operator/already-loaded",
    ];
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const launcher = createNativeCliLauncher(configWith({
      op: { adapter: "claude-cli", command: cli, args: operatorSettings, review: {} },
    }), { platform: LAUNCHER_PLATFORM });
    const descriptor = await launcher("claude", {
      workspace,
      env: { PATH: bin, HOME: "/operator/home" },
      targetId: "external:op",
      nativeHook: { bootstrap: { ...bootstrapFor("claude"), claudeStatusLineOrdering: true }, claudeStatusLine: true },
    });
    const hook = prepared(owned.track(descriptor.nativeHook));
    assert.equal(hook.route, "claude-plugin-dir");
    assert.equal(hook.claudeStatusLinePrepared, undefined);
    assert.deepEqual(parseNativeHookBootstrapEnv(descriptor.env[NATIVE_HOOK_BOOTSTRAP_ENV]), bootstrapFor("claude"));
    assert.deepEqual(hook.args.length, 2);
    assert.equal(hook.args[0], "--plugin-dir", "a second --settings is never added: it would replace the operator's flag settings");
    const pluginRoot = hook.args[1]!;
    assert.equal(pluginRoot, join(hook.lease.root as string, "claude-observer-plugin"));

    // Every operator token survives, in order, and the new one is additive.
    assert.deepEqual(descriptor.args, [...operatorSettings, ...hook.args]);

    // A minimal manifest plus its classic hooks file, and nothing else.
    const manifest = JSON.parse(readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, string>;
    assert.match(manifest.name!, /^[a-z][a-z0-9-]*$/u);
    assert.deepEqual(Object.keys(manifest).sort(), ["description", "name", "version"]);
    const hooksFile = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8")) as Record<string, unknown>;
    // A plugin hooks file needs the top-level `hooks` wrapper; the bare event map fails to load.
    assert.deepEqual(Object.keys(hooksFile), ["hooks"]);
    assert.deepEqual(Object.keys(hooksFile.hooks as object), [...CLAUDE_NATIVE_HOOK_EVENTS]);
    assert.deepEqual(readdirSync(pluginRoot).sort(), [".claude-plugin", "hooks"], "no commands, agents, skills, MCP servers, or JavaScript");
    assert.deepEqual(readdirSync(join(pluginRoot, "hooks")), ["hooks.json"]);

    // Every created directory is owned, leaf included: a recorded-path leak
    // would leave the plugin tree behind forever.
    const cleanup = await hook.lease.cleanup();
    assert.deepEqual(cleanup.preserved, [], `nothing owned may survive: ${JSON.stringify(cleanup)}`);
    assert.equal(cleanup.removed.length, 6, "root, plugin root, manifest dir, hooks dir, and two files");
    assert.ok(!existsSync(pluginRoot));
    assert.ok(!existsSync(hook.lease.root as string));
  });
});

test("cleanup refuses to delete through a replaced root or a replaced intermediate directory", async () => {
  await fixture(async (_root, bin, owned) => {
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: process.execPath, relayEntry: relay };

    // The owned root is renamed out of the way and its original path becomes a
    // link to it — a symlink on POSIX, a directory junction on Windows (which
    // needs no symlink privilege and is equally a reparse point `lstat` sees as
    // a link). Every leaf inode still matches, so only an ancestry check can
    // stop cleanup from deleting through the replacement.
    const viaRoot = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { entrypoints }))));
    const originalRoot = viaRoot.lease.root as string;
    const settingsPath = viaRoot.args[1]!;
    const movedRoot = owned.own(join(_root, "moved-root"), "tree");
    await rename(originalRoot, movedRoot);
    owned.own(originalRoot, "link");
    await symlink(movedRoot, originalRoot, process.platform === "win32" ? "junction" : "dir");
    assert.ok((await lstat(originalRoot)).isSymbolicLink(), "the replacement root really is a link");
    const rootCleanup = await viaRoot.lease.cleanup();
    assert.ok(existsSync(join(movedRoot, "claude-hook-settings.json")), "nothing is deleted through a replacement root");
    assert.ok((await lstat(originalRoot)).isSymbolicLink(), "the replacement link itself survives");
    assert.deepEqual(rootCleanup.removed, []);
    assert.deepEqual(rootCleanup.preserved, [settingsPath, originalRoot]);

    // The same rule one level down: the hooks directory is replaced by a fresh
    // directory holding a foreign file, so neither it nor its subtree is touched.
    const viaPlugin = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", ["--settings", "/op/s.json"], { entrypoints }))));
    const pluginLeaseRoot = viaPlugin.lease.root as string;
    const pluginRoot = viaPlugin.args[1]!;
    const hooksDir = join(pluginRoot, "hooks");
    const hooksFile = join(hooksDir, "hooks.json");
    const movedHooks = owned.own(join(_root, "moved-hooks"), "tree");
    // The owned directories left behind once the foreign subtree blocks their
    // removal: registered before the replacement so teardown empties them first.
    owned.own(pluginLeaseRoot, "directory");
    owned.own(pluginRoot, "directory");
    await rename(hooksDir, movedHooks);
    owned.own(hooksDir, "directory");
    await mkdir(hooksDir);
    const foreign = owned.own(join(hooksDir, "someone-else-s.json"), "file");
    await writeFile(foreign, "not ours\n", { flag: "wx" });
    const pluginCleanup = await viaPlugin.lease.cleanup();
    assert.ok(existsSync(join(movedHooks, "hooks.json")), "the real owned file is not reached through a replaced directory");
    assert.ok(existsSync(foreign), "the foreign entry survives");
    assert.ok(pluginCleanup.preserved.includes(hooksFile));
    assert.ok(pluginCleanup.preserved.includes(hooksDir));
    assert.ok(pluginCleanup.preserved.includes(pluginRoot), "the plugin root survives while a foreign subtree remains");
    assert.ok(existsSync(pluginRoot));
    // Teardown removes the link before the moved tree it points at, and the
    // foreign file before the directories it kept in place.
  });
});

test("an option-like operand or a --settings past the -- terminator is data, never a conflict", async () => {
  await fixture(async (_root, bin, owned) => {
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: process.execPath, relayEntry: relay };
    // Here `--settings` is the VALUE of --append-system-prompt: the provider
    // reads it as prompt text, so our own --settings is still available.
    const asOperand = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", ["--append-system-prompt", "--settings"], { entrypoints }))));
    assert.equal(asOperand.route, "claude-settings-file");
    // Here it is literal prompt data past the terminator.
    const pastTerminator = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", ["--", "--settings", "hooks"], { entrypoints }))));
    assert.equal(pastTerminator.route, "claude-settings-file");
    await asOperand.lease.cleanup();
    await pastTerminator.lease.cleanup();
  });
});

// ---------------------------------------------------------------------------
// Codex acquisition
// ---------------------------------------------------------------------------

test("Codex adds only a SessionStart override whose command content is stable across rows", async () => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node with spaces");
    const relay = join(bin, "relay's 'odd' name.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: node, relayEntry: relay };

    const first = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("codex", [], {
      entrypoints,
      bootstrap: bootstrapFor("codex", TOKEN),
    }))));
    const second = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("codex", [], {
      entrypoints,
      bootstrap: bootstrapFor("codex", "f".repeat(64)),
    }))));

    assert.equal(first.route, "codex-session-start");
    assert.equal(first.lease.root, null, "this route stages no file at all");
    assert.equal(first.args.length, 2);
    assert.equal(first.args[0], "-c");
    const value = first.args[1]!;
    // The path's value is an array of matcher GROUPS whose `hooks` array holds
    // the handlers; a handler in the outer array would load as an empty group
    // and the observer would be a silent no-op.
    assert.ok(value.startsWith("hooks.SessionStart=[{hooks=[{type=\"command\",command=\""), value);
    assert.ok(value.endsWith(`",timeout=${NATIVE_HOOK_TIMEOUT_SECONDS}}]}]`), value);
    // The provider's own schema: a shell command string (Codex has no exec
    // form), POSIX-quoted with the single-quote idiom, so spaces and quotes in
    // real paths survive literally.
    assert.equal(
      decodeTomlField(value, "command"),
      `'${node.replace(/'/gu, `'\\''`)}' '${relay.replace(/'/gu, `'\\''`)}'`,
    );
    assert.ok(!value.includes("hooks.state") && !value.includes("state="), "the trust record is never written");
    assert.ok(!value.includes(TOKEN) && !value.includes(INSTANCE_ID), "the secret never enters provider command text");

    // One stable command for every row, so a normal native trust decision can
    // persist; only the child environment differs.
    assert.equal(second.args[1], first.args[1], "identical command content across rows");
    assert.notEqual(second.environment[NATIVE_HOOK_BOOTSTRAP_ENV], first.environment[NATIVE_HOOK_BOOTSTRAP_ENV]);
    assert.deepEqual(CODEX_NATIVE_HOOK_EVENTS, ["SessionStart"]);
  });
});

test("Codex declines to inject when the operator already writes the same-layer hooks, and preserves the launch", async () => {
  await fixture(async (_root, bin, owned) => {
    const relay = join(bin, "native-hook-relay.js");
    const cli = join(bin, cliFileName("codex"));
    await fakeExecutable(cli);
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: process.execPath, relayEntry: relay };
    const conflicting: readonly (readonly string[])[] = [
      ["-c", "hooks.SessionStart=[{type=\"command\",command=\"operator.sh\"}]"],
      ["--config", "hooks.SessionStart=[]"],
      ["--config=hooks.SessionStart=[]"],
      ["-chooks.SessionStart=[]"],
      ["-c", " hooks.SessionStart = [] "],
      ["-c", "hooks={SessionStart=[{type=\"command\",command=\"operator.sh\"}]}"],
      ["-c", "hooks.session_start=[]"],
      ["-c", "hooks.SessionStart.matcher=\"x\""],
    ];
    for (const args of conflicting) {
      const outcome = unavailable(owned.track(await prepareNativeHookLaunch(preparationInput("codex", args, { entrypoints }))));
      assert.equal(outcome.reason, "operator-hook-override", `${JSON.stringify(args)} must not be injected over`);
    }

    // Other hook events, other config paths, and hook-shaped DATA past the
    // terminator are not conflicts.
    const compatible: readonly (readonly string[])[] = [
      ["-c", "hooks.Stop=[{type=\"command\",command=\"operator.sh\"}]"],
      ["-c", "hooks.SessionEnd=[]"],
      ["-c", "model=\"o3\""],
      ["--", "-c", "hooks.SessionStart=[]"],
      ["--profile", "hooks.SessionStart=[]"],
    ];
    for (const args of compatible) {
      const outcome = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("codex", args, { entrypoints }))));
      assert.equal(outcome.route, "codex-session-start", `${JSON.stringify(args)} stays acquirable`);
    }

    // A declined acquisition composes exactly the legacy argv with no marker.
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const conflict = ["-c", "hooks.SessionStart=[{type=\"command\",command=\"operator.sh\"}]"];
    const launcher = createNativeCliLauncher(configWith({
      op: { adapter: "codex-cli", command: cli, args: conflict, review: {} },
    }), { platform: LAUNCHER_PLATFORM });
    const descriptor = await launcher("codex", {
      workspace,
      env: { PATH: bin, HOME: "/operator/home" },
      targetId: "external:op",
      nativeHook: { bootstrap: bootstrapFor("codex") },
    });
    const hook = owned.track(descriptor.nativeHook);
    assert.deepEqual(descriptor.args, [...conflict, "--no-daemon"]);
    assert.equal(unavailable(hook).reason, "operator-hook-override");
    assert.equal(descriptor.env[NATIVE_HOOK_BOOTSTRAP_ENV], undefined, "a declined row carries no marker");
    assert.equal(descriptor.env.HERDR_ENV, "1", "the existing clipboard marker is unaffected");
  });
});

// ---------------------------------------------------------------------------
// Environment marker, role, and identity rules
// ---------------------------------------------------------------------------

test("the fresh marker is the only bootstrap the child can see, and a worker role is rejected before any artifact", async () => {
  await fixture(async (_root, bin, owned) => {
    await fakeExecutable(join(bin, cliFileName("claude")));
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const stale = JSON.stringify(bootstrapFor("claude", "b".repeat(64)));
    const launcher = createNativeCliLauncher(configWith({}), { platform: LAUNCHER_PLATFORM });

    const armed = await launcher("claude", {
      workspace,
      env: { PATH: bin, HOME: "/operator/home", [NATIVE_HOOK_BOOTSTRAP_ENV]: stale },
      nativeHook: { bootstrap: bootstrapFor("claude"), claudeStatusLine: true },
    });
    const hook = prepared(owned.track(armed.nativeHook));
    // Exactly one spelling, holding THIS launch's fresh bootstrap.
    const markerNames = Object.keys(armed.env).filter((name) => /NATIVE_HOOK_BOOTSTRAP/i.test(name));
    assert.deepEqual(markerNames, [NATIVE_HOOK_BOOTSTRAP_ENV]);
    const carried = JSON.parse(armed.env[NATIVE_HOOK_BOOTSTRAP_ENV]!) as NativeHookBootstrap;
    assert.equal(carried.token, TOKEN);
    assert.notEqual(carried.token, "b".repeat(64), "an inherited marker never survives");
    assert.equal(carried.backend, "claude");
    assert.equal(carried.instanceId, INSTANCE_ID);
    assert.equal(carried.claudeStatusLineOrdering, hook.claudeStatusLinePrepared);
    assert.equal(armed.env[NATIVE_HOOK_BOOTSTRAP_ENV], hook.environment[NATIVE_HOOK_BOOTSTRAP_ENV]);
    // Native inheritance survives.
    assert.equal(armed.env.HOME, "/operator/home");
    await hook.lease.cleanup();

    // A worker role is refused by the launch adapter, and by the preparation
    // itself before it could touch the filesystem. Each probe records any
    // outcome it unexpectedly returns, so a regression still fails the
    // rejection assertion and its lease is still released by teardown.
    await assert.rejects(
      async () => {
        owned.track((await launcher("claude", { workspace, env: { PATH: bin, [RUNTIME_ROLE_ENV]: "executor" }, nativeHook: { bootstrap: bootstrapFor("claude") } })).nativeHook);
      },
      new RegExp(RUNTIME_ROLE_ENV, "u"),
    );
    const before = hookArtifactRootCount();
    await assert.rejects(
      async () => {
        owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { env: { [RUNTIME_ROLE_ENV]: "executor" } })));
      },
      new RegExp(RUNTIME_ROLE_ENV, "u"),
    );
    assert.equal(hookArtifactRootCount(), before, "a rejected worker-role preparation stages nothing");

    // A cross-backend or malformed bootstrap is a refusal, never a partial arming.
    await assert.rejects(
      async () => {
        owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { bootstrap: bootstrapFor("codex") })));
      },
      /cannot arm a claude launch/u,
    );
    await assert.rejects(
      async () => {
        owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { bootstrap: { ...bootstrapFor("claude"), token: "nope" } as never })));
      },
      /malformed/u,
    );
    assert.equal(hookArtifactRootCount(), before, "a refused bootstrap stages nothing either");
  });
});

test("with no hook option the descriptor stays exactly what it was: no flag, no marker, no artifact", async () => {
  await fixture(async (_root, bin, owned) => {
    await fakeExecutable(join(bin, cliFileName("claude")));
    await fakeExecutable(join(bin, cliFileName("codex")));
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const configured = ["--model", "opus", "--", "--settings", "--plugin-dir", "-p", "100% & echo PWNED"];
    const launcher = createNativeCliLauncher(configWith({
      op: { adapter: "claude-cli", command: join(bin, cliFileName("claude")), args: configured, review: {} },
    }), { platform: LAUNCHER_PLATFORM });
    const before = hookArtifactRootCount();

    const plain = await launcher("claude", { workspace, env: { PATH: bin }, targetId: "external:op" });
    assert.equal(owned.track(plain.nativeHook), undefined);
    assert.deepEqual(plain.args, configured);
    assert.equal(plain.env[NATIVE_HOOK_BOOTSTRAP_ENV], undefined);

    const plainCodex = await createNativeCliLauncher(configWith({}), { platform: LAUNCHER_PLATFORM })("codex", { workspace, env: { PATH: bin } });
    assert.equal(owned.track(plainCodex.nativeHook), undefined);
    assert.deepEqual(plainCodex.args, ["--no-daemon"]);
    assert.equal(plainCodex.env.HERDR_ENV, "1");
    assert.equal(plainCodex.env[NATIVE_HOOK_BOOTSTRAP_ENV], undefined);
    assert.equal(hookArtifactRootCount(), before, "an unarmed launch creates nothing");
  });
});

test("generated flags land in real option position and every operator token after -- stays literal", async () => {
  await fixture(async (_root, bin, owned) => {
    await fakeExecutable(join(bin, cliFileName("claude")));
    await fakeExecutable(join(bin, cliFileName("codex")));
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const configured = ["--model", "opus", "--", "--settings", "--plugin-dir", "-p", "100% & echo PWNED"];
    const launcher = createNativeCliLauncher(configWith({
      op: { adapter: "claude-cli", command: join(bin, cliFileName("claude")), args: configured, review: {} },
    }), { platform: LAUNCHER_PLATFORM });
    const descriptor = await launcher("claude", {
      workspace,
      env: { PATH: bin },
      targetId: "external:op",
      nativeHook: { bootstrap: bootstrapFor("claude") },
    });
    const hook = prepared(owned.track(descriptor.nativeHook));
    // The operator carries `--settings`, but only past the terminator, so it is
    // prompt data and the settings-file route stays available.
    assert.equal(hook.route, "claude-settings-file");
    const terminator = descriptor.args.indexOf("--");
    assert.ok(terminator > 0);
    assert.deepEqual(descriptor.args.slice(terminator), configured.slice(2), "nothing past the terminator moved or changed");
    assert.deepEqual(descriptor.args.slice(terminator - 2, terminator), [...hook.args], "the generated flag sits in option position, before the terminator");
    await hook.lease.cleanup();

    // A value-taking option still missing its operand keeps the flag ahead of it.
    const danglingLauncher = createNativeCliLauncher(configWith({
      op: { adapter: "codex-cli", command: join(bin, cliFileName("codex")), args: ["--profile"], review: {} },
    }), { platform: LAUNCHER_PLATFORM });
    const codex = await danglingLauncher("codex", {
      workspace,
      env: { PATH: bin },
      targetId: "external:op",
      nativeHook: { bootstrap: bootstrapFor("codex") },
    });
    const codexHook = prepared(owned.track(codex.nativeHook));
    assert.deepEqual(codex.args.slice(0, 4), ["--no-daemon", "-c", codexHook.args[1], "--profile"]);
    await codexHook.lease.cleanup();
  });
});

test("a Windows .cmd CLI carries the generated hook flags through the one batch escaping path", async () => {
  await fixture(async (_root, bin, owned) => {
    const shim = join(bin, "codex.cmd");
    await writeFile(shim, "@echo off\r\n");
    await chmod(shim, 0o755);
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const node = join(bin, "node.exe");
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const trusted = "Z:\\Fixture Windows Root\\System32\\cmd.exe";
    const shipped = helperModule.resolveTrustedWindowsCmd;
    helperModule.resolveTrustedWindowsCmd = () => trusted;
    try {
      const launcher = createNativeCliLauncher(configWith({
        op: { adapter: "codex-cli", command: shim, args: ["--profile", "100% & echo PWNED"], review: {} },
      }), {
        platform: "win32",
        parentEnvironment: { SystemRoot: "Z:\\Fixture Windows Root" },
      });
      const descriptor = await launcher("codex", {
        workspace,
        env: { PATH: bin },
        targetId: "external:op",
        nativeHook: { bootstrap: bootstrapFor("codex") },
      });
      const hook = prepared(owned.track(descriptor.nativeHook));
      // The generated flag is part of argv before escaping, so the batch text
      // quotes it like every other token and the percent carrier still covers
      // the whole line.
      const argv = ["--profile", "100% & echo PWNED", "--no-daemon", ...hook.args];
      const carriers = Object.keys(descriptor.env).filter((name) => /^PRG_NATIVE_BATCH_PCT_\d+$/u.test(name));
      assert.equal(carriers.length, 1);
      const carrier = carriers[0]!;
      const quote = (token: string): string => helperModule.cmdQuote(token.replace(/%/gu, `%${carrier}%`));
      assert.equal(descriptor.commandLine,
        `/d /s /v:off /c "set "${carrier}=" & ${[shim, ...argv].map(quote).join(" ")}"`,
        "the hook flag is quoted by the shipped cmdQuote and never escapes the batch line");
      assert.equal(descriptor.env[carrier], "%");
      // The marker rides in the environment, never in the command text.
      assert.ok(!descriptor.commandLine.includes(TOKEN));
      assert.ok(descriptor.env[NATIVE_HOOK_BOOTSTRAP_ENV]!.includes(TOKEN));
      assert.deepEqual(Object.keys(descriptor.env).filter((name) => /NATIVE_HOOK_BOOTSTRAP/i.test(name)), [NATIVE_HOOK_BOOTSTRAP_ENV]);
      // A Windows Codex hook command carries the platform-specific form too.
      assert.ok(hook.args[1]!.includes("commandWindows="), "the provider's own Windows command field is used");
      await hook.lease.cleanup();
    } finally {
      helperModule.resolveTrustedWindowsCmd = shipped;
    }
  });
});

test("a Codex hook command that cannot be delivered faithfully by the provider shell is declined, not approximated", async () => {
  await fixture(async (_root, bin, owned) => {
    const relay = join(bin, "relay %PRG% name.js");
    await writeFile(relay, "// never invoked\n");
    const outcome = unavailable(owned.track(await prepareNativeHookLaunch(preparationInput("codex", [], {
      platform: "win32",
      windowsCommandQuoter: helperModule.cmdQuote,
      entrypoints: { nodeExecutable: process.execPath, relayEntry: relay },
    }))));
    assert.equal(outcome.reason, "unsafe-command-quoting");

    // The POSIX provider shell single-quotes everything, so the same path is
    // faithful there.
    const posix = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], {
      entrypoints: { nodeExecutable: process.execPath, relayEntry: relay },
    }))));
    const staged = JSON.parse(readFileSync(posix.args[1]!, "utf8")) as {
      hooks: Record<string, { hooks: { command: string; args: string[] }[] }[]>;
    };
    assert.deepEqual(staged.hooks.Stop![0]!.hooks[0]!.args, [relay]);
    await posix.lease.cleanup();
  });
});

test("a Windows Claude launch keeps literal % and ! paths as exec-form data and needs no command quoter", async () => {
  await fixture(async (_root, bin, owned) => {
    // cmd would expand these in a shell command string; Claude's exec form
    // spawns the file directly with these exact argument bytes, so they are
    // ordinary data and must survive untouched on both routes.
    const node = join(bin, "node 100% & !PRG!.exe");
    const relay = join(bin, "native-hook-relay 100% & !PRG!.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: node, relayEntry: relay };
    const statusLineRequested = {
      platform: "win32" as const, claudeStatusLine: true, entrypoints,
      bootstrap: { ...bootstrapFor("claude"), claudeStatusLineOrdering: true as const },
    };
    const settings = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], statusLineRequested))));
    const plugin = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", ["--settings", "/op/s.json"], statusLineRequested))));
    assert.equal(settings.route, "claude-settings-file");
    assert.equal(plugin.route, "claude-plugin-dir");
    for (const [outcome, file] of [
      [settings, settings.args[1]!] as const,
      [plugin, join(plugin.args[1]!, "hooks", "hooks.json")] as const,
    ]) {
      const staged = JSON.parse(readFileSync(file, "utf8")) as {
        hooks: Record<string, { hooks: { type: string; command: string; args: string[] }[] }[]>;
      };
      assert.deepEqual(Object.keys(staged), ["hooks"]);
      assert.equal(outcome.claudeStatusLinePrepared, undefined);
      assert.deepEqual(parseNativeHookBootstrapEnv(outcome.environment[NATIVE_HOOK_BOOTSTRAP_ENV]), bootstrapFor("claude"));
      for (const event of CLAUDE_NATIVE_HOOK_EVENTS) {
        const entry = staged.hooks[event]![0]!.hooks[0]!;
        assert.equal(entry.type, "command");
        assert.equal(entry.command, node, "the executable path is exact data, not shell text");
        assert.deepEqual(entry.args, [relay], "the relay path is exact data, not shell text");
      }
      await outcome.lease.cleanup();
    }
  });
});

test("a Claude launch whose descriptor construction fails rolls its staged artifacts back", async () => {
  await fixture(async (_root, bin, owned) => {
    const shim = join(bin, "claude.cmd");
    await writeFile(shim, "@echo off\r\n");
    await chmod(shim, 0o755);
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const shipped = helperModule.resolveTrustedWindowsCmd;
    // A .cmd child needs the one trusted cmd.exe; without it the launch is
    // refused AFTER a Claude preparation staged its artifacts.
    helperModule.resolveTrustedWindowsCmd = () => null;
    try {
      const launcher = createNativeCliLauncher(configWith({
        op: { adapter: "claude-cli", command: shim, args: [], review: {} },
      }), {
        platform: "win32",
        parentEnvironment: { SystemRoot: "Z:\\Fixture Windows Root" },
      });
      const before = hookArtifactRootCount();
      await assert.rejects(
        async () => {
          // An unexpectedly armed descriptor fails the rejection assertion,
          // and its recorded lease is still released by teardown.
          owned.track((await launcher("claude", {
            workspace,
            env: { PATH: bin },
            targetId: "external:op",
            nativeHook: { bootstrap: bootstrapFor("claude") },
          })).nativeHook);
        },
        /cmd\.exe/u,
      );
      assert.equal(hookArtifactRootCount(), before,
        "the caller received no descriptor, so the prepared lease was released rather than orphaned");
    } finally {
      helperModule.resolveTrustedWindowsCmd = shipped;
    }
  });
});

test("a missing hook entrypoint leaves the row unknown instead of failing the operator's launch", async () => {
  await fixture(async (_root, bin, owned) => {
    await fakeExecutable(join(bin, cliFileName("claude")));
    const workspace = join(_root, "workspace");
    await mkdir(workspace);
    const outcome = unavailable(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], {
      entrypoints: { nodeExecutable: process.execPath, relayEntry: join(bin, "not-compiled.js") },
    }))));
    assert.equal(outcome.reason, "hook-entry-unavailable");
    // In the real layout the compiled relay entry sits beside this module's own
    // directory, so production arming never depends on a fixture.
    const compiledRelay = join(__dirname, "..", "src", "session-host", "native-hook-relay.js");
    assert.ok(statSync(compiledRelay).isFile(), `${compiledRelay} must exist for production arming`);
    const launcher: NativeCliLauncher = createNativeCliLauncher(configWith({}), { platform: process.platform });
    const descriptor = await launcher("claude", {
      workspace,
      env: { PATH: bin, HOME: "/operator/home" },
      nativeHook: { bootstrap: bootstrapFor("claude") },
    });
    const hook = prepared(owned.track(descriptor.nativeHook));
    assert.equal(hook.route, "claude-settings-file");
    await hook.lease.cleanup();
  });
});

// ---------------------------------------------------------------------------
// Opt-in Windows protected staging through the launch-artifact lease. The
// structural cases run everywhere and stage nothing; the native cases run only
// on a real Windows host, against a uniquely named private tree this test
// creates directly under LOCALAPPDATA through the production protected creator
// (the production ancestry rule refuses a host temp directory that grants other
// principals write access), and remove exactly that tree, by recorded identity.
// ---------------------------------------------------------------------------

const PROTECTED_ROOT = "C:\\PrgSynthetic\\state";
const PROTECTED_SEED = `${PROTECTED_ROOT}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\0123456789abcdef0123456789abcdef.seed.json`;
const PROTECTED_ENTRYPOINTS = {
  nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
  relayEntry: "C:\\prg\\dist\\src\\session-host\\native-hook-relay.js",
};
const NATIVE_PROTECTED_SKIP = process.platform === "win32" ? false : "the Windows launch-artifact lease requires a real Windows host";

test("protected staging: every rendered observer artifact fits the lease's closed observer schema and stays marked", () => {
  const routeArgv = [NATIVE_CLAUDE_ATTACH_ROUTE_ARG, PROTECTED_SEED];
  const statusLine = renderWindowsClaudeStatusLineCommand(PROTECTED_ENTRYPOINTS, PROTECTED_SEED);
  assert.ok(statusLine !== undefined);
  const cases = [
    ["claude-settings-file", statusLine],
    ["claude-settings-file", undefined],
    ["claude-plugin-dir", undefined],
  ] as const;
  for (const [route, command] of cases) {
    const envelope = claudeObserverLaunchArtifactEnvelope(route, PROTECTED_ENTRYPOINTS, command, routeArgv);
    assert.deepEqual(validateWindowsLaunchArtifactEnvelope("native-hook-observer", envelope),
      { ok: true, kind: route === "claude-settings-file" ? "claude-settings" : "claude-plugin" }, `${route} ${String(command)}`);
    const text = envelope.kind === "claude-plugin" ? envelope.hooks : envelope.text;
    const staged = JSON.parse(text) as {
      hooks: Record<string, { hooks: { args: string[] }[] }[]>;
      statusLine?: { command: string };
    };
    for (const event of CLAUDE_NATIVE_HOOK_EVENTS) {
      assert.deepEqual(staged.hooks[event]![0]!.hooks[0]!.args, [PROTECTED_ENTRYPOINTS.relayEntry, ...routeArgv], event);
    }
    if (command === undefined) assert.equal(staged.statusLine, undefined);
    else assert.equal(staged.statusLine?.command.endsWith(` ${NATIVE_CLAUDE_ATTACH_ROUTE_ARG} "${PROTECTED_SEED}"`), true);
    for (const secret of [TOKEN, INSTANCE_ID, GENERATION]) assert.ok(!JSON.stringify(envelope).includes(secret));
  }
  // The review lane's closed lane never admits the observer's settings file.
  assert.deepEqual(
    validateWindowsLaunchArtifactEnvelope("native-review-hook", claudeObserverLaunchArtifactEnvelope("claude-settings-file", PROTECTED_ENTRYPOINTS, undefined, routeArgv)),
    { ok: false, reason: "kind-not-permitted" },
  );
});

test("protected staging: the lease envelope carries exactly the bytes the default route stages", async () => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node");
    const relay = join(bin, "native-hook-relay.js");
    await fakeExecutable(node);
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: node, relayEntry: relay };
    const settings = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { entrypoints }))));
    const settingsEnvelope = claudeObserverLaunchArtifactEnvelope("claude-settings-file", entrypoints, undefined, []);
    assert.equal(settingsEnvelope.kind, "claude-settings");
    assert.equal(settingsEnvelope.name, "claude-hook-settings.json");
    assert.equal(readFileSync(settings.args[1]!, "utf8"), settingsEnvelope.text);
    assert.equal(settings.windowsProtectedArtifact, undefined, "the default route holds no lease");

    const plugin = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", ["--settings", "/op/s.json"], { entrypoints }))));
    const pluginEnvelope = claudeObserverLaunchArtifactEnvelope("claude-plugin-dir", entrypoints, undefined, []);
    assert.equal(pluginEnvelope.kind, "claude-plugin");
    if (pluginEnvelope.kind !== "claude-plugin") throw new Error("unreachable");
    assert.equal(pluginEnvelope.name, "claude-observer-plugin");
    assert.equal(plugin.args[1]!.endsWith(pluginEnvelope.name), true);
    assert.equal(readFileSync(join(plugin.args[1]!, ".claude-plugin", "plugin.json"), "utf8"), pluginEnvelope.manifest);
    assert.equal(readFileSync(join(plugin.args[1]!, "hooks", "hooks.json"), "utf8"), pluginEnvelope.hooks);
    await settings.lease.cleanup();
    await plugin.lease.cleanup();
  });
});

test("protected staging: the opt-in counts only as an own string data property", () => {
  assert.deepEqual(readWindowsProtectedArtifactRequest({}), { requested: false });
  assert.deepEqual(readWindowsProtectedArtifactRequest({ windowsProtectedArtifactStateRoot: undefined }), { requested: false });
  assert.deepEqual(readWindowsProtectedArtifactRequest({ windowsProtectedArtifactStateRoot: PROTECTED_ROOT }),
    { requested: true, stateRoot: PROTECTED_ROOT });
  assert.deepEqual(readWindowsProtectedArtifactRequest({ windowsProtectedArtifactStateRoot: 42 }), { requested: true, stateRoot: undefined });
  const inherited = Object.create({ windowsProtectedArtifactStateRoot: PROTECTED_ROOT }) as object;
  assert.deepEqual(readWindowsProtectedArtifactRequest(inherited), { requested: true, stateRoot: undefined });
  let reads = 0;
  const accessor = {};
  Object.defineProperty(accessor, "windowsProtectedArtifactStateRoot", { enumerable: true, get: () => { reads += 1; return PROTECTED_ROOT; } });
  assert.deepEqual(readWindowsProtectedArtifactRequest(accessor), { requested: true, stateRoot: undefined });
  assert.equal(reads, 0, "an accessor is refused without running it");
  assert.deepEqual(readWindowsProtectedArtifactRequest(new Proxy({ windowsProtectedArtifactStateRoot: PROTECTED_ROOT }, {})),
    { requested: true, stateRoot: undefined });
  // A proxy can never prove the option absent, and none of its traps runs.
  let traps = 0;
  const counting: ProxyHandler<object> = new Proxy({}, { get: () => { traps += 1; return undefined; } });
  assert.deepEqual(readWindowsProtectedArtifactRequest(new Proxy({}, counting)), { requested: true, stateRoot: undefined });
  const concealingPrototype = Object.create(new Proxy({}, counting)) as object;
  assert.deepEqual(readWindowsProtectedArtifactRequest(concealingPrototype), { requested: true, stateRoot: undefined });
  // An own root does not excuse a proxied prototype, which could supply the seed mark.
  // (`defineProperty`, not assignment: `[[Set]]` would itself consult the proxy's `set` trap.)
  const ownRootOverProxy = Object.defineProperty(Object.create(new Proxy({}, counting)) as object, "windowsProtectedArtifactStateRoot", {
    value: PROTECTED_ROOT, enumerable: true, configurable: true, writable: true,
  });
  assert.deepEqual(readWindowsProtectedArtifactRequest(ownRootOverProxy), { requested: true, stateRoot: undefined });
  assert.equal(traps, 0, "no proxy trap ran");
  assert.deepEqual(readWindowsProtectedArtifactRequest(Object.create(null) as object), { requested: false });
  assert.deepEqual(readWindowsProtectedArtifactRequest(Object.create({ unrelated: 1 }) as object), { requested: false });
});

test("protected staging: an opt-in a proxy conceals still declines, with no temp write or lease", async (t) => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node.exe");
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const base = preparationInput("claude", [], {
      platform: "win32", entrypoints: { nodeExecutable: node, relayEntry: relay },
      claudeAttachRouteSeedPath: PROTECTED_SEED, windowsProtectedArtifactStateRoot: PROTECTED_ROOT,
    });
    // Every trap hides the opt-in and answers everything else faithfully.
    const conceal: ProxyHandler<NativeHookLaunchPreparationInput> = {
      get: (target, key) => (key === "windowsProtectedArtifactStateRoot" ? undefined : Reflect.get(target, key)),
      has: (target, key) => key !== "windowsProtectedArtifactStateRoot" && Reflect.has(target, key),
      getOwnPropertyDescriptor: (target, key) =>
        (key === "windowsProtectedArtifactStateRoot" ? undefined : Reflect.getOwnPropertyDescriptor(target, key)),
    };
    const { windowsProtectedArtifactStateRoot: _hidden, ...ownFields } = base;
    const viaPrototype = Object.assign(
      Object.create(new Proxy({ windowsProtectedArtifactStateRoot: PROTECTED_ROOT } as NativeHookLaunchPreparationInput, conceal)) as NativeHookLaunchPreparationInput,
      ownFields,
    );
    const fs = require("node:fs") as typeof import("node:fs");
    const leaseModule = require("../src/session-host/native-windows-launch-artifact-lease") as typeof import("../src/session-host/native-windows-launch-artifact-lease");
    const createRoot = t.mock.method(fs, "mkdtempSync");
    const openLease = t.mock.method(leaseModule, "openWindowsLaunchArtifactLease");
    try {
      // An ordinary input whose `env` getter erases the opt-in once read: the
      // entry-time snapshot still sees the (unusable) root and declines.
      const erasing = { ...base, windowsProtectedArtifactStateRoot: "" } as NativeHookLaunchPreparationInput;
      Object.defineProperty(erasing, "env", {
        enumerable: true,
        configurable: true,
        get: () => {
          Reflect.deleteProperty(erasing, "windowsProtectedArtifactStateRoot");
          return {};
        },
      });
      // An ordinary input with an own root and NO own seed, whose `env` getter
      // installs a proxy prototype supplying the matching seed only after the
      // entry-time snapshot: the late mark is never read, and the request stays unmarked.
      let seedReads = 0;
      const { claudeAttachRouteSeedPath: _seed, ...unmarkedFields } = base;
      const lateMark = { ...unmarkedFields } as NativeHookLaunchPreparationInput;
      Object.defineProperty(lateMark, "env", {
        enumerable: true,
        configurable: true,
        get: () => {
          Object.setPrototypeOf(lateMark, new Proxy({}, {
            get: (target, key) => {
              if (key !== "claudeAttachRouteSeedPath") return Reflect.get(target, key);
              seedReads += 1;
              return PROTECTED_SEED;
            },
          }));
          return {};
        },
      });
      for (const [name, input] of [
        ["proxied input", new Proxy(base, conceal)],
        ["proxied prototype", viaPrototype],
        ["getter-erased opt-in", erasing],
        ["late proxy-prototype seed", lateMark],
      ] as const) {
        const outcome = unavailable(owned.track(await prepareNativeHookLaunch(input)));
        assert.equal(outcome.reason, "protected-artifact-unavailable", name);
        assert.equal(createRoot.mock.callCount(), 0, `${name}: no temporary root`);
        assert.equal(openLease.mock.callCount(), 0, `${name}: no lease`);
      }
      assert.equal(seedReads, 0, "the late proxy-prototype seed was never read");
    } finally {
      createRoot.mock.restore();
      openLease.mock.restore();
    }
  });
});

test("protected staging: a request that cannot be honored declines before any temp write or lease", async (t) => {
  await fixture(async (_root, bin, owned) => {
    const node = join(bin, "node.exe");
    const relay = join(bin, "native-hook-relay.js");
    await writeFile(node, "x");
    await writeFile(relay, "// never invoked\n");
    const entrypoints = { nodeExecutable: node, relayEntry: relay };
    const otherSeed = `C:\\PrgOther\\state\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\0123456789abcdef0123456789abcdef.seed.json`;
    const cases: Array<{ name: string; backend?: "claude" | "codex"; reason?: string; input: Partial<NativeHookLaunchPreparationInput> }> = [
      { name: "POSIX descriptor", input: { platform: "darwin", windowsProtectedArtifactStateRoot: PROTECTED_ROOT } },
      { name: "unmarked Windows launch", input: { windowsProtectedArtifactStateRoot: PROTECTED_ROOT } },
      { name: "seed of another root", input: { windowsProtectedArtifactStateRoot: PROTECTED_ROOT, claudeAttachRouteSeedPath: otherSeed } },
      {
        name: "non-canonical root spelling",
        input: { windowsProtectedArtifactStateRoot: "c:\\PrgSynthetic\\state", claudeAttachRouteSeedPath: PROTECTED_SEED.replace("C:", "c:") },
      },
      { name: "root with trailing separator", input: { windowsProtectedArtifactStateRoot: `${PROTECTED_ROOT}\\`, claudeAttachRouteSeedPath: PROTECTED_SEED } },
      { name: "Codex backend", backend: "codex", input: { windowsProtectedArtifactStateRoot: PROTECTED_ROOT } },
      { name: "non-string option", input: { windowsProtectedArtifactStateRoot: 7 as unknown as string, claudeAttachRouteSeedPath: PROTECTED_SEED } },
      {
        name: "malformed seed",
        reason: "attach-route-locator-unusable",
        input: { windowsProtectedArtifactStateRoot: PROTECTED_ROOT, claudeAttachRouteSeedPath: PROTECTED_SEED.replace(".seed.json", ".json") },
      },
      ...(process.platform === "win32" ? [] : [{
        name: "valid request on a non-Windows host",
        input: { windowsProtectedArtifactStateRoot: PROTECTED_ROOT, claudeAttachRouteSeedPath: PROTECTED_SEED },
      }]),
    ];
    const fs = require("node:fs") as typeof import("node:fs");
    const leaseModule = require("../src/session-host/native-windows-launch-artifact-lease") as typeof import("../src/session-host/native-windows-launch-artifact-lease");
    const createRoot = t.mock.method(fs, "mkdtempSync");
    const openLease = t.mock.method(leaseModule, "openWindowsLaunchArtifactLease");
    try {
      for (const caseOf of cases) {
        const outcome = unavailable(owned.track(await prepareNativeHookLaunch(preparationInput(caseOf.backend ?? "claude", [], {
          platform: "win32", claudeStatusLine: true, entrypoints, ...caseOf.input,
        }))));
        assert.equal(outcome.reason, caseOf.reason ?? "protected-artifact-unavailable", caseOf.name);
        assert.equal(outcome.rollback, undefined, caseOf.name);
        assert.equal(createRoot.mock.callCount(), 0, `${caseOf.name}: no temporary root`);
        assert.equal(openLease.mock.callCount(), 0, `${caseOf.name}: no lease`);
      }
      // The inherited form of the same request is refused too.
      const inherited = Object.assign(
        Object.create({ windowsProtectedArtifactStateRoot: PROTECTED_ROOT }) as NativeHookLaunchPreparationInput,
        preparationInput("claude", [], { platform: "win32", entrypoints, claudeAttachRouteSeedPath: PROTECTED_SEED }),
      );
      assert.equal(unavailable(owned.track(await prepareNativeHookLaunch(inherited))).reason, "protected-artifact-unavailable");
      assert.equal(createRoot.mock.callCount(), 0);
      assert.equal(openLease.mock.callCount(), 0);
      // The same watch does see the default route stage, so the zeros above are real.
      const ordinary = prepared(owned.track(await prepareNativeHookLaunch(preparationInput("claude", [], { platform: "win32", entrypoints }))));
      assert.ok(createRoot.mock.callCount() > 0);
      assert.equal(ordinary.windowsProtectedArtifact, undefined);
      await ordinary.lease.cleanup();
    } finally {
      createRoot.mock.restore();
      openLease.mock.restore();
    }
  });
});

interface ProtectedTree {
  readonly tree: string;
  readonly stateRoot: string;
  readonly entrypoints: { readonly nodeExecutable: string; readonly relayEntry: string };
  seedFor(stateRoot: string): string;
}

/**
 * One disposable parent directly under LOCALAPPDATA, owned because
 * `mkdtempSync` created it exclusively, holding two synthetic entrypoint files
 * and a protected `state` child: the lease's state root, made separately by the
 * production protected creator. Teardown releases every registered cleanup
 * first (the lease deletes nothing), then removes exactly the owned parent, by
 * its recorded identity and never through a link.
 */
function protectedTree(t: { after: (fn: () => Promise<void> | void) => void }, cleanups: Array<() => Promise<unknown>>): ProtectedTree {
  const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
    createPrivateStateDirectory: (target: string) => { outcome: string };
  };
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== "string" || localAppData.length === 0) throw new Error("native protected fixtures need LOCALAPPDATA");
  // The disposable parent is OWNED because `mkdtempSync` created it exclusively
  // (a fresh unique name; an existing one fails). Ownership comes from that
  // exclusive creation, and the recorded identity only guards the removal path.
  // Teardown is registered before the protected creator runs for the child.
  const tree = mkdtempSync(join(realpathSync.native(localAppData), "prg-nhp-"));
  const identity = lstatSync(tree, { bigint: true });
  assert.ok(!identity.isSymbolicLink() && identity.isDirectory());
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    const current = lstatSync(tree, { bigint: true });
    assert.ok(!current.isSymbolicLink() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
    rmSync(tree, { recursive: true, force: false });
  });
  // The protected state root is a child of the owned parent, made by the
  // production protected creator and required to be `created-protected`.
  const stateRoot = join(tree, "state");
  assert.equal(creator.createPrivateStateDirectory(stateRoot).outcome, "created-protected");
  const nodeExecutable = join(tree, "node.exe");
  const relayEntry = join(tree, "native-hook-relay.js");
  writeFileSync(nodeExecutable, "x");
  writeFileSync(relayEntry, "// never invoked\n");
  return {
    tree,
    stateRoot,
    entrypoints: { nodeExecutable, relayEntry },
    seedFor: (root) => join(root, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, "0123456789abcdef0123456789abcdef.seed.json"),
  };
}

test("native: an honored observer request stages only under one exact lease proof and retains it honestly", { skip: NATIVE_PROTECTED_SKIP }, async (t) => {
  const cleanups: Array<() => Promise<unknown>> = [];
  const fixtureTree = protectedTree(t, cleanups);
  const { stateRoot, entrypoints } = fixtureTree;
  const seed = fixtureTree.seedFor(stateRoot);
  const fs = require("node:fs") as typeof import("node:fs");
  const createRoot = t.mock.method(fs, "mkdtempSync");
  try {
    const request = {
      platform: "win32" as const,
      claudeStatusLine: true,
      entrypoints,
      claudeAttachRouteSeedPath: seed,
      windowsProtectedArtifactStateRoot: stateRoot,
      bootstrap: { ...bootstrapFor("claude"), claudeStatusLineOrdering: true as const },
    };
    const settings = prepared(await prepareNativeHookLaunch(preparationInput("claude", [], request)));
    cleanups.push(() => settings.lease.cleanup());
    const held = settings.windowsProtectedArtifact;
    assert.ok(held !== undefined, "the prepared outcome holds the lease and its proof");
    const leaseName = held.lease.leaseName;
    assert.ok(leaseName.startsWith(WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX));
    assert.deepEqual(readdirSync(stateRoot), [leaseName], "the lease is the only thing created under the root");
    const leaseRoot = join(stateRoot, leaseName);
    const settingsPath = join(leaseRoot, "claude-hook-settings.json");
    assert.equal(settings.route, "claude-settings-file");
    assert.deepEqual(settings.args, ["--settings", settingsPath]);
    assert.ok(Object.isFrozen(settings.args), "the args are the proof's own frozen operand");
    assert.equal(settings.lease.root, leaseRoot);
    assert.deepEqual(Object.keys(settings.environment), [], "no inline credential");
    assert.deepEqual(verifyWindowsLaunchArtifactProof(held.proof, {
      lease: held.lease, lane: "native-hook-observer", stateRoot, operand: settings.args,
    }), { ok: true });
    // The exact bytes the default route would have staged, marked everywhere.
    const statusLine = renderWindowsClaudeStatusLineCommand(entrypoints, seed);
    const envelope = claudeObserverLaunchArtifactEnvelope("claude-settings-file", entrypoints, statusLine,
      [NATIVE_CLAUDE_ATTACH_ROUTE_ARG, seed]);
    if (envelope.kind === "claude-plugin") throw new Error("unreachable");
    assert.equal(readFileSync(settingsPath, "utf8"), envelope.text);
    assert.equal(settings.claudeStatusLinePrepared, statusLine === undefined ? undefined : true);

    const plugin = prepared(await prepareNativeHookLaunch(preparationInput("claude", ["--settings", "C:\\op\\s.json"], request)));
    cleanups.push(() => plugin.lease.cleanup());
    const pluginHeld = plugin.windowsProtectedArtifact;
    assert.ok(pluginHeld !== undefined);
    const pluginRoot = join(stateRoot, pluginHeld.lease.leaseName, "claude-observer-plugin");
    assert.equal(plugin.route, "claude-plugin-dir");
    assert.deepEqual(plugin.args, ["--plugin-dir", pluginRoot]);
    const hooks = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8")) as {
      hooks: Record<string, { hooks: { args: string[] }[] }[]>;
    };
    for (const event of CLAUDE_NATIVE_HOOK_EVENTS) {
      assert.deepEqual(hooks.hooks[event]![0]!.hooks[0]!.args, [entrypoints.relayEntry, NATIVE_CLAUDE_ATTACH_ROUTE_ARG, seed], event);
    }
    assert.equal(createRoot.mock.callCount(), 0, "no temporary root on the protected route");

    // Cleanup releases the lease, deletes nothing, and says so.
    const cleanup = await settings.lease.cleanup();
    assert.deepEqual(cleanup.removed, []);
    assert.deepEqual(cleanup.preserved, [settingsPath, leaseRoot]);
    assert.equal(cleanup.windowsProtectedArtifactReceipt?.complete, false);
    assert.equal(cleanup.windowsProtectedArtifactReceipt?.blocker, WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER);
    assert.ok(existsSync(settingsPath), "the retained file is still there, as reported");
    assert.equal(await settings.lease.cleanup(), cleanup, "cleanup is idempotent");
    assert.deepEqual(verifyWindowsLaunchArtifactProof(held.proof, {
      lease: held.lease, lane: "native-hook-observer", stateRoot, operand: settings.args,
    }), { ok: false, reason: "released" });
    assert.deepEqual((await plugin.lease.cleanup()).preserved.length, 6, "plugin dir, two subdirectories, two files, lease root");
  } finally {
    createRoot.mock.restore();
  }
});

test("native: a real protected root with another root's seed refuses without opening a lease", { skip: NATIVE_PROTECTED_SKIP }, async (t) => {
  const cleanups: Array<() => Promise<unknown>> = [];
  const fixtureTree = protectedTree(t, cleanups);
  const { stateRoot, entrypoints } = fixtureTree;
  const outcome = unavailable(await prepareNativeHookLaunch(preparationInput("claude", [], {
    platform: "win32",
    entrypoints,
    claudeAttachRouteSeedPath: fixtureTree.seedFor(join(fixtureTree.tree, "other")),
    windowsProtectedArtifactStateRoot: stateRoot,
  })));
  assert.equal(outcome.reason, "protected-artifact-unavailable");
  assert.deepEqual(readdirSync(stateRoot), [], "nothing was created under the root");
});
