- Share one fixture between the native backend and native question tests.

  `tests/session-host-native-backend.test.ts` and
  `tests/session-host-native-question.test.ts` each kept their own copy of the
  prerequisite checks, synthetic environment, candidate staging, PTY
  observation, and cleanup. Both now use
  `tests/helpers/session-host-native-pty-fixture.ts`, so a fix there reaches
  both. The test cases, their assertions and deadlines, and when they skip or
  fail are unchanged.
