/**
 * #1207: NTFS file ids can exceed 2^53, where two different files round to one
 * JavaScript number. Every case uses real files on the host's own filesystem while
 * `roundFileIds` makes all their ids round to the same number, so no case depends
 * on which ids the filesystem assigned.
 *
 * Change times are no substitute for the id: a file keeps its own when the
 * directory above it is swapped, and files written together can share one.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, writeFileSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { performApplyPatchRequest } from "../src/apply-patch/request";
import { createWorkspaceSnapshot } from "../src/capture";
import { armGitCheckpoint } from "../src/checkpoint/arm";
import { compareToGitCheckpoint } from "../src/checkpoint/compare";
import { fileIdOf, isStoredFileId, sameFileId, type FileId } from "../src/exact-file-stat";
import { captureReviewCheckpoint, changedRawCheckpointPaths } from "../src/review-checkpoint";
import { ProfileRegistry } from "../src/session-host/profiles";
import { roundFileIds } from "./helpers/rounded-file-ids";

const fsp = require("node:fs/promises") as typeof import("node:fs/promises");

/** A whole second survives utimes exactly, so both files report one mtime. */
const MTIME = new Date(1_700_000_000_000);

async function fixture(t: TestContext): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "prg-file-ids-")));
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = dirname(root);
  t.after(async () => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    await fs.rm(root, { recursive: true, force: true });
  });
  const workspace = join(root, "workspace");
  await fs.mkdir(workspace);
  return workspace;
}

/** Substituted ids for the rest of this test. */
function withRoundedIds(t: TestContext, options?: { tieChangeTimes: boolean }): void {
  const restore = roundFileIds(options);
  t.after(restore);
}

async function writeDated(path: string, contents: string): Promise<void> {
  await fs.writeFile(path, contents, "utf8");
  await fs.utimes(path, MTIME, MTIME);
}

/**
 * Rename a different file over `path` that keeps its size, mode, and mtime, and
 * prove with the host's own stats that those fields cannot tell the two apart.
 */
async function replaceInPlace(path: string, contents: string): Promise<void> {
  const before = lstatSync(path, { bigint: true });
  const incoming = join(dirname(dirname(path)), "incoming");
  await writeDated(incoming, contents);
  await fs.rename(incoming, path);
  const after = lstatSync(path, { bigint: true });
  for (const field of ["size", "mode", "mtimeNs"] as const) {
    assert.equal(after[field], before[field], `fixture: the replacement keeps ${field}`);
  }
  assert.notEqual(after.ino, before.ino, "fixture: the replacement is a different file");
  assert.equal(Number(after.ino), Number(before.ino), "fixture: both ids round to one number");
}

/** Same-size files in `sub` and `other`, dated alike. */
async function writeTwins(root: string, contents: readonly [string, string]): Promise<void> {
  for (const [i, dir] of ["sub", "other"].entries()) {
    mkdirSync(join(root, dir));
    await writeDated(join(root, dir, "file.txt"), contents[i]!);
  }
  const [a, b] = ["sub", "other"].map((dir) => lstatSync(join(root, dir, "file.txt"))) as [Stats, Stats];
  for (const field of ["ino", "size", "mode", "mtimeMs", "ctimeMs"] as const) {
    assert.equal(a[field], b[field], `fixture: number-valued ${field} cannot tell the files apart`);
  }
}

function initRepository(root: string): void {
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, stdio: "pipe" });
  };
  git("init", "-q", "--template=");
  git("commit", "-q", "--allow-empty", "-m", "base");
}

/** Put `other` where `sub` was. The files inside are never touched. */
async function swapDirectories(root: string): Promise<void> {
  await fs.rename(join(root, "sub"), join(dirname(root), "retired"));
  await fs.rename(join(root, "other"), join(root, "sub"));
}

