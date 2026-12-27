- Notify the orchestrator when restoring a session pauses one of its subtasks,
  instead of leaving the task to be found by inspection.

  The notification says why the task is paused and what to do next. For example,
  a task with an accepted checkpoint says to inspect it and force-merge it, which
  does not run the worker again. A worker lost in a crash during its first
  turn says whether it can continue, be salvaged, or must be replaced. A task
  with an unresolved conflict says to copy newer edits out before clearing it.

  - Each pause is reported once in Pi, Claude Code and Codex sessions. Restoring
    the session again while the task is still paused does not repeat it.
  - If the session closes before it can receive the notification, the next
    restore sends it.
