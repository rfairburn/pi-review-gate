- Stop waiting forever for a Git process that does not exit after it is killed.
  Review checkpoints, worker candidates, salvage, conflict merges and
  continuation checks now give up after 60 seconds and report
  `cleanup_unconfirmed`.
  - The failed step is not retried beside a process that may still be running,
    and any temporary folder it may still use is kept and named.
  - A session that closes keeps the folder of a landed subtask if a Git process
    may still be using it.
  - Salvage no longer misreads new files whose names start with `:`.
  - Salvage commands now stop after 10 minutes and a conflict merge after 5
    minutes. Neither had a limit before.
