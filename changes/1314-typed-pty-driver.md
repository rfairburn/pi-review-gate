- Run the native MCP terminal test without Python. It now uses a shared typed
  test helper on the pinned terminal library, which confirms that the program
  it started has exited before the test ends.

  `tests/test-pty.test.ts` covers the helper on Linux and Windows:
  normal exit, a failure right after start, timeouts, and programs that ignore
  hangup and termination signals.
