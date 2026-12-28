- Make shutdown and interrupt cleanup survive rejected durable saves.

  Shutdown now attempts every group save, signals and settles affected workers,
  performs artifact cleanup and association publication, and then reports the
  save failure. The session shutdown hook still persists session state and
  detaches execution tools before surfacing that failure.

  Interrupt still delivers the abort and verifies worker settlement after a
  rejected prerequisite save, then reports that failure to the caller. An
  unverified writer remains failed and unacknowledged, and merge-on-interrupt
  remains blocked when the final state cannot be saved.
  Added focused lifecycle regression tests and native Windows coverage. The
  #1442 pump behavior and scheduler policy are unchanged.
