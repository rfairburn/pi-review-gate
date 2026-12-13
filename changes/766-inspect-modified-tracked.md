- `SubtasksInspect` evidence reads now list a running task's modified tracked
  files that are not yet in a checkpoint, next to the checkpoint's tracked paths
  and the untracked task files. Before the first checkpoint, the tracked list was
  empty even while the worker had edited files.
