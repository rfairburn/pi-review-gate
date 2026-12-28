- Release a waiting question when its session is replaced by one that cannot be
  identified.

  A new session without a usable identity left the previous session's pending
  questions, notices, and waiting tool calls in memory, so a waiting call stayed
  open until a later session started or ended. They are now dropped right away,
  as with any other session change. A question whose run was already stopped
  also no longer leaves its wait behind.
