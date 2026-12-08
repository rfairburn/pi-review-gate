- Test-only, no product change: the active-correction end-to-end case in
  `tests/subtask-evidence.test.ts` — registered SubtasksInspect exposes
  completed needs_changes findings while the worker actively corrects — now
  names its private fixture directory and its synthetic wave id with short
  identifiers, which adds 31 characters of Windows path headroom to the
  deepest path that case creates: the `.lock` file `git update-ref` writes
  for the create-once candidate ref the lifecycle pins in the wave repository
  while it snapshots the worker candidate. Git for Windows rejected the
  observed 268-character path with "Filename too long", so the
  lifecycle resolved `executor_error` with zero reviews while the case waited
  forever for a correction phase that could never arrive. That case's wait
  for the phase now watches the lifecycle that has to reach it: a lifecycle
  rejected before the phase fails the case with that untouched rejection
  reason; a lifecycle that settles before the phase fails as the broken
  fixture ordering it is and reports its actual status, error, summary, and
  completed review-cycle count; and a wait with neither outcome is bounded by
  a test-only ceiling whose timer is cleared, with the existing release file,
  lifecycle settlement, and ownership-aware worktree teardown still ordered in
  the `finally`. One pure-promise case covers that waiter — early rejection,
  early settled evidence, finite ceiling, and the armed arrival — without
  creating a capture, worktree, executor, or reviewer. The case keeps its
  exact title, real repository, capture, and worker worktree, the independent
  blocking reviewer and its unique finding marker, both completed review
  cycles, the filter, find, and deep-read tool surface, the
  no-final-result-while-correcting and post-settlement durable evidence
  assertions, the byte-exact cycle records, the release-gated correction turn,
  and POSIX behavior. No Git path-length configuration is set and no
  production timeout, setting, workflow, or other fixture changes; this
  corrects one fixture's own path depth and failure witness, not the
  unrelated native path-limit failures elsewhere in the suite.
