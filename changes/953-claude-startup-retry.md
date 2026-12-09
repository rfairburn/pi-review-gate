- Restore saved Claude rows immediately when possible, and reuse the existing
  exact-slot Retry automatically when a startup attempt can be tried again.
  If Claude changes its config during the initial inventory read, discard that
  answer and verify a fresh one without waiting for background Retry.
