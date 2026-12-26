import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule, projectRoot, reuseGitObjectAnswers, withEveryGitCall } from "./helpers/release-scripts";
import type { ChangelogModule } from "./helpers/release-scripts";
import type { FileSpec } from "./helpers/release-fragments-repo";
import {
  BASE_CHANGELOG,
  blobAt,
  cleanEnv,
  commitFiles,
  commitTree,
  fakeFetch,
  git,
  maintainerPr,
  sha256,
  treeOf,
  withRepo,
  withRepoAsync,
} from "./helpers/release-fragments-repo";

// Tests for the pull request changelog-fragment check
// (scripts/release/pr-candidate.cjs). The tested tree is the pull request
// merge commit and is compared with its verified base — the merge's first
// parent, proven on the exact fetched `refs/remotes/origin/main` first-parent
// history, which is what GitHub merged into even when the event payload still
// reports an older base SHA: ordinary pull requests add fragments (no
// build-number prediction, no rebase needed), and CHANGELOG.md edits or
// fragment removals are accepted only as the release workflow's own exact bot
// backport of a published immutable release whose fold provenance verifies
// through the real shared helper. GitHub metadata is
// a deterministic read-only fake; no network, no remote mutation.

const SCRIPT = join(projectRoot(), "scripts", "release", "pr-candidate.cjs");
const REPO = "rfairburn/pi-review-gate";

interface Writer {
  text: string;
  write(chunk: string): boolean;
}

reuseGitObjectAnswers();
const prc = loadReleaseModule<{
  runPullRequestCheck(options: {
    env: Record<string, string | undefined>;
    repoRoot: string;
    fetchImpl: unknown;
    stdout: Writer;
    stderr: Writer;
  }): Promise<number>;
}>("pr-candidate.cjs");
const fragments = loadReleaseModule<{
  foldRelease(o: { repoRoot: string; base: string; n: number }): { target: string; notesSha256: string } | null;
  expectedBackportTree(o: { repoRoot: string; target: string; n: number; main: string }): { tree: string };
  verifyLandedBackport(o: { repoRoot: string; target: string; n: number; main: string }): boolean;
  validateBackportTree(o: { repoRoot: string; target: string; n: number; base: string; tree: string }): { notesSha256: string };
  verifyReleaseFold(o: { repoRoot: string; base: string; target: string; n: number }): { notesSha256: string };
}>("fragments.cjs");
const changelog = loadReleaseModule<ChangelogModule>("changelog.cjs");
const branchPublisher = loadReleaseModule<{
  branchReleaseBody(eligibility: unknown, manifest: unknown, notesBlock: string): string;
  expectedAssetNames(tarball: string, n: number): string[];
}>("publish.cjs");
const branchPackaging = loadReleaseModule<{
  BRANCH_PROVENANCE_SCHEMA: string;
  buildBranchProvenance(input: Record<string, unknown>): unknown;
}>("packaging.cjs");

const A = "### Fixed\n\n- Alpha.\n";
const B = "### Changed\n\n- Beta.\n";
const C = "### Added\n\n- Gamma.\n";

function writer(): Writer {
  return { text: "", write(chunk: string) { this.text += chunk; return true; } };
}

// maintainerPr()'s pull request number: the exact merge ref this event's
// checkout must carry.
const PR_NUMBER = 7;

interface Runner {
  sha?: string | null;
  ref?: string | null;
}

// The runner identity a real pull_request run carries: its own event commit
// (the synthetic merge) on this pull request's merge ref.
function runnerEnv(root: string, runner: Runner = {}): Record<string, string> {
  const env: Record<string, string> = {};
  const sha = runner.sha === undefined ? git(root, "rev-parse", "HEAD") : runner.sha;
  const ref = runner.ref === undefined ? `refs/pull/${PR_NUMBER}/merge` : runner.ref;
  if (sha !== null) env.GITHUB_SHA = sha;
  if (ref !== null) env.GITHUB_REF = ref;
  return env;
}

function prEvent(baseSha: string, headSha: string, overrides: { baseRef?: string; baseRepo?: string; headRepo?: string; pr?: Record<string, unknown> } = {}) {
  return {
    pull_request: {
      ...maintainerPr(headSha, { head: { sha: headSha, repo: { full_name: overrides.headRepo ?? REPO } } }),
      base: { sha: baseSha, ref: overrides.baseRef ?? "main", repo: { full_name: overrides.baseRepo ?? REPO } },
      ...overrides.pr,
    },
  };
}

// Point HEAD of the synthetic checkout at the merge of `head` into `base`,
// as the pull_request checkout does, and pin the exact fetched base-branch ref
// to `originMain` (the base itself unless a fixture needs a main tip that has
// advanced past it). Returns the merge commit.
function checkoutMerge(root: string, base: string, head: string, originMain = base): string {
  pinOriginMain(root, originMain);
  const tree = git(root, "merge-tree", "--write-tree", base, head);
  const merge = commitTree(root, tree, [base, head], `Merge ${head} into ${base}`);
  git(root, "update-ref", "refs/heads/main", merge);
  return merge;
}

function pinOriginMain(root: string, sha: string): void {
  git(root, "update-ref", "refs/remotes/origin/main", sha);
}

