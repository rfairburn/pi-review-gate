- Keep a Claude Code session's status and tools right after `/resume` or
  `/branch` is typed in it.

  An idle session now stays `idle` with input `none` when you switch
  conversations, including to one that was interrupted. It used to show
  `unknown` until the next prompt. A session that was running, waiting, or
  `unknown` is still never shown as idle because of the switch.

  The first turn after the switch now returns to `idle` when it finishes. With
  Claude Code 2.1.358 it stayed `running` forever, and so did turns after
  `/clear`. Claude marks those transcript records with both the current
  conversation and the one the process started with, and the host was rejecting
  the record that ends the turn because the second one differed.

  A session with Review Gate's managed tools no longer loses them after
  `/branch`. As with `/resume`, the new conversation gets its own access and
  does not take over the old one's subtasks. If the host misses the event that
  ends the old conversation, tools return at the next `/resume` or `/clear`.

  A session also stays `running` when Claude compacts right after a prompt. It
  used to show `unknown` until a later turn.
