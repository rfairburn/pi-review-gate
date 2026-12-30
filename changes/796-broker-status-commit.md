- Commit session status in the session-host broker through one shared step for
  pushed frames, late activity replies, and pending activity replies. Each path
  keeps its own admission checks, sequence check, and settlement order, and a
  host callback that throws is still contained.
