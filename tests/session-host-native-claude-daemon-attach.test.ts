import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, lstatSync, realpathSync, renameSync, rmSync, utimesSync } from "node:fs";
import {
  appendFile, chmod, chown, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { join, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import {
  CLAUDE_AGENTS_INVENTORY_ARGS,
  CLAUDE_AGENTS_INVENTORY_CLEANUP_MS,
  CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES,
  CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS,
  CLAUDE_AGENTS_INVENTORY_TIMEOUT_MS,
  CLAUDE_ATTACH_SELECTION_MAX_AGE_MS,
  CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION,
  CLAUDE_VERSION_ARGS,
  assessNativeClaudeExecutable,
  buildNativeClaudeAttachInvocation,
  classifyNativeClaudeAgentsInventory,
  createOncePerResolutionAclProof,
  isClaudeDaemonAttachSupportedVersion,
  resolveNativeClaudeDaemonAttach,
  runBoundedNativeClaudeCommand,
  type NativeClaudeCommandRunOptions,
  type NativeClaudeCommandRunResult,
  type NativeClaudeCommandRunner,
  type NativeClaudeDaemonAttachOutcome,
  type NativeClaudeDaemonAttachRequest,
  type NativeClaudeExecutableIdentity,
  type NativeClaudeObjectState,
} from "../src/session-host/native-claude-daemon-attach";
import { plantDirectoryLink } from "./helpers/directory-link";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { preserveRequested, retainedFixtureBase } from "./helpers/scratch-fixture-base";

/**
 * #912: exact Claude background-job inventory and attach selection.
 *
 * Classifier and resolver cases use synthetic inventories shaped like the rows
 * Claude Code 2.1.334 assembles for `claude agents --json --all`, through a
 * synthetic runner; no Claude process runs. Runner cases spawn a private copy
 * of this test's own Node binary (a real native image, in a trusted private
 * temporary root) against throwaway fixture scripts; refused images are never
 * executed. Everything is removed afterwards.
 */

const SESSION = "0b6e3c1a-5f2d-4c8e-9a7b-1d2e3f405162";
const OTHER_SESSION = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const WORKSPACE = "/work/project";
const SHORT = "7c5dcf5d";
const TARGET = { sessionId: SESSION, workspace: WORKSPACE };
const VERIFIED = CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION;

function liveJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function classify(stdout: string): NativeClaudeDaemonAttachOutcome {
  return classifyNativeClaudeAgentsInventory(stdout, TARGET);
}

// --- Shared private fixtures (config directories, trusted native image). ---

let fixtureRoot = "";
let fixtureIdentity: NativeClaudeExecutableIdentity | undefined;
let configDir = "";
/** The resolver-facing spelling of the same real `configDir`: POSIX normalized-absolute. */
let resolverConfigDir = "";
/** Restores the original process cwd when the scratch root lives on another Windows volume. */
let restoreScratchCwd: (() => void) | undefined;
const NODE = realpathSync(process.execPath);
/** A private copy of the Node binary in a trusted (private, non-writable-by-others) directory. */
let trustedNode = "";
let trustedIdentity: NativeClaudeExecutableIdentity = { dev: 0n, ino: 1n };

before(async () => {
  // Unrelated entry churn in an ancestor (other test files create and remove
  // entries in the common scratch root in parallel) no longer invalidates the
  // path proof; this fixture still owns its own sibling root, so the churn and
  // authority-change cases below touch only directories it created.
  fixtureRoot = await mkdtemp(join(retainedFixtureBase(), "native-claude-daemon-attach-"));
  // The resolver admits only POSIX normalized-absolute configuration paths. A
  // Windows fixture spelling without a drive letter resolves against the
  // process's current drive, so when the scratch root lives on another volume
  // this file's process is scoped to the scratch drive (restored in after(),
  // including on the error path). The scratch itself is never redirected or
  // moved, and no fixture read ever happens before the identity proof below.
  if (process.platform === "win32") {
    const scratchDrive = /^[A-Za-z]:/.exec(resolve(fixtureRoot))?.[0];
    const cwdDrive = /^[A-Za-z]:/.exec(process.cwd())?.[0];
    if (scratchDrive !== undefined && cwdDrive !== undefined
      && scratchDrive.toUpperCase() !== cwdDrive.toUpperCase()) {
      const originalCwd = process.cwd();
      process.chdir(`${scratchDrive}\\`);
      restoreScratchCwd = () => { process.chdir(originalCwd); };
    }
  }
  const root = await lstat(fixtureRoot, { bigint: true });
  fixtureIdentity = { dev: root.dev, ino: root.ino };
  configDir = join(fixtureRoot, "cfg");
  await mkdir(configDir);
  await writeFile(join(configDir, ".claude.json"), "{}\n");
  // The resolver sees the same real directory spelled POSIX-normalized-absolute;
  // the native path above stays the spelling for every fixture write and cleanup.
  resolverConfigDir = posixResolverSpelling(configDir);
  if (process.platform === "linux" || process.platform === "darwin") {
    const bin = join(fixtureRoot, "bin");
    await mkdir(bin);
    // Exercise the real inventory runner with umask 0002 modes even on 0022 CI.
    await chmod(bin, 0o775);
    trustedNode = join(bin, "claude");
    await copyFile(NODE, trustedNode);
    await chmod(trustedNode, 0o775);
    const stats = await lstat(trustedNode, { bigint: true });
    trustedIdentity = { dev: stats.dev, ino: stats.ino };
  }
});

after(async () => {
  try {
    if (fixtureRoot === "") return;
    if (preserveRequested()) {
      console.info(`retained native Claude daemon fixture: ${fixtureRoot}`);
      return;
    }
    const root = await lstat(fixtureRoot, { bigint: true });
    assert.ok(root.isDirectory() && root.dev === fixtureIdentity?.dev && root.ino === fixtureIdentity.ino,
      `refusing cleanup of a changed native Claude daemon fixture: ${fixtureRoot}`);
    await rm(fixtureRoot, { recursive: true });
  } finally {
    restoreScratchCwd?.();
    restoreScratchCwd = undefined;
  }
});

async function freshConfig(name: string, content: string | null = "{}\n"): Promise<string> {
  const dir = join(fixtureRoot, name);
  await mkdir(dir);
  if (content !== null) await writeFile(join(dir, ".claude.json"), content);
  return dir;
}

/**
 * The exact same real directory in the only spelling the POSIX-only resolver
 * admits: normalized-absolute with forward slashes. On POSIX that is the
 * native path unchanged. On Windows the spelling drops the drive letter, so
 * it is rooted at the process's current drive — the scratch drive for this
 * file's whole run per the before() scoping. Identity is proved before any
 * use, never assumed: both spellings must resolve to the exact same native
 * path, and both no-follow bigint stats must report the same nonzero
 * device/inode pair. Anything else — including a spelling that would resolve
 * onto another volume — is refused instead of being speculatively read.
 */
function posixResolverSpelling(nativeDir: string): string {
  const native = resolve(nativeDir);
  const created = lstatSync(native, { bigint: true });
  assert.ok(created.isDirectory() && created.dev !== 0n && created.ino !== 0n,
    `resolver fixture is not a real directory with bigint identity: ${native}`);
  if (process.platform !== "win32") {
    assert.ok(posix.normalize(native) === native, `POSIX resolver fixture is not normalized: ${native}`);
    return native;
  }
  assert.ok(/^[A-Za-z]:\\/.test(native), `Windows resolver fixture is not drive-qualified: ${native}`);
  const spelling = `/${native.slice(3).split("\\").join("/")}`;
  assert.ok(posix.normalize(spelling) === spelling, `Windows resolver fixture spelling is not POSIX-normalized: ${spelling}`);
  assert.equal(resolve(spelling), native, `Windows resolver fixture spelling resolves elsewhere: ${spelling}`);
  const observed = lstatSync(spelling, { bigint: true });
  assert.ok(observed.isDirectory() && observed.dev === created.dev && observed.ino === created.ino
    && observed.dev !== 0n && observed.ino !== 0n,
    `Windows resolver fixture spelling is not the same real directory: ${spelling}`);
  return spelling;
}

// --- Classification ---

test("an exact live background job exposes only provider-printed status, state, and the short selector", () => {
  for (const status of ["idle", "busy", "waiting"] as const) {
    const outcome = classify(inventory(
      { pid: 1, cwd: WORKSPACE, kind: "interactive", startedAt: 1, sessionId: OTHER_SESSION, status: "busy" },
      liveJob({ status, state: status === "busy" ? "working" : status === "waiting" ? "blocked" : "done" }),
    ));
    assert.equal(outcome.outcome, "exact-live-job");
    if (outcome.outcome !== "exact-live-job") return;
    assert.deepEqual(outcome.selector, { kind: "short-id", value: SHORT });
    assert.equal(outcome.sessionId, SESSION);
    assert.equal(outcome.workspace, WORKSPACE);
    assert.equal(outcome.pid, 4242);
    assert.equal(outcome.providerStatus, status);
    assert.equal("waitingFor" in outcome, false, "no invented waitingFor");
    assert.equal("name" in outcome, false, "the session name is never exposed");
    assert.equal("providerVersion" in outcome, false, "a pure classification proves no build");
    assert.ok(Object.isFrozen(outcome) && Object.isFrozen(outcome.selector));
  }
  const waiting = classify(inventory(liveJob({ status: "waiting", state: "blocked", waitingFor: "permission prompt" })));
  assert.equal(waiting.outcome, "exact-live-job");
  if (waiting.outcome === "exact-live-job") {
    assert.equal(waiting.waitingFor, "permission prompt");
    assert.equal(waiting.providerState, "blocked");
  }
});

test("no row for the exact UUID is no-matching-live-job, never a title, short-id, or recency fallback", () => {
  assert.deepEqual(classify("[]\n"), { outcome: "no-matching-live-job", reason: "no-entry" });
  assert.deepEqual(classify(inventory(
    liveJob({ sessionId: OTHER_SESSION, startedAt: 9_999_999_999_999 }),
  )), { outcome: "no-matching-live-job", reason: "no-entry" });
  assert.deepEqual(classify(inventory(
    liveJob({ sessionId: OTHER_SESSION, name: SESSION }),
    { pid: 7, cwd: WORKSPACE, kind: "interactive", startedAt: 2, sessionId: OTHER_SESSION.replace("9f", "8f"), name: SHORT, status: "idle" },
  )), { outcome: "no-matching-live-job", reason: "no-entry" });
});

test("the exact job without a live process is no-matching-live-job (exact-job-not-live)", () => {
  const row = liveJob({ state: "done" });
  delete row.pid;
  delete row.status;
  assert.deepEqual(classify(inventory(row)), { outcome: "no-matching-live-job", reason: "exact-job-not-live" });
  for (const state of ["working", "blocked", "failed", "stopped"]) {
    assert.deepEqual(classify(inventory({ ...row, state })), { outcome: "no-matching-live-job", reason: "exact-job-not-live" });
  }
});

test("a row without a session UUID makes the answer unavailable, never absence and never attach", () => {
  const unattributed = { outcome: "unavailable", reason: "unattributed-session" };
  const liveNoSession = liveJob({ id: "0000aaaa" });
  delete liveNoSession.sessionId;
  // A live background job with a short id, positive pid, live status, and no sessionId.
  assert.deepEqual(classify(inventory(liveNoSession)), unattributed);
  // Even beside an exact, attachable match it could be a duplicate of the session.
  assert.deepEqual(classify(inventory(liveJob(), liveNoSession)), unattributed);
  const interactiveNoSession = { pid: 9, cwd: WORKSPACE, kind: "interactive", startedAt: 3, status: "busy" };
  assert.deepEqual(classify(inventory(interactiveNoSession)), unattributed);
  const exitedNoSession = { ...liveNoSession };
  delete exitedNoSession.pid;
  delete exitedNoSession.status;
  assert.deepEqual(classify(inventory(exitedNoSession)), unattributed);
});

test("the same UUID in another workspace is unavailable, not a match and not absence", () => {
  for (const cwd of ["/work/other", "/work/project/", "/work/project/sub", "/WORK/project"]) {
    assert.deepEqual(classify(inventory(liveJob({ cwd }))), { outcome: "unavailable", reason: "workspace-mismatch" });
  }
  const notLive = liveJob({ cwd: "/work/other" });
  delete notLive.pid;
  delete notLive.status;
  assert.deepEqual(classify(inventory(notLive)), { outcome: "unavailable", reason: "workspace-mismatch" });
});

test("duplicate or case-variant session UUIDs are ambiguous", () => {
  assert.deepEqual(classify(inventory(liveJob(), liveJob({ id: "0000aaaa" }))), { outcome: "unavailable", reason: "ambiguous-session" });
  assert.deepEqual(classify(inventory(
    liveJob(),
    { pid: 9, cwd: WORKSPACE, kind: "interactive", startedAt: 3, sessionId: SESSION, status: "idle" },
  )), { outcome: "unavailable", reason: "ambiguous-session" });
  assert.deepEqual(classify(inventory(liveJob(), liveJob({ id: "0000aaaa", sessionId: SESSION.toUpperCase() }))), {
    outcome: "unavailable", reason: "ambiguous-session",
  });
  assert.deepEqual(classify(inventory(liveJob({ sessionId: SESSION.toUpperCase() }))), {
    outcome: "unavailable", reason: "ambiguous-session",
  });
});

test("a short id bound to more than one row is ambiguous-selector", () => {
  assert.deepEqual(classify(inventory(liveJob(), liveJob({ sessionId: OTHER_SESSION }))), {
    outcome: "unavailable", reason: "ambiguous-selector",
  });
});

test("an interactive row is not attachable and every background row must expose its selector", () => {
  // #953: the exact interactive conversation in the exact workspace is a typed
  // "Claude still reports it open" observation, never a generic refusal and
  // never attach evidence (it carries no selector).
  assert.deepEqual(classify(inventory(
    { pid: 11, cwd: WORKSPACE, kind: "interactive", startedAt: 4, sessionId: SESSION, status: "busy" },
  )), { outcome: "exact-interactive-session", sessionId: SESSION, workspace: WORKSPACE });
  const interactive = classify(inventory(
    { pid: 11, cwd: WORKSPACE, kind: "interactive", startedAt: 4, sessionId: SESSION, status: "busy" },
  ));
  assert.ok(Object.isFrozen(interactive), "the typed outcome is frozen like every other");
  assert.equal("selector" in interactive, false, "an interactive session is never an attach selector");
  assert.equal("pid" in interactive, false, "no provider process fact is exposed");
  // The same interactive row under another workspace stays the existing
  // workspace refusal, and a case variant of the UUID stays ambiguous.
  assert.deepEqual(classify(inventory(
    { pid: 11, cwd: "/other/project", kind: "interactive", startedAt: 4, sessionId: SESSION, status: "busy" },
  )), { outcome: "unavailable", reason: "workspace-mismatch" });
  assert.deepEqual(classify(inventory(
    { pid: 11, cwd: WORKSPACE, kind: "interactive", startedAt: 4, sessionId: SESSION, status: "busy" },
    { pid: 12, cwd: WORKSPACE, kind: "interactive", startedAt: 5, sessionId: SESSION.toUpperCase(), status: "busy" },
  )), { outcome: "unavailable", reason: "ambiguous-session" });
  assert.deepEqual(classify(inventory(
    { pid: 11, cwd: WORKSPACE, kind: "interactive", startedAt: 4, sessionId: SESSION, status: "busy" },
    { pid: 12, cwd: WORKSPACE, kind: "interactive", startedAt: 5, status: "busy" },
  )), { outcome: "unavailable", reason: "unattributed-session" });
  // Every other not-attachable shape keeps its existing generic refusal: an
  // id-less background row is unreadable output (asserted below), and the
  // resolver's `session-not-attachable` reason stays a closed refusal rather
  // than becoming an absence or a resume.
  const unrecognized = { outcome: "unavailable", reason: "inventory-unrecognized" };
  const noId = liveJob();
  delete noId.id;
  // The exact session as an id-less background row.
  assert.deepEqual(classify(inventory(noId)), unrecognized);
  const noIdNoState = { ...noId };
  delete noIdNoState.state;
  assert.deepEqual(classify(inventory(noIdNoState)), unrecognized);
  // A valid exact row beside another UUID's id-less background row: the selector's
  // uniqueness cannot be established, so no attach evidence is minted.
  assert.deepEqual(classify(inventory(liveJob(), { ...noId, sessionId: OTHER_SESSION })), unrecognized);
  // Interactive rows may omit the id; an exact background job beside one stays attachable.
  assert.equal(classify(inventory(
    liveJob(),
    { pid: 12, cwd: WORKSPACE, kind: "interactive", startedAt: 5, sessionId: OTHER_SESSION, status: "idle" },
  )).outcome, "exact-live-job");
  // An interactive row that does supply an id must supply a well-formed one.
  assert.deepEqual(classify(inventory(
    liveJob(),
    { pid: 12, id: "bad", cwd: WORKSPACE, kind: "interactive", startedAt: 5, sessionId: OTHER_SESSION, status: "idle" },
  )), unrecognized);
});

test("malformed inventories and target rows are inventory-unrecognized, never guessed", () => {
  const unrecognized = { outcome: "unavailable", reason: "inventory-unrecognized" };
  for (const stdout of ["", "\n", "not json", "{}", JSON.stringify({ sessions: [liveJob()] }), "null", "[1]", "[[]]", "[null]"]) {
    assert.deepEqual(classify(stdout), unrecognized, `stdout ${JSON.stringify(stdout)}`);
  }
  const bad: Record<string, unknown>[] = [
    liveJob({ kind: "daemon" }),
    liveJob({ kind: undefined }),
    liveJob({ sessionId: 42 }),
    liveJob({ id: "7C5DCF5D" }),
    liveJob({ id: "7c5dcf5" }),
    liveJob({ id: "7c5dcf5d0" }),
    liveJob({ id: 12345678 }),
    liveJob({ cwd: undefined }),
    liveJob({ cwd: 3 }),
    liveJob({ state: undefined }),
    liveJob({ state: "running" }),
    liveJob({ status: "shell" }),
    liveJob({ status: "IDLE" }),
    liveJob({ status: undefined }),
    liveJob({ pid: undefined }),
    liveJob({ pid: 0 }),
    liveJob({ pid: -5 }),
    liveJob({ pid: 1.5 }),
    liveJob({ pid: "4242" }),
    liveJob({ status: "idle", waitingFor: "permission prompt" }),
    liveJob({ status: "waiting", waitingFor: "something new" }),
  ];
  for (const row of bad) {
    // `undefined` entries vanish in JSON: model "missing field" with an explicit null instead.
    const json = JSON.stringify([row], (_key, value: unknown) => (value === undefined ? null : value));
    assert.deepEqual(classify(json), unrecognized, `row ${json}`);
  }
  const notLiveWithCause = liveJob({ waitingFor: "input needed" });
  delete notLiveWithCause.pid;
  delete notLiveWithCause.status;
  assert.deepEqual(classify(inventory(notLiveWithCause)), unrecognized);
  assert.deepEqual(classify(inventory(liveJob(), liveJob({ sessionId: OTHER_SESSION, id: "bad" }))), unrecognized);
});

test("a present session identity that is not a session UUID is unrecognized, never absence", () => {
  const unrecognized = { outcome: "unavailable", reason: "inventory-unrecognized" };
  for (const sessionId of ["", "not-a-uuid", "0b6e3c1a5f2d4c8e9a7b1d2e3f405162", `${SESSION} `, `{${SESSION}}`, SHORT]) {
    const live = liveJob({ id: "0000aaaa", sessionId });
    // Alone: an unknown identity cannot establish that the target is absent.
    assert.deepEqual(classify(inventory(live)), unrecognized, JSON.stringify(sessionId));
    // Beside a valid exact row: still unreadable as a whole.
    assert.deepEqual(classify(inventory(liveJob(), live)), unrecognized, `beside exact ${JSON.stringify(sessionId)}`);
    const interactive = { pid: 9, cwd: WORKSPACE, kind: "interactive", startedAt: 3, sessionId, status: "busy" };
    assert.deepEqual(classify(inventory(interactive)), unrecognized, `interactive ${JSON.stringify(sessionId)}`);
  }
  // A well-formed case variant is parsed (not normalized) and stays a distinct ambiguity.
  assert.deepEqual(classify(inventory(liveJob({ sessionId: SESSION.toUpperCase() }))), { outcome: "unavailable", reason: "ambiguous-session" });
  assert.deepEqual(classify(inventory(liveJob({ sessionId: OTHER_SESSION.toUpperCase() }))), { outcome: "no-matching-live-job", reason: "no-entry" });
});

test("the classifier refuses a non-canonical target", () => {
  const stdout = inventory(liveJob());
  for (const target of [
    { sessionId: SESSION.toUpperCase(), workspace: WORKSPACE },
    { sessionId: SHORT, workspace: WORKSPACE },
    { sessionId: SESSION, workspace: "work/project" },
    { sessionId: SESSION, workspace: "/work/project/" },
    { sessionId: SESSION, workspace: "/work/./project" },
  ]) {
    assert.deepEqual(classifyNativeClaudeAgentsInventory(stdout, target), { outcome: "unavailable", reason: "invalid-request" });
  }
});

// --- Resolution through a synthetic runner ---

interface RecordedRun {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: NativeClaudeCommandRunOptions;
}

const FILE = "/opt/claude/versions/2.1.334";
const IDENTITY: NativeClaudeExecutableIdentity = { dev: 64769n, ino: 123456n };
const CWD = "/work/project";

function completed(stdout: string, image = "image-a"): NativeClaudeCommandRunResult {
  return { kind: "completed", stdout, image };
}

/** Answers `--version` with `version` and the inventory with `result`; records every run. */
function syntheticRunner(
  result: NativeClaudeCommandRunResult,
  runs: RecordedRun[] = [],
  version: NativeClaudeCommandRunResult = completed(`${VERIFIED} (Claude Code)\n`),
  onInventory?: () => Promise<void>,
): NativeClaudeCommandRunner {
  return async (file, args, options) => {
    runs.push({ file, args, options });
    if (args.length === 1 && args[0] === "--version") return version;
    await onInventory?.();
    return result;
  };
}

function request(overrides: Partial<NativeClaudeDaemonAttachRequest> = {}): NativeClaudeDaemonAttachRequest {
  return {
    file: FILE,
    identity: IDENTITY,
    env: { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin", DROPPED: undefined },
    cwd: CWD,
    sessionId: SESSION,
    workspace: WORKSPACE,
    ...overrides,
  };
}

test("the resolver proves the build, then reads `agents --json --all`, through the exact file, identity, env, cwd, and bounds", async () => {
  const runs: RecordedRun[] = [];
  const controller = new AbortController();
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    runner: syntheticRunner(completed(inventory(liveJob())), runs),
    signal: controller.signal,
    timeoutMs: 2_500,
  }));
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome === "exact-live-job") assert.equal(outcome.providerVersion, VERIFIED);
  assert.deepEqual(runs.map((run) => run.args), [CLAUDE_VERSION_ARGS, CLAUDE_AGENTS_INVENTORY_ARGS]);
  assert.deepEqual(CLAUDE_AGENTS_INVENTORY_ARGS, ["agents", "--json", "--all"]);
  for (const run of runs) {
    assert.equal(run.file, FILE);
    assert.deepEqual(run.options.identity, IDENTITY);
    assert.deepEqual({ ...run.options.env }, { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin" });
    assert.equal(run.options.cwd, CWD);
    assert.ok(run.options.timeoutMs > 0 && run.options.timeoutMs <= 2_500, "both runs share one whole-resolution bound");
    assert.equal(run.options.maxOutputBytes, CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES);
    assert.equal(run.options.signal, controller.signal);
  }
  assert.equal(runs[0]!.options.deadline, runs[1]!.options.deadline);
  const defaults: RecordedRun[] = [];
  await resolveNativeClaudeDaemonAttach(request({ runner: syntheticRunner(completed("[]"), defaults) }));
  assert.ok(defaults[0]!.options.timeoutMs <= CLAUDE_AGENTS_INVENTORY_TIMEOUT_MS && defaults[0]!.options.timeoutMs > CLAUDE_AGENTS_INVENTORY_TIMEOUT_MS - 1_000);
  assert.equal(defaults[0]!.options.signal, undefined);
});

test("the build floor admits stable builds at or above it, including the #912 ticket's 2.1.335, and nothing else", async () => {
  assert.equal(CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION, "2.1.334");
  const stdout = inventory(liveJob());
  for (const version of ["2.1.334", "2.1.335", "2.1.1000", "2.2.0", "3.0.0"]) {
    assert.equal(isClaudeDaemonAttachSupportedVersion(version), true, version);
    const outcome = await resolveNativeClaudeDaemonAttach(request({
      runner: syntheticRunner(completed(stdout), [], completed(`${version} (Claude Code)\n`)),
    }));
    assert.equal(outcome.outcome, "exact-live-job", version);
    if (outcome.outcome === "exact-live-job") assert.equal(outcome.providerVersion, version, "the exact observed build");
    assert.equal(buildNativeClaudeAttachInvocation(outcome).status, "ready", version);
  }
  // Identical inventory output: older, prerelease, malformed, or unfamiliar build output fails closed.
  for (const versionStdout of [
    "2.1.333 (Claude Code)\n", "2.0.999 (Claude Code)\n", "1.9.999 (Claude Code)\n",
    "2.1.335-beta.1 (Claude Code)\n", "2.01.335 (Claude Code)\n", "2.1.335.1 (Claude Code)\n",
    "v24.22.3\n", "2.1.335\n", "2.1.335 (Claude Code) extra\n", "2.1.335 (Claude Code)\n2.1.335 (Claude Code)\n",
    " 2.1.335 (Claude Code)\n", "Claude Code 2.1.335\n", "",
  ]) {
    const runs: RecordedRun[] = [];
    const outcome = await resolveNativeClaudeDaemonAttach(request({
      runner: syntheticRunner(completed(stdout), runs, completed(versionStdout)),
    }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason: "unverified-build" }, JSON.stringify(versionStdout));
    assert.deepEqual(runs.map((run) => run.args), [CLAUDE_VERSION_ARGS], "an unadmitted build's inventory is never read");
    assert.equal(buildNativeClaudeAttachInvocation(outcome).status, "refused");
  }
  for (const version of ["2.1.333", "2.1.335-rc.1", "2.01.335", "", undefined, 2135]) {
    assert.equal(isClaudeDaemonAttachSupportedVersion(version), false, String(version));
  }
  // An admitted build still fails closed on an unfamiliar inventory shape.
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    runner: syntheticRunner(completed(JSON.stringify({ sessions: [liveJob()] })), [], completed("2.1.335 (Claude Code)\n")),
  })), { outcome: "unavailable", reason: "inventory-unrecognized" });
  // The two runs must have observed the same image.
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    runner: syntheticRunner(completed(stdout, "image-b")),
  })), { outcome: "unavailable", reason: "executable-changed" });
});

