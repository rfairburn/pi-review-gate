import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule, projectRoot } from "./helpers/release-scripts";
import type { ChangelogModule } from "./helpers/release-scripts";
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
// merge commit and is compared with the exact event base: ordinary pull
// requests add fragments (no build-number prediction, no rebase needed), and
// CHANGELOG.md edits or fragment removals are accepted only as the release
// workflow's own exact bot backport of a published immutable release whose
// fold provenance verifies through the real shared helper. GitHub metadata is
// a deterministic read-only fake; no network, no remote mutation.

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
    // A parseable payload without well-formed base metadata never skips.
    for (const event of [{}, { pull_request: { head: { sha: head } } }, { pull_request: { base: { sha: base, ref: "main" } } },
      { pull_request: { base: { sha: base, ref: "", repo: { full_name: REPO } } } }, { pull_request: { base: { sha: base, ref: ["main"], repo: { full_name: REPO } } } },
      { pull_request: { base: { sha: base, ref: "main", repo: { full_name: 7 } } } }]) {
      const malformed = runCli(root, { event });
      assert.equal(malformed.status, 1, malformed.stdout);
      assert.match(malformed.stderr, /base ref or repository is missing or malformed/);
    }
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

test("ordinary PR CI accepts a distinct or reused fragment name after the exact backport", () => {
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

    const reused = checkoutMerge(root, backport, collision);
    const checkedOnFreshBase = runCli(root, { event: prEvent(backport, collision) });
    assert.equal(checkedOnFreshBase.status, 0, checkedOnFreshBase.stderr);
    assert.equal(git(root, "show", `${reused}:${consumed}`), C.trimEnd());
    assert.equal(git(root, "show", `${reused}:CHANGELOG.md`), git(root, "show", `${backport}:CHANGELOG.md`));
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
    const ok = await runCheck(root, botEvent(base, head), { token: "t", fetchImpl });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /release bot backport of published b5 .* with verified fold provenance validated as the exact whole-tree backport/);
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
    await expectFail(botEvent(base, head, { headSha: base }), /is not the merge of the event head/);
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
