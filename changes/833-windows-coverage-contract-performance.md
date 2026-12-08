- Test-only, no product change: the Windows coverage contract in
  `tests/ci-test-platform-manifest.test.ts` now reads the real repository inputs
  once per test-file invocation instead of once per case. The snapshot holds every
  top-level `tests/*.test.ts` source, the two enforced workflow files, and the
  coverage manifest text, and its support-module reader reads each `tests/` helper
  at most once per path. Each case still receives an isolated view — its own
  `tests` map and a freshly parsed manifest over immutable workflow strings — so
  the renamed case, commented-out declaration, added Windows-only case, deleted
  manifest entry, and unclassified file cases mutate only their own copy, and a
  case that supplies its own `readSupport` never consults the cached reads. Parsed
  declaration facts (exact literal `test` and `it` titles, and the ones that skip
  unless on Windows) are reused only for byte-identical source text, never by
  filename, so a mutated source is always parsed afresh. No abstract syntax tree,
  validator result, or on-disk cache is retained and nothing persists between test
  files. All 14 drift cases keep their existing names, inputs, and assertions, so
  title, skip, platform, dependency, and workflow drift still fail the contract;
  what goes away is reading every test source thirteen times per run and
  re-parsing unchanged sources on every validation pass.
