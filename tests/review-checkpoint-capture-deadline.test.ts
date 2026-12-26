/**
 * #1200: one deadline bounds a whole primary checkpoint capture.
 *
 * The tests use real captures. POSIX `git` wrappers hang one chosen production
 * child (the wrapper `exec`s, so the recorded pid IS the owned child), and
 * narrow file-system seams delay one real call past the deadline. Neither
 * replaces capture, publication, release or classification.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { armGitCheckpoint } from "../src/git-checkpoint";
import { ReviewCaptureTimeoutError, withReviewCaptureDeadline } from "../src/review-capture-deadline";
import {
  advanceParentGitReviewCheckpoint, advanceRawReviewCheckpoint, captureRawReviewCheckpointAfterGitLoss,
  captureReviewAfterCheckpoint, captureReviewCheckpoint, loadReviewCheckpoint, reviewCheckpointSessionDirectory,
  type ReviewCheckpointDescriptor, type ReviewCheckpointScope,
} from "../src/review-checkpoint";
import { isEligibleReviewCaptureFailure } from "../src/review-evidence";

const fsp = createRequire(__filename)("node:fs/promises") as typeof import("node:fs/promises");
const posixOnly = { skip: process.platform === "win32", timeout: 30_000 };
const BUDGET = 1_500;
/** For cases whose capture must reach its last step before the deadline. */
const LATE_BUDGET = 6_000;

interface Fixture { base: string; root: string; temp: string; scope: ReviewCheckpointScope }

function setEnv(t: TestContext, key: string, value: string): void {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}

async function fixture(t: TestContext, kind: "git" | "raw"): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "prg-capture-deadline-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "workspace"), agentDir = join(base, "agent"), temp = join(base, "tmp");
  for (const dir of [root, agentDir, temp]) await mkdir(dir);
  setEnv(t, "GIT_CEILING_DIRECTORIES", base);
  // Private scratch (ignore matcher, index probe) lands here, so leaks show.
  setEnv(t, "TMPDIR", temp);
  await writeFile(join(root, ".gitignore"), "ignored\n");
  await writeFile(join(root, "base.txt"), "base\n");
  if (kind === "git") initGit(root);
  return { base, root, temp, scope: { agentDir, sessionId: "capture-deadline" } };
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.invalid", ...args], { cwd: root, encoding: "utf8" });
}
function initGit(root: string): void {
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
}
const pins = (root: string): string => git(root, "for-each-ref", "--format=%(refname)", "refs/pi-review-gate").trim();
async function arms(root: string): Promise<string[]> {
  const entries = await readdir(join(root, ".git", "pi-review-gate"), { recursive: true }).catch(() => [] as string[]);
  return entries.filter((entry) => basename(entry).startsWith("arm-"));
}
async function generations(scope: ReviewCheckpointScope): Promise<string[]> {
  const entries = await readdir(reviewCheckpointSessionDirectory(scope), { recursive: true }).catch(() => [] as string[]);
  return entries.filter((entry) => /-[0-9a-f]{32}$/.test(entry));
}

