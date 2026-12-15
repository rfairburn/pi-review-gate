- Run the release pack and the installed-tarball smoke through the real npm
  CLI on Windows. Both `npm pack` and the tarball install now resolve the
  PATH's ordinary npm command to its validated npm JavaScript entry with the
  launcher preparation engine's existing resolver and run it through the
  running Node process (`process.execPath`), so no bare `npm`/`npm.cmd`
  executable, batch shim, `.bin` shim, or shell is spawned and every npm
  argument keeps its own argv boundary. Only drive-qualified or UNC-rooted
  PATH directories are consulted, so no PATH entry can resolve through the
  current working directory, `npm_execpath` is never consulted, and a
  Windows host with no validated entry fails closed instead of falling back.
  POSIX keeps the exact `npm` command and argv, and staging, the install
  location flags, the token-stripped child environments, every assertion,
  timeout, and cleanup step are unchanged.
