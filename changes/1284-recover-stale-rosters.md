- Recover a remote host's session list when it goes stale but its connection stays
  open. Before, a relayed host could stay `[stale]` on every viewer after the
  relay itself was showing it as current again.

  An owner under heavy load can end one viewer's roster subscription without
  closing the stream. Nothing asked for it again. The viewer now requests a fresh
  roster after 1 second, then at longer intervals up to 30 seconds. This covers
  direct, reverse and relayed hosts.

  - A reverse or relayed route whose new roster stream fails is retried on the
    same delays instead of being abandoned. Its last rows stay visible as stale.
  - Retries stop when the route is withdrawn or access is refused. No connection
    is opened, and no launch or other action is replayed.
