"use strict";

// Post-publication changelog backport pull request (release-branch path only).
//
// Runs after this release run attempt published b<N>, from the exact trusted
// frozen main checkout (`github.sha`) with the same RELEASE_BRANCH_PLAN as the
// other jobs and the current main tip already fetched read-only by the
// workflow into refs/remotes/origin/main. It verifies the publication with the
// shared published-fold verifier, then either reports the backport as already
// landed on that fetched main (no write) or, only after the projected merge of
// the exact published fold commit into that fetched main is a clean whole tree
// equal to the expected backport, creates only `refs/heads/backport/b<N>`
// (create-only lease) at the published fold commit itself and one non-draft
// same-repository pull request into main at that stable head. Main may keep
// advancing with ordinary merges afterwards: the head never depends on it, and
// the pull request's own CI validates the exact merge tree it tests. It never
// approves, merges, reopens, updates, deletes, or retries on its own. An exact
// existing branch plus its exact open bot pull request is acknowledged
// read-only; any other existing or ambiguous state fails closed. A failure
// leaves the immutable release untouched, and the next preflight stays blocked
// until the backport lands.
//
// A maintainer may re-run just this failed job: the later attempt of the same
// run reuses the original plan and the successful publisher's result, so the
// plan attempt may precede (never follow) the current attempt while every other
// binding and the original publisher's immutable provenance stay exact. Such
// a retry never creates the branch: it only opens the missing pull request for
// the exact branch an earlier attempt created, with one POST after a fresh
// readback.

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { HEX40, REPOSITORY, ReleaseError, assertReleaseEventContext, canonicalPositiveId, createApi, describeReleaseTransport, git, isHexSha,
  parseReleaseBranchPlan } = require("./common.cjs");
const { verifyPublishedFold } = require("./published-fold.cjs");

// The author GitHub records for a pull request created with the job token.
const BOT_IDENTITY = Object.freeze({ login: "github-actions[bot]", id: 41898282, type: "Bot" });

function requireCondition(condition, message) {
  if (!condition) throw new ReleaseError(message);
}

function exactPullProblems(pr, { branch, head }) {
  const problems = [];
  if (pr?.state !== "open" || pr.draft !== false || pr.merged === true) problems.push("state");
  if (pr?.head?.ref !== branch || pr.head.sha !== head || pr.head.repo?.full_name !== REPOSITORY) problems.push("head");
  // Main may advance after validation; only the base identity is bound here.
  if (pr?.base?.ref !== "main" || !isHexSha(pr.base.sha) || pr.base.repo?.full_name !== REPOSITORY) problems.push("base");
  if (pr?.user?.login !== BOT_IDENTITY.login || pr.user.id !== BOT_IDENTITY.id || pr.user.type !== BOT_IDENTITY.type) problems.push("author");
  if (!Number.isSafeInteger(pr?.number) || pr.html_url !== `https://github.com/${REPOSITORY}/pull/${pr.number}`) problems.push("identity");
  return problems;
}

// A fresh detailed read must show the exact open bot pull request.
async function confirmPull(api, number, expected) {
  const pr = Number.isSafeInteger(number) ? await statusOnly(`read of pull request #${number}`, api.getPullRequest(number)) : null;
  const problems = exactPullProblems(pr, expected);
  requireCondition(problems.length === 0,
    `pull request ${Number.isSafeInteger(number) ? `#${number} ` : ""}is not the exact open bot backport into main (${problems.join(", ")}); failing closed`);
  return { number: pr.number, url: pr.html_url };
}

// The shared getReleaseByTag/getPullRequest errors carry raw response text;
// this path reports only the HTTP status.
async function statusOnly(label, pending) {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    const status = /\bstatus ([0-9]{3})\b/.exec(error.message);
    throw new ReleaseError(`GitHub API ${label} failed${status ? `: status ${status[1]}` : ""}; failing closed`);
  }
}

// The exact branch-plan context, except that a later attempt of the same run
// may carry the original attempt's plan; a future, invalid, or foreign plan is
// rejected by the unchanged shared checks.
function backportContext(env) {
  let planned = null;
  try { planned = parseReleaseBranchPlan(env.RELEASE_BRANCH_PLAN).attempt; } catch { planned = null; }
  const current = typeof env.GITHUB_RUN_ATTEMPT === "string" ? canonicalPositiveId(env.GITHUB_RUN_ATTEMPT) : null;
  const retry = planned !== null && current !== null && Number(planned) < Number(current);
  const context = assertReleaseEventContext(retry ? { ...env, GITHUB_RUN_ATTEMPT: planned } : env);
  requireCondition(context.mode === "branch", "the backport job requires the exact release branch plan of this run");
  return { ...context, retry };
}