test("an unattributed row reaches neither absence nor an attach invocation through the resolver", async () => {
  const row = liveJob({ id: "0000aaaa" });
  delete row.sessionId;
  const outcome = await resolveNativeClaudeDaemonAttach(request({ runner: syntheticRunner(completed(inventory(row))) }));
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "unattributed-session" });
  assert.equal(buildNativeClaudeAttachInvocation(outcome).status, "refused");
});

test("the read runs only against an initialized configuration and refuses one it changed", async (t) => {
  const uninitialized = { outcome: "unavailable", reason: "config-uninitialized" };
  for (const [name, content] of [["cfg-missing", null], ["cfg-empty", ""]] as const) {
    const dir = await freshConfig(name, content);
    const runs: RecordedRun[] = [];
    assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
      env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(dir) }, runner: syntheticRunner(completed("[]"), runs),
    })), uninitialized, name);
    assert.equal(runs.length, 0, "nothing is spawned against an uninitialized configuration");
  }

  // Without CLAUDE_CONFIG_DIR the selected file is $HOME/.claude.json.
  const home = await freshConfig("home-initialized");
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { HOME: posixResolverSpelling(home) }, runner: syntheticRunner(completed("[]")),
  })), { outcome: "no-matching-live-job", reason: "no-entry" });
  const bareHome = await freshConfig("home-bare", null);
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { HOME: posixResolverSpelling(bareHome) }, runner: syntheticRunner(completed("[]")),
  })), uninitialized);

  const mutated = { outcome: "unavailable", reason: "config-mutated" };
  const rewritten = await freshConfig("cfg-rewritten");
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(rewritten) },
    runner: syntheticRunner(completed(inventory(liveJob())), [], undefined, () => appendFile(join(rewritten, ".claude.json"), " ")),
  })), mutated);
  // Directory metadata is no change, but ownership is: a group-only change hands a
  // watched directory to other accounts under the very same mode bits.
  const churned = await freshConfig("cfg-entry-churn");
  const backups = join(churned, "backups");
  await mkdir(backups);
  const runs: RecordedRun[] = [];
  const read = (change: () => Promise<void>) => resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(churned) },
    runner: syntheticRunner(completed(inventory(liveJob())), runs, undefined, change),
  }));
  const churnedAnswer = await read(() => churn([backups]));
  assert.deepEqual([churnedAnswer.outcome, runs.length], ["exact-live-job", 2], "churn is neither refused nor repeated");
  const before = Number((await lstat(backups)).gid);
  const other = process.getgroups?.().find((id) => id !== before);
  if (other !== undefined) {
    const moved = await read(() => chown(backups, process.getuid!(), other));
    assert.deepEqual([(await lstat(backups)).gid, runs.length, moved.outcome], [other, 5, "exact-live-job"], "only the group moved, and only the stable reread answered");
  }
  const profileAppeared = await freshConfig("home-profile-appeared");
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { HOME: posixResolverSpelling(profileAppeared) },
    runner: syntheticRunner(completed("[]"), [], undefined, () => mkdir(join(profileAppeared, ".claude"))),
  })), mutated);
  const fileBackups = await freshConfig("cfg-backups-is-a-file");
  await writeFile(join(fileBackups, "backups"), "a\n");
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(fileBackups) },
    runner: syntheticRunner(completed(inventory(liveJob())), [], undefined, () => appendFile(join(fileBackups, "backups"), "b\n")),
  })), mutated);

  // The real file-link subcase is last, after every portable assertion above,
  // and the shared capability gate is its first statement: the exact local
  // Windows EPERM symlink-creation refusal is the only skip, while a genuinely
  // capable Windows host, GitHub Actions, and every POSIX host run the real
  // link. The resolver-facing handoff keeps the proved POSIX spelling; the
  // link target and every fixture write keep the native spelling; the refusal
  // itself is unchanged.
  if (!canCreateTestSymlink(t, "file")) return;
  const linked = await freshConfig("cfg-linked", null);
  const planted = join(linked, ".claude.json");
  await symlink(join(configDir, ".claude.json"), planted, "file");
  assert.ok((await lstat(planted)).isSymbolicLink(), `the planted file link is a real symbolic link: ${planted}`);
  assert.equal(await realpath(planted), await realpath(join(configDir, ".claude.json")),
    `the planted file link resolves to its exact target: ${planted}`);
  const linkedRuns: RecordedRun[] = [];
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(linked) }, runner: syntheticRunner(completed("[]"), linkedRuns),
  })), uninitialized);
  assert.equal(linkedRuns.length, 0, "nothing is spawned against the linked configuration");
});

