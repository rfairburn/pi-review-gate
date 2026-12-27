- Steer several subtasks, or a whole execution group, with one `SubtasksSteer`
  call.

  When a decision affects more than one worker, the orchestrator no longer has to
  repeat the instruction for each task. `taskIds` steers the tasks it names, and
  `all: true` steers every task the group holds at that moment. Both need
  `executionId`. Steering one task by `taskId` works as before, and leaving out
  the target in a group with several tasks is still refused.

  - Each task is steered on its own, and the result lists every task's status.
    Tasks that are finished or stopped are skipped. The call fails only if no
    task took the instructions; a partial delivery says so.
  - An unknown task handle refuses the whole call before anything is sent.
  - `interrupt: true` works with both forms and applies to every steered task.
