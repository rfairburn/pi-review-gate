- Show `input none` when ordinary chat dismisses the earlier async questions
  on the same running Codex turn and no other input is pending or uncertain.
  This sidebar assumption doesn't answer the questions or change delivery
  guards. A newer question or approval still shows as pending. An observed
  server-started turn's end retires that turn's questions only.
