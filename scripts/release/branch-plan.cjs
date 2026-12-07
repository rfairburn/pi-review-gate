"use strict";

// Scheduled/dispatch preflight and branch preparation. The existing publisher
// owns tag reservation and publication; this controller never writes either.
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { API_VERSION, BASELINE_SHA, HEX40, REPOSITORY, RELEASE_BRANCH_PLAN_SCHEMA, RELEASE_BRANCH_WORKFLOW_REF,
  ReleaseError, assertReleaseEventContext, createApi, git, releaseBranchName } = require("./common.cjs");
const { assertTargetOnMainFirstParent, firstParentDistance } = require("./numbering.cjs");
const { MAIN_CI_WORKFLOW_PATH } = require("./packaging.cjs");
const { verifyPublishedFold } = require("./published-fold.cjs");

const TAG = /^b([1-9][0-9]*)$/;
const CI_JOBS = [
  "Verify (Node 22)", "Verify (Node 24)", "Verify (Node 26)", "Full suite (Node 24)",
  "Windows launcher (Node 22)", "Windows shell (Node 24)",
  "Session host alpha matrix / Windows session host alpha (Node 22)",
  "Session host alpha matrix / Windows session host alpha (Node 24)", "macOS native validation (Node 24)",
];

function requireCondition(condition, message) {
  if (!condition) throw new ReleaseError(message);
}

function number(value, name) {
  const n = typeof value === "number" ? value : Number(value);
  requireCondition(Number.isSafeInteger(n) && n > 0 && (typeof value === "number" || String(n) === value), `invalid ${name}`);
  return n;
}

function source(env, repoRoot) {
  const { GITHUB_SHA: base, GITHUB_REF: ref, GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: event } = env;
  requireCondition(repository === REPOSITORY && ref === "refs/heads/main" && env.GITHUB_REF_TYPE === "branch"
    && env.GITHUB_WORKFLOW_REF === RELEASE_BRANCH_WORKFLOW_REF && (event === "schedule" || event === "workflow_dispatch")
    && HEX40.test(base ?? "") && git(["rev-parse", "HEAD"], { repoRoot }) === base,
  "release branch preparation requires the exact trusted main checkout and schedule or dispatch context");
  return { base, runId: number(env.GITHUB_RUN_ID, "release run ID"), attempt: number(env.GITHUB_RUN_ATTEMPT, "release attempt") };
}

function tagNumber(tag) {
  return TAG.test(tag ?? "") ? number(tag.slice(1), "numbered tag") : null;
}

function localNumberedTags(repoRoot) {
  const result = git(["for-each-ref", "--format=%(refname:strip=2)", "refs/tags"], { repoRoot });
  return result.split("\n").map(tagNumber).filter((entry) => entry !== null);
}

