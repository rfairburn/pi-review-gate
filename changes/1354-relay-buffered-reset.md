- Stabilize the Codex TUI relay buffered-reset regression test.

  The fixture now corks the relay-side client write so the reset occurs with a
  genuinely pending forwarding write, rather than relying on TCP buffer timing.
  The orderly-drain and fully flushed controls still omit `forwardingIncomplete`;
  no product behavior changes.
