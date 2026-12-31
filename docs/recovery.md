# Recovery

This page owns crash recovery for landing manifests, session-scoped restart
recovery, executor retry and failover, and what shutdown preserves or removes.
Conflict resolution steps for the live gate live in
[Delegated execution](delegated-execution.md#conflicts-and-gates).

## Session-host roster recovery

The `pi-review-sessions` session host keeps one ordered sidebar roster in the
canonical Pi agent directory (`PI_CODING_AGENT_DIR`, otherwise Pi's ordinary
`~/.pi/agent`) and restores it automatically at startup from any launch
directory. Restoration is not process recovery: no existing or detached process
is discovered, adopted, or revived. Each remembered entry is restarted only when
a fresh saved-conversation listing admits that exact conversation in the exact
remembered workspace, and then as a new independently owned child. Entries that
are unsaved, missing, ambiguous, replaced, workspace-changed, unsafe, refused,
or never observed to have a conversation are not restarted and are never
replaced by a fresh session; they stay visible at their remembered roster
position as bounded error rows with a truthful reason until deliberately
removed, and activating one never changes the active input owner. A row that
never reported any conversation metadata stays remembered rather than
disappearing. Quit stops owned children without forgetting the roster, explicit
removal forgets exactly one entry, and exclusive ownership of the agent
directory is released only once owned shutdown settled with positive child-state
evidence. Malformed or unreadable roster state is reported and preserved
untouched, so a damaged read never erases a valid roster; a symlinked, FIFO, or
otherwise unsafe roster or ownership entry is refused without ever being opened
or read.

If a Claude Code or Codex managed-work handoff fails, shutdown reports the
failing stage and a bounded reason. Use that diagnostic to check the affected
row and storage before attempting recovery. A completed wave already absent
from the filesystem needs no deletion, even if its recorded temporary directory
has changed. Existing artifacts outside the verified cleanup scope are not
removed. Do not remove a host ownership record to retry while settlement is
unconfirmed; process silence alone does not establish settlement.

### Native managed-work restore

A restarted Claude Code or Codex row uses the same execution restore rules as
Pi. A recovery problem with a prior task does not remove the managed tool
catalog. Inspect the affected task by its original execution and task IDs; a
missing checkpoint or workspace does not permit continuation. The conversation
receives one [notification](delegated-execution.md#notifications-and-ui) for each
task that restore newly pauses, when the row has a working callback. The next save
removes references that restore verified no longer point to usable work. Restore does not delete directories
or take ownership of another conversation's artifacts.

If the sidebar reports that an owner record was preserved, keep the file in
`session-host/native-managed-associations/` under the Pi agent directory.
Check the reported restore stage: for a read failure, repair access or recover
the exact owner record; for a restore failure, check the exact task's execution
and wave artifacts, including whether the original temporary storage is still
mounted. Then restart and resume the same conversation in the same workspace.
Do not replace a missing checkpoint with another task's or delete an ownership
record to retry. Until recovery succeeds, a preserved owner record does not
confirm that newly admitted work can be restored after a restart.

### Session-host activity status recovery

Sidebar activity counts are live-runtime telemetry, never saved-conversation or
roster state. Loading a saved conversation creates a new owning runtime rather
than attaching to the former process; when that load admits or resumes no work,
its first successful loaded/Ready presentation reports known idle agent status
and zero background activity, and former counts, busy state, or unknown
telemetry are not replayed. Work that actually starts or resumes is tracked from
current lifecycle observations.

Independent recovery discards only the affected stale ephemeral telemetry
understanding and asks the owning client for its complete authoritative current
census from live sources. A healthy client re-establishes its actual zero or
nonzero value, including after repeated later episodes and without a new prompt,
task, manual refresh, or client restart. That live-source census is separate
from historical cleanup uncertainty, and an explicit source refresh re-observes
every source even when some are cached. Recovery is event-driven over one
bounded authenticated host-to-client request per attempt; it adds no periodic or
global polling. Durable task/group/review/recovery records, ownership/security
identities, and stop/remove safeguards are preserved, unreachable or incomplete
live evidence stays unknown, and recovery never coerces a status to zero, erases
a lost owner's retained state, restarts a client, purges a cache, or
reconstructs arbitrary destroyed source state. See
[Session host — Sidebar status and activity](session-host-alpha.md#sidebar-status-and-activity).

### Session-host Network storage refusal

An unsafe, unreadable, damaged, or missing-initialized Network document leaves
only Network unavailable; local sessions and the roster are unaffected. The
Network pane shows a fixed reason and mitigation, never defaults, and nothing is
reset or regenerated. An access-permission refusal can be repaired only through
the explicit confirmation in
[Repairing Network storage permissions](session-host-alpha.md#repairing-network-storage-permissions),
after which the host must be restarted. Retiring a possibly exposed key is the
separate
[manual identity replacement](session-host-alpha.md#manually-replacing-the-network-identity).

## Session-scoped restart recovery

The extension does not globally scan the filesystem for arbitrary landing
manifests at startup. Review and execution associations restore only when the
same Pi conversation and session file are resumed from the matching cwd. Review
and execution recovery state is scoped to the exact Pi conversation. The normal
restart flow — launching into a temporary/default session and then running
`/resume <session>` — loads the selected conversation in a fresh extension
runtime and restores only that conversation's integrity-checked sidecar state.
The temporary startup session is shut down and cannot leak its review window or
execution associations into the resumed session.

Pi 1.8.0 introduced deferred creation of a fresh session directory until the
first message; the managed Pi 1.12.0 runtime retains that behavior.
Review Gate prepares the directory confirmed by the live session so commands
can save state before any message, as on Pi 1.7.0. This does not create a Pi
transcript or let the sidecar writer create missing directories on its own.
If Pi already loaded the transcript, or Review Gate cannot verify fresh
storage and hold a stable directory for creation, it does not recreate the
missing storage and disables persistence for that session.

A failed session-sidecar publication attempts to remove only the unpublished
temporary file created by that write. Cleanup is best-effort: removal failure
never hides the publication error, and the previous committed sidecar,
pre-existing collisions, and other writers' temporary files are preserved.
Successful publication and restore are unchanged; this is not post-crash cleanup
of unknown retained files.

Restored state includes review baselines/evidence, pending model deliveries,
execution groups, operation bundles, task definitions, activity, commands,
incidents, checkpoints, and conflict gates. A live or uncertain owner blocks
another writer; a confirmed-dead writer can be reconciled into a freshly
reverified checkpoint before an explicit continuation. A stopped task with a
durable bundle ordinarily follows the guarded continuation path when its
recovery state is resumable; that continuation reconciles verified in-progress
or recovery-required landing manifests before allowing further source
mutation. A stopped task with a landing-eligible accepted checkpoint that has
not landed instead pauses for `SubtasksInspect` and an explicit
`SubtasksForceMerge`; it is not automatically requeued or rerun. Continuation
itself stays checkpoint-verified by default; the explicit `inPlace: true`
exception for a checkpoint staging or verification failure is owned by
[Delegated execution](delegated-execution.md#steering-continuation-and-failure-handling).

Pi and [hosted primary reviews](review-workflow.md#automatic-review-of-hosted-native-sessions)
restore pending windows separately from any execution recovery. They keep the
correction count and, when recorded, the window's original correction limit.
An unavailable checkpoint does not erase pending findings. The
[review evidence failure policy](#review-evidence-failure-and-fallback) applies
only after the review state and its conversation and workspace match.

Hosted Claude Code and Codex sessions append tool observations to their
current checkpoint instead of rewriting the full history for each call.
Recovery verifies the checkpoint and the ordered records that follow it.
If an interruption left the last append unfinished, recovery keeps the
verified prefix, reports a gap in tool evidence and requires a full save
before appending again. A damaged complete record still blocks recovery.
The next full save folds the observations into the checkpoint. Pi session
sidecars do not use this append format.

Restored review windows reconcile to the current reviewer configuration. The
persisted sidecar records which review settings produced it; when those settings
changed before the reload, the window continues with the currently configured
reviewers instead of blocking for a manual clear. The preserved baseline,
accumulated evidence, and completed history are never rewritten: historical
results keep the identity of the configuration that ran them, and resolvable
reviewers under the new settings review the same evidence. A label/count-only
notice reports the reconciliation (no prompts or secrets). The same
reconciliation applies in-session: saving new reviewer settings through
`/review-settings` immediately reconciles open review windows, so a window
frozen with an outdated or empty selection does not wait for a reload; an
in-flight review finishes under its original selection and later reviews use the
new one. Genuine corruption still fails closed during restore: integrity,
conversation, and cwd validation reject the sidecar before any state is applied.
Superseded-format sidecars are likewise never guessed at: persisted snapshots
predating the omission ledger fail restore with an actionable diagnostic while
the file is preserved untouched, and sidecars whose persisted review window
lacks the reviewer-selection digest likewise fail restore with an actionable
diagnostic while the file is preserved untouched (records without a review
window remain restorable).

Queued inputs from a review interrupted by restart are not reordered
automatically: use `/review-now` to finish the review and release them, or
`/review-clear` to cancel them (see
[Review workflow](review-workflow.md#commands)). Queued inputs recorded before
durable delivery tracking have no active delivery record, so they cannot be
released through `/review-now`; recovery notices identify them separately, and
their contents stay preserved until cancelled with `/review-clear`.

Manifests outside that exact restored association remain explicit recovery
operations through `recoverLandingManifest()`. A different conversation, session
file, or cwd never silently adopts them.

## Review evidence failure and fallback

The optional `review.evidence.snapshotFailureFallback` setting defaults **On**;
an explicit `false` stays Off. If capture, verification, comparison, or
advancement leaves review checkpoint evidence unavailable, On allows a
**Tools only (snapshot-failure fallback)** assessment of eligible work where
supported. The failure itself never makes a turn eligible. A
prominent warning names the failed operation and reason; the reviewer sees
the retained tool evidence and disclosed lack of snapshot coverage. With
fallback Off, the warning reports the work unreviewed; no Tools only substitute
or review verdict is recorded for it. This does not open the isolated landing
gate. See [Review workflow](review-workflow.md#snapshot-failure-fallback).

Never use a missing, damaged, or mismatched record as review evidence, delete a
record whose ownership cannot be verified, or take a new baseline over work that
already happened. A review-evidence failure is not proof that a recovery
checkpoint or execution record is usable. InPlace continuation still requires
its independently verified retained basis, including when there is no terminal
result. A failed selective parent advance does not supersede the before-state
or undo a completed landing. Failed release warns and leaves the record for
inspection or cleanup; it does not invalidate an otherwise valid review.

In Pi, an actual Primary fallback normally makes Primary act as Tools only for
the rest of the session: no later capture retries, and later Tools only turns
use their ordinary review triggers. To try snapshots again within the session, use
`/review-clear` (it also discards the current review window); the next prompt
captures once under the configured preference. A new session also resumes it.
Worker fallback is not sticky: when captured worker policy prefers snapshots,
retry capture on later cycles/continuations and warn prominently on each actual
worker fallback. A later successful baseline cannot fabricate earlier coverage
or discard retained current-work tool evidence. Missing/unavailable structured
observations do not block degraded review: show as much retained evidence as
collected, disclose adapter/capture limits, and permit assessment of clearly
provenance-labelled claims/context. Absence of observations is not proof of
clean work or no effects. A checkpoint failure alone never starts a review or
restarts a review-response loop.

When Continue recovers an interrupted worker turn, the reviewer sees a note
that observations from that turn may be missing. Earlier saved observations
remain available. Retained edits alone do not identify who made them. An
interruption during review of an already completed turn does not add this note.

The following remain governed by their ordinary fail-closed rules, not fallback:

- proven cancellation, active or unverified writers, and reviewer execution errors;
- isolated construction input capture and workspace identity checks;
- recovery and landing checkpoint staging, publication, integrity, and verification;
- landing, conflict gates, and landing rollback/recovery;
- session-state integrity and ownership failures.

An isolated capture used by both review and checkpoint/landing may still block because
its durable role cannot be replaced by tool history. Ordinary reviewer aggregation
is unchanged; fallback never converts an execution error into a verdict or suppresses
any reviewer's result.

Retained evidence keeps its truthful recorded basis. Workers capture applicable
evidence and fallback policy at firing/queue admission: each Start/Add task
independently, scheduled tasks at actual firing, not schedule creation. Live
changes do not switch already queued or running tasks through corrections,
retries, or continuations; later Add tasks capture the then-current live choice.
This does not freeze all routes or reviewer selections. For Primary, applying
**Tools + workspace changes → Tools only** deliberately resets the current
evidence with a prominent warning; **Tools only → Tools + workspace changes**
keeps evidence and establishes a new snapshot baseline, not retroactive
coverage. This is distinct from reviewer-selection reconciliation above. See
[Settings](settings.md#evidence-methods) for apply/save/cancel behavior.

## Crash recovery for landing manifests

When a wave landing is in progress, a recovery manifest is written atomically
under `<waveRoot>/landing/manifest-<txId>.json` before any filesystem mutations.
If the process dies mid-landing, the manifest remains in `in_progress` or
`recovery_required` state with backup artifacts preserved.

### Manifest location

Recovery manifests live in the wave root directory:

```text
<waveRoot>/landing/manifest-<uuid>.json
```

The wave root is the parent of the private bare Git repository created during
capture. Each manifest is scoped to a single transaction via a unique UUID.

The wave root's own capture record — `<waveRoot>/capture.json`, reloaded by
continuation, landing, and recovery — is published through the shared durable
atomic writer: the complete record is staged in an owned same-directory
temporary file, file-synced, and atomically renamed onto its final name before a
successful capture returns, so a reader sees either the complete record or none.
Directory sync stays best-effort, and a missing, truncated, mismatched, or
unsupported record stays refused rather than repaired.

### Recovery API

The `recoverLandingManifest(manifestPath)` function in
`src/execution/wave-landing.ts` recovers a crashed landing transaction:

```typescript
import { recoverLandingManifest } from "../src/execution/wave-landing";

const result = await recoverLandingManifest("/path/to/manifest.json");

// result.status is one of:
//   "recovered"       — all paths restored, manifest marked rolled_back
//   "manual_required" — concurrent modifications detected, artifacts preserved
//   "rejected"        — manifest invalid (wrong version, path escape, identity mismatch)
//   "terminal"        — manifest already completed or rolled_back; stale artifacts cleaned
```

### Recovery behavior

- **Source root identity**: Recovery verifies the source root's dev+ino matches
  the manifest. If the directory was replaced or moved, recovery is rejected.
- **Path confinement**: All destination, temp, and backup paths must reside
  within the source root. Path-escaping manifests are rejected.
- **Concurrent modifications**: If a destination was modified after the
  transaction installed it, recovery preserves both the newer destination and
  the original backup, marking the manifest `recovery_required`.
- **Idempotency**: Running recovery twice on the same manifest is safe. The first call
  restores paths and marks the manifest `rolled_back`; the second call cleans stale
  temps.
- **No Git mutation**: Recovery never invokes Git staging, reset, or apply
  commands. It only manipulates filesystem artifacts.
- **Artifact preservation on manual_required**: When recovery detects a
  concurrent modification and returns `manual_required`, ALL artifacts (temps,
  backups, destinations, directories) are preserved for diagnosis. No cleanup
  occurs until the user resolves the conflict.
- **Created directories caveat**: Post-crash recovery never removes
  `manifest.createdDirs` entries because the manifest is untrusted and there is
  no durable proof an empty directory was transaction-created. Harmless empty
  directories may remain after recovery. Live in-process rollback (during
  `executeWaveLanding`) continues removing its trusted in-memory `createdDirs`.

### Manual recovery steps

When recovery returns `manual_required`:

1. Inspect the manifest to identify which paths have conflicts.
2. Compare the current destination with the backup (original content).
3. Decide whether to keep the concurrent modification or restore the original.
4. Remove backup artifacts (`.pi-backup-*` suffix) once resolved.
5. Remove temp artifacts (`.pi-landing-tmp-*` prefix) if any remain.

## Executor retry, failover, and compaction

Executor failures are checkpointed to a protected recovery ref before bounded
retry (configured by the retry policy, see
[Configuration](configuration.md#delegated-execution-fields)). If same-executor
recovery is exhausted, a verified checkpoint may be handed to the next
lower-priority pool entry. That adapter starts a new native session in the same
isolated worktree, so different providers and CLI harnesses can take over
without pretending to share conversation state. Durable diagnostics include the
complete executor assignment history, and every failover is announced explicitly
in the activity stream; later turns — corrections, steering, pass confirmation,
and continuations — always follow the successor that actually served the
previous turn.

A persisted executor session is resumed only when the durable record proves
compatibility with the effective assignment: the recorded selection must match,
and for external agents — whose id is a mutable catalog handle — the id must
still resolve to the same adapter/command/model fingerprint recorded at session
creation. A changed assignment, an unverifiable legacy record (no recorded
selection or fingerprint), or a re-pointed agent id therefore starts a new
session from the verified checkpoint with an explicit announcement instead of
silently resuming an incompatible session.

Compaction is a lifecycle transition: an interrupted Pi session is reopened by exact
UUID, explicitly compacted through Pi RPC, and only then prompted to continue.

A Pi RPC correction can return to review only after its current run has an
authenticated settlement, Pi is idle with no queued messages, and tracked
background work has cleared. A shell status display or a missing PID alone
is not proof of settlement. If model settlement remains unproved when the
applicable model deadline expires, inspect the task's executor incident and
retained recovery state; the unfinished correction is not reviewed. Live or
unverifiable owned background work still blocks completion under the existing
ownership rules.

Non-landed results include the worktree, session, attempts, incidents, changed
paths, verified checkpoint, hashed artifact inventory, current bundle, and safe
next actions (see
[Delegated execution](delegated-execution.md#steering-continuation-and-failure-handling)).
A restarted task warns when its prior runtime configuration differs.

## Worker worktree branch-checkout damage

Worker prompts carry an authoritative workspace contract: a managed worktree is
a detached-HEAD worktree at a synthetic captured base (which already contains
the target workspace's uncommitted content), the task's named issue branch
belongs to the target capture/landing checkout, and
the harness owns checkpointing and landing. A worker that nonetheless checks out
a branch inside its managed worktree has its HEAD attached and, when the
branch's commit differs from the current commit, its tree reset to that branch's
committed state (same-commit branch creation changes only HEAD attachment);
checkpoint validation fails closed and blocks review or landing for that
worktree.

There is no unattended repair for this case. For a quiesced, identity-verified
worker with eligible retained work, an explicit `SubtasksForceMerge` can salvage
attached-HEAD content without an ordinary verified checkpoint; it still uses the
ordinary landing and conflict gates when applicable, requires manual inspection,
and asserts no review success. If that route is unavailable or refused, the
shipped orchestrator skill's recovery runbook documents verified,
current-capability manual salvage: verify the quiesced writer and worktree
identity, pin retained commits and stashed uncommitted content to create-only
refs in the wave's private repository, export the retained material for explicit
user-authorized manual application in the target checkout (read-only for the
worktree), and restore detachment without changing the working tree only when
attempting normal continuation. Detachment alone does not create, verify, or
revalidate any durable checkpoint, and content already destroyed by the checkout
is reported as lost rather than guessed at. See the shipped orchestrator skill's
recovery runbook (`skills/pi-review-gate-orchestrator/references/recovery.md`)
and [Delegated execution](delegated-execution.md#landing-and-source-preservation).

## What shutdown preserves and removes

The page cache is force-removed on session/application shutdown. Shutdown also removes
settled subtask wave roots, completed execution manifests, and review bundles. A
settled wave root stays if a Git process may still be using it, and a message names
it. If a Git process the application tried to stop is still running, shutdown
keeps all settled wave roots. This exception does not cover completed execution
manifests or review bundles. Only genuinely unlanded recovery checkpoints are
preserved for exact-session restart. Clean worktrees are removed after completion;
dirty or conflicted worktrees are preserved for
diagnosis ([Delegated execution](delegated-execution.md#landing-and-source-preservation)).

If a continued task's worktree is missing, it is recreated from the verified
checkpoint. A recreation or removal that did not finish is recorded, and that folder
is never used as it is: the next continuation removes it and starts again. If Git
refuses a removal and no tracked file is missing, for example because a new file has
just appeared, the folder is kept and used as it is. If Git may still be running in it, or the application stopped before Git's exit was known, the
continuation is refused. The message names the folder and a marker file,
`worktree-git-running.txt`, in the task's artifact directory. Once no Git process
uses the folder, delete that file and continue again.

Subtasks and review checkpoints also wait up to 60 seconds for any Git process
they had to stop, for example because it ran too long. If that process may still
be running, the step fails with `cleanup_unconfirmed` and nothing is retried. A
worktree that Git may still be using is kept, and while such a process runs, so are
the worktrees of other subtasks that finish. If Git may still be using a
temporary folder, the application keeps it and reports its path. If Git gets
stuck during initial workspace capture, look for the path in a separate Node.js
process warning, not in the capture error. Delete the folder only once no Git
process uses it.
These folders hold line-ending conversions, conflict merges, comparisons, salvage
indexes (`pi-review-salvage-*`), index checks (`pi-review-gate-index-*`) and ignore
matching (`pi-review-gate-ignore-*`). Index files in a review checkpoint's own folder
are kept there without being named.

Five cases differ:

- `SubtasksInspect` still answers. Its note on changed files says that a Git
  process may still be running, instead of listing the edits in the worktree.
- If a subtask's changes have already landed when its last checks or the removal
  of its worktree get stuck, it stays landed and shows a warning. Closing the
  session then keeps the subtask's folder and names it.
- If you steer a subtask while its review is running, the subtask continues with
  your instruction. It shows a `cleanup_unconfirmed` warning.
- Listing the files of a folder that is not a Git repository gives up as soon as
  its time limit ends, and removes its temporary folder. That folder holds only an
  empty repository, so nothing is lost.
- One check that Git is really gone, made just before a review commits its
  result, cannot stop waiting. It kills Git after 10 seconds, but the application
  is blocked until Git exits.

A salvage stops each of its Git commands after 10 minutes, and a conflict merge
stops after 5 minutes.

After any `cleanup_unconfirmed` result, the locks the subtask held are still
released, and other subtasks can start. That result alone does not stop the
subtask from being continued, except for the unfinished worktree described above.
This keeps one stuck process from blocking the repository, but new work can
overlap with it. Before you continue, check that no Git process is still using
the repository or the subtask's worktree.

## Explicit salvage of worker work without a checkpoint

Some failed tasks never produce an ordinary verified checkpoint: the executor
left the worktree on an attached branch, was interrupted before normalization,
or the operation ended in a failed critical state. A stopped execute task with
no verified checkpoint, such as after checkpoint staging or verification
failure, can instead be resumed through an explicit `SubtasksContinue` with
`inPlace: true`, but only while its retained managed worktree is intact, on a
detached HEAD, and passes the read-only in-place preflight (writer, task, wave,
HEAD, and landing-recovery safety — see
[Delegated execution](delegated-execution.md#steering-continuation-and-failure-handling));
an ordinary `SubtasksContinue` still cannot resume an unverified task, but an
explicit `SubtasksForceMerge` can still salvage an identified snapshot of the
worker's actual work — retained commits, staged and unstaged edits, and
task-created files — without requiring any ordinary lifecycle eligibility.

- **Source identification.** While the worker worktree is retained it is the
  authoritative source. After clean-worktree cleanup, surviving refs in the
  private repository are enumerated; a ref is a candidate only when part of its
  delta against the captured base is provably worker-created (proven by object
  identity against the target repository, not by branch name or timestamp).
  Because that repository is shared by every task of the group, a ref is
  selected only when durable checkpoint-failure incident evidence attributes it
  to this task, or when it is the sole candidate and no sibling task can own it.
  Otherwise the candidates are surfaced and nothing is transferred.
- **Attribution.** The captured base is synthetic and includes the target's
  uncommitted files, which no source branch can contain. A path present in the
  base but absent from the source's own history is a baseline-only file
  abandoned by the checkout — never an assumed worker deletion. When the source
  derives from the captured base, every delta is session-local; otherwise
  committed changes are attributed only when every commit that touched the path
  since the shared ancestor was created during the task's session. Ambiguous
  paths are excluded and reported.
- **What salvage does not do.** It captures without mutating the worktree or its
  index, asserts no review status, fabricates no normal checkpoint, publishes no
  continuation bundle for unverified work, changes no ordinary lifecycle state,
  and never auto-lands delayed work afterward. Forced-salvage provenance
  (source, transferred paths, and the baseline-only/ambiguous exclusions) is
  recorded durably on the task command and as an operation incident so the
  source evidence explains what happened to it.
- **Landing semantics.** The salvaged candidate lands through the ordinary
  tree-diff landing path: the same conflict gate, force-merge marker
  materialization, rollback protection, and manual-inspection requirement.
  Conflicting target content is preserved or materialized as markers — never
  silently overwritten. Forced-salvage provenance is recorded in every outcome,
  including a conflicted force-merge landing that transfers the non-conflicting
  paths.

The full product semantics live in
[Delegated execution](delegated-execution.md#explicit-salvage).