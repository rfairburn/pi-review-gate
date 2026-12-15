- Pin `core.autocrlf=false` in the disposable source repo of the
  executor-PWD regression fixture in
  `tests/wave-no-changes-regression.test.ts`. The fake executor writes
  literal LF, and a host `core.autocrlf=true` smudged the landed
  `pwd-output.txt` to CRLF on Windows, so the PWD line kept a trailing
  `\r` the cwd line did not and the equality assertion failed.
