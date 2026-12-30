- Write the executor adapter tests' fake Node scripts through one helper.

  Test-only: 46 fixtures in `tests/executor-adapters.test.ts` now pass their
  source lines to a file-local helper that adds the Node shebang, writes the
  file, and makes it executable, instead of repeating those steps. Fixtures
  written from complete source strings stay inline. The generated scripts, test
  names, assertions, and deadlines are unchanged.
