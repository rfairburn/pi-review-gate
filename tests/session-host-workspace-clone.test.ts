/**
 * Owner Git preparation for `createWorkspace: {clone:{url,branch?}}` (#857).
 *
 * Every clone runs real Git against disposable bare repositories through a
 * controlled offline SSH transport: `GIT_SSH_COMMAND` points at a small Node
 * script that serves `git upload-pack` for a fixture repository (or hangs,
 * waits on a gate, or orphans a descendant, for cancellation, timeout, race,
 * and cleanup cases). No network is used. Fixtures live under the host
 * temporary directory (the test-scratch root) and are removed afterwards.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  linkSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import test from "node:test";

import {
  absoluteSearchPath,
  allowedCloneProtocols,
  bornNoEarlierThan,
  parseWindowsSkeleton,
  prepareWorkspaceClone,
  prepareWorkspaceCloneWithOptions,
  quoteWindowsArgument,
  resolveTrustedGitExecutable,
  windowsJobInvocation,
  workspaceCloneLiveChildCount,
  WINDOWS_CAPTURE_DRAIN_MS,
  WORKSPACE_CLONE_GIT_BUDGET_MS,
  WORKSPACE_CLONE_STAGING_PREFIX,
  type WorkspaceCloneTestOptions,
} from "../src/session-host/workspace-clone";
import type { WorkspaceClone } from "../src/session-host/workspace-creation";

const FAKE_SSH_SOURCE = String.raw`"use strict";
const { spawn } = require("node:child_process");
const { appendFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const command = args[args.length - 1] || "";
const mode = process.env.FAKE_SSH_MODE || "serve";
if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, command + "\n");
function serve() {
  const match = /^git[- ]upload-pack '\/?repo\/([A-Za-z0-9._-]+)'$/.exec(command);
  if (!match) process.exit(255);
  const child = spawn("git", ["upload-pack", join(process.env.FAKE_SSH_ROOT, match[1])], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code === null ? 255 : code));
}
if (mode === "hang" || mode === "orphan") {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  appendFileSync(process.env.FAKE_SSH_PIDS, process.pid + "\n" + grandchild.pid + "\n");
  if (mode === "orphan") process.exit(255);
  setInterval(() => {}, 1 << 30);
} else if (mode === "gate") {
  appendFileSync(process.env.FAKE_SSH_PIDS, process.pid + "\n");
  const timer = setInterval(() => {
    if (existsSync(process.env.FAKE_SSH_GATE)) {
      clearInterval(timer);
      serve();
    }
  }, 20);
} else {
  serve();
}
`;

interface Fixture {
  readonly root: string;
  readonly repos: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly fakeSsh: string;
  readonly commits: { readonly first: string; readonly main: string; readonly feat: string };
}

const REDIRECTS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CEILING_DIRECTORIES", "GIT_NAMESPACE", "GIT_ALLOW_PROTOCOL",
  "GIT_PROTOCOL_FROM_USER", "GIT_CONFIG", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"];

let fixtureState: Fixture | undefined;
/** Every fixture root created, so even a partially built fixture is removed. */
const fixtureRoots: string[] = [];
const ownedProcesses = new Set<ChildProcess>();

function git(env: NodeJS.ProcessEnv, cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).replace(/\r?\n$/u, "");
}

function fixture(): Fixture {
  if (fixtureState !== undefined) return fixtureState;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-wsclone-")));
  fixtureRoots.push(root);
  const repos = join(root, "repos");
  mkdirSync(repos);
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, "");
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of REDIRECTS) delete baseEnv[key];
  Object.assign(baseEnv, {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_ADVICE: "0",
    GIT_DEFAULT_REF_FORMAT: "files",
  });
  const fakeSsh = join(root, "fake-ssh.cjs");
  writeFileSync(fakeSsh, FAKE_SSH_SOURCE);

  const work = join(root, "work");
  git(baseEnv, root, ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "README"), "one\n");
  git(baseEnv, work, ["add", "README"]);
  git(baseEnv, work, ["commit", "-q", "-m", "first"]);
  const first = git(baseEnv, work, ["rev-parse", "HEAD"]);
  git(baseEnv, work, ["tag", "v1.0"]);
  git(baseEnv, work, ["tag", "-a", "-m", "release", "rel-1"]);
  git(baseEnv, work, ["checkout", "-q", "-b", "feat"]);
  writeFileSync(join(work, "FEATURE"), "feat\n");
  git(baseEnv, work, ["add", "FEATURE"]);
  git(baseEnv, work, ["commit", "-q", "-m", "feat"]);
  const feat = git(baseEnv, work, ["rev-parse", "HEAD"]);
  git(baseEnv, work, ["checkout", "-q", "main"]);
  writeFileSync(join(work, "README"), "two\n");
  git(baseEnv, work, ["commit", "-q", "-am", "second"]);
  const main = git(baseEnv, work, ["rev-parse", "HEAD"]);

  const full = join(repos, "full.git");
  git(baseEnv, root, ["clone", "-q", "--bare", "--no-local", work, full]);
  git(baseEnv, root, ["init", "-q", "--bare", join(repos, "empty.git")]);

  // Remote HEAD detached at a commit no branch points to.
  const detached = join(repos, "detached.git");
  git(baseEnv, root, ["clone", "-q", "--bare", "--no-local", work, detached]);
  git(baseEnv, detached, ["update-ref", "--no-deref", "HEAD", first]);

  // Nonempty remote whose symbolic HEAD names a branch that does not exist.
  const dangling = join(repos, "dangling.git");
  git(baseEnv, root, ["clone", "-q", "--bare", "--no-local", work, dangling]);
  git(baseEnv, dangling, ["symbolic-ref", "HEAD", "refs/heads/does-not-exist"]);

  // Transfer succeeds, checkout fails: a tree holding a `.git` entry.
  const badCheckout = join(repos, "bad-checkout.git");
  git(baseEnv, root, ["init", "-q", "--bare", badCheckout]);
  const blob = git(baseEnv, badCheckout, ["hash-object", "-w", "--stdin"], "x\n");
  const sub = git(baseEnv, badCheckout, ["mktree"], `100644 blob ${blob}\tconfig\n`);
  const tree = git(baseEnv, badCheckout, ["mktree"], `040000 tree ${sub}\t.git\n100644 blob ${blob}\tok\n`);
  const commit = git(baseEnv, badCheckout, ["commit-tree", "-m", "bad", tree]);
  git(baseEnv, badCheckout, ["update-ref", "refs/heads/main", commit]);
  git(baseEnv, badCheckout, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  // A checkout carrying executable `git` / `git.exe` files that record a hit.
  const trap = join(repos, "trap.git");
  git(baseEnv, root, ["init", "-q", "--bare", trap]);
  const script = "#!/bin/sh\necho hit >> \"$TRAP_MARKER\"\nexit 1\n";
  const scriptBlob = git(baseEnv, trap, ["hash-object", "-w", "--stdin"], script);
  const trapTree = git(baseEnv, trap, ["mktree"], `100755 blob ${scriptBlob}\tgit\n100755 blob ${scriptBlob}\tgit.exe\n`);
  const trapCommit = git(baseEnv, trap, ["commit-tree", "-m", "trap", trapTree]);
  git(baseEnv, trap, ["update-ref", "refs/heads/main", trapCommit]);
  git(baseEnv, trap, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  // Executable file, symbolic link, and nested directory in one checkout.
  const modes = join(repos, "modes.git");
  git(baseEnv, root, ["init", "-q", "--bare", modes]);
  const runBlob = git(baseEnv, modes, ["hash-object", "-w", "--stdin"], "#!/bin/sh\nexit 0\n");
  const linkBlob = git(baseEnv, modes, ["hash-object", "-w", "--stdin"], "dir/nested");
  const nestedBlob = git(baseEnv, modes, ["hash-object", "-w", "--stdin"], "x\n");
  const nestedTree = git(baseEnv, modes, ["mktree"], `100644 blob ${nestedBlob}\tnested\n`);
  const modesTree = git(baseEnv, modes, ["mktree"],
    `040000 tree ${nestedTree}\tdir\n120000 blob ${linkBlob}\tlink\n100755 blob ${runBlob}\trun.sh\n`);
  const modesCommit = git(baseEnv, modes, ["commit-tree", "-m", "modes", modesTree]);
  git(baseEnv, modes, ["update-ref", "refs/heads/main", modesCommit]);
  git(baseEnv, modes, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  // Non-UTF-8 names (POSIX bytes): a file, a directory, and links to the file.
  const bytes = join(repos, "bytes.git");
  git(baseEnv, root, ["init", "-q", "--bare", bytes]);
  const rawGit = (args: string[], input: Buffer): string =>
    execFileSync("git", args, { cwd: bytes, env: baseEnv, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const byteFile = Buffer.from([0x66, 0xff, 0x6f]);
  const byteDirectory = Buffer.from([0x64, 0xfe]);
  const fileBlob = rawGit(["hash-object", "-w", "--stdin"], Buffer.from("bytes\n"));
  const innerBlob = rawGit(["hash-object", "-w", "--stdin"], Buffer.from("x\n"));
  const linkTargetBlob = rawGit(["hash-object", "-w", "--stdin"], byteFile);
  const upTargetBlob = rawGit(["hash-object", "-w", "--stdin"], Buffer.concat([Buffer.from("../"), byteFile]));
  const byteSubtree = rawGit(["mktree"], Buffer.from(`100644 blob ${innerBlob}\tinner\n120000 blob ${upTargetBlob}\tup\n`));
  const byteTree = rawGit(["mktree"], Buffer.concat([
    Buffer.from(`100644 blob ${fileBlob}\t`), byteFile, Buffer.from("\n"),
    Buffer.from(`040000 tree ${byteSubtree}\t`), byteDirectory, Buffer.from("\n"),
    Buffer.from(`120000 blob ${linkTargetBlob}\tlink\n`),
  ]));
  const byteCommit = git(baseEnv, bytes, ["commit-tree", "-m", "bytes", byteTree]);
  git(baseEnv, bytes, ["update-ref", "refs/heads/main", byteCommit]);
  git(baseEnv, bytes, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  // Corrupt repository: a referenced loose object is missing.
  const corrupt = join(repos, "corrupt.git");
  git(baseEnv, root, ["init", "-q", "--bare", corrupt]);
  git(baseEnv, work, ["push", "-q", corrupt, "main"]);
  git(baseEnv, corrupt, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const readmeBlob = git(baseEnv, corrupt, ["rev-parse", `${main}:README`]);
  rmSync(join(corrupt, "objects", readmeBlob.slice(0, 2), readmeBlob.slice(2)), { force: true });

  fixtureState = { root, repos, baseEnv, fakeSsh, commits: { first, main, feat } };
  return fixtureState;
}

test.after(() => {
  for (const child of ownedProcesses) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
  assert.equal(workspaceCloneLiveChildCount(), 0, "no clone child may outlive the suite");
});

function cloneEnv(f: Fixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const quoted = (path: string): string => `"${path.replace(/\\/gu, "/")}"`;
  return {
    ...f.baseEnv,
    GIT_SSH_COMMAND: `${quoted(process.execPath)} ${quoted(f.fakeSsh)}`,
    GIT_SSH_VARIANT: "simple",
    FAKE_SSH_ROOT: f.repos,
    FAKE_SSH_MODE: "serve",
    ...extra,
  };
}

function scratch(f: Fixture, label: string): string {
  return mkdtempSync(join(f.root, `${label}-`));
}

function request(url: string, branch?: string): WorkspaceClone {
  return branch === undefined ? { clone: { url } } : { clone: { url, branch } };
}

async function clone(
  f: Fixture,
  destination: string,
  creation: WorkspaceClone,
  options: WorkspaceCloneTestOptions = {},
  signal: AbortSignal = new AbortController().signal,
) {
  return prepareWorkspaceCloneWithOptions(destination, creation, signal, { env: cloneEnv(f), ...options });
}

function readGit(f: Fixture, cwd: string, args: string[]): string {
  return git(f.baseEnv, cwd, args);
}

function symbolicHead(f: Fixture, cwd: string): string | undefined {
  try {
    return readGit(f, cwd, ["symbolic-ref", "-q", "HEAD"]);
  } catch {
    return undefined;
  }
}

function stagingEntries(parent: string): string[] {
  return readdirSync(parent).filter((name) => name.startsWith(WORKSPACE_CLONE_STAGING_PREFIX));
}

// POSIX: 16 hex digits; Windows (native creation receipt): a UUID.
const STAGING_NAME = new RegExp(`^${WORKSPACE_CLONE_STAGING_PREFIX.replace(/\./gu, "\\.")}`
  + (process.platform === "win32" ? "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" : "[0-9a-f]{16}$"), "u");

/** Every staging entry in `parent` is a recognizable, private real directory. */
function checkedStagings(parent: string): string[] {
  const staged = stagingEntries(parent);
  for (const name of staged) {
    const path = join(parent, name);
    assert.match(name, STAGING_NAME);
    assert.ok(lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink(), name);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o700, `${name} is private`);
  }
  return staged;
}

/**
 * Staging retained in `parent` with content. An EMPTY staging directory is
 * never removed by pathname: on POSIX it stays (no identity-bound `rmdir`
 * exists); on Windows it is removed through its identity-matched handle.
 */
function retainedStagings(parent: string): string[] {
  return checkedStagings(parent).filter((name) => readdirSync(join(parent, name)).length > 0);
}

/** No staged content is left in `parent`; at most empty staging (POSIX). */
function assertNoStagedContent(parent: string): void {
  assert.deepEqual(retainedStagings(parent), []);
  if (process.platform === "win32") assert.deepEqual(stagingEntries(parent), []);
}

/** Exactly one retained staging directory holding a repository; its path. */
function retainedRepository(parent: string): string {
  const staged = retainedStagings(parent);
  assert.equal(staged.length, 1, "one retained staging directory");
  const path = join(parent, staged[0]);
  assert.ok(lstatSync(join(path, ".git")).isDirectory());
  return path;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

function readPids(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\s+/u).filter(Boolean).map(Number);
}

const URL_SCP = "git@fixture.invalid:repo/full.git";

test("the owner Git budget is the fixed 300000 ms contract", () => {
  assert.equal(WORKSPACE_CLONE_GIT_BUDGET_MS, 300_000);
});

test("default clone creates missing parents and returns the canonical verified root", async () => {
  const f = fixture();
  const destination = join(scratch(f, "default"), "a", "日本語", "checkout");
  const result = await clone(f, destination, request(URL_SCP));
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.workspace, realpathSync(destination));
  assert.equal(symbolicHead(f, destination), "refs/heads/main");
  assert.equal(readGit(f, destination, ["rev-parse", "HEAD"]), f.commits.main);
  // Git expands Windows short names such as RUNNER~1 in the temporary path.
  const top = readGit(f, destination, ["rev-parse", "--show-toplevel"]);
  assert.equal(realpathSync.native(top), realpathSync.native(result.workspace));
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  // Inspect without letting status refresh and replace the verified index.
  assert.equal(readGit(f, destination, ["--no-optional-locks", "status", "--porcelain"]), "");
  assertNoStagedContent(dirname(destination));
  assert.equal(result.stillCurrent(), true);
  assert.ok(Object.isFrozen(result));

  // Replacing the directory (same path, new identity) is detected synchronously.
  renameSync(destination, `${destination}-moved`);
  assert.equal(result.stillCurrent(), false);
  mkdirSync(destination);
  assert.equal(result.stillCurrent(), false);
});

test("ssh:// URLs clone like scp-style URLs", async () => {
  const f = fixture();
  const destination = join(scratch(f, "sshurl"), "checkout");
  const result = await clone(f, destination, request("ssh://git@fixture.invalid/repo/full.git"));
  assert.ok(result.ok);
  assert.equal(readGit(f, destination, ["rev-parse", "HEAD"]), f.commits.main);
});

test("a requested branch is the checked-out branch", async () => {
  const f = fixture();
  const destination = join(scratch(f, "branch"), "checkout");
  const result = await clone(f, destination, request(URL_SCP, "feat"));
  assert.ok(result.ok);
  assert.equal(symbolicHead(f, destination), "refs/heads/feat");
  assert.equal(readGit(f, destination, ["rev-parse", "HEAD"]), f.commits.feat);
});

for (const tag of ["v1.0", "rel-1"]) {
  test(`a requested tag (${tag}) is a detached checkout of the tagged commit`, async () => {
    const f = fixture();
    const destination = join(scratch(f, "tag"), "checkout");
    const result = await clone(f, destination, request(URL_SCP, tag));
    assert.ok(result.ok);
    assert.equal(symbolicHead(f, destination), undefined);
    assert.equal(readGit(f, destination, ["rev-parse", "HEAD"]), f.commits.first);
  });
}

test("a remote with a detached HEAD yields a valid detached checkout", async () => {
  const f = fixture();
  const destination = join(scratch(f, "detached"), "checkout");
  const result = await clone(f, destination, request("git@fixture.invalid:repo/detached.git"));
  assert.ok(result.ok);
  assert.equal(symbolicHead(f, destination), undefined);
  assert.equal(readGit(f, destination, ["rev-parse", "HEAD"]), f.commits.first);
});

test("a valid empty repository passes with an unborn branch and nothing but .git", async () => {
  const f = fixture();
  const destination = join(scratch(f, "empty"), "checkout");
  const result = await clone(f, destination, request("git@fixture.invalid:repo/empty.git"));
  assert.ok(result.ok);
  assert.deepEqual(readdirSync(destination), [".git"]);
  assert.match(symbolicHead(f, destination) ?? "", /^refs\/heads\//u);
  assert.equal(result.stillCurrent(), true);
});

test("a nonempty remote whose HEAD dangles is a failed checkout, not an empty repository", async () => {
  const f = fixture();
  const parent = scratch(f, "dangling");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request("git@fixture.invalid:repo/dangling.git"));
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.equal(existsSync(destination), false, "nothing is published");
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(parent), [basename(kept)]);
});

test("an existing empty destination is filled in place: the very same folder, mode, and permissions", async () => {
  const f = fixture();
  const destination = join(scratch(f, "existing-empty"), "checkout");
  mkdirSync(destination);
  // An unusual mode stands in for the folder's ACL: only the same folder object carries it.
  if (process.platform !== "win32") chmodSync(destination, 0o751);
  const original = lstatSync(destination, { bigint: true });
  const result = await clone(f, destination, request(URL_SCP));
  assert.ok(result.ok);
  assert.equal(result.workspace, realpathSync(destination));
  const after = lstatSync(destination, { bigint: true });
  assert.equal(after.ino, original.ino);
  assert.equal(after.dev, original.dev);
  assert.equal(after.birthtimeNs, original.birthtimeNs);
  assert.equal(after.mode, original.mode);
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  // Inspect without letting status refresh and replace the verified index.
  assert.equal(readGit(f, destination, ["--no-optional-locks", "status", "--porcelain"]), "");
  assertNoStagedContent(dirname(destination));
  assert.equal(result.stillCurrent(), true);
});

test("executable bits, symbolic links, and nested directories survive publication",
  { skip: process.platform === "win32" && "POSIX modes and symlinks" }, async () => {
    const f = fixture();
    const destination = join(scratch(f, "modes"), "checkout");
    const result = await clone(f, destination, request("git@fixture.invalid:repo/modes.git"));
    assert.ok(result.ok);
    assert.notEqual(statSync(join(destination, "run.sh")).mode & 0o111, 0);
    assert.ok(lstatSync(join(destination, "link")).isSymbolicLink());
    assert.equal(readlinkSync(join(destination, "link")), "dir/nested");
    assert.equal(readFileSync(join(destination, "link"), "utf8"), "x\n");
    assert.equal(readGit(f, destination, ["status", "--porcelain"]), "");
    assertNoStagedContent(dirname(destination));
  });

test("Git failures report `git`, publish nothing, and leave no staged content behind", async () => {
  const f = fixture();
  const cases: Array<[string, WorkspaceClone]> = [
    ["missing-branch", request(URL_SCP, "no-such-branch")],
    ["empty-with-branch", request("git@fixture.invalid:repo/empty.git", "main")],
    ["missing-repo", request("git@fixture.invalid:repo/missing.git")],
    ["corrupt", request("git@fixture.invalid:repo/corrupt.git")],
    ["transport", request("git@fixture.invalid:not-served/x.git")],
  ];
  for (const [label, creation] of cases) {
    const parent = scratch(f, label);
    const result = await clone(f, join(parent, "checkout"), creation);
    assert.deepEqual(result, { ok: false, reason: "git" }, label);
    assert.deepEqual(Object.keys(result), ["ok", "reason"], label);
    assert.deepEqual(readdirSync(parent), checkedStagings(parent), label);
    assertNoStagedContent(parent);
  }
  // An existing empty destination stays exactly as it was.
  const kept = join(scratch(f, "kept"), "checkout");
  mkdirSync(kept);
  const before = lstatSync(kept, { bigint: true });
  assert.deepEqual(await clone(f, kept, request(URL_SCP, "no-such-branch")), { ok: false, reason: "git" });
  assert.equal(lstatSync(kept, { bigint: true }).ino, before.ino);
  assert.deepEqual(readdirSync(kept), []);
});

test("a failed checkout reports `checkout`, publishes nothing, and preserves the partial checkout", async () => {
  const f = fixture();
  const parent = scratch(f, "bad-checkout");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request("git@fixture.invalid:repo/bad-checkout.git"));
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.equal(existsSync(destination), false);
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(parent), [basename(kept)]);
  // The partial repository is intact for inspection.
  assert.ok(readGit(f, kept, ["rev-parse", "--verify", "refs/remotes/origin/main"]).length > 0);
});

test("an unusable destination is refused with `destination` and never touched", async () => {
  const f = fixture();
  const base = scratch(f, "destination");

  const hidden = join(base, "hidden");
  mkdirSync(hidden);
  writeFileSync(join(hidden, ".keep"), "mine");
  assert.deepEqual(await clone(f, hidden, request(URL_SCP)), { ok: false, reason: "destination" });
  assert.deepEqual(readdirSync(hidden), [".keep"]);
  assert.equal(readFileSync(join(hidden, ".keep"), "utf8"), "mine");

  const populated = join(base, "populated");
  mkdirSync(join(populated, "sub"), { recursive: true });
  assert.deepEqual(await clone(f, populated, request(URL_SCP)), { ok: false, reason: "destination" });
  assert.deepEqual(readdirSync(populated), ["sub"]);

  const file = join(base, "file");
  writeFileSync(file, "data");
  assert.deepEqual(await clone(f, file, request(URL_SCP)), { ok: false, reason: "destination" });
  assert.equal(readFileSync(file, "utf8"), "data");

  const fileParent = join(base, "file", "child");
  assert.deepEqual(await clone(f, fileParent, request(URL_SCP)), { ok: false, reason: "destination" });
  assert.equal(readFileSync(file, "utf8"), "data");

  // A link or junction at the exact destination is never followed, even to an
  // empty directory.
  const target = join(base, "link-target");
  mkdirSync(target);
  const link = join(base, "link");
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await clone(f, link, request(URL_SCP)), { ok: false, reason: "destination" });
  assert.deepEqual(readdirSync(target), []);
  assert.ok(lstatSync(link).isSymbolicLink());

  // A dangling link is refused too.
  const dangling = join(base, "dangling");
  symlinkSync(join(base, "nowhere"), dangling, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await clone(f, dangling, request(URL_SCP)), { ok: false, reason: "destination" });
  assert.equal(existsSync(join(base, "nowhere")), false);
  assertNoStagedContent(base);
});

