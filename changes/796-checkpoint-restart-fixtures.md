- Share one fresh-process launcher across the four checkpoint restart tests.

  Test-only: in `tests/git-checkpoint.test.ts`, the restart tests start their
  child Node processes through one file-local helper, and the two tests that
  reload a record from its compact descriptor share one child script. Each test
  still starts its own process and keeps its fixtures and assertions.
