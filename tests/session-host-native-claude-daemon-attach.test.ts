import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import {
  appendFile, chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { after, before } from "node:test";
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
  isClaudeDaemonAttachSupportedVersion,
  resolveNativeClaudeDaemonAttach,
  runBoundedNativeClaudeCommand,
  type NativeClaudeCommandRunOptions,
  type NativeClaudeCommandRunResult,
  type NativeClaudeCommandRunner,
  type NativeClaudeDaemonAttachOutcome,
  type NativeClaudeDaemonAttachRequest,
  type NativeClaudeExecutableIdentity,
} from "../src/session-host/native-claude-daemon-attach";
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
  const root = await lstat(fixtureRoot, { bigint: true });
  fixtureIdentity = { dev: root.dev, ino: root.ino };
  configDir = join(fixtureRoot, "cfg");
  await mkdir(configDir);
  await writeFile(join(configDir, ".claude.json"), "{}\n");
  if (process.platform === "linux" || process.platform === "darwin") {
    const bin = join(fixtureRoot, "bin");
    await mkdir(bin, { mode: 0o755 });
    trustedNode = join(bin, "claude");
    await copyFile(NODE, trustedNode);
    await chmod(trustedNode, 0o755);
    const stats = await lstat(trustedNode, { bigint: true });
    trustedIdentity = { dev: stats.dev, ino: stats.ino };
  }
});

after(async () => {
  if (fixtureRoot === "") return;
  if (preserveRequested()) {
    console.info(`retained native Claude daemon fixture: ${fixtureRoot}`);
    return;
  }
  const root = await lstat(fixtureRoot, { bigint: true });
  assert.ok(root.isDirectory() && root.dev === fixtureIdentity?.dev && root.ino === fixtureIdentity.ino,
    `refusing cleanup of a changed native Claude daemon fixture: ${fixtureRoot}`);
  await rm(fixtureRoot, { recursive: true });
});

async function freshConfig(name: string, content: string | null = "{}\n"): Promise<string> {
  const dir = join(fixtureRoot, name);
  await mkdir(dir);
  if (content !== null) await writeFile(join(dir, ".claude.json"), content);
  return dir;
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
    env: { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin", DROPPED: undefined },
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
    assert.deepEqual({ ...run.options.env }, { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin" });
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

test("the read runs only against an initialized configuration and refuses one it changed", async () => {
  const uninitialized = { outcome: "unavailable", reason: "config-uninitialized" };
  for (const [name, content] of [["cfg-missing", null], ["cfg-empty", ""]] as const) {
    const dir = await freshConfig(name, content);
    const runs: RecordedRun[] = [];
    assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
      env: { CLAUDE_CONFIG_DIR: dir }, runner: syntheticRunner(completed("[]"), runs),
    })), uninitialized, name);
    assert.equal(runs.length, 0, "nothing is spawned against an uninitialized configuration");
  }
  const linked = await freshConfig("cfg-linked", null);
  await symlink(join(configDir, ".claude.json"), join(linked, ".claude.json"));
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: linked }, runner: syntheticRunner(completed("[]")),
  })), uninitialized);

  // Without CLAUDE_CONFIG_DIR the selected file is $HOME/.claude.json.
  const home = await freshConfig("home-initialized");
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { HOME: home }, runner: syntheticRunner(completed("[]")),
  })), { outcome: "no-matching-live-job", reason: "no-entry" });
  const bareHome = await freshConfig("home-bare", null);
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { HOME: bareHome }, runner: syntheticRunner(completed("[]")),
  })), uninitialized);

  const mutated = { outcome: "unavailable", reason: "config-mutated" };
  const rewritten = await freshConfig("cfg-rewritten");
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: rewritten },
    runner: syntheticRunner(completed(inventory(liveJob())), [], undefined, () => appendFile(join(rewritten, ".claude.json"), " ")),
  })), mutated);
  const backedUp = await freshConfig("cfg-backed-up");
  let backup = 0;
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: backedUp },
    runner: syntheticRunner(completed(inventory(liveJob())), [], undefined, () => mkdir(join(backedUp, `backup-${++backup}`)).then(() => undefined)),
  })), mutated);
  const homeBackups = await freshConfig("home-backups");
  const homeConfig = join(homeBackups, ".claude");
  await mkdir(homeConfig);
  assert.deepEqual(await resolveNativeClaudeDaemonAttach(request({
    env: { HOME: homeBackups },
    runner: syntheticRunner(completed("[]"), [], undefined, () => mkdir(join(homeConfig, `backup-${++backup}`)).then(() => undefined)),
  })), mutated);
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
      env: useHome ? { HOME: dir } : { CLAUDE_CONFIG_DIR: dir },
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
      env: key === "CLAUDE_CONFIG_DIR" ? { CLAUDE_CONFIG_DIR: home } : { HOME: home },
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
  const events: string[] = [];
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: dir },
    runner: async (file, args, options) => {
      runs.push({ file, args, options });
      if (args[0] !== "--version") return completed(inventory(liveJob()));
      await appendFile(join(dir, ".claude.json"), " ");
      return completed(`${VERIFIED} (Claude Code)\n`);
    },
  }), (stage, code) => { if (stage === "posix-config") events.push(code); });
  assert.equal(outcome.outcome, "exact-live-job");
  assert.deepEqual(runs.map((r) => r.args), [CLAUDE_VERSION_ARGS, CLAUDE_AGENTS_INVENTORY_ARGS]);
  assert.equal(runs[0]!.options.deadline, runs[1]!.options.deadline);
  assert.deepEqual(events, ["refreshed-before-inventory"]);
});

