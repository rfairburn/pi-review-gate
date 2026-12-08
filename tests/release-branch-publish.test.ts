// Exact release-branch path: scoped plan context, read-only eligibility proof,
// distinct provenance, six-asset publication, and fail-closed rejections.
// The fold verifier (scripts/release/fragments.cjs) is injected through the
// public `verifyFold` option; no fixture stub module is written.
/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadReleaseModule } from "./helpers/release-scripts";

type Loose = any;
const common = loadReleaseModule<Loose>("common.cjs");
const eligibilityModule = loadReleaseModule<Loose>("eligibility.cjs");
const publish = loadReleaseModule<Loose>("publish.cjs");
const packaging = loadReleaseModule<Loose>("packaging.cjs");
const android = loadReleaseModule<Loose>("android.cjs");

const REPO = "rfairburn/pi-review-gate";
const WORKFLOW_REF = `${REPO}/.github/workflows/release.yml@refs/heads/main`;
const CERT = "a".repeat(64);
const NOTES_SHA = "d".repeat(64);
const RUN_ID = "777";
const ATTEMPT = "2";
const N = 5;
const BRANCH = `release/b${N}-${RUN_ID}-${ATTEMPT}`;
const API = `https://api.github.com/repos/${REPO}`;
const UPLOADS = `https://uploads.github.com/repos/${REPO}`;
const PLANTED = "planted-secret-value-zz";

function changelogFor(n: number, body: string): string {
  return ["# Changelog", "", "Intro.", "", `## [0.1.0-dev.${n}]`, "", body, "", "## Previous builds", "", "- Old.", ""].join("\n");
}

interface Repo { root: string; base: string; target: string; mainTip: string }

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function makeRepo(options: { foldChangelog?: string; baseOnMain?: boolean } = {}): Repo {
  const root = mkdtempSync(join(tmpdir(), "release-branch-"));
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "release-test@example.com");
  git(root, "config", "user.name", "release-test");
  const commit = (message: string, parents: string[], text: string): string => {
    const blob = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", root, "mktree"], { input: `100644 blob ${blob}\tCHANGELOG.md\n`, encoding: "utf8" }).trim();
    const args = ["commit-tree", tree, "-m", message];
    for (const parent of parents) args.push("-p", parent);
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  };
  const prior = changelogFor(N - 1, "### Fixed\n\n- Prior build.");
  const baseline = commit("baseline", [], prior);
  const base = commit("main base", [baseline], prior);
  const target = commit("fold release fragments", [base], options.foldChangelog ?? changelogFor(N, "### Added\n\n- Folded <change> one."));
  const side = commit("unrelated", [baseline], prior);
  const mainTip = commit("main later", [options.baseOnMain === false ? side : base], prior);
  git(root, "update-ref", "refs/remotes/origin/main", mainTip);
  git(root, "update-ref", "refs/heads/main", base);
  git(root, "reset", "--hard", "main");
  git(root, "checkout", "--detach", target);
  return { root, base, target, mainTip };
}

function plan(repo: Repo, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: "pi-review-gate-release-branch-plan/2",
    base: repo.base,
    target: repo.target,
    n: N,
    branch: BRANCH,
    runId: RUN_ID,
    attempt: ATTEMPT,
    notesSha256: NOTES_SHA,
    ...overrides,
  });
}

function branchEnv(repo: Repo, overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_TYPE: "branch",
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: repo.base,
    GITHUB_WORKFLOW_REF: WORKFLOW_REF,
    GITHUB_RUN_ID: RUN_ID,
    GITHUB_RUN_ATTEMPT: ATTEMPT,
    GITHUB_TOKEN: "test-token",
    RELEASE_BRANCH_PLAN: plan(repo),
    ANDROID_HOME: "/mock-sdk",
    ANDROID_SIGNING_CERT_SHA256: CERT,
    ...overrides,
  };
}

const FAKE_REPO: Repo = { root: "", base: "1".repeat(40), target: "2".repeat(40), mainTip: "3".repeat(40) };

// --- Mock GitHub API (stateful, records every request) ----------------------
interface Asset { id: number; name: string; size: number }
interface Release { id: number; tag_name: string; target_commitish: string; body: string; draft: boolean; prerelease: boolean; make_latest: string; assets: Asset[]; html_url: string; upload_url: string; name: string; immutable?: boolean; published_at?: string | null }

class Mock {
  refs = new Map<string, string>();
  releases = new Map<number, Release>();
  contents = new Map<number, Buffer>();
  requests: Array<{ method: string; url: string }> = [];
  statusOverride: ((method: string, path: string) => number | undefined) | undefined;
  onRequest: ((method: string, path: string) => void) | undefined;
  // Publication as GitHub reports it for a repository with immutable
  // releases: the publish PATCH records published_at and immutable:true.
  // Tests override these to model a mutable or retargeted publication.
  immutableOnPublish = true;
  publishedAtOnPublish: string | null = "2026-12-07T03:17:00Z";
  targetOnPublish: string | undefined;
  // Unrelated inventory records listed AHEAD of the stateful releases, so a
  // seeded draft lands beyond them in the paginated listing.
  inventory: Array<Record<string, unknown>> = [];
  private nextId = 1;
  private nextAsset = 100;

  constructor(repo: Repo) {
    this.refs.set(`refs/heads/${BRANCH}`, repo.target);
  }

  // The release-branch publisher never reads a CI run: main push CI is not a
  // release gate, and the folded-target evidence is checked by its own job.
  actionsReads() { return this.requests.filter((request) => new URL(request.url).pathname.includes("/actions/")); }

  writes() { return this.requests.filter((request) => request.method !== "GET"); }

