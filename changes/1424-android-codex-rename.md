- Replace the retired Android native host-caption rename flow with the Codex-only roster protocol.

  Android now carries the owner-minted Codex selection through roster rows and
  the edit form, negotiates `roster-codex-rename-v1` only beside
  `roster-native-v1`, and sends the exact run, row, backend, and selection
  fence. Only a confirmed `renamed` result closes the form. Refusal, unknown,
  stale or missing selections, and non-Codex targets never fall back to the
  retired caption flow; Pi rename remains a separate existing lane.
