- Pin line endings in the Git fixtures that assert exact landed bytes.

  The workspace-target and operation-action tests now set `core.autocrlf=false`
  in their disposable Git repositories so Git for Windows defaults cannot turn
  the LF bytes they expect to land into CRLF.

  Exact-byte assertions, the continuation check that waits for those bytes,
  intentional CRLF coverage, and production behavior are unchanged.
