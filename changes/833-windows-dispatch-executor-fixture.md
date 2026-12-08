- Test-only, no product change: the one shared fake-executor launch used by
  every dispatch-card case in `tests/subtask-dispatch-lifecycle.test.ts` — the
  `run-as-binary` fixture that records the exact prompt the transport writes to
  its stdin — is now started as host Node with that script as its argument
  (`command: process.execPath`, execution-role `args: [executorPath]`) instead
  of being spawned by the bare script path. On native Windows a bare `.cjs`
  path is not a spawnable image, so that launch failed with `spawn EFTYPE`
  before any stdin write and the cases then timed out waiting for real dispatch
  records that were never produced; the trusted-executable transport spawns with
  no shell, so no shell wrapper is introduced anywhere. The change is that one
  config helper, unconditional across platforms and shell-free: the recorded
  stdin bytes, the `pi-review-executor-jsonl-v1` protocol and every emitted
  message, the real Git capture, controller, worktree, store, and durable
  dispatch records, the no-I/O byte-identical-tree assertion, the pre-prompt
  failure control's deliberately unresolvable executor selection, every existing
  assertion, exact test title, bound, and deadline, the re-dispatch and
  unsubscribe/cleanup paths, the forced-GC skip gating, and the POSIX shebang,
  mode, and script contents are unchanged.
