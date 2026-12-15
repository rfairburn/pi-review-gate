- Stop an automatic review from throwing "this review window already has a
  review in progress" out of `agent_settled` as an uncaught extension error
  when an earlier settlement, a review, or a reviewer question still owns the
  review window. It now waits for that owner and then reviews, as paused
  settlements already do.

  - Cancelling the review or ending the session ends the wait without a
    verdict. While it waits behind a `/review-now`, the automatic review
    stays in progress: Escape still cancels it, and it releases queued input
    itself when it settles.
  - If a newer turn starts during the wait, the older turn's review defers
    without a verdict. The exchange stays active, and the newer turn's
    settlement reviews both turns' work and records both turns' acting usage.
  - If the owner changed the window meanwhile, for example a `/review-now` that
    completed the turn's exchange, the automatic review is skipped with a
    notice. It records no verdict and leaves the window open.
  - `/review-now` and `/ask-reviewer` still refuse a window that is in use.
  - A reviewer question is now also refused with the retry notice when a newer
    turn started while its pause had nothing left to settle. Previously the
    question was asked against a changing workspace.