test("a configuration removed during the build check is rechecked before the inventory, which never runs", async () => {
  const dir = await freshConfig("cfg-removed-during-version");
  const runs: string[] = [];
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    env: { CLAUDE_CONFIG_DIR: dir },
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
    assert.deepEqual({ ...run.options.env }, { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin" });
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
    assert.deepEqual({ ...ready.invocation.env }, { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin" });
  }
});

test("a request mutated in place while the resolver awaits changes no launch authority", async () => {
  const stdout = inventory(liveJob(), liveJob({ id: "0a1b2c3d", sessionId: OTHER_SESSION, cwd: "/other" }));
  const runs: RecordedRun[] = [];
  const swappedRuns: RecordedRun[] = [];
  const identity = { dev: IDENTITY.dev, ino: IDENTITY.ino };
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin" };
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
    assert.equal(run.options.env.CLAUDE_CONFIG_DIR, configDir);
  }
  const ready = buildNativeClaudeAttachInvocation(outcome);
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.invocation.cwd, CWD);
    assert.equal(ready.invocation.file, FILE);
    assert.equal(ready.invocation.env.CLAUDE_CONFIG_DIR, configDir);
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
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin" };
  const outcome = await resolveNativeClaudeDaemonAttach(request({
    env, clock, runner: syntheticRunner(completed(inventory(liveJob()))),
  }));
  env.CLAUDE_CONFIG_DIR = "/elsewhere";
  const ready = buildNativeClaudeAttachInvocation(outcome, { clock });
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.invocation.file, FILE);
    assert.deepEqual(ready.invocation.args, ["attach", SHORT]);
    assert.deepEqual({ ...ready.invocation.env }, { CLAUDE_CONFIG_DIR: configDir, PATH: "/usr/bin" });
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
    assert.deepEqual(JSON.parse(result.stdout), { argv: ["--json", "--all"], env: { PATH: "/usr/bin:/bin" }, cwd });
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
  const result = await runBoundedNativeClaudeCommand(trustedNode, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: join(cwd, "cfg") },
  }));
  assert.equal(result.kind, "completed");
  if (result.kind !== "completed") return;
  assert.deepEqual(JSON.parse(result.stdout), {
    argv: ["--json", "--all"],
    env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: join(cwd, "cfg") },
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

  for (const mode of [0o775, 0o757, 0o777]) {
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
    dev: stats.dev, ino: stats.ino, mode: Number(stats.mode), uid: Number(stats.uid),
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
    const pending = runBoundedNativeClaudeCommand(machO, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity, signal: controller.signal,
    }), { host: darwin, acl }).then((result) => { done = true; return result; });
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

  // The image itself changed during the run (it cannot be rewritten while it
  // executes), beside churn, is still refused.
  {
    const { outer, bin, file, identity } = await privateChain("target-change-run");
    await agentsScript(cwd, `${churnSource([outer, bin])}\nfs.chmodSync(${JSON.stringify(file)}, 0o700); process.stdout.write('[]');`);
    assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity })), { kind: "executable-changed" });
  }
});

