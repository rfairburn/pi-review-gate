- Pin the exact native and Git root spellings in two #833 fixtures so
  both titles run natively on Windows. The `tests/salvage.test.ts`
  symlink-confinement case now builds its synthetic worker root with
  `resolve("/worker-worktree")`, so the production `node:path`
  confinement compares against the same absolute host path on
  Windows, where a bare `"/worker-worktree"` never prefixes the
  drive-qualified resolution; every raw relative, absolute and
  escaping target and its exact refusal assertion stays unchanged.
  The `tests/wave-repository.test.ts` committed-repo discovery case
  compares `gitTopLevel` and `captureRoot` against the expected root
  as `dir.split(sep).join("/")`, Git for Windows' forward-slash
  spelling of the same realpath'd directory; the actual values stay
  raw under strict equality, and POSIX `sep` is `/` so the expected
  strings are exactly `dir` there. The salvage step and both
  `wave-repository` Windows steps now select these titles with exact
  anchored patterns whose em dashes use the ASCII `\u2014` escape,
  declared beside them in the coverage manifest. No production code
  changed.
