- Test-only, no product change: the two application-command fixtures that
  build a multi-entry `PATH` for a simulated non-Windows lookup now join the
  entries with the `node:path` host `delimiter` instead of a hardcoded colon,
  which is the separator the shared resolver splits that lookup on. The cases
  are `PATH discovery keeps first-match order, skips empty entries, and never re-searches for an explicit path`
  and `a supplied base directory anchors relative discovery to the run directory`.
  On a Windows host the two entries are therefore joined with a semicolon, so
  each fixture spells `PATH` the way that host carries it and the first-match
  order, the empty-entry skip, and the relative-against-absolute precedence
  assertions run there instead of collapsing two entries into one directory
  that never exists. Every title, expectation, and other input in those cases
  is unchanged, including the deliberate `"linux"` simulated platform that
  keeps them out of the `PATHEXT` branch, so a Linux or macOS host still joins
  the same two entries with a colon. The resolver, the simulated platform
  argument, the Windows cases with their own semicolon separators and `PATHEXT`
  handling, the symlinked-directory and drive-qualified cases, and every other
  fixture, assertion, and skip in the file are untouched.
