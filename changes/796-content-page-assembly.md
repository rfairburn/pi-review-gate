- Assemble chunked viewport, native input, and native copy payloads with one
  shared internal buffer owner instead of three identical copies. Each kind of
  transfer keeps its own header checks and replay rules, and the same transfers
  are accepted or refused with the same error codes as before.
