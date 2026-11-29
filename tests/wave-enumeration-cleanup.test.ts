/*
 * #815: the non-Git enumerator settles on its owned Git child's real close, and
 * its temporary directory is removed within a bounded transient window instead
 * of being silently swallowed.
 *
 * These tests are cross-platform and deterministic. The owned child is the fake
 * from tests/helpers/owned-git-child-seam.ts: a real killed child closes too fast
 * to distinguish "settled at the abort event" from "settled at close", and a real
 * long-lived child cannot survive the kill a cancellation must perform. The
 * enumerator's temp directory, the real filesystem removal, and every other Git
 * command stay real; only an owned child's kill, `execFile` callback, and `close`
 * event are driven by the test — separately, so a test can show that the callback
 * alone settles nothing — and only through the same `child_process.execFile` seam
 * style the existing inventory tests use.
 */
import assert from "node:assert/strict";
import fsPromises = require("node:fs/promises");
import { access, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import test, { after, type TestContext } from "node:test";
import { normalizeConfig } from "../src/config";
import {
  installOwnedGitChildSeam,
  isEnumeratorInventoryCall,
  isEnumeratorTempDirCall,
  type FakeOwnedGitChild,
  type OwnedGitCallMatcher,
} from "./helpers/owned-git-child-seam";

// The real removal, captured before any test replaces fs/promises rm, so this
// file's own teardown can always delete what the product left behind.
const realRm = fsPromises.rm.bind(fsPromises) as typeof fsPromises.rm;

/**
 * How the next intercepted child is driven: `hold` leaves it running until the
 * test releases it, an output object closes it with that inventory, and a function
 * is handed the child to settle however the test needs.
 */
type ChildOutcome = "hold" | { stdout?: string; stderr?: string } | ((child: FakeOwnedGitChild) => void);

let childOutcome: ChildOutcome = "hold";
let matchCommand: OwnedGitCallMatcher = isEnumeratorInventoryCall;
/** Every child the seam intercepted since the last fixture reset. */
let heldChildren: FakeOwnedGitChild[] = [];

const seam = installOwnedGitChildSeam((_call, child) => {
  heldChildren.push(child);
  const outcome = childOutcome;
  if (outcome === "hold") return undefined;
  // Delivery is always deferred: the product registers its close listener after
  // execFile returns, so a child delivered inside this callback would have been
  // delivered before anything was listening for it.
  queueMicrotask(() => {
    if (typeof outcome === "function") outcome(child);
    else child.close(outcome);
  });
  return undefined;
}, { match: (file, args, options) => matchCommand(file, args, options) });
after(() => seam.restore());
const repository: typeof import("../src/execution/wave-repository") = require("../src/execution/wave-repository");
const controller: typeof import("../src/execution/wave-controller") = require("../src/execution/wave-controller");

/** Enumerator temp directories a test deliberately left behind, for teardown. */
const retainedTempDirs: string[] = [];

after(async () => {
  for (const dir of retainedTempDirs) await realRm(dir, { recursive: true, force: true }).catch(() => undefined);
});

async function waitFor(condition: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (condition()) return;
    assert.ok(Date.now() - started < timeoutMs, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Yield enough turns that any settlement not gated on the child's close would have run. */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function assertGone(path: string): Promise<void> {
  await assert.rejects(access(path), { code: "ENOENT" });
}

/** A non-Git source, kept genuinely non-Git even if the sandbox puts TMPDIR inside a checkout. */
async function nonGitFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-enum-cleanup-test-")));
  const source = join(root, "source");
  const artifacts = join(root, "artifacts");
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
  const realLstat = fsPromises.lstat;
  t.mock.method(fsPromises, "lstat", ((...args: Parameters<typeof realLstat>) => {
    const path = String(args[0]);
    if (basename(path) === ".git" && !path.startsWith(root + sep)) {
      return Promise.reject(Object.assign(new Error("No enclosing fixture metadata"), { code: "ENOENT" }));
    }
    return realLstat(...args);
  }) as typeof realLstat);
  t.after(async () => {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    await realRm(root, { recursive: true, force: true });
  });
  await mkdir(source);
  await mkdir(artifacts);
  await writeFile(join(source, "data.txt"), "data\n");
  const discovery = await repository.discoverWaveSource(source);
  assert.equal(discovery.sourceType, "non-git");
  childOutcome = "hold";
  matchCommand = isEnumeratorInventoryCall;
  heldChildren = [];
  seam.calls.length = 0;
  seam.tempDirs.length = 0;
  return { root, source, artifacts, discovery };
}

/** Replace fs/promises rm for the enumerator's temp directory only. */
function mockEnumeratorRemoval(t: TestContext, failures: number | "always") {
  let attempts = 0;
  t.mock.method(fsPromises, "rm", ((path: Parameters<typeof realRm>[0], options?: Parameters<typeof realRm>[1]) => {
    const target = String(path);
    if (!target.includes("pi-wave-enum-")) return realRm(target, options);
    attempts += 1;
    if (failures === "always" || attempts <= failures) {
      return Promise.reject(Object.assign(new Error("simulated transient removal refusal"), { code: "EBUSY" }));
    }
    return realRm(target, options);
  }) as typeof fsPromises.rm);
  return { attempts: () => attempts };
}

/** Collect `process.emitWarning` text instead of printing it. */
function captureWarnings(t: TestContext): string[] {
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", ((warning: unknown) => {
    warnings.push(warning instanceof Error ? warning.message : String(warning));
  }) as typeof process.emitWarning);
  return warnings;
}

