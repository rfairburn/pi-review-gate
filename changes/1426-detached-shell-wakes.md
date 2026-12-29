- Keep reaped background-shell jobs from waking a replacement session.

  Late output matches and close-driven exits from removed jobs are suppressed on
  every shell route, including ordinary routes. Active jobs, including MSIX,
  retain their existing wake delivery, and process/ownership cleanup is unchanged.
