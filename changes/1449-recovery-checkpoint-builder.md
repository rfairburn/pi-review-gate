- Build recovery checkpoints through one shared helper so executor retries,
  finished turns, and restart reconciliation use the same immutable refs and
  NUL-safe changed-path inventories.

  Caller-specific checkpoint IDs, normalization, timestamps, Git environments,
  and the #1403 child-settlement behavior remain unchanged.
