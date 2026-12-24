/**
 * #1202: the wait after killing a review capture's Git child is bounded.
 *
 * Helper tests script the child and drive mock timers to the exact bound. The
 * acquisition tests use a real hung `git` (a POSIX wrapper that `exec`s, so the
 * recorded pid IS the owned child) whose kill is swallowed, which is what a
 * child stuck in uninterruptible I/O looks like from here.
 */
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess, type ChildProcessByStdio, type PromiseWithChild } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { settleReadOnlyChild } from "../src/capture";
import { GitCheckpointError } from "../src/checkpoint/errors";
import { normalizeConfig } from "../src/config";
import { createInPlaceBaseline } from "../src/execution/inplace/basis";
import { buildCandidateReviewPatch, collectGitDiffBounded } from "../src/execution/wave-commits";
import { ReviewEvidenceCaptureFailure, acquireReviewWorkspaceSnapshot } from "../src/review-evidence";
import { hangGit } from "./helpers/stuck-git";

const BOUND = 60_000;

/** A scripted child that records its kills and never settles by itself. */
class ScriptedChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly kills: string[] = [];
  onKill?: () => void;
  kill(signal: string): boolean { this.kills.push(signal); this.killed = true; this.onKill?.(); return true; }
  exit(): void { this.signalCode = "SIGKILL"; this.emit("exit", null, "SIGKILL"); }
  close(): void { this.emit("close", null, "SIGKILL"); }
}

/** Observe a promise without waiting for it. */
function observe(promise: Promise<unknown>): { outcome: () => Promise<{ error?: unknown; value?: unknown } | undefined> } {
  let settled: { error?: unknown; value?: unknown } | undefined;
  promise.then((value) => { settled = { value }; }, (error: unknown) => { settled = { error }; });
  return { outcome: async () => { await new Promise((resolve) => setImmediate(resolve)); return settled; } };
}

function assertUnconfirmed(error: unknown): void {
  assert.ok(error instanceof GitCheckpointError, String(error));
  assert.equal(error.reason, "cleanup_unconfirmed");
  assert.match(error.message, /^cleanup_unconfirmed: /);
  assert.equal(error instanceof ReviewEvidenceCaptureFailure, false, "uncertain cleanup is never fallback-eligible");
}

async function assertUnconfirmedExactlyAtBound(t: TestContext, seen: ReturnType<typeof observe>): Promise<void> {
  t.mock.timers.tick(BOUND - 1);
  assert.equal(await seen.outcome(), undefined, "still waiting just before the bound");
  t.mock.timers.tick(1);
  assertUnconfirmed((await seen.outcome())?.error);
}

/** What `promisify(execFile)` returns, with a scripted child. */
function runningChild(child: ScriptedChild): { running: PromiseWithChild<string>; reject: (error: Error) => void } {
  let reject!: (error: Error) => void;
  const running = new Promise<string>((_, fail) => { reject = fail; });
  return { running: Object.assign(running, { child: child as unknown as ChildProcess }), reject };
}

test("settleReadOnlyChild reports cleanup_unconfirmed at the bound when a killed child never exits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild();
  const { running, reject } = runningChild(child);
  const seen = observe(settleReadOnlyChild(running));
  reject(new DOMException("aborted", "AbortError"));
  assert.equal(await seen.outcome(), undefined, "an abort alone proves no exit");
  assert.deepEqual(child.kills, ["SIGKILL"]);
  await assertUnconfirmedExactlyAtBound(t, seen);
});

test("settleReadOnlyChild keeps the original interruption once the child exits, without waiting out the bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild();
  const { running, reject } = runningChild(child);
  const seen = observe(settleReadOnlyChild(running));
  const interruption = new DOMException("aborted", "AbortError");
  reject(interruption);
  assert.equal(await seen.outcome(), undefined);
  child.exit();
  assert.equal((await seen.outcome())?.error, interruption);
  t.mock.timers.tick(BOUND);
  assert.equal((await seen.outcome())?.error, interruption);
  assert.equal(child.kill, ScriptedChild.prototype.kill, "a settled child's kill is no longer tracked");
});

