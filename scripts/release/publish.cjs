"use strict";

// Idempotent, immutable, per-SHA publication of a numbered prerelease.
//
// Invariants enforced here:
//   - tag `b<N>` exists at most once and always points at the exact target SHA;
//     an existing tag pointing anywhere else fails closed (never retargeted).
//   - the release is created as a DRAFT; assets are uploaded and verified
//     byte-for-byte before it is published; published releases are immutable
//     and are only ever verified (no replacement, no clobber).
//   - incomplete drafts of the exact same source SHA resume after identity
//     validation: only missing assets are uploaded, and mismatched assets are
//     replaced only for such a verified owned temporary draft.
//   - duplicate-creation races re-read identity instead of blindly retrying.
//   - the final release is draft:false, prerelease:true, make_latest:"false";
//     a release-branch publication is certified only when GitHub reports it
//     immutable, with a publication time and the exact fold target_commitish.
//   - publication never rebuilds a different published artifact: retries of an
//     already-published release verify the published trusted manifest.
//
// Two source modes share this orchestration and the six-asset contract:
//   - legacy push mode: the target is a main commit released through its
//     merged pull request, numbered by first-parent distance from the baseline;
//   - exact release-branch mode (a RELEASE_BRANCH_PLAN on a schedule or
//     workflow_dispatch run): the target is the controller's fold commit on
//     `release/b<N>-<run>-<attempt>` above the frozen main base. Its identity
//     marker and provenance use distinct schemas binding the exact folded
//     commit, root tree, base, CHANGELOG.md bytes, notes digests, and the
//     release workflow run identity whose same attempt verified the exact
//     folded commit (main push CI is neither read nor claimed). Releases
//     already published under the earlier provenance schema, which also
//     recorded a main CI run, keep their exact read-only verification. The
//     two modes never own each other's drafts or certify each other's releases.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
// Promise form of setImmediate: each await resumes in a check phase.
const { setImmediate: nextCheckPhase } = require("node:timers/promises");
const {
  BASELINE_SHA,
  HEX40,
  POLICY_ADOPTION_ANCHOR,
  RELEASE_BRANCH_WORKFLOW_REF,
  RELEASE_INVENTORY_BOUNDS,
  RELEASE_TRANSPORT_OPERATIONS,
  REPOSITORY,
  ReleaseError,
  assertReleaseEventContext,
  canonicalPositiveId,
  createApi,
  describeReleaseTransport,
  git,
  isReleaseBranchContext,
  releaseBranchName,
  sha256Buffer,
} = require("./common.cjs");
const {
  assertRemoteReleaseBranch,
  readCommitChangelog,
  resolveBranchEligibility,
  resolveEligibility,
  summarizeGITHUBOutput,
} = require("./eligibility.cjs");
// Module-object reference (not destructured) so the install-smoke call is
// resolved at invocation time; tests stub the boundary through this object.
const packagingModule = require("./packaging.cjs");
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
  buildSha256Sums,
  packStage,
  parseSha256Sums,
  stagePackage,
  verifyTarball,
} = require("./packaging.cjs");

const PACKAGE_NAME = "pi-review-gate";
const MARKER_SCHEMA = "pi-review-gate-release-identity/1";
// Distinct ownership marker of the exact release-branch path. It pins the
// immutable folded identity only (repository, fold commit, frozen base, tag,
// version, and canonical notes digest); per-attempt run identities live in
// the provenance, so a draft is owned only by an equivalent exact fold.
const BRANCH_MARKER_SCHEMA = "pi-review-gate-release-branch-identity/1";
const TARBALL_ASSET_SUFFIX = ".tgz";
const PRODUCER_CONTRACT = "node-and-android/1";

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

function tarballFilenameFor(version) {
  const filename = `${PACKAGE_NAME}-${version}${TARBALL_ASSET_SUFFIX}`;
  if (!filename.endsWith(TARBALL_ASSET_SUFFIX)) {
    throw new ReleaseError(`unexpected tarball name: ${filename}`);
  }
  return filename;
}

// ---------------------------------------------------------------------------
// Tag handling
// ---------------------------------------------------------------------------

// Create the tag if absent; if present (including a concurrent creation race)
// re-read it and verify it points at the exact target SHA. Never retargets.
async function ensureTag({ api, tag, target }) {
  const ref = `refs/tags/${tag}`;
  const existing = await api.getTag(ref);
  if (existing) {
    assertTagObject(existing, tag, target);
    return { created: false, sha: target };
  }
  const created = await api.createTagRef(ref, target);
  if (created.status === 201) return { created: true, sha: target };
  if (created.status === 422) {
    // Lost a creation race or the tag already exists: re-read and verify.
    const reread = await api.getTag(ref);
    if (!reread) {
      throw new ReleaseError(`tag ${tag} creation reported a conflict but the ref is unreadable`);
    }
    assertTagObject(reread, tag, target);
    return { created: false, sha: target };
  }
  throw new ReleaseError(`tag ${tag} creation failed: status ${created.status} body ${JSON.stringify(created.text.slice(0, 300))}`);
}

// Release-branch tag creation with no owned draft: the tag must be newly
// created by this run. A conflict means another creator holds the
// reservation, which is never adopted.
async function createBranchReservationTag({ api, tag, target }) {
  const created = await api.createTagRef(`refs/tags/${tag}`, target);
  if (created.status === 201) return { created: true, sha: target };
  if (created.status === 422) {
    throw new ReleaseError(`tag ${tag} was created concurrently by another writer; refusing to adopt an unproven reservation; failing closed`);
  }
  throw new ReleaseError(`tag ${tag} creation failed: status ${created.status}`);
}

function assertTagObject(tagResponse, tag, target) {
  if (tagResponse?.object?.type === "tag") {
    throw new ReleaseError(`tag ${tag} is an annotated tag object; the release builder only manages lightweight tags`);
  }
  const sha = tagResponse?.object?.sha;
  if (sha !== target) {
    throw new ReleaseError(`tag ${tag} already exists at ${sha ?? "unknown"} but the target is ${target}; refusing to retarget`);
  }
}

