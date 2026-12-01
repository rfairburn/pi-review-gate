/**
 * #758: focused fixtures for the read-only same-root Git-loss classification.
 *
 * Fixtures arm through the real unified `captureReviewCheckpoint`, feed the
 * real `loadReviewCheckpoint` outcome to the classifier, and cover: a genuine
 * root-local loss (positive, and provably read-only); a descriptor armed in a
 * foreign workspace or from a repository subdirectory; the armed workspace
 * renamed away and replaced at the same canonical path, including a replacement
 * that happens *during* the arm and during the classification; Git metadata that
 * was never root-local; an unrelated Git failure the loader reports as
 * `not_a_git_repository`; a damaged `.git` sitting at the configured discovery
 * ceiling; indeterminate states (ambient redirect, ambient/ancestor Git
 * metadata, a missing root, a descriptor reloaded from storage after a restart);
 * every other reload reason; and cancellation.
 *
 * Fixture Git runs on an allowlisted, configuration-isolated environment. Git is
 * used only inside these owned synthetic trees — init/add/commit plus read-only
 * discovery — and no branch operation is performed. The suite is POSIX-only: it
 * renames real workspaces and compares directory device/inode identity.
 */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { access, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { promisify } from "node:util";
import { test as nodeTest, type TestContext } from "node:test";

import {
  captureRawReviewCheckpointAfterGitLoss,
  captureReviewCheckpoint,
  loadReviewCheckpoint,
  locallyArmedGitWorkspace,
  matchesLocallyArmedGitWorkspace,
  reviewCheckpointGitAbsence,
  reviewCheckpointGitAbsenceSync,
  reviewCheckpointSessionDirectory,
  type ReviewCheckpointDescriptor,
} from "../src/review-checkpoint";
import { isLostLocalGitReviewCheckpoint } from "../src/review-checkpoint-transition";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import type { GitCheckpointDescriptor } from "../src/git-checkpoint";

const execFileAsync = promisify(execFile);
/** The live `node:fs/promises` module object: these fixtures mock its `open` and
 * `rm` where a capture's own settlement must be observed, so the require (not a
 * namespace import) is what the production modules actually call through. */
const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
const WINDOW = "prg758-window";
/** A second window id, so two arms of one fixture repository never share a pin. */
const WINDOW_B = "prg758-window-b";
/** The reload outcome this classification is defined for. */
const LOST = {
  status: "unsupported",
  reason: "not_a_git_repository",
  detail: "fatal: not a git repository (or any of the parent directories): .git\n",
};
type ReloadOutcome = Awaited<ReturnType<typeof loadReviewCheckpoint>>;

/**
 * Every fixture here needs POSIX semantics — renaming a live workspace and
 * comparing directory device/inode identity — so the whole suite is POSIX-only
 * and skips on Windows by design.
 */
function test(name: string, run: (t: TestContext) => Promise<void>): void {
  void nodeTest(name, { skip: process.platform === "win32" ? "requires POSIX Git fixtures" : false }, run);
}

/**
 * Allowlisted fixture Git environment: only what is needed to launch Git and to
 * keep it deterministic. No `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`,
 * `GIT_COMMON_DIR`, or object-store variable can reach the fixture's writes, and
 * user/system configuration (hooks, signing, filters) is replaced by an empty
 * owned file.
 */
function fixtureGitEnv(fixture: Fixture): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    LC_ALL: "C",
    LANG: "C",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    ...(process.platform === "win32"
      ? { SystemRoot: process.env.SystemRoot, COMSPEC: process.env.COMSPEC, PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP }
      : {}),
    GIT_CONFIG_GLOBAL: join(fixture.root, "empty-gitconfig"),
    GIT_CONFIG_SYSTEM: join(fixture.root, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@test.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@test.com",
    ...(process.env.GIT_CEILING_DIRECTORIES === undefined ? {} : { GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }),
  };
}

interface Fixture {
  /** Owned scratch tree, removed when the fixture ends. */
  root: string;
  /** Inside `root`; the discovery ceiling for the whole fixture. */
  outer: string;
  /** Inside `outer`; an in-ceiling ancestor of the workspace. */
  inner: string;
  /** The session workspace root. */
  ws: string;
}

/** An owned fixture tree `root/outer/inner/ws` with the ceiling at `outer`. */
async function withFixture<T>(run: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prg758-"));
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  const ws = join(inner, "ws");
  await mkdir(ws, { recursive: true });
  await writeFile(join(root, "empty-gitconfig"), "");
  const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = outer;
  try {
    return await run({ root, outer, inner, ws });
  } finally {
    if (priorCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
    await rm(root, { recursive: true, force: true });
  }
}

async function git(fixture: Fixture, cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: fixtureGitEnv(fixture) });
  return stdout;
}

