import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule, type ReleaseCommon } from "./helpers/release-scripts";

const REPO = "rfairburn/pi-review-gate";
const BASE = "b".repeat(40);
const { verifyPublishedFold } = loadReleaseModule<{
  verifyPublishedFold(options: { api: { getTag(ref: string): Promise<unknown>; downloadAsset(id: number): Promise<unknown> };
    repoRoot: string; release: unknown; target: string; n: number; expectedRun?: { runId: string; attempt: string; branch: string };
    fragments: { verifyReleaseFold(input: { base: string; target: string; n: number }): { notesSha256: string } } }): Promise<unknown>;
}>("published-fold.cjs");
const { deriveReleaseNotes } = loadReleaseModule<{
  deriveReleaseNotes(input: { text: string; n: number; tag: string }): { notesBlock: string };
}>("changelog.cjs");
const { branchReleaseBody, expectedAssetNames } = loadReleaseModule<{
  branchReleaseBody(eligibility: unknown, manifest: unknown, notesBlock: string): string;
  expectedAssetNames(tarballFilename: string, n: number): string[];
}>("publish.cjs");
const { CI_JOBS, exactReleaseCi, planRelease, reconcile, releaseEligibility } = loadReleaseModule<{
  CI_JOBS: string[];
  exactReleaseCi(options: { env: Env; repoRoot: string; fetchImpl: Fetch }): Promise<unknown>;
  planRelease(options: { env: Env; repoRoot: string; fetchImpl: Fetch; loadFragments?: () => unknown;
    verifyPublication?: (input: { release: unknown; target: string; n: number }) => Promise<{ base: string }> }): Promise<unknown>;
  releaseEligibility(options: { env: Env; repoRoot: string; loadFragments?: () => unknown }): { pending: boolean };
  reconcile(options: { api: { listReleases(): Promise<unknown[]>; getTag(ref: string): Promise<unknown>;
    listBranchPullRequests?(branch: string): Promise<unknown[]>; getPullRequest?(number: number): Promise<unknown> };
    repoRoot: string; base: string; baseline: string; inventory?: Inventory;
    fragments: { validateBackportTree(input: { target: string; base: string; tree: string; n: number }): unknown };
    verifyPublication(input: { release: unknown; target: string; n: number }): Promise<{ base: string }> }): Promise<number>;
}>("branch-plan.cjs");
const { ReleaseError } = loadReleaseModule<ReleaseCommon>("common.cjs");

type Env = Record<string, string>;
type Inventory = Array<{ tag_name: string; draft: boolean }>;
type Fetch = (url: string, init: { redirect: string }) => Promise<{ status: number; json: () => Promise<unknown> }>;
const exactJobs = CI_JOBS.map((name) => ({ name, head_sha: BASE, status: "completed", conclusion: "success" }));

function response(body: unknown) { return { status: 200, json: async () => body }; }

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

test("no activation setting: exact main without fragments ends before inventory or any remote request; no guest context", async (t) => {
  const { root, base } = repo(t);
  const fetchImpl: Fetch = async () => assert.fail("a run without pending fragments must make no remote requests");
  // No inventory hand-off exists when the inventory job is skipped, and no
  // cutoff variable is consulted (a stale one is simply ignored).
  const env = { ...trustedEnv(base), NUMBERED_RELEASE_LEGACY_TAG: "b999" };
  assert.deepEqual(await planRelease({ repoRoot: root, env, fetchImpl }), { outcome: "no-change" });
  assert.deepEqual(releaseEligibility({ repoRoot: root, env }), { pending: false });
  const overrides: Env[] = [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_WORKFLOW_REF: "another/workflow" },
    { GITHUB_REF: "refs/heads/topic" }, { GITHUB_REF_TYPE: "tag" }, { GITHUB_REPOSITORY: "fork/pi-review-gate" }, { GITHUB_SHA: BASE }];
  for (const override of overrides) {
    await assert.rejects(planRelease({ repoRoot: root, env: { ...env, ...override }, fetchImpl }), /trusted main/);
    assert.throws(() => releaseEligibility({ repoRoot: root, env: { ...env, ...override } }), /trusted main/);
  }
  assert.equal(execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }), "", "eligibility writes nothing");
});

test("eligibility validates the pending fragment tree read-only; an invalid tree never reads as empty", (t) => {
  const { root, git } = repo(t);
  const objects = () => execFileSync("git", ["-C", root, "count-objects", "-v"], { encoding: "utf8" });
  const at = (sha: string) => ({ ...trustedEnv(sha) });
  const commitTree = (entries: string) => {
    const changes = execFileSync("git", ["-C", root, "mktree"], { input: entries, encoding: "utf8" }).trim();
    const rootEntries = `${git("ls-tree", "HEAD").split("\n").filter((line) => !line.endsWith("\tchanges")).join("\n")}\n040000 tree ${changes}\tchanges\n`;
    const tree = execFileSync("git", ["-C", root, "mktree"], { input: rootEntries, encoding: "utf8" }).trim();
    const commit = git("commit-tree", tree, "-p", "HEAD", "-m", "fixture");
    git("checkout", "-q", "--detach", commit);
    return commit;
  };
  const blob = (text: string) => execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim();
  const note = blob("- A pending note.\n");
  const valid = commitTree(`100644 blob ${note}\tissue-1-note.md\n`);
  const before = objects();
  assert.deepEqual(releaseEligibility({ repoRoot: root, env: at(valid) }), { pending: true });
  assert.equal(objects(), before, "eligibility writes no Git object");
  const invalid: Array<[string, RegExp]> = [
    ["", /empty tree/],
    [`100644 blob ${note}\tBad-Name.md\n`, /fragment names must match/],
    [`120000 blob ${note}\tlink.md\n`, /regular 100644/],
    [`100755 blob ${note}\texec.md\n`, /regular 100644/],
    [`100644 blob ${blob("## [0.1.0-dev.9]\n")}\tissue-2-heading.md\n`, /cannot be folded/],
  ];
  for (const [entries, problem] of invalid) {
    git("checkout", "-q", "main");
    const sha = commitTree(entries);
    assert.throws(() => releaseEligibility({ repoRoot: root, env: at(sha) }), problem, JSON.stringify(entries).slice(0, 60));
  }
  git("checkout", "-q", "main");
});