function isCancellation(error: unknown): boolean {
  assert.ok(error instanceof Error);
  assert.equal(error.name, "AbortError", "a settled cancellation keeps Node's cancellation identity");
  assert.equal((error as NodeJS.ErrnoException).code, "ABORT_ERR");
  assert.equal(repository.isWaveChildCloseUnconfirmedError(error), false);
  return true;
}

/** The never-confirmed-close identity, with the trigger that caused the kill. */
function assertCloseUnconfirmed(error: unknown, timeoutMs: number, cause: "aborted" | "timeout"): boolean {
  assert.ok(error instanceof repository.WaveChildCloseUnconfirmedError);
  assert.equal(repository.isWaveChildCloseUnconfirmedError(error), true);
  assert.equal((error as NodeJS.ErrnoException).code, "wave_child_close_unconfirmed");
  assert.notEqual((error as Error).name, "AbortError");
  assert.ok(!(error instanceof repository.WaveCaptureError), "a capture path must not rename this to a capture error");
  assert.match(error.message, new RegExp(`close event was not observed within the ${timeoutMs}ms operation deadline`));
  assert.match(error.message, /may still be live/);
  assert.match(error.message, cause === "aborted"
    ? /was aborted/
    : new RegExp(`reached the ${timeoutMs}ms command timeout`));
  assert.doesNotMatch(error.message, /was killed/, "the deadline never observes the kill succeed");
  return true;
}

test("a cancelled enumeration does not settle, or remove its cwd, before the child's real close", async (t) => {
  const { discovery } = await nonGitFixture(t);
  // Hold the command whose working directory IS the enumerator's temp directory,
  // so a premature settlement would be observable as a removal of a live cwd.
  matchCommand = isEnumeratorTempDirCall;
  const controller = new AbortController();
  let settled = false;
  const enumeration = repository.enumerateWaveSourcePaths(discovery, controller.signal)
    .then((paths) => { settled = true; return paths; }, (error: unknown) => { settled = true; throw error; });

  await waitFor(() => heldChildren.length === 1, "the enumerator's temp-directory child");
  const child = heldChildren[0]!;
  const call = seam.calls[0]!;
  const tempDir = seam.tempDirs[0]!;
  assert.deepEqual([...call.args], ["init", "--quiet"]);
  assert.equal(call.cwd, tempDir, "the held child's cwd is the enumerator's own temp directory");
  assert.match(tempDir, /pi-wave-enum-/);
  assert.equal(child.callbackObserved, false, "the child must still be running");

  controller.abort();
  await waitFor(() => child.killRequested, "the enumerator to kill its owned child");
  assert.deepEqual([...child.requestedKillSignals], ["SIGKILL"],
    "cancellation kills the owned child and waits, mirroring run-git.ts");
  await drain();

  assert.equal(settled, false, "a cancelled enumeration must not settle before its child's real close");
  assert.equal(child.closeObserved, false);
  await access(tempDir);

  // The execFile callback alone is not close: settlement and removal must wait.
  child.deliverCallback({ stdout: "" });
  await drain();
  assert.equal(child.callbackObserved, true);
  assert.equal(child.closeObserved, false);
  assert.equal(settled, false, "the callback alone must not settle the enumeration");
  await access(tempDir);

  // The release marker: the held child now reports its real close.
  child.deliverClose();
  await assert.rejects(enumeration, isCancellation);
  assert.equal(settled, true);
  await assertGone(tempDir);
});

test("a cancelled enumeration removes its temp directory through transient EBUSY refusals", async (t) => {
  const { discovery } = await nonGitFixture(t);
  const removal = mockEnumeratorRemoval(t, 2);
  const warnings = captureWarnings(t);
  const controller = new AbortController();
  const enumeration = repository.enumerateWaveSourcePaths(discovery, controller.signal);

  await waitFor(() => heldChildren.length === 1, "the enumerator's inventory child");
  const child = heldChildren[0]!;
  const tempDir = seam.tempDirs[0]!;
  controller.abort();
  await waitFor(() => child.killRequested, "the owned child to be killed");
  child.closeAfterKill();

  await assert.rejects(enumeration, isCancellation);
  assert.equal(removal.attempts(), 3, "EBUSY twice, then the real removal succeeds");
  await assertGone(tempDir);
  assert.deepEqual(warnings, [], "a bounded retry that succeeds discloses nothing");
});

