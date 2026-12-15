- Prove two host-refusal tests against real Windows ACLs, so Windows CI
  covers genuine EPERM failures instead of relying on POSIX mode bits.

  - "YOLO overrides a stored deny, but a host write refusal stays honest"
    denies writes on its empty destination directory.
  - "resolveNativePi rejects unreadable, unknown, and opaque non-Node
    entries before probing" denies reads on its fake pi file.

  Both share one bounded test helper that always removes the denial. POSIX
  fixtures and assertions are unchanged.
