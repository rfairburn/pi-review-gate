- Land nested additions on Windows by creating each missing parent
  directory one native segment at a time. The ancestor list came from
  splitting the destination's dirname on forward slash, so a native
  backslash path arrived as one bogus segment, staging failed ENOENT,
  and the transaction rolled back. The split now uses `split(sep)`;
  POSIX behavior and reverse-order rollback are unchanged. The test
  pins LF checkouts, proves both parents exist at a genuine staging
  refusal, and now runs natively on the Windows runner.
