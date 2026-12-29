- Queue Android peer pongs and polite closes through one control-frame path, so
  they share the same reservation, frame setup and release when refused. A pong
  that can't be queued still ends the channel with the same reason, and a polite
  close still ignores the refusal and stays bounded by its timeout.
