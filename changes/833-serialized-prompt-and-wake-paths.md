- Match serialized paths in wake and completion prompt assertions. The
  completion-guidance case in `entrypoint-deferred-discovery` searched
  the JSON-serialized `before_agent_start` prompt for the raw skill
  path, but production embeds the path as `JSON.stringify(skillPath)`
  and the test's prompt helper serializes the hook results with
  `JSON.stringify` again, so a Windows path's single backslashes are
  doubled twice and the raw path never appears as a substring there.
  All three positive prompt checks now assert the exact JSON-encoded
  quoted path, `JSON.stringify(JSON.stringify(skillPath)).slice(1, -1)`.
  The wake failure diagnostics case in
  `background-controller-notifications` searched the whole failure
  message for the raw durable-bundle wave root, but that path only
  appears inside the JSON-serialized recovery diagnostic, where each
  backslash is escaped, so the check now asserts
  `JSON.stringify(join(scenario.root, "wave-root"))` against the
  serialized `diagnosticJson`. Both assertions now match the quoted
  path byte-for-byte on POSIX and Windows alike. Every size bound,
  privacy exclusion, negative, availability, and toggle assertion is
  unchanged, the files add no platform branch, no production behavior
  changes, and no CI or manifest edit is required.