/** Absolute path of the real `git` the fixtures shadow with a PATH shim. */
async function realGitPath(): Promise<string> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, "git");
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* next entry */ }
  }
  throw new Error("no git executable on PATH");
}

/**
 * Prepend a `git` PATH shim for the duration of `run`. Both the capture path and
 * the strict probe build their Git environment from `process.env.PATH`, so this
 * is exactly what the product launches — no product code knows about it.
 */
async function withGitShim<T>(fixture: Fixture, body: string, run: () => Promise<T>): Promise<T> {
  const bin = join(fixture.root, "shim-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "git"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const prior = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prior ?? ""}`;
  try { return await run(); }
  finally { process.env.PATH = prior; await rm(bin, { recursive: true, force: true }); }
}

interface Armed {
  /** The exact descriptor object the unified arm returned. */
  descriptor: GitCheckpointDescriptor;
  /** Its review-descriptor wrapper, for the real review-level loader. */
  review: ReviewCheckpointDescriptor;
}

/** A real repository at the workspace root, armed through the unified path. */
async function armedWorkspace(fixture: Fixture, commit = true): Promise<Armed> {
  await writeFile(join(fixture.ws, "story.txt"), "original before-state\n");
  await writeFile(join(fixture.ws, "notes.md"), "untracked before-state\n");
  await git(fixture, fixture.ws, "init", "-q");
  if (commit) {
    await git(fixture, fixture.ws, "add", "story.txt");
    await git(fixture, fixture.ws, "commit", "-q", "-m", "before state");
  }
  const captured = await captureReviewCheckpoint(fixture.ws, WINDOW);
  assert.equal(captured.status, "ok", `capture failed: ${JSON.stringify(captured)}`);
  const review = (captured as { status: "ok"; value: ReviewCheckpointDescriptor }).value;
  assert.equal(review.kind, "git");
  return { descriptor: (review as { kind: "git"; checkpoint: GitCheckpointDescriptor }).checkpoint, review };
}

/** The real review-level reload, which must report not_a_git_repository. */
async function lostReload(fixture: Fixture, review: ReviewCheckpointDescriptor, cwd = fixture.ws): Promise<ReloadOutcome> {
  const outcome = await loadReviewCheckpoint(cwd, review);
  assert.equal(outcome.status, "unsupported", `expected an unsupported reload: ${JSON.stringify(outcome)}`);
  assert.equal((outcome as { reason?: string }).reason, "not_a_git_repository");
  return outcome;
}

/** Complete recursive inventory of the owned fixture, for read-only proofs. */
async function inventory(dir: string, prefix = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const s = await lstat(join(dir, entry.name));
    found[name] = `${s.isDirectory() ? "d" : s.isSymbolicLink() ? "l" : "f"}:${s.mode}:${s.size}:${s.mtimeMs}`;
    if (entry.isDirectory()) Object.assign(found, await inventory(join(dir, entry.name), name));
  }
  return found;
}

test("positive: a real root-local .git that is really gone is classified, read-only", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    // The arm-time observation is the workspace's canonical root plus its
    // directory identity, and nothing else.
    const armedRoot = await realpath(fixture.ws);
    const identity = await stat(armedRoot, { bigint: true });
    assert.deepEqual(locallyArmedGitWorkspace(descriptor), { root: armedRoot, dev: identity.dev, ino: identity.ino });
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    const snapshot = await inventory(fixture.root);

    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
    // The ambiguous reason tag without Git's own diagnostic is never enough.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, {
      status: "unsupported", reason: "not_a_git_repository",
    }), false);

    // Read-only: the classification created, changed, or removed nothing.
    assert.deepEqual(await inventory(fixture.root), snapshot);
    assert.equal(await readFile(join(fixture.ws, "story.txt"), "utf8"), "original before-state\n");
  });
});

test("positive: an uninitialized (unborn HEAD) root-local .git that is gone is classified", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture, false);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
  });
});

test("refuses a descriptor armed in a foreign workspace", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);

    // Another raw directory in the same tree is not the armed workspace.
    const other = join(fixture.inner, "other");
    await mkdir(other);
    assert.equal(await isLostLocalGitReviewCheckpoint(other, descriptor, outcome), false);
    // An ancestor of the armed workspace is not the armed workspace either.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.inner, descriptor, outcome), false);
    // The armed workspace itself does classify.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
  });
});

test("refuses a replacement workspace at the same canonical path", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    // The armed workspace is renamed out of the way and a fresh non-Git
    // directory takes its exact path before the reload: the original and its
    // `.git` are intact, so this is not direct Git loss at the armed root.
    const parked = join(fixture.inner, "original-workspace");
    await rename(fixture.ws, parked);
    await mkdir(fixture.ws);
    const outcome = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, LOST), false);
    // The parked original still holds its intact content and metadata.
    assert.equal(await readFile(join(parked, "story.txt"), "utf8"), "original before-state\n");
    assert.equal(await isLostLocalGitReviewCheckpoint(parked, descriptor, LOST), false);
  });
});

