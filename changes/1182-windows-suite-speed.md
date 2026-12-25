- Make the Node test suite much faster to run locally, above all on Windows, by
  removing idle waits, repeated setup and process launches. This is a first step
  towards the target in #1182.

  Tests changed: landing, checkpoint, wave, correction and parent-review cases,
  native Claude and Codex session cases, peer hosts and their settings,
  background shell jobs, both launchers, and the release scripts. Cases that
  repeated each other were merged, and tables that ran every combination now run
  each setting and each harness at least once. Cases about Windows file
  protection still use the real protection, including every coordinator case
  Windows CI runs to prove it. Other coordinator, preference and route-store
  cases check only object types and identities.

  The test runner now gives Git a private system configuration that includes the
  installed one and turns off background maintenance. On Windows it also starts
  Git directly instead of through its launcher.

  Review checkpoints and landings ask Git for a repository's locations once
  instead of three to five times. The release scripts read each commit, tree and
  set of fragments with one Git launch, taking type and content from the same
  read.
