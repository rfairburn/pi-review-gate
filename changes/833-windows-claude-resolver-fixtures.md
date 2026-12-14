- Fix the Claude daemon-attach resolver fixtures on Windows. The resolver
  admits only POSIX absolute paths, so the fourteen cases handing it a
  real scratch config directory failed invalid-request there. The fixture
  now spells that same real directory drive-less and slash-separated,
  proves it is the same directory by exact path.resolve and bigint
  device/inode identity before use, and refuses otherwise; fixture writes
  and cleanup keep the native path, and every deadline and expected
  outcome is unchanged. Windows CI runs exactly these fifteen titles;
  the resolver stays POSIX-only.
