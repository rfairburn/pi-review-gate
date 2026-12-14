- Test capture and landing modes on Windows without assuming Unix file
  permissions. Compare the capture record and wave directory with files
  and directories created independently on the same volume. Stage the
  executable bit in the worker's Git index so the landing plan sees a
  mode-only change with identical content. Windows CI runs both cases;
  POSIX retains the original umask and chmod checks.
