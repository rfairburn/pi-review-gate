- Spell the configured commands in the emulated POSIX CLI restoration tests
  as slash-separated paths only.

  The `session-host-native-cli-resume-launch` fixtures built configured
  `command:` values with host `join`, so on a Windows host they were
  backslash-only. A launcher constructed with an injected `darwin` platform
  correctly classifies such a path as a bare name carrying shell
  metacharacters, and nine titles died at that refusal before their intended
  assertions ran. One test-local helper now spells only those configured
  command values with forward slashes; the host filesystem checks still
  resolve them to the same real fixture files. The Windows batch descriptor
  and batch TUI cases, the Linux-only attach-route cases, every refusal
  assertion, and all real filesystem evidence stay exactly as they were.
  This remains emulated-platform descriptor coverage: nothing here runs a
  real provider on any host.
