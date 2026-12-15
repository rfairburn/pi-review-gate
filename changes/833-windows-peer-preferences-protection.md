- Prove fifteen peer preference store tests against real Windows private
  protection, so Windows CI checks genuine ACLs and refusals instead of only
  POSIX mode bits. They share the peer coordinator's recording policy; the
  first-byte case also checks the saved file and directory descriptors.
  POSIX assertions and the store's other tests are unchanged.
