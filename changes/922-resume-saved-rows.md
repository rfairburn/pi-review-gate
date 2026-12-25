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

  Every test case a pull request adds or renames in the Node suite must now run in
  a Windows CI job, with no exceptions. CI compares the pull request with its base
  and refuses one that leaves a case out, skips it on Windows, or stops running it
  there. The Node recovery tests follow the rule, including one that leaves the real Pi with
  Ctrl+D in a real Windows terminal and resumes it.
