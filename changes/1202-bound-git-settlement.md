- Stop reviews from waiting forever on a Git process that will not exit.

  When a review's snapshot or worktree diff times out or is cancelled, the wait
  for the killed Git process is now limited to 60 seconds. If the process still
  has not stopped, the review reports `cleanup_unconfirmed` instead of the
  timeout or cancellation. It does not fall back to Tools only, retry
  automatically or count as a pass.

  - If Git stops promptly, timeouts and cancellations behave as before.
  - If new instructions interrupted a worker's review, the worker still applies
    them and shows a warning about the unconfirmed process.
  - If an interrupt runs into a stuck Git process while stopping a worker, it is
    reported as failed instead of acknowledged, and nothing is merged.
