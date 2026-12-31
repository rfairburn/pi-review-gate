- Isolate the native Claude tool-use replay ledger behind one per-lane owner.

  Spend, expiry, lookup, and bound checks now live in `native-claude-tool-calls`;
  pending correlations, observer verdicts, lane scope, and revocation remain
  with the instance manager. Behavior and public correlation constants are
  unchanged.
