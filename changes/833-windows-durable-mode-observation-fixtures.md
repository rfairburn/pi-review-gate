- Test-only, no product change: the seven published-file mode comparisons in
  `tests/durable-write.test.ts` now expect the mode bits the host actually
  reports for a file the durable writers published through their restrictive
  `0o600` request — exactly `0o600` on POSIX and `0o666` on native Windows,
  where Node derives the `stat` mode bits of a writable regular file from its
  read-only attribute rather than from the file's ACL. The single test-local
  expected-result constant is chosen by platform and never recomputed from the
  writer's own result, so it records an observed host outcome without claiming
  anything about Windows access control and without changing what the product
  requests: the writers still request `0o600` by default and still request no
  mode at all for the `useDefaultFileMode` opt-in, which keeps being compared
  against the mode a plain same-directory write produced. The requested-mode
  parity suite, the staged-mode and mkdir probes, the no-chmod expectation, the
  POSIX-only parent-directory case and its existing Windows skip, and every
  content, no-temp-litter, staged-collision ownership, exclusive-create, fsync,
  heartbeat, metadata-preservation, and old-bytes-on-failure assertion are
  unchanged, so the same cases now run natively on Windows with no dropped,
  skipped, or loosened check.
