import assert from "node:assert/strict";
import { execFile, execFileSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { after, test } from "node:test";
import {
  armGitCheckpoint,
  advanceGitCheckpoint,
  compareToGitCheckpoint,
  compareGitCheckpoints,
  checkpointRefForWindow,
  coreFilemodeOverrideFor,
  decodeGitCheckpointDescriptor,
  decodeGitCheckpointRecord,
  encodeGitCheckpointDescriptor,
  encodeGitCheckpointRecord,
  GIT_CHECKPOINT_RECORD_FORMAT,
  GitCheckpointError,
  isStrictBase64,
  loadGitCheckpoint,
  releaseGitCheckpointPin,
  verifyGitCheckpointPin,
  type GitCheckpointDescriptor,
  type GitCheckpointReleaseOptions,
} from "../src/git-checkpoint";
import { resolveRepo } from "../src/checkpoint/audit";
import { buildArmedTrees } from "../src/checkpoint/trees";
import { compareReviewCheckpoints } from "../src/review-checkpoint";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { buildOrCopyRepository } from "./helpers/repository-copies";

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

/**
 * The mode bits `stat` reports on this host for a fixture file the test
 * created and chmod'ed to `0o644`, as seen on the live worktree side of a
 * comparison. This is the expected observed result, not a request and not an
 * access control claim: native Windows derives `stat` mode bits for a regular
 * file from its read-only attribute rather than from the file's ACL, so a
 * writable regular file reports `0o666`. POSIX keeps the exact `0o644`
 * observation.
 */
const EXPECTED_HOST_WORKTREE_MODE = process.platform === "win32" ? 0o666 : 0o644;

/**
 * The same host observation for untracked snapshot modes of a fixture file the
 * test created WITHOUT a chmod. They are recorded from `lstat` at arm time and
 * keep their type bits: native Windows reports `0o100666` for a writable
 * regular file, POSIX `0o666` masked by the process umask (`0o100644` under
 * 0022, `0o100664` under the Ubuntu default 0002, #1045).
 */
const EXPECTED_HOST_SNAPSHOT_MODE = process.platform === "win32" ? 0o100666 : 0o100000 | (0o666 & ~process.umask());

/**
 * The permission bits this host reports (live `stat` and untracked-snapshot
 * `lstat` alike) for a fixture file the test created and explicitly chmod'ed
 * to the writable `bits`. Native Windows derives mode bits from the read-only
 * attribute only, so a writable regular file reports `0o666` no matter which
 * writable bits the chmod requested; POSIX reports the exact pinned bits.
 * This is the genuine host observation, never a normalization of it.
 */
function expectedPinnedHostModeBits(bits: number): number {
  return process.platform === "win32" ? 0o666 : bits;
}

/**
 * The same pinned-file observation for untracked snapshot modes, which keep
 * their type bits: native Windows reports `0o100666` for a writable regular
 * file, POSIX the exact `0o100000 | bits` the chmod pinned.
 */
function expectedPinnedHostSnapshotMode(bits: number): number {
  return 0o100000 | expectedPinnedHostModeBits(bits);
}

/**
 * The link type for a redirected parent directory the host can actually
 * create: a real POSIX directory symlink, or a real Windows directory
 * JUNCTION (a Windows directory symlink needs privileges this fixture
 * does not claim). Node's `lstat` reports both as symbolic links and
 * follows neither, so the product's no-follow parent checks see a real
 * redirected parent on either host. No substitution is made for file
 * or `..` link semantics.
 */
function directoryLinkType(): "junction" | "dir" {
  return process.platform === "win32" ? "junction" : "dir";
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: repo, env: GIT_ENV });
  return stdout;
}

/** Run a git command that may exit non-zero; returns { code, stdout, stderr }. */
async function gitTolerant(repo: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, { cwd: repo, env: GIT_ENV });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

/**
 * Like git(), but re-reads process.env on every call so GIT_CONFIG_* values
 * pinned mid-test (see withPinnedSystemConfig) actually reach the command.
 */
async function gitLive(repo: string, ...args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@test.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@test.com",
  };
  const { stdout } = await execFileAsync("git", args, { cwd: repo, env });
  return stdout;
}

/** Recursively collect file bytes under a directory as relative path → Buffer. */
async function collectFiles(dir: string, prefix = ""): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out; // directory absent → empty snapshot
  }
  for (const entry of entries) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [key, value] of await collectFiles(join(dir, entry.name), rel)) out.set(key, value);
    } else if (entry.isFile()) {
      out.set(rel, await readFile(join(dir, entry.name)));
    }
  }
  return out;
}

type WorktreeSnapshotEntry = { kind: "directory" | "file" | "symlink"; mode: number; bytes?: Buffer; target?: string };

/** Snapshot exact non-.git worktree bytes, entry types, and modes for read-only checks. */
async function snapshotWorktree(dir: string, prefix = ""): Promise<Map<string, WorktreeSnapshotEntry>> {
  const out = new Map<string, WorktreeSnapshotEntry>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (prefix === "" && entry.name === ".git") continue;
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const absolute = join(dir, entry.name);
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) out.set(rel, { kind: "symlink", mode: info.mode, target: await readlink(absolute) });
    else if (info.isDirectory()) {
      out.set(rel, { kind: "directory", mode: info.mode });
      for (const [key, value] of await snapshotWorktree(absolute, rel)) out.set(key, value);
    } else if (info.isFile()) out.set(rel, { kind: "file", mode: info.mode, bytes: await readFile(absolute) });
  }
  return out;
}

let tmpCount = 0;
const tmpDirs: string[] = [];

async function mkTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `prg193-${++tmpCount}-`));
  tmpDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tmpDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** Fresh repo with a committed README and a large clean file. */
async function initRepo(): Promise<string> {
  const repo = await mkTmp();
  await buildOrCopyRepository("initial", repo, async () => {
    await git(repo, "init", "-q");
    await writeFile(join(repo, "README.md"), "# test\n");
    await writeFile(join(repo, "large-clean.bin"), randomBytes(1024 * 1024));
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
  });
  return repo;
}

async function commitAll(repo: string, message: string): Promise<void> {
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", message);
}

function indexPath(repo: string): string {
  return join(repo, ".git", "index");
}

/** Force a stat-identical same-size rewrite whose cached mtime predates a fresh index copy. */
async function racyRewrite(repo: string, path: string, bytes: Buffer | string, beforeRewrite?: () => Promise<void>): Promise<void> {
  const absolute = join(repo, path);
  await git(repo, "config", "core.trustctime", "false");
  // Git's cached stat must have exactly representable mtime on filesystems
  // where fs.utimes rounds to milliseconds.
  const fixed = new Date((Math.floor(Date.now() / 1000) - 60) * 1000);
  await utimes(absolute, fixed, fixed);
  await git(repo, "add", "--", path);
  const cached = await stat(absolute);
  assert.equal(Buffer.byteLength(bytes), cached.size);
  await beforeRewrite?.();
  // A deliberately old index mtime models the coarse-timestamp racy window,
  // without depending on test runner scheduling or filesystem clock precision.
  await utimes(indexPath(repo), new Date(cached.mtimeMs - 2000), new Date(cached.mtimeMs - 2000));
  await writeFile(absolute, bytes);
  await utimes(absolute, cached.atime, cached.mtime);
  assert.equal((await stat(absolute)).mtimeMs, cached.mtimeMs);
}

/** Head of the current branch (full oid). */
async function headOid(repo: string): Promise<string> {
  return (await git(repo, "rev-parse", "HEAD")).trim();
}

/** The real Git command production uses by default — no replacement executable. */
const GIT_COMMAND = "git";

type TestSpawn = (file: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;

interface GitSpawnRecord {
  /** The exact argv array production passed to the observed spawn, in order. */
  readonly argv: readonly string[];
  /** The same argv joined with single spaces, as a shell logged `$*`. */
  readonly command: string;
  /** The alternate index the observed command was given, when it had one. */
  readonly indexFile?: string;
}

interface GitSpawnObserver {
  /** One entry per observed real Git spawn, in launch order. */
  readonly records: GitSpawnRecord[];
  install(): void;
  restore(): void;
}

/**
 * Observe the checkpoint code's own real Git spawns for one measured operation.
 *
 * Production `runGit`/`runGitWithInput` read `spawn` as a property of the
 * CommonJS `node:child_process` exports object on every call, so a scoped
 * replacement on that object sees the child production actually spawns — the
 * same seam tests/codex-stdin-error.test.ts and tests/git-run-abort.test.ts
 * use. The observer forwards the exact argv, cwd, env, and stdio it received
 * and returns that real child synchronously, so the Git run, its pipes, its
 * real exit, and production's own event wiring are unchanged; it records only
 * the checkpoint's own Git command IN THIS FIXTURE'S OWN REPOSITORY — the
 * repository root production resolves once and passes as the cwd of every
 * checkpoint command — so no other repository's Git can enter the counts, and
 * it never fabricates an exit code, a stream, or an event. `onLaunch` runs
 * synchronously right after the real launch so a caller can witness state at
 * launch time; it never asserts and never alters the child. Install tightly
 * around the measured operation and restore in `finally` once that operation
 * has settled.
 */
function observeGitSpawns(
  gitCommand: string,
  repoRoot: string,
  onLaunch?: (record: GitSpawnRecord) => void,
): GitSpawnObserver {
  // The raw CJS exports object, not a namespace import, whose bindings are
  // getter-only: run-git.ts resolves spawn through this shared module object.
  const childProcessExports = require("node:child_process") as { spawn: TestSpawn };
  const realSpawn = childProcessExports.spawn;
  const records: GitSpawnRecord[] = [];
  // `resolveRepo` computes `resolve(root)` once and uses it as the cwd of
  // every checkpoint command, so this is the exact spelling production passes.
  const ownedCwd = resolve(repoRoot);
  return {
    records,
    install: () => {
      childProcessExports.spawn = ((file, args, options) => {
        const child = realSpawn(file, args, options);
        // Observation happens after the real child exists and must not change
        // or delay it: no assertion, no throw, no fabricated event.
        try {
          if (file !== gitCommand || options?.cwd !== ownedCwd) return child;
          const indexFile = typeof options?.env?.GIT_INDEX_FILE === "string" ? options.env.GIT_INDEX_FILE : undefined;
          const argv = args ?? [];
          const record: GitSpawnRecord = {
            argv,
            command: argv.join(" "),
            ...(indexFile === undefined ? {} : { indexFile }),
          };
          records.push(record);
          onLaunch?.(record);
        } catch { /* an observer fault must never reach the real Git child */ }
        return child;
      }) as TestSpawn;
    },
    restore: () => { childProcessExports.spawn = realSpawn; },
  };
}

/**
 * True only for the observed worktree-diff command and its owned alternate
 * index copy: the real `diff … --name-only` argv plus the `compare-index-diff-`
 * basename production gives that copy, never a bare path substring.
 */
function isWorktreeDiffLaunch(record: GitSpawnRecord): record is GitSpawnRecord & { indexFile: string } {
  return record.indexFile !== undefined
    && record.argv.includes("diff")
    && record.argv.includes("--name-only")
    && basename(record.indexFile).startsWith("compare-index-diff-");
}

/** Run one measured operation with `observer` installed, restoring it in `finally`. */
async function withGitSpawnsObserved<T>(observer: GitSpawnObserver, operation: () => Promise<T>): Promise<T> {
  observer.install();
  try {
    return await operation();
  } finally {
    observer.restore();
  }
}

test("arm produces a small durable record and leaves index/worktree untouched", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "notes-tracked.txt"), "tracked base\n");
  await commitAll(repo, "add notes");
  // Tracked-but-ignored log.txt: tracked FIRST, then ignored.
  await writeFile(join(repo, "log.txt"), "log v1\n");
  await commitAll(repo, "add log");
  await writeFile(join(repo, ".gitignore"), "secret*\nlog.txt\n");
  await commitAll(repo, "ignore rules");
  // Now the armed dirty state: one staged change, one unstaged change.
  await writeFile(join(repo, "README.md"), "# test\nstaged line\n");
  await git(repo, "add", "README.md");
  await writeFile(join(repo, "notes-tracked.txt"), "tracked base\nunstaged line\n");
  // Untracked + ignored-untracked.
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");
  await writeFile(join(repo, "secret.txt"), "ignored secret\n");

  const base = await headOid(repo);
  const indexBefore = await readFile(indexPath(repo));
  const statusBefore = await git(repo, "status", "--porcelain");

  const result = await armGitCheckpoint(repo, "window-arm-small");
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const { record, stats } = result.value;

  // The large clean file must not be retained: record is far smaller than it.
  assert.ok(stats.recordBytes < 50 * 1024, `record too large: ${stats.recordBytes}`);
  assert.equal(record.base, base);
  assert.equal(record.ref, checkpointRefForWindow("window-arm-small"));
  // Only the non-ignored untracked path is captured.
  assert.deepEqual(record.untracked.map((e) => e.path), ["notes.txt"]);
  assert.equal(Buffer.from(record.untracked[0]!.contentB64!, "base64").toString("utf8"), "untracked baseline\n");
  // Both patches are present and binary-safe base64.
  const staged = Buffer.from(record.stagedPatchB64, "base64").toString("utf8");
  assert.match(staged, /README\.md/);
  const unstaged = Buffer.from(record.unstagedPatchB64, "base64").toString("utf8");
  assert.match(unstaged, /notes-tracked\.txt/);

  // Capture left the index bytes and worktree state untouched.
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
});

test("native Windows Git checkpoint arms and reloads despite directory fsync EPERM", { skip: process.platform !== "win32" }, async () => {
  const repo = await initRepo();
  const arm = await armGitCheckpoint(repo, "windows-directory-fsync");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? arm.detail : "");
  if (arm.status !== "ok") return;
  const loaded = await loadGitCheckpoint(repo, arm.value.descriptor);
  assert.equal(loaded.status, "ok", loaded.status !== "ok" ? loaded.detail : "");
});

test("native Windows Git checkpoint arms, loads, and releases in unborn repositories", { skip: process.platform !== "win32" }, async () => {
  const repo = await mkTmp();
  await git(repo, "init", "-q");
  const arm = await armGitCheckpoint(repo, "windows-unborn-empty");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? arm.detail : "");
  if (arm.status !== "ok") return;
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "ok");
  const released = await releaseGitCheckpointPin(repo, arm.value.descriptor.windowId, {
    expectedBase: arm.value.descriptor.base,
    armId: arm.value.descriptor.armId,
  });
  assert.equal(released.status, "ok", JSON.stringify(released));
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "failed");
});

test("native Windows Git checkpoint arms and reloads after a new untracked file", { skip: process.platform !== "win32" }, async () => {
  const repo = await initRepo();
  const before = await armGitCheckpoint(repo, "windows-before-edit");
  assert.equal(before.status, "ok", before.status !== "ok" ? before.detail : "");
  const path = join(repo, "test.txt");
  const text = "Lorem ipsum dolor sit amet.\n\nConsectetur adipiscing elit.\n";
  await writeFile(path, text);
  const after = await armGitCheckpoint(repo, "windows-after-edit");
  if (after.status !== "ok") {
    const pre = await lstat(path);
    const handle = await open(path, "r");
    let opened;
    try { opened = await handle.stat(); } finally { await handle.close(); }
    const post = await lstat(path);
    const identities = [pre, opened, post].map(({ dev, ino, size, mtimeMs, ctimeMs, mode }) => ({ dev, ino, size, mtimeMs, ctimeMs, mode }));
    assert.fail(`${after.reason}: ${after.detail}; stat identities: ${JSON.stringify(identities)}`);
  }
  assert.deepEqual(after.value.record.untracked.map((entry) => entry.path), ["test.txt"]);
  assert.equal(Buffer.from(after.value.record.untracked[0]!.contentB64!, "base64").toString("utf8"), text);
  const next = await armGitCheckpoint(repo, "windows-next-prompt");
  assert.equal(next.status, "ok", next.status !== "ok" ? next.detail : "");
  if (next.status === "ok") {
    assert.equal(Buffer.from(next.value.record.untracked[0]!.contentB64!, "base64").toString("utf8"), text);
  }
});

test("the pin keeps the armed base alive after HEAD moves, gc --prune=now, and a fresh process", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f1.txt"), "one\n");
  await commitAll(repo, "base f1");
  const armedF1 = "one\nstaged\nunstaged\n";
  await writeFile(join(repo, "f1.txt"), "one\nstaged\n");
  await git(repo, "add", "f1.txt");
  await writeFile(join(repo, "f1.txt"), armedF1);
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");

  const arm = await armGitCheckpoint(repo, "window-gc");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const recordFile = join(await mkTmp(), "record.json");
  await writeFile(recordFile, arm.value.encoded);
  const base = arm.value.record.base;
  // Independent capture oracle: each recorded patch half must equal the
  // fixture's own reference Git diff for the armed state.
  assert.equal(Buffer.from(arm.value.record.stagedPatchB64, "base64").toString("utf8"), await git(repo, "diff", "--cached", "--binary", base));
  assert.equal(Buffer.from(arm.value.record.unstagedPatchB64, "base64").toString("utf8"), await git(repo, "diff", "--binary"));

  // Move HEAD forward and run an aggressive GC. The owned pin ref must keep
  // the baseline commit alive. Commit ONLY f1.txt so the untracked
  // baseline stays untracked and the fresh-process expectations hold.
  await writeFile(join(repo, "f1.txt"), "moved\n");
  await git(repo, "commit", "--only", "-q", "-m", "move head", "--", "f1.txt");
  assert.notEqual(await headOid(repo), base);
  await git(repo, "gc", "--prune=now", "-q");
  const baseStillPresent = await gitTolerant(repo, "cat-file", "-e", `${base}^{commit}`);
  assert.equal(baseStillPresent.code, 0, "pin ref failed to keep the base commit alive through gc");

  // Drift the untracked baseline so the fresh-process comparison has an
  // untracked delta whose old side can only come from the persisted record.
  await writeFile(join(repo, "notes.txt"), "newer notes\n");

  // Verify from a FRESH node process using only the durable record file:
  // the persisted record must still pass the pin and generation gates and
  // reconstruct the exact armed baseline bytes in its comparison — the
  // checkpoint is usable after the restart, not merely decodable.
  const modulePath = join(__dirname, "..", "src", "git-checkpoint.js");
  const resultFile = join(await mkTmp(), "result.json");
  const childScript = [
    "const m = require(process.argv[1]);",
    "const fs = require('fs');",
    "(async () => {",
    "  const encoded = fs.readFileSync(process.argv[2], 'utf8');",
    "  const cmp = await m.compareToGitCheckpoint(process.argv[3], encoded, {}, true);",
    "  if (cmp.status !== 'ok') { fs.writeFileSync(process.argv[4], JSON.stringify(cmp)); process.exit(1); }",
    "  fs.writeFileSync(process.argv[4], JSON.stringify({",
    "    ok: true,",
    "    tracked: cmp.value.trackedChanges.map((c) => ({ path: c.path, oldBytes: c.oldBytes ? Buffer.from(c.oldBytes).toString('base64') : null })),",
    "    untracked: cmp.value.untrackedChanges.map((c) => ({ path: c.path, change: c.change, oldContent: c.old && c.old.content ? Buffer.from(c.old.content).toString('base64') : null })),",
    "  }));",
    "})().catch((e) => { console.error(e); process.exit(2); });",
  ].join("\n");
  let childCode = 0;
  try {
    execFileSync(process.execPath, ["-e", childScript, modulePath, recordFile, repo, resultFile], { stdio: "pipe" });
  } catch (error) {
    const err = error as { code?: number | string };
    childCode = typeof err.code === "number" ? err.code : 1;
  }
  assert.equal(childCode, 0, `fresh-process record comparison failed: ${await readFile(resultFile, "utf8").catch(() => "?")}`);

  // The persisted checkpoint still reconstructs its exact baseline after
  // the HEAD move and aggressive GC: the comparison's old side —
  // materialized only from the record's patches and the pinned base —
  // matches the armed bytes, tracked and untracked alike.
  const reloaded = JSON.parse(await readFile(resultFile, "utf8")) as {
    ok: boolean;
    tracked: Array<{ path: string; oldBytes: string | null }>;
    untracked: Array<{ path: string; change: string; oldContent: string | null }>;
  };
  assert.equal(reloaded.ok, true);
  assert.deepEqual(
    reloaded.tracked.map((change) => [change.path, change.oldBytes === null ? null : Buffer.from(change.oldBytes, "base64").toString("utf8")]),
    [["f1.txt", armedF1]],
    "the persisted record reconstructs the exact armed tracked bytes",
  );
  assert.deepEqual(
    reloaded.untracked.map((entry) => [entry.path, entry.change, entry.oldContent === null ? null : Buffer.from(entry.oldContent, "base64").toString("utf8")]),
    [["notes.txt", "modified", "untracked baseline\n"]],
    "the persisted record retains the exact untracked baseline bytes",
  );
});

test("staged and unstaged deletions are captured as the armed baseline", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "keep.txt"), "keep\n");
  await writeFile(join(repo, "del-staged.txt"), "staged delete\n");
  await writeFile(join(repo, "del-unstaged.txt"), "unstaged delete\n");
  await commitAll(repo, "three files");

  // Staged deletion: removed from index, still present in worktree.
  await git(repo, "rm", "--cached", "-q", "del-staged.txt");
  // Unstaged deletion: removed from worktree only.
  await rm(join(repo, "del-unstaged.txt"));

  const arm = await armGitCheckpoint(repo, "window-delete-capture");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  // The staged-deleted file is untracked from Git's view and must be
  // captured with its exact bytes.
  const stagedEntry = arm.value.record.untracked.find((entry) => entry.path === "del-staged.txt");
  assert.ok(stagedEntry, "the staged-deleted file must be captured as untracked");
  assert.equal(Buffer.from(stagedEntry.contentB64 ?? "", "base64").toString("utf8"), "staged delete\n");
  // The unstaged deletion is a distinct split: NOT an untracked capture —
  // its index entry is the baseline and the worktree removal lands in the
  // unstaged patch, while the staged removal lands in the staged patch.
  assert.ok(!arm.value.record.untracked.some((entry) => entry.path === "del-unstaged.txt"),
    "the unstaged deletion must not be captured as untracked");
  const staged = Buffer.from(arm.value.record.stagedPatchB64, "base64").toString("utf8");
  assert.equal(staged, await git(repo, "diff", "--cached", "--binary", arm.value.record.base),
    "the staged patch equals the reference staged diff — the staged removal, not an empty file");
  const unstaged = Buffer.from(arm.value.record.unstagedPatchB64, "base64").toString("utf8");
  assert.equal(unstaged, await git(repo, "diff", "--binary"),
    "the unstaged patch equals the reference worktree diff — the worktree removal");
});

test("tracked and untracked symlink targets are captured exactly", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  await writeFile(join(repo, "t1.txt"), "target one\n");
  await writeFile(join(repo, "t2.txt"), "target two\n");
  await git(repo, "add", "t1.txt", "t2.txt");
  await git(repo, "commit", "-q", "-m", "targets");
  await symlink("t1.txt", join(repo, "link1"));
  await git(repo, "add", "link1");
  await git(repo, "commit", "-q", "-m", "symlink");

  // Unstaged retarget of the tracked symlink.
  await rm(join(repo, "link1"));
  await symlink("t2.txt", join(repo, "link1"));
  // Untracked symlink.
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");
  await symlink("notes.txt", join(repo, "u-link"));

  const arm = await armGitCheckpoint(repo, "window-symlink-capture");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  // The untracked symlink is captured with its kind and exact target.
  const uLinkEntry = arm.value.record.untracked.find((entry) => entry.path === "u-link");
  assert.equal(uLinkEntry?.kind, "symlink");
  assert.equal(uLinkEntry?.target, "notes.txt");
  // The tracked retarget is captured as the unstaged symlink delta: the
  // staged patch is empty, and the content-enabled comparison reconstructs
  // the armed target from the record while the live index still holds the
  // committed target.
  assert.equal(arm.value.record.stagedPatchB64, "");
  const compared = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  if (compared.status !== "ok") return;
  const trackedLink = compared.value.trackedChanges.find((change) => change.path === "link1");
  assert.equal(trackedLink?.oldKind, "symlink");
  assert.deepEqual(trackedLink?.oldBytes, Buffer.from("t2.txt"));
});

