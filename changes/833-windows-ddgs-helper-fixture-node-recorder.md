- Run the packaged-DDGS-bridge fixture through a real native Windows Node child.

  The `web-network` fixture configures a POSIX-shebang fake Python as the
  DDGS executable and relies on that real child to capture the packaged
  bridge at argv[2] behind production's `-I` flag, drain the request on
  stdin, and return deterministic JSON. On native Windows `spawn` hands that
  file to `CreateProcessW`, which refuses it, so the case failed with
  `spawn ... ENOENT` before any child existed and its real-child coverage
  ran on POSIX only. On win32 the fixture now installs one narrowly scoped
  substitution at the CommonJS `child_process.spawn` boundary — the same
  call-time seam the #992 Git observer forwards through — that matches only
  the fixture's exact fake executable path and re-launches it through the
  host Node executable with a `.cjs` recorder. The recorder receives the
  original argv unchanged as separate arguments after its own script path,
  so Node consumes the script only and never the fixture's `-I`; it drains
  and parses the request on stdin, records the bridge it was given, and
  prints the same deterministic JSON through the same real pipes. The
  substitution wraps only the single measured `runDdgsSearch` call, restores
  the original export in `finally`, forwards every non-fixture spawn
  untouched, and records the observed argv so the test additionally proves
  the seam saw exactly one launch carrying the original `-I` plus the real
  packaged path. POSIX keeps the unchanged Bash fake with no seam. The
  production contract is untouched — configured executable, exact
  `['-I', packaged bridge]` argv, piped stdio, timeout, and the injected
  helper never executing — and no case title, existing assertion, or
  timeout changed.