  fetch = async (url: string, init?: { method?: string; body?: unknown }) => {
    const method = init?.method ?? "GET";
    this.requests.push({ method, url });
    const parsed = new URL(url);
    const respond = (status: number, body: unknown) => {
      const bytes = Buffer.from(body === undefined ? "" : JSON.stringify(body));
      return { status, text: async () => bytes.toString("utf8"), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    };
    const path = parsed.pathname.replace(`/repos/${REPO}`, "");
    this.onRequest?.(method, path);
    const forced = this.statusOverride?.(method, path);
    if (forced !== undefined) return respond(forced, { message: "forced" });
    if (parsed.origin === "https://uploads.github.com") {
      const id = Number(path.match(/releases\/(\d+)\/assets/)?.[1]);
      const content = Buffer.from(init?.body as Buffer);
      const asset = { id: this.nextAsset++, name: parsed.searchParams.get("name") ?? "", size: content.length };
      this.contents.set(asset.id, content);
      this.releases.get(id)?.assets.push(asset);
      return respond(201, asset);
    }
    const body = () => JSON.parse(String(init?.body ?? "{}"));
    let match: RegExpMatchArray | null;
    if ((match = path.match(/^\/git\/ref\/(.+)$/)) && method === "GET") {
      const ref = `refs/${decodeURIComponent(match[1])}`;
      const sha = this.refs.get(ref);
      return sha === undefined ? respond(404, { message: "Not Found" }) : respond(200, { ref, object: { sha, type: "commit" } });
    }
    if (path === "/git/refs" && method === "POST") {
      const { ref, sha } = body();
      if (this.refs.has(ref)) return respond(422, { message: "exists" });
      this.refs.set(ref, sha);
      return respond(201, { ref, object: { sha, type: "commit" } });
    }
    // A main CI run would read back as failed if anything asked for it.
    if (path.startsWith("/actions/")) return respond(200, { id: 4242, run_attempt: 1, status: "completed", conclusion: "failure" });
    if (path === "/releases" && method === "POST") {
      const input = body();
      if ([...this.releases.values()].some((release) => release.tag_name === input.tag_name)) return respond(422, { message: "exists" });
      const id = this.nextId++;
      const release: Release = { id, tag_name: input.tag_name, target_commitish: input.target_commitish, body: input.body, name: input.name, draft: true, prerelease: true, make_latest: "false", assets: [], html_url: `https://example.com/${id}`, upload_url: `${UPLOADS}/releases/${id}/assets{?name,label}` };
      this.releases.set(id, release);
      return respond(201, release);
    }
    if (path === "/releases" && method === "GET") {
      const perPage = Number(parsed.searchParams.get("per_page") ?? "30");
      const page = Number(parsed.searchParams.get("page") ?? "1");
      const all = [...this.inventory, ...this.releases.values()];
      return respond(200, all.slice((page - 1) * perPage, page * perPage));
    }
    if ((match = path.match(/^\/releases\/tags\/(.+)$/))) {
      const release = [...this.releases.values()].find((candidate) => candidate.tag_name === decodeURIComponent(match![1]) && !candidate.draft);
      return release ? respond(200, release) : respond(404, { message: "Not Found" });
    }
    if ((match = path.match(/^\/releases\/(\d+)$/))) {
      const release = this.releases.get(Number(match[1]));
      if (!release) return respond(404, { message: "Not Found" });
      if (method === "PATCH") {
        const patch = body();
        Object.assign(release, patch);
        if (patch.draft === false && release.published_at === undefined) {
          release.published_at = this.publishedAtOnPublish;
          release.immutable = this.immutableOnPublish;
          if (this.targetOnPublish !== undefined) release.target_commitish = this.targetOnPublish;
        }
      }
      return respond(200, release);
    }
    if ((match = path.match(/^\/releases\/assets\/(\d+)$/))) {
      const id = Number(match[1]);
      if (method === "DELETE") {
        for (const release of this.releases.values()) release.assets = release.assets.filter((asset) => asset.id !== id);
        return respond(204, undefined);
      }
      const content = this.contents.get(id) ?? Buffer.alloc(0);
      return { status: 200, text: async () => content.toString("utf8"), arrayBuffer: async () => content.buffer.slice(content.byteOffset, content.byteOffset + content.length) };
    }
    return respond(404, { message: `unrouted ${method} ${path}` });
  };
}

function androidRun(file: string, args: string[]) {
  if (file.endsWith("aapt2")) return { status: 0, stdout: `package: name='io.github.rfairburn.pireviewgate' versionCode='${N}' versionName='0.1.0+${N}'\nminSdkVersion:'33'\ntargetSdkVersion:'37'\n` };
  if (args[0] === "verify") {
    const forcedV2 = args.includes("--min-sdk-version");
    return { status: 0, stdout: `Verified using v2 scheme (APK Signature Scheme v2): ${forcedV2}\nVerified using v3 scheme (APK Signature Scheme v3): ${!forcedV2}\nNumber of signers: 1\n${forcedV2 ? "V2 Signer:" : "V3.0 Signer:"} certificate SHA-256 digest: ${CERT}\n` };
  }
  return { status: 0, stdout: "" };
}

function androidAssets(sourceSha: string) {
  const eligibility = { n: N, tag: `b${N}`, target: sourceSha };
  const apk = Buffer.from(`signed APK fixture for ${sourceSha}`);
  const sha256 = common.sha256Buffer(apk);
  const provenance = { schema: android.SCHEMA, source: android.identity(eligibility), unsigned: { sha256: "b".repeat(64), size: 12 }, signed: { sha256, size: apk.length }, certificateSha256: CERT, toolchain: android.TOOLCHAIN };
  return [
    { filename: `pi-review-gate-b${N}.apk`, buffer: apk },
    { filename: "ANDROID_SHA256SUMS", buffer: Buffer.from(`${sha256}  pi-review-gate-b${N}.apk\n`) },
    { filename: "android-provenance.json", buffer: Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`) },
  ].map((asset) => ({ ...asset, sha256: common.sha256Buffer(asset.buffer), size: asset.buffer.length }));
}

function fakeBuild({ eligibility }: { eligibility: Loose }) {
  const tarballFilename = publish.tarballFilenameFor(eligibility.version);
  const tarball = Buffer.from(`tarball for ${eligibility.target}`);
  const tarballSha256 = common.sha256Buffer(tarball);
  const provenance = publish.releaseProvenanceFor({ eligibility, tarballFilename, tarballSha256, tarballSize: tarball.length });
  const sums = Buffer.from(`${tarballSha256}  ${tarballFilename}\n`);
  const provenanceBuffer = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`);
  return Promise.resolve({
    assets: [
      { filename: tarballFilename, buffer: tarball, sha256: tarballSha256, size: tarball.length },
      { filename: "SHA256SUMS", buffer: sums, sha256: common.sha256Buffer(sums), size: sums.length },
      { filename: "provenance.json", buffer: provenanceBuffer, sha256: common.sha256Buffer(provenanceBuffer), size: provenanceBuffer.length },
    ],
    provenance,
    tarballFilename,
    tarballEntryCount: 3,
  });
}

const verifyFold = (expected = NOTES_SHA) => (input: { repoRoot: string; base: string; target: string; n: number }) => {
  assert.equal(typeof input.repoRoot, "string");
  return { notesSha256: expected };
};

async function runPublish(repo: Repo, github: Mock, options: { env?: Record<string, string | undefined>; androidSource?: string; fold?: Loose; inspectOnly?: boolean; build?: Loose } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "release-branch-scratch-"));
  try {
    const assets = androidAssets(options.androidSource ?? repo.target);
    for (const asset of assets) writeFileSync(join(scratch, asset.filename), asset.buffer);
    return await publish.publishRelease({
      env: { ...branchEnv(repo), EXPECTED_SIGNED_SHA256: assets[0].sha256, EXPECTED_SIGNED_METADATA_SHA256: assets[2].sha256, ANDROID_RELEASE_DIR: scratch, RUNNER_TEMP: scratch, ...options.env },
      fetchImpl: github.fetch,
      projectRoot: repo.root,
      scratchRoot: scratch,
      androidRun,
      inspectOnly: options.inspectOnly,
      verifyFold: options.fold ?? verifyFold(),
      buildArtifacts: options.build ?? fakeBuild,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function withRepo(name: string, body: (repo: Repo) => Promise<void> | void, options?: Parameters<typeof makeRepo>[0]) {
  test(name, async () => {
    const repo = makeRepo(options);
    try {
      await body(repo);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
}

// --- Context ---------------------------------------------------------------

test("branch plan context derives base and target; the legacy push context is unchanged", () => {
  const context = common.assertReleaseEventContext(branchEnv(FAKE_REPO));
  assert.equal(context.mode, "branch");
  assert.equal(context.base, FAKE_REPO.base);
  assert.equal(context.target, FAKE_REPO.target);
  assert.equal(context.n, N);
  assert.equal(context.branch, BRANCH);
  assert.equal(context.workflowRef, WORKFLOW_REF);
  assert.equal(common.assertReleaseEventContext(branchEnv(FAKE_REPO, { GITHUB_EVENT_NAME: "workflow_dispatch" })).event, "workflow_dispatch");
  // Numeric run identities normalize to the same canonical strings.
  assert.equal(common.assertReleaseEventContext(branchEnv(FAKE_REPO, { RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { runId: 777, attempt: 2 }) })).runId, RUN_ID);
  const legacy = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_REF_TYPE: "branch", GITHUB_REPOSITORY: REPO, GITHUB_SHA: FAKE_REPO.base };
  assert.deepEqual(common.assertReleaseEventContext(legacy), { target: FAKE_REPO.base, repository: REPO, ref: "refs/heads/main" });
  assert.deepEqual(common.assertReleaseEventContext({ ...legacy, RELEASE_BRANCH_PLAN: "" }), { target: FAKE_REPO.base, repository: REPO, ref: "refs/heads/main" });
});

test("branch plan context rejects wrong scope, identity, and malformed plans without echoing values", () => {
  const cases: Array<[Record<string, string | undefined>, RegExp]> = [
    [{ GITHUB_EVENT_NAME: "push" }, /only accepted for "schedule" or "workflow_dispatch"/],
    [{ GITHUB_EVENT_NAME: "pull_request" }, /only accepted/],
    [{ GITHUB_REF: "refs/heads/release/x" }, /GITHUB_REF must be/],
    [{ GITHUB_REPOSITORY: "fork/repo" }, /GITHUB_REPOSITORY must be/],
    [{ GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ci.yml@refs/heads/main` }, /GITHUB_WORKFLOW_REF must be/],
    [{ GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release.yml@refs/heads/feature` }, /GITHUB_WORKFLOW_REF must be/],
    [{ GITHUB_WORKFLOW_REF: undefined }, /GITHUB_WORKFLOW_REF must be/],
    [{ GITHUB_SHA: "9".repeat(40) }, /plan base must equal GITHUB_SHA/],
    [{ GITHUB_RUN_ID: "778" }, /plan runId must equal GITHUB_RUN_ID/],
    [{ GITHUB_RUN_ATTEMPT: "3" }, /plan attempt must equal GITHUB_RUN_ATTEMPT/],
    [{ GITHUB_RUN_ATTEMPT: "02" }, /GITHUB_RUN_ATTEMPT must be a positive integer/],
    [{ RELEASE_BRANCH_PLAN: "{" }, /not valid JSON/],
    [{ RELEASE_BRANCH_PLAN: "[]" }, /must be a JSON object/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { schema: "pi-review-gate-release-branch-plan/3" }) }, /schema must be/],
    // A plan of the earlier shape, which named a main CI run, is never accepted.
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { schema: "pi-review-gate-release-branch-plan/1", mainCiRunId: "4242", mainCiAttempt: "1" }) }, /schema must be.*unknown field|unknown field.*schema must be/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { mainCiRunId: "4242", mainCiAttempt: "1" }) }, /unknown field\(s\) "mainCiRunId", "mainCiAttempt"/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { target: FAKE_REPO.base }) }, /target must differ from base/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { branch: `release/b${N}-${RUN_ID}-1` }) }, /branch must be exactly/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { n: 6 }) }, /branch must be exactly/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { n: 0 }) }, /n must be an integer/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { n: "5.0" }) }, /n must be an integer/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { notesSha256: "D".repeat(64) }) }, /notesSha256 must be/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { extra: PLANTED }) }, /unknown field/],
    [{ RELEASE_BRANCH_PLAN: JSON.stringify({ ...JSON.parse(plan(FAKE_REPO)), notesSha256: undefined }) }, /missing field\(s\) notesSha256/],
    [{ RELEASE_BRANCH_PLAN: plan(FAKE_REPO, { base: PLANTED }) }, /base must be a 40-hex/],
  ];
  for (const [overrides, pattern] of cases) {
    assert.throws(() => common.assertReleaseEventContext(branchEnv(FAKE_REPO, overrides)), (error: Error) => {
      assert.match(error.message, pattern, JSON.stringify(Object.keys(overrides)));
      assert.ok(!error.message.includes(PLANTED), "plan values are never echoed");
      return error.name === "ReleaseError";
    });
  }
  // A plan-less schedule/dispatch run keeps the legacy push-only rejection.
  assert.throws(() => common.assertReleaseEventContext(branchEnv(FAKE_REPO, { RELEASE_BRANCH_PLAN: undefined })), /GITHUB_EVENT_NAME must be "push"/);
});

