- Share one reset for a session row's observed status across host shutdown,
  child exit, reporter reconnect, and reporter disconnect. Each path still
  clears its activity list and refresh state itself, in the same order, so
  session status behavior is unchanged.
