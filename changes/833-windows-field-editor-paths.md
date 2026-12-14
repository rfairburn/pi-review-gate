- Run the whole field-editor suite natively on Windows. Four cases could
  not: two created fixture directories whose names hold a literal double
  quote pair, which Windows forbids, so they failed in `mkdirSync` before
  any completion; the leading-slash routing case only reaches a leading
  slash through a POSIX fixture path, and the tilde case rooted at `HOME`,
  which `os.homedir()` ignores on Windows. On Windows the two quoted
  fixture names now carry the same quote pair as apostrophes while POSIX
  keeps the exact double-quoted names, and every label, the provider's
  generated outer double-quote pair, the completed disk path with its
  inner pair, the completion provenance, and the typed double-quoted
  values (including the submitted value) stay asserted unchanged on both
  platforms. The absolute case first asserts the ordinary drive-rooted
  native fixture path and an exact `path.resolve` round trip, then drives
  completion from that same prefix's rooted slash spelling on the current
  drive — never a drive or filesystem root query. The tilde case scopes
  `USERPROFILE` beside `HOME` to the fixture home and restores both
  variables' exact values and presence even if field construction or
  disposal throws, so the real user home is never consulted. All 23 cases
  now run as one dedicated Windows shell CI step, and the coverage
  manifest classifies the file with that full-file invocation. No
  production behavior changes.
