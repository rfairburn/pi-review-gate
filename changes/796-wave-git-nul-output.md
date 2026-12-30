- Read NUL-delimited Git path lists in wave capture through one shared helper.

  Path enumeration now passes its 15-second limit to the helper that overlay
  discovery already used with a 30-second limit. Argument order, output limits,
  cancellation, and waiting for the read-only Git process are unchanged.
