- Share common native IO fixture construction between `openInputCase` and
  `openRedrawCase`, and reuse it for equivalent inline native IO setup.

  Test-only: `tests/session-host-network-session-content-host.test.ts` builds
  fresh row-a fixtures through one helper while preserving each test's setup
  order, geometry, modes, optional bounds and authorization, teardown,
  assertions, test names, and behavior. Fixtures with shared, preconfigured,
  timed, custom-host, or multi-row setup stay inline.
