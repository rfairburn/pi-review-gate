- Launch the twelve native Pi fake RPC executor fixtures through the host Node
  executable on native Windows so they run their real settlement, steering,
  and cleanup behavior instead of failing before any child exists.

  These fixtures write a `.cjs` fake Pi RPC child with a
  `#!/usr/bin/env node` shebang and pass it to the adapter as `command`, which
  a native Windows spawn cannot execute: each case failed with a real
  `spawn ... EFTYPE` before the child ran. On win32 the fixture option helper
  now admits the script through the same host-admitted launch path the #971
  fake children in the same file already use, which runs the `.cjs` through
  the host Node executable with the script as the first child argument ahead
  of every adapter flag, so the child sees the same `argv.slice(2)`,
  environment, real pipes, cryptographic settlement receipts and refusals,
  timeouts, abort, steering, and terminal-cleanup behavior the fixtures
  already assert. POSIX keeps the unchanged shebang launch through the same
  narrowly scoped fixture-option helper, and one fixture's redundant empty
  `args` override is subsumed by it. No adapter, reviewer, launcher, or Codex
  launch path changed, and no case title, skip guard, refusal assertion, or
  timeout was altered.
