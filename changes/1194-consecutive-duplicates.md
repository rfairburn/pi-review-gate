- Block only consecutive identical tool calls as duplicates, so a script or
  batch can repeat a check after doing something else.

  Reading a file, backing it up, and reading it again now runs the last read
  instead of returning a duplicate error. The same applies to checking Git or
  service status around an operation, or rerunning tests after a fix.

  - The rule is the same for separate tool calls, calls batched in one message,
    and calls inside a `codemode` script.
  - An identical call right after the first is still blocked, with the existing
    single retry after a failure. An identical `ShellStart` or `SubtasksStart`
    is still blocked while the earlier one is active.