async function runCheck(root: string, event: unknown, options: { token?: string; fetchImpl?: unknown; runner?: Runner } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-pr-candidate-event-"));
  try {
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify(event));
    const stdout = writer();
    const stderr = writer();
    let status: number;
    try {
      status = await prc.runPullRequestCheck({
        env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_TOKEN: options.token, ...runnerEnv(root, options.runner) },
        repoRoot: root,
        fetchImpl: options.fetchImpl ?? (() => { throw new Error("unexpected API call"); }),
        stdout,
        stderr,
      });
    } catch (error) {
      status = 1;
      stderr.write(String((error as Error).message));
    }
    return { status, stdout: stdout.text, stderr: stderr.text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCliProcess(cwd: string, opts: { eventName?: string; event?: unknown; runner?: Runner }) {
  const dir = mkdtempSync(join(tmpdir(), "release-pr-candidate-run-"));
  try {
    const eventPath = join(dir, "event.json");
    if (opts.event !== undefined) writeFileSync(eventPath, JSON.stringify(opts.event));
    // Retain real CLI process-boundary checks for skip, thrown-refusal, and
    // returned-refusal paths; remaining cases use the in-process asynchronous
    // entry point to avoid repeated Node startup costs.
    // A real GitHub Actions runner already carries GITHUB_SHA and GITHUB_REF.
    // Drop them, so the values a case leaves out are really absent.
    const inherited = cleanEnv();
    delete inherited.GITHUB_SHA;
    delete inherited.GITHUB_REF;
    const res = spawnSync(process.execPath, [SCRIPT], {
      cwd,
      encoding: "utf8",
      env: { ...inherited, GITHUB_EVENT_NAME: opts.eventName ?? "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_TOKEN: "", ...runnerEnv(cwd, opts.runner) },
    });
    return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runCli(cwd: string, opts: { eventName?: string; event?: unknown; runner?: Runner }) {
  const dir = mkdtempSync(join(tmpdir(), "release-pr-candidate-run-"));
  try {
    const eventPath = join(dir, "event.json");
    if (opts.event !== undefined) writeFileSync(eventPath, JSON.stringify(opts.event));
    const inherited = cleanEnv();
    delete inherited.GITHUB_SHA;
    delete inherited.GITHUB_REF;
    const stdout = writer();
    const stderr = writer();
    let status: number;
    try {
      status = await prc.runPullRequestCheck({
        env: {
          ...inherited,
          GITHUB_EVENT_NAME: opts.eventName ?? "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_TOKEN: "",
          ...runnerEnv(cwd, opts.runner),
        },
        repoRoot: cwd,
        fetchImpl: () => { throw new Error("unexpected API call"); },
        stdout,
        stderr,
      });
    } catch (error) {
      status = 1;
      stderr.write(`pr-candidate: ${String((error as Error).message ?? error)}\n`);
    }
    return { status, stdout: stdout.text, stderr: stderr.text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seed(root: string): string {
  return commitFiles(root, { "CHANGELOG.md": BASE_CHANGELOG, "README.md": "readme\n", "changes/a.md": A }, "base");
}

// --- CLI event handling (spawned and in-process) -------------------------------------------

test("non-pull-request events and non-main bases skip without failing", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const push = runCliProcess(root, { eventName: "push", event: prEvent(base, base) });
    assert.equal(push.status, 0);
    assert.match(push.stdout, /not a pull_request event/);
    const develop = await runCli(root, { event: prEvent(base, base, { baseRef: "develop" }) });
    assert.equal(develop.status, 0);
    assert.match(develop.stdout, /not releasable/);
    const other = await runCli(root, { event: prEvent(base, base, { baseRepo: "someone/else" }) });
    assert.equal(other.status, 0);
    assert.match(other.stdout, /not releasable/);
  });
});

test("malformed SHAs, a missing payload, or a non-merge checkout fail closed", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const head = commitFiles(root, { "changes/b.md": B }, "pr");
    const badBase = await runCli(root, { event: prEvent("nope", head) });
    assert.equal(badBase.status, 1);
    assert.match(badBase.stderr, /base SHA is missing or malformed/);
    const badHead = await runCli(root, { event: prEvent(base, "nope") });
    assert.equal(badHead.status, 1);
    assert.match(badHead.stderr, /head SHA is missing or malformed/);
    const missing = await runCli(root, {});
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /unable to read the pull request event payload/);
    // A parseable payload without well-formed base metadata never skips.
    for (const event of [{}, { pull_request: { head: { sha: head } } }, { pull_request: { base: { sha: base, ref: "main" } } },
      { pull_request: { base: { sha: base, ref: "", repo: { full_name: REPO } } } }, { pull_request: { base: { sha: base, ref: ["main"], repo: { full_name: REPO } } } },
      { pull_request: { base: { sha: base, ref: "main", repo: { full_name: 7 } } } }]) {
      const malformed = await runCli(root, { event });
      assert.equal(malformed.status, 1, malformed.stdout);
      assert.match(malformed.stderr, /base ref or repository is missing or malformed/);
    }
    // HEAD is the pull request head itself, not the tested merge. Exercise the
    // real CLI's thrown-refusal path so main() must propagate a nonzero exit.
    const notMerge = runCliProcess(root, { event: prEvent(base, head) });
    assert.equal(notMerge.status, 1);
    assert.match(notMerge.stderr, /^pr-candidate: .*is not an exact two-parent merge/m);
  });
});

// --- Ordinary pull requests ----------------------------------------------------