test("copied-index racy-clean binary edits survive staged and unstaged capture and comparison", async () => {
  const repo = await initRepo();
  const base = Buffer.alloc(4096, 0x11);
  const staged = Buffer.alloc(4096, 0x22);
  const unstaged = Buffer.alloc(4096, 0x33);
  // Git recognizes a NUL-containing blob as binary (without attributes).
  for (const bytes of [base, staged, unstaged]) bytes[0] = 0;
  await writeFile(join(repo, "racy.bin"), base);
  await commitAll(repo, "racy base");
  await writeFile(join(repo, "racy.bin"), staged);
  await git(repo, "add", "racy.bin");
  let stagedBaseline: string | undefined;
  await racyRewrite(repo, "racy.bin", unstaged, async () => {
    const before = await armGitCheckpoint(repo, "window-racy-binary-staged");
    assert.equal(before.status, "ok", JSON.stringify(before));
    if (before.status !== "ok") return;
    assert.equal(before.value.stats.unstagedPatchBytes, 0);
    stagedBaseline = before.value.encoded;
  });
  assert.ok(stagedBaseline);
  const beforeIndex = await readFile(indexPath(repo));
  // A fresh alternate index is newer than the cached entry, so an ordinary
  // diff from that copy incorrectly claims this stat-identical edit is clean.
  const staleCopy = join(await mkTmp(), "stale-index");
  await copyFile(indexPath(repo), staleCopy);
  // On native Windows fs.copyFile preserves the source timestamps, so the
  // copy keeps the deliberately backdated index mtime and stays older than
  // the stat-identical cached entry instead of being newer. Stamp the
  // disposable copy with an explicit mtime strictly newer than the cached
  // entry — the leaf's known stat-identical mtime plus the same two-second
  // separation racyRewrite used — so every host reproduces the copied-index
  // false negative deterministically, with no sleep or clock dependence.
  const leafStat = await stat(join(repo, "racy.bin"));
  const copyFresh = new Date(leafStat.mtimeMs + 2000);
  await utimes(staleCopy, copyFresh, copyFresh);
  const staleDiff = await execFileAsync("git", ["diff", "--binary"], {
    cwd: repo, env: { ...GIT_ENV, GIT_INDEX_FILE: staleCopy }, encoding: "buffer",
  });
  assert.equal(staleDiff.stdout.length, 0, "fixture must reproduce the copied-index false negative");

  const armed = await armGitCheckpoint(repo, "window-racy-bin");
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") return;
  assert.ok(armed.value.stats.stagedPatchBytes > 0);
  assert.ok(armed.value.stats.unstagedPatchBytes > 0);
  for (const patch of [armed.value.record.stagedPatchB64, armed.value.record.unstagedPatchB64]) {
    assert.match(Buffer.from(patch, "base64").toString("utf8"), /GIT binary patch/);
  }
  // The armed-before-rewrite tree and current index both contain 'staged',
  // so the reported change must come from the racy worktree diff alone.
  const racyComparison = await compareToGitCheckpoint(repo, stagedBaseline, {}, true);
  assert.equal(racyComparison.status, "ok", JSON.stringify(racyComparison));
  if (racyComparison.status === "ok") {
    assert.deepEqual(racyComparison.value.trackedChanges.map((c) => c.path), ["racy.bin"]);
    assert.equal(racyComparison.value.trackedChanges[0]?.oldBytes?.toString("hex"), staged.toString("hex"));
    assert.equal(racyComparison.value.trackedChanges[0]?.newBytes?.toString("hex"), unstaged.toString("hex"));
  }
  assert.deepEqual(await readFile(indexPath(repo)), beforeIndex);
  // The live index is still staged while the worktree is unstaged;
  // comparison reports that index delta by design, even when worktree bytes
  // match the armed worktree baseline.
  const compared = await compareToGitCheckpoint(repo, armed.value.encoded, {}, true);
  assert.equal(compared.status, "ok");
  if (compared.status === "ok") {
    assert.deepEqual(compared.value.trackedChanges.map((c) => c.path), ["racy.bin"]);
    assert.equal(compared.value.trackedChanges[0]?.newBytes?.toString("hex"), unstaged.toString("hex"));
    // The old side is materialized only from the record's patches and the
    // pinned base: the checkpoint itself holds the exact unstaged bytes,
    // independent of the live file.
    assert.deepEqual(compared.value.trackedChanges[0]?.oldBytes, unstaged,
      "the armed record's worktree baseline holds the exact unstaged binary bytes");
  }
});

test("stat-identical same-size tracked edits are compared and selectively advanced", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base");
  const baseline = await armGitCheckpoint(repo, "window-racy-compare");
  assert.equal(baseline.status, "ok");
  if (baseline.status !== "ok") return;
  await racyRewrite(repo, "f.txt", "v2\n");
  const indexBefore = await readFile(indexPath(repo));
  const compared = await compareToGitCheckpoint(repo, baseline.value.encoded, {}, true);
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  if (compared.status === "ok") assert.deepEqual(compared.value.trackedChanges.map((c) => [c.path, c.oldBytes?.toString(), c.newBytes?.toString()]), [["f.txt", "v1\n", "v2\n"]]);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  const advanced = await advanceGitCheckpoint(repo, baseline.value.descriptor, ["f.txt"], "window-racy-advanced");
  assert.equal(advanced.status, "ok", JSON.stringify(advanced));
  if (advanced.status !== "ok") return;
  const loaded = await loadGitCheckpoint(repo, advanced.value.descriptor);
  assert.equal(loaded.status, "ok", JSON.stringify(loaded));
  if (loaded.status !== "ok") return;
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  await writeFile(join(repo, "f.txt"), "v3\n");
  // The advanced baseline carries the selected bytes: comparison against
  // the advanced record reports them as the exact old side, so the
  // checkpoint — not just the live file — holds v2.
  const advancedComparison = await compareToGitCheckpoint(repo, loaded.value.encoded, {}, true);
  assert.equal(advancedComparison.status, "ok", JSON.stringify(advancedComparison));
  if (advancedComparison.status === "ok") {
    assert.deepEqual(
      advancedComparison.value.trackedChanges.map((c) => [c.path, c.oldBytes?.toString(), c.newBytes?.toString()]),
      [["f.txt", "v2\n", "v3\n"]],
      "selected tracked bytes must be part of the advanced baseline",
    );
  }
});

test("malformed, missing, and mismatched pins fail closed without mutation", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  await writeFile(join(repo, "f.txt"), "v2 staged\n");
  await git(repo, "add", "f.txt");

  const arm = await armGitCheckpoint(repo, "window-pin");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const encoded = arm.value.encoded;
  const ref = checkpointRefForWindow("window-pin");

  const snapshot = async () => ({
    index: await readFile(indexPath(repo)),
    status: await git(repo, "status", "--porcelain"),
  });
  const assertUnchanged = async (before: { index: Buffer; status: string }) => {
    assert.deepEqual(await readFile(indexPath(repo)), before.index);
    assert.equal(await git(repo, "status", "--porcelain"), before.status);
  };

  // 1. Malformed record (corrupted JSON): refused at the strict decode.
  const before1 = await snapshot();
  const badJson = encoded.slice(0, encoded.length - 2) + "x}";
  const malformed = await compareToGitCheckpoint(repo, badJson);
  assert.equal(malformed.status, "failed");
  if (malformed.status === "failed") assert.equal(malformed.reason, "malformed_record");
  await assertUnchanged(before1);

  // 2. Valid record whose pin ref was deleted.
  await git(repo, "update-ref", "-d", ref);
  const before2 = await snapshot();
  const missing = await compareToGitCheckpoint(repo, encoded);
  assert.equal(missing.status, "failed");
  if (missing.status === "failed") assert.equal(missing.reason, "pin_ref_missing");
  // A pin that names something other than a commit pins nothing either.
  await git(repo, "update-ref", ref, (await git(repo, "rev-parse", "HEAD^{tree}")).trim());
  const notCommit = await compareToGitCheckpoint(repo, encoded);
  assert.equal(notCommit.status, "failed");
  if (notCommit.status === "failed") assert.equal(notCommit.reason, "pin_ref_missing");
  await assertUnchanged(before2);

  // 3. Pin ref moved to a different commit.
  await commitAll(repo, "extra commit");
  const otherHead = await headOid(repo);
  await git(repo, "update-ref", ref, otherHead);
  const before3 = await snapshot();
  const mismatch = await compareToGitCheckpoint(repo, encoded);
  assert.equal(mismatch.status, "failed");
  if (mismatch.status === "failed") assert.equal(mismatch.reason, "pin_ref_mismatch");

  // 4. The rebuild itself names a base that is gone, rather than a general Git failure.
  const spec = { timeoutMs: 60_000, maxBytes: 1024 * 1024 };
  const resolved = await resolveRepo("git", repo, spec);
  assert.ok(resolved.status === "ok");
  await assert.rejects(
    buildArmedTrees("git", resolved.value, { ...decodeGitCheckpointRecord(encoded), base: "1".repeat(40) }, "window-pin", spec),
    (error: unknown) => error instanceof GitCheckpointError && error.reason === "pin_object_missing",
  );

  // No mutation happened across any of the refused attempts.
  await assertUnchanged(before3);
});

test("capture races and aborts fail closed and clean up the pin", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");

  // Race: the untracked file changes between pre-stat and read.
  const raced = await armGitCheckpoint(repo, "window-race", {
    faultHooks: {
      beforeUntrackedRead: async (absolutePath) => {
        await writeFile(absolutePath, "changed mid-capture\n");
      },
    },
  });
  assert.equal(raced.status, "failed");
  if (raced.status === "failed") assert.equal(raced.reason, "untracked_capture_race");
  const refGone = await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow("window-race"));
  assert.notEqual(refGone.code, 0, "owned pin ref must be removed after a failed arm");
  const scratchGone = await stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-race")).then(
    () => false,
    () => true,
  );
  assert.ok(scratchGone, "owned scratch must be removed after a failed arm");

  // Abort before any Git work.
  const controller = new AbortController();
  controller.abort();
  const aborted = await armGitCheckpoint(repo, "window-abort", { signal: controller.signal });
  assert.equal(aborted.status, "failed");
  if (aborted.status === "failed") assert.equal(aborted.reason, "aborted");
});

test("nested untracked capture refuses an outside parent before its first stat", async () => {
  const repo = await initRepo();
  const outside = await mkTmp();
  await mkdir(join(repo, "d"));
  await writeFile(join(repo, "d", "file"), "inside bytes");
  await writeFile(join(outside, "file"), "outside secret bytes");
  const windowId = "window-parent-prestat";
  let listed = false;
  const result = await armGitCheckpoint(repo, windowId, {
    faultHooks: {
      afterUntrackedList: async () => {
        listed = true;
        await rename(join(repo, "d"), join(repo, "d-old"));
        await symlink(outside, join(repo, "d"), directoryLinkType());
      },
      beforeUntrackedRead: () => assert.fail("outside path must be refused before leaf stat/read"),
    },
  });
  assert.ok(listed);
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(result.reason, "untracked_capture_race");
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow(windowId))).code, 0);
  await assert.rejects(stat(join(repo, ".git", "pi-review-gate", "checkpoints", windowId)));
  assert.equal(await readFile(join(outside, "file"), "utf8"), "outside secret bytes");
});

test("nested untracked capture refuses a parent redirected outside after listing", async () => {
  const repo = await initRepo();
  const outside = await mkTmp();
  await mkdir(join(repo, "d"));
  await writeFile(join(repo, "d", "file"), "inside bytes");
  await writeFile(join(outside, "file"), "outside secret bytes");
  const windowId = "window-parent-race";
  let hooked = false;
  const result = await armGitCheckpoint(repo, windowId, {
    faultHooks: {
      beforeUntrackedRead: async (absolute) => {
        assert.equal(absolute, join(repo, "d", "file"));
        hooked = true;
        await rename(join(repo, "d"), join(repo, "d-old"));
        await symlink(outside, join(repo, "d"), directoryLinkType());
      },
    },
  });
  assert.ok(hooked, "the listed nested file must reach the read seam");
  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.reason, "untracked_capture_race");
    assert.ok(!result.detail?.includes("outside secret bytes"));
  }
  assert.equal((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow(windowId))).code !== 0, true);
  await assert.rejects(stat(join(repo, ".git", "pi-review-gate", "checkpoints", windowId)));
  assert.equal(await readFile(join(outside, "file"), "utf8"), "outside secret bytes");
});

test("nested untracked capture detects persistent parent swap even when leaf identity is unchanged", async () => {
  const repo = await initRepo();
  const outside = await mkTmp();
  await mkdir(join(repo, "d"));
  await writeFile(join(repo, "d", "file"), "same inode bytes");
  await link(join(repo, "d", "file"), join(outside, "file"));
  const windowId = "window-parent-identity";
  const result = await armGitCheckpoint(repo, windowId, {
    faultHooks: {
      beforeUntrackedRead: async () => {
        await rename(join(repo, "d"), join(repo, "d-old"));
        await symlink(outside, join(repo, "d"), directoryLinkType());
      },
    },
  });
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(result.reason, "untracked_capture_race");
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow(windowId))).code, 0);
  await assert.rejects(stat(join(repo, ".git", "pi-review-gate", "checkpoints", windowId)));
});

test("clean nested untracked raw bytes and nested leaf symlinks still arm", async (t) => {
  const repo = await initRepo();
  await mkdir(join(repo, "d"));
  const raw = Buffer.from([0, 255, 13, 10]);
  await writeFile(join(repo, "d", "file"), raw);
  // The raw-bytes half needs no link, so it is proved before the link probe:
  // node:test does not fail the run for an assertion thrown after t.skip().
  const rawOnly = await armGitCheckpoint(repo, "window-nested-raw");
  assert.equal(rawOnly.status, "ok");
  if (rawOnly.status === "ok") {
    assert.deepEqual(rawOnly.value.record.untracked.map((entry) => entry.path), ["d/file"]);
    assert.deepEqual(Buffer.from(rawOnly.value.record.untracked[0]!.contentB64!, "base64"), raw);
  }
  if (!canCreateTestSymlink(t, "file")) return;
  await symlink("file", join(repo, "d", "link"));
  const result = await armGitCheckpoint(repo, "window-nested-clean");
  assert.equal(result.status, "ok");
  if (result.status === "ok") {
    assert.deepEqual(result.value.record.untracked.map((entry) => entry.path), ["d/file", "d/link"]);
    assert.deepEqual(Buffer.from(result.value.record.untracked[0]!.contentB64!, "base64"), raw);
    assert.equal(result.value.record.untracked[1]!.target, "file");
  }
});

test("interleaved git add between the two diffs fails closed instead of publishing an empty-patch baseline", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  // An unstaged tracked edit exists throughout the arm.
  await writeFile(join(repo, "f.txt"), "v2 edited\n");

  const ref = checkpointRefForWindow("window-add-race");
  // Sentinels: if the hook never runs, the post-failure assertions below
  // cannot match and the test fails.
  let indexAfterHook = Buffer.alloc(0);
  let fileAfterHook = Buffer.alloc(0);
  let statusAfterHook = "";
  const raced = await armGitCheckpoint(repo, "window-add-race", {
    faultHooks: {
      betweenPatchCaptures: async () => {
        const base = await headOid(repo);
        // Pre-add the index still equals base, so the staged patch arm just
        // captured is empty...
        assert.equal(await git(repo, "diff", "--cached", "--binary", base), "");
        // The race: stage the edit after the staged diff but before the
        // unstaged diff.
        await git(repo, "add", "f.txt");
        // ...and post-add the worktree equals the index, so the unstaged
        // patch arm is about to capture is empty too. Two empty patches would
        // replay as a clean base although this edit existed throughout.
        assert.equal(await git(repo, "diff", "--binary"), "");
        indexAfterHook = await readFile(indexPath(repo));
        fileAfterHook = await readFile(join(repo, "f.txt"));
        statusAfterHook = await git(repo, "status", "--porcelain");
      },
    },
  });
  assert.equal(raced.status, "failed");
  if (raced.status === "failed") assert.equal(raced.reason, "capture_inconsistent");

  // The checkpoint machinery itself must not have touched the live index or
  // worktree beyond the injected race: bytes are exactly what the hook left.
  assert.deepEqual(await readFile(indexPath(repo)), indexAfterHook);
  assert.deepEqual(await readFile(join(repo, "f.txt")), fileAfterHook);
  assert.equal(await git(repo, "status", "--porcelain"), statusAfterHook);

  // No owned pin ref and no published record/scratch survive the failure.
  const refGone = await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref);
  assert.notEqual(refGone.code, 0, "owned pin ref must be removed after an inconsistent capture");
  const scratchGone = await stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-add-race")).then(
    () => false,
    () => true,
  );
  assert.ok(scratchGone, "owned scratch must be removed after an inconsistent capture");
});

test("tracked worktree edit between the two diffs fails closed before publishing a record", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  // An unstaged tracked edit exists throughout the arm.
  await writeFile(join(repo, "f.txt"), "v2 edited\n");

  const ref = checkpointRefForWindow("window-wt-race");
  // Sentinels: if the hook never runs, the post-failure assertions below
  // cannot match and the test fails.
  let indexAfterHook = Buffer.alloc(0);
  let fileAfterHook = Buffer.alloc(0);
  let statusAfterHook = "";
  const raced = await armGitCheckpoint(repo, "window-wt-race", {
    faultHooks: {
      betweenPatchCaptures: async () => {
        // The race: rewrite the tracked file after the pre-capture signature
        // but before the unstaged diff is captured. The index never moves.
        await writeFile(join(repo, "f.txt"), "v3 raced\n");
        indexAfterHook = await readFile(indexPath(repo));
        fileAfterHook = await readFile(join(repo, "f.txt"));
        statusAfterHook = await git(repo, "status", "--porcelain");
      },
    },
  });
  assert.equal(raced.status, "failed");
  if (raced.status === "failed") assert.equal(raced.reason, "capture_inconsistent");

  // The checkpoint machinery itself must not have touched the live index or
  // worktree beyond the injected race: bytes are exactly what the hook left.
  assert.deepEqual(await readFile(indexPath(repo)), indexAfterHook);
  assert.deepEqual(await readFile(join(repo, "f.txt")), fileAfterHook);
  assert.equal(await git(repo, "status", "--porcelain"), statusAfterHook);

  // No owned pin ref and no published record/scratch survive the failure.
  const refGone = await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref);
  assert.notEqual(refGone.code, 0, "owned pin ref must be removed after an inconsistent capture");
  const scratchGone = await stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-wt-race")).then(
    () => false,
    () => true,
  );
  assert.ok(scratchGone, "owned scratch must be removed after an inconsistent capture");
});

test("arm succeeds with a split index and leaves the live index and shared part untouched", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");

  // Enable a split index: most entries move to $GIT_DIR/sharedindex.<oid>
  // and the live index keeps only the delta.
  await git(repo, "config", "core.splitIndex", "true");
  await git(repo, "update-index", "--split-index");
  const sharedBefore = (await readdir(join(repo, ".git"))).filter((n) => n.startsWith("sharedindex."));
  assert.ok(sharedBefore.length > 0, "test setup: split index must create a shared part");

  // An unstaged tracked edit exists throughout the arm.
  await writeFile(join(repo, "f.txt"), "v2 edited\n");
  const indexBefore = await readFile(indexPath(repo));

  // Premise for the consistency check: write-tree against an out-of-dir copy
  // of the split index must still see the FULL entry set — the shared part
  // is resolved via the git dir, not relative to the copy. A delta-only read
  // would silently weaken the index-stability check.
  const copyPath = join(await mkTmp(), "index-copy");
  await copyFile(indexPath(repo), copyPath);
  const { stdout: treeOut } = await execFileAsync("git", ["write-tree"], {
    cwd: repo,
    env: { ...GIT_ENV, GIT_INDEX_FILE: copyPath },
  });
  const treePaths = (await git(repo, "ls-tree", "-r", "--name-only", treeOut.trim()))
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.deepEqual(treePaths, (await git(repo, "ls-files")).split("\n").filter(Boolean).sort());

  const arm = await armGitCheckpoint(repo, "window-split");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  // The index equals HEAD: only the unstaged delta is captured.
  assert.equal(arm.value.stats.stagedPatchBytes, 0);
  assert.ok(arm.value.stats.unstagedPatchBytes > 0);

  // The live index bytes and the shared part are untouched by the arm.
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  const sharedAfter = (await readdir(join(repo, ".git"))).filter((n) => n.startsWith("sharedindex."));
  assert.deepEqual(sharedAfter, sharedBefore);
});

test("unsafe window ids are rejected", async () => {
  const repo = await initRepo();
  for (const id of ["../evil", "", "a/b", "ends.", "..hidden"]) {
    const result = await armGitCheckpoint(repo, id);
    assert.equal(result.status, "failed", `expected failure for ${JSON.stringify(id)}`);
    if (result.status === "failed") assert.equal(result.reason, "unsafe_window_id");
  }
});

test("empty unborn repository arms a durable parentless baseline without initializing the branch or index", async () => {
  const repo = await mkTmp();
  await git(repo, "init", "-q");
  const headBefore = await readFile(join(repo, ".git", "HEAD"));
  const branchesBefore = await gitTolerant(repo, "show-ref", "--heads");
  await assert.rejects(readFile(indexPath(repo)), { code: "ENOENT" });

  const arm = await armGitCheckpoint(repo, "unborn-empty");
  assert.equal(arm.status, "ok", JSON.stringify(arm));
  if (arm.status !== "ok") return;
  assert.deepEqual(await readFile(join(repo, ".git", "HEAD")), headBefore);
  assert.deepEqual(await gitTolerant(repo, "show-ref", "--heads"), branchesBefore);
  await assert.rejects(readFile(indexPath(repo)), { code: "ENOENT" });
  assert.equal(arm.value.record.stagedPatchB64, "");
  assert.equal(arm.value.record.unstagedPatchB64, "");
  assert.deepEqual(arm.value.record.untracked, []);
  assert.equal(arm.value.record.base.length, 40);
  const baseTree = (await git(repo, "rev-parse", `${arm.value.record.base}^{tree}`)).trim();
  assert.equal(await git(repo, "ls-tree", baseTree), "", "synthetic baseline tree is empty");
  const commit = await git(repo, "cat-file", "-p", arm.value.record.base);
  assert.doesNotMatch(commit, /^parent /m, "synthetic base is parentless");
  assert.match(commit, /^author pi-review-gate <checkpoint@pi-review-gate\.invalid> 0 \+0000$/m);
  assert.match(commit, /^committer pi-review-gate <checkpoint@pi-review-gate\.invalid> 0 \+0000$/m);
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "ok");

  await git(repo, "gc", "--prune=now", "-q");
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "ok", "owned ref keeps the synthetic commit reachable through GC");
  assert.deepEqual(await readFile(join(repo, ".git", "HEAD")), headBefore);
  const released = await releaseGitCheckpointPin(repo, arm.value.descriptor.windowId, {
    expectedBase: arm.value.descriptor.base,
    armId: arm.value.descriptor.armId,
  });
  assert.equal(released.status, "ok", JSON.stringify(released));
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "failed");
  assert.deepEqual(await gitTolerant(repo, "show-ref", "--heads"), branchesBefore);
});

test("unborn synthetic baselines preserve SHA-256 repositories when supported", async (t) => {
  const repo = await mkTmp();
  const initialized = await gitTolerant(repo, "init", "-q", "--object-format=sha256");
  if (initialized.code !== 0) {
    t.skip("this Git build does not support SHA-256 repositories");
    return;
  }
  const arm = await armGitCheckpoint(repo, "unborn-sha256");
  assert.equal(arm.status, "ok", JSON.stringify(arm));
  if (arm.status !== "ok") return;
  assert.equal(arm.value.record.objectFormat, "sha256");
  assert.equal(arm.value.record.base.length, 64);
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "ok");
  const released = await releaseGitCheckpointPin(repo, arm.value.descriptor.windowId, {
    expectedBase: arm.value.descriptor.base,
    armId: arm.value.descriptor.armId,
  });
  assert.equal(released.status, "ok", JSON.stringify(released));
});

