- Keep tasks queued in the test "the staged form adds to an existing group and
  inherits its immutable kind and workspace". Incidental Git capture probes
  from a dispatched task can race workspace removal on Windows; the exact lock
  owner was not established. The test covers admission, not execution, so it
  now sets `maxWorkers` to 0, asserts the added task is `queued`, and removes
  its workspace only after shutdown and detach.
