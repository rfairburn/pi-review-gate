- Retarget seventeen workspace-alias fixtures across checkpoint, native-session,
  wave capture, and landing cases onto genuine directory links so they run
  natively on Windows: one shared helper plants a real junction on Windows,
  where unprivileged default directory-symlink creation reproducibly fails
  EPERM, and the unchanged ordinary POSIX directory symlink elsewhere,
  verifying each planted link through lstat symbolic-link identity and exact
  realpath to its target before the case proceeds. Each case keeps its
  existing refusals, identity checks, and teardown unchanged, and Windows CI
  schedules all seventeen titles through exact anchored coverage filters.
