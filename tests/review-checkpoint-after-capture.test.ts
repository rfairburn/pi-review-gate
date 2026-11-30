// #803 phase A: the after-capture layer must keep a VERIFIED raw baseline on
// raw inclusion when its exact canonical root later gains same-root Git
// metadata. It must never arm a Git checkpoint from that transition, edit the
// new repository, or fall back to raw across broken/different-root Git state.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  captureReviewAfterCheckpoint, captureReviewCheckpoint, compareReviewCheckpoints, loadReviewCheckpoint,
  rawReviewCheckpointRecordPath, releaseReviewCheckpoint, type ReviewCheckpointDescriptor, type ReviewCheckpointScope,
} from "../src/review-checkpoint";

const exec = promisify(execFile);
const fsp = createRequire(__filename)("node:fs/promises") as typeof import("node:fs/promises");
const childProcess = createRequire(__filename)("node:child_process") as typeof import("node:child_process");
type Raw = Extract<ReviewCheckpointDescriptor, { kind: "raw" }>;

interface Fixture {
  readonly base: string;
  readonly root: string;
  readonly agentDir: string;
  readonly scope: ReviewCheckpointScope;
}

/** One disposable, external fixture tree whose exact root is removed on every outcome. */
async function fixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "prg-after-capture-")));
  const root = join(base, "workspace");
  const agentDir = join(base, "agent");
  await mkdir(root);
  await mkdir(agentDir);
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  // Before-capture discovery must not adopt an unrelated repository above the fixture.
  process.env.GIT_CEILING_DIRECTORIES = base;
  let bodyError: unknown;
  try {
    await run({ base, root, agentDir, scope: { agentDir, sessionId: "after-capture-session" } });
  } catch (error) {
    bodyError = error;
  }
  try {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    await rm(base, { recursive: true, force: true });
    assert.equal(await exists(base), false, `fixture root was not removed: ${base}`);
  } catch (cleanupError) {
    if (bodyError !== undefined) {
      throw new AggregateError([bodyError, cleanupError], "after-capture test body and fixture cleanup failed", { cause: bodyError });
    }
    throw cleanupError;
  }
  if (bodyError !== undefined) throw bodyError;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

async function raw(root: string, id: string, scope: ReviewCheckpointScope): Promise<Raw> {
  const captured = await captureReviewCheckpoint(root, id, { scope });
  assert.equal(captured.status, "ok", JSON.stringify(captured));
  if (captured.status !== "ok" || captured.value.kind !== "raw") throw new Error("expected raw checkpoint");
  return captured.value;
}

async function afterCapture(
  root: string, id: string, before: ReviewCheckpointDescriptor, scope: ReviewCheckpointScope,
): Promise<ReviewCheckpointDescriptor> {
  const captured = await captureReviewAfterCheckpoint(root, id, before, { scope });
  assert.equal(captured.status, "ok", JSON.stringify(captured));
  if (captured.status !== "ok") throw new Error("expected after-capture checkpoint");
  return captured.value;
}

const GIT_REDIRECTIONS = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_TEMPLATE_DIR",
  "GIT_SHALLOW_FILE", "GIT_QUARANTINE_PATH",
]);
/** Fixture Git writes stay inside this repository: no ambient redirection,
 * config, template, hook, signing, or prompt surface can reach outside it. */
function fixtureGitEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (GIT_REDIRECTIONS.has(key) || key.startsWith("GIT_CONFIG_")) delete env[key];
  }
  return Object.assign(env, {
    // Git for Windows rejects Node's Win32 null-device path. A nonexistent
    // file in the isolated fixture disables ambient global configuration.
    GIT_CONFIG_GLOBAL: join(root, ".git", "absent-fixture-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
}

async function git(root: string, ...args: string[]): Promise<string> {
  const command = args[0] === "init" ? [...args, "--template="] : args;
  const { stdout } = await exec("git", [
    "-c", "commit.gpgsign=false",
    "-c", "tag.gpgsign=false",
    "-c", `core.hooksPath=${join(root, ".git", "no-hooks")}`,
    ...command,
  ], { cwd: root, env: fixtureGitEnv(root) });
  return stdout;
}

interface TreeEntry { kind: "file" | "directory" | "symlink"; mode: number; bytes?: Buffer; target?: string }

/** Exact non-time snapshot: proves after-capture never rewrote newly present Git metadata. */
async function snapshotTree(root: string, prefix = ""): Promise<Map<string, TreeEntry>> {
  const entries = new Map<string, TreeEntry>();
  for (const name of (await readdir(root)).sort()) {
    const absolute = join(root, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const entry = await lstat(absolute);
    if (entry.isSymbolicLink()) {
      entries.set(rel, { kind: "symlink", mode: entry.mode, target: await readlink(absolute) });
    } else if (entry.isDirectory()) {
      entries.set(rel, { kind: "directory", mode: entry.mode });
      for (const [path, nested] of await snapshotTree(absolute, rel)) entries.set(path, nested);
    } else if (entry.isFile()) {
      entries.set(rel, { kind: "file", mode: entry.mode, bytes: await readFile(absolute) });
    } else {
      throw new Error(`unexpected Git metadata entry: ${absolute}`);
    }
  }
  return entries;
}

async function loadedPaths(root: string, descriptor: ReviewCheckpointDescriptor, scope: ReviewCheckpointScope): Promise<string[]> {
  const loaded = await loadReviewCheckpoint(root, descriptor, { scope });
  assert.equal(loaded.status, "ok", JSON.stringify(loaded));
  if (loaded.status !== "ok" || loaded.value.kind !== "raw") throw new Error("expected loaded raw checkpoint");
  return loaded.value.entries.map((entry) => entry.path);
}

function assertMode(change: { old?: { mode: number }; new?: { mode: number } }, oldMode: number, newMode: number): void {
  if (process.platform === "win32") return; // NTFS does not preserve POSIX permission bits.
  assert.equal(change.old?.mode, oldMode);
  assert.equal(change.new?.mode, newMode);
}

test("raw before keeps raw bytes, modes and .git exclusion when the root gains unborn Git metadata", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, "changed.txt"), "before bytes\n", { mode: 0o640 });
  await writeFile(join(root, "kept.txt"), "kept bytes\n", { mode: 0o644 });
  const before = await raw(root, "after-unborn-before", scope);

  await git(root, "init", "-q");
  assert.equal(await exists(join(root, ".git", "index")), false, "unborn Git has no index yet");
  const gitBefore = await snapshotTree(join(root, ".git"));

  if (process.platform !== "win32") await chmod(join(root, "changed.txt"), 0o600);
  await writeFile(join(root, "changed.txt"), "after bytes\n");
  const after = await afterCapture(root, "after-unborn-after", before, scope);
  assert.equal(after.kind, "raw");
  assert.equal(after.root, before.root);
  assert.equal(after.sessionId, before.sessionId);
  assert.deepEqual(await snapshotTree(join(root, ".git")), gitBefore, "after-capture never edits the new repository");
  assert.equal(await exists(join(root, ".git", "index")), false, "after-capture never creates a Git index");
  assert.equal(await exists(join(root, ".git", "pi-review-gate")), false, "after-capture never publishes a Git checkpoint");

  const paths = await loadedPaths(root, after, scope);
  assert.deepEqual(paths, ["changed.txt", "kept.txt"]);
  assert.equal(paths.some((path) => path === ".git" || path.startsWith(".git/")), false);

  const compared = await compareReviewCheckpoints(root, before, after, { scope });
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  if (compared.status !== "ok") return;
  assert.deepEqual(compared.value.changes.map((change) => change.path), ["changed.txt"]);
  const change = compared.value.changes[0]!;
  assert.equal(change.old?.bytes?.toString(), "before bytes\n");
  assert.equal(change.new?.bytes?.toString(), "after bytes\n");
  assertMode(change, (0o100000 | 0o640) >>> 0, (0o100000 | 0o600) >>> 0);

  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, after, { scope })).status, "ok");
}));

