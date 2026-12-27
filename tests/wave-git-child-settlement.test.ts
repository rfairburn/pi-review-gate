/**
 * #1306: an interrupted wave Git command settles only after its child has gone.
 *
 * Node rejects an aborted `execFile`, and reports an aborted `spawn`, as soon as
 * it has signalled the child. On Windows a Git process that is still exiting
 * keeps its working directory open, so a caller that had settled could not remove
 * its workspace. These cases abort real Git children the moment they start, so
 * an early settlement always finds the child still running.
 */
import assert from "node:assert/strict";
import { ChildProcess, execFileSync, type ChildProcessByStdio, type PromiseWithChild } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { settleWritingChild } from "../src/capture";
import { normalizeConfig } from "../src/config";
import { isCleanupUnconfirmed, killedChildUnconfirmed } from "../src/checkpoint/errors";
import { setDurableWriteFaultInjectionForTesting } from "../src/execution/durable-write";
import { readCheckoutEolConfig } from "../src/execution/checkout-eol-config";
import { identifyWorkBeyondCheckpoint } from "../src/execution/force-merge-salvage";
import { continueOperation, inspectOperation, reconcileAbandonedOperation } from "../src/execution/operation-actions";
import { buildOperationDiagnostics, createReattachmentBundle, readOperationRecord, writeOperationRecord } from "../src/execution/operation-record";
import { sourceMutationCoordinator } from "../src/execution/source-mutation-lease";
import { executeWave } from "../src/execution/wave-controller";
import { executeWaveLanding, gitCatFileBlob, planWaveLanding } from "../src/execution/wave-landing";
import { captureWaveBase, discoverWaveSource } from "../src/execution/wave-repository";
import { createWorkerWorktree, pinCommit, removeWorktree } from "../src/execution/wave-worktrees";
import { reportedTeardown } from "./helpers/reported-teardown";

async function fixture(t: TestContext): Promise<{ source: string; artifacts: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-wave-settle-")));
  t.after(() => reportedTeardown(root, []));
  const source = join(root, "source"), artifacts = join(root, "artifacts");
  await mkdir(source);
  await mkdir(artifacts);
  await writeFile(join(source, "base.txt"), "base\n");
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=T", "-c", "user.email=t@t.invalid", "commit", "-qm", "base"]]) {
    execFileSync("git", args, { cwd: source });
  }
  return { source, artifacts };
}

/** Abort as soon as a Git command containing `words` starts; tells whether that child had exited, now and before any later child. */
function abortWhenStarted(t: TestContext, words: string, abort: AbortController): () => boolean {
  let started: ChildProcess | undefined;
  let overlapped = false;
  const prototype = ChildProcess.prototype as unknown as { spawn(options: { args?: string[] }): unknown };
  const spawn = prototype.spawn;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: { args?: string[] }) {
    if (started !== undefined && !exited(started)) overlapped = true;
    const result = spawn.call(this, options);
    if (started === undefined && ` ${(options.args ?? []).join(" ")} `.includes(` ${words} `)) {
      started = this;
      // After the caller has attached its own abort handling.
      queueMicrotask(() => abort.abort(new Error("interrupted by the test")));
    }
    return result;
  });
  return () => !overlapped && exited(started ?? assert.fail(`no Git command ran with "${words}"`));
}

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

const capture = (source: string, artifactDir: string, signal?: AbortSignal) =>
  captureWaveBase({ cwd: source, artifactDir, maxSnapshotBytes: 1_000_000, signal });

const interruptions: Array<{ name: string; words: string; run: (source: string, artifacts: string, signal: AbortSignal) => Promise<unknown> }> = [
  { name: "repository probe", words: "rev-parse --show-toplevel", run: (source, _, signal) => discoverWaveSource(source, signal) },
  // HEAD is asked about on its own only when the repository probe could not name its commit.
  { name: "HEAD probe", words: "rev-parse --verify HEAD^{commit}", run: (source, _, signal) => {
    const unborn = join(source, "unborn");
    execFileSync("git", ["init", "-q", unborn]);
    return discoverWaveSource(unborn, signal);
  } },
  { name: "source listing", words: "ls-files", run: capture },
  { name: "line-ending probe", words: "config --get-regexp", run: (source, _, signal) => readCheckoutEolConfig(source, signal) },
  { name: "private clone", words: "clone", run: capture },
  { name: "index command fed through stdin", words: "read-tree", run: capture },
];

