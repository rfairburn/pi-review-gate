- Save existing Windows peer trust and preferences documents through one
  handle-relative replace, so an open ordinary reader no longer fails the
  save.

  Saving an existing protected peer document on Windows now publishes
  through one native `FileRenameInfoEx` replace (replace-if-exists plus
  POSIX semantics) by the fixed trusted system interpreter, naming the
  destination relative to one bound directory handle, instead of
  `renameSync`: an open ordinary reader keeps the old bytes and new
  opens see the new document. Every unsupported, mismatched, or
  uncertain outcome still fails closed, and first publication and every
  POSIX rename are unchanged.

  Native Windows coverage also improves:

  - Six coordinator fixtures use the genuine native ACL policy for
    every mandatory operation, with anchored representative cases
    running natively.
  - Protected preference refusals — missing document, unsafe directory,
    malformed document, and a genuine file symlink on hosts that can
    create one — run against real fixtures with ACL evidence.
  - A remote New now reaches Main's one real peer coordinator and real
    manager over a loopback TLS pair, under the genuine Windows
    peer-protection policy: a missing workspace is refused before any
    directory, child, or owner row is produced. On Windows the test
    delivers each synthetic-PTY child's exit through the real
    manager's registered exit listeners, so shutdown completes with
    no forced termination.
  - The lane-scoped Claude probe and Codex version-probe cases run
    natively on real staged artifacts, and the Codex RPC handshake
    cases run over the authenticated loopback WebSocket where the host
    refuses an AF_UNIX bind.
  - The native keybindings notice case runs on Windows using a real
    directory planted at the keybindings.json leaf: a Windows
    regular-file parent reads as honestly absent there, never POSIX
    ENOTDIR, and the bounded preflight rejects the leaf as
    unavailable; the POSIX fixtures, notices, and teardown are
    unchanged.
  - Two inherently POSIX package fixture cases in
    `tests/session-host-package.test.ts` now skip explicitly on
    Windows: they rely on `chmod` clearing executable bits, the
    validator's `X_OK` refusal, and kernel shebang parsing, none of
    which Win32 performs; the other cases and
    `scripts/package-smoke.cjs` are unchanged.
  - Two transcript-replacement tests now avoid renaming over a file
    with an open reader on Windows; POSIX keeps the single rename.
  - Snapshot cases restore the process cwd around their chdir scope so
    cleanup can remove the fixture root, and Git filename coverage runs
    natively for characters ordinary on NTFS.
  - TAB, LF, and other names Windows cannot express stay POSIX-only,
    three wave worktree cases under exact reason skips.
