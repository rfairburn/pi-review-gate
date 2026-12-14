- Report a completed `SessionSend` write to a Claude Code peer's inbox as
  delivered instead of as an unknown outcome. The sender now sees exactly
  "The message was delivered to Claude's inbox." with the new result
  `claude_inbox_delivered`, so a finished write no longer suggests a
  duplicate resend.

  The result reports inbox delivery, not that Claude read or acted on the
  message. An inbox write that may not have completed still reports
  `unknown`. Refusals, unavailable destinations, and other providers are
  unchanged. A peer host that predates the new result reports `unknown` in
  its place.
