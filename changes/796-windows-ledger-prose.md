- Correct the notes on which Windows jobs run the `application-command` tests.

  The Windows coverage ledger and a CI comment said the symlink parent case
  failed on Windows and was not scheduled there. The Windows shell job already
  runs it, along with the base directory case. The Windows launcher job runs
  only the base directory case. This changes descriptions only: the tests, their
  filters and the CI jobs are the same as before.