test("unborn staged, unstaged, and untracked state survives reload, first commit, compare, and release", async () => {
  const repo = await mkTmp();
  await git(repo, "init", "-q");
  const trackedPath = join(repo, "tracked.txt");
  const untrackedPath = join(repo, "untracked.txt");
  await writeFile(trackedPath, "staged baseline\n");
  await git(repo, "add", "tracked.txt");
  await writeFile(trackedPath, "worktree baseline\n");
  await writeFile(untrackedPath, "untracked baseline\n");
  const headBefore = await readFile(join(repo, ".git", "HEAD"));
  const indexBefore = await readFile(indexPath(repo));
  const branchesBefore = await gitTolerant(repo, "show-ref", "--heads");

  const armed = await armGitCheckpoint(repo, "unborn-populated");
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") return;
  const { record, descriptor } = armed.value;
  assert.equal(record.base.length, 40);
  assert.ok(Buffer.from(record.stagedPatchB64, "base64").length > 0);
  assert.ok(Buffer.from(record.unstagedPatchB64, "base64").length > 0);
  // Exact capture: each patch half equals the fixture's own reference Git
  // diff, so the durable record preserves the complete staged and unstaged
  // baseline for later reload and comparison.
  assert.equal(Buffer.from(record.stagedPatchB64, "base64").toString("utf8"), await git(repo, "diff", "--cached", "--binary", record.base));
  assert.equal(Buffer.from(record.unstagedPatchB64, "base64").toString("utf8"), await git(repo, "diff", "--binary"));
  assert.deepEqual(record.untracked.map((entry) => entry.path), ["untracked.txt"]);
  assert.equal(Buffer.from(record.untracked[0]!.contentB64!, "base64").toString(), "untracked baseline\n");
  assert.deepEqual(await readFile(join(repo, ".git", "HEAD")), headBefore);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.deepEqual(await gitTolerant(repo, "show-ref", "--heads"), branchesBefore);
  assert.equal((await loadGitCheckpoint(repo, descriptor)).status, "ok");

  await git(repo, "gc", "--prune=now", "-q");
  assert.equal((await loadGitCheckpoint(repo, descriptor)).status, "ok");

  // The user's first commit advances their own branch. The synthetic base is
  // still a normal pinned commit, so the ordinary frozen compare remains valid.
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "first user commit");
  const firstUserCommit = (await git(repo, "rev-parse", "HEAD")).trim();
  await writeFile(trackedPath, "after first commit\n");
  const after = await armGitCheckpoint(repo, "unborn-after-first-commit");
  assert.equal(after.status, "ok", JSON.stringify(after));
  if (after.status !== "ok") return;
  const comparison = await compareGitCheckpoints(repo, descriptor, after.value.descriptor, {}, true);
  assert.equal(comparison.status, "ok", JSON.stringify(comparison));
  if (comparison.status === "ok") {
    assert.deepEqual(comparison.value.trackedChanges.map((change) => change.path), ["tracked.txt", "untracked.txt"]);
    assert.equal(comparison.value.trackedChanges[0]?.oldBytes?.toString(), "worktree baseline\n");
    assert.equal(comparison.value.trackedChanges[0]?.newBytes?.toString(), "after first commit\n");
    assert.deepEqual(comparison.value.untrackedRemoved, ["untracked.txt"], "the low-level comparison reports the file's trackedness transition");
  }
  const reviewComparison = await compareReviewCheckpoints(repo,
    { kind: "git", checkpoint: descriptor },
    { kind: "git", checkpoint: after.value.descriptor });
  assert.equal(reviewComparison.status, "ok", JSON.stringify(reviewComparison));
  if (reviewComparison.status === "ok") {
    assert.deepEqual(reviewComparison.value.changes.map((change) => change.path), ["tracked.txt"], "review compares net worktree state across the first commit");
  }

  // The user's branch keeps its own HEAD: nothing in the checkpoint
  // lifecycle moved it, and the durable record still describes the armed
  // state through its pin.
  assert.equal((await git(repo, "rev-parse", "HEAD")).trim(), firstUserCommit);
  assert.deepEqual(await readFile(join(repo, ".git", "HEAD")), headBefore);
  assert.equal((await loadGitCheckpoint(repo, descriptor)).status, "ok");

  for (const checkpoint of [descriptor, after.value.descriptor]) {
    const released = await releaseGitCheckpointPin(repo, checkpoint.windowId, {
      expectedBase: checkpoint.base,
      armId: checkpoint.armId,
    });
    assert.equal(released.status, "ok", JSON.stringify(released));
    assert.equal((await loadGitCheckpoint(repo, checkpoint)).status, "failed");
  }
  assert.equal((await git(repo, "rev-parse", "HEAD")).trim(), firstUserCommit);
});

test("corrupt or unsafe symbolic HEAD is not classified as an unborn repository", async () => {
  const repo = await mkTmp();
  await git(repo, "init", "-q");
  await writeFile(join(repo, "staged.txt"), "keep staged content\n");
  await git(repo, "add", "staged.txt");
  const indexBefore = await readFile(indexPath(repo));
  const corruptHead = Buffer.from("ref: refs/heads/../unsafe\n");
  await writeFile(join(repo, ".git", "HEAD"), corruptHead);

  const result = await armGitCheckpoint(repo, "unborn-corrupt-head");
  assert.equal(result.status, "failed", JSON.stringify(result));
  if (result.status === "failed") assert.equal(result.reason, "git_failed");
  assert.deepEqual(await readFile(join(repo, ".git", "HEAD")), corruptHead);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow("unborn-corrupt-head"))).code, 0);
});

test("fail-closed gates refuse unsafe repository states", async () => {
  // not_a_git_repository: a plain directory.
  const plain = await mkTmp();
  // Test temp roots may themselves be under this checkout. A broken local
  // marker prevents Git from discovering that enclosing repository.
  await writeFile(join(plain, ".git"), "gitdir: /definitely/missing\n");
  const notRepo = await armGitCheckpoint(plain, "w1");
  assert.equal(notRepo.status, "unsupported");
  if (notRepo.status === "unsupported") assert.equal(notRepo.reason, "not_a_git_repository");

  // not_repository_root: a subdirectory of a real repo.
  const repo = await initRepo();
  await mkdir(join(repo, "sub"), { recursive: true });
  const sub = await armGitCheckpoint(join(repo, "sub"), "w2");
  assert.equal(sub.status, "unsupported");
  if (sub.status === "unsupported") assert.equal(sub.reason, "not_repository_root");

  // diff_program_configured: a diff driver with an external command.
  const diffRepo = await initRepo();
  await git(diffRepo, "config", "diff.mytool.command", "/bin/echo-evil");
  const diffResult = await armGitCheckpoint(diffRepo, "w4");
  assert.equal(diffResult.status, "unsupported");
  if (diffResult.status === "unsupported") assert.equal(diffResult.reason, "diff_program_configured");

  // Git-controlled EOL configuration is supported for tracked content.
  const crlfRepo = await initRepo();
  await git(crlfRepo, "config", "core.autocrlf", "true");
  const crlfResult = await armGitCheckpoint(crlfRepo, "w5");
  assert.equal(crlfResult.status, "ok");

  // filter_or_eol_configured: a clean/smudge filter.
  const filterRepo = await initRepo();
  await git(filterRepo, "config", "filter.lfs.smudge", "git-lfs smudge %s");
  const filterResult = await armGitCheckpoint(filterRepo, "w6");
  assert.equal(filterResult.status, "unsupported");
  if (filterResult.status === "unsupported") assert.equal(filterResult.reason, "filter_or_eol_configured");

  // Text normalization is Git-controlled, not a raw-byte checkpoint gate.
  const attrRepo = await initRepo();
  await writeFile(join(attrRepo, ".gitattributes"), "*.txt text\n");
  await writeFile(join(attrRepo, "doc.txt"), "text file\r\n");
  await commitAll(attrRepo, "attrs");
  const attrResult = await armGitCheckpoint(attrRepo, "w7");
  assert.equal(attrResult.status, "ok");

  // assume_unchanged_entry.
  const assumeRepo = await initRepo();
  await git(assumeRepo, "update-index", "--assume-unchanged", "README.md");
  const assumeResult = await armGitCheckpoint(assumeRepo, "w8");
  assert.equal(assumeResult.status, "unsupported");
  if (assumeResult.status === "unsupported") assert.equal(assumeResult.reason, "assume_unchanged_entry");

  // skip_worktree_entry.
  const skipRepo = await initRepo();
  await git(skipRepo, "update-index", "--skip-worktree", "README.md");
  const skipResult = await armGitCheckpoint(skipRepo, "w9");
  assert.equal(skipResult.status, "unsupported");
  if (skipResult.status === "unsupported") assert.equal(skipResult.reason, "skip_worktree_entry");

  // unmerged_index_entry: a real merge conflict.
  const mergeRepo = await initRepo();
  await writeFile(join(mergeRepo, "conflict.txt"), "base\n");
  await commitAll(mergeRepo, "conflict base");
  await git(mergeRepo, "checkout", "-q", "-b", "side");
  await writeFile(join(mergeRepo, "conflict.txt"), "side\n");
  await commitAll(mergeRepo, "side change");
  await git(mergeRepo, "checkout", "-q", "-");
  await writeFile(join(mergeRepo, "conflict.txt"), "main\n");
  await commitAll(mergeRepo, "main change");
  await gitTolerant(mergeRepo, "merge", "side"); // conflict
  const mergeResult = await armGitCheckpoint(mergeRepo, "w10");
  assert.equal(mergeResult.status, "unsupported");
  if (mergeResult.status === "unsupported") assert.equal(mergeResult.reason, "unmerged_index_entry");

  // submodule_tracked: a tracked gitlink.
  const subInner = await mkTmp();
  await git(subInner, "init", "-q");
  await writeFile(join(subInner, "inner.txt"), "inner\n");
  await commitAll(subInner, "inner");
  const subOuter = await initRepo();
  // Recent git refuses file-transport submodule clones by default.
  await git(subOuter, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subInner, "sub");
  await commitAll(subOuter, "add submodule");
  const subResult = await armGitCheckpoint(subOuter, "w11");
  assert.equal(subResult.status, "unsupported");
  if (subResult.status === "unsupported") assert.equal(subResult.reason, "submodule_tracked");
});

test("compare reports tracked and untracked deltas lazily", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await chmod(join(repo, "f.txt"), 0o644);
  await commitAll(repo, "base f");
  await writeFile(join(repo, "u.txt"), "u1\n");
  await writeFile(join(repo, "m.txt"), "m1\n");

  const arm = await armGitCheckpoint(repo, "window-cmp");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const encoded = arm.value.encoded;

  // No changes yet: everything empty.
  const clean = await compareToGitCheckpoint(repo, encoded);
  assert.equal(clean.status, "ok");
  if (clean.status === "ok") {
    assert.deepEqual(clean.value.trackedChanges, []);
    assert.deepEqual(clean.value.untrackedAdded, []);
    assert.deepEqual(clean.value.untrackedRemoved, []);
    assert.deepEqual(clean.value.untrackedModified, []);
    assert.deepEqual(clean.value.untrackedChanges, []);
  }

  // Now: modify a tracked file, add/remove/modify untracked.
  await writeFile(join(repo, "f.txt"), "v2\n");
  await writeFile(join(repo, "n.txt"), "n1\n");
  await rm(join(repo, "u.txt"));
  await writeFile(join(repo, "m.txt"), "m2\n");

  const full = await compareToGitCheckpoint(repo, encoded, {}, true);
  assert.equal(full.status, "ok");
  if (full.status !== "ok") return;
  assert.deepEqual(full.value.trackedChanges, [
    {
      path: "f.txt", status: "modified",
      oldBytes: Buffer.from("v1\n"), newBytes: Buffer.from("v2\n"),
      oldKind: "file", oldMode: 0o644, newKind: "file", newMode: EXPECTED_HOST_WORKTREE_MODE,
    },
  ]);
  assert.deepEqual(full.value.untrackedAdded, ["n.txt"]);
  assert.deepEqual(full.value.untrackedRemoved, ["u.txt"]);
  assert.deepEqual(full.value.untrackedModified, ["m.txt"]);

  // Without includeContents no blob bytes are materialized; kind/mode still are.
  const namesOnly = await compareToGitCheckpoint(repo, encoded);
  assert.equal(namesOnly.status, "ok");
  if (namesOnly.status === "ok") {
    assert.deepEqual(namesOnly.value.trackedChanges, [
      { path: "f.txt", status: "modified", oldKind: "file", oldMode: 0o644, newKind: "file", newMode: EXPECTED_HOST_WORKTREE_MODE },
    ]);
  }

  // Compare must not mutate the repository.
  assert.equal(await readFile(join(repo, "f.txt"), "utf8"), "v2\n");
});

test("compare reports both sides of a rename-shaped deviation", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "p.txt"), "identical bytes\n");
  await chmod(join(repo, "p.txt"), 0o755);
  await commitAll(repo, "clean p");

  const arm = await armGitCheckpoint(repo, "window-cmp-renamedge");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  // Deviation shaped like a rename: stage a byte-identical copy Q and delete
  // P from the worktree only. Rename detection would collapse this pair to
  // the post-image name and drop P from the changed set.
  await copyFile(join(repo, "p.txt"), join(repo, "q.txt"));
  await git(repo, "add", "q.txt");
  await rm(join(repo, "p.txt"));

  const result = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(result.status, "ok", JSON.stringify(result));
  if (result.status !== "ok") return;

  // Both sides of the pair stay visible: P is a tracked deletion and Q an
  // addition, each with its exact bytes — never one rename-collapsed entry.
  assert.deepEqual(
    result.value.trackedChanges.map((change) => [change.path, change.status]),
    [["p.txt", "deleted"], ["q.txt", "added"]],
  );
  assert.deepEqual(
    result.value.trackedChanges.find((change) => change.path === "p.txt")?.oldBytes,
    Buffer.from("identical bytes\n"),
    "the deleted side keeps the armed bytes",
  );
  assert.deepEqual(
    result.value.trackedChanges.find((change) => change.path === "q.txt")?.newBytes,
    Buffer.from("identical bytes\n"),
    "the added side is reported with its exact bytes",
  );
});

test("compare leaves the live index bytes untouched", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "base\n");
  await chmod(join(repo, "f.txt"), 0o644);
  await commitAll(repo, "add tracked file");
  const armed = await armGitCheckpoint(repo, "window-index-bytes");
  assert.equal(armed.status, "ok");
  if (armed.status !== "ok") return;

  // Seed a tree cache, then invalidate it by staging a new version. Plain
  // write-tree can rewrite this live index even with optional locks disabled.
  await git(repo, "write-tree");
  await writeFile(join(repo, "f.txt"), "staged change\n");
  await git(repo, "add", "f.txt");
  const before = await readFile(indexPath(repo));

  const compared = await compareToGitCheckpoint(repo, armed.value.encoded, {}, true);
  assert.equal(compared.status, "ok");
  if (compared.status === "ok") {
    assert.deepEqual(compared.value.trackedChanges, [{
      path: "f.txt", status: "modified",
      oldBytes: Buffer.from("base\n"), newBytes: Buffer.from("staged change\n"),
      oldKind: "file", oldMode: 0o644, newKind: "file", newMode: EXPECTED_HOST_WORKTREE_MODE,
    }]);
  }
  assert.deepEqual(await readFile(indexPath(repo)), before, "comparison must not refresh the live index");
});

test("parallel comparisons isolate and remove their alternate index copies", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "tracked.txt"), "base\n");
  await commitAll(repo, "tracked baseline");
  const arm = await armGitCheckpoint(repo, "window-parallel-compare");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  await writeFile(join(repo, "tracked.txt"), "changed\n");
  const before = await readFile(indexPath(repo));
  // Every comparison runs the real Git worktree diff through its own alternate
  // index copy; the observer only watches the copies production creates. The
  // overlap a POSIX wrapper only biased with `sleep 0.1` is witnessed here:
  // a launch counts toward the peak only when BOTH sides of the overlap are
  // verified on disk at that instant: this diff's own alternate index copy
  // exists, and each counted earlier launched diff's copy still exists. A
  // comparison that serialized the copy/diff/remove window would find its
  // predecessor's copy already gone, so the peak stays 1 — and the witness
  // counts files and launches, never an OS liveness guess from a child's null
  // exit code.
  const launchedCopies: string[] = [];
  let peakCoexistingCopies = 0;
  const observer = observeGitSpawns(GIT_COMMAND, repo, (record) => {
    if (!isWorktreeDiffLaunch(record) || !existsSync(record.indexFile)) return;
    let coexisting = 1;
    for (const earlier of launchedCopies) if (existsSync(earlier)) coexisting += 1;
    if (coexisting > peakCoexistingCopies) peakCoexistingCopies = coexisting;
    launchedCopies.push(record.indexFile);
  });
  const results = await withGitSpawnsObserved(observer, () => Promise.all(Array.from({ length: 8 }, () =>
    compareToGitCheckpoint(repo, arm.value.encoded, { gitPath: GIT_COMMAND }))));
  for (const result of results) {
    assert.equal(result.status, "ok", result.status !== "ok" ? result.detail : "");
    if (result.status === "ok") assert.deepEqual(result.value.trackedChanges.map((entry) => entry.path), ["tracked.txt"]);
  }
  const paths = observer.records.filter(isWorktreeDiffLaunch).map((record) => record.indexFile);
  assert.equal(paths.length, results.length, "each comparison must reach the worktree diff");
  assert.equal(new Set(paths).size, results.length, "concurrent comparisons must never share an alternate index");
  assert.ok(peakCoexistingCopies >= 2,
    `a real worktree diff must launch while its own and another comparison's distinct alternate index copies are both on disk; the busiest launch verified ${peakCoexistingCopies} copy/copies present`);
  // Evidence that the overlap witness is not vacuous on this host.
  console.log(`parallel compare: ${paths.length} distinct alternate indexes, peak ${peakCoexistingCopies} coexisting at a real worktree-diff launch`);
  for (const path of paths) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.deepEqual(await readFile(indexPath(repo)), before, "parallel comparisons must not write the live index");
});

test("compare exposes exact changed-untracked bytes, targets, and modes", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  // Ignored untracked paths must stay out of the ordinary baseline.
  await writeFile(join(repo, ".gitignore"), "secret*\n");
  await commitAll(repo, "ignore rules");
  // Baseline untracked: text, binary, executable, symlink.
  const binOld = randomBytes(300);
  await writeFile(join(repo, "u-text.txt"), "untracked one\n");
  await chmod(join(repo, "u-text.txt"), 0o644);
  await writeFile(join(repo, "u-bin.dat"), binOld);
  await chmod(join(repo, "u-bin.dat"), 0o644);
  await writeFile(join(repo, "u-exec.sh"), "#!/bin/sh\necho hi\n");
  await chmod(join(repo, "u-exec.sh"), 0o755);
  await symlink("u-text.txt", join(repo, "u-link"));
  // Symlink st_mode is platform-defined (0o120644 on macOS, 0o120777 on
  // Linux); derive the expectation from the actual entry.
  const linkMode = (await lstat(join(repo, "u-link"))).mode;

  const arm = await armGitCheckpoint(repo, "window-review-data");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const encoded = arm.value.encoded;

  // Post-arm: add text/binary/symlink plus one ignored file, remove the text
  // file, edit the binary and executable, retarget the symlink.
  const binNew = randomBytes(180);
  const aBin = randomBytes(256);
  await writeFile(join(repo, "a-text.txt"), "added text\n");
  await chmod(join(repo, "a-text.txt"), 0o644);
  await writeFile(join(repo, "a-bin.dat"), aBin);
  await chmod(join(repo, "a-bin.dat"), 0o644);
  await symlink("a-text.txt", join(repo, "a-link"));
  await writeFile(join(repo, "secret-new.txt"), "ignored addition\n");
  await rm(join(repo, "u-text.txt"));
  await writeFile(join(repo, "u-bin.dat"), binNew);
  await writeFile(join(repo, "u-exec.sh"), "#!/bin/sh\necho changed\n");
  await rm(join(repo, "u-link"));
  await symlink("u-exec.sh", join(repo, "u-link"));

  const indexBefore = await readFile(indexPath(repo));
  const statusBefore = await git(repo, "status", "--porcelain");

  const full = await compareToGitCheckpoint(repo, encoded, {}, true);
  assert.equal(full.status, "ok");
  if (full.status !== "ok") return;

  // Compatibility lists (paths only).
  assert.deepEqual(full.value.untrackedAdded, ["a-bin.dat", "a-link", "a-text.txt"]);
  assert.deepEqual(full.value.untrackedRemoved, ["u-text.txt"]);
  assert.deepEqual(full.value.untrackedModified, ["u-bin.dat", "u-exec.sh", "u-link"]);

  // Typed detail: exact old/new bytes, targets, kind, and mode per path.
  // Untracked file modes are raw `lstat` snapshots of chmod-pinned writable
  // fixtures, so the expectation is the genuine host observation.
  assert.deepEqual(full.value.untrackedChanges, [
    { path: "a-bin.dat", change: "added", new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: aBin } },
    { path: "a-link", change: "added", new: { kind: "symlink", mode: linkMode, target: "a-text.txt" } },
    { path: "a-text.txt", change: "added", new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: Buffer.from("added text\n") } },
    {
      path: "u-bin.dat", change: "modified",
      old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: binOld },
      new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: binNew },
    },
    {
      path: "u-exec.sh", change: "modified",
      old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o755), content: Buffer.from("#!/bin/sh\necho hi\n") },
      new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o755), content: Buffer.from("#!/bin/sh\necho changed\n") },
    },
    {
      path: "u-link", change: "modified",
      old: { kind: "symlink", mode: linkMode, target: "u-text.txt" },
      new: { kind: "symlink", mode: linkMode, target: "u-exec.sh" },
    },
    { path: "u-text.txt", change: "removed", old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: Buffer.from("untracked one\n") } },
  ]);

  // The ignored addition is invisible to the ordinary baseline.
  for (const list of [full.value.untrackedAdded, full.value.untrackedRemoved, full.value.untrackedModified]) {
    assert.ok(!list.includes("secret-new.txt"), "ignored untracked path must not appear");
  }
  assert.ok(!full.value.untrackedChanges.some((c) => c.path === "secret-new.txt"));

  // Without includeContents: same lists, kind/mode only, no content copied.
  const namesOnly = await compareToGitCheckpoint(repo, encoded);
  assert.equal(namesOnly.status, "ok");
  if (namesOnly.status === "ok") {
    assert.deepEqual(namesOnly.value.untrackedAdded, ["a-bin.dat", "a-link", "a-text.txt"]);
    assert.deepEqual(namesOnly.value.untrackedRemoved, ["u-text.txt"]);
    assert.deepEqual(namesOnly.value.untrackedModified, ["u-bin.dat", "u-exec.sh", "u-link"]);
    assert.deepEqual(namesOnly.value.untrackedChanges, [
      { path: "a-bin.dat", change: "added", new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644) } },
      { path: "a-link", change: "added", new: { kind: "symlink", mode: linkMode } },
      { path: "a-text.txt", change: "added", new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644) } },
      { path: "u-bin.dat", change: "modified", old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644) }, new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644) } },
      { path: "u-exec.sh", change: "modified", old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o755) }, new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o755) } },
      { path: "u-link", change: "modified", old: { kind: "symlink", mode: linkMode }, new: { kind: "symlink", mode: linkMode } },
      { path: "u-text.txt", change: "removed", old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644) } },
    ]);
  }

  // Comparison is read-only: live index bytes, status, and worktree content
  // are exactly what they were before.
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
  assert.deepEqual(await readFile(join(repo, "u-bin.dat")), binNew);
  assert.equal(await readlink(join(repo, "u-link")), "u-exec.sh");
});

