- Correct two code comments about refreshing a remote host's session list.

  They said nothing is retried after a failed refresh. Since stale rosters
  began recovering on their own, a later read-only roster request may be
  scheduled. Only the comments changed; behavior is the same.
