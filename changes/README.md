# Changelog fragments

Every ordinary pull request adds exactly one new fragment here — a short
plain-Markdown note describing what the change did: code, test-only, CI and
fixture, docs-only, or maintenance.

This README is permanent repository documentation, not a fragment. It is
never folded into a build, never appears in release notes or `CHANGELOG.md`,
and release folding and changelog backporting keep it here unchanged, so the
directory stays present in fresh checkouts.

## Naming

- Path: `changes/<issue>-<description>.md`, for example
  `changes/1190-changes-readme.md`.
- Names are lowercase: start with `[a-z0-9]`, then letters, digits, `.`,
  `_`, and `-`, and end in `.md`. Pick a name that is not already pending
  here or used by another open pull request; once a backport removes a
  shipped fragment, its name can be reused.
- Add a new fragment. Never edit or delete a pending fragment, and never
  edit `CHANGELOG.md` directly: only the release fold moves fragments into
  `CHANGELOG.md`, and only the release workflow's changelog backport removes
  them.

## Writing

- Start with a single top-level `- ` bullet that leads with what changed
  and why it matters. Wrap prose at about 80 columns and indent
  continuation lines by two spaces; use blank lines with indented
  paragraphs, or indented sub-bullets, for separate ideas. Keep a short
  entry to one paragraph.
- Keep plain Markdown that stays inside one build section: no level-one or
  level-two headings (use `###` or deeper), no raw HTML outside fenced code
  blocks, no link reference definitions (use inline links), balanced code
  fences that open at column one, and nonempty valid UTF-8 with LF line
  endings ending in one final line feed. Pull request CI validates these
  rules and fails the change with a precise message.

## Example

```markdown
- Keep the sidebar responsive while waiting for a Claude session to close.

  The sidebar shows a waiting status instead of reporting an error while
  the session is still open.

  - If the session closes, restoration resumes automatically.
  - If the wait expires, use **Retry** to try again.
```

See [CONTRIBUTING.md — Documentation and changelog](../CONTRIBUTING.md#documentation-and-changelog)
for the full contribution workflow, and [docs/releases.md](../docs/releases.md)
for how pending fragments become numbered prerelease notes.
