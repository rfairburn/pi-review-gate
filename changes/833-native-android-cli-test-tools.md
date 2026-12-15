- Prove the two Android release CLI fake-tool cases natively: the unchanged
  CLI spawns pinned build-tools binaries by extensionless path, where a POSIX
  shell fixture could only fail at `TOOL_AAPT2`, so the fixture compiles
  `tests/fixtures/android-fake-tool.cs` with the inbox `csc.exe` into real
  console executables. POSIX, argv, echoes, switches, assertions unchanged.