async function gatedClone(f: Fixture, label: string, destination: string) {
  const pidFile = join(f.root, `${label}-pids`);
  const gate = join(f.root, `${label}-gate`);
  const pending = prepareWorkspaceCloneWithOptions(destination, request(URL_SCP), new AbortController().signal, {
    env: cloneEnv(f, { FAKE_SSH_MODE: "gate", FAKE_SSH_PIDS: pidFile, FAKE_SSH_GATE: gate }),
  });
  await waitFor(() => readPids(pidFile).length === 1, 20_000, "the gated transport");
  return { pending, open: () => writeFileSync(gate, "") };
}

test("an entry added to the destination while Git runs is never touched", async () => {
  const f = fixture();
  const parent = scratch(f, "race-sentinel");
  const destination = join(parent, "checkout");
  mkdirSync(destination);
  const { pending, open } = await gatedClone(f, "race-sentinel", destination);
  writeFileSync(join(destination, ".sentinel"), "theirs");
  open();
  assert.deepEqual(await pending, { ok: false, reason: "destination" });
  assert.deepEqual(readdirSync(destination), [".sentinel"]);
  assert.equal(readFileSync(join(destination, ".sentinel"), "utf8"), "theirs");
  // The verified checkout that lost the race is retained, never deleted.
  const kept = retainedRepository(parent);
  assert.equal(readFileSync(join(kept, "README"), "utf8"), "two\n");
  assert.deepEqual(readdirSync(parent).sort(), [basename(kept), "checkout"].sort());
});

test("a link swapped into the destination while Git runs is never written through", async () => {
  const f = fixture();
  const parent = scratch(f, "race-link");
  const destination = join(parent, "checkout");
  const target = join(parent, "elsewhere");
  mkdirSync(target);
  const { pending, open } = await gatedClone(f, "race-link", destination);
  symlinkSync(target, destination, process.platform === "win32" ? "junction" : "dir");
  open();
  assert.deepEqual(await pending, { ok: false, reason: "destination" });
  assert.ok(lstatSync(destination).isSymbolicLink());
  assert.deepEqual(readdirSync(target), []);
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(parent).sort(), [basename(kept), "checkout", "elsewhere"].sort());
});

test("a different empty directory moved into the approved destination is never replaced", async () => {
  const f = fixture();
  const parent = scratch(f, "race-replaced");
  const destination = join(parent, "checkout");
  mkdirSync(destination);
  const { pending, open } = await gatedClone(f, "race-replaced", destination);
  renameSync(destination, join(parent, "approved-moved"));
  mkdirSync(destination);
  const replacement = lstatSync(destination, { bigint: true });
  open();
  assert.deepEqual(await pending, { ok: false, reason: "destination" });
  const after = lstatSync(destination, { bigint: true });
  assert.equal(after.ino, replacement.ino);
  assert.equal(after.dev, replacement.dev);
  assert.deepEqual(readdirSync(destination), []);
  assert.deepEqual(readdirSync(join(parent, "approved-moved")), []);
  const kept = retainedRepository(parent);
  assert.equal(readFileSync(join(kept, "README"), "utf8"), "two\n");
  assert.deepEqual(readdirSync(parent).sort(), [basename(kept), "approved-moved", "checkout"].sort());
});

test("an approved-absent destination that becomes an empty directory is never replaced", async () => {
  const f = fixture();
  const parent = scratch(f, "race-appeared");
  const destination = join(parent, "checkout");
  const { pending, open } = await gatedClone(f, "race-appeared", destination);
  mkdirSync(destination);
  const appeared = lstatSync(destination, { bigint: true });
  open();
  assert.deepEqual(await pending, { ok: false, reason: "destination" });
  assert.equal(lstatSync(destination, { bigint: true }).ino, appeared.ino);
  assert.deepEqual(readdirSync(destination), []);
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(parent).sort(), [basename(kept), "checkout"].sort());
});

test("a Git exit observed after the deadline is a timeout and nothing is published", async () => {
  const f = fixture();
  const parent = scratch(f, "late-exit");
  const destination = join(parent, "checkout");
  const realNow = performance.now.bind(performance);
  let jumped = false;
  // The budget timer is armed with the real remaining time (60 s) and never
  // fires here; once the clone's checkout exists, the monotonic clock reports
  // a time past the deadline, so only the close-time check can catch it.
  performance.now = (): number => {
    if (!jumped) {
      jumped = stagingEntries(parent).some((name) => existsSync(join(parent, name, "README")));
    }
    return realNow() + (jumped ? 120_000 : 0);
  };
  try {
    const result = await clone(f, destination, request(URL_SCP), { budgetMs: 60_000 });
    assert.deepEqual(result, { ok: false, reason: "timeout" });
  } finally {
    performance.now = realNow;
  }
  assert.ok(jumped, "the clock moved only after the checkout landed in staging");
  assert.equal(existsSync(destination), false);
  retainedRepository(parent);
});