test("refuses a workspace whose Git metadata was never root-local", async () => {
  await withFixture(async (fixture) => {
    // `--separate-git-dir` leaves only a pointer file at the workspace's `.git`
    // and keeps the metadata elsewhere, so the arm never proves a root-local
    // before-state and the classifier has nothing to bind to.
    await writeFile(join(fixture.ws, "story.txt"), "original before-state\n");
    await git(fixture, fixture.ws, "init", "-q", "--separate-git-dir", join(fixture.inner, "elsewhere.git"));
    const captured = await captureReviewCheckpoint(fixture.ws, WINDOW);
    assert.equal(captured.status, "ok", `capture failed: ${JSON.stringify(captured)}`);
    const review = (captured as { status: "ok"; value: ReviewCheckpointDescriptor }).value;
    assert.equal(review.kind, "git");
    const descriptor = (review as { kind: "git"; checkpoint: GitCheckpointDescriptor }).checkpoint;
    assert.notEqual(descriptor.gitDir, join(fixture.ws, ".git"));
    // Nothing is recorded for an arm that never proved a root-local `.git`.
    assert.equal(locallyArmedGitWorkspace(descriptor), undefined);

    await rm(join(fixture.ws, ".git"), { force: true });
    const outcome = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    // The metadata itself is still intact outside the workspace.
    assert.ok(await lstat(join(fixture.inner, "elsewhere.git")));
  });
});

test("refuses indeterminate observations", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);

    // Any ambient repository/worktree/object-store redirect: the plain story is
    // not established, whatever the redirect points at.
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_INDEX_FILE"]) {
      const prior = process.env[key];
      process.env[key] = join(fixture.root, "elsewhere.git");
      try {
        assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false, key);
      } finally {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      }
    }

    // Ambient/ancestor Git metadata: discovery answers "broken", not "raw".
    await mkdir(join(fixture.inner, ".git"));
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    await rm(join(fixture.inner, ".git"), { recursive: true, force: true });
    // With the ambient entry gone again the state classifies once more.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);

    // A workspace that is not a directory at all is indeterminate.
    assert.equal(await isLostLocalGitReviewCheckpoint(join(fixture.root, "absent"), descriptor, outcome), false);
    assert.equal(await isLostLocalGitReviewCheckpoint(join(fixture.ws, "story.txt"), descriptor, outcome), false);

    // A descriptor reloaded from storage is a different object: unknown after a
    // restart, so the caller keeps its existing snapshot-failure fallback.
    const rehydrated = JSON.parse(JSON.stringify(descriptor)) as GitCheckpointDescriptor;
    assert.deepEqual(rehydrated, descriptor);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, rehydrated, outcome), false);
  });
});

test("refuses every reload outcome that is not the not-a-repository observation", async () => {
  await withFixture(async (fixture) => {
    const { descriptor } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const failures: Array<{ status: string; reason?: string; detail?: string }> = [
      { status: "ok" },
      { status: "unsupported" },
      { status: "unsupported", reason: "not_repository_root" },
      { status: "unsupported", reason: "not_a_git_repository" },
      { status: "unsupported", reason: "not_a_git_repository", detail: "fatal: unable to access '/x/': Could not resolve host\n" },
      { status: "unsupported", reason: "not_a_git_repository", detail: "fatal: not a git repository (or any of the parent directories): .git\nand another error\n" },
      // A filesystem-boundary report licenses the strict probe only when it is
      // Git's exact two-line report naming an absolute mount point.
      { status: "unsupported", reason: "not_a_git_repository", detail: "fatal: not a git repository (or any parent up to mount point relative-mount)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n" },
      { status: "unsupported", reason: "not_a_git_repository", detail: "fatal: not a git repository (or any parent up to mount point /fixture-mount)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\nand another error\n" },
      { status: "failed", reason: "git_failed" },
      { status: "failed", reason: "wrong_repository" },
      { status: "failed", reason: "checkpoint_data_missing" },
      { status: "failed", reason: "checkpoint_digest_mismatch" },
      { status: "failed", reason: "malformed_record" },
      { status: "failed", reason: "pin_generation_mismatch" },
      { status: "failed", reason: "aborted" },
      { status: "failed", reason: "cleanup_unconfirmed" },
      { status: "failed", reason: "raw_checkpoint_failed" },
    ];
    for (const failure of failures) {
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, failure), false, JSON.stringify(failure));
    }
    for (const missing of [undefined, null]) {
      assert.equal(
        await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, missing as unknown as { status: string; reason?: string }),
        false,
        String(missing),
      );
    }
  });
});

test("refuses a cancellation", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome, controller.signal), false);
    // A signal that is not aborted still classifies.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome, new AbortController().signal), true);
  });
});

