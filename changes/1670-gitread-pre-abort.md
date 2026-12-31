- GitRead now rejects already-cancelled requests before launching Git, avoiding
  an unhandled child error when the executable is missing.