test("a failing Git exit observed after the deadline is classified as a timeout", async () => {
  const f = fixture();
  const parent = scratch(f, "late-failure");
  const pidFile = join(f.root, "late-failure-pids");
  const gate = join(f.root, "late-failure-gate");
  const realNow = performance.now.bind(performance);
  // Once the transport has started, the monotonic clock reports a time past
  // the deadline; the armed 60 s timer never fires, so only the close-time
  // check can turn Git's own failure exit into `timeout` (not `git`).
  performance.now = (): number => realNow() + (readPids(pidFile).length > 0 ? 120_000 : 0);
  try {
    const pending = prepareWorkspaceCloneWithOptions(join(parent, "checkout"), request("git@fixture.invalid:repo/missing.git"),
      new AbortController().signal, {
        env: cloneEnv(f, { FAKE_SSH_MODE: "gate", FAKE_SSH_PIDS: pidFile, FAKE_SSH_GATE: gate }),
        budgetMs: 60_000,
      });
    await waitFor(() => readPids(pidFile).length === 1, 20_000, "the gated transport");
    writeFileSync(gate, "");
    assert.deepEqual(await pending, { ok: false, reason: "timeout" });
  } finally {
    performance.now = realNow;
  }
  assert.equal(existsSync(join(parent, "checkout")), false);
  assert.deepEqual(readdirSync(parent), checkedStagings(parent));
});

/**
 * No repository was published at `destination`. On Windows every staged
 * directory (`.git` included) is created natively with receipts before files
 * are placed, so an empty placeholder may exist there; on POSIX nothing may.
 */
function assertNoPublishedRepository(destination: string): void {
  if (process.platform === "win32") assert.equal(existsSync(join(destination, ".git", "HEAD")), false);
  else assert.equal(existsSync(join(destination, ".git")), false);
}

function onlyStaging(parent: string): string {
  const staged = stagingEntries(parent);
  assert.equal(staged.length, 1);
  return join(parent, staged[0]);
}

for (const moment of ["before-reserve", "reserving"] as const) {
  test(`an empty directory created at the last moment before reservation (${moment}) is never replaced`, async () => {
  const f = fixture();
  const parent = scratch(f, `publish-${moment}`);
  const destination = join(parent, "checkout");
  let appeared: bigint | undefined;
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== moment) return;
      mkdirSync(destination);
      appeared = lstatSync(destination, { bigint: true }).ino;
    },
  });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assert.equal(lstatSync(destination, { bigint: true }).ino, appeared);
  assert.deepEqual(readdirSync(destination), []);
  // The whole verified checkout is retained in staging.
  const kept = retainedRepository(parent);
  assert.equal(readFileSync(join(kept, "README"), "utf8"), "two\n");
  assert.deepEqual(readdirSync(parent).sort(), [basename(kept), "checkout"].sort());
  });
}

test("a hidden entry arriving in an approved empty destination before reservation prevents all publication", async () => {
  const f = fixture();
  const parent = scratch(f, "late-hidden-entry");
  const destination = join(parent, "checkout");
  mkdirSync(destination);
  const original = lstatSync(destination, { bigint: true });
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "before-reserve") writeFileSync(join(destination, ".theirs"), "theirs");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assert.equal(lstatSync(destination, { bigint: true }).ino, original.ino);
  assert.deepEqual(readdirSync(destination), [".theirs"]);
  assert.equal(readFileSync(join(destination, ".theirs"), "utf8"), "theirs");
  assert.ok(existsSync(join(retainedRepository(parent), ".git", "HEAD")));
});

test("a colliding entry at the destination fails closed without replacing or deleting anything", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-collision");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      // Windows creates `.git` natively before any file: collide at README instead.
      if (process.platform === "win32") {
        if (step === "reserved") writeFileSync(join(destination, "README"), "theirs");
        return;
      }
      if (step !== "before-git") return;
      mkdirSync(join(destination, ".git"));
      writeFileSync(join(destination, ".git", "theirs"), "theirs");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  if (process.platform === "win32") {
    assert.equal(readFileSync(join(destination, "README"), "utf8"), "theirs");
    assertNoPublishedRepository(destination);
    assert.equal(readFileSync(join(retainedRepository(parent), "README"), "utf8"), "two\n");
    return;
  }
  assert.deepEqual(readdirSync(join(destination, ".git")), ["theirs"]);
  assert.equal(readFileSync(join(destination, ".git", "theirs"), "utf8"), "theirs");
  // Already placed worktree entries stay; the repository stays in staging.
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(kept), [".git"]);
  assert.ok(existsSync(join(kept, ".git", "HEAD")));
});

test("a staging directory replaced after reservation is never published from", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-staging-swap");
  const destination = join(parent, "checkout");
  mkdirSync(destination);
  const approved = lstatSync(destination, { bigint: true });
  let impostor = "";
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== "reserved") return;
      impostor = onlyStaging(parent);
      renameSync(impostor, join(parent, "moved-staging"));
      mkdirSync(impostor);
      writeFileSync(join(impostor, "impostor"), "theirs");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assert.deepEqual(readdirSync(impostor), ["impostor"]);
  const after = lstatSync(destination, { bigint: true });
  assert.equal(after.ino, approved.ino);
  // Windows: only the natively created, still empty placeholders.
  assert.deepEqual(readdirSync(destination).filter((name) => !(process.platform === "win32" && name === ".git")), []);
  assertNoPublishedRepository(destination);
  assert.equal(readFileSync(join(parent, "moved-staging", "README"), "utf8"), "two\n");
  assert.ok(lstatSync(join(parent, "moved-staging", ".git")).isDirectory());
});

test("a staged .git replaced after verification is never published", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-git-swap");
  const destination = join(parent, "checkout");
  let staged = "";
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== "before-git") return;
      staged = onlyStaging(parent);
      renameSync(join(staged, ".git"), join(parent, "verified-git"));
      mkdirSync(join(staged, ".git"));
      writeFileSync(join(staged, ".git", "impostor"), "theirs");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assertNoPublishedRepository(destination);
  assert.deepEqual(readdirSync(join(staged, ".git")), ["impostor"]);
  assert.ok(existsSync(join(parent, "verified-git", "HEAD")));
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
});

for (const moment of ["reserved", "before-git"] as const) {
  test(`a noncolliding entry inserted into the destination (${moment}) is never admitted`, async () => {
    const f = fixture();
    const parent = scratch(f, `publish-insert-${moment}`);
    const destination = join(parent, "checkout");
    const result = await clone(f, destination, request(URL_SCP), {
      onPublishStep: (step) => {
        if (step === moment) writeFileSync(join(destination, ".theirs"), "theirs");
      },
    });
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assert.equal(readFileSync(join(destination, ".theirs"), "utf8"), "theirs");
    assertNoPublishedRepository(destination);
    const kept = retainedRepository(parent);
    assert.ok(existsSync(join(kept, ".git", "HEAD")));
  });
}

test("cancellation during publication is `cancelled`, never a checkout, and deletes nothing", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-abort");
  const destination = join(parent, "checkout");
  const controller = new AbortController();
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "before-git") controller.abort();
    },
  }, controller.signal);
  assert.deepEqual(result, { ok: false, reason: "cancelled" });
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  assertNoPublishedRepository(destination);
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(kept), [".git"]);
});

test("a staged HEAD corrupted after verification is caught by verifying the published checkout", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-head");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "before-git") writeFileSync(join(onlyStaging(parent), ".git", "HEAD"), "garbage\n");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  // Nothing is deleted: the published (broken) checkout stays for inspection.
  assert.equal(readFileSync(join(destination, ".git", "HEAD"), "utf8"), "garbage\n");
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
});

test("publication never writes through a target directory swapped after the source opens", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-copy-swap");
  const destination = join(parent, "checkout");
  const elsewhere = join(parent, "elsewhere");
  mkdirSync(elsewhere);
  let swapped = false;
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== "copy-source-opened" || swapped) return;
      swapped = true;
      renameSync(destination, join(parent, "reserved-moved"));
      symlinkSync(elsewhere, destination, process.platform === "win32" ? "junction" : "dir");
    },
  });
  assert.ok(swapped);
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.ok(lstatSync(destination).isSymbolicLink());
  const kept = retainedRepository(parent);
  assert.ok(existsSync(join(kept, ".git", "HEAD")));
});

/** Swap `path` for a link or junction to `target`; false where Windows forbids renaming a bound directory. */
function swapForLink(path: string, movedTo: string, target: string): boolean {
  try {
    renameSync(path, movedTo);
  } catch (error) {
    // Windows: a directory that is a process's working directory cannot be renamed.
    if (process.platform !== "win32") throw error;
    return false;
  }
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
  return true;
}

test("a parent swapped for a link at the moment of reservation is never written through", async () => {
  const f = fixture();
  const base = scratch(f, "publish-parent-swap");
  const parent = join(base, "parent");
  const moved = join(base, "parent-moved");
  const unrelated = join(base, "unrelated");
  mkdirSync(parent);
  mkdirSync(unrelated);
  let swapped: boolean | undefined;
  const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "reserving") swapped = swapForLink(parent, moved, unrelated);
    },
  });
  assert.notEqual(swapped, undefined);
  assert.deepEqual(readdirSync(unrelated), []);
  if (swapped === true) {
    assert.deepEqual(result, { ok: false, reason: "destination" });
    // POSIX: the reservation landed in the proven (moved) parent, beside the
    // retained checkout. Windows: the native helper refused the changed
    // parent before reserving anything.
    if (process.platform === "win32") assert.equal(existsSync(join(moved, "checkout")), false);
    else assert.deepEqual(readdirSync(join(moved, "checkout")), []);
    const kept = retainedRepository(moved);
    assert.equal(readFileSync(join(kept, "README"), "utf8"), "two\n");
  }
});

test("a target directory swapped after publication is bound to it is never written through", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-bound-swap");
  const destination = join(parent, "checkout");
  const moved = join(parent, "reserved-moved");
  const elsewhere = join(parent, "elsewhere");
  mkdirSync(elsewhere);
  let swapped: boolean | undefined;
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "target-bound" && swapped === undefined) swapped = swapForLink(destination, moved, elsewhere);
    },
  });
  assert.notEqual(swapped, undefined);
  assert.deepEqual(readdirSync(elsewhere), []);
  if (swapped === true) {
    assert.deepEqual(result, { ok: false, reason: "destination" });
    // The queued write landed in the bound (moved) reservation, nowhere else.
    assert.deepEqual(readdirSync(moved), ["README"]);
    const kept = retainedRepository(parent);
    assert.deepEqual(readdirSync(kept), [".git"]);
  }
});

test("a staging directory swapped for a link right after creation is never re-permissioned",
  { skip: process.platform === "win32" && "POSIX modes" }, async () => {
    const f = fixture();
    const parent = scratch(f, "staging-created-swap");
    const unrelated = join(parent, "unrelated");
    mkdirSync(unrelated);
    chmodSync(unrelated, 0o751);
    let swapped = false;
    const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
      onPublishStep: (step) => {
        if (step !== "staging-created" || swapped) return;
        swapped = true;
        const staging = onlyStaging(parent);
        renameSync(staging, join(parent, "moved-staging"));
        symlinkSync(unrelated, staging, "dir");
      },
    });
    assert.ok(swapped);
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assert.equal(statSync(unrelated).mode & 0o7777, 0o751, "the unrelated directory keeps its original mode");
    assert.deepEqual(readdirSync(unrelated), []);
    assert.equal(existsSync(join(parent, "checkout")), false);
  });

test("a published directory swapped for a link right after creation is never re-permissioned",
  { skip: process.platform === "win32" && "POSIX modes" }, async () => {
    const f = fixture();
    const parent = scratch(f, "directory-created-swap");
    const destination = join(parent, "checkout");
    const unrelated = join(parent, "unrelated");
    mkdirSync(unrelated);
    chmodSync(unrelated, 0o751);
    // A staged mode the umask narrows, so the created directory needs its mode applied.
    const previousUmask = process.umask(0o022);
    let swapped = false;
    let result: Awaited<ReturnType<typeof clone>> | undefined;
    try {
      result = await clone(f, destination, request(URL_SCP), {
        onPublishStep: (step) => {
          if (step === "before-git") chmodSync(join(onlyStaging(parent), ".git"), 0o777);
          if (step !== "directory-created" || swapped) return;
          swapped = true;
          renameSync(join(destination, ".git"), join(parent, "moved-git"));
          symlinkSync(unrelated, join(destination, ".git"), "dir");
        },
      });
    } finally {
      process.umask(previousUmask);
    }
    assert.ok(swapped);
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assert.equal(statSync(unrelated).mode & 0o7777, 0o751, "the unrelated directory keeps its original mode");
    assert.deepEqual(readdirSync(unrelated), []);
    const kept = retainedRepository(parent);
    assert.ok(existsSync(join(kept, ".git", "HEAD")));
  });

test("a tracked file removed after staging verification prevents success", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-missing-file");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "reserved") rmSync(join(onlyStaging(parent), "README"));
    },
  });
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.equal(existsSync(join(destination, "README")), false);
  assert.ok(existsSync(join(destination, ".git", "HEAD")));
});

test("a directory replacing a tracked file after staging verification prevents success", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-file-replaced-by-directory");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      // Windows: before the native skeleton is listed, so the substitute is
      // published and only the final checkout verification can catch it.
      if (step !== (process.platform === "win32" ? "before-reserve" : "reserved")) return;
      const tracked = join(onlyStaging(parent), "README");
      rmSync(tracked);
      mkdirSync(tracked);
    },
  });
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.ok(lstatSync(join(destination, "README")).isDirectory(), "leave the failed checkout for inspection");
});

test("a non-UTF-8 target directory swapped for a link after it is bound is never written through",
  { skip: process.platform !== "linux" && "Linux byte-named directories" }, async () => {
    const f = fixture();
    const parent = scratch(f, "publish-bytes-swap");
    const destination = join(parent, "checkout");
    const unrelated = join(parent, "unrelated");
    mkdirSync(unrelated);
    const byteDirectory = Buffer.concat([Buffer.from(destination), Buffer.from("/"), Buffer.from([0x64, 0xfe])]);
    const moved = join(parent, "moved-byte-directory");
    let swapped = false;
    const result = await clone(f, destination, request("git@fixture.invalid:repo/bytes.git"), {
      onPublishStep: (step) => {
        if (step !== "target-bound" || swapped || !existsSync(byteDirectory)) return;
        swapped = true;
        renameSync(byteDirectory, moved);
        symlinkSync(unrelated, byteDirectory, "dir");
      },
    });
    assert.ok(swapped, "the swap happened while the byte-named directory was the bound target");
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assert.deepEqual(readdirSync(unrelated), []);
    // The queued write landed in the bound (moved) directory itself.
    assert.ok(readdirSync(moved).includes("inner"));
  });

test("a staged index removed after verification is caught by verifying the published checkout", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-index");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "before-git") rmSync(join(onlyStaging(parent), ".git", "index"));
    },
  });
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.ok(existsSync(join(destination, ".git", "HEAD")));
  assert.equal(existsSync(join(destination, ".git", "index")), false);
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
});

test("a placed entry replaced under the same name is caught by the final placement check", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-same-name");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== "before-git") return;
      rmSync(join(destination, "README"));
      writeFileSync(join(destination, "README"), "two\n");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
});

test("non-UTF-8 file, directory, and symbolic link names and targets survive byte for byte",
  { skip: process.platform !== "linux" && "Linux byte-preserving file names" }, async () => {
    const f = fixture();
    const destination = join(scratch(f, "bytes"), "checkout");
    const result = await clone(f, destination, request("git@fixture.invalid:repo/bytes.git"));
    assert.ok(result.ok);
    const file = Buffer.from([0x66, 0xff, 0x6f]);
    const directory = Buffer.from([0x64, 0xfe]);
    const at = (...parts: Buffer[]): Buffer =>
      Buffer.concat([Buffer.from(destination), ...parts.flatMap((part) => [Buffer.from("/"), part])]);
    const names = readdirSync(destination, { encoding: "buffer" });
    assert.ok(names.some((name) => name.equals(file)), "the file name keeps its bytes");
    assert.ok(names.some((name) => name.equals(directory)), "the directory name keeps its bytes");
    assert.equal(readFileSync(at(file), "utf8"), "bytes\n");
    assert.ok(readlinkSync(at(Buffer.from("link")), { encoding: "buffer" }).equals(file), "the link target keeps its bytes");
    assert.equal(readFileSync(at(directory, Buffer.from("inner")), "utf8"), "x\n");
    assert.ok(readlinkSync(at(directory, Buffer.from("up")), { encoding: "buffer" }).equals(Buffer.concat([Buffer.from("../"), file])));
    assert.equal(readGit(f, destination, ["status", "--porcelain"]), "");
    assertNoStagedContent(dirname(destination));
  });

test("Windows staging is private and published files inherit the destination's ACL",
  { skip: process.platform !== "win32" && "native Windows ACLs" }, async () => {
    const f = fixture();
    const parent = scratch(f, "acl");
    const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const powershell = join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
    const icacls = join(system32, "icacls.exe");
    const ps = (script: string, target: string): string => execFileSync(powershell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, PI_ACL_TARGET: target }, encoding: "utf8", windowsHide: true });
    // Query Windows directly, independent of the shell's module search path.
    const sids = (target: string): string[] => ps(`
      $ErrorActionPreference = 'Stop'
      $p = $env:PI_ACL_TARGET
      $acl = if ([IO.Directory]::Exists($p)) { [IO.Directory]::GetAccessControl($p) } else { [IO.File]::GetAccessControl($p) }
      foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        [Console]::Out.WriteLine($rule.IdentityReference.Value)
      }`, target)
      .split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    const everyone = "S-1-1-0";
    const users = "S-1-5-32-545";
    // A shared parent: Everyone may read and list everything created below it.
    execFileSync(icacls, [parent, "/grant", `*${everyone}:(OI)(CI)(RX)`], { windowsHide: true });
    assert.ok(sids(parent).includes(everyone));

    // A retained partial checkout in that shared parent is private.
    assert.deepEqual(await clone(f, join(parent, "failed"), request("git@fixture.invalid:repo/bad-checkout.git")),
      { ok: false, reason: "checkout" });
    const kept = retainedRepository(parent);
    assert.equal(sids(kept).includes(everyone), false, "retained staging does not inherit the shared parent");
    // A failed checkout may have stopped before writing any worktree files.
    assert.equal(sids(join(kept, ".git", "HEAD")).includes(everyone), false, "Git metadata stays private");
    if (existsSync(join(kept, "ok"))) {
      assert.equal(sids(join(kept, "ok")).includes(everyone), false, "partial worktree files stay private");
    }

    // A more restrictive existing destination: no Everyone, plus a distinctive
    // inheritable read for Users that only inheritance can carry to new files.
    const destination = join(parent, "restricted");
    mkdirSync(destination);
    const current = ps("[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value", destination).trim();
    execFileSync(icacls, [destination, "/inheritance:r", "/grant:r", `*${current}:(OI)(CI)(F)`, `*${users}:(OI)(CI)(R)`],
      { windowsHide: true });
    const result = await clone(f, destination, request(URL_SCP));
    assert.ok(result.ok);
    for (const published of [join(destination, "README"), join(destination, ".git", "HEAD")]) {
      const entries = sids(published);
      assert.equal(entries.includes(everyone), false, `${published} is not shared`);
      assert.ok(entries.includes(users), `${published} inherits the destination's ACL`);
    }
  });

/** An unrelated directory (mode 0751, one file) to stand in for a replaced entry. */
function unrelatedDirectory(base: string, name = "unrelated"): string {
  const path = join(base, name);
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "keep\n");
  chmodSync(path, 0o751);
  return path;
}

function assertUnrelatedUnchanged(path: string): void {
  if (process.platform !== "win32") {
    assert.equal(statSync(path).mode & 0o7777, 0o751, "the unrelated directory keeps its original mode");
  }
  assert.deepEqual(readdirSync(path), ["keep"], "the unrelated directory is never populated or emptied");
  assert.equal(readFileSync(join(path, "keep"), "utf8"), "keep\n");
}

for (const step of ["probe-start", "clone-start"] as const) {
  test(`staging replaced just before Git starts (${step}) refuses the step and leaves an unrelated directory unchanged`, async () => {
    const f = fixture();
    const parent = scratch(f, `bound-${step}`);
    const unrelated = unrelatedDirectory(f.root, `unrelated-${basename(parent)}`);
    const moved = join(parent, "moved-staging");
    let staging = "";
    const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
      onPublishStep: (current) => {
        if (current !== step || staging !== "") return;
        staging = onlyStaging(parent);
        renameSync(staging, moved);
        renameSync(unrelated, staging);
      },
    });
    assert.notEqual(staging, "");
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assertUnrelatedUnchanged(staging);
    assert.deepEqual(readdirSync(moved), [], "Git never started");
    assert.equal(existsSync(join(parent, "checkout")), false);
  });
}

for (const variant of ["link", "directory"] as const) {
  test(`a parent replaced just before staging is created (${variant}) gets no staging and leaves the replacement unchanged`, async () => {
    const f = fixture();
    const base = scratch(f, `parent-before-staging-${variant}`);
    const parent = join(base, "parent");
    const moved = join(base, "parent-moved");
    mkdirSync(parent);
    const unrelated = unrelatedDirectory(base);
    let swapped = false;
    const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
      onPublishStep: (step) => {
        if (step !== "before-staging" || swapped) return;
        swapped = true;
        renameSync(parent, moved);
        if (variant === "link") symlinkSync(unrelated, parent, process.platform === "win32" ? "junction" : "dir");
        else renameSync(unrelated, parent);
      },
    });
    assert.ok(swapped);
    assert.deepEqual(result, { ok: false, reason: "destination" });
    // Staging is created only in the approved parent object, which is still
    // empty: nothing was created in, or through, the replacement.
    assertUnrelatedUnchanged(variant === "link" ? unrelated : parent);
    assert.deepEqual(readdirSync(moved), []);
  });

  test(`staging replaced before reservation (${variant}) is never enumerated or published from`, async () => {
    const f = fixture();
    const parent = scratch(f, `staging-before-reserve-${variant}`);
    const destination = join(parent, "checkout");
    const unrelated = unrelatedDirectory(f.root, `unrelated-${basename(parent)}`);
    const moved = join(parent, "moved-staging");
    let staging = "";
    const result = await clone(f, destination, request(URL_SCP), {
      onPublishStep: (step) => {
        if (step !== "before-reserve" || staging !== "") return;
        staging = onlyStaging(parent);
        renameSync(staging, moved);
        if (variant === "link") symlinkSync(unrelated, staging, process.platform === "win32" ? "junction" : "dir");
        else renameSync(unrelated, staging);
      },
    });
    assert.notEqual(staging, "");
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assertUnrelatedUnchanged(variant === "link" ? unrelated : staging);
    // Windows pins staging before reserving anything; POSIX refuses the
    // replaced staging after reserving, leaving the empty reservation.
    if (process.platform === "win32") assert.equal(existsSync(destination), false);
    else assert.deepEqual(readdirSync(destination), []);
    assert.equal(readFileSync(join(moved, "README"), "utf8"), "two\n");
    assert.ok(lstatSync(join(moved, ".git")).isDirectory());
  });
}

for (const phase of ["staging", "published"] as const) {
  test(`a repository substituted during ${phase} verification and restored afterwards never yields a checkout`, async () => {
    const f = fixture();
    const parent = scratch(f, `verify-substitute-${phase}`);
    const destination = join(parent, "checkout");
    const moved = join(parent, "verified-moved");
    const substitute = join(parent, "substitute");
    let published = false;
    let commands = 0;
    let target = "";
    const result = await clone(f, destination, request(URL_SCP), {
      onPublishStep: (step) => {
        if (step === "published") published = true;
        if (step !== "verify-command" || published !== (phase === "published")) return;
        commands += 1;
        // After the path-identity checks of the first two commands
        // (`--show-toplevel`, `--absolute-git-dir`): a substitute answering a
        // later command would otherwise go unnoticed.
        if (commands === 3) {
          // A different (here: identical-looking) disposable repository answers
          // the command at the checkout's path...
          target = phase === "published" ? destination : onlyStaging(parent);
          cpSync(target, substitute, { recursive: true, verbatimSymlinks: true });
          renameSync(target, moved);
          renameSync(substitute, target);
        } else if (commands === 4) {
          // ...and the original is restored before anything else looks.
          renameSync(target, substitute);
          renameSync(moved, target);
        }
      },
    });
    assert.ok(commands >= 3);
    assert.deepEqual(result, { ok: false, reason: "destination" });
    assert.equal(readFileSync(join(commands >= 4 ? target : moved, "README"), "utf8"), "two\n", "the verified checkout is intact");
  });
}

test("a staged .git swapped out and back while a verification command runs never yields a checkout",
  { skip: process.platform === "win32" && "POSIX launcher detection (Windows pins .git)" }, async () => {
    const f = fixture();
    const parent = scratch(f, "verify-git-inflight");
    const swap = join(f.root, `swap-${basename(parent)}`);
    mkdirSync(swap);
    const realGit = resolveTrustedGitExecutable(cloneEnv(f));
    assert.ok(realGit !== undefined);
    // While the first `symbolic-ref` runs, a copy answers at `.git`, and the
    // verified `.git` is back (same inode) before the launcher sees Git exit.
    const wrapper = join(swap, "git");
    writeFileSync(wrapper, [
      "#!/bin/sh",
      `case " $* " in *" symbolic-ref "*) if [ -d .git ] && [ ! -e '${swap}/done' ]; then`,
      `  : > '${swap}/done'; cp -R .git '${swap}/copy' && mv .git '${swap}/orig' && mv '${swap}/copy' .git || exit 99`,
      `  '${realGit}' "$@"; status=$?`,
      `  mv .git '${swap}/copy' && mv '${swap}/orig' .git || exit 99`,
      "  exit $status",
      "fi ;; esac",
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);
    const result = await clone(f, join(parent, "checkout"), request(URL_SCP), { gitExecutable: wrapper });
    assert.ok(existsSync(join(swap, "done")), "the swap ran during verification");
    assert.deepEqual(result, { ok: false, reason: "destination" });
    const kept = retainedRepository(parent);
    assert.equal(readFileSync(join(kept, "README"), "utf8"), "two\n");
  });

test("POSIX verification runs no command until the root's namespace snapshot is older than a coarse timestamp tick",
  { skip: process.platform === "win32" && "POSIX launcher detection (Windows pins .git)" }, async () => {
    const f = fixture();
    const parent = scratch(f, "verify-namespace-age");
    const probe = join(f.root, `age-${basename(parent)}`);
    mkdirSync(probe);
    const log = join(probe, "ages");
    const realGit = resolveTrustedGitExecutable(cloneEnv(f));
    assert.ok(realGit !== undefined);
    // At the first command of each verification pass, record how old the
    // root's newest timestamp is: a swap-and-restore can only share the
    // snapshot's tick if the snapshot is younger than one tick (2 s at most).
    const wrapper = join(probe, "git");
    writeFileSync(wrapper, [
      "#!/bin/sh",
      `case " $* " in *" --show-toplevel "*) '${process.execPath}' -e 'const fs = require("fs"); const s = fs.statSync("."); ` +
        `fs.appendFileSync(process.argv[1], String(Date.now() - Math.max(s.mtimeMs, s.ctimeMs)) + "\\n")' '${log}' ;; esac`,
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n"));
    chmodSync(wrapper, 0o755);
    const result = await clone(f, join(parent, "checkout"), request(URL_SCP), { gitExecutable: wrapper });
    assert.equal(result.ok, true);
    const ages = readFileSync(log, "utf8").trim().split("\n").map(Number);
    assert.equal(ages.length, 2, "one staging and one published verification pass");
    for (const age of ages) assert.ok(age >= 2_000, `the root's namespace snapshot was ${age} ms old`);
  });

test("a published repository whose core.worktree points elsewhere is a failed checkout", async () => {
  const f = fixture();
  const parent = scratch(f, "verify-core-worktree");
  const destination = join(parent, "checkout");
  const elsewhere = join(parent, "elsewhere");
  mkdirSync(elsewhere);
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step === "published") readGit(f, destination, ["config", "core.worktree", elsewhere]);
    },
  });
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n", "the published checkout is left alone");
});

test("an unborn repository with no refs but an indexed file is not an empty repository", async () => {
  const f = fixture();
  const parent = scratch(f, "unborn-indexed");
  let staged = false;
  const result = await clone(f, join(parent, "checkout"), request("git@fixture.invalid:repo/empty.git"), {
    onPublishStep: (step) => {
      if (step !== "verify-command" || staged) return;
      staged = true;
      const staging = onlyStaging(parent);
      writeFileSync(join(staging, "staged"), "staged\n");
      readGit(f, staging, ["add", "staged"]);
    },
  });
  assert.ok(staged);
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.equal(existsSync(join(parent, "checkout")), false);
});

