- Extract remote Saved result normalization and fixed notice mapping into a
  stateless module, and move remote Saved read scheduling and shared per-host
  in-flight/queued state into one per-Main operation owner without changing
  request handling, promise timing, entry behavior, ordering, logical proof,
  stale/cancellation fences, or notices.
