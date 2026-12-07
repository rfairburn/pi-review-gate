import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule } from "./helpers/release-scripts";

const REPO = "rfairburn/pi-review-gate";
const BASE = "b".repeat(40);
const { verifyPublishedFold } = loadReleaseModule<{
  verifyPublishedFold(options: { api: { getTag(ref: string): Promise<unknown>; downloadAsset(id: number): Promise<unknown> };
    repoRoot: string; release: unknown; target: string; n: number;
    fragments: { verifyReleaseFold(input: { base: string; target: string; n: number }): { notesSha256: string } } }): Promise<unknown>;
}>("published-fold.cjs");
const { deriveReleaseNotes } = loadReleaseModule<{
  deriveReleaseNotes(input: { text: string; n: number; tag: string }): { notesBlock: string };
}>("changelog.cjs");
const { branchReleaseBody, expectedAssetNames } = loadReleaseModule<{
  branchReleaseBody(eligibility: unknown, manifest: unknown, notesBlock: string): string;
  expectedAssetNames(tarballFilename: string, n: number): string[];
}>("publish.cjs");
const { CI_JOBS, exactMainCi, exactReleaseCi, planRelease, reconcile } = loadReleaseModule<{
  CI_JOBS: string[];
  exactMainCi(options: { fetchImpl: Fetch; base: string; token: string; waitMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<unknown>;
  exactReleaseCi(options: { env: Env; repoRoot: string; fetchImpl: Fetch }): Promise<unknown>;
  planRelease(options: { env: Env; repoRoot: string; fetchImpl: Fetch }): Promise<unknown>;
  reconcile(options: { api: { listReleases(): Promise<unknown[]>; getTag(ref: string): Promise<unknown> };
    repoRoot: string; base: string; legacyTag: string; baseline: string;
    fragments: { verifyLandedBackport(input: { target: string; main: string; n: number }): boolean };
    verifyPublication(input: { release: unknown; target: string; n: number }): Promise<{ base: string }> }): Promise<number>;
}>("branch-plan.cjs");

type Env = Record<string, string>;
type Fetch = (url: string, init: { redirect: string }) => Promise<{ status: number; json: () => Promise<unknown> }>;
const exactRun = { id: 17, run_attempt: 2, head_sha: BASE, head_branch: "main", event: "push",
  status: "completed", conclusion: "success", path: ".github/workflows/ci.yml", head_repository: { full_name: REPO } };
const exactJobs = CI_JOBS.map((name) => ({ name, head_sha: BASE, status: "completed", conclusion: "success" }));

function response(body: unknown) { return { status: 200, json: async () => body }; }

function mainApi({ runs = [exactRun], jobs = exactJobs, current = exactRun }: {
  runs?: Array<Partial<typeof exactRun>>; jobs?: typeof exactJobs; current?: typeof exactRun;
} = {}): Fetch {
  return async (input, init) => {
    assert.equal(init.redirect, "error");
    const url = new URL(input);
    assert.equal(url.hostname, "api.github.com");
    const path = url.pathname.replace(`/repos/${REPO}`, "");
    if (path === "/actions/workflows/ci.yml/runs") {
      assert.equal(url.searchParams.get("head_sha"), BASE);
      assert.equal(url.searchParams.get("event"), "push");
      assert.equal(url.searchParams.get("branch"), "main");
      assert.equal(url.searchParams.has("status"), false, "never filter out a failed current attempt");
      return response({ total_count: runs.length, workflow_runs: runs });
    }
    if (path === "/actions/runs/17/attempts/2/jobs") return response({ total_count: jobs.length, jobs });
    if (path === "/actions/runs/17") return response(current);
    assert.fail(`unexpected ${path}`);
  };
}

const check = (fetchImpl: Fetch) => exactMainCi({ fetchImpl, base: BASE, token: "read-only-fixture", waitMs: 0 });

test("preflight verifies one exact main push attempt and all nine real successes", async () => {
  assert.deepEqual(await check(mainApi()), { mainCiRunId: 17, mainCiAttempt: 2 });
  await assert.rejects(check(mainApi({ runs: [] })), /bounded wait/);
  await assert.rejects(check(mainApi({ runs: [exactRun, exactRun] })), /one authoritative/);
  await assert.rejects(check(mainApi({ runs: [{ ...exactRun, head_sha: "a".repeat(40) }] })), /identity/);
  await assert.rejects(check(mainApi({ runs: [{ ...exactRun, event: "workflow_dispatch" }] })), /identity/);
  await assert.rejects(check(mainApi({ runs: [{ ...exactRun, conclusion: "failure" }] })), /concluded failure/);
  await assert.rejects(check(mainApi({ jobs: exactJobs.slice(1) })), /lacks nine/);
  await assert.rejects(check(mainApi({ jobs: [...exactJobs.slice(1), exactJobs[1]!] })), /lacks nine/);
  await assert.rejects(check(mainApi({ jobs: [{ ...exactJobs[0]!, conclusion: "skipped" }, ...exactJobs.slice(1)] })), /lacks nine/);
  await assert.rejects(check(mainApi({ current: { ...exactRun, run_attempt: 3 } })), /changed during/);
});

test("preflight waits only for the same SHA, under one elapsed deadline", async () => {
  let calls = 0;
  let clock = 0;
  const sleeps: number[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    if (url.includes("/ci.yml/runs?") && calls++ === 0) return mainApi({ runs: [] })(url, init);
    return mainApi()(url, init);
  };
  assert.deepEqual(await exactMainCi({ fetchImpl, base: BASE, token: "fixture", waitMs: 21_000,
    now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } }), { mainCiRunId: 17, mainCiAttempt: 2 });
  assert.deepEqual(sleeps, [20_000]);
});

function repo(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "release-branch-plan-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "--initial-branch=main");
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "baseline");
  const baseline = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "legacy publication");
  const legacy = git("rev-parse", "HEAD");
  git("tag", "b1", legacy);
  git("commit", "--allow-empty", "-qm", "later main");
  const base = git("rev-parse", "HEAD");
  git("checkout", "--detach", "-q", legacy);
  git("commit", "--allow-empty", "-qm", "release fold");
  const folded = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  return { root, git, baseline, legacy, base, folded };
}

