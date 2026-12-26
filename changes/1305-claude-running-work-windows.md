- Run the Claude test that keeps running work across `/clear`, `/resume`,
  compaction, and a new transcript on Windows. It ran only on Linux, so a
  Windows-only failure would have gone unnoticed. This changes CI test selection
  only; the test and its expected counts are unchanged.
