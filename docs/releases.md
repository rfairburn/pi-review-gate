# Releases

This page describes the numbered prerelease builder: what triggers it, how a
release branch folds pending changelog fragments, what it publishes, the
changelog backport every release needs, the trust boundaries it enforces, and
how to recover when it fails. The builder is a single workflow
([`.github/workflows/release.yml`](https://github.com/rfairburn/pi-review-gate/blob/main/.github/workflows/release.yml))
with two triggers: a daily schedule and a manual `workflow_dispatch` on `main`.
Merging a pull request no longer publishes anything.

## Triggers and cadence

- **Schedule:** daily at 03:17 UTC. GitHub schedules are best effort: a run
  can start late or, under load, be skipped. A skipped run loses nothing,
  because unreleased fragments stay on `main` until a later run folds them.
- **Manual dispatch:** `workflow_dispatch`, run from `main` only. Both
  workflow-level conditions and the preflight script refuse other refs, forks,
  and other events.
- **Serialized:** every run joins one `numbered-release` concurrency group, so
  at most one release runs at a time. Later runs queue; nothing is cancelled.
- **Frozen source:** each run releases the exact `main` commit of its own event
  (`github.sha`), never a floating `main`. Commits merged after the event wait
  for a later run.
- **No changes, no number:** if `main` has no pending changelog fragments, the
  run ends after preflight with "No pending changelog fragments; not reserving
  a build number". It creates no branch, tag, or release.

Pull request merges keep landing while a release runs, and the next run starts
from the latest `main`. The changelog backport gate below holds back only the
**next release**, not ordinary merges: that is partial backpressure.

## Activation and the legacy cutoff

The release controller ships inactive. Merging it chooses no cutover, changes
no rulesets or repository settings, and hardcodes no legacy release. While the
public repository Actions variable `NUMBERED_RELEASE_LEGACY_TAG` is unset,
every run stops after its read-only context check and prints "Numbered releases
are not activated: no approved legacy cutoff has been configured."

The operator activates the controller separately, after reconciling the old
per-merge model:

1. Settle the old per-merge publishers. A re-run of an old `main` CI run still
   executes that run's original per-merge producer and can publish a legacy
   release, so make sure no such run is pending or about to be re-run.
2. Settle open pull requests that still edit a numbered `CHANGELOG.md` section
   instead of adding a fragment.
3. Make sure no notes are left unshipped: `CHANGELOG.md` on `main` must be
   byte-identical to the `CHANGELOG.md` of the final published legacy release.
4. Choose, with user approval, the final verified legacy release `bN`. It must
   be a published, immutable prerelease whose lightweight tag points at a
   commit on `main`'s first-parent history, and `N` must equal that commit's
   legacy first-parent number. GitHub immutable releases must therefore
   already be in effect for the repository: each new release is certified
   only when GitHub reports it immutable, with a publication time and its
   exact folded commit as the recorded target, the same check preflight
   applies to the previous release.
5. Set `NUMBERED_RELEASE_LEGACY_TAG` to exactly that tag (`bN`).

Until the first new release, preflight treats that tag as the pending legacy
anchor. The anchor must still be the newest published numbered release, and
`main`'s `CHANGELOG.md` must stay unchanged from the anchor's, so historical
changelog content is never rewritten before the first fold. A legacy
publication newer than the cutoff, or any changelog difference, blocks
preflight until the operator reconciles it.

**Rollback:** unset `NUMBERED_RELEASE_LEGACY_TAG` to disable new scheduled runs
and fresh dispatches. GitHub reads repository Actions variables when a run is
queued. A run already queued or in progress may still publish, even if
preflight has not started. To stop publication now, cancel those runs, wait
for them to settle, and reconcile any branch, tag, draft, or release they left.
Published releases and tags are immutable and are never deleted, retargeted,
or reused. There is no automatic fallback to per-merge publication: going
back would need its own reviewed change.

## Naming scheme

- **Number `N`:** each release takes one more than the highest number already
  used, counting the approved legacy cutoff, every numbered release (draft or
  published), and every `b<N>` tag. A tag, once created, is an immutable
  reservation: its number is never reused, even when the tag is orphaned by a
  lost response or a failed draft. Unpublished drafts and orphaned tags never
  consume fragments from `main`. Legacy releases keep their original numbers,
  which are first-parent distances from the immutable baseline commit
  `f7c174f1c12c81447bce2ab1aa39fb5faf4331ec` (see
  [Legacy per-merge releases](#legacy-per-merge-releases)). Preflight and the
  publisher read the full release list under one shared bound of 20 pages of
  100 releases; a list still full at that bound may be truncated, so both
  fail closed rather than trust only its first pages.
- **Tag** `b<N>` points directly at the exact folded release commit. That
  commit lives on its release branch, one commit above the frozen `main`
  commit; it is never on `main` itself.
- **Release branch** `release/b<N>-<run ID>-<run attempt>` is created
  create-only: an existing branch is never overwritten or reused.
- **Package version** `0.1.0-dev.<N>` is written only into the staged package
  metadata; no version bump is ever committed and the live `dist` is never
  touched.
- **Android** uses that same `N` as `versionCode` (bounded to `1..2100000000`;
  preflight refuses a larger `N`), `versionName` `0.1.0+N`, and asset
  `pi-review-gate-bN.apk`. The application ID and namespace stay
  `io.github.rfairburn.pireviewgate`, minimum SDK 33, target/compile SDK 37.
  CI release tasks require explicit `-PreleaseNumber=N`; missing, noncanonical,
  or out-of-range values fail. Ordinary debug defaults remain `1` / `0.1.0`.

## Preflight

The read-only preflight job (`contents: read`, `actions: read`) runs on the
exact event commit of `main` with full history and fails closed before
anything is created. In order, it:

1. Confirms the context: this repository, `refs/heads/main`, a `schedule` or
   `workflow_dispatch` event from `release.yml` on `main`, and a checked-out
   `HEAD` equal to the event SHA, which must lie on `main`'s first-parent
   history.
2. Stops as inactive when `NUMBERED_RELEASE_LEGACY_TAG` is unset (see
   [Activation and the legacy cutoff](#activation-and-the-legacy-cutoff)).
3. Reconciles publication. The newest published numbered release must be an
   immutable, non-draft prerelease whose lightweight tag and recorded target
   agree. If it is the legacy anchor, the anchor checks above apply. Otherwise
   it must be a release-branch release whose parent is on the frozen `main`
   history, and its changelog backport must already have landed on that
   frozen `main` (see [Changelog backport](#changelog-backport)). A missing,
   still-open, or closed-unmerged backport blocks the run with:

   ```text
   Blocked before CI: published bN (RELEASE_SHA) has no validated changelog backport on frozen main MAIN_SHA. Merge its backport first.
   ```

   The message names the prior tag and its exact commit, so the operator can
   build the backport from git objects even after workflow artifacts expire.
4. Folds pending fragments deterministically (see
   [Release branch and verification](#release-branch-and-verification)). No
   fragments means the no-change outcome: no number is allocated.
5. Waits, for a bounded time, for the one `main` push CI run of the exact
   frozen SHA. That run must have succeeded with all nine verification jobs
   from its latest attempt, and it must be unchanged when re-read. Without a
   completed CI run inside the wait, the run fails and a fresh dispatch is
   needed.

Only then does preflight emit a plan binding the frozen base, the folded
target, `N`, the branch name, the run ID and attempt, the digest of the folded
notes, and the verified `main` CI run. Preflight never creates a tag; the
publisher alone reserves `b<N>` by creating it.

## Release branch and verification

- **Fold:** the release commit is the frozen `main` commit plus one
  deterministic commit. That commit moves every pending `changes/<name>.md`
  fragment into a new `## [0.1.0-dev.N]` section of `CHANGELOG.md` and removes
  those fragment files. Folding the same base and number always produces the
  same commit, and the branch job re-folds and refuses any difference from the
  plan.
- **Branch push:** the only job allowed to write branches (`contents: write`)
  pushes the folded commit to its new release branch, create-only, without
  following tags. The token stays out of URLs, arguments, persistent
  credential helpers, and logs.
- **Independent verification:** the release workflow then calls the CI
  workflow on the exact folded commit, so all nine verification jobs run again
  from an exact checkout of that commit. They do not reuse PR or `main` results.
  Every later job checks out that same commit and asserts `HEAD` before doing
  anything.
- **Verification evidence gate:** a read-only job then confirms that all nine
  verification jobs of the **current** release run attempt completed
  successfully for the exact folded commit. The Android build, signing, and
  publication run only after that gate passes, so results from another attempt
  or a skipped job never count.
- **Least privilege:** jobs get only the `GITHUB_TOKEN` scopes they need:
  an isolated inventory job needs Contents write to see draft releases, even
  though it only makes bounded GET requests and runs no checked-out code.
  The inventory passes only public tags and the highest numbered draft; it
  does not pass other unpublished names into logs. A numbered draft reserves
  its number even if it has no Git tag. Preflight reads contents and Actions
  and rejects missing or stale inventory; only the
  branch and publisher jobs make writes. PR permissions do not change.
  There is no custom PAT, GitHub App, or `workflow_run` privilege chain.
- **Failure preserves fragments:** the fold exists only on the release branch.
  A failed or abandoned release changes nothing on `main`. Its fragments stay
  pending, and the next run folds them again under a new number if the old one
  was reserved.

## Publication model

Publication keeps the existing six-asset semantics. Only the source changes:
the publisher releases the exact folded release commit, and its provenance
declares a producer contract distinct from the per-merge producer's. The
publish job:

1. Creates the lightweight tag `b<N>` first, verifying it points directly at the
   exact folded commit. An existing annotated tag or a tag pointing anywhere
   else fails closed; neither is converted or retargeted (see
   [Annotated tag failures](#annotated-tag-failures)). From this point on the
   number is reserved.
2. Creates a **draft** release carrying an ownership marker that pins the source
   repository, SHA, tag, and version. Because the by-tag release endpoint only
   returns published releases, an interrupted draft is located through the
   authenticated release listing (bounded pagination) instead;
   duplicate-creation races re-read identity from that same source rather than
   blindly retrying.
3. Builds everything inside a scratch staging tree derived from the exact validated
   source: production TypeScript output is compiled into the staging tree, the package
   and lockfile get the dev version, and `npm pack --ignore-scripts` produces the
   tarball. The tarball is extracted and checked against an allowlist derived from
   `package.json` `files`, with secret-shaped file names and private-key content
   rejected.
4. Requires six assets: the unchanged Node tarball, `SHA256SUMS`, and
   `provenance.json`, plus `pi-review-gate-bN.apk`, `ANDROID_SHA256SUMS`, and
   `android-provenance.json`. The Android build/sign chain described below
   completes before the publisher starts. Every asset is downloaded and verified
   while still a draft, including APK signature, certificate, application
   identity, SDK versions, digest, and size. The authoritative release-body JSON
   fence remains **only the Node provenance**; Android metadata is separate.
5. Publishes the draft with `draft: false`, `prerelease: true`,
   `make_latest: "false"`, and re-verifies the published release, which must
   be reported immutable, with a publication time and the exact folded commit
   as its recorded target; otherwise the run fails closed. The body also
   carries that build's collapsed change notes derived from the folded
   changelog (see [Release notes](#release-notes-per-build-changes) below). No
   npm publish step exists and no milestone tags are created.

A draft carrying the matching ownership marker may be completed by uploading
only its missing assets, and mismatched assets of such a verified owned
temporary draft are replaced narrowly. A draft that does not carry the marker
is never touched.

Published releases are immutable: verification checks the published assets
against the published `provenance.json` and `SHA256SUMS` (tarball bytes are only
rebuilt for a draft, because tar packing is not byte-reproducible across runs),
verifies all three Android assets and the actual APK signature without
rebuilding or re-signing them, and checks that the body still carries exactly
the notes derived from the exact source changelog. Any mismatch fails closed;
nothing is replaced or clobbered.

## Android build and isolated signing

All six assets publish together after preflight and the independent verification of
the exact folded commit. A missing secret, invalid certificate, build failure,
environment failure, or signature failure blocks the **whole** publication. There is
no Node-only fallback, late APK attachment, per-release manual approval, Play
pipeline, auto-updater, or installation step.

The Android jobs run only for a plan from the current run attempt, after the
release branch's verification succeeds:

- A separate read-only job checks out the exact folded release commit, runs the full JVM
  core tests and unsigned release build, and inspects package/version/SDK
  identity and absence of signatures/debuggability. Gradle 9.6.1 retains its
  wrapper checksum; AGP 9.3.1, Kotlin 2.4.21, Temurin JDK 21.0.13.1+2,
  command-line tools 22.0 (checksum-pinned official archive), and SDK Build
  Tools 37.0.0 are pinned. Provisioning names each vendor's exact package
  string: that JDK is requested as `21.0.13+100000002.0.LTS` (the semver
  Adoptium publishes for the same `jdk-21.0.13.1+2` release, recorded in
  provenance under the canonical `21.0.13.1+2` label), and the platform
  package is `platforms;android-37.0` for the numeric compile/target SDK 37.
  No signing secret is available.
- Only the unsigned APK and public metadata cross to the protected `android-release`
  environment, by same-run immutable artifact ID and digest, not name or latest success.
  Metadata binds repository, the exact release source, run ID/attempt, input
  digest/size, version, and toolchain. The signer repeats the repository, exact-source,
  and checkout-`HEAD` checks.
- The signer runs no Gradle, npm, application code, dependencies, or artifact
  scripts. SDK/JDK provisioning finishes before the single secret-bearing helper
  step. The dependency-free helper decodes the user-managed PKCS12 into a
  mode-0700 temporary directory (key mode 0600), aligns first, then signs with
  APK v2 and v3; v4 is disabled for the standalone APK. Passwords enter
  `apksigner` through environment input, not literal arguments. Tool diagnostics
  and secret aliases are not logged. If the sign step fails, its public output
  stays the generic redacted line plus one annotation whose text is a single
  code from a closed fixed allowlist: the failed configuration gate, identity or
  digest binding, verification check, or align/sign/verify stage the helper can
  attribute, and one generic code otherwise. Exception text, tool output,
  arguments, and secret values remain redacted, and the annotation adds no
  check, retry, or fallback — it is an operator pointer, not a claim that every
  tool or credential cause is identifiable. Key material is removed in
  `finally`; ephemeral runners are the cancellation backstop. No key or
  temporary signing directory is cached or uploaded.
- Only the verified APK, Android checksum, and Android provenance leave the
  signer. The publisher checks artifact identity and verifies them again, then
  downloads and verifies **all six** draft assets before publishing. Android
  provenance records the exact source SHA/tag/N, application/version/SDK
  identity, unsigned input digest/size, signed output digest/size, public
  certificate digest, and toolchain versions. It contains no alias, password,
  key material, or private path.

Android is mandatory for the release-branch producer, including published
verification. Its provenance declares a producer contract distinct from the legacy
per-merge contracts, so a release-branch release can never be accepted or verified
as a per-merge one, and a missing APK or an edited release body never downgrades it.
Legacy contracts keep their read-only verification (see
[Legacy per-merge releases](#legacy-per-merge-releases)).

Artifacts are bound to one run attempt. Partial re-runs cannot reuse them; see
[Manual recovery](#manual-recovery). No per-release approval is needed once the
one-time environment setup below is complete.

### Signing environment and key setup

Complete this setup **before activating releases**. Referencing an
absent GitHub environment may create an unprotected one: create and configure
`android-release` in repository Settings → Environments separately from the
release workflow, and restrict its deployment branches to **main only**. Keep it
automatic: do not configure required reviewers or a wait timer. The workflow
does not generate signing keys.

Generate and retain the signing key locally in a private directory **outside the
repository**, not in CI or chat. Disable shell tracing and restrict newly created files
to owner-only permissions before generating the key or its base64 copy. Use the JDK's
interactive password prompts (no password flags or shell history containing passwords):

```sh
set +x
umask 077
keytool -genkeypair -alias release -keystore android-release.p12 -storetype PKCS12 -keyalg RSA -keysize 4096 -validity 10000
keytool -list -v -keystore android-release.p12 -storetype PKCS12
base64 < android-release.p12 > android-release.p12.base64
```

Use the same strong password for the store and entry. Back up the PKCS12 file
and its password in **1Password**. Restore a copy to a separate private
directory and verify it with interactive `keytool -list -v` before relying on
the backup; compare its public SHA-256 certificate fingerprint to the original.
Keep the key, password, base64, and vault contents out of chat, source control,
automation logs, and build artifacts. Base64 is **not encryption**. Delete
disposable plaintext/base64/restore copies after upload and backup verification,
retaining the protected backup and intended private original.

Upload these environment secrets through GitHub's UI:

- `ANDROID_SIGNING_KEYSTORE_BASE64`: the PKCS12 base64 as one line (remove wrapping).
- `ANDROID_SIGNING_PASSWORD`: the shared store/entry password.
- `ANDROID_SIGNING_ALIAS`: `release` for the command above.

Only the protected `android-release` signing job references these three
environment secrets, and only in its signing step. No other job receives them,
and broad `secrets: inherit` is never used. A secret's presence does **not**
prove its value is non-empty or valid: the signer's value and cryptographic
checks still decide, and actual credential validity and signing success still
require verification.

Set the public repository Actions variable `ANDROID_SIGNING_CERT_SHA256` to the
certificate's 64 hexadecimal SHA-256 digits; colon-separated fingerprints and
case are normalized by the verifier. This is a **certificate** digest, not the
PKCS12 file digest. Missing/invalid configuration fails closed. No debug key,
new key, global keystore, or client Android Keystore identity is used as a
fallback.

The normal `apksigner verify` run must verify v3; an independent SDK 24–27 run
must verify v2. Each requires exactly one APK certificate record with the pinned
Build Tools 37.0.0 label (`V3.0 Signer:` and `V2 Signer:`, respectively) and the
configured normalized digest. Records are counted before digest validation:
extra, malformed, unknown, rotation and hybrid signer records fail closed. The
separate source stamp identity is not an APK signer and remains ignored. A Build
Tools change requires re-deriving this pinned format; there is no fallback
parser.

Keep this same signing key for normal app updates: with the unchanged application ID,
Android can update the installation without intentionally resetting app data, mTLS
identity, or pins. This pipeline does not implement reset/re-enrollment or claim a
physical-device update-continuity test. A future optional Play setup may import the same
app signing key and use a separate upload key; no Play publication is configured now.

## Release notes (per-build changes)

Every release body carries that build's human-readable changes in a
collapsed-by-default block:

```html
<details>
<summary>Changes in bN</summary>

...the exact content of the build's changelog section...

</details>
```

- **Source of truth:** the notes are derived deterministically from the
  `## [0.1.0-dev.N]` section of the `CHANGELOG.md` in the exact folded release
  commit, which the fold built from the pending fragments. They never come from
  a moving branch, are never maintained separately, and are never duplicated
  across releases. The staged tarball carries that same changelog, so the
  release commit, the shipped package, and the release body agree by
  construction.
- **Fragments, not candidate numbers:** pull requests no longer predict a build
  number or edit a numbered section. Each adds one new `changes/<issue>-<description>.md`
  fragment (see [CONTRIBUTING.md](../CONTRIBUTING.md#documentation-and-changelog)),
  and only the release fold assigns fragments to a build.
- **Required notes:** every release-branch release requires its exact notes.
  Removing or editing them in a published body fails verification: the
  expected block is re-derived from the exact source and any omission,
  mismatch, or duplication fails closed. Which legacy releases required notes
  is still decided by the legacy policy-adoption anchor (see
  [Legacy per-merge releases](#legacy-per-merge-releases)).
- **Body integrity:** the notes sit between the identity/provenance lines and
  the provenance fence. Contributor content is escaped so it can never terminate
  the details block early, open an HTML comment, or inject markup; a release
  body must carry exactly one details block, and the manifest embedded in the
  body must equal the published `provenance.json` asset.

**Oversized notes (release-branch builds only).** GitHub rejects release
bodies longer than 125,000 characters. A release-branch body therefore has a
budget of 120,000 UTF-8 bytes. The budget covers the complete body: identity
lines, the escaped notes block, and the provenance fence, sized for the longest
possible run identifiers, tarball checksum, and tarball size. When the complete
escaped notes fit, they appear inline as shown above. When they do not, the
details block instead links to the build's `## [0.1.0-dev.N]` section of
`CHANGELOG.md` at the exact release commit SHA, never a floating `main`. That
section still holds every note in full: the folded changelog, the shipped
package, and the backport are unchanged, and nothing is truncated, split, or
renumbered. Preflight makes this choice and checks the budget before the release
branch is created, and publication repeats it before the tag is reserved. Any
verification of a published release re-derives the same block from the exact
release commit. A link to any other commit, or the full inline notes in place of
a required link, fails closed. Legacy per-merge release bodies keep their
inline notes unchanged.

## Changelog backport

The fold exists only on the release branch. After `bN` publishes, `main` still
holds the fragments the fold consumed and lacks the new section. A changelog
backport pull request brings `main` up to date. Until it merges, preflight
blocks the next release (a missing, open, or closed-unmerged backport all
block), while ordinary merges continue.

The backport is generated and checked by trusted code from `main`, never by
code from the pull request. `RELEASE_SHA` is the commit `bN` points at, and
`MAIN_SHA` is the current `main` commit the backport starts from. Every input
comes from git objects (the tag, its parent, and `main`), not from workflow
artifacts, so the procedure still works after artifacts expire. The
preflight error message names both the tag and `RELEASE_SHA`.

1. Fetch `main` and tags. In a clean checkout of `main` at `MAIN_SHA`, create
   the backport branch following the usual issue-first branch convention.
   Optionally review the fold itself with `git diff RELEASE_SHA^1 RELEASE_SHA`.
2. Generate the patch with `main`'s code and apply it on that clean branch,
   either by redirecting the output to a file and applying it, or through a
   pipe:

   ```sh
   node scripts/release/fragments.cjs backport-patch N RELEASE_SHA MAIN_SHA | git apply --index
   ```

   The patch adds the `## [0.1.0-dev.N]` section exactly as released and
   removes exactly the fragment files that release consumed. Fragments added
   to `main` after the release's base stay untouched.
3. Commit, push, and open the backport pull request. It adds no fragment of
   its own.
4. Fetch the pull request head, then, from a checkout of trusted `main`'s code
   (not the pull request head), validate it:

   ```sh
   GITHUB_TOKEN="$(gh auth token --hostname github.com)" \
     node scripts/release/fragments.cjs verify-backport N RELEASE_SHA MAIN_SHA PR_HEAD
   ```

`verify-backport` compares the entire Git tree and makes read-only GitHub
queries. It requires current `main`, exactly one open PR at `PR_HEAD`, a
maintainer author on a same-repository branch, and a published immutable `bN`
whose tag, provenance asset, and notes match the release fold. The token is
scoped to that command; do not paste it into the shell or logs. Normal pull
request CI separately checks the release identity and the tested merge tree.
Neither the pull request's code nor its CI is the trust root on its own.

The maintainer authors the backport and normally squash-merges it after all
pull request checks pass. Two separate questions apply, and neither answers the
other:

- **Is the backport valid?** `verify-backport` must pass for the pull
  request's current head, against the `main` it will merge into, and all pull
  request checks must pass. This requirement has no exception. If validation
  fails or is inconclusive, or a consumed fragment's path changed on `main`
  after `MAIN_SHA`, the backport is blocked. Regenerate it against the current
  `main` and validate again. Independent review never substitutes for a valid
  backport or passing CI, and nobody may waive the check or hand-edit around
  it.
- **Does it need a fresh independent review?** Only an exact, verified,
  mechanical backport is exempt. Its diff contains nothing but the released
  section and the consumed fragment removals, and the maintainer has
  confirmed against GitHub that:
  - the pull request is maintainer-authored from this repository;
  - its base is `main`, and its current head is exactly `PR_HEAD`;
  - `bN` is a published, immutable prerelease whose lightweight tag still
    points at `RELEASE_SHA`.

  If any of these cannot be confirmed, the review exception is lost. The
  backport then needs an ordinary independent review in addition to passing
  validation and CI, never instead of them.

The exception relaxes neither merge authorization nor any safety check, and
the validator grants no authority to merge automatically.

**Merge-boundary races:** if `main` advances while the backport is open,
fragments added by other pull requests are preserved, because the backport
removes only its consumed paths. Any other change at the boundary follows the
validity rule above: block, regenerate, and validate again.

## Costs and limits

- A run with no pending fragments, or an inactive controller, costs only the
  read-only preflight. A releasing run adds a bounded wait for the exact `main`
  CI run, the branch job, a full nine-job verification of the folded commit,
  the isolated Android build and protected signing, and the single publisher,
  all on standard public runners.
- `main` push CI still runs the full verification for every exact SHA in its
  own per-SHA concurrency group and never publishes.
- **Token limitation (#847):** the `GITHUB_TOKEN` cannot obtain the `workflows`
  permission. Per the
  [GitHub REST releases API](https://docs.github.com/en/rest/releases/releases),
  a target that modifies workflow files relative to the current default branch
  can therefore be blocked from tag or release creation. A release folded from
  `main` works normally. If `main`'s `.github/workflows/` changes between the
  frozen base and publication, the run can be blocked. The builder never
  invents permissions, publishes a different SHA, or falls back to broader
  credentials; see [Manual recovery](#manual-recovery).

## Manual recovery

Every recovery path keeps the exact source and fails closed. There is no
fallback publisher, no broader credential, and no way to publish a different
SHA than the one a run verified.

- **Fresh dispatch (preferred).** A new `workflow_dispatch` on `main` starts
  over from the latest `main`. It reconciles publication, re-folds the pending
  fragments, re-verifies everything, and takes the next unused number. Prefer
  it after any ambiguity (unknown tag, draft, or response state) and after
  workflow drift, where `main`'s workflows changed since the failed run.
- **Re-run all jobs.** This re-runs the same frozen event SHA with the original
  run's workflow file, under a new run attempt. Preflight recomputes the plan,
  pushes a new `release/b<N>-<run ID>-<attempt>` branch, re-verifies, and
  rebuilds and re-signs if preflight passes. If the earlier attempt reserved a
  tag but did not publish, a re-run that proceeds takes a higher number and
  leaves the earlier draft unpublished: only an unpublished reservation can be
  skipped. If the earlier attempt did publish, the frozen SHA cannot contain
  that release's later backport, so the re-run blocks in preflight. Verify the
  publication, land its backport, and use a fresh dispatch for the next
  release.
- **Partial re-runs are invalid.** "Re-run failed jobs" or a single-job re-run
  would reuse an earlier attempt's plan and artifacts. Downstream jobs require
  the current attempt's preflight plan and skip otherwise, and artifacts from
  another attempt are never accepted.
- **Failure preserves `main`.** A failed run leaves `main` and its fragments
  untouched. A tag, once created, is never deleted, retargeted, or reused, even
  when no release is published for it.
- **Token or workflow drift (#847).** When the token limitation above blocks a
  release, reconcile what the blocked run left behind (its tag, draft, and
  branch), then dispatch a fresh run, which starts from a `main` that already
  contains the workflow change. There is no fallback publication path.
- **Missing backport.** When preflight reports a missing backport, follow
  [Changelog backport](#changelog-backport) with the tag and SHA from the
  error message, then dispatch again or wait for the next schedule.

### Transport failure attribution

A publisher step that dies at the network used to report only
`release failed closed: fetch failed`, because Node reports every failed fetch with
that one message. The release API client now attributes such a rejection to the
operation that made it — the draft identity write and the final publication PATCH are
labelled apart — and to one of two boundaries: sending the request, or reading the
response body. The publisher CLI then prints its static headline plus at most one
additional line:

```text
release failed closed: fetch failed
release diagnostics: op=update-draft-identity boundary=request transport=TypeError<ECONNRESET
```

Every field is a fixed literal drawn from a closed allowlist: the operation, the
boundary, and the underlying error name or code (socket and DNS codes such as
`ECONNRESET` or `ENOTFOUND`, undici codes such as `UND_ERR_SOCKET`, TLS trust codes,
and similar). A cause chain that cannot be classified reports the static
`unclassified`, and a chain is only walked to a fixed depth. Nothing derived from the
failure itself is ever printed — no message, stack, URL or query value (including a
signed asset-redirect URL), header, body, hostname, address, path, environment value,
or raw error object — so the line stays safe for public logs even when the underlying
error carries hostile or secret-shaped content. A transport rejection that is not an
error object at all — a bare string, for example — is attributed the same way with the
static `unclassified` transport, and its text is never printed either.

This is reporting only. The original failure propagates unchanged, the publication
still fails closed, no request is retried, and every failure that is not a fetch or
response-body failure keeps its existing single-line reporting.

The artifact build and the APK checks block the event loop synchronously, so a pooled
connection that the server closes in the meantime is not yet marked closed when that
work ends. Before the draft identity PATCH, which is the first request after that work,
the publisher therefore awaits one full event-loop turn (two `setImmediate` phase
yields): pending connection closures are processed first, and the PATCH goes out over
a live or fresh connection rather than a stale socket. This adds no timed sleep, retry,
request, or deadline; request order and payloads are unchanged, and a PATCH that
genuinely fails still fails closed with the attribution above.

### Annotated tag failures

The builder only manages lightweight `b<N>` tags: the ref must point directly to
the exact target commit. An annotated tag instead points to a tag object, which
is rejected with
`tag <name> is an annotated tag object; the release builder only manages lightweight tags`.
This rejection happens before the SHA comparison, even if the annotated tag
ultimately resolves to the correct commit, and before draft recovery or
already-published release verification.

Keep the existing tag unchanged: do not delete, convert, or retarget a protected tag.
There is no permitted in-place builder recovery while that annotated ref remains;
leave the automated run blocked rather than blindly re-running the same producer.
Do not publish a release for an annotated `b<N>` tag, manually or otherwise.
Preflight accepts as the newest published release only one whose lightweight tag
points directly at its commit, so publishing against an annotated tag would
block every later release.

- **Unpublished annotated tag:** the tag reserves its number. Every existing
  `b<N>` tag counts as used, so a fresh dispatch takes a higher number, folds
  the still-pending fragments, and publishes normally. The annotated tag's
  number is skipped, never reused.
- **Already-published release on an annotated tag:** preflight blocks, and no
  fresh dispatch can step past it. Reconcile it first. That needs a separately
  reviewed and explicitly authorized operator decision that preserves the tag,
  the published release, and its immutability. Do not dispatch until preflight
  accepts the newest published release.

In either case, do not publish a different SHA, reuse the number, or bypass
policy to fill the gap.

## Legacy per-merge releases

Releases up to and including the approved cutoff came from the earlier
per-merge producer. CI invoked it after a verified `push` to `main`, and it
published the exact `merge_commit_sha` of a merged pull request. Each was
numbered by its first-parent distance from the baseline commit and tagged at
that commit on `main`. That history is kept unchanged:

- Legacy tags, releases, numbers, and assets are never renamed, renumbered,
  retargeted, re-signed, or edited, and nothing attaches Android retroactively.
  `CHANGELOG.md` keeps their numbered sections and the
  [Previous builds](../CHANGELOG.md#previous-builds) history verbatim.
- Verification of legacy releases stays read-only under their actual
  contracts. The marker, provenance, and asset checks apply unchanged. The
  per-build attribution anchor, pinned next to the numbering baseline, still
  decides which legacy builds require exact notes: its strict first-parent
  descendants do, and it and its ancestors verify without retroactive notes.
  The explicit `--verify-legacy-node-only` mode accepts only an
  already-published release whose exact target source positively declares the
  original three-asset Node-only contract. Unknown or newer producers are
  rejected, never downgraded by missing APKs or an edited release body.
- A re-run of an old `main` CI run still executes that run's immutable
  per-merge producer. It may verify an already-published release read-only,
  but a green re-run does not mean its write path repaired anything. A legacy
  publication beyond the approved cutoff blocks preflight until reconciled,
  which is why activation settles those runs first.
