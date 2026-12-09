- Test-only, no product change: in the two cases that fail a raw capture at the content, storage and publication stages — one with the
  snapshot-failure fallback On, one with it Off — the storage and publication faults are now targeted by host-native path containment instead of a
  hardcoded separator spelling. The expected location is derived from the product's own session and checkpoint namespace for this fixture's test
  agent directory, so on a native Windows host the owned checkpoint directory and the `record.json` publication destination match in backslash
  spelling and both faults fire; previously neither predicate matched, the capture published a real record, and the case failed its no-owned-record
  cleanup assertion before either fallback path ran. Both policies share that one exact owned-storage and publication fault witness. The content
  stage, the three stage signatures, the injected storage EACCES and publication EIO error identities, the single queued originating failure, the
  no-owned-record and fail-closed cleanup assertions, and the fallback On versus review-disabled Off behavior are unchanged, with no skip, platform
  guard, retry, or CI lane change introduced.