test("on macOS a moved ancestor stamp needs a fresh, fenced ACL proof before acceptance", posixOnly, async () => {
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const outer = await scratch("darwin-stamp");
  const bin = join(outer, "bin");
  await mkdir(bin, { mode: 0o700 });
  const machO = join(bin, "claude");
  await writeFile(machO, syntheticMachO(0x0100000c));
  await chmod(machO, 0o755);
  const identity = await identityOf(machO);

  // Churn in the parent during the target's own listing (the last initial proof).
  const listed: string[] = [];
  let churned = false;
  const stampBefore = await ctimeOf(bin);
  const accepted = await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    acl: async (path) => {
      listed.push(path);
      if (path === machO && !churned) { churned = true; await churn([bin]); }
      return "no-acl";
    },
  });
  assert.equal(accepted.status, "accepted");
  const stampAfter = await ctimeOf(bin);
  assert.notEqual(stampAfter, stampBefore, "the churn really moved the parent's stamp");
  const initialProofEnd = listed.indexOf(machO) + 1;
  const initialProof = listed.slice(0, initialProofEnd);
  // Parallel suites can churn shared ancestors such as /tmp. That extends
  // the re-proof upward but must still include our deliberately moved suffix.
  assert.deepEqual(listed.slice(initialProofEnd).slice(-2), [bin, machO], "the moved ancestor and everything beneath it are re-proved, in path order");
  if (accepted.status === "accepted") assert.equal(accepted.snapshot.ancestors.at(-1)?.ctimeNs, stampAfter, "the accepted chain carries the re-proved stamp");

  // No churn: no re-proof. Check for incidental stamp changes before treating
  // an extra proof as a fast-path regression.
  const ancestors = initialProof.slice(0, -1);
  const initialStamps = await Promise.all(ancestors.map(ctimeOf));
  const once: string[] = [];
  assert.equal((await assessNativeClaudeExecutable(machO, identity, {
    host: darwin, acl: async (path) => { once.push(path); return "owner-only"; },
  })).status, "accepted");
  assert.deepEqual(once.slice(0, initialProof.length), initialProof);
  if (once.length !== initialProof.length) {
    const finalStamps = await Promise.all(ancestors.map(ctimeOf));
    assert.notDeepEqual(finalStamps, initialStamps, "an extra proof needs an observed stamp change");
  }

  // The re-proof is held to the same verdicts: an ACL that appeared refuses, and
  // an unconfirmed listing cleanup is kept.
  for (const [verdict, expected] of [
    ["untrusted", "refused"], ["unprovable", "refused"], ["cleanup-unconfirmed", "cleanup-unconfirmed"],
  ] as const) {
    let initial = true;
    assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, {
      host: darwin,
      acl: async (path) => {
        if (path === machO && initial) { initial = false; await churn([bin]); return "no-acl"; }
        return initial ? "no-acl" : verdict;
      },
    }), { status: expected }, verdict);
  }

  // A higher ancestor's stamp moving re-proves the whole suffix beneath it.
  const suffix: string[] = [];
  let outerChurned = false;
  assert.equal((await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    acl: async (path) => {
      suffix.push(path);
      if (path === machO && !outerChurned) { outerChurned = true; await churn([outer]); }
      return "no-acl";
    },
  })).status, "accepted");
  assert.deepEqual(suffix.slice(suffix.indexOf(machO) + 1).slice(-3), [outer, bin, machO]);

  // A pathname proof gathered while an ancestor's stamp was unstable is stale:
  // the repeated target proof decides, and an unexpected ACL there refuses.
  let targetListings = 0;
  assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    acl: async (path) => {
      if (path !== machO) return "no-acl";
      targetListings += 1;
      if (targetListings === 1) { await churn([bin]); return "no-acl"; }
      return "untrusted";
    },
  }), { status: "refused" });
  assert.equal(targetListings, 2, "the target was proved again after its parent's stamp moved");

  // A stamp that keeps moving across every proof is refused after bounded passes.
  let binListings = 0;
  const refusalCodes: string[] = [];
  assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    trace: (_stage, code) => refusalCodes.push(code),
    acl: async (path) => {
      if (path === bin) { binListings += 1; await churn([bin]); }
      return "no-acl";
    },
  }), { status: "refused" });
  assert.equal(binListings, 3, "the initial proof plus two fenced re-proofs, then refusal");
  assert.deepEqual(refusalCodes, ["recheck-ancestor-stamp-unstable"]);

  // A real permission change during a proof is refused regardless of the ACL verdict.
  assert.deepEqual(await assessNativeClaudeExecutable(machO, identity, {
    host: darwin,
    acl: async (path) => {
      if (path === machO) await chmod(bin, 0o750);
      return "no-acl";
    },
  }), { status: "refused" });
  await chmod(bin, 0o700);
});

