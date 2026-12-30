- Decide in one place whether a native Claude or Codex launch uses the plain
  default target: the built-in target id and command, with no configured args
  or environment. Windows Claude attach routing, the Claude inbox check, and
  the Codex callback check now share that rule instead of three copies. When
  each check runs, and the reason reported when one declines, are unchanged.
