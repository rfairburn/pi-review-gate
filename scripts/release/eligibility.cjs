"use strict";

// Release eligibility: the target SHA must be the exact merge commit of a
// merged pull request against the scoped repository's main branch. Association
// by "any PR mentioning the commit" is NOT sufficient; direct pushes, open or
// unmerged PRs, foreign base repositories/branches, and SHAs whose merge commit
// differs from the target are all rejected. When several real merges share the
// exact target SHA the lowest PR number is chosen deterministically.
//
// The commit-associated pull request endpoint (GET /commits/{sha}/pulls)
// returns list-shaped simplified items that do NOT carry the detailed `merged`
// boolean, so every candidate is confirmed against its detailed pull request
// record (GET /pulls/{number}) before it can count as a real merge.

const fs = require("node:fs");
const {
  BASE_VERSION,
  BASELINE_SHA,
  HEX40,
  HEX64,
  REPOSITORY,
  ReleaseError,
  TAG_PREFIX,
  assertReleaseEventContext,
  createApi,
  git,
  gitBuffer,
  isReleaseBranchContext,
  sha256Buffer,
} = require("./common.cjs");
const { MAIN_CI_WORKFLOW_PATH } = require("./packaging.cjs");
const { assertTargetOnMainFirstParent, firstParentDistance } = require("./numbering.cjs");

// Validates a DETAILED pull request record. The `merged` boolean is the
// authoritative merge signal on this shape (list-shaped association items lack
// it and must never be evaluated by this function alone).
function isEligiblePullRequest(pr, target) {
  return Boolean(
    pr
      && typeof pr.number === "number"
      && pr.state === "closed"
      && pr.merged === true
      && pr.merge_commit_sha === target
      && pr.base
      && pr.base.repo
      && pr.base.repo.full_name === REPOSITORY
      && pr.base.ref === "main",
  );
}

function describeRejection(pr, target) {
  // Numbers and enum state only: pull request titles/bodies are untrusted and
  // never echoed into logs or error messages.
  const reasons = [];
  if (pr.state !== "closed") reasons.push(`state ${JSON.stringify(pr.state)}`);
  if (pr.merged !== true) reasons.push("not merged");
  if (pr.merge_commit_sha !== target) reasons.push("merge_commit_sha differs from target");
  if (!pr.base || !pr.base.repo || pr.base.repo.full_name !== REPOSITORY) reasons.push("base repository mismatch");
  if (!pr.base || pr.base.ref !== "main") reasons.push("base branch is not main");
  return `#${pr.number}: ${reasons.length > 0 ? reasons.join(", ") : "unknown"}`;
}

async function resolveEligibility({ env, fetchImpl, repoRoot, gitDir, baseline = BASELINE_SHA }) {
  if (repoRoot === undefined && gitDir === undefined) {
    throw new ReleaseError("resolveEligibility requires repoRoot or gitDir");
  }
  const context = assertReleaseEventContext(env);
  if (isReleaseBranchContext(context)) {
    throw new ReleaseError("merged-pull-request eligibility does not apply to a release branch plan; use resolveReleaseEligibility");
  }
  const { n, target, baseline: resolvedBaseline } = firstParentDistance({
    repoRoot: repoRoot ?? gitDir,
    target: context.target,
    baseline,
  });
  // Local ancestry gate before any API call: the target must be part of
  // current main's strict first-parent history (a merged commit later removed
  // from main by a rewrite is not releasable, even though its own line still
  // reaches the baseline and a real merge PR exists for it).
  assertTargetOnMainFirstParent({ repoRoot: repoRoot ?? gitDir, target });
  const api = createApi({
    fetchImpl,
    token: env.GITHUB_TOKEN,
    repository: REPOSITORY,
  });
  const associations = await api.getCommitPullRequests(target);
  const malformed = associations.filter((pr) => !pr || typeof pr.number !== "number").length;
  const numbers = [...new Set(
    associations
      .filter((pr) => pr && typeof pr.number === "number")
      .map((pr) => pr.number),
  )].sort((a, b) => a - b);
  if (numbers.length === 0) {
    throw new ReleaseError(
      associations.length === 0
        ? "no pull request is associated with this commit (direct pushes are not releasable)"
        : `commit association contains no usable pull request (${malformed} malformed item(s))`,
    );
  }
  // Confirm every candidate against its detailed record; the list-shaped
  // association alone can never establish eligibility.
  const eligibleNumbers = [];
  const rejections = [];
  for (const number of numbers) {
    const detail = await api.getPullRequest(number);
    if (!detail) {
      rejections.push(`#${number}: detailed pull request unreadable`);
      continue;
    }
    if (isEligiblePullRequest(detail, target)) {
      eligibleNumbers.push(number);
    } else {
      rejections.push(describeRejection(detail, target));
    }
  }
  if (eligibleNumbers.length === 0) {
    throw new ReleaseError(
      `no associated pull request is a real merge of ${REPOSITORY} main at the exact target SHA (${rejections.join("; ")})`,
    );
  }
  return {
    n,
    target,
    baseline: resolvedBaseline,
    tag: `${TAG_PREFIX}${n}`,
    version: `${BASE_VERSION}-dev.${n}`,
    prNumber: eligibleNumbers[0],
    prMergeCommitSha: target,
    associatedPullRequests: eligibleNumbers,
  };
}