test("an ordinary pull request behind main validates its new fragment without a rebase", async () => {
  await withRepoAsync(async (root) => {
    const oldMain = seed(root);
    const head = commitFiles(root, { "changes/898-feature-c.md": C, "src/feature.ts": "x\n" }, "pr C");
    git(root, "update-ref", "refs/heads/main", oldMain);
    git(root, "reset", "-q", "--hard", oldMain);
    const newMain = commitFiles(root, { "changes/b.md": B }, "other PR B");
    checkoutMerge(root, newMain, head);
    const res = await runCli(root, { event: prEvent(newMain, head) });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /1 new changelog fragment\(s\) validated against the verified base \(changes\/898-feature-c\.md\)/);
  });
});

test("new ordinary fragments use the issue and description, without renaming existing fragments", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const head = commitFiles(root, { "changes/pr-7-feature.md": B }, "incorrect name");
    checkoutMerge(root, base, head);
    const res = await runCli(root, { event: prEvent(base, head) });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /use changes\/<issue>-<description>\.md/);
  });
});

test("ordinary PR CI accepts a distinct or reused fragment name after the exact backport", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const consumed = "changes/898-first.md";
    const pending = "changes/898-second.md";
    const first = commitFiles(root, { [consumed]: B }, "first PR");
    checkoutMerge(root, base, first);
    assert.equal((await runCli(root, { event: prEvent(base, first) })).status, 0);
    git(root, "reset", "-q", "--hard", base);
    const second = commitFiles(root, { [pending]: C }, "second PR");
    checkoutMerge(root, base, second);
    assert.equal((await runCli(root, { event: prEvent(base, second) })).status, 0);
    git(root, "reset", "-q", "--hard", base);
    const collision = commitFiles(root, { [consumed]: C }, "PR reusing the first fragment's name");

    const n = 5;
    const { target } = fragments.foldRelease({ repoRoot: root, base: first, n })!;
    const { tree } = fragments.expectedBackportTree({ repoRoot: root, target, n, main: first });
    const backport = commitTree(root, tree, [first], "backport b5");
    const integrated = checkoutMerge(root, backport, second);
    assert.equal(git(root, "show", `${integrated}:${pending}`), C.trimEnd());
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target, n, main: integrated }), true);

    const reused = checkoutMerge(root, backport, collision);
    const checkedOnFreshBase = await runCli(root, { event: prEvent(backport, collision) });
    assert.equal(checkedOnFreshBase.status, 0, checkedOnFreshBase.stderr);
    assert.equal(git(root, "show", `${reused}:${consumed}`), C.trimEnd());
    assert.equal(git(root, "show", `${reused}:CHANGELOG.md`), git(root, "show", `${backport}:CHANGELOG.md`));
  });
});

test("an ordinary pull request without a fragment, or with an unsafe fragment, fails", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const head = commitFiles(root, { "src/feature.ts": "x\n" }, "no fragment");
    checkoutMerge(root, base, head);
    // A returned status 1 must also cross the real CLI's process boundary.
    const res = runCliProcess(root, { event: prEvent(base, head) });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /add a changelog fragment changes\/<name>\.md/);

    git(root, "reset", "-q", "--hard", base);
    const unsafe = commitFiles(root, { "changes/b.md": "- note <details>\n" }, "unsafe");
    checkoutMerge(root, base, unsafe);
    const bad = await runCli(root, { event: prEvent(base, unsafe) });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /raw HTML/);
  });
});

test("the permanent changes/README.md never satisfies or breaks the fragment requirement", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    // A README-only PR is an ordinary docs change with no fragment: it fails
    // with the missing-fragment problem, never as a backport candidate.
    const readmeHead = commitFiles(root, { "changes/README.md": "# Fragments\n\nGuidance.\n" }, "README only");
    checkoutMerge(root, base, readmeHead);
    const only = await runCli(root, { event: prEvent(base, readmeHead) });
    assert.equal(only.status, 1);
    assert.match(only.stderr, /add a changelog fragment/);
    assert.doesNotMatch(only.stderr, /backport/);
    // README plus a valid issue-named fragment passes with only the fragment
    // counted; the README is not listed as a new fragment.
    git(root, "reset", "-q", "--hard", base);
    const bothHead = commitFiles(root, { "changes/README.md": "# Fragments\n\nGuidance.\n", "changes/898-readme-docs.md": C }, "README + fragment");
    checkoutMerge(root, base, bothHead);
    const both = await runCli(root, { event: prEvent(base, bothHead) });
    assert.equal(both.status, 0, both.stderr);
    assert.match(both.stdout, /1 new changelog fragment\(s\) validated against the verified base \(changes\/898-readme-docs\.md\)/);
    // With the README already on the base, editing only it stays an ordinary
    // fragmentless change — not a backport candidate.
    git(root, "reset", "-q", "--hard", base);
    const readmeBase = commitFiles(root, { "changes/README.md": "# Fragments\n\nGuidance.\n" }, "README lands");
    git(root, "reset", "-q", "--hard", readmeBase);
    const editHead = commitFiles(root, { "changes/README.md": "# Fragments\n\nGuidance, edited.\n" }, "README edited");
    checkoutMerge(root, readmeBase, editHead);
    const edited = await runCli(root, { event: prEvent(readmeBase, editHead) });
    assert.equal(edited.status, 1);
    assert.match(edited.stderr, /add a changelog fragment/);
    assert.doesNotMatch(edited.stderr, /backport/);
  });
});

