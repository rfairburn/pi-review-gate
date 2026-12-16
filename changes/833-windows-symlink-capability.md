- Only the exact local Windows EPERM symlink-creation refusal skips a case,
  and GitHub Actions always runs the real symlink operations. The skip is now
  marked from a test `after` hook only once the test body has passed. Node
  counts a test that skips and then throws as skipped, so deferring the skip
  keeps later assertion failures in mixed test bodies visible as failures.
  Windows checkpoint reload now refuses a preexisting symlink at the record
  path before reading its target, because Node lacks `O_NOFOLLOW` there.
  Windows capture now compares symlink containment against the capture root
  with its separators normalized, because Git can report `C:/root` while
  `resolve` returns `C:\root\target.txt`; in-root links are accepted and
  absolute, sibling-prefix, and escaping targets are still refused. Landing
  now compares the containment boundary with the native separator, so an
  in-root Windows link lands instead of raising a false symlink conflict.
