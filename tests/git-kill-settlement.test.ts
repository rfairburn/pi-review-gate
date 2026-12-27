/**
 * #1320, #1321: a killed Git child is reported only once it has closed.
 *
 * If the close is not seen within the bound, the caller gets
 * `cleanup_unconfirmed`, starts no more Git work, and keeps every folder the
 * child may be using. The scripted cases drive mock timers to the exact bound;
 * the others hold back the exit of a real Git process.
 */
import assert from "node:assert/strict";
import childProcess, { execFileSync, type ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { normalizeConfig } from "../src/config";
import { isCleanupUnconfirmed, settleAll, GitCheckpointError } from "../src/checkpoint/errors";
import { runGit, runGitWithInput, type GitRunOutput, type GitRunSpec } from "../src/checkpoint/run-git";
import { BackgroundExecutionController } from "../src/execution/background-controller";
import { createLandingEolBatch } from "../src/execution/landing-eol-batch";
import { ParentCheckpointLedger } from "../src/execution/parent-checkpoint-ledger";
import { createCommitWithParent } from "../src/execution/wave-commits";
import { continueOperation } from "../src/execution/operation-actions";
import { createIncident, createReattachmentBundle, markUnconfirmedCleanup, readOperationRecord, withLiveGit, writeOperationRecord } from "../src/execution/operation-record";
import { executeWave } from "../src/execution/wave-controller";
import { executeWaveLanding, planWaveLanding } from "../src/execution/wave-landing";
import { captureWaveBase } from "../src/execution/wave-repository";
import { createWorkerWorktree, pinCommit } from "../src/execution/wave-worktrees";
import {
  advanceGitCheckpoint, armGitCheckpoint, compareGitCheckpoints, compareToGitCheckpoint, releaseGitCheckpointPin, type GitCheckpointOptions,
} from "../src/git-checkpoint";
import { runReview } from "../src/review";
import { createState } from "../src/state";
import { waitFor } from "./helpers/background-controller-fixtures";
import { holdGit } from "./helpers/held-git";
import { reportedTeardown } from "./helpers/reported-teardown";

const checkpoints = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
const BOUND = 60_000;

// ── scripted children ────────────────────────────────────────────────────────

class ScriptedChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = Object.assign(new EventEmitter(), { write: () => true, end: () => undefined });
  readonly pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kills: Array<string | undefined> = [];
  /** Node reports a refused kill as an `error` event of the running child. */
  refuse = false;
  kill(signal?: string): boolean {
    this.kills.push(signal);
    if (this.refuse) this.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
    return !this.refuse;
  }
  close(code: number | null = null, signal: NodeJS.Signals | null = "SIGKILL"): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

/** The settled result, or undefined while the operation is still waiting. */
function observe(promise: Promise<unknown>): () => Promise<{ error?: unknown; value?: unknown } | undefined> {
  let settled: { error?: unknown; value?: unknown } | undefined;
  promise.then((value) => { settled = { value }; }, (error: unknown) => { settled = { error }; });
  return async () => { await new Promise((resolve) => setImmediate(resolve)); return settled; };
}

const SPEC: GitRunSpec = { timeoutMs: 5_000, maxBytes: 8 };
const runners: Array<{ name: string; run: (spec: GitRunSpec) => Promise<GitRunOutput> }> = [
  { name: "runGit", run: (spec) => runGit("git", tmpdir(), ["version"], spec) },
  { name: "runGitWithInput", run: (spec) => runGitWithInput("git", tmpdir(), ["apply"], Buffer.from("patch"), spec, {}) },
];
const limits: Array<{ name: string; reach: (t: TestContext, child: ScriptedChild) => void; message: RegExp; reason: string }> = [
  { name: "time limit", reach: (t) => t.mock.timers.tick(5_000), message: /^git \w+ timed out after 5000ms$/, reason: "git_failed" },
  { name: "output limit", reach: (_, child) => { child.stdout.emit("data", Buffer.alloc(9)); }, message: /^git \w+ output exceeded the 8-byte cap$/, reason: "patch_too_large" },
];

function scripted(t: TestContext): ScriptedChild {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild();
  t.mock.method(childProcess, "spawn", (() => child) as unknown as typeof childProcess.spawn);
  return child;
}

for (const { name, run } of runners) {
  for (const limit of limits) {
    test(`#1320 ${name} reports its ${limit.name} only after the killed child has closed`, async (t) => {
      const child = scripted(t);
      const outcome = observe(run({ ...SPEC, overflowReason: "patch_too_large" }));
      limit.reach(t, child);
      assert.deepEqual(child.kills, ["SIGKILL"]);
      t.mock.timers.tick(BOUND - 1);
      // Late output and the exit alone neither settle nor reclassify it.
      child.stdout.emit("data", Buffer.alloc(9));
      child.emit("exit", null, "SIGKILL");
      assert.equal(await outcome(), undefined, "still waiting for the close");
      child.close();
      const error = (await outcome())?.error;
      assert.ok(error instanceof GitCheckpointError);
      assert.match(error.message, limit.message);
      assert.equal(error.reason, limit.reason);
      t.mock.timers.tick(BOUND);
      assert.equal((await outcome())?.error, error);
      assert.deepEqual(child.kills, ["SIGKILL"], "the child is killed once");
    });

    test(`#1320 ${name} reports cleanup_unconfirmed at the bound when its ${limit.name} leaves a child that never closes`, async (t) => {
      const child = scripted(t);
      const outcome = observe(run({ ...SPEC, overflowReason: "patch_too_large" }));
      limit.reach(t, child);
      t.mock.timers.tick(BOUND - 1);
      assert.equal(await outcome(), undefined, "still waiting just before the bound");
      t.mock.timers.tick(1);
      const error = (await outcome())?.error;
      assert.ok(isCleanupUnconfirmed(error), String(error));
      assert.match(error.message, /its exit event was not observed/);
      child.close();
      assert.equal((await outcome())?.error, error, "a late close changes nothing");
    });
  }

  test(`#1320 ${name} does not take a refused kill, or a later cancellation, as the end of the child`, async (t) => {
    const child = scripted(t);
    child.refuse = true;
    const abort = new AbortController();
    const outcome = observe(run({ ...SPEC, signal: abort.signal }));
    t.mock.timers.tick(5_000);
    abort.abort();
    assert.equal(await outcome(), undefined);
    child.close();
    assert.match(String((await outcome())?.error), /timed out after 5000ms/, "the first cause is kept");
  });
}

test("#1320 a Git program that cannot be started fails at once", async () => {
  const missing = join(tmpdir(), "prg-no-such-git");
  await assert.rejects(runGit(missing, tmpdir(), ["version"], SPEC), { reason: "git_failed", message: /failed to run git: .*ENOENT/ });
});

test("#1320 settleAll waits for every sibling and reports a possibly live child first", async () => {
  let finished = false;
  const slow = new Promise((_, reject) => setTimeout(() => {
    finished = true;
    reject(new GitCheckpointError("stuck", "cleanup_unconfirmed"));
  }, 20));
  const error = await settleAll([Promise.reject(new Error("ordinary")), slow]).then(() => assert.fail("must reject"), (reason: unknown) => reason);
  assert.equal(finished, true);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(await settleAll([Promise.resolve(1), Promise.resolve("two")]), [1, "two"]);
});

/** Node arms `timeout` inside spawn, so a scripted child has to kill itself for it. */
const commitTree = (child: ScriptedChild) => createCommitWithParent(tmpdir(), "tree", "parent", "message", (_command, _args, { timeout }) => {
  setTimeout(() => child.kill("SIGTERM"), timeout);
  return child as unknown as ChildProcessByStdio<Writable, Readable, Readable>;
});

test("#1321 commit-tree reports cleanup_unconfirmed at the bound when its time limit leaves a child that never closes", async (t) => {
  const child = scripted(t);
  child.refuse = true;
  const outcome = observe(commitTree(child));
  t.mock.timers.tick(30_000);
  assert.deepEqual(child.kills, ["SIGTERM"]);
  t.mock.timers.tick(BOUND - 1);
  assert.equal(await outcome(), undefined, "still waiting just before the bound");
  t.mock.timers.tick(1);
  const error = (await outcome())?.error;
  assert.ok(isCleanupUnconfirmed(error), String(error));
  child.close(0, null);
  assert.equal((await outcome())?.error, error, "a late close changes nothing");
});

test("#1321 commit-tree keeps its ordinary result and errors once the child closes", async (t) => {
  const stopped = scripted(t), finished = new ScriptedChild(), refused = new ScriptedChild();
  refused.refuse = true;
  const failure = observe(commitTree(stopped)), success = observe(commitTree(finished)), refusal = observe(commitTree(refused));
  finished.stdout.emit("data", `${"a".repeat(40)}\n`);
  finished.close(0, null);
  assert.equal((await success())?.value, "a".repeat(40));
  t.mock.timers.tick(30_000);
  stopped.close(null, "SIGTERM");
  assert.equal(await refusal(), undefined, "a refused kill proves no exit");
  refused.stdout.emit("data", `${"b".repeat(40)}\n`);
  refused.close(0, null);
  assert.match(String((await refusal())?.error), /kill EPERM/);
  assert.match(String((await failure())?.error), /git commit-tree exited with code null signal SIGTERM/);
});

// ── real Git ─────────────────────────────────────────────────────────────────

const TIMEOUT = 45_678;
const options: GitCheckpointOptions = { timeoutMs: TIMEOUT };

async function repository(t: TestContext): Promise<{ root: string; git: (...args: string[]) => string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "prg-git-kill-")));
  t.after(() => reportedTeardown(base, []));
  const root = join(base, "source");
  await mkdir(root);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.invalid", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(root, "file.txt"), "base\n");
  await writeFile(join(root, ".gitattributes"), "*.txt text eol=crlf\n");
  git("add", ".");
  git("commit", "-qm", "base");
  await writeFile(join(root, "file.txt"), "changed\n");
  return { root, git };
}

