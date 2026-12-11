- Spell the explicit fixture commands in the emulated POSIX CLI launch tests
  as slash-separated paths only.

  The `session-host-native-cli-launch` fixtures built configured `command:`
  values with host `join`, so on a Windows host they were backslash-only. A
  launcher constructed with an injected `darwin` or `linux` platform correctly
  classifies such a path as a bare name carrying shell metacharacters, and 13
  titles died at that refusal before their intended assertions ran. One
  test-local helper now spells only those configured command values with
  forward slashes; the host filesystem checks still resolve them to the same
  real fixture files. Every expected canonical-path equality, the
  spaces-in-path and shell-command-string controls, the Windows descriptor,
  shim, and environment cases, and the two unprivileged-symlink titles stay
  exactly as they were. This remains emulated-platform descriptor coverage:
  nothing here runs a real provider on any host.
