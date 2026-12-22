- Update the managed Pi fallback, packaged TUI, and locked CI runtimes to
  1.11.0. Executable selection and the Pi 1.0.4 minimum are unchanged.

  - Keep explaining why Review Gate refused a tool. Pi 1.11's codemode answers
    a direct call to a script-only tool with advice to call it from a script,
    which replaced the settings or captured-permissions explanation for denied
    tools. Both the primary agent and subtasks now report the real reason.
  - Keep a leading `@` in ApplyPatch paths, as Codex and Pi 1.11's own file
    tools do. `@types/x.d.ts` now names a file in the `@types` directory, where
    ApplyPatch previously used `types/x.d.ts`. Review evidence follows the same
    path. A patch that used `@` only as a prefix must now leave it out.
  - With Pi 1.11, choosing a file from the `@` picker in Review Gate's settings
    and question fields inserts the plain path without the `@`, as in Pi's own
    editor.
