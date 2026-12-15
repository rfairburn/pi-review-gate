- Prove background-count record privacy natively on Windows. POSIX mode
  bits prove nothing there, so the lifecycle-publication, nested-name, and
  throwing-seam cases now prove the real Windows security descriptors
  through a narrow test-only seam in the job fixture's publisher: a private
  scratch root, the empty preparation leaf before its first byte, both
  pre-commit checks against the exact prepared identity, and the committed
  record while both names link it and again as the single retained leaf.
  POSIX keeps every 0600 mode, refusal, and cleanup assertion unchanged; no
  skip or fallback is introduced, and the live job is untouched. Windows CI
  runs all four anchored titles in the file's existing native step, and the
  coverage manifest binds them.
