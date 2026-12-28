- Extract native provider launch ownership from the instance manager into a
  dedicated owner.

  Startup prompt staging, the provider race and its cancellation, hook, MCP and
  review lease adoption, the owned Codex backend's startup handoff, and their
  cleanup now live in `native-provider-launch.ts`. Launch, Stop and cleanup
  behavior is unchanged. The instance manager still owns row admission,
  terminal processes, stopping, and status observation.

  The owned Codex Stop test now also checks that a provider answering after the
  Stop has its staged files released exactly once.