const checkpointFiles = (root: string): Promise<string[]> =>
  readdir(join(root, ".git", "pi-review-gate", "checkpoints"), { recursive: true }).catch(() => []);

async function arm(root: string, id: string) {
  const armed = await armGitCheckpoint(root, id, options);
  assert.ok(armed.status === "ok", JSON.stringify(armed));
  return armed.value;
}

/** Each stuck command, and the file it may still be using, which must be kept. */
const checkpointCases: Array<{ name: string; words: RegExp; kept: RegExp; prepare?: (root: string) => Promise<(root: string) => Promise<unknown>> }> = [
  { name: "arm keeps the index copy of a stuck write-tree", words: / write-tree$/, kept: /index-pre$/ },
  { name: "arm keeps the index copy of a stuck diff", words: / diff .*--binary$/, kept: /index-pre-diff$/ },
  { name: "comparing with the live workspace keeps the index copy of a stuck diff", words: / diff .*--name-only -z /, kept: /compare-index-diff-/,
    prepare: async (root) => { const { encoded } = await arm(root, "before"); return () => compareToGitCheckpoint(root, encoded, options); } },
  { name: "comparing with the live workspace keeps the index copy of a stuck write-tree", words: / write-tree$/, kept: /index-\d+-/,
    prepare: async (root) => { const { encoded } = await arm(root, "before"); return () => compareToGitCheckpoint(root, encoded, options); } },
  { name: "comparing with the live workspace keeps the objects of a stuck hash-object", words: / hash-object /, kept: /compare-clean-/,
    prepare: async (root) => {
      const { encoded } = await arm(root, "before");
      await writeFile(join(root, "file.txt"), "again\n");
      return () => compareToGitCheckpoint(root, encoded, options, true);
    } },
  { name: "comparing two checkpoints keeps their disposable indexes", words: / read-tree /, kept: /^compare-[^\\/]+$/,
    prepare: async (root) => {
      const before = (await arm(root, "before")).descriptor;
      await writeFile(join(root, "file.txt"), "again\n");
      const after = (await arm(root, "after")).descriptor;
      return () => compareGitCheckpoints(root, before, after, options);
    } },
  { name: "advance keeps its pin and scratch", words: / read-tree /, kept: /^advanced[\\/]arm-\w+$/,
    prepare: async (root) => { const { descriptor } = await arm(root, "before"); return () => advanceGitCheckpoint(root, descriptor, ["file.txt"], "advanced", options); } },
  { name: "advance does not look for the pin of a stuck update-ref", words: / update-ref .*advanced/, kept: /record\.json$/,
    prepare: async (root) => { const { descriptor } = await arm(root, "before"); return () => advanceGitCheckpoint(root, descriptor, ["file.txt"], "advanced", options); } },
  { name: "release keeps the scratch of a pin it may not have deleted", words: / update-ref .*-d /, kept: /record\.json$/,
    prepare: async (root) => {
      const { descriptor } = await arm(root, "before");
      return () => releaseGitCheckpointPin(root, "before", { ...options, expectedBase: descriptor.base, armId: descriptor.armId });
    } },
];

