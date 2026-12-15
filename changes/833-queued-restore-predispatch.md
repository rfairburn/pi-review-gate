- Keep the queued restore fixture undispatched before detach. The restored
  queued-task case started its original controller with the dispatcher
  enabled, and on the Windows pins that run was observed to register a
  runtime before detach, after which teardown's removal of the fixture
  root failed with EBUSY. With the original dispatcher held at zero the
  pre-detach runtime count stayed 0 and teardown succeeded. The exact
  process holding the directory was not established. The fixture now sets
  `config.execution!.maxWorkers = 0` immediately before the original
  controller starts, asserts the task really stays `queued` with no
  registered runtime before `detach()`, and restores `maxWorkers` to 1
  immediately after detach and before the restored controller is
  constructed, so the restored dispatcher is fully enabled throughout.
  The real missing-owner refusal, persisted bundle and state, the
  empty-runtime and no-launch-marker checks, and every deadline and
  cleanup are unchanged.
