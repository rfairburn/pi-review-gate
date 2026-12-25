import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

// The release builder ships as plain CommonJS scripts (scripts/release/*.cjs);
// load them through createRequire so tests exercise the exact files the
// workflow runs. Module resolution walks up from this compiled test file to the
// repository root, which works both from tests/ and from dist-test/tests/.
function findProjectRoot(): string {
  let dir = __dirname;
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "scripts", "release"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error("release scripts project root not found");
    }
    dir = parent;
  }
}

const requireFromRoot = createRequire(__filename);

export interface ReleaseCommon {
  BASELINE_SHA: string;
  BASE_VERSION: string;
  POLICY_ADOPTION_ANCHOR: string;
  HEX40: RegExp;
  ReleaseError: new (message: string) => Error;
  REPOSITORY: string;
  TAG_PREFIX: string;
  MAIN_REF: string;
  // Closed static labels for transport attribution of a failed fetch.
  RELEASE_TRANSPORT_OPERATIONS: Record<string, string>;
  RELEASE_TRANSPORT_BOUNDARIES: { request: string; responseBody: string };
  describeReleaseTransport(error: unknown): string | null;
  assertReleaseEventContext(env: Record<string, string | undefined>): { target: string; repository: string; ref: string };
  createApi(options: { fetchImpl: FetchLike; token?: string; repository: string }): ReleaseApi;
  git(args: string[], options: { repoRoot: string }): string;
  isHexSha(value: unknown): boolean;
  sha256Buffer(buffer: Buffer | string): string;
}

// Detailed pull request record (GET /pulls/{number}): carries the
// authoritative `merged` boolean. List-shaped association items from
// GET /commits/{sha}/pulls do NOT carry it.
export interface PullRequestFixture {
  number: number;
  state: string;
  merged?: boolean;
  merge_commit_sha?: string | null;
  base?: { ref?: string; repo?: { full_name?: string } | null };
}

export interface ReleaseApi {
  getTag(ref: string): Promise<Record<string, unknown> | null>;
  createTagRef(ref: string, sha: string): Promise<ApiResult>;
  // Published releases only; unpublished drafts 404 on this endpoint.
  getReleaseByTag(tag: string): Promise<Record<string, unknown> | null>;
  // Authenticated listing that includes drafts; bounded pagination.
  listReleases(options?: { perPage?: number; maxPages?: number }): Promise<Array<Record<string, unknown>>>;
  createRelease(body: Record<string, unknown>): Promise<ApiResult>;
  // `transportOperation` is an optional closed RELEASE_TRANSPORT_OPERATIONS
  // label distinguishing the draft identity write from the publication write.
  updateRelease(releaseId: number, body: Record<string, unknown>, transportOperation?: string): Promise<ApiResult>;
  getRelease(releaseId: number): Promise<Record<string, unknown> | null>;
  getCommitPullRequests(sha: string, options?: { perPage?: number; maxPages?: number }): Promise<PullRequestFixture[]>;
  // Detailed record; 404 resolves to null.
  getPullRequest(number: number): Promise<PullRequestFixture | null>;
  uploadAsset(uploadUrl: string, name: string, buffer: Buffer): Promise<Record<string, unknown>>;
  downloadAsset(assetId: number): Promise<{ buffer: Buffer; status: number }>;
  deleteAsset(assetId: number, name: string): Promise<void>;
}

export interface ApiResult {
  status: number;
  json?: Record<string, unknown> | null;
  text: string;
}

export interface NumberingModule {
  firstParentDistance(options: { repoRoot: string; target: string; baseline?: string }): { n: number; target: string; baseline: string };
  resolveMainRef(repoRoot: string): { ref: string; sha: string };
  assertTargetOnMainFirstParent(options: { repoRoot: string; target: string }): { mainRef: string; mainSha: string };
}

export interface Eligibility {
  n: number;
  target: string;
  baseline: string;
  tag: string;
  version: string;
  prNumber: number;
  prMergeCommitSha: string;
  associatedPullRequests: number[];
}

export interface EligibilityModule {
  isEligiblePullRequest(pr: PullRequestFixture | null, target: string): boolean;
  resolveEligibility(options: {
    env: Record<string, string | undefined>;
    fetchImpl: FetchLike;
    repoRoot?: string;
    gitDir?: string;
    baseline?: string;
  }): Promise<Eligibility>;
  summarizeGITHUBOutput(eligibility: Eligibility): string;
}