test("refuses an unrelated Git failure the loader reports as not_a_git_repository", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    const real = await realGitPath();
    // Any numeric Git failure reaches the caller as `not_a_git_repository`, so
    // the reason tag alone can never establish that the metadata is gone.
    const failing = `case " $* " in
  *" --show-toplevel "*)
    echo "fatal: unable to access '${fixture.root}/remote/': Could not resolve host" >&2
    exit 1
    ;;
esac
exec '${real}' "$@"`;

    // (a) The repository is fully INTACT and merely unreadable to Git: the
    // reload still reports the loss reason, and nothing may be inferred.
    await withGitShim(fixture, failing, async () => {
      const outcome = await loadReviewCheckpoint(fixture.ws, review);
      assert.equal(outcome.status, "unsupported", JSON.stringify(outcome));
      assert.equal((outcome as { reason?: string }).reason, "not_a_git_repository");
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    });
    assert.ok((await lstat(join(fixture.ws, ".git", "HEAD"))).isFile());

    // (b) The metadata really is gone. A reload that failed for an UNRELATED
    // reason must stay refused even after that failure clears and a clean fresh
    // probe can prove the absence: only the genuine diagnostic outcome classifies.
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const unrelated = await withGitShim(fixture, failing, () => lostReload(fixture, review));
    const genuine = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, unrelated), false);
    // While the unrelated failure is in force the absence cannot be proven either.
    await withGitShim(fixture, failing, async () => {
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, genuine), false);
    });
    // Without the shim the genuine loss classifies.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, genuine), true);

    // (c) Git cannot answer at all (killed by a signal): no answer is not a
    // negative answer.
    await withGitShim(fixture, `case " $* " in
  *" --show-toplevel "*)
  kill -9 $$
  ;;
esac
exec '${real}' "$@"`, async () => {
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, LOST), false);
    });
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, LOST), true);
  });
});

test("refuses a damaged .git entry sitting at the configured discovery ceiling", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
    // The ceiling is `outer`: discovery stops below it, so a lenient walk reads
    // this entry-free path as absence. Only a ceiling-free walk sees the entry.
    await mkdir(join(fixture.outer, ".git"));
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    await rm(join(fixture.outer, ".git"), { recursive: true, force: true });
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
  });
});

test("classifies loss when the reload stops at a filesystem boundary and strict discovery proves absence", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const real = await realGitPath();
    // The loader uses Git's default discovery, which stops at a mount boundary
    // and reports that instead of the ordinary diagnostic. Only the strict
    // probe crosses filesystems (it sets GIT_DISCOVERY_ACROSS_FILESYSTEM), so
    // the boundary report must license the probe, never replace it.
    await withGitShim(fixture, `if [ "\${GIT_DISCOVERY_ACROSS_FILESYSTEM:-}" = 1 ]; then exec '${real}' "$@"; fi
printf '%s\\n' 'fatal: not a git repository (or any parent up to mount point /fixture-mount)' 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).' >&2
exit 128`, async () => {
      const outcome = await lostReload(fixture, review);
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
      // The same reload outcome is refused once a repository exists above the
      // boundary, which only the cross-filesystem probe can see. The bare
      // ancestor is created with the resolved real Git, not the shimmed PATH.
      await execFileAsync(real, ["init", "--bare", "-q"], { cwd: fixture.outer, env: fixtureGitEnv(fixture) });
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    });
  });
});

test("refuses a bare ancestor repository at the configured discovery ceiling", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);
    // A bare repository has no `.git` entry for any walk to find: only a
    // ceiling-free discovery subprocess can see it above the ceiling.
    await git(fixture, fixture.outer, "init", "--bare", "-q");
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
  });
});

