- Run the native MCP, settings, message expansion and image terminal tests
  without Python. They share a typed terminal helper that confirms the program
  it started has exited before the test ends.

  `tests/test-pty.test.ts` covers the helper on Linux and Windows:
  normal exit, a failure right after start, timeouts, and programs that ignore
  hangup and termination signals.
