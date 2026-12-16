- Check macOS Claude Code callback permissions and identity directly instead
  of rejecting the executable or inbox socket when filesystem timestamps
  change. If a fork interrupts inbox registration and is rejected, the host
  resumes checking the original inbox.
  Codex also retries an unreadable workspace check when connecting or
  reconnecting so an idle thread can regain callbacks once its identity is
  confirmed.