test("refuses a descriptor armed from a repository subdirectory", async () => {
  await withFixture(async (fixture) => {
    const pkg = join(fixture.ws, "packages", "app");
    await writeFile(join(fixture.ws, "story.txt"), "original before-state\n");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "app.ts"), "export const x = 1;\n");
    await git(fixture, fixture.ws, "init", "-q");
    await git(fixture, fixture.ws, "add", "-A");
    await git(fixture, fixture.ws, "commit", "-q", "-m", "before state");
    // The session workspace is the subdirectory; the repository top level is an
    // ancestor, so this arm never proved a root-local before-state for it.
    const captured = await captureReviewCheckpoint(pkg, WINDOW);
    assert.equal(captured.status, "ok", `capture failed: ${JSON.stringify(captured)}`);
    const review = (captured as { status: "ok"; value: ReviewCheckpointDescriptor }).value;
    assert.equal(review.kind, "git");
    const descriptor = (review as { kind: "git"; checkpoint: GitCheckpointDescriptor }).checkpoint;
    assert.equal(descriptor.gitDir, join(fixture.ws, ".git"));
    assert.equal(locallyArmedGitWorkspace(descriptor), undefined);

    // A planted `.git` symlink into the repository makes the arm-time identity
    // observation itself succeed, so only the explicit "the session root is the
    // repository top level" registration rule can refuse this arm.
    const linked = join(fixture.ws, "linked");
    await mkdir(linked);
    await writeFile(join(linked, "other.ts"), "export const y = 2;\n");
    await symlink(join(fixture.ws, ".git"), join(linked, ".git"), "dir");
    const linkedCapture = await captureReviewCheckpoint(linked, WINDOW_B);
    assert.equal(linkedCapture.status, "ok", `linked capture failed: ${JSON.stringify(linkedCapture)}`);
    const linkedReview = (linkedCapture as { status: "ok"; value: ReviewCheckpointDescriptor }).value;
    assert.equal(linkedReview.kind, "git");
    const linkedDescriptor = (linkedReview as { kind: "git"; checkpoint: GitCheckpointDescriptor }).checkpoint;
    assert.ok(await lstat(join(linked, ".git")));
    assert.equal(locallyArmedGitWorkspace(linkedDescriptor), undefined);

    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review, pkg);
    assert.equal(await isLostLocalGitReviewCheckpoint(pkg, descriptor, outcome), false);
    // Passing the repository top level does not rescue it either.
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    assert.equal(await isLostLocalGitReviewCheckpoint(linked, linkedDescriptor, outcome), false);
  });
});

test("refuses a workspace replaced during the arm, and keeps the capture", async () => {
  await withFixture(async (fixture) => {
    // Deterministic seam inside the arm, after the pre-arm identity observation
    // and before the post-arm one: the armed workspace is renamed away and a
    // fresh directory takes its exact path while the arm is still running.
    const parked = join(fixture.inner, "armed-workspace");
    await writeFile(join(fixture.ws, "story.txt"), "original before-state\n");
    await git(fixture, fixture.ws, "init", "-q");
    await git(fixture, fixture.ws, "add", "story.txt");
    await git(fixture, fixture.ws, "commit", "-q", "-m", "before state");
    const captured = await captureReviewCheckpoint(fixture.ws, WINDOW, {
      faultHooks: {
        afterInitialAudit: async () => {
          await rename(fixture.ws, parked);
          await cp(parked, fixture.ws, { recursive: true });
        },
      },
    });
    // The capture itself is untouched by the observation.
    assert.equal(captured.status, "ok", `capture failed: ${JSON.stringify(captured)}`);
    const review = (captured as { status: "ok"; value: ReviewCheckpointDescriptor }).value;
    assert.equal(review.kind, "git");
    const descriptor = (review as { kind: "git"; checkpoint: GitCheckpointDescriptor }).checkpoint;
    assert.equal(descriptor.gitDir, join(fixture.ws, ".git"));
    // Nothing is bound to the replacement directory, so no loss can be claimed.
    assert.equal(locallyArmedGitWorkspace(descriptor), undefined);
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, LOST), false);
    assert.equal(await readFile(join(parked, "story.txt"), "utf8"), "original before-state\n");
  });
});

test("refuses a .git reinstated or a workspace moved or replaced during the classification", async () => {
  await withFixture(async (fixture) => {
    const { descriptor, review } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const outcome = await lostReload(fixture, review);
    const real = await realGitPath();
    const copy = join(fixture.root, "git-copy");
    const marker = join(fixture.root, "restore-once");

    // (a) A `.git` reinstated while the classification is in flight.
    await git(fixture, fixture.ws, "init", "-q", "--separate-git-dir", copy);
    await rm(join(fixture.ws, ".git"), { force: true });
    await writeFile(marker, "");
    await withGitShim(fixture, `case " $* " in
  *" --show-toplevel "*)
  '${real}' "$@"
  code=$?
  if [ -f '${marker}' ]; then rm '${marker}'; cp -R '${copy}' '${fixture.ws}/.git'; fi
  exit $code
  ;;
esac
exec '${real}' "$@"`, async () => {
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    });
    // The race really happened: the entry is back under the workspace.
    assert.ok(await lstat(join(fixture.ws, ".git")));
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), true);

    // (b) The workspace is moved away and back mid-call: the same directory is
    // there at the end, but its change timestamp proves it was not undisturbed.
    await writeFile(marker, "");
    const moved = join(fixture.inner, "moved-workspace");
    await withGitShim(fixture, `case " $* " in
  *" --show-toplevel "*)
  '${real}' "$@"
  code=$?
  if [ -f '${marker}' ]; then rm '${marker}'; mv '${fixture.ws}' '${moved}'; mv '${moved}' '${fixture.ws}'; fi
  exit $code
  ;;
esac
exec '${real}' "$@"`, async () => {
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    });
    assert.equal(await readFile(join(fixture.ws, "story.txt"), "utf8"), "original before-state\n");

    // (c) The workspace itself is replaced while the classification is in
    // flight: the bracketing observations must disagree.
    const replaced = join(fixture.inner, "replaced-workspace");
    await writeFile(marker, "");
    await withGitShim(fixture, `case " $* " in
  *" --show-toplevel "*)
  '${real}' "$@"
  code=$?
  if [ -f '${marker}' ]; then rm '${marker}'; mv '${fixture.ws}' '${replaced}'; mkdir '${fixture.ws}'; fi
  exit $code
  ;;
esac
exec '${real}' "$@"`, async () => {
      assert.equal(await isLostLocalGitReviewCheckpoint(fixture.ws, descriptor, outcome), false);
    });
    assert.equal(await readFile(join(replaced, "story.txt"), "utf8"), "original before-state\n");
  });
});

