- Reduce the changelog fragment check for unbalanced inline backticks to a
  yes-or-no predicate by dropping the stripped text that nothing used. Backtick
  pairing, escape handling and diagnostics are unchanged.
