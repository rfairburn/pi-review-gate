- Give reviewers the exact patch when a subtask's worktree snapshot times out,
  whether it was taken before the subtask started or after it finished.

  On a busy machine, most often on Windows, either snapshot could exceed its
  time limit. The review then fell back to Tools only, or did not run, even though
  Git could still produce the patch from the base commit to the candidate.

  - Each review round now tries the patch again, whatever happened to the
    snapshot or to an earlier round. The review says that the snapshot is
    missing and what that leaves uncovered.
  - If the patch itself is unavailable, the snapshot-failure fallback setting
    applies as before, both On and Off.
