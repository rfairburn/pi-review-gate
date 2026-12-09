- Keep exact-LF Git landing tests independent of Windows Git defaults.

  Test-only, no product change: the sixteen audited disposable Git landing
  fixtures that assert exact landed bytes now pin `core.autocrlf=false` in
  their own repository config. Git for Windows sets `core.autocrlf=true` in
  system config, which a fixture's redirected `HOME` cannot isolate, so a
  fixture could land CRLF bytes while its own byte checks expect `\n`.
  Pinning the value locally makes each fixture state the endings it expects.

  Unchanged: every assertion, expected byte, test title, and Git object; the
  deliberate line-ending controls in `tests/landing-line-endings.test.ts`;
  `initGitRepo` and its other callers; and all product code and CI.
