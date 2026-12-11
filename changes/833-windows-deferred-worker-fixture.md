- Launch the deferred worker fixtures with the host Node executable so Windows
  can run the settlement and cancellation tests.

  Starting the `.cjs` file directly fails with `spawn EFTYPE` on Windows. The
  settlement test then waits for workers that never reach landing. Both fixtures
  now pass the same script to Node as an argument. The release gate, protocol,
  worker budget and lease assertions, deadlines, and production launch behavior
  are unchanged.