function summarizeGITHUBOutput(eligibility) {
  return [
    `n=${eligibility.n}`,
    `tag=${eligibility.tag}`,
    `version=${eligibility.version}`,
    `target=${eligibility.target}`,
    `baseline=${eligibility.baseline}`,
    `pr=${eligibility.prNumber}`,
    "",
  ].join("\n");
}


// ---------------------------------------------------------------------------
// Exact release-branch eligibility
//
// The release-branch path never relies on pull request association. Its
// eligibility is the exact folded identity from the run's release plan,
// proven read-only against local history and the remote:
//   - base (the event SHA) and target (the fold commit) are commits present
//     locally; base is on the strict first-parent history of the FETCHED
//     origin/main (no fallback to a local branch) and on target's
//     first-parent line;
//   - the checkout HEAD is exactly the target and has no tracked
//     modifications;
//   - the fold verifier (scripts/release/fragments.cjs, loaded only on this
//     path) accepts {base, target, n} and reports the plan's notes digest;
//   - the remote release branch ref is exactly refs/heads/<plan branch> at
//     target (read-only lookup);
//   - the cited main CI run attempt is a successful push run of the CI
//     workflow on main at exactly the base (read-only lookup).
// ---------------------------------------------------------------------------
const CHANGELOG_PATH = "CHANGELOG.md";
const MAIN_CI_WORKFLOW_PATH_PATTERN = new RegExp(`^${MAIN_CI_WORKFLOW_PATH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(@.+)?$`);

// Lazy, branch-path-only dependency on the fold verifier so the legacy push
// path and its tests never load it. A missing module or export fails closed.
function loadVerifyReleaseFold() {
  let fragments;
  try {
    fragments = require("./fragments.cjs");
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND" && String(error.message).includes("fragments.cjs")) {
      throw new ReleaseError("release fold verifier (scripts/release/fragments.cjs) is unavailable; failing closed");
    }
    throw error;
  }
  if (!fragments || typeof fragments.verifyReleaseFold !== "function") {
    throw new ReleaseError("release fold verifier does not export verifyReleaseFold; failing closed");
  }
  return fragments.verifyReleaseFold;
}

function assertCommitObject(repoRoot, label, sha) {
  let type;
  try {
    type = git(["cat-file", "-t", sha], { repoRoot });
  } catch {
    throw new ReleaseError(`${label} ${sha} is not a commit (object is missing or unreadable)`);
  }
  if (type !== "commit") throw new ReleaseError(`${label} ${sha} is not a commit (git cat-file reported ${type})`);
}

function resolveFetchedMain(repoRoot) {
  const ref = "refs/remotes/origin/main";
  let sha;
  try {
    sha = git(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { repoRoot });
  } catch {
    sha = "";
  }
  if (!HEX40.test(sha)) {
    throw new ReleaseError(`cannot resolve the fetched main ref ${ref}; fetch origin/main before verifying a release branch plan`);
  }
  return { ref, sha };
}

