- Share one private helper across the four `tests/deferred-tools.test.ts` cases
  where a resolved host's native `tool_search` schema cannot be acquired. Each
  case keeps its title, host source, and expected error, still gets a fresh
  fixture and manager, and still proves that no fallback descriptor is
  registered and that the synthetic host is removed.
