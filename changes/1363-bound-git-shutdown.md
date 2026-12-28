- Stop waiting forever for a Git process that does not exit after it is killed.
  Review checkpoints, worker candidates, salvage, conflict merges and
  continuation checks now give up after 60 seconds and report
  `cleanup_unconfirmed`.
  - The failed step is not retried beside a process that may still be running.
    Folders it may still use are kept, with a few exceptions listed in the
    recovery guide.
  - Until such a process exits, worktrees of finished subtasks are kept, and a
    session that closes keeps the folders of landed subtasks and names them.
  - Salvage no longer misreads new files whose names start with `:`.
  - Salvage commands now stop after 10 minutes and a conflict merge after 5
    minutes. Neither had a limit before.
