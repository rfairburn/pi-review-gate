- Let six Codex app-server fixtures launch on native Windows.

  The observation, interruption, and steering tests launch their fixture
  scripts through the host Node executable instead of executing `.cjs` files
  directly. The app-server arguments, ownership checks, and assertions stay
  the same. Production launches and read-only argument guards are unchanged.
