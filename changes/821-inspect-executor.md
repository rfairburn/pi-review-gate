- Show which worker has each task in `SubtasksInspect` text, for Pi and for
  native Claude and Codex conversations. Until now an orchestrating model could
  only learn this from a `SubtasksWatch` checkpoint or by reading task files.

  The new `executor:` line uses the same order as `SubtasksWatch` and the live
  widget, including after a failover: the model the worker reported, then the
  recorded selection, then the recorded entry ID. A task with none of these
  shows `executor pending`. The label is limited to 200 characters and never
  comes from current settings. The scoped task snapshot in a failed subtask
  call shows the line too.
