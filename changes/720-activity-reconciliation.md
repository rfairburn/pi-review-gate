- Keep Claude task and shell counts independent across Monitor events,
  launch races, large foreground results and automatic compaction. Count
  PowerShell background launches, remove matching local work on a confirmed
  Claude `TaskStop`, and retry incomplete Codex counts even when no new turn starts.
