- Test-only, no product change: the shared conflict fixture
  `setupConflictedLanding` in `tests/background-controller-notifications.test.ts`
  now launches its synthetic `.cjs` executor through the host Node executable
  (`command: process.execPath` with `execution.args: [executor]`), so its three
  consumers — the model-actor mark-clean suppression and aggregate fold, the
  user-actor mark-clean wake with nothing folded in, and the suppressed model
  mark-clean that cancels the armed checkpoint watch — run their real capture,
  genuine shared-file conflict, mark-clean revalidation, and notification paths
  on native Windows instead of timing out before the conflicted state. The
  active sibling of the third case now holds its completion until that fixture
  releases it (bounded ceiling, released in fixture cleanup), so "the sibling is
  still active at mark-clean" and "a legitimate later sibling completion still
  wakes" are fixture-owned ordering instead of a race against a fixed timer.
  Windows CI runs exactly these three cases in the shell lane.
