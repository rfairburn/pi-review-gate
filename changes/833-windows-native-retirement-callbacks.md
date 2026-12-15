- Exercise the real Windows forced PTY exit inside three native-status
  retirement callbacks. The identity, title, and status-integration
  staleness cases now run natively in the Windows shell job: a confirmed
  Stop of the exact row retires its callbacks, the full grace window
  passes with no PTY signal at all, and the forced step is exactly one
  zero-argument `kill()` on that row's own fake PTY, whose recorded real
  argument list distinguishes `[]` from `[undefined]` and whose exit
  event from that call settles the stop as `exited`. In the identity and
  title cases, the other row's PTY receives no kill of any arity. POSIX
  keeps its unchanged SIGTERM grace signal and exit code, and every
  existing observer, registration, capture, lease, and late-hook
  assertion is unchanged. No production code, deadline, or skip changed;
  each scheduled title is declared in
  `.github/windows-test-coverage.json`, and the rest of each file stays
  in the Linux full suite.