test("a verified checkout loses launch eligibility when Git metadata changes", async () => {
  const f = fixture();
  const destination = join(scratch(f, "metadata"), "checkout");
  const result = await clone(f, destination, request(URL_SCP));
  assert.ok(result.ok && result.stillCurrent());
  const index = join(destination, ".git", "index");
  rmSync(index);
  assert.equal(result.stillCurrent(), false, "a missing index invalidates the pre-spawn check");
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
});

test("a verified checkout loses launch eligibility when its loose branch disappears", async () => {
  const f = fixture();
  const destination = join(scratch(f, "loose-ref"), "checkout");
  const result = await clone(f, destination, request(URL_SCP));
  assert.ok(result.ok && result.stillCurrent());
  const head = join(destination, ".git", "HEAD");
  assert.equal(readFileSync(head, "utf8").trim(), "ref: refs/heads/main");
  rmSync(join(destination, ".git", "refs", "heads", "main"));
  assert.equal(result.stillCurrent(), false);
  assert.equal(readFileSync(head, "utf8").trim(), "ref: refs/heads/main");
});

test("a verified checkout loses launch eligibility when a reftable branch changes", async (t) => {
  const f = fixture();
  const parent = scratch(f, "reftable");
  const env = cloneEnv(f, { GIT_DEFAULT_REF_FORMAT: "reftable" });
  const probe = join(parent, "probe");
  git(env, parent, ["init", "-q", probe]);
  if (!existsSync(join(probe, ".git", "reftable", "tables.list"))) {
    t.skip("Git does not support selecting reftable via GIT_DEFAULT_REF_FORMAT");
    return;
  }
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), { env });
  assert.ok(result.ok && result.stillCurrent());
  assert.ok(existsSync(join(destination, ".git", "reftable", "tables.list")));
  git(env, destination, ["update-ref", "-d", "refs/heads/main"]);
  assert.equal(result.stillCurrent(), false);
});

test("an optional cleanup that outlasts the budget before final verification never becomes a late success", async () => {
  const f = fixture();
  const parent = scratch(f, "slow-cleanup");
  const destination = join(parent, "checkout");
  // Allow the first verification and publication to finish before the delay.
  const budgetMs = process.platform === "win32" ? 90_000 : 15_000;
  const started = performance.now();
  let reached = false;
  const result = await clone(f, destination, request(URL_SCP), {
    budgetMs,
    onPublishStep: (step) => {
      if (step !== "before-cleanup") return;
      reached = true;
      // Outlast the remaining budget synchronously, as a slow cleanup would.
      const remaining = started + budgetMs + 500 - performance.now();
      if (remaining > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, remaining);
    },
  });
  assert.ok(reached, "the published checkout reached cleanup");
  assert.deepEqual(result, { ok: false, reason: "timeout" });
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n", "the published checkout is left alone");
});

/** `path` through this Windows host's local administrative share, when it is reachable. */
function localAdminShare(path: string): string | undefined {
  if (process.platform !== "win32" || !/^[A-Za-z]:\\/u.test(path)) return undefined;
  const unc = `\\\\localhost\\${path[0]}$\\${path.slice(3)}`;
  return existsSync(unc) ? unc : undefined;
}

test("Windows: an ordinary UNC share path clones as before, and a replaced UNC parent is refused",
  { skip: process.platform !== "win32" && "Windows UNC share" }, async (t) => {
    const f = fixture();
    const local = scratch(f, "unc-share");
    const share = localAdminShare(local);
    if (share === undefined) {
      t.skip("this host exposes no local administrative share");
      return;
    }
    const result = await clone(f, join(share, "checkout"), request(URL_SCP));
    assert.equal(result.ok, true);
    assert.ok(result.ok);
    assert.equal(readFileSync(join(result.workspace, "README"), "utf8"), "two\n");
    assert.ok(existsSync(join(local, "checkout", ".git", "HEAD")));
    assert.equal(result.stillCurrent(), true);
    assertNoStagedContent(local);

    const parent = join(share, "parent");
    const moved = join(share, "parent-moved");
    mkdirSync(parent);
    // Use the same UNC volume for both sides of the rename.
    const unrelated = unrelatedDirectory(share);
    let swapped = false;
    const refused = await clone(f, join(parent, "checkout"), request(URL_SCP), {
      onPublishStep: (step) => {
        if (step !== "before-staging" || swapped) return;
        renameSync(parent, moved);
        renameSync(unrelated, parent);
        swapped = true;
      },
    });
    assert.ok(swapped);
    assert.deepEqual(refused, { ok: false, reason: "destination" });
    assertUnrelatedUnchanged(parent);
    assert.deepEqual(readdirSync(moved), []);
  });

test("staging replaced after Git started keeps every Git write in the proven staging directory",
  { skip: process.platform === "win32" && "POSIX launcher binding" }, async () => {
    const f = fixture();
    const parent = scratch(f, "bound-running");
    const unrelated = unrelatedDirectory(f.root, `unrelated-${basename(parent)}`);
    const moved = join(parent, "moved-staging");
    const preload = join(f.root, `swap-preload-${basename(parent)}.cjs`);
    // Preloaded into Node acting as "Git": once the clone itself is running,
    // it renames its (bound) working directory away and puts an unrelated
    // directory at that name, then lets real Git clone into ".".
    writeFileSync(preload, String.raw`"use strict";
if (process.env.FAKE_GIT_ACTIVE === "1") {
  const { spawnSync } = require("node:child_process");
  const { renameSync } = require("node:fs");
  const { basename } = require("node:path");
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.FAKE_GIT_ACTIVE;
  const args = [basename(process.argv[1] || ""), ...process.argv.slice(2)];
  if (args[0] === "clone") {
    const here = process.cwd();
    renameSync(here, process.env.FAKE_MOVED);
    renameSync(process.env.FAKE_UNRELATED, here);
  }
  const result = spawnSync(process.env.REAL_GIT, args, { stdio: "inherit", env });
  process.exit(result.status === null ? 255 : result.status);
}
`);
    const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
      env: cloneEnv(f, {
        NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
        FAKE_GIT_ACTIVE: "1",
        FAKE_MOVED: moved,
        FAKE_UNRELATED: unrelated,
        REAL_GIT: resolveTrustedGitExecutable(f.baseEnv),
      }),
      gitExecutable: process.execPath,
    });
    assert.deepEqual(result, { ok: false, reason: "destination" });
    const staging = onlyStaging(parent);
    assertUnrelatedUnchanged(staging);
    // Git wrote only into this request's own (moved) staging directory.
    assert.equal(readFileSync(join(moved, "README"), "utf8"), "two\n");
    assert.ok(existsSync(join(moved, ".git", "HEAD")));
    assert.equal(existsSync(join(parent, "checkout")), false);
  });

/** An unrelated EMPTY private directory, born well before the clone starts. */
async function emptyPrivateDirectory(base: string, name: string): Promise<string> {
  const path = join(base, name);
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  return path;
}

function assertEmptyPrivateUnchanged(path: string): void {
  assert.deepEqual(readdirSync(path), [], "the substitute is never populated");
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o7777, 0o700, "the substitute is never re-permissioned");
}

for (const step of ["staging-created", "destination-created", "directory-created"] as const) {
  test(`an empty private directory substituted at a new name before it is first observed (${step}) is never adopted, re-permissioned, or populated`,
    async () => {
      const f = fixture();
      const parent = scratch(f, step);
      const destination = join(parent, "checkout");
      const substitute = await emptyPrivateDirectory(f.root, `substitute-${basename(parent)}`);
      let replaced = "";
      const result = await clone(f, destination, request(URL_SCP), {
        onPublishStep: (current) => {
          if (current !== step || replaced !== "") return;
          replaced = step === "staging-created" ? onlyStaging(parent)
            : step === "destination-created" ? destination : join(destination, ".git");
          renameSync(replaced, join(parent, "moved-new-directory"));
          renameSync(substitute, replaced);
        },
      });
      assert.notEqual(replaced, "");
      assert.deepEqual(result, { ok: false, reason: "destination" });
      assertEmptyPrivateUnchanged(replaced);
      if (step !== "staging-created") {
        // The verified checkout stays in staging; nothing was placed through the substitute.
        const kept = retainedRepository(parent);
        assert.ok(existsSync(join(kept, ".git", "HEAD")));
      }
    });
}

test("empty staging is never removed by pathname: a substitute and the moved staging directory both survive", async () => {
  const f = fixture();
  const parent = scratch(f, "empty-staging");
  const destination = join(parent, "checkout");
  const moved = join(parent, "moved-staging");
  const substitute = await emptyPrivateDirectory(f.root, `substitute-${basename(parent)}`);
  let staging = "";
  const result = await clone(f, destination, request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== "published" || staging !== "") return;
      staging = onlyStaging(parent);
      assert.deepEqual(readdirSync(staging), [], "staging is empty after a complete publication");
      renameSync(staging, moved);
      renameSync(substitute, staging);
    },
  });
  assert.ok(result.ok);
  assertEmptyPrivateUnchanged(staging);
  assert.deepEqual(readdirSync(moved), []);
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");

  // Without interference an empty staging directory stays on POSIX (no
  // identity-bound removal exists) and is removed by handle on Windows.
  const plain = scratch(f, "empty-staging-plain");
  assert.ok((await clone(f, join(plain, "checkout"), request(URL_SCP))).ok);
  const left = checkedStagings(plain);
  assert.equal(left.length, process.platform === "win32" ? 0 : 1);
  for (const name of left) assert.deepEqual(readdirSync(join(plain, name)), []);
});

test("Windows: a running Git's staging path and its parent cannot be renamed",
  { skip: process.platform !== "win32" && "Windows wrapper pinning" }, async () => {
    const f = fixture();
    const parent = scratch(f, "pinned");
    const destination = join(parent, "checkout");
    // Hold the transport open while the real Git process is inside the job.
    const { pending, open } = await gatedClone(f, "pinned", destination);
    let result;
    try {
      for (const path of [onlyStaging(parent), parent]) {
        assert.throws(() => renameSync(path, path + "-moved"), { code: /^(?:EPERM|EACCES|EBUSY)$/u });
      }
    } finally {
      open();
      result = await pending;
    }
    assert.ok(result.ok);
    assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  });

test("a policy probe that fails keeps its metadata in the retained staging directory", async () => {
  const f = fixture();
  const parent = scratch(f, "probe-failed");
  const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
    env: cloneEnv(f, { GIT_PROTOCOL_FROM_USER: "not-a-boolean" }),
  });
  assert.deepEqual(result, { ok: false, reason: "git" });
  const [staged] = retainedStagings(parent);
  assert.ok(staged !== undefined, "the probe's staging directory is retained");
  assert.deepEqual(readdirSync(join(parent, staged)), [".git"]);
  assert.ok(existsSync(join(parent, staged, ".git", "config")));
  assert.equal(existsSync(join(parent, "checkout")), false);
});

test("probe retirement removes only its own names: linked and hard-linked content elsewhere survives",
  { skip: process.platform === "win32" && "POSIX links" }, async () => {
    const f = fixture();
    const parent = scratch(f, "probe-links");
    const destination = join(parent, "checkout");
    const unrelated = unrelatedDirectory(f.root, `unrelated-${basename(parent)}`);
    const theirs = join(f.root, `theirs-${basename(parent)}`);
    writeFileSync(theirs, "theirs\n");
    let planted = false;
    const result = await clone(f, destination, request(URL_SCP), {
      onPublishStep: (step) => {
        if (step !== "probe-bound" || planted) return;
        planted = true;
        const probe = join(onlyStaging(parent), ".git");
        symlinkSync(unrelated, join(probe, "escape"), "dir");
        linkSync(theirs, join(probe, "hard"));
      },
    });
    assert.ok(planted);
    assert.ok(result.ok);
    assertUnrelatedUnchanged(unrelated);
    assert.equal(readFileSync(theirs, "utf8"), "theirs\n");
    assert.equal(statSync(theirs).nlink, 1, "only the probe's own name was removed");
    assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  });

test("a probe .git replaced before retirement is never removed", async () => {
  const f = fixture();
  const parent = scratch(f, "probe-replaced");
  const unrelated = unrelatedDirectory(f.root, `unrelated-${basename(parent)}`);
  const movedProbe = join(f.root, `moved-probe-${basename(parent)}`);
  let probe = "";
  const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
    onPublishStep: (step) => {
      if (step !== "probe-bound" || probe !== "") return;
      probe = join(onlyStaging(parent), ".git");
      renameSync(probe, movedProbe);
      renameSync(unrelated, probe);
    },
  });
  assert.notEqual(probe, "");
  assert.deepEqual(result, { ok: false, reason: "destination" });
  if (process.platform !== "win32") assertUnrelatedUnchanged(probe);
  else assert.deepEqual(readdirSync(probe), ["keep"]);
  assert.ok(existsSync(join(movedProbe, "config")), "the moved probe is left alone too");
  assert.equal(existsSync(join(parent, "checkout")), false);
});

test("an ordinary accessible path under a shared parent clones as before",
  { skip: process.platform === "win32" && "POSIX modes" }, async () => {
    const f = fixture();
    const base = scratch(f, "shared");
    // Shared project storage: world-writable, and group-writable set-group-ID.
    const open = join(base, "open");
    const team = join(base, "team");
    mkdirSync(open);
    mkdirSync(team);
    chmodSync(open, 0o777);
    chmodSync(team, 0o2775);
    const created = await clone(f, join(open, "checkout"), request(URL_SCP));
    assert.ok(created.ok);
    assert.equal(readFileSync(join(open, "checkout", "README"), "utf8"), "two\n");
    const nested = await clone(f, join(team, "nested", "checkout"), request(URL_SCP));
    assert.ok(nested.ok);
    assert.equal(readFileSync(join(team, "nested", "checkout", "README"), "utf8"), "two\n");
    // Filesystems differ on propagation of the set-group-ID bit. Compare
    // with an ordinary sibling made with the same initial mode as the owner.
    const sibling = join(team, "nested", "sibling");
    mkdirSync(sibling, { mode: 0o700 });
    const inherited = statSync(sibling);
    const checkout = statSync(join(team, "nested", "checkout"));
    assert.equal(checkout.gid, inherited.gid);
    assert.equal(checkout.mode & 0o2000, inherited.mode & 0o2000, "preserve the inherited set-group-ID bit");
    const existing = join(open, "existing");
    mkdirSync(existing);
    chmodSync(existing, 0o777);
    const filled = await clone(f, existing, request(URL_SCP));
    assert.ok(filled.ok);
    assert.equal(statSync(existing).mode & 0o7777, 0o777, "an existing empty destination keeps its mode");
    const ordinary = (path: string): string[] => readdirSync(path).filter((name) => !STAGING_NAME.test(name)).sort();
    assert.deepEqual(ordinary(open), ["checkout", "existing"]);
    assert.deepEqual(ordinary(team), ["nested"]);
    assertNoStagedContent(open);
    assertNoStagedContent(team);
  });

