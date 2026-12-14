- Run the two session-host launch preload-quoting fixtures on real
  Windows. The parser-safe `--require` fixture named its package
  directory with an embedded double quote, which is illegal in a Windows
  filename: POSIX keeps that fixture and its embedded-quote assertion,
  and Windows uses the real legal `pkg with spaces` directory and
  asserts the doubled backslashes inside the expected require path
  instead. The serialized restoration-frame boundary case compared the
  quoted `--require` prefix against an unescaped path that native
  separators break; the expected prefix is now built independently with
  `JSON.stringify`, matching the Node parser escape on both Node pins.
  The whole `NODE_OPTIONS` equality, the inherited flag, the byte-exact
  restoration, the overlong and control-character refusals, and every
  UTF-8 byte boundary are unchanged. Windows CI selects exactly these
  two anchored titles in the existing filtered invocation, and the
  coverage manifest declares the same two anchored filters.
