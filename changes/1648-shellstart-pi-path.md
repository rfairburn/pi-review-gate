- Find Pi-installed tools such as `rg` and `fd` in `ShellStart` jobs.

  A command moved from Pi's foreground shell to `ShellStart` could run a
  different system copy or fail with `command not found`. Jobs now put Pi's
  agent `bin` directory first on `PATH`, as Pi's own shell tools do, on Linux,
  macOS and Windows. A `PATH` that already lists the directory keeps its order.
