- Reassemble complete content transfers through one helper in three more
  session content protocol tests.

  Test-only: in `tests/session-host-network-session-content-protocol.test.ts`,
  the paged viewport, multi-message PNG, and tall clipped placement tests now
  use the existing `assembleContent` helper instead of repeating its loop. Tests
  with custom bounds or refused transfers keep their own assemblers. The frames,
  test names, and assertions are unchanged.
