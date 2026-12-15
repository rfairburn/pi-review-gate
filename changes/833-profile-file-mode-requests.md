- Prove the three portable profile-config creation cases' 0600 file-mode
  requests on a real Windows runner. win32 stat reports 0666 for any writable
  regular file, so POSIX keeps every exact 0o600 assertion while Windows
  proves the genuine exclusive `wx` create and `0600` requests (with the
  publish-path `fchmodSync`) via scoped call-through observations.
