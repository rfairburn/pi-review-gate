- Share one Android controller test harness across the New Session tests.

  Test-only: `CreateWorkspaceControllerComponentTest`,
  `CloneWorkspaceControllerComponentTest` and
  `NativeCreateControllerComponentTest` now take their controller setup,
  teardown, synthetic registry and runtime observations, and refresh from
  `WorkspaceControllerHarness` in its own file. Each test keeps its own hosts,
  capabilities and assertions. Create and clone retain their 10-second runtime-close
  timeout. Native-create overrides only the runtime-close step and still awaits close
  without that timeout, as before the extraction.
