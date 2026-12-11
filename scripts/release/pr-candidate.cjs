"use strict";

// Pull request changelog-fragment check (read-only, no remote writes).
//
// Validates the TESTED MERGE TREE of a pull request against its verified base:
//
//   - Ordinary pull requests add one or more new changelog fragments directly
//     under `changes/` (code, test-only, CI and fixture, docs-only, or
//     maintenance changes alike), never edit or remove an existing fragment,
//     and never edit CHANGELOG.md. No build number is predicted and a branch
//     that is merely behind main never needs a rebase: the release fold decides
//     the number later.
//   - A change that edits CHANGELOG.md or removes/changes fragments is only
//     acceptable as the release workflow's own post-publication backport: an
//     open, same-repository pull request into main authored by exactly the
//     github-actions[bot] account (numeric id 41898282, type Bot) from the
//     canonical branch `backport/bN` for the detected N, whose published
//     immutable release bN passes the shared verifyPublishedFold provenance
//     check, and whose tested tree is exactly that release's backport of the
//     verified base. Any other author, branch, or tree fails closed. It needs
//     GITHUB_TOKEN and fails closed without it.
//
// A passing run here is an ordinary required test; the backport pull request
// keeps the normal approval, CI, and merge rules.
//
// The checkout must be the pull request merge commit (the default for
// pull_request events) with full history, so that the tested tree, the base
// commit it merged into, and any release commit are present locally.
//
// The base commit is the merge commit's first parent, not the base SHA the
// event payload happens to report. GitHub records that SHA when it computes
// the event, and it can name an older commit than the branch tip the merge was
// actually built from, so stale metadata alone must never reject a valid
// candidate. The runner's own GITHUB_SHA and GITHUB_REF bind the tested tree to
// this exact event, and the exact fetched base-branch ref proves that both the
// first parent and the event base sit on that branch's first-parent history,
// the event base at or before the first parent. Nothing here falls back to a
// local branch, generic ancestry, or a mutable pull request API lookup.

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { HEX40, REPOSITORY, ReleaseError, TAG_PREFIX, createApi } = require("./common.cjs");
const fragments = require("./fragments.cjs");
const { verifyPublishedFold } = require("./published-fold.cjs");

// The intended base branch of a releasable pull request, and the only branch
// ref whose exact fetched first-parent history proves the candidate base.
const BASE_BRANCH = "main";

function boundedDetail(error) {
  const message = String((error && error.message) || error);
  return message.slice(0, 1000);
}

function gitLine(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// The exact pull request merge ref the pinned checkout is verified against.
function pullMergeRef(number) {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new ReleaseError("pull request number is missing or not a positive integer; failing closed");
  }
  return `refs/pull/${number}/merge`;
}

