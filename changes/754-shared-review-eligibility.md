- Avoid repeat reviews after read-only commands such as `gh pr checks` and
  search pipelines. Pi, Claude Code and Codex use shared invocation rules and
  keep observed outside-workspace edits reviewable even without a workspace
  diff.
