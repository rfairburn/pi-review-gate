- Pin literal LF bytes in three disposable Git fixtures — the accepted
  continuation handoff, landing-conflict-contract `makeRepo` (D1 text
  conflict), and the wave end-to-end dirty Git source case — by setting
  `core.autocrlf=false` locally right after `git init`. An ambient
  Windows `core.autocrlf=true` could rewrite checked-out bytes to CRLF
  and break the exact-LF, conflict, and restoration assertions.