/** Hang every `git` whose argv contains `word`; returns the hung pids. */
async function hangGit(t: TestContext, base: string, word: string): Promise<() => Promise<number[]>> {
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = await mkdtemp(join(base, "bin-")), log = join(bin, "pids");
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    `for arg in "$@"; do if [ "$arg" = '${word}' ]; then echo $$ >> '${log}'; exec sleep 25; fi; done`,
    `exec '${real}' "$@"`,
  ].join("\n"));
  await chmod(join(bin, "git"), 0o755);
  setEnv(t, "PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
  return async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
}
async function assertHungAndDead(pids: () => Promise<number[]>): Promise<void> {
  const seen = await pids();
  assert.ok(seen.length > 0, "the chosen Git child was reached");
  for (const pid of seen) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `child ${pid} outlived the capture`);
}
async function waitForHang(pids: () => Promise<number[]>): Promise<void> {
  const end = Date.now() + 10_000;
  while ((await pids()).length === 0) {
    assert.ok(Date.now() < end, "the chosen Git child never started");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
/** Block the event loop, so only a synchronous clock check can notice. */
function blockFor(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

type Outcome = { status: string; reason?: string; detail?: string; evidenceCaptureFailure?: unknown };
function assertTimedOut(result: Outcome, budget = BUDGET): void {
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.detail, `Review checkpoint capture timed out after ${budget} ms.`);
  assert.equal(isEligibleReviewCaptureFailure(result), true, "a settled timeout is an eligible acquisition failure");
}
function assertCancelled(result: Outcome): void {
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.reason, "aborted");
  assert.equal(isEligibleReviewCaptureFailure(result), false);
}

for (const argument of ["--show-toplevel", "--absolute-git-dir", "diff", "--exclude-standard"]) {
  test(`a Git capture hung at ${argument} times out with its children closed and nothing left behind`, posixOnly, async (t) => {
    const { base, root, scope } = await fixture(t, "git");
    const hung = await hangGit(t, base, argument);
    const result = await captureReviewCheckpoint(root, "slow", { scope, reviewCaptureTimeoutMs: BUDGET });
    await assertHungAndDead(hung);
    assertTimedOut(result);
    assert.equal(pins(root), "");
    assert.deepEqual(await arms(root), []);
  });
}

test("a raw capture hung in ignore matching times out, removing its scratch and unpublished record", posixOnly, async (t) => {
  const { base, root, temp, scope } = await fixture(t, "raw");
  const hung = await hangGit(t, base, "check-ignore");
  const result = await captureReviewCheckpoint(root, "slow", { scope, reviewCaptureTimeoutMs: BUDGET });
  await assertHungAndDead(hung);
  assertTimedOut(result);
  assert.deepEqual(await readdir(temp), []);
  assert.deepEqual(await generations(scope), []);
});

test("slow raw enumeration stops at the deadline and reads nothing afterwards", { timeout: 30_000 }, async (t) => {
  const { root, scope } = await fixture(t, "raw");
  for (let i = 0; i < 40; i++) await mkdir(join(root, `d${i}`));
  const real = fsp.readdir;
  let walked = 0;
  t.mock.method(fsp, "readdir", (async (path: string, ...rest: unknown[]) => {
    if (String(path).startsWith(root)) { walked++; await new Promise((resolve) => setTimeout(resolve, 60)); }
    return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fsp.readdir);
  const result = await captureReviewCheckpoint(root, "slow", { scope, reviewCaptureTimeoutMs: 400 });
  assertTimedOut(result, 400);
  const stopped = walked;
  assert.ok(stopped < 40, `enumeration continued past the deadline (${stopped} directories)`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(walked, stopped, "no enumeration continues after the capture returned");
  assert.deepEqual(await generations(scope), []);
});

test("a raw deadline that passes synchronously after enumeration stops before the next content read", { timeout: 30_000 }, async (t) => {
  const { root, scope } = await fixture(t, "raw");
  await writeFile(join(root, "c.txt"), "c\n");
  const real = fsp.open;
  const opened: string[] = [];
  t.mock.method(fsp, "open", (async (path: string, ...rest: unknown[]) => {
    if (String(path).startsWith(root)) opened.push(basename(path));
    if (path === join(root, "base.txt")) blockFor(BUDGET);
    return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fsp.open);
  assertTimedOut(await captureReviewCheckpoint(root, "slow", { scope, reviewCaptureTimeoutMs: BUDGET }));
  assert.equal(opened.at(-1), "base.txt", "content after the expired read is never opened");
  assert.deepEqual(await generations(scope), []);
});

for (const kind of ["git", "raw"] as const) {
  test(`a ${kind} record published past the deadline is released, not returned`, { timeout: 30_000 }, async (t) => {
    const { root, scope } = await fixture(t, kind);
    const real = fsp.rename;
    let published = false;
    t.mock.method(fsp, "rename", (async (from: string, to: string) => {
      await real(from, to);
      if (basename(to) === "record.json") { published = existsSync(to); blockFor(LATE_BUDGET); }
    }) as typeof fsp.rename);
    const result = await captureReviewCheckpoint(root, "late", { scope, reviewCaptureTimeoutMs: LATE_BUDGET });
    assert.equal(published, true);
    assertTimedOut(result, LATE_BUDGET);
    if (kind === "git") { assert.equal(pins(root), ""); assert.deepEqual(await arms(root), []); }
    else assert.deepEqual(await generations(scope), []);
  });

  test(`a late ${kind} record that cannot be released is unconfirmed cleanup, never a timeout`, { timeout: 30_000 }, async (t) => {
    const { root, scope } = await fixture(t, kind);
    const real = fsp.rename;
    t.mock.method(fsp, "rename", (async (from: string, to: string) => {
      await real(from, to);
      if (basename(to) === "record.json") { await writeFile(to, "replaced"); blockFor(LATE_BUDGET); }
    }) as typeof fsp.rename);
    const result: Outcome = await captureReviewCheckpoint(root, "late", { scope, reviewCaptureTimeoutMs: LATE_BUDGET });
    assert.equal(result.reason, "cleanup_unconfirmed", JSON.stringify(result));
    assert.equal(isEligibleReviewCaptureFailure(result), false);
  });

  test(`cancelling a hung ${kind} capture stays aborted, with its child closed`, posixOnly, async (t) => {
    const { base, root, temp, scope } = await fixture(t, kind);
    const hung = await hangGit(t, base, kind === "git" ? "--exclude-standard" : "check-ignore");
    const controller = new AbortController();
    const pending = captureReviewCheckpoint(root, "cancel", { scope, signal: controller.signal, reviewCaptureTimeoutMs: 20_000 });
    await waitForHang(hung);
    controller.abort("escape");
    assertCancelled(await pending);
    await assertHungAndDead(hung);
    assert.deepEqual(await readdir(temp), []);
    assert.deepEqual(await generations(scope), []);
    if (kind === "git") { assert.equal(pins(root), ""); assert.deepEqual(await arms(root), []); }
  });

  test(`an ordinary ${kind} capture and after-capture finish inside the default deadline`, { timeout: 30_000 }, async (t) => {
    const { root, scope } = await fixture(t, kind);
    const before = await captureReviewCheckpoint(root, "before", { scope });
    assert.equal(before.status, "ok", JSON.stringify(before));
    if (before.status !== "ok") return;
    const after = await captureReviewAfterCheckpoint(root, "after", before.value, { scope, signal: new AbortController().signal });
    assert.equal(after.status, "ok", JSON.stringify(after));
    if (after.status === "ok") assert.equal((await loadReviewCheckpoint(root, after.value, { scope })).status, "ok");
  });
}

test("the raw-after Git eligibility probes share the deadline and keep the before record", posixOnly, async (t) => {
  const { base, root, temp, scope } = await fixture(t, "raw");
  const before = await captureReviewCheckpoint(root, "before", { scope });
  assert.equal(before.status, "ok", JSON.stringify(before));
  if (before.status !== "ok") return;
  initGit(root);
  for (const word of ["ls-tree", "--show-object-format", "--stage"]) {
    const hung = await hangGit(t, base, word);
    assertTimedOut(await captureReviewAfterCheckpoint(root, "after", before.value, { scope, reviewCaptureTimeoutMs: BUDGET }));
    await assertHungAndDead(hung);
    // Later wrappers resolve `which git` through this one; drop it from PATH.
    process.env.PATH = process.env.PATH!.split(delimiter).slice(1).join(delimiter);
    assert.deepEqual(await readdir(temp), [], `${word}: index scratch removed`);
  }
  assert.equal((await generations(scope)).length, 1, "only the before record remains");
  assert.equal((await loadReviewCheckpoint(root, before.value, { scope })).status, "ok");
});

test("a Git-loss replacement capture times out as a failed capture, and cancels as aborted", posixOnly, async (t) => {
  const { base, root, scope } = await fixture(t, "git");
  const before = await captureReviewCheckpoint(root, "before", { scope });
  assert.ok(before.status === "ok" && before.value.kind === "git", JSON.stringify(before));
  if (before.status !== "ok" || before.value.kind !== "git") return;
  await rm(join(root, ".git"), { recursive: true });
  const hung = await hangGit(t, base, "--show-toplevel");
  assertTimedOut(await captureRawReviewCheckpointAfterGitLoss(root, "loss", before.value.checkpoint, { scope, reviewCaptureTimeoutMs: BUDGET }));
  await assertHungAndDead(hung);
  const controller = new AbortController();
  const started = (await hung()).length;
  const pending = captureRawReviewCheckpointAfterGitLoss(root, "loss", before.value.checkpoint, { scope, signal: controller.signal, reviewCaptureTimeoutMs: 20_000 });
  while ((await hung()).length === started) await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort("escape");
  assertCancelled(await pending);
  await assertHungAndDead(hung);
  assert.deepEqual(await generations(scope), []);
});

test("broken Git metadata stays an ineligible refusal when the deadline races it", { timeout: 30_000 }, async (t) => {
  const { root, scope } = await fixture(t, "raw");
  await writeFile(join(root, ".git"), "not a gitfile\n");
  const real = fsp.lstat;
  t.mock.method(fsp, "lstat", (async (path: string, ...rest: unknown[]) => {
    if (path === join(root, ".git")) blockFor(BUDGET);
    return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fsp.lstat);
  const result: Outcome = await captureReviewCheckpoint(root, "broken", { scope, reviewCaptureTimeoutMs: BUDGET });
  assert.match(result.detail ?? "", /broken Git metadata/);
  assert.equal(isEligibleReviewCaptureFailure(result), false);
});

test("unconfirmed arm cleanup after an expired deadline is never an eligible timeout", { timeout: 30_000 }, async (t) => {
  const { root, scope } = await fixture(t, "git");
  const lock = join(root, ".git", "pi-review-gate", "checkpoint-pin-locks", "locked");
  const result: Outcome = await captureReviewCheckpoint(root, "locked", {
    scope, reviewCaptureTimeoutMs: BUDGET, timeoutMs: 2_000,
    faultHooks: { betweenPatchCaptures: async () => { await mkdir(lock, { recursive: true }); blockFor(BUDGET); } },
  });
  assert.equal(result.reason, "cleanup_unconfirmed", JSON.stringify(result));
  assert.equal(isEligibleReviewCaptureFailure(result), false);
});

test("a directly armed Git checkpoint settles and cleans up on a caller-owned deadline", posixOnly, async (t) => {
  const { base, root } = await fixture(t, "git");
  const hung = await hangGit(t, base, "--exclude-standard");
  let settled: Outcome | undefined;
  await assert.rejects(withReviewCaptureDeadline(BUDGET, undefined, async (signal) => {
    settled = await armGitCheckpoint(root, "direct", { signal });
    return settled;
  }), ReviewCaptureTimeoutError);
  await assertHungAndDead(hung);
  assert.equal(settled?.reason, "aborted", JSON.stringify(settled));
  assert.equal(pins(root), "");
});

// The optional post-landing advance runs under a signal its caller owns.
async function armed(fx: Fixture): Promise<ReviewCheckpointDescriptor> {
  const before = await captureReviewCheckpoint(fx.root, "owner", { scope: fx.scope });
  if (before.status !== "ok") throw new Error(JSON.stringify(before));
  await writeFile(join(fx.root, "landed.txt"), "landed\n");
  return before.value;
}
async function advance(fx: Fixture, owner: ReviewCheckpointDescriptor, signal?: AbortSignal): Promise<Outcome & { cleanupUnconfirmed?: string }> {
  return owner.kind === "git"
    ? advanceParentGitReviewCheckpoint(fx.root, owner.checkpoint, ["landed.txt"], "advanced", { scope: fx.scope, signal })
    : advanceRawReviewCheckpoint(fx.root, owner, ["landed.txt"], "advanced", { scope: fx.scope, signal });
}
async function assertOnlyOwner(fx: Fixture, owner: ReviewCheckpointDescriptor): Promise<void> {
  if (owner.kind === "git") {
    assert.equal(pins(fx.root), owner.checkpoint.ref);
    assert.equal((await arms(fx.root)).length, 1);
  } else assert.equal((await generations(fx.scope)).length, 1);
  assert.equal((await loadReviewCheckpoint(fx.root, owner, { scope: fx.scope })).status, "ok", "the original owner is untouched");
}

for (const kind of ["git", "raw"] as const) {
  test(`a ${kind} advance accepts a live signal and still succeeds`, { timeout: 30_000 }, async (t) => {
    const fx = await fixture(t, kind);
    const owner = await armed(fx);
    const advanced = await advance(fx, owner, new AbortController().signal);
    assert.equal(advanced.status, "ok", JSON.stringify(advanced));
  });

  test(`a hung ${kind} advance settles its child and keeps only the original owner`, posixOnly, async (t) => {
    const fx = await fixture(t, kind);
    const owner = await armed(fx);
    const hung = await hangGit(t, fx.base, kind === "git" ? "--exclude-standard" : "check-ignore");
    const controller = new AbortController();
    const pending = advance(fx, owner, controller.signal);
    await waitForHang(hung);
    controller.abort(new ReviewCaptureTimeoutError(BUDGET));
    const result = await pending;
    await assertHungAndDead(hung);
    assert.equal(result.reason, "aborted", JSON.stringify(result));
    assert.equal(result.cleanupUnconfirmed, undefined);
    assert.deepEqual(await readdir(fx.temp), []);
    await assertOnlyOwner(fx, owner);
  });

  for (const when of ["before", "after"] as const) {
    test(`a ${kind} advance aborted just ${when} its record rename leaves only the original owner`, { timeout: 30_000 }, async (t) => {
      const fx = await fixture(t, kind);
      const owner = await armed(fx);
      const controller = new AbortController();
      const realOpen = fsp.open, realRename = fsp.rename;
      let reached = false;
      t.mock.method(fsp, "open", (async (path: string, ...rest: unknown[]) => {
        const handle = await (realOpen as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
        if (when === "before" && /record\.(json\.)?tmp/.test(basename(path))) { reached = true; controller.abort("escape"); }
        return handle;
      }) as typeof fsp.open);
      t.mock.method(fsp, "rename", (async (from: string, to: string) => {
        await realRename(from, to);
        if (when === "after" && basename(to) === "record.json") { reached = true; controller.abort("escape"); }
      }) as typeof fsp.rename);
      const result = await advance(fx, owner, controller.signal);
      assert.equal(reached, true);
      assert.equal(result.reason, "aborted", JSON.stringify(result));
      assert.equal(result.cleanupUnconfirmed, undefined, JSON.stringify(result));
      await assertOnlyOwner(fx, owner);
    });
  }
}

// Session shutdown, merge and review time limits abort with an ordinary Error.
for (const when of ["during the fsync before", "just after"] as const) {
  test(`a Git advance aborted with a plain Error ${when} its record rename leaves only the original owner`, { timeout: 30_000 }, async (t) => {
    const fx = await fixture(t, "git");
    const owner = await armed(fx);
    const controller = new AbortController();
    const realOpen = fsp.open, realRename = fsp.rename;
    let reached = false;
    const abort = (): void => { reached = true; controller.abort(new Error("session_shutdown")); };
    t.mock.method(fsp, "open", (async (path: string, ...rest: unknown[]) => {
      const handle = await (realOpen as (...args: unknown[]) => Promise<import("node:fs/promises").FileHandle>)(path, ...rest);
      if (when !== "just after" && basename(path).startsWith(".record.json.tmp-")) {
        const sync = handle.sync.bind(handle);
        // The signalled write already finished; only the pre-rename check can notice.
        handle.sync = async () => { await sync(); abort(); };
      }
      return handle;
    }) as typeof fsp.open);
    t.mock.method(fsp, "rename", (async (from: string, to: string) => {
      await realRename(from, to);
      if (when === "just after" && basename(to) === "record.json") abort();
    }) as typeof fsp.rename);
    const result = await advance(fx, owner, controller.signal);
    assert.equal(reached, true);
    assert.equal(result.reason, "aborted", JSON.stringify(result));
    assert.equal(result.cleanupUnconfirmed, undefined, JSON.stringify(result));
    await assertOnlyOwner(fx, owner);
  });
}

test("a Git capture cancelled with a plain Error between Git children stays aborted", { timeout: 30_000 }, async (t) => {
  const { root, scope } = await fixture(t, "git");
  await writeFile(join(root, "untracked.txt"), "untracked\n");
  const controller = new AbortController();
  let reached = false;
  const result = await captureReviewCheckpoint(root, "cancel", {
    scope, signal: controller.signal,
    faultHooks: { afterUntrackedList: () => { reached = true; controller.abort(new Error("session_shutdown")); } },
  });
  assert.equal(reached, true);
  assertCancelled(result);
  assert.equal(pins(root), "");
  assert.deepEqual(await arms(root), []);
});

test("a Git advance cancelled while its pin is being created leaves no second pin", posixOnly, async (t) => {
  const fx = await fixture(t, "git");
  const owner = await armed(fx);
  // Publish the pin for real, then hang before the child closes.
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = await mkdtemp(join(fx.base, "bin-")), log = join(bin, "pids");
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    `case "$*" in *update-ref*"prg-git-checkpoint arm-"*) '${real}' "$@"; echo $$ >> '${log}'; exec sleep 25;; esac`,
    `exec '${real}' "$@"`,
  ].join("\n"));
  await chmod(join(bin, "git"), 0o755);
  setEnv(t, "PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
  const hung = async (): Promise<number[]> => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  const controller = new AbortController();
  const pending = advance(fx, owner, controller.signal);
  await waitForHang(hung);
  controller.abort("escape");
  const result = await pending;
  await assertHungAndDead(hung);
  assert.equal(result.reason, "aborted", JSON.stringify(result));
  assert.equal(result.cleanupUnconfirmed, undefined);
  await assertOnlyOwner(fx, owner);
});