test("compare exposes tracked mode-only changes and symlink retargets", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  await writeFile(join(repo, "m.txt"), "mode only\n");
  await chmod(join(repo, "m.txt"), 0o644);
  await writeFile(join(repo, "target.txt"), "target\n");
  await symlink("target.txt", join(repo, "t-link"));
  await commitAll(repo, "tracked mode and link");

  const arm = await armGitCheckpoint(repo, "window-tracked-modes");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const encoded = arm.value.encoded;

  // Mode-only change: identical bytes, different permission bits. On POSIX
  // the bare worktree chmod is the genuine unstaged transition, captured
  // under core.filemode=true. Native Windows worktree permission bits carry
  // no Git-meaningful state (the chmod is an NTFS no-op invisible to the
  // Windows-only core.filemode=false capture override), so only there the
  // transition is STAGED through the real index with
  // `update-index --chmod=+x`.
  await chmod(join(repo, "m.txt"), 0o755);
  if (process.platform === "win32") {
    await git(repo, "update-index", "--chmod=+x", "m.txt");
    // Genuine index evidence of the staged transition: HEAD records the
    // old mode, the live index the new one, for the identical blob.
    const mTreeLine = (await git(repo, "ls-tree", "HEAD", "--", "m.txt")).trim();
    const mIndexLine = (await git(repo, "ls-files", "-s", "--", "m.txt")).trim();
    assert.equal(mTreeLine.split(" ")[0], "100644", "HEAD keeps the pre-transition tree mode");
    assert.equal(mIndexLine.split(" ")[0], "100755", "the live index carries the staged 100755 mode");
    assert.equal(mIndexLine.split(" ")[1], mTreeLine.split(" ")[2].split("\t")[0], "the mode-only change keeps the identical blob");
  }
  // Symlink retarget: kind unchanged, target bytes differ.
  await rm(join(repo, "t-link"));
  await symlink("m.txt", join(repo, "t-link"));

  const full = await compareToGitCheckpoint(repo, encoded, {}, true);
  assert.equal(full.status, "ok");
  if (full.status !== "ok") return;
  // A mode-only change must not silently disappear just because the bytes
  // are equal, and a symlink retarget is reviewable through its targets.
  // oldMode is the armed tree entry (object space, 0o644 on every host);
  // newMode is the live worktree lstat observation — the exact 0o755 on
  // POSIX, the genuine 0o666 Windows reports for a writable file.
  assert.deepEqual(full.value.trackedChanges, [
    {
      path: "m.txt", status: "modified",
      oldBytes: Buffer.from("mode only\n"), newBytes: Buffer.from("mode only\n"),
      oldKind: "file", oldMode: 0o644, newKind: "file", newMode: expectedPinnedHostModeBits(0o755),
    },
    {
      path: "t-link", status: "modified",
      oldBytes: Buffer.from("target.txt"), newBytes: Buffer.from("m.txt"),
      // Git stores no permission bits for symlinks (mode 120000).
      oldKind: "symlink", oldMode: 0, newKind: "symlink",
    },
  ]);

  // Kind/mode is reported without content too.
  const namesOnly = await compareToGitCheckpoint(repo, encoded);
  assert.equal(namesOnly.status, "ok");
  if (namesOnly.status === "ok") {
    assert.deepEqual(namesOnly.value.trackedChanges, [
      { path: "m.txt", status: "modified", oldKind: "file", oldMode: 0o644, newKind: "file", newMode: expectedPinnedHostModeBits(0o755) },
      { path: "t-link", status: "modified", oldKind: "symlink", oldMode: 0, newKind: "symlink" },
    ]);
  }
});

test("compare keeps ignored untracked out and tracked-but-ignored in", async () => {
  const repo = await initRepo();
  // Tracked FIRST, then ignored: it stays tracked.
  await writeFile(join(repo, "log.txt"), "log v1\n");
  await chmod(join(repo, "log.txt"), 0o644);
  await commitAll(repo, "add log");
  await writeFile(join(repo, ".gitignore"), "secret*\nlog.txt\n");
  await commitAll(repo, "ignore rules");

  const arm = await armGitCheckpoint(repo, "window-ignore-cmp");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  // Post-arm: edit the tracked-but-ignored file; add an ignored untracked.
  await writeFile(join(repo, "log.txt"), "log v2\n");
  await writeFile(join(repo, "secret-new.txt"), "ignored addition\n");

  const cmp = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(cmp.status, "ok");
  if (cmp.status !== "ok") return;
  // Tracked-but-ignored stays tracked: a full tracked change with content.
  assert.deepEqual(cmp.value.trackedChanges, [{
    path: "log.txt", status: "modified",
    oldBytes: Buffer.from("log v1\n"), newBytes: Buffer.from("log v2\n"),
    oldKind: "file", oldMode: 0o644, newKind: "file", newMode: EXPECTED_HOST_WORKTREE_MODE,
  }]);
  // Ignored untracked is excluded from the ordinary baseline entirely.
  assert.deepEqual(cmp.value.untrackedAdded, []);
  assert.deepEqual(cmp.value.untrackedRemoved, []);
  assert.deepEqual(cmp.value.untrackedModified, []);
  assert.deepEqual(cmp.value.untrackedChanges, []);
});

test("review comparison ignores a group-write-only mode difference across commit but keeps executable-bit and untracked permission changes (#1045)", { skip: process.platform === "win32" }, async () => {
  // Independent of the process umask: the untracked files are pinned to 0664
  // (what umask 0002 creates). Git records them as 100644 once committed, so
  // the review must not report the group-write bit as a change; an
  // owner-executable change is a real Git mode change and stays reported.
  const repo = await initRepo();
  await writeFile(join(repo, "base.txt"), "base\n");
  await commitAll(repo, "base");
  await writeFile(join(repo, "plain.txt"), "same bytes\n");
  await chmod(join(repo, "plain.txt"), 0o664);
  await writeFile(join(repo, "tool.sh"), "#!/bin/sh\n");
  await chmod(join(repo, "tool.sh"), 0o664);
  // Stays untracked throughout: its exact permission change is real evidence.
  const privatePath = join(repo, "private.txt");
  await writeFile(privatePath, "unchanged bytes\n");
  await chmod(privatePath, 0o600);
  const before = await armGitCheckpoint(repo, "review-mode-before");
  assert.equal(before.status, "ok", JSON.stringify(before));
  if (before.status !== "ok") return;
  assert.equal(before.value.record.untracked.find((entry) => entry.path === "plain.txt")?.mode, 0o100664);

  await chmod(join(repo, "tool.sh"), 0o775);
  await chmod(privatePath, 0o664);
  await git(repo, "add", "--", "plain.txt", "tool.sh");
  await git(repo, "commit", "-q", "-m", "commit plain and tool");
  const after = await armGitCheckpoint(repo, "review-mode-after");
  assert.equal(after.status, "ok", JSON.stringify(after));
  if (after.status !== "ok") return;
  const review = await compareReviewCheckpoints(repo,
    { kind: "git", checkpoint: before.value.descriptor },
    { kind: "git", checkpoint: after.value.descriptor });
  assert.equal(review.status, "ok", JSON.stringify(review));
  if (review.status === "ok") {
    assert.deepEqual(review.value.changes.map((change) => change.path), ["private.txt", "tool.sh"],
      "group write alone across the commit is not a Git mode change; the executable bit and an untracked permission change are");
    const permissionChange = review.value.changes[0];
    assert.equal(permissionChange?.old?.mode, 0o100600);
    assert.equal(permissionChange?.new?.mode, 0o100664);
  }
});

test("compareGitCheckpoints compares frozen dirty worktree baselines after live drift, HEAD movement, and GC", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, ".gitignore"), "*.ignored\n");
  await writeFile(join(repo, "f.txt"), "committed\n");
  await commitAll(repo, "checkpoint comparison base");

  const beforeTracked = Buffer.from("before staged\nbefore unstaged\n");
  await writeFile(join(repo, "f.txt"), "before staged\n");
  await git(repo, "add", "f.txt");
  await writeFile(join(repo, "f.txt"), beforeTracked);
  await writeFile(join(repo, "u.txt"), Buffer.from([0, 1, 2, 255]));
  await writeFile(join(repo, "removed.txt"), "before only\n");
  await writeFile(join(repo, "ignored.ignored"), "not in either record\n");
  const beforeArm = await armGitCheckpoint(repo, "cmp-pair-before");
  assert.equal(beforeArm.status, "ok");
  if (beforeArm.status !== "ok") return;
  assert.deepEqual(beforeArm.value.record.untracked.map((entry) => entry.path), ["removed.txt", "u.txt"]);

  const afterTracked = Buffer.from("after staged\nafter worktree\n");
  await writeFile(join(repo, "f.txt"), "after staged\n");
  await git(repo, "add", "f.txt");
  await writeFile(join(repo, "f.txt"), afterTracked);
  const afterUntracked = Buffer.from([255, 4, 3, 2, 1]);
  await writeFile(join(repo, "u.txt"), afterUntracked);
  await rm(join(repo, "removed.txt"));
  await writeFile(join(repo, "added.txt"), "after only\n");
  const afterArm = await armGitCheckpoint(repo, "cmp-pair-after");
  assert.equal(afterArm.status, "ok");
  if (afterArm.status !== "ok") return;

  const first = await compareGitCheckpoints(repo, beforeArm.value.descriptor, afterArm.value.descriptor, {}, true);
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  assert.deepEqual(first.value.trackedChanges, [{
    path: "f.txt", status: "modified",
    oldBytes: beforeTracked, newBytes: afterTracked,
    oldKind: "file", oldMode: 0o644, newKind: "file", newMode: 0o644,
  }]);
  assert.deepEqual(first.value.untrackedAdded, ["added.txt"]);
  assert.deepEqual(first.value.untrackedRemoved, ["removed.txt"]);
  assert.deepEqual(first.value.untrackedModified, ["u.txt"]);
  assert.deepEqual(first.value.untrackedChanges, [
    { path: "added.txt", change: "added", new: { kind: "file", mode: EXPECTED_HOST_SNAPSHOT_MODE, content: Buffer.from("after only\n") } },
    { path: "removed.txt", change: "removed", old: { kind: "file", mode: EXPECTED_HOST_SNAPSHOT_MODE, content: Buffer.from("before only\n") } },
    { path: "u.txt", change: "modified", old: { kind: "file", mode: EXPECTED_HOST_SNAPSHOT_MODE, content: Buffer.from([0, 1, 2, 255]) }, new: { kind: "file", mode: EXPECTED_HOST_SNAPSHOT_MODE, content: afterUntracked } },
  ]);
  assert.equal((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", beforeArm.value.descriptor.ref)).code, 0);
  assert.equal((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", afterArm.value.descriptor.ref)).code, 0);

  // Rewrite/stage the live state and move HEAD well beyond both frozen arms.
  await writeFile(join(repo, "f.txt"), "live drift\n");
  await git(repo, "add", "f.txt");
  await rm(join(repo, "u.txt"));
  await writeFile(join(repo, "live-only.txt"), "not in either checkpoint\n");
  await commitAll(repo, "move live HEAD after checkpoints");
  await git(repo, "gc", "--prune=now", "-q");

  const indexBefore = await readFile(indexPath(repo));
  const worktreeBefore = await snapshotWorktree(repo);
  const frozenAgain = await compareGitCheckpoints(repo, beforeArm.value.descriptor, afterArm.value.descriptor, {}, true);
  assert.equal(frozenAgain.status, "ok");
  if (frozenAgain.status !== "ok") return;
  assert.deepEqual(frozenAgain.value, first.value, "frozen comparison must not sample current HEAD or worktree state");
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore, "comparison must not read-modify-write the live index");
  assert.deepEqual(await snapshotWorktree(repo), worktreeBefore, "comparison must leave live worktree bytes, types, and modes unchanged");
  assert.equal((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", beforeArm.value.descriptor.ref)).code, 0);
  assert.equal((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", afterArm.value.descriptor.ref)).code, 0);
  const checkpointScratch = join(repo, ".git", "pi-review-gate", "checkpoints");
  assert.deepEqual((await readdir(checkpointScratch)).sort(), ["cmp-pair-after", "cmp-pair-before"]);
});

test("compareGitCheckpoints preserves binary, mode, symlink, and trackedness transitions", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  const binaryBefore = randomBytes(257);
  const binaryAfter = randomBytes(193);
  const addedTracked = randomBytes(71);
  const transitionBytes = Buffer.from("tracked then untracked\n");
  await writeFile(join(repo, "binary.dat"), binaryBefore);
  await writeFile(join(repo, "mode.sh"), "#!/bin/sh\necho mode\n");
  await chmod(join(repo, "mode.sh"), 0o644);
  await writeFile(join(repo, "tracked-to-untracked.txt"), transitionBytes);
  await chmod(join(repo, "tracked-to-untracked.txt"), 0o644);
  await writeFile(join(repo, "target-a.txt"), "target a\n");
  await writeFile(join(repo, "target-b.txt"), "target b\n");
  await symlink("target-a.txt", join(repo, "tracked-link"));
  await commitAll(repo, "tracked comparison entries");
  await writeFile(join(repo, "untracked-to-tracked.bin"), addedTracked);
  // Pinned like mode.sh: the snapshot records the raw mode, which the umask would otherwise decide.
  await chmod(join(repo, "untracked-to-tracked.bin"), 0o644);
  await symlink("before-target", join(repo, "u-link"));
  const uLinkMode = (await lstat(join(repo, "u-link"))).mode;

  const beforeArm = await armGitCheckpoint(repo, "cmp-transition-before");
  assert.equal(beforeArm.status, "ok");
  if (beforeArm.status !== "ok") return;

  await writeFile(join(repo, "binary.dat"), binaryAfter);
  // mode.sh mode-only transition: on POSIX the bare worktree chmod is the
  // genuine unstaged transition the frozen comparison captures under
  // core.filemode=true. Native Windows worktree chmods are NTFS no-ops
  // invisible to the Windows-only core.filemode=false capture override, so
  // only there the transition is STAGED through the real index so it
  // reaches the after-arm's frozen tree.
  await chmod(join(repo, "mode.sh"), 0o755);
  if (process.platform === "win32") {
    await git(repo, "update-index", "--chmod=+x", "mode.sh");
    // Genuine index evidence, as for m.txt: HEAD keeps the old mode, the
    // live index carries the staged 100755, for the identical blob.
    const modeTreeLine = (await git(repo, "ls-tree", "HEAD", "--", "mode.sh")).trim();
    const modeIndexLine = (await git(repo, "ls-files", "-s", "--", "mode.sh")).trim();
    assert.equal(modeTreeLine.split(" ")[0], "100644", "HEAD keeps the pre-transition tree mode for mode.sh");
    assert.equal(modeIndexLine.split(" ")[0], "100755", "the live index carries the staged 100755 mode for mode.sh");
    assert.equal(modeIndexLine.split(" ")[1], modeTreeLine.split(" ")[2].split("\t")[0], "the mode.sh mode-only change keeps the identical blob");
  }
  await rm(join(repo, "tracked-link"));
  await symlink("target-b.txt", join(repo, "tracked-link"));
  await git(repo, "rm", "--cached", "-q", "tracked-to-untracked.txt");
  await git(repo, "add", "untracked-to-tracked.bin");
  await rm(join(repo, "u-link"));
  await symlink("after-target", join(repo, "u-link"));

  const afterArm = await armGitCheckpoint(repo, "cmp-transition-after");
  assert.equal(afterArm.status, "ok");
  if (afterArm.status !== "ok") return;
  assert.ok(afterArm.value.record.untracked.some((entry) => entry.path === "tracked-to-untracked.txt"));
  assert.ok(!afterArm.value.record.untracked.some((entry) => entry.path === "untracked-to-tracked.bin"));

  const compared = await compareGitCheckpoints(repo, beforeArm.value.descriptor, afterArm.value.descriptor, {}, true);
  assert.equal(compared.status, "ok");
  if (compared.status !== "ok") return;
  assert.deepEqual(compared.value.trackedChanges, [
    { path: "binary.dat", status: "modified", oldBytes: binaryBefore, newBytes: binaryAfter, oldKind: "file", oldMode: 0o644, newKind: "file", newMode: 0o644 },
    { path: "mode.sh", status: "modified", oldBytes: Buffer.from("#!/bin/sh\necho mode\n"), newBytes: Buffer.from("#!/bin/sh\necho mode\n"), oldKind: "file", oldMode: 0o644, newKind: "file", newMode: 0o755 },
    { path: "tracked-link", status: "modified", oldBytes: Buffer.from("target-a.txt"), newBytes: Buffer.from("target-b.txt"), oldKind: "symlink", oldMode: 0, newKind: "symlink" },
    { path: "tracked-to-untracked.txt", status: "deleted", oldBytes: transitionBytes, oldKind: "file", oldMode: 0o644 },
    { path: "untracked-to-tracked.bin", status: "added", newBytes: addedTracked, newKind: "file", newMode: 0o644 },
  ]);
  assert.deepEqual(compared.value.untrackedAdded, ["tracked-to-untracked.txt"]);
  assert.deepEqual(compared.value.untrackedRemoved, ["untracked-to-tracked.bin"]);
  assert.deepEqual(compared.value.untrackedModified, ["u-link"]);
  // Untracked file modes are raw lstat snapshots of chmod-pinned writable
  // fixtures — the genuine host observation (0o100666 on Windows).
  assert.deepEqual(compared.value.untrackedChanges, [
    { path: "tracked-to-untracked.txt", change: "added", new: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: transitionBytes } },
    { path: "u-link", change: "modified", old: { kind: "symlink", mode: uLinkMode, target: "before-target" }, new: { kind: "symlink", mode: uLinkMode, target: "after-target" } },
    { path: "untracked-to-tracked.bin", change: "removed", old: { kind: "file", mode: expectedPinnedHostSnapshotMode(0o644), content: addedTracked } },
  ]);
});

test("compareGitCheckpoints fails closed on damaged input and missing pins without live mutation", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "base\n");
  await commitAll(repo, "comparison failure base");
  await writeFile(join(repo, "f.txt"), "before\n");
  const beforeArm = await armGitCheckpoint(repo, "cmp-fail-before");
  assert.equal(beforeArm.status, "ok");
  if (beforeArm.status !== "ok") return;
  await writeFile(join(repo, "f.txt"), "after\n");
  const afterArm = await armGitCheckpoint(repo, "cmp-fail-after");
  assert.equal(afterArm.status, "ok");
  if (afterArm.status !== "ok") return;

  const indexBefore = await readFile(indexPath(repo));
  const worktreeBefore = await snapshotWorktree(repo);
  const beforeRecordPath = join(
    beforeArm.value.descriptor.gitDir,
    "pi-review-gate",
    "checkpoints",
    beforeArm.value.descriptor.windowId,
    `arm-${beforeArm.value.descriptor.armId}`,
    "record.json",
  );
  const beforeRecordBytes = await readFile(beforeRecordPath);

  const corrupt = await compareGitCheckpoints(
    repo,
    beforeArm.value.descriptor,
    { ...afterArm.value.descriptor, digest: "0".repeat(64) },
  );
  assert.equal(corrupt.status, "failed");
  if (corrupt.status === "failed") assert.equal(corrupt.reason, "checkpoint_digest_mismatch");
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.deepEqual(await snapshotWorktree(repo), worktreeBefore);

  await rm(beforeRecordPath);
  const missingRecord = await compareGitCheckpoints(repo, beforeArm.value.descriptor, afterArm.value.descriptor);
  assert.equal(missingRecord.status, "failed");
  if (missingRecord.status === "failed") assert.equal(missingRecord.reason, "checkpoint_data_missing");
  await writeFile(beforeRecordPath, beforeRecordBytes);

  // A digest-valid but internally overlapping state is still rejected after
  // both records load and their worktree trees have been reconstructed.
  const overlappingRecord = {
    ...beforeArm.value.record,
    untracked: [...beforeArm.value.record.untracked, {
      path: "f.txt",
      kind: "file" as const,
      mode: 0o100644,
      dev: 1,
      ino: 1,
      size: Buffer.byteLength("before\n"),
      mtimeMs: 1,
      ctimeMs: 1,
      contentB64: Buffer.from("before\n").toString("base64"),
    }],
  };
  const overlappingBytes = Buffer.from(encodeGitCheckpointRecord(overlappingRecord));
  await writeFile(beforeRecordPath, overlappingBytes);
  const overlappingDescriptor = {
    ...beforeArm.value.descriptor,
    digest: createHash("sha256").update(overlappingBytes).digest("hex"),
  };
  const overlap = await compareGitCheckpoints(repo, overlappingDescriptor, afterArm.value.descriptor);
  assert.equal(overlap.status, "failed");
  if (overlap.status === "failed") assert.equal(overlap.reason, "malformed_record");
  await writeFile(beforeRecordPath, beforeRecordBytes);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.deepEqual(await snapshotWorktree(repo), worktreeBefore);

  await git(repo, "update-ref", "-d", afterArm.value.descriptor.ref);
  const missingPin = await compareGitCheckpoints(repo, beforeArm.value.descriptor, afterArm.value.descriptor);
  assert.equal(missingPin.status, "failed");
  if (missingPin.status === "failed") assert.equal(missingPin.reason, "pin_ref_missing");
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.deepEqual(await snapshotWorktree(repo), worktreeBefore);
});

test("compare fails closed when new untracked content races or is unreadable", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "u.txt"), "baseline\n");
  const arm = await armGitCheckpoint(repo, "window-cmp-race");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const encoded = arm.value.encoded;
  const indexBefore = await readFile(indexPath(repo));

  // A new untracked file that vanishes between the listing and the read.
  await writeFile(join(repo, "a-gone.txt"), "short lived\n");
  const vanished = await compareToGitCheckpoint(repo, encoded, {
    faultHooks: {
      beforeUntrackedRead: async (absolutePath) => {
        await rm(absolutePath);
      },
    },
  }, true);
  assert.equal(vanished.status, "failed");
  if (vanished.status === "failed") assert.equal(vanished.reason, "untracked_capture_race");

  // A new untracked file rewritten between its pre-stat and the read.
  await writeFile(join(repo, "a-rewrite.txt"), "first\n");
  const raced = await compareToGitCheckpoint(repo, encoded, {
    faultHooks: {
      beforeUntrackedRead: async (absolutePath) => {
        await writeFile(absolutePath, "rewritten mid-read\n");
      },
    },
  }, true);
  assert.equal(raced.status, "failed");
  if (raced.status === "failed") assert.equal(raced.reason, "untracked_capture_race");

  // An unreadable new untracked file (skipped as root: root bypasses the
  // permission bits, so the read would not fail).
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    await writeFile(join(repo, "a-locked.txt"), "locked\n");
    await chmod(join(repo, "a-locked.txt"), 0);
    const unreadable = await compareToGitCheckpoint(repo, encoded, {}, true);
    assert.equal(unreadable.status, "failed");
    if (unreadable.status === "failed") assert.equal(unreadable.reason, "untracked_unreadable");
    await chmod(join(repo, "a-locked.txt"), 0o644);
  }

  // Every failed comparison left the live index bytes untouched and wrote no
  // worktree content (the hook's own rewrites are the only writes).
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(await readFile(join(repo, "u.txt"), "utf8"), "baseline\n");
  assert.equal(await readFile(join(repo, "a-rewrite.txt"), "utf8"), "rewritten mid-read\n");
});

test("compare bounds new untracked reads with the untracked cap", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "u.txt"), "baseline\n");
  const arm = await armGitCheckpoint(repo, "window-cmp-cap");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  // A single new file over the cap fails before its bytes are read.
  await writeFile(join(repo, "big-new.bin"), randomBytes(8 * 1024));
  const perFile = await compareToGitCheckpoint(repo, arm.value.encoded, { maxUntrackedBytes: 1024 }, true);
  assert.equal(perFile.status, "failed");
  if (perFile.status === "failed") assert.equal(perFile.reason, "untracked_too_large");

  // Two files within the per-file cap whose total exceeds it also fail.
  await rm(join(repo, "big-new.bin"));
  await writeFile(join(repo, "one.txt"), "x".repeat(600));
  await writeFile(join(repo, "two.txt"), "y".repeat(600));
  const total = await compareToGitCheckpoint(repo, arm.value.encoded, { maxUntrackedBytes: 1024 }, true);
  assert.equal(total.status, "failed");
  if (total.status === "failed") assert.equal(total.reason, "untracked_too_large");

  // Within the cap the comparison succeeds with exact bytes.
  const ok = await compareToGitCheckpoint(repo, arm.value.encoded, { maxUntrackedBytes: 4096 }, true);
  assert.equal(ok.status, "ok");
  if (ok.status === "ok") {
    assert.deepEqual(ok.value.untrackedAdded, ["one.txt", "two.txt"]);
    const one = ok.value.untrackedChanges.find((c) => c.path === "one.txt");
    assert.deepEqual(one?.new?.content, Buffer.from("x".repeat(600)));
  }
});

test("compare bounds the new-side tracked worktree read at the blob cap", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "big.txt"), "small base\n");
  await chmod(join(repo, "big.txt"), 0o644);
  await commitAll(repo, "small big");

  const arm = await armGitCheckpoint(repo, "window-cmp-blobcap");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  // Grow the tracked file far past the cap without allocating it: a sparse
  // truncation has a huge apparent size and ~zero disk usage.
  const handle = await open(join(repo, "big.txt"), "r+");
  await handle.truncate(600 * 1024 * 1024);
  await handle.close();

  // Content materialization is refused before any allocation...
  const capped = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(capped.status, "failed");
  if (capped.status === "failed") {
    assert.equal(capped.reason, "git_failed");
    assert.match(capped.detail ?? "", /exceeding the/);
  }

  // ...while names-only comparison still reports the change with type/mode.
  const namesOnly = await compareToGitCheckpoint(repo, arm.value.encoded);
  assert.equal(namesOnly.status, "ok");
  if (namesOnly.status === "ok") {
    assert.deepEqual(namesOnly.value.trackedChanges, [
      { path: "big.txt", status: "modified", oldKind: "file", oldMode: 0o644, newKind: "file", newMode: EXPECTED_HOST_WORKTREE_MODE },
    ]);
  }
});

