- Keep a Claude Code session's sidebar status at `idle` when you change `/effort`.

  Claude records commands it runs itself as user messages, and the sidebar read
  them as a new prompt it had missed. The status then showed `unknown` until the
  next turn. Those records are now recognized by their markers and leave the
  status unchanged.

  - `/model`, `/mcp`, and `/clear` record themselves the same way and are fixed
    too.
  - Real work still counts: a `!` shell command, a prompt, or model output after
    such a command updates the status as before.
