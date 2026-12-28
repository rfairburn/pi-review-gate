- Stop waiting forever for a Git process that does not exit after it is killed.
  Review checkpoints, worker candidates, salvage, conflict merges and
  continuation checks now give up after 60 seconds and report
  `cleanup_unconfirmed`.
  - Nothing is retried beside a process that may still be running, and any
    temporary folder it may still use is kept and named.
  - Salvage commands now stop after 10 minutes and a conflict merge after 5
    minutes. Neither had a limit before.
