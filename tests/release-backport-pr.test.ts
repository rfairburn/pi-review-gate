import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule, reuseGitObjectAnswers, withEveryGitCall } from "./helpers/release-scripts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const REPO = "rfairburn/pi-review-gate";
const TOKEN = "fixture-token-not-a-secret";
const N = 5;
const TAG = "b5";
const BRANCH = "backport/b5";
reuseGitObjectAnswers();
const fragments = loadReleaseModule<any>("fragments.cjs");
const publisher = loadReleaseModule<any>("publish.cjs");
const branchPlan = loadReleaseModule<any>("branch-plan.cjs");
const android = loadReleaseModule<any>("android.cjs");
const { PUBLISHER_JOB_NAME, openBackportPullRequest } = loadReleaseModule<any>("backport-pr.cjs");

const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function refOf(cwd: string, ref: string): string | null {
  try { return git(cwd, "rev-parse", "--verify", "-q", ref); } catch { return null; }
}

// The Git setup every fixture needs, built once per file invocation instead of
// once per fixture: seed main at `base` (two pending fragments), publish the b5
// fold of base, then advance remote main with a late fragment. `work` is the
// trusted job checkout at base with current main fetched read-only, as the
// workflow does. The template holds only the three repositories and the
// repository-derived strings below; every fixture gets a physical copy of the
// repositories and rebuilds its own provenance record, assets, and API state.
interface GitTemplate {
  root: string;
  remote: string;
  seed: string;
  work: string;
  base: string;
  later: string;
  target: string;
  targetTree: string;
  notesSha256: string;
  notesBlock: string;
  changelogSha256: string;
}

let templateRoot: string | undefined;
let sharedTemplate: GitTemplate | undefined;
let templateFailure: { error: unknown } | undefined;

// The template root is this file's own allocation, removed exactly once after
// every fixture has torn down its own copy, including a root left behind by a
// setup that failed partway through.
test.after(() => {
  if (templateRoot !== undefined) rmSync(templateRoot, { force: true, recursive: true });
});

// A physical copy of one repository: every entry is read and rewritten, so no
// object, ref, index, or worktree file is aliased. Anything that is not a plain
// file or directory fails closed instead of being shared.
function copyTree(from: string, to: string): void {
  mkdirSync(to);
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const destination = join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, destination);
    else if (entry.isFile()) copyFileContents(source, destination);
    else throw new Error(`the shared release fixture template holds ${source}, which is neither a plain file nor a directory`);
  }
}

// The copy carries the source's permission bits with the owner read and write
// bits forced on: an executable hook installed by a Git init template stays
// executable in the copy, while a read-only loose object never becomes a copy
// this file cannot remove.
function copyFileContents(from: string, to: string): void {
  const mode = statSync(from).mode & 0o777;
  writeFileSync(to, readFileSync(from));
  chmodSync(to, mode | 0o600);
}

