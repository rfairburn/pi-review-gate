# Delegated execution and background tasks

This page owns delegated execution: the subtask tools, worker resources and
routes, capture and landing behavior, conflicts, steering, notifications,
background shell tools, and the external executor protocol. Field defaults live
in [Configuration](configuration.md); crash and restart behavior lives in
[Recovery](recovery.md).

The `execute` and `research` kinds require a Git executable on `PATH`: subtask
capture, isolated worktrees, landing, recovery, and diff3 conflict
materialization invoke Git and fail closed without it. The `inplace` kind does
not require Git or a repository. See
[Getting started](getting-started.md#prerequisites).

## Native Pi duplicate-call preflight

For native Pi assistant tool-call groups, review-gate compares the exact
submitted tool name and JSON argument values before any member runs. Only
consecutive identical calls are duplicates: a call is blocked when the call
submitted immediately before it was identical, whether that call is in the same
group or ended the immediately preceding one. Any distinct call in between,
including the same tool with different arguments, ends the sequence, so reading
a file, backing it up, and reading it again all run. The intervening call does
not have to change anything, or even succeed. The calls inside one `codemode`
script follow the same rule in the order the script issues them; calls that one
of those tools makes itself form their own sequence. Script calls are compared
by their arguments after Pi validates them. If a concurrent call has not been
validated yet, its submitted arguments are used instead. It counts as identical
when they differ only by a common conversion, such as `"5"` for the number `5`,
one value for a one-item list, or an extra `null`, even if the tool would treat
the two differently. Other conversions, such as rounding or a tool's own, are not
recognized unless the script already used that form, so such a repeat can run.
Order here is submission order: Pi can run the members of one group in parallel,
so a check that must observe an earlier call's effect belongs in a later group,
or after an `await` in a script. If a batch cannot be safely correlated, every
member is blocked before execution; feedback identifies the member without
repeating its arguments.

One identical retry is allowed only when Pi observed the earlier operation start and
its matching result explicitly reported an error. That retry is the last automatic
attempt: after two observed failures a third call is blocked as repeated failures; if
the retry returned without an error, an additional call is blocked as a repeated call.
A distinct call in between starts this allowance afresh.
Unknown results and preflight-policy blocks do not count as operation failures.

`ShellStart` and `SubtasksStart` have an additional liveness check: an identical
start is blocked while its earlier job or group remains active, even across
intervening tool groups and regardless of the earlier start result's error flag.
Unknown liveness blocks the new start rather than risking a duplicate spawn: for
`ShellStart`, any running job without a recorded start identity keeps liveness
unknown; for `SubtasksStart`, an unavailable or failing liveness lookup fails
closed the same way. The guard never interrupts or cancels existing work. After
work settles, a nonadjacent repeat is allowed. A blocked `ShellStart` creates no
second job. A blocked `SubtasksStart` member creates no group or tasks and
incurs no new worker usage. Its feedback describes the identical start and
observed liveness without assuming why it was submitted. An older or restored
active `SubtasksStart` group without a recorded start-call fingerprint is
unidentifiable rather than unknown: it cannot match the submitted fingerprint
and does not by itself block an otherwise admissible new start. The accepted
duplicate risk is disclosed, not hidden: because that legacy group's original
submitted identity is unavailable, an identical new start can duplicate its
still-active work; the new start is not proven distinct or safe. A blocked
`SubtasksInspect` takes no new snapshot; event-driven completion notifications mean
polling is unnecessary rather than forbidden, and a `SubtasksWatch` checkpoint remains
available whenever a future look would be useful. A purposeful status check is fine.

This is a native Pi extension-hook guard in the primary and Pi executor
runtimes. It does not intercept calls made by an external API harness or wrapper
such as `multi_tool_use.parallel` unless that wrapper dispatches them as native
Pi tool calls. Calls nested inside a native tool are likewise native Pi tool
calls — including the tool calls a `codemode` script issues, which Pi forwards
through the same `tool_call`/`tool_result` hooks correlated to the parent script
call — so this guard and the review-evidence capture apply to them as well;
scripts are not a bypass, and a failed script does not undo the calls that
already ran (see
[Native Pi tools](native-pi-tools.md#codemode-calls-inside-the-gate)).

## Subtask tools

With at least one worker resource selected, the extension exposes one exact-schema tool
per operation: `SubtasksStart`, `SubtasksAdd`, `SubtasksInspect`, `SubtasksWatch`,
`SubtasksContinue`, `SubtasksSteer`, `SubtasksInterrupt`, `SubtasksForceMerge`,
`SubtasksMarkClean`, and `SubtasksModels`. No singular or snake_case compatibility tool is registered.

- `SubtasksStart` accepts an optional immutable group-level `kind`: `execute`
  (the default), `research`, or `inplace` (#220, described below).
- `SubtasksStart` also accepts an optional top-level `workspace` string
  selecting the group's target. For `execute` groups this is an existing,
  explicitly authorized development checkout or Git worktree used as the capture
  and landing destination; for `inplace` groups it is the existing directory the
  workers run and write in directly — any directory the explicit launch
  authorizes, including an empty one and one outside any Git repository. Omitted
  or blank uses the parent session's working directory, preserving the default
  behavior; relative paths resolve against that same parent session's working
  directory, never against the process cwd. A leading `~` or `~/...` expands
  against the user's home first (the same Pi-native rule as the built-in file
  tools); every other spelling, including `~user`, is not reinterpreted and
  fails closed when it does not name an existing directory. The target is
  resolved once at start (it must already exist; the extension never creates,
  clones, checks out, or repurposes directories) and persisted with the group:
  `SubtasksAdd` inherits the group's target, and steering never retargets it.
  Execute tasks still receive their own isolated worktree captured from the
  target, several workers may independently land reviewed changes into the same
  target, and separate groups may target different repositories concurrently
  under the unchanged shared global capacity limits. Parent-session identity
  checks remain in force independently of the selected target, and a landing
  into a target other than the parent session's workspace never enters the
  parent review baseline.
- Start and add accept 1–128 bounded task definitions per call and return stable
  execution/task handles immediately. A submission batch is independent of how
  many workers run at once and of the separate per-execution unsettled admission
  cap (see
  [Worker resources, routes, and concurrency](#worker-resources-routes-and-concurrency)).
  Work continues in the background up to the configured global and per-model
  capacities.
- Each task owns its capture, worktree, session, checkpoint, review, and landing
  outcome; there is no wave-wide shared base or all-workers integration barrier.
- Research tasks skip review and landing, validate that their private worktree
  stayed unchanged, and finish as `reported` with a durable report path.
- `SubtasksContinue` accepts either an associated task handle or a verified
  reattachment bundle. By default continuation strictly requires a verified
  recovery checkpoint: a missing, invalid, or unverifiable checkpoint blocks
  continuation, and the checkpoint is re-verified before the executor runs. An
  explicit `inPlace: true` on a stopped execute task is the one exception — it
  continues the task in exactly its retained managed worktree without a verified
  checkpoint (see
  [Steering, continuation, and failure handling](#steering-continuation-and-failure-handling)).
- `SubtasksInspect` requires an explicit `taskId`, even for single-task
  executions; it is never inferred from group size, and an omitted ID fails
  immediately with a concise actionable diagnostic in both activity and evidence
  modes. The execution-wide overview remains available without a task handle:
  start and add results list every task handle in the group. `SubtasksInspect`
  text names the task's executor on its own line, from recorded identity only:
  the model the worker reported, then the recorded selection, then the recorded
  entry ID, or `executor pending` when none is recorded. `SubtasksWatch` and the
  live widget use the same order, so they agree after a failover; the one
  difference is a task with only an entry ID, which they look up in current
  settings. `SubtasksInspect` also puts the label on one line and cuts it at 200
  characters. For ordinary operational failures, the shared failure handler
  returns an inspection snapshot scoped to the execution (and
  exact task) the request actually named — or, when it named neither, the sole
  associated execution for operations that act on an existing one (several
  associated executions are reported as unresolved rather than guessed) — never
  the other groups this session holds, and never its whole durable history. The
  current state, outcome, failure, live controls, artifact paths, checkpoint
  bundle, conflict truth, recovery guidance, and unsettled commands are
  included, with a short recent activity tail; older activity rows and the full
  nested executor result, dispatch, and review bodies stay durable and are
  omitted from both the model-visible text and the structured details. The
  current landing status and failure/recovery facts are preserved out of that
  nested result and stated in the failure text — `recovery_required` with its
  failure reason, failed path, rollback error, and recovery manifest path —
  because an incomplete rollback can otherwise leave a worker's own success
  summary as the only outcome a failed call reports while the main workspace
  stays partially modified. The failure names its retained and omitted counts
  and the exact existing follow-up reads, which are two separate calls because
  evidence navigation is mutually exclusive with `offset`/`lines`:
  `SubtasksInspect` with `offset`/`lines` reads older rows of the retained
  activity window (`offset` is an array index into that window, not an activity
  sequence number) and returns the task's full current record, while
  `SubtasksInspect` with `evidence: {index, limit}` and no `offset`/`lines`
  reads its actual tool-call rows. Durable records are never trimmed by a
  failure result. A target no execution owns reports that no scoped snapshot is
  available instead of replaying unrelated groups or silently selecting one.
  This scope applies to the snapshot. A separate conflict prompt can list
  other gates in the session, except for the target-specific handling of
  `SubtasksForceMerge`. Model admission refusals return a diagnostic without
  a snapshot, even when adding to a known execution.
  Read-only evidence-navigation selector failures (a mistyped `entryId`, unknown
  `callId`, malformed or expired `cursor`, or out-of-range `index`) keep their
  concise task-scoped diagnostic with a bounded navigation hint and never other
  executions' state — and `/subtasks` and `/subtasks-view` show all groups and
  active tasks.
- `SubtasksWatch` optionally arms a future checkpoint for an active execution.
  It returns immediately, replaces any prior watch for that execution, and wakes
  once with active-task state, timing, recent activity, executor identity, and
  available controls if work is still active at the deadline. You can also
  [watch new worker events](#live-pattern-watches) with or without a deadline. An earlier
  completion, failure, conflict, or recovery notification cancels the watch.
  Steering never does, even when a steer can't be applied. The watch
  fires at most once, so rearm it whenever another check would be useful.
  Arming watch after watch on a cadence is ordinary supervision of long-running
  work, not something the guidance discourages. Add a `taskId` to
  [watch one task](#watch-one-task) instead of the whole execution.

### Worker-to-parent messages

**Worker messages** (`execution.workerMessages`, default **On**) is a user-only
`/review-settings` → **Subtasks** toggle. It is read for each new launch, including
additions and continuations (`SubtasksAdd` and `SubtasksContinue`); already-running
workers are unaffected. There is no `SubtasksStart` flag.

When enabled, an `execute`, `research`, or `inplace` worker can use the plain
`SubtasksSend({message})` tool. It sends only to that worker's own parent and is
automatically attributed to the sending task. Workers cannot message one another.
Each message may contain up to 8 KiB (8,192 UTF-8 bytes). If it is too long,
the tool asks the worker to shorten it before sending again. The parent receives
separate batches when adding a formatted message would exceed 56 KiB, leaving
room for the header and transport framing.
For example, during 14 running tasks, one worker can report a shared logging
interface change; the parent decides which tasks need a steer.

Findings, questions, and responses are advisory. The parent chooses the affected
tasks and relays instructions through authoritative `SubtasksSteer`. Workers continue
independent work and report unresolved blockers; silence is not approval.
The worker's reviewer can inspect the outgoing message and reported result in
the [tool history](review-workflow.md). The parent's notification is not a
second tool call or proof that the parent read it.

When messaging is enabled, a message wakes a quiet parent. Brief compact batching is
independent of `SubtasksWatch`. `SubtasksInspect` is unchanged, and there is no
worker-message inbox or inbox polling. Each send is one best-effort attempt with
truthful transport status; no retry is made. If a worker or host lacks
support, the task still starts normally and the parent is informed which lack the
capability.

### Watch one task

Name a `taskId` to check on one task without its siblings:

```js
SubtasksWatch({ taskId, after: "15m" })
SubtasksWatch({ taskId, wake_on: { match: "ENOSPC" } })
```

The execution is found from the task handle. If you also supply `executionId`,
the task must belong to that execution. An unknown, mismatched, or inactive task
is refused and arms nothing. With neither handle, the call is refused.

- Only that task's events can match, and the checkpoint reports only that task,
  plus a count of the other active tasks.
- The task's own completion, failure, conflict, or recovery notification cancels
  the watch, and so does interrupting the task. A sibling's does not. Arm a new
  watch after you continue the task.
- Rearming replaces only that task's watch. Watches on other tasks and on the
  whole execution stay armed.

A watch on the whole execution still covers every task in it, so any task's
completion or failure cancels it.

### Live pattern watches

`SubtasksWatch` listens from the moment you arm it. It never searches old
activity or reopens artifacts. Use `SubtasksInspect` for past evidence.

```js
SubtasksWatch({ executionId, wake_on: { match: ["EBUSY", "ENOSPC"] } })
SubtasksWatch({ executionId, after: "15m", wake_on: {
  match: "npm run test:run", sources: ["tool_call"]
} })
```

The first example watches all workers in the execution. The second wakes
when a worker calls the test command or after 15 minutes, whichever comes
first. A message mentioning the command won't trigger it. Supply `after`
(1 second through 7 days), `wake_on.match`, or both. `wake_on.sources`
defaults to all three: `tool_call` (tool name and arguments), `tool_result`
(incoming recorded output, not just the activity preview), and `message`
(worker-authored text). A match identifies the task, source, and pattern
and quotes up to 400 characters of redacted evidence.

Use one pattern or up to 16, each up to 512 characters. As with `ShellStart`,
matching is case-insensitive and uses RE2, falling back to literal substring
matching for unsupported expressions or when RE2 isn't available. Matching
uses redacted fields line by line. Lines longer than 8,192 characters use
overlapping windows (512 characters of overlap); anchors apply to each window,
and a regex spanning windows, fields, lines, or events may not match.

This is an event stream, not a pipe to a command's stdout. Pi RPC reports
`tool_execution_start` and `tool_execution_end`, plus completed assistant
messages. Claude reports assistant text and `tool_use` blocks and returns
`tool_result` blocks in user envelopes. Codex app-server reports item starts
and completions, including aggregated command output and completed agent
messages. A match inside a command's result can only wake you when that
result arrives, not while the command is still producing output. Provider
truncation still applies. Reasoning and transport progress aren't messages.

Each execution has one watch, and so does each task you
[watch on its own](#watch-one-task). A new watch replaces only the one with the
same target, including a pending notification. Pattern wakes are at least 15
seconds apart per target: if you rearm immediately, the first match still wins
but its notification waits out the interval. An actionable lifecycle notification cancels even
a waiting match. Time-only checkpoints keep their usual timing.

### Subtask commands

User analogs are available as `/subtasks` and the `/subtask-*` commands for inspect,
add, steer, interrupt, force-merge, and mark-clean. The commands that accept explicit
handles (inspect, steer, interrupt, and force-merge) also open interactive pickers when
handles are omitted; `/subtask-add` and `/subtask-mark-clean` take no execution handle.

`/subtask-add` also accepts human submission without JSON (#120). Plain text
after the command —
`/subtask-add investigate why the notification appears twice` — immediately
submits exactly one task in a new execution group: the text becomes the task's
instructions (leading and trailing whitespace trimmed by the established command
argument handling; interior whitespace is preserved as written), and everything
else uses the `SubtasksStart` defaults (the `execute` kind, the current session
workspace, and the established model/role routing), with no further input
requested. The title derives from the prompt and the single default acceptance
criterion restates the instructions, so no additional task requirements are
invented.

The whole nonblank argument is the raw prompt text: text beginning with an
existing execution id, JSON-only arguments, arrays, and prose or pasted code
containing JSON are all submitted verbatim as the instructions — never parsed as
submission JSON, never rejected, and never interpreted as task metadata
(`/subtask-add
{"title":"example","instructions":"quoted sample"}` creates one new group whose
task instructions are that literal JSON text with default metadata). The human
command performs no execution-handle detection and has no explicit JSON form;
structured task submission stays on the model-facing `SubtasksStart` and
`SubtasksAdd` APIs, which keep their interfaces and batching unchanged.

With no arguments, `/subtask-add` opens a staged multi-field form: choose
**Create a new execution group** (choosing the `execute`, `research`, or
`inplace` kind and, for in-place, the directory its worker writes in directly —
otherwise an optional target workspace, blank meaning the current session
workspace) or **Add to an existing execution group** (picking a group by its id,
kind, and workspace; the added task inherits that immutable kind and target).
The form collects a required title, instructions, and one or more acceptance
criteria (one per line) plus optional relevant context, validates them, and
stages everything behind an explicit final submission step: the staged
destination, kind, workspace, and task fields are shown for confirmation,
nothing is dispatched until the staged submission is explicitly confirmed, and
cancellation — at any earlier stage or at that final step — creates neither a
task nor a group. For execute groups a workspace is an existing, explicitly
authorized development checkout or Git worktree used as the group's capture and
landing destination; each task still executes in its own managed isolated
worktree. For in-place groups the workspace is the directory the worker writes
in directly. In the interactive Pi TUI the form's text fields open through the
same shared native editor bridge as every other extension-owned field (issue #26):
the host's own main-prompt editor with an editable prefill, native path
completion for relative/`~/...` tokens, and native filesystem suggestions for
first-line leading-`/` tokens (`/`, `/se`, a nested absolute path) — never
slash-command items, so a nonexistent token lists nothing and no command is
offered or executed. On non-interactive hosts the public multi-line editor (with
the legacy single-line input behind it) is used unchanged.

Successful human submissions share the scheduler's bounded, redacted model launch
notice, ordered before dependent outcomes. Immediate submissions redact the original
instructions before deriving the notice's short title; the worker instructions and
existing UI title are unchanged. No full instruction dump is added to launch notices.

## Worker review evidence selection

The **Isolated worktree** and **InPlace** rows under `/review-settings` →
**Reviewers** → **Evidence methods** default to **Tools + workspace changes**;
Enter cycles to **Tools only**. They select review evidence independently of the
worker kind, reviewer set, and automatic-review toggles. They are stored as
`review.evidence.worktreeToolOnly` and `inplaceToolOnly`; the independent
`snapshotFailureFallback` setting defaults On. See
[Configuration](configuration.md#review-evidence-methods).

Workers capture applicable evidence and fallback policy at firing/queue
admission. Each new model `SubtasksStart`/`SubtasksAdd` task or human submission
captures independently; scheduled subtasks capture at actual firing/admission,
not schedule creation. Already queued and running tasks retain that policy
through corrections, retries, and continuations; later Add tasks capture the
then-current live choice. No in-flight task is reconfigured, and evidence policy
does not freeze all routes or reviewer selections.

In tool-only review, supported observed tool edits to `SCRIPT` and their
retained content/results reach the reviewer even while an independent generator
changes `REPORT`. Post-pass `REPORT` additions alone do not retrigger review
without new observed changes. This is not a universal authorship guarantee:
event support and capture limits still apply, and binary executors have no
structured tool events. Missing observations do not block review: show collected
evidence with adapter/capture limits and clearly provenance-labelled
claims/context, never proof of clean work or no effects. Tool-only omits only
filesystem/Git review snapshots subject to outside-writer contamination, not
bounded tool/path/content observations or read-only reviewer inspection.
Snapshot-preferring captured policy retries capture on later
cycles/continuations; fallback is not sticky and warns prominently on every
occurrence. Later capture cannot invent earlier coverage or discard retained
current-work tool evidence. The
[review workflow](review-workflow.md#review-evidence-methods) owns that evidence
contract and the warning-bearing fallback, including allowed first-baseline
fallback for InPlace before work.

Pi, Claude Code and Codex workers use the same [reviewer tool history](review-workflow.md#inspecting-tool-history)
as primary sessions. An earlier failure stays inspectable after a correction,
without sending the whole log to every reviewer. A native child’s observations
are separate from the parent’s assignment and the result returned to it.
For an independently running native child or a buffered start, InPlace cannot
use the file's state at delivery to prove the write changed nothing. A known
write without that proof still requires review after a pass.
Codex workers follow agents launched by the root or by an already attributed
agent. A resumed worker can follow a previously confirmed child when addressed
again in that session. If the worker cannot prove the relationship (for example
after a restart), the reviewer sees a coverage gap, not a guessed attribution.
Collaboration, image and sleep calls do not count as writes or trigger review
on their own. A missing outcome means “not reported”, not success.

Tool-only review never replaces the isolated input capture needed to construct a
worker workspace, nor its verified candidate checkpoint or landing inputs. Even
with fallback On, shared stages needed for checkpoint or landing may remain
blocking; there is no promise that all isolated snapshot failures can fall back.
Missing/corrupt persisted evidence, cancellation, and review execution errors
remain blocking. InPlace writes and side effects still occur immediately:
selecting evidence changes neither post-hoc review nor the absence of rollback.

## In-place subtask kind

The `inplace` kind (#220) is a third, explicitly selected worker kind alongside
`execute` and `research`. It exists for work that genuinely must happen in one
specific existing directory — the primary workspace, a checkout prepared for a
ticket, or an empty folder. Git is never required: the selected workspace may be
non-Git, and the worker may create a repository there when the task genuinely
calls for one.

Launch paths and semantics:

- Selectable wherever `kind` is: the model-facing `SubtasksStart`/`SubtasksAdd`
  schema, the `/subtask-add` staged form, and scheduled task entries (which pass
  their kind through the same start path, including their worker pin and review
  override). An in-place group's selected workspace is the directory its workers
  run and write in directly, resolved once at start exactly like an execute
  group's target. This root selects the executor cwd and workspace-snapshot
  scope; it is not a filesystem boundary, and tools may still act on paths
  outside it.
- The executor runs with the same authorized file/CLI/API capabilities an
  execute worker receives, except that it cannot launch subtasks: every
  `Subtasks*`-prefixed tool is removed from its durable tool catalog. In-place
  workers draw from the write-capable executor pool (the `execute` priority
  route and per-entry worker pins); no separate route is configured for them.
  When the selected workspace contains the system temp directory, the group's
  artifact root is created at the nearest writable directory outside the
  workspace instead (recorded as the group's storage base and validated by the
  guarded cleanup) so task artifacts never live inside the selected directory; a
  workspace that contains every candidate location is refused at launch.
- There is no wave capture, no managed worker worktree, no candidate commit, no
  integration, and no landing. Writes and external side effects happen where the
  worker performs them and are never gated, rolled back, or landed by this
  extension.
- In-place tasks have no mergeable checkpoint, so `SubtasksForceMerge`,
  `SubtasksMarkClean`, and interrupt-with-merge are refused for them; ordinary
  `SubtasksContinue` resumes a stopped task in the same workspace (with an
  explicit disclosure that prior writes were not verified or rolled back), and
  the controller re-queued auto-resume after an application restart works the
  same way.
- In-place executors use the configured `execute` route's existing retry and
  pool failover policy. After same-adapter recovery is exhausted, a replacement
  may take over only after every child started during that assignment has
  reported exit and every tracked process group is confirmed absent where
  supported. It continues in the same selected workspace against the original
  launch baseline; no new baseline or wave capture, workspace reset, checkpoint,
  rollback, or landing occurs. The replacement starts a fresh session and is
  told that prior direct writes and external effects may already have happened,
  so it must inspect current state rather than assume the previous attempt left
  nothing.

Attribution and review:

- In default snapshot mode, at dispatch the task records a bounded content
  snapshot of the selected workspace plus the observed Git HEAD when the root is
  inside a repository (and nothing when it is not), and persists that launch
  baseline durably (write-once) in the task's artifact directory before any
  executor runs. Every continuation restores and verifies that same basis — a
  persisted basis that is missing after prior execution, malformed, fails its
  integrity check, or is rooted elsewhere fails closed instead of silently
  re-baselining, so writes made before a pause stay inside the original
  attribution window. This detects integrity mismatches; it is not a guarantee
  against a writer who can rewrite both the artifact and its integrity metadata.
- When a terminal result was never stored (for example because its publication failed
  after the executor ran), an explicit continuation still recovers from the durable
  operation record: the retained executor session when it is compatible with the
  current assignment, and the next monotonic turn number — always against the original
  baseline. A missing or incompatible session falls back to a disclosed fresh session
  in the same workspace; a failed critical operation still refuses continuation.
- The missing-baseline refusal holds even when no stored result exists: after
  any recorded prior execution, a missing persisted evidence basis fails closed
  instead of re-capturing over an already-modified workspace. A genuinely first
  dispatch captures the selected basis. With fallback explicitly enabled,
  failure of that first review-baseline snapshot before work may establish a
  durable, disclosed tool-only basis instead; it never invents a snapshot or
  repairs lost evidence.
- In snapshot mode, a task's own reviewer reviews the content-anchored recorded
  delta of that workspace since launch — the same workspace-snapshot review
  scope direct orchestrator work would receive in that workspace — and follows
  the ordinary correction loop (`needs_changes` resumes the same worker there).
  Identity binds status, path, and CONTENT (file hashes and snapshot-entry
  metadata): a turn that rewrites the content of an already-changed path is
  always observable, no-progress detection cannot be fooled by a same-path
  content rewrite. A passing verdict is bound to the reviewed content plus the
  bounded write-observation revision; a pass confirmation re-enters review
  only for new originating-task captured reviewable activity as described
  below. For no-progress detection, a new observed write also
  distinguishes correction cycles when the workspace delta is unchanged; it is
  evidence of an observed path, not proof of a particular external content
  change. The observation revision detects new evidence, not a verified file
  diff. Each durable cycle record carries the reviewed workspace identity's hash
  instead of a fabricated commit identity. Cycle numbering is allocated from the
  task's durable review artifacts (records and unpublished markers), so a
  paused-then-continued task never recycles a settled cycle number, and
  publication of a genuinely new cycle never silently accepts an existing
  record: a numbered collision fails the task closed as a review error.
- Initial/new-window automatic InPlace reviews and `needs_changes` corrections
  retain the
  [automatic review trigger](review-workflow.md#automatic-review-trigger): when
  every turn since the preceding review ran on a structured tool-event stream,
  they also need new qualifying tool activity. Filesystem changes alone settle
  unreviewed before any review or unresolved after `needs_changes`. Turns
  without structured events keep the existing eligibility and correction caps,
  and an unknown retained review boundary never settles as clean or accepted.
- Within the same passing-review confirmation/follow-up loop, **every InPlace
  adapter** follows the same
  [post-pass rule as Primary](review-workflow.md#passing-review-confirmations-and-follow-ups):
  a tool call alone paired with sibling, process or other workspace drift is
  not enough. A recognized write with an indeterminate outcome remains
  eligible, but missing evidence alone does not qualify. In-workspace writes
  shown by their own operation boundaries to have changed nothing do not
  retrigger review. Workspace-only or
  `.pi-review-gate/checkpoints/`-only churn retains the identifiable earlier
  pass with an explicit attribution warning: **the pass covers previously
  reviewed evidence only; later unattributed changes are not approved, and the
  current workspace is not certified**. A genuine new captured own reviewable
  edit or relevant new observed outside-root mutation candidate still re-enters
  review; the latter needs no proof of an external file diff. Missing,
  unsupported, or incomplete capture remains best effort with disclosed limits,
  not proof of no activity, a snapshot-only fallback trigger, or a new blocker.
  Existing capture/integrity failures remain blocking under their ordinary
  rules.
- The final pass-response turn is the expected success path. When it made no
  tool calls, or only calls with no recognized write, on a structured stream,
  and the snapshot records no workspace change after the passing cycle, the
  disposition reads as a normal pass (`passed; final response turn made no tool
  calls`, or one reporting no observed write) with an informational
  evidence-method note: tool capture is best effort and is not a whole-root
  snapshot certification. Under the configured Tools only method there is no
  workspace delta to check, so the same pass adds `(Tools only: workspace
  changes are not captured, so this does not certify the workspace)`.
  Recorded unreviewed changes, the snapshot-failure fallback, other
  non-qualifying calls, and unavailable, incomplete, or truncated capture keep
  the attribution warning above. Only the wording differs; status selection is
  unchanged.
- User-selected `run-as-binary` InPlace executors still forward no structured
  tool calls (none are inferred). After a pass, the final pass-response turn
  still runs and its result is returned to the orchestrator as final
  **unreviewed** evidence, but its filesystem changes do not start another
  review. The pass covers only the delta it reviewed, not the latest workspace
  state. Newer steering or continuation instructions are new work.
  Initial/correction eligibility, manual review, and isolated `execute` review
  and landing are unchanged.
- The recorded delta is a change-since-launch record, not proof of authorship:
  changes by concurrent writers appear indistinguishably from the worker's own.
  Reviewers are instructed not to credit unattributable changes to the worker,
  not to present unrelated concurrent changes as reviewed worker output, and to
  disclose uncertain attribution explicitly. Snapshot-policy omissions (ignored
  directories, oversized files) are disclosed the same way.
- The selected root bounds only the workspace snapshot, not tool reach.
  Structured Pi RPC, Claude Agent SDK, and Codex app-server tool events are
  forwarded as bounded evidence. When those events identify an absolute mutation
  path outside the selected root, that path is shown separately as an external
  side-effect candidate and reaches the task's reviewer even when the
  selected-root delta is empty. Its pre-state is explicitly unverified because
  parent-side event delivery may race the mutation; a bounded after-turn
  observation is not a diff and does not prove which writer caused the state.
  The observation revision is persisted with the evidence across continuations.
  The run-as-binary adapter does not expose structured tool events, and all
  adapters may omit actions: missing events never establish that no external
  effect occurred. Tool observations and candidate paths are bounded and
  persisted with the task evidence for continuations. Discard-output writes to
  `/dev/null` are excluded from path candidates; the original command remains in
  tool history. Destructive operations on that path remain evidence candidates.
- In snapshot mode, `no_changes` means only that the bounded selected-root
  snapshot contains no recorded workspace delta since launch. In tool-only mode,
  absence of observed changes is not proof of an unchanged filesystem. Neither
  means that no external side effect occurred. Detailed evidence retains the
  selected basis, snapshot exclusions where applicable, and tool-observation
  limits.
- A review verdict is explicitly post-hoc: a passing verdict applies to the
  selected evidence basis (the recorded workspace delta in snapshot mode,
  retained observed-tool evidence in tool-only mode); it
  never represents a pre-write gate, a rollback, or an undo of network, API,
  process, or out-of-workspace side effects, and settled in-place tasks never
  claim their writes were undone. In snapshot mode, routine completion messages
  report status, review outcome, and named workspace changes since launch. A
  separate **Additional observed paths outside workspace** list supplements that
  snapshot evidence. Detailed attribution and observation limits remain in the
  review context and evidence rather than repeated in routine notices.
- When existing policy invokes review, completed worker summaries—including the
  initial turn—reach the reviewer through the normal bounded, redacted evidence
  and request channels. The summaries are persisted with task evidence for
  retries and restored context; a summary-only deliverable needs no extra report
  file. Summary capture alone does not introduce an observed change or change
  retry limits; review eligibility follows the selected evidence method.
- Durable per-cycle reviewer records are written under the task's artifact
  directory as `reviews/inplace/cycle-NNNN.json` in an in-place record shape
  that carries the attribution basis instead of a fabricated commit identity.
  Subtask evidence indexes these records; a failing publication still leaves the
  bounded unpublished marker instead of silently presenting an older readable
  cycle as current.
- Settled in-place tasks end `reported` (like research groups). In snapshot mode
  they include the review outcome, workspace path, and a bounded named list of
  changed-since-launch paths in the summary. A failed, timed-out, or interrupted
  lifecycle also re-checks the recorded workspace delta at settlement — writes
  the worker already performed are reflected in the durable result, durable
  summaries, and notices instead of a false no-changes claim; if the delta
  cannot be inspected, result and notices report it as unknown
  (`attributionError`) rather than zero. With subtask review disabled they
  settle as completed-unreviewed in place — no verdict is fabricated, and
  nothing is attributed beyond the recorded delta.

## Pi worker settlement and browser ownership

Pi workers keep one live browser across their completed turns, including resumed
turns while background work remains active. The extension publishes a version-2
authenticated **model-settlement receipt**, not a browser-quiescence receipt. It
binds the child PID, child/session identity, and monotonic settlement
generation; signatures and one-shot consumption prevent stale or forged
completion. Legacy zero-browser-resource receipts and bootstrap names are not
compatible. A low-level RPC `agent_end` may precede retries or queued work;
process exit alone is also insufficient. The adapter requires a receipt for the
current final settlement, an idle Pi session, and verified background readiness
before it can return completion. On a Windows `.cmd`-rooted launch, the
first receipt's descendant-proof refusal keeps its original wording and appends
one fixed sanitized stage code naming the bounded lineage stage that refused —
no query output, path, or PID is included
([launcher internals](development.md#launcher-behavior)).

Terminal worker shutdown closes the browser, and the parent adapter awaits
process exit before returning completion for capture/review. After closing
stdin, it allows a separate 15-second terminal cleanup deadline (covering the
browser's 5-second close phase, 5-second late-containment drain, and exit
overhead), independent of the model execution deadline. Exceeding that deadline
fails completion and escalates process termination. Task interruption through
`SubtasksInterrupt` is terminal rather than a claim that a settled turn has no
live browser. Native turn interruption through `SubtasksSteer` with
`interrupt: true` keeps the task and browser alive. Executor extension reload or
session replacement is unsupported: shutdown retires the receipt identity, and
the erased bootstrap is not reconstructed from environment, session history, or
old receipts. The replacement runtime blocks tools and cannot acknowledge
completion; restart that worker with a fresh parent-issued identity. Normal
top-level Pi reload remains supported and closes its old browser before creating
a new runtime.

## Worker resources, routes, and concurrency

Fresh tasks scan their `execution.routes.execute` or `execution.routes.research`
ordering and use the first referenced resource with remaining shared capacity.
The two priorities are independent ordered subsets: either route can exclude a
resource, and per-route reasoning lets the same local model use different effort
without creating a second capacity bucket. A missing or empty route means no
models for that role — the catalog never supplies a default order, so a resource
that is not listed in a role's route is not used by that role. `SubtasksStart` and
`SubtasksAdd` refuse new tasks for a role that has no models. `SubtasksAdd` always
uses the current route, not the one in effect when the group started.

`execution.workerResources` is an object keyed by stable resource ID; each value
holds the selection and the shared `maxConcurrent` capacity. `externalAgents` is
likewise an object keyed by agent ID. Ordered behavior lives only in the route
arrays, which are lists of `{ resourceId, thinkingLevel? }` references. Only the
keyed object form of both catalogs is accepted: the former legacy array forms
are no longer imported or converted
([#116](https://github.com/rfairburn/pi-review-gate/issues/116)). Strict
validation rejects them, and startup recovery reports them and continues without
converting or rewriting the stored file. To migrate a legacy array config, back
it up, load it with the published conversion-capable prerelease
[b164](https://github.com/rfairburn/pi-review-gate/releases/tag/b164),
explicitly save once through `/review-settings` there, and then upgrade; see
[Removed legacy array catalogs](configuration.md#removed-legacy-array-catalogs)
for the full steps. In `/review-settings` the worker-resource catalog displays
alphabetically and edits by key with no reorder controls; ordering is set only
in the two priority routes. Edit Claude/Codex external agent definitions
separately under **External workers**; renaming an agent updates resource
selections while retaining resource IDs and route order. Supported editors use
human-readable Model/Reasoning choices and timeouts, with automatic
`claude`/`codex` commands and fixed native protocols, not executable,
argument-list, or protocol-override menus, and no environment key/value editing
or counts. Manual JSON `env` configuration remains fully supported and is
preserved by Apply, rename, and other edits while the roles remain enabled. Only
Create/Apply normalizes that definition: legacy effort migrates; other
arguments, custom executable paths, and native protocol overrides are removed
with scoped warnings. Untouched legacy JSON remains compatible. Model-specific
effort and every enabled role's inheritance must be valid before Apply;
incompatible choices require explicit resolution, never fallback. CLI default
delegates to CLI settings, not off, and an explicit role default suppresses
inherited Shared effort. Custom/pinned model values can be kept. Max is not
Extra High (`xhigh`); Codex Ultra means automatic task delegation and is only
offered where supported. Catalogs are release-maintained, not live discovery or
a guarantee of installed CLI/account access; no provider is started by the menu.

Every supported editor offers **Delete** directly beside **Apply**/**Cancel**,
using the original identity despite unapplied local edits; newly staged
definitions are also deletable. Unsupported types offer only
**Delete**/**Back**. The staged cascade removes affected resources/routes and
primary/subtask/scheduled reviewer references; invalidated schedules are
disabled, with only invalid pins or emptied reviewer overrides reset to
inheritance. Notices explain cleanup and defaults used on later re-enable. Root
**Save changes** (or Ctrl+S) persists the whole draft, **Cancel** discards it,
and root Escape applies it to the running session only. Missing native CLIs on
`PATH` warn without blocking Save, even for selected workers; runtime failures
remain errors. See
[External worker management](configuration.md#manage-existing-external-workers)
and [Native reasoning effort](configuration.md#native-reasoning-effort). An
explicit **Add Resource** that newly enrolls a worker in a supported role's
priority route places that entry in slot 1, with the model's default reasoning.
Adding C to `[A, B]` gives `[C, A, B]`; adding D afterward gives `[D, C, A, B]`.
Execution and Research routes are independent. Existing entries retain their
relative order and model/reasoning pairing; reconciliation neither duplicates
nor promotes them. Eligibility, membership checks, stable resource IDs,
duplicate guards, and manual route ordering are unchanged. Add-time enrollment
and the existing changed-final-model reconciliation still happen at their
current points: if a resource added during the visit changes model before
leaving the pool editor, enrollment and reasoning are re-derived from the final
selection — enrolling it in any supported route it is not yet listed in. An
explicit exclusion made through a priority route sticks: a resource that exists
when the pool editor opens is never enrolled into a route it was excluded from
just because its model changed later, and ordinary edits to existing resources
do not reorder routes or auto-enroll them. Opening or saving settings never
enrolls preexisting resources into missing or empty priorities and does not
reorder routes. Slot 1 is a priority preference only; existing capacity limits,
scheduler selection, and failover continue to determine which worker runs.
Settings apply/save/cancel behavior is unchanged.

For Pi-scoped selections, when `/review-settings` switches a resource to a
different model, the previous model's reasoning is discarded for that resource's
retained route entries — the model and its reasoning go hand in hand, even when
the new model supports the prior level — and each entry takes the new model's
own configured or pinned reasoning, otherwise that model's supported default
(the single valid level for single-level models and `off` for models without
configurable reasoning). Switching to an external agent drops the Pi reasoning
override because the agent owns its configuration, and other resources' route
overrides are untouched, so a model switch never leaves an unsupported or stale
level behind and needs no second manual configuration step.

`config.execution.maxWorkers` controls concurrent workers (1–128, default 4);
there is no parallelism toggle or per-tool override. It is one session-wide
worker budget shared by every group, and each `workerResources` entry's
`maxConcurrent` (1–128) is that resource's own shared capacity across groups.
Task count is independent, and excess tasks queue. Three limits are separate:
how many task definitions a single `SubtasksStart` or `SubtasksAdd` call may
submit (1–128, a submission batch), how many workers actually run at once
(bounded by `maxWorkers` and the selected resource's remaining capacity), and
how many tasks one execution may admit while they have not yet settled (128).
Sequential top-offs after earlier tasks settle remain unbounded, so several
submission batches can exceed that unsettled admission cap over the life of an
execution even though at most 128 tasks are unsettled at once. `maxWorkers`
bounds delegated workers only; reviewer concurrency is unchanged and is not
drawn from that pool. The sum of resource capacities may exceed `maxWorkers`; it
describes available fallback capacity, not the number of workers that must run.
Thus a one-slot local primary cannot run one execution and one research worker
at the same time, while lower-priority cloud entries can absorb overflow.

Worker routes and reviewers are independent:

| Reviewers | Execution route | Behavior |
| --- | --- | --- |
| selected | non-empty | delegated execution with the full review/correction loop |
| none | non-empty | delegated execution returns `completed_unreviewed` |
| selected | empty | automatic parent review only |
| none | empty | settings remain available; both behaviors are off |

### Choosing a task's model

By default each task follows its role's priority order, as described above. The
user can also let a call choose a model for individual tasks by turning on
**Subtask model selection** in `/review-settings` → **Subtasks**
(`execution.subtaskModelSelection`, **Off** by default). It works the same way
in native Pi, Claude Code, and Codex.

`SubtasksModels` and the optional `model` field of a `SubtasksStart` or
`SubtasksAdd` task are always present, whatever the setting. Each call checks
the setting, so a change applies to the next call, including in a conversation
that is already open. While it is off, `SubtasksModels` says so and a call that
names a model is refused; calls without `model` are unaffected.

`SubtasksModels` takes no arguments. For each role it lists the names `model`
accepts, in priority order, with each one's `maxConcurrent` and running count,
plus the session's `maxWorkers`. In-place tasks use the execution list. A name is
the Pi model (`provider/model`) or the external worker's ID, and must match
exactly. Only models in the role's current priority list can be chosen. The
counts are a snapshot and reserve nothing.

Choosing a model and queueing are mutually exclusive:

- A task with `model` starts on that model now. If it cannot, the whole call is
  refused, and no task in it is started or queued.
- The call is refused when a name is not in the role's list, when the model is at
  its `maxConcurrent`, or when `maxWorkers` leaves no room. The refusal says which
  and lists the current choices. Another model is never substituted.
- A task without `model` follows the priority order and queues when full. One
  call can mix both kinds of task.

`model` decides where a task starts, not where it must stay. A task remains on
its worker unless one of these moves it, exactly as for any other task:

- **The worker fails.** After its retries, the task can fail over to a
  lower-priority model in the role's list.
- **The worker is removed from the priority list.** A running task stays on it.
  If it then fails over, or is next continued, it uses the highest-priority
  model with room.

A continued task whose worker is busy waits for that worker; start-now-or-refuse
applies only to new tasks. Results keep the model the task asked for and, if it
moved, name both, for example `requested vendor/opus, now running on
vendor/qwen`.

This behavior after a task starts is a first version. It may change if it proves
to be a problem in practice.

## Task construction and parallelism

The orchestrator role favors beneficial parallelism and bounded, coherent
subtasks without making worker utilization a goal or assuming which model will
be assigned to a task. The shipped skills carry the role detail: the
orchestrator skill (`skills/pi-review-gate-orchestrator/SKILL.md`) holds the
full orchestration policy, the execution skill
(`skills/pi-review-gate-execution/SKILL.md`) explains the
primary-execution/delegated-executor boundary and the worker workspace contract,
and the research skill (`skills/pi-review-gate-research/SKILL.md`) explains the
enforced read-only boundary; this page summarizes the decision points that apply
to every execution or research group.

**Deciding on parallelism.** At the start of substantive work, identify actual
dependencies and independent ready work. While work runs or a dependency clears,
ask whether another already-authorized task with a concrete useful output and
known consumer can proceed independently. Parallelize when the expected time or
primary-context benefit outweighs dispatch, review, and integration costs;
independent evidence gathering is useful when it answers a concrete unresolved
question, and duplicating an active investigation or reviewing a tree that will
be replaced is not. Available capacity is an
opportunity, not a utilization target: there is no minimum task count, required
research companion, or obligation to manufacture work to avoid idleness, and
waiting or serial execution is correct when no useful independent work is ready.
Prefer non-overlapping ownership, but justified controlled overlap with distinct
responsibilities and an explicit integration order is acceptable; ordinary
conflicts are an integration responsibility — resolve both accepted intents and
validate the combined result rather than force-merging blindly.

**Bounded task construction.** Default to
one concrete, coherent outcome per subtask with explicit boundaries, necessary
context, invariants, and observable acceptance criteria. Minimize simultaneous
unresolved decisions without assuming advance knowledge of worker model
assignment; a smaller-model success should follow from good task construction,
not from model selection or routing changes. Resolve architectural uncertainty
before dispatching implementation slices that depend on it, keep each change
with the focused tests and documentation necessary to establish its coherent
outcome, keep genuinely dependent source-writing slices sequential, and
parallelize independent slices only when their shared contracts are settled. Do
not fragment tightly coupled work merely to create more tasks.

**Reassessment from observation.** Use observed progress, expanding scope, and
repeated review cycles to decide whether to inspect, clarify, or split remaining
work. Prolonged work without a verifiable result is a reason to reassess — not
an automatic cancellation or a rigid elapsed-time or task-size limit — and
rescoping preserves completed work and accepted invariants.

**Foreground responsiveness and monitoring.** Keep the foreground available for
interaction and useful work. Prefer a background shell/task with its completion
signal, a `SubtasksWatch` checkpoint, callbacks, or proactive
completion/failure/conflict notifications over a foreground `sleep 300` or
another long blocking loop that stops interaction and other useful work. There
is no need to poll when those notifications provide the signal — that is effort
saved, not a limit on supervision: periodic `SubtasksInspect` checks, background
monitors, and rearmed watch checkpoints are ordinary supervision, and a
check-in alone is never a reason to correct or steer a worker. Steering follows
what you observe, not the fact that you looked. Responsibility for completion,
failures, validation, review, and CI remains unchanged.

**Representative scenarios.** The deterministic checks in this repository
validate that the policy is present on the shipped surfaces and that the
applicable mechanics (independent capture and landing, top-off, one-shot watch)
behave as described; they
do not prove a model consistently chooses beneficial parallelism. Representative
evaluations of the intended behavior:

1. *Positive:* independent accepted implementation or concrete research launched
   concurrently when worthwhile.
2. *Positive:* dependent edits kept sequential while useful independent work proceeds.
3. *Positive:* continuation onto the next ready accepted item after an
   intermediate landing, without expanding accepted scope or inventing
   follow-ups.
4. *Negative:*
   declining slot-filling, redundant research, speculative artifacts, and
   premature review of changing work.
5. *Positive:* a broad assignment decomposed into coherent outcomes after shared
   contracts are established, without relying on worker model identity.
6. *Positive:* keeping a tightly coupled small change and its tests in one task
   rather than over-fragmenting it.
7. *Positive:* justified controlled overlap with an integration order, resolved
   so both accepted intents survive and the combined result is validated.
8. *Positive:* reassessment based on observed lack of progress or review churn,
   without a foreground blocking loop occupying the interactive turn or automatic
   time-limit cancellation.
9. *Positive:* legitimate waiting when nothing useful is ready or user authority
   or answers are required.
10. *Positive:* a background shell/task with its completion signal, callback, or
    `SubtasksWatch` checkpoint instead of a foreground `sleep 300` or another
    long blocking loop.
11. *Positive:* a status check, background monitor, or rearmed watch checkpoint
    on a cadence that informs a decision, with no correction or steering solely
    for checking in.
12. *Negative:* a foreground sleep or long blocking loop that stops interaction
    and other useful work when background work plus a completion signal would
    meet the need.

### Harness worker contract

Each subtask kind (`execute`, `research`, `inplace`) has one harness-owned
contract covering verification, the required final-report sections,
side-effect disclosure (`inplace`), how task-text output instructions relate to
the contract, and correction rules. Task-text output
instructions govern the result the worker leads with; the contract's report
sections and read-only verification still apply after it. The worker prompt and
the reviewer request are both generated from that contract, so the reviewer
judges against exactly what the worker was told (research tasks are not
reviewed). Contract-required behavior is never a finding by itself, and the
contract never turns worker claims into evidence. A report-only finding is met
by a corrected report; completed work is re-run only when a finding names an
outcome the evidence does not establish. See the
[Reviewer direction policy](review-workflow.md#reviewer-direction-policy).

## Capture and ignore policy

Each dispatched task captures the source workspace independently. Non-ignored
untracked files are included. Git-ignored files are excluded from capture and
landing. This means dependencies installed in `node_modules`, secrets in `.env`,
and other ignored paths are not captured or landed. If your task depends on
files that are git-ignored, the worker will not see them. Files known to Git
through `HEAD` or the index are always captured regardless of repository size.
On Windows, private Git capture ignores unreliable worktree-only executable-bit
differences while retaining staged index modes and current worktree content; its
root identity uses an opened directory's volume ID when path stat omits it, and
landing and recovery verify that same identity. Windows root path and both
opened-handle stats use exact integers, including NTFS inode/volume values above
JavaScript's safe-number range. Capture JSON and version-1 authenticated
recovery manifests retain safe positive components as numbers; larger unsigned
64-bit components use canonical decimal strings (no leading zeros). Adjacent
large inode values remain distinct; malformed or unsafe numeric identities fail
closed rather than being rounded or guessed. Existing safe numeric records and
their HMAC encoding remain compatible, but older builds cannot consume new
exact-large records: use a build supporting this encoding for their
reload/recovery. POSIX safe-number root identity and worktree mode handling are
unchanged. Landing stages temporary files beside their destination on the same
volume; recovery validates those native paths before acting.

For a non-Git workspace, source inventory uses
`git ls-files --others --exclude-standard -z` with a temporary Git directory and
the selected workspace as its worktree. The command retains a 64 MiB
output-buffer limit and a 15-second timeout, separate from the file-content
snapshot budget. An output buffer overflow fails capture before worker startup;
its diagnostic identifies the command, selected workspace (with
control characters visibly escaped), limit, and original overflow code. It
identifies stdout or stderr only when the original failure names that stream,
without including inventory output, file contents, or the original stack. Choose
a narrower workspace—the intended project directory—and retry. Capture does not
truncate a successful inventory, skip eligible files, or increase these limits;
the temporary inventory repository is cleaned up on success and failure. Other
command failures and cancellation retain their existing handling.

During task capture, `maxSnapshotBytes` limits only the cumulative size of
non-ignored untracked files (50 MiB by default). This private task capture,
candidate review, and landing path remains separate from the parent review
checkpoint. Parent review uses a single durable Git or non-Git checkpoint and
compares its frozen after-state against distinct window and exchange baselines
(see [Review windows and
evidence](review-workflow.md#review-windows-and-evidence)). When the parent Pi
session runs below a Git repository's top level, its parent checkpoint still
covers the whole repository. Starting a same-workspace execute subtask verifies
that top-level checkpoint before private capture; this does not change the
session or worker cwd, or the delegated capture and landing target.

A same-workspace execute subtask can also start after the checkpoint *format*
changes under an already-open review window: a raw (non-Git) window armed in an
empty workspace that was then cloned into, or a Git window whose own `.git` left
the workspace root. The task still captures the live workspace at dispatch and
receives the files as they exist then — never bytes or Git mode from the older
parent checkpoint — and its own review and landing behavior is unchanged. That
checkpoint stays parent provenance and is left untouched, and it is never
counted as reviewed: with Git lost, its before-state is unavailable at that root;
with Git gained, the raw checkpoint remains usable for ordinary primary
comparison. What changes is only that such a before-state cannot authorize
selective parent advancement, so the fresh task is not eligible for it and its
landed diff stays in the parent's review window. Only a positively proven
same-root transition does this; corrupt, foreign, damaged, or unverified owners
still fail admission before capture, each distinct owner is checked on its own
terms, and continuation, force-merge, landing-boundary, and primary-settlement
behavior is unchanged.

Admission checks that the owners' proofs agree on the workspace directory and
rechecks the Git metadata bound by a raw-to-Git proof after final discovery.
The Git-loss proof establishes absence, not the integrity of the absent
checkpoint. These checks bound admission; they do not lock the workspace for
the later capture.

When capture rejects one source entry before any worker starts — a non-ignored
untracked file that pushes the total over `maxSnapshotBytes`, an unsupported
entry type, or a symlink with an absolute or escaping target — the task fails
with a typed capture rejection whose summary begins
"Capture rejected before worker started" and names the triggering path and
actual capture root. This failed task outcome arrives asynchronously after
`SubtasksStart` admission, not as a crash or a generic controller failure. Its
recovery diagnostic offers exactly two explicit choices, each naming that path:
start a new task whose workspace has an actual capture root that excludes the
path, or explicitly start an `inplace` task in the same workspace, reviewed
under the existing InPlace evidence setting. A Git workspace is captured from
its repository top level, so a subdirectory of the same repository still
captures the path. Nothing is launched, converted, or retried automatically, and
no resume or interrupt advice is given for the worker that never started. Other
capture failures and cancellation keep their existing handling.

## Landing and source preservation

**Independent landing**: As soon as one task is accepted, it acquires the short
source-mutation lease, replans against current main (the group's selected
workspace, or the parent session's working directory when no `workspace` was
supplied), and attempts to land. It does not wait for, integrate with, or roll
back a sibling. A completed landing immediately frees capacity, and
`SubtasksAdd` can top the execution group back up. The landed changes remain
uncommitted; source HEAD, index, staging state, and stash are preserved.

If a record cannot be saved after a successful landing, the task still reports
`landed` with a warning. The parent checkpoint update still runs. The saved
record may be stale; inspect the workspace rather than repeating the landing.
Cancelling a continued task during an integration or landing retry delay stops
the wait without another attempt and keeps the accepted candidate recoverable.

**Automatic review layers**: the review around landing is configured per layer
in `/review-settings` (see
[Review layers](configuration.md#review-layers-and-the-legacy-activereviewers-import)).
`review.subtaskEnabled` controls the private pre-landing subtask review. At the
landing boundary, an independently reviewed landing advances parent checkpoint
bookkeeping only for its eligible repository-relative landed paths; edits made
by the parent, including siblings above a nested session cwd, remain reviewable
against their window baseline. With `review.reviewLandedChanges` on, a landing
into the parent session's own workspace that did **not** already complete a
successful subtask review keeps its diff in the parent's review window as
ordinary evidence instead of being checkpointed out, reviewed at the primary
model's normal idle settlement. These rules are the same for a Pi parent and a
hosted Claude Code or Codex row with automatic primary review on. A landing that already completed a successful
subtask review keeps the existing checkpoint/bypass handling. Landings into a
foreign workspace target never enter the parent review window.

**Bounded correction outcomes** (#538): an isolated `execute` task names the
guard that actually ended its correction loop. Only exhaustion of the configured
numeric correction budget (`maxCorrectionCycles`) reports `correction_cap`. A
no-progress pause reports `no_progress` instead of implying that the configured
attempts were used up, and `no_changes` continues to mean only that no file
delta was produced against the captured base — it is not evidence that no useful
correction happened. A revised report, a meaningful checks-only result, or a
refreshed external deliverable can therefore reach the configured reviewer with
an unchanged candidate tree: review assesses the retained evidence, not a file
diff alone. Blocking, no-progress, and exhausted results do not approve or
authorize landing, and no report or claim self-approves. The no-progress guard
still stops a stalled loop; review, candidate-verification, writer-ownership,
and landing gates remain unchanged. Assistant text that merely resembles a tool
call is not executed. Initial review eligibility, summary-only pass
acknowledgement, InPlace behavior, retry and model policy, and explicit in-place
continuation are unchanged.

**Source preservation**: Landing never changes source HEAD, index, staging
state, or stash. Final filesystem mutations are serialized and
rollback-protected. Absolute source-workspace paths in task and correction text
are remapped to the worker worktree, and executor `PWD` is set to its actual
isolated cwd. Clean worktrees are removed after completion; dirty or conflicted
worktrees are preserved for diagnosis. This is worktree and instruction
isolation, not an OS sandbox — see
[Security model](security-model.md#isolation-limits).

Ordinary landing and force merge distinguish Git's checkout line-ending
conversion from edits to the file. Landed text and materialized conflict
markers follow the target path's Git line-ending settings, including explicit
`eol` attributes. Binary and `-text` paths are not converted. This does not
change when a genuine edit requires manual resolution.

When the same landing also changes `.gitattributes` or the file named by
`core.attributesFile`, the worktree gets the bytes Git would write under the
installed rule, and the stored blob is not rewritten. While a
rule file's own final content stays undecided — it conflicts, for instance —
the files it governs keep their stored bytes verbatim.

**Worker workspace contract**: Each managed worktree is a detached-HEAD worktree
at a synthetic captured base commit whose tree already includes the target
workspace's uncommitted content. The named issue branch
belongs to the target capture/landing checkout: prepare it there, pass that
checkout as the execution group's `workspace`, and reference the branch in
worker task text as context only — never as a checkout or commit instruction,
and never by handing workers the repository's own branch and commit conventions
as working instructions. Workers must not check out, create, switch, or delete
branches in their managed worktrees or alter Git worktree ownership metadata;
the harness owns capture, checkpointing, and landing, and worker prompts carry
this contract authoritatively. Checking out a branch whose commit differs from
the current one inside a managed worktree resets its tree to that branch's
committed state and can drop captured content that tree lacks, while conflicting
local edits make the checkout refuse rather than discarding them (same-commit
branch creation changes only HEAD attachment); checkpoint validation fails
closed on such a worktree. An explicit in-place continuation (see
[Steering, continuation, and failure handling](#steering-continuation-and-failure-handling))
reuses exactly the task's retained managed worktree while it still satisfies
that contract, and refuses one that no longer does — a missing, moved, or
symlinked folder, an attached HEAD, or a worktree that does not belong to the
wave's private repository — and it never recreates, copies, resets, checks out,
or cleans the folder. Recovery steps for an already damaged worktree live in the
shipped orchestrator skill's recovery runbook
(`skills/pi-review-gate-orchestrator/references/recovery.md`).

## Conflicts and gates

A clean accepted task lands immediately. On a three-way conflict, clean paths
are applied and ordinary diff3 markers are materialized for the conflicting text
paths in the target workspace. A durable critical gate then blocks every later
landing into that target, identifies the owning task and paths in
`SubtasksInspect`, and injects a priority instruction on every matching
orchestrator turn. When separate groups target different repositories, each
target keeps its own independent gate: concurrent conflicts retain their own
block, inspection entry, and cleanup, and resolving one target never releases
another target's block. Resolve and verify all files before calling
`SubtasksMarkClean`. It checks all outstanding gates before clearing any:
it scans ordinary conflict paths for markers and checks for saved worker
copies alongside preserved conflicts. It does not scan preserved paths for
markers. Your call attests to their resolution, including recorded deletions.
These checks cannot prove resolution: a failed file read counts as empty
and a failed lookup of a saved copy counts as absent. Successful clearance
marks the task landed and wakes queued landings. It does not certify the
resolution as independently reviewed or guarantee a primary review.
With landed-change review enabled, clearance skips the parent checkpoint
step. Otherwise, that step cannot advance a filesystem baseline for a
manually resolved conflict, and a tool-based baseline has no filesystem
checkpoint to advance. Gates on other workspaces never enter the parent
baseline.

If a conflicting edit appears only at the final workspace recheck, the task
does not write markers or change the workspace. Its failure notification gives
the final runtime and recovery guidance. Use `SubtasksInspect` to inspect the
candidate and conflict before continuing; there is no gate to clear.

**Interrupt and force merge**: `SubtasksInterrupt` explicitly chooses failure or
merge disposition. A normal cancellation uses `interrupt_as_failure`;
`interrupt_with_merge` must be requested explicitly. `SubtasksForceMerge`
operates only on a stopped task; it lands the task's verified checkpoint when
one exists, and otherwise salvages an identified snapshot of the worker's actual
work (explicit salvage below). Force merge is mechanical salvage of all
identified work, not a `SubtasksContinue` substitute: it never resumes the
stopped executor, requires no verified checkpoint, and asserts no review status.
An explicit force-merge always merges all identified work in one call: clean
paths apply and ordinary text conflicts install diff3 markers in main
(`mergeAnyhow` is accepted for caller compatibility only and controls nothing).
A conflict that cannot carry text markers (binary, symlink/type change,
oversized side, or worker-side deletion) is preserved in place instead of
aborting the merge: the target stays intact and any available worker version is
saved alongside at a collision-safe `<path>.worker-<blob>` name, while a
worker-side deletion records its intent without fabricating bytes; both are
named in the gate and manifest for manual resolution. Ordinary reviewed landing
does not preserve these — it refuses the whole transfer before any mutation and
names the limit. Both `interrupt_with_merge` and every direct force merge are
mechanical landing attempts, not verification that the requested changes are
present or correct. The main workspace must always be inspected manually
afterward, including when the task's authoritative state is `landed`.

A failed `SubtasksForceMerge` reports conflict paths and resolution instructions
only for this session's gates blocking the resolved target workspace, including
gates from another execution on the same or an overlapping workspace. An
unknown or ambiguous target reports no conflict paths or resolution instructions.
Its recovery advice follows that same scoped context, never the failure
message's wording: the resolve-and-clear advice
(`resolve_then_SubtasksMarkClean`) appears only when the resolved target has
this session's own gate. When only another session's gate blocks the
workspace, the result keeps the controller's retry guidance and
`SubtasksInspect` and never advises resolving markers or calling
`SubtasksMarkClean`, because this session can neither resolve those files nor
clear that gate.
`SubtasksMarkClean` still validates all of the session's outstanding gates.

**Interrupt feedback for the model** (#191): `/subtask-interrupt` still reports
its result in the UI. It also queues one context note in the session that ran
the command, which the next model request sees outside any tool result. The note
steers instead of waiting for a natural stop: a streaming session delivers it at
that turn's next supported boundary, and an idle session starts a turn. It
includes the line `User intent: interrupted by user; do not restart without
authorization.` That line states what the user asked for, not that anything
stopped. The note reports the actual settlement separately, read from the
request's own command records:

- the stop was acknowledged, stopped the current queued attempt before its
  executor startup, was not confirmed, or was rejected without effect. A stop
  before startup describes only that queued attempt: a queued continuation may
  follow earlier attempts whose work, session, or checkpoint is retained, and
  the note never infers otherwise
- for `interrupt_with_merge`: the merge was acknowledged, failed, pending, or
  not attempted; or it is unrecorded when the request failed after the stop was
  acknowledged without any merge record, so whether a merge was attempted is
  unknown and no landing is confirmed
- the task's current state and authoritative outcome

An execute `interrupt_with_merge` queues the intent line first. Any landing or
conflict notification that the merge triggers therefore reaches the model after
the user's intent. Research and in-place tasks remain failure-only. The note is
redacted and bounded. Nothing is queued after the owning session ends or when
the host rejects the send. A model `SubtasksInterrupt` result gains the same
settlement lines labeled with the model origin, including when the merge throws.
Other interruptions, such as shutdown or `SubtasksSteer` with `interrupt: true`,
keep their existing reporting. The note is feedback only: it adds no restart
lock, automatic restart, or authorization rule.

### Explicit salvage

When a stopped task has no ordinary verified checkpoint — for example after an
attached-HEAD checkpoint failure, interruption before normalization, a failed
critical operation state, or another ordinary lifecycle inconsistency — an
explicit `SubtasksForceMerge` still salvages an identified snapshot of the
worker's actual work: retained commits, staged and unstaged edits, and
task-created files. The retained worker worktree is the authoritative source
while it exists; only after it has been cleaned up are surviving refs in the
private repository considered. That repository is shared by every task of the
group, so a ref is selected only when durable checkpoint-failure evidence
attributes it to this task, or when it is the sole candidate and no sibling task
can own it; otherwise the candidates are surfaced and nothing is transferred.
Salvage captures without mutating the worktree or its index, and transfers only
evidence-backed content: work whose ownership cannot be proven — and baseline
files that a divergent checkout simply did not carry — is preserved in the
target and reported as unrecovered or ambiguous, never guessed; a file present
only in the captured baseline is never treated as a worker deletion. The landing
reuses the ordinary conflict gate, force-merge marker materialization, and
rollback protection. Salvage records forced-salvage provenance durably on the
task command and the operation record, asserts no review status, fabricates no
normal checkpoint, publishes no continuation bundle for unverified work, and
never auto-lands deferred work afterward. When no recoverable work can be
identified, or when several sources remain ambiguous, force-merge reports an
explicit unresolved status instead of transferring anything.

## Steering, continuation, and failure handling

`SubtasksSteer` is valid while a task is queued, starting, in a live executor
turn, or being reviewed. Queued instructions are durable, live instructions use
the adapter's acknowledged transport, and a steer during review cancels that
review and resumes the executor with the changed request before a fresh review.
If the current adapter cannot steer a long-running command, the instruction
waits for that next executor handoff instead of being reported as rejected. The
no-argument `/subtask-steer` command picks a task interactively, then asks
whether to **Steer without interrupting the active turn** (listed first) or
**Interrupt the active turn, then steer** before any instruction is entered
(#309). The choice is sent as the existing `interrupt` flag described below
(`false` or `true`), with the same task, workspace, review gates, transport
statuses, and fail-closed handling as `SubtasksSteer`. Dismissing the task
picker, the mode choice, or the instruction field (or submitting a blank
instruction) returns without steering or interrupting anything. The explicit
`/subtask-steer <executionId> <taskId> <instruction>` form is unchanged: it
opens no prompts and sends no `interrupt` flag, so it keeps normal steering. The
command collects the instruction through the same shared native editor field as
every other extension-owned text field (issue #26): the host's own main-prompt
editor in the interactive Pi TUI — including the native filesystem suggestions
for first-line leading-`/` tokens, never slash-command items — and the
established single-line input first, editor behind a cancelled input, on
non-interactive hosts.

On Windows, replacing a durable record retries a sharing error (`EPERM`,
`EBUSY`, or `EACCES`) up to four times, 50 ms apart. Only the rename is
retried, never the action. POSIX replacements still make one attempt.

A **durability warning** on a native Pi or managed MCP result distinguishes a
confirmed effect from a failed follow-up save. For example, a worker may have
acknowledged a steer even though the saved group still lacks that acknowledgement.
**Do not resend** the instruction. Inspect the task and its activity before
recovery; a restored snapshot can be stale. Acknowledgement does not prove that
the worker applied the instruction. Likewise, a released conflict gate, a
confirmed stop, or a mechanical merge can outlive a failed bookkeeping write.
A stop alone does not confirm a merge, and materialized conflicts still require
resolution. A failed prerequisite write or an unconfirmed action is not reported
as a confirmed effect.

A successful human steer (explicit or interactive) also sends one bounded,
redacted acceptance notice to its originating session's model with the
execution/task/request ids, submitted instruction excerpt, and request
status, including any durability warning. Neither queueing nor acknowledgement
proves the worker applied the instruction or completed work. The notice uses
non-aborting steering delivery: a busy parent receives it at its next supported
boundary; an idle parent wakes. Dependent outcome notifications wait for the notice delivery
attempt. Cancelled, empty, rejected, or failed requests send no success notice,
and retired-session notices are suppressed. An unavailable or unacknowledged
model channel is reported best-effort without undoing an accepted request.
Model-facing `SubtasksSteer`, worker controls, and ordinary quiet/noisy
lifecycle policy remain unchanged.

`SubtasksSteer` accepts an optional `interrupt` boolean (omitted or `false`
preserves the behavior above). When `true` on a live executor turn, the adapter
first aborts the active **turn** and then delivers the instructions to the same
task, session, and workspace; the acknowledgement covers the verified
interruption plus transport acceptance of the replacement turn — it never awaits
the replacement turn's completion, so a follow-up steer can target the
still-running replacement. The flag never cancels, lands, or terminates the
task, and `SubtasksInterrupt` keeps its separate terminal semantics. Queued or
starting tasks retain the instructions for startup or the next executor handoff
without claiming a native interruption. An available idle executor can accept
the instructions without interrupting a turn; steering during review uses the
existing review-to-executor handoff. Adapters that cannot interrupt an in-flight
turn report a concrete unsupported status as a failed steering acknowledgement
instead of acknowledging a queued delivery as an interruption.

**Steering several tasks at once (#1371).** One `SubtasksSteer` call can give
the same instructions to several tasks of one execution group. Both forms
require `executionId`:

```js
SubtasksSteer({ executionId, taskIds: ["task-a", "task-b"], instructions })
SubtasksSteer({ executionId, all: true, instructions })
```

`taskIds` names 1 to 128 tasks. `all: true` means every task the group holds at
that moment; tasks added later are not included. `taskId`, `taskIds`, and
`all: true` are mutually exclusive. Naming no target in a group with several
tasks is still refused as ambiguous and never becomes a broadcast.

- **Refused before sending.** An unknown task handle, or an invalid combination
  of targets, refuses the whole call and steers nobody.
- **Independent delivery.** Every other task is steered exactly as a single-task
  call would steer it, with its own command record. Instructions that reached
  one worker are not withdrawn when another worker's delivery fails.
- **Skipped tasks.** Finished and stopped tasks cannot take steering, so they
  are skipped and get no command record. The result says what a stopped task may
  need instead: `SubtasksContinue`, or resolving its conflicts and then
  `SubtasksMarkClean`. Finished tasks that have moved to the group's
  archive are only counted in a whole-group result.
- **Result.** The result lists each task as `acknowledged`, `delivered`,
  `queued`, `failed`, or `skipped`, with the reason for the last two. The call is
  an error only when no task took the instructions. Otherwise it is labelled
  `PARTIAL` if any steer failed or any task was skipped, except that finished
  tasks do not make a whole-group steer partial. Do not resend to the tasks that
  took the instructions.
- **Unanswered delivery.** The call waits up to 30 seconds for workers to
  acknowledge. A worker that has not answered by then is reported as
  `delivered`, or `queued` if an earlier steer is still in the way, so it cannot
  hold back the other results. Inspect the task for the final outcome; a later
  refusal normally also arrives as an event.
- **Interrupting.** `interrupt: true` applies to every steered task, each with
  the single-task behavior above.
- **Repeating a call.** With the same `instructionId`, tasks that already have
  the command report its recorded status and are not sent it again, including
  those whose steer failed. Retry a failed task with a new call that names it. An
  `instructionId` that already names another kind of command on a target refuses
  the whole call.

The human `/subtask-steer` command still steers one task at a time.

Claude activity reporting distinguishes positively correlated owned
interruptions from failures. Interrupting steering and explicit Interrupt can
report `model turn
interrupted` after native acknowledgement and abort evidence. A diagnostic-only
`error_during_execution` result without a terminal reason additionally requires
an interrupt receipt excluding the target from `still_queued`; queued survivors
are not treated as interrupted. Without a receipt, an explicit abort terminal
reason is required. Results arriving before acknowledgement or lacking
sufficient evidence keep a failure label rather than guessing the cause. Genuine
failures include available subtype and structured error details; an API status
is shown only when supplied. This changes progress reporting, not execution
outcomes, retries, cancellation, or review gates. Raw adapter output remains
buffered for settlement artifacts; live activity supplies bounded summaries, not
full raw logs.

A Claude explicit Interrupt settles on its own terms rather than on earlier
steering (#310). After the native interrupt, any terminal result ends the run,
even when non-interrupting steering had moved the completion target. The native
acknowledgement and that result share a five-second bound, after which the
session is closed regardless, so the interrupt never waits for the executor
timeout. Steering the interrupt receipt lists in `still_queued` would otherwise
run afterward, so the session closes at the receipt instead; steering sent
during or after the interruption reports non-delivery. The acknowledgement
follows owned Claude CLI process-group termination (SIGTERM, then SIGKILL)
verified gone. A missing, rejected, or timed-out native acknowledgement or
unverified shutdown is reported as a failed acknowledgement with its diagnostic,
and an unverified shutdown is added to the run failure. The task still waits for
this quiescence. An unverified shutdown is never reported as quiescence: the
operation becomes `failed_critical` with an `executor_shutdown` incident, keeps
its writer ownership, takes no cancellation checkpoint, and the interrupt
command fails without acknowledgement, so `interrupt_with_merge` does not merge.

Codex terminal stop (#425), whether an explicit Interrupt or an abort signal,
starts owned app-server teardown immediately. It sends at most one best-effort
native `turn/interrupt` while the channel is usable, without waiting for its
reply or a terminal notification before SIGTERM. SIGKILL still follows after two
seconds if cleanup has not closed. Close/drain is bounded to seven seconds from
terminal teardown; lifecycle callback settlement has a separate five-second
bound. Missing close evidence or pending/rejected persistence is reported as
unconfirmed, never as verified child exit. Recovery retains writer ownership and
takes no checkpoint while a started child's exit publication is unconfirmed. The
complete exit callback must fulfill before that lifecycle is released. If a
lifecycle operation-record write remains pending, terminal publication stays
ordered behind it but is not awaited again by recovery or result finalization;
persistence is explicitly unconfirmed and ownership remains active. A later
publication completion never silently releases that ownership or retries the
task. A native acknowledgement alone is not quiescence: a successful Interrupt
acknowledgement requires both native reply/terminal-turn evidence and observed
owned-child close; a missing reply can therefore report failed acknowledgement
even though teardown closed the child.

Terminal cancellation and timeout fence new/replacement Codex work, including
continuations of an in-flight interrupt-steer handoff. Steering already accepted
by the server still reports that acceptance truthfully; completed turn results
and retained output remain available. Even if the best-effort interrupt hits a
closed input pipe, responses to previously sent requests remain routable until
child close or the drain bound; ordinary nonterminal input-channel failures
retain their existing failure behavior. Without terminal teardown,
`SubtasksSteer` with `interrupt: true` keeps its same-task, same-thread/session
replacement behavior. These bounds do not add retries, configuration, a framing
limit, or any guarantee that local pipe destruction killed descendants.

Stopped tasks retain verified checkpoints and reattachment bundles for
`SubtasksContinue`; stopped tasks without a usable checkpoint remain salvageable
through explicit `SubtasksForceMerge` from their retained worktree or surviving
refs.

**Explicit in-place continuation**: A checkpoint staging or verification failure
happens before review of that turn, and its failure and recovery diagnostics
return to the orchestrator like any other failed operation — this is distinct
from a normal landing refusal or conflict, which is only reachable after a
candidate has been accepted for landing (and, when the subtask review layer is
enabled, reviewed). When a stopped execute task has no verified recovery
checkpoint (for example after such a failure), an explicit `SubtasksContinue`
with `inPlace: true` reuses the task's exact retained managed worktree — never
recreated, copied, reset, checked out, or cleaned — after a strictly read-only
preflight that verifies writer quiescence, that the folder is the task's own
managed worktree, its detached HEAD against the task's candidate lineage, and
that no landing recovery is outstanding (landing rollback recovery is never
bypassed). The strict default is unchanged: ordinary `SubtasksContinue` still
requires a verified checkpoint, and a repeated in-place staging failure leaves
no new checkpoint, a fresh checkpoint incident, and the retained folder for
another explicit attempt. The continuation turn is told the truth about the
reused folder: its current state is neither checkpoint-verified nor reviewed, a
failed staging attempt may have staged entries in the Git index (inspect rather
than assume either is unchanged), and a fresh executor session does not restore
the previous session's conversation or hidden state. The later candidate is
treated like any other: it must be checkpoint-verified and pass the normal
configured review and landing gates before it lands; with
`review.subtaskEnabled` off, no synthetic review is added and judgment about the
result stays with the orchestrator as for any unreviewed landing.

**Failures, retry, and recovery**: Executor failures are checkpointed to a
protected recovery ref before bounded retry. If same-executor recovery is
exhausted, a verified checkpoint may be handed to the next lower-priority pool
entry; that adapter starts a new native session in the same isolated worktree,
so different providers and CLI harnesses can take over without pretending to
share conversation state. A failover is announced explicitly in the activity
stream, recorded durably in the operation's assignment history, and every later
turn — corrections, steering, pass confirmation, and continuations — follows the
successor that actually served the previous turn. The full recovery story —
compaction lifecycle, protected refs, restart behavior, and the
`recoverLandingManifest` API — is owned by [Recovery](recovery.md).

**Input-channel failures**: A Codex app-server executor child can close its stdin read
side while still alive. When its input channel then fails — a stdin stream error such
as `EPIPE`, or a synchronous refusal of a request, notification, or reply write — the
first failure is remembered and no further writes are attempted against the dead
channel: outstanding protocol requests and turn waits, and any registered afterwards,
settle with that transport error, and the executor settles through the ordinary
failure story above, while already-delivered turn results remain authoritative and
cancellation and child settlement keep their existing behavior. This describes
containment of a dead stdin transport, not a broader crash or resilience guarantee.

For an isolated execute task, only `landed` confirms a completed landing.
A conflict may already have applied clean paths. A successful non-landed
operation returns an ordinary result, not a failure snapshot.

The ordinary failure handler returns the bounded inspection snapshot
described above for a resolved target, not a complete group history.
Validation errors and model admission refusals return diagnostics without
a snapshot. Evidence-navigation selector errors on an authorized task
return a task-scoped hint. Use
`SubtasksInspect` for durable details after compaction or an exact-session
restart.

## Subtask evidence

The indexed executor-evidence interface for `SubtasksInspect` — what evidence
indexes, provenance separation, redaction, find/cursor/deep-read navigation, and
review-cycle records — is owned by [Subtask evidence](subtask-evidence.md).

## Notifications and UI

The default **Quiet** notification mode keeps ordinary running and reviewing
transitions in passive UI telemetry while still notifying for every task
completion (a landing or a report), failure, conflict, or recovery requirement,
except synchronous landings confirmed by the orchestrator's own tool result (see
below). **Noisy** additionally starts turns for running and reviewing
transitions. In quiet mode, each failed, conflicted, or recovery-required task
wakes the orchestrator, as does each completed task — `LANDED` for execute tasks
and `REPORTED` for research tasks and in-place tasks that settled in place —
other than the synchronous tool-confirmed landings described below, while
ordinary `RUNNING` and `REVIEWING` transitions remain passive UI telemetry;
noisy mode additionally wakes on those two interactive states.

If a live worker reports cancellation without an explicit interrupt, the
orchestrator receives a failure notification with runtime and recovery steps.
Explicit interrupts still return their result directly, and application
shutdown does not send a cancellation wake.

When a restore pauses a task as `paused_recoverable`, the orchestrator receives
one failure notification with the reason and the next step for that task. For
example, a task whose accepted checkpoint has not landed says to inspect it and
use `SubtasksForceMerge`. If a crash interrupted a worker's first turn, it says
whether the worker can continue, its files can only be salvaged with
`SubtasksForceMerge`, or it must be replaced. If the task still has an
unresolved conflict, it says to copy newer edits out before clearing that
conflict. The notification is sent once the session can receive it and its
subtask tools are ready. If the session closes first, the next restore sends it.
Later restores of the paused task do not repeat it, and a task that restore
queues again sends nothing.

For an interrupted execute follow-up, `SubtasksContinue` resumes the worker's
work but compares its reviewed changes with what last landed. A newer
checkpoint is not proof of landing. If review was interrupted, an earlier
acceptance does not cover the new checkpoint. Repeat the unfinished instructions
and check the resulting landing or conflicts.

If Tools only review or snapshot-failure fallback requires saved tool observations
and the first turn crashed before saving them, Continue refuses before queuing
work, even with a retry checkpoint or `inPlace: true`. Inspect the retained
files before using `SubtasksForceMerge`: that salvages work without review.

An attention notice also wakes the orchestrator in both modes. It reports a
task that is still running but cannot settle for a verified reason. Today, the
only source is a Pi executor that is waiting on background jobs whose
ownership cannot be verified (see
[Background shell tools](#background-shell-tools)). The notice changes no task
state, does not retire an armed `SubtasksWatch`, and is dropped if the task has
stopped by the time it would be delivered.

Every task completion is reported immediately with its still-active siblings so
the orchestrator can top off freed capacity without waiting for the entire
execution. The one exception is a synchronous landing triggered by the
orchestrator itself — `SubtasksForceMerge`, `SubtasksInterrupt` with
`interrupt_with_merge`, or a gate cleared by `SubtasksMarkClean`: its direct
tool result already confirms that landing and carries the same group aggregate
(complete verdict or not-yet-complete siblings plus top-off opportunity), so no
separate completion notification follows for it. Each completion reports the
COMPLETE verdict or not-yet-complete sibling list, plus the estimated top-off
opportunity after already-queued work when scheduling information is available.
Whatever reports that a task left the live view also gives its final runtime
(see [Runtime](#runtime)): the completion, failure, conflict, or paused
notification, the settlement note for a user's `/subtask-interrupt`, and the
direct tool result that replaces a notification for a synchronous landing or an
interrupt. A notice about a task that is still in the live view does not.
Use `SubtasksInspect` for the durable execution revision and per-phase task
timing rather than expecting them in completion notifications. Internal `CAPTURING`,
`ACCEPTED`, `WAITING_TO_LAND`, and `LANDING` progress remains durable and
user-visible without starting model turns.

The persistent widget shows active tasks below the editor and distinguishes a
task assigned for executor startup from one still waiting for capacity and from
active work. `/subtasks-view` toggles the expanded panel, and the same
expanded/collapsed preference is available in `/review-settings` → **Subtasks**.
This is a global UI preference rather than conversation state. The expanded view lists
only active tasks (up to 16), while its combined newest-ten activity feed may
temporarily retain events from tasks that have already landed.

After `SubtasksContinue` resumes an `execute` task, its row shows `running`
while the executor works and `reviewing` when a new review starts, and the
renewed review row shows that cycle's own reviewers. The `continue delivered`
segment reports command delivery separately. Reviewer details retained from
the earlier run are never republished as current; that history remains
available through `SubtasksInspect` (see [Live status row
meaning](#live-status-row-meaning)).

### Live status row meaning

Each expanded live-view row renders as
`runtime · state · kind · title · executor`, optionally followed by a reviewer
segment and then a command-receipt segment, for example:

```text
12m34s · reviewing · execute · Diagnose full-suite hang · provider/model · reviewers reviewer-a (reviewing) · steer queued
```

Runtime and state come first so that the right edge of the terminal never hides
them. When a row does not fit, it drops the command receipt, then the
reviewers, then the provider prefix of the model, and then shortens the title.

One rule governs both optional segments, for every kind and in every lifecycle
position:

- The reviewer segment `reviewers <labels> (<phase>)` appears only when the
  task's review record belongs to the task's current generation **and** its
  recorded phase is consistent with the live state. A generation bump — a
  `SubtasksContinue` or a fresh retry — starts a new cycle whose reviewer
  labels come only from that cycle's progress updates, so an earlier cycle's
  reviewers are never shown as current, and a renewed review whose labels
  have not arrived yet renders `reviewers none (reviewing)` rather than
  invented names. Consistent pairings: `reviewing` state with the
  `reviewing`/`confirming` phases, `running` with `correcting` (working a
  reviewer's change request) or `confirming`, and `accepted`,
  `waiting_to_land`, or `landing` with `accepted`. Any other pairing — most
  commonly a retained `(reviewing)` phase while the executor works again —
  renders no reviewer segment. Review records persisted before cycle
  scoping existed carry no generation stamp; they still load and keep the
  earlier fallback behavior for a delivered `continue`.
- The command-receipt segment (`continue delivered`, `steer queued`, …)
  reports only the latest subtask command's delivery state. It is separate
  from the reviewer segment and is never evidence of who is working.
- The compact indicator line shows only the title, state, and runtime of up to
  three tasks, as in `Diagnose full-suite hang (running, 12m34s)`. When it does
  not fit, it shortens the titles, then names fewer tasks, and then shows
  `queued` without the reason. On a very narrow terminal it shows only the
  first task, with the runtime before its state and title. Full reviewer and
  command history remains available through `SubtasksInspect`.

#### Runtime

A subtask has one runtime. The live row, the compact line, notifications, and
the elapsed time in a `SubtasksWatch` checkpoint all show it in the same format
as `ShellStart` jobs, and `SubtasksInspect` gives it in milliseconds as the
timing total.

It is the time the task was active: queued, capturing, running, in review, or
landing. It does not depend on what is on screen, and a worker turn or a review
never restarts it. Time the task was stopped does not count. A task that ran for
ten minutes, waited an hour for `SubtasksContinue`, and then ran for five more
has a runtime of 15 minutes, and clearing a conflict adds nothing. Time the
application was closed does not count either. After an unclean exit, the runtime
resumes from the last state saved before it.

In the interactive TUI, the mounted view advances about every five seconds even
when no new activity arrives.

Each activity line in the expanded view's recent-activity feed renders as
`task title · phase · message`.
Because the recorded message already carries the owning task's `task-…` ID
prefix, **Subtask task IDs** in `/review-settings` → **Subtasks** controls
whether that redundant prefix is displayed: it defaults to **Hidden**, so the
example line reads `Diagnose full-suite hang · working · model turn completed`,
and **Shown** restores the `task-…: ` prefix. The switch is presentation only
and never
rewrites the recorded event — the durable activity message, the task ID in
every model-facing tool result, inspect output, evidence, and control
parameter, and the notification a task delivers all keep the full identity,
and only that exact leading prefix of the event's own task ever leaves the
display.

**Fixed row order and layout.** The fixed rows of the widget — the header,
the active-task rows, and the compact summary line — use one deterministic
order: tasks are listed oldest first by their creation time, and tasks
created in the same instant are ordered by their task ID. Neither key
changes while a task runs, so progress updates, command receipts, and phase
changes never reorder a row, and when tasks enter or leave the list the
surviving rows keep their relative order. The expanded view still shows at
most 16 task rows followed by the omitted-row count, and the CRITICAL
conflict line still renders directly under the header; the scrolling
"Recent activity" feed keeps its own event order. The background shell's
running-jobs line is likewise stable: its names follow job start order.
Both widgets mount once as live components and update in place, so their
equivalent lines share a column — each `⟳ …` status line starts at the
left edge and the task rows under it are indented two columns — and
alternating subtask and shell updates no longer swap the two widgets'
vertical positions below the editor. A deliberate `/subtasks-view`
expansion change remounts the panel and may reposition it in the stack.
This in-place mounting and column alignment apply to the interactive TUI;
RPC hosts keep receiving plain line widgets.

Every model-facing `SubtasksStart`, `SubtasksAdd`, and `SubtasksInspect` result
includes the stable task UUIDs, states, recent activity, and full artifact paths
needed for control and deeper `rg` inspection. Start/add results also show
assigned-starting versus capacity-waiting tasks and a point-in-time scheduler
snapshot without claiming startup has completed. A partial landing event
identifies the landed paths and every sibling that has not landed; only the
final event invites aggregate verification. Completion, failure, meaningful
state changes, and workspace conflicts are delivered proactively, so there is no
need to poll when those notifications provide the signal. A purposeful
`SubtasksInspect` check or background monitor is supported and can be
appropriate, including on a cadence; keep the waiting itself out of the
foreground rather than tying up the interactive turn with a sleep or another
long blocking loop.

**Compact expandable presentation:** the extension's automatic notification
messages render through one shared, presentation-only expansion core (the same
mechanism behind tool-result expansion,
[Development → Shared native presentation
expansion](development.md#shared-native-presentation-expansion)): the subtask
event notification leads with the task title, the actual outcome (reported,
landed, failed, conflicted, or recovery-required), aggregate progress when
available, and a separate full, usable report-reference line, plus immediate
actionable failure, conflict, and recovery detail; the background-shell wake
leads with the job identity, wake reason, and exit status where reported; the
watch notification leads with the watched execution's active work or the one
watched task, explicitly a checkpoint rather than a completion or failure. Every notification renders in
the host's native custom-message card theme — the themed `customMessageBg`
background with its one-cell padding boundary and the
`customMessageText`/`customMessageLabel` token styling (resolved at render time,
never hard-coded) — in both collapsed and expanded states, so a notification
never blends with surrounding assistant text. The native expansion key (ctrl+o
by default) toggles all expandable rows; clicking a notification in fullscreen
mode expands/contracts only that item — card content and card edge locations
included. Expansion reveals all of the notification's current text and nothing
beyond it — no linked report or log is fetched and nothing is re-run — and
collapsing restores the compact view. Expansion never changes what the model
received, delivery, wake, or scheduling behavior, and an unrecognized historical
notification falls back to its full retained text. A row that falls back to the
full text carries no expand/collapse hint at all (there is no compact view to
restore), while a recognized row keeps the native hint in both states.
Recovery-required failure notifications compact to their error, notice, and
every recovery action whether the curated diagnostic was delivered as structured
message details or only inside the retained notification text; data that is
unknown, malformed, or internally inconsistent stays full-text rather than being
summarized from unrelated content.

**Scheduled runs:** when the process-local scheduler switch is On, a due
schedule entry starts through this same background subtask path — no model or
orchestrator launch turn begins the run. Scheduled executions appear in the
widget and receive the ordinary owner-scoped notifications described above, so
their outcomes are delivered exactly like any other execution's. After a
successful dispatch, the top-level model also receives a launch notice through
the same shared mechanism as a human `/subtask-add` — origin metadata, identical
delivery lane, bounds, and causal ordering included. Subtask outcome
notifications wait for the bounded notice attempt; if the model send remains
unacknowledged, delivery is reported as uncertain and the notice may arrive
later, so model-visible ordering cannot be guaranteed in that case. An overlap
skip (a due occurrence while an earlier run of the same entry is still active)
wakes the owning orchestrator with the schedule identity, the exact due time,
and the active task handles. A due occurrence whose minute passed before its own
dispatch could be admitted (a previous occurrence of the same entry had not yet
settled) and no run is active is reported as not-run; it is never caught up.
Configuration, per-entry inheritance, and daylight-saving semantics live in
[Scheduled task
fields](scheduled-tasks.md#scheduled-task-fields). Entries can instead target a
turn of the existing orchestrator — see [Schedule
destinations](scheduled-tasks.md#schedule-destinations) — in which case no
subtask starts for the occurrence.

## Review-readiness deferral

The same top-level review-readiness gate covers background shell jobs and
execution and research subtasks: automatic review of the primary orchestrator is
deferred while any job is alive or any task is queued, capturing, running,
reviewing, accepted, waiting to land, or landing. Normal task completion and
failure notifications steer at Pi's next supported boundary rather than waiting
for the current turn's natural stop. The parent must also finish processing
expected results before [automatic review](review-workflow.md#waiting-for-background-work).
An explicit `/review-now` instead reviews the current state without waiting.

## Background shell tools

The extension provides `ShellStart`, `ShellList`, `ShellLog`, `ShellSend`, and
`ShellStop` directly through Pi. Background jobs run in this platform's fixed
shell — Bash as its own detached process group on macOS/Linux, PowerShell on
Windows — wake the agent on configured output or exit events, survive ordinary
turn settlement, and are reaped when the Pi session ends. At the top level,
review-gate consumes the shell controller's typed lifecycle state and defers
automatic review while any job is alive. The last job's ordinary exit wake
resumes the orchestrator without a duplicate aggregate notification; jobs with
exit waking disabled still receive a review-readiness wake. A Pi executor
likewise keeps its RPC session alive while tracked background work runs, accepts
steering during that interval, and performs a final inspection turn before
review. Executor timeouts are suspended while verified background work remains
active (a POSIX process group or Windows owned job); external or unparseable
`ShellStart` success responses fail closed.

A Windows job whose ownership evidence cannot verify that its processes are
gone keeps the Pi executor waiting. If such jobs are the only thing the
executor is waiting on for 15 seconds, and the executor is not working on a
turn or a steering delivery, the owning orchestrator receives one attention
notice. The notice names the jobs and says that process cleanup is unverified
and nothing is reviewed or landed. It also says that neither a `ShellStop`
acknowledgement nor a missing launcher PID is sufficient by itself. Any change
starts a new 15-second wait and allows one new notice: a job clears or
changes, a new job joins, or the executor works on another turn (for example
after a steer). The task keeps running: nothing is failed,
retried, stopped, or landed automatically. Recovery is explicit:
`SubtasksInterrupt` with `interrupt_as_failure` attempts to stop the task
without landing. It does not guarantee that writers are quiescent or that a
checkpoint exists, and an in-place task's writes stay in the workspace.

A Claude Code executor keeps its Agent SDK streaming session open for the same
purpose through the SDK's authoritative `background_tasks_changed` level signal
rather than through its own process bookkeeping. While that level reports any
live native background task — Bash `run_in_background` commands and background
subagents alike — a successful turn result is held rather than treated as final,
and the session keeps accepting steering and interruption. Once the level
reports no live task, the adapter requests one inspection turn so the worker
reads the completed task results before normal settlement, so a job that drained
before the turn result arrived is still inspected without repeating the
follow-up indefinitely; a later turn that replaces or interrupts that inspection
before it completes earns a replacement inspection, so normal success always
follows a completed inspection. A failed turn result stays terminal and is never
replaced by a later turn, and a drain that arrives while steering owns
completion keeps its obligation until that target's own result is handled.
Unlike the Pi executor, the configured executor timeout is not suspended: it
remains the absolute bound on the whole run, so background work that never
completes ends the run as a timeout, and the existing cancellation and
interruption semantics are unchanged.

That level signal is authoritative and per-process, and earlier evidence never
covers a later launch: each background launch is verified only by a membership
update reported at or after it started. A successful native background launch
with no such update, malformed membership evidence, or a stream that ends while
background work is still outstanding fails closed: the run is reported as a
protocol failure instead of normalizing on a result that predates the unfinished
work. A rejected background launch is not treated as in flight, no other tool is
inferred to background work, and native background state is never reconstructed
from model prose. A terminal result that cannot be correlated to the current
completion target — a foreign or untagged result — is buffered rather than
treated as that target's outcome, and the configured timeout remains the
absolute bound when no correlated result arrives.

An exit wake remains outstanding until its custom message is observed. If a Pi
run settles first, one hidden recovery turn resumes drainage of Pi's retained
follow-up queue; the extension does not enqueue a duplicate completion or clear
unrelated messages. A direct cancellation of the recovery turn is honored. When
the lifecycle does not reveal whether the preceding run was intentionally
canceled, delivery is favored over guessing model intent. Canceling recovery
does not automatically start another attempt for the same exit. The completed
job remains available through `ShellList` and `ShellLog`. Routine match, stall,
and milestone wakes remain best-effort and are not recovered.

`ShellStart` runs commands in Bash on macOS/Linux and PowerShell on Windows;
there is no per-job shell argument or configuration. On Windows, background
jobs prefer unpackaged PowerShell 7 (`pwsh.exe`), then Microsoft Store/MSIX
PowerShell 7, then Windows PowerShell 5.1 (`powershell.exe`). Installations can
be found on `PATH` or in their standard Windows locations. This ordering is
specific to background jobs; it does not change Pi's interactive shell discovery.
The first job in a session looks the shell up, and later jobs reuse it while that
file exists. A failed or timed-out lookup is not remembered. Start a new session
to switch to a PowerShell installed after the first job.

Jobs search `PATH` the way Pi's foreground shell tools do: the `bin` directory
in Pi's agent directory, where Pi installs `rg` and `fd`, comes first unless
`PATH` already lists it. On Windows this matches Pi's `powershell` tool. Pi's
`bash` tool runs Git Bash there, which puts its own directories ahead of the
rest of `PATH`, so a program bundled with Git can differ between the two.

Windows jobs use a non-interactive, profile-free shell. Before running the
command, a watchdog establishes ownership with a Windows Job Object and
kill-on-close protection. It retains ownership even if the shell exits before
its descendants. `ShellStop` asks it to terminate that job, not to kill a PID
that Windows may have reused. Explicit stop settlement requires a successful
termination call and an empty job; missing or unreadable ownership evidence
is not proof of completion. Host disappearance uses the kill-on-close
backstop, not the explicit stop acknowledgement. If another program has the
ownership record open when the job ends, the watchdog keeps trying to write the
final record for about ten seconds.

The command is handed to the shell as data and parsed only after that
ownership is established, so a command PowerShell cannot parse is reported as
an ordinary failed job: it exits 1, `ShellLog` shows the parser's own
diagnostic for the command text, and the job settles normally. The
diagnostic's `At line:N` position is two lines past the command's own line,
because the shell adds two status-capture lines before the command. A parse
error never prevents ownership from being established.

Only a Store/MSIX PowerShell workload shell gets the Windows launch workaround
that keeps its ordinary children in the job. Those children can inherit
PowerShell's package identity. This is best effort: a command that starts
another Store PowerShell can still leave processes started by that nested
shell outside the job. A confirmed stop means the job's members stopped; it
is not proof that processes outside the job stopped. `ShellStop` does not
search for and terminate unrelated or already-running apps.

#### Installing unpackaged PowerShell 7 on Windows

Download the ZIP for your Windows architecture from the [official PowerShell
releases](https://github.com/PowerShell/PowerShell/releases), following
[Microsoft's ZIP-install instructions](https://learn.microsoft.com/en-us/powershell/scripting/install/install-powershell-on-windows?view=powershell-7.7#zip).
For example, after downloading the 7.7.0 x64 ZIP into Downloads, run this from
PowerShell (pick a fresh destination if it already exists):

```powershell
$pwshDir = "$env:LOCALAPPDATA\Programs\PowerShell\7"
Expand-Archive -LiteralPath "$HOME\Downloads\PowerShell-7.7.0-win-x64.zip" -DestinationPath $pwshDir
$env:Path = "$pwshDir;$env:Path"
& "$pwshDir\pwsh.exe" -NoProfile -Command '$PSVersionTable.PSVersion'
```

Start Pi from that terminal so it inherits the updated `PATH`. For future
sessions, add that directory to your user `PATH` and restart your terminal
and Pi. You do not need to remove the Store copy. If a job command explicitly
launches another PowerShell, use the unpackaged executable there too, for example
`& "$env:LOCALAPPDATA\Programs\PowerShell\7\pwsh.exe" -NoProfile -File .\task.ps1`
with the ZIP location above. Changing the outer shell alone does not make a
nested Store launch contain its children.

For interactive commands, Pi ships its native `bash` tool on every platform and
an optional `powershell` tool on Windows; review-gate treats `powershell` like
`bash` wherever it handles shell commands — side-effect evidence and worker
shell-tool authorization — subject to actual host availability and
authorization: a host that has not registered or authorized `powershell` never
exposes it, and neither name widens a tool catalog on its own. Wherever both are
authorized, both start active in the top-level baseline and in a new delegated
worker's initial-active subset. Pi registers its builtin `powershell` on every
platform but can run it only on Windows, so review-gate authorizes that builtin
on Windows and withholds it elsewhere from discovery, the baseline, and new
worker catalogs. If a Windows host has no PowerShell, Pi rejects the call. See
[Native Pi tools](native-pi-tools.md#top-level-authority-comes-from-the-live-registry)
for how the builtin is identified.

Each Shell tool result carries structured display metadata (command, job
lifecycle, log range and drop counts, stdin delivery state) in the result's
render-only details, and Pi's shared tool-result expansion (`expandableResult`,
ctrl+o by default) shows it: the collapsed card is the actionable job/outcome
summary — for `ShellLog` the tail of the returned range with an earlier-lines
omission count — and expanding the row renders the complete actual inputs and
meaningful retained results the call recorded: the full recorded command from
the original call arguments, the complete returned log range with its truncation
markers, the actual stdin input, and the retained stop-all target snapshot, plus
job lifecycle and wake configuration provenance. Expansion is display-only:
nothing is re-read, re-fetched, or reconstructed from live job state, and
restored sessions render exactly what was recorded. Structured details are
absent on older recorded results; expansion then degrades to the retained text
preview (bounded collapsed, complete expanded) without inventing content.

## External harness protocol

The `run-as-binary` adapter uses the versioned `pi-review-executor-jsonl-v1`
protocol. It sends the prompt on stdin and sets `PI_REVIEW_EXECUTOR_OPERATION`
(`start` or `resume`), `PI_REVIEW_EXECUTOR_SESSION_ID`, and
`PI_REVIEW_EXECUTOR_PROTOCOL`. The process emits newline-delimited JSON:

```jsonl
{"type":"session","sessionId":"stable-session-id"}
{"type":"assistant","text":"Implemented and verified the bounded phase."}
{"type":"usage","usage":{"input_tokens":100,"output_tokens":25}}
```

The assistant event is required. The session event lets later correction and post-pass
turns resume the same harness context. Authentication remains in each harness's own
login/configuration; see [Security model](security-model.md#secrets-and-authentication).

## Research-task tool restriction

Pi enforces the read-only tool intersection through `--tools`. Launch-authorized
native read-only discovery (`grep`, `find`, `ls`) is part of the durable
initial-active subset, so Pi research workers can enumerate paths, search
contents, and read matches from the first request without a `tool_search`
activation step. The structured read-only Git history tool `GitRead` belongs to
that same subset: whenever the parent's authorization carries it, Pi research
workers have it active from the first request, with no `tool_search` step.
Execute-kind tasks never receive `GitRead` — the durable catalog excludes it
even when the parent's active set includes it — and an explicit child catalog
naming it for an execute task fails closed at subset validation. Codex uses its
read-only sandbox and rejects configuration that could weaken the research
profile; it may run native Git reads under that sandbox but does not receive
this structured tool. Claude maps the same authorized capability names onto its
native `Grep`/`Glob` inside the read-only profile described in
[Security model](security-model.md#read-only-enforcement); it has no
equivalent structured Git-history tool. Every adapter also receives a private
worktree check that quarantines any detected write. Generic binary adapters are
ineligible for research because their protocol does not acknowledge the
restriction. Research subtasks never receive `ApplyPatch`, and they never
receive an arbitrary shell in either native form (`bash` or `powershell`).
Native MCP and codemode surfaces on delegated Pi workers follow the same role
boundary: research workers never carry the `codemode` transport or any MCP tool
name — no callable MCP tools and no default MCP exposure for research, no
`readOnlyHint` opt-in, and no researcher override (a supplied catalog cannot add
either back, so there is no restricted-researcher script path), while an execute
worker launched from Pi carries `codemode` only when the parent's captured authorization did — no
separate worker-side enablement. Codemode scripts are bounded by the worker's
registered tools, never a capability grant: names outside the captured ceiling
or removed by explicit restrictions are unreachable from scripts as well, MCP
annotations are treated as unverified hints and never as a presumption of
safety, and registration or re-enablement never widens the worker's immutable
captured ceiling. Workers launched from hosted Claude Code or Codex resolve these
names at launch under a fixed captured rule. Defaults and dynamic reconciliation are owned by
[Native Pi tools](native-pi-tools.md#delegated-pi-workers-the-fixed-captured-ceiling).
Enforcement details are owned by
[Security model](security-model.md#read-only-enforcement).

## Artifacts

Pi workers keep their complete native histories in Pi's own environment-resolved
session store, not these temporary artifacts. Existing per-turn
`process-result.json` records contain `sessionId` and `sessionFile`; durable Pi
session records also carry `file` for exact continuation/compaction. Evidence
reads those files in place with its existing bounds. Native token/cost and
compaction records remain Pi-owned. Ordinary Pi session browsing/resume applies,
including its working-directory filters.

Each task produces a `waveRoot` containing its operation record, bounded
executor/reviewer protocol streams, worktree/checkpoint metadata, manifest, and
stable refs. Its execution group has a separate integrity-checked manifest and
is associated with the exact parent conversation sidecar. On later captures,
completed non-recovery roots older than `waveArtifactTtlMs` are
garbage-collected (30 days by default; `0` disables collection). Conflict,
integration-error, and recovery-required roots are never removed by this GC, and
`retainBundles: "always"` disables age-based wave GC while the application is
running. Application shutdown still removes settled artifacts; recoverable
unlanded checkpoints remain protected (see [Recovery](recovery.md)).
