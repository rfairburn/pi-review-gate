import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyReleaseFixtureTree } from "./release-scripts";

// Synthetic Git repositories for the changelog-fragment release tests. Every
// repository lives in its own temporary directory and is removed by the
// caller (see withRepo). No network, no remote.

export const BASE_CHANGELOG = [
  "# Changelog",
  "",
  "Intro paragraph.",
  "",
  "## [0.1.0-dev.4]",
  "",
  "### Fixed",
  "",
  "- Older build notes with `<tag>` text.",
  "",
  "```text",
  "## [0.1.0-dev.99] inside a fence",
  "```",
  "",
  "## [0.1.0-dev.3]",
  "",
  "- Even older notes.",
  "",
  "## Previous builds",
  "",
  "- Legacy aggregate history.",
  "",
].join("\n");

export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  return env;
}

export function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: cleanEnv() }).trim();
}

export function gitBuffer(root: string, args: string[], input?: Buffer | string): Buffer {
  return execFileSync("git", ["-C", root, ...args], { env: cleanEnv(), input: input ?? "", maxBuffer: 64 * 1024 * 1024 });
}

function makeRepoFromScratch(): string {
  const root = mkdtempSync(join(tmpdir(), "release-fragments-"));
  git(root, "init", "-q", "--initial-branch=main");
  git(root, "config", "user.email", "release-test@example.com");
  git(root, "config", "user.name", "release-test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.autocrlf", "false");
  return root;
}

let fragmentsRepoTemplate: string | undefined;

export function makeRepo(): string {
  // Init/config is identical for every fixture.  Reuse those bytes but copy
  // the complete tree, including .git, so no fixture aliases another fixture.
  if (!fragmentsRepoTemplate) {
    fragmentsRepoTemplate = makeRepoFromScratch();
    const templateRoot = fragmentsRepoTemplate;
    process.on("exit", () => rmSync(templateRoot, { recursive: true, force: true }));
  }
  const root = mkdtempSync(join(tmpdir(), "release-fragments-"));
  copyReleaseFixtureTree(fragmentsRepoTemplate, root);
  return root;
}