for (const { name, words, kept, prepare } of checkpointCases) {
  test(`#1320 unconfirmed checkpoint Git: ${name}`, async (t) => {
    const { root } = await repository(t);
    const run = await prepare?.(root) ?? ((cwd: string) => armGitCheckpoint(cwd, "window", options));
    const { later, closed } = holdGit(t, words, TIMEOUT);
    const result = await run(root) as { status: string; reason?: string; detail?: string };
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.reason, "cleanup_unconfirmed", JSON.stringify(result));
    assert.match(result.detail ?? "", /may still be live/);
    // A sibling started together with the stuck command is not a retry.
    assert.deepEqual(later.filter((command) => !/ diff-tree /.test(command)), [], "no Git command starts beside a child that may still be live");
    const files = await checkpointFiles(root);
    assert.ok(files.some((file) => kept.test(file)), files.join("\n"));
    await closed();
  });
}

test("#1320 unconfirmed checkpoint Git: a stuck cleanup command is reported instead of the failure it was cleaning up after", async (t) => {
  const { root, git } = await repository(t);
  const { later, closed } = holdGit(t, / log -g /, TIMEOUT);
  const result = await armGitCheckpoint(root, "window", { ...options, faultHooks: { betweenPatchCaptures: () => { throw new Error("capture broke"); } } });
  assert.ok(result.status === "failed", JSON.stringify(result));
  assert.equal(result.reason, "cleanup_unconfirmed");
  assert.match(result.detail ?? "", /may still be live.*cleaning up after: .*capture broke.*left untouched/);
  assert.deepEqual(later, []);
  assert.ok((await checkpointFiles(root)).some((file) => /arm-\w+$/.test(file)));
  assert.match(git("for-each-ref", "--format=%(refname)"), /window/, "its pin is kept too");
  await closed();
});

