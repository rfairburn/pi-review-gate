- Remove the unused Git checkpoint restore API. `restoreGitCheckpoint`
  and its restore report type are deleted along with the internal
  restore module: no first-party code called them, no documented API
  ever offered a restore entry point, and only the shipped deep export
  and tests referenced them, so no substitute is provided. This is a
  compatibility break for undocumented deep imports of
  `restoreGitCheckpoint` or its restore result type from the published
  package; supported entry points are unchanged. Arm, load, pin
  verification, advance, live and frozen comparison, and release keep
  their behavior, record formats, and reason strings, including the
  live `restore_path_conflict` containment/path-conflict reason. The
  shared parent-containment guard now tests parent traversal and walks
  path components with the host path separator, so a `..` link spelled
  with the Windows separator is refused on Windows as it already was
  on POSIX; new focused read-only guard regressions cover accepted
  nested, missing-parent, and dot-prefixed paths, refused traversal and
  redirected parent directories, and a real host junction, selected
  natively on the Windows CI job.
