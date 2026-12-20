- Always notice when a Claude transcript is replaced on Windows.

  Windows file ids can be larger than JavaScript numbers hold exactly, so two
  different files could look like the same one. The transcript reader now
  compares exact ids, and so do the other checks that could miss a different
  file:

  - ApplyPatch, before it overwrites or removes a file that another program
    replaced in the meantime.
  - Review checkpoints and workspace snapshots, for example when a folder is
    swapped for another one. Checkpoints saved by earlier builds still work,
    but an earlier build can't read a new one that contains a large id.
  - Line-ending checks when subtask changes land.
  - Session profiles, which could wrongly refuse two independent config files
    as the same file.
