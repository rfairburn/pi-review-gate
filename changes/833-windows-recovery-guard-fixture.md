- Test-only, no product change: the recovery effect-guard suite in
  `tests/background-controller-recovery-effect-guard.test.ts` now names its
  fixture-owned private temp tree with a short prefix, which adds 22 characters
  of Windows path headroom to the deepest fixture path — the wave repository's
  candidate-snapshot ref `.lock` that a force-merge writes while it prepares the
  tracked source — so ordinary Git for Windows accepts it at a representative
  scratch depth instead of rejecting `git update-ref` with `Filename too long`.
  The same suite's barrier waits now watch the operation that has to reach the
  hook: an operation rejected before its hook fails the test with that untouched
  rejection reason instead of waiting forever, an operation that settles before
  its expected hook fails as the broken fixture ordering it is, and a
  hook-arrival wait with neither outcome is bounded by a test-only ceiling. All
  eight cases keep their intent, real conflict, lease, crossing, and failure
  witnesses, revocation and no-mutation assertions, process ownership, and the
  unchanged fixture teardown and cleanup on Windows and POSIX.
