- Simplify Android content-channel staging without changing connection behavior.

  Refusals now return directly from the registry's inline lock, and one non-null
  ready value carries the transport, a single RESUME plan, and its send guard.
  This removes nullable assertions and duplicate plan construction while keeping
  refusal precedence, identity reads, rechecks, listener delivery, and cleanup.
