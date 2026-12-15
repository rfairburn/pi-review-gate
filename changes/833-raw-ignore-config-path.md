- Fix one Windows-only fixture failure in the #833 raw-checkpoint
  controls: the disposable `[core] excludesFile` value embedded the
  raw backslash path of `global-excludes`, and Git config parses
  those backslashes as escapes, so the capture failed with "cannot
  initialize ignore matcher". The interpolation in
  `tests/review-checkpoint.test.ts` is now `${JSON.stringify(excludes)}`
  on every host: it quotes the path and doubles the backslashes on
  Windows and only quotes it on POSIX. No-ignore, global, nested, and
  template behavior, assertions, real Git, environment scoping and
  restoration, and all other fixtures are unchanged; no production
  code changed.
