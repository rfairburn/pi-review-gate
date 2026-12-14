- Run four more `session-host-native-cli-instances.test.ts` cases and
  four `session-host-native-codex-owned-manager.test.ts` cases natively
  on Windows CI. Every pinned case keeps its exact title, its POSIX
  signals, results, deadlines, status reporting, privacy, and row
  ownership unchanged; each adds only a real-`process.platform` branch
  that asserts what the same manager code genuinely does on a Windows
  owned PTY handle, where grace has no signal at all.
- CLI: the three-backends case now asserts the host-native Pi argv
  natively — Windows the exact `process.execPath` file with the exact
  `harness.piExecutable` prefix plus both `--extension` path pairs,
  POSIX the unchanged direct-CLI descriptor — beside native rows that
  own no status registration, which the case never fakes.
- CLI: the settlement and provider-failure cases prove the same
  bounded owned stop ladder with no PTY signal on Windows. After the
  unconfirmed-stop refusal, a confirmed stop, and a manager shutdown
  with a pending provider or a live sibling, the case invokes the
  operation, proves the child still live with zero kill calls, and
  delivers the child's own `emitExit(15)` inside the grace window as
  the causal stop evidence — no sleep, and the pending-provider
  timeout stays. The hung row gets exactly one zero-argument `kill()`
  and stays live until its late explicit exit; graceful rows assert
  no kill before or after. The fake PTY now records each `kill()`
  call's real argument count, so a Windows run can never claim a
  POSIX SIGTERM/SIGKILL sequence it did not send.
- CLI: the #919 leaves-a-regular-file case gains a Windows exception
  for the under-file spelling. The Windows kernel reports
  `statSync(join(file, "under"))` as `ENOENT`, not POSIX `ENOTDIR`, so
  the exact-ENOENT preflight in `isWorkspaceDirectoryMissing` answers
  positively and `refuseMissingWorkspace: true` yields the typed
  `isMissingWorkspaceRefusal` with the same timeout and an unchanged
  roster instead of the ordinary error row; the case asserts the
  exact stat code, then the typed refusal for Pi, Claude, and Codex,
  then the original ordinary error-row assertion for that same path
  with the control explicitly false. The regular file, the
  inaccessible path, every POSIX case, and the exact row count, bytes,
  and zero provider calls/children are unchanged.
- Codex: the four owned-backend stop cases await the existing lease
  stop request exactly once, prove the TUI still live with zero kill
  calls during Windows grace, and settle it with its own `emitExit(0)`
  inside grace, preserving independent backend settlement and force
  history. The SIGTERM-only and fencing cases invoke shutdown first,
  prove live-and-no-kill after one `setImmediate`, and then exit the
  first graceful PTY (SIGTERM-only) or both PTYs (fencing) — so the
  only force evidence left is the backend's own report and one row's
  backend force attempt never taints a sibling. The existing
  `exitsOnForcedHandleCall` is armed only on the deliberately forced
  PTY, and the forced escalation is asserted by actual argument counts
  `[0]`, never by a synthetic `SIGHUP` signal name.
- Windows CI selects exactly these eight titles with exact anchored
  patterns — the four CLI titles extend the existing
  `session-host-native-cli-instances.test.js` step and the four Codex
  titles run in one new step — and the coverage manifest declares the
  same titles and patterns; the existing CLI titles, both files'
  classifications, and all other selections are untouched. No product
  code changed.
