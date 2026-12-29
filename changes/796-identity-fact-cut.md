- Use the same Unicode boundary check for tool protection identity fields and
  quoted text. Identity fields still stop at 256 UTF-16 code units or just
  before a character that would cross that limit.
