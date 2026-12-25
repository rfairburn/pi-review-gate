- Show which worker has each task in `SubtasksInspect` text, for Pi and for
  native Claude and Codex conversations. Until now it named a worker only for
  tasks started on a chosen model. For the rest, an orchestrating model had to
  wait for a `SubtasksWatch` checkpoint or read task files.

  The new `executor:` line uses the same order as `SubtasksWatch` and the live
  widget, including after a failover: the model the worker reported, then the
  recorded selection, then the recorded entry ID. A task with none of these
  shows `executor pending`. `SubtasksInspect` limits the label to 200
  characters and never takes it from current settings. A task with only an entry
  ID can therefore read differently in `SubtasksWatch` and the widget, which
  still look that ID up in settings.
