- Assert the full Windows host-Node launch descriptor vector in the eight
  `prepareNativeLaunch` composition fixtures that assumed the POSIX vector.

  On a Windows host the production contract composes a shell-free Node-host
  descriptor: `file` is the host Node executable, the canonical Pi entry is
  Node's first argument ahead of the two extension pairs, and the
  `NODE_OPTIONS` preload require clause carries Node's own parser escaping
  (path backslashes doubled, double quotes backslash-escaped). The eight
  session-host launch composition expectations still compared against the
  POSIX direct-CLI vector, so the fixed prefix shifted every ordered-args
  comparison and the two plain-path require expectations. Each affected
  assertion now pins the whole independent vector: the Windows host-execPath
  plus Pi-entry prefix ahead of the unchanged extension pairs, saved
  `--session` pair, and caller args, or the unchanged POSIX vector. The
  require-clause escape rule is written out independently in the two tests
  that pin it. Byte-for-byte argument ordering, environment and
  authorization stripping, caller and process env non-mutation, saved-session
  option-position checks, deadlines, and ownership receipts are unchanged;
  no production behavior changed.
