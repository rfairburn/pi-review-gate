- Clear defunct entries from the saved session roster, and keep saving running
  sessions when it is full.

  The sidebar saved the position of every remote card it had ever shown. Those
  entries built up until they could block every later save.

  - A remote card's position is removed once its session is gone: at once when the
    owner removes it while connected, or after the owner has been connected for 15
    minutes without it. Losing or restarting a host still keeps the order, unless
    it stays away for 30 days.
  - Relayed hosts keep the same identity across connections, so their cards now
    keep their order too. Entries left by the old changing identities are cleared.
  - The limit on `roster.json` is now 1 MiB instead of 64 KiB. Older hosts cannot
    read a roster larger than 64 KiB.
  - A full roster no longer blocks the save. Inactive entries are left out before
    active ones. The header, a sidebar notice, and the terminal bell announce it.
    This also covers the limit of 64 local sessions.
