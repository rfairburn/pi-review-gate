- Separate staged reviewer invocation and artifact publication from the review
  coordinator.

  Reviewer staging, atomic publication, cross-device copy fallback, and cleanup
  now live in a dedicated module. Reviewer behavior and the public adapter
  factory remain unchanged.