test("settleReadOnlyChild bounds execFile's own kill, which stays pending until the child closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild();
  const seen = observe(settleReadOnlyChild(runningChild(child).running));
  t.mock.timers.tick(BOUND * 2);
  assert.equal(await seen.outcome(), undefined, "a running child that was not killed is not bounded here");
  // The child may close its pipes and then hang while exiting, so the kill sent
  // by execFile's timeout or output limit is the only thing left to observe.
  child.stdout.emit("close");
  t.mock.timers.tick(BOUND * 2);
  assert.equal(await seen.outcome(), undefined);
  child.kill("SIGTERM");
  assert.deepEqual(child.kills, ["SIGTERM"], "the original kill is still sent");
  await assertUnconfirmedExactlyAtBound(t, seen);
});

function scriptedDiff(child: ScriptedChild, signal?: AbortSignal): ReturnType<typeof observe> {
  return observe(collectGitDiffBounded(["diff", "base", "candidate"], "/tmp", 10_000,
    () => child as unknown as ChildProcessByStdio<null, Readable, Readable>, signal));
}

test("collectGitDiffBounded reports cleanup_unconfirmed at the bound when a cancelled diff never closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild(), abort = new AbortController();
  const seen = scriptedDiff(child, abort.signal);
  abort.abort(new Error("user cancelled"));
  assert.deepEqual(child.kills, ["SIGKILL"]);
  // The exit alone is not enough: output is complete only at close.
  child.exit();
  await assertUnconfirmedExactlyAtBound(t, seen);
  child.close();
  assertUnconfirmed((await seen.outcome())?.error);
});

test("collectGitDiffBounded keeps the original cancellation once a killed diff closes, without waiting out the bound", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild(), abort = new AbortController();
  const seen = scriptedDiff(child, abort.signal);
  const reason = new Error("user cancelled");
  abort.abort(reason);
  assert.equal(await seen.outcome(), undefined);
  child.exit();
  child.close();
  assert.equal((await seen.outcome())?.error, reason);
  t.mock.timers.tick(BOUND * 2);
  assert.equal((await seen.outcome())?.error, reason);
  assert.deepEqual(child.kills, ["SIGKILL"], "a settled diff is not killed again by its own time limit");
});

test("collectGitDiffBounded bounds its own time limit and keeps the ordinary failure when the diff closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stuck = new ScriptedChild(), closing = new ScriptedChild();
  const seen = scriptedDiff(stuck), ordinary = scriptedDiff(closing);
  t.mock.timers.tick(29_999);
  assert.deepEqual([stuck.kills, closing.kills], [[], []]);
  t.mock.timers.tick(1);
  assert.deepEqual([stuck.kills, closing.kills], [["SIGKILL"], ["SIGKILL"]]);
  closing.close();
  assert.match(String((await ordinary.outcome())?.error), /exited with code null signal SIGKILL/);
  await assertUnconfirmedExactlyAtBound(t, seen);
});

test("collectGitDiffBounded treats a failed kill as unconfirmed cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new ScriptedChild(), abort = new AbortController();
  child.onKill = () => { child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })); };
  const seen = scriptedDiff(child, abort.signal);
  abort.abort(new Error("user cancelled"));
  assertUnconfirmed((await seen.outcome())?.error);
});

// ── Real acquisitions around a hung Git child ────────────────────────────────

const posixOnly = { skip: process.platform === "win32", timeout: 30_000 };
const config = normalizeConfig({ reviewCaptureTimeoutMs: 1_000 });

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.invalid", ...args], { cwd: root, encoding: "utf8" }).trim();
}

interface Repository { base: string; root: string; parent: string; candidate: string }

/** A repository with a gitlink and a two-commit history. */
async function repository(t: TestContext): Promise<Repository> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "prg-git-settlement-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "workspace"), nested = join(root, "nested");
  await mkdir(nested, { recursive: true });
  for (const dir of [nested, root]) {
    git(dir, "init", "-q");
    await writeFile(join(dir, "base.txt"), "base\n");
    git(dir, "-c", "advice.addEmbeddedRepo=false", "add", ".");
    git(dir, "commit", "-q", "-m", "base");
  }
  const parent = git(root, "rev-parse", "HEAD");
  await writeFile(join(root, "base.txt"), "changed\n");
  git(root, "commit", "-q", "-am", "candidate");
  return { base, root, parent, candidate: git(root, "rev-parse", "HEAD") };
}

