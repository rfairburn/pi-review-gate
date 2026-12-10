- Check the mode bits Windows actually reports for durable execution files.

  The continuation manifest, worker task, and staged and published release
  record checks still require `0600` on POSIX. On Windows they check the
  `0666` mode reported by Node, which says nothing about the file's ACL.

  The existing Windows shell job runs the three exact cases in disposable
  scratch. The writer's mode request and the publication checks are unchanged.