test("#1320 a stuck cleanup command of a failed advance is reported beside that failure", async (t) => {
  const { root } = await repository(t);
  const { descriptor } = await arm(root, "before");
  await writeFile(join(root, "file.txt"), "again\n");
  const { later, closed } = holdGit(t, / log -g .*advanced/, TIMEOUT);
  const result = await advanceGitCheckpoint(root, descriptor, ["file.txt"], "advanced", { ...options, maxPatchBytes: 1 });
  assert.ok(result.status === "failed", JSON.stringify(result));
  assert.equal(result.reason, "patch_too_large", "the original failure is kept");
  assert.match(result.cleanupUnconfirmed ?? "", /may still be live/);
  assert.deepEqual(later, []);
  await closed();
});

test("#1320 a checkpoint command stopped by its limit still cleans up once its child has closed", async (t) => {
  const { root, git } = await repository(t);
  const result = await armGitCheckpoint(root, "window", { ...options, maxPatchBytes: 1 });
  assert.ok(result.status === "failed", JSON.stringify(result));
  assert.equal(result.reason, "patch_too_large");
  assert.equal(result.evidenceCaptureFailure, true, "the ordinary snapshot fallback still applies");
  assert.deepEqual(await checkpointFiles(root), []);
  assert.doesNotMatch(git("for-each-ref", "--format=%(refname)"), /window/);
});

test("#1320 a stuck parent checkpoint check keeps its type for the subtask that waits on it", async (t) => {
  const { root } = await repository(t);
  const { descriptor } = await arm(root, "parent");
  const owner = { kind: "git" as const, checkpoint: descriptor };
  const window = { baseline: { kind: "checkpoint", cwd: root, descriptor: owner } };
  const ledger = new ParentCheckpointLedger({
    cwd: () => root, state: () => ({ reviewWindow: window }),
  } as unknown as ConstructorParameters<typeof ParentCheckpointLedger>[0]);
  const { closed } = holdGit(t, / cat-file --batch-check/, 60_000);
  const guard = ledger.landingParentGuard(root, new Map([[owner, new Set<string>()]]));
  const error = await guard.then(() => assert.fail("a stuck check cannot succeed"), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.match(error.message, /Parent checkpoint guard refused: cleanup_unconfirmed/);
  await closed();
});

/** A landing advances the review window, then its exchange; `reason` is how the second one fails. */
for (const reason of ["cleanup_unconfirmed", "aborted", "pin_ref_mismatch"] as const) test(`#1320 a second parent advance that failed as ${reason} with a stuck Git child does not release the first one beside it`, async (t) => {
  const { root, git } = await repository(t);
  const baseline = async (id: string) => ({ kind: "checkpoint" as const, cwd: root, capturedAt: "", descriptor: { kind: "git" as const, checkpoint: (await arm(root, id)).descriptor } });
  const window = { id: 1, baseline: await baseline("window"), activeExchange: { baseline: await baseline("exchange") }, evidence: { events: [], finalAssistantSummaries: [] }, requestHistory: [] };
  const warnings: string[] = [];
  const ledger = new ParentCheckpointLedger({
    cwd: () => root, state: () => ({ reviewWindow: window }), config: () => normalizeConfig({ review: { reviewLandedChanges: false }, reviewCaptureTimeoutMs: 20_000 }),
    addActivityContext: (_context: unknown, _phase: string, message: string) => { warnings.push(message); },
  } as unknown as ConstructorParameters<typeof ParentCheckpointLedger>[0]);
  const before = new Map([[window.baseline.descriptor, new Set<string>()], [window.activeExchange.baseline.descriptor, new Set<string>()]]);
  const landing = () => ledger.checkpointParent(1, window.baseline as never, before, root, ["file.txt"], {}, { reviewed: true } as never);
  if (reason === "cleanup_unconfirmed") {
    // The exchange's own checkpoint is first named when its advance starts.
    const { later, closed } = holdGit(t, /\/exchange\b/, 60_000);
    await landing();
    assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
    await closed();
  } else {
    // The advance itself failed first, and then its own cleanup got stuck.
    const advance = checkpoints.advanceParentGitReviewCheckpoint;
    t.mock.method(checkpoints, "advanceParentGitReviewCheckpoint", async (...args: Parameters<typeof advance>) => {
      if (args[1].windowId !== "exchange") return advance(...args);
      if (reason === "aborted") t.mock.method(performance, "now", () => Number.MAX_SAFE_INTEGER);
      return { status: "failed" as const, reason, detail: "failed", cleanupUnconfirmed: "a Git process may still be live" };
    });
    const release = t.mock.method(checkpoints, "releaseReviewCheckpoint");
    if (reason === "aborted") await landing();
    else await assert.rejects(landing(), /ownership validation failed/);
    assert.equal(release.mock.callCount(), 0);
  }
  assert.match(warnings.join("\n"), /release was not attempted: a Git process may still be live/);
  assert.match(git("for-each-ref", "--format=%(refname)"), /parent-landed-/, "the first advance's pin is kept");
});

test("#1320 a stuck review comparison does not release its checkpoint beside it", async (t) => {
  const { root, git } = await repository(t);
  const { descriptor } = await arm(root, "before");
  await writeFile(join(root, "file.txt"), "again\n");
  const { later, closed } = holdGit(t, / read-tree /, 60_000);
  const error = await runReview({
    cwd: root, request: "stuck comparison", config: normalizeConfig({ enabled: true }),
    before: { kind: "git", descriptor, cwd: root, capturedAt: new Date().toISOString() },
    evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
  }).then((output) => assert.fail(JSON.stringify(output)), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  assert.equal(git("for-each-ref", "--format=%(refname)").split("\n").filter((ref) => ref.includes("checkpoint")).length, 2, "both pins are kept");
  await closed();
});

/** A directory where a file belongs makes saving that file fail. */
function blockSaves(folder: string, files: readonly string[]): void {
  for (const file of files) {
    rmSync(join(folder, file), { force: true });
    mkdirSync(join(folder, file, "blocked"), { recursive: true });
  }
}

/** Run by one worker that executes `script`, then says it is done. */
const workerConfig = (script: string, reviewed = false) => normalizeConfig({
  ...(reviewed ? { enabled: true, review: { activeReviewers: [{ source: "external", id: "reviewer" }] } } : {}),
  externalAgents: { reviewer: { adapter: "generic-cli", command: process.execPath, review: { args: ["-e",
    "process.stdin.resume().on('end', () => process.stdout.write(JSON.stringify({ verdict: 'pass', summary: 'good', findings: [] })))"] } }, worker: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e",
    `process.stdin.resume().on('end', () => { console.log(JSON.stringify({ type: 'session', sessionId: 's' })); console.log(JSON.stringify({ type: 'assistant', text: 'Done.' })); ${script} })`] } } },
  execution: {
    workerResources: { default: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
    routes: { execute: [{ resourceId: "default" }], research: [] },
  },
});

