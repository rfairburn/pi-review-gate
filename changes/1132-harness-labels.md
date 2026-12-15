- **Session cards now name the harness each row runs.** The status line in the
  terminal sidebar and on Android session cards says `Pi`, `Codex`, or `Claude`
  where it used to say `agent`, for example `Claude running | input none`, so
  rows from different harnesses can be told apart at a glance.

  The names have their own colors: violet for Pi, cyan/teal for Codex, and
  orange for Claude. State words keep their existing colors, and cards keep
  their existing rows and dimensions. The one-line session summaries under
  Network activity use the same names, as plain text.

  A row from a paired host whose connection does not report the harness keeps
  the generic `agent` label, and the label does not change when that host's
  roster goes stale.
