- Match real line endings in the managed-walker source assertions. The two
  CommonJS and one PowerShell multi-line checks pinned literal `\n` between
  adjacent statements, so they failed on a Windows checkout where
  `scripts/managed-generations.cjs` and `scripts/pi-review-sessions-node.ps1`
  are CRLF. Their boundaries now use `\r?\n`; adjacency, indentation, and the
  LF-pinned `scripts/node-generations.sh` patterns are unchanged.
