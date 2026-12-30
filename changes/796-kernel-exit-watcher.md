- Share one kernel exit watcher between the native Main and POSIX launcher test
  harnesses instead of keeping two copies of the same state machine. The
  launcher harness still requires its pinned interpreter, working directory, and
  confined environment; registration, exit and error handling, deadlines, and
  stop escalation are unchanged.
