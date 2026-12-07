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
//     acceptable as a backport of a published release section. Backport mode
//     independently requires a same-repository pull request by a maintainer, a
//     lightweight tag bN whose published release is immutable, and a tested
//     tree exactly equal to that release's backport of the event base. It
//     needs GITHUB_TOKEN and fails closed without it.
//
// A passing run here is an ordinary required test. It never authorizes a
// review exception by itself: that decision belongs to the trusted operator
// command `node scripts/release/fragments.cjs verify-backport ...`, run from
// trusted main or release-tag source rather than from pull request source.
//
// The checkout must be the pull request merge commit (the default for
// pull_request events) with full history, so that the tested tree, the event
// base, and any release commit are present locally.

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { HEX40, REPOSITORY, ReleaseError, TAG_PREFIX, createApi } = require("./common.cjs");
const fragments = require("./fragments.cjs");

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
  if (!pr.head || !pr.head.repo || pr.head.repo.full_name !== REPOSITORY) {
    throw new ReleaseError(`CHANGELOG.md edits and fragment removals are only accepted as maintainer backports from ${REPOSITORY} branches; external pull requests never qualify`);
  }
  const token = env.GITHUB_TOKEN;
  if (!token) {
    throw new ReleaseError(`backport candidate for ${tag} requires GITHUB_TOKEN to verify release and maintainer identity; failing closed`);
  }
  const api = createApi({ fetchImpl, token, repository: REPOSITORY });
  const ref = await api.getTag(`refs/tags/${tag}`);
  const releaseSha = ref && ref.object ? ref.object.sha : undefined;
  if (!HEX40.test(releaseSha ?? "")) throw new ReleaseError(`tag ${tag} is missing or unreadable; only a published release backports`);
  await fragments.verifyPublishedReleaseIdentity({ api, n, releaseSha });
  await fragments.verifyMaintainerPullRequest({ pr, head: headSha, fetchImpl, token });
  const { notesSha256 } = fragments.validateBackportTree({ repoRoot, target: releaseSha, n, base: baseSha, tree });
  stdout.write(
    `pr-candidate: backport of published ${tag} (${releaseSha}) validated as the exact whole-tree backport of the event base (notes sha256 ${notesSha256}); ` +
    "this required check does not by itself authorize a review exception — that needs the trusted verify-backport command\n",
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