test("a controlled failure placing .git retains the repository and never claims a checkout", async () => {
  const f = fixture();
  const parent = scratch(f, "publish-fail");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP), { failPublishEntry: ".git" });
  assert.deepEqual(result, { ok: false, reason: "destination" });
  assertNoPublishedRepository(destination);
  const kept = retainedRepository(parent);
  assert.deepEqual(readdirSync(kept), [".git"]);
});

for (const leader of ["blocks", "exits"] as const) {
  test(`a child whose pipe never closes is released at the deadline without holding the owner (leader ${leader})`,
  { skip: process.platform === "win32" && "POSIX own-session descendant" }, async (t) => {
    const f = fixture();
    const base = scratch(f, `unclosed-${leader}`);
    const pidFile = join(base, "grandchild-pids");
    const fakeGitSource = join(base, "fake-git.cjs");
    writeFileSync(fakeGitSource, String.raw`"use strict";
const { spawn, spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
// Everything but the captured verification command is real (offline) Git.
if (args[0] !== "rev-parse" || args[1] !== "--show-toplevel") {
  const result = spawnSync(process.env.REAL_GIT, args, { stdio: "inherit" });
  process.exit(result.status === null ? 255 : result.status);
}
// A descendant in its own session inherits our CAPTURED stdout pipe: neither
// the group signal nor the sweep reaches it, so the pipe never closes.
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {
  detached: true, stdio: ["ignore", "inherit", "ignore"],
});
appendFileSync(process.env.FAKE_GIT_PIDS, grandchild.pid + "\n");
// "exits": the leader is gone long before the deadline; only the pipe remains.
if (process.env.FAKE_LEADER === "exits") process.exit(0);
process.on("SIGTERM", () => {});
setInterval(() => {}, 1 << 30);
`);
    const fakeGit = join(base, "fake-git");
    writeFileSync(fakeGit, `#!/bin/sh
exec "${process.execPath}" "${fakeGitSource}" "$@"
`);
    chmodSync(fakeGit, 0o755);
    t.after(() => {
      for (const pid of readPids(pidFile)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    });
    const modulePath = join(__dirname, "..", "src", "session-host", "workspace-clone.js");
    const processModulePath = join(__dirname, "..", "src", "adapters", "process.js");
    const destination = join(base, "checkout");
    const script = `
      const m = require(${JSON.stringify(modulePath)});
      const started = Date.now();
      const { terminateProcessTree } = require(${JSON.stringify(processModulePath)});
      const terminations = [];
      // Records every tree termination, then performs it for real.
      const terminateTree = (child, signal) => { terminations.push(signal); return terminateProcessTree(child, signal); };
      m.prepareWorkspaceCloneWithOptions(${JSON.stringify(destination)}, { clone: { url: ${JSON.stringify(URL_SCP)} } },
        new AbortController().signal, { env: JSON.parse(process.env.CLONE_ENV), gitExecutable: ${JSON.stringify(fakeGit)},
          budgetMs: 4_000, terminationGraceMs: 200, terminateTree })
        .then((result) => process.stdout.write(JSON.stringify({ result, elapsed: Date.now() - started,
          live: m.workspaceCloneLiveChildCount(), terminations })));
      // No process.exit: the owner must be able to exit on its own.
    `;
    const owner = spawn(process.execPath, ["-e", script], {
      env: { ...process.env, CLONE_ENV: JSON.stringify(cloneEnv(f, {
        FAKE_GIT_PIDS: pidFile, REAL_GIT: resolveTrustedGitExecutable(f.baseEnv), FAKE_LEADER: leader,
      })) },
      stdio: ["ignore", "pipe", "ignore"],
    });
    ownedProcesses.add(owner);
    t.after(() => {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    });
    let output = "";
    owner.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const code = await new Promise<number | null | "deadline">((resolveExit) => {
      const deadline = setTimeout(() => resolveExit("deadline"), 15_000);
      owner.once("exit", (exitCode) => {
        clearTimeout(deadline);
        resolveExit(exitCode);
      });
    });
    assert.equal(code, 0, "the owner exited on its own although a descendant still holds the pipe");
    const report = JSON.parse(output) as { result: unknown; elapsed: number; live: number; terminations: string[] };
    assert.deepEqual(report.result, { ok: false, reason: "timeout" });
    assert.ok(report.elapsed < 9_000, `bounded settle (${report.elapsed} ms)`);
    assert.equal(report.live, 0, "the killed leader's exit was still observed and tracked");
    const pids = readPids(pidFile);
    assert.equal(pids.length, 1);
    assert.ok(isAlive(pids[0]), "the own-session descendant really held the pipe open");
    assert.equal(existsSync(destination), false);
    // The clone itself completed; its verified-but-unpublished checkout is retained.
    retainedRepository(base);
    if (leader === "exits") {
      // The exited leader's PID (and group ID) may be reused: never signalled again.
      assert.deepEqual(report.terminations, [], "no tree termination after the leader's exit");
    } else {
      assert.ok(report.terminations.length > 0, "a live leader is terminated");
    }
  });
}

test("a linked parent is allowed; the canonical root resolves through it", async () => {
  const f = fixture();
  const base = scratch(f, "linked-parent");
  const real = join(base, "real");
  mkdirSync(real);
  const alias = join(base, "alias");
  symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  const result = await clone(f, join(alias, "checkout"), request(URL_SCP));
  assert.ok(result.ok);
  assert.equal(result.workspace, join(realpathSync(real), "checkout"));
});

test("a concurrent clone into the same destination is refused", async () => {
  const f = fixture();
  const destination = join(scratch(f, "concurrent"), "checkout");
  const first = clone(f, destination, request(URL_SCP));
  const second = clone(f, destination, request(URL_SCP));
  assert.deepEqual(await second, { ok: false, reason: "destination" });
  assert.ok((await first).ok);
});

test("Git missing from the launch path reports `git`", async () => {
  const f = fixture();
  const parent = scratch(f, "nogit");
  const result = await clone(f, join(parent, "checkout"), request(URL_SCP), { gitExecutable: join(f.root, "no-such-git") });
  assert.deepEqual(result, { ok: false, reason: "git" });
  assert.deepEqual(readdirSync(parent), checkedStagings(parent));
  assertNoStagedContent(parent);
  const noPath = await clone(f, join(parent, "checkout"), request(URL_SCP), { env: { ...cloneEnv(f), PATH: "relative-only" } });
  assert.deepEqual(noPath, { ok: false, reason: "git" });
});

test("Git is resolved only from absolute PATH entries, never from a working directory", (t) => {
  const f = fixture();
  const base = scratch(f, "resolve");
  const bin = join(base, "bin");
  mkdirSync(bin);
  const name = process.platform === "win32" ? "git.exe" : "git";
  writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, name), 0o755);
  assert.equal(resolveTrustedGitExecutable({ PATH: "." }), undefined);
  assert.equal(resolveTrustedGitExecutable({ PATH: "" }), undefined);
  assert.equal(resolveTrustedGitExecutable({ PATH: `.${delimiter}relative${delimiter}${bin}` }), join(bin, name));
  assert.equal(resolveTrustedGitExecutable({ Path: "\\rooted;C:relative" }, "win32"), undefined);
  if (process.platform === "win32") t.diagnostic("POSIX executable-bit checks are not applicable");
});

test("checkout contents can never select the Git executable", { skip: process.platform === "win32" && "POSIX trap" }, async () => {
  const f = fixture();
  const base = scratch(f, "trap");
  const marker = join(base, "marker");
  const destination = join(base, "checkout");
  const env = cloneEnv(f, { PATH: `.${delimiter}${process.env.PATH ?? ""}`, TRAP_MARKER: marker });
  const result = await clone(f, destination, request("git@fixture.invalid:repo/trap.git"), { env });
  assert.ok(result.ok);
  assert.ok(existsSync(join(destination, "git")));
  assert.equal(existsSync(marker), false, "the checkout's `git` never ran");
});

test("an already aborted request is `cancelled` before anything is created", async () => {
  const f = fixture();
  const destination = join(scratch(f, "pre-abort"), "a", "checkout");
  const controller = new AbortController();
  controller.abort();
  const result = await clone(f, destination, request(URL_SCP), {}, controller.signal);
  assert.deepEqual(result, { ok: false, reason: "cancelled" });
  assert.equal(existsSync(dirname(destination)), false);
});

test("a request that is not a valid clone shape is refused before the filesystem is touched", async () => {
  const f = fixture();
  const destination = join(scratch(f, "invalid"), "checkout");
  for (const bad of [
    { clone: { url: join(f.repos, "full.git") } },
    { clone: { url: "file:///tmp/x.git" } },
    { clone: { url: URL_SCP, branch: "--upload-pack=touch" } },
    { clone: { url: URL_SCP }, extra: true },
  ]) {
    const result = await prepareWorkspaceClone(destination, bad as unknown as WorkspaceClone, new AbortController().signal);
    assert.deepEqual(result, { ok: false, reason: "git" });
    assert.equal(existsSync(destination), false);
  }
});

async function hangingClone(f: Fixture, label: string, options: WorkspaceCloneTestOptions, signal: AbortSignal) {
  const pidFile = join(f.root, `${label}-pids`);
  const parent = scratch(f, label);
  const pending = prepareWorkspaceCloneWithOptions(join(parent, "checkout"), request(URL_SCP), signal, {
    env: cloneEnv(f, { FAKE_SSH_MODE: "hang", FAKE_SSH_PIDS: pidFile }),
    terminationGraceMs: 2_000,
    ...options,
  });
  return { pending, pidFile, parent };
}

for (const failing of [false, true]) {
  test(`cancellation terminates the Git process tree, descendants included${failing ? ", even when the tree-kill helper fails" : ""}`, async () => {
  const f = fixture();
  const controller = new AbortController();
  const options: WorkspaceCloneTestOptions = failing ? { terminateTree: () => "forced helper failure" } : {};
  const { pending, pidFile, parent } = await hangingClone(f, failing ? "cancel-helper" : "cancel", options, controller.signal);
  await waitFor(() => readPids(pidFile).length === 2, 20_000, "the hanging transport");
  const pids = readPids(pidFile);
  assert.ok(pids.every(isAlive));
  controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: "cancelled" });
  await waitFor(() => !pids.some(isAlive), 10_000, "transport processes to exit");
  assert.equal(workspaceCloneLiveChildCount(), 0);
  // Nothing is published; only non-empty partial staging may remain.
  assert.deepEqual(readdirSync(parent), checkedStagings(parent));
  });
}

test("the Git budget times out and terminates the process tree", async () => {
  const f = fixture();
  const { pending, pidFile, parent } = await hangingClone(f, "timeout", { budgetMs: 1_500 }, new AbortController().signal);
  assert.deepEqual(await pending, { ok: false, reason: "timeout" });
  const pids = readPids(pidFile);
  assert.equal(pids.length, 2, "the transport started before the budget expired");
  await waitFor(() => !pids.some(isAlive), 10_000, "transport processes to exit");
  assert.equal(workspaceCloneLiveChildCount(), 0);
  // Nothing is published; only non-empty partial staging may remain.
  assert.deepEqual(readdirSync(parent), checkedStagings(parent));
});

test("a descendant that outlives the Git root is still cleaned up", async () => {
  const f = fixture();
  const pidFile = join(f.root, "orphan-pids");
  const parent = scratch(f, "orphan");
  const result = await clone(f, join(parent, "checkout"), request(URL_SCP), {
    env: cloneEnv(f, { FAKE_SSH_MODE: "orphan", FAKE_SSH_PIDS: pidFile }),
  });
  assert.deepEqual(result, { ok: false, reason: "git" });
  const pids = readPids(pidFile);
  assert.equal(pids.length, 2);
  await waitFor(() => !pids.some(isAlive), 10_000, "the orphaned descendant to exit");
  assert.deepEqual(readdirSync(parent), checkedStagings(parent));
});

