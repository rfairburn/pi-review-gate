- Prove the wave-landing executable-mode request natively on Windows: the
  case stages `100644` -> `100755` with real `git update-index --chmod=+x`
  (POSIX keeps `chmod` and its executable-bit check), a scoped call-through
  of the real `fs.promises.chmod` ties the landed `0755` request by real
  `dev`+`ino`, with landed bytes and native writable mode proved separately.
