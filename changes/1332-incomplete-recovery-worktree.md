- Keep the files a subtask already landed when its next continuation was interrupted
  while starting.

  Continuing a landed subtask recreates its worktree. If that was interrupted, the
  next continuation used the unfinished worktree, and its landing deleted the files
  landed earlier while still reporting success. An unfinished worktree is now
  recorded, removed and recreated from the checkpoint. If Git may still be running
  in it, or the application stopped before that was known, the continuation is
  refused and names the folder to check and the marker file to delete.

  A worktree left locked by a stopped `git worktree add` no longer blocks creating
  it again.
