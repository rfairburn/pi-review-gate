- Separate retired background activity checks from the execution controller.
  Cleanup still considers historical ownership, while activity reporting checks
  current work independently and discards stale results.
