- Keep a busy temporary directory from permanently disabling Claude Code
  callbacks on macOS. The host repeats the full check of the same inbox
  socket without waiting for another user turn or resending messages.
  Codex also retries an unreadable workspace check after reconnect so an idle
  thread can regain callbacks once its identity is confirmed.
