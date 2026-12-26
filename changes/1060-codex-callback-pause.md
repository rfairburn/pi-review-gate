- Show `callbacks paused · N missed` instead of a red `callbacks down` after you
  press Esc in a managed Codex conversation. The line clears as soon as you
  continue. Missed results are not replayed; use `SubtasksInspect` to see them.
  Lost connections and stops the host cannot attribute to you still show
  `callbacks down`, and the diagnostics log now names the exact reason. Paired
  hosts, relayed hosts and the Android client show the pause too when both sides
  have this version; otherwise a pause still shows there as before (#1060).

  A `callbacks down` line caused only by a missing sender, for Claude Code as
  well as Codex, can now clear when the host sees the sender return instead of
  waiting for the next managed tool call or successful send. A failed send still
  needs a later successful one.
