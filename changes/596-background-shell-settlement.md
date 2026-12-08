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
  stays quiet while the executor is working on a turn or a steer, and sends one
  again if the block ends and returns or outlasts a later turn. The task stays
  running and fail closed: nothing is reviewed, landed, retried, or
  stopped automatically, and a `ShellStop` acknowledgement or a missing
  launcher PID still does not count as settlement. Recovery remains an
  explicit `SubtasksInterrupt`. An interrupt whose status check is cancelled
  by the executor's own shutdown now waits for the child to close, instead of
  falsely reporting that the interrupt failed. It is still acknowledged only
  when that close is observed.
