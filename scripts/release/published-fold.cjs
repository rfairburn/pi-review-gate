"use strict";

// Read-only admission of a prior branch publication. A tag or a draft alone
// cannot prove a published changelog, even when its Git tree is a valid fold.
const { BASE_VERSION, HEX40, ReleaseError, git, releaseBranchName, sha256Buffer } = require("./common.cjs");
const { readCommitChangelog } = require("./eligibility.cjs");
const { BRANCH_PROVENANCE_SCHEMA, LEGACY_BRANCH_PROVENANCE_SCHEMA } = require("./packaging.cjs");
const { branchProvenanceProblems, branchReleaseBody, expectedAssetNames, renderBranchReleaseNotes, tarballFilenameFor } = require("./publish.cjs");

const MAX_MANIFEST = 64 * 1024;

// `expectedRun` (optional) binds the verified provenance to one exact release
// run attempt of the current producer: { runId, attempt, branch }. Callers
// that omit it (preflight's previous-release gate, backport PR CI, and the
// distinct-run backport recovery) also admit a release published earlier
// under the legacy provenance schema, which is verified exactly as it was
// published: its recorded main CI run, its original body (with that run's
// line), and its own notes-form budget. The manifest's schema selects one of
// the two complete, strict checks; nothing is optional within either. The
// result also reports the verified producer run identity from the immutable
// manifest ({ runId, attempt }), which only exists once every check passed.
async function verifyPublishedFold({ api, repoRoot, release, target, n, fragments = require("./fragments.cjs"), expectedRun }) {
  const tag = `b${n}`;
  const version = `${BASE_VERSION}-dev.${n}`;
  const fail = () => { throw new ReleaseError(`cannot verify immutable published fold provenance for ${tag}`); };
  if (!Number.isSafeInteger(n) || n < 1 || !HEX40.test(target ?? "") || release?.tag_name !== tag
    || release.target_commitish !== target || release.draft !== false || release.prerelease !== true
    || release.immutable !== true || !release.published_at || typeof release.body !== "string") fail();
  const ref = await api.getTag(`refs/tags/${tag}`);
  if (ref?.ref !== `refs/tags/${tag}` || ref.object?.type !== "commit" || ref.object.sha !== target) fail();
  const expectedNames = expectedAssetNames(tarballFilenameFor(version), n).sort();
  if (!Array.isArray(release.assets) || release.assets.length !== expectedNames.length
    || release.assets.some((asset) => asset?.state !== "uploaded" || typeof asset.name !== "string")
    || release.assets.map((asset) => asset.name).sort().some((name, index) => name !== expectedNames[index])) fail();
  const asset = release.assets.find((item) => item.name === "provenance.json");
  if (!asset || !Number.isSafeInteger(asset.id) || asset.id < 1
    || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_MANIFEST
    || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? "")) fail();
  const { status, buffer } = await api.downloadAsset(asset.id);
  if (status !== 200 || !Buffer.isBuffer(buffer) || buffer.length !== asset.size || `sha256:${sha256Buffer(buffer)}` !== asset.digest) fail();
  let manifest;
  try { manifest = JSON.parse(buffer.toString("utf8")); } catch { fail(); }
  const provenanceSchema = manifest?.schema;
  const legacy = provenanceSchema === LEGACY_BRANCH_PROVENANCE_SCHEMA;
  if (provenanceSchema !== BRANCH_PROVENANCE_SCHEMA && !legacy) fail();
  // A same-run binding describes a plan of the current producer, which only
  // ever publishes the current schema.
  if (legacy && expectedRun !== undefined) fail();
  const base = git(["rev-parse", `${target}^1`], { repoRoot });
  const tree = git(["rev-parse", `${target}^{tree}`], { repoRoot });
  const { notesSha256 } = fragments.verifyReleaseFold({ repoRoot, base, target, n });
  const changelog = readCommitChangelog({ repoRoot, target });
  // The same shared renderer as publication: inline notes, or the link to the
  // exact fold commit's CHANGELOG.md section, so an altered link never
  // verifies. The budget is measured for the record's own schema.
  let notesBlock;
  try { ({ notesBlock } = renderBranchReleaseNotes({ text: changelog.toString("utf8"), n, tag, target, provenanceSchema })); } catch { fail(); }
  const producer = manifest?.runs?.release;
  const mainCI = legacy ? manifest?.runs?.mainCi : null;
  if (manifest?.package?.name !== "pi-review-gate" || !producer || (legacy && !mainCI)) fail();
  const decimalId = (value) => typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
  if (![producer.id, producer.attempt, ...(legacy ? [mainCI.id, mainCI.attempt] : [])].every(decimalId)) fail();
  if (expectedRun !== undefined && (producer.id !== expectedRun.runId || producer.attempt !== expectedRun.attempt
    || releaseBranchName(n, producer.id, producer.attempt) !== expectedRun.branch)) fail();
  const eligibility = { mode: "branch", provenanceSchema, base, target, tree, n, tag, version, notesSha256, changelogSha256: sha256Buffer(changelog),
    branch: releaseBranchName(n, producer.id, producer.attempt), runId: producer.id, attempt: producer.attempt,
    ...(legacy ? { mainCiRunId: mainCI.id, mainCiAttempt: mainCI.attempt } : {}) };
  let expectedBody;
  try { expectedBody = branchReleaseBody(eligibility, manifest, notesBlock); } catch { fail(); }
  if (branchProvenanceProblems({ provenance: manifest, eligibility, expectedNotesBlock: notesBlock }).length > 0
    || release.body !== expectedBody) fail();
  return { base, target, producer: { runId: producer.id, attempt: producer.attempt } };
}

module.exports = { verifyPublishedFold };
