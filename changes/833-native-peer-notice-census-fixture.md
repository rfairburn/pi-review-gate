- Test-only, no product change: the production-observer peer selection case
  `peer selection proof: gain, withdrawal, and renewal each arrive as an ordinary row notice in the production observer`
  now settles each provider census before it counts that row's notices instead of
  sampling at whatever moment a condition first went true. The census that mints
  the proof owes its own ordinary row notice when it commits — strictly later than
  the proof-edge notice the case was waiting for — so the
  "an unchanged census publishes nothing new" comparison could be taken while that
  census was still walking, and the next census was blamed for a notice belonging
  to the one already counted. That was the intermittent `8 !== 7` a full-suite run
  reported. The case now captures the one RPC observer its own fixture dials (the
  real factory, the real construction, the real connection; the prototype is
  restored by the test runner itself), waits after each `thread/name/updated` for a
  new `thread/read` of exactly the bound root, and then for that observer's own
  census-completion state, which its commit publication precedes. Draining the
  census that proved the gain also moved the settled-view snapshot onto a committed
  census, so the end-of-case comparison is against committed counts rather than
  against one still walking. Every provider event, in-notice gain, withdrawal and
  renewal token, settled-view, and no-write assertion is unchanged; no expectation
  was relaxed and no delay, timer, debounce, or polling interval was added — the
  observer's own census completion and the targeted root read are the only new
  signals. Production code, the observer's limits, and every other case in the file
  are untouched.
