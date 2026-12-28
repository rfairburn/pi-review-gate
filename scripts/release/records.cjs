"use strict";

// Shared release records: the exact bytes and names a numbered prerelease is
// made of, and the checks that recognize them again.
//
// One definition of the identity marker, release body, asset names, provenance
// record, and release-branch notes form serves the publisher (publish.cjs), the
// preflight and branch controller (branch-plan.cjs), and published-fold
// verification (published-fold.cjs). Everything here computes its result from
// its arguments: no network, Git, filesystem, or environment access. Tags,
// drafts, uploads, artifact builds, and reading the source changelog stay in
// publish.cjs.
//
// The legacy release-branch schema is accepted here solely so a release already
// published with it can be verified; publishRelease emits only the current one.

const {
  RELEASE_BRANCH_WORKFLOW_REF,
  REPOSITORY,
  ReleaseError,
  canonicalPositiveId,
  releaseBranchName,
  sha256Buffer,
} = require("./common.cjs");
const changelog = require("./changelog.cjs");
const android = require("./android.cjs");
const {
  BRANCH_PROVENANCE_SCHEMA,
  BRANCH_SOURCE_KIND,
  LEGACY_BRANCH_PROVENANCE_SCHEMA,
  MAIN_CI_WORKFLOW_PATH,
  PROVENANCE_SCHEMA,
  buildBranchProvenance,
  buildLegacyBranchProvenance,
  buildProvenance,
} = require("./packaging.cjs");

const PACKAGE_NAME = "pi-review-gate";
const MARKER_SCHEMA = "pi-review-gate-release-identity/1";
// Distinct ownership marker of the exact release-branch path. It pins the
// immutable folded identity only (repository, fold commit, frozen base, tag,
// version, and canonical notes digest); per-attempt run identities live in
// the provenance, so a draft is owned only by an equivalent exact fold.
const BRANCH_MARKER_SCHEMA = "pi-review-gate-release-branch-identity/1";
const TARBALL_ASSET_SUFFIX = ".tgz";

// ---------------------------------------------------------------------------
// Identity marker and release bodies
// ---------------------------------------------------------------------------

// Deterministic ownership marker embedded in every release body. A draft is
// "owned" only when this marker pins the exact source identity of the run.
function isBranchEligibility(eligibility) {
  return Boolean(eligibility && eligibility.mode === "branch");
}

// Release-branch record format, named explicitly by every branch eligibility
// (see packaging.cjs). The current schema is the only one ever produced; the
// legacy schema exists solely for read-only verification of a release already
// published with it, whose body and provenance also record the main push CI
// run that producer waited for. Anything else fails closed.
function branchRecordFormat(provenanceSchema) {
  if (provenanceSchema === BRANCH_PROVENANCE_SCHEMA) return { legacyMainCi: false };
  if (provenanceSchema === LEGACY_BRANCH_PROVENANCE_SCHEMA) return { legacyMainCi: true };
  throw new ReleaseError("release branch record names no known provenance schema; failing closed");
}

function identityMarker(eligibility) {
  if (isBranchEligibility(eligibility)) {
    return `<!-- pi-review-gate-release ${JSON.stringify({
      schema: BRANCH_MARKER_SCHEMA,
      repository: REPOSITORY,
      sha: eligibility.target,
      base: eligibility.base,
      tag: eligibility.tag,
      version: eligibility.version,
      notesSha256: eligibility.notesSha256,
    })} -->`;
  }
  return `<!-- pi-review-gate-release ${JSON.stringify({
    schema: MARKER_SCHEMA,
    repository: REPOSITORY,
    sha: eligibility.target,
    tag: eligibility.tag,
    version: eligibility.version,
  })} -->`;
}

// The provenance fence is always the LAST fenced JSON block of a body this
// builder writes (releaseBody appends it after any release notes), so the
// authoritative embedded manifest is the last parseable ```json fence. Notes
// content may itself contain fenced JSON; those fences are not manifests.
function parseProvenanceFromBody(body) {
  const fences = [...body.matchAll(/```json\n([\s\S]*?)\n```/g)];
  for (let i = fences.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(fences[i][1]);
    } catch {
      // Not JSON: notes content, keep scanning earlier fences.
    }
  }
  return null;
}

