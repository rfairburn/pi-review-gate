- Keep a hosted Claude Code session's `bg tasks` and `shells` counts when an
  update is late, instead of showing `unknown`.

  A count that has not been refreshed yet is no longer treated as lost:

  - Output from a running Monitor, such as a watchdog, leaves the task count alone,
    including while a question and its follow-ups are open. A Monitor that expires
    leaves the count at the time its launch set, without waiting for the turn to end.
  - If the host stops being notified about Claude's transcript, it reads on from
    where it was, so work that ended meanwhile is still counted.
  - If part of the transcript can't be read while nothing is running, the counts
    stay at zero through the rest of a foreground turn.

  Counts still become `unknown` when evidence is really missing. The host now
  records which count and a fixed reason code in its private diagnostics log.
