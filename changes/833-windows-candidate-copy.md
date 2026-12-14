- Prove candidate-copy read-only preservation and real destination
  replacement on Windows runners. The Unicode-permission and collision
  cases make the fixture genuinely read-only and assert the copied and
  refused leaves carry the actual 0444 mode observed on the pre-copy
  source and pre-existing destination; POSIX keeps its exact 0751 and
  0600 assertions, and no ACL claim is made. The replaced-ancestor
  case swaps inside the write on POSIX; on Windows, where renaming a
  directory is refused while a handle inside it is open, the swap
  fires only after the copier's own close of the written descriptor,
  before the next ancestor verification. Windows CI binds five titles.
