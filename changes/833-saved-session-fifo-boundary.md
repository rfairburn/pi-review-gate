- Check on Windows that the saved-session catalog refuses a directory named
  `s.jsonl`. That portable check was tied to a POSIX FIFO fixture, so it now has
  its own test, and the combined FIFO test skips on Windows with a reason.
