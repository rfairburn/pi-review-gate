- Bound the ShellLog tail-snapshot wait on Windows only: pass 20_000 to
  `until` on win32 and `undefined` elsewhere, keeping the 8000ms default,
  because recent main Windows Shell failures timed out here with no
  proven cause. Predicate, polling, real producers, and the tail+done
  same-snapshot coverage are unchanged; no retries. On timeout the case
  throws with the final snapshot's status and whether TAIL-D was present,
  never the raw output; no workflow or manifest edits.