// The tested commit must be the merge of the exact event head into a commit of
// the intended base branch, so the comparison below is the tree CI tested and
// the base it was compared with is the base CI actually merged into.
function resolveTestedMerge({ env, repoRoot, prNumber, eventBase, headSha }) {
  let tested;
  let parents;
  let tree;
  try {
    tested = gitLine(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
    parents = gitLine(repoRoot, ["rev-list", "--parents", "-n", "1", tested]).split(" ").slice(1);
    tree = gitLine(repoRoot, ["rev-parse", "--verify", `${tested}^{tree}`]);
  } catch {
    throw new ReleaseError("unable to resolve the tested checkout commit; failing closed");
  }
  // Runner provenance: this run must have checked out its own event commit on
  // this pull request's own merge ref. Neither value is interpolated into the
  // git arguments; each is only compared with a locally resolved object id.
  const runnerSha = env.GITHUB_SHA;
  if (!HEX40.test(runnerSha ?? "")) {
    throw new ReleaseError("runner GITHUB_SHA is missing or malformed; the exact tested checkout cannot be verified; failing closed");
  }
  if (tested !== runnerSha) {
    throw new ReleaseError(`tested checkout ${tested} is not the runner's exact commit ${runnerSha}; failing closed`);
  }
  const expectedRef = pullMergeRef(prNumber);
  if (env.GITHUB_REF !== expectedRef) {
    throw new ReleaseError(`runner GITHUB_REF is ${JSON.stringify(env.GITHUB_REF ?? null)}, not the exact pull request merge ref ${expectedRef}; failing closed`);
  }
  if (parents.length !== 2) {
    throw new ReleaseError(
      `tested checkout ${tested} is not an exact two-parent merge (found ${parents.length === 0 ? "no parent" : parents.length}); check out the pull request merge commit with full history`,
    );
  }
  if (parents[1] !== headSha) {
    throw new ReleaseError(`tested checkout ${tested} second parent ${parents[1]} is not the exact event head ${headSha}; failing closed`);
  }
  const baseSha = parents[0];
  // Require the exact fetched ref to point directly to a commit; an alias is
  // not evidence of the fetched branch, even if its target has the right history.
  const branchRef = `refs/remotes/origin/${BASE_BRANCH}`;
  let listing;
  try {
    listing = gitLine(repoRoot, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)", branchRef]);
  } catch {
    throw new ReleaseError(`unable to read ${branchRef}; failing closed`);
  }
  const exact = listing.split("\n").find((line) => line.startsWith(`${branchRef}\t`));
  if (!exact) {
    throw new ReleaseError(`${branchRef} is absent from the tested checkout; the candidate base branch relationship cannot be verified; failing closed`);
  }
  const [, branchTip, branchTipType, symbolicTarget] = exact.split("\t");
  if (symbolicTarget) {
    throw new ReleaseError(`${branchRef} is a symbolic ref, not a direct fetched branch ref; failing closed`);
  }
  if (!HEX40.test(branchTip ?? "")) {
    throw new ReleaseError(`${branchRef} does not store a full lowercase object id; failing closed`);
  }
  if (branchTipType !== "commit") {
    throw new ReleaseError(`${branchRef} does not store a commit (found ${JSON.stringify(branchTipType)}); failing closed`);
  }
  // Newest first; a commit absent from this chain is not on the branch, even
  // when it is reachable from the tip through a side parent. The traversal runs
  // on the already resolved tip, so the chain is the same local snapshot the
  // branch witness names.
  let chain;
  try {
    chain = gitLine(repoRoot, ["rev-list", "--first-parent", branchTip, "--"]).split("\n").filter(Boolean);
  } catch {
    throw new ReleaseError(`unable to read the first-parent history of ${branchRef}; failing closed`);
  }
  const basePosition = chain.indexOf(baseSha);
  const eventPosition = chain.indexOf(eventBase);
  if (basePosition < 0) {
    throw new ReleaseError(`tested checkout ${tested} first parent ${baseSha} is not on the first-parent history of ${branchRef} (${branchTip}); the merge is not into the intended base branch; failing closed`);
  }
  if (eventPosition < 0) {
    throw new ReleaseError(`event base ${eventBase} is not on the first-parent history of ${branchRef} (${branchTip}); failing closed`);
  }
  if (eventPosition < basePosition) {
    throw new ReleaseError(`event base ${eventBase} is newer than the tested merge's first parent ${baseSha} on the first-parent history of ${branchRef}; failing closed`);
  }
  return { tested, tree, baseSha, branchRef, branchTip, staleBase: eventBase !== baseSha };
}

// The verified GitHub account the release workflow opens backports as.
const RELEASE_BOT = Object.freeze({ login: "github-actions[bot]", id: 41898282, type: "Bot" });

function releaseBotProblems({ pr, n }) {
  const problems = [];
  const user = pr.user && typeof pr.user === "object" ? pr.user : {};
  if (!pr.head || !pr.head.repo || pr.head.repo.full_name !== REPOSITORY) problems.push(`not a ${REPOSITORY} branch (external pull requests never qualify)`);
  if (user.login !== RELEASE_BOT.login) problems.push(`author login is not ${RELEASE_BOT.login}`);
  if (user.id !== RELEASE_BOT.id) problems.push(`author id is not ${RELEASE_BOT.id}`);
  if (user.type !== RELEASE_BOT.type) problems.push(`author type is not ${RELEASE_BOT.type}`);
  if (pr.state !== "open") problems.push("not open");
  if (!pr.head || pr.head.ref !== `backport/${TAG_PREFIX}${n}`) problems.push(`head branch is not backport/${TAG_PREFIX}${n}`);
  return problems;
}

async function runPullRequestCheck({ env, repoRoot, fetchImpl, stdout, stderr }) {
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    stdout.write("pr-candidate: not a pull_request event; nothing to validate\n");
    return 0;
  }
  let event;
  try {
    event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch (error) {
    throw new ReleaseError(`unable to read the pull request event payload: ${boundedDetail(error).slice(0, 300)}`);
  }
  const pr = (event && event.pull_request) || null;
  const base = (pr && pr.base) || null;
  const baseRef = base ? base.ref : undefined;
  const baseRepo = base && base.repo ? base.repo.full_name : undefined;
  const nonEmpty = (value) => typeof value === "string" && value !== "";
  if (!nonEmpty(baseRef) || !nonEmpty(baseRepo)) {
    throw new ReleaseError("pull request base ref or repository is missing or malformed; failing closed");
  }
  if (baseRef !== BASE_BRANCH || baseRepo !== REPOSITORY) {
    stdout.write(
      `pr-candidate: base is ${JSON.stringify(baseRepo ?? null)}:${JSON.stringify(baseRef ?? null)}, not ${REPOSITORY}:main; not releasable, nothing to validate\n`,
    );
    return 0;
  }
  const eventBase = base.sha;
  const headSha = pr.head ? pr.head.sha : undefined;
  if (!HEX40.test(eventBase ?? "")) throw new ReleaseError("pull request base SHA is missing or malformed; failing closed");
  if (!HEX40.test(headSha ?? "")) throw new ReleaseError("pull request head SHA is missing or malformed; failing closed");
  const { tested, tree, baseSha, branchRef, branchTip, staleBase } = resolveTestedMerge({
    env, repoRoot, prNumber: pr.number, eventBase, headSha,
  });
  if (staleBase) {
    stdout.write(
      `pr-candidate: event base ${eventBase} is older than the tested merge's first parent; validating against the verified base ${baseSha}, proven on the first-parent history of ${branchRef} (${branchTip})\n`,
    );
  }
  const result = fragments.validatePullRequestTrees({ repoRoot, base: baseSha, tested });

  if (result.kind === "ordinary") {
    for (const path of result.added) {
      if (!/^changes\/[1-9][0-9]*-[a-z0-9][a-z0-9._-]*\.md$/.test(path)) {
        result.problems.push(`${path}: use changes/<issue>-<description>.md for a new fragment`);
      }
    }
    if (result.problems.length > 0) {
      stderr.write("pr-candidate: changelog fragment validation failed against the verified base:\n");
      for (const problem of result.problems) stderr.write(`  - ${problem}\n`);
      return 1;
    }
    stdout.write(`pr-candidate: ${result.added.length} new changelog fragment(s) validated against the verified base (${result.added.join(", ")})\n`);
    return 0;
  }

  // Backport candidate: every requirement is checked; none is skipped when
  // metadata is unavailable.
  const problems = [...result.problems];
  if (problems.length > 0) {
    stderr.write("pr-candidate: backport candidate has invalid fragment entries:\n");
    for (const problem of problems) stderr.write(`  - ${problem}\n`);
    return 1;
  }
  const n = fragments.detectBackportBuild({ repoRoot, base: baseSha, tested });
  const tag = `${TAG_PREFIX}${n}`;
  // Identity is checked before any token use or API access.
  const identityProblems = releaseBotProblems({ pr, n });
  if (identityProblems.length > 0) {
    throw new ReleaseError(`CHANGELOG.md edits and fragment removals are only accepted as the release workflow's exact ${tag} backport: ${identityProblems.join("; ")}`);
  }
  const token = env.GITHUB_TOKEN;
  if (!token) {
    throw new ReleaseError(`backport candidate for ${tag} requires GITHUB_TOKEN to verify the published release; failing closed`);
  }
  const api = createApi({ fetchImpl, token, repository: REPOSITORY });
  const release = await api.getReleaseByTag(tag);
  if (!release || typeof release !== "object") {
    throw new ReleaseError(`no published release exists for ${tag}; only a published release backports`);
  }
  const releaseSha = release.target_commitish;
  if (!HEX40.test(releaseSha ?? "")) throw new ReleaseError(`release for ${tag} target_commitish is not an exact commit`);
  // Publication requires a nonempty string marker; the shared verifier only
  // checks that it is truthy.
  if (typeof release.published_at !== "string" || release.published_at === "") {
    throw new ReleaseError(`release for ${tag} has no valid published_at; only a published release backports`);
  }
  // Shared with release planning: lightweight tag at the exact commit,
  // published immutable prerelease, and provenance bound to the exact fold.
  try {
    await verifyPublishedFold({ api, repoRoot, release, target: releaseSha, n });
  } catch (error) {
    throw new ReleaseError(`published provenance does not match the exact ${tag} fold: ${boundedDetail(error).slice(0, 300)}`);
  }
  const { notesSha256 } = fragments.validateBackportTree({ repoRoot, target: releaseSha, n, base: baseSha, tree });
  stdout.write(
    `pr-candidate: release bot backport of published ${tag} (${releaseSha}) with verified fold provenance validated as the exact whole-tree backport of the verified base (notes sha256 ${notesSha256})\n`,
  );
  return 0;
}

async function main() {
  try {
    return await runPullRequestCheck({
      env: process.env,
      repoRoot: process.cwd(),
      fetchImpl: globalThis.fetch,
      stdout: process.stdout,
      stderr: process.stderr,
    });
  } catch (error) {
    process.stderr.write(`pr-candidate: ${boundedDetail(error)}\n`);
    return 1;
  }
}

module.exports = { main, runPullRequestCheck };

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}
