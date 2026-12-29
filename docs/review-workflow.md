# Review workflow

This page owns the review lifecycle: windows and evidence, reviewer execution,
corrections, transmission, commands, cancellation, telemetry, and retained
bundle layout. Field defaults are owned by [Configuration](configuration.md).

## Review windows and evidence

Each review window uses one stable temporary evidence bundle. Every completed agent run
is appended as a numbered exchange with the evidence available under the selected
method. By default this includes its workspace diff, captured side-effect diff, tool
calls and results, assistant summary, usage, and before/after artifacts. The bundle
also maintains the cumulative baseline-to-current patch where available and numbered
reviewer invocations. Optional [tool-only evidence](#review-evidence-methods) changes
the evidence basis, never reviewer selection or the requirement for a real verdict.

If initialization of a newly allocated temporary bundle fails, all started setup
operations (including nested artifact writes) settle before cleanup. The
ownership contract assumes no hostile external same-user (same-UID) process
mutates directories during allocation/identity capture of either the bundle root
or the private cleanup directory, or during private cleanup. Within that
boundary, cleanup removes only that invocation's positively identified root;
caller-supplied bundle directories are never included. Detected substitutions,
symlinks, and failed or unverifiable identity capture preserve remaining
resources and refuse recursive deletion. Deletion uses a private relocation and
rechecks the moved directory identity, rather than recursively removing the
original temporary pathname after a check. Cleanup failures or refusals emit an
explicit unconfirmed-cleanup diagnostic (including the attempted relocation
target when applicable) without replacing the original initialization error. If
the filesystem cannot supply a pinned directory identity, cleanup refuses
deletion.

Synchronous allocation/capture and final identity-check/deletion calls prevent
in-process interleaving, not races with external processes. Public Node APIs
provide neither an atomic creation-bound directory handle nor fd-relative
recursive deletion. A hostile same-user process could substitute a directory
between `mkdtempSync` and the first `lstatSync`, causing the replacement to be
captured as owned and later recursively deleted, or mutate the private cleanup
directory between verification and deletion. These races are outside the
ownership guarantee; the identity fences do not make those cases safe.
Successful bundle creation, configured retention of completed bundles, recovery
records, checkpoints, and cache behavior are unchanged; no old temporary
directories are swept.

On Pi 1.2 and newer, idle custom-message runs also arm a review baseline through
Pi's `before_agent_start` event, including runs started by other extensions.
Custom runs receive no user-turn prompt-guidance injection. This extension's
scheduled and wake messages retain their authoritative `message_start`
attribution and fallback review arming on older hosts; their settlement
semantics are unchanged.

Snapshot-based parent review uses one durable checkpoint mechanism for Git and
non-Git workspaces. Each settlement freezes one after-checkpoint. In a Git
checkout, even when Pi starts in a subdirectory, the parent checkpoint covers
the enclosing repository: tracked changes and non-ignored untracked entries in
sibling directories are included, and review changes and evidence paths within
that repository are repository-relative. Pi and reviewer processes keep the
selected subdirectory as their cwd; delegated task capture and landing remain
separate and unchanged. Non-Git review still uses the selected cwd. The Git
checkpoint pins clean committed content and captures both staged and unstaged
Git differences plus raw non-ignored untracked entries. Tracked content follows
Git-normalized newline semantics: the checkpoint is not a raw CRLF reproduction
guarantee and does not run a separate EOL proof pass. Untracked entries, and
eligible entries in a non-Git workspace, retain their raw bytes. Git checkpoint
capture checks each untracked file's size against the untracked byte budget
still remaining before it allocates or reads the file, and reads it in bounded
chunks. An untracked set that cannot fit fails with a typed size-limit capture
failure. See [Snapshot-failure fallback](#snapshot-failure-fallback) for what
happens when that or another review checkpoint failure leaves snapshot evidence
unavailable. An initialized repository with a verified
unborn symbolic `HEAD` uses a checkpoint-owned synthetic parentless commit with
an empty tree as its baseline. This does not create the user's first commit,
move `HEAD`, change branch refs, or write the live index; staged, unstaged, and
non-ignored untracked content still follows the ordinary review path. Corrupt or
otherwise unverified `HEAD` state is never used as snapshot evidence. On Windows, checkpoint
Git commands use the effective `core.autocrlf` value without enabling other
system/global Git settings. Unreliable worktree-only executable-bit differences
are ignored; staged mode changes remain captured. For a Windows path stat that
omits the volume ID, only that device-ID mismatch against an open file handle is
normalized; other read/race checks remain strict. For non-Git capture,
`.gitignore` patterns apply within their directory subtree; if any `.gitignore`
exists, global Git excludes apply throughout the capture root, while without one
there are no global excludes. Comparisons use the frozen after-checkpoint
against separate window and exchange baselines; a checkpoint is not itself a
passing review or a substitute for either baseline.

If a raw review window gains Git at the same root, the comparison keeps the
window's raw capture rules and original before-state. If Git metadata and the
Git before-state disappear, the gap is recorded in review evidence and warned
in the UI. An available file snapshot covers only work after that capture;
the earlier interval uses the configured fallback outcome. Adding, losing, or
mixing checkpoint types does not reset retained tool observations or move the
last-review boundary for qualifying tool calls. This transition does not keep
Primary in Tools only when a sound file snapshot is available.

### Non-Git checkpoint storage

Non-Git checkpoint records always use the live Pi session's namespace under Pi's
agent-data directory, even when that directory is inside the selected workspace:
`<agent dir>/sessions/pi-review-gate/<session id>/checkpoints/` (the agent directory
is `~/.pi/agent` by default, following Pi's `PI_CODING_AGENT_DIR` semantics on every
platform). This applies equally to persisted sessions and to in-memory sessions such
as `--no-session`: review is not disabled because a session has no conversation file,
and no conversation persistence or resumability is enabled for in-memory sessions. The
location never depends on where the conversation file lives (including a conversation
file inside the workspace), and Pi's conversation session-directory setting does not
select it. Git workspaces keep their existing Git checkpoint storage unchanged.

Each record is bound to the live session id, the canonical workspace, the review
window, and a random owner generation. It is published atomically as a private
file (POSIX mode `0600` in `0700` directories owned by the current user), and
every publication flushes each directory entry it depends on, up to the agent
directory's own entry, before use. Above the extension namespace, only a missing
agent directory (when its parent exists) and its `sessions` directory are ever
created; otherwise capture fails explicitly. Loading and release re-derive the
expected location from the live session and the current workspace, never from a
path stored in persisted state, and verify the digest, record schema, and
binding before any use. A record of another session or workspace cannot be read,
released, or treated as recoverable damage. Release removes only the verified
owner generation; the session namespace, other workspaces' records, and
unrelated or unverified content are never removed, and cleanup happens only at
the existing release points (no extra retention or automatic garbage
collection). Window baselines are retired only after a durable session-state
save, so an in-memory session, which saves no state, keeps those records in its
session namespace, just as they previously remained in the workspace.

For an ordinary project root that neither contains the checkpoint store nor lies
inside it, no checkpoint bytes are written under that root. Delegated task
capture of such a root therefore never sees checkpoint records or counts them
against `maxSnapshotBytes`, and ordinary project files or directories named
`.pi-review-gate` (top-level or nested) are captured and reviewed like any other
content. Only the current record format is accepted: a persisted review window
that references an earlier non-Git checkpoint format fails restore closed rather
than being migrated. Records are located from the agent directory resolved when
the session starts; if that directory changes between restarts, the earlier
record may be unavailable. A pending primary review keeps the original
reference and follows the [snapshot failure policy](#snapshot-failure-fallback).

#### A workspace that contains the checkpoint store

The checkpoint store has one location for every non-Git session, with no
alternate or configurable base. A non-Git review root may contain it — for
example the Pi agent directory itself, its `.pi` parent, or another ancestor
such as the home directory. Raw capture of such a root then skips only this
extension's own record files: a private regular `record.json` at the exact store
layout above, below real private extension-owned directories. Everything else
remains eligible for ordinary capture and review, including the roster,
conversations, sidecars, config, skills, and any unknown file next to a record,
and release leaves those neighbors in place. This is a narrow raw-capture
exception, not a runtime-file classifier, and Git checkpoints are unchanged. A
root inside the store itself still fails closed, and ownership, symlink, path,
and capture-size limits apply as described above.

A delegated execution target whose tree contains the store is not rejected, and
this exception does not apply to it: its task capture and downstream snapshots
may include checkpoint record files, which count against capture budgets such as
`maxSnapshotBytes`.
[#318](https://github.com/rfairburn/pi-review-gate/issues/318) tracks that
remaining delegated-capture limitation; keeping the Pi agent directory outside
delegated targets avoids it.

On Windows, synthetic checkpoint objects are flushed by Git at write time; this
requires Git 2.36.0 or newer, and older versions fail closed. Git and non-Git
checkpoint record files are also flushed, but a directory-handle fsync rejected
with `EPERM` is best-effort: a power loss may lose a newly created directory
entry. Restart verifies the surviving checkpoint rather than assuming it
survived.

In snapshot mode, exact `write` / `edit` paths and easy shell targets are
pre-captured before execution, including absolute paths outside the current
worktree. An outside file that changed is shown to reviewers as an ordinary
diff. Its content is redacted when it is captured, before it is saved or shown,
and stays subject to the binary and size limits. A change that only redaction
hides is reported as `redacted_content_changed`; beside a visible edit, a
redacted value that also changed looks unchanged. An outside file that did not
change is named without its content. A before-state that was not captured stays
missing; it is never rebuilt from the current file. Repository baselines,
per-exchange snapshots, pre-captured outside-file baselines, user guidance, tool evidence, assistant summaries, and
reviewer feedback belong to one review window.

A requested correction keeps that window open. In snapshot mode, even when a
correction exactly restores the original baseline, the next reviewer sees the
inverse exchange diff and validates the correction. A passing review is
transmitted to the implementing model as a final review turn with every
reviewer's official notes. The pass applies to the reviewed evidence basis: in
snapshot mode, the exact reviewed workspace snapshot; tool-only review never
claims full snapshot coverage. During the same passing-review
confirmation/follow-up loop, only new captured reviewable activity from the
originating session or task can trigger another automatic review. Otherwise the
window closes at settlement while retaining the identifiable prior pass for an
immediate `/ask-reviewer` follow-up, with an attribution warning if later
workspace changes remain unreviewed. See
[Passing-review confirmations and follow-ups](#passing-review-confirmations-and-follow-ups).
Later ordinary work starts a fresh window under the selected method and does not
re-review changes that already passed.

At cutover, an active pre-checkpoint review window starts fresh with the
existing workspace edits as its new baseline; no earlier verdict is migrated or
represented as a pass on the new window. This legacy cutover does not apply
to a current pending primary review whose checkpoint cannot be verified.
The gate warns and retains the obligation. For eligible work, fallback On
allows a disclosed Tools only review; Off leaves it unreviewed. Neither
setting permits treating a fresh capture as the original before-state.

### Automatic review trigger

Pi, Claude Code and Codex use the same best-effort write detector before
reviewer selection. For initial work, a direct edit, a mutation command or a file
redirect can trigger review even if the workspace is unchanged. The detector
checks individual operations: `echo ok >/dev/null` and quoted examples do not
count, but `echo ok >/dev/null; touch report` does. Unknown commands, missing
arguments, unsupported options and evidence truncation alone do not qualify.
Neither `gh pr checks 123 --watch` nor `rg pattern src | head -20` requests a
review. Classification neither runs the command nor authorizes it.

Primary Pi and hosted Claude Code and Codex rows share these eligibility rules:

- Tool activity, a tool name, a read or an unknown command is not by itself
  evidence of a change.
- An identified write attempt can qualify even when its matching result is
  missing, including under **Tools only**. The reviewer is told the result is
  missing; the write is never assumed to have succeeded.
- A snapshot failure warns but never triggers review by itself. A chat-only
  turn with no pending eligible work or correction runs no reviewer, even when
  its snapshot fails.
- Reviewer availability matters only for eligible work. When no configured
  reviewer is available, that work stays pending with a notice. A turn with
  nothing to review gets no missing-reviewer notice.

An observed outside-root mutation can warrant review without a workspace
diff, both initially and after a pass. Reviewers see the bounded operation
evidence and, where it was captured, the file's before and after content, not a
claim that the target is a submitted workspace change. Reading that same target
does not qualify just because it is outside the workspace.

For new work with **Tools + workspace changes**, a captured workspace delta during
a tool-active turn can independently trigger review, including when the command
is unknown. The delta can include work from other writers. If an idle turn
already saw the same change, a later read does not make it new. An assessment
that was due but ended without a recorded verdict stays pending. A retry
reviews the original work, not the read that happened to follow it.

When a new prompt interrupts an unfinished turn, the gate keeps mutation
observations it can attribute to the earlier turn and identifies gaps. A
later turn's result cannot complete the interrupted call. Neither cancellation
nor missing evidence counts as a pass.

With **Tools only**, an indirect write such as one inside
an unfamiliar script can go undetected. When a review is skipped, earlier
requested changes stay unresolved (Primary points to
`/review-now`); nothing is silently accepted. Missing or truncated call
attribution is not itself a new qualifying call and cannot rearm review. An
unknown retained review boundary cannot certify completion. There is no new
setting; `/review-now` and `/ask-reviewer` are unchanged. Snapshots remain
before/after delta evidence, not complete history or authorship: a tool call
does not prove that the agent caused every captured change. InPlace specifics,
including the run-as-binary final pass response, are in
[Delegated execution](delegated-execution.md#in-place-subtask-kind).

### Waiting for background work

A turn ending is an opportunity to check readiness, not proof that the work is
finished. Pi, hosted Claude Code and hosted Codex keep automatic review pending
while tracked work is active or readiness cannot be verified. This includes
research results the parent still needs to process and changes waiting to land.
The review window keeps its baseline, evidence and outstanding findings.

In hosted Claude Code and Codex, a turn that owes no review normally ends
without checking background work. It still waits for this conversation's own
running subtasks and unresolved landing conflicts, so a later landing stays in
the review. Other background work, such as a development server, does not hold it.

For example, if a subagent starts a build and waits, neither the parent stopping
nor the build exiting means the change is ready. The subagent can still act on
the build result, and the parent can still act on the subagent's response.
Review runs after those turns settle. Completion notifications can resume the
parent where supported. If the provider cannot wake it, prompt it to process
the results and finish the work. The next eligible turn checks readiness again.

An inbox send or accepted steer alone does not prove that the parent processed
a managed subtask result. If a session still lists an outstanding result (for
example, after Escape discarded a queued Pi notification),
ask the assistant to use `SubtasksInspect` on that task ID and finish the work.
This gives it the result without resending an uncertain notification.

The gate rechecks before capturing the workspace, before invoking reviewers and
before accepting their assessment. If tracked work resumes, an outdated result
does not count as a verdict. No fixed delay or cached idle count can establish
readiness. These checks depend on what the host can observe; they do not detect
arbitrary external editors or untracked detached processes.

### Passing-review confirmations and follow-ups

Within the **same passing-review confirmation/follow-up loop**, Primary,
hosted Claude Code and Codex, and every InPlace adapter require new
originating-session/task **captured reviewable activity** under either
evidence method. A tool call paired with sibling, process or other workspace
drift is not enough. Missing evidence alone does not trigger review.

A recognized write remains eligible if its outcome is indeterminate. Where
existing operation-specific evidence establishes that an in-workspace write
changed nothing, including an identical rewrite or a failed no-op, it does
not rearm review. An actual edit or observed outside-workspace write still
qualifies. Native tool status alone is not a write observation; a reported
write target is not proof of a content change. An empty patch alone does not
prove a no-op. For example, Claude Code may omit a diff; the gate can compare
the original and updated text returned by `Write` without retaining the old
text. A Codex file-change status without comparable before-and-after evidence
leaves the outcome unknown.

Workspace-only drift, including churn confined to
`.pi-review-gate/checkpoints/`, keeps the identifiable prior pass. Primary emits
an attribution warning only when changes are detected after that pass: they
could not be attributed to the running model and were not subject to further
review. An unchanged confirmation or already-reviewed changes alone produce no
attribution warning. This is not a path exclusion or a claim that those files
cannot need review. A genuine new captured reviewable edit by the same
session/task still requires review. So does a relevant new observed outside-root
mutation candidate; no proof of an external file diff is required.

Tool capture remains best effort. Missing, unsupported, or incomplete observations
are not proof that no activity or effects occurred: retain the available evidence and
disclose its limits. They introduce neither a snapshot-only fallback trigger nor a new
blocking requirement for this post-pass rule. This tightening does not change initial
or new-window reviews, `needs_changes` corrections, existing capture/integrity failures,
manual review commands, or isolated `execute` review and landing. It adds no setting,
cap, serialization, storage relocation, or requirement to make a no-op tool call.

### When automatic review fails

An unexpected error while preparing or settling an automatic review is not a
verdict. The gate reports the failure without approving the work or clearing
outstanding findings. If Pi already recorded feedback in memory before a
later save or delivery failed, the notice distinguishes that from a review
that never reached a verdict. Check the review state and delivery before
resending anything. A failed save does not prove durable delivery.

The reviewer's configured timeout still applies. A reviewer that times out
returns a reviewer error, not a user cancellation or an excuse to switch
evidence methods. Snapshot capture has its own budget and fallback policy.
The provider hook deadline below applies only to hosted review, not to Pi.

## Automatic review of hosted native sessions

A hosted native Claude Code or Codex sidebar row can opt in to automatic review
of its own top-level turns, using the same **Primary reviewers** set as Pi's
automatic primary review. Each provider has its own toggle in **Review**
settings — **Automatic primary review (Claude Code)** and **Automatic primary
review (Codex)**, stored as `review.primaryClaudeCodeEnabled` and
`review.primaryCodexEnabled` ([Configuration](configuration.md)). Both default
Off, and a row launched with its toggle Off is exactly the row it was before
this feature: no hook, marker, artifact, or argument is added. Managed subtasks,
delegated execution, and the provider's own approvals are unchanged either way.

This is automatic review, not an enforced gate. The provider still decides when
a turn ends. An unreviewed turn never counts as a pass. If the provider never
sends a hook, the host cannot report an outcome for a request it never saw.

**How one turn is reviewed.** When a row starts with its toggle On, the host
arms two blocking command hooks for that launch only: `UserPromptSubmit` and
`Stop`. Each hook invocation runs a short relay that authenticates to this
host's local status broker with a token issued for that one launch — a token
separate from the status observer's — sends one bounded request, and waits for
the host's answer. Then:

- On `UserPromptSubmit` the host opens or continues the conversation's review
  window. The submitted prompt becomes the request the reviewer checks the work
  against. **Tools only** arms without a snapshot on a prepared capture route
  with an exact prompt or turn identity. The workspace method uses Pi's
  checkpoint capture. An eligible checkpoint failure warns and honors
  [snapshot-failure fallback](#snapshot-failure-fallback); Off allows the turn
  unreviewed. A later prompt does not capture a baseline over work already done
  in that window.
- On `Stop` the host first applies the
  [automatic review trigger](#automatic-review-trigger): the row must have reported
  tool activity since the preceding review. A Claude `Bash` label or Codex
  command category counts as activity, not evidence of a write. The host checks
  the conversation's managed subtasks alongside the provider's own work.
  Subtask work that landed in the row's workspace follows
  [Landed changes](configuration.md#review-layers-and-the-legacy-activereviewers-import),
  as in Pi.
  An empty Claude Code task list does not override a known live agent waiting
  to resume. Codex checks its tasks and shells afresh instead of trusting
  the last displayed counts. While any are active, a notice explains the
  [deferral](#waiting-for-background-work). No reviewer
  runs, and the baseline and pending changes stay in the review window. If
  the host cannot verify either count, it blocks review with a notice rather
  than assuming the work is finished. At the first eligible `Stop` after all
  that work settles, the configured primary reviewers review the accumulated
  change since the baseline. If snapshot evidence fails at settlement, On allows a
  Tools-only fallback with explicit coverage limits; Off warns and does not
  run a substitute reviewer. **Tools only** and the fallback still need
  evidence of a change in addition to the activity and background checks. An
  identified write attempt is enough; a missing result is disclosed. An initial
  fallback review without detailed observations needs independent evidence of a
  change and tells the reviewer what is missing. A failure alone neither starts
  a review nor restarts an existing review-response loop.
- A `pass` continues the turn once with the passing transmission, so the model
  sees the confirmation, as it does in Pi. `needs_changes` continues the turn
  with the reviewer's findings as a correction, under the same
  [correction cap](#corrections-guidance-and-the-correction-cap) and
  repeated-feedback rule. At the cap, on repeated no-progress feedback, and on
  a reviewer error, the reviewer's output is still delivered to the model, as in
  Pi, with automatic correction deferred and a notice that says so. A reviewer
  that produced no verdict at all delivers nothing: the turn ends with a
  reviewer-failed notice and the change stays unreviewed. The host also tells
  the user when review is skipped for lack of a new qualifying tool call while
  earlier feedback remains unresolved, and warns when it detects unattributed
  changes after a pass. Notices appear through the provider's own hook message.
- On a hosted native row, the next prompt into a capped window marks the capped
  feedback sent and resets the correction budget, with a notice to the user.
  The repeated-no-progress rule still applies, and prompting after that kind
  of deferral does not reset the budget.
  The gate excludes marked managed notifications and peer messages. Claude
  Code can also fire `UserPromptSubmit` for automation, such as a scheduled
  prompt. If the provider reports it exactly like typed input, the gate cannot
  distinguish it from your prompt and it can renew the budget.

**Review evidence.** The reviewer sees the user's prompt, the provider's final
answer, and the evidence the host could establish. The staged Claude Code
review hooks and the owned Codex relay can supply bounded, redacted observations
from the bound conversation. Missing events or phases do not prove nothing ran.
A native Claude Code or Codex child can have its own tool observations. When
the provider establishes that relationship, the child’s calls carry a separate
identity. The parent’s assignment, the launch, and the returned result are
different evidence: a successful launch says nothing about whether the child
completed its task. In hosted primary sessions, a recognized write by an
attributed native child counts toward the parent’s review under either
evidence method, even if the parent only reads the result. If the reviewer
requests changes, a child’s correction counts even when the parent only waits.
After a pass, a fresh child edit can require another review, but a
launch, a read, or a proved in-workspace no-op cannot. The parent’s `Stop`
still owns the review. A Review Gate subtask that received its own review is not
reviewed again by replaying its internal calls. For example, the hosted Claude
Code hook retains the assignment and handles for a managed `SubtasksStart`
call and a status summary, not a second copy of the worker transcript. It
withholds managed failure diagnostics that could contain worker data.

A tool result reports success, failure, a declined approval, or “not reported”.
An interrupted or still-running shell command has no confirmed final outcome. If the host can
establish only the tool name, call ID and outcome, the record says “payload
not captured”. It is a claim to corroborate from other evidence, not proof of
missing work. A result that might belong to the previous exchange cannot
supply a missing start for the next one. A message typed into a busy Claude
Code turn, or into the continuation after a
`needs_changes` correction, re-submits that turn's own prompt identity; it
joins the open review window instead of discarding the turn's observations.

Direct edits carry the provider's own diff, inside or outside the workspace and
under either evidence method. Claude Code supplies patch hunks, except for a
notebook edit, which keeps the old and new cell source. Codex supplies a
unified diff for an update and the whole text of an added or deleted file; a
change that failed or was declined is labeled as proposed, not applied. Large
file text and diffs keep both ends with a marked gap. Missing or unreadable
parts are identified separately. If a Claude Code edit returned no patch,
the absence of a diff does not mean nothing changed. Redaction reads the diff
as plain text, so it can occasionally hide a neighboring diff marker or miss
a value on the line after its key. The
provider's claim is not independent proof of what is on disk.

**Tools only** does not certify a snapshot or review unobserved workspace
changes, and is unavailable where capture support or scope cannot be proved.
An eligible fallback on a proved capture route uses Tools only for the rest of
that conversation while fallback remains On, without changing saved settings.
A delivered correction continues in the same evidence mode unless you change
the Primary method. A configured `pi`
reviewer is resolved against the host's Pi model scope when one is configured
(`--models` or `enabledModels`), as in Pi; with no
scope configured Pi resolves no model at all, so no `pi` reviewer resolves. A
reviewer configured in `externalAgents` still resolves without a Pi model scope;
when nothing resolves, a turn that would otherwise be reviewed stays pending and
gets the same "no configured reviewer is currently available" notice a Pi
session gets. A turn that earns no review stays quiet.
Reviewer changes in **Review** settings apply to an open window by its next
reviewed `Stop`. Saving a different **Primary evidence method** in the
owning host's sidebar applies to open review windows without waiting for
another prompt. This includes a remote save on that host. Edits made outside
the host are detected at the next prompt or `Stop` that reads the settings.
An assessment already in progress keeps its inputs; the change applies when
that assessment settles, before the next one.

**When a turn ends unreviewed.** The host cannot hold a turn the provider has
already ended. A turn ends without review when:

- the hook times out — the provider waits at most one hour, and the review
  itself stops after about 55 minutes and reports the turn as not reviewed;
- the user interrupts the turn, or a provider error ends it, since neither
  provider runs `Stop` then;
- Claude Code stops honoring `Stop` continuations after its own default cap of
  eight in a row with no tool call in between (Claude Code's own setting
  configures that cap);
- the provider's own policy withholds the hooks (for example Claude Code's
  `disableAllHooks`, sideload or workspace-trust policy, or an untrusted Codex
  hook).

If a review hook disconnects while waiting, the host cannot tell from that
alone whether the user cancelled. It reports the interruption through the
next available hook reply in the same conversation. That notice is for the
user, not a prompt to the model. There may be no such reply if the session
ends. A hook reply is not an acknowledgement that the provider displayed it.

**Session lifetime.** Resuming the same verified provider conversation in the
same workspace restores its pending primary review, even after host restart.
A different conversation, provider or workspace never inherits it by reusing
a sidebar slot. The host stores the review sidecar and raw checkpoints under
`session-host/primary-review-<digest>/` in the agent directory, separately
from managed execution recovery. Git checkpoints retain their original pins.

The next review keeps the request, collected evidence, baseline references,
findings and remaining correction budget. Restart does not count as a pass,
confirm delivery of feedback or authorize another correction. Tool events
are saved asynchronously; a crash can lose observations not yet written.
A saved window cannot establish what ran while the host was down. If the
host cannot verify the saved state or its owner, it reports the gap rather
than replacing the window. If the recovery directory itself is unavailable,
the host warns and reviews only the current run using temporary storage. It
cannot certify earlier work.

**Changing automatic review while a session is running.** Off stops automatic
review at the next review hook. Switching back On works on the next hook if
the session started with review hooks. A session launched without them needs
a relaunch: saving a setting cannot add a plugin to a running Claude Code
process or change the launch arguments of the Codex backend. Relaunching does
not override provider policy, hook trust or conflicting hook configuration.

Local sidebar Review settings report counts by provider after a toggle change
and when you reopen Reviewers. **Active** means the current session has already
sent a review request and can apply the setting at the next hook. **Awaiting
first review hook** means hooks were prepared but the host has not seen a
request yet. **Relaunch required** means this session lacks the integration.
These are not verdicts or guarantees that the provider will run a future hook.

**Corrections stay subject to native approvals.** A correction is a model turn
like any other, so the provider's own permission and approval rules still apply
to it. A provider's automatic approval reviewer can decline an edit that goes
beyond what the user originally asked for, which is the same situation as Pi's
own tool protection: approve it in a separate prompt, or relax that protection
for the change.

**Claude Code.** The hooks arrive as one additional, review-only `--plugin-dir`
per launch: a temporary directory the host creates (private where the platform
allows) and removes with the row. The host never adds a second `--settings`, so the operator's own settings
layer is untouched, and hooks from the operator's own configuration keep
running alongside.

**Codex.** Review is available only on the owned route, where this host runs
the row's app-server backend. The two hooks are added as
`-c hooks.UserPromptSubmit=…` and `-c hooks.Stop=…` to that backend only; the
interactive client never receives them. Each hook runs a small stable script
kept in this host's state directory
(`session-host/native-review/codex-hook/` under the Pi agent directory; a
`.cmd` file on Windows), so the hook definition does not change between
launches, workspaces, or upgrades. Codex requires a user to trust a new hook
once: the hooks-need-review panel appears when the row starts, and trusting
there is remembered by Codex itself. The host never writes Codex's trust
records and never bypasses hook trust; until the hooks are trusted Codex does
not run them, and the row is not reviewed. A row is not armed when the
operator's own `-c`/`--config` already sets the whole `hooks` table or
`hooks.Stop` / `hooks.UserPromptSubmit` (either spelling), because one of the
two would silently replace the other. The host's two `-c` entries are appended
after the operator's own `-c` tokens, so on a review-armed owned backend they
replace a `UserPromptSubmit` or `Stop` the operator defined in a Codex
configuration file: those two hooks do not run there, while every other hook
event and every other operator setting is unaffected. A Codex row this host does
not front with its own backend gets no automatic review. On Windows, a Node or
package path containing `%` or `!` cannot be named in the script, and that row
is not armed.

### Native tool-evidence acceptance

Use an [owned inactive candidate stage](native-sidebar-agents.md#trying-one-in-an-owned-inactive-stage)
and a synthetic workspace. The focused test suites exercise the Linux socket,
macOS socket, and Windows named-pipe and loopback fixtures in CI; that is
separate from live acceptance with the actual provider, native UI, and an
authenticated account. For live acceptance, record the exact candidate commit,
OS, Claude Code and Codex versions, and a separate outcome for each provider.
Use only operator-approved authentication, review the exact Codex hooks through
its own trust UI, and do not copy credentials into the test workspace or bypass
the provider's approval or trust checks.

For each provider, use a fresh native row and an ordinary prompt that makes a
harmless file change and runs both a successful and an intentionally failing
check. Inspect the actual review bundle: the check inputs, results, and failure
are attributed to this row's root window. Witness a distinct marker in an
excluded row or earlier window before checking that it does not appear in the
target bundle. Use a synthetic credential value to test
redaction. Verify a read-only or no-tool response does not by itself trigger a
review, and that an incomplete record does not claim no tool ran. Repeat under
**Tools only**, then with an owned workspace fixture that causes a review
checkpoint to fail, comparing fallback On and Off. Record whether the failure
occurred at arming or settlement; for settlement, first verify that arming
succeeded. Check the actual review basis and the user notice separately from
the model-facing verdict or feedback.
On Claude Code, also type a follow-up message while a tool-using turn is still
running and verify that the reviewed bundle keeps the turn's calls from before
and after it. In an orchestrating row, verify that a `SubtasksMarkClean` call
and its status summary appear in the bundle. Check that a third-party MCP
call with available arguments and a result retains safe details and reports
any omissions.
Verify observable review and provider settlement before disposing of the staged
workspace; do not publish raw tool output, session histories, or credentials as
acceptance evidence.

## Review evidence methods

**Tools + workspace changes** remains the default for the independent **Primary
/ top-level**, **Isolated worktree**, and **InPlace** rows. Enter cycles to
**Tools only**. The canonical `review.evidence.primaryToolOnly`,
`worktreeToolOnly`, and `inplaceToolOnly` booleans remain `false` by default
(`true` selects **Tools only**). “Workspace changes” means
whole-workspace snapshot/diff review evidence. Both methods retain bounded tool
calls/results, observed file content and per-file tool-observation diffs,
task/assistant context, and reviewer read access. They do not disable review,
change operating mode, select reviewers, or remove construction, checkpoint, and
landing requirements. Tool-only omits only filesystem/Git review snapshotting,
which can include outside-writer changes; bounded tool/path/content
observations, targeted candidate capture, and reviewer read-only inspection
remain available. It is not a sandbox or a prohibition on reading files. The
[Evidence methods menu](settings.md#evidence-methods) owns staging and apply
timing.

### Inspecting tool history

Both methods use the same history. Start with `REVIEW.md` and the numbered
invocation’s `evidence.md` for the latest activity. The overview selects recent
events, failures and write operations. Its length is not a retention limit.
Successful Pi reads and searches are recorded too. Recording discovery,
collaboration, image or sleep operations does not classify them as writes.

For a particular pass, read `toolSegmentCount` from its `evidence.json`. Use
that many entries from the start of `toolHistory.segments` in the bundle's
`manifest.json`. Each entry gives a bundle-relative index path and the exact
event number ranges in that segment. Later passes add segments without
rewriting earlier ones. A reviewer error leaves the unassessed operations
in the retry overview. In a `tool-events.json` index:

- Search by tool name, path, `observationId`, `childAgentId` or outcome.
  Read a page by line range: each event occupies one line starting at line 2.
- To find text, search both this pass's indexes and the files they reference
  via `detailPath`. A diagnostic may appear only in a referenced file.
- Look up a sequence number and follow `relatedSequence` to its matching
  call or result when the provider supplied a usable ID. Read `detail`,
  `summary` when `detailIsSummary` is true, or the bundle-relative
  `detailPath` for a large payload. A preview is not the full result.
- When `summaryFrom` replaces `summary`, the retained detail alone is enough
  to reproduce the preview. Use it verbatim for `detail`, collapse whitespace
  runs to one space and trim for `text`, or parse and compact the JSON with
  `JSON.stringify(JSON.parse(detail))` for `json`. A prefixed mode such as
  `error:text` adds `error: ` to the resulting preview. For the actual status
  use `outcome`, not the preview. The original detail keeps exact spacing and
  line breaks. Distinct previews stay in `summary`.
- If a question captured a call before it finished, search the newer indexes for
  its number in `relatedSequence`; the earlier index does not change.
- For example, find the failed check in the earlier pass, inspect the end of
  its log, then look up the rerun in the new segment. For file versions, use
  that pass’s `artifacts/index.json`; each `artifactPath` is relative to its
  invocation or exchange. Identical bytes share one file within the bundle.

There is no 200-event cutoff. Input and result details are individually
bounded. Oversized text keeps the beginning and end and identifies the omitted
range. An unavailable field or an unsafe file identity cannot be reconstructed.
Known secrets are redacted. Image evidence can include paths, requests and
result or failure details, but not image bytes. A path is not a historical
copy of the image.

Command output loses terminal formatting before redaction. For example, a
coloured directory name no longer hides a test count on another line. If a
hosted relay still has to reject a stream, look for a notice such as
`[stdout omitted: 898 characters]` on the result. Pi and worker recorders
remove stray controls individually and keep the remaining text. A successful
exit does not mean all output was captured. Redirected output is not part of
a tool result unless a tool returns it.

For `SessionSend`, compare the outgoing message in the call with any incoming
`peer_message` entries in the receiving session's history. For example, if a
session asks a Windows peer to test build 12345 and the reply says build 1234
passed, the reviewer can see the discrepancy. A reply is a peer's report,
not a locally observed test, human instruction or approval. Sending does not
prove anyone read the message. Pi records the incoming custom message at
consumption; hosted Claude Code and Codex record confirmed handoffs, not
prompt echoes. A handoff before a hosted review interval opens waits in
memory for the same live target. A restart or target change before it attaches
can lose that report. `SubtasksSend` is recorded on the sending worker only. Message
text uses the same size limits and best-effort secret redaction as other tool
evidence. Do not rely on redaction to remove every sensitive value.

Tool-only review follows supported observed calls, their retained
content/results, and associated task context rather than treating every
filesystem difference as an agent edit. For example, a supported tool edit to
`SCRIPT` remains review evidence while an independent generator updates
`REPORT`. The reviewer receives the retained `SCRIPT` content/tool evidence, not
a claim that the worker authored every changed file. After a pass, independent
`REPORT` additions alone do not retrigger tool-only review without new observed
changes. A new observed edit still requires review; a summary alone is not proof
of a change or a passing verdict.

Automatic Primary tool-only review, including snapshot-failure fallback, needs
reviewable change evidence: retained changed content, a recognized write
operation or an outstanding correction requirement. Neither the evidence
method, a snapshot failure, an assistant summary, an ambiguous command nor
truncation alone runs a reviewer. Explicit requests and reviewer questions keep
their existing requirements.

This is a narrower evidence basis, not perfect authorship or universal
side-effect coverage. Adapter events can be missing, unsupported, bounded, or
truncated; `run-as-binary` supplies no structured tool events. Missing or
unavailable observations must not block review of eligible work: present as much
retained evidence as collected, disclose adapter and capture limits, and let the
reviewer assess clearly provenance-labelled claims and context without promoting them to
observations. Missing observations are not proof of clean work or no effects.
Shell commands and observations are not a verified diff of every effect they may
cause. Snapshot omissions and tool observation limits remain explicit, and a
tool-only pass does not attest that unseen files, network/API effects, or
concurrent writers were reviewed. InPlace review stays post-hoc: it cannot
prevent or roll back writes or external effects.

Applying Primary **Tools + workspace changes → Tools only** resets the collected
evidence and exchanges with a prominent warning. The review window keeps its
request, accepted direction, prior review history, outstanding findings,
correction obligations and pending deliveries. The reset is not approval of
earlier edits. Automatic snapshot-failure fallback never performs this reset.
**Tools only → Tools + workspace changes** retains accumulated
evidence and takes a new snapshot baseline, so it does not reconstruct earlier
snapshot coverage. Unchanged settings, other-scope edits, navigation, and Cancel
do not reset Primary evidence. Workers capture the applicable evidence and
fallback policy at firing/queue admission: each new task in `SubtasksStart` or
`SubtasksAdd` captures the current live choice independently; scheduled tasks
capture it at actual firing/admission, not schedule creation. Already queued and
running tasks retain that policy through corrections, retries, and
continuations. Later Add tasks capture the then-current live choice without
reconfiguring in-flight tasks. This pins evidence policy only, not all routes or
reviewer selections.

### Snapshot-failure fallback

Each review checkpoint has one elapsed time budget, **five seconds** by
default. Set `reviewCaptureTimeoutMs` at the top level of the configuration
to change it. Enumeration, ignore rules, reading content, integrity checks and
publication share that budget. If it expires, capture stops, waits for pending
work and cleanup to settle, and warns that capture timed out. No partial or
late result becomes a baseline. This is a snapshot failure, not user
cancellation. The deadline does not limit reviewer runtime, execute wave-base
capture or isolated worktree creation.

When capture stops because of a timeout or cancellation, it kills any Git
process it is still running and waits up to 60 seconds for that process to
stop. If it does not, for example because it is stuck on a failing disk or
network mount, the review reports `cleanup_unconfirmed`. This is not a snapshot
failure: fallback does not run, the attempt is not retried automatically and
nothing is marked as reviewed. If an interrupt runs into this while
stopping a worker, the interrupt is reported as failed rather than acknowledged,
and nothing is merged.

The same wait applies when a Git command that captures, compares or removes a
review checkpoint is stopped by its own time or output limit. If the command stops, its ordinary error is
reported and cleanup runs as usual. If not, the result is `cleanup_unconfirmed`,
and the checkpoint's pin and temporary files are kept because Git may still be
using them.

The optional parent checkpoint update after a worker lands uses one budget
across both the review window and its active exchange. A timeout leaves both
original checkpoints and evidence offsets intact. It does not undo the landing
or shorten mandatory ownership, recovery or cleanup checks.

An isolated worktree worker's review compares two snapshots: one taken before the
worker starts and one taken when each review begins. If either times out, review
does not fall back while Git can still produce the exact patch from the wave base
commit to the candidate commit. Each review round
acquires that patch again under its own budget, after checking the candidate and
its review alias. When only the later snapshot timed out, the next round takes it
again. The review is labelled **Tools + workspace changes** and names
the missing snapshot. Changes that are not in the candidate commit, such as
Git-ignored files, are then visible only through retained tool observations. If
the patch is unavailable, the fallback setting below applies.

For in-place workers, the budget limits acquisition, not total startup time.
After capture settles, the worker saves the selected outcome to `baseline.json`
before execution. A successful capture saves the snapshot. A timeout saves
only a small record identifying Tools only (fallback On) or review disabled
(fallback Off). This mandatory recovery write is outside the budget. A failed
write still blocks dispatch: a continuation must know how the task started.

`review.evidence.snapshotFailureFallback` is an independent setting. It is
**On** when absent; an explicit `false` (**Off**) stays Off and is never
rewritten.

These rules apply when review cannot capture, verify, compare, or advance its
checkpoint evidence. A damaged or mismatched record is not evidence: it is
neither used nor deleted without ownership proof. A later capture cannot replace
the original before-state for work that already happened.

With fallback **On**, an eligible review that supports Tools only uses the
retained observations and supplied context instead. It is labelled **Tools only
(snapshot-failure fallback)** and identifies missing snapshot coverage. An
initial automatic review can run without detailed observations only when
independent evidence shows a change. The reviewer is told that observations are
missing and that summaries and supplied context are claims, not verified actions
or evidence that nothing happened. Primary Pi and hosted native rows follow the
same [automatic review trigger](#automatic-review-trigger).
A checkpoint failure by itself does not start a review, including on a chat-only
turn or in a response loop. It does not override an unresolved finding or
establish that background writers have stopped.

With fallback **Off**, a prominent warning names the failed operation and its
reason and says the affected interval was not reviewed. Work can continue
without a Tools only substitute or a pass. At Primary turn start the local
warning prerequisite is unchanged. An unreviewed start is not re-armed over
work from that turn. When review is required for ordinary isolated landing, a
worker can finish and keep its verified candidate, but cannot land it unreviewed.

Release and cleanup failures are separate from review evidence. They warn and
leave the record for later inspection or cleanup. They do not replace an
otherwise valid verdict, make a review fail, or turn cancellation into review.

Every actual fallback emits a prominent warning identifying the failed operation,
its reason, and the originating context, and labels the reviewer input
with the actual **Tools only (snapshot-failure fallback)** basis and failed
snapshot coverage. A Primary evidence warning is a local warning-level notice to
the user only: it is never sent to the model as a custom message, steering, or
follow-up, and never starts a model turn. Worker fallback warnings keep their
existing delivery to the worker's implementing model. Evidence and user/model
provenance stay truthful; a worker fallback is not presented as Primary
activity. A settings description, log entry, or optional notice is not a
substitute for this actual-use warning. Fallback neither approves the work nor
creates a snapshot-equivalent verdict: the configured reviewer still has to run
and return a usable result under the ordinary gate.

In Pi, Primary normally acts as **Tools only** for the rest of the session after
the first actual fallback: later turns do not retry snapshot capture or repeat
the warning. Reviews stay labelled **Tools only (snapshot-failure fallback)**.
This runtime state does not change the stored preference or menu value.
`/review-clear` (which also discards the current review window) or a new session
lets the next prompt try snapshots again. This session state does not apply
while fallback is Off. A verified Git-to-raw transition can instead keep a file
snapshot for later work without claiming snapshot coverage of the lost interval.

Worker fallback is not sticky: when the captured worker policy prefers
snapshots, retry snapshot capture on later review cycles and continuations,
warning prominently on each actual fallback. A later successful baseline cannot
fabricate coverage before it existed or discard retained current-work tool
evidence, including when the first baseline was unavailable. Missing structured
observations do not block degraded review; the evidence and limitations must
remain explicit as above.

Fallback cannot substitute tool history for durability. Proven cancellation,
reviewer execution errors, isolated construction, candidate checkpoint
staging/verification, recovery ownership, and landing failures keep their
ordinary behavior. An operation shared with recovery or landing may still need
to succeed for those independent purposes, even when it also supplies review
evidence. See [Recovery](recovery.md#review-evidence-failure-and-fallback) and
[Security model](security-model.md#review-evidence-is-not-a-durability-bypass).

### Manual exercise in an inactive candidate

Use a disposable synthetic workspace and an inactive candidate build, never the
extension, config, or sessions serving an active conversation. Prepare a
separate candidate tree with its dependencies and shipped scripts available as
described in [Development](development.md#build-and-test-commands). Launch Pi
directly from the synthetic workspace with an explicit candidate entry and
disposable settings, rather than using the persistent launcher:

```bash
HOME="$sandbox/home" PI_CODING_AGENT_DIR="$sandbox/agent" \
  PI_REVIEW_GATE_CONFIG="$sandbox/review-gate.json" \
  pi --no-extensions --extension "$candidate/dist/src/index.js" --no-session
```

Here `$sandbox` and `$candidate` are your own disposable absolute directories.
Create the sandbox directories and a test config first; configure only the
worker/reviewer resources intended for this exercise. Do not copy credentials or
production session state into it. Execution/review steps require the selected
harness to be available and authenticated; menu-only checks need no model call.

1. Open **Reviewers → Evidence methods** and verify the three scope rows default
   to **Tools + workspace changes**, with the separate **Snapshot-failure
   fallback** row **On**. Stage a change, navigate Back/Escape, and verify it
   has not applied yet. Root Escape applies only for this session; reopen and
   Cancel a different draft to confirm the earlier session-only choices survive.
   Save or nested Ctrl+S persists them to the disposable config.
2. Accumulate Primary evidence, then apply Primary **Tools + workspace changes →
   Tools only** and verify the actual reset warning. Reapply unchanged values,
   change only another scope, and cancel a staged Primary change: none resets
   it. Apply **Tools only → Tools + workspace changes** and verify evidence
   remains with a new snapshot baseline rather than claimed retroactive
   coverage.
3. With Primary **Tools only**, have the agent make a small supported tool edit
   to `SCRIPT`, while an independent generator outside the agent's observed
   tools adds to `REPORT`. Inspect the reviewer input for retained `SCRIPT`
   content/tool evidence and honest provenance. After a pass, let only the
   generator add more to `REPORT`: a no-change agent response must not cause
   another review solely for that addition. Then make a new observed edit and
   verify review runs again.
4. Repeat the `SCRIPT`/`REPORT` exercise with a new isolated execute worker and
   a new InPlace worker, selecting only the corresponding evidence row each
   time. Use only the synthetic workspace for InPlace: its writes happen
   immediately, with no rollback. Change the live setting while a task is queued
   or running and verify corrections, retries, and continuations retain its
   admission policy. A later Add captures the new choice independently; a
   scheduled task captures at actual firing/admission. Verify missing structured
   observations permit review with retained evidence and disclosed limits,
   without claiming clean work or no effects.
5. In a controlled test setup that induces only a review checkpoint evidence
   failure, compare fallback Off (warning and unreviewed continuation) with On (tool-only review plus the
   actual origin-correct warning and reviewer disclosure). Include a first
   Primary and first InPlace baseline failure before work. For Primary, verify
   the warning is local only (no model turn), a chat-only, no-change or read-only
   response runs no reviewer, and later turns make no capture attempt until
   `/review-clear` or a new session. For workers, restore capture and verify
   later cycles/continuations retry snapshots without losing retained tool
   evidence or inventing earlier coverage; each repeated actual worker fallback
   must warn again. Use only owned disposable records to exercise a damaged
   review baseline. Verify it is not used or removed. A fault in construction,
   recovery checkpoint verification, or landing is not a fallback exercise.

## Tool-derived file evidence: coverage and limits

Tool observations supplement the workspace delta; they do not establish
authorship. An observed edit to `SCRIPT.sh` can select that file without
selecting independent `REPORT` files written in the same workspace. The default
workspace comparison still includes those reports as changes since the baseline.
Excluding them from that comparison is not the behavior of tool capture, and
neither a matching pathname nor a capture-time window proves that the session
authored every retained byte.

| Execution path | File evidence delivered to review |
| --- | --- |
| Primary Pi session | The native `tool_call` hook pre-captures recognized mutation candidates; `tool_result` retains outcomes, including errors, and bounded post-tool content for tool-only or fallback review. Snapshot mode also uses the frozen workspace checkpoint; tool-only uses retained observations instead of a whole-root comparison. |
| Isolated execution worker | Construction, candidate checkpoints, and landing remain verified independently. Snapshot review uses the candidate-tree diff; tool-only review consumes supported structured observations and bounded candidate content. Adapter transcripts remain inspectable artifacts, not a substitute file-evidence producer. |
| In-place worker | Snapshot review uses the launch-to-current workspace delta. Tool-only review uses supported Pi RPC, Claude Agent SDK, and Codex app-server observations, including bounded in-root and outside-root candidate content. Adapter pre-state is unverified: after-turn observations are not exact diffs or authorship proof. |

The common producer is `src/evidence.ts`; primary hooks live in `src/index.ts`,
isolated candidate review in `src/execution/wave-worker-lifecycle.ts`, and
in-place observation/review wiring in `src/execution/inplace/`. Adapter
observation contracts live in `src/execution/types.ts` and
`src/execution/adapters/`. The [executor evidence index](subtask-evidence.md) is
a separate read interface over retained artifacts, not an additional
file-evidence producer.

### Supported observations

- Native `write` / `edit` path arguments and ApplyPatch envelope paths (including move
  destinations) are mutation candidates. Literal shell output redirects and simple
  `tee`, `touch`, `rm`, `mkdir`, `cp`, and `mv` spellings are best-effort candidates,
  not execution receipts. Attached output redirects are recognized; command-like text
  inside quoted data must not select files merely because it contains `touch` or `rm`.
- Pi RPC observation records preserve UTF-8 path bytes across transport chunk
  boundaries. Claude pairs results with recorded tool-use inputs; Codex forwards
  supported command, file-change, and MCP items. Their available shapes and the
  common extractor still limit which effects can become file candidates.
  Arbitrary MCP tool arguments are not assumed to describe filesystem mutations.
- An observed outside-root address that is changed by privacy redaction or retention
  truncation must not be used to read a different file. The sanitized event remains
  evidence and the unavailable path observation is disclosed; it is not a verified
  missing file or a clean effect. Safely retained addresses can still receive bounded
  after-turn content under the existing in-place policy. Generic adapter arguments
  remain bounded and redacted evidence, not inferred filesystem targets. Omitted
  fields, values, nested data, or unsupported reflection are explicitly incomplete
  evidence. A new recognized write advances the review revision even beyond
  the retention limit. Capture incompleteness alone neither advances it nor
  proves an absence of effects.
- Failed calls remain evidence. ApplyPatch can successfully edit one file before
  a later operation fails; the earlier file change must survive review capture.
  An overall error is neither proof of no effects nor proof that every requested
  target was touched.

### Remaining uncertainty

Shell candidates are lexical hints, not a shell interpreter: conditional
branches, command substitutions, variables, cwd changes, recursive or
multiple-operand commands, interpreter scripts, and PowerShell-specific syntax
may be missed or over-selected. For example, `false && printf x > REPORT` names
a target but does not write it; an independent later writer can still change
that candidate. Relative targets after `cd` may resolve differently from the
collector's original cwd. Neither situation licenses an authorship claim or a
universal command-side-effect guarantee.

Candidate comparisons and outside-root after-observations occur later than the
tool operation. Another writer can replace the same path before collection, so
retained current content need not equal the bytes written by the observed
operation. Symlink snapshots retain link identity/target spelling rather than
automatically following write-through mutations to target bytes.
Binary/oversized/unreadable content, observation limits, unsupported tool
contracts, missing events, and the opaque run-as-binary protocol remain
limitations, not evidence of no changes. More accurate review evidence does not
replace input/worktree capture, checkpoint verification, process settlement,
recovery, or safe landing.

## Live browser during review

Automatic reviews, `/review-now`, and `/ask-reviewer` settle model work without
closing, pausing, or suspending the Pi session's browser. Page scripts and
permitted network activity can continue during review; a passing review is not
an attestation of zero browser resources or absence of later web effects. The
same session/tab handles work in later turns. Use `BrowserClose` to stop those
effects explicitly. Terminal session shutdown/replacement/reload still closes
browser resources. See [Interactive browser](browser.md#interactive-browser) for
limits and closure behavior.

## Reviewer execution

Pi reviewer histories also live in Pi's native session store. Each pass records its
native `session.file` in `reviewers/<id>/invocation.json`; histories are never copied
into immutable evidence or reused by another reviewer. They survive cleanup by default.
With `deleteSpawnedPiSessionsOnCleanup` On, existing cleanup points also delete their
associated native files; a retained bundle may then reference an already-cleaned file.

Every built-in Codex, Claude, and Pi review pass starts a fresh CLI session.
Correction context comes from the stable evidence bundle rather than accumulated
model/tool history, avoiding reviewer compaction across passes. Correction
reviewers begin with the original task evidence, latest correction exchange,
immediately preceding findings, and current files. Complete earlier history
remains available for targeted inspection but is not read by default.

Codex, Claude, and Pi reviewers receive a compact prompt pointing to the bundle's
`REVIEW.md` entry point and inspect the evidence with read-only tools. The generic CLI
adapter retains the inline prompt as a compatibility transport and also receives the
bundle path in `PI_REVIEW_GATE_BUNDLE_DIR`. Read-only enforcement per adapter is owned by
the [Security model](security-model.md#read-only-enforcement).

Codex starts in its `read-only` sandbox and receives a native output schema on
the initial turn. A local no-op sandbox preflight detects platform sandbox
startup failures before a model turn is spent.

Reviewer output is parsed strictly first; a narrow fallback recovers the same schema
when a model emits an actionable non-passing result with unescaped multiline Markdown.
A passing verdict is never accepted through repair. Sandbox startup failures remain
explicit reviewer errors rather than being mislabeled as verdict-schema failures.

Reviewer passes and `run-as-binary` executor runs retain stdout and stderr up to
100 MiB per stream for diagnostics; the Pi, Claude, and Codex executor adapters
retain stdout up to 100 MiB but cap retained stderr at 16 MiB. JSONL protocols
are decoded incrementally with separate bounded records, so protocol correctness
does not depend on display capture truncation.

## Reviewer direction policy

The reviewer treats orchestrator-provided task direction as authorized and
reviews concrete logic, regressions, security, API behavior, tests, and explicit
acceptance criteria. It must not request changes merely because an
implementation choice was not separately requested by the user. Targeted tests
are expected in delegated correction loops; absent an explicit task criterion or
a concrete cross-cutting risk, a full-suite run is a non-blocking
final-orchestration note.

Verdicts are proportional, whatever the task wording or the selected reviewer.
A finding blocks only when the delivered outcome fails the explicit request or
an explicit acceptance criterion, or has a material technical, safety,
security, or audit defect. Insufficient, incomplete, or truncated evidence for
the required outcome can still block. The form, wording, or length of the
worker's or agent's final report or summary (not documentation or other
deliverables), and extra read-only verification, are non-blocking when the
outcome is met and evidenced, unless an acceptance criterion makes that form
the deliverable.
Behavior required by a subtask's
[harness worker contract](delegated-execution.md#harness-worker-contract) is
never a finding by itself. A wrong or incomplete report gets a request for a
corrected report, not re-execution; re-running completed work is recommended
only for a named evidence gap.

## Corrections, guidance, and the correction cap

`implementationGuidanceAfterCorrectionAttempts` controls when every review path
strengthens its request for concrete implementation guidance. The default is
`1`: reviewer responses are implementation-ready from the start, and after one
correction attempt the next automatic review, `/review-now`, or `/ask-reviewer`
first verifies historical findings against the current workspace. For only those
problems it independently confirms still remain, it explicitly requires a
concise prose defense plus a concise, directly applicable implementation diff
showing exactly what code the reviewer expects for the finding to pass. The diff
may be as complete as necessary and does not have to be minimal. Genuinely
non-code findings require exact actionable steps and a defense of why they are
sufficient. This guidance stays inside the structured response's Markdown
`guidance` field and is rendered under the review's Guidance section; the
Summary, Issue, and Recommendation fields keep their existing formatted layout.
The presence of prior feedback is not treated as proof that the correction
failed. Set the value to `0` to apply this conditional verification and
concrete-guidance requirement on the first review. There is no separate disabled
value; use a threshold higher than the configured correction budget to prevent
threshold escalation while retaining the normal implementation-ready prompt.

Reaching the automatic correction cap does not hide reviewer information. The
complete pass is transmitted with correction classified as deferred.
Your next prompt in that capped top-level window, such as “Fix the remaining
issue”, authorizes correction in Pi, hosted Claude Code and hosted Codex. The
window keeps its findings and evidence and gets its full configured correction
budget again. Reaching the cap does not accept or checkpoint the changes.

In Pi, `/review-continue` does the same without new instructions. It sends a
compact authorization referencing the already-delivered pass. To discard the
window and start over instead, use `/review-clear`. The hosted Claude Code and
Codex interfaces do not offer these Pi commands.

The gate does not renew the budget for input it can identify as a background
notification, subtask completion or model-generated follow-up. Pi uses
interactive prompts, not extension or RPC input, for this decision. A prompt
does not reset a separate deferral for repeated feedback with no progress.
Subtasks still stop at their own cap.

That deferral stops automatic correction when a review repeats the same findings,
the files are unchanged and the correction turn made no progress. A successful
read or search is not progress in Pi or hosted Claude Code. A failed one is, and
so are shell commands and writes. For hosted Codex, this check uses a signal sent
when a tool starts, which carries no result, so every reported tool call counts
as progress.

## User input during automatic review

A user message takes priority whether you queue it or send it immediately.
When the gate can see that input is pending, it waits to review. If an
assessment is already running, it interrupts that assessment, not the agent's
turn. Your message remains ordinary guidance, not a correction. The next
eligible review covers the outstanding work and the new request against the
original baseline. An interruption is not a pass. Once a verdict is recorded,
new input does not cancel it or its feedback. This rule does not change how
peer messages, task notifications or manual reviews work.

The gate can act only when the host reports input:

- Pi 1.10 can delay the input event until review finishes. In the standard
  interactive editor, the gate also observes submission through Pi's editor
  callback. It does not replace another extension's editor or infer submission
  from keystrokes. A custom editor, slash command or RPC prompt may not give
  the gate an early signal.
- Codex 0.179.0 acknowledges steering while a Stop hook is held, but keeps
  Tab-queued input inside its terminal client until the turn ends. In that case
  review can finish before the gate learns about the message.
- Claude Code can report a queued message on the old prompt ID and run it
  under a new one. The gate checks the root transcript before attributing that
  work to the queued request. If verification fails, the gate leaves review
  pending and discards the buffered tool observations rather than assigning
  them to another turn. It reports the loss to you and the next reviewer.
  The next eligible review keeps the requests, earlier verified evidence and
  original baseline. A workspace diff can still show surviving changes, but it
  cannot prove who made them. **Tools only has no workspace diff:** actions
  seen only in the discarded buffer are missing from that review.

## Transmission

`implementing-model-transmission.md` and its JSON envelope record the prepared
message, gate verdict and individual reviewer results. A review record describes
the intended correction, pass, deferral or error response, **not** a receipt.
Later reviewers start with the immediately preceding record and consult older
records only when the latest correction evidence requires it.

Automatic feedback is queued with the verdict, then marked in flight before
dispatch. Pi records handoff to its messaging API (`delivery.json` in the
invocation bundle, or the session state alone if the bundle was removed
before recovery). On hosted Claude Code and Codex, the relay acknowledges
the exact response on the same connection after its write to the provider's
stdout pipe succeeds. The host saves that result in the conversation state,
not the temporary bundle. Neither confirms that a model read or acted on it.

- Unsent feedback can resume only in its original review context. A hosted
  retry needs a verified Stop for the same prompt or turn and exchange. It
  reuses the message without running another review or charging another cycle.
  A new prompt is not a destination for old feedback.
- Confirmed handoffs are not repeated. If a connection or process dies during
  dispatch without a durable receipt, delivery is uncertain. The gate reports
  that uncertainty at the next available opportunity and does not automatically
  replay the feedback. Check the review before requesting further work.
- A failed save cannot guarantee recovery. If the host cannot save a queued
  message or its dispatch attempt, it withholds that feedback on this hook.
  Hosted review without recovery storage remains run-local.

## Reviewer status and telemetry

Codex CLI, Claude CLI, and Pi reviewers stream bounded native lifecycle and
read-only tool activity into ordinary review status and delegated-subtask
activity views without exposing reasoning contents or reviewer output. Generic
CLI reviewers expose start/finish status because their protocol has no
structured intermediate event stream. Foreground automatic reviews,
`/review-now`, and reviewer-question commands show the active reviewer milestone
and elapsed time in the status line until the review completes or is cancelled.

Per-pass `review-telemetry.json` records prompt and stream bytes, tool-call and
tool-result volume, wall time, token usage, compaction events, and whether session reuse
occurred; it measures behavior without imposing a token budget. When supported by the
reviewer CLI, user-facing notices include a compact reviewer token summary, for example:

```text
review gate: passed (review tokens (this pass): input 1.2k (uncached 400, cached 800), out 340, total 1.6k)
```

For a Pi reviewer the summary adds up every model response in the pass, including
those before tool calls and retries. Replayed final events within one response
are counted once; a new turn or assistant response counts separately even when
its text and usage are identical. Tokens Pi spends on compaction summaries are not
included.

The Pi model adapter stores the extracted final review in `raw-output.txt` and
the capped JSONL stream separately as `raw-stream.jsonl`.

## Cancellation

The foreground
[pending-input popup](user-questions.md#shared-pending-panel-and-list) (question
or notice) owns Escape before review cancellation: it performs only the popup's
existing close, back, or native completion-dismiss action. An automatic or
command-driven review underneath continues unchanged to its real verdict. After
the popup closes, a separate Escape, even immediately afterward, cancels
normally. Pending input without a foreground popup does not suppress
cancellation.

The same ownership applies to the `/review-settings` transaction: while a settings
screen — a menu, a submenu, a reviewer/model choice list, the searchable tool picker, a
settings text field, or a settings confirmation dialog such as the one that gates enabling
browser YOLO — holds the foreground, Escape performs only that screen's existing back,
cancel, or apply-for-session action. It does not abort the review underneath, stop
its reviewer processes, discard its captured candidate or baseline, or change what that
running review was asked to review, and it still delivers its real verdict. Closing the
settings UI never waits for the review to finish, and a separate Escape after no settings
screen has the foreground cancels normally. A popup opened above an open settings menu
keeps its own Escape, and the settings menu owns it again once the popup closes.

Canceling a running review with Escape cancels the whole parallel review, even
if one reviewer has already completed. Escape is recognized in legacy terminals
(raw ESC) and in Kitty-keyboard-protocol / CSI-u and xterm `modifyOtherKeys`
terminals, where unmodified Escape arrives as `\x1b[27u`-style sequences; Escape
key-release events and modified Escape (shift/alt/ctrl + Escape) are ignored.
Partial results are discarded and are not transmitted. The numbered invocation
remains as a `CANCELED.md` tombstone stating that a review would have run there
but was canceled by the user, so pass order remains unambiguous. The next review
keeps the same evidence bundle but starts fresh reviewer sessions.

Cancellation also applies while checkpoint evidence is being captured, before
any reviewer starts. An interrupted capture is not a completed checkpoint, a
passing review, or a reason to switch to tool-only evidence. The existing window
and exchange baselines, retained evidence, and outstanding review obligations
stay open. The next prompt continues from those baselines with a fresh
cancellation signal and a new capture, so changes retained from the cancelled
turn remain subject to review. Owned Git capture processes must settle before
capture cancellation completes; unconfirmed process or checkpoint cleanup and
genuine capture failures remain visible and fail closed, even if cancellation
was requested concurrently.

When recovery establishes a completed checkpoint from an existing tool-only basis,
reversible rollback ends before invocation preparation can persist that checkpoint.
Cancellation after preparation retains the actual invocation's process-settlement
result, diagnostics, bundle reference, and completed checkpoint owner; it never
substitutes a no-reviewer cleanup result. Persisted checkpoint owners are retired
only after a successful durable save, so a failed later save cannot invalidate the
last saved baseline. Earlier tool-only evidence keeps its original coverage limits.

If the terminal input interception cannot be installed in the current context,
the extension says so once and points at the `/review-cancel` command instead of
failing silently. `/review-cancel` explicitly cancels whichever automatic or
command-driven review is currently active and immediately acknowledges the
cancellation request. Completion waits for the review run to return after
bounded teardown. It reports `reviewer processes stopped` only when the owned
reviewer launches have positive process-settlement evidence; when cleanup cannot
be confirmed, it instead reports
`reviewer process termination unconfirmed; cleanup uncertain; owned processes may remain live`.
The same distinction applies to Escape, `/review-now`, and reviewer-question
cancellation. A sent signal, a returned teardown promise, or root exit alone is
not confirmation. This does not strengthen process-tree termination guarantees
or extend teardown deadlines. Termination diagnostics remain on the cancelled
result and in `canceled.json`, without retaining partial reviewer verdicts or
copying reviewer content or private paths into the completion notice. With no
review running, `/review-cancel` reports that clearly instead of pretending to
cancel.

## Commands

- `/review-clear` discards the active or retained review window, including its
  baseline, request history, captured evidence, prior reviewer feedback, held
  correction feedback, and queued user input. The next ordinary prompt starts a
  fresh window from the workspace's current contents. It also ends a session's
  Primary snapshot-failure fallback, so that prompt's ordinary capture tries the
  configured snapshot preference again; clearing itself captures nothing. It
  does not revert files or override bundle retention: bundles continue to be
  retained or removed by the configured `retainBundles` policy, and
  already-retained bundles remain governed by that policy. Reviewer sessions are
  never reused between passes. If a review is currently running, cancel it first
  and then run `/review-clear`.
- `/review-now` requests an immediate review of the current state against the
  active window's baseline and evidence. It warns about active background work
  rather than waiting for it to finish. The workspace can still change; later
  changes remain eligible for automatic review. This does not bypass evidence
  checks. Its complete result is transmitted to
  the implementing model. A pass closes only after the implementing model
  responds without changing the reviewed state.
- `/review-pause` suppresses automatic and explicitly requested reviewer runs
  without stopping evidence collection. Each primary-model turn is still
  captured as a separate exchange, except that a turn starting while the
  previous turn's paused settlement is still finishing joins that turn's
  exchange, which then completes with both turns' evidence when the later turn
  settles. `/review-unpause` resumes reviewer execution;
  the next eligible turn reviews the accumulated changes and evidence.
  `/review-now` and `/ask-reviewer*` remain unavailable while reviews are
  paused.
- `/review-cancel` — see [Cancellation](#cancellation).
- `/review-continue` — see [Corrections](#corrections-guidance-and-the-correction-cap).
- `/review-gate-ping` is a read-only load check: it reports that the extension
  is loaded, the resolved reviewer set (or `none`), and whether reviews are
  currently paused. It changes no setting, captures nothing, and runs no
  reviewer.
- `/ask-reviewer <question>` asks the configured reviewer or reviewers an ad hoc
  question about the current work. It includes the current request context,
  changed files and patch when available, and the session evidence digest,
  including read-only tool-call activity and the primary agent's final summary.
  This makes it useful after planning-only turns as well as after edits.
  Immediately after a passing review, it can still use that passed window's
  patch and evidence; a regular prompt starts a fresh window instead. At the
  automatic correction cap it also includes the prior reviewer results, the
  deferred transmission, and any later `/review-continue` authorization from the
  same unresolved review window.
- `/ask-reviewer-interactive <question>` uses the same reviewer, session,
  evidence, answer formatting, two-stage interruption, and acceptance path, but
  opens the answer in an editable prompt first. Press Enter to submit it, edit
  it first if needed, or press Escape/Ctrl+C to clear it without sending
  anything. In the interactive Pi TUI the answer opens in the host's own
  main-prompt editor through the shared native editor field (issue #26), with
  the same native filesystem suggestions for first-line leading-`/` tokens
  (never slash-command items); on non-interactive hosts the public multi-line
  editor is used, and a host without an editing surface delivers the answer as a
  notice instead of staging anything.

`/ask-reviewer` uses a two-stage interruption when the implementing model is in a turn.
It first steers a hold instruction that tells the model not to call more tools or modify
more files. Any tool calls already issued in the current assistant batch may finish
before steering is delivered. Once that turn ends and its exchange is captured, the gate
asks the reviewer against the stable workspace and steers the resulting note into the
next model step. If another turn starts before that exchange is captured, the question
is refused with a retry notice instead of being asked against a changing workspace.
Escape remains available when an immediate hard stop is required.

Submitting either command accepts the question and the exact submitted reviewer
note into structured session evidence. Later automatic reviews, `/review-now`,
and reviewer-question calls in the resulting review window receive the
accumulated accepted Q&A, including preserved Markdown and fenced code. Clearing
the editor does not accept or record the answer. When a question follows a
passing review, its accepted Q&A is carried into the new review window created
for the submitted reviewer note without reusing the already-checkpointed file
baseline.

## Retained bundle layout

Retained review bundles include `REVIEW.md`, `manifest.json` with paths to the
current invocation, immutable `exchanges/<sequence>/` evidence, numbered
`reviews/<sequence>/` and `questions/<sequence>/` invocations, `sessions.json`,
per-pass `review-telemetry.json`, and captured before/after artifacts. Reviewer
outputs remain isolated under each invocation's `reviewers/<id>/` directory. A
canceled numbered invocation contains `CANCELED.md` and `canceled.json`
(including process settlement and any termination diagnostic) rather than
reviewer results.

Retention itself is governed by `retainBundles`; see
[Configuration](configuration.md#top-level-fields). Shutdown behavior and what
survives a restart are owned by [Recovery](recovery.md).