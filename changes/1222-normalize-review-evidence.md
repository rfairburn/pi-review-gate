- Give reviewers the same evidence for equivalent edits in Pi, hosted Claude Code
  and hosted Codex.

  - Pi reviews now show the actual before-and-after diff of an edited file
    outside the workspace instead of `outside_workspace`. The content passes the
    existing redaction when it is captured, and can now reach the configured
    reviewers.
  - Codex file changes carry the provider's own diff, and Claude Code edits keep
    hunks longer than 20 lines. A diff that is missing or too large is reported
    as omitted.
  - An outcome the provider did not report, such as an interrupted or background
    shell command, is shown as "not reported" instead of success. This includes
    web searches and dynamic tools in hosted and delegated Codex. A delegated
    dynamic tool that failed is no longer shown as successful, and a delegated
    MCP call that succeeded is no longer shown as an error.
  - Hosted Codex collaboration, image and sleep calls, and results that could
    not be read, now keep their tool name and outcome. Their prompts and
    payloads are still never read.
  - What starts a review is unchanged.
