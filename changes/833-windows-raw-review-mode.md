- Prove the raw parent checkpoint's mode-only delta natively on Windows.
  Because `chmod 0755` leaves a Windows file's mode unchanged, the case now
  uses the real read-only attribute there: it asserts an actual `0666` leaf
  before capture, changes the identical bytes to a real `0444` with a real
  `chmod`, and asserts the exact `100666` -> `100444` mode change beside the
  binary delta before restoring the writable attribute. POSIX keeps its
  exact `0755`/`100755` fixture, and the clean-file exclusion, binary,
  verdict and reload assertions are unchanged. Windows CI binds one title.
