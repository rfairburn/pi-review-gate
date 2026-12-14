- Make the `#191` interrupt-feedback fixtures work on native Windows: the
  fake executor now starts through Node itself, and the one case that
  asserts exact landed bytes keeps them.

  `tests/subtask-interrupt-feedback.test.ts` named its fake `run-as-binary`
  executor script directly as the agent command. Windows refuses to start a
  plain `.cjs` file, so every case that waits for the executor's first write
  hit its setup deadline. The agent now runs `process.execPath` with
  `execution.args` naming the script, matching the established background
  controller fixtures; the protocol, real child processes, cancellation
  acknowledgements, and every assertion and deadline are unchanged.

  The `merge-landed` case, which asserts the exact bytes a landing wrote,
  now creates its scratch repository through the existing executor-fixture
  helper whose repository-local `core.autocrlf=false` supersedes an ambient
  host `core.autocrlf=true`, so the merged worker draft keeps its LF bytes
  instead of the host's CRLF checkout form. The opt-in is a harness option,
  so every other case keeps the shared repository setup unchanged.
