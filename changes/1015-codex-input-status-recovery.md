- Show `input none` when ordinary chat is submitted to the running Codex turn
  with one known async question and no other input uncertainty. This sidebar
  assumption doesn't answer the question or change delivery guards. A newer
  question or approval still shows as pending, and an observed server-started
  turn's end retires that turn's questions only.
