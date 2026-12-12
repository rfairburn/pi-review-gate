- Run the two GitRead inventory cases that assert a committed pathname
  containing a literal tab natively on the Windows CI job. Native
  Windows cannot create such a worktree file, so on Windows the two
  fixtures now graft the tabbed entries onto the captured revisions as
  pure Git objects: the ordinary tree is read with `git ls-tree -z`, the
  blob is written with `git hash-object -w --no-filters --stdin`, one
  literal-tab tree record is appended through `git mktree -z`, and
  `git commit-tree` records the result; the listFiles case then moves
  only its disposable fixture repository's HEAD with a compare-and-set
  `git update-ref`. Nothing is materialized on disk, the live index and
  worktree stay untouched, and POSIX keeps creating real tabbed files in
  the worktree. Every byte-exact path, blob-size, status, numstat,
  rename, and patch-paging assertion is unchanged, so real Git for
  Windows now proves that `-z` inventory parsing keeps literal tab
  pathnames verbatim.
