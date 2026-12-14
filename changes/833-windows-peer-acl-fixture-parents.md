- Supply a genuinely owner-controlled parent to the nine native Windows
  peer-ACL fixtures that run the parent proof first. On the native runner
  the raw `mkdtemp` root is owned by the current account but carries only
  inherited full-control ACEs for System, Administrators, and one other
  principal, with no ACE for the current account, so the real classifier
  refused it as `unsafe-permissions` and those cases failed on the fixture
  before their intended proofs. Each of the nine now creates one fresh
  empty fixture parent inside the same disposable root through the
  existing exact identity-bound Windows directory permission helper
  (`createPrivateArtifactDirectory`); creation installs a protected
  descriptor owned by the current account holding inheritable full
  control for that account, System, and Administrators only, so children
  created inside inherit the right defaults. All real grants, raw
  numeric DACL evidence, reparse refusals, diagnostics, secret ordering,
  no-repair, and cleanup assertions are unchanged, no ACL or assertion is
  relaxed, no object outside the freshly created disposable fixture is
  touched, and every other case keeps the raw `mkdtemp` root. Test-only;
  no production code changed.
