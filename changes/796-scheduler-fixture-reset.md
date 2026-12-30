- Share the scheduler fixture reset prologues without caching runtime state.

  Test-only: `runtimeFixture`, `dispatchFixture`, and `overlapFixture` in
  `tests/scheduled-runtime.test.ts` now use a private helper to reset the
  scheduler runtime, clear `PI_REVIEW_GATE_SCHEDULER`, and return a fresh
  switch state at each fixture's existing setup point. Test behavior and
  environment handling are unchanged.
