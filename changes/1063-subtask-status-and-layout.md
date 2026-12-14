- Make `/subtasks-view` status rows truthful about review and keep the fixed
  subtask and background shell rows from moving under you.

  After **SubtasksContinue**, a renewed review now shows `[reviewing]` with
  that cycle's own reviewers, and the row shows no reviewer segment while
  the executor works. Continuation progress updates the task's review
  status through the same projection as wave progress, and the record is
  scoped to the task generation it was written in, so an earlier cycle's
  reviewers are never republished as current.

  - The reviewer segment shows only when its phase matches the live state
    (`reviewing` with `reviewing`/`confirming`, `running` with
    `correcting`/`confirming`, landing states with `accepted`), so
    `[running]` no longer pairs with a stale `(reviewing)`.
  - The command receipt (`continue delivered`, `steer queued`) stays a
    separate trailing segment. Older persisted review records still load,
    and full history remains available through **SubtasksInspect**.
  - Active subtask rows, expanded and compact, are listed oldest first by
    creation time with ties broken by task ID, so progress, command
    receipts and phase changes no longer reorder them. The omitted-row
    count, the CRITICAL conflict line and the recent-activity feed order
    are unchanged.
  - In the interactive TUI, the subtask and background shell widgets mount
    once and update in place, so they no longer swap positions below the
    editor, and their `⟳` status lines start at the same column. Non-TUI
    (RPC) hosts keep receiving plain line widgets.
