- Subtasks can now start on a model the agent chooses, if you turn on **Subtask
  model selection** in `/review-settings` → **Subtasks**. It is off by default,
  and calls that don't name a model work as before.

  - The new `SubtasksModels` tool lists the models each role can use, with their
    limits and how many workers are running. `SubtasksStart` and `SubtasksAdd`
    tasks accept one of those names in the new optional `model` field.
  - A task that names a model starts on it immediately. If the model or the
    session is full, or the name isn't listed, the whole call is refused and
    nothing is started or queued.
  - The choice sets where a task starts. It can still fail over, or move if you
    remove its model from the priority list; results then name both models. This
    part may change if it causes problems.
  - Native Pi, Claude Code and Codex behave the same way. Changing the setting
    applies to the next call, even in an open conversation.
  - Editing another computer's review settings needs this version on both
    computers.