test("editing an existing fragment or CHANGELOG.md is never accepted as an ordinary change", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const edited = commitFiles(root, { "changes/a.md": `${A}- edited\n`, "changes/b.md": B }, "edit A");
    checkoutMerge(root, base, edited);
    const res = await runCheck(root, prEvent(base, edited), { token: "t" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /direct CHANGELOG\.md edits are not allowed/);

    git(root, "reset", "-q", "--hard", base);
    const direct = commitFiles(root, { "CHANGELOG.md": `${BASE_CHANGELOG}\n- direct edit\n`, "changes/b.md": B }, "direct");
    checkoutMerge(root, base, direct);
    const res2 = await runCheck(root, prEvent(base, direct), { token: "t" });
    assert.equal(res2.status, 1);
    assert.match(res2.stderr, /direct CHANGELOG\.md edits are not allowed/);
  });
});

// --- Stale event base metadata (issue #981) ----------------------------------

interface StaleBase {
  eventBase: string;
  base: string;
  tip: string;
  head: string;
  merge: string;
}

// The shape GitHub produced for PR #973: the event reports `main` at A while
// the synthetic merge it checked out has first parent B — a newer `main`
// commit — and second parent the exact event head. `main` then advanced past B,
// so the fetched ref's tip is a third commit and the candidate base is proven
// without requiring it to be current.
function staleBaseFixture(root: string, headFiles: Record<string, FileSpec>): StaleBase {
  const eventBase = commitFiles(root, { "CHANGELOG.md": BASE_CHANGELOG, "README.md": "readme\n", "changes/a.md": A }, "A");
  const head = commitFiles(root, headFiles, "pull request head based on A");
  git(root, "update-ref", "refs/heads/main", eventBase);
  git(root, "reset", "-q", "--hard", eventBase);
  const base = commitFiles(root, { "changes/970-late.md": B, "src/late.ts": "late\n" }, "B merged after the event was computed");
  const tip = commitFiles(root, { "changes/c.md": C }, "main tip advanced past B");
  const merge = checkoutMerge(root, base, head, tip);
  return { eventBase, base, tip, head, merge };
}

test("an event base older than the merge's first parent validates the tree CI tested", async () => {
  await withRepoAsync(async (root) => {
    const f = staleBaseFixture(root, { "changes/981-stale-base.md": B, "src/feature.ts": "x\n" });
    const res = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`validating against the verified base ${f.base}, proven on the first-parent history of refs/remotes/origin/main \\(${f.tip}\\)`));
    assert.match(res.stdout, /1 new changelog fragment\(s\) validated against the verified base \(changes\/981-stale-base\.md\)/);
    // Stale metadata is an ordinary required test: no API call is added.
    const offline = await runCheck(root, prEvent(f.eventBase, f.head), { fetchImpl: UNEXPECTED_API });
    assert.equal(offline.status, 0, offline.stderr);
    assert.doesNotMatch(offline.stderr, /unexpected API call/);
  });
});

test("the verified base, not the stale event base, is what fragments are compared with", async () => {
  await withRepoAsync(async (root) => {
    // The head adds the very fragment B itself introduced, byte for byte.
    // Measured against the event base A that path is a brand-new fragment; measured
    // against the verified base B it is already there, so the candidate has no
    // fragment of its own and is refused. Only B being the base can tell these
    // apart, and the identical head against its own matching base passes.
    const f = staleBaseFixture(root, { "changes/970-late.md": B, "src/feature.ts": "x\n" });
    const stale = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(stale.status, 1, stale.stdout);
    assert.match(stale.stderr, /add a changelog fragment changes\/<name>\.md/);
    // Matching-base control: the same tested merge against A is an ordinary
    // addition of that same path.
    checkoutMerge(root, f.eventBase, f.head);
    const matching = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(matching.status, 0, matching.stderr);
    assert.match(matching.stdout, /1 new changelog fragment\(s\) validated/);
  });
});

test("an invalid ordinary candidate still fails in the stale event base scenario", async () => {
  await withRepoAsync(async (root) => {
    const missing = staleBaseFixture(root, { "src/feature.ts": "x\n" });
    const noFragment = await runCli(root, { event: prEvent(missing.eventBase, missing.head) });
    assert.equal(noFragment.status, 1, noFragment.stdout);
    assert.match(noFragment.stderr, /add a changelog fragment changes\/<name>\.md/);
  });
  await withRepoAsync(async (root) => {
    const unsafe = staleBaseFixture(root, { "changes/981-unsafe.md": "- note <details>\n" });
    const bad = await runCli(root, { event: prEvent(unsafe.eventBase, unsafe.head) });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /raw HTML/);
  });
  await withRepoAsync(async (root) => {
    const direct = staleBaseFixture(root, { "CHANGELOG.md": `${BASE_CHANGELOG}\n- direct edit\n`, "changes/981-note.md": C });
    const edited = await runCli(root, { event: prEvent(direct.eventBase, direct.head) });
    assert.equal(edited.status, 1, edited.stdout);
    assert.match(edited.stderr, /direct CHANGELOG\.md edits are not allowed/);
  });
});

