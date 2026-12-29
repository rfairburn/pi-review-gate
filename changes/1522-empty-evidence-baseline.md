- Give reviewers the earlier version of a file that was empty before a tool
  changed it. The review bundle now stores a zero-byte baseline artifact instead
  of listing the captured baseline as omitted. Missing and uncaptured baselines
  are still listed as omitted.