test("a persistent enumerator cleanup failure keeps the primary error and discloses the leftover", async (t) => {
  const { discovery } = await nonGitFixture(t);
  const removal = mockEnumeratorRemoval(t, "always");
  const warnings = captureWarnings(t);
  const controller = new AbortController();
  const enumeration = repository.enumerateWaveSourcePaths(discovery, controller.signal);

  await waitFor(() => heldChildren.length === 1, "the enumerator's inventory child");
  const child = heldChildren[0]!;
  const tempDir = seam.tempDirs[0]!;
  retainedTempDirs.push(tempDir);
  controller.abort();
  await waitFor(() => child.killRequested, "the owned child to be killed");
  child.closeAfterKill();

  // The cancellation the caller asked for is still the reported error: a failed
  // cleanup never becomes the caller's failure.
  await assert.rejects(enumeration, isCancellation);
  assert.equal(removal.attempts(), 20, "the attempt cap bounds the window without a wall clock");
  assert.equal(warnings.length, 1, "the leftover is disclosed exactly once");
  assert.match(warnings[0]!, /cleanup unconfirmed/);
  assert.ok(warnings[0]!.includes(tempDir), "the disclosure names the leaked directory");
  await access(tempDir);
});

test("a successful enumeration whose temp removal persistently fails still returns its inventory", async (t) => {
  const { discovery } = await nonGitFixture(t);
  const removal = mockEnumeratorRemoval(t, "always");
  const warnings = captureWarnings(t);
  childOutcome = (child) => child.close({ stdout: "data.txt\0other/file.txt\0" });

  const paths = await repository.enumerateWaveSourcePaths(discovery);
  assert.deepEqual(paths, ["data.txt", "other/file.txt"]);
  const tempDir = seam.tempDirs[0]!;
  retainedTempDirs.push(tempDir);
  assert.equal(removal.attempts(), 20, "the attempt cap bounds the window without a wall clock");
  assert.equal(warnings.length, 1, "a leftover is disclosed on the success path too");
  assert.match(warnings[0]!, /cleanup unconfirmed/);
  assert.ok(warnings[0]!.includes(tempDir), "the disclosure names the leaked directory");
  await access(tempDir);
});

test("a held child with no AbortSignal reports unconfirmed close at the command deadline", async (t) => {
  const { discovery } = await nonGitFixture(t);
  matchCommand = isEnumeratorTempDirCall;
  const enumeration = repository.enumerateWaveSourcePaths(discovery);

  await waitFor(() => heldChildren.length === 1, "the enumerator's temp-directory child");
  const child = heldChildren[0]!;
  const tempDir = seam.tempDirs[0]!;
  assert.equal(child.killRequested, false, "nothing is cancelled here; only the deadline can act");

  // The held child never reports close, so the 10s init deadline is what settles
  // the operation — and a kill request never confirms close.
  await assert.rejects(enumeration, (error: unknown) => assertCloseUnconfirmed(error, 10_000, "timeout"));
  assert.equal(child.killRequested, true, "the deadline still killed the owned child");
  assert.equal(child.closeObserved, false);
  await assertGone(tempDir);
});

test("executeWave preserves an unconfirmed child close instead of reporting a settled cancellation", async (t) => {
  const { source, artifacts } = await nonGitFixture(t);
  matchCommand = isEnumeratorTempDirCall;
  const config = normalizeConfig({
    enabled: false,
    execution: {
      workerResources: { default: { selection: { source: "external", id: "never-start" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    externalAgents: {
      "never-start": {
        adapter: "run-as-binary", command: process.execPath, execution: {
          args: ["-e", "throw new Error('worker must not start')"], protocol: "pi-review-executor-jsonl-v1",
        },
      },
    },
  });
  const abort = new AbortController();
  const execution = controller.executeWave({
    cwd: source,
    tasks: [{ title: "Never starts", instructions: "noop", acceptanceCriteria: [] }],
    config, artifactDir: artifacts, waveId: "cleanup-unconfirmed-close", signal: abort.signal,
  });

  await waitFor(() => heldChildren.length === 1, "the enumerator's temp-directory child");
  const child = heldChildren[0]!;
  const tempDir = seam.tempDirs[0]!;
  retainedTempDirs.push(tempDir);
  abort.abort();
  await waitFor(() => child.killRequested, "the owned child to be killed");

  // The signal stays aborted for the whole wait, which is exactly the case a
  // generic abort classification would report as a settled cancellation.
  await assert.rejects(execution, (error: unknown) => assertCloseUnconfirmed(error, 10_000, "aborted"));
  assert.equal(child.closeObserved, false, "the child was never confirmed closed");
  const entries = await import("node:fs/promises").then((fs) => fs.readdir(artifacts));
  assert.deepEqual(entries, [], "a failed capture leaves no wave root behind");
});
