- Keep the release install smoke in its own scratch consumer, and make the
  local full suite's macOS fixture assumptions hold on macOS.

  `verifyInstalledTarball` now writes a private `package.json` into its
  consumer and runs `npm install` with an explicit consumer `--prefix`,
  `--global=false`, `--location=project`, and `--workspaces=false`. Before,
  npm installed into the nearest ancestor npm project and rewrote its manifest
  and `node_modules`. An ancestor that declared the consumer as a workspace
  also received the install, and an inherited global install (`global=true`,
  or `location=global` alone) went elsewhere too. The smoke then failed closed
  because nothing was installed where it looked. New release-package tests run
  the smoke beneath an ancestor project, beneath an ancestor workspace, and
  with each inherited global setting. Each checks that the other location is
  untouched.

  The following test-only changes keep every assertion as it was:

  - The Claude command-runner tests compare the child's environment with what
    the same image reports when spawned directly with that environment. On
    macOS, Node adds `__CF_USER_TEXT_ENCODING` to its own environment at
    startup.
  - The unprotected-parent MCP staging tests use a base with no private
    ancestor. On macOS the per-user temporary directory is private and
    correctly shields everything beneath it.
  - The peer address-edit tests move the listener to a loopback address that
    the host can actually bind: `::1` on macOS, where `127.0.0.2` is not
    configured.
  - The nested-path argv-chunking test uses a deep path that fits within
    macOS's 1024-byte path limit and still exceeds the 32 KiB argument budget.
  - The non-UTF-8 wave-delta test stages its path through Git's index from
    raw bytes, because APFS refuses to create such a filename.
  - Status-broker and background-count fixtures use shorter temporary-directory
    prefixes. Under the test-scratch root, the longer prefixes pushed paths past
    the 103-byte socket limit and the fixture's 120-byte bound.
  - The stale pooled-socket release test expects the native code of the host
    platform: `UND_ERR_SOCKET` on Linux, `ECONNRESET` on macOS.
  - The Auto-attempt review-settings test now withholds the waited-for
    attempt's policy for the channel's whole life. Before, a late policy frame
    could reach that channel after the flag was cleared.
  - The after-capture tests for unrepresentable filenames probe whether the
    filesystem can store a non-UTF-8 name. Where it cannot (APFS refuses with
    `EILSEQ`), the tracked-filename case puts the name into Git's index from raw
    bytes with no worktree file. This is what a checkout of a repository written
    elsewhere leaves, and the case keeps its refusal assertions. The raw and
    untracked cases skip with that reason there, because such an on-disk entry
    cannot exist.
  - The long temporary-parent prompt test grows the parent to the longest one
    the host's path limit can still stage in. Where the OS allows the old
    ~3800-character parent, it still proves the instruction exceeds 4096
    characters. It checks on every host that the whole path is embedded with
    the same fixed wording. A new test proves that a parent at the host path
    limit fails closed as `unavailable` and leaves nothing behind.
