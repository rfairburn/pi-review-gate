- Run five background-shell result-view cases on real Windows PowerShell
  through production `ShellStart` and the registered renderers. POSIX
  commands, assertions, and deadlines are unchanged; Windows asserts the
  documented identity split (numeric `pid` on both platforms, no
  `processGroupId`, no expanded `  PID: ` row, numeric pids in the
  returned records), and the three `ShellLog` producers write
  byte-identical UTF-8 payloads — LF endings, ten `TAIL-D` lines, 120
  `⏰✅` pairs plus 45 `⏰`, and the ESC/OSC/DCS-heavy line — via
  `[Console]::OpenStandardOutput().Write` of base64 built from readable
  strings with `Buffer`. The `TAIL-D` case now requires the tail and
  `done` in one snapshot, because real pilots saw the tail while the job
  was still `running`. Windows CI runs exactly these five anchored titles
  beside the native shell step, and the coverage manifest binds them.
