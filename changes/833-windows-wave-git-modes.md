- Run three Git executable-mode wave tests on Windows CI. Windows file
  permissions have no executable bit, so these tests set it in Git's index
  with `git update-index --chmod=+x` while POSIX keeps chmod. They check
  that capture, the candidate tree, and the review patch show only a
  100644 to 100755 mode change with identical file content.
