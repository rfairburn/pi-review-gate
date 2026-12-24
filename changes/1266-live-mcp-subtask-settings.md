- `SubtasksStart` and `SubtasksAdd` from Claude Code and Codex now apply changed
  settings the way native Pi does. Before, a task added to an existing group
  still ran on the workers configured when that group started.

  - Worker priority, concurrency limits and review settings read by a call apply
    to its new tasks, to tasks still queued in any group of that conversation,
    and to later steps of running tasks. A running worker is not moved.
  - Changed `maxWorkers` and `maxConcurrent` values no longer need a new
    conversation.
  - Tasks keep the tools and review evidence choice they were admitted with.
  - If the settings cannot be read, the call is refused and the previous
    settings stay in effect.
  - In native Pi, `SubtasksAdd` now refuses new tasks when no worker is
    configured for them, as `SubtasksStart` and the other harnesses already did.
    Before, they were queued with no notice.
