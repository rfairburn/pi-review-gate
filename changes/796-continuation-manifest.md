- Remove unreachable integration cases from continuation manifest updates.

  A continued subtask is pinned as a single accepted commit, so its integration
  step either succeeds or throws. The private code now uses the success type
  and no longer handles conflicted or no-change results, or clears the same
  landing fields twice. Saved manifests, retries and landing behave as before.
