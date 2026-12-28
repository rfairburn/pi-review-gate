- Write every settings catalog entry through one shared helper. Config loading,
  settings edits, saving, and scheduled image preparation each had their own
  copy of the code that keeps IDs such as `__proto__` as ordinary entries.
  Behavior is unchanged. A new test covers pasted images in scheduled tasks
  with those IDs.
