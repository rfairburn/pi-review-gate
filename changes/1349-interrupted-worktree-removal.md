- Keep the files a subtask already landed when the removal of its worktree was
  interrupted.

  A finished subtask's worktree is removed. If that stopped partway, because Git
  was killed or another program was using the folder on Windows, the next
  continuation used what was left. It could delete the files landed earlier while
  still reporting success, or fail each time because the folder was no longer a Git
  worktree. An unfinished removal is now recorded, and the worktree is recreated
  from the checkpoint. If Git may still be removing it, the continuation is refused
  and names the marker file to delete.
