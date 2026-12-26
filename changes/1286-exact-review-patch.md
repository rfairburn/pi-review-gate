- Give reviewers the exact patch when the worktree snapshot taken before a
  subtask starts times out.

  On a busy machine, most often on Windows, that snapshot could exceed its time
  limit. Every review of the subtask then fell back to Tools only, even though
  Git could still produce the patch from the base commit to the candidate.

  - Each review round now tries the patch again, whatever happened to the
    snapshot or to an earlier round. The review says that the snapshot is
    missing and what that leaves uncovered.
  - If the patch itself is unavailable, the snapshot-failure fallback setting
    applies as before, both On and Off.
