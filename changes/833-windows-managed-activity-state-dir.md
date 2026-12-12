- Create the managed-activity projection fixture's session-host state
  directory with the production protected creation on native Windows.

  The fixture pre-created the agent directory's `session-host` state
  directory with `mkdirSync` mode
  `0o700`, whose mode bits Windows ignores, and all nine tests failed at
  the shared harness arm assertion with `server-name-refused`. A
  scratch-only pure observer over the existing `readOrCreateServerName`
  seam recorded the real name store's unchanged result for every arm:
  `refused` with reason `unsafe-storage`. On win32 the fixture now creates
  only the as-yet-absent state directory through
  `createSessionHostStateDirectory` and requires `created-protected`, the
  `prepareProductionStateDir` precedent from the native MCP server-name
  test; the same observer over the corrected fixture recorded `created`
  for every arm, and the normal candidate calls the real name store with
  no test seam. POSIX keeps the unchanged plain `mkdir(0o700)` path, and
  the fixture now registers its teardown before creating the state
  directory so a failed protection proof still removes the owned root. No
  assertion, census, isolation, handoff, unknown-versus-zero, or
  real-owner case changed. The file joins the Windows native acceptance
  step and the Windows coverage manifest so the new platform branch keeps
  enforced native coverage.