test("strict ref lookups treat only 404 as absence; 403/5xx/malformed fail closed", async () => {
  for (const [method, call] of [
    ["getTag", (api: Loose) => api.getTag("refs/tags/b5")],
    ["getBranchRef", (api: Loose) => api.getBranchRef(BRANCH)],
  ] as Array<[string, (api: Loose) => Promise<unknown>]>) {
    for (const status of [403, 500, 502]) {
      const api = common.createApi({ fetchImpl: async () => ({ status, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) }), token: "t", repository: REPO });
      await assert.rejects(call(api), /failed: status/, `${method} ${status}`);
    }
    const malformed = common.createApi({ fetchImpl: async () => ({ status: 200, text: async () => "[]", arrayBuffer: async () => new ArrayBuffer(0) }), token: "t", repository: REPO });
    await assert.rejects(call(malformed), /failed: status 200/);
    const absent = common.createApi({ fetchImpl: async () => ({ status: 404, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) }), token: "t", repository: REPO });
    assert.equal(await call(absent), null);
  }
  const urls: string[] = [];
  const api = common.createApi({ fetchImpl: async (url: string) => { urls.push(url); return { status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) }; }, token: "t", repository: REPO });
  await api.getBranchRef(BRANCH);
  assert.deepEqual(urls, [`${API}/git/ref/heads/release/b${N}-${RUN_ID}-${ATTEMPT}`]);
  await assert.rejects(api.getBranchRef("release/../main"), /well-formed/);
  await assert.rejects(api.getWorkflowRunAttempt("4242", "1"), /status 404/);
});

// --- Android ---------------------------------------------------------------

test("Android run identity keeps the event base as sha and binds the fold target from the plan", async () => {
  const env = branchEnv(FAKE_REPO);
  assert.deepEqual(android.runIdentity(env), { repository: REPO, event: "schedule", sha: FAKE_REPO.base, target: FAKE_REPO.target, branch: BRANCH, id: RUN_ID, attempt: ATTEMPT });
  assert.deepEqual(android.cliEligibility({ ...env, RELEASE_N: String(N) }), { n: N, target: FAKE_REPO.target, tag: `b${N}` });
  assert.deepEqual(android.cliEligibility({ ...env, RELEASE_N: "" }), { n: N, target: FAKE_REPO.target, tag: `b${N}` });
  assert.throws(() => android.cliEligibility({ ...env, RELEASE_N: "6" }), /RELEASE_N does not match/);
  assert.throws(() => android.assertPlanEligibility({ n: N, tag: `b${N}`, target: FAKE_REPO.base }, env), /does not match the release branch plan/);
  android.assertPlanEligibility({ n: N, tag: `b${N}`, target: FAKE_REPO.target }, env);
  // Legacy CLI eligibility is unchanged.
  const legacy = { GITHUB_SHA: FAKE_REPO.base, RELEASE_N: "9" };
  assert.deepEqual(android.cliEligibility(legacy), { n: 9, target: FAKE_REPO.base, tag: "b9" });
  // The source identity of the binary is the target.
  assert.equal(android.identity({ n: N, tag: `b${N}`, target: FAKE_REPO.target }).sha, FAKE_REPO.target);
  // Artifact API workflow_run.head_sha is the event base, never the target.
  const context = { ...env, ARTIFACT_ID: "91", ARTIFACT_DIGEST: "b".repeat(64) };
  const artifact = (headSha: string) => ({ id: 91, expired: false, digest: `sha256:${context.ARTIFACT_DIGEST}`, workflow_run: { id: Number(RUN_ID), head_sha: headSha } });
  await android.checkArtifact({ env: context, fetchImpl: async () => ({ ok: true, json: async () => artifact(FAKE_REPO.base) }) });
  await assert.rejects(android.checkArtifact({ env: context, fetchImpl: async () => ({ ok: true, json: async () => artifact(FAKE_REPO.target) }) }));
  await assert.rejects(android.checkArtifact({ env: { ...context, GITHUB_WORKFLOW_REF: "x" }, fetchImpl: async () => ({ ok: true, json: async () => artifact(FAKE_REPO.base) }) }));
});

