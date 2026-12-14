- Settle the two stale `detach` origin human-notice fixtures before their
  harness removes the fixture root. Both failed with `EBUSY` on both Windows
  pins: the observed mid-test `manager.detach()` leaves one executor runtime
  pending — the removal is attempted while that runtime is still unsettled,
  before its executor has even spawned — and no evidence identifies which OS
  handle pins the directory, so none is claimed. The harness now captures
  only the owned runtime promises through the existing test-only private
  `runtimes` seam immediately before the explicit detach, and close — after
  releasing the hold and running the normal manager shutdown and detach —
  bounded-awaits every captured promise with the shared `awaitBounded`
  helper under a finite 8-second deadline before removing the root.
  Rejections and timeouts propagate, and an unsettled runtime retains the
  root instead of forcing removal. The stale-notice timing, the wrapped
  start gate, the exact detach point before finish, and every assertion are
  unchanged; no product code changed.
- Note the related readiness boundary in the overlapping-launch-gate steer
  fixture, the third reproduced cleanup failure in the same file. Its native
  Windows baseline hit `EBUSY` root removal on Node 26 because shutdown
  interrupted the initial Git work before the fake executor started, so no
  runtime was tracked to settle. After all causal-ordering assertions, at
  the end of the successful try and before close releases the hold, the
  test now waits for the executor's real `ready` marker, exactly like the
  next test. The isolated diagnostic showed this lets the actual executor
  launch and settle before a successful removal on both pins; no exact OS
  lock holder is claimed. The causal timing, `finally` cleanup, and every
  assertion are unchanged, and every other case is untouched.
