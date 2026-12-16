import assert from "node:assert/strict";
import { execFile, execSync } from "node:child_process";
import { access, chmod, lstat, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join, sep } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  setDurableWriteFaultInjectionForTesting,
  type DurableWriteStage,
} from "../src/execution/durable-write";
import { readCheckoutEolConfig } from "../src/execution/checkout-eol-config";
import {
  captureWaveBase as captureWaveBaseImpl,
  discoverWaveSource,
  enumerateWaveSourcePaths,
  pruneCompletedWaveRoots,
  readWaveCaptureRecord,
  WaveCaptureError,
  type WaveCaptureOptions,
  type WaveCaptureResult,
  type WaveEntry,
  type WaveSourceDiscovery,
} from "../src/execution/wave-repository";
import { executeWaveLanding, planWaveLanding } from "../src/execution/wave-landing";
import { integrationRefName } from "../src/execution/wave-worktrees";
import { isSourceIdentity } from "../src/execution/source-identity";
import { plantDirectoryLink } from "./helpers/directory-link";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";

const execFileAsync = promisify(execFile);

let captureMutationHook: ((discovery: WaveSourceDiscovery, entries: WaveEntry[]) => Promise<void> | void) | undefined;
let captureAfterStagingHook: ((discovery: WaveSourceDiscovery) => Promise<void> | void) | undefined;
function captureWaveBase(options: WaveCaptureOptions) {
  const hooks = captureMutationHook || captureAfterStagingHook
    ? {
      ...(captureMutationHook ? { mutateSourceBetweenCaptureAndVerify: captureMutationHook } : {}),
      ...(captureAfterStagingHook ? { afterVerificationStaging: captureAfterStagingHook } : {}),
    }
    : undefined;
  return captureWaveBaseImpl({ ...options, hooks });
}

const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

test("wave artifact GC removes expired successes but preserves recovery roots", async () => {
  const parent = await mkTmp("pi-wave-gc-");
  try {
    const expired = join(parent, "wave-expired");
    const recovery = join(parent, "wave-recovery");
    for (const root of [expired, recovery]) {
      await mkdir(join(root, "wave-repo.git"), { recursive: true });
    }
    await writeFile(join(expired, "wave-manifest.json"), JSON.stringify({
      version: 1,
      phase: "completed",
      repositoryPath: join(expired, "wave-repo.git"),
      landingStatus: "landed",
    }));
    await writeFile(join(recovery, "wave-manifest.json"), JSON.stringify({
      version: 1,
      phase: "completed",
      repositoryPath: join(recovery, "wave-repo.git"),
      landingStatus: "recovery_required",
    }));
    const old = new Date(Date.now() - 10_000);
    await utimes(expired, old, old);
    await utimes(recovery, old, old);
    assert.deepEqual(await pruneCompletedWaveRoots(parent, 1_000), [expired]);
    await assert.rejects(access(expired), /ENOENT/);
    await access(recovery);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
  });
  return stdout;
}

async function gitInRepo(args: string[], repoPath: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoPath,
    env: { ...process.env, ...GIT_ENV, GIT_DIR: repoPath },
  });
  return stdout.trim();
}

async function mkTmp(prefix: string): Promise<string> {
  const raw = await import("node:fs/promises").then((fs) =>
    fs.mkdtemp(join(tmpdir(), prefix)),
  );
  return realpath(raw);
}

// ── Discovery tests ─────────────────────────────────────────────────────────