// --- Eligibility -----------------------------------------------------------

withRepo("branch eligibility proves base on fetched origin/main, exact HEAD, fold, and remote branch read-only, without reading main CI", async (repo) => {
  const github = new Mock(repo);
  const eligibility = await eligibilityModule.resolveReleaseEligibility({ env: branchEnv(repo), fetchImpl: github.fetch, repoRoot: repo.root, verifyFold: verifyFold() });
  assert.equal(eligibility.mode, "branch");
  assert.equal(eligibility.target, repo.target);
  assert.equal(eligibility.base, repo.base);
  assert.equal(eligibility.tag, `b${N}`);
  assert.equal(eligibility.version, `0.1.0-dev.${N}`);
  assert.equal(eligibility.tree, git(repo.root, "rev-parse", `${repo.target}^{tree}`));
  assert.equal(eligibility.changelogSha256, common.sha256Buffer(execFileSync("git", ["-C", repo.root, "cat-file", "blob", `${repo.target}:CHANGELOG.md`])));
  assert.equal(eligibility.mainSha, repo.mainTip);
  assert.ok(!("baseline" in eligibility) && !("prNumber" in eligibility));
  assert.equal(eligibility.provenanceSchema, packaging.BRANCH_PROVENANCE_SCHEMA);
  assert.ok(!("mainCiRunId" in eligibility) && !("mainCiAttempt" in eligibility), "eligibility claims no main CI run");
  assert.deepEqual(github.actionsReads(), [], "main push CI is never queried, even when it would read back as failed");
  assert.deepEqual(github.writes(), []);
  assert.match(eligibilityModule.summarizeBranchGITHUBOutput(eligibility), new RegExp(`^n=${N}\ntag=b${N}\nversion=0\\.1\\.0-dev\\.${N}\ntarget=${repo.target}\nbase=${repo.base}\nbranch=release/`));
  await assert.rejects(eligibilityModule.resolveEligibility({ env: branchEnv(repo), fetchImpl: github.fetch, repoRoot: repo.root }), /does not apply to a release branch plan/);
});

withRepo("branch eligibility rejects identity mismatches before or without writes", async (repo) => {
  const attempt = async (mutate: (github: Mock) => void, pattern: RegExp, fold: Loose = verifyFold()) => {
    const github = new Mock(repo);
    mutate(github);
    await assert.rejects(eligibilityModule.resolveBranchEligibility({ env: branchEnv(repo), fetchImpl: github.fetch, repoRoot: repo.root, verifyFold: fold }), pattern);
    assert.deepEqual(github.writes(), []);
  };
  await attempt(() => {}, /notes digest differs/, verifyFold("e".repeat(64)));
  await attempt(() => {}, /no notes digest/, () => ({}));
  await attempt((github) => github.refs.delete(`refs/heads/${BRANCH}`), /does not exist/);
  await attempt((github) => github.refs.set(`refs/heads/${BRANCH}`, repo.base), /does not point at the plan target/);
  await attempt((github) => { github.statusOverride = (_method, path) => (path.startsWith("/git/ref/heads/") ? 403 : undefined); }, /get branch ref failed: status 403/);
  // Default fold loader fails closed while scripts/release/fragments.cjs is absent or lacks the export.
  let loaded: unknown;
  try {
    loaded = eligibilityModule.loadVerifyReleaseFold();
  } catch (error) {
    assert.match((error as Error).message, /fold verifier/);
  }
  if (loaded !== undefined) assert.equal(typeof loaded, "function");
});

withRepo("branch eligibility rejects a base off fetched main, a missing origin/main, and a HEAD other than target", async (repo) => {
  const github = new Mock(repo);
  const run = () => eligibilityModule.resolveBranchEligibility({ env: branchEnv(repo), fetchImpl: github.fetch, repoRoot: repo.root, verifyFold: verifyFold() });
  git(repo.root, "checkout", "--detach", repo.base);
  await assert.rejects(run(), /checkout HEAD .* does not match the plan target/);
  git(repo.root, "checkout", "--detach", repo.target);
  writeFileSync(join(repo.root, "CHANGELOG.md"), "tampered\n");
  await assert.rejects(run(), /tracked modifications/);
  git(repo.root, "checkout", "--", "CHANGELOG.md");
  git(repo.root, "update-ref", "-d", "refs/remotes/origin/main");
  await assert.rejects(run(), /cannot resolve the fetched main ref/);
  assert.deepEqual(github.requests, [], "local proofs run before any API call");
});

withRepo("branch eligibility rejects a base that is not on main's first-parent history", async (repo) => {
  const github = new Mock(repo);
  await assert.rejects(eligibilityModule.resolveBranchEligibility({ env: branchEnv(repo), fetchImpl: github.fetch, repoRoot: repo.root, verifyFold: verifyFold() }), /is not on the first-parent history of refs\/remotes\/origin\/main/);
  assert.deepEqual(github.requests, []);
}, { baseOnMain: false });

// --- Publication -----------------------------------------------------------

