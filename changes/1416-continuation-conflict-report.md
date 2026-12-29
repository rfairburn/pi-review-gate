- Report a continued subtask's landing conflicts accurately. When a continuation
  writes conflict markers into the source workspace, inspection now says so and
  points to `SubtasksMarkClean`, as it does for an initial landing, instead of
  claiming the source is unchanged. Landing and conflict resolution behave as
  before.
