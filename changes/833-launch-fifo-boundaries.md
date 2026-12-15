- Split the launch config validation test so only its POSIX FIFO check skips
  on Windows. The malformed-config secrecy check now runs in Windows CI, and
  the regular-file symlink check still fails if the link cannot be created.