for (const { name, words, run } of interruptions) {
  test(`#1306 interrupted wave Git child: ${name} has exited before the caller settles`, async (t) => {
    const { source, artifacts } = await fixture(t);
    const abort = new AbortController();
    const childGone = abortWhenStarted(t, words, abort);
    const gone = await run(source, artifacts, abort.signal).then(
      () => assert.fail("an interrupted operation cannot succeed"), childGone);
    assert.equal(gone, true, "the killed Git child was still running when its caller settled");
    assert.deepEqual(await readdir(artifacts), [], "no wave root is left behind");
  });
}

test("#1306 interrupted wave Git child: worktree creation has exited before its cleanup starts", async (t) => {
  const { source, artifacts } = await fixture(t);
  const base = await capture(source, artifacts);
  const abort = new AbortController();
  const childGone = abortWhenStarted(t, "worktree add", abort);
  const gone = await createWorkerWorktree(base, "task-0", abort.signal).then(
    () => assert.fail("an interrupted creation cannot succeed"), childGone);
  assert.equal(gone, true, "the killed Git child was still running when the worktree cleanup started");
});

/**
 * Kill the `nth` Git command matching `words` as Node's own time limit does,
 * with no abort, but let the kill have no effect and shorten the wait for the
 * exit. However fast Git finishes, its exit is held back until that wait ends.
 * Returns the Git commands started after that.
 */
function stickWhenStarted(t: TestContext, words: string | RegExp, nth = 1): { later: string[]; closed: () => Promise<unknown> } {
  let stuck: ChildProcess | undefined;
  let seen = 0;
  const later: string[] = [];
  let held: Array<() => void> | undefined = [];
  const release = () => { const events = held ?? []; held = undefined; for (const emit of events) emit(); };
  const prototype = ChildProcess.prototype as unknown as { spawn(options: { args?: string[] }): unknown };
  const spawn = prototype.spawn, kill = ChildProcess.prototype.kill, timeout = globalThis.setTimeout;
  t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal?: NodeJS.Signals) {
    return this === stuck ? true : kill.call(this, signal);
  });
  t.mock.method(globalThis, "setTimeout", ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    stuck !== undefined && ms === 60_000 && run.toString().includes("killedChildUnconfirmed")
      ? timeout(() => { run(...args); setImmediate(release); }, 0)
      : timeout(run, ms, ...args)) as typeof setTimeout);
  let closed: Promise<unknown> = Promise.resolve();
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: { args?: string[] }) {
    const command = (options.args ?? []).join(" ");
    if (stuck !== undefined) later.push(command);
    const result = spawn.call(this, options);
    if (stuck === undefined && (typeof words === "string" ? command.includes(words) : words.test(command)) && ++seen === nth) {
      stuck = this;
      const emit = this.emit.bind(this) as (event: string, ...args: unknown[]) => boolean;
      this.emit = ((event: string, ...args: unknown[]) => {
        if (held === undefined || (event !== "exit" && event !== "close")) return emit(event, ...args);
        held.push(() => emit(event, ...args));
        return true;
      }) as typeof this.emit;
      closed = new Promise((resolve) => this.once("close", resolve));
      queueMicrotask(() => this.kill("SIGTERM"));
    }
    return result;
  });
  return { later, closed: () => closed };
}

type Captured = Awaited<ReturnType<typeof captureWaveBase>>;
const unconfirmed: Array<{ name: string; words: string; nth?: number; run: (base: Captured, source: string, artifacts: string) => Promise<unknown> }> = [
  { name: "a stuck repository probe is not asked again", words: "rev-parse --show-toplevel", run: (_, source) => discoverWaveSource(source) },
  { name: "worktree creation keeps the worktree", words: "worktree add", run: (base) => createWorkerWorktree(base, "task-0") },
  { name: "a ref lookup is not an absent ref", words: "rev-parse --verify refs/pi-review-gate/waves", run: (base) => pinCommit(base, base.baseCommit, { type: "integration" }) },
  { name: "a stuck ref creation is not looked up again", words: "update-ref", run: (base) => pinCommit(base, base.baseCommit, { type: "integration" }) },
  { name: "a landing plan does not continue without HEAD", words: "rev-parse HEAD", run: async (base, source) => {
    await pinCommit(base, base.baseCommit, { type: "integration" });
    return planWaveLanding(base, base.baseCommit, source);
  } },
  { name: "a capture does not retry its line-ending recheck", words: "config --get-regexp", nth: 2, run: (_, source, artifacts) => capture(source, artifacts) },
  { name: "an index command killed for its time limit is bounded", words: "read-tree", run: (_, source, artifacts) => capture(source, artifacts) },
  { name: "a capture keeps the index of a stuck verification", words: "write-tree", nth: 2, run: (_, source, artifacts) => capture(source, artifacts) },
  { name: "a worktree whose status is unknown is not removed", words: "status --porcelain", run: async (base) => {
    const { worktreeRoot } = await createWorkerWorktree(base, "task-0");
    return removeWorktree(worktreeRoot, base.repositoryPath);
  } },
];

