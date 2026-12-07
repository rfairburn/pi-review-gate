# Contributing to pi-review-gate

`pi-review-gate` is a pre-1.0 project under active development. Contributions
are welcome and follow a small, explicit workflow so that every change has
context, evidence, and a review before it lands.

## Issue-first workflow

- **Every pull request must accompany or link an issue to be considered.** PRs
  without a linked issue are not reviewed or merged.
- New features and material work are **issue-first**: file the issue (feature or
  bug form), let it be scoped, then implement against it.
- Closing semantics must be accurate:
  - `Closes #N` — this PR fully resolves issue N. The PR description must
    evidence the full resolution (what was checked and how).
  - `Refs #N` — this PR partially addresses or is related to issue N. State the
    remaining scope explicitly so the issue can stay open honestly.

## Branches, commits, and merges

- Branch convention: `issue-N/short-slug`, where N is the linked issue number.
- Focused commits: one logical change per commit with a truthful message.
- **Squash-only merges:** GitHub pull requests are squash-merged only — squash is the
  repository's sole enabled PR merge method, with no exception. This governs how PRs
  land on GitHub; it does not rewrite local commits or ordinary git operations.
- Merges are maintainer-authorized: each squash merge happens only after the
  required review and checks pass, and the merged branch is deleted on merge.
- Working branches are unrestricted: the protected branch rules apply to `main` only;
  branch creation, commits, and pushes to working branches are not restricted.

## Review and approvals

Main-branch pull requests are governed by two GitHub rulesets:

- **Safety (no bypass):** every change lands through a pull request with the
  required CI checks passing in verified form and all review threads resolved.
  Force-pushes and branch deletion targeting `main` are prohibited with no
  bypass of any kind.
- **Review:** every pull request requires one approval before merge.

Approvals distinguish maintainer-authored PRs from external PRs, and the
distinction is honest about GitHub's mechanics:

- **Maintainer-authored, same-repository PRs** use the administrator exemption
  from required GitHub approval, rather than a GitHub self-approval (authors
  cannot approve their own PRs). This exempts only the formal approval
  requirement: independent review (human or reviewer agent) and all required
  checks still gate every change. The one narrow review exception is an exact,
  verified, mechanical changelog backport: a passing `verify-backport` result,
  plus the maintainer's confirmation of the pull request's ownership, base,
  current head, and the immutable published tag, stands in for a fresh
  independent review (see
  [Changelog backport](docs/releases.md#changelog-backport)). It never replaces
  backport validation or required checks, and it relaxes neither merge
  authorization nor the safety ruleset. The repository relies on this documented
  policy rather than an additional automated authorship check.
- **External contributions** require an approving maintainer review before merge. The
  distinction above is actor-based, not authorship-enforced: GitHub technically permits
  repository administrators to bypass the approval ruleset through pull requests,
  regardless of PR author. Policy permits that bypass only for maintainer-authored,
  same-repository PRs; a third-party pull request must never be merged without an
  approving maintainer review, and the safety ruleset remains non-bypassable.

The safety ruleset and the exact-head review policy stay in force: review and
required checks apply to the exact pull request head that merges. Pull request
CI runs the full verification under the existing required check names. Because
pull requests no longer edit a numbered changelog section, the operator may
later, as an optional and separate settings change, turn off only the
ruleset's strict "require branches to be up to date before merging" toggle.
That change adds no bypass and relaxes no other rule. This repository's code
changes no rulesets or settings.

The project has a sole maintainer. An agent may watch merges the maintainer
authorized and hand findings back to the maintainer. It does not pause, re-run,
or revert anything automatically.

## Verification before opening a PR

Run the checks that actually cover your change and cite them in the PR
description — truthful tests only, never fabricated or placeholder results:

- `npm run check:static` — type check, shell lint, docs link/anchor/JSON/privacy
  validation.
- Targeted compiled tests for the areas you touched (tiers and commands in
  [docs/development.md](docs/development.md)).
- Before finalizing a phase that touches processes, Git, or filesystem behavior,
  run the full suite without touching the live build: `npm run build:test`
  followed by `npm run test:run`. Do not run `npm test` in a working checkout —
  it rebuilds the live `dist/`; reserve it for CI or an explicitly owned
  isolated build.
- `npm run test:package` when package layout, shipped docs, or scripts change.

## Documentation and changelog

- Public behavior changes update the public docs (`README.md`, `docs/`).
- Every pull request adds exactly one new changelog fragment,
  `changes/<issue>-<description>.md`. Pick a fresh description if another PR
  uses the same path, including if that fragment has already shipped. Ordinary
  PRs never edit or delete existing fragments or edit `CHANGELOG.md` directly.
  The fragment must be nonempty, valid UTF-8, and
  plain Markdown that stays inside a build section, so it must not open or
  close a top-level changelog section. Pull request CI checks the event base
  and its history, not concurrent PRs or changes merged after that check ran.
- Fragments describe what the change did: code, test-only, docs-only, or
  maintenance. A test-only entry names the test(s) or coverage it changed and
  what changed there (which test, and what it now proves or no longer races)
  instead of implying a product change.
- Contributors no longer predict a build number or keep a branch current to
  renumber a section. Only the release fold assigns fragments to a build. It
  moves them into a new `## [0.1.0-dev.N]` section of `CHANGELOG.md` on the
  release branch, and a maintainer-authored changelog backport then brings
  that section to `main` (see
  [Changelog backport](docs/releases.md#changelog-backport)). Backport pull
  requests are the one kind that adds no fragment.
- Existing numbered sections and the Previous builds history in
  [CHANGELOG.md](CHANGELOG.md) are released history and stay unchanged.
- The pull request template requires explicit documentation, changelog, and
  compatibility declarations.

## Releases

Public summary of the release policy (details in
[docs/releases.md](docs/releases.md)):

- Merging a pull request publishes nothing. `main` CI runs the full
  verification for each exact SHA, in its own per-SHA concurrency group, and
  never publishes.
- A release workflow runs daily at 03:17 UTC (best effort) and on manual
  `workflow_dispatch` from `main`. Each run first checks that the previous
  release is immutable and its changelog backport has landed. It then folds
  any pending fragments onto a fresh release branch, re-verifies that exact
  commit with all nine verification jobs, and publishes it. A run with no
  pending fragments allocates no number.
- Each release is a GitHub **prerelease** named `b<number>`, never a draft and
  never marked latest or stable. It carries a unique package version
  `0.1.0-dev.N`, the signed six-asset set, checksums, and provenance for the
  exact commit it was built from. A tag, once created, is never reused.
- The controller is inactive until the operator, after reconciling the old
  per-merge releases, sets the repository Actions variable
  `NUMBERED_RELEASE_LEGACY_TAG` to the user-approved final legacy release. No
  cutover is hardcoded. Legacy releases keep their original bodies, numbers,
  and read-only verification.
- A curated normal `v0.1.0` release may be cut later at maintainer discretion.
  No npm publishing is configured or authorized today; a future npm publication
  would require explicit setup against a trusted registry and a corresponding
  docs update.

## Security

Security vulnerabilities are reported privately via the route in
[SECURITY.md](SECURITY.md). Never open public issues or pull requests for
security problems, and keep all pasted data sanitized (no tokens, credentials,
private paths, or personal information).

## Review expectations

External reviewers follow the review guidance in the source-only `.github/`
directory of the checkout
([review guidance](https://github.com/rfairburn/pi-review-gate/blob/main/.github/REVIEW_GUIDANCE.md)):
precise evidence per finding, explicit severity, actionable fixes even at low
severity, no fabricated test results, and no arbitrary model or token budgets
imposed on the work.
