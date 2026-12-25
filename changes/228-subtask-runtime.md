- Show how long each background subtask has been running. Every task row in the
  expanded live view now has an elapsed runtime after the model, such as
  `runtime 12m34s`, in the same format as `ShellStart` jobs. The task's
  completion notification reports the final total, so it stays visible after the
  row disappears.

  The runtime starts when the task first appears and includes queued time. It
  keeps advancing when no new activity arrives, and worker turns, reviews, and
  continuations don't restart it. The compact line, activity lines, and
  failure notifications are unchanged.
