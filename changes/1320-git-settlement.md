- When a review checkpoint or a landing has to stop a Git process, it now waits up
  to 60 seconds for that process to stop. If it does not, the result is
  `cleanup_unconfirmed`: nothing is retried, and files Git may still be using are
  kept (#1320, #1321). The recovery docs now say that locks are still released
  and the subtask can still be continued after that result (#1324).
