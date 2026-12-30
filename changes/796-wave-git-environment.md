- Remove the unused environment override parameter from the two private Git
  helpers for execution wave commits. Every Git command still takes a fresh copy
  of the process environment with the no-optional-locks settings applied last,
  and keeps the same working directory, timeout, and settlement handling.
