- Run the fresh-session reviewer case's fake Codex CLI as a real child on
  Windows. The case configured `fake-codex.mjs` as the command, which never
  runs natively: Windows cannot exec a shebang script, and `process.execPath`
  with the config args fails because Codex puts `exec` first. On win32 the
  case now configures a sibling `fake-codex.cmd` shim — `wx`-written CRLF
  `@echo off`, `setlocal DisableDelayedExpansion`,
  `"%PRG_TEST_REVIEWER_NODE%" "%~dp0fake-codex.mjs" %*` — and sets
  `PRG_TEST_REVIEWER_NODE: process.execPath` in that one external agent's
  `env`; no PATH or global environment changes. POSIX keeps the executable
  script path. Every argv, stdin, two-fresh-session, stable-bundle,
  telemetry, review-outcome, cleanup, and deadline check is unchanged, and
  Windows CI selects exactly this title.
