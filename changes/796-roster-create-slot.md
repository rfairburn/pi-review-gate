- Share create-slot admission and acquisition across the roster bridge viewer's
  Pi, session-spawn, and native create requests.

  All three share the busy and limit checks, pending slot and deadline.
  Spawn still serializes its request and obtains its ID before spending a
  request number. Send checks, clone deadlines and results are unchanged.
