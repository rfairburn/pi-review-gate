- Run the three checkpoint Git-instrumentation fixtures against real native
  Git.

  The parallel-comparison, large EOL-attributed set, and CR-bearing fixtures
  each replaced the checkpoint's Git executable with a `#!/bin/sh`
  `git-wrapper` script. On native Windows `spawn` handed that script to
  `CreateProcessW`, which cannot execute it, so all three failed with
  `failed to run git: spawn .../git-wrapper ENOENT` before reaching an
  assertion: alternate-index isolation, the bounded per-command counts, and
  the EOL and config-drift refusals were covered on POSIX only. Each fixture
  now runs the real Git binary and observes production's own spawn boundary
  through one test-local wrapper on the CommonJS `node:child_process` exports
  object that `runGit` reads on every call. It forwards the exact argv, cwd,
  env, and stdio, returns the real child synchronously, records one entry per
  Git command of the measured operation in that fixture's own repository only,
  and is restored in `finally`; no exit code, stream, or event is fabricated.
  - Each recorded argv string is the one line the wrapper logged per command,
    so the preserved assertions run unchanged on the same real commands: `0`
    `hash-object`, `0` `--eol`, `0` `check-attr` for text/EOL attributes, the
    bounded command count for 2000 attributed files, the retained-payload
    cap, byte-identical live index after arm and compare, and both exact
    refusal reasons for mid-capture `core.autocrlf` and filter drift. Each EOL
    fixture now also fails when it observed no Git command at all, instead of
    passing its bounds vacuously, and the config-drift fixture pins its own
    repository to `core.autocrlf=false` first so the mid-capture write to
    `true` changes the effective value on a host that already inherits `true`.
  - The parallel comparison replaces the wrapper's `sleep 0.1` overlap bias
    with witnessed concurrency: when a real worktree diff launches, the
    launch counts only if its own `compare-index-diff-` copy is on disk and
    each counted earlier launched diff's copy still is, so a serialized
    compare fails that assertion while the eight distinct copies, their
    removal by completion, and the untouched live index stay asserted.
