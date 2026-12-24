- Reopen a stopped or failed session from its own sidebar card. Pi and Codex cards
  now offer the same Resume and Retry as Claude: Resume after a session stopped,
  including Pi left with Ctrl+D, and Retry when its saved conversation could not be
  restored. Each reopens the exact conversation in the same place, and a failure
  keeps the card and says why.

  Paired terminals and Android offer the same action on another host's card, and
  that host does the work. Both sides need this version. After startup, a Pi or
  Codex session that could not be restored is also retried in the background for up
  to 45 seconds, as Claude already was, without taking focus or delaying other
  sessions.
