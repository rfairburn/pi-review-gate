import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { copyReleaseFixtureTree, loadReleaseModule } from "./helpers/release-scripts";
import { withLoopbackServer } from "./helpers/release-loopback";
import type { LoopbackHandler, LoopbackStats } from "./helpers/release-loopback";
import type { ChangelogModule, Eligibility, FetchLike, PackagingModule, PublishModule, PublishSummary } from "./helpers/release-scripts";

const common = loadReleaseModule<{
  REPOSITORY: string;
  sha256Buffer(buffer: Buffer): string;
  describeReleaseTransport(error: unknown): string | null;
  createApi(options: { fetchImpl: unknown; token: string; repository: string }): unknown;
}>("common.cjs");
const packaging = loadReleaseModule<PackagingModule>("packaging.cjs");
const publish = loadReleaseModule<PublishModule & {
  tarballFilenameFor(version: string): string;
  isOwnedDraft(release: unknown, eligibility: Eligibility): boolean;
}>("publish.cjs");
const changelog = loadReleaseModule<ChangelogModule>("changelog.cjs");
const android = loadReleaseModule<{
  SCHEMA: string; TOOLCHAIN: Record<string, unknown>;
  identity(eligibility: Eligibility): Record<string, unknown>;
}>("android.cjs");
const CERT = "a".repeat(64);
function androidRun(file: string, args: string[]) {
  const n = Number(args.at(-1)?.match(/-b([0-9]+)\.apk$/)?.[1] ?? 2);
  if (file.endsWith("aapt2")) return { status: 0, stdout: `package: name='io.github.rfairburn.pireviewgate' versionCode='${n}' versionName='0.1.0+${n}'\nminSdkVersion:'33'\ntargetSdkVersion:'37'\n` };
  // Pinned build-tools 37.0.0 labels the one signer per verification run: `V3.0 Signer:`
  // for the default run, `V2 Signer:` for the independent forced SDK 24–27 run.
  if (args[0] === "verify") {
    const forcedV2 = args.includes("--min-sdk-version");
    const label = forcedV2 ? "V2 Signer:" : "V3.0 Signer:";
    return { status: 0, stdout: `Verified using v2 scheme (APK Signature Scheme v2): ${forcedV2}\nVerified using v3 scheme (APK Signature Scheme v3): ${!forcedV2}\nNumber of signers: 1\n${label} certificate SHA-256 digest: ${CERT}\n` };
  }
  return { status: 0, stdout: "" };
}
function fakeAndroidAssets(eligibility: Eligibility) {
  const apk = Buffer.from(`signed APK fixture for ${eligibility.target}`);
  const sha256 = common.sha256Buffer(apk);
  const provenance = { schema: android.SCHEMA, source: android.identity(eligibility), unsigned: { sha256: "b".repeat(64), size: 12 }, signed: { sha256, size: apk.length }, certificateSha256: CERT, toolchain: android.TOOLCHAIN };
  return [
    { filename: `pi-review-gate-b${eligibility.n}.apk`, buffer: apk },
    { filename: "ANDROID_SHA256SUMS", buffer: Buffer.from(`${sha256}  pi-review-gate-b${eligibility.n}.apk\n`) },
    { filename: "android-provenance.json", buffer: Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`) },
  ].map((asset) => ({ ...asset, sha256: common.sha256Buffer(asset.buffer), size: asset.buffer.length }));
}

const TARGET = "c".repeat(40);
const TOKEN = "test-token";
const API_BASE = `https://api.github.com/repos/rfairburn/pi-review-gate`;
const UPLOADS_BASE = `https://uploads.github.com/repos/rfairburn/pi-review-gate`;

function baseEnv(overrides: Partial<Record<string, string>> = {}): Record<string, string> {
  return {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_TYPE: "branch",
    GITHUB_REPOSITORY: "rfairburn/pi-review-gate",
    GITHUB_SHA: TARGET,
    GITHUB_TOKEN: TOKEN,
    ANDROID_HOME: "/mock-sdk",
    ANDROID_SIGNING_CERT_SHA256: CERT,
    ...overrides,
  };
}

interface SyntheticRepo {
  root: string;
  baseline: string;
  mainChild: string;
  side: string;
  mergeCommit: string;
}

// Pre-adoption changelog shape (aggregate Unreleased, no per-build sections):
// the default content at every synthetic commit, so existing orchestration
// tests exercise the legacy body format and verification path.
const LEGACY_CHANGELOG = [
  "# Changelog",
  "",
  "Intro.",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "",
  "- Legacy aggregate content.",
  "",
].join("\n");

// Post-adoption changelog shape: the candidate/published section for build n
// above the preserved Previous builds aggregate.
function newFormatChangelog(n: number, body: string): string {
  return [
    "# Changelog",
    "",
    "Intro.",
    "",
    `## [0.1.0-dev.${n}]`,
    "",
    body,
    "",
    "## Previous builds",
    "",
    "### Added",
    "",
    "- Legacy aggregate content.",
    "",
  ].join("\n");
}

function buildPublishRepo(opts: {
  baselineChangelog?: string;
  c1Changelog?: string;
  sideChangelog?: string;
  mergeChangelog?: string;
  producerSource?: string;
} = {}): SyntheticRepo {
  const root = mkdtempSync(join(tmpdir(), "release-publish-"));
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "release-test@example.com");
  git(root, "config", "user.name", "release-test");
  // Every commit carries a CHANGELOG.md so the publisher's exact-source notes
  // derivation (which runs before any remote write) has real content to read.
  const commit = (message: string, parents: string[], changelogContent: string): string => {
    const blob = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
      input: changelogContent,
      encoding: "utf8",
    }).trim();
    let entries = `100644 blob ${blob}\tCHANGELOG.md\n`;
    if (opts.producerSource) {
      const producer = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: opts.producerSource, encoding: "utf8" }).trim();
      const releaseTree = execFileSync("git", ["-C", root, "mktree"], { input: `100644 blob ${producer}\tpublish.cjs\n`, encoding: "utf8" }).trim();
      const scriptsTree = execFileSync("git", ["-C", root, "mktree"], { input: `040000 tree ${releaseTree}\trelease\n`, encoding: "utf8" }).trim();
      entries += `040000 tree ${scriptsTree}\tscripts\n`;
    }
    const tree = execFileSync("git", ["-C", root, "mktree"], {
      input: entries,
      encoding: "utf8",
    }).trim();
    const args = ["commit-tree", tree, "-m", message];
    for (const parent of parents) args.push("-p", parent);
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  };
  const baseline = commit("baseline", [], opts.baselineChangelog ?? LEGACY_CHANGELOG);
  const c1 = commit("one", [baseline], opts.c1Changelog ?? LEGACY_CHANGELOG);
  git(root, "update-ref", "refs/heads/main", c1);
  const side = commit("side", [c1], opts.sideChangelog ?? LEGACY_CHANGELOG);
  const mergeCommit = commit("merge PR #1", [c1, side], opts.mergeChangelog ?? LEGACY_CHANGELOG);
  git(root, "update-ref", "refs/heads/main", mergeCommit);
  // Materialize the working tree at main's tip: the publisher requires the
  // checkout HEAD to be the exact event SHA and reads CHANGELOG.md from the
  // working tree (the exact source checkout). The blobs above carry literal
  // LF, but on hosts whose system Git config sets core.autocrlf=true this
  // reset would expand them to CRLF and the publisher would then read the
  // expanded bytes as the exact source. The -c override is command-local:
  // it pins only this checkout's input fidelity to the fixture bytes and
  // changes no Git system/global config and no GIT_CONFIG environment.
  git(root, "-c", "core.autocrlf=false", "reset", "--hard", "main");
  return { root, baseline, mainChild: c1, side, mergeCommit };
}

let publishRepoTemplate: SyntheticRepo | undefined;

