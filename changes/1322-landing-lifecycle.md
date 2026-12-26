- Keep successful subtask landings visible when saving a record fails, and
  warn instead of repeating the landing. Cancelling a continuation now stops
  retry waits promptly. A conflict at the final workspace check wakes the
  orchestrator even when no markers were written. Live tasks that stop without
  an explicit interrupt also report their cancellation.