test("a changes/ tree holding only the permanent README is no pending fragments for eligibility and planning", async (t) => {
  const { root, git } = repo(t);
  const blob = (text: string) => execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim();
  const commitTree = (entries: string) => {
    const changes = execFileSync("git", ["-C", root, "mktree"], { input: entries, encoding: "utf8" }).trim();
    const rootEntries = `${git("ls-tree", "HEAD").split("\n").filter((line) => !line.endsWith("\tchanges")).join("\n")}\n040000 tree ${changes}\tchanges\n`;
    const tree = execFileSync("git", ["-C", root, "mktree"], { input: rootEntries, encoding: "utf8" }).trim();
    const commit = git("commit-tree", tree, "-p", "HEAD", "-m", "fixture");
    git("checkout", "-q", "--detach", commit);
    return commit;
  };
  const readme = blob("# Changelog fragments\n\nPermanent guidance; not a fragment.\n");
  const note = blob("- A pending note.\n");
  const readmeOnly = commitTree(`100644 blob ${readme}\tREADME.md\n`);
  const env = { ...trustedEnv(readmeOnly) };
  assert.deepEqual(releaseEligibility({ repoRoot: root, env }), { pending: false }, "README-only means no pending fragments");
  const fetchImpl: Fetch = async () => assert.fail("a README-only tree must make no remote requests");
  assert.deepEqual(await planRelease({ repoRoot: root, env, fetchImpl }), { outcome: "no-change" });
  // A real fragment next to the README is still exactly one pending fragment.
  git("checkout", "-q", "main");
  const withFragment = commitTree(`100644 blob ${readme}\tREADME.md\n100644 blob ${note}\tissue-1-note.md\n`);
  assert.deepEqual(releaseEligibility({ repoRoot: root, env: { ...trustedEnv(withFragment) } }), { pending: true },
    "README + fragment still reads as pending");
});

const BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot" };
// The detailed record GitHub serves for the canonical merged backport/b<N> bot
// pull request; tests override single fields to model lookalikes.
function mergedPull(n: number, merge: string, extra: Record<string, unknown> = {}) {
  return { number: 7, html_url: `https://github.com/${REPO}/pull/7`, user: BOT, state: "closed", merged: true, merge_commit_sha: merge,
    head: { ref: `backport/b${n}`, sha: "c".repeat(40), repo: { full_name: REPO } },
    base: { ref: "main", sha: "d".repeat(40), repo: { full_name: REPO } }, ...extra };
}

function reconcileFixture(t: { after(fn: () => void): void }) {
  const fixture = repo(t);
  const { root, git, legacy, base, baseline, folded } = fixture;
  const release = (tag_name: string, target_commitish: string, extra: Record<string, unknown> = {}) => ({ tag_name, target_commitish,
    draft: false, immutable: true, prerelease: true, published_at: "2026-01-01T00:00:00Z", ...extra });
  // `base` (one parent: the fold's own parent `legacy`) is the squash commit of
  // the b3 backport pull request on the frozen main first-parent history.
  const state = { releases: [release("b1", legacy)] as Array<ReturnType<typeof release>>, backport: false, backportChecks: 0,
    pulls: undefined as unknown[] | undefined, pull: {} as Record<string, unknown>, treeProblem: null as string | null,
    inventory: undefined as Inventory | undefined, tags: {} as Record<string, string>, parent: legacy, verifications: 0 };
  // The read-only credential lists only published releases, exactly as GitHub
  // serves a contents: read token; drafts reach the controller only through the
  // authoritative inventory unless a test opts into a leaking read listing.
  const api = { listReleases: async () => state.releases, getTag: async (ref: string) => ({ ref,
    object: { type: "commit", sha: state.tags[ref] ?? (ref.endsWith("b1") ? legacy : folded) } }),
  listBranchPullRequests: async (branch: string) => {
    assert.equal(branch, "backport/b3");
    return state.pulls ?? [{ number: 7 }];
  },
  getPullRequest: async (number: number) => {
    assert.equal(number, 7);
    return mergedPull(3, base, state.backport ? state.pull : { state: "open", merged: false, merge_commit_sha: null, ...state.pull });
  } };
  const fragments = { validateBackportTree: (input: { repoRoot?: string; target: string; base: string; tree: string; n: number }) => {
    state.backportChecks += 1;
    assert.deepEqual(input, { repoRoot: root, target: folded, base: legacy, tree: git("rev-parse", `${base}^{tree}`), n: 3 });
    if (state.treeProblem) throw new ReleaseError(state.treeProblem);
    return { notesSha256: "0".repeat(64) };
  } };
  const visible = () => state.releases.map(({ tag_name, draft }) => ({ tag_name, draft }));
  // `null` withholds the inventory entirely.
  const plan = (override?: Inventory | null) => reconcile({ api, repoRoot: root, base, baseline, fragments,
    inventory: override === null ? undefined : override ?? state.inventory ?? visible(), verifyPublication: async (input) => {
      state.verifications += 1;
      assert.equal(input.target, folded);
      assert.equal(input.n, 3);
      return { base: state.parent };
    } });
  return { ...fixture, release, state, plan, visible };
}

test("only the published fold gates the next build; a tag-only reservation is skipped", async (t) => {
  const { git, folded, release, state, plan } = reconcileFixture(t);
  assert.equal(await plan(), 2);
  git("tag", "b2", folded);
  assert.equal(await plan(), 3);
  git("tag", "b3", folded);
  state.releases = [state.releases[0]!, release("b3", folded)];
  await assert.rejects(plan(), /Blocked before CI.*b3/);
  state.backport = true;
  assert.equal(await plan(), 4);
  state.releases = [state.releases[0]!, release("b3", folded, { immutable: false })];
  await assert.rejects(plan(), /not a verified immutable prerelease/);
});

test("only the one canonical merged bot backport pull request whose squash is the exact backport of its parent unblocks", async (t) => {
  const { git, baseline, legacy, folded, release, state, plan } = reconcileFixture(t);
  git("tag", "b3", folded);
  state.releases = [state.releases[0]!, release("b3", folded)];
  state.backport = true;
  assert.equal(await plan(), 4);
  assert.equal(state.backportChecks, 1, "the landed squash tree is validated once against its own parent");

  const blocked = async (label: string, problem: RegExp, change: () => void) => {
    const before = state.backportChecks;
    change();
    await assert.rejects(plan(), (error: Error) => /^Blocked before CI: published b3 /.test(error.message) && problem.test(error.message), label);
    assert.equal(state.backportChecks, before, `${label}: no tree validation without the exact merged record`);
    Object.assign(state, { backport: true, pulls: undefined, pull: {} });
  };
  await blocked("missing", /0 pull requests for backport\/b3/, () => { state.pulls = []; });
  await blocked("ambiguous", /2 pull requests for backport\/b3/, () => { state.pulls = [{ number: 7 }, { number: 8 }]; });
  await blocked("malformed listing", /identity/, () => { state.pulls = [{ number: "7" }]; });
  await blocked("listing without a number", /bot backport into main: identity/, () => { state.pulls = [{}]; });
  await blocked("open", /not merged/, () => { state.backport = false; });
  await blocked("closed unmerged", /not merged/, () => { state.pull = { merged: false }; });
  await blocked("merged flag without closed state", /not merged/, () => { state.pull = { state: "open" }; });
  for (const user of [{ ...BOT, id: 1 }, { ...BOT, id: "41898282" }, { ...BOT, type: "User" }, { ...BOT, login: "github-actions" }]) {
    await blocked(`lookalike author ${JSON.stringify(user)}`, /author/, () => { state.pull = { user }; });
  }
  const head = mergedPull(3, "").head;
  const baseRef = mergedPull(3, "").base;
  await blocked("other branch", /head/, () => { state.pull = { head: { ...head, ref: "backport/b3-retry" } }; });
  await blocked("fork head", /head/, () => { state.pull = { head: { ...head, repo: { full_name: "fork/pi-review-gate" } } }; });
  await blocked("missing head SHA", /head/, () => { state.pull = { head: { ...head, sha: "" } }; });
  // A non-string SHA never passes by string coercion.
  await blocked("array head SHA", /head/, () => { state.pull = { head: { ...head, sha: [head.sha] } }; });
  await blocked("array merge commit", /bot backport into main: merge commit/, () => { state.pull = { merge_commit_sha: [mergedPull(3, "").head.sha] }; });
  await blocked("wrong base", /base/, () => { state.pull = { base: { ...baseRef, ref: "release/b3-9-1" } }; });
  await blocked("fork base", /base/, () => { state.pull = { base: { ...baseRef, repo: { full_name: "fork/pi-review-gate" } } }; });
  await blocked("other record number", /identity/, () => { state.pull = { number: 8 }; });
  await blocked("missing merge commit", /merge commit/, () => { state.pull = { merge_commit_sha: null }; });
  // A merge commit outside the frozen main first-parent history, or one whose
  // parent precedes the release's own parent, never proves a landing.
  for (const merge of [folded, legacy, baseline, "e".repeat(40)]) {
    await blocked(`merge ${merge}`, /is not a single-parent commit on the frozen main first-parent history after/, () => {
      state.pull = { merge_commit_sha: merge };
    });
  }

  // The canonical merged record is not enough: its squash tree must be exact.
  state.treeProblem = "tested tree does not equal the expected b3 backport";
  await assert.rejects(plan(), /Blocked before CI: published b3 .*does not equal the expected b3 backport/);
  assert.equal(state.backportChecks, 2);
  state.treeProblem = null;
  assert.equal(await plan(), 4);
});

