- Apply the same parent review rules to landed subtask work in Pi, hosted Claude
  Code and hosted Codex.

  - In Claude Code and Codex rows, independently reviewed subtask changes no
    longer return in the parent's next automatic review. Unrelated parent edits
    stay in it.
  - **Review landed changes** now follows the parent provider's own automatic
    primary review toggle instead of Pi's, and can be changed while any of the
    three is on. Off removes landed changes from the parent review in every
    harness. On keeps landings without a successful subtask review, and holds
    the review while a landing conflict in the parent's workspace is unresolved.
    Defaults are unchanged.
