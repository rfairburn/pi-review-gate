- Stop repeated review corrections in hosted Claude Code when the last turn only
  read files, as Pi already does.

  When a review repeats the same findings and the files are unchanged, a
  successful read or search no longer counts as correction progress. Failed
  reads, shell commands and writes still do. Which turns are reviewed does not
  change, and the unresolved findings are still delivered.

  - For hosted Codex, this check uses a signal sent when a tool starts, which
    carries no result, so every reported tool call still counts as progress.
  - Pending reviews saved by an earlier build resume normally.
