- Give the network sidebar coordinator's injected protection fixtures the
  genuine Windows permission policy instead of the POSIX-only test policy.

  On Windows the coordinator fixtures now receive the real
  `createPeerStatePermissionPolicy()` behind a coordinator-local recording
  wrapper: each of the five mandatory operations performs its real native
  ACL check or protection first, and only then records the call and injects
  the test's refusal as the exact same error, `.calls` entry, and `.fail`
  hook the POSIX fixtures already used. `protectCreatedFile` records the
  file's size before native protection and `assertPrivateFile` records the
  real size of the verified private file, so the pre-write protection proof
  holds natively. Every other native policy capability is forwarded with the
  native policy as the method receiver. POSIX keeps
  `createPosixTestPolicy()` unchanged, and no test skips, mocks a success,
  or grants a real account a permission to make a check pass.

  The two shared-parent refusal fixtures now run on that real policy on
  Windows: POSIX keeps the original `0777` chmod refusal and `0700` restore,
  and Windows produces the same refusal natively with one non-inheriting
  explicit allow write-data (WD) ACE for the NULL SID `S-1-0-0` — no real
  account, never Everyone or Users — applied through the fixed system
  `icacls.exe` to only the fixture's canonical `session-host` directory,
  observed from native descriptor evidence as `unsafe-permissions`, removed
  on every path, proven fully restored, and never repaired by the product.
  The two late state-directory receipt-refusal fixtures keep the original
  swap timing inside the real `protectCreatedFile` call on POSIX. Only on
  Windows, because a directory rename is refused while a file inside it has
  an open handle, they arm on that call and perform the real shared-parent
  swap exactly once, immediately after the store's own `closeSync` of that
  exact protected-temporary descriptor succeeds and before the store's next
  receipt check, observed only through a test-local binding of the real
  `fs.openSync` and `fs.closeSync` on the mutable `node:fs` module object
  for that one store operation: only real successful opens are recorded, the
  exact descriptor binds the exact protected path, nothing is synthesized or
  intercepted, and the real functions are always restored. Windows CI now
  runs seven anchored bounded cases — fresh-sidebar defaults and settings
  save, saved hosting with a missing identity, a first-save protection
  failure, the two shared-parent refusals, and the two late state-directory
  receipt refusals — through the real policy; the manifest classifies the
  file and binds those exact titles.
