- Run the scheduled-runtime controller executors and the salvage restart
  executor through host Node, because Windows cannot launch a `.cjs`
  script directly, and pin the restart repository to
  `core.autocrlf=false` so its landed bytes stay LF. Windows CI now runs
  these five cases, including the fail-closed worker-pin control.