for (const { name, words, nth, run } of unconfirmed) {
  test(`#1306 unconfirmed wave Git child: ${name}`, async (t) => {
    const { source, artifacts } = await fixture(t);
    const base = await capture(source, artifacts);
    const { later, closed } = stickWhenStarted(t, words, nth);
    const error = await run(base, source, artifacts).then(() => assert.fail("an unconfirmed exit cannot succeed"), (reason: unknown) => reason);
    assert.ok(isCleanupUnconfirmed(error), String(error));
    assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
    if (/worktree add|status/.test(words)) await access(join(base.waveRoot, "workers", "task-0"));
    if (/config|-tree/.test(words)) {
      const kept = (await readdir(artifacts)).find((name) => join(artifacts, name) !== base.waveRoot);
      assert.ok(kept, "the capture folder Git may still use is kept");
      if (words === "write-tree") {
        const files = await readdir(join(artifacts, kept), { recursive: true });
        assert.ok(files.some((file) => file.endsWith(".wave-verify-index.tmp")), files.join("\n"));
      }
    }
    await closed();
  });
}

test("#1306 unconfirmed wave Git child: cleaning up a failed worktree creation stops at once", async (t) => {
  const { source, artifacts } = await fixture(t);
  const base = await capture(source, artifacts);
  const abort = new AbortController();
  abortWhenStarted(t, "worktree add", abort);
  const { later, closed } = stickWhenStarted(t, "worktree remove");
  const error = await createWorkerWorktree(base, "task-0", abort.signal).then(() => assert.fail("an interrupted creation cannot succeed"), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

test("#1306 unconfirmed wave Git child: a landing stopped before it changed anything is not reported as rolled back", async (t) => {
  const { source, artifacts } = await fixture(t);
  const base = await capture(source, artifacts);
  const { worktreeRoot } = await createWorkerWorktree(base, "task-0");
  await writeFile(join(worktreeRoot, "added.txt"), "added\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.invalid", ...args], { cwd: worktreeRoot, encoding: "utf8" }).trim();
  git("add", ".");
  git("commit", "-qm", "added");
  const commit = git("rev-parse", "HEAD");
  await pinCommit(base, commit, { type: "integration" });
  const plan = await planWaveLanding(base, commit, source);
  const before = await readdir(source);
  const { later, closed } = stickWhenStarted(t, "config --get-regexp");
  const error = await executeWaveLanding(plan, base).then((result) => assert.fail(`landing settled as ${result.status}`), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  assert.deepEqual(await readdir(source), before, "nothing landed and no staged file is left");
  await closed();
});

for (const saveFails of [false, true]) {
  test(`#1306 unconfirmed wave Git child: a stuck final pin is recorded${saveFails ? " even when the result cannot be saved" : " for a later interrupt"}`, async (t) => {
    const { source, artifacts } = await fixture(t);
    const agent = (script: string) => ["-e", `process.stdin.resume().on('end', () => { ${script} })`];
    const config = normalizeConfig({
      enabled: true, youShouldKnow: { enabled: false },
      review: { primaryEnabled: true, subtaskEnabled: true, primaryReviewers: [], subtaskReviewers: [{ source: "external", id: "pass" }] },
      externalAgents: {
        write: { adapter: "run-as-binary", command: process.execPath, execution: {
          protocol: "pi-review-executor-jsonl-v1", args: agent("require('fs').writeFileSync('added.txt', 'added'); console.log(JSON.stringify({ type: 'session', sessionId: 's' })); console.log(JSON.stringify({ type: 'assistant', text: 'Added.' }))"),
        } },
        pass: { adapter: "generic-cli", command: process.execPath, review: {
          args: agent("console.log(JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }))"),
        } },
      },
      execution: {
        workerResources: { default: { selection: { source: "external", id: "write" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
      },
    });
    const { closed } = stickWhenStarted(t, / refs\/\S+\/workers\//);
    const result = await executeWave({
      cwd: source, artifactDir: artifacts, maxWorkers: 1, config,
      tasks: [{ title: "adds", instructions: "add a file", acceptanceCriteria: [] }],
      onProgress: ({ taskStatuses, waveRoot }) => {
        // A directory where the result file belongs makes saving it fail.
        if (saveFails && waveRoot) for (const { taskId } of taskStatuses ?? []) {
          mkdirSync(join(waveRoot, "artifacts", taskId, "result.json"), { recursive: true });
        }
      },
    });
    const task = result.taskResults[0]!;
    assert.match(task.error ?? "", /cleanup_unconfirmed/, JSON.stringify(task));
    assert.equal(task.cleanupUnconfirmed, true);
    const operation = JSON.parse(await readFile(join(result.waveRoot, "artifacts", task.taskId, "operation.json"), "utf8")) as { incidents: Array<{ cleanupUnconfirmed?: string; resolvedAt?: string }> };
    assert.ok(operation.incidents.some((incident) => incident.cleanupUnconfirmed && !incident.resolvedAt), "the operation record tells a restarted session");
    await closed();
  });
}

/** A landed one-task wave whose task can be continued; each turn adds a file. */
async function landedWave(t: TestContext) {
  const { source: cwd, artifacts: artifactDir } = await fixture(t);
  const script = "const fs = require('fs'); process.stdin.resume().on('end', () => { fs.writeFileSync('added-' + require('crypto').randomUUID() + '.txt', 'added'); console.log(JSON.stringify({ type: 'session', sessionId: 's' })); console.log(JSON.stringify({ type: 'assistant', text: 'Added.' })) })";
  const config = normalizeConfig({
    enabled: false,
    externalAgents: { write: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", script] } } },
    execution: {
      workerResources: { default: { selection: { source: "external", id: "write" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  });
  const wave = await executeWave({ cwd, artifactDir, maxWorkers: 1, config, tasks: [{ title: "adds", instructions: "add a file", acceptanceCriteria: [] }] });
  assert.equal(wave.landing?.status, "landed");
  const record = () => readOperationRecord(wave.taskResults[0]!.operationRecord!);
  const next = async (instructionId: string, signal?: AbortSignal, inPlace?: boolean) => continueOperation({
    bundle: createReattachmentBundle(await record(), wave.waveRoot), instructions: "add another file", instructionId, config, signal, inPlace,
  });
  return { cwd, wave, record, next };
}

test("#1306 unconfirmed wave Git child: an interrupted reset of a recreated worktree is not a clean stop", async (t) => {
  const { next } = await landedWave(t);
  const abort = new AbortController();
  // Landing removed the worktree, so the continuation has to recreate it.
  abortWhenStarted(t, "reset --hard", abort);
  const { later, closed } = stickWhenStarted(t, "reset --hard");
  const error = await next("interrupted", abort.signal).then(() => assert.fail("an interrupted continuation cannot succeed"), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

const landedFiles = async (cwd: string) => (await readdir(cwd)).filter((name) => name.startsWith("added-")).sort();

for (const interrupted of ["add", "reset", "locked add"] as const) {
  test(`#1332 a continuation after an interrupted ${interrupted} of its worktree keeps the files landed earlier`, async (t) => {
    const { cwd, wave, record, next } = await landedWave(t);
    const [first] = await landedFiles(cwd);
    const abort = new AbortController();
    abortWhenStarted(t, interrupted === "add" ? "worktree add" : "reset --hard", abort);
    await assert.rejects(next("interrupted", abort.signal));
    const left = await record();
    assert.ok(left.incompleteWorktree, "the unfinished recreation is recorded");
    if (interrupted === "locked add") {
      // What a killed `git worktree add` leaves: no .git file and a locked registration.
      const admin = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: left.worktreeRoot, encoding: "utf8" }).trim();
      await writeFile(join(admin, "locked"), "initializing\n");
      await rm(join(left.worktreeRoot, ".git"));
    } else if (interrupted === "reset") {
      const task = { taskId: left.taskId, waveRoot: wave.waveRoot } as Parameters<typeof identifyWorkBeyondCheckpoint>[0];
      assert.deepEqual(await identifyWorkBeyondCheckpoint(task, left, left.checkpoint!), { kind: "none" }, "a force-merge does not take the folder for retained work");
    }
    const landing = (await next("again")).landing;
    assert.equal(landing?.status, "landed");
    const files = await landedFiles(cwd);
    assert.equal(files.length, 2, files.join());
    assert.ok(files.includes(first!), "the file from the first landing is still there");
    assert.equal((await record()).incompleteWorktree, undefined);
  });
}

/** What a person deletes once no Git process uses the unfinished worktree. */
const gitMarker = (record: { artifactDir: string }) => join(record.artifactDir, "worktree-git-running.txt");

test("#1332 a worktree that Git may still be adding is refused until its marker is deleted", async (t) => {
  const { cwd, wave, record, next } = await landedWave(t);
  const { later, closed } = stickWhenStarted(t, "worktree add");
  const error = await next("stuck").then(() => assert.fail("an unconfirmed exit cannot succeed"), (reason: unknown) => reason);
  assert.ok(isCleanupUnconfirmed(error), String(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
  const left = await record();
  const { worktreeRoot } = left;
  await access(worktreeRoot);
  const inspection = await inspectOperation(createReattachmentBundle(await record(), wave.waveRoot));
  assert.deepEqual(inspection.safeActions, ["inspect"], "an inspection does not offer what a continuation refuses");
  await assert.rejects(next("refused"), (reason: Error) => reason.message.includes(worktreeRoot) && reason.message.includes(gitMarker(left)) && /may still be running/.test(reason.message));
  await access(worktreeRoot);
  await rm(gitMarker(left));
  assert.equal((await next("again")).landing?.status, "landed");
  assert.equal((await landedFiles(cwd)).length, 2);
});

test("#1332 a stuck cleanup of an unfinished worktree still refuses the next continuation", async (t) => {
  const { cwd, wave, record, next } = await landedWave(t);
  const abort = new AbortController();
  abortWhenStarted(t, "reset --hard", abort);
  await assert.rejects(next("interrupted", abort.signal));
  const { later, closed } = stickWhenStarted(t, "worktree prune");
  await assert.rejects(next("stuck"), (error: unknown) => isCleanupUnconfirmed(error));
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
  const inspection = await inspectOperation(createReattachmentBundle(await record(), wave.waveRoot));
  assert.deepEqual(inspection.safeActions, ["inspect"]);
  await assert.rejects(access((await record()).worktreeRoot), { code: "ENOENT" }, "the refusal does not depend on the folder");
  await assert.rejects(next("refused"), /may still be running/);
  await rm(gitMarker(await record()));
  assert.equal((await next("again")).landing?.status, "landed");
  assert.equal((await landedFiles(cwd)).length, 2);
});

test("#1332 a host stop before Git's exit was known refuses the folder until the marker is deleted", async (t) => {
  const { cwd, wave, record, next } = await landedWave(t);
  const abort = new AbortController();
  abortWhenStarted(t, "reset --hard", abort);
  await assert.rejects(next("interrupted", abort.signal));
  const stopped = await record();
  await assert.rejects(access(gitMarker(stopped)), { code: "ENOENT" }, "a known exit removes the marker");
  // A stop, or a failed removal, leaves the marker that was saved before Git started.
  await writeFile(gitMarker(stopped), "");
  const inspection = await inspectOperation(createReattachmentBundle(await record(), wave.waveRoot));
  assert.deepEqual(inspection.safeActions, ["inspect"]);
  const { recovery } = await buildOperationDiagnostics(await record(), wave.waveRoot);
  assert.deepEqual(recovery.safeActions, ["inspect"], "diagnostics agree with the inspection");
  const blocked = (actions: Array<{ action: string; reason: string }>) => actions.find(({ action }) => action === "continue")?.reason;
  assert.match(blocked(recovery.blockedActions) ?? "", /may still be running/);
  assert.equal(blocked(recovery.blockedActions), blocked(inspection.blockedActions));
  await assert.rejects(next("refused"), /may still be running/);
  await access(stopped.worktreeRoot);
  await rm(gitMarker(stopped));
  assert.equal((await next("again")).landing?.status, "landed");
  assert.equal((await landedFiles(cwd)).length, 2);
});

test("#1349 an unfinished worktree is neither continued in place nor turned into a checkpoint", async (t) => {
  const { cwd, wave, record, next } = await landedWave(t);
  const abort = new AbortController();
  abortWhenStarted(t, "reset --hard", abort);
  await assert.rejects(next("interrupted", abort.signal));
  await assert.rejects(next("in place", undefined, true), /never finished/);
  const abandoned = await record();
  const checkpoint = structuredClone(abandoned.checkpoint);
  abandoned.state = "running";
  await writeOperationRecord(abandoned);
  const reconciled = await reconcileAbandonedOperation(abandoned, wave.waveRoot);
  assert.equal(reconciled.state, "paused_recoverable");
  assert.deepEqual(reconciled.checkpoint, checkpoint, "the files missing from the folder are not recorded as deleted");
  assert.match(reconciled.incidents.at(-1)!.message, /missing or unfinished/);
  assert.equal((await next("again")).landing?.status, "landed");
  assert.equal((await landedFiles(cwd)).length, 2);
});

/** Run `action` when the `nth` task worktree removal starts; what it returns replaces the folder given to Git. */
function whenRemovalStarts(t: TestContext, nth: number, action: (folder: string) => string | void): () => void {
  let seen = 0;
  const prototype = ChildProcess.prototype as unknown as { spawn(options: { args?: string[] }): unknown };
  const spawn = prototype.spawn;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: { args?: string[] }) {
    const args = options.args ?? [];
    if (args.includes("worktree") && args.includes("remove") && /[\\/]workers[\\/]/.test(args.at(-1)!) && ++seen === nth) {
      options.args = [...args.slice(0, -1), action(args.at(-1)!) ?? args.at(-1)!];
    }
    return spawn.call(this, options);
  });
  return () => assert.ok(seen >= nth, "the removal ran");
}

/** Make a removal fail after it has deleted some of the folder, as a killed Git or a busy Windows folder does. */
const failRemovalPartway = (t: TestContext, nth: number, isDeleted: (name: string) => boolean) => whenRemovalStarts(t, nth, (folder) => {
  for (const name of readdirSync(folder)) if (isDeleted(name)) rmSync(join(folder, name), { recursive: true });
  return join(folder, "missing");
});

for (const after of ["wave", "continuation"] as const) {
  for (const [left, isDeleted] of [
    ["without a landed file", (name: string) => name.startsWith("added-")],
    ["empty", () => true],
  ] as const) {
    test(`#1349 a worktree left ${left} by a failed removal after a ${after} is recreated by the next one`, async (t) => {
      const removalRan = failRemovalPartway(t, after === "wave" ? 1 : 2, isDeleted);
      const { cwd, record, next } = await landedWave(t);
      if (after === "continuation") assert.equal((await next("second")).landing?.status, "landed");
      removalRan();
      const earlier = await landedFiles(cwd);
      await access((await record()).worktreeRoot);
      assert.equal((await next("again")).landing?.status, "landed");
      const files = await landedFiles(cwd);
      assert.equal(files.length, earlier.length + 1, files.join());
      for (const file of earlier) assert.ok(files.includes(file), `${file} landed earlier and is still there`);
      assert.equal((await record()).incompleteWorktree, undefined);
    });
  }

  test(`#1349 a worktree that Git may still be removing after a ${after} is refused until its marker is deleted`, async (t) => {
    const { closed } = stickWhenStarted(t, /worktree remove \S*[\\/]workers[\\/]/, after === "wave" ? 1 : 2);
    const { cwd, wave, record, next } = await landedWave(t);
    if (after === "continuation") assert.match((await next("second")).worktreeWarning ?? "", /may still be running/);
    await closed();
    const inspection = await inspectOperation(createReattachmentBundle(await record(), wave.waveRoot));
    assert.deepEqual(inspection.safeActions, ["inspect"]);
    await assert.rejects(next("refused"), /may still be running/);
    const earlier = (await landedFiles(cwd)).length;
    await rm(gitMarker(await record()));
    assert.equal((await next("again")).landing?.status, "landed");
    assert.equal((await landedFiles(cwd)).length, earlier + 1);
  });
}

test("#1349 a finished removal leaves no marker and keeps the task's returned bundle current", async (t) => {
  const { wave, record } = await landedWave(t);
  const left = await record();
  await assert.rejects(access(left.worktreeRoot), { code: "ENOENT" });
  await assert.rejects(access(gitMarker(left)), { code: "ENOENT" });
  assert.equal(left.incompleteWorktree, undefined);
  assert.equal(wave.taskResults[0]!.bundle!.expectedRevision, left.revision);
});

test("#1349 a worktree that Git refused to remove keeps the file that made it refuse", async (t) => {
  const removalRan = whenRemovalStarts(t, 1, (folder) => writeFileSync(join(folder, "added-late.txt"), "late"));
  const { cwd, record, next } = await landedWave(t);
  removalRan();
  const left = await record();
  await access(join(left.worktreeRoot, "added-late.txt"));
  assert.equal(left.incompleteWorktree, undefined, "a folder that lost nothing is used as it is");
  await assert.rejects(access(gitMarker(left)), { code: "ENOENT" });
  assert.equal((await next("again")).landing?.status, "landed");
  assert.ok((await landedFiles(cwd)).includes("added-late.txt"));
});

test("#1349 a task record saved while its worktree is removed is not overwritten", async (t) => {
  const removalRan = whenRemovalStarts(t, 1, (folder) => {
    // A save that was stuck until now, such as an executor whose stop was never confirmed.
    const path = join(folder, "..", "..", "artifacts", basename(folder), "operation.json");
    const saved = JSON.parse(readFileSync(path, "utf8")) as { revision: number; state: string };
    writeFileSync(path, JSON.stringify({ ...saved, revision: saved.revision + 2, state: "failed_critical" }));
  });
  const { wave, record } = await landedWave(t);
  removalRan();
  const left = await record();
  assert.equal(left.state, "failed_critical");
  assert.equal(left.revision, wave.taskResults[0]!.bundle!.expectedRevision + 2);
});

test("#1349 a wave settles beside a stuck save of its task record and keeps the unconfirmed executor stop", async (t) => {
  const { source: cwd, artifacts: artifactDir } = await fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let recordPath: string | undefined;
  t.after(() => { release(); setDurableWriteFaultInjectionForTesting(undefined); });
  setDurableWriteFaultInjectionForTesting(async (stage, path) => {
    if (recordPath !== undefined || stage !== "after_rename" || basename(path) !== "operation.json") return;
    const saved = JSON.parse(readFileSync(path, "utf8")) as { owner?: { childExitedAt?: string } };
    if (saved.owner?.childExitedAt === undefined) return;
    recordPath = path;
    await gate;
  });
  // The executor changes nothing, so its worktree is clean and is removed.
  const script = "process.stdin.resume().on('end', () => { console.log(JSON.stringify({ type: 'session', sessionId: 's' })); console.log(JSON.stringify({ type: 'assistant', text: 'Done.' })) })";
  const config = normalizeConfig({
    enabled: false,
    externalAgents: { idle: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", script] } } },
    execution: {
      workerResources: { default: { selection: { source: "external", id: "idle" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  });
  const running = executeWave({ cwd, artifactDir, maxWorkers: 1, config, tasks: [{ title: "idle", instructions: "change nothing", acceptanceCriteria: [] }] });
  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    running.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 45_000); }),
  ]);
  clearTimeout(timer);
  release();
  const result = await running;
  assert.ok(recordPath, "the save after the executor's exit was held");
  assert.equal(settled, true, "the wave waited for the stuck save");
  await assert.rejects(access(join(result.waveRoot, "workers", result.taskResults[0]!.taskId)), { code: "ENOENT" }, "the clean worktree was removed");
  let record = await readOperationRecord(recordPath);
  for (let i = 0; i < 100 && record.state !== "failed_critical"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    record = await readOperationRecord(recordPath);
  }
  assert.equal(record.state, "failed_critical");
  assert.ok(record.incidents.some(({ stage, resolvedAt }) => stage === "executor_shutdown" && !resolvedAt));
});

test("a continuation holds the source lease until its landing has finished", async (t) => {
  const { cwd, next } = await landedWave(t);
  const landing = require("../src/execution/wave-landing") as typeof import("../src/execution/wave-landing");
  const land = landing.executeWaveLanding;
  let leased: boolean | undefined;
  t.mock.method(landing, "executeWaveLanding", async (...args: Parameters<typeof land>) => {
    let free = false;
    const other = sourceMutationCoordinator.acquire(cwd).then((release) => { free = true; release(); });
    for (let i = 0; i < 5; i++) await turn();
    leased = !free;
    void other;
    return land(...args);
  });
  assert.equal((await next("landing")).landing?.status, "landed");
  assert.equal(leased, true, "other work could enter the source folder during the landing");
});

test("#1306 a continuation that later succeeds does not mark a possibly live Git child as recovered", async (t) => {
  const { record, next } = await landedWave(t);
  const landing = require("../src/execution/wave-landing") as typeof import("../src/execution/wave-landing");
  const plan = t.mock.method(landing, "planWaveLanding", async () => { throw killedChildUnconfirmed("exit"); });
  await assert.rejects(next("stuck"), isCleanupUnconfirmed);
  assert.equal(plan.mock.callCount(), 1, "a possibly live Git child is not retried");
  plan.mock.restore();
  assert.equal((await next("later")).landing?.status, "landed");
  const stuck = (await record()).incidents.filter((incident) => incident.cleanupUnconfirmed);
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0]!.resolvedAt, undefined, "a later success proves nothing about the earlier child");
});

test("#1306 a finished wave keeps its outcome and warns when its worktree cleanup is unconfirmed", async (t) => {
  const { source, artifacts } = await fixture(t);
  const config = normalizeConfig({
    externalAgents: { fail: {
      adapter: "run-as-binary", command: process.execPath,
      execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", "process.stdin.resume().on('end', () => process.exit(1))"] },
    } },
    execution: {
      workerResources: { default: { selection: { source: "external", id: "fail" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  });
  // Only the final cleanup asks for a worktree's status in exactly this form.
  const { later, closed } = stickWhenStarted(t, "status --porcelain=v1 --untracked-files=all --ignored");
  const result = await executeWave({
    cwd: source, artifactDir: artifacts, maxWorkers: 1, config,
    tasks: [{ title: "fails", instructions: "noop", acceptanceCriteria: [] }],
  });
  assert.equal(result.integration?.status, "worker_failure");
  assert.equal(result.infrastructureWarnings?.length, 1);
  assert.match(result.infrastructureWarnings[0]!, /^WARNING: Worktree cleanup stopped .*cleanup_unconfirmed/);
  assert.deepEqual(later, [], "no Git command starts beside a child that may still be live");
  await closed();
});

/** A started child that never exits by itself. */
class StuckChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kills: unknown[] = [];
  kill(signal?: unknown): boolean { this.kills.push(signal); return true; }
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("#1306 a stopped writing child is not killed twice and reports cleanup_unconfirmed at the bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new StuckChild();
  let reject!: (error: Error) => void;
  const running = Object.assign(new Promise<string>((_, fail) => { reject = fail; }), { child }) as unknown as PromiseWithChild<string>;
  let error: unknown;
  const settled = settleWritingChild(running).catch((reason: unknown) => { error = reason; });
  // What an aborted execFile does: signal the child, then reject at once.
  child.kill("SIGTERM");
  reject(new DOMException("aborted", "AbortError"));
  await turn();
  assert.deepEqual(child.kills, ["SIGTERM"], "Git may still be removing its own lock files");
  t.mock.timers.tick(59_999);
  await turn();
  assert.equal(error, undefined, "an abort alone proves no exit");
  t.mock.timers.tick(1);
  await settled;
  assert.ok(isCleanupUnconfirmed(error), String(error));
});

test("#1306 an aborted blob read waits for its child to close, within a bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const closes of [true, false]) {
    const child = new StuckChild();
    const aborted = new DOMException("aborted", "AbortError");
    let error: unknown;
    const settled = gitCatFileBlob("/tmp", "blob", undefined, () => child as unknown as ChildProcessByStdio<Writable, Readable, Readable>)
      .catch((reason: unknown) => { error = reason; });
    // What an aborted spawn does: signal the child, then report the abort.
    child.kill("SIGTERM");
    child.emit("error", aborted);
    await turn();
    assert.equal(error, undefined, "the abort report alone proves no close");
    if (closes) child.emit("close", null, "SIGTERM");
    else t.mock.timers.tick(60_000);
    await settled;
    if (closes) assert.equal(error, aborted);
    else assert.ok(isCleanupUnconfirmed(error), String(error));
  }
});