function gitBytes(args, repoRoot) {
  return execFileSync("git", ["-C", repoRoot, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
}

async function publishedTarget({ api, release, repoRoot }) {
  const tag = release.tag_name;
  requireCondition(release.draft === false && release.prerelease === true && release.immutable === true
    && typeof release.published_at === "string" && release.published_at.length > 0,
  `${tag} is not a verified immutable prerelease; reconcile publication before continuing`);
  const ref = await api.getTag(`refs/tags/${tag}`);
  const target = ref?.object?.sha;
  requireCondition(ref?.ref === `refs/tags/${tag}` && ref.object?.type === "commit" && HEX40.test(target ?? "")
    && release.target_commitish === target && git(["rev-parse", "--verify", `refs/tags/${tag}`], { repoRoot }) === target,
  `cannot prove the exact lightweight tag and recorded source of ${tag}`);
  return target;
}

async function reconcile({ api, repoRoot, base, legacyTag, fragments, baseline = BASELINE_SHA, verifyPublication = verifyPublishedFold }) {
  const floor = tagNumber(legacyTag);
  requireCondition(floor !== null, "NUMBERED_RELEASE_LEGACY_TAG must name the approved final legacy numbered prerelease");
  const releases = await api.listReleases({ maxPages: 20 });
  const numbered = releases.map((release) => ({ release, n: tagNumber(release.tag_name) })).filter(({ n }) => n !== null);
  for (const { release, n } of numbered) {
    requireCondition(typeof release.draft === "boolean", `unknown draft state for b${n}`);
  }
  const published = numbered.filter(({ release }) => !release.draft).sort((a, b) => b.n - a.n);
  requireCondition(new Set(published.map(({ n }) => n)).size === published.length, "duplicate published numbered releases");
  const anchor = published.find(({ n }) => n === floor);
  requireCondition(anchor, `cannot find approved legacy publication ${legacyTag}`);
  const legacyTarget = await publishedTarget({ api, release: anchor.release, repoRoot });
  requireCondition(firstParentDistance({ repoRoot, target: legacyTarget, baseline }).n === floor,
    `${legacyTag} does not match legacy first-parent numbering`);
  const chain = git(["rev-list", "--first-parent", base], { repoRoot }).split("\n");
  requireCondition(chain.includes(legacyTarget), "approved legacy release is not on the frozen main first-parent history");

  const last = published[0];
  if (last.n === floor) {
    requireCondition(gitBytes(["show", `${legacyTarget}:CHANGELOG.md`], repoRoot)
      .equals(gitBytes(["show", `${base}:CHANGELOG.md`], repoRoot)),
    "main has a changelog different from the final legacy release; reconcile unshipped legacy notes before activating");
  } else {
    const target = await publishedTarget({ api, release: last.release, repoRoot });
    const tag = last.release.tag_name;
    requireCondition(!chain.includes(target), `legacy publication ${tag} is newer than the approved legacy cutoff; reconcile before continuing`);
    const { base: parent } = await verifyPublication({ api, repoRoot, release: last.release, target, n: last.n, fragments });
    requireCondition(chain.includes(parent), `published ${tag} did not branch from the frozen main history`);
    requireCondition(fragments.verifyLandedBackport({ repoRoot, target, n: last.n, main: base }),
      `Blocked before CI: published ${tag} (${target}) has no validated changelog backport on frozen main ${base}. Merge its backport first.`);
  }

  // A tag written before a lost response or failed draft is an immutable
  // reservation. Unpublished drafts/tags never consume source fragments.
  return number(1 + Math.max(floor, ...numbered.map(({ n }) => n), ...localNumberedTags(repoRoot)), "next build number");
}

async function readActions({ fetchImpl, token }, path) {
  requireCondition(typeof token === "string" && token.length > 0 && !/[\r\n]/.test(token), "release preflight needs a valid read token");
  const response = await fetchImpl(`https://api.github.com/repos/${REPOSITORY}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION },
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  requireCondition(response.status === 200, `GitHub Actions read failed: HTTP ${response.status}`);
  return response.json();
}

async function exactMainCi({ fetchImpl, token, base, waitMs = 50 * 60_000, sleep = delay, now = Date.now }) {
  const read = (path) => readActions({ fetchImpl, token }, path);
  const query = new URLSearchParams({ event: "push", branch: "main", head_sha: base, per_page: "20" });
  const deadline = now() + waitMs;
  for (;;) {
    const result = await read(`/actions/workflows/ci.yml/runs?${query}`);
    requireCondition(Array.isArray(result.workflow_runs) && result.total_count === result.workflow_runs.length && result.total_count <= 1,
      "cannot identify one authoritative exact-main CI run");
    const run = result.workflow_runs[0];
    if (run) {
      const id = number(run.id, "CI run ID");
      const attempt = number(run.run_attempt, "CI run attempt");
      requireCondition(run.event === "push" && run.head_branch === "main" && run.head_sha === base
        && (run.path === MAIN_CI_WORKFLOW_PATH || run.path === `${MAIN_CI_WORKFLOW_PATH}@refs/heads/main`) && run.head_repository?.full_name === REPOSITORY,
      "main CI run identity does not match the frozen main push");
      if (run.status === "completed") {
        requireCondition(run.conclusion === "success", `Exact main CI ${id} attempt ${attempt} concluded ${run.conclusion}; not releasing ${base}`);
        const jobs = await read(`/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
        requireCondition(jobs.total_count === CI_JOBS.length && Array.isArray(jobs.jobs)
          && jobs.jobs.length === CI_JOBS.length && new Set(jobs.jobs.map(({ name }) => name)).size === CI_JOBS.length
          && jobs.jobs.every((job) => CI_JOBS.includes(job.name) && job.head_sha === base
            && job.status === "completed" && job.conclusion === "success"),
        `Exact main CI ${id} attempt ${attempt} lacks nine successful verification jobs from that attempt`);
        const current = await read(`/actions/runs/${id}`);
        requireCondition(current.id === id && current.head_sha === base && current.run_attempt === attempt
          && current.status === "completed" && current.conclusion === "success", "exact main CI changed during verification");
        return { mainCiRunId: id, mainCiAttempt: attempt };
      }
    }
    const remaining = deadline - now();
    requireCondition(remaining > 0, `no completed exact main CI for ${base} within the bounded wait; dispatch a fresh run after verification`);
    await sleep(Math.min(20_000, remaining));
    requireCondition(now() < deadline, `no completed exact main CI for ${base} within the bounded wait; dispatch a fresh run after verification`);
  }
}