test("missing or mismatched runner provenance fails closed", async () => {
  await withRepoAsync(async (root) => {
    const f = staleBaseFixture(root, { "changes/981-runner.md": B });
    const event = prEvent(f.eventBase, f.head);
    const expectFail = async (runner: Runner, pattern: RegExp) => {
      const res = await runCli(root, { event, runner });
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, pattern);
    };
    await expectFail({ sha: null }, /runner GITHUB_SHA is missing or malformed/);
    await expectFail({ sha: "" }, /runner GITHUB_SHA is missing or malformed/);
    await expectFail({ sha: "main" }, /runner GITHUB_SHA is missing or malformed/);
    await expectFail({ sha: f.base }, /is not the runner's exact commit/);
    await expectFail({ ref: null }, /not the exact pull request merge ref/);
    await expectFail({ ref: "" }, /not the exact pull request merge ref/);
    await expectFail({ ref: "refs/heads/main" }, /not the exact pull request merge ref/);
    await expectFail({ ref: `refs/pull/${PR_NUMBER}/head` }, /not the exact pull request merge ref/);
    await expectFail({ ref: `refs/pull/${PR_NUMBER + 1}/merge` }, /not the exact pull request merge ref/);
    // The merge ref is derived from the event's own pull request number, which
    // must be a real positive integer before any ref is compared.
    for (const number of [undefined, null, 0, -7, "7", 1.5]) {
      const res = await runCli(root, { event: prEvent(f.eventBase, f.head, { pr: { number } }) });
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, /pull request number is missing or not a positive integer/);
    }
  });
});

test("a wrong head, merge shape, or missing fetched branch fails closed", async () => {
  await withRepoAsync(async (root) => {
    const f = staleBaseFixture(root, { "changes/981-shape.md": B });
    const wrongHead = await runCli(root, { event: prEvent(f.eventBase, f.base) });
    assert.equal(wrongHead.status, 1, wrongHead.stdout);
    assert.match(wrongHead.stderr, /second parent .* is not the exact event head/);

    // The head itself, not a merge: one parent.
    git(root, "update-ref", "refs/heads/main", f.head);
    const single = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(single.status, 1, single.stdout);
    assert.match(single.stderr, /is not an exact two-parent merge \(found 1\)/);

    // Three parents is not a pull request merge either.
    const triple = commitTree(root, treeOf(root, f.merge), [f.base, f.head, f.tip], "three-parent merge");
    git(root, "update-ref", "refs/heads/main", triple);
    const three = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(three.status, 1, three.stdout);
    assert.match(three.stderr, /is not an exact two-parent merge \(found 3\)/);

    // Back to the exact merge, then drop the fetched base-branch ref while
    // local main still points at the merge: never a local-branch fallback.
    git(root, "update-ref", "refs/heads/main", f.merge);
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    assert.notEqual(git(root, "rev-parse", "--verify", "refs/heads/main"), "", "local main is still present");
    const noRef = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(noRef.status, 1, noRef.stdout);
    assert.match(noRef.stderr, /refs\/remotes\/origin\/main is absent from the tested checkout/);

    // The exact name must be a direct fetched ref, not an alias for local main,
    // whose own first-parent chain already carries B and A.
    git(root, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/main");
    const symbolic = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(symbolic.status, 1, symbolic.stdout);
    assert.match(symbolic.stderr, /refs\/remotes\/origin\/main is a symbolic ref/);
    git(root, "symbolic-ref", "--delete", "refs/remotes/origin/main");

    // A ref in another namespace with the same short name is not the fetched
    // branch ref, even when it stores the very tip the check wanted.
    git(root, "update-ref", "refs/heads/origin/main", f.tip);
    git(root, "update-ref", "refs/tags/remotes/origin/main", f.tip);
    git(root, "update-ref", "refs/notes/remotes/origin/main", f.tip);
    const substitute = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(substitute.status, 1, substitute.stdout);
    assert.match(substitute.stderr, /refs\/remotes\/origin\/main is absent from the tested checkout/);

    // Nor is the exact ref name when it stores a tag object that peels to a
    // commit: only a commit is base-branch evidence.
    git(root, "tag", "-a", "-m", "fixture tag", "origin-tip", f.tip);
    git(root, "update-ref", "refs/remotes/origin/main", git(root, "rev-parse", "refs/tags/origin-tip"));
    const tagRef = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(tagRef.status, 1, tagRef.stdout);
    assert.match(tagRef.stderr, /refs\/remotes\/origin\/main does not store a commit \(found "tag"\)/);

    // Control: the same ref storing the commit is accepted again.
    git(root, "update-ref", "refs/remotes/origin/main", f.tip);
    const restored = await runCli(root, { event: prEvent(f.eventBase, f.head) });
    assert.equal(restored.status, 0, restored.stderr);
  });
});

test("the base relationship is proven on first-parent history, in the right direction", async () => {
  await withRepoAsync(async (root) => {
    const f = staleBaseFixture(root, { "changes/981-chain.md": B });
    // Wrong direction: the event base is newer than the merge's first parent.
    const newer = await runCli(root, { event: prEvent(f.tip, f.head) });
    assert.equal(newer.status, 1, newer.stdout);
    assert.match(newer.stderr, /event base .* is newer than the tested merge's first parent/);
    // An event base that is not on the branch at all.
    const offChain = commitTree(root, treeOf(root, f.eventBase), [f.eventBase], "off-chain commit");
    const unknownBase = await runCli(root, { event: prEvent(offChain, f.head) });
    assert.equal(unknownBase.status, 1, unknownBase.stdout);
    assert.match(unknownBase.stderr, /event base .* is not on the first-parent history/);
  });
  await withRepoAsync(async (root) => {
    // A candidate base that is reachable from the fetched tip but never a first
    // parent: main merged the side branch, so generic ancestry would accept it.
    const a = commitFiles(root, { "CHANGELOG.md": BASE_CHANGELOG, "README.md": "readme\n", "changes/a.md": A }, "A");
    const head = commitFiles(root, { "changes/981-side.md": C }, "pull request head based on A");
    git(root, "update-ref", "refs/heads/main", a);
    git(root, "reset", "-q", "--hard", a);
    const side = commitTree(root, git(root, "merge-tree", "--write-tree", a, head), [a], "side branch commit");
    const tip = commitTree(root, git(root, "merge-tree", "--write-tree", a, side), [a, side], "main merged the side branch");
    assert.equal(git(root, "merge-base", "--is-ancestor", side, tip), "", "the side commit is reachable from the fetched tip");
    pinOriginMain(root, tip);
    const merge = commitTree(root, git(root, "merge-tree", "--write-tree", side, head), [side, head], "merge into a side branch commit");
    git(root, "update-ref", "refs/heads/main", merge);
    const res = await runCli(root, { event: prEvent(a, head) });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /first parent .* is not on the first-parent history of refs\/remotes\/origin\/main/);
  });
});

// The release workflow's own b5 backport in that same stale-metadata shape. The
// fold ran at A; main then advanced to B with a late fragment and a source file
// before the backport merged, so only the verified base B yields the expected
// whole tree — A's own expected tree is a different tree.
function staleBackportFixture(root: string): StaleBase & { release: string } {
  const eventBase = commitFiles(root, { "CHANGELOG.md": BASE_CHANGELOG, "README.md": "readme\n", "changes/a.md": A }, "A");
  const folded = fragments.foldRelease({ repoRoot: root, base: eventBase, n: 5 });
  assert.ok(folded);
  const base = commitFiles(root, { "changes/970-late.md": B, "src/late.ts": "late\n" }, "B: main advanced after the fold");
  const head = commitTree(root, fragments.expectedBackportTree({ repoRoot: root, target: folded.target, n: 5, main: base }).tree, [base], "backport b5");
  const tip = commitFiles(root, { "changes/c.md": C }, "main tip advanced past B");
  const merge = checkoutMerge(root, base, head, tip);
  return { release: folded.target, eventBase, base, tip, head, merge };
}

test("the exact proven backport passes on a stale event base and is validated against B", async () => {
  await withRepoAsync(async (root) => {
    const f = staleBackportFixture(root);
    const { record, manifestBytes } = publishedRelease(root, f.release);
    const fetchImpl = provenanceFetch(f.release, record, manifestBytes);
    const ok = await runCheck(root, botEvent(f.eventBase, f.head), { token: "t", fetchImpl });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`validating against the verified base ${f.base}, proven on the first-parent history of refs/remotes/origin/main \\(${f.tip}\\)`));
    assert.match(ok.stdout, /whole-tree backport of the verified base/);
    // The same tested tree is not the expected backport of the stale event
    // base: B's own late fragment and file are what make the trees agree.
    const tested = git(root, "rev-parse", "HEAD^{tree}");
    assert.equal(tested, treeOf(root, f.head));
    assert.throws(
      () => fragments.validateBackportTree({ repoRoot: root, target: f.release, n: 5, base: f.eventBase, tree: tested }),
      /does not equal the expected b5 backport/,
    );
  });
});

