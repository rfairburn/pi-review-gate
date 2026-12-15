- Run the Claude reviewer stream and run-as-binary auditor fixtures as
  genuine children natively on Windows, where the direct `.mjs` spawn was
  refused with `EFTYPE`. Windows now launches the reviewer script through
  a real sibling `.cmd` shim (host Node, `%~dp0` lookup, `%*` forwarding)
  and the auditor through the host Node executable with the script path
  as the first shared argument, keeping the child's own argv exactly
  `["--shared", "--execution"]`. POSIX keeps its direct executable and
  `chmod`, every assertion is unchanged, and Windows CI schedules exactly
  the two titles declared in `.github/windows-test-coverage.json`.
