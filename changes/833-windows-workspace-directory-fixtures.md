- Run the two genuine workspace directory-alias fixtures natively on
  Windows. The canonical-workspace case in
  session-host-native-cli-launch.test.ts and the absolute-source-path
  alias regression in wave-no-changes-regression.test.ts planted their
  aliases with a raw directory symlink, which reproducibly fails EPERM
  under the unprivileged Windows runner account. Both now plant the
  alias through the shared directory-link helper — a real junction on
  win32, verified through lstat and exact realpath, and the unchanged
  directory symlink on POSIX — so each case keeps its real paths and
  exact byte assertions. The CLI case supplies its one explicit
  configured command in the POSIX spelling the simulated linux launch
  reads as an explicit path (identity on POSIX), and the wave case
  pins `core.autocrlf false` in its disposable source repo right after
  init so the exact LF comparisons hold on the runner. Both titles are
  pinned by exact filters in the Windows shell job and declared for
  their files in the coverage manifest.
