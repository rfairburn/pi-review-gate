- Test-only, no product change: the one positive combined-catalog case in
  `tests/session-host-native-mcp-lane-instances.test.ts` — construction that
  accepts a 7 MiB `preProofTools` catalog and a 7 MiB `deliveryTools` catalog
  together and then lists both descriptors in full — now supplies the existing
  synthetic Windows managed route on native Windows, the route its neighboring
  Windows receipt fixtures already set. Native Windows Claude has one callback
  path, so a launch whose provider published no managed route has its verified
  delivery receipt revoked before spawn and never advertises the delivery
  catalog: on Windows the case saw `Baseline` alone and failed its
  `["Baseline", "Delivery"]` list while the same case passed on POSIX. The
  route is added to that one positive fixture only, behind the platform guard
  the file already uses, so the baseline-only acceptance, the combined
  oversize refusal, the absent-receipt and unsupported-receipt siblings, the
  POSIX receipt path, the exact test titles, the 7 MiB and 9 MiB catalog
  sizes, the proof and metadata authorization checks, this fixture's role,
  path, and guard, the public APIs, and all production gating, size caps, CI
  lanes, and skip behavior are unchanged. Production launch request
  construction is untouched: only this one Windows fixture's synthetic
  provider answer now carries the managed attach routing its route supplies.
