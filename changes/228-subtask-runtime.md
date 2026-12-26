- Show how long each background subtask has been running. Every row in the
  expanded live view now starts with the runtime and state, such as
  `12m34s · running · execute · Diagnose full-suite hang · provider/model`, and
  the collapsed line gives the runtime of each task it names. The time uses the
  same format as `ShellStart` jobs and keeps advancing when no new activity
  arrives.

  Runtime and state stay visible on a narrow terminal. A row that does not fit
  drops the last command, then the reviewers, then the model's provider prefix,
  and then shortens the title.

  When a task leaves the list, its notification gives the final runtime, whether
  it completed, failed, conflicted, or paused. A direct tool result that
  replaces the notification gives it too.

- Count only the time a subtask was active. Queued time counts. Time it was
  stopped before `SubtasksContinue`, and time the application was closed, does
  not. The totals in `SubtasksInspect` and `SubtasksWatch` previously included
  that time and now match the live view.