test("release removes the pin and scratch idempotently", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");
  const arm = await armGitCheckpoint(repo, "window-rel");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const base = arm.value.record.base;
  const armId = arm.value.descriptor.armId;

  const ref = checkpointRefForWindow("window-rel");
  const scratch = join(repo, ".git", "pi-review-gate", "checkpoints", "window-rel");
  assert.equal((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref)).code, 0);
  await stat(scratch);

  // Destructive release requires BOTH owner proofs. An unguarded (or
  // malformed) call must fail closed and remove nothing: without the guards
  // it could delete a different owner's pin for the same window id —
  // including a newer generation armed at the very same commit.
  const unguarded = await releaseGitCheckpointPin(repo, "window-rel", {} as GitCheckpointReleaseOptions);
  assert.equal(unguarded.status, "failed");
  if (unguarded.status === "failed") assert.equal(unguarded.reason, "release_owner_required");
  const badOwner = await releaseGitCheckpointPin(repo, "window-rel", { expectedBase: "not-an-oid" } as GitCheckpointReleaseOptions);
  assert.equal(badOwner.status, "failed");
  if (badOwner.status === "failed") assert.equal(badOwner.reason, "release_owner_required");
  const badGeneration = await releaseGitCheckpointPin(repo, "window-rel", { expectedBase: base, armId: "not-a-nonce" });
  assert.equal(badGeneration.status, "failed");
  if (badGeneration.status === "failed") assert.equal(badGeneration.reason, "release_owner_required");
  assert.equal(
    (await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref)).code,
    0,
    "unguarded release must not delete the pin",
  );
  await stat(scratch);

  const first = await releaseGitCheckpointPin(repo, "window-rel", { expectedBase: base, armId });
  assert.equal(first.status, "ok");
  if (first.status === "ok") assert.equal(first.value.released, true);
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref)).code, 0);
  await assert.rejects(stat(scratch));

  const second = await releaseGitCheckpointPin(repo, "window-rel", { expectedBase: base, armId });
  assert.equal(second.status, "ok");
  if (second.status === "ok") assert.equal(second.value.released, false);
});

test("oversized patches fail closed and clean up", async () => {
  const repo = await initRepo();
  const big = randomBytes(10 * 1024);
  await writeFile(join(repo, "big.txt"), big);
  await commitAll(repo, "big base");
  await writeFile(join(repo, "big.txt"), randomBytes(10 * 1024));
  await git(repo, "add", "big.txt");

  const result = await armGitCheckpoint(repo, "window-overflow", { maxPatchBytes: 1024 });
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.equal(result.reason, "patch_too_large");
  const refGone = await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow("window-overflow"));
  assert.notEqual(refGone.code, 0);
  const scratchGone = await stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-overflow")).then(
    () => false,
    () => true,
  );
  assert.ok(scratchGone);
});

test("abort during capture removes the owned pin ref", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "a.txt"), "a\n");
  await writeFile(join(repo, "b.txt"), "b\n");

  const controller = new AbortController();
  const aborted = await armGitCheckpoint(repo, "window-abort-cleanup", {
    signal: controller.signal,
    faultHooks: {
      beforeUntrackedRead: () => {
        controller.abort();
      },
    },
  });
  assert.equal(aborted.status, "failed");
  if (aborted.status === "failed") assert.equal(aborted.reason, "aborted");
  const refGone = await gitTolerant(
    repo,
    "rev-parse",
    "--verify",
    "--quiet",
    checkpointRefForWindow("window-abort-cleanup"),
  );
  assert.notEqual(refGone.code, 0, "owned pin ref must be removed after an aborted arm");
});

test("large text/EOL-attributed set needs no per-file Git processes or retained payloads", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, ".gitattributes"), "auto/*.txt text=auto\nlf/*.txt text eol=lf\n");
  await mkdir(join(repo, "auto"));
  await mkdir(join(repo, "lf"));
  for (let i = 0; i < 2000; i += 1) {
    await writeFile(join(repo, i % 2 ? "auto" : "lf", `${i}.txt`), `safe LF ${i}\n`);
  }
  await commitAll(repo, "large clean EOL fixture");
  const indexBefore = await readFile(indexPath(repo));
  // Every command runs the real Git binary, counted at production's own spawn
  // boundary: one record per Git command is the exact analogue of the one log
  // line the POSIX wrapper wrote per call, with the same `$*`-equivalent text.
  const observer = observeGitSpawns(GIT_COMMAND, repo);
  const start = performance.now();
  const arm = await withGitSpawnsObserved(observer, () =>
    armGitCheckpoint(repo, "window-large-lf", { gitPath: GIT_COMMAND }));
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(arm.status, "ok", arm.status !== "ok" ? arm.detail : "");
  if (arm.status !== "ok") return;
  // A run that observed nothing must never pass the bounds below vacuously —
  // the wrapper fixture failed the same way when its log was never written.
  assert.ok(observer.records.length > 0, "the arm must reach the observed Git spawn boundary in this repository");
  const calls = observer.records.map((record) => record.command);
  assert.equal(calls.filter((call) => call.includes("hash-object")).length, 0);
  assert.equal(calls.filter((call) => call.includes("--eol")).length, 0);
  assert.equal(calls.filter((call) => call.includes("check-attr") && /(?: text| eol| crlf)(?: |$)/.test(call)).length, 0);
  assert.ok(calls.length < 65, `expected bounded Git calls for 2000 files; got ${calls.length}`);
  assert.ok(arm.value.stats.recordBytes < 4096, "clean tracked bytes must not be retained");
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  // Evidence for synthetic timing/process-count comparisons on the host.
  console.log(`synthetic 2000 attributed LF files: ${elapsedMs}ms, ${calls.length} git calls, 0 hash-object, 0 --eol`);
});

test("CR-bearing tracked files need no EOL subprocess and config drift fails closed", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, ".gitattributes"), "*.txt text eol=lf\n");
  await writeFile(join(repo, "fixture.txt"), "first\nsecond\n");
  await commitAll(repo, "LF fixture");
  await writeFile(join(repo, "fixture.txt"), "first\r\nsecond\r\n");
  const indexBefore = await readFile(indexPath(repo));
  // The real Git binary, observed at production's spawn boundary for the
  // measured arm only: the recorded argv text is what the wrapper logged.
  const observer = observeGitSpawns(GIT_COMMAND, repo);
  const arm = await withGitSpawnsObserved(observer, () =>
    armGitCheckpoint(repo, "window-crlf-normalized", { gitPath: GIT_COMMAND }));
  assert.equal(arm.status, "ok", arm.status !== "ok" ? arm.detail : "");
  if (arm.status !== "ok") return;
  // As above: zero observations must not pass the forbidden-command check.
  assert.ok(observer.records.length > 0, "the arm must reach the observed Git spawn boundary in this repository");
  const calls = observer.records.map((record) => record.command).join("\n");
  assert.doesNotMatch(calls, /hash-object|--eol/);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(arm.value.stats.unstagedPatchBytes, 0, "Git-normalized line endings are not a change");
  await writeFile(join(repo, "fixture.txt"), "first\nsecond\n");
  const compared = await compareToGitCheckpoint(repo, arm.value.encoded);
  assert.equal(compared.status, "ok", compared.status !== "ok" ? compared.detail : "");
  if (compared.status === "ok") assert.deepEqual(compared.value.trackedChanges, []);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore, "comparison must not write the live index");

  const indexBeforeRace = await readFile(indexPath(repo));
  // The drift must change the EFFECTIVE value, not only the audit's local
  // config listing: pin this disposable repository to `false` immediately
  // before the race arm so the hook's mid-capture write to `true` is a real
  // effective EOL change even on a host whose inherited value is already
  // `true`. The repository's own config only; nothing global or system.
  await git(repo, "config", "core.autocrlf", "false");
  assert.equal((await git(repo, "config", "--get", "core.autocrlf")).trim(), "false",
    "the config-drift fixture starts from an explicit local core.autocrlf");
  const configRace = await armGitCheckpoint(repo, "window-eol-config-race", {
    faultHooks: { afterInitialAudit: async () => { await git(repo, "config", "core.autocrlf", "true"); } },
  });
  assert.equal(configRace.status, "failed");
  if (configRace.status === "failed") assert.equal(configRace.reason, "capture_inconsistent");
  assert.deepEqual(await readFile(indexPath(repo)), indexBeforeRace);
  await git(repo, "config", "--unset", "core.autocrlf");
  const attributeRace = await armGitCheckpoint(repo, "window-filter-attr-race", {
    faultHooks: {
      afterInitialAudit: async () => writeFile(join(repo, ".git", "info", "attributes"), "fixture.txt filter=unsafe\n"),
    },
  });
  assert.equal(attributeRace.status, "unsupported");
  if (attributeRace.status === "unsupported") assert.equal(attributeRace.reason, "filter_or_eol_configured");
  assert.deepEqual(await readFile(indexPath(repo)), indexBeforeRace);
});

test("substantive CRLF tracked edit returns normalized review bytes without EOL churn", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, ".gitattributes"), "doc.txt text eol=lf\n");
  await writeFile(join(repo, "doc.txt"), "first\nsecond\nthird\n");
  await commitAll(repo, "LF baseline");
  const arm = await armGitCheckpoint(repo, "window-crlf-review");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? arm.detail : "");
  if (arm.status !== "ok") return;
  const indexBefore = await readFile(indexPath(repo));
  await writeFile(join(repo, "doc.txt"), "first\r\nsecond edited\r\nthird\r\n");
  const compared = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(compared.status, "ok", compared.status !== "ok" ? compared.detail : "");
  if (compared.status !== "ok") return;
  assert.equal(compared.value.trackedChanges.length, 1);
  const change = compared.value.trackedChanges[0]!;
  assert.equal(change.path, "doc.txt");
  assert.deepEqual(change.oldBytes, Buffer.from("first\nsecond\nthird\n"));
  assert.deepEqual(change.newBytes, Buffer.from("first\nsecond edited\nthird\n"));
  const patchDir = await mkTmp();
  const oldPath = join(patchDir, "old.txt");
  const newPath = join(patchDir, "new.txt");
  await writeFile(oldPath, change.oldBytes!);
  await writeFile(newPath, change.newBytes!);
  const patch = await gitTolerant(repo, "diff", "--no-index", "--", oldPath, newPath);
  assert.equal(patch.code, 1);
  assert.match(patch.stdout, /-second\n\+second edited\n/);
  assert.doesNotMatch(patch.stdout, /^[-+]first|^[-+]third/m);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore, "comparison must not write the live index");
  assert.ok(!(await readdir(join(repo, ".git", "pi-review-gate", "checkpoints", "window-crlf-review")))
    .some((entry) => entry.startsWith("compare-clean-")), "comparison must remove its temporary clean blob");
});

test("Git-normalized tracked deltas and raw untracked bytes survive restart", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, ".gitattributes"), "fixture.txt text eol=lf\n");
  const baseText = Buffer.from("base first\nbase second\n");
  const baseBinary = Buffer.from([0, 255, 1, 0, 2, 254]);
  await writeFile(join(repo, "fixture.txt"), baseText);
  await writeFile(join(repo, "data.bin"), baseBinary);
  await commitAll(repo, "text eol fixture");

  const stagedText = Buffer.from("base first\nstaged line\nbase second\n");
  const armedText = Buffer.from("base first\nstaged line\nunstaged line\nbase second\n");
  const stagedBinary = Buffer.from([0, 1, 2, 3, 4, 5, 6]);
  const armedBinary = Buffer.from([0, 6, 5, 4, 3, 2, 1, 255]);
  const untrackedBytes = Buffer.from([255, 0, 10, 13, 42]);
  await writeFile(join(repo, "fixture.txt"), stagedText);
  await writeFile(join(repo, "data.bin"), stagedBinary);
  await git(repo, "add", "fixture.txt", "data.bin");
  await writeFile(join(repo, "fixture.txt"), armedText);
  await writeFile(join(repo, "data.bin"), armedBinary);
  await writeFile(join(repo, "notes.bin"), untrackedBytes);

  const indexBefore = await readFile(indexPath(repo));
  const worktreeBefore = await snapshotWorktree(repo);
  const arm = await armGitCheckpoint(repo, "window-text-eol-exact");
  assert.equal(arm.status, "ok", arm.status === "unsupported" || arm.status === "failed" ? arm.detail : "");
  if (arm.status !== "ok") return;

  // Capture is read-only for the live index and worktree; clean tracked
  // bytes are not included in the checkpoint record.
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.deepEqual(await snapshotWorktree(repo), worktreeBefore);
  assert.deepEqual(arm.value.record.untracked.map((entry) => entry.path), ["notes.bin"]);
  const unchanged = await compareToGitCheckpoint(repo, arm.value.encoded);
  assert.equal(unchanged.status, "ok");
  if (unchanged.status === "ok") {
    assert.deepEqual(unchanged.value.untrackedChanges, []);
  }

  // Independent oracle for the staged/unstaged split: replay the record's
  // patch pair onto a disposable index in owned scratch — never the live
  // index — and check the landed blob identities after each half. The
  // staged half alone must land the staged bytes; applying the unstaged
  // half on top must land the armed worktree bytes.
  const replayDir = await mkTmp();
  const replayIndex = join(replayDir, "replay-index");
  const replayEnv = { ...GIT_ENV, GIT_INDEX_FILE: replayIndex };
  const stagedPatchFile = join(replayDir, "staged.patch");
  const unstagedPatchFile = join(replayDir, "unstaged.patch");
  await writeFile(stagedPatchFile, Buffer.from(arm.value.record.stagedPatchB64, "base64"));
  await writeFile(unstagedPatchFile, Buffer.from(arm.value.record.unstagedPatchB64, "base64"));
  const gitReplay = (args: string[]) => execFileAsync("git", args, { cwd: repo, env: replayEnv, encoding: "buffer" });
  await gitReplay(["read-tree", arm.value.record.base]);
  await gitReplay(["apply", "--cached", "--binary", stagedPatchFile]);
  assert.deepEqual((await gitReplay(["cat-file", "blob", ":fixture.txt"])).stdout, stagedText,
    "the staged patch alone lands the exact staged text bytes");
  assert.deepEqual((await gitReplay(["cat-file", "blob", ":data.bin"])).stdout, stagedBinary,
    "the staged patch alone lands the exact staged binary bytes");
  await gitReplay(["apply", "--cached", "--binary", unstagedPatchFile]);
  assert.deepEqual((await gitReplay(["cat-file", "blob", ":fixture.txt"])).stdout, armedText,
    "the composed patch pair lands the exact armed worktree text bytes");
  assert.deepEqual((await gitReplay(["cat-file", "blob", ":data.bin"])).stdout, armedBinary,
    "the composed patch pair lands the exact armed worktree binary bytes");

  // Destroy the current state. The comparison's old side is the record's
  // captured baseline, so exact old-side bytes prove the Git-normalized
  // tracked deltas and raw untracked bytes survived capture intact — even
  // though the live worktree and index no longer hold them.
  await writeFile(join(repo, "fixture.txt"), "destroyed\n");
  await writeFile(join(repo, "data.bin"), Buffer.alloc(8, 0xaa));
  await rm(join(repo, "notes.bin"));
  await git(repo, "reset", "-q");
  const drifted = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(drifted.status, "ok", JSON.stringify(drifted));
  if (drifted.status === "ok") {
    const oldBytes = new Map(drifted.value.trackedChanges.map((change) => [change.path, change.oldBytes]));
    assert.deepEqual(oldBytes.get("fixture.txt"), armedText, "the record retains the Git-normalized tracked baseline bytes");
    assert.deepEqual(oldBytes.get("data.bin"), armedBinary, "the record retains the binary tracked baseline bytes");
    const untrackedOld = drifted.value.untrackedChanges.find((change) => change.path === "notes.bin");
    assert.deepEqual(untrackedOld?.old?.content, untrackedBytes, "the record retains the raw untracked baseline bytes");
  }

  // Reload the durable record from a separate Node process through the
  // compact descriptor to cover restart restoration by value.
  const descriptorFile = join(await mkTmp(), "descriptor.json");
  await writeFile(descriptorFile, encodeGitCheckpointDescriptor(arm.value.descriptor));
  const resultFile = join(await mkTmp(), "result.json");
  const modulePath = join(__dirname, "..", "src", "git-checkpoint.js");
  const childScript = [
    "const m = require(process.argv[1]);",
    "const fs = require('fs');",
    "(async () => {",
    "  const descriptor = m.decodeGitCheckpointDescriptor(fs.readFileSync(process.argv[2], 'utf8'));",
    "  const loaded = await m.loadGitCheckpoint(process.argv[3], descriptor);",
    "  if (loaded.status !== 'ok') { fs.writeFileSync(process.argv[4], JSON.stringify(loaded)); process.exit(1); }",
    "  fs.writeFileSync(process.argv[4], loaded.value.encoded);",
    "})().catch((e) => { console.error(e); process.exit(2); });",
  ].join("\n");
  let childCode = 0;
  try {
    execFileSync(process.execPath, ["-e", childScript, modulePath, descriptorFile, repo, resultFile], { stdio: "pipe" });
  } catch (error) {
    const err = error as { code?: number | string };
    childCode = typeof err.code === "number" ? err.code : 1;
  }
  assert.equal(childCode, 0, `fresh-process reload failed: ${await readFile(resultFile, "utf8").catch(() => "?")}`);
  assert.equal(await readFile(resultFile, "utf8"), arm.value.encoded,
    "a fresh process reloads the durable record byte-identically");
});

test("Git-normalized tracked deletions remain captured; untracked CRLF stays exact", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, ".gitattributes"), "missing.txt text eol=lf\n");
  await writeFile(join(repo, "missing.txt"), "tracked then removed\n");
  await commitAll(repo, "missing attributed path");
  await rm(join(repo, "missing.txt"));
  const raw = Buffer.from("untracked\r\nbytes\r\n");
  await writeFile(join(repo, "notes.txt"), raw);
  const arm = await armGitCheckpoint(repo, "window-eol-missing");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? arm.detail : "");
  if (arm.status !== "ok") return;
  assert.deepEqual(Buffer.from(arm.value.record.untracked[0]!.contentB64!, "base64"), raw);
  await writeFile(join(repo, "missing.txt"), "newer bytes\n");
  await writeFile(join(repo, "notes.txt"), "destroyed\n");
  // The record's baseline still holds the captured state: the tracked path
  // stays absent — its deletion is the armed state, so a reappearing file
  // is an addition against the baseline — and the untracked baseline keeps
  // the exact raw CRLF bytes.
  const compared = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(compared.status, "ok", compared.status !== "ok" ? compared.detail : "");
  if (compared.status !== "ok") return;
  assert.deepEqual(
    compared.value.trackedChanges.map((change) => [change.path, change.status, change.newBytes?.toString()]),
    [["missing.txt", "added", "newer bytes\n"]],
    "the tracked deletion is the armed baseline: the record never retained the removed bytes",
  );
  assert.deepEqual(
    compared.value.untrackedChanges.find((change) => change.path === "notes.txt")?.old?.content,
    raw,
    "the untracked baseline keeps the exact raw CRLF bytes",
  );
});

test("fail-closed gates refuse attribute-driven byte conversions", async () => {
  // ident: checkout expands $Id$ to $Id:<blob>$, so the armed worktree bytes
  // are not the stored blob and are not reconstructible from it.
  const identRepo = await initRepo();
  await writeFile(join(identRepo, ".gitattributes"), "doc.txt ident\n");
  await writeFile(join(identRepo, "doc.txt"), "$Id$\n");
  await commitAll(identRepo, "ident attribute");
  const ident = await armGitCheckpoint(identRepo, "window-ident");
  assert.equal(ident.status, "unsupported");
  if (ident.status === "unsupported") assert.equal(ident.reason, "filter_or_eol_configured");

  // working-tree-encoding: the index stores UTF-8 while the worktree file is
  // UTF-16LE, so writing blob bytes would corrupt the worktree file.
  const wteRepo = await initRepo();
  await writeFile(join(wteRepo, ".gitattributes"), "utf16.txt working-tree-encoding=UTF-16LE\n");
  await writeFile(join(wteRepo, "utf16.txt"), Buffer.from("hello\n", "utf16le"));
  await git(wteRepo, "add", ".");
  await git(wteRepo, "commit", "-q", "-m", "working-tree-encoding attribute");
  const wte = await armGitCheckpoint(wteRepo, "window-wte");
  assert.equal(wte.status, "unsupported");
  if (wte.status === "unsupported") assert.equal(wte.reason, "filter_or_eol_configured");
});

test("unrepresentable path bytes are refused at the record boundary", () => {
  // U+FFFD is what lossy UTF-8 decoding produces for invalid Git path bytes.
  // Such a path cannot be mapped back to a real worktree entry, so the module
  // must refuse it instead of materializing a stray file under a mangled name.
  const record = {
    format: "prg-git-checkpoint/v2" as const,
    armId: "0123456789abcdef",
    base: "a".repeat(40),
    ref: checkpointRefForWindow("window-fffd"),
    objectFormat: "sha1" as const,
    stagedPatchB64: "",
    unstagedPatchB64: "",
    untracked: [
      {
        path: "bad\uFFFDname.txt",
        kind: "file" as const,
        mode: 0o100644,
        dev: 1,
        ino: 2,
        size: 1,
        mtimeMs: 1,
        ctimeMs: 1,
        contentB64: "AQ==",
      },
    ],
  };
  const encoded = encodeGitCheckpointRecord(record);
  assert.throws(() => decodeGitCheckpointRecord(encoded), /malformed checkpoint record/);
});

test("symlink targets that are not valid UTF-8 are refused at the record boundary", () => {
  // U+FFFD marks a lossy decode of raw symlink-target bytes; such a target
  // cannot be recreated byte-for-byte, so records carrying one are malformed.
  const record = {
    format: "prg-git-checkpoint/v2" as const,
    armId: "0123456789abcdef",
    base: "a".repeat(40),
    ref: checkpointRefForWindow("window-fffd-target"),
    objectFormat: "sha1" as const,
    stagedPatchB64: "",
    unstagedPatchB64: "",
    untracked: [
      {
        path: "link",
        kind: "symlink" as const,
        mode: 0o120777,
        dev: 1,
        ino: 3,
        size: 4,
        mtimeMs: 1,
        ctimeMs: 1,
        target: "bad\uFFFDtarget",
      },
    ],
  };
  const encoded = encodeGitCheckpointRecord(record);
  assert.throws(() => decodeGitCheckpointRecord(encoded), /malformed checkpoint record/);
});

test("unpaired UTF-16 surrogates in record strings are refused at the record boundary", () => {
  // JSON.parse preserves lone surrogate escapes; fs would silently encode
  // them as EF BF BD bytes, so they are not representable and must be
  // rejected rather than materialized from a published record.
  const base = {
    format: "prg-git-checkpoint/v2" as const,
    armId: "0123456789abcdef",
    ref: checkpointRefForWindow("window-surrogate"),
    objectFormat: "sha1" as const,
    stagedPatchB64: "",
    unstagedPatchB64: "",
  };
  const badTarget = encodeGitCheckpointRecord({
    ...base,
    base: "a".repeat(40),
    untracked: [
      { path: "link", kind: "symlink" as const, mode: 0o120777, dev: 1, ino: 3, size: 4, mtimeMs: 1, ctimeMs: 1, target: "bad\ud800target" },
    ],
  });
  assert.throws(() => decodeGitCheckpointRecord(badTarget), /malformed checkpoint record/);
  const badPath = encodeGitCheckpointRecord({
    ...base,
    base: "a".repeat(40),
    untracked: [
      { path: "bad\ud800.txt", kind: "file" as const, mode: 0o100644, dev: 1, ino: 2, size: 1, mtimeMs: 1, ctimeMs: 1, contentB64: "AQ==" },
    ],
  });
  assert.throws(() => decodeGitCheckpointRecord(badPath), /malformed checkpoint record/);
});

