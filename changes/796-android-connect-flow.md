- Move the Android client's connect gesture, local-network permission prompt, and
  connect dispatch into one internal owner per window, so that flow can be
  maintained apart from terminal and window code. Connect and permission behavior
  is unchanged.