export interface PublishSummary {
  outcome: string;
  tag: string;
  version: string;
  target: string;
  releaseUrl?: string;
  tarballSha256: string;
  tarballEntries: number;
  mode?: string;
  tagCreated?: boolean;
  assets?: { uploaded: string[]; kept: string[]; replaced: string[] };
}

export interface ChangelogModule {
  ChangelogError: new (message: string) => Error;
  buildHeadingFor(n: number): string;
  devVersionFor(n: number): string;
  extractBuildSection(text: string, n: number): { content: string } | null;
  parseChangelog(text: string): {
    numbered: Array<{ n: number; version: string; headingLine: number; content: string }>;
    malformedHeadings: Array<{ line: number; text: string }>;
    hasUnreleased: boolean;
    previousBuilds: number;
  };
  renderChangesDetails(options: { tag: string; n: number; content: string }): string;
  topmostNumberedBuild(text: string): number | null;
  validateCandidateChangelog(text: string, predictedN: number): { problems: string[] };
  deriveReleaseNotes(options: { text: string; n: number; tag: string }): { content: string; notesBlock: string };
}

export interface PublishModule {
  identityMarker(eligibility: Eligibility): string;
  ensureTag(options: { api: ReleaseApi; tag: string; target: string }): Promise<{ created: boolean; sha: string }>;
  expectedAssetNames(tarballFilename: string, n?: number): string[];
  parseProvenanceFromBody(body: string): Record<string, unknown> | null;
  bodyWithoutNotes(body: string): string;
  changelogPolicyAdopted(options: { repoRoot: string; target: string; policyAnchor: string }): boolean;
  deriveReleaseNotes(options: {
    projectRoot: string;
    repoRoot: string;
    eligibility: Eligibility;
    policyAnchor: string;
  }): { notesBlock: string | null };
  publishRelease(options: {
    env: Record<string, string | undefined>;
    fetchImpl: FetchLike;
    projectRoot: string;
    scratchRoot?: string;
    baseline?: string;
    policyAnchor?: string;
    legacyVerifyOnly?: boolean;
    inspectOnly?: boolean;
    androidRun?: (file: string, args: string[], options?: unknown) => { status: number; stdout: string };
    buildArtifacts?(options: { eligibility: Eligibility; projectRoot: string; scratch: string }): Promise<{
      assets: Array<{ filename: string; buffer: Buffer; sha256: string; size: number }>;
      provenance: Record<string, unknown>;
      tarballFilename: string;
      tarballEntryCount: number;
    }>;
  }): Promise<PublishSummary>;
  releaseBody(eligibility: Eligibility, provenance?: Record<string, unknown>, notesBlock?: string): string;
  findReleaseByTag(options: { api: ReleaseApi; tag: string }): Promise<Record<string, unknown> | null>;
  resolveOrCreateDraftRelease(options: {
    api: ReleaseApi;
    eligibility: Eligibility;
    notesBlock?: string;
  }): Promise<{ release: Record<string, unknown>; mode: string }>;
  syncDraftAssets(options: { api: ReleaseApi; release: Record<string, unknown>; assets: Array<{
    filename: string;
    buffer: Buffer;
    sha256: string;
    size: number;
  }> }): Promise<{
    uploaded: string[];
    kept: string[];
    replaced: string[];
  }>;
  verifyPublishedRelease(options: {
    api: ReleaseApi;
    release: Record<string, unknown>;
    eligibility: Eligibility;
    tarballFilename?: string;
    expectedNotesBlock?: string | null;
    legacyVerifyOnly?: boolean;
    env?: Record<string, string>;
    scratch?: string;
    androidRun?: (file: string, args: string[], options?: unknown) => { status: number; stdout: string };
  }): Promise<{ verified: boolean; tarballSha256: string }>;
  buildReleaseArtifacts(options: { eligibility: Eligibility; projectRoot: string; scratch: string }): Promise<{
    assets: Array<{ filename: string; buffer: Buffer; sha256: string; size: number }>;
    provenance: Record<string, unknown>;
    tarballFilename: string;
    tarballEntryCount: number;
  }>;
}

