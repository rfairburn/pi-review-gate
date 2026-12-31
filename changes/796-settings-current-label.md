- Build the option text for the subtask notification, operating mode, and bundle
  retention pickers in one private helper, so the rows shown and the lookup of
  the selected row can't drift apart. The `current` marker, the selected values,
  and keeping the current value on cancel are unchanged.