test("symlink capture races fail closed and clean up the pin", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  await symlink("nowhere", join(repo, "u-link"));

  // Replace the symlink between its pre-stat and the readlink target read.
  const raced = await armGitCheckpoint(repo, "window-link-race", {
    faultHooks: {
      beforeUntrackedRead: async (absolutePath) => {
        await rm(absolutePath);
        await symlink("elsewhere", absolutePath);
      },
    },
  });
  assert.equal(raced.status, "failed");
  if (raced.status === "failed") assert.equal(raced.reason, "untracked_capture_race");
  const refGone = await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow("window-link-race"));
  assert.notEqual(refGone.code, 0, "owned pin ref must be removed after a raced arm");
});

test("duplicate-id arm attempts fail without touching a successful baseline", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  // A staged change well over the tiny cap used below: a duplicate arm that
  // were allowed to capture would fail on patch size.
  await writeFile(join(repo, "f.txt"), `v1\n${"x".repeat(4096)}\n`);
  await git(repo, "add", "f.txt");
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");

  const first = await armGitCheckpoint(repo, "window-dup");
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  const { record } = first.value;
  const ref = checkpointRefForWindow("window-dup");
  const windowScratch = join(repo, ".git", "pi-review-gate", "checkpoints", "window-dup");

  const snapshotBaseline = async () => ({
    refTarget: (await git(repo, "rev-parse", "--verify", ref)).trim(),
    scratch: await collectFiles(windowScratch),
    index: await readFile(indexPath(repo)),
    status: await git(repo, "status", "--porcelain"),
  });
  const before = await snapshotBaseline();
  assert.equal(before.refTarget, record.base);

  // 1. Plain duplicate-id arm: explicit safe failure, nothing touched.
  const dup = await armGitCheckpoint(repo, "window-dup");
  assert.equal(dup.status, "failed");
  if (dup.status === "failed") assert.equal(dup.reason, "pin_ref_exists");

  // 2. Duplicate-id arm that would fail on patch capture: the CAS refusal
  //    happens before any capture, so it reports pin_ref_exists too.
  const wouldOverflow = await armGitCheckpoint(repo, "window-dup", { maxPatchBytes: 16 });
  assert.equal(wouldOverflow.status, "failed");
  if (wouldOverflow.status === "failed") assert.equal(wouldOverflow.reason, "pin_ref_exists");

  // The successful baseline is byte-identical and still verifiable.
  const after = await snapshotBaseline();
  assert.deepEqual(after, before);
  const verify = await verifyGitCheckpointPin(repo, record);
  assert.equal(verify.status, "ok");

  // Move HEAD and prune aggressively: the first baseline's pin survives GC.
  await writeFile(join(repo, "f.txt"), "moved\n");
  await commitAll(repo, "move head");
  await git(repo, "gc", "--prune=now", "-q");
  const gcVerify = await verifyGitCheckpointPin(repo, record);
  assert.equal(gcVerify.status, "ok");
  assert.equal((await git(repo, "rev-parse", "--verify", ref)).trim(), record.base);
});

test("concurrent same-id arms leave exactly one verifiable baseline after gc", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  await writeFile(join(repo, "f.txt"), "v2 staged\n");
  await git(repo, "add", "f.txt");
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");

  const results = await Promise.all([
    armGitCheckpoint(repo, "window-conc"),
    armGitCheckpoint(repo, "window-conc"),
  ]);
  const oks = results.filter((r) => r.status === "ok");
  const fails = results.filter((r) => r.status !== "ok");
  assert.equal(oks.length, 1, `expected exactly one successful arm, got ${JSON.stringify(results.map((r) => r.status))}`);
  assert.equal(fails.length, 1);
  assert.equal(fails[0]!.status, "failed");
  if (fails[0]!.status === "failed") assert.equal(fails[0]!.reason, "pin_ref_exists");
  const winner = oks[0]!.value;

  // The loser must not have left its own state behind: exactly one arm
  // scratch subdirectory exists in the shared window dir.
  const windowScratch = join(repo, ".git", "pi-review-gate", "checkpoints", "window-conc");
  const entries = await readdir(windowScratch);
  assert.equal(entries.length, 1);
  assert.ok(entries[0]!.startsWith("arm-"));

  // Move HEAD and prune aggressively: the winner's pin keeps its baseline alive.
  await writeFile(join(repo, "f.txt"), "moved\n");
  await commitAll(repo, "move head");
  await git(repo, "gc", "--prune=now", "-q");

  const verify = await verifyGitCheckpointPin(repo, winner.record);
  assert.equal(verify.status, "ok");
  assert.equal(
    (await git(repo, "rev-parse", "--verify", checkpointRefForWindow("window-conc"))).trim(),
    winner.record.base,
  );
});

test("release with an owner guard refuses to remove a different checkpoint", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  await writeFile(join(repo, "f.txt"), "v2 staged\n");
  await git(repo, "add", "f.txt");

  const first = await armGitCheckpoint(repo, "window-guard");
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  const firstBase = first.value.record.base;
  const firstArmId = first.value.descriptor.armId;
  const ref = checkpointRefForWindow("window-guard");
  const windowScratch = join(repo, ".git", "pi-review-gate", "checkpoints", "window-guard");

  // The first generation is released and a newer checkpoint owns the same id.
  const relFirst = await releaseGitCheckpointPin(repo, "window-guard", { expectedBase: firstBase, armId: firstArmId });
  assert.equal(relFirst.status, "ok");
  if (relFirst.status === "ok") assert.equal(relFirst.value.released, true);

  await commitAll(repo, "new head");
  const second = await armGitCheckpoint(repo, "window-guard");
  assert.equal(second.status, "ok");
  if (second.status !== "ok") return;
  const secondBase = second.value.record.base;
  const secondArmId = second.value.descriptor.armId;
  assert.notEqual(secondBase, firstBase);
  assert.notEqual(secondArmId, firstArmId);

  const newerSnapshot = async () => ({
    refTarget: (await git(repo, "rev-parse", "--verify", ref)).trim(),
    scratch: await collectFiles(windowScratch),
  });
  const before = await newerSnapshot();
  assert.equal(before.refTarget, secondBase);

  // A stale release naming the OLD owner (base AND generation) must fail
  // and remove nothing; here the base check fires first.
  const stale = await releaseGitCheckpointPin(repo, "window-guard", { expectedBase: firstBase, armId: firstArmId });
  assert.equal(stale.status, "failed");
  if (stale.status === "failed") assert.equal(stale.reason, "pin_ref_mismatch");
  assert.deepEqual(await newerSnapshot(), before);

  // The correct owner (base AND generation) releases cleanly.
  const relSecond = await releaseGitCheckpointPin(repo, "window-guard", { expectedBase: secondBase, armId: secondArmId });
  assert.equal(relSecond.status, "ok");
  if (relSecond.status === "ok") assert.equal(relSecond.value.released, true);
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref)).code, 0);
  await assert.rejects(stat(windowScratch));

  // Guarded release of an already-released window is idempotent.
  const again = await releaseGitCheckpointPin(repo, "window-guard", { expectedBase: secondBase, armId: secondArmId });
  assert.equal(again.status, "ok");
  if (again.status === "ok") assert.equal(again.value.released, false);
});

test("arm publishes a durable record and returns a compact sidecar descriptor", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");

  // Staged change carrying a distinctive sentinel, plus a large untracked
  // payload: the record must be large while the descriptor stays compact.
  const stagedSentinel = "STAGED-SENTINEL-9f3a";
  await writeFile(join(repo, "f.txt"), `v1\n${stagedSentinel}\n`);
  await git(repo, "add", "f.txt");
  const untrackedPayload = Buffer.concat([Buffer.from("UNTRACKED-SENTINEL-77b2\n"), randomBytes(256 * 1024)]);
  await writeFile(join(repo, "big-untracked.bin"), untrackedPayload);

  const arm = await armGitCheckpoint(repo, "window-descriptor");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const { record, descriptor, stats } = arm.value;

  // Descriptor fields: identity + integrity only.
  assert.equal(descriptor.format, "prg-git-checkpoint-descriptor/v1");
  assert.equal(descriptor.windowId, "window-descriptor");
  assert.match(descriptor.armId, /^[0-9a-f]{16}$/);
  assert.equal(record.armId, descriptor.armId);
  assert.equal(descriptor.base, record.base);
  assert.equal(descriptor.ref, checkpointRefForWindow("window-descriptor"));
  assert.equal(descriptor.objectFormat, "sha1");
  assert.match(descriptor.digest, /^[0-9a-f]{64}$/);
  assert.ok(isAbsolute(descriptor.gitDir));

  // Compact: bounded size and no patch/untracked content anywhere.
  const descriptorJson = encodeGitCheckpointDescriptor(descriptor);
  const descriptorBytes = Buffer.byteLength(descriptorJson, "utf8");
  assert.ok(descriptorBytes < 1024, `descriptor too large: ${descriptorBytes}`);
  assert.ok(!descriptorJson.includes(stagedSentinel), "descriptor must not carry staged patch content");
  assert.ok(!descriptorJson.includes("UNTRACKED-SENTINEL"), "descriptor must not carry untracked content");

  // The record is far larger: it carries the 256 KiB untracked payload.
  assert.ok(stats.recordBytes > 300 * 1024, `record unexpectedly small: ${stats.recordBytes}`);
  assert.ok(stats.recordBytes > descriptorBytes * 8, "descriptor must be compact relative to the record");

  // The published record lives in the arm's owned scratch dir and hashes to
  // the descriptor digest — a sidecar needs only the descriptor.
  const recordPath = join(
    descriptor.gitDir,
    "pi-review-gate",
    "checkpoints",
    "window-descriptor",
    `arm-${descriptor.armId}`,
    "record.json",
  );
  const published = await readFile(recordPath);
  assert.equal(createHash("sha256").update(published).digest("hex"), descriptor.digest);
  assert.equal(published.toString("utf8"), arm.value.encoded);

  // Round-trip through the strict decoder.
  assert.deepEqual(decodeGitCheckpointDescriptor(descriptorJson), descriptor);
});

test("fresh process loads the exact record from the descriptor after HEAD move and gc", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f1.txt"), "one\n");
  await commitAll(repo, "base f1");
  const armedF1 = "one\nstaged\nunstaged\n";
  await writeFile(join(repo, "f1.txt"), "one\nstaged\n");
  await git(repo, "add", "f1.txt");
  await writeFile(join(repo, "f1.txt"), armedF1);
  const untrackedBytes = Buffer.concat([Buffer.from("untracked baseline\n"), randomBytes(64 * 1024)]);
  await writeFile(join(repo, "notes.bin"), untrackedBytes);

  const arm = await armGitCheckpoint(repo, "window-descriptor-gc");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const base = arm.value.record.base;

  // The sidecar stores ONLY the compact descriptor — never the record.
  const sidecarFile = join(await mkTmp(), "sidecar.json");
  await writeFile(sidecarFile, encodeGitCheckpointDescriptor(arm.value.descriptor), "utf8");

  // Independent capture oracle: the fixture's own reference Git diffs for
  // the armed state, checked against the reloaded record below.
  const stagedRef = await git(repo, "diff", "--cached", "--binary", base);
  const unstagedRef = await git(repo, "diff", "--binary");

  // Move HEAD forward and run an aggressive GC. The owned pin ref must keep
  // the baseline commit alive.
  await writeFile(join(repo, "f1.txt"), "moved\n");
  await commitAll(repo, "move head");
  assert.notEqual(await headOid(repo), base);
  await git(repo, "gc", "--prune=now", "-q");

  // FRESH node process: descriptor → loadGitCheckpoint, nothing else. The
  // full record never crosses the process boundary as a file; the child
  // echoes the loaded bytes so the parent can prove exactness.
  const modulePath = join(__dirname, "..", "src", "git-checkpoint.js");
  const resultFile = join(await mkTmp(), "result.json");
  const childScript = [
    "const m = require(process.argv[1]);",
    "const fs = require('fs');",
    "(async () => {",
    "  const descriptor = m.decodeGitCheckpointDescriptor(fs.readFileSync(process.argv[2], 'utf8'));",
    "  const loaded = await m.loadGitCheckpoint(process.argv[3], descriptor);",
    "  if (loaded.status !== 'ok') { fs.writeFileSync(process.argv[4], JSON.stringify(loaded)); process.exit(1); }",
    "  fs.writeFileSync(process.argv[4], loaded.value.encoded);",
    "})().catch((e) => { console.error(e); process.exit(2); });",
  ].join("\n");
  let childCode = 0;
  try {
    execFileSync(process.execPath, ["-e", childScript, modulePath, sidecarFile, repo, resultFile], { stdio: "pipe" });
  } catch (error) {
    const err = error as { code?: number | string };
    childCode = typeof err.code === "number" ? err.code : 1;
  }
  assert.equal(childCode, 0, `fresh-process descriptor load failed: ${await readFile(resultFile, "utf8").catch(() => "?")}`);

  // Exact reload: the record the fresh process reconstructed from the
  // compact descriptor — after HEAD moved and gc --prune=now pruned
  // unreachable objects — is byte-identical to the published record.
  const reloadedEncoded = await readFile(resultFile, "utf8");
  assert.equal(reloadedEncoded, arm.value.encoded,
    "the record reloaded from the descriptor is byte-identical to the published record");
  // Capture correctness, independent of arm's own encoding: the reloaded
  // patch halves equal the fixture's reference diffs, and the binary
  // untracked entry survives with its exact bytes.
  const reloaded = decodeGitCheckpointRecord(reloadedEncoded);
  assert.equal(Buffer.from(reloaded.stagedPatchB64, "base64").toString("utf8"), stagedRef);
  assert.equal(Buffer.from(reloaded.unstagedPatchB64, "base64").toString("utf8"), unstagedRef);
  assert.deepEqual(reloaded.untracked.map((entry) => entry.path), ["notes.bin"]);
  assert.deepEqual(Buffer.from(reloaded.untracked[0]!.contentB64!, "base64"), untrackedBytes);
});

test("load fails closed on missing, corrupted, mismatched, and foreign data without mutating anything", async (t) => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  await writeFile(join(repo, "f.txt"), "v2 staged\n");
  await git(repo, "add", "f.txt");
  await writeFile(join(repo, "notes.txt"), "untracked baseline\n");

  const arm = await armGitCheckpoint(repo, "window-load-fail");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const { record, descriptor } = arm.value;
  const encoded = arm.value.encoded;
  const ref = checkpointRefForWindow("window-load-fail");
  const recordPath = join(
    descriptor.gitDir,
    "pi-review-gate",
    "checkpoints",
    "window-load-fail",
    `arm-${descriptor.armId}`,
    "record.json",
  );
  const sidecarFile = join(await mkTmp(), "sidecar.json");
  await writeFile(sidecarFile, encodeGitCheckpointDescriptor(descriptor), "utf8");

  // Sanity: a clean load succeeds and returns the full record in memory.
  const ok = await loadGitCheckpoint(repo, descriptor);
  assert.equal(ok.status, "ok");
  if (ok.status === "ok") {
    assert.deepEqual(ok.value.record, record);
    assert.equal(ok.value.encoded, encoded);
  }

  // 1. Wrong checkout: the same descriptor in a different repository.
  const otherRepo = await initRepo();
  const wrongRepo = await loadGitCheckpoint(otherRepo, descriptor);
  assert.equal(wrongRepo.status, "failed");
  if (wrongRepo.status === "failed") assert.equal(wrongRepo.reason, "wrong_repository");

  // Case 1 never touched the sidecar or the published record.
  assert.equal((await readFile(sidecarFile)).toString("utf8"), encodeGitCheckpointDescriptor(descriptor));
  assert.equal((await readFile(recordPath)).toString("utf8"), encoded);

  // 4. Truncated record file: digest mismatch before any decode.
  await writeFile(recordPath, encoded.slice(0, 64), "utf8");
  const truncated = await loadGitCheckpoint(repo, descriptor);
  assert.equal(truncated.status, "failed");
  if (truncated.status === "failed") assert.equal(truncated.reason, "checkpoint_digest_mismatch");

  // 5. Record file missing entirely.
  await rm(recordPath);
  const noData = await loadGitCheckpoint(repo, descriptor);
  assert.equal(noData.status, "failed");
  if (noData.status === "failed") assert.equal(noData.reason, "checkpoint_data_missing");

  // 6. Structurally invalid record with a matching digest: strict decode
  //    still fails closed.
  const badJson = "{ definitely not json";
  const forgedDescriptor = { ...descriptor, digest: createHash("sha256").update(badJson, "utf8").digest("hex") };
  await writeFile(recordPath, badJson, "utf8");
  const malformed = await loadGitCheckpoint(repo, forgedDescriptor);
  assert.equal(malformed.status, "failed");
  if (malformed.status === "failed") assert.equal(malformed.reason, "malformed_record");

  // 7. Valid record with a tampered field and matching digest: the
  //    descriptor/record cross-check fails (the digest alone cannot bind the
  //    identity fields to the descriptor).
  const tampered = JSON.parse(encoded) as Record<string, unknown>;
  tampered.base = "b".repeat(40);
  const tamperedJson = JSON.stringify(tampered);
  const forged2 = { ...descriptor, digest: createHash("sha256").update(tamperedJson, "utf8").digest("hex") };
  await writeFile(recordPath, tamperedJson, "utf8");
  const fieldMismatch = await loadGitCheckpoint(repo, forged2);
  assert.equal(fieldMismatch.status, "failed");
  if (fieldMismatch.status === "failed") assert.equal(fieldMismatch.reason, "descriptor_record_mismatch");

  // 8. Structurally invalid descriptors are refused before any I/O.
  const badArm = await loadGitCheckpoint(repo, { ...descriptor, armId: "ZZ" });
  assert.equal(badArm.status, "failed");
  if (badArm.status === "failed") assert.equal(badArm.reason, "malformed_descriptor");
  for (const [field, value] of [
    ["windowId", "../evil"],
    ["ref", checkpointRefForWindow("another-window")],
    ["digest", "xyz"],
    ["gitDir", "relative/path"],
  ] as const) {
    const bad = await loadGitCheckpoint(repo, { ...descriptor, [field]: value });
    assert.equal(bad.status, "failed", `expected malformed_descriptor for ${field}`);
    if (bad.status === "failed") assert.equal(bad.reason, "malformed_descriptor");
  }
  assert.throws(() => decodeGitCheckpointDescriptor("not json"), /malformed checkpoint descriptor/);

  // 8b. Over-sized record: refused before buffering (the load path bounds
  // memory the way arm bounds its large captures). With tiny configured
  // caps the load cap is 2 * (2*16 + 16) = 96 bytes, so a 97-byte file
  // must fail at the size gate — before any digest/decode work.
  await writeFile(recordPath, "x".repeat(97), "utf8");
  const oversized = await loadGitCheckpoint(repo, descriptor, { maxPatchBytes: 16, maxUntrackedBytes: 16 });
  assert.equal(oversized.status, "failed");
  if (oversized.status === "failed") {
    assert.equal(oversized.reason, "malformed_record");
    assert.match(oversized.detail ?? "", /above the \d+-byte load cap/);
  }

  // 8c. Non-regular targets are refused before any read: a planted symlink
  // to a character device reports size 0 to stat but would read unbounded,
  // and a direct symlink is not the regular file publishRecordDurable
  // publishes (O_NOFOLLOW rejects it at open).
  // This is its own subtest so a host without symlink capability skips only
  // the planted links: the parent still enforces every case after it.
  await t.test("planted record symlinks are refused", async (linkTest) => {
    if (!canCreateTestSymlink(linkTest, "file")) return;
    // The non-regular-target plant keeps an EXISTING non-regular target on
    // every host: POSIX links to /dev/zero; native Windows has no /dev/zero
    // (a file-symlink there dangles to ENOENT), so it plants a real
    // directory symlink — not a junction — to an owned existing directory,
    // gated on the same host's directory-symlink capability probe. Either
    // way the follow-stat sees a non-regular file and load refuses before
    // any read. The regular-file link and loop plants below stay exact on
    // every host.
    const canPlantNonregularTarget = process.platform !== "win32" || canCreateTestSymlink(linkTest, "dir");
    if (canPlantNonregularTarget) {
      await rm(recordPath);
      if (process.platform === "win32") {
        const specialTarget = join(repo, "special-target-dir");
        await mkdir(specialTarget);
        await symlink(specialTarget, recordPath, "dir");
      } else {
        await symlink("/dev/zero", recordPath);
      }
      const special = await loadGitCheckpoint(repo, descriptor);
      assert.equal(special.status, "failed");
      if (special.status === "failed") {
        assert.equal(special.reason, "malformed_record");
        assert.match(special.detail ?? "", /not a regular file/);
      }
    }
    await rm(recordPath);
    await symlink(join(repo, "f.txt"), recordPath);
    const linked = await loadGitCheckpoint(repo, descriptor);
    assert.equal(linked.status, "failed");
    if (linked.status === "failed") {
      assert.equal(linked.reason, "malformed_record");
      assert.match(linked.detail ?? "", /symlink/);
    }
    // A symlink loop at the record path is planted data too: it fails closed
    // at the pre-read stat as malformed_record, not a git failure.
    await rm(recordPath);
    await symlink(recordPath, recordPath);
    const looped = await loadGitCheckpoint(repo, descriptor);
    assert.equal(looped.status, "failed");
    if (looped.status === "failed") {
      assert.equal(looped.reason, "malformed_record");
      assert.match(looped.detail ?? "", /symlink/);
    }
  });
  // Remove the planted symlink (or, when the links were skipped, the
  // over-sized record) so the healed load below writes a fresh regular file.
  await rm(recordPath);

  // Restoring the published record makes the load verifiable again (the pin
  // was never destroyed above, so its generation proof is intact).
  await writeFile(recordPath, encoded, "utf8");
  const healed = await loadGitCheckpoint(repo, descriptor);
  assert.equal(healed.status, "ok");

  // 9. Pin moved to a different commit (run last: it leaves the pin moved,
  // so no further loads follow).
  await commitAll(repo, "extra commit");
  const otherHead = await headOid(repo);
  await git(repo, "update-ref", ref, otherHead);
  const moved = await loadGitCheckpoint(repo, descriptor);
  assert.equal(moved.status, "failed");
  if (moved.status === "failed") assert.equal(moved.reason, "pin_ref_mismatch");

  // 10. Pin deleted.
  await git(repo, "update-ref", "-d", ref);
  const missingPin = await loadGitCheckpoint(repo, descriptor);
  assert.equal(missingPin.status, "failed");
  if (missingPin.status === "failed") assert.equal(missingPin.reason, "pin_ref_missing");
});

test("stale same-base owner cannot release a newer arm reusing the window id", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f.txt"), "v1\n");
  await commitAll(repo, "base f");
  await writeFile(join(repo, "f.txt"), "v2 staged\n");
  await git(repo, "add", "f.txt");

  const first = await armGitCheckpoint(repo, "window-stale");
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  const { record: firstRecord, descriptor: firstDescriptor } = first.value;

  // Release the first generation properly.
  const relFirst = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: firstRecord.base,
    armId: firstDescriptor.armId,
  });
  assert.equal(relFirst.status, "ok");
  if (relFirst.status === "ok") assert.equal(relFirst.value.released, true);

  // Re-arm at the SAME commit (no new HEAD): same base, new generation.
  const second = await armGitCheckpoint(repo, "window-stale");
  assert.equal(second.status, "ok");
  if (second.status !== "ok") return;
  const { record: secondRecord, descriptor: secondDescriptor } = second.value;
  assert.equal(secondRecord.base, firstRecord.base, "test premise: both generations pin the same commit");
  assert.notEqual(secondDescriptor.armId, firstDescriptor.armId);

  const ref = checkpointRefForWindow("window-stale");
  const windowScratch = join(repo, ".git", "pi-review-gate", "checkpoints", "window-stale");
  const snapshot = async () => ({
    refTarget: (await git(repo, "rev-parse", "--verify", ref)).trim(),
    scratch: await collectFiles(windowScratch),
  });
  const before = await snapshot();
  assert.equal(before.refTarget, secondRecord.base);

  // The stale owner holds the SAME base but an OLD generation nonce: refused
  // by the generation proof, and nothing is touched.
  const stale = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: firstRecord.base,
    armId: firstDescriptor.armId,
  });
  assert.equal(stale.status, "failed");
  if (stale.status === "failed") assert.equal(stale.reason, "release_owner_stale");
  assert.deepEqual(await snapshot(), before);

  // A correct base with a wrong generation is refused the same way.
  const wrongGen = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: secondRecord.base,
    armId: firstDescriptor.armId,
  });
  assert.equal(wrongGen.status, "failed");
  if (wrongGen.status === "failed") assert.equal(wrongGen.reason, "release_owner_stale");
  assert.deepEqual(await snapshot(), before);

  // A wrong base with the correct generation is refused by the base gate.
  const initialBase = (await git(repo, "rev-parse", "HEAD~1")).trim();
  const wrongBase = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: initialBase,
    armId: secondDescriptor.armId,
  });
  assert.equal(wrongBase.status, "failed");
  if (wrongBase.status === "failed") assert.equal(wrongBase.reason, "pin_ref_mismatch");
  assert.deepEqual(await snapshot(), before);

  // Missing generation data is refused before any Git work.
  const missingData = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: secondRecord.base,
  } as GitCheckpointReleaseOptions);
  assert.equal(missingData.status, "failed");
  if (missingData.status === "failed") assert.equal(missingData.reason, "release_owner_required");

  // The current owner releases cleanly; the stale owner's data now refers to
  // a gone pin and is an idempotent no-op that touches nothing.
  const relSecond = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: secondRecord.base,
    armId: secondDescriptor.armId,
  });
  assert.equal(relSecond.status, "ok");
  if (relSecond.status === "ok") assert.equal(relSecond.value.released, true);
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", ref)).code, 0);
  await assert.rejects(stat(windowScratch));

  const staleAfter = await releaseGitCheckpointPin(repo, "window-stale", {
    expectedBase: firstRecord.base,
    armId: firstDescriptor.armId,
  });
  assert.equal(staleAfter.status, "ok");
  if (staleAfter.status === "ok") assert.equal(staleAfter.value.released, false);
});