async function planRelease({ env, repoRoot, fetchImpl = globalThis.fetch, loadFragments = () => require("./fragments.cjs") }) {
  const context = source(env, repoRoot);
  if (!env.NUMBERED_RELEASE_LEGACY_TAG) return { outcome: "disabled" };
  const fragments = loadFragments();
  const { base, runId, attempt } = context;
  assertTargetOnMainFirstParent({ repoRoot, target: base });
  const boundedFetch = (url, init = {}) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const api = createApi({ token: env.GITHUB_TOKEN, repository: REPOSITORY, fetchImpl: boundedFetch });
  const n = await reconcile({ api, repoRoot, base, legacyTag: env.NUMBERED_RELEASE_LEGACY_TAG, fragments });
  requireCondition(n <= 2_100_000_000, "next build number exceeds the Android versionCode limit");
  const fold = fragments.foldRelease({ repoRoot, base, n });
  if (fold === null) return { outcome: "no-change" };
  const verification = await exactMainCi({ fetchImpl, token: env.GITHUB_TOKEN, base });
  const { target, notesSha256 } = fold;
  return { outcome: "build", plan: { schema: RELEASE_BRANCH_PLAN_SCHEMA, base, target, n, branch: releaseBranchName(n, runId, attempt),
    runId, attempt, notesSha256, ...verification } };
}

async function exactReleaseCi({ env, repoRoot, fetchImpl = globalThis.fetch }) {
  const { base, runId, attempt } = source(env, repoRoot);
  const data = await readActions({ fetchImpl, token: env.GITHUB_TOKEN }, `/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  const prefix = "Verify exact release commit / ";
  requireCondition(Array.isArray(data.jobs) && data.total_count === data.jobs.length && data.total_count < 100,
    "cannot prove the complete job list for the release attempt");
  const matrix = data.jobs.filter((job) => job.name.startsWith(prefix));
  const expected = CI_JOBS.map((name) => prefix + name);
  // Actions job metadata identifies the invoking workflow's event SHA, not the
  // checkout used by the called tests. CI independently asserts its exact checkout.
  requireCondition(matrix.length === expected.length && new Set(matrix.map(({ name }) => name)).size === expected.length
    && matrix.every((job) => expected.includes(job.name) && job.head_sha === base
      && job.status === "completed" && job.conclusion === "success"),
  "the current release attempt does not have nine successful exact-release verification jobs");
}

function pushBranch({ env, repoRoot }) {
  source(env, repoRoot);
  const token = env.GITHUB_TOKEN;
  requireCondition(typeof token === "string" && token.length > 0 && !/[\r\n]/.test(token), "release branch creation needs a valid write token");
  const plan = assertReleaseEventContext(env);
  requireCondition(plan.mode === "branch",
  "release plan is not from this run attempt; use Re-run all jobs or a fresh dispatch");
  const folded = require("./fragments.cjs").foldRelease({ repoRoot, base: plan.base, n: plan.n });
  requireCondition(folded?.target === plan.target && folded?.notesSha256 === plan.notesSha256,
    "recreated changelog fold differs from the preflight plan");
  const ref = `refs/heads/${plan.branch}`;
  // The empty lease is create-only; no branch may be overwritten. Do not
  // expose the token via URLs, argv, a persistent credential helper, or logs.
  const { GITHUB_TOKEN: _unused, ...childEnv } = env;
  execFileSync("git", ["-C", repoRoot, "-c", "credential.helper=", "-c", "http.followRedirects=false", "push", "--no-follow-tags",
    `--force-with-lease=${ref}:`, `https://github.com/${REPOSITORY}.git`, `${plan.target}:${ref}`], {
    stdio: ["ignore", "inherit", "inherit"], timeout: 90_000,
    env: { ...childEnv, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` },
  });
  return plan.target;
}

async function main(env = process.env, command = process.argv[2], repoRoot = process.cwd()) {
  if (command === "preflight") {
    const { outcome, plan } = await planRelease({ env, repoRoot });
    if (outcome === "disabled") console.log("Numbered releases are not activated: no approved legacy cutoff has been configured.");
    if (outcome === "no-change") console.log("No pending changelog fragments; not reserving a build number.");
    fs.appendFileSync(env.GITHUB_OUTPUT, `outcome=${outcome}\nattempt=${env.GITHUB_RUN_ATTEMPT}\n${plan ? `plan=${JSON.stringify(plan)}\nn=${plan.n}\n` : ""}`);
  } else if (command === "branch") {
    const target = pushBranch({ env, repoRoot });
    fs.appendFileSync(env.GITHUB_OUTPUT, `target=${target}\n`);
  } else if (command === "verify-ci") {
    await exactReleaseCi({ env, repoRoot });
  } else throw new ReleaseError("expected preflight, branch, or verify-ci");
}

module.exports = { CI_JOBS, exactMainCi, exactReleaseCi, planRelease, reconcile, pushBranch };
if (require.main === module) main().catch((error) => {
  console.error(`Release branch ${process.argv[2] === "branch" ? "creation" : "preflight"} failed closed: ${error instanceof ReleaseError ? error.message : "check GitHub connectivity, git and workflow configuration"}`);
  process.exitCode = 1;
});
