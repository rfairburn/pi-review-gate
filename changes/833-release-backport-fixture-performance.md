- Test-only, no product change: the disposable Git setups in
  `tests/release-backport-pr.test.ts` now reuse one lazily built template per
  file invocation instead of each rebuilding the same three repositories. The
  template performs the real setup once: a bare remote, a seed advanced through
  the frozen `base` commit and then a late pull request, a detached `work`
  checkout of `base` with `origin/main` fetched, and the fold of `base` with its
  rendered notes, and it is removed by a cleanup this file owns. Each fixture
  then receives a physical copy of all three repositories, so its objects, refs,
  index, worktree, and bare remote are its own: nothing is hardlinked, symlinked,
  or borrowed from a shared or alternate object store, each copied file keeps the
  source's permission bits so an executable Git hook stays executable, and its
  copied checkout's `origin` is repointed to only its own bare remote before that
  fixture's first fetch. Only immutable repository-derived values are shared,
  namely the base, later, and fold commits, the fold tree, the notes and
  changelog digests, and the rendered notes; the provenance manifest, the six
  release asset buffers, eligibility, the environment, and the whole API double
  are rebuilt per fixture exactly as before, so no mutable state and no byte
  buffer is shared. Every existing test title, case, input, threshold, and
  fail-closed assertion is unchanged, including the detached base, the stale
  fetched main, the initially absent backport branch, and the real push, fetch,
  merge-tree, and ref reads, and per-fixture teardown is unchanged. One added
  test observes the isolation directly: the two fixtures have distinct realpaths
  and distinct copied origins, a real branch, main commit, and fetched ref
  written by one are absent from the other's refs and object stores and from the
  template, mutated release fields and asset bytes in one never reach the other,
  and the second fixture still opens its own exact pull request while the first
  keeps its own refs. No timing claim is made here: the effect on the file's
  runtime is measured separately.
