- Run three Claude eligibility and outcome controls natively on Windows.
  The Linux and macOS ineligible controls configured their wrapper with
  the host's absolute path, which the simulated POSIX launch platforms
  refuse as a backslash spelling, so on a Windows host the wrapper now
  carries the bare command `claude` and the launch environment's isolated
  PATH bin still resolves it to that very same fixture file — the
  same-file wrapper-target control is unchanged. In the macOS ineligible
  control the real executable stands directly at `bin/claude` instead of
  the default-layout symlink an unprivileged Windows account cannot
  create, because no case there asserts the link identity and no eligible
  macOS launch probes; in the Darwin outcomes control the same versioned
  real file is created and passed by realpath, with no unconsumed
  `bin/claude` symlink, and the versioned-file setup is factored into one
  narrow helper the POSIX layout keeps using. Every decline, exact
  identity and deadline bound, malicious-outcome, and zero-call assertion
  is unchanged, POSIX layouts are preserved exactly, and nothing skips.
  Windows CI schedules exactly the three titles declared in
  .github/windows-test-coverage.json; the prepared macOS default exact
  file-symlink case and the mixed Linux MCP case stay in the Linux full
  suite, where their real symlink and relay prerequisites hold.