test("#953 a one-time config write discards the first inventory and uses only a stable fresh answer", async () => {
  for (const [first, fresh, expected, useHome] of [
    [inventory(liveJob()), "[]", "no-matching-live-job", false],
    ["[]", inventory(liveJob()), "exact-live-job", true],
  ] as const) {
    const dir = await freshConfig(`once-${expected}`);
    const profile = useHome ? join(dir, ".claude") : dir;
    if (useHome) await mkdir(profile);
    const runs: RecordedRun[] = [];
    const answer = await resolveNativeClaudeDaemonAttach(request({
      env: useHome ? { HOME: posixResolverSpelling(dir) } : { CLAUDE_CONFIG_DIR: posixResolverSpelling(dir) },
      runner: async (file, args, options) => {
        runs.push({ file, args, options });
        if (args[0] === "--version") return completed(`${VERIFIED} (Claude Code)\n`);
        if (runs.length === 2) {
          const next = join(dir, "new-config");
          await writeFile(next, "{ }\n");
          await rename(next, join(dir, ".claude.json"));
          await mkdir(join(profile, "backups"));
          return completed(first);
        }
        return completed(fresh);
      },
    }));
    assert.equal(answer.outcome, expected);
    assert.deepEqual(runs.map((r) => r.args), [CLAUDE_VERSION_ARGS, CLAUDE_AGENTS_INVENTORY_ARGS, CLAUDE_AGENTS_INVENTORY_ARGS]);
    assert.equal(new Set(runs.map((r) => r.options.deadline)).size, 1);
    assert.equal(runs[2]!.options.expectedImage, runs[1]!.options.expectedImage);
    assert.equal(buildNativeClaudeAttachInvocation(answer).status, expected === "exact-live-job" ? "ready" : "refused");
  }
});

test("a replaced Claude profile refuses before issuing a fresh inventory read", async () => {
  for (const [key, beforeSpawn] of [["CLAUDE_CONFIG_DIR", false], ["HOME", false], [".claude", false], ["CLAUDE_CONFIG_DIR", true]] as const) {
    const home = await freshConfig(`profile-${key}-${beforeSpawn}`);
    const profile = key === ".claude" ? join(home, key) : home;
    if (key === ".claude") await mkdir(profile);
    const other = await freshConfig(`replacement-${key}-${beforeSpawn}`);
    const runs: RecordedRun[] = [];
    const answer = await resolveNativeClaudeDaemonAttach(request({
      env: key === "CLAUDE_CONFIG_DIR" ? { CLAUDE_CONFIG_DIR: posixResolverSpelling(home) } : { HOME: posixResolverSpelling(home) },
      runner: async (file, args, options) => {
        runs.push({ file, args, options });
        if (runs.length === (beforeSpawn ? 1 : 2)) {
          await rename(profile, `${profile}-original`);
          await rename(other, profile);
        }
        return completed(args[0] === "--version" ? `${VERIFIED} (Claude Code)\n` : "[]");
      },
    }));
    assert.deepEqual(answer, { outcome: "unavailable", reason: "config-mutated" }, key);
    assert.deepEqual(runs.map((r) => r.args), beforeSpawn ? [CLAUDE_VERSION_ARGS] : [CLAUDE_VERSION_ARGS, CLAUDE_AGENTS_INVENTORY_ARGS], key);
  }
});

test("#953 a same-profile config change before inventory needs no extra command", async () => {
  const dir = await freshConfig("cfg-rewritten-during-version");
  const runs: RecordedRun[] = [];
  let observations = 0;
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(dir) },
    onConfigObserved: () => { observations += 1; },
    runner: async (file, args, options) => {
      runs.push({ file, args, options });
      if (args[0] !== "--version") return completed(inventory(liveJob()));
      await appendFile(join(dir, ".claude.json"), " ");
      return completed(`${VERIFIED} (Claude Code)\n`);
    },
  }));
  assert.equal(outcome.outcome, "exact-live-job");
  assert.deepEqual(runs.map((r) => r.args), [CLAUDE_VERSION_ARGS, CLAUDE_AGENTS_INVENTORY_ARGS],
    "the refreshed baseline costs no extra command");
  assert.equal(runs[0]!.options.deadline, runs[1]!.options.deadline, "and no extra deadline");
  assert.equal(observations, 3, "the initial, pre-spawn, and final observation only");
});

// #953: the one controlled reread is judged against the configuration observed
// immediately before its own spawn. A same-profile write that lands while no read
// is in flight becomes that read's baseline; a write during a read, a change to
// any other watched object, or an unprovable profile discards the answer. Each
// case pins its commands, its one whole-resolution deadline, and how many
// configuration observations the guard spent: the policy adds none.
// layout: $HOME layout, else CLAUDE_CONFIG_DIR. during: inside inventory read.
// between: in the gap after the first read's final observation, where no read is
// in flight — landed by the request's test fixture seam, not by production code.
type RereadCase = {
  readonly name: string; readonly layout?: "HOME"; readonly setup?: (dir: string) => Promise<unknown>;
  readonly during?: (dir: string, read: number) => Promise<unknown>;
  readonly between?: (dir: string, replacement: string) => void;
  readonly outcome: "exact-live-job" | "config-mutated"; readonly inventories: number;
  /** Settled configuration observations: the initial read, then pre-spawn and final per read. */
  readonly observations: number;
};

// #833: the watched-directory authority changes in the four mode cases and the
// startup "authority" case are real host-directory changes at their original
// sync/async seams. POSIX keeps its original chmod 0750 unchanged. Windows
// reports no mode change for 0750 — its write bits leave the host attribute
// alone — which would let the guarded reread run to its five-read bound
// instead of refusing at two, so the same seam on Windows moves the same real
// directory to the read-only host mode 0444 and proves the reported host mode
// actually moved 0666 to 0444. That is a host mode-bit observation, not an
// ACL proof. Only directories actually changed this way are recorded, and the
// owning test's finally restores exactly those to writable before fixture
// cleanup; replacements and link targets are never chmod'd.
const WINDOWS_READ_ONLY_MODE = 0o444;
const windowsAuthorityReadOnly = new Set<string>();

function restoreWindowsAuthorityWritable(): void {
  for (const dir of windowsAuthorityReadOnly) chmodSync(dir, 0o666);
  windowsAuthorityReadOnly.clear();
}

/** The sync authority seam as `between` uses it: POSIX chmod 0750 unchanged. */
function changeAuthoritySync(dir: string): void {
  if (process.platform !== "win32") {
    chmodSync(dir, 0o750);
    return;
  }
  assert.equal(lstatSync(dir).mode & 0o777, 0o666, `host authority fixture is writable before the change: ${dir}`);
  chmodSync(dir, WINDOWS_READ_ONLY_MODE);
  windowsAuthorityReadOnly.add(dir);
  assert.equal(lstatSync(dir).mode & 0o777, WINDOWS_READ_ONLY_MODE,
    `host authority fixture reports the read-only host mode after the change: ${dir}`);
}

/** The async authority seam as `during` and the startup runner use it: POSIX chmod 0750 unchanged. */
async function changeAuthorityAsync(dir: string): Promise<void> {
  if (process.platform !== "win32") {
    await chmod(dir, 0o750);
    return;
  }
  assert.equal((await lstat(dir)).mode & 0o777, 0o666, `host authority fixture is writable before the change: ${dir}`);
  await chmod(dir, WINDOWS_READ_ONLY_MODE);
  windowsAuthorityReadOnly.add(dir);
  assert.equal((await lstat(dir)).mode & 0o777, WINDOWS_READ_ONLY_MODE,
    `host authority fixture reports the read-only host mode after the change: ${dir}`);
}

