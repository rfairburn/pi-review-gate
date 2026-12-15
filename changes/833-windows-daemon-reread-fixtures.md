- Run the #953 controlled-reread and startup-backoff resolver tests on Windows.
  `chmod 0750` leaves a Windows directory's reported mode unchanged, so the
  authority cases there make a real `0666` to `0444` change and restore it.
  The linked profile uses a real junction. POSIX keeps its exact mutations,
  and every scenario and assertion is unchanged.
