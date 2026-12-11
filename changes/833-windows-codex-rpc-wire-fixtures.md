- Run the 13 transport-neutral Codex RPC wire tests in native Windows CI
  over authenticated IPv4 loopback because the Unix-socket bind fails there.
  POSIX still uses real Unix sockets, and the Unix-specific and symlink cases
  remain unchanged.
