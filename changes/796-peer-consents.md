- Extract the network sidebar's pending consent handles into a per-coordinator
  `PeerConsents` module, preserving approval ordering, expiry, and snapshot
  behavior while keeping transport and trust authority with the coordinator.
