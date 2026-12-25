- Fix settings changes being lost on Windows when another program was reading
  the config file at the moment of the save. The save now tries the final
  rename up to five times, 50 ms apart, checking before each try that the
  write is still allowed. A save that still fails reports the error and leaves
  the old settings in place. This also covers the saved "already run" mark of a
  one-time scheduled task.
