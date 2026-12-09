- Test-only, no product change: the two Windows path fixtures now build the host-real artifact each case names, so each exercises the behavior it names on a Windows host instead of failing
  before it starts. In `tests/config-path.test.ts` the case `loadConfig treats a dangling primary symlink as present and never bypasses it to the fallback` keeps a real POSIX symlink off
  Windows and, on a Windows host, a real junction to a fresh owned target that is never created under the same fixture root, because unprivileged ordinary symlink creation there reproducibly
  fails `EPERM`. It witnesses `lstat` present with `stat` `ENOENT`, so no stand-in directory satisfies it, and still asserts the fail-closed precedence: the dangling primary is reported
  rather than bypassed, the compatibility fallback is not loaded, and the unreadable-configuration warning and built-in defaults return. The expected path now matches the forced `darwin` resolver
  spelling, which is unchanged off Windows. In `tests/application-command.test.ts` the case
  `the base directory anchors Windows relative discovery without rewriting absolute spellings` keeps both relative cases and its off-Windows literal drive-spelling decoy probe unchanged, and
  on a Windows host adds an inert exact absolute `codex.cmd` under a sibling of the run directory inside the same owned fixture root, with a same-named decoy in the run directory and on
  `PATH`: the host-owned drive-qualified request returns that exact file, and nothing once only that file is removed, so an absolute request never consults the run directory or `PATH`, while
  the control shows that decoy is selectable for a bare name; neither host reads nor writes a hardcoded system volume. The separate symlink-parent case
  `anchoring keeps a '..' that belongs to a symlinked directory for the filesystem` is untouched and remains a native Windows `EPERM` failure of its own: a junction is not equivalent for
  that symlinked-parent semantic, where the native probe showed the parent collapsed first and a decoy selected. The resolver, discovery precedence, the resolution seam, every test title,
  and the absence of skips, added tests, removed tests, and weakened assertions are unchanged. Both files are now class **a** in the Windows CI coverage contract, each bound to its exact
  enforced `ci.yml#windows-launcher` command: `tests/config-path.test.ts` runs whole there and `tests/application-command.test.ts` runs only the drive-qualified case named above, so the
  native positive control stays enforced while the untouched symlink-parent case is not claimed.
