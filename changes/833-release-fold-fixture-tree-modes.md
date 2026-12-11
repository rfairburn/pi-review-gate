- Seed the release-fold fixture's Git symlink and executable tree entries
  through Git plumbing instead of host filesystem privileges.

  `commitFiles` in the shared release-fragment repository helper created the
  `{ symlink }` and `{ exec }` fixtures with `symlinkSync` and `chmodSync`,
  then staged them with `git add -A`. On unprivileged native Windows
  `symlinkSync` failed with `EPERM` before any assertion ran, and NTFS has no
  executable bit for `git add` to record, so the asserted `120000` and
  `100755` tree modes were unreachable and twelve release-fragment tests
  could not run natively at all.

  - Each such fixture is now hashed from its exact original bytes with
    `git hash-object -w --no-filters --stdin`, seeded into the index as a
    `120000` or `100755` entry with `git update-index --add --cacheinfo`,
    and materialized with `git checkout-index --force` for only those
    freshly seeded paths before the existing commit. Ordinary and deleted
    entries keep their existing `git add -A` staging, no Git setting is
    changed, and no filesystem or ACL substitute is used.
  - The raw-tree assertions keep comparing real Git objects: the link entry
    holds exactly the target bytes, hosts that support symlinks still get a
    genuine link from Git's own checkout, and unprivileged Windows keeps
    Git's standard plain-file link representation. First and later adds,
    `reset --hard`, and worktree status stay clean, and the fail-closed
    refusals for executable or symlink fragments and for duplicate raw tree
    entries are unchanged.
