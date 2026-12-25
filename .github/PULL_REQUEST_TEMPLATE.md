# Pull request

## Linked issue (required)

Every PR must accompany or link an issue to be considered; PRs without one are
not reviewed or merged. State the relationship with accurate semantics:

- Closes #N — fully resolves issue N. Provide evidence of the full resolution below.
- Refs #N — partially addresses or is related to issue N. State the remaining
  scope explicitly so the issue can stay open honestly.

Tick the form that applies, replace N with the issue number, and leave the
chosen line as ordinary Markdown text. Do not wrap it in backticks or a code
block: GitHub only recognizes unformatted issue references and closing keywords.

- [ ] Closes #N
- [ ] Refs #N — remaining scope:

## Description

What changes and why, in a few sentences.

## Evidence and testing

Truthful tests only — cite the commands actually run and what they demonstrate
(for example `npm run check:static`, targeted compiled test runs,
`npm run build:test` plus `npm run test:run`, `npm run test:package`). Never
paste fabricated or placeholder results.

- [ ] Every test case this PR adds or renames in the Node suite runs in a
  Windows CI job. There are no exceptions; name the job here.

## Documentation

- [ ] Public docs updated where behavior changed (`README.md`, `docs/`), or
  state why no doc change is needed.

## Changelog

- [ ] Exactly one new changelog fragment added as `changes/<issue>-<description>.md`, with a
  unique name, stating what this PR changed: code, test-only, CI and fixture,
  docs-only, or maintenance. It is nonempty, valid UTF-8, plain Markdown that
  does not open or close a top-level changelog section. This PR does not edit
  `CHANGELOG.md` or any existing fragment. Every PR adds a fragment; no build
  number is predicted, and the release fold assigns it to a build. The
  permanent `changes/README.md` is documentation, not a fragment: adding or
  editing it never satisfies this.
- The only exception is the release workflow's generated changelog backport
  for `bN`. It adds no fragment and must match the verified release exactly.

## Compatibility

State any compatibility impact — config shapes and legacy migration, launcher/skill
refresh, Pi extension surface, shipped package layout. "None" is a valid answer; say it
explicitly.

## Workflow attestation

- [ ] Ordinary PR branch named `issue-N/short-slug` for the linked issue.
- [ ] Focused commits; ready for the repository's squash-only merge.
- [ ] Main-branch safety protections, independent review, and required CI are
  satisfied. The bot's backport PR also needs maintainer approval. Any
  formal-approval exemption is limited to an eligible maintainer-authored,
  same-repository PR under the documented review policy.
