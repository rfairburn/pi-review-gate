- Report every completed SessionSend handoff in one plain sentence, without
  a delivery warning or resend advice.

  A shared rule now maps each destination's outcome to a result. An accepted
  handoff reports "The peer's host accepted the message for delivery." A
  Codex message that Codex confirmed on its queue now reports `accepted`.
  Before, it reported `unknown` when Codex started it before the host could
  confirm the start. That happens on an idle thread.

  - An uncertain Codex queue add or delete, an uncertain steer, and other
    indeterminate attempts still report `unknown`.
  - Claude inbox results, refusals and unavailable destinations are
    unchanged. So are transport, attempts, retries, permissions, privacy,
    recipient presentation and subtask callbacks.
