- Classify the Darwin Claude inbox sender on real Windows. The sender's send
  gate requires the host's actual POSIX process.getuid even when the injected
  platform seam makes the rule match darwin, so the five send/re-proof cases
  now skip on win32 with that stated reason and every POSIX assertion in them
  stays in force unchanged on Linux; the platform-split, proof-minting, and
  capability platform-refusal cases stay active on Windows, and the refusal
  case additionally asserts the real host's missing process.getuid refuses a
  Darwin capability under a matching rule with zero proof and zero connect.
  Windows CI runs the whole file under the matching triage-a manifest entry.