const acquisitions: Array<{ name: string; word: string; acquire: (repo: Repository, signal?: AbortSignal) => Promise<unknown> }> = [
  { name: "workspace snapshot, prefix probe", word: "--show-prefix", acquire: ({ root }, signal) => acquireReviewWorkspaceSnapshot(root, config, signal) },
  { name: "workspace snapshot, file listing", word: "-co", acquire: ({ root }, signal) => acquireReviewWorkspaceSnapshot(root, config, signal) },
  { name: "workspace snapshot, gitlink index entry", word: "--stage", acquire: ({ root }, signal) => acquireReviewWorkspaceSnapshot(root, config, signal) },
  { name: "workspace snapshot, gitlink commit", word: "--show-toplevel", acquire: ({ root }, signal) => acquireReviewWorkspaceSnapshot(root, config, signal) },
  { name: "in-place baseline, repository probe", word: "--show-toplevel", acquire: ({ root }, signal) => createInPlaceBaseline(root, config, signal) },
  { name: "candidate patch, changed paths", word: "--name-only", acquire: ({ root, parent, candidate }, signal) =>
    buildCandidateReviewPatch(root, parent, candidate, 10_000, { timeoutMs: 1_000, signal }) },
  { name: "candidate patch, diff", word: "--binary", acquire: ({ root, parent, candidate }, signal) =>
    buildCandidateReviewPatch(root, parent, candidate, 10_000, { timeoutMs: 1_000, signal }) },
];

for (const { name, word, acquire } of acquisitions) {
  for (const interruption of ["timeout", "cancellation"] as const) {
    /** Acquire with the chosen child hung, cancelling once it is running. */
    const interrupted = async (repo: Repository, pids: () => Promise<number[]>, reason: Error): Promise<unknown> => {
      const abort = new AbortController();
      const running = acquire(repo, interruption === "cancellation" ? abort.signal : undefined)
        .then(() => assert.fail("an interrupted acquisition cannot succeed"), (error: unknown) => error);
      if (interruption === "cancellation") {
        while ((await pids()).length === 0) await new Promise((resolve) => setImmediate(resolve));
        abort.abort(reason);
      }
      return running;
    };

    test(`${name}: ${interruption} with a stuck Git child is cleanup_unconfirmed, never fallback`, posixOnly, async (t) => {
      const repo = await repository(t);
      const { pids, bounds } = await hangGit(t, repo.base, word, true);
      const error = await interrupted(repo, pids, new Error("user cancelled"));
      assert.equal((await pids()).length, 1, "the chosen Git command ran once and was not repeated");
      assertUnconfirmed(error);
      assert.deepEqual(bounds, [BOUND]);
    });

    test(`${name}: ${interruption} with a settled Git child keeps its original outcome`, posixOnly, async (t) => {
      const repo = await repository(t);
      const { pids } = await hangGit(t, repo.base, word, false);
      const reason = new Error("user cancelled");
      const error = await interrupted(repo, pids, reason);
      const [pid] = await pids();
      assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" }, "the child was reaped first");
      if (interruption === "cancellation") assert.equal(error, reason);
      else assert.ok(error instanceof ReviewEvidenceCaptureFailure, String(error));
    });
  }
}

// Here `execFile` itself kills Git, so no signal is aborted: the failure looks
// like an ordinary Git error, which these probes otherwise tolerate.
const patient = normalizeConfig({ reviewCaptureTimeoutMs: 20_000 });
for (const { name, word, acquire } of [
  { name: "workspace snapshot, prefix probe", word: "--show-prefix", acquire: (root: string) => acquireReviewWorkspaceSnapshot(root, patient) },
  { name: "workspace snapshot, gitlink commit", word: "--show-toplevel", acquire: (root: string) => acquireReviewWorkspaceSnapshot(root, patient) },
  { name: "in-place baseline, repository probe", word: "--show-toplevel", acquire: (root: string) => createInPlaceBaseline(root, patient) },
]) {
  test(`${name}: a stuck Git child killed for its output limit is cleanup_unconfirmed, never tolerated`, posixOnly, async (t) => {
    const repo = await repository(t);
    const { pids, bounds } = await hangGit(t, repo.base, word, true, true);
    assertUnconfirmed(await acquire(repo.root).then(() => assert.fail("a stuck probe cannot succeed"), (error: unknown) => error));
    assert.equal((await pids()).length, 1);
    assert.deepEqual(bounds, [BOUND]);
  });
}