test("ApplyPatch refuses to overwrite a replacement whose id rounds to the original's", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t);
  const target = join(root, "race.txt");
  await writeDated(target, "one\ntwo\n");
  // The replacement lands after staging and before the commit rename.
  const chmod = fsp.chmod;
  t.after(() => { fsp.chmod = chmod; });
  let replaced = false;
  fsp.chmod = async (path, mode) => {
    if (!replaced && String(path).endsWith(".tmp")) {
      replaced = true;
      await replaceInPlace(target, "ONE\nTWO\n");
    }
    return chmod(path, mode);
  };
  const result = await performApplyPatchRequest(root, [{ type: "update_file", path: "race.txt", diff: "-two\n+2\n" }]);
  assert.ok(replaced, "fixture: the replacement landed during staging");
  assert.match(result.failed?.error ?? "", /changed after validation; refusing to overwrite concurrent edits/);
  assert.equal(await fs.readFile(target, "utf8"), "ONE\nTWO\n", "the concurrent file survives");
});

test("raw checkpoint capture refuses a parent directory swapped for one with a rounded id", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t);
  // One file linked into both directories keeps its own identity across the swap,
  // so only the parent directory's id can show it.
  for (const dir of ["sub", "other"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "sub", "file.txt"), "linked\n");
  await fs.link(join(root, "sub", "file.txt"), join(root, "other", "file.txt"));
  const target = join(root, "sub", "file.txt");
  const open = fsp.open;
  let swapped = false;
  fsp.open = async (path, ...rest) => {
    if (!swapped && path === target) {
      swapped = true;
      await fs.rename(join(root, "sub"), join(root, "retired"));
      await fs.rename(join(root, "other"), join(root, "sub"));
    }
    return open(path, ...rest);
  };
  const agentDir = join(dirname(root), "agent");
  await fs.mkdir(agentDir);
  // Undone here, not in a later hook: it wraps the id substitution's own open.
  const captured = await captureReviewCheckpoint(root, "window", { scope: { agentDir, sessionId: "file-ids" } })
    .finally(() => { fsp.open = open; });
  assert.ok(swapped, "fixture: the swap landed during the capture");
  assert.equal(captured.status, "failed");
  if (captured.status === "failed") assert.match(captured.detail ?? "", /parent raced: sub\/file\.txt/);
});

test("profiles with independent config files are admitted when their ids round to one number", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t);
  const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
  const admissions = ["a", "b"].map((name) => {
    const workspace = join(root, `workspace-${name}`);
    const profile = join(root, `profile-${name}`);
    mkdirSync(workspace);
    mkdirSync(profile);
    writeFileSync(join(profile, "review-gate.json"), JSON.stringify({ enabled: true }), { mode: 0o600 });
    return registry.prepare({ workspace, profile });
  });
  for (const admission of admissions) admission.release();
});

test("a raw checkpoint reports a replacement whose id rounds to the original's", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t, { tieChangeTimes: true });
  const target = join(root, "file.txt");
  await writeDated(target, "before\n");
  const agentDir = join(dirname(root), "agent");
  await fs.mkdir(agentDir);
  const options = { scope: { agentDir, sessionId: "file-ids" } };
  const captured = await captureReviewCheckpoint(root, "window", options);
  assert.ok(captured.status === "ok" && captured.value.kind === "raw", JSON.stringify(captured));
  const unchanged = await changedRawCheckpointPaths(root, captured.value, options);
  assert.ok(unchanged.status === "ok", JSON.stringify(unchanged));
  assert.deepEqual([...unchanged.value], []);
  await replaceInPlace(target, "after!\n");
  const changed = await changedRawCheckpointPaths(root, captured.value, options);
  assert.ok(changed.status === "ok", JSON.stringify(changed));
  assert.deepEqual([...changed.value], ["file.txt"]);
});

test("a Git checkpoint reports an untracked replacement whose id rounds to the original's", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t, { tieChangeTimes: true });
  initRepository(root);
  const target = join(root, "file.txt");
  await writeDated(target, "before\n");
  const armed = await armGitCheckpoint(root, "window");
  assert.ok(armed.status === "ok", JSON.stringify(armed));
  await replaceInPlace(target, "after!\n");
  const compared = await compareToGitCheckpoint(root, armed.value.encoded);
  assert.ok(compared.status === "ok", JSON.stringify(compared));
  assert.deepEqual(compared.value.untrackedModified, ["file.txt"]);
});

