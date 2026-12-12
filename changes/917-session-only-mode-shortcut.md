- The mode-cycle hotkey is now session-only: pressing it advances only this
  Pi session's live operating mode through the same shared transition (status,
  next-turn prompt, and tool policy), and it never writes the config file, so
  a missing or unwritable config can never block cycling. The switched mode
  shows in the next `/review-settings` transaction, where an explicit
  **Save changes** persists it; Cancel or an unsaved exit leaves the saved
  file bytes and fresh activations unchanged. The binding itself, the
  host-key occupancy guard, and the existing settings Save/Cancel/Escape
  semantics are unchanged.
