- Test-only, no product change: the routine-save write-inventory case in
  `tests/background-controller-persistence.test.ts` now builds its expected
  restore write set with host-native paths, so the exact sorted set is the
  manifest, the authenticated membership index, and the 32 migrated window
  archives, compared with the observed native writes without normalizing either
  side or allowing extras. The case still verifies that the evicted settled
  archives are reused byte-for-byte, that a top-off writes only the manifest,
  and that a settlement writes exactly one new archive plus the manifest.
  Windows CI now runs this case beside the existing native persistence cases.
