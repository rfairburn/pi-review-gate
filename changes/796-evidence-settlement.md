- Give review evidence settlement and all three backends one owner without
  changing review behavior.

  The shared settlement module owns the dispatcher, fallback and Git-loss
  recovery policies, and current-change collection. The review coordinator
  retains Pi/native lifecycle, claim ownership, paused/ask, and invocation
  orchestration; existing public exports remain intact. This is maintenance only.