test("the first automatic release continues from the newest extant immutable legacy publication", async (t) => {
  const { root, git, base, baseline, legacy, release, state, plan } = reconcileFixture(t);
  assert.equal(await plan(), 2, "b1 is legacy: on frozen main at first-parent number 1 with an identical changelog");
  assert.equal(state.verifications, 0, "a legacy publication is never verified as a release-branch fold");
  assert.equal(state.backportChecks, 0, "a legacy publication needs no backport");

  // Missing legacy evidence fails closed.
  state.releases = [];
  await assert.rejects(plan([]), /cannot find a published numbered prerelease/);
  state.releases = [release("b1", legacy, { draft: true })];
  await assert.rejects(plan([{ tag_name: "b1", draft: true }]), /cannot find a published numbered prerelease/);
  // Invalid legacy records fail closed: mutable, unpublished, retargeted, or annotated/foreign tag.
  for (const extra of [{ immutable: false }, { prerelease: false }, { published_at: "" }, { target_commitish: base }]) {
    state.releases = [release("b1", legacy, extra)];
    await assert.rejects(plan(), /not a verified immutable prerelease|cannot prove the exact lightweight tag/, JSON.stringify(extra));
  }
  state.releases = [release("b1", legacy)];
  state.tags["refs/tags/b1"] = base;
  await assert.rejects(plan(), /cannot prove the exact lightweight tag/);
  delete state.tags["refs/tags/b1"];

  // A record on frozen main at the wrong legacy number is not a legacy anchor.
  git("tag", "b7", legacy);
  state.releases = [release("b1", legacy), release("b7", legacy)];
  state.tags["refs/tags/b7"] = legacy;
  await assert.rejects(plan(), /b7 is on the frozen main history but does not match legacy first-parent numbering/);
  git("tag", "-d", "b7");
  delete state.tags["refs/tags/b7"];
  state.releases = [release("b1", legacy)];

  // Unshipped legacy notes block the first fold instead of being rewritten.
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- Unshipped legacy note.\n");
  git("commit", "-qam", "unshipped legacy note");
  const drifted = git("rev-parse", "HEAD");
  await assert.rejects(reconcile({ api: { listReleases: async () => state.releases, getTag: async (ref: string) => ({ ref,
    object: { type: "commit", sha: legacy } }) }, repoRoot: root, base: drifted, baseline,
  inventory: [{ tag_name: "b1", draft: false }], fragments: { validateBackportTree: () => assert.fail("no backport for legacy") },
  verifyPublication: async () => assert.fail("legacy is never verified as a fold") }), /changelog different from the latest legacy release b1/);
});

test("a late legacy publication never outranks a release-branch publication, and a failed newest record has no fallback", async (t) => {
  const { root, git, baseline, legacy, base, folded, release, state, plan } = reconcileFixture(t);
  // b3 is a release-branch publication off main; an old per-merge rerun later
  // published b4 at main's first-parent number 4.
  git("commit", "--allow-empty", "-qm", "main 3");
  const main3 = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "main 4");
  const late = git("rev-parse", "HEAD");
  git("tag", "b3", folded);
  git("tag", "b4", late);
  const records = [release("b1", legacy), release("b3", folded), release("b4", late)];
  const getTag = async (ref: string) => ({ ref, object: { type: "commit", sha: ({ "refs/tags/b1": legacy, "refs/tags/b3": folded, "refs/tags/b4": late } as Record<string, string>)[ref] } });
  const run = (releases: typeof records) => reconcile({ api: { listReleases: async () => releases, getTag }, repoRoot: root, base: late, baseline,
    inventory: releases.map(({ tag_name, draft }) => ({ tag_name, draft })),
    fragments: { validateBackportTree: () => assert.fail("the late legacy record is not a fold") },
    verifyPublication: async () => assert.fail("the late legacy record is not a fold") });
  await assert.rejects(run(records), /legacy publication b4 is newer than release-branch publication b3/);
  // Contradictory evidence: the earlier b3 record names an off-main fold while
  // its fetched tag resolves to a main commit at the right number. It is never
  // counted as legacy, so no plan proceeds from the later b4.
  git("tag", "-f", "b3", main3);
  await assert.rejects(run(records), /cannot prove the exact lightweight tag and recorded source of earlier published b3/);
  // An annotated tag is never peeled into legacy evidence, even at the recorded main target.
  git("tag", "-f", "-a", "-m", "annotated", "b3", main3);
  await assert.rejects(run([release("b1", legacy), release("b3", main3), release("b4", late)]),
    /cannot prove the exact lightweight tag and recorded source of earlier published b3/);
  // A consistent lightweight tag on main but at the wrong legacy number fails.
  git("tag", "-f", "b3", legacy);
  await assert.rejects(run([release("b1", legacy), release("b3", legacy), release("b4", late)]),
    /earlier published b3 does not match legacy first-parent numbering/);
  // The consistent all-legacy shape is accepted.
  git("tag", "-f", "b3", main3);
  assert.equal(await run([release("b1", legacy), release("b3", main3), release("b4", late)]), 5);
  git("tag", "-f", "b3", folded);
  // Missing tag evidence for an earlier release is never assumed to be legacy.
  git("tag", "-d", "b1");
  await assert.rejects(run([release("b1", legacy), release("b4", late)]), /cannot prove the exact lightweight tag and recorded source of earlier published b1/);
  git("tag", "b1", legacy);
  assert.equal(await run([release("b1", legacy), release("b4", late)]), 5, "an all-legacy history is a valid anchor");

  // The newest release-branch record must verify itself; the older legacy b1 is never a fallback.
  state.releases = [release("b1", legacy), release("b3", folded)];
  state.backport = true;
  assert.equal(await plan(), 5, "the orphaned local b4 tag still reserves its number");
  state.parent = late;
  await assert.rejects(plan(), /did not branch from the frozen main history/, "a fold whose parent is not on frozen main is rejected");
  state.parent = legacy;
  const failing = reconcile({ api: { listReleases: async () => state.releases, getTag: async (ref: string) => ({ ref,
    object: { type: "commit", sha: ref.endsWith("b1") ? legacy : folded } }) }, repoRoot: root, base, baseline,
  inventory: state.releases.map(({ tag_name, draft }) => ({ tag_name, draft })), fragments: { validateBackportTree: () => assert.fail("unverified publication") },
  verifyPublication: async () => { throw new Error("cannot verify immutable published fold provenance for b3"); } });
  await assert.rejects(failing, /cannot verify immutable published fold provenance for b3/);
});

