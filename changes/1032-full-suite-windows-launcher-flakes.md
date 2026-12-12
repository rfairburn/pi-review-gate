- Time the attach-route legacy acknowledgement stage on the monotonic clock
  Node's timers use, and bound it by the timer's own guarantee.

  In `tests/session-host-native-hook-attach-route.test.ts`, "a marked attempt
  whose broker never answers ends inside that ceiling" measured the legacy
  1500 ms acknowledgement stage on the wall clock and required at least 1500 ms;
  CI measured 1499 ms. The relay arms that stage with `setTimeout`, which runs on
  libuv's loop time truncated to whole milliseconds, so measured from any instant
  before it was armed a 1500 ms stage is guaranteed only to exceed 1499 ms. Both
  legs now use `performance.now()` and the legacy bound is exactly that
  guarantee. The relay's stage constants, the marked ceiling, the separate legacy
  wait, and the marked-shorter-than-legacy check are unchanged, and a legacy
  path that ran the marked 1200 ms budget still fails the case.

- Start the native Windows non-Node raw-editor recorder without cmdlet
  auto-loading, so its readiness no longer depends on the runner's installed
  PowerShell modules.

  In `tests/session-host-native-raw-editor.test.ts`, "a non-Node editor program
  receives the hosted row's raw bytes, with no framing text" repeatedly reached
  the PowerShell recorder but published no ready record within 30 s. Timed
  stages on native Windows CI placed the delay at the recorder's first cmdlet:
  with the fixture's private, empty module-analysis cache and 157 runner
  modules ahead of the built-in ones, that one lookup took about 20 s, so even
  passing runs were near the bound. The recorder now uses only the PowerShell
  language and direct .NET calls, including its own JSON encoder and a single
  atomic rename for the ready record, and an otherwise identical instrumented
  run reached readiness in about 0.4 s. The 30 s readiness bound, real ConPTY row, Ctrl+G gesture,
  console reader, exact raw-byte and no-framing assertions, startup witness,
  and the settlement and cleanup contract are unchanged.
