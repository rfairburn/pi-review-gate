- Windows `ShellStart` jobs on the ordinary PowerShell route (unpackaged
  PowerShell 7 and Windows PowerShell 5.1) now pass the command to the
  wrapper as data and parse it only after job-object ownership is established,
  as the Store PowerShell route already did. A command PowerShell cannot parse
  is now reported as an ordinary failed job (exit 1, with the parser
  diagnostic in `ShellLog` and an exit wake). Before, the whole wrapper failed
  to parse, so the job stayed `unverifiable`, its timer and the active-job
  indicator kept running, and `ShellStop` could not clear it.
- A Pi executor whose turn has settled but is still waiting on background jobs
  whose ownership cannot be verified now sends its orchestrator one actionable
  `attention` notification for each blocked episode, even in quiet mode. It
  sends one again if a steered turn finishes and the same block remains. The
  task stays running and fail closed: nothing is reviewed, landed, retried, or
  stopped automatically, and a `ShellStop` acknowledgement or a missing
  launcher PID still does not count as settlement. Recovery remains an
  explicit `SubtasksInterrupt`.
