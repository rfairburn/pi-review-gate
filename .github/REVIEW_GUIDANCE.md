# External review guidance

Expectations for external reviewers — human or agent — reviewing pull requests
in this repository. Reviews are checked against the linked issue's acceptance
criteria and the public policy in [CONTRIBUTING.md](../CONTRIBUTING.md).

## Finding format

Every finding must include all three parts:

1. **Precise evidence** — the file and line (or exact command output) that demonstrates
   the problem. A finding without locatable evidence is not actionable and will be
   returned.
2. **Severity** — `blocker`, `major`, `minor`, or `nit`, with a one-line
   justification for the rating.
3. **Actionable fix direction** — concrete enough that the author can act on it
   without guessing intent.

Low-severity findings are part of the review, not noise: file them as `nit` or
`minor` rather than dropping them silently. A review with no findings must say
so explicitly after working through the checklist below.

## Reviewer obligations

- Verify before endorsing: run or read the cited evidence. Do not fabricate test
  results, and do not cite commands or outputs that were not actually produced.
- Check the linked issue: missing or mismatched issue linkage — including
  inaccurate `Closes #N` / `Refs #N` semantics — is a blocker.
- Security-relevant changes are checked against the fail-closed semantics in
  [docs/security-model.md](../docs/security-model.md): cancellation, durability,
  egress hardening, and read-only enforcement. Weakening a fail-closed default
  or hiding reviewer information is a blocker.
- Do not impose arbitrary model, token, or reviewer budgets on the work; reviewer
  selection and reasoning effort are product configuration, not review scope.

## Who reviews what

- Maintainer-authored pull requests are reviewed by independent reviewers — human or
  agent. Authors cannot approve their own GitHub pull requests; eligible same-repository
  maintainer PRs use the formal-approval exemption described in CONTRIBUTING.md instead.
- External contributions require an approving maintainer review before merge; a
  third-party PR merged without one is a blocker.
- Required CI checks apply to every pull request, including generated changelog
  backports. Fresh independent review can be replaced only for a maintainer-authored,
  same-repository backport whose exact head passes the trusted, whole-tree validator
  against an immutable numbered prerelease and current `main`. Extra edits or
  uncertain validation disable the exception; ordinary PRs still need exact-head
  independent review. See the [backport instructions](../docs/releases.md).
- GitHub technically permits repository administrators to bypass the approval
  ruleset through pull requests regardless of PR author. Policy restricts that
  bypass to maintainer-authored, same-repository PRs; it never permits bypassing
  checks, threads, or protections, and third-party PRs still need an approving
  maintainer review.

## Verdicts

- **approve** — no open blockers or majors; nits may remain.
- **request changes** — at least one blocker or major, each with precise evidence.
