- Fix timing races in the native session tests that could fail unrelated
  changes. These are test-only fixes; no relay or acquisition behavior changes.

  - Three Codex relay tests could start a byte comparison before the previous
    frame had reached the fake TUI: the id-bearing frame, unreadable terminal,
    and invalid `turn/start` envelope tests. They now wait for that whole frame
    first. The comparisons are as strict as before. The retired turn test
    measured the same way, so its wait could end early; it has the same fix.
  - The Claude test that keeps running work across `/clear`, `/resume`,
    compaction, and a new transcript now waits for reads of both the old and new
    transcripts before it checks the counts.
