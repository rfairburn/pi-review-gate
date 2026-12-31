- Share GitRead's child-process supervision across buffered, byte-prefix, and
  paged runners.

  The common lifecycle is now typed and private, while runner-specific output,
  paging, and exit policies stay explicit. Hardened launch behavior, limits,
  diagnostics, and settlement timing are unchanged.
