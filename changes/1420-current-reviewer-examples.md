- Use the current reviewer fields in the shipped example configs.

  Seven files in `examples/` still selected reviewers with the legacy
  `review.activeReviewers` field. They now set `review.primaryReviewers` and
  `review.subtaskReviewers`, with the same reviewers in the same order for both
  layers. Configs that still use the legacy field load as before. The
  shipped-config test now also checks that every example stores both current
  fields and not the legacy one.
