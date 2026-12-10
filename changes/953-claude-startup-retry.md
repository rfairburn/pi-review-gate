- Restore saved Claude rows immediately when possible, and reuse the existing
  exact-slot Retry automatically when a startup attempt can be tried again. Judge
  each startup read against the configuration and executable path observed
  immediately before that read's own spawn, so harmless config and directory churn
  no longer refuses a saved row. Accepted residual: an ACL-only change that leaves
  all compared metadata unchanged may wait for the next attempt, and the controlled
  reread refreshes the config file alone.
