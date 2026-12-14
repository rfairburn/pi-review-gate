- Run the two `evidence.test.ts` outside-worktree pre-capture cases
  natively on Windows. The write case hands the host temp path to the
  write tool raw and compares the returned evidence path, unchanged,
  against `outside.split(sep).join('/')` — the slash spelling the
  capture machinery gives every outside-worktree path on every host —
  so the exact one-change count, the `added` status, the omitted new
  content, and the `outside_workspace` omission reason are proven on a
  real Windows host without normalizing any actual value. The Bash
  case now quotes its synthetic redirection target as a single-quoted
  literal on Windows, so shell tokenization keeps the path's
  backslashes and the pre-captured `before` bytes surface as a
  `modified` outside-worktree change with both contents omitted; the
  POSIX command stays unquoted. Every original assertion, the
  content-omission privacy boundaries, and the cleanup are unchanged,
  nothing skips, and the file's remaining POSIX `/dev/null` and
  assignment-syntax cases keep their documented win32 skips. The
  coverage manifest declares both scheduled titles with the same
  anchored filters the Windows shell step runs.
