- Prove the owned error-row stop boundary natively on Windows. The
  error-row manager case "an errored row with an owned, unexited
  original child refuses until its exact exit" now runs on the Windows
  runner, where a graceful owned stop has no PTY signal: the failed
  launch asks exactly that row's own registration for native shutdown
  once, while the owned fake PTY records no `kill()` of any arity —
  before the two `closeError` refusals, across them, and after the
  child's own exit event — so the acknowledgement never substitutes for
  that exit. The stale `busy=false` and zero-count status still cannot
  authorize removal, the registration and profile admission stay held
  until that exit lands and are each released exactly once, and only
  that exact exit makes the row removable. POSIX keeps its unchanged
  synchronous SIGTERM sequence, binds no shutdown control, and keeps
  every ownership, admission, release, and stale-status assertion; no
  production code, skip, deadline, or existing assertion changed.
  Windows CI runs exactly this anchored title through its own step, and
  the coverage manifest classifies the file and binds that title.
