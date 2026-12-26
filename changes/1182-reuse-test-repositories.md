- Start fewer Git processes in the local tests. Landing, checkpoint, worker and
  controller tests copy the first repository a file builds instead of rebuilding
  it, and three release test files reuse repeated Git object reads and writes.
  One full case in each of those release files still makes every Git call.
- Give a session host reporter test and three checkpoint tests time limits that a
  busy machine can meet.
  Product code is unchanged.
