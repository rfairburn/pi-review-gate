- Test-only, no product change: the nine `tests/scheduled-image-assets.test.ts`
  cases that recorded a native Windows failure now run natively there with no
  skipped, cancelled, or loosened check, and every one of the 45 case names and
  its original protection is preserved. The four assertions that compared a
  produced managed path against a hardcoded `/` directory prefix now assert
  exact immediate-parent identity instead — the host `dirname` of the produced
  path must equal an independently built `join(...)` of the expected store
  directory — so the produced bytes are compared rather than normalized or
  reinterpreted, and the exact byte, image-content, TUI, and transaction
  assertions around them are unchanged. The mode expectations are now one set
  of platform-chosen test-local constants that are never recomputed from the
  product's own result: exactly `0o600` for a managed file, `0o700` for the
  managed store and per-task directories, and `0o755` for a foreign link target
  on POSIX, and exactly `0o666` on native Windows, where Node derives the
  `stat` bits of a writable file or directory from its read-only attribute
  rather than its ACL. Those Windows values are recorded as reported bits only
  — they are not evidence about Windows access control or privacy — and nothing
  requests a different mode, adds a mode request, or touches an ACL, so the
  existing "loose store is tightened" and "the link target was never chmod'ed"
  witnesses keep their exact POSIX expectations while the no-mutation checks
  additionally compare each real target's own bits before and after the refused
  Save. The two managed-directory rejection cases now build the link the host
  can actually create: a real POSIX directory symlink, or a real Windows
  directory junction, which Node's `lstat` also reports as a symbolic link, so
  both hosts still exercise the fail-closed refusal with the original error
  message, still assert that nothing was written into the foreign directory and
  that the link itself survives, and still use real POSIX directory symlinks
  everywhere else; no junction stands in for a file or `..` link. The
  persistence-failure rollback fixture builds its JSON-escaped path from
  segments the host accepts: the original single segment carrying both a quote
  and a backslash on POSIX (neither character is legal inside one Windows
  name), and legal nested segments on Windows whose joined path still carries
  genuine backslashes that JSON must escape, and it now also asserts the real
  escaped-versus-raw distinction in the landed bytes before the rollback keeps
  the referenced copy and removes only the unreferenced one. The reopened
  unobserved-temp case checks its raw-JSON textual witness against the escaped
  encoding the writer produced rather than a literal-backslash spelling, and
  keeps the parsed-config deep equality, the no-copy assertion, and the exact
  actionable notice. All 45 cases of the file now run natively as one enforced
  whole-suite step of the existing Windows shell (Node 24) job — the new
  "Scheduled-image managed store fixtures with real Windows junctions (native)"
  step — and the file is classified `a` in
  `.github/windows-test-coverage.json` with its nine native cases named there,
  so the manifest contract test pins that real Windows invocation and fails if
  the step, its whole-suite filter, or one of those declared case titles drifts.
