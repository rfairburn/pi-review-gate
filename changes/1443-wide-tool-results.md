- Keep tool search and ApplyPatch results inside narrow panes when they contain
  Chinese, Japanese or Korean text or emoji.

  Rows are now measured in terminal cells the way Pi measures them, so a long
  CJK query or a run of ✅ no longer produces rows wider than the pane. A
  collapsed tool search still ends in an ellipsis on one line, expanded results
  still show every character, and a joined emoji is split between rows only when
  it is wider than a whole row.
