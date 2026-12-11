- Run the six Pi reviewer fixtures through a real native Windows Node child.

  Each `pi-model-adapter` fixture configures a fixture-written `.mjs` script
  with a POSIX shebang as the reviewer command. On native Windows `spawn`
  hands that file to `CreateProcessW`, which refuses it, so all six failed
  with `spawn EFTYPE` before reaching an assertion: the adapter's real-child
  coverage — one native `--tools` allowlist and fresh session ids, session
  receipt refusal negatives, missing final text, terminal provider errors,
  and the retained-output cap — ran on POSIX only. Each fixture now builds
  its adapter through one test-local helper. On Windows the same script with
  the same argv is admitted through the adapter's existing host-admitted JS
  command seam, which the native host launches with the host Node executable
  and no shell; elsewhere the fixture stays the direct configured script
  exactly as before. The real child, its prompt stdin, JSONL stdout,
  artifacts, timeouts, fixture cleanup, every assertion, and every
  dependency injection including the one-megabyte retained-output override
  are unchanged, and production launch rules are untouched: an ordinary
  configured command still never resolves arbitrary JS. The file is
  classified in the Windows coverage manifest and its full-file selector
  joins the existing native Windows reviewer-adapter invocation; no new CI
  step is added.