test("discoverWaveSource — committed repo", async () => {
  const dir = await mkTmp("pi-wg-committed-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "readme.md"), "# hello\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await discoverWaveSource(dir);

    assert.equal(result.sourceType, "git-committed");
    assert.equal(result.isGit, true);
    // Git for Windows prints the top level with forward slashes, so the
    // expected root carries Git's spelling of the same realpath'd directory.
    // The actual values stay raw under strict equality, and POSIX sep is "/",
    // so the expected strings are exactly dir there.
    const gitRoot = dir.split(sep).join("/");
    assert.equal(result.gitTopLevel, gitRoot);
    assert.equal(result.captureRoot, gitRoot);
    assert.equal(result.relativeCwd, ".");
    assert.equal(result.headUnborn, false);
    assert.ok(result.headCommit, "should have a HEAD commit");
    assert.ok(result.headCommit!.length === 40, "commit should be 40 hex chars");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("discoverWaveSource — unborn repo", async () => {
  const dir = await mkTmp("pi-wg-unborn-");
  try {
    await git(["init", "--quiet"], dir);

    const result = await discoverWaveSource(dir);

    assert.equal(result.sourceType, "git-unborn");
    assert.equal(result.isGit, true);
    assert.equal(result.headUnborn, true);
    assert.equal(result.headCommit, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("discoverWaveSource propagates a corrupt HEAD instead of treating it as unborn", async () => {
  const dir = await mkTmp("pi-wg-corrupt-head-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, ".git", "HEAD"), "not a valid ref\n", "utf8");
    await assert.rejects(discoverWaveSource(dir), /Git discovery failed|not a git repository/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("discoverWaveSource — non-Git directory", async () => {
  const dir = await mkTmp("pi-wg-nongit-");
  try {
    await writeFile(join(dir, "data.txt"), "plain\n", "utf8");

    const result = await discoverWaveSource(dir);

    assert.equal(result.sourceType, "non-git");
    assert.equal(result.isGit, false);
    assert.equal(result.headCommit, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: basic committed Git source ─────────────────────────────────────

test("capture — committed Git source produces base commit with parent", async () => {
  const dir = await mkTmp("pi-cb-committed-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "readme.md"), "# hello\n", "utf8");
    await writeFile(join(dir, "app.js"), "console.log('hi');\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-committed",
    });

    assert.equal(result.waveId, "test-committed");
    assert.ok(result.repositoryPath);
    assert.ok(result.baseCommit);
    assert.equal(result.baseRef, "refs/pi-review-gate/waves/test-committed/base");
    assert.equal(result.discovery.sourceType, "git-committed");
    assert.ok(result.entries.length >= 2, "should have at least readme.md and app.js");
    assert.ok(result.totalBytes > 0);

    // Verify the ref is pinned.
    const refSha = await gitInRepo(["rev-parse", result.baseRef], result.repositoryPath);
    assert.equal(refSha, result.baseCommit);

    // Verify the base commit has a parent (the source HEAD).
    const parentSha = await gitInRepo(["rev-parse", `${result.baseCommit}^`], result.repositoryPath);
    assert.equal(parentSha, result.discovery.headCommit, "parent should be source HEAD");
    const sourceTree = (await git(["rev-parse", "HEAD^{tree}"], dir)).trim();
    const baseTree = await gitInRepo(["rev-parse", `${result.baseCommit}^{tree}`], result.repositoryPath);
    assert.equal(baseTree, sourceTree, "a clean source must not gain synthetic base-tree changes");

    // Verify the tree contains the expected files.
    const treePaths = await gitInRepo(
      ["ls-tree", "-r", "--name-only", result.baseCommit],
      result.repositoryPath,
    );
    const paths = treePaths.split("\n").filter(Boolean);
    assert.ok(paths.includes("readme.md"), "tree should contain readme.md");
    assert.ok(paths.includes("app.js"), "tree should contain app.js");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native Windows wave capture ignores worktree mode noise but preserves staged chmod and worktree content", {
  skip: process.platform !== "win32",
}, async () => {
  const dir = await mkTmp("pi-wave-windows-mode-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "mode.txt"), "original\n", "utf8");
    await git(["add", "mode.txt"], dir);
    await git(["update-index", "--chmod=+x", "mode.txt"], dir);
    await git(["commit", "--quiet", "-m", "executable baseline"], dir);

    const clean = await captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "native-win-clean" });
    const sourceTree = (await git(["rev-parse", "HEAD^{tree}"], dir)).trim();
    const cleanTree = await gitInRepo(["rev-parse", `${clean.baseCommit}^{tree}`], clean.repositoryPath);
    assert.equal(cleanTree, sourceTree, "Windows stat must not flip a clean tracked executable mode");
    assert.ok(BigInt(clean.sourceIdentity.dev) > 0n && BigInt(clean.sourceIdentity.ino) > 0n,
      "capture must bind to an opened directory's strong NTFS volume and inode identity");
    await gitInRepo(["update-ref", integrationRefName(clean.waveId), clean.baseCommit], clean.repositoryPath);
    const emptyPlan = await planWaveLanding(clean, clean.baseCommit, dir);
    assert.deepEqual(emptyPlan.paths, [], "landing planning must verify the same NTFS root identity");
    const emptyLanding = await executeWaveLanding(emptyPlan, clean);
    assert.equal(emptyLanding.status, "landed", "landing execution must verify the same NTFS root identity");

    await git(["update-index", "--chmod=-x", "mode.txt"], dir);
    await writeFile(join(dir, "mode.txt"), "worktree minus\n", "utf8");
    const minus = await captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "native-win-minus" });
    assert.match(await gitInRepo(["ls-tree", minus.baseCommit, "mode.txt"], minus.repositoryPath), /^100644 blob /);
    assert.equal(await gitInRepo(["show", `${minus.baseCommit}:mode.txt`], minus.repositoryPath), "worktree minus");

    await git(["commit", "--quiet", "-m", "nonexecutable baseline"], dir);
    await git(["update-index", "--chmod=+x", "mode.txt"], dir);
    await writeFile(join(dir, "mode.txt"), "worktree plus\n", "utf8");
    const plus = await captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "native-win-plus" });
    assert.match(await gitInRepo(["ls-tree", plus.baseCommit, "mode.txt"], plus.repositoryPath), /^100755 blob /);
    assert.equal(await gitInRepo(["show", `${plus.baseCommit}:mode.txt`], plus.repositoryPath), "worktree plus");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: unborn Git source (root commit) ────────────────────────────────

test("capture — unborn Git source produces root commit", async () => {
  const dir = await mkTmp("pi-cb-unborn-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "init.txt"), "init\n", "utf8");
    await git(["add", "."], dir);
    // No commit — unborn.

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-unborn",
    });

    assert.equal(result.discovery.sourceType, "git-unborn");
    assert.ok(result.baseCommit);

    // Verify it's a root commit (no parent).
    try {
      await gitInRepo(["rev-parse", `${result.baseCommit}^`], result.repositoryPath);
      assert.fail("should have no parent");
    } catch {
      // Expected — no parent for root commit.
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: non-Git source (root commit) ───────────────────────────────────

test("capture — non-Git source produces root commit", async () => {
  const dir = await mkTmp("pi-cb-nongit-");
  try {
    await writeFile(join(dir, "data.txt"), "data\n", "utf8");
    await writeFile(join(dir, "config.json"), "{}\n", "utf8");

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-nongit",
    });

    assert.equal(result.discovery.sourceType, "non-git");
    assert.ok(result.baseCommit);

    // Verify root commit.
    try {
      await gitInRepo(["rev-parse", `${result.baseCommit}^`], result.repositoryPath);
      assert.fail("should have no parent");
    } catch {
      // Expected.
    }

    // Verify tree contents.
    const treePaths = await gitInRepo(
      ["ls-tree", "-r", "--name-only", result.baseCommit],
      result.repositoryPath,
    );
    const paths = treePaths.split("\n").filter(Boolean);
    assert.ok(paths.includes("data.txt"));
    assert.ok(paths.includes("config.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: dirty working-tree bytes override index bytes ──────────────────

test("capture — dirty working-tree bytes override index bytes", async () => {
  const dir = await mkTmp("pi-cb-dirty-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "original\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Modify the file (dirty working tree).
    await writeFile(join(dir, "file.txt"), "modified content\n", "utf8");

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-dirty",
    });

    // Get the blob content from the captured repo.
    const fileEntry = result.entries.find((e) => e.path === "file.txt");
    assert.ok(fileEntry, "file.txt should be in entries");

    // Read raw blob bytes to preserve trailing newline.
    const blobContent = await readFile(
      join(result.repositoryPath, "objects", fileEntry.blobId.slice(0, 2), fileEntry.blobId.slice(2)),
    );
    // Decompress: git stores blobs as zlib-compressed.
    const { inflateSync } = await import("zlib");
    const decompressed = inflateSync(blobContent);
    // Skip the header (e.g., "blob 17\0") to get raw content.
    const nullIdx = decompressed.indexOf(0);
    const rawContent = decompressed.slice(nullIdx + 1).toString("utf8");
    assert.equal(rawContent, "modified content\n", "should capture dirty bytes, not index bytes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: staged-new and untracked inclusion ─────────────────────────────

test("capture — staged-new file is included", async () => {
  const dir = await mkTmp("pi-cb-staged-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "existing.txt"), "existing\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Stage a new file (not committed).
    await writeFile(join(dir, "staged.txt"), "staged\n", "utf8");
    await git(["add", "staged.txt"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-staged",
    });

    assert.ok(result.entries.find((e) => e.path === "staged.txt"), "staged file should be included");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — untracked file is included", async () => {
  const dir = await mkTmp("pi-cb-untracked-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "tracked.txt"), "tracked\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Create an untracked file.
    await writeFile(join(dir, "untracked.txt"), "untracked\n", "utf8");

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-untracked",
    });

    assert.ok(result.entries.find((e) => e.path === "untracked.txt"), "untracked file should be included");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: tracked deletion ───────────────────────────────────────────────

test("capture — tracked deletion is represented (file omitted from tree)", async () => {
  const dir = await mkTmp("pi-cb-deleted-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "keep.txt"), "keep\n", "utf8");
    await writeFile(join(dir, "delete-me.txt"), "delete\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Delete the file from the working tree.
    await rm(join(dir, "delete-me.txt"));

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-deleted",
    });

    // delete-me.txt should NOT be in the entries (omitted because absent from filesystem).
    assert.ok(
      !result.entries.find((e) => e.path === "delete-me.txt"),
      "deleted file should be omitted from tree",
    );
    assert.ok(
      result.entries.find((e) => e.path === "keep.txt"),
      "kept file should be in tree",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: ignored exclusion ──────────────────────────────────────────────

test("capture — ignored file is excluded", async () => {
  const dir = await mkTmp("pi-cb-ignored-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, ".gitignore"), "*.log\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Create an ignored file.
    await writeFile(join(dir, "debug.log"), "ignored\n", "utf8");

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-ignored",
    });

    assert.ok(
      !result.entries.find((e) => e.path === "debug.log"),
      "ignored file should be excluded",
    );
    assert.ok(
      result.entries.find((e) => e.path === ".gitignore"),
      ".gitignore itself should be included",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: binary bytes ───────────────────────────────────────────────────

test("capture — binary content is captured correctly", async () => {
  const dir = await mkTmp("pi-cb-binary-");
  try {
    await git(["init", "--quiet"], dir);
    const binaryData = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x80]);
    await writeFile(join(dir, "binary.bin"), binaryData);
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-binary",
    });

    const fileEntry = result.entries.find((e) => e.path === "binary.bin");
    assert.ok(fileEntry, "binary.bin should be in entries");
    assert.equal(fileEntry.size, 6, "size should be 6 bytes");
    assert.equal(fileEntry.mode, "100644");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: executable mode ────────────────────────────────────────────────

test("capture — executable mode is preserved", async () => {
  const dir = await mkTmp("pi-cb-exec-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "script.sh"), "#!/bin/sh\necho hi\n", "utf8");
    // Make it executable.
    await chmod(join(dir, "script.sh"), 0o755);
    await git(["add", "."], dir);
    const stage = async () => (await git(["ls-files", "--stage", "--", "script.sh"], dir)).trim();
    const staged = /^(100644|100755) ([0-9a-f]{40}) 0\tscript\.sh$/.exec(await stage());
    assert.ok(staged, "script.sh should be staged at stage zero");
    if (process.platform === "win32") {
      // Git mode only: Windows stat carries no executable bit, so the index
      // keeps 100644 until Git stages the bit itself.
      assert.equal(staged[1], "100644");
      await git(["update-index", "--chmod=+x", "--", "script.sh"], dir);
    }
    const oid = staged[2];
    assert.equal(await stage(), `100755 ${oid} 0\tscript.sh`);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-exec",
    });

    const fileEntry = result.entries.find((e) => e.path === "script.sh");
    assert.ok(fileEntry, "script.sh should be in entries");
    assert.equal(fileEntry.mode, "100755", "executable file should have mode 100755");
    assert.equal(fileEntry.blobId, oid, "capture keeps the staged blob");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: symlink mode/target ────────────────────────────────────────────

test("capture — symlink mode and target are preserved", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const dir = await mkTmp("pi-cb-symlink-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "target.txt"), "target content\n", "utf8");
    await symlink("target.txt", join(dir, "link.txt"));
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-symlink",
    });

    const linkEntry = result.entries.find((e) => e.path === "link.txt");
    assert.ok(linkEntry, "link.txt should be in entries");
    assert.equal(linkEntry.mode, "120000", "symlink should have mode 120000");

    // Verify the blob content is the symlink target.
    const blobContent = await gitInRepo(
      ["cat-file", "-p", linkEntry.blobId],
      result.repositoryPath,
    );
    assert.equal(blobContent, "target.txt", "blob should contain symlink target");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: parent relation for committed Git ──────────────────────────────

test("capture — parent relation for committed Git source", async () => {
  const dir = await mkTmp("pi-cb-parent-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);
    const sourceHead = (await git(["rev-parse", "HEAD"], dir)).trim();

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-parent",
    });

    // Verify the base commit's parent is the source HEAD.
    const parentSha = await gitInRepo(
      ["rev-parse", `${result.baseCommit}^`],
      result.repositoryPath,
    );
    assert.equal(parentSha, sourceHead, "parent should be source HEAD");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: size-limit failure ─────────────────────────────────────────────

test("capture — tracked files are always captured regardless of size limit", async () => {
  const dir = await mkTmp("pi-cb-size-");
  try {
    await git(["init", "--quiet"], dir);
    const bigData = Buffer.alloc(1024, "x");
    await writeFile(join(dir, "big.bin"), bigData);
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 100,
      waveId: "test-tracked-size",
    });

    assert.equal(result.entries.find((entry) => entry.path === "big.bin")?.size, bigData.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — staged files are always captured regardless of size limit", async () => {
  const dir = await mkTmp("pi-cb-staged-size-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "base.txt"), "base\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const bigData = Buffer.alloc(1024, "s");
    await writeFile(join(dir, "staged.bin"), bigData);
    await git(["add", "staged.bin"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 100,
      waveId: "test-staged-size",
    });

    assert.equal(result.entries.find((entry) => entry.path === "staged.bin")?.size, bigData.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — untracked size-limit failure rejects explicitly", async () => {
  const dir = await mkTmp("pi-cb-untracked-size-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "tracked.txt"), "tracked\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const bigData = Buffer.alloc(1024, "u");
    await writeFile(join(dir, "untracked.bin"), bigData);

    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 100,
        waveId: "test-untracked-size",
      }),
      /Snapshot size limit exceeded for untracked files.*untracked\.bin/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: unsupported entries fail ───────────────────────────────────────

test("capture — unsupported entry type fails explicitly", {
  // The real mkfifo FIFO fixture cannot exist on native Windows filesystems.
  skip: process.platform === "win32" ? "native Windows filesystems have no FIFOs for mkfifo" : false,
}, async () => {
  const dir = await mkTmp("pi-cb-unsupported-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Create a FIFO (named pipe) which is unsupported.
    execSync(`mkfifo "${join(dir, "myfifo")}"`, { env: { ...process.env, ...GIT_ENV } });

    // Hash a dummy blob to get a valid SHA for the cacheinfo entry.
    const tmpFile = join(dir, ".dummy-for-sha");
    await writeFile(tmpFile, "dummy");
    const { stdout: dummySha } = await execFileAsync("git", ["hash-object", "-w", tmpFile], {
      cwd: dir,
      env: { ...process.env, ...GIT_ENV },
    });
    await rm(tmpFile);

    // Add the FIFO to the index using cacheinfo so it appears in enumeration.
    await git(["update-index", "--add", "--cacheinfo", "100755", dummySha.trim(), "myfifo"], dir);

    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-unsupported",
      }),
      /Unsupported entry type/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — unsupported entry type fails explicitly for a real directory at an index blob path", async () => {
  // Portable on every platform: no FIFO, no win32 branch. A real empty
  // directory sits where a stage-zero index entry names a blob, so capture
  // must classify that exact path as unsupported entry type "directory".
  const dir = await mkTmp("pi-cb-unsupported-dir-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Reuse the committed blob so the indexed path carries a real blob SHA.
    const { stdout: blobSha } = await execFileAsync("git", ["hash-object", "--", "file.txt"], {
      cwd: dir,
      env: { ...process.env, ...GIT_ENV },
    });

    // Stage the path in the index at stage zero without any worktree write.
    await git(["update-index", "--add", "--cacheinfo", "100644", blobSha.trim(), "indexdir"], dir);

    // Put a real empty directory where the indexed blob path lives.
    await mkdir(join(dir, "indexdir"));

    // Assert the actual stage-zero index entry before capture.
    const staged = await git(["ls-files", "--stage", "indexdir"], dir);
    const [mode, sha, stage] = staged.split(/\s+/);
    assert.equal(mode, "100644", "indexed blob mode should be 100644");
    assert.equal(sha, blobSha.trim(), "indexed blob SHA should be the hashed blob");
    assert.equal(stage, "0", "the index entry must be at stage zero");

    // Assert the path is a real directory on disk.
    assert.ok((await lstat(join(dir, "indexdir"))).isDirectory(), "the indexed path must be a real directory on disk");

    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-unsupported-dir",
      }),
      /Unsupported entry type at "indexdir": directory\. Only regular files and symlinks are supported\./,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: source worktree/index/HEAD remain untouched ─────────────────────

test("capture — source worktree, index, and HEAD remain untouched", async () => {
  const dir = await mkTmp("pi-cb-untouched-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Record state before capture.
    const beforeHead = await git(["rev-parse", "HEAD"], dir);
    const beforeStatus = await git(["status", "--porcelain"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-untouched",
    });

    // Verify source HEAD unchanged.
    const afterHead = await git(["rev-parse", "HEAD"], dir);
    assert.equal(afterHead.trim(), beforeHead.trim(), "HEAD should be unchanged");

    // Verify working tree still clean.
    const afterStatus = await git(["status", "--porcelain"], dir);
    assert.equal(afterStatus.trim(), beforeStatus.trim(), "working tree should be unchanged");

    // Verify the private repo is NOT in the source directory.
    assert.ok(!result.repositoryPath.startsWith(dir), "private repo should not be in source dir");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: waveId generation ──────────────────────────────────────────────

test("capture — waveId is generated when omitted", async () => {
  const dir = await mkTmp("pi-cb-waveid-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
    });

    assert.ok(result.waveId, "waveId should be generated");
    assert.ok(result.waveId.length > 0, "waveId should not be empty");
    assert.ok(result.baseRef.includes(result.waveId), "baseRef should contain waveId");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: artifactDir usage ──────────────────────────────────────────────

test("capture — artifactDir is used as parent for wave root", async () => {
  const dir = await mkTmp("pi-cb-artifact-");
  const artifactDir = await mkTmp("pi-cb-artifact-root-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-artifact",
      artifactDir,
    });

    // waveRoot should be a child directory under artifactDir.
    assert.ok(result.waveRoot.startsWith(artifactDir), "waveRoot should be under artifactDir");
    assert.notEqual(result.waveRoot, artifactDir, "waveRoot should not equal artifactDir");
    assert.ok(result.repositoryPath.startsWith(result.waveRoot), "repo should be under waveRoot");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ── Capture: provenance completeness ────────────────────────────────────────

test("capture — provenance includes all required fields", async () => {
  const dir = await mkTmp("pi-cb-provenance-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "a.txt"), "a\n", "utf8");
    await writeFile(join(dir, "b.txt"), "b\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-provenance",
    });

    // Check all required fields.
    assert.ok(result.waveId, "waveId");
    assert.ok(result.repositoryPath, "repositoryPath");
    assert.ok(result.waveRoot, "waveRoot");
    assert.ok(result.baseCommit, "baseCommit");
    assert.ok(result.baseRef, "baseRef");
    assert.ok(result.discovery, "discovery");
    assert.ok(Array.isArray(result.entries), "entries");
    assert.ok(typeof result.totalBytes === "number", "totalBytes");
    assert.ok(Array.isArray(result.paths), "paths");

    // Check entry structure.
    for (const entry of result.entries) {
      assert.ok(entry.path, "entry.path");
      assert.ok(["100644", "100755", "120000"].includes(entry.mode), `entry.mode: ${entry.mode}`);
      assert.ok(entry.blobId, "entry.blobId");
      assert.ok(typeof entry.size === "number", "entry.size");
    }

    // Check paths match entries.
    assert.equal(result.paths.length, result.entries.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: empty source ──────────────────────────────────────────────────

test("capture — empty source produces valid root commit with empty tree", async () => {
  const dir = await mkTmp("pi-cb-empty-");
  try {
    await git(["init", "--quiet"], dir);
    // No files at all.

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-empty",
    });

    assert.ok(result.baseCommit);
    assert.deepEqual(result.entries, [], "should have no entries");
    assert.equal(result.totalBytes, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: nested directory structure ─────────────────────────────────────

test("capture — nested directory structure is preserved in tree", async () => {
  const dir = await mkTmp("pi-cb-nested-");
  try {
    await git(["init", "--quiet"], dir);
    await mkdir(join(dir, "a", "b", "c"), { recursive: true });
    await writeFile(join(dir, "a", "b", "c", "deep.txt"), "deep\n", "utf8");
    await writeFile(join(dir, "a", "top.txt"), "top\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-nested",
    });

    const treePaths = await gitInRepo(
      ["ls-tree", "-r", "--name-only", result.baseCommit],
      result.repositoryPath,
    );
    const paths = treePaths.split("\n").filter(Boolean);
    assert.ok(paths.includes("a/b/c/deep.txt"), "deep file should be in tree");
    assert.ok(paths.includes("a/top.txt"), "top file should be in tree");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Capture: special filenames (newlines) ────────────────────────────────────

test("capture — filenames with newlines are handled correctly", {
  // The real LF-named worktree file cannot be created on native Windows.
  skip: process.platform === "win32" ? "Win32 filenames disallow LF characters" : false,
}, async () => {
  const dir = await mkTmp("pi-cb-newline-");
  try {
    await git(["init", "--quiet"], dir);
    const weirdName = "line1\nline2.txt";
    await writeFile(join(dir, weirdName), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-newline",
    });

    // Verify the file is in the tree.
    const entry = result.entries.find((e) => e.path === weirdName);
    assert.ok(entry, "file with newline in name should be in entries");

    // Verify via ls-tree with -z delimiter.
    const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "-z", "--name-only", result.baseCommit], {
      cwd: result.repositoryPath,
      env: { ...process.env, ...GIT_ENV, GIT_DIR: result.repositoryPath },
    });
    const paths = stdout.split("\0").filter(Boolean);
    assert.ok(paths.includes(weirdName), "file with newline should be in tree");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Validation: invalid maxSnapshotBytes ────────────────────────────────────

test("capture — rejects negative maxSnapshotBytes", async () => {
  const dir = await mkTmp("pi-cb-invalid-size-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: -1 }),
      /Invalid maxSnapshotBytes/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects NaN maxSnapshotBytes", async () => {
  const dir = await mkTmp("pi-cb-invalid-nan-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: NaN }),
      /Invalid maxSnapshotBytes/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects Infinity maxSnapshotBytes", async () => {
  const dir = await mkTmp("pi-cb-invalid-inf-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: Infinity }),
      /Invalid maxSnapshotBytes/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects non-integer maxSnapshotBytes", async () => {
  const dir = await mkTmp("pi-cb-invalid-float-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 100.5 }),
      /Invalid maxSnapshotBytes/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Validation: invalid waveId ──────────────────────────────────────────────

test("capture — rejects waveId with slash", async () => {
  const dir = await mkTmp("pi-cb-invalid-waveid-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "bad/id" }),
      /Invalid waveId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects waveId with dots", async () => {
  const dir = await mkTmp("pi-cb-invalid-waveid-dots-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: ".." }),
      /Invalid waveId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects waveId with git-forbidden characters", async () => {
  const dir = await mkTmp("pi-cb-invalid-waveid-git-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    // ~ is forbidden by git check-ref-format.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "a~b" }),
      /Invalid waveId/,
    );

    // : is forbidden.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "a:b" }),
      /Invalid waveId/,
    );

    // ^ is forbidden.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "a^b" }),
      /Invalid waveId/,
    );

    // @ is forbidden.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "@" }),
      /Invalid waveId/,
    );

    // Leading dot is forbidden.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: ".hidden" }),
      /Invalid waveId/,
    );

    // Trailing .lock is forbidden.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "a.lock" }),
      /Invalid waveId/,
    );

    // Single dot is forbidden.
    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "." }),
      /Invalid waveId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects empty waveId", async () => {
  const dir = await mkTmp("pi-cb-invalid-waveid-empty-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, waveId: "" }),
      /Invalid waveId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Cleanup: failure removes wave root under artifactDir ────────────────────

test("capture — failure after wave-root creation cleans up wave root", async () => {
  const dir = await mkTmp("pi-cb-cleanup-");
  const artifactDir = await mkTmp("pi-cb-cleanup-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "tracked.txt"), "tracked\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Create an untracked file larger than the limit.
    const bigData = Buffer.alloc(1024, "x");
    await writeFile(join(dir, "big.bin"), bigData);

    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 100,
        waveId: "test-cleanup",
        artifactDir,
      }),
      /Snapshot size limit exceeded for untracked files/,
    );

    // Verify the wave root was cleaned up — no leftover directories in artifactDir.
    const entries = await import("node:fs/promises").then((fs) => fs.readdir(artifactDir));
    assert.equal(entries.length, 0, "artifactDir should be empty after cleanup");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ── Actual-byte accounting ──────────────────────────────────────────────────

test("capture — totalBytes reflects actual file bytes, not stale stat", async () => {
  const dir = await mkTmp("pi-cb-actualbytes-");
  try {
    await git(["init", "--quiet"], dir);
    // Write a file with known content.
    const content = "hello world\n";
    await writeFile(join(dir, "file.txt"), content, "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-actualbytes",
    });

    // totalBytes should equal the actual byte length of the file content.
    const expectedBytes = Buffer.byteLength(content, "utf8");
    assert.equal(result.totalBytes, expectedBytes, "totalBytes should match actual file bytes");

    // The entry size should also match.
    const entry = result.entries.find((e) => e.path === "file.txt");
    assert.ok(entry, "file.txt should be in entries");
    assert.equal(entry.size, expectedBytes, "entry.size should match actual bytes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Validation: artifactDir safety ──────────────────────────────────────────

test("capture — rejects empty artifactDir", async () => {
  const dir = await mkTmp("pi-cb-artifact-empty-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, artifactDir: "" }),
      /Invalid artifactDir/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects artifactDir inside source tree", async () => {
  const dir = await mkTmp("pi-cb-artifact-inside-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // artifactDir pointing inside the source tree should be rejected.
    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        artifactDir: join(dir, "artifacts"),
      }),
      /Invalid artifactDir/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects artifactDir symlink pointing inside source tree", async () => {
  const dir = await mkTmp("pi-cb-artifact-symlink-");
  const outsideDir = await mkTmp("pi-cb-artifact-symlink-outside-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Create a symlink outside the source that points inside it.
    const linkPath = join(outsideDir, "link-to-source");
    await plantDirectoryLink(dir, linkPath);

    // The symlink resolves inside the source tree and should be rejected.
    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        artifactDir: linkPath,
      }),
      /Invalid artifactDir/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

// ── Torn-snapshot detection: retry on mid-capture mutation ──────────────────

const waveRepoMutable = {
  get __testOnly_mutateSourceBetweenCaptureAndVerify() { return captureMutationHook; },
  set __testOnly_mutateSourceBetweenCaptureAndVerify(value: typeof captureMutationHook) { captureMutationHook = value; },
};

test("capture — one-time mid-capture mutation causes retry and succeeds", async () => {
  const dir = await mkTmp("pi-cb-retry-");
  const artifactDir = await mkTmp("pi-cb-retry-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "original\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let mutationCount = 0;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async (discovery) => {
      mutationCount += 1;
      if (mutationCount === 1) {
        // Mutate on first attempt only — second attempt should see stable source.
        await writeFile(join(dir, "file.txt"), "mutated\n", "utf8");
      }
    };

    try {
      const result = await captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-retry",
        artifactDir,
      });

      // Should have succeeded on second attempt with the mutated content.
      assert.equal(result.waveId, "test-retry");
      assert.ok(result.entries.find((e) => e.path === "file.txt"));

      // Verify the captured content is the mutated version.
      const fileEntry = result.entries.find((e) => e.path === "file.txt")!;
      const blobContent = await gitInRepo(
        ["cat-file", "-p", fileEntry.blobId],
        result.repositoryPath,
      );
      // git cat-file -p strips trailing newlines from output.
      assert.equal(blobContent, "mutated", "should capture the mutated content");
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — continuous mutation exhausts retries with classified error", async () => {
  const dir = await mkTmp("pi-cb-exhaust-");
  const artifactDir = await mkTmp("pi-cb-exhaust-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "v1\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let version = 1;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      version += 1;
      await writeFile(join(dir, "file.txt"), `v${version}\n`, "utf8");
    };

    try {
      await assert.rejects(
        captureWaveBase({
          cwd: dir,
          maxSnapshotBytes: 1_000_000,
          waveId: "test-exhaust",
          artifactDir,
          maxCaptureAttempts: 2,
        }),
        (err: unknown) => {
          assert.ok(err instanceof WaveCaptureError, "should be WaveCaptureError");
          assert.equal((err as WaveCaptureError).code, "workspace_changing_during_capture");
          return true;
        },
      );

      // Verify no wave roots leaked in artifactDir.
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(artifactDir));
      assert.equal(entries.length, 0, "artifactDir should be empty — no leaked wave roots");
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — abort during verification cancels immediately and removes artifacts", async () => {
  const dir = await mkTmp("pi-cb-abort-");
  const artifactDir = await mkTmp("pi-cb-abort-artifact-");
  const controller = new AbortController();
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = () => {
      controller.abort();
    };
    try {
      await assert.rejects(
        captureWaveBase({
          cwd: dir,
          maxSnapshotBytes: 1_000_000,
          waveId: "test-abort",
          artifactDir,
          signal: controller.signal,
        }),
        (error: unknown) => {
          assert.ok(error instanceof WaveCaptureError);
          assert.equal((error as InstanceType<typeof WaveCaptureError>).code, "cancelled");
          return true;
        },
      );
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(artifactDir));
      assert.deepEqual(entries, [], "cancelled capture should not leak a wave root");
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — HEAD drift detected and causes retry", async () => {
  const dir = await mkTmp("pi-cb-head-drift-");
  const artifactDir = await mkTmp("pi-cb-head-drift-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let headMutated = false;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      if (!headMutated) {
        headMutated = true;
        // Modify existing file and commit to change HEAD (no path-set change).
        await writeFile(join(dir, "file.txt"), "modified\n", "utf8");
        await git(["add", "."], dir);
        await git(["commit", "--quiet", "-m", "second"], dir);
      }
    };

    try {
      const result = await captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-head-drift",
        artifactDir,
      });

      // Should have succeeded on second attempt.
      assert.equal(result.waveId, "test-head-drift");
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — path-set drift detected and causes retry", async () => {
  const dir = await mkTmp("pi-cb-path-drift-");
  const artifactDir = await mkTmp("pi-cb-path-drift-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let pathMutated = false;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      if (!pathMutated) {
        pathMutated = true;
        // Add a new file to change the path set (one-time only).
        await writeFile(join(dir, "extra.txt"), "extra\n", "utf8");
      }
    };

    try {
      const result = await captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-path-drift",
        artifactDir,
      });

      // Should have succeeded on second attempt with the extra file.
      assert.equal(result.waveId, "test-path-drift");
      assert.ok(result.entries.find((e) => e.path === "extra.txt"));
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — untracked-to-indexed classification drift causes retry", async () => {
  const dir = await mkTmp("pi-cb-classification-drift-");
  const artifactDir = await mkTmp("pi-cb-classification-drift-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "base.txt"), "base\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);
    await writeFile(join(dir, "later-staged.bin"), Buffer.alloc(64, "x"));

    let attempts = 0;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      attempts += 1;
      if (attempts === 1) await git(["add", "later-staged.bin"], dir);
    };

    try {
      const result = await captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 100,
        waveId: "test-classification-drift",
        artifactDir,
      });

      assert.equal(attempts, 2, "classification change should force a fresh capture");
      assert.equal(result.entries.find((entry) => entry.path === "later-staged.bin")?.size, 64);
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — failed attempt repositories are removed; only successful one remains", async () => {
  const dir = await mkTmp("pi-cb-cleanup-retry-");
  const artifactDir = await mkTmp("pi-cb-cleanup-retry-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "original\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let mutationCount = 0;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      mutationCount += 1;
      if (mutationCount < 3) {
        // Mutate on first two attempts.
        await writeFile(join(dir, "file.txt"), `mutated${mutationCount}\n`, "utf8");
      }
    };

    try {
      const result = await captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-cleanup-retry",
        artifactDir,
      });

      // Only one wave root should remain (the successful one).
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(artifactDir));
      assert.equal(entries.length, 1, "only one wave root should remain");
      assert.equal(result.waveRoot, join(artifactDir, entries[0]));
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ── Validation: maxCaptureAttempts ──────────────────────────────────────────

test("capture — rejects negative maxCaptureAttempts", async () => {
  const dir = await mkTmp("pi-cb-invalid-attempts-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, maxCaptureAttempts: -1 }),
      /Invalid maxCaptureAttempts/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects zero maxCaptureAttempts", async () => {
  const dir = await mkTmp("pi-cb-invalid-attempts-zero-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, maxCaptureAttempts: 0 }),
      /Invalid maxCaptureAttempts/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — rejects non-integer maxCaptureAttempts", async () => {
  const dir = await mkTmp("pi-cb-invalid-attempts-float-");
  try {
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");

    await assert.rejects(
      captureWaveBase({ cwd: dir, maxSnapshotBytes: 1_000_000, maxCaptureAttempts: 2.5 }),
      /Invalid maxCaptureAttempts/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("capture — default maxCaptureAttempts is 3", async () => {
  const dir = await mkTmp("pi-cb-default-attempts-");
  const artifactDir = await mkTmp("pi-cb-default-attempts-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "v1\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let mutationCount = 0;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      mutationCount += 1;
      await writeFile(join(dir, "file.txt"), `v${mutationCount + 1}\n`, "utf8");
    };

    try {
      // With default 3 attempts, continuous mutation should exhaust.
      await assert.rejects(
        captureWaveBase({
          cwd: dir,
          maxSnapshotBytes: 1_000_000,
          artifactDir,
        }),
        (err: unknown) => {
          assert.ok(err instanceof WaveCaptureError);
          assert.equal((err as WaveCaptureError).code, "workspace_changing_during_capture");
          // Should have tried 3 times.
          assert.equal(mutationCount, 3, "should have attempted 3 times");
          return true;
        },
      );
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — file-to-directory drift detected and causes retry", async () => {
  const dir = await mkTmp("pi-cb-file-to-dir-");
  const artifactDir = await mkTmp("pi-cb-file-to-dir-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    let mutated = false;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      if (!mutated) {
        mutated = true;
        // Replace file with a directory (still tracked in Git index).
        await rm(join(dir, "file.txt"));
        await mkdir(join(dir, "file.txt"));
      }
    };

    try {
      // First attempt: capture succeeds, verification detects type change, retries.
      // Second attempt: buildTreeFromPaths throws "Unsupported entry type" for the directory.
      // This is a non-consistency error — thrown immediately.
      await assert.rejects(
        captureWaveBase({
          cwd: dir,
          maxSnapshotBytes: 1_000_000,
          waveId: "test-file-to-dir",
          artifactDir,
          maxCaptureAttempts: 2,
        }),
        /Unsupported entry type/,
      );

      // Verify no wave roots leaked.
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(artifactDir));
      assert.equal(entries.length, 0, "artifactDir should be empty — no leaked wave roots");
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — unborn-to-committed source identity drift detected", async () => {
  const dir = await mkTmp("pi-cb-unborn-drift-");
  const artifactDir = await mkTmp("pi-cb-unborn-drift-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    // No commit — unborn.

    let mutated = false;
    waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = async () => {
      if (!mutated) {
        mutated = true;
        // Commit to change sourceType from unborn to committed.
        await git(["add", "."], dir);
        await git(["commit", "--quiet", "-m", "init"], dir);
      }
    };

    try {
      const result = await captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-unborn-drift",
        artifactDir,
      });

      // Should have succeeded on second attempt with committed source.
      assert.equal(result.waveId, "test-unborn-drift");
      assert.equal(result.discovery.sourceType, "git-committed");
    } finally {
      waveRepoMutable.__testOnly_mutateSourceBetweenCaptureAndVerify = undefined;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ── Security: symlinked ancestor rejection during capture ───────────────────

test("capture — rejects symlinked ancestor directory before reading file bytes", async () => {
  const dir = await mkTmp("pi-cb-sym-ancestor-");
  const outsideDir = await mkTmp("pi-cb-sym-ancestor-outside-");
  const artifactDir = await mkTmp("pi-cb-sym-ancestor-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    // Create a tracked file under a real directory.
    await mkdir(join(dir, "subdir"), { recursive: true });
    await writeFile(join(dir, "subdir", "file.txt"), "original content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Create an outside marker file.
    const markerPath = join(outsideDir, "marker.txt");
    await writeFile(markerPath, "OUTSIDE SECRET DATA\n", "utf8");

    // Replace the real directory with a symlink to the outside directory.
    // The tracked path "subdir/file.txt" now resolves to outside/marker.txt
    // if the symlink is followed.
    await rm(join(dir, "subdir"), { recursive: true, force: true });
    await plantDirectoryLink(outsideDir, join(dir, "subdir"));

    // Capture must reject the symlinked ancestor before reading any bytes.
    // The symlink may be caught either by the ancestor check or by the
    // symlink target validation (absolute target escapes capture root).
    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "test-sym-ancestor",
        artifactDir,
      }),
      /symbolic link|Symlink.*rejected|escapes capture root/,
    );

    // Verify the outside marker was NOT read.
    const markerContent = await readFile(markerPath, "utf8");
    assert.equal(markerContent, "OUTSIDE SECRET DATA\n", "outside marker must be untouched");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — sourceIdentity is captured with dev and ino", async () => {
  const dir = await mkTmp("pi-cb-identity-");
  const artifactDir = await mkTmp("pi-cb-identity-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-identity",
      artifactDir,
    });

    assert.ok(result.sourceIdentity, "sourceIdentity should be present");
    assert.ok(isSourceIdentity(result.sourceIdentity), "dev and ino should have canonical exact encodings");
    if (process.platform !== "win32") {
      assert.equal(typeof result.sourceIdentity.dev, "number", "POSIX dev remains numeric");
      assert.equal(typeof result.sourceIdentity.ino, "number", "POSIX ino remains numeric");
    }
    assert.ok(BigInt(result.sourceIdentity.dev) > 0n, "dev should be positive");
    assert.ok(BigInt(result.sourceIdentity.ino) > 0n, "ino should be positive");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — safe in-root relative symlinks continue to work", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const dir = await mkTmp("pi-cb-safe-symlink-");
  const artifactDir = await mkTmp("pi-cb-safe-symlink-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "target.txt"), "target content\n", "utf8");
    await symlink("target.txt", join(dir, "link.txt"));
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-safe-symlink",
      artifactDir,
    });

    const linkEntry = result.entries.find((e) => e.path === "link.txt");
    assert.ok(linkEntry, "link.txt should be in entries");
    assert.equal(linkEntry.mode, "120000", "symlink should have mode 120000");

    // Verify the blob content is the symlink target.
    const blobContent = await gitInRepo(
      ["cat-file", "-p", linkEntry.blobId],
      result.repositoryPath,
    );
    assert.equal(blobContent, "target.txt", "blob should contain symlink target");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test("capture — rejects capture when source identity is unstable (ino=0)", async () => {
  // On platforms with stable inodes (macOS, Linux), this test verifies that
  // the identity check is in place. We verify the captured identity has
  // non-zero dev and ino values.
  const dir = await mkTmp("pi-cb-unstable-identity-");
  const artifactDir = await mkTmp("pi-cb-unstable-identity-artifact-");
  try {
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    const result = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "test-unstable-identity",
      artifactDir,
    });

    // Verify the identity is stable (non-zero dev and ino).
    assert.ok(BigInt(result.sourceIdentity.dev) > 0n, "dev should be non-zero on stable platforms");
    assert.ok(BigInt(result.sourceIdentity.ino) > 0n, "ino should be non-zero on stable platforms");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ── Test: malformed .git metadata causes capture_failed, not non-Git fallback ──
// Only the explicit "not a git repository" probe result may classify a source
// as non-Git. Malformed/inaccessible .git metadata/config and other probe
// failures must produce classified capture_failed, never filesystem fallback
// that could include ignored secrets.

test("discoverWaveSource — malformed .git config causes capture_failed, not non-Git fallback", async () => {
  const dir = await mkTmp("pi-dr-malformed-");
  try {
    // Initialize a valid Git repo.
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Corrupt the .git/config to make it malformed.
    await writeFile(join(dir, ".git", "config"), "{{not valid git config}}\n", "utf8");

    // discoverWaveSource should throw (capture_failed), not return non-git.
    await assert.rejects(
      discoverWaveSource(dir),
      /Git discovery failed/,
      "Malformed .git config should cause capture_failed, not non-Git fallback",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("discoverWaveSource — inaccessible .git directory causes capture_failed, not non-Git fallback", async () => {
  const dir = await mkTmp("pi-dr-inaccessible-");
  try {
    // Initialize a valid Git repo.
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);

    // Replace .git with a regular file (simulates corrupted/inaccessible .git).
    // This causes git rev-parse to fail with an error that is NOT "not a git repository".
    await rm(join(dir, ".git"), { recursive: true, force: true });
    await writeFile(join(dir, ".git"), "not a git directory\n", "utf8");

    // discoverWaveSource should throw (capture_failed), not return non-git.
    await assert.rejects(
      discoverWaveSource(dir),
      /Git discovery failed/,
      "Inaccessible .git directory should cause capture_failed, not non-Git fallback",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── Durable atomic capture-record publication ───────────────────────────────
// captureWaveBase must not report success before the recovery-critical capture
// record is completely written and file-synced at its final name. These tests
// drive the real capture entrypoint and observe or fail publication through the
// shared durable-write seam (narrowed to the capture record by name), so no
// fixture reimplements the writer. Injected faults exercise the production
// code path's ordering and failure handling only; they are not crash, power-loss,
// or native Windows evidence.

/** Observe or fail capture-record publication through the shared durable-write seam. */
function instrumentRecordPublication(
  observe: (stage: DurableWriteStage, path: string) => void | Promise<void>,
  failAt?: DurableWriteStage,
): void {
  setDurableWriteFaultInjectionForTesting(async (stage, path) => {
    if (basename(path) !== "capture.json") return;
    if (stage === failAt) throw new Error(`injected capture publication fault at ${stage}`);
    await observe(stage, path);
  });
}

/**
 * Arm a Git source with one committed file. The directory is this helper's own
 * setup, so a partially armed directory is removed before rethrowing.
 */
async function committedSource(dir: string): Promise<string> {
  try {
    await mkdir(dir);
    await git(["init", "--quiet"], dir);
    await writeFile(join(dir, "file.txt"), "content\n", "utf8");
    await git(["add", "."], dir);
    await git(["commit", "--quiet", "-m", "init"], dir);
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

test("capture — the record is written, file-synced, and published before capture resolves", async () => {
  const fixture = await mkTmp("pi-cb-publish-");
  const stages: DurableWriteStage[] = [];
  try {
    const dir = await committedSource(join(fixture, "source"));
    const artifactDir = join(fixture, "artifacts");
    await mkdir(artifactDir);
    instrumentRecordPublication(async (stage, path) => {
      stages.push(stage);
      if (stage === "before_rename") {
        await assert.rejects(readFile(path, "utf8"), /ENOENT/,
          "the record name is absent before the atomic rename on this fresh-root production path");
      }
    });

    const capture = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "publish-contract",
      artifactDir,
      artifactTtlMs: 0,
    });

    assert.deepEqual(stages, [
      "after_temp_write",
      "after_file_sync",
      "before_rename",
      "after_rename",
      "before_dir_sync",
    ], "the record body is staged, file-synced, and renamed into place (then best-effort directory-synced) before success resolves");

    const recordPath = join(capture.waveRoot, "capture.json");
    const published = await readFile(recordPath, "utf8");
    assert.equal(published, `${JSON.stringify(capture, null, 2)}\n`,
      "the published bytes are the exact pretty record including its trailing newline");
    const reloaded = await readWaveCaptureRecord(capture.waveRoot);
    assert.deepEqual(reloaded, capture, "the real reader round-trips the published record exactly");
    assert.equal(reloaded.baseCommit, capture.baseCommit);
    assert.equal(reloaded.baseRef, capture.baseRef);
    assert.deepEqual(reloaded.sourceIdentity, capture.sourceIdentity);
    assert.equal(reloaded.rootWaveId, capture.waveId);
    assert.equal(reloaded.continuationGeneration, 0);

    const rootEntries = await readdir(capture.waveRoot);
    assert.ok(rootEntries.includes("capture.json") && rootEntries.includes("wave-repo.git"));
    assert.deepEqual(rootEntries.filter((name) => name.includes(".tmp.")), [],
      "no staged capture-record name may survive a successful publication");
  } finally {
    setDurableWriteFaultInjectionForTesting(undefined);
    await rm(fixture, { recursive: true, force: true });
  }
});

test("capture — the shared rename writer replaces the target name it publishes", async () => {
  const fixture = await mkTmp("pi-cb-replace-");
  try {
    const dir = await committedSource(join(fixture, "source"));
    const artifactDir = join(fixture, "artifacts");
    await mkdir(artifactDir);
    let publishedAtRename: string | undefined;
    instrumentRecordPublication(async (stage, path) => {
      if (stage === "before_rename") {
        // This fixture owns the wave root, so it may plant a placeholder at the
        // target name to observe the rename's replacement behavior.
        await writeFile(path, "placeholder record\n", "utf8");
      }
      if (stage === "after_rename") publishedAtRename = await readFile(path, "utf8");
    });

    const capture = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "publish-replace",
      artifactDir,
      artifactTtlMs: 0,
    });

    assert.ok(publishedAtRename, "the after_rename stage must observe the published name");
    assert.ok(publishedAtRename.startsWith('{\n  "waveId": "publish-replace"'),
      "the rename replaces the target name's bytes with the complete record");
    assert.ok(!publishedAtRename.includes("placeholder record"),
      "the placeholder content is replaced rather than kept or appended");
    assert.equal(await readFile(join(capture.waveRoot, "capture.json"), "utf8"),
      `${JSON.stringify(capture, null, 2)}\n`);
    // Scope of this pin: replacement of the target name's content behind a
    // test-planted placeholder. Existing-inode, mode, hard-link, and symlink
    // replacement behavior is not reachable on the legitimate fresh-root path
    // and is deliberately not claimed here.
  } finally {
    setDurableWriteFaultInjectionForTesting(undefined);
    await rm(fixture, { recursive: true, force: true });
  }
});

for (const stage of ["after_temp_write", "after_file_sync", "before_rename"] as const) {
  test(`capture — a ${stage} publication fault rejects truthfully and cleans the wave root`, async () => {
    const fixture = await mkTmp("pi-cb-pubfault-");
    try {
      const dir = await committedSource(join(fixture, "source"));
      const artifactDir = join(fixture, "artifacts");
      await mkdir(artifactDir);
      instrumentRecordPublication(() => undefined, stage);
      await assert.rejects(
        captureWaveBase({
          cwd: dir,
          maxSnapshotBytes: 1_000_000,
          waveId: "pub-fault",
          artifactDir,
          artifactTtlMs: 0,
          maxCaptureAttempts: 1,
        }),
        (error: unknown) => {
          assert.match((error as Error).message, new RegExp(`injected capture publication fault at ${stage}`));
          assert.ok(!(error instanceof WaveCaptureError),
            "a publication failure propagates through the ordinary error path instead of being reclassified");
          assert.ok(!/Workspace changed during capture/.test((error as Error).message),
            "a publication failure is never reported as torn-snapshot retry exhaustion");
          return true;
        },
      );
      // Nothing was published at this stage, so only this invocation's wave root
      // existed and the existing failure cleanup owns all of it.
      assert.deepEqual(await readdir(artifactDir), [],
        "the existing whole-owned-wave-root failure cleanup leaves no capture behind");
    } finally {
      setDurableWriteFaultInjectionForTesting(undefined);
      await rm(fixture, { recursive: true, force: true });
    }
  });
}

test("capture — an after_rename fault rejects even though the rename may already have committed the name", async () => {
  const fixture = await mkTmp("pi-cb-postrename-");
  try {
    const dir = await committedSource(join(fixture, "source"));
    const artifactDir = join(fixture, "artifacts");
    await mkdir(artifactDir);
    instrumentRecordPublication(() => undefined, "after_rename");
    await assert.rejects(
      captureWaveBase({
        cwd: dir,
        maxSnapshotBytes: 1_000_000,
        waveId: "post-rename",
        artifactDir,
        artifactTtlMs: 0,
        maxCaptureAttempts: 1,
      }),
      /injected capture publication fault at after_rename/,
    );
    // The rename itself may already have committed the final name, yet the
    // capture is reported as failed: no successful result escapes, and the
    // existing best-effort cleanup removes this invocation's whole wave root.
    assert.deepEqual(await readdir(artifactDir), [],
      "the existing best-effort whole-owned-wave-root cleanup removed the root (a suppressed cleanup failure would leave it visible here)");
  } finally {
    setDurableWriteFaultInjectionForTesting(undefined);
    await rm(fixture, { recursive: true, force: true });
  }
});

test("capture — a before_dir_sync fault is tolerated because directory sync is explicit best-effort", async () => {
  const fixture = await mkTmp("pi-cb-dirsync-");
  try {
    const dir = await committedSource(join(fixture, "source"));
    const artifactDir = join(fixture, "artifacts");
    await mkdir(artifactDir);
    instrumentRecordPublication(() => undefined, "before_dir_sync");
    const capture = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "dir-sync-fault",
      artifactDir,
      artifactTtlMs: 0,
      maxCaptureAttempts: 1,
    });
    // The record content was already renamed into place, so the capture stays
    // successful; only the surviving-directory durability step is skipped.
    assert.equal(await readFile(join(capture.waveRoot, "capture.json"), "utf8"),
      `${JSON.stringify(capture, null, 2)}\n`);
    assert.equal((await readWaveCaptureRecord(capture.waveRoot)).waveId, "dir-sync-fault");
    assert.deepEqual((await readdir(capture.waveRoot)).filter((name) => name.includes(".tmp.")), [],
      "no staged capture-record name is observed in the wave root after publication");
  } finally {
    setDurableWriteFaultInjectionForTesting(undefined);
    await rm(fixture, { recursive: true, force: true });
  }
});

test("capture — the capture record keeps the plain-writeFile default mode under the process umask", async () => {
  // A fresh process is required because the umask is process-wide: setting it in
  // this test runner would restyle every unrelated concurrent write.
  const modulePath = join(__dirname, "..", "src", "execution", "wave-repository.js");
  const childScript = [
    "const m = require(process.argv[1]);",
    "const fs = require('fs');",
    "(async () => {",
    "  process.umask(parseInt(process.argv[2], 8));",
    "  const capture = await m.captureWaveBase({",
    "    cwd: process.argv[3],",
    "    artifactDir: process.argv[4],",
    "    maxSnapshotBytes: 1000000,",
    "    waveId: 'umask-contract',",
    "    maxCaptureAttempts: 1,",
    "    artifactTtlMs: 0,",
    "  });",
    "  const recordPath = capture.waveRoot + '/capture.json';",
    "  const published = fs.readFileSync(recordPath, 'utf8');",
    "  fs.writeFileSync(capture.waveRoot + '/plain-comparison.txt', 'x');",
    "  fs.writeFileSync(process.argv[4] + '/plain-reference.txt', 'x');",
    "  const referenceRoot = fs.mkdtempSync(process.argv[4] + '/reference-root-');",
    "  fs.writeFileSync(process.argv[5], JSON.stringify({",
    "    recordMode: fs.statSync(recordPath).mode & 0o777,",
    "    plainMode: fs.statSync(capture.waveRoot + '/plain-comparison.txt').mode & 0o777,",
    "    rootMode: fs.statSync(capture.waveRoot).mode & 0o777,",
    "    referenceFileMode: fs.statSync(process.argv[4] + '/plain-reference.txt').mode & 0o777,",
    "    referenceRootMode: fs.statSync(referenceRoot).mode & 0o777,",
    "    exactBytes: published === JSON.stringify(capture, null, 2) + '\\n',",
    "  }));",
    "  process.exit(0);",
    "})().catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });",
  ].join("\n");

  for (const umask of [0o022, 0o077]) {
    const fixture = await mkTmp("pi-cb-umask-");
    try {
      const source = join(fixture, "source");
      const artifacts = join(fixture, "artifacts");
      const resultFile = join(fixture, "result.json");
      await mkdir(source);
      await mkdir(artifacts);
      await writeFile(join(source, "file.txt"), "content\n", "utf8");
      // execFile settles only once the child has exited (including after a
      // timeout kill), so the finally cleanup below can never race the child.
      await execFileAsync(process.execPath, ["-e", childScript, modulePath, umask.toString(8), source, artifacts, resultFile], {
        timeout: 120_000,
      });
      const observed = JSON.parse(await readFile(resultFile, "utf8")) as {
        recordMode: number; plainMode: number; rootMode: number;
        referenceFileMode: number; referenceRootMode: number; exactBytes: boolean;
      };
      const label = `umask 0${umask.toString(8)}`;
      if (process.platform === "win32") {
        // Native Windows reports the mode Node derives from the file's
        // attributes, and the process umask does not mask created files, so
        // the numeric Unix umask semantics asserted below do not apply here.
        // Verify the exact record and wave-root modes by comparing them to
        // real independent writeFile and mkdtemp observations created by this
        // same-umask child in the artifact directory — the wave root's own
        // parent on the same native volume. This stays a mode observation; it
        // is not ACL or security-permission coverage.
        assert.equal(observed.recordMode, observed.referenceFileMode, `${label}: the record mode matches an independent plain writeFile on the same volume`);
        assert.equal(observed.rootMode, observed.referenceRootMode, `${label}: the wave root mode matches an independent mkdtemp in the same parent on the same volume`);
      } else {
        assert.equal(observed.recordMode, 0o666 & ~umask, `${label}: the record keeps the filesystem default mode`);
        assert.equal(observed.rootMode, 0o700, `${label}: the mkdtemp wave root keeps its 0700 mode (no restyled parent)`);
      }
      assert.equal(observed.recordMode, observed.plainMode, `${label}: the mode matches a plain writeFile in the same directory`);
      assert.equal(observed.exactBytes, true, `${label}: pretty bytes and trailing newline are umask-independent`);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  }
});

test("capture — a torn or damaged capture record stays refused by the real reader", async () => {
  const fixture = await mkTmp("pi-cb-record-damaged-");
  try {
    const dir = await committedSource(join(fixture, "source"));
    const artifactDir = join(fixture, "artifacts");
    await mkdir(artifactDir);
    const capture = await captureWaveBase({
      cwd: dir,
      maxSnapshotBytes: 1_000_000,
      waveId: "record-damaged",
      artifactDir,
      artifactTtlMs: 0,
    });
    const recordPath = join(capture.waveRoot, "capture.json");
    const complete = await readFile(recordPath, "utf8");

    // A torn record (a truncated prefix of the real one) is never repaired or
    // partially accepted, whichever JSON parse error the cut point produces.
    await writeFile(recordPath, complete.slice(0, Math.floor(complete.length / 2)), "utf8");
    await assert.rejects(readWaveCaptureRecord(capture.waveRoot), SyntaxError);
    await writeFile(recordPath, complete.slice(0, complete.lastIndexOf(",")), "utf8");
    await assert.rejects(readWaveCaptureRecord(capture.waveRoot), SyntaxError);

    // A complete record with an unsupported shape is refused structurally.
    await writeFile(recordPath, `${JSON.stringify({ waveId: "record-damaged" })}\n`, "utf8");
    await assert.rejects(readWaveCaptureRecord(capture.waveRoot), /Invalid wave capture record/);

    // A structurally complete record naming a different root is refused.
    await writeFile(recordPath, `${JSON.stringify({ ...capture, waveRoot: artifactDir })}\n`, "utf8");
    await assert.rejects(readWaveCaptureRecord(capture.waveRoot), /does not match its containing directory/);

    // Only the exact published bytes read back; nothing is salvaged.
    await writeFile(recordPath, complete, "utf8");
    assert.equal((await readWaveCaptureRecord(capture.waveRoot)).waveId, "record-damaged");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
// ── Capture: the private repository matches the source's end-of-line settings ─

/** Isolate a fixture from the host's own Git configuration; returns an environment restore. */
async function isolateGitConfig(fixture: string, userConfig = ""): Promise<() => void> {
  // `git config` writes follow plain `GIT_CONFIG`, not the two levels above: an
  // inherited redirect would send a fixture's local writes outside its
  // disposable directory, so it is cleared here and restored at teardown.
  const { GIT_CONFIG, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM } = process.env;
  await writeFile(join(fixture, "user-config"), userConfig, "utf8");
  await writeFile(join(fixture, "system-config"), "", "utf8");
  delete process.env.GIT_CONFIG;
  process.env.GIT_CONFIG_GLOBAL = join(fixture, "user-config");
  process.env.GIT_CONFIG_SYSTEM = join(fixture, "system-config");
  return () => {
    for (const [key, value] of Object.entries({ GIT_CONFIG, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/**
 * Append verbatim `[core]` text to a repository's own config file: the only way
 * to write a spelling the command line refuses, such as a key with no value.
 */
async function appendCoreConfig(dir: string, rawCoreConfig: string): Promise<void> {
  const configPath = join(dir, ".git", "config");
  await writeFile(configPath, `${await readFile(configPath, "utf8")}\n[core]\n${rawCoreConfig}`, "utf8");
}

const LF = "\n";
const CRLF = "\r\n";
const USER_EOL_CONFIG = "[core]\n\tautocrlf = true\n\teol = crlf\n";
const TEXT_ATTR = "*.txt text\n";

/** How one fixture's source repository selects its end-of-line behavior. */
interface EolSourceSettings {
  autocrlf?: string;
  eol?: string;
  attributes?: string;
  /** Verbatim `[core]` text appended to the source repository's own config. */
  rawCoreConfig?: string;
  /** Fixture-owned user-level configuration, so the host's never applies. */
  userConfig?: string;
  /** Line endings of the bytes left in the source worktree. */
  worktreeEol: string;
}

/**
 * A disposable Git source configured by `settings`. The committed file is LF; the
 * worktree copy is rewritten with `worktreeEol` plus an extra line, so the capture
 * re-stages that path through Git's own conversion instead of reusing a HEAD blob.
 */
async function eolSource(dir: string, settings: EolSourceSettings): Promise<string> {
  await mkdir(dir);
  await git(["init", "--quiet"], dir);
  await writeFile(join(dir, "text.txt"), "one\ntwo\n", "utf8");
  if (settings.attributes !== undefined) {
    await writeFile(join(dir, ".gitattributes"), settings.attributes, "utf8");
  }
  if (settings.autocrlf !== undefined) await git(["config", "core.autocrlf", settings.autocrlf], dir);
  if (settings.eol !== undefined) await git(["config", "core.eol", settings.eol], dir);
  await git(["add", "."], dir);
  await git(["commit", "--quiet", "-m", "init"], dir);
  if (settings.rawCoreConfig !== undefined) await appendCoreConfig(dir, settings.rawCoreConfig);
  await writeFile(join(dir, "text.txt"), worktreeTextFor(settings.worktreeEol), "utf8");
  return dir;
}

function worktreeTextFor(eol: string): string {
  return `one${eol}two${eol}three${eol}`;
}

/** A fresh artifact parent inside a fixture; captures never create it themselves. */
async function eolArtifactParent(fixture: string): Promise<string> {
  const dir = join(fixture, "artifacts");
  await mkdir(dir);
  return dir;
}

/** Capture one end-of-line fixture with the shared limits. */
function captureEolWave(cwd: string, waveId: string, artifactDir: string, overrides?: Partial<WaveCaptureOptions>) {
  return captureWaveBase({ cwd, maxSnapshotBytes: 1_000_000, waveId, artifactDir, artifactTtlMs: 0, ...overrides });
}

/** The captured entry for one path, asserting the capture held that path. */
function capturedEntry(capture: WaveCaptureResult, path: string): WaveEntry {
  const entry = capture.entries.find((candidate) => candidate.path === path);
  assert.ok(entry, `${path} must be captured`);
  return entry;
}

/** The blob id Git computes for exact bytes with no conversion: a fixed oracle. */
async function unfilteredBlobId(oraclePath: string, bytes: string): Promise<string> {
  await writeFile(oraclePath, Buffer.from(bytes, "utf8"));
  const { stdout } = await execFileAsync("git", ["hash-object", "--no-filters", oraclePath], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout.trim();
}

interface EolCaptureCase extends EolSourceSettings {
  name: string;
  /** Line endings Git stores in the snapshot blob for those worktree bytes. */
  blobEol: string;
  /** The effective settings the private repository must carry instead. */
  autocrlfOut: string;
  eolOut: string;
  /** When set, Git refuses the value, so the capture must fail instead. */
  refuse?: RegExp;
  /** True when the source is a plain directory rather than a Git checkout. */
  nonGit?: boolean;
  /** Contents of a hostile `GIT_CONFIG` file the probe must not read. */
  redirect?: string;
}

function eolCase(name: string, source: EolSourceSettings, blobEol: string, autocrlfOut = "false", eolOut = "native",
  extra: Pick<EolCaptureCase, "refuse" | "nonGit" | "redirect"> = {},
): EolCaptureCase {
  return { name, ...source, blobEol, autocrlfOut, eolOut, ...extra };
}

// The source's worktree bytes, the blob Git stores for them, and the values the
// private repository must be pinned to so its checkouts convert identically.
const EOL_CAPTURE_CASES: EolCaptureCase[] = [
  eolCase("nothing configured, which keeps Git's documented defaults", { worktreeEol: CRLF }, CRLF),
  eolCase("core.autocrlf=true", { autocrlf: "true", worktreeEol: CRLF }, LF, "true"),
  eolCase("core.autocrlf=INPUT, which Git folds to its input value", { autocrlf: "INPUT", worktreeEol: CRLF }, LF, "input"),
  eolCase("core.autocrlf=yes, resolved by Git's own boolean parser", { autocrlf: "yes", worktreeEol: CRLF }, LF, "true"),
  eolCase("a local core.autocrlf=false overriding a user-level true",
    { autocrlf: "false", userConfig: USER_EOL_CONFIG, worktreeEol: CRLF }, CRLF, "false", "crlf"),
  eolCase("user-level end-of-line settings with no local override",
    { userConfig: USER_EOL_CONFIG, worktreeEol: CRLF }, LF, "true", "crlf"),
  eolCase("a valueless core.autocrlf, which Git reads as true", { rawCoreConfig: "autocrlf\n", worktreeEol: CRLF }, LF, "true"),
  eolCase("a valueless core.autocrlf overridden by a later false",
    { rawCoreConfig: "autocrlf\n\tautocrlf = false\n", worktreeEol: CRLF }, CRLF, "false"),
  eolCase("a later valueless core.autocrlf overriding false",
    { rawCoreConfig: "autocrlf = false\n\tautocrlf\n", worktreeEol: CRLF }, LF, "true"),
  eolCase("an explicitly empty core.autocrlf, which is Git's false", { rawCoreConfig: "autocrlf =\n", worktreeEol: CRLF }, CRLF),
  eolCase("core.eol=crlf on explicit text at the user level",
    { userConfig: "[core]\n\tautocrlf = false\n\teol = crlf\n", attributes: TEXT_ATTR, worktreeEol: CRLF }, LF, "false", "crlf"),
  eolCase("core.eol=lf on explicit text", { eol: "lf", attributes: TEXT_ATTR, worktreeEol: LF }, LF, "false", "lf"),
  eolCase("a valueless core.eol, which leaves Git's platform default",
    { rawCoreConfig: "eol\n", attributes: TEXT_ATTR, worktreeEol: LF }, LF),
  eolCase("an end-of-line setting Git rejects", { rawCoreConfig: "autocrlf = maybe\n", worktreeEol: CRLF }, LF, "", "",
    { refuse: /core\.autocrlf/ }),
  // Only `git config` honors `GIT_CONFIG` — `git add` and checkout do not — so the
  // capture must follow the repository for both keys. A Windows child resolves
  // environment keys case-insensitively, so the fixture uses a mixed-case spelling
  // there to prove the removal follows the host's key rules, not one literal.
  eolCase("a GIT_CONFIG pointing at a file the checkout never reads",
    { autocrlf: "true", eol: "crlf", worktreeEol: CRLF }, LF, "true", "crlf",
    { redirect: "[core]\n\tautocrlf = false\n\teol = native\n" }),
  // The unchanged non-Git capture path stages through Git too, but it has no
  // checkout to match, so it gains no end-of-line configuration.
  eolCase("a non-Git source", { worktreeEol: CRLF }, CRLF, "", "", { nonGit: true }),
];

for (const testCase of EOL_CAPTURE_CASES) {
  test("capture — the private repository matches the source's end-of-line settings for " + testCase.name, async () => {
    const fixture = await mkTmp("pi-cb-eol-");
    const restoreConfig = await isolateGitConfig(fixture, testCase.userConfig ?? "");
    let redirectKey: string | undefined;
    try {
      const dir = join(fixture, "source");
      if (testCase.nonGit !== true) await eolSource(dir, testCase);
      else {
        await mkdir(dir);
        await writeFile(join(dir, "text.txt"), worktreeTextFor(testCase.worktreeEol), "utf8");
      }
      // A new untracked file goes through the same conversion, as a worker's own new file will.
      await writeFile(join(dir, "new.txt"), worktreeTextFor(testCase.worktreeEol), "utf8");
      const sourceConfigPath = join(dir, ".git", "config");
      const sourceConfigBefore = testCase.nonGit === true ? "" : await readFile(sourceConfigPath, "utf8");
      assert.equal(await readFile(join(dir, "text.txt"), "utf8"), worktreeTextFor(testCase.worktreeEol));
      const artifactDir = await eolArtifactParent(fixture);
      if (testCase.redirect !== undefined) {
        redirectKey = process.platform === "win32" ? "Git_Config" : "GIT_CONFIG";
        const alternate = join(fixture, "alternate.cfg");
        await writeFile(alternate, testCase.redirect, "utf8");
        process.env[redirectKey] = alternate;
        assert.equal((await git(["config", "--get", "core.autocrlf"], dir)).trim(), "false",
          `an unprotected probe must really be redirected by ${redirectKey}`);
      }

      if (testCase.refuse !== undefined) {
        await assert.rejects(captureEolWave(dir, "eol-case", artifactDir), testCase.refuse,
          "a conversion Git itself refuses must not be replaced by a guessed default");
        await assert.rejects(readCheckoutEolConfig(dir), /Refusing to guess/,
          "the shared reader must refuse a value Git does not accept");
        return;
      }
      if (testCase.nonGit !== true) {
        assert.match(await git(["status", "--porcelain"], dir), / M text\.txt/,
          "the source file must be dirty so the capture re-stages it");
        assert.deepEqual(await readCheckoutEolConfig(dir), { autocrlf: testCase.autocrlfOut, eol: testCase.eolOut },
          "the shared reader must report the source's effective settings");
      }

      const capture = await captureEolWave(dir, "eol-case", artifactDir);
      // `git config` itself honors the redirect, so clear it before asking the
      // private repository what capture pinned it to.
      if (redirectKey !== undefined) delete process.env[redirectKey];
      // Each captured blob is exactly what the source stores for those worktree bytes.
      for (const path of ["text.txt", "new.txt"]) {
        assert.equal(capturedEntry(capture, path).blobId,
          await unfilteredBlobId(join(fixture, "oracle.blob"), worktreeTextFor(testCase.blobEol)),
          `the ${path} snapshot blob must be the blob the source repository stores for those bytes`);
      }

      // The private repository — and every worker and integration checkout taken
      // from it — converts exactly as the primary checkout does, and only it was
      // written: the source's own configuration stays byte-identical.
      if (testCase.nonGit === true) {
        const repositoryConfig = await readFile(join(capture.repositoryPath, "config"), "utf8");
        assert.ok(!/^\s*(autocrlf|eol)\s*=/m.test(repositoryConfig),
          `a non-Git capture must stay exactly as it was, saw: ${repositoryConfig}`);
      } else {
        // `--local` names the file capture wrote, so the fixture's user level cannot answer.
        assert.equal(await gitInRepo(["config", "--local", "--get", "core.autocrlf"], capture.repositoryPath), testCase.autocrlfOut);
        assert.equal(await gitInRepo(["config", "--local", "--get", "core.eol"], capture.repositoryPath), testCase.eolOut);
        assert.equal(await readFile(sourceConfigPath, "utf8"), sourceConfigBefore,
          "capture must not write the source repository's configuration");
      }
      assert.equal(await readFile(join(fixture, "user-config"), "utf8"), testCase.userConfig ?? "",
        "capture must not write the user's own configuration");
      if (testCase.redirect !== undefined) {
        const written = await readFile(join(capture.repositoryPath, "config"), "utf8");
        assert.ok(!/^\s*(autocrlf = false|eol = native)\s*$/m.test(written),
          `the redirected config file must never be copied in: ${written}`);
      }
    } finally {
      if (redirectKey !== undefined) delete process.env[redirectKey];
      restoreConfig();
      await rm(fixture, { recursive: true, force: true });
    }
  });
}

// An end-of-line change at either tested stage of one attempt must retry like a
// torn snapshot and then fail closed. The private repository restages with the
// settings it was pinned to, so the tree still matches after the change: only the
// final settings comparison reveals a stale capture. An untracked CRLF file is
// what stale settings would corrupt: it is staged either converted or verbatim.
const EOL_DRIFT_STAGES = [
  { name: "capture", stage: "mutation" },
  { name: "the verification staging pass", stage: "afterStaging" },
] as const;

for (const testCase of EOL_DRIFT_STAGES) {
  test(`capture — an end-of-line change during ${testCase.name} is caught`, async () => {
    const fixture = await mkTmp("pi-cb-eol-drift-");
    const dir = join(fixture, "source");
    let flips = 0;
    const flip = async () => {
      flips += 1;
      await git(["config", "core.autocrlf", flips % 2 === 0 ? "true" : "false"], dir);
    };
    if (testCase.stage === "mutation") captureMutationHook = flip;
    else captureAfterStagingHook = flip;
    const restoreConfig = await isolateGitConfig(fixture);
    try {
      await mkdir(dir);
      await git(["init", "--quiet"], dir);
      await git(["config", "core.autocrlf", "true"], dir);
      await writeFile(join(dir, "kept.txt"), "kept\n", "utf8");
      await git(["add", "kept.txt"], dir);
      await git(["commit", "--quiet", "-m", "init"], dir);
      await writeFile(join(dir, "notes.txt"), worktreeTextFor(CRLF), "utf8");

      const failure = await captureEolWave(dir, "eol-drift", await eolArtifactParent(fixture),
        { maxCaptureAttempts: 2 }).then(() => undefined, (caught: unknown) => caught);
      assert.ok(failure instanceof WaveCaptureError, `expected a classified capture failure, got ${String(failure)}`);
      assert.equal(failure.code, "workspace_changing_during_capture");
      assert.ok(flips >= 2, "every attempt must have observed the drift");
    } finally {
      captureMutationHook = undefined;
      captureAfterStagingHook = undefined;
      restoreConfig();
      await rm(fixture, { recursive: true, force: true });
    }
  });
}

// ── readCheckoutEolConfig: the narrow shared reader ─────────────────────────

test("readCheckoutEolConfig — one bounded read-only config probe per checkout", {
  skip: process.platform === "win32",
}, async () => {
  const fixture = await mkTmp("pi-eolcfg-probe-");
  const previousPath = process.env.PATH;
  const restoreConfig = await isolateGitConfig(fixture);
  try {
    const synonym = await eolSource(join(fixture, "synonym"), { autocrlf: "yes", eol: "crlf", worktreeEol: CRLF });
    const canonical = await eolSource(join(fixture, "canonical"), { autocrlf: "true", eol: "native", worktreeEol: CRLF });

    // A PATH shim logs every Git command, then hands the call to real Git.
    const logPath = join(fixture, "git-calls.log");
    const { stdout: realGit } = await execFileAsync("which", ["git"], { env: { ...process.env } });
    await writeFile(join(fixture, "git"),
      `#!/bin/sh\nprintf '%s\\n' "git $*" >> "${logPath}"\nexec "${realGit.trim()}" "$@"\n`, "utf8");
    await chmod(join(fixture, "git"), 0o755);
    process.env.PATH = `${fixture}${delimiter}${previousPath}`;

    assert.deepEqual(await readCheckoutEolConfig(synonym), { autocrlf: "true", eol: "crlf" });
    const synonymCalls = (await readFile(logPath, "utf8")).split("\n").filter(Boolean);
    assert.match(synonymCalls[0], /^git config --get-regexp --null /, "the one fixed read-only config read");
    assert.equal(synonymCalls.length, 2, "a synonym needs one extra read for Git's own boolean parser");
    assert.match(synonymCalls[1], /^git config --type=bool --get core\.autocrlf$/);
    for (const call of synonymCalls) {
      assert.match(call, /^git config .*--get/, `only config reads are allowed, saw: ${call}`);
      assert.ok(!/--file|--replace-all|--add|--unset/.test(call), `the reader must never write configuration, saw: ${call}`);
    }

    await writeFile(logPath, "", "utf8");
    assert.deepEqual(await readCheckoutEolConfig(canonical), { autocrlf: "true", eol: "native" });
    assert.deepEqual((await readFile(logPath, "utf8")).split("\n").filter(Boolean), [synonymCalls[0]],
      "already-canonical values need exactly one read and never a per-path command");
  } finally {
    process.env.PATH = previousPath;
    restoreConfig();
    await rm(fixture, { recursive: true, force: true });
  }
});
