- Pin the host-reported config mode across external-agent settings
  replacement. Windows chmod is advisory for a writable regular file, so
  the rename/edit/delete round-trip now records the mode the host reports
  after its `chmod(0600)` setup — `0666` on Windows, `0600` on POSIX —
  immediately before the save and requires that same observed mode after
  the atomic replacement, with no ACL or Unix-privacy claim on Windows.
  Every data, identity, and latest-unrelated-definition assertion is
  unchanged. Windows CI schedules exactly this title declared in
  `.github/windows-test-coverage.json`; the rest of the file stays in the
  Linux full suite.
