- Seed the release publisher tests' draft releases through one helper.

  Test-only: four draft fixtures in `tests/release-publish.test.ts` now share a
  file-local helper that adds the tag and the asset-free draft, instead of
  repeating the full release record. Each fixture still states its own body, and
  the owned-draft helper keeps its role. The seeded values, test names, and
  assertions are unchanged.