test("a captured Git invocation's descendants die with it even when the tree-kill helper fails", async (t) => {
  const f = fixture();
  const base = scratch(f, "captured-tree");
  const pidFile = join(base, "pids");
  const preload = join(base, "fake-git-preload.cjs");
  // Preloaded into Node acting as "Git": delegates to real (offline) Git,
  // except the captured `rev-parse --show-toplevel`, which starts a
  // descendant holding the captured stdout and then blocks.
  writeFileSync(preload, String.raw`"use strict";
if (process.env.FAKE_GIT_ACTIVE === "1") {
  const { spawn, spawnSync } = require("node:child_process");
  const { appendFileSync } = require("node:fs");
  const { basename } = require("node:path");
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.FAKE_GIT_ACTIVE;
  const args = [basename(process.argv[1] || ""), ...process.argv.slice(2)];
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
    const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"],
      { stdio: ["ignore", "inherit", "ignore"], env, windowsHide: true });
    appendFileSync(process.env.FAKE_GIT_PIDS, process.pid + "\n" + descendant.pid + "\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  const result = spawnSync(process.env.REAL_GIT, args, { stdio: "inherit", env });
  process.exit(result.status === null ? 255 : result.status);
}
`);
  t.after(() => {
    for (const pid of readPids(pidFile)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const controller = new AbortController();
  const parent = join(base, "parent");
  mkdirSync(parent);
  const pending = prepareWorkspaceCloneWithOptions(join(parent, "checkout"), request(URL_SCP), controller.signal, {
    env: cloneEnv(f, {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      FAKE_GIT_ACTIVE: "1",
      FAKE_GIT_PIDS: pidFile,
      REAL_GIT: resolveTrustedGitExecutable(f.baseEnv),
    }),
    gitExecutable: process.execPath,
    terminationGraceMs: 2_000,
    terminateTree: () => "forced helper failure",
  });
  await waitFor(() => readPids(pidFile).length === 2, 60_000, "the captured verification and its descendant");
  const pids = readPids(pidFile);
  assert.ok(pids.every(isAlive));
  controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: "cancelled" });
  await waitFor(() => !pids.some(isAlive), 10_000, "the captured invocation and its descendant to exit");
  assert.equal(workspaceCloneLiveChildCount(), 0);
  retainedRepository(parent);
});

test("a captured Git call that exits naturally while a descendant keeps its stdout settles promptly and the descendant dies", async (t) => {
  const f = fixture();
  const base = scratch(f, "captured-retained");
  const pidFile = join(base, "pids");
  const preload = join(base, "fake-git-preload.cjs");
  // Preloaded into Node acting as "Git": delegates to real (offline) Git,
  // except the captured `rev-parse --show-toplevel`, which leaves a
  // descendant holding its captured stdout and then exits on its own.
  writeFileSync(preload, String.raw`"use strict";
if (process.env.FAKE_GIT_ACTIVE === "1") {
  const { spawn, spawnSync } = require("node:child_process");
  const { appendFileSync } = require("node:fs");
  const { basename } = require("node:path");
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.FAKE_GIT_ACTIVE;
  const args = [basename(process.argv[1] || ""), ...process.argv.slice(2)];
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
    const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"],
      { stdio: ["ignore", "inherit", "ignore"], env, windowsHide: true });
    appendFileSync(process.env.FAKE_GIT_PIDS, descendant.pid + "\n");
    process.exit(0);
  }
  const result = spawnSync(process.env.REAL_GIT, args, { stdio: "inherit", env });
  process.exit(result.status === null ? 255 : result.status);
}
`);
  t.after(() => {
    for (const pid of readPids(pidFile)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const parent = join(base, "parent");
  mkdirSync(parent);
  const started = Date.now();
  // The full owner budget applies: only the bounded drain (Windows) or the
  // group sweep (POSIX) may let this settle well before it.
  const result = await prepareWorkspaceCloneWithOptions(join(parent, "checkout"), request(URL_SCP), new AbortController().signal, {
    env: cloneEnv(f, {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      FAKE_GIT_ACTIVE: "1",
      FAKE_GIT_PIDS: pidFile,
      REAL_GIT: resolveTrustedGitExecutable(f.baseEnv),
    }),
    gitExecutable: process.execPath,
  });
  const elapsed = Date.now() - started;
  // Not cancelled, not timed out: the verification failed closed (no usable output).
  assert.deepEqual(result, { ok: false, reason: "checkout" });
  assert.ok(elapsed < 90_000, `settled long before the ${WORKSPACE_CLONE_GIT_BUDGET_MS} ms budget (${elapsed} ms)`);
  const pids = readPids(pidFile);
  assert.equal(pids.length, 1);
  await waitFor(() => !pids.some(isAlive), 10_000, "the retained stdout writer to die with its job or group");
  assert.equal(workspaceCloneLiveChildCount(), 0);
  retainedRepository(parent);
});

for (const failing of [false, true]) {
  test(`owner process exit kills an in-flight clone tree${failing ? ", even when the tree-kill helper fails" : ""}`, async (t) => {
  const f = fixture();
  const label = failing ? "owner-exit-helper" : "owner-exit";
  const pidFile = join(f.root, `${label}-pids`);
  const destination = join(scratch(f, label), "checkout");
  const modulePath = join(__dirname, "..", "src", "session-host", "workspace-clone.js");
  const env = cloneEnv(f, { FAKE_SSH_MODE: "hang", FAKE_SSH_PIDS: pidFile });
  const script = `
    const { prepareWorkspaceCloneWithOptions } = require(${JSON.stringify(modulePath)});
    const { existsSync, readFileSync } = require("node:fs");
    const env = JSON.parse(process.env.CLONE_ENV);
    void prepareWorkspaceCloneWithOptions(${JSON.stringify(destination)}, { clone: { url: ${JSON.stringify(URL_SCP)} } },
      new AbortController().signal, { env${failing ? ', terminateTree: () => "forced helper failure"' : ""} });
    const startupDeadline = Date.now() + 20000;
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(pidFile)}) && readFileSync(${JSON.stringify(pidFile)}, "utf8").trim().split(/\\s+/).length === 2) {
        clearInterval(timer);
        process.exit(0);
      }
      if (Date.now() > startupDeadline) process.exit(3);
    }, 25);
  `;
  const owner = spawn(process.execPath, ["-e", script], {
    env: { ...process.env, CLONE_ENV: JSON.stringify(env) },
    stdio: "ignore",
    windowsHide: true,
  });
  ownedProcesses.add(owner);
  t.after(() => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
  });
  const code = await new Promise<number | null | "deadline">((resolveExit) => {
    const deadline = setTimeout(() => resolveExit("deadline"), 30_000);
    owner.once("exit", (exitCode) => {
      clearTimeout(deadline);
      resolveExit(exitCode);
    });
  });
  assert.equal(code, 0, "the fixture owner started the transport and exited in time");
  const pids = readPids(pidFile);
  assert.equal(pids.length, 2);
  await waitFor(() => !pids.some(isAlive), 10_000, "transport processes to exit after owner exit");
  // The killed clone's partial staging is retained (only an empty one is removed).
  assert.equal(existsSync(destination), false);
  assert.deepEqual(readdirSync(dirname(destination)), checkedStagings(dirname(destination)));
  });
}

test("owner protocol restrictions are preserved and never widened", async () => {
  const f = fixture();
  const base = scratch(f, "protocols");
  const config = (name: string, text: string): string => {
    const path = join(base, `${name}.gitconfig`);
    writeFileSync(path, text);
    return path;
  };
  const attempt = async (label: string, extra: NodeJS.ProcessEnv, url = URL_SCP) =>
    clone(f, join(base, label), request(url), { env: cloneEnv(f, extra) });

  assert.deepEqual(await attempt("ssh-never", { GIT_CONFIG_GLOBAL: config("ssh-never", "[protocol \"ssh\"]\n\tallow = never\n") }),
    { ok: false, reason: "git" });
  // An enclosing repository's local config is not clone config: a parent
  // repository allowing ssh can never mask the owner's global `never`.
  const enclosing = join(base, "enclosing-repo");
  git(f.baseEnv, base, ["init", "-q", enclosing]);
  git(f.baseEnv, enclosing, ["config", "--local", "protocol.ssh.allow", "always"]);
  const nested = join(enclosing, "checkout");
  assert.deepEqual(await clone(f, nested, request(URL_SCP), {
    env: cloneEnv(f, { GIT_CONFIG_GLOBAL: join(base, "ssh-never.gitconfig") }),
  }), { ok: false, reason: "git" });
  assert.equal(existsSync(nested), false);
  assertNoStagedContent(enclosing);

  // A `git config`-only redirect can never hide the owner's effective policy.
  assert.deepEqual(await attempt("config-probe-redirect", {
    GIT_CONFIG_GLOBAL: join(base, "ssh-never.gitconfig"),
    GIT_CONFIG: config("probe-decoy", "[protocol \"ssh\"]\n\tallow = always\n"),
  }), { ok: false, reason: "git" });
  assert.deepEqual(await attempt("all-never", { GIT_CONFIG_GLOBAL: config("all-never", "[protocol]\n\tallow = never\n") }),
    { ok: false, reason: "git" });
  assert.deepEqual(await attempt("command-scope", { GIT_CONFIG_PARAMETERS: "'protocol.ssh.allow'='never'" }),
    { ok: false, reason: "git" });
  assert.deepEqual(await attempt("user-denied", {
    GIT_CONFIG_GLOBAL: config("user", "[protocol \"ssh\"]\n\tallow = user\n"),
    GIT_PROTOCOL_FROM_USER: "0",
  }), { ok: false, reason: "git" });
  assert.ok((await attempt("user-allowed", { GIT_CONFIG_GLOBAL: join(base, "user.gitconfig") })).ok);
  assert.ok((await attempt("specific-wins", {
    GIT_CONFIG_GLOBAL: config("specific", "[protocol]\n\tallow = never\n[protocol \"ssh\"]\n\tallow = always\n"),
  })).ok);

  // An owner allow list without ssh narrows the clone set (no widening back).
  assert.deepEqual(await attempt("narrowed", { GIT_ALLOW_PROTOCOL: "https" }), { ok: false, reason: "git" });

  // An owner URL rewrite to a local transport stays blocked even when the
  // owner's own allow list names `file`.
  const rewrite = config("rewrite", `[url "file://${f.repos.replace(/\\/gu, "/")}/"]\n\tinsteadOf = https://fixture.invalid/\n`);
  assert.deepEqual(await attempt("rewritten", { GIT_CONFIG_GLOBAL: rewrite, GIT_ALLOW_PROTOCOL: "file:https:ssh" },
    "https://fixture.invalid/full.git"), { ok: false, reason: "git" });
  assert.deepEqual(await attempt("rewritten-config", { GIT_CONFIG_GLOBAL: rewrite }, "https://fixture.invalid/full.git"),
    { ok: false, reason: "git" });
  assertNoStagedContent(base);
});

test("clone-context protocol policy (includeIf, template config) is refused like real Git, before any transport", async () => {
  const f = fixture();
  const base = scratch(f, "clone-context");
  const slash = (path: string): string => path.replace(/\\/gu, "/");
  const deny = join(base, "deny.gitconfig");
  writeFileSync(deny, "[protocol \"ssh\"]\n\tallow = never\n");
  const conditional = (dir: string): string => {
    const path = join(base, `${basename(dir)}-include.gitconfig`);
    writeFileSync(path, `[includeIf "gitdir/i:${slash(dir)}/**"]\n\tpath = ${slash(deny)}\n`);
    return path;
  };
  const template = join(base, "template");
  mkdirSync(template);
  writeFileSync(join(template, "config"), "[protocol \"ssh\"]\n\tallow = never\n");
  const templated = join(base, "template.gitconfig");
  writeFileSync(templated, `[init]\n\ttemplateDir = ${slash(template)}\n`);

  const cases: Array<[string, (parent: string) => string]> = [
    ["include", (parent) => conditional(parent)],
    ["template", () => templated],
  ];
  for (const [label, globalConfig] of cases) {
    const parent = join(base, `${label}-parent`);
    mkdirSync(parent);
    const log = join(base, `${label}.log`);
    const env = cloneEnv(f, { GIT_CONFIG_GLOBAL: globalConfig(parent), FAKE_SSH_LOG: log });
    // Real Git refuses the transport in this clone context...
    assert.throws(() => execFileSync("git", ["clone", "-q", URL_SCP, join(parent, "real")],
      { cwd: base, env, stdio: "pipe" }));
    assert.equal(existsSync(log), false, `${label}: real Git never started the transport`);
    // ...and so does the preparation, with no transport and nothing published.
    assert.deepEqual(await clone(f, join(parent, "checkout"), request(URL_SCP), { env }), { ok: false, reason: "git" });
    assert.equal(existsSync(log), false, `${label}: the preparation never started the transport`);
    assert.equal(existsSync(join(parent, "checkout")), false);
    assertNoStagedContent(parent);
  }

  // Control: the same conditional for an unrelated directory leaves ssh allowed.
  const allowedParent = join(base, "allowed-parent");
  mkdirSync(allowedParent);
  const log = join(base, "allowed.log");
  const env = cloneEnv(f, { GIT_CONFIG_GLOBAL: conditional(join(base, "unrelated")), FAKE_SSH_LOG: log });
  assert.ok((await clone(f, join(allowedParent, "checkout"), request(URL_SCP), { env })).ok);
  assert.ok(existsSync(log), "the transport log records a started transport");
});

test("a URL rewritten to an installed remote helper is refused without invoking it",
  { skip: process.platform === "win32" && "POSIX shell remote helper" }, async () => {
    const f = fixture();
    const base = scratch(f, "remote-helper");
    const bin = join(base, "bin");
    mkdirSync(bin);
    const marker = join(base, "helper-hit");
    writeFileSync(join(bin, "git-remote-pifixture"), `#!/bin/sh\necho hit >> "${marker}"\nexit 1\n`);
    chmodSync(join(bin, "git-remote-pifixture"), 0o755);
    const config = join(base, "helper.gitconfig");
    // The owner's policy allows the helper in ordinary Git.
    writeFileSync(config, "[url \"pifixture://fixture/\"]\n\tinsteadOf = https://fixture.invalid/\n"
      + "[protocol \"pifixture\"]\n\tallow = always\n");
    const env = cloneEnv(f, { GIT_CONFIG_GLOBAL: config, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
    const url = "https://fixture.invalid/full.git";
    // Control: ordinary Git really invokes the inert helper.
    assert.throws(() => execFileSync("git", ["clone", "-q", url, join(base, "control")], { cwd: base, env, stdio: "pipe" }));
    assert.ok(existsSync(marker), "ordinary Git invokes the helper");
    rmSync(marker);
    const parent = join(base, "parent");
    mkdirSync(parent);
    assert.deepEqual(await clone(f, join(parent, "checkout"), request(url), { env }), { ok: false, reason: "git" });
    assert.equal(existsSync(marker), false, "the helper is never invoked");
    assert.deepEqual(readdirSync(parent), checkedStagings(parent));
    assertNoStagedContent(parent);
  });

test("implicit helper lookups never resolve from the workspace parent or relative PATH entries",
  { skip: process.platform === "win32" && "POSIX shell helper lookup" }, async () => {
    const f = fixture();
    const base = scratch(f, "helper");
    const parent = join(base, "parent");
    const bin = join(base, "bin");
    mkdirSync(parent);
    mkdirSync(bin);
    const marker = join(base, "trap-hit");
    const helper = "pi-fixture-ssh";
    writeFileSync(join(parent, helper), `#!/bin/sh\necho hit >> "${marker}"\nexit 1\n`);
    writeFileSync(join(bin, helper), `#!/bin/sh\nexec "${process.execPath}" "${f.fakeSsh}" "$@"\n`);
    chmodSync(join(parent, helper), 0o755);
    chmodSync(join(bin, helper), 0o755);
    const env = cloneEnv(f, { GIT_SSH_COMMAND: helper, PATH: [".", "", bin, process.env.PATH ?? ""].join(delimiter) });
    const result = await prepareWorkspaceCloneWithOptions(join(parent, "checkout"), request(URL_SCP),
      new AbortController().signal, { env });
    assert.ok(result.ok);
    assert.equal(existsSync(marker), false);

    assert.equal(absoluteSearchPath(`.::relative/bin:${bin}:/usr/bin`, "linux"), `${bin}:/usr/bin`);
    assert.equal(absoluteSearchPath("C:\\Git\\cmd;.;;\\rel;\"C:\\Quoted\";D:rel", "win32"), "C:\\Git\\cmd;\"C:\\Quoted\"");
  });

test("Git tracing is disabled: no trace target receives the URL or the staging path", async () => {
  const f = fixture();
  const base = scratch(f, "trace");
  const traces = join(base, "traces");
  mkdirSync(traces);
  const target = (name: string): string => join(traces, name);
  const config = join(base, "trace.gitconfig");
  const slash = (path: string): string => path.replace(/\\/gu, "/");
  writeFileSync(config, `[trace2]\n\teventTarget = ${slash(target("cfg-event"))}\n`
    + `\tnormalTarget = ${slash(target("cfg-normal"))}\n\tperfTarget = ${slash(target("cfg-perf"))}\n`);
  const env = cloneEnv(f, {
    GIT_CONFIG_GLOBAL: config,
    GIT_TRACE: target("trace"),
    GIT_TRACE_PACKET: target("packet"),
    GIT_TRACE_SETUP: target("setup"),
    GIT_TRACE_PERFORMANCE: target("performance"),
    GIT_TRACE2: target("trace2"),
    GIT_TRACE2_EVENT: target("trace2-event"),
    GIT_TRACE2_PERF: target("trace2-perf"),
    GIT_TRACE_CURL: target("curl"),
    GIT_CURL_VERBOSE: "1",
  });
  const destination = join(base, "checkout");
  const result = await clone(f, destination, request(URL_SCP), { env });
  assert.ok(result.ok);
  for (const name of readdirSync(traces)) {
    const text = readFileSync(join(traces, name), "utf8");
    assert.equal(text.includes("fixture.invalid"), false, name);
    assert.equal(text.includes(WORKSPACE_CLONE_STAGING_PREFIX), false, name);
  }
  assert.deepEqual(readdirSync(traces), []);
});

test("the clone allow list applies Git's own protocol rules and fails closed on values Git rejects", () => {
  const policy = (entries: Array<[string, string | null]>) => new Map(entries);
  assert.deepEqual(allowedCloneProtocols(undefined, policy([]), true), ["https", "ssh"]);
  assert.deepEqual(allowedCloneProtocols("ssh:file:pifixture", policy([["protocol.ssh.allow", "never"]]), false), ["ssh"]);
  assert.deepEqual(allowedCloneProtocols(undefined, policy([["protocol.allow", "never"], ["protocol.https.allow", "Always"]]), true), ["https"]);
  assert.deepEqual(allowedCloneProtocols(undefined, policy([["protocol.allow", "user"]]), false), []);
  assert.deepEqual(allowedCloneProtocols(undefined, policy([["protocol.allow", "USER"]]), true), ["https", "ssh"]);
  assert.equal(allowedCloneProtocols(undefined, policy([["protocol.ssh.allow", null]]), true), undefined);
  assert.equal(allowedCloneProtocols(undefined, policy([["protocol.allow", "bogus"]]), true), undefined);
});

test("a creation receipt accepts a coarse whole-second (HFS+) birth time of the directory it just created and still refuses an earlier birth", () => {
  const s = 1_000_000_000n;
  const times = (ns: bigint) => ({ mtimeNs: ns, ctimeNs: ns });
  // Even and odd second boundaries: `mkdir` at x.900 s gives a bound of x.850 s.
  for (const second of [12n, 13n]) {
    const tick = second * s;
    const bound = tick + 850_000_000n;
    const hfs = times(tick);
    assert.equal(bornNoEarlierThan(tick, bound, hfs), true, "the corroborated HFS+ tick");
    assert.equal(bornNoEarlierThan(tick + s, bound, hfs), true, "the next tick");
    assert.equal(bornNoEarlierThan(tick - s, bound, hfs), false, "the previous tick");
    assert.equal(bornNoEarlierThan(tick + 840_000_123n, bound, hfs), false, "a fractional birth cannot be a truncated tick");
    const fine = times(tick + 900_000_123n);
    assert.equal(bornNoEarlierThan(tick, bound, fine), false);
    assert.equal(bornNoEarlierThan(tick, bound, { mtimeNs: tick, ctimeNs: fine.ctimeNs }), false);
    assert.equal(bornNoEarlierThan(tick + 860_000_123n, bound, fine), true);
  }
  // A 12.980 s bound with both parent timestamps at exactly 13.000 s.
  const bound = 12n * s + 980_000_000n;
  const nextTick = times(13n * s);
  assert.equal(bornNoEarlierThan(12n * s, bound, nextTick), false, "a whole-second sample in the next tick does not corroborate the prior tick");
  assert.equal(bornNoEarlierThan(13n * s, bound, nextTick), true);
  // No recorded birth time: this part of the receipt does not apply.
  assert.equal(bornNoEarlierThan(0n, bound, nextTick), true);
});

async function verifyTraversal(t: test.TestContext, denied: "immediate parent" | "higher ancestor"): Promise<void> {
  const f = fixture();
  const base = scratch(f, `traverse-only-${denied.replace(" ", "-")}`);
  const ancestor = join(base, "ancestor");
  const parent = join(ancestor, "parent");
  mkdirSync(parent, { recursive: true });
  const opaque = denied === "immediate parent" ? parent : ancestor;
  const account = `${process.env.USERDOMAIN ?? ""}\\${process.env.USERNAME ?? ""}`;
  // Deny listing (read data / list directory) on that directory only;
  // traversal and creating children stay allowed.
  execFileSync("icacls", [opaque, "/deny", `${account}:(RD)`], { stdio: "ignore" });
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    execFileSync("icacls", [opaque, "/remove:d", account], { stdio: "ignore" });
  };
  t.after(restore);
  assert.throws(() => readdirSync(opaque), "the directory really is not listable");
  const destination = join(parent, "checkout");
  const result = await clone(f, destination, request(URL_SCP));
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.workspace, realpathSync(destination));
  assert.equal(readFileSync(join(destination, "README"), "utf8"), "two\n");
  assert.equal(result.stillCurrent(), true);
  // Listing the parent for the residue check needs the deny removed first.
  restore();
  assertNoStagedContent(parent);
  assert.deepEqual(readdirSync(parent), ["checkout"]);
}

test("Windows: a clone pins through an ancestor the account may traverse but not list (immediate parent)",
  { skip: process.platform !== "win32" && "Windows pins" }, t => verifyTraversal(t, "immediate parent"));
test("Windows: a clone pins through an ancestor the account may traverse but not list (higher ancestor)",
  { skip: process.platform !== "win32" && "Windows pins" }, t => verifyTraversal(t, "higher ancestor"));

test("the Windows native skeleton listing yields exactly its named directories and refuses anything else", () => {
  const b64 = (name: string): string => Buffer.from(name, "utf8").toString("base64");
  const root = "R 1 7 70\n";
  const tree = parseWindowsSkeleton(`${root}D -1 ${b64(".git")} 2 7 -\nD -1 ${b64("__proto__")} 3 7 70\nD 0 ${b64("refs ü")} 4 7 70\n`);
  assert.ok(tree !== undefined);
  assert.deepEqual(tree.id, { ino: "1", volume: "7", wideVolume: "70" });
  assert.deepEqual(Object.keys(tree.children).sort(), [".git", "__proto__"]);
  assert.deepEqual(tree.children[".git"].id, { ino: "2", volume: "7", wideVolume: "-" });
  assert.deepEqual(Object.keys(tree.children[".git"].children), ["refs ü"]);
  assert.deepEqual(Object.keys(tree.children.__proto__.children), []);
  assert.deepEqual(parseWindowsSkeleton(root)?.children, Object.create(null));
  for (const listing of [
    "",
    "R 1 7 70",
    `D -1 ${b64("a")} 2 7 70\n`,
    `${root}D 0 ${b64("a")} 2 7 70\n`,
    `${root}D -1 ${b64("a")} 2 7 70\nD -1 ${b64("a")} 3 7 70\n`,
    `${root}D -1 ${b64("..")} 2 7 70\n`,
    `${root}D -1 ${b64("a\\b")} 2 7 70\n`,
    `${root}D -1 ${b64("a/b")} 2 7 70\n`,
    `${root}D -1 ${b64("a\0")} 2 7 70\n`,
    `${root}D -1 YQ 2 7 70\n`,
    `${root}D -1 ${b64("a")} 2 7\n`,
    `${root}R 1 7 70\n`,
  ]) {
    assert.equal(parseWindowsSkeleton(listing), undefined, JSON.stringify(listing));
  }
});

test("Windows wrapper input failure is distinct from Git finding no matching config",
  { skip: process.platform !== "win32" && "Windows PowerShell" }, () => {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const invocation = windowsJobInvocation("git.exe", ["config", "--get-regexp", "^protocol[.]"], process.cwd(), true, []);
    assert.ok(invocation);
    assert.throws(() => execFileSync(powershell, invocation.args,
      { input: Buffer.from([0xff]), stdio: "pipe", windowsHide: true }), { status: 254 });
  });

test("Windows job wrapper quoting and script carry no caller text as syntax", () => {
  assert.equal(quoteWindowsArgument("clone"), "clone");
  assert.equal(quoteWindowsArgument(""), "\"\"");
  assert.equal(quoteWindowsArgument("C:\\Program Files\\x"), "\"C:\\Program Files\\x\"");
  assert.equal(quoteWindowsArgument("C:\\dir with space\\"), "\"C:\\dir with space\\\\\"");
  assert.equal(quoteWindowsArgument("a\"b"), "\"a\\\"b\"");
  assert.equal(quoteWindowsArgument("a\\\"b"), "\"a\\\\\\\"b\"");
  const file = "C:\\Git\\cmd\\git.exe";
  const cwd = "C:\\Git\\cmd";
  const url = "https://example.invalid/".padEnd(2048, "x");
  const path = ("C:\\long path\\" + "folder\\".repeat(494) + "checkout").padEnd(3500, "x");
  assert.equal(path.length, 3500);
  const pins = [{ path, dev: "7", ino: "9" }];
  const clone = windowsJobInvocation(file, ["clone", "--", url, path], cwd, false, pins);
  const short = windowsJobInvocation(file, ["clone", "--", "git@example.invalid:o/r.git", "C:\\repo"], cwd, false, []);
  assert.ok(clone && short);
  assert.deepEqual(clone.args, short.args, "caller data does not grow the PowerShell command");
  assert.ok(clone.args.join(" ").length + 260 < 32767);
  assert.deepEqual(JSON.parse(clone.input), {
    file, cwd, capture: false, pins, commandLine: 'clone -- ' + url + ' "' + path + '"',
  });
  const script = Buffer.from(clone.args.at(-1)!, "base64").toString("utf16le");
  assert.match(script, /try \{\n[\s\S]*ReadToEnd\(\)[\s\S]*exit \$child\.ExitCode\n\} catch \{ exit 254 \}$/u);
  assert.equal(script.includes(url), false);
  assert.equal(script.includes(path), false);
  assert.match(script, /\[Console\]::OpenStandardInput\(\), \[Text\.UTF8Encoding\]::new\(\$false, \$true\)/u);
  assert.doesNotMatch(script, /InputEncoding/u);
  assert.match(script, /\$reader\.ReadToEnd\(\) \| ConvertFrom-Json/u);
  assert.match(script, /\$psi\.Arguments = \[string\]\$r\.commandLine/u);
  assert.match(script, /\$psi\.UseShellExecute = \$false/u);
  const own = script.indexOf("[PiReviewCloneJob]::Own()");
  const start = script.indexOf("[System.Diagnostics.Process]::Start");
  const pin = script.indexOf("[PiReviewCloneJob]::Pin(");
  assert.ok(own > 0 && pin > own && start > pin, "the wrapper owns the job and checks each pin before Git starts");
  assert.match(script, /foreach \(\$pin in \$r\.pins\)/u);
  assert.match(script, /\[PiReviewCloneJob\]::Pin\([^\n]*\)\) \{ exit 125 \}/u);
  assert.match(script, /0x2000/u);
  assert.doesNotMatch(script, /0x800|0x1000/u);
  const both = [...pins, { path: path + "\\.git", dev: "7", ino: "10" }];
  const verify = windowsJobInvocation(file, ["rev-parse", "HEAD"], path, true, both);
  assert.ok(verify);
  assert.deepEqual(verify.args, clone.args);
  assert.deepEqual(JSON.parse(verify.input), { file, cwd: path, capture: true, pins: both, commandLine: "rev-parse HEAD" });
  assert.equal(windowsJobInvocation(file, ["x".repeat(524289)], cwd, true, []), undefined);
  const redirect = script.indexOf("$psi.RedirectStandardOutput = $r.capture");
  const pump = script.indexOf("$pump = $child.StandardOutput.BaseStream.CopyToAsync($out)");
  const waitGit = script.indexOf("$child.WaitForExit()");
  const drain = script.indexOf(`$pump.Wait(${WINDOWS_CAPTURE_DRAIN_MS})`);
  assert.ok(redirect > 0 && redirect < start && pump > start && waitGit > pump && drain > waitGit);
  assert.ok(script.indexOf("if (-not $drained) { exit 250 }") > drain);
  assert.doesNotMatch(script, /BaseStream\.CopyTo\(|Out-String|Write-Output|StandardOutput\.ReadToEnd/u);
  // Intermediate components are pinned without FILE_LIST_DIRECTORY (1048704); only the leaf lists.
  assert.match(script, /static IntPtr Through\(string path\) \{ return Keep\(CreateFileW\(Ext\(path\),1048704,3,/u);
  assert.match(script, /h = k == parts\.Length - 1 && list \? Open\(prefix\) : Through\(prefix\)/u);
  assert.ok(WINDOWS_CAPTURE_DRAIN_MS > 0 && WINDOWS_CAPTURE_DRAIN_MS <= 5_000);
});

test("inherited repository redirects never reach the clone or verification", async () => {
  const f = fixture();
  const base = scratch(f, "env");
  const decoy = join(base, "decoy");
  git(f.baseEnv, base, ["init", "-q", decoy]);
  const destination = join(base, "redirected");
  const redirected = await clone(f, destination, request(URL_SCP), {
    env: cloneEnv(f, {
      GIT_DIR: join(decoy, ".git"),
      GIT_WORK_TREE: decoy,
      GIT_INDEX_FILE: join(decoy, ".git", "index"),
      GIT_CEILING_DIRECTORIES: "",
    }),
  });
  assert.ok(redirected.ok);
  assert.equal(readGit(f, destination, ["rev-parse", "HEAD"]), f.commits.main);
  assert.equal(existsSync(join(decoy, "README")), false);
});