test("a tagless draft visible only to the authoritative inventory reserves its number without a backport", async (t) => {
  const { root, folded, git, state, plan, visible } = reconcileFixture(t);
  git("tag", "b2", folded);
  assert.equal(git("tag", "--list", "b3"), "", "the draft's tag was never written");
  // The read-only listing hides the draft entirely; only the inventory sees it.
  state.inventory = [...visible(), { tag_name: "b3", draft: true }];
  assert.equal(await plan(), 4, "the tagless draft b3 is skipped, not reused");
  assert.equal(state.backportChecks, 0, "an unpublished draft never demands a changelog backport");
  assert.equal(await plan(visible()), 3, "without the authoritative inventory the hidden draft number would be reused");

  // Its notes stay pending: reserving b3 consumes no fragment and no file.
  assert.equal(execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }), "");

  // The handoff only needs the highest numbered draft even if the reader
  // can see lower numbered drafts or unrelated unpublished names.
  state.releases = [...state.releases, { ...state.releases[0]!, tag_name: "b3", draft: true },
    { ...state.releases[0]!, tag_name: "unpublished-name", draft: true }];
  state.inventory = [...visible().filter(({ draft }) => !draft), { tag_name: "b5", draft: true }];
  assert.equal(await plan(), 6);
  assert.equal(state.backportChecks, 0);
});

test("an incomplete, stale, or foreign inventory fails closed before any number is chosen", async (t) => {
  const { state, plan, visible } = reconcileFixture(t);
  await assert.rejects(plan(null), /missing authoritative release inventory/);
  state.inventory = undefined;
  // Missing a published release (truncated) or adding one (foreign/stale) disagrees with the read listing.
  await assert.rejects(plan([]), /disagrees with the read-only published listing/);
  await assert.rejects(plan([...visible(), { tag_name: "v9", draft: false }]), /disagrees with the read-only published listing/);
  await assert.rejects(plan([{ tag_name: "b1", draft: true }]), /disagrees with the read-only published listing/);
  // A draft the read token can see must be in the authoritative inventory.
  state.releases = [...state.releases, { ...state.releases[0]!, tag_name: "b4", draft: true }];
  await assert.rejects(plan(visible().filter(({ draft }) => !draft)), /missing a numbered draft the read-only listing shows/);
  state.releases = state.releases.slice(0, 1);
  // Unrelated non-numbered drafts do not participate in the reservation high
  // water mark. A protected numbered ref is still counted independently.
  assert.equal(await plan([...visible(), { tag_name: "untagged-0123abcd", draft: true }]), await plan(visible()));
  // An unknown draft state in the read listing is not proof of publication.
  state.releases = [{ ...state.releases[0]!, draft: "false" as unknown as boolean }];
  await assert.rejects(plan([{ tag_name: "b1", draft: false }]), /unknown release identity or draft state/);
});

test("preflight binds the inventory hand-off to this attempt and rejects malformed data before remote reads", async (t) => {
  const { root, base } = repo(t);
  const fetchImpl: Fetch = async () => assert.fail("an unusable inventory must fail before any remote request");
  const env = { ...trustedEnv(base), RELEASE_INVENTORY: "[]", RELEASE_INVENTORY_ATTEMPT: "2" };
  const pending = () => ({ pendingFragmentCount: (input: { repoRoot: string; base: string }) => {
    assert.deepEqual(input, { repoRoot: root, base });
    return 1;
  } });
  const cases: Env[] = [
    { RELEASE_INVENTORY_ATTEMPT: "1" }, { RELEASE_INVENTORY_ATTEMPT: "" }, { RELEASE_INVENTORY: "" },
    { RELEASE_INVENTORY: "{}" }, { RELEASE_INVENTORY: "not json" }, { RELEASE_INVENTORY: "[null]" },
    { RELEASE_INVENTORY: JSON.stringify([{ tag_name: "b2", draft: "true" }]) },
    { RELEASE_INVENTORY: JSON.stringify([{ tag_name: "", draft: true }]) },
    { RELEASE_INVENTORY: JSON.stringify([{ tag_name: "b2", draft: true, body: "notes" }]) },
    { RELEASE_INVENTORY: JSON.stringify([{ tag_name: "private-draft", draft: true }]) },
    { RELEASE_INVENTORY: JSON.stringify([{ tag_name: "b2", draft: true }, { tag_name: "b3", draft: true }]) },
    { RELEASE_INVENTORY: JSON.stringify(Array.from({ length: 2001 }, () => ({ tag_name: "b2", draft: true }))) },
  ];
  for (const override of cases) {
    await assert.rejects(planRelease({ repoRoot: root, env: { ...env, ...override }, fetchImpl, loadFragments: pending }),
      /release inventory/, JSON.stringify(override).slice(0, 80));
  }
  const skipped = { ...env, RELEASE_INVENTORY: "", RELEASE_INVENTORY_ATTEMPT: "" };
  await assert.rejects(planRelease({ repoRoot: root, env: skipped, fetchImpl, loadFragments: pending }), /release inventory/,
    "pending fragments never proceed without the current attempt's inventory");
  assert.deepEqual(await planRelease({ repoRoot: root, env: skipped, fetchImpl }), { outcome: "no-change" },
    "a skipped inventory job is fine only when the exact source has no pending fragments");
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
  // The folded-target CI of this attempt is the only release CI gate: a
  // skipped, still-running, or other-commit (stale) leg, or a duplicate leg
  // standing in for a missing one, never counts.
  await assert.rejects(run([{ ...jobs[0]!, conclusion: "skipped" }, ...jobs.slice(1)]), /does not have nine/);
  await assert.rejects(run([{ ...jobs[0]!, status: "in_progress", conclusion: null as unknown as string }, ...jobs.slice(1)]), /does not have nine/);
  await assert.rejects(run([{ ...jobs[0]!, head_sha: "a".repeat(40) }, ...jobs.slice(1)]), /does not have nine/);
  await assert.rejects(run([...jobs.slice(1), jobs[1]!]), /does not have nine/);
});

const CURRENT_PROVENANCE = "pi-review-gate-release-provenance/3";
const LEGACY_PROVENANCE = "pi-review-gate-release-provenance/2";
const RELEASE_WORKFLOW_REF = `${REPO}/.github/workflows/release.yml@refs/heads/main`;
type MainCi = { id: string; attempt: string };
interface RecordInput {
  schema: string; n: number; base: string; target: string; tree: string; changelogSha256: string; notesSha256: string;
  notesBlock: string; runId: string; attempt: string; mainCi?: MainCi;
}

