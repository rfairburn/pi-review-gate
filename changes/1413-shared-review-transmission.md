- Render and record review feedback through one shared path.

  `/review-now`, automatic review and the native review coordinator now use the
  same rendering and recording steps, and delegated workers use the same
  rendering step. Each keeps its own checks and fallbacks, so review messages
  and outcomes do not change. An unused combined helper is removed.
