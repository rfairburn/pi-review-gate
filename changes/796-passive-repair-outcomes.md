- Map every assessed Network storage status to its unattempted repair outcome in
  one exhaustive typed table, so a new status cannot silently fall through.

  Repairable targets skipped after an earlier failure use the same mapping.
  Repair reports and permission operations are unchanged.
