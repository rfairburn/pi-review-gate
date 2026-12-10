- Restore saved Claude rows immediately when possible, and reuse the existing
  exact-slot Retry automatically when a startup attempt can be tried again. Judge
  each startup read against the configuration and executable path observed
  immediately before that read's own spawn, so harmless config and directory churn
  no longer refuses a saved row. Accepted residual: an ACL-only change that leaves
  all compared metadata unchanged may wait for the next attempt, and the controlled
  reread refreshes the config file alone.

  A restored Claude row also shows the last title verified for that exact saved
  conversation once the restored run proves it, until a fresh verified title
  replaces it. The title is kept privately in the local roster for that slot only;
  titles never verified before cannot be recovered.