/** Every raw record published in this scope's external namespace. */
async function rawRecordPaths(scope: ReturnType<typeof testCheckpointScope>): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch((): [] => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name === "record.json") found.push(path);
    }
  };
  await walk(reviewCheckpointSessionDirectory(scope));
  return found.sort();
}

test("raw Git-loss replacement capture refuses a directory that only has the armed path", async () => {
  await withFixture(async (fixture) => {
    const scope = testCheckpointScope(disposableAgentDir(), "prg758-raw-replaced");
    const { descriptor } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    assert.equal(matchesLocallyArmedGitWorkspace(fixture.ws, descriptor), true);

    // The armed workspace is renamed away and a DIFFERENT directory is created
    // at the same canonical path, holding unrelated bytes.
    await rename(fixture.ws, join(fixture.inner, "ws-armed"));
    await mkdir(fixture.ws);
    await writeFile(join(fixture.ws, "foreign.txt"), "not the armed workspace\n");
    assert.equal(matchesLocallyArmedGitWorkspace(fixture.ws, descriptor), false,
      "the same canonical path no longer leads to the armed directory");

    const refused = await captureRawReviewCheckpointAfterGitLoss(fixture.ws, WINDOW_B, descriptor, { scope });
    assert.equal(refused.status, "failed", `expected refusal: ${JSON.stringify(refused)}`);
    assert.match((refused as { detail: string }).detail, /identity changed/);
    assert.deepEqual(await rawRecordPaths(scope), [], "a refused capture publishes no record");
    assert.equal(await readFile(join(fixture.ws, "foreign.txt"), "utf8"), "not the armed workspace\n");
    assert.equal(await readFile(join(fixture.inner, "ws-armed", "story.txt"), "utf8"), "original before-state\n");
  });
});

test("raw Git-loss replacement capture refuses when the armed directory is replaced during its own probe", async () => {
  await withFixture(async (fixture) => {
    const scope = testCheckpointScope(disposableAgentDir(), "prg758-raw-race");
    const { descriptor } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const real = await realGitPath();
    const marker = join(fixture.root, "shim-ran");
    const replaced = join(fixture.inner, "ws-armed-midprobe");
    await writeFile(marker, "");
    let refused: Awaited<ReturnType<typeof captureRawReviewCheckpointAfterGitLoss>> | undefined;
    await withGitShim(fixture, `case " $* " in
  *" --show-toplevel "*)
  '${real}' "$@"
  code=$?
  if [ -f '${marker}' ]; then rm '${marker}'; mv '${fixture.ws}' '${replaced}'; mkdir '${fixture.ws}'; echo foreign > '${fixture.ws}/foreign.txt'; fi
  exit $code
  ;;
esac
exec '${real}' "$@"`, async () => {
      refused = await captureRawReviewCheckpointAfterGitLoss(fixture.ws, WINDOW_B, descriptor, { scope });
    });
    // The swap happened inside the capture's own absence probe: the identity
    // re-check that follows it is what refuses, so no foreign baseline exists.
    assert.equal(refused!.status, "failed", `expected refusal: ${JSON.stringify(refused)}`);
    assert.match((refused as { detail: string }).detail, /identity changed|could not be confirmed/);
    assert.deepEqual(await rawRecordPaths(scope), [], "the raced capture publishes no record");
    assert.equal(await readFile(join(fixture.ws, "foreign.txt"), "utf8"), "foreign\n");
    assert.equal(await readFile(join(replaced, "story.txt"), "utf8"), "original before-state\n");
  });
});

