- Run three batched line-ending probe cases on native Windows. Fix the
  never-written case's fixture paths for Git for Windows: the two trace2
  basenames and the fsmonitor hook's quoted touch target now use Git
  slash spelling, with nothing about Git's own output changed. Give the
  two instrumentGit cases a Windows Git spawn recorder for the `which`
  and `/bin/sh` shim they cannot use: a scoped, Git-only replacement of
  the CommonJS node:child_process `spawn` property logs each real
  command line in the shim's byte format, mutates the worktree or index
  through a typed callback in the probe's real cwd just before the exact
  `ls-files -s -z --eol` probe, forwards a delayed `rev-parse` after its
  sleep through a real host Node child that exits with real Git's
  status, and restores the property on stop and teardown. The POSIX
  shim, both cases' timings, argv, ordering, and assertions are
  unchanged. Windows CI schedules exactly the three proven titles
  declared in .github/windows-test-coverage.json; the deeply nested
  chunking case stays unscheduled because Git for Windows warns Filename
  too long on its 100-level fixture, a separately deferred issue.