function buildGitTemplate(): GitTemplate {
  const root = mkdtempSync(join(tmpdir(), "release-backport-pr-template-"));
  templateRoot = root;
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", remote]);
  execFileSync("git", ["init", "-q", "--initial-branch=main", seed]);
  writeFileSync(join(seed, "CHANGELOG.md"), "# Changelog\n\n## [0.1.0-dev.4]\n\n- Prior build.\n\n## Previous builds\n\n- Older work.\n");
  writeFileSync(join(seed, "README.md"), "fixture\n");
  mkdirSync(join(seed, "changes"));
  writeFileSync(join(seed, "changes", "README.md"), "Permanent fragment guidance; not a fragment.\n");
  writeFileSync(join(seed, "changes", "1-one.md"), "### Fixed\n\n- One.\n");
  writeFileSync(join(seed, "changes", "2-two.md"), "### Added\n\n- Two.\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "main with fragments");
  const base = git(seed, "rev-parse", "HEAD");
  git(seed, "push", "-q", remote, "HEAD:refs/heads/main");
  execFileSync("git", ["clone", "-q", "--no-checkout", remote, work]);
  git(work, "checkout", "-q", "--detach", base);
  writeFileSync(join(seed, "changes", "3-late.md"), "### Changed\n\n- Late.\n");
  writeFileSync(join(seed, "README.md"), "fixture, later\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "late pull request");
  const later = git(seed, "rev-parse", "HEAD");
  git(seed, "push", "-q", remote, "HEAD:refs/heads/main");
  git(work, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  // The real fold of base and the real rendered notes, computed once.
  const { target, notesSha256 } = fragments.foldRelease({ repoRoot: work, base, n: N });
  const { notesBlock } = branchPlan.foldReleaseNotes({ repoRoot: work, target, n: N });
  return { root, remote, seed, work, base, later, target, notesSha256, notesBlock,
    targetTree: git(work, "rev-parse", `${target}^{tree}`),
    changelogSha256: digest(execFileSync("git", ["-C", work, "cat-file", "blob", `${target}:CHANGELOG.md`])) };
}

function gitTemplate(): GitTemplate {
  // Construction is attempted exactly once. A failed setup keeps its allocated
  // root registered for this file's cleanup and every later fixture rethrows
  // the same error, so a broken setup never allocates another template.
  if (templateFailure !== undefined) throw templateFailure.error;
  if (sharedTemplate === undefined) {
    try {
      sharedTemplate = buildGitTemplate();
    } catch (error) {
      templateFailure = { error };
      throw error;
    }
  }
  return sharedTemplate;
}

// `legacyRecord` publishes b5 in the earlier provenance shape (b384 and
// before): schema /2 with the main push CI run recorded in the manifest and a
// "Main CI" line in the body.
function fixture(t: { after(fn: () => void): void }, { publishedAttempt = "2", legacyRecord = false } = {}) {
  const { remote: templateRemote, seed: templateSeed, work: templateWork, base, later, target, targetTree,
    notesSha256, notesBlock, changelogSha256 } = gitTemplate();
  const root = mkdtempSync(join(tmpdir(), "release-backport-pr-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const work = join(root, "work");
  // Each fixture owns its own copy of the three repositories, so its objects,
  // refs, index, worktree, and bare remote are private to it.
  copyTree(templateRemote, remote);
  copyTree(templateSeed, seed);
  copyTree(templateWork, work);
  // The copy's origin names only this fixture's own bare remote, before the
  // later fetches and before any product write through origin.
  git(work, "remote", "set-url", "origin", remote);
  const fetchMain = () => git(work, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  // The physical copy already has the same fetched origin/main ref as the
  // copied bare remote, so repeating this setup fetch would only add a process.
  // Another ordinary pull request merged to remote main after the job fetched it.
  const advanceMain = (path: string, content: string) => {
    writeFileSync(join(seed, path), content);
    git(seed, "add", "-A");
    git(seed, "commit", "-qm", `merge ${path}`);
    git(seed, "push", "-q", remote, "HEAD:refs/heads/main");
    return git(seed, "rev-parse", "HEAD");
  };
  // The tree GitHub's merge of the backport head into a main commit yields.
  const mergedTree = (main: string, head: string) => git(work, "merge-tree", "--write-tree", "--no-messages", main, head);

  // The repository-derived values are the template's; the provenance record,
  // the six assets, and the API state below are rebuilt per fixture.
  const plan = { schema: "pi-review-gate-release-branch-plan/2", base, target, n: N, branch: "release/b5-17-2",
    runId: "17", attempt: "2", notesSha256 };
  const version = "0.1.0-dev.5";
  const provenanceSchema = legacyRecord ? "pi-review-gate-release-provenance/2" : "pi-review-gate-release-provenance/3";
  const releaseRun = { repository: REPO, workflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`, id: "17", attempt: publishedAttempt };
  const manifest = { schema: provenanceSchema, package: { name: "pi-review-gate", version },
    release: { tag: TAG, prerelease: true, number: N }, source: { kind: "release-branch-fold", repository: REPO, sha: target,
      tree: targetTree, base: { ref: "refs/heads/main", sha: base }, branch: { ref: `refs/heads/release/b5-17-${publishedAttempt}` },
      changelog: { path: "CHANGELOG.md", sha256: changelogSha256 }, notes: { sha256: notesSha256, renderedSha256: digest(notesBlock) } },
    runs: legacyRecord ? { mainCi: { repository: REPO, workflow: ".github/workflows/ci.yml", event: "push", id: "7", attempt: "3" }, release: releaseRun }
      : { release: releaseRun } };
  const eligibility = { mode: "branch", provenanceSchema, base, target, n: N, tag: TAG, version, notesSha256, branch: `release/b5-17-${publishedAttempt}`,
    runId: "17", attempt: publishedAttempt, ...(legacyRecord ? { mainCiRunId: "7", mainCiAttempt: "3" } : {}) };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  // The six distinct immutable assets of a signed publication (synthetic
  // bytes in the shape of tests/release-branch-publish.test.ts): the npm
  // tarball, its SHA256SUMS, the release provenance, and the signed APK with
  // its checksum and Android provenance. Each has its own id, size, and digest.
  const tarballName = `pi-review-gate-${version}.tgz`;
  const tarball = Buffer.from(`tarball for ${target}`);
  const apk = Buffer.from(`signed APK fixture for ${target}`);
  const androidProvenance = { schema: android.SCHEMA, source: android.identity({ n: N, tag: TAG, target }),
    unsigned: { sha256: "b".repeat(64), size: 12 }, signed: { sha256: digest(apk), size: apk.length }, certificateSha256: "a".repeat(64),
    toolchain: android.TOOLCHAIN };
  const assetBytes = new Map<number, Buffer>([
    [1, Buffer.from(`${digest(tarball)}  ${tarballName}\n`)], [2, manifestBytes], [3, tarball], [4, apk],
    [5, Buffer.from(`${digest(apk)}  pi-review-gate-b${N}.apk\n`)], [6, Buffer.from(`${JSON.stringify(androidProvenance, null, 2)}\n`)],
  ]);
  const assetNames = ["SHA256SUMS", "provenance.json", tarballName, `pi-review-gate-b${N}.apk`, "ANDROID_SHA256SUMS", "android-provenance.json"];
  assert.deepEqual([...assetNames].sort(), publisher.expectedAssetNames(tarballName, N).sort());
  const release: Record<string, any> = { tag_name: TAG, target_commitish: target, immutable: true, draft: false, prerelease: true,
    published_at: "2026-12-01T00:00:00Z", html_url: `https://github.com/${REPO}/releases/tag/${TAG}`,
    assets: assetNames.map((name, index) => { const bytes = assetBytes.get(index + 1)!;
      return { name, id: index + 1, state: "uploaded", size: bytes.length, digest: `sha256:${digest(bytes)}` }; }),
    body: publisher.branchReleaseBody(eligibility, manifest, notesBlock) };
  const env: Record<string, string> = { GITHUB_REPOSITORY: REPO, GITHUB_REF: "refs/heads/main", GITHUB_REF_TYPE: "branch",
    GITHUB_SHA: base, GITHUB_EVENT_NAME: "schedule", GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release.yml@refs/heads/main`,
    GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2", GITHUB_TOKEN: TOKEN, RELEASE_BRANCH_PLAN: JSON.stringify(plan) };

  // GitHub API double backed by the disposable remote for refs.
  const state = {
    release: release as Record<string, any> | null, tagSha: target, requests: 0, posts: [] as any[], pulls: [] as any[],
    hideBranchReads: 0, branchReads: 0,
    onBranchRead: undefined as ((sha: string | null, read: number) => string | null) | undefined,
    releaseStatus: 200, pullReadStatus: 200,
    onCreate: undefined as ((body: any) => { status: number; body?: unknown }) | undefined,
    // The original producer attempt as GitHub Actions reports it: a scheduled
    // run whose publisher succeeded but whose opener failed.
    actionsRun: { id: 17, run_attempt: Number(publishedAttempt), event: "schedule", status: "completed", conclusion: "failure",
      head_sha: base, head_branch: "main", path: ".github/workflows/release.yml",
      repository: { full_name: REPO }, head_repository: { full_name: REPO } } as Record<string, any>,
    actionsRunStatus: 200,
    actionsJobs: [
      ["Detect pending changelog fragments (read-only)", "success"], [PUBLISHER_JOB_NAME, "success"],
      ["Open the exact published changelog backport PR", "failure"],
    ].map(([name, conclusion], index) => ({ id: 900 + index, run_id: 17, run_attempt: Number(publishedAttempt), name,
      head_sha: base, status: "completed", conclusion })) as Array<Record<string, any>>,
    actionsTotal: undefined as number | undefined,
    actionsReads: [] as string[],
    assetDownloads: [] as number[],
  };
  const reply = (status: number, body?: unknown) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined ? "" : JSON.stringify(body));
    return { status, text: async () => bytes.toString("utf8"), arrayBuffer: async () => new Uint8Array(bytes).buffer };
  };
  const pullRecord = (number: number, overrides: Record<string, any> = {}) => ({ number, state: "open", draft: false, merged: false,
    html_url: `https://github.com/${REPO}/pull/${number}`, user: { ...BOT }, base: { ref: "main", sha: refOf(remote, "refs/heads/main"), repo: { full_name: REPO } },
    head: { ref: BRANCH, sha: refOf(remote, `refs/heads/${BRANCH}`), repo: { full_name: REPO } }, ...overrides });
  const fetchImpl = async (input: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
    state.requests += 1;
    const url = new URL(input);
    assert.equal(url.hostname, "api.github.com");
    assert.ok(!input.includes(TOKEN));
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    const path = decodeURIComponent(url.pathname).replace(`/repos/${REPO}`, "");
    const method = init.method ?? "GET";
    if (method === "GET" && path === `/git/ref/tags/${TAG}`) return reply(200, { ref: `refs/tags/${TAG}`, object: { type: "commit", sha: state.tagSha } });
    if (method === "GET" && path.startsWith("/git/ref/heads/")) {
      const name = path.slice("/git/ref/heads/".length);
      assert.notEqual(name, "main", "main is read only from the fetched checkout ref");
      let sha = refOf(remote, `refs/heads/${name}`);
      if (name === BRANCH && state.hideBranchReads > 0) { state.hideBranchReads -= 1; sha = null; }
      if (name === BRANCH && state.onBranchRead) sha = state.onBranchRead(sha, ++state.branchReads);
      return sha ? reply(200, { ref: `refs/heads/${name}`, object: { type: "commit", sha } }) : reply(404, { message: "Not Found" });
    }
    if (method === "GET" && path === `/releases/tags/${TAG}` && state.releaseStatus !== 200) return reply(state.releaseStatus, { message: `upstream ${TOKEN}` });
    if (method === "GET" && path === `/releases/tags/${TAG}`) return state.release ? reply(200, state.release) : reply(404);
    if (method === "GET" && path.startsWith("/releases/tags/")) return reply(404, { message: "Not Found" });
    if (method === "GET" && path === `/actions/runs/17/attempts/${publishedAttempt}`) {
      state.actionsReads.push(path);
      return state.actionsRunStatus === 200 ? reply(200, state.actionsRun) : reply(state.actionsRunStatus, { message: `upstream ${TOKEN}` });
    }
    if (method === "GET" && path === `/actions/runs/17/attempts/${publishedAttempt}/jobs`) {
      state.actionsReads.push(path);
      assert.equal(url.searchParams.get("per_page"), "100");
      return reply(200, { total_count: state.actionsTotal ?? state.actionsJobs.length, jobs: state.actionsJobs });
    }
    if (method === "GET" && path.startsWith("/actions/")) return reply(404, { message: "Not Found" });
    const assetId = path.match(/^\/releases\/assets\/([0-9]+)$/);
    if (method === "GET" && assetId && assetBytes.has(Number(assetId[1]))) {
      state.assetDownloads.push(Number(assetId[1]));
      return reply(200, assetBytes.get(Number(assetId[1])));
    }
    if (method === "GET" && path === "/pulls") {
      assert.equal(url.searchParams.get("head"), `rfairburn:${BRANCH}`);
      assert.equal(url.searchParams.get("state"), "all");
      return reply(200, state.pulls);
    }
    if (method === "POST" && path === "/pulls") {
      const body = JSON.parse(init.body ?? "{}");
      state.posts.push(body);
      if (state.onCreate) { const { status, body: answer } = state.onCreate(body); return reply(status, answer); }
      const pr = pullRecord(42);
      state.pulls.push(pr);
      return reply(201, pr);
    }
    const number = path.match(/^\/pulls\/([0-9]+)$/);
    if (method === "GET" && number && state.pullReadStatus !== 200) return reply(state.pullReadStatus, { message: `upstream ${TOKEN}` });
    if (method === "GET" && number) {
      const pr = state.pulls.find((item) => item.number === Number(number[1]));
      return pr ? reply(200, pr) : reply(404);
    }
    assert.fail(`unexpected ${method} ${path}`);
  };
  const run = (overrides: Record<string, string | undefined> = {}, remoteUrl = remote) => openBackportPullRequest({
    env: { ...env, ...overrides }, repoRoot: work, fetchImpl, remoteUrl });
  const remoteRefs = () => git(remote, "for-each-ref", "--format=%(refname) %(objectname)");
  return { root, remote, seed, work, base, later, target, plan, state, run, remoteRefs, fetchMain, advanceMain, mergedTree, pullRecord, assetBytes };
}

test("opens one exact backport at the published fold whose merge is only the published section and the consumed fragments", async (t) => {
  const { remote, work, base, later, target, state, run, remoteRefs, mergedTree } = fixture(t);
  const result = await withEveryGitCall(() => run());
  assert.equal(result.outcome, "created");
  assert.equal(result.url, `https://github.com/${REPO}/pull/42`);
  const head = refOf(remote, `refs/heads/${BRANCH}`)!;
  // The stable head is the exact published fold commit itself; no commit on main.
  assert.deepEqual([result.head, head, result.main], [target, target, later]);
  assert.equal(git(work, "rev-list", "--parents", "-n", "1", head), `${head} ${base}`);
  // Only the backport branch was created; main is untouched.
  assert.equal(remoteRefs(), `refs/heads/${BRANCH} ${head}\nrefs/heads/main ${later}`);
  // The merge into current main is the section plus the two consumed fragments.
  const tree = mergedTree(later, head);
  assert.equal(git(work, "diff-tree", "-r", "--no-renames", "--name-status", later, tree), "M\tCHANGELOG.md\nD\tchanges/1-one.md\nD\tchanges/2-two.md");
  assert.equal(git(work, "show", `${tree}:CHANGELOG.md`), git(work, "show", `${target}:CHANGELOG.md`), "the exact published changelog bytes");
  assert.equal(git(work, "show", `${tree}:changes/3-late.md`), "### Changed\n\n- Late.", "late fragment preserved");
  assert.equal(git(work, "show", `${tree}:changes/README.md`), "Permanent fragment guidance; not a fragment.", "the permanent README survives the backport byte-identically");
  assert.equal(git(work, "show", `${target}:changes/README.md`), "Permanent fragment guidance; not a fragment.", "the fold kept the README and never put it in notes or CHANGELOG.md");
  assert.ok(!git(work, "show", `${tree}:CHANGELOG.md`).includes("Permanent fragment guidance"), "README bytes never enter CHANGELOG.md");
  const merge = git(work, "commit-tree", tree, "-p", later, "-p", head, "-m", "merge backport");
  assert.equal(fragments.verifyLandedBackport({ repoRoot: work, target, n: N, main: merge }), true);
  assert.equal(state.posts.length, 1);
  assert.deepEqual({ ...state.posts[0], body: undefined }, { title: "Backport b5 changelog (0.1.0-dev.5)", head: BRANCH, base: "main", draft: false, body: undefined });

  // The same exact state is acknowledged read-only, deterministically.
  const again = await run();
  assert.equal(again.outcome, "existing");
  assert.equal(again.head, head);
  assert.equal(state.posts.length, 1);
  assert.equal(remoteRefs(), `refs/heads/${BRANCH} ${head}\nrefs/heads/main ${later}`);
});

test("invalid context or publication provenance refuses before any write", async (t) => {
  const { work, base, later, plan, state, run, remoteRefs, fetchMain } = fixture(t);
  const before = remoteRefs();
  const contextCases: Array<Record<string, string | undefined>> = [
    { RELEASE_BRANCH_PLAN: undefined, GITHUB_EVENT_NAME: "push" },
    // A plan from a later attempt, another run, or an invalid attempt.
    { GITHUB_RUN_ATTEMPT: "1" },
    { GITHUB_RUN_ATTEMPT: "03" },
    { GITHUB_RUN_ID: "18", GITHUB_RUN_ATTEMPT: "3" },
    { GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/other.yml@refs/heads/main` },
    { RELEASE_BRANCH_PLAN: JSON.stringify({ ...plan, notesSha256: "0".repeat(64) }) },
    { GITHUB_TOKEN: undefined },
  ];
  for (const overrides of contextCases) {
    await assert.rejects(run(overrides), /release|token|GITHUB_TOKEN|plan|fold/i, JSON.stringify(Object.keys(overrides)));
  }
  git(work, "checkout", "-q", "--detach", later);
  await assert.rejects(run(), /exact trusted frozen main checkout/);
  git(work, "checkout", "-q", "--detach", base);
  assert.equal(state.requests, 0, "context failures make no API request");

  const published = state.release!;
  const publicationCases: Array<[string, () => void, RegExp]> = [
    ["draft only", () => { state.release = null; }, /no published release/],
    ["mutable", () => { state.release = { ...published, immutable: false }; }, /cannot verify immutable/],
    ["foreign tag", () => { state.tagSha = base; }, /cannot verify immutable|lightweight tag/],
    ["altered body", () => { state.release = { ...published, body: published.body.replace("- One.", "- Other.") }; }, /cannot verify immutable/],
    ["main not fetched", () => { git(work, "update-ref", "-d", "refs/remotes/origin/main"); }, /not fetched into refs\/remotes\/origin\/main/],
    ["unrelated main", () => { git(work, "update-ref", "refs/remotes/origin/main", git(work, "commit-tree", git(work, "rev-parse", `${base}^{tree}`), "-m", "unrelated")); },
      /not an ancestor of main/],
  ];
  for (const [label, arrange, expected] of publicationCases) {
    arrange();
    await assert.rejects(run(), expected, label);
    Object.assign(state, { release: published, tagSha: plan.target });
    fetchMain();
  }
  assert.equal(state.posts.length, 0);
  assert.equal(remoteRefs(), before);
});

test("an already landed backport succeeds without any write", async (t) => {
  const { remote, work, target, state, run, remoteRefs, fetchMain } = fixture(t);
  const main = git(work, "rev-parse", "refs/remotes/origin/main");
  const { tree } = fragments.expectedBackportTree({ repoRoot: work, target, n: N, main });
  const landed = git(work, "commit-tree", tree, "-p", main, "-m", "landed backport");
  git(work, "push", "-q", remote, `${landed}:refs/heads/main`);
  fetchMain();
  const result = await run();
  assert.equal(result.outcome, "already-landed");
  assert.equal(state.posts.length, 0);
  assert.equal(remoteRefs(), `refs/heads/main ${landed}`);
});

test("conflicting or ambiguous remote state fails closed and never overwrites", async (t) => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void, RegExp]> = [
    ["stale branch", (f) => git(f.remote, "update-ref", `refs/heads/${BRANCH}`, f.later), /refusing to overwrite/],
    ["branch created concurrently", (f) => { git(f.remote, "update-ref", `refs/heads/${BRANCH}`, f.later); f.state.hideBranchReads = 1; },
      /does not read back at the exact backport head; nothing was overwritten/],
    ["closed pull request", (f) => { f.state.pulls = [f.pullRecord(9, { state: "closed" })]; }, /never reopened/],
    ["exact branch taken without a pull request", (f) => git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`),
      /has 0 pull requests instead of its one exact pull request/],
    // Projected merge validated before any remote read or write of the branch.
    ["fold conflicts with current main", (f) => {
      f.advanceMain("CHANGELOG.md", "# Changelog\n\nIntro added on main.\n\n## [0.1.0-dev.4]\n\n- Prior build.\n\n## Previous builds\n\n- Older work.\n");
      f.fetchMain();
    }, /does not merge cleanly into current main [0-9a-f]{40}; nothing was written/],
  ];
  for (const [label, arrange, expected] of cases) {
    const f = fixture(t);
    arrange(f);
    const before = f.remoteRefs();
    await assert.rejects(f.run(), expected, label);
    assert.equal(f.remoteRefs(), before, `${label}: remote refs unchanged`);
    assert.equal(f.state.posts.length, 0, `${label}: no pull request created`);
  }

  // An exact branch whose pull request has another author or a wrong base
  // ref, repository, or SHA is refused.
  const f = fixture(t);
  await f.run();
  const created = { ...f.state.pulls[0] };
  const pullCases: Array<[string, Record<string, any>, RegExp]> = [
    ["author", { user: { login: "someone", id: 7, type: "User" } }, /\(author\)/],
    ["base ref", { base: { ...created.base, ref: "release" } }, /\(base\)/],
    ["base repository", { base: { ...created.base, repo: { full_name: "someone/pi-review-gate" } } }, /\(base\)/],
    ["base sha", { base: { ...created.base, sha: "not-a-sha" } }, /\(base\)/],
    ["base sha array", { base: { ...created.base, sha: [created.base.sha] } }, /\(base\)/],
    ["head repository", { head: { ...created.head, repo: { full_name: "someone/pi-review-gate" } } }, /\(head\)/],
  ];
  for (const [label, overrides, expected] of pullCases) {
    f.state.pulls = [{ ...created, ...overrides }];
    await assert.rejects(f.run(), expected, label);
  }
  assert.equal(f.state.posts.length, 1);
});

test("a refused or ambiguous pull request create is reported once without a retry", async (t) => {
  const refused = fixture(t);
  refused.state.onCreate = () => ({ status: 403, body: { message: `Resource not accessible by integration ${TOKEN}` } });
  await assert.rejects(refused.run(), (error: Error) => {
    assert.match(error.message, /status 403 .*pull-requests: write.*published b5 is unchanged and backport\/b5 remains at [0-9a-f]{40}/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
  assert.equal(refused.state.posts.length, 1);
  assert.ok(refOf(refused.remote, `refs/heads/${BRANCH}`));

  const lost = fixture(t);
  lost.state.onCreate = () => {
    lost.state.pulls.push(lost.pullRecord(43));
    throw new TypeError("fetch failed");
  };
  const result = await lost.run();
  assert.deepEqual([result.outcome, result.number, lost.state.posts.length], ["created", 43, 1]);

  const conflicted = fixture(t);
  conflicted.state.onCreate = () => ({ status: 422, body: { message: "Validation Failed" } });
  await assert.rejects(conflicted.run(), /ambiguous \(status 422\) and 0 pull requests read back/);
  assert.equal(conflicted.state.posts.length, 1);
});

test("a stale branch lookup cannot resume a stranded exact branch", async (t) => {
  const f = fixture(t);
  f.state.onCreate = () => ({ status: 403 });
  await assert.rejects(f.run(), /status 403/);
  const before = f.remoteRefs();
  f.state.onCreate = undefined;
  f.state.hideBranchReads = 1;
  await assert.rejects(f.run(), /Git did not confirm creating backport\/b5/);
  assert.equal(f.state.posts.length, 1, "no second POST");
  assert.equal(f.remoteRefs(), before);
});

test("a publication of the same fold by another run attempt authorizes no write", async (t) => {
  const f = fixture(t, { publishedAttempt: "1" });
  const before = f.remoteRefs();
  await assert.rejects(f.run(), /cannot verify immutable published fold provenance/);
  assert.equal(f.remoteRefs(), before);
  assert.equal(f.state.posts.length, 0);
});

test("main advancing after the branch write still opens the exact pull request whose merge keeps both late fragments", async (t) => {
  const f = fixture(t);
  let advanced = "";
  f.state.onCreate = () => {
    // The branch already exists; an ordinary pull request lands on main
    // before GitHub answers the create and before the readback.
    assert.equal(refOf(f.remote, `refs/heads/${BRANCH}`), f.target);
    // Main also edits the permanent README after the release base.
    f.advanceMain("changes/README.md", "Permanent fragment guidance; edited on main.\n");
    advanced = f.advanceMain("changes/4-later.md", "### Fixed\n\n- Later.\n");
    const pr = f.pullRecord(42);
    f.state.pulls.push(pr);
    return { status: 201, body: pr };
  };
  const result = await f.run();
  assert.deepEqual([result.outcome, result.number, result.head, result.main], ["created", 42, f.target, f.later]);
  assert.notEqual(advanced, f.later);
  assert.equal(f.state.pulls[0].base.sha, advanced, "the pull request base is the advanced main, not the fetched one");
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.remoteRefs(), `refs/heads/${BRANCH} ${f.target}\nrefs/heads/main ${advanced}`);

  // The exact opened pull request merges into the advanced main as the exact
  // backport, preserving both distinct late fragments.
  f.fetchMain();
  const tree = f.mergedTree(advanced, f.target);
  assert.equal(fragments.validateBackportTree({ repoRoot: f.work, target: f.target, n: N, base: advanced, tree }).notesSha256, f.plan.notesSha256);
  assert.equal(git(f.work, "diff-tree", "-r", "--no-renames", "--name-status", advanced, tree), "M\tCHANGELOG.md\nD\tchanges/1-one.md\nD\tchanges/2-two.md");
  assert.equal(git(f.work, "show", `${tree}:changes/3-late.md`), "### Changed\n\n- Late.");
  assert.equal(git(f.work, "show", `${tree}:changes/4-later.md`), "### Fixed\n\n- Later.");
  assert.equal(git(f.work, "show", `${tree}:changes/README.md`), "Permanent fragment guidance; edited on main.",
    "the backport merge keeps main's newer README, not the release base's");
  const merge = git(f.work, "commit-tree", tree, "-p", advanced, "-p", f.target, "-m", "merge backport");
  git(f.work, "push", "-q", f.remote, `${merge}:refs/heads/main`);
  f.fetchMain();
  const landed = await f.run();
  assert.equal(landed.outcome, "already-landed");
  assert.equal(f.state.posts.length, 1);
});

test("failed release lookup and pull request readback report status only", async (t) => {
  const lookup = fixture(t);
  lookup.state.releaseStatus = 500;
  await assert.rejects(lookup.run(), (error: Error) => {
    assert.match(error.message, /get release b5 failed: status 500; failing closed/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
  assert.equal(lookup.state.posts.length, 0);

  const readback = fixture(t);
  readback.state.pullReadStatus = 500;
  await assert.rejects(readback.run(), (error: Error) => {
    assert.match(error.message, /read of pull request #42 failed: status 500; failing closed/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
  assert.equal(readback.state.posts.length, 1);
});

// A maintainer re-runs just the failed opener: a later attempt of the same run
// that reuses the original attempt-2 plan and its successful publisher result.
const RETRY = { GITHUB_RUN_ATTEMPT: "3" };

async function refusedOnce(t: { after(fn: () => void): void }, options?: { publishedAttempt?: string }) {
  const f = fixture(t, options);
  f.state.onCreate = () => ({ status: 403, body: { message: "Resource not accessible by integration" } });
  await assert.rejects(f.run(), /status 403 .*re-run only this failed job/);
  assert.equal(refOf(f.remote, `refs/heads/${BRANCH}`), f.target);
  f.state.onCreate = undefined;
  return { ...f, stranded: f.remoteRefs() };
}

test("re-running only the opener after a refused create opens the exact pull request once without recreating the branch", async (t) => {
  const f = await refusedOnce(t);
  // A missing remote proves the retry never pushes: the exact branch stays.
  const result = await f.run(RETRY, join(f.root, "no-push.git"));
  assert.deepEqual([result.outcome, result.number, result.head, result.main], ["created", 42, f.target, f.later]);
  assert.equal(f.state.posts.length, 2, "the refused POST and exactly one successful create");
  assert.deepEqual(f.state.pulls.map((pr: any) => pr.number), [42]);
  assert.equal(f.remoteRefs(), f.stranded, "the branch was neither recreated nor moved");
  // Further retries, and a re-run of the original attempt, acknowledge it read-only.
  for (const attempt of ["3", "4", "2"]) {
    const again = await f.run({ GITHUB_RUN_ATTEMPT: attempt });
    assert.deepEqual([again.outcome, again.number], ["existing", 42], attempt);
  }
  assert.equal(f.state.posts.length, 2, "no duplicate create");
  assert.equal(f.remoteRefs(), f.stranded);
});

test("a retry refuses foreign, future, or mismatched provenance and ambiguous branch or pull request state before any POST", async (t) => {
  const f = await refusedOnce(t);
  for (const overrides of [{ GITHUB_RUN_ATTEMPT: "1" }, { ...RETRY, GITHUB_RUN_ID: "18" }, { ...RETRY, GITHUB_SHA: f.later },
    { ...RETRY, GITHUB_EVENT_NAME: "push" }, { ...RETRY, GITHUB_REF: "refs/heads/topic" }, { ...RETRY, GITHUB_REPOSITORY: "fork/pi-review-gate" }]) {
    const requests = f.state.requests;
    await assert.rejects(f.run(overrides), /release branch context rejected|release event context rejected/, JSON.stringify(overrides));
    assert.equal(f.state.requests, requests, "context failures make no API request");
  }
  const published = f.state.release!;
  const cases: Array<[string, () => void, RegExp]> = [
    ["no successful publication", () => { f.state.release = null; }, /no published release/],
    ["mutable publication", () => { f.state.release = { ...published, immutable: false }; }, /cannot verify immutable/],
    ["closed pull request", () => { f.state.pulls = [f.pullRecord(9, { state: "closed" })]; }, /\(state\)/],
    ["foreign pull request", () => { f.state.pulls = [f.pullRecord(9, { user: { login: "someone", id: 7, type: "User" } })]; }, /\(author\)/],
    ["multiple pull requests", () => { f.state.pulls = [f.pullRecord(9), f.pullRecord(10)]; }, /has 2 pull requests/],
    ["mismatched branch", () => { git(f.remote, "update-ref", `refs/heads/${BRANCH}`, f.later); }, /refusing to overwrite/],
    ["existing branch hidden on initial lookup", () => { f.state.hideBranchReads = 1; }, /Git did not confirm creating backport\/b5/],
    ["branch moved before the readback", () => { f.state.onBranchRead = (sha, read) => read === 2 ? f.later : sha; },
      /no longer reads back at the exact backport head; nothing was opened/],
  ];
  for (const [label, arrange, expected] of cases) {
    arrange();
    await assert.rejects(f.run(RETRY), expected, label);
    assert.equal(f.state.posts.length, 1, `${label}: no POST beyond the refused one`);
    Object.assign(f.state, { release: published, pulls: [], hideBranchReads: 0, onBranchRead: undefined, branchReads: 0 });
    git(f.remote, "update-ref", `refs/heads/${BRANCH}`, f.target);
    assert.equal(f.remoteRefs(), f.stranded, `${label}: remote refs restored to the stranded exact branch`);
  }
});

test("rerunning only the opener recovers an initial branch push that never landed", async (t) => {
  const f = fixture(t);
  const before = f.remoteRefs();
  await assert.rejects(f.run({}, join(f.root, "missing.git")), /creating backport\/b5 failed/);
  assert.equal(refOf(f.remote, `refs/heads/${BRANCH}`), null);
  assert.equal(f.remoteRefs(), before);
  assert.equal(f.state.posts.length, 0);

  const created = await f.run(RETRY);
  assert.deepEqual([created.outcome, created.number], ["created", 42]);
  assert.equal(refOf(f.remote, `refs/heads/${BRANCH}`), f.target);
  assert.equal(refOf(f.remote, "refs/heads/main"), f.later);
  assert.equal((await f.run({ GITHUB_RUN_ATTEMPT: "4" })).outcome, "existing");
  assert.equal(f.state.posts.length, 1, "only one pull request is opened");
});

test("a retry never recreates a deleted backport branch with a closed PR", async (t) => {
  const f = await refusedOnce(t);
  f.state.pulls = [f.pullRecord(9, { state: "closed" })];
  git(f.remote, "update-ref", "-d", `refs/heads/${BRANCH}`);
  const before = f.remoteRefs();
  await assert.rejects(f.run(RETRY), /closed pull requests are never reopened/);
  assert.equal(refOf(f.remote, `refs/heads/${BRANCH}`), null, "the deleted ref stays absent");
  assert.equal(f.remoteRefs(), before);
  assert.equal(f.state.posts.length, 1, "no POST beyond the refused one");
});

test("a retry cannot adopt a publication from another attempt of the same run", async (t) => {
  const f = await refusedOnce(t);
  // The plan was published by attempt 2; provenance claiming attempt 1 or a
  // plan claiming attempt 3 never verifies.
  const other = fixture(t, { publishedAttempt: "1" });
  await assert.rejects(other.run(RETRY), /cannot verify immutable published fold provenance/);
  assert.equal(other.state.posts.length, 0);
  assert.equal(other.remoteRefs(), `refs/heads/main ${other.later}`);
  const laterPlan = JSON.stringify({ ...f.plan, attempt: "3", branch: "release/b5-17-3" });
  await assert.rejects(f.run({ GITHUB_RUN_ATTEMPT: "3", RELEASE_BRANCH_PLAN: laterPlan }), /cannot verify immutable published fold provenance/);
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.remoteRefs(), f.stranded);
});

// Distinct-run recovery: an explicit trusted dispatch of release.yml on main,
// run 99, recovers the opener of b5 that run 17 attempt 1 published before its
// opener failed and a partial re-run skipped it. The dispatch runs at the
// current main tip, not at the release's frozen base.
const RECOVERY = { RELEASE_BRANCH_PLAN: "", BACKPORT_RELEASE_TAG: TAG, GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_RUN_ID: "99", GITHUB_RUN_ATTEMPT: "1" };

function recoveryFixture(t: { after(fn: () => void): void }, { legacyRecord = false } = {}) {
  const f = fixture(t, { publishedAttempt: "1", legacyRecord });
  git(f.work, "checkout", "-q", "--detach", f.later);
  const recover = (overrides: Record<string, string | undefined> = {}, remoteUrl?: string) =>
    f.run({ ...RECOVERY, GITHUB_SHA: f.later, ...overrides }, remoteUrl);
  return { ...f, recover };
}

// The live state: the exact backport branch at the published fold exists
// with no pull request in any state.
function strandedRecovery(t: { after(fn: () => void): void }, { legacyRecord = false } = {}) {
  const f = recoveryFixture(t, { legacyRecord });
  git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`);
  return { ...f, stranded: f.remoteRefs() };
}

test("a trusted recovery dispatch opens the missing exact backport once from the original failed attempt's verified publication", async (t) => {
  const f = strandedRecovery(t);
  // The publication is the signed six-asset record: distinct ids and digests,
  // each digest matching the bytes the API serves.
  const assets = f.state.release!.assets as Array<Record<string, any>>;
  assert.equal(assets.length, 6);
  assert.equal(new Set(assets.map((asset) => asset.id)).size, 6);
  assert.equal(new Set(assets.map((asset) => asset.digest)).size, 6);
  for (const asset of assets) assert.equal(asset.digest, `sha256:${digest(f.assetBytes.get(asset.id)!)}`, asset.name);
  assert.ok(assets.some((asset) => asset.name === "pi-review-gate-b5.apk"));
  // A missing remote proves recovery never pushes over the existing branch.
  const result = await f.recover({}, join(f.root, "no-push.git"));
  assert.deepEqual([result.outcome, result.number, result.head, result.main, result.branch], ["created", 42, f.target, f.later, BRANCH]);
  assert.deepEqual(result.recoveredFrom, { runId: "17", attempt: "1" });
  assert.deepEqual(f.state.actionsReads, ["/actions/runs/17/attempts/1", "/actions/runs/17/attempts/1/jobs"]);
  assert.deepEqual(f.state.assetDownloads, [2], "the immutable provenance asset was downloaded and digest-verified");
  assert.equal(f.state.posts.length, 1);
  assert.deepEqual({ ...f.state.posts[0], body: undefined }, { title: "Backport b5 changelog (0.1.0-dev.5)", head: BRANCH, base: "main", draft: false, body: undefined });
  assert.equal(f.remoteRefs(), f.stranded, "no branch, tag, or main write");
  // The opened pull request merges into current main as the exact backport.
  const tree = f.mergedTree(f.later, f.target);
  assert.equal(git(f.work, "diff-tree", "-r", "--no-renames", "--name-status", f.later, tree), "M\tCHANGELOG.md\nD\tchanges/1-one.md\nD\tchanges/2-two.md");

  // Repeating the dispatch, or a later attempt of it, acknowledges the exact
  // pull request read-only: no duplicate.
  for (const attempt of ["1", "2"]) {
    const again = await f.recover({ GITHUB_RUN_ATTEMPT: attempt }, join(f.root, "no-push.git"));
    assert.deepEqual([again.outcome, again.number], ["existing", 42], attempt);
  }
  assert.equal(f.state.posts.length, 1, "no duplicate create");
  assert.deepEqual(f.state.pulls.map((pr: any) => pr.number), [42]);
  assert.equal(f.remoteRefs(), f.stranded);
});

test("recovery still opens the backport of a release published with the earlier main-CI provenance shape, read-only and unchanged", async (t) => {
  const f = strandedRecovery(t, { legacyRecord: true });
  const published = JSON.stringify(f.state.release);
  assert.match(f.state.release!.body, /^- Main CI: workflow run 7 attempt 3$/m, "the published body keeps its original main CI line");
  assert.equal(JSON.parse(f.assetBytes.get(2)!.toString("utf8")).schema, "pi-review-gate-release-provenance/2");
  const result = await f.recover({}, join(f.root, "no-push.git"));
  assert.deepEqual([result.outcome, result.number, result.head], ["created", 42, f.target]);
  assert.deepEqual(result.recoveredFrom, { runId: "17", attempt: "1" });
  // Only the original release run is read back; the recorded main CI run is not.
  assert.deepEqual(f.state.actionsReads, ["/actions/runs/17/attempts/1", "/actions/runs/17/attempts/1/jobs"]);
  assert.equal(JSON.stringify(f.state.release), published, "the immutable record is never rewritten");
  assert.equal(f.remoteRefs(), f.stranded);
});

test("a plan-bound opener accepts only its own current-shape publication", async (t) => {
  const f = fixture(t, { legacyRecord: true });
  await assert.rejects(f.run(), /cannot verify immutable published fold provenance/);
  assert.equal(f.state.posts.length, 0);
  assert.deepEqual(f.state.actionsReads, []);
});

test("recovery with neither ref nor pull request creates only the exact branch and one pull request", async (t) => {
  const f = recoveryFixture(t);
  const result = await f.recover();
  assert.deepEqual([result.outcome, result.number, result.head], ["created", 42, f.target]);
  assert.equal(f.remoteRefs(), `refs/heads/${BRANCH} ${f.target}\nrefs/heads/main ${f.later}`);
  assert.equal(f.state.posts.length, 1);
  // After the backport lands, recovery reports it without any write.
  const merge = git(f.work, "commit-tree", f.mergedTree(f.later, f.target), "-p", f.later, "-p", f.target, "-m", "merge backport");
  git(f.work, "push", "-q", f.remote, `${merge}:refs/heads/main`);
  f.fetchMain();
  assert.equal((await f.recover()).outcome, "already-landed");
  assert.equal(f.state.posts.length, 1);
});

test("an untrusted or malformed recovery context refuses before any request", async (t) => {
  const f = strandedRecovery(t);
  const cases: Array<[Record<string, string | undefined>, RegExp]> = [
    ...["b05", "5", "b0", "B5", "b-5", " b5", "b5 ", "b2100000001", "b99999999999", "b5\n"].map((tag) =>
      [{ BACKPORT_RELEASE_TAG: tag }, /BACKPORT_RELEASE_TAG must be a canonical b<N>/] as [Record<string, string>, RegExp]),
    [{ RELEASE_BRANCH_PLAN: JSON.stringify(f.plan) }, /RELEASE_BRANCH_PLAN must be absent/],
    [{ GITHUB_EVENT_NAME: "schedule" }, /GITHUB_EVENT_NAME must be "workflow_dispatch"/],
    [{ GITHUB_EVENT_NAME: "push" }, /GITHUB_EVENT_NAME must be "workflow_dispatch"/],
    [{ GITHUB_EVENT_NAME: "pull_request_target" }, /GITHUB_EVENT_NAME must be "workflow_dispatch"/],
    [{ GITHUB_REF: "refs/heads/topic" }, /GITHUB_REF must be/],
    [{ GITHUB_REF_TYPE: "tag" }, /GITHUB_REF_TYPE must be/],
    [{ GITHUB_REPOSITORY: "fork/pi-review-gate" }, /GITHUB_REPOSITORY must be/],
    [{ GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release.yml@refs/heads/topic` }, /GITHUB_WORKFLOW_REF must be/],
    [{ GITHUB_WORKFLOW_REF: `fork/pi-review-gate/.github/workflows/release.yml@refs/heads/main` }, /GITHUB_WORKFLOW_REF must be/],
    [{ GITHUB_RUN_ID: "099" }, /GITHUB_RUN_ID must be/],
    [{ GITHUB_RUN_ATTEMPT: undefined }, /GITHUB_RUN_ATTEMPT must be/],
    [{ GITHUB_SHA: "not-a-sha" }, /GITHUB_SHA must be/],
    [{ GITHUB_SHA: f.base }, /exact trusted frozen main checkout/],
    [{ GITHUB_TOKEN: undefined }, /GITHUB_TOKEN/],
  ];
  for (const [overrides, expected] of cases) {
    await assert.rejects(f.recover(overrides), expected, JSON.stringify(overrides));
  }
  assert.equal(f.state.requests, 0, "context failures make no API request");
  assert.equal(f.remoteRefs(), f.stranded);

  // A dispatch commit that is not on current main is refused before any write.
  const offMain = git(f.work, "commit-tree", git(f.work, "rev-parse", `${f.later}^{tree}`), "-p", f.later, "-m", "unmerged");
  git(f.work, "checkout", "-q", "--detach", offMain);
  await assert.rejects(f.recover({ GITHUB_SHA: offMain }), /dispatch commit \(github\.sha\) is not on current main/);
  assert.equal(f.state.posts.length, 0);
  assert.equal(f.remoteRefs(), f.stranded);
});

test("recovery refuses a wrong tag, unverifiable publication, or an original run or publisher that does not match before any write", async (t) => {
  const f = strandedRecovery(t);
  const published = f.state.release!;
  const run = f.state.actionsRun;
  const jobs = f.state.actionsJobs;
  const publisher = jobs.find((job) => job.name === PUBLISHER_JOB_NAME)!;
  const withPublisher = (overrides: Record<string, unknown>) => { f.state.actionsJobs = jobs.map((job) => job === publisher ? { ...job, ...overrides } : job); };
  const cases: Array<[string, () => Record<string, string> | void, RegExp]> = [
    ["another tag", () => ({ BACKPORT_RELEASE_TAG: "b6" }), /no published release exists for b6/],
    ["draft only", () => { f.state.release = null; }, /no published release/],
    ["mutable", () => { f.state.release = { ...published, immutable: false }; }, /cannot verify immutable/],
    ["altered body", () => { f.state.release = { ...published, body: published.body.replace("- One.", "- Other.") }; }, /cannot verify immutable/],
    ["foreign tag ref", () => { f.state.tagSha = f.base; }, /cannot verify immutable|lightweight tag/],
    ["unknown fold commit", () => { f.state.release = { ...published, target_commitish: "e".repeat(40) }; }, /does not name a fold commit present/],
    ["malformed target", () => { f.state.release = { ...published, target_commitish: "main" }; }, /does not name a fold commit present/],
    ["missing assets", () => { f.state.release = { ...published, assets: published.assets.slice(1) }; }, /cannot verify immutable/],
    ["produced by this run", () => ({ GITHUB_RUN_ID: "17" }), /produced by this run/],
    ["unreadable original run", () => { f.state.actionsRunStatus = 404; }, /read of release run 17 attempt 1 failed: status 404/],
    ["other run id", () => { f.state.actionsRun = { ...run, id: 18 }; }, /\(identity\)/],
    ["other attempt", () => { f.state.actionsRun = { ...run, run_attempt: 2 }; }, /\(identity\)/],
    ["push event", () => { f.state.actionsRun = { ...run, event: "push" }; }, /\(event\)/],
    ["pull request event", () => { f.state.actionsRun = { ...run, event: "pull_request" }; }, /\(event\)/],
    ["other workflow", () => { f.state.actionsRun = { ...run, path: ".github/workflows/ci.yml" }; }, /\(workflow\)/],
    ["non-main branch", () => { f.state.actionsRun = { ...run, head_branch: "topic" }; }, /\(workflow\)/],
    ["fork repository", () => { f.state.actionsRun = { ...run, head_repository: { full_name: "fork/pi-review-gate" } }; }, /\(repository\)/],
    ["other fold parent", () => { f.state.actionsRun = { ...run, head_sha: f.later }; }, /\(fold parent\)/],
    ["still running", () => { f.state.actionsRun = { ...run, status: "in_progress", conclusion: null }; }, /\(status\)/],
    ["failed publisher", () => withPublisher({ conclusion: "failure" }), /lacks exactly one successful publisher job/],
    ["skipped publisher", () => withPublisher({ conclusion: "skipped" }), /lacks exactly one successful publisher job/],
    ["publisher in progress", () => withPublisher({ status: "in_progress", conclusion: null }), /lacks exactly one successful publisher job/],
    ["publisher of another sha", () => withPublisher({ head_sha: f.later }), /has a malformed job list; nothing was written/],
    ["publisher of another attempt", () => withPublisher({ run_attempt: 2 }), /has a malformed job list; nothing was written/],
    ["publisher without an attempt", () => withPublisher({ run_attempt: undefined }), /lacks exactly one successful publisher job/],
    ["no publisher", () => { f.state.actionsJobs = jobs.filter((job) => job !== publisher); }, /lacks exactly one successful publisher job/],
    ["duplicate publisher", () => { f.state.actionsJobs = [...jobs, { ...publisher, id: 999 }]; }, /lacks exactly one successful publisher job/],
    ["incomplete job list", () => { f.state.actionsTotal = jobs.length + 1; }, /job list of release run 17 attempt 1 failed: status 200/],
    // One valid publisher beside a malformed entry does not prove uniqueness.
    ...([["null entry", null], ["unnamed entry", { ...publisher, id: 990, name: undefined }], ["empty name", { ...publisher, id: 990, name: " " }],
      ["non-object entry", "job"], ["missing id", { ...publisher, id: undefined, name: "Other" }], ["duplicate id", { ...publisher, name: "Other" }],
      ["foreign run", { ...publisher, id: 990, name: "Other", run_id: 18 }],
      ["foreign sha", { ...publisher, id: 990, name: "Other", head_sha: f.later }],
      ["missing sha", { ...publisher, id: 990, name: "Other", head_sha: undefined }],
      ["foreign attempt", { ...publisher, id: 990, name: "Other", run_attempt: 2 }]] as Array<[string, unknown]>).map(([label, entry]) =>
      [`malformed job list: ${label}`, () => { f.state.actionsJobs = [...jobs, entry as Record<string, any>]; }, /has a malformed job list; nothing was written/] as
        [string, () => void, RegExp]),
  ];
  for (const [label, arrange, expected] of cases) {
    const overrides = arrange() ?? {};
    await assert.rejects(f.recover(overrides), expected, label);
    assert.equal(f.state.posts.length, 0, `${label}: no pull request created`);
    assert.equal(f.remoteRefs(), f.stranded, `${label}: remote refs unchanged`);
    Object.assign(f.state, { release: published, tagSha: f.target, actionsRun: run, actionsRunStatus: 200, actionsJobs: jobs, actionsTotal: undefined });
  }
  // A dispatch run of release.yml on main is an equally trusted original producer.
  f.state.actionsRun = { ...run, event: "workflow_dispatch", conclusion: "success" };
  assert.equal((await f.recover({}, join(f.root, "no-push.git"))).outcome, "created");
});

test("recovery refuses mismatched, closed, foreign, or ambiguous branch and pull request records without writing", async (t) => {
  const cases: Array<[string, (f: ReturnType<typeof recoveryFixture>) => void, RegExp]> = [
    ["mismatched branch", (f) => git(f.remote, "update-ref", `refs/heads/${BRANCH}`, f.later), /refusing to overwrite/],
    ["closed pull request on the exact branch", (f) => { git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`);
      f.state.pulls = [f.pullRecord(9, { state: "closed" })]; }, /\(state\)/],
    ["merged-elsewhere draft pull request", (f) => { git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`);
      f.state.pulls = [f.pullRecord(9, { draft: true })]; }, /\(state\)/],
    ["foreign pull request", (f) => { git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`);
      f.state.pulls = [f.pullRecord(9, { user: { login: "someone", id: 7, type: "User" } })]; }, /\(author\)/],
    ["two pull requests", (f) => { git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`);
      f.state.pulls = [f.pullRecord(9), f.pullRecord(10)]; }, /has 2 pull requests/],
    ["deleted branch with a closed pull request", (f) => { f.state.pulls = [f.pullRecord(9, { state: "closed", head: { ref: BRANCH, sha: f.target, repo: { full_name: REPO } } })]; },
      /closed pull requests are never reopened/],
    ["branch hidden on the initial lookup", (f) => { git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`); f.state.hideBranchReads = 1; },
      /Git did not confirm creating backport\/b5/],
    ["branch moved before the readback", (f) => { git(f.work, "push", "-q", f.remote, `${f.target}:refs/heads/${BRANCH}`);
      f.state.onBranchRead = (sha, read) => read === 2 ? f.later : sha; }, /no longer reads back at the exact backport head; nothing was opened/],
  ];
  for (const [label, arrange, expected] of cases) {
    const f = recoveryFixture(t);
    arrange(f);
    const before = f.remoteRefs();
    await assert.rejects(f.recover({}, join(f.root, "no-push.git")), expected, label);
    assert.equal(f.remoteRefs(), before, `${label}: remote refs unchanged`);
    assert.equal(f.state.posts.length, 0, `${label}: no pull request created`);
  }

  // A refused create is reported once, with the recovery hint, and never retried.
  const refused = strandedRecovery(t);
  refused.state.onCreate = () => ({ status: 403, body: { message: `Resource not accessible by integration ${TOKEN}` } });
  await assert.rejects(refused.recover(), (error: Error) => {
    assert.match(error.message, /status 403 .*dispatch the release workflow again with backport_tag b5/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
  assert.equal(refused.state.posts.length, 1);
  assert.equal(refused.remoteRefs(), refused.stranded);
});

test("the normal plan-bound opener ignores an empty recovery tag and refuses a recovery tag beside a plan", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run({ BACKPORT_RELEASE_TAG: TAG }), /backport recovery context rejected: .*RELEASE_BRANCH_PLAN must be absent/);
  assert.equal(f.state.requests, 0);
  const result = await f.run({ BACKPORT_RELEASE_TAG: "" });
  assert.equal(result.outcome, "created");
  assert.equal(result.recoveredFrom, undefined);
  assert.deepEqual(f.state.actionsReads, [], "the plan-bound path makes no Actions read");
  assert.equal(f.state.posts.length, 1);
});

// The shared Git template is a copy source only. Each fixture owns physically
// separate repositories, refs, buffers, and API state, so nothing one fixture
// writes can reach another fixture or the template.
test("one fixture's repositories, refs, asset bytes, and API state never reach another fixture or the shared template", async (t) => {
  const a = fixture(t);
  const b = fixture(t);
  const shared = gitTemplate();
  const originOf = (f: ReturnType<typeof fixture>) => git(f.work, "config", "--get", "remote.origin.url");
  const hasObject = (repo: string, sha: string) => {
    try { git(repo, "cat-file", "-e", sha); return true; } catch { return false; }
  };
  const sharedState = () => [git(shared.remote, "for-each-ref", "--format=%(refname) %(objectname)"),
    git(shared.work, "rev-parse", "HEAD"), git(shared.work, "rev-parse", "refs/remotes/origin/main")].join("\n");

  // Two independent roots, each work naming only its own bare remote and none
  // of them sharing an object store with the template or with each other.
  assert.notEqual(realpathSync(a.root), realpathSync(b.root));
  assert.notEqual(realpathSync(a.work), realpathSync(b.work));
  for (const f of [a, b]) {
    assert.equal(realpathSync(originOf(f)), join(realpathSync(f.root), "remote.git"), "origin is this fixture's own bare remote");
    assert.equal(existsSync(join(f.work, ".git", "objects", "info", "alternates")), false, "the checkout borrows no object store");
  }
  // The copies are byte-identical, so identical ref values prove nothing on
  // their own: every check below is a real ref, object, or buffer observation.
  assert.equal(a.base, b.base);
  assert.equal(a.target, b.target);

  // The template holds exactly the two pushed mains and the detached base.
  const pristine = sharedState();
  assert.deepEqual(pristine.split("\n"), [`refs/heads/main ${shared.later}`, shared.base, shared.later]);

  // A writes for real: a new main commit through its own seed, its fetched
  // origin ref moved to it, and the exact branch pushed to its own remote.
  const advanced = a.advanceMain("changes/5-isolation.md", "### Fixed\n\n- Isolation.\n");
  a.fetchMain();
  assert.equal(git(a.work, "rev-parse", "refs/remotes/origin/main"), advanced, "A fetched its own advanced main");
  const created = await a.run();
  assert.deepEqual([created.outcome, created.main], ["created", advanced], "A reads back its own fetched main");
  assert.equal(a.state.posts.length, 1);

  // None of it exists in B: not the branch, not the advanced main, not the
  // commit objects, and not a single API request or recorded write.
  assert.equal(b.remoteRefs(), `refs/heads/main ${b.later}`);
  assert.equal(refOf(b.remote, `refs/heads/${BRANCH}`), null, "the backport branch is absent from B's remote");
  assert.equal(git(b.work, "rev-parse", "refs/remotes/origin/main"), b.later, "B keeps the main it fetched");
  assert.equal(hasObject(b.remote, advanced), false, "A's new commit object is absent from B's remote");
  assert.equal(hasObject(b.work, advanced), false, "A's fetched objects are absent from B's checkout");
  assert.equal(hasObject(shared.remote, advanced), false, "A's new commit object is absent from the template");
  assert.deepEqual([b.state.posts, b.state.pulls, b.state.requests], [[], [], 0], "B's API state is its own");

  // The publication record and the six asset buffers are per-fixture objects.
  a.state.release!.tag_name = "b999";
  a.state.release!.assets[1].digest = `sha256:${"0".repeat(64)}`;
  a.state.release!.body = "mutated by A";
  for (const bytes of a.assetBytes.values()) bytes.fill(0x61);

  // B still verifies its own untouched publication and opens its own pull
  // request against its own branch and its own fetched main.
  const fromB = await b.run();
  assert.deepEqual([fromB.outcome, fromB.head, fromB.main], ["created", b.target, b.later]);
  assert.notEqual(b.state.release, a.state.release);
  assert.equal(b.state.release!.tag_name, TAG, "A's release mutation did not reach B");
  assert.ok(!b.state.release!.body.includes("mutated by A"), "A's body mutation did not reach B");
  assert.equal(b.assetBytes.get(3)!.toString("utf8"), `tarball for ${b.target}`, "A's buffer writes did not reach B");
  for (const asset of b.state.release!.assets as Array<Record<string, any>>) {
    assert.equal(asset.digest, `sha256:${digest(b.assetBytes.get(asset.id)!)}`, `${asset.name}: B's digests still match B's bytes`);
  }

  // And the other direction: B's branch write left A's refs where A put them.
  assert.equal(a.remoteRefs(), `refs/heads/${BRANCH} ${a.target}\nrefs/heads/main ${advanced}`, "B did not move A's refs");
  assert.equal(sharedState(), pristine, "no fixture wrote the shared template");
});
