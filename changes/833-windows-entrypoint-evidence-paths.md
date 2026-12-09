- Test-only, no product change: the shared entry-point transmission parser
  `extractBundleDir` in `tests/entrypoint-harness.ts` now recognizes the
  immutable pass-evidence path in the separator form the host actually carries.
  Production transmits that path as the `node:path` join of the bundle
  directory, the `reviews` directory, and the zero-padded review sequence, so
  on a native Windows host its final two segments are backslash-separated,
  while the parser compared a hardcoded forward-slash suffix and returned the
  raw prefix only when that POSIX spelling matched. Every fixture that reads
  review artifacts out of the transmitted bundle therefore failed on separator
  form alone, before it could assert anything about the evidence itself: the
  observed native failures ran through the accumulated-window primary control,
  the same-window and fresh-window review-window identity controls, the
  correction cases that request a later padded sequence, and the tool-only
  evidence cases, across the four entry-point suites that share this helper.
  The expected suffix is now built from the host separator and the host join of
  those same two segments, so the boundary delimiter, both complete final
  segments, and the exact requested zero-padded sequence are still required:
  an evidence path with no suffix, a different sequence, a misplaced or
  truncated final segment, or the other host's separator still fails the
  assertion rather than matching loosely, and no substring or regular-expression
  match is introduced. The returned value stays the untouched raw prefix of the
  transmitted line, so the bundle directory keeps the exact spelling production
  wrote and no path is normalized here, and the assertion now names the
  host-native suffix it expected. The transmission text, the evidence writer,
  the entry-point suites' titles and assertions, their fixtures and teardown,
  the POSIX behavior, and every CI lane are unchanged.
