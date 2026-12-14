Three Wave worker lifecycle fixtures now prove their contract on a real
Windows runner. The mode-only candidate case stages its executable bit
through the worker's own Git (`git update-index --chmod=+x -- app.js`,
checked status) instead of `fs.chmodSync`, because Windows worktree stat
carries no executable bit; the accepted candidate must still differ from
the base only by `app.js` moving `100644` -> `100755` over an identical
blob, and the POSIX branch keeps the real filesystem chmod. The isolated
path-mapping case expects the reviewer payload to carry the worker root
plus the literal `/absolute-output.txt` remainder: `rewriteSourcePaths`
replaces only the source-root prefix of a mixed-slash task path, and the
reviewer still refuses any source or alias spelling. The abort case arms
its `100 ms` cancellation exactly once, on the real run-as-binary stdout
progress (`phase executing`, message `binary executor running`) forwarded
through the lifecycle, so it cancels a running executor instead of racing
the pre-executor workspace snapshot that rejected first on Windows. All
three cases run in the Windows shell job under anchored name filters and
are classified in the Windows coverage manifest.
