- Extract a shared synchronous environment copy for native version probes.

  Windows and POSIX keep their separate probe composition while sharing removal
  of bootstrap and prepared hook/review markers without mutating the launch
  environment.
