- Apply the same parent review rules to landed subtask work in Pi, hosted Claude
  Code and hosted Codex.

  - In Claude Code and Codex rows, independently reviewed subtask changes no
    longer return in the parent's next automatic review. Unrelated parent edits
    stay in it.
  - **Review landed changes** now follows the parent provider's own automatic
    primary review toggle instead of Pi's, and can be changed while any of the
    three is on. Off removes landed changes from the parent review in every
    harness. On keeps landings without a successful subtask review, and holds
    the review while a landing conflict in the parent's workspace is unresolved.
    Defaults are unchanged.
  - A landing is no longer missed when its subtask started before the current
    review opened, for example when automatic review was turned On while the
    subtask was running. If that landing was already reviewed, or the option is
    off, it does not start a review but can appear in the next one.
  - Conflict markers from a landing now always hold later work until
    `SubtasksMarkClean`, even if updating the parent's review record fails.
  - In Claude Code and Codex rows, a turn without tool calls now reports the
    review as deferred while a subtask is still running.
