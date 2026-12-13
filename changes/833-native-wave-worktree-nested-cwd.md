- Assert the exact native nested cwd in the wave worktrees fixture.

  The `worktrees — nested requested cwd is preserved` case captured a
  repository from `src/lib` and then judged the worker's effective cwd
  with a hard-coded POSIX spelling:
  `ok(worker.effectiveCwd.endsWith("src/lib"))`. On native Windows the
  worktree is created successfully, but `createWorkerWorktree` resolves
  the effective cwd as `join(worktreeRoot, relativeCwd)`, so the real
  path carries backslash separators and the suffix predicate failed
  after the successful creation. The case now asserts strict equality
  against the same native join the production code performs:
  `join(worker.worktreeRoot, "src", "lib")`. That is stronger than the
  replaced root-prefix and suffix predicates because it pins the whole
  path at once on every platform, and it introduces no path
  normalization. The independent slash-form Git-relative assertion
  `capture.discovery.relativeCwd === "src/lib"`, the real directory
  stat of the effective cwd, and the clean-teardown `removeWorktree`
  call stay unchanged, and the sibling controls
  `nested effective cwd created when no files tracked there` and
  `clean worktree is removed successfully` keep their existing
  coverage untouched. This is a test-only fixture correction; no
  production worktree code changed.
