- Locate the changelog-history fixture heading by its actual line ending.

  The `the real repository changelog history is preserved byte-for-byte`
  fixture searched the untouched `CHANGELOG.md` checkout bytes for the first
  history heading with a hard-coded LF terminator, so a Windows checkout
  materialized with CRLF failed `ok(offset > 0)` before any fold assertion
  ran. The locator now accepts the heading's real LF or CRLF ending at
  start-of-line, so the same real-checkout fixture runs unchanged on LF and
  CRLF materializations, and the raw exact-byte comparison of the folded
  blob, the full-history guard, and every other assertion stay independent
  of the checkout's line endings.
