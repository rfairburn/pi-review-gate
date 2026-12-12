/**
 * #833: focused read-only regression coverage for the shared checkpoint
 * containment guard (`assertContainedParents`) that selective advance runs
 * around selected untracked capture. The guard refuses parent
 * traversal using the host path separator and refuses parent components
 * redirected by a real symlink (POSIX) or junction (Windows), while
 * ordinary nested, missing-parent, and dot-prefixed paths stay accepted.
 *
 * These cases call the guard directly and observe only: nothing here
 * writes through a redirected path, and every fixture root is removed in
 * scoped teardown.
 */

import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { assertContainedParents } from "../src/checkpoint/content";
import { GitCheckpointError } from "../src/checkpoint/errors";

let tmpCount = 0;
const tmpDirs: string[] = [];

async function mkTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `prg-guard-${++tmpCount}-`));
  tmpDirs.push(dir);
  return dir;
}

after(async () => {
  const failures: unknown[] = [];
  for (const dir of tmpDirs) {
    // rm unlinks symlink/junction entries themselves; it never follows the
    // redirect into the outside fixture. Every owned mkdtemp root is still
    // attempted when one removal fails, and the failures are surfaced.
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "failed to remove owned guard-test temp roots");
  }
});

test("the guard accepts an ordinary nested contained path", async () => {
  const root = await mkTmp();
  await mkdir(join(root, "d", "sub"), { recursive: true });
  await writeFile(join(root, "d", "sub", "f.txt"), "inside bytes\n");
  await assertContainedParents(root, join(root, "d", "sub", "f.txt"));
  // A leaf that does not exist yet is still contained: creation proceeds.
  await assertContainedParents(root, join(root, "d", "sub", "new.txt"));
});

test("the guard accepts missing parents so recursive creation can place the leaf", async () => {
  const root = await mkTmp();
  // No component of this path exists: every intermediate stat misses with
  // ENOENT and the walk stops there — the guard never invents a refusal.
  await assertContainedParents(root, join(root, "missing", "deeper", "file.txt"));
});

test("the guard accepts top-level names that merely begin with dots", async () => {
  const root = await mkTmp();
  await writeFile(join(root, "..env"), "dot-dot env\n");
  await mkdir(join(root, ".hidden"), { recursive: true });
  await assertContainedParents(root, join(root, "..env"));
  // `...` is refused or accepted by lexical parent analysis alone: the guard
  // lstats parent components, never the leaf, so the acceptance needs no
  // all-dot file on disk — creating one would only couple this test to
  // platform-specific pathname creation.
  await assertContainedParents(root, join(root, "..."));
  await assertContainedParents(root, join(root, ".hidden", "deep", "file"));
});

test("the guard refuses a parent traversal spelled with the host separator", async () => {
  const parent = await mkTmp();
  const root = join(parent, "repo");
  const outside = join(parent, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  const sentinel = join(outside, "secret.txt");
  await writeFile(sentinel, "outside bytes\n");

  // `join` normalizes to the real outside path, so `relative(root, target)`
  // returns a parent link spelled with THIS host's separator — on Windows
  // `..\outside\secret.txt`, which a forward-slash-only traversal check
  // reads as one harmless segment and lets through.
  const target = join(root, "..", "outside", "secret.txt");
  await assert.rejects(assertContainedParents(root, target), (error: unknown) =>
    error instanceof GitCheckpointError
    && error.reason === "restore_path_conflict"
    && /escapes the repository root/.test(error.message));
  // Read-only: the outside file was never followed, rewritten, or removed.
  assert.equal(await readFile(sentinel, "utf8"), "outside bytes\n");

  // The repository root's own parent is refused the same way.
  await assert.rejects(assertContainedParents(root, join(root, "..")), (error: unknown) =>
    error instanceof GitCheckpointError && error.reason === "restore_path_conflict");
});

test("the guard refuses a parent directory redirected outside the repository", async () => {
  const parent = await mkTmp();
  const root = join(parent, "repo");
  const outside = join(parent, "outside");
  await mkdir(join(root, "d"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "d", "f.txt"), "inside bytes\n");
  const sentinel = join(outside, "f.txt");
  await writeFile(sentinel, "outside bytes\n");

  // Replace the contained parent directory with a real host redirect: a
  // symlink on POSIX, and on Windows a junction with an absolute target —
  // the unprivileged reparse-point form that follows writes just like a
  // symlink.
  await rm(join(root, "d"), { recursive: true, force: true });
  await symlink(outside, join(root, "d"), process.platform === "win32" ? "junction" : "dir");

  await assert.rejects(assertContainedParents(root, join(root, "d", "f.txt")), (error: unknown) =>
    error instanceof GitCheckpointError
    && error.reason === "restore_path_conflict"
    && /is a symlink; refusing to write through it/.test(error.message));

  // The guard only lstat-ed the component: the owned redirect is still a
  // link, and the file behind it is untouched — no write followed it.
  assert.ok((await lstat(join(root, "d"))).isSymbolicLink(), "the owned parent link must remain a link");
  assert.equal(await readFile(sentinel, "utf8"), "outside bytes\n");
});
