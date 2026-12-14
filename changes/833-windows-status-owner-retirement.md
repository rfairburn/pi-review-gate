- Prove natively on Windows that the native status owner retires before
  its owned PTY exits. On `win32` the four retirement cases start the
  existing `stop`/`dispose` without awaiting it and, one `setImmediate`
  later, assert the row's hook source is released and its observer
  disposed while the exact owned PTY is still live with an empty
  `killSignals` log and, where a lease is prepared, untouched staged
  files; the child's own `emitExit(15)` then settles the awaited
  operation with the kill log still empty. The Windows stop ladder sends
  no PTY signal inside its grace window, so the boundary is observable
  strictly before settlement; POSIX keeps its unchanged synchronous
  SIGTERM sequence, and no production code, deadline, skip, or existing
  assertion changed. Windows CI runs exactly these four anchored titles
  through its own step; the manifest classifies the file and binds them.