withRepo("branch publish uploads and verifies all six assets, then publishes distinct immutable provenance", async (repo) => {
  const github = new Mock(repo);
  const inspected = await runPublish(repo, github, { inspectOnly: true });
  assert.deepEqual({ outcome: inspected.outcome, base: inspected.base, target: inspected.target, branch: inspected.branch, n: inspected.n }, { outcome: "build-draft", base: repo.base, target: repo.target, branch: BRANCH, n: N });
  assert.deepEqual(github.writes(), []);

  const summary = await runPublish(repo, github);
  assert.equal(summary.outcome, "published");
  assert.equal(summary.target, repo.target);
  assert.equal(github.refs.get(`refs/tags/b${N}`), repo.target, "tag pins the fold commit, never the base");
  const release = [...github.releases.values()][0];
  assert.equal(release.draft, false);
  assert.equal(release.target_commitish, repo.target);
  assert.deepEqual(release.assets.map((asset) => asset.name).sort(), publish.expectedAssetNames(`pi-review-gate-0.1.0-dev.${N}.tgz`, N).sort());
  assert.ok(release.body.includes('"schema":"pi-review-gate-release-branch-identity/1"'));
  assert.ok(!release.body.includes("pi-review-gate-release-identity/1"));
  assert.ok(!/first-parent distance|Merged pull request/.test(release.body), "the body never claims a distance or pull request");
  const expectedNotes = '<details>\n<summary>Changes in b5</summary>\n\n### Added\n\n- Folded &lt;change> one.\n\n</details>';
  assert.ok(release.body.includes(expectedNotes), "notes use the established collapsed renderer on the exact folded changelog");
  const provenanceAsset = release.assets.find((asset) => asset.name === "provenance.json")!;
  const provenance = JSON.parse(github.contents.get(provenanceAsset.id)!.toString("utf8"));
  assert.equal(provenance.schema, packaging.BRANCH_PROVENANCE_SCHEMA);
  assert.deepEqual(provenance.source, {
    kind: "release-branch-fold",
    repository: REPO,
    sha: repo.target,
    tree: git(repo.root, "rev-parse", `${repo.target}^{tree}`),
    base: { ref: "refs/heads/main", sha: repo.base },
    branch: { ref: `refs/heads/${BRANCH}` },
    changelog: { path: "CHANGELOG.md", sha256: common.sha256Buffer(execFileSync("git", ["-C", repo.root, "cat-file", "blob", `${repo.target}:CHANGELOG.md`])) },
    notes: { sha256: NOTES_SHA, renderedSha256: common.sha256Buffer(Buffer.from(expectedNotes)) },
  });
  assert.deepEqual(provenance.release, { tag: `b${N}`, prerelease: true, number: N });
  assert.equal(provenance.schema, "pi-review-gate-release-provenance/3");
  // The release run whose same attempt verified the exact fold is the only
  // run identity; no main CI run is claimed in the provenance or the body.
  assert.deepEqual(provenance.runs, {
    release: { repository: REPO, workflowRef: WORKFLOW_REF, id: RUN_ID, attempt: ATTEMPT },
  });
  assert.doesNotMatch(release.body, /Main CI|ci\.yml/);
  assert.deepEqual(github.actionsReads(), [], "publication never reads a CI run");
  assert.deepEqual(publish.parseProvenanceFromBody(publish.bodyWithoutNotes(release.body)), provenance);

  // A retry of the published fold verifies read-only.
  const before = github.requests.length;
  const retry = await runPublish(repo, github, { build: () => { throw new Error("must not rebuild"); } });
  assert.equal(retry.outcome, "already-published");
  assert.deepEqual(github.requests.slice(before).filter((request) => request.method !== "GET"), []);

  // Tampered published identity fails read-only.
  github.contents.set(provenanceAsset.id, Buffer.from(JSON.stringify({ ...provenance, source: { ...provenance.source, notes: { ...provenance.source.notes, sha256: "f".repeat(64) } } })));
  const tamperedFrom = github.requests.length;
  await assert.rejects(runPublish(repo, github), /provenance notes digest mismatch/);
  assert.deepEqual(github.requests.slice(tamperedFrom).filter((request) => request.method !== "GET"), []);
});

withRepo("branch publish refuses the legacy plan outcome input and legacy-only verification", async (repo) => {
  const github = new Mock(repo);
  await assert.rejects(runPublish(repo, github, { env: { RELEASE_PLAN_OUTCOME: "build-draft" } }), /RELEASE_PLAN_OUTCOME is not accepted/);
  await assert.rejects(publish.publishRelease({ env: branchEnv(repo), fetchImpl: github.fetch, projectRoot: repo.root, legacyVerifyOnly: true }), /legacy Node-only verify contract/);
  assert.deepEqual(github.requests, []);
});

withRepo("branch publish never adopts a foreign reservation: legacy draft, foreign tag, or ambiguous tag read", async (repo) => {
  // A legacy-marker draft for the same tag is not owned by the branch path.
  const legacyGithub = new Mock(repo);
  legacyGithub.refs.set(`refs/tags/b${N}`, repo.target);
  const legacyEligibility = { n: N, target: repo.target, baseline: repo.base, tag: `b${N}`, version: `0.1.0-dev.${N}`, prNumber: 1, prMergeCommitSha: repo.target };
  legacyGithub.releases.set(50, { id: 50, tag_name: `b${N}`, target_commitish: repo.target, body: publish.releaseBody(legacyEligibility, undefined), name: "x", draft: true, prerelease: true, make_latest: "false", assets: [], html_url: "", upload_url: `${UPLOADS}/releases/50/assets{?name,label}` });
  await assert.rejects(runPublish(repo, legacyGithub), /not owned by this builder/);
  assert.deepEqual(legacyGithub.writes(), []);

  // An existing tag at another commit (e.g. the base) with no owned draft is
  // an unproven reservation: refused before any write, never retargeted.
  const foreign = new Mock(repo);
  foreign.refs.set(`refs/tags/b${N}`, repo.base);
  await assert.rejects(runPublish(repo, foreign), /already exists without an owned draft/);
  assert.equal(foreign.refs.get(`refs/tags/b${N}`), repo.base);
  assert.deepEqual(foreign.writes(), []);

  // A 403 on the tag read is not absence: nothing is created.
  const ambiguous = new Mock(repo);
  ambiguous.statusOverride = (method, path) => (method === "GET" && path.startsWith("/git/ref/tags") ? 403 : undefined);
  await assert.rejects(runPublish(repo, ambiguous), /get tag ref failed: status 403/);
  assert.deepEqual(ambiguous.writes(), []);
});

const OVERSIZED_NOTES = Array.from({ length: 2400 }, (_, index) => `- note ${index}: ${"< ".repeat(12)}<`).join("\n");

withRepo("branch publish links oversized notes to the exact fold commit before any tag and verifies only that body", async (repo) => {
  const github = new Mock(repo);
  const link = `https://github.com/${REPO}/blob/${repo.target}/CHANGELOG.md#010-dev${N}`;
  const order: string[] = [];
  github.onRequest = (method, path) => {
    if (method === "POST" && path === "/git/refs") order.push("tag");
    if (method === "POST" && path === "/releases") order.push("draft");
  };
  const summary = await runPublish(repo, github);
  assert.equal(summary.outcome, "published");
  assert.deepEqual(order, ["tag", "draft"]);
  const release = [...github.releases.values()][0];
  assert.ok(Buffer.byteLength(release.body, "utf8") <= publish.MAX_BRANCH_RELEASE_BODY_BYTES);
  assert.ok(release.body.includes(`](${link})`));
  assert.ok(!release.body.includes("note 0:"), "no partial notes are embedded");
  assert.equal((release.body.match(/<details>/g) ?? []).length, 1);
  const linked = publish.renderBranchReleaseNotes({ text: changelogFor(N, OVERSIZED_NOTES), n: N, tag: `b${N}`, target: repo.target });
  assert.equal(linked.notesForm, "linked");
  assert.ok(release.body.includes(linked.notesBlock));
  const provenanceAsset = release.assets.find((asset) => asset.name === "provenance.json")!;
  const provenance = JSON.parse(github.contents.get(provenanceAsset.id)!.toString("utf8"));
  assert.equal(provenance.source.notes.renderedSha256, linked.notesBlockSha256);
  assert.deepEqual(publish.parseProvenanceFromBody(publish.bodyWithoutNotes(release.body)), provenance);
  // The folded changelog itself still carries every note.
  const folded = execFileSync("git", ["-C", repo.root, "cat-file", "blob", `${repo.target}:CHANGELOG.md`], { encoding: "utf8" });
  assert.ok(folded.includes(OVERSIZED_NOTES));

  // A retry verifies read-only.
  const before = github.requests.length;
  assert.equal((await runPublish(repo, github, { build: () => { throw new Error("must not rebuild"); } })).outcome, "already-published");
  assert.deepEqual(github.requests.slice(before).filter((request) => request.method !== "GET"), []);

  // A link to any other commit, or the full inline notes, fails read-only.
  const original = release.body;
  const inline = original.replace(linked.notesBlock, `<details>\n<summary>Changes in b${N}</summary>\n\n${OVERSIZED_NOTES.replace(/</g, "&lt;")}\n\n</details>`);
  for (const body of [original.split(`/blob/${repo.target}/`).join(`/blob/${repo.base}/`), original.split(`/blob/${repo.target}/`).join("/blob/main/"), inline]) {
    assert.notEqual(body, original);
    release.body = body;
    const from = github.requests.length;
    await assert.rejects(runPublish(repo, github), /published release notes do not match the exact source changelog/);
    assert.deepEqual(github.requests.slice(from).filter((request) => request.method !== "GET"), []);
  }
  // The expected block and manifest bytes stay intact but readers see a
  // wrong-SHA link while the real block is hidden in a comment: still rejected.
  const wrongLink = linked.notesBlock.split(`/blob/${repo.target}/`).join(`/blob/${repo.base}/`)
    .replace("<details>", "<p>").replace("</details>", "</p>").replace(/<summary>[^\n]*\n/, "");
  const disguised = original.replace(linked.notesBlock, `${wrongLink}\n\n<!--\n${linked.notesBlock}\n-->`);
  assert.ok(disguised.includes(linked.notesBlock) && (disguised.match(/<details>/g) ?? []).length === 1);
  assert.deepEqual(publish.parseProvenanceFromBody(publish.bodyWithoutNotes(disguised)), provenance);
  release.body = disguised;
  const disguisedFrom = github.requests.length;
  await assert.rejects(runPublish(repo, github), /release branch body is not exactly the body rendered/);
  assert.deepEqual(github.requests.slice(disguisedFrom).filter((request) => request.method !== "GET"), []);
  release.body = original;
  assert.equal((await runPublish(repo, github, { build: () => { throw new Error("must not rebuild"); } })).outcome, "already-published");
}, { foldChangelog: changelogFor(N, OVERSIZED_NOTES) });

