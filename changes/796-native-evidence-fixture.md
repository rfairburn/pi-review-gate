- Share one evidence-settings fixture across the native review coordinator tests.

  Test-only: `selectEvidence` moves unchanged into the test file's shared
  harness section and replaces the equivalent inline config updates, including
  the restart-recovery fixtures. Updates that also change other settings or
  start from a different config stay inline. Test names, assertions, and
  reviewed behavior are unchanged.
