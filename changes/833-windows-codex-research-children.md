- Run the two real-launch Codex research executor fixtures as real Windows
  children. Both cases keep the owned shebang `.cjs` app-server fixture as
  the adapter command, and the adapter still runs its sandbox-argument guard
  first; because native Windows cannot exec that shebang directly, only
  these two tests install a win32-only seam on the shared
  `node:child_process` exports (the existing #231 precedent). The seam
  matches only the exact fixture command, verifies the guarded argv at real
  child dispatch — `["app-server", "--listen", "stdio://"]`, or
  `["-c", "model_reasoning_effort=\"high\"", ...]` ahead of it — relaunches
  that one fixture through the host Node executable with the original
  options, forwards every other launch unchanged, and is restored even when
  the run fails, with exactly one launch observed. Every JSON-RPC wire,
  steering, sandbox, catalog, and refusal assertion is unchanged; no child
  is faked and no case is skipped. Windows CI adds one separate anchored
  step carrying the four exact controls — the two real launches plus the
  two pre-launch refusal cases (sandbox-bypass arguments and the missing
  authoritative tool allowlist) — while preserving the existing #971
  selection, as every invocation of this file must cover its required
  native cases; the manifest declares the matching invocation.