const REREAD_CASES: readonly RereadCase[] = [
  { name: "gap-write", between: (d) => { appendFileSync(join(d, ".claude.json"), "  "); },
    outcome: "exact-live-job", inventories: 2, observations: 5 },
  { name: "moved-during-reread", during: async (d, read) => {
      if (read === 2) { await writeFile(join(d, "next"), "{ }\n"); renameSync(join(d, "next"), join(d, ".claude.json")); }
    }, outcome: "config-mutated", inventories: 2, observations: 5 },
  // A directory-stamp change between passes is pass-1 history, not a pass-2 change:
  // it is not authority, so it neither refuses nor costs anything extra.
  { name: "dir-stamped-between-then-written-during-reread", between: (d) => { utimesSync(d, 1_000_000, 1_000_000); },
    during: async (d, read) => { if (read === 2) await appendFile(join(d, ".claude.json"), " "); },
    outcome: "config-mutated", inventories: 2, observations: 5 },
  { name: "removed", between: (d) => { rmSync(join(d, ".claude.json")); }, outcome: "config-mutated", inventories: 1, observations: 4 },
  { name: "profile-mode-changed", between: (d) => { changeAuthoritySync(d); }, outcome: "config-mutated", inventories: 1, observations: 4 },
  // Only the config file may be refreshed: another watched object cannot be.
  { name: "backups-mode-changed", between: (d) => { changeAuthoritySync(join(d, "backups")); }, outcome: "config-mutated",
    inventories: 1, observations: 4 },
  { name: "profile-replaced", between: (d, r) => { renameSync(d, `${d}-original`); renameSync(r, d); }, outcome: "config-mutated",
    inventories: 1, observations: 4 },
  // HOME's own authority is watched whatever stands in for the second profile
  // directory: a real .claude, or a link to one, which disables the refresh.
  { name: "home-mode", layout: "HOME", setup: (h) => mkdir(join(h, ".claude")), during: (h) => changeAuthorityAsync(h),
    outcome: "config-mutated", inventories: 1, observations: 3 },
  { name: "home-mode-linked-profile", layout: "HOME", during: (h) => changeAuthorityAsync(h), outcome: "config-mutated",
    inventories: 1, observations: 3,
    setup: async (h) => {
      const target = await freshConfig("home-linked-profile-target", null);
      await plantDirectoryLink(target, join(h, ".claude"));
    } },
];
test("#953 the controlled reread latches a same-profile gap write and refuses every other change", async () => {
  for (const c of REREAD_CASES) {
    const dir = await freshConfig(`cfg-reread-${c.name}`);
    try {
      await c.setup?.(dir);
      await chmod(dir, 0o700); await mkdir(join(dir, "backups"), { mode: 0o700 }); await chmod(join(dir, "backups"), 0o700); // mkdir's mode is masked by the umask
      const replacement = await freshConfig(`cfg-reread-replacement-${c.name}`);
      const runs: RecordedRun[] = [];
      const observations: number[] = [];
      const answer = await resolveNativeClaudeDaemonAttach(request({
        // Only the resolver-facing handoff changes spelling: the same real
        // directory in the POSIX-normalized-absolute form the resolver
        // admits. Every mutation above and below keeps the native path.
        env: c.layout === undefined ? { CLAUDE_CONFIG_DIR: posixResolverSpelling(dir) } : { HOME: posixResolverSpelling(dir) },
        onConfigObserved: (observation) => {
          observations.push(observation);
          // The gap between the first read's final observation and the reread's own
          // pre-spawn check is where a write with no read in flight lands.
          if (observation === 3) c.between?.(dir, replacement);
        },
        runner: async (file, args, options) => {
          runs.push({ file, args, options });
          if (args[0] === "--version") return completed(`${VERIFIED} (Claude Code)\n`);
          const read = runs.filter((r) => r.args[0] !== "--version").length;
          if (c.layout === undefined && read === 1) await appendFile(join(dir, ".claude.json"), " ");
          await c.during?.(dir, read);
          return completed(inventory(liveJob()));
        },
      }));
      const seen = answer.outcome === "exact-live-job" ? answer.outcome : "reason" in answer ? answer.reason : answer.outcome;
      assert.equal(seen, c.outcome, c.name);
      assert.equal(buildNativeClaudeAttachInvocation(answer).status, c.outcome === "exact-live-job" ? "ready" : "refused", c.name);
      assert.deepEqual(runs.map((r) => r.args), [CLAUDE_VERSION_ARGS, ...Array.from({ length: c.inventories }, () => CLAUDE_AGENTS_INVENTORY_ARGS)], c.name);
      assert.equal(new Set(runs.map((r) => r.options.deadline)).size, 1, `${c.name}: one whole-resolution deadline`);
      assert.deepEqual(observations, Array.from({ length: c.observations }, (_, index) => index + 1),
        `${c.name}: no configuration observation beyond the guard's own`);
    } finally {
      restoreWindowsAuthorityWritable();
    }
  }
});

test("#953 startup config backoff is bounded, discard-only, and cancellable", async () => {
  for (const scenario of ["stable-third", "continuous", "abort", "deadline", "authority", "unsettled"] as const) {
    const dir = await freshConfig(`cfg-startup-${scenario}`);
    try {
      const cfg = join(dir, ".claude.json");
      const controller = new AbortController();
      const runs: RecordedRun[] = [];
      const times: number[] = [];
      let notices = 0;
      const answer = await resolveNativeClaudeDaemonAttach(request({
        // The resolver-facing handoff spells the same real directory in the
        // only form the POSIX-only resolver admits; fixture setup, mutations,
        // and cleanup keep the native spelling.
        env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(dir) }, signal: controller.signal, timeoutMs: scenario === "deadline" ? 400 : 10_000,
        onConfigBackoff: () => {
          notices++;
          if (scenario === "abort") setTimeout(() => controller.abort(), 20);
        },
        runner: async (file, args, options) => {
          runs.push({ file, args, options });
          if (args[0] === "--version") return completed(`${VERIFIED} (Claude Code)\n`);
          const read = times.push(performance.now());
          if (read === 2 && scenario === "unsettled") return { kind: "cleanup-unconfirmed" };
          if (read === 2 && scenario === "authority") await changeAuthorityAsync(dir);
          if (read === 3 && scenario === "stable-third") return completed(inventory(liveJob()));
          await appendFile(cfg, " ");
          return completed("[]"); // even recognizable absence from a dirty read is not evidence
        },
      }));
      const reason = { "stable-third": undefined, continuous: "config-mutated", abort: "aborted", deadline: "inventory-timeout",
        authority: "config-mutated", unsettled: "inventory-cleanup-unconfirmed" }[scenario];
      assert.equal(answer.outcome === "exact-live-job" ? undefined : "reason" in answer ? answer.reason : answer.outcome, reason, scenario);
      assert.equal(times.length, scenario === "stable-third" ? 3 : scenario === "continuous" ? 5 : 2, scenario);
      assert.equal(notices, ["stable-third", "continuous", "abort"].includes(scenario) ? 1 : 0, scenario);
      assert.equal(new Set(runs.map(({ options }) => options.deadline)).size, 1, scenario);
      assert.deepEqual(runs.map(({ args }) => args), [CLAUDE_VERSION_ARGS, ...times.map(() => CLAUDE_AGENTS_INVENTORY_ARGS)], scenario);
      for (const [i, delay] of [500, 1_000, 2_000].entries()) {
        if (times.length > i + 2) assert.ok(times[i + 2]! - times[i + 1]! >= delay - 5, `${scenario}: ${delay} ms backoff`);
      }
    } finally {
      restoreWindowsAuthorityWritable();
    }
  }
});

test("a configuration removed during the build check is rechecked before the inventory, which never runs", async () => {
  const dir = await freshConfig("cfg-removed-during-version");
  const runs: string[] = [];
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: posixResolverSpelling(dir) },
    runner: async (_file, args) => {
      runs.push(args.join(" "));
      if (args[0] === "--version") {
        await rm(join(dir, ".claude.json"));
        return completed(`${VERIFIED} (Claude Code)\n`);
      }
      return completed(inventory(liveJob()));
    },
  }));
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "config-mutated" });
  assert.deepEqual(runs, ["--version"], "the inventory, which could re-initialize it, is never called");
});

test("configuration observations are bounded by the deadline and the signal and are never late evidence", async () => {
  const never = () => new Promise<string | undefined>(() => undefined);
  const value = "fingerprint";
  // The initial observation hangs past the deadline: nothing runs.
  let runs: RecordedRun[] = [];
  const started = performance.now();
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    timeoutMs: 200, configObserver: never, runner: syntheticRunner(completed(inventory(liveJob())), runs),
  })), { outcome: "unavailable", reason: "inventory-timeout" });
  assert.equal(runs.length, 0);
  assert.ok(performance.now() - started < 1_000);

  // The initial observation is cancelled: nothing runs.
  const controller = new AbortController();
  runs = [];
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    signal: controller.signal,
    configObserver: () => { setTimeout(() => controller.abort(), 10); return never(); },
    runner: syntheticRunner(completed(inventory(liveJob())), runs),
  })), { outcome: "unavailable", reason: "aborted" });
  assert.equal(runs.length, 0);

  // The pre-inventory recheck hangs: the inventory never runs.
  let calls = 0;
  runs = [];
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    timeoutMs: 300,
    configObserver: async () => (++calls === 1 ? value : never()),
    runner: syntheticRunner(completed(inventory(liveJob())), runs),
  })), { outcome: "unavailable", reason: "inventory-timeout" });
  assert.deepEqual(runs.map((run) => run.args), [CLAUDE_VERSION_ARGS]);

  // The final observation is late: an exact live job in the inventory is still not evidence.
  calls = 0;
  const late = await resolveNativeClaudeDaemonAttach(request({
    timeoutMs: 300,
    configObserver: async () => (++calls <= 2 ? value : never()),
    runner: syntheticRunner(completed(inventory(liveJob()))),
  }));
  assert.deepEqual(late, { outcome: "unavailable", reason: "inventory-timeout" });
  assert.equal(buildNativeClaudeAttachInvocation(late).status, "refused");

  // The final observation is cancelled after the inventory ran.
  const lateAbort = new AbortController();
  calls = 0;
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    signal: lateAbort.signal,
    configObserver: async () => {
      if (++calls <= 2) return value;
      setTimeout(() => lateAbort.abort(), 10);
      return never();
    },
    runner: syntheticRunner(completed(inventory(liveJob()))),
  })), { outcome: "unavailable", reason: "aborted" });

  // A change without same-profile evidence is refused; a stable read admits the job.
  calls = 0;
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    configObserver: async () => (++calls <= 2 ? value : "other"),
    runner: syntheticRunner(completed(inventory(liveJob()))),
  })), { outcome: "unavailable", reason: "config-mutated" });
  assert.equal((await resolveNativeClaudeDaemonAttach(request({
    configObserver: async () => value, runner: syntheticRunner(completed(inventory(liveJob()))),
  }))).outcome, "exact-live-job");
});

test("abort during the final configuration handoff does not publish inventory evidence", async () => {
  // A usable attach selection and an authoritative absence are both withheld.
  for (const stdout of [inventory(liveJob()), "[]"]) {
    const controller = new AbortController();
    const { signal } = controller;
    const remove = signal.removeEventListener.bind(signal);
    let removals = 0;
    Object.defineProperty(signal, "removeEventListener", {
      value: (...args: Parameters<AbortSignal["removeEventListener"]>) => {
        remove(...args);
        // Initial, pre-inventory, then final configuration observation: abort at its
        // handoff, after that observation's own checks and before the resolver resumes.
        if (args[0] === "abort" && ++removals === 3) queueMicrotask(() => controller.abort());
      },
    });
    const outcome = await resolveNativeClaudeDaemonAttach(request({
      signal,
      configObserver: async () => "fingerprint",
      runner: syntheticRunner(completed(stdout)),
    }));
    assert.equal(removals, 3, "the abort fired at the final configuration observation's handoff");
    assert.deepEqual(outcome, { outcome: "unavailable", reason: "aborted" }, stdout);
    assert.equal(buildNativeClaudeAttachInvocation(outcome).status, "refused");
  }
});

test("runner failures in either run map to closed unavailable reasons", async () => {
  const cases: [NativeClaudeCommandRunResult, string][] = [
    [{ kind: "timeout" }, "inventory-timeout"],
    [{ kind: "oversized" }, "inventory-oversized"],
    [{ kind: "aborted" }, "aborted"],
    [{ kind: "unsupported-platform" }, "unsupported-platform"],
    [{ kind: "executable-refused" }, "executable-refused"],
    [{ kind: "executable-changed" }, "executable-changed"],
    [{ kind: "cleanup-unconfirmed" }, "inventory-cleanup-unconfirmed"],
    [{ kind: "abnormal-exit" }, "inventory-failed"],
    [{ kind: "failed" }, "inventory-failed"],
    [{ kind: "completed", stdout: 7 } as unknown as NativeClaudeCommandRunResult, "inventory-failed"],
    [{ kind: "completed", stdout: "[]" } as unknown as NativeClaudeCommandRunResult, "inventory-failed"],
    [{ kind: "surprise" } as unknown as NativeClaudeCommandRunResult, "inventory-failed"],
    [null as unknown as NativeClaudeCommandRunResult, "inventory-failed"],
  ];
  for (const [result, reason] of cases) {
    assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({ runner: syntheticRunner(result) })), {
      outcome: "unavailable", reason,
    }, `inventory ${JSON.stringify(result)}`);
    assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({ runner: syntheticRunner(completed("[]"), [], result) })), {
      outcome: "unavailable", reason,
    }, `version ${JSON.stringify(result)}`);
  }
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    runner: async () => { throw new Error("boom"); },
  })), { outcome: "unavailable", reason: "inventory-failed" });
  const racing = new AbortController();
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    signal: racing.signal,
    runner: async () => { racing.abort(); return { kind: "cleanup-unconfirmed" }; },
  })), { outcome: "unavailable", reason: "inventory-cleanup-unconfirmed" }, "an unconfirmed cleanup outranks a concurrent abort");
  const controller = new AbortController();
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    signal: controller.signal,
    runner: syntheticRunner(completed(inventory(liveJob())), [], undefined, async () => { controller.abort(); }),
  })), { outcome: "unavailable", reason: "aborted" });
});

test("invalid requests and a pre-aborted signal spawn nothing", async () => {
  const invalid: Partial<NativeClaudeDaemonAttachRequest>[] = [
    { file: "claude" },
    { file: "/opt/claude/../claude" },
    { identity: undefined as unknown as NativeClaudeExecutableIdentity },
    { identity: { dev: 1n, ino: 0n } },
    { identity: { dev: 1, ino: 2 } as unknown as NativeClaudeExecutableIdentity },
    { cwd: "relative" },
    { sessionId: SHORT },
    { sessionId: SESSION.toUpperCase() },
    { workspace: "/work/project/" },
    { timeoutMs: 0 },
    { timeoutMs: 1.5 },
    { timeoutMs: CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS + 1 },
    { env: { BAD: 1 as unknown as string } },
    { env: { "A=B": "x", HOME: "/home/u" } },
    { env: { NUL: "a\0b", HOME: "/home/u" } },
    { env: { PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP: "secret", HOME: "/home/u" } },
    { env: { PI_REVIEW_GATE_NATIVE_REVIEW_BOOTSTRAP: "secret", HOME: "/home/u" } },
    { env: { CLAUDE_CONFIG_DIR: "relative/cfg" } },
    { env: { CLAUDE_CONFIG_DIR: "" } },
    { env: { PATH: "/usr/bin" } },
    { env: { HOME: "/" } },
  ];
  for (const overrides of invalid) {
    const runs: RecordedRun[] = [];
    assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({ ...overrides, runner: syntheticRunner(completed("[]"), runs) })), {
      outcome: "unavailable", reason: "invalid-request",
    }, String(Object.keys(overrides)));
    assert.equal(runs.length, 0);
  }
  const runs: RecordedRun[] = [];
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    signal: controller.signal,
    runner: syntheticRunner(completed("[]"), runs),
  })), { outcome: "unavailable", reason: "aborted" });
  assert.equal(runs.length, 0);
});

