- Derive a queued task's dispatch state in one place for inspection, tool cards,
  and the scheduling counts. A queued task with a reserved launch or a runtime is
  still reported as starting, any other queued task as waiting for capacity, and
  dispatch order and stored records are unchanged.
