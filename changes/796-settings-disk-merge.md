- Move the latest-disk catalog merges and post-validation reference checks of a
  settings Save out of `persistReviewSettings` into named synchronous functions
  in their own module. What a Save merges, preserves, refuses, and writes is
  unchanged.