// Re-read the tag ref and verify it still points at the exact target SHA at an
// identity-sensitive boundary. The tag ref is the actual source binding of a
// release; target_commitish is only GitHub's fallback for CREATING a missing
// tag at publication time, so the ref itself is re-verified before and after
// publication rather than trusting earlier reads.
async function assertTagRefMatches({ api, tag, target }) {
  const ref = await api.getTag(`refs/tags/${tag}`);
  if (!ref) {
    throw new ReleaseError(`tag ${tag} is unreadable at a publication boundary; failing closed`);
  }
  assertTagObject(ref, tag, target);
}

// ---------------------------------------------------------------------------
// Draft resolution
// ---------------------------------------------------------------------------

// Locate the release for a tag the way GitHub actually exposes releases:
// GET /releases/tags/{tag} returns only PUBLISHED releases (an interrupted
// draft 404s there), so drafts are found through the authenticated release
// listing, which includes them. A published release may also become visible
// there after a by-tag 404. The listing walks the shared bounded full
// release-inventory contract (RELEASE_INVENTORY_BOUNDS, the same bound
// preflight allocates numbers from), so a new tag beyond the first pages is
// still discoverable, while a listing still full at the cap fails closed in
// listReleases instead of answering from a leading subset. At most one
// release may exist per tag; anything ambiguous fails closed.
async function findReleaseByTag({ api, tag }) {
  const byTag = await api.getReleaseByTag(tag);
  if (byTag) return byTag;
  const releases = await api.listReleases(RELEASE_INVENTORY_BOUNDS);
  const matches = releases.filter((release) => release && release.tag_name === tag);
  if (matches.length > 1) {
    throw new ReleaseError(`multiple releases found for tag ${tag}; failing closed`);
  }
  return matches[0] ?? null;
}

async function resolveOrCreateDraftRelease({ api, eligibility, notesBlock }) {
  const created = await api.createRelease({
    tag_name: eligibility.tag,
    // Explicit source binding. GitHub's documented default for
    // target_commitish is the repository's DEFAULT BRANCH; omitting it would
    // let a publication create the tag at floating `main` if the tag were
    // missing at publish time. Pinning it to the exact event SHA keeps every
    // possible tag-creation path on the exact validated source.
    target_commitish: eligibility.target,
    name: `${eligibility.tag} (${PACKAGE_NAME} ${eligibility.version})`,
    body: releaseBody(eligibility, undefined, notesBlock),
    draft: true,
    prerelease: true,
    make_latest: "false",
  });
  if (created.status === 201) {
    // Validate the ACTUAL stored response identity before anything fallible
    // (artifact build, asset writes) happens: GitHub has been observed
    // storing draft releases under a detached tag identity (an
    // `untagged-<hash>` tag_name). Such a draft is not the release this
    // builder owns, so it fails closed immediately.
    const release = created.json;
    if (!release || release.draft !== true) {
      throw new ReleaseError("created draft release response is malformed; failing closed");
    }
    if (release.tag_name !== eligibility.tag) {
      throw new ReleaseError(
        `created draft release reports detached tag_name ${JSON.stringify(release.tag_name)} instead of ${eligibility.tag}; failing closed before any artifact build or asset writes`,
      );
    }
    if (!isOwnedDraft(release, eligibility)) {
      // Full ownership validation of the ACTUAL stored response: the marker
      // must pin this exact repository, SHA, tag, and version. A created
      // draft without it is not owned by this builder, so its body must never
      // be overwritten by a later identity write; fail closed immediately.
      throw new ReleaseError(
        `created draft release does not carry this builder's ownership identity for ${eligibility.tag}; failing closed before any artifact build or asset writes`,
      );
    }
    return { release, mode: "created-draft" };
  }
  if (created.status === 422) {
    // Creation race or an existing release: re-read identity (draft-aware),
    // no blind retry.
    const reread = await findReleaseByTag({ api, tag: eligibility.tag });
    if (!reread) {
      throw new ReleaseError(`release creation for ${eligibility.tag} conflicted but no release is readable after re-read`);
    }
    if (reread.draft === false) {
      return { release: reread, mode: "published" };
    }
    if (!isOwnedDraft(reread, eligibility)) {
      throw new ReleaseError(`existing draft for tag ${eligibility.tag} is not owned by this builder; failing closed`);
    }
    return { release: reread, mode: "resume-draft" };
  }
  throw new ReleaseError(`release creation for ${eligibility.tag} failed: status ${created.status} body ${JSON.stringify(created.text.slice(0, 300))}`);
}