test("same-base re-arm waits for release through deletion and owned scratch cleanup", async () => {
  const repo = await initRepo();
  const windowId = "window-release-race";
  const first = await armGitCheckpoint(repo, windowId);
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  const a = first.value.descriptor;
  const windowDir = join(a.gitDir, "pi-review-gate", "checkpoints", windowId);
  let signalDeleted!: () => void;
  const deleted = new Promise<void>((resolve) => { signalDeleted = resolve; });
  let resumeRelease!: () => void;
  const resume = new Promise<void>((resolve) => { resumeRelease = resolve; });
  const release = releaseGitCheckpointPin(repo, windowId, {
    expectedBase: a.base, armId: a.armId,
    faultHooks: { afterPinReleaseDelete: async () => { signalDeleted(); await resume; } },
  });
  await deleted;
  // The pin is absent but release still owns the window mutex. Another
  // process may already be attempting to create the same-base generation.
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", a.ref)).code, 0);
  let signalContended!: () => void;
  const contended = new Promise<void>((resolve) => { signalContended = resolve; });
  let armSettled = false;
  const secondPromise = armGitCheckpoint(repo, windowId, {
    faultHooks: { onPinLockContended: () => { signalContended(); } },
  }).then((result) => { armSettled = true; return result; });
  try {
    await contended;
    assert.equal(armSettled, false, "re-arm must wait for release cleanup after reaching the pin lock");
  } finally {
    resumeRelease();
  }
  const released = await release;
  assert.equal(released.status, "ok");
  if (released.status === "ok") assert.equal(released.value.released, true);
  const second = await secondPromise;
  assert.equal(second.status, "ok", second.status === "failed" ? second.detail : "");
  if (second.status !== "ok") return;
  const b = second.value.descriptor;
  assert.equal(b.base, a.base);
  assert.notEqual(b.armId, a.armId);
  await assert.rejects(stat(join(windowDir, `arm-${a.armId}`)));
  assert.deepEqual(await readFile(join(windowDir, `arm-${b.armId}`, "record.json"), "utf8"), second.value.encoded);
  const stale = await releaseGitCheckpointPin(repo, windowId, { expectedBase: a.base, armId: a.armId });
  assert.equal(stale.status, "failed");
  if (stale.status === "failed") assert.equal(stale.reason, "release_owner_stale");
  assert.equal((await git(repo, "rev-parse", "--verify", b.ref)).trim(), b.base);
  assert.equal((await loadGitCheckpoint(repo, b)).status, "ok");
  const relB = await releaseGitCheckpointPin(repo, windowId, { expectedBase: b.base, armId: b.armId });
  assert.equal(relB.status, "ok");
  await assert.rejects(stat(windowDir));
});

test("release removes only its generation's scratch when stale scratch survived", async () => {
  const repo = await initRepo();
  const first = await armGitCheckpoint(repo, "window-owned-cleanup");
  assert.equal(first.status, "ok");
  if (first.status !== "ok") return;
  const a = first.value.descriptor;
  const released = await releaseGitCheckpointPin(repo, a.windowId, { expectedBase: a.base, armId: a.armId });
  assert.equal(released.status, "ok");
  const staleDir = join(a.gitDir, "pi-review-gate", "checkpoints", a.windowId, `arm-${a.armId}`);
  await mkdir(staleDir, { recursive: true });
  await writeFile(join(staleDir, "record.json"), first.value.encoded);
  const second = await armGitCheckpoint(repo, a.windowId);
  assert.equal(second.status, "ok");
  if (second.status !== "ok") return;
  const b = second.value.descriptor;
  const relB = await releaseGitCheckpointPin(repo, b.windowId, { expectedBase: b.base, armId: b.armId });
  assert.equal(relB.status, "ok");
  assert.equal(await readFile(join(staleDir, "record.json"), "utf8"), first.value.encoded);
  await assert.rejects(stat(join(a.gitDir, "pi-review-gate", "checkpoints", a.windowId, `arm-${b.armId}`)));
});

test("load refuses a stale same-base record that survived an interrupted release", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f1.txt"), "one\n");
  await commitAll(repo, "base f1");
  // Arm A: staged + unstaged state at the base commit.
  await writeFile(join(repo, "f1.txt"), "one\nA-staged\n");
  await git(repo, "add", "f1.txt");
  await writeFile(join(repo, "f1.txt"), "one\nA-staged\nA-unstaged\n");
  const armA = await armGitCheckpoint(repo, "window-stale-load");
  assert.equal(armA.status, "ok");
  if (armA.status !== "ok") return;
  const descriptorA = armA.value.descriptor;
  const encodedA = armA.value.encoded;

  // Release A cleanly and re-arm B at the SAME commit (same base).
  const relA = await releaseGitCheckpointPin(repo, "window-stale-load", { expectedBase: descriptorA.base, armId: descriptorA.armId });
  assert.equal(relA.status, "ok");
  if (relA.status === "ok") assert.equal(relA.value.released, true);
  const armB = await armGitCheckpoint(repo, "window-stale-load");
  assert.equal(armB.status, "ok");
  if (armB.status !== "ok") return;
  const descriptorB = armB.value.descriptor;
  assert.notEqual(descriptorB.armId, descriptorA.armId);

  // Simulate a stale record that survived the release (best-effort rm
  // failure, or a crash between the ref delete and the scratch removal):
  // recreate arm A's exact published record in its owned directory.
  const staleDir = join(descriptorA.gitDir, "pi-review-gate", "checkpoints", "window-stale-load", `arm-${descriptorA.armId}`);
  await mkdir(staleDir, { recursive: true });
  await writeFile(join(staleDir, "record.json"), encodedA, "utf8");

  // The stale descriptor must fail closed at the generation gate: its data is
  // intact and digest-valid, but the pin now belongs to arm B.
  const staleLoad = await loadGitCheckpoint(repo, descriptorA);
  assert.equal(staleLoad.status, "failed");
  if (staleLoad.status === "failed") assert.equal(staleLoad.reason, "pin_generation_mismatch");

  // The current generation loads fine from its own descriptor.
  const freshLoad = await loadGitCheckpoint(repo, descriptorB);
  assert.equal(freshLoad.status, "ok");
  if (freshLoad.status === "ok") assert.equal(freshLoad.value.record.armId, descriptorB.armId);

  // Load never mutates: the stale record is still in place after both loads.
  assert.deepEqual(await readFile(join(staleDir, "record.json")), Buffer.from(encodedA, "utf8"));

  // The raw-record entry point is generation-gated too: persisting the
  // encoded record instead of the descriptor must not bypass the proof.
  // Drift the worktree first so a gate failure could not silently rewrite
  // newer data.
  await writeFile(join(repo, "f1.txt"), "one\nA-staged\nnewer-work\n");
  const indexBefore = await readFile(indexPath(repo));
  const fileBefore = await readFile(join(repo, "f1.txt"), "utf8");
  const staleCompare = await compareToGitCheckpoint(repo, encodedA);
  assert.equal(staleCompare.status, "failed");
  if (staleCompare.status === "failed") assert.equal(staleCompare.reason, "pin_generation_mismatch");
  // The newer worktree data survived: the refused entry point mutated nothing.
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(await readFile(join(repo, "f1.txt"), "utf8"), fileBefore);

  // The current owner releases cleanly.
  const relB = await releaseGitCheckpointPin(repo, "window-stale-load", { expectedBase: descriptorB.base, armId: descriptorB.armId });
  assert.equal(relB.status, "ok");
});

test("failed-arm cleanup never deletes a newer generation's same-base pin", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "f1.txt"), "one\n");
  await commitAll(repo, "base f1");
  const ref = checkpointRefForWindow("window-cleanup-race");

  let armCId = "";
  let descriptorD: GitCheckpointDescriptor | undefined;
  // Arm C in flight; the deterministic seam between its two patch captures
  // plays the concurrent owner: delete C's pin (documented operator-recovery
  // form) and re-arm D at the SAME commit. C's scratch stays until C's own
  // cleanup removes it — that removal is part of what we assert below.
  const armC = await armGitCheckpoint(repo, "window-cleanup-race", {
    faultHooks: {
      betweenPatchCaptures: async () => {
        const base = await headOid(repo);
        const subject = (await git(repo, "log", "-g", "-1", "--format=%gs", ref)).trim();
        assert.match(subject, /^prg-git-checkpoint arm-[0-9a-f]{16}$/);
        armCId = subject.slice("prg-git-checkpoint arm-".length);
        // Expected-value delete of C's own pin: the documented recovery form.
        await git(repo, "update-ref", "--no-deref", "-d", ref, base);
        const armD = await armGitCheckpoint(repo, "window-cleanup-race");
        assert.equal(armD.status, "ok");
        if (armD.status !== "ok") throw new Error("re-arm D failed");
        descriptorD = armD.value.descriptor;
        // Dirty the tracked worktree so C's post-seam unstaged diff can no
        // longer match its pre-capture signature: C must fail with
        // capture_inconsistent and run cleanup against a pin that D owns.
        await writeFile(join(repo, "f1.txt"), "one\nraced\n");
      },
    },
  });
  assert.equal(armC.status, "failed");
  if (armC.status !== "failed") return;
  assert.equal(armC.reason, "capture_inconsistent");
  assert.ok(descriptorD !== undefined, "re-arm D did not complete");
  const d = descriptorD;

  // The NEWER generation's pin must survive C's cleanup: a base-only CAS in
  // the old cleanup would have deleted it here (same base commit).
  assert.equal((await git(repo, "rev-parse", "--verify", ref)).trim(), await headOid(repo));
  const subjectAfter = (await git(repo, "log", "-g", "-1", "--format=%gs", ref)).trim();
  assert.equal(subjectAfter, `prg-git-checkpoint arm-${d.armId}`);

  // D's record is intact and loads; C's scratch is gone.
  const loadD = await loadGitCheckpoint(repo, d);
  assert.equal(loadD.status, "ok");
  await assert.rejects(stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-cleanup-race", `arm-${armCId}`)));

  // The current owner can still release cleanly.
  const relD = await releaseGitCheckpointPin(repo, "window-cleanup-race", { expectedBase: d.base, armId: d.armId });
  assert.equal(relD.status, "ok");
});

test("selective advancement replaces only selected paths and keeps unrelated changes reviewable", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  await writeFile(join(repo, "a"), "a base\n");
  await writeFile(join(repo, "ab"), "ab base\n");
  await writeFile(join(repo, "unrelated.txt"), "unrelated base\n");
  await writeFile(join(repo, "log.txt"), "log base\n");
  const committedBinary = Buffer.concat([Buffer.from([0]), randomBytes(127)]);
  await mkdir(join(repo, "landed"), { recursive: true });
  await writeFile(join(repo, "landed/data.bin"), committedBinary);
  await writeFile(join(repo, "landed/run.sh"), "#!/bin/sh\necho run\n");
  await chmod(join(repo, "landed/run.sh"), 0o644);
  await writeFile(join(repo, "landed/target-one"), "target one\n");
  await writeFile(join(repo, "landed/target-two"), "target two\n");
  await symlink("target-one", join(repo, "landed/link"));
  await commitAll(repo, "selective base");
  await writeFile(join(repo, ".gitignore"), "log.txt\nsecret*\n");
  await commitAll(repo, "ignore tracked log");

  // The old baseline includes complete staged+unstaged deltas that must
  // survive for unselected paths, plus exact untracked state.
  await writeFile(join(repo, "a"), "a staged\n");
  await git(repo, "add", "a");
  await writeFile(join(repo, "a"), "a armed\n");
  await writeFile(join(repo, "unrelated.txt"), "unrelated staged\n");
  await git(repo, "add", "unrelated.txt");
  await writeFile(join(repo, "unrelated.txt"), "unrelated armed\n");
  await writeFile(join(repo, "log.txt"), "log armed\n");
  const oldOutside = randomBytes(73);
  await writeFile(join(repo, "outside.bin"), oldOutside);
  await writeFile(join(repo, "landed/old.txt"), "old landed untracked\n");
  await writeFile(join(repo, "secret-before.txt"), "ignored\n");

  const arm = await armGitCheckpoint(repo, "window-advance-old");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const oldDescriptor = arm.value.descriptor;
  const oldRecordPath = join(oldDescriptor.gitDir, "pi-review-gate", "checkpoints", oldDescriptor.windowId,
    `arm-${oldDescriptor.armId}`, "record.json");
  const oldRecordBytes = await readFile(oldRecordPath);

  // Advance `a` and the `landed/` subtree through the current index and
  // worktree, preserving staged/unstaged, binary, mode, symlink, and
  // untracked distinctions. Unselected tracked/untracked paths drift too.
  await writeFile(join(repo, "a"), "a selected staged\n");
  await git(repo, "add", "a");
  await writeFile(join(repo, "a"), "a selected worktree\n");
  await writeFile(join(repo, "ab"), "ab newer\n");
  await writeFile(join(repo, "unrelated.txt"), "unrelated newer\n");
  await writeFile(join(repo, "log.txt"), "log newer\n");

  const stagedBinary = Buffer.from(committedBinary);
  stagedBinary.fill(0xa1, 20, 45);
  await writeFile(join(repo, "landed/data.bin"), stagedBinary);
  await git(repo, "add", "landed/data.bin");
  const liveBinary = Buffer.from(stagedBinary);
  liveBinary.fill(0xb2, 80, 111);
  await writeFile(join(repo, "landed/data.bin"), liveBinary);
  // Tracked mode-only transition for landed/run.sh: on POSIX the chmod
  // plus `git add` genuinely stages 100644 → 100755 (worktree modes are
  // detected there). On native Windows the bare chmod yields no executable
  // bit for `git add` to stage, so only there `update-index --chmod=+x`
  // puts 100755 in the live index.
  await chmod(join(repo, "landed/run.sh"), 0o755);
  await git(repo, "add", "landed/run.sh");
  if (process.platform === "win32") {
    await git(repo, "update-index", "--chmod=+x", "landed/run.sh");
    // Genuine index evidence: HEAD keeps 100644, the live index carries the
    // staged 100755, for the identical blob.
    const runTreeLine = (await git(repo, "ls-tree", "HEAD", "--", "landed/run.sh")).trim();
    const runIndexLine = (await git(repo, "ls-files", "-s", "--", "landed/run.sh")).trim();
    assert.equal(runTreeLine.split(" ")[0], "100644", "HEAD keeps the pre-transition mode for landed/run.sh");
    assert.equal(runIndexLine.split(" ")[0], "100755", "the live index carries the staged 100755 mode for landed/run.sh");
    assert.equal(runIndexLine.split(" ")[1], runTreeLine.split(" ")[2].split("\t")[0], "the landed/run.sh mode-only change keeps the identical blob");
  }
  await rm(join(repo, "landed/link"));
  await symlink("target-two", join(repo, "landed/link"));
  await git(repo, "add", "landed/link");
  await writeFile(join(repo, "landed/old.txt"), "landed latest untracked\n");
  const selectedRaw = randomBytes(257);
  await writeFile(join(repo, "landed/new.bin"), selectedRaw);
  await chmod(join(repo, "landed/new.bin"), 0o751);
  await symlink("old.txt", join(repo, "landed/new-link"));

  const currentOutside = randomBytes(41);
  await writeFile(join(repo, "outside.bin"), currentOutside);
  await writeFile(join(repo, "outside-late.txt"), "unrelated addition\n");
  await writeFile(join(repo, "secret-after.txt"), "ignored\n");

  const headBefore = await headOid(repo);
  const indexBefore = await readFile(indexPath(repo));
  const statusBefore = await git(repo, "status", "--porcelain");
  const advanced = await advanceGitCheckpoint(repo, oldDescriptor, ["a", "landed"], "window-advance-new");
  assert.equal(advanced.status, "ok", JSON.stringify(advanced));
  if (advanced.status !== "ok") return;
  const descriptor = advanced.value.descriptor;

  // Selective advancement is strictly read-only with respect to the live
  // checkout. The old descriptor's publication is byte-for-byte unchanged.
  assert.equal(await headOid(repo), headBefore);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
  assert.deepEqual(await readFile(oldRecordPath), oldRecordBytes);
  assert.equal(await readFile(join(repo, "a"), "utf8"), "a selected worktree\n");
  assert.deepEqual(await readFile(join(repo, "landed/data.bin")), liveBinary);
  // Live worktree observation: the exact 0o755 POSIX reports for the
  // chmod'ed executable, the genuine 0o666 native Windows reports.
  assert.equal((await stat(join(repo, "landed/run.sh"))).mode & 0o777, expectedPinnedHostModeBits(0o755));
  assert.equal(await readlink(join(repo, "landed/link")), "target-two");

  const loaded = await loadGitCheckpoint(repo, descriptor);
  assert.equal(loaded.status, "ok");
  if (loaded.status !== "ok") return;
  const selectedBinaryEntry = loaded.value.record.untracked.find((entry) => entry.path === "landed/new.bin");
  assert.equal(selectedBinaryEntry?.kind, "file");
  // Untracked snapshot mode of the chmod-pinned 0o751 file: the exact
  // pinned bits on POSIX, the genuine 0o666 native Windows reports.
  assert.equal(selectedBinaryEntry?.mode & 0o777, expectedPinnedHostModeBits(0o751));
  assert.deepEqual(Buffer.from(selectedBinaryEntry?.contentB64 ?? "", "base64"), selectedRaw);
  assert.equal(loaded.value.record.untracked.find((entry) => entry.path === "landed/new-link")?.target, "old.txt");
  assert.deepEqual(
    Buffer.from(loaded.value.record.untracked.find((entry) => entry.path === "outside.bin")?.contentB64 ?? "", "base64"),
    oldOutside,
    "unselected untracked bytes remain the old baseline despite a newer live edit",
  );

  const compared = await compareToGitCheckpoint(repo, loaded.value.encoded, {}, true);
  assert.equal(compared.status, "ok");
  if (compared.status !== "ok") return;
  assert.deepEqual(compared.value.trackedChanges.map((change) => change.path), ["a", "ab", "landed/data.bin", "log.txt", "unrelated.txt"]);
  assert.deepEqual(compared.value.untrackedAdded, ["outside-late.txt"]);
  assert.deepEqual(compared.value.untrackedRemoved, []);
  assert.deepEqual(compared.value.untrackedModified, ["outside.bin"]);
  // `compareToGitCheckpoint` retains its changed-only behavior: staged and
  // unstaged differences within an armed pair are still reviewable, while
  // selected untracked entries match their newly captured baseline.
  assert.ok(compared.value.trackedChanges.some((change) => change.path === "ab"));
  assert.ok(compared.value.trackedChanges.some((change) => change.path === "unrelated.txt"));
  assert.ok(!compared.value.untrackedChanges.some((change) => change.path.startsWith("landed/")));
  assert.ok(!compared.value.untrackedChanges.some((change) => change.path.startsWith("secret-")));
  // Exact worktree-baseline bytes inside the advanced record: the selected
  // paths' newest bytes and the unselected dirty baseline are all retained.
  const baselineOf = (path: string) => compared.value.trackedChanges.find((change) => change.path === path)?.oldBytes;
  assert.deepEqual(baselineOf("a"), Buffer.from("a selected worktree\n"), "the selected worktree bytes are the advanced baseline");
  assert.deepEqual(baselineOf("unrelated.txt"), Buffer.from("unrelated armed\n"), "the unselected dirty baseline is retained");
  assert.deepEqual(baselineOf("log.txt"), Buffer.from("log armed\n"), "the tracked-but-ignored baseline is retained");
  assert.deepEqual(baselineOf("landed/data.bin"), liveBinary, "the selected binary worktree bytes are the advanced baseline");

  // The old generation is still independently valid and owns its original ref.
  const oldStillValid = await loadGitCheckpoint(repo, oldDescriptor);
  assert.equal(oldStillValid.status, "ok");

  // The advanced record's staged and unstaged patches remain complete
  // relative to the pinned commit — the selected paths, the unselected
  // dirty tracked baseline, tracked-but-ignored log, and the binary delta:
  // exact added-side content of the composed patch pair.
  const advancedStaged = Buffer.from(loaded.value.record.stagedPatchB64, "base64").toString("utf8");
  assert.match(advancedStaged, /^\+a selected staged$/m);
  assert.match(advancedStaged, /^\+unrelated staged$/m);
  assert.match(advancedStaged, /GIT binary patch/);
  // The advanced record preserved the staged 100644 → 100755 mode-only
  // transition carried by the Windows staged index delta.
  if (process.platform === "win32") {
    assert.match(advancedStaged, /diff --git a\/landed\/run\.sh b\/landed\/run\.sh\nold mode 100644\nnew mode 100755/,
      "the advanced staged patch keeps the exact landed/run.sh mode-only transition");
  }
  const advancedUnstaged = Buffer.from(loaded.value.record.unstagedPatchB64, "base64").toString("utf8");
  assert.match(advancedUnstaged, /^\+a selected worktree$/m);
  assert.match(advancedUnstaged, /^\+unrelated armed$/m);
  assert.match(advancedUnstaged, /^\+log armed$/m);
  // Blob-identity oracle for the binary path's intermediate staged state:
  // replay the advanced record's patch pair onto a disposable index in
  // owned scratch (never the live index) and check the landed blobs. The
  // staged half alone must land the exact base-to-staged binary bytes and
  // the selected staged text; the composed pair must land the worktree bytes.
  const replayDir = await mkTmp();
  const replayIndex = join(replayDir, "replay-index");
  const replayEnv = { ...GIT_ENV, GIT_INDEX_FILE: replayIndex };
  const replayStagedFile = join(replayDir, "staged.patch");
  const replayUnstagedFile = join(replayDir, "unstaged.patch");
  await writeFile(replayStagedFile, Buffer.from(loaded.value.record.stagedPatchB64, "base64"));
  await writeFile(replayUnstagedFile, Buffer.from(loaded.value.record.unstagedPatchB64, "base64"));
  const gitReplay = (args: string[]) => execFileAsync("git", args, { cwd: repo, env: replayEnv, encoding: "buffer" });
  await gitReplay(["read-tree", descriptor.base]);
  await gitReplay(["apply", "--cached", "--binary", replayStagedFile]);
  assert.deepEqual((await gitReplay(["cat-file", "blob", ":landed/data.bin"])).stdout, stagedBinary,
    "the advanced staged patch lands the exact base-to-staged binary bytes");
  assert.equal((await gitReplay(["cat-file", "blob", ":a"])).stdout.toString("utf8"), "a selected staged\n",
    "the advanced staged patch lands the exact selected staged text");
  assert.equal((await gitReplay(["cat-file", "blob", ":unrelated.txt"])).stdout.toString("utf8"), "unrelated staged\n",
    "the advanced staged patch retains the exact unselected staged text");
  await gitReplay(["apply", "--cached", "--binary", replayUnstagedFile]);
  assert.deepEqual((await gitReplay(["cat-file", "blob", ":landed/data.bin"])).stdout, liveBinary,
    "the advanced unstaged patch lands the exact staged-to-worktree binary bytes");
  // The live checkout is untouched, and the unrelated untracked addition
  // is still exactly where the advance left it.
  assert.equal(await readFile(join(repo, "outside-late.txt"), "utf8"), "unrelated addition\n");
});