test("raw Git-loss replacement capture publishes only while the armed root stays Git-free", async () => {
  await withFixture(async (fixture) => {
    const scope = testCheckpointScope(disposableAgentDir(), "prg758-raw-kept");
    const { descriptor } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });

    const captured = await captureRawReviewCheckpointAfterGitLoss(fixture.ws, WINDOW_B, descriptor, { scope });
    assert.equal(captured.status, "ok", JSON.stringify(captured));
    const value = (captured as { status: "ok"; value: ReviewCheckpointDescriptor }).value;
    assert.equal(value.kind, "raw", "the replacement is a raw record, never a newly armed Git pin");
    assert.equal((value as { root: string }).root, await realpath(fixture.ws));
    assert.equal((await rawRecordPaths(scope)).length, 1);

    // A repository that appears again is refused before anything is published.
    await git(fixture, fixture.ws, "init", "-q");
    const refused = await captureRawReviewCheckpointAfterGitLoss(fixture.ws, WINDOW, descriptor, { scope });
    assert.equal(refused.status, "failed", `expected refusal: ${JSON.stringify(refused)}`);
    assert.equal((await rawRecordPaths(scope)).length, 1, "the refused capture published no second record");
  });
});

/**
 * The Git-loss replacement capture must keep an unconfirmed cleanup distinct. A
 * caller that read it as "the capture could not produce a replacement" would go
 * on to settle a gap over a record writer that may still be active and an
 * unpublished generation that is still on disk.
 */
test("raw Git-loss replacement capture keeps an unconfirmed record writer distinct", async (t) => {
  await withFixture(async (fixture) => {
    const scope = testCheckpointScope(disposableAgentDir(), "prg758-raw-writer-unsettled");
    const { descriptor } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    const open = fsp.open;
    t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (!String(args[0]).endsWith("record.tmp")) return handle;
      const close = handle.close.bind(handle);
      // The descriptor really closes (no fd leak); only its closure is reported
      // as failed, so writer settlement genuinely is not confirmed.
      return Object.assign(handle, {
        close: async () => {
          await close();
          throw Object.assign(new Error("injected writer close failure"), { code: "EIO" });
        },
      });
    });

    const refused = await captureRawReviewCheckpointAfterGitLoss(fixture.ws, WINDOW_B, descriptor, { scope });
    assert.equal(refused.status, "failed", JSON.stringify(refused));
    assert.equal((refused as { reason: string }).reason, "cleanup_unconfirmed",
      "writer settlement stays an independent fact, never a plain capture failure");
    assert.match((refused as { detail: string }).detail, /injected writer close failure.*generation retained/);
    assert.deepEqual(await rawRecordPaths(scope), [], "no record is published");
  });
});

test("raw Git-loss replacement capture reports a rejected generation cleanup as unconfirmed", async (t) => {
  await withFixture(async (fixture) => {
    const scope = testCheckpointScope(disposableAgentDir(), "prg758-raw-generation-cleanup");
    const { descriptor } = await armedWorkspace(fixture);
    await rm(join(fixture.ws, ".git"), { recursive: true, force: true });
    // The capture itself fails at publication, so the capture reaches the removal
    // of the generation it created — and that removal is what this refuses.
    const open = fsp.open;
    t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
      if (String(args[0]).endsWith("record.tmp")) {
        throw Object.assign(new Error("injected record write refusal"), { code: "EIO" });
      }
      return open(...args);
    });
    const remove = fsp.rm;
    t.mock.method(fsp, "rm", async (...args: Parameters<typeof remove>) => {
      // Only the capture's own generation directory. Its removal is what the
      // capture relies on to call the site clean, so a refusal cannot be reported
      // as an ordinary failure that a caller may treat as "no replacement".
      if (/^prg758-window-[ab]-[0-9a-f]{32}$/.test(basename(String(args[0])))) {
        throw Object.assign(new Error("injected generation cleanup refusal"), { code: "EACCES" });
      }
      return remove(...args);
    });

    const refused = await captureRawReviewCheckpointAfterGitLoss(fixture.ws, WINDOW_B, descriptor, { scope });
    assert.equal(refused.status, "failed", JSON.stringify(refused));
    assert.equal((refused as { reason: string }).reason, "cleanup_unconfirmed",
      "an unsettled generation is reported as unconfirmed cleanup, never as an ordinary capture failure");
    assert.match((refused as { detail: string }).detail, /injected generation cleanup refusal/);
    assert.deepEqual(await rawRecordPaths(scope), [], "the rejected cleanup published no record");
  });
});

/**
 * #758 (review pass 4): the bounded SYNCHRONOUS strict Git-absence probe a Git-loss
 * settlement runs at its commit boundary, where no await may open between the check
 * and the commitment. It carries the loss classifier's rules: the fixture's discovery
 * ceiling is cleared and discovery crosses filesystem boundaries, so a repository
 * above the workspace is found even when ordinary discovery would stop at the ceiling
 * — including a BARE one, whose metadata lives directly in the ancestor and so has no
 * `.git` entry to find anywhere. Only Git's own no-repository report counts as absence;
 * an ambient redirect is never proof of anything.
 */
