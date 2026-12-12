- Build wave-landing recovery fixture paths with the host path API so Windows
  tests reach the intended recovery checks.

  The recovery test helper derived the transaction temp directory by splitting
  the destination path on a forward slash, which never occurs in a host-native
  Windows path. Its temp entry therefore became relative, and manifest
  recovery rejected the fixture at the path-confinement gate before the
  recovery or transaction-artifact check that each case asserts could run —
  the disclosed `Temp for readme.md is not absolute` baseline failure. The
  helper now uses the host `dirname`, byte-identical on POSIX, so the cases
  exercise their intended outcome on both platforms.

  Only that test helper changed. Production path confinement, transaction
  artifact, authentication, and source-identity gates, every assertion,
  fixture permission and symlink case, and the scratch wrapper are unchanged.
