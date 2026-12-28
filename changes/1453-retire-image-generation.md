- Retire in-flight terminal image decodes when a replacement frame is
  graphics-free.

  `TerminalSurfaceView.prepareImages` now advances the image decoder generation
  before returning for a frame with no graphics or no placements, so a stale
  held decode is recycled by the decoder instead of reserving the surface's
  bitmap budget. The new Android instrumentation regression holds a decode,
  replaces the frame, and verifies the stale result is recycled without
  occupying the bitmap budget.