/** A finished one-task wave whose task can be continued; the continuation changes the file it added. `reviewed` runs a passing reviewer. */
async function landedWave(t: TestContext, reviewed = false) {
  const { root } = await repository(t);
  const artifactDir = join(root, "..", "artifacts");
  await mkdir(artifactDir);
  // The same content every turn, until the continuation changes it, so that a review can settle.
  const content = join(root, "..", "content");
  writeFileSync(content, "added");
  const config = workerConfig(`require('fs').copyFileSync(${JSON.stringify(content)}, 'added.txt')`, reviewed);
  const wave = await executeWave({ cwd: root, artifactDir, maxWorkers: 1, config, tasks: [{ title: "adds", instructions: "add a file", acceptanceCriteria: [] }] });
  assert.equal(wave.landing?.status, "landed");
  const record = await readOperationRecord(wave.taskResults[0]!.operationRecord!);
  const next = () => {
    writeFileSync(content, "changed");
    return continueOperation({ bundle: createReattachmentBundle(record, wave.waveRoot), instructions: "change the file", instructionId: "next", config });
  };
  return { wave, record, next };
}

for (const { name, words, blocked = [] } of [
  { name: "is not followed by the review", words: /^git commit-tree / },
  { name: "is reported when saving its record fails", words: /^git commit-tree /, blocked: ["operation.json"] },
  { name: "before its turn is reported when releasing the wave fails", words: / worktree add /, blocked: ["../../wave-owner.json"] },
]) test(`#1321 a stuck Git child of a continuation ${name}`, async (t) => {
  const { wave, record, next } = await landedWave(t);
  const { later, closed } = holdGit(t, { test: (command) => {
    if (!words.test(command)) return false;
    blockSaves(join(wave.waveRoot, "artifacts", record.taskId), blocked);
    return true;
  } });
  const error = await next().then(() => assert.fail("a stuck Git child cannot succeed"), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

test("#1321 saving an older copy of a record does not hide the stuck Git child of the current run", async (t) => {
  const { record } = await landedWave(t);
  const stuck = (message: string, occurredAt: string) => ({
    ...markUnconfirmedCleanup(createIncident({
      attempt: 1, generation: 1, cause: "workspace_error", stage: "checkpointing", message, retryable: false,
    }), new GitCheckpointError(message, "cleanup_unconfirmed")),
    occurredAt,
  });
  const since = "2026-01-02T00:00:00.000Z";
  record.incidents = [stuck("an earlier child", "2026-01-01T00:00:00.000Z")];
  await writeOperationRecord(record);
  const saveFailure = new Error("the save failed");
  assert.equal(withLiveGit(record.artifactDir, since, saveFailure), saveFailure, "an earlier run's child is not this run's");
  await writeOperationRecord({ ...record, incidents: [...record.incidents, stuck("the current child", "2026-01-03T00:00:00.000Z")] });
  await writeOperationRecord(record);
  const error = withLiveGit(record.artifactDir, since, saveFailure);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.match(error.message, /the current child.*the save failed/);
});

test("#1321 a wave reports a stuck landing even when releasing the wave fails", async (t) => {
  const { root, git } = await repository(t);
  const artifactDir = join(root, "..", "artifacts");
  await mkdir(artifactDir);
  git("checkout", "--", ".");
  let waveRoot = "";
  const { closed } = holdGit(t, { test: (command) => {
    if (!/^git checkout-index /.test(command)) return false;
    blockSaves(waveRoot, ["wave-owner.json"]);
    return true;
  } });
  const error = await executeWave({
    cwd: root, artifactDir, maxWorkers: 1, tasks: [{ title: "adds", instructions: "add a file", acceptanceCriteria: [] }],
    config: workerConfig("require('fs').writeFileSync('added.txt', 'added\\n')"),
    onProgress: (update) => { waveRoot = update.waveRoot ?? waveRoot; },
  }).then((result) => assert.fail(JSON.stringify(result.landing)), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  await closed();
});

for (const { name, words, held, file } of [
  { name: "commit-tree", words: /^git commit-tree /, held: 2, file: "wave-manifest.json" },
  { name: "commit-tree", words: /^git commit-tree /, held: 2, file: "wave-owner.json" },
  { name: "worktree removal", words: / worktree remove /, held: 1, file: "wave-owner.json" },
]) test(`#1321 a wave that cannot save ${file} still reports a stuck ${name}`, async (t) => {
  const { root } = await repository(t);
  const artifactDir = join(root, "..", "artifacts");
  await mkdir(artifactDir);
  let matches = 0, waveRoot = "", worktree = "";
  const { later, closed } = holdGit(t, { test: (command) => {
    if (!words.test(command) || (matches += 1) !== held) return false;
    worktree = join(waveRoot, "workers", readdirSync(join(waveRoot, "workers"))[0]!);
    blockSaves(waveRoot, [file]);
    return true;
  } });
  const error = await executeWave({
    cwd: root, artifactDir, maxWorkers: 1, config: workerConfig(name === "commit-tree" ? "" : "process.exitCode = 1"), tasks: [{ title: "nothing", instructions: "noop", acceptanceCriteria: [] }],
    onProgress: (update) => { waveRoot = update.waveRoot ?? waveRoot; },
  }).then((result) => assert.fail(JSON.stringify(result)), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  if (name === "commit-tree") assert.ok(existsSync(worktree), "the worktree Git may still be using is kept");
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

test("#1321 a continuation runs no Git beside a child that got stuck after its first turn", async (t) => {
  const { next } = await landedWave(t, true);
  const { later, closed } = holdGit(t, /^git update-ref \S*\/workers\//);
  const { inspection, lifecycle, landing } = await next();
  assert.equal(lifecycle?.cleanupUnconfirmed, true);
  assert.match(lifecycle?.error ?? "", /cleanup_unconfirmed/);
  assert.equal(landing, undefined);
  assert.ok(inspection.record.checkpoint, "there is a checkpoint that Git would otherwise check");
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

test("#1321 a landed continuation runs no Git beside its stuck worktree removal", async (t) => {
  const { next } = await landedWave(t);
  const { later, closed } = holdGit(t, / worktree remove /);
  const result = await next();
  assert.equal(result.landing?.status, "landed");
  assert.match(result.worktreeWarning ?? "", /cleanup_unconfirmed/);
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

test("#1321 a failed task reports a stuck worktree cleanup when its save fails", async (t) => {
  const { root } = await repository(t);
  const controller = new BackgroundExecutionController({ pi: {}, config: workerConfig("process.exitCode = 1"), state: createState(), cwd: () => root });
  t.after(async () => {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
  });
  const saves = controller as unknown as { save(group: unknown): Promise<unknown>; runtimes: Map<string, unknown> };
  const save = saves.save.bind(controller);
  const { closed } = holdGit(t, / worktree remove /);
  let task: { state: string; error?: string } | undefined, failures = 0;
  t.mock.method(saves, "save", async (group: { tasks: Array<{ state: string; error?: string }> }) => {
    task = group.tasks[0];
    if (task?.state === "paused_recoverable" && (failures += 1) === 1) throw new Error("the save failed");
    return save(group);
  });
  const group = await controller.start([{ title: "fails", instructions: "fail", acceptanceCriteria: ["done"] }]);
  await waitFor(() => !saves.runtimes.has(group.tasks[0]!.taskId));
  assert.ok(failures > 0, "the last save failed");
  assert.match(task?.error ?? "", /cleanup_unconfirmed.*the save failed/);
  await closed();
});

test("#1321 a continued task reports a stuck commit-tree when its save fails, and can be continued again", async (t) => {
  const { root } = await repository(t);
  const ready = join(root, "..", "ready");
  const config = workerConfig(`if (require('fs').existsSync(${JSON.stringify(ready)})) require('fs').writeFileSync('added.txt', 'added'); else process.exitCode = 1;`);
  const controller = new BackgroundExecutionController({ pi: {}, config, state: createState(), cwd: () => root });
  t.after(async () => {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
  });
  const group = await controller.start([{ title: "adds", instructions: "add a file", acceptanceCriteria: ["done"] }]);
  const taskId = group.tasks[0]!.taskId;
  const task = () => controller.inspect(group.executionId, taskId).tasks[0]!;
  const { runtimes } = controller as unknown as { runtimes: Map<string, unknown> };
  const stopped = () => waitFor(() => !runtimes.has(taskId));
  const again = (instructionId: string) => controller.continueTask({ executionId: group.executionId, taskId, instructions: "again", instructionId, actor: "model" });
  await stopped();
  assert.equal(task().state, "paused_recoverable");
  writeFileSync(ready, "");

  const saves = controller as unknown as { save(group: unknown): Promise<unknown> };
  const save = saves.save.bind(controller);
  let failures = 0;
  t.mock.method(saves, "save", async (saved: unknown) => {
    if (task().commands.at(-1)?.status === "failed" && (failures += 1) === 1) throw new Error("the save failed");
    return save(saved);
  });
  const { later, closed } = holdGit(t, /^git commit-tree /);
  await again("first");
  await stopped();
  assert.ok(failures > 0, "the save after the stuck turn failed");
  assert.match(task().error ?? "", /cleanup_unconfirmed.*the save failed/);
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();

  await again("second");
  await stopped();
  assert.equal(task().state, "landed", task().error);
});

test("#1321 a research task with a stuck commit-tree is not inspected beside it and keeps its bundle", async (t) => {
  const { root } = await repository(t);
  // Only the managed CLIs run research: a Codex app server whose turn adds a file.
  // Windows starts Node with the adapter's own `app-server` argument, so the script has that name.
  const windows = process.platform === "win32", executor = join(root, windows ? "app-server" : "codex.cjs");
  writeFileSync(executor, [
    "#!/usr/bin/env node",
    "const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');",
    "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => { const { id, method } = JSON.parse(line);",
    "if (method === 'initialize') send({ id, result: { userAgent: 'test-codex' } });",
    "if (method === 'thread/start') send({ id, result: { thread: { id: 'thread-1' } } });",
    "if (method !== 'turn/start') return;",
    "require('node:fs').writeFileSync('added.txt', 'added');",
    "send({ id, result: { turn: { id: 'turn-1' } } });",
    "const items = [{ type: 'agentMessage', text: 'Found it.' }];",
    "setImmediate(() => { send({ method: 'item/completed', params: { item: items[0] } });",
    "send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items } } }); }); });",
  ].join("\n"), { mode: 0o755 });
  const config = normalizeConfig({
    externalAgents: { worker: { adapter: "codex-cli", command: windows ? process.execPath : executor, execution: {} } },
    execution: {
      workerResources: { default: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
      routes: { execute: [], research: [{ resourceId: "default" }] },
    },
  });
  const controller = new BackgroundExecutionController({ pi: {}, config, state: createState(), cwd: () => root });
  t.after(async () => {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
  });
  let commits = 0;
  const { later, closed } = holdGit(t, { test: (command) => command.startsWith("git commit-tree ") && (commits += 1) === 2 });
  const group = await controller.start([{ title: "reads", instructions: "read", acceptanceCriteria: ["done"] }], "research");
  const task = () => controller.inspect(group.executionId, group.tasks[0]!.taskId).tasks[0]!;
  await waitFor(() => ["failed", "paused_recoverable", "reported"].includes(task().state));
  assert.match(task().error ?? "", /cleanup_unconfirmed/);
  assert.ok(task().bundle, "it keeps what a continuation needs");
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

const unsavable = [[], ["operation.json"], ["result.json"], ["operation.json", "result.json", "observed-tool-evidence.json"]];
for (const exitCode of [0, 1]) for (const blocked of unsavable) test(`#1321 a wave keeps the worktree a stuck commit-tree runs in after its executor ${exitCode ? "failed" : "finished"}${blocked.length ? ` and saving ${blocked.join(", ")} fails` : ""}`, async (t) => {
  const { root } = await repository(t);
  const artifactDir = join(root, "..", "artifacts");
  await mkdir(artifactDir);
  // An executor that changes nothing leaves a clean worktree, which a finished wave removes.
  // The first commit-tree records the wave's base, the second the worker's candidate.
  let commits = 0, artifacts = "";
  const { later, closed } = holdGit(t, { test: (command) => {
    if (!command.startsWith("git commit-tree ") || (commits += 1) !== 2) return false;
    blockSaves(artifacts, blocked);
    return true;
  } });
  const result = await executeWave({
    cwd: root, artifactDir, maxWorkers: 1, tasks: [{ title: "nothing", instructions: "noop", acceptanceCriteria: [] }],
    onProgress: ({ taskStatuses, waveRoot }) => {
      const taskId = taskStatuses?.[0]?.taskId;
      if (waveRoot && taskId) artifacts = join(waveRoot, "artifacts", taskId);
    },
    config: workerConfig(`process.exitCode = ${exitCode}`),
  });
  const task = result.taskResults[0]!;
  assert.match(`${task.error} ${task.summary}`, /cleanup_unconfirmed/, JSON.stringify(task));
  assert.equal(task.cleanupUnconfirmed, true);
  assert.ok(existsSync(task.worktree!), "the worktree Git may still be using is kept");
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

test("#1321 line-ending conversion sends one kill even when it is refused", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children: ScriptedChild[] = [];
  t.mock.method(childProcess, "spawn", (() => {
    const child = new ScriptedChild();
    child.refuse = true;
    children.push(child);
    return child;
  }) as unknown as typeof childProcess.spawn);
  const batch = createLandingEolBatch({ sourceRoot: tmpdir(), config });
  const outcome = observe(batch.canonical([{ path: "file.txt", bytes: Buffer.from("a\r\n") }]));
  for (let turn = 0; children.length === 0 && turn < 1_000; turn += 1) await outcome();
  assert.ok(children.length > 0);
  t.mock.timers.tick(30_000);
  assert.deepEqual(children.map(({ kills }) => kills), children.map(() => ["SIGKILL"]));
  t.mock.timers.tick(BOUND);
  assert.ok(isCleanupUnconfirmed((await outcome())?.error));
  await assert.rejects(batch.close(), isCleanupUnconfirmed);
});

const config = { autocrlf: "", eol: "" };
const eolCases: Array<{ name: string; words: RegExp; scratch: boolean }> = [
  { name: "a source probe", words: /rev-parse --git-path objects/, scratch: false },
  { name: "scratch creation", words: /^git init /, scratch: true },
  { name: "an attribute probe", words: / check-attr /, scratch: false },
  { name: "an index update", words: /^git update-index /, scratch: true },
  { name: "a rendering", words: /^git checkout-index /, scratch: true },
];

for (const { name, words, scratch } of eolCases) {
  test(`#1321 unconfirmed line-ending conversion: ${name} is not a declined path, and its scratch folder is kept`, async (t) => {
    const { root, git } = await repository(t);
    const batch = createLandingEolBatch({ sourceRoot: root, config });
    t.after(() => batch.close().catch(() => undefined));
    const { later, closed } = holdGit(t, words);
    const run = () => batch.checkout([{ path: "file.txt", oid: git("rev-parse", "HEAD:file.txt") }]);
    const error = await run().then((results) => assert.fail(JSON.stringify(results)), (reason: unknown) => reason);
    assert.ok(isCleanupUnconfirmed(error), String(error));
    later.length = 0;
    const refused = await run().then(() => assert.fail("a second call cannot run"), (reason: unknown) => reason);
    assert.equal(refused, error, "a later call is refused with the same error");
    assert.deepEqual(later.filter((command) => !command.includes("HEAD:file.txt")), []);
    await assert.rejects(batch.close(), (reason: unknown) => reason === error);
    const folder = /the temporary folder (.+) was kept$/.exec(error.message)?.[1];
    assert.equal(folder !== undefined, scratch, error.message);
    if (folder !== undefined) {
      assert.ok(existsSync(folder), "the scratch folder Git may still use is kept");
      t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    }
    await closed();
  });
}

test("#1321 closing a line-ending batch does not wait forever for a stuck child", async (t) => {
  const { root } = await repository(t);
  const batch = createLandingEolBatch({ sourceRoot: root, config });
  const { closed, started } = holdGit(t, /rev-parse --git-path objects/);
  const pending = batch.canonical([{ path: "file.txt", bytes: Buffer.from("a\r\n") }]);
  await started;
  await Promise.all([
    assert.rejects(pending, isCleanupUnconfirmed),
    assert.rejects(batch.close(), isCleanupUnconfirmed),
  ]);
  await closed();
});

test("#1321 a landing whose line-ending conversion is stuck changes nothing and is not reported as rolled back", async (t) => {
  const { root, git } = await repository(t);
  const artifactDir = join(root, "..", "artifacts");
  await mkdir(artifactDir);
  git("checkout", "--", ".");
  const base = await captureWaveBase({ cwd: root, artifactDir, maxSnapshotBytes: 1_000_000 });
  const { worktreeRoot } = await createWorkerWorktree(base, "task-0");
  await writeFile(join(worktreeRoot, "added.txt"), "added\n");
  const worker = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.invalid", ...args], { cwd: worktreeRoot, encoding: "utf8" }).trim();
  worker("add", ".");
  worker("commit", "-qm", "added");
  const commit = worker("rev-parse", "HEAD");
  await pinCommit(base, commit, { type: "integration" });
  const plan = await planWaveLanding(base, commit, root);
  const before = (await readdir(root)).sort();
  const { later, closed } = holdGit(t, /^git checkout-index /);
  const error = await executeWaveLanding(plan, base).then((result) => assert.fail(`landing settled as ${result.status}`), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  assert.deepEqual((await readdir(root)).sort(), before, "nothing landed and no staged file is left");
  const folder = /the temporary folder (.+) was kept$/.exec(error.message)?.[1];
  assert.ok(folder !== undefined && existsSync(folder), error.message);
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  await closed();
});