withRepo("branch notes that cannot be derived reserve no tag and write nothing", async (repo) => {
  const github = new Mock(repo);
  await assert.rejects(runPublish(repo, github), /release notes derivation failed/);
  assert.deepEqual(github.writes(), []);
  assert.equal(github.refs.has(`refs/tags/b${N}`), false);
}, { foldChangelog: changelogFor(N - 1, "- Stale candidate number.") });

withRepo("branch publish fails closed before publication on artifact provenance or branch drift", async (repo) => {
  // Android assets built for the base (not the fold target) are rejected.
  const wrongSource = new Mock(repo);
  await assert.rejects(runPublish(repo, wrongSource, { androidSource: repo.base }), /signed source identity mismatch/);
  assert.ok(!wrongSource.writes().some((request) => request.method === "PATCH"), "no release write happens with wrong Android provenance");

  // A legacy-schema Node build is refused before any draft write.
  const legacyBuild = new Mock(repo);
  await assert.rejects(runPublish(repo, legacyBuild, { build: async ({ eligibility }: { eligibility: Loose }) => ({ ...(await fakeBuild({ eligibility })), provenance: { schema: packaging.PROVENANCE_SCHEMA } }) }), /release branch provenance schema/);
  assert.ok(!legacyBuild.writes().some((request) => request.method === "PATCH"));

  // The remote release branch moving before the publish PATCH stops publication.
  const moved = new Mock(repo);
  let branchReads = 0;
  moved.onRequest = (method, path) => {
    if (method === "GET" && path.startsWith("/git/ref/heads/")) {
      branchReads += 1;
      if (branchReads === 2) moved.refs.set(`refs/heads/${BRANCH}`, repo.base);
    }
  };
  await assert.rejects(runPublish(repo, moved), /does not point at the plan target/);
  const release = [...moved.releases.values()][0];
  assert.equal(release.draft, true, "the release stays an unpublished draft");
  assert.equal(moved.requests.filter((request) => request.method === "PATCH").length, 1, "only the draft identity write happened");
});

withRepo("branch publish stops if the tag moves during the final branch lookup", async (repo) => {
  const moved = new Mock(repo);
  let branchReads = 0;
  moved.onRequest = (method, path) => {
    if (method === "GET" && path.startsWith("/git/ref/heads/") && ++branchReads === 2) {
      moved.refs.set(`refs/tags/b${N}`, repo.base);
    }
  };
  await assert.rejects(runPublish(repo, moved), /already exists at .* but the target is/);
  assert.equal(branchReads, 2, "the final branch lookup ran");
  assert.equal([...moved.releases.values()][0].draft, true, "the release stays a draft");
  assert.equal(moved.requests.filter((request) => request.method === "PATCH").length, 1, "no publish PATCH was sent");
  const last = moved.requests.at(-1)!;
  assert.ok(last.method === "GET" && last.url.includes("/git/ref/tags"), "the tag check is the last request before the refusal");
});

withRepo("branch publish rejects a folded changelog whose topmost section is not N", async (repo) => {
  const github = new Mock(repo);
  await assert.rejects(runPublish(repo, github), /release notes derivation failed/);
  assert.deepEqual(github.writes(), []);
}, { foldChangelog: changelogFor(N - 1, "- stale") });

// --- Reservation ownership, exact run provenance, exact asset set -----------

async function seedOwnedDraft(repo: Repo, github: Mock, options: { tag?: boolean; extraAsset?: boolean } = {}) {
  const eligibility = await eligibilityModule.resolveBranchEligibility({ env: branchEnv(repo), fetchImpl: github.fetch, repoRoot: repo.root, verifyFold: verifyFold() });
  const { notesBlock } = publish.deriveBranchReleaseNotes({ repoRoot: repo.root, eligibility });
  if (options.tag) github.refs.set(`refs/tags/b${N}`, repo.target);
  const assets: Asset[] = [];
  if (options.extraAsset) {
    github.contents.set(900, Buffer.from("unverified extra"));
    assets.push({ id: 900, name: "extra.bin", size: 16 });
  }
  github.releases.set(60, { id: 60, tag_name: `b${N}`, target_commitish: repo.target, body: publish.releaseBody(eligibility, undefined, notesBlock), name: "x", draft: true, prerelease: true, make_latest: "false", assets, html_url: "", upload_url: `${UPLOADS}/releases/60/assets{?name,label}` });
  github.requests.length = 0;
}

withRepo("branch reservations: a bare exact-target tag or a foreign tagless draft is refused with zero writes", async (repo) => {
  const bare = new Mock(repo);
  bare.refs.set(`refs/tags/b${N}`, repo.target);
  await assert.rejects(runPublish(repo, bare), /already exists without an owned draft/);
  assert.deepEqual(bare.writes(), []);

  const foreign = new Mock(repo);
  const legacyEligibility = { n: N, target: repo.target, baseline: repo.base, tag: `b${N}`, version: `0.1.0-dev.${N}`, prNumber: 1, prMergeCommitSha: repo.target };
  foreign.releases.set(50, { id: 50, tag_name: `b${N}`, target_commitish: repo.target, body: publish.releaseBody(legacyEligibility, undefined), name: "x", draft: true, prerelease: true, make_latest: "false", assets: [], html_url: "", upload_url: `${UPLOADS}/releases/50/assets{?name,label}` });
  await assert.rejects(runPublish(repo, foreign), /not owned by this builder/);
  assert.deepEqual(foreign.writes(), []);
  assert.equal(foreign.refs.has(`refs/tags/b${N}`), false, "the tag is never created for a foreign draft");
});

withRepo("branch reservations: losing the tag-creation race is refused, never adopted", async (repo) => {
  const github = new Mock(repo);
  github.onRequest = (method, path) => {
    if (method === "POST" && path === "/git/refs") github.refs.set(`refs/tags/b${N}`, repo.target);
  };
  await assert.rejects(runPublish(repo, github), /created concurrently by another writer/);
  assert.deepEqual(github.writes().map((request) => request.method), ["POST"], "only the conflicted tag POST was attempted");
  assert.equal(github.releases.size, 0, "no draft is created on an unproven reservation");
});

