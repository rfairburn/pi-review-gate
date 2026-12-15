- Run the package smoke's `npm pack` and `npm install` on Windows through
  the host Node process. There a bare `npm` spawn throws
  `spawnSync npm ENOENT` before anything packs, so the smoke now resolves
  the real npm JS CLI with the launcher's existing `findNpmCli`, consulting
  a resolver PATH built only from fully qualified absolute `PATH` entries
  (relative and current-drive-rooted entries are dropped), and it fails
  closed when no validated CLI is found. `process.execPath` runs that CLI
  directly: no `npm_execpath`, no shell, and no batch execution. POSIX
  keeps the bare `npm` command, and pack and install arguments, working
  directories, npm cache, lifecycle guards, and every packaged-file
  assertion are unchanged.
