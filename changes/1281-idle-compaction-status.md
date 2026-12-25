- Keep an idle Claude Code session `idle` in the sidebar when Claude compacts it
  while you are away, instead of dropping to `unknown` until your next prompt.

  Claude Code 2.1.358 gives that compaction a new prompt id. The sidebar compared
  it with the last finished prompt's id and discarded the idle status.