async function openBackportPullRequest({ env, repoRoot, fetchImpl = globalThis.fetch,
  remoteUrl = `https://github.com/${REPOSITORY}.git`, fragments = require("./fragments.cjs") }) {
  const context = backportContext(env);
  const { base, target, n } = context;
  const token = env.GITHUB_TOKEN;
  const boundedFetch = (url, init = {}) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const api = createApi({ fetchImpl: boundedFetch, token, repository: REPOSITORY, exactTagRefs: true });
  requireCondition(git(["rev-parse", "HEAD"], { repoRoot }) === base,
    "the backport job must run from the exact trusted frozen main checkout (github.sha)");
  const fold = fragments.foldRelease({ repoRoot, base, n });
  requireCondition(fold?.target === target && fold.notesSha256 === context.notesSha256,
    "recreated changelog fold differs from the release plan; refusing to backport");

  // Independent publication proof: published (never draft), immutable, exact
  // lightweight tag, provenance bound to the exact fold of this plan's base.
  const tag = `b${n}`;
  const release = await statusOnly(`get release ${tag}`, api.getReleaseByTag(tag));
  requireCondition(release && typeof release === "object", `no published release exists for ${tag}; drafts never backport`);
  const verified = await verifyPublishedFold({ api, repoRoot, release, target, n, fragments, expectedRun: {
    runId: context.runId, attempt: context.attempt, branch: context.branch,
    mainCiRunId: context.mainCiRunId, mainCiAttempt: context.mainCiAttempt } });
  requireCondition(verified.base === base, `published ${tag} was not folded from this plan's frozen main commit`);

  let main = null;
  try {
    main = git(["rev-parse", "--verify", "-q", "refs/remotes/origin/main^{commit}"], { repoRoot });
  } catch {
    main = null;
  }
  requireCondition(HEX40.test(main ?? ""), "current main was not fetched into refs/remotes/origin/main; failing closed");
  const branch = `backport/b${n}`;
  const head = target;
  const summary = { tag, main, branch };
  if (fragments.verifyLandedBackport({ repoRoot, target, n, main })) return { ...summary, outcome: "already-landed" };

  // Before any remote write: the projected merge of the exact published fold
  // into the fetched main must be clean and exactly the expected whole-tree
  // backport. The head is the published commit itself, so later ordinary
  // merges to main never invalidate it; the pull request CI rechecks the
  // exact tree it tests.
  let merged = null;
  try {
    merged = execFileSync("git", ["-C", repoRoot, "merge-tree", "--write-tree", "--no-messages", main, head], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 }).trim();
  } catch {
    merged = null;
  }
  requireCondition(HEX40.test(merged ?? ""),
    `published ${tag} ${head} does not merge cleanly into current main ${main}; nothing was written`);
  fragments.validateBackportTree({ repoRoot, target, n, base: main, tree: merged });
  const expected = { branch, head };
  Object.assign(summary, { head });

  const ref = `refs/heads/${branch}`;
  const exactRef = (value) => value?.ref === ref && value.object?.type === "commit" && value.object.sha === head;
  const existing = await api.getBranchRef(branch);
  const pulls = await api.listBranchPullRequests(branch);
  // Only Git's porcelain new-ref marker proves this invocation created the
  // branch: an identical existing ref is "up to date" and also exits zero.
  let createdBranch = false;
  if (existing !== null) {
    requireCondition(exactRef(existing),
      `remote ${branch} exists but is not the exact published ${tag} commit ${head}; refusing to overwrite; failing closed`);
    // A same-run retry resumes an exact branch that has no pull request in
    // any state; anything else needs its one exact open pull request.
    if (!context.retry || pulls.length > 0) {
      requireCondition(pulls.length === 1, `remote ${branch} has ${pulls.length} pull requests instead of its one exact pull request; failing closed`);
      return { ...summary, outcome: "existing", ...await confirmPull(api, pulls[0]?.number, expected) };
    }
  } else {
    requireCondition(pulls.length === 0, `pull requests already exist for ${branch} without the branch; closed pull requests are never reopened; failing closed`);
    // A retry only opens the pull request; branch creation belongs to the
    // original attempt.
    requireCondition(!context.retry, `a re-run attempt only opens the pull request for an existing exact ${branch}, which does not exist; nothing was written`);
    createdBranch = pushBranch({ env, repoRoot, remoteUrl, token, head, ref });
  }
  // One fresh readback, whether or not the push reported success.
  const written = await api.getBranchRef(branch);
  requireCondition(exactRef(written),
    existing !== null ? `${branch} no longer reads back at the exact backport head; nothing was opened; failing closed`
      : createdBranch ? `pushed ${branch} does not read back at the exact backport head; failing closed`
        : `creating ${branch} failed and it does not read back at the exact backport head; nothing was overwritten`);

  const remains = `published ${tag} is unchanged and ${branch} remains at ${head}; the next release preflight stays blocked until the backport lands on main`
    + ` (re-run only this failed job to retry opening its pull request)`;
  if (existing === null && !createdBranch) {
    const after = await api.listBranchPullRequests(branch);
    requireCondition(after.length === 1,
      `Git did not confirm creating ${branch} and there is no unique existing pull request; no pull request was opened; ${remains}`);
    return { ...summary, outcome: "existing", ...await confirmPull(api, after[0]?.number, expected) };
  }
  let created = null;
  try {
    created = await api.createPullRequest({ title: `Backport ${tag} changelog (0.1.0-dev.${n})`, head: branch, base: "main", draft: false,
      body: `Copies the exact published \`0.1.0-dev.${n}\` section of [${tag}](https://github.com/${REPOSITORY}/releases/tag/${tag}) `
        + `(\`${target}\`) into CHANGELOG.md and removes only the changelog fragments it consumed. The head is that exact published `
        + `fold commit; its merge into main \`${main}\` was validated as the exact whole-tree backport before this pull request was opened.\n` });
  } catch (error) {
    if (describeReleaseTransport(error) === null) throw error;
  }
  if (created?.status === 201) {
    const problems = exactPullProblems(created.json, expected);
    requireCondition(problems.length === 0, `created pull request is not the exact open bot backport (${problems.join(", ")}); ${remains}`);
    return { ...summary, outcome: "created", ...await confirmPull(api, created.json.number, expected) };
  }
  if (created && created.status !== 422 && created.status < 500) {
    throw new ReleaseError(`opening the backport pull request failed: status ${created.status}`
      + `${created.status === 403 ? " (the job token needs pull-requests: write and the repository must allow GitHub Actions to create pull requests)" : ""}; ${remains}`);
  }
  // Lost response, 422, or 5xx: one readback, never a second create.
  const after = await api.listBranchPullRequests(branch);
  requireCondition(after.length === 1,
    `opening the backport pull request was ambiguous (${created ? `status ${created.status}` : "no response"}) and ${after.length} pull requests read back; ${remains}`);
  return { ...summary, outcome: "created", ...await confirmPull(api, after[0]?.number, expected) };
}

