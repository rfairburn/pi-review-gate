- Correct a code comment about refreshing a remote host's session list.

  The comment said nothing is retried after a failed refresh. Since stale
  rosters began recovering on their own, a later read-only roster request may
  be scheduled there. Only the comment changed; behavior is the same.
