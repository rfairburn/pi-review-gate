- Keep the same bounded UTF-8 prefix regardless of JSONL input chunk boundaries.
  After a character is dropped, later input is still counted but cannot be
  spliced into the retained text; `clear()` and `set()` still reset the
  accumulator.

  A new regression covers whole and split `ab🙂ignored` inputs, byte totals,
  truncation, and reset behavior, with whole-file Windows coverage.
