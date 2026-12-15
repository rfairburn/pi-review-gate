- Enumerate a genuine newline-containing Git path on Windows. The
  newline-name enumeration case now builds its commit with shell-free
  `git hash-object -w --no-filters --stdin` and `git mktree -z`, then the
  fixture's own `commit-tree` and `update-ref` calls, because a literal LF
  is no valid Win32 file name and the worktree write fails `ENOENT`;
  `git ls-tree -r --name-only -z HEAD` pins the exact committed name
  before discovery. POSIX keeps its real file, index, and commit, and
  production enumeration is unchanged.
