- Keep interrupted writes and pending automatic reviews tied to their original
  work across Pi, Claude Code and Codex. A later read no longer claims an idle
  change, and an empty diff alone cannot establish that a write did nothing.
