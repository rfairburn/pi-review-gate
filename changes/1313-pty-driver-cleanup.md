- Fix a race that could fail the forced PTY timeout test on unrelated changes.
  This is a test-only fix.

  The test's Python driver could clean up a child that had not yet moved to its
  own process group. It then signalled its own group and killed itself. It now
  signals only the child's own group, or just the child before that group
  exists. The test also covers a child that is still in the driver's group.
