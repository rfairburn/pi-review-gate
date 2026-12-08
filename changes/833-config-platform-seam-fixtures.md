- Test-only, no product change: the seven `loadConfig` discovery cases in
  `tests/config-path.test.ts` now expect the discovery string the resolver
  seam actually returns under an explicit `platform: "darwin"` — the
  fixture's host-native home prefix kept verbatim and the remaining segments
  joined with `posix.join` from `node:path`. On a Windows host these
  expectations were built with the host `join`, so each case compared a
  backslash-joined path against the forced Darwin POSIX path and failed on
  separator form alone, while the same case passed off Windows. Each fixture
  now builds its path from one shared segment list: the physical file, still
  written and cleaned up through the host join, and the expected discovery
  path, joined through one small test-side helper rather than through the
  production resolver. The seven cases are Pi-agent default discovery, the
  implicit `PI_CODING_AGENT_DIR` agent directory, the compatibility fallback,
  the default winning when both candidates exist, a present primary directory
  that cannot be read as config still being selected rather than bypassed,
  the removed location losing to the fallback, and an empty override falling
  back to discovery. Physical fixture paths and
  cleanup, the forced `platform: "darwin"` seam, explicit overrides, the
  negative never-discovered and undefined-path assertions, the
  unreadable-config warning, built-in defaults, precedence, and identity
  controls, the Windows drive-form and tilde-backslash string checks that pin
  native and foreign separator forms, every test title, and the absence of
  skips are unchanged, and off Windows the host join and the POSIX join are
  the same function, so those expectations stay byte-identical there. The
  dangling-primary-symlink case keeps its fixture and its assertion exactly
  as they are and remains a separate native failure of its own: creating a
  symlink is not permitted for the unprivileged test account, which is
  unrelated to separator form. Production resolution, the resolution seam,
  the mode tests, and every CI lane are untouched.
