import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule } from "./helpers/release-scripts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const REPO = "rfairburn/pi-review-gate";
const TOKEN = "fixture-token-not-a-secret";
const N = 5;
const TAG = "b5";
const BRANCH = "backport/b5";
const fragments = loadReleaseModule<any>("fragments.cjs");
const publisher = loadReleaseModule<any>("publish.cjs");
const branchPlan = loadReleaseModule<any>("branch-plan.cjs");
const { openBackportPullRequest } = loadReleaseModule<any>("backport-pr.cjs");

const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function refOf(cwd: string, ref: string): string | null {
  try { return git(cwd, "rev-parse", "--verify", "-q", ref); } catch { return null; }
}

// Seed main at `base` (two pending fragments), publish the b5 fold of base,
// then advance remote main with a late fragment. `work` is the trusted job
// checkout at base with current main fetched read-only, as the workflow does.
function fixture(t: { after(fn: () => void): void }, { publishedAttempt = "2" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "release-backport-pr-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", remote]);
  execFileSync("git", ["init", "-q", "--initial-branch=main", seed]);
  writeFileSync(join(seed, "CHANGELOG.md"), "# Changelog\n\n## [0.1.0-dev.4]\n\n- Prior build.\n\n## Previous builds\n\n- Older work.\n");
  writeFileSync(join(seed, "README.md"), "fixture\n");
  mkdirSync(join(seed, "changes"));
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
  const fetchMain = () => git(work, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  fetchMain();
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

  const { target, notesSha256 } = fragments.foldRelease({ repoRoot: work, base, n: N });
  const plan = { schema: "pi-review-gate-release-branch-plan/1", base, target, n: N, branch: "release/b5-17-2",
    runId: "17", attempt: "2", notesSha256, mainCiRunId: "7", mainCiAttempt: "3" };
  const version = "0.1.0-dev.5";
  const { notesBlock } = branchPlan.foldReleaseNotes({ repoRoot: work, target, n: N });
  const changelog = execFileSync("git", ["-C", work, "cat-file", "blob", `${target}:CHANGELOG.md`]);
  const manifest = { schema: "pi-review-gate-release-provenance/2", package: { name: "pi-review-gate", version },
    release: { tag: TAG, prerelease: true, number: N }, source: { kind: "release-branch-fold", repository: REPO, sha: target,
      tree: git(work, "rev-parse", `${target}^{tree}`), base: { ref: "refs/heads/main", sha: base }, branch: { ref: `refs/heads/release/b5-17-${publishedAttempt}` },
      changelog: { path: "CHANGELOG.md", sha256: digest(changelog) }, notes: { sha256: notesSha256, renderedSha256: digest(notesBlock) } },
    runs: { release: { repository: REPO, workflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`, id: "17", attempt: publishedAttempt },
      mainCi: { repository: REPO, workflow: ".github/workflows/ci.yml", event: "push", id: "7", attempt: "3" } } };
  const eligibility = { mode: "branch", base, target, n: N, tag: TAG, version, notesSha256, branch: `release/b5-17-${publishedAttempt}`,
    runId: "17", attempt: publishedAttempt, mainCiRunId: "7", mainCiAttempt: "3" };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const asset = { name: "provenance.json", id: 2, state: "uploaded", size: manifestBytes.length, digest: `sha256:${digest(manifestBytes)}` };
  const release: Record<string, any> = { tag_name: TAG, target_commitish: target, immutable: true, draft: false, prerelease: true,
    published_at: "2026-12-01T00:00:00Z", html_url: `https://github.com/${REPO}/releases/tag/${TAG}`,
    assets: publisher.expectedAssetNames(`pi-review-gate-${version}.tgz`, N).map((name: string) => name === asset.name ? asset : { ...asset, name }),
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
    if (method === "GET" && path === "/releases/assets/2") return reply(200, manifestBytes);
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
  return { root, remote, seed, work, base, later, target, plan, state, run, remoteRefs, fetchMain, advanceMain, mergedTree, pullRecord };
}

test("opens one exact backport at the published fold whose merge is only the published section and the consumed fragments", async (t) => {
  const { remote, work, base, later, target, state, run, remoteRefs, mergedTree } = fixture(t);
  const result = await run();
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
