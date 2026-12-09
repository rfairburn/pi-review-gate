- Test-only, no product change: the two manual-review cases that defer a proven
  Git-loss adoption while tracked background work runs and adopt on retry now
  launch their tracked writer as one host-Node child of the test process instead
  of a `sleep` binary, which a native Windows host does not provide. Each case
  starts one detached, shell-free `process.execPath` child with the same
  thirty-second fixture lifetime, tracks the pid that launch actually reported,
  and stops that child through its own handle rather than a remembered pid, so
  the marker-less ShellStart event the case supplies is answered by the
  documented legacy readiness route: the actual child pid on Windows and the
  actual detached process group on POSIX. No job object, descendant coverage,
  or ownership marker is claimed or required. The writer stays positively
  running across the deferred run, and its exit and handle release are observed
  through that handle under a bounded deadline before the retry captures the
  replacement; a later error report such as a failed signal is kept for
  diagnosis and is never accepted as settlement, and an unconfirmed cleanup is
  reported as a test diagnostic rather than discarded. A failed launch now fails
  with the original spawn error as its cause and the cleanup wait is bounded, so
  neither a launch failure nor a stuck child can hold a case open. The deferred
  and retry assertions, the real Git and saved state evidence, the explicitly
  unassessed gap, and both fallback dispositions are unchanged, with no
  production, per-test timeout, skip, or default change and no platform guard.
  Those two cases now also run natively in one new unconditional step of the
  existing Windows shell (Node 24) job, selected by two exact anchored
  `--test-name-pattern` filters — one for the `fallback Off` title and one for
  `fallback On` — and classified as needing a real Windows runner in
  `.github/windows-test-coverage.json`, which attributes the file's Windows
  comparison to the shared fixture-root helper it imports. Only those two cases
  are scheduled: the rest of the file stays in the Linux full suite, because its
  unrelated symlinked-ancestor case is still a native Windows EPERM failure and
  is not claimed here. Retention is scoped honestly rather than promised: under
  `scripts/test-scratch.cjs` an unresolved cleanup refusal makes that wrapper
  retain its invocation root and any artifacts still present, while the new
  Windows step runs `node --test` directly with no scratch root, so that refusal
  hook is inert there and the fixture's teardown still attempts to remove its own
  case root; either way the case reports the writer's state as unknown rather
  than settled.