function makeRepo(opts: {
  baselineChangelog?: string;
  c1Changelog?: string;
  sideChangelog?: string;
  mergeChangelog?: string;
  producerSource?: string;
} = {}): SyntheticRepo {
  // Almost all orchestration cases use the same four-commit graph.  Build that
  // graph once, then physically copy it so each case still owns its refs,
  // objects, index, and checkout.  Custom changelog/producer fixtures retain
  // their independent construction path.
  if (Object.values(opts).some((value) => value !== undefined)) return buildPublishRepo(opts);
  let template = publishRepoTemplate;
  if (!template) {
    template = buildPublishRepo();
    publishRepoTemplate = template;
    const templateRoot = template.root;
    process.on("exit", () => rmSync(templateRoot, { recursive: true, force: true }));
  }
  const root = mkdtempSync(join(tmpdir(), "release-publish-"));
  copyReleaseFixtureTree(template.root, root);
  return { ...template, root };
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

// --- Contract-faithful pull request fixtures ---------------------------------
// GET /commits/{sha}/pulls returns LIST-SHAPED items (merged_at, no `merged`
// boolean); eligibility confirms each candidate via detailed GET /pulls/{n}.

function listItem(number: number): Record<string, unknown> {
  return {
    id: number * 1000,
    number,
    state: "closed",
    merged_at: "2026-01-02T00:00:00Z",
    html_url: `${API_BASE}/pulls/${number}`,
  };
}

function detailPr(number: number, mergeCommitSha: string): Record<string, unknown> {
  return {
    id: number * 1000,
    number,
    state: "closed",
    merged: true,
    merged_at: "2026-01-02T00:00:00Z",
    merge_commit_sha: mergeCommitSha,
    base: { ref: "main", sha: mergeCommitSha, repo: { full_name: "rfairburn/pi-review-gate" } },
  };
}

// --- Stateful in-memory GitHub API mock --------------------------------------

interface MockAsset {
  id: number;
  name: string;
  size: number;
  content: Buffer;
}

interface MockRelease {
  id: number;
  tag_name: string;
  target_commitish: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  make_latest: string;
  assets: MockAsset[];
  html_url: string;
  upload_url: string;
}

interface RecordedRequest {
  method: string;
  url: string;
  body?: string;
}

class MockGithub {
  tags = new Map<string, string>();
  releases = new Map<number, MockRelease>();
  pullRequests: unknown[] = [];
  details: Record<number, unknown> = {};
  requests: RecordedRequest[] = [];
  private nextReleaseId = 1;
  private nextAssetContentId = 1;
  assetContents = new Map<number, Buffer>();
  // A seeded tag invisible to GET /git/ref until a POST /git/refs happens
  // (models a concurrent creator committing just after our read).
  delayedTagRef: string | undefined;
  private tagPostSeen = false;
  // A seeded release invisible to all reads until a POST /releases happens.
  delayedReleaseId: number | undefined;
  private createPostSeen = false;
  // The next POST /releases conflicts even though no release exists yet.
  conflictWithoutRelease = false;
  // Optional transport-failure injection: return a rejection value to fail the
  // matching fetch at the transport boundary. Unset for every existing test; the
  // transport-attribution tests use it to kill one specific request.
  rejectRequest: ((request: RecordedRequest) => unknown) | undefined = undefined;
  // Optional read-only observer invoked as each request is issued.
  onRequest: ((request: RecordedRequest) => void) | undefined = undefined;

  // Behavioral model of the GitHub draft-identity detachment CONFIRMED by a
  // live API probe (issue #13; public release run 33971009517): a PATCH to an
  // existing draft that OMITS tag_name re-stores the draft under a synthetic
  // `untagged-<hash>` tag_name, while an omitted target_commitish PRESERVES
  // its existing value; the default branch applies to target_commitish only
  // on CREATE. The exact untagged hash is per-request and irrelevant to
  // ownership, so the mock uses one generic synthetic untagged fixture value.
  // Enabled by default so every orchestration test proves identity
  // preservation under this pressure; the fixed builder never omits these
  // fields.
  modelsObservedDraftIdentityDetachment = true;
  syntheticUntaggedTagName = "untagged-0123456789abcdef0123";
  defaultTargetCommitish = "main";
  // When set, the stored/returned draft of a create reports a detached tag
  // name (models a create-time detachment variant).
  detachCreatedDraftResponse = false;

  getApi() {
    return common.createApi({ fetchImpl: this.fetch.bind(this), token: TOKEN, repository: common.REPOSITORY });
  }

  async fetch(url: string, init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
  }): Promise<{ status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }> {
    const method = init?.method ?? "GET";
    this.requests.push({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
    this.onRequest?.(this.requests[this.requests.length - 1]);
    const injectedRejection = this.rejectRequest?.({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
    if (injectedRejection !== undefined) throw injectedRejection;
    const parsed = new URL(url);
    const body = init?.body;
    const bodyJson = (): Record<string, unknown> => JSON.parse(String(body ?? "{}"));

    if (parsed.origin === "https://uploads.github.com") {
      const name = parsed.searchParams.get("name");
      const releaseId = Number(parsed.pathname.match(/releases\/(\d+)\/assets/)?.[1]);
      const content = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""));
      const asset: MockAsset = {
        id: this.nextAssetContentId++,
        name: name ?? "unnamed",
        size: content.length,
        content,
      };
      this.assetContents.set(asset.id, content);
      this.releases.get(releaseId)?.assets.push(asset);
      return this.respond(201, { id: asset.id, name: asset.name, size: asset.size });
    }

    const repoPath = `/repos/${common.REPOSITORY}`;
    const path = parsed.pathname.startsWith(repoPath) ? parsed.pathname.slice(repoPath.length) : parsed.pathname;
    let match: RegExpMatchArray | null;

    if (path === "/git/refs" && method === "POST") {
      const { ref, sha } = bodyJson() as { ref: string; sha: string };
      this.tagPostSeen = true;
      if (this.tags.has(ref)) {
        return this.respond(422, { message: "Reference already exists" });
      }
      this.tags.set(ref, sha);
      return this.respond(201, { ref, object: { sha, type: "commit" } });
    }
    if ((match = path.match(/^\/git\/ref\/(.+)$/)) && method === "GET") {
      // The client sends the bare ref (tags/bN); normalize to the stored form.
      const bare = decodeURIComponent(match[1]);
      const ref = bare.startsWith("refs/") ? bare : `refs/${bare}`;
      if (!this.tagPostSeen && ref === this.delayedTagRef) return this.respond(404, null);
      const sha = this.tags.get(ref);
      if (sha === undefined) return this.respond(404, null);
      return this.respond(200, { ref, object: { sha, type: "commit" } });
    }
    if (path === "/releases" && method === "POST") {
      const input = bodyJson();
      this.createPostSeen = true;
      const existing = [...this.releases.values()].find((release) => release.tag_name === input.tag_name);
      if (existing || this.conflictWithoutRelease) {
        if (this.conflictWithoutRelease) this.conflictWithoutRelease = false;
        return this.respond(422, { message: "already_exists" });
      }
      const id = this.nextReleaseId++;
      const release: MockRelease = {
        id,
        tag_name: String(input.tag_name),
        // GitHub's documented default for target_commitish is the repository
        // default branch on CREATE; an omitted create field must NOT be
        // preserved as "unset" (a PATCH omission, by contrast, preserves the
        // existing value — see the PATCH handler below).
        target_commitish: typeof input.target_commitish === "string" ? input.target_commitish : this.defaultTargetCommitish,
        name: String(input.name ?? ""),
        body: String(input.body ?? ""),
        draft: Boolean(input.draft),
        prerelease: Boolean(input.prerelease),
        make_latest: String(input.make_latest ?? "true"),
        assets: [],
        html_url: `https://github.com/${common.REPOSITORY}/releases/tag/${input.tag_name}`,
        // Documented upload_url form.
        upload_url: `${UPLOADS_BASE}/releases/${id}/assets?name={name}&label={label}`,
      };
      if (this.detachCreatedDraftResponse) {
        release.tag_name = this.syntheticUntaggedTagName;
      }
      this.releases.set(release.id, release);
      return this.respond(201, this.releaseJson(release));
    }
    if ((match = path.match(/^\/releases\/tags\/(.+)$/)) && method === "GET") {
      const tag = decodeURIComponent(match[1]);
      const release = [...this.releases.values()].find((candidate) => candidate.tag_name === tag);
      if (release && !this.createPostSeen && release.id === this.delayedReleaseId) {
        return this.respond(404, { message: "Not Found" });
      }
      // Real API behavior: the tag endpoint returns only PUBLISHED releases;
      // drafts 404 here and are visible only in the authenticated listing.
      if (!release || release.draft) return this.respond(404, { message: "Not Found" });
      return this.respond(200, this.releaseJson(release));
    }
    if (path === "/releases" && method === "GET") {
      // Authenticated listing including drafts, with standard pagination.
      const perPage = Number(parsed.searchParams.get("per_page") ?? "30");
      const page = Number(parsed.searchParams.get("page") ?? "1");
      let all = [...this.releases.values()];
      if (!this.createPostSeen && this.delayedReleaseId !== undefined) {
        all = all.filter((release) => release.id !== this.delayedReleaseId);
      }
      const start = (page - 1) * perPage;
      return this.respond(200, all.slice(start, start + perPage).map((release) => this.releaseJson(release)));
    }
    if ((match = path.match(/^\/releases\/(\d+)$/))) {
      const id = Number(match[1]);
      const release = this.releases.get(id);
      if (!release) return this.respond(404, { message: "Not Found" });
      if (method === "GET") return this.respond(200, this.releaseJson(release));
      if (method === "PATCH") {
        const patch = bodyJson();
        if (patch.tag_name !== undefined) release.tag_name = String(patch.tag_name);
        if (patch.target_commitish !== undefined) release.target_commitish = String(patch.target_commitish);
        if (patch.draft !== undefined) release.draft = Boolean(patch.draft);
        if (patch.prerelease !== undefined) release.prerelease = Boolean(patch.prerelease);
        if (patch.make_latest !== undefined) release.make_latest = String(patch.make_latest);
        if (patch.body !== undefined) release.body = String(patch.body);
        // Confirmed API mechanism (issue #13): a draft PATCH that omits
        // tag_name detaches the stored tag (tag_name becomes the synthetic
        // untagged fixture). An omitted target_commitish PRESERVES its
        // existing value — fields absent from the patch are left untouched
        // by the field-by-field application above, which is exactly the
        // confirmed behavior. Published releases are bound to their tag and
        // are never detached by this model.
        if (
          release.draft
          && patch.tag_name === undefined
          && this.modelsObservedDraftIdentityDetachment
        ) {
          release.tag_name = this.syntheticUntaggedTagName;
        }
        return this.respond(200, this.releaseJson(release));
      }
    }
    if ((match = path.match(/^\/releases\/assets\/(\d+)$/))) {
      const id = Number(match[1]);
      for (const release of this.releases.values()) {
        const asset = release.assets.find((candidate) => candidate.id === id);
        if (asset) {
          if (method === "DELETE") {
            release.assets = release.assets.filter((candidate) => candidate.id !== id);
            return { status: 204, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
          }
          return {
            status: 200,
            text: async () => this.assetContents.get(id)?.toString("binary") ?? "",
            arrayBuffer: async () => {
              const content = this.assetContents.get(id);
              if (!content) return new ArrayBuffer(0);
              return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
            },
          };
        }
      }
      return this.respond(404, { message: "Not Found" });
    }
    if (/^\/commits\/[0-9a-f]{40}\/pulls$/.test(path)) {
      return this.respond(200, this.pullRequests);
    }
    if ((match = path.match(/^\/pulls\/(\d+)$/))) {
      const detail = this.details[Number(match[1])];
      if (detail === undefined) return this.respond(404, { message: "Not Found" });
      return this.respond(200, detail);
    }
    return this.respond(404, { message: `unrouted: ${method} ${path}` });
  }

  private releaseJson(release: MockRelease) {
    return {
      id: release.id,
      tag_name: release.tag_name,
      target_commitish: release.target_commitish,
      name: release.name,
      body: release.body,
      draft: release.draft,
      prerelease: release.prerelease,
      html_url: release.html_url,
      upload_url: release.upload_url,
      assets: release.assets.map((asset) => ({ id: asset.id, name: asset.name, size: asset.size })),
    };
  }

  private respond(status: number, body: unknown) {
    const encoded = Buffer.from(JSON.stringify(body), "utf8");
    return {
      status,
      text: async () => encoded.toString("utf8"),
      arrayBuffer: async () => encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer,
    };
  }

  releaseByTag(tag: string): MockRelease | undefined {
    return [...this.releases.values()].find((release) => release.tag_name === tag);
  }

  assetContent(releaseTag: string, name: string): Buffer | undefined {
    const asset = this.releaseByTag(releaseTag)?.assets.find((candidate) => candidate.name === name);
    return asset ? this.assetContents.get(asset.id) : undefined;
  }

  countRequests(predicate: (request: RecordedRequest) => boolean): number {
    return this.requests.filter(predicate).length;
  }
}

// --- Fake artifact build (keeps orchestration tests off the real tsc) --------

function eligibilityFor(repo: SyntheticRepo): Eligibility {
  return {
    n: 2,
    target: repo.mergeCommit,
    baseline: repo.baseline,
    tag: "b2",
    version: "0.1.0-dev.2",
    prNumber: 7,
    prMergeCommitSha: repo.mergeCommit,
    associatedPullRequests: [7],
  };
}

function fakeBuildArtifacts(eligibility: Eligibility) {
  const tarballFilename = publish.tarballFilenameFor(eligibility.version);
  const tarball = Buffer.from(`tarball bytes for ${eligibility.target} ${eligibility.version}`);
  const tarballSha = common.sha256Buffer(tarball);
  const provenance = packaging.buildProvenance({
    repository: common.REPOSITORY,
    target: eligibility.target,
    baseline: eligibility.baseline,
    n: eligibility.n,
    tag: eligibility.tag,
    version: eligibility.version,
    prNumber: eligibility.prNumber,
    prMergeCommitSha: eligibility.prMergeCommitSha,
    tarballFilename,
    tarballSha256: tarballSha,
    tarballSize: tarball.length,
  });
  const sums = `${tarballSha}  ${tarballFilename}\n`;
  const provenanceBuffer = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`);
  return {
    assets: [
      { filename: tarballFilename, buffer: tarball, sha256: tarballSha, size: tarball.length },
      { filename: "SHA256SUMS", buffer: Buffer.from(sums), sha256: common.sha256Buffer(Buffer.from(sums)), size: sums.length },
      {
        filename: "provenance.json",
        buffer: provenanceBuffer,
        sha256: common.sha256Buffer(provenanceBuffer),
        size: provenanceBuffer.length,
      },
    ],
    provenance,
    tarballFilename,
    tarballEntryCount: 42,
  };
}

function seedOwnedDraft(github: MockGithub, repo: SyntheticRepo, releaseId: number) {
  github.tags.set("refs/tags/b2", repo.mergeCommit);
  github.releases.set(releaseId, {
    id: releaseId,
    tag_name: "b2",
    // Old-style draft created before the identity fix: target_commitish fell
    // back to GitHub's default branch.
    target_commitish: "main",
    name: "b2",
    body: publish.releaseBody(eligibilityFor(repo), undefined),
    draft: true,
    prerelease: true,
    make_latest: "false",
    assets: [],
    html_url: "https://example.com/draft",
    upload_url: `${UPLOADS_BASE}/releases/${releaseId}/assets?name={name}&label={label}`,
  });
}

function publishWith(repo: SyntheticRepo, github: MockGithub, overrides: {
  env?: Record<string, string>;
  eligible?: boolean;
  buildRecorder?: { built: boolean };
  buildArtifacts?: (options: { eligibility: Eligibility }) => Promise<ReturnType<typeof fakeBuildArtifacts>>;
  policyAnchor?: string;
  detailSha?: string;
  legacyVerifyOnly?: boolean;
  inspectOnly?: boolean;
  androidRun?: typeof androidRun;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
} = {}): Promise<PublishSummary> {
  const eligible = overrides.eligible ?? true;
  // List-shaped association + detailed record, as the real endpoints return.
  github.pullRequests = eligible ? [listItem(7)] : [];
  github.details = eligible ? { 7: detailPr(7, overrides.detailSha ?? repo.mergeCommit) } : {};
  const scratch = mkdtempSync(join(tmpdir(), "release-publish-scratch-"));
  const androidEligibility = overrides.env?.GITHUB_SHA === repo.mainChild
    ? { ...eligibilityFor(repo), n: 1, tag: "b1", version: "0.1.0-dev.1", target: repo.mainChild }
    : eligibilityFor(repo);
  const androidAssets = fakeAndroidAssets(androidEligibility);
  for (const asset of androidAssets) writeFileSync(join(scratch, asset.filename), asset.buffer);
  return publish.publishRelease({
    env: { ...baseEnv({ GITHUB_SHA: repo.mergeCommit }), EXPECTED_SIGNED_SHA256: androidAssets[0].sha256, EXPECTED_SIGNED_METADATA_SHA256: androidAssets[2].sha256, ...overrides.env, ANDROID_RELEASE_DIR: scratch },
    legacyVerifyOnly: overrides.legacyVerifyOnly,
    inspectOnly: overrides.inspectOnly,
    androidRun: overrides.androidRun ?? androidRun,
    // A native-fetch override (owned loopback) is structurally the same client contract.
    fetchImpl: (overrides.fetchImpl as FetchLike | undefined) ?? github.fetch.bind(github),
    projectRoot: repo.root,
    baseline: repo.baseline,
    // Default: the target IS the adoption anchor, i.e. a legacy build — this
    // keeps every pre-notes orchestration test on the old body format.
    policyAnchor: overrides.policyAnchor ?? repo.mergeCommit,
    scratchRoot: scratch,
    buildArtifacts: overrides.buildArtifacts ?? ((options: { eligibility: Eligibility }) => {
      if (overrides.buildRecorder) overrides.buildRecorder.built = true;
      return Promise.resolve(fakeBuildArtifacts(options.eligibility));
    }),
  });
}

// Seed a fully consistent PUBLISHED release (tag + body + all six verified
// assets). With `corrupt`, the published tarball bytes no longer match the
// published SHA256SUMS/provenance.
function seedPublishedRelease(github: MockGithub, repo: SyntheticRepo, releaseId: number, corrupt = false) {
  const eligibility = eligibilityFor(repo);
  const build = fakeBuildArtifacts(eligibility);
  github.tags.set("refs/tags/b2", repo.mergeCommit);
  const assets = [...build.assets, ...fakeAndroidAssets(eligibility)].map((asset, index) => {
    const id = releaseId * 10 + index;
    const content = corrupt && asset.filename.endsWith(".tgz") ? Buffer.from("corrupted published bytes") : asset.buffer;
    github.assetContents.set(id, content);
    return { id, name: asset.filename, size: content.length, content };
  });
  github.releases.set(releaseId, {
    id: releaseId,
    tag_name: "b2",
    target_commitish: repo.mergeCommit,
    name: `b2 (pi-review-gate ${eligibility.version})`,
    body: publish.releaseBody(eligibility, build.provenance),
    draft: false,
    prerelease: true,
    make_latest: "false",
    assets,
    html_url: "https://example.com/published",
    upload_url: `${UPLOADS_BASE}/releases/${releaseId}/assets?name={name}&label={label}`,
  });
}

test("fresh publish: draft created, all assets uploaded and verified, then published", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.equal(summary.tag, "b2");
    assert.equal(summary.version, "0.1.0-dev.2");
    assert.equal(summary.target, repo.mergeCommit);
    assert.equal(summary.mode, "created-draft");
    assert.equal(summary.tagCreated, true);
    assert.deepEqual(summary.assets?.uploaded.sort(), publish.expectedAssetNames("pi-review-gate-0.1.0-dev.2.tgz", 2).sort());
    assert.deepEqual(summary.assets?.replaced, []);
    // Tag pinned to the exact SHA.
    assert.equal(github.tags.get("refs/tags/b2"), repo.mergeCommit);
    // Final release flags.
    const release = github.releaseByTag("b2");
    assert.ok(release);
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, true);
    assert.equal(release.make_latest, "false");
    assert.match(release.body, new RegExp(publish.identityMarker(eligibilityFor(repo)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    // All three assets present and internally consistent.
    const tarballContent = github.assetContent("b2", "pi-review-gate-0.1.0-dev.2.tgz");
    assert.ok(tarballContent);
    const sums = github.assetContent("b2", "SHA256SUMS")?.toString("utf8");
    assert.equal(sums, `${common.sha256Buffer(tarballContent)}  pi-review-gate-0.1.0-dev.2.tgz\n`);
    const provenanceContent = JSON.parse(github.assetContent("b2", "provenance.json")?.toString("utf8") ?? "null");
    assert.equal(provenanceContent.source.sha, repo.mergeCommit);
    assert.equal(provenanceContent.source.firstParentDistance, 2);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("retry of a published release verifies only and never rewrites", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  const buildRecorder = { built: false };
  try {
    await publishWith(repo, github);
    const requestsAfterFirstRun = github.requests.length;
    const summary = await publishWith(repo, github, { buildRecorder });
    assert.equal(summary.outcome, "already-published");
    assert.equal(buildRecorder.built, false,
      "the published verify-only path must never rebuild artifacts or run the install smoke");
    const extra = github.requests.slice(requestsAfterFirstRun);
    const writes = extra.filter((request) => request.method !== "GET");
    assert.deepEqual(writes.map((request) => `${request.method} ${request.url}`), [], "no writes may happen for a published release");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("later main advances never change the built SHA: the pinned event SHA is published", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // Detach HEAD at the exact target (as the workflow checkout would) before
    // advancing main: publication must key on the event SHA, not on main.
    git(repo.root, "checkout", "--detach", repo.mergeCommit);
    // Advance the local main beyond the target before publishing.
    const tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const newer = execFileSync(
      "git",
      ["-C", repo.root, "commit-tree", tree, "-m", "later", "-p", repo.mergeCommit],
      { encoding: "utf8" },
    ).trim();
    git(repo.root, "update-ref", "refs/heads/main", newer);
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.equal(github.tags.get("refs/tags/b2"), repo.mergeCommit);
    assert.notEqual(github.tags.get("refs/tags/b2"), newer);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("incomplete owned draft resumes via bounded release listing without creating another draft", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // Seed an interrupted owned draft. The mock models the real API: the tag
    // endpoint 404s for drafts, so discovery must come from the listing.
    seedOwnedDraft(github, repo, 91);
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.equal(summary.mode, "resume-draft");
    assert.deepEqual(summary.assets?.uploaded.sort(), publish.expectedAssetNames("pi-review-gate-0.1.0-dev.2.tgz", 2).sort());
    // The draft was located through the authenticated listing...
    assert.ok(
      github.requests.some((request) => request.method === "GET" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/releases"),
      "draft discovery must use the release listing",
    );
    // ...and no second draft was created.
    assert.equal(github.releases.size, 1);
    const release = github.releaseByTag("b2");
    assert.equal(release?.draft, false);
    assert.equal(release?.assets.length, 6);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("mismatched owned-draft asset is narrowly replaced; byte-identical assets are kept", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    const eligibility = eligibilityFor(repo);
    seedOwnedDraft(github, repo, 92);
    const release: MockRelease & { id: number } = github.releases.get(92) as MockRelease & { id: number };
    // Seed one wrong tarball and one identical SHA256SUMS as pre-existing assets.
    const wrongTarball = Buffer.from("stale bytes");
    const staleAsset = { id: 500, name: "pi-review-gate-0.1.0-dev.2.tgz", size: wrongTarball.length, content: wrongTarball };
    const build = fakeBuildArtifacts(eligibility);
    const correctSums = build.assets.find((asset) => asset.filename === "SHA256SUMS");
    const keptAsset = { id: 501, name: "SHA256SUMS", size: correctSums?.size ?? 0, content: correctSums?.buffer ?? Buffer.alloc(0) };
    release.assets.push(staleAsset, keptAsset);
    github.assetContents.set(500, wrongTarball);
    github.assetContents.set(501, keptAsset.content);
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.deepEqual(summary.assets?.replaced, ["pi-review-gate-0.1.0-dev.2.tgz"]);
    assert.deepEqual(summary.assets?.kept, ["SHA256SUMS"]);
    assert.deepEqual(summary.assets?.uploaded, ["provenance.json", "pi-review-gate-b2.apk", "ANDROID_SHA256SUMS", "android-provenance.json"]);
    const publishedTarball = github.assetContent("b2", "pi-review-gate-0.1.0-dev.2.tgz");
    assert.equal(common.sha256Buffer(publishedTarball ?? Buffer.alloc(0)), build.assets[0]?.sha256);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("unowned draft fails closed without modification", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    github.tags.set("refs/tags/b2", repo.mergeCommit);
    const releaseId = 93;
    github.releases.set(releaseId, {
      id: releaseId,
      tag_name: "b2",
      target_commitish: "main",
      name: "b2",
      body: "some other builder's draft",
      draft: true,
      prerelease: true,
      make_latest: "false",
      assets: [],
      html_url: "https://example.com/draft",
      upload_url: `${UPLOADS_BASE}/releases/${releaseId}/assets?name={name}&label={label}`,
    });
    const before = JSON.stringify(github.releaseByTag("b2"));
    await assert.rejects(publishWith(repo, github), /not owned by this builder/);
    assert.equal(JSON.stringify(github.releaseByTag("b2")), before);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("published asset checksum mismatch fails closed", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await publishWith(repo, github);
    // Tamper with the published tarball bytes.
    const release = github.releaseByTag("b2");
    const asset = release?.assets.find((candidate) => candidate.name.endsWith(".tgz"));
    if (asset) github.assetContents.set(asset.id, Buffer.from("tampered"));
    await assert.rejects(publishWith(repo, github), /published tarball digest does not match published SHA256SUMS/);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("published provenance identity mismatch fails closed", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await publishWith(repo, github);
    const release = github.releaseByTag("b2");
    const asset = release?.assets.find((candidate) => candidate.name === "provenance.json");
    if (asset) {
      const forged = JSON.parse(github.assetContents.get(asset.id)?.toString("utf8") ?? "{}") as Record<string, unknown>;
      (forged.source as Record<string, unknown>).sha = "d".repeat(40);
      github.assetContents.set(asset.id, Buffer.from(JSON.stringify(forged)));
    }
    await assert.rejects(publishWith(repo, github), /published provenance identity verification failed/);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("tag pointing at a different SHA fails closed and never retargets", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    github.tags.set("refs/tags/b2", "e".repeat(40));
    await assert.rejects(publishWith(repo, github), /refusing to retarget/);
    assert.equal(github.tags.get("refs/tags/b2"), "e".repeat(40));
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("annotated tag objects fail closed", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    github.tags.set("refs/tags/b2", repo.mergeCommit);
    // Simulate an annotated tag by rewriting every successful tag read to
    // report a tag object type.
    const originalFetch = github.fetch.bind(github);
    github.fetch = async (url, init) => {
      const response = await originalFetch(url, init);
      const path = new URL(url).pathname;
      if (path.endsWith("/git/ref/tags%2Fb2")) {
        const body = (JSON.parse(await response.text()) ?? {}) as { object?: { sha?: string; type?: string } };
        if (body.object) body.object.type = "tag";
        return {
          ...response,
          text: async () => JSON.stringify(body),
        };
      }
      return response;
    };
    await assert.rejects(publishWith(repo, github), /annotated tag object/);
    // The tag must remain untouched.
    assert.equal(github.tags.get("refs/tags/b2"), repo.mergeCommit);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("duplicate-creation races re-read identity and resume instead of blind-retrying", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // A concurrent creator's draft exists but is invisible to our reads until
    // our POST /releases lands (then the API reports the conflict). The
    // re-read must find and resume that exact draft, not create a second one.
    seedOwnedDraft(github, repo, 95);
    github.delayedReleaseId = 95;
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.equal(summary.mode, "resume-draft");
    assert.equal(github.releases.size, 1, "no second draft may be created");
    assert.equal(github.countRequests((request) => request.method === "POST" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/releases"), 1);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a creation race that rereads a published release verifies only and never mutates", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // A concurrent run's PUBLISHED release exists but is invisible to our
    // initial discovery; our POST /releases conflicts, and the reread finds
    // the published release. Recovery must verify only: no artifact build,
    // no PATCH, no upload, no delete.
    seedPublishedRelease(github, repo, 97);
    github.delayedReleaseId = 97;
    const recorder = { built: false };
    const summary = await publishWith(repo, github, { buildRecorder: recorder });
    assert.equal(summary.outcome, "already-published");
    assert.equal(summary.mode, "published");
    assert.equal(recorder.built, false, "no artifact build may happen for a published release");
    // Verification actually validated the published bytes.
    const expectedSha = common.sha256Buffer(fakeBuildArtifacts(eligibilityFor(repo)).assets[0].buffer);
    assert.equal(summary.tarballSha256, expectedSha);
    // Only reads may follow the creation conflict.
    const conflictIndex = github.requests.findIndex(
      (request) => request.method === "POST" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/releases",
    );
    assert.ok(conflictIndex >= 0, "the creation conflict must have occurred");
    const afterConflict = github.requests.slice(conflictIndex + 1);
    assert.ok(
      afterConflict.every((request) => request.method === "GET"),
      `only reads may follow the conflict: ${JSON.stringify(afterConflict.map((request) => request.method))}`,
    );
    assert.equal(github.countRequests((request) => new URL(request.url).origin === "https://uploads.github.com"), 0, "no asset uploads");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a creation race rereading a corrupted published release fails closed without mutations", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    seedPublishedRelease(github, repo, 98, true);
    github.delayedReleaseId = 98;
    const before = JSON.stringify({
      body: github.releaseByTag("b2")?.body,
      assetIds: github.releaseByTag("b2")?.assets.map((asset) => asset.id),
      tag: github.tags.get("refs/tags/b2"),
    });
    await assert.rejects(publishWith(repo, github), /published tarball digest does not match published SHA256SUMS/);
    const after = JSON.stringify({
      body: github.releaseByTag("b2")?.body,
      assetIds: github.releaseByTag("b2")?.assets.map((asset) => asset.id),
      tag: github.tags.get("refs/tags/b2"),
    });
    assert.equal(after, before, "the published release must remain untouched");
    assert.equal(github.releases.size, 1);
    // The only write is the conflicted creation itself; nothing else.
    const writes = github.requests.filter((request) => request.method !== "GET");
    assert.deepEqual(
      writes.map((request) => `${request.method} ${new URL(request.url).pathname}`),
      ["POST /repos/rfairburn/pi-review-gate/releases"],
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a creation conflict with no readable release fails closed without blind retry", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    github.tags.set("refs/tags/b2", repo.mergeCommit);
    github.conflictWithoutRelease = true;
    await assert.rejects(publishWith(repo, github), /conflicted but no release is readable after re-read/);
    assert.equal(github.releases.size, 0);
    assert.equal(
      github.countRequests((request) => request.method === "POST" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/releases"),
      1,
      "a conflicted creation must never be blindly retried",
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

// --- Regression: confirmed GitHub draft-identity detachment (issue #13) ------
// Public release run 33971009517 failed closed with "draft release lost its
// owned identity before publication" because the stored draft ended up
// detached (a synthetic untagged-<hash> tag_name) while its body still carried
// the exact ownership marker. A live API probe confirmed the mechanism: a
// draft PATCH omitting tag_name detaches the tag, while an omitted
// target_commitish preserves its existing value (the default branch applies
// only on CREATE). The mock above models that confirmed behavior; these
// tests prove the OLD payload shape (omitted tag_name on draft PATCH) fails
// closed exactly as in production, and the fixed payload preserves the exact
// eligibility end to end.

test("observed detachment model: old payload shape fails closed exactly as run 33971009517", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // Model the OLD builder payload: create without target_commitish, and
    // draft updates without tag_name/target_commitish.
    const upstream = github.fetch.bind(github);
    github.fetch = async (url, init) => {
      let requestInit = init;
      if (typeof init?.body === "string" && (init.method === "POST" || init.method === "PATCH")) {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (init.method === "POST" && new URL(url).pathname === "/repos/rfairburn/pi-review-gate/releases") {
          delete parsed.target_commitish;
        }
        if (init.method === "PATCH" && /\/releases\/\d+$/.test(new URL(url).pathname)) {
          delete parsed.tag_name;
          delete parsed.target_commitish;
        }
        requestInit = { ...init, body: JSON.stringify(parsed) };
      }
      return upstream(url, requestInit);
    };
    await assert.rejects(publishWith(repo, github), /draft release lost its owned identity before publication; failing closed/);
    // The draft is left exactly as GitHub stored it: detached, still a draft,
    // body marker intact, target_commitish from the CREATE default, and no
    // assets were ever uploaded to it.
    const draft = [...github.releases.values()][0];
    assert.ok(draft);
    assert.equal(draft.draft, true);
    assert.equal(draft.tag_name, github.syntheticUntaggedTagName);
    assert.equal(draft.target_commitish, "main");
    assert.ok(draft.body.includes(publish.identityMarker(eligibilityFor(repo))));
    assert.equal(draft.assets.length, 0);
    assert.equal(github.assetContents.size, 0, "no assets may be uploaded to a detached draft");
    assert.equal(
      github.countRequests((request) => request.method === "PATCH" && (request.body ?? "").includes('"draft":false')),
      0,
      "a detached draft must never be published",
    );
    // The ownership guard itself rejects the detached stored state.
    assert.equal(publish.isOwnedDraft(draft, eligibilityFor(repo)), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("confirmed live mechanism: a draft PATCH omitting tag_name detaches the tag while the already-bound exact source stays preserved", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // Model the live-probe state (issue #13): an owned draft whose tag is
    // b2 and whose target_commitish is ALREADY the exact source SHA, with
    // no assets and no publication. The old builder payload then PATCHes
    // the draft while omitting tag_name and target_commitish.
    seedOwnedDraft(github, repo, 102);
    const draft = github.releases.get(102) as MockRelease & { id: number };
    draft.target_commitish = repo.mergeCommit;
    const upstream = github.fetch.bind(github);
    github.fetch = async (url, init) => {
      let requestInit = init;
      if (
        init?.method === "PATCH"
        && /\/releases\/\d+$/.test(new URL(url).pathname)
        && typeof init.body === "string"
      ) {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        delete parsed.tag_name;
        delete parsed.target_commitish;
        requestInit = { ...init, body: JSON.stringify(parsed) };
      }
      return upstream(url, requestInit);
    };
    await assert.rejects(
      publishWith(repo, github),
      /draft release lost its owned identity before publication; failing closed/,
    );
    // Exactly as the live probe observed against the real API: the tag
    // detaches to the synthetic untagged fixture, but the already-bound
    // exact source is PRESERVED — the default branch never enters on PATCH.
    assert.equal(draft.draft, true);
    assert.equal(draft.tag_name, github.syntheticUntaggedTagName);
    assert.equal(
      draft.target_commitish,
      repo.mergeCommit,
      "an omitted target_commitish on a draft PATCH must preserve the already-bound exact source",
    );
    assert.ok(draft.body.includes(publish.identityMarker(eligibilityFor(repo))));
    assert.equal(draft.assets.length, 0);
    assert.equal(github.assetContents.size, 0, "no assets may be uploaded to a draft whose tag detached");
    assert.equal(
      github.countRequests((request) => request.method === "PATCH" && (request.body ?? "").includes('"draft":false')),
      0,
      "a detached draft must never be published",
    );
    // The ownership guard rejects exactly this mixed state: bound source,
    // detached tag identity.
    assert.equal(publish.isOwnedDraft(draft, eligibilityFor(repo)), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("fixed payload preserves exact tag/source identity under the observed detachment model", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.equal(summary.tag, "b2");
    assert.equal(summary.target, repo.mergeCommit);
    // The create payload pins target_commitish to the exact source SHA...
    const create = github.requests.find(
      (request) => request.method === "POST" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/releases",
    );
    const createBody = JSON.parse(create?.body ?? "{}") as Record<string, unknown>;
    assert.equal(createBody.tag_name, "b2");
    assert.equal(createBody.target_commitish, repo.mergeCommit);
    // ...and EVERY draft mutation re-asserts the bound tag and source.
    const patches = github.requests.filter(
      (request) => request.method === "PATCH" && /\/releases\/\d+$/.test(new URL(request.url).pathname),
    );
    assert.equal(patches.length, 2, "expected exactly the identity write and the publish PATCH");
    for (const patch of patches) {
      const body = JSON.parse(patch.body ?? "{}") as Record<string, unknown>;
      assert.equal(body.tag_name, "b2", "every PATCH must carry the bound tag_name");
      assert.equal(body.target_commitish, repo.mergeCommit, "every PATCH must carry the exact target_commitish");
    }
    // The stored published release kept the exact identity despite the
    // mock's detachment pressure on every omitted field.
    const release = github.releaseByTag("b2");
    assert.ok(release);
    assert.equal(release.draft, false);
    assert.equal(release.tag_name, "b2");
    assert.equal(release.target_commitish, repo.mergeCommit);
    // The publication boundary re-verified the tag ref AFTER the publish PATCH.
    const publishPatchIndex = github.requests.findIndex(
      (request) => request.method === "PATCH" && (request.body ?? "").includes('"draft":false'),
    );
    assert.ok(publishPatchIndex >= 0);
    assert.ok(
      github.requests.slice(publishPatchIndex + 1).some(
        (request) => request.method === "GET" && request.url === `${API_BASE}/git/ref/tags%2Fb2`,
      ),
      "the tag ref must be re-verified after publication",
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("created draft reporting a detached tag_name fails closed before any build or asset writes", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  const buildRecorder = { built: false };
  try {
    github.detachCreatedDraftResponse = true;
    await assert.rejects(
      publishWith(repo, github, { buildRecorder }),
      /detached tag_name .*failing closed before any artifact build or asset writes/,
    );
    assert.equal(buildRecorder.built, false, "no fallible artifact build may follow a detached create response");
    assert.equal(github.assetContents.size, 0, "no asset uploads may follow a detached create response");
    assert.equal(
      github.countRequests((request) => request.method === "PATCH"),
      0,
      "no release PATCH may follow a detached create response",
    );
    // The detached draft remains; a retry must hit the orphan diagnostic,
    // never a duplicate creation.
    assert.equal(github.releases.size, 1);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("created draft with expected tag but missing/wrong ownership identity fails closed before any build or writes", async () => {
  const conflictingProvenanceBody = (repo: SyntheticRepo) =>
    `${publish.releaseBody(eligibilityFor(repo), undefined)}\n\`\`\`json\n${JSON.stringify({
      schema: packaging.PROVENANCE_SCHEMA,
      source: {
        repository: common.REPOSITORY,
        sha: "d".repeat(40),
        baseline: repo.baseline,
        firstParentDistance: 2,
      },
      package: { name: "pi-review-gate", version: eligibilityFor(repo).version },
    }, null, 2)}\n\`\`\`\n`;
  const variants: Array<[string, (repo: SyntheticRepo) => string]> = [
    ["missing marker", () => "some other builder's draft"],
    // Marker present but pinned to a DIFFERENT source SHA: wrong ownership.
    ["wrong-sha marker", (repo) => publish.releaseBody(
      { ...eligibilityFor(repo), target: "d".repeat(40), prMergeCommitSha: "d".repeat(40) },
      undefined,
    )],
    // Marker present but the embedded provenance conflicts with the identity.
    ["conflicting provenance", conflictingProvenanceBody],
  ];
  for (const [label, forgedBodyFor] of variants) {
    const repo = makeRepo();
    const github = new MockGithub();
    const buildRecorder = { built: false };
    try {
      // The API stores the draft with the expected tag but reports an
      // unowned body (marker missing, wrong SHA, or conflicting provenance).
      const upstream = github.fetch.bind(github);
      github.fetch = async (url, init) => {
        const response = await upstream(url, init);
        if (init?.method === "POST" && new URL(url).pathname === "/repos/rfairburn/pi-review-gate/releases") {
          const body = (JSON.parse(await response.text()) ?? {}) as Record<string, unknown>;
          body.body = forgedBodyFor(repo);
          return { ...response, text: async () => JSON.stringify(body) };
        }
        return response;
      };
      await assert.rejects(
        publishWith(repo, github, { buildRecorder }),
        /does not carry this builder's ownership identity .*failing closed before any artifact build or asset writes/,
      );
      assert.equal(buildRecorder.built, false, `(${label}) no fallible artifact build may follow an unowned create response`);
      assert.equal(github.assetContents.size, 0, `(${label}) no asset uploads may follow an unowned create response`);
      const writes = github.requests.filter((request) => request.method === "PATCH" || request.method === "DELETE");
      assert.deepEqual(
        writes.map((request) => `${request.method} ${new URL(request.url).pathname}`),
        [],
        `(${label}) no PATCH or DELETE may follow an unowned create response`,
      );
      // The unowned stored draft is left exactly as the API created it: its
      // reported body was never overwritten by an identity write.
      const draft = [...github.releases.values()][0];
      assert.ok(draft);
      assert.equal(draft.draft, true, `(${label}) the unowned draft must never be published`);
      assert.equal(draft.tag_name, "b2");
      assert.equal(draft.assets.length, 0);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  }
});

test("orphaned owned draft with detached tag identity fails closed without creating a duplicate draft", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // Model the detached state left by public run 33971009517: a draft still
    // carrying the exact b2 ownership marker in its body, but stored under a
    // synthetic untagged tag_name. Tag-based discovery cannot see it; a
    // retry that blindly created a new draft would duplicate it.
    github.tags.set("refs/tags/b2", repo.mergeCommit);
    const releaseId = 99;
    github.releases.set(releaseId, {
      id: releaseId,
      tag_name: github.syntheticUntaggedTagName,
      target_commitish: "main",
      name: "b2 (pi-review-gate 0.1.0-dev.2)",
      body: publish.releaseBody(eligibilityFor(repo), undefined),
      draft: true,
      prerelease: true,
      make_latest: "false",
      assets: [],
      html_url: "https://example.com/orphan-draft",
      upload_url: `${UPLOADS_BASE}/releases/${releaseId}/assets?name={name}&label={label}`,
    });
    await assert.rejects(
      publishWith(repo, github),
      /refusing to create a duplicate draft; operator recovery required; failing closed/,
    );
    // Exactly one release exists and nothing was written anywhere.
    assert.equal(github.releases.size, 1);
    const writes = github.requests.filter((request) => request.method !== "GET");
    assert.deepEqual(writes.map((request) => `${request.method} ${new URL(request.url).pathname}`), []);
    assert.equal(github.assetContents.size, 0);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("published release bound to a moved tag ref fails closed read-only at the publication boundary", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    seedPublishedRelease(github, repo, 101);
    // The tag ref is correct for the initial reads but is reported moved at
    // every LATER tag read (models a tag that changed after publication).
    let tagReads = 0;
    const upstream = github.fetch.bind(github);
    github.fetch = async (url, init) => {
      const response = await upstream(url, init);
      if (new URL(url).pathname === "/repos/rfairburn/pi-review-gate/git/ref/tags%2Fb2") {
        tagReads += 1;
        if (tagReads >= 2) {
          const body = (JSON.parse(await response.text()) ?? {}) as { object?: { sha?: string; type?: string } };
          if (body.object) body.object.sha = "e".repeat(40);
          return { ...response, text: async () => JSON.stringify(body) };
        }
      }
      return response;
    };
    await assert.rejects(publishWith(repo, github), /refusing to retarget/);
    // Verify-only boundary: the refusal mutated nothing.
    const writes = github.requests.filter((request) => request.method !== "GET");
    assert.deepEqual(writes.map((request) => `${request.method} ${new URL(request.url).pathname}`), []);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("tag reads use the bare ref URL and tag creation uses the refs/-prefixed body", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await publishWith(repo, github);
    // Exact REST URL for the existing-tag read: GET /git/ref/{ref} takes the
    // ref WITHOUT the refs/ prefix.
    assert.ok(
      github.requests.some((request) => request.method === "GET" && request.url === `${API_BASE}/git/ref/tags%2Fb2`),
      `expected exact tag read URL, got: ${JSON.stringify(github.requests.filter((request) => request.url.includes("/git/ref")) )}`,
    );
    // The create-ref JSON body keeps the full refs/tags form.
    const create = github.requests.find(
      (request) => request.method === "POST" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/git/refs",
    );
    assert.ok(create?.body, "create-ref request must carry a JSON body");
    const parsed = JSON.parse(create?.body ?? "{}") as { ref?: string; sha?: string };
    assert.equal(parsed.ref, "refs/tags/b2");
    assert.equal(parsed.sha, repo.mergeCommit);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a 422 tag-creation race re-reads and verifies the existing tag", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // The tag exists but is invisible to our first read (concurrent creator);
    // the POST conflicts with 422 and the re-read must verify the exact SHA.
    seedOwnedDraft(github, repo, 96);
    github.delayedTagRef = "refs/tags/b2";
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    assert.equal(summary.tagCreated, false, "a raced tag must be treated as pre-existing");
    assert.equal(github.tags.get("refs/tags/b2"), repo.mergeCommit);
    assert.equal(
      github.countRequests((request) => request.method === "POST" && new URL(request.url).pathname === "/repos/rfairburn/pi-review-gate/git/refs"),
      1,
    );
    assert.ok(
      github.countRequests((request) => request.method === "GET" && request.url === `${API_BASE}/git/ref/tags%2Fb2`) >= 2,
      "the raced tag must be re-read after the conflict",
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("manual dispatch and fork contexts are refused before any API write", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await assert.rejects(
      publishWith(repo, github, { env: baseEnv({ GITHUB_SHA: repo.mergeCommit, GITHUB_EVENT_NAME: "workflow_dispatch" }) }),
      /GITHUB_EVENT_NAME/,
    );
    await assert.rejects(
      publishWith(repo, github, { env: baseEnv({ GITHUB_SHA: repo.mergeCommit, GITHUB_REPOSITORY: "fork/pi-review-gate" }) }),
      /GITHUB_REPOSITORY/,
    );
    assert.equal(github.countRequests((request) => request.method !== "GET"), 0);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("direct pushes (no merged PR) are refused before any tag or release write", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await assert.rejects(publishWith(repo, github, { eligible: false }), /no pull request is associated/);
    assert.equal(github.tags.size, 0);
    assert.equal(github.releases.size, 0);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

// --- Per-build release notes (policy-adopted builds) -------------------------
// The adoption boundary is an immutable source anchor, not section presence:
// strict first-parent descendants of the anchor require exact notes; the
// anchor and its ancestors stay legacy. These tests pin both sides plus the
// retry verification that keeps published notes bound to the exact source.

test("policy adoption is decided by the immutable anchor, never by section presence", () => {
  const repo = makeRepo();
  try {
    // Strict first-parent descendant of the anchor: adopted.
    assert.equal(
      publish.changelogPolicyAdopted({ repoRoot: repo.root, target: repo.mergeCommit, policyAnchor: repo.mainChild }),
      true,
    );
    // The anchor itself is the last legacy build.
    assert.equal(
      publish.changelogPolicyAdopted({ repoRoot: repo.root, target: repo.mergeCommit, policyAnchor: repo.mergeCommit }),
      false,
    );
    // An ancestor of the anchor (an earlier pre-adoption build) stays legacy.
    assert.equal(
      publish.changelogPolicyAdopted({ repoRoot: repo.root, target: repo.mainChild, policyAnchor: repo.mergeCommit }),
      false,
    );
    // A divergent line that neither contains nor precedes the anchor fails closed.
    assert.throws(
      () => publish.changelogPolicyAdopted({ repoRoot: repo.root, target: repo.side, policyAnchor: repo.mergeCommit }),
      /neither contains nor precedes the adoption anchor/,
    );
    // A malformed anchor fails closed too.
    assert.throws(
      () => publish.changelogPolicyAdopted({ repoRoot: repo.root, target: repo.mergeCommit, policyAnchor: "nope" }),
      /40-hex commit SHA/,
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("new-format publish embeds the exact collapsed notes derived from the source changelog", async () => {
  const repo = makeRepo({ mergeChangelog: newFormatChangelog(2, "### Changed\n\n- Per-build changelog policy (#36).") });
  const github = new MockGithub();
  try {
    const summary = await publishWith(repo, github, { policyAnchor: repo.mainChild });
    assert.equal(summary.outcome, "published");
    const release = github.releaseByTag("b2");
    assert.ok(release);
    const expectedBlock = changelog.renderChangesDetails({ tag: "b2", n: 2, content: "### Changed\n\n- Per-build changelog policy (#36)." });
    assert.ok(release.body.includes(expectedBlock), "the exact derived notes block must be in the published body");
    // Exactly one collapsed block; identity marker and provenance preserved.
    assert.equal((release.body.match(/<details>/g) ?? []).length, 1);
    assert.equal((release.body.match(/<\/details>/g) ?? []).length, 1);
    assert.ok(release.body.includes(publish.identityMarker(eligibilityFor(repo))));
    // The provenance fence stays last and parses to the exact published manifest.
    const embedded = publish.parseProvenanceFromBody(release.body);
    assert.deepEqual(embedded, fakeBuildArtifacts(eligibilityFor(repo)).provenance);
    // A retry verifies the published notes against the same exact source.
    const summary2 = await publishWith(repo, github, { policyAnchor: repo.mainChild });
    assert.equal(summary2.outcome, "already-published");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("the first adopted build with no changelog section at all fails closed before any remote write", async () => {
  const repo = makeRepo(); // every commit is legacy-shaped; the target has no numbered section
  const github = new MockGithub();
  try {
    await assert.rejects(
      publishWith(repo, github, { policyAnchor: repo.mainChild }),
      /no changelog section for build 0\.1\.0-dev\.2 .*failing closed/,
    );
    assert.equal(github.tags.size, 0, "no tag may be created before the notes gate passes");
    assert.equal(github.releases.size, 0, "no release may be created before the notes gate passes");
    const writes = github.requests.filter((request) => request.method !== "GET");
    assert.deepEqual(writes.map((request) => `${request.method} ${new URL(request.url).pathname}`), []);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a stale candidate number fails closed before any remote write", async () => {
  const repo = makeRepo({ mergeChangelog: newFormatChangelog(1, "- Stale candidate for the wrong build.") });
  const github = new MockGithub();
  try {
    await assert.rejects(
      publishWith(repo, github, { policyAnchor: repo.mainChild }),
      /topmost numbered section is ## \[0\.1\.0-dev\.1\] but this target is build 0\.1\.0-dev\.2; .*failing closed/,
    );
    assert.equal(github.tags.size, 0);
    assert.equal(github.releases.size, 0);
    const writes = github.requests.filter((request) => request.method !== "GET");
    assert.deepEqual(writes.map((request) => `${request.method} ${new URL(request.url).pathname}`), []);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("retry of a new-format release whose notes were removed fails closed without mutation", async () => {
  const repo = makeRepo({ mergeChangelog: newFormatChangelog(2, "- The exact notes for this build.") });
  const github = new MockGithub();
  try {
    await publishWith(repo, github, { policyAnchor: repo.mainChild });
    const release = github.releaseByTag("b2");
    assert.ok(release);
    const expectedBlock = changelog.renderChangesDetails({ tag: "b2", n: 2, content: "- The exact notes for this build." });
    // Simulate an operator (or bug) stripping the notes from the published body.
    release.body = release.body.replace(expectedBlock, "");
    const requestsAfterTamper = github.requests.length;
    await assert.rejects(publishWith(repo, github, { policyAnchor: repo.mainChild }), /published release notes do not match the exact source changelog/);
    // Verify-only path: nothing but reads may follow the tamper.
    const after = github.requests.slice(requestsAfterTamper);
    assert.ok(after.every((request) => request.method === "GET"), `only reads may follow a failed retry: ${JSON.stringify(after.map((request) => request.method))}`);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("retry of a new-format release with a duplicated details block fails closed", async () => {
  const repo = makeRepo({ mergeChangelog: newFormatChangelog(2, "- The exact notes for this build.") });
  const github = new MockGithub();
  try {
    await publishWith(repo, github, { policyAnchor: repo.mainChild });
    const release = github.releaseByTag("b2");
    assert.ok(release);
    release.body = `${release.body}\n<details>\n<summary>Injected</summary>\n\nextra notes\n\n</details>\n`;
    await assert.rejects(publishWith(repo, github, { policyAnchor: repo.mainChild }), /expected exactly one collapsed changes block/);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("notes containing a same-schema provenance example publish and retry successfully", async () => {
  // The worst-case notes content: a fenced JSON example that CLAIMS the
  // provenance schema (with a foreign SHA). It must never be interpreted as
  // a manifest — not at draft ownership, not at publication verification.
  const example = JSON.stringify(
    {
      schema: "pi-review-gate-release-provenance/1",
      source: { repository: "rfairburn/pi-review-gate", sha: "e".repeat(40) },
      package: { version: "0.1.0-dev.2" },
    },
    null,
    2,
  );
  const tricky = [
    "### Changed",
    "",
    "- Example manifest shape (illustrative only):",
    "",
    "```json",
    example,
    "```",
    "",
    "- HTML-like text: </details> and <!-- comment --> must stay inert.",
  ].join("\n");
  const repo = makeRepo({ mergeChangelog: newFormatChangelog(2, tricky) });
  const github = new MockGithub();
  try {
    // The identity write re-checks ownership on the refreshed draft; a
    // same-schema notes example must not break that (finding regression).
    const summary = await publishWith(repo, github, { policyAnchor: repo.mainChild });
    assert.equal(summary.outcome, "published");
    const release = github.releaseByTag("b2");
    assert.ok(release);
    const expectedBlock = changelog.renderChangesDetails({ tag: "b2", n: 2, content: tricky });
    assert.ok(release.body.includes(expectedBlock));
    // The contributor's `</details>` and comment are escaped; only the block's
    // own closing tag is raw HTML in the body.
    assert.equal((release.body.match(/<\/details>/g) ?? []).length, 1);
    assert.ok(release.body.includes("&lt;/details>"));
    assert.ok(release.body.includes("&lt;!-- comment -->"));
    // The authoritative manifest is the one OUTSIDE the notes region, and it
    // is exactly this run's provenance — the notes example cannot stand in.
    const authoritative = publish.parseProvenanceFromBody(publish.bodyWithoutNotes(release.body));
    assert.deepEqual(authoritative, fakeBuildArtifacts(eligibilityFor(repo)).provenance);
    const summary2 = await publishWith(repo, github, { policyAnchor: repo.mainChild });
    assert.equal(summary2.outcome, "already-published");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a draft whose authoritative provenance has an incompatible schema is not owned and stays untouched", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    const eligibility = eligibilityFor(repo);
    // A marker-bearing draft whose only manifest (outside any notes region)
    // claims a different provenance schema: foreign, never resumable.
    const body = [
      publish.identityMarker(eligibility),
      "",
      "Prerelease `b2` of `pi-review-gate@0.1.0-dev.2`.",
      "",
      `- Source: rfairburn/pi-review-gate@${repo.mergeCommit}`,
      "",
      "```json",
      JSON.stringify(
        {
          schema: "pi-review-gate-release-provenance/9",
          source: { repository: "rfairburn/pi-review-gate", sha: repo.mergeCommit },
          package: { version: "0.1.0-dev.2" },
        },
        null,
        2,
      ),
      "```",
    ].join("\n") + "\n";
    github.tags.set("refs/tags/b2", repo.mergeCommit);
    github.releases.set(42, {
      id: 42,
      tag_name: "b2",
      target_commitish: repo.mergeCommit,
      name: "b2",
      body,
      draft: true,
      prerelease: true,
      make_latest: "false",
      assets: [],
      html_url: "https://example.com/draft",
      upload_url: `${UPLOADS_BASE}/releases/42/assets?name={name}&label={label}`,
    });
    await assert.rejects(publishWith(repo, github), /not owned by this builder/);
    // Untouched: no writes at all, body byte-identical.
    const writes = github.requests.filter((request) => request.method !== "GET");
    assert.deepEqual(writes.map((request) => `${request.method} ${new URL(request.url).pathname}`), []);
    assert.equal(github.releases.get(42)?.body, body);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a legacy target keeps the exact pre-notes body shape byte for byte", async () => {
  const repo = makeRepo(); // all commits legacy-shaped; anchor == target
  const github = new MockGithub();
  try {
    const summary = await publishWith(repo, github);
    assert.equal(summary.outcome, "published");
    const release = github.releaseByTag("b2");
    assert.ok(release);
    const expectedLegacyBody = publish.releaseBody(eligibilityFor(repo), fakeBuildArtifacts(eligibilityFor(repo)).provenance);
    assert.equal(release.body, expectedLegacyBody, "the legacy body must stay byte-identical to the pre-notes format");
    assert.ok(!release.body.includes("<details>"));
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a target that is an ancestor of the adoption anchor stays on the legacy path", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    // The publisher requires the checkout HEAD to be the exact event SHA.
    git(repo.root, "checkout", "--detach", repo.mainChild);
    // Publish b1 (the main child) while the anchor sits at the later merge
    // commit: the target precedes the anchor, so it is pre-adoption.
    const summary = await publishWith(
      repo,
      github,
      { env: baseEnv({ GITHUB_SHA: repo.mainChild }), detailSha: repo.mainChild, policyAnchor: repo.mergeCommit },
    );
    assert.equal(summary.outcome, "published");
    assert.equal(summary.tag, "b1");
    const release = github.releaseByTag("b1");
    assert.ok(release);
    assert.ok(!release.body.includes("<details>"), "pre-adoption builds carry no notes block");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("new producer never verifies Node-only published assets; explicit old-source legacy mode is read-only", async () => {
  const repo = makeRepo({ producerSource: 'function expectedAssetNames(tarballFilename) { return ["SHA256SUMS", "provenance.json", tarballFilename]; }' });
  const github = new MockGithub();
  try {
    seedPublishedRelease(github, repo, 42);
    const release = github.releases.get(42)!;
    release.assets = release.assets.filter((asset) => !asset.name.endsWith(".apk") && !asset.name.startsWith("android-") && asset.name !== "ANDROID_SHA256SUMS");
    await assert.rejects(publishWith(repo, github), /published asset missing:.*apk/);
    const buildRecorder = { built: false };
    const summary = await publishWith(repo, github, { legacyVerifyOnly: true, buildRecorder });
    assert.equal(summary.outcome, "already-published");
    assert.equal(buildRecorder.built, false);
    assert.equal(github.requests.filter((request) => request.method !== "GET").length, 0);
    release.draft = true;
    await assert.rejects(publishWith(repo, github, { legacyVerifyOnly: true }), /verify-only/);
    assert.equal(github.requests.filter((request) => request.method !== "GET").length, 0);
  } finally { rmSync(repo.root, { recursive: true, force: true }); }
});

test("new target source cannot be downgraded to legacy verification", async () => {
  const repo = makeRepo({ producerSource: 'function expectedAssetNames(tarballFilename, n) { return ["SHA256SUMS", "provenance.json", tarballFilename, ...android.names(n)]; }' });
  const github = new MockGithub();
  try {
    seedPublishedRelease(github, repo, 42);
    await assert.rejects(publishWith(repo, github, { legacyVerifyOnly: true }), /does not declare the legacy/);
    assert.equal(github.requests.filter((request) => request.method !== "GET").length, 0);
  } finally { rmSync(repo.root, { recursive: true, force: true }); }
});

test("all six assets are downloaded before the draft publication PATCH", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await publishWith(repo, github);
    const release = github.releaseByTag("b2")!;
    const publishIndex = github.requests.findIndex((request) => request.method === "PATCH" && JSON.parse(request.body ?? "{}").draft === false);
    assert.ok(publishIndex > 0);
    for (const asset of release.assets) {
      assert.ok(github.requests.slice(0, publishIndex).some((request) => request.method === "GET" && request.url.endsWith(`/releases/assets/${asset.id}`)), `asset ${asset.name} must be verified before publish`);
    }
    assert.equal(release.assets.length, 6);
    const built = { built: false };
    github.requests = [];
    await publishWith(repo, github, { buildRecorder: built });
    assert.equal(built.built, false);
    assert.equal(github.requests.filter((request) => request.method !== "GET").length, 0);
  } finally { rmSync(repo.root, { recursive: true, force: true }); }
});

test("Android verification failure blocks publication and published plans cannot rebuild", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await assert.rejects(publishWith(repo, github, { androidRun: () => { throw new Error("APK verification failed"); } }), /APK verification failed/);
    assert.equal(github.releaseByTag("b2")?.draft, true);
    assert.equal(github.requests.filter((request) => request.method === "PATCH" && JSON.parse(request.body ?? "{}").draft === false).length, 0);
    github.requests = [];
    await assert.rejects(publishWith(repo, github, { env: { RELEASE_PLAN_OUTCOME: "verify-published" } }), /published plan cannot rebuild/);
    assert.equal(github.requests.filter((request) => request.method !== "GET").length, 0);
  } finally { rmSync(repo.root, { recursive: true, force: true }); }
});

// --- Production artifact build: install-identity gate ------------------------
// The real buildReleaseArtifacts must smoke-install the ACTUAL generated
// tarball before any publishable asset exists, and a failing smoke must stop
// the build (and therefore any publication). The helper's success path on a
// real artifact is covered end to end in release-package.test.ts.

function buildEligibility(version: string): Eligibility {
  return {
    n: 1,
    target: TARGET,
    baseline: "a".repeat(40),
    tag: "b1",
    version,
    prNumber: 1,
    prMergeCommitSha: TARGET,
    associatedPullRequests: [1],
  };
}

function stubInstallSmoke(
  implementation: (options: Record<string, unknown>) => { installed: string; packageName: string; version: string },
): typeof packaging.verifyInstalledTarball {
  const original = packaging.verifyInstalledTarball;
  packaging.verifyInstalledTarball = implementation as typeof packaging.verifyInstalledTarball;
  return original;
}

test("the production artifact build smoke-verifies the exact tarball before returning publishable assets", { timeout: 300_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "release-build-smoke-"));
  const eligibility = buildEligibility("0.1.0-dev.1");
  const calls: Array<Record<string, unknown>> = [];
  const original = stubInstallSmoke((options) => {
    calls.push(options);
    return { installed: "", packageName: String(options.packageName), version: String(options.version) };
  });
  try {
    const projectRoot = fixtureProjectRoot(scratch);
    const build = await publish.buildReleaseArtifacts({ eligibility, projectRoot, scratch });
    assert.equal(calls.length, 1, "the install smoke must run exactly once per artifact build");
    assert.equal(calls[0].packageName, "pi-review-gate");
    assert.equal(calls[0].version, eligibility.version);
    assert.equal(calls[0].scratchRoot, scratch);
    assert.equal(calls[0].projectRoot, projectRoot);
    const tarballPath = String(calls[0].tarballPath);
    assert.equal(basename(tarballPath), publish.tarballFilenameFor(eligibility.version));
    assert.ok(statSync(tarballPath).isFile(), "the smoke must be pointed at the actual generated tarball");
    assert.equal(build.tarballFilename, publish.tarballFilenameFor(eligibility.version));
    assert.ok(build.tarballEntryCount > 0);
    assert.ok(build.assets.some((asset) => asset.filename === build.tarballFilename));
  } finally {
    packaging.verifyInstalledTarball = original;
    rmSync(scratch, { recursive: true, force: true });
  }
});

// A small but genuinely valid package project used by the production
// artifact-build cases below. It carries the same identity fields,
// `files` allowlist shape, lockfile layout, and TypeScript project the real
// checkout provides, so the real staging build still runs every step it runs
// in production on this input: copy the packaged inputs, compile TypeScript
// output into the staging tree, `npm pack` the stage, extract the tarball and
// verify it against the derived allowlist plus the fixed required-entry list.
// Only the size of the repository input differs; nothing before the install
// gate is stubbed, cached, or injected, and the gate itself stays the untouched
// throwing `verifyInstalledTarball` stub in the failure case. The full-checkout
// success path remains covered end to end by release-package.test.ts. `types: []` keeps the compile
// independent of any `@types` package near the scratch directory.
const FIXTURE_PROJECT_FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({
    name: "pi-review-gate",
    version: "0.1.0",
    description: "Minimal valid package project for the release install-smoke gate case.",
    license: "MIT",
    type: "commonjs",
    main: "dist/src/index.js",
    types: "dist/src/index.d.ts",
    files: ["dist/src", "scripts", "skills", "README.md", "LICENSE"],
  }, null, 2)}\n`,
  // The staging build rewrites only the root identity fields, so the lock must
  // carry the package name and the `packages[""]` root entry.
  "package-lock.json": `${JSON.stringify({
    name: "pi-review-gate",
    version: "0.1.0",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "pi-review-gate", version: "0.1.0", license: "MIT" } },
  }, null, 2)}\n`,
  // rootDir "." with sources under src/ is what makes the compile emit the
  // required dist/src/index.js and dist/src/index.d.ts into the staging tree.
  "tsconfig.json": `${JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "CommonJS",
      moduleResolution: "Node",
      lib: ["ES2022"],
      types: [],
      rootDir: ".",
      outDir: "dist",
      strict: true,
      declaration: true,
      esModuleInterop: true,
      forceConsistentCasingInFileNames: true,
      skipLibCheck: true,
    },
    include: ["src/**/*.ts"],
  }, null, 2)}\n`,
  "src/index.ts": "export function activate(): void {}\n",
  "README.md": "# pi-review-gate\n\nFixture package project for the release install-smoke gate case.\n",
  LICENSE: "MIT License (fixture)\n",
  "scripts/pi-review-gate.sh": "#!/bin/sh\nexit 0\n",
  "scripts/pi-review-gate.cmd": "@echo off\r\nexit /b 0\r\n",
  "scripts/pi-review-gate-launcher.cjs": "process.exit(0);\n",
  "skills/pi-review-gate-orchestrator/SKILL.md": "# pi-review-gate-orchestrator\n\nFixture skill document.\n",
  "skills/pi-review-gate-orchestrator/references/recovery.md": "# Recovery\n\nFixture reference document.\n",
  "skills/pi-review-gate-execution/SKILL.md": "# pi-review-gate-execution\n\nFixture skill document.\n",
  "skills/pi-review-gate-research/SKILL.md": "# pi-review-gate-research\n\nFixture skill document.\n",
  "skills/pi-review-gate-completion/SKILL.md": "# pi-review-gate-completion\n\nFixture skill document.\n",
};

function fixtureProjectRoot(parent: string): string {
  const root = join(parent, "fixture-project");
  for (const [relativePath, content] of Object.entries(FIXTURE_PROJECT_FILES)) {
    const target = join(root, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

test("a failing install smoke prevents the artifact build from returning publishable assets", { timeout: 300_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "release-build-smoke-fail-"));
  // Witness that THIS stub produced the rejection. The asserted message prefix
  // is not attribution on its own: the tiny project would also make the real
  // install gate fail with `install smoke verification failed` (its bins and
  // docs checker are absent), so the case could pass while the stub was never
  // reached. The flag proves the real staging build ran all the way to the gate.
  let reachedInstallSmoke = false;
  const original = stubInstallSmoke(() => {
    reachedInstallSmoke = true;
    throw new Error("install smoke verification failed: simulated gate failure");
  });
  try {
    // The real artifact builder stages, compiles, packs, and tarball-verifies
    // this small valid project, then reaches the install gate. The gate's
    // failure must reject the build so no publishable asset is ever returned.
    const projectRoot = fixtureProjectRoot(scratch);
    await assert.rejects(
      publish.buildReleaseArtifacts({ eligibility: buildEligibility("0.1.0-dev.1"), projectRoot, scratch }),
      /install smoke verification failed/,
    );
    assert.equal(reachedInstallSmoke, true, "the build must fail at the install smoke gate itself, not before it");
  } finally {
    packaging.verifyInstalledTarball = original;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a failing artifact build never publishes: the owned draft stays resumable", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  try {
    await assert.rejects(
      publishWith(repo, github, {
        buildArtifacts: async () => {
          throw new Error("install smoke verification failed: simulated gate failure");
        },
      }),
      /install smoke verification failed/,
    );
    const release = github.releaseByTag("b2");
    assert.ok(release, "the owned draft created before the build remains");
    assert.equal(release.draft, true, "the release must stay a resumable draft, never published");
    assert.equal(
      github.countRequests((request) => request.method === "PATCH" && (request.body ?? "").includes('"draft":false')),
      0,
      "no publication PATCH may happen after a failed artifact build",
    );
    assert.equal(github.assetContents.size, 0, "no assets may be uploaded for a failed build");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

// --- Transport attribution of the two draft PATCHes -------------------------
// The identity write and the publication write are the same API method, so the
// only thing that can tell them apart is the label their call sites attach.
// These tests kill exactly one of the two PATCHes at the transport boundary.

const TRANSPORT_SENTINEL = "ghp_SENTINEL_plaintext_token_0123456789";
const TRANSPORT_SENTINEL_URL = "https://objects.githubusercontent.com/private/asset.zip?token=SENTINEL-signed-redirect";

function fetchFailure(): TypeError {
  const cause = new Error(`connect ECONNRESET secret-host.internal ${TRANSPORT_SENTINEL_URL}`);
  (cause as Error & { code?: string }).code = "ECONNRESET";
  return new TypeError(`fetch failed ${TRANSPORT_SENTINEL}`, { cause });
}

function isReleasePatch(request: RecordedRequest): boolean {
  return request.method === "PATCH" && /\/releases\/\d+$/.test(new URL(request.url).pathname);
}

test("a transport failure on the identity PATCH is attributed to update-draft-identity and blocks every later write", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  const rejection = fetchFailure();
  github.rejectRequest = (request) => (isReleasePatch(request) ? rejection : undefined);
  try {
    let caught: unknown;
    try {
      await publishWith(repo, github);
      assert.fail("the injected transport failure must reject the publication");
    } catch (error) {
      caught = error;
    }
    assert.equal(caught, rejection, "the original rejection reaches the caller unchanged");
    const diagnostics = common.describeReleaseTransport(caught);
    assert.equal(diagnostics, "release diagnostics: op=update-draft-identity boundary=request transport=TypeError<ECONNRESET");
    assert.ok(!String(diagnostics).includes(TRANSPORT_SENTINEL) && !String(diagnostics).includes(TRANSPORT_SENTINEL_URL), "no planted secret reaches the diagnostics line");
    // Fail-closed state: the owned draft survives, nothing was uploaded, and the
    // release was never published.
    const draft = github.releaseByTag("b2");
    assert.ok(draft, "the owned draft created before the failure stays resumable");
    assert.equal(draft.draft, true, "a transport failure never publishes");
    assert.deepEqual(draft.assets, [], "no asset upload happens after the identity write failed");
    assert.equal(
      github.countRequests((request) => request.method === "POST" && request.url.includes("/assets")),
      0,
      "no asset upload was even attempted",
    );
    assert.equal(
      github.countRequests((request) => isReleasePatch(request) && (request.body ?? "").includes('"draft":false')),
      0,
      "no publication PATCH after the identity write failed",
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a transport failure on the publication PATCH is attributed to publish-release, distinct from the identity write", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  const rejection = fetchFailure();
  // Only the publication write (draft:false) dies; everything before it runs.
  github.rejectRequest = (request) => (isReleasePatch(request) && (request.body ?? "").includes('"draft":false') ? rejection : undefined);
  try {
    let caught: unknown;
    try {
      await publishWith(repo, github);
      assert.fail("the injected transport failure must reject the publication");
    } catch (error) {
      caught = error;
    }
    assert.equal(caught, rejection, "the original rejection reaches the caller unchanged");
    assert.equal(
      common.describeReleaseTransport(caught),
      "release diagnostics: op=publish-release boundary=request transport=TypeError<ECONNRESET",
    );
    assert.equal(
      github.countRequests((request) => isReleasePatch(request) && (request.body ?? "").includes('"draft":true')),
      1,
      "the identity write itself carried the other label and succeeded",
    );
    const draft = github.releaseByTag("b2");
    assert.ok(draft);
    assert.equal(draft.draft, true, "a failed publication leaves the release a draft");
    assert.deepEqual(
      draft.assets.map((asset) => asset.name).sort(),
      publish.expectedAssetNames(publish.tarballFilenameFor("0.1.0-dev.2"), 2).sort(),
      "all six verified assets are present on the still-draft release",
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

// --- Transport phase boundary in the actual producer (issue #708) ----------
//
// The publisher's artifact build and APK checks are synchronous; the first
// request after them is the draft identity PATCH. These tests drive the real
// publishRelease orchestration (no production test hook) and prove the
// boundary sits exactly between that synchronous work and the PATCH.

function isIdentityPatch(request: RecordedRequest): boolean {
  return isReleasePatch(request) && (request.body ?? "").includes('"draft":true');
}

test("the identity PATCH waits one full event-loop turn after the synchronous artifact and APK checks", async () => {
  const repo = makeRepo();
  const github = new MockGithub();
  // A two-step setImmediate chain armed at the end of each synchronous step:
  // its second step can only have run if at least one full event-loop turn
  // (two check phases with a poll phase between them) elapsed since that step.
  // Re-armed on every APK tool call, so the last arming marks the end of the
  // last synchronous APK check before the PATCH.
  let witness = { origin: "none", first: false, second: false };
  const arm = (origin: string) => {
    const current = { origin, first: false, second: false };
    witness = current;
    setImmediate(() => {
      current.first = true;
      setImmediate(() => {
        current.second = true;
      });
    });
  };
  let apkChecks = 0;
  let built = false;
  let atPatch: { origin: string; first: boolean; second: boolean; built: boolean; apkChecks: number; previousIsCreate: boolean } | undefined;
  github.onRequest = (request) => {
    if (atPatch || !isIdentityPatch(request)) return;
    const previous = github.requests[github.requests.length - 2];
    atPatch = { ...witness, built, apkChecks, previousIsCreate: previous.method === "POST" && new URL(previous.url).pathname === "/repos/rfairburn/pi-review-gate/releases" };
  };
  try {
    const summary = await publishWith(repo, github, {
      buildArtifacts: (options) => {
        built = true;
        arm("artifacts");
        return Promise.resolve(fakeBuildArtifacts(options.eligibility));
      },
      androidRun: (file, args) => {
        // Only the pre-PATCH loadAssets checks count; later verification
        // calls happen after the PATCH was already observed.
        if (!atPatch) {
          apkChecks += 1;
          arm("apk");
        }
        return androidRun(file, args);
      },
    });
    assert.equal(summary.outcome, "published");
    assert.ok(atPatch, "the identity PATCH was issued");
    assert.equal(atPatch.built, true, "the artifact build ran before the identity PATCH");
    assert.ok(atPatch.apkChecks > 0, "the synchronous APK checks ran before the identity PATCH");
    assert.equal(atPatch.origin, "apk", "the last synchronous step before the PATCH was an APK check");
    assert.equal(atPatch.first, true, "the PATCH did not run in the same phase as the synchronous work");
    assert.equal(atPatch.second, true, "one full event-loop turn elapsed between the APK checks and the identity PATCH");
    assert.equal(atPatch.previousIsCreate, true, "no request was added between draft creation and the identity PATCH");
    assert.equal(github.countRequests(isIdentityPatch), 1, "exactly one identity PATCH");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

// Serves the stateful mock through the owned native-HTTP loopback server, so
// the real producer runs over Node's built-in fetch and connection pool.
function loopbackMockHandler(github: MockGithub): LoopbackHandler {
  return async (request) => {
    const hasBody = request.method !== "GET" && request.method !== "DELETE" && request.body.length > 0;
    const body = hasBody ? (request.contentType.startsWith("application/json") ? request.body.toString("utf8") : request.body) : undefined;
    const response = await github.fetch(request.url, { method: request.method, body });
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
  };
}

test("native loopback: a peer close during the producer's synchronous artifact work does not break the identity PATCH", async () => {
  const repo = makeRepo();
  const reference = new MockGithub();
  const github = new MockGithub();
  try {
    // In-memory reference run of the same scenario: the native run must issue
    // exactly the same requests with the same payloads.
    const expected = await publishWith(repo, reference);
    assert.equal(expected.outcome, "published");
    const native = await withLoopbackServer(loopbackMockHandler(github), async (server) => {
      let ack: LoopbackStats | undefined;
      let summary: PublishSummary | undefined;
      let failure: string | null | undefined;
      try {
        summary = await publishWith(repo, github, {
          fetchImpl: server.fetchImpl,
          buildArtifacts: (options) => {
            // Inside the producer's synchronous artifact window: the event
            // loop is blocked while the peer closes every idle pooled
            // connection and witnesses each close.
            ack = server.controlSync("close-idle");
            return Promise.resolve(fakeBuildArtifacts(options.eligibility));
          },
        });
      } catch (error) {
        failure = common.describeReleaseTransport(error);
      }
      const after = await server.controlAsync("stats");
      return { ack, outcome: summary?.outcome, failed: failure !== undefined, failure: failure ?? null, after };
    });
    assert.ok(native.ack, "the close interlude ran inside the artifact build");
    const ack = native.ack as LoopbackStats;
    assert.ok(ack.closed >= 1, `inconclusive — no idle pooled connection was closed during the artifact build (closed=${ack.closed})`);
    assert.equal(ack.open, 0, "every pooled connection was closed and witnessed closed");
    assert.equal(ack.patches, 0, "no PATCH before the artifact build");
    assert.equal(native.failed, false, `the publication did not fail (${native.failure ?? "no transport line"})`);
    assert.equal(native.outcome, "published");
    assert.ok(native.after.connections > ack.connections, "the identity PATCH opened a fresh connection");
    assert.equal(github.countRequests(isIdentityPatch), 1, "exactly one identity PATCH reached the server");
    assert.equal(native.after.patches, 2, "the server received exactly the identity and publication PATCHes");
    assert.equal(native.after.requests, github.requests.length, "every request reached the server once");
    // Boolean-only comparison: a mismatch must never print request URLs or bodies.
    assert.equal(github.requests.length, reference.requests.length, "the native run issued as many requests as the reference");
    assert.equal(isDeepStrictEqual(github.requests, reference.requests), true, "request order, methods, URLs and payloads are unchanged");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});
