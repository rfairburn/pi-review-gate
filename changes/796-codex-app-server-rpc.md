- Move the Codex app-server RPC implementation into its own module so the
  executor adapter and transport can be maintained independently without
  changing protocol, lifecycle, or adapter behavior.
