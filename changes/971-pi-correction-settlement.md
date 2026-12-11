- Let delegated Pi RPC corrections return to review after their current turn
  settles and tracked background jobs are verified clear. If current settlement
  cannot be proved by the applicable deadline, surface a recovery incident
  instead of leaving the correction silently waiting for another turn.