nodeTest("the synchronous strict Git-absence probe clears the ceiling and accepts only Git's no-repository report", async () => {
  await withFixture(async (fixture) => {
    assert.equal(reviewCheckpointGitAbsenceSync(fixture.ws).kind, "absent",
      "a clean workspace under a discovery ceiling is proven absent by Git's own report");
  });
  await withFixture(async (fixture) => {
    // The ceiling hides this from ordinary discovery, exactly as it would hide it
    // from a lenient capture.
    await git(fixture, fixture.inner, "init", "--bare", "-q");
    const ordinary = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: fixture.ws, env: fixtureGitEnv(fixture),
    }).catch((error: { code?: number; stderr?: string }) => ({ code: error.code, stderr: String(error.stderr ?? "") }));
    assert.equal(typeof ordinary === "object" && "code" in ordinary ? ordinary.code : 0, 128,
      "ordinary discovery stops at the ceiling and never sees the bare ancestor");
    // Git discovers the bare ancestor and refuses to report a work tree, which is
    // not its no-repository report: never absence. The read-only loss classifier
    // reaches the same kind for the same tree, so the synchronous probe adds no
    // new Git semantics at the commit boundary.
    assert.equal(reviewCheckpointGitAbsenceSync(fixture.ws).kind, "indeterminate",
      "a bare repository above the workspace is never read as absence");
    assert.equal((await reviewCheckpointGitAbsence(fixture.ws)).kind, "indeterminate",
      "the synchronous probe and the async loss classifier agree on this tree");
  });
  await withFixture(async (fixture) => {
    await git(fixture, fixture.inner, "init", "-q");
    assert.equal(reviewCheckpointGitAbsenceSync(fixture.ws).kind, "present",
      "ordinary metadata above the workspace reads the same way");
  });
  await withFixture(async (fixture) => {
    // A file named HEAD is not a repository: the extra probe costs a subprocess
    // and must never refuse a clean workspace.
    await writeFile(join(fixture.ws, "HEAD"), "not Git metadata\n", "utf8");
    assert.equal(reviewCheckpointGitAbsenceSync(fixture.ws).kind, "absent",
      "a stray HEAD file still settles as absence");
  });
  await withFixture(async (fixture) => {
    const prior = process.env.GIT_DIR;
    process.env.GIT_DIR = join(fixture.root, "ambient-redirect.git");
    try {
      assert.equal(reviewCheckpointGitAbsenceSync(fixture.ws).kind, "indeterminate",
        "an ambient redirect makes the probe's own answer unusable, never absence");
    } finally {
      if (prior === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prior;
    }
  });
});

/**
 * #758 (review pass 1): the synchronous strict probe runs on a settlement's commit
 * path, so its deadline has to be a real deadline. `spawnSync` returns only AFTER the
 * child exits following its timeout, so a Git executable or wrapper that ignores
 * SIGTERM would hold the settlement — and the Node event loop — open indefinitely.
 * A read-only discovery probe has nothing to shut down gracefully, so it kills
 * immediately, and neither a timeout nor a signal death may read as absence.
 */
nodeTest("the synchronous strict Git-absence probe kills its subprocess instead of waiting on it", async (t) => {
  // The real module object, not an `__importStar` copy: the production probe
  // resolves `spawnSync` through this same object on every call.
  const childProcess = require("node:child_process") as typeof import("node:child_process");
  type SpawnResult = ReturnType<typeof childProcess.spawnSync>;
  const fakes: SpawnResult[] = [
    // The deadline fired: spawnSync reports it only after the kill it sent.
    Object.assign({ status: null, signal: null, stdout: "", stderr: "" },
      { error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }),
    // The child was killed by the signal this probe asks for.
    { status: null, signal: "SIGKILL", stdout: "", stderr: "" },
  ] as unknown as SpawnResult[];
  const seen: unknown[] = [];
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof childProcess.spawnSync>): SpawnResult => {
    const index = Math.min(seen.length, fakes.length - 1);
    seen.push(args[2]);
    return fakes[index];
  });
  await withFixture(async (fixture) => {
    for (let attempt = 0; attempt < fakes.length; attempt += 1) {
      assert.equal(reviewCheckpointGitAbsenceSync(fixture.ws).kind, "indeterminate",
        "a timed-out or signal-killed probe is never proof of absence");
    }
  });
  assert.equal(seen.length, fakes.length, "each outcome ran its own bounded discovery probe");
  for (const raw of seen) {
    const options = raw as { timeout?: number; killSignal?: string; maxBuffer?: number };
    assert.equal(options.killSignal, "SIGKILL",
      "the probe kills with SIGKILL: a Git wrapper that ignores SIGTERM must never hold the commit boundary open");
    assert.equal(typeof options.timeout, "number", "the probe always carries a deadline");
    assert.ok((options.timeout ?? 0) > 0 && (options.timeout ?? 0) <= 10_000,
      `the deadline stays bounded: ${options.timeout}`);
    assert.equal(typeof options.maxBuffer, "number", "the probe bounds its output");
  }
});
