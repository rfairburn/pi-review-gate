- Separate background execution storage, worker dispatch and restore decisions
  so each owns its state and ordering rules. Keep durable actions and session
  ownership checks in the controller.
