- Share the existing renderable-component predicate across presentation,
  message, and tool-result expansion adapters.

  This behavior-preserving refactor keeps non-renderable values on their
  existing fallback paths and leaves expansion state, hints, and backgrounds
  unchanged.
