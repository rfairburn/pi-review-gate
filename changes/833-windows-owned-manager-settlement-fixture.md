- Test-only, no product change: the four owned-manager settlement cases in
  `tests/session-host-native-codex-owned-manager.test.ts` — manager disposal
  giving every unsettled backend its bounded settlement window, a backend that
  never settles being reported as remaining and never dropped, a backend that
  settles inside the stop window not being reported as remaining, and a backend
  force attempt whose exit and readers are unconfirmed being forced and still
  remaining — opt their synthetic TUI handle into one new, default-off SpyPty
  mode. It answers a genuinely argument-less kill on that handle with that
  handle's own exit event, which is the forced escalation the manager sends
  after its grace window on the platform whose owned PTY handle takes no signal
  argument, so those four cases run their real stop ladder on native Windows
  instead of reporting an always-live synthetic TUI as remaining. The mode is
  per-handle and only those four cases set it: it never fires for an explicit
  undefined argument, for a handle that declared no exit-on-signal, for an
  already-exited handle, or because the row's backend settled, so SIGTERM and
  SIGKILL translation, recorded signal names, never-exit fixtures, the backend
  lease's own stop and settlement witnesses, the POSIX stop paths, and every
  existing assertion, deadline, and case title are unchanged.
