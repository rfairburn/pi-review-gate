- Workspace discovery now settles its Git probe before it starts its Git
  listing. `discoverGitFiles` awaited `git ls-files -co --exclude-standard -z`
  and `git rev-parse --show-prefix` together, so in a directory that is not a
  repository either one of them could fail first and hand control to the
  omission-aware filesystem fallback while the other was still running and
  still holding that directory open. On Windows such a live child is what kept
  a capture directory busy while its owner was deleting it. The
  probe is awaited first now, and the listing starts only when the probe
  succeeded, so if the prefix probe fails discovery falls back without starting
  a sibling listing process, and a directory that was never a repository no
  longer pays for a listing that cannot answer. Cancellation behavior is
  unchanged: an aborted signal still propagates without waiting for a running
  Git child to close. Both commands keep their arguments, `cwd`, buffer caps,
  abort-signal handling, and error behavior, and either one failing still
  falls back to the filesystem walk. The warning-derived omissions, the
  repository-prefix rebase, the bounded omission ledger, and the
  valid-repository listing are unchanged. New coverage exercises both
  discovery paths in an isolated child process whose only alteration is a
  recorded log of every Git child the capture module starts. On a run without
  cancellation a non-repository directory there starts the prefix probe and
  nothing else, still returns the filesystem walk and a full snapshot of its
  contents, and reports no unsettled child, while a valid repository root and a
  repository subdirectory still list tracked, genuinely untracked, and nested
  paths cwd-relative with both of their Git children settled.