// Exact CHANGELOG.md bytes of the pinned commit (never the working tree).
function readCommitChangelog({ repoRoot, target }) {
  if (!HEX40.test(target ?? "")) throw new ReleaseError("changelog read requires a 40-hex commit SHA");
  try {
    return gitBuffer(["cat-file", "blob", `${target}:${CHANGELOG_PATH}`], { repoRoot });
  } catch {
    throw new ReleaseError(`target ${target} has no readable ${CHANGELOG_PATH}; failing closed`);
  }
}

function assertBranchRefMatches(refJson, branch, target) {
  const expectedRef = `refs/heads/${branch}`;
  if (!refJson) throw new ReleaseError(`remote release branch ${expectedRef} does not exist; failing closed`);
  const problems = [];
  if (Array.isArray(refJson) || refJson.ref !== expectedRef) problems.push("ref name is not exact");
  if (refJson?.object?.type !== "commit") problems.push("ref does not point at a commit object");
  if (refJson?.object?.sha !== target) problems.push("ref does not point at the plan target");
  if (problems.length > 0) {
    throw new ReleaseError(`remote release branch ${expectedRef} rejected: ${problems.join(", ")}; failing closed`);
  }
}

// Read-only re-check of the remote release branch at an identity boundary.
async function assertRemoteReleaseBranch({ api, branch, target }) {
  assertBranchRefMatches(await api.getBranchRef(branch), branch, target);
}

// Field names only in diagnostics; workflow run payload values are not echoed.
function assertMainCiRun(run, { base, mainCiRunId, mainCiAttempt }) {
  const problems = [];
  if (!run || typeof run !== "object") {
    throw new ReleaseError("main CI run attempt record is unreadable; failing closed");
  }
  if (String(run.id) !== mainCiRunId) problems.push("id");
  if (String(run.run_attempt) !== mainCiAttempt) problems.push("run_attempt");
  if (run.head_sha !== base) problems.push("head_sha differs from the plan base");
  if (run.event !== "push") problems.push("event is not push");
  if (run.head_branch !== "main") problems.push("head_branch is not main");
  if (run.status !== "completed") problems.push("status is not completed");
  if (run.conclusion !== "success") problems.push("conclusion is not success");
  if (run.repository?.full_name !== REPOSITORY) problems.push("repository mismatch");
  if (run.head_repository?.full_name !== REPOSITORY) problems.push("head repository mismatch");
  if (typeof run.path !== "string" || !MAIN_CI_WORKFLOW_PATH_PATTERN.test(run.path)) problems.push("workflow is not the CI workflow");
  if (problems.length > 0) {
    throw new ReleaseError(`main CI run ${mainCiRunId} attempt ${mainCiAttempt} does not prove the plan base: ${problems.join(", ")}; failing closed`);
  }
}

