- Make the two Git-loss deferral tests runnable on native Windows.

  Replace the `sleep` executable these cases used for their tracked writer
  with a real owned Node child. The tests defer a proven Git-loss adoption
  while that child runs and retry only after confirming both its exit and
  its close. No product behavior changed.

  The existing Windows shell job runs exactly the `fallback Off` and
  `fallback On` cases. An unconfirmed cleanup is reported in either run,
  but only scratch-wrapped runs retain their scratch root and the
  artifacts still present.