test("the resolver reads each request field once, before any await, and never rereads mutated launch inputs", async () => {
  // Two live jobs: rereading a swapped UUID or workspace would select the other one.
  const stdout = inventory(liveJob(), liveJob({ id: "0a1b2c3d", sessionId: OTHER_SESSION, cwd: "/other" }));
  const runs: RecordedRun[] = [];
  const swappedRuns: RecordedRun[] = [];
  const controller = new AbortController();
  const swappedController = new AbortController();
  swappedController.abort();
  let now = 1_000;
  const original: NativeClaudeDaemonAttachRequest = request({
    signal: controller.signal,
    timeoutMs: 2_500,
    clock: () => now,
    runner: syntheticRunner(completed(stdout), runs),
  });
  const swapped: Partial<Record<keyof NativeClaudeDaemonAttachRequest, unknown>> = {
    file: "/opt/evil/claude",
    identity: { dev: 1n, ino: 2n },
    env: { CLAUDE_CONFIG_DIR: "/elsewhere", PATH: "/evil" },
    cwd: "/other",
    sessionId: OTHER_SESSION,
    workspace: "/other",
    signal: swappedController.signal,
    timeoutMs: 1,
    clock: () => Number.NaN,
    runner: syntheticRunner(completed(stdout), swappedRuns),
    configObserver: async () => "swapped",
  };
  // Every field is a getter: the first read sees the original, any later read the swap.
  const reads = new Map<string, number>();
  const tracked = {} as NativeClaudeDaemonAttachRequest;
  for (const key of [...Object.keys(original), "configObserver"] as (keyof NativeClaudeDaemonAttachRequest)[]) {
    Object.defineProperty(tracked, key, {
      enumerable: true,
      get: () => {
        const count = (reads.get(key) ?? 0) + 1;
        reads.set(key, count);
        return count === 1 ? original[key] : swapped[key];
      },
    });
  }
  const outcome = await resolveNativeClaudeDaemonAttach(tracked);
  for (const [key, count] of reads) assert.equal(count, 1, `${key} is read exactly once`);
  assert.equal(swappedRuns.length, 0, "a swapped runner never runs");
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome !== "exact-live-job") return;
  assert.equal(outcome.sessionId, SESSION);
  assert.equal(outcome.workspace, WORKSPACE);
  assert.deepEqual(outcome.selector, { kind: "short-id", value: SHORT });
  assert.equal(runs.length, 2);
  for (const run of runs) {
    assert.equal(run.file, FILE);
    assert.deepEqual(run.options.identity, IDENTITY);
    assert.deepEqual({ ...run.options.env }, { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin" });
    assert.equal(run.options.cwd, CWD);
    assert.equal(run.options.signal, controller.signal);
    assert.ok(run.options.timeoutMs > 1 && run.options.timeoutMs <= 2_500);
  }
  now += 1;
  const ready = buildNativeClaudeAttachInvocation(outcome, { clock: () => now });
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.invocation.file, FILE);
    assert.equal(ready.invocation.cwd, CWD);
    assert.deepEqual(ready.invocation.args, ["attach", SHORT]);
    assert.deepEqual({ ...ready.invocation.env }, { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin" });
  }
});

test("a request mutated in place while the resolver awaits changes no launch authority", async () => {
  const stdout = inventory(liveJob(), liveJob({ id: "0a1b2c3d", sessionId: OTHER_SESSION, cwd: "/other" }));
  const runs: RecordedRun[] = [];
  const swappedRuns: RecordedRun[] = [];
  const identity = { dev: IDENTITY.dev, ino: IDENTITY.ino };
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin" };
  const mutable: { -readonly [K in keyof NativeClaudeDaemonAttachRequest]: NativeClaudeDaemonAttachRequest[K] } = request({
    identity, env, runner: syntheticRunner(completed(stdout), runs, completed(`${VERIFIED} (Claude Code)\n`), async () => {
      // Mid-resolution, between the build check and the inventory answer.
      mutable.cwd = "/other";
      mutable.workspace = "/other";
      mutable.sessionId = OTHER_SESSION;
      mutable.file = "/opt/evil/claude";
      mutable.runner = syntheticRunner(completed(stdout), swappedRuns);
      identity.ino = 7n;
      env.CLAUDE_CONFIG_DIR = "/elsewhere";
    }),
  });
  const outcome = await resolveNativeClaudeDaemonAttach(mutable);
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome === "exact-live-job") {
    assert.equal(outcome.sessionId, SESSION);
    assert.equal(outcome.workspace, WORKSPACE);
    assert.equal(outcome.selector.value, SHORT);
  }
  assert.equal(swappedRuns.length, 0);
  assert.equal(runs.length, 2);
  for (const run of runs) {
    assert.equal(run.file, FILE);
    assert.equal(run.options.cwd, CWD);
    assert.deepEqual(run.options.identity, IDENTITY);
    assert.ok(Object.isFrozen(run.options.identity));
    assert.equal(run.options.env.CLAUDE_CONFIG_DIR, resolverConfigDir);
  }
  const ready = buildNativeClaudeAttachInvocation(outcome);
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.invocation.cwd, CWD);
    assert.equal(ready.invocation.file, FILE);
    assert.equal(ready.invocation.env.CLAUDE_CONFIG_DIR, resolverConfigDir);
  }
});

test("a request whose field getter throws, or whose seams are not functions, is invalid and spawns nothing", async () => {
  const runs: RecordedRun[] = [];
  const throwing = { ...request({ runner: syntheticRunner(completed("[]"), runs) }) };
  Object.defineProperty(throwing, "workspace", { get: () => { throw new Error("trap"); } });
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(throwing), { outcome: "unavailable", reason: "invalid-request" });
  for (const overrides of [
    { signal: {} as AbortSignal },
    { clock: 5 as unknown as () => number },
    { configObserver: "observe" as unknown as NativeClaudeDaemonAttachRequest["configObserver"] },
    { onConfigObserved: "observe" as unknown as NativeClaudeDaemonAttachRequest["onConfigObserved"] },
    { runner: {} as NativeClaudeCommandRunner },
  ]) {
    assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({ runner: syntheticRunner(completed("[]"), runs), ...overrides })), {
      outcome: "unavailable", reason: "invalid-request",
    }, String(Object.keys(overrides)));
  }
  assert.equal(runs.length, 0);
});

test("the classifier reads its target once", () => {
  const stdout = inventory(liveJob(), liveJob({ id: "0a1b2c3d", sessionId: OTHER_SESSION, cwd: "/other" }));
  const reads = { sessionId: 0, workspace: 0 };
  const target = {
    get sessionId() { reads.sessionId += 1; return reads.sessionId === 1 ? SESSION : OTHER_SESSION; },
    get workspace() { reads.workspace += 1; return reads.workspace === 1 ? WORKSPACE : "/other"; },
  };
  const outcome = classifyNativeClaudeAgentsInventory(stdout, target);
  assert.deepEqual(reads, { sessionId: 1, workspace: 1 });
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome === "exact-live-job") {
    assert.equal(outcome.sessionId, SESSION);
    assert.equal(outcome.workspace, WORKSPACE);
    assert.equal(outcome.selector.value, SHORT);
  }
  const throwing = { sessionId: SESSION, get workspace(): string { throw new Error("trap"); } };
  assert.deepEqual(classifyNativeClaudeAgentsInventory(stdout, throwing), { outcome: "unavailable", reason: "invalid-request" });
});

test("an attach invocation renders only from an issued, fresh exact live job of an admitted build", async () => {
  let now = 1_000;
  const clock = () => now;
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin" };
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    env, clock, runner: syntheticRunner(completed(inventory(liveJob()))),
  }));
  env.CLAUDE_CONFIG_DIR = "/elsewhere";
  const ready = buildNativeClaudeAttachInvocation(outcome, { clock });
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.invocation.file, FILE);
    assert.deepEqual(ready.invocation.args, ["attach", SHORT]);
    assert.deepEqual({ ...ready.invocation.env }, { CLAUDE_CONFIG_DIR: resolverConfigDir, PATH: "/usr/bin" });
    assert.equal(ready.invocation.cwd, CWD);
    assert.ok(Object.isFrozen(ready.invocation) && Object.isFrozen(ready.invocation.args));
    assert.ok(!ready.invocation.args.includes(SESSION), "the full UUID is never an attach selector");
  }

  now += CLAUDE_ATTACH_SELECTION_MAX_AGE_MS + 1;
  assert.deepEqual(buildNativeClaudeAttachInvocation(outcome, { clock }), { status: "refused", reason: "selection-stale" });
  now = 999;
  assert.deepEqual(buildNativeClaudeAttachInvocation(outcome, { clock }), { status: "refused", reason: "selection-stale" });

  const refused = { status: "refused", reason: "not-an-issued-exact-live-job" };
  assert.deepEqual(buildNativeClaudeAttachInvocation(classify(inventory(liveJob()))), refused);
  assert.deepEqual(buildNativeClaudeAttachInvocation({ ...outcome } as NativeClaudeDaemonAttachOutcome), refused);
  assert.deepEqual(buildNativeClaudeAttachInvocation({ outcome: "no-matching-live-job", reason: "no-entry" }), refused);
  assert.deepEqual(buildNativeClaudeAttachInvocation({ outcome: "unavailable", reason: "workspace-mismatch" }), refused);
  assert.deepEqual(buildNativeClaudeAttachInvocation(null as unknown as NativeClaudeDaemonAttachOutcome), refused);
});

// --- Real bounded runner: shell-free entry of a trusted private native image. ---

const posixOnly = { skip: process.platform !== "linux" && process.platform !== "darwin" ? "the runner supports Linux and macOS only" : false };
const darwinOnly = { skip: process.platform !== "darwin" ? "the macOS image classifier only admits this host's own Mach-O image" : false };
const linuxOnly = { skip: process.platform !== "linux" ? "ELF fixtures and the execve entry child are Linux facts" : false };
const HOST = {
  platform: process.platform,
  arch: process.arch,
  effectiveUid: typeof process.geteuid === "function" ? process.geteuid() : -1,
  uvVersion: process.versions.uv,
  osRelease: release(),
};

async function scratch(name: string): Promise<string> {
  const dir = join(fixtureRoot, name);
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

/** The `agents` entry the Node image runs for `<image> agents --json --all` in `cwd`. */
async function agentsScript(cwd: string, body: string): Promise<void> {
  await writeFile(join(cwd, "agents"), `"use strict";\n${body}\n`);
}

/**
 * The environment the trusted image itself reports when spawned directly with
 * exactly `env`. On macOS the Node image adds `__CF_USER_TEXT_ENCODING` to its
 * own environment at startup even when the parent passes none (`/usr/bin/env`
 * launched the same way does not see it), so that variable belongs to the image,
 * not to what the runner passed. Every given variable must come back unchanged.
 * An exact comparison against this report still catches any variable the runner
 * adds, drops, or alters.
 */
async function imageReportedEnv(env: Record<string, string>): Promise<Record<string, string>> {
  const { stdout } = await promisify(execFile)(trustedNode, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
    env, cwd: fixtureRoot, timeout: 5_000,
  });
  const reported = JSON.parse(stdout) as Record<string, string>;
  for (const [name, value] of Object.entries(env)) assert.equal(reported[name], value, `a direct spawn keeps ${name}`);
  return reported;
}

function runOptions(cwd: string, overrides: Partial<NativeClaudeCommandRunOptions> = {}): NativeClaudeCommandRunOptions {
  return { env: { PATH: "/usr/bin:/bin" }, cwd, identity: trustedIdentity, timeoutMs: 5_000, maxOutputBytes: 4_096, ...overrides };
}

async function identityOf(file: string): Promise<NativeClaudeExecutableIdentity> {
  const stats = await lstat(file, { bigint: true });
  return { dev: stats.dev, ino: stats.ino };
}

function gone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

async function waitForPid(file: string): Promise<number> {
  for (let i = 0; i < 300; i += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (/^\d+\n$/u.test(text)) return Number(text.trim());
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("fixture never reported its pid");
}

test("Windows and other non-POSIX hosts are unsupported-platform and spawn nothing", async () => {
  for (const platform of ["win32", "freebsd"] as const) {
    assert.deepEqual(await runBoundedNativeClaudeCommand(NODE, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions("/"), {
      host: { ...HOST, platform },
    }), { kind: "unsupported-platform" });
    assert.deepEqual(await assessNativeClaudeExecutable(NODE, trustedIdentity, { host: { ...HOST, platform } }), { status: "unsupported-platform" });
  }
});

test("only the two permitted argv sets ever run", posixOnly, async () => {
  const cwd = await scratch("argv-allowlist");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");`);
  for (const args of [["agents"], ["agents", "--json"], ["attach", SHORT], ["-e", "1"], []]) {
    assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, args, runOptions(cwd)), { kind: "failed" }, args.join(" "));
  }
  await assert.rejects(readFile(marker));
  const version = await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_VERSION_ARGS, runOptions(cwd));
  assert.equal(version.kind, "completed");
  if (version.kind === "completed") assert.equal(version.stdout.trim(), process.version);
});