test("on the macOS branch, churn before the spawn and during the run is re-proved, and an appeared ACL or abort is never evidence", posixOnly, async () => {
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const cwd = await scratch("darwin-churn-run");
  const marker = join(cwd, "ran");
  const { outer, bin, file, identity } = await privateChain("darwin-churn-run-chain");
  // The host's real chain observation stands in for the macOS image check, so the
  // runner takes its Darwin branch; every ACL listing below is a re-proof.
  const assess = (target: string, expected: NativeClaudeExecutableIdentity) => assessNativeClaudeExecutable(target, expected, { host: HOST });
  const census = inventory(liveJob({ cwd }));
  const churnAndCensus = `${churnSource([bin])}\nfs.writeFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write(${JSON.stringify(census)});`;

  // Valid evidence survives: the moved stamp is re-proved before the spawn and after the run.
  await agentsScript(cwd, churnAndCensus);
  const reproofs: { beforeSpawn: string[]; afterRun: string[] } = { beforeSpawn: [], afterRun: [] };
  const run = await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity, beforeSpawn: async () => { await churn([bin]); return undefined; },
  }), { host: darwin, assess, acl: async (path) => {
    const childRan = await readFile(marker).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    (childRan ? reproofs.afterRun : reproofs.beforeSpawn).push(path);
    return "no-acl";
  } });
  assert.equal(run.kind, "completed", JSON.stringify(run));
  if (run.kind === "completed") assert.equal(run.stdout, census);
  // A parallel test may also move an ancestor's directory stamp (e.g. /tmp),
  // extending a proof upward without changing this fixture's required suffix.
  for (const [phase, paths] of Object.entries(reproofs)) {
    assert.deepEqual(paths.slice(-2), [bin, file], `${phase} re-proves the moved ancestor and target in order`);
  }
  await rm(marker);

  // An ACL that appeared while the hook was pending: refused before the spawn.
  const refused: string[] = [];
  const trace = (_stage: string, code: string): void => { refused.push(code); };
  assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
    identity, beforeSpawn: async () => { await churn([bin]); return undefined; },
  }), { host: darwin, assess, trace, acl: async () => "untrusted" }), { kind: "executable-changed" });
  assert.deepEqual(refused.splice(0), ["recheck-acl-untrusted"]);
  await assert.rejects(readFile(marker), "the child never started");

  // An ACL that appeared during the run: the completed run is not evidence.
  assert.deepEqual(await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity }), {
    host: darwin, assess, trace, acl: async () => "unprovable",
  }), { kind: "executable-changed" });
  assert.deepEqual(refused, ["recheck-acl-unprovable"]);
  assert.equal(await readFile(marker, "utf8"), "x", "the run itself happened");
  await rm(marker);

  // An abort while a pre-spawn re-proof is listing waits for that listing and keeps its cleanup verdict.
  for (const settled of ["cleanup-unconfirmed", "no-acl"] as const) {
    let listings = 0;
    let finish: (verdict: "cleanup-unconfirmed" | "no-acl") => void = () => undefined;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    let done = false;
    const pending = runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity, signal: controller.signal, beforeSpawn: async () => { await churn([outer]); return undefined; },
    }), {
      host: darwin, assess,
      acl: () => { listings += 1; started(); return new Promise((resolve) => { finish = resolve; }); },
    }).then((result) => { done = true; return result; });
    await startedPromise;
    controller.abort();
    await pause(50);
    assert.equal(done, false, "the runner waits for the re-proof listing already started");
    finish(settled);
    assert.deepEqual(await pending, { kind: settled === "cleanup-unconfirmed" ? "cleanup-unconfirmed" : "aborted" });
    await pause(20);
    assert.equal(listings, 1, "no listing starts after the interruption");
    await assert.rejects(readFile(marker), "the child never started");
  }
});

