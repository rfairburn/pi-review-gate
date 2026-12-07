import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

export function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "release-fragments-"));
  git(root, "init", "-q", "--initial-branch=main");
  git(root, "config", "user.email", "release-test@example.com");
  git(root, "config", "user.name", "release-test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.autocrlf", "false");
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
export function commitFiles(root: string, files: Record<string, FileSpec>, message = "change"): string {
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
      symlinkSync(spec.symlink, abs);
    } else if (typeof spec === "object" && !Buffer.isBuffer(spec) && "exec" in spec) {
      writeFileSync(abs, spec.exec, { mode: 0o755 });
      chmodSync(abs, 0o755);
    } else {
      writeFileSync(abs, spec as string | Buffer);
    }
  }
  git(root, "add", "-A");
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

// Apply a patch to a scratch index seeded from `base` and return the tree.
export function applyPatchToTree(root: string, base: string, patch: Buffer): string {
  const indexDir = mkdtempSync(join(tmpdir(), "release-fragments-index-"));
  try {
    const env = { ...cleanEnv(), GIT_INDEX_FILE: join(indexDir, "index") };
    execFileSync("git", ["-C", root, "read-tree", base], { env });
    execFileSync("git", ["-C", root, "apply", "--cached", "--binary", "-"], { env, input: patch });
    return execFileSync("git", ["-C", root, "write-tree"], { env, encoding: "utf8" }).trim();
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}

export interface FakeApiOptions {
  n: number;
  releaseSha: string;
  mainSha?: string;
  tagType?: string;
  release?: Record<string, unknown> | null;
  role?: string;
  prs?: Array<Record<string, unknown>>;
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
    if (path === `/git/ref/${encodeURIComponent("heads/main")}`) {
      return reply(200, { ref: "refs/heads/main", object: { type: "commit", sha: options.mainSha } });
    }
    if (path === `/releases/tags/${tag}`) {
      if (options.release === null) return reply(404, { message: "Not Found" });
      return reply(200, options.release ?? { id: 11, tag_name: tag, draft: false, prerelease: true, immutable: true, target_commitish: options.releaseSha });
    }
    const permission = path.match(/^\/collaborators\/([^/]+)\/permission$/);
    if (permission) return reply(200, { permission: "admin", role_name: options.role ?? "admin" });
    const commitPulls = path.match(/^\/commits\/([0-9a-f]{40})\/pulls\?/);
    if (commitPulls) {
      const prs = (options.prs ?? []).filter((pr) => (pr.head as { sha?: string } | undefined)?.sha === commitPulls[1]);
      return reply(200, prs.map((pr) => ({ number: pr.number })));
    }
    const pull = path.match(/^\/pulls\/([0-9]+)$/);
    if (pull) {
      const pr = (options.prs ?? []).find((p) => p.number === Number(pull[1]));
      return pr ? reply(200, pr) : reply(404, { message: "Not Found" });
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
