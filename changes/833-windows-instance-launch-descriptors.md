- Strengthen the real session-instance launch and owned-shutdown cases in
  session-host-instances.test.ts and run all five natively on the Windows CI
  runner under exact-title filters. The two launch cases assert the complete
  platform-native launch descriptor instead of a sliced prefix: Windows runs
  the canonical Pi CLI through the host Node executable with the CLI first,
  POSIX execs the canonical CLI directly, and both carry exactly the reporter
  and gate extension pairs followed by the exact model tail (or no tail). The
  three lifecycle cases assert the same bounded shutdown ladder with no PTY
  signal on Windows: a well-behaved child settles on its own exit event during
  its own registration's graceful request with zero kill calls, an
  unresponsive child is forced exactly once by the owned handle's
  zero-argument kill() and confirms its exit only after that call, and a child
  that never settles keeps its profile admission and stays in the reported
  remaining ids. The fake PTY now records the real argument of every kill()
  call, so a Windows run can never be reported as a POSIX SIGTERM/SIGKILL
  sequence; those POSIX sequences stay asserted by the Linux full suite. Test
  and CI coverage only; no product change.
