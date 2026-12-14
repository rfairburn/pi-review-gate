- Run the `session-host-persisted-defaults.test.ts` real-child fixtures
  natively on Windows. Six cases aliased this build's absolute compiled
  directory into a synthetic package root with a real directory symlink,
  which unprivileged Windows cannot create, so the alias is now a real
  NTFS junction on `win32` — verified by `lstat` plus target identity,
  never a copy or a simulated link — and the ordinary POSIX symlink
  elsewhere. The `darwin` override expectation now spells its POSIX
  resolution with `posix.resolve` so it holds on any host, and only the
  relative-override Main case supplies the native `win32` platform
  through `createHarness`'s existing dependency parameter on a Windows
  host, so Main's resolver matches the host startup `process.cwd()`
  while the existing POSIX harness and the distinct absolute POSIX
  control stay unchanged. The child environment now carries a synthetic
  `USERPROFILE` beside `HOME` on `win32`, because `loadConfig`'s
  fallback discovery reads `os.homedir()`, and its `PATH` uses the host
  delimiter with only the Node directory on Windows without importing
  the operator's `PATH`, so no fallback lookup reaches the operator's
  profile or environment. The only operator environment variable it
  passes through verbatim is `SystemRoot`, asserted nonempty and carried
  as the Windows OS prerequisite a real child Node process needs to
  initialize at all. The real PTY children, keys, broker, status,
  late-bound config reloads, role-marker refusals, timeouts, and
  ownership cleanup are unchanged, with no new precedence or product
  behavior. One Windows CI step now runs the whole bounded file, and the
  coverage manifest declares it with its exact native case titles.
