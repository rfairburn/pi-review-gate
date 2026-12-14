Six failure-owned-stop lifecycle fixtures in
`session-host-instances.test.ts` (synchronous output-queue failure, PTY
setup failure, native PTY read error, throwing resume, throwing pause, and
resize with a failing child) now run natively on the Windows runner in the
existing filtered session-instance step. Each asserted a POSIX `SIGTERM`
the real `#runGracefulStop` path never sends there. On Windows each case
binds a registrar shutdown handler before creation and asserts the real
native path: the failed row's own registration receives exactly one
shutdown request, the graceful path records zero kill() calls of any
arity, the acknowledgement never substitutes for the child's real exit
event — the error row, live-process truth, held admission, and untouched
siblings persist until the test's explicit exit — and a healthy sibling at
final shutdown settles only on its own registration's request. No case
needs forced escalation (the failed owner exits inside its grace window,
the sibling on its own request), so no zero-argument `kill()` is asserted
here; the already-scheduled escalation cases keep that. POSIX keeps every
original signal assertion, deadline, and containment check unchanged, and
the coverage manifest declares all eleven scheduled titles with the same
anchored filters the step runs.
