- Route the external-agent reference guard through the shared pre-cascade
  baseline helpers, removing duplicated comparison logic while preserving
  resource IDs, deep equality, and the exact conflict error.
