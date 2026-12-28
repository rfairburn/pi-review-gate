- Keep the interactive browser tool names in one list that both tool
  registration and result rendering use, so the two can't drift apart. Tool
  names, order, availability and rendering are unchanged.

  The registration tests in `tests/browser-render-registration.test.ts` now
  compare that list with the tools actually registered, and check that each
  one's failed result is labeled with its own name.
