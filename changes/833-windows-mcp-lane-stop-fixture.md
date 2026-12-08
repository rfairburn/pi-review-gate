- Test-only, no product change: the synthetic PTY of the native MCP lane
  fixture in `tests/session-host-native-mcp-lane-instances.test.ts` now models
  the pinned PTY's forced owned-handle operation. Its `kill` cooperated only
  with an explicit `SIGTERM`, while the manager's Windows stop ladder
  escalates with a no-argument `kill()` because the public Windows kill takes
  no signal argument, so a stopped synthetic child never produced its own exit
  event. The fake now ends itself on a genuine no-argument call, without
  claiming any POSIX signal for it: an explicit `kill(undefined)` is not that
  call and still changes nothing, and an already-exited child never exits
  twice. This is the fixture's only semantic change — the class had no
  deliberate never-exits mode and no case relied on a child that ignores its
  stop. The three lane cases that stop a row and assert that row's actual exit
  — `a pre-proof catalog is never served by a lane revoked or stopped before proof`,
  `an exact-run revocation ends both the call context and the run scope, terminally`,
  and `lanes are per row: one row's proof or stop never reaches another` —
  keep their exact titles, expectations, lanes, proof and revocation checks,
  artifact-cleanup assertions, and fixture cleanup, and now wait on the same
  owned-handle exit the stop ladder performs there. The real `#911` transcript
  witness readers, the `SIGTERM` cooperation every instance already had, the
  cases that pin their stop to another platform, every deadline, and the POSIX
  path are untouched, as are the controls
  `an unwired manager arms nothing and its launch request is unchanged` and
  `the real broker accepts the manager's lane endpoint and the source is gone after exit`.
