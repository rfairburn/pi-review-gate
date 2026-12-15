- Test wave capture rejection with a real directory at an indexed blob path
  on every platform. Keep the separate `mkfifo` test on POSIX because native
  Windows cannot create a filesystem FIFO.
