- Replace the Bash `find`/`shasum` observer in the GitRead no-mutation
  test with a portable Node inventory. The test now walks the disposable
  repository's `.git` subtree with `node:fs` directory reads, digests
  each regular file's raw bytes with `node:crypto`, and compares the
  sorted, NUL-framed path-and-digest entries. Symlink names are
  recorded but never followed, filesystem errors fail the test instead
  of being silenced, and additions, removals, renames, and content
  changes all stay observable with no byte normalization. The fixture
  setup, GitRead actions, engine limits, and worktree and `.git`
  equality assertions are unchanged, so the check no longer needs a
  POSIX shell toolchain and runs identically on Windows.
