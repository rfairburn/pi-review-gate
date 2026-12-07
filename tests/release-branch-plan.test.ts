import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule } from "./helpers/release-scripts";

const REPO = "rfairburn/pi-review-gate";
const BASE = "b".repeat(40);
const { verifyPublishedFold } = loadReleaseModule<{
  verifyPublishedFold(options: { api: { getTag(ref: string): Promise<unknown>; downloadAsset(id: number): Promise<unknown> };
    repoRoot: string; release: unknown; target: string; n: number;
    fragments: { verifyReleaseFold(input: { base: string; target: string; n: number }): { notesSha256: string } } }): Promise<unknown>;
}>("published-fold.cjs");
const { deriveReleaseNotes } = loadReleaseModule<{
  deriveReleaseNotes(input: { text: string; n: number; tag: string }): { notesBlock: string };
}>("changelog.cjs");
const { branchReleaseBody, expectedAssetNames } = loadReleaseModule<{
  branchReleaseBody(eligibility: unknown, manifest: unknown, notesBlock: string): string;
  expectedAssetNames(tarballFilename: string, n: number): string[];
}>("publish.cjs");
const { CI_JOBS, exactMainCi, exactReleaseCi, planRelease, reconcile } = loadReleaseModule<{
  CI_JOBS: string[];
  exactMainCi(options: { fetchImpl: Fetch; base: string; token: string; waitMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<unknown>;
  exactReleaseCi(options: { env: Env; repoRoot: string; fetchImpl: Fetch }): Promise<unknown>;
  planRelease(options: { env: Env; repoRoot: string; fetchImpl: Fetch; loadFragments?: () => unknown }): Promise<unknown>;
  reconcile(options: { api: { listReleases(): Promise<unknown[]>; getTag(ref: string): Promise<unknown> };
    repoRoot: string; base: string; legacyTag: string; baseline: string; inventory?: Inventory;
    fragments: { verifyLandedBackport(input: { target: string; main: string; n: number }): boolean };
    verifyPublication(input: { release: unknown; target: string; n: number }): Promise<{ base: string }> }): Promise<number>;
}>("branch-plan.cjs");

type Env = Record<string, string>;
type Inventory = Array<{ tag_name: string; draft: boolean }>;
type Fetch = (url: string, init: { redirect: string }) => Promise<{ status: number; json: () => Promise<unknown> }>;
const exactRun = { id: 17, run_attempt: 2, head_sha: BASE, head_branch: "main", event: "push",
  status: "completed", conclusion: "success", path: ".github/workflows/ci.yml", head_repository: { full_name: REPO } };
const exactJobs = CI_JOBS.map((name) => ({ name, head_sha: BASE, status: "completed", conclusion: "success" }));

function response(body: unknown) { return { status: 200, json: async () => body }; }

function mainApi({ runs = [exactRun], jobs = exactJobs, current = exactRun }: {
  runs?: Array<Partial<typeof exactRun>>; jobs?: typeof exactJobs; current?: typeof exactRun;
} = {}): Fetch {
  return async (input, init) => {
    assert.equal(init.redirect, "error");
    const url = new URL(input);
    assert.equal(url.hostname, "api.github.com");
    const path = url.pathname.replace(`/repos/${REPO}`, "");
    if (path === "/actions/workflows/ci.yml/runs") {
      assert.equal(url.searchParams.get("head_sha"), BASE);
      assert.equal(url.searchParams.get("event"), "push");
      assert.equal(url.searchParams.get("branch"), "main");
      assert.equal(url.searchParams.has("status"), false, "never filter out a failed current attempt");
      return response({ total_count: runs.length, workflow_runs: runs });
    }
    if (path === "/actions/runs/17/attempts/2/jobs") return response({ total_count: jobs.length, jobs });
    if (path === "/actions/runs/17") return response(current);
    assert.fail(`unexpected ${path}`);
  };
}

const check = (fetchImpl: Fetch) => exactMainCi({ fetchImpl, base: BASE, token: "read-only-fixture", waitMs: 0 });

test("preflight verifies one exact main push attempt and all nine real successes", async () => {
  assert.deepEqual(await check(mainApi()), { mainCiRunId: 17, mainCiAttempt: 2 });
  await assert.rejects(check(mainApi({ runs: [] })), /bounded wait/);
  await assert.rejects(check(mainApi({ runs: [exactRun, exactRun] })), /one authoritative/);
  await assert.rejects(check(mainApi({ runs: [{ ...exactRun, head_sha: "a".repeat(40) }] })), /identity/);
  await assert.rejects(check(mainApi({ runs: [{ ...exactRun, event: "workflow_dispatch" }] })), /identity/);
  await assert.rejects(check(mainApi({ runs: [{ ...exactRun, conclusion: "failure" }] })), /concluded failure/);
  await assert.rejects(check(mainApi({ jobs: exactJobs.slice(1) })), /lacks nine/);
  await assert.rejects(check(mainApi({ jobs: [...exactJobs.slice(1), exactJobs[1]!] })), /lacks nine/);
  await assert.rejects(check(mainApi({ jobs: [{ ...exactJobs[0]!, conclusion: "skipped" }, ...exactJobs.slice(1)] })), /lacks nine/);
  await assert.rejects(check(mainApi({ current: { ...exactRun, run_attempt: 3 } })), /changed during/);
});

test("preflight waits only for the same SHA, under one elapsed deadline", async () => {
  let calls = 0;
  let clock = 0;
  const sleeps: number[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    if (url.includes("/ci.yml/runs?") && calls++ === 0) return mainApi({ runs: [] })(url, init);
    return mainApi()(url, init);
  };
  assert.deepEqual(await exactMainCi({ fetchImpl, base: BASE, token: "fixture", waitMs: 21_000,
    now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } }), { mainCiRunId: 17, mainCiAttempt: 2 });
  assert.deepEqual(sleeps, [20_000]);
});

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

test("cutover is opt-in and accepts no guest workflow, ref, or event", async (t) => {
  const { root, base } = repo(t);
  const fetchImpl: Fetch = async () => assert.fail("disabled release must make no remote requests");
  const env = trustedEnv(base);
  assert.deepEqual(await planRelease({ repoRoot: root, env, fetchImpl }), { outcome: "disabled" });
  const overrides: Env[] = [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_WORKFLOW_REF: "another/workflow" },
    { GITHUB_REF: "refs/heads/topic" }, { GITHUB_SHA: BASE }];
  for (const override of overrides) {
    await assert.rejects(planRelease({ repoRoot: root, env: { ...env, ...override }, fetchImpl }), /trusted main/);
  }
});

