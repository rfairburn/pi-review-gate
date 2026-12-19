- Return a hosted Claude session to `idle` when its turn is interrupted.

  Pressing Escape could leave the sidebar showing `running`, or `unknown` after
  an interrupted automatic review, until the next turn finished. The host now
  uses Claude Code's `Interrupt` hook.

  - A queued message that starts right after the interruption shows `running`,
    and a delayed event cannot clear a newer turn.
  - Background counts and a subagent's pending question are kept. An interrupted
    review is still not a pass.
  - This needs Claude Code 2.1.335 or later. Older builds start and behave as
    before.