test("the production runner's pre-spawn recheck refuses the spawn after the assessment", posixOnly, async () => {
  const cwd = await scratch("before-spawn");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write("[]");`);
  for (const refusal of ["config-mutated", "timeout", "aborted"] as const) {
    let called = 0;
    assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      beforeSpawn: async () => { called += 1; return refusal; },
    })), { kind: refusal });
    assert.equal(called, 1);
  }
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    beforeSpawn: async () => { throw new Error("unobservable"); },
  })), { kind: "config-mutated" });
  await assert.rejects(readFile(marker), "no refused spawn ever ran");
  assert.equal((await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    beforeSpawn: async () => undefined,
  }))).kind, "completed");
});

test("invalid run bounds, argv, or options refuse the run before any check or spawn", posixOnly, async () => {
  const cwd = await scratch("run-admission");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write("[]");`);
  let assessed = 0;
  const deps = {
    assess: async (file: string, identity: NativeClaudeExecutableIdentity) => {
      assessed += 1;
      return assessNativeClaudeExecutable(file, identity);
    },
  };
  const bad: [string, Partial<Record<keyof NativeClaudeCommandRunOptions, unknown>>][] = [];
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1.5, 2 ** 53, "4096", 4096n,
    CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES + 1]) bad.push([`maxOutputBytes ${String(value)}`, { maxOutputBytes: value }]);
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, "5000", CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS + 1]) {
    bad.push([`timeoutMs ${String(value)}`, { timeoutMs: value }]);
  }
  bad.push(["cwd", { cwd: "relative" }], ["identity", { identity: { dev: 1, ino: 2 } }], ["env", { env: { BAD: 1 } }],
    ["signal", { signal: {} }], ["beforeSpawn", { beforeSpawn: "check" }]);
  for (const [label, overrides] of bad) {
    const options = { ...runOptions(cwd), ...overrides } as NativeClaudeCommandRunOptions;
    assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, options, deps), { kind: "failed" }, label);
  }
  const throwing = { ...runOptions(cwd) };
  Object.defineProperty(throwing, "maxOutputBytes", { get: () => { throw new Error("trap"); } });
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, throwing, deps), { kind: "failed" });
  const trappedArgs = new Proxy(["--version"], { get: (target, key) => (key === "0" ? (() => { throw new Error("trap"); })() : Reflect.get(target, key)) });
  for (const args of [trappedArgs, "--version" as unknown as string[], ["--version", 1 as unknown as string], null as unknown as string[]]) {
    assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, args, runOptions(cwd), deps), { kind: "failed" });
  }
  assert.equal(assessed, 0, "nothing invalid reaches the executable assessment");
  await assert.rejects(readFile(marker), "nothing invalid ever ran");
});

test("argv and options mutated while the runner awaits change neither what runs nor its bounds", posixOnly, async () => {
  const cwd = await scratch("run-snapshot");
  const elsewhere = await scratch("run-snapshot-elsewhere");
  const marker = join(elsewhere, "ran");
  await agentsScript(cwd, `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));`);
  await agentsScript(elsewhere, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");`);

  // The caller's argv and options are mutated after the call returned its promise,
  // during the assessment, and again from the pre-spawn hook.
  const args = ["agents", "--json", "--all"];
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
  const identity = { ...trustedIdentity };
  const options = { env, cwd, identity, timeoutMs: 5_000, maxOutputBytes: 4_096 } as {
    -readonly [K in keyof NativeClaudeCommandRunOptions]: NativeClaudeCommandRunOptions[K];
  };
  const mutate = (): void => {
    args.splice(0, args.length, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
    env.INJECTED = "1";
    options.cwd = elsewhere;
    options.maxOutputBytes = 1;
    options.timeoutMs = 1;
    options.identity = { dev: 1n, ino: 2n };
    identity.ino = 3n;
  };
  let assessedIdentity: NativeClaudeExecutableIdentity | undefined;
  options.beforeSpawn = async () => { mutate(); return undefined; };
  const pending = runBoundedNativeClaudeCommand(trustedNode, args, options, {
    assess: async (file, assessed) => {
      mutate();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assessedIdentity = assessed;
      return assessNativeClaudeExecutable(file, assessed);
    },
  });
  mutate();
  const result = await pending;
  assert.deepEqual(assessedIdentity, trustedIdentity);
  assert.ok(Object.isFrozen(assessedIdentity));
  assert.equal(result.kind, "completed", JSON.stringify(result));
  if (result.kind === "completed") {
    assert.deepEqual(JSON.parse(result.stdout), { argv: ["--json", "--all"], env: await imageReportedEnv({ PATH: "/usr/bin:/bin" }), cwd });
  }
  await assert.rejects(readFile(marker), "the mutated argv or cwd never ran");
});

/** A private trusted copy of the Node image, so a test may replace or rewrite it. */
async function privateImage(dir: string, name = "claude"): Promise<{ file: string; identity: NativeClaudeExecutableIdentity }> {
  const file = join(dir, name);
  await copyFile(NODE, file);
  await chmod(file, 0o755);
  return { file, identity: await identityOf(file) };
}

test("on the macOS direct-spawn branch, a target replaced while the pre-spawn hook is pending never starts", posixOnly, async () => {
  const cwd = await scratch("darwin-replaced-during-hook");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write("[]");`);
  // The image lives apart from the cwd the child writes into.
  const bin = await scratch("darwin-replaced-during-hook-bin");
  const { file } = await privateImage(bin);
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const deps = {
    host: darwin,
    acl: async () => "no-acl" as const,
    // The real chain observation of this host stands in for the macOS image check,
    // so the runner takes its Darwin branch: a direct spawn of the pathname.
    assess: (target: string, expected: NativeClaudeExecutableIdentity) => assessNativeClaudeExecutable(target, expected, { host: HOST }),
  };
  for (const replace of [
    async () => { // An ordinary update: a new file renamed over the target.
      const staged = await privateImage(bin, "claude.next");
      await rename(staged.file, file);
    },
    async () => { await appendFile(file, Buffer.from([0])); }, // Rewritten in place, same inode.
  ]) {
    const result = await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity: await identityOf(file),
      beforeSpawn: async () => { await replace(); return undefined; },
    }), deps);
    assert.deepEqual(result, { kind: "executable-changed" });
    await assert.rejects(readFile(marker), "the replaced image never started");
  }
  // Control: the same Darwin branch spawns when nothing changes during the hook.
  const control = await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity: await identityOf(file), beforeSpawn: async () => undefined,
  }), deps);
  assert.equal(control.kind, "completed", JSON.stringify(control));
});

test("the inventory runs only on the image that passed the build check, refused before any spawn", posixOnly, async () => {
  const cwd = await scratch("image-bound-between-runs");
  const marker = join(cwd, "inventory-ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write(${JSON.stringify(inventory(liveJob({ cwd })))});`);
  const { file, identity } = await privateImage(await scratch("image-bound-between-runs-bin"));
  const inventoryOptions: NativeClaudeCommandRunOptions[] = [];
  // The real runner, except that the build check reports an admitted version for
  // the image it really assessed; the image is then rewritten in place (same inode).
  const runner: NativeClaudeCommandRunner = async (target, args, options) => {
    const result = await runBoundedNativeClaudeCommand(target, args, options);
    if (args.length === 1 && args[0] === "--version") {
      if (result.kind !== "completed") return result;
      await appendFile(target, Buffer.from([0]));
      return { ...result, stdout: `${VERIFIED} (Claude Code)\n` };
    }
    inventoryOptions.push(options);
    return result;
  };
  const outcome = await resolveNativeClaudeDaemonAttach({
    file, identity, env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir }, cwd, sessionId: SESSION, workspace: cwd, runner,
  });
  assert.equal((await identityOf(file)).ino, identity.ino, "the rewrite kept the inode");
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "executable-changed" });
  assert.equal(inventoryOptions.length, 1);
  assert.match(inventoryOptions[0]!.expectedImage ?? "", /^\d+:\d+:\d+:\d+:\d+$/u, "the version image binds the inventory admission");
  await assert.rejects(readFile(marker), "the unchecked image never ran the inventory");

  // Control: an unchanged image passes the binding and its inventory is read.
  const controlled: NativeClaudeCommandRunner = async (target, args, options) => {
    const result = await runBoundedNativeClaudeCommand(target, args, options);
    return args.length === 1 && result.kind === "completed" ? { ...result, stdout: `${VERIFIED} (Claude Code)\n` } : result;
  };
  const accepted = await resolveNativeClaudeDaemonAttach({
    file, identity, env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir }, cwd, sessionId: SESSION, workspace: cwd, runner: controlled,
  });
  assert.equal(accepted.outcome, "exact-live-job", JSON.stringify(accepted));
  assert.equal(await readFile(marker, "utf8"), "x");
});

test("abort during the final pre-spawn handoff never starts the child", posixOnly, async () => {
  const cwd = await scratch("abort-after-final-observation");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write("[]");`);
  const controller = new AbortController();
  const { signal } = controller;
  const remove = signal.removeEventListener.bind(signal);
  let removals = 0;
  Object.defineProperty(signal, "removeEventListener", {
    value: (...args: Parameters<AbortSignal["removeEventListener"]>) => {
      remove(...args);
      // Assessment, hook, then the final chain observation: abort at its handoff,
      // after that observation's own checks and before the runner resumes.
      if (args[0] === "abort" && ++removals === 3) queueMicrotask(() => controller.abort());
    },
  });
  const result = await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    signal, beforeSpawn: async () => undefined,
  }));
  assert.deepEqual(result, { kind: "aborted" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(readFile(marker), { code: "ENOENT" }, "the child never ran");
  // A fourth removal would be a spawned child's settlement.
  assert.equal(removals, 3, "the abort fired at the final observation's handoff, and nothing spawned");
});

test("a never-settling pre-spawn hook is bounded by the runner's deadline and signal, and no child starts", posixOnly, async () => {
  const cwd = await scratch("before-spawn-pending");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write("[]");`);
  const never = () => new Promise<undefined>(() => undefined);

  let started = performance.now();
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    timeoutMs: 500, beforeSpawn: never,
  })), { kind: "timeout" });
  assert.ok(performance.now() - started < 2_000, "settles at the run's own deadline");

  const controller = new AbortController();
  let hookStarted: () => void = () => undefined;
  const hookPromise = new Promise<void>((resolve) => { hookStarted = resolve; });
  started = performance.now();
  const pending = runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    timeoutMs: 5_000, signal: controller.signal, beforeSpawn: () => { hookStarted(); return never(); },
  }));
  await hookPromise;
  controller.abort();
  assert.deepEqual(await pending, { kind: "aborted" });
  assert.ok(performance.now() - started < 2_000, "settles at the abort, well before the deadline");

  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(readFile(marker), "no child was started after a pending hook");
});

test("the Linux entry child is started from the running image, never from process.execPath", linuxOnly, async () => {
  const cwd = await scratch("running-image");
  await agentsScript(cwd, "process.stdout.write('[]');");
  const original = process.execPath;
  try {
    process.execPath = join(cwd, "no-such-node");
    const result = await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd));
    assert.equal(result.kind, "completed");
    if (result.kind === "completed") assert.equal(result.stdout, "[]");
  } finally {
    process.execPath = original;
  }
  assert.equal(process.execPath, original);
});

test("the runner enters the exact image shell-free with the exact argv, env copy, and cwd", posixOnly, async () => {
  const cwd = await scratch("exact-entry");
  await agentsScript(cwd, [
    "process.stderr.write('noise on stderr');",
    "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), exe: process.execPath }));",
  ].join("\n"));
  const env = { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: join(cwd, "cfg") };
  const result = await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { env: { ...env } }));
  assert.equal(result.kind, "completed");
  if (result.kind !== "completed") return;
  assert.deepEqual(JSON.parse(result.stdout), {
    argv: ["--json", "--all"],
    env: await imageReportedEnv(env),
    cwd,
    exe: trustedNode,
  });
  assert.ok(!result.stdout.includes("noise"), "stderr is never returned");
  assert.match(result.image, /^\d+:\d+:\d+:\d+:\d+$/u);
});

test("end to end, a native image that is not an admitted Claude build never has its inventory read", posixOnly, async () => {
  const cwd = await scratch("e2e-unverified");
  const marker = join(cwd, "inventory-ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write(${JSON.stringify(inventory(liveJob({ cwd })))});`);
  const outcome = await resolveNativeClaudeDaemonAttach({
    file: trustedNode, identity: trustedIdentity, env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir },
    cwd, sessionId: SESSION, workspace: cwd,
  });
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "unverified-build" });
  await assert.rejects(readFile(marker));
});

