- Make three Windows-sensitive tests prove what they claim.
  Test-only; no production behavior changed.

  - The watch checkpoint delivery fixture in
    `tests/background-controller-watch-widget.test.ts` now waits for the
    throwaway repository's Git work to settle before removing its
    temporary root. On Windows, removing the root while Git is still
    finishing can leave a busy or locked directory that fails the run
    itself, so this cleanup race could mask the delivery behavior under
    test — watch checkpoints that steer with a turn.
  - The hosted Pi protocol write-error test "a hosted Pi row still fails
    and stops its owned child on a genuine protocol PTY write error" in
    `tests/session-host-instances.test.ts` now verifies the native
    Windows shutdown request when confirming the failed row's owned child
    gets a graceful stop. A forced PTY kill on Windows need not surface
    as a recorded `SIGKILL` signal name, so the old "graceful because no
    force signal appeared" check could mistake a forced kill for a
    graceful shutdown; the test now proves the graceful request was made.
  - The adjacent unresolved-stop test "an unresolved stop closes the raw
    Pi input seam for both write sources while ownership stays retained"
    in the same file now proves that seam on Windows too: the unresolved
    owned stop is exactly one native shutdown request on the row's own
    registration, and while that stop stays unconfirmed both raw input
    sources — local user writes and protocol replies — are refused with
    no byte reaching the child, while ownership stays retained. As in
    the case above, grace is proved by the request itself, so a forced
    kill can no longer pass as graceful merely because no force signal
    appeared.