withRepo("branch reservations: an owned draft of the exact fold adopts its exact-target tag and publishes", async (repo) => {
  const github = new Mock(repo);
  await seedOwnedDraft(repo, github, { tag: true });
  const summary = await runPublish(repo, github);
  assert.equal(summary.outcome, "published");
  assert.equal(summary.mode, "resume-draft");
  assert.equal(summary.tagCreated, false);
  assert.ok(!github.requests.some((request) => request.method === "POST" && request.url.endsWith("/git/refs")));
});

withRepo("branch assets: an owned draft with an unexpected asset never reaches any write or the publish PATCH", async (repo) => {
  const github = new Mock(repo);
  await seedOwnedDraft(repo, github, { tag: true, extraAsset: true });
  await assert.rejects(runPublish(repo, github), /outside the six-asset contract/);
  assert.deepEqual(github.writes(), []);
  assert.equal(github.releases.get(60)?.draft, true);
  assert.ok(github.releases.get(60)?.assets.some((asset) => asset.name === "extra.bin"), "the unexpected asset is reported, never silently deleted");
});

withRepo("branch published verification requires the exact run, attempt, branch, and asset set read-only", async (repo) => {
  const github = new Mock(repo);
  await runPublish(repo, github);
  const release = [...github.releases.values()][0];
  const provenanceAsset = release.assets.find((asset) => asset.name === "provenance.json")!;
  const original = JSON.parse(github.contents.get(provenanceAsset.id)!.toString("utf8"));
  const originalBody = release.body;

  // Rewrite the run, attempt, and matching branch consistently in BOTH the
  // downloadable and the embedded manifest: still rejected.
  const forged = { ...original, source: { ...original.source, branch: { ref: `refs/heads/release/b${N}-999-1` } }, runs: { ...original.runs, release: { ...original.runs.release, id: "999", attempt: "1" } } };
  github.contents.set(provenanceAsset.id, Buffer.from(`${JSON.stringify(forged, null, 2)}\n`));
  provenanceAsset.size = github.contents.get(provenanceAsset.id)!.length;
  release.body = originalBody.replace(`\`\`\`json\n${JSON.stringify(original, null, 2)}\n\`\`\``, `\`\`\`json\n${JSON.stringify(forged, null, 2)}\n\`\`\``);
  assert.notEqual(release.body, originalBody);
  let from = github.requests.length;
  await assert.rejects(runPublish(repo, github), (error: Error) => /release workflow run differs/.test(error.message) && /release branch mismatch/.test(error.message));
  assert.deepEqual(github.requests.slice(from).filter((request) => request.method !== "GET"), []);

  // Restore, then add an unexpected seventh asset to the published release.
  github.contents.set(provenanceAsset.id, Buffer.from(`${JSON.stringify(original, null, 2)}\n`));
  provenanceAsset.size = github.contents.get(provenanceAsset.id)!.length;
  release.body = originalBody;
  assert.equal((await runPublish(repo, github)).outcome, "already-published");
  github.contents.set(901, Buffer.from("extra"));
  release.assets.push({ id: 901, name: "extra.bin", size: 5 });
  from = github.requests.length;
  await assert.rejects(runPublish(repo, github), /1 unexpected asset\(s\) outside the six-asset contract/);
  assert.deepEqual(github.requests.slice(from).filter((request) => request.method !== "GET"), []);
});

// --- Exact package inputs, exact tag responses, acknowledged identity write --

function makePackageRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "release-branch-inputs-"));
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "release-test@example.com");
  git(root, "config", "user.name", "release-test");
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "pi-review-gate", version: "0.1.0", files: ["dist/src", "scripts", "README.md"] }),
    ".gitignore": "*.log\n",
    "README.md": "readme\n",
    "scripts/tool.cjs": "module.exports = 1;\n",
    "src/index.ts": "export const x = 1;\n",
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "inputs");
  return root;
}

test("branch staging refuses ignored or untracked files in copy and compile inputs before staging", () => {
  for (const [extra, label] of [["scripts/ignored.log", "ignored file under a copied input"], ["src/extra.ts", "untracked file under the compiled scope"]]) {
    const root = makePackageRepo();
    const stageRoot = mkdtempSync(join(tmpdir(), "release-branch-stage-"));
    try {
      packaging.assertExactPackageInputs(root, JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
      writeFileSync(join(root, extra), "not in the fold\n");
      assert.match(git(root, "status", "--porcelain", "--untracked-files=no"), /^$/, `${label}: the tracked-modification check alone cannot see it`);
      assert.throws(
        () => packaging.stagePackage({ projectRoot: root, stageRoot, version: "0.1.0-dev.5", exactCheckout: true }),
        (error: Error) => /1 file\(s\) outside the exact checkout/.test(error.message) && !error.message.includes(extra),
        label,
      );
      const staged = join(stageRoot, "package");
      assert.deepEqual(existsSync(staged) ? readdirSync(staged, { recursive: true }) : [], [], `${label}: nothing is copied or compiled`);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stageRoot, { recursive: true, force: true });
    }
  }
});

function rewriteTagResponses(github: Mock, change: (method: string, body: Loose) => Loose) {
  const inner = github.fetch;
  github.fetch = async (url: string, init?: { method?: string; body?: unknown }) => {
    const response = await inner(url, init);
    const path = new URL(url).pathname;
    if (!/\/git\/ref\/tags|\/git\/refs$/.test(path) || (response.status !== 200 && response.status !== 201)) return response;
    const body = change(init?.method ?? "GET", JSON.parse(await response.text()));
    return { ...response, text: async () => JSON.stringify(body) };
  };
}

withRepo("branch tag operations require the exact lightweight ref name, commit type, and target", async (repo) => {
  const github = new Mock(repo);
  await runPublish(repo, github);
  for (const [label, change] of [
    ["wrong ref name", (_m: string, body: Loose) => ({ ...body, ref: `refs/tags/b${N + 1}` })],
    ["non-commit object", (_m: string, body: Loose) => ({ ...body, object: { ...body.object, type: "tree" } })],
    ["missing object type", (_m: string, body: Loose) => ({ ...body, object: { sha: body.object.sha } })],
  ] as Array<[string, (method: string, body: Loose) => Loose]>) {
    const published = new Mock(repo);
    published.refs = new Map(github.refs);
    published.releases = github.releases;
    published.contents = github.contents;
    rewriteTagResponses(published, change);
    await assert.rejects(runPublish(repo, published), /did not return the requested lightweight tag ref/, label);
    assert.deepEqual(published.writes(), [], `${label}: an existing published release is rejected without writes`);
  }

  // A 201 create reporting another target is not the exact reservation.
  const fresh = new Mock(repo);
  rewriteTagResponses(fresh, (method, body) => (method === "POST" ? { ...body, object: { ...body.object, sha: repo.base } } : body));
  await assert.rejects(runPublish(repo, fresh), /created tag does not point at the exact target/);
  assert.equal(fresh.releases.size, 0, "no draft follows an unproven tag creation");
});