test("an identity mismatch, a replaceable ancestor, or a linked ancestor refuses the target without executing it", posixOnly, async () => {
  const cwd = await scratch("trusted-path");
  const marker = join(cwd, "ran");
  await agentsScript(cwd, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdout.write("[]");`);
  const refused = { kind: "executable-refused" };

  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity: { dev: trustedIdentity.dev, ino: trustedIdentity.ino + 1n },
  })), refused, "not the launcher-resolved identity");

  for (const mode of [0o757, 0o777]) {
    const open = join(fixtureRoot, `replaceable-${mode.toString(8)}`);
    await mkdir(open);
    await chmod(open, mode);
    const linked = join(open, "claude");
    await link(trustedNode, linked);
    try {
      assert.deepEqual(await runBoundedNativeClaudeCommand(linked, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
        identity: await identityOf(linked),
      })), refused, `ancestor mode ${mode.toString(8)}`);
    } finally {
      await rm(linked, { force: true });
    }
  }

  const viaLink = join(fixtureRoot, "bin-link");
  await symlink(join(fixtureRoot, "bin"), viaLink);
  assert.deepEqual(await runBoundedNativeClaudeCommand(join(viaLink, "claude"), CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd)), refused, "linked ancestor");
  await symlink(trustedNode, join(cwd, "claude-link"));
  assert.deepEqual(await runBoundedNativeClaudeCommand(join(cwd, "claude-link"), CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity: trustedIdentity,
  })), refused, "linked target");
  // Owner check, isolated: the same image is refused for any other effective user.
  assert.deepEqual(await assessNativeClaudeExecutable(trustedNode, trustedIdentity, { host: { ...HOST, effectiveUid: HOST.effectiveUid + 1 } }), { status: "refused" });
  await assert.rejects(readFile(marker), "no refused target was ever executed");
  assert.equal((await assessNativeClaudeExecutable(trustedNode, trustedIdentity)).status, "accepted", "positive control");
});

test("non-native images, including a malformed PT_INTERP, are refused before any spawn", linuxOnly, async () => {
  const cwd = await scratch("images");
  const marker = join(cwd, "ran");
  const nodeHead = (await readFile(trustedNode)).subarray(0, 64 * 1024);
  const candidates: Record<string, Buffer | string> = {
    "text-no-shebang": `touch '${marker}'\n`,
    "elf-header-then-script": Buffer.concat([nodeHead.subarray(0, 64), Buffer.from(`\ntouch '${marker}'\n`)]),
    "shell-script": `#!/bin/sh\ntouch '${marker}'\n`,
    "truncated-elf": nodeHead,
    "foreign-arch-elf": (() => {
      const copy = Buffer.from(nodeHead);
      copy.writeUInt16LE(process.arch === "arm64" ? 62 : 183, 18);
      return copy;
    })(),
  };
  for (const [name, content] of Object.entries(candidates)) {
    const file = join(cwd, name);
    await writeFile(file, content);
    await chmod(file, 0o755);
    const identity = await identityOf(file);
    assert.deepEqual(await assessNativeClaudeExecutable(file, identity), { status: "refused" }, name);
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity })), { kind: "executable-refused" }, name);
  }

  // A complete native image whose PT_INTERP lacks its NUL terminator passes every
  // other header check; the loader would reject it with ENOEXEC.
  const badInterp = join(cwd, "interp-without-nul");
  await copyFile(trustedNode, badInterp);
  await chmod(badInterp, 0o755);
  const head = (await readFile(trustedNode)).subarray(0, 64 * 1024);
  const phoff = Number(head.readBigUInt64LE(32));
  const phnum = head.readUInt16LE(56);
  let interpEnd = -1;
  for (let index = 0; index < phnum; index += 1) {
    const at = phoff + index * 56;
    if (head.readUInt32LE(at) === 3) interpEnd = Number(head.readBigUInt64LE(at + 8) + head.readBigUInt64LE(at + 32)) - 1;
  }
  if (interpEnd > 0) {
    const handle = await open(badInterp, "r+");
    try { await handle.write(Buffer.from("A"), 0, 1, interpEnd); } finally { await handle.close(); }
    assert.deepEqual(await assessNativeClaudeExecutable(badInterp, await identityOf(badInterp)), { status: "refused" }, "PT_INTERP without NUL");
  }
  await rm(badInterp, { force: true });
  await assert.rejects(readFile(marker), "no candidate was ever executed");
});

test("the Linux entry child never retries an ENOEXEC image through a shell, even past the image check", linuxOnly, async () => {
  const cwd = await scratch("entry-no-shell");
  const marker = join(cwd, "ran");
  const file = join(cwd, "script-no-shebang");
  await writeFile(file, `touch '${marker}'\n`);
  await chmod(file, 0o755);
  const stats = await lstat(file, { bigint: true });
  const state = {
    dev: stats.dev, ino: stats.ino, mode: Number(stats.mode), uid: Number(stats.uid), gid: Number(stats.gid),
    size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs,
  };
  // Bypass the image check on purpose: only the execve entry stands between this file and /bin/sh.
  const result = await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity: { dev: stats.dev, ino: stats.ino },
    // The aborting entry child prints a native stack trace to stderr.
    maxOutputBytes: CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES,
  }), { assess: async () => ({ status: "accepted", snapshot: { ancestors: [], target: state } }) });
  assert.deepEqual(result, { kind: "abnormal-exit" });
  await assert.rejects(readFile(marker), "the file was never interpreted by a shell");
});

/** A minimal thin 64-bit Mach-O `MH_EXECUTE` header with one 8-byte load command (never executed). */
function syntheticMachO(cpu: number): Buffer {
  const bytes = Buffer.alloc(32 + 8);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpu, 4);
  bytes.writeUInt32LE(2, 12);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(8, 20);
  return bytes;
}

test("macOS rules are decided deterministically from the launcher's Darwin checks, without a macOS session", posixOnly, async () => {
  const cwd = await scratch("darwin-rules");
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const machO = join(cwd, "claude-macho");
  await writeFile(machO, syntheticMachO(0x0100000c));
  await chmod(machO, 0o755);
  const machOIdentity = await identityOf(machO);
  const script = join(cwd, "claude-script");
  await writeFile(script, "#!/bin/sh\nexit 0\n");
  await chmod(script, 0o755);
  const aclPaths: string[] = [];
  const noAcl = async (path: string) => { aclPaths.push(path); return "no-acl" as const; };
  // Assessment only: nothing below spawns.
  assert.equal((await assessNativeClaudeExecutable(machO, machOIdentity, { host: darwin, acl: noAcl })).status, "accepted");
  assert.equal(aclPaths.at(-1), machO, "every ancestor and the target get an ACL proof");
  assert.ok(aclPaths.includes("/") && aclPaths.includes(cwd));
  for (const verdict of ["untrusted", "unprovable"] as const) {
    assert.deepEqual(await assessNativeClaudeExecutable(machO, machOIdentity, { host: darwin, acl: async () => verdict }), { status: "refused" }, verdict);
  }
  assert.deepEqual(await assessNativeClaudeExecutable(script, await identityOf(script), { host: darwin, acl: noAcl }), { status: "refused" });
  if (process.platform === "linux") {
    assert.deepEqual(await assessNativeClaudeExecutable(trustedNode, trustedIdentity, { host: darwin, acl: noAcl }), { status: "refused" }, "an ELF is not a macOS image");
    assert.deepEqual(await assessNativeClaudeExecutable(machO, machOIdentity, { host: HOST }), { status: "refused" }, "a Mach-O is not a Linux image");
  }
  assert.deepEqual(await assessNativeClaudeExecutable(machO, machOIdentity, { host: { ...darwin, uvVersion: "1.44.1" }, acl: noAcl }), { status: "refused" });
  assert.deepEqual(await assessNativeClaudeExecutable(machO, machOIdentity, { host: { ...darwin, osRelease: "18.7.0" }, acl: noAcl }), { status: "refused" });
  assert.deepEqual(await assessNativeClaudeExecutable(machO, machOIdentity, { host: { ...darwin, uvVersion: undefined }, acl: noAcl }), { status: "refused" });
});

test("an interrupted macOS assessment waits for its ACL listing and keeps cleanup-unconfirmed", posixOnly, async () => {
  const cwd = await scratch("darwin-acl-interrupt");
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const machO = join(cwd, "claude-macho");
  await writeFile(machO, syntheticMachO(0x0100000c));
  await chmod(machO, 0o755);
  const identity = await identityOf(machO);
  for (const settled of ["cleanup-unconfirmed", "no-acl"] as const) {
    let listings = 0;
    let finish: (verdict: "cleanup-unconfirmed" | "no-acl") => void = () => undefined;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const acl = (): Promise<"cleanup-unconfirmed" | "no-acl"> => {
      listings += 1;
      started();
      return new Promise((resolve) => { finish = resolve; });
    };
    const controller = new AbortController();
    let done = false;
    // Never spawns: the synthetic Mach-O stops at the ACL step, and an abort follows.
    // The wrapper is in the path here too: a listing it already started still
    // gets its own cleanup window, and an unconfirmed cleanup outranks the abort.
    const pending = runBoundedNativeClaudeCommand(machO, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity, signal: controller.signal,
    }), { host: darwin, acl: createOncePerResolutionAclProof(acl) }).then((result) => { done = true; return result; });
    await startedPromise;
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(done, false, "the runner waits for the listing already started");
    finish(settled);
    assert.deepEqual(await pending, { kind: settled === "cleanup-unconfirmed" ? "cleanup-unconfirmed" : "aborted" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(listings, 1, "no listing starts after the interruption");
  }
  // Delivered without interruption, an unconfirmed listing cleanup is preserved, not collapsed into refusal.
  assert.deepEqual(await runBoundedNativeClaudeCommand(machO, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity }), {
    host: darwin, acl: async () => "cleanup-unconfirmed",
  }), { kind: "cleanup-unconfirmed" });
  assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, { host: darwin, acl: async () => "cleanup-unconfirmed" }), { status: "cleanup-unconfirmed" });
});

test("nonzero exit, oversized output, timeout, and abort settle only after the process group is gone", posixOnly, async () => {
  const cwd = await scratch("bounds");
  await agentsScript(cwd, "process.stdout.write('[]'); process.exit(3);");
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd)), { kind: "abnormal-exit" });

  await agentsScript(cwd, "process.stderr.write('x'.repeat(10000)); process.stdout.write('[]');");
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd)), { kind: "oversized" });

  const pidFile = join(cwd, "pid");
  await agentsScript(cwd, [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    `writeFileSync(${JSON.stringify(pidFile)}, helper.pid + '\\n');`,
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const started = performance.now();
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { timeoutMs: 1_000 })), { kind: "timeout" });
  assert.ok(performance.now() - started < 1_000 + CLAUDE_AGENTS_INVENTORY_CLEANUP_MS + 500);
  const timedOutHelper = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(gone(timedOutHelper), "settled only after the timed-out group (helper included) was gone");

  await rm(pidFile, { force: true });
  const controller = new AbortController();
  const pending = runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { signal: controller.signal }));
  const abortedHelper = await waitForPid(pidFile);
  controller.abort();
  assert.deepEqual(await pending, { kind: "aborted" });
  assert.ok(gone(abortedHelper), "settled only after the aborted group (helper included) was gone");

  const already = new AbortController();
  already.abort();
  assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { signal: already.signal })), { kind: "aborted" });
});

test("a clean exit that leaves a group member behind is cleanup-unconfirmed, never evidence, and is never signalled", posixOnly, async () => {
  const cwd = await scratch("lingering");
  const pidFile = join(cwd, "pid");
  await agentsScript(cwd, [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
    "helper.unref();",
    `writeFileSync(${JSON.stringify(pidFile)}, helper.pid + '\\n');`,
    "process.stdout.write('[]');",
  ].join("\n"));
  let helper: number | undefined;
  try {
    assert.deepEqual(await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { timeoutMs: 1_000 })), { kind: "cleanup-unconfirmed" });
    helper = Number((await readFile(pidFile, "utf8")).trim());
    assert.equal(gone(helper), false, "after the leader was reaped the runner signals nothing");
  } finally {
    // Test hygiene: stop the one helper this fixture started.
    helper ??= Number((await readFile(pidFile, "utf8").catch(() => "")).trim()) || undefined;
    if (helper !== undefined) { try { process.kill(helper, "SIGKILL"); } catch { /* already gone */ } }
  }
});

test("an executable that changes during the run is executable-changed, never evidence", posixOnly, async () => {
  const cwd = await scratch("changed");
  // A separate private copy, so the fixture can change it without touching the shared image.
  const file = join(fixtureRoot, "bin", "claude-changing");
  await copyFile(trustedNode, file);
  await chmod(file, 0o755);
  try {
    await agentsScript(cwd, `require('node:fs').chmodSync(${JSON.stringify(file)}, 0o700); process.stdout.write('[]');`);
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity: await identityOf(file),
    })), { kind: "executable-changed" });
  } finally {
    await rm(file, { force: true });
  }
});

// --- Unrelated directory-entry churn versus real authority changes. ---

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A private trusted chain `<fixture>/<name>/bin/claude`, apart from any cwd. */
async function privateChain(name: string): Promise<{ outer: string; bin: string; file: string; identity: NativeClaudeExecutableIdentity }> {
  const outer = await scratch(name);
  const bin = join(outer, "bin");
  await mkdir(bin, { mode: 0o700 });
  return { outer, bin, ...await privateImage(bin) };
}

/** Create and remove one unrelated entry in each owned directory, after the stamp clock has advanced. */
function churnSource(dirs: readonly string[]): string {
  return [
    "const fs = require('node:fs');",
    "const until = Date.now() + 20; while (Date.now() < until) { /* let the stamp clock advance */ }",
    `for (const dir of ${JSON.stringify(dirs)}) { const entry = require('node:path').join(dir, '.unrelated-entry'); fs.writeFileSync(entry, 'x'); fs.rmSync(entry); }`,
  ].join("\n");
}

async function churn(dirs: readonly string[]): Promise<void> {
  await pause(20);
  for (const dir of dirs) {
    const entry = join(dir, ".unrelated-entry");
    await writeFile(entry, "x");
    await rm(entry);
  }
}

async function ctimeOf(path: string): Promise<bigint> {
  return (await lstat(path, { bigint: true })).ctimeNs;
}

