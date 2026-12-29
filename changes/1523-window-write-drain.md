- Stop a failed review window update from overwriting its own retry. When one
  exchange file can't be written, the update now waits for the writes it already
  started, however slow, before it reports the original error. Previously a late
  write could replace a file in an exchange the retry had already completed.
