/**
 * Landing assessment: how planning and execution each decide from their own
 * observation of the source.
 *
 * Execution observes every path twice before it writes: once while it plans
 * afresh, and once for the decisions it acts on. The cases below change the
 * source between those two observations, by acting just before the second one
 * looks at the first path of the delta. No case depends on timing.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { normalizeCandidate } from "../src/execution/wave-commits";
import { integrateWave } from "../src/execution/wave-integration";
import { executeWaveLanding, planWaveLanding, type RecoveryManifest } from "../src/execution/wave-landing";
import { captureWaveBase } from "../src/execution/wave-repository";
import { createWorkerWorktree, pinCommit } from "../src/execution/wave-worktrees";
import { blobObjectId } from "../src/git-blob";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });
}

type Files = Record<string, string>;

async function writeFiles(root: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) await fs.writeFile(join(root, path), content, "utf8");
}

/** A repository holding `base` and an integrated wave that writes `edits`. Nothing is landed yet. */
async function landingFixture(t: TestContext, base: Files, edits: Files, attributesFile?: string) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pi-cl-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, "src");
  const artifactDir = join(root, "art");
  await fs.mkdir(source);
  await fs.mkdir(artifactDir);
  await git(source, "init", "--quiet");
  // Only the attributes of a case decide line endings, on every platform.
  await git(source, "config", "core.autocrlf", "false");
  if (attributesFile) await git(source, "config", "core.attributesFile", join(source, attributesFile));
  await writeFiles(source, base);
  await git(source, "add", ".");
  await git(source, "commit", "--quiet", "-m", "base");

  const capture = await captureWaveBase({
    cwd: source, maxSnapshotBytes: 1_000_000, waveId: "assess", artifactDir,
  });
  const taskId = "edit";
  const worker = await createWorkerWorktree(capture, taskId);
  await writeFiles(worker.worktreeRoot, edits);
  const { commitSha } = await normalizeCandidate(capture, worker.worktreeRoot, taskId, "worker edits");
  await pinCommit(capture, commitSha, { type: "worker", taskId });
  const integrated = await integrateWave(capture, [{ taskId, commitSha }]);
  assert.equal(integrated.status, "integrated");

  const first = Object.keys(edits).sort()[0]!;
  return {
    capture,
    source,
    plan: (signal?: AbortSignal) => planWaveLanding(capture, integrated.finalCommitSha, source, signal),
    /** Run `act` just before the nth observation of the source from now on. */
    beforeObservation(context: TestContext, nth: number, act: () => Promise<void> | void) {
      const lstat = fs.lstat;
      let seen = 0;
      context.mock.method(fs, "lstat", async (...args: Parameters<typeof lstat>) => {
        if (args[0] === join(source, first) && ++seen === nth) await act();
        return lstat(...args);
      });
    },
    /** Put `files` in the source, replacing a directory left by an earlier case. */
    async reset(files: Files) {
      for (const path of Object.keys(files)) await fs.rm(join(source, path), { recursive: true, force: true });
      await writeFiles(source, files);
    },
    /** Landing leaves nothing behind: exactly `files` beside `.git`, and no manifest. */
    async assertNothingLanded(files: Files) {
      assert.deepEqual((await fs.readdir(source)).sort(), [".git", ...Object.keys(files)].sort());
      for (const [path, content] of Object.entries(files)) {
        assert.equal(await fs.readFile(join(source, path), "utf8"), content, path);
      }
      await assert.rejects(fs.stat(join(capture.waveRoot, "landing")), { code: "ENOENT" });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof landingFixture>>;

/** Fail to read one source file the way the system does, without needing its permissions. */
function makeUnreadable(t: TestContext, fixture: Fixture, path: string): Error {
  const failure = Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
  const readFile = fs.readFile;
  t.mock.method(fs, "readFile", (async (...args: Parameters<typeof readFile>) => {
    if (args[0] === join(fixture.source, path)) throw failure;
    return readFile(...args);
  }) as typeof readFile);
  return failure;
}

async function readManifest(path: string): Promise<RecoveryManifest> {
  return JSON.parse(await fs.readFile(path, "utf8")) as RecoveryManifest;
}

const DIVERGED_PLAN = "Source state differs from both base and result: content differs from base, content differs from result.";
const DIVERGED_EXECUTION = "Source state differs from base.";

test("landing assessment — a plan reports every conflict in full, execution only its own first one", async (t) => {
  const base = { "a.txt": "a base\n", "b.txt": "b base\n", "c.txt": "c base\n" };
  const fixture = await landingFixture(t, base, { "a.txt": "a new\n", "b.txt": "b new\n", "c.txt": "c new\n" });
  const directoryReason = 'Path "a.txt" is a directory on the source filesystem.';
  const turnIntoDirectory = async () => {
    await fs.rm(join(fixture.source, "a.txt"));
    await fs.mkdir(join(fixture.source, "a.txt"));
  };

  await t.test("plan", async () => {
    await turnIntoDirectory();
    await writeFiles(fixture.source, { "b.txt": "b local\n" });
    const plan = await fixture.plan();
    assert.deepEqual(plan.conflicts, [
      { path: "a.txt", reason: directoryReason },
      { path: "b.txt", reason: DIVERGED_PLAN },
    ]);
    assert.deepEqual(plan.paths.map(({ path, action, conflictReason }) => ({ path, action, conflictReason })), [
      { path: "a.txt", action: "conflict", conflictReason: directoryReason },
      { path: "b.txt", action: "conflict", conflictReason: DIVERGED_PLAN },
      { path: "c.txt", action: "apply", conflictReason: undefined },
    ]);
    assert.deepEqual(plan.changedPaths, ["c.txt"]);
    assert.deepEqual(plan.paths.map((path) => "applySource" in path), [false, false, true]);
    assert.deepEqual(plan.paths[2]!.applySource, {
      blobId: blobObjectId("sha1", Buffer.from("c base\n")), mode: "100644",
    });
    assert.deepEqual(await executeWaveLanding(plan, fixture.capture), { status: "conflicted", conflicts: plan.conflicts });
  });

  await t.test("execution, when a path stops being a file", async (st) => {
    await fixture.reset(base);
    const plan = await fixture.plan();
    assert.deepEqual(plan.conflicts, []);
    fixture.beforeObservation(st, 2, async () => {
      await turnIntoDirectory();
      await writeFiles(fixture.source, { "b.txt": "b local\n" });
    });
    assert.deepEqual(await executeWaveLanding(plan, fixture.capture), {
      status: "conflicted", conflicts: [{ path: "a.txt", reason: directoryReason }],
    });
  });

  await t.test("execution, when two paths diverge", async (st) => {
    await fixture.reset(base);
    const plan = await fixture.plan();
    fixture.beforeObservation(st, 2, () => writeFiles(fixture.source, { "b.txt": "b local\n", "c.txt": "c local\n" }));
    assert.deepEqual(await executeWaveLanding(plan, fixture.capture), {
      status: "conflicted", conflicts: [{ path: "b.txt", reason: DIVERGED_EXECUTION }],
    });
  });

  await fixture.assertNothingLanded({ "a.txt": "a base\n", "b.txt": "b local\n", "c.txt": "c local\n" });
});

test("landing assessment — execution checks planned writes before paths planned as already applied", async (t) => {
  // "a" sorts first but is already installed, so execution reaches "b" first.
  const initial = { "a.txt": "a new\n", "b.txt": "b base\n" };
  const fixture = await landingFixture(t, { "a.txt": "a base\n", "b.txt": "b base\n" }, { "a.txt": "a new\n", "b.txt": "b new\n" });
  const cleanPlan = async () => {
    await fixture.reset(initial);
    const plan = await fixture.plan();
    assert.deepEqual(plan.paths.map(({ action }) => action), ["already_applied", "apply"]);
    return plan;
  };

  await t.test("both diverge", async (st) => {
    const plan = await cleanPlan();
    fixture.beforeObservation(st, 2, () => writeFiles(fixture.source, { "a.txt": "a local\n", "b.txt": "b local\n" }));
    assert.deepEqual(await executeWaveLanding(plan, fixture.capture), {
      status: "conflicted", conflicts: [{ path: "b.txt", reason: DIVERGED_EXECUTION }],
    });
  });

  await t.test("a conflict on the write comes before an unreadable installed path", async (st) => {
    const plan = await cleanPlan();
    fixture.beforeObservation(st, 2, async () => {
      await writeFiles(fixture.source, { "b.txt": "b local\n" });
      makeUnreadable(st, fixture, "a.txt");
    });
    assert.deepEqual(await executeWaveLanding(plan, fixture.capture), {
      status: "conflicted", conflicts: [{ path: "b.txt", reason: DIVERGED_EXECUTION }],
    });
  });

  await t.test("an unreadable write is an error, not a conflict", async (st) => {
    const plan = await cleanPlan();
    let failure: Error | undefined;
    fixture.beforeObservation(st, 2, async () => {
      await writeFiles(fixture.source, { "a.txt": "a local\n" });
      failure = makeUnreadable(st, fixture, "b.txt");
    });
    await assert.rejects(executeWaveLanding(plan, fixture.capture), (error) => error === failure);
  });

  await t.test("a plan with an unreadable path fails despite an earlier conflict", async (st) => {
    await fixture.reset({ "a.txt": "a local\n", "b.txt": "b base\n" });
    const failure = makeUnreadable(st, fixture, "b.txt");
    await assert.rejects(fixture.plan(), (error) => error === failure);
  });

  await fixture.assertNothingLanded({ "a.txt": "a local\n", "b.txt": "b base\n" });
});

test("landing assessment — execution acts on its own observation when paths change sides after planning", async (t) => {
  const fixture = await landingFixture(t,
    { "a.txt": "a base\n", "b.txt": "b base\n", "c.txt": "c base\n" },
    { "a.txt": "a new\n", "b.txt": "b new\n", "c.txt": "c new\n" });
  await writeFiles(fixture.source, { "b.txt": "b new\n" });
  const plan = await fixture.plan();
  assert.deepEqual(plan.paths.map(({ action }) => action), ["apply", "already_applied", "apply"]);

  // Someone installs "a" and puts "b" back to its base.
  fixture.beforeObservation(t, 2, () => writeFiles(fixture.source, { "a.txt": "a new\n", "b.txt": "b base\n" }));
  const landed = await executeWaveLanding(plan, fixture.capture);
  assert.equal(landed.status, "landed", JSON.stringify(landed));
  assert.deepEqual(landed.appliedPaths, ["c.txt", "b.txt"]);
  assert.deepEqual(landed.alreadyAppliedPaths, ["a.txt"]);
  const manifest = await readManifest(landed.manifestPath);
  assert.deepEqual(manifest.paths.map(({ path, baseBlobId }) => ({ path, baseBlobId })), [
    { path: "c.txt", baseBlobId: blobObjectId("sha1", Buffer.from("c base\n")) },
    { path: "b.txt", baseBlobId: blobObjectId("sha1", Buffer.from("b base\n")) },
  ]);
  for (const name of ["a", "b", "c"]) {
    assert.equal(await fs.readFile(join(fixture.source, `${name}.txt`), "utf8"), `${name} new\n`);
  }
});

test("landing assessment — the write fence and backup record use the raw bytes execution observed", async (t) => {
  // Git stores "b base\r\n" and "b base\n" as the same blob here, so both are the base.
  const base = { ".gitattributes": "*.txt text eol=crlf\n", "a.txt": "a base\n", "b.txt": "b base\n" };
  const edits = { "a.txt": "a new\n", "b.txt": "b new\n" };
  const lf = Buffer.from("b base\n");
  const crlf = Buffer.from("b base\r\n");

  const prepare = async (st: TestContext) => {
    const fixture = await landingFixture(st, base, edits);
    const target = join(fixture.source, "b.txt");
    await fs.writeFile(target, crlf);
    const plan = await fixture.plan();
    assert.equal(plan.paths[1]!.action, "apply");
    assert.equal(plan.paths[1]!.applySource?.blobId, blobObjectId("sha1", crlf));
    fixture.beforeObservation(st, 2, () => fs.writeFile(target, lf));
    return { fixture, plan, target };
  };

  await t.test("bytes changed after planning are the ones recorded", async (st) => {
    const { fixture, plan, target } = await prepare(st);
    const landed = await executeWaveLanding(plan, fixture.capture);
    assert.equal(landed.status, "landed", JSON.stringify(landed));
    const manifest = await readManifest(landed.manifestPath);
    assert.equal(manifest.paths[1]!.baseBlobId, blobObjectId("sha1", lf));
    assert.equal(manifest.paths[1]!.blobId, blobObjectId("sha1", Buffer.from("b new\r\n")));
    assert.equal(await fs.readFile(target, "utf8"), "b new\r\n");
  });

  await t.test("a return to the planned bytes is still drift", async (st) => {
    const { fixture, plan, target } = await prepare(st);
    const result = await executeWaveLanding(plan, fixture.capture, undefined, {
      afterApplyPath: (path) => path === "a.txt" ? fs.writeFile(target, crlf) : undefined,
    });
    assert.deepEqual(result, {
      status: "rolled_back",
      appliedPaths: ["a.txt"],
      failedAtPath: "b.txt",
      failureReason: "Path drift: b.txt no longer matches base.",
    });
    assert.deepEqual(await fs.readFile(target), crlf);
    assert.equal(await fs.readFile(join(fixture.source, "a.txt"), "utf8"), "a base\n");
  });
});

for (const ruleFile of [".gitattributes", "a.attributes"]) {
  const configured = ruleFile === ".gitattributes" ? undefined : ruleFile;
  test(`landing assessment — a pending ${configured ? "configured attributes file" : ".gitattributes"} proves a base but never a result`, async (t) => {
    const oldRule = "*.txt text eol=crlf\n";
    const newRule = `${oldRule}# reviewed\n`;
    const fixture = await landingFixture(t,
      { [ruleFile]: oldRule, "f.txt": "base\n" }, { [ruleFile]: newRule, "f.txt": "new\n" }, configured);
    const actions = async () => (await fixture.plan()).paths.map(({ action }) => action);

    await writeFiles(fixture.source, { "f.txt": "base\r\n" });
    assert.deepEqual(await actions(), ["apply", "apply"], "the rule in force proves the base");

    await writeFiles(fixture.source, { "f.txt": "new\r\n" });
    const pending = await fixture.plan();
    assert.deepEqual(pending.conflicts, [{ path: "f.txt", reason: DIVERGED_PLAN }]);

    await writeFiles(fixture.source, { [ruleFile]: newRule });
    const settled = await fixture.plan();
    assert.deepEqual(settled.paths.map(({ action }) => action), ["already_applied", "already_applied"]);

    // The rule becomes pending again after execution's fresh plan found it installed.
    fixture.beforeObservation(t, 2, () => writeFiles(fixture.source, { [ruleFile]: oldRule }));
    assert.deepEqual(await executeWaveLanding(settled, fixture.capture), {
      status: "conflicted", conflicts: [{ path: "f.txt", reason: DIVERGED_EXECUTION }],
    });
    await fixture.assertNothingLanded({ [ruleFile]: oldRule, "f.txt": "new\r\n" });
  });
}

test("landing assessment — cancelling either observation rejects with the reason and decides nothing", async (t) => {
  const base = { "a.txt": "a base\n", "b.txt": "b base\n" };
  const fixture = await landingFixture(t, base, { "a.txt": "a new\n", "b.txt": "b new\n" });
  const plan = await fixture.plan();

  for (const [name, nth, run] of [
    ["plan", 1, (signal: AbortSignal) => fixture.plan(signal)],
    ["execution", 2, (signal: AbortSignal) => executeWaveLanding(plan, fixture.capture, signal)],
  ] as const) {
    await t.test(name, async (st) => {
      const controller = new AbortController();
      const reason = new Error(`stop the ${name}`);
      fixture.beforeObservation(st, nth, () => controller.abort(reason));
      await assert.rejects(run(controller.signal), (error) => error === reason);
    });
  }
  await fixture.assertNothingLanded(base);
});
