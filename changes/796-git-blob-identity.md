- Consolidate Git blob object ID hashing in one shared leaf helper.

  Checkpoint records and wave landing now use the same in-memory implementation
  for SHA-1 and SHA-256 repositories. Streaming hashes, file-read budgets,
  object-format selection, and landing behavior remain unchanged.