test("a bot backport carrying the stale event base's whole tree fails closed", async () => {
  await withRepoAsync(async (root) => {
    const f = staleBackportFixture(root);
    const { record, manifestBytes } = publishedRelease(root, f.release);
    // A plausible b5 backport computed from the stale event base A: it drops
    // everything only B introduced, so it is A's exact expected tree.
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: f.release, n: 5, main: f.base }).tree;
    git(root, "read-tree", expected);
    git(root, "update-index", "--force-remove", "src/late.ts");
    git(root, "update-index", "--force-remove", "changes/970-late.md");
    const staleTree = git(root, "write-tree");
    git(root, "read-tree", "HEAD");
    assert.equal(staleTree, fragments.expectedBackportTree({ repoRoot: root, target: f.release, n: 5, main: f.eventBase }).tree);
    const wrongHead = commitTree(root, staleTree, [f.base], "b5 backport carrying the stale event base's whole tree");
    checkoutMerge(root, f.base, wrongHead, f.tip);
    const res = await runCheck(root, botEvent(f.eventBase, wrongHead), { token: "t", fetchImpl: provenanceFetch(f.release, record, manifestBytes) });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /does not equal the expected b5 backport/);
    // Matching-base control: that very tree is the exact proven backport of A,
    // so the refusal above can only come from validating against B.
    checkoutMerge(root, f.eventBase, wrongHead, f.eventBase);
    const matching = await runCheck(root, botEvent(f.eventBase, wrongHead), { token: "t", fetchImpl: provenanceFetch(f.release, record, manifestBytes) });
    assert.equal(matching.status, 0, matching.stderr);
    assert.match(matching.stdout, /whole-tree backport of the verified base/);
  });
});

// --- Release bot backport mode -----------------------------------------------------

const RELEASE_BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot" };

interface BotOverrides {
  user?: Record<string, unknown>;
  ref?: string;
  headRepo?: string;
  state?: string;
  headSha?: string;
}

function botEvent(baseSha: string, headSha: string, overrides: BotOverrides = {}) {
  return prEvent(baseSha, headSha, {
    pr: {
      user: overrides.user ?? RELEASE_BOT,
      author_association: "NONE",
      state: overrides.state ?? "open",
      head: { sha: overrides.headSha ?? headSha, ref: overrides.ref ?? "backport/b5", repo: { full_name: overrides.headRepo ?? REPO } },
    },
  });
}

