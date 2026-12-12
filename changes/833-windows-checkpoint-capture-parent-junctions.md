- Run the three Git checkpoint capture parent-redirection fixtures
  against a real Windows directory junction. Natively these fixtures
  failed at fixture setup, not at the guard: creating a directory
  symlink needs privileges the Windows test host does not grant (EPERM),
  which surfaced as `git_failed` or `untracked_unreadable` instead of
  the capture guard's `untracked_capture_race`. On win32 the renamed
  parent is now relinked to the owned outside directory with a real
  directory junction; POSIX keeps the unchanged real directory symlink.
  Node's `lstat` reports a junction as a symbolic link and follows
  neither, so the guard's no-follow parent checks refuse the redirected
  parent for the same reason on either host: before the first parent
  stat, after listing at the read seam, and for the persistent parent
  swap whose hardlinked leaf identity is unchanged. Titles, hook
  timing, failure reasons, pin and scratch cleanup, and
  outside-directory byte assertions are unchanged, and no production
  code changed. Both Windows Git checkpoint smoke jobs now select these
  three exact anchored titles alongside the existing broad native
  pattern, and the Windows coverage manifest registers them as required
  native cases so the junction proof stays enforced.
