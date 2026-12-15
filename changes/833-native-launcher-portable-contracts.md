- Run the twenty-five persistent launcher contracts in
  `tests/launcher.test.ts` natively on Windows. These cases launch the
  genuine production Windows implementation: the Node helper that
  `scripts/pi-review-gate.cmd` hands every launch to, executed as
  `process.execPath scripts/pi-review-gate-launcher.cjs` with shell-free
  spawning, mirroring the pipeline tier in `launcher-cmd.test.ts`. On
  win32 the recording child is a real fixture `pi.cmd` invoking a sibling
  Node script that writes the exact original child environment values (or
  the `unset` sentinel the bash mock would have written) and LF-terminated
  argv bytes into the same capture files, so every original assertion and
  title is unchanged; there is no skip. The npm PATH entry is the Windows
  `npm.cmd` sibling lookup against the shared fake npm package CLI. One
  lazily shared real temporary DDGS venv replaces the bash stub
  interpreter: its directory does not exist until the first normal launch,
  so the product's own provisioning creates the venv and installs exactly
  the pinned wheel there once, every later launch revalidates that same
  environment, nothing is installed machine-wide, and the owned base is
  removed afterward. The management-passthrough case keeps its exact
  no-setup, no-export, and untouched-environment assertions natively. The
  legacy skill alias case plants a genuine existing absolute directory
  junction on win32 — reported by `lstat` as a symlink, proven by an exact
  `realpath` target check, and preserved untouched — where POSIX keeps its
  directory symlink. The five added mode-related contracts keep their
  full original flow, launch diagnostics, captured values, generated
  content, and no-litter checks on both platforms; only the observed POSIX
  mode bits differ, because win32 mode bits mirror just the read-only
  attribute and POSIX permission modes are requested there for parity and
  are no-ops under Windows ACLs. For freshly created paths win32 pins the
  actual host-reported writable mode 0666 for files and directories
  alike, existing paths are compared by their host-reported bits before
  and after initialization, and these pins are stated as host behavior,
  never as Windows ACL privacy evidence; the launcher's real requests —
  0700 per-level `mkdir`, exclusive `"wx"` 0600 temporary creation, the
  explicit 0600 `chmod` before publication, and the settings-persistence
  0600 fallback with its requested temporary mode — stay proven by
  narrowly scoped single-line source-contract checks against the
  production files, with no fabricated modes and no production change.
  The agent-directory-not-writable refusal stays genuine rather than
  simulated: POSIX keeps the unchanged 0500 chmod and win32 applies one
  non-inheriting `icacls` deny-write ACE for the current numeric SID to
  exactly that case's one freshly created, owned, empty agent directory
  through the shared `tests/helpers/windows-fixture-deny.ts` operations,
  always removed in `finally`, with the identical exit status, temporary
  file diagnostic, and no-leftover assertions on both platforms. POSIX
  keeps the actual bash mocks, the `scripts/pi-review-gate.sh` invocation,
  and every original assertion and chmod/mode unchanged. The twenty-five
  titles are anchored in the Windows launcher job and declared in
  `.github/windows-test-coverage.json`; the file's ensure-ddgs bash,
  umask, and genuine dangling-symlink cases remain Linux-suite only.