test("snapshot reuse re-reads a replacement whose id rounds to the original's", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t, { tieChangeTimes: true });
  const target = join(root, "file.txt");
  await writeDated(target, "before\n");
  const options = { maxFileBytes: 1024, maxSnapshotBytes: 1024 };
  const before = await createWorkspaceSnapshot(root, options);
  assert.equal(before.files.get("file.txt")?.content, "before\n");
  await replaceInPlace(target, "after!\n");
  const after = await createWorkspaceSnapshot(root, { ...options, reuseUnchangedFrom: before });
  assert.equal(after.files.get("file.txt")?.content, "after!\n");
});

test("a raw checkpoint reports files behind a swapped parent directory", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t, { tieChangeTimes: true });
  await writeTwins(root, ["before\n", "after!\n"]);
  const agentDir = join(dirname(root), "agent");
  await fs.mkdir(agentDir);
  const options = { scope: { agentDir, sessionId: "file-ids" } };
  const captured = await captureReviewCheckpoint(root, "window", options);
  assert.ok(captured.status === "ok" && captured.value.kind === "raw", JSON.stringify(captured));
  await swapDirectories(root);
  const changed = await changedRawCheckpointPaths(root, captured.value, options);
  assert.ok(changed.status === "ok", JSON.stringify(changed));
  assert.deepEqual([...changed.value].sort(), ["other/file.txt", "sub/file.txt"]);
});

test("a Git checkpoint reports untracked files behind a swapped parent directory", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t, { tieChangeTimes: true });
  initRepository(root);
  await writeTwins(root, ["before\n", "after!\n"]);
  const armed = await armGitCheckpoint(root, "window");
  assert.ok(armed.status === "ok", JSON.stringify(armed));
  await swapDirectories(root);
  const compared = await compareToGitCheckpoint(root, armed.value.encoded);
  assert.ok(compared.status === "ok", JSON.stringify(compared));
  assert.deepEqual(compared.value.untrackedModified, ["sub/file.txt"]);
});

test("snapshot reuse re-reads files behind a swapped parent directory", async (t) => {
  const root = await fixture(t);
  withRoundedIds(t, { tieChangeTimes: true });
  await writeTwins(root, ["before\n", "after!\n"]);
  const options = { maxFileBytes: 1024, maxSnapshotBytes: 1024 };
  const before = await createWorkspaceSnapshot(root, options);
  await swapDirectories(root);
  const after = await createWorkspaceSnapshot(root, { ...options, reuseUnchangedFrom: before });
  assert.equal(after.files.get("sub/file.txt")?.content, "after!\n");
});

test("stored ids stay exact through JSON, and ids an earlier version rounded still match", () => {
  const [first, second] = [2n ** 60n + 1n, 2n ** 60n + 2n].map((id) => JSON.parse(JSON.stringify(fileIdOf(id)))) as [FileId, FileId];
  assert.ok(isStoredFileId(first) && isStoredFileId(second));
  assert.equal(sameFileId(first, second), false);
  assert.equal(sameFileId(first, fileIdOf(2n ** 60n + 1n)), true);
  const legacy = Number(2n ** 60n + 1n);
  assert.ok(isStoredFileId(legacy));
  assert.equal(sameFileId(fileIdOf(2n ** 60n + 1n), legacy), true, "an older record is not reported as modified");
  assert.equal(sameFileId(fileIdOf(2n ** 61n), legacy), false);
  assert.equal(fileIdOf(42n), 42, "ids that fit a number keep their stored form");
  for (const invalid of ["42", "0", "01152921504606846977", "18446744073709551616", "", -1, NaN, null, 1n]) {
    assert.equal(isStoredFileId(invalid), false, String(invalid));
  }
});

test("an id with the top bit set, which Node reports as negative, is stored unsigned and exact", () => {
  const signed = -(2n ** 63n) + 5n;
  const id = fileIdOf(signed);
  assert.equal(id, String(2n ** 63n + 5n));
  assert.ok(isStoredFileId(id), "a record holding it loads again");
  assert.equal(sameFileId(id, fileIdOf(signed + 1n)), false);
  assert.equal(sameFileId(id, Number(2n ** 63n + 5n)), true, "an older record is not reported as modified");
});
