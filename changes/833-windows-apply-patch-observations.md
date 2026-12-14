- Prove native ApplyPatch file-mode preservation and the exact
  directory-cleanup failure path on Windows runners. The mode case keeps
  its chmod(0600), pins the mode the host actually reports for the
  regular file before the update (0666 on Windows, where chmod is
  advisory for a writable file; 0600 on POSIX), and then requires the
  update to leave that observed mode unchanged; no ACL or Unix-privacy
  claim is made. The directory-cleanup case matches the injected rmdir
  failure's exact reported substring, naming the created directory
  through join(dir, 'sub', 'dir') with host separators on Windows, while
  POSIX keeps its slash-path regex; the slash operation path and every
  applied, failed, and not-attempted accounting assertion are unchanged,
  and neither case adds a skip. Windows CI schedules exactly these two
  titles declared in .github/windows-test-coverage.json; the rest of the
  file stays in the Linux full suite.
