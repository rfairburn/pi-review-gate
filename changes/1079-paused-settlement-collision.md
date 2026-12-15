- Stop a paused turn's settlement from throwing "this review window already
  has a review in progress; retry paused settlement after it settles" out of
  `agent_settled` as an uncaught extension error. Pi can settle a new turn
  while an earlier settlement, review, or reviewer question still owns the
  review window. The paused settlement now waits for that owner and then
  settles the turn's exchange exclusively, with the same inputs.

  - Nothing is completed or written to the review bundle while another owner
    holds the window, including a restored window object over the same bundle.
  - If the session ends while it waits, the settlement returns without
    settling or throwing and leaves the exchange active.
  - A turn that starts while the previous turn's paused settlement is still in
    flight shares that turn's exchange. The older settlement now defers instead
    of completing it early, so the later turn's settlement records one exchange
    with both turns' evidence, requests, and acting usage. Carried usage stays
    bound to that exchange: an aborted turn does not drop it, an automatic
    review that completes the exchange records it, and an automatic review
    that ends without completing it keeps its turn's usage for the settlement
    that does. A manual `/review-now` still records no acting usage, as
    before.
  - A reviewer question whose pause is overtaken this way is refused with a
    retry notice instead of being asked against a changing workspace.
  - `/review-now` and `/ask-reviewer` still refuse a window that is in use, so
    they can be retried.
