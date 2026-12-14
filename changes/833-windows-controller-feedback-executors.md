- Run the controller sibling and registered-tool test executors through
  host Node, so eight background-controller feedback cases no longer time
  out on native Windows.

  The `dedupe-sibling` harness in
  `background-controller-notifications.test.ts` and the `tools` harness in
  `background-controller-subtask-commands.test.ts` launched their `.cjs`
  executor script directly, and a shebang script is not directly
  executable on native Windows, so the spawn failed with `EFTYPE` and no
  executor turn ever ran. Both now pass that same script to
  `process.execPath`, so the three #117 registered-tool results and the
  two #117 plus three #160 armed-watch cases actually launch their
  executor instead of waiting on a marker that could never land.
  Test-only; no production code changed.
