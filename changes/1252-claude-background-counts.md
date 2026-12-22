- Keep a hosted Claude Code session's `bg tasks` and `shells` counts known instead of
  showing `unknown`.

  Counts now follow one rule: the host tracks everything the Claude process is known to
  be running, and every complete list Claude sends corrects it.

  - Work started or stopped by subagents counts like any other, including a watchdog
    Monitor a subagent runs.
  - Open questions and their follow-ups, Monitor output, and late updates leave the
    counts alone. Work that ends while a question is open is counted right away.
  - A Monitor leaves the count as soon as Claude records its end: it expired, printed too
    much, lost its WebSocket, or was stopped.
  - `/clear`, `/resume`, and compaction no longer reset the counts, because Claude keeps
    background work running through them.
  - After a real loss, such as a refused hook, both counts come back with the next list
    from the main conversation or a subagent. Before, the task count could stay
    `unknown` until a new conversation.

  A command that prints Claude's exact Monitor end notice lowers the task count by one
  until the next list. The host records why a count becomes `unknown`, as a fixed reason
  code, in its private diagnostics log.
