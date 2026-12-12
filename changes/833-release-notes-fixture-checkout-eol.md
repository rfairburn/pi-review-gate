- Preserve the synthetic release checkout's exact LF notes during its reset.

  `makeRepo` in the release-publish fixture builds its Git graph with
  plumbing, so every `CHANGELOG.md` blob carries literal LF, but the final
  `git reset --hard main` that materializes the working tree inherited the
  host's Git configuration: under a system `core.autocrlf=true` the
  checkout expanded those blobs to CRLF, and the publisher reads its notes
  from the exact checkout bytes, so three exact-notes fixtures failed
  natively on Windows only: "new-format publish embeds the exact collapsed
  notes derived from the source changelog", "retry of a new-format release
  whose notes were removed fails closed without mutation", and "notes
  containing a same-schema provenance example publish and retry
  successfully".

  The reset now runs as `git -c core.autocrlf=false reset --hard main`, so
  an inherited `core.autocrlf=true` can no longer expand the fixture's LF
  bytes during that checkout. The override is command-local to that one
  invocation: no Git system or global setting and no `GIT_CONFIG`
  environment variable changes, the graph and blobs are still constructed
  by real Git plumbing, and the exact-body and provenance expectations,
  the tamper-retry and duplicate-block refusals, and the no-write controls
  for the wrong-number and missing-notes cases are unchanged.
