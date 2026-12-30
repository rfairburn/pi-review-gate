- Extract shared Android driver request helpers while preserving lane-specific races.

  Roster and selected-content lanes now use internal helpers for sending against
  driver completion and awaiting replies against completion. Phase checks, selected
  driver re-reads, reply types, STOPPED versus null failures, cancellation scope,
  select ordering, endpoint ordering, and teardown remain unchanged.
