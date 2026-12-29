- Share GitRead per-file patch page shaping without changing patch output.

  The `show(file)` and `diff(file)` paths now use one pure helper for hunk
  metadata, text clipping, and continuation details while retaining their
  existing execution, headers, diff basis, and error behavior.
