- Pin host-native serialized paths in the entrypoint, completion-guidance,
  and lifecycle-parity fixtures. The sidecar quarantine assertions still
  check the raw JSON key and encoded bytes as a literal
  `"cwd":${JSON.stringify(dir)}` substring, and the uncertain-transmission
  notice still requires the native `node:path` separator around `reviews`
  and `0001` beside `inspect `. The completion prompt now asserts the
  serialized skill path with `includes(JSON.stringify(installed))` while
  keeping the raw resolver equality, and the twin `maskTwin` masks now
  serialize the expected workspace and `tmpdir()` plus `node:path` `sep`
  prefix with `JSON.stringify(...).slice(1, -1)` before matching the
  already JSON-stringified payload, keeping the same basename class,
  handle, and digit masking and comparison scope. This pins
  Windows-escaped path bytes without normalizing observed paths or
  widening separator classes; the payload, refusal, durability, restart,
  deduplication, failure, and POSIX permission assertions are unchanged.
  The malformed-sidecar restore fixture now pads its three synthetic path
  segments with `repeat(22)` instead of `repeat(50)` because, with the
  longer padding, the test process was observed to abort in a native
  `execution_async_id` assertion on some hosts; this host-neutral padding
  still leaves the sidecar path past the 160-character notice bound on
  every host including a short POSIX `/tmp`, and every segment count,
  truncation, sentinel, and sidecar-byte preservation assertion is
  unchanged.
