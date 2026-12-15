- Prove the symlinked browser download-save destination natively on
  Windows, beside the existing ACL staging-refusal case. The
  symlinked-destination case now plants its real-directory alias with the
  shared directory-link helper — a real junction on Windows, where
  unprivileged directory symlink creation reproducibly fails EPERM, verified
  through lstat and exact realpath — so the approval prompt's binding to the
  real location behind the link runs on the Windows runner in the same step
  as the ACL staging-refusal case, which keeps its own selector; every
  assertion, cleanup, and POSIX behavior is unchanged.
- Validate the smoke scratch natively through a genuine directory link. The
  scratch case plants its link the same way, so the runner-owned marker, the
  real-directory refusal, and the evidence-stays-inside-the-scratch
  containment run on Windows in a new exact step, while the runner CLI cases
  keep skipping there by design.
