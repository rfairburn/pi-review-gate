- Keep ordinary async question answers on receiver-dependent hosts by preserving
  the host when sending in idle and steering modes.

  This matches notice-details delivery and prevents answers from being silently
  dropped. Regression coverage checks both modes, exact content, and routing;
  abort and waiter behavior is unchanged.