export interface PackagingModule {
  PROVENANCE_SCHEMA: string;
  buildProvenance(options: Record<string, unknown>): Record<string, unknown>;
  buildSha256Sums(lines: Array<{ sha256: string; filename: string }>): string;
  deriveLockfile(sourceLockRaw: string, name: string, version: string): string;
  derivePackageJson(sourcePackageJson: string, version: string): string;
  expandFilesGlob(projectRoot: string, entry: string): string[];
  installSmokeChildEnv(baseEnv: Record<string, string | undefined>): Record<string, string>;
  packStage(options: { stage: string; packDestination: string }): string;
  parseSha256Sums(text: string): Map<string, string>;
  stagePackage(options: { projectRoot: string; stageRoot: string; version: string }): string;
  verifyInstalledTarball(options: {
    tarballPath: string;
    scratchRoot: string;
    projectRoot: string;
    packageName: string;
    version: string;
  }): { installed: string; packageName: string; version: string };
  verifyTarball(options: { tarballPath: string; extractDir: string }): { entries: string[] };
}

export type FetchLike = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string | undefined;
}) => Promise<{ status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }>;

export function loadReleaseModule<T>(name: string): T {
  const root = findProjectRoot();
  const resolved = path.join(root, "scripts", "release", name);
  if (!fs.existsSync(resolved)) {
    throw new Error(`release script not found: ${resolved}`);
  }
  return requireFromRoot(resolved) as T;
}

export function projectRoot(): string {
  return findProjectRoot();
}

// Copy a fixture tree without aliases.  In particular, do not use Git's
// shared-object/alternates mechanisms: each test owns its refs, index, objects,
// and worktree and must be able to mutate them independently.
export function copyReleaseFixtureTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const destination = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyReleaseFixtureTree(source, destination);
    } else if (entry.isFile()) {
      fs.writeFileSync(destination, fs.readFileSync(source));
      fs.chmodSync(destination, (fs.statSync(source).mode & 0o777) | 0o600);
    } else {
      throw new Error(`release fixture template contains a non-plain entry: ${source}`);
    }
  }
}

let everyCall = false;
let reusing = false;

/**
 * Answer repeated Git object reads and writes from memory in this test process.
 * Call it before loading a release script, which binds `execFileSync` on load.
 *
 * Only `cat-file --batch` by full object ID and `hash-object -w` are reused:
 * within one repository, the same request always has the same answer. An answer
 * that reports a missing object is never kept, because the object can be added
 * later. Everything else, including refs and paths, always runs Git.
 */
export function reuseGitObjectAnswers(): void {
  if (reusing) return;
  reusing = true;
  const answers = new Map<string, Buffer>();
  const run = childProcess.execFileSync;
  const reuse = (file: string, args: readonly string[] = [], options: childProcess.ExecFileSyncOptions = {}): string | Buffer => {
    const key = everyCall ? undefined : objectRequest(file, args, options);
    const known = key === undefined ? undefined : answers.get(key);
    if (known !== undefined) return Buffer.from(known);
    const answer = run(file, args, options);
    if (key !== undefined && Buffer.isBuffer(answer) && !/^[0-9a-f]+ missing$/m.test(answer.toString("latin1"))) {
      answers.set(key, Buffer.from(answer));
    }
    return answer;
  };
  childProcess.execFileSync = reuse as typeof childProcess.execFileSync;
}

/** Run `body` with every Git call made for real. */
export async function withEveryGitCall<T>(body: () => Promise<T> | T): Promise<T> {
  everyCall = true;
  try {
    return await body();
  } finally {
    everyCall = false;
  }
}

function objectRequest(file: string, args: readonly string[], options: childProcess.ExecFileSyncOptions): string | undefined {
  const [flag, root, command, ...rest] = args;
  if (file !== "git" || flag !== "-C" || root === undefined || options.encoding !== undefined) return undefined;
  const input = options.input;
  if (typeof input !== "string" && !Buffer.isBuffer(input)) return undefined;
  const read = command === "cat-file" && rest.join(" ") === "--batch" && /^(?:[0-9a-f]{40}\n|[0-9a-f]{64}\n)+$/.test(input.toString("latin1"));
  if (!read && !(command === "hash-object" && rest.includes("-w") && rest.includes("--stdin"))) return undefined;
  // A repository recreated at the same path is a different one.
  const metadata = [path.join(root, ".git"), root].find((candidate) => fs.existsSync(candidate));
  if (metadata === undefined) return undefined;
  const { ino, birthtimeNs } = fs.statSync(metadata, { bigint: true });
  return JSON.stringify([root, String(ino), String(birthtimeNs), command, ...rest, createHash("sha256").update(input).digest("hex")]);
}
