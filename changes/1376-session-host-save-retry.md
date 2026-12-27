- The session host no longer loses a save on Windows because another program,
  such as a virus scanner, briefly has the file open.

  Saving the session list, appearance, shortcut and logging settings, managed
  subtask links, Claude attach routes and the Codex review hook now tries up to
  five times, 50 ms apart, without freezing the interface. A save that still
  fails leaves the previous file in place and is reported as before.
