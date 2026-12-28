- Test the real parent checkpoint code after a subtask lands, instead of a copy
  of it kept in the wave semantics tests.

  The cases now check which landed changes leave the parent's review and which
  parent edits stay in it, including when two subtasks land one after the other.
  They also run on Windows.
