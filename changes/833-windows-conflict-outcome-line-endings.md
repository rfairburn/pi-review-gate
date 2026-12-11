- Keep conflict-outcome fixture bytes independent of Windows Git defaults.

  The disposable repo preserves the explicit LF and CRLF inputs and the
  separate clean LF file. Git exit-code, marker, and no-mutation checks
  are unchanged.
