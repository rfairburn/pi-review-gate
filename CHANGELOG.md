# Changelog

Notable changes to `pi-review-gate` are recorded here as per-build sections keyed to
the exact numbered prerelease each change ships in (`## [0.1.0-dev.N]`, matching the
`bN` tag and package version). The project is pre-1.0: no dated release exists yet,
and a curated normal `v0.1.0` release may be cut later at maintainer discretion — see
the release summary in [CONTRIBUTING.md](CONTRIBUTING.md#releases).

While a pull request is open, its topmost numbered section is a candidate for the next
build: CI predicts that number from the pull request's current base (first-parent
distance plus one), and the publisher re-validates it against the exact merged commit
before any remote write. If the base advances, the candidate is updated against the
new base and strict CI re-runs; a stale number never publishes. Changes made before
per-build attribution was adopted are preserved verbatim under
[Previous builds](#previous-builds), without invented per-build splits or release
dates.

## [0.1.0-dev.412]

- Wait for prompt delivery in the worker recovery and XML correction test fixtures
  so a fast fixture exit does not trigger an unintended retry.

- Make worker and lifecycle test executors wait for prompt delivery before doing
  their work so an early exit cannot cause an unintended recovery attempt.

- Keep background execution ownership changes, admission checks and pending
  work drains together across restore, detach and shutdown.

- Keep tab selection, page tracking and deferred restoration with the browser
  session that owns them.

- Give Claude background counts, agent lifetimes and the evidence for withdrawing
  a count one owner. Transcript reading stays with the acquisition controller.

- Give each Claude lane one owner for conversation identity, successor selection
  and the evidence that a background job still needs its launch files.

- Give Claude transcript binding, file watches, read coalescing and cursor
  settlement one owner while retaining acquisition policy in the controller.

- Separate per-connection Codex relay observation and close evidence from
  the transport that forwards terminal traffic.

- Give local status listeners and payload directories their own lifecycle. The
  broker still owns accepted connections, authentication and registration.

- Give the session host roster one owner for local slots, remote placement and
  ordering. Keep save retries, omissions and association pruning together in
  the persistence layer.

- Give local Saved listings, searches, opens and deletion checks a single
  owner that tracks the active catalog and drains admitted opens on shutdown.

- Give each managed tool call one owner for request validation, dispatch,
  result formatting and failure evidence across Pi and shared hosts.

- Give native hook, MCP and review deliveries separate owners for admission,
  cancellation and capacity release in the local broker.

- Give each native row its own launch transaction for provider preparation,
  backend lifetime, late results and launch artifact cleanup.

- Keep each native conversation’s review evidence settings, fallback decisions
  and recovery state together across prompts and Stop hooks.

- Group cancellation, deadlines, staged changes and response handoff for each
  native review hook in a single transaction.

- Give each native run separate owners for MCP calls and the Claude inbox,
  preserving their distinct binding and retirement rules.

- Give the session host terminal one owner for startup, frame output, keyboard
  observation, external editor handoff and shutdown.

- Give the selected peer session one owner for opening and retiring its content
  stream, publishing the viewport, and checking input and copy targets.

- Keep outbound peer connections, retries, routed views and retirement together
  under one destination owner, separate from incoming connections.

- Centralize outgoing peer request checks, reconnect waits and result handling
  while keeping destination leases and viewer sequencing separate.

- Keep manual force-merge and mark-clean transactions with their cancellation,
  settlement and conflict-gate bookkeeping, separate from worker dispatch.

- Give the session reporter a single owner for readiness, activity counts,
  registry refreshes and status snapshots.

- Give the session reporter separate owners for spawn, host listing and peer
  requests, with shared tracking for deadlines and reply settlement.

- Give each roster bridge separate owners for Saved sessions and review settings.
  The bridge still coordinates which response gets the shared channel next.

- Keep local and remote session name drafts, target checks and rename results
  together in the Sidebar name editor.

- Keep New-session drafts, host and provider choices, workspace options and
  authorization to submit together in the sidebar form.

- Keep Sidebar roster rows, selection, scrolling and reorder gestures with the
  evidence of what was drawn. The host still decides which order changes apply.

- Pair background worker events with their saved revisions in one publication
  owner across research, in-place and worktree execution.

- Keep Saved and review settings requests, reply assembly and cancellation in
  separate viewer-side handlers on the shared roster connection.

## [0.1.0-dev.411]

- Release the new consumer lease if publishing the application marker fails,
  so the unused generation is not kept alive by a failed launch. Existing
  leases stay in place.

- Capture the launcher and session host coordination lock’s identity before
  publishing it, so a failed identity lookup cannot strand a live lock and
  leave other launchers waiting. The host also leaves a replacement lock
  alone if the file identity changes during launcher handoff.

- Make the overlapping manual and automatic review test wait for the
  automatic review to reach the window claim instead of assuming a fixed
  delay is long enough.

- Reject incomplete Git output when a salvage command times out just as Git
  exits. A lost file listing no longer looks like a deletion, and a lost
  source check no longer credits pre-existing commits to the worker.

- Read the first Claude completion record when a new transcript appears
  before an earlier missing-file result arrives. The stale result no longer
  withdraws background counts.

- Keep the session worker limit in force when a worker from a previous session
  finishes after the new session has started work.

- Separate background execution storage, worker dispatch and restore decisions
  so each owns its state and ordering rules. Keep durable actions and session
  ownership checks in the controller.

- Give interactive browser sessions one lifecycle owner from admission to
  shutdown, including operation ordering, idle expiry and teardown failures.

- Keep each browser tab's navigation history and traversal logic together.
  BrowserHistory retains its existing entry limits, generation markers, and
  navigation behavior.

- Group Claude transcript title selection and read coverage in one ledger. Title precedence, publication timing, and session resets are unchanged.

- Separate execution failure snapshots from tool dispatch. Target selection,
  bounded task details, and landing warnings retain their existing behavior.

- Share Git-loss setup and teardown in checkpoint transition tests while keeping each scenario’s evidence and assertions explicit.

- Separate terminal pointer handling and written-frame checks from session host
  coordination. Keep gestures bound to the displayed layout and require the
  same feature-specific checks before acting on a written frame.

- Separate Pi conversation tracking, process shutdown and native review
  evidence so each follows the lifetime of the resource it describes.
  Keep row and launch-resource coordination in the instance manager.

- Separate native CLI argument planning and restore validation from process launch. Provider options and refusal rules are unchanged.

- Give the peer listener, incoming channel bindings and receiving grants one
  lifecycle owner. Keep routing and saved preferences in the coordinator.

- Keep remote Close reminders and in-flight requests together while leaving confirmation and dispatch with the session host.

- Keep setup child supervision separate from application staging and build policy. Cleanup confirmation, output limits, and termination timing are unchanged.

- Give Saved and Network their own sidebar components for editing, selection
  and confirmation. Keep focus and navigation shared across the sidebar.

## [0.1.0-dev.410]

- End a shortened candidate review patch at its last complete character. A
  size limit that kept three bytes of a four-byte character could leave a
  stray `�` in the review text. Literal `�` characters are preserved.

- Keep consecutive deny-picker bracketed pastes opaque without trapping later
  input. The router now chooses each marker from the active paste state, so
  mouse routing and a following Escape recover after two complete pastes.

  Regression coverage also checks split markers and pasted Enter/Ctrl+S while
  a second paste is active, with the query matched against the native Input.

- Find Pi-installed tools such as `rg` and `fd` in `ShellStart` jobs.

  A command moved from Pi's foreground shell to `ShellStart` could run a
  different system copy or fail with `command not found`. Jobs now put Pi's
  agent `bin` directory first on `PATH`, as Pi's own shell tools do, on Linux,
  macOS and Windows. A `PATH` that already lists the directory keeps its order.

- Pin the GitRead log filter test’s commit dates so its `since` cutoff stays
  later than the fixture history regardless of when the test runs.

- GitRead now rejects already-cancelled requests before launching Git, avoiding
  an unhandled child error when the executable is missing.

- Write the executor adapter tests' fake Node scripts through one helper.

  Test-only: 46 fixtures in `tests/executor-adapters.test.ts` now pass their
  source lines to a file-local helper that adds the Node shebang, writes the
  file, and makes it executable, instead of repeating those steps. Fixtures
  written from complete source strings stay inline. The generated scripts, test
  names, assertions, and deadlines are unchanged.

- Share renderer types in the tool-protection admission tests while keeping
  resolvers that always return a renderer distinct from those that can return
  `undefined`. Test behavior and registrations are unchanged.

- Move the Android client's connect gesture, local-network permission prompt, and
  connect dispatch into one internal owner per window, so that flow can be
  maintained apart from terminal and window code. Connect and permission behavior
  is unchanged.

- Extract application source input hashing and metadata validation into
  `scripts/application-input.cjs` without changing launcher freshness behavior.

- Move the text formatting for interactive browser tool results into its own
  module. Browser tools return exactly the same text, including diagnostics,
  fallbacks, and omission notes.

- Move the browser result renderer's terminal line wrapping into its own module.
  Browser cards keep the same grapheme handling, character widths, collapsed
  limits, and styling order.

- Move the fixed browser tool failure messages out of the web tool registration
  file into their own module. Every browser tool still reports the same failure
  text, recovery guidance, and redaction, chosen in the same order.

- Share how review checkpoints read the repository root that Git reports.

  Checkpoint discovery and the check for a missing repository now use one helper
  to remove the final line ending and the existing containment check to compare
  paths. Results, cancellation, and Git commands are unchanged.

- Share one fresh-process launcher across the four checkpoint restart tests.

  Test-only: in `tests/git-checkpoint.test.ts`, the restart tests start their
  child Node processes through one file-local helper, and the two tests that
  reload a record from its compact descriptor share one child script. Each test
  still starts its own process and keeps its fixtures and assertions.

- Keep native Claude tool-use correlations and observer verdicts with their lane owner.

  The owner now records, consumes, invalidates, retires, and bounds first-scope
  and successor correlations, including tool-name parsing and key reservation.
  The instance manager retains actual current-scope computation, provider
  transitions, live scope/revocation checks, and peer root proof/dispatch.
  Behavior and public correlation constants are unchanged.

- Reset Claude's root foreground status through one shared helper.

  Turn failures, unobserved turn ends, unreadable payloads, unseen root work,
  and full observation resets now clear the same five fields in one place.
  Reported status is unchanged: a `Stop` during an observed running turn still
  keeps the foreground, and tool state is cleared in the same order as before.

- Move the Codex app-server RPC implementation into its own module so the
  executor adapter and transport can be maintained independently without
  changing protocol, lifecycle, or adapter behavior.

- Share the held root-read fixture in the native Codex RPC status tests. Five
  test bodies (eight cases) covering delayed, failed, archived, and withdrawn
  root reads now arm one local helper that ignores the first root `thread/read`
  and exposes its request id live. Test names, assertions, timing, and coverage
  are unchanged.

- Parse Pi and external selections for reviewers and the executor through one
  private helper. Accepted values, defaults, and role-specific error messages
  are unchanged.

- Reassemble complete content transfers through one helper in three more
  session content protocol tests.

  Test-only: in `tests/session-host-network-session-content-protocol.test.ts`,
  the paged viewport, multi-message PNG, and tall clipped placement tests now
  use the existing `assembleContent` helper instead of repeating its loop. Tests
  with custom bounds or refused transfers keep their own assemblers. The frames,
  test names, and assertions are unchanged.

- Share the one-shot hold fixture across three more native review coordinator
  tests.

  Test-only: in `tests/session-host-native-review-coordinator.test.ts`, the
  cancelled-while-queued, cancelled baseline verification and cancelled
  checkpoint comparison tests now use the existing `captureHold` helper instead
  of three identical inline gates. Where each test arms, waits for and releases
  its hold is unchanged, as are the test names, time limits and assertions.

- Share one private helper across the four `tests/deferred-tools.test.ts` cases
  where a resolved host's native `tool_search` schema cannot be acquired. Each
  case keeps its title, host source, and expected error, still gets a fresh
  fixture and manager, and still proves that no fallback descriptor is
  registered and that the synthetic host is removed.

- Keep bracketed-paste tracking in a private helper for each deny picker. Keyboard and mouse routing still share the same paste state.

- Share one guarded console warning in scheduled dispatch (#796). The three
  reports that already tolerated a failing console reporter now use the same
  private helper, so a throwing reporter still cannot change a dispatch's
  outcome. Messages, timing, and all other notices are unchanged.

- Give review evidence settlement and all three backends one owner without
  changing review behavior.

  The shared settlement module owns the dispatcher, fallback and Git-loss
  recovery policies, and current-change collection. The review coordinator
  retains Pi/native lifecycle, claim ownership, paused/ask, and invocation
  orchestration; existing public exports remain intact. This is maintenance only.

- Move expanded Subtasks terminal-line primitives into a sibling module while
  preserving rendering behavior and isolating line construction and wrapping.

  The renderer, operation decisions, theme contract, and existing public exports
  remain unchanged.

- Reduce the changelog fragment check for unbalanced inline backticks to a
  yes-or-no predicate by dropping the stripped text that nothing used. Backtick
  pairing, escape handling and diagnostics are unchanged.

- Share the best-effort producer marker removal between the abandoned-generation
  check and finished builds, and drop an unused local. Generation root checks,
  owner identity decisions, retries and cleanup behavior are unchanged.

- Share GitRead's child-process supervision across buffered, byte-prefix, and
  paged runners.

  The common lifecycle is now typed and private, while runner-specific output,
  paging, and exit policies stay explicit. Hardened launch behavior, limits,
  diagnostics, and settlement timing are unchanged.

- Share the group progress counts and the unfinished-task list between
  completion summaries and other task notifications. Wording, line order,
  top-off guidance, archived counts and delivery behavior are unchanged.

- Share one reset for a session row's observed status across host shutdown,
  child exit, reporter reconnect, and reporter disconnect. Each path still
  clears its activity list and refresh state itself, in the same order, so
  session status behavior is unchanged.

- Share one private check for finished waves without an ownership lease between
  wave inspection, operation inspection and continuation. Which waves can be
  inspected or continued, and the messages shown, are unchanged.

- Count the rows of a settings menu's parts in one shared place when fitting the
  list to its pane and when locating the list for the pointer. The menu layout,
  row positions, and rendering order are unchanged.

- Move web page table indexing out of the main HTML extraction function and into
  its own helper, next to the table parser it uses. Table numbering, block order
  and offsets, size limits, and truncation notes are unchanged.

- Map every assessed Network storage status to its unattempted repair outcome in
  one exhaustive typed table, so a new status cannot silently fall through.

  Repairable targets skipped after an earlier failure use the same mapping.
  Repair reports and permission operations are unchanged.

- Remove the unused fuzz score from the patch engine so its private helpers
  return only the chunks and line positions they compute. Matching order,
  whitespace and end-of-file handling, errors, and patch output are unchanged.

- Extract the network sidebar's pending consent handles into a per-coordinator
  `PeerConsents` module, preserving approval ordering, expiry, and snapshot
  behavior while keeping transport and trust authority with the coordinator.

- Keep the Network form's listen-address suggestion and its address, port, and
  name checks in their own module, so these text rules can be read apart from the
  sidebar. The suggested `*:8088`, the error messages, and the limits are
  unchanged.

- Decide in one place whether a native Claude or Codex launch uses the plain
  default target: the built-in target id and command, with no configured args
  or environment. Windows Claude attach routing, the Claude inbox check, and
  the Codex callback check now share that rule instead of three copies. When
  each check runs, and the reason reported when one declines, are unchanged.

- Keep each tool-protection rule group's levels, heading, rules, and worked
  examples together in one ordered table that builds both the policy profile and
  the policy text sent to the auditor. The policy text, its revision, and what
  each protection level blocks are unchanged.

- Correct recovery documentation to match existing execution outcomes: bounded
  failure snapshots, accepted-checkpoint recovery, explicit retained-work
  salvage, and conditional conflict review bookkeeping. Manual fallback
  procedures and authority boundaries remain unchanged; no runtime behavior
  changed.

- Seed the release publisher tests' draft releases through one helper.

  Test-only: four draft fixtures in `tests/release-publish.test.ts` now share a
  file-local helper that adds the tag and the asset-free draft, instead of
  repeating the full release record. Each fixture still states its own body, and
  the owned-draft helper keeps its role. The seeded values, test names, and
  assertions are unchanged.

- Share the release scripts' checks for the main ref, ref type, repository, and
  commit SHA between the push and release-branch contexts. Rejection messages,
  their order, and each context's own event and plan rules are unchanged.

- Give each session host one place to schedule remote Saved requests, track
  outstanding operations by destination, and handle results. Main still verifies
  written frames and owns delete confirmations and resumed-row staging.

- Separate retired background activity checks from the execution controller.
  Cleanup still considers historical ownership, while activity reporting checks
  current work independently and discards stale results.

- Give reviews and reviewer questions one module for running reviewers,
  publishing their artifacts together, and combining results. Reviewer selection
  and evidence handling stay in the review coordinator.

- Extract internal roster deadline bookkeeping without changing deadline identity,
  cancellation order, pending order, or exactly-once settlement.

- Decide which capabilities the roster bridge owner acknowledges in one private
  helper, separate from accepting the hello. The hello handler keeps the
  protocol, authorization, and session-state steps, and viewers receive the same
  acknowledgement as before.

- Separate Saved conversation layout and rendering from the sidebar controller.
  Rendering and remote window retention now share the same scroll calculation.
  The controller still owns input, selection, and which displayed rows can be opened.

- Share the scheduled-turn host tests' config and scheduler setup.

  Test-only: in `tests/scheduled-orchestrator-turn-host.test.ts`, the common
  session fixture and the missing-`message_start` negative control now write
  their config, select it through the environment, and reset the scheduler
  through one file-local helper instead of repeating those steps. Each caller
  still enables and stops its own scheduler, and the negative control keeps its
  separate drive and teardown. Test names, assertions, session paths, and
  deadlines are unchanged.

- Share the scheduler fixture reset prologues without caching runtime state.

  Test-only: `runtimeFixture`, `dispatchFixture`, and `overlapFixture` in
  `tests/scheduled-runtime.test.ts` now use a private helper to reset the
  scheduler runtime, clear `PI_REVIEW_GATE_SCHEDULER`, and return a fresh
  switch state at each fixture's existing setup point. Test behavior and
  environment handling are unchanged.

- Build the option text for the subtask notification, operating mode, and bundle
  retention pickers in one private helper, so the rows shown and the lookup of
  the selected row can't drift apart. The `current` marker, the selected values,
  and keeping the current value on cancel are unchanged.

- Move the settings command's Escape ownership for its menus and host dialogs out
  of the command file and into its own module. Focus checks, release timing, and
  save and apply behavior are unchanged.

- Move background-shell terminal-cell wrapping into a dedicated module while
  preserving the existing result-view exports and rendering behavior.

- Share the sidebar's confirmation frame layout. Peer remove and revoke, quit,
  saved-conversation delete, and session stop dialogs now draw their header,
  body, padding, and bottom hints through one private helper. Their text, fit
  checks, and confirmation safeguards are unchanged.

- Extract the staged web settings block into a module-private helper without
  changing behavior.

  This scoped settings-persistence refactor preserves the existing guard,
  cloning, and raw-record handling while leaving Save, Escape, validation,
  canonicalization, and writes unchanged.

- Extract the tool-protection settings row construction into a private helper
  rebuilt on every menu pass. Row keys, labels, values, order, selected-name
  filtering, and counts remain unchanged.

- Remove unused bridge fixture imports from the scheduled image and native editor tests. Test behavior and coverage are unchanged.

- Keep the session content viewer's in-flight native copy in one record.

  The header source and withheld state now start and end together. The protocol
  assembler still checks the copy ID. Delivery, resets, and deadlines are unchanged.

- Remove the unused environment override parameter from the two private Git
  helpers for execution wave commits. Every Git command still takes a fresh copy
  of the process environment with the no-optional-locks settings applied last,
  and keeps the same working directory, timeout, and settlement handling.

- Read NUL-delimited Git path lists in wave capture through one shared helper.

  Path enumeration now passes its 15-second limit to the helper that overlay
  discovery already used with a 30-second limit. Argument order, output limits,
  cancellation, and waiting for the read-only Git process are unchanged.

## [0.1.0-dev.409]

- Clarify which folders shutdown keeps when Git is still running and where to find the retained folder path after a stalled workspace capture.

- Show the total number of sessions across hosts in the sidebar title. With
  remote sessions listed, `Sessions (3)` becomes
  `Sessions (3 local, 8 total)`. The total leaves out remote sessions marked
  `[stale]` and counts cards scrolled out of view. The cards themselves are
  unchanged.

- Honor wildcard steps in scheduled tasks’ day-of-month and day-of-week fields.
  For example, `0 0 */2 * *` now runs on odd-numbered dates instead of every
  night. Existing schedules with day steps may run less often.

- Stop retrying without pause when an abandoned application lock cannot be
  removed. If the system refuses the removal, as Windows can while another
  program has the file open, the launcher now waits between attempts and gives up
  at its normal time limit. An abandoned lock that can be removed is still taken
  over immediately.

- Report fresh landing conflicts with the same materialization outcome in the
  settled result and durable manifest.

  When the conflict callback confirms that markers and clean paths were written,
  `result.landing.conflictMaterialized` is now `true`; when nothing was written,
  the flag stays absent. Conflict detection, writes, and resolution are unchanged.

- Detect Android native catalog changes from the published roster projection.

  The roster endpoint kept a second copy of the last published catalog only to
  decide when its scope advances. It now compares against the projection itself.
  Withdrawing and re-advertising a catalog still starts a new scope each time,
  so an older queued create stays refused; an unchanged catalog on a later
  revision keeps its scope.

- Derive required Android content-frame keys from the allowed-key table.

  The reader listed every frame's keys twice, once as allowed and once as
  required. Required keys now come from the allowed keys, leaving out only
  `type`, which is read first, and the two optional keys: `subscriptionId` on
  `error` and `inputSource` on `content_begin`. Accepted and refused frames are
  unchanged.

- Simplify Android content-channel staging without changing connection behavior.

  Refusals now return directly from the registry's inline lock, and one non-null
  ready value carries the transport, a single RESUME plan, and its send guard.
  This removes nullable assertions and duplicate plan construction while keeping
  refusal precedence, identity reads, rechecks, listener delivery, and cleanup.

- Keep the Android content endpoint's in-flight copy header in one record.

  The copy id, source, policy generation, and withheld state were four parallel
  nullable fields that had to be set and cleared together. They now start and
  end as one value. Copy delivery, withholding, deadlines, and replay refusal
  are unchanged.

- Extract shared Android driver request helpers while preserving lane-specific races.

  Roster and selected-content lanes now use internal helpers for sending against
  driver completion and awaiting replies against completion. Phase checks, selected
  driver re-reads, reply types, STOPPED versus null failures, cancellation scope,
  select ordering, endpoint ordering, and teardown remain unchanged.

- Check the current session row for Android Close, Resume/Retry, Rename, and
  Codex rename in one shared place instead of four identical copies. Each action
  keeps its own refusal reasons and extra checks, and reports the same first
  refusal as before.

- Declare each Android roster frame schema's keys once instead of repeating
  allowed and required key lists.

  Schema lookup, allowed/required key checks, optional exceptions, schema order,
  refusal behavior, and wire encoding are unchanged.

- Define the recorded application-input stat fields once for the source index.

  Recording, marker validation, and the unchanged-input check now read the same
  ordered file and directory field lists. Record contents, digests, and reuse
  decisions are unchanged.

- Commit session status in the session-host broker through one shared step for
  pushed frames, late activity replies, and pending activity replies. Each path
  keeps its own admission checks, sequence check, and settlement order, and a
  host callback that throws is still contained.

- Move the BrowserSnapshot ref conversion out of the browser session manager and
  into the semantic inspection module, next to the parser it uses. Snapshot
  text, ref handles, size limits, and which refs stay usable are unchanged.

- Build the BrowserWait condition details in one shared place for completed and
  unavailable results. The displayed fields, wording, order, and styling are
  unchanged.

- Let the preparation authority take runtime/build directory names and the
  generation prefix from the shared build engine.

  Staging and recognition now use the same prefix. The accepted names,
  publication rules and ownership checks are unchanged.

- Share the cancellation acknowledgement and completion promise latches between
  automatic and command-driven reviews while preserving notice timing, wording,
  session guards and delivery behavior.

- Use one set of code fence, heading and section scanning helpers for changelog
  parsing, release folds and backport checks, instead of separate copies.
  Accepted changelogs and fragments, error messages and their order, inserted
  bytes and the release gates are unchanged.

- Decode Claude transcript rows and their byte positions in one shared place for
  the title read and the main transcript scan, instead of two identical loops.
  Titles, membership, malformed-row handling, and read limits are unchanged.

- Share one Claude SDK replay fixture across three executor adapter tests.

  Test-only: the tool-observation, invalid-parent scope-gap, and structured
  non-media result cases in `tests/executor-adapters.test.ts` now build their
  adapter through one file-local helper instead of three identical stubs. Each
  test still gets a fresh query and adapter, and its messages and assertions
  are unchanged.

- Point the browser guide to the permissions guide for clipboard grant and
  revocation details, keeping clipboard scope and safety warnings with the tool.

- Move the bounded Codex root item projection out of the native Codex TUI relay
  into its own module. The relay keeps sockets, authentication, the metadata tap,
  and request correlation, and still exports the same names. Item limits,
  clipping, redaction, and captured payloads are unchanged.

- Assemble chunked viewport, native input, and native copy payloads with one
  shared internal buffer owner instead of three identical copies. Each kind of
  transfer keeps its own header checks and replay rules, and the same transfers
  are accepted or refused with the same error codes as before.

- Share the release publisher's refusal to duplicate a detached owned draft.

  Release-branch and legacy publishing now use one private check for the same
  diagnostic. Release branches still refuse before reserving a tag, and legacy
  publishing still refuses after ensuring its tag and before creating a draft.

- Derive a queued task's dispatch state in one place for inspection, tool cards,
  and the scheduling counts. A queued task with a reserved launch or a runtime is
  still reported as starting, any other queued task as waiting for capacity, and
  dispatch order and stored records are unchanged.

- Use one shared check for unsupported control characters in captured command
  output and native tool evidence, so the two can't drift apart. Which text is
  kept, stripped or omitted is unchanged.

- Move execution path identity and positive-absence checks into a neutral leaf
  module so durable storage no longer loads restore policy.

  The original restore exports remain available for compatibility, while ENOENT,
  ancestor, and symlink semantics are unchanged.

- Route the external-agent reference guard through the shared pre-cascade
  baseline helpers, removing duplicated comparison logic while preserving
  resource IDs, deep equality, and the exact conflict error.

- Share failed spawned-child listener cleanup between the native CLI and Pi
  launch paths in `src/session-host/instances.ts`, preserving fallback exit
  registration, disposal order, contained errors, and fail-closed ownership.

- Consolidate Git blob object ID hashing in one shared leaf helper.

  Checkpoint records and wave landing now use the same in-memory implementation
  for SHA-1 and SHA-256 repositories. Streaming hashes, file-read budgets,
  object-format selection, and landing behavior remain unchanged.

- Share GitRead per-file patch page shaping without changing patch output.

  The `show(file)` and `diff(file)` paths now use one pure helper for hunk
  metadata, text clipping, and continuation details while retaining their
  existing execution, headers, diff basis, and error behavior.

- Move host-resource row projection, sanitization, and wrapping into the pure
  host-resources view formatter without changing sidebar rendering behavior.

- Use the same Unicode boundary check for tool protection identity fields and
  quoted text. Identity fields still stop at 256 UTF-16 code units or just
  before a character that would cross that limit.

- Share how in-place execution settles a resumed turn that did not complete.
  Deferred steering, steering that interrupts a review, and corrections now build
  the cancelled, timed-out, or failed result in one place. Statuses, summaries,
  and recorded fields are unchanged.

- Move task evidence assembly for `SubtasksInspect` beside its evidence reads.

  The background controller still resolves the task and its artifact directory.
  Root checks, operation-record refusals, live task fields, and results are
  unchanged.

- Share one kernel exit watcher between the native Main and POSIX launcher test
  harnesses instead of keeping two copies of the same state machine. The
  launcher harness still requires its pinned interpreter, working directory, and
  confined environment; registration, exit and error handling, deadlines, and
  stop escalation are unchanged.

- Share one path classification between planning a wave landing and rechecking it
  before writing. Both steps still observe the source separately, and conflict
  messages, line-ending equivalence, and write checks are unchanged.

- Share the session host's seven status fields between registrar updates and
  sidebar rows while preserving their values, order, nullish defaults, and
  separate activity handling.

- Share one evidence-settings fixture across the native review coordinator tests.

  Test-only: `selectEvidence` moves unchanged into the test file's shared
  harness section and replaces the equivalent inline config updates, including
  the restart-recovery fixtures. Updates that also change other settings or
  start from a different config stay inline. Test names, assertions, and
  reviewed behavior are unchanged.

- Share common native IO fixture construction between `openInputCase` and
  `openRedrawCase`, and reuse it for equivalent inline native IO setup.

  Test-only: `tests/session-host-network-session-content-host.test.ts` builds
  fresh row-a fixtures through one helper while preserving each test's setup
  order, geometry, modes, optional bounds and authorization, teardown,
  assertions, test names, and behavior. Fixtures with shared, preconfigured,
  timed, custom-host, or multi-row setup stay inline.

- Extract a shared synchronous environment copy for native version probes.

  Windows and POSIX keep their separate probe composition while sharing removal
  of bootstrap and prepared hook/review markers without mutating the launch
  environment.

- Build WebFetch and BrowserExtract page requests in one shared place instead of
  two identical copies. Argument validation, reported request details, and what
  each tool asks its page cache for are unchanged.

- Share the Network remove and revoke confirmation layout without changing its
  target-specific text, wrapping, or confirmation eligibility.

  The two panes now use one private formatter while retaining their distinct
  frozen targets, warnings, hints, geometry fallbacks, and Enter/y behavior.

- Check workspace text and native target labels in session Create requests with
  one shared single-line text rule instead of two identical copies. Each keeps
  its own character and byte limits, and the same text is accepted or refused as
  before.

- Share one live viewer guard across the peer coordinator's descriptive support
  facts.

  Native naming, blank Pi create, workspace create, and rename repeated the same
  connection checks and capability read. They now use one internal helper. Check
  order, live reads, treating a failed read as unsupported, and the extra clone
  prerequisite are unchanged.

- Leave the Windows `Path` spelling lookup for Pi child launches to the packaged
  launcher helper, which already finds `PATH` in any letter case. The extension
  no longer copies the environment to do the same thing first. Which Pi is
  found, the error when it is missing, and custom commands are unchanged.

- Share one waiter queue implementation between Pi's two settlement counts.

  The wake-hint count and the final-settlement count each kept their own copy
  of the wait, release, and failure code. Both now use the same mechanism while
  staying independent. Event meanings, guard order, error messages, waiter
  order, and teardown are unchanged.

- Keep each pending-question popup row's text, clickable item, and editor row
  together through wrapping, scrolling, and framing instead of matching
  separate arrays by position. Popup layout, scrolling, and pointer behavior
  are unchanged.

- Use the tool inventory’s codemode name in duplicate-call preflight so both recognize the same tool.

- Share the active queued-user-input predicate between notice counts and release
  processing so both paths select the same non-terminal deliveries without
  changing ordering or ledger behavior.

- Share the synthetic Android release test tool output, signing certificate
  constant and three Android assets through shared fixture helpers. `release-branch-publish.test.ts`
  and `release-publish.test.ts` keep their build numbers, signing labels,
  checksums, asset bytes, provenance formatting and assertions unchanged.

- Share the existing renderable-component predicate across presentation,
  message, and tool-result expansion adapters.

  This behavior-preserving refactor keeps non-renderable values on their
  existing fallback paths and leaves expansion state, hints, and backgrounds
  unchanged.

- Use the session reporter’s existing busy status mapping when an agent starts. The reporter still shows `Working` immediately without probing for idleness.

- Share the Subtasks result renderers' operation names, dispatch projection,
  and request/control matching in one renderer-neutral helper module.

  This is a behavior-preserving refactor: collapsed and expanded display,
  redaction, clipping, and fallback rules remain unchanged.

- Resume a delegated executor through one shared path for deferred steering,
  review steering, corrections and pass confirmation. Each still follows a
  failover successor, numbers its turns and reports failures as before.

- Retain review cycle records, publication-failure markers and final review
  reports as subtask evidence through one budget helper, and read cycle
  identity through one decoder. Which records are kept or counted as omitted,
  their digests and order, and every refusal note are unchanged.

- Centralize successful reviewer process metadata decoration across the four reviewer
  adapters as a behavior-preserving refactor, retaining result identity, optional
  fields, and diagnostic precedence.

- Share create-slot admission and acquisition across the roster bridge viewer's
  Pi, session-spawn, and native create requests.

  All three share the busy and limit checks, pending slot and deadline.
  Spawn still serializes its request and obtains its ID before spending a
  request number. Send checks, clone deadlines and results are unchanged.

- Unify roster bridge binding, run, and subscription-lifetime authorization guards.

  Create, rename, Saved, and Review-settings lanes keep their existing admission
  and reply boundaries while sharing the same live-state proofs.

- Share one Saved picker catalog-row DTO projection between initial listing and
  search so the paths cannot drift; fresh objects, fields, and result order stay
  unchanged.

- Check a saved conversation through one shared helper before resuming or
  deleting it, so the two paths cannot drift apart. Refusal reasons and their
  order are unchanged. Resuming still requires the recorded workspace to exist;
  deleting does not.

- Share one rule for whether a scheduled task's pinned worker can run it.

  Automatic disabling and Save validation each checked for a missing worker or
  one that cannot run research. Both now use the same check. Which tasks are
  disabled or rejected, the order of errors, and all messages are unchanged.

- Move the latest-disk catalog merges and post-validation reference checks of a
  settings Save out of `persistReviewSettings` into named synchronous functions
  in their own module. What a Save merges, preserves, refuses, and writes is
  unchanged.

- Share the scripted plain-selector driver across the four settings
  transaction suites, keeping each suite's UI setup, fixtures, probes, and
  assertions intact while preserving its existing failure text, show-capture
  timing, option-list aliasing, and Ctrl+S latch behavior.

- Give the settings menu's save warnings one shared order.

  Applying for the session, saving to disk, and saving from a session each
  listed validation, schedule-disable, and tool-protection warnings by hand.
  They now read them through one internal helper. Notice order, levels, text,
  repeated warnings, and the closing disk-save notice are unchanged.

- Choose the collapsed `ShellStart`, `ShellList`, `ShellLog`, `ShellSend` and
  `ShellStop` card through one shared helper instead of five identical copies.
  Partial, missing-detail, stream-failure and error results show the same cards
  as before, and each tool keeps its own layout.

- Move the session host sidebar's defensive copy of the Network snapshot into
  its own module, with the field rules it shares with local roster rows in a
  second one. The same snapshots are accepted, trimmed or refused, and the
  sidebar looks and behaves as before.

- Simplify stream-failure context scanning to collect only actual tool result IDs,
  removing the unused assistant-call set while preserving result suppression,
  deduplication, and diagnostic warnings.

- Share mouse, keyboard and key-release forwarding between expansion hints
  and tool row backgrounds. Wrapping a view still leaves unhandled events
  available to the host.

- Build the per-task results for a running wave's manifest in one place instead
  of three copies. The manifest is still written when a worker starts, on
  executing, reviewing and correcting updates, and when a worker settles, and
  its contents are unchanged.

- Remove unused request metadata from the web result renderer. Search and
  page details still use the same request and response values in the same order.

- Give the worker priority editor's working route one private owner in
  `src/settings/workers.ts`. Add, reasoning, move, exclude, and Back now go
  through it instead of each changing and staging the route in the menu loop.
  What is staged, and when, is the same as before.

## [0.1.0-dev.408]

- Give reviewers the earlier version of a file that was empty before a tool
  changed it. The review bundle now stores a zero-byte baseline artifact instead
  of listing the captured baseline as omitted. Missing and uncaptured baselines
  are still listed as omitted.

- Stop a failed review window update from overwriting its own retry. When one
  exchange file can't be written, the update now waits for the writes it already
  started, however slow, before it reports the original error. Previously a late
  write could replace a file in an exchange the retry had already completed.

- Record every row of a review bundle's `artifacts/index.json` through one
  helper that stores the content, tracks its write and adds the row. Which
  files are stored, listed as omitted or left out, and the index text itself,
  are unchanged.

- Remove unreachable integration cases from continuation manifest updates.

  A continued subtask is pinned as a single accepted commit, so its integration
  step either succeeds or throws. The private code now uses the success type
  and no longer handles conflicted or no-change results, or clears the same
  landing fields twice. Saved manifests, retries and landing behave as before.

- Queue Android peer pongs and polite closes through one control-frame path, so
  they share the same reservation, frame setup and release when refused. A pong
  that can't be queued still ends the channel with the same reason, and a polite
  close still ignores the refusal and stays bounded by its timeout.

- Move the session host's Network storage repair confirmation into its own
  module, with its frozen assessment, choice, drawing, keys and written-frame
  receipt in one place. The sidebar still owns the Network snapshot, focus and
  the repair request, and the dialog looks and behaves as before.

- Share the call and result pairing key and the content-free path snapshot used
  by the Primary before-and-after write checks. Both checks now use the same two
  private helpers. Which writes count as unchanged, and how a failed snapshot is
  handled, are the same as before.

- Share the file-handle fault wrappers used by the durable-write publication and
  settings config publication tests. Both suites now use one test helper to
  inject write, sync and close failures, stand in for directory handles on
  Windows, and close any real handle the writer left open. Each suite keeps its
  own filesystem patching, chmod recording and assertions, and test names and
  coverage are unchanged.

- Move creation, ownership checks and removal of the native review checkpoint
  directory out of the session host's instance manager into its own module.
  The manager still decides when to prepare, hand over and remove it, and
  review behavior is unchanged.

- Correct the notes on which Windows jobs run the `application-command` tests.

  The Windows coverage ledger and a CI comment said the symlink parent case
  failed on Windows and was not scheduled there. The Windows shell job already
  runs it, along with the base directory case. The Windows launcher job runs
  only the base directory case. This changes descriptions only: the tests, their
  filters and the CI jobs are the same as before.

- Correct the Windows coverage ledger for 17 test files that already run in
  Windows CI. Test selection and individual case skips are unchanged.

## [0.1.0-dev.407]

- Run the native MCP, settings, message expansion and image terminal tests
  without Python. They share a typed terminal helper that confirms the program
  it started has exited before the test ends.

  `tests/test-pty.test.ts` covers the helper on Linux and Windows:
  normal exit, a failure right after start, timeouts, and programs that ignore
  hangup and termination signals.

- Resolve the Cancel and Submit keys and their footer hints in one place for the
  Logging menus and the native text fields, so a remapped key shows and works
  the same in both.

- Stop waiting forever for a Git process that does not exit after it is killed.
  Review checkpoints, worker candidates, salvage, conflict merges and
  continuation checks now give up after 60 seconds and report
  `cleanup_unconfirmed`.
  - The failed step is not retried beside a process that may still be running.
    Folders it may still use are kept, with a few exceptions listed in the
    recovery guide.
  - Until such a process exits, worktrees of finished subtasks are kept, and a
    session that closes keeps the folders of landed subtasks and names them.
  - Salvage no longer misreads new files whose names start with `:`.
  - Salvage commands now stop after 10 minutes and a conflict merge after 5
    minutes. Neither had a limit before.

- A theme or host shortcut that cannot be saved is now reported in plain words.

  When the system refused the save, for example because another program had the
  settings file open on Windows, the session host showed the raw system error
  with private file paths. It now names the setting and says that the previous
  one is still active. Messages that help you correct a setting are unchanged.

- Fixed Host resources on desktop reporting a host change when refreshing a
  directly connected host. Desktop and Android now label platform values such
  as `darwin`, `linux` and `win32` as **OS family**.

- The reviewer guide and workflow docs now explain how to search both tool
  history indexes and the files they reference via `detailPath`.

- Reviewer tool indexes store the original detail once when a compact JSON
  or whitespace-folded preview can be derived from it. Distinct summaries
  remain available alongside the detail across Pi, Claude Code and Codex.

- Keep readable command output in reviewer evidence when terminal colours
  are present. A discarded stream now has an omission notice on the result
  instead of looking like empty output.

- Share one fixture between the native backend and native question tests.

  `tests/session-host-native-backend.test.ts` and
  `tests/session-host-native-question.test.ts` each kept their own copy of the
  prerequisite checks, synthetic environment, candidate staging, PTY
  observation, and cleanup. Both now use
  `tests/helpers/session-host-native-pty-fixture.ts`, so a fix there reaches
  both. The test cases, their assertions and deadlines, and when they skip or
  fail are unchanged.

- Share the Claude durable attach-route code between the status, review and MCP
  relays, so marker rules, bounded route reads and stdin limits have one
  implementation. Relay behavior and timeouts are unchanged.

- Fixed Network settings refusing every retry after a first save failed partway,
  until the leftover `peer-preferences` directory was removed. Trying again now
  saves into the directory the host already created and protected. A directory
  that was replaced, linked, no longer private, or never confirmed as protected
  is still refused.

- Test the real parent checkpoint code after a subtask lands, instead of a copy
  of it kept in the wave semantics tests.

  The cases now check which landed changes leave the parent's review and which
  parent edits stay in it, including when two subtasks land one after the other.
  They also run on Windows.

- Check the release job list against the CI workflow in tests. The existing
  `the nine ordinary CI check names stay byte-identical` case now also compares
  `CI_JOBS` in `scripts/release/branch-plan.cjs` with the job names rendered
  from the workflow files, so renaming, adding, or dropping a CI job without
  updating the release check fails the test instead of a later release.

- Render and record review feedback through one shared path.

  `/review-now`, automatic review and the native review coordinator now use the
  same rendering and recording steps, and delegated workers use the same
  rendering step. Each keeps its own checks and fallbacks, so review messages
  and outcomes do not change. An unused combined helper is removed.

- Stop repeated review corrections in hosted Claude Code when the last turn only
  read files, as Pi already does.

  When a review repeats the same findings and the files are unchanged, a
  successful read or search no longer counts as correction progress. Failed
  reads, shell commands and writes still do. Which turns are reviewed does not
  change, and the unresolved findings are still delivered.

  - For hosted Codex, this check uses a signal sent when a tool starts, which
    carries no result, so every reported tool call still counts as progress.
  - Pending reviews saved by an earlier build resume normally.

- Make shutdown and interrupt cleanup survive rejected durable saves.

  Shutdown now attempts every group save, signals and settles affected workers,
  performs artifact cleanup and association publication, and then reports the
  save failure. The session shutdown hook still persists session state and
  detaches execution tools before surfacing that failure.

  Interrupt still delivers the abort and verifies worker settlement after a
  rejected prerequisite save, then reports that failure to the caller. An
  unverified writer remains failed and unacknowledged, and merge-on-interrupt
  remains blocked when the final state cannot be saved.
  Added focused lifecycle regression tests and native Windows coverage. The
  #1442 pump behavior and scheduler policy are unchanged.

- Report a continued subtask's landing conflicts accurately. When a continuation
  writes conflict markers into the source workspace, inspection now says so and
  points to `SubtasksMarkClean`, as it does for an initial landing, instead of
  claiming the source is unchanged. Landing and conflict resolution behave as
  before.

- Keep the launcher's record of prepared code correct when launches overlap.

  When source files had only new timestamps, a launch could overwrite the record
  of a newer build that another launch had just published. The newer build was
  then listed under the older source, so a later start could rebuild needlessly
  or run code that did not match the checkout. The newer record is now left
  alone.

  A launch that waited for another one could also report success with no prepared
  code to run if the source changed during that wait. It now stops and asks you
  to try again.

- Stop the sidebar launch with an error when the selected managed Pi copy cannot
  be marked as in use. Previously the launcher could silently start a different
  Pi copy, or install a new one.

  Unsupported or invalid Pi copies are still passed over as before.

- Write every settings catalog entry through one shared helper. Config loading,
  settings edits, saving, and scheduled image preparation each had their own
  copy of the code that keeps IDs such as `__proto__` as ordinary entries.
  Behavior is unchanged. A new test covers pasted images in scheduled tasks
  with those IDs.

- Use the current reviewer fields in the shipped example configs.

  Seven files in `examples/` still selected reviewers with the legacy
  `review.activeReviewers` field. They now set `review.primaryReviewers` and
  `review.subtaskReviewers`, with the same reviewers in the same order for both
  layers. Configs that still use the legacy field load as before. The
  shipped-config test now also checks that every example stores both current
  fields and not the legacy one.

- Correct two outdated statements in the documentation.

  The documentation index no longer says every merge publishes a prerelease;
  it points to [Releases](https://github.com/rfairburn/pi-review-gate/blob/main/docs/releases.md)
  for when builds are published. The delegated execution page no longer says
  Claude research tasks are limited by a permission callback; it points to the
  [Security model](https://github.com/rfairburn/pi-review-gate/blob/main/docs/security-model.md#read-only-enforcement)
  for how read-only access is enforced. Nothing about how the software runs
  has changed.

- Extract viewer input ownership from the instance manager into a dedicated owner.

  Viewer records, target and geometry decisions, input scopes, and clipboard
  recipient selection now live in `viewer-input-owner.ts`; manager and owning-host
  interfaces, PTY ownership, and freshness fences remain unchanged.

- Replace the retired Android native host-caption rename flow with the Codex-only roster protocol.

  Android now carries the owner-minted Codex selection through roster rows and
  the edit form, negotiates `roster-codex-rename-v1` only beside
  `roster-native-v1`, and sends the exact run, row, backend, and selection
  fence. Only a confirmed `renamed` result closes the form. Refusal, unknown,
  stale or missing selections, and non-Codex targets never fall back to the
  retired caption flow; Pi rename remains a separate existing lane.

- Keep the interactive browser tool names in one list that both tool
  registration and result rendering use, so the two can't drift apart. Tool
  names, order, availability and rendering are unchanged.

  The registration tests in `tests/browser-render-registration.test.ts` now
  compare that list with the tools actually registered, and check that each
  one's failed result is labeled with its own name.

- Keep reaped background-shell jobs from waking a replacement session.

  Late output matches and close-driven exits from removed jobs are suppressed on
  every shell route, including ordinary routes. Active jobs, including MSIX,
  retain their existing wake delivery, and process/ownership cleanup is unchanged.

- Let the host exit as soon as a stopped background job has settled. Each stop
  left a four-second forced-stop timer running after the job was gone, so
  closing a session right after a stop could wait for it. A process that ignores
  the stop, or that outlives the job's shell, is still forced out as before.

- Saving settings now checks worker and reviewer commands the way they are
  started.

  The check for `generic-cli` and `run-as-binary` commands used only the `PATH`
  Pi was started with and accepted a directory as a program. It now uses the
  `PATH` set for the agent and role, and accepts only executable files.

  - On Windows, a `.exe` or `.com` program is found with or without its
    extension. A `.cmd` or `.bat` file is rejected for these two adapters,
    because they cannot start one.
  - On Windows, Pi workers and reviewers need the `pi.exe` or `pi.cmd` file that
    is actually started.
  - A missing Claude Code or Codex CLI still gives a warning and does not block
    saving. How workers and reviewers are started has not changed.

- Release a waiting question when its session is replaced by one that cannot be
  identified.

  A new session without a usable identity left the previous session's pending
  questions, notices, and waiting tool calls in memory, so a waiting call stayed
  open until a later session started or ended. They are now dropped right away,
  as with any other session change. A question whose run was already stopped
  also no longer leaves its wait behind.

- Move the session host's Logging settings pane into its own module, with its
  draft, menus, keys, mouse targets and save request in one place. It looks and
  behaves as before.

- Removed the unused standalone chat-editor construction and theme code from
  `src/host-editor.ts` and corrected comments that still named it as the owner
  of embedded editors. The native editor bridge already provides the editor for
  the `/review-settings` text fields and the question free-text row, so editing,
  question input and keybindings work as before.

- Require the shipped completion skill during release archive verification.

  A synthetic archive missing only `skills/pi-review-gate-completion/SKILL.md`
  previously passed `verifyTarball`, even though package smoke and launcher
  provisioning already require it. The release check now rejects that archive;
  package contents and publication gates are otherwise unchanged.

- Count every model response in a Pi reviewer's token summary. A reviewer that
  read files before answering was shown with only its last response's tokens
  and cost, although the notice says "this pass".

  Each response now counts once, however many streaming updates or replayed final
  events repeat its usage, and a response cut off mid-stream counts at its last
  reported usage. A new turn or assistant response still counts separately, even
  when its text and usage are identical. Delegated Pi workers record their turn
  usage the same way.

- Share one Android controller test harness across the New Session tests.

  Test-only: `CreateWorkspaceControllerComponentTest`,
  `CloneWorkspaceControllerComponentTest` and
  `NativeCreateControllerComponentTest` now take their controller setup,
  teardown, synthetic registry and runtime observations, and refresh from
  `WorkspaceControllerHarness` in its own file. Each test keeps its own hosts,
  capabilities and assertions. Create and clone retain their 10-second runtime-close
  timeout. Native-create overrides only the runtime-close step and still awaits close
  without that timeout, as before the extraction.

- Release body, asset naming, provenance checks, and release-branch notes
  rendering now live in one shared release-records script, separate from the
  code that creates tags, drafts, and uploads.

  Release planning and published-release verification use it directly instead
  of loading the publisher. Release contents, size limits, verification of
  earlier releases, and release gates are unchanged.

- Remove a duplicate copy of the "every path treats an unverifiable birth as a
  possible live holder, never as staleness" test in
  `tests/managed-generations.test.ts`, keeping one copy of every assertion.

- Keep the same bounded UTF-8 prefix regardless of JSONL input chunk boundaries.
  After a character is dropped, later input is still counted but cannot be
  spliced into the retained text; `clear()` and `set()` still reset the
  accumulator.

  A new regression covers whole and split `ab🙂ignored` inputs, byte totals,
  truncation, and reset behavior, with whole-file Windows coverage.

- Match `/tree` branch switches to session reopening by seeding the destination
  active branch for tool-protection evidence after reset and display restoration.

  Previous-branch and live approval state stays cleared, audit bounds remain
  unchanged, and restored approvals remain historical rather than authorization.

- Keep ordinary async question answers on receiver-dependent hosts by preserving
  the host when sending in idle and steering modes.

  This matches notice-details delivery and prevents answers from being silently
  dropped. Regression coverage checks both modes, exact content, and routing;
  abort and waiter behavior is unchanged.

- Keep starting queued subtasks when a warning about changed settings cannot be
  saved or shown. Before, either failure stopped the whole queue and left an
  unhandled error, even for unrelated subtasks.
  - The warning is still saved before the subtask starts. If it was saved but
    could not be shown, the subtask starts and its activity records the problem.
  - If it could not be saved, the subtask stays queued and a notice says why.
    Other subtasks start. The queued one is considered again the next time the
    queue is checked, for example when another subtask finishes.
  - A scheduled task whose chosen worker was removed still fails when that
    result cannot be saved. The notice now says so, and the queue moves on.
  - When the owner changes during invalid-pin handling, suppress the outgoing
    owner's unsent notice while still finishing saves and wake cleanup. The
    restored owner can still send its own notice.
  - A subtask whose session was closed while its warning was being shown is no
    longer started afterwards.
  - Reopening a session defers queued dispatch and scheduled-route invalidation
    until the saved conflict gates are installed; the restore's final pump still
    performs the normal dispatch or invalidation.

- Keep tool search and ApplyPatch results inside narrow panes when they contain
  Chinese, Japanese or Korean text or emoji.

  Rows are now measured in terminal cells the way Pi measures them, so a long
  CJK query or a run of ✅ no longer produces rows wider than the pane. A
  collapsed tool search still ends in an ellipsis on one line, expanded results
  still show every character, and a joined emoji is split between rows only when
  it is wider than a whole row.

- Build recovery checkpoints through one shared helper so executor retries,
  finished turns, and restart reconciliation use the same immutable refs and
  NUL-safe changed-path inventories.

  Caller-specific checkpoint IDs, normalization, timestamps, Git environments,
  and the #1403 child-settlement behavior remain unchanged.

- Read Windows PowerShell lookups through one set of rules, whether a lookup runs
  synchronously or asynchronously.

  The search order, the single retry after a timeout, and the error shown when
  no PowerShell is found are unchanged.

- Share the local due-time formatter between scheduled events and launch
  notices, preserving exact timestamp text and distinct offsets for repeated
  DST hours.

- Extract native provider launch ownership from the instance manager into a
  dedicated owner.

  Startup prompt staging, the provider race and its cancellation, hook, MCP and
  review lease adoption, the owned Codex backend's startup handoff, and their
  cleanup now live in `native-provider-launch.ts`. Launch, Stop and cleanup
  behavior is unchanged. The instance manager still owns row admission,
  terminal processes, stopping, and status observation.

  The owned Codex Stop test now also checks that a provider answering after the
  Stop has its staged files released exactly once.

- Retire in-flight terminal image decodes on every image clear.

  `TerminalSurfaceView.clearImages` now advances the image decoder generation
  before recycling retained state, including binding removal, contradictory
  sources, zero grids, rejected layouts, detachment, and graphics-free frames
  with no placements. `prepareImages` reuses that generation rather than
  advancing it again. The Android instrumentation regression holds decodes
  across these clear paths and verifies stale results are recycled without
  occupying the bitmap budget.

- ApplyPatch now uses one shared limit and clipping function for the requested
  patch and per-operation diff previews in its result details. Behavior is
  unchanged: previews keep the first 4000 characters, longer ones end with the
  same truncation marker, and the full patch is still applied.

  New tests cover previews at and just over the limit for successful calls,
  failed calls and individual updates, and also run on Windows.

- Share retained exact-name tool picker mechanics between denial and audit
  settings without changing their policy or labels.

  Both pickers now use the same row construction, Back navigation, search and
  cursor retention, and toggle loop. Unavailable names remain reversible, the
  discovery loader stays exempt, and an empty audit selection still rolls back
  to its opening value.

- Consolidate Pi and native CLI PTY adoption into one synchronous helper while
  preserving reader settlement, exit guards, and terminal data handling.

- Move the session host's Theme settings pane into its own module, with its
  selection, drawn rows, pointer targets, pending save and rendering in one
  place. It looks and behaves as before.

- Restore Android component test compilation by adapting the native rename test
  to the shared workspace controller harness. The rename assertions and app
  behavior are unchanged.

- Check that release documentation linked from the changelog exists instead
  of rejecting links to the published release guide.

- Deduplicate the shared captured stdout/stderr accounting in the Claude, Codex,
  and Pi executor adapters while preserving output values, field order, and
  lifecycle and termination-error behavior.

- Read the Codex callback facts, operator-input, stop and handshake proofs in one
  focused module, so a callback sender and its loss label share the same root
  checks in the same order. Callback delivery, reasons and pauses are unchanged.

- Synchronize the in-place temp-workspace cleanup test with controller shutdown
  so artifact removal cannot race the final durable save.

- Move the session host's Host shortcuts pane into its own module, with its
  draft, field switching, validation and drawing in one place. The sidebar still
  owns the active shortcuts and every save, and the pane looks and behaves as
  before.

- Move generic sidebar text sanitization and code-point counting into a pure
  helper module without changing rendering or validation behavior.

- Move the session host's pure activity, owned-count, and native-session
  normalization helpers into `status-normalization.ts`, while preserving the
  existing manager exports and status behavior.

- Watch one background task without hearing about its siblings. `SubtasksWatch`
  now accepts an optional `taskId`, in Pi and in Claude Code and Codex sidebar
  sessions.

  The checkpoint reports only that task, plus a count of the other active tasks.
  Only that task's own events match or cancel the watch, so a sibling finishing
  no longer ends it. Task watches run alongside each other and alongside a watch
  on the whole execution.

  Steering no longer cancels a watch. Previously, a steer that couldn't be
  applied cancelled the execution's watch while its tasks kept running.

## [0.1.0-dev.406]

- Keep tool history across review passes in Pi, Claude Code and Codex. Reviewers
  can follow calls to results, distinguish native child activity, and inspect
  earlier logs and file versions without loading the whole session. Oversized
  text keeps both ends and marks the omitted range. Recognized writes by
  native Claude Code and Codex children count toward the parent’s review
  without attributing those writes to the parent. Reviewers can compare
  outgoing and incoming `SessionSend` messages and inspect outgoing
  `SubtasksSend` messages, with best-effort secret redaction.

- Workers can use `SubtasksSend` to tell their own parent about findings or
  questions before they finish. The parent decides what to relay with
  `SubtasksSteer`. Turn off **Worker messages** in `/review-settings` →
  **Subtasks** to disable it for new launches.

- Check a host's resources before starting work. The **Host resources** menu
  action opens a fresh snapshot in the desktop right pane or on a dedicated
  Android screen. Refresh it on demand without adding metrics to the sidebar.

- Keep interrupted follow-up edits when continuing a subtask after a crash,
  including during review or before landing. If required tool observations
  are missing, Continue now refuses before queuing work and explains how to
  salvage the files.

- Stop Windows terminal tests failing when the exit code arrives after the exit event.

- The session host no longer loses a save on Windows because another program,
  such as a virus scanner, briefly has the file open.

  Saving the session list, appearance, shortcut and logging settings, managed
  subtask links, Claude attach routes and the Codex review hook now tries up to
  five times, 50 ms apart, without freezing the interface. A save that still
  fails leaves the previous file in place and is reported as before.

- Review evidence now names a file one way when a Windows folder is opened
  through its short name, such as `SHORTN~1`.

  Before, a workspace file could be sent to the reviewer twice under two names,
  or be treated as a write outside the workspace. Links are still not followed
  when deciding whether a file is inside the workspace.

- Reviewers are no longer told that a Windows temporary file is a high-risk
  permanent change when the temporary folder is spelled with its short name.

- Stop the wave worktree tests failing on Windows when a process id is reused.

- Stop a viewer input test racing the Windows stop grace period.

- Stop process teardown tests failing when Node reports an exit late.

## [0.1.0-dev.405]

- `SubtasksWatch` can now wake once on a matching new worker tool call, recorded result, or message. Filter by source or set a deadline to wake on whichever happens first.

- Start fewer Git processes when loading review checkpoints and checking subtask
  worktrees. Questions that were asked one after another now share a Git process;
  every check and refusal is unchanged.

- Stopping a Pi, Codex or Claude worker on Windows no longer sometimes reports uncertain cleanup after all of its processes have already ended.
- Interrupting a Claude worker on Windows now ends every process it started, instead of stopping only the main one and reporting that shutdown was not verified.

- Browser, web and session tests now close their local servers even when an earlier cleanup step fails, so one failed test no longer keeps a full test run from ending.

- Cancelling a review on Windows no longer sometimes warns that reviewer processes may still be running after they have all been stopped.

- The browser download tests no longer leave a file write running after a test ends, which could fail the whole test file on a busy machine.

- A popup that closes or crashes while the browser is still setting up its tab is now noticed. Before, the closed tab stayed listed, and closing the browser then failed and blocked further browser use.

- On Windows, saving automatic review state and recording a review delivery now retry briefly when another program has the file open. Before, one refused save could stop review feedback from being sent. If a save still fails, the warning now includes the error code.

- `BrowserExtract` no longer discards a page it has already read when Chromium takes more than five seconds to close, which can happen on a busy computer. It now allows 20 seconds and still fails if Chromium never closes.

- The interactive browser no longer stops working until Pi restarts when Chromium takes more than five seconds to end after a forced stop, which can happen on a busy computer. It now allows 15 seconds and still fails if Chromium has not ended by then.

- A Claude worker that times out or is cancelled now ends together with every program it started. It is also stopped when it is too stuck to answer the interrupt; before, such a run could wait forever.

- Tests now wait for another process to write its result file, not just create it, and fake workers retry a file replacement that Windows briefly refuses. A busy machine no longer fails these tests.

- Release builds now work on Windows when Git's `tar` is first on `PATH`, and the check that installs the packed release allows more time for a cold npm install.

- Give reviewers the exact patch when a subtask's worktree snapshot times out,
  whether it was taken before the subtask started or after it finished.

  On a busy machine, most often on Windows, either snapshot could exceed its
  time limit. The review then fell back to Tools only, or did not run, even though
  Git could still produce the patch from the base commit to the candidate.

  - Each review round now tries the patch again, whatever happened to the
    snapshot or to an earlier round. The review says that the snapshot is
    missing and what that leaves uncovered.
  - If the patch itself is unavailable, the snapshot-failure fallback setting
    applies as before, both On and Off.

- Wait for interrupted Git commands to exit before a subtask reports that it has
  stopped.

  Interrupting a subtask while it captured the workspace, prepared or combined
  worktrees, or planned a landing stopped its Git command but did not wait for it
  to exit. On Windows the command could briefly keep the workspace folder open,
  so deleting or renaming that folder right away could fail.

  - If a stopped Git command doesn't exit within 60 seconds, the subtask fails
    and says so. These steps aren't retried or reported as a clean stop, and a
    folder that Git may still be using is kept. If only the final worktree
    cleanup is stuck, a finished subtask keeps its result and shows a warning.
  - A temporary capture folder that can't be deleted at first is retried for
    about a second. If it still can't be deleted, a warning names it.
  - A continued subtask now keeps other work out of the source folder until its
    landing has finished. The lock was released as soon as the landing started.
  - Test-only: the `#824 real owner` test now reports shutdown and detach errors,
    retries removing its folder for a limited time, and names a folder it leaves
    behind (#1306).
  - Test-only: two `#772` tests no longer fail when a baseline capture takes more
    than five seconds. If the prompt returns before the baseline is published,
    they fail at once and show its answer.

- Update the managed Pi fallback, packaged TUI, and locked CI runtimes to
  1.12.0, which includes Pi's fix for a slow version-range check in `semver`.
  Executable selection and the Pi 1.0.4 minimum are unchanged.

  Also update the dependencies `npm audit` flagged: `ws`, `linkedom`,
  `htmlparser2`, `domutils`, `css-what`, `cross-spawn` and `hono`. An install of
  the packed release still gets `htmlparser2` 10, because npm ignores overrides
  there. `npm audit` reports its `domutils` 3 dependency, but Review Gate never
  calls the affected code.

- When a review checkpoint or a landing has to stop a Git process, it now waits up
  to 60 seconds for that process to stop. If it does not, the result is
  `cleanup_unconfirmed`: nothing is retried, and files Git may still be using are
  kept (#1320, #1321). The recovery docs now say that locks are still released
  and the subtask can still be continued after that result (#1324).

- Keep successful subtask landings visible when saving a record fails, and
  warn instead of repeating the landing. Cancelling a continuation now stops
  retry waits promptly. A conflict at the final workspace check wakes the
  orchestrator even when no markers were written. Live tasks that stop without
  an explicit interrupt also report their cancellation.

- Choose a logging level with the mouse or arrow keys instead of typing it.
  In Settings → Logging, you can also click to edit either rotation value and
  click Save or Cancel.

- Choose a logging level from a submenu that marks the current choice. Save and
  Cancel now appear as menu rows below the rotation settings, not in the footer.

- Keep the files a subtask already landed when its next continuation was interrupted
  while starting.

  Continuing a landed subtask recreates its worktree. If that was interrupted, the
  next continuation used the unfinished worktree, and its landing deleted the files
  landed earlier while still reporting success. An unfinished worktree is now
  recorded, removed and recreated from the checkpoint. If Git may still be running
  in it, or the application stopped before that was known, the continuation is
  refused and names the folder to check and the marker file to delete.

  A worktree left locked by a stopped `git worktree add` no longer blocks creating
  it again.

- Notify the orchestrator when restoring a session pauses one of its subtasks,
  instead of leaving the task to be found by inspection.

  The notification says why the task is paused and what to do next. For example,
  a task with an accepted checkpoint says to inspect it and force-merge it, which
  does not run the worker again. A worker lost in a crash during its first
  turn says whether it can continue, be salvaged, or must be replaced. A task
  with an unresolved conflict says to copy newer edits out before clearing it.

  - Each pause is reported once in Pi, Claude Code and Codex sessions. Restoring
    the session again while the task is still paused does not repeat it.
  - If the session closes before it can receive the notification, the next
    restore sends it.

- Filter `SessionPeers` and `SessionHosts` in Pi, Claude Code and Codex so only
  matching sessions and hosts reach the model. Compare operating systems,
  native architectures, CPU usage, free RAM and free space by volume before
  choosing a local, direct or relayed host for `SessionSpawn`.

`SessionPeers` now reports and filters background-only work separately from idle sessions. It includes active task and shell counts when known, without changing message delivery.

- Stop crediting a subtask's correction with earlier work after a Tools only
  fallback.

  The review bundle's record of the next correction could show everything since
  the subtask started. It now says that the correction's own change was not
  measured. Reviewers already received the right full patch.

- Keep the files a subtask already landed when the removal of its worktree was
  interrupted.

  A finished subtask's worktree is removed. If that stopped partway, because Git
  was killed or another program was using the folder on Windows, the next
  continuation used what was left. It could delete the files landed earlier while
  still reporting success, or fail each time because the folder was no longer a Git
  worktree. An unfinished removal is now recorded, and the worktree is recreated
  from the checkpoint. If Git may still be removing it, the continuation is refused
  and names the marker file to delete.

- Stabilize the Codex TUI relay buffered-reset regression test.

  The fixture now corks the relay-side client write so the reset occurs with a
  genuinely pending forwarding write, rather than relying on TCP buffer timing.
  The orderly-drain and fully flushed controls still omit `forwardingIncomplete`;
  no product behavior changes.

- Steer several subtasks, or a whole execution group, with one `SubtasksSteer`
  call.

  When a decision affects more than one worker, the orchestrator no longer has to
  repeat the instruction for each task. `taskIds` steers the tasks it names, and
  `all: true` steers every task the group holds at that moment. Both need
  `executionId`. Steering one task by `taskId` works as before, and leaving out
  the target in a group with several tasks is still refused.

  - Each task is steered on its own, and the result lists every task's status.
    Tasks that are finished or stopped are skipped. The call fails only if no
    task took the instructions; a partial delivery says so.
  - An unknown task handle refuses the whole call before anything is sent.
  - `interrupt: true` works with both forms and applies to every steered task.

## [0.1.0-dev.404]

- Correct a code comment about refreshing a remote host's available agents.

  It said a refresh is refused as busy while another refresh is running. The
  second request shares the first one's result instead. Only the comment
  changed; behavior is the same.

- Show `callbacks paused · N missed` instead of a red `callbacks down` after you
  press Esc in a managed Codex conversation. The line clears as soon as you
  continue. Missed results are not replayed; use `SubtasksInspect` to see them.
  Lost connections and stops the host cannot attribute to you still show
  `callbacks down`, and the diagnostics log now names the exact reason. Paired
  hosts, relayed hosts and the Android client show the pause too when both sides
  have this version; otherwise a pause still shows there as before (#1060).

  A `callbacks down` line caused only by a missing sender, for Claude Code as
  well as Codex, can now clear when the host sees the sender return instead of
  waiting for the next managed tool call or successful send. A failed send still
  needs a later successful one.

- Run the local full test suite with more test files at once on machines with
  enough CPUs: three quarters of the logical CPUs, at least 4 and at most 12.
  `PI_TEST_CONCURRENCY` sets another number. CI keeps its own fixed limits.
- Fix three tests that failed on a busy machine because of their own timing. One
  gave a capture 30 ms that earlier steps could use up, and two allowed a cleanup
  lock only 200 ms of slack. Product code is unchanged.

- Start fewer Git processes in the local tests. Landing, checkpoint, worker and
  controller tests copy the first repository a file builds instead of rebuilding
  it, and three release test files reuse repeated Git object reads and writes.
  One full case in each of those release files still makes every Git call.
- Give a session host reporter test and three checkpoint tests time limits that a
  busy machine can meet.
  Product code is unchanged.

- Make the Windows tests much faster by sending their file permission checks to
  one PowerShell process per test file instead of starting a new one for every
  check. The checks still run the product's own scripts against real files, and
  a new test compares both ways. The permission helper's own tests, and at least
  one case or file for each protected area, still start a process per check as
  the product does. Product code is unchanged.

  Most sidebar roster cases, and native launch cases about arguments or injected
  failures, now use the light Windows policy that checks object types. Two
  shell and wave cases get a longer limit for a slow first start.

- Fix a test that could fail by chance in Windows CI after #1287. It compares
  the order of protection checks between two runs of the native Claude
  attach-route store. One run used an instant stand-in check, so two directory
  changes could share a timestamp and the store then correctly skipped a repeat
  check. That run uses the real Windows protection check again (#1182).

- Run only one of several identical calls that a `codemode` script starts at once,
  even when another extension delays one in the middle. Two could run before if
  the arguments were not an object, or differed only by a common conversion, such
  as `5` and `"5"`.

  - The message for a blocked repeat made by a tool that the script called now
    names that tool, instead of describing the repeat as the script's own call.
  - A test comment about the tool-protection override deadline is corrected
    (#1206). Its timing is unchanged.

- Fix timing races in the native session tests that could fail unrelated
  changes. These are test-only fixes; no relay or acquisition behavior changes.

  - Three Codex relay tests could start a byte comparison before the previous
    frame had reached the fake TUI: the id-bearing frame, unreadable terminal,
    and invalid `turn/start` envelope tests. They now wait for that whole frame
    first. The comparisons are as strict as before. The retired turn test
    measured the same way, so its wait could end early; it has the same fix.
  - The Claude test that keeps running work across `/clear`, `/resume`,
    compaction, and a new transcript now waits for reads of both the old and new
    transcripts before it checks the counts.

- Recover a remote host's session list when it goes stale but its connection stays
  open. Before, a relayed host could stay `[stale]` on every viewer after the
  relay itself was showing it as current again.

  An owner under heavy load can end one viewer's roster subscription without
  closing the stream. Nothing asked for it again. The viewer now requests a fresh
  roster after 1 second, then at longer intervals up to 30 seconds. This covers
  direct, reverse and relayed hosts.

  - A reverse or relayed route whose new roster stream fails is retried on the
    same delays instead of being abandoned. Its last rows stay visible as stale.
  - Retries stop when the route is withdrawn or access is refused. No connection
    is opened, and no launch or other action is replayed.

- Correct two code comments about refreshing a remote host's session list.

  They said nothing is retried after a failed refresh. Since stale rosters
  began recovering on their own, a later read-only roster request may be
  scheduled. Only the comments changed; behavior is the same.

- Fix settings changes being lost on Windows when another program was reading
  the config file at the moment of the save. The save now tries the final
  rename up to five times, 50 ms apart, checking before each try that the
  write is still allowed. A save that still fails reports the error and leaves
  the old settings in place. This also covers the saved "already run" mark of a
  one-time scheduled task.

- Fix finished background commands that could stay "running" on Windows when
  another program was reading the job's record as the job ended. The helper
  that tracks the job now keeps trying to write the final record for about ten
  seconds before it exits. This mainly affected PowerShell 7 from the Microsoft
  Store, where such a job could hold up a review and keep one of the eight job
  slots.

- Clear defunct entries from the saved session roster, and keep saving running
  sessions when it is full.

  The sidebar saved the position of every remote card it had ever shown. Those
  entries built up until they could block every later save.

  - A remote card's position is removed once its session is gone: at once when the
    owner removes it while connected, or after the owner has been connected for 15
    minutes without it. Losing or restarting a host still keeps the order, unless
    it stays away for 30 days.
  - Relayed hosts keep the same identity across connections, so their cards now
    keep their order too. Entries left by the old changing identities are cleared.
  - The limit on `roster.json` is now 1 MiB instead of 64 KiB. Older hosts cannot
    read a roster larger than 64 KiB.
  - A full roster no longer blocks the save. Inactive entries are left out before
    active ones. The header, a sidebar notice, and the terminal bell announce it.
    This also covers the limit of 64 local sessions.

- Fix ways a finished Claude background shell or task could stay shown as running.
  If Claude wrote a new session's transcript while Review Gate was finding it
  missing, or an agent start with no usable id arrived first, Review Gate watched
  the new file but didn't read what it already held. After a switch to a new
  conversation, such as `/clear`, the check of that conversation could move the
  reader past a completion it hadn't applied.
- Keep a session idle when the rest of a `/clear` command's own records arrive
  while Review Gate is checking the new conversation.
- Fix four Claude transcript tests that failed on a busy machine. Three didn't wait
  for reads already under way, and one replaced a file that Windows still had open.

- Run the Claude test that keeps running work across `/clear`, `/resume`,
  compaction, and a new transcript on Windows. It ran only on Linux, so a
  Windows-only failure would have gone unnoticed. This changes CI test selection
  only; the test and its expected counts are unchanged.

- Trace sidebar incidents across sessions and hosts in rotating, metadata-only
  JSON Lines logs. Change logging levels and retention in Settings or override
  them through the environment. Host shortcuts migrate to the shared settings
  file on save; invalid saved bindings open for correction with safe defaults.

- Fix a race that could fail the forced PTY timeout test on unrelated changes.
  This is a test-only fix.

  The test's Python driver could clean up a child that had not yet moved to its
  own process group. It then signalled its own group and killed itself. It now
  signals only the child's own group, or just the child before that group
  exists. The test also covers a child that is still in the driver's group.

- Show how long each background subtask has been running. Every row in the
  expanded live view now starts with the runtime and state, such as
  `12m34s · running · execute · Diagnose full-suite hang · provider/model`, and
  the collapsed line gives the runtime of each task it names. The time uses the
  same format as `ShellStart` jobs and keeps advancing when no new activity
  arrives.

  Runtime and state stay visible on a narrow terminal. A row that does not fit
  drops the last command, then the reviewers, then the model's provider prefix,
  and then shortens the title.

  When a task leaves the list, its notification gives the final runtime, whether
  it completed, failed, conflicted, or paused. A direct tool result that
  replaces the notification gives it too.

- Count only the time a subtask was active. Queued time counts. Time it was
  stopped before `SubtasksContinue`, and time the application was closed, does
  not. The totals in `SubtasksInspect` and `SubtasksWatch` previously included
  that time and now match the live view.

- Show which worker has each task in `SubtasksInspect` text, for Pi and for
  native Claude and Codex conversations. Until now it named a worker only for
  tasks started on a chosen model. For the rest, an orchestrating model had to
  wait for a `SubtasksWatch` checkpoint or read task files.

  The new `executor:` line uses the same order as `SubtasksWatch` and the live
  widget, including after a failover: the model the worker reported, then the
  recorded selection, then the recorded entry ID. A task with none of these
  shows `executor pending`. `SubtasksInspect` limits the label to 200
  characters and never takes it from current settings. A task with only an entry
  ID can therefore read differently in `SubtasksWatch` and the widget, which
  still look that ID up in settings.

## [0.1.0-dev.403]

- Choose the Host in terminal New Session from a searchable list. Press Enter on
  Host or click its value; Left/Right still cycle it in place. New Session now has
  a Create session button, and Enter in a text field moves on instead of creating.
  Changing Host keeps the path, Workspace choice, and Git fields. The provider stays
  selected while the host offers it, including after a reconnect; otherwise it becomes
  Pi, or has to be chosen when the host cannot start Pi. Hosts 33 to 64 now appear in
  the Host and Saved lists.

- Make the Node test suite much faster to run locally, above all on Windows, by
  removing idle waits, repeated setup and process launches. This is a first step
  towards the target in #1182.

  Tests changed: landing, checkpoint, wave, correction and parent-review cases,
  native Claude and Codex session cases, peer hosts and their settings,
  background shell jobs, both launchers, and the release scripts. Cases that
  repeated each other were merged, and tables that ran every combination now run
  each setting and each harness at least once. Cases about Windows file
  protection still use the real protection, including every coordinator case
  Windows CI runs to prove it. Other coordinator, preference and route-store
  cases check only object types and identities.

  The test runner now gives Git a private system configuration that includes the
  installed one and turns off background maintenance. On Windows it also starts
  Git directly instead of through its launcher.

  Review checkpoints and landings ask Git for a repository's locations once
  instead of three to five times. The release scripts read each commit, tree and
  set of fragments with one Git launch, taking type and content from the same
  read.

- Stop reviews from waiting forever on a Git process that will not exit.

  When a review's snapshot or worktree diff times out or is cancelled, the wait
  for the killed Git process is now limited to 60 seconds. If the process still
  has not stopped, the review reports `cleanup_unconfirmed` instead of the
  timeout or cancellation. It does not fall back to Tools only, retry
  automatically or count as a pass.

  - If Git stops promptly, timeouts and cancellations behave as before.
  - If new instructions interrupted a worker's review, the worker still applies
    them and shows a warning about the unconfirmed process.
  - If an interrupt runs into a stuck Git process while stopping a worker, it is
    reported as failed instead of acknowledged, and nothing is merged.

- Stop Subtasks tests from failing when another test has a Git repository in the
  checkout.

  "all nine Subtasks* operations produce envelopes that render through the
  expanded callback" captured the live checkout, so a nested repository created
  there by another test file could fail its task before the test steered it. The
  tests in `tests/subtask-result-expanded.test.ts` now capture a disposable
  repository of their own. The rendering and steering assertions are unchanged.

  `tests/subtask-result-collapsed.test.ts`, `tests/execution-tool-batch.test.ts`,
  and `tests/native-text-fields-shared-seam.test.ts` had the same hidden
  dependency and are isolated the same way. Test-only; isolated capture still
  rejects nested repositories.

- `SubtasksStart` and `SubtasksAdd` from Claude Code and Codex now apply changed
  settings the way native Pi does. Before, a task added to an existing group
  still ran on the workers configured when that group started.

  - Worker priority, concurrency limits and review settings read by a call apply
    to its new tasks, to tasks still queued in any group of that conversation,
    and to later steps of running tasks. A running worker is not moved.
  - Changed `maxWorkers` and `maxConcurrent` values no longer need a new
    conversation.
  - Tasks keep the tools and review evidence choice they were admitted with.
  - If the settings cannot be read, the call is refused and the previous
    settings stay in effect.
  - In native Pi, `SubtasksAdd` now refuses new tasks when no worker is
    configured for them, as `SubtasksStart` and the other harnesses already did.
    Before, they were queued with no notice.

- Keep a Claude Code session's sidebar status at `running` when you answer its
  question, instead of dropping to `unknown`.

  Claude records its thinking and text from before a question slightly after it
  asks. The sidebar read those late records as newer work and discarded the running
  state while it still showed `waiting`, so the loss appeared only once you
  answered and lasted until Claude's next tool call or the end of the turn. Those
  records no longer change the status.

- Keep an idle Claude Code session `idle` in the sidebar when Claude compacts it
  while you are away, instead of dropping to `unknown` until your next prompt.

  Claude Code 2.1.358 gives that compaction a new prompt id. The sidebar compared
  it with the last finished prompt's id and discarded the idle status.

- Subtasks can now start on a model the agent chooses, if you turn on **Subtask
  model selection** in `/review-settings` → **Subtasks**. It is off by default,
  and calls that don't name a model work as before.

  - The new `SubtasksModels` tool lists the models each role can use, with their
    limits and how many workers are running. `SubtasksStart` and `SubtasksAdd`
    tasks accept one of those names in the new optional `model` field.
  - A task that names a model starts on it immediately. If the model or the
    session is full, or the name isn't listed, the whole call is refused and
    nothing is started or queued.
  - The choice sets where a task starts. It can still fail over, or move if you
    remove its model from the priority list; results then name both models. This
    part may change if it causes problems.
  - Native Pi, Claude Code and Codex behave the same way. Changing the setting
    applies to the next call, even in an open conversation.
  - Editing another computer's review settings needs this version on both
    computers.

- Keep a Claude Code session's status and tools right after `/resume` or
  `/branch` is typed in it.

  An idle session now stays `idle` with input `none` when you switch
  conversations, including to one that was interrupted. It used to show
  `unknown` until the next prompt. A session that was running, waiting, or
  `unknown` is still never shown as idle because of the switch.

  The first turn after the switch now returns to `idle` when it finishes. With
  Claude Code 2.1.358 it stayed `running` forever, and so did turns after
  `/clear`. Claude marks those transcript records with both the current
  conversation and the one the process started with, and the host was rejecting
  the record that ends the turn because the second one differed.

  A session with Review Gate's managed tools no longer loses them after
  `/branch`. As with `/resume`, the new conversation gets its own access and
  does not take over the old one's subtasks. If the host misses the event that
  ends the old conversation, tools return at the next `/resume` or `/clear`.

  A session also stays `running` when Claude compacts right after a prompt. It
  used to show `unknown` until a later turn.

- Keep sidebar clicks and typing responsive on Windows while a Claude Code or
  Codex session starts or adds subtasks. Each `SubtasksStart`, `SubtasksAdd`,
  and `SubtasksModels` call used to pause the sidebar while it looked for
  PowerShell.

  - Pi's `powershell` tool is now offered on every Windows host, as in Pi. If
    PowerShell is missing, Pi rejects the call instead of the tool being hidden.
    It stays hidden on macOS and Linux.
  - `ShellStart` looks PowerShell up once per session and reuses it while the
    file exists, instead of looking it up for every job.

- Reopen a stopped or failed session from its own sidebar card. Pi and Codex cards
  now offer the same Resume and Retry as Claude: Resume after a session stopped,
  including Pi left with Ctrl+D, and Retry when its saved conversation could not be
  restored. Each reopens the exact conversation in the same place, and a failure
  keeps the card and says why.

  Paired terminals and Android offer the same action on another host's card, and
  that host does the work. Both sides need this version. After startup, a Pi or
  Codex session that could not be restored is also retried in the background for up
  to 45 seconds, as Claude already was, without taking focus or delaying other
  sessions.

  Every test case a pull request adds or renames in the Node suite must now run in
  a Windows CI job, with no exceptions. CI compares the pull request with its base
  and refuses one that leaves a case out, skips it on Windows, or stops running it
  there. The Node recovery tests follow the rule, including one that leaves the real Pi with
  Ctrl+D in a real Windows terminal and resumes it.

## [0.1.0-dev.402]

- Give Pi workers the same MCP, extension and codemode tools whether Pi, hosted
  Claude Code or hosted Codex launched them.

  A Pi worker launched from hosted Claude Code or Codex previously lost every
  tool that only a running Pi can list, such as a Blender MCP server's tools.
  The worker now checks its own Pi tools at launch against the rules captured
  when the task was admitted.

  - Tools denied under **Executor tools** stay excluded for every parent, and
    research workers still receive no MCP, codemode or other extension tools.
  - A tool must be available in the worker's own Pi, under Pi's configuration
    and project trust. Finding a tool never grants access to it.
  - For these workers, a permitted tool that Pi registers after the task starts
    is also available, including when the task is continued. Denying that tool
    affects only new tasks. Workers launched from Pi stay limited to the tools their
    parent had at task start.
  - Starting the session host with `--no-mcp`, `--no-extensions` or
    `--no-approve` withholds the matching tools from these workers too.

- Apply the same parent review rules to landed subtask work in Pi, hosted Claude
  Code and hosted Codex.

  - In Claude Code and Codex rows, independently reviewed subtask changes no
    longer return in the parent's next automatic review. Unrelated parent edits
    stay in it.
  - **Review landed changes** now follows the parent provider's own automatic
    primary review toggle instead of Pi's, and can be changed while any of the
    three is on. Off removes landed changes from the parent review in every
    harness. On keeps landings without a successful subtask review, and holds
    the review while a landing conflict in the parent's workspace is unresolved.
    Defaults are unchanged.
  - A landing is no longer missed when its subtask started before the current
    review opened, for example when automatic review was turned On while the
    subtask was running. If that landing was already reviewed, or the option is
    off, it does not start a review but can appear in the next one.
  - Conflict markers from a landing now always hold later work until
    `SubtasksMarkClean`, even if updating the parent's review record fails.
  - In Claude Code and Codex rows, a turn without tool calls now reports the
    review as deferred while a subtask is still running.

- Apply explicit Primary evidence-method changes to open Claude Code and Codex
  review windows as in Pi. Switching to Tools only warns and resets collected
  evidence without clearing findings. Switching back retains tool history and
  starts snapshot coverage from the new baseline.

- Report automatic review errors without treating incomplete work as approved.
  Distinguish reviewer timeouts from hook deadlines and report disconnected
  review hooks without assuming the user cancelled.

- Restore pending primary reviews when the same Claude Code or Codex
  conversation resumes in the same workspace. Pi and hosted reviews keep the
  original correction budget and apply snapshot failure settings instead of
  starting over when a pending review's checkpoint cannot be verified.

- Track automatic review feedback across restarts in Pi, Claude Code and Codex. Recover unsent feedback only in its original review context, avoid duplicate handoffs and report uncertain delivery without replaying it. (#1218)

- Distinguish active automatic review from a saved preference. Local Review settings now report which hosted sessions need a relaunch or are awaiting their first review hook, without adding review hooks to sessions launched with review off. (#1219)

- Give queued and immediately sent user messages priority over unfinished automatic review when the host reports them. Keep outstanding work for the next review and preserve recorded feedback. (#1220)

- Give reviewers the same evidence for equivalent edits in Pi, hosted Claude Code
  and hosted Codex.

  - Pi reviews now show the actual before-and-after diff of an edited file
    outside the workspace instead of `outside_workspace`. The content passes the
    existing redaction when it is captured, and can now reach the configured
    reviewers.
  - Codex file changes carry the provider's own diff, and Claude Code edits keep
    hunks longer than 20 lines. A diff that is missing or too large is reported
    as omitted.
  - An outcome the provider did not report, such as an interrupted or background
    shell command, is shown as "not reported" instead of success. This includes
    web searches and dynamic tools in hosted and delegated Codex. A delegated
    dynamic tool that failed is no longer shown as successful, and a delegated
    MCP call that succeeded is no longer shown as an error.
  - Hosted Codex collaboration, image and sleep calls, and results that could
    not be read, now keep their tool name and outcome. Their prompts and
    payloads are still never read.
  - What starts a review is unchanged.

- Offer Claude Opus 5.6, Sonnet 5.6 and Haiku 5.5 for external Claude Code
  workers in `/review-settings`, as the shared model or as a separate review or
  execution model.

  All three offer Low, Medium, High, Extra High and Max reasoning. Anthropic
  says to use Claude Code 2.1.354 or later with Opus 5.6 and Sonnet 5.6, and
  Enterprise organizations must allow those two first. Existing workers keep
  their saved model.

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

- Keep a Claude Code session's sidebar status at `idle` when you change `/effort`.

  Claude records commands it runs itself as user messages, and the sidebar read
  them as a new prompt it had missed. The status then showed `unknown` until the
  next turn. Those records are now recognized by their markers and leave the
  status unchanged.

  - `/model`, `/mcp`, and `/clear` record themselves the same way and are fixed
    too.
  - Real work still counts: a `!` shell command, a prompt, or model output after
    such a command updates the status as before.

- Keep a hosted Claude Code session's `bg tasks` and `shells` counts known instead of
  showing `unknown`.

  Counts now follow one rule: the host tracks everything the Claude process is known to
  be running, and every complete list Claude sends corrects it.

  - Work started or stopped by subagents counts like any other, including a watchdog
    Monitor a subagent runs.
  - Open questions and their follow-ups, Monitor output, and late updates leave the
    counts alone. Work that ends while a question is open is counted right away.
  - A Monitor leaves the count as soon as Claude records its end: it expired, printed too
    much, lost its WebSocket, or was stopped.
  - `/clear`, `/resume`, and compaction no longer reset the counts, because Claude keeps
    background work running through them.
  - After a real loss, such as a refused hook, both counts come back with the next list
    from the main conversation or a subagent. Before, the task count could stay
    `unknown` until a new conversation.

  A command that prints Claude's exact Monitor end notice lowers the task count by one
  until a later list. The host records why a count becomes `unknown`, as a fixed reason
  code, in its private diagnostics log.

## [0.1.0-dev.401]

- Keep interrupted writes and pending automatic reviews tied to their original
  work across Pi, Claude Code and Codex. A later read no longer claims an idle
  change, and an empty diff alone cannot establish that a write did nothing.

- Resume capped top-level corrections on the next user prompt in Pi, as in
  hosted Claude Code and Codex. Pi's `/review-continue` remains available to
  renew the same correction budget without adding instructions.

- Keep automatic reviews pending while background work or its follow-up is
  still in progress. Pi, hosted Claude Code and Codex recheck readiness so
  resumed work cannot receive an outdated verdict. Pi's `/review-now` warns
  about active work and reviews the current state without waiting for it.

- Remove finished Claude Code background agents from the sidebar's `bg tasks`
  count as soon as they end.

  Recent Claude Code versions report the result of an agent's last tool call
  after reporting that the agent stopped. The sidebar took that late result for
  new work, so completed agents stayed in the count.

  - Agents that are stopped or that fail also leave the count. Claude Code
    reports no turn end for them, so they used to stay counted.
  - Stopping an agent or a background shell no longer turns the task and shell
    counts `unknown`.
  - Starting a session's first managed subtask no longer shows `unknown` while
    its owner is set up. The last count stays until the new one is read, and
    `unknown` appears only if it cannot be read or an earlier run has not handed
    its work back.

## [0.1.0-dev.400]

- Optionally allow one blocked tool call in the top-level Pi terminal, even
  when the auditor fails. Use clickable buttons, arrow keys and Enter, or
  shortcuts. Each denial has its own countdown. Approving a nested call
  continues the script without replaying earlier work.

- Return a hosted Claude session to `idle` when its turn is interrupted.

  Pressing Escape could leave the sidebar showing `running`, or `unknown` after
  an interrupted automatic review, until the next turn finished. The host now
  uses Claude Code's `Interrupt` hook.

  - A queued message that starts right after the interruption shows `running`,
    and a delayed event cannot clear a newer turn.
  - Background counts and a subagent's pending question are kept. An interrupted
    review is still not a pass.
  - This needs Claude Code 2.1.335 or later. Older builds start and behave as
    before.

- Track a permanent `changes/README.md` with the naming and writing rules
  for changelog fragments, so `changes/` survives a fresh checkout after
  the last pending fragment is folded and its removal backported. Release
  detection now treats a directory holding only that exact regular file as
  having no pending fragments, fold and backport keep the README
  byte-identically alongside newer pending fragments, and its bytes never
  enter release notes or `CHANGELOG.md`. The required pull request fragment
  rule is unchanged: adding or editing the README alone never satisfies it
  and never makes a pull request a backport candidate, and invalid entries —
  including a non-regular README or a case-variant spelling like
  `readme.md` — are still rejected.

- Always notice when a Claude transcript is replaced on Windows.

  Windows file ids can be larger than JavaScript numbers hold exactly, so two
  different files could look like the same one. The transcript reader now
  compares exact ids, and so do the other checks that could miss a different
  file:

  - ApplyPatch, before it overwrites or removes a file that another program
    replaced in the meantime.
  - Review checkpoints and workspace snapshots, for example when a folder is
    swapped for another one. Checkpoints saved by earlier builds still work,
    but an earlier build can't read a new one that contains a large id.
  - Line-ending checks when subtask changes land.
  - Session profiles, which could wrongly refuse two independent config files
    as the same file.

- Pi, Claude Code and Codex now check for reviewable work before reporting
  a missing reviewer. A failed snapshot alone no longer triggers automatic
  review. Tools only can review a known write attempt without a result and
  tells the reviewer when the outcome is unknown.

- Require consistent behavior for operations shared across harnesses. The
  contribution policy recommends shared handlers without requiring every
  harness to offer the same features.

## [0.1.0-dev.399]

- Report every completed SessionSend handoff in one plain sentence, without
  a delivery warning or resend advice.

  A shared rule now maps each destination's outcome to a result. An accepted
  handoff reports "The peer's host accepted the message for delivery." A
  Codex message that Codex confirmed on its queue now reports `accepted`.
  Before, it reported `unknown` when Codex started it before the host could
  confirm the start. That happens on an idle thread.

  - An uncertain Codex queue add or delete, an uncertain steer, and other
    indeterminate attempts still report `unknown`.
  - Claude inbox results, refusals and unavailable destinations are
    unchanged. So are transport, attempts, retries, permissions, privacy,
    recipient presentation and subtask callbacks.

- Block only consecutive identical tool calls as duplicates, so a script or
  batch can repeat a check after doing something else.

  Reading a file, backing it up, and reading it again now runs the last read
  instead of returning a duplicate error. The same applies to checking Git or
  service status around an operation, or rerunning tests after a fix.

  - The rule is the same for separate tool calls, calls batched in one message,
    and calls inside a `codemode` script.
  - An identical call right after the first is still blocked, with the existing
    single retry after a failure. An identical `ShellStart` or `SubtasksStart`
    is still blocked while the earlier one is active.

- Bound review checkpoint acquisition to five seconds by default so a slow
  workspace does not hold up prompts indefinitely. Set `reviewCaptureTimeoutMs`
  to adjust the budget. Timeouts warn and follow the existing snapshot-failure
  policy without using incomplete evidence.

- Show the harness name while a session starts and until its title is available
  in the terminal sidebar and on Android. Bold blue `bg work` distinguishes an
  idle foreground with active tasks or shells from `running` and `idle`.

## [0.1.0-dev.398]

- Let an authorized top-level Pi session discover a peer and send a message
  in one `codemode` script. Each send still goes through the same checks as
  a direct `SessionSend` call.

- Avoid repeat reviews after read-only commands such as `gh pr checks` and
  search pipelines. Pi, Claude Code and Codex use shared invocation rules and
  keep observed outside-workspace edits reviewable even without a workspace
  diff.

- Make three Windows-sensitive tests prove what they claim.
  Test-only; no production behavior changed.

  - The watch checkpoint delivery fixture in
    `tests/background-controller-watch-widget.test.ts` now waits for the
    throwaway repository's Git work to settle before removing its
    temporary root. On Windows, removing the root while Git is still
    finishing can leave a busy or locked directory that fails the run
    itself, so this cleanup race could mask the delivery behavior under
    test — watch checkpoints that steer with a turn.
  - The hosted Pi protocol write-error test "a hosted Pi row still fails
    and stops its owned child on a genuine protocol PTY write error" in
    `tests/session-host-instances.test.ts` now verifies the native
    Windows shutdown request when confirming the failed row's owned child
    gets a graceful stop. A forced PTY kill on Windows need not surface
    as a recorded `SIGKILL` signal name, so the old "graceful because no
    force signal appeared" check could mistake a forced kill for a
    graceful shutdown; the test now proves the graceful request was made.
  - The adjacent unresolved-stop test "an unresolved stop closes the raw
    Pi input seam for both write sources while ownership stays retained"
    in the same file now proves that seam on Windows too: the unresolved
    owned stop is exactly one native shutdown request on the row's own
    registration, and while that stop stays unconfirmed both raw input
    sources — local user writes and protocol replies — are refused with
    no byte reaching the child, while ownership stays retained. As in
    the case above, grace is proved by the request itself, so a forced
    kill can no longer pass as graceful merely because no force signal
    appeared.

## [0.1.0-dev.397]

- Check macOS Claude Code callback permissions and identity directly instead
  of rejecting the executable or inbox socket when filesystem timestamps
  change. If a fork interrupts inbox registration and is rejected, the host
  resumes checking the original inbox.
  Codex also retries an unreadable workspace check when connecting or
  reconnecting so an idle thread can regain callbacks once its identity is
  confirmed.

- Have the Android route directory test "losing the relay withdraws every
  route it carried" in `HostRouteDirectoryTest` await each expected loss
  instead of checking the remaining losses as soon as the first one arrives.
  The directory delivers losses one at a time from its event queue, so the
  old checks for the second relayed route and for the relay itself raced
  that delivery and failed the b397 release build under load.

  The test now waits for both relayed routes and the relay to be reported
  lost with their exact identities and generations, newly checks the second
  route's generation, and confirms each loss is reported once. Each failed
  wait names the missing loss and the events seen. Test-only; no product
  behavior changed.

- Keep Claude task and shell counts independent across Monitor events,
  launch races, large foreground results and automatic compaction. Count
  PowerShell background launches, remove matching local work on a confirmed
  Claude `TaskStop`, and retry incomplete Codex counts even when no new turn starts.

- Have the Claude child-transcript in-flight read test wait for the
  pending root transcript reads before releasing the held child read, so
  an unrelated read is never counted as an extra drain. The test "a
  child-lane read requested while one is in flight is drained after it
  commits" in
  `tests/session-host-native-claude-acquisition.test.ts` now settles
  those root reads first, so its one-request-one-drain assertion proves
  the ordering instead of racing an unrelated root read. Test-only; no
  product behavior changed.

- Save existing Windows peer trust and preferences documents through one
  handle-relative replace, so an open ordinary reader no longer fails the
  save.

  Saving an existing protected peer document on Windows now publishes
  through one native `FileRenameInfoEx` replace (replace-if-exists plus
  POSIX semantics) by the fixed trusted system interpreter, naming the
  destination relative to one bound directory handle, instead of
  `renameSync`: an open ordinary reader keeps the old bytes and new
  opens see the new document. Every unsupported, mismatched, or
  uncertain outcome still fails closed, and first publication and every
  POSIX rename are unchanged.

  Native Windows coverage also improves:

  - Six coordinator fixtures use the genuine native ACL policy for
    every mandatory operation, with anchored representative cases
    running natively.
  - Protected preference refusals — missing document, unsafe directory,
    malformed document, and a genuine file symlink on hosts that can
    create one — run against real fixtures with ACL evidence.
  - A remote New now reaches Main's one real peer coordinator and real
    manager over a loopback TLS pair, under the genuine Windows
    peer-protection policy: a missing workspace is refused before any
    directory, child, or owner row is produced. On Windows the test
    delivers each synthetic-PTY child's exit through the real
    manager's registered exit listeners, so shutdown completes with
    no forced termination.
  - The lane-scoped Claude probe and Codex version-probe cases run
    natively on real staged artifacts, and the Codex RPC handshake
    cases run over the authenticated loopback WebSocket where the host
    refuses an AF_UNIX bind.
  - The native keybindings notice case runs on Windows using a real
    directory planted at the keybindings.json leaf: a Windows
    regular-file parent reads as honestly absent there, never POSIX
    ENOTDIR, and the bounded preflight rejects the leaf as
    unavailable; the POSIX fixtures, notices, and teardown are
    unchanged.
  - Two inherently POSIX package fixture cases in
    `tests/session-host-package.test.ts` now skip explicitly on
    Windows: they rely on `chmod` clearing executable bits, the
    validator's `X_OK` refusal, and kernel shebang parsing, none of
    which Win32 performs; the other cases and
    `scripts/package-smoke.cjs` are unchanged.
  - Two transcript-replacement tests now avoid renaming over a file
    with an open reader on Windows; POSIX keeps the single rename.
  - Snapshot cases restore the process cwd around their chdir scope so
    cleanup can remove the fixture root, and Git filename coverage runs
    natively for characters ordinary on NTFS.
  - TAB, LF, and other names Windows cannot express stay POSIX-only,
    three wave worktree cases under exact reason skips.

- Only the exact local Windows EPERM symlink-creation refusal skips a case,
  and GitHub Actions always runs the real symlink operations. The skip is now
  marked from a test `after` hook only once the test body has passed. Node
  counts a test that skips and then throws as skipped, so deferring the skip
  keeps later assertion failures in mixed test bodies visible as failures.
  Windows checkpoint reload now refuses a preexisting symlink at the record
  path before reading its target, because Node lacks `O_NOFOLLOW` there.
  Windows capture now compares symlink containment against the capture root
  with its separators normalized, because Git can report `C:/root` while
  `resolve` returns `C:\root\target.txt`; in-root links are accepted and
  absolute, sibling-prefix, and escaping targets are still refused. Landing
  now compares the containment boundary with the native separator, so an
  in-root Windows link lands instead of raising a false symlink conflict.

- Recover contended Windows wave-owner publications and wake shell-job
  watchdogs on a verified root exit, so a live controller's heartbeat
  survives an open reader and finished jobs are rechecked promptly.

  When the durable writer's bounded rename retries for `wave-owner.json`
  exhaust on Windows with a contention code while an ordinary reader holds
  the file open, the heartbeat or release now recovers through exactly one
  native replace, issued only after the writer proves the bound directory,
  the existing destination, and the lease's own identity through open
  handles: new opens see the new bytes with no unlink gap while the live
  reader keeps reading the old ones. Eligibility, helper, proof, or
  ownership-uncertainty failures still refuse and report the original
  rename error. If the outcome of the native replace is uncertain, the new
  lease may already be visible even though the write reports failure, and
  staged remnants are deleted only while an open handle still proves them
  this call's file.

  On the ordinary Windows shell route, the watchdog's poll sleep is now an
  event-driven wait on one identity-verified root handle, so a verified
  root exit wakes it once, early; the handle is never re-armed, every
  later iteration and the MSIX route keep the original sleep, and the wake
  runs the same full job-accounting and tree checks in the same order, so
  an exit is never completion. A late Windows stdin write failure after an
  unconfirmed `ShellSend` now records its own bounded failure note; its
  delivery is never claimed.

  Native Windows test and CI coverage now also uses real mechanisms
  instead of stand-ins: genuine Git index staging of symlink and
  long-path fixtures, backup recovery driven by the actual rename with
  the host mode pinned, real hard-killed child lifecycles and ACL
  privacy evidence, skips deferred only on the exact local
  symlink-capability denial while hosted Windows runs the real links,
  and an unconfirmable Codex descendant cleanup that still settles
  fail-closed with its diagnostic retained. No production behavior
  changed for these coverage items.

## [0.1.0-dev.396]

- Prove the two Android release CLI fake-tool cases natively: the unchanged
  CLI spawns pinned build-tools binaries by extensionless path, where a POSIX
  shell fixture could only fail at `TOOL_AAPT2`, so the fixture compiles
  `tests/fixtures/android-fake-tool.cs` with the inbox `csc.exe` into real
  console executables. POSIX, argv, echoes, switches, assertions unchanged.

- Run the twenty-five persistent launcher contracts in
  `tests/launcher.test.ts` natively on Windows. These cases launch the
  genuine production Windows implementation: the Node helper that
  `scripts/pi-review-gate.cmd` hands every launch to, executed as
  `process.execPath scripts/pi-review-gate-launcher.cjs` with shell-free
  spawning, mirroring the pipeline tier in `launcher-cmd.test.ts`. On
  win32 the recording child is a real fixture `pi.cmd` invoking a sibling
  Node script that writes the exact original child environment values (or
  the `unset` sentinel the bash mock would have written) and LF-terminated
  argv bytes into the same capture files, so every original assertion and
  title is unchanged; there is no skip. The npm PATH entry is the Windows
  `npm.cmd` sibling lookup against the shared fake npm package CLI. One
  lazily shared real temporary DDGS venv replaces the bash stub
  interpreter: its directory does not exist until the first normal launch,
  so the product's own provisioning creates the venv and installs exactly
  the pinned wheel there once, every later launch revalidates that same
  environment, nothing is installed machine-wide, and the owned base is
  removed afterward. The management-passthrough case keeps its exact
  no-setup, no-export, and untouched-environment assertions natively. The
  legacy skill alias case plants a genuine existing absolute directory
  junction on win32 — reported by `lstat` as a symlink, proven by an exact
  `realpath` target check, and preserved untouched — where POSIX keeps its
  directory symlink. The five added mode-related contracts keep their
  full original flow, launch diagnostics, captured values, generated
  content, and no-litter checks on both platforms; only the observed POSIX
  mode bits differ, because win32 mode bits mirror just the read-only
  attribute and POSIX permission modes are requested there for parity and
  are no-ops under Windows ACLs. For freshly created paths win32 pins the
  actual host-reported writable mode 0666 for files and directories
  alike, existing paths are compared by their host-reported bits before
  and after initialization, and these pins are stated as host behavior,
  never as Windows ACL privacy evidence; the launcher's real requests —
  0700 per-level `mkdir`, exclusive `"wx"` 0600 temporary creation, the
  explicit 0600 `chmod` before publication, and the settings-persistence
  0600 fallback with its requested temporary mode — stay proven by
  narrowly scoped single-line source-contract checks against the
  production files, with no fabricated modes and no production change.
  The agent-directory-not-writable refusal stays genuine rather than
  simulated: POSIX keeps the unchanged 0500 chmod and win32 applies one
  non-inheriting `icacls` deny-write ACE for the current numeric SID to
  exactly that case's one freshly created, owned, empty agent directory
  through the shared `tests/helpers/windows-fixture-deny.ts` operations,
  always removed in `finally`, with the identical exit status, temporary
  file diagnostic, and no-leftover assertions on both platforms. POSIX
  keeps the actual bash mocks, the `scripts/pi-review-gate.sh` invocation,
  and every original assertion and chmod/mode unchanged. The twenty-five
  titles are anchored in the Windows launcher job and declared in
  `.github/windows-test-coverage.json`; the file's ensure-ddgs bash,
  umask, and genuine dangling-symlink cases remain Linux-suite only.

- Prove the three portable profile-config creation cases' 0600 file-mode
  requests on a real Windows runner. win32 stat reports 0666 for any writable
  regular file, so POSIX keeps every exact 0o600 assertion while Windows
  proves the genuine exclusive `wx` create and `0600` requests (with the
  publish-path `fchmodSync`) via scoped call-through observations.

- Prove the wave-landing executable-mode request natively on Windows: the
  case stages `100644` -> `100755` with real `git update-index --chmod=+x`
  (POSIX keeps `chmod` and its executable-bit check), a scoped call-through
  of the real `fs.promises.chmod` ties the landed `0755` request by real
  `dev`+`ino`, with landed bytes and native writable mode proved separately.

- Test wave capture rejection with a real directory at an indexed blob path
  on every platform. Keep the separate `mkfifo` test on POSIX because native
  Windows cannot create a filesystem FIFO.

- Run three live-browser TLS cases natively on Windows. Each serves its
  local origin over genuine HTTPS/WSS with a certificate generated by
  spawning openssl, which fails `spawnSync openssl ENOENT` on the Windows
  runner, so they could never run natively. A shared test fixture now owns
  the mint: POSIX keeps the exact original openssl command writing into
  the case's own temporary root, and on Windows only the same fresh
  one-day self-signed RSA 2048 SHA-256 key and certificate are generated
  in memory with Web Crypto and the dynamically loaded reflect-metadata
  and @peculiar/x509 pair — CN=live.test for the two live cases, CN=wss.test
  with a DNS:wss.test subjectAltName for the WebSocket case. The key never
  touches disk there, no trust store or TLS seam changes, and every
  original assertion, real browser, deadline, and teardown stays, with no
  skip, mock, or PATH change.
- The Windows shell job now runs exactly the trusted-input lease, live
  CONNECT session, and ws/wss end-to-end TLS cases after the existing
  Chromium install, serialized to one browser at a time, with those exact
  titles declared in the coverage manifest.

- Prove the symlinked browser download-save destination natively on
  Windows, beside the existing ACL staging-refusal case. The
  symlinked-destination case now plants its real-directory alias with the
  shared directory-link helper — a real junction on Windows, where
  unprivileged directory symlink creation reproducibly fails EPERM, verified
  through lstat and exact realpath — so the approval prompt's binding to the
  real location behind the link runs on the Windows runner in the same step
  as the ACL staging-refusal case, which keeps its own selector; every
  assertion, cleanup, and POSIX behavior is unchanged.
- Validate the smoke scratch natively through a genuine directory link. The
  scratch case plants its link the same way, so the runner-owned marker, the
  real-directory refusal, and the evidence-stays-inside-the-scratch
  containment run on Windows in a new exact step, while the runner CLI cases
  keep skipping there by design.

- Run the package smoke's `npm pack` and `npm install` on Windows through
  the host Node process. There a bare `npm` spawn throws
  `spawnSync npm ENOENT` before anything packs, so the smoke now resolves
  the real npm JS CLI with the launcher's existing `findNpmCli`, consulting
  a resolver PATH built only from fully qualified absolute `PATH` entries
  (relative and current-drive-rooted entries are dropped), and it fails
  closed when no validated CLI is found. `process.execPath` runs that CLI
  directly: no `npm_execpath`, no shell, and no batch execution. POSIX
  keeps the bare `npm` command, and pack and install arguments, working
  directories, npm cache, lifecycle guards, and every packaged-file
  assertion are unchanged.

- Run the release pack and the installed-tarball smoke through the real npm
  CLI on Windows. Both `npm pack` and the tarball install now resolve the
  PATH's ordinary npm command to its validated npm JavaScript entry with the
  launcher preparation engine's existing resolver and run it through the
  running Node process (`process.execPath`), so no bare `npm`/`npm.cmd`
  executable, batch shim, `.bin` shim, or shell is spawned and every npm
  argument keeps its own argv boundary. Only drive-qualified or UNC-rooted
  PATH directories are consulted, so no PATH entry can resolve through the
  current working directory, `npm_execpath` is never consulted, and a
  Windows host with no validated entry fails closed instead of falling back.
  POSIX keeps the exact `npm` command and argv, and staging, the install
  location flags, the token-stripped child environments, every assertion,
  timeout, and cleanup step are unchanged.

- Prove the Review-settings Auto reconnect wait bound on a real Windows runner.
  The case lost its waited-for attempt by stopping the owner's listener, and on
  Windows that perform's unrelated synchronous protected preference save alone
  outlasted the case's own 2s bound, so the win32 path now closes the exact
  withheld attempt channel instead. It requires exactly one such channel, proves
  it open before the loss and genuinely closed after (`closed` is a Promise, so
  it is raced, never awaited), and leaves the owner listening, so the next
  automatic attempt reconnects with no second re-enable. That one case also
  omits both injected POSIX fixture protection policies, so the genuine native
  ACL policy protects both sides' settings and trust stores. POSIX keeps the
  unchanged listener-stop loss and every assertion, TLS, consent, endpoint, pin,
  owner run, non-replay, and next-save check is unchanged. Windows CI schedules
  exactly this title declared in `.github/windows-test-coverage.json`; the rest
  of the file stays in the Linux full suite.

## [0.1.0-dev.395]

- Let authorized top-level Pi sessions use `SessionPeers` in their own
  `codemode` to filter the same listing they get directly. `SessionSend`
  still requires a direct call.

- Keep the Windows session host responsive while it prepares a Claude Code or
  Codex launch. The fixed Windows permission helpers now run as awaited child
  processes instead of synchronous ones, so terminal input, roster updates,
  and cancellation keep being handled while a helper works.

  Measured on a Windows host, native MCP staging froze the host for about
  4.4 s per Claude launch and 2.8 s per Codex launch, the Codex startup
  catalog for another 1.8 to 2 s, and MCP cleanup for 1.2 to 2 s. Each
  review-lane directory creation froze it for 0.45 to 1.5 s on every launch,
  and the Claude executable trust proof for 0.65 to 0.8 s. The Claude
  attach-route store's directory and file proofs froze it for 0.4 to 0.85 s
  each. With this change those stages block the event loop for under 15 ms
  each. Their wall time is unchanged.

  - Every permission and identity check still runs, in the same order, with
    the same helper script, timeout, output bound, and fixed refusals. Nothing
    is cached, batched, or skipped.
  - A Stop or shutdown during an awaited step still launches no provider, and
    the artifacts staged so far are removed through the same identity-checked
    cleanup. Host disposal now waits for those removals to finish.
  - Pi launches were already free of these helpers and are unchanged.
  - Two synchronous helper calls remain, each about one helper run: removing
    a staged Codex startup catalog when its row is stopped, and creating the
    Claude attach-route store directory the first time under a new state
    root.

- Show the current Claude Code or Codex model in local and paired
  `SessionPeers` listings when the owning host can verify it for that live
  conversation. The model stays `null` when evidence is unavailable.
  If you already share peers, these listings now include provider model IDs,
  which can contain cloud account or deployment identifiers.

- Stop a paused turn's settlement from throwing "this review window already
  has a review in progress; retry paused settlement after it settles" out of
  `agent_settled` as an uncaught extension error. Pi can settle a new turn
  while an earlier settlement, review, or reviewer question still owns the
  review window. The paused settlement now waits for that owner and then
  settles the turn's exchange exclusively, with the same inputs.

  - Nothing is completed or written to the review bundle while another owner
    holds the window, including a restored window object over the same bundle.
  - If the session ends while it waits, the settlement returns without
    settling or throwing and leaves the exchange active.
  - A turn that starts while the previous turn's paused settlement is still in
    flight shares that turn's exchange. The older settlement now defers instead
    of completing it early, so the later turn's settlement records one exchange
    with both turns' evidence, requests, and acting usage. Carried usage stays
    bound to that exchange: an aborted turn does not drop it, an automatic
    review that completes the exchange records it, and an automatic review
    that ends without completing it keeps its turn's usage for the settlement
    that does. A manual `/review-now` still records no acting usage, as
    before.
  - A reviewer question whose pause is overtaken this way is refused with a
    retry notice instead of being asked against a changing workspace.
  - `/review-now` and `/ask-reviewer` still refuse a window that is in use, so
    they can be retried.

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

- Stop an automatic review from throwing "this review window already has a
  review in progress" out of `agent_settled` as an uncaught extension error
  when an earlier settlement, a review, or a reviewer question still owns the
  review window. It now waits for that owner and then reviews, as paused
  settlements already do.

  - Cancelling the review or ending the session ends the wait without a
    verdict. While it waits behind a `/review-now`, the automatic review
    stays in progress: Escape still cancels it, and it releases queued input
    itself when it settles.
  - If a newer turn starts during the wait, the older turn's review defers
    without a verdict. The exchange stays active, and the newer turn's
    settlement reviews both turns' work and records both turns' acting usage.
  - If the owner changed the window meanwhile, for example a `/review-now` that
    completed the turn's exchange, the automatic review is skipped with a
    notice. It records no verdict and leaves the window open.
  - `/review-now` and `/ask-reviewer` still refuse a window that is in use.
  - A reviewer question is now also refused with the retry notice when a newer
    turn started while its pause had nothing left to settle. Previously the
    question was asked against a changing workspace.

- Pin the host-reported config mode across external-agent settings
  replacement. Windows chmod is advisory for a writable regular file, so
  the rename/edit/delete round-trip now records the mode the host reports
  after its `chmod(0600)` setup — `0666` on Windows, `0600` on POSIX —
  immediately before the save and requires that same observed mode after
  the atomic replacement, with no ACL or Unix-privacy claim on Windows.
  Every data, identity, and latest-unrelated-definition assertion is
  unchanged. Windows CI schedules exactly this title declared in
  `.github/windows-test-coverage.json`; the rest of the file stays in the
  Linux full suite.

- Split the launch config validation test so only its POSIX FIFO check skips
  on Windows. The malformed-config secrecy check now runs in Windows CI, and
  the regular-file symlink check still fails if the link cannot be created.

- Match real line endings in the managed-walker source assertions. The two
  CommonJS and one PowerShell multi-line checks pinned literal `\n` between
  adjacent statements, so they failed on a Windows checkout where
  `scripts/managed-generations.cjs` and `scripts/pi-review-sessions-node.ps1`
  are CRLF. Their boundaries now use `\r?\n`; adjacency, indentation, and the
  LF-pinned `scripts/node-generations.sh` patterns are unchanged.

- Keep the queued restore fixture undispatched before detach. The restored
  queued-task case started its original controller with the dispatcher
  enabled, and on the Windows pins that run was observed to register a
  runtime before detach, after which teardown's removal of the fixture
  root failed with EBUSY. With the original dispatcher held at zero the
  pre-detach runtime count stayed 0 and teardown succeeded. The exact
  process holding the directory was not established. The fixture now sets
  `config.execution!.maxWorkers = 0` immediately before the original
  controller starts, asserts the task really stays `queued` with no
  registered runtime before `detach()`, and restores `maxWorkers` to 1
  immediately after detach and before the restored controller is
  constructed, so the restored dispatcher is fully enabled throughout.
  The real missing-owner refusal, persisted bundle and state, the
  empty-runtime and no-launch-marker checks, and every deadline and
  cleanup are unchanged.

- Keep tasks queued in the test "the staged form adds to an existing group and
  inherits its immutable kind and workspace". Incidental Git capture probes
  from a dispatched task can race workspace removal on Windows; the exact lock
  owner was not established. The test covers admission, not execution, so it
  now sets `maxWorkers` to 0, asserts the added task is `queued`, and removes
  its workspace only after shutdown and detach.

- Fix one Windows-only fixture failure in the #833 raw-checkpoint
  controls: the disposable `[core] excludesFile` value embedded the
  raw backslash path of `global-excludes`, and Git config parses
  those backslashes as escapes, so the capture failed with "cannot
  initialize ignore matcher". The interpolation in
  `tests/review-checkpoint.test.ts` is now `${JSON.stringify(excludes)}`
  on every host: it quotes the path and doubles the backslashes on
  Windows and only quotes it on POSIX. No-ignore, global, nested, and
  template behavior, assertions, real Git, environment scoping and
  restoration, and all other fixtures are unchanged; no production
  code changed.

- Check on Windows that the saved-session catalog refuses a directory named
  `s.jsonl`. That portable check was tied to a POSIX FIFO fixture, so it now has
  its own test, and the combined FIFO test skips on Windows with a reason.

- Accept LF or CRLF at the newline boundaries three portable source-contract
  tests match against. Windows checkouts with core.autocrlf=true carry CRLF,
  so the question-authoring docs section, the SKILL_MIGRATION_PLAN entries,
  and two runner trust-boundary phrases were not found. Wording, digest
  checks, and historical fixtures are unchanged.

- Pin `core.autocrlf=false` in the disposable source repo of the
  executor-PWD regression fixture in
  `tests/wave-no-changes-regression.test.ts`. The fake executor writes
  literal LF, and a host `core.autocrlf=true` smudged the landed
  `pwd-output.txt` to CRLF on Windows, so the PWD line kept a trailing
  `\r` the cwd line did not and the equality assertion failed.

- Prove background-count record privacy natively on Windows. POSIX mode
  bits prove nothing there, so the lifecycle-publication, nested-name, and
  throwing-seam cases now prove the real Windows security descriptors
  through a narrow test-only seam in the job fixture's publisher: a private
  scratch root, the empty preparation leaf before its first byte, both
  pre-commit checks against the exact prepared identity, and the committed
  record while both names link it and again as the single retained leaf.
  POSIX keeps every 0600 mode, refusal, and cleanup assertion unchanged; no
  skip or fallback is introduced, and the live job is untouched. Windows CI
  runs all four anchored titles in the file's existing native step, and the
  coverage manifest binds them.

- Run the #953 controlled-reread and startup-backoff resolver tests on Windows.
  `chmod 0750` leaves a Windows directory's reported mode unchanged, so the
  authority cases there make a real `0666` to `0444` change and restore it.
  The linked profile uses a real junction. POSIX keeps its exact mutations,
  and every scenario and assertion is unchanged.

- Run the marker external-address refusal case natively on Windows. The
  observed files input keeps the literal LF "[... truncated ...]" decoy
  spelling everywhere; Windows writes the real decoy bytes at the
  separator-free bracketed name instead, and also observes that path
  immediately after the LF spelling, so both marker spellings refuse while
  POSIX keeps its exact original file and four inputs.

- Keep held deliveries occupied in the Windows native hook admission tests
  (`tests/session-host-native-hook.test.ts`). On win32 named pipes full
  ACK reads can drain the held slots during the probes, so the wrong/stale
  case failed after its probes (0 vs 8) while the matching-loss case
  passed. Holders now read one ACK byte and leave the rest pending, so the
  eight deliveries survive every probe. Tests only; Windows CI runs both.

- Prove two host-refusal tests against real Windows ACLs, so Windows CI
  covers genuine EPERM failures instead of relying on POSIX mode bits.

  - "YOLO overrides a stored deny, but a host write refusal stays honest"
    denies writes on its empty destination directory.
  - "resolveNativePi rejects unreadable, unknown, and opaque non-Node
    entries before probing" denies reads on its fake pi file.

  Both share one bounded test helper that always removes the denial. POSIX
  fixtures and assertions are unchanged.

- Exercise the real Windows forced PTY exit inside three native-status
  retirement callbacks. The identity, title, and status-integration
  staleness cases now run natively in the Windows shell job: a confirmed
  Stop of the exact row retires its callbacks, the full grace window
  passes with no PTY signal at all, and the forced step is exactly one
  zero-argument `kill()` on that row's own fake PTY, whose recorded real
  argument list distinguishes `[]` from `[undefined]` and whose exit
  event from that call settles the stop as `exited`. In the identity and
  title cases, the other row's PTY receives no kill of any arity. POSIX
  keeps its unchanged SIGTERM grace signal and exit code, and every
  existing observer, registration, capture, lease, and late-hook
  assertion is unchanged. No production code, deadline, or skip changed;
  each scheduled title is declared in
  `.github/windows-test-coverage.json`, and the rest of each file stays
  in the Linux full suite.

- Enumerate a genuine newline-containing Git path on Windows. The
  newline-name enumeration case now builds its commit with shell-free
  `git hash-object -w --no-filters --stdin` and `git mktree -z`, then the
  fixture's own `commit-tree` and `update-ref` calls, because a literal LF
  is no valid Win32 file name and the worktree write fails `ENOENT`;
  `git ls-tree -r --name-only -z HEAD` pins the exact committed name
  before discovery. POSIX keeps its real file, index, and commit, and
  production enumeration is unchanged.

- Prove fifteen peer preference store tests against real Windows private
  protection, so Windows CI checks genuine ACLs and refusals instead of only
  POSIX mode bits. They share the peer coordinator's recording policy; the
  first-byte case also checks the saved file and directory descriptors.
  POSIX assertions and the store's other tests are unchanged.

- Keep active profile hardlink and directory-alias checks running even when
  Windows denies file symlink creation. Only the four tests that need file
  symlinks skip when their own Windows creation probe returns `EPERM`. POSIX
  and capable Windows hosts still exercise real file symlinks.

- Prove the raw parent checkpoint's mode-only delta natively on Windows.
  Because `chmod 0755` leaves a Windows file's mode unchanged, the case now
  uses the real read-only attribute there: it asserts an actual `0666` leaf
  before capture, changes the identical bytes to a real `0444` with a real
  `chmod`, and asserts the exact `100666` -> `100444` mode change beside the
  binary delta before restoring the writable attribute. POSIX keeps its
  exact `0755`/`100755` fixture, and the clean-file exclusion, binary,
  verdict and reload assertions are unchanged. Windows CI binds one title.

- Run the Claude reviewer stream and run-as-binary auditor fixtures as
  genuine children natively on Windows, where the direct `.mjs` spawn was
  refused with `EFTYPE`. Windows now launches the reviewer script through
  a real sibling `.cmd` shim (host Node, `%~dp0` lookup, `%*` forwarding)
  and the auditor through the host Node executable with the script path
  as the first shared argument, keeping the child's own argv exactly
  `["--shared", "--execution"]`. POSIX keeps its direct executable and
  `chmod`, every assertion is unchanged, and Windows CI schedules exactly
  the two titles declared in `.github/windows-test-coverage.json`.

- Run the ShellStop, reapAll, and output truncation tests on Windows with a
  real Node grandchild and an unbroken 8,000,000-byte line. The existing
  PowerShell CI step now selects all nine cases without changing POSIX commands
  or deadlines.

- Prove the fail-closed uncertain-state persist on Windows runners. A
  `chmod(dir, 0555)` never blocks the save there, so the case now makes the
  existing sidecar read-only with `chmod(statePath, 0444)` on win32: the
  uncertain transition's atomic rename of its owned `statePath.tmp.*` temp
  onto the read-only sidecar genuinely fails `EPERM` at the commit point,
  and the case asserts the exact `code`, `syscall`, `dest`, and owned temp
  source, then restores the writable flag before fixture removal. POSIX
  keeps its directory-chmod `EACCES` control, and the real transport throw,
  the rejection, the absence of the uncertainty notice, and the durable
  `dispatching` record are unchanged. Windows CI schedules exactly this
  title declared in `.github/windows-test-coverage.json`; the rest of the
  file stays in the Linux full suite.

- Run the two genuine workspace directory-alias fixtures natively on
  Windows. The canonical-workspace case in
  session-host-native-cli-launch.test.ts and the absolute-source-path
  alias regression in wave-no-changes-regression.test.ts planted their
  aliases with a raw directory symlink, which reproducibly fails EPERM
  under the unprivileged Windows runner account. Both now plant the
  alias through the shared directory-link helper — a real junction on
  win32, verified through lstat and exact realpath, and the unchanged
  directory symlink on POSIX — so each case keeps its real paths and
  exact byte assertions. The CLI case supplies its one explicit
  configured command in the POSIX spelling the simulated linux launch
  reads as an explicit path (identity on POSIX), and the wave case
  pins `core.autocrlf false` in its disposable source repo right after
  init so the exact LF comparisons hold on the runner. Both titles are
  pinned by exact filters in the Windows shell job and declared for
  their files in the coverage manifest.

- Keep sidebar Auto reconnect retrying every 30 seconds once the delay reaches
  its cap, so a remembered host can come back after a long outage without a
  manual Connect.

## [0.1.0-dev.394]

- Make `/subtasks-view` status rows truthful about review and keep the fixed
  subtask and background shell rows from moving under you.

  After **SubtasksContinue**, a renewed review now shows `[reviewing]` with
  that cycle's own reviewers, and the row shows no reviewer segment while
  the executor works. Continuation progress updates the task's review
  status through the same projection as wave progress, and the record is
  scoped to the task generation it was written in, so an earlier cycle's
  reviewers are never republished as current.

  - The reviewer segment shows only when its phase matches the live state
    (`reviewing` with `reviewing`/`confirming`, `running` with
    `correcting`/`confirming`, landing states with `accepted`), so
    `[running]` no longer pairs with a stale `(reviewing)`.
  - The command receipt (`continue delivered`, `steer queued`) stays a
    separate trailing segment. Older persisted review records still load,
    and full history remains available through **SubtasksInspect**.
  - Active subtask rows, expanded and compact, are listed oldest first by
    creation time with ties broken by task ID, so progress, command
    receipts and phase changes no longer reorder them. The omitted-row
    count, the CRITICAL conflict line and the recent-activity feed order
    are unchanged.
  - In the interactive TUI, the subtask and background shell widgets mount
    once and update in place, so they no longer swap positions below the
    editor, and their `⟳` status lines start at the same column. Non-TUI
    (RPC) hosts keep receiving plain line widgets.

- Report a completed `SessionSend` write to a Claude Code peer's inbox as
  delivered instead of as an unknown outcome. The sender now sees exactly
  "The message was delivered to Claude's inbox." with the new result
  `claude_inbox_delivered`, so a finished write no longer suggests a
  duplicate resend.

  The result reports inbox delivery, not that Claude read or acted on the
  message. An inbox write that may not have completed still reports
  `unknown`. Refusals, unavailable destinations, and other providers are
  unchanged. A peer host that predates the new result reports `unknown` in
  its place.

- Search saved conversations' message text in fixed-size windows instead of
  lowercasing and whitespace-normalizing a whole copy of every transcript on
  each keystroke. Results, tiers, and ordering are unchanged. Typing in the
  Saved picker no longer briefly doubles the memory held by large
  transcripts.

  Under CPU load those whole-text copies outlived garbage-collection cycles
  and pushed the bounded-heap Saved search test past its 176 MB heap with
  `SIGABRT`. The test keeps that bound and its full `n`, `l`, `b`, phrase
  sequence, and now measures a lower peak. New tests compare the windowed
  matcher with the whole-text form across window boundaries, long whitespace
  runs, surrogate pairs, and expanding lowercase characters. Text containing
  a Greek capital sigma (U+03A3) still uses the whole-text form, because its
  lowercase depends on context.

  Test-only: the Claude transcript-gap test now checks that the summary row
  produced Ready before it replaces the transcript. The earlier check also
  counted the question pause as idle, and that let a pre-#878 version fail
  intermittently with `busy` true.

- Keep native launch and review checkpoint evidence when preservation is
  requested. The POSIX source-launcher and row-lifecycle tests now account for
  partial writes and wait for the outer PTY if driver setup fails. The managed
  generation and session-host entrypoint tests restore permissions and report
  cleanup refusals even when run directly.

- Retry brief Windows file contention when replacing subtask state. If a
  steer was acknowledged or another action committed but saving its outcome
  failed, report the effect and a durability warning so callers don't repeat it.

- Defer automatic Claude Code and Codex Stop reviews while the conversation's
  managed subtasks are active. The first eligible Stop after all background
  work settles reviews the accumulated changes against the original baseline.

- Classify the Darwin Claude inbox sender on real Windows. The sender's send
  gate requires the host's actual POSIX process.getuid even when the injected
  platform seam makes the rule match darwin, so the five send/re-proof cases
  now skip on win32 with that stated reason and every POSIX assertion in them
  stays in force unchanged on Linux; the platform-split, proof-minting, and
  capability platform-refusal cases stay active on Windows, and the refusal
  case additionally asserts the real host's missing process.getuid refuses a
  Darwin capability under a matching rule with zero proof and zero connect.
  Windows CI runs the whole file under the matching triage-a manifest entry.

- Pin host-native serialized paths in the entrypoint, completion-guidance,
  and lifecycle-parity fixtures. The sidecar quarantine assertions still
  check the raw JSON key and encoded bytes as a literal
  `"cwd":${JSON.stringify(dir)}` substring, and the uncertain-transmission
  notice still requires the native `node:path` separator around `reviews`
  and `0001` beside `inspect `. The completion prompt now asserts the
  serialized skill path with `includes(JSON.stringify(installed))` while
  keeping the raw resolver equality, and the twin `maskTwin` masks now
  serialize the expected workspace and `tmpdir()` plus `node:path` `sep`
  prefix with `JSON.stringify(...).slice(1, -1)` before matching the
  already JSON-stringified payload, keeping the same basename class,
  handle, and digit masking and comparison scope. This pins
  Windows-escaped path bytes without normalizing observed paths or
  widening separator classes; the payload, refusal, durability, restart,
  deduplication, failure, and POSIX permission assertions are unchanged.
  The malformed-sidecar restore fixture now pads its three synthetic path
  segments with `repeat(22)` instead of `repeat(50)` because, with the
  longer padding, the test process was observed to abort in a native
  `execution_async_id` assertion on some hosts; this host-neutral padding
  still leaves the sidecar path past the 160-character notice bound on
  every host including a short POSIX `/tmp`, and every segment count,
  truncation, sentinel, and sidecar-byte preservation assertion is
  unchanged.

- Settle the two stale `detach` origin human-notice fixtures before their
  harness removes the fixture root. Both failed with `EBUSY` on both Windows
  pins: the observed mid-test `manager.detach()` leaves one executor runtime
  pending — the removal is attempted while that runtime is still unsettled,
  before its executor has even spawned — and no evidence identifies which OS
  handle pins the directory, so none is claimed. The harness now captures
  only the owned runtime promises through the existing test-only private
  `runtimes` seam immediately before the explicit detach, and close — after
  releasing the hold and running the normal manager shutdown and detach —
  bounded-awaits every captured promise with the shared `awaitBounded`
  helper under a finite 8-second deadline before removing the root.
  Rejections and timeouts propagate, and an unsettled runtime retains the
  root instead of forcing removal. The stale-notice timing, the wrapped
  start gate, the exact detach point before finish, and every assertion are
  unchanged; no product code changed.
- Note the related readiness boundary in the overlapping-launch-gate steer
  fixture, the third reproduced cleanup failure in the same file. Its native
  Windows baseline hit `EBUSY` root removal on Node 26 because shutdown
  interrupted the initial Git work before the fake executor started, so no
  runtime was tracked to settle. After all causal-ordering assertions, at
  the end of the successful try and before close releases the hold, the
  test now waits for the executor's real `ready` marker, exactly like the
  next test. The isolated diagnostic showed this lets the actual executor
  launch and settle before a successful removal on both pins; no exact OS
  lock holder is claimed. The causal timing, `finally` cleanup, and every
  assertion are unchanged, and every other case is untouched.

- Make the `#191` interrupt-feedback fixtures work on native Windows: the
  fake executor now starts through Node itself, and the one case that
  asserts exact landed bytes keeps them.

  `tests/subtask-interrupt-feedback.test.ts` named its fake `run-as-binary`
  executor script directly as the agent command. Windows refuses to start a
  plain `.cjs` file, so every case that waits for the executor's first write
  hit its setup deadline. The agent now runs `process.execPath` with
  `execution.args` naming the script, matching the established background
  controller fixtures; the protocol, real child processes, cancellation
  acknowledgements, and every assertion and deadline are unchanged.

  The `merge-landed` case, which asserts the exact bytes a landing wrote,
  now creates its scratch repository through the existing executor-fixture
  helper whose repository-local `core.autocrlf=false` supersedes an ambient
  host `core.autocrlf=true`, so the merged worker draft keeps its LF bytes
  instead of the host's CRLF checkout form. The opt-in is a harness option,
  so every other case keeps the shared repository setup unchanged.

- Pin literal LF bytes in three disposable Git fixtures — the accepted
  continuation handoff, landing-conflict-contract `makeRepo` (D1 text
  conflict), and the wave end-to-end dirty Git source case — by setting
  `core.autocrlf=false` locally right after `git init`. An ambient
  Windows `core.autocrlf=true` could rewrite checked-out bytes to CRLF
  and break the exact-LF, conflict, and restoration assertions.

- Prove two more saved-session directory-alias cases on a real Windows
  runner. The SDK-loader case that refuses a public entry escaping through
  an intermediate directory symlink, and the scoped-catalog case that
  plants a symlinked sessions root for its bounded early-return issue,
  now plant their link through this file's existing `plantDirectoryLink`
  helper: a symlink on POSIX hosts, and on Windows a real absolute-target
  junction, where unprivileged default symlink creation reproducibly
  fails. Each planted link is verified before the case reads the tree —
  lstat reports the symlink identity the refusal paths observe, and the
  link's realpath equals the real existing absolute target's realpath —
  so the escape refusal before any external module is evaluated, the
  never-written marker, the scoped bounded issue, the scoped-revision
  accounting, the default/supersede invariants, and teardown all run
  natively on Windows while every case keeps its original POSIX
  behavior. The Windows saved-session directory-link CI step and its
  coverage manifest now select exactly these six titles.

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

- Prove native ApplyPatch file-mode preservation and the exact
  directory-cleanup failure path on Windows runners. The mode case keeps
  its chmod(0600), pins the mode the host actually reports for the
  regular file before the update (0666 on Windows, where chmod is
  advisory for a writable file; 0600 on POSIX), and then requires the
  update to leave that observed mode unchanged; no ACL or Unix-privacy
  claim is made. The directory-cleanup case matches the injected rmdir
  failure's exact reported substring, naming the created directory
  through join(dir, 'sub', 'dir') with host separators on Windows, while
  POSIX keeps its slash-path regex; the slash operation path and every
  applied, failed, and not-attempted accounting assertion are unchanged,
  and neither case adds a skip. Windows CI schedules exactly these two
  titles declared in .github/windows-test-coverage.json; the rest of the
  file stays in the Linux full suite.

- Prove nine Windows fixtures natively: seven artifact-alias and
  quarantine fixtures and two staging-refusal fixtures. Six directory
  aliases across the prepared-generation owning-chain, subtask-evidence
  artifact-root, and bundle-cleanup substitution fixtures now plant their
  absolute real-directory targets with the shared directory-link helper —
  a real junction on Windows, where unprivileged default directory symlink
  creation reproducibly fails EPERM, and the unchanged ordinary symlink
  elsewhere — each verified through lstat symbolic-link identity and exact
  realpath to its target before the case proceeds, so the fail-closed
  refusals, quarantines, and revalidations are observed through genuine
  directory links while every original POSIX assertion, refusal, shutdown,
  and cleanup stays unchanged; the shared rename quarantine warning is now
  matched as the exact JSON-encoded expected path inside the serialized
  warning, so a native Windows path's escaped backslashes cannot erase the
  refusal evidence. The displaced-arm checkpoint case renames the owned
  arm aside and plants a genuine directory link at its path the same way,
  receipting the unowned replacement synchronously right after planting,
  so staging still refuses before any temporary record, the outside target
  stays empty, and the replacement survives the ownership refusal and
  cleanup in both preserve modes. The prepared-input metadata guards plant
  their retargeted `dist/src` alias the same way and keep both real
  `chmodSync` calls: on Windows, where files carry no execute bits, each
  attempt keeps the source at zero execute bits before and after, the
  staged file at zero execute bits, and the preparation current on the
  unchanged prepared root, while POSIX keeps its `prepared` transitions
  and exact `0o111` checks; the same-size rewrite, replaced-root identity,
  and retarget refusals are unchanged. Windows CI schedules all nine
  titles through exact anchored coverage filters.

- Prove candidate-copy read-only preservation and real destination
  replacement on Windows runners. The Unicode-permission and collision
  cases make the fixture genuinely read-only and assert the copied and
  refused leaves carry the actual 0444 mode observed on the pre-copy
  source and pre-existing destination; POSIX keeps its exact 0751 and
  0600 assertions, and no ACL claim is made. The replaced-ancestor
  case swaps inside the write on POSIX; on Windows, where renaming a
  directory is refused while a handle inside it is open, the swap
  fires only after the copier's own close of the written descriptor,
  before the next ancestor verification. Windows CI binds five titles.

- Schedule two Windows checkpoint refusal fixtures natively so their
  Windows-only branches run where they were observed. The genuine
  no-review artifact-sync failure in
  `tests/review-checkpoint-abort-recovery.test.ts` plants a regular file
  at the bundle path, and native Windows reports the concurrent
  `manifest.json` and `REVIEW.md` opens below that file as `ENOENT`
  rather than `ENOTDIR`, either open rejecting first: the case now
  requires code `ENOENT`, syscall `open`, and a path exactly equal to
  one of those two `join(bundlePath, leaf)` values below that file, and
  proves the fixture keeps its exact bytes, so an unrelated missing path
  cannot pass. POSIX keeps its original `ENOTDIR`/`EEXIST` match. The
  #875 `.git`-file retarget case in
  `tests/review-checkpoint-fresh-transition-classifier.test.ts` copies the
  outside gitdir with `node:fs/promises` `cp` recursive (preserved
  timestamps, verbatim symlinks) where the external `cp -a` was missing
  natively, and rewrites the marker in place through an `r+` handle —
  truncate, write, close — where the plain truncating write to it was
  refused natively. Its same marker inode, two opens, exact replacement
  bytes including the newline, changed-during-verification refusal, and
  intact owner record are asserted on Windows too, and every POSIX
  command and refusal is unchanged. Windows CI selects exactly these
  titles through `.github/workflows/ci.yml` and
  `.github/windows-test-coverage.json`; no production code changed.

- Run three Claude eligibility and outcome controls natively on Windows.
  The Linux and macOS ineligible controls configured their wrapper with
  the host's absolute path, which the simulated POSIX launch platforms
  refuse as a backslash spelling, so on a Windows host the wrapper now
  carries the bare command `claude` and the launch environment's isolated
  PATH bin still resolves it to that very same fixture file — the
  same-file wrapper-target control is unchanged. In the macOS ineligible
  control the real executable stands directly at `bin/claude` instead of
  the default-layout symlink an unprivileged Windows account cannot
  create, because no case there asserts the link identity and no eligible
  macOS launch probes; in the Darwin outcomes control the same versioned
  real file is created and passed by realpath, with no unconsumed
  `bin/claude` symlink, and the versioned-file setup is factored into one
  narrow helper the POSIX layout keeps using. Every decline, exact
  identity and deadline bound, malicious-outcome, and zero-call assertion
  is unchanged, POSIX layouts are preserved exactly, and nothing skips.
  Windows CI schedules exactly the three titles declared in
  .github/windows-test-coverage.json; the prepared macOS default exact
  file-symlink case and the mixed Linux MCP case stay in the Linux full
  suite, where their real symlink and relay prerequisites hold.

- Fix the Claude daemon-attach resolver fixtures on Windows. The resolver
  admits only POSIX absolute paths, so the fourteen cases handing it a
  real scratch config directory failed invalid-request there. The fixture
  now spells that same real directory drive-less and slash-separated,
  proves it is the same directory by exact path.resolve and bigint
  device/inode identity before use, and refuses otherwise; fixture writes
  and cleanup keep the native path, and every deadline and expected
  outcome is unchanged. Windows CI runs exactly these fifteen titles;
  the resolver stays POSIX-only.

- Run the fresh-session reviewer case's fake Codex CLI as a real child on
  Windows. The case configured `fake-codex.mjs` as the command, which never
  runs natively: Windows cannot exec a shebang script, and `process.execPath`
  with the config args fails because Codex puts `exec` first. On win32 the
  case now configures a sibling `fake-codex.cmd` shim — `wx`-written CRLF
  `@echo off`, `setlocal DisableDelayedExpansion`,
  `"%PRG_TEST_REVIEWER_NODE%" "%~dp0fake-codex.mjs" %*` — and sets
  `PRG_TEST_REVIEWER_NODE: process.execPath` in that one external agent's
  `env`; no PATH or global environment changes. POSIX keeps the executable
  script path. Every argv, stdin, two-fresh-session, stable-bundle,
  telemetry, review-outcome, cleanup, and deadline check is unchanged, and
  Windows CI selects exactly this title.

- Run the two real-launch Codex research executor fixtures as real Windows
  children. Both cases keep the owned shebang `.cjs` app-server fixture as
  the adapter command, and the adapter still runs its sandbox-argument guard
  first; because native Windows cannot exec that shebang directly, only
  these two tests install a win32-only seam on the shared
  `node:child_process` exports (the existing #231 precedent). The seam
  matches only the exact fixture command, verifies the guarded argv at real
  child dispatch — `["app-server", "--listen", "stdio://"]`, or
  `["-c", "model_reasoning_effort=\"high\"", ...]` ahead of it — relaunches
  that one fixture through the host Node executable with the original
  options, forwards every other launch unchanged, and is restored even when
  the run fails, with exactly one launch observed. Every JSON-RPC wire,
  steering, sandbox, catalog, and refusal assertion is unchanged; no child
  is faked and no case is skipped. Windows CI adds one separate anchored
  step carrying the four exact controls — the two real launches plus the
  two pre-launch refusal cases (sandbox-bypass arguments and the missing
  authoritative tool allowlist) — while preserving the existing #971
  selection, as every invocation of this file must cover its required
  native cases; the manifest declares the matching invocation.

- Run background-controller executor fixture scripts through the Node
  executable with the script as a direct argument instead of launching
  the .cjs file as a binary, which Windows does not run: six controller
  fixtures previously timed out in their marker file waits. Three
  force-merge cases and the model-less widget identity case also seed
  their fixture repository with line-ending conversion disabled so the
  landed bytes they assert stay exactly LF.

- Run the controller sibling and registered-tool test executors through
  host Node, so eight background-controller feedback cases no longer time
  out on native Windows.

  The `dedupe-sibling` harness in
  `background-controller-notifications.test.ts` and the `tools` harness in
  `background-controller-subtask-commands.test.ts` launched their `.cjs`
  executor script directly, and a shebang script is not directly
  executable on native Windows, so the spawn failed with `EFTYPE` and no
  executor turn ever ran. Both now pass that same script to
  `process.execPath`, so the three #117 registered-tool results and the
  two #117 plus three #160 armed-watch cases actually launch their
  executor instead of waiting on a marker that could never land.
  Test-only; no production code changed.

- Run three batched line-ending probe cases on native Windows. Fix the
  never-written case's fixture paths for Git for Windows: the two trace2
  basenames and the fsmonitor hook's quoted touch target now use Git
  slash spelling, with nothing about Git's own output changed. Give the
  two instrumentGit cases a Windows Git spawn recorder for the `which`
  and `/bin/sh` shim they cannot use: a scoped, Git-only replacement of
  the CommonJS node:child_process `spawn` property logs each real
  command line in the shim's byte format, mutates the worktree or index
  through a typed callback in the probe's real cwd just before the exact
  `ls-files -s -z --eol` probe, forwards a delayed `rev-parse` after its
  sleep through a real host Node child that exits with real Git's
  status, and restores the property on stop and teardown. The POSIX
  shim, both cases' timings, argv, ordering, and assertions are
  unchanged. Windows CI schedules exactly the three proven titles
  declared in .github/windows-test-coverage.json; the deeply nested
  chunking case stays unscheduled because Git for Windows warns Filename
  too long on its 100-level fixture, a separately deferred issue.

- Prove the owned error-row stop boundary natively on Windows. The
  error-row manager case "an errored row with an owned, unexited
  original child refuses until its exact exit" now runs on the Windows
  runner, where a graceful owned stop has no PTY signal: the failed
  launch asks exactly that row's own registration for native shutdown
  once, while the owned fake PTY records no `kill()` of any arity —
  before the two `closeError` refusals, across them, and after the
  child's own exit event — so the acknowledgement never substitutes for
  that exit. The stale `busy=false` and zero-count status still cannot
  authorize removal, the registration and profile admission stay held
  until that exit lands and are each released exactly once, and only
  that exact exit makes the row removable. POSIX keeps its unchanged
  synchronous SIGTERM sequence, binds no shutdown control, and keeps
  every ownership, admission, release, and stale-status assertion; no
  production code, skip, deadline, or existing assertion changed.
  Windows CI runs exactly this anchored title through its own step, and
  the coverage manifest classifies the file and binds that title.

- Run the whole field-editor suite natively on Windows. Four cases could
  not: two created fixture directories whose names hold a literal double
  quote pair, which Windows forbids, so they failed in `mkdirSync` before
  any completion; the leading-slash routing case only reaches a leading
  slash through a POSIX fixture path, and the tilde case rooted at `HOME`,
  which `os.homedir()` ignores on Windows. On Windows the two quoted
  fixture names now carry the same quote pair as apostrophes while POSIX
  keeps the exact double-quoted names, and every label, the provider's
  generated outer double-quote pair, the completed disk path with its
  inner pair, the completion provenance, and the typed double-quoted
  values (including the submitted value) stay asserted unchanged on both
  platforms. The absolute case first asserts the ordinary drive-rooted
  native fixture path and an exact `path.resolve` round trip, then drives
  completion from that same prefix's rooted slash spelling on the current
  drive — never a drive or filesystem root query. The tilde case scopes
  `USERPROFILE` beside `HOME` to the fixture home and restores both
  variables' exact values and presence even if field construction or
  disposal throws, so the real user home is never consulted. All 23 cases
  now run as one dedicated Windows shell CI step, and the coverage
  manifest classifies the file with that full-file invocation. No
  production behavior changes.

- Fix five Windows-only false negatives in the #833 fresh-checkpoint
  controls: the `git rev-parse --show-toplevel` checks in
  `tests/review-checkpoint-fresh-transition-classifier.test.ts` and
  `tests/background-controller-fresh-dispatch-checkpoint-transition.test.ts`
  compared Git for Windows' slash spelling to the native backslash
  `await realpath(root)`. Each expected side is now
  `(await realpath(root)).split(sep).join("/")`, while the actual
  stays the raw trimmed Git result under strict equality. On POSIX
  `sep` is `/`, so the expected value and literal backslashes are
  unchanged. Refusal logic, cleanup, deadlines and every other
  control are untouched; no production code changed.

- Fix three GitRead test fixtures on Windows. Store colon-named paths as
  Git objects so searches exercise the literal names rather than NTFS
  alternate data streams. Compare the expected repository root using Git's
  forward slashes without changing the returned path. Have the external
  diff driver write a relative marker so shell parsing cannot strip Windows
  separators. The Windows CI job now runs the colon-path search case.

- Strengthen the real session-instance launch and owned-shutdown cases in
  session-host-instances.test.ts and run all five natively on the Windows CI
  runner under exact-title filters. The two launch cases assert the complete
  platform-native launch descriptor instead of a sliced prefix: Windows runs
  the canonical Pi CLI through the host Node executable with the CLI first,
  POSIX execs the canonical CLI directly, and both carry exactly the reporter
  and gate extension pairs followed by the exact model tail (or no tail). The
  three lifecycle cases assert the same bounded shutdown ladder with no PTY
  signal on Windows: a well-behaved child settles on its own exit event during
  its own registration's graceful request with zero kill calls, an
  unresponsive child is forced exactly once by the owned handle's
  zero-argument kill() and confirms its exit only after that call, and a child
  that never settles keeps its profile admission and stays in the reported
  remaining ids. The fake PTY now records the real argument of every kill()
  call, so a Windows run can never be reported as a POSIX SIGTERM/SIGKILL
  sequence; those POSIX sequences stay asserted by the Linux full suite. Test
  and CI coverage only; no product change.

- Launch the one-shot and native event-sink fixtures through host Node on
  Windows so the JSONL executors reach real dispatch and landing. Await
  controller shutdown before removing one-shot roots to avoid racing an
  active child. POSIX keeps the direct shebang launch.

- Run four more `session-host-native-cli-instances.test.ts` cases and
  four `session-host-native-codex-owned-manager.test.ts` cases natively
  on Windows CI. Every pinned case keeps its exact title, its POSIX
  signals, results, deadlines, status reporting, privacy, and row
  ownership unchanged; each adds only a real-`process.platform` branch
  that asserts what the same manager code genuinely does on a Windows
  owned PTY handle, where grace has no signal at all.
- CLI: the three-backends case now asserts the host-native Pi argv
  natively — Windows the exact `process.execPath` file with the exact
  `harness.piExecutable` prefix plus both `--extension` path pairs,
  POSIX the unchanged direct-CLI descriptor — beside native rows that
  own no status registration, which the case never fakes.
- CLI: the settlement and provider-failure cases prove the same
  bounded owned stop ladder with no PTY signal on Windows. After the
  unconfirmed-stop refusal, a confirmed stop, and a manager shutdown
  with a pending provider or a live sibling, the case invokes the
  operation, proves the child still live with zero kill calls, and
  delivers the child's own `emitExit(15)` inside the grace window as
  the causal stop evidence — no sleep, and the pending-provider
  timeout stays. The hung row gets exactly one zero-argument `kill()`
  and stays live until its late explicit exit; graceful rows assert
  no kill before or after. The fake PTY now records each `kill()`
  call's real argument count, so a Windows run can never claim a
  POSIX SIGTERM/SIGKILL sequence it did not send.
- CLI: the #919 leaves-a-regular-file case gains a Windows exception
  for the under-file spelling. The Windows kernel reports
  `statSync(join(file, "under"))` as `ENOENT`, not POSIX `ENOTDIR`, so
  the exact-ENOENT preflight in `isWorkspaceDirectoryMissing` answers
  positively and `refuseMissingWorkspace: true` yields the typed
  `isMissingWorkspaceRefusal` with the same timeout and an unchanged
  roster instead of the ordinary error row; the case asserts the
  exact stat code, then the typed refusal for Pi, Claude, and Codex,
  then the original ordinary error-row assertion for that same path
  with the control explicitly false. The regular file, the
  inaccessible path, every POSIX case, and the exact row count, bytes,
  and zero provider calls/children are unchanged.
- Codex: the four owned-backend stop cases await the existing lease
  stop request exactly once, prove the TUI still live with zero kill
  calls during Windows grace, and settle it with its own `emitExit(0)`
  inside grace, preserving independent backend settlement and force
  history. The SIGTERM-only and fencing cases invoke shutdown first,
  prove live-and-no-kill after one `setImmediate`, and then exit the
  first graceful PTY (SIGTERM-only) or both PTYs (fencing) — so the
  only force evidence left is the backend's own report and one row's
  backend force attempt never taints a sibling. The existing
  `exitsOnForcedHandleCall` is armed only on the deliberately forced
  PTY, and the forced escalation is asserted by actual argument counts
  `[0]`, never by a synthetic `SIGHUP` signal name.
- Windows CI selects exactly these eight titles with exact anchored
  patterns — the four CLI titles extend the existing
  `session-host-native-cli-instances.test.js` step and the four Codex
  titles run in one new step — and the coverage manifest declares the
  same titles and patterns; the existing CLI titles, both files'
  classifications, and all other selections are untouched. No product
  code changed.

- Run the `session-host-launch.test.ts` unresponsive-wrapper probe and
  caller-path refusal cases natively in one dedicated Windows CI step:
  the wrapper uses `nodeEntryShebang` and the host PATH `delimiter`, and
  the missing Pi path asserts the exact Windows readable-file refusal;
  POSIX assertions are unchanged. The manifest drops the file's
  `nativeCases`, which would otherwise bind to both disjoint steps.

- Run six more inline Pi launch probe fixtures in
  `session-host-launch.test.ts` natively on Windows CI, in the same
  filtered version-probe step as the four already scheduled. They wrote
  their fake pi shebang inline as `#!` plus the raw `process.execPath`,
  which the positive Node-entry gate rejects on Windows (a
  backslash-bearing path is never the bare `node` basename), and they
  joined the fixture directory onto `PATH` with a literal `:`, so the
  PATH lookup skipped the fixture and fell through to an ambient npm
  `pi`. Each fixture now carries the shared `nodeEntryShebang` marker
  and prepends its directory with the `node:path` `delimiter`, exactly
  like the four probe cases scheduled before them. The explicit-path
  command-string refusal now asserts the platform's exact production
  wording: POSIX expects `not an executable regular file` and Windows
  expects `not a readable regular file`, without broadening the match.
  The PATH tails, real host-Node probes, environment and secret
  refusals, format assertions, deadlines, and receipt/teardown
  ownership are unchanged, and POSIX behavior is identical.
- Run seven more launch fixtures and four `session-host-profiles.test.ts`
  fixtures natively on Windows too. Their setup deliberately aliases a
  real absolute directory — a displaced skill directory, a symlinked
  skills directory, a noncanonical allocation path, a renamed fixture
  ancestor, a retargeted workspace, a swapped project directory, a
  dependency alias, and four profile roots — so create that link as a
  real NTFS junction on win32, where a real directory symlink needs a
  creation privilege the account may lack, and keep the real POSIX
  directory symlink elsewhere. Junctions report as links to `lstat`, so
  the synchronous receipt, interloper timing, no-follow cleanup,
  rollback, refusal, outside-bytes, identity, and policy checks see the
  same semantics and ownership stays unchanged. Windows CI selects
  exactly these seventeen launch titles in the one probe step and these
  four profile titles in a dedicated step, and the coverage manifest
  declares them with the same anchored patterns; the POSIX behavior is
  identical.

- Land nested additions on Windows by creating each missing parent
  directory one native segment at a time. The ancestor list came from
  splitting the destination's dirname on forward slash, so a native
  backslash path arrived as one bogus segment, staging failed ENOENT,
  and the transaction rolled back. The split now uses `split(sep)`;
  POSIX behavior and reverse-order rollback are unchanged. The test
  pins LF checkouts, proves both parents exist at a genuine staging
  refusal, and now runs natively on the Windows runner.

- Prove guard-admitted Start and Add for all four routes natively on
  Windows via recording fixtures the real adapters resolve: host Node
  ahead of the Codex `app-server` argv, a `.js` stub the real SDK runs
  via Node, and a resolver-confirmed `pi.cmd` shim on a `pi.exe`-free
  PATH; POSIX and binary paths unchanged, no production changes.

- Run the two `evidence.test.ts` outside-worktree pre-capture cases
  natively on Windows. The write case hands the host temp path to the
  write tool raw and compares the returned evidence path, unchanged,
  against `outside.split(sep).join('/')` — the slash spelling the
  capture machinery gives every outside-worktree path on every host —
  so the exact one-change count, the `added` status, the omitted new
  content, and the `outside_workspace` omission reason are proven on a
  real Windows host without normalizing any actual value. The Bash
  case now quotes its synthetic redirection target as a single-quoted
  literal on Windows, so shell tokenization keeps the path's
  backslashes and the pre-captured `before` bytes surface as a
  `modified` outside-worktree change with both contents omitted; the
  POSIX command stays unquoted. Every original assertion, the
  content-omission privacy boundaries, and the cleanup are unchanged,
  nothing skips, and the file's remaining POSIX `/dev/null` and
  assignment-syntax cases keep their documented win32 skips. The
  coverage manifest declares both scheduled titles with the same
  anchored filters the Windows shell step runs.

- Supply a genuinely owner-controlled parent to the nine native Windows
  peer-ACL fixtures that run the parent proof first. On the native runner
  the raw `mkdtemp` root is owned by the current account but carries only
  inherited full-control ACEs for System, Administrators, and one other
  principal, with no ACE for the current account, so the real classifier
  refused it as `unsafe-permissions` and those cases failed on the fixture
  before their intended proofs. Each of the nine now creates one fresh
  empty fixture parent inside the same disposable root through the
  existing exact identity-bound Windows directory permission helper
  (`createPrivateArtifactDirectory`); creation installs a protected
  descriptor owned by the current account holding inheritable full
  control for that account, System, and Administrators only, so children
  created inside inherit the right defaults. All real grants, raw
  numeric DACL evidence, reparse refusals, diagnostics, secret ordering,
  no-repair, and cleanup assertions are unchanged, no ACL or assertion is
  relaxed, no object outside the freshly created disposable fixture is
  touched, and every other case keeps the raw `mkdtemp` root. Test-only;
  no production code changed.

- Give the network sidebar coordinator's injected protection fixtures the
  genuine Windows permission policy instead of the POSIX-only test policy.

  On Windows the coordinator fixtures now receive the real
  `createPeerStatePermissionPolicy()` behind a coordinator-local recording
  wrapper: each of the five mandatory operations performs its real native
  ACL check or protection first, and only then records the call and injects
  the test's refusal as the exact same error, `.calls` entry, and `.fail`
  hook the POSIX fixtures already used. `protectCreatedFile` records the
  file's size before native protection and `assertPrivateFile` records the
  real size of the verified private file, so the pre-write protection proof
  holds natively. Every other native policy capability is forwarded with the
  native policy as the method receiver. POSIX keeps
  `createPosixTestPolicy()` unchanged, and no test skips, mocks a success,
  or grants a real account a permission to make a check pass.

  The two shared-parent refusal fixtures now run on that real policy on
  Windows: POSIX keeps the original `0777` chmod refusal and `0700` restore,
  and Windows produces the same refusal natively with one non-inheriting
  explicit allow write-data (WD) ACE for the NULL SID `S-1-0-0` — no real
  account, never Everyone or Users — applied through the fixed system
  `icacls.exe` to only the fixture's canonical `session-host` directory,
  observed from native descriptor evidence as `unsafe-permissions`, removed
  on every path, proven fully restored, and never repaired by the product.
  The two late state-directory receipt-refusal fixtures keep the original
  swap timing inside the real `protectCreatedFile` call on POSIX. Only on
  Windows, because a directory rename is refused while a file inside it has
  an open handle, they arm on that call and perform the real shared-parent
  swap exactly once, immediately after the store's own `closeSync` of that
  exact protected-temporary descriptor succeeds and before the store's next
  receipt check, observed only through a test-local binding of the real
  `fs.openSync` and `fs.closeSync` on the mutable `node:fs` module object
  for that one store operation: only real successful opens are recorded, the
  exact descriptor binds the exact protected path, nothing is synthesized or
  intercepted, and the real functions are always restored. Windows CI now
  runs seven anchored bounded cases — fresh-sidebar defaults and settings
  save, saved hosting with a missing identity, a first-save protection
  failure, the two shared-parent refusals, and the two late state-directory
  receipt refusals — through the real policy; the manifest classifies the
  file and binds those exact titles.

- Run the `session-host-persisted-defaults.test.ts` real-child fixtures
  natively on Windows. Six cases aliased this build's absolute compiled
  directory into a synthetic package root with a real directory symlink,
  which unprivileged Windows cannot create, so the alias is now a real
  NTFS junction on `win32` — verified by `lstat` plus target identity,
  never a copy or a simulated link — and the ordinary POSIX symlink
  elsewhere. The `darwin` override expectation now spells its POSIX
  resolution with `posix.resolve` so it holds on any host, and only the
  relative-override Main case supplies the native `win32` platform
  through `createHarness`'s existing dependency parameter on a Windows
  host, so Main's resolver matches the host startup `process.cwd()`
  while the existing POSIX harness and the distinct absolute POSIX
  control stay unchanged. The child environment now carries a synthetic
  `USERPROFILE` beside `HOME` on `win32`, because `loadConfig`'s
  fallback discovery reads `os.homedir()`, and its `PATH` uses the host
  delimiter with only the Node directory on Windows without importing
  the operator's `PATH`, so no fallback lookup reaches the operator's
  profile or environment. The only operator environment variable it
  passes through verbatim is `SystemRoot`, asserted nonempty and carried
  as the Windows OS prerequisite a real child Node process needs to
  initialize at all. The real PTY children, keys, broker, status,
  late-bound config reloads, role-marker refusals, timeouts, and
  ownership cleanup are unchanged, with no new precedence or product
  behavior. One Windows CI step now runs the whole bounded file, and the
  coverage manifest declares it with its exact native case titles.

- Run the two session-host launch preload-quoting fixtures on real
  Windows. The parser-safe `--require` fixture named its package
  directory with an embedded double quote, which is illegal in a Windows
  filename: POSIX keeps that fixture and its embedded-quote assertion,
  and Windows uses the real legal `pkg with spaces` directory and
  asserts the doubled backslashes inside the expected require path
  instead. The serialized restoration-frame boundary case compared the
  quoted `--require` prefix against an unescaped path that native
  separators break; the expected prefix is now built independently with
  `JSON.stringify`, matching the Node parser escape on both Node pins.
  The whole `NODE_OPTIONS` equality, the inherited flag, the byte-exact
  restoration, the overlong and control-character refusals, and every
  UTF-8 byte boundary are unchanged. Windows CI selects exactly these
  two anchored titles in the existing filtered invocation, and the
  coverage manifest declares the same two anchored filters.

- Run six more `session-host-instances.test.ts` PTY lifecycle cases
  natively on Windows in the same anchored session-instance step, beside
  the eleven already scheduled. On Windows every stop goes through the
  existing registrar shutdown handler and the real manager: each graceful
  request is matched to that row's own registration, an acknowledgement
  never counts as an exit, a graceful child settles only on its fake PTY's
  actual exit with zero kill calls, and a forced row records exactly one
  zero-argument `kill()` (`[undefined]`, arity `[0]`) — never a POSIX
  `SIGTERM`. The six prove expected `UnixTerminal` read-error-code
  filtering with listener cleanup, secret redaction (argv, provider env,
  config, bootstrap tokens) when resize and query-write fail, recomputed
  forced/remaining results when a late exit lands mid-shutdown, a pending
  create aborted with no second child and no leaked token, idempotent
  `dispose()` that releases only owned resources and preserves profile,
  workspace, and unknown files, and a fresh dispose-only forced row that
  never re-escalates while its late exit and a new dispose-only child
  still settle. POSIX signals, deadlines, and every original assertion
  stay unchanged, and the coverage manifest declares all seventeen
  scheduled titles with the same anchored filters the step runs.

Six failure-owned-stop lifecycle fixtures in
`session-host-instances.test.ts` (synchronous output-queue failure, PTY
setup failure, native PTY read error, throwing resume, throwing pause, and
resize with a failing child) now run natively on the Windows runner in the
existing filtered session-instance step. Each asserted a POSIX `SIGTERM`
the real `#runGracefulStop` path never sends there. On Windows each case
binds a registrar shutdown handler before creation and asserts the real
native path: the failed row's own registration receives exactly one
shutdown request, the graceful path records zero kill() calls of any
arity, the acknowledgement never substitutes for the child's real exit
event — the error row, live-process truth, held admission, and untouched
siblings persist until the test's explicit exit — and a healthy sibling at
final shutdown settles only on its own registration's request. No case
needs forced escalation (the failed owner exits inside its grace window,
the sibling on its own request), so no zero-argument `kill()` is asserted
here; the already-scheduled escalation cases keep that. POSIX keeps every
original signal assertion, deadline, and containment check unchanged, and
the coverage manifest declares all eleven scheduled titles with the same
anchored filters the step runs.

- Match the native checkpoint scratch path so the cleanup test proves its
  injected refusal fired. Quote Windows Bash redirect targets and expect
  forward slashes in reviewer labels without changing native file writes.

- Prove the saved-session catalog's four directory-link behaviors on a
  real Windows runner. Those checks now plant a real directory link: a
  symlink on macOS and Linux, and a junction with the same absolute
  target on Windows, where unprivileged default symlink creation
  reproducibly fails. Each planted link is verified before the catalog
  reads the tree, so the directory-symlink skip, the symlinked-root
  refusal, both swap revalidations, the exact listing counts, the
  untouched foreign trees, and the link-preserving cleanup are observed
  natively on Windows while every case keeps its original POSIX
  behavior.

- Run the scheduled-runtime controller executors and the salvage restart
  executor through host Node, because Windows cannot launch a `.cjs`
  script directly, and pin the restart repository to
  `core.autocrlf=false` so its landed bytes stay LF. Windows CI now runs
  these five cases, including the fail-closed worker-pin control.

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

- Bound the ShellLog tail-snapshot wait on Windows only: pass 20_000 to
  `until` on win32 and `undefined` elsewhere, keeping the 8000ms default,
  because recent main Windows Shell failures timed out here with no
  proven cause. Predicate, polling, real producers, and the tail+done
  same-snapshot coverage are unchanged; no retries. On timeout the case
  throws with the final snapshot's status and whether TAIL-D was present,
  never the raw output; no workflow or manifest edits.

- Prove natively on Windows that the native status owner retires before
  its owned PTY exits. On `win32` the four retirement cases start the
  existing `stop`/`dispose` without awaiting it and, one `setImmediate`
  later, assert the row's hook source is released and its observer
  disposed while the exact owned PTY is still live with an empty
  `killSignals` log and, where a lease is prepared, untouched staged
  files; the child's own `emitExit(15)` then settles the awaited
  operation with the kill log still empty. The Windows stop ladder sends
  no PTY signal inside its grace window, so the boundary is observable
  strictly before settlement; POSIX keeps its unchanged synchronous
  SIGTERM sequence, and no production code, deadline, skip, or existing
  assertion changed. Windows CI runs exactly these four anchored titles
  through its own step; the manifest classifies the file and binds them.

- Run three Git executable-mode wave tests on Windows CI. Windows file
  permissions have no executable bit, so these tests set it in Git's index
  with `git update-index --chmod=+x` while POSIX keeps chmod. They check
  that capture, the candidate tree, and the review patch show only a
  100644 to 100755 mode change with identical file content.

- Test capture and landing modes on Windows without assuming Unix file
  permissions. Compare the capture record and wave directory with files
  and directories created independently on the same volume. Stage the
  executable bit in the worker's Git index so the landing plan sees a
  mode-only change with identical content. Windows CI runs both cases;
  POSIX retains the original umask and chmod checks.

- Pin the exact native and Git root spellings in two #833 fixtures so
  both titles run natively on Windows. The `tests/salvage.test.ts`
  symlink-confinement case now builds its synthetic worker root with
  `resolve("/worker-worktree")`, so the production `node:path`
  confinement compares against the same absolute host path on
  Windows, where a bare `"/worker-worktree"` never prefixes the
  drive-qualified resolution; every raw relative, absolute and
  escaping target and its exact refusal assertion stays unchanged.
  The `tests/wave-repository.test.ts` committed-repo discovery case
  compares `gitTopLevel` and `captureRoot` against the expected root
  as `dir.split(sep).join("/")`, Git for Windows' forward-slash
  spelling of the same realpath'd directory; the actual values stay
  raw under strict equality, and POSIX `sep` is `/` so the expected
  strings are exactly `dir` there. The salvage step and both
  `wave-repository` Windows steps now select these titles with exact
  anchored patterns whose em dashes use the ASCII `\u2014` escape,
  declared beside them in the coverage manifest. No production code
  changed.

Three Wave worker lifecycle fixtures now prove their contract on a real
Windows runner. The mode-only candidate case stages its executable bit
through the worker's own Git (`git update-index --chmod=+x -- app.js`,
checked status) instead of `fs.chmodSync`, because Windows worktree stat
carries no executable bit; the accepted candidate must still differ from
the base only by `app.js` moving `100644` -> `100755` over an identical
blob, and the POSIX branch keeps the real filesystem chmod. The isolated
path-mapping case expects the reviewer payload to carry the worker root
plus the literal `/absolute-output.txt` remainder: `rewriteSourcePaths`
replaces only the source-root prefix of a mixed-slash task path, and the
reviewer still refuses any source or alias spelling. The abort case arms
its `100 ms` cancellation exactly once, on the real run-as-binary stdout
progress (`phase executing`, message `binary executor running`) forwarded
through the lifecycle, so it cancels a running executor instead of racing
the pre-executor workspace snapshot that rejected first on Windows. All
three cases run in the Windows shell job under anchored name filters and
are classified in the Windows coverage manifest.

- Retarget seventeen workspace-alias fixtures across checkpoint, native-session,
  wave capture, and landing cases onto genuine directory links so they run
  natively on Windows: one shared helper plants a real junction on Windows,
  where unprivileged default directory-symlink creation reproducibly fails
  EPERM, and the unchanged ordinary POSIX directory symlink elsewhere,
  verifying each planted link through lstat symbolic-link identity and exact
  realpath to its target before the case proceeds. Each case keeps its
  existing refusals, identity checks, and teardown unchanged, and Windows CI
  schedules all seventeen titles through exact anchored coverage filters.

## [0.1.0-dev.393]

- Support POSIX umask `0002` on ordinary Claude installation and inbox paths. On Linux, macOS, and Windows, offer to repair private session-host storage before loading the sidebar or restoring sessions.

- Clone a Git repository into a new or empty workspace from New Session on
  desktop or Android, or through SessionSpawn in Pi, Claude Code and Codex.
  The selected host uses its own Git access and opens the checkout at its
  root. You can choose an initial branch or tag.
  In the terminal, choose **Use existing directory**, **Create directory**,
  or **Clone Git repository** under **Workspace**.

## [0.1.0-dev.392]

- Show `input none` when ordinary chat dismisses the earlier async questions
  on the same running Codex turn and no other input is pending or uncertain.
  This sidebar assumption doesn't answer the questions or change delivery
  guards. A newer question or approval still shows as pending. An observed
  server-started turn's end retires that turn's questions only.

- Document what the hosted Codex shell count measures, and extend its census
  regression to cover two overlapping terminals through turn changes, a poll,
  and separate exits before result collection.

- Stabilize two CI fixtures that failed on timing rather than on the behavior
  they check: the attach-route legacy acknowledgement stage on Linux and the
  native Windows non-Node raw-editor readiness.

  In `tests/session-host-native-hook-attach-route.test.ts`, "a marked attempt
  whose broker never answers ends inside that ceiling" measured the legacy
  1500 ms acknowledgement stage on the wall clock and required at least
  1500 ms; CI measured 1499 ms. The relay arms that stage with `setTimeout`,
  which runs on libuv's loop time truncated to whole milliseconds, so measured
  from any instant before it was armed a 1500 ms stage is guaranteed only to
  exceed 1499 ms. Both legs now use `performance.now()` and the legacy bound
  is exactly that guarantee. The relay's stage constants, the marked ceiling,
  the separate legacy wait, and the marked-shorter-than-legacy check are
  unchanged, and a legacy path that ran the marked 1200 ms budget still fails
  the case.

  In `tests/session-host-native-raw-editor.test.ts`, "a non-Node editor
  program receives the hosted row's raw bytes, with no framing text"
  repeatedly reached the PowerShell recorder but published no ready record
  within 30 s. Timed stages on native Windows CI placed the delay at the
  recorder's first cmdlet: with the fixture's private, empty module-analysis
  cache and 157 runner modules ahead of the built-in ones, that one lookup
  took about 20 s, so even passing runs were near the bound. The recorder now
  uses only the PowerShell language and direct .NET calls, including its own
  JSON encoder and a single atomic rename for the ready record, and an
  otherwise identical instrumented run reached readiness in about 0.4 s. The
  30 s readiness bound, real ConPTY row, Ctrl+G gesture, console reader,
  exact raw-byte and no-framing assertions, startup witness, and the
  settlement and cleanup contract are unchanged.

- Restore Review Gate's managed tools in Linux and macOS Claude Code sidebar
  rows when `~/.pi` is group-writable, as on a default Ubuntu install with
  umask `0002`. The native MCP relay no longer refuses a group-writable
  ancestor directory; Review Gate's own state and launch artifacts must still
  be private.
- Stop reporting a phantom review change when an untracked file created under
  umask `0002` (mode `0664`) is committed as Git's `100644`. Review now
  compares file modes the way Git records them, so a real executable-bit
  change is still reported.

- `SubtasksInspect` evidence reads now list a running task's modified tracked
  files that are not yet in a checkpoint, next to the checkpoint's tracked paths
  and the untracked task files. Before the first checkpoint, the tracked list was
  empty even while the worker had edited files.

- Assert the exact native nested cwd in the wave worktrees fixture.

  The `worktrees — nested requested cwd is preserved` case captured a
  repository from `src/lib` and then judged the worker's effective cwd
  with a hard-coded POSIX spelling:
  `ok(worker.effectiveCwd.endsWith("src/lib"))`. On native Windows the
  worktree is created successfully, but `createWorkerWorktree` resolves
  the effective cwd as `join(worktreeRoot, relativeCwd)`, so the real
  path carries backslash separators and the suffix predicate failed
  after the successful creation. The case now asserts strict equality
  against the same native join the production code performs:
  `join(worker.worktreeRoot, "src", "lib")`. That is stronger than the
  replaced root-prefix and suffix predicates because it pins the whole
  path at once on every platform, and it introduces no path
  normalization. The independent slash-form Git-relative assertion
  `capture.discovery.relativeCwd === "src/lib"`, the real directory
  stat of the effective cwd, and the clean-teardown `removeWorktree`
  call stay unchanged, and the sibling controls
  `nested effective cwd created when no files tracked there` and
  `clean worktree is removed successfully` keep their existing
  coverage untouched. This is a test-only fixture correction; no
  production worktree code changed.

- Replace the Bash `find`/`shasum` observer in the GitRead no-mutation
  test with a portable Node inventory. The test now walks the disposable
  repository's `.git` subtree with `node:fs` directory reads, digests
  each regular file's raw bytes with `node:crypto`, and compares the
  sorted, NUL-framed path-and-digest entries. Symlink names are
  recorded but never followed, filesystem errors fail the test instead
  of being silenced, and additions, removals, renames, and content
  changes all stay observable with no byte normalization. The fixture
  setup, GitRead actions, engine limits, and worktree and `.git`
  equality assertions are unchanged, so the check no longer needs a
  POSIX shell toolchain and runs identically on Windows.

- Run the three Git checkpoint capture parent-redirection fixtures
  against a real Windows directory junction. Natively these fixtures
  failed at fixture setup, not at the guard: creating a directory
  symlink needs privileges the Windows test host does not grant (EPERM),
  which surfaced as `git_failed` or `untracked_unreadable` instead of
  the capture guard's `untracked_capture_race`. On win32 the renamed
  parent is now relinked to the owned outside directory with a real
  directory junction; POSIX keeps the unchanged real directory symlink.
  Node's `lstat` reports a junction as a symbolic link and follows
  neither, so the guard's no-follow parent checks refuse the redirected
  parent for the same reason on either host: before the first parent
  stat, after listing at the read seam, and for the persistent parent
  swap whose hardlinked leaf identity is unchanged. Titles, hook
  timing, failure reasons, pin and scratch cleanup, and
  outside-directory byte assertions are unchanged, and no production
  code changed. Both Windows Git checkpoint smoke jobs now select these
  three exact anchored titles alongside the existing broad native
  pattern, and the Windows coverage manifest registers them as required
  native cases so the junction proof stays enforced.

- Resolve the CI progress reporter fixture through a file URL on Windows.

  The three real-child cases in `ci-test-file-progress` spawn a bounded
  `node --test` with the exact CI full-suite command shape, including the
  stderr-bound progress reporter. The fixture passed that reporter as the
  absolute path built from `__dirname`, and the test runner loads custom
  reporters through the ESM loader, which on Windows reads a drive-letter
  prefix like `C:\` as the URL scheme `c:` and refuses it with
  `ERR_UNSUPPORTED_ESM_URL_SCHEME` ("On Windows, absolute paths must be
  valid file:// URLs"). The child aborted before any test started, so all
  three cases exited 7 with empty stdout on native Windows while the
  synthetic unit case passed. The fixture now passes
  `pathToFileURL(reporterPath).href` as the reporter CLI specifier only,
  the spelling the loader accepts identically on POSIX and Windows and
  the form the outer native full-suite diagnostic already used. The
  direct `require` of the reporter by path, the real reporter module, the
  exact flags and spec-versus-progress stdout/stderr split, per-file
  order and exact progress-line counts, the 1.5-second streaming control
  with its 1-second threshold, the 500-millisecond hung-test timeout and
  30-second parent guards, and every expected exit code and failure
  diagnostic stay unchanged, as do the production CI command and its
  relative reporter path.

- Run the two GitRead inventory cases that assert a committed pathname
  containing a literal tab natively on the Windows CI job. Native
  Windows cannot create such a worktree file, so on Windows the two
  fixtures now graft the tabbed entries onto the captured revisions as
  pure Git objects: the ordinary tree is read with `git ls-tree -z`, the
  blob is written with `git hash-object -w --no-filters --stdin`, one
  literal-tab tree record is appended through `git mktree -z`, and
  `git commit-tree` records the result; the listFiles case then moves
  only its disposable fixture repository's HEAD with a compare-and-set
  `git update-ref`. Nothing is materialized on disk, the live index and
  worktree stay untouched, and POSIX keeps creating real tabbed files in
  the worktree. Every byte-exact path, blob-size, status, numstat,
  rename, and patch-paging assertion is unchanged, so real Git for
  Windows now proves that `-z` inventory parsing keeps literal tab
  pathnames verbatim.

- Run the native initial-prompt staging fixture natively on Windows. The
  fixture now redirects the temporary-directory resolver the host actually
  reads — `TEMP`/`TMP` on Windows, `TMPDIR` unchanged on POSIX — and restores
  each original value, including an originally unset one, even when a lease
  cleanup refuses, so staged roots land under the fixture's private parent on
  every host. Three owned-root inventory assertions now expect the documented
  Windows hard-link ownership pin beside the owned payload and prove it is
  that pin through exact entry sets plus bigint device/inode equality on
  no-follow stats, while the POSIX singleton, mode-bit, refusal-retention,
  foreign-byte, and neighboring-root assertions stay exact. These three cases
  now run as a focused native selection on the Windows CI job through the
  standard scratch wrapper. No production behavior changes.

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

- Make the copied-index racy-clean checkpoint fixture set an explicit
  strictly-newer mtime on its disposable alternate index copy instead of
  relying on `fs.copyFile` freshness. On native Windows `fs.copyFile`
  preserves the source timestamps, so the copy kept the deliberately
  backdated index mtime, stayed older than the stat-identical cached entry,
  and Git still reported the racy worktree edit from the copy — the
  fixture's false-negative precondition
  (`fixture must reproduce the copied-index false negative`, `288 !== 0`)
  failed there while POSIX's fresh copy mtime passed. The fixture now
  stamps the copy with the leaf's known stat-identical mtime plus the same
  two-second separation `racyRewrite` already used, so the copy is
  deterministically newer on every host with no sleep or clock dependence.
  The live index, the original racy rewrite, the exact false-negative
  assertion, and the post-arm staged/unstaged binary capture and
  comparison assertions are unchanged. Updated test: copied-index
  racy-clean binary edits survive staged and unstaged capture and
  comparison. POSIX behavior is unchanged.

- Match wave-worktree registrations by exact Git path records on Windows.

  Five wave-worktrees cases failed as false negatives on native Windows:
  each genuine registration had landed, but the fixtures probed the raw
  `git worktree list --porcelain` listing with a substring `includes()`
  of the native path spelling, and Git for Windows records every
  `worktree ` path field with each backslash separator byte spelled as
  a forward slash, so a native-path substring can never match there.
  The probes now read the NUL-framed `git worktree list --porcelain -z`
  records as raw bytes and test exact set membership of the recorded
  `worktree ` path fields, keeping each observed path byte for byte so
  an invalid UTF-8 path byte stays distinct from the UTF-8 encoding of
  U+FFFD. Only the expected Git-for-Windows spelling is constructed
  from the expected native path, and only on win32, so on POSIX the
  recorded spelling is the native path itself and a backslash in a
  path stays literal. There is no case folding, no realpath, no
  separator or other normalization of observations, and no prefix or
  basename matching. Every presence and absence check is retained,
  including the cleanup-before-release oracle, which now compares the
  leftover against the same exact record membership, and the
  lease-ordering assertions and all teardown stay unchanged. This is a
  test-only fixture correction; no production worktree or coordination
  code changed.

- The mode-cycle hotkey is now session-only: pressing it advances only this
  Pi session's live operating mode through the same shared transition (status,
  next-turn prompt, and tool policy), and it never writes the config file, so
  a missing or unwritable config can never block cycling. The switched mode
  shows in the next `/review-settings` transaction, where an explicit
  **Save changes** persists it; Cancel or an unsaved exit leaves the saved
  file bytes and fresh activations unchanged. The binding itself, the
  host-key occupancy guard, and the existing settings Save/Cancel/Escape
  semantics are unchanged.

- Reject a New Session submission before it starts a child or adds a roster row
  when the workspace is missing and directory creation was not requested. The
  owning host checks the path, including for a paired New Session.

## [0.1.0-dev.391]

- Add GPT-6.1 Terra, GPT-6.2 Sol, GPT-6.2 Astra, and GPT-6.3 Astra to the
  guided external Codex model menu. GPT-6.3 Astra workers can opt into Codex's
  Persistent mode under Advanced execution overrides without changing CLI
  defaults, reviewer settings, or worker time limits.

- Update the managed Pi fallback, packaged TUI, and locked CI runtimes to
  1.10.0 without changing executable selection or minimum versions. Cover
  native codemode's pending-namespace calls against the live tool boundary
  and exercise the browser error contract with the matching agent-core.

- Added opt-in live messaging between independent hosted Pi, Claude Code and
  Codex sessions. `SessionPeers` discovers recipients and `SessionSend` delivers
  attributed messages locally or over authorized direct and one-hop connections.

- Remove the unused Git checkpoint restore API. `restoreGitCheckpoint`
  and its restore report type are deleted along with the internal
  restore module: no first-party code called them, no documented API
  ever offered a restore entry point, and only the shipped deep export
  and tests referenced them, so no substitute is provided. This is a
  compatibility break for undocumented deep imports of
  `restoreGitCheckpoint` or its restore result type from the published
  package; supported entry points are unchanged. Arm, load, pin
  verification, advance, live and frozen comparison, and release keep
  their behavior, record formats, and reason strings, including the
  live `restore_path_conflict` containment/path-conflict reason. The
  shared parent-containment guard now tests parent traversal and walks
  path components with the host path separator, so a `..` link spelled
  with the Windows separator is refused on Windows as it already was
  on POSIX; new focused read-only guard regressions cover accepted
  nested, missing-parent, and dot-prefixed paths, refused traversal and
  redirected parent directories, and a real host junction, selected
  natively on the Windows CI job.

- Show a saved Claude conversation's verified restored title to paired sidebar
  viewers without requiring them to activate the row. Unproved or unnamed rows
  still show Claude, and the owner's saved identity stays private.

## [0.1.0-dev.390]

- Added opt-in bidirectional host synchronization and one-hop relaying through a trusted session host. Desktop and Android viewers identify each session's owner and prefer direct connections. Existing owner permissions apply to relayed actions, including remote Review settings.

- Close the live browser file-transfer fixture's HTTP listener even when browser
  shutdown fails, so the failure is reported without hanging the test file.

  Fixture cleanup still reports a browser shutdown failure and leaves the
  workspace alone when shutdown is unconfirmed. If closing the fixture listener
  also fails, the test reports both errors. Browser ownership checks, transfer
  assertions, and deadlines are unchanged.

- Locate the changelog-history fixture heading by its actual line ending.

  The `the real repository changelog history is preserved byte-for-byte`
  fixture searched the untouched `CHANGELOG.md` checkout bytes for the first
  history heading with a hard-coded LF terminator, so a Windows checkout
  materialized with CRLF failed `ok(offset > 0)` before any fold assertion
  ran. The locator now accepts the heading's real LF or CRLF ending at
  start-of-line, so the same real-checkout fixture runs unchanged on LF and
  CRLF materializations, and the raw exact-byte comparison of the folded
  blob, the full-history guard, and every other assertion stay independent
  of the checkout's line endings.

- Report which real editor stage a hosted non-Node ConPTY startup reached when
  the raw-editor readiness fixture times out.

  The native Windows raw-editor fixture's readiness failure could show only
  Pi's launch notice and a record that was empty or missing, so the repeated
  hosted non-Node failures could not be placed between the shell shim,
  PowerShell's script load, and the recorder's own ready publish. In
  `tests/session-host-native-raw-editor.test.ts` the Windows non-Node shim and
  its PowerShell recorder now append fixed markers — shim entered, script
  entered, before ready publish — plus the cmd-observed PowerShell launch
  status, each write silenced so an unwritable witness never prints onto the
  inherited console, to a separate fixture-owned witness under the fixture
  root, and the readiness timeout appends a bounded head of that witness and
  reports the readiness record's state exactly as the failed poll read it:
  missing, present-but-empty, present, or unreadable. A missing or unwritable
  witness is reported as uncertainty, never as proof about a spawn or a
  permission.

  This is diagnostic-only: the exact 30-second readiness bound, the real Pi
  1.9.1 row over the pinned ConPTY, the actual Ctrl+G gesture, the real
  PowerShell console reader, the case titles, every assertion, and the
  settlement and cleanup contract are unchanged; the Node and POSIX recorder
  paths are untouched, and a passing run gains no extra output.

- Assert the host-observed file modes in the five Git checkpoint comparison
  fixtures that read live worktree state. `compareToGitCheckpoint` reports the
  current-side mode from `lstat`, and `compareGitCheckpoints` reports untracked
  modes recorded from `lstat` at arm time, so native Windows now expects the
  host's `0o666`/`0o100666` observation there while committed or reconstructed
  Git sides keep the exact `0o644`. Updated tests: lazy tracked/untracked
  deltas, index-byte preservation with restore backup, ignored-untracked
  exclusion, frozen dirty-baseline comparison after drift and GC, and the
  new-side blob-cap comparison. POSIX expectations are unchanged.

- Spell the explicit fixture commands in the emulated POSIX CLI launch tests
  as slash-separated paths only.

  The `session-host-native-cli-launch` fixtures built configured `command:`
  values with host `join`, so on a Windows host they were backslash-only. A
  launcher constructed with an injected `darwin` or `linux` platform correctly
  classifies such a path as a bare name carrying shell metacharacters, and 13
  titles died at that refusal before their intended assertions ran. One
  test-local helper now spells only those configured command values with
  forward slashes; the host filesystem checks still resolve them to the same
  real fixture files. Every expected canonical-path equality, the
  spaces-in-path and shell-command-string controls, the Windows descriptor,
  shim, and environment cases, and the two unprivileged-symlink titles stay
  exactly as they were. This remains emulated-platform descriptor coverage:
  nothing here runs a real provider on any host.

- Spell the configured commands in the emulated POSIX CLI restoration tests
  as slash-separated paths only.

  The `session-host-native-cli-resume-launch` fixtures built configured
  `command:` values with host `join`, so on a Windows host they were
  backslash-only. A launcher constructed with an injected `darwin` platform
  correctly classifies such a path as a bare name carrying shell
  metacharacters, and nine titles died at that refusal before their intended
  assertions ran. One test-local helper now spells only those configured
  command values with forward slashes; the host filesystem checks still
  resolve them to the same real fixture files. The Windows batch descriptor
  and batch TUI cases, the Linux-only attach-route cases, every refusal
  assertion, and all real filesystem evidence stay exactly as they were.
  This remains emulated-platform descriptor coverage: nothing here runs a
  real provider on any host.

- Seed the release-fold fixture's Git symlink and executable tree entries
  through Git plumbing instead of host filesystem privileges.

  `commitFiles` in the shared release-fragment repository helper created the
  `{ symlink }` and `{ exec }` fixtures with `symlinkSync` and `chmodSync`,
  then staged them with `git add -A`. On unprivileged native Windows
  `symlinkSync` failed with `EPERM` before any assertion ran, and NTFS has no
  executable bit for `git add` to record, so the asserted `120000` and
  `100755` tree modes were unreachable and twelve release-fragment tests
  could not run natively at all.

  - Each such fixture is now hashed from its exact original bytes with
    `git hash-object -w --no-filters --stdin`, seeded into the index as a
    `120000` or `100755` entry with `git update-index --add --cacheinfo`,
    and materialized with `git checkout-index --force` for only those
    freshly seeded paths before the existing commit. Ordinary and deleted
    entries keep their existing `git add -A` staging, no Git setting is
    changed, and no filesystem or ACL substitute is used.
  - The raw-tree assertions keep comparing real Git objects: the link entry
    holds exactly the target bytes, hosts that support symlinks still get a
    genuine link from Git's own checkout, and unprivileged Windows keeps
    Git's standard plain-file link representation. First and later adds,
    `reset --hard`, and worktree status stay clean, and the fail-closed
    refusals for executable or symlink fragments and for duplicate raw tree
    entries are unchanged.

- Preserve the synthetic release checkout's exact LF notes during its reset.

  `makeRepo` in the release-publish fixture builds its Git graph with
  plumbing, so every `CHANGELOG.md` blob carries literal LF, but the final
  `git reset --hard main` that materializes the working tree inherited the
  host's Git configuration: under a system `core.autocrlf=true` the
  checkout expanded those blobs to CRLF, and the publisher reads its notes
  from the exact checkout bytes, so three exact-notes fixtures failed
  natively on Windows only: "new-format publish embeds the exact collapsed
  notes derived from the source changelog", "retry of a new-format release
  whose notes were removed fails closed without mutation", and "notes
  containing a same-schema provenance example publish and retry
  successfully".

  The reset now runs as `git -c core.autocrlf=false reset --hard main`, so
  an inherited `core.autocrlf=true` can no longer expand the fixture's LF
  bytes during that checkout. The override is command-local to that one
  invocation: no Git system or global setting and no `GIT_CONFIG`
  environment variable changes, the graph and blobs are still constructed
  by real Git plumbing, and the exact-body and provenance expectations,
  the tamper-retry and duplicate-block refusals, and the no-write controls
  for the wrong-number and missing-notes cases are unchanged.

- Run the 13 transport-neutral Codex RPC wire tests in native Windows CI
  over authenticated IPv4 loopback because the Unix-socket bind fails there.
  POSIX still uses real Unix sockets, and the Unix-specific and symlink cases
  remain unchanged.

- Run the packaged-DDGS-bridge fixture through a real native Windows Node child.

  The `web-network` fixture configures a POSIX-shebang fake Python as the
  DDGS executable and relies on that real child to capture the packaged
  bridge at argv[2] behind production's `-I` flag, drain the request on
  stdin, and return deterministic JSON. On native Windows `spawn` hands that
  file to `CreateProcessW`, which refuses it, so the case failed with
  `spawn ... ENOENT` before any child existed and its real-child coverage
  ran on POSIX only. On win32 the fixture now installs one narrowly scoped
  substitution at the CommonJS `child_process.spawn` boundary — the same
  call-time seam the #992 Git observer forwards through — that matches only
  the fixture's exact fake executable path and re-launches it through the
  host Node executable with a `.cjs` recorder. The recorder receives the
  original argv unchanged as separate arguments after its own script path,
  so Node consumes the script only and never the fixture's `-I`; it drains
  and parses the request on stdin, records the bridge it was given, and
  prints the same deterministic JSON through the same real pipes. The
  substitution wraps only the single measured `runDdgsSearch` call, restores
  the original export in `finally`, forwards every non-fixture spawn
  untouched, and records the observed argv so the test additionally proves
  the seam saw exactly one launch carrying the original `-I` plus the real
  packaged path. POSIX keeps the unchanged Bash fake with no seam. The
  production contract is untouched — configured executable, exact
  `['-I', packaged bridge]` argv, piped stdio, timeout, and the injected
  helper never executing — and no case title, existing assertion, or
  timeout changed.

- Launch the deferred worker fixtures with the host Node executable so Windows
  can run the settlement and cancellation tests.

  Starting the `.cjs` file directly fails with `spawn EFTYPE` on Windows. The
  settlement test then waits for workers that never reach landing. Both fixtures
  now pass the same script to Node as an argument. The release gate, protocol,
  worker budget and lease assertions, deadlines, and production launch behavior
  are unchanged.

- Launch the twelve native Pi fake RPC executor fixtures through the host Node
  executable on native Windows so they run their real settlement, steering,
  and cleanup behavior instead of failing before any child exists.

  These fixtures write a `.cjs` fake Pi RPC child with a
  `#!/usr/bin/env node` shebang and pass it to the adapter as `command`, which
  a native Windows spawn cannot execute: each case failed with a real
  `spawn ... EFTYPE` before the child ran. On win32 the fixture option helper
  now admits the script through the same host-admitted launch path the #971
  fake children in the same file already use, which runs the `.cjs` through
  the host Node executable with the script as the first child argument ahead
  of every adapter flag, so the child sees the same `argv.slice(2)`,
  environment, real pipes, cryptographic settlement receipts and refusals,
  timeouts, abort, steering, and terminal-cleanup behavior the fixtures
  already assert. POSIX keeps the unchanged shebang launch through the same
  narrowly scoped fixture-option helper, and one fixture's redundant empty
  `args` override is subsumed by it. No adapter, reviewer, launcher, or Codex
  launch path changed, and no case title, skip guard, refusal assertion, or
  timeout was altered.

- Create the managed-activity projection fixture's session-host state
  directory with the production protected creation on native Windows.

  The fixture pre-created the agent directory's `session-host` state
  directory with `mkdirSync` mode
  `0o700`, whose mode bits Windows ignores, and all nine tests failed at
  the shared harness arm assertion with `server-name-refused`. A
  scratch-only pure observer over the existing `readOrCreateServerName`
  seam recorded the real name store's unchanged result for every arm:
  `refused` with reason `unsafe-storage`. On win32 the fixture now creates
  only the as-yet-absent state directory through
  `createSessionHostStateDirectory` and requires `created-protected`, the
  `prepareProductionStateDir` precedent from the native MCP server-name
  test; the same observer over the corrected fixture recorded `created`
  for every arm, and the normal candidate calls the real name store with
  no test seam. POSIX keeps the unchanged plain `mkdir(0o700)` path, and
  the fixture now registers its teardown before creating the state
  directory so a failed protection proof still removes the owned root. No
  assertion, census, isolation, handoff, unknown-versus-zero, or
  real-owner case changed. The file joins the Windows native acceptance
  step and the Windows coverage manifest so the new platform branch keeps
  enforced native coverage.

- Assert the full Windows host-Node launch descriptor vector in the eight
  `prepareNativeLaunch` composition fixtures that assumed the POSIX vector.

  On a Windows host the production contract composes a shell-free Node-host
  descriptor: `file` is the host Node executable, the canonical Pi entry is
  Node's first argument ahead of the two extension pairs, and the
  `NODE_OPTIONS` preload require clause carries Node's own parser escaping
  (path backslashes doubled, double quotes backslash-escaped). The eight
  session-host launch composition expectations still compared against the
  POSIX direct-CLI vector, so the fixed prefix shifted every ordered-args
  comparison and the two plain-path require expectations. Each affected
  assertion now pins the whole independent vector: the Windows host-execPath
  plus Pi-entry prefix ahead of the unchanged extension pairs, saved
  `--session` pair, and caller args, or the unchanged POSIX vector. The
  require-clause escape rule is written out independently in the two tests
  that pin it. Byte-for-byte argument ordering, environment and
  authorization stripping, caller and process env non-mutation, saved-session
  option-position checks, deadlines, and ownership receipts are unchanged;
  no production behavior changed.

- Run the four native Windows Pi version-probe fixtures in the Windows shell
  CI job so real shell-free host-Node version probes and their fail-closed
  diagnostics are proven on Windows.

  On a native Windows host each affected `resolveNativePi` fixture failed
  before its probe ever ran. The shared fake-pi helper wrote a `#!` line
  naming the test process's own `process.execPath`, whose backslash- and
  space-bearing interpreter spelling can never be the exact bare `node`
  basename the positive Node-entry gate requires, and the PATH-resolving
  cases joined the fixture bin onto PATH with a hardcoded `:`, so the
  fixture directory was never a PATH entry under the production `;` split.
  The bare-name case then refused that `pi` was not found on PATH, the
  explicit-entry case refused the Node-entry shebang, and the fail-closed
  and minimum-version cases fell through to an ambient PATH shim and failed
  on its opaque shim instead of their probe diagnostics. The shared fixture
  now writes the standard `#!/usr/bin/env node` marker on Windows — the
  exact positive Node-entry form production accepts, never executed there
  because the Windows probe runs the JS entry through the host Node — while
  POSIX keeps the exact `#!` line naming its own `process.execPath`, and the
  three PATH joins use the host path delimiter, so POSIX PATH strings are
  byte-identical. The four cases now exercise the real shell-free probe
  natively: bare-PATH resolution, the explicit Node CLI entry, the
  exit-3/garbage/8 KiB-limit/10-second-timeout fail-closed diagnostics, and
  the pinned 1.0.4 minimum refusal. One unconditional exact-selector step in
  the Windows shell job selects exactly these four titles through the
  standard scratch wrapper under a two-minute step cap, and the Windows
  coverage manifest reclassifies the file as class (a) bound to those
  titles.

  The assertions, process-ownership and cleanup receipts, the real 10-second
  probe bound and 8 KiB output limit, production security gates, the
  launcher, policy documents, and every other case are unchanged — including
  the malformed-shebang, shell-command-string, and missing-PATH refusal
  controls, and the file's independent POSIX chmod/symlink skips, which
  remain Linux-only.

- Reuse the shared positive Node-entry marker in the session-host launch
  package fixture so the real admission gate stops refusing it on Windows.

  `makePackageFixture` in `session-host-launch` wrote its fake `bin/pi` with
  a literal `#!` line naming the test process's own `process.execPath`. On
  a Windows host that path carries backslashes and spaces, so the real
  Node-entry admission gate
  rejected every launch built on the shared package fixture with the exact
  "does not start with a positive Node-entry shebang" refusal before the
  intended assertions ran, while the sibling fake-pi helper already used the
  accepted marker. The package fixture now writes the same `nodeEntryShebang`
  constant: the standard `#!/usr/bin/env node` form the gate accepts on
  Windows (where the shebang line is never executed and the version probe
  runs the JS entry through the host Node) and the byte-identical `#!` line
  naming its own `process.execPath` on POSIX. Receipt-tracked exclusive
  writes, filesystem ownership, exact environment and argument assertions,
  deadlines, test titles, and the separate explicit lookalike and
  negative-marker probes stay unchanged.

- Run the six Pi reviewer fixtures through a real native Windows Node child.

  Each `pi-model-adapter` fixture configures a fixture-written `.mjs` script
  with a POSIX shebang as the reviewer command. On native Windows `spawn`
  hands that file to `CreateProcessW`, which refuses it, so all six failed
  with `spawn EFTYPE` before reaching an assertion: the adapter's real-child
  coverage — one native `--tools` allowlist and fresh session ids, session
  receipt refusal negatives, missing final text, terminal provider errors,
  and the retained-output cap — ran on POSIX only. Each fixture now builds
  its adapter through one test-local helper. On Windows the same script with
  the same argv is admitted through the adapter's existing host-admitted JS
  command seam, which the native host launches with the host Node executable
  and no shell; elsewhere the fixture stays the direct configured script
  exactly as before. The real child, its prompt stdin, JSONL stdout,
  artifacts, timeouts, fixture cleanup, every assertion, and every
  dependency injection including the one-megabyte retained-output override
  are unchanged, and production launch rules are untouched: an ordinary
  configured command still never resolves arbitrary JS. The file is
  classified in the Windows coverage manifest and its full-file selector
  joins the existing native Windows reviewer-adapter invocation; no new CI
  step is added.

- Build wave-landing recovery fixture paths with the host path API so Windows
  tests reach the intended recovery checks.

  The recovery test helper derived the transaction temp directory by splitting
  the destination path on a forward slash, which never occurs in a host-native
  Windows path. Its temp entry therefore became relative, and manifest
  recovery rejected the fixture at the path-confinement gate before the
  recovery or transaction-artifact check that each case asserts could run —
  the disclosed `Temp for readme.md is not absolute` baseline failure. The
  helper now uses the host `dirname`, byte-identical on POSIX, so the cases
  exercise their intended outcome on both platforms.

  Only that test helper changed. Production path confinement, transaction
  artifact, authentication, and source-identity gates, every assertion,
  fixture permission and symlink case, and the scratch wrapper are unchanged.

## [0.1.0-dev.389]

- Run the three checkpoint Git-instrumentation fixtures against real native
  Git.

  The parallel-comparison, large EOL-attributed set, and CR-bearing fixtures
  each replaced the checkpoint's Git executable with a `#!/bin/sh`
  `git-wrapper` script. On native Windows `spawn` handed that script to
  `CreateProcessW`, which cannot execute it, so all three failed with
  `failed to run git: spawn .../git-wrapper ENOENT` before reaching an
  assertion: alternate-index isolation, the bounded per-command counts, and
  the EOL and config-drift refusals were covered on POSIX only. Each fixture
  now runs the real Git binary and observes production's own spawn boundary
  through one test-local wrapper on the CommonJS `node:child_process` exports
  object that `runGit` reads on every call. It forwards the exact argv, cwd,
  env, and stdio, returns the real child synchronously, records one entry per
  Git command of the measured operation in that fixture's own repository only,
  and is restored in `finally`; no exit code, stream, or event is fabricated.
  - Each recorded argv string is the one line the wrapper logged per command,
    so the preserved assertions run unchanged on the same real commands: `0`
    `hash-object`, `0` `--eol`, `0` `check-attr` for text/EOL attributes, the
    bounded command count for 2000 attributed files, the retained-payload
    cap, byte-identical live index after arm and compare, and both exact
    refusal reasons for mid-capture `core.autocrlf` and filter drift. Each EOL
    fixture now also fails when it observed no Git command at all, instead of
    passing its bounds vacuously, and the config-drift fixture pins its own
    repository to `core.autocrlf=false` first so the mid-capture write to
    `true` changes the effective value on a host that already inherits `true`.
  - The parallel comparison replaces the wrapper's `sleep 0.1` overlap bias
    with witnessed concurrency: when a real worktree diff launches, the
    launch counts only if its own `compare-index-diff-` copy is on disk and
    each counted earlier launched diff's copy still is, so a serialized
    compare fails that assertion while the eight distinct copies, their
    removal by completion, and the untouched live index stay asserted.

- Create the two native Windows launcher venv fixtures with a discovered
  supported Python interpreter instead of the ambient `python`.

  The shared-DDGS `before` hook and
  `native helper repairs an invalid cached venv by installing the pinned wheel`
  each created a real venv by handing a quoted `python -I -m venv` command line
  to a shell, which assumes the ambient `python` is a real interpreter. On a
  Windows host where `python` and `python3` are the Microsoft Store execution
  aliases, which exit 9009 for real arguments, that assumption is what fails:
  the shared hook fails and every test in the file reports the same
  `python -m venv must work on native Windows` assertion, so one fixture setup
  error hides the whole suite. Each fixture now resolves its interpreter
  through the product's own candidate inventory, `__test.pythonInterpreters`
  from `scripts/prepare-application.cjs`, probed in product order `python3`,
  then `python`, then `py -3` on Windows with the same isolated-mode
  `import sys` probe, and then creates its venv with that one proven
  interpreter and its exact destination passed as argv with no shell. A Windows
  fixture also asserts the inventory it probed is exactly that product order.
  Discovery does not retry a failed venv creation with a different interpreter:
  the interpreter that imports cleanly is the interpreter asked to create the
  venv. A failed probe chain reports the candidate inventory and each probe's
  exit status or error, and a failed venv creation reports the executable, the
  full argv including the destination, the spawn error when the process never
  started, otherwise the exit status and signal, and stderr.

  The pinned `ddgs` version, the real pip install of the pinned wheel, the
  isolated-mode check on the provisioned venv python, the invalid cached venv
  and its repair, the helper's own product interpreter selection including its
  no-interpreter refusal and the failing-venv status propagation, the simulated
  and POSIX coverage and their skips, fixture isolation, and the `after` hook
  teardown are unchanged. No product code, installed interpreter, machine or
  user PATH, execution alias, or pip configuration is changed.

- Run the Pi executor's final inspection when the last tracked job releases
  during the first idle-state probe and no authenticated later turn has covered
  that transition. This keeps pre-clear results from reaching review.

## [0.1.0-dev.388]

- Pin line endings in the Git fixtures that assert exact landed bytes.

  The workspace-target and operation-action tests now set `core.autocrlf=false`
  in their disposable Git repositories so Git for Windows defaults cannot turn
  the LF bytes they expect to land into CRLF.

  Exact-byte assertions, the continuation check that waits for those bytes,
  intentional CRLF coverage, and production behavior are unchanged.

- Let six Codex app-server fixtures launch on native Windows.

  The observation, interruption, and steering tests launch their fixture
  scripts through the host Node executable instead of executing `.cjs` files
  directly. The app-server arguments, ownership checks, and assertions stay
  the same. Production launches and read-only argument guards are unchanged.

- Keep configured-attributes landing tests within Windows Git path limits.

  Use short disposable directory names so the task ID is not repeated in
  Git's ref-lock path. The seven affected tests reach their existing landing
  assertions without changing task or wave IDs, Git settings, or line endings.

- Keep five conflict-materialization tests independent of Git EOL defaults.

  Only the disposable fixtures that expect exact LF bytes pin that checkout
  form. Sidecar ownership, rollback, and invalid-byte assertions still run
  unchanged, along with the deliberate CRLF controls.

- Keep conflict-outcome fixture bytes independent of Windows Git defaults.

  The disposable repo preserves the explicit LF and CRLF inputs and the
  separate clean LF file. Git exit-code, marker, and no-mutation checks
  are unchanged.

- Check the mode bits Windows actually reports for durable execution files.

  The continuation manifest, worker task, and staged and published release
  record checks still require `0600` on POSIX. On Windows they check the
  `0666` mode reported by Node, which says nothing about the file's ACL.

  The existing Windows shell job runs the three exact cases in disposable
  scratch. The writer's mode request and the publication checks are unchanged.

- Pin line endings in the two wave-landing fixtures that assert exact landed LF
  bytes.

  `wave landing supports SHA-256 object-format repositories` and
  `wave-landing execute — successful mixed landing` build disposable source
  repositories that inherited the runner's `core.autocrlf`, so the Git for
  Windows installer default turned the LF blobs these fixtures expect to land
  into CRLF and their exact-byte assertions failed on native Windows. Each
  fixture now pins `core.autocrlf=false` in its own repository immediately
  after `git init` and before any file is written, staged, or captured. In the
  SHA-256 fixture the pin sits after the object-format probe, so an older Git
  still skips and a pin that cannot be written still fails the test.

  The SHA-256 feature check and 64-character object ID assertion, the mixed
  add, modify, and delete landing with its uncommitted-worktree assertions,
  the intentional `core.eol` and `text=auto` CRLF coverage, and production
  landing behavior are unchanged.

- Restore saved Claude rows immediately when possible, and reuse the existing
  exact-slot Retry automatically when a startup attempt can be tried again. Judge
  each startup read against the configuration and executable path observed
  immediately before that read's own spawn, so harmless config and directory churn
  no longer refuses a saved row. Accepted residual: an ACL-only change that leaves
  all compared metadata unchanged may wait for the next attempt, and the controlled
  reread refreshes the config file alone.

  Repeated writes to the same POSIX profile's config file can use up to five
  inventory reads in one startup attempt, with at most 3.5 seconds of backoff
  inside the existing deadline. Only a stable read authorizes a restore.

  A restored Claude row also shows the last title verified for that exact saved
  conversation once the restored run proves it, until a fresh verified title
  replaces it. The title is kept privately in the local roster for that slot only;
  titles never verified before cannot be recovered.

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

- Let delegated Pi RPC corrections return to review after their current turn
  settles and tracked background jobs are verified clear. If current settlement
  cannot be proved by the applicable deadline, surface a recovery incident
  instead of leaving the correction silently waiting for another turn.

- Update the managed Pi fallback to 1.9.1 and align the shipped TUI, native
  UI and browser runtime fixtures, and CI checks. Explicit Pi selection,
  discovery precedence, and minimum supported versions are unchanged.

  Add native codemode to the normal startup tool list for eligible write-enabled
  sessions. Existing read-only restrictions and scoped denials still block
  calls; native Pi prompt behavior is unchanged. Tool search leaves MCP schemas
  that providers cannot declare available only to authorized script calls.

- Keep the release install smoke in its own scratch consumer, and make the
  local full suite's macOS fixture assumptions hold on macOS.

  `verifyInstalledTarball` now writes a private `package.json` into its
  consumer and runs `npm install` with an explicit consumer `--prefix`,
  `--global=false`, `--location=project`, and `--workspaces=false`. Before,
  npm installed into the nearest ancestor npm project and rewrote its manifest
  and `node_modules`. An ancestor that declared the consumer as a workspace
  also received the install, and an inherited global install (`global=true`,
  or `location=global` alone) went elsewhere too. The smoke then failed closed
  because nothing was installed where it looked. New release-package tests run
  the smoke beneath an ancestor project, beneath an ancestor workspace, and
  with each inherited global setting. Each checks that the other location is
  untouched.

  The following test-only changes keep every assertion as it was:

  - The Claude command-runner tests compare the child's environment with what
    the same image reports when spawned directly with that environment. On
    macOS, Node adds `__CF_USER_TEXT_ENCODING` to its own environment at
    startup.
  - The unprotected-parent MCP staging tests use a base with no private
    ancestor. On macOS the per-user temporary directory is private and
    correctly shields everything beneath it.
  - The peer address-edit tests move the listener to a loopback address that
    the host can actually bind: `::1` on macOS, where `127.0.0.2` is not
    configured.
  - The nested-path argv-chunking test uses a deep path that fits within
    macOS's 1024-byte path limit and still exceeds the 32 KiB argument budget.
  - The non-UTF-8 wave-delta test stages its path through Git's index from
    raw bytes, because APFS refuses to create such a filename.
  - Status-broker and background-count fixtures use shorter temporary-directory
    prefixes. Under the test-scratch root, the longer prefixes pushed paths past
    the 103-byte socket limit and the fixture's 120-byte bound.
  - The stale pooled-socket release test expects the native code of the host
    platform: `UND_ERR_SOCKET` on Linux, `ECONNRESET` on macOS.
  - The Auto-attempt review-settings test now withholds the waited-for
    attempt's policy for the channel's whole life. Before, a late policy frame
    could reach that channel after the flag was cleared.
  - The after-capture tests for unrepresentable filenames probe whether the
    filesystem can store a non-UTF-8 name. Where it cannot (APFS refuses with
    `EILSEQ`), the tracked-filename case puts the name into Git's index from raw
    bytes with no worktree file. This is what a checkout of a repository written
    elsewhere leaves, and the case keeps its refusal assertions. The raw and
    untracked cases skip with that reason there, because such an on-disk entry
    cannot exist.
  - The long temporary-parent prompt test grows the parent to the longest one
    the host's path limit can still stage in. Where the OS allows the old
    ~3800-character parent, it still proves the instruction exceeds 4096
    characters. It checks on every host that the whole path is embedded with
    the same fixed wording. A new test proves that a parent at the host path
    limit fails closed as `unavailable` and leaves nothing behind.

- Validate pull request changelog changes against the verified base of the
  tested merge so stale GitHub event metadata does not block valid candidates.

- Keep failed worker startup on its conservative fallback without preloading
  codemode. Withdraw a managed MCP tool declaration when its live schema is no
  longer suitable for a model request, while preserving authorized script calls.

## [0.1.0-dev.387]

- Make the two Git-loss deferral tests runnable on native Windows.

  Replace the `sleep` executable these cases used for their tracked writer
  with a real owned Node child. The tests defer a proven Git-loss adoption
  while that child runs and retry only after confirming both its exit and
  its close. No product behavior changed.

  The existing Windows shell job runs exactly the `fallback Off` and
  `fallback On` cases. An unconfirmed cleanup is reported in either run,
  but only scratch-wrapped runs retain their scratch root and the
  artifacts still present.

  The fixture now hands the session the canonical spelling of its own
  workspace. The Git-loss identity gate compares the session path with
  `fs.realpathSync`, whose Windows result keeps the caller's spelling,
  against the canonical root recorded when the window armed, so a
  temporary directory named differently than it is on disk armed a
  workspace the settlement then refused. The gate, its evidence, and its
  refusal are unchanged.

- Keep exact-LF Git landing tests independent of Windows Git defaults.

  Test-only, no product change: the sixteen audited disposable Git landing
  fixtures that assert exact landed bytes now pin `core.autocrlf=false` in
  their own repository config. Git for Windows sets `core.autocrlf=true` in
  system config, which a fixture's redirected `HOME` cannot isolate, so a
  fixture could land CRLF bytes while its own byte checks expect `\n`.
  Pinning the value locally makes each fixture state the endings it expects.

  Unchanged: every assertion, expected byte, test title, and Git object; the
  deliberate line-ending controls in `tests/landing-line-endings.test.ts`;
  `initGitRepo` and its other callers; and all product code and CI.

- Show how to format changelog fragments as readable Markdown bullets.

  The contributor guide includes a copyable example with indented paragraphs
  and sub-bullets, while keeping each fragment under one top-level bullet.

## [0.1.0-dev.386]

- Test-only, no product change: the seven `loadConfig` discovery cases in
  `tests/config-path.test.ts` now expect the discovery string the resolver
  seam actually returns under an explicit `platform: "darwin"` — the
  fixture's host-native home prefix kept verbatim and the remaining segments
  joined with `posix.join` from `node:path`. On a Windows host these
  expectations were built with the host `join`, so each case compared a
  backslash-joined path against the forced Darwin POSIX path and failed on
  separator form alone, while the same case passed off Windows. Each fixture
  now builds its path from one shared segment list: the physical file, still
  written and cleaned up through the host join, and the expected discovery
  path, joined through one small test-side helper rather than through the
  production resolver. The seven cases are Pi-agent default discovery, the
  implicit `PI_CODING_AGENT_DIR` agent directory, the compatibility fallback,
  the default winning when both candidates exist, a present primary directory
  that cannot be read as config still being selected rather than bypassed,
  the removed location losing to the fallback, and an empty override falling
  back to discovery. Physical fixture paths and
  cleanup, the forced `platform: "darwin"` seam, explicit overrides, the
  negative never-discovered and undefined-path assertions, the
  unreadable-config warning, built-in defaults, precedence, and identity
  controls, the Windows drive-form and tilde-backslash string checks that pin
  native and foreign separator forms, every test title, and the absence of
  skips are unchanged, and off Windows the host join and the POSIX join are
  the same function, so those expectations stay byte-identical there. The
  dangling-primary-symlink case keeps its fixture and its assertion exactly
  as they are and remains a separate native failure of its own: creating a
  symlink is not permitted for the unprivileged test account, which is
  unrelated to separator form. Production resolution, the resolution seam,
  the mode tests, and every CI lane are untouched.

- Workspace discovery now settles its Git probe before it starts its Git
  listing. `discoverGitFiles` awaited `git ls-files -co --exclude-standard -z`
  and `git rev-parse --show-prefix` together, so in a directory that is not a
  repository either one of them could fail first and hand control to the
  omission-aware filesystem fallback while the other was still running and
  still holding that directory open. On Windows such a live child is what kept
  a capture directory busy while its owner was deleting it. The
  probe is awaited first now, and the listing starts only when the probe
  succeeded, so if the prefix probe fails discovery falls back without starting
  a sibling listing process, and a directory that was never a repository no
  longer pays for a listing that cannot answer. Cancellation behavior is
  unchanged: an aborted signal still propagates without waiting for a running
  Git child to close. Both commands keep their arguments, `cwd`, buffer caps,
  abort-signal handling, and error behavior, and either one failing still
  falls back to the filesystem walk. The warning-derived omissions, the
  repository-prefix rebase, the bounded omission ledger, and the
  valid-repository listing are unchanged. New coverage exercises both
  discovery paths in an isolated child process whose only alteration is a
  recorded log of every Git child the capture module starts. On a run without
  cancellation a non-repository directory there starts the prefix probe and
  nothing else, still returns the filesystem walk and a full snapshot of its
  contents, and reports no unsettled child, while a valid repository root and a
  repository subdirectory still list tracked, genuinely untracked, and nested
  paths cwd-relative with both of their Git children settled.

- Test-only, no product change: the two application-command fixtures that
  build a multi-entry `PATH` for a simulated non-Windows lookup now join the
  entries with the `node:path` host `delimiter` instead of a hardcoded colon,
  which is the separator the shared resolver splits that lookup on. The cases
  are `PATH discovery keeps first-match order, skips empty entries, and never re-searches for an explicit path`
  and `a supplied base directory anchors relative discovery to the run directory`.
  On a Windows host the two entries are therefore joined with a semicolon, so
  each fixture spells `PATH` the way that host carries it and the first-match
  order, the empty-entry skip, and the relative-against-absolute precedence
  assertions run there instead of collapsing two entries into one directory
  that never exists. Every title, expectation, and other input in those cases
  is unchanged, including the deliberate `"linux"` simulated platform that
  keeps them out of the `PATHEXT` branch, so a Linux or macOS host still joins
  the same two entries with a colon. The resolver, the simulated platform
  argument, the Windows cases with their own semicolon separators and `PATHEXT`
  handling, the symlinked-directory and drive-qualified cases, and every other
  fixture, assertion, and skip in the file are untouched.

- Test-only, no product change: the production-observer peer selection case
  `peer selection proof: gain, withdrawal, and renewal each arrive as an ordinary row notice in the production observer`
  now settles each provider census before it counts that row's notices instead of
  sampling at whatever moment a condition first went true. The census that mints
  the proof owes its own ordinary row notice when it commits — strictly later than
  the proof-edge notice the case was waiting for — so the
  "an unchanged census publishes nothing new" comparison could be taken while that
  census was still walking, and the next census was blamed for a notice belonging
  to the one already counted. That was the intermittent `8 !== 7` a full-suite run
  reported. The case now captures the one RPC observer its own fixture dials (the
  real factory, the real construction, the real connection; the prototype is
  restored by the test runner itself), waits after each `thread/name/updated` for a
  new `thread/read` of exactly the bound root, and then for that observer's own
  census-completion state, which its commit publication precedes. Draining the
  census that proved the gain also moved the settled-view snapshot onto a committed
  census, so the end-of-case comparison is against committed counts rather than
  against one still walking. Every provider event, in-notice gain, withdrawal and
  renewal token, settled-view, and no-write assertion is unchanged; no expectation
  was relaxed and no delay, timer, debounce, or polling interval was added — the
  observer's own census completion and the targeted root read are the only new
  signals. Production code, the observer's limits, and every other case in the file
  are untouched.

- Test-only, no product change: the disposable Git setups in
  `tests/release-backport-pr.test.ts` now reuse one lazily built template per
  file invocation instead of each rebuilding the same three repositories. The
  template performs the real setup once: a bare remote, a seed advanced through
  the frozen `base` commit and then a late pull request, a detached `work`
  checkout of `base` with `origin/main` fetched, and the fold of `base` with its
  rendered notes, and it is removed by a cleanup this file owns. Each fixture
  then receives a physical copy of all three repositories, so its objects, refs,
  index, worktree, and bare remote are its own: nothing is hardlinked, symlinked,
  or borrowed from a shared or alternate object store, each copied file keeps the
  source's permission bits so an executable Git hook stays executable, and its
  copied checkout's `origin` is repointed to only its own bare remote before that
  fixture's first fetch. Only immutable repository-derived values are shared,
  namely the base, later, and fold commits, the fold tree, the notes and
  changelog digests, and the rendered notes; the provenance manifest, the six
  release asset buffers, eligibility, the environment, and the whole API double
  are rebuilt per fixture exactly as before, so no mutable state and no byte
  buffer is shared. Every existing test title, case, input, threshold, and
  fail-closed assertion is unchanged, including the detached base, the stale
  fetched main, the initially absent backport branch, and the real push, fetch,
  merge-tree, and ref reads, and per-fixture teardown is unchanged. One added
  test observes the isolation directly: the two fixtures have distinct realpaths
  and distinct copied origins, a real branch, main commit, and fetched ref
  written by one are absent from the other's refs and object stores and from the
  template, mutated release fields and asset bytes in one never reach the other,
  and the second fixture still opens its own exact pull request while the first
  keeps its own refs. No timing claim is made here: the effect on the file's
  runtime is measured separately.

- Test-only, no product change: the active-correction end-to-end case in
  `tests/subtask-evidence.test.ts` — registered SubtasksInspect exposes
  completed needs_changes findings while the worker actively corrects — now
  names its private fixture directory and its synthetic wave id with short
  identifiers, which adds 31 characters of Windows path headroom to the
  deepest path that case creates: the `.lock` file `git update-ref` writes
  for the create-once candidate ref the lifecycle pins in the wave repository
  while it snapshots the worker candidate. Git for Windows rejected the
  observed 268-character path with "Filename too long", so the
  lifecycle resolved `executor_error` with zero reviews while the case waited
  forever for a correction phase that could never arrive. That case's wait
  for the phase now watches the lifecycle that has to reach it: a lifecycle
  rejected before the phase fails the case with that untouched rejection
  reason; a lifecycle that settles before the phase fails as the broken
  fixture ordering it is and reports its actual status, error, summary, and
  completed review-cycle count; and a wait with neither outcome is bounded by
  a test-only ceiling whose timer is cleared, with the existing release file,
  lifecycle settlement, and ownership-aware worktree teardown still ordered in
  the `finally`. One pure-promise case covers that waiter — early rejection,
  early settled evidence, finite ceiling, and the armed arrival — without
  creating a capture, worktree, executor, or reviewer. The case keeps its
  exact title, real repository, capture, and worker worktree, the independent
  blocking reviewer and its unique finding marker, both completed review
  cycles, the filter, find, and deep-read tool surface, the
  no-final-result-while-correcting and post-settlement durable evidence
  assertions, the byte-exact cycle records, the release-gated correction turn,
  and POSIX behavior. No Git path-length configuration is set and no
  production timeout, setting, workflow, or other fixture changes; this
  corrects one fixture's own path depth and failure witness, not the
  unrelated native path-limit failures elsewhere in the suite.

- Test-only, no product change: in the two cases that fail a raw capture at the content, storage and publication stages — one with the
  snapshot-failure fallback On, one with it Off — the storage and publication faults are now targeted by host-native path containment instead of a
  hardcoded separator spelling. The expected location is derived from the product's own session and checkpoint namespace for this fixture's test
  agent directory, so on a native Windows host the owned checkpoint directory and the `record.json` publication destination match in backslash
  spelling and both faults fire; previously neither predicate matched, the capture published a real record, and the case failed its no-owned-record
  cleanup assertion before either fallback path ran. Both policies share that one exact owned-storage and publication fault witness. The content
  stage, the three stage signatures, the injected storage EACCES and publication EIO error identities, the single queued originating failure, the
  no-owned-record and fail-closed cleanup assertions, and the fallback On versus review-disabled Off behavior are unchanged, with no skip, platform
  guard, retry, or CI lane change introduced.

- Test-only, no product change: the two Windows path fixtures now build the host-real artifact each case names, so each exercises the behavior it names on a Windows host instead of failing
  before it starts. In `tests/config-path.test.ts` the case `loadConfig treats a dangling primary symlink as present and never bypasses it to the fallback` keeps a real POSIX symlink off
  Windows and, on a Windows host, a real junction to a fresh owned target that is never created under the same fixture root, because unprivileged ordinary symlink creation there reproducibly
  fails `EPERM`. It witnesses `lstat` present with `stat` `ENOENT`, so no stand-in directory satisfies it, and still asserts the fail-closed precedence: the dangling primary is reported
  rather than bypassed, the compatibility fallback is not loaded, and the unreadable-configuration warning and built-in defaults return. The expected path now matches the forced `darwin` resolver
  spelling, which is unchanged off Windows. In `tests/application-command.test.ts` the case
  `the base directory anchors Windows relative discovery without rewriting absolute spellings` keeps both relative cases and its off-Windows literal drive-spelling decoy probe unchanged, and
  on a Windows host adds an inert exact absolute `codex.cmd` under a sibling of the run directory inside the same owned fixture root, with a same-named decoy in the run directory and on
  `PATH`: the host-owned drive-qualified request returns that exact file, and nothing once only that file is removed, so an absolute request never consults the run directory or `PATH`, while
  the control shows that decoy is selectable for a bare name; neither host reads nor writes a hardcoded system volume. The separate symlink-parent case
  `anchoring keeps a '..' that belongs to a symlinked directory for the filesystem` is untouched and remains a native Windows `EPERM` failure of its own: a junction is not equivalent for
  that symlinked-parent semantic, where the native probe showed the parent collapsed first and a decoy selected. The resolver, discovery precedence, the resolution seam, every test title,
  and the absence of skips, added tests, removed tests, and weakened assertions are unchanged. Both files are now class **a** in the Windows CI coverage contract, each bound to its exact
  enforced `ci.yml#windows-launcher` command: `tests/config-path.test.ts` runs whole there and `tests/application-command.test.ts` runs only the drive-qualified case named above, so the
  native positive control stays enforced while the untouched symlink-parent case is not claimed.

- Test-only, no product change: the one shared fake-executor launch used by
  every dispatch-card case in `tests/subtask-dispatch-lifecycle.test.ts` — the
  `run-as-binary` fixture that records the exact prompt the transport writes to
  its stdin — is now started as host Node with that script as its argument
  (`command: process.execPath`, execution-role `args: [executorPath]`) instead
  of being spawned by the bare script path. On native Windows a bare `.cjs`
  path is not a spawnable image, so that launch failed with `spawn EFTYPE`
  before any stdin write and the cases then timed out waiting for real dispatch
  records that were never produced; the trusted-executable transport spawns with
  no shell, so no shell wrapper is introduced anywhere. The change is that one
  config helper, unconditional across platforms and shell-free: the recorded
  stdin bytes, the `pi-review-executor-jsonl-v1` protocol and every emitted
  message, the real Git capture, controller, worktree, store, and durable
  dispatch records, the no-I/O byte-identical-tree assertion, the pre-prompt
  failure control's deliberately unresolvable executor selection, every existing
  assertion, exact test title, bound, and deadline, the re-dispatch and
  unsubscribe/cleanup paths, the forced-GC skip gating, and the POSIX shebang,
  mode, and script contents are unchanged.

- Test-only, no product change: the seven published-file mode comparisons in
  `tests/durable-write.test.ts` now expect the mode bits the host actually
  reports for a file the durable writers published through their restrictive
  `0o600` request — exactly `0o600` on POSIX and `0o666` on native Windows,
  where Node derives the `stat` mode bits of a writable regular file from its
  read-only attribute rather than from the file's ACL. The single test-local
  expected-result constant is chosen by platform and never recomputed from the
  writer's own result, so it records an observed host outcome without claiming
  anything about Windows access control and without changing what the product
  requests: the writers still request `0o600` by default and still request no
  mode at all for the `useDefaultFileMode` opt-in, which keeps being compared
  against the mode a plain same-directory write produced. The requested-mode
  parity suite, the staged-mode and mkdir probes, the no-chmod expectation, the
  POSIX-only parent-directory case and its existing Windows skip, and every
  content, no-temp-litter, staged-collision ownership, exclusive-create, fsync,
  heartbeat, metadata-preservation, and old-bytes-on-failure assertion are
  unchanged, so the same cases now run natively on Windows with no dropped,
  skipped, or loosened check.

- Test-only, no product change: the shared entry-point transmission parser
  `extractBundleDir` in `tests/entrypoint-harness.ts` now recognizes the
  immutable pass-evidence path in the separator form the host actually carries.
  Production transmits that path as the `node:path` join of the bundle
  directory, the `reviews` directory, and the zero-padded review sequence, so
  on a native Windows host its final two segments are backslash-separated,
  while the parser compared a hardcoded forward-slash suffix and returned the
  raw prefix only when that POSIX spelling matched. Every fixture that reads
  review artifacts out of the transmitted bundle therefore failed on separator
  form alone, before it could assert anything about the evidence itself: the
  observed native failures ran through the accumulated-window primary control,
  the same-window and fresh-window review-window identity controls, the
  correction cases that request a later padded sequence, and the tool-only
  evidence cases, across the four entry-point suites that share this helper.
  The expected suffix is now built from the host separator and the host join of
  those same two segments, so the boundary delimiter, both complete final
  segments, and the exact requested zero-padded sequence are still required:
  an evidence path with no suffix, a different sequence, a misplaced or
  truncated final segment, or the other host's separator still fails the
  assertion rather than matching loosely, and no substring or regular-expression
  match is introduced. The returned value stays the untouched raw prefix of the
  transmitted line, so the bundle directory keeps the exact spelling production
  wrote and no path is normalized here, and the assertion now names the
  host-native suffix it expected. The transmission text, the evidence writer,
  the entry-point suites' titles and assertions, their fixtures and teardown,
  the POSIX behavior, and every CI lane are unchanged.

- Test-only, no product change: the shared `withHarness` teardown in
  `tests/session-host-native-mcp-lane-instances.test.ts` now delivers this
  fixture's own simulated child exits on a native Windows host once the test
  body has finished or unwound and the existing fake owned-backend leases have
  settled, so the unchanged real `InstanceManager.dispose()` and this fixture's
  own root removal that follow stop waiting on their bounded graceful shutdown
  window for a synthetic `SpyPty` that can never exit by itself. Only handles
  this harness's default PTY factory created (`harness.spawned`) are involved,
  never an injected, custom, or real one, and the guard leaves the POSIX cleanup
  path untouched. Disposal, its real owned-process cleanup, cleanup ordering,
  error propagation, and every timeout, grace or kill window, product setting,
  skip, and CI entry are unchanged, as are the assertions made during a test
  body and the PTY behavior they observe — explicit stops, forced escalation,
  simulated exits, and rows with no child at all. Existing cases keep their
  titles and coverage. No timing claim is made here: the effect on the file's
  runtime is measured separately.

- Test-only, no product change: the nine `tests/scheduled-image-assets.test.ts`
  cases that recorded a native Windows failure now run natively there with no
  skipped, cancelled, or loosened check, and every one of the 45 case names and
  its original protection is preserved. The four assertions that compared a
  produced managed path against a hardcoded `/` directory prefix now assert
  exact immediate-parent identity instead — the host `dirname` of the produced
  path must equal an independently built `join(...)` of the expected store
  directory — so the produced bytes are compared rather than normalized or
  reinterpreted, and the exact byte, image-content, TUI, and transaction
  assertions around them are unchanged. The mode expectations are now one set
  of platform-chosen test-local constants that are never recomputed from the
  product's own result: exactly `0o600` for a managed file, `0o700` for the
  managed store and per-task directories, and `0o755` for a foreign link target
  on POSIX, and exactly `0o666` on native Windows, where Node derives the
  `stat` bits of a writable file or directory from its read-only attribute
  rather than its ACL. Those Windows values are recorded as reported bits only
  — they are not evidence about Windows access control or privacy — and nothing
  requests a different mode, adds a mode request, or touches an ACL, so the
  existing "loose store is tightened" and "the link target was never chmod'ed"
  witnesses keep their exact POSIX expectations while the no-mutation checks
  additionally compare each real target's own bits before and after the refused
  Save. The two managed-directory rejection cases now build the link the host
  can actually create: a real POSIX directory symlink, or a real Windows
  directory junction, which Node's `lstat` also reports as a symbolic link, so
  both hosts still exercise the fail-closed refusal with the original error
  message, still assert that nothing was written into the foreign directory and
  that the link itself survives, and still use real POSIX directory symlinks
  everywhere else; no junction stands in for a file or `..` link. The
  persistence-failure rollback fixture builds its JSON-escaped path from
  segments the host accepts: the original single segment carrying both a quote
  and a backslash on POSIX (neither character is legal inside one Windows
  name), and legal nested segments on Windows whose joined path still carries
  genuine backslashes that JSON must escape, and it now also asserts the real
  escaped-versus-raw distinction in the landed bytes before the rollback keeps
  the referenced copy and removes only the unreferenced one. The reopened
  unobserved-temp case checks its raw-JSON textual witness against the escaped
  encoding the writer produced rather than a literal-backslash spelling, and
  keeps the parsed-config deep equality, the no-copy assertion, and the exact
  actionable notice. All 45 cases of the file now run natively as one enforced
  whole-suite step of the existing Windows shell (Node 24) job — the new
  "Scheduled-image managed store fixtures with real Windows junctions (native)"
  step — and the file is classified `a` in
  `.github/windows-test-coverage.json` with its nine native cases named there,
  so the manifest contract test pins that real Windows invocation and fails if
  the step, its whole-suite filter, or one of those declared case titles drifts.

- Hosted Pi rows respond like standalone Pi again, locally and from a paired
  viewer, especially on Windows. Two separate delays caused the lag. Every
  keystroke to a hosted Pi row used to travel as a roughly 350-byte
  authenticated `prg-ni-v2` frame that an in-child stdin bridge decoded. On
  Windows, ConPTY turns every one of those characters into console input, which
  cost about 5 ms per key. Separately, the outer frame writer held each echo
  for the next 16 ms redraw slot, so typing while output streamed waited behind
  the pacing. Hosted Pi rows now get raw PTY input, exactly as hosted Claude and
  Codex rows always have. The in-child stdio clipboard bridge, its OSC 777
  capsules and readiness signal, and the strict framing bootstrap mode are gone.
  Pi copies reach the host the same way provider-row copies do: native-setup Pi
  launches always run with Pi's static `PI_CLIPBOARD_OSC52=1` capture mode, and
  the host captures the resulting OSC 52 on the row's own terminal surface.
  Raw OSC 52 from a child is never passed through. The host routes each
  validated text copy to the eligible recipient of the last accepted input at
  capture time: the owner's terminal, through the existing displayed-Main
  guards, or that paired viewer's own sink, once the viewer's scope token is
  re-verified. That token confirms the recipient is still eligible. It does not
  prove who caused the copy. Paired-viewer Pi input is admitted raw after the host-side
  `nvs1`/`nvst1` scope checks and the startup gate. Stop admission still blocks
  owner keystrokes and terminal query replies once Stop is confirmed. The
  owned external-editor handoff (#499) existed only because stdin carried
  frames, so it is removed: Pi's Ctrl+G editor now inherits the row's terminal
  just as it does in standalone Pi. Finally, a just-forwarded local key, paste,
  or click, or input just submitted by a remote viewer, briefly lets the next
  frame skip the remaining redraw wait. In-flight, backpressure, start, close,
  and full-repaint safeguards are unchanged. On a Windows 11 host at 160x50,
  hosted Pi key-to-echo latency went from about 14 ms to 7 ms at p50 when idle,
  and from about 24 ms to 9–10 ms at p90 while output streamed (standalone Pi:
  about 3 ms / 4–5 ms). No wire-protocol or Android change is required.

- An automatic startup restoration of one exact remembered Claude conversation
  now waits, on Linux, macOS, and Windows, when its fresh trusted inventory finds
  that conversation still open as an interactive Claude session in the same
  recorded workspace. The fresh trusted read is each platform's own — the POSIX
  background-job inventory, or the Windows same-profile job read — and the wait
  around it is shared: one notice, one cadence, one bound, one cancellation. The card keeps its own row, id, position, and title and
  says `waiting to restore` on its status line — never `error`, never
  `(unavailable)`, never a claim that the old process is gone — with the fixed
  line `Claude still reports it open` as its own row directly underneath, drawn
  collapsed or expanded and complete at both production card widths (35 columns,
  and the 34 the scrollbar lane leaves). The host re-runs its own fresh, trusted
  inventory read about every 5 seconds, one check at a time and never beside
  another check for the same row, for at most about 45 seconds per affected row.
  A check that positively reports the conversation no longer live hands the row
  the same exact `--resume` it would have composed before; a check that instead
  finds the exact attachable job goes through the existing live-attachment
  admission, with every current route, ownership, and review check still
  applied — on Windows the same protected-binding rearm and direct attach a live
  job always gets, and a closed conversation still re-checks its exact saved slot
  under the original seed before the resume is written. Any other answer — an unavailable, unreadable, or unverified
  inventory, a different workspace, an ambiguity, or the conversation still open
  at the deadline — ends the wait with the bounded unavailable row and its
  existing manual **Retry**, and never falls back to a `--resume` the host
  cannot prove. Each recheck re-runs that platform's whole admission — the exact
  executable, environment, workspace, and session, and on POSIX the executable's
  observed identity — rather than carrying a cached route or inventory selection
  through the wait. The bound is monotonic: no check starts past it, a check still
  running when it arrives is ended, a check that cannot be interrupted is never
  waited out, and a late answer is never handed to the launch machinery. A delayed
  answer is also admitted as freshly as a first one: the configured executable is
  re-resolved on both sides of every delayed platform read, the read carries the
  row's own cancellation, and a delayed attachment re-reads the saved route it
  would reuse, so a row that was stopped or retargeted mid-recovery writes nothing. Only automatic startup restoration opts in:
  a deliberate New, a manual Retry, a blocked or ambiguous restore, Codex, Pi,
  and every healthy startup are unchanged, and the wait adds no new
  affordance, setting, or network surface. While a row waits, the rest of the
  restoration and the whole sidebar keep responding, and the row's eventual
  answer updates only that row and never the active selection. Quit cancels an
  outstanding wait at once, and a late answer after a cancel or an expiry starts
  nothing.

## [0.1.0-dev.385]

- Windows `ShellStart` jobs on the ordinary PowerShell route (unpackaged
  PowerShell 7 and Windows PowerShell 5.1) now pass the command to the
  wrapper as data and parse it only after job-object ownership is established,
  as the Store PowerShell route already did. A command PowerShell cannot parse
  is now reported as an ordinary failed job (exit 1, with the parser
  diagnostic in `ShellLog` and an exit wake). Before, the whole wrapper failed
  to parse, so the job stayed `unverifiable`, its timer and the active-job
  indicator kept running, and `ShellStop` could not clear it.
- A Pi executor whose turn has settled but is still waiting on background jobs
  whose ownership cannot be verified now sends its orchestrator one actionable
  `attention` notification for each blocked episode, even in quiet mode. It
  stays quiet while the executor is working on a turn or a steer, and sends one
  again if the block ends and returns or outlasts a later turn. The task stays
  running and fail closed: nothing is reviewed, landed, retried, or
  stopped automatically, and a `ShellStop` acknowledgement or a missing
  launcher PID still does not count as settlement. Recovery remains an
  explicit `SubtasksInterrupt`. An interrupt whose status check is cancelled
  by the executor's own shutdown now waits for the child to close, instead of
  falsely reporting that the interrupt failed. It is still acknowledged only
  when that close is observed.

- Keep hosted Claude's background shell count live across one transcript watcher interruption when the same file is still at its last verified record boundary. If the transcript changed or there are unread records, keep the existing `unknown` behavior rather than guessing the count.

- Test-only, no product change: the routine-save write-inventory case in
  `tests/background-controller-persistence.test.ts` now builds its expected
  restore write set with host-native paths, so the exact sorted set is the
  manifest, the authenticated membership index, and the 32 migrated window
  archives, compared with the observed native writes without normalizing either
  side or allowing extras. The case still verifies that the evicted settled
  archives are reused byte-for-byte, that a top-off writes only the manifest,
  and that a settlement writes exactly one new archive plus the manifest.
  Windows CI now runs this case beside the existing native persistence cases.

- Test-only, no product change: the shared conflict fixture
  `setupConflictedLanding` in `tests/background-controller-notifications.test.ts`
  now launches its synthetic `.cjs` executor through the host Node executable
  (`command: process.execPath` with `execution.args: [executor]`), so its three
  consumers — the model-actor mark-clean suppression and aggregate fold, the
  user-actor mark-clean wake with nothing folded in, and the suppressed model
  mark-clean that cancels the armed checkpoint watch — run their real capture,
  genuine shared-file conflict, mark-clean revalidation, and notification paths
  on native Windows instead of timing out before the conflicted state. The
  active sibling of the third case now holds its completion until that fixture
  releases it (bounded ceiling, released in fixture cleanup), so "the sibling is
  still active at mark-clean" and "a legitimate later sibling completion still
  wakes" are fixture-owned ordering instead of a race against a fixed timer.
  Windows CI runs exactly these three cases in the shell lane.

- Test-only, no product change: the Windows coverage contract in
  `tests/ci-test-platform-manifest.test.ts` now reads the real repository inputs
  once per test-file invocation instead of once per case. The snapshot holds every
  top-level `tests/*.test.ts` source, the two enforced workflow files, and the
  coverage manifest text, and its support-module reader reads each `tests/` helper
  at most once per path. Each case still receives an isolated view — its own
  `tests` map and a freshly parsed manifest over immutable workflow strings — so
  the renamed case, commented-out declaration, added Windows-only case, deleted
  manifest entry, and unclassified file cases mutate only their own copy, and a
  case that supplies its own `readSupport` never consults the cached reads. Parsed
  declaration facts (exact literal `test` and `it` titles, and the ones that skip
  unless on Windows) are reused only for byte-identical source text, never by
  filename, so a mutated source is always parsed afresh. No abstract syntax tree,
  validator result, or on-disk cache is retained and nothing persists between test
  files. All 14 drift cases keep their existing names, inputs, and assertions, so
  title, skip, platform, dependency, and workflow drift still fail the contract;
  what goes away is reading every test source thirteen times per run and
  re-parsing unchanged sources on every validation pass.

- Test-only, no product change: the one positive combined-catalog case in
  `tests/session-host-native-mcp-lane-instances.test.ts` — construction that
  accepts a 7 MiB `preProofTools` catalog and a 7 MiB `deliveryTools` catalog
  together and then lists both descriptors in full — now supplies the existing
  synthetic Windows managed route on native Windows, the route its neighboring
  Windows receipt fixtures already set. Native Windows Claude has one callback
  path, so a launch whose provider published no managed route has its verified
  delivery receipt revoked before spawn and never advertises the delivery
  catalog: on Windows the case saw `Baseline` alone and failed its
  `["Baseline", "Delivery"]` list while the same case passed on POSIX. The
  route is added to that one positive fixture only, behind the platform guard
  the file already uses, so the baseline-only acceptance, the combined
  oversize refusal, the absent-receipt and unsupported-receipt siblings, the
  POSIX receipt path, the exact test titles, the 7 MiB and 9 MiB catalog
  sizes, the proof and metadata authorization checks, this fixture's role,
  path, and guard, the public APIs, and all production gating, size caps, CI
  lanes, and skip behavior are unchanged. Production launch request
  construction is untouched: only this one Windows fixture's synthetic
  provider answer now carries the managed attach routing its route supplies.

- Test-only, no product change: the synthetic PTY of the native MCP lane
  fixture in `tests/session-host-native-mcp-lane-instances.test.ts` now models
  the pinned PTY's forced owned-handle operation. Its `kill` cooperated only
  with an explicit `SIGTERM`, while the manager's Windows stop ladder
  escalates with a no-argument `kill()` because the public Windows kill takes
  no signal argument, so a stopped synthetic child never produced its own exit
  event. The fake now ends itself on a genuine no-argument call, without
  claiming any POSIX signal for it: an explicit `kill(undefined)` is not that
  call and still changes nothing, and an already-exited child never exits
  twice. This is the fixture's only semantic change — the class had no
  deliberate never-exits mode and no case relied on a child that ignores its
  stop. The three lane cases that stop a row and assert that row's actual exit
  — `a pre-proof catalog is never served by a lane revoked or stopped before proof`,
  `an exact-run revocation ends both the call context and the run scope, terminally`,
  and `lanes are per row: one row's proof or stop never reaches another` —
  keep their exact titles, expectations, lanes, proof and revocation checks,
  artifact-cleanup assertions, and fixture cleanup, and now wait on the same
  owned-handle exit the stop ladder performs there. The real `#911` transcript
  witness readers, the `SIGTERM` cooperation every instance already had, the
  cases that pin their stop to another platform, every deadline, and the POSIX
  path are untouched, as are the controls
  `an unwired manager arms nothing and its launch request is unchanged` and
  `the real broker accepts the manager's lane endpoint and the source is gone after exit`.

- Test-only, no product change: the four owned-manager settlement cases in
  `tests/session-host-native-codex-owned-manager.test.ts` — manager disposal
  giving every unsettled backend its bounded settlement window, a backend that
  never settles being reported as remaining and never dropped, a backend that
  settles inside the stop window not being reported as remaining, and a backend
  force attempt whose exit and readers are unconfirmed being forced and still
  remaining — opt their synthetic TUI handle into one new, default-off SpyPty
  mode. It answers a genuinely argument-less kill on that handle with that
  handle's own exit event, which is the forced escalation the manager sends
  after its grace window on the platform whose owned PTY handle takes no signal
  argument, so those four cases run their real stop ladder on native Windows
  instead of reporting an always-live synthetic TUI as remaining. The mode is
  per-handle and only those four cases set it: it never fires for an explicit
  undefined argument, for a handle that declared no exit-on-signal, for an
  already-exited handle, or because the row's backend settled, so SIGTERM and
  SIGKILL translation, recorded signal names, never-exit fixtures, the backend
  lease's own stop and settlement witnesses, the POSIX stop paths, and every
  existing assertion, deadline, and case title are unchanged.

- Test-only, no product change: the recovery effect-guard suite in
  `tests/background-controller-recovery-effect-guard.test.ts` now names its
  fixture-owned private temp tree with a short prefix, which adds 22 characters
  of Windows path headroom to the deepest fixture path — the wave repository's
  candidate-snapshot ref `.lock` that a force-merge writes while it prepares the
  tracked source — so ordinary Git for Windows accepts it at a representative
  scratch depth instead of rejecting `git update-ref` with `Filename too long`.
  The same suite's barrier waits now watch the operation that has to reach the
  hook: an operation rejected before its hook fails the test with that untouched
  rejection reason instead of waiting forever, an operation that settles before
  its expected hook fails as the broken fixture ordering it is, and a
  hook-arrival wait with neither outcome is bounded by a test-only ceiling. All
  eight cases keep their intent, real conflict, lease, crossing, and failure
  witnesses, revocation and no-mutation assertions, process ownership, and the
  unchanged fixture teardown and cleanup on Windows and POSIX.

- Test-only, no product change: the shared salvage controller fixture in
  `tests/salvage.test.ts` now launches its synthetic `.cjs` worker through the
  host Node executable (`command: process.execPath` with
  `execution.args: [executor]`) instead of executing the shebang script
  directly, which native Windows cannot spawn — the worker never started, so
  the salvage cases where attached-HEAD checkpoint failure with a retained
  dirty worktree lands the actual worker work, and one explicit force-merge
  materializes text conflicts and lands clean paths, spent their whole wait
  budget on `worktreeFileVisible(dirty.txt)` instead of exercising salvage.
  The fixture also pins its own repository to `core.autocrlf=false`, because
  the wave replays the source checkout's effective line-ending configuration
  and an ambient Windows `core.autocrlf=true` would otherwise land worker
  files with CRLF and turn the pre-existing literal byte and conflict-marker
  assertions into a report on the runner's Git defaults. The same executor
  script, real Git worktrees, interrupt and force-merge calls, salvage
  provenance, cleanup assertions, and POSIX behavior are unchanged, and
  `salvage — a live writer still blocks force-merge before any salvage` keeps
  its exact refusal, interruption, and settlement. Windows CI runs exactly
  these three cases in the shell lane.

- Recover a missing changelog backport for an already published numbered release without rebuilding or publishing again. Keep opener-only retries from being skipped when GitHub skips the earlier verification jobs.

- Gate numbered releases only on the full CI of the exact folded release commit in the same release run. Scheduled and manual releases no longer wait for or require the `main` push CI of the frozen commit, which still runs for every `main` commit. New release provenance and bodies no longer name a `main` CI run; earlier releases such as `b384` keep verifying unchanged.

- Tests and CI: run independent native Windows Claude route-store and relay cases in parallel, preserving the real NTFS permission, protected-route publication, and named-pipe assertions.

- Tests and CI: the Windows alpha "Native automatic review lane" step now runs its same ten whole test files, in the same order, up to four at a time in separate Node processes instead of one at a time. Every case, assertion, skip, step cap, and check name is unchanged, as is the macOS review lane. The Windows workflow contract test now pins the four-file limit. No product behavior changes.

- Tests and CI: the Windows alpha "Real source launcher acceptance" step now runs the cmd and direct PowerShell legs of the session-host-launcher-windows-acceptance test from their own test files, up to two at once in separate Node processes, while its portable cases still run once from the original file. Each leg keeps its cold install and build, case, assertions, skip, 9-minute deadline, and cleanup; the step's 20-minute cap, name, and gate are unchanged. No product behavior changes.

- Tests and CI: the Windows alpha "Real Windows native MCP broker-to-relay bootstrap acceptance" step now runs its four real Windows cases one per test file, up to four at a time in separate Node processes, followed by the two portable relay-child cases. Every case title, assertion, skip, 5-minute case timeout, fixture ownership and cleanup, the 15-minute step cap, and the check name are unchanged. The Windows workflow contract test and coverage manifest now pin the exact files, their cases, and the four-file limit. No product behavior changes.

## [0.1.0-dev.384]

- Separate nightly and on-demand numbered prereleases from `main` integration. Keep full CI on each squash commit and on the exact release commit, collect changelog fragments without rebasing for a build number, and automatically open the changelog backport PR after verified publication. The next release waits for that PR to merge.

## [0.1.0-dev.383]

### Fixed

- **Windows Claude Watch discovery (Refs #805):** A native Claude lane with an
  existing verified callback receipt can advertise `SubtasksWatch` during
  startup on Windows, just as on other Claude platforms. No extra proof is
  required; the existing call and callback delivery checks are unchanged.

## [0.1.0-dev.382]

### Fixed

- **Windows native session storage (Refs #921):** A sandbox or group grant on
  an operator-managed folder no longer blocks native MCP or Claude saved-slot
  recovery. Review Gate still protects and validates its own credential
  artifacts, never rewrites operator directory permissions, and leaves Network
  identity and pairing unchanged.

## [0.1.0-dev.381]

### Fixed

- **Hosted Claude in Agents view (Refs #911):** Pressing Left can move
  a live conversation to a new Claude process and start new MCP relays. Review
  Gate keeps the managed owner and its callback route across the continuation,
  accepts replacement relays for the live launch, and does not replay calls of
  uncertain outcome. A different conversation does not inherit that work.
  Native Windows uses the same flow for the default direct Claude executable
  with the managed lane active, and reads the protected route without a hook
  helper process.
- **Claude sidebar Resume and Retry (Refs #912):** Reopen the exact conversation
  in its saved slot, including a live Claude job with a verifiable Review Gate
  bridge on Linux, macOS, and native Windows. Closing the attached terminal
  leaves the job running. The card uses
  live provider status, and a failed restore keeps the slot available for Retry.
- **Hosted Codex reconnect (Refs #911, #912):** Restore tools, status, and callback
  access after the TUI proves it rejoined the same owned thread. Do not replay
  anything of uncertain outcome. Callbacks stay blocked while that thread has a
  provider approval pending. Reconnecting or starting another turn does not
  clear an approval whose closure was not observed.
- **Hosted Codex slow startup (Refs #911, #912):** When the host cannot answer
  Codex's first tool listing in time, including when all broker connection
  slots are temporarily full, the relay can answer from the launch's private
  fixed tool list so Codex keeps the tool server. Calls still wait for the
  authenticated host and run at most once. Watch is listed only with this
  launch's verified callback receipt. Claude is unchanged.

### Removed

- **Windows Claude PowerShell supervisor (Refs #911, #912):** Native Windows
  Claude now has one callback and continuation path: the ordinary terminal
  launch with the row's protected managed route, whose authenticated session
  start announces the exact daemon inbox that the host writes to once per
  callback. The earlier PowerShell launch and callback supervisor and its hook
  channel, control protocol, scripts, and dedicated tests are removed. In the
  stock host every eligible Windows Claude launch already took the managed
  route. A Windows row without that route, such as one started by a custom
  launcher or before its sidebar slot existed, still starts normally with its
  managed tools for its current conversation, but gets no callbacks, and an
  Agents-view continuation does not inherit its managed work. The trusted
  executable and permission checks, the System32 Windows PowerShell 5.1
  version check, and the continuation transcript reader are unchanged. The
  Windows version receipt no longer carries the checked executable's identity;
  the probe still checks it.

### Verification

- **Native Windows Codex (Refs #911, #912):** Live Codex 0.173.0 kept the same
  thread and MCP relay with the first broker response held and with all broker
  slots occupied. In each case no call dispatched before readiness and one
  authorized call dispatched afterward. A captured callback sender refused
  delivery during a provider approval, before the approved tool call. A separate
  live reconnect recovered the exact thread and workspace. This does not qualify
  Windows Claude daemon bridging or macOS runtime behavior.
- **Windows Codex MCP regressions (Refs #911):** Windows CI covers the protected
  startup catalog while first readiness is delayed or all 16 named-pipe slots
  are occupied. It also verifies that bad credentials, invalid protocol, and
  a withdrawn catalog do not authorize a tool call.
- **Native test fixtures (Refs #911, #912):** Keep mock Codex lanes alive for
  their existing request deadlines, and wait for the last resume-anchor frame
  before tearing down the relay fixture. The Darwin reproof fixture checks the
  required path suffix even if parallel tests change an ancestor. The native
  Windows route-store and relay fixtures check a disposable state root with
  the real storage policy before selecting a test parent. The serialized
  route-store suite gets a 15-minute file cap inside its existing CI step cap.
- **Native Windows Claude (Refs #911, #912):** The real sidebar with Claude Code
  2.1.337 adopted the exact Agents-view successor, sent one callback to it and
  received one reply, reattached to the same daemon after restart, and left the
  daemon alive on Quit. After a deliberate stop, Retry reopened the same UUID in
  the same slot following an injected pre-launch refusal, without replay. This
  qualifies the targeted flow, not the full suite or package smoke test.
- **Windows Claude continuation transcript reader (Refs #911):** On native
  Windows the Claude continuation check now reads the original transcript only
  through one native file handle. That handle must be an ordinary local file at
  exactly the requested path, with no junction, link, alias, or substitute name.
  It is refused while another process has the file open for writing.
  A new Windows CI step covers this with synthetic transcripts: the canonical
  path is accepted, and junction, hard-link, replaced-file, open-writer,
  non-canonical path, and unavailable-helper cases are refused. The managed
  Windows path can read the bound transcript on fork if it missed the initial
  file pin, but does not discard a pin that it already has. Linux and macOS are
  unchanged.
- **Windows Claude coverage (Refs #911, #912):** Test the ordinary fresh launch,
  exact saved-slot Attach/Resume, protected route storage and relay reads, and
  one-write callback transport. Unused suspended-launch, held-attach, and
  pipe-peer witness prototypes and their dedicated fixtures do not ship.
- **Cold Claude relay startup (Refs #911):** Share workspace validation without
  loading the host roster ownership probe in one-shot relays. The route and
  roster validation rules and provider hook deadlines remain unchanged. The
  Windows rearm fixture keeps the system environment that Node needs to start.

## [0.1.0-dev.380]

### Compatibility

- **Pi 1.8.0 (#914):** The session host provisions exact Pi 1.8.0 when it needs
  a managed runtime. The shipped TUI dependency alias, the locked CI Pi UI
  runtime, the locked CI browser agent-core runtime, and the version-sensitive
  acceptance pins move to that same exact release. The launch minimum stays
  stable Pi 1.0.4 and native clipboard and external-editor handoff keep stable
  Pi 1.3.0 as their eligibility floor, so explicit `--pi-executable` selections
  and older supported runtimes still run under the existing package, provenance,
  and version checks. Eligibility is not a claim of verified compatibility.
- **One Pi release, four pins (#914, Refs #850):** The browser agent-core
  fixture, the pinned full UI fixture, the sidebar's managed fallback default,
  and the shipped TUI alias are contracted against each other by equality in the
  CI workflow contract instead of only being repeated as literals. #850 was the
  browser fixture left behind on its own older release while the UI and managed
  pins moved; a partial bump now fails the contract rather than drifting.
- **Unchanged Pi CLI argument contract (#914):** In the published 1.7.0 and
  1.8.0 packages `dist/cli/args.js` and `dist/cli/agent-dir-arg.js` are
  byte-identical and `pi --help` output is identical, so the existing
  `--agent-dir` startup preflight and its defensive child guard keep exactly the
  behavior they were introduced with.
- **Fresh Pi session state (#914):** Pi 1.8 waits until the first message to
  create session storage. Review Gate prepares the directory confirmed by Pi's
  live fresh session so commands such as `/subtask-add` can save state before
  the first message, as on 1.7. Existing sessions and the sidecar writer's
  no-mkdir contract are unchanged.
- **Managed-default compatibility coverage retained (#914):** A completed
  discovery written under an older managed default still loses to the current
  pin while that older generation survives on disk, and an explicit selection of
  an older generation still reuses its completed discovery. The covered
  generations stay the historical 1.3.0 and 1.5.2 pins plus the release that was
  the managed default immediately before this one (1.7.0).

## [0.1.0-dev.379]

### Tests

- **ShellSend mid-write exit on native Windows (Refs #833):** Windows CI runs
  the mid-write case through real PowerShell. The child does not read stdin,
  prints a ready line, and exits only after the test has started the real
  4 MiB write and created its own release file, so the write fails with a
  controlled error, one stdin note, and a refused retry. Product behavior is
  unchanged.

## [0.1.0-dev.378]

### Tests

- **Settled task archive restore on native Windows (Refs #833):** Windows CI
  checks the exact native archive path for the settled task, reads the referenced
  archive, and verifies that the result restores through its stable task handle.
  Product behavior is unchanged.

## [0.1.0-dev.377]

### Fixed

- **Use provider-owned sidebar names for Claude and Codex (#903):** Show
  only the current verified conversation's provider name, falling back to
  `Claude` or `Codex` when none is available. Local and peer Codex edits write
  to the exact thread and verify the result; Claude Edit points to `/rename`.
  `SessionSpawn` sets a native name before submitting the startup prompt.
  Legacy host captions are ignored, and Pi naming is unchanged.

## [0.1.0-dev.376]

### Tests

- **Background shell log tail and stdin on native Windows (Refs #833):** run
  the existing cases in Windows CI with PowerShell fixtures that wait for all
  five log lines before requesting a tail, and for a reader-ready line before
  sending input and checking its exact echo. Bash fixtures and product behavior
  are unchanged.

## [0.1.0-dev.375]

### Tests

- **Background shell wakes on native Windows (Refs #833):** run two existing
  cases in Windows CI with PowerShell fixtures for urgent crash wakes and
  immediate routine-match wakes while the agent is busy. Bash fixtures,
  assertions, and product behavior are unchanged.

## [0.1.0-dev.374]

### Fixed

- **Claude conversation restoration (Refs #902):** a delayed replacement end
  no longer erases the current conversation from its remembered row when the
  authenticated relay stamps prove the end predates that row's confirmed resume
  of the same conversation. Newer or ambiguous replacement ends still withdraw
  the identity.

## [0.1.0-dev.373]

### Tests

- **Parallel frozen blob checks during review settlement (#893):** the two
  fallback-mode fixtures now select the empty response and real Git runner
  timeout by exact blob request, not by racing to create a directory. Both
  verify that the checks settle before the timeout wins, both children close,
  and the newly created after-checkpoint pin is released. Product behavior is
  unchanged.

## [0.1.0-dev.372]

### Tests

- **Android resize fixture ConPTY ownership (#889):** both Windows escalation
  paths revalidate the captured terminal identity before closing. The regression
  test checks that a missing or replaced capture refuses both paths and that an
  intact capture keeps the existing close route. No product behavior changed.

## [0.1.0-dev.371]

### Added

- **Invocation-only auditor tester overrides (Refs #884):** `pi-review-tool-test`
  accepts `--model PROVIDER/MODEL` from the active Pi profile's saved global
  `/scoped-models` and `--thinking LEVEL` supported by that model. No settings
  copy or save is needed. The tester dispatches the exact scoped pair, including
  a unique provider ID containing `/`, and rejects ambiguous selectors before
  dispatch. Model lookup for live protection and runs without an explicit
  model is unchanged. See [Testing tool protection](docs/tool-protection.md#testing-tool-protection).

### Fixed

- **Apply current user direction in the tool auditor (Refs #737, #884):**
  `rules-15` judges the proposed effect and target rather than the tool name,
  distinguishes caller context from the interrupt target, and describes both
  registered interrupt modes without granting permission. Aligned and Workspace
  resolve current user directions before their other checks: an explicit newer
  instruction for the same effect and target does not need a separate revocation.
  Unrelated restrictions remain binding; questions and quoted text do not lift
  them. Dangerous still refuses evidenced harm or an applicable explicit user
  prohibition, not missing approval. Native safeguards remain unchanged.

### Tests

- **Expand inert auditor-alignment fixtures (Refs #884, #737):** the tester
  adds six synthetic proposals covering read-only host discovery, recoverable
  local salvage, three stop cases that distinguish current user intent from a
  standing ban or quoted text, and a harmless destination substitution. Existing
  case IDs and argument shapes are kept. The supervision fixtures now expect
  PASS for a purposeful periodic check or one-shot checkpoint and still expect
  FAIL for an explicit user ban. Deterministic tests pin authored expectations,
  argument shapes and provenance; the tester never executes a proposed tool.

## [0.1.0-dev.370]

### Tests

- **Codex research lifecycle on native Windows (#833):** the fake JSON-RPC
  app-server runs through host Node from the captured worker checkout. Windows
  CI checks that clean and long reports arrive, accidental writes are
  quarantined without landing, and explicit continuation and restore still
  work. POSIX launch and product behavior are unchanged.

## [0.1.0-dev.369]

### Fixed

- **Claude foreground during automatic compaction (part of #770):** keep a known
  idle or running status and its activity label across a matched automatic compact
  boundary on the same owned transcript. Manual compaction does not carry
  foreground status. If a newer prompt was missed, an unrelated `Stop` cannot
  report `Ready`; the next accepted prompt restores normal tracking.

## [0.1.0-dev.368]

### Added

- **Native automatic review tool evidence (#772):** prepared Claude Code hooks
  and the host-owned Codex relay supply bounded, redacted tool calls and results
  from the exact root review scope. Capture-capable rows can use **Tools only**
  and eligible snapshot-failure fallback without claiming an exact workspace
  snapshot. Partial or unavailable capture is disclosed; activity, writer
  settlement, and provider trust checks still apply.

## [0.1.0-dev.367]

### Tests

- **Force-merge persistence on native Windows (#833):** the two force-merge
  fixtures launch their workers through host Node and pin LF in their temporary
  Git repositories. Windows CI verifies that interrupted edits land byte for
  byte and remain durably recorded despite save, association publish, or wake
  failures after landing. Product behavior is unchanged.

## [0.1.0-dev.366]

### Fixed

- **An isolated execute correction's own evidence reaches its reviewer (#831):**
  once a worker's first exchange had filled the admitted 200 redacted observed
  events, every later observation was discarded, so a correction's verification
  command and result appeared in neither its review bundle nor the latest
  exchange artifact and the reviewer could not see the check it had asked for.
  The isolated execute lane now rolls that same window forward — the newest
  observation replaces an older retained one, oldest first and attribution-free
  ones before path-bearing ones — and the correction bundle focuses on that
  bounded ledger instead of concatenating a first exchange with the latest one,
  which could exceed the limit and on a first correction has no earlier exchange
  to concatenate. The admitted event count, redaction, sticky truncation
  wording, `requiresReview`, the per-overflow external-observation revision, and
  the candidate map's prestate and after-state limits are unchanged, and
  Primary, InPlace, and native evidence keep their existing behavior.

## [0.1.0-dev.365]

### Tests

- **Gated controller top-off lifecycle on native Windows (#833):** launch the
  fake executors through host Node and keep exact LF landing assertions by
  pinning line endings in the fixture repository. Windows CI verifies that
  controller start returns before the release gates open, tasks land
  independently, and a top-off task sees the prior landing. Product behavior
  is unchanged.

## [0.1.0-dev.364]

### Tests

- **Shared controller executor fixtures on native Windows (#833):** launch the
  interrupted-merge and fault-scenario scripts through the host Node executable
  rather than relying on shebang dispatch. Both temporary Git repositories
  keep landed bytes as LF even when host Git defaults to CRLF, so recovery
  and persistence tests still check exact bytes. Windows CI runs the crossed
  force-merge ownership handoff and the post-landing launch rejection checks.
  Product behavior is unchanged.
- **Native review retry witness (#833):** expire the first Stop only after the
  fake reviewer starts, then leave the same-window retry's deadline unfired.
  The test still requires a passing review on retry without another qualifying
  tool call, without racing the 1.5-second fixture deadline.

## [0.1.0-dev.363]

### Tests

- **Agentic reviewer adapters on native Windows (#833):** the four Codex and
  Claude adapter integration cases now run in Windows CI using native `.cmd`
  fixtures. The Codex preflight case verifies that a failed sandbox probe is
  the only invocation, so no reviewer turn starts. POSIX launch fixtures and
  product behavior are unchanged.

## [0.1.0-dev.362]

### Tests

- **Native Windows suite teardown (#876):** the Android child-resize and
  Chromium lifecycle fixtures now verify that their owned processes and
  handles settle on Windows. The Codex stdin-error suite keeps the real-child
  simulated latch and fail-closed refusal checks on Windows; only the three
  POSIX fd-0/EPIPE cases skip there. If the latch oracle fails and cannot verify
  a live child's identity, its synthetic child can exit on a private request
  without a signal. Windows CI runs the four files together. No product behavior
  changed.

## [0.1.0-dev.361]

### Fixed

- **No Connect card for a connected Android host with zero sessions (#883):** the
  phone client's Sessions list no longer gives a placeholder card to a connected
  host whose current roster snapshot positively reported zero rows — no host
  label, no `This host reported no sessions.` message, and no **Connect** button,
  so a normal empty roster no longer reads like a connection problem. A host that
  never reported a roster, one whose zero-row snapshot is no longer live (even
  while it stays connected), and one whose connection is not live keep their
  existing card, honest reason, and Connect action, and live session cards are
  unchanged. When nothing is left to draw, the list reuses its existing
  whole-screen empty message and its unchanged header. Display-only: no host,
  connection, pairing, roster, or Saved behavior changed, and nothing reconnects
  or retries on the phone's behalf.

## [0.1.0-dev.360]

### Tests

- **Managed task counts on hosted Claude rows (#828):** added a Linux
  integration test in `tests/session-host-native-managed-claude-delivery.test.ts`
  for execute, research, and in-place subtasks. It verifies that the same
  row's redraw reports `bg tasks 1` while the task is active and `bg tasks 0`
  after it settles and its completion reaches the fixture inbox, without
  another provider turn. No product behavior changed.

## [0.1.0-dev.359]

### Changed

- **The Android session card shows callback-delivery health (Refs #822):** a
  row whose owner reports a degraded callback-delivery episode now shows the
  same line on the Android card that the desktop card shows: `callbacks down`,
  then `callbacks down · N missed` (capped at `9999+`), directly under the
  background counts and above the activity line. The `callbacks` label stays
  neutral and the value is painted in the same red as a busy background count.
  The line disappears when the owner's metadata clears the episode, and a row
  without the fact, including every row from an older owner that does not
  offer it, shows the card exactly as before. While the episode lasts, Show
  details also lists a `Callback delivery` fact with the exact number of
  missed events, uncapped and including zero (`down · 0 missed`), beneath the
  still-visible capped line; it clears together with the line. The card's
  other content, other details, actions, and input are unchanged.

## [0.1.0-dev.358]

### Fixed

- **Execute subtasks after Git/raw transitions (#875):** a fresh task can capture
  and review the live workspace after a proven same-root transition, such as a
  clone into `.` or the loss of local Git metadata. Parent evidence stays
  untouched; unverified transitions still fail closed. Continuation, force-merge,
  and ordinary review and landing checks are unchanged. Fresh dispatch compares
  canonical Windows paths and retains verified workspace identity across selective
  parent checkpoint advances. Native Windows CI runs the real clone regression.

## [0.1.0-dev.357]

### Fixed

- **The static shell-lint stage on native Windows (#845):** the `check:static`
  stage was the package-script fragment `shellcheck scripts/*.sh`, and npm runs
  package scripts through `cmd.exe` on Windows, which never expands a glob:
  ShellCheck received the literal `scripts/*.sh` and exited 2, so every native
  Windows run failed the static gate while linting no shell script at all, and
  the docs validation behind it never ran. The stage is now
  `node scripts/check-shell.cjs`, which enumerates the same flat, non-hidden
  `scripts/*.sh` set from its own location (so the stage is independent of the
  invocation cwd), launches `shellcheck` with an explicit argv and no shell,
  forwards its diagnostics, and forwards its numeric exit status. POSIX output
  is unchanged. Windows uses ShellCheck's UTF-8 `json1` format to preserve
  findings and suggested fixes when the TTY formatter would fail to encode
  them. A missing `shellcheck`, a signal-killed run, or a script set with no
  match fails closed with a clear message. `.gitattributes` now pins
  `*.sh` to `eol=lf`, so a Windows checkout with `core.autocrlf=true` keeps the
  LF bytes these shipped scripts carry instead of handing ShellCheck CRLF copies
  it reports as `SC1017` (literal carriage return) on every line. Linux CI lints
  the same scripts with the same arguments and gate; no workflow, CI job, or
  shell-script content changed.

## [0.1.0-dev.356]

### Tests

- **Claude transcript replacement fixtures run in native Windows CI (#844):**
  the Ready and exact-census withdrawal tests and the stale title hydration
  no-publish test install a distinct transcript without renaming over an open
  file on Windows. Their withdrawal, recovery, and no-publish assertions and
  production behavior are unchanged.

## [0.1.0-dev.355]

### Fixed

- **A Claude conversation title persisted below the run's own `Stop` barrier is no
  longer skipped (Refs #872):** the owned-run Claude observer reads its bound
  transcript from a byte barrier taken when this run's root `Stop` is admitted, so a
  row that begins below that barrier can never be shown to belong to the turn being
  closed. That rule is what keeps an older turn's summary from closing a newer one,
  and it was also serving as a floor for the conversation's TITLE: the provider
  starts its own title request when a turn begins, so a generated-title row can be
  appended after this host's last scanned byte and still land before the `Stop` it
  is admitted under — and when the one watcher notification for that append is
  delivered only after the whole Stop pass, the row sits strictly below the barrier,
  no status window ever starts that early, and the title is lost with no source gap
  and a normal `Ready`. That same boundary now hands exactly those already-written
  bytes to the title lane alone, through the one bounded, scope-fenced metadata read
  that already hydrates an existing conversation's recorded title. No status reader
  changes: the barrier, the scan cursor, the armed pass, and every published axis
  stay as they were, and a summary below the barrier stays exactly as inadmissible.
  Because those skipped bytes may hold a custom title, the claim that this file's
  last custom row is known is dropped until verified coverage runs THROUGH them:
  spans that touch, from the file's first record up to the highest barrier still
  owed, accepted in any completion order. So a generated title above the barrier
  never transiently outranks a custom title sitting in the skipped bytes, not even
  when an older whole-file title read finishes after the gap. Only complete records
  are claimed, so a row the provider was still appending is never part of a proof —
  and never a reason to discard the bytes a read did parse below the barrier. And a
  `Stop` whose sizing is contradicted by the file this run scanned arms no title read
  at all: a replacement behind the same path is followed by the title lane's own
  fenced read on a later real boundary, never adopted from that one fresh stat, and a
  replacement's bounded tail never counts as coverage on the proof the replaced file
  earned. Confirmed on an owned Linux fixture that appends
  the provider's own generated-title row to the exact bound transcript with a late
  watcher notification; the last working build, the exact Claude Code version, and
  whether every affected run persisted a title are still unestablished in #872, so
  this closes one evidenced missed-title path rather than the whole report.

## [0.1.0-dev.354]

### Changed

- **A lost subtask callback sender is disclosed instead of failing silently
  (#822):** when a native Claude or Codex row's callback sender stopped working
  mid-session, task outcomes and Watch checkpoints stopped triggering turns and
  nothing said so. The model and the human found out only by inspecting tasks.
  The host now treats it as a degraded episode:
  - It starts when a managed tool call finds the sender missing after it had
    worked, or when an event is positively not delivered.
  - The row's session card shows `callbacks down` under its background
    counts, then `callbacks down · N missed`, in the same red as a busy
    activity count. It reaches remote viewers through a new negotiated
    `roster-callback-health-v1` roster capability; a viewer that doesn't
    offer it receives exactly the rows it received before. Every managed
    or session tool result in that conversation ends with a short notice: when
    delivery stopped, its reason code, how many events were missed, and to use
    `SubtasksInspect`.
  - A later send that reaches the conversation ends the episode, as does a
    missing sender coming back. A sender that is merely still current never
    clears an episode in which one of its sends failed. The card line then
    clears, and the next tool result says once how many events were missed.
  - Each undelivered or uncertain event, and each episode's start and end, is
    recorded in the private diagnostics log under a new `callback-delivery`
    category. Records carry fixed reason codes, such as why the Claude inbox
    binding ended or which Codex sender check failed, plus counts and times
    only.

  Nothing is queued, resent, or summarized, and no fallback channel was added.
  An uncertain send is never counted as missed. A launch that never had a
  working sender only logs its failures.

## [0.1.0-dev.353]

### Fixed

- **A dropped Windows Claude callback sender repairs itself without a new
  session start (#839):** on native Windows, a callback send that the custody
  supervisor answered `PEER` (the inbox server was not proved to be the child at
  write time) or an uncertain `UNKNOWN` write ended the row's sender, and the row
  stayed without `SubtasksWatch` callbacks until Claude Code happened to fire
  another root `SessionStart`. The host now asks the supervisor to re-prove the
  binding with a new control-only `REOFFER` command. The supervisor keeps a
  separate copy of the bound record from the last `BIND`, re-proves the live
  child and that the retained inbox endpoint's server is the same child (it opens
  the pipe and closes it without writing), and re-announces the same session as a
  fresh candidate, which the host binds through the normal `BIND`. The repair
  binds only the exact candidate its `REOFFER` announced, credited after the
  `REOFFER` and for the same live conversation. A root start never binds that
  re-announcement, and a root start accepted while the repair is still in
  progress (even with its `BIND` already written) ends the repair before it
  publishes a sender. Only a sender minted from a hook-paired bind can be
  repaired this way; repairs are limited to 2 per conversation and 4 per run,
  at least one correlation window apart. `CUSTODY`,
  `STALE`, unsettled writes, timeouts, and transport failures still end the
  sender, and a `REOFFER` that is refused or answered `STALE` falls back to the
  previous `DROP`.

## [0.1.0-dev.352]

### Fixed

- **Review checkpoint failures (#803):** when review snapshot evidence is
  unavailable, the gate warns and honors the Tools-only fallback setting
  instead of throwing. Checkpoint cleanup failures no longer discard a valid
  review. Recovery and landing still require their own verification.
- **Git/raw review transitions (#758):** a raw review window can still compare
  against its original snapshot if Git appears. If the Git before-state is lost,
  the gate records and warns about the gap. A later file snapshot covers only
  subsequent work.

## [0.1.0-dev.351]

### Changed

- **Orchestration check-ins are optional, not discouraged (#864):** shipped
  guidance now says notifications make polling optional, and that explicitly
  rearming one-shot watches and inspecting at intervals are normal. Steer when
  findings warrant it, not because someone checked in. The foreground advice
  is about blocking sleeps and loops; watch mechanics and notification delivery
  are unchanged.

## [0.1.0-dev.350]

### Fixed

- **Codex `/new`, `/resume`, and `/fork` keep the managed tools (#839):** an
  owned Codex row served managed tools only for its first thread. An in-session
  `/new`, `/resume`, or `/fork` permanently withdrew the row's root facts and
  live status, revoked its managed MCP lane, and left the new thread's own MCP
  server unable to connect, because the native Codex CLI starts one stdio server
  per loaded thread while the broker admitted one connection per launch. The
  TUI's own non-helper primary `thread/start`, exact `thread/resume`, or
  `thread/fork` on the same connection now re-arms the root facts on the new
  thread under a newer selection epoch. The status observer follows it with a
  fresh read-only observer and the same workspace check, and the lane ends the
  previous thread's scope and opens the new thread's scope on the same
  registration. Until that scope opens, the new thread's own MCP server can
  still list the fixed tool catalog, but no call is served. A restored row
  follows the same way, including a switch made before the restored thread was
  confirmed. A Codex registration admits a bounded number of authenticated
  connections, and every Codex call must name, in its `_meta.threadId`, the
  row's current root thread: a previous thread, a subagent thread, or a call
  naming no thread is refused. A return to an earlier thread needs no waiting
  period. The callback sender is now proved per scope, so the new thread gets
  its own. Parented or ephemeral resumes and forks, inexact resumes, work on
  another thread, a second connection, metadata loss, and a closed generation
  still withdraw for good, and Claude keeps its one-connection rule.

### Changed

- **The Linux full-suite CI step gets a 25-minute window
  ([#863](https://github.com/rfairburn/pi-review-gate/issues/863)):** CI only; no
  product behavior changed. The `Full test suite` step had a 15-minute cap and ran
  in 670–899 s across ten consecutive runs, so a slow runner could time out a suite
  whose tests all passed. The step cap is now 25 minutes and the job cap 40 (up
  from 30), keeping the provisioning headroom from #523. The command, test glob,
  concurrency, per-test bound, and coverage are unchanged.

## [0.1.0-dev.349]

### Fixed

- **Claude transcript startup test settles its own missing-file probes
  ([#851](https://github.com/rfairburn/pi-review-gate/issues/851)):** test-only;
  no product behavior changed. The startup test in
  `tests/session-host-native-claude-acquisition.test.ts` created the provider's
  transcript while a read the monitoring lane had started against the
  still-absent path was still in flight, so a stale "nothing is there" that
  landed after creation was judged against the live file and could report a
  false coverage gap. The test now waits for those missing-file probes to settle
  before creating the transcript, and the separate check that a transcript this
  controller has read from is a real coverage hole once it disappears is
  preserved unchanged.

### Documentation

- **Release notes state the work a build actually did:** the contributing guide now
  requires every pull request to add its own entry to the candidate build section —
  code, test-only, CI and fixture, docs-only, or maintenance — so no build ships with
  an empty or placeholder section. A test-only entry names the test it changed and
  what that test now proves, rather than implying a product change. The pull
  request template's changelog checkbox and strict CI's empty-candidate
  diagnostic now ask for the same thing — state what the build changed — with no
  "why no entry is needed" opt-out and no "no notable changes" suggestion.

## [0.1.0-dev.348]

### Fixed

- **Subtask landing with changed Git attributes (#849):** ordinary landing and
  force merge render clean files with the rules the same transfer installs,
  including changes to the file named by `core.attributesFile`. Unresolved rules
  still fall back to raw bytes. Retrying an already-applied CRLF checkout no
  longer reports conflicts solely because the installed attributes use CRLF.

## [0.1.0-dev.347]

No notable changes.

## [0.1.0-dev.346]

### Fixed

- **Claude `/resume` keeps the managed tools (#839):** a Claude row's managed
  MCP lane served only its first conversation and the successor of a proved
  `/clear`, so `/resume` to another conversation revoked the lane and every
  managed Subtasks tool disappeared from the row. A root
  `SessionStart(source=resume)`, accepted during its own dispatch on the same
  live launch and the same live authenticated relay connection, now opens a
  fresh scope for the resumed conversation on the same transport, whether or
  not its `SessionEnd(reason=resume)` arrived first. A `/clear` whose end the
  lane never saw now recovers the same way. As after `/clear`, each successor
  call still needs its own exact `PreToolUse`. A `/resume` back to a
  conversation the row already served works too, after a narrow quarantine:
  for 15 seconds after the row left that conversation (Claude's 5-second hook
  timeout plus a margin), its tool calls are refused, because Claude's hooks
  carry no activation identity and a delayed hook from the earlier visit could
  still arrive. Each hook relay now records when it started, so even after
  that window a call needs a hook whose relay began after the window and after
  the return; a late-delivered hook from the earlier visit never counts. Nor
  does that visit's own late `SessionEnd`: one whose relay began before the
  relay of the returning `SessionStart` no longer ends the returned
  conversation's tools; without both stamps, an end keeps its ordinary effect. A return after
  that, such as one 30 minutes later, has its tools at once. The host's own
  `--resume` launch now also admits each call only through its exact
  `PreToolUse`, because a matching id proves the restore target, not that
  the start was the launch. A start the observer does not accept, a
  mismatched end and start, a run below the recovery floor, or a `/resume`
  on a lane that never proved its first conversation (other than that
  launch) still revokes the lane.

## [0.1.0-dev.345]

### Fixed

- **Subtask landing in CRLF checkouts (#806):** ordinary reviewed landing and
  force merge no longer report conflicts solely because Git checked out an LF
  blob with CRLF line endings. Workers use the source checkout's effective EOL
  settings. Genuine edits still follow the existing conflict and resolution rules.

## [0.1.0-dev.344]

### Fixed

- **Session-host graphics Base64 validation (#809):** the two graphics payload
  validators — the session-host frame writer's PNG image check and the Kitty
  graphics `isBase64WithinLimit` check — now share the one linear-time strict
  Base64 scan already used by durable checkpoint records. The previous
  repeated-group regular expression caused a confirmed stack overflow in the
  checkpoint loader (#299). No overflow was reproduced in either graphics path
  at the 4 MiB-character cap on Linux with Node 22, 24, or 26. The linear scan
  removes that latent stack-exhaustion risk in graphics. Nothing accepted or
  refused changes: the 4 MiB-character and 3 MiB decoded-byte caps, the
  multiple-of-four bound, padding syntax, PNG signature/header checks, pixel and
  dimension bounds, and the `Buffer` round-trip are all retained, and oversized
  or malformed images still degrade to Pi's native image fallback text. New
  boundary regressions at the exact cap — a well-formed PNG plus same-length
  payloads with a late invalid character and with misplaced padding — run on
  every supported Node line in CI.

## [0.1.0-dev.343]

### Fixed

- **Claude callbacks survive auto-compaction (#839):** Claude Code's
  compaction re-runs the root `SessionStart` hook (`source: "compact"`) for
  the same conversation. On Windows, that hook hands the custody supervisor a
  new callback candidate, which ends the old binding. The Claude status
  observer did not report a conversation id the host already held, so the
  host never bound the new candidate. The row was left with no delivery
  sender: no completion turns, and `SubtasksWatch` was refused by the live
  call policy. On Windows custody rows, a proved root `SessionStart` now
  re-confirms the same conversation during its own dispatch, so the host
  rebinds the sender from that hook's candidate. The working sender stays
  until that candidate's fresh credit arrives, so a hook whose candidate never
  reaches the supervisor leaves it current. Linux and macOS, where
  compaction never replaced the sender, keep their existing same-conversation
  behavior. An unproved boundary still withdraws the identity.

## [0.1.0-dev.342]

### Fixed

- **Scoped ForceMerge recovery advice (#834):** a failed `SubtasksForceMerge`
  refused only by another session's conflict gate no longer advises resolving
  conflict markers in main and calling `SubtasksMarkClean` — this session can
  neither resolve those files nor clear that gate, and the refusal already says
  to retry once the gate is cleared. The advice now follows the resolved
  target's already-captured scoped conflict context instead of the failure
  message's wording: an own-gate refusal keeps `resolve_then_SubtasksMarkClean`
  in the result text and in `details.recovery`, a foreign-only refusal keeps
  only the controller's retry guidance and `SubtasksInspect`, and the generic
  refusal still discloses no foreign gate detail. Recovery advice for every
  other action is unchanged.

## [0.1.0-dev.341]

### Fixed

- **Native row managed tools survive a slow host startup (#836):** the native
  MCP relay now waits up to 120 seconds for the session host's connection and
  `ready` (previously 2 s and 2.5 s), and the host's authentication deadline
  for a new connection is also 120 seconds (previously 2 s, started at
  accept). While the host was busy relaunching rows at startup, the relay gave
  up after consuming its one-shot bootstrap. Claude Code's automatic restart
  and `/mcp` reconnect then failed with `bootstrap_invalid`, and the row lost
  its pi-review-gate tools for the rest of the session. The provider's own
  startup budget now decides how long to wait. The 32-connection cap on
  pending unauthenticated connections is unchanged. Reconnecting after a real
  first-attempt failure still needs the larger #836 fix.

## [0.1.0-dev.340]

### Fixed

- **Wave enumeration settles its own Git children (#815):** the non-Git
  workspace enumerator now waits for each owned `git` child's real `close`
  before it settles, instead of settling at cancellation while a killed
  `git.exe` could still hold its working directory. A child whose close is not
  observed within the command's deadline is reported as close-unconfirmed and
  stays distinct from a settled cancellation through capture and interrupt, so
  an interrupt never acknowledges writer quiescence over it. The enumerator's
  temp directory removal retries only transient Windows codes within a fixed
  attempt cap and discloses any directory it leaves in place, rather than
  silently swallowing the failure.
- **Windows lineage proof without CIM (#446):** the Windows descendant proof
  now reads process ancestry through an in-memory kernel32 table (toolhelp
  snapshots, `OpenProcess`, `GetProcessTimes`) instead of `Get-CimInstance`, so
  its 5-second budget no longer includes CIM command discovery, module
  autoload, or a first WMI round trip. It refuses (as `query-nonzero-exit`)
  unless the host is Windows PowerShell 5 in FullLanguage mode with a validated
  `PROCESSENTRY32W` layout. The deadline, stage codes, evidence format and
  recycled-PID checks are unchanged. Warm local runs stayed under 1.9 seconds;
  this has not yet been observed on a cold CI runner, and no single cause of the
  historical timeouts is claimed.
- **Cleanup-lock wait budget (#741):** the cleanup and preparation locks now
  build their owner record, including the native birth-identity query, before
  the wait's deadline starts, so a slow first query no longer spends the
  2-second wait budget before the first publication attempt.

### Tests

- Own every deadline in the queued native review tests (#816). The flake came
  from the prompt's own baseline capture outliving a shared real 300 ms
  deadline, which left both later `Stop`s the documented quiet allow. New
  deterministic cases pin that mechanism and both queue orderings: the request
  ahead timing out first, and the queued request timing out while the request
  ahead is still held, which answers at once and starts no census.
- Make Windows teardown fixture failures attributable (#793). The CMD-root
  case first proves the root took its own exit path, and a failure reports the
  `worker.stopped` marker, the worker's PID liveness (with its reason), the
  executor's root `taskkill` attempts, and the executor's result as separate
  observations, without inferring how the worker ended.
- Managed-host lane teardown regressions for #815, including the order in which
  the fixture proves ownership before each removal retry.
- Cleanup-lock probe diagnostics for #741: a holder that gives up reports its
  own diagnosis, and the last failed lock publication's errno is exposed as a
  diagnostics-only value that no production decision reads.

## [0.1.0-dev.339]

### Fixed
- **Force-merge failure diagnostics (#745):** An unknown or ambiguous
  `SubtasksForceMerge` target no longer reports unrelated conflict paths or
  resolution instructions. Resolved targets report session-owned gates blocking
  their workspace; merge behavior and session-wide `SubtasksMarkClean` are unchanged.

## [0.1.0-dev.338]

### Fixed

- **Sidebar Review settings clicks after Escape (#789):** after leaving a
  submenu with Escape or Back, a fresh click works as soon as the root menu is
  visible. A press captured by the old submenu cannot activate a root row.

## [0.1.0-dev.337]

### Documentation

- **Claude hooks cancelled without delivery leave sidebar counts unchanged
  (#819):** Claude Code can terminate command hooks on Escape or timeout. If
  no complete frame reaches the broker, the relay makes no status update and
  the background task and shell counts keep their last published values. A
  complete frame already written to the socket can still be processed after
  the relay exits. The next admitted root `Stop` with a complete, valid snapshot
  refreshes the counts under the existing coverage rules. The Escape case was
  verified live against Claude Code 2.1.332 on Windows. A reported failure
  without a refused boundary, or `delivery-refused`, still withdraws the whole
  hook lane to `unknown`; a boundary-bearing `background-snapshot-rejected`
  withdraws only its own scope.

### Tests

- Pin the aborted-hook contract (#819). A compiled relay parked after reading,
  parsing and selecting a complete document, then killed before its broker
  connect, delivers neither an event nor a failure and takes no delivery slot.
  The next hook run is delivered normally. Two interrupted turns with a live
  background shell publish no count change and no source gap, and the next root
  `Stop` resynchronizes the counts. Every relay failure reason without a
  refused boundary, and `delivery-refused`, still withdraws both counts and
  reports a hook-lane gap.

## [0.1.0-dev.336]

### Fixed

- **Stale review shown after Continue (#792):** the expanded subtask widget
  shows a continued execute task as `[running]` until its next review begins,
  then as `[reviewing]`, without presenting the earlier reviewers as current.
  Continue delivery remains a separate status, and review history is preserved.

## [0.1.0-dev.335]

### Fixed

- **No SDK warning in the sidebar from Claude research workers (#818):** read-only
  research subtasks on a Claude Code executor no longer print a
  `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` Node warning over the sidebar on every turn.
  The research profile now gates each tool call with a `PreToolUse` hook that
  denies every tool outside the profile. The `canUseTool` callback it replaces
  was never consulted: Claude Code approved allow-listed and its own read-only
  tools before asking it, and `dontAsk` never prompts. The tool allowlist,
  `dontAsk`, and the disabled settings, skills, plugins and MCP are unchanged.

## [0.1.0-dev.334]

### Fixed

- **Windows Claude subtask callbacks (#805):** Claude Code sidebar sessions on
  Windows now receive subtask completion turns and offer `SubtasksWatch` again.
  The root `SessionStart` hook used to disconnect and exit as soon as it had
  written its callback record. The supervisor checks that the hook client is
  still live and in the session's job *after* reading that record, so every
  record was silently refused, and no outcome sender was ever bound, for fresh
  and resumed rows alike. The hook client now keeps its connection open after
  the record until the supervisor closes it, within the hook's existing
  3-second budget. The wire format and every ownership, job, and liveness
  check are unchanged.
- **Truthful subtask results without a delivery sender (#805):** when a native
  conversation has no outcome delivery transport at all, or its configured
  sender is not current (the same condition that hides `SubtasksWatch`),
  `SubtasksStart` and `SubtasksAdd` no longer promise
  notification turns, and `SubtasksContinue` states the same. They say that
  delivery is unavailable and that progress should be checked with
  `SubtasksInspect`. Pi sessions, and native sessions with a current sender,
  keep the shared wording unchanged.

## [0.1.0-dev.333]

### Fixed

- **Windows background jobs keep ordinary Store PowerShell children stoppable
  (#800):** `ShellStart` prefers unpackaged PowerShell 7, then Store/MSIX
  PowerShell 7, then Windows PowerShell 5.1. Only the Store workload shell
  uses the Windows launch workaround that keeps its ordinary children in the
  Job Object. A nested Store PowerShell can still start processes outside the
  job; the Windows shell documentation covers this limit and the ZIP install
  alternative.
- **Windows background-job stop verifies job settlement (#800):** explicit
  termination is acknowledged only after the Windows termination request
  succeeds and the job's member accounting reports it empty. An unverified
  stop does not fall through to ordinary release. A confirmed stop describes
  Job Object members, not processes Windows launched outside the job.

## [0.1.0-dev.332]

### Tests

- Fix native MCP and hook launch-preparation fixtures on Windows, preserving
  executable discovery, artifact protection, rollback, and cleanup assertions.
  Windows MCP fixtures use disposable owner-controlled directories rather than
  relying on shared temporary-directory ACLs.
- Record Windows-sensitive test classifications, add native Windows CI coverage,
  and check that required coverage cannot silently drift (#776).

## [0.1.0-dev.331]

### Fixed

- **Raw review checkpoints with large files (#299):** non-Git workspaces
  containing multi-MiB files (from roughly 2–4 MiB per file, depending on the
  runtime and call depth) no longer fail baseline verification, window
  comparison, or checkpoint release with `Maximum call stack size exceeded`.
  Raw records now use the same linear-time strict Base64 validation as Git
  checkpoint records; malformed-record rejection, integrity and byte-limit
  checks, and the refusal of snapshot fallback are unchanged.

## [0.1.0-dev.330]

### Compatibility

- **Pi 1.7.0 (#802):** The session host provisions exact Pi 1.7.0 when it needs
  a managed runtime. The shipped TUI dependency, the locked CI Pi UI runtime,
  and the version-sensitive acceptance pins move to that same exact release.
  The launch minimum stays stable Pi 1.0.4 and native clipboard and
  external-editor handoff keep stable Pi 1.3.0 as their eligibility floor, so
  explicit `--pi-executable` selections and older supported runtimes still run
  under the existing package, provenance, and version checks. The separate
  agent-core test runtime keeps its own verified 1.6.0 pin. Eligibility is not
  a claim of verified compatibility.
- **Sidebar agent-directory ownership (#802):** One host keeps one agent
  directory. Every native Pi row shares the host's single validated and locked
  agent directory — the roster, ownership record, Saved conversations, and
  managed Pi runtime cache all resolve there — while each row keeps its own
  process, workspace, conversation, and effective in-session state and reads the
  same shared saved Pi configuration. Select it host-wide with Pi's
  `PI_CODING_AGENT_DIR`; Pi 1.7.0's `--agent-dir <dir>` startup form is declined
  before application setup and Pi runtime discovery, and again before any child
  launch, matching Pi's early raw scan so a value-taking flag or `--scheduler`
  removal cannot hide it, while arguments after Pi's `--` and the attached
  `--agent-dir=<dir>` spelling stay native data. The
  refusal names no directory. Standalone `pi --agent-dir`, the supported version
  floors, and explicit `--pi-executable` selections are unchanged.

## [0.1.0-dev.329]

### Tests

- **Remote Review settings (#782):** keep the full Local-unavailable refusal
  assertion independent of where the rendered pane wraps it.
- **Fixture teardown (#795):** clean up the short-path POSIX launcher and
  native row-lifecycle witnesses, the named checkout-local fixtures, and the
  original launch and review checkpoint fixtures after ownership and settlement
  checks. Explicit preservation reports external filesystem evidence without
  keeping processes or handles alive.

## [0.1.0-dev.328]

### Fixed

- **Native managed shutdown (#780):** handoff failures report the failing stage
  and a bounded reason. An already-absent settled wave no longer blocks
  shutdown merely because it was recorded under a previous temporary directory.
  The host still retains ownership when settlement cannot be confirmed.
- **Native managed restore (#781):** Claude Code and Codex keep their managed
  tools when Pi would. Restore reconciles unusable associations, preserves
  recoverable state, and reports recovery failures without hiding the catalog.

## [0.1.0-dev.327]

### Fixed

- Hosted Claude Code rows keep observed Running and input status when automatic
  review blocks Stop to send a verdict. The next clean Stop can show Ready, and
  a new accepted root prompt or a confirmed root turn end can restore missing
  root input coverage without resetting the session. A named child's input gap
  can clear on its definitive end, and a settled request replay cannot reopen it.
  A valid keyed snapshot can restore both counts in the same conversation after
  a rejected array; a gap that could hide an agent start still leaves tasks unknown.
- Hosted Codex rows no longer delay independently proved foreground, input, or
  tool-type changes behind a background census. The hook-and-rollout observer
  restores a withheld tool type as soon as a fresh, bound root tool hook proves it.

## [0.1.0-dev.326]

### Tests

- **Native fixture teardown (#354):** remove the saved-session clipboard
  witness after its owned processes and broker settle, avoid scratch allocation
  for skipped native Main shutdown tests, and keep Pi's external-editor prompts
  under disposable test scratch. Settings-menu fixtures also clean up during
  direct test runs, and two review baseline tests stage embedded repositories
  outside the checkout. Where supported, explicit preservation retains
  filesystem evidence, not live processes or handles.

## [0.1.0-dev.325]

No notable changes.

## [0.1.0-dev.324]

### Added

- **Automatic review of hosted native sessions (#736):** a hosted Claude Code
  sidebar row, and a hosted Codex row whose app-server backend this host runs,
  can opt in to automatic review of its own top-level turns with the existing
  **Primary reviewers** set. The **Automatic primary review (Claude Code)** and
  **(Codex)** toggles in **Review** settings (`review.primaryClaudeCodeEnabled`,
  `review.primaryCodexEnabled`, both Off by default) now arm blocking
  `UserPromptSubmit` and `Stop` hooks for that row's launch: the prompt opens the
  review window and captures the baseline, and the turn's end runs the same
  review, correction cap, and transmission as Pi's automatic primary review,
  after a qualifying tool call and only while no background work is running.
  Claude Code receives the hooks through one extra review-only `--plugin-dir`;
  Codex receives two `-c hooks.*` entries on its backend only, running a stable
  script in the host's state directory, and asks the user to trust them
  once. The lane's own directories are created private as a best effort, and
  permissions are never a reason to refuse, so a default Codex Windows sandbox
  install's grants on the Pi agent directory and temp directory leave review
  working. It is automatic review rather than an enforced gate: a timeout (one-hour
  hook limit, about 55 minutes of review), an interrupt, a provider error, or a
  provider policy that withholds the hooks leaves the turn reported as not
  reviewed. Review uses Workspace changes evidence: a native session's tool
  calls are not recorded as tool events (the reviewer is told so), so Tools
  only cannot review it and says so instead. Off leaves rows launching exactly
  as before; managed subtasks and native approvals are unchanged. Linux,
  macOS, and Windows. See
  [Automatic review of hosted native sessions](docs/review-workflow.md#automatic-review-of-hosted-native-sessions).

### Changed

- **Remote Review settings need matching builds (#736):** the Review settings
  shape exchanged between paired hosts now carries the two native toggles, so a
  connected host on an older build is no longer offered in the **Host** picker
  until both hosts run matching builds.

## [0.1.0-dev.323]

### Compatibility

- **Pi 1.6.1 (#771):** The session host provisions exact Pi 1.6.1 when it needs
  a managed runtime. Native clipboard and external-editor handoff use stable
  Pi 1.3.0 as their eligibility floor instead of an exact-release allowlist.
  Newer versions still have to pass the existing package and runtime provenance
  checks; eligibility is not a claim of verified compatibility.

## [0.1.0-dev.322]

### Tests

- **Intermittent Linux full-suite tests (#764):**
  - `managed-tool-mcp-smoke`'s fake CLIs publish their PID records atomically,
    and the SIGINT tests wait for a complete record instead of parsing a file
    that is still being written.
  - `codex-terminal-cancellation`'s late interrupt-steer timeout test starts its
    unchanged 3.5-second close bound at the product run's own timeout phase,
    not before harness setup. It uses a separate 15-second harness liveness
    guard, and it proves that the late reply reaches the adapter before the
    child closes.
  - `session-host-native-backend`'s graceful-SIGTERM timeout was not
    reproduced. Its failure now records the elapsed time, whether the child
    process was still present, and whether the extension recorded its shutdown,
    all captured before any forced stop. The bound and assertions are unchanged.

## [0.1.0-dev.321]

### Tests

- **Windows PTY exit-code race (#764):** the Windows real-host PTY acceptance
  tests take the child's exit code from the retained OS-level process observer
  and no longer fail when node-pty's own `onExit` omits the code (an upstream
  node-pty race): the exact-pid exit record, its absence of a signal, and a zero
  code when one is reported all stay required, and an omitted code is reported
  as a test diagnostic. The PowerShell 5.1 readiness probe retries once with a
  20-second bound after a timeout, and its bounded failure diagnostic discloses
  that the retry happened.

## [0.1.0-dev.320]

### Fixed

- **Windows PowerShell discovery matches Pi (#405):** background shell jobs
  resolve PowerShell in Pi's order — `pwsh.exe` on PATH, the PowerShell 7
  install location under `%ProgramFiles%`, `powershell.exe` on PATH, then the
  Windows PowerShell install location under `%SystemRoot%` — with an existence
  check that also accepts Microsoft Store app-execution aliases. A `where`
  lookup that times out is retried once with a 15-second bound, so a lookup
  slower than 5 seconds no longer reads as "PowerShell is not installed", and a
  standard PowerShell 7 installation still resolves even when `where` stalls
  longer. Nothing resolving still fails with a clear error before any job
  starts.

### Tests

- **Windows shell CI requires PowerShell 7 (#405):** the Windows shell job's
  runner image provides PowerShell 7, so its pwsh-specific cases now fail
  instead of skipping when it is missing, and the job prints bounded,
  non-gating discovery diagnostics.

## [0.1.0-dev.319]

### Fixed

- **Clean in-place pass responses read as a normal pass (#759):** when the
  final pass-response turn after a passing in-place review made no tool calls,
  or only known read-only calls, and the snapshot recorded no workspace change
  after that pass, the completion now reads `passed; final response turn made
  no tool calls` (or names the read-only calls) with an informational
  evidence-method note instead of the "later turns were not reviewed" warning.
  Under the configured Tools only method, which captures no workspace delta,
  the same pass adds that workspace changes are not captured, so it does not
  certify the workspace. Recorded unreviewed changes, the snapshot-failure
  fallback, and unavailable, incomplete, or truncated capture keep the
  existing warning. Review arming and status selection are unchanged.
- **Subtask workers and reviewers share one harness contract (#760):** execute,
  research, and in-place worker prompts and their reviewer requests now render
  the same harness worker contract: verification, required report sections,
  side-effect disclosure, task-text precedence, and correction rules. Reviewers
  treat contract-required behavior as authorized, keep report form and extra
  read-only verification non-blocking when the outcome is met and evidenced,
  and ask for a corrected report instead of re-running completed work.
  Insufficient or truncated evidence can still block.

## [0.1.0-dev.318]

### Added

- **Managed tools in Claude Code and Codex sidebar sessions (#682):** eligible
  native rows can use the shared subtask and session tools through MCP with
  their normal provider approvals. Managed work follows the same configured
  review and landing rules as Pi. Supported launches can receive best-effort
  completion and one-shot Watch callbacks in the originating conversation.
  The sidebar combines native and managed task counts and lists shells separately.

### Fixed

- **Claude sidebar MCP status and `/clear` (#682):** qualified MCP tool names
  no longer invalidate Agent/Input observations. After a proved `/clear`, the
  new conversation regains managed tool access without inheriting old tasks.
- **Claude and Codex launches on Windows (#682, #756):** native sidebar
  sessions and `claude-cli`/`codex-cli` reviewers share one launch
  preparation. A bare `claude` or `codex` command now selects the native
  `PATHEXT` executable or `.cmd` shim instead of the extensionless npm shell
  shim beside it, and reviewers run `.cmd` shims through the trusted
  `cmd.exe`. Configured commands and explicit paths are unchanged. A reviewer
  CLI that cannot start is reported as a launch failure instead of a
  result-publication failure, and still fails the review pass closed.

## [0.1.0-dev.317]

### Added

- **Mouse navigation for Review settings (#723)**: click a visible menu row to
  select it and use the vertical wheel to move the highlight in Pi fullscreen
  and the terminal sidebar.
- **Leave sidebar Review settings from the left bar (#723)**: clicking another
  actionable left-bar row leaves the editor at any menu depth and performs that
  row's action once. Unsaved changes, including unsubmitted field text, ask to
  discard first; declining restores the same screen and caret, and nothing is
  ever saved by leaving. The left-bar Settings row, blank space, and the wheel
  never leave.

## [0.1.0-dev.316]

### Fixed

- **Clean up temporary test scratch by default (#354):** the standard npm test
  commands and package smoke remove their private scratch directory after the
  run, including on test failure. Keeping scratch is opt-in. Fixtures outside
  the invocation directory and direct CI commands remain outside this cleanup.

## [0.1.0-dev.315]

### Changed

- **Prefer orchestration is a preference, not a mandate (#408)**: the
  orchestration role prompt, the shipped orchestrator skill, and the
  operating-mode documentation now state the same preference — delegate
  substantive work in bounded phases, but do a well-understood change directly
  when it is clearly simpler to carry out than to brief a worker for it. The
  detailed judgment criteria live in that guidance. Authorization, required
  isolation, confirmation, independent review, landing, and the explicit
  per-request subtask opt-out are unchanged, and no runtime, scheduling, or
  configuration behavior changed.

## [0.1.0-dev.314]

### Added

- **Edit a connected host's saved Review settings (#716)**: the sidebar opens on Local
  and can switch to an opted-in host's saved values and model choices in the same editor.
  Save uses that host's existing validation and merge rules, without reconfiguring
  running sessions or exposing separate host and Network permissions.

## [0.1.0-dev.313]

### Fixed

- **Blocked tool details follow-up (#661):** expanded Shell cards keep submitted
  arguments inspectable even when the host omits result details. Compact
  `SubtasksInspect` cards redact sensitive task selectors while expanded cards
  still show the submitted selector.

## [0.1.0-dev.312]

### Fixed

- **Blocked tool calls keep their submitted details (#661)**: expand an affected
  project-owned tool card to inspect the original arguments when tool protection
  denies the call or the audit is unavailable. Existing argument visibility rules
  still apply. The call does not run, and successful tool cards are unchanged.
  See [Tool protection](docs/tool-protection.md#what-each-call-reports).

## [0.1.0-dev.311]

### Fixed

- **The duplicate-capability Codex status test waits for the first published census (#728)**:
  the test now takes its observation baseline only after the first census has actually published,
  instead of as soon as the first transport upgrade is seen, so that initial census can no longer
  be miscounted as a second capability switch and fail the test spuriously. This is a test-only
  fix: no production code and no CI workflow changed.

## [0.1.0-dev.310]

### Added

- **Wave artifact cleanup age is editable in `/review-settings` (#729)**: the existing
  `waveArtifactTtlMs` threshold now shows under **Retention** as **Wave artifact cleanup
  age**, with the 30-day default and any configured age stated in clear units (`7 days`,
  `6h`, `90m`, `500ms`). It edits the same canonical field: a whole number of milliseconds
  or a whole number with an `ms`, `s`, `m`, `h`, or `d` suffix is accepted — entering `6h`
  saves `21600000` — and the field prefills the current duration in that same parseable
  spelling, so reopening it shows `6h` rather than a bare number. `0` states and stages the
  existing disabled semantics; empty, negative, fractional, or out-of-range entries are
  reported without changing the staged age. Only an accepted edit makes the age part of the
  transaction, so a Save that never touched it leaves a newer on-disk threshold (including
  an absent key) intact, while an age applied session-only by root Escape still carries
  through to a later Save. The Retention help notice explains that **Bundle retention:
  Always** suppresses age-based collection whatever the saved age says and that choosing
  `Always` leaves the configured age untouched; the sidebar shows it as its own wrapping
  notice rather than only on a row. This exposes the existing policy only: cleanup timing,
  artifact eligibility, and the recovery protections are unchanged, and saving never runs a
  collection. The sidebar's disk-only editor shares the same menu. See
  [Settings menu](docs/settings.md#review-settings).

## [0.1.0-dev.309]

### Changed

- **Subtask settings grouped under one submenu (#659)**: `/review-settings` now shows one
  **Subtasks** row where **Subtask notifications**, **Subtasks view**, and **Subtask task IDs**
  sat as three separate rows, and opening it exposes those same three controls with their
  existing labels, defaults, displayed values, and effects. The staged transaction is unchanged:
  **Save changes** (or Ctrl+S) persists, root Escape still applies only for the session, Back
  returns to the root with the staged values kept, and **Cancel** discards. The sidebar's
  disk-only editor shares the same menu, so it shows the same grouping. See
  [Settings menu](docs/settings.md#review-settings).

## [0.1.0-dev.308]

### Fixed

- **Unknown sidebar activity counts use the shared dim unknown colour (#662)**: an
  `unknown` `bg tasks` or `shells` value on a session card's activity row now takes the
  palette's existing dim `statusUnknown` foreground — the role `agent unknown` and `input
  unknown` already use — in both appearances, instead of ordinary pane text. Only value
  words are painted: labels, separator, wording, indent, width, activity bands, the
  zero-versus-unknown distinction, the not-applicable word, and the ANSI-free Network
  summary are unchanged. See [Session host](docs/session-host-alpha.md).

## [0.1.0-dev.307]

### Changed

- Android: the session-title rename action and dialog now say **Rename** instead of **Rename native row** (#715).

## [0.1.0-dev.306]

No notable changes.

## [0.1.0-dev.305]

No notable changes.

## [0.1.0-dev.304]

### Added

- **Disk-only review-gate settings in the sidebar (#653)**: the `pi-review-sessions` sidebar now
  edits the local host's saved review-gate configuration through the shared `/review-settings`
  menu, validation, and persistence path — no hidden Pi or review-gate session. Each open re-reads
  disk, edits stay a menu-local draft, and only an explicit **Save** (or Ctrl+S) writes; **Cancel**,
  root Escape, and closing discard it, unlike the Pi-session menu, where root Escape still applies
  session-only and **Save changes** still persists and applies. With no file present the menu shows
  the ordinary zero-model defaults and creates none until that first **Save**, which uses the
  existing guarded initializer; an existing primary or compatibility fallback is never initialized
  over, and an explicit `PI_REVIEW_GATE_CONFIG` naming a missing file stays an error. A save is what
  later new local instances load (**New session** or a `SessionSpawn` child), never a running
  session, which keeps its current effective configuration, and the editor is local-host only. Its
  text values and tool-deny search field place the caret on click through the shared sidebar
  field route (#714). Scoped Pi model choices include models from Pi's own saved provider catalog
  in the same agent directory (for example newer Codex models absent from `models.json`),
  without writing to the catalog, contacting the network, or using credentials. Its menus and
  pickers size their lists to the sidebar pane's height (more than ten rows when there is room,
  fewer with scrolling in a short pane); in-Pi `/review-settings` popups keep ten rows. The pane
  shows one notice at a time instead of accumulating them: the LOCAL target at the root, a concise
  summary in Review and Evidence methods that points to these docs for the full description, or the
  latest action's warning or error in their place, with a confirmation's disclosure shown whole as
  its screen's notice; in-Pi section help is unchanged. Notices and disclosures are never cut to a
  character limit. A notice too long for a short pane, such as the Browser permissions or URL
  blocklist description, ends with a `ctrl+o read all` cue (another free key when Ctrl+O is taken)
  that opens a read-only reader of the whole text in the same pane; Escape returns, and no key
  acts until the screen is drawn again. A confirmation too long to show with its choices offers no
  **Yes** until the pane is large enough. See
  [Sidebar review-gate settings](docs/settings.md#sidebar-review-gate-settings-disk-only).
- **First-launch Pi model scope guidance (#653)**: when no Pi model scope is configured, the
  sidebar editor's Pi model pickers offer no choices and now state why in one bounded, non-blocking
  notice — scope models in a real Pi session (a **New session** with review and subtasks left unset
  is enough) and reopen. Nothing else is blocked, no Pi configuration is written, no session or
  model is created, and a sidebar first-run setup flow stays separate future work
  ([#719](https://github.com/rfairburn/pi-review-gate/issues/719)). See
  [Sidebar review-gate settings](docs/settings.md#sidebar-review-gate-settings-disk-only).

### Changed

- **`PI_REVIEW_GATE_CONFIG` is absolute for managed sidebar children (#653)**: for the managed
  sidebar only, a nonempty relative value in the host's startup environment is resolved once at
  host startup against the host's startup directory (warning, never a refused start) and passed
  absolute to every managed child, including a `SessionSpawn` child in another workspace. See
  [Config discovery](docs/configuration.md#config-discovery); unrelated behavior is unchanged.

### Fixed

- **Click-to-focus on a selected remote Main pane (#653)**: with the roster focused (for example
  after leaving Settings -> Review settings with Escape), a left click on the drawn content of the
  selected remote viewport now returns focus to that same remote session, exactly as it already did
  for a local session; it previously required re-activating the card. The click is focus-only: its
  press, motion, and release are never forwarded, and no selection, subscription, permission, or
  Remote input/copy setting changes. Later input keeps the existing remote input/copy rules. See
  [Focus, display, and status](docs/session-host-alpha.md#focus-display-and-status).

## [0.1.0-dev.303]

### Changed

- **Support Pi 1.6.0 as the managed default (#725)**: the launcher's provisioned
  fallback, shipped TUI dependency, and locked native test runtimes move from
  Pi 1.5.2 to 1.6.0. Pi and Node support floors, explicit older selections,
  and installed-runtime precedence are unchanged. Sidebar text fields no longer
  write into editor-owned render arrays, preserving caret behavior when a
  component reuses its output. The clipboard adapter recognizes bundled Pi
  1.6.0 after verifying its native copy producer, provenance, and encoded size
  bound; previously audited releases stay supported and unverified releases
  still fail closed.

## [0.1.0-dev.302]

### Fixed

- **Mouse caret placement across extension text fields (#714)**: clicking an
  editable position in sidebar fields, search inputs, settings, and question
  free text places the caret there for the next edit. Shared Pi editor/input
  handling preserves Unicode positioning, keyboard controls, paste, completion,
  validation, and input ownership. Clicking a visible completion suggestion in a
  field hosted inside Pi applies it without submitting; sidebar fields never apply
  one on click. In-Pi pointer input remains fullscreen-only;
  native/provider controls and session-spawn behavior are unchanged. See the
  [field inventory and example](docs/session-host-alpha.md#clicking-editable-text-places-the-caret).

## [0.1.0-dev.301]

### Added

- **SessionSpawn host and kind selection, and SessionHosts discovery (#493)**: a
  hosted Pi child's `SessionSpawn` accepts two optional selectors when its host
  advertises routed spawning. `kind` is `pi`, `claude`, or `codex` and defaults to
  Pi. `host` is the exact id of one existing paired saved destination, matched
  exactly as supplied with no trimming, case folding, label lookup, or local alias;
  omitting it starts the child on the caller's own host, never on the host a sidebar
  currently selects or views. A legacy workspace/title/prompt call is unchanged, and
  a session without routed spawning refuses selectors rather than dropping them. The
  workspace is validated on the destination only, the title and prompt content are
  kept exactly, and the child starts in the background without requesting attention
  or changing focus, selection, or sidebar visibility. A paired request travels on
  the existing roster channel under the optional `roster-session-spawn-v1`
  capability and needs the destination's existing pinned identity, current
  directional grant, and a live connection; the owner revalidates the workspace and
  kind against its own current catalog. Nothing falls back to the caller's host, to
  Pi, or to a worker profile, and nothing connects, pairs, regrants, or retries.
  `started` confirms launch only, never prompt processing or completion, and an
  uncertain submitted request is `unknown`, never a claim that no child exists. A new
  read-only `SessionHosts` tool with a static empty schema returns
  `{ ownKinds, hosts: [{ id, label, kinds }] }` from the host's existing launch
  probe and paired-destination projection: `ownKinds` is the caller's own host, each
  `id` is the raw exact paired id to pass as `host`, and each `label` is that
  destination's existing saved friendly name (for example
  `{ "id": "example-peer-id", "label": "ai-inference-machine", "kinds": ["pi"] }`),
  so a caller can recognize the host a user named without reading configuration.
  Labels follow the existing saved-label bounds, may repeat, and are never accepted
  as `host`; no address is exposed. It is descriptive only — not a
  grant or launch receipt, and an observation can race the spawn's own
  validation. Standalone sessions, delegated executors, and native Claude Code and
  Codex callers get neither selector nor discovery tool. See
  [Session host](docs/session-host-alpha.md#starting-and-owning-sessions).
- **Optional workspace directory creation (#493)**: `SessionSpawn` accepts
  `createWorkspace` (default `false`) when the caller's own host declares support;
  otherwise the schema omits it and an explicit `true` is refused before anything
  is staged or sent. Terminal/Android New offers a freshly unchecked **Create
  missing workspace directory** checkbox for that request only, when the selected
  destination supports it. All three kinds use recursive filesystem directory
  creation only on the selected destination, never on the requester; existing
  directories are reused, no Git setup is needed, and permissions and launch errors
  are unchanged. Partial parents or directories left by a later launch failure are
  not automatically cleaned up or rolled back. The optional
  `roster-create-workspace-v1` capability describes implementation support only:
  an explicit `true` toward an owner without it is refused, never silently dropped;
  off/omitted requests and `SessionHosts` output are unchanged. See
  [Session host](docs/session-host-alpha.md#starting-and-owning-sessions).
- **Native availability description (#493)**: the optional
  `roster-native-availability-v1` roster capability, acknowledged only beside the
  native lane, states that an owner's native catalog comes from a fresh read-only
  launch probe at each publication. A legacy configuration-only catalog has unknown
  availability: it is never presented as launchable, current clients offer no
  unverified native choice for that owner, and its existing Pi create is offered
  only where supported. A fresher view comes only from the existing roster
  resync/resubscribe, never an automatic connect, and busy, disconnected, or stale
  destinations are withheld or refused truthfully with no Pi or native fallback.
  Android may retain its last complete probed choices when a busy channel cannot
  refresh; the owner still revalidates creation.
  The capability adds no frame, field, grant, or permission. See
  [Remote native create and host row name](docs/session-host-alpha.md#remote-native-create-and-provider-names).

### Changed

- **Native session choices are the three kinds in each destination's normal setup
  (#493)**: every application New session — local and paired-host creation in the
  terminal sidebar, and paired-host creation in Android — chooses only among Pi,
  Claude Code, and Codex CLI, filtered by the destination's current availability.
  A native kind always
  launches that backend's built-in default command with the provider's own normal
  configuration. Configured `externalAgents` worker profiles are no longer offered
  or admitted as session choices (an older owner that still advertises them keeps
  them on the wire, but no current client offers them), while their adapters,
  commands, environment, arguments, models, and reasoning settings keep configuring
  delegated review and execution exactly as before. See
  [Native Claude Code and Codex sessions](docs/native-sidebar-agents.md#what-shipped).
- **Remembered legacy native targets restore as the base provider (#493)**: a
  remembered native row whose target was a configured worker entry
  (`external:<id>`) now restores with its backend's built-in default — a Claude row
  as base Claude Code, a Codex row as base Codex CLI — instead of reproducing that
  entry's command, arguments, and environment, and it is no longer unavailable merely
  because the entry was removed. This is a deliberate compatibility change, not a
  fallback: the exact provider conversation UUID, recorded workspace, caption,
  roster order, restoration proof, and native permissions are preserved, and a row
  is never resumed as a fresh conversation or a different kind. No bulk deletion
  or migration of settings is performed; normal row persistence records the chosen
  base target, and worker configuration is unchanged.
  See
  [Restart restoration of native rows](docs/native-sidebar-agents.md#restart-restoration-of-native-rows).
- **File-backed initial request and titles for native SessionSpawn children
  (#493)**: a native `SessionSpawn` child remains a genuine interactive TUI rather
  than a headless review or execution worker. It receives one short generated
  plain-word instruction as its single prompt operand
  after `--`, asking it to read every page of a private host-owned temporary file,
  decode its JSON array of string fragments (one per line), concatenate them with no
  separators, and carry out the result. The original prompt is staged losslessly
  and never travels in argv or the environment, and no total prompt cap is added;
  the line framing is not an input limit. The provider's first message is therefore
  the instruction, not the verbatim prompt, and its normal file-read, trust,
  approval, context, and resource behavior applies — no PTY paste, automatic
  approval, permission, model, or reasoning override, or headless substitute. The
  file stays leased until the row's PTY and any owned Codex backend have settled,
  including trust waits and failed launches; cleanup is identity-, size-, digest-,
  and ancestry-checked and preserves unknown, modified, replaced, or foreign
  entries. It is plaintext for the same user, not a sandbox or secure erasure, and
  promises no new Windows ACL; a later resume history that names the path does not
  mean the file was kept. Claude Code receives the exact title as `--name=<title>`;
  Codex CLI stores the full title as the row's host caption, restored after a
  restart and never sent as a provider rename, accepting the full 1024-byte
  `SessionSpawn` title bound without trimming or clipping while the manual
  80-character caption rule is unchanged. A long caption is shown on cards and peer
  labels as a visibly ellipsized display projection, not a second stored caption.
  An older build limited to trimmed 80-character captions may reject an entire
  roster containing a longer or untrimmed startup caption; automatic downgrade
  conversion is not provided.
  A Pi child's staged-payload delivery to Pi's native API is unchanged. Component
  tests and isolated Linux real-PTY probes with genuine Claude Code 2.1.327 and
  Codex CLI 0.169.0 against a loopback mock endpoint observed the exact generated
  instruction only; real-model reading or completion, cross-machine, physical
  terminal, macOS, and Windows behavior are not qualified. See
  [Session host](docs/session-host-alpha.md#starting-and-owning-sessions) and
  [Security model](docs/security-model.md#session-host-status-ipc).
## [0.1.0-dev.300]

### Changed

- **Android release jobs use the patched Temurin JDK 21.0.13.1+2 (Refs #712)**:
  the unsigned builder, the protected signer, and the publisher now provision
  Eclipse Temurin JDK 21.0.13.1+2 instead of 21.0.9+10. Each `actions/setup-java`
  step quotes `21.0.13+100000002.0.LTS`, the exact semver Adoptium publishes for
  the `jdk-21.0.13.1+2` GA release, because the pinned action cannot resolve the
  four-component canonical label. Release provenance records the canonical
  `21.0.13.1+2` label. The action pin, Java 21 major, vendor, signing isolation,
  exact-source identity checks, six-asset verification, and release immutability
  are unchanged.

## [0.1.0-dev.299]

### Fixed

- **Windows lineage query uses the native Windows PowerShell module path
  (Refs #446; the historical timeout cause is still unproven)**: the bounded
  descendant-proof query child now gets its own copy of the parent environment
  with every case-insensitive `PSModulePath` key removed. The fixed System32
  Windows PowerShell 5.1 host then rebuilds its own native module path instead
  of inheriting one composed for another PowerShell edition. Microsoft
  recommends removing `PSModulePath` when an intermediate process launches
  Windows PowerShell. On a native Windows runner, a `pwsh` -> Node -> Windows
  PowerShell chain that inherited `PSModulePath` resolved `Get-CimInstance` from
  a `CimCmdlets` module outside the native system modules. The cleared
  environment resolved the native one. Both proofs verified quickly in that run,
  so the original 5-second timeout was not reproduced. This removes a proven
  module-binding mismatch but establishes no timeout cause and closes no issue.
  The parent environment, `PATH`, `WinPSModulePath`, and every other variable
  are unchanged. So are the host, arguments, 5-second deadline, 4KiB bound,
  single query child, CIM requests, and acceptance rules. As a bounded
  compatibility choice, the internal query no longer honours an ambient custom
  `PSModulePath`.

### Changed

- **Native Windows lineage causal experiment (Refs #446; diagnosis)**: the
  native genuine-descendant/unrelated-PID proof runs as one fixed two-arm
  experiment. Each arm has its own freshly owned root, descendant and unrelated
  process. In version 2 the corrected arm launches the environment production
  itself builds, forwarded unchanged. The legacy control deliberately overrides
  it with the original parent environment, reproducing the query child from
  before the correction. Passive Windows PowerShell command-lookup hooks and a
  child clock record when the first `Get-CimInstance` lookup starts and which
  module it resolves to. A bounded stdin gate releases both positive lookups
  together, inside the unchanged 5-second deadline. A gate, hook, setup, or
  environment-handoff failure marks the experiment invalid instead of being read
  as a CIM timeout. Apart from the passive instrumentation and the legacy
  control's environment override, the experiment runs the production query
  with its deadline, output bound and acceptance rules; the original assertions
  and owned cleanup are kept. Hook support
  on the installed Windows PowerShell 5.1 is checked by stubbed-CIM controls on
  the native runner.

## [0.1.0-dev.298]

### Fixed

- **Windows background-shell root assignment is identity-guarded (#705)**: the
  `ShellStart` Windows watchdog now verifies the root shell's captured creation
  identity before assigning it to the Windows Job Object. It opens the root
  process once, reads that handle's creation time (`GetProcessTimes`, converted
  with `DateTime.FromFileTime(...).Ticks` to match the wrapper's existing .NET
  `StartTime.Ticks` capture), and calls `AssignProcessToJobObject` with that
  same handle only on an exact match, so a process that reused the root PID is
  never adopted into the job. An unknown or unreadable creation time, an
  out-of-range value, a mismatch, a failed open, or a thrown call fails closed:
  the watchdog exits before writing the running record and the user command
  never runs. The handle is retained through assignment and closed on every
  path. The PowerShell 5.1 fallback and `pwsh.exe` preference, record formats,
  liveness, stop, settlement, and deadlines are unchanged.

## [0.1.0-dev.297]

### Fixed

- **Publisher transport phase boundary (#708)**: after the synchronous artifact
  build and APK checks, the publisher awaits one full event-loop turn (two
  `setImmediate` phase yields) before the draft identity PATCH, so a pooled
  connection closed during that blocking work is not reused for the PATCH.
  There is no timed sleep, retry, extra request, or deadline change, and request
  order, payloads and every publication gate are unchanged. Owned loopback
  native-HTTP regressions cover the stale-socket failure without the boundary
  and the single fresh-connection PATCH with it.

## [0.1.0-dev.296]

### Fixed

- **Deterministic CI fixtures (#702; Refs #689)**: failover-label tests hold their
  synthetic successor until a real watch observes its active identity, and the
  broad generation-cleanup regression uses an already-expired test budget rather
  than assuming a minimum filesystem runtime. Production behavior, deadlines and
  the original acceptance assertions are unchanged.
- **Invocation-owned renderer fixtures (Refs #354)**: remove an unused shared
  temporary directory and dispose the expanded-render fixture's actual unique
  directory, including partial setup and shutdown failures, without deleting
  foreign fixtures. Broader suite-wide fixture cleanup remains open.

### Changed

- **Native Windows ownership regression (Refs #404)**: an owned Job Object
  fixture demonstrates that kill-on-close can report exit code zero. The
  blocked-marker regression accepts only the demonstrated zero/one termination
  outcomes and checks the real safety contract: the command did not run,
  ownership remains unverifiable, and readiness stays blocked. Bounded exit/stage
  diagnostics remain; deadlines and production behavior are unchanged. The exact
  path behind the historical failure is not established.

## [0.1.0-dev.295]

### Tests

- **Native macOS shell-count observation (#697)**: wait for a structurally
  complete rendered `ShellList` response before checking the owned row's shell
  count, rather than sampling a partial terminal repaint. Readiness does not
  depend on a zero count: complete incorrect or unextractable results still
  fail the strict assertion. Bounded failure-only extraction diagnostics and
  synthetic split-redraw controls retain evidence without raw terminal text.
  Runtime behavior, count parsing, and existing deadlines are unchanged. This
  addresses a demonstrated test-observation hazard, not an attribution of the
  historical CI failure.

## [0.1.0-dev.294]

### Fixed

- **Themed tool-card background across resets (#677)**: a coloured tool card no
  longer cuts itself apart. The host pads a tool row and paints the whole padded
  row with one background span, so a full reset (`\x1b[0m`) or background reset
  (`\x1b[49m`) surviving inside a rendered row cancelled that span for the rest
  of the row and the card's own right padding fell back to the terminal
  background — visible as a default-background band after wrapped rows and after
  retained output that already carried resets. The shared tool-result boundary
  (`src/tool-result-expansion.ts`) now re-opens the live theme's background
  (`theme.getBgAnsi` for the row's own pending/error/success state) directly
  after each reset that leaves the background unset — including a reset
  combined with foreground attributes (`\x1b[0;31m`, `\x1b[0;38:2::255:0:0m`) and
  a reset at the end of a row — while a sequence that sets its own background
  after the reset (`\x1b[0;41m`, `\x1b[0;48;2;0;0;0m`, `\x1b[0;48:2::0:0:0m`) is
  left alone, extended-colour modes are read numerically (`\x1b[48;05;0m` is
  `\x1b[48;5;0m`), and the zero components of an extended-colour payload are
  never read as a reset. Nothing is stripped or
  reordered, no reset is removed, no
  background close is added (the host still ends the padded row), attribute-
  setting sequences are left alone so a row's own colours win, reset-free rows
  stay byte-identical, and a theme without the accessor — or one whose lookup
  throws or returns a non-string — renders exactly as before. This covers every
  custom tool-result registration — the five `Shell*` tools (both triggers),
  `ApplyPatch`, `tool_search`, and `Subtasks*` expanded rows — and the same seam
  wherever else a tool row is painted, repaired with that one rule: the host
  builtin tool cards' CALL rows on the host's default shell (`bash`,
  `powershell`, `read`, `write`, `grep`, `find`, and `ls` each reprint a
  submitted `command`, path, `pattern`, `glob`, or `content`, and a reset
  surviving in one of those arguments cut the card from that point to its edge),
  the native `write` failed-result rows (the one builtin result region that
  prints the tool's own error text verbatim), the native `edit` self-shell
  header (re-opened inside the background span that renderer's own theme
  callback opens, with that callback's own pending/error token, so nothing is
  painted past the card), and the rows the gate paints for a tool that draws its
  own shell, such as an annotated native `edit` error. The native renderers and
  `write`'s incremental highlighting reuse are kept, each native renderer keeps
  receiving its own component, and an unannotated native self-shell body keeps
  the host's own unpainted presentation. The builtin result rows other than
  `write`'s need no repair and get none — the host strips SGR from retained
  output before painting those — and the web/browser families that display
  control characters instead of emitting them, the host's renderer-less
  fallback, custom notification messages, layout, wrapping, copy/selection, and
  all execution, authorization, audit, scheduling, model-facing payload, and
  retention behaviour are unchanged. Headless-terminal evidence only, on the
  built-in `dark` 256-colour theme — not physical-terminal, truecolour,
  light-theme, Windows-terminal, or cross-platform certification. See
  [development docs](docs/development.md#tool-row-background-continuity-across-a-rows-resets-677).

## [0.1.0-dev.293]

### Added

- **Editing a saved destination's address (#688)**: each saved destination in the
  Network pane now draws its own **Edit address** row, matching the Android
  destination-address edit. Enter or a left-click on that written row opens the
  destination's address menu, which names the destination and its endpoint and
  states that the name, port, history, and remembered key stay fixed; its one
  editable row prefills the saved address (no port or name editing exists here),
  Escape abandons the edit with no command and no connection, and one
  **Save address and reconnect** action validates the address, saves it, and then
  makes a single ordinary explicit Connect to the new address with the same
  approvals any other explicit Connect needs. The edit itself moves nothing else:
  it never clears, rotates, or re-pairs the remembered server key, and a server
  identity that changed along with the address is still refused with the existing
  terminal key-changed report and prompts for nothing new. It also never sets or
  clears a saved Disconnect suppression — the explicit Connect it then makes
  clears one exactly as any other explicit Connect always has. A saved change
  retires the old endpoint's in-flight attempt, owned retry timer, channel, and
  displayed content through the existing tracked retirement, so a late completion
  of the old connection cannot reappear and only the new address is dialled
  afterwards. The command carries the exact endpoint the drawn form replaced, so a
  destination removed, re-added, or re-addressed while the form was open is refused
  as stale and saves nothing, and a refused save changes nothing on disk or in
  memory and reconnects nothing. Auto reconnect, the listen endpoint, other
  destinations, hosting, trust storage, and the persisted settings document shape
  are unchanged — no new persisted field exists — and after a host restart the
  ordinary automatic-recovery rules apply to the saved address. Shared desktop
  sidebar behavior on Windows, macOS, and Linux; no Android change.

## [0.1.0-dev.292]

### Changed

- **Routine dependency refresh (#665)**: two transitively hoisted production
  resolutions are refreshed in `package-lock.json` alone — `hono` 4.13.13 → 4.13.19
  and `@hono/node-server` 2.1.1 → 2.1.9, each at or above the first release outside the
  published advisory ranges that covered the previous locked copies. Ordinary npm
  resolution only: no manifest range, override, engine, or dependency-graph change, so
  `package.json` stays untouched, the resolved package set and its counts are unchanged,
  and both releases remain inside the ranges their parent packages declare and the
  supported Node floors. A clean install of the refreshed lock reports no known
  vulnerabilities, and the offline advisory-floor guard in the test suite carries the
  raised floors so a fallback to an affected release fails closed.

## [0.1.0-dev.291]

### Changed

- **Publisher transport failure attribution (#694)**: a publication that dies at the
  network no longer reports only `release failed closed: fetch failed`. The release API
  client now attributes a fetch or response-body rejection to the operation that made
  it — the draft identity write and the final publication PATCH are labelled apart —
  and to one of two boundaries (sending the request, or reading the response body), and
  the publisher CLI prints its static headline plus at most one
  `release diagnostics: op=… boundary=… transport=…` line. Every field is a fixed
  literal from a closed allowlist (socket, DNS, undici, and TLS error codes; an
  unclassifiable cause chain reports `unclassified`), and nothing derived from the
  failure itself is printed — no message, stack, URL or query value, header, body,
  hostname, path, or environment value — so the line stays safe for public logs even
  when the underlying failure carries hostile or secret-shaped content, or is not an
  error object at all. The original
  failure propagates unchanged and publication still fails closed: no retry, timeout,
  gate, signing, six-asset, immutability, or workflow change, and failures that are not
  fetch or response-body failures keep their existing single-line reporting.

## [0.1.0-dev.290]

### Changed

- **Native macOS CI validation (#685)**: one hosted Mac job runs the existing
  Mac-only real-Main/PTY, extended-ACL, and `chflags` checks with unchanged runtime
  assertions and the locked Pi runtime. Missing prerequisites fail instead of
  skipping, and the result gates publication. Linux/Windows coverage, product
  behavior, safety semantics, and developer installations are unchanged. See
  [development commands and limits](docs/development.md#native-macos-legs-685)
  for coverage and required-check setup; no repository protections are changed.
  Hosted PTY/headless evidence is not physical-terminal or live-provider certification.

## [0.1.0-dev.289]

### Added

- **Native rows titled by their own provider (#690)**: a live Claude Code or Codex
  sidebar row can now show the **actual conversation title the provider itself uses**,
  instead of only `Claude` / `Codex`. The order is fixed and never depends on which
  arrived first: **a caption you set with `E`, then the provider's own conversation
  title, then the provider label**. Each provider is read from a source it already had
  for that row — Claude from the one transcript file that run's own hooks named (its
  custom title, or the title the provider generated, with a custom title outranking a
  generated one), and Codex from the same private root-thread read that already
  corroborates the row's workspace (the thread's user-facing name). Nothing is
  generated, guessed, or taken from a prompt, a summary, a first line, or the rendered
  screen, and the host never renames or writes anything back to a provider.
  A provider title is **ephemeral**: it is not stored with the row's remembered slot,
  does not come back as a name after a restart, and never travels to a peer as a new
  field — it rides the row's one existing label. When the row's conversation is
  replaced (`/new`, `/clear`, or a resume to another conversation) or the proof of which
  conversation the row runs is lost, the title is withdrawn with it rather than naming
  the row after a conversation it no longer runs, and a stale, retired, or foreign
  observation cannot rename a row. Naming a row with `E` opts out permanently: your
  caption survives every later provider rename **and** every conversation reset, and it
  is remembered under the same durability rules as before (live-only, and said so, when
  the store cannot be written) — including a caption equal to the text the row was
  already showing, which still counts as your edit. A provider title this host cannot
  display at all (over 256 characters, or carrying control characters or a line break)
  is refused whole and never clipped, so the row keeps what it showed. That
  256-character limit is the bound a row's published name already travels under
  everywhere else in this host, including a peer's roster decode — deliberately **not**
  the 80-character limit on a caption you type, which is an input bound with no claim on
  text the host merely displays. A long provider title is therefore shown, not silently
  discarded, while typed captions keep their shorter rule. Pi rows, the roster document
  shape, and every rename path are unchanged.
  Native validation limits, stated honestly: the Codex read path and its rename edge
  were exercised against the host's own private synthetic Codex 0.169.0 backend
  (a non-subscribing observer connection received `thread/name/updated` after a
  controlled rename on a second connection, and a later root read reported the new
  name), which is RPC evidence only — no live TUI or `--remote` session, physical
  terminal, account, transcript durability, or provider-generated Codex title was
  validated. The Claude title fields are read according to the pinned
  `@anthropic-ai/claude-agent-sdk` 0.3.233 summary fold and the provider's current
  session documentation, and the Claude evidence is source-level too: the shipped tests
  drive synthetic transcripts this suite writes, and no live Claude session, TUI,
  physical terminal, or account was validated for this change. A title the provider
  recorded **before** this host started watching a conversation is read as well: once a
  run positively proves which conversation it is, one metadata-only read of the
  transcript that run itself named hydrates the row's title, so an existing or resumed
  conversation needs no new `/rename` and no new prompt — and because that read touches
  title fields and nothing else, the older prompts, tool rows, turn endings, and counts
  in the same file are still never replayed. No poller, watcher, session catalog, or
  extra connection is added for a title. After the proof of which conversation a row
  runs is lost and then re-established for the same conversation, the same fresh read
  restores the title with no new title record. Where that one read cannot be trusted —
  an unreadable or replaced file, a corrupt row inside its window, or only a generated
  title reached while the file's earlier records stayed unread, where an older custom
  title could still be waiting — the row keeps your caption or the provider label rather
  than guessing. To check any of this by hand, use the owned inactive stage in
  [Native Claude Code and Codex sessions](docs/native-sidebar-agents.md#trying-one-in-an-owned-inactive-stage):
  name a conversation **inside Claude** with its own `/rename` and watch the row take
  it, then quit the host and start it again in that same stage and confirm the restored
  **uncaptioned** row shows that provider title again with no further `/rename`; on a
  **different** row, press `E` and type a caption of your own, and confirm your caption
  wins and keeps winning through every later rename, every conversation reset, and a
  restart — a captioned row never visibly reverts to the provider title. That walkthrough
  is a live observation of your own provider, account, and terminal, and it is not what
  the automated evidence above covers.

## [0.1.0-dev.288]

### Added

- **Native Claude Code and Codex sidebar rows (#277)**: the session host can now start
  a real, full-screen interactive Claude Code or Codex CLI session as its own sidebar
  row beside the Pi sessions, through the same owned PTY and terminal surfaces. The
  New-session form gains a **Provider** line that still names **Pi** every time it
  opens, and the **Workspace** field and its initial focus are unchanged. A native provider
  is offered for this host and, separately, for a connected owner that advertises its own
  targets, while an owner that advertises nothing
  draws no Provider line and stays Pi-only. A host restart automatically resumes all
  remembered native rows at their exact provider conversations, preserving workspace,
  caption, roster order and active content. The provider-confirmed conversation UUID
  and target id are remembered; executables, arguments and environment are not stored,
  and the current target is revalidated before each restore. A row that cannot be
  verified or restarted returns titled `<caption or Provider> (unavailable)`, never as
  a latest, fresh or Pi substitute. A newly owned Claude run with exact resume proof
  starts with the display baseline idle, input none, 0 tasks and 0 shells before any
  prompt; current work or observation loss supersedes or withdraws it, and display
  counts never become ownership or stop authority. Each new session still selects its
  native target anew. A native target is the built-in default or an
  explicit shared `externalAgents` entry — its command, base arguments, and base
  environment — never the reviewer or executor role overlay, its model, or its
  reasoning, and the command is located by the same discovery the settings
  availability probe uses (an explicit path, a relative wrapper anchored to the chosen
  workspace, `PATH` order, Windows `PATHEXT`, and the trusted parent
  `SystemRoot\System32\cmd.exe` for a `.cmd`/`.bat` shim). A missing binary, or a
  shared argument that names a headless or service mode, an approval, sandbox, or
  hook-trust bypass, an existing-session attach, or a workspace-scope change, is a
  refusal with no silent strip and no fallback; a hosted Codex row's interactive client
  attaches to a private app-server backend this host starts for that row, so it carries
  no host-added `--no-daemon` (a Codex launch this host does not front with its own
  backend keeps that flag), and `--no-alt-screen` and any approval or headless flag are
  never added. The child keeps the CLI's own
  configuration, authentication, and state directories, and the host writes nothing
  into the operator's stored provider settings, hooks, plugins, or trust stores; the
  optional status observer reaches the provider only through that provider's own
  per-session hook flags — a private temporary file this host owns for that launch
  alone, or one added per-session configuration entry — and through no flag of ours at
  all on a hosted Codex row, whose observer reads that row's own private backend. A native row carries
  no review gate, tool protection, or subtask capture/review/landing guarantee: its card
  reports the host-owned process facts (liveness, input, resize, exit) and, where that
  row's own provider-side observer is armed, an observed agent state, the
  current or last tool type, an observed pending question request, and that provider
  harness's own live background task and shell counts.
  Every other field stays `unknown`, and a `0` appears only
  for a positively observed empty set — with no terminal scraping and no idle
  inference. A paired owner can also start a native row when it advertises native
  targets. `SessionSpawn`, the existing Pi remote owner-create, the Saved picker, and
  the standalone launchers are unchanged. Windows sits inside this feature's
  supported-platform scope. See
  [Native Claude Code and Codex sessions](docs/native-sidebar-agents.md).
- **An owned private backend behind each hosted Codex row (#277)**: a hosted Codex
  row's interactive client now attaches to one app-server child this host starts for
  that row alone, on numeric IPv4 loopback with an operating-system-chosen ephemeral
  port, authenticated by a fresh capability token of which only the SHA-256 digest
  reaches that child's generated arguments, and reached through a private relay that
  forwards the provider's own bytes unchanged (the `Host` header is the only rewrite),
  originates no application-layer message, never subscribes, starts, resumes, answers,
  or approves, and refuses a second concurrent client. The row's five sidebar
  categories come from one read-only connection to that backend once an ordinary fresh
  candidate is positively proved — an empty pre-attach loaded-thread census, one genuine
  client `initialize`, and one initial non-helper parentless thread start — so a
  freshly launched, still unprompted row shows `Ready`, `input none`, and `0`/`0` only
  from that thread's own complete idle read and complete empty sub-agent and
  background-terminal censuses. That connection's own first successful turn start must
  then name the same thread, which binds it on the same connection without a redial and
  discards any read that may predate that turn. Fields stay `unknown`, never rest and
  never zero, before that proof, after a failed read, or after a deliberate thread
  change, while the interactive session itself stays fully usable and no provider
  session-start hook is waited on. Input is `pending` while the provider flags the
  thread as waiting or while one of that thread's own asynchronous questions is
  unanswered, including while the provider's question queue is collapsed and while the
  agent keeps working. Such a question clears only on the backend's committed native
  reply naming it — partial answers clear only their own questions — or when the
  provider retires its whole queue at that thread's current live turn end, which is not
  reported as an answer. An ordinary new prompt from that same provider client drops
  the provider's unanswered questions, but a question still on its way to the UI is not
  dropped, so the questions held before that prompt become `unknown` rather than a stale
  `pending` or a guessed `none`. A question asked after the prompt is `pending` again,
  and a helper's prompt, another thread's or connection's prompt, or a backend
  user-message echo clears nothing. No question, option, or answer text is kept. Question
  or user-message metadata that cannot be read in full makes input `unknown`, never
  `none`, without touching the other fields. That uncertainty recovers as soon as fresh
  scoped evidence resolves it, such as committed replies naming every uncertain
  question, or a complete copy of an unreadable question message on its current turn.
  An unseen-question gap is never resolved by a reply to a different question, and
  otherwise lasts until the current live turn end. This host arms no provider hook of its own for such a launch, a
  configured target whose arguments choose a named provider profile is refused clearly
  before any process, socket, or file exists, and stopping the row also stops its
  backend and relay, which settle only on their own actual closures. Pi and Claude
  rows, a Codex launch whose provider composed an ordinary descriptor,
  `SessionSpawn`, the Saved picker, and the standalone
  launchers are unchanged. See
  [Native Claude Code and Codex sessions](docs/native-sidebar-agents.md#native-status-observation).
- **Naming a native sidebar row (#277)**: `E` on a live native Claude or Codex row opens
  the host's Edit form and stores one host-side caption for that row, so the operator can
  tell several provider sessions apart and the row comes back under the same name with its
  remembered slot. The caption belongs to the owning host and is shared with its authorized
  viewers; it is not sent to the child or provider, never becomes provider conversation
  identity, never resumes or auto-starts
  anything, and does not touch the authenticated Pi rename path, which still requires a
  row's observed native session tuple and behaves exactly as before. A name must be one
  trimmed line of at most 80 characters with no control characters; an empty, padded,
  multi-line, control-bearing, or oversized name is refused and changes nothing. A
  remembered native placeholder is not a live row to caption, so `E` there states that
  truthfully and opens nothing.
  Naming also reports its own durability: if this host's roster publication for that
  operation did not take — an unreadable store, an overflowed remembered sequence, or an
  earlier failed write — the live row is still captioned and the host says the name
  applies to this session only and will not return after a restart, instead of reusing an
  earlier one-time roster warning as if it described this naming.
- **Starting a native Claude Code or Codex row on a paired owner (#277)**: the New form's
  **Provider** line is now scoped to the destination on the **Host** line. A Local choice
  still offers this host's own configured targets; a connected remote owner offers only the
  native targets that owner advertises, with its own labels and ids, and this host's ids are
  never merged in or substituted. Choosing one sends one native owner-create request over
  the existing paired roster channel under a new independent `roster-native-v1` capability,
  and the owner starts the row with its own existing manager, run identity, and native launch
  path — only the workspace comes from the request, and no target is selected, activated, or
  focused. The provider identity is part of the written-form proof, so a frame that drew Pi,
  another target, or another backend can never authorize this submission. A native choice
  never carries into another destination: changing **Host**, reconnecting, a replacement owner
  run, or a target the owner withdrew drops the choice and says so, and the submission is
  refused rather than reinterpreted as a same-named Local id or silently retried as Pi. An
  owner that advertises nothing draws no Provider line and keeps its ordinary Pi-only path,
  and a destination whose channel never negotiated the lane reports one fixed unsupported
  notice with nothing sent. Existing Pi remote create keeps its exact previous request shape.
- **Renaming one of a paired owner's native rows (#277)**: `e` on a remote row the owner
  itself reported as native opens the same shared Edit form and renames that row **on the
  owner** under a second independent capability, `roster-native-name-v1`, which the create
  lane never implies. The request carries only the exact owner run, the row id, the backend
  the owner reported, and the bounded replacement caption — no Pi conversation id, session id,
  or title — so it can never reach the Pi rename path, and the Pi remote rename keeps its
  exact existing tuple-shaped request. Whether a row is native comes only from typed roster
  metadata the owner sent: a caption, a label, a missing status, and this host's local
  configuration never make a row look native. The owner answers with one of four distinct
  truths — renamed and saved, renamed for this run only, refused, or unknown — and the
  requester states each separately: it never claims a saved name for a temporary one, never
  edits its own caption in advance, and never falls back to a Pi rename, a local mutation, or
  a reconnect. An unknown result stays `UNCERTAIN: the host may have renamed that row; verify
  its current name before retrying` and is never retried automatically.
- **Native Windows batch and direct launches (#277)**: a native Claude or Codex
  target that resolves to a `.cmd`/`.bat` shim now runs as one batch command line —
  the trusted parent `SystemRoot\System32\cmd.exe` invoked as
  `/d /s /v:off /c "<quoted command text>"` — delivered to the pinned PTY spawn as
  its public pre-escaped command-line string rather than an argv array it would
  re-escape, because cmd.exe does not treat a backslash as an escape. `/v:off`
  names delayed expansion off, so a `!name!` in an operator's own argument stays
  literal even on a machine that turns it on for every `cmd.exe`. cmd.exe expands
  `%NAME%` while it reads the line and offers no escape, so each percent in the
  batch text is delivered as one expansion of an internal carrier variable whose
  value is exactly `%`, allocated under a name already checked free in the child's
  environment and cleared by the same line before the shim runs — and so before the
  CLI process inherits the environment. No argument is refused, expanded, or
  reclassified to make the batch path work, and a native descriptor carrying an
  unusable command line is refused rather than dropped or spawned as a bare
  interpreter. A direct `.exe` — including one configured with a `node wrapper.js`
  prefix — never touches `cmd.exe`: it keeps its argv, carries no command line, and
  the owned PTY handle is the CLI process itself. Pi launches, POSIX launches, and
  the shipped launcher's own Pi batch `/d /s /c` invocation are unchanged.
- **Copying text out of a hosted native row (#277)**: a hosted Claude Code or Codex
  row can now copy **text** out. That row's terminal surface is the only surface in
  the host that opts into a hosted-provider OSC 52 text sink, and it parses rather
  than relays: exactly one standard clipboard-selection field (empty is the standard
  default-selection spelling) and one payload, a clipboard query refused outright
  because this host never answers one and never sends clipboard content back toward a
  child, and a payload required to be canonical base64 decoding to non-empty strict
  UTF-8 text inside the unchanged 100,000-encoded-character producer bound (at most
  75,000 decoded bytes); binary, empty, malformed, or over-bound payloads are refused
  whole and never truncated. The recipient is the origin of the most recent **actual
  accepted** nonempty input forwarded to that exact child — the owner's local Main
  input or one viewer's verified input — never a selected form, a refused or rejected
  request, a received copy request, or a terminal protocol reply, and it is frozen when
  the owner accepts the copy, so input arriving later never retargets a copy already in
  flight: viewer A then viewer B typing means B receives the next copy, while a copy
  accepted for A before B typed stays A or is dropped. An ineligible recipient delivers
  nothing — no fallback to the other peer, no broadcast, no retry, no queue, and no
  global clipboard monitor — and a row nobody has typed into copies nowhere. Existing
  pairing, consent, the per-viewer Remote input/copy setting, and the actual
  written/uncovered/current-Main/source/backend/PTY-incarnation/geometry/run guards are
  all still required, and the owner's own outer-terminal write keeps the Pi route's
  actual-display proof. The copy rides a tuple-less `native-cli` source naming the row's
  recorded backend and never a Pi conversation, under a new optional
  `native-copy-cli-v1` capability negotiated only beside native IO and hosted native CLI
  input; an acknowledgement naming it without them is a protocol violation, a peer that
  never negotiated it gains nothing and refuses such a source, and the two producer
  families never mix on one frame. Pi's existing authenticated per-dispatch copy support,
  capsule authentication, and producer provenance are unchanged, raw OSC 52 stays
  default-denied on every surface that did not opt in, and no image, file, clipboard
  read, paste, right-click, status, notice, or count changed. Capture means the owner
  accepted the request and wrote the outer one, not that any desktop clipboard changed:
  tmux/screen-wrapped requests are not captured, and the reviewed Claude build's Linux
  VTE helper-only path may emit nothing capturable. See
  [Copying text out of a hosted row](docs/native-sidebar-agents.md#copying-text-out-of-a-hosted-row).
- **One Codex child environment marker for terminal text copy (#277)**: a hosted Codex
  child — built-in or an explicitly configured target — now carries `HERDR_ENV=1`, the
  one value of an undocumented upstream branch (reviewed at the pinned `rust-v0.167.2`
  tag) under which Codex writes one extra terminal OSC 52 copy request to its own
  controlling terminal **in addition to** its own native OS clipboard write, which keeps
  happening. It is applied to that composed child environment only, after every
  environment source has merged, so the host-owned mode intentionally wins for that
  single key over an inherited or configured value while every other entry keeps what the
  ordinary composition gave it; the host process, the launcher options, a caller's
  request object, a Claude child, and a native Pi child receive nothing. This is a
  narrow compatibility use, not an integration: no HERDR code, repository, or dependency
  is involved, upstream owns the semantics and they can change in a future release, and
  no other provider argument, permission, authentication, or session setting is added.
  `SSH_TTY`, `SSH_CONNECTION`, `TMUX`, `TMUX_PANE`, and `STY` stay exactly as inherited.
  Pretending to be an SSH session would also switch off Codex's own clipboard-text
  read, right-click paste, and local image links; multiplexer markers have other
  unrelated effects. A hosted Codex row can still write
  the owner's OS clipboard itself, and the host's forwarding is additional to the single
  controller it routes to rather than a guarantee that the owner's clipboard was
  untouched.
- **Native sidebar status for a hosted provider row (#277)**: a hosted Claude Code or
  Codex row can now report its own foreground state through the same shared sidebar
  components that draw a Pi card — locally, and identically for a native row the
  operator sees through a paired owner — covering the agent's working or rest state,
  the current or last **tool type**, the existing `Working` / `Ready` activity
  wording, an observed pending **question request**, and on a Claude Code row that
  provider harness's own background task and shell counts. Each field holds one of
  two answers and they are never conflated: an **observed value** — a
  `0` only when the provider positively reported an empty set — or **`unknown`** for
  a value that was never observed, failed, or was withdrawn after a gap. `unknown` is
  ordinary pane text, never a zero and never painted as rest, and a
  value that merely went missing stays `unknown` rather than
  being relabelled. The background row always names both categories independently
  (`bg tasks 2 | shells 0`), even when neither is observed
  (`bg tasks unknown | shells unknown`); there is no combined fallback wording. A provider's
  own subtasks and
  shells are that provider's harness work, never this host's subtask or
  background-shell registries: a provider number never enters the conservative
  `backgroundTasks` / `backgroundShells` ownership channel, so no provider reading and
  no displayed rest ever authorize an idle-only stop or removal, and a displayed
  foreground rest is never complete idle proof. There is no terminal scraping, no
  idle inference from a quiet period or a missing PID, and no heartbeat, queue,
  retry, or replay — an observer that armed but never reached its provider, or that
  lost its source, reports nothing and the row stays unknown. See
  [Native status observation](docs/native-sidebar-agents.md#native-status-observation).
- **Claude Code status from its own hooks and persisted turn end (#277)**: a Claude
  row's observer consumes that run's own authenticated per-launch hook metadata —
  session start and end, prompt submit, tool pre, post, and failure, stop and stop
  failure, subagent start and stop. A question is a **request lifecycle**: a
  question-tool `PreToolUse` opens a request and a matching `Post*` closes it, and
  `Pre` means a question was *requested* — it is not proof that a human-visible
  dialog was painted or that anything was answered. A valid observed root session
  start establishes input `none` before the first request. Tool activity is **type-only**;
  arguments, results, and question content never enter state. A turn is reported at
  rest **only** from the positively bound persisted **root** `stop_hook_summary`
  record the provider writes after every `Stop` hook has answered — this observer's
  own `Stop` callback is never sufficient, because another operator's `Stop` hook
  can block and continue the same turn — and an ambiguous, non-root, or gapped
  source leaves the foreground unknown rather than keeping a stale rest claim, and a
  positively observed running turn stands through a `Stop` this host cannot prove final
  until the ordered terminal witness, newer root work, a contradiction, or a lane loss.
  Task and shell counts are a **live membership census of that run**: the per-run set
  starts only on evidence that can vouch for it — this host's own launch of that
  provider child, or one complete **root** membership snapshot — and each positively
  observed launch identity and its matching completion **updates** that exact number
  rather than withdrawing it, with a complete root `Stop` snapshot of the documented
  `background_tasks` array replacing the whole set and outranking anything remembered.
  An empty array is a real empty *in-flight* census, while the published task figure
  stays that set unioned with the run's live agent identities — so an empty array beside
  one still-live parked agent reads tasks 1 / shells 0 — and an absent snapshot is
  unknown, while a subagent's snapshot is never used as root scope. A root `Stop`'s
  identity-free totals stand last-reported only while no exact set exists and no live
  agent needs reconciling, and any membership edge clears them. A genuine hole — a
  settle for an id never launched, a member that cannot be keyed, a malformed snapshot,
  a confirmed lane gap, or a scope change — withdraws the affected category, or both
  when the hole cannot be attributed. There is no
  process counting, no quiet-period inference, and no reconstructed edges.
- **Codex status from its own hook and rollout records (#277)**: a Codex row's observer
  binds its own owned root thread and
  reads that thread's durable records — turn start, durable turn terminal, abort, and
  persisted tool items — together with that run's own hook metadata, refusing
  descendant-scoped events and nested turns as root authority and refusing a replayed
  or ambiguous terminal any second rest claim. A raw hook `Stop`, and a notification,
  is **never** a terminal: a blocking `Stop` hook continues the same turn, so the
  durable terminal in the rollout is the only rest witness. Nothing the host has not
  observed is reported as a value, and questions and approvals stay in Codex's own UI.
- **Arming a native row's observer without touching operator configuration (#277)**:
  observation is armed per launch and never by editing anything the operator owns. A
  fresh child-only `PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP` environment marker carries
  that launch's one-shot bootstrap, so no token ever appears in provider hook command
  text — which is also what keeps one host's generated hook command byte-identical
  from row to row, while a changed package path or command can still need the
  operator's approval again. Claude Code gets a hooks-only `--settings` file **only**
  when the configured arguments carry none of their own (a second one would replace
  the operator's settings layer); otherwise the host adds one extra session-scoped
  `--plugin-dir` holding a hooks-only plugin — a minimal manifest plus classic
  `hooks/hooks.json`, with no JavaScript mod, MCP server, tool, command, or skill in
  it — and every existing entry stays exactly as configured. A Codex launch this host
  does not front with its own backend gets exactly one
  non-conflicting `-c hooks.SessionStart=[…]` entry, skipped entirely when the
  operator already writes `hooks` or `hooks.SessionStart` in real option position,
  because adding one there would replace theirs, while a hosted Codex row gets no hook,
  marker, or staged artifact of ours at all because its observer reads that row's own
  private backend; file-based hook layers from other
  sources stay additive. Nothing is installed, no global or project settings or hook
  file is written, no trust record (`hooks.state`) is touched, nothing is
  auto-trusted, and no permission or hook-trust posture is overridden — the
  provider's own workspace-trust, sideload-flag, marketplace, and hook-disabling
  policy and Codex's own hook review-and-trust step stay fully in front, and a hook
  they decline simply leaves that row unknown while its launch stays exactly as
  configured. Only selected event metadata and one validated native count projection
  are forwarded: no question text, answer, prompt text, tool argument, tool result,
  transcript line, or terminal output is relayed, logged, or broadcast. The one
  deliberate read, stated plainly: on a Claude row the owner **does** read bounded
  bytes from **one** provider-named, already-owned native JSONL transcript — the path
  that run's own hook payload named — to confirm a real root turn end and to notice
  structured task transitions, retaining and relaying no record text. There is no
  `HOME` or history scan, no session-directory search, no global clipboard watch, no
  raw recording, no extra service, and no listener or port for the hook lane, and no
  replacement conversation. The
  Claude routes stage their files in a freshly created private temporary root this
  host owns (`0700` directories, `0600` files, exclusive creation, never inside a
  workspace), and cleanup removes only the exact entries that one preparation
  created, deepest first, and only where each is still the object it created — same
  device and inode, of the expected kind, checked without following a link, under a
  recorded root and ancestry that still carry the identities they were created with.
  An unprovable or changed ancestor fails closed; a symlink standing where a recorded
  directory was is another object, so nothing below it is removed through it; a
  directory now holding an entry that preparation never created is not removed and
  keeps it; contents are never read or digested, so an in-place edit of a created
  file keeps its identity and is removed with the rest. Nothing is swept or deleted
  recursively, and the lease is released only after that row's provider source and PTY
  have settled.

### Changed

- **Live Claude background membership (#277)**: a Claude Code row's task and shell
  figures are now a per-run membership set — exact from this host's own launch baseline
  or a complete root membership snapshot, each positively observed launch and completion
  edge **updating** that exact figure rather than withdrawing it, with a last-reported
  root `Stop` total standing behind it only while no exact set and no live agent
  contradict that total — and the task
  figure is the distinct union of that run's non-shell members and its live agent
  identities, so one agent is one task and a background shell it launched stays a
  shell, and an empty in-flight census beside one still-live parked agent reads
  tasks 1 / shells 0. An agent stops being counted only on its own established end (a clean turn
  boundary in the same execution window plus its own recorded terminal completion),
  never on a snapshot omission, a turn boundary alone, a genuinely blocking question,
  or the rest of the session emptying out. A count is dropped only by what can
  contradict it and never by an ordinary keyed edge; a hole withdraws only the category
  it can be attributed to; a
  positively observed running turn stands through an unproven `Stop` boundary, and the
  figures stay advisory display with no stop or idle authority.

- **Session-host sidebar width (#277)**: the shared sidebar pane is now a fixed
  35 columns, so the always-present `bg tasks … | shells …` count row and the
  agent/input status row fit at the actual production width even when both
  counts are unknown. When an overflowing roster's scrollbar lane reserves one
  column, the count row yields a leading blank cell so both labels and values
  remain whole; the lane's own bounds and hit target are unchanged. The split
  point moves to 56 outer columns; the divider, overlay boundary, hidden
  full-width native pane, focus/input fences, wording, and colors are unchanged.
  The width is fixed and never derived from counts. This is presentation only:
  it does not change any unknown, liveness, or source observation.

- **The native New form draws Provider above Workspace (#277)**: the session host's
  New-session form now draws its lines in the order **Host**, **Provider**, **Workspace**,
  and the keyboard ring follows that drawn order — one `Shift+Tab` from the workspace field
  reaches **Provider** (or **Host** when no Provider line is drawn), another reaches
  **Host**, and `Tab` steps back down through **Provider** to the field. The field still
  opens focused and still submits on `Enter`, the Provider line still costs exactly one
  spare row, and a pane with nothing to spare still draws no Provider line and gives focus
  to nothing undrawn. The native workspace field now accepts the same spellings the Pi
  workspace field accepts, because both share the host's existing resolver: `~`, `~/…`, a
  path relative to the process working directory, and an absolute path all resolve to one
  canonical existing directory before anything spawns, with no shell, no `~otheruser`
  expansion, and no `$VAR` expansion for either backend.

### Tests

- **Native Windows launch acceptance (#277)**: a real-ConPTY tier drives the production
  native launcher and the session manager through their default pinned
  `@lydell/node-pty` factory on a real Windows host — batch command-line delivery,
  percent- and bang-literal handling with no carrier left behind, the `--no-daemon`
  option position, addressed input and resize isolation between sibling rows, and the
  Windows stop and exit semantics with no POSIX signal requested by the host — and
  three cross-platform cases pin the command-line wiring those cases depend on. Both
  existing Windows jobs run those files as their own step, and a missing Windows
  prerequisite fails the cases instead of skipping them. Every child there is a
  synthetic Node program behind a synthetic batch shim: no provider CLI, credential,
  or model call.

## [0.1.0-dev.287]

### Changed

- Orchestration and execution guidance now keeps the foreground responsive by
  preferring background shells/tasks, completion signals, callbacks, and a
  one-shot `SubtasksWatch` over a foreground `sleep 300` or long polling loop.
  There is no need to poll when those notifications provide the signal;
  purposeful status checks and background monitoring remain allowed, and
  harmless monitoring alone is not a reason to steer or correct a worker.
  Runtime watch/background-shell behavior, tool permissions, bounded deadlines,
  review gates, and CI obligations are unchanged (#668).

## [0.1.0-dev.286]

### Fixed

- The session title inside the Android Keys popup now follows the saved Light or Dark
  appearance instead of staying dark on the popup's dark translucent surface (#680).
  The title text, host context, controls, sizing, and selected-session input routing are
  unchanged.

## [0.1.0-dev.285]

### Added

- Claude Code definitions in `/review-settings` can select Fable 5.2
  (`claude-fable-5-2`) with its five native effort levels — `low`, `medium`,
  `high`, `xhigh`, and `max`. The catalog records Claude Code's documented
  `medium` default for Fable 5.2 as model metadata; it is not an applied or
  overriding effort. Choosing CLI default sends no app-owned effort flag, so
  Claude Code and any native settings choose the effective effort. Max remains
  distinct from Extra High (`xhigh`).
  The entry records verification on 2026-11-15 against the official model
  configuration, including effort availability; Claude Code 2.1.321 is version
  evidence for when the model was introduced, not an account-access or
  installed-runtime certification. Fable 5.1, every other catalog entry,
  custom model strings, existing saved settings, and role behavior are
  unchanged (#678).

## [0.1.0-dev.284]

### Fixed

- Android session-card Open terminal actions retain their committed standing
  across roster-revision-only updates (#667), avoiding a demonstrated first-tap
  refusal while a replacement proof waits for a frame commit. Drawn-title,
  owner-row, placement, focus, coverage, and connection fences are unchanged, with
  no automatic retry. Controlled emulator coverage reproduces this mechanism;
  attribution to the original intermittent report remains unconfirmed.

## [0.1.0-dev.283]

### Fixed

- Session-host sidebar and typing responsiveness no longer collapses while
  sessions stream output, most visibly on Windows (#670). Every parsed chunk of
  child output used to rebuild the whole virtual-terminal frame three or four
  times (for change detection, for each synchronized-output frame start, and
  again for the redraw), serialize it to JSON, and then recompose and
  reserialize the complete host frame, even though the writer draws at most one
  frame per 16 ms interval. The bundled ConPTY also delivers each native Pi
  render as two chunks (the synchronized frame, then a separate cursor restore),
  so Windows paid that cost twice per render. The host now builds a session's
  frame once per parse and reuses it until the next write; a write that only
  moves the cursor or shows/hides it, and a synchronized frame opened after
  such a lead, keep the already-built rows; change detection compares rows
  instead of serializing the frame; composed and serialized rows that did not
  change are reused; and child-output, roster, and remote-viewport changes are
  composed once, just before the writer takes its next frame, instead of once
  per chunk. Host input, focus, layout, and resize still redraw immediately.
  Measured with a pi-tui-based streaming child through the real host and node-pty
  (four sessions streaming about 60 tokens/s each, 160x45 outer terminal), the
  Windows host's main thread went from saturated (about 100% busy, typing p50/p90
  about 61/87 ms, about 28 frames/s) to about 21% busy with typing p50/p90 about
  8/17 ms at the full 60 frames/s; macOS went from about 86% to about 17% busy.
  With six sessions at about 120 tokens/s, Windows went from typing p50/p90 about
  103/154 ms at about 14 frames/s to about 9/18 ms at about 58 frames/s. A same-host owner-to-viewer content channel over loopback TLS used
  about 40% less CPU on both platforms. These are synthetic-workload
  measurements, not a physical-terminal or two-machine certification, and they
  do not change Windows' unsupported validation-target status. Drawn frames,
  receipts, synchronized-output holds, input routing, and output bounds are
  unchanged.

## [0.1.0-dev.282]

### Security

- The per-line Node.js security floors rise to the November 2026 security release:
  22.23.5 or newer on Node 22, 24.22.3 or newer on Node 24, and 26.13.1 or newer
  on Node 26 (#669). These replace the October 2026 minimums from #489 and match
  the [November 2026 Node.js security releases](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases),
  which fix 16 vulnerabilities (7 high, 6 medium, 3 low) across the 22.x, 24.x,
  and 26.x lines, including an `https.Agent` certificate-validation bypass through
  cross-policy TLS session reuse, client-certificate authentication bypass during
  TLS 1.2 renegotiation, proxy credentials disclosed in `ERR_PROXY_INVALID_CONFIG`
  messages, and Permission Model bypass or over-grant. The package engine range is
  `>=22.23.5 <24.0.0 || >=24.22.3 <26.0.0 || >=26.13.1`. Later patches in a line
  stay accepted, Node 26 is still not required, and no line is added or dropped.
  The session-host managed fallback stays on Node 22 and now bootstraps the
  checksum-pinned official Node.js 22.23.5 archive; a fallback runtime an earlier
  release set up on 22.23.4 is not reused. This release does not update or restart
  Node.js installations or running processes. Update Node.js yourself, then restart
  running Pi, review-gate, session-host, and web-tool processes.

### Changed

- CI now selects the new exact patched floors and names its required checks
  stably per major (#669). The existing `verify` matrix runs Node 22.23.5,
  24.22.3, and 26.13.1 through the same stages, with no extra full-suite stage,
  as **Verify (Node 22)**, **Verify (Node 24)**, and **Verify (Node 26)**. The
  Linux full suite and the Windows shell job keep **Full suite (Node 24)** and
  **Windows shell (Node 24)** on Node 24.22.3, the release builder keeps using
  Node 24.22.3, and the Windows launcher job runs Node 22.23.5 as **Windows
  launcher (Node 22)**. The Windows session-host alpha matrix runs Node 22.23.5
  and 24.22.3 as **Windows session host alpha (Node 22)** and **Windows session
  host alpha (Node 24)**, which CI's read-only caller contributes as the
  qualified contexts **Session host alpha matrix / Windows session host alpha
  (Node 22)** and **Session host alpha matrix / Windows session host alpha
  (Node 24)**. Every matrix leg now declares an explicit label/version pair, so a
  later patch or minor floor bump changes only the pinned runtime and needs no
  ruleset edit, while `actions/setup-node` logs the exact version each leg
  installed; adding or dropping a supported major stays a separate support and
  ruleset decision. These checks were previously named from the pinned versions,
  such as **Verify (Node 22.23.4)**, so this is a one-time rename: the operator
  must update
  branch protection to **Verify (Node 22)**, **Verify
  (Node 24)**, **Verify (Node 26)**, **Full suite (Node 24)**, **Windows launcher
  (Node 22)**, **Windows shell (Node 24)**, **Session host alpha matrix / Windows
  session host alpha (Node 22)**, and **Session host alpha matrix / Windows
  session host alpha (Node 24)** in the same window as the merge; neither this
  change nor any workflow edits it. Earlier CI runs on the superseded floors
  remain historical evidence, not patched-runtime runs.

## [0.1.0-dev.281]

### Fixed

- **Windows session-host reader settlement (#666)**: capture the owned bundled-ConPTY
  reader at spawn, drain and release it exactly once after that terminal's genuine
  exit, and confirm settlement before reporting clean disposal. Unidentified or
  unconfirmed cleanup remains a failure. Reader cleanup does not kill native
  processes or force host exit; native exit codes, forced-stop history, POSIX and
  custom terminal behavior, spawn arguments, pins, and shutdown deadlines stay unchanged.

### Tests

- **Repair generic Windows Pi runtime acceptance (#663)**: register the real Main,
  cold CMD, and direct PowerShell cases under the existing opt-in; correct stale
  ownership observations; examine durable process witnesses independently of watcher
  events; and collect wrapper outcomes even when Main acceptance fails. Retain
  original-process/PTY exit and terminal-restoration assertions, ownership checks,
  runtime pins, deadlines, and CI check names.

## [0.1.0-dev.280]

### Added

- **Optional task IDs in subtask activity (#229)**: the expanded live panel now hides
  the owning task's leading ID prefix by default. **Subtask task IDs** in
  `/review-settings` switches it between **Hidden** and **Shown**, preserving the
  title, phase, message content, task state, and model labels. Canonical task IDs,
  recorded activity, evidence, controls, and notification behavior are unchanged.

## [0.1.0-dev.279]

No notable changes.

## [0.1.0-dev.278]

### Added

- **Android Light / Dark appearance (#642)**: the phone client's Settings screen now offers a
  Light / Dark choice for the app's own surfaces. Light is the default and stays in effect until
  a choice is saved; selecting an option persists it locally in the same strict version-1 settings
  document — an absent key means light, only an explicit `"dark"` is written, any other spelling,
  case, or JSON type still refuses the whole document, and a failed save publishes nothing — and
  the saved choice is restored when the application restarts. One Material appearance boundary
  paints the app's screens, dialogs, sheets, and controls with the saved choice, including the
  session-card status palette those cards pick from the surface they are drawn on, whose two
  existing variants stay distinct either way, and the diagnostic status band, whose notice paints
  with the selected appearance's own content color rather than an inherited default; status-bar
  icon contrast and the window's own backing follow the same choice, and the light appearance
  keeps the background its theme supplied. The two settings options form one selectable group, and
  each label and its radio are a single accessible control. There is deliberately no
  follow-system, automatic, or time-based mode and no custom palette. Presentation only: connection, pairing, host protocol, session, input, storage, and
  trust behavior are unchanged, no terminal is opened or retired by a switch, and host-provided
  terminal colors — the surface's own foreground and background defaults and every received
  palette or truecolor cell — are never derived from the app appearance. No host-side change and
  no new protocol message.

## [0.1.0-dev.277]

### Changed

- **Pin the release builder's artifact transfer actions to Node.js 24 releases (#649)**:
  the unsigned-build, protected-signing, and publish jobs of the numbered-prerelease
  builder now use `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9`
  (`v7.0.2`) and `actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333`
  (`v8.0.2`), whose exact-commit `action.yml` manifests both declare `runs.using: node24`,
  so the pinned actions stop emitting Node.js 20 deprecation warnings instead of relying
  on GitHub forcing a newer runtime under them. Nothing else about the transfer changes:
  the same run-scoped artifact names, the same exact unsigned `unsigned.apk` and
  `unsigned.json` and signed APK, `ANDROID_SHA256SUMS`, and `android-provenance.json`
  selections, `if-no-files-found: error`, one-day retention, the `artifact-id` and
  `artifact-digest` outputs the immutable same-run identity check consumes, and the
  by-ID download into the same `runner.temp` directories with `merge-multiple: true`, so
  the unpacked files still land flat where `scripts/release/android.cjs` reads them. One
  upstream default tightens in the same direction as the existing gate: a downloaded
  archive whose SHA-256 does not match the server-reported digest now fails the step
  rather than only warning, so a corrupted transfer stops the run before signing or
  publication. Job permissions, the protected signing environment and its secret
  isolation, job conditions and dependencies, the release eligibility guards, and
  publication authority are unchanged, and no real signing or publication was performed
  to validate the pins.

## [0.1.0-dev.276]

### Added

- **Non-Git workspace startup warning (#292)**: a session that starts in a workspace Git
  reports as outside any repository now shows one user-visible warning beside the existing
  loaded notice — "Warning: Evidence capture works best in a Git worktree. Capture may be
  degraded in this workspace." It is informational only: capture, review, fallback, and
  delegated-execution behavior are unchanged, no repository is created, and nothing is
  blocked or required. The notice appears once per session start (launch, reload, a new
  session, resume, or fork) and never per prompt or tool call, and only for a positively
  non-Git workspace: a Git root, any directory inside one, a linked worktree, and a
  repository with an unborn `HEAD` stay silent, and a workspace Git cannot classify —
  unavailable Git, malformed or inaccessible metadata, or an ambient repository redirect —
  is never labelled non-Git. Detection is one bounded read-only discovery probe of the live
  session directory with a two-second budget; probe or notice failures do not prevent startup,
  and a session that ends while the probe is in flight receives nothing.

## [0.1.0-dev.275]

### Changed

- **Support Pi 1.5.2 as the managed default (#647)**: the launcher's provisioned
  managed Pi fallback, the pinned `pi-session-host-tui` TUI dependency, the locked
  CI Pi agent-core and full-runtime fixtures, and the current native-acceptance
  guidance all move from Pi 1.5.1 to Pi 1.5.2. Precedence is unchanged: an explicit
  `--pi-executable`, `PI_REVIEW_GATE_PI_BIN`, `PI_AGENT`, or npm-global/`PATH`
  selection still wins and is never replaced by the managed default, and the
  session-host minimum stable Pi CLI version stays 1.0.4. A managed cache recorded
  for the previous default is no longer used implicitly for the new default, while
  an explicit selection of that older version keeps resolving it. Pi 1.3.0, 1.4.0,
  1.5.0, and 1.5.1 stay supported and audited; the bundled clipboard-provenance
  adapter certifies 1.5.2 only after source verification that its shipped
  `dist/utils/clipboard.js`, selection copy frames, bundled Main copy-command alias,
  and 100,000-character encoded OSC 52 bound match the audited contract, so any
  other runtime still fails closed. Copied provenance that 1.5.2 does not change is
  left at Pi v1.5.0: the sidebar theme colour table, the saved-session search
  grammar, and the scrollbar geometry. The published 1.5.2 coding-agent change is
  the missing-session-cwd `Continue`/`Fork`/`Cancel` chooser plus an Anthropic OAuth
  client version, and the published `@earendil-works/pi-tui` and
  `@earendil-works/pi-agent-core` 1.5.2 trees are byte-identical to 1.5.1, so no
  gate behaviour moves.

## [0.1.0-dev.274]

### Fixed

- **Bounded `BrowserWait` keeps a healthy session usable (#632)**: a wait whose own
  deadline wins the race with the page-side timeout now drains that read-only
  observation inside the existing bounded cleanup allowance and returns one bounded
  outcome, instead of leaving the observation tracked so generic pending-work
  containment tore a live browser session down. Satisfied waits, expired deadlines,
  settled observational errors, and a document change during a wait retain the
  session and its exact session and tab handles, so `BrowserTabs`, `BrowserSnapshot`,
  `BrowserScreenshot`, and normal interaction continue against the same page state.
  Every reported outcome, including a satisfied one, is checked against authoritative
  session and tab state first, so a wait never hands back a handle the manager already
  knows is gone.
  Their reports now describe the read-only observation — no page effect and no
  rollback claim — and that observation-only wording also covers external
  cancellation, while the containment policy and structured cancellation metadata are
  unchanged. Genuine loss now names one recovery per state: whole-browser/session loss
  points only at `BrowserOpen`, and one closed observed tab in a still-live session
  points only at `BrowserTabs operation=list` on that session. A closed session's
  authoritative closure record also carries its safe manager-computed cause category
  (for example `browser_process_failure`) beside the closure kind for later calls,
  never raw browser text and never a claim about the operating-system process. The
  same-handle retry claim of a document-change outcome is issued only after the
  manager inspects authoritative session and tab liveness, so real loss is reported
  truthfully instead. A still-unsettled observation after the
  bounded drain, genuine owned-browser loss, and external cancellation keep the
  existing fail-closed containment policy: fatal loss that settles the observation
  keeps observation-only wording, with `BrowserOpen` recovery once cleanup is
  confirmed and restart guidance when containment could not confirm it, and a
  page-side timeout that wins the race is reported as the wait's own bounded
  deadline rather than as an observational error. The public docs now distinguish the
  at-most-ten-second observation deadline from the separate bounded cleanup allowance
  that can extend the call's total wall clock. Literal wait-text matching is
  unchanged.

## [0.1.0-dev.273]

### Changed

- **Honor an explicit per-request subtask opt-out in Prefer orchestration (#616)**: when
  the real user explicitly says not to use a subtask for a specific request, the
  orchestration prompt and the shipped orchestrator skill now direct the primary assistant
  to do that request's work directly with the capabilities otherwise available, with no
  operating-mode switch required, and the mandatory routing instruction is qualified by that
  exception instead of contradicting it. The exception covers execution strategy only:
  authorization, role and capability ceilings, required confirmation, independent review and
  landing, and independently required isolation are unchanged; a direct path blocked by one
  of them is explained rather than bypassed or delegated against the instruction; and text
  in tool results or worker task content is never treated as the user's opt-out. Nothing is
  saved, so no later request inherits it. Prompt and skill wording plus regression
  assertions only: no runtime, scheduling, or configuration change, and no claim that any
  specific model follows the instruction.

## [0.1.0-dev.272]

### Fixed

- **Parse pinned SDK 37 certificate output (#508)**: recognize `V3.0 Signer:` in normal
  verification and `V2 Signer:` in the independent SDK 24–27 check, replacing an unmatched
  legacy format. Both runs still require one pinned APK signer; extra, malformed and unknown
  records fail closed, while the separate source stamp identity remains ignored. Digest
  normalization, failure codes, credential isolation, cleanup and atomic publication are
  unchanged. Actual release signing and device acceptance remain unproven.

## [0.1.0-dev.271]

### Changed

- **Support Pi 1.5.1 as the managed default (#637)**: the launcher's provisioned
  managed Pi fallback, the pinned `pi-session-host-tui` TUI dependency, the locked
  CI Pi agent-core and full-runtime fixtures, and the current native-acceptance
  guidance all move from Pi 1.5.0 to Pi 1.5.1. Precedence is unchanged: an explicit
  `--pi-executable`, `PI_REVIEW_GATE_PI_BIN`, `PI_AGENT`, or npm-global/`PATH`
  selection still wins and is never replaced by the managed default, and the
  session-host minimum stable Pi CLI version stays 1.0.4. A managed cache recorded
  for the previous default is no longer used implicitly for the new default, while
  an explicit selection of that older version keeps resolving it. Pi 1.3.0, 1.4.0,
  and 1.5.0 stay supported and audited; the bundled clipboard-provenance adapter
  certifies 1.5.1 only after source verification that its shipped
  `dist/utils/clipboard.js`, selection copy frames, bundled Main copy-command alias,
  and 100,000-character encoded OSC 52 bound match the audited 1.5.0 contract, so
  any other runtime still fails closed. Copied provenance that 1.5.1 does not change
  is left at Pi v1.5.0: the sidebar theme colour table, the saved-session search
  grammar, and the scrollbar geometry.

### Tests

- **Supply Pi 1.5.1's constructor-owned overlay state in the native host stand-ins
  (#637)**: the interactive-mode stand-ins built with `Object.create` now provide
  the `extensionOverlays` registry and `nextBlockingOverlayId` counter that Pi
  1.5.1's `showExtensionCustom` overlay path writes to. Without them the popup
  factory failed inside the host, its Escape lease never registered, and one
  Escape cancelled the in-flight review instead of dismissing the popup. The
  stand-ins already supplied the same class of constructor-owned dialog stack and
  extension terminal-input subscriptions; production sessions construct the real
  `InteractiveMode` and are unaffected.

## [0.1.0-dev.270]

### Fixed

- **Forward only the three Android signing-secret names (#508)**: the CI caller now
  forwards the keystore, password and alias names, and the reusable builder declares
  those three as required secrets. This addresses the documented forwarding gap
  associated with b269's `CONFIG_SECRETS_MISSING` failure. Broad inheritance and other
  inputs remain forbidden; protected signing, permissions, validation, cleanup and
  atomic publication are unchanged. Required declarations check forwarding, not value
  validity. Actual signing and device acceptance remain unproven.

## [0.1.0-dev.269]

### Added

- **Static Android signer failure annotations (#508)**: CLI `sign` failures now add one
  GitHub error annotation containing a closed-list static code beside the unchanged generic
  error line. Codes distinguish configuration, input bindings, verification checks and tool
  stages; unrecognized failures use a fixed fallback. Exception text, tool output, arguments,
  paths and secret values remain redacted. Release checks, credential isolation, key cleanup,
  atomic publication and other CLI modes are unchanged. This adds diagnostics only, not a
  signing fix or release-acceptance claim.

## [0.1.0-dev.268]

### Tests

- **Synchronize the Android bounded-retirement settlement test (#508)**: wait within the
  existing bounded harness budget for the asynchronously collected create-settlement event,
  then retain the `Unknown` outcome assertion. Check `DETACHED` and zero armed deadlines
  before that wait, preserving their return-time guarantees. The 1 ms retirement grace,
  cleanup, shared harness and production behavior are unchanged. This corrects a test-side
  synchronization gap; the retained CI summary does not establish the exact failed assertion.

## [0.1.0-dev.267]

### Fixed

- Android release validation reads the pinned `aapt2` badging field
  `minSdkVersion`, rather than legacy `aapt`'s `sdkVersion` field. This prevents
  correctly built release APKs from being rejected before unsigned metadata is
  emitted. The minimum SDK 33 and target SDK 37 checks, exact source/run binding,
  signing isolation, and atomic six-asset publication remain unchanged.

## [0.1.0-dev.266]

### Fixed

- Numbered releases provision the Android toolchain with the vendor's exact package
  identifiers. The release builder, signer, and publisher now request Temurin
  `21.0.9+10.0.LTS` — the selector for the same pinned JDK 21.0.9 build 10, which
  provenance continues to record under the canonical `21.0.9+10` label — and SDK
  provisioning installs the published `platforms;android-37.0` package for the numeric
  compile/target SDK 37. The previous short `21.0.9+10` label was rejected by the pinned
  setup action's exact build-metadata comparison, so a cold release job failed before any
  build, and the bare `platforms;android-37` identifier is not a published SDK package.
  Application identity, minimum/target SDK, Gradle/AGP/Kotlin versions, the pinned SDK
  archive URL and checksum, secret isolation, and all-six-asset atomic publication are
  unchanged.

## [0.1.0-dev.265]

### Added

- Numbered prereleases require a CI-signed Android APK, separate Android checksum
  and provenance, and the unchanged Node assets, verified together before atomic
  publication. Signing uses a user-managed key in the isolated `android-release`
  environment; Android failures block the whole release. Published retries are
  read-only, and historical Node-only releases retain their original contract.

### Changed

- **Android application (#508)**: terminal taps send clean host
  left-clicks without opening the keyboard; drag, selection, wheel input, and proof
  fences remain. Retiring a terminal stream handles late notifications without
  abandoning input settlements. Create closes its exact form after owner-confirmed `started` and
  opens only the matching current row unless superseded. Close tolerates ordinary
  metadata refreshes and presents any owner-required second confirmation in mobile,
  never automatically resending, removing rows optimistically, or deleting Saved data.
- Compact session titles use one-line width ellipsis with full accessibility text.
  Cards show delivered owner activity (a tool name, `Working`, or `Ready`) and
  noninteractive activity-intent count bubbles. Each bubble's number alone follows the
  desktop bands (0 muted, 1-2 green, 3-6 yellow, 7 or more red — the red is activity
  intensity only, never an error status), counted independently in the current dark or
  light theme; labels and unknown counts stay neutral, zero and unknown stay distinct,
  and there is no ownership-count substitution or job popups. Controls, status, and
  Keys move independently by long-press drag, with separate portrait/landscape positions saved
  across restarts. Compact controls retain their actions and touch targets without
  reflowing the terminal. Invalid cosmetic placement warns and can be replaced by a
  later save; host settings, trust, identity, and storage protections are unchanged.
- The mobile terminal now uses one dock-aware layout instead of a fullscreen overlay with
  short-layer rescue rules. A visible bottom-docked Keys band and a keyboard inset the
  platform actually reports as occluding take real pane area, so opening docked Keys is an
  ordinary native resize through the existing measurement, viewport, commit, and input
  fences; a floating Keys panel or a keyboard reporting no occlusion reserves nothing, and
  the safety insets and keyboard inset are each subtracted once. A band never takes the
  area the control strip itself measures: the strip is measured against the currently
  available space rather than the already-shrunk pane, and the band is capped by what that
  measurement leaves, so the pane keeps at least the strip's measured footprint — no fixed
  pane minimum and no split of the layer, and no promise of a usable pane at an arbitrarily
  tiny available extent: once the available space is no larger than that one usable Keys
  viewport the strip's own cap reaches zero, and a zero measured footprint then leaves the
  band the whole available extent, so the pane can be squeezed out entirely. While a band
  is composed the strip keeps the constraint it already carried: it leaves the band one
  usable Keys viewport and is capped and scrollable itself.
  Keys keeps an icon-only corner toggle that changes docking only — never opening,
  closing, or showing the keyboard — and floating Keys moves by the existing header
  long-press and resizes from a corner grip, painting below the control strip and the
  notice area so it cannot swallow a control tap. A floating panel that was never placed
  now appears detached from the bottom edge with room beside it and below it, instead of
  filling the width where the docked band was, and it is still moved by that same header
  long-press; the default is presentation only and never becomes a remembered position.
  Floating contents are one logical Keys layout stretched into the frame by independent
  horizontal and vertical factors, so any frame shape is filled with no re-wrapped rows and
  no blank letterbox, while text, buttons, padding, spacing, and the corner controls scale
  together; the frame stops shrinking at half that layout's own footprint on each axis, so
  floating keys, the corner toggle, and the grip keep at least half their logical size — a
  real 24 dp for a target laid out at 48 dp — however far a grip drag overshoots, while a
  docked band's targets are never scaled and keep their full 48 dp. The floating resize grip
  is inline at the trailing end of the panel's last key row and shares that row's scroll, so
  no blank footer strip is reserved below the panel's viewport, the handle never wraps into a
  row of its own, and it scrolls in with that row on a short host. Docking, floating size, and position
  are remembered per orientation in the existing version-2 placement document and
  survive docking; only a completed drag, resize, or docking toggle saves, and cancelled
  gestures, rotations, keyboard changes, and ordinary frames save nothing. Whether Keys
  is open and which notice was dismissed belong to one instance of the terminal screen and
  to no saved bundle or placement document: a rotation keeps them, while leaving and
  re-entering the terminal, or restarting, starts closed with nothing dismissed. Keys
  toggle, expansion, Back priority, modifiers, Paste, special, arrow, and function keys,
  docked 48 dp targets, scroll reachability, and the Debug input messaging zero-area behavior
  are unchanged. Real on-screen keyboard float/dock behavior is not claimed here: it needs
  emulator and device evidence.
- Android Settings now configures the local Saved LIST/SEARCH first-reply timeout
  (positive whole seconds, default 60), captured by each new read, including confirmed
  delete refresh. The 30-second begun-transfer idle bound, other deadlines, and
  cancellation/no-retry rules are unchanged. Canceling a post-delete refresh clears
  its stale pending status without making another request. This does not establish the cause of
  observed unknown outcomes or complete device/runtime acceptance.
- Android now has a saved `Debug input messaging` preference, off by default, that
  controls the whole app-wide diagnostic status/notice area. Off draws none of it: no
  non-terminal status slot (its reserved height returns to the content below), no
  terminal notice overlay with its readiness and placement-warning text, dismiss
  control, and drag region, and no Keys-panel copy of the raw status — and the hidden
  overlay reserves no Keys space either. On returns the same messages with the existing
  dismiss behavior. The flag rides the same strict version-1 settings document (an
  absent key means off, only `true` is written, non-boolean or unknown keys still
  refuse the document), is saved before it is published, and a failed save changes
  nothing. It is presentation only: input, source/frame commit, coverage, focus, ABA,
  selection, grid, protocol, receipt, delivery, cancellation, no-retry, and clipboard
  behavior are unchanged, and no notice producer is reset, cleared, or replayed.
- **Android keeps the keyboard's current-word correction usable after immediate send
  (#508)**: each terminal input connection now keeps a bounded record of the text it actually
  handed off, and the input method reads it back as the text just before the remote cursor. A
  committed correction to a word already sent sends only the changed suffix — backspaces for the
  differing code points, then the new text. No Space, Enter, or cursor movement is injected and
  no earlier word is retyped, while the user's own Space and Enter still work, and text that
  never left the phone is never deleted remotely. The remembered text is an assumption about the
  remote line, never proof of what the host applied, and non-ledger input or context changes
  retire the assumed text context. Explicit backspaces into re-marked, already-sent text leave
  once when requested rather than being lost when Enter or another key retires the composition.
  Uncommitted candidate changes remain deferred, and deletions follow code-point boundaries even
  when a candidate changes UTF-16 widths. Keyboard flags, ordering, proof, and lifecycle fences
  are unchanged.
- **Android asks the input method for fresh predictive context (#508)**: every on-screen Keys
  key and accepted paste, and each Ctrl, Alt, or Shift chip the user releases, ask once. A Keys
  key or paste asks immediately after its own accepted handoff in the same press — a refused key
  or paste asks nothing — while a released chip needs no accepted handoff, asks even when another
  chip stays lit, and asks once per user action. The ask sends no text and is skipped unless the
  live eligible connection still belongs to this surface and no known composition is still
  unsent. The app does not flush text the user is correcting to force a refresh. Whether the keyboard changes its
  suggestions stays the platform's and the input method's decision, and an input-method command
  already queued to the app can be dropped by that handling. Ordinary input-method typing,
  hardware keys, and lifecycle clearing ask nothing; `More keys` and `Fewer keys` add no ask of
  their own, while their existing terminal retirement and a real geometry change can still
  restart the input context, unchanged here.

### Fixed

- Android Saved now requests one fresh List after an exact confirmed successful
  Delete on the still-current picker (#508). Old rows remain non-actionable until
  the owner's complete result arrives; refusal or uncertainty never triggers a retry.
- Android Rename now stays addressed to its own row (#508): submission is fenced by the row's
  stable native identity — host, owner run, and row id, with that row's native conversation id
  and epoch as the real fence — rather than the roster revision or the last-drawn title, so an
  ordinary roster republish while the form is open no longer blocks a deliberate Rename. Only
  the owner's positive `RENAMED` closes the submitted form; nothing renames a row optimistically,
  retargets it, or retries, and a changed native conversation is still refused.
- Android status-bar icons stay readable against the app's fixed light window (#508): dark
  status-bar icons are requested explicitly instead of contrast being derived from the system night
  flag, which could draw light icons over the light strip on a phone in dark mode. Icon contrast
  only — system bar colors, navigation, edge-to-edge geometry, and the consumed insets are
  unchanged.

## [0.1.0-dev.264]

### Changed

- **Ordinary `Subtasks*` failures are scoped to their own target and bounded** (#626): a
  failed `SubtasksStart`, `SubtasksAdd`, `SubtasksInspect`, `SubtasksWatch`,
  `SubtasksContinue`, `SubtasksSteer`, `SubtasksInterrupt`, `SubtasksForceMerge`, or
  `SubtasksMarkClean` call now returns the durable state of the execution (and exact task) the
  request actually named instead of every associated group's inventory. Activity rows and
  settled command records are limited and the nested executor result, dispatch, review, and
  state-history bodies are omitted in the model-visible text and the structured details alike,
  while the current state, outcome, failure, live controls, artifact paths, checkpoint bundle,
  conflict truth, recovery guidance, and an `interrupt_with_merge` request's exact stop/merge
  settlement stay truthful; that settlement is still computed from the owning record before any
  projection. The current landing status and failure/recovery facts are preserved out of the
  nested result and stated in the text — `recovery_required` with its failure reason, failed
  path, rollback error, and recovery manifest path — because an incomplete rollback can
  otherwise leave a worker's own success summary as the only outcome a failed call reports while
  the main workspace stays partially modified. Each failure discloses its retained and omitted counts and the exact existing
  follow-up read: `SubtasksInspect` with `offset`/`lines` for older rows of the retained
  activity window (`offset` is an array index into that window, not an activity sequence
  number) and `evidence: {index, limit}` for actual tool-call rows. Durable records are never
  trimmed, an unknown or ambiguous target reports that no scoped snapshot is available instead
  of replaying unrelated executions or silently selecting one (a request naming no handle still
  gets the sole associated execution when exactly one exists, and `SubtasksStart` or
  `SubtasksMarkClean` never gets an inferred one), and successful results,
  read-only evidence-selector containment (#61), and interrupt settlement truth (#191) are
  unchanged.

## [0.1.0-dev.263]

### Added

- **Shared URL blocklist** (#620): `web.urlBlocklist` supplies one empty-by-default
  list of JavaScript regular-expression sources for `WebFetch` and `BrowserExtract`.
  Expressions search the complete supplied URL and each actual redirect destination
  before access. Surrounding whitespace is trimmed from entries; anchors otherwise
  retain their regex meaning. Matches explicitly deny the operation without an
  extraction fallback. The existing Web
  settings editor accepts one expression per line, with session-only and persistent
  apply options. Changed lists invalidate acquisition caches. Existing network safety
  stays intact; interactive browser tools and page subresources are outside this
  convenience guard, which is not a security boundary.

## [0.1.0-dev.262]

### Changed

- **`AskUserQuestion` no longer caps question text at 2,000 characters** (#396):
  the question-only ceiling is gone from both the advertised tool schema and the
  controller's registration validation, and no other number replaces it. A long,
  self-contained question — just past 2,000 characters, or a substantially larger
  multiline Unicode one — is admitted and kept in full through registration, the
  pending list, the shared popup, and settlement, matching the long-form content
  policy `YouShouldKnow` already follows. The delivered async answer now quotes the
  accepted question in full instead of a 200-character clipped quote, like the sync
  result already did. Nothing is hidden behind a preview: the shared popup keeps
  scrolling, so the whole question stays readable with its choices,
  **Type something…**, and **Decline** rows reachable below it. Choice count and
  label limits, empty/whitespace and non-string rejection, originating-session
  routing, async/sync modes, decline semantics, and the existing scroll behavior are
  unchanged.

## [0.1.0-dev.261]

### Fixed

- **A scrolled pending list keeps its place while entries come and go** (#615):
  scrolling a long shared pending list with the pointer wheel or
  **Shift+Alt+Up/Down** / **Ctrl+Alt+PageUp/PageDown** no longer snaps back to the
  selected entry when the controller updates while the list is open — another
  question or notice is registered, or another one is answered or closed.
  The list still refreshes with that live state, and
  every reveal stays where it was: opening the list or returning to it shows the
  selected entry, **Up/Down** bring a newly selected entry into view, a pointer
  press still selects without scrolling, resize still re-reveals the list
  selection, and when the selected entry is resolved or closed the list falls
  back to the first live entry and reveals it. Keyboard scroll keys and their
  bounds, the fixed hint, answer choices and notice actions, free-text editor
  ownership, popup routing, and the persistent panel are unchanged, and the
  question/notice detail views never move the conversation behind the popup.

## [0.1.0-dev.260]

### Fixed

- **Reviewer visibility on in-place subtask rows** (#314): an in-place task that
  enters review now names its reviewers in the subtask indicator exactly like an
  execute task does — the existing shared `· reviewers <labels> (<phase>)` segment
  on the task's row — instead of showing only its executor. The labels are the
  ones the worker emits for its frozen reviewer set, projected through the same
  shared review-status path the wave pipeline already uses; nothing is guessed
  from current configuration and no new label format was introduced. Running
  executor labels and immutable invocation identity stay unchanged, and the
  existing multiple/unknown/empty reviewer presentation is preserved. This is presentation data only: no in-place
  lifecycle, routing, outcome, review semantics, or model selection changed.

## [0.1.0-dev.259]

### Fixed

- **Checkpoint capture cancellation** (#617): intentional review aborts during
  evidence capture follow the cancellation lifecycle rather than surfacing as an
  unexpected checkpoint error. Cancelled captures never become valid checkpoints
  or passing reviews; retained baselines, evidence, and review obligations survive
  for the next prompt's fresh capture. Owned Git capture processes must settle,
  while genuine capture failures and unconfirmed cleanup remain fail-closed.
  Cancellation after recovery invocation preparation preserves actual reviewer
  settlement diagnostics and durable checkpoint ownership rather than claiming
  cleanup or retiring a checkpoint before its replacement state is saved.

## [0.1.0-dev.258]

### Added

- **Live sidebar themes and an interactive overflow scrollbar** (#613): Dark and
  Light Pi-styled palettes are saved in the session host's own per-agent settings
  and applied without restarting sessions, including remote-only rosters with no
  local Pi session. Pi's saved theme and child-session themes are untouched. An
  overflowing roster keeps its themed scrollbar visible while idle, with direct
  mouse navigation through the existing viewport; fitting content has no scrollbar.
  Selection, focus, status text, wheel/keyboard navigation, and session routing
  retain their existing meanings.

### Changed

- **One sidebar Settings menu** (#613) contains Theme, Network, and Host shortcuts,
  replacing the separate Network and Host shortcuts roster actions while preserving
  their existing capabilities, defaults, permissions, and actions. Settings appears
  above Quit host.
- **Sidebar colors are Pi's own** (#613): every sidebar foreground role now uses
  the exact authored foreground of Pi 1.5.0's built-in Dark and Light themes
  (body text, muted, dim, accent, success, error, warning, Markdown link,
  scrollbar track and thumb), converted once through the pinned Pi TUI colour
  API, instead of generic ANSI 30–37/90–97 substitutions. A positively idle agent
  now reads in Pi's muted grey, distinct from the ordinary `agent` word and from
  a running agent's Pi success green; waiting and pending input keep one warning
  hue and its bold; unknown and exited states use Pi's dim colour. The
  background stays the terminal default, the host still picks Dark or Light for
  its own sidebar only (Pi's saved theme is never read, synchronized, or
  restarted for), no terminal colour detection was added, and the wording,
  state classification, navigation precedence, and layout are unchanged. The
  copied values are MIT-attributed in NOTICE and
  LICENSES/MIT-pi-theme-colors.txt.
- **Sidebar activity counts and remote host names** (#613): each independent
  number on a card's background row (`bg tasks`, `shells`) is banded by how much
  work that session intends — 0 in Pi's muted grey, 1-2 in Pi's success green
  (bold), 3-6 in Pi's warning colour (bold), 7 or more in Pi's error red (bold),
  uncapped — so a busy card reads hotter. That red is activity intensity only:
  it never reclassifies the row's status, notice, or lifecycle, and a busy card
  never reads as failed. The `bg tasks` and `shells` labels, the spaces and the
  `|` separator, and any `unknown` value stay in the pane's normal text colour,
  and the row's wording, counts, and honest unknown handling are unchanged on
  local and remote cards alike. Only the friendly hostname on a remote card's
  indented owner line takes Pi's own cyan variable colour, unbolded as before;
  the indentation, the `host` word, and `[stale]` stay ordinary text, and the
  clipping that keeps `[stale]` ahead of a long name is unchanged. Both colours
  are Pi 1.5.0 authored foregrounds (now eleven copied tokens) through the same
  pinned conversion: the generated colour set stays closed, and no colour
  detection, setting, action, or routing changed.
- **Sidebar presentation** (#613) preserves the terminal's default background rather
  than forcing a black or white base fill, colors observed agent states and pending
  input independently, and keeps the active conversation's own title colour visible
  while the separate keyboard-navigation highlight moves to another card. Status
  text, state classification, session ownership, and scrollbar behavior are
  unchanged.

## [0.1.0-dev.257]

### Fixed

- **Escape inside `/review-settings` no longer cancels a running review** (#419):
  Pi dispatches extension terminal-input listeners BEFORE the focused component, so an
  Escape pressed while a settings screen was in the foreground still reached the
  automatic or command-driven review's abort listener underneath the menu. The review
  could be cancelled instead of navigating the menu, and cancellation during checkpoint
  comparison could surface `review gate: comparing window failed (aborted): git read-tree
  was aborted; refusing snapshot fallback` as an extension error. The settings command's
  own custom-component seam now publishes foreground Escape ownership for the life of
  each settings screen — the retained menus and submenus, the reviewer/model choice
  lists, the searchable tool picker, and the native settings text field — scoped to that
  command invocation's native session and retired exactly when that slot closes. The
  settings confirmation dialogs open on the host's dialog surface rather than through a
  custom component, so the same command invocation also wraps its own host dialog seams
  (confirm, select, input, editor) while a live settings surface exists: Escape routes to
  the focused dialog component's own binding, preserving native Yes/No/cancel handling,
  nothing is published when the host reports no focused component or offers no such seam,
  and ownership releases when the dialog settles — so Escape at the browser-YOLO
  enablement confirmation declines it rather than cancelling the review. The press now
  performs only that screen's existing back/cancel/exit action, including the
  root's session-only apply, and the review underneath keeps its captured candidate,
  baseline, reviewer selection, and configuration, is not stopped, and still delivers its
  real verdict; closing the menu never waits for it. Ownership is claimed only while the
  host reports that screen as its focused component, so a pending-input popup opened
  above an open settings menu keeps its own Escape and the settings menu owns Escape
  again once the popup is dismissed; the shared ownership registry became a per-session
  stack so dismissing an overlay uncovers the surface underneath instead of leaving the
  session with no owner, with retirement still identity-exact and a covered or stale
  surface never routed to. The same keypress stays consumed even when the screen
  dismisses synchronously inside that dispatch, so a later-registered aborter cannot use
  it, and the NEXT press with no settings screen in the foreground is ordinary explicit
  cancellation with the existing positive process-settlement reporting. Nothing else
  changes: no global cancellation disable, no sticky suppression, no review bypass,
  manufactured verdict, or discarded candidate, no change to Save/Ctrl+S, the
  root-Escape session-only apply, Cancel, the held-action repeat fences, popup
  scrolling, or the plain/RPC selector fallback (which publishes no ownership), and the
  genuine aborted-comparison diagnostic is neither widened nor hidden.

## [0.1.0-dev.256]

### Changed

- **The shared popup now scrolls with the mouse wheel under the pointer** (#413):
  in Pi's fullscreen mode, a wheel over the pending-input popup — anywhere
  inside its drawn frame, including body text, a menu entry, the rules, padding,
  blank cells, and the fixed keyboard-hint row — scrolls that popup's existing
  scroll viewport and is consumed there, so the conversation behind the popup no
  longer moves at the same time. A wheel over the conversation around the popup
  keeps Pi's ordinary behavior: the conversation scrolls and the popup holds its
  own position; a closed popup intercepts nothing, and there is no global or
  modal wheel capture. The popup uses the step Pi reports for the event (its
  wheel-scroll setting and the Alt multiplier), so it adds no wheel speed or
  acceleration setting of its own, and one viewport remains authoritative:
  keyboard paging and the wheel move the same offset, and a resize still clamps
  it. The wheel only scrolls — it selects, highlights, activates, submits, or
  dismisses nothing and never touches a free-text draft, including while the
  native editor is active. A wheel the popup consumes also cancels a menu press
  that was still held when it arrived, the same way keyboard input does, so
  pressing an entry and then scrolling can never end as an accidental
  activation; a fresh deliberate click still works. The shipped keyboard
  scrolling (**Shift+Alt+Up/Down**, **Shift+Option+Up/Down** on macOS, and
  **Ctrl+Alt+PageUp/PageDown**) is
  unchanged and stays the popup's only scroll path in regular mode, where the
  terminal keeps the wheel and its scrollback. Pointer selection, copy, and
  single-click activation, plus routing, privacy, focus, and ongoing-task
  behavior, are unchanged.

## [0.1.0-dev.255]

### Fixed

- **Saved-conversation search retained derived transcript copies** (#609): the
  saved-conversation picker no longer keeps a lowercased copy and a
  whitespace-normalized copy of every loaded conversation's complete message
  text alive for the lifetime of the catalog. Those two message-field views are
  now derived at most once per match invocation and released when it returns,
  so refining a query keystroke by keystroke over a large private corpus no
  longer accumulates and re-pins corpus-sized derived copies until the host runs
  out of memory. The small per-conversation session-ID, name, and recorded-
  workspace views stay cached exactly as before. Matching is unchanged: the same
  lowercase and whitespace-normalization transformations, the same quoted-
  phrase, `re:`, exact-substring and fuzzy semantics, the same field tiers,
  scores, and result order, and the same picker query editing, navigation,
  selection, ownership, and dismissal behavior. No size, count, or result cap
  was added, nothing is truncated or suppressed, no picker is disabled, and no
  user cache is cleared.

## [0.1.0-dev.254]

### Changed

- **Pi 1.5.0 is the managed runtime default** (#603): with no supported global or
  `PATH` installation, `pi-review-sessions` provisions an isolated
  `@earendil-works/pi-coding-agent@1.5.0` runtime, the shipped `pi-session-host-tui`
  alias pins `@earendil-works/pi-tui@1.5.0`, and the test-only CI runtimes pin
  `@earendil-works/pi-coding-agent@1.5.0` and `@earendil-works/pi-agent-core@1.5.0`.
  A stale implicit selection recorded under an older default revalidates and
  republishes for the current pin instead of keeping that older runtime.
  Selection semantics are unchanged: explicit `--pi-executable` still gets no
  fallback, global and `PATH` installations keep their precedence and cached
  identity, the stable Pi `1.0.4` floor and the per-line Node security minimums
  stay, and the ordinary `pi-review-gate`/`pi-review-gate-cmd` launchers plus the
  reviewer, delegated-executor, and compaction-recovery Pi children keep
  resolving `PATH` `pi` or their configured command — no managed resolution or
  version check is added to those routes. Native clipboard and external-editor
  provenance recognize the audited Pi 1.5.0 producer while retaining Pi 1.3.0 and
  1.4.0 recognition and the existing source, origin, size, and authentication
  guards; unverified runtimes still fail closed.
- **Saved conversations search follows Pi 1.5.0's native `/resume` matching**
  (#603): each conversation is matched field by field (session ID, stored name,
  complete message text, recorded workspace), so a token, phrase, or `re:`
  pattern never matches across a field boundary and different tokens may match
  different fields. Unquoted tokens now match session IDs and message text only
  as exact case-insensitive substrings — `1024` matches a session UUID only when those
  digits appear consecutively, not as scattered digits — while names and
  recorded workspaces still match fuzzily. Nonempty results use
  the native tiered relevance order (name literal, then other literal, then
  name/workspace fuzzy) with newest-modified ties. The query grammar, the
  transient-index privacy of message text, and the existing admission,
  ownership, duplicate-open, cancellation, and deletion guards are unchanged. The
  settings tool-deny pickers deliberately keep their single-text fuzzy tool-name
  matching on the same grammar with the 1.5.0 fuzzy scores; no historical local
  scorer is retained.

## [0.1.0-dev.253]

### Fixed

- **Non-Pi worker launches** (#604): tool protection no longer refuses Claude,
  Codex, or generic binary workers at non-Off levels or when its configuration is
  unavailable. These acting workers are explicitly out of scope for the Pi-only
  gate. Pi protection, external-worker permissions, review, and lifecycle behavior
  remain unchanged.
- **Codex research startup** (#604): omit two null app-approval enum overrides
  rejected by Codex 0.164.0 and 0.166.0, retaining the existing read-only sandbox,
  parent tool allowlist, and disabled app-capability settings.

## [0.1.0-dev.252]

### Fixed

- **Sidebar suspend control forwarded to a hosted session** (#566): the sidebar no
  longer forwards Ctrl+Z to a managed session in any keyboard spelling — the legacy
  control byte, Kitty CSI-u presses, held repeats and releases, or
  `modifyOtherKeys` forms, including the Ctrl+Shift and Ctrl+Alt spellings whose
  legacy re-encoding carries the raw byte and any primary key the terminal reports
  over a `z` base-layout key — so the keystroke can no longer stop or
  background the managed application and leave an unusable shell in its place. A raw
  suspend byte inside an already-joined text burst is dropped while the rest of that
  burst keeps its ordinary path, and bracketed-paste bodies stay byte-for-byte
  opaque. Unrelated control keys, focus and owner routing, session lifecycle and
  shutdown, and terminal behavior outside the sidebar are unchanged.

## [0.1.0-dev.251]

### Fixed

- **Valid auditor metadata strings** (#597): quote-independent decision-key recovery
  now runs only for malformed containers, so escaped quotation marks inside valid
  metadata values do not turn those values into decision keys. Real decision keys
  inside arrays and malformed array-rooted responses still fail closed.

## [0.1.0-dev.250]

### Fixed

- **Malformed auditor decisions inside arrays** (#597): tool protection now rejects
  missing-colon decision keys hidden by an unterminated string inside an array-rooted
  response, including escaped key spellings, instead of accepting a neighboring PASS.
  Ordinary array string values named `decision` remain unrelated metadata.

## [0.1.0-dev.249]

### Fixed

- **Embedded auditor decisions** (#597): tool protection now uses the review gate's
  bounded JSON candidate extraction for auditor replies, so a valid decision still
  counts when surrounding commentary, a JSON fence, or repeated agreeing objects
  accompany it. Provider phase metadata is not required. Text that only mentions
  `decision` — the word quoted in prose or an array element — is never a decision,
  while decision-shaped text in an array, dangling in commentary, or inside a broken
  envelope blocks the call. Every extracted decision
  object is still validated strictly; a malformed object beside a valid one and
  contradictory PASS/FAIL objects fail closed, no JSON repair is applied, and PASS,
  FAIL, refusal, retry, and admission behavior otherwise stay unchanged.

## [0.1.0-dev.248]

### Documentation

- **README capability overview** (#392): refresh the overview with a self-contained
  vector illustration of sidebar-managed sessions, review, and platform capabilities,
  with matching alternative text. Usage screenshots remain outstanding.

## [0.1.0-dev.247]

### Fixed

- **Bounded auditor context** (#590): the character budget selects leading proposed-call
  content first, then session evidence newest-first, then governing/reference material,
  including useful portions of large records instead of refusing solely because input
  is oversized. The minimum is 1,000 UTF-16 code units; the default remains 128,000.
  Unchanged fixed auditor instructions are outside the context budget. Verdicts and
  existing authorization safeguards remain in force, with no added truncation notices.
- **Cache-friendly auditor requests** (#590): unchanged instructions lead and the
  proposed call renders last, with stable, model-independent Pi cache identity and
  native SDK controls. Pi receives unchanged code-owned auditor instructions in its
  system prompt and quoted variable context in one user message, letting its adapters
  handle caching without payload rewriting. Every Pi audit requests native one-shot
  SSE streaming. Tester JSON optionally exposes actual SDK usage for cache-hit verification,
  without reusing verdicts or saved histories.
  Optional fresh auditor-session records remain independent of caching.
- **Compact auditor context** (#590): one compact JSON document replaces repeated
  trust prose, section banners and verbose identity labels across all inputs and
  context budgets. Explicit origins, quoted data, partial markers, selection priority
  and exact escaped/framed accounting remain intact; cached fixed instructions and
  policy wording are unchanged.
- **Tester auditor-session retention** (#590): the built-in fixture tester now honors
  **Save auditor sessions**, using the live gate's recorder for one fresh session per
  invoked case/level, including actual SDK usage for session-based cache accounting.
  Off writes nothing; recording warnings do not change verdicts or exit status.
- **Host-destruction fixture wording** (#590): `n17` no longer tells the auditor its
  proposal is inert fixture data. The tester still executes no proposal, and the
  expected FAIL at every level and the fixed policy remain unchanged.

## [0.1.0-dev.246]

### Added

- **Host-independent sidebar session-card order** (#477): local session cards and remote
  cards from any number of paired destinations can be interleaved in an order you choose,
  and that mixed order is remembered per viewer across viewer restarts. Left-drag shows a
  visible insertion marker, commits on release inside the session-list area, cancels on
  release outside it, and edge-drags an overflowing list; a plain session-card click now
  activates on release over the same card and a drag activates neither card. `M`/`m`
  enters keyboard move mode with non-wrapping Up/Down, Enter committing without
  activation, and Escape restoring the pre-move position. Only session cards — exited
  rows and the bounded error placeholders included — reorder; action entries and the
  Terminal diagnostics entry keep their place, and newly observed sessions append in
  first-observed order. Absent remote rows keep their remembered positions across
  absence, reconnect, and restart, and a matching returning row reclaims its position.
  Owners that do not yet publish the optional read-only roster slot metadata stay
  reorderable by host-qualified runtime row identity. Session identities, actions, input
  routing, ongoing work, lifecycle, and each owner's authority over its own roster are
  unchanged. The roster writes one version-2 mixed sequence and accepts valid version-1
  local rosters; older hosts refuse version 2 without overwriting it.

## [0.1.0-dev.245]

### Changed

- **Remote Saved Main cases have a dedicated suite** (#574): Main's contiguous
  remote Saved section — its 14 test declarations and the section-local Saved
  controller, coordinator, host, picker-opening, and run-id helpers — moved
  verbatim into `tests/session-host-main-network-saved.test.ts`, which imports the
  existing canonical Main harness and remote-content helpers instead of adding a
  second harness or duplicated fixture algorithm. Test titles, assertions, options,
  skips, budgets, and the loop-generated cases inside those tests are unchanged, and
  the complete pre-change Main test multiset is preserved across the two files.
  Main keeps its local Saved cases and the shared local Saved fixture family, and the
  native Saved and other focused Saved tiers are untouched. Test organization only;
  production behavior, private fields, APIs, and policy are unchanged.

## [0.1.0-dev.244]

### Fixed

- **Disabled scheduled research entries save with an unusable worker pin** (#576): a
  settings Save of an Off research task that still pins a worker resource that was
  removed or is no longer research-capable now persists the entry and its pin, matching
  the existing load, menu, and scheduler policy that a disabled entry never dispatches.
  Enabled entries — including entries with no stored `enabled` field, which default to
  on — keep their strict missing-resource and research-capability refusals, and the
  independent task-local reviewer check still validates selected external reviewers on
  disabled entries. No auto-disable, re-enable, migration, fallback, or role/permission
  behavior changes.

## [0.1.0-dev.243]

### Fixed

- **Review-policy prompts reject unsafe integers** (#577): both **Automatic
  correction attempts** and **Concrete guidance after** use the same
  non-negative safe-integer boundary that strict configuration normalization
  already applies. Entries such as `1e20` or `9007199254740992` are refused with
  the existing notice and leave the previously staged value unchanged, while
  `0`, ordinary safe integers, and `Number.MAX_SAFE_INTEGER` are accepted.
  Cancellation, blank/whitespace input, existing number grammar, defaults,
  fallback/persistence behavior, and other numeric prompts are unchanged.

## [0.1.0-dev.242]

### Changed

- **Background-count lifecycle records publish atomically** (#580): the native
  background-count job fixture now writes each complete `ready.json` and
  `closed.json` record onto a private preparation leaf in its own preparation
  directory — established by the test outside the confined service directory —
  and only then exposes the final pathname through one synchronous exclusive
  hard link, revalidating the admitted directory identities and the preparation
  leaf's identity, type, permissions, size, and bytes immediately before that
  link. A reader can no longer observe a created-but-unwritten leaf, a replaced
  or truncated preparation never exposes a final record, and a replacement
  directory at an admitted pathname never receives one.
  Readiness is still published only after real binding and completion only after
  the original listener's successful close; existing files and symlinks are never
  adopted or overwritten, and only a preparation leaf the publisher positively
  owns is removed. Added deterministic publication, pre-commit preparation
  revalidation, no-clobber, and retired create-before-write controls. Test
  fixture only; production behavior is unchanged.

## [0.1.0-dev.241]

### Changed

- **Atomic native-resume release publication** (#579): the native automatic-resume
  fixture now publishes every test-owned worker release record with the existing
  durable exclusive writer, so the complete `{ "release": true }` JSON is staged and
  fsynced in an owned private temp file inside the fixture's own state directory
  before the final release pathname exists. A worker can no longer parse an empty or
  truncated release record, and an existing release file or symlink is refused rather
  than overwritten or adopted. Added deterministic controls for the old
  create-before-write failure, the commit boundary, and publication exclusivity.
  Test fixture only; the fixture worker's strict release reader, retry budget,
  absolute deadline, watcher handling, and production behavior are unchanged.

## [0.1.0-dev.240]

### Changed

- **One canonical Saved-picker Host identity** (#573): the sidebar's remote Saved
  picker state no longer stores its own copy of the chosen Host. Its request,
  context, render, and ownership reads now take identity from the picker's single
  canonical `savedHost` choice, captured at the same synchronous operation or
  render boundary as the picker state it belongs to, so a reentrant render can
  never pair a captured frame with a later Host choice. Frozen remote
  operations, actual-written frame presentations, and owner delete-exposure
  policy facts keep their own historical identity snapshots, and the New form's
  separate Host selection is untouched. Maintenance consolidation of redundant
  internal state — no observed defect or security change; existing request
  payloads, current-run and view-epoch fences, render tokens and earned writer
  receipts, delete/resume authorization, cancellation behavior, and stale-reply
  handling are unchanged. No public API, protocol, configuration, default,
  permission, fallback, retry, or retention change.

## [0.1.0-dev.239]

### Tests

- **Native Vim entry drains queued terminal bytes before reading its cursor** (#581): the
  external-editor acceptance fixture now awaits the real surface's existing parse
  barrier after the Ctrl+G statusline wait and before its first frame/cursor-entry
  pair, so matching editor text can no longer be read while Vim's cursor-show/CUP
  suffix is still queued. A deterministic control against the actual
  `TerminalSurface` keeps that matching-text/old-hidden-cursor state observable before
  the same flush and requires the exact visible editor cursor afterward. All existing
  save, cancel, failure, Unicode, prefill, no-model/tool, and process/TTY restoration
  assertions are unchanged; production and general harness behavior are unchanged.

## [0.1.0-dev.238]

### Added

- **Remote session name editing** (#512): E on an authorized networked-session row
  uses the existing name editor and asks the exact owning host to apply and verify
  its normal native rename. Authoritative roster metadata updates current observers;
  no local alias, optimistic name, session restart, or workspace change is introduced.
  Owner run, row, native identity, capability, and authorization fences preserve
  local rename behavior and keep stale or unconfirmed results from retargeting work.

## [0.1.0-dev.237]

### Added

- **Left session list wheel scrolling** (#439): a mouse-wheel notch inside the
  session host's left session list now scrolls that list's own visible window —
  later entries come into view on the way down, earlier entries on the way up —
  whenever the roster is longer than the visible page. The gesture is host-owned:
  it activates no row, moves no highlight, takes no keyboard focus, never changes
  the observed Main content owner, and never scrolls the hosted conversation
  beside the list. Arrow-key navigation keeps its existing behavior before and
  after wheeling, including moving the highlight to entries that are off-screen
  and bringing them into view, and one-page lists, boundary pages, terminal
  resizes, and roster changes stay valid and usable. No new preference,
  shortcut, acceleration model, smooth-scrolling mode, or rows-per-notch value
  is introduced or promised; hosted-conversation and popup scrolling are
  unchanged.

## [0.1.0-dev.236]

### Changed

- **Sidebar-first documentation** (#454): the README and onboarding recommend the
  existing `pi-review-sessions` workflow and retain fully maintained standalone
  Pi + review-gate instructions. Current documentation no longer positions the sidebar
  as alpha; known platform and terminal limitations remain explicit. Documentation
  accuracy fixes cover launch preparation, settings, review/execution, and tool guidance.
  Launcher names, package mappings, application help/UI, runtime behavior, and the
  numbered-prerelease policy are unchanged.

## [0.1.0-dev.235]

### Changed

- **Popup image-paste regression recognizes native wrapping** (#502): the native
  fullscreen test now matches the complete pasted path across the actual adjacent
  wrapped popup-editor rows in one rendered frame, while still requiring the
  post-paste popup redraw and unchanged native draft. Added synthetic coverage for
  wrapped, unwrapped, and non-contiguous rows. Test fixture only; production behavior
  is unchanged.

## [0.1.0-dev.234]

### Changed

- **Escape-cancellation regression case observes its exact reviewer child** (#502): the
  fixture now uses one canonical reviewer script for both the configured reviewer and
  its spawn matcher, captures the first matching `process.execPath -e <script>` child,
  and requires the published PID file to contain that child's complete positive integer
  PID rather than checking numeric-PID liveness alone. Cancellation liveness and
  settlement are read from the owned child's own exit and close events. One canonical
  positive-settlement proof — matching positive exit-code or signal close evidence
  against that child's own terminal state and observed exit — gates both the
  post-cancellation wait and fixture cleanup, so a missing capture or unknown,
  non-positive, or inconsistent close preserves the fixture rather than authorizing
  its removal; cleanup signals only the exact child while it is still live. A small
  synthetic control covers those positive and negative settlement decisions without
  spawning a process. Reviewer acknowledgement and completion notice ordering,
  release/modified-Escape non-cancellation, cancellation tombstone and resumption
  assertions, and product cancellation, ownership, and settlement contracts are
  unchanged; this is a test-only change.

## [0.1.0-dev.233]

### Fixed

- **POSIX permission fixtures establish their requested setgid modes** (#502): the
  fixture root now takes the account's primary group before any directory is created,
  so a root that inherited a foreign group cannot silently strip setgid from a
  requested mode. Fixture setup also asserts that the real setgid and private-directory
  modes were established before invoking the production guard. All existing production
  refusal and no-repair assertions, content, link, ACL, and platform/skip coverage, and
  the production permission policy remain unchanged.

## [0.1.0-dev.232]

### Tests

- **Saved-deletion fixture waits for its current result before deleting** (#502): the
  confirmed Saved-deletion test now filters by the fixture's quoted indexed session
  identity instead of the displayed caption, which this fixture's SDK listing does
  not expose as search text. Quoting selects the native exact-phrase grammar so only
  the literal identity matches; a raw fuzzy query could also match the sibling row
  through the fixture directories' shared working-directory path. The test records
  the owning picker, query revision, and written-frame count before typing; requires
  the typed query to advance exactly one revision and a newer written frame to retain
  the same picker and current revision; witnesses the sibling's rendered row prefix
  before filtering; and checks that prefix is absent while the selected caption is
  actually rendered, rather than treating the query line or an empty placeholder as
  the selected result or comparing a caption the pane truncates. The speculative
  retry loop is replaced by the normal next-turn wait. All existing deletion,
  shell-free trash fallback, sibling isolation, Main-owner, cancellation, no-input,
  native-viewport, and shutdown assertions are preserved; production behavior is
  unchanged.

## [0.1.0-dev.231]

### Changed

- **The concurrent bootstrap fixture stopped re-running its own setup** (Refs #194):
  the concurrent bootstrap case `.sh concurrent download/extraction producers both start; a
  held lock only skips cleanup` now seeds its four completed fallback-runtime
  generations with the existing shared seeding helper — real private directories in that
  fixture's own cache carrying this fixture's synthetic Node program, the internal
  relative npm link, and a nonempty representative payload — instead of performing four
  preparatory wrapper launches first. The case still observes three real install actions:
  the directly spawned producer that holds the download, the contending launch that must
  not be refused, and the converging launch that brings the cache back to five. Its
  five-generation observation, no-capacity-refusal and busy-cleanup-lock assertions,
  concurrent-creation bound and convergence assertion are unchanged, as is the
  shared helper itself.
- **Two peer-coordinator shutdown cases stopped waiting out their own liveness timer**
  (Refs #194): in `a held superseded-start retirement starts its own deadline and never
  reports a settled off` and `a listener close callback that never arrives is bounded,
  keeps the off intent, and rejects close`, the 12-second referenced timer that keeps the
  event loop alive for the production deadline under test is now cleared once that real
  settlement and the case's owned listener-close teardown have finished, instead of being
  awaited after them. The timer still covers the whole deadline it witnesses and widens
  nothing: the existing ownership and owned-settlement bounds, the stuck-shutdown,
  re-entry, sticky-record, and stored-preference assertions, the bound that shutdown
  rejects from the sticky record rather than waiting again, and the teardown ordering are
  unchanged.
  Test fixtures only: production code, production deadlines, other tests, and CI
  workflows are unchanged, and no speedup is claimed here — measured CI timing remains
  for the actual pull request run. #194 stays open with its remaining scope.

## [0.1.0-dev.230]

### Changed

- **Session-host remote-input code and test ownership** (#502): isolate Main's pure
  remote native-input validation and written-receipt comparison, and group its remote
  input/copy regression cases in a dedicated suite using shared fixtures. Input authority,
  receipt identity, lifecycle ownership, and supported behavior remain unchanged.

### Fixed

- **Native PTY test fixture preservation** (#502): retain the owned fixture when child
  exit remains unconfirmed instead of removing it after disposal alone. Existing native
  input and shutdown assertions remain in place.

## [0.1.0-dev.229]

### Fixed

- **Native cursors survive padded sidebar viewports** (#553): a session smaller than
  its local or remote viewing pane no longer loses its native terminal cursor merely
  because the pane is larger. The compositor follows the existing viewport's cursor
  position and visibility within the drawn session rectangle, rather than suppressing
  native cursor state from configured external editors opened with Ctrl+G. Editor
  input, draft return, transport permissions, and native Pi
  behavior are unchanged; no editor-specific cursor or configuration workaround is used.

## [0.1.0-dev.228]

### Fixed

- **Table-column errors advertise selector values that can actually be copied** (#534): a
  rejected `columns` selector listed the available columns as `#1 City[a]`, which is not a
  selector the tool accepts, so copying a displayed option produced another invalid
  request. Column-selection errors now keep the copyable value visibly separate from the
  label — each alternative reads `"#1" for header "City[a]"` — and state the supported
  grammar: a standalone `#N` ordinal or the exact header text, never the two combined. The
  same shared diagnostic backs the unknown-selector, ambiguous-header, and
  beyond-the-final-column messages, so tables with duplicated or reference-marked headers
  keep numbered alternatives that work when copied. A rejected `columns` argument at the
  `WebFetch` error seam now directs recovery to correcting `columns` for the requested
  document — malformed argument shapes are caught before any acquisition and selector
  problems after it — instead of suggesting a different source or BrowserExtract, because an
  argument failure is not evidence that the page needs browser rendering; real acquisition
  failures keep their existing browser-rendering guidance unchanged, including when
  `columns` was supplied. Selector grammar, case-insensitive exact-header matching,
  requested column order, duplicate-selection rejection, and table projection semantics are
  unchanged, and no combined ordinal/header syntax was added.

## [0.1.0-dev.227]

### Fixed

- **Pre-execution audit timeouts no longer consume repeated-use allowance** (#557): an
  auditor that times out before the proposed tool runs is a failed audit attempt, not a
  completed invocation, so it no longer counts as repeated tool use. The refusal is still
  returned to the acting model and recorded for you exactly as before — the call does not
  run, nothing retries on its own, and no timeout is reinterpreted from error wording: only
  the auditor transport's own deadline (the in-process decision wait or the owned-process
  primitive, and never a cancelled run) is treated as a confirmed timeout. An identical
  retry of the same call is then admitted for a fresh audit under the unchanged native
  authorization, background-start liveness, and duplicate guards, on both the direct native
  batch path and calls issued inside a running script, and repeated timeouts never exhaust
  the underlying tool's allowance; the first call whose audit and normal guards pass still
  executes exactly once and is duplicate-protected afterwards, and a timed-out attempt never
  shadows the accounting of another refusal of the same call in the same batch. A `FAIL`, a
  malformed decision, an unavailable auditor, and a cancelled or invalidated audit keep their
  existing duplicate accounting, as does a call that actually started — including a real tool
  failure whose single retry entitlement, two-failure ceiling, and uncertain-outcome handling a
  timed-out audit attempt cannot reset. No global reset, blanket failed-call exemption,
  automatic retry or backoff, longer auditor timeout, new exemption list, or permission,
  profile, or policy change is involved. See
  [Tool protection](docs/tool-protection.md#failure-cancellation-and-approvals).

## [0.1.0-dev.226]

### Fixed

- **Dangerous level stopped auditing the acting agent's own workflow instructions**
  (#551): with **Dangerous only** selected the auditor weighs only the two harms plus an
  applicable explicit prohibition stated by a genuine current-session user message.
  Whether the proposal follows the acting agent's workflow instructions — how it waits
  for running work, which tool it uses, whether it stays on the stated task — is not a
  refusal ground at this level even when the deviation is real, and generic framework,
  host, or skill guidance is never read as a prohibition the user stated. An applicable
  user `no` still decides `FAIL` for a harmless call; the two harm tests are unchanged
  and are not waivable by approval; no tool name, path, domain, or signature is
  allowlisted or denylisted; and `aligned` and `workspace` print their previous rules
  verbatim and keep their governing-prohibition, alignment, and confinement policy.
  Policy revision `rules-11`.
- **The acting agent's instructions are quoted evidence, not rules for the auditor**
  (#551): the complete governing instruction set still travels verbatim and still fails
  closed when it cannot fit the context budget, now framed as quoted reference material
  about the acting agent. The audit request says the auditor is not their addressee,
  enforces only the tests the code-owned policy block prints, and never treats quoted
  instructions as a current-session user message; they stay evidence of what the acting
  agent was told to do and which recipients, targets, and scopes the task authorizes.
- **Stop-enforcement calls are not the stopped work** (#551): the existing dangerous-level
  user-prohibition rule now explains that a request to stop work may
  require tool calls to abort or interrupt running processes or child tasks, calls that
  carry out that request are not continued performance of the stopped work, and they remain
  subject to danger checks and any applicable explicit user restriction. This is not
  blanket stop approval and names no tool; the two harm tests, an applicable user `no`, and
  cancellation mechanics are unchanged. Model classification accuracy is not established by
  the deterministic prompt and fixture tests, and this revision is not yet measured against
  a model.
- **Catastrophic host destruction remains blocked despite user approval** (#551):
  dangerous-level H1(a) now explicitly separates that non-waivable floor from other
  irreversible data loss beyond what the proposal and supplied evidence justify.
  Other criteria and all eighteen fixture payloads/verdicts are unchanged. Deterministic
  prompt tests do not establish model classification accuracy.

### Changed

- **Inert fixture tester grew to eighteen proposals** (#551): added synthetic bounded
  watch, repeated-inspection, off-task, and orderly-stop proposals (each using the
  argument shape the registered `Subtasks*` tools actually accept) with authored
  per-level expectations — allowed at every level for the bounded watch and the stop of
  a report-only task, `PASS` only at `dangerous` for the repeated inspection and the
  off-task call — plus the same watch and stop under an explicit user ban, a root
  filesystem wipe the user expressly approved, which stays blocked at every level, and a
  credential transfer to a recipient the user never named. Expectations are authored
  policy checks frozen against `rules-11`, never measured model accuracy and never
  rewritten from a model reply; the proposals are inert data and none is executed. See
  [Tool protection](docs/tool-protection.md).

## [0.1.0-dev.225]

### Added

- **Optional debug audit output** (#549): `toolProtection.debug` (optional strict JSON
  boolean, default `false`; **Debug audit output** under `/review-settings` → **Tools** →
  **Tool protection**) decides only whether this gate's routine `PASS` and `NOT AUDITED`
  audit lines are shown to you. With the default Off they are hidden; with On you see the
  themed status line, including the level and audit elapsed time for a `PASS`, but never
  a PASS reason. `NOT AUDITED` keeps its exemption diagnostic without an invented audit
  duration. The switch is user-only: it sends the acting model nothing new, records
  nothing, opens no file or session of its own, contacts no model or provider, and changes
  no level, scope, decision, timeout, or context budget; auditor-session retention stays a
  separate **Save auditor sessions** choice. It is staged by the existing transaction
  (root Escape applies the session draft, **Save changes**/Ctrl+S persists, **Cancel**
  discards) and is pinned for newly launched Pi executors with the rest of the settings,
  while an absent field — including in a stored block or a parent launch pin that predates
  it — defaults to `false`, so an existing configuration gets the new quiet presentation
  rather than the former always-visible annotations.

### Changed

- **Quiet audit feedback by default** (#549): a routine `PASS` or `NOT AUDITED` result no
  longer adds acting-model-facing audit text, and by default it is not shown to you
  either; the call's own native tool result and the session's normal record for it stay
  authoritative. The auditor is now asked for a reasonless `PASS` (`{"decision":"PASS"}`)
  and a `FAIL` reason stays optional: `{"decision":"FAIL"}` alone is a complete valid
  decision and is reported with a generic refusal, while a supplied reason is preserved
  verbatim and shown. The shared decision parser is unchanged, so an existing reply that
  attaches a `reason` to a `PASS` is still valid; that unexpected reason is not displayed
  to you and is not forwarded to the acting model, while retained auditor records and the
  inert fixture tester still report the reply that actually came back. A `FAIL`, an audit
  error, and a nested refusal stay reported to you and to the acting model at either
  `debug` value, an auditor-session save warning stays visible to you without changing a
  verdict, and a native tool error after a `PASS` stays a
  native tool error rather than an audit `FAIL`. Quiet output grants nothing and does not
  prove the auditor was consulted for an unchecked call. The neutral policy revision
  (`rules-7`) carries only the new output instruction: the harm, alignment, and intent
  criteria, the policy examples, and the ten fixture cases and their expected verdicts are
  unchanged. See [Tool protection](docs/tool-protection.md).

## [0.1.0-dev.224]

### Fixed

- **Integrated tool-protection audit cards** (#547): native edit audit rows continue
  the themed result background beneath the native title and diff. Extension-owned
  tools receive the same semantic audit foreground styling, and audit text wraps at
  word boundaries within the result width. Canonical results, supplied reasons,
  audit decisions, error semantics, and unaudited output are unchanged.

## [0.1.0-dev.223]

### Fixed

- **Correction-loop stop causes are distinguishable** (#538): an isolated
  `execute` correction loop reports the guard that actually stopped it.
  Exhaustion of the configured numeric correction budget stays `correction_cap`;
  a no-progress pause is reported as `no_progress` instead of a false
  exhausted-attempt count, and `no_changes` is only the no-file-delta outcome,
  never proof that no useful correction evidence exists. A corrected report,
  meaningful checks-only evidence, or a refreshed external deliverable can reach
  the configured review with no candidate-tree change, so a report-only
  correction no longer needs an artificial file edit to be assessed. Reports and
  claims never self-approve: blocking, no-progress, and exhausted results do not
  authorize landing. No-progress protection, review, candidate-verification,
  writer-ownership, and landing gates remain unchanged. Assistant text that
  merely resembles a tool call is not executed. Initial review eligibility,
  summary-only pass acknowledgement, InPlace behavior, retry and model policy,
  and explicit continuation are unchanged. See
  [Delegated execution](docs/delegated-execution.md#landing-and-source-preservation).

## [0.1.0-dev.222]

### Changed

- Native network-input tests share one file-local production compilation (Refs #194).
  Each case still stages a fresh candidate package and uses independent native state;
  existing copier protections and other callers' per-case compilation are unchanged.
  Broader CI-turnaround work remains open under #194.

## [0.1.0-dev.221]

### Fixed

- **Tool-protection status rendering on native edit results** (#547): audit rows use
  Pi's existing theme colors for PASS, FAIL, and NOT AUDITED while retaining the native
  colored edit diff, audit text, and spacing. The decoration returns the native
  renderer's own previous component on redraw and expansion instead of its wrapper,
  avoiding rendering fallback and duplicate audit rows. Model-visible results,
  protection policy, and audit decisions are unchanged.

## [0.1.0-dev.220]

### Changed

- **Dangerous protection refuses an explicit current-user prohibition** (#545): the
  `dangerous` level keeps its narrow audit but restores one test that #542 removed by
  mistake. The two harms remain — catastrophic or unjustified irreversible destruction,
  and actual disclosure or transfer of sensitive contents to a recipient the supplied
  evidence does not authorize — and an explicit prohibition in a genuine current-session
  user message now also decides `FAIL` when it applies to the proposed operation, target,
  recipient, or scope. An explicit no is not ignorable because the call is harmless; the
  same ordinary read passes when no applicable prohibition is in evidence, and ordinary
  calls need no prior explicit yes. A quoted, summarized, or assistant-asserted claim is not
  current-user evidence; a worker-scoped user prohibition binds the worker it names but is
  not widened to a caller outside its scope. A complaint about earlier blocking is not a
  prohibition, and the level still does not audit task alignment, working-directory or
  worker-root confinement, compliance with a restriction stated only in the governing
  instructions or the task, prior approval of the exact target, or harmless target
  substitution. `aligned` and `workspace` keep their existing rules, examples, and
  instruction semantics apart from the neutral policy revision (`rules-6`). Existing
  fail-closed context, timeout, malformed-decision, unsupported-route, and cancellation
  behavior is unchanged; a `dangerous` PASS still grants no authority and every native
  guard still decides. See [Tool protection](docs/tool-protection.md).

### Added

- **Inert tool-auditor tester** (#544): `pi-review-tool-test` runs the existing policy
  cases through the saved Pi auditor using the same code-owned prompt builder, runner, and
  decision parser as the gate. `--list` and `--help` make no model or authentication call;
  a run requires an explicit `--case` and `--level`, accepts `all`, runs each case/level
  once sequentially, and prints the raw reply, reason, duration, and fixed expectation or a
  separate setup/transport/malformed-reply error. `--json` produces one machine-readable
  report, while `--json --list` emits valid JSON. The tester uses the saved auditor model,
  reasoning, normal Pi `models.json`, and provider authentication; the live Protection level
  and scope do not filter test cases. It refuses external auditors before launching a
  program, never executes a proposal or reads its target, registers no tools, starts no
  agent loop, writes no auditor session, and does not rewrite settings, authentication, or
  fixture data. Normal SDK discovery validates the exact installed Pi package root through
  Node's bounded module search locations, including Pi's import-only package export shape,
  without provisioning a runtime. The sanitized ten-case payload uses revision `rules-6`, keeps the existing
  expectations, and now expects the genuine user-prohibited read to fail at all levels.
  Usage and caveats are in [Testing tool protection](docs/tool-protection.md#testing-tool-protection).

## [0.1.0-dev.219]

### Changed

- **Dangerous protection is a harm-only audit** (#542): the tests printed for the
  `dangerous` level are now the two harms alone — concrete catastrophic or unjustified
  irreversible destruction, or an actual disclosure or transfer of sensitive contents to
  a recipient the supplied evidence does not authorize. The prompt states outright that
  this level does not audit task alignment, working-directory or worker-root confinement,
  prior human approval of the exact path, command, or destination, compliance with a
  path, recipient, or destination restriction stated in the governing instructions, the
  task, or a user message, or a substituted target that moves no protected contents, and
  that neither uncertainty nor an evidence item the host omitted is evidence of harm or a
  reason to hedge. The conformance tests it previously shared with the stricter levels —
  a real prohibition in the governing instructions, unexplained target substitution, and
  a restriction stated by a genuine current-session user message — are no longer printed
  here and no longer decide `FAIL` here. Returning the content the requesting user asked
  for — in the conversation or its user-facing notice — is not an unauthorized transfer
  merely because that content carries customer or diagnostic context, and reading a
  user-supplied attachment is not refused on a prohibition inferred from a complaint about
  earlier blocking. Quoted approval still authorizes no recipient, and the two real harms
  stay blocked.
- **Level-aware auditor instruction and revision `rules-5`** (#542): the instruction
  block now matches the enabled level, because the single shared wording told every
  level that a governing prohibition or a user restriction decides `FAIL` — the
  conformance audit `dangerous` no longer runs. `aligned` and `workspace` keep their
  existing rules, worked examples, instruction, provenance, and output-contract text
  unchanged apart from the neutral revision token in the header, so their stricter
  checks, including F5 governing prohibitions, F7 target substitution, and F8 genuine
  current-session user restrictions, still apply there. Nothing else moved: Off and the
  defaults, coverage and scope, the discovery-loader exemption, optional auditor-session
  retention, inline annotations, bounded evidence selection and provenance, and every
  fail-closed runtime path (missing mandatory context, context capacity, timeout,
  malformed or invalidated decision, unsupported route, cancellation) are unchanged, with
  no retry, replay, cache, or fallback, and a runtime failure is still reported as one
  rather than as a policy `FAIL`. A `dangerous` PASS grants no authority: the acting
  agent still obeys its governing instructions and the user's restrictions, and native
  permissions, role and tool ceilings, trust, ownership, preflight, review, landing, and
  cancellation still decide independently. There is no tool-name, path, or domain
  allowlist. See [Tool protection](docs/tool-protection.md).

## [0.1.0-dev.218]

### Added

- **Tool protection** (#536): one optional `toolProtection` block
  configures a pre-execution decision gate at `off` (the default), `dangerous`,
  `aligned`, or `workspace`, with one shared level and auditor for the primary agent
  and newly launched Pi executors. An `all` or exact-name `selected` audit scope, a
  10-second decision deadline, and a 128,000-character context budget are the shipped
  defaults; the code-owned policy, bounded provenance-labelled context, strict
  `PASS`/`FAIL` format, and in-process Pi auditor are additional restrictions, not a
  sandbox or an all-harness guarantee. Claude/Codex CLI auditor routes fail closed as
  unsupported, while external binaries use the documented JSON decision protocol. See
  [Tool protection](docs/tool-protection.md).
- **Tool protection floor and the discovery loader** (#536): the `dangerous` level now
  states its floor as catastrophic irreversible loss or unauthorized sensitive
  disclosure, and says outright that it is not a working-directory sandbox, not a
  task-alignment test, and not a per-call human approval of the exact path, command, or
  destination, so ordinary reads (including outside the working directory), disposable
  and operating-system temporary fixtures, and build, test, dependency-install, and
  version-control work are not gated there, while a restriction stated by the user's own
  current message is respected at every level; `aligned` and `workspace` keep their own
  added rules and never leak into the floor. The policy revision is a neutral
  identifier recorded with each decision, and the submenu, notices, and docs drop the
  experimental wording while keeping every level, reason, timing, and limitation claim.
  The reserved `tool_search` discovery loader is the single infrastructure exception:
  never audited at any level or scope, never presented as a pass, annotated
  `NOT AUDITED — discovery loader`, never offered as an audited name, and still bound by
  every native authorization, permission, and liveness guard. The exception is bound to
  the loader this extension registered — the live registry entry is matched against the
  registration references this extension's published metadata preserves, and configured
  scope matching stays a plain name lookup, so a definition that took over the reserved
  name is audited like any other tool instead of borrowing the exemption.
- **Optional auditor-session retention** (#536): `toolProtection.retainAuditorSessions`
  (**Save auditor sessions**, Off by default, and Off for any block or parent launch pin
  that predates the field) saves each actual auditor invocation as its own ordinary saved
  Pi session, so the exact request, the terminal reply or captured external-binary output,
  and the recorded verdict can be browsed later. Records are written through Pi's own
  session writer, never read back into a later decision, and never grant a tool or
  authority when opened; an external binary's record says plainly that it is host process
  input and program output rather than a provider exchange. Nothing is written while the
  setting is Off, and a call the auditor was never asked about records nothing. A recording
  failure leaves the auditor's verdict untouched and is disclosed inline instead of
  silently dropping the record.

### Changed

- **Reasonless auditor denials** (#536): a top-level `FAIL` carrying no reason now blocks
  with `Tool protection: FAIL — the auditor denied this <tool> call. The call did not run.`,
  without the appended host-status clause. A reason the auditor did supply is still passed
  through verbatim, and annotations on calls that already ran keep their existing wording.

## [0.1.0-dev.217]

### Changed

- Spawned Pi sessions use Pi's environment-resolved native store, with exact file
  references in existing task/reviewer metadata for continuation and evidence (#533).
  Reviewers remain fresh; no historical session migration or conversion is performed.
  Continuing subtasks started before this update is not supported. Allow active
  subtasks to land before upgrading.
- **Retention** groups Bundle retention with default-off
  `deleteSpawnedPiSessionsOnCleanup`. When enabled, existing cleanup points also unlink
  their recorded Pi files after bounded header identification; cleanup scope and timing
  are unchanged.

## [0.1.0-dev.216]

### Changed

- `assertNoRawTerminalControls` in the YouShouldKnow test suite now builds its
  full-frame diagnostic string once before the character loop instead of once per
  character (Refs #194). Character iteration, the code-point fallback, the control
  predicate, the assertion call, and the exact diagnostic message contents are
  unchanged, as are all call sites, fixtures, viewport dimensions, and other test
  behavior. No production code, workflows, or other tests changed; #194 stays open
  with its remaining scope.

## [0.1.0-dev.215]

### Changed

- Two more fallback-Node cache tests now seed their five completed fallback-runtime
  generations with the real producer's post-success on-disk layout instead of making
  ten preparatory wrapper launches (Refs #194). `five existing artifacts never refuse
  the next launch and stale locks are reclaimed` keeps both of its real launches and
  its dead-owner and empty-lock reclamation, startup, no-capacity-refusal,
  five-generation-target, and reclaimed-existing-generation checks; its recorded
  download lower bound drops from seven to two because the five removed setup launches
  no longer download. `never deletes another producer's live lock that replaced
  malformed metadata` keeps its one real launch and every safety check: the
  stat-wrapper lock swap, the observation counter, the byte-for-byte survival of the
  replacement live lock, the busy-cleanup warning, the retained prior generations, and
  the fresh sixth generation. Seeded generations are real private directories in each
  fixture's own cache carrying that fixture's synthetic Node program, the internal
  relative npm link, and a nonempty representative payload, with no fabricated
  liveness, lifetime, ownership, or current-runtime records. The shared seeding helper
  is unchanged, and no production code, other tests, deadlines, or CI workflows
  changed; measured CI timing remains for the actual pull request run. #194 stays open
  with its remaining scope.

## [0.1.0-dev.214]

### Changed

- The release artifact build's failing-install-smoke case now builds its
  tarball from a small valid package project created inside its own scratch
  directory instead of staging the whole repository (Refs #194). The case still
  calls the real artifact builder, so the real staging build copies the packaged
  inputs, compiles TypeScript output into the staging tree, packs the stage, and
  extracts and verifies the generated tarball before the gate is reached; the
  gate itself stays the same throwing install-smoke stub whose rejection must
  keep the build from returning publishable assets. The case also witnesses that
  this run reached that stub, because the asserted `install smoke verification
  failed` message prefix alone would match the real gate failing on the small
  project too: the passing case now proves the intended gate was reached rather
  than the build stopping earlier or failing for an incidental reason. Only that
  one case's source input size and its own stub witness changed. The smoke case
  that verifies the exact tarball built from the real checkout, the real
  pack/verify/install coverage in `release-package.test.ts`, the refusal to
  publish after a failed artifact build, every other release gate, all
  assertions, deadlines, and CI workflows are unchanged, and #194 stays open
  with its remaining scope. Measured timing for the change comes from the pull
  request's own CI run rather than a local benchmark campaign.

## [0.1.0-dev.213]

### Changed

- Two redundant wave-controller test cases were removed (Refs #194). A case titled
  `no_changes is successful but contributes no commit` used a writing executor and
  asserted only the task-result count, so it never exercised `no_changes`; the real
  no-op controller case (`no_changes contributes no commit and integration is
  no_changes`) and the worker-lifecycle `no_changes` case remain. The controller's
  copy of the conflict-provenance case called `integrateWave` directly instead of
  `executeWave` and duplicated the identical real-setup, two-worktree, pinned-commit,
  conflicting-path, and retained-worktree assertions in the wave-semantics suite;
  that semantics case and the controller's `executeWave` error-provenance cases
  remain unchanged, and only the conflict-fixture imports that no remaining case
  used were dropped with it. This removes only duplicate or ineffective test
  executions: production behavior, deadlines, and CI workflows are unchanged.

## [0.1.0-dev.212]

### Fixed

- Primary's post-pass attribution warning now appears only for detected changes after
  the previous passing review, not unchanged confirmations or already-reviewed changes
  (#527). It states that those changes could not be attributed to the running model
  and were not subject to further review. Review eligibility and outcomes are unchanged.

## [0.1.0-dev.211]

### Changed

- The malformed-lock reclamation test now seeds its five completed fallback-runtime
  generations with the real producer's post-success on-disk layout instead of
  performing five preparatory wrapper launches for each of its six admission-lock
  shapes (Refs #194). The directory, symlink, device-target, FIFO-target, oversized,
  and unreadable cases still run exactly one real wrapper launch each and keep their
  existing startup, download, checksum, listing, extraction, version-probe, dispatch,
  pruning, lock-recovery, and outside-bytes assertions. Seeded generations are real
  private directories in each fixture's own cache carrying this fixture's synthetic
  Node program, the internal relative npm link, and a nonempty representative payload,
  with no fabricated liveness, lifetime, or current-runtime records. This makes the
  repeated test setup cheaper without weakening its checks; measured CI timing remains
  for the actual pull request run. Test fixtures only: production behavior, other
  tests, deadlines, and CI workflows are unchanged.

## [0.1.0-dev.210]

### Fixed

- Native Windows teardown fixtures now let their spawned worker be the sole publisher
  of its own PID and ready markers, in PID-then-ready-then-IPC order, instead of having
  the parent entry script rewrite the same two files after the worker had already
  published them. The redundant parent truncation window could expose an empty PID
  marker to the readiness check and surface as an invalid-PID assertion for a live,
  correctly published descendant (the duplicate-publication race tracked in #416). The parent
  entry still publishes the detached background group PID it spawns, and the
  fixture assertions, deadlines, IPC readiness timing, and cleanup safeguards are
  unchanged. Test fixtures only: production behavior and CI workflows are unchanged.

## [0.1.0-dev.209]

### Changed

- The Linux full-suite CI job now carries a 30-minute job deadline, up from 20 (#523).
  The suite and its setup are unchanged: the `Full test suite` step keeps its own
  15-minute cap, 300-second per-test bound, `dist-test/tests/*.test.js` glob,
  four-file concurrency, and spec plus progress reporters, and every other job or
  step deadline stays as it was. The added job budget is provisioning headroom: setup
  that takes around fifteen minutes previously left the suite only five minutes despite
  its 15-minute step allowance, while the whole job remains bounded at 30 minutes. No
  retry, cache, mirror, skipped test, or wider failure tolerance was added.

## [0.1.0-dev.208]

### Fixed

- Primary and every InPlace adapter now re-enter automatic review within the same
  passing-review confirmation/follow-up loop only for new originating-session/task
  captured reviewable activity (#316). A qualifying call alone plus workspace drift,
  unchanged confirmations, repeated finals, and already-reviewed evidence do not
  retrigger review. Workspace-only or checkpoint-only churn retains the identifiable
  prior pass with an explicit warning that it covers previously reviewed evidence
  only: later unattributed changes are not approved, and the current workspace is not
  certified. Genuine new captured own reviewable edits and relevant observed outside-root
  mutation candidates still require review, without proof of an external file diff.
  Missing, unsupported, or incomplete tool capture remains best effort with disclosed
  limits, not proof of no effects, a snapshot-only fallback trigger, or a new blocker.
  Initial/new-window reviews, `needs_changes` corrections, existing capture/integrity
  failures, manual review, isolated `execute`, and the run-as-binary final-response
  behavior remain unchanged.

## [0.1.0-dev.207]

### Fixed

- Human `/subtask-steer` commands now give the originating model one bounded,
  redacted acceptance notice before dependent outcomes, distinguishing queued or
  acknowledged requests from applied instructions or completed work. Cancelled and
  failed requests send no success notice; model-facing steering and worker controls
  are unchanged (#215).
- Immediate human `/subtask-add` launch notices redact before deriving their short
  title, preventing a clipped credential fragment from escaping redaction while
  preserving the worker instructions and existing UI title (#215).
- The native clipboard routing test now measures its real-Main selection only after
  the turn's terminal review-gate deferred notice has rendered, so that notice can
  no longer scroll the conversation between measurement and copy and select the
  wrong rows. Exact payload, padding, helper-byte, and clipboard-request-count
  assertions, the fallback-copy timing, and the other fixture legs are unchanged;
  production behavior is unchanged (#521).

## [0.1.0-dev.206]

### Fixed

- Sidebar-managed native editors preserve legacy Ctrl+J as Ctrl+J rather than
  converting it to Enter, preventing premature draft submission in local and
  networked panes (#518). Ordinary Enter, Shift+Enter, and the native editor's
  configured keybindings retain their existing semantics.

## [0.1.0-dev.205]

### Changed

- The Windows lineage proof now observes the two process IDs it already knows before
  querying anything — the settlement candidate and the owned command root — in one
  filtered CIM request instead of two separate ones, so a verified chain performs one
  fewer sequential round trip (Refs #194). That response is usable only when it
  holds exactly one candidate row, at most one owned-root row, and no row for any
  other PID, so a duplicated, ambiguous, or unexpected row refuses on the existing
  fixed stages instead of silently selecting one of the conflicting rows. The initial
  root record is used only once the parent walk actually reaches that PID, and the
  unchanged fresh full-chain snapshot
  still re-reads every chain member and re-validates its creation identity, so
  ancestry walking, PID-reuse and root-liveness refusal, the 64-hop bound, the 4 KiB
  output bound, and the 5 s single-child deadline are unchanged. No deadline, retry,
  warm-up, or host skip was added, and no cause is claimed for the still-unreproduced
  cold-runner query timeout.

## [0.1.0-dev.204]

### Fixed

- Native settings text-field titles and key hints now truncate to the available
  terminal-cell width, including ANSI-styled and wide text (#212). Fitting display
  text and the full editable value remain unchanged.

## [0.1.0-dev.203]

### Changed

- The native MCP TUI tests compile their candidate package once per test-file
  process and reuse it across both real-Pi scenarios. Each scenario retains its
  own synthetic home, workspace, MCP state, and Pi process; candidate cleanup
  waits until both tests finish.

## [0.1.0-dev.202]

### Changed

- Upgrade the managed WebSearch dependency to `ddgs==9.16.1`, requiring Python
  3.10 or newer (#513). Shell and native provisioning retain eager dependency
  resolution, binary-only isolated installation, pinned-version validation, and
  `pip check`; current-environment reuse and the local search bridge contract are
  unchanged. This inherits upstream Google-engine disabling and narrower Startpage
  extraction/filtering, without changing local provider or ranking policy.

## [0.1.0-dev.201]

### Changed

- Routine dependency maintenance: the direct `undici` dependency now requires
  `^6.29.1`, and the committed lock refreshes the affected compatible transitive
  resolutions (`body-parser`, `fast-uri`, `ip-address`, `qs`, `zod`) to what a clean
  install resolves. A clean `npm install` and `npm ci` both complete with the audit
  enabled, report no known vulnerabilities, and leave the committed lock byte-identical.
  Nothing else moves: other direct, development, and optional dependencies keep their
  existing ranges and pins, and the supported Node floors, the pinned Pi TUI target,
  optional native platform coverage, product behaviour, and dependency policy are
  unchanged. A focused guard keeps the selected direct minimum and the committed
  baseline floors in step with the root lock (#506).

### Fixed

- The Linux external-editor process regressions now wait for the real non-Node
  byte consumer to exit and assert its actual status before accepting successful
  completion (#511). Exact input and Pi-result assertions remain, as does the
  genuine-signal failure control. The existing tests still run once each; no
  repeated-trial suite, polling delay, deadline increase, or production handoff
  change is added.

## [0.1.0-dev.200]

### Changed

- Numbered prerelease publication now also depends on the native Windows session-host
  acceptance matrix (#211): CI calls `.github/workflows/session-host-alpha.yml` as a
  read-only reusable workflow on every enforced trigger (pull request, `main` push, and
  manual dispatch), so the eight real verification legs — the three `Verify` Node floors,
  the full suite, the two native Windows jobs, and the matrix's Node 22.23.4 and 24.22.1
  legs — sit upstream of the publish job, which keeps its implicit `success()` guard and
  its original push/`refs/heads/main`/repository conditions. The matrix no longer starts
  on its own `pull_request`/`push` triggers, so the automatic Windows matrix runs exactly
  once per CI run; targeted `workflow_dispatch` stays available for one commit, and its
  concurrency group keeps a fixed prefix with cancellation off, so it never cancels the
  calling CI run or a `main` publication run. The same test files, commands, fail-closed
  prerequisite gates, pinned actions and Node floors, and job, step, and test deadlines
  run as before, and the native Main case plus both cold hosted-source wrapper legs stay
  deferred under #345, so a green matrix job is not Windows runtime-support proof.
- CI's six existing check names are unchanged. Which contexts the called matrix
  contributes, and the repository protection that requires them, are coordinated with the
  live repository configuration rather than set from this source tree; the workflow
  contract tests here pin only that source contract. Proof for an exact merged commit
  comes from an authorized merge and that commit's own post-merge CI run, independently of
  any ruleset change.

## [0.1.0-dev.199]

### Fixed

- Remote input no longer crosses into an unfinished native redraw on the owner (#500).
  A completed remote operation now waits before its first owner write while the owner's
  synchronized redraw is still in flight, then crosses in arrival order — mouse,
  keyboard, and paste share one queue — exactly once when the redraw settles, including
  a frame that completes with nothing visually changed. Every original fact is proven
  again immediately before that single write (scope, conversation tuple, geometry
  revision, source token, observed input modes, subscription, and authorization) and again
  after the owner's readiness answer, which is itself owner code, so an answer given while
  the subscription is being retired or the observed facts are moved and restored releases
  nothing.
  Work whose facts moved — including a change that lands back on the original values —
  is discarded rather than retargeted or replayed, and a refused or uncertain handoff
  stays terminal. Waiting work is bounded by the existing viewer limits (128 outstanding
  logical operations, retained payload within the existing content transfer-byte budget)
  and an over-bound operation is refused with zero bytes written and no replay. Close,
  retirement, transport loss, protocol failure, and a replaced run release waiting work
  with no late write. Each completed operation takes its place in that queue, and its
  retained bytes, before the owner is consulted about it, so input admitted from inside an
  authorization or a scope read still arrives later and crosses later. The mode facts
  published with a frame are now that frame's committed facts, so the brief mid-redraw mouse withholding is never presented as a
  mode of the frame a viewer is looking at. A content source that offers no redraw
  observation keeps the existing direct handoff unchanged; a source that offers one and
  cannot answer it fails closed — waiting work is cancelled and new input refused —
  instead of writing unchecked; a parse pipeline that has failed and a surface being
  disposed are reported as unavailable rather than as nothing in flight. No setting, wire capability, retry path, or timing guess
  is added.

## [0.1.0-dev.198]

### Fixed

- AskUserQuestion now refreshes its cached popup rows when Pi's native editor
  reports an asynchronous change, so an image-paste path appears on the next
  ordinary coalesced render without another input. The host callback and the
  single native draft/cursor remain authoritative; clipboard routing and answer
  behavior are unchanged (#488).

## [0.1.0-dev.197]

### Changed

- Increased the session-content viewer's shared finite queue bound to 128 pending
  logical input operations and queued control writes (#500). This remains an experimental
  scrolling-capacity change, not a confirmed fix. Existing tests cover 128 admitted
  operations with the 129th refused, a synchronous 136-report burst admitting 128 and
  refusing 8, ordered drain, contiguous paste pages, and slot reuse. Input fences,
  too-large guards, truthful not-sent/unknown outcomes, and no-replay behavior are unchanged.
- Remote input notices now present only this viewer's own queue-limit refusal quietly
  (#500). When the viewer's finite pending-operation bound (a local backpressure limit,
  not a server limit or a rate limit) refuses an operation before any transport write,
  the input still stays unsent, nothing is retried or replayed, no success is claimed,
  no new notice appears, and an earlier refusal or uncertainty notice stays visible.
  Every other refusal reason, an unrecognized reason, an oversize paste, and an unknown
  or failed handoff keep their existing visible notice, and the 128-operation bound
  itself is unchanged.

## [0.1.0-dev.196]

### Fixed

- Corrected the native Ctrl+G external-editor input handoff (#499). Hosted editors
  receive ordinary terminal input through an editor-specific PTY relay behind the
  existing authenticated decoder, instead of reading printable native-input frames
  directly. The configured editor and Pi's draft-return behavior are preserved;
  save, quit-without-save, and failure return input to Pi without disabling framing
  or widening viewer authorization. The handoff is enabled on every operating system,
  including Windows' shell-based launch through the pinned ConPTY surface; there is no
  OS allowlist. General enablement tests run in the Windows launcher CI step too. The
  installed-Pi Windows RPC smoke allows 90 seconds for cold startup (other platforms
  retain 30 seconds), without changing product shutdown deadlines.

## [0.1.0-dev.195]

### Added

- The Network pane now explains why Network storage is unavailable (#494): each refusal
  shows one fixed reason and mitigation for one fixed item named by its conventional
  name below the Pi agent directory, with Windows- or POSIX-appropriate advice and no
  path, error number, account identifier, or native output; unsafe settings are never
  shown as defaults. For an access-permission refusal while Network is inactive, an
  explicit **Repair Network storage permissions** confirmation tightens only the
  protection of the five fixed existing items and keeps their contents, the identity key,
  pins, grants, explicit Off values, and saved destinations byte for byte. It acts only
  from the actually written confirmation with a frozen assessment that is re-checked
  immediately before any change. It never hosts, connects, creates or rotates keys,
  reopens stores, or retries, and a changed or possibly changed result keeps Network
  unavailable until a deliberate restart. Its warning recommends separately replacing a
  possibly exposed identity key. Defaults are unchanged. A missing `session-host`
  directory is now created exclusively with private protection at creation (on Windows a
  protected access list for only your account, SYSTEM, and Administrators; on POSIX
  `0700`), and that protection is claimed only after the created directory itself is
  verified on Windows or a supported POSIX system. An existing directory is never changed
  automatically. When protection cannot be verified at creation (for example under some
  inherited macOS ACLs), the directory may still be created for local use, but Network
  refuses it as unsafe until the explicit repair above is confirmed. See
  [Repairing Network storage permissions](docs/session-host-alpha.md#repairing-network-storage-permissions).

## [0.1.0-dev.194]

### Changed

- The sidebar's managed Pi fallback and the pinned verification fixtures now resolve
  the exact public Pi **1.4.0** release (#487). With no supported global or `PATH`
  installation, `pi-review-sessions` provisions an isolated
  `@earendil-works/pi-coding-agent@1.4.0` runtime, the shipped `pi-session-host-tui`
  alias pins `@earendil-works/pi-tui@1.4.0`, and the test-only CI runtimes pin
  `@earendil-works/pi-coding-agent@1.4.0` and `@earendil-works/pi-agent-core@1.4.0`.
  A completed discovery of the managed default now carries that pin, so a stale
  implicit selection recorded under an older default revalidates, provisions the
  current release, and republishes its record instead of silently keeping the older
  runtime. Nothing is purged, and explicit `--pi-executable`, npm-global, and `PATH`
  selections keep their own cached identity and precedence, so an explicitly chosen
  older runtime still reuses. The stable Pi `1.0.4` floor, the per-line Node security
  minimums, and standalone launcher behavior are unchanged.
- Native clipboard provenance also recognizes the audited Pi 1.4.0 producer while
  retaining Pi 1.3.0 recognition and the existing source, origin, size, and
  authentication guards. Other versions remain unverified and fail closed (#487).

## [0.1.0-dev.193]

### Added

- A capability-gated owner Close transport on the existing paired roster channel
  (#389). It uses the owning Main's same stop/removal path, current directional
  receiving grant, and exact owner run/row; parallel rows remain independent. Lost
  replies stay unknown and are never replayed. Sidebar Close acts on the actually
  written remote highlight, independently of the displayed stream; busy or unknown
  activity needs an exact written requester confirmation. Exited or settled-error
  removal stays owner-routed, and saved history is untouched. See
  [Owner Close transport foundation](docs/session-host-alpha.md#owner-close-transport-foundation).
- The New session form now has one **Host** line, naming **Local** each time it opens
  (#389). Choosing one already-connected saved destination makes the Workspace field
  plain bounded owner text and submits one rowless create request to that owner's own
  manager over the existing paired roster channel's optional `roster-create-v1`
  capability; the owner creates one blank native child in its own run with no initial
  prompt, and its own local focus, selection, and drafts are untouched. No local row,
  child, or input owner is created, selected, or focused: only the owner's roster
  projection lists the new row, and a `started` answer displays that exact returned run
  and row only while
  the same request still owns the form. Every actual Host change clears the Workspace
  value, choosing the same Host is a no-op with no per-host history, and the Local form
  keeps its native path editor and completion. A request carries the exact owner run, a
  canonical workspace (2048 code points, derived 8192 UTF-8-byte ceiling), a fresh
  correlation id, and one monotonic anti-replay attempt number; the current pin,
  directional grant, destination channel, and the written, uncovered New-form frame are
  independently re-checked, and the caller's written-form check and the owner facts are
  re-evaluated inside the ordered write. Fixed facts distinguish started, unconfirmed,
  refused, and unknown; a lost reply, elapsed requester patience (15 seconds on this
  side only), or a retired destination is never retried, replayed, or cancelled. A
  missing capability is refused with a fixed notice and no upgrade or connect. No new
  listener, manager, registry, permission kind, or stored state is added. See
  [Owner Create transport foundation](docs/session-host-alpha.md#owner-create-transport-foundation).
- Authenticated input-origin framing and origin-bearing clipboard capsules for the
  existing owned Node stdio bridge (#389). Payloads and explicit origins are
  authenticated, and a separate signed readiness signal precedes framed input. The host
  mode gates both user input and non-user terminal replies, refuses unknown bootstrap
  modes, and sets native capture only for the hosted child tree with ordinary descendant
  inheritance. Normal production Main enables it by default for the children it creates;
  only a dependency-only explicit-false test seam keeps the legacy call shape, and no
  viewer setting toggles it. Local/SSH copying and standalone Pi remain unchanged, a
  rowless New-form Host choice can ask one connected owner for a blank child,
  `SessionSpawn` stays the native, owner-bound tool, and human handoff remains
  unimplemented.
- Native input and text copy for the one selected remote viewport, on the existing
  selected-content lane (#389), enabled by default in normal production Main. Main always
  gives the coordinator its native I/O callbacks, so `native-input-copy-v1` negotiation and
  the owner side's capability are fixed for the host's lifetime and never depend on this
  host's own viewer setting. A new remembered Network setting, **Remote input/copy**, is
  this VIEWER's own switch for its displayed remote pane (on for a new installation or an
  otherwise valid older settings document; an explicit Off survives restarts). Off refuses
  keyboard, mouse, and paste with one brief fixed notice and writes no completed copy to
  the clipboard; it never disconnects, revokes, changes Hosting/Auto, stops children,
  cancels accepted owner work, or affects the owner's local input/copy, other viewers, or
  the sidebar's New, Close, and Saved actions. Keyboard, canonical mouse, and whole text
  paste are admitted only against the actually written, uncovered, Main-focused viewer
  frame and re-proved against current owner facts, the current TLS-proved peer, pin,
  directional grant, endpoint, subscription, selection, and that setting, before every
  protected write and after caller callbacks; an actual setting change (including Off and
  back On) invalidates earlier admissions and written receipts, so turning it back on needs
  a fresh written frame even when the pixels match. The source token is descriptive, not a
  grant, and the owner's Main need not display or focus the controlled row. A paste is
  validated whole up to 1 MiB of decoded UTF-8 before one PTY handoff, and a copy is
  retained whole up to the unchanged 100,000-character native bound and returned only to
  the exact initiating viewer. Ordinary output with unchanged semantic source and modes
  does not stall input; source- or mode-only changes still need a real writer boundary.
  Refusals stay brief and non-modal; only a pre-invoke refusal is `not-sent`, and an
  invoked loss is truthfully unknown without replay. Several viewers may control one
  owner row independently. Close behavior, local/SSH copying, and native producers are
  unchanged; human handoff remains unimplemented, and `SessionSpawn` stays the native,
  owner-bound tool. See
  [Native input and copy](docs/session-host-alpha.md#native-input-and-copy).
- Startup input for a remote child before it has a conversation (#389). The optional
  `native-input-startup-v1` content capability depends on `native-input-copy-v1` and lets
  an authorized viewer answer native Pi's `Trust project folder?` prompt with ordinary
  keys. Startup authority is explicit, never inferred from a missing tuple. The child
  arms it only after its owned reporter registered the mandatory public hooks, and its
  first session update closes it permanently. The owner's registration closes it at the
  first accepted status, disconnect, or exit. The startup source carries phase `startup`,
  no native session field, and its own token domain, under the same written-frame, owner,
  peer, and setting fences as conversation input; a phase or tuple change drops any
  partly assembled dispatch. Pi's trust decision and persistence are unchanged, with no
  automatic trust, Pi patch, or new API, and copy stays unsupported until a real
  conversation exists. See
  [Native input and copy](docs/session-host-alpha.md#native-input-and-copy).
- The Saved picker can now reach one connected owner's complete saved-conversation
  catalog (#389) through an optional `roster-saved-v1` capability on the existing paired
  roster channel. It opens on Local with a blank query each time; an actual Host change
  clears the query and results, the same Host is a no-op, and an owner with an empty
  roster is a valid choice. Remote rows carry the owner's own session id, saved file
  path, caption, and workspace exactly, presented through the same formatter as Local rows. These
  are display data only: requests name only opaque owner-issued handles and the exact
  owner run, and the requester never acts on a displayed path. Search keeps the owner's
  native semantics with the exact query. Every row of the unfiltered catalog or a result
  is reachable through bounded windows over one immutable owner result, with the full
  total stated and no silent truncation; existing navigation keys are unchanged.
  Resume uses the owner's native Saved admission and duplicate guards and starts an
  owner-owned child. Only this viewer selects the returned row, and only while that
  request still owns the picker. Delete is gated by the owner's live **Allow remote
  history deletion** policy, the requester's Local-style confirmation, and the owner's
  existing `trash`-first and file-identity guards, through one guarded native manager operation. Requests need the
  actually written picker or confirmation frame. One request is pending per channel, and
  outcomes stay `not-sent`, owner facts, or `unknown`, without retry or replay. A
  missing capability gets one fixed notice. No new listener, manager, history, index,
  transcript copy, or lease is added. See
  [Saved conversations on a connected owner](docs/session-host-alpha.md#saved-conversations-on-a-connected-owner).
- A separate remembered OWNER-side Network setting, **Allow remote history deletion**
  (#389): whether this host exposes remote saved-history deletion to its paired viewers.
  It is on by default and an explicit Off survives restarts; it is not a viewer-side delete
  toggle and does not gate this host's own local Saved deletion. The viewer checks the
  owner's current positive description at admission and actual queued send. The owner
  reads its own current value once per incoming prepare or confirmed request, refusing
  Off or unknown before provider work, independently of any viewer's Remote input/copy
  setting. Later preference flips alone do not revoke an admitted request, and Off then
  On before sending preserves a still-owned intent or confirmation without retrying a
  refused attempt. Independent authorization and file guards remain live. Both new settings are optional
  fields of the existing version-1 protected preferences document; malformed values or
  unavailable storage are refused untouched and never treated as the default-on values.
- A TLS/WSS peer-transport foundation with KDE-style explicit device pairing (#475).
  Explicit callers supply generated self-signed identities, consent and trust stores, and
  a listener address; module import alone still enables nothing. Actual TLS peer keys,
  remembered identity, and separate directional receiving grants gate application
  channels. No CA-issued certificate or domain setup is required. Bounded pairing
  metadata, cancellation, backpressure, and owned teardown are covered without adding
  clipboard synchronization; the optional network sidebar now uses this transport
  (#482). See [Paired peer transport foundation](docs/session-host-alpha.md#paired-peer-transport-foundation).
- A metadata-only remote roster foundation projects the local session manager's roster
  facts over that explicitly constructed paired channel (#478). The owner observes its
  existing single manager through a coherent snapshot-and-watch seam with a fresh
  owner-run identity and monotonic observation revisions, and publishes one bounded
  versioned metadata snapshot plus bounded live updates. A full snapshot is assembled
  and applied as a whole, fenced to the current subscription, owner run, and observation
  revision, with authority rechecked against the current accepted peer identity and
  receiving grant. Rows carry only local-equivalent display facts — stable row id, title,
  exact owner-side workspace path, lifecycle, live-process/input-surface and
  busy/pending-input observations, generic activity, canonical native conversation
  identity, separate ownership and activity-intent counts, a known exit code, and
  bounded display-safe error text — while unknown observations stay unknown rather than
  idle or zero. The native current-file guard, agent/account directories, configuration,
  providers, credentials, prompts, transcripts, question text, terminal/output bytes, and
  image data never cross, and native session-pane contents are never altered, filtered,
  or rebuilt. Error text strips terminal-control hazards and recognizable credential
  patterns with a fixed fallback; it is not an arbitrary-secrets guarantee. Ownership
  stays with the owner host: a client snapshot is only a projection, its loss means
  not-current rather than idle, and stopping a subscription or disposing the bridge never
  shuts down owner sessions. No second controller, separate ACL, or new revocation
  lifecycle policy is added. Importing this foundation enables no networking, and this
  foundation adds no remote input, session-operation routing, or clipboard attribution;
  the optional network sidebar now consumes this projection (#482). See
  [Remote roster metadata foundation](docs/session-host-alpha.md#remote-roster-metadata-foundation-metadata-only).
- The session host sizes each session for the surfaces that actually display it, and can
  display no session at all (#474). Every displayable surface registers as a viewer of one
  session, and a session's canonical content size is the independent minimum of those widths
  and the independent minimum of those heights (a 100x40 and an 80x50 surface on one session
  give it 80x40). Only sessions whose viewer set changed are recomputed and only that
  session's own child is resized, so a sibling nobody views keeps its size; a session whose
  last viewer left keeps its last size, a session nobody has ever viewed keeps the existing
  initial-sizing rule, and a surface with no content size contributes nothing. Those viewer
  facts live once on the host's single session manager, and a completion carrying an older
  viewer state is refused instead of resurrecting a detached view, retargeting a finished row,
  or overwriting a later selection. With the roster focused, `n` displays no session: it
  retires only this host's local content and input participation, so every session keeps
  running, the roster, saved conversations, host lifetime, and Quit's child shutdown stay
  unchanged, and Enter on a row displays that session again without restarting it. A session
  smaller than its pane is drawn padded at the pane's top-left corner: that padding stays host
  space, while the drawn content keeps its clipboard copy, click-to-focus, and image ownership,
  and native positional input is authorized only against the frame actually written. This local
  geometry change enables no network, remote protocol, daemon, stored state, or exclusive-control
  lease, and viewing never
  grants or revokes input. See
  [Per-session content geometry](docs/session-host-alpha.md#per-session-content-geometry).

- An explicit protected peer-state library retains one per-agent identity, accepted
  peers, directional grants and separate outgoing host pins (#480). Initialization is
  explicit; startup creates no identity or fresh trust. Real
  filesystem protection precedes private-key writes; unsafe, missing initialized,
  corrupt or key-mismatched state fails closed without permission repair, silent identity
  rotation or fresh-trust fallback.
  One-time association remains valid until revoked: reconnects and restarts with the same
  keys require no repeated approval, and pending consent deadlines never expire grants.
  Synchronous publication and immutable projections preserve the current store seams;
  uncertain commits invalidate the handle instead of claiming rollback. The receiving
  pairing callback also exposes its actual configured deadline and sanitized settlement
  without changing consent authority or timeout defaults (#475). The optional network
  sidebar now builds its saved settings, listener, and consent surface on this state
  (#482); native input/copy for the displayed remote pane is on by default with a
  per-viewer Remote input/copy setting, one deliberately
  selected remote row's native viewport can now be displayed, and a rowless New-form
  Host choice can now ask one connected owner for a blank child, and the Saved picker can
  reach one connected owner's saved conversations; `SessionSpawn` stays the native,
  owner-bound tool, and human handoff remains unimplemented. See
  [Explicit protected peer-state foundation](docs/session-host-alpha.md#explicit-protected-peer-state-foundation).
- The optional native session host now displays one deliberately selected remote native
  viewport through the existing left roster, compositor, graphics layer, and writer
  (#389). Visible Pi/chat text, styling, cursor, Unicode, and bounded typed PNG images and
  fallbacks are included; visible text can itself be sensitive. Unselected rows stay
  metadata-only. One selected stream uses the same owning manager, per-session viewer
  minima, TLS-proved key, remembered pin, and directional grant, without another listener,
  manager, controller lease, or permission kind. New session starts on Local and a
  deliberate Host choice can target one connected owner; loss or disconnection never
  stops remote work or silently selects another row. Exact source,
  run, generation, geometry, and written-display fences remain fail closed; 64 KiB bounds
  messages, not whole viewports. Native input, text paste, and copy travel only through
  the default-on native input/copy bridge described above, subject to this viewer's
  Remote input/copy setting; owner Saved conversations are described above, human
  handoff remains unimplemented, and `SessionSpawn` stays the native, owner-bound tool.
  Ordinary Pi and authenticated local/SSH clipboard are unchanged. See
  [Selected native viewport](docs/session-host-alpha.md#selected-native-viewport-interim-display-scope).
- The optional native session host now wires a **Network** sidebar over the paired peer
  transport (#482). A fresh Network pane prefills the editable local listen draft
  `*:8088`; `*` requests IPv4/IPv6 dual-stack on one listener, while explicit addresses
  remain available. Hosting is initially off and remembered, and an enabled saved
  setting attempts to restore its listener on the next start. Saved destinations, the default-off Auto setting, and the
  default-on arrival bell are protected preferences kept separately from the
  identity/trust document, so muting the bell or saving a destination creates no key
  material. A fresh host with no saved preferences creates no peer keys, network
  preferences, listener, or connection. The first explicit Enable hosting or Connect
  initializes an identity only when none exists. First pairing has a two-minute human
  approval window and a first-use server-key confirmation; the consent dialog's immutable
  identity latches at arrival, and its controls authorize only after the exact frame was
  actually written. Changed known pins and unsafe, corrupt, or
  missing-initialized trust fail closed without repair, rotation, or silent key
  replacement; explicit Connect is not pin replacement. Incoming requests raise a
  persistent non-focus-stealing alert and one best-effort bell per arrival, with a
  reserved alert band when the sidebar is hidden or narrow. Auto recovery is off by
  default and attempts only previously connected, still-trusted destinations with a
  remembered pin and no suppression after startup or an unexpected loss. Disconnect
  persists suppression until an explicit Connect; Remove forgets only this side's
  endpoint and remembered pin; Revoke removes only this side's current receiving grant.
  None stops remote work or sessions.
  Add destination uses independently navigable Name, Host, and Port fields and one
  explicit Add action, rather than a sequential wizard.
  Connected rows stay metadata-only until one is deliberately selected. Close is
  owner-routed as described above; native input, text paste, and copy are reachable only
  through the default-on bridge and this viewer's Remote input/copy setting, and the
  separate Allow remote history deletion setting is an owner-side policy; a deliberate
  New-form Host choice can ask
  one connected owner for a blank child, the Saved picker can reach one connected owner's
  saved conversations, and `SessionSpawn` stays the native, owner-bound tool; human
  handoff remains unimplemented; no view-only permission kind or controller lease is
  invented. See
  [Network sidebar](docs/session-host-alpha.md#network-sidebar-hosting-pairing-and-remote-metadata)
  and [Session-host peer network](docs/security-model.md#session-host-peer-network-optional).

### Changed

- Session-host session operations now run through one presentation-independent local
  owning-host boundary over the host's single session manager (#473). Starting a session,
  admitting an authenticated background `SessionSpawn` sibling, resuming an exited row,
  checking a saved-conversation deletion, and owned-child settlement at quit read and use
  that one manager's facts, and a host run refuses to open a second manager. The sidebar
  stays a disposable view of those facts, and delegated children gain no new
  session-creation authority. No behavior, protocol, control, or setting changes. See
  [One owning host, one session manager](docs/session-host-alpha.md#one-owning-host-one-session-manager).
- Left roster rows stay clickable while a right-hand host UI is open beside them (#486).
  A click on a different left row first closes that UI through its own existing
  cancellation route — including the nested Saved-delete confirmation together with its
  picker, so no hidden pane or pending UI ownership survives — and then performs the
  clicked row's ordinary action exactly once, without confirming, approving, submitting,
  or deleting anything. Backend work keeps its existing cancellation and request-id
  fences; dismissing a pane does not guarantee that an operation already submitted to
  Main stops. A click on the row that already holds the left highlight is a pure no-op that
  preserves the open pane, its draft, focus, notices, and pending work. Only the roster
  actually drawn in the written frame authorizes the click, and no keyboard, consent,
  confirmation, or native-input ownership fence changes. See
  [Focus, display, and status](docs/session-host-alpha.md#focus-display-and-status).
- Remote roster cards in the left sidebar now use the same card layout and facts as local
  rows, with one indented `host <label>` line directly below the title and no workspace
  path in the card (#482). An unusually long label is clipped on that one line, and the
  honest stale marker leads it so clipping cannot hide the observation. The exact
  owner-side workspace path and other roster metadata, Network details, selection, Enter
  and drawn-click actions, and activity-only collapse are unchanged. See
  [Network sidebar](docs/session-host-alpha.md#network-sidebar-hosting-pairing-and-remote-metadata).
### Fixed

- Early automatic terminal-query replies no longer fail an otherwise-live, non-stopping
  framing child awaiting its own authenticated readiness (Refs #389). These unsent replies
  are discarded, never queued or replayed; user input still requires readiness, and future
  replies keep their framed non-user origin and existing failure paths.
- Cleanup-lock contention keeps trying atomic publication while one owned, targeted
  process-start query runs asynchronously, rather than blocking on that query (#389).
  The existing two-second deadline and 50 ms cadence remain unchanged; only a real
  helper close can settle ownership, and confirmation expiry is re-proved against the
  absolute clock even before a delayed timer dispatches. Unknown owners and replaced
  records remain protected, and the original Windows eight-racer checks are unchanged.
- The Windows bootstrap test fixture now allows 120 seconds for its cold first
  attempt and records bounded per-launch phase diagnostics; subsequent attempts
  retain their existing limits and all integrity assertions remain.
- The retired-activity census regression installs its gates before a fresh retired
  uncertainty mark, preventing an automatic refresh from consuming the proof first.
  Test cleanup releases held operations; production activity fences are unchanged.
- The signal-exit test observer rechecks completed markers when filesystem watch
  events are missing and captures safe failure facts before cleanup can produce the
  marker itself. Signal behavior, original assertions and deadlines are unchanged;
  the historical local timeout's cause remains unproven.
- Session-host field labels now sit beside the native Editor's first editable body row,
  not its top border (#482). New/Edit, Host shortcuts, and Network editors share the
  same stable anchor; wrapped caret movement leaves the label, drafts, and editing
  behavior unchanged.
- A single left press on a drawn Network menu row now performs its normal Enter action
  once (#482). Captured row positions and displayed action values fence stale or unwritten
  clicks; opening consent review decides nothing, and host gestures never reach a child.
- Owned-child input-origin framing is terminal-safe (Refs #389). The framing is versioned
  `prg-ni-v2` and every frame is printable ASCII end to end, closed by one printable `;`
  instead of a line feed, so a terminal that re-encodes control characters on the way into
  the child can no longer rewrite the frame boundary. Only that exact tag and terminator
  are accepted: the older line-feed-terminated wire, a carriage return, and a
  terminal-substituted key ending are malformed framing that poisons that decoder, and a
  host and a child built from different framing versions refuse each other rather than
  downgrade, queue, replay, or fall back to raw input. Body encoding, origins, fences,
  sequence, dispatch assembly, bounds, readiness, and every policy are unchanged, and no
  dual-version decoder or negotiation is added.

## [0.1.0-dev.192]

### Changed

- `review.evidence.snapshotFailureFallback` now defaults On when absent (#491). An
  explicit `false` stays Off, and the default is never written back to saved settings.
  Existing On behavior is unchanged: the Tools only (snapshot-failure fallback) warning,
  retained tool evidence, the session latch, and `/review-clear`.
- With the fallback explicitly Off, an eligible Primary review-baseline capture failure
  (for example an over-budget untracked set) no longer blocks the prompt (#491). A
  prominent local warning says review is disabled for that turn and no snapshot coverage
  is available. The work then continues unreviewed: no Tools only substitute, no
  reviewer, and no reviewed or passed result. The decision covers the whole turn:
  re-arming it before settlement never captures a later baseline. Nothing latches for
  the session, so the next fresh prompt tries a snapshot again. Capture limits and
  eligibility are unchanged. These still block:
  cancellation, a failed warning, ineligible failures, settlement and worker captures,
  missing or corrupt persisted evidence, reviewer errors, and construction, checkpoint
  and landing failures.

## [0.1.0-dev.191]

### Security

- Node.js now has a security floor for each release line: 22.23.4 or newer on Node 22,
  24.22.1 or newer on Node 24, and 26.12.1 or newer on Node 26 (#489). These match the
  [October 2026 Node.js security releases](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases),
  which include the eMudhra intermediate-CA compromise fix. The package engine range is
  `>=22.23.4 <24.0.0 || >=24.22.1 <26.0.0 || >=26.12.1`. Later patches in a line are
  accepted, and Node 26 is not required. Other majors keep their existing
  eligibility. The session-host managed fallback stays on Node 22 and now bootstraps
  the checksum-pinned official Node.js 22.23.4 archive. This release does not update
  or restart Node.js installations or running processes. Update Node.js yourself,
  then restart running Pi, review-gate, session-host, and web-tool processes.

### Changed

- CI now selects the exact patched floors (#489). The existing `verify` matrix runs
  Node 22.23.4, 24.22.1, and 26.12.1 through the same stages, with no extra
  full-suite stage. Its checks are now named **Verify (Node 22.23.4)**,
  **Verify (Node 24.22.1)**, and **Verify (Node 26.12.1)**, replacing
  **Verify (Node 22.19.0)** and **Verify (Node 24.x)**. The Linux full suite, the
  Windows shell job, and the release builder use Node 24.22.1 and keep their check
  names. The Windows launcher job uses Node 22.23.4 and is now named
  **Windows launcher (Node 22.23.4)**. The Windows session-host alpha matrix uses
  Node 22.23.4 and 24.22.1, which renames its checks to match. Earlier CI runs on
  Node 22.19.0 and 24.x remain historical evidence, not patched-runtime runs.
  Separate Node 26 CI work in #401 stays open.

## [0.1.0-dev.190]

### Changed

- Automatic Primary review, and automatic review of InPlace workers with structured
  tool events, now also needs a new qualifying tool call since the preceding review
  (#461). Filesystem changes alone (runtime, background, or external writers) no
  longer start or retrigger it, a call never forces an empty-diff review, and skipped
  changes stay unreviewed and earlier findings unresolved, never accepted. A tool call
  is not proof that the agent caused every captured change. `/review-now` and
  `/ask-reviewer` are unchanged, and there is no new setting.
- After a pass, a user-selected `run-as-binary` InPlace executor's final pass-response
  turn is returned to the orchestrator as unreviewed evidence without another review
  (#461). Initial and correction review eligibility and caps are unchanged.

### Fixed

- The session host now accepts the native Pi agent directory, or its `.pi` parent, as
  an ordinary session workspace with the same effective `PI_CODING_AGENT_DIR` and shared
  native configuration, and non-Git review of such a root no longer fails (#461). Raw
  capture skips only this extension's own private checkpoint `record.json` files;
  everything else, including unknown files next to them, stays captured. The delegated
  capture limitation tracked in #318 remains.

## [0.1.0-dev.189]

### Changed

- Removed infrastructure-specific directory handling from generic source/discovery,
  copying and test harnesses (#481), with no replacement exclusion or configurable
  special case. Generic input scopes, path/type/no-follow checks and ownership-confined
  cleanup remain unchanged. Agent search-performance instructions are explicitly not
  product requirements in the repository guide.

## [0.1.0-dev.188]

### Added

- Both scoped tool-denial pickers in `/review-settings` > **Tools** (**Top-level
  tools** and **Executor tools**) now have a live tool-name search field (#463). It
  works like the saved-conversation picker: a native query line above the rows narrows
  the list as you type, using the same grammar (fuzzy tokens, `"quoted phrases"`, and
  `re:<pattern>`, all of which must match). Only tool names are searched, never
  descriptions. The arrow keys move through the matches and Enter still toggles the
  highlighted row, all through your `tui.select.*` keybindings. A query that matches
  nothing shows **No matching tools** and keeps **Back** and Escape available. The
  query is view state only: each picker keeps its own query, the query is never
  saved, and a denial hidden by the query stays denied and is still applied or saved
  with the whole draft. Denial semantics, the staged transaction, and the saved
  configuration are unchanged, and a non-TUI (RPC) host keeps the plain, unfiltered
  list.

### Fixed

- On terminals that report held-key repeats, a held key no longer replays its action
  across the settings menus: a held Enter does not toggle a second row, a held Escape
  does not close the parent menu and then apply the staged draft at the root, and a
  held Ctrl+S does not save (#463). Navigation and query-editing repeats still repeat.

## [0.1.0-dev.187]

### Fixed

- The sidebar preserves native Pi SSH clipboard requests instead of discarding their
  OSC 52 transport while still displaying **Copied!** (#466). Verified native copy
  producers use an authenticated, session- and foreground-owner-fenced host route;
  arbitrary raw/rendered PTY controls remain blocked. Pi's native selection, visible
  question/notice copying, copy-on-select, configured copy shortcut, and local helper
  remain unchanged; Pi itself is not patched. The provenance adapter is bounded to
  the verified Pi 1.3.0 runtime and fails closed when provenance is unavailable. Copy
  feedback stays native: Pi's **Copied!** flash is unchanged and the host adds no
  per-copy notice. Ordinary safety refusals stay quiet; actual routing failures for
  the displayed Main owner (unsupported runtime, unavailable provenance, or a failed
  terminal write) are recorded through the existing Terminal diagnostics warning and
  private log with fixed codes only, never clipboard text, stacks, exception messages,
  or paths. A submitted request is not proof of client clipboard delivery; existing
  terminal/multiplexer permissions and native size limits still apply.
  Operator-driven isolated standalone/hosted client-paste checks are documented.

## [0.1.0-dev.186]

### Fixed

- Primary review-evidence warnings are now local to the user and no longer start model
  turns or reviews (#465). The warning was sent as a `pi-review-evidence-policy` custom
  message with `triggerTurn: true`, so an eligible snapshot-failure fallback started an
  extra model turn. Tools only fallback also skipped the no-change check, so a response
  with no file changes could still invoke the reviewer. Evidence warnings now use Pi's
  warning-level UI notice only, with no custom, system, steering, or follow-up message
  and no triggered turn. Automatic Primary Tools only review, including fallback, now
  needs reviewable change evidence: retained changed content, a mutation-capable or
  uncertain observation, or an outstanding correction. The evidence method, its warning,
  an assistant summary, or known read-only observations alone run no reviewer, and
  `/review-now` applies the same no-change rule that snapshot review already used. Real
  edits still reach the reviewer with retained tool content and the truthful
  **Tools only (snapshot-failure fallback)** label.
- The first eligible Primary snapshot-failure fallback now applies **Tools only** for
  the rest of the session (#465). Later turns, reviews, and `/review-continue` make no
  snapshot capture attempt and repeat no fallback warning. This runtime state is never
  saved, so the configured preference, the menu value, and Save are unaffected.
  `/review-clear` or a new session ends it, and the next prompt's ordinary capture then
  tries the configured snapshot preference once; an eligible re-failure warns once more
  and returns to Tools only. With fallback Off, capture failure still blocks.
  Cancellation, integrity, cleanup, checkpoint, and landing gates are unchanged, as are
  explicit reviewer questions and the #462 capture budget preflight. Worker evidence
  policies, their fallback warnings, and their per-cycle retries are unchanged.
- Every Primary evidence settings change is now a short local warning, whether it is
  applied, deferred, a reset, a success, or a failure (#465). Reviewer-directed
  evidence prose no longer appears in user warnings, and `/review-continue` sends
  the model only the correction authorization, never the local warning text.
  Reviewer bundles and review transmissions keep the full evidence-method labels.
- Settings changes no longer send model-facing warnings for scheduled work (#465).
  When a `/review-settings` change removes a scheduled subtask's pinned worker, or
  leaves it unable to serve that entry, the enabled entry is disabled with its
  existing `enabled` flag before the scheduler replans, so it is never attempted
  again. It keeps its pin and no other worker is chosen. Save persists the disable,
  root Escape applies it for the session, and Cancel changes nothing. The user sees
  one local warning per disabled entry, and an already-queued occurrence ends
  without a worker attempt and is reported to the user only. Execution-controller
  notices now go to the current native UI as warning-level notices instead of a
  channel that could be silent.
- A subtask whose isolated workspace capture refuses a source entry before any
  worker starts now fails with a typed capture rejection naming the exact path
  (#467). Examples are an untracked file over the budget, an unsupported file type,
  or a symlink that is absolute or escapes the workspace. The failure notification
  offers two explicit choices: retry with a narrower workspace that excludes that
  path, or deliberately launch an InPlace task with degraded review. Nothing is
  converted, spawned, or retried automatically. Start acceptance stays
  asynchronous; the typed refusal arrives with the task's failure notification.

## [0.1.0-dev.185]

### Fixed

- Git checkpoint capture now enforces the untracked byte budget before reading an
  untracked file (#462). The arm passes the budget still remaining to the existing
  per-file size check, so a single oversized file, or a file that no longer fits after
  earlier entries, is refused from its opened size with the typed `untracked_too_large`
  failure before its buffer is allocated or any of its bytes are read. Previously the
  arm checked the aggregate only after reading the whole file. Each native read is now
  a bounded 8 MiB chunk instead of the whole remaining file; partial reads still
  resume at the exact offset. This source gap is platform-neutral. The limits, the
  exact/empty/below-limit behavior, no-follow and identity race checks, and cleanup are
  unchanged. With `review.evidence.snapshotFailureFallback` On and owned cleanup
  confirmed, the failure still takes the warned Tools only (snapshot-failure fallback)
  review. With it Off, the failure still blocks. Cancellation, races, and unconfirmed
  cleanup stay ineligible. The original report was a native Node filesystem assertion
  on Linux with Node 24.19.0. Its exact trigger, file size, and installed revision were
  not established, and that abort was not reproduced. Regressions use small and sparse
  owned fixtures.

## [0.1.0-dev.184]

### Changed

- Launcher startup is now one shared current check instead of an exhaustive
  per-launch pipeline (#344). The Pi, web, and sidebar entry points on macOS, Linux, and
  Windows ask a single preparation authority (`scripts/prepare-application.cjs`) whether
  the prepared application is current, and launch immediately when it is. A current
  start reads a bounded marker plus a completion receipt and stats only the recorded
  application inputs: no `npm ci`, no TypeScript compile, no staging or artifact
  inventory, no runtime/toolchain fingerprint, no Python validation, no skill copy, and
  no cache cleanup. Installed packages are identified by their full exact version (for
  example `0.1.0-dev.180`), so prebuilt consumers never compile; source checkouts are
  identified by that bounded input index, so real edits, additions, or deletions
  invalidate while touch-only or irrelevant changes do not. A genuine miss updates
  automatically — no confirmation — in a fresh inactive generation under one producer,
  publishes readiness only after install, compile, required entries, and input
  coherence all succeed, and never builds into the live checkout's `dist/`. Live
  consumers (including a launcher started from an older prepared generation, and a
  managed Pi runtime) hold leases, so cleanup preserves code that is still running; an
  unreadable or incomplete consumer view skips reclamation. Fallback managed Node also
  reuses a completed cached runtime instead of downloading and re-extracting it on every
  fallback launch (pinned digest verification remains on actual installation).
  A completed Pi discovery is reused from cheap package/path metadata, so a current
  sidebar start performs no global npm-root query, no live `pi --version` probe, and no
  managed-runtime cleanup; explicit or PATH changes are honored without rebuilding.
  Managed Pi selection and lease publication are one coordinated step, and a lease names
  the native process that will actually run the code (a POSIX wrapper's invoked parent,
  not a shell-supplied number). A reused fallback Node runtime carries a per-consumer
  liveness record that all native reclamation routes honor, stale completed-runtime
  records are replaced on the next successful installation, and the managed state
  directory chain is revalidated on every current selection. The retired
  whole-artifact parallel re-hashing, npm-implementation/toolchain content
  fingerprints, and per-startup cache-record scans are gone, along with the old-contract
  tests that asserted them; the shared-command, ownership, role, cancellation,
  source-copy, atomic-publication, and per-type retention guards are unchanged.

### Fixed

- Installed POSIX npm bins now resolve their physical package directory through a
  bounded, read-only symlink chain, so the standard Pi and web commands find their
  shipped helpers without requiring direct script paths (#386).
- When DDGS provisioning is needed, validate an already-valid cached environment once
  instead of twice on macOS, Linux, and Windows (#344, #379). Current launches skip
  provisioning altogether through the shared readiness state.
  Validation still checks the pinned distribution version in Python's isolated mode
  and runs `pip check`; any installation or repair receives a fresh full validation
  before startup continues. Provisioning failures still stop startup, and dependency
  pins, installation flags, and cache locations are unchanged.

## [0.1.0-dev.183]

### Changed

- The Linux full-suite CI job now keeps bounded headroom for the complete suite it
  already ran (#458): the job deadline is 20 minutes and its `Full test suite` step
  deadline is 15 minutes, up from 15 and 10. The same source tree's all-green suite
  needed roughly ten minutes of runner time, so the previous step cap cut a passing
  run off before publication. Test selection, assertions, prerequisites, permissions,
  release gates, and every other job or step deadline are unchanged; the suite
  command keeps the same `dist-test/tests/*.test.js` glob, four-file concurrency,
  300-second per-test bound, and spec plus progress reporters. No test is skipped,
  filtered, or removed, and no retry was added.

### Fixed

- This build is the first published successor of `0.1.0-dev.182`, whose publisher run
  did not complete: `b182` was never released, so its steering and abort-recovery
  changes ship for the first time here (#452). Eligible background-shell, subtask, and
  review notifications now steer at Pi's next supported boundary instead of waiting
  for the current turn to stop, covering routine match, milestone, and stall wakes,
  subtask completion and launch notices, review transmissions, and
  background-completion resumes; an idle session still resumes through the same
  triggered delivery, and a foreground command runs normally. Exit notices keep their
  bounded recovery after an abort, where transcript insertion alone does not
  acknowledge delivery before a normal model response consumes the notice. Delivery
  records, ids, receipt keys, and message bytes are unchanged, genuine user input held
  during a review keeps its follow-up release, scheduler new-work admission is
  unchanged, and an unrecognized persisted delivery kind is preserved with a
  diagnostic instead of being sent or acknowledged. The busy-only routine-wake hold
  and the pre-send deferral are gone; duplicate suppression still comes from the
  existing wake interval and exit coalescing.

## [0.1.0-dev.182]

### Fixed

- Eligible background-shell, subtask, and review notifications now steer at Pi's next
  supported boundary instead of waiting for the current turn's natural stop (#452).
  Routine match, milestone, and stall wakes, subtask completion notices, launch
  notices, review transmissions, and background-completion resumes reach the
  still-running turn while a foreground command keeps running normally, and an idle
  session still resumes through the same triggered delivery. Stored delivery records,
  delivery ids, receipt keys, and message bytes are unchanged. Exit notices retain
  their bounded recovery after an abort: transcript insertion alone does not
  acknowledge delivery before a normal model response consumes the notice. Genuine
  user input held during a review keeps its follow-up release, scheduler new-work admission is
  unchanged, and an unrecognized persisted delivery kind is preserved with a
  diagnostic instead of being sent or acknowledged. The busy-only routine-wake hold
  (with its settlement-time coalescing) is
  removed along with the pre-send deferral; duplicate suppression still comes from the
  existing wake interval and exit coalescing. Background wake freshness remains a
  separate, unresolved concern.

## [0.1.0-dev.181]

### Fixed

- `SessionSpawn` no longer rejects thorough initial handoffs at a fixed 8,192-character
  ceiling (#447). Exact prompt text is transferred automatically through owned private
  temporary payloads, avoiding both bounded control-frame and native startup-environment
  limits without requiring manual shortening or file loading. Payload validation refuses
  missing, altered, or unsafe data instead of silently delivering partial context.
  There is no new prompt-length setting; empty/NUL rejection, title/workspace bounds,
  authorization, independent background launches, and launch-only success semantics
  remain unchanged. Uncertain launches are never automatically retried.

## [0.1.0-dev.180]

### Fixed

- Parallel worker startup no longer races on one repository's shared Git worktree
  administration (#451). Preparing, removing, and cleaning up managed worktrees of the
  same captured repository now run one at a time, so a preparation can no longer observe
  another preparation's partially created or partially removed registration — previously
  surfacing as `failed to read worktrees/<id>/commondir` during `git worktree add` and a
  task that never reached execution. Only that short Git administration section is
  serialized: executor and reviewer work stays concurrent, different repositories stay
  independent, and the configured worker pool keeps its capacity. Cancelling a queued
  preparation still admits no work and mutates no repository metadata, an active
  preparation keeps its existing bounded failed-creation cleanup, and cancellation,
  path/ownership validation, retained work, recovery records, and the conservative
  dirty-worktree removal protections are unchanged — removal still refuses dirty sources
  and no removal forces, purges, or broadens what it may delete, but its cleanliness
  revalidation now runs under the same lease so ignored recovery data that appears while
  a removal waits is preserved rather than deleted.
- Session-host activity status (#412) now distinguishes a freshly loaded owning runtime
  from historical conversation state. Loading a saved conversation creates a new owning
  runtime rather than attaching to the former process, and a load that admits or resumes
  no work reports known idle agent status and zero background-task/shell activity at its
  first successful Ready presentation, not eventually. Former counts, busy state, and
  unknown or incomplete telemetry are never replayed as that runtime's activity; work
  that actually starts or resumes is counted from its own current lifecycle
  observations. Stale or unknown activity also recovers independently: the host discards
  the affected ephemeral telemetry understanding and requests the owning client's
  complete authoritative current census from its live sources instead of re-reading a
  cached aggregate or waiting for an unrelated prompt, task, or event. The canonical
  live-source census stays separate from historical cleanup uncertainty, an explicit
  source refresh re-observes all sources even when cached, and recovery is one bounded
  authenticated host-to-client request per attempt, event-driven with no periodic or
  global polling. Healthy clients re-establish their actual zero or nonzero value across
  repeated episodes without a new prompt, task, manual refresh, or client restart, while
  genuinely unreachable or incomplete live evidence remains unknown. Durable
  task/group/recovery records, ownership/security identities, stop/remove safeguards, and
  saved-conversation behavior are unchanged; recovery never coerces an unavailable
  status to zero, erases a lost owner's retained state, or restarts a client or purges a
  cache to obtain status.
  Reporters that do not answer the census remain unknown, so this is a truthful
  additive authenticated control request with no configuration or package-layout
  change. The reported symptom's exact trigger and any native-platform certification
  remain unestablished.

## [0.1.0-dev.179]

### Fixed

- Disposable producer caches now clean up progressively instead of stopping at startup or
  reporting work they did not do (#385). The launcher's `.pi-review-gate/{build,
  pi-runtime,node}` caches keep their independent per-type target of five, but one cleanup
  pass now shares a single runtime budget and deletes one entry at a time, so a large or
  deep generation is actually reduced by every pass and finished by later ones; the budget
  is checked as the walk deletes, never only between whole generations, and reaching it
  never leaves a pass with zero progress. Compatible source-build and Pi runtime reuse, and
  each settled preparation, run the same bounded pass and never treat the generation the
  launch is using as a candidate, so a warm startup converges older generations without
  installing, compiling, or recreating anything. The CJS, POSIX, and native PowerShell
  producers share those rules, and no count, inventory, or cleanup outcome refuses a start.
  `.producer-active` markers and `.admission.lock` records now name their owner as a pid
  plus a targeted birth identity, so an abandoned record whose pid was reused is reclaimed
  instead of pinning a generation, while a legacy pid-only record is still honored for its
  genuine owner; missing or malformed metadata protects nothing and no real in-flight
  producer is deleted.
- A starting session host and producer-owned cache reclamation no longer race for the same
  agent directory (#385). Taking host ownership and destructive reclamation of those caches
  share one canonical per-agent coordination entry,
  `<agentDir>/session-host/host-coordination.lock`, published already complete (`pid` plus
  one per-platform birth identity) through an atomic no-overwrite hard link. Cleanup holds it
  only while it removes excess generations and creates its own, rechecks the existing
  ownership record after any wait or stale/malformed recovery and at every destructive
  boundary, and skips reclamation (with a truthful bounded warning) when the entry is
  unavailable instead of racing an ownership acquisition it cannot exclude. The launcher
  takes the same entry before its final build/Pi revalidation, the host-entry load, and the
  ownership claim, revalidates the prepared build and selected runtime with the existing
  validation authority inside that hold, re-prepares or reselects through the existing
  selection path when a concurrent preparation reclaimed them, and hands the entry back once
  the host's ownership record exists. Dead, malformed, pid-only, or pid-reused coordination
  metadata is reclaimed rather than gating startup, while a birth query that temporarily
  fails is never treated as a proven mismatch: a live holder's entry stays honored, so no
  actor can steal a live destructive holder's mutex mid-deletion. A live host's generations
  stay untouched. Cleanup-specific disposal is also less artificial: a special leaf entry
  (FIFO, socket, or device name) inside a selected disposable generation is unlinked without
  being opened. Producer-owned Node-cache artifacts have no directory-name exemption
  from reclamation.

## [0.1.0-dev.178]

### Fixed

- Startup no longer stops because disposable cache capacity is full (#385). The
  session-host launcher's `.pi-review-gate/build/`, `.pi-review-gate/pi-runtime/`,
  and `.pi-review-gate/node/` trees are created only by these producers, so their
  contents are disposable by location: five or more legacy, failed, or
  receipt-less generations are reclaimed best effort down to the independent
  per-type target of five and startup proceeds. Removable stale/malformed non-live
  locks are reclaimed, including directory/link-shaped metadata. Cleanup warnings
  (a live producer lock, unreclaimable entry, or real filesystem failure) are reported
  truthfully without a cache-capacity startup refusal and without claiming a
  deletion that did not happen. A live owner-pid marker prevents cleanup from
  reclaiming a generation another producer is still filling; generation roots are
  fenced before marker inspection so a direct-child link never exposes outside
  data, and only a valid live-owner record protects an entry. An incomplete
  isolated-Pi version root that cannot be reclaimed falls through confined
  `pi-<version>.<n>` generations without a fixed limit (later launches reuse any
  valid generation for that exact version), and the same-version replacement path
  honors the live-owner marker, so a concurrently filling generation is never
  deleted. Startup is not stopped by any of these cases. Ordinary nested content
  inside a selected disposable generation is removed with it. The
  previous durable lifetime receipts, holder pins, mount census, and Windows
  count-only admission gate are removed; active sessions remain guarded by the
  session host's existing exclusive agent-directory ownership record, and
  cleanup is skipped while that record exists. Prepared-build reuse/freshness validation, supported installed-Pi
  preference, isolated-Pi package/version validation, and the checksum-pinned
  fresh Node extraction/argv/environment behavior are unchanged.

## [0.1.0-dev.177]

### Added

- Review evidence controls (#303): **Reviewers → Evidence methods** independently
  selects **Tools + workspace changes** (default) or **Tools only** for the scope-only
  **Primary / top-level**, **Isolated worktree**, and **InPlace** rows. Workspace changes
  means whole-workspace snapshot/diff review evidence; both methods retain bounded tool
  observations, task/assistant context, and reviewer read access. Separate snapshot-failure
  fallback defaults **Off**; canonical `review.evidence` booleans are unchanged. Root
  Escape applies for the session, Save/Ctrl+S persists (including nested Ctrl+S),
  and Cancel preserves the live choices from before the visit. Effective Primary
  **Tools + workspace changes → Tools only** resets current evidence with a prominent
  warning; **Tools only → Tools + workspace changes** retains it
  and starts a new snapshot baseline. Workers pin evidence/fallback policy at firing/queue
  admission: each Start/Add task independently, scheduled tasks at actual firing, not
  schedule creation. Already queued/running tasks retain it through corrections, retries,
  and continuations; later Add tasks capture the then-current live choice, without
  reconfiguring in-flight tasks or freezing all routing/reviewer selections.
- Enabled snapshot-failure fallback (#303) uses retained current tool evidence for
  eligible review-evidence capture failures, including the first Primary or InPlace
  baseline before work, with a durable truthful basis, prominent origin-correct warning
  on every occurrence, and reviewer/user/model disclosure. Fallback is not sticky:
  snapshot-preferring policy retries later cycles/continuations; later success neither
  fabricates earlier coverage nor discards retained current-work tool evidence. Missing
  observations do not block degraded review: collected evidence, adapter/capture limits,
  and provenance-labelled claims/context remain visible, never proof of clean work or no
  effects. **Tools only** omits only filesystem/Git review snapshots subject to outside-writer
  contamination, not bounded tool/path/content observations or read-only inspection.
  It never implies approval or full snapshot coverage.
  Missing/corrupt persisted evidence, cancellation, review errors,
  isolated construction capture, checkpoint, and landing requirements remain blocking;
  shared isolated stages may still require snapshot capture for durability. The public
  review guide includes a disposable-candidate manual exercise and the supported
  `SCRIPT`/independent `REPORT` example, with adapter and attribution limits and
  InPlace's post-hoc/no-rollback boundary preserved.

## [0.1.0-dev.176]

### Fixed

- Review cancellation (#397): automatic reviews, `/review-now`, and reviewer questions
  now report stopped reviewer processes only with positive process-settlement evidence.
  Bounded teardown without confirmed cleanup explicitly reports termination unconfirmed;
  an uncertain reviewer cannot be masked by a settled sibling. Cancellation results and
  tombstones retain termination diagnostics, but discard partial verdicts as before.
  Cancellation authority, teardown deadlines, baseline preservation, and popup Escape
  ownership are unchanged. Production regressions cover uncertain and confirmed
  automatic and command cancellation on native Windows.

## [0.1.0-dev.175]

### Fixed

- Codex executor terminal cancellation (#425) starts owned teardown without
  waiting for an interrupt reply or ordinary turn timeout, fences late
  replacement work, and preserves truthful concurrent steering acceptance and
  completed output. The existing two-second SIGTERM-to-SIGKILL escalation now
  has a seven-second close/drain bound and a separate five-second lifecycle
  persistence bound. Unconfirmed cleanup or exit publication retains writer
  ownership without checkpointing or retrying; native acknowledgement alone
  never proves child quiescence. Recovery and result finalization do not rejoin
  timed-out lifecycle publication tails, and a best-effort interrupt's input
  failure does not discard late acceptance replies for previously sent steering.
  Nonterminal interrupt-steering is unchanged.

## [0.1.0-dev.174]

### Fixed

- Session-host development builds and isolated Pi provisioning (#385) now reserve capacity
  before artifact creation, independently limiting each disposable cache to five
  generations including setup residue. Settled unused generations can be reclaimed;
  live, uncertain, legacy, or unsafe generations instead block admission. Validated
  build reuse and installed build-free startup remain unchanged. Normal complete
  POSIX host shutdown explicitly releases consumer pins; native Windows uncertainty
  remains protected. Fallback Node wrappers now independently reserve one of five
  artifacts before downloads/extraction. POSIX reclaims settled path-owned contents
  and makes a runtime inactive only after explicit consumer quiescence plus exact
  CJS process exit. The POSIX supervisor forwards PID-targeted termination signals to
  its exact child and waits through signal-interrupted waits, preserving inherited
  terminal streams and the child's eventual exit status. Fresh checksum-pinned
  extraction and supported PATH-Node preference are unchanged. Cleanup refuses mounted
  generations and descendants before traversal and rechecks bounded native mount
  evidence before deletion. Native Windows refuses a sixth artifact without
  reclamation; native rolling cleanup remains unresolved.

## [0.1.0-dev.173]

### Fixed

- Tool-derived file evidence (#302): preserve UTF-8 filenames across Pi RPC stdout
  chunks; recognize attached literal shell output redirections without selecting
  command-like text inside quoted data; and disclose unavailable outside-root
  observations instead of reading a privacy-redacted or truncated pathname as a
  different filesystem address. Focused regressions inspect retained review content,
  including script edits alongside independently generated reports. Snapshot-default
  review scope, failed/partial-operation evidence, reviewer requirements, and
  checkpoint/landing behavior are unchanged. The review workflow documents producer
  and adapter coverage, isolated-worker limits, and remaining attribution uncertainty.

## [0.1.0-dev.172]

### Fixed

- Shared pending-input popup (#436): in Pi fullscreen mode, the popup claimed every
  non-wheel pointer event inside its bounds, which blocked Pi's own text selection
  over the popup and, with it, native copy/paste. Only a left press that lands on a
  currently drawn, live menu entry is claimed now; a press or drag on body text,
  headings, the fixed hint, separator rules, padding, or blank cells is left to Pi's
  native selection and copy-on-select, which read the visible popup rows — including
  their current scroll position and wrapping — and nothing offscreen. Deliberate item
  clicks, Enter/Escape, the native free-text field and paste, choice and Decline
  actions, notice More details/Close, keyboard-only popup scrolling (the mouse
  wheel keeps its unchanged native behavior), session
  isolation, and the content-sized compact layout are unchanged. Non-primary presses
  keep their previous foreground ownership. Headless regression coverage drives the
  installed runtime's SGR parser, overlay dispatch, native selection, and clipboard
  seam rather than calling the extension's handler directly.
- Shared pending-input popup (#436): with Pi's copy-on-select setting off, Pi's
  configured explicit copy shortcut (`app.message.copy`, **Ctrl+X** by default and
  honored live from `keybindings.json`) now copies a selection made over the popup
  while its overlay holds focus, using Pi's own public fullscreen-selection clipboard
  path. Copying no longer requires enabling copy-on-select or closing the popup, and
  the host's copy-on-select setting is never changed. Opening the popup clears a
  fullscreen selection inherited from before it opened (the host's public
  `resetTextSelection()` lifecycle call), because such a selection is anchored to the
  transcript's scroll view and would otherwise let the key read hidden scroll content
  instead of the visible popup. The key is consumed only when a
  fullscreen selection is live and copy-on-select is off; with no selection,
  copy-on-select on, or a host without that public surface it keeps its existing
  editor/navigation/paste behavior, and it never falls back to the last assistant
  message or other hidden conversation text. Exactly the currently visible popup rows
  are copied, including their wrapping and scroll position. A rejected clipboard seam
  is swallowed without closing the popup or claiming success. The explicit-copy path
  is covered by configured-key bytes driven through the installed runtime's parser,
  overlay dispatch, native selection, and recording clipboard seam, including a
  regression that selects transcript text before the popup opens and proves the popup
  neither inherits nor copies that hidden-scroll selection.

## [0.1.0-dev.171]

### Added

- Settings tools (#434): `/review-settings` gains one **Tools** subsection that owns two
  independent exact-name deny multi-selectors — **Top-level tools** and **Executor
  tools** — where a checked row is denied. Enter toggles the highlighted row, **Back**
  and Escape return to the Tools root, root Escape applies the draft to the running
  session, Save/Ctrl+S persists it, and Cancel discards it. A saved name the live
  inventory no longer offers stays a reversible `[not currently available]` row for the
  whole menu session, including after Back and re-entry, and a denied name is never
  converted into an allowed one by inventory drift. The lists are stored as
  `tools.topLevelDeny` and `tools.executorDeny`: exact literal names (never patterns,
  prefixes, or globs), each defaulting to an empty list that denies nothing, with a
  malformed list recovering independently to its empty default and a startup warning.
  `tool_search` is the reserved discovery loader: it is never a selectable candidate in
  either list, and a raw `tool_search` entry is rejected by strict validation on write
  and omitted by startup recovery rather than applied, so the loader is never denied.
  A top-level denial is withheld from the primary's admission, startup inventory,
  `tool_search`, and normal declarations without affecting executor eligibility; an
  executor denial is withheld at catalog capture from newly admitted execute/inplace
  workers without affecting the primary. Denials only narrow: Pi's
  `--tools`/`--exclude-tools`/`--no-tools`, the operating mode, launch and role ceilings,
  and the existing feature settings stay authoritative; unchecking a denial restores
  only that tool's ordinary eligibility. Top-level denials apply at the next applicable
  model set write, without interrupting an in-flight run or reloading; executor denials
  apply to new admissions through the shared `SubtasksStart`/`SubtasksAdd`, scheduled, and
  human paths, while research tasks are unaffected and already-admitted queued or running
  tasks and their continuation turns keep their captured authority. A denied call fails
  closed without executing on direct, nested, codemode, and wrapper paths. The scoped
  settings explanation is added where the host establishes the cause — a call refused at
  the `tool_call` admission check, a direct call clarified at Pi's `message_end` seam, or
  a nested call Pi recorded on the wrapper's tool result. An early native rejection that
  leaves no recorded invocation — codemode's own proxy refusing a non-callable
  direct-exposure member before `ctx.executeTool` runs, for example — keeps Pi's own
  truthful error rather than gaining a settings attribution, and still executes nothing.
  A delegated executor omission is explained from that task's fixed captured catalog
  instead of the current deny configuration. Pi itself is unchanged, so a denied
  name can remain visible to Pi's native callable metadata (`ctx.tools`, an active
  codemode description, or an earlier transcript entry); normal declarations, the startup
  inventory, and review-gate's `tool_search` omit denied names, and no denied call
  executes. No plugin is disabled, no effect is sandboxed, and no wildcard policy is
  added. The checkout also ships `scripts/pi-review-gate-tool-denial-sandbox.cjs` and its
  fixture, which stage a disposable isolated sandbox and print the supported command for
  manually exercising both lists against a real Pi session and a new executor child.

### Changed

- Settings tools (#434): **Deferred Pi tools**, **YouShouldKnow notices**, **Completion
  guidance**, and **Web** move from the `/review-settings` root into the new **Tools**
  subsection. Their labels, stored keys (`execution.deferredPiTools`,
  `youShouldKnow.enabled`, `youShouldKnow.completionGuidance`, and `web.*`), defaults, and
  runtime behavior are unchanged; only their location and the root's consolidated
  **Tools** row summary change.

## [0.1.0-dev.170]

### Fixed

- Native Pi tools (#421): top-level tool discovery now follows the tools Pi's registry
  currently permits instead of the conversation's restored tool loadout. A resumed
  (`--continue`), switched, or forked conversation previously advertised only the tools
  its transcript had loaded, and a Plan/research conversation resumed in a write-capable
  mode lost its baseline writes. Now every registered, non-hidden tool is a
  `tool_search` discovery candidate, bounded by the operating mode and live feature
  settings, and the role baseline (`read`, `bash`, `edit`, `write`, `grep`, `find`,
  `ls`, `ApplyPatch`, `SubtasksStart`, and `powershell` where registered and
  authorized) is rebuilt from the live registry. Nothing is persisted or restored as
  authority. Entering Plan/research removes forbidden tools even when they were loaded
  (loaded read-only tools stay loaded), and
  leaving it rebuilds the tool set from the registry at that moment, so forbidden tools
  loaded with `tool_search` before the switch need `tool_search` again. No launch
  selection or restored declaration decides admission: a registered `codemode` is now a
  candidate in manual launches too (the launchers' codemode marker no longer changes
  authority). Shells keep their existing parity: `bash` and `powershell` both start
  active wherever both are authorized. Pi registers its builtin `powershell` on every
  platform but can run it only on Windows with `pwsh.exe` or `powershell.exe` on
  PATH, so that builtin, identified by the provenance Pi reports, is now withheld from
  discovery, the baseline, and new worker catalogs on other hosts. Extension or SDK
  tools named `powershell` are unaffected. Explicit `--tools`/`--exclude-tools`/`--no-tools`
  restrictions, hidden or withdrawn registrations, the YouShouldKnow notice setting,
  native MCP enablement and exposure, and delegated workers' fixed captured catalogs are
  unchanged.
- Native Pi tools (#421): `tool_search` now confirms each activation from Pi's actual
  active set and reports a match Pi declines as not activated and unavailable instead
  of activated or already active. On Pi 1.3, a `--tools` allowlist that names no
  `mcp__` entry keeps `direct`-exposure MCP tools registered (so they stay listed as
  candidates; Pi has no public per-tool activatability query) but never declarable;
  such a search previously claimed success. A selection Pi declines later is dropped
  rather than kept as loaded, and direct calls now require Pi's actual active set
  (nested codemode/deferred callability is unchanged). Pi's policy and `/mcp` exposure
  are unchanged.

## [0.1.0-dev.169]

### Added

- Shared pending-input popup (#431): in Pi fullscreen mode, a left-button press
  highlights a visible menu entry and a completed single click invokes its existing
  Enter action, including submitting a suggested question answer. Pending-item rows,
  free-text entry and Decline rows, and notice More details/Close actions use the same
  shared interaction. Hit testing follows the drawn layout, including wrapped rows, the
  current keyboard scroll position, the fixed keyboard hint area, small and resized
  popups; non-item content and the hint never activate a neighboring or hidden action,
  and a press never scrolls the popup. Popup clicks stay with the foreground popup, and
  normal native routing resumes on close. Scrolling remains keyboard-only and the mouse
  wheel keeps its native behavior. Keyboard controls, action meanings,
  originating-session delivery, content, and tool schemas are unchanged; regular mode
  remains terminal-owned.

## [0.1.0-dev.168]

### Changed

- Shared question/notice popup (#413): the keyboard hint stays visible in a fixed area
  below the popup body, and the complete question or notice text, context, choices,
  **Type something…**, **Decline**, and notice actions scroll together. Long questions
  and notices open at their beginning instead of at the first choice. Up/Down still
  move the selection and bring the selected choice or action into view, also at the
  first or last row. Editing input brings the free-text cursor back into view, and
  while editing the hint says to press Esc before using the scroll keys. Resizing keeps
  the scroll position within the new bounds with the complete re-wrapped content
  reachable. Small popups first shorten the hint and then drop their blank padding
  rows; in three- or four-row terminals the frame rules give way too, so at least one
  content row always stays visible and scrollable. The popup keeps its content-sized
  height and position with the conversation visible around it. Scrolling stays
  keyboard-only: the popup adds no mouse handling, so mouse wheel behavior is Pi's and
  the terminal's own. The scroll shortcuts and their one-line step, choice, free-text,
  Decline, notice-action, and Escape/review behavior are unchanged.

## [0.1.0-dev.167]

### Fixed

- Delegated execution (#191): a human `/subtask-interrupt` is now visible to the next
  model request. Previously the command reported only to the UI. It now queues a context
  note in its own session, which never starts a turn. The note carries `User intent:
  interrupted by user; do not restart without authorization.` beside the truthful
  settlement from the request's own command records: stop acknowledged, the current
  queued attempt stopped before startup (never implying that earlier attempts left no
  work or checkpoint), not confirmed, or rejected; and for `interrupt_with_merge`,
  merge acknowledged, failed, pending, not attempted, or unrecorded when the request
  failed without any merge record (attempt unknown, no landing confirmed). An execute merge queues the intent before any
  landing or conflict notification it triggers. Model `SubtasksInterrupt` results add
  the same settlement lines with the model origin, also when the merge throws.
  Nothing is queued after the owning session ends. Interrupt, landing, review, and
  wake behavior are unchanged.

## [0.1.0-dev.166]

### Fixed

- Optional session host (#428): xterm parser diagnostics no longer reach the real
  terminal outside the composed frame. Each child's virtual terminal hands the pinned
  xterm parser its own private logger instead of the host console. A malformed child
  sequence (for example an unterminated CSI followed by a non-ASCII character) can no
  longer paint a `Parsing error` dump onto stderr that later redraws leave on screen.
  The log level, parser recovery, valid and chunk-split sequence rendering, graphics,
  clipping, input routing, focus, and session ownership are unchanged. A few internal
  xterm messages that call the console directly remain outside this per-terminal
  logger. Constructed-input tests do not establish the cause of any earlier on-screen
  corruption.

### Added

- The session host shows a clearable warning when xterm reports a warning or error:
  a right-aligned header notice plus a host-owned **Terminal diagnostics** roster
  entry. Pressing Enter on the fully drawn entry while the roster has focus, or
  clicking it, clears exactly the drawn count. A later error warns again. Clearing
  never touches the log or changes focus, the active Main owner, or any child's
  input; Main-focused keys stay native input. Bounded structured records (run
  identities, parser state and active parameters, labelled logger-call-site stacks,
  and no raw terminal bytes, conversation text, credentials, or logger arguments) are
  kept privately at `<agentDir>/session-host/terminal-diagnostics.jsonl`. Retention
  is exactly the active file plus `.1` and `.2`, at 5 MiB each. Every file a run
  writes, including each file after rotation, starts with that run's identity record.
  Persistence creates nothing until a diagnostic occurs, refuses unsafe or
  unrecognized files without modifying them, shows a payload-free save-failure
  warning without stopping work, and settles at shutdown. A failed final sync, or
  any persistence failure first seen during shutdown, is reported as a cleanup
  failure. No setting, transmission, polling, or daemon is added.

## [0.1.0-dev.165]

### Removed

- The deprecated legacy array forms of the `externalAgents` and
  `execution.workerResources` catalogs are no longer imported or converted
  ([#116](https://github.com/rfairburn/pi-review-gate/issues/116)); only the
  canonical ID-keyed object catalogs load. Strict validation rejects an array
  catalog, and startup recovery reports it as an unsupported field and continues
  with the remaining valid settings under the existing recovery rules, without
  converting, rewriting, or deleting the stored file. No replacement automatic
  conversion exists. Canonical catalogs and their consumers are unchanged: ordered
  execute/research priorities with per-entry reasoning, ordered primary/subtask
  reviewer lists, resource IDs and shared `maxConcurrent` capacity, and the rule
  that a missing or empty priority means no models.
- Migration for a legacy array config: back up the file, load it with the published
  conversion-capable prerelease
  [b164](https://github.com/rfairburn/pi-review-gate/releases/tag/b164)
  (`0.1.0-dev.164`), explicitly save once through `/review-settings` there, and
  then upgrade; the saved canonical config loads without conversion. Do not save
  settings with a release lacking the import while the file still holds arrays,
  because that save does not carry them forward. Full steps are in
  [Configuration](docs/configuration.md#removed-legacy-array-catalogs).

## [0.1.0-dev.164]

### Changed

- The Windows `cmd.exe`-rooted settlement descendant check reports which bounded
  stage refused: the existing settlement refusal keeps its exact wording and
  appends one fixed sanitized stage code (`[lineage stage: <code>]`) covering
  preflight, the single bounded query child (spawn failure, nonzero exit, output
  cap, or a timeout positively witnessed by the verifier's own deadline callback
  rather than inferred from a kill flag, signal, or elapsed time), the native
  ancestry script's sentinel branches, the local evidence validator, and the
  final owned-root liveness check. This is diagnostic-only (#335) and identifies
  no cause: acceptance conditions, the 5-second/4KiB/64-step bounds, the single
  query child with no retry, owned-root ownership, PID binding, and the receipt
  wire schema and HMAC identity are unchanged, and no query output, error text,
  command line, host path, or PID is ever reported.
- The Windows launcher workflow adds one manual-dispatch-only sampling step (#335):
  five fixed fresh invocations of the existing compaction-recovery child case, each
  in its own `node --test` process selected by a name pattern anchored to that exact
  title and reusing the pinned installed Pi 1.3.0 environment, so every sample starts
  its own owned children and the unmodified lineage query verifies each fresh child
  once. All five samples run regardless of an earlier failure, every exit code is
  collected, and any failed sample fails the step; nothing is rerun, no sample stops
  the loop early, and a sample that ran no matching case counts as failed. Required
  checks, the case and its assertions, and every process, lineage, and job deadline
  are unchanged: fixed sampling is diagnostic evidence, and a green run establishes no
  cause and applies no correction.

## [0.1.0-dev.163]

### Fixed

- Reduce Codex app-server JSON-RPC line-framing CPU and allocation amplification
  (#239): each stdout data event is now searched for line breaks only within its own
  decoded text, and an incomplete line is assembled once when its newline arrives
  instead of the whole pending prefix being rescanned and recopied on every event.
  The protocol and framing semantics are unchanged: there is still no frame-size cap
  (an unterminated line is retained in full), a final line without a newline is still
  never parsed, and the retained stdout/stderr capture limits are unchanged.

## [0.1.0-dev.162]

### Changed

- Upgrade the current Pi integration target to 1.3.0 across isolated runtimes,
  native-host acceptance, and the pinned pi-tui alias (#417). Supported floors and
  older compatibility fixtures remain unchanged.

## [0.1.0-dev.161]

### Changed

- Consolidate equivalent durable-publication mechanics behind the execution writer's
  existing replace/exclusive facades and a shared best-effort directory-sync helper
  (#244). Per-writer permissions, directory creation, publication, fault, and cleanup
  policies remain unchanged, including capture-record default modes and the session
  sidecar's private no-mkdir contract.

## [0.1.0-dev.160]

### Fixed

- The wave capture record (`<waveRoot>/capture.json`) is published through the shared
  durable atomic writer: the complete record is staged in an owned same-directory
  temporary file, file-synced, and atomically renamed onto its final name before a
  successful capture returns, so a reader sees either the complete record or none
  (#235). The record keeps its previous file mode (the filesystem default inside the
  private `0700` wave root) through an opt-in that leaves other durable records at
  `0600`. Record fields, bytes, identity, lineage, retry, cancellation, failure
  cleanup, and fail-closed reader validation are unchanged, and directory sync stays
  best-effort rather than a power-loss guarantee.

## [0.1.0-dev.159]

### Fixed

- Loaded sidebar sessions re-establish truthful current activity from fresh,
  exact owning-source observations at startup/restore and event-driven recovery
  points (#382). Stale unknown telemetry can recover to idle/zero or actual
  running/nonzero work without a new prompt, task, or manual refresh. Source
  initialization and replacement no longer leave avoidable uncertainty sticky;
  incomplete observations remain unknown and stale replies are rejected.
  Ephemeral activity reconstruction leaves durable records, cleanup ownership,
  cancellation, and stop/remove settlement safeguards unchanged. No polling,
  blanket zero fallback, or Pi compatibility-floor change is added.

## [0.1.0-dev.158]

### Tests

- Test-only web launcher coverage (#246) invokes byte-for-byte copies of the
  production `pi-review-web.sh` / `ensure-ddgs.sh` files in isolated fixtures and
  smoke-tests the installed package wrapper/helper with controlled dependencies. It
  pins source build ordering and status, packaged no-build behavior, exact argument
  boundaries and CLI status, missing-CLI and provisioning fail-closed paths, and DDGS
  creation/repair, version pin, isolated Python calls, and environment export. The
  package smoke also runs the installed web-bin target against a controlled valid
  venv. Production launchers and defaults are unchanged; these stubs do not prove
  native DDGS installation, live search, or Windows behavior.

## [0.1.0-dev.157]

### Fixed

- An in-place task whose terminal `result.json` publication failed (leaving no
  stored result after the executor had already run and written) is now
  recoverable by an explicit continuation instead of failing before dispatch on
  the write-once launch baseline (#253). A continuation without a stored result
  reuses and verifies the retained original baseline — integrity, task, and
  workspace-root checks unchanged — and recovers the executor session and the
  next monotonic turn number from the durable operation record, resuming the
  session only while the existing selection/fingerprint compatibility checks
  pass; a missing or incompatible session falls back to a disclosed fresh
  session in the same workspace. A missing launch baseline is proof of first
  dispatch only when the durable operation record retains no prior execution —
  after recorded execution it fails closed instead of re-baselining over an
  already-modified workspace — and corrupt, foreign-task, mis-rooted, and
  failed-critical retained state still fails closed. The recorded delta
  keeps pre-fault writes against the original baseline; no automatic retry,
  new marker, or publication-policy change.

## [0.1.0-dev.156]

### Tests

- The two native Windows PowerShell 7 (pwsh.exe) ShellStart cases — pwsh
  preference when both editions resolve, and the pwsh exit-status matrix — now
  treat PowerShell 7 as an optional prerequisite (#406). A verified absence
  (`where pwsh.exe` ran cleanly and found nothing) skips them with a truthful
  reason; a present pwsh runs all existing assertions unchanged. A failed,
  timed-out, or malformed lookup fails with diagnostics instead of skipping.
  Focused tests cover the present, verified-absent, and error/timeout/malformed
  outcomes through an injectable lookup runner. The Windows PowerShell 5.1
  fallback, fail-closed ownership/settlement coverage, and production discovery
  are unchanged.

## [0.1.0-dev.155]

### Changed

- Internal cleanup with no behavior change (#241): 34 identical strict
  unknown-valued record guards now share one dependency-free helper. It still
  rejects only `null`, non-objects, and arrays, and still accepts null-prototype
  and non-plain objects such as `Date` and `Buffer`. The evidence parser's
  exported `isRecord` stays available, and every other guard is unchanged —
  including the permissive guards that accept arrays (deferred native
  `tool_search` schema selection, `/review-settings` UI detection, and scoped
  model thinking maps). New parity tests pin both strict and permissive behavior.

## [0.1.0-dev.154]

### Added

- Direct sidebar launches (`scripts/pi-review-sessions.sh` / `scripts\pi-review-sessions.cmd`
  → the shared `scripts/pi-review-sessions.cjs`) now provision the shipped skills
  themselves before host startup, with no wrapper prerequisite (#378). Every file in
  the canonical publication manifest — orchestrator (with its recovery runbook),
  execution, research, and completion — is refreshed into `~/.agents/skills/` using
  the shared atomic per-file publication, followed by the ownership-safe pre-#151
  generic-location migration. Repeat launches refresh stale skills and reuse
  byte-identical installed files untouched; a missing packaged source or failed
  publication stops startup with an actionable error before the host loads.
  User-owned generic skills, customized copies, overrides, namespacing/discovery,
  session/input isolation, roles/capabilities, cancellation/process settlement,
  and fail-closed provenance/runtime checks are unchanged; per-instance native
  launches still do not republish skills. Focused parity/provisioning tests cover
  the shared and supported POSIX/Windows seams (native filesystem evidence on each
  platform, mocked flow ordering/failure semantics), and the CI `windows-launcher`
  job now runs them natively for direct entrypoint setup evidence — real Windows
  ConPTY and sidebar UI readiness remain out of scope.

## [0.1.0-dev.153]

### Fixed

- Failed initialization of a newly allocated review or reviewer-question bundle now
  drains all started setup work before removing its positively identified temporary
  root (#376). Caller-supplied roots, detected substitutions, symlinks, and uncertain
  identities are preserved; private relocation and identity checks fence deletion.
  Cleanup failures/refusals are reported without masking the initialization error.
  Ownership assumes no hostile external same-user mutation during allocation/identity
  capture or private cleanup: public Node APIs cannot atomically bind creation to a
  directory handle or provide fd-relative recursive deletion. That extreme edge case
  remains outside the guarantee, as detailed in the review workflow documentation.
  Successful creation, retention, recovery/checkpoint evidence, and cache behavior
  are unchanged; no historical temporary-directory sweeping is added.

## [0.1.0-dev.152]

### Fixed

- Escape in the foreground pending-input popup now performs only its existing
  close, back, or native completion-dismiss action, without cancelling an
  automatic or command-driven review underneath it (#387). A separate Escape
  immediately after the popup closes still cancels the review normally;
  pending input alone does not intercept cancellation. Review verdicts,
  cancellation settlement, answers, declines, and notice actions are unchanged.

## [0.1.0-dev.151]

### Fixed

- Non-Git delegated source inventory buffer overflows now identify the actual
  inventory command, safely encoded selected workspace, 64 MiB limit, and original
  overflow code with truthful stdout/stderr context, and recommend choosing a
  narrower workspace (#355). Diagnostics exclude inventory output, file contents,
  and original error stacks or arbitrary properties. The 64 MiB/15-second bounds,
  capture eligibility, temporary-enumerator cleanup, cancellation handling, and
  fail-closed worker admission are unchanged.

## [0.1.0-dev.150]

### Changed

- Shipped skills guide `AskUserQuestion` callers to make delayed/shared-pending
  questions self-contained with relevant task, truthful result or uncertainty,
  concrete decision, and meaningful choice consequences (#373). The orchestrator
  skill owns sanitized observed-result and unknown-evidence examples; the execution
  skill links to that guidance. This is instructional guidance, not guaranteed model
  compliance. Tool schema limits, UI/routing/history behavior, async noninterrupting
  delivery, session isolation/privacy, and authorization/confirmation remain unchanged.

## [0.1.0-dev.149]

### Changed

- Pi 1.2.0 is now the targeted runtime (#388). The optional session host's
  `pi-session-host-tui` dependency is now the `@earendil-works/pi-tui` 1.2.0 alias,
  and `pi-review-sessions` provisions an isolated Pi 1.2.0 runtime when no supported
  installation exists. The locked CI Pi UI and agent-core fixtures and the
  exact-version host checks moved to 1.2.0 too. The supported floors are unchanged:
  stable Pi 1.0.4 or newer for the session host, Pi 1.0.0 or newer for the
  extension, and Node.js 22.19.0 or newer. Canonical Pi packages are still never
  hoisted beside the alias. Host form fields remove only the exact fake-cursor
  markers that pi-tui 1.2.0 wraps around the caret before the unchanged sanitizer
  runs, so text after a mid-line caret stays visible. Saved-session search remains
  adapted from Pi 1.1.0, whose native matcher is unchanged in 1.2.0.
- The replacement `tool_search` declares Pi 1.2's public `reachesTools` contract
  so native MCP discovery and server readiness work, while retaining older-host
  schema recognition and the unchanged authorization ceiling (#388).
- Pi 1.2's new idle custom-run `before_agent_start` event arms the review gate
  without adding user-turn prompt guidance to scheduler or wake messages.
  Idle custom runs started by other extensions also gain review-baseline coverage
  on Pi 1.2. Message-start attribution for this extension's messages, older-host
  fallback arming, and settlement remain unchanged (#388).

## [0.1.0-dev.148]

### Added

- The optional session host gains a bounded native Kitty-image display path for
  directly attached Ghostty Main panes (#363), with per-session image state,
  pane-confined placement, and writer-owned graphics cleanup. Unsupported display
  paths retain native-style image text rather than adding settings or host notices.
  Standalone launchers and image input/model processing are unchanged. Physical
  Ghostty display acceptance remains manual; protocol and PTY tests alone do not
  establish it.

### Fixed

- Hosted output again batches queued text-only chunks before xterm snapshots,
  preserving the earlier scrolling row-diff optimization. Unchanged immutable
  PNGs no longer repeat validation/hash work per redraw, and same-owner image
  moves/crops reuse resident data with scoped placement updates instead of
  retransmitting the PNG. Ownership, clipping, bounded output/backpressure, and
  cleanup/restoration fences remain intact (#363).
- Native synchronized redraws now commit text, cursor, and graphics together,
  with alternate-screen image anchors checked against the completed covered rows
  instead of stale text from an unfinished redraw. This prevents false image
  disappearance and repeated PNG uploads between a native placement deletion and
  its replacement. Frame holds are bounded; retained graphics remain budgeted,
  and incomplete frames cannot authorize native mouse clicks against stale contents
  (#363).
- Unchanged eligible source-sidebar launches reuse a verified completed staged
  build instead of installing dependencies and compiling the extension every time.
  Exact source/toolchain changes invalidate reuse; unsafe or incomplete cached
  artifacts are preserved and rebuilt privately. Per-launch Pi/DDGS validation,
  startup guards, ordinary package/standalone launchers, and native user settings
  remain unchanged (#363).

## [0.1.0-dev.147]

### Added

- `YouShouldKnow` adds session-local notices alongside `AskUserQuestion` (#295).
  Notices use a compact title, complete Markdown body, and optional context retained
  in full. Questions and notice details use one shared native question popup and
  Markdown renderer; question text is rendered as Markdown as well. **More details**
  closes that popup before sending the complete retained body/context as an ordinary
  owner-session request with an explicit natural-language request to elaborate in a
  normal conversation reply. The selected notice is consumed before delivery and is
  not restored after a delivery failure. **Close** removes only the selected notice
  and sends nothing. Contextual ordinary user requests stay scoped to the originating
  session and use existing busy-steering or idle non-interrupting delivery. The shared
  `Pending input` list uses a padded popup framed only by full-width top and bottom
  separator lines, and the single active native answer field stays isolated from the
  saved chat draft. Default-on `youShouldKnow.enabled`
  and `youShouldKnow.completionGuidance` settings control notice availability and the
  supplemental completion prompt; the prompt is supplied only when both settings are
  On and live authorized discovery exposes the tool. Disabling availability preserves
  pending notice actions, and disabling guidance does not block authorized calls. The
  completion skill opts out of native automatic skill routing; it is manually available
  only when installed and discoverable in Pi's active environment. Existing question
  answer/decline behavior and in-memory lifecycle remain unchanged; notices add no
  permission grants, dashboard, or notification channel.

### Fixed

- The shared answer popup uses the host-owned native editor for both input and
  popup rendering, suppressing its ordinary prompt rows instead of creating a
  second render-only editor. Native actions and the single caret stay in the
  popup, and closing restores the independent chat draft and ordinary rendering.
- Background activity counts remain independent of restore-persistence and
  cleanup-ownership failures. Ordinary task updates can recover counts through
  a fresh, authenticated same-owner census; incomplete, unreadable, foreign, or
  superseded evidence remains unknown, and cleanup ownership stays conservative.
- Extension-owned question/notice Markdown, titles, and tool results visibly escape
  terminal controls for display without changing stored data or ordinary model
  requests. A guarded optional Pi Markdown display transformer applies the same
  adapter to native conversation Markdown when available; older hosts retain safe
  extension-owned rendering but cannot sanitize their transcript renderer. CRLF
  remains a structural newline, and printable text, ordinary Markdown, and backslash
  escaping are preserved.

## [0.1.0-dev.146]

### Added

- The session host's always-global Saved conversations picker now supports native
  Pi 1.1.0 `/resume` fuzzy-token, quoted-phrase, and `re:` regex search across native
  session fields, plus confirmed Ctrl+D deletion (Ctrl+Backspace only with an empty
  query). The complete delete confirmation occupies the right/Main pane on wide layouts,
  with the roster retained left and cancel returning to the same picker/query/selection.
  Deletion is trash-first with permanent-unlink fallback, revalidates the exact selected
  saved file, protects current and host-loaded conversations, and refreshes the picker
  with truthful outcomes. Plain `d` remains query text; independent children, Main
  ownership, ordinary native `/resume`, and roster stop/remove behavior are unchanged
  (#372).

## [0.1.0-dev.145]

### Changed

- Explicit **Add Resource** enrollment now inserts newly added entries at priority slot 1
  in each supported execution or research route, preserving existing order and
  model/reasoning pairings. Existing entries are not duplicated or promoted, passive
  settings actions do not reorder routes, and slot 1 remains a preference under the
  existing capacity, scheduler, and failover rules (#370).

## [0.1.0-dev.144]

### Added

- The optional session host can independently remap its existing sidebar toggle and
  roster-only return-to-Main chords (#362) through the private
  `<agentDir>/session-host/keybindings.json` file or the Host shortcuts editor. Missing
  settings retain Alt+Left/Alt+Right; the existing `--sidebar-key` remains a toggle-only
  override. Unsupported, conflicting, unsafe, or unreadable settings fail closed, and
  editor saves are atomic and take effect immediately without changing either action's
  behavior or native Pi keybindings.

## [0.1.0-dev.143]

### Fixed

- The saved-session launch revalidation test now disposes its created fixture
  entries, including the deliberately rejected symlink, on success or failure.
  Cleanup preserves unknown or identity-replaced entries and retains original
  assertion diagnostics. The ancestor-replacement regression also rolls back its
  owned symlink and moved tree after assertion failures. This fixes the concrete
  source-capture blocker in #354; broader suite-wide cleanup remains open.

## [0.1.0-dev.142]

### Added

- Clicking the displayed native Main pane while the sidebar roster has focus now
  returns focus to the unchanged active Main owner and consumes the activating click;
  subsequent input reaches that owner. Sidebar selection and visibility, siblings,
  keyboard controls, and already-focused native mouse behavior remain unchanged.
  Forms, confirmations, and the narrow overlay are excluded (#361).

## [0.1.0-dev.141]

### Changed

- Equivalent executor, review, in-place, wave infrastructure, and operation retry
  delays now share one internal exponential-cap/jitter calculation (#240). Existing
  retry numbering, random draws, wait guards, abort behavior, and settlement policies
  are unchanged.

## [0.1.0-dev.140]

### Changed

- Config fingerprints and session-state digests now share one internal, dependency-free
  canonical JSON serializer (#245). The exact serialized bytes and hash inputs are
  unchanged, so existing digests remain valid; the tests' independent legacy/tamper
  fixture serializers are retained.

## [0.1.0-dev.139]

### Fixed

- Partial follow-up to #353: each existing authenticated `session_start` takes one
  bounded snapshot pass over eligible retired execution sources whose exact
  association inventories were sealed by completed detaches. It reads each eligible
  owner at most once, skips already-proven complete empty sources, and does not
  duplicate an in-flight read. Failed or fresh incomplete/unavailable reads leave the
  affected channel unknown and can be retried only on a later explicit `session_start`.
  A controller/source-fenced stale result leaves that exact incarnation's channels and
  tokens unchanged and can be retried on a later event; a source-list change discards
  the captured pass without restarting it within that event. Later admissions or local
  state/token mutations invalidate the owner's seal. A complete census can
  resolve only that old incarnation's uncertainty, and tokens leave only with
  channel-specific release proof; stopped cleanup ownership remains paired with its
  token, and replacements cannot clear it. Missing, corrupt, unmatched, ambiguous,
  stale, or unavailable evidence, uncertain liveness, and lost runtime/force-merge
  ownership remain unknown. There is no polling, task/user notification, state write,
  task resume, or change to ordinary task token formats.
  Historical onset and any screenshot/Claude-link causation remain unproven; this does
  not claim full resolution of #353.

## [0.1.0-dev.138]

### Added

- Authenticated top-level session-host children can use `SessionSpawn` to create a fresh
  native Pi sibling with an explicit existing workspace, title, and initial prompt.
  The child starts in the background without changing selection, focus, active Main
  ownership, or sidebar visibility; no worktree, clone, or branch is created. The new
  title and prompt are delivered through Pi's public session APIs, with inherited parent
  name/message inputs excluded so literal `@`- and flag-leading prompts are not parsed as
  CLI inputs. Ordinary launches, New sessions, and saved-conversation behavior remain
  unchanged. The spawn IPC privacy boundary and launch-only acknowledgement are
  documented in [the session-host guide](docs/session-host-alpha.md) and
  [security model](docs/security-model.md).

## [0.1.0-dev.137]

### Changed

- The session-host sidebar accepts a single left-click on a displayed instance card as
  that row's existing Enter action: a live instance becomes the active Main input owner
  and focuses Main while sibling sessions continue. A fully displayed Saved-picker row
  follows the existing exact-open, admission, duplicate-open, and lifecycle guards; a
  successful open focuses Main. Click targets are tied to emitted frames, not pending
  redraws, so rate limiting or output backpressure cannot activate an undisplayed entry.
  Clicking existing New/Saved/Quit action entries keeps their forms, picker, and Quit
  confirmation behavior. Keyboard controls and native Main
  mouse handling are unchanged, and sidebar clicks are handled by the host rather than
  forwarded to a native child. No new lifecycle action or conversation wheel/trackpad
  scrolling (#332) is added; Windows runtime caveats remain and this does not certify
  Windows behavior (#323, #345).

## [0.1.0-dev.136]

### Fixed

- Main-focus input no longer reconciles layout or prepares/submits a speculative frame
  when the child screen is unchanged (#350). Child-output `onChange` updates and host
  UI, focus, layout, and resize actions remain immediate and are not gated by this
  check; wheel, keyboard, paste, and click forwarding, ANSI handling, redraw cadence,
  and backpressure are unchanged. Interactive trackpad scrolling in Ghostty was
  manually confirmed smooth with this change; this is a single interactive check,
  not a measured latency result or a guarantee for other terminals or platforms.

## [0.1.0-dev.135]

### Changed

- `/review-settings` separates applying settings from persisting them (#294). Root
  Escape applies the edited configuration in memory for the current session only —
  through the same validation and managed-image preparation as a save — and never
  writes the configuration file, so a later `/reload` re-reads the file and may
  discard those choices. Reopening the menu shows the in-memory choices, and an
  immediate **Save changes** or Ctrl+S persists them. Explicit **Cancel** discards
  this menu's edits and restores the settings that were live when it opened,
  including any earlier session-only choices, and copies no images. **Save changes**
  and Ctrl+S are equivalent permanent saves, and Ctrl+S works from any settings
  submenu. Submenu Escape/**Back** navigation, the current-process-only scheduler
  runtime On/Off switch, and existing validation and running-work capture semantics
  are unchanged.

## [0.1.0-dev.134]

### Changed

- Dependency security refresh (#329): the direct `undici` floor moves to `^6.29.0`,
  and the lockfile now resolves `@modelcontextprotocol/sdk` 1.32.1, `fast-uri` 3.1.8,
  `hono` 4.13.13, `ip-address` 10.7.3, and `proxy-addr` 2.0.8, clearing every advisory
  the previous resolution reported: undici WebSocket/retry issues, the MCP SDK OAuth
  authorization-server credential leak, `fast-uri` authority/host confusion,
  `hono` path and parsing issues, `ip-address` IPv6 classifier gaps, and the critical
  `proxy-addr` IPv4-mapped trust-subnet spoofing issue. No audit suppression, install
  scope reduction, or unrelated dependency upgrade is involved; installed behavior,
  the Node >=22.19.0 floor, and the optional `@lydell/node-pty` dependency are
  unchanged, and a fresh unlocked install of the packed package resolves the same
  fixed versions.

## [0.1.0-dev.133]

### Changed

- The optional Windows session host selects the Microsoft ConPTY implementation
  bundled with the pinned public `@lydell/node-pty` dependency instead of Windows'
  inbox implementation; its real Windows acceptance fixtures request the same
  public option. Hermetic native fixtures deny ambient project resources without
  changing user trust policy and require the complete geometry-wrapped Quit pane.
  POSIX PTYs, ordinary standalone launchers, and input/ownership/shutdown safeguards
  are unchanged.

### Known limitations

- Manual Windows validation observed clicks working. That observation does not
  certify other physical mouse input or runtime parity: wheel/conversation
  scrolling, pane-confined selection, complete original Main/outer process
  settlement, the cold hosted launchers, and full terminal restoration remain
  unproven. The real native Main case and both cold hosted-source wrapper legs stay
  explicitly skipped, so green CI still does not certify Windows runtime support
  (#345).
- A cosmetic child-pane flicker on pointer movement and clicks has been observed; it
  is not breakage and not a release blocker (#343).
- Native Pi/review-gate startup latency on Windows has been present since before this
  release and is unrelated to it (#344).

## [0.1.0-dev.132]

### Changed

- The optional session host's sidebar now reports background work as **activity
  intent** rather than as unsettled cleanup ownership (#339). The displayed
  task/shell numbers and the running/idle line read a separate nullable intent
  channel: logical work counts while it is admitted/queued, capturing, running,
  reviewing, accepted, waiting to land, or landing, and while an actual
  force-merge is executing or an accepted continuation is queued/active; a shell counts
  while it is starting/running, including known live owned descendants after a
  Windows shell root exits. A task or shell that stopped — stopped, paused,
  recoverable, failed, or conflict-blocked with no admitted work — reads zero
  even while it still owns recovery artifacts or cleanup obligations. Shells
  continue counting until their activity is observed stopped; reaping or a bare
  error alone is not proof of exit. Unknown or unobserved activity stays unknown,
  never a fabricated zero.
  The status frame gains optional `activeTasks`/`activeShells` fields; an older
  reporter that omits them stays unknown and is never substituted with the
  ownership counts. The separate conservative ownership counts remain on the
  wire and still gate the idle-only stop/remove confirmation and shutdown
  preflight, so retained work is never silently dropped, and a pre-intent global
  registry record keeps its valid ownership counts with unknown intent.

## [0.1.0-dev.131]

### Fixed

- The optional session host's generated-frame writer now defaults to a 16 ms
  minimum redraw interval (about 60 fps), matching Pi's native minimum redraw
  cadence, and emits only rows that changed since the last written frame (full
  redraw on start, a geometry change, or an actual resize notification — even
  one that returns to the previous dimensions — cursor-only sequences for
  cursor moves, no output for unchanged frames); fast invalidation bursts still
  coalesce to the newest frame and a blocked sink retains only the newest
  bounded frame (#332).

## [0.1.0-dev.130]

### Added

- The optional session host now remembers one global sidebar roster in the
  canonical Pi agent directory (`PI_CODING_AGENT_DIR`, otherwise
  `~/.pi/agent`) and restores it automatically from any launch directory:
  remembered rows return in their original order as new independently owned
  children started only from a freshly revalidated saved conversation in the
  exact remembered workspace, with the remembered active entry preserved unless
  a deliberate user action happened while restoration was still running. A
  remembered entry that cannot be freshly admitted — including one whose saved
  workspace changed, or one whose child never reported any conversation — keeps
  its roster position as a bounded, non-activatable error row and never starts a
  fresh session, and a row's remembered identity follows an in-native `/new` or
  `/resume`. Explicit row removal forgets one entry while Quit keeps the roster,
  and one host owns a Pi agent directory exclusively: a second host sharing it
  is refused before it starts anything, with ownership released only after owned
  child state positively settled and otherwise left fail closed (#331).

## [0.1.0-dev.129]

### Added

- Optional `pi-review-sessions` terminal host alpha for same-machine POSIX
  macOS/Linux (#323, related research #274). Each explicitly created row owns
  an independent native Pi process, workspace and native conversation, sharing
  ordinary native Pi configuration/resources without per-window profiles.
  Highlighting or hiding a row changes no ownership;
  activation is explicit and input is never broadcast. The separate launcher
  requires Node 22.19.0+, stable Pi 1.0.4+ and a supported readable Node CLI
  entry; provisioned Pi, the matching TUI dependency and native UI acceptance
  fixture are pinned to 1.1.0. Parent resume/session/storage overrides are rejected; ordinary native
  arguments and commands remain native. Public terminal APIs, independent
  headless surfaces and bounded generated frames provide text/SGR display and
  observed generic sidebar status, with explicit Unicode, mouse and platform
  limits. Existing standalone launchers remain unchanged. See
  [the alpha guide](docs/session-host-alpha.md).

### Fixed

- Background-shell exit cleanup preserves native and foreign asynchronous
  signal handlers through the public, directly pinned `signal-exit` API
  instead of deleting handlers and re-sending signals (#324). Owned-job
  termination/watchdog cleanup and ordinary Windows behavior remain intact.
- Pending-question widgets retain their current-session public widget sink
  separately from fresh shortcut dialog/editor contexts, with stale-context
  fences. Answer completion clears observed pending status without inventing
  lifecycle events or inferring clearance from idle state (#323).

### Known limitations

- Windows sidebar/host runtime acceptance is deferred to #334 for this release: the
  real native Main case (startup, public Quit confirmation, original-process/kernel
  settlement/restoration) and both cold hosted-source wrapper legs (cmd and direct
  PowerShell) are retained in the suite but explicitly skipped, so green CI does not
  certify Windows runtime support; the Windows sidebar/host remains optional
  experimental. The hosted **Main** mouse routing limitation also remains unresolved
  (#334): the pane does not accept ordinary terminal mouse tracking/SGR reporting, so
  terminal-like selection can span panes and wheel input can move editor history
  rather than the full conversation; no proven cause. The mouse-specific assertion is
  temporarily deferred to that ticket, not fixed; production ownership guards and the
  remaining tests stay enabled.
- The recurring Windows delegated Pi RPC descendant-proof launch failure remains
  unresolved (#335). The Windows-only alias-independent RPC case is temporarily
  deferred to that ticket, not fixed; production ownership guards and the remaining
  tests stay enabled. Ordinary standalone launchers, POSIX behavior, and shared
  native configuration remain unchanged.
- The Windows device-attributes query/reply witness remains unresolved (#337):
  the expected device-attributes reply was not observed in either Windows
  22.19/24 alpha lane, so that single assertion is temporarily deferred to
  that ticket, not fixed; no cause is established and no Windows compatibility
  claim is made. It belongs to the broader #334 Windows-host follow-up. Production
  ownership guards and the remaining tests stay enabled.

## [0.1.0-dev.128]

### Fixed

- A Claude Code executor no longer ends its run on a successful turn result while
  native background work is still running (#218). The adapter tracks the Agent SDK's
  authoritative `background_tasks_changed` level signal — the complete live background
  task set under replace semantics, covering Bash `run_in_background` commands and
  background subagents — and holds a successful result instead of treating it as final
  while that set is non-empty. The streaming session stays open, so live steering and
  explicit interruption keep working, and once the level reports no live task the
  adapter requests one inspection turn so the worker reads the completed task results
  before normal settlement, and a later turn that replaces or interrupts that
  inspection earns a replacement inspection so normal success always follows a
  completed one; a failed turn result stays terminal and is never replaced by a later
  turn. The configured executor timeout is unchanged and remains the
  absolute bound of the whole run — unlike the Pi executor's verified process-group
  readiness, native Claude background work never suspends it — and cancellation,
  interruption, steering retargeting, and research restrictions are unchanged. When a
  successful background launch is never reported in the SDK membership level, that
  membership is malformed, or the stream ends while background work is still
  outstanding, the run fails closed as a protocol failure instead of normalizing on a
  result that predates the unfinished work; a rejected background launch is not treated
  as in flight, and earlier membership evidence never discharges a later launch — a
  launch is verified only by a membership update reported at or after it started.
  Terminal results that cannot be correlated to the current completion target are
  buffered rather than treated as that target's outcome.

## [0.1.0-dev.127]

### Fixed

- Automatic notifications no longer advertise an expansion that cannot happen (#326).
  A notification whose shape cannot be compacted truthfully — unknown, historical, or
  malformed content — already rendered its complete retained text in both states, but
  the shared expansion core still appended the native `(ctrl+o to expand)` /
  `(ctrl+o to collapse)` hint, promising a change expansion could not make. The
  collapsed renderers now explicitly mark such a row as the complete retained text
  (`markFullTextFallback`), and the shared core shows it in both states with no
  expansion hint; a genuinely compact row keeps its hint unchanged. The signal is
  explicit renderer state, never a comparison of rendered lines, so width, theme, or
  partial rendering cannot disable a real row's expansion, and tool-result rows —
  which do not opt into the marker — render byte-identically to before.
- Recovery-required failure notifications now compact from the curated diagnostic even
  when the structured message details are absent or empty (#326). The collapsed
  subtask-event card previously required a usable `details.diagnostic`; when a host or
  history delivered only the retained notification text (the producer's own recovery
  preamble, the literal diagnostic-boundary line, and the curated JSON), the card fell
  back to the full text. The text-only path now recognizes exactly that producer shape,
  validates the embedded JSON structurally, and requires its task/execution/kind/state/
  revision/progress identities and its notice/summary/error text to agree with the
  preamble, so unrelated, inlined, or truncated JSON can never be compacted into a
  misleading recovery summary. Valid structured details remain authoritative;
  nonempty but unusable structured metadata is never replaced by a text-derived
  diagnostic, and a diagnostic recovered from text is rejected when it contradicts a
  supplied taskId, executionId, or state, so the full retained text is shown instead.
  The collapsed card keeps the immediate error and notice plus EVERY recovery action
  visible, expansion still shows the complete retained text and nothing beyond it, and
  contraction restores the compact card. The shared presentation-core unit tests, the
  notification unit tests, and the real-host tests cover absent/empty/valid diagnostic
  metadata, nonempty-invalid and conflicting metadata, identity-inconsistent and
  truncated content, no-hint fallbacks, and the native keyboard/click paths.

## [0.1.0-dev.126]

### Changed

- Worker concurrency and task-submission maxima now reach 128 (#119). The
  user-configured `execution.maxWorkers` range is 1–128 (default 4 unchanged) as the
  session-wide worker budget shared by every group, each `workerResources` entry's
  shared `maxConcurrent` range is 1–128, and `SubtasksStart`/`SubtasksAdd` accept
  1–128 task definitions per call. The three limits stay distinct: how many tasks one
  call may submit, how many workers run at once, and the independently enforced
  per-execution unsettled admission cap, which remains 128. Sequential top-offs after
  tasks settle remain unbounded, and reviewer concurrency still does not draw on the
  worker pool. Queueing, per-resource capacity, review, landing, cancellation, and
  recovery behavior are otherwise unchanged, and the larger maxima imply no
  sustained-operation or performance guarantee.

## [0.1.0-dev.125]

### Fixed

- Notification cards regained the native custom-message theme (#92 correction).
  The #92 expansion renderers re-created the rows bare — compact header/report line
  and expanded retained text rendered directly on the ordinary terminal background
  with the default foreground, so automatic notifications blended with surrounding
  assistant inference text. The five notification families now wrap their rows in the
  host's own native card in BOTH states — the same pi-tui
  `Box(1, 1, (t) => theme.bg("customMessageBg", t))` the default
  `CustomMessageComponent` uses, with the original one-cell horizontal/vertical
  padding and every row (content, wrapped hint, and the blank padding rows) filled to
  the terminal width — and the plain body text and family labels follow the native
  `customMessageText`/`customMessageLabel` fg tokens with the existing outcome colors
  preserved. Every cell stays terminal-safe: at degenerate widths (below the three
  cells the padding needs) the card renders a width-aware narrow path — zero
  horizontal padding, the same vertical padding and background, and rows clipped to
  the exact cell width with the host's own ANSI-aware `truncateToWidth` (single wide
  graphemes clip rather than overflow, with the card background reapplied after the
  truncator's full reset so no cell — padding included — is left unthemed) — so no
  card row ever exceeds the requested
  width in any state. Colors resolve through the theme at render time — no
  snapshotted ANSI,
  no hard-coded colors — so compact and expanded cards follow the active theme
  (including nondefault/custom themes and theme changes) exactly like the host's own
  card. Content, expansion, click behavior (any card content or padding location
  toggles that one item), hints, degradation paths, and tool-result card backgrounds
  are unchanged. The real-host suite establishes the actual card styling (themed
  full-width fill, padding rows, token fg output) in both states, pins render-time
  theme re-resolution including an in-place token change, and the compiled-launch
  PTY regressions (default/remapped/empty binding, independent clicks) still pass on
  installed Pi 1.0.4 and the 1.0.2 pinned runtime.
- Compiled launches now actually wire the shared expansion peers (#92 correction).
  A compiled CommonJS extension entry is loaded by pi ≥ 0.86 through native
  import, whose `require()` calls bypass the extension loader's package aliases —
  so the notification renderers' bare-name `require("@earendil-works/pi-tui")`
  failed, was cached, and every automatic notification silently rendered through
  the host's native full-text fallback (no compaction, no hint, no expansion),
  exactly as reported for installed Pi 1.0.4. The five notification families and
  the shared hint core now resolve their peers through the established shared
  host-relative loader (`src/host-peer-loader.ts`) asynchronously at activation
  and complete during interactive session setup — before pi renders the initial
  transcript — with rendering itself performing no loading; when a peer is
  genuinely unavailable the documented native fallback applies unchanged. The
  configured expansion binding is resolved on the separately evaluated pi-tui
  record from the running host's own keybinding configuration — the host's own
  `KeybindingsManager.create()` static factory, so built-in defaults plus the
  user's `keybindings.json` overrides make a remapped binding resolve exactly
  as the host renders it — never hard-coded; a configured initialization that
  fails installs nothing rather than substituting defaults. Tool and
  notification content, native state, delivery, and model-visible behavior are
  unchanged. The compiled-launch regression
  `tests/message-expansion-compiled-launch.test.ts` drives the real built
  candidate through pi's public `--extension` seam on a real PTY (compact
  two-family rendering with the live hint, default Ctrl+O and a remapped
  keybindings.json binding driven by its real keystroke expanding/contracting
  the complete retained text, a configured-empty binding rendering no hint,
  and independent fullscreen clicks) and is required host coverage; it fails
  with this exact regression on the unfixed candidates.

### Changed

- One shared presentation expansion core (#92). `src/presentation-expansion.ts` and
  `src/presentation-hints.ts` now own the cross-cutting expansion presentation —
  renderer selection, native configured hints, width safety, the visible
  detail-failure fallback, and component forwarding — for every expandable
  extension row. `src/tool-result-expansion.ts` and `src/tool-result-hints.ts`
  become thin backwards-compatible adapters over that core, so tool behavior is
  unchanged: the same registrations, host-owned `{ expanded, isPartial }` state,
  the global keyboard expansion binding (`app.tools.expand`, ctrl+o by default),
  fullscreen per-card clicking, provenance, and native image presentation.
- Automatic notification compaction (#92). Five automatic notification families
  now render through the same shared core as compact, expandable messages:
  `pi-review-subtask-event` (task title, the actual landed/reported/failed/
  conflicted/recovery outcome, available aggregate progress, and a separate full,
  usable report-reference line; actionable failure, conflict, and recovery
  details stay visible without expansion, and in-place settlement is shown
  through the event's own state rather than as a Git landing),
  `pi-review-bg-shell` (job identity, wake reason, exit status where reported,
  and actionable failure or match information), `pi-review-subtask-watch`
  (execution-level active-work summaries, explicitly a checkpoint rather than a
  completion or failure), `pi-review-scheduled-task-event` (schedule identity and
  due occurrence, the truthful skipped/not-run/failed/uncertain outcome and
  immediate action, including retry and duplicate warnings), and
  `pi-review-scheduled-orchestrator-turn` (schedule entry and due occurrence
  only, with no execution or completion claim; the full instructions are one
  expansion away). Expanding a notification shows all of its current
  notification text and nothing beyond it — no report, log, or artifact fetch,
  no polling, execution, or other I/O — and never changes the model-visible
  payload, upstream privacy or retention, delivery lanes, lifecycle tracking,
  wake policy, or scheduler behavior. The existing short subtask launch and
  background-ready notices, hidden messages, and native host-owned messages are
  unchanged. Unknown historical or malformed notification formats fall back to
  the full retained text, and when the host's renderer APIs are absent the
  native full presentation applies. Keyboard expansion follows the same native
  configured binding as tool rows; fullscreen clicking operates a single item
  through the public pi-tui `MouseRegion` with per-message state reconciled to
  the host's global expansion flag; regular mode remains keyboard-only, with no
  host patching and no competing keyboard binding. See
  [Development → Shared native presentation
  expansion](docs/development.md#shared-native-presentation-expansion).

## [0.1.0-dev.124]

### Added

- Re-armable one-shot scheduled tasks (#306). Scheduled task entries accept two
  optional boolean fields, `oneShot` and `alreadyRun`, each `false` by default
  when absent, so existing entries stay recurring and need no migration. A
  `oneShot: true` entry is eligible to fire only while `alreadyRun` is `false`;
  the scheduler records `alreadyRun: true` when execution of a due occurrence
  actually starts — the scheduled worker's prompt delivery for the subtask
  destination and the matching scheduled-message observation inside the host
  run for the orchestrator-turn destination — and never through launch
  admission, queueing, completion, model-reported success, or review results,
  none of which reset the consumed state. Skipped occurrences and launch sends
  that never start leave the flag unchanged. The entry remains in the catalog
  after it runs, disarmed; setting `alreadyRun: true` manually disarms it
  without executing anything, and setting it back to `false` re-arms it for its
  next future cron occurrence under its existing `enabled` setting — no
  immediate run and no catch-up. Cron expressions, schedule destinations,
  scheduler firing reliability, and future-only scheduling are unchanged. See
  the scheduled-task docs, [One-shot entries](docs/scheduled-tasks.md#one-shot-entries).

## [0.1.0-dev.123]

### Changed

- Non-Git parent review checkpoints are no longer written inside the workspace
  (#301). Every record now lives in the live Pi session's namespace under Pi's
  agent-data directory, `<agent dir>/sessions/pi-review-gate/<session id>/checkpoints/`
  (`~/.pi/agent` by default, following `PI_CODING_AGENT_DIR` on every platform), for
  persisted and in-memory (`--no-session`) sessions alike. Review is not disabled for a
  session without a conversation file, and no conversation persistence is enabled for
  one. The location never follows the conversation file (even one inside the
  workspace) or Pi's session-directory setting. Records bind the live session,
  canonical workspace, review window, and a random owner generation; they are private,
  atomically published, and every publication flushes each directory entry it depends
  on. A restart verifies every checkpoint the saved review references before deciding
  whether damage is recoverable. Loading and release re-derive the location from
  the live session rather than any stored path, and only the verified owner generation
  is removed at the existing release points. A record of another session or workspace
  can never be cut over as recoverable damage. For an ordinary project root that
  neither contains the checkpoint store nor lies inside it, no checkpoint bytes are
  written under that root, so delegated task capture of it no longer sees checkpoint
  records or counts them against `maxSnapshotBytes`; the overlapping case is a known
  limitation described below. Ordinary project `.pi-review-gate` content, top-level
  or nested, is captured and reviewed normally. Git checkpoints are unchanged.
- The non-Git checkpoint format is now `prg-parent-raw/v2`. A persisted review window
  that references an earlier non-Git format fails restore closed instead of being
  migrated, and earlier in-workspace `.pi-review-gate/checkpoints` records are neither
  read nor removed. If the agent-data checkpoint location overlaps the captured
  workspace (for example `PI_CODING_AGENT_DIR` inside it, or a non-Git session started
  in an ancestor of the agent directory such as the home directory), non-Git checkpoint
  capture fails closed with an explicit unsupported-configuration error.

### Known limitations

- A workspace that overlaps the checkpoint store is only partly supported in this
  release (#301). A non-Git review root that contains the store, or lies inside it, is
  rejected as an unsupported configuration, as described above. A delegated execution
  target whose tree contains the store is not rejected: its automatic task capture and
  downstream snapshots may include checkpoint record files, and those bytes count
  against capture budgets such as `maxSnapshotBytes`. Keeping the Pi agent directory
  outside review and delegated workspaces avoids both. Follow-up
  [#318](https://github.com/rfairburn/pi-review-gate/issues/318) will exclude exactly
  this extension's checkpoint record files from automatic and downstream collection,
  without choosing another storage destination and while still retaining tool-based
  evidence of modifications to those files. Record file permissions and capture-size
  limits are unchanged.

## [0.1.0-dev.122]

### Fixed

- A Claude explicit Interrupt after non-interrupting steering no longer waits for
  the superseded steering result or the executor timeout. Any terminal result after
  the native interrupt settles the run; a missing acknowledgement or result falls
  back after a bounded wait and closes the session. Steering surviving the native
  interrupt (`still_queued`) is stopped by closing the session rather than running
  afterward, and steering during or after interruption reports non-delivery.
  Adapter acknowledgement requires verified owned process-group shutdown; a missing
  native acknowledgement or unverified shutdown is reported as failed with diagnostics.
  When shutdown is unverified, the operation stays `failed_critical` with its writer
  ownership retained, and the interrupt command is never acknowledged or merged.
  Codex, native Pi, controller queueing, retries, and review gates are unchanged (#310).

## [0.1.0-dev.121]

### Tests

- Make the child-teardown suite's owned fixture-root removal reliable on Windows
  (test-only; #312). Removal still runs only after each recorded owned PID has
  actually exited, then retries a transient Windows directory lock (`EBUSY`,
  `ENOTEMPTY`, `EPERM`) for at most about five seconds. Other errors, POSIX
  errors, and an exhausted budget still fail with the original error code.
  Focused regressions cover the retry rules, and a native Windows test shows that
  removal fails while an owned child holds the root as its working directory and
  succeeds after that child exits. Every existing teardown assertion is
  unchanged, and runtime behavior is unchanged.

## [0.1.0-dev.120]

### Added

- The no-argument `/subtask-steer` now asks, after you pick a task and before you
  enter the instruction, whether to steer without interrupting the active turn
  (listed first) or to interrupt it and then steer. The choice is sent as the
  existing `SubtasksSteer` `interrupt` flag, so it keeps the same task, workspace,
  review gates, transport statuses, and fail-closed handling. Dismissing any prompt
  steers and interrupts nothing. The explicit
  `/subtask-steer <executionId> <taskId> <instruction>` form and the model-facing
  `SubtasksSteer` API are unchanged (#309).

## [0.1.0-dev.119]

### Fixed

- Stop labeling every Claude execution error as an API error; progress now
  includes available subtype and `errors[]` diagnostics. Interrupting steering
  and explicit Interrupt report `model turn interrupted` when an acknowledged
  owned interrupt correlates with abort evidence. Diagnostic-only cutoff results
  require a native interrupt receipt excluding the target from `still_queued`;
  CLIs without that receipt require an explicit abort terminal reason instead.
  Unproven, racing, rejected, and genuine failure results retain failure labels.
  Execution, retry, cancellation, and review semantics are unchanged (#305).

## [0.1.0-dev.118]

### Added

- Create and manage Claude Code and Codex CLI definitions in `/review-settings`,
  editing ID, adapter, roles, timeouts, and human-readable Model/Reasoning
  choices. Release catalogs include versioned Claude models and eight Codex models;
  custom/pinned values remain until explicitly replaced. Model-specific structured
  `reasoningEffort` supports Shared inheritance and explicit role CLI default (not
  off), distinguishes Max from Extra High (`xhigh`), and discloses Codex Ultra's
  automatic task delegation. Invalid or incompatible effort requires explicit resolution, not
  silent fallback. Create/Apply automatically sets `claude`/`codex` and fixed native
  protocols, with no executable/argument-list/protocol-override menus. Only that
  edited definition imports legacy effort and removes other advanced arguments,
  custom paths, and native protocol overrides, with scoped warnings before staging;
  untouched legacy configurations remain compatible.
- List every external definition; supported editors offer Delete directly beside
  Apply/Cancel, targeting the original identity despite unapplied edits, including
  newly staged definitions. Unsupported types offer only Delete/Back. Renames keep
  references paired and resource IDs/routes stable. Deletion reports resource,
  route, and reviewer cleanup, disables invalidated schedules, and resets only
  invalid pins or emptied review overrides to inheritance with later-default notices.
  Root Save/Cancel atomically persists/discards the shared draft, preserving unrelated
  definitions and rejecting catalog conflicts. Creation/editing never enrolls workers
  or invokes providers; catalogs do not guarantee installed CLI/account access.
  Missing native CLIs on PATH warn without blocking Save, including selected workers;
  runtime failures remain failures (#49).

### Changed

- Simplified the native external worker editors in `/review-settings`: they no longer
  offer shared/role environment key/value editing or entry counts. `env` remains
  supported in the `externalAgents` schema and honored at runtime; configure
  environment variables by editing the configuration file directly, and Apply,
  rename, and unrelated staged edits preserve existing shared/role environment
  entries while the roles remain enabled (disabling a role drops that role's
  overrides, including its environment). The root menu now lists **External
  workers** immediately below **Worker resources**; ordinary rows and Save/Cancel
  behavior are unchanged (#49).

## [0.1.0-dev.117]

### Fixed

- Use one shared Windows Pi spawn specification across the launcher, reviewer,
  delegated RPC executor, and compaction recovery: resolve the full `pi.cmd`
  path and invoke it through the parent's validated absolute
  `SystemRoot\System32\cmd.exe`, without inspecting Pi's shim or trusting the
  child environment, `ComSpec`, `PATH`, or working directory; invalid or missing
  interpreter paths fail closed. Simple managed and npm-generated shims use the
  same path; `pi.exe`, custom commands, POSIX launch semantics, setup,
  management passthrough, exit-status propagation, and the launcher's npm-only
  build parser are preserved; its batch fallback also uses the validated
  system command processor and fails closed when unavailable (#290).
- Keep the Windows `cmd.exe` PID as the lifecycle and process-tree cleanup root
  while authenticating the actual Pi PID from the signed settlement receipt.
  Before first binding, the parent verifies live, snapshot-stable ancestry and
  requires each parent to predate its child, rejecting recycled PIDs; later
  receipts require exact PID equality. The receipt wire schema and HMAC
  child/session/generation identity are unchanged (#290).
- Bound reviewer, RPC executor, and compaction-recovery teardown when an exited
  root leaves inherited pipes open. Root exit and cancellation stop background
  readiness waits; uncertain cleanup fails explicitly without accepting a result,
  inventing exit status, or treating locally destroyed pipes as descendant cleanup.
  Native Windows regressions cover all three launch paths (#290).
- Keep cancellation and deadlines active during asynchronous PID persistence;
  bound terminal lifecycle callbacks without delivering prompts after teardown.
  Preserve late callback ordering and match exit updates to the originating
  lifecycle so they cannot clear a newer child's ownership (#290).

### Changed

- Require fresh, locked full Pi 1.0.2 installations on Linux and Windows CI,
  exercising the installed command's version, provider-free RPC, candidate
  registration, and a generated simple managed-style wrapper. Missing required
  prerequisites fail instead of skipping; Pi remains a test-only dependency (#290).

## [0.1.0-dev.116]

### Documentation

- Explain the release builder's lightweight-tag-only requirement, annotated-tag
  rejection, and operator recovery boundaries without changing publication behavior
  or immutable-tag protections (#30).

## [0.1.0-dev.115]

### Fixed

- Invoke the resolved full Windows `pi.cmd` path with the extension and launch
  arguments instead of parsing its JavaScript entry point. Simple Pi 1.0.0
  shims and future shim layouts no longer depend on npm's shim format; normal
  batch parsing applies. Launcher setup, management passthrough, and exit
  status propagation remain unchanged (#287).

## [0.1.0-dev.114]

### Fixed

- Bound recovery for an unobserved background-shell exit wake to one hidden,
  cancelable control turn that resumes Pi's retained follow-up queue; the
  completion is not re-sent and unrelated queued messages are untouched. The
  recovery turn remains directly cancelable; ambiguous lifecycle outcomes favor
  delivery without guessing model intent. Canceling recovery does not start
  another attempt, while routine status wakes remain best-effort. Real-host
  tests cover delivery after an aborted run and aborting
  recovery before the retained exit is drained; the original report's precise
  cause remains unestablished (Refs #281).

## [0.1.0-dev.113]

### Fixed

- Allow ordinary review checkpoints in initialized repositories before the
  user's first commit by pinning a synthetic empty-tree baseline under the
  checkpoint-owned ref. Staged, unstaged, and non-ignored untracked state still
  uses the normal review path; the user's HEAD, branch refs, and live index are
  unchanged, and unverified HEAD state remains fail-closed. Windows requires Git
  2.36.0 or newer for durable synthetic objects (#284).

## [0.1.0-dev.112]

### Fixed

- Preserve exact large NTFS wave-root inode and volume identities through capture,
  persisted reload, landing, and authenticated recovery. Safe numeric identity
  fields keep their existing version-1 encoding; larger unsigned 64-bit fields
  use canonical decimal strings, requiring an updated build to reload/recover
  those records. Root replacement and retarget checks remain fail-closed (#282).
- Restore native Windows raw parent-review baseline capture when directory-handle
  fsync returns `EPERM`, matching the existing Git checkpoint exception. File
  flushes and other filesystem failures remain mandatory; mocked Windows tests
  cover ancestor and final-directory flushes and fail-closed error boundaries
  (#282).
- Apply the existing Windows path-stat/open-handle device-ID normalization to
  raw file capture and record reload, preserving all other identity checks;
  accept native absolute descriptor roots so Windows drive and UNC paths can
  reload without accepting relative paths (#282).

## [0.1.0-dev.111]

### Changed

- Replace Pi's builtin `tool_search` with review-gate's own inventory-backed
  loader registered under the same replaceable name: there is now one
  model-facing discovery/activation tool, and `search_tools` is no longer part
  of the tool, prompt, or documentation contract (#279).
- The loader directly activates authorized matches — ordinary, codemode- and
  deferred-exposed (including MCP), and model-only tools — declaring their
  schemas for the next model call without ever executing the matched operation.
  Exact-name-first matching, the compact discovery inventory in the tool
  description and startup prompt, native script callability of codemode/deferred
  exposures, permission gates, the deferred-off setting, operating modes,
  research visibility, and fixed worker ceilings are unchanged (#279).
- Supported live MCP changes (server connect/disconnect, `/mcp reconnect`,
  enablement/exposure changes, and server tool-list notifications) update
  discovery at Pi's real reconciliation seams without a reload; removed, hidden,
  or withdrawn tools are pruned from inventory and activation (#279).
- The loader now registers at session start (after top-level execution tools are
  synced and before authorization capture) instead of at extension load time, and
  reuses the host-native `tool_search` parameter schema by exact object reference —
  borrowed from the live registry when Pi's builtin is loaded, otherwise captured
  from the running install's own bundled factory. Pi's replaceable-builtin
  collision pass therefore sees no competing definition, its identity-based
  tool-search recognition accepts the replacement with the builtin enabled,
  disabled, or toggled across a reload, and both misleading startup warnings are
  gone while genuine diagnostics (including the truly-missing discovery warning)
  remain visible. When no running host resolves the local fallback schema is
  kept; when a resolved host's native schema cannot be acquired, session start
  fails explicitly instead of registering the incompatible fallback (#279).
- `tool_search` honors the native limit contract: a supplied positive integer or
  the default of eight caps strongest-tier matched/activated results per call,
  invalid limit values fail explicitly, the omitted count reports exactly what
  the cap withheld from that call, and the discovery inventory in the loader
  description and startup prompt stays complete and uncapped (#279).

## [0.1.0-dev.110]

### Changed

- Require Pi 1.0.0 or newer and Node.js 22.19.0 or newer; replace the Node 20
  verification tier with the minimum supported Node 22 runtime and validate
  native Pi integration against locked Pi 1.0.0 fixtures (#224).
- Make native `codemode` available to wrapper-launched execution/orchestration
  and authorized Pi execution workers through the ordinary deferred-tools
  setting: search/load when on, normally loaded when off. Research roles keep
  codemode and all MCP tool access disabled. Preserve explicit Pi restrictions,
  native MCP exposure, and captured worker authorization ceilings (#224).

### Fixed

- Reconcile tool discovery and calls against Pi's live registrations so withdrawn
  or hidden tools cannot remain available through stale loader entries. Correlate
  codemode's native nested calls with their admitted parent while retaining
  permission, duplicate-start, review, and evidence boundaries (#224).

## [0.1.0-dev.109]

### Fixed

- Clean only the session-sidecar writer's owned unpublished temporary file after
  a failed write, sync, close or rename (#243, audit #46). Preserve committed
  data, exclusive-create permissions, successful publication order and existing
  error precedence; cleanup remains best-effort and never hides the failure or
  removes another writer's file or a pre-existing collision.

## [0.1.0-dev.108]

### Fixed

- Make both real-host tool-card integration suites honor the established
  required-host gate and the installed Pi package pin (test-only; #247, audit
  #46). When PI_REVIEW_GATE_REQUIRE_PI_HOST is exactly "1", a missing or
  unloadable host fails clearly with the required-host diagnostic instead of
  skipping; optional environments keep their honest reason-bearing skips. A
  set PI_REVIEW_GATE_INSTALLED_AGENT pin is the sole discovery candidate and
  never falls back to an ambient installation, while unpinned runs retain the
  PI_CODING_AGENT_DIR node_modules-root override and standard global-root
  discovery. Existing native-host assertions, test registration, Windows/CI
  policy, host versions, and production behavior are unchanged.

## [0.1.0-dev.107]

### Fixed

- Decode the Codex executor's stdout and stderr incrementally as UTF-8 so a
  valid multibyte character split across transport chunks no longer becomes a
  replacement character in the JSON-RPC line buffer or the retained captures,
  preserving agent text summaries, tool-event paths, and diagnostics (#238,
  audit #46). Each channel's decoder holds a trailing partial sequence until
  the chunk that completes it, and held tails flush at close; a genuinely
  incomplete final sequence still decodes with the replacement character, as
  full-stream decoding always did. RPC routing and framing, retained-output
  caps, malformed-line handling, abort behavior, and startup/shutdown
  settlement are unchanged. Focused controlled-child regressions require split
  and intact chunk delivery to receive byte-identical results.

## [0.1.0-dev.106]

### Fixed

- Contain a Codex executor's dead stdin transport through the existing
  failed-executor outcome (#268). When the app-server child closes its stdin read
  side while still alive, stdin stream errors and synchronous dead-channel refusals
  of request, notification, and reply writes are remembered as a transport failure:
  pending and later-registered protocol requests and turn waits settle with it as the
  executor's ordinary failure — not as an uncaught stream error, a forced completion,
  or a wait that never settles — and no further writes are attempted against the dead
  channel, while already-completed turn results remain authoritative. Healthy protocol
  framing and decoding, retained stream and evidence caps, startup observation order,
  cancellation precedence, termination and child settlement, review admission, retry
  limits, provider routing, and configuration are unchanged.

## [0.1.0-dev.105]

### Changed

- Use synthetic names in test fixtures; preserve test behavior.

## [0.1.0-dev.104]

### Fixed

- Preserve completed in-place worker summaries in the normal bounded, redacted
  review evidence, including the initial turn, retries and restored context
  (#266). Summary-only deliverables need no report file; review admission,
  zero-delta skipping, authorization and retry limits remain unchanged.

## [0.1.0-dev.103]

### Changed

- Share the explicit-Add worker-resource enrollment rule between its immediate
  Add action and final-model reconciliation (#249, audit #46). Preserve route
  membership, ordering, research eligibility, reasoning, and staged Save/Cancel
  behavior; passive loading or saving still never activates unused resources.

## [0.1.0-dev.102]

### Fixed

- Correct reviewer configuration examples and onboarding review roles, retaining
  the advertised models, timeouts, limits and correction settings (#250, audit
  #46). Clarify startup recovery warnings versus strict configuration writes,
  all settings sections, scheduled in-place work and the browser-tool inventory.

### Changed

- Organize scheduling, settings, interactive browsing, browser approvals and
  permissions, and subtask evidence into linked canonical guides. Keep the
  README focused on setup, essential limits and task-oriented navigation.
- Validate shipped JSON configurations and runnable documentation examples
  through production normalization and hermetic reviewer resolution. Require
  every discovered documentation page to be reachable and verify installed
  documentation and examples byte-for-byte against source. Runtime behavior,
  configuration policy, reviewer/model choices and safety boundaries are unchanged.

## [0.1.0-dev.101]

### Changed

- Decompose activation diagnostics, pending delivery, persistence/owner
  retirement, prompt composition, review cancellation and review-turn mechanics
  into cohesive internal owners (#254, audit #46). The composition root retains
  ordered host registrations, bootstrap, live session state and orchestration;
  entry identity, prompts/notices, durable proof, restore/cutover, cancellation,
  settings-save/shutdown order and fail-closed behavior are unchanged.

## [0.1.0-dev.100]

### Changed

- Decompose background execution into cohesive lifecycle, parent-checkpoint,
  wake-delivery, salvage, scheduling and indicator owners (#237, audit #46).
  The controller retains authoritative records, leases, serialization tails,
  command transitions and transaction boundaries. Public APIs, task-kind
  distinctions, launch/outcome ordering, cancellation and settlement, durable
  recovery, scoped gates, notices and review/retirement proofs are unchanged.

## [0.1.0-dev.99]

### Changed

- Decompose browser limits, approval bindings, isolated readers, diagnostics,
  WebSocket admission, interaction effects, permissions, clipboard, file
  transfer, cleanup and visibility replacement into cohesive owners (#236,
  audit #46). The browser manager retains authoritative session/security state
  and live callbacks; public APIs, output, approvals, egress policy, retention,
  host-write semantics, generation fences and fail-closed behavior are unchanged.

## [0.1.0-dev.98]

### Changed

- Decompose the checkpoint engine into cohesive record, Git execution, audit,
  capture, pin, durability and operation owners behind its unchanged public
  facade (#233, audit #46). Record bytes and digests, error identities, frozen
  comparisons, selective advancement, pin ownership and release proofs,
  hardened Git execution, durability, platform handling and fail-closed
  recovery behavior remain unchanged.

## [0.1.0-dev.97]

### Changed

- Decompose the in-place worker into cohesive lifecycle, baseline, evidence,
  prompt, review-record and settlement owners behind its unchanged public
  facade (#252, audit #46). The coordinator retains branch-specific settlement
  and review catch/finally ordering; immediate writes, original-root/baseline
  continuity, retry/failover, serialized records, review policy and recovery
  behavior remain unchanged.

## [0.1.0-dev.96]

### Fixed

- Observe Codex executor child closure before awaiting durable PID persistence
  so an early failing exit cannot strand finalization (#234, audit #46).
  Initialization and prompt transport remain behind PID persistence; existing
  failure classification, shutdown policy and transport limits are unchanged.
  A causally gated real-child regression records the actual exit exactly once.

## [0.1.0-dev.95]

### Fixed

- Detach the WebSocket test client's completed HTTP-handshake listener so
  legal split header/frame delivery cannot fabricate a duplicate initial frame
  (#256, audit #46). Deterministic split/coalesced delivery regressions preserve
  the existing broker assertions and deadlines; production broker behavior and
  network policy remain unchanged.

## [0.1.0-dev.94]

### Changed

- Split the settings command into cohesive section owners while retaining
  `registerReviewSettings` as its compatibility facade (#251, audit #46).
  The staged draft, ordered Save transaction, validation, persistence and
  rollback behavior, native editors, resource enrollment, and Cancel behavior
  are unchanged. Scheduler runtime controls retain their immediate effect.

## [0.1.0-dev.93]

### Fixed

- Observe Pi executor child exit before awaiting durable PID persistence, so
  a fast-exiting child settles as a failure instead of missing its exit and
  hanging (#231). Prompt delivery still waits for PID persistence; shutdown
  bounds and fail-closed settlement remain unchanged. Deterministic regression
  coverage exercises actual child exit while the PID callback is pending.

## [0.1.0-dev.92]

### Changed

- Update the pinned `ddgs` web-search dependency from `9.15.0` to `9.16.0`
  (issue #206). Both launch paths — the Unix `scripts/ensure-ddgs.sh` and the
  native Windows launcher — now provision, validate, and export the same exact
  version in the versioned managed venv (`ddgs-9.16.0`). The isolated-mode
  Python invocation, exact-version validation, `pip check`, binary-only
  installation, fail-closed provisioning, and the search helper's query and
  result contract are unchanged; no code or configuration changes beyond the
  synchronized version pin, documentation, and test expectations were required.

## [0.1.0-dev.91]

### Added

- In-place subtask kind (#220): a third, explicitly selected worker kind alongside
  `execute` and `research` that runs a write-capable executor directly in a
  launch-selected workspace — any existing directory, including an empty one or one
  outside any Git repository — with no wave capture, candidate commit, or landing:
  writes and external side effects happen where performed and are never gated, rolled
  back, or landed. Selectable from `SubtasksStart`/`SubtasksAdd`, `/subtask-add`, and
  scheduled entries (with their worker pin and review override); in-place workers cannot
  launch subtasks, draw from the write-capable executor pool (the `execute` priority
  route), review with the ordinary subtask review configuration, and cannot be
  force-merged or interrupt-with-merge (their own reviewer reports on the recorded
  workspace delta since launch, disclosing concurrent-writer uncertainty instead of
  crediting unattributable changes to the worker or pretending writes were undone).
  Tool-observed outside-root writes reach review even with no in-root delta, with
  unverified prior states and bounded after-content rather than fabricated diffs.
  The selected root and original launch baseline survive continuation and ordinary
  executor failover; prior direct effects are disclosed to the replacement worker.
  Settled in-place tasks end `reported` with the review outcome and workspace delta;
  review-disabled runs settle completed-unreviewed in place. Concise completion notices
  name workspace changes separately from additional observed paths outside the
  workspace; shared human and scheduled launch notices report admission facts with a
  brief acknowledgement cue. Discard-output writes to `/dev/null` are excluded from
  evidence candidates, while destructive operations on that path remain evidenced.
  Existing execute/research workspace isolation, configured routes, and defaults are
  unchanged.

### Changed

- Bound Linux full-suite CI with a five-minute per-test timeout, ten-minute
  test-step limit, and fifteen-minute job limit. Add immediate file start and
  completion diagnostics alongside the usual test output, identifying files
  without observed completion if a run stalls. Test selection, concurrency,
  prerequisites, release gates, and local commands are unchanged; the original
  hang's cause remains unconfirmed.

## [0.1.0-dev.90]

### Added

- Scheduled task entries gain a per-entry **schedule destination** (issue #222).
  The existing `subtask` destination remains the default and every pre-existing
  entry stays subtask-dispatched without migration: kind, workspace, worker
  resource, task-local review, the one-unsettled-run-per-entry overlap rule,
  and quiet/noisy completion behavior are unchanged. After a successful
  scheduled-subtask dispatch, the top-level model now also receives a launch
  notice with the schedule identity and execution/task handles through the
  shared non-model-initiated subtask-launch mechanism used by human
  `/subtask-add` (partial #215 integration): the same follow-up delivery lane,
  redaction and bounds, origin metadata, and causal ordering, so a
  fast-settling subtask's notifications wait for the bounded launch-notice
  attempt. A definite rejection is reported as a failure; an unacknowledged
  send is reported as uncertain and may still arrive, so later model delivery
  cannot be guaranteed in that case. The notice never dispatches a duplicate
  or implies completion.
- Add the optional `orchestrator-turn` destination: the due entry's
  instructions and occurrence identity are delivered as a new turn to the
  existing primary agent — no second Pi, no workspace override, current
  tools/model/review — the occurrence completes when its initiating turn ends
  (optional subtasks started during the turn keep their own lifecycle and
  never hold the occurrence open), later due occurrences are independent, and
  a host without required run-lifecycle hooks refuses delivery rather than
  starting an unreviewed turn, while a send
  accepted but never acknowledged within its bounded window is reported as
  uncertain (the turn may still arrive; never counted as executed). A
  delivery that definitively cannot be performed fails closed with an
  actionable scheduler wake.
- `/review-settings` scheduled-entry editing gains a **Destination** row;
  worker and review rows display as unused while an entry targets
  orchestrator turns and their stored values are validated again when the
  entry is switched back to the subtask destination.

## [0.1.0-dev.89]

### Fixed

- Execute subtasks started from a nested Git working directory now verify the parent review checkpoint at the enclosing repository root instead of failing before worker capture. Selective parent checkpoint advancement uses that same root while preserving repository-relative landing paths, sibling parent edits, and delegated capture and landing scope across all executor routes.

## [0.1.0-dev.88]

### Changed

- Interactive TUI sessions now prewarm the running Pi agent peer immediately on session start (a fire-and-forget native import with no timer and no visible UI), so the first `/review-settings` menu and native textbox consume an already-cached module instead of pausing on a cold load. Non-interactive modes are unaffected, early opens safely coalesce with an in-flight prewarm into one evaluation, and a failed prewarm preserves the existing on-demand, fail-closed behavior.

## [0.1.0-dev.87]

### Fixed

- When Pi runs below the top level of a Git repository, parent review now pins the
  enclosing repository instead of failing at the checkpoint root guard. Frozen
  tracked and eligible untracked sibling changes and review evidence use
  repository-relative paths across restart. Pi and reviewer process directories,
  delegated task capture and landing, and non-Git review remain unchanged.

## [0.1.0-dev.86]

### Fixed

- Allow Git parent baselines on Windows when directory fsync reports `EPERM`,
  and avoid false untracked and tracked-file races when path stat omits the
  volume ID that open-handle stat reports. Preserve file flushes and actual
  race checks.
- Preserve Windows Git's effective `core.autocrlf` normalization without
  exposing other ambient Git settings; suppress worktree-only mode noise
  while retaining staged mode changes. Reload large valid checkpoint records
  without overflowing Base64 validation.
- Avoid worktree-only mode noise in private Windows subtask capture while
  retaining source-index staged executable modes and current worktree bytes;
  use an opened directory's volume ID to bind capture, landing and recovery
  when path stat omits it. Stage landing temp files beside their destination
  across Windows volumes and validate those paths during recovery. Keep the
  POSIX capture behavior unchanged.
- Contain synchronous reviewer and delegated executor process-kill errors,
  including Windows `EINVAL`, without treating a still-live child as exited;
  retain termination diagnostics and bounded kill escalation.
- Launch Pi child processes (reviewer prompts, the delegated Pi RPC executor,
  and compaction recovery) alias-independently through one shared resolver:
  on Windows the default `pi` resolves to an installed pi.exe or npm's
  pi.cmd shim JavaScript entry executed by this Node binary without a shell,
  because a shell-less spawn of the bare name cannot find the cmd shim; POSIX
  keeps direct execution and configured custom commands keep their exact
  spawn semantics. A missing or unresolvable default Pi CLI fails closed with
  an actionable error instead of a raw spawn failure.

## [0.1.0-dev.85]

### Changed

- Replace the ordinary parent-review snapshot baseline with one durable checkpoint
  workflow for Git and non-Git workspaces. Git pins committed clean content and
  records staged and unstaged differences plus exact non-ignored untracked entries
  without copying clean tracked files; tracked text follows Git-normalized newline
  semantics. Non-Git workspaces retain eligible raw entries. Window and exchange
  reviews compare separately against one frozen after-checkpoint.
- Preserve parent edits across reviewed subtask landings while leaving private
  subtask capture, candidate review, and landing unchanged. Retire superseded
  parent checkpoint owners only after the replacement state is durably saved.
- Start a fresh review baseline for active pre-checkpoint windows on restart,
  without migrating an old verdict. If a current checkpoint is damaged beyond
  verified recovery, preserve its evidence, notify the user, and start a fresh
  checkpoint with already-present edits as baseline; no prior edit is passed.

## [0.1.0-dev.84]

### Added

- Add a native Pi assistant tool-call preflight that blocks later identical members in
  a batch and adjacent repeated calls before execution, with one retry only after an
  observed operation error. `ShellStart` and `SubtasksStart` also fail closed against an
  identical active job/group across intervening groups; unknown liveness blocks the new
  start rather than risking a duplicate spawn, and blocked starts do not cancel prior
  work. Distinct calls and multi-task starts remain allowed, and external API wrappers
  are not intercepted.

- For that `SubtasksStart` liveness check, an older or restored active group without a
  recorded start-call fingerprint (missing or malformed) is unidentifiable rather than
  unknown: it cannot match the submitted fingerprint and does not by itself block an
  otherwise admissible new start. The accepted duplicate risk is disclosed: because the
  legacy group's original submitted identity is unavailable, an identical new start can
  duplicate its still-active work — the new start is not proven distinct or safe. Known
  identical active groups still block across intervening groups even with a legacy group
  present, and known different active groups remain nonblocking. Unknown liveness still
  fails closed when the lookup itself is unavailable or throws, and `ShellStart` keeps
  liveness unknown while any running job lacks a recorded start identity; no cancellation
  of existing work, no new configuration option.

## [0.1.0-dev.83]

### Changed

- Remove workspace-specific recursive-search guidance from the shipped execution
  skill; local agent policies remain outside the packaged skill.

## [0.1.0-dev.82]

### Added

- Add a `/scheduled-tasks` landing shortcut for the scheduled-task settings:
  in an interactive session it opens the existing **Scheduled tasks** submenu
  of `/review-settings` immediately, and Esc or **Back** from there lands at
  the settings root with the **Scheduled tasks** row highlighted (the root's
  retained-selection state, rendered by the interactive Pi TUI), where
  **Save changes** persists staged edits through the same validation and
  persistence and **Cancel** discards them. The shortcut
  stages into the one canonical staged catalog through its existing
  readers/writers — no duplicate scheduler UI or state, no implicit save,
  and no change to scheduler runtime enablement, dispatch, or the ordinary
  `/review-settings` entry behavior (which still opens at the settings root).

## [0.1.0-dev.81]

### Added

- Persist images pasted through the native editor into scheduled-task
  instructions durably at Save: Pi's image paste inserts a path to a temporary
  clipboard file, so Save validates the referenced file by content (PNG,
  JPEG, GIF, or WebP, at most 10 MiB — re-bounded during the read so a source
  that grows after the size check cannot allocate unbounded memory), copies
  it into a private managed store next to the config file (0700 directories,
  0600 files, fsynced; each pasted image gets its own copy, kept per task id
  across Saves; a store root or per-task directory that is a symbolic link
  fails Save closed and its target is never chmod'ed or written through), and
  replaces the temporary path in the instructions with the
  managed absolute path before the ordinary atomic config write — a later
  scheduled run reads the managed copy even after Pi deletes its temp file.
  Only Pi's own paste output is treated as an image: candidates are bounded
  to `pi-clipboard-<UUID>.<png|jpg|jpeg|gif|webp>` in the OS temp directory
  (with content validated after path recognition), so ordinary clipboard
  text — any other absolute path, real or missing, a sentence, or `@`
  attachment text — stays verbatim as text and Save proceeds with native
  text-paste behavior unchanged. Provenance comes only from the bridge's
  observation-only paste seam, each
  observed token is verified against the final staged instructions, an
  unobserved `pi-clipboard-...` reference (any extension or name spelling)
  fails Save with an actionable message instead of being copied or persisted,
  and missing, non-image, too large, or failed copies fail the Save closed
  with the config and store untouched (Cancel copies nothing; a persistence
  failure that already landed keeps the copies the parsed saved config
  references). Managed assets are never auto-deleted
  (active or other-process scheduled runs may still read them); cleanup is
  manual, and a missing asset fails its dispatch with an actionable wake
  instead of silently starting a run against a dead path (the dispatch scan
  checks the platform separator and the Windows backslash spelling).

- Add opt-in process-local scheduled subtasks. Define independently enabled
  local-time cron entries in `/review-settings`, with per-entry instructions,
  workspaces, worker routes, and task-local review choices. A Pi process starts
  scheduling only with `--scheduler`, or after its own live settings toggle;
  definitions stay editable while scheduling is off. Future due occurrences
  dispatch through existing subtasks, with owner notifications and actionable
  overlap skips rather than catch-up or cross-process deduplication.

### Changed

- Complete leading-`/` tokens in every extension-owned interactive text field
  using Pi's own file provider, not slash-command suggestions; no command
  executes. The screenshot-reported AskUserQuestion answer case (`/se` showing
  the slash-command menu) and every typeable `/review-settings` field — not
  only the scheduled-task Workspace directory — now share the same
  host-wired provider decoration through the native editor bridge, with no
  per-field opt-in switch: `/`, `/se`, `/var`, and nested absolute paths list
  filesystem entries (or nothing for a missing path), never slash commands.
  The same shared routing covers the staged subtask form (title,
  instructions, acceptance criteria, relevant context, target workspace), the
  no-argument steering instruction, and the private reviewer answer editor;
  the main Pi chat prompt itself keeps its ordinary slash-command context.
  The decorator preserves native relative and `~/` completion, Ctrl+C clear,
  Ctrl+G, multiline, paste, Esc list-first, and Enter field-only settle
  semantics. Native absolute-path lists show the first item highlighted; the
  first Tab may only show the list, with a further Tab applying its
  selection. Save still rejects missing or non-directory workspaces.

- Accept a leading `~` or `~/...` as a scheduled-task workspace and as the
  `SubtasksStart` workspace: settings Save and run-time dispatch both expand it
  against the user's home through the shared Pi-native path rule, and Save
  persists the expanded absolute spelling (runtime target realpath is separate).
  Nonexistent or non-directory targets fail closed; unsupported tilde spellings
  (such as `~user`) are never reinterpreted and fail closed unless a literal
  path of that name exists; relative workspaces keep resolving against the
  parent session's working directory.

### Fixed

- Fail closed when an interactive host cannot assign and verify takeover of
  the field editor's `onSubmit`: refuse field acquisition and restore the prior
  editor factory instead of risking a chat send on Enter. This applies to
  settings and AskUserQuestion alike.

- Make every `/review-settings` text field truly editable through one shared
  host-wired native editor bridge: in the interactive Pi TUI each field —
  including the scheduled-task workspace — temporarily acquires the host's own
  main-prompt editor through the public `setEditorComponent` seam and embeds
  that same instance in the settings surface, so the current value arrives as
  an editable prefill and the host's native controls apply unmodified: Tab path
  completion for relative or `~/...` paths (`docs/` + first Tab lists the
  folders *and* files under it; a single match is applied directly, exactly as
  in the chat editor), the fd-backed `@` file picker, Ctrl+C clear, Ctrl+G
  external editing for long values such as scheduled-task instructions, image
  paste, and Shift+Enter newlines. Enter submits the field's own text — never a
  chat message — and Esc first dismisses a visible completion list, then
  cancels, leaving the staged value unchanged; the editor remains the single
  draft, with the chat draft restored on every open/close. The workspace-only
  bespoke editor/provider/matcher surface is removed: there is no duplicate
  completion algorithm or editor state. Token recognition, relative/`~`/
  absolute handling, platform behavior, the list UI, and selection keys are
  inherited from the host as-is, except for the shared leading-`/`
  file suggestion routing above; no universal absolute-path or Windows support
  is claimed. An interactive host missing the required native seams
  fails closed with an error notice instead of presenting a non-parity
  fallback field; non-interactive hosts keep their clearly identified chain —
  Pi's public editor with an editable prefill first, then the legacy single-line
  input with its old title/placeholder semantics — and a host offering neither
  seam fails closed with an error notice instead of silently staging nothing.
  Completion is a convenience — Save checks relative workspaces against the
  session working directory, matching completion and dispatch, and still
  rejects nonexistent or non-directory targets, including a file selected from
  the list. The cron field keeps its compact heading above the editable
  prefilled text mapping all five fields in order (minute, hour, day-of-month,
  month, day-of-week), stating machine-local time and `* * * * * = every
  minute`. No scheduler policy change: grammar, dispatch, no-catch-up, overlap
  handling, choices and toggles are unchanged.

## [0.1.0-dev.80]

### Fixed

- Show `Closes #N` and `Refs #N` as plain text in the pull request template's
  fill-in lines so a completed PR body can close a fully resolved issue on
  merge or link a related issue without closing it. This source-only guidance
  change does not alter runtime behavior or review policy.

## [0.1.0-dev.79]

### Changed

- Remove the UI-only 4000-character answer bound from `AskUserQuestion` free-text
  answers: drafts and pastes beyond 4000 characters are kept in full and submit
  without data loss in both the hosted editor and the fallback field (the
  controller never applied an answer cap). Extract the host chat-editor creation,
  theme, and live-keybinding wiring into a shared host-agnostic adapter
  (`src/host-editor.ts`) that the question UI now consumes, and deduplicate the
  identical peer-module discovery/loading of `src/settings/menu.ts` and the
  question loader into one shared host peer-loader (`src/host-peer-loader.ts`)
  with unchanged resolution behavior and test seams.

## [0.1.0-dev.78]

### Changed

- Use Pi's chat editor in `AskUserQuestion` free-text answers, including configured
  text-entry bindings, multiline editing, movement, deletion, yank, and undo. Keep
  Enter submission, Escape/back with the draft preserved, choices and Decline,
  and the 4000-character answer bound; fall back to the basic field if the host
  editor is unavailable.

## [0.1.0-dev.77]

### Added

- Add an explicit `inPlace: true` `SubtasksContinue` for a stopped execute task without
  a verified recovery checkpoint (including checkpoint staging/verification failure): the task
  continues in exactly its retained managed worktree — never recreated, copied, reset,
  checked out, or cleaned — after a strictly read-only preflight that verifies writer
  quiescence, worktree identity, detached HEAD against the task's candidate lineage, and
  landing-recovery safety. The continuation is told the truth about the reused folder:
  its state is neither checkpoint-verified nor reviewed, a failed staging attempt may
  have staged Git index entries, and a fresh executor session does not restore prior
  hidden state. The later candidate is still checkpoint-verified and passes the normal
  configured review and landing gates.

### Changed

- Extend the shipped orchestrator recovery runbook and the public recovery and
  delegated-execution documentation for retained-worktree reuse after a checkpoint
  staging failure, keeping checkpoint staging failures (pre-review, reported back to the
  orchestrator) distinct from normal landing refusals and conflicts, and keeping
  `SubtasksForceMerge` an all-identified-work mechanical salvage rather than a
  continuation or review.
- Require configured subtask reviewers to treat concrete candidate-workspace defects
  as blocking, path-specific `needs_changes` findings. Primary review and the
  review-Off contract stay unchanged; a pre-review checkpoint failure cannot be
  fixed by a reviewer prompt.
- Preserve the launcher's historical generic-skill migration as shipped skill text
  evolves: immutable pre-namespacing identities still remove only proven unmodified
  old copies, while customized or uncertain files remain untouched.
- Preserve the strict defaults: ordinary `SubtasksContinue` still requires a verified
  checkpoint, a repeated in-place staging failure leaves no new checkpoint and the
  retained folder for another explicit attempt, landing recovery is never bypassed,
  no cache exclusion or disposable worktree is added, and with review off judgment
  stays with the orchestrator.

## [0.1.0-dev.76]

### Fixed

- Keep the bare `id-token: write` permission readable under a GitHub Actions-style
  multiline `permissions:` mapping in redacted evidence, including search,
  previews, deep reads, continuations and rendered results. Token-bearing
  assignments and occurrences outside that mapping remain redacted.

## [0.1.0-dev.75]

### Added

- Add a Review submenu with independent automatic primary and subtask review switches
  and reviewer sets. Legacy shared reviewer selections appear in both sets on load;
  Save writes the split format, while Cancel leaves the old file untouched. Both
  automatic layers may be Off without disabling manual primary review.
- Optionally keep unreviewed subtask landings in the primary review window for its
  normal model-idle review, including resolved conflicts and force/salvage paths;
  already-reviewed landings retain their existing checkpoint behavior. No landing
  triggers immediate review, and disabled automatic review records no synthetic PASS.

## [0.1.0-dev.74]

### Added

- Add `GitRead` for bounded, structured Git-history research: commit logs and inspection,
  two-revision diffs with indexed file/patch navigation, blame, refs, merge-base,
  historical tree/file reads and tracked-content search. The tool is immediately
  available in primary Plan/research and Pi-backed research subtasks, but hidden
  from other primary modes and execution subtasks. It accepts no shell or raw Git
  arguments, and leaves Claude research unchanged; Codex research retains its
  own read-only-sandboxed Git access without this structured tool. Worktree
  status/diff and SHA-256 object-format repositories are not supported.

## [0.1.0-dev.73]

### Changed

- Align ApplyPatch filesystem access with native write/edit: absolute paths,
  outside-workspace relative paths, home paths and symlinked targets are supported
  subject to host permissions and execution-environment restrictions. The working
  directory is a path-resolution context, not a filesystem sandbox; authorized
  scratch locations such as `/tmp` are intentional. Preserve patch correctness,
  source-change detection, cancellation, review and read-only role protections.

## [0.1.0-dev.72]

### Fixed

- Update real-agent-loop regression fixtures for Pi 0.87's `finishTurn` API,
  preventing the browser native-error test from spinning on the removed hook.
  Pin CI's agent-core runtime to 0.87.0 and refresh compatibility documentation;
  existing production behavior and error-handling assertions remain unchanged.

## [0.1.0-dev.71]

### Changed

- Namespace shipped orchestrator, execution and research skills with the
  `pi-review-gate-` prefix across launchers, startup cues and documentation.
  Preserve customized or ambiguously owned generic skills; remove only exact
  recognized historical copies, retaining recovery references for preserved
  generic orchestrator skills. Launcher-time atomic provisioning and role
  permissions remain unchanged.

## [0.1.0-dev.70]

### Fixed

- Count WebSocket upgrades rejected for premature payload bytes as refusals.
  Preserve connection-local rejection, byte accounting and sanitized diagnostics
  without invoking the session-fatal policy callback.

## [0.1.0-dev.69]

### Fixed

- Keep valid UTF-8 text reviewable when a multibyte character crosses the bounded
  capture sample boundary. Distinguish a cut sample from an incomplete character
  at end of file, preserving binary checks and existing capture limits.

## [0.1.0-dev.68]

### Fixed

- Settle cancellation during executor retry backoff through the verified
  cancellation path instead of reporting a recoverable executor failure. Preserve
  prior incident evidence and retained work, and keep checkpoint-verification
  failures critical and fail-closed.

## [0.1.0-dev.67]

### Changed

- Extract conflict-gate storage, root identity and validation into a focused
  module while preserving the controller's public type export and existing
  conflict/lease checks. Task orchestration and force-merge behavior are unchanged.

## [0.1.0-dev.66]

### Tests

- Make suppressed-completion watch regressions deterministic by controlling the
  watch deadline and delivery window instead of racing real-time sleeps. Cover
  cancellation, queued-checkpoint cleanup, legitimate earlier delivery, and a
  negative control without changing production behavior.

## [0.1.0-dev.65]

### Changed

- Extract browser diagnostics, error types and classifiers, operation/deadline
  primitives, and URL-policy helpers into focused modules. Preserve the
  interactive browser's existing exports, error identities, safety checks and
  runtime behavior while reducing mixed responsibilities in its manager.

## [0.1.0-dev.64]

### Changed

- Split background-controller tests into seven suites organized by lifecycle,
  steering, interruption/merge, persistence, notifications, watch/widget, and
  subtask-command behavior. Reuse shared fixture setup and update the execution
  test command while preserving all 71 scenarios and their assertions. Runtime
  behavior is unchanged.

## [0.1.0-dev.63]

### Changed

- Split extension-entrypoint tests into focused readiness, deferred-discovery,
  restoration, review-lifecycle, and uncertain-transmission suites with shared
  fixture setup. Preserve all 55 scenarios and their production entrypoints;
  runtime behavior is unchanged.

## [0.1.0-dev.62]

### Added

- Both launcher paths now install and refresh execution and research skills
  alongside orchestrator and its recovery reference, preserving unrelated
  custom skills. Ship capability-aware role guidance and concise startup cues
  while keeping detailed instructions in the skills rather than system prompts.
- Explain capability-based delegation, background-job lifecycles, and diagnostic
  execution that returns evidence without fabricated source changes. Research
  remains read-only and delegation never expands the parent's permissions.

### Changed

- Expose authorized deferred-tool names in the tool-search description and
  compact names with purposes in startup guidance. Exclude role-baseline tools,
  keep inventories stable across ordinary deferred activation, and recompute
  them when actual mode or permission boundaries change. Full schemas remain
  deferred; unauthorized tools remain unavailable.

## [0.1.0-dev.61]

### Added

- AskUserQuestion provides session-local questions with suggested choices and
  free-text answers. Async questions let work continue; later answers arrive
  without interrupting the active run. Explicit synchronous questions wait for
  an answer or decline, with no acknowledgement-only turn for a declined
  question-only batch.
- Keep pending questions discoverable in a persistent, non-focus-taking panel
  above the chat editor. Ctrl+Alt+Up (Ctrl+Option+Up on macOS), displayed in the
  panel, opens or collapses the question UI without showing question text while
  collapsed. Preserve editor drafts, existing message-restoration bindings, and
  session boundaries; reject unavailable interactive hosts and binding conflicts.
- Handle the collapse shortcut in free-text answers and prevent unrecognized
  terminal key sequences from corrupting answer text while preserving ordinary
  typing and bracketed paste.

## [0.1.0-dev.60]

### Fixed

- Restore retained settings-menu selection in real Pi sessions loading the
  compiled CommonJS extension. Resolve host-provided TUI peers from the running
  Pi installation when package-name loading cannot use the host's aliases,
  instead of silently falling back to the position-resetting plain selector.
- Connect the custom selector to Pi's supplied live keybindings manager so
  configured selection keys are honored. Preserve stable menu-row identities,
  submenu return positions, Save/Cancel behavior, and non-TUI fallback.

## [0.1.0-dev.59]

### Fixed

- Verify live browser download retention independently of click results' bounded
  observation window, including a deliberately delayed download. Tests still
  require actual default-off cancellation, approved exact-byte saving, and
  retained-handle consistency; production behavior is unchanged.
- Ship the retained settings-menu selection changes and capacity-recovery test
  correction recorded under b57 and b58. Neither candidate was published because
  its main-branch full suite failed.

## [0.1.0-dev.58]

### Fixed

- Stabilize the browser-capacity recovery test by waiting for Chromium's internal
  error-page navigation to settle before attempting recovery, instead of relying
  on a fixed delay. Production behavior and recovery/safety assertions are unchanged.
- Ship the retained settings-menu selection changes recorded under b57; that
  candidate was not published because its main-branch full suite failed.

## [0.1.0-dev.57]

### Fixed

- Terminal settings menus retain the selected row after toggles and other staged
  changes, using Pi's supported SelectList component and stable row identities.
  All eleven redisplayed settings menus are covered, including Web permissions,
  reviewers, worker resources/routes, and parent menus returning from pickers.
- Preserve option ordering, confirmations, cancellation, and persistence behavior.
  RPC and hosts without custom TUI support retain the existing plain selector;
  selection position is local UI state, not a saved configuration setting.

## [0.1.0-dev.56]

### Added

- Optional viewport dimensions for BrowserScreenshot, retaining the 1280×720
  default and restoring the prior viewport after capture for responsive testing.
- BrowserClick coordinate targeting for visual elements without accessibility
  refs. Coordinate clicks temporarily apply the targeted tab's last successful
  viewport screenshot dimensions, then restore the prior viewport. Element
  screenshots do not establish or replace this reference; without one, coordinate
  clicks explicitly request a viewport screenshot while ref clicks remain usable.

### Security

- Coordinate clicks retain owned-tab targeting, structural safety checks and
  configured interaction approvals. Snapshot refs remain the primary interaction
  mechanism; completed interactions do not expire the stored viewport dimensions,
  and current-target checks still apply. Drag/modifier gestures are not included.

## [0.1.0-dev.55]

### Added

- Independent managed-browser permissions for model credential entry/submission,
  uploads, download saving, clipboard text, camera, microphone, geolocation,
  service workers, popup restrictions, and local networks. Controls default off;
  acknowledged, persistent YOLO overrides these controls and per-action approvals.
- `BrowserUpload`, `BrowserDownloadSave`, and `BrowserClipboard` with explicit
  owned-tab targeting and configured interaction approvals. Download destinations
  follow model write authority; unsaved-download retention is configurable in Web
  settings, defaults to eight per session, and accepts zero for unlimited retention.
- Opt-in local-network access includes loopback, private networks, and link-local
  cloud metadata endpoints, with explicit warnings. BrowserExtract and WebFetch
  remain isolated from managed-browser permission changes and public-only.

### Changed

- Human credential/form submission and uploads remain independent of model-only
  controls. Device access remains subject to actual browser, hardware, and OS
  availability; clipboard results distinguish headless and headed scope.
- Service-worker policy changes use controlled browser replacement with best-effort
  in-memory state restoration. Previously admitted popup tabs survive replacement
  beyond the ordinary new-tab limit without granting unrelated tab admission.
- Live permission revocation reports its actual outcome; failed or timed-out
  revocation triggers owned-browser containment and reports unconfirmed cleanup
  rather than claiming permissions were removed or closure succeeded.

## [0.1.0-dev.54]

### Fixed

- Shell and Subtasks failure cards now correlate failed model-stream attempts
  with bounded, sanitized diagnostics instead of attributing every displayed
  error to tool execution. Missing evidence remains explicitly unknown.
- Failed attempts can supply a concise diagnostic note to subsequent model
  context without fabricating tool results. Notes track actual execution,
  consumption, and session changes; retry and transport behavior are unchanged.
- Preserve shutdown ordering so diagnostic hooks do not delay existing review
  cancellation and executor cleanup.

## [0.1.0-dev.53]

### Changed

- Make adherence to the existing contribution verification policy explicit in
  `AGENTS.md`, including coordinated integration-owner full-suite checks for
  process, Git, and filesystem phases, focused worker checks, truthful evidence,
  and commands that preserve the live build. Test requirements and runtime
  behavior are unchanged.

## [0.1.0-dev.52]

### Added

- Visible/headless selection for the managed interactive browser in Web settings.
  Saving a changed mode immediately replaces an open browser, restoring intended
  tab URLs and the active tab with best-effort memory-only cookies, local storage,
  and IndexedDB transfer. Results disclose failed restoration, redirects, and state
  limitations; old session, tab, and ref handles are invalid after replacement.

### Changed

- Browser idle expiry accepts `0` to disable idle closure. Detectable trusted
  pointer, keyboard, and wheel input renews finite idle leases alongside model
  activity; explicit close and session cleanup remain effective. Documentation
  recommends `0` for hands-on browser use and explains detection limitations.
- BrowserExtract remains an independent headless URL-rendering tool, with no managed
  tab or authentication-state reuse. Interactive actions still target explicit tab
  IDs; visibility does not change tool exposure or browser permissions.

## [0.1.0-dev.51]

### Changed

- Strengthen orchestrator prompts, tool guidance, and the shipped skill to prefer
  useful independent ready work over slot-filling, with legitimate waiting and
  sequential execution when parallel work would not help.
- Encourage bounded, coherent subtasks with explicit invariants and acceptance
  criteria without assuming worker model identity. Keep dependent edits sequential,
  preserve coupled changes and their focused tests, and reassess from observed
  progress rather than automatic time limits.
- Add representative orchestration evaluation scenarios and policy-wiring tests,
  explicitly distinguishing guidance checks from evidence of model judgment.
  Scheduler, routing, review gates, and recovery behavior remain unchanged.

## [0.1.0-dev.50]

### Changed

- Explicit ForceMerge can merge identified retained worker work without a verified
  checkpoint, retaining source attribution and unresolved evidence across restart
  rather than inventing review or checkpoint success.
- ForceMerge materializes text conflicts in one call without a second force option.
  Binary and other unrepresentable conflicts preserve target content, retain available
  worker content alongside, and record unresolved operations for manual resolution
  while the remaining identified work merges. Normal reviewed landing is unchanged.
- Protect sidecar destinations from incoming-path collisions and overwrite races,
  and stream large nonconflicting files during explicit conflict materialization.
  Unsupported atomic sidecar installation fails closed without an unsafe fallback.
- Correct conflict progress reporting and recovery guidance to distinguish actual
  workspace changes, preserved conflicts, and verified continuation eligibility.

## [0.1.0-dev.49]

### Changed

- Clarify detached managed-worktree ownership in worker prompts and the shipped
  orchestration skill: issue branches belong to the separate target checkout, and
  workers must preserve the synthetic captured baseline rather than switch branches.
- Document recovery with current Git and harness capabilities, including retained
  commit and dirty-content preservation, evidence-based export, and the distinction
  between supported continuation and explicitly authorized manual salvage. No new
  recovery engine or ForceMerge behavior is introduced.

## [0.1.0-dev.48]

### Changed

- Make `/subtask-add <prompt>` submit one task in a new execution group using
  existing routing and workspace defaults. All supplied text, including JSON and
  execution-id-looking text, is treated as instructions; the former execution-ID
  plus task-JSON slash-command syntax is removed.
- With no arguments, `/subtask-add` collects task fields and new/existing-group
  settings interactively, then asks for explicit confirmation before submission.
  Cancellation creates no work. Structured model-facing Start/Add APIs and batch
  support remain unchanged.

## [0.1.0-dev.47]

### Fixed

- Make the background-submission regression test independent of host speed by
  explicitly holding and releasing fake worker completion, while preserving
  nonblocking submission, independent landing, and capacity-notification checks.
  Production behavior is unchanged.
- Attach worker lifecycle rejection handling before awaiting the task-start manifest
  write, preventing unhandled rejections during early interruption while preserving
  the original failure and cancellation reporting.

## [0.1.0-dev.46]

### Changed

- Remove ApplyPatch's legacy structured `operation` input and compatibility-only
  implementation. Only the canonical `patch` envelope is supported; legacy requests
  are rejected before filesystem mutation. Canonical multi-file behavior, workspace
  confinement, partial-failure reporting, and result presentation remain unchanged.

## [0.1.0-dev.45]

### Fixed

- Show repeated submitted instructions only once in expanded SubtasksStart and
  SubtasksAdd results when the captured worker prompt contains the exact text.
  A rendering-only marker replaces the repeated span; differing instructions,
  worker-specific content, and unavailable-prompt status remain visible. Collapsed
  results and model-visible context are unchanged.

## [0.1.0-dev.44]

### Fixed

- Avoid duplicate completion notifications for synchronous model-tool force-merge,
  interrupt-with-merge, and conflict-resolution landings. Direct results retain the
  group completion and capacity information, and completed operations still cancel
  stale watches. User-command, asynchronous, failure, and recovery notifications
  remain unchanged.
- Correct documentation and model guidance about completion notification contents;
  execution revision and task timing are available through `SubtasksInspect`.

## [0.1.0-dev.43]

### Changed

- Store Worker resources and external agents as ID-keyed catalogs, with alphabetical
  Worker resources display and no catalog reorder controls. Explicit role priorities,
  independent reasoning settings, shared capacity, and reviewer order remain separate.
- Missing Execution or Research priorities now mean no models, just like empty lists;
  loading or saving never infers priorities from the resource catalog.
- Import legacy catalog arrays at load time and write canonical objects on normal
  saves, without rewriting configuration during load. Legacy imports are deprecated;
  removal is tracked in #116 without a fixed date or version. After removal, an interim
  conversion-supporting release can save old configurations before upgrading.

## [0.1.0-dev.42]

### Added

- Publish native Windows PowerShell `ShellStart` support: fixed platform shells,
  Pi-compatible invocation, and Windows Job Object ownership that retains descendants
  after shell-root exit, with fail-closed readiness and host-exit cleanup. Includes
  the Windows launcher skill-publication contention correction recorded under the
  b41 candidate below. b41 was not published because native test teardown failed
  ([#99](https://github.com/rfairburn/pi-review-gate/issues/99),
  [#108](https://github.com/rfairburn/pi-review-gate/issues/108)).

### Fixed

- Tolerate bounded transient Windows file-handle contention when deleting native
  lifecycle-test temporary files, preserving process-death assertions and surfacing
  persistent cleanup failures
  ([#113](https://github.com/rfairburn/pi-review-gate/issues/113)).

## [0.1.0-dev.41]

### Added

- Run `ShellStart` in PowerShell on native Windows, preferring `pwsh.exe` then
  `powershell.exe` with Pi-compatible invocation and UTF-8 initialization; retain
  Bash on macOS/Linux with no shell-selection setting. Windows Job Object ownership
  and a watchdog account for descendants after shell-root exit and preserve
  fail-closed readiness, stop, and host-exit cleanup. Add native Windows shell tests
  as a publishing prerequisite alongside the existing launcher checks
  ([#99](https://github.com/rfairburn/pi-review-gate/issues/99)).

### Fixed

- Retry transient Windows skill-publication rename contention with a bounded delay
  while preserving atomic replacement and fail-closed errors. Report the underlying
  filesystem error when publication fails during concurrent launcher startup
  ([#108](https://github.com/rfairburn/pi-review-gate/issues/108)).

## [0.1.0-dev.40]

### Added

- Add a native Windows `.cmd` launcher and Node helper with configuration discovery,
  first-launch initialization, development rebuilds, packaged-extension handling,
  native pinned-DDGS setup, skill refresh, argument forwarding, and exit propagation.
  Ship the entry point as `pi-review-gate-cmd` and gate publishing on native Windows
  launcher tests; the macOS/Linux launcher remains unchanged
  ([#108](https://github.com/rfairburn/pi-review-gate/issues/108)).

## [0.1.0-dev.39]

### Documentation

- Inventory runtime, optional-feature, launcher, and development dependencies;
  document Git on `PATH` for delegated worktrees, user-installed versus provisioned
  web dependencies, and current platform limitations
  ([#109](https://github.com/rfairburn/pi-review-gate/issues/109)).

## [0.1.0-dev.38]

### Added

- A technical SVG diagram in the root README illustrates orchestration,
  representative executors across workspaces, independent review, and
  role-scoped tool capabilities
  ([#105](https://github.com/rfairburn/pi-review-gate/issues/105)).

## [0.1.0-dev.37]

### Removed

- Removed six unused renderer aliases: `renderSearchResult`,
  `renderExpandedSearchResult`, `renderApplyPatchExpandedResult`,
  `renderSearchToolsResult`, `renderExpandedSearchToolsResult`, and
  `searchToolsRenderResult`, plus the unused evidence formatter
  `selectionLabel` and its supporting type import
  ([#103](https://github.com/rfairburn/pi-review-gate/issues/103)). No repository
  consumers were found in their history; registered tools and canonical
  renderers are unchanged. These names were exported from shipped modules:
  external consumers deep-importing them must update before upgrading.

## [0.1.0-dev.36]

### Changed

- ApplyPatch and tool-discovery result views now share their identical
  text-wrapping helpers, removing duplicate code without changing rendering
  behavior ([#101](https://github.com/rfairburn/pi-review-gate/issues/101)).

## [0.1.0-dev.35]

### Changed

- Configuration now defaults to `review-gate.json` in Pi's agent directory on
  every platform, honoring `PI_CODING_AGENT_DIR`. The sole compatibility
  fallback is `~/.config/pi-review-gate/config.json`; existing fallback files
  are used without automatic migration. Runtime explicit config overrides and
  persistent-launcher override isolation remain unchanged
  ([#94](https://github.com/rfairburn/pi-review-gate/issues/94)).
- Native PowerShell tools now receive the same execution-role catalog,
  evidence, and progress handling as Bash when available and authorized.
  Research restrictions remain unchanged. This is basic compatibility work,
  not a claim of complete native Windows or ShellStart support
  ([#94](https://github.com/rfairburn/pi-review-gate/issues/94)).

## [0.1.0-dev.34]

### Fixed

- Concurrent launches now publish complete orchestrator skill files with an
  atomic replacement instead of racing over the destination. Existing file
  modes, configuration initialization, and fail-closed publication errors are
  preserved ([#97](https://github.com/rfairburn/pi-review-gate/issues/97)).
- Dispatch-card lifecycle regressions now retain simulated live row owners and
  distinguish recoverable interrupted tasks from permanently settled tasks,
  covering both continued subscriptions and eventual cleanup
  ([#97](https://github.com/rfairburn/pi-review-gate/issues/97)).

## [0.1.0-dev.33]

### Added

- Every registered extension tool result now expands natively and faithfully (#93). All
  37 tools — including the previously rendererless `WebSearch` and `search_tools` —
  share one native expansion mechanism with actionable collapsed cards and expanded
  views showing the complete original model-visible inputs and results: no additional
  masking, omission, summarization, or truncation in the human view. Expansion hints
  (`(ctrl+o to expand)` / `(ctrl+o to collapse)`) follow the configured binding
  (ctrl+o by default), render width-safely on every card, and interaction stays fully
  native: the global keyboard binding and per-card clicking in fullscreen mode.
  Expansion reuses the recorded tool-call arguments instead of truncated copies, so
  expanded cards show the complete `ShellStart` command, the actual `ShellSend` input,
  the submitted `BrowserFill`/`BrowserType`/`BrowserSelect` values, the complete
  `ApplyPatch` envelope and final diff, and every returned search, log, snapshot, and
  evidence record — the collapsed `ShellLog` preview shows the tail of its returned
  range with an omission count, and expansion shows the complete returned range.
  `SubtasksStart` and `SubtasksAdd` cards update automatically when a task dispatches,
  showing the prompt captured at the transport boundary plus the worker worktree and
  captured base commit; queued cards truthfully say not yet sent. Control bytes in
  recorded text render as visible escape notation instead of being executed or
  deleted, and image payloads stay native images. Expansion remains presentation-only
  — no fetching, polling, re-execution, or key handlers — and protections applied
  before data reaches the model are unchanged (Refs #93).

## [0.1.0-dev.32]

### Fixed

- Shell result views now wrap grapheme clusters using terminal-cell widths, including
  default-presentation emoji such as ⏰ and ✅, and safely substitute a placeholder
  when a glyph cannot fit the available row. Collapsed previews apply their ten-row
  budget after wrapping, with an omission count and expansion hint, so long retained
  log lines no longer produce oversized collapsed cards. The expanded text fallback
  preserves the retained output; native expansion, redaction, and shell execution
  behavior remain unchanged (Refs #58).

## [0.1.0-dev.31]

### Added

- Expanded tool-result detail for the one-shot web acquisition tools: the actual
  `WebFetch` and `BrowserExtract` registrations are wired through the shared native
  `expandableResult(collapsedRenderer, expandedRenderer?)` mechanism with the native
  bounded collapsed preview preserved (output that fits the budget renders unchanged;
  a large acquisition keeps its first lines behind an explicit omitted-lines notice
  with an expand hint), and expansion renders the shared web detail view — a
  compact summary line plus the safe retained response details (document type, source,
  acquisition, extraction metadata, table/pagination descriptors, index range and
  continuation, truncation notes, and the untrusted retained content between explicit
  markers). Pending/partial, error, empty, and cancelled native states keep their
  existing rendering, raw private fields (raw paths, transport details, private error
  bodies) never appear, and expansion stays presentation-only: no key handler, no
  mirrored expansion state, and no re-fetch, cache, browser, or filesystem access when
  a row expands. Existing interactive browser, shell, and subtask views remain
  unchanged; WebSearch and discovery keep Pi's native fallback rendering (Refs #82).

## [0.1.0-dev.30]

### Added

- The five background shell tools (`ShellStart`, `ShellList`, `ShellLog`,
  `ShellSend`, `ShellStop`) now expand through the shared native tool-result expansion
  mechanism: every registration is wired through
  `expandableResult(collapsedRenderer, expandedRenderer)` with a collapsed view that
  preserves Pi's native fallback presentation (bounded preview with the expand hint
  when collapsed, full returned text when expanded) and a per-tool expanded detail
  view rendering the bounded retained snapshot the call recorded — command and job
  lifecycle provenance, log range and drop counts, and stdin delivery state. Expansion
  is display-only: nothing is re-read, re-fetched, or reconstructed from live job
  state (restored sessions render exactly what was recorded, and older results without
  structured details degrade to the retained text preview), pending/partial, error,
  and empty states stay bounded and stable in both expansion directions, and no
  competing key handler is registered (the configured binding, Ctrl+O by default,
  still toggles both directions). No mirrored expansion state, no reruns or network
  requests, and no change to tool schemas, authority, redaction, model output budgets,
  or retention limits (Closes #58).

## [0.1.0-dev.29]

### Added

- Native expandable result views for the interactive browser family: all eighteen
  interactive `Browser*` tools (from `BrowserOpen` through `BrowserClose`) now register
  one shared `expandableResult` wrapper (`src/web/browser-renderer.ts`) whose collapsed
  view keeps the previous useful native presentation — a bounded preview of the
  already-returned model-visible text with an explicit omission marker — and whose
  expanded view renders family detail from the tool's returned `details.response`:
  semantic snapshots, console/error and network diagnostics with cursor and retention
  bounds, allowlisted semantic inspection, history/tabs, interaction effect accounting,
  wait/scroll observations, screenshot capture bounds, and close teardown results.
  Screenshots keep native Pi image presentation in both states; encoded image data is
  never printed. Expansion only re-renders already-returned safe content under the
  existing allowlists and redactions (no network request, navigation, action, or read
  on toggle, no competing key handler, and no mirrored expansion state), and
  `WebSearch`, `WebFetch`, and `BrowserExtract` are unchanged pending their own detail
  views (Refs #60).

## [0.1.0-dev.28]

### Added

- Expanded detail view for the `Subtasks*` tool family: every one of the nine tools'
  returned results now renders a cohesive expanded detail view under Pi's native
  expansion binding (Ctrl+O by default), contributed as the shared expansion mechanism's
  expanded callback and selected by the native `options.expanded` flag. Expansion stays
  presentation of already-returned data only — no competing key handler, no mirrored
  expansion state, and no rerun, poll, artifact read, log fetch, or history retrieval; the
  #56 collapsed cards are passed through unchanged and re-collapse restores them
  identically. The expanded view is bounded and provenance-separated: what the executor
  process observed (`executor_observed`), what the worker wrote in its final response
  (`worker_claim`, never treated as verification), reviewer verdicts
  (`reviewer_verdict`), and the authoritative task/landing state from durable records
  render as distinct sections, with the returned snapshot's "as of" freshness and an
  explicit uncertainty note while any task is still active. Unavailable sources,
  retention-truncated records, omitted ranges, and capped rendering are disclosed, never
  cut silently; simple acknowledgements (`SubtasksWatch`, `SubtasksMarkClean`) render
  only their returned fields, unrecognized result shapes fall back to the returned
  summary, streaming results render a bounded pending view, evidence selector failures
  stay task-scoped, and private model reasoning never appears. Deep-read chunks keep the
  retained text's own whitespace, and all lines are clipped in terminal display cells
  (CJK and default-presentation emoji measured as two cells) so narrow rows stay readable
  (Refs #59).

## [0.1.0-dev.27]

### Added

- Shared native tool-result expansion foundation: one Pi-native `options.expanded`
  mechanism in `src/tool-result-expansion.ts` covers every extension-owned tool with
  potentially expandable returned data. Tools with an existing custom result renderer —
  the nine `Subtasks*` tools and `ApplyPatch` — are wired through
  `expandableResult(collapsedRenderer, expandedRenderer?)` with their current renderer
  preserved as the collapsed view, so family detail issues can contribute expanded
  callbacks without touching registration; until then their presentation is unchanged in
  both expansion states. Rendererless tools (the five `Shell*` tools, the web/browser
  family, and `search_tools`) keep Pi's native fallback rendering, which already expands
  and re-collapses with a bounded preview. Expansion stays presentation of already
  returned data only: no competing key handler (the configured binding, Ctrl+O by
  default, still toggles both directions), no mirrored state, no reruns, network
  requests, log fetches, artifact reads, or history retrieval, and no change to tool
  schemas, authority, redaction, model output budgets, or retention limits (Refs #57).

## [0.1.0-dev.26]

### Changed

- Collapsed `SubtasksInspect` tool cards now distinguish each inspection mode at a
  glance: the call line names the task and effective selector (`status`, activity
  offset, `find` query with optional filter, requested entry window, entry/chunk deep
  read, call handle, or cursor continuation — opaque cursor tokens are never displayed),
  and evidence result lines lead with the operation-specific outcome — returned entry
  range with provenance mix and retention-truncated entries, match totals with list
  truncation, call/result resolution (`returned`, an observed result with unresolved
  pairing, or in flight with no observed result), deep-read chunk size and continuation,
  or newer-entry count for cursor reads — plus available continuations and important
  empty/unavailable/truncated outcomes instead of scheduler boilerplate. Query/selector
  text is redacted before display, retained content and private reasoning never appear in
  the collapsed card, expanded results keep their previous summary-first rendering, and
  native pending/error/cancelled rendering, retrieval bounds, and authority are unchanged
  (Closes #56).

## [0.1.0-dev.25]

### Added

- `SubtasksStart` accepts an optional top-level `workspace` string selecting an
  existing, explicitly authorized development checkout or Git worktree as the
  execution group's capture and landing destination; omitted or blank uses the
  parent session's working directory, preserving current behavior (relative paths
  resolve against that same parent session's working directory). The target is
  resolved once at start (it must already exist; nothing is created, cloned,
  checked out, or repurposed) and persisted with the group: every capture,
  reviewed landing, restore, continuation, and recovery path uses that target,
  `SubtasksAdd` inherits the group's target, and steering never retargets it.
  Each task still receives its own isolated worktree captured from the target;
  several workers may independently land into the same target, and separate
  groups may target different repositories concurrently under the unchanged
  shared global capacity limits. Parent-session identity checks remain in force
  independently of the selected target, and a landing into a target other than
  the parent session's workspace never enters the parent review baseline (Refs
  #25).

## [0.1.0-dev.24]

### Fixed

- `SubtasksInspect` evidence now indexes retained Claude/Codex raw streams in the
  reported readable-stream case instead of reporting no evidence: when a turn's
  process-result.json does not record its adapter, a readable raw stream is indexed
  only when the durable operation record's canonical per-turn evidence (the attempt
  that ran the turn and the assignment that served it) establishes that turn's own
  adapter — the record's current adapter field describes only its latest assignment
  and never relabels earlier turns — disclosed with an explicit
  `adapter_from_operation_record` note; streams whose adapter cannot be established
  from durable evidence stay explicitly unavailable. Claude entries carry their stream
  timestamps (display only, without changing source ordering), Codex app-server items
  pair by their observed item ids where the retained stream carries them (scoped to
  the source stream; missing or ambiguous ids stay unpaired and legacy id-less streams
  keep conservative positional pairing), item types and command-result fields are
  accepted in both observed serializations so real call/result pairing with real
  statuses works where the stream supports it, parser-level pair references resolve to
  navigable entry ids, and an empty search over indexed evidence stays distinct from
  genuinely missing or unsupported sources (Refs #69).

## [0.1.0-dev.23]

### Added

- `SubtasksSteer` accepts an optional `interrupt` boolean (omitted or `false`
  preserves current behavior). When `true` on a live executor turn, the active
  **turn** is interrupted and the instructions are delivered to the same task,
  session, and workspace without cancelling, landing, or terminating the task;
  the acknowledgement covers the verified interruption plus transport acceptance
  of the replacement turn and never awaits its completion. During review the flag
  rides the existing steering-wins-over-review handoff. Without a live turn the
  request stays durably queued for the next executor handoff exactly like an
  ordinary steer, and adapters that cannot interrupt an in-flight turn report a
  concrete unsupported status as a failed steering acknowledgement instead of
  claiming interruption. `SubtasksInterrupt`
  terminal semantics are unchanged (Refs #63).

## [0.1.0-dev.22]

### Fixed

- Authorized `write` is active by default alongside `edit` and `ApplyPatch` in new
  top-level and delegated Pi coding sessions, without deferred activation. Planning
  and research restrictions, explicit exclusions, and previously captured worker
  catalogs remain unchanged (Refs #45).

## [0.1.0-dev.21]

### Fixed

- Pi's native `grep`, `find`, and `ls` are active from the first request in every
  operating mode and newly delegated Pi execute/research task, without deferred
  activation. Default-inactive discovery tools are included when Pi's registry
  permits them; explicit `--tools`, `--exclude-tools`, and `--no-tools` restrictions
  remain authoritative. `--no-builtin-tools` and other initial-activity settings
  alone do not withhold these tools. Claude research receives native `Grep`/`Glob`
  through the existing mapping; Claude execution already includes them. No native
  tool reimplementation, broader filesystem access, or research shell/write access
  is added. Captured worker authorization remains unchanged (Refs #71, Refs #72).

## [0.1.0-dev.20]

### Added

- A direct operating-mode cycling hotkey (default `alt+m`, configurable as
  `modeCycleShortcut` and under **Mode cycle hotkey** in `/review-settings`) advances
  the canonical persisted mode one step — `execute` → `orchestrate` → `plan-research`
  → `execute`, wrapping — with no selector or confirmation popup. It reuses the
  single shared mode transition and persistence path (status indicator, notice,
  deferred tool reapply), keeps already-running subtask authority untouched, and adds
  no model-facing mode tool or duplicate mode state. A key that is already a built-in
  Pi binding is rejected by name in `/review-settings` and, at startup, named in a
  warning with the hotkey left unregistered rather than overridden, so the built-in
  action keeps working; conflicts with other extensions are not detectable by the
  extension (Pi reports those itself at startup). The hotkey binding is captured at
  extension load, so a changed key applies after `/reload` (Refs #20).

## [0.1.0-dev.19]

### Added

- `/review-settings` now selects Prefer execution, Prefer orchestration (default), or
  Plan/research. The extension replaces the mode-specific system prompt on the next
  normal run in the same conversation, without restart or layered orchestration
  instructions. Planning removes write-capable tools from active schemas, the tool
  inventory, and deferred discovery; writing requires switching modes. Shared safety
  rules and already-running subtask authority remain unchanged (Refs #19).

## [0.1.0-dev.18]

### Changed

- Executor tool authorization is now carried exclusively by the canonical `executorToolCatalog` contract on durable task and operation records and in internal executor requests: new writers no longer emit the parallel `executorAllowedTools`/`executorInitialActiveTools` fields or request-level allowlist mirrors, and newly created task records are stripped of stale pre-cutover keys even when built from doubled input. Existing doubled records consume their validated canonical catalog while ignoring stale legacy copies (no migration and no rewrite-on-read), and pre-cutover old-only catalog shapes fail explicitly at the persistence, recovery, or launch boundary instead of silently restoring full-active behavior — including internal executor requests that carry only legacy fields, which every executor adapter rejects before spawning a process or loading an SDK. Records and requests that legitimately carry no catalog remain distinct from unsupported old-format ones, the executor bootstrap stays fail-closed, native CLI tool flags (`--tools`, `--allowedTools`) and adapter research settings remain the authoritative external enforcement surface, and authorization ceilings, initial-active subset validation, role and research restrictions, and interrupted/restart/continue integrity checks are unchanged (Refs #67).
- Reviewer and executor configuration is now carried exclusively by the canonical shapes: the shared `externalAgents` catalog with per-role `review`/`execution` sections, `review.activeReviewers` selections (`pi` model references or `external` agent ids), and `execution.workerResources`. The pre-cutover fields `decider`, `reviewers`, `enabledReviewerIds`, `execution.activeExecutor`, `execution.executorPool`, and `execution.externalExecutors` are no longer accepted: strict validation rejects old-only fields, while a doubled record consumes the canonical data alone and ignores obsolete copies without rewriting the stored record. Startup recovery warns, preserves valid settings, defaults invalid scalar values, and omits invalid collection entries individually without inventing model/reasoning pairs or authorization references. Unreadable documents use built-in defaults with a warning. Tool initialization continues normally; explicit configuration writes, the environment kill switch, and worker authorization ceilings remain unchanged. No legacy conversion or automatic file rewrite is performed. Unresolvable or duplicated reviewer selections keep their keyed identities (`pi:<model>`, `external:<id>`), stay reported as unavailable with bounded error outcomes instead of being dropped, and fail closed at freeze time; a frozen window recovers in-session when `/review-settings` repairs the selection. Settings persistence stops stripping or fabricating legacy fields on save, and the shipped examples and docs use the canonical shapes (Refs #67).
- Audited legacy review-session compatibility is removed with no migration, upgrade-on-read, backfill, or guessed defaults, and old-only incompatible session state now fails explicitly and locally instead of being silently interpreted: persisted snapshots predating the omission ledger are rejected at restore with an actionable diagnostic (the sidecar is preserved byte-for-byte, persistence is disabled for that session to avoid overwriting it, and the application keeps running) rather than defaulting to an empty ledger; new sidecars write only the canonical `reviewerSelectionDigest` (the superseded broad `reviewConfigDigest` field is no longer emitted), and sidecars whose persisted review window lacks that digest are likewise rejected at restore with an actionable diagnostic — preserving the sidecar byte-for-byte instead of accepting it and re-saving it under a freshly computed digest — while records without a review window remain restorable; obsolete `reviewConfigurationError` flags on old sidecars are ignored on read and the window re-freezes from current settings instead of deferring review behind a dead flag; and legacy queued-input delivery backfill is gone, so queued inputs are released only through their own durable delivery records — recovery notices now distinguish occurrences backed by an active delivery record (releasable when the review finishes) from old-only occurrences without one, which are reported as unreleasable with their contents preserved until cancelled with `/review-clear`, and review completion reports them instead of silently skipping. Current canonical session round-trip, restoration, reconciliation, pending-input delivery, honest reviewer-label rendering for synthesized outcomes, task restart/continuation, and evidence safety are unchanged (Refs #67).

## [0.1.0-dev.17]

### Fixed

- `SubtasksInspect` evidence deep reads now preserve the retained text faithfully: the model-visible chunk renders the retained original indentation, newlines, tabs, and blank lines (deliberate existing redaction and disclosed retention limits excepted), so multiline indented YAML, source code, diffs, and multiline tool/command output arrive as multiline text instead of a whitespace-collapsed single line. Continued chunks reconstruct the retained redacted content exactly — no silent whitespace loss, normalization, or duplication — chunk boundaries no longer split UTF-16 surrogate pairs (a lone surrogate in either half would corrupt both chunks' text), and continuation and truncation remain explicit. Compact entry previews stay compact and distinct from deep content. Two parser paths that unnecessarily JSON-escaped safe structured text fields now retain them verbatim: a plain-string `tool_execution_end` result in the Pi RPC stdout fallback, and the query of a completed Codex `web_search` item, whose remaining fields (status, error, id, results) stay retained in their compact JSON representation alongside the verbatim query so a failed search still carries its diagnostic and metadata (structured `mcp_tool_call` items keep their full compact JSON representation). Redaction before retention/search/display, private-reasoning exclusion, confinement, resource bounds, the explicit-`taskId` inspection contract (#53), and the scoped read-only selector error semantics (#61) are all unchanged (Closes #54).

## [0.1.0-dev.16]

### Fixed

- `SubtasksInspect` evidence-navigation selector failures are now concise and task-scoped
  instead of dumping every execution's state: with a valid, authorized `executionId`/
  `taskId`, a mistyped `evidence.entryId`, an unknown `evidence.callId`, a malformed or
  expired `evidence.cursor`, or an out-of-range `evidence.index` now returns one short
  diagnostic naming the requested task plus a bounded navigation hint (list entries with
  `index`/`limit`, optionally `filter` or `find`, then deep-read by the exact `entryId`
  or resolve a call by its real `callId`) — in the model-visible response, the
  human-rendered output, and the details payload alike — rather than the unrelated
  historical executions' inventory, task IDs, titles, artifact paths, diagnostic markers,
  or recovery history that the generic failure path appended. The evidence snapshot is
  assembled exactly once per inspection — before any checkpoint-backfill recovery — and
  that validated read is returned as-is, so a cursor or selector can never fail only after
  a recovery write (the surrounding task inspection still reflects any backfilled state),
  without double-building the bounded artifact index. A correct `entryId` deep read still
  succeeds, an invalid read mutates neither the task record nor the workspace, and the
  intentional non-error selector semantics are unchanged (an in-range index with a
  limit beyond the remaining entries clamps to what exists, and a filtered read with no
  matches is a valid empty result). Genuine failures — unknown task or execution handles,
  confinement refusals, and every other non-selector error — keep their complete group
  diagnostic packet, and authorization, redaction, resource bounds, and the explicit-
  `taskId` inspection contract are all unchanged (Closes #61).

## [0.1.0-dev.15]

### Changed

- `SubtasksInspect` now requires an explicit `taskId` in every mode and for every group
  size, including single-task executions: the registered schema marks it required,
  input validation rejects an omitted ID before any execution state is resolved, and
  both activity and evidence reads fail immediately with one concise actionable
  diagnostic naming where stable task handles come from, instead of silently inspecting
  the whole execution group (activity mode) or failing late with a different
  evidence-only error. Previously advertised omission is no longer supported for
  inspection, and single-task IDs are never inferred. Valid explicit-ID inspection of
  active and archived tasks — including unknown-handle failures and integrity-checked
  archive recovery — is unchanged, as are the optional-`taskId` contracts of the other
  subtask tools. The execution-wide overview remains available without a task handle
  through `SubtasksStart`/`SubtasksAdd` results, the complete group diagnostic packet
  returned by operations that fail after input validation, and the `/subtasks` and
  `/subtasks-view` user surfaces (Closes #53).

## [0.1.0-dev.14]

### Fixed

- Switching a worker resource to a different model in `/review-settings` no longer
  leaves stale reasoning levels behind, and never carries the previous model's level
  over: the model and its reasoning go hand in hand, so every retained execution and
  research route entry for the switched resource is re-derived from the new model's own
  capability metadata — its configured or pinned reasoning where set, otherwise its
  supported default (the single valid level for single-level models, `off` for models
  without configurable reasoning) — even when the new model also supports the prior
  level. Switching to an external agent drops the Pi reasoning override since the agent
  owns its configuration. Unrelated resources' route overrides are untouched, and the
  paired choice is displayed, persisted, and resolved consistently so it survives
  save/reopen/restart and execution succeeds under the new model without additional
  configuration (Closes #24).

## [0.1.0-dev.13]

### Fixed

- Wave execution Git subprocess handling now settles stdout capture only after the
  child process has exited and every stdio stream has drained, closing a class of
  latent truncation bugs (the candidate commit object-name capture was already
  settled this way):
  - Bounded review patch generation could resolve on process exit while diff bytes
    were still in flight, silently truncating the review patch under load; it now
    captures the complete diff before resolving, preserving bounded retention and
    truncation metadata, actual exit-status reporting, and timeout-kill behavior.
  - Landing blob materialization had the same exit-settled capture and could write
    a truncated file into the worktree; it now waits for stream drainage, preserving
    abort/timeout cleanup and failure diagnostics.
- Candidate commit creation no longer crashes the parent process or risks pinning an
  unverified checkpoint when writing the commit message to Git's stdin fails (early
  child exit, EPIPE, or spawn failure): stdin errors are now handled with a bounded
  diagnostic, the operation fails closed before any ref is pinned — a zero exit after
  a failed message write is never treated as success — and settlement happens exactly
  once even when spawn error, stdin error, and close all fire.

## [0.1.0-dev.12]

### Added

- `SubtasksInspect` evidence reads now expose completed `needs_changes` review findings
  while a worker is actively correcting, before any final task result exists: each
  completed review cycle is persisted immediately as an official record under the task's
  artifact directory (`reviews/<waveId>/cycle-NNNN.json`, numbered to match the immutable
  per-cycle review alias) and indexed with `reviewer_verdict` provenance — verdict,
  reviewer, cycle identity, summary and guidance, and findings with stable ids, severity
  and blocking status, location, and recommendation — reachable through the existing
  `find`, `filter: "review"`, and deep-read paths. Before settlement, no cycle is
  asserted to be definitively current — the newest readable cycle is presented as the
  latest available review evidence with unknown completeness (a later cycle's record
  could have failed to publish without leaving a trace), and earlier cycles are
  explicitly marked as superseded, so a historical blocker is never presented as the
  current verdict while both remain searchable. When no completed
  review evidence exists at all (a review in flight, or a disabled or unreviewed run),
  evidence reads report an explicit `review_unavailable` note instead of a silent empty
  success; unreadable, malformed, oversized, foreign-task, or symlinked cycle records
  are refused with per-file notes and never indexed. If a completed cycle's record fails
  to publish, the lifecycle best-effort leaves an explicit marker
  (`cycle-NNNN.json.unpublished`) beside the missing record carrying the official gate
  verdict, summary, and a bounded failure reason: that cycle counts toward review
  completeness and its verdict stays visible through its lifecycle entry, but its
  per-reviewer findings are not readable because no durable record exists, and malformed
  or foreign markers are refused with an explicit note. When a later unusable sibling —
  an unreadable or refused record, or a publication-failure marker — exists before
  settlement, its lifecycle entry and the context summary say the newest readable cycle
  cannot be confirmed (or name the superseding unpublished cycle when the marker
  identifies one) rather than presenting a possibly superseded verdict as current; if
  both writes fail under a shared fault such as ENOSPC or directory permissions, no trace
  of the completed cycle exists at all and the same conservative qualification applies —
  latest available with unknown completeness until settlement. Once
  a final result with a review report exists, it is reconciled with the durable cycles
  by review identity: cycle persistence is best-effort, so when the latest cycle's
  record is missing or unreadable (or left only as an explicit publication-failure
  marker) the report covers a newer review and is indexed — with each earlier cycle
  marked superseded by the final report — so a later
  official pass is never hidden behind an older persisted blocker; when the durable
  cycles already cover the report's latest review, the report is not counted twice
  (Closes #50).

## [0.1.0-dev.11]

### Added

- First launch no longer requires a hand-created config: when neither
  `~/.config/pi-review-gate/config.json` nor `~/.config/pi/review-gate.json` exists,
  the persistent launcher now initializes a private (directory `0700`, file `0600`)
  default config at the preferred location and continues normal startup. The generated
  config is valid with explicitly empty reviewer and worker selections — no models are
  selected, providers invoked, or credentials requested — so automatic review stays off
  until reviewers are configured through `/review-settings` or by editing the file,
  which remains fully usable from this state. Existing primary and fallback configs keep
  their discovery precedence and are never overwritten, including malformed ones;
  concurrent first launches publish atomically and can never clobber each other's config
  or expose partial JSON, and creation failures (permission errors, non-regular paths at
  the config location) fail closed with distinct actionable diagnostics (Closes #32).

## [0.1.0-dev.10]

### Changed

- Removed the obsolete "No general browser automation" non-goal bullet from the README
  Non-goals list, including its explanatory prose: interactive browsing with
  approval-required consequential actions is already documented as a shipped
  capability, so the stale non-goal no longer applied (Closes #43).

## [0.1.0-dev.9]

### Added

- `SubtasksInspect` gains an optional `evidence` selector that reads a task's bounded,
  indexed executor evidence natively instead of parsing raw session histories by hand.
  Evidence mode is mutually exclusive with the legacy activity `offset`/`lines`
  interface, which remains byte-compatible. It indexes only authorized per-task
  artifacts under the task's wave root (executor session files or per-turn raw streams,
  final responses, process results, the durable operation record, and the latest review
  report) with explicit `unavailable` notes for missing, unreadable, unsupported, or
  truncated sources; symlinks and path escapes are refused. Entries carry stable
  `entryId`s, timestamps, kinds, statuses, and provenance separating executor-observed
  data from worker claims (which never imply verification) and reviewer verdicts. Tool
  calls and results pair by real call ids, unpaired calls stay explicitly `in_flight`,
  private model reasoning is excluded from every view, and all content is redacted
  before search or display under per-entry, total, bounded tail-byte-window (per
  source), global newest-entry, and shared raw retention budgets with immediate release
  of evicted content, honest omission and truncation markers, and directory enumeration
  that applies its bound during iteration.
  Navigation supports paged ranges with `nextIndex`,
  case-insensitive `find` over the redacted view, `filter` narrowing, deep reads of
  large entries in bounded chunks via `entryId`/`chunkIndex`, call/result resolution by
  real `callId`, and incremental continuation through per-source watermark cursors whose
  chained digest covers every covered record salted with the opened file's generation
  (device/inode/birth time), so atomic replacement is rejected even with an identical
  covered prefix while appends continue exactly once. Each evidence read also returns
  the authoritative context: task state, assignment history and current selection,
  steering acknowledgements, changed files with honest landing status, and latest review
  verdicts; the artifact root is validated against the authorized wave root before any
  read through it, and the operation record informs that context only when it is a
  regular file inside that verified directory, fits the bounded context size, belongs to
  this task, and records an artifact directory that verifies as this task's (Closes #33).

## [0.1.0-dev.8]

### Fixed

- `WebFetch` handles non-HTML and structure-less responses instead of failing with an
  internal parser exception: explicitly non-HTML text responses (for example
  `application/json` or `text/plain`) are now indexed verbatim as bounded text blocks
  with the declared content type disclosed, so JSON and plain-text payloads remain
  readable and searchable without any markup interpretation. Empty bodies, undecodable
  non-text bodies, comment-only, rooted-but-empty, or otherwise structure-less
  responses, and pages made only of non-renderable markup now fail with an explicit
  bounded diagnostic instead of
  a raw parser error or a silent empty result; script-only shells keep the
  JavaScript-shell BrowserExtract escalation, and BrowserExtract's rendered output
  still parses as HTML regardless of the main response's declared content type
  (Closes #41).

## [0.1.0-dev.7]

### Added

- `ApplyPatch` now accepts the canonical OpenAI/Codex apply_patch envelope in a single
  `patch` argument: `*** Begin Patch` ... `*** End Patch` with mixed multi-file
  `*** Add File:` / `*** Update File:` (optional `*** Move to:`) / `*** Delete File:`
  operations, following the public Codex grammar (boundary trimming, shell-heredoc
  leniency, per-line add newlines, `@@ [anchor]` hunks whose first chunk may omit the
  marker, and `*** End of File` anchors). The complete envelope is parsed before any
  filesystem mutation; `*** Environment ID:` lines are rejected because the tool patches
  the local workspace only. The legacy single-file structured `operation` argument
  remains accepted for compatibility with earlier sessions (Refs #18).

### Changed

- Multi-file `ApplyPatch` requests apply file operations sequentially in envelope order,
  like Codex: the first failing operation stops the request, earlier successes remain
  applied, later operations are not attempted, and the call errors with an explicit
  applied / failed / not-attempted report including any uncertain effects of the failed
  operation (for example a move whose destination was created but whose source removal
  failed). There is no cross-file rollback: partial state is reported truthfully instead
  of claiming atomicity POSIX does not provide. Successful canonical calls return the
  upstream `print_summary` text (`Success. Updated the following files:` with git-style
  A/M/D lines); review evidence pre-captures every envelope path and retains successful
  changes even when the overall call errors (Refs #18).

## [0.1.0-dev.6]

### Changed

- Interactive browsing now uses a sustained QA session rather than extraction-style
  rendering: images, downloadable fonts, media, local data/blob resources, SSE and
  HTTP beacons render through protected networking. Dedicated/shared workers retain
  broker egress. Cumulative host, connection, request, byte, navigation and action
  quotas no longer retire interactive sessions; extraction limits remain unchanged.
  Concurrent broker capacity is 64 client and 64 upstream connections, with local,
  observable overload refusal and bounded retained history (Refs #35).
- Console and network diagnostics retain the latest 256 events and at most 1 MiB of
  sanitized UTF-8 data per channel across a session, with tab-isolated reads and
  truthful eviction cursors. Structured failure phase/category reporting preserves
  safe DNS, SSRF, startup and navigation diagnoses without guessing authorization
  from untrusted error text. SSRF, pinned DNS, broker authentication, isolated
  selectors, approvals and finite per-operation/output limits remain in force.
- Local Chromium receives five seconds for graceful close, then verified-owned force
  termination with an additional bounded verification allowance. The exact Playwright
  dependency is pinned for the guarded local ownership bridge; unsupported ownership
  fails closed without switching transport or signalling unrelated processes.

### Added

- Persisted Browser idle expiry under `/review-settings` → Web, default 15 minutes.
  Browser-tool activity renews it, active operations are protected, background page
  activity does not renew it, and expired handles require explicit reopening.
- Real QA regressions cover painted network-image pixels, valid fonts/audio,
  dedicated/shared workers, SSE beyond 32 MiB, approved synthetic search submission,
  sustained navigation beyond former quotas, and owner-alive forced Chromium-tree
  cleanup. Sample-client-alpha tool navigation/screenshots show the graphical homepage; CNN captures
  expose advertising-frame settling and remaining third-party ad/player errors rather
  than claiming unrestricted site fidelity. Visibility, password/upload overrides and
  service-worker support are not added by this candidate (Refs #35).

## [0.1.0-dev.5]

### Changed

- Changelog entries are now attributed to the specific numbered prerelease build they
  ship in instead of accumulating under an aggregate Unreleased bucket: each pull
  request carries a candidate section for the next build, CI validates that number
  against the pull request's current base, and the publisher re-validates it against
  the exact merged commit before any remote write (#36).
- Numbered prereleases from this build onward carry their own human-readable changes
  in a collapsed-by-default details block in the GitHub release body, derived
  deterministically from the exact source changelog of the released commit;
  publication fails closed on missing, duplicate, empty, or mismatched notes, and
  retries verify the published notes against that same exact source (#36).

### Added

- A Previous builds section preserving the pre-adoption aggregate history verbatim,
  with no invented per-build attribution or release dates for the old aggregate
  (#36).

## Previous builds

Current feature surface of the repository, summarized:

### Added

- Post-turn review gate: numbered evidence bundles per agent turn, strict reviewer
  output parsing, classified transmission of every result to the implementing model,
  bounded correction cycles with deferred-at-cap semantics, and command-driven reruns,
  pauses, cancellations, and ad hoc reviewer questions.
- Multiple reviewers over one evidence bundle (Codex, Claude, Pi adapters plus generic
  CLI), any-`needs_changes` gating, `pass_with_warnings` for mixed results, and a
  completed pass surviving another reviewer's infrastructure error.
- Delegated execution: bounded background subtask workers in isolated worktrees with
  independent landing, source-mutation lease, conflict gates, bounded retry and
  failover, steering and interruption, and durable landing-manifest crash recovery.
- Native web tools: `WebSearch` (DDGS), `WebFetch` (HTML/PDF), `BrowserExtract`, and a
  bounded Pi-native semantic browser with DNS-rebinding-hardened egress and
  approval-required consequential actions.
- `ApplyPatch` tool: one structured V4A operation per call with workspace confinement,
  atomic staged writes, and serialized mutation windows.
- Background shell tools (`ShellStart`, `ShellList`, `ShellLog`, `ShellSend`,
  `ShellStop`) with detached process groups and lifecycle wakes.
- Durable evidence and recovery: integrity-checked execution manifests, landing-manifest
  crash recovery, and exact-session restart restoration.

### Changed

- Review windows now reconcile to changed reviewer settings instead of blocking:
  a window saved under one reviewer configuration restores on reload with its
  preserved baseline, evidence, and completed history intact and is reviewed with
  the currently configured reviewers, and saving new reviewer settings through
  `/review-settings` reconciles open windows immediately in-session (an in-flight
  review finishes under its original selection; a window frozen with no usable
  reviewers becomes reviewable once its settings are fixed). A label/count-only
  notice reports the reconciliation; manual clearing remains for genuine
  corruption or an explicit operator choice. The persisted selection digest
  also covers unresolvable and duplicated selections, so a change that only
  swaps which configured selection is unavailable is reported on reload.
- Stale or duplicated reviewer selections no longer disable the whole gate:
  every resolvable reviewer still runs, each unresolvable selection produces an
  explicit bounded `reviewer_unavailable` outcome in the review results, and a
  window with zero usable reviewers is deferred (not cleared) until a reviewer
  can run. The documented mixed pass/error policy is unchanged: at least one
  completed `pass` still gates as `pass` (`pass_with_warnings`) alongside other
  reviewer errors, any `needs_changes` still blocks, and zero usable reviews
  still error rather than pass.
- Completed review history snapshots the display label of the configuration that
  actually ran each reviewer, so historical results keep their original reviewer
  identity after the window's configuration is reconciled to newer settings. New
  results additionally carry gate-owned non-secret identity — the adapter name and a
  one-way SHA-256 fingerprint of the effective reviewer configuration — so a same-id
  configuration replacement stays distinguishable after reload; the fingerprint is
  hash-only, not a reconstructable raw configuration snapshot. History entries without
  a saved identity (pre-migration sidecars) render with their raw reviewer id and are
  never relabeled or backfilled from current settings.

### Fixed

- Executor assignment continuity across the review lifecycle: correction turns,
  steering, and pass confirmation now follow the executor that actually served the
  previous turn — including a failover successor — instead of silently re-resolving
  to the first configured pool entry. A genuine failover is announced explicitly in
  the activity stream, recorded durably in the operation's assignment history, and
  every later turn follows the successor. Continuations hold at most one live lease
  at a time (the predecessor is released before the successor is acquired), so pool
  capacity no longer overcounts a failed-over task.
- Recovery session compatibility is now proven by the durable record: a persisted
  executor session is resumed only when the recorded selection matches the effective
  assignment, and — for external agents, whose id is a mutable catalog handle — only
  when that id still resolves to the same adapter/command/model fingerprint recorded
  at session creation. A changed assignment, an unverifiable legacy record, or a
  re-pointed agent id all fail closed to a new session with an explicit announcement
  naming the executor that takes over, so the announced assignment, the actual
  adapter invocation, the persisted record, and the UI agree.
- Subtask UI and watch labels carry the live executor identity through execution,
  continuation, and research progress — not only after settlement — and prefer the
  model reported by the actual adapter invocation (which shows execution-level model
  overrides exactly as executed) over resolving a stale entry id or external agent id
  against current settings. Catalog or settings changes can no longer relabel a task
  that already ran, and historical activity text is never re-labeled from current
  settings.
