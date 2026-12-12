- Report which real editor stage a hosted non-Node ConPTY startup reached when
  the raw-editor readiness fixture times out.

  The native Windows raw-editor fixture's readiness failure could show only
  Pi's launch notice and a record that was empty or missing, so the repeated
  hosted non-Node failures could not be placed between the shell shim,
  PowerShell's script load, and the recorder's own ready publish. In
  `tests/session-host-native-raw-editor.test.ts` the Windows non-Node shim and
  its PowerShell recorder now append fixed markers — shim entered, script
  entered, before ready publish — plus the cmd-observed PowerShell launch
  status, each write silenced so an unwritable witness never prints onto the
  inherited console, to a separate fixture-owned witness under the fixture
  root, and the readiness timeout appends a bounded head of that witness and
  reports the readiness record's state exactly as the failed poll read it:
  missing, present-but-empty, present, or unreadable. A missing or unwritable
  witness is reported as uncertainty, never as proof about a spawn or a
  permission.

  This is diagnostic-only: the exact 30-second readiness bound, the real Pi
  1.9.1 row over the pinned ConPTY, the actual Ctrl+G gesture, the real
  PowerShell console reader, the case titles, every assertion, and the
  settlement and cleanup contract are unchanged; the Node and POSIX recorder
  paths are untouched, and a passing run gains no extra output.
