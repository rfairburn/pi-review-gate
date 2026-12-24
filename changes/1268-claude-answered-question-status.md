- Keep a Claude Code session's sidebar status at `running` when you answer its
  question, instead of dropping to `unknown`.

  Claude records its thinking and text from before a question slightly after it
  asks. The sidebar read those late records as newer work and discarded the running
  state while it still showed `waiting`, so the loss appeared only once you
  answered and lasted until Claude's next tool call or the end of the turn. Those
  records no longer change the status.
