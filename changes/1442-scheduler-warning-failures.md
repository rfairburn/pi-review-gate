- Keep starting queued subtasks when a warning about changed settings cannot be
  saved or shown. Before, either failure stopped the whole queue and left an
  unhandled error, even for unrelated subtasks.
  - The warning is still saved before the subtask starts. If it was saved but
    could not be shown, the subtask starts and its activity records the problem.
  - If it could not be saved, the subtask stays queued and a notice says why.
    Other subtasks start. The queued one is considered again the next time the
    queue is checked, for example when another subtask finishes.
  - A scheduled task whose chosen worker was removed still fails when that
    result cannot be saved. The notice now says so, and the queue moves on.
  - When the owner changes during invalid-pin handling, suppress the outgoing
    owner's unsent notice while still finishing saves and wake cleanup. The
    restored owner can still send its own notice.
  - A subtask whose session was closed while its warning was being shown is no
    longer started afterwards.
  - Reopening a session defers queued dispatch and scheduled-route invalidation
    until the saved conflict gates are installed; the restore's final pump still
    performs the normal dispatch or invalidation.
