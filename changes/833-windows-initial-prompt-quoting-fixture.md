- Make the exact initial-prompt quoting fixture stage on native Windows.
  The awkward temporary parent `a b"c'd\e $x;--flag` cannot exist there as
  one component: `"` is forbidden in a Windows file name and `\` is a
  separator, so the fixture failed in `mkdirSync` with EINVAL before any
  staging. The POSIX spelling stays byte-identical; on Windows the parent
  keeps the same single component minus exactly those two characters —
  spaces, a literal apostrophe, `$`, `;`, and flag-looking text — under a
  full path whose separators are real backslashes, so the same JSON
  quoting, exact instruction quotation, payload read-back, and cleanup
  assertions still run unchanged. The case joins the existing native
  selection of the Windows initial-prompt CI step, whose three anchored
  titles stay intact. No production behavior changes.
