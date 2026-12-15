- Keep active profile hardlink and directory-alias checks running even when
  Windows denies file symlink creation. Only the four tests that need file
  symlinks skip when their own Windows creation probe returns `EPERM`. POSIX
  and capable Windows hosts still exercise real file symlinks.
