- Pin line endings in the two wave-landing fixtures that assert exact landed LF
  bytes.

  `wave landing supports SHA-256 object-format repositories` and
  `wave-landing execute — successful mixed landing` build disposable source
  repositories that inherited the runner's `core.autocrlf`, so the Git for
  Windows installer default turned the LF blobs these fixtures expect to land
  into CRLF and their exact-byte assertions failed on native Windows. Each
  fixture now pins `core.autocrlf=false` in its own repository immediately
  after `git init` and before any file is written, staged, or captured. In the
  SHA-256 fixture the pin sits after the object-format probe, so an older Git
  still skips and a pin that cannot be written still fails the test.

  The SHA-256 feature check and 64-character object ID assertion, the mixed
  add, modify, and delete landing with its uncommitted-worktree assertions,
  the intentional `core.eol` and `text=auto` CRLF coverage, and production
  landing behavior are unchanged.