interface BackportFixture {
  release: string;
  base: string;
  head: string;
}

// Release b5 folds A and B from M1; main advances with C to M2; the backport
// pull request head (based on M1) merges cleanly into M2.
function backportFixture(root: string): BackportFixture {
  commitFiles(root, { "CHANGELOG.md": BASE_CHANGELOG, "README.md": "readme\n" }, "seed");
  const m1 = commitFiles(root, { "changes/a.md": A, "changes/b.md": B }, "A and B");
  const folded = fragments.foldRelease({ repoRoot: root, base: m1, n: 5 });
  assert.ok(folded);
  const head = commitTree(root, fragments.expectedBackportTree({ repoRoot: root, target: folded.target, n: 5, main: m1 }).tree, [m1], "backport b5");
  const m2 = commitFiles(root, { "changes/c.md": C }, "late C");
  checkoutMerge(root, m2, head);
  return { release: folded.target, base: m2, head };
}

// A published immutable b5 release record with a real provenance.json manifest
// bound to the exact fold, built with the same shared helpers as publication.
function publishedRelease(root: string, release: string) {
  const n = 5;
  const tag = "b5";
  const version = "0.1.0-dev.5";
  const foldBase = git(root, "rev-parse", `${release}^1`);
  const { notesSha256 } = fragments.verifyReleaseFold({ repoRoot: root, base: foldBase, target: release, n });
  const bytes = blobAt(root, release, "CHANGELOG.md");
  const { notesBlock } = changelog.deriveReleaseNotes({ text: bytes.toString("utf8"), n, tag });
  const tarballFilename = `pi-review-gate-${version}.tgz`;
  const eligibility = { mode: "branch", provenanceSchema: branchPackaging.BRANCH_PROVENANCE_SCHEMA, base: foldBase, target: release, n, tag, version,
    branch: "release/b5-41-1", notesSha256, runId: "41", attempt: "1" };
  const manifest = branchPackaging.buildBranchProvenance({ ...eligibility, repository: REPO,
    tree: treeOf(root, release), changelogSha256: sha256(bytes), notesBlockSha256: sha256(Buffer.from(notesBlock)),
    releaseRunId: eligibility.runId, releaseAttempt: eligibility.attempt,
    releaseWorkflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`,
    tarballFilename, tarballSha256: "d".repeat(64), tarballSize: 42 });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const record = { id: 33, tag_name: tag, draft: false, immutable: true, prerelease: true, target_commitish: release,
    published_at: "2026-12-01T00:00:00Z", body: branchPublisher.branchReleaseBody(eligibility, manifest, notesBlock),
    assets: branchPublisher.expectedAssetNames(tarballFilename, n).map((name) => name === "provenance.json"
      ? { name, state: "uploaded", id: 66, size: manifestBytes.length, digest: `sha256:${sha256(manifestBytes)}` }
      : { name, state: "uploaded" }) };
  return { record, manifestBytes };
}

// Read-only fake that also serves the provenance asset bytes.
function provenanceFetch(release: string, record: Record<string, unknown> | null, payload: Buffer, extra: Record<string, unknown> = {}) {
  const fetcher = fakeFetch({ n: 5, releaseSha: release, release: record, ...extra });
  const calls: Array<{ url: string; method: string }> = [];
  const fn = async (url: string, init?: { method?: string }) => {
    calls.push({ url, method: init?.method ?? "GET" });
    if (url.endsWith("/releases/assets/66") && (init?.method ?? "GET") === "GET") return new Response(new Uint8Array(payload));
    return fetcher(url, init);
  };
  return Object.assign(fn, { calls });
}

const UNEXPECTED_API = () => { throw new Error("unexpected API call"); };

test("the release bot's exact backport passes only with verified immutable fold provenance and the exact tested whole tree", async () => {
  await withRepoAsync(async (root) => {
    const { release, base, head } = backportFixture(root);
    const { record, manifestBytes } = publishedRelease(root, release);

    const fetchImpl = provenanceFetch(release, record, manifestBytes);
    const ok = await withEveryGitCall(() => runCheck(root, botEvent(base, head), { token: "t", fetchImpl }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /release bot backport of published b5 .* with verified fold provenance validated as the exact whole-tree backport of the verified base/);
    assert.ok(fetchImpl.calls.every((c) => c.method === "GET"), "read-only");
    assert.ok(fetchImpl.calls.some((c) => c.url.endsWith("/releases/assets/66")), "provenance asset was verified");
    assert.ok(!fetchImpl.calls.some((c) => c.url.includes("/collaborators/")), "no maintainer role lookup");

    const expectFail = async (pattern: RegExp, options: { token?: string; fetchImpl?: unknown }) => {
      const res = await runCheck(root, botEvent(base, head), options);
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, pattern);
    };
    const corrupt = Buffer.from(manifestBytes);
    corrupt[5] = corrupt[5]! ^ 1;
    const mismatch = /published provenance does not match the exact b5 fold/;
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, record, corrupt) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, { ...record, body: `${record.body}\nedited` }, manifestBytes) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, { ...record, assets: record.assets.filter((a) => a.name !== "provenance.json") }, manifestBytes) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, { ...record, immutable: false }, manifestBytes) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, { ...record, draft: true }, manifestBytes) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, { ...record, prerelease: false }, manifestBytes) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, record, manifestBytes, { tagType: "tag" }) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, record, manifestBytes, { missing: ["/git/ref/"] }) });
    await expectFail(mismatch, { token: "t", fetchImpl: provenanceFetch(release, { ...record, target_commitish: base }, manifestBytes) });
    await expectFail(/has no valid published_at/, { token: "t", fetchImpl: provenanceFetch(release, { ...record, published_at: true }, manifestBytes) });
    await expectFail(/has no valid published_at/, { token: "t", fetchImpl: provenanceFetch(release, { ...record, published_at: "" }, manifestBytes) });
    await expectFail(/target_commitish is not an exact commit/, { token: "t", fetchImpl: provenanceFetch(release, { ...record, target_commitish: "main" }, manifestBytes) });
    await expectFail(/no published release exists for b5/, { token: "t", fetchImpl: provenanceFetch(release, null, manifestBytes) });
    await expectFail(/requires GITHUB_TOKEN/, { fetchImpl: UNEXPECTED_API });
  });
});

test("human-authored, lookalike, fork, wrong-branch, wrong-head, or closed backports fail closed before any API access", async () => {
  await withRepoAsync(async (root) => {
    const { base, head } = backportFixture(root);
    const expectFail = async (event: unknown, pattern: RegExp) => {
      const res = await runCheck(root, event, { token: "t", fetchImpl: UNEXPECTED_API });
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, pattern);
      assert.doesNotMatch(res.stderr, /unexpected API call/);
    };
    // A maintainer-authored backport, even from the canonical branch, never qualifies.
    await expectFail(prEvent(base, head), /only accepted as the release workflow's exact b5 backport: author login is not github-actions\[bot\]/);
    await expectFail(botEvent(base, head, { user: { login: "maintainer", id: 1, type: "User" } }), /author login is not github-actions\[bot\]; author id is not 41898282; author type is not Bot/);
    await expectFail(botEvent(base, head, { user: { ...RELEASE_BOT, id: 1 } }), /author id is not 41898282/);
    await expectFail(botEvent(base, head, { user: { ...RELEASE_BOT, id: "41898282" } }), /author id is not 41898282/);
    await expectFail(botEvent(base, head, { user: { login: RELEASE_BOT.login, id: RELEASE_BOT.id } }), /author type is not Bot/);
    await expectFail(botEvent(base, head, { user: { ...RELEASE_BOT, type: "User" } }), /author type is not Bot/);
    await expectFail(botEvent(base, head, { user: { ...RELEASE_BOT, login: "github-actions" } }), /author login is not github-actions\[bot\]/);
    await expectFail(botEvent(base, head, { user: { login: "dependabot[bot]", id: 49699333, type: "Bot" } }), /author login is not github-actions\[bot\]; author id is not 41898282/);
    await expectFail(botEvent(base, head, { ref: "backport/b6" }), /head branch is not backport\/b5/);
    await expectFail(botEvent(base, head, { ref: "issue-898/backport" }), /head branch is not backport\/b5/);
    await expectFail(botEvent(base, head, { ref: "refs/heads/backport/b5" }), /head branch is not backport\/b5/);
    await expectFail(botEvent(base, head, { state: "closed" }), /not open/);
    await expectFail(botEvent(base, head, { headRepo: "fork/pi-review-gate" }), /external pull requests never qualify/);
    await expectFail(botEvent(base, head, { headSha: base }), /is not the exact event head/);
  });
});

test("a release bot backport with any extra change is rejected even when provenance verifies", async () => {
  await withRepoAsync(async (root) => {
    const { release, base } = backportFixture(root);
    const { record, manifestBytes } = publishedRelease(root, release);
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: base }).tree;
    const variants: Array<(r: string) => void> = [
      (r) => git(r, "update-index", "--chmod=+x", "README.md"),
      (r) => git(r, "update-index", "--add", "--cacheinfo", `100644,${git(r, "rev-parse", `${expected}:README.md`)},src/extra.ts`),
    ];
    for (const mutate of variants) {
      git(root, "read-tree", expected);
      mutate(root);
      const extraTree = git(root, "write-tree");
      git(root, "read-tree", "HEAD");
      const extraHead = commitTree(root, extraTree, [base], "bot backport plus extra");
      checkoutMerge(root, base, extraHead);
      const res = await runCheck(root, botEvent(base, extraHead), { token: "t", fetchImpl: provenanceFetch(release, record, manifestBytes) });
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, /does not equal the expected b5 backport/);
    }
  });
});

test("bot-authored ordinary pull requests keep the ordinary rules, including rejection of direct changelog edits", async () => {
  await withRepoAsync(async (root) => {
    const base = seed(root);
    const fragment = commitFiles(root, { "changes/898-bot-note.md": B }, "bot fragment");
    checkoutMerge(root, base, fragment);
    const ordinary = await runCheck(root, botEvent(base, fragment), { token: "t", fetchImpl: UNEXPECTED_API });
    assert.equal(ordinary.status, 0, ordinary.stderr);
    assert.match(ordinary.stdout, /1 new changelog fragment\(s\) validated/);

    git(root, "reset", "-q", "--hard", base);
    const direct = commitFiles(root, { "CHANGELOG.md": `${BASE_CHANGELOG}\n- direct edit\n`, "changes/b.md": B }, "bot direct edit");
    checkoutMerge(root, base, direct);
    const res = await runCheck(root, botEvent(base, direct), { token: "t", fetchImpl: UNEXPECTED_API });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /direct CHANGELOG\.md edits are not allowed/);
  });
});