test("on the macOS branch, a post-run re-proof honours abort and never extends the cleanup bound", posixOnly, async () => {
  const darwin = { ...HOST, platform: "darwin" as const, uvVersion: "1.52.1", osRelease: "23.6.0" };
  const cwd = await scratch("darwin-post-run");
  const { bin, file, identity } = await privateChain("darwin-post-run-chain");
  const assess = (target: string, expected: NativeClaudeExecutableIdentity) => assessNativeClaudeExecutable(target, expected, { host: HOST });
  // The run itself moves the parent's stamp, so the only listing is the post-run re-proof.
  await agentsScript(cwd, `${churnSource([bin])}\nprocess.stdout.write(${JSON.stringify(inventory(liveJob({ cwd })))});`);

  // An abort while the post-run listing is in flight: the runner waits for it,
  // keeps an unconfirmed cleanup, and otherwise never returns the completed run.
  for (const settled of ["cleanup-unconfirmed", "no-acl"] as const) {
    let listings = 0;
    let finish: (verdict: "cleanup-unconfirmed" | "no-acl") => void = () => undefined;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    let done = false;
    const pending = runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, {
      identity, signal: controller.signal,
    }), {
      host: darwin, assess,
      acl: () => { listings += 1; started(); return new Promise((resolve) => { finish = resolve; }); },
    }).then((result) => { done = true; return result; });
    await startedPromise;
    controller.abort();
    await pause(50);
    assert.equal(done, false, "the runner waits for the post-run listing already started");
    finish(settled);
    assert.deepEqual(await pending, { kind: settled === "cleanup-unconfirmed" ? "cleanup-unconfirmed" : "aborted" });
    await pause(20);
    assert.equal(listings, 1, "no listing starts after the interruption");
  }

  // A listing still unsettled at the cleanup deadline is cleanup-unconfirmed at
  // that deadline: its cutoff left room for its own reap inside the bound, and
  // no second cleanup window is granted.
  const timeoutMs = 1_500;
  let cutoff = Number.NaN;
  let release: (verdict: "no-acl") => void = () => undefined;
  const calledAt = performance.now();
  const late = await runBoundedNativeClaudeCommand(file, CLAUDE_AGENTS_INVENTORY_ARGS, runOptions(cwd, { identity, timeoutMs }), {
    host: darwin, assess,
    acl: (_path, at) => { cutoff = at; return new Promise((resolve) => { release = resolve; }); },
  });
  const elapsed = performance.now() - calledAt;
  release("no-acl");
  assert.deepEqual(late, { kind: "cleanup-unconfirmed" });
  assert.ok(cutoff - calledAt >= timeoutMs && cutoff - calledAt < timeoutMs + 100,
    `the post-run listing cutoff is the run deadline, a full reap window before the cleanup deadline (${cutoff - calledAt}ms)`);
  assert.ok(elapsed >= timeoutMs + CLAUDE_AGENTS_INVENTORY_CLEANUP_MS - 5 && elapsed < timeoutMs + CLAUDE_AGENTS_INVENTORY_CLEANUP_MS + 250,
    `settled at the cleanup deadline, not after a second window (${elapsed}ms)`);
});
