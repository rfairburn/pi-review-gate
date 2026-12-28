- Watch one background task without hearing about its siblings. `SubtasksWatch`
  now accepts an optional `taskId`, in Pi and in Claude Code and Codex sidebar
  sessions.

  The checkpoint reports only that task, plus a count of the other active tasks.
  Only that task's own events match or cancel the watch, so a sibling finishing
  no longer ends it. Task watches run alongside each other and alongside a watch
  on the whole execution, which works as before.
