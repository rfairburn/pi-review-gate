- Fix three GitRead test fixtures on Windows. Store colon-named paths as
  Git objects so searches exercise the literal names rather than NTFS
  alternate data streams. Compare the expected repository root using Git's
  forward slashes without changing the returned path. Have the external
  diff driver write a relative marker so shell parsing cannot strip Windows
  separators. The Windows CI job now runs the colon-path search case.
