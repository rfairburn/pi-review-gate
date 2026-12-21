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
- **Manual dispatch:** `workflow_dispatch`, run from `main` only. Leave
  `backport_tag` blank for a numbered release. Set it only to recover a
  backport for an already published release (see [Manual recovery](#manual-recovery)).
  The workflow refuses other refs and forks.
- **Serialized:** every run joins one `numbered-release` concurrency group, so
  at most one release runs at a time. Later runs queue; nothing is cancelled.
- **Frozen source:** each run releases the exact `main` commit of its own event
  (`github.sha`), never a floating `main`. Commits merged after the event wait
  for a later run.
- **No changes, no number:** if `main` has no pending changelog fragments, the
  run ends after its read-only eligibility stage. It lists no releases with a
  write grant and creates no branch, release CI run, tag, or release.

Pull request merges keep landing while a release runs, and the next run starts
from the latest `main`. The changelog backport gate below holds back only the
**next release**, not ordinary merges: that is partial backpressure.

## First automatic publication after the cutover

There is no cutoff variable or hardcoded legacy release. Pending fragments
drive every run: the first scheduled or manual run after the
release controller reaches `main` publishes as soon as `main` has a pending
fragment and that run passes every existing gate. The change that introduces
the controller carries its own fragment, so that first run normally publishes.

Each run first passes through a read-only eligibility stage
(`contents: read`) on the exact event commit. It validates the
pending fragment tree with the same rules as the fold, so a malformed,
ambiguous, or empty `changes/` tree fails the run instead of reading as
"nothing pending". The tracked `changes/README.md` is permanent documentation,
not a fragment: a directory holding only it means no pending fragments.
With no pending fragments, the run ends there, after
"No pending changelog fragments; ending before inventory, branch, CI, tag, or
release.": the write-grant inventory, preflight, release branch, release CI,
tag, and release are all skipped.

With pending fragments, preflight infers the last publication from the
authoritative release listing and Git (see [Preflight](#preflight)). Until the
first release-branch publication, the newest published numbered release is
the newest legacy per-merge release. It is accepted only when it is a
published, immutable prerelease whose lightweight tag points at a commit on
the frozen `main` first-parent history at its legacy first-parent number, no
earlier numbered release was a release-branch publication (each earlier one
must be a lightweight tag at exactly its recorded target, on that history at
its legacy number), and `main`'s
`CHANGELOG.md` is byte-identical to that release's. Anything else, including
missing or malformed evidence, a legacy publication newer than a
release-branch publication, or unshipped legacy notes on `main`, blocks
preflight until reconciled. GitHub immutable releases must therefore already
be in effect for the repository.

Before the controller is merged, the maintainer settles the old per-merge
model:

- Let every old per-merge publication run finish. Do not re-run an old `main`
  CI run: a re-run executes that run's original per-merge producer, which is
  still the old code, and can publish a legacy release. No further legacy
  publication is planned.
- Settle open pull requests that still edit a numbered `CHANGELOG.md` section
  instead of adding a fragment.
- Complete the [signing environment and key setup](#signing-environment-and-key-setup).
- In **Settings → Actions → General → Workflow permissions**, enable **Allow
  GitHub Actions to create and approve pull requests** so GitHub lets the
  release workflow open its backport PR. Leave the default token permissions
  and branch protections unchanged. The workflow uses creation only; it never
  approves or merges a PR.

**Stopping publication:** there is no switch to turn the controller off. Cancel
queued or in-progress release runs, wait for them to settle, and reconcile any
branch, tag, draft, or release they left; reverting the controller is a
separate reviewed change. Published releases and tags are immutable
and are never deleted, retargeted, or reused. There is no automatic fallback
to per-merge publication.

## Naming scheme

- **Number `N`:** each release takes one more than the highest number already
  used, counting every numbered release (draft or published, legacy or
  release-branch) and every `b<N>` tag. A tag, once created, is an immutable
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

The read-only preflight job (`contents: read`, `pull-requests: read`) runs on
the exact event commit of `main` with full history and fails closed before
anything is created. In order, it:

1. Confirms the context: this repository, `refs/heads/main`, a `schedule` or
   `workflow_dispatch` event from `release.yml` on `main`, and a checked-out
   `HEAD` equal to the event SHA, which must lie on `main`'s first-parent
   history.
2. Re-validates the pending fragments and ends with the no-change outcome,
   before any remote request, when there are none. The eligibility stage
   normally skips preflight in that case (see
   [First automatic publication after the cutover](#first-automatic-publication-after-the-cutover)).
3. Reconciles publication from the authoritative listing and Git. The newest
   published numbered release (by number) must be an immutable, non-draft
   prerelease whose lightweight tag and recorded target agree; an older record
   is never a fallback. If its target is on the frozen `main` first-parent
   history, it is a legacy release and the legacy checks above apply.
   Otherwise it must verify as a published release-branch fold whose parent is
   on the frozen `main` history. Preflight checks that the bot's exact
   `backport/bN` PR was squash-merged into that history, and validates the
   squash commit against its own parent. A fragment added after that merge
   doesn't affect the verdict, even if it reuses a filename. A missing,
   still-open, or closed-unmerged backport blocks the run with:

   ```text
   Blocked before CI: published bN (RELEASE_SHA) has no validated changelog backport on frozen main MAIN_SHA. Merge its backport first.
   ```

   The message names the prior tag and its exact commit so the maintainer can
   identify the blocked backport.
4. Folds pending fragments deterministically (see
   [Release branch and verification](#release-branch-and-verification)).

Preflight then emits a plan binding the frozen base, the folded target, `N`,
the branch name, the run ID and attempt, and the digest of the folded notes.
Preflight never creates a tag; the publisher alone reserves `b<N>` by creating
it.

Preflight never queries, waits for, or requires the `main` push CI run of the
frozen commit, and has no Actions permission. That CI still runs
independently for every `main` commit, including merged backports, but a
missing, pending, or failed result for the frozen commit neither delays nor
blocks a release. The only CI gate for a release is the nine verification jobs
of the exact folded release commit in the same release run attempt (see
[Release branch and verification](#release-branch-and-verification)).

## Release branch and verification

- **Fold:** the release commit is the frozen `main` commit plus one
  deterministic commit. That commit moves every pending `changes/<name>.md`
  fragment into a new `## [0.1.0-dev.N]` section of `CHANGELOG.md` and removes
  those fragment files. The permanent `changes/README.md` is documentation, not
  a fragment: when it is present the fold keeps it and `changes/` stays in the
  release commit, and its bytes never enter the notes.
  Folding the same base and number always produces the same commit, and the
  branch job re-folds and refuses any difference from the plan.
- **Branch push:** the release branch job (`contents: write`) pushes the
  folded commit to its new release branch, create-only, without
  following tags. The token stays out of URLs, arguments, persistent
  credential helpers, and logs.
- **Independent verification:** the release workflow then calls the CI
  workflow on the exact folded commit, so all nine verification jobs run again
  from an exact checkout of that commit. They do not reuse PR or `main` results.
  The build, signing, and publishing jobs bind their work to that same commit.
- **Verification evidence gate:** a read-only job then confirms that all nine
  verification jobs of the **current** release run attempt completed
  successfully for the exact folded commit. The Android build, signing, and
  publication run only after that gate passes, so results from another attempt
  or a skipped job never count. This is the release's only CI gate: no `main`
  CI result is read, required, or recorded.
- **Least privilege:** jobs get only the `GITHUB_TOKEN` scopes they need:
  an isolated inventory job needs Contents write to see draft releases, even
  though it only makes bounded GET requests and runs no checked-out code. It
  runs only after the read-only eligibility stage reports pending fragments.
  The inventory passes only public tags and the highest numbered draft; it
  does not pass other unpublished names into logs. A numbered draft reserves
  its number even if it has no Git tag. Preflight reads contents and pull
  requests (for the previous release's backport), has no Actions grant, and
  rejects missing or stale inventory. The branch and publisher jobs can
  write contents; only the post-publication backport job also gets
  `pull-requests: write`. The PR CI token stays read-only.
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

**Provenance records.** A release-branch `provenance.json` (schema
`pi-review-gate-release-provenance/3`) and its release body name the release
workflow run and attempt whose own verification gate covered the exact folded
commit. They do not name or claim a `main` CI run. Releases published earlier
by the release-branch producer, such as `b384`, carry schema
`pi-review-gate-release-provenance/2`: it also records the `main` push CI run
that producer waited for, and the body shows it on a `Main CI` line. Those
immutable records are never rewritten. Preflight's previous-release gate,
backport PR CI, and the backport recovery dispatch verify them exactly as
published, including the original body and the notes form chosen by that
schema's own body budget. Each record is checked in full against the schema it
names, and any other schema fails closed.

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

Complete this setup **before the release controller is merged**, because the
first run after the merge can publish. Referencing an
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

After `bN` publishes, a final release job verifies the immutable release,
exact tag, and provenance again. It checks the merge of that release commit
into a freshly fetched `main`, then opens a `github-actions[bot]` pull request
from `backport/bN` at the immutable release commit. The PR adds the exact
released changelog section and deletes only the fragments that shipped in
`bN`. Fragments merged during or after the release remain pending. The job
does not overwrite an existing branch. The backport keeps the permanent
`changes/README.md` byte-identically, so `changes/` survives in fresh
checkouts after the last fragment has shipped.

Ordinary PRs cannot edit `CHANGELOG.md` or delete existing fragments. For the
bot's backport, PR CI checks the author and branch, verifies the published
release and provenance, and compares the entire tested merge tree with the
expected backport. An extra file change, a different released section, or a
changed consumed fragment blocks the PR.

The ordinary-PR fragment check compares against the verified base of the
exact merge it tested — the actual first parent of the synthetic pull request
merge commit, proved to sit on fetched `main` first-parent history — rather
than the event payload's base, so a stale event base never blocks an
otherwise valid candidate (see
[Documentation and changelog](../CONTRIBUTING.md#documentation-and-changelog)).
The bot's checks above, including its whole-tree comparison and its immutable
provenance verification, are unchanged.

GitHub requires a maintainer to select **Approve workflows to run** to start
CI for a PR opened with `GITHUB_TOKEN`. That is separate from approving the
PR itself. The maintainer reviews and approves the exact head and may
squash-merge after required checks pass and threads are resolved. The release
workflow never approves, merges, or bypasses protections.

If strict checks require the backport branch to be current, use **Update
branch** to merge `main` into the existing branch. Verify required checks
and approve the resulting exact head before squash-merging. This does not
rerun the publisher or change branch protections.

Until the exact backport is on `main`, the next scheduled or manual release
fails in preflight, before folding, creating a release branch, running release
CI, or reserving a number. An open, missing, or closed-unmerged backport
doesn't satisfy the gate. Ordinary merges and their CI continue.

## Costs and limits

- A run with no pending fragments stops after the read-only eligibility
  stage. A releasing run adds the branch job, a full nine-job verification of
  the folded commit, the isolated Android build and protected signing,
  publication, and the backport PR job, all on standard public runners. It
  does not wait for `main` CI.
- `main` push CI still runs the full verification for every exact SHA in its
  own per-SHA concurrency group and never publishes. Release runs neither read
  nor wait for its result.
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
- **Only the backport job can be retried separately.** If publication succeeded
  and creating the backport branch or PR failed, fix the cause and re-run only **Open the exact
  published changelog backport PR** in the original workflow run. The job
  verifies that run's original immutable publication and reuses the exact
  branch if it already exists. If neither the branch nor a PR exists, it can
  finish creating both. It does not rebuild, sign, publish, or merge.
  Publishing, signing, and artifact jobs still require the current attempt's
  plan and artifacts; partial re-runs of those jobs are not supported.
- **Backport-only dispatch.** If the original workflow cannot retry the
  opener, run **Release** on `main` with `backport_tag` set to the published
  tag (for example, `gh workflow run release.yml --ref main -f backport_tag=b384`).
  Only the opener runs. It verifies the immutable tag and fold, the original
  successful publisher job, and the exact proposed merge into `main`. It
  creates or reuses the exact backport branch and opens the missing bot PR;
  it does not reopen a closed PR, change a release, or merge anything. An
  existing exact open PR is reported without creating another.
- **Failure preserves `main`.** A failed run leaves `main` and its fragments
  untouched. A tag, once created, is never deleted, retargeted, or reused, even
  when no release is published for it.
- **Token or workflow drift (#847).** When the token limitation above blocks a
  release, reconcile what the blocked run left behind (its tag, draft, and
  branch), then dispatch a fresh run, which starts from a `main` that already
  contains the workflow change. There is no fallback publication path.
- **Unmerged or missing backport.** Use the tag and SHA from the preflight
  error to locate the PR and its release run. If the PR is missing, inspect
  the failed post-publication job and verify the repository allows Actions
  to create PRs. Retry only the opener or use a backport-only dispatch as
  described above. Do not rerun the publisher or hand-edit the released
  section. The next release stays blocked until the exact backport lands.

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

Releases before the first release-branch publication came from the earlier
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
  but a green re-run does not mean its write path repaired anything, and it
  can still publish a legacy release. Do not re-run old runs. A legacy
  publication newer than a release-branch publication blocks preflight until
  reconciled, which is why the old runs are settled before the controller is
  merged.
