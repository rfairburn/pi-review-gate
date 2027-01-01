/**
 * #1363: the Git commands that review checkpoints and subtasks start themselves
 * stop waiting for a killed child that never closes.
 *
 * Each case holds back the exit of one real Git process. Its caller must report
 * `cleanup_unconfirmed`, start no more Git beside that child, and keep every
 * folder the child may be using.
 */
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { settleReadOnlyChild } from "../src/capture";
import { isCleanupUnconfirmed, killedChildrenClosed, trackKilledChild } from "../src/checkpoint/errors";
import { normalizeConfig } from "../src/config";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { materializeLandingConflicts } from "../src/execution/conflict-materialization";
import { buildSubtaskEvidenceContext } from "../src/execution/evidence/context";
import { continueOperation, inspectOperation, restoreRecoveryRoute, verifyInPlaceContinuation } from "../src/execution/operation-actions";
import { createReattachmentBundle, readOperationRecord, writeOperationRecord, type OperationRecord } from "../src/execution/operation-record";
import { ParentCheckpointLedger } from "../src/execution/parent-checkpoint-ledger";
import { classifySalvagePaths, evaluateCandidateAgainstCheckpoint, listSalvageRefCandidates, salvageWorktreeCandidate } from "../src/execution/salvage";
import { normalizeCandidate, pinReviewCycleCandidate, verifyReviewCycleIdentity } from "../src/execution/wave-commits";
import { executeWave } from "../src/execution/wave-controller";
import { planWaveLanding } from "../src/execution/wave-landing";
import { captureWaveBase, pruneCompletedWaveRoots, readWaveCaptureRecord } from "../src/execution/wave-repository";
import { createWorkerWorktree, pinCommit, removeTaskWorktree } from "../src/execution/wave-worktrees";
import {
  captureReviewAfterCheckpoint, captureReviewCheckpoint, freshRawCheckpointGuard, loadReviewCheckpoint, releaseReviewCheckpoint,
  type ReviewCheckpointDescriptor, type ReviewCheckpointScope,
} from "../src/review-checkpoint";
import { ReviewEvidenceCaptureFailure } from "../src/review-evidence";
import { createState } from "../src/state";
import { controllerInternals, waitFor } from "./helpers/background-controller-fixtures";
import { holdGit } from "./helpers/held-git";
import { reportedTeardown } from "./helpers/reported-teardown";

const checkpoints = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
const waveCommits = require("../src/execution/wave-commits") as typeof import("../src/execution/wave-commits");
const NOTHING_LATER = "no Git command starts beside a child that may still be live";

async function folder(t: TestContext): Promise<{ base: string; root: string; git: (...args: string[]) => string; gitIn: (cwd: string, ...args: string[]) => string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "prg-git-direct-")));
  t.after(() => reportedTeardown(base, []));
  const root = join(base, "source");
  await mkdir(root);
  const gitIn = (cwd: string, ...args: string[]) => execFileSync("git",
    ["-c", "user.name=T", "-c", "user.email=t@t.invalid", ...args], { cwd, encoding: "utf8" }).trim();
  return { base, root, git: (...args) => gitIn(root, ...args), gitIn };
}

async function repository(t: TestContext) {
  const made = await folder(t);
  made.git("init", "-q");
  made.git("config", "core.autocrlf", "false");
  await writeFile(join(made.root, "file.txt"), "base\n");
  made.git("add", ".");
  made.git("commit", "-qm", "base");
  return made;
}

/** The error of an operation that must not succeed. */
const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then((value) => assert.fail(`must not succeed: ${JSON.stringify(value)}`), (error: unknown) => error);

