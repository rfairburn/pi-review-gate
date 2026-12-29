- Move execution path identity and positive-absence checks into a neutral leaf
  module so durable storage no longer loads restore policy.

  The original restore exports remain available for compatibility, while ENOENT,
  ancestor, and symlink semantics are unchanged.
