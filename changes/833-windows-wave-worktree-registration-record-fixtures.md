- Match wave-worktree registrations by exact Git path records on Windows.

  Five wave-worktrees cases failed as false negatives on native Windows:
  each genuine registration had landed, but the fixtures probed the raw
  `git worktree list --porcelain` listing with a substring `includes()`
  of the native path spelling, and Git for Windows records every
  `worktree ` path field with each backslash separator byte spelled as
  a forward slash, so a native-path substring can never match there.
  The probes now read the NUL-framed `git worktree list --porcelain -z`
  records as raw bytes and test exact set membership of the recorded
  `worktree ` path fields, keeping each observed path byte for byte so
  an invalid UTF-8 path byte stays distinct from the UTF-8 encoding of
  U+FFFD. Only the expected Git-for-Windows spelling is constructed
  from the expected native path, and only on win32, so on POSIX the
  recorded spelling is the native path itself and a backslash in a
  path stays literal. There is no case folding, no realpath, no
  separator or other normalization of observations, and no prefix or
  basename matching. Every presence and absence check is retained,
  including the cleanup-before-release oracle, which now compares the
  leftover against the same exact record membership, and the
  lease-ordering assertions and all teardown stay unchanged. This is a
  test-only fixture correction; no production worktree or coordination
  code changed.
