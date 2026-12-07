"use strict";

// Pull request changelog-fragment check (read-only, no remote writes).
//
// Validates the TESTED MERGE TREE of a pull request against its event base:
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
//     event base. Any other author, branch, or tree fails closed. It needs
//     GITHUB_TOKEN and fails closed without it.
//
// A passing run here is an ordinary required test; the backport pull request
// keeps the normal approval, CI, and merge rules.
//
// The checkout must be the pull request merge commit (the default for
// pull_request events) with full history, so that the tested tree, the event
// base, and any release commit are present locally.

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { HEX40, REPOSITORY, ReleaseError, TAG_PREFIX, createApi } = require("./common.cjs");
const fragments = require("./fragments.cjs");
const { verifyPublishedFold } = require("./published-fold.cjs");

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

// The tested commit must be the merge of the exact event head into the exact
// event base, so the comparison below is the tree CI actually tested.
function resolveTestedMerge({ repoRoot, baseSha, headSha }) {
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
  if (parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha) {
    throw new ReleaseError(
      `tested checkout ${tested} is not the merge of the event head ${headSha} into the event base ${baseSha}; check out the pull request merge commit with full history`,
    );
  }
  return { tested, tree };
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
  if (baseRef !== "main" || baseRepo !== REPOSITORY) {
    stdout.write(
      `pr-candidate: base is ${JSON.stringify(baseRepo ?? null)}:${JSON.stringify(baseRef ?? null)}, not ${REPOSITORY}:main; not releasable, nothing to validate\n`,
    );
    return 0;
  }
  const baseSha = base.sha;
  const headSha = pr.head ? pr.head.sha : undefined;
  if (!HEX40.test(baseSha ?? "")) throw new ReleaseError("pull request base SHA is missing or malformed; failing closed");
  if (!HEX40.test(headSha ?? "")) throw new ReleaseError("pull request head SHA is missing or malformed; failing closed");
  const { tested, tree } = resolveTestedMerge({ repoRoot, baseSha, headSha });
  const result = fragments.validatePullRequestTrees({ repoRoot, base: baseSha, tested });

  if (result.kind === "ordinary") {
    for (const path of result.added) {
      if (!/^changes\/[1-9][0-9]*-[a-z0-9][a-z0-9._-]*\.md$/.test(path)) {
        result.problems.push(`${path}: use changes/<issue>-<description>.md for a new fragment`);
      }
    }
    if (result.problems.length > 0) {
      stderr.write("pr-candidate: changelog fragment validation failed against the event base:\n");
      for (const problem of result.problems) stderr.write(`  - ${problem}\n`);
      return 1;
    }
    stdout.write(`pr-candidate: ${result.added.length} new changelog fragment(s) validated against the event base (${result.added.join(", ")})\n`);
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
    `pr-candidate: release bot backport of published ${tag} (${releaseSha}) with verified fold provenance validated as the exact whole-tree backport of the event base (notes sha256 ${notesSha256})\n`,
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