// Create-only branch write: the empty lease never overwrites. The token
// reaches git only through a per-invocation header, never argv or URLs.
// Returns whether Git confirmed creating the ref; an unknown outcome is false.
function pushBranch({ env, repoRoot, remoteUrl, token, head, ref }) {
  const { GITHUB_TOKEN: _token, ...childEnv } = env;
  try {
    const output = execFileSync("git", ["-C", repoRoot, "-c", "credential.helper=", "-c", "http.followRedirects=false", "push", "--porcelain",
      "--no-follow-tags", `--force-with-lease=${ref}:`, remoteUrl, `${head}:${ref}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 90_000,
      env: { ...childEnv, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` },
    });
    return output.split("\n").some((line) => line.startsWith("*\t") && line.split("\t")[1]?.endsWith(`:${ref}`));
  } catch {
    // Read back once; an unknown write outcome does not authorize a POST.
    return false;
  }
}

async function main(env = process.env, repoRoot = process.cwd()) {
  const result = await openBackportPullRequest({ env, repoRoot });
  console.log(result.outcome === "already-landed"
    ? `The ${result.tag} changelog backport has already landed on main ${result.main}.`
    : `${result.outcome === "existing" ? "The exact" : "Opened the"} ${result.tag} changelog backport pull request: ${result.url}`);
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, `outcome=${result.outcome}\n${result.url ? `url=${result.url}\n` : ""}`);
  }
}

module.exports = { BOT_IDENTITY, exactPullProblems, openBackportPullRequest };

if (require.main === module) {
  main().catch((error) => {
    console.error(`Backport pull request failed closed: ${error instanceof ReleaseError ? error.message : "check GitHub connectivity, git, and workflow configuration"}`);
    const transport = describeReleaseTransport(error);
    if (transport) console.error(transport);
    process.exitCode = 1;
  });
}
