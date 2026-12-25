- Keep sidebar clicks and typing responsive on Windows while a Claude Code or
  Codex session starts or adds subtasks. Each `SubtasksStart`, `SubtasksAdd`,
  and `SubtasksModels` call used to pause the sidebar while it looked for
  PowerShell.

  - Pi's `powershell` tool is now offered on every Windows host, as in Pi. If
    PowerShell is missing, Pi rejects the call instead of the tool being hidden.
    It stays hidden on macOS and Linux.
  - `ShellStart` looks PowerShell up once per session and reuses it while the
    file exists, instead of looking it up for every job.