// Literal published shapes, written out field by field (never produced by the
// code under test): the current manifest names only the release run; the
// legacy manifest b384 and earlier carry also records the main push CI run.
function literalManifest(input: RecordInput) {
  const { schema, n, base, target, tree, changelogSha256, notesSha256, notesBlock, runId, attempt, mainCi } = input;
  const version = `0.1.0-dev.${n}`;
  const release = { repository: REPO, workflowRef: RELEASE_WORKFLOW_REF, id: runId, attempt };
  return { schema, package: { name: "pi-review-gate", version }, release: { tag: `b${n}`, prerelease: true, number: n },
    source: { kind: "release-branch-fold", repository: REPO, sha: target, tree, base: { ref: "refs/heads/main", sha: base },
      branch: { ref: `refs/heads/release/b${n}-${runId}-${attempt}` }, changelog: { path: "CHANGELOG.md", sha256: changelogSha256 },
      notes: { sha256: notesSha256, renderedSha256: createHash("sha256").update(notesBlock).digest("hex") } },
    runs: mainCi ? { mainCi: { repository: REPO, workflow: ".github/workflows/ci.yml", event: "push", id: mainCi.id, attempt: mainCi.attempt }, release }
      : { release },
    artifacts: { [`pi-review-gate-${version}.tgz`]: { sha256: "d".repeat(64), size: 7458446 } } };
}

// The exact body layout; `mainCi` adds the line the earlier producer rendered.
function literalBody(input: RecordInput, manifest: unknown) {
  const { n, base, target, notesSha256, notesBlock, runId, attempt, mainCi } = input;
  const tag = `b${n}`;
  const version = `0.1.0-dev.${n}`;
  return [
    `<!-- pi-review-gate-release ${JSON.stringify({ schema: "pi-review-gate-release-branch-identity/1", repository: REPO, sha: target, base, tag, version, notesSha256 })} -->`,
    "",
    `Prerelease \`${tag}\` of \`pi-review-gate@${version}\`.`,
    "",
    `- Source: ${REPO}@${target}`,
    `- Release fold: main ${base} folded on \`release/b${n}-${runId}-${attempt}\` (release number ${n})`,
    `- Changelog notes digest: ${notesSha256}`,
    ...(mainCi ? [`- Main CI: workflow run ${mainCi.id} attempt ${mainCi.attempt}`] : []),
    `- Release workflow: run ${runId} attempt ${attempt}`,
    "",
    notesBlock,
    "",
    "```json",
    JSON.stringify(manifest, null, 2),
    "```",
    "",
  ].join("\n");
}

// One immutable published record served read-only. Every request is recorded;
// no Actions (CI run) endpoint exists on this fake.
function servedRecord(input: RecordInput, overrides: { manifest?: unknown; body?: string } = {}) {
  const manifest = overrides.manifest ?? literalManifest(input);
  const buffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const version = `0.1.0-dev.${input.n}`;
  const asset = { name: "provenance.json", id: 2, state: "uploaded", size: buffer.length, digest: `sha256:${createHash("sha256").update(buffer).digest("hex")}` };
  const assets = expectedAssetNames(`pi-review-gate-${version}.tgz`, input.n).map((name) => name === asset.name ? asset : { ...asset, name });
  const release = { tag_name: `b${input.n}`, target_commitish: input.target, immutable: true, draft: false, prerelease: true,
    published_at: "2026-12-07T20:07:00Z", assets, body: overrides.body ?? literalBody(input, manifest) };
  const requests: string[] = [];
  const api = { getTag: async (ref: string) => { requests.push(`tag ${ref}`); return { ref, object: { type: "commit", sha: input.target } }; },
    downloadAsset: async (id: number) => { requests.push(`asset ${id}`); assert.equal(id, 2); return { status: 200, buffer }; } };
  return { release, api, manifest, requests };
}

function foldFixture(t: { after(fn: () => void): void }, n: number, content: string) {
  const { root, git, base } = repo(t);
  const text = `# Changelog\n\n## [0.1.0-dev.${n}]\n\n${content}\n\n## Previous builds\n\n- Older work.\n`;
  writeFileSync(join(root, "CHANGELOG.md"), text);
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "fold fixture");
  const target = git("rev-parse", "HEAD");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const notesSha256 = digest(`fixture fold ${n}`);
  const fragments = { verifyReleaseFold: (input: { base: string; target: string; n: number }) => {
    assert.deepEqual(input, { repoRoot: root, base, target, n });
    return { notesSha256 };
  } };
  return { root, base, target, tree: git("rev-parse", "HEAD^{tree}"), text, changelogSha256: digest(text), notesSha256, fragments };
}

test("published fold verification binds the remote immutable asset and displayed notes to the exact repository tree; new records claim no main CI", async (t) => {
  const n = 3;
  const { root, base, target, tree, text, changelogSha256, notesSha256, fragments } = foldFixture(t, n, "- Fixture release.");
  const { notesBlock } = deriveReleaseNotes({ text, n, tag: "b3" });
  const input: RecordInput = { schema: CURRENT_PROVENANCE, n, base, target, tree, changelogSha256, notesSha256, notesBlock, runId: "9", attempt: "1" };
  const served = servedRecord(input);
  // The shared renderer produces exactly the literal current body: no main CI line.
  const rendered = branchReleaseBody({ mode: "branch", provenanceSchema: CURRENT_PROVENANCE, base, target, n, tag: "b3", version: "0.1.0-dev.3",
    notesSha256, branch: "release/b3-9-1", runId: "9", attempt: "1" }, served.manifest, notesBlock);
  assert.equal(rendered, served.release.body);
  assert.doesNotMatch(rendered, /Main CI/);
  const verify = (record: typeof served, expectedRun?: { runId: string; attempt: string; branch: string }) =>
    verifyPublishedFold({ api: record.api, repoRoot: root, release: record.release, target, n, fragments, expectedRun });
  assert.deepEqual(await verify(served), { base, target, producer: { runId: "9", attempt: "1" } });
  assert.deepEqual(await verify(served, { runId: "9", attempt: "1", branch: "release/b3-9-1" }), { base, target, producer: { runId: "9", attempt: "1" } });
  assert.ok(served.requests.every((request) => !request.includes("actions")), "verification reads no CI run");
  await assert.rejects(verify(served, { runId: "9", attempt: "2", branch: "release/b3-9-2" }), /cannot verify immutable/);
  const variant = (release: Partial<typeof served.release>) => ({ ...served, release: { ...served.release, ...release } });
  await assert.rejects(verify(variant({ draft: true })), /cannot verify immutable/);
  await assert.rejects(verify(variant({ assets: [] })), /cannot verify immutable/);
  await assert.rejects(verify(variant({ body: served.release.body.replace("- Fixture release.", "- Unrelated notes.") })), /cannot verify immutable/);
  await assert.rejects(verify(variant({ assets: served.release.assets.map((item) => item.name === "provenance.json" ? { ...item, digest: `sha256:${"0".repeat(64)}` } : item) })), /cannot verify immutable/);
  // A current record never carries a main CI claim, in the manifest or the body.
  const withMainCi = { ...input, mainCi: { id: "7", attempt: "2" } };
  await assert.rejects(verify(servedRecord(input, { manifest: literalManifest(withMainCi) })), /cannot verify immutable/);
  await assert.rejects(verify(servedRecord(input, { body: literalBody(withMainCi, literalManifest(input)) })), /cannot verify immutable/);
  const claimed = literalManifest(withMainCi);
  await assert.rejects(verify(servedRecord(withMainCi, { manifest: claimed, body: literalBody(input, claimed) })), /cannot verify immutable/);
  // An unknown schema, or the legacy schema without its recorded main CI run, fails.
  for (const schema of ["pi-review-gate-release-provenance/1", "pi-review-gate-release-provenance/4", LEGACY_PROVENANCE]) {
    await assert.rejects(verify(servedRecord({ ...input, schema })), /cannot verify immutable/, schema);
  }
});

