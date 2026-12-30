- Share failed spawned-child listener cleanup between the native CLI and Pi
  launch paths in `src/session-host/instances.ts`, preserving fallback exit
  registration, disposal order, contained errors, and fail-closed ownership.
