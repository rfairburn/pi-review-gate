- Update the managed Pi fallback, packaged TUI, and locked CI runtimes to
  1.12.0, which includes Pi's fix for a slow version-range check in `semver`.
  Executable selection and the Pi 1.0.4 minimum are unchanged.

  Also update the dependencies `npm audit` flagged: `ws`, `linkedom`,
  `htmlparser2`, `domutils`, `css-what`, `cross-spawn` and `hono`.

  - Source checkouts now read web pages with `htmlparser2` 12, which follows the
    HTML standard more closely. Fallback text inside an `<iframe>` or
    `<noframes>` is no longer included, and an unclosed heading ends at the next
    heading.
  - An install of the packed release still gets `htmlparser2` 10, because npm
    ignores overrides there. `npm audit` reports its `domutils` 3 dependency,
    but Review Gate never calls the affected code.
