- Hosted Pi rows respond like standalone Pi again, locally and from a paired
  viewer, especially on Windows. Two separate delays caused the lag. Every
  keystroke to a hosted Pi row used to travel as a roughly 350-byte
  authenticated `prg-ni-v2` frame that an in-child stdin bridge decoded. On
  Windows, ConPTY turns every one of those characters into console input, which
  cost about 5 ms per key. Separately, the outer frame writer held each echo
  for the next 16 ms redraw slot, so typing while output streamed waited behind
  the pacing. Hosted Pi rows now get raw PTY input, exactly as hosted Claude and
  Codex rows always have. The in-child stdio clipboard bridge, its OSC 777
  capsules and readiness signal, and the strict framing bootstrap mode are gone.
  Pi copies reach the host the same way provider-row copies do: native-setup Pi
  launches always run with Pi's static `PI_CLIPBOARD_OSC52=1` capture mode, and
  the host captures the resulting OSC 52 on the row's own terminal surface.
  Raw OSC 52 from a child is never passed through. The host routes each
  validated text copy to the eligible recipient of the last accepted input at
  capture time: the owner's terminal, through the existing displayed-Main
  guards, or that paired viewer's own sink, once the viewer's scope token is
  re-verified. That token confirms the recipient is still eligible. It does not
  prove who caused the copy. Paired-viewer Pi input is admitted raw after the host-side
  `nvs1`/`nvst1` scope checks and the startup gate. Stop admission still blocks
  owner keystrokes and terminal query replies once Stop is confirmed. The
  owned external-editor handoff (#499) existed only because stdin carried
  frames, so it is removed: Pi's Ctrl+G editor now inherits the row's terminal
  just as it does in standalone Pi. Finally, a just-forwarded local key, paste,
  or click, or input just submitted by a remote viewer, briefly lets the next
  frame skip the remaining redraw wait. In-flight, backpressure, start, close,
  and full-repaint safeguards are unchanged. On a Windows 11 host at 160x50,
  hosted Pi key-to-echo latency went from about 14 ms to 7 ms at p50 when idle,
  and from about 24 ms to 9–10 ms at p90 while output streamed (standalone Pi:
  about 3 ms / 4–5 ms). No wire-protocol or Android change is required.
