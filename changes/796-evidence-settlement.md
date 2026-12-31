- Extract review evidence settlement backends and typed failure handling into a
  shared module without changing review behavior.

  The review coordinator keeps its dispatcher and lifecycle orchestration while
  checkpoint, snapshot, Git, cleanup, and evidence helpers move into the shared
  module. The review module preserves its existing exports; this is maintenance
  only.
