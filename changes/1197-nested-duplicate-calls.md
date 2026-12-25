- Run only one of several identical calls that a `codemode` script starts at once,
  even when another extension delays one in the middle. Two could run before if
  the arguments were not an object, or were written differently but meant the
  same, such as `5` and `"5"`.

  - The message for a blocked repeat made by a tool that the script called now
    names that tool, instead of describing the repeat as the script's own call.
  - A test comment about the tool-protection override deadline is corrected
    (#1206). Its timing is unchanged.
