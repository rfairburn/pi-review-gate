- Keep configured-attributes landing tests within Windows Git path limits.

  Use short disposable directory names so the task ID is not repeated in
  Git's ref-lock path. The seven affected tests reach their existing landing
  assertions without changing task or wave IDs, Git settings, or line endings.