// Contributor notes content is confined to the single collapsed details
// block this builder renders (its `<` characters are escaped, so no raw
// details tag can appear inside it). Removing that region isolates the
// authoritative part of the body: identity lines and the provenance fence.
// Notes examples — including fenced JSON that happens to claim the
// provenance schema — are never interpreted as manifests. When the details
// structure is ambiguous (not exactly one balanced pair) nothing is removed:
// scanning everything then fails closed on any mismatch instead of guessing.
function bodyWithoutNotes(body) {
  const openCount = (body.match(/<details>/g) ?? []).length;
  const closeCount = (body.match(/<\/details>/g) ?? []).length;
  if (openCount !== 1 || closeCount !== 1) return body;
  const start = body.indexOf("<details>");
  const end = body.indexOf("</details>", start);
  if (end === -1) return body;
  return body.slice(0, start) + body.slice(end + "</details>".length);
}

// Ownership of a draft: the exact identity marker plus an authoritative
// provenance manifest OUTSIDE the notes region. A freshly created draft has
// no manifest yet (the identity write appends it after the notes block), so
// an absent manifest is owned; a present one must carry the provenance
// schema and this run's exact repository/SHA/version — an incompatible or
// foreign authoritative manifest is never owned.
function isOwnedDraft(release, eligibility) {
  if (!release || release.draft !== true || release.tag_name !== eligibility.tag) return false;
  const body = typeof release.body === "string" ? release.body : "";
  if (!body.includes(identityMarker(eligibility))) return false;
  const provenance = parseProvenanceFromBody(bodyWithoutNotes(body));
  if (provenance && isBranchEligibility(eligibility)) {
    if (provenance?.schema !== BRANCH_PROVENANCE_SCHEMA) return false;
    if (provenance?.source?.kind !== BRANCH_SOURCE_KIND) return false;
    if (provenance?.source?.repository !== REPOSITORY) return false;
    if (provenance?.source?.sha !== eligibility.target) return false;
    if (provenance?.source?.base?.sha !== eligibility.base) return false;
    if (provenance?.source?.notes?.sha256 !== eligibility.notesSha256) return false;
    if (provenance?.package?.version !== eligibility.version) return false;
  } else if (provenance) {
    if (provenance?.schema !== PROVENANCE_SCHEMA) return false;
    if (provenance?.source?.repository !== REPOSITORY) return false;
    if (provenance?.source?.sha !== eligibility.target) return false;
    if (provenance?.package?.version !== eligibility.version) return false;
  }
  return true;
}

// Deterministic release body. `notesBlock` (the collapsed per-build changes
// derived from the exact source changelog) is inserted between the identity/
// provenance lines and the provenance fence; when omitted the output is
// byte-identical to the pre-notes legacy shape, so old-format drafts and
// published releases keep verifying unchanged.
function releaseBody(eligibility, provenance, notesBlock) {
  if (isBranchEligibility(eligibility)) return branchReleaseBody(eligibility, provenance, notesBlock);
  const lines = [
    identityMarker(eligibility),
    "",
    `Prerelease \`${eligibility.tag}\` of \`${PACKAGE_NAME}@${eligibility.version}\`.`,
    "",
    `- Source: ${REPOSITORY}@${eligibility.target}`,
    `- Baseline: ${eligibility.baseline} (first-parent distance ${eligibility.n})`,
    `- Merged pull request: #${eligibility.prNumber} (merge commit ${eligibility.prMergeCommitSha})`,
  ];
  if (notesBlock !== undefined && notesBlock !== null) {
    lines.push("", notesBlock);
  }
  if (provenance) {
    lines.push("", "```json", JSON.stringify(provenance, null, 2), "```");
  }
  return `${lines.join("\n")}\n`;
}

// Release-branch body: same layout as the legacy body (marker, headline,
// identity lines, collapsed notes, provenance fence last), but the identity
// lines describe the fold truthfully — no baseline distance, no pull request,
// and no main CI claim. Only a legacy-schema record, verified read-only,
// renders its original main CI line. Notes are mandatory on this path, and the
// complete body must fit the branch body budget (see renderBranchReleaseNotes).
function branchReleaseBody(eligibility, provenance, notesBlock) {
  const body = composeBranchReleaseBody(eligibility, provenance, notesBlock);
  if (Buffer.byteLength(body, "utf8") > MAX_BRANCH_RELEASE_BODY_BYTES) {
    throw new ReleaseError(`release branch body exceeds ${MAX_BRANCH_RELEASE_BODY_BYTES} UTF-8 bytes; failing closed`);
  }
  return body;
}