test("a b384-shaped legacy record keeps verifying read-only with its recorded main CI run and original body", async (t) => {
  const n = 384;
  const content = "- Separate nightly and on-demand numbered prereleases from `main` integration.";
  const { root, base, target, tree, text, changelogSha256, notesSha256, fragments } = foldFixture(t, n, content);
  const { notesBlock } = deriveReleaseNotes({ text, n, tag: "b384" });
  const mainCi = { id: "47896134485", attempt: "1" };
  const input: RecordInput = { schema: LEGACY_PROVENANCE, n, base, target, tree, changelogSha256, notesSha256, notesBlock,
    runId: "47900981914", attempt: "1", mainCi };
  const served = servedRecord(input);
  assert.match(served.release.body, /^- Main CI: workflow run 47896134485 attempt 1$/m);
  const verify = (record: typeof served, expectedRun?: { runId: string; attempt: string; branch: string }) =>
    verifyPublishedFold({ api: record.api, repoRoot: root, release: record.release, target, n, fragments, expectedRun });
  // Preflight's previous-release gate, backport PR CI, and the distinct-run
  // recovery opener all verify it without a run binding; nothing is rewritten.
  const before = JSON.stringify(served.release);
  assert.deepEqual(await verify(served), { base, target, producer: { runId: "47900981914", attempt: "1" } });
  assert.equal(JSON.stringify(served.release), before);
  assert.deepEqual(served.requests, ["tag refs/tags/b384", "asset 2"], "read-only: the exact tag and the immutable manifest only");
  // Only the current producer's own run binds a same-run opener.
  await assert.rejects(verify(served, { runId: "47900981914", attempt: "1", branch: "release/b384-47900981914-1" }), /cannot verify immutable/);
  // Its exact old shape is required: the recorded main CI run, its line in the
  // body, and agreement between the two.
  const { mainCi: _dropped, ...withoutMainCi } = input;
  await assert.rejects(verify(servedRecord(input, { manifest: literalManifest({ ...withoutMainCi, schema: LEGACY_PROVENANCE }) })), /cannot verify immutable/);
  await assert.rejects(verify(servedRecord(input, { body: literalBody(withoutMainCi, served.manifest) })), /cannot verify immutable/);
  await assert.rejects(verify(servedRecord(input, { body: literalBody({ ...input, mainCi: { id: "47896134486", attempt: "1" } }, served.manifest) })), /cannot verify immutable/);
  const relabeled = { ...literalManifest(input), schema: CURRENT_PROVENANCE };
  await assert.rejects(verify(servedRecord(input, { manifest: relabeled })), /cannot verify immutable/);
  await assert.rejects(verify(servedRecord(input, { body: served.release.body.replace(content, "- Different notes.") })), /cannot verify immutable/);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const realFragments = loadReleaseModule<any>("fragments.cjs");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const branchPlan = loadReleaseModule<any>("branch-plan.cjs");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const publisher = loadReleaseModule<any>("publish.cjs");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const changelogRules = loadReleaseModule<any>("changelog.cjs");

test("an oversized real fold keeps every note in the exact fold and backport and publishes one exact-commit link", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-branch-oversized-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
  git("init", "-q", "--initial-branch=main");
  const prior = "# Changelog\n\nIntro.\n\n## [0.1.0-dev.4]\n\n- Prior build.\n\n## Previous builds\n\n- Older work.\n";
  writeFileSync(join(root, "CHANGELOG.md"), prior);
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "prior release");
  // Individually valid fragments (each under the 16 KiB fragment limit) whose
  // `<` escaping makes the aggregate inline body far exceed the budget.
  mkdirSync(join(root, "changes"));
  const fragmentText: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const lines = Array.from({ length: 230 }, (_, line) => `- note ${index}.${line}: ${"< ".repeat(24)}<`);
    const text = `### Changed\n\n${lines.join("\n")}\n`;
    assert.ok(Buffer.byteLength(text) < 16 * 1024);
    assert.deepEqual(realFragments.validateFragmentBytes(Buffer.from(text)), []);
    fragmentText.push(text);
    writeFileSync(join(root, "changes", `oversized-${index}.md`), text);
  }
  git("add", "-A");
  git("commit", "-qm", "main with fragments");
  const base = git("rev-parse", "HEAD");
  const n = 5;
  const tag = "b5";
  const version = "0.1.0-dev.5";
  const { target, notesSha256 } = realFragments.foldRelease({ repoRoot: root, base, n });

  // The fold carries every note verbatim, unsplit, under the next number; the
  // earlier sections are byte-for-byte unchanged and nothing is renumbered.
  const folded = git("show", `${target}:CHANGELOG.md`);
  const notes = fragmentText.join("\n").slice(0, -1);
  assert.equal(changelogRules.extractBuildSection(folded, n).content, notes);
  assert.equal(digest(notes), notesSha256);
  assert.equal(folded, `# Changelog\n\nIntro.\n\n## [0.1.0-dev.5]\n\n${notes}\n\n## [0.1.0-dev.4]\n\n- Prior build.\n\n## Previous builds\n\n- Older work.`);
  assert.deepEqual(changelogRules.parseChangelog(folded).numbered.map(({ n: number }: { n: number }) => number), [5, 4]);
  const inline = changelogRules.renderChangesDetails({ tag, n, content: notes });
  assert.ok(Buffer.byteLength(inline) > 2 * publisher.MAX_BRANCH_RELEASE_BODY_BYTES);

  // Plan and branch creation render the linked form from the exact fold.
  const rendered = branchPlan.foldReleaseNotes({ repoRoot: root, target, n });
  assert.equal(rendered.notesForm, "linked");
  const link = `https://github.com/${REPO}/blob/${target}/CHANGELOG.md#010-dev5`;
  assert.ok(rendered.notesBlock.includes(`](${link})`));
  assert.ok(!rendered.notesBlock.includes("note 0.0"), "no partial notes are embedded");
  assert.ok(publisher.worstCaseBranchBodyBytes({ n, notesBlock: rendered.notesBlock }) <= publisher.MAX_BRANCH_RELEASE_BODY_BYTES);

  // The backport lands the identical full section on main.
  const backportTree = realFragments.expectedBackportTree({ repoRoot: root, target, n, main: base }).tree;
  const backport = git("commit-tree", backportTree, "-p", base, "-m", "backport b5");
  assert.equal(realFragments.verifyLandedBackport({ repoRoot: root, target, n, main: backport }), true);
  assert.equal(changelogRules.extractBuildSection(git("show", `${backport}:CHANGELOG.md`), n).content, notes);

  // Published verification with the REAL fold verifier: the immutable manifest
  // binds the rendered link digest, and the body must be exactly the linked one.
  const tree = git("rev-parse", `${target}^{tree}`);
  const changelogBytes = execFileSync("git", ["-C", root, "cat-file", "blob", `${target}:CHANGELOG.md`]);
  const eligibility = { mode: "branch", provenanceSchema: CURRENT_PROVENANCE, base, target, n, tag, version, notesSha256, branch: "release/b5-9-1",
    runId: "9", attempt: "1" };
  const record = (notesBlock: string, bodyFor = (manifest: unknown) => publisher.branchReleaseBody(eligibility, manifest, notesBlock)) => {
    const manifest = { schema: CURRENT_PROVENANCE, package: { name: "pi-review-gate", version },
      release: { tag, prerelease: true, number: n }, source: { kind: "release-branch-fold", repository: REPO, sha: target, tree,
        base: { ref: "refs/heads/main", sha: base }, branch: { ref: "refs/heads/release/b5-9-1" },
        changelog: { path: "CHANGELOG.md", sha256: digest(changelogBytes) }, notes: { sha256: notesSha256, renderedSha256: digest(notesBlock) } },
      runs: { release: { repository: REPO, workflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`, id: "9", attempt: "1" } } };
    const buffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const asset = { name: "provenance.json", id: 2, state: "uploaded", size: buffer.length, digest: `sha256:${digest(buffer)}` };
    const assets = expectedAssetNames(`pi-review-gate-${version}.tgz`, n).map((name) => name === asset.name ? asset : { ...asset, name });
    const release = { tag_name: tag, target_commitish: target, immutable: true, draft: false, prerelease: true,
      published_at: "2026-01-01T00:00:00Z", assets, body: bodyFor(manifest) };
    const api = { getTag: async (ref: string) => ({ ref, object: { type: "commit", sha: target } }), downloadAsset: async () => ({ status: 200, buffer }) };
    return verifyPublishedFold({ api, repoRoot: root, release, target, n, fragments: realFragments });
  };
  const body = (manifest: unknown) => publisher.branchReleaseBody(eligibility, manifest, rendered.notesBlock);
  assert.ok(Buffer.byteLength(body({})) <= publisher.MAX_BRANCH_RELEASE_BODY_BYTES);
  assert.deepEqual(await record(rendered.notesBlock), { base, target, producer: { runId: "9", attempt: "1" } });

  // A link to any other commit (here the base, then a floating main) fails,
  // even when the manifest digest is recomputed for the altered block.
  for (const wrong of [`/blob/${base}/`, "/blob/main/"]) {
    const altered = rendered.notesBlock.split(`/blob/${target}/`).join(wrong);
    assert.notEqual(altered, rendered.notesBlock);
    await assert.rejects(record(altered, (manifest) => body(manifest).replace(rendered.notesBlock, altered)), /cannot verify immutable/);
    await assert.rejects(record(rendered.notesBlock, (manifest) => body(manifest).replace(rendered.notesBlock, altered)), /cannot verify immutable/);
  }
  // The oversized inline form is never the verified body.
  await assert.rejects(record(inline, (manifest) => body(manifest).replace(rendered.notesBlock, inline)), /cannot verify immutable/);
});

test("only the exact merged backport squash unblocks a scheduled or dispatched run, before the fold, branch, or reservation; preflight never reads main CI", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-branch-order-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  const fragment = (name: string, note: string) => {
    writeFileSync(join(root, "changes", name), `### Changed\n\n- ${note}\n`);
    git("add", "-A");
    git("commit", "-qm", `add ${name}`);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "--initial-branch=main");
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## Previous builds\n\n- Older.\n");
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "baseline");
  mkdirSync(join(root, "changes"));
  const published = fragment("issue-1-a.md", "First note.");
  const { target: b2 } = realFragments.foldRelease({ repoRoot: root, base: published, n: 2 });
  git("tag", "b2", b2);
  // A later PR lands while b2's automatic backport PR is still open (or was
  // closed unmerged): frozen main has a pending fragment but no exact backport.
  const unlanded = fragment("issue-2-b.md", "Second note.");
  const exactTree = realFragments.expectedBackportTree({ repoRoot: root, target: b2, n: 2, main: unlanded }).tree;

  const record = { tag_name: "b2", target_commitish: b2, draft: false, prerelease: true, immutable: true, published_at: "2026-01-01T00:00:00Z" };
  const inventory = JSON.stringify([{ tag_name: "b2", draft: false }]);
  // Main push CI of the frozen base still runs independently, but preflight
  // must never query, wait for, or require it: this fake would answer as a
  // missing, still-running, or failed run, and every Actions request is recorded.
  type MainCiState = "missing" | "pending" | "failed";
  const mainCiRuns = (state: MainCiState, base: string) => state === "missing" ? [] : [{ id: 17, run_attempt: 1, head_sha: base, head_branch: "main",
    event: "push", path: ".github/workflows/ci.yml", head_repository: { full_name: REPO },
    status: state === "pending" ? "in_progress" : "completed", conclusion: state === "pending" ? null : "failure" }];
  const plan = async (base: string, event: string, pulls: unknown[], detail: unknown, mainCi: MainCiState = "failed") => {
    const requests: string[] = [];
    const reply = (body: unknown) => ({ status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    const fetchImpl = (async (input: string) => {
      const url = new URL(input);
      assert.equal(url.hostname, "api.github.com");
      const path = url.pathname.replace(`/repos/${REPO}`, "");
      requests.push(path);
      if (path === "/releases") return reply([record]);
      if (path === "/git/ref/tags%2Fb2") return reply({ ref: "refs/tags/b2", object: { type: "commit", sha: b2 } });
      if (path === "/pulls") {
        assert.equal(url.searchParams.get("head"), "rfairburn:backport/b2");
        assert.equal(url.searchParams.get("state"), "all");
        return reply(pulls);
      }
      if (path === "/pulls/7") return reply(detail);
      const runs = mainCiRuns(mainCi, base);
      if (path === "/actions/workflows/ci.yml/runs") return reply({ total_count: runs.length, workflow_runs: runs });
      return assert.fail(`unexpected request ${path}`);
    }) as unknown as Fetch;
    const objects = git("count-objects", "-v");
    const refs = git("for-each-ref");
    const result = planRelease({ repoRoot: root, fetchImpl, env: { ...trustedEnv(base), GITHUB_EVENT_NAME: event,
      RELEASE_INVENTORY: inventory, RELEASE_INVENTORY_ATTEMPT: "2" }, verifyPublication: async (input) => {
      assert.equal(input.target, b2);
      assert.equal(input.n, 2);
      return { base: published };
    } });
    return { result, requests, objects, refs };
  };
  const blocked = async (base: string, pulls: unknown[], detail: unknown, problem: RegExp) => {
    for (const event of ["schedule", "workflow_dispatch"]) {
      const { result, requests, objects, refs } = await plan(base, event, pulls, detail);
      await assert.rejects(result, (error: Error) => error.message.startsWith(
        `Blocked before CI: published b2 (${b2}) has no validated changelog backport on frozen main ${base}`) && problem.test(error.message), event);
      assert.ok(requests.length > 0 && requests.every((path) => !path.startsWith("/actions/")), `${event}: no main CI query`);
      assert.equal(git("count-objects", "-v"), objects, `${event}: no fold commit is written`);
      assert.equal(git("for-each-ref"), refs, `${event}: no branch or tag reservation`);
    }
  };
  // The backport pull request's head may have been updated after creation;
  // only its canonical identity and merge commit matter here.
  const merged = (merge: string) => mergedPull(2, merge, { number: 7, html_url: `https://github.com/${REPO}/pull/7` });
  await blocked(unlanded, [], null, /0 pull requests for backport\/b2/);
  await blocked(unlanded, [{ number: 7 }], { ...merged(unlanded), state: "open", merged: false, merge_commit_sha: null }, /not merged/);

  // The same consumed path re-added by a later pull request after the squash.
  const squashAndReAdd = (amend?: () => void) => {
    git("reset", "-q", "--hard", git("commit-tree", exactTree, "-p", unlanded, "-m", "Backport b2 changelog (#7)"));
    if (amend) {
      amend();
      git("add", "-A");
      git("commit", "-q", "--amend", "-m", "Backport b2 changelog (#7)");
    }
    const squash = git("rev-parse", "HEAD");
    return { squash, later: fragment("issue-1-a.md", "Re-added note.") };
  };
  // A canonical merged bot record whose squash is not the exact backport of
  // its own parent (an extra file, or one more fragment removed) still blocks.
  for (const amend of [() => writeFileSync(join(root, "extra.md"), "extra\n"), () => rmSync(join(root, "changes", "issue-2-b.md"))]) {
    const { squash, later } = squashAndReAdd(amend);
    await blocked(later, [{ number: 7 }], merged(squash), /does not equal the expected b2 backport/);
  }
  // A merge commit off the frozen main first-parent history blocks too.
  const { squash, later } = squashAndReAdd();
  await blocked(later, [{ number: 7 }], merged(b2), /not a single-parent commit on the frozen main first-parent history/);

  // The exact squash lands: the predecessor is accepted even though the later
  // same-path fragment is present, and that fragment folds normally into b3.
  for (const event of ["schedule", "workflow_dispatch"]) {
    for (const mainCi of ["missing", "pending", "failed"] as MainCiState[]) {
      const { result, requests } = await plan(later, event, [{ number: 7 }], merged(squash), mainCi);
      const outcome = await result as { outcome: string; plan: Record<string, unknown> & { n: number; base: string; target: string } };
      assert.equal(outcome.outcome, "build", `${event}/${mainCi}`);
      assert.equal(outcome.plan.n, 3);
      assert.equal(outcome.plan.base, later);
      // The plan binds only this run attempt and the exact fold: no main CI run.
      assert.deepEqual(Object.keys(outcome.plan), ["schema", "base", "target", "n", "branch", "runId", "attempt", "notesSha256"]);
      assert.equal(outcome.plan.schema, "pi-review-gate-release-branch-plan/2");
      assert.deepEqual(requests.filter((path) => path.startsWith("/actions/")), [], `${event}/${mainCi}: preflight never reads main CI`);
      const folded = git("show", `${outcome.plan.target}:CHANGELOG.md`);
      assert.equal(changelogRules.extractBuildSection(folded, 3).content, "### Changed\n\n- Re-added note.\n\n### Changed\n\n- Second note.");
      assert.equal(changelogRules.extractBuildSection(folded, 2).content, "### Changed\n\n- First note.");
    }
  }
});

test("fold notes that cannot render stop preflight and branch creation before any remote step", (t) => {
  const { root, git } = repo(t);
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## [0.1.0-dev.4]\n\n- Stale number.\n\n## Previous builds\n\n- Older.\n");
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "stale fold");
  const target = git("rev-parse", "HEAD");
  assert.throws(() => branchPlan.foldReleaseNotes({ repoRoot: root, target, n: 5 }), /folded release notes cannot be rendered: .*topmost/);
  writeFileSync(join(root, "CHANGELOG.md"), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "invalid utf-8");
  assert.throws(() => branchPlan.foldReleaseNotes({ repoRoot: root, target: git("rev-parse", "HEAD"), n: 5 }), /not valid UTF-8/);
});

test("a legacy record re-derives its own published notes form; new records use the current budget", async (t) => {
  const n = 7;
  const tag = "b7";
  // Notes the current (smaller) worst-case body fits inline exactly at the
  // budget, while the legacy worst case (its main CI line and run) did not.
  const empty = changelogRules.renderChangesDetails({ tag, n, content: "- " });
  const overhead = publisher.worstCaseBranchBodyBytes({ n, notesBlock: empty });
  const legacyOverhead = publisher.worstCaseBranchBodyBytes({ n, notesBlock: empty, provenanceSchema: LEGACY_PROVENANCE });
  assert.ok(legacyOverhead > overhead, "the legacy worst case also carries a main CI line and run");
  const content = `- ${"x".repeat(publisher.MAX_BRANCH_RELEASE_BODY_BYTES - overhead)}`;
  const { root, base, target, tree, text, changelogSha256, notesSha256, fragments } = foldFixture(t, n, content);
  const current = publisher.renderBranchReleaseNotes({ text, n, tag, target });
  const legacy = publisher.renderBranchReleaseNotes({ text, n, tag, target, provenanceSchema: LEGACY_PROVENANCE });
  assert.equal(current.notesForm, "inline");
  assert.equal(legacy.notesForm, "linked");
  assert.throws(() => publisher.renderBranchReleaseNotes({ text, n, tag, target, provenanceSchema: "pi-review-gate-release-provenance/4" }), /no known provenance schema/);
  const verify = (input: RecordInput) => {
    const served = servedRecord(input);
    return verifyPublishedFold({ api: served.api, repoRoot: root, release: served.release, target, n, fragments });
  };
  const shared = { n, base, target, tree, changelogSha256, notesSha256, runId: "9", attempt: "1" };
  const legacyInput: RecordInput = { ...shared, schema: LEGACY_PROVENANCE, notesBlock: legacy.notesBlock, mainCi: { id: "7", attempt: "2" } };
  assert.deepEqual(await verify(legacyInput), { base, target, producer: { runId: "9", attempt: "1" } });
  await assert.rejects(verify({ ...legacyInput, notesBlock: current.notesBlock }), /cannot verify immutable/);
  const currentInput: RecordInput = { ...shared, schema: CURRENT_PROVENANCE, notesBlock: current.notesBlock };
  assert.deepEqual(await verify(currentInput), { base, target, producer: { runId: "9", attempt: "1" } });
  await assert.rejects(verify({ ...currentInput, notesBlock: legacy.notesBlock }), /cannot verify immutable/);
});
