- Keep five conflict-materialization tests independent of Git EOL defaults.

  Only the disposable fixtures that expect exact LF bytes pin that checkout
  form. Sidecar ownership, rollback, and invalid-byte assertions still run
  unchanged, along with the deliberate CRLF controls.
