# Agent guide

Concise orientation for agents working in this repository. The human-facing
policy lives in [CONTRIBUTING.md](CONTRIBUTING.md); product safety semantics
live in the public docs.

## Repository structure

- `src/` — extension source (review gate, delegated execution, web tools, apply-patch
  engine).
- `tests/` — Node test suite compiled to `dist-test/`.
- `scripts/` — launcher, provisioning, docs validation (`check-docs.cjs`),
  package smoke, fake reviewer.
- `docs/` — public documentation tree (shipped in the npm package).
- `skills/pi-review-gate-orchestrator/`, `skills/pi-review-gate-execution/`,
  `skills/pi-review-gate-research/`, and `skills/pi-review-gate-completion/` —
  shipped skills refreshed by the launcher (orchestration with its recovery
  runbook, direct/delegated execution, read-only research, and completion
  handoff; product surface, not a private configuration). The completion skill
  opts out of native automatic model routing but remains explicitly invocable;
  the extension points to it only when `youShouldKnow.enabled` and
  `youShouldKnow.completionGuidance` are On and live authorized discovery
  exposes `YouShouldKnow`.
- `.github/` — issue/PR templates, CODEOWNERS, and external review guidance
  (source-only governance; not shipped in the npm package).
- Root policy docs: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md),
  [CHANGELOG.md](CHANGELOG.md).

## Working agreements

- Issue-first: every change lands with a linked issue. `Closes #N` only for
  evidenced full resolution; `Refs #N` for partial or related work with the
  remaining scope stated. Branches are `issue-N/short-slug`; focused commits;
  GitHub PR merges are squash-only. Full policy:
  [CONTRIBUTING.md](CONTRIBUTING.md).
- Follow [Harness parity](CONTRIBUTING.md#harness-parity): apply the same rules
  to shared operations across harnesses. Use shared handlers wherever possible.
- Verification compliance is mandatory, not background reading: follow
  [CONTRIBUTING.md — Verification before opening a PR](CONTRIBUTING.md#verification-before-opening-a-pr).
  Run and cite the checks that actually cover the change
  (`npm run check:static`, targeted compiled tests, `npm run test:package` when
  package layout, shipped docs, or scripts change); a phase touching process,
  Git, or filesystem behavior requires the full suite. Command/tier reference:
  [docs/development.md](docs/development.md).
- Every test case you add or rename in the Node suite runs in a Windows CI job in
  the same pull request, without exceptions. Never leave Windows out because the code has no
  Windows branch or Linux covers the logic. See
  [Windows tests](CONTRIBUTING.md#windows-tests).
- Coordinated verification: in orchestrated work, workers normally run focused
  checks for their bounded changes; the orchestrator or designated
  integration owner runs the required phase-level full suite once changes
  integrate (`npm run build:test` then `npm run test:run` — never `npm test`,
  which rebuilds the live `dist/`), and repeats broad validation only when later
  changes invalidate its coverage or the existing contribution policy requires
  it. Do not multiply equivalent full-suite runs across workers or reviewers;
  never present a review pass as a test result or imply that an unrun check
  passed.
- Preserve the working tree: leave unrelated and untracked files untouched; never modify
  or delete a live `dist/` in the primary checkout — build into scratch or staging trees
  instead.

## Test run hygiene

After every test run — passing, failing, or partially failed — verify that the
invocation's disposable artifacts were cleaned up and that its owned child
processes and handles settled. Touch only artifacts and resources positively
identified as owned by that invocation, and only within your current
authorization: never sweep shared temporary directories and never modify or
delete pre-existing files. Preserve evidence only when explicitly requested, and
report what remains. An isolated worker that finds a leftover outside its
permitted write scope reports it to the orchestrator for separate handling
instead of attempting deletion. This complements automatic fixture teardown — it
does not replace it — and changes no reviewer handoff, durability/recovery, or
worktree guard behavior.

## Keep investigative search exclusions out of product code

Personal or environment-specific search exclusions govern agents' investigative
commands only. They have no place in production code,
build/copy/cleanup/discovery logic, test harnesses, fixtures, or documented
product behavior. Do not turn an operational search hint into a hardcoded
directory exception. Remove any such special case outright: do not disguise the
name or introduce a replacement filter, broader exclusion, or new configuration
option. Preserve independently justified generic product boundaries such as
explicit input scopes, path/type validation, no-follow handling, and ownership
checks.

## Safety invariants

Review gates fail closed. Report review outcomes accurately. Address blocking
findings or record the maintainer’s explicit decision to accept the risk.
Respect configured merge gates. An accepted risk stays visible in the review
record. Never mark a failed, skipped, or incomplete review as passing. Give
reviewers the information they need.

Preserve the cancellation and durability guarantees in
[docs/recovery.md](docs/recovery.md). Evaluate security checks against the
threat model in [docs/security-model.md](docs/security-model.md). An existing
check can be simplified or removed when its cost in normal use outweighs the
risk it addresses. Changes to those checks go through normal review. If a
change alters a documented guarantee, update the guarantee and explain the
tradeoff in the PR.

## Privacy

Tracked files must not reference private planning notes, private repositories or
boards, or private skill or home locations. Docs validation and the governance
test enforce this for the public surface; see
[docs/development.md](docs/development.md#static-checks-and-docs-validation).
