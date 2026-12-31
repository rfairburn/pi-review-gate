- Share the scheduled-turn host tests' config and scheduler setup.

  Test-only: in `tests/scheduled-orchestrator-turn-host.test.ts`, the common
  session fixture and the missing-`message_start` negative control now write
  their config, select it through the environment, and reset the scheduler
  through one file-local helper instead of repeating those steps. Each caller
  still enables and stops its own scheduler, and the negative control keeps its
  separate drive and teardown. Test names, assertions, session paths, and
  deadlines are unchanged.