for (const status of [403, 500]) {
  withRepo(`branch draft identity write answered ${status} stops before any asset mutation or publication`, async (repo) => {
    const github = new Mock(repo);
    await seedOwnedDraft(repo, github, { tag: true });
    github.statusOverride = (method, path) => (method === "PATCH" && path === "/releases/60" ? status : undefined);
    await assert.rejects(runPublish(repo, github), new RegExp(`draft identity update failed: status ${status}`));
    assert.deepEqual(github.writes().map((request) => request.method), ["PATCH"], "only the rejected identity PATCH was attempted");
    assert.ok(!github.requests.some((request) => request.url.startsWith(UPLOADS)), "no asset upload");
    assert.equal(github.releases.get(60)?.draft, true);
  });
}

// --- Shared bounded release inventory --------------------------------------

function unrelatedInventory(count: number): Array<Record<string, unknown>> {
  // Published records of other numbered tags; none is b<N> or owned.
  return Array.from({ length: count }, (_, index) => ({
    id: 10_000 + index, tag_name: `b${1000 + index}`, target_commitish: "4".repeat(40), body: "unrelated", name: "x",
    draft: false, prerelease: true, immutable: true, published_at: "2026-01-01T00:00:00Z", assets: [],
  }));
}

function listedPages(github: Mock): number[] {
  return github.requests
    .filter((request) => request.method === "GET" && new URL(request.url).pathname.endsWith("/releases"))
    .map((request) => {
      const params = new URL(request.url).searchParams;
      assert.equal(params.get("per_page"), String(common.RELEASE_INVENTORY_PER_PAGE));
      return Number(params.get("page"));
    });
}

test("publisher and preflight share one bounded release-inventory contract", () => {
  assert.equal(common.RELEASE_INVENTORY_PER_PAGE, 100);
  assert.equal(common.RELEASE_INVENTORY_MAX_PAGES, 20);
  assert.deepEqual({ ...common.RELEASE_INVENTORY_BOUNDS }, { perPage: 100, maxPages: 20 });
  assert.ok(Object.isFrozen(common.RELEASE_INVENTORY_BOUNDS));
});

withRepo("branch publish discovers a new bN beyond 500 inventory records and walks the whole listing", async (repo) => {
  const github = new Mock(repo);
  github.inventory = unrelatedInventory(500);
  const summary = await runPublish(repo, github);
  assert.equal(summary.outcome, "published");
  assert.equal(summary.mode, "created-draft");
  // find-by-tag fallback and the orphan check each walk pages 1..6: page 5 is
  // still full, and only the short page 6 proves the listing complete.
  assert.deepEqual(listedPages(github), [1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5, 6]);
});

withRepo("branch publish finds an owned draft and an orphaned owned draft beyond the former 500-record subset", async (repo) => {
  // An owned b<N> draft listed after 700 records is resumed, not duplicated.
  const resumed = new Mock(repo);
  await seedOwnedDraft(repo, resumed, { tag: true });
  resumed.inventory = unrelatedInventory(700);
  const summary = await runPublish(repo, resumed);
  assert.equal(summary.outcome, "published");
  assert.equal(summary.mode, "resume-draft");
  assert.equal(resumed.releases.size, 1, "no duplicate draft is created");

  // A detached owned draft listed after 1200 records is still detected, so no
  // duplicate draft or tag is created.
  const orphaned = new Mock(repo);
  await seedOwnedDraft(repo, orphaned);
  orphaned.releases.get(60)!.tag_name = "untagged-0123456789abcdef";
  orphaned.inventory = unrelatedInventory(1200);
  await assert.rejects(runPublish(repo, orphaned), /detached draft identity/);
  assert.deepEqual(orphaned.writes(), []);
});

withRepo("branch publish fails closed on a truly truncated inventory instead of trusting the leading pages", async (repo) => {
  // 20 full pages: the cap ends on a full page, and an owned orphan listed
  // after them (page 21) is never read. The run must refuse, not treat the
  // first 2000 records as the whole inventory and create a duplicate draft.
  const github = new Mock(repo);
  await seedOwnedDraft(repo, github);
  github.releases.get(60)!.tag_name = "untagged-0123456789abcdef";
  github.inventory = unrelatedInventory(common.RELEASE_INVENTORY_PER_PAGE * common.RELEASE_INVENTORY_MAX_PAGES);
  await assert.rejects(runPublish(repo, github), /bounded pagination cap of 20 pages of 100 .*truncated/);
  assert.deepEqual(github.writes(), []);
  assert.equal(github.releases.size, 1);
  assert.equal(github.refs.has(`refs/tags/b${N}`), false);
  const pages = listedPages(github);
  assert.deepEqual(pages, Array.from({ length: 20 }, (_, index) => index + 1), "the walk stops exactly at the shared cap");
});

// --- Immutable publication certification ----------------------------------

withRepo("branch publication is never reported verified when GitHub records a mutable or wrong-target release", async (repo) => {
  const cases: Array<[string, (github: Mock) => void, RegExp]> = [
    ["mutable", (github) => { github.immutableOnPublish = false; }, /published release is not immutable/],
    ["no publication time", (github) => { github.publishedAtOnPublish = null; }, /published release has no publication time/],
    ["base target", (github) => { github.targetOnPublish = repo.base; }, /target_commitish is not exactly the fold commit/],
    ["floating main target", (github) => { github.targetOnPublish = "main"; }, /target_commitish is not exactly the fold commit/],
  ];
  for (const [label, mutate, pattern] of cases) {
    const github = new Mock(repo);
    mutate(github);
    await assert.rejects(runPublish(repo, github), pattern, label);
    const release = [...github.releases.values()][0];
    assert.equal(release.draft, false, `${label}: publication happened, but its certification failed closed`);
    // The retry is read-only and refuses to certify the same record.
    const from = github.requests.length;
    await assert.rejects(runPublish(repo, github, { build: () => { throw new Error("must not rebuild"); } }), pattern, `${label} retry`);
    assert.deepEqual(github.requests.slice(from).filter((request) => request.method !== "GET"), [], `${label}: retry writes nothing`);
  }
});

withRepo("an already-published branch release that lost immutability or its exact target is refused read-only", async (repo) => {
  const github = new Mock(repo);
  assert.equal((await runPublish(repo, github)).outcome, "published");
  const release = [...github.releases.values()][0];
  assert.equal(release.immutable, true);
  assert.equal(typeof release.published_at, "string");
  assert.equal((await runPublish(repo, github)).outcome, "already-published");
  for (const [label, mutate, pattern] of [
    ["mutable", () => { release.immutable = false; }, /not immutable/],
    ["immutable absent", () => { delete release.immutable; }, /not immutable/],
    ["empty published_at", () => { release.published_at = ""; }, /no publication time/],
    ["wrong target", () => { release.target_commitish = repo.base; }, /target_commitish is not exactly the fold commit/],
  ] as Array<[string, () => void, RegExp]>) {
    const saved = { immutable: release.immutable, published_at: release.published_at, target_commitish: release.target_commitish };
    mutate();
    const from = github.requests.length;
    await assert.rejects(runPublish(repo, github), pattern, label);
    assert.deepEqual(github.requests.slice(from).filter((request) => request.method !== "GET"), [], `${label}: read-only`);
    Object.assign(release, saved);
  }
  assert.equal((await runPublish(repo, github)).outcome, "already-published");
});

withRepo("draft verification keeps its separate checks: a not-yet-immutable owned draft still syncs and verifies", async (repo) => {
  const github = new Mock(repo);
  await seedOwnedDraft(repo, github, { tag: true });
  const draft = github.releases.get(60)!;
  assert.equal(draft.immutable, undefined);
  assert.equal(draft.published_at, undefined);
  const summary = await runPublish(repo, github);
  assert.equal(summary.outcome, "published");
  assert.equal(github.releases.get(60)!.immutable, true);
});
