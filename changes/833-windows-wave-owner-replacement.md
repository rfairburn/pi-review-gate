- Recover contended Windows wave-owner publications and wake shell-job
  watchdogs on a verified root exit, so a live controller's heartbeat
  survives an open reader and finished jobs are rechecked promptly.

  When the durable writer's bounded rename retries for `wave-owner.json`
  exhaust on Windows with a contention code while an ordinary reader holds
  the file open, the heartbeat or release now recovers through exactly one
  native replace, issued only after the writer proves the bound directory,
  the existing destination, and the lease's own identity through open
  handles: new opens see the new bytes with no unlink gap while the live
  reader keeps reading the old ones. Eligibility, helper, proof, or
  ownership-uncertainty failures still refuse and report the original
  rename error. If the outcome of the native replace is uncertain, the new
  lease may already be visible even though the write reports failure, and
  staged remnants are deleted only while an open handle still proves them
  this call's file.

  On the ordinary Windows shell route, the watchdog's poll sleep is now an
  event-driven wait on one identity-verified root handle, so a verified
  root exit wakes it once, early; the handle is never re-armed, every
  later iteration and the MSIX route keep the original sleep, and the wake
  runs the same full job-accounting and tree checks in the same order, so
  an exit is never completion. A late Windows stdin write failure after an
  unconfirmed `ShellSend` now records its own bounded failure note; its
  delivery is never claimed.

  Native Windows test and CI coverage now also uses real mechanisms
  instead of stand-ins: genuine Git index staging of symlink and
  long-path fixtures, backup recovery driven by the actual rename with
  the host mode pinned, real hard-killed child lifecycles and ACL
  privacy evidence, skips deferred only on the exact local
  symlink-capability denial while hosted Windows runs the real links,
  and an unconfirmable Codex descendant cleanup that still settles
  fail-closed with its diagnostic retained. No production behavior
  changed for these coverage items.
