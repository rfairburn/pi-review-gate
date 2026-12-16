- Keep a busy temporary directory from permanently disabling Claude Code
  callbacks on macOS. The host repeats the full check of the same inbox
  socket without waiting for another user turn or resending messages.
  If a fork interrupts that check and is rejected, the host resumes checking
  the original inbox.
  Codex also retries an unreadable workspace check when connecting or
  reconnecting so an idle thread can regain callbacks once its identity is
  confirmed.