/** The temporary folder a message says was kept. It is removed once the test, and so its child, has finished. */
function keptFolder(t: TestContext, message: string, prefix: string): string {
  const kept = /the temporary folder (.+?) was kept/.exec(message)?.[1] ?? "";
  assert.ok(kept.includes(prefix), message);
  assert.ok(existsSync(kept), "the folder Git may still use is kept");
  t.after(() => rm(kept, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return kept;
}

// ── review checkpoints ───────────────────────────────────────────────────────

type Reported = { status?: string; kind?: string; reason?: string; detail?: string };

interface Checkpointed { root: string; scope: ReviewCheckpointScope; descriptor: ReviewCheckpointDescriptor; git: (...args: string[]) => string }

async function checkpointed(t: TestContext, kind: "git" | "raw"): Promise<Checkpointed> {
  const { base, root, git } = kind === "git" ? await repository(t) : await folder(t);
  await writeFile(join(root, ".gitignore"), "ignored.log\n");
  await writeFile(join(root, "file.txt"), "changed\n");
  await mkdir(join(root, "nested"));
  const scope: ReviewCheckpointScope = { sessionId: "session", agentDir: join(base, "agent") };
  const before = await captureReviewCheckpoint(root, "before", { scope });
  assert.ok(before.status === "ok", JSON.stringify(before));
  assert.equal(before.value.kind, kind);
  return { root, scope, descriptor: before.value, git };
}

const checkpointCases: Array<{ name: string; kind: "git" | "raw"; words: RegExp; kept?: string; run: (fixture: Checkpointed) => Promise<unknown> }> = [
  { name: "creating the ignore matcher keeps its folder", kind: "raw", words: / init .*--bare/, kept: "pi-review-gate-ignore-",
    run: ({ root, scope }) => captureReviewCheckpoint(root, "next", { scope }) },
  { name: "matching ignored paths keeps its folder", kind: "raw", words: / check-ignore /, kept: "pi-review-gate-ignore-",
    run: ({ root, scope }) => captureReviewCheckpoint(root, "next", { scope }) },
  { name: "creating the index probe keeps its folder", kind: "raw", words: / init --bare .*--object-format/, kept: "pi-review-gate-index-",
    run: ({ root, scope, descriptor, git }) => { git("init", "-q"); git("add", "file.txt"); return captureReviewAfterCheckpoint(root, "after", descriptor, { scope }); } },
  { name: "probing the index keeps its folder", kind: "raw", words: / ls-files --stage -z$/, kept: "pi-review-gate-index-",
    run: ({ root, scope, descriptor, git }) => { git("init", "-q"); git("add", "file.txt"); return captureReviewAfterCheckpoint(root, "after", descriptor, { scope }); } },
  { name: "loading from a nested folder does not blame the folder", kind: "git", words: / rev-parse --show-toplevel$/,
    run: ({ root, scope, descriptor }) => loadReviewCheckpoint(join(root, "nested"), descriptor, { scope }) },
  { name: "releasing keeps the reason", kind: "git", words: / rev-parse --show-toplevel$/,
    run: ({ root, scope, descriptor }) => releaseReviewCheckpoint(root, descriptor, { scope }) },
  { name: "checking a file checkpoint before a subtask keeps the reason", kind: "raw", words: / for-each-ref .*refs\/replace$/,
    run: ({ root, scope, descriptor, git }) => { git("init", "-q"); return freshRawCheckpointGuard(root, descriptor, { scope }); } },
];

for (const { name, kind, words, kept, run } of checkpointCases) {
  test(`#1363 a stuck review checkpoint command: ${name}`, async (t) => {
    const fixture = await checkpointed(t, kind);
    const { later, closed } = holdGit(t, words);
    const result = await run(fixture) as Reported;
    assert.ok(result.status === "failed" || result.kind === "refused", JSON.stringify(result));
    assert.equal(result.reason, "cleanup_unconfirmed", JSON.stringify(result));
    assert.match(result.detail ?? "", /may still be live/);
    assert.deepEqual(later, [], NOTHING_LATER);
    if (kept !== undefined) keptFolder(t, result.detail!, kept);
    await closed();
  });
}

for (const { name, held } of [{ name: "proving that Git is gone", held: 1 }, { name: "checking again that Git is gone", held: 2 }]) {
  test(`#1363 admitting a subtask after its workspace lost Git reports a child stuck while ${name}`, async (t) => {
    const { root, scope, descriptor } = await checkpointed(t, "git");
    await rm(join(root, ".git"), { recursive: true, maxRetries: 20, retryDelay: 100 });
    const window = { baseline: { kind: "checkpoint", cwd: root, descriptor } };
    const ledger = new ParentCheckpointLedger({
      cwd: () => root, state: () => ({ reviewWindow: window, checkpointScope: scope }),
    } as unknown as ConstructorParameters<typeof ParentCheckpointLedger>[0]);
    const absence = t.mock.method(checkpoints, "reviewCheckpointGitAbsence");
    // The probe starts its Git command after it was called, and nothing else runs meanwhile.
    const { later, closed } = holdGit(t, { test: () => absence.mock.callCount() === held });
    const error = await failure(ledger.admitFreshTaskParentProvenance(root));
    assert.ok(isCleanupUnconfirmed(error), String(error));
    assert.deepEqual(later, [], NOTHING_LATER);
    await closed();
  });
}

// ── candidates, salvage and conflicts ────────────────────────────────────────

/** A worker worktree with one edit, whose HEAD is not based on the captured base when `divergent`. */
async function worktree(t: TestContext, divergent = false) {
  const { base, root, git, gitIn } = await repository(t);
  if (divergent) {
    git("checkout", "-q", "-b", "other");
    await writeFile(join(root, "other.txt"), "other\n");
    git("add", ".");
    git("commit", "-qm", "other");
    git("checkout", "-q", "-");
  }
  const artifactDir = join(base, "artifacts");
  await mkdir(artifactDir);
  const capture = await captureWaveBase({ cwd: root, artifactDir, maxSnapshotBytes: 1_000_000 });
  const { worktreeRoot } = await createWorkerWorktree(capture, "task-0");
  if (divergent) {
    gitIn(worktreeRoot, "checkout", "-q", "other");
    await writeFile(join(worktreeRoot, "session.txt"), "session\n");
    gitIn(worktreeRoot, "add", ".");
    gitIn(worktreeRoot, "commit", "-qm", "session");
  }
  await writeFile(join(worktreeRoot, "file.txt"), "worker\n");
  return { root, capture, worktreeRoot, git, gitIn };
}

for (const { name, words } of [
  { name: "reading the worktree", words: /^git rev-parse --show-toplevel --git-common-dir/ },
  { name: "staging", words: /^git add \.$/ },
  { name: "writing the tree", words: /^git write-tree$/ },
  { name: "looking up its ref", words: /^git rev-parse --verify \S*candidate-snapshots/ },
  { name: "creating its ref", words: /^git update-ref \S*candidate-snapshots/ },
  { name: "moving HEAD", words: /^git reset --hard / },
]) test(`#1363 a candidate whose Git child gets stuck while ${name} is unconfirmed`, async (t) => {
  const { capture, worktreeRoot } = await worktree(t);
  const { later, closed } = holdGit(t, words);
  const error = await failure(normalizeCandidate(capture, worktreeRoot, "task-0", "title"));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

test("#1363 a stuck identity check of an existing candidate is not reported as a wrong identity", async (t) => {
  const { capture, worktreeRoot } = await worktree(t);
  await normalizeCandidate(capture, worktreeRoot, "task-0", "title");
  const { later, closed } = holdGit(t, /^git show -s --format=%T/);
  const error = await failure(normalizeCandidate(capture, worktreeRoot, "task-0", "title"));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

test("#1363 a stuck check of a review alias is not reported as a changed alias", async (t) => {
  const { capture, worktreeRoot } = await worktree(t);
  const candidate = await normalizeCandidate(capture, worktreeRoot, "task-0", "title");
  const alias = await pinReviewCycleCandidate(capture, "task-0", 1, candidate);
  const { later, closed } = holdGit(t, /^git rev-parse --verify /);
  const error = await failure(verifyReviewCycleIdentity(capture, "task-0", alias, candidate));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

for (const { name, words, divergent = false, index = false } of [
  { name: "reading the branch", words: / symbolic-ref / },
  { name: "filling the private index", words: / read-tree /, index: true },
  { name: "staging", words: / add -A \.$/, index: true },
  { name: "writing the tree", words: / write-tree$/, index: true },
  { name: "finding the shared history", words: / merge-base /, divergent: true, index: true },
  { name: "listing the session's commits", words: / log --format=%H/, divergent: true, index: true },
  { name: "checking commits against the source", words: / cat-file --batch-check/, divergent: true, index: true },
  { name: "listing the commits of a path", words: / rev-list /, divergent: true, index: true },
]) test(`#1363 a salvage whose Git child gets stuck while ${name} guesses nothing and keeps its index`, async (t) => {
  const { capture, worktreeRoot } = await worktree(t, divergent);
  const { later, closed } = holdGit(t, words);
  const error = await failure(salvageWorktreeCandidate(capture, "task-0", "title", worktreeRoot));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  if (index) keptFolder(t, error.message, "pi-review-salvage-");
  await closed();
});

/** Point temporary folders at an empty one, so a leftover shows. */
async function privateTemp(t: TestContext, parent: string): Promise<string> {
  const scratch = join(parent, "scratch");
  await mkdir(scratch);
  const names = ["TMPDIR", "TEMP", "TMP"] as const, saved = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = scratch;
  t.after(() => names.forEach((name, index) => { if (saved[index] === undefined) delete process.env[name]; else process.env[name] = saved[index]; }));
  return scratch;
}

test("#1363 salvage still attributes only the session's commits, and removes its private index", async (t) => {
  const { capture, worktreeRoot } = await worktree(t, true);
  const scratch = await privateTemp(t, capture.waveRoot);
  const candidate = await salvageWorktreeCandidate(capture, "task-0", "title", worktreeRoot);
  assert.deepEqual(candidate.attributedPaths.sort(), ["file.txt", "session.txt"]);
  assert.deepEqual(candidate.ambiguousPaths, ["other.txt"], "a commit the source already had is not the worker's");
  assert.deepEqual(await readdir(scratch), []);
});

for (const { name, words } of [
  { name: "reading a ref's tree", words: / rev-parse \w+\^\{tree\}$/ },
  { name: "proving a ref's identity", words: /^git show -s --format=%T/ },
]) test(`#1363 a stuck child while ${name} does not hide that saved work`, async (t) => {
  const { capture, worktreeRoot } = await worktree(t);
  await normalizeCandidate(capture, worktreeRoot, "task-0", "title");
  // The base's own tree is read first; the next match is the saved candidate's.
  const own = new RegExp(`${capture.baseCommit}`);
  const { later, closed } = holdGit(t, { test: (command) => words.test(command) && !own.test(command) });
  const error = await failure(listSalvageRefCandidates(capture, { incidents: [] } as unknown as OperationRecord, "task-0"));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

async function conflict(t: TestContext) {
  const { root, capture, worktreeRoot } = await worktree(t);
  const candidate = await normalizeCandidate(capture, worktreeRoot, "task-0", "title");
  await pinCommit(capture, candidate.commitSha, { type: "integration" });
  await writeFile(join(root, "file.txt"), "user\n");
  const plan = await planWaveLanding(capture, candidate.commitSha, root);
  assert.deepEqual(plan.conflicts.map(({ path }) => path), ["file.txt"]);
  return { root, capture, plan };
}

test("#1363 a stuck merge-file changes nothing in the source and keeps its files", async (t) => {
  const { root, capture, plan } = await conflict(t);
  let current = "";
  const { later, closed } = holdGit(t, { test: (command) => {
    current = /(\S+\.current) /.exec(command)?.[1] ?? "";
    return command.startsWith("git merge-file ");
  } });
  const error = await failure(materializeLandingConflicts(capture, plan, "subtask task-0"));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  assert.equal(await readFile(join(root, "file.txt"), "utf8"), "user\n");
  assert.ok(existsSync(current), "the files Git may still read are kept");
  assert.equal(dirname(current), /the temporary folder (.+?) was kept/.exec(error.message)?.[1]);
  await closed();
});

/**
 * Reach the time limit of the first Git command matching `words` at once. Its
 * child is killed and closes. Node starts that timer where a mock cannot see
 * it, so it is found as it is created. A command without the limit is not stopped.
 *
 * With `exited`, the limit is reached only once the child has exited by itself,
 * before its output is read: Node drops that output and still reports success.
 */
function limitGit(t: TestContext, words: RegExp, limitMs: number, exited = false): () => boolean {
  let matched: ChildProcess | undefined, found = false, reached = false;
  const prototype = ChildProcess.prototype as unknown as { spawn(options: { args?: string[] }): unknown };
  const spawn = prototype.spawn;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: { args?: string[] }) {
    const result = spawn.call(this, options);
    if (matched === undefined && words.test((options.args ?? []).join(" "))) {
      matched = this;
      if (exited) this.stdout!.pause();
    }
    return result;
  });
  const hook = createHook({ init(_id, type, _trigger, resource) {
    const timer = resource as NodeJS.Timeout & { _idleTimeout?: number; _onTimeout(): void };
    if (type !== "Timeout" || !matched || found || timer._idleTimeout !== limitMs) return;
    const reach = () => { reached = true; const run = timer._onTimeout; clearTimeout(timer); run.call(timer); };
    found = true;
    if (exited) matched.once("exit", reach); else queueMicrotask(reach);
  } }).enable();
  t.after(() => hook.disable());
  return () => reached;
}

for (const { name, words } of [
  { name: "staging", words: / add -A \.$/ },
  { name: "reading a file's entry, which would otherwise look deleted,", words: / ls-tree \w+ -- / },
]) test(`#1363 a salvage that reaches its time limit while ${name} fails and removes its index`, async (t) => {
  const { capture, worktreeRoot } = await worktree(t, true);
  const scratch = await privateTemp(t, capture.waveRoot);
  const reached = limitGit(t, words, 600_000);
  const error = await failure(salvageWorktreeCandidate(capture, "task-0", "title", worktreeRoot));
  assert.ok(reached());
  assert.match(String(error), /^Error: git [\w-]+ timed out after 600 seconds$/);
  assert.deepEqual(await readdir(scratch), []);
});

test("#1685 a salvage whose read of a file's entry exits just before its time limit does not take the file as deleted", async (t) => {
  const { capture, worktreeRoot } = await worktree(t, true);
  const scratch = await privateTemp(t, capture.waveRoot);
  const reached = limitGit(t, / ls-tree \w+ -- /, 600_000, true);
  const error = await failure(salvageWorktreeCandidate(capture, "task-0", "title", worktreeRoot));
  assert.ok(reached());
  assert.equal(String(error), "Error: git ls-tree timed out after 600 seconds");
  assert.deepEqual(await readdir(scratch), []);
});

for (const [name, exited] of [
  ["#1363 a salvage that cannot check commits against the source in time attributes none of them", false],
  ["#1685 a source check that exits just before timeout cannot attribute pre-existing commits to the worker", true],
] as const) test(name, async (t) => {
  const { capture, worktreeRoot } = await worktree(t, true);
  const reached = limitGit(t, / cat-file --batch-check/, 600_000, exited);
  const candidate = await salvageWorktreeCandidate(capture, "task-0", "title", worktreeRoot);
  assert.ok(reached());
  assert.deepEqual(candidate.attributedPaths, ["file.txt"], "only the edit in the worktree is proven");
  assert.deepEqual(candidate.ambiguousPaths.sort(), ["other.txt", "session.txt"]);
});

test("#1363 a salvage compares a file whose name Git could read as a pattern", async (t) => {
  const { capture } = await worktree(t);
  const { repositoryPath, baseCommit } = capture;
  const git = (input: string, ...args: string[]) => execFileSync("git", args, { cwd: repositoryPath, encoding: "utf8", input }).trim();
  // Built as trees: Windows cannot have such a file on disk.
  const tree = (text: string) => {
    const oid = git(text, "hash-object", "-w", "--stdin");
    return git([":!todo", ":file.txt"].map((path) => `100644 blob ${oid}\t${path}\n`).join(""), "mktree");
  };
  const candidate = tree("new\n");
  const attributedPaths = [":!todo", ":file.txt"];
  const result = await evaluateCandidateAgainstCheckpoint(capture, tree("old\n"), candidate,
    { attributedPaths, baselineOnlyPaths: [], ambiguousPaths: [] }, baseCommit, candidate);
  assert.deepEqual(result.beyondPaths, attributedPaths);
  const head = git("", "-c", "user.name=T", "-c", "user.email=t@t.invalid", "commit-tree", "-m", "worker", candidate);
  const classified = await classifySalvagePaths(capture, head, candidate);
  assert.deepEqual(classified.attributedPaths.sort(), attributedPaths, "the commit that added a file is found by its real name");
});

test("#1363 a conflict merge that reaches its time limit says so and changes nothing", async (t) => {
  const { root, capture, plan } = await conflict(t);
  const reached = limitGit(t, /^git merge-file /, 300_000);
  await assert.rejects(materializeLandingConflicts(capture, plan, "subtask task-0"), /git merge-file timed out after 300 seconds for file\.txt/);
  assert.ok(reached());
  assert.equal(await readFile(join(root, "file.txt"), "utf8"), "user\n");
});

// ── subtasks ─────────────────────────────────────────────────────────────────

/** Run by one worker that executes `script`, then says it is done. */
const workerConfig = (script: string, reviewed = false) => normalizeConfig({
  ...(reviewed ? { enabled: true, review: { activeReviewers: [{ source: "external", id: "reviewer" }], evidence: { snapshotFailureFallback: false } } } : {}),
  externalAgents: {
    reviewer: { adapter: "generic-cli", command: process.execPath, review: { args: ["-e",
      "process.stdin.resume().on('end', () => process.stdout.write(JSON.stringify({ verdict: 'pass', summary: 'good', findings: [] })))"] } },
    worker: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e",
      `process.stdin.resume().on('end', () => { console.log(JSON.stringify({ type: 'session', sessionId: 's' })); console.log(JSON.stringify({ type: 'assistant', text: 'Done.' })); ${script} })`] } },
  },
  execution: {
    retryPolicy: { maxRetries: 0 },
    workerResources: { default: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
    routes: { execute: [{ resourceId: "default" }], research: [] },
  },
});
const ADDS = "require('fs').writeFileSync('added.txt', 'added\\n');";
const TASKS = [{ title: "adds", instructions: "add a file", acceptanceCriteria: [] }];

for (const { name, words, held = 1, reviewed = false, exitCode = 0, unavailable = false } of [
  { name: "listing the paths of its recovery checkpoint", words: /^git diff --name-only -z \w+ \w+$/, exitCode: 1 },
  { name: "listing the paths of its finished turn", words: /^git diff --name-only -z \w+ \w+$/ },
  { name: "checking the reviewed alias", words: /^git rev-parse --verify \S*\/review-candidates\//, held: 3, reviewed: true },
  { name: "checking the passed alias", words: /^git rev-parse --verify \S*\/review-candidates\//, held: 4, reviewed: true },
  { name: "checking a candidate it could not have reviewed", words: /^git rev-parse --verify \S*\/candidate-snapshots\//, reviewed: true, unavailable: true },
  { name: "pinning a commit without review", words: /^git update-ref \S*\/workers?\// },
  { name: "pinning the reviewed alias", words: /^git update-ref \S*\/review-candidates\//, reviewed: true },
  { name: "restoring the reviewed commit", words: /^git reset --hard /, held: 3, reviewed: true },
]) test(`#1363 a wave keeps the worktree of a task whose Git child gets stuck while ${name}`, async (t) => {
  const { base, root } = await repository(t);
  const artifactDir = join(base, "artifacts");
  await mkdir(artifactDir);
  let matches = 0, ready = !unavailable;
  if (unavailable) t.mock.method(waveCommits, "buildCandidateReviewPatch", async () => {
    ready = true;
    throw new ReviewEvidenceCaptureFailure("no patch");
  });
  const { later, closed } = holdGit(t, { test: (command) => ready && words.test(command) && (matches += 1) === held });
  const result = await executeWave({ cwd: root, artifactDir, maxWorkers: 1, config: workerConfig(`${ADDS} process.exitCode = ${exitCode};`, reviewed), tasks: TASKS });
  const task = result.taskResults[0]!;
  assert.equal(task.cleanupUnconfirmed, true, JSON.stringify(task));
  assert.match(`${task.error} ${task.summary}`, /cleanup_unconfirmed/);
  assert.deepEqual(later, [], NOTHING_LATER);
  const { waveRoot } = result;
  assert.ok(existsSync(join(waveRoot, "workers", task.taskId)), "the worktree Git may still be using is kept");
  const record = await readOperationRecord(join(waveRoot, "artifacts", task.taskId, "operation.json"));
  assert.ok(record.incidents.some((incident) => incident.cleanupUnconfirmed && !incident.resolvedAt), "an interrupt after a restart can still see it");
  assert.equal(existsSync(join(root, "added.txt")), false, "nothing landed");
  await closed();
});

/** A task that failed after its edit, so it has a verified checkpoint and can be continued. */
async function failedTask(t: TestContext) {
  const { base, root } = await repository(t);
  const artifactDir = join(base, "artifacts");
  await mkdir(artifactDir);
  const config = workerConfig(`${ADDS} process.exitCode = 1;`);
  const wave = await executeWave({ cwd: root, artifactDir, maxWorkers: 1, config, tasks: TASKS });
  const taskId = wave.taskResults[0]!.taskId;
  const path = join(wave.waveRoot, "artifacts", taskId, "operation.json");
  const record = await readOperationRecord(path);
  assert.equal(record.checkpoint?.verified, true, JSON.stringify(record.incidents));
  return { config, path, record, waveRoot: wave.waveRoot, bundle: createReattachmentBundle(record, wave.waveRoot) };
}

test("#1363 a stuck checkpoint check neither fails the operation for good nor starts the worker", async (t) => {
  const { config, path, record, bundle } = await failedTask(t);
  const { later, closed } = holdGit(t, /^git cat-file -t /);
  const error = await failure(continueOperation({ bundle, instructions: "again", instructionId: "next", config }));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  assert.equal((await readOperationRecord(path)).state, record.state, "the checkpoint was not proven bad");
  await closed();
});

test("#1363 an inspection says that its checkpoint check left a child", async (t) => {
  const { bundle } = await failedTask(t);
  const { later, closed } = holdGit(t, /^git cat-file -t /);
  const { checkpointVerification, safeActions } = await inspectOperation(bundle);
  assert.equal(checkpointVerification.status, "invalid");
  assert.equal(checkpointVerification.cleanupUnconfirmed, true);
  assert.match(checkpointVerification.error ?? "", /cleanup_unconfirmed/);
  assert.deepEqual(safeActions, ["inspect"]);
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

test("#1363 finding the next step after a restart passes on a stuck checkpoint check", async (t) => {
  const { bundle } = await failedTask(t);
  const { later, closed } = holdGit(t, /^git cat-file -t /);
  const error = await failure(restoreRecoveryRoute(bundle));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

for (const { name, words } of [
  { name: "finding the worktree", words: /^git rev-parse --show-toplevel$/ },
  { name: "finding its repository", words: /^git rev-parse --git-common-dir$/ },
  { name: "reading HEAD", words: /^git symbolic-ref -q HEAD$/ },
  { name: "checking the old checkpoint", words: /^git cat-file -t / },
]) test(`#1363 an in-place continuation whose Git child gets stuck while ${name} is neither refused for another reason nor allowed`, async (t) => {
  const { record, waveRoot, bundle } = await failedTask(t);
  const capture = await readWaveCaptureRecord(waveRoot);
  await createWorkerWorktree(capture, record.taskId); // the failed wave removed its clean worktree
  const { manifest } = await inspectOperation(bundle);
  const { later, closed } = holdGit(t, words);
  const error = await failure(verifyInPlaceContinuation({ waveRoot, record, capture, manifest }));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

/** A controller whose task failed after its edit. Each worker turn adds a line to `turns`, and passes once `pass()` was called. */
async function pausedTask(t: TestContext) {
  const { base, root } = await repository(t);
  const turns = join(base, "turns"), passes = join(base, "passes");
  const config = workerConfig(`${ADDS} require('fs').appendFileSync(${JSON.stringify(turns)}, 'turn\\n'); process.exitCode = require('fs').existsSync(${JSON.stringify(passes)}) ? 0 : 1;`);
  const messages: string[] = [], events: string[] = [];
  const make = () => {
    const made = new BackgroundExecutionController({
      pi: { sendMessage: (event: { content: string }) => { events.push(event.content); } },
      config, state: createState(), cwd: () => root, notify: (message) => { messages.push(message); },
    });
    t.after(async () => {
      await made.shutdown().catch(() => undefined);
      await made.detach().catch(() => undefined);
    });
    return made;
  };
  const controller = make();
  const { executionId, tasks } = await controller.start(TASKS);
  const taskId = tasks[0]!.taskId;
  const taskOf = (owner: BackgroundExecutionController) => controllerInternals(owner).groups.get(executionId)!.tasks.find((task) => task.taskId === taskId)!;
  const idle = () => !(controller as unknown as { runtimes: Map<string, unknown> }).runtimes.has(taskId);
  await waitFor(idle);
  const turnCount = () => readFileSync(turns, "utf8").split("\n").length - 1;
  return { root, config, controller, make, messages, events, pass: () => writeFile(passes, ""), executionId, taskId, taskOf, idle, turnCount };
}

test("#1363 an interrupt does not merge a continuation whose last checkpoint check got stuck", async (t) => {
  const { root, controller, executionId, taskId, taskOf, idle, turnCount } = await pausedTask(t);
  const before = turnCount();
  let interrupted: Promise<unknown> | undefined;
  // The check after the worker's turns is the last Git command of the continuation.
  const { later, closed } = holdGit(t, { test: (command) => {
    if (!/^git cat-file -t /.test(command) || turnCount() === before) return false;
    interrupted = controller.interrupt({ executionId, taskId, mode: "interrupt_with_merge", instructionId: "stop", actor: "user" }).catch((error: unknown) => error);
    return true;
  } });
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(idle);
  assert.ok(interrupted, "the last check was reached");
  await interrupted;
  const command = taskOf(controller).commands.find(({ instructionId }) => instructionId === "stop");
  assert.equal(command?.status, "failed", JSON.stringify(command));
  assert.match(command?.error ?? "", /Writer quiescence was not verified: .*cleanup_unconfirmed/);
  assert.equal(existsSync(join(root, "added.txt")), false, "nothing was merged");
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

test("#1363 a landed continuation whose last checkpoint check got stuck says so, and closing the session keeps its folder", async (t) => {
  const { root, controller, messages, events, pass, executionId, taskId, taskOf, idle } = await pausedTask(t);
  const { waveRoot } = taskOf(controller);
  t.after(() => rm(waveRoot!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  await pass();
  const { closed } = holdGit(t, { test: (command) => /^git cat-file -t /.test(command) && existsSync(join(root, "added.txt")) });
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(() => idle() && taskOf(controller).state === "landed");
  const { state, summary } = taskOf(controller);
  assert.equal(state, "landed", summary);
  const warning = /WARNING: The last checkpoint check stopped because a Git command may still be running: cleanup_unconfirmed/;
  assert.match(summary ?? "", warning);
  assert.match(events.at(-1) ?? "", warning, "the completion notice says so too");
  await controller.shutdown();
  assert.ok(existsSync(waveRoot!), "the folder Git may still use is kept");
  assert.ok(messages.some((message) => message.includes("may still be using them") && message.includes(waveRoot!)), messages.join("\n"));
  await closed();
});

test("#1363 a last checkpoint check that gets stuck after a merge conflict is reported after the conflict", async (t) => {
  const { root, controller, events, pass, executionId, taskId, taskOf, idle } = await pausedTask(t);
  await pass();
  const file = join(root, "added.txt");
  await writeFile(file, "user\n");
  const { closed } = holdGit(t, { test: (command) => /^git cat-file -t /.test(command) && readFileSync(file, "utf8").includes("<<<<<<<") });
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(() => idle() && taskOf(controller).state === "conflicted");
  assert.match(events.at(-1) ?? "", /still has a merge conflict\. WARNING: The last checkpoint check stopped .*cleanup_unconfirmed/);
  await closed();
});

test("#1363 closing the session during a stuck last checkpoint check leaves a record of it", async (t) => {
  const { controller, executionId, taskId, taskOf, idle, turnCount } = await pausedTask(t);
  const before = turnCount();
  let stopping: Promise<unknown> | undefined;
  const { later, closed } = holdGit(t, { test: (command) => {
    if (!/^git cat-file -t /.test(command) || turnCount() === before) return false;
    stopping = controller.shutdown();
    return true;
  } });
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(() => stopping !== undefined && idle());
  await stopping;
  assert.equal(taskOf(controller).state, "stopped_for_application_exit");
  assert.match(taskOf(controller).error ?? "", /cleanup_unconfirmed/);
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

/** A real Git process that runs until `end()`. */
function runningGit(t: TestContext) {
  const child = spawn("git", ["hash-object", "--stdin"], { cwd: tmpdir(), stdio: ["pipe", "ignore", "ignore"] });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const end = () => { child.stdin.end(); return closed; };
  t.after(end);
  return { child, end };
}

test("#1363 a worktree is kept while a killed Git process still runs, whichever task it worked for", async (t) => {
  const { capture, worktreeRoot, gitIn } = await worktree(t);
  gitIn(worktreeRoot, "checkout", "-q", "--", "file.txt");
  const { child, end } = runningGit(t);
  trackKilledChild(child, true);
  const task = { worktreeRoot, artifactDir: join(capture.waveRoot, "artifacts", "task-0") };
  await removeTaskWorktree(task, capture.repositoryPath); // the other task's child is not this one's failure
  assert.ok(existsSync(join(worktreeRoot, "file.txt")));
  await end();
  await removeTaskWorktree(task, capture.repositoryPath);
  assert.equal(existsSync(worktreeRoot), false);
});

test("#1363 a task that lands while another task's killed Git process still runs is not blamed for it", async (t) => {
  const { base, root } = await repository(t);
  const artifactDir = join(base, "artifacts");
  await mkdir(artifactDir);
  const { child, end } = runningGit(t);
  trackKilledChild(child, true);
  const result = await executeWave({ cwd: root, artifactDir, maxWorkers: 1, config: workerConfig(ADDS), tasks: TASKS });
  assert.equal(result.landing?.status, "landed");
  assert.deepEqual([result.cleanupUnconfirmed, result.infrastructureWarnings, result.taskResults[0]!.cleanupUnconfirmed], [undefined, undefined, undefined]);
  assert.ok(existsSync(join(result.waveRoot, "workers", result.taskResults[0]!.taskId)), "its worktree stays until that process closes");
  await end();
});

test("#1363 old folders are not pruned while a killed Git process still runs", async (t) => {
  const { capture } = await worktree(t);
  const parent = dirname(capture.waveRoot);
  await writeFile(join(capture.waveRoot, "wave-manifest.json"), JSON.stringify({ version: 1, repositoryPath: capture.repositoryPath, phase: "completed", landingStatus: "landed" }));
  const { child, end } = runningGit(t);
  trackKilledChild(child);
  const later = Date.now() + 1_000_000;
  assert.deepEqual(await pruneCompletedWaveRoots(parent, 1_000, later), []);
  await end();
  assert.deepEqual(await pruneCompletedWaveRoots(parent, 1_000, later), [capture.waveRoot]);
});

for (const gaveUp of [true, false]) test(`#1363 closing the session keeps every settled folder while a killed Git process ${gaveUp ? "nobody waits for" : "someone still waits for"} runs`, async (t) => {
  const { controller, messages, pass, executionId, taskId, taskOf, idle } = await pausedTask(t);
  const { waveRoot } = taskOf(controller);
  t.after(() => rm(waveRoot!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  await pass();
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(() => idle() && taskOf(controller).state === "landed");
  assert.equal(taskOf(controller).gitMayBeLive, undefined, "no task has recorded a child");
  const { child, end } = runningGit(t);
  trackKilledChild(child, gaveUp);
  await controller.shutdown();
  assert.ok(existsSync(waveRoot!));
  assert.ok(messages.some((message) => message.includes("may still be using them") && message.includes(waveRoot!)), messages.join("\n"));
  await end();
});

test("#1363 closing the session removes a landed folder when every Git process closed", async (t) => {
  const { controller, messages, pass, executionId, taskId, taskOf, idle } = await pausedTask(t);
  const { waveRoot } = taskOf(controller);
  await pass();
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(() => idle() && taskOf(controller).state === "landed");
  await controller.shutdown();
  assert.equal(existsSync(waveRoot!), false);
  assert.deepEqual(messages.filter((message) => message.includes("may still be using them")), []);
});

test("#1363 a Git child its caller gave up on is known to be running until it closes", async (t) => {
  const { closed } = holdGit(t, /^git --version$/);
  let during: Promise<boolean> | undefined;
  await settleReadOnlyChild(promisify(execFile)("git", ["--version"])).catch(() => { during = killedChildrenClosed(); });
  assert.equal(await during, false);
  await closed();
  assert.equal(await killedChildrenClosed(0), true);
});

test("#1363 a queued continuation starts no checkpoint check of its own before the worker's", async (t) => {
  const { controller, executionId, taskId, taskOf, idle, turnCount } = await pausedTask(t);
  const before = turnCount();
  delete taskOf(controller).executorEntryId; // as after an adoption
  const { later, closed } = holdGit(t, { test: (command) => taskOf(controller).state !== "paused_recoverable" && /^git cat-file -t /.test(command) });
  const settled = (id: string) => () => idle() && taskOf(controller).commands.some(({ instructionId, status }) => instructionId === id && status !== "queued" && status !== "delivered");
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user" });
  await waitFor(settled("next"));
  assert.match(taskOf(controller).error ?? "", /cleanup_unconfirmed/, "the stuck check is reported");
  assert.equal(turnCount(), before, "the worker did not start");
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "after", actor: "user" });
  await waitFor(settled("after"));
  assert.ok(turnCount() > before, "the task can still be continued");
  assert.equal(taskOf(controller).gitMayBeLive, true, "the later attempt does not erase the first child");
});

test("#1363 a restart that cannot verify an in-place continuation runs no more Git to suggest a next step", async (t) => {
  const { config, controller, make, messages, executionId, taskId, taskOf } = await pausedTask(t);
  await createWorkerWorktree(await readWaveCaptureRecord(taskOf(controller).waveRoot!), taskId); // the failed wave removed its clean worktree
  // Only a task without a checkpoint is continued in place.
  const task = taskOf(controller);
  const record = await readOperationRecord(join(task.waveRoot!, "artifacts", taskId, "operation.json"));
  delete record.checkpoint;
  await writeOperationRecord(record);
  task.bundle = createReattachmentBundle(record, task.waveRoot!);
  config.execution!.maxWorkers = 0; // keeps the continuation queued
  await controller.continueTask({ executionId, taskId, instructions: "again", instructionId: "next", actor: "user", inPlace: true });
  const associations = controller.associations();
  await controller.shutdown();
  const restored = make();
  const { later, closed } = holdGit(t, /^git symbolic-ref -q HEAD$/);
  await restored.restore(associations);
  assert.equal(taskOf(restored).state, "paused_recoverable");
  assert.ok(messages.some((message) => /was not resumed after restart \(.*cleanup_unconfirmed/.test(message)), messages.join("\n"));
  assert.deepEqual(later, [], NOTHING_LATER);
  await closed();
});

for (const held of [1, 2]) test(`#1363 a force-merge does not salvage beside a stuck checkpoint check (${held}), and can be asked for again`, async (t) => {
  const { root, controller, messages, executionId, taskId, taskOf } = await pausedTask(t);
  const merge = (instructionId: string) => controller.forceMerge({ executionId, taskId, instructionId, mergeAnyhow: false, actor: "user" });
  let checks = 0;
  const { later, closed } = holdGit(t, { test: (command) => /^git cat-file -t /.test(command) && (checks += 1) === held });
  const error = await failure(merge("first"));
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], NOTHING_LATER);
  assert.equal(existsSync(join(root, "added.txt")), false, "nothing landed");
  await closed();
  await merge("second");
  // The success replaced the result, but it does not prove that the first child has gone.
  const { waveRoot } = taskOf(controller);
  t.after(() => rm(waveRoot!, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  await controller.shutdown();
  assert.ok(existsSync(waveRoot!), "the folder that child may use is kept");
  assert.ok(messages.some((message) => message.includes(waveRoot!)), messages.join("\n"));
  assert.equal(await readFile(join(root, "added.txt"), "utf8"), "added\n");
});

test("#1363 an evidence read still answers, and says that listing live edits left a child", async (t) => {
  const { capture, worktreeRoot } = await worktree(t);
  const { later, closed } = holdGit(t, / status --porcelain=v1 -z$/, 5_000);
  const context = await buildSubtaskEvidenceContext({ taskId: "task-0", state: "running", worktreeRoot, waveRoot: capture.waveRoot } as never, { entries: [] } as never);
  assert.equal(context?.state, "running");
  assert.equal(context?.changedFiles?.modifiedTrackedPaths, undefined);
  assert.match(context?.changedFiles?.note ?? "", /Live worktree edits are not listed: cleanup_unconfirmed/);
  assert.deepEqual(later, []);
  await closed();
});