test("raw before stays raw-inclusive after a real commit and refuses the incompatible Git after-checkpoint", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, "changed.txt"), "committed before\n", { mode: 0o644 });
  await writeFile(join(root, "tracked.txt"), "tracked baseline\n", { mode: 0o644 });
  const before = await raw(root, "after-commit-before", scope);

  await git(root, "init", "-q");
  await git(root, "add", "changed.txt", "tracked.txt");
  await git(root, "commit", "-qm", "baseline");
  const head = (await git(root, "rev-parse", "HEAD")).trim();
  const gitBefore = await snapshotTree(join(root, ".git"));

  await writeFile(join(root, "changed.txt"), "committed after\n");
  if (process.platform !== "win32") await chmod(join(root, "tracked.txt"), 0o600);
  const after = await afterCapture(root, "after-commit-after", before, scope);
  assert.equal(after.kind, "raw");
  assert.deepEqual(await snapshotTree(join(root, ".git")), gitBefore, "after-capture never edits committed Git metadata");
  assert.equal((await git(root, "rev-parse", "HEAD")).trim(), head, "after-capture never moves HEAD");
  assert.equal(await exists(join(root, ".git", "pi-review-gate")), false);

  const paths = await loadedPaths(root, after, scope);
  assert.deepEqual(paths, ["changed.txt", "tracked.txt"], "Git-tracked files keep raw inclusion");
  const compared = await compareReviewCheckpoints(root, before, after, { scope });
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  if (compared.status === "ok") {
    // NTFS does not preserve the chmod on tracked.txt, so only changed.txt
    // changes there; POSIX sees both the byte change and the mode-only change.
    const expected = process.platform === "win32" ? ["changed.txt"] : ["changed.txt", "tracked.txt"];
    assert.deepEqual(compared.value.changes.map((change) => change.path), expected);
    const changed = compared.value.changes.find((change) => change.path === "changed.txt")!;
    assert.equal(changed.old?.bytes?.toString(), "committed before\n");
    assert.equal(changed.new?.bytes?.toString(), "committed after\n");
    assertMode(changed, (0o100000 | 0o644) >>> 0, (0o100000 | 0o644) >>> 0);
    const retracked = compared.value.changes.find((change) => change.path === "tracked.txt");
    if (process.platform === "win32") assert.equal(retracked, undefined);
    else {
      assert.ok(retracked);
      assert.equal(retracked.old?.bytes?.toString(), "tracked baseline\n");
      assert.equal(retracked.new?.bytes?.toString(), "tracked baseline\n");
      assertMode(retracked, (0o100000 | 0o644) >>> 0, (0o100000 | 0o600) >>> 0);
    }
  }

  // An ordinary capture now (correctly) selects Git; a raw before and that Git
  // after have no equivalent frozen root, so comparison must refuse the mix.
  const gitAfter = await captureReviewCheckpoint(root, "after-commit-git", { scope });
  assert.equal(gitAfter.status, "ok", JSON.stringify(gitAfter));
  if (gitAfter.status === "ok") {
    assert.equal(gitAfter.value.kind, "git");
    const mixed = await compareReviewCheckpoints(root, before, gitAfter.value, { scope });
    assert.equal(mixed.status, "failed");
    if (mixed.status === "failed") assert.match(mixed.detail ?? "", /mixed Git\/raw checkpoints cannot be compared/);
    assert.equal((await releaseReviewCheckpoint(root, gitAfter.value, { scope })).status, "ok");
  }

  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, after, { scope })).status, "ok");
}));

test("raw before keeps the existing raw-to-raw inclusion unchanged", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, "a.txt"), "a0\n");
  await writeFile(join(root, "b.txt"), "b0\n");
  const before = await raw(root, "after-raw-before", scope);
  await writeFile(join(root, "b.txt"), "b1\n");
  const after = await afterCapture(root, "after-raw-after", before, scope);
  assert.equal(after.kind, "raw");
  assert.deepEqual(await loadedPaths(root, after, scope), ["a.txt", "b.txt"]);
  const compared = await compareReviewCheckpoints(root, before, after, { scope });
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  if (compared.status === "ok") {
    assert.deepEqual(compared.value.changes.map((change) => [change.path, change.old?.bytes?.toString(), change.new?.bytes?.toString()]),
      [["b.txt", "b0\n", "b1\n"]]);
  }
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, after, { scope })).status, "ok");
}));

