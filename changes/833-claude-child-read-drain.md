- Have the Claude child-transcript in-flight read test wait for the
  pending root transcript reads before releasing the held child read, so
  an unrelated read is never counted as an extra drain. The test "a
  child-lane read requested while one is in flight is drained after it
  commits" in
  `tests/session-host-native-claude-acquisition.test.ts` now settles
  those root reads first, so its one-request-one-drain assertion proves
  the ordering instead of racing an unrelated root read. Test-only; no
  product behavior changed.
