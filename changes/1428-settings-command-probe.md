- Saving settings now checks worker and reviewer commands the way they are
  started.

  The check for `generic-cli` and `run-as-binary` commands used only the `PATH`
  Pi was started with and accepted a directory as a program. It now uses the
  `PATH` set for the agent and role, and accepts only executable files.

  - On Windows, a `.exe` or `.com` program is found with or without its
    extension. A `.cmd` or `.bat` file is rejected for these two adapters,
    because they cannot start one.
  - On Windows, Pi workers and reviewers need the `pi.exe` or `pi.cmd` file that
    is actually started.
  - A missing Claude Code or Codex CLI still gives a warning and does not block
    saving. How workers and reviewers are started has not changed.
