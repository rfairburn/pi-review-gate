- Share one Claude SDK replay fixture across three executor adapter tests.

  Test-only: the tool-observation, invalid-parent scope-gap, and structured
  non-media result cases in `tests/executor-adapters.test.ts` now build their
  adapter through one file-local helper instead of three identical stubs. Each
  test still gets a fresh query and adapter, and its messages and assertions
  are unchanged.
