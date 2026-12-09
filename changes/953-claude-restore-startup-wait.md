- An automatic startup restoration of one exact remembered Claude conversation
  now waits, on Linux, macOS, and Windows, when its fresh trusted inventory finds
  that conversation still open as an interactive Claude session in the same
  recorded workspace. The fresh trusted read is each platform's own — the POSIX
  background-job inventory, or the Windows same-profile job read — and the wait
  around it is shared: one notice, one cadence, one bound, one cancellation. The card keeps its own row, id, position, and title and
  says `waiting to restore` on its status line — never `error`, never
  `(unavailable)`, never a claim that the old process is gone — with the fixed
  line `Claude still reports it open` as its own row directly underneath, drawn
  collapsed or expanded and complete at both production card widths (35 columns,
  and the 34 the scrollbar lane leaves). The host re-runs its own fresh, trusted
  inventory read about every 5 seconds, one check at a time and never beside
  another check for the same row, for at most about 45 seconds per affected row.
  A check that positively reports the conversation no longer live hands the row
  the same exact `--resume` it would have composed before; a check that instead
  finds the exact attachable job goes through the existing live-attachment
  admission, with every current route, ownership, and review check still
  applied — on Windows the same protected-binding rearm and direct attach a live
  job always gets, and a closed conversation still re-checks its exact saved slot
  under the original seed before the resume is written. Any other answer — an unavailable, unreadable, or unverified
  inventory, a different workspace, an ambiguity, or the conversation still open
  at the deadline — ends the wait with the bounded unavailable row and its
  existing manual **Retry**, and never falls back to a `--resume` the host
  cannot prove. Each recheck re-runs that platform's whole admission — the exact
  executable, environment, workspace, and session, and on POSIX the executable's
  observed identity — rather than carrying a cached route or inventory selection
  through the wait. The bound is monotonic: no check starts past it, a check still
  running when it arrives is ended, a check that cannot be interrupted is never
  waited out, and a late answer is never handed to the launch machinery. A delayed
  answer is also admitted as freshly as a first one: the configured executable is
  re-resolved on both sides of every delayed platform read, the read carries the
  row's own cancellation, and a delayed attachment re-reads the saved route it
  would reuse, so a row that was stopped or retargeted mid-recovery writes nothing. Only automatic startup restoration opts in:
  a deliberate New, a manual Retry, a blocked or ambiguous restore, Codex, Pi,
  and every healthy startup are unchanged, and the wait adds no new
  affordance, setting, or network surface. While a row waits, the rest of the
  restoration and the whole sidebar keep responding, and the row's eventual
  answer updates only that row and never the active selection. Quit cancels an
  outstanding wait at once, and a late answer after a cancel or an expiry starts
  nothing.
