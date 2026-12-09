- Test-only, no product change: the sixteen audited disposable Git landing
  fixtures that assert exact landed bytes now opt into fixture-local LF with
  `git config --local core.autocrlf false`, overriding the `core.autocrlf=true`
  Git for Windows sets in system config, which a fixture's redirected `HOME`
  cannot isolate, so landing and the byte checks now agree on `\n`. Opted in,
  via `initExecutorFixtureRepo` and the nested file's `pinsCheckoutEol`: the
  parent-history, landed-review, nested and foreign-target, and steering cases.
  Unchanged: `initGitRepo` and its other callers, every assertion, expected
  byte, title, and Git object, the deliberate line-ending controls in
  `tests/landing-line-endings.test.ts`, and all product code and CI.
