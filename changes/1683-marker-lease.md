- Release the new consumer lease if publishing the application marker fails,
  so the unused generation is not kept alive by a failed launch. Existing
  leases stay in place.
