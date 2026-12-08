- Test-only, no product change: the shared salvage controller fixture in
  `tests/salvage.test.ts` now launches its synthetic `.cjs` worker through the
  host Node executable (`command: process.execPath` with
  `execution.args: [executor]`) instead of executing the shebang script
  directly, which native Windows cannot spawn — the worker never started, so
  the salvage cases where attached-HEAD checkpoint failure with a retained
  dirty worktree lands the actual worker work, and one explicit force-merge
  materializes text conflicts and lands clean paths, spent their whole wait
  budget on `worktreeFileVisible(dirty.txt)` instead of exercising salvage.
  The fixture also pins its own repository to `core.autocrlf=false`, because
  the wave replays the source checkout's effective line-ending configuration
  and an ambient Windows `core.autocrlf=true` would otherwise land worker
  files with CRLF and turn the pre-existing literal byte and conflict-marker
  assertions into a report on the runner's Git defaults. The same executor
  script, real Git worktrees, interrupt and force-merge calls, salvage
  provenance, cleanup assertions, and POSIX behavior are unchanged, and
  `salvage — a live writer still blocks force-merge before any salvage` keeps
  its exact refusal, interruption, and settlement. Windows CI runs exactly
  these three cases in the shell lane.
