- Reuse the shared positive Node-entry marker in the session-host launch
  package fixture so the real admission gate stops refusing it on Windows.

  `makePackageFixture` in `session-host-launch` wrote its fake `bin/pi` with
  a literal `#!` line naming the test process's own `process.execPath`. On
  a Windows host that path carries backslashes and spaces, so the real
  Node-entry admission gate
  rejected every launch built on the shared package fixture with the exact
  "does not start with a positive Node-entry shebang" refusal before the
  intended assertions ran, while the sibling fake-pi helper already used the
  accepted marker. The package fixture now writes the same `nodeEntryShebang`
  constant: the standard `#!/usr/bin/env node` form the gate accepts on
  Windows (where the shebang line is never executed and the version probe
  runs the JS entry through the host Node) and the byte-identical `#!` line
  naming its own `process.execPath` on POSIX. Receipt-tracked exclusive
  writes, filesystem ownership, exact environment and argument assertions,
  deadlines, test titles, and the separate explicit lookalike and
  negative-marker probes stay unchanged.
