- Remove the unused fuzz score from the patch engine so its private helpers
  return only the chunks and line positions they compute. Matching order,
  whitespace and end-of-file handling, errors, and patch output are unchanged.
