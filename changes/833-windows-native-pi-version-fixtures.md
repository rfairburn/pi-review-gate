- Run the four native Windows Pi version-probe fixtures in the Windows shell
  CI job so real shell-free host-Node version probes and their fail-closed
  diagnostics are proven on Windows.

  On a native Windows host each affected `resolveNativePi` fixture failed
  before its probe ever ran. The shared fake-pi helper wrote a `#!` line
  naming the test process's own `process.execPath`, whose backslash- and
  space-bearing interpreter spelling can never be the exact bare `node`
  basename the positive Node-entry gate requires, and the PATH-resolving
  cases joined the fixture bin onto PATH with a hardcoded `:`, so the
  fixture directory was never a PATH entry under the production `;` split.
  The bare-name case then refused that `pi` was not found on PATH, the
  explicit-entry case refused the Node-entry shebang, and the fail-closed
  and minimum-version cases fell through to an ambient PATH shim and failed
  on its opaque shim instead of their probe diagnostics. The shared fixture
  now writes the standard `#!/usr/bin/env node` marker on Windows — the
  exact positive Node-entry form production accepts, never executed there
  because the Windows probe runs the JS entry through the host Node — while
  POSIX keeps the exact `#!` line naming its own `process.execPath`, and the
  three PATH joins use the host path delimiter, so POSIX PATH strings are
  byte-identical. The four cases now exercise the real shell-free probe
  natively: bare-PATH resolution, the explicit Node CLI entry, the
  exit-3/garbage/8 KiB-limit/10-second-timeout fail-closed diagnostics, and
  the pinned 1.0.4 minimum refusal. One unconditional exact-selector step in
  the Windows shell job selects exactly these four titles through the
  standard scratch wrapper under a two-minute step cap, and the Windows
  coverage manifest reclassifies the file as class (a) bound to those
  titles.

  The assertions, process-ownership and cleanup receipts, the real 10-second
  probe bound and 8 KiB output limit, production security gates, the
  launcher, policy documents, and every other case are unchanged — including
  the malformed-shebang, shell-command-string, and missing-PATH refusal
  controls, and the file's independent POSIX chmod/symlink skips, which
  remain Linux-only.
