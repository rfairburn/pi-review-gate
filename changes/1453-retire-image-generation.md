- Retire in-flight terminal image decodes on every image clear.

  `TerminalSurfaceView.clearImages` now advances the image decoder generation
  before recycling retained state, including binding removal, contradictory
  sources, zero grids, rejected layouts, detachment, and graphics-free frames
  with no placements. `prepareImages` reuses that generation rather than
  advancing it again. The Android instrumentation regression holds decodes
  across these clear paths and verifies stale results are recycled without
  occupying the bitmap budget.
