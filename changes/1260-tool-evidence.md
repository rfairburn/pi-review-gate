- Keep tool history across review passes in Pi, Claude Code and Codex. Reviewers
  can follow calls to results, distinguish native child activity, and inspect
  earlier logs and file versions without loading the whole session. Oversized
  text keeps both ends and marks the omitted range. Recognized writes by
  native Claude Code and Codex children count toward the parent’s review
  without attributing those writes to the parent. Reviewers can compare
  outgoing and incoming `SessionSend` messages and inspect outgoing
  `SubtasksSend` messages, with best-effort secret redaction.
