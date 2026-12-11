- Update the managed Pi fallback to 1.9.1 and align the shipped TUI, native
  UI and browser runtime fixtures, and CI checks. Explicit Pi selection,
  discovery precedence, and minimum supported versions are unchanged.

  Add native codemode to the normal startup tool list for eligible write-enabled
  sessions. Existing read-only restrictions and scoped denials still block
  calls; native Pi prompt behavior is unchanged. Tool search leaves MCP schemas
  that providers cannot declare available only to authorized script calls.
