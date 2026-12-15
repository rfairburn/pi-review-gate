- Prove the fail-closed uncertain-state persist on Windows runners. A
  `chmod(dir, 0555)` never blocks the save there, so the case now makes the
  existing sidecar read-only with `chmod(statePath, 0444)` on win32: the
  uncertain transition's atomic rename of its owned `statePath.tmp.*` temp
  onto the read-only sidecar genuinely fails `EPERM` at the commit point,
  and the case asserts the exact `code`, `syscall`, `dest`, and owned temp
  source, then restores the writable flag before fixture removal. POSIX
  keeps its directory-chmod `EACCES` control, and the real transport throw,
  the rejection, the absence of the uncertainty notice, and the durable
  `dispatching` record are unchanged. Windows CI schedules exactly this
  title declared in `.github/windows-test-coverage.json`; the rest of the
  file stays in the Linux full suite.