test("same-root Git discovery with damaged HEAD, ref or index refuses publication", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  const before = await raw(root, "after-damaged-before", scope);
  await git(root, "init", "-q");
  await git(root, "add", "file.txt");
  await git(root, "commit", "-qm", "baseline");
  const store = dirname(dirname(rawReviewCheckpointRecordPath(scope, root, before)));
  const entriesBefore = (await readdir(store)).sort();
  const validHead = await readFile(join(root, ".git", "HEAD"));
  const headRef = (await git(root, "symbolic-ref", "--no-recurse", "HEAD")).trim();
  const refPath = join(root, ".git", headRef);
  const validRef = await readFile(refPath);

  // Discovery still reports this exact root, but detached HEAD names no commit.
  await writeFile(join(root, ".git", "HEAD"), `${"f".repeat(40)}\n`);
  const missing = await captureReviewAfterCheckpoint(root, "after-missing-head", before, { scope });
  assert.equal(missing.status, "failed");
  if (missing.status === "failed") assert.match(missing.detail ?? "", /valid commit|unborn symbolic ref/);
  assert.deepEqual((await readdir(store)).sort(), entriesBefore, "damaged HEAD publishes no after descriptor");

  // HEAD is valid symbolic, but its direct loose target is malformed. A silent
  // show-ref "not found" must not reclassify this as a legitimate unborn ref.
  await writeFile(join(root, ".git", "HEAD"), validHead);
  await writeFile(refPath, "not a valid ref\n");
  const malformedRef = await captureReviewAfterCheckpoint(root, "after-malformed-ref", before, { scope });
  assert.equal(malformedRef.status, "failed");
  if (malformedRef.status === "failed") assert.match(malformedRef.detail ?? "", /valid commit|unborn symbolic ref/);
  assert.deepEqual((await readdir(store)).sort(), entriesBefore, "malformed loose ref publishes no after descriptor");

  // Discovery and HEAD are valid, but the present index cannot be read.
  await writeFile(refPath, validRef);
  await writeFile(join(root, ".git", "index"), "not a Git index\n");
  const corrupt = await captureReviewAfterCheckpoint(root, "after-corrupt-index", before, { scope });
  assert.equal(corrupt.status, "failed");
  if (corrupt.status === "failed") assert.match(corrupt.detail ?? "", /index is unreadable or malformed/);
  assert.deepEqual((await readdir(store)).sort(), entriesBefore, "damaged index publishes no after descriptor");

  if (process.platform !== "win32") {
    // Git follows the index path, so a dangling link can look like no index.
    // The explicit lstat proof must still refuse the present non-regular entry.
    await rm(join(root, ".git", "index"));
    await symlink(join(root, ".git", "missing-index-target"), join(root, ".git", "index"));
    const dangling = await captureReviewAfterCheckpoint(root, "after-dangling-index", before, { scope });
    assert.equal(dangling.status, "failed");
    if (dangling.status === "failed") assert.match(dangling.detail ?? "", /index is unreadable or malformed/);
    assert.deepEqual((await readdir(store)).sort(), entriesBefore, "dangling index link publishes no after descriptor");
  }

  assert.equal((await loadReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
}));

test("committed HEAD with a missing nested tree refuses publication", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested", "file.txt"), "nested baseline\n");
  const before = await raw(root, "after-missing-tree-before", scope);
  await git(root, "init", "-q");
  await git(root, "add", ".");
  await git(root, "commit", "-qm", "baseline");
  const rootTree = (await git(root, "rev-parse", "HEAD^{tree}")).trim();
  const nestedTree = (await git(root, "rev-parse", "HEAD:nested")).trim();
  const rootTreeObject = join(root, ".git", "objects", rootTree.slice(0, 2), rootTree.slice(2));
  const nestedTreeObject = join(root, ".git", "objects", nestedTree.slice(0, 2), nestedTree.slice(2));
  assert.equal(await exists(rootTreeObject), true, "the committed root tree is a loose object");
  assert.equal(await exists(nestedTreeObject), true, "the committed nested tree is a loose object");
  const store = dirname(dirname(rawReviewCheckpointRecordPath(scope, root, before)));
  const entriesBefore = (await readdir(store)).sort();
  await rm(nestedTreeObject);
  assert.equal(await exists(rootTreeObject), true, "only the nested tree was removed");

  const missingTree = await captureReviewAfterCheckpoint(root, "after-missing-tree", before, { scope });
  assert.equal(missingTree.status, "failed");
  if (missingTree.status === "failed") assert.match(missingTree.detail ?? "", /HEAD tree is missing or unreadable/);
  assert.deepEqual((await readdir(store)).sort(), entriesBefore, "a missing nested tree publishes no after descriptor");
  assert.equal((await loadReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
}));

