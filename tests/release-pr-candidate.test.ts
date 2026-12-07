import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule, projectRoot } from "./helpers/release-scripts";
import {
  BASE_CHANGELOG,
  cleanEnv,
  commitFiles,
  commitTree,
  fakeFetch,
  git,
  maintainerPr,
  withRepo,
  withRepoAsync,
} from "./helpers/release-fragments-repo";

// Tests for the pull request changelog-fragment check
// (scripts/release/pr-candidate.cjs). The tested tree is the pull request
// merge commit and is compared with the exact event base: ordinary pull
// requests add fragments (no build-number prediction, no rebase needed), and
// CHANGELOG.md edits or fragment removals are accepted only as maintainer
// backports of a published immutable release. GitHub metadata is a
// deterministic read-only fake; no network, no remote mutation.

const SCRIPT = join(projectRoot(), "scripts", "release", "pr-candidate.cjs");
const REPO = "rfairburn/pi-review-gate";

interface Writer {
  text: string;
  write(chunk: string): boolean;
}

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
}>("fragments.cjs");

const A = "### Fixed\n\n- Alpha.\n";
const B = "### Changed\n\n- Beta.\n";
const C = "### Added\n\n- Gamma.\n";

function writer(): Writer {
  return { text: "", write(chunk: string) { this.text += chunk; return true; } };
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
// as the pull_request checkout does. Returns the merge commit.
function checkoutMerge(root: string, base: string, head: string): string {
  const tree = git(root, "merge-tree", "--write-tree", base, head);
  const merge = commitTree(root, tree, [base, head], `Merge ${head} into ${base}`);
  git(root, "update-ref", "refs/heads/main", merge);
  return merge;
}

async function runCheck(root: string, event: unknown, options: { token?: string; fetchImpl?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-pr-candidate-event-"));
  try {
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify(event));
    const stdout = writer();
    const stderr = writer();
    let status: number;
    try {
      status = await prc.runPullRequestCheck({
        env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_TOKEN: options.token },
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

function runCli(cwd: string, opts: { eventName?: string; event?: unknown }) {
  const dir = mkdtempSync(join(tmpdir(), "release-pr-candidate-run-"));
  try {
    const eventPath = join(dir, "event.json");
    if (opts.event !== undefined) writeFileSync(eventPath, JSON.stringify(opts.event));
    const res = spawnSync(process.execPath, [SCRIPT], {
      cwd,
      encoding: "utf8",
      env: { ...cleanEnv(), GITHUB_EVENT_NAME: opts.eventName ?? "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_TOKEN: "" },
    });
    return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seed(root: string): string {
  return commitFiles(root, { "CHANGELOG.md": BASE_CHANGELOG, "README.md": "readme\n", "changes/a.md": A }, "base");
}

// --- CLI event handling (spawned) -------------------------------------------

test("non-pull-request events and non-main bases skip without failing", () => {
  withRepo((root) => {
    const base = seed(root);
    const push = runCli(root, { eventName: "push", event: prEvent(base, base) });
    assert.equal(push.status, 0);
    assert.match(push.stdout, /not a pull_request event/);
    const develop = runCli(root, { event: prEvent(base, base, { baseRef: "develop" }) });
    assert.equal(develop.status, 0);
    assert.match(develop.stdout, /not releasable/);
    const other = runCli(root, { event: prEvent(base, base, { baseRepo: "someone/else" }) });
    assert.equal(other.status, 0);
    assert.match(other.stdout, /not releasable/);
  });
});

test("malformed SHAs, a missing payload, or a non-merge checkout fail closed", () => {
  withRepo((root) => {
    const base = seed(root);
    const head = commitFiles(root, { "changes/b.md": B }, "pr");
    const badBase = runCli(root, { event: prEvent("nope", head) });
    assert.equal(badBase.status, 1);
    assert.match(badBase.stderr, /base SHA is missing or malformed/);
    const badHead = runCli(root, { event: prEvent(base, "nope") });
    assert.equal(badHead.status, 1);
    assert.match(badHead.stderr, /head SHA is missing or malformed/);
    const missing = runCli(root, {});
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /unable to read the pull request event payload/);
    // HEAD is the pull request head itself, not the tested merge.
    const notMerge = runCli(root, { event: prEvent(base, head) });
    assert.equal(notMerge.status, 1);
    assert.match(notMerge.stderr, /is not the merge of the event head/);
  });
});

// --- Ordinary pull requests ----------------------------------------------------

test("an ordinary pull request behind main validates its new fragment without a rebase", () => {
  withRepo((root) => {
    const oldMain = seed(root);
    const head = commitFiles(root, { "changes/898-feature-c.md": C, "src/feature.ts": "x\n" }, "pr C");
    git(root, "update-ref", "refs/heads/main", oldMain);
    git(root, "reset", "-q", "--hard", oldMain);
    const newMain = commitFiles(root, { "changes/b.md": B }, "other PR B");
    checkoutMerge(root, newMain, head);
    const res = runCli(root, { event: prEvent(newMain, head) });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /1 new changelog fragment\(s\) validated against the event base \(changes\/898-feature-c\.md\)/);
  });
});

test("new ordinary fragments use the issue and description, without renaming existing fragments", () => {
  withRepo((root) => {
    const base = seed(root);
    const head = commitFiles(root, { "changes/pr-7-feature.md": B }, "incorrect name");
    checkoutMerge(root, base, head);
    const res = runCli(root, { event: prEvent(base, head) });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /use changes\/<issue>-<description>\.md/);
  });
});

test("a distinct fragment from the same issue can merge after a fold and backport, but revalidation detects a consumed name", () => {
  withRepo((root) => {
    const base = seed(root);
    const consumed = "changes/898-first.md";
    const pending = "changes/898-second.md";
    const first = commitFiles(root, { [consumed]: B }, "first PR");
    checkoutMerge(root, base, first);
    assert.equal(runCli(root, { event: prEvent(base, first) }).status, 0);
    git(root, "reset", "-q", "--hard", base);
    const second = commitFiles(root, { [pending]: C }, "second PR");
    checkoutMerge(root, base, second);
    assert.equal(runCli(root, { event: prEvent(base, second) }).status, 0);
    git(root, "reset", "-q", "--hard", base);
    const collision = commitFiles(root, { [consumed]: C }, "PR reusing the first fragment's name");

    const n = 5;
    const { target } = fragments.foldRelease({ repoRoot: root, base: first, n })!;
    const { tree } = fragments.expectedBackportTree({ repoRoot: root, target, n, main: first });
    const backport = commitTree(root, tree, [first], "backport b5");
    const integrated = checkoutMerge(root, backport, second);
    assert.equal(git(root, "show", `${integrated}:${pending}`), C.trimEnd());
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target, n, main: integrated }), true);

    checkoutMerge(root, backport, collision);
    const checkedOnFreshBase = runCli(root, { event: prEvent(backport, collision) });
    assert.equal(checkedOnFreshBase.status, 1);
    assert.match(checkedOnFreshBase.stderr, /fragment name already exists in main history/);
  });
});

test("an ordinary pull request without a fragment, or with an unsafe fragment, fails", () => {
  withRepo((root) => {
    const base = seed(root);
    const head = commitFiles(root, { "src/feature.ts": "x\n" }, "no fragment");
    checkoutMerge(root, base, head);
    const res = runCli(root, { event: prEvent(base, head) });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /add a changelog fragment changes\/<name>\.md/);

    git(root, "reset", "-q", "--hard", base);
    const unsafe = commitFiles(root, { "changes/b.md": "- note <details>\n" }, "unsafe");
    checkoutMerge(root, base, unsafe);
    const bad = runCli(root, { event: prEvent(base, unsafe) });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /raw HTML/);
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

// --- Backport mode ---------------------------------------------------------------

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

test("a maintainer backport of a published immutable release validates against the event base but never alone authorizes exemption", async () => {
  await withRepoAsync(async (root) => {
    const { release, base, head } = backportFixture(root);
    const fetchImpl = fakeFetch({ n: 5, releaseSha: release });
    const res = await runCheck(root, prEvent(base, head), { token: "t", fetchImpl });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /backport of published b5/);
    assert.match(res.stdout, /does not by itself authorize a review exception/);
    assert.ok(fetchImpl.calls.every((c) => c.method === "GET"));
  });
});

test("backport mode fails closed without a token, for drafts, mutable or annotated releases, external or non-maintainer authors", async () => {
  await withRepoAsync(async (root) => {
    const { release, base, head } = backportFixture(root);
    const expectFail = async (event: unknown, pattern: RegExp, options: { token?: string; fetchImpl?: unknown }) => {
      const res = await runCheck(root, event, options);
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, pattern);
    };
    const ok = { n: 5, releaseSha: release };
    await expectFail(prEvent(base, head), /requires GITHUB_TOKEN/, {});
    await expectFail(prEvent(base, head, { headRepo: "fork/pi-review-gate" }), /external pull requests never qualify/, { token: "t", fetchImpl: fakeFetch(ok) });
    await expectFail(prEvent(base, head), /no published release/, { token: "t", fetchImpl: fakeFetch({ ...ok, release: null }) });
    await expectFail(prEvent(base, head), /not a published release/, { token: "t", fetchImpl: fakeFetch({ ...ok, release: { id: 1, tag_name: "b5", draft: true, immutable: true } }) });
    await expectFail(prEvent(base, head), /not immutable/, { token: "t", fetchImpl: fakeFetch({ ...ok, release: { id: 1, tag_name: "b5", draft: false } }) });
    await expectFail(prEvent(base, head), /lightweight/, { token: "t", fetchImpl: fakeFetch({ ...ok, tagType: "tag" }) });
    await expectFail(prEvent(base, head), /tag b5 is missing/, { token: "t", fetchImpl: fakeFetch({ ...ok, missing: ["/git/ref/"] }) });
    await expectFail(prEvent(base, head), /not a maintainer/, { token: "t", fetchImpl: fakeFetch({ ...ok, role: "write" }) });
    await expectFail(prEvent(base, head, { pr: { author_association: "CONTRIBUTOR" } }), /not associated/, { token: "t", fetchImpl: fakeFetch(ok) });
    await expectFail(prEvent(base, head), /collaborator permission lookup failed/, { token: "t", fetchImpl: fakeFetch({ ...ok, missing: ["/collaborators/"] }) });
  });
});

test("a backport whose tested tree carries any extra change is rejected", async () => {
  await withRepoAsync(async (root) => {
    const { release, base } = backportFixture(root);
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: base }).tree;
    git(root, "read-tree", expected);
    git(root, "update-index", "--chmod=+x", "README.md");
    const extraTree = git(root, "write-tree");
    git(root, "read-tree", "HEAD");
    const extraHead = commitTree(root, extraTree, [base], "backport plus extra");
    checkoutMerge(root, base, extraHead);
    const res = await runCheck(root, prEvent(base, extraHead), { token: "t", fetchImpl: fakeFetch({ n: 5, releaseSha: release }) });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /does not equal the expected b5 backport/);
  });
});
