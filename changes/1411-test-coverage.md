- Check the release job list against the CI workflow in tests. The existing
  `the nine ordinary CI check names stay byte-identical` case now also compares
  `CI_JOBS` in `scripts/release/branch-plan.cjs` with the job names rendered
  from the workflow files, so renaming, adding, or dropping a CI job without
  updating the release check fails the test instead of a later release.
