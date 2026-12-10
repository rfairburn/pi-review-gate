- Keep a Claude Code turn's review evidence when a message is queued into it,
  and name every root tool call in native Claude review bundles.

  Claude Code re-fires `UserPromptSubmit` with the turn's own `prompt_id` when
  a message is typed into a busy turn (observed on 2.1.340). The review
  coordinator treated that as a new boundary and discarded the turn's open
  observation interval, so that review pass and every Stop continuation
  after it retained zero tool events. The bundles showed only "Observations
  crossed an unmatched or closed boundary" and "No matching structured tool
  observations were retained". A repeat of the exact root prompt identity
  that still owns the open interval of the live exchange, including a Stop
  continuation, now joins it, as Codex steering already did. A repeat after
  the turn ended keeps the existing disclosed cut.

  - Every root call is named in the tool event digest by tool name, call id,
    and observed outcome. Calls whose payload is not captured (third-party
    MCP, `ToolSearch`, `Skill`, agent tools, or a payload that could not be
    retained) are marked "payload not captured", listed in a new evidence
    section, and the reviewer is told to corroborate them from durable state
    instead of treating them as missing work. Those names are outcomes only,
    never a call start, and never displace captured payload within the
    existing 200-event limit, including names kept from an earlier exchange.
  - Review Gate's own managed MCP tools (`Subtasks*`, `SessionSpawn`,
    `SessionHosts`) get exact schema projections: canonical input fields
    under the existing caps, and from successful results only a redacted
    status summary: outcome, task states, and group and conflict-gate status
    (`SessionHosts`: host ids and kinds from its structured result, no saved
    labels). A failed result, including an MCP result flagged as an error,
    keeps identity and failure outcome only, never diagnostics; the call's
    bounded input is still kept. The host keeps
    that payload only for its own exact MCP server name, and a managed call
    is always partial evidence, so Tools-only review eligibility is
    unchanged.
    Subtask transcripts, worker output, and review bundles are never copied.
  - No setting, review trigger, scope, approval, callback, status, or peer
    surface changes. Third-party MCP payloads are not captured.