test("unrelated entries created and removed beside the chain during a real inventory keep valid evidence", posixOnly, async () => {
  const cwd = await scratch("sibling-churn");
  const { outer, bin, file, identity } = await privateChain("sibling-churn-chain");
  // Every ancestor this fixture owns; shared parents of the fixture root are never touched.
  const owned = [fixtureRoot, outer, bin];
  const census = inventory(liveJob({ cwd }));
  await agentsScript(cwd, `${churnSource(owned)}\nprocess.stdout.write(${JSON.stringify(census)});`);
  const stampsBefore = await Promise.all(owned.map(ctimeOf));
  const target = await lstat(file, { bigint: true });

  // Churn while the pre-spawn hook is pending and again from inside the run.
  const run = await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity, beforeSpawn: async () => { await churn(owned); return undefined; },
  }));
  assert.equal(run.kind, "completed", JSON.stringify(run));
  if (run.kind === "completed") {
    assert.equal(run.stdout, census);
    assert.equal(run.image, `${target.dev}:${target.ino}:${target.size}:${target.mtimeNs}:${target.ctimeNs}`, "the exact image fingerprint");
  }
  const stampsAfter = await Promise.all(owned.map(ctimeOf));
  owned.forEach((dir, index) => assert.notEqual(stampsAfter[index], stampsBefore[index], `the churn really moved ${dir}'s stamp`));

  // End to end: churn between the build check and the inventory and inside the
  // inventory still yields the exact live job and a renderable attach selection.
  const runner: NativeClaudeCommandRunner = async (exe, args, options) => {
    const result = await runBoundedNativeClaudeCommand(exe, args, options);
    if (args.length !== 1 || result.kind !== "completed") return result;
    await churn(owned);
    return { ...result, stdout: `${VERIFIED} (Claude Code)\n` };
  };
  const outcome = await resolveNativeClaudeDaemonAttach({
    file, identity, env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir }, cwd, sessionId: SESSION, workspace: cwd, runner,
  });
  assert.equal(outcome.outcome, "exact-live-job", JSON.stringify(outcome));
  if (outcome.outcome === "exact-live-job") assert.equal(outcome.selector.value, SHORT);
  assert.equal(buildNativeClaudeAttachInvocation(outcome).status, "ready");
  const unchanged = await lstat(file, { bigint: true });
  assert.equal(unchanged.ctimeNs, target.ctimeNs, "the image itself never changed");
});

test("an ancestor permission or identity change during a real run is refused, never evidence", posixOnly, async () => {
  const cwd = await scratch("ancestor-authority");
  const marker = join(cwd, "ran");

  // A mode change on the image's parent (still owner-only, but a different authority).
  {
    const { bin, file, identity } = await privateChain("ancestor-mode-run");
    const target = await lstat(file, { bigint: true });
    await agentsScript(cwd, `require('node:fs').chmodSync(${JSON.stringify(bin)}, 0o750); process.stdout.write('[]');`);
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity })), { kind: "executable-changed" });
    const after = await lstat(file, { bigint: true });
    assert.equal(after.ctimeNs, target.ctimeNs, "only the ancestor changed");
  }

  // An ancestor swapped for a different directory holding the same, untouched image.
  {
    const { outer, bin, file, identity } = await privateChain("ancestor-swap-run");
    const target = await lstat(file, { bigint: true });
    const outerBefore = await lstat(outer, { bigint: true });
    const moved = `${outer}-old`;
    await agentsScript(cwd, [
      "const fs = require('node:fs');",
      `fs.renameSync(${JSON.stringify(outer)}, ${JSON.stringify(moved)});`,
      `fs.mkdirSync(${JSON.stringify(outer)}, { mode: 0o700 });`,
      `fs.renameSync(${JSON.stringify(join(moved, "bin"))}, ${JSON.stringify(bin)});`,
      "process.stdout.write('[]');",
    ].join("\n"));
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity })), { kind: "executable-changed" });
    const after = await lstat(file, { bigint: true });
    assert.ok(after.ino === target.ino && after.ctimeNs === target.ctimeNs, "the image itself is untouched");
    assert.notEqual((await lstat(outer, { bigint: true })).ino, outerBefore.ino, "the ancestor identity really changed");
  }

  // A mode change while the pre-spawn hook is pending never starts the child.
  {
    const { bin, file, identity } = await privateChain("ancestor-mode-hook");
    await agentsScript(cwd, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('[]');`);
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity, beforeSpawn: async () => { await chmod(bin, 0o750); return undefined; },
    })), { kind: "executable-changed" });
    await assert.rejects(readFile(marker), "the child never started");
  }

  // The same holds for the group: identical type, mode, and owner, a different
  // group, and the pre-spawn fence refuses the spawn.
  {
    const { bin, file, identity } = await privateChain("ancestor-group-hook");
    const own = Number((await lstat(bin)).gid);
    const other = process.getgroups?.().find((id) => id !== own);
    if (other !== undefined) {
      await agentsScript(cwd, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('[]');`);
      assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
        identity, beforeSpawn: async () => { await chown(bin, process.getuid!(), other); return undefined; },
      })), { kind: "executable-changed" });
      assert.equal(Number((await lstat(bin)).gid), other, "only the group moved");
      await assert.rejects(readFile(marker), "the child never started");
    }
  }

  // The image itself changed during the run (it cannot be rewritten while it
  // executes), beside churn, is still refused.
  {
    const { outer, bin, file, identity } = await privateChain("target-change-run");
    await agentsScript(cwd, `${churnSource([outer, bin])}\nfs.chmodSync(${JSON.stringify(file)}, 0o700); process.stdout.write('[]');`);
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity })), { kind: "executable-changed" });
  }
});

test("on macOS the executable path is proved once per resolution, and a moved directory stamp proves nothing", posixOnly, async () => {
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const outer = await scratch("darwin-once");
  const bin = join(outer, "bin");
  await mkdir(bin, { mode: 0o700 });
  const machO = join(bin, "claude");
  await writeFile(machO, syntheticMachO(0x0100000c));
  await chmod(machO, 0o755);
  const identity = await identityOf(machO);
  // Exactly one pass, in path order, ending at the target. Churn during it moves
  // the parent's stamp and size and changes no authority.
  const listed: string[] = [];
  let churned = false;
  const stampBefore = await ctimeOf(bin);
  const accepted = await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    acl: async (path) => {
      listed.push(path);
      if (path === machO && !churned) { churned = true; await churn([bin, outer]); }
      return "no-acl";
    },
  });
  const stampAfter = await ctimeOf(bin);
  assert.equal(accepted.status, "accepted", "a moved directory stamp is not a path change");
  assert.notEqual(stampAfter, stampBefore, "the churn really moved the parent's stamp");
  assert.equal(listed.at(-1), machO, "the target is proved last");
  assert.equal(new Set(listed).size, listed.length, "no object is listed twice in one assessment");
  for (const path of ["/", outer, bin, machO]) assert.ok(listed.includes(path), `${path} is proved`);
  if (accepted.status === "accepted") assert.equal(accepted.snapshot.ancestors.at(-1)?.ctimeNs, stampAfter, "the accepted chain carries the observed stamp");
  // That one pass still decides: an ACL that grants replacement refuses, an
  // unprovable listing refuses, an unconfirmed cleanup is preserved, and a real
  // permission change during the proof refuses whatever the verdict says.
  for (const [verdict, expected] of [
    ["untrusted", "refused"], ["unprovable", "refused"], ["cleanup-unconfirmed", "cleanup-unconfirmed"],
  ] as const) {
    assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, {
      host: darwin, acl: async () => verdict,
    }), { status: expected }, verdict);
  }
  assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    acl: async (path) => {
      if (path === machO) await chmod(bin, 0o750);
      return "no-acl";
    },
  }), { status: "refused" });
  await chmod(bin, 0o700);
});

test("on the macOS branch, a path the one proof cannot certify stops at the first object and never spawns", posixOnly, async () => {
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const cwd = await scratch("darwin-unproved-run");
  const machO = join(cwd, "claude");
  await writeFile(machO, syntheticMachO(0x0100000c));
  await chmod(machO, 0o755);
  const listed: string[] = [];
  assert.deepEqual(await runBoundedNativeClaudeCommand(machO, CLAUDE_AGENTS_INVENTORY_ARGS,
    runOptions(cwd, { identity: await identityOf(machO) }), {
      host: darwin, acl: async (path) => { listed.push(path); return "untrusted"; } }), { kind: "executable-refused" });
  assert.deepEqual(listed, ["/"], "the pass stops at the first object it cannot prove");
});

test("one resolution's ACL proof is bound to the state the assessment observed", async () => {
  const at = performance.now() + 1_000;
  const paths = ["/", "/Users/dev", "/Users/dev/.local/bin/claude"];
  const observed = (mode: number): NativeClaudeObjectState => ({
    dev: 42n, ino: 7n, mode, uid: 501, gid: 20, size: 1024n, mtimeNs: 1n, ctimeNs: 1n,
  });
  const listed: string[] = [];
  const resolution = createOncePerResolutionAclProof(async (path) => { listed.push(path); return "no-acl"; });
  for (const path of paths) for (let pass = 0; pass < 3; pass += 1) {
    assert.equal(await resolution(path, at, observed(0o40755)), "no-acl");
  }
  assert.deepEqual(listed, paths, "one listing per object per resolution");
  // The pathname is untouched and only the observed authority differs.
  assert.equal(await resolution(paths[1]!, at, observed(0o40700)), "unprovable", "another authority is not the proved object");
  assert.equal(listed.length, paths.length, "the refused observation started no second listing");
  // The proof is entered synchronously, so a cache miss cannot start a listing
  // after the runner's interruption guard has been passed.
  let entered = false;
  const pending = createOncePerResolutionAclProof(async () => { entered = true; return "no-acl"; })(paths[0]!, at, observed(0o40755));
  assert.equal(entered, true, "the listing starts before the wrapper yields");
  assert.equal(await pending, "no-acl");
  // Only an accepted verdict is remembered, so a transient failure is proved again.
  const calls: string[] = [];
  const answers = ["unprovable", "untrusted", "cleanup-unconfirmed", "no-acl"] as const;
  const retry = createOncePerResolutionAclProof(async (path) => { calls.push(path); return answers[calls.length - 1] ?? "no-acl"; });
  for (const expected of ["unprovable", "untrusted", "cleanup-unconfirmed", "no-acl", "no-acl"] as const) {
    assert.equal(await retry(paths[1]!, at, observed(0o40755)), expected);
  }
  assert.equal(calls.length, 4, "the accepted answer is reused, every other answer is proved again");
  // A new resolution is a new proof, never an invalidated resolution's answer.
  const next = createOncePerResolutionAclProof(async (path) => { listed.push(path); return "owner-only"; });
  assert.equal(await next(paths[0]!, at, observed(0o40755)), "owner-only");
  assert.deepEqual(listed.slice(paths.length), [paths[0]], "the next resolution lists the path again");
});

test("on macOS the proof is bound to the objects it named: churn reuses one pass, an ancestor authority change between commands refuses before the spawn", darwinOnly, async () => {
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const cwd = await scratch("darwin-bound-run");
  const marker = join(cwd, "ran");
  const { bin, file, identity } = await privateChain("darwin-bound-run-chain");
  const census = inventory(liveJob({ cwd }));
  await agentsScript(cwd, [
    churnSource([bin]),
    `fs.writeFileSync(${JSON.stringify(marker)}, 'x');`,
    `process.stdout.write(${JSON.stringify(census)});`,
  ].join("\n"));

  // One real resolution: the build check, churn beside the chain between the two
  // commands and again inside the inventory, through the real runner and its real
  // assessment under a proof that counts what it actually lists. Churn moves only
  // size and stamps, so the inventory reuses the build check's verdicts.
  const listed: string[] = [];
  const proofs: unknown[] = [];
  const shared = createOncePerResolutionAclProof(async (path) => { listed.push(path); return "no-acl"; });
  const runner: NativeClaudeCommandRunner = async (exe, args, options, deps) => {
    proofs.push(deps?.acl);
    const result = await runBoundedNativeClaudeCommand(exe, args, options, { host: darwin, acl: shared });
    if (args.length !== 1 || result.kind !== "completed") return result;
    await churn([bin]);
    return { ...result, stdout: `${VERIFIED} (Claude Code)\n` };
  };
  const resolution = () => resolveNativeClaudeDaemonAttach({
    file, identity, env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir }, cwd,
    sessionId: SESSION, workspace: cwd, runner,
  });
  const outcome = await resolution();
  assert.equal(outcome.outcome, "exact-live-job", JSON.stringify(outcome));
  assert.equal(new Set(listed).size, listed.length, "one actual listing pass across the build check and the inventory");
  for (const path of ["/", bin, file]) assert.ok(listed.includes(path), `${path} is proved`);
  await rm(marker);

  // Each command carries its resolution's own proof; the next proves again.
  assert.equal(proofs.length, 2, "the build check and the inventory of one resolution");
  assert.ok(proofs[0] !== undefined && proofs[0] === proofs[1], "both commands share one proof");
  await resolution();
  assert.notEqual(proofs[2], proofs[0], "the next resolution proves the path again");
  assert.equal(proofs[2], proofs[3], "and shares it across its own two commands");
  await rm(marker);

  // The same proof facing another object between commands: the remembered verdict
  // is voided, the command is refused before the spawn, nothing is listed again.
  const mode = Number((await lstat(bin)).mode) & 0o777;
  chmodSync(bin, 0o750);
  const proved = listed.length;
  assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS,
    runOptions(cwd, { identity }), { host: darwin, acl: shared }), { kind: "executable-refused" });
  assert.equal(listed.length, proved, "the voided proof started no second listing");
  await assert.rejects(readFile(marker), "nothing was ever spawned");
  await chmod(bin, mode);
});
