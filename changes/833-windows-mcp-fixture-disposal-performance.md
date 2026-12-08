- Test-only, no product change: the shared `withHarness` teardown in
  `tests/session-host-native-mcp-lane-instances.test.ts` now delivers this
  fixture's own simulated child exits on a native Windows host once the test
  body has finished or unwound and the existing fake owned-backend leases have
  settled, so the unchanged real `InstanceManager.dispose()` and this fixture's
  own root removal that follow stop waiting on their bounded graceful shutdown
  window for a synthetic `SpyPty` that can never exit by itself. Only handles
  this harness's default PTY factory created (`harness.spawned`) are involved,
  never an injected, custom, or real one, and the guard leaves the POSIX cleanup
  path untouched. Disposal, its real owned-process cleanup, cleanup ordering,
  error propagation, and every timeout, grace or kill window, product setting,
  skip, and CI entry are unchanged, as are the assertions made during a test
  body and the PTY behavior they observe — explicit stops, forced escalation,
  simulated exits, and rows with no child at all. Existing cases keep their
  titles and coverage. No timing claim is made here: the effect on the file's
  runtime is measured separately.
