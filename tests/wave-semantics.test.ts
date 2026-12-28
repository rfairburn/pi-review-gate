import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { captureWaveBase } from "../src/execution/wave-repository";
import {
  createWorkerWorktree,
  pinCommit,
} from "../src/execution/wave-worktrees";
import { normalizeCandidate } from "../src/execution/wave-commits";
import { integrateWave } from "../src/execution/wave-integration";
import {
  planWaveLanding,
  executeWaveLanding,
} from "../src/execution/wave-landing";
import { ParentCheckpointLedger } from "../src/execution/parent-checkpoint-ledger";
import { createWorkspaceSnapshot, compareSnapshots, type WorkspaceSnapshot } from "../src/capture";
import { normalizeConfig } from "../src/config";
import {
  activeExchangeBaseline,
  beginAgentRun,
  createState,
  setReviewWindowBaseline,
  snapshotOfReviewBaseline,
} from "../src/state";
import { createCommittedRepository } from "./helpers/repository-copies";

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  return stdout.trim();
}

async function mkTmp(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

// ── Selective checkpoint tests ───────────────────────────────────────────────

const SNAPSHOT_LIMITS = { maxFileBytes: 1_048_576, maxSnapshotBytes: 52_428_800 };

type Change = { path: string; status: string; from: string | undefined; to: string | undefined };

function changesBetween(before: WorkspaceSnapshot, after: WorkspaceSnapshot): Change[] {
  return compareSnapshots(before, after).map((change) => (
    { path: change.path, status: change.status, from: change.oldContent, to: change.newContent }));
}

/**
 * A committed repository whose parent review window opened on `files` with a
 * snapshot baseline, driven through the production checkpoint ledger.
 */
async function openParentWindow(t: TestContext, files: Record<string, string>) {
  const dir = await mkTmp("pi-sc-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createCommittedRepository(dir, files);

  const opened = await createWorkspaceSnapshot(dir, SNAPSHOT_LIMITS);
  const state = createState();
  beginAgentRun(state);
  setReviewWindowBaseline(state, opened);
  const window = state.reviewWindow!;
  const config = normalizeConfig(SNAPSHOT_LIMITS);
  const failures: string[] = [];
  const ledger = new ParentCheckpointLedger({
    config: () => config,
    state: () => state,
    cwd: () => dir,
    associationsSnapshot: () => { throw new Error("a snapshot window has no checkpoint owners to save"); },
    addActivityContext: (_context, _phase, message) => { failures.push(message); },
    onReviewCheckpointAdvanceFailure: (_window, detail) => { failures.push(detail); },
  });

  /** The window and its active exchange must always agree on the snapshot. */
  const baseline = (): WorkspaceSnapshot => {
    const snapshot = snapshotOfReviewBaseline(window.baseline)!;
    assert.equal(snapshotOfReviewBaseline(activeExchangeBaseline(state)), snapshot);
    return snapshot;
  };

  return {
    dir,
    window,
    /** What a task records when it starts: the baseline, and the live files. */
    async startTask() {
      const taskBaseline = activeExchangeBaseline(state);
      const before = await createWorkspaceSnapshot(dir, {
        ...SNAPSHOT_LIMITS, reuseUnchangedFrom: snapshotOfReviewBaseline(taskBaseline),
      });
      return {
        /** Checkpoint `paths`, whose landed content is already in the workspace. */
        async landed(paths: string[]) {
          await ledger.checkpointParent(window.id, taskBaseline, before, dir, paths,
            { taskId: "task-0" }, { reviewed: true, detail: "subtask review passed" });
          assert.deepEqual(failures, []);
        },
      };
    },
    /** What landings removed from parent review since the window opened. */
    checkpointed: () => changesBetween(opened, baseline()),
    /** What parent review would still show, compared with the live workspace. */
    async reviewable() {
      return changesBetween(baseline(), await createWorkspaceSnapshot(dir, SNAPSHOT_LIMITS));
    },
  };
}

test("selective checkpoint: pre-wave parent edit remains visible while landed child paths are checkpointed", async (t) => {
  const parent = await openParentWindow(t, {
    "parent-edited.txt": "original parent content\n",
    "child-path.txt": "original child content\n",
    "unrelated.txt": "unrelated content\n",
  });
  await writeFile(join(parent.dir, "parent-edited.txt"), "parent edited content\n", "utf8");
  const task = await parent.startTask();

  // The parent keeps working on a path the task never lands.
  await writeFile(join(parent.dir, "unrelated.txt"), "edited while the task ran\n", "utf8");
  await writeFile(join(parent.dir, "child-path.txt"), "landed child content\n", "utf8");
  await task.landed(["child-path.txt"]);

  assert.deepEqual(parent.checkpointed(), [
    { path: "child-path.txt", status: "modified", from: "original child content\n", to: "landed child content\n" },
  ]);
  assert.deepEqual(await parent.reviewable(), [
    { path: "parent-edited.txt", status: "modified", from: "original parent content\n", to: "parent edited content\n" },
    { path: "unrelated.txt", status: "modified", from: "unrelated content\n", to: "edited while the task ran\n" },
  ]);
});

test("selective checkpoint: handles additions correctly", async (t) => {
  const parent = await openParentWindow(t, { "existing.txt": "existing content\n" });
  const task = await parent.startTask();

  await writeFile(join(parent.dir, "new-file.txt"), "new file content\n", "utf8");
  await task.landed(["new-file.txt"]);

  assert.deepEqual(parent.checkpointed(), [
    { path: "new-file.txt", status: "added", from: undefined, to: "new file content\n" },
  ]);
  assert.deepEqual(await parent.reviewable(), []);
});

test("selective checkpoint: handles deletions correctly", async (t) => {
  const parent = await openParentWindow(t, {
    "to-delete.txt": "will be deleted\n",
    "parent-deleted.txt": "deleted by the parent\n",
    "keep.txt": "keep this\n",
  });
  const task = await parent.startTask();

  await rm(join(parent.dir, "parent-deleted.txt"));
  await rm(join(parent.dir, "to-delete.txt"));
  await task.landed(["to-delete.txt"]);

  assert.deepEqual(parent.checkpointed(), [
    { path: "to-delete.txt", status: "deleted", from: "will be deleted\n", to: undefined },
  ]);
  assert.deepEqual(await parent.reviewable(), [
    { path: "parent-deleted.txt", status: "deleted", from: "deleted by the parent\n", to: undefined },
  ]);
});

test("selective checkpoint: no change when no paths landed", async (t) => {
  const parent = await openParentWindow(t, { "file.txt": "content\n" });
  const task = await parent.startTask();
  const { baseline } = parent.window;

  // A live edit makes an accidental full checkpoint visible.
  await writeFile(join(parent.dir, "file.txt"), "edited while the task ran\n", "utf8");
  await task.landed([]);

  assert.equal(parent.window.baseline, baseline);
  assert.deepEqual(parent.checkpointed(), []);
  assert.deepEqual(await parent.reviewable(), [
    { path: "file.txt", status: "modified", from: "content\n", to: "edited while the task ran\n" },
  ]);
});

// ── Ownership-safe overlap checkpoint tests ──────────────────────────────────

test("selective checkpoint: overlapping pre-wave parent edits + worker edits stay in parent review", async (t) => {
  const parent = await openParentWindow(t, {
    "shared.txt": "original shared\n",
    "shared-deleted.txt": "original deleted\n",
    "worker-only.txt": "original worker\n",
  });
  await writeFile(join(parent.dir, "shared.txt"), "parent edited shared\n", "utf8");
  await writeFile(join(parent.dir, "shared-deleted.txt"), "parent edited deleted\n", "utf8");
  await writeFile(join(parent.dir, "shared-added.txt"), "parent added\n", "utf8");
  const task = await parent.startTask();

  await writeFile(join(parent.dir, "shared.txt"), "worker landed over shared\n", "utf8");
  await rm(join(parent.dir, "shared-deleted.txt"));
  await writeFile(join(parent.dir, "shared-added.txt"), "worker landed over added\n", "utf8");
  await writeFile(join(parent.dir, "worker-only.txt"), "worker landed only\n", "utf8");
  await task.landed(["shared.txt", "shared-deleted.txt", "shared-added.txt", "worker-only.txt"]);

  assert.deepEqual(parent.checkpointed(), [
    { path: "worker-only.txt", status: "modified", from: "original worker\n", to: "worker landed only\n" },
  ]);
  // Every overlap is still reviewed from the parent's original to the final state.
  assert.deepEqual(await parent.reviewable(), [
    { path: "shared-added.txt", status: "added", from: undefined, to: "worker landed over added\n" },
    { path: "shared-deleted.txt", status: "deleted", from: "original deleted\n", to: undefined },
    { path: "shared.txt", status: "modified", from: "original shared\n", to: "worker landed over shared\n" },
  ]);
});

test("selective checkpoint: already-applied overlap path follows same ownership rule", async (t) => {
  const parent = await openParentWindow(t, { "shared.txt": "original\n" });
  await writeFile(join(parent.dir, "shared.txt"), "parent edited\n", "utf8");
  const task = await parent.startTask();

  // The worker produced the parent's exact content, so landing writes nothing.
  await task.landed(["shared.txt"]);

  assert.deepEqual(parent.checkpointed(), []);
  assert.deepEqual(await parent.reviewable(), [
    { path: "shared.txt", status: "modified", from: "original\n", to: "parent edited\n" },
  ]);
});

test("selective checkpoint: a later landing builds on the accumulated baseline but judges ownership from its own start", async (t) => {
  const parent = await openParentWindow(t, {
    "first.txt": "original first\n",
    "first-deleted.txt": "original first deleted\n",
    "both.txt": "original both\n",
    "second.txt": "original second\n",
    "parent.txt": "original parent\n",
  });
  await writeFile(join(parent.dir, "parent.txt"), "parent edited content\n", "utf8");
  // Both tasks start from the same baseline, before either one lands.
  const first = await parent.startTask();
  const second = await parent.startTask();

  await writeFile(join(parent.dir, "first.txt"), "first landed\n", "utf8");
  await rm(join(parent.dir, "first-deleted.txt"));
  await writeFile(join(parent.dir, "first-added.txt"), "first added\n", "utf8");
  await writeFile(join(parent.dir, "both.txt"), "first landed both\n", "utf8");
  await writeFile(join(parent.dir, "temporary.txt"), "first temporary\n", "utf8");
  await first.landed(["first.txt", "first-deleted.txt", "first-added.txt", "both.txt", "temporary.txt"]);

  await writeFile(join(parent.dir, "second.txt"), "second landed content\n", "utf8");
  await writeFile(join(parent.dir, "both.txt"), "second landed over both\n", "utf8");
  await rm(join(parent.dir, "temporary.txt"));
  await second.landed(["second.txt", "both.txt", "temporary.txt"]);

  assert.deepEqual(parent.checkpointed(), [
    { path: "both.txt", status: "modified", from: "original both\n", to: "second landed over both\n" },
    { path: "first-added.txt", status: "added", from: undefined, to: "first added\n" },
    { path: "first-deleted.txt", status: "deleted", from: "original first deleted\n", to: undefined },
    { path: "first.txt", status: "modified", from: "original first\n", to: "first landed\n" },
    { path: "second.txt", status: "modified", from: "original second\n", to: "second landed content\n" },
  ]);
  assert.deepEqual(await parent.reviewable(), [
    { path: "parent.txt", status: "modified", from: "original parent\n", to: "parent edited content\n" },
  ]);
});

// ── Integration error distinct from conflict ─────────────────────────────────

test("integrateWave throws on infrastructure error, not conflict", async () => {
  const artifactDir = await mkTmp("pi-ie-art-");
  const sourceDir = await mkTmp("pi-ie-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const capture = await captureWaveBase({
    cwd: sourceDir,
    maxSnapshotBytes: 1_000_000,
    waveId: "ie-test",
    artifactDir,
  });

  try {
    // Try to integrate with a non-existent commit SHA — should throw.
    await assert.rejects(
      async () => integrateWave(capture, [
        { taskId: "task-0", commitSha: "0000000000000000000000000000000000000000" },
      ]),
      /Worker commit.*is not pinned/,
    );
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── Conflict result retains provenance ───────────────────────────────────────

test("conflict result retains successfullyIntegrated mappings and worktree", async () => {
  const artifactDir = await mkTmp("pi-cp-art-");
  const sourceDir = await mkTmp("pi-cp-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const capture = await captureWaveBase({
    cwd: sourceDir,
    maxSnapshotBytes: 1_000_000,
    waveId: "cp-test",
    artifactDir,
  });

  try {
    // Worker 1: modifies shared.txt
    const worker1 = await createWorkerWorktree(capture, "task-0");
    await writeFile(join(worker1.worktreeRoot, "shared.txt"), "from worker 1\n", "utf8");
    const candidate1 = await normalizeCandidate(capture, worker1.worktreeRoot, "task-0", "Task 0");
    await pinCommit(capture, candidate1.commitSha, { type: "worker", taskId: "task-0" });

    // Worker 2: modifies shared.txt (conflict)
    const worker2 = await createWorkerWorktree(capture, "task-1");
    await writeFile(join(worker2.worktreeRoot, "shared.txt"), "from worker 2\n", "utf8");
    const candidate2 = await normalizeCandidate(capture, worker2.worktreeRoot, "task-1", "Task 1");
    await pinCommit(capture, candidate2.commitSha, { type: "worker", taskId: "task-1" });

    const integrationResult = await integrateWave(capture, [
      { taskId: "task-0", commitSha: candidate1.commitSha },
      { taskId: "task-1", commitSha: candidate2.commitSha },
    ]);

    assert.equal(integrationResult.status, "conflicted");
    assert.ok(integrationResult.worktree, "Worktree should be preserved");
    assert.ok(integrationResult.successfullyIntegrated.length >= 1, "Should have successfully integrated mappings");
    assert.equal(integrationResult.successfullyIntegrated[0].taskId, "task-0");
    assert.ok(integrationResult.conflictingPaths.length > 0, "Should have conflicting paths");
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});

// ── AbortSignal in executeWaveLanding ────────────────────────────────────────

test("executeWaveLanding respects abort signal before source mutation", async () => {
  const artifactDir = await mkTmp("pi-ab-art-");
  const sourceDir = await mkTmp("pi-ab-src-");
  await git(["init", "--quiet"], sourceDir);
  await writeFile(join(sourceDir, "readme.md"), "# hello\n", "utf8");
  await git(["add", "."], sourceDir);
  await git(["commit", "--quiet", "-m", "init"], sourceDir);

  const capture = await captureWaveBase({
    cwd: sourceDir,
    maxSnapshotBytes: 1_000_000,
    waveId: "ab-test",
    artifactDir,
  });

  try {
    // Create a worker with changes.
    const worker = await createWorkerWorktree(capture, "task-0");
    await writeFile(join(worker.worktreeRoot, "new-file.txt"), "new content\n", "utf8");
    const candidate = await normalizeCandidate(capture, worker.worktreeRoot, "task-0", "Task 0");
    await pinCommit(capture, candidate.commitSha, { type: "worker", taskId: "task-0" });

    // Integrate.
    const integrationResult = await integrateWave(capture, [
      { taskId: "task-0", commitSha: candidate.commitSha },
    ]);
    assert.equal(integrationResult.status, "integrated");

    // Plan landing.
    const plan = await planWaveLanding(capture, integrationResult.finalCommitSha, capture.discovery.captureRoot);
    assert.equal(plan.conflicts.length, 0);

    // Abort before landing.
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      executeWaveLanding(plan, capture, controller.signal),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );

    assert.equal(await readFile(join(sourceDir, "readme.md"), "utf8"), "# hello\n");
    await assert.rejects(readFile(join(sourceDir, "new-file.txt")), { code: "ENOENT" });
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  }
});