// Fail-closed discovery diagnostic: an owned draft whose API tag_name no
// longer matches the intended tag (GitHub has been observed storing drafts
// under a detached `untagged-<hash>` name while the body still carries the
// exact ownership marker) is invisible to tag-based discovery. Without this
// check, a retry would create a SECOND draft for the same identity instead of
// touching the orphan. The orphan itself is never mutated here; recovering or
// removing it is an explicit operator decision. The same shared bounded
// inventory contract applies: a possibly truncated listing cannot certify
// that no orphan exists, so it fails closed.
async function findOrphanedOwnedDraft({ api, eligibility }) {
  const releases = await api.listReleases(RELEASE_INVENTORY_BOUNDS);
  const marker = identityMarker(eligibility);
  return releases.find((release) =>
    release
    && release.draft === true
    && release.tag_name !== eligibility.tag
    && typeof release.body === "string"
    && release.body.includes(marker)
  ) ?? null;
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function expectedAssetNames(tarballFilename, n) {
  return ["SHA256SUMS", "provenance.json", tarballFilename, ...(n === undefined ? [] : android.names(n))];
}

async function downloadAndHash(api, asset) {
  const { buffer, status } = await api.downloadAsset(asset.id);
  if (status !== 200) throw new ReleaseError(`asset ${asset.name} download failed: status ${status}`);
  return { asset, buffer, sha256: sha256Buffer(buffer), size: buffer.length };
}

// Sync the three assets of an owned draft to this run's bytes: upload missing
// assets, keep byte-identical ones, and narrowly replace only mismatched
// assets of this verified owned temporary draft.
async function syncDraftAssets({ api, release, assets }) {
  const uploaded = [];
  const kept = [];
  const replaced = [];
  for (const asset of assets) {
    const existing = (release.assets ?? []).find((candidate) => candidate.name === asset.filename);
    if (existing && existing.size === asset.size) {
      const downloaded = await downloadAndHash(api, existing);
      if (downloaded.sha256 === asset.sha256) {
        kept.push(asset.filename);
        continue;
      }
    }
    if (existing) {
      await api.deleteAsset(existing.id, existing.name);
      replaced.push(asset.filename);
    } else {
      uploaded.push(asset.filename);
    }
    const uploadedAsset = await api.uploadAsset(release.upload_url, asset.filename, asset.buffer);
    if (uploadedAsset?.size !== asset.size) {
      throw new ReleaseError(`uploaded asset ${asset.filename} size mismatch: API reported ${uploadedAsset?.size}, expected ${asset.size}`);
    }
    const verification = await downloadAndHash(api, uploadedAsset);
    if (verification.sha256 !== asset.sha256) {
      throw new ReleaseError(`uploaded asset ${asset.filename} digest mismatch after upload; failing closed before publish`);
    }
  }
  return { uploaded, kept, replaced };
}

// Verify a published release against its own trusted manifest: the published
// provenance.json must pin this exact source identity, and the published
// tarball bytes must match both the published SHA256SUMS and the manifest.
// Rebuilt local bytes are deliberately NOT compared: tar mtimes make packing
// non-deterministic between runs, so published verification relies on the
// validated manifest rather than on re-packing different bytes.
//
// For policy-adopted builds (`expectedNotesBlock` set), the published body
// must additionally carry EXACTLY the collapsed changes block derived from
// the exact source changelog — removing, editing, or duplicating notes on a
// published release fails closed instead of masquerading as legacy.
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

// Count (names are not echoed) of assets outside the exact six-name contract.
function unexpectedBranchAssets(assets, tarballFilename, n) {
  const allowed = new Set(expectedAssetNames(tarballFilename, n));
  return (assets ?? []).filter((asset) => !allowed.has(asset?.name)).length;
}

async function verifyPublishedRelease({ api, release, eligibility, tarballFilename, expectedNotesBlock, legacyVerifyOnly = false, env = process.env, scratch, androidRun, draft = false }) {
  const branchMode = isBranchEligibility(eligibility);
  if (branchMode && (legacyVerifyOnly || typeof expectedNotesBlock !== "string" || expectedNotesBlock === "")) {
    throw new ReleaseError("release branch verification requires the six-asset contract and the exact collapsed notes; failing closed");
  }
  const problems = [];
  if (release.draft !== draft) problems.push(draft ? "release is not a draft" : "release is not published");
  if (release.prerelease !== true) problems.push("release is not marked prerelease");
  if (release.tag_name !== eligibility.tag) problems.push("tag name mismatch");
  // A published release-branch bN is certified only as the same verified
  // immutable record the next preflight accepts as its previous release:
  // immutable, prerelease (checked above), a recorded publication time, and a
  // target_commitish that is exactly the fold commit. Drafts are never
  // immutable and keep their separate draft checks; legacy verification is
  // unchanged.
  if (branchMode && !draft) {
    if (release.immutable !== true) problems.push("published release is not immutable");
    if (typeof release.published_at !== "string" || release.published_at.length === 0) problems.push("published release has no publication time");
    if (release.target_commitish !== eligibility.target) problems.push("published release target_commitish is not exactly the fold commit");
  }
  const body = typeof release.body === "string" ? release.body : "";
  if (!body.includes(identityMarker(eligibility))) problems.push("release body does not carry the release identity marker");
  if (expectedNotesBlock !== undefined && expectedNotesBlock !== null) {
    const openCount = (body.match(/<details>/g) ?? []).length;
    const closeCount = (body.match(/<\/details>/g) ?? []).length;
    if (openCount !== 1 || closeCount !== 1) {
      problems.push(`expected exactly one collapsed changes block in the published body, found ${openCount} opening / ${closeCount} closing details tag(s)`);
    }
    if (!body.includes(expectedNotesBlock)) {
      problems.push("published release notes do not match the exact source changelog for this build");
    }
  }
  const assets = release.assets ?? [];
  const names = new Set(assets.map((asset) => asset.name));
  for (const expected of expectedAssetNames(tarballFilename, legacyVerifyOnly ? undefined : eligibility.n)) {
    const matches = assets.filter((asset) => asset.name === expected);
    if (!names.has(expected)) problems.push(`published asset missing: ${expected}`);
    if (matches.length > 1) problems.push(`duplicate asset: ${expected}`);
  }
  // Release-branch releases carry exactly the six-asset contract: any other
  // asset would be published (or certified) without ever being verified.
  if (branchMode) {
    const unexpected = unexpectedBranchAssets(assets, tarballFilename, eligibility.n);
    if (unexpected > 0) problems.push(`${unexpected} unexpected asset(s) outside the six-asset contract`);
  }
  if (problems.length > 0) {
    throw new ReleaseError(`published release verification failed:\n  - ${problems.join("\n  - ")}`);
  }

  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const provenanceAsset = await downloadAndHash(api, byName.get("provenance.json"));
  const provenance = JSON.parse(provenanceAsset.buffer.toString("utf8"));
  const source = provenance?.source ?? {};
  const identityProblems = [];
  if (branchMode) {
    identityProblems.push(...branchProvenanceProblems({ provenance, eligibility, expectedNotesBlock }));
  } else {
    if (provenance?.schema !== PROVENANCE_SCHEMA) identityProblems.push("provenance schema mismatch");
    if (source.repository !== REPOSITORY) identityProblems.push("provenance repository mismatch");
    if (source.sha !== eligibility.target) identityProblems.push("provenance source SHA mismatch");
    if (source.baseline !== eligibility.baseline) identityProblems.push("provenance baseline mismatch");
    if (source.firstParentDistance !== eligibility.n) identityProblems.push("provenance first-parent distance mismatch");
    if (provenance?.package?.version !== eligibility.version) identityProblems.push("provenance package version mismatch");
    if (provenance?.release?.tag !== eligibility.tag) identityProblems.push("provenance tag mismatch");
  }
  if (identityProblems.length > 0) {
    throw new ReleaseError(`published provenance identity verification failed:\n  - ${identityProblems.join("\n  - ")}`);
  }

  const sumsAsset = await downloadAndHash(api, byName.get("SHA256SUMS"));
  const sums = parseSha256Sums(sumsAsset.buffer.toString("utf8"));
  const tarballAsset = await downloadAndHash(api, byName.get(tarballFilename));
  const tarballSha = sha256Buffer(tarballAsset.buffer);
  const manifestSha = sums.get(tarballFilename);
  const provenanceArtifact = provenance?.artifacts?.[tarballFilename];
  if (!manifestSha) throw new ReleaseError("published SHA256SUMS does not cover the tarball");
  if (manifestSha !== tarballSha) throw new ReleaseError("published tarball digest does not match published SHA256SUMS");
  if (provenanceArtifact?.sha256 !== tarballSha) {
    throw new ReleaseError("published tarball digest does not match published provenance");
  }
  if (provenanceArtifact?.size !== tarballAsset.buffer.length) {
    throw new ReleaseError("published tarball size does not match published provenance");
  }
  // Policy-adopted builds additionally bind the body to the asset: the
  // authoritative manifest OUTSIDE the notes region must equal the published
  // provenance asset, so a body edited after publication cannot be certified
  // on retry (notes examples are not manifests and cannot stand in for it).
  if (expectedNotesBlock !== undefined && expectedNotesBlock !== null) {
    const embedded = parseProvenanceFromBody(bodyWithoutNotes(body));
    if (embedded === null) {
      throw new ReleaseError("published release body does not carry a parseable provenance fence outside the notes block");
    }
    if (JSON.stringify(embedded) !== JSON.stringify(provenance)) {
      throw new ReleaseError("provenance embedded in the published release body differs from the published provenance asset");
    }
  }
  // Release-branch bodies are certified only as the exact complete body the
  // builder renders from the verified provenance and notes — the same
  // comparison published-fold verification makes for the next preflight. A
  // body that merely contains the expected block (for example hidden in a
  // comment beside different visible text) is never certified. Legacy
  // verification keeps its containment checks.
  if (branchMode) {
    let expectedBody = null;
    try {
      expectedBody = branchReleaseBody(eligibility, provenance, expectedNotesBlock);
    } catch {
      expectedBody = null;
    }
    if (body !== expectedBody) {
      throw new ReleaseError("release branch body is not exactly the body rendered from the verified provenance and notes; failing closed");
    }
  }
  if (!legacyVerifyOnly) {
    for (const downloaded of [provenanceAsset, sumsAsset, tarballAsset]) {
      if (downloaded.asset.size !== downloaded.size) throw new ReleaseError(`asset ${downloaded.asset.name} downloaded size mismatch`);
    }
    const buffers = {};
    for (const name of android.names(eligibility.n)) {
      const downloaded = await downloadAndHash(api, byName.get(name));
      if (downloaded.asset.size !== downloaded.size) throw new ReleaseError(`Android asset size mismatch: ${name}`);
      buffers[name] = downloaded.buffer;
    }
    const temporary = scratch ?? fs.mkdtempSync(path.join(os.tmpdir(), "release-apk-"));
    try {
      android.verifyAssets({ buffers, eligibility, scratch: temporary, env, run: androidRun });
    } finally {
      if (!scratch) fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
  return { verified: true, tarballSha256: tarballSha };
}

// ---------------------------------------------------------------------------
// Artifact build (staging, packing, verification, provenance)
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

// Derive the full asset set from the exact validated source checkout inside
// scratch. The live dist is never touched and no version bump is committed.
async function buildReleaseArtifacts({ eligibility, projectRoot, scratch }) {
  const version = eligibility.version;
  const tarballFilename = tarballFilenameFor(version);
  const stage = stagePackage({ projectRoot, stageRoot: scratch, version, exactCheckout: isBranchEligibility(eligibility) });
  const tarballPath = packStage({ stage, packDestination: scratch });
  const tarballBuffer = fs.readFileSync(tarballPath);
  if (path.basename(tarballPath) !== tarballFilename) {
    throw new ReleaseError(`npm pack produced ${path.basename(tarballPath)} but ${tarballFilename} was expected`);
  }
  const { entries } = verifyTarball({ tarballPath, extractDir: path.join(scratch, "extract") });
  // Install-identity gate on the ACTUAL generated artifact, before any draft
  // can be synced or published: exact name/version, loadable compiled entry
  // point, bins, and shipped docs. A failure here throws before this function
  // returns any asset, so publication fails closed. The already-published
  // verify-only path never reaches this build.
  packagingModule.verifyInstalledTarball({
    tarballPath,
    scratchRoot: scratch,
    projectRoot,
    packageName: PACKAGE_NAME,
    version,
  });
  const tarballSha256 = sha256Buffer(tarballBuffer);
  const provenance = releaseProvenanceFor({ eligibility, tarballFilename, tarballSha256, tarballSize: tarballBuffer.length });
  const sumsText = buildSha256Sums([{ sha256: tarballSha256, filename: tarballFilename }]);
  const provenanceBuffer = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  return {
    assets: [
      {
        filename: tarballFilename,
        buffer: tarballBuffer,
        sha256: tarballSha256,
        size: tarballBuffer.length,
      },
      {
        filename: "SHA256SUMS",
        buffer: Buffer.from(sumsText, "utf8"),
        sha256: sha256Buffer(Buffer.from(sumsText, "utf8")),
        size: Buffer.byteLength(sumsText, "utf8"),
      },
      {
        filename: "provenance.json",
        buffer: provenanceBuffer,
        sha256: sha256Buffer(provenanceBuffer),
        size: provenanceBuffer.length,
      },
    ],
    provenance,
    tarballFilename,
    tarballEntryCount: entries.length,
  };
}

// ---------------------------------------------------------------------------
// Per-build release notes (exact source changelog)
// ---------------------------------------------------------------------------

const CHANGELOG_RELATIVE_PATH = "CHANGELOG.md";

function readTargetChangelog({ projectRoot }) {
  const changelogPath = path.join(projectRoot, CHANGELOG_RELATIVE_PATH);
  if (!fs.existsSync(changelogPath)) {
    throw new ReleaseError(`source checkout is missing ${CHANGELOG_RELATIVE_PATH}; cannot derive or verify per-build release notes; failing closed`);
  }
  try {
    return fs.readFileSync(changelogPath, "utf8");
  } catch (error) {
    throw new ReleaseError(`unable to read ${CHANGELOG_RELATIVE_PATH}: ${String((error && error.message) || error).slice(0, 300)}`);
  }
}

// Policy-adoption boundary, derived from the immutable source anchor rather
// than from section presence: a target is adopted when it is a STRICT
// first-parent descendant of the anchor (the main commit at adoption time). A
// section-presence scan would let the first adopted build omit its own notes
// and be reclassified as legacy; an anchor cannot. The anchor itself and its
// ancestors are pre-adoption builds and stay legacy. A target whose line
// neither contains nor precedes the anchor (a rewritten or divergent history)
// fails closed instead of guessing.
function changelogPolicyAdopted({ repoRoot, target, policyAnchor }) {
  if (!HEX40.test(policyAnchor ?? "")) {
    throw new ReleaseError(`policy adoption anchor must be a 40-hex commit SHA, got ${JSON.stringify(policyAnchor ?? null)}`);
  }
  const chain = git(["rev-list", "--first-parent", target], { repoRoot }).split("\n");
  const anchorIndex = chain.indexOf(policyAnchor);
  if (anchorIndex > 0) return true; // strict first-parent descendant: adopted
  if (anchorIndex === 0) return false; // the target IS the last legacy build
  let anchorChain;
  try {
    anchorChain = git(["rev-list", "--first-parent", policyAnchor], { repoRoot }).split("\n");
  } catch (error) {
    throw new ReleaseError(`cannot resolve the policy adoption anchor ${policyAnchor}: ${String((error && error.message) || error).slice(0, 300)}`);
  }
  if (anchorChain.includes(target)) return false; // pre-adoption ancestor of the anchor
  throw new ReleaseError(
    `cannot determine changelog policy adoption: target ${target} neither contains nor precedes the adoption anchor ${policyAnchor}; failing closed`,
  );
}

// Derive the exact collapsible release notes for this target from the changelog
// of the EXACT source checkout (never a moving branch). Runs before any remote
// write in publishRelease. Returns { notesBlock: string | null }:
//   - topmost numbered section is this build's: new format; the block is
//     derived and required to be well-formed and non-empty;
//   - no numbered sections at all: legacy unless the target is policy-adopted
//     per the immutable source anchor (then a missing section fails closed
//     instead of silently taking the legacy path);
//   - topmost numbered section is any other build: stale or mismatched
//     candidate; fails closed before publication.
function deriveReleaseNotes({ projectRoot, repoRoot, eligibility, policyAnchor }) {
  const text = readTargetChangelog({ projectRoot });
  let parsed;
  try {
    parsed = changelog.parseChangelog(text);
  } catch (error) {
    throw new ReleaseError(`changelog structure rejected: ${String((error && error.message) || error).slice(0, 300)}`);
  }
  const topmost = parsed.numbered.length > 0 ? parsed.numbered[0].n : null;
  if (topmost === null) {
    const adopted = changelogPolicyAdopted({ repoRoot, target: eligibility.target, policyAnchor });
    if (adopted) {
      throw new ReleaseError(
        `no changelog section for build ${changelog.devVersionFor(eligibility.n)} although per-build attribution is already adopted in this target's history; missing notes never publish silently; failing closed`,
      );
    }
    return { notesBlock: null };
  }
  if (topmost !== eligibility.n) {
    throw new ReleaseError(
      `changelog topmost numbered section is ${changelog.buildHeadingFor(topmost)} but this target is build ${changelog.devVersionFor(eligibility.n)}; the candidate number is stale or mismatched — update it against the current base and re-run strict CI; failing closed before any remote write`,
    );
  }
  let derived;
  try {
    derived = changelog.deriveReleaseNotes({ text, n: eligibility.n, tag: eligibility.tag });
  } catch (error) {
    throw new ReleaseError(`release notes derivation failed for ${changelog.devVersionFor(eligibility.n)}: ${String((error && error.message) || error).slice(0, 300)}`);
  }
  return { notesBlock: derived.notesBlock };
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

// Release-branch notes: derived with the shared release-branch renderer
// from the EXACT CHANGELOG.md blob of the fold commit (never the working tree),
// whose digest must equal the one eligibility bound. Notes are mandatory; an
// inline block keeps the existing body policy (trimmed section content,
// `<` escaped), an oversized one links to the exact-commit section, and the
// rendered digest is recorded separately from the fold verifier's canonical
// notes digest.
function deriveBranchReleaseNotes({ repoRoot, eligibility }) {
  const bytes = readCommitChangelog({ repoRoot, target: eligibility.target });
  if (sha256Buffer(bytes) !== eligibility.changelogSha256) {
    throw new ReleaseError("folded changelog bytes changed after eligibility; failing closed");
  }
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new ReleaseError("folded changelog is not valid UTF-8; failing closed");
  }
  let derived;
  try {
    derived = renderBranchReleaseNotes({ text, n: eligibility.n, tag: eligibility.tag, target: eligibility.target,
      provenanceSchema: eligibility.provenanceSchema });
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError(`release notes derivation failed for ${changelog.devVersionFor(eligibility.n)}: ${String((error && error.message) || error).slice(0, 300)}`);
  }
  return derived;
}

// ---------------------------------------------------------------------------
// Transport phase boundary
// ---------------------------------------------------------------------------

// The artifact build and the APK checks are synchronous and block the event
// loop for a long time. A pooled keep-alive connection that the peer closes
// (or that expires) during that window is not marked closed until pending
// socket I/O is processed, so a request sent straight from that continuation
// can be written to the stale socket and fail before the server ever sees it.
// Awaiting one full event-loop turn first lets the pool process the closure
// and open a fresh connection. Two check-phase yields are needed because the
// continuation may already be running in any phase: the first yield only
// leaves the current phase; the second resumes in the next turn's check
// phase, after a complete poll phase has handled pending I/O. This is not a
// timed sleep, retry, deadline, or extra request: a request that genuinely
// fails still fails closed with its original error.
async function awaitTransportPhaseBoundary() {
  // Phase yield 1 — leave the current phase (resumes in a check phase).
  await nextCheckPhase();
  // Phase yield 2 — complete the turn: resumes only after the next poll phase.
  await nextCheckPhase();
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function publishRelease({ env, fetchImpl, projectRoot, scratchRoot, buildArtifacts, baseline, policyAnchor, legacyVerifyOnly = false, inspectOnly = false, androidRun, verifyFold }) {
  const anchor = policyAnchor ?? POLICY_ADOPTION_ANCHOR;
  const contract = legacyVerifyOnly ? "node-only/1" : PRODUCER_CONTRACT;
  const context = assertReleaseEventContext(env);
  const branchMode = isReleaseBranchContext(context);
  if (branchMode && legacyVerifyOnly) {
    throw new ReleaseError("the legacy Node-only verify contract does not apply to a release branch plan; failing closed");
  }
  // The release-branch workflow passes only RELEASE_BRANCH_PLAN; the legacy
  // push plan outcome is never an input there, so its presence fails closed.
  if (branchMode && env.RELEASE_PLAN_OUTCOME !== undefined && env.RELEASE_PLAN_OUTCOME !== "") {
    throw new ReleaseError("RELEASE_PLAN_OUTCOME is not accepted on the release branch path; failing closed");
  }
  let eligibility = branchMode
    ? await resolveBranchEligibility({ env, fetchImpl, repoRoot: projectRoot, verifyFold })
    : await resolveEligibility({ env, fetchImpl, repoRoot: projectRoot, baseline });
  if (eligibility.target !== context.target) {
    throw new ReleaseError("eligibility target drifted from the event context; failing closed");
  }
  if (branchMode && (eligibility.base !== context.base || eligibility.n !== context.n || eligibility.branch !== context.branch)) {
    throw new ReleaseError("release branch eligibility drifted from the plan; failing closed");
  }
  // A new publication (and its read-only retry) is always the current
  // record format; the legacy format is never produced or certified here.
  if (branchMode && eligibility.provenanceSchema !== BRANCH_PROVENANCE_SCHEMA) {
    throw new ReleaseError("release branch eligibility must name the current provenance schema; failing closed");
  }
  // The checkout must literally be the event SHA: never a floating main.
  const head = git(["rev-parse", "HEAD"], { repoRoot: projectRoot });
  if (head !== context.target) {
    throw new ReleaseError(`checkout HEAD ${head} does not match the event SHA ${context.target}`);
  }
  const tarballFilename = tarballFilenameFor(eligibility.version);
  // Per-build notes are derived from the exact source checkout BEFORE any
  // remote write: a stale, missing, duplicate, or empty candidate fails
  // closed here, and the same block is what retries must find published. On
  // the release-branch path this also settles the inline-versus-exact-commit
  // link form against the worst-case complete body budget, so a body that
  // could not be published never reserves a tag.
  let notesBlock;
  if (branchMode) {
    const derived = deriveBranchReleaseNotes({ repoRoot: projectRoot, eligibility });
    notesBlock = derived.notesBlock;
    eligibility = Object.freeze({ ...eligibility, notesBlockSha256: derived.notesBlockSha256 });
  } else {
    ({ notesBlock } = deriveReleaseNotes({ projectRoot, repoRoot: projectRoot, eligibility, policyAnchor: anchor }));
  }
  const api = createApi({ fetchImpl, token: env.GITHUB_TOKEN, repository: REPOSITORY, exactTagRefs: branchMode });

  // Discover before ANY write: even a missing tag on a published retry must
  // fail read-only, never be recreated. Legacy mode can only verify, not produce.
  const existing = await findReleaseByTag({ api, tag: eligibility.tag });
  if (legacyVerifyOnly) {
    // Positive recognition of the original producer's explicit three-asset
    // contract, read from the eligible target's immutable source (not from a
    // release body or a caller assertion). Unknown/new producers never downgrade.
    const producer = git(["show", `${eligibility.target}:scripts/release/publish.cjs`], { repoRoot: projectRoot });
    if (!/function expectedAssetNames\(tarballFilename\)\s*\{\s*return \["SHA256SUMS", "provenance.json", tarballFilename\];\s*\}/.test(producer)) {
      throw new ReleaseError("target producer does not declare the legacy Node-only asset contract");
    }
  }
  if (env.RELEASE_PLAN_OUTCOME === "verify-published" && existing?.draft !== false) {
    throw new ReleaseError("published plan cannot rebuild or mutate a missing/unpublished release");
  }
  if (legacyVerifyOnly && (!existing || existing.draft !== false)) {
    throw new ReleaseError("legacy Node-only contract is verify-only and requires an already-published release");
  }
  if (!legacyVerifyOnly) android.version(eligibility.n);
  if (inspectOnly) {
    if (existing?.draft === false) await assertTagRefMatches({ api, tag: eligibility.tag, target: eligibility.target });
    const inspected = { outcome: existing?.draft === false ? "verify-published" : "build-draft", contract, n: eligibility.n, version: eligibility.version, tag: eligibility.tag, target: eligibility.target };
    if (branchMode) Object.assign(inspected, { base: eligibility.base, branch: eligibility.branch });
    return inspected;
  }
  const verifyOptions = { legacyVerifyOnly, env, scratch: scratchRoot, androidRun };

  if (existing && existing.draft === false) {
    // Immutable boundary: published releases are verified only, never touched.
    await assertTagRefMatches({ api, tag: eligibility.tag, target: eligibility.target });
    const verification = await verifyPublishedRelease({ api, release: existing, eligibility, tarballFilename, expectedNotesBlock: notesBlock, ...verifyOptions });
    // Read-only identity cross-check: the published release must still be
    // bound to a tag ref at the exact source SHA. Failing closed here mutates
    // nothing; it only refuses to certify a compromised identity.
    await assertTagRefMatches({ api, tag: eligibility.tag, target: eligibility.target });
    return {
      outcome: "already-published",
      contract,
      tag: eligibility.tag,
      version: eligibility.version,
      target: eligibility.target,
      releaseUrl: existing.html_url,
      tarballSha256: verification.tarballSha256,
      mode: "published",
    };
  }

  // Release-branch reservations: ownership is proven before the FIRST write.
  // An existing draft must carry this exact fold's ownership marker before
  // its tag may be created or adopted; with no release at all, a pre-existing
  // bare `b<N>` tag — even at the exact fold SHA — is a reservation this run
  // cannot prove it owns, so it fails closed, as does losing a tag-creation
  // race. Only an owned draft (equivalent ownership) adopts an existing tag.
  if (branchMode) {
    if (existing && !isOwnedDraft(existing, eligibility)) {
      throw new ReleaseError(
        `existing draft for tag ${eligibility.tag} is not owned by this builder (identity mismatch); refusing to touch it or its tag`,
      );
    }
    if (existing && unexpectedBranchAssets(existing.assets, tarballFilename, eligibility.n) > 0) {
      throw new ReleaseError("owned draft carries asset(s) outside the six-asset contract; refusing to sync or publish; operator review required; failing closed");
    }
    if (!existing) {
      const orphan = await findOrphanedOwnedDraft({ api, eligibility });
      if (orphan) {
        throw new ReleaseError(
          `an owned draft carrying the exact ${eligibility.tag} identity marker exists (release id ${orphan.id}) but its API tag_name is ${JSON.stringify(orphan.tag_name)} (detached draft identity); refusing to create a duplicate draft; operator recovery required; failing closed`,
        );
      }
      if (await api.getTag(`refs/tags/${eligibility.tag}`)) {
        throw new ReleaseError(
          `tag ${eligibility.tag} already exists without an owned draft for this exact fold; refusing to adopt an unproven reservation; operator recovery required; failing closed`,
        );
      }
    }
  }
  const tag = branchMode && !existing
    ? await createBranchReservationTag({ api, tag: eligibility.tag, target: eligibility.target })
    : await ensureTag({ api, tag: eligibility.tag, target: eligibility.target });
  if (!existing && !branchMode) {
    // No readable release for this tag. Before creating anything, refuse to
    // duplicate an orphaned owned draft: a draft carrying the exact identity
    // marker but detached from its tag (e.g. GitHub `untagged-…` tag_name)
    // must be recovered or removed by an explicit operator action, never
    // papered over with a duplicate draft.
    const orphan = await findOrphanedOwnedDraft({ api, eligibility });
    if (orphan) {
      throw new ReleaseError(
        `an owned draft carrying the exact ${eligibility.tag} identity marker exists (release id ${orphan.id}) but its API tag_name is ${JSON.stringify(orphan.tag_name)} (detached draft identity); refusing to create a duplicate draft; operator recovery required; failing closed`,
      );
    }
  }

  let release;
  let mode;
  if (existing) {
    if (!isOwnedDraft(existing, eligibility)) {
      throw new ReleaseError(
        `existing draft for tag ${eligibility.tag} is not owned by this builder (identity mismatch); refusing to touch it`,
      );
    }
    release = existing;
    mode = "resume-draft";
  } else {
    const resolved = await resolveOrCreateDraftRelease({ api, eligibility, notesBlock });
    release = resolved.release;
    mode = resolved.mode;
    if (mode === "published") {
      // A concurrent run published between our discovery and creation: the
      // immutable boundary applies immediately — verify only. No artifact
      // build, no PATCH, no upload, no delete may touch a published release.
      await assertTagRefMatches({ api, tag: eligibility.tag, target: eligibility.target });
      const verification = await verifyPublishedRelease({ api, release, eligibility, tarballFilename, expectedNotesBlock: notesBlock, ...verifyOptions });
      return {
        outcome: "already-published",
        contract,
        tag: eligibility.tag,
        version: eligibility.version,
        target: eligibility.target,
        releaseUrl: release.html_url,
        tarballSha256: verification.tarballSha256,
        mode: "published",
      };
    }
  }

  const scratch = scratchRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-release-"));
  const ownedScratch = scratchRoot ? false : true;
  try {
    const build = await (buildArtifacts ?? buildReleaseArtifacts)({
      eligibility,
      projectRoot,
      scratch,
    });
    if (branchMode && build?.provenance?.schema !== BRANCH_PROVENANCE_SCHEMA) {
      throw new ReleaseError("release branch artifacts must carry the release branch provenance schema; failing closed before any write");
    }
    // Android assets are built/signed in separate jobs, never here. Missing
    // inputs are fatal; neither injected Node builders nor retries can omit them.
    if (!/^[a-f0-9]{64}$/.test(env.EXPECTED_SIGNED_SHA256 ?? "") || !/^[a-f0-9]{64}$/.test(env.EXPECTED_SIGNED_METADATA_SHA256 ?? "")) {
      throw new ReleaseError("signed Android artifact and metadata digests from the signer job are required");
    }
    const androidAssets = android.loadAssets({ directory: env.ANDROID_RELEASE_DIR, eligibility, env, run: androidRun });
    build.assets.push(...androidAssets);
    // The synchronous artifact and APK work above is done; process pending
    // transport events before the first request that follows it.
    await awaitTransportPhaseBoundary();
    const identityWrite = await api.updateRelease(release.id, {
      // Re-assert the bound tag and source on EVERY draft mutation: a live
      // API probe (issue #13) confirmed that a draft PATCH omitting tag_name
      // detaches the stored tag (the draft is re-stored under a synthetic
      // `untagged-<hash>` tag_name), while an omitted target_commitish
      // preserves its existing value — the default branch applies only on
      // CREATE. Both fields are therefore always sent explicitly here.
      tag_name: eligibility.tag,
      target_commitish: eligibility.target,
      draft: true,
      prerelease: true,
      body: releaseBody(eligibility, build.provenance, notesBlock),
    }, RELEASE_TRANSPORT_OPERATIONS.updateDraftIdentity);
    // Release-branch path: an unacknowledged identity write (403, 5xx, ...)
    // stops the run before any asset mutation; a readable old draft does not
    // prove the write happened. The ownership reread below still applies.
    if (branchMode && identityWrite?.status !== 200) {
      throw new ReleaseError(`draft identity update failed: status ${identityWrite?.status}; failing closed before any asset mutation`);
    }
    const refreshed = await api.getRelease(release.id);
    if (!refreshed) throw new ReleaseError("draft release became unreadable after identity write");
    if (!isOwnedDraft(refreshed, eligibility)) {
      throw new ReleaseError("draft release lost its owned identity before publication; failing closed");
    }
    if (branchMode && unexpectedBranchAssets(refreshed.assets, build.tarballFilename, eligibility.n) > 0) {
      throw new ReleaseError("owned draft carries asset(s) outside the six-asset contract; refusing to sync or publish; operator review required; failing closed");
    }
    const sync = await syncDraftAssets({ api, release: refreshed, assets: build.assets });
    // Download and verify the entire six-asset contract while still a draft.
    // This includes the actual APK signature, identity, digest, and size.
    const completeDraft = await api.getRelease(release.id);
    if (!isOwnedDraft(completeDraft, eligibility)) throw new ReleaseError("draft identity changed during asset sync");
    await verifyPublishedRelease({ api, release: completeDraft, eligibility, tarballFilename, expectedNotesBlock: notesBlock, ...verifyOptions, scratch, draft: true });
    // Release-branch path: the remote release branch must still be exactly
    // the fold commit before publication (read-only lookup). It runs BEFORE
    // the tag check so no other request separates the tag check from the
    // publish PATCH: GitHub binds a release to an existing tag, not to
    // target_commitish, so a tag moved during this lookup is caught while the
    // release is still a draft.
    if (branchMode) await assertRemoteReleaseBranch({ api, branch: eligibility.branch, target: eligibility.target });
    // Publication boundary: re-verify the tag ref still points at the exact
    // target immediately before the publish PATCH, and re-assert the bound
    // tag/source in the publish payload itself. Keep this as the last read.
    await assertTagRefMatches({ api, tag: eligibility.tag, target: eligibility.target });
    await api.updateRelease(release.id, {
      tag_name: eligibility.tag,
      target_commitish: eligibility.target,
      draft: false,
      prerelease: true,
      make_latest: "false",
      body: releaseBody(eligibility, build.provenance, notesBlock),
    }, RELEASE_TRANSPORT_OPERATIONS.publishRelease);
    const published = await api.getRelease(release.id);
    if (!published) throw new ReleaseError("release became unreadable after publication");
    await assertTagRefMatches({ api, tag: eligibility.tag, target: eligibility.target });
    const verification = await verifyPublishedRelease({
      api,
      release: published,
      eligibility,
      tarballFilename: build.tarballFilename,
      expectedNotesBlock: notesBlock,
      ...verifyOptions,
      scratch,
    });
    return {
      outcome: "published",
      contract,
      tag: eligibility.tag,
      version: eligibility.version,
      target: eligibility.target,
      releaseUrl: published.html_url,
      tarballSha256: verification.tarballSha256,
      tarballEntries: build.tarballEntryCount,
      mode,
      tagCreated: tag.created,
      assets: sync,
    };
  } finally {
    if (ownedScratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

module.exports = {
  BRANCH_MARKER_SCHEMA,
  MAX_BRANCH_RELEASE_BODY_BYTES,
  PRODUCER_CONTRACT,
  branchProvenanceProblems,
  branchReleaseBody,
  deriveBranchReleaseNotes,
  renderBranchReleaseNotes,
  worstCaseBranchBodyBytes,
  releaseProvenanceFor,
  assertTagRefMatches,
  awaitTransportPhaseBoundary,
  bodyWithoutNotes,
  changelogPolicyAdopted,
  deriveReleaseNotes,
  ensureTag,
  expectedAssetNames,
  findOrphanedOwnedDraft,
  findReleaseByTag,
  identityMarker,
  isOwnedDraft,
  parseProvenanceFromBody,
  publishRelease,
  releaseBody,
  resolveOrCreateDraftRelease,
  syncDraftAssets,
  tarballFilenameFor,
  verifyPublishedRelease,
  buildReleaseArtifacts,
};

// Re-exported for the CLI entry point and tests.
module.exports.summarizeGITHUBOutput = summarizeGITHUBOutput;

// Static headline for a fetch or response-body failure. Node reports every
// failed fetch with the single message `fetch failed`, and the message of an
// attributed rejection is whatever the transport (or, in a test, an injected
// stub) put there — so for these failures the CLI prints this fixed line and
// never the error's own text.
const TRANSPORT_FAILURE_HEADLINE = "release failed closed: fetch failed";

if (require.main === module) {
  publishRelease({
    env: process.env,
    fetchImpl: globalThis.fetch,
    projectRoot: process.cwd(),
    inspectOnly: process.argv.includes("--inspect"),
    legacyVerifyOnly: process.argv.includes("--verify-legacy-node-only"),
  })
    .then((summary) => {
      const output = process.env.GITHUB_OUTPUT;
      if (output) {
        fs.appendFileSync(output, `tag=${summary.tag}\nversion=${summary.version ?? ""}\ntarget=${summary.target}\noutcome=${summary.outcome}\nn=${summary.n ?? ""}\ncontract=${summary.contract ?? PRODUCER_CONTRACT}\n${summary.base ? `base=${summary.base}\nbranch=${summary.branch}\n` : ""}`);
      }
      process.stdout.write(`release ${summary.outcome}: ${summary.tag} (${summary.version}) from ${summary.target}\n`);
    })
    .catch((error) => {
      // An attributed transport or response-body failure prints the static
      // headline plus at most one bounded diagnostics line built only from
      // closed literals (operation, boundary, allowlisted underlying code) — no
      // message, stack, URL, query, header, body, path, environment value, raw
      // error text, or bare rejection value that is not even an Error object.
      // Every failure that never crossed a fetch boundary keeps its existing
      // reporting.
      const diagnostics = describeReleaseTransport(error);
      if (diagnostics) {
        process.stderr.write(`${TRANSPORT_FAILURE_HEADLINE}\n${diagnostics}\n`);
      } else {
        process.stderr.write(`release failed closed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      process.exit(1);
    });
}
