- Move the bounded Codex root item projection out of the native Codex TUI relay
  into its own module. The relay keeps sockets, authentication, the metadata tap,
  and request correlation, and still exports the same names. Item limits,
  clipping, redaction, and captured payloads are unchanged.