async function resolveBranchEligibility({ env, fetchImpl, repoRoot, verifyFold }) {
  if (repoRoot === undefined) throw new ReleaseError("resolveBranchEligibility requires repoRoot");
  const context = assertReleaseEventContext(env);
  if (!isReleaseBranchContext(context)) {
    throw new ReleaseError("release branch eligibility requires a release branch plan context");
  }
  const { base, target, n, branch } = context;
  assertCommitObject(repoRoot, "plan base", base);
  assertCommitObject(repoRoot, "plan target", target);
  const main = resolveFetchedMain(repoRoot);
  const mainChain = git(["rev-list", "--first-parent", main.sha], { repoRoot }).split("\n");
  if (!mainChain.includes(base)) {
    throw new ReleaseError(`plan base ${base} is not on the first-parent history of ${main.ref} at ${main.sha}; failing closed`);
  }
  const targetChain = git(["rev-list", "--first-parent", target], { repoRoot }).split("\n");
  const baseIndex = targetChain.indexOf(base);
  if (baseIndex < 1) {
    throw new ReleaseError(`plan target ${target} does not descend from the plan base ${base} along its first-parent line; failing closed`);
  }
  const head = git(["rev-parse", "HEAD"], { repoRoot });
  if (head !== target) {
    throw new ReleaseError(`checkout HEAD ${head} does not match the plan target ${target}`);
  }
  if (git(["status", "--porcelain", "--untracked-files=no"], { repoRoot }) !== "") {
    throw new ReleaseError("checkout of the plan target has tracked modifications; failing closed");
  }
  const tree = git(["rev-parse", `${target}^{tree}`], { repoRoot });
  if (!HEX40.test(tree)) throw new ReleaseError("cannot resolve the plan target root tree");
  const changelogSha256 = sha256Buffer(readCommitChangelog({ repoRoot, target }));
  const fold = await (verifyFold ?? loadVerifyReleaseFold())({ repoRoot, base, target, n });
  if (!fold || typeof fold.notesSha256 !== "string" || !HEX64.test(fold.notesSha256)) {
    throw new ReleaseError("release fold verifier returned no notes digest; failing closed");
  }
  if (fold.notesSha256 !== context.notesSha256) {
    throw new ReleaseError("release fold notes digest differs from the plan notesSha256; failing closed");
  }
  const api = createApi({ fetchImpl, token: env.GITHUB_TOKEN, repository: REPOSITORY });
  await assertRemoteReleaseBranch({ api, branch, target });
  assertMainCiRun(await api.getWorkflowRunAttempt(context.mainCiRunId, context.mainCiAttempt), context);
  return {
    mode: "branch",
    n,
    target,
    base,
    tree,
    branch,
    tag: `${TAG_PREFIX}${n}`,
    version: `${BASE_VERSION}-dev.${n}`,
    notesSha256: context.notesSha256,
    changelogSha256,
    mainCiRunId: context.mainCiRunId,
    mainCiAttempt: context.mainCiAttempt,
    runId: context.runId,
    attempt: context.attempt,
    workflowRef: context.workflowRef,
    mainRef: main.ref,
    mainSha: main.sha,
  };
}

// Mode dispatcher: the legacy push path keeps resolveEligibility unchanged;
// a release branch plan context resolves through resolveBranchEligibility.
async function resolveReleaseEligibility(options) {
  const context = assertReleaseEventContext(options.env);
  if (isReleaseBranchContext(context)) {
    return resolveBranchEligibility({ env: options.env, fetchImpl: options.fetchImpl, repoRoot: options.repoRoot ?? options.gitDir, verifyFold: options.verifyFold });
  }
  return resolveEligibility(options);
}

function summarizeBranchGITHUBOutput(eligibility) {
  return [
    `n=${eligibility.n}`,
    `tag=${eligibility.tag}`,
    `version=${eligibility.version}`,
    `target=${eligibility.target}`,
    `base=${eligibility.base}`,
    `branch=${eligibility.branch}`,
    `notes_sha256=${eligibility.notesSha256}`,
    "",
  ].join("\n");
}

module.exports = {
  assertBranchRefMatches,
  assertMainCiRun,
  assertRemoteReleaseBranch,
  isEligiblePullRequest,
  loadVerifyReleaseFold,
  readCommitChangelog,
  resolveBranchEligibility,
  resolveEligibility,
  resolveReleaseEligibility,
  summarizeBranchGITHUBOutput,
  summarizeGITHUBOutput,
};

if (require.main === module) {
  resolveReleaseEligibility({
    env: process.env,
    fetchImpl: globalThis.fetch,
    repoRoot: process.cwd(),
  })
    .then((eligibility) => {
      const branch = eligibility.mode === "branch";
      const output = process.env.GITHUB_OUTPUT;
      if (output) {
        fs.appendFileSync(output, branch ? summarizeBranchGITHUBOutput(eligibility) : summarizeGITHUBOutput(eligibility));
      }
      process.stdout.write(
        branch
          ? `release eligibility verified: ${eligibility.tag} (${eligibility.version}) from ${eligibility.target} (release fold of main ${eligibility.base} on ${eligibility.branch})\n`
          : `release eligibility verified: ${eligibility.tag} (${eligibility.version}) from ${eligibility.target} via PR #${eligibility.prNumber}\n`,
      );
    })
    .catch((error) => {
      process.stderr.write(`release eligibility rejected: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