function trustedEnv(base: string): Env {
  return { GITHUB_REPOSITORY: REPO, GITHUB_REF: "refs/heads/main", GITHUB_REF_TYPE: "branch", GITHUB_SHA: base,
    GITHUB_EVENT_NAME: "schedule", GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release.yml@refs/heads/main`,
    GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2", GITHUB_TOKEN: "fixture" };
}

test("cutover is opt-in and accepts no guest workflow, ref, or event", async (t) => {
  const { root, base } = repo(t);
  const fetchImpl: Fetch = async () => assert.fail("disabled release must make no remote requests");
  const env = trustedEnv(base);
  assert.deepEqual(await planRelease({ repoRoot: root, env, fetchImpl }), { outcome: "disabled" });
  const overrides: Env[] = [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_WORKFLOW_REF: "another/workflow" },
    { GITHUB_REF: "refs/heads/topic" }, { GITHUB_SHA: BASE }];
  for (const override of overrides) {
    await assert.rejects(planRelease({ repoRoot: root, env: { ...env, ...override }, fetchImpl }), /trusted main/);
  }
});

test("only the published fold gates the next build; a tag-only reservation is skipped", async (t) => {
  const { root, git, baseline, legacy, base, folded } = repo(t);
  const release = (tag_name: string, target_commitish: string, extra: Record<string, unknown> = {}) => ({ tag_name, target_commitish,
    draft: false, immutable: true, prerelease: true, published_at: "2026-01-01T00:00:00Z", ...extra });
  let releases = [release("b1", legacy)];
  const api = { listReleases: async () => releases, getTag: async (ref: string) => ({ ref,
    object: { type: "commit", sha: ref.endsWith("b1") ? legacy : folded } }) };
  let backport = false;
  const fragments = { verifyLandedBackport: (input: { repoRoot?: string; target: string; main: string; n: number }) => {
    assert.deepEqual(input, { repoRoot: root, target: folded, main: base, n: 3 });
    return backport;
  } };
  const plan = () => reconcile({ api, repoRoot: root, base, legacyTag: "b1", baseline, fragments,
    verifyPublication: async (input) => {
      assert.equal(input.target, folded);
      assert.equal(input.n, 3);
      return { base: legacy };
    } });
  assert.equal(await plan(), 2);
  git("tag", "b2", folded);
  assert.equal(await plan(), 3);
  releases = [...releases, release("b3", folded, { draft: true })];
  assert.equal(await plan(), 4, "a draft can reserve a number but must not demand a backport");
  git("tag", "b3", folded);
  releases = [releases[0]!, release("b3", folded)];
  await assert.rejects(plan(), /Blocked before CI.*b3/);
  backport = true;
  assert.equal(await plan(), 4);
  releases = [releases[0]!, release("b3", folded, { immutable: false })];
  await assert.rejects(plan(), /not a verified immutable prerelease/);
});

test("release evidence checks the current attempt and rejects neutral or missing jobs", async (t) => {
  const { root, base } = repo(t);
  const env = trustedEnv(base);
  const jobs = exactJobs.map((job) => ({ ...job, name: `Verify exact release commit / ${job.name}`, head_sha: base }));
  const run = (entries: typeof jobs) => exactReleaseCi({ env, repoRoot: root, fetchImpl: async (url) => {
    assert.match(url, /\/runs\/17\/attempts\/2\/jobs\?/);
    return response({ total_count: entries.length, jobs: entries });
  } });
  await run(jobs);
  await assert.rejects(run(jobs.slice(1)), /does not have nine/);
  await assert.rejects(run([{ ...jobs[0]!, conclusion: "neutral" }, ...jobs.slice(1)]), /does not have nine/);
});

test("published fold verification binds the remote immutable asset and displayed notes to the exact repository tree", async (t) => {
  const { root, git, base } = repo(t);
  const n = 3;
  const tag = "b3";
  const version = "0.1.0-dev.3";
  const text = "# Changelog\n\n## [0.1.0-dev.3]\n\n- Fixture release.\n\n## Previous builds\n\n- Older work.\n";
  writeFileSync(join(root, "CHANGELOG.md"), text);
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "fold fixture");
  const target = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
  const notesSha256 = digest("fixture fold");
  const { notesBlock } = deriveReleaseNotes({ text, n, tag });
  const manifest = { schema: "pi-review-gate-release-provenance/2", package: { name: "pi-review-gate", version },
    release: { tag, prerelease: true, number: n }, source: { kind: "release-branch-fold", repository: REPO, sha: target, tree,
      base: { ref: "refs/heads/main", sha: base }, branch: { ref: "refs/heads/release/b3-9-1" },
      changelog: { path: "CHANGELOG.md", sha256: digest(text) }, notes: { sha256: notesSha256, renderedSha256: digest(notesBlock) } },
    runs: { release: { repository: REPO, workflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`, id: "9", attempt: "1" },
      mainCi: { repository: REPO, workflow: ".github/workflows/ci.yml", event: "push", id: "7", attempt: "2" } } };
  const body = branchReleaseBody({ mode: "branch", base, target, n, tag, version, notesSha256,
    branch: "release/b3-9-1", runId: "9", attempt: "1", mainCiRunId: "7", mainCiAttempt: "2" }, manifest, notesBlock);
  const buffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const asset = { name: "provenance.json", id: 2, state: "uploaded", size: buffer.length, digest: `sha256:${digest(buffer)}` };
  const assets = expectedAssetNames(`pi-review-gate-${version}.tgz`, n).map((name) => name === asset.name ? asset : { ...asset, name });
  const release = { tag_name: tag, target_commitish: target, immutable: true, draft: false, prerelease: true,
    published_at: "2026-01-01T00:00:00Z", assets, body };
  const api = { getTag: async (ref: string) => ({ ref, object: { type: "commit", sha: target } }), downloadAsset: async (id: number) => {
    assert.equal(id, 2); return { status: 200, buffer };
  } };
  const verify = (record: typeof release) => verifyPublishedFold({ api, repoRoot: root, release: record, target, n,
    fragments: { verifyReleaseFold: (input) => {
      assert.deepEqual(input, { repoRoot: root, base, target, n });
      return { notesSha256 };
    } } });
  assert.deepEqual(await verify(release), { base, target });
  await assert.rejects(verify({ ...release, draft: true }), /cannot verify immutable/);
  await assert.rejects(verify({ ...release, assets: [] }), /cannot verify immutable/);
  await assert.rejects(verify({ ...release, body: body.replace("- Fixture release.", "- Unrelated notes.") }), /cannot verify immutable/);
  await assert.rejects(verify({ ...release, assets: assets.map((item) => item === asset ? { ...asset, digest: `sha256:${"0".repeat(64)}` } : item) }), /cannot verify immutable/);
});
