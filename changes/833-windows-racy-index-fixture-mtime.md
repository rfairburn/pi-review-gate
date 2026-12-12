- Make the copied-index racy-clean checkpoint fixture set an explicit
  strictly-newer mtime on its disposable alternate index copy instead of
  relying on `fs.copyFile` freshness. On native Windows `fs.copyFile`
  preserves the source timestamps, so the copy kept the deliberately
  backdated index mtime, stayed older than the stat-identical cached entry,
  and Git still reported the racy worktree edit from the copy — the
  fixture's false-negative precondition
  (`fixture must reproduce the copied-index false negative`, `288 !== 0`)
  failed there while POSIX's fresh copy mtime passed. The fixture now
  stamps the copy with the leaf's known stat-identical mtime plus the same
  two-second separation `racyRewrite` already used, so the copy is
  deterministically newer on every host with no sleep or clock dependence.
  The live index, the original racy rewrite, the exact false-negative
  assertion, and the post-arm staged/unstaged binary capture and
  comparison assertions are unchanged. Updated test: copied-index
  racy-clean binary edits survive staged and unstaged capture and
  comparison. POSIX behavior is unchanged.
