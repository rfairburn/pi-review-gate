- Keep consecutive deny-picker bracketed pastes opaque without trapping later
  input. The router now chooses each marker from the active paste state, so
  mouse routing and a following Escape recover after two complete pastes.

  Regression coverage also checks split markers and pasted Enter/Ctrl+S while
  a second paste is active, with the query matched against the native Input.
