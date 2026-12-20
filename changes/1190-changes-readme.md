- Track a permanent `changes/README.md` with the naming and writing rules
  for changelog fragments, so `changes/` survives a fresh checkout after
  the last pending fragment is folded and its removal backported. Release
  detection now treats a directory holding only that exact regular file as
  having no pending fragments, fold and backport keep the README
  byte-identically alongside newer pending fragments, and its bytes never
  enter release notes or `CHANGELOG.md`. The required pull request fragment
  rule is unchanged: adding or editing the README alone never satisfies it
  and never makes a pull request a backport candidate, and invalid entries —
  including a non-regular README or a case-variant spelling like
  `readme.md` — are still rejected.
