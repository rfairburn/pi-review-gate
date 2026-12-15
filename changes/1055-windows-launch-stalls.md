- Keep the Windows session host responsive while it prepares a Claude Code or
  Codex launch. The fixed Windows permission helpers now run as awaited child
  processes instead of synchronous ones, so terminal input, roster updates,
  and cancellation keep being handled while a helper works.

  Measured on a Windows host, native MCP staging froze the host for about
  4.4 s per Claude launch and 2.8 s per Codex launch, the Codex startup
  catalog for another 1.8 to 2 s, and MCP cleanup for 1.2 to 2 s. Each
  review-lane directory creation froze it for 0.45 to 1.5 s on every launch,
  and the Claude executable trust proof for 0.65 to 0.8 s. The Claude
  attach-route store's directory and file proofs froze it for 0.4 to 0.85 s
  each. With this change those stages block the event loop for under 15 ms
  each. Their wall time is unchanged.

  - Every permission and identity check still runs, in the same order, with
    the same helper script, timeout, output bound, and fixed refusals. Nothing
    is cached, batched, or skipped.
  - A Stop or shutdown during an awaited step still launches no provider, and
    the artifacts staged so far are removed through the same identity-checked
    cleanup. Host disposal now waits for those removals to finish.
  - Pi launches were already free of these helpers and are unchanged.
  - Two synchronous helper calls remain, each about one helper run: removing
    a staged Codex startup catalog when its row is stopped, and creating the
    Claude attach-route store directory the first time under a new state
    root.
