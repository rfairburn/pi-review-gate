- Resolve the CI progress reporter fixture through a file URL on Windows.

  The three real-child cases in `ci-test-file-progress` spawn a bounded
  `node --test` with the exact CI full-suite command shape, including the
  stderr-bound progress reporter. The fixture passed that reporter as the
  absolute path built from `__dirname`, and the test runner loads custom
  reporters through the ESM loader, which on Windows reads a drive-letter
  prefix like `C:\` as the URL scheme `c:` and refuses it with
  `ERR_UNSUPPORTED_ESM_URL_SCHEME` ("On Windows, absolute paths must be
  valid file:// URLs"). The child aborted before any test started, so all
  three cases exited 7 with empty stdout on native Windows while the
  synthetic unit case passed. The fixture now passes
  `pathToFileURL(reporterPath).href` as the reporter CLI specifier only,
  the spelling the loader accepts identically on POSIX and Windows and
  the form the outer native full-suite diagnostic already used. The
  direct `require` of the reporter by path, the real reporter module, the
  exact flags and spec-versus-progress stdout/stderr split, per-file
  order and exact progress-line counts, the 1.5-second streaming control
  with its 1-second threshold, the 500-millisecond hung-test timeout and
  30-second parent guards, and every expected exit code and failure
  diagnostic stay unchanged, as do the production CI command and its
  relative reporter path.
