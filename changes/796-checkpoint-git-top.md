- Share how review checkpoints read the repository root that Git reports.

  Checkpoint discovery and the check for a missing repository now use one helper
  to remove the final line ending and the existing containment check to compare
  paths. Results, cancellation, and Git commands are unchanged.
