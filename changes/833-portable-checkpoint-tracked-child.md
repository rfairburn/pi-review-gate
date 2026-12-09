- Make the two Git-loss deferral tests runnable on native Windows.

  Replace the `sleep` executable these cases used for their tracked writer
  with a real owned Node child. The tests defer a proven Git-loss adoption
  while that child runs and retry only after confirming both its exit and
  its close. No product behavior changed.

  The existing Windows shell job runs exactly the `fallback Off` and
  `fallback On` cases. An unconfirmed cleanup is reported in either run,
  but only scratch-wrapped runs retain their scratch root and the
  artifacts still present.

  The fixture now hands the session the canonical spelling of its own
  workspace. The Git-loss identity gate compares the session path with
  `fs.realpathSync`, whose Windows result keeps the caller's spelling,
  against the canonical root recorded when the window armed, so a
  temporary directory named differently than it is on disk armed a
  workspace the settlement then refused. The gate, its evidence, and its
  refusal are unchanged.