export function withRepo<T>(fn: (root: string) => T): T {
  const root = makeRepo();
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function withRepoAsync<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = makeRepo();
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export type FileSpec = string | Buffer | null | { symlink: string } | { exec: string };

// Write the given files into the worktree (null deletes), stage everything,
// and commit on the current branch. Returns the new commit SHA.
//
// { symlink } and { exec } fixtures assert exact Git tree modes (120000 and
// 100755) that the host filesystem may be unable to represent: unprivileged
// Windows refuses symlink creation outright and NTFS has no executable bit.
// Those entries are therefore staged through Git's own plumbing instead of
// the filesystem: hash the exact original bytes with --no-filters, seed the
// index entry with the intended mode, and let git checkout-index materialize
// only those freshly seeded paths before the commit. The recorded tree is
// identical on every host, hosts that support symlinks get a real link, and
// unprivileged Windows keeps Git's standard plain-file link representation.
// Ordinary and deleted entries keep their existing git add -A staging, and no
// Git setting is changed.
export function commitFiles(root: string, files: Record<string, FileSpec>, message = "change"): string {
  const seeded: Array<{ mode: string; path: string; bytes: Buffer }> = [];
  for (const [path, spec] of Object.entries(files)) {
    const abs = join(root, path);
    if (spec === null) {
      git(root, "rm", "-q", "-r", "--cached", "--ignore-unmatch", "--", path);
      rmSync(abs, { recursive: true, force: true });
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    rmSync(abs, { recursive: true, force: true });
    if (typeof spec === "object" && !Buffer.isBuffer(spec) && "symlink" in spec) {
      seeded.push({ mode: "120000", path, bytes: Buffer.from(spec.symlink, "utf8") });
    } else if (typeof spec === "object" && !Buffer.isBuffer(spec) && "exec" in spec) {
      seeded.push({ mode: "100755", path, bytes: Buffer.from(spec.exec, "utf8") });
    } else {
      writeFileSync(abs, spec as string | Buffer);
    }
  }
  git(root, "add", "-A");
  const seededPaths: string[] = [];
  for (const { mode, path, bytes } of seeded) {
    const oid = gitBuffer(root, ["hash-object", "-w", "--no-filters", "--stdin"], bytes).toString("utf8").trim();
    git(root, "update-index", "--add", "--cacheinfo", `${mode},${oid},${path}`);
    seededPaths.push(path);
  }
  // Re-materialize only the freshly seeded paths: a later ordinary add -A
  // must not re-derive these modes from what the host filesystem can show.
  if (seededPaths.length > 0) {
    git(root, "checkout-index", "--force", "--", ...seededPaths);
  }
  git(root, "commit", "-q", "--no-verify", "--allow-empty", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

// Commit an exact tree on top of the given parents without touching refs.
export function commitTree(root: string, tree: string, parents: string[], message = "synthetic"): string {
  const args = ["commit-tree", tree, "-m", message];
  for (const parent of parents) args.push("-p", parent);
  return git(root, ...args);
}

export function treeOf(root: string, commit: string): string {
  return git(root, "rev-parse", `${commit}^{tree}`);
}

export function blobAt(root: string, commit: string, path: string): Buffer {
  return gitBuffer(root, ["cat-file", "blob", `${commit}:${path}`]);
}

// Full recursive listing: mode, type, oid, and path of every entry.
export function lsTree(root: string, commit: string): string[] {
  return git(root, "ls-tree", "-r", "-t", "--full-tree", commit).split("\n").filter(Boolean);
}

export function addGitlink(root: string, path: string, sha: string): void {
  git(root, "update-index", "--add", "--cacheinfo", `160000,${sha},${path}`);
}

export function removeFile(root: string, path: string): void {
  unlinkSync(join(root, path));
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// Snapshot of the caller-visible checkout state: HEAD, refs, index bytes,
// and worktree status. Fold and verification must leave it unchanged.
export function checkoutState(root: string): string {
  const index = sha256(readFileSync(join(root, ".git", "index")));
  return JSON.stringify({
    head: git(root, "rev-parse", "HEAD"),
    symbolic: git(root, "symbolic-ref", "-q", "HEAD"),
    refs: git(root, "for-each-ref", "--format=%(refname) %(objectname)"),
    index,
    status: git(root, "status", "--porcelain=v1", "-uall"),
  });
}

export interface FakeApiOptions {
  n: number;
  releaseSha: string;
  tagType?: string;
  release?: Record<string, unknown> | null;
  missing?: string[];
}

export interface FakeFetch {
  (url: string, init?: { method?: string }): Promise<{ status: number; text(): Promise<string> }>;
  calls: Array<{ url: string; method: string }>;
}

// Deterministic GitHub API fake for the read-only endpoints the backport
// checks use. Any non-GET request is recorded and rejected.
export function fakeFetch(options: FakeApiOptions): FakeFetch {
  const tag = `b${options.n}`;
  const calls: Array<{ url: string; method: string }> = [];
  const fn = (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    const reply = (status: number, body: unknown) => ({ status, text: async () => (body === undefined ? "" : JSON.stringify(body)) });
    if (method !== "GET") return reply(405, { message: "read-only fake" });
    const path = url.replace("https://api.github.com/repos/rfairburn/pi-review-gate", "");
    if (options.missing?.some((m) => path.startsWith(m))) return reply(404, { message: "Not Found" });
    if (path === `/git/ref/${encodeURIComponent(`tags/${tag}`)}`) {
      return reply(200, { ref: `refs/tags/${tag}`, object: { type: options.tagType ?? "commit", sha: options.releaseSha } });
    }
    if (path === `/releases/tags/${tag}`) {
      if (options.release === null) return reply(404, { message: "Not Found" });
      return reply(200, options.release ?? { id: 11, tag_name: tag, draft: false, prerelease: true, immutable: true, target_commitish: options.releaseSha });
    }
    return reply(404, { message: "Not Found" });
  }) as FakeFetch;
  fn.calls = calls;
  return fn;
}

export function maintainerPr(head: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    state: "open",
    user: { login: "maintainer" },
    author_association: "OWNER",
    head: { sha: head, ref: "issue-898/backport", repo: { full_name: "rfairburn/pi-review-gate" } },
    base: { sha: "0".repeat(40), ref: "main", repo: { full_name: "rfairburn/pi-review-gate" } },
    ...overrides,
  };
}
