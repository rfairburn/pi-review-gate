- Share the held root-read fixture in the native Codex RPC status tests. Five
  test bodies (eight cases) covering delayed, failed, archived, and withdrawn
  root reads now arm one local helper that ignores the first root `thread/read`
  and exposes its request id live. Test names, assertions, timing, and coverage
  are unchanged.
