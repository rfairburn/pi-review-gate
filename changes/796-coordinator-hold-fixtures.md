- Share the one-shot hold fixture across three more native review coordinator
  tests.

  Test-only: in `tests/session-host-native-review-coordinator.test.ts`, the
  cancelled-while-queued, cancelled baseline verification and cancelled
  checkpoint comparison tests now use the existing `captureHold` helper instead
  of three identical inline gates. Where each test arms, waits for and releases
  its hold is unchanged, as are the test names, time limits and assertions.