function reconcileFixture(t: { after(fn: () => void): void }) {
  const fixture = repo(t);
  const { root, legacy, base, baseline, folded } = fixture;
  const release = (tag_name: string, target_commitish: string, extra: Record<string, unknown> = {}) => ({ tag_name, target_commitish,
    draft: false, immutable: true, prerelease: true, published_at: "2026-01-01T00:00:00Z", ...extra });
  const state = { releases: [release("b1", legacy)] as Array<ReturnType<typeof release>>, backport: false, backportChecks: 0,
    inventory: undefined as Inventory | undefined };
  // The read-only credential lists only published releases, exactly as GitHub
  // serves a contents: read token; drafts reach the controller only through the
  // authoritative inventory unless a test opts into a leaking read listing.
  const api = { listReleases: async () => state.releases, getTag: async (ref: string) => ({ ref,
    object: { type: "commit", sha: ref.endsWith("b1") ? legacy : folded } }) };
  const fragments = { verifyLandedBackport: (input: { repoRoot?: string; target: string; main: string; n: number }) => {
    state.backportChecks += 1;
    assert.deepEqual(input, { repoRoot: root, target: folded, main: base, n: 3 });
    return state.backport;
  } };
  const visible = () => state.releases.map(({ tag_name, draft }) => ({ tag_name, draft }));
  // `null` withholds the inventory entirely.
  const plan = (override?: Inventory | null) => reconcile({ api, repoRoot: root, base, legacyTag: "b1", baseline, fragments,
    inventory: override === null ? undefined : override ?? state.inventory ?? visible(), verifyPublication: async (input) => {
      assert.equal(input.target, folded);
      assert.equal(input.n, 3);
      return { base: legacy };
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
  const env = { ...trustedEnv(base), NUMBERED_RELEASE_LEGACY_TAG: "b1", RELEASE_INVENTORY: "[]", RELEASE_INVENTORY_ATTEMPT: "2" };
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
    await assert.rejects(planRelease({ repoRoot: root, env: { ...env, ...override }, fetchImpl }),
      /release inventory/, JSON.stringify(override).slice(0, 80));
  }
  const loadFragments = () => assert.fail("disabled release loads nothing");
  const disabled = { ...env, NUMBERED_RELEASE_LEGACY_TAG: "", RELEASE_INVENTORY: "", RELEASE_INVENTORY_ATTEMPT: "" };
  assert.deepEqual(await planRelease({ repoRoot: root, env: disabled, fetchImpl, loadFragments }), { outcome: "disabled" },
    "a skipped inventory job is fine only while releases are not activated");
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
});

test("published fold verification binds the remote immutable asset and displayed notes to the exact repository tree", async (t) => {
  const { root, git, base } = repo(t);
  const n = 3;
  const tag = "b3";
  const version = "0.1.0-dev.3";
  const text = "# Changelog\n\n## [0.1.0-dev.3]\n\n- Fixture release.\n\n## Previous builds\n\n- Older work.\n";
  writeFileSync(join(root, "CHANGELOG.md"), text);
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "fold fixture");
  const target = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
  const notesSha256 = digest("fixture fold");
  const { notesBlock } = deriveReleaseNotes({ text, n, tag });
  const manifest = { schema: "pi-review-gate-release-provenance/2", package: { name: "pi-review-gate", version },
    release: { tag, prerelease: true, number: n }, source: { kind: "release-branch-fold", repository: REPO, sha: target, tree,
      base: { ref: "refs/heads/main", sha: base }, branch: { ref: "refs/heads/release/b3-9-1" },
      changelog: { path: "CHANGELOG.md", sha256: digest(text) }, notes: { sha256: notesSha256, renderedSha256: digest(notesBlock) } },
    runs: { release: { repository: REPO, workflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`, id: "9", attempt: "1" },
      mainCi: { repository: REPO, workflow: ".github/workflows/ci.yml", event: "push", id: "7", attempt: "2" } } };
  const body = branchReleaseBody({ mode: "branch", base, target, n, tag, version, notesSha256,
    branch: "release/b3-9-1", runId: "9", attempt: "1", mainCiRunId: "7", mainCiAttempt: "2" }, manifest, notesBlock);
  const buffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  const asset = { name: "provenance.json", id: 2, state: "uploaded", size: buffer.length, digest: `sha256:${digest(buffer)}` };
  const assets = expectedAssetNames(`pi-review-gate-${version}.tgz`, n).map((name) => name === asset.name ? asset : { ...asset, name });
  const release = { tag_name: tag, target_commitish: target, immutable: true, draft: false, prerelease: true,
    published_at: "2026-01-01T00:00:00Z", assets, body };
  const api = { getTag: async (ref: string) => ({ ref, object: { type: "commit", sha: target } }), downloadAsset: async (id: number) => {
    assert.equal(id, 2); return { status: 200, buffer };
  } };
  const verify = (record: typeof release) => verifyPublishedFold({ api, repoRoot: root, release: record, target, n,
    fragments: { verifyReleaseFold: (input) => {
      assert.deepEqual(input, { repoRoot: root, base, target, n });
      return { notesSha256 };
    } } });
  assert.deepEqual(await verify(release), { base, target });
  await assert.rejects(verify({ ...release, draft: true }), /cannot verify immutable/);
  await assert.rejects(verify({ ...release, assets: [] }), /cannot verify immutable/);
  await assert.rejects(verify({ ...release, body: body.replace("- Fixture release.", "- Unrelated notes.") }), /cannot verify immutable/);
  await assert.rejects(verify({ ...release, assets: assets.map((item) => item === asset ? { ...asset, digest: `sha256:${"0".repeat(64)}` } : item) }), /cannot verify immutable/);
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
  const eligibility = { mode: "branch", base, target, n, tag, version, notesSha256, branch: "release/b5-9-1",
    runId: "9", attempt: "1", mainCiRunId: "7", mainCiAttempt: "2" };
  const record = (notesBlock: string, bodyFor = (manifest: unknown) => publisher.branchReleaseBody(eligibility, manifest, notesBlock)) => {
    const manifest = { schema: "pi-review-gate-release-provenance/2", package: { name: "pi-review-gate", version },
      release: { tag, prerelease: true, number: n }, source: { kind: "release-branch-fold", repository: REPO, sha: target, tree,
        base: { ref: "refs/heads/main", sha: base }, branch: { ref: "refs/heads/release/b5-9-1" },
        changelog: { path: "CHANGELOG.md", sha256: digest(changelogBytes) }, notes: { sha256: notesSha256, renderedSha256: digest(notesBlock) } },
      runs: { release: { repository: REPO, workflowRef: `${REPO}/.github/workflows/release.yml@refs/heads/main`, id: "9", attempt: "1" },
        mainCi: { repository: REPO, workflow: ".github/workflows/ci.yml", event: "push", id: "7", attempt: "2" } } };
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
  assert.deepEqual(await record(rendered.notesBlock), { base, target });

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
