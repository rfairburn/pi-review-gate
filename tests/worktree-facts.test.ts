import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { WaveCaptureResult } from "../src/execution/wave-repository";
import { assertWorktreeBelongsToRepo } from "../src/execution/wave-worker";
import { readDetachedWorktreeFacts } from "../src/execution/worktree-facts";
import { createCommittedRepository } from "./helpers/repository-copies";

const execFileAsync = promisify(execFile);
const gitIn = (cwd: string) => async (args: string[]): Promise<string> =>
  (await execFileAsync("git", args, { cwd })).stdout.trim();

test("one Git process reads the same worktree facts as separate questions, only while HEAD is detached", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-worktree-facts-")));
  try {
    const source = join(root, "source");
    const worktree = join(root, "work tree");
    await mkdir(source);
    await createCommittedRepository(source, { "a.txt": "a\n" });
    await gitIn(source)(["worktree", "add", "--quiet", "--detach", worktree]);
    const git = gitIn(worktree);
    const capture = { waveRoot: root, repositoryPath: join(source, ".git"), baseCommit: await git(["rev-parse", "HEAD"]) } as WaveCaptureResult;

    const facts = await readDetachedWorktreeFacts(git);
    assert.deepEqual(facts, {
      topLevel: await git(["rev-parse", "--show-toplevel"]),
      commonDir: await git(["rev-parse", "--git-common-dir"]),
      head: await git(["rev-parse", "HEAD"]),
    });
    assert.equal(await realpath(resolve(worktree, facts!.topLevel)), worktree);
    await assertWorktreeBelongsToRepo(worktree, capture);

    // Every refusal still names its own reason.
    await assert.rejects(assertWorktreeBelongsToRepo(worktree, { ...capture, repositoryPath: source }), /does not belong to the private repository/);
    await mkdir(join(worktree, "inside"));
    await assert.rejects(assertWorktreeBelongsToRepo(join(worktree, "inside"), capture), /is not a Git top-level/);
    await git(["switch", "--quiet", "-c", "attached"]);
    assert.equal(await readDetachedWorktreeFacts(git), undefined);
    await assert.rejects(assertWorktreeBelongsToRepo(worktree, capture), /must use detached HEAD \(on branch "attached"\)/);

    const unborn = join(root, "unborn");
    await mkdir(unborn);
    await gitIn(unborn)(["init", "--quiet"]);
    assert.equal(await readDetachedWorktreeFacts(gitIn(unborn)), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unexpected worktree answers are left to the separate questions", async () => {
  const head = "a".repeat(40);
  const read = (out: string) => readDetachedWorktreeFacts(async () => out);
  assert.deepEqual(await read(`/w\n/r\n${head}\nHEAD`), { topLevel: "/w", commonDir: "/r", head });
  for (const out of ["", `/w\n/r\n${head}`, `/w\npart\n/r\n${head}\nHEAD`, `/w\n/r\n${head}\nrefs/heads/main`, "/w\n/r\nHEAD\nHEAD"]) {
    assert.equal(await read(out), undefined, JSON.stringify(out));
  }
  assert.equal(await readDetachedWorktreeFacts(async () => { throw new Error("git failed"); }), undefined);
});
