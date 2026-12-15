- Prove the Review-settings Auto reconnect wait bound on a real Windows runner.
  The case lost its waited-for attempt by stopping the owner's listener, and on
  Windows that perform's unrelated synchronous protected preference save alone
  outlasted the case's own 2s bound, so the win32 path now closes the exact
  withheld attempt channel instead. It requires exactly one such channel, proves
  it open before the loss and genuinely closed after (`closed` is a Promise, so
  it is raced, never awaited), and leaves the owner listening, so the next
  automatic attempt reconnects with no second re-enable. That one case also
  omits both injected POSIX fixture protection policies, so the genuine native
  ACL policy protects both sides' settings and trust stores. POSIX keeps the
  unchanged listener-stop loss and every assertion, TLS, consent, endpoint, pin,
  owner run, non-replay, and next-save check is unchanged. Windows CI schedules
  exactly this title declared in `.github/windows-test-coverage.json`; the rest
  of the file stays in the Linux full suite.
