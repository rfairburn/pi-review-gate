- Prove the saved-session catalog's four directory-link behaviors on a
  real Windows runner. Those checks now plant a real directory link: a
  symlink on macOS and Linux, and a junction with the same absolute
  target on Windows, where unprivileged default symlink creation
  reproducibly fails. Each planted link is verified before the catalog
  reads the tree, so the directory-symlink skip, the symlinked-root
  refusal, both swap revalidations, the exact listing counts, the
  untouched foreign trees, and the link-preserving cleanup are observed
  natively on Windows while every case keeps its original POSIX
  behavior.
