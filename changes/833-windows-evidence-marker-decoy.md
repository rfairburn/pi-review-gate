- Run the marker external-address refusal case natively on Windows. The
  observed files input keeps the literal LF "[... truncated ...]" decoy
  spelling everywhere; Windows writes the real decoy bytes at the
  separator-free bracketed name instead, and also observes that path
  immediately after the LF spelling, so both marker spellings refuse while
  POSIX keeps its exact original file and four inputs.
