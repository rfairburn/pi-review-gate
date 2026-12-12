- Run the native initial-prompt staging fixture natively on Windows. The
  fixture now redirects the temporary-directory resolver the host actually
  reads — `TEMP`/`TMP` on Windows, `TMPDIR` unchanged on POSIX — and restores
  each original value, including an originally unset one, even when a lease
  cleanup refuses, so staged roots land under the fixture's private parent on
  every host. Three owned-root inventory assertions now expect the documented
  Windows hard-link ownership pin beside the owned payload and prove it is
  that pin through exact entry sets plus bigint device/inode equality on
  no-follow stats, while the POSIX singleton, mode-bit, refusal-retention,
  foreign-byte, and neighboring-root assertions stay exact. These three cases
  now run as a focused native selection on the Windows CI job through the
  standard scratch wrapper. No production behavior changes.
