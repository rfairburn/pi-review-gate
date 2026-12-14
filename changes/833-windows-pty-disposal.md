- Run six more `session-host-instances.test.ts` PTY lifecycle cases
  natively on Windows in the same anchored session-instance step, beside
  the eleven already scheduled. On Windows every stop goes through the
  existing registrar shutdown handler and the real manager: each graceful
  request is matched to that row's own registration, an acknowledgement
  never counts as an exit, a graceful child settles only on its fake PTY's
  actual exit with zero kill calls, and a forced row records exactly one
  zero-argument `kill()` (`[undefined]`, arity `[0]`) — never a POSIX
  `SIGTERM`. The six prove expected `UnixTerminal` read-error-code
  filtering with listener cleanup, secret redaction (argv, provider env,
  config, bootstrap tokens) when resize and query-write fail, recomputed
  forced/remaining results when a late exit lands mid-shutdown, a pending
  create aborted with no second child and no leaked token, idempotent
  `dispose()` that releases only owned resources and preserves profile,
  workspace, and unknown files, and a fresh dispose-only forced row that
  never re-escalates while its late exit and a new dispose-only child
  still settle. POSIX signals, deadlines, and every original assertion
  stay unchanged, and the coverage manifest declares all seventeen
  scheduled titles with the same anchored filters the step runs.