test("split-index probing preserves the live shared-index mtime", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  const before = await raw(root, "after-split-index-before", scope);
  await git(root, "init", "-q");
  await git(root, "add", "file.txt");
  await git(root, "commit", "-qm", "baseline");
  await git(root, "update-index", "--split-index");
  const shared = (await readdir(join(root, ".git"))).find((name) => /^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(name));
  assert.ok(shared, "split-index created its shared base");
  const sharedPath = join(root, ".git", shared);
  const old = new Date(1_000_000_000_000);
  await utimes(sharedPath, old, old);
  const expectedMtime = (await stat(sharedPath)).mtimeMs;

  const after = await afterCapture(root, "after-split-index", before, scope);
  assert.equal(after.kind, "raw");
  assert.equal((await stat(sharedPath)).mtimeMs, expectedMtime, "the live shared index mtime is unchanged");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, after, { scope })).status, "ok");
}));

test("raw-after ignore matching never writes under the live Git directory", async () => fixture(async ({ root, scope }) => {
  await writeFile(join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(join(root, "ignored.txt"), "ignored bytes\n");
  await writeFile(join(root, "kept.txt"), "kept bytes\n");
  const before = await raw(root, "after-ignore-redirect-before", scope);
  await git(root, "init", "-q");
  const redirectedObjects = join(root, ".git", "redirected-objects");
  const redirectedTrace = join(root, ".git", "ignored-trace.log");
  const previousObjects = process.env.GIT_OBJECT_DIRECTORY;
  const traceKey = process.platform === "win32" ? "git_trace" : "GIT_TRACE";
  const previousTraceKey = Object.keys(process.env).find((key) =>
    (process.platform === "win32" ? key.toUpperCase() : key) === "GIT_TRACE") ?? traceKey;
  const previousTrace = process.env[previousTraceKey];
  delete process.env[previousTraceKey];
  process.env.GIT_OBJECT_DIRECTORY = redirectedObjects;
  process.env[traceKey] = redirectedTrace;
  try {
    const after = await afterCapture(root, "after-ignore-redirect", before, scope);
    assert.equal(await exists(redirectedObjects), false, "the ignore matcher wrote no live Git object directories");
    assert.equal(await exists(redirectedTrace), false, "the ignore matcher wrote no live Git trace destination");
    assert.deepEqual(await loadedPaths(root, after, scope), [".gitignore", "kept.txt"],
      "raw ignore inclusion is preserved while the live Git directory stays untouched");
    assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
    assert.equal((await releaseReviewCheckpoint(root, after, { scope })).status, "ok");
  } finally {
    if (previousObjects === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
    else process.env.GIT_OBJECT_DIRECTORY = previousObjects;
    delete process.env[traceKey];
    if (previousTrace !== undefined) process.env[previousTraceKey] = previousTrace;
  }
}));

test("the index probe disables a repository fsmonitor command", { skip: process.platform === "win32" }, async () => fixture(async ({ base, root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  const before = await raw(root, "after-fsmonitor-before", scope);
  await git(root, "init", "-q");
  await git(root, "add", "file.txt");
  await git(root, "commit", "-qm", "baseline");
  const marker = join(base, "fsmonitor-invoked");
  const helper = join(base, "fsmonitor.sh");
  await writeFile(helper, `#!/bin/sh\nprintf invoked >> ${JSON.stringify(marker)}\nexit 0\n`);
  await chmod(helper, 0o755);
  await git(root, "config", "core.fsmonitor", helper);

  const after = await afterCapture(root, "after-fsmonitor", before, scope);
  assert.equal(after.kind, "raw");
  assert.equal(await exists(marker), false, "the index probe never invokes the configured fsmonitor helper");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, after, { scope })).status, "ok");
}));

