- Run six more inline Pi launch probe fixtures in
  `session-host-launch.test.ts` natively on Windows CI, in the same
  filtered version-probe step as the four already scheduled. They wrote
  their fake pi shebang inline as `#!` plus the raw `process.execPath`,
  which the positive Node-entry gate rejects on Windows (a
  backslash-bearing path is never the bare `node` basename), and they
  joined the fixture directory onto `PATH` with a literal `:`, so the
  PATH lookup skipped the fixture and fell through to an ambient npm
  `pi`. Each fixture now carries the shared `nodeEntryShebang` marker
  and prepends its directory with the `node:path` `delimiter`, exactly
  like the four probe cases scheduled before them. The explicit-path
  command-string refusal now asserts the platform's exact production
  wording: POSIX expects `not an executable regular file` and Windows
  expects `not a readable regular file`, without broadening the match.
  The PATH tails, real host-Node probes, environment and secret
  refusals, format assertions, deadlines, and receipt/teardown
  ownership are unchanged, and POSIX behavior is identical.
- Run seven more launch fixtures and four `session-host-profiles.test.ts`
  fixtures natively on Windows too. Their setup deliberately aliases a
  real absolute directory — a displaced skill directory, a symlinked
  skills directory, a noncanonical allocation path, a renamed fixture
  ancestor, a retargeted workspace, a swapped project directory, a
  dependency alias, and four profile roots — so create that link as a
  real NTFS junction on win32, where a real directory symlink needs a
  creation privilege the account may lack, and keep the real POSIX
  directory symlink elsewhere. Junctions report as links to `lstat`, so
  the synchronous receipt, interloper timing, no-follow cleanup,
  rollback, refusal, outside-bytes, identity, and policy checks see the
  same semantics and ownership stays unchanged. Windows CI selects
  exactly these seventeen launch titles in the one probe step and these
  four profile titles in a dedicated step, and the coverage manifest
  declares them with the same anchored patterns; the POSIX behavior is
  identical.
