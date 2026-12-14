- Prove two more saved-session directory-alias cases on a real Windows
  runner. The SDK-loader case that refuses a public entry escaping through
  an intermediate directory symlink, and the scoped-catalog case that
  plants a symlinked sessions root for its bounded early-return issue,
  now plant their link through this file's existing `plantDirectoryLink`
  helper: a symlink on POSIX hosts, and on Windows a real absolute-target
  junction, where unprivileged default symlink creation reproducibly
  fails. Each planted link is verified before the case reads the tree —
  lstat reports the symlink identity the refusal paths observe, and the
  link's realpath equals the real existing absolute target's realpath —
  so the escape refusal before any external module is evaluated, the
  never-written marker, the scoped bounded issue, the scoped-revision
  accounting, the default/supersede invariants, and teardown all run
  natively on Windows while every case keeps its original POSIX
  behavior. The Windows saved-session directory-link CI step and its
  coverage manifest now select exactly these six titles.
