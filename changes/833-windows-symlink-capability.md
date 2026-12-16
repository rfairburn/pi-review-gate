- Only the exact local Windows EPERM symlink-creation refusal skips a case,
  and GitHub Actions always runs the real symlink operations. The skip is now
  marked from a test `after` hook only once the test body has passed. Node
  counts a test that skips and then throws as skipped, so deferring the skip
  keeps later assertion failures in mixed test bodies visible as failures.
  Windows checkpoint reload now refuses a preexisting symlink at the record
  path before reading its target, because Node lacks `O_NOFOLLOW` there.
