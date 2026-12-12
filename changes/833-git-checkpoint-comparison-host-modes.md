- Assert the host-observed file modes in the five Git checkpoint comparison
  fixtures that read live worktree state. `compareToGitCheckpoint` reports the
  current-side mode from `lstat`, and `compareGitCheckpoints` reports untracked
  modes recorded from `lstat` at arm time, so native Windows now expects the
  host's `0o666`/`0o100666` observation there while committed or reconstructed
  Git sides keep the exact `0o644`. Updated tests: lazy tracked/untracked
  deltas, index-byte preservation with restore backup, ignored-untracked
  exclusion, frozen dirty-baseline comparison after drift and GC, and the
  new-side blob-cap comparison. POSIX expectations are unchanged.
