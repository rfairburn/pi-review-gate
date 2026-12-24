- Keep a Claude Code session's status right after `/resume` is typed in it.

  An idle session now stays `idle` with input `none` when you switch
  conversations. It used to show `unknown` until a later turn ended. A session
  that was running, waiting, or `unknown` is still never shown as idle because
  of the switch.

  The first turn after the switch now returns to `idle` when it finishes. With
  Claude Code 2.1.358 it stayed `running` forever, and so did turns after
  `/clear` or `/branch`. Claude marks those transcript records with both the
  current conversation and the one the process started with, and the host was
  rejecting the record that ends the turn because the second one differed.