test("selective descriptor loads exact selected binary and symlink state after HEAD movement and GC", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const repo = await initRepo();
  await writeFile(join(repo, "tracked.bin"), randomBytes(256));
  await commitAll(repo, "binary base");
  await mkdir(join(repo, "landed"), { recursive: true });
  await writeFile(join(repo, "landed/blob.bin"), "old raw bytes\0\xff");
  await writeFile(join(repo, "landed/run.sh"), "#!/bin/sh\necho old\n");
  await chmod(join(repo, "landed/run.sh"), 0o644);
  await writeFile(join(repo, "landed/target"), "target\n");
  await symlink("target", join(repo, "landed/link"));
  const arm = await armGitCheckpoint(repo, "window-advance-restart-old");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;

  const raw = Buffer.from([0, 1, 2, 0xff, 0x80, 0x0a]);
  await writeFile(join(repo, "landed/blob.bin"), raw);
  await chmod(join(repo, "landed/run.sh"), 0o751);
  await writeFile(join(repo, "landed/run.sh"), "#!/bin/sh\necho newest\n");
  await rm(join(repo, "landed/link"));
  const exactLinkTarget = join("..", "tracked.bin");
  await symlink(exactLinkTarget, join(repo, "landed/link"));
  assert.equal(await readlink(join(repo, "landed/link")), exactLinkTarget,
    "the live link carries the exact native target spelling at creation");
  const advanced = await advanceGitCheckpoint(repo, arm.value.descriptor, ["landed"], "window-advance-restart-new");
  assert.equal(advanced.status, "ok", JSON.stringify(advanced));
  if (advanced.status !== "ok") return;
  const descriptor = advanced.value.descriptor;

  const descriptorFile = join(await mkTmp(), "descriptor.json");
  const resultFile = join(await mkTmp(), "result.json");
  await writeFile(descriptorFile, encodeGitCheckpointDescriptor(descriptor));
  const base = descriptor.base;
  await writeFile(join(repo, "future.txt"), "post-base commit\n");
  await git(repo, "add", "future.txt");
  await git(repo, "commit", "--only", "-q", "-m", "move HEAD", "--", "future.txt");
  assert.notEqual(await headOid(repo), base);
  await git(repo, "gc", "--prune=now", "-q");
  assert.equal((await gitTolerant(repo, "cat-file", "-e", `${base}^{commit}`)).code, 0);

  // Load by compact descriptor from a fresh Node process as a restart
  // would, then prove the advanced record itself carries the exact
  // selected raw bytes, file mode, and symlink target — the state a
  // reload publishes. The record is inspected through the strict decoder,
  // so these are the durable bytes, not live-worktree observations.
  const modulePath = join(__dirname, "..", "src", "git-checkpoint.js");
  const childScript = [
    "const m = require(process.argv[1]);",
    "const fs = require('fs');",
    "(async () => {",
    "  const descriptor = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
    "  const loaded = await m.loadGitCheckpoint(process.argv[3], descriptor);",
    "  if (loaded.status !== 'ok') throw new Error(JSON.stringify(loaded));",
    "  fs.writeFileSync(process.argv[4], loaded.value.encoded);",
    "})().catch((error) => { console.error(error); process.exit(2); });",
  ].join("\n");
  let childCode = 0;
  try {
    execFileSync(process.execPath, ["-e", childScript, modulePath, descriptorFile, repo, resultFile], { stdio: "pipe" });
  } catch (error) {
    const err = error as { code?: number | string };
    childCode = typeof err.code === "number" ? err.code : 1;
  }
  assert.equal(childCode, 0, `fresh descriptor load failed: ${await readFile(resultFile, "utf8").catch(() => "?")}`);
  const reloaded = decodeGitCheckpointRecord(await readFile(resultFile, "utf8"));
  const blobEntry = reloaded.untracked.find((entry) => entry.path === "landed/blob.bin");
  assert.deepEqual(Buffer.from(blobEntry?.contentB64 ?? "", "base64"), raw,
    "the advanced record keeps the exact selected raw bytes");
  const scriptEntry = reloaded.untracked.find((entry) => entry.path === "landed/run.sh");
  assert.ok(scriptEntry, "the advanced record contains landed/run.sh");
  assert.equal(Buffer.from(scriptEntry.contentB64 ?? "", "base64").toString("utf8"), "#!/bin/sh\necho newest\n",
    "the advanced record keeps the exact selected file bytes");
  assert.equal(scriptEntry.mode & 0o777, expectedPinnedHostModeBits(0o751), "the advanced record keeps the selected file mode");
  assert.equal(reloaded.untracked.find((entry) => entry.path === "landed/link")?.target, exactLinkTarget,
    "the advanced record keeps the exact symlink target");
});

test("selective advancement rejects unsafe paths and file/directory composition conflicts without damaging the old checkpoint", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "parent"), "tracked file\n");
  await commitAll(repo, "tracked parent");
  const arm = await armGitCheckpoint(repo, "window-advance-conflict-old");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const oldDescriptor = arm.value.descriptor;

  for (const unsafe of ["../escape", "/absolute", "a//b", "a/../b", "bad\0path", "bad\uFFFDpath"]) {
    const invalid = await advanceGitCheckpoint(repo, oldDescriptor, [unsafe], "window-advance-invalid");
    assert.equal(invalid.status, "failed");
    if (invalid.status === "failed") assert.equal(invalid.reason, "unsafe_advance_path");
  }

  // The old baseline retains the tracked parent file, while the selected
  // untracked child would require replacing it with a directory. Refuse the
  // ambiguous composition rather than publishing an unrestorable checkpoint.
  await rm(join(repo, "parent"));
  await mkdir(join(repo, "parent"));
  await writeFile(join(repo, "parent/child"), "new child\n");
  const indexBefore = await readFile(indexPath(repo));
  const fileBefore = await readFile(join(repo, "parent/child"));
  const headBefore = await headOid(repo);
  const failed = await advanceGitCheckpoint(repo, oldDescriptor, ["parent/child"], "window-advance-conflict-new");
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") assert.equal(failed.reason, "restore_path_conflict");

  assert.equal(await headOid(repo), headBefore);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.deepEqual(await readFile(join(repo, "parent/child")), fileBefore);
  assert.equal((await loadGitCheckpoint(repo, oldDescriptor)).status, "ok");
  assert.notEqual((await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow("window-advance-conflict-new"))).code, 0);
  await assert.rejects(stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-advance-conflict-new")));
});

test("selective advancement rejects retained untracked file/descendant conflicts", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "parent"), "old untracked file\n");
  const arm = await armGitCheckpoint(repo, "window-advance-untracked-conflict-old");
  assert.equal(arm.status, "ok");
  if (arm.status !== "ok") return;
  const oldDescriptor = arm.value.descriptor;
  assert.deepEqual(arm.value.record.untracked.map((entry) => entry.path), ["parent"]);

  // The old baseline retains the untracked file `parent`, but the live
  // selected state now has a child under a directory with that name.
  await rm(join(repo, "parent"));
  await mkdir(join(repo, "parent"));
  await writeFile(join(repo, "parent/child"), "new child\n");
  const indexBefore = await readFile(indexPath(repo));
  const headBefore = await headOid(repo);
  const statusBefore = await git(repo, "status", "--porcelain");
  const worktreeBefore = await collectFiles(join(repo, "parent"));

  const failed = await advanceGitCheckpoint(
    repo,
    oldDescriptor,
    ["parent/child"],
    "window-advance-untracked-conflict-new",
  );
  assert.equal(failed.status, "failed");
  if (failed.status === "failed") assert.equal(failed.reason, "restore_path_conflict");

  assert.equal(await headOid(repo), headBefore);
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
  assert.deepEqual(await collectFiles(join(repo, "parent")), worktreeBefore);
  assert.equal((await lstat(join(repo, "parent"))).isDirectory(), true);
  assert.equal((await loadGitCheckpoint(repo, oldDescriptor)).status, "ok");
  assert.notEqual(
    (await gitTolerant(repo, "rev-parse", "--verify", "--quiet", checkpointRefForWindow("window-advance-untracked-conflict-new"))).code,
    0,
  );
  await assert.rejects(stat(join(repo, ".git", "pi-review-gate", "checkpoints", "window-advance-untracked-conflict-new")));
});

// ── #204: safe Windows Git EOL/mode handling and linear base64 validation ───

/**
 * Run `fn` with the ambient Git configuration pinned: system config replaced
 * by `systemConfigPath`, global config disabled, so the effective
 * core.autocrlf comes from exactly one deterministic source (repo-local
 * overrides still win, as in real precedence).
 */
async function withPinnedSystemConfig(systemConfigPath: string, fn: () => Promise<void>): Promise<void> {
  const previousSystem = process.env.GIT_CONFIG_SYSTEM;
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_SYSTEM = systemConfigPath;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  try {
    await fn();
  } finally {
    if (previousSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = previousSystem;
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
  }
}

/** ~285 KiB of CRLF text: large enough that a false full-file diff is obvious. */
function crlfFixture(): string {
  return Array.from({ length: 20_000 }, (_, i) => `line ${i}\r\n`).join("");
}

test("system-level core.autocrlf is frozen for capture: CRLF checkout arms without a false full-file patch", async () => {
  const repo = await initRepo();
  const wrapperDir = await mkTmp();
  const systemConfig = join(wrapperDir, "system-gitconfig");
  await writeFile(systemConfig, "[core]\n\tautocrlf = true\n");
  await withPinnedSystemConfig(systemConfig, async () => {
    // CRLF worktree content committed through the same ambient config: blobs are LF.
    await writeFile(join(repo, "win.txt"), crlfFixture());
    await gitLive(repo, "add", "win.txt");
    await gitLive(repo, "commit", "-q", "-m", "crlf file");
    // Sanity: with the ambient config visible, live Git sees the worktree as clean.
    assert.equal((await gitLive(repo, "status", "--porcelain")).trim(), "");

    const indexBefore = await readFile(indexPath(repo));
    const arm = await armGitCheckpoint(repo, "window-sys-autocrlf");
    assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
    if (arm.status !== "ok") return;
    // The frozen effective value (true) must suppress the false CRLF diff:
    // no tracked changes at all → both patches empty, small record.
    assert.equal(arm.value.stats.stagedPatchBytes, 0);
    assert.equal(arm.value.stats.unstagedPatchBytes, 0);
    assert.ok(arm.value.stats.recordBytes < 4096, `record too large: ${arm.value.stats.recordBytes}`);

    // Fresh-process reload path: descriptor load re-validates everything.
    const loaded = await loadGitCheckpoint(repo, arm.value.descriptor);
    assert.equal(loaded.status, "ok", loaded.status !== "ok" ? `${loaded.reason}: ${loaded.detail ?? ""}` : "");
    if (loaded.status === "ok") {
      assert.equal(loaded.value.record.stagedPatchB64, "");
      assert.equal(loaded.value.record.unstagedPatchB64, "");
    }
    assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
  });
});

test("repo-local core.autocrlf overrides the system value for the frozen checkpoint", async () => {
  const repo = await initRepo();
  const wrapperDir = await mkTmp();
  const systemConfig = join(wrapperDir, "system-gitconfig");
  await writeFile(systemConfig, "[core]\n\tautocrlf = true\n");
  await withPinnedSystemConfig(systemConfig, async () => {
    await writeFile(join(repo, "win.txt"), crlfFixture());
    await gitLive(repo, "add", "win.txt");
    await gitLive(repo, "commit", "-q", "-m", "crlf file");
    // Local override beats system: the effective core.autocrlf is now false.
    await gitLive(repo, "config", "core.autocrlf", "false");
    // The content is unchanged, but Git may reuse the clean index stat cache
    // after a config-only change on a fast filesystem. Force a recheck of the
    // same CRLF bytes so the assertion tests the effective setting, not timing.
    const recheckTime = new Date(Date.now() + 5_000);
    await utimes(join(repo, "win.txt"), recheckTime, recheckTime);
    // Live Git (effective false) sees the CRLF worktree as modified...
    assert.match(await gitLive(repo, "status", "--porcelain"), /win\.txt/);

    const arm = await armGitCheckpoint(repo, "window-local-autocrlf");
    assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
    if (arm.status !== "ok") return;
    // ...and the capture must use that effective value: the CRLF deviation is
    // captured as a real unstaged change. Had the probe used the system value
    // (true) instead, both patches would be empty.
    assert.equal(arm.value.stats.stagedPatchBytes, 0);
    assert.ok(
      arm.value.stats.unstagedPatchBytes > 0,
      "effective local core.autocrlf=false must not normalize the CRLF worktree",
    );
    const unstaged = Buffer.from(arm.value.record.unstagedPatchB64, "base64").toString("utf8");
    assert.match(unstaged, /win\.txt/);

    const loaded = await loadGitCheckpoint(repo, arm.value.descriptor);
    assert.equal(loaded.status, "ok", loaded.status !== "ok" ? `${loaded.reason}: ${loaded.detail ?? ""}` : "");
  });
});

test("mid-capture ambient core.autocrlf change is detected by the final audit", async () => {
  const repo = await initRepo();
  const wrapperDir = await mkTmp();
  const systemConfig = join(wrapperDir, "system-gitconfig");
  await writeFile(systemConfig, "[core]\n\tautocrlf = false\n");
  const indexBefore = await readFile(indexPath(repo));
  await withPinnedSystemConfig(systemConfig, async () => {
    const race = await armGitCheckpoint(repo, "window-ambient-autocrlf-race", {
      faultHooks: {
        afterInitialAudit: async () => {
          // Rewrite the SYSTEM config mid-capture: invisible to the nulled-scope
          // config listing, visible only through the effective-value probe that
          // is mixed into the audit proof.
          await writeFile(systemConfig, "[core]\n\tautocrlf = true\n");
        },
      },
    });
    assert.equal(race.status, "failed");
    if (race.status === "failed") assert.equal(race.reason, "capture_inconsistent");
  });
  assert.deepEqual(await readFile(indexPath(repo)), indexBefore);
});

test("checkpoint core.filemode override is Windows-only; staged mode changes stay captured", async () => {
  assert.equal(coreFilemodeOverrideFor("win32"), "core.filemode=false");
  assert.equal(coreFilemodeOverrideFor("darwin"), "core.filemode=true");
  assert.equal(coreFilemodeOverrideFor("linux"), "core.filemode=true");

  const repo = await initRepo();
  await writeFile(join(repo, "tool.sh"), "#!/bin/sh\necho ok\n");
  await git(repo, "add", "tool.sh");
  await git(repo, "commit", "-q", "-m", "tool");
  // Staged mode-only change: index 755, worktree brought along to 755 so the
  // only delta is base→index (the staged patch must keep it on every platform).
  await git(repo, "update-index", "--chmod=+x", "tool.sh");
  await chmod(join(repo, "tool.sh"), 0o755);

  const arm = await armGitCheckpoint(repo, "window-filemode-staged");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
  if (arm.status !== "ok") return;
  const staged = Buffer.from(arm.value.record.stagedPatchB64, "base64").toString("utf8");
  assert.match(staged, /old mode 100644/);
  assert.match(staged, /new mode 100755/);
  // Worktree agrees with the index: no unstaged delta on any platform.
  assert.equal(arm.value.stats.unstagedPatchBytes, 0);
});

test("native Windows Git checkpoint ignores worktree permission noise but keeps staged mode changes", { skip: process.platform !== "win32" }, async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "tool.sh"), "echo ok\n");
  await git(repo, "add", "tool.sh");
  await git(repo, "commit", "-q", "-m", "tool");
  // Staged mode-only change (644 → 755 in the index; worktree untouched).
  await git(repo, "update-index", "--chmod=+x", "tool.sh");
  try {
    // Worktree permission noise: flip the NTFS read-only attribute. With the
    // Windows-pinned core.filemode=false this must not produce an unstaged diff.
    await chmod(join(repo, "tool.sh"), 0o444);
    const arm = await armGitCheckpoint(repo, "window-ntfs-filemode");
    assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
    if (arm.status !== "ok") return;
    const staged = Buffer.from(arm.value.record.stagedPatchB64, "base64").toString("utf8");
    assert.match(staged, /old mode 100644/);
    assert.match(staged, /new mode 100755/);
    assert.equal(arm.value.stats.unstagedPatchBytes, 0, "worktree permission noise must not leak into the unstaged capture");
  } finally {
    await chmod(join(repo, "tool.sh"), 0o644).catch(() => undefined);
  }
});

test("native Windows Git checkpoint compare survives the NTFS lstat/fstat dev mismatch", { skip: process.platform !== "win32" }, async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "README.md"), "first line\nsecond line\n");
  await commitAll(repo, "readme");
  const arm = await armGitCheckpoint(repo, "window-ntfs-compare");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
  if (arm.status !== "ok") return;
  // Modified README + includeContents: the tracked worktree read pairs an
  // open-time fstat (dev = volume ID on NTFS) with a post-read path lstat
  // (dev = 0). Without the dev-only normalization this false-fails with
  // "changed while being read".
  await writeFile(join(repo, "README.md"), "first line\nedited line\nthird line\n");
  const compared = await compareToGitCheckpoint(repo, arm.value.encoded, {}, true);
  assert.equal(compared.status, "ok", compared.status !== "ok" ? `${compared.reason}: ${compared.detail ?? ""}` : "");
  if (compared.status !== "ok") return;
  assert.deepEqual(compared.value.trackedChanges.map((c) => c.path), ["README.md"]);
  const change = compared.value.trackedChanges[0]!;
  assert.equal(change.status, "modified");
  assert.deepEqual(change.newBytes, Buffer.from("first line\nedited line\nthird line\n"));
});

test("tracked compare reads fail closed when the file mutates inside the read window", async () => {
  const repo = await initRepo();
  await writeFile(join(repo, "doc.txt"), "base\n");
  await commitAll(repo, "doc");
  const arm = await armGitCheckpoint(repo, "window-read-race");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
  if (arm.status !== "ok") return;
  // Make doc.txt a tracked change so includeContents reads it from the worktree.
  await writeFile(join(repo, "doc.txt"), "changed\n");
  let raced = false;
  const compared = await compareToGitCheckpoint(
    repo,
    arm.value.encoded,
    {
      faultHooks: {
        afterTrackedRead: async (absolutePath) => {
          if (!raced && absolutePath.endsWith("doc.txt")) {
            raced = true;
            // Mutation landing between the read and the post-read identity check.
            await writeFile(absolutePath, "mutated!\n");
          }
        },
      },
    },
    true,
  );
  assert.equal(raced, true, "the tracked read seam must fire for the changed file");
  assert.equal(compared.status, "failed");
  if (compared.status === "failed") {
    assert.equal(compared.reason, "git_failed");
    assert.match(compared.detail ?? "", /changed while being read/);
  }
});

test("large durable records reload through linear strict base64; malformed large payloads are rejected", async () => {
  // Unit: 8+ MiB payloads — the previous group-repetition regex stack-overflows here.
  const big = randomBytes(9 * 1024 * 1024);
  const validB64 = big.toString("base64");
  assert.ok(validB64.length > 8 * 1024 * 1024, `expected an 8+ MiB base64 payload, got ${validB64.length}`);
  assert.equal(isStrictBase64(validB64), true);
  // Structural rejections at scale and in miniature.
  assert.equal(isStrictBase64(validB64.slice(0, 5_000_000) + "!" + validB64.slice(5_000_001)), false);
  assert.equal(isStrictBase64(validB64.slice(0, validB64.length - 1)), false);
  for (const ok of ["", "ABCD", "ABC=", "AB=="]) {
    assert.equal(isStrictBase64(ok), true, `should accept ${JSON.stringify(ok)}`);
  }
  for (const bad of ["AAA", "AAAA=", "A===", "=AAA", "AB=C", "AB CD", "A=B=CDAB"]) {
    assert.equal(isStrictBase64(bad), false, `should reject ${JSON.stringify(bad)}`);
  }

  // Record boundary: a genuinely large valid record decodes; one corrupted
  // character in the large field is rejected as malformed.
  const crafted = {
    format: GIT_CHECKPOINT_RECORD_FORMAT,
    armId: randomBytes(8).toString("hex"),
    base: "0".repeat(40),
    ref: checkpointRefForWindow("window-linear-b64"),
    objectFormat: "sha1",
    unstagedPatchB64: "",
    untracked: [],
  };
  const validRecord = decodeGitCheckpointRecord(JSON.stringify({ ...crafted, stagedPatchB64: validB64 }));
  assert.equal(validRecord.stagedPatchB64, validB64);
  const corrupted = validB64.slice(0, 6_000_000) + "!" + validB64.slice(6_000_001);
  assert.throws(
    () => decodeGitCheckpointRecord(JSON.stringify({ ...crafted, stagedPatchB64: corrupted })),
    (error: unknown) => error instanceof GitCheckpointError && error.reason === "malformed_record",
  );

  // End-to-end: stage a ~9 MiB binary, arm, and reload through the descriptor
  // (stat/size gate → digest gate → linear strict decode).
  const repo = await initRepo();
  await writeFile(join(repo, "big.bin"), big);
  await git(repo, "add", "big.bin");
  const arm = await armGitCheckpoint(repo, "window-big-record");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
  if (arm.status !== "ok") return;
  assert.ok(
    arm.value.record.stagedPatchB64.length > 8 * 1024 * 1024,
    `staged patch b64 too small: ${arm.value.record.stagedPatchB64.length}`,
  );
  const loaded = await loadGitCheckpoint(repo, arm.value.descriptor);
  assert.equal(loaded.status, "ok", loaded.status !== "ok" ? `${loaded.reason}: ${loaded.detail ?? ""}` : "");
  if (loaded.status === "ok") {
    assert.equal(loaded.value.record.stagedPatchB64, arm.value.record.stagedPatchB64);
  }
});

test("non-canonical base64 in a published record fails closed at frozen comparison", async () => {
  const repo = await initRepo();
  // 5 bytes → 8-char base64 ending in a single "=" padding character.
  const raw = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]);
  await writeFile(join(repo, "notes.bin"), raw);
  const arm = await armGitCheckpoint(repo, "window-noncanonical");
  assert.equal(arm.status, "ok", arm.status !== "ok" ? `${arm.reason}: ${arm.detail ?? ""}` : "");
  if (arm.status !== "ok") return;

  const recordPath = join(
    repo,
    ".git",
    "pi-review-gate",
    "checkpoints",
    "window-noncanonical",
    `arm-${arm.value.record.armId}`,
    "record.json",
  );
  const original = JSON.parse(await readFile(recordPath, "utf8"));
  // The original published record must still load cleanly before tampering.
  assert.equal((await loadGitCheckpoint(repo, arm.value.descriptor)).status, "ok");

  // Tamper the last data character so its unused low bits are non-zero:
  // same decoded byte count (size gate passes), structurally valid base64,
  // but not what Buffer.toString("base64") would emit.
  const entry = original.untracked.find((e: { path: string }) => e.path === "notes.bin");
  assert.ok(entry && typeof entry.contentB64 === "string" && entry.contentB64.endsWith("="),
    `unexpected captured encoding: ${JSON.stringify(entry)}`);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const b64 = entry.contentB64 as string;
  const index = alphabet.indexOf(b64[b64.length - 2]!);
  assert.ok(index >= 0 && (index & 0x03) === 0, "captured encoding must start canonical");
  entry.contentB64 = `${b64.slice(0, b64.length - 2)}${alphabet[(index + 1) % 64]}=`;
  const tamperedBytes = Buffer.from(JSON.stringify(original), "utf8");
  const tamperedDescriptor: GitCheckpointDescriptor = {
    ...arm.value.descriptor,
    digest: createHash("sha256").update(tamperedBytes).digest("hex"),
  };
  await writeFile(recordPath, tamperedBytes);

  const compared = await compareGitCheckpoints(repo, tamperedDescriptor, tamperedDescriptor);
  assert.equal(compared.status, "failed");
  if (compared.status === "failed") {
    assert.equal(compared.reason, "malformed_record");
    assert.match(compared.detail ?? "", /non-canonical/);
  }
});