test("raw-after rechecks discovery before publication and leaves no after record", async () => fixture(async ({ base, root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  const before = await raw(root, "after-recheck-before", scope);
  const store = dirname(dirname(rawReviewCheckpointRecordPath(scope, root, before)));
  const entriesBefore = (await readdir(store)).sort();
  const realMkdir = fsp.mkdir;
  let injected = false;
  // Allow discovery to see the fixture's parent while the initial check runs,
  // then create that enclosing repository at the owned-record mkdir seam,
  // after the initial eligibility proof but before the pre-publication one.
  process.env.GIT_CEILING_DIRECTORIES = dirname(base);
  fsp.mkdir = (async (path, options) => {
    const target = String(path);
    if (!injected && dirname(target) === store) {
      injected = true;
      await git(base, "init", "-q");
    }
    return realMkdir(path, options);
  }) as typeof fsp.mkdir;
  try {
    const result = await captureReviewAfterCheckpoint(root, "after-recheck", before, { scope });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.match(result.detail ?? "", /different Git repository/);
  } finally {
    fsp.mkdir = realMkdir;
  }
  assert.equal(injected, true, "the enclosing repository appeared after the initial check");
  assert.deepEqual((await readdir(store)).sort(), entriesBefore, "the refused recheck published no after descriptor");
  assert.equal((await loadReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
}));

test("raw-after refuses a repository switch during its final metadata probe", async () => fixture(async ({ base, root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  process.env.GIT_CEILING_DIRECTORIES = dirname(base);
  const before = await raw(root, "after-mid-probe-before", scope);
  await git(base, "init", "-q");
  await git(root, "init", "-q");
  await git(root, "add", "file.txt");
  await git(root, "commit", "-qm", "baseline");
  const store = dirname(dirname(rawReviewCheckpointRecordPath(scope, root, before)));
  const entriesBefore = (await readdir(store)).sort();
  const realSpawn = childProcess.spawn;
  let indexProbes = 0;
  childProcess.spawn = ((...args: Parameters<typeof realSpawn>) => {
    const command = args[1];
    if (Array.isArray(command) && command.includes("ls-files")) {
      indexProbes += 1;
      // The final root discovery has returned; remove the inner repository's
      // HEAD before the index probe rediscovers the enclosing one. Keep the
      // object directory alive for the copied-index probe itself.
      if (indexProbes === 2) rmSync(join(root, ".git", "HEAD"), { force: true });
    }
    return realSpawn(...args);
  }) as typeof childProcess.spawn;
  try {
    const result = await captureReviewAfterCheckpoint(root, "after-mid-probe", before, { scope });
    assert.equal(result.status, "failed");
    if (result.status === "failed") assert.match(result.detail ?? "", /changed during raw-after eligibility verification/);
  } finally {
    childProcess.spawn = realSpawn;
  }
  assert.equal(indexProbes, 2, "initial and final eligibility probes each read the index");
  assert.deepEqual((await readdir(store)).sort(), entriesBefore, "the mid-probe repository switch published no after descriptor");
  assert.equal((await loadReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
}));

test("after-capture refuses unproved, wrong-root, different-root and broken Git transitions without a raw fallback", async () => fixture(async ({ base, root, scope }) => {
  await writeFile(join(root, "file.txt"), "baseline\n");
  const before = await raw(root, "after-refusal-before", scope);
  const other = join(base, "other");
  await mkdir(other);

  const wrongRoot = await captureReviewAfterCheckpoint(other, "after-wrong-root", before, { scope });
  assert.equal(wrongRoot.status, "failed");
  if (wrongRoot.status === "failed") assert.match(wrongRoot.detail ?? "", /wrong root/);

  const tampered = { ...before, digest: "0".repeat(64) };
  const unproved = await captureReviewAfterCheckpoint(root, "after-unproved", tampered, { scope });
  assert.equal(unproved.status, "failed");
  if (unproved.status === "failed") assert.match(unproved.detail ?? "", /digest/);

  // A repository in an enclosing directory is a different canonical root.
  // Raise discovery to just above that directory so it is actually observed.
  process.env.GIT_CEILING_DIRECTORIES = dirname(base);
  await git(base, "init", "-q");
  const enclosing = await captureReviewAfterCheckpoint(root, "after-enclosing", before, { scope });
  assert.equal(enclosing.status, "failed");
  if (enclosing.status === "failed") assert.match(enclosing.detail ?? "", /different Git repository/);

  // Broken metadata at the exact root must fail, never fall back to raw.
  await rm(join(base, ".git"), { recursive: true, force: true });
  await writeFile(join(root, ".git"), "gitdir: missing\n");
  const broken = await captureReviewAfterCheckpoint(root, "after-broken", before, { scope });
  assert.equal(broken.status, "failed");
  if (broken.status === "failed") assert.match(broken.detail ?? "", /broken Git metadata; refusing raw fallback/);

  // No refusal replaced or removed the proven before record.
  assert.equal((await loadReviewCheckpoint(root, before, { scope })).status, "ok");
  assert.equal((await releaseReviewCheckpoint(root, before, { scope })).status, "ok");
}));