function composeBranchReleaseBody(eligibility, provenance, notesBlock) {
  if (typeof notesBlock !== "string" || notesBlock === "") {
    throw new ReleaseError("release branch body requires the collapsed notes derived from the exact folded changelog");
  }
  const { legacyMainCi } = branchRecordFormat(eligibility.provenanceSchema);
  if (legacyMainCi && (canonicalPositiveId(eligibility.mainCiRunId) !== eligibility.mainCiRunId
    || canonicalPositiveId(eligibility.mainCiAttempt) !== eligibility.mainCiAttempt)) {
    throw new ReleaseError("legacy release branch body requires its recorded main CI run identity; failing closed");
  }
  const lines = [
    identityMarker(eligibility),
    "",
    `Prerelease \`${eligibility.tag}\` of \`${PACKAGE_NAME}@${eligibility.version}\`.`,
    "",
    `- Source: ${REPOSITORY}@${eligibility.target}`,
    `- Release fold: main ${eligibility.base} folded on \`${eligibility.branch}\` (release number ${eligibility.n})`,
    `- Changelog notes digest: ${eligibility.notesSha256}`,
    ...(legacyMainCi ? [`- Main CI: workflow run ${eligibility.mainCiRunId} attempt ${eligibility.mainCiAttempt}`] : []),
    `- Release workflow: run ${eligibility.runId} attempt ${eligibility.attempt}`,
    "",
    notesBlock,
  ];
  if (provenance) {
    lines.push("", "```json", JSON.stringify(provenance, null, 2), "```");
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Asset names
// ---------------------------------------------------------------------------

function tarballFilenameFor(version) {
  const filename = `${PACKAGE_NAME}-${version}${TARBALL_ASSET_SUFFIX}`;
  if (!filename.endsWith(TARBALL_ASSET_SUFFIX)) {
    throw new ReleaseError(`unexpected tarball name: ${filename}`);
  }
  return filename;
}

function expectedAssetNames(tarballFilename, n) {
  return ["SHA256SUMS", "provenance.json", tarballFilename, ...(n === undefined ? [] : android.names(n))];
}

// Count (names are not echoed) of assets outside the exact six-name contract.
function unexpectedBranchAssets(assets, tarballFilename, n) {
  const allowed = new Set(expectedAssetNames(tarballFilename, n));
  return (assets ?? []).filter((asset) => !allowed.has(asset?.name)).length;
}

// ---------------------------------------------------------------------------
// Provenance record
// ---------------------------------------------------------------------------

// Provenance for either source mode. Release-branch eligibility must carry the
// rendered notes digest computed by the publisher from the exact folded
// changelog before any build (see deriveBranchReleaseNotes).
function releaseProvenanceFor({ eligibility, tarballFilename, tarballSha256, tarballSize }) {
  if (isBranchEligibility(eligibility)) {
    if (!/^[0-9a-f]{64}$/.test(eligibility.notesBlockSha256 ?? "")) {
      throw new ReleaseError("release branch provenance requires the rendered notes digest; failing closed");
    }
    // The legacy shape is reproduced only to size a legacy record's
    // worst-case body during read-only verification; artifacts are built and
    // published with the current schema alone (publishRelease enforces it).
    const { legacyMainCi } = branchRecordFormat(eligibility.provenanceSchema);
    return (legacyMainCi ? buildLegacyBranchProvenance : buildBranchProvenance)({
      repository: REPOSITORY,
      target: eligibility.target,
      tree: eligibility.tree,
      base: eligibility.base,
      branch: eligibility.branch,
      n: eligibility.n,
      tag: eligibility.tag,
      version: eligibility.version,
      changelogSha256: eligibility.changelogSha256,
      notesSha256: eligibility.notesSha256,
      notesBlockSha256: eligibility.notesBlockSha256,
      ...(legacyMainCi ? { mainCiRunId: eligibility.mainCiRunId, mainCiAttempt: eligibility.mainCiAttempt } : {}),
      releaseRunId: eligibility.runId,
      releaseAttempt: eligibility.attempt,
      releaseWorkflowRef: RELEASE_BRANCH_WORKFLOW_REF,
      tarballFilename,
      tarballSha256,
      tarballSize,
    });
  }
  return buildProvenance({
    repository: REPOSITORY,
    target: eligibility.target,
    baseline: eligibility.baseline,
    n: eligibility.n,
    tag: eligibility.tag,
    version: eligibility.version,
    prNumber: eligibility.prNumber,
    prMergeCommitSha: eligibility.prMergeCommitSha,
    tarballFilename,
    tarballSha256,
    tarballSize,
  });
}

// Release-branch provenance identity. The immutable fold identity and the
// release workflow run, attempt, and branch must all match the validated plan
// exactly — including on read-only verification of an already-published
// release. A historical run claim is never accepted on its own say-so: a
// release published by another run attempt fails closed for operator review
// instead of being certified. The eligibility names the one schema the
// record must carry: a current record names exactly the release run and
// claims no main CI run; a legacy record (verify-only) must carry exactly the
// main CI run identity its own verified body displays.
function branchProvenanceProblems({ provenance, eligibility, expectedNotesBlock }) {
  const problems = [];
  const source = provenance?.source ?? {};
  let format = null;
  try {
    format = branchRecordFormat(eligibility.provenanceSchema);
  } catch {
    problems.push("release branch eligibility names no known provenance schema");
  }
  if (format === null || provenance?.schema !== eligibility.provenanceSchema) problems.push("provenance schema mismatch");
  if (source.kind !== BRANCH_SOURCE_KIND) problems.push("provenance source kind mismatch");
  if (source.repository !== REPOSITORY) problems.push("provenance repository mismatch");
  if (source.sha !== eligibility.target) problems.push("provenance source SHA mismatch");
  if (source.tree !== eligibility.tree) problems.push("provenance source tree mismatch");
  if (source.base?.ref !== "refs/heads/main" || source.base?.sha !== eligibility.base) problems.push("provenance main base mismatch");
  if (source.changelog?.path !== "CHANGELOG.md" || source.changelog?.sha256 !== eligibility.changelogSha256) problems.push("provenance changelog digest mismatch");
  if (source.notes?.sha256 !== eligibility.notesSha256) problems.push("provenance notes digest mismatch");
  if (source.notes?.renderedSha256 !== sha256Buffer(Buffer.from(expectedNotesBlock, "utf8"))) problems.push("provenance rendered notes digest mismatch");
  for (const legacyField of ["baseline", "firstParentDistance", "pullRequest"]) {
    if (Object.hasOwn(source, legacyField)) problems.push(`provenance carries a legacy ${legacyField} claim`);
  }
  if (provenance?.release?.number !== eligibility.n) problems.push("provenance release number mismatch");
  if (provenance?.release?.tag !== eligibility.tag) problems.push("provenance tag mismatch");
  if (provenance?.release?.prerelease !== true) problems.push("provenance prerelease flag mismatch");
  if (provenance?.package?.version !== eligibility.version) problems.push("provenance package version mismatch");
  const runs = provenance?.runs !== null && typeof provenance?.runs === "object" && !Array.isArray(provenance.runs) ? provenance.runs : {};
  if (format?.legacyMainCi) {
    const mainCi = runs.mainCi ?? {};
    if (mainCi.repository !== REPOSITORY || mainCi.workflow !== MAIN_CI_WORKFLOW_PATH || mainCi.event !== "push"
      || mainCi.id !== eligibility.mainCiRunId || mainCi.attempt !== eligibility.mainCiAttempt) {
      problems.push("provenance main CI run mismatch");
    }
  } else if (Object.keys(runs).length !== 1 || !Object.hasOwn(runs, "release")) {
    problems.push(Object.hasOwn(runs, "mainCi") ? "provenance carries a main CI run claim" : "provenance runs must name exactly the release workflow run");
  }
  const run = runs.release ?? {};
  const wellFormedRun = run.repository === REPOSITORY
    && run.workflowRef === RELEASE_BRANCH_WORKFLOW_REF
    && typeof run.id === "string" && canonicalPositiveId(run.id) === run.id
    && typeof run.attempt === "string" && canonicalPositiveId(run.attempt) === run.attempt;
  if (!wellFormedRun) {
    problems.push("provenance release workflow run is malformed");
  } else if (run.id !== eligibility.runId || run.attempt !== eligibility.attempt) {
    problems.push("provenance release workflow run differs from this run attempt");
  }
  if (source.branch?.ref !== `refs/heads/${eligibility.branch}`) problems.push("provenance release branch mismatch");
  return problems;
}

// ---------------------------------------------------------------------------
// Release-branch notes form and body budget
// ---------------------------------------------------------------------------

// GitHub's Releases API rejects a release body longer than 125000 characters
// (`422 Validation Failed: body is too long (maximum is 125000 characters)`;
// reported by release tooling such as intuit/auto#2418 and release-it#965,
// which truncates above ~124k). UTF-8 bytes are never fewer than characters
// (code points or UTF-16 units), so a 120000-byte budget over the COMPLETE
// body leaves at least 5000 characters of headroom.
const MAX_BRANCH_RELEASE_BODY_BYTES = 120000;
// Largest canonical run/attempt identifier (canonicalPositiveId bound).
const WORST_CASE_ID = String(Number.MAX_SAFE_INTEGER);

// UTF-8 size of the complete release-branch body for build n carrying
// `notesBlock`, with every value not fixed by (changelog, n) at its maximum
// encoded length: 40-hex commits/trees, 64-hex digests (including the
// tarball checksum), the longest canonical run/attempt identifiers and branch
// name, and the largest safe tarball size. The result therefore depends only
// on n, the notes block, and the record's provenance schema, so preflight,
// branch creation, publication, and published verification all reach the same
// decision before any write. New records use the current schema; a legacy
// record is re-measured with its own larger shape (its main CI line and run),
// so its published notes form is reproduced exactly.
function worstCaseBranchBodyBytes({ n, notesBlock, provenanceSchema = BRANCH_PROVENANCE_SCHEMA }) {
  const { legacyMainCi } = branchRecordFormat(provenanceSchema);
  const version = changelog.devVersionFor(n);
  const commit = "f".repeat(40);
  const digest = "f".repeat(64);
  const eligibility = {
    mode: "branch", provenanceSchema, n, tag: `b${n}`, version, target: commit, base: commit, tree: commit,
    branch: releaseBranchName(n, WORST_CASE_ID, WORST_CASE_ID), notesSha256: digest, changelogSha256: digest,
    notesBlockSha256: digest, runId: WORST_CASE_ID, attempt: WORST_CASE_ID,
    ...(legacyMainCi ? { mainCiRunId: WORST_CASE_ID, mainCiAttempt: WORST_CASE_ID } : {}),
  };
  const tarballFilename = tarballFilenameFor(version);
  const provenance = releaseProvenanceFor({ eligibility, tarballFilename, tarballSha256: digest, tarballSize: Number.MAX_SAFE_INTEGER });
  return Buffer.byteLength(composeBranchReleaseBody(eligibility, provenance, notesBlock), "utf8");
}

// Shared release-branch notes renderer (plan, branch creation, publication,
// and published-fold verification). The complete escaped notes stay inline
// whenever the worst-case complete body fits the budget; otherwise the block
// links to build n's section of CHANGELOG.md at the exact fold commit
// `target`, which carries the full, unsplit notes. The legacy push path never
// uses this renderer. `provenanceSchema` selects the record shape the budget
// is measured against: the current schema for every new release, or the
// legacy schema only to re-derive a legacy release's published form. Throws
// ChangelogError on structural problems and ReleaseError when no form fits.
function renderBranchReleaseNotes({ text, n, tag, target, provenanceSchema = BRANCH_PROVENANCE_SCHEMA }) {
  if (tag !== `b${n}`) throw new ReleaseError("release branch notes tag does not match the release number; failing closed");
  let { notesBlock } = changelog.deriveReleaseNotes({ text, n, tag });
  let notesForm = "inline";
  if (worstCaseBranchBodyBytes({ n, notesBlock, provenanceSchema }) > MAX_BRANCH_RELEASE_BODY_BYTES) {
    notesBlock = changelog.renderLinkedChangesDetails({ tag, n, repository: REPOSITORY, target });
    notesForm = "linked";
    if (worstCaseBranchBodyBytes({ n, notesBlock, provenanceSchema }) > MAX_BRANCH_RELEASE_BODY_BYTES) {
      throw new ReleaseError(`release branch body cannot fit ${MAX_BRANCH_RELEASE_BODY_BYTES} UTF-8 bytes even with linked notes; failing closed`);
    }
  }
  return { notesBlock, notesForm, notesBlockSha256: sha256Buffer(Buffer.from(notesBlock, "utf8")) };
}

module.exports = {
  BRANCH_MARKER_SCHEMA,
  MAX_BRANCH_RELEASE_BODY_BYTES,
  PACKAGE_NAME,
  bodyWithoutNotes,
  branchProvenanceProblems,
  branchReleaseBody,
  expectedAssetNames,
  identityMarker,
  isBranchEligibility,
  isOwnedDraft,
  parseProvenanceFromBody,
  releaseBody,
  releaseProvenanceFor,
  renderBranchReleaseNotes,
  tarballFilenameFor,
  unexpectedBranchAssets,
  worstCaseBranchBodyBytes,
};
