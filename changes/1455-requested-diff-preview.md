- ApplyPatch now uses one shared limit and clipping function for the requested
  patch and per-operation diff previews in its result details. Behavior is
  unchanged: previews keep the first 4000 characters, longer ones end with the
  same truncation marker, and the full patch is still applied.

  New tests cover previews at and just over the limit for successful calls,
  failed calls and individual updates, and also run on Windows.
