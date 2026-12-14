- Schedule two Windows checkpoint refusal fixtures natively so their
  Windows-only branches run where they were observed. The genuine
  no-review artifact-sync failure in
  `tests/review-checkpoint-abort-recovery.test.ts` plants a regular file
  at the bundle path, and native Windows reports the concurrent
  `manifest.json` and `REVIEW.md` opens below that file as `ENOENT`
  rather than `ENOTDIR`, either open rejecting first: the case now
  requires code `ENOENT`, syscall `open`, and a path exactly equal to
  one of those two `join(bundlePath, leaf)` values below that file, and
  proves the fixture keeps its exact bytes, so an unrelated missing path
  cannot pass. POSIX keeps its original `ENOTDIR`/`EEXIST` match. The
  #875 `.git`-file retarget case in
  `tests/review-checkpoint-fresh-transition-classifier.test.ts` copies the
  outside gitdir with `node:fs/promises` `cp` recursive (preserved
  timestamps, verbatim symlinks) where the external `cp -a` was missing
  natively, and rewrites the marker in place through an `r+` handle —
  truncate, write, close — where the plain truncating write to it was
  refused natively. Its same marker inode, two opens, exact replacement
  bytes including the newline, changed-during-verification refusal, and
  intact owner record are asserted on Windows too, and every POSIX
  command and refusal is unchanged. Windows CI selects exactly these
  titles through `.github/workflows/ci.yml` and
  `.github/windows-test-coverage.json`; no production code changed.
