- Wait for interrupted Git commands to exit before a subtask reports that it has
  stopped.

  Interrupting a subtask while it captured the workspace, prepared or combined
  worktrees, or planned a landing stopped its Git command but did not wait for it
  to exit. On Windows the command could briefly keep the workspace folder open,
  so deleting or renaming that folder right away could fail.

  - If a stopped Git command doesn't exit within 60 seconds, the subtask fails
    and says so. These steps aren't retried or reported as a clean stop, and a
    folder that Git may still be using is kept. If only the final worktree
    cleanup is stuck, a finished subtask keeps its result and shows a warning.
  - A temporary capture folder that can't be deleted at first is retried for
    about a second. If it still can't be deleted, a warning names it.
  - A continued subtask now keeps other work out of the source folder until its
    landing has finished. The lock was released as soon as the landing started.
  - Test-only: the `#824 real owner` test now reports shutdown and detach errors,
    retries removing its folder for a limited time, and names a folder it leaves
    behind (#1306).
  - Test-only: two `#772` tests no longer fail when a baseline capture takes more
    than five seconds. If the prompt returns before the baseline is published,
    they fail at once and show its answer.
