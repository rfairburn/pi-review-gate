- Stop Subtasks tests from failing when another test has a Git repository in the
  checkout.

  "all nine Subtasks* operations produce envelopes that render through the
  expanded callback" captured the live checkout, so a nested repository created
  there by another test file could fail its task before the test steered it. The
  tests in `tests/subtask-result-expanded.test.ts` now capture a disposable
  repository of their own. The rendering and steering assertions are unchanged.

  `tests/subtask-result-collapsed.test.ts`, `tests/execution-tool-batch.test.ts`,
  and `tests/native-text-fields-shared-seam.test.ts` had the same hidden
  dependency and are isolated the same way. Test-only; isolated capture still
  rejects nested repositories.
