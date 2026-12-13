- Restore Review Gate's managed tools in Linux and macOS Claude Code sidebar
  rows when `~/.pi` is group-writable, as on a default Ubuntu install with
  umask `0002`. The native MCP relay no longer refuses a group-writable
  ancestor directory; Review Gate's own state and launch artifacts must still
  be private.
- Stop reporting a phantom review change when an untracked file created under
  umask `0002` (mode `0664`) is committed as Git's `100644`. Review now
  compares file modes the way Git records them, so a real executable-bit
  change is still reported.
