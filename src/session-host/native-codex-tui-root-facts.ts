/**
 * Owner-private, retained ordinary-fresh (or exact restored) Codex root facts.
 *
 * This module is a PURE closed-metadata state machine over the private TUI
 * relay's existing event union. It performs no I/O, starts no timer, opens no
 * socket, and retains no wire frame, payload, prompt, command, output, error
 * message, or event history. Its complete retained state is bounded: one
 * connection generation, one candidate/bound root id, one current root turn id,
 * one current rooted tool fact, one bounded provisional tool fact, one
 * withdrawal reason, the optional expected restored thread id fixed at
 * construction, and the closed identities of the CURRENT async question
 * queue (see below), which a live terminal retires, each tagged with this
 * source's own ingestion position so one held provisional terminal witness can
 * be applied to exactly the knowledge that preceded it.
 *
 * ## What "fresh root" means here
 *
 * A root is bound only when ALL of the following were positively observed:
 *
 * 1. the owned backend returned an EMPTY pre-attach loaded-thread census
 *    (`attestEmptyBackend`), the composite lease's own pre-TUI witness;
 * 2. one genuine native `codex-tui` initialize with
 *    `requiredHumanApproval === true` established the connection generation;
 * 3. exactly one initial non-helper, parentless, non-ephemeral
 *    `thread/start` response named candidate thread A;
 * 4. this same connection's FIRST own successful `turn/start` response named
 *    thread A (the relay's `turn-work-target`).
 *
 * Step 4 is required for a BOUND root: a start response alone is never treated
 * as a root selection. Steps 1–3 together form the owner-private FRESH
 * CANDIDATE binding: the `candidate` snapshot names candidate thread A only once
 * the empty-backend witness, the genuine connection, and exactly one initial
 * primary start are all positively known. It lets the owner start its read-only
 * status observation of A before the first prompt; it is not a root adoption
 * from history, a loaded list, a last success, prose, or the UI, and every
 * strict binding and withdrawal fence below still applies to it. A later bound
 * snapshot names the SAME thread A and connection, or the source withdraws. The
 * source publishes the CURRENT closed state only — never a replay of the events
 * that produced it — so a consumer that attaches during root execution still
 * sees the positively known current tool, and a consumer that attaches later
 * sees the same current state without reconstructing history.
 *
 * ## Fail-closed invalidation
 *
 * Withdrawal is sticky and never rebinds: a second genuine TUI connection, any
 * closed generation, any metadata loss (message or connection scope), a native
 * non-helper `thread/resume` or `thread/fork` BEFORE this connection's own
 * initial candidate (for restore mode's mirrored fences see "Exact restored
 * root" below), a parented or ephemeral resume or fork, an inexact resume, or
 * work on a thread other than the current candidate/root. A later primary
 * selection re-arms instead (see "In-session successor root"), and an opted-in
 * stream close of a selected thread is recoverable instead (see "Same-root TUI
 * reconnect recovery"). Positive native helper
 * traffic (the relay's own `native-helper` request-id classifier plus a
 * parentless/non-ephemeral start shape) is ignored and never withdraws an
 * ordinary root, because helpers are concurrent internals, not a selection.
 *
 * Withdrawal discards every retained root fact, so a withdrawn source can never
 * carry stale root state. It never stops the native relay, detaches its tap, or
 * touches the backend: observation loss is not transport authority.
 *
 * ## Attribution
 *
 * A root tool fact requires BOTH the current root/candidate thread id and a
 * canonical relay `toolCategory`. A missing or unrelated `threadId` is never
 * attributed, and a helper/child thread is therefore never labelled from the
 * root. The current tool is one scalar (the newest rooted start) with its turn
 * identity when the relay supplied it; a new root turn clears it, and a
 * completion from a different turn is rejected. This is current state, not an
 * activity log. One additional bounded provisional fact covers the provider's
 * ordering where a rooted item notification for the next turn arrives before
 * that turn's own `turn/start` response projection: it stays private until the
 * exact turn is confirmed, then becomes the current tool instead of being lost.
 * It is still one scalar and is never event history.
 *
 * The legacy server-request input request/response events are deliberately
 * ignored: the RPC lane's provider status remains their authority, and this
 * source adds no request map, reply, or control surface for them.
 *
 * ## Asynchronous question queue
 *
 * Asynchronous questions are not server requests, so no provider status flag
 * reports them. This source therefore keeps the candidate/root thread's
 * CURRENT async question queue as closed identities only: per asking item id,
 * its envelope turn id, the indices positively unanswered, the indices whose
 * proof a finite known cause made uncertain, and whether the item's own
 * question list was unreadable. No title, option, question, answer, or text is
 * ever retained. `asyncInput` states it:
 *
 * - `pending` while any own question is positively unanswered, even while
 *   other knowledge is uncertain. Collapsing or backgrounding the native
 *   queue, focus, tool completion, root idleness, new work, a backend
 *   user-message echo, and helper or foreign-thread prompts never clear it.
 * - An answered question leaves the queue only on the backend's committed
 *   native reply envelope naming its exact key (or its whole item), on this
 *   connection and this root thread; other questions stay pending. The TUI's
 *   own reply-envelope submission (and its acknowledgement or error) is not
 *   that commit and changes nothing.
 * - The native UI clears its unanswered queue when it submits an ORDINARY
 *   model prompt. On this connection's own non-helper `ordinary-input` for the
 *   root, every question held before that submission becomes UNCERTAIN, not
 *   none: a question still in flight toward the UI was not cleared, so which
 *   ones were dropped is unprovable. Its acknowledgement changes nothing, a
 *   question published afterwards is fresh pending proof, and with nothing
 *   held the knowledge (normally `none` for a first prompt) is unchanged.
 * - An unreadable committed user item, or a matching reply whose thread is
 *   unknown, likewise makes the questions it could have answered uncertain.
 * - Uncertainty is finite and RECOVERABLE: it names exact item indices, and a
 *   later committed reply on this root naming them (or their whole item)
 *   resolves them as soon as it arrives. With nothing else unresolved, input
 *   is `none` again before any terminal.
 * - A question item whose list could not be read in full is a PUBLICATION gap
 *   (its questions are unseen, so no reply to another question can prove
 *   none). A gap naming its item is resolved by that item's whole-item reply,
 *   or repaired by a later full read of the same item on its still-current
 *   turn (pending, or uncertain if something since could have cleared it). A
 *   gap that names no item stays on its turn, and an unattributed one on the
 *   root, until a live terminal: no unrelated item, reply, or idleness is
 *   treated as completeness. A gap for an already registered item is a replay
 *   the native UI ignores and changes nothing; the affected turn's other
 *   pending witnesses become uncertain. Gaps change no other fact.
 * - The native UI clears its WHOLE queue on its thread's LIVE turn terminal.
 *   A held confirmed turn's terminal retires that turn's questions (and any
 *   gap on that turn), while a turn-only gap alone never authenticates a
 *   non-current terminal. The current root turn's terminal is a complete
 *   queue boundary that retires every held question, uncertainty, and gap. A
 *   terminal for the unconfirmed provisional turn is not retirement proof: its
 *   held questions only become uncertain, and the slot keeps one bounded
 *   witness of where that terminal was observed. When that exact turn's own
 *   successful start is later confirmed, the stored terminal WAS the current
 *   turn's live terminal: everything held from before it retires at once,
 *   with no second terminal needed, while questions, gaps, and uncertainty
 *   first observed after it keep their own knowledge. The slot may hold no
 *   question at all: a turn-only publication gap on an unconfirmed turn takes
 *   the free slot only to carry this same witness, never inventing a question
 *   or count, and that terminal alone still leaves input unknown. Another
 *   turn's confirmation, slot replacement, or withdrawal drops the witness
 *   unused.
 *   A retirement is never an answer, and the terminal is one recovery path,
 *   not the only one.
 * - For a bound fresh root, an observed live start and terminal of a turn
 *   without an own start response can retire questions on that exact turn.
 *   It does not establish a baseline for questions from other turns.
 * - Only the first or the confirmed CURRENT root turn's questions are pending
 *   proof. Another turn's questions (the next own turn before its start
 *   projection, or an old turn's replay) occupy one provisional slot that makes
 *   input unknown until that exact turn is confirmed. A bounded window of
 *   recently retired turns rejects late replays outright, and a terminal for a
 *   turn this source neither holds nor knows as current retires nothing, so
 *   duplicates and late items never resurrect and stale terminals never rewind.
 * - Helper and foreign threads can neither add nor clear a question.
 *
 * ## Exact restored root (restore mode)
 *
 * A binder created with `resumeConversationId` B proves an EXACT restored
 * root instead of a fresh one. Absent that option the binder is exactly the
 * fresh-only binder above. Knowing B selects and publishes nothing by itself:
 * the candidate binding is named only when ALL of the following were
 * positively observed:
 *
 * 1. the same EMPTY owned-backend pre-attach witness;
 * 2. the same one genuine native `codex-tui` initialize;
 * 3. the first successful non-helper `thread/resume` whose request's own
 *    `params.threadId` (the relay's `requestedThreadId`), the response's
 *    `thread.id`, and the expected B are all the same id, with a parentless,
 *    non-ephemeral shape.
 *
 * It then publishes `candidateThreadId` B in the same candidate snapshot shape
 * as a fresh candidate, so the owner can save the identity and start its
 * read-only observation before any prompt. The first own successful
 * `turn/start` on B binds it exactly as a fresh A is bound. Every fresh fence
 * still applies, mirrored for the mode: before the exact restore, a primary
 * `thread/start`, any `thread/fork`, and a requested/response/expected
 * mismatch or a child or ephemeral resume shape withdraw permanently, as do
 * work on another thread, a second connection, metadata loss, and a closed
 * generation at any time. After it, a later primary selection is an
 * in-session successor root (#839) exactly as in fresh mode. Native helper
 * traffic stays ignored. Nothing is adopted from a read, a list, history, the
 * newest thread, or the UI. This module validates only that B is a bounded
 * opaque id; whether B is a well-formed provider id and belongs to the saved
 * workspace is the launcher's and owner's admission, not this binder's.
 *
 * The restored native UI starts a NEW, empty question queue and its history
 * replay never queues a question, so with no contrary live evidence a restored
 * candidate starts at `none`. Live questions on B can still precede the
 * candidate response (buffered live notifications, or a restored active goal
 * running a turn with no own `turn/start`). Because B is known in advance, once
 * the empty-backend witness and the genuine generation are known this source
 * PRIVATELY applies B's question, reply, gap, ordinary-input, and live terminal
 * metadata to the SAME bounded queue it uses for a candidate, publishing
 * nothing until the candidate proof is complete. A B question metadata gap seen
 * while that witness is still missing cannot be attributed exactly and becomes
 * the existing unattributed publication gap (unknown), never pending or none.
 * There is no second queue, history, timer, or ordering of its own.
 *
 * ## In-session successor root (#839)
 *
 * Once this connection's own initial candidate exists (fresh or restored),
 * the genuine TUI selecting another primary thread on the SAME connection — a
 * native non-helper `thread/start` (`/new`), an exact `thread/resume` whose
 * request's own `params.threadId` equals the response's `thread.id`
 * (`/resume`), or a `thread/fork` (`/fork`), each parentless and
 * non-ephemeral — RE-ARMS this source instead of withdrawing it: every retained
 * root fact is discarded at once exactly as a withdrawal discards it, and the
 * response's thread becomes the new candidate under the SAME connection
 * generation, empty-backend witness, and backend version proof. Its first own
 * successful `turn/start` binds it exactly as the first root was bound; every
 * fence above keeps applying to it. Each re-arm advances the published
 * `selection` epoch, so a consumer can tell a successor candidate from the
 * root it adopted. The genuine TUI disables `/new`, `/resume`, and `/fork`
 * while a turn is running and detaches the previous thread when it switches,
 * so a re-arm never overlaps the previous root's work. Re-arms are bounded per
 * generation; past the bound the source withdraws as before. Nothing is adopted
 * from history, a list, a read, or the UI, and a parented or ephemeral resume
 * or fork (a child or helper structure) still withdraws.
 *
 * ## Closed generation evidence
 *
 * When this source's own generation ends, the withdrawal also carries the
 * relay's own closed `closeReason` for it (for example `client-closed` when the
 * TUI ended its connection). It is lifecycle EVIDENCE only, never a claim that
 * the native session ended normally, and it changes nothing about the sticky
 * status withdrawal: no root or status is ever rebound. It is retained only
 * until this source ingests ANY later metadata event (a later connection, a
 * stray event, or a loss), which drops it and republishes, so an identity-only
 * consumer can tell "nothing has happened since the generation closed" from
 * "something did". A recoverable close (see "Same-root TUI reconnect
 * recovery") carries the same evidence, under the same rule, on its
 * `reconnecting` snapshot instead of a withdrawal.
 *
 * ## Same-root TUI reconnect recovery (opt-in)
 *
 * Upstream Codex reconnects its TUI by opening a NEW connection with a fresh
 * genuine `initialize` and then the native exact `thread/resume` of the thread
 * it had selected. Its stream ending (`client-closed` or `backend-closed`) can
 * precede, or never be followed by, a real child exit. A binder created with
 * `reconnectRecovery: true` therefore treats exactly that close as RECOVERABLE
 * when a named candidate (the whole candidate proof was known) or a bound root
 * exists; absent the option every close withdraws exactly as described above.
 *
 * - The recoverable close publishes the distinct temporary phase
 *   `reconnecting`. It names no thread, turn, tool, or input, and every
 *   callback/version read is `null`: all live status, question, tool, turn,
 *   activity, and stop evidence is discarded as for a withdrawal. Privately it
 *   keeps ONLY the exact selected thread, whether it was bound, the selection
 *   epoch, and whether a stop was outstanding (one pending epoch, no history).
 *   `connectionId` names the closed generation until a new genuine initialize
 *   is observed, then that pending generation. `closeReason` names the close
 *   only until any later metadata event, exactly as for a withdrawal, so a
 *   later owner `withdraw("generation-closed")` with nothing in between
 *   publishes the same withdrawn shape a non-recovering binder would have.
 * - Recovery requires a genuine initialize on a NEW connection, then that
 *   connection's first non-helper thread selection being a `thread/resume`
 *   whose request's own `params.threadId` and response `thread.id` both equal
 *   the kept thread, parentless and non-ephemeral. The source then returns to
 *   the phase it had (candidate or bound) on that same thread and selection,
 *   under the new connection generation and its own backend version proof,
 *   with no root turn, no tool, `asyncInput` `unknown` until a live terminal
 *   of an own turn provably begun after the resume (the successor rule below),
 *   activity `unknown`, and an outstanding stop (or, otherwise, `unknown` stop
 *   knowledge for the unobserved gap) until own work requested after the
 *   resume ("Corroborated idle continuity" below can recover activity and
 *   input, and clears the gap's `unknown` stop only for an attested complete
 *   close followed by an uninterrupted exact reconnect). Only own work whose REQUEST is ordered at or after the exact
 *   resume belongs to the recovered selection: earlier or unordered work binds
 *   nothing, publishes no turn or tool, and only makes activity unknown. Until
 *   such work confirms a turn, every question on the thread stays provisional
 *   (unknown, never pending), and a restored-bound root publishes a tool only
 *   for that confirmed turn. A tool start naming no turn is never attributed
 *   to the recovered selection, and a completion naming another turn never
 *   completes a recovered candidate's private tool. While reconnecting, stop evidence naming another
 *   thread is ignored (unattributable evidence still counts), and question
 *   evidence other threads published on the closed generation is dropped,
 *   while such evidence observed on the NEW authenticated generation before
 *   the resume is kept for that generation's later same-connection selections.
 *   Nothing from the closed generation is replayed.
 * - Any other primary start, resume, or fork on the new connection withdraws
 *   (`reconnect-thread-mismatch`), as do work before the exact resume, a
 *   second connection, metadata loss, and any non-recoverable close reason
 *   (including one of a connection that never initialized). Parented or
 *   ephemeral starts and helper traffic stay ignored. This module checks the
 *   exact id only; workspace and liveness admission stay with the owner, which
 *   must `withdraw` on the real child exit or lease settlement.
 * - A delayed event naming the most recently closed generation is ignored: it
 *   can neither restore nor rebind anything. An event of any other unknown
 *   generation withdraws as before. Reconnects are not counted; a pending
 *   reconnect whose own new connection closes recoverably simply stays pending.
 *   The successor re-arm bound applies per connection generation.
 *
 * ## Corroborated idle continuity (reconnect)
 *
 * An idle bound root whose TUI merely reconnected need not wait for a new
 * operator prompt to read `Ready` again, but idleness alone never proves it:
 * the closed gap is unobserved. Recovery of TURN and INPUT continuity — the
 * idle/`Ready` DISPLAY, and nothing else — therefore needs ALL of:
 *
 * 1. at the recoverable close, the bound root's own positively known display
 *    state: idle after exactly turn X's own live terminal (or X's terminal a
 *    resume anchor already corroborated on that generation) with async input
 *    `none`. X's id and the exact outcome O (`completed`, `interrupted`, or
 *    `failed`) of the terminal that ESTABLISHED that idle state are carried
 *    privately; a later conflicting terminal for X voids it (O is never
 *    replaced by the newer outcome). It carries whatever the stop
 *    knowledge: display evidence is deliberately separate from stop
 *    evidence, which is carried on its own (an outstanding stop as `stopped`,
 *    otherwise the gap's `unknown`) and never cleared by this proof. Any
 *    other doubt (busy, unknown activity, a question) carries nothing;
 * 2. the exact resume on the new generation reporting `threadStatus` `idle`;
 * 3. that generation's `resume-anchor-turn` (the genuine TUI's own read of
 *    the newest turn at that resume, from the item-free page only) naming
 *    exactly X with status exactly O. The provider's turn history is
 *    append-only, so work in the gap would have needed a turn newer than X,
 *    and an outcome other than O is contrary evidence;
 * 4. nothing contrary since the close: any lifecycle, interrupt, item,
 *    question, reply, or ordinary-input evidence naming the root or no thread,
 *    any non-helper own work or later selection, any server input request or
 *    response, any non-idle or unreadable root (or unattributed)
 *    `thread-status`, and any such delayed event of the closed generation
 *    voids the carried proof for good, as do a withdrawal, a re-arm, and an
 *    unrecognized resume status. The first anchor consumes it either way.
 *
 * Only then does the recovered root report activity `idle(X)` and end the
 * reconnect's queue gap, so input is `none` again: the native async question
 * queue is TUI-local and fed only by item frames on the TUI's own (tapped)
 * connections, the anchored page loads no items, and any question since the
 * close voided the proof. X's exact outcome O stays recorded, so a repeated
 * reconnect carries the same O. For an `interrupted` or `failed` O this
 * restores the display ONLY: the recorded `stopped` or `unknown` stop stays,
 * so callbacks stay withheld until positively ordered own work, exactly as
 * before the close. The recovered terminal is history, not
 * a live queue boundary: a question this generation publishes for turn X is
 * unconfirmed (provisional, so `unknown`, never `none`), an unreadable one is
 * a gap (`unknown`), and a replay of X's old terminal stays fenced by the
 * ended-turn record and the successor terminal rule.
 *
 * Stop knowledge is NOT recovered from provider reads: Codex offers no
 * stop-state read, an interrupt the backend rejects on an idle thread leaves
 * no turn-history trace, and a gap interrupt could travel on a channel this
 * source never sees (a bearer-authenticated relay generation that never ran
 * the genuine `initialize`, or a direct backend dial). The gap's `unknown`
 * stop recorded at the resume position therefore stays until own work
 * requested after the resume, EXCEPT for one positive continuity case, the
 * ONLY path on which a reconnect may re-arm callback delivery (O must be
 * `completed`; an interrupted or failed X never qualifies):
 *
 * 5. the closing generation's `generation-closed` carried the relay's
 *    `clientMetadataComplete` attestation (tap observing throughout, no
 *    metadata loss, orderly TUI EOF at a frame boundary, no unanswered
 *    request either way) and its userStop at the close was positively `none`
 *    (never the prior gap's `unknown`), so its whole client view proves no
 *    stop up to the close;
 * 6. no event at all arrived between that close and the next genuine
 *    initialize: the relay admits one generation at a time and every relay
 *    generation reports its close, so an intervening (possibly foreign)
 *    generation is always visible, and it ends the candidate. A pending
 *    generation closing before its exact resume ends it too, as does every
 *    rule in 4. The owned backend's capability is private to its owner and
 *    this relay; the extension itself never sends `turn/interrupt`;
 * 7. that next same-thread generation's genuine initialize was answered with
 *    the relay's `correlated` success (no client frame of any kind preceded
 *    it on that connection, nothing reused its id) before its resume, and it
 *    then satisfies 2–4 (idle exact resume, hence no live question or
 *    approval flags, and the item-free anchor on X with nothing contrary).
 *
 * Only then is the gap's `unknown` stop (and only that one: an explicit stop,
 * pre-resume stop evidence, or any later uncertainty stays) cleared to
 * `none`. A fresh idle or history read alone never yields `none`, and nothing
 * carries across a close the relay could not attest. That `none` covers only
 * the re-proved history: the first fresh root question (readable or not),
 * server approval or input request, or non-idle or unreadable root (or
 * unattributed) status revokes it for good, so the gap's `unknown` returns at
 * that event and also fences a callback write already under way, and so does
 * a root (or unattributed) ordinary-input submission, which may be pending or
 * rejected. Only positively ordered own work requested after the resume hands
 * the root back to ordinary live knowledge. A close whose relay reports
 * `forwardingIncomplete` (scanned bytes the peer may never have received:
 * dropped, failed, or still undrained at teardown) carries no
 * idle or empty-queue continuity at all, while its stop evidence still counts.
 * An explicit root stop a pending generation observes before its resume is
 * carried as `stopped` across that generation's close. Turn and input recovery
 * (and so `Ready`) never depends on 5–7 or on stop knowledge, so a repeated
 * reconnect still recovers them with the same exact outcome. A proof still
 * waiting for its anchor when the new generation
 * also closes recoverably carries forward without its no-stop candidate;
 * nothing else is carried. Without the anchor (another TUI version, an
 * unreadable or oversized page, an `excludeTurns: false` resume) recovery
 * stays withheld exactly as before.
 *
 * ## Callback root facts (#682)
 *
 * `callbackFacts()` is a separate, synchronous, owner-private read for the
 * callback composer ({@linkcode NativeCodexCallbackRootFacts}). It is NOT part
 * of the published snapshot: it never changes `current()`, never triggers a
 * `watch` delivery, and adds nothing to sidebar telemetry. It is `null` unless
 * this source is BOUND (the exact first own root above) and not withdrawn, so a
 * withdrawn generation can never be revived. `threadId` is the bound root and
 * `runId` is this source's own connection generation id.
 *
 * It is derived only from closed relay lifecycle projections attributed to the
 * candidate/root thread (or, in restore mode, the expected B once its witness
 * and generation are known). Sibling, helper, and child threads are ignored. A
 * projection with no readable thread may be the root's, so it counts against
 * the root (fail closed). Before any root thread is known, evidence naming a
 * readable thread is held per thread in a small bounded map; when the root
 * thread becomes known only that thread's entry is kept, and an entry evicted
 * on overflow is folded into the root's evidence instead of being lost.
 * Retained state is bounded and closed: one activity value, a window of ended
 * turn ids with their terminal status, two stop sequences per scope, and one
 * own-work request position. No payload or content is retained.
 *
 * - Activity `busy(turnId)` on a live `turn/started` for the root, or on this
 *   connection's own successful root `turn/start` whose REQUEST is positively
 *   newer than both the latest root lifecycle evidence and the latest own
 *   request. A reply for an older or unordered request, or one after which
 *   newer lifecycle evidence intervened, does not prove which turn is active
 *   now: unless it names the turn already busy, activity becomes `unknown`
 *   rather than a stale steer target or stale idle. It becomes
 *   `idle(lastTurnId)` only on a readable live terminal for EXACTLY that busy
 *   turn. A terminal for a turn this source never saw active while not busy,
 *   or an unreadable root lifecycle notification, makes it `unknown` until the
 *   next positively observed start or genuinely later own request. An ended
 *   turn never becomes busy again. Terminal replay identity is the exact
 *   (thread, turn) pair, so another thread's terminal never masks the root's.
 * - Stop knowledge is ORDERED by the relay's own strictly increasing per-
 *   generation `sequence`. Stop evidence is recorded at its event's sequence:
 *   `stopped` for this connection's own `turn/interrupt` naming the root
 *   (observed at its client frame, before it is forwarded) and for a root
 *   `interrupted` terminal; `unknown` for a `failed` terminal, an unreadable
 *   root `turn/completed` (it may have hidden a stop), an interrupt naming no
 *   readable thread, and a terminal for an already ended turn whose status
 *   conflicts with the one recorded (an identical replay changes nothing).
 * - Own work is this connection's own successful root `turn/start`, positioned
 *   at its REQUEST frame by the relay's `requestAfterSequence`, never at its
 *   reply. `userStop` is `none` only when every stop evidence sequence is at or
 *   before the latest own work request position: a reply that arrives after a
 *   stop, for a request sent before it, never clears the stop. A work target
 *   without request-order evidence proves no order and clears nothing, and a
 *   turn started by anyone else (for example a host queue start) never clears
 *   a stop. An evidence sequence that is not a safe non-negative integer is
 *   treated as never cleared. Missing evidence is never `none`.
 * - `callbackUserInterrupt()` (#1060) says whether a current `stopped` is
 *   positively the user's own interrupt: this generation's TUI sent a
 *   `turn/interrupt` naming the known root after its latest own work. An
 *   `interrupted` terminal alone does not say who ended the turn, and a
 *   reconnect does not carry the proof, so both keep `stopped` without it. It
 *   only names a reason for diagnostics; every gate reads `userStop`.
 *
 * ## Callback server input fence (#911)
 *
 * `callbackServerInput()` is a third owner-private read beside
 * `callbackFacts()`, equally unpublished: it never changes `current()`,
 * `asyncInput`, activity, display, or stop knowledge, and never wakes a
 * watcher. It answers whether the provider is waiting on the operator through
 * a server request (approval, elicitation, or tool user input) on the bound
 * root, from THIS relay generation's own typed `input-request` and
 * `input-response` metadata, which share the relay's synchronous per-
 * generation order with every other fact here (unlike an observer RPC read,
 * which travels on another socket). It is `null` whenever `callbackFacts()` is
 * `null`, and otherwise pairs the same `threadId` and `runId` with:
 *
 * - `pending` while any open request of this generation names the root, or
 *   names no readable thread (it may be the root's, so it counts against it);
 * - `unknown` for good on this generation once its request/response balance
 *   can no longer be proved: a duplicate open request id (one reply could not
 *   prove both closed), a reply naming no open request or another method (an
 *   unbalanced or foreign reply), an unreadable request id or method, more
 *   open requests than the bound retains, or the relay's own payload-free
 *   `input-uncertain` (an allowlisted request it could not key or retain, a
 *   reused open id, an unattributable malformed reply, or a reply naming no
 *   open backend request; the relay never projects those as `input-request`
 *   or `input-response`, so this source could not otherwise see them);
 * - `unknown` for good, for the root only, once a malformed reply named the
 *   one open root request it matched (same typed id and method): that request
 *   leaves the map, but its thread's closure stays unproved, and another
 *   thread's malformed reply never fences this root;
 * - `none` only otherwise.
 *
 * Requests are keyed by the relay id's text AND its JSON type: the number `7`
 * and the string `"7"` are two requests, each closed only by its own reply.
 * Retained state is a bounded map of open request keys to their closed method
 * and readable thread (never a question, option, or answer), a bounded set of
 * threads whose closure is unproved, a bounded set of threads answered on this
 * generation, and sticky flags. Requests naming another readable thread are kept only so their own
 * replies balance; they never fence this root. Attribution is evaluated at the
 * read against the CURRENT root, so a request seen before the root (or an
 * in-session successor, #839) was selected still counts once it names it. An
 * open request closes ONLY on the TUI's own reply to that exact id and
 * method (whether or not the reply carried an error), and only once that reply
 * reached the backend: the relay projects the reply when it scans it
 * (`forwardingPending`), and the request stays `pending` until the relay's
 * `input-responses-forwarded` receipt (its backend-bound write completed
 * without error) covers it. Ordinary input, own work, a terminal, an
 * async-question reply, or an observer status never clears it.
 *
 * A recoverable close retires the closed generation's request ids with every
 * other root fact (they never correlate a later generation's replies), but not
 * the evidence that operator input may still be open: each thread a still-open
 * request named is kept, callback-only, in the bounded set of unproved
 * threads, and the read stays `unknown` for good while the current root is in
 * that set. A request whose reply was scanned but never acknowledged as
 * forwarded before the close is still unresolved and kept the same way; one
 * whose reply was acknowledged is closed and carries nothing, whatever other
 * bytes the close reports dropped (`forwardingIncomplete` still governs only
 * display and stop continuity). A request naming no readable thread, an unprovable balance, or more
 * threads than the bound retains instead make every root `unknown` for good.
 * Nothing on a later generation clears that evidence: not the reconnect, not
 * positively ordered own work (which still clears the gap's stop as before),
 * and not a matched reply to a request of the new generation. Another thread's
 * attributable evidence never fences this root, and a close whose requests were
 * all matched carries nothing. Only a withdrawal (terminal for this source,
 * whose lifetime is its owned backend) discards it. A close with a request
 * still open never carries the attested no-stop candidate, but callback
 * balance uncertainty alone (an unmatched or malformed reply, say) never vetoes
 * an otherwise attested no-stop candidate: it is callback-only evidence and
 * independent of user-stop knowledge.
 *
 * ## Backend version proof (#682)
 *
 * `callbackBackendVersion()` is a second owner-private read beside
 * `callbackFacts()`, equally unpublished. It carries the stable version triple
 * the owned backend reported in its own response to THIS source's genuine TUI
 * `initialize` (the relay's `backend-initialize` projection, correlated by that
 * request's id on the same connection generation), paired with the exact
 * `runId` and bound root `threadId` `callbackFacts()` names at the moment of
 * the read. It is `null` whenever `callbackFacts()` is `null` (unbound,
 * withdrawn, a displaced or closed generation), when the response was an error
 * or carried no readable stable version, and for good once a second response
 * was projected for the same generation. It never decides whether a version is
 * supported; the owner does. No raw user agent is retained.
 *
 * `discoveryBackendVersion()` is the same recorded version paired with the
 * genuine connection generation only, and is the one read that needs no bound
 * root: it is non-null from the moment the backend's answer to this source's
 * genuine `initialize` was ingested (the relay ingests it before it forwards
 * that answer to the TUI) until a withdrawal, and `null` before that, after a
 * second answer, and whenever `callbackBackendVersion()` would be `null` for
 * any reason other than a still-unbound root. It names no thread, so it can
 * only ever gate discovery METADATA; it proves no conversation and admits no
 * call or delivery, which keep requiring `callbackBackendVersion()`.
 */

import type {
  NativeCodexCallbackRootActivity,
  NativeCodexCallbackRootFacts,
} from "./native-codex-callback-composition";
import {
  NATIVE_CODEX_TUI_RELAY_INPUT_REQUEST_METHODS,
  NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS,
  NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS,
  type NativeCodexTuiRelayGenerationCloseReason,
  type NativeCodexTuiRelayInputRequestMethod,
  type NativeCodexTuiRelayMetadataEvent,
  type NativeCodexTuiRelayRootEdgeNotice,
  type NativeCodexTuiRelayToolCategory,
} from "./native-codex-tui-relay";

/** Closed reasons a retained fresh-root observation becomes permanently unusable. */
export type NativeCodexTuiRootWithdrawalReason =
  | "backend-attestation-unavailable"
  | "backend-not-empty"
  | "generation-closed"
  | "metadata-unavailable"
  | "reconnect-thread-mismatch"
  | "restored-thread-mismatch"
  | "second-connection"
  | "second-primary-thread-start"
  | "thread-selection-advanced"
  | "work-on-another-thread"
  | "work-without-fresh-thread";

/**
 * Closed current state of the candidate/root's async question queue: positively
 * pending, positively none, or unknown. `chat-dismissed` is the same as
 * unknown for guards; only the running sidebar treats it as none.
 */
export type NativeCodexTuiRootAsyncInput = "none" | "pending" | "unknown" | "chat-dismissed";

/** Closed lifecycle of the retained source. */
export type NativeCodexTuiRootPhase =
  | "empty"
  | "connected"
  | "candidate"
  | "bound"
  | "reconnecting"
  | "withdrawn";

/**
 * The current rooted tool fact. `turnId` is the relay-supplied turn identity
 * when the provider named one; it is used to clear stale state and to reject an
 * old turn's completion, never as a root selector.
 */
export interface NativeCodexTuiRootToolFact {
  readonly itemId: string;
  readonly category: NativeCodexTuiRelayToolCategory;
  readonly phase: "started" | "completed";
  readonly turnId?: string;
}

/**
 * One immutable CURRENT snapshot. `rootThreadId`, `rootTurnId`, and `tool` are
 * present only after a strict fresh-root binding; before that they are absent,
 * never null or zero placeholders.
 */
export interface NativeCodexTuiRootFactsSnapshot {
  readonly phase: NativeCodexTuiRootPhase;
  /** First genuine TUI connection generation; the consumer's opaque fence. */
  readonly connectionId?: string;
  /**
   * #839: the in-session selection epoch of the current candidate/root, present
   * with a named candidate or a bound root once a successor re-arm advanced it
   * (see "In-session successor root"). Absent means this connection's initial
   * root (epoch `0`), so a source that never re-armed publishes what it always did.
   */
  readonly selection?: number;
  /**
   * Owner-private fresh candidate thread A, present only in the `candidate`
   * phase and only once the empty-backend witness, the genuine connection, and
   * exactly one initial primary start are positively known. Not a root.
   */
  readonly candidateThreadId?: string;
  /** Current async question queue state; present with a candidate or bound root. */
  readonly asyncInput?: NativeCodexTuiRootAsyncInput;
  /** Present only while bound. */
  readonly rootThreadId?: string;
  /** Latest own successful turn on the bound root. */
  readonly rootTurnId?: string;
  /** Current rooted tool state, present only while bound and positively known. */
  readonly tool?: NativeCodexTuiRootToolFact;
  /** Present only after a permanent withdrawal. */
  readonly withdrawal?: NativeCodexTuiRootWithdrawalReason;
  /**
   * Present only on a `generation-closed` withdrawal or a `reconnecting` phase:
   * the relay's own closed reason for this source's generation, and only until
   * any later metadata event is ingested. Evidence of how the connection
   * ended, never of intent.
   */
  readonly closeReason?: NativeCodexTuiRelayGenerationCloseReason;
}

/**
 * Owner-only attach seam exposed on a composite lease's ready value.
 *
 * `watch` synchronously delivers the CURRENT snapshot exactly once, then every
 * future change. It never replays stored wire events, and a second concurrent
 * watcher is refused (a no-op unsubscribe) because this source serves one
 * consumer generation. Unsubscribing removes only that watcher: it never stops
 * the relay, detaches the metadata tap, or touches the backend.
 */
export interface NativeCodexTuiRootFactsSource {
  current(): NativeCodexTuiRootFactsSnapshot;
  /** Private relay lookup, separate from the published status and callback proofs. */
  peerModel?(connectionId: string, threadId: string): string | undefined;
  watch(listener: (snapshot: NativeCodexTuiRootFactsSnapshot) => void): () => void;
}

/**
 * Owner-private synchronous read of the bound root's callback facts (see
 * "Callback root facts"). Separate from the published snapshot so existing
 * status consumers are unchanged.
 */
export interface NativeCodexTuiRootCallbackFactsReader {
  /** SessionSend only. The owner must independently prove workspace and provider idle for an initial wake. */
  peerStartupFacts?(): CodexPeerStartupFacts | null;
  /** `null` unless bound and not withdrawn. Never blocks and never throws. */
  callbackFacts(): NativeCodexCallbackRootFacts | null;
  /** Owner-private, payload-free proof of this exact live root turn. The same
   * signal is revoked on terminal, replacement or loss of lifecycle proof. */
  reviewTurnSignal?(threadId: string, turnId: string): AbortSignal | undefined;
  /**
   * #682: the owned backend's own handshake version for the CURRENT bound
   * generation (see "Backend version proof"); `null` otherwise. Optional: a
   * reader without it proves nothing. Never blocks and never throws.
   */
  callbackBackendVersion?(): NativeCodexBackendVersionProof | null;
  /**
   * #682: the owned backend's own handshake version for the CURRENT genuine
   * connection generation, with no root required (see "Backend version
   * proof"); `null` otherwise. Discovery metadata only. Optional: a reader
   * without it proves nothing. Never blocks and never throws.
   */
  discoveryBackendVersion?(): NativeCodexBackendDiscoveryProof | null;
  /**
   * #911: the bound root's server operator-input state on the CURRENT relay
   * generation (see "Callback server input fence"); `null` whenever
   * `callbackFacts()` is. Optional: a reader without it proves nothing, so an
   * owner must treat its absence as not `none`. Never blocks and never throws.
   */
  callbackServerInput?(): NativeCodexCallbackServerInputProof | null;
  /**
   * #1060: the bound root and relay generation whose current `stopped` is the
   * user's own interrupt request; `null` otherwise. Diagnostics only, never a
   * gate. Optional: a reader without it proves nothing. Never blocks and never
   * throws.
   */
  callbackUserInterrupt?(): NativeCodexCallbackUserInterruptProof | null;
  /**
   * #1060: call `listener` each time the user's own new turn ends a stop, after
   * the facts say so. The published snapshot does not carry stop state, so its
   * watcher cannot be relied on for this. One listener; a later call replaces it.
   * It is a hint to re-read, never proof of anything.
   */
  onCallbackStopCleared?(listener: () => void): void;
}

/** #1060: one read of a proved user interrupt, paired like the other callback proofs. */
export interface NativeCodexCallbackUserInterruptProof {
  readonly threadId: string;
  readonly runId: string;
}

/**
 * #911: closed server operator-input state of the bound root on one relay
 * generation. Only `none` is a positive proof that nothing is waiting.
 */
export type NativeCodexTuiRootServerInput = "none" | "pending" | "unknown";

/**
 * #911: one owner-private read of {@linkcode NativeCodexTuiRootServerInput},
 * paired with the exact `runId` and bound root `threadId` `callbackFacts()`
 * named at that read.
 */
export interface NativeCodexCallbackServerInputProof {
  readonly threadId: string;
  readonly runId: string;
  readonly serverInput: NativeCodexTuiRootServerInput;
}

/**
 * #682: the root-free half of {@linkcode NativeCodexBackendVersionProof}: the
 * version the exact owned backend reported to the genuine TUI's own
 * `initialize`, bound only to that relay generation (`runId`). It names no
 * thread and therefore proves no conversation; an owner may use it to decide
 * discovery metadata only.
 */
export interface NativeCodexBackendDiscoveryProof {
  readonly version: string;
  readonly runId: string;
}

/**
 * #682: one owner-private read of the version the exact owned backend reported
 * in its response to the genuine TUI's own `initialize`, bound to the relay
 * generation (`runId`) and root thread `callbackFacts()` named at that read. A
 * stable numeric triple only; whether it is supported is the owner's decision.
 */
export interface NativeCodexBackendVersionProof {
  readonly version: string;
  readonly runId: string;
  readonly threadId: string;
}

/**
 * Only the initial selected thread, before the TUI's own first turn.
 * 'initial' means no turn witnessed here. It is never itself proof of idle.
 */
export interface CodexPeerStartupFacts extends NativeCodexBackendVersionProof {
  readonly activity: Exclude<NativeCodexCallbackRootActivity, { state: "unknown" }> | { readonly state: "initial" };
}

/** The relay's own stable-triple shape, re-checked so an injected event proves nothing. */
const STABLE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;

/**
 * The composite lease's private ingest surface. Only the composite calls these;
 * a consumer receives {@linkcode NativeCodexTuiRootFactsSource} instead, so it
 * cannot attest, withdraw, or inject facts.
 */
export interface NativeCodexTuiRootFactsBinder extends NativeCodexTuiRootFactsSource, NativeCodexTuiRootCallbackFactsReader {
  reviewTurnSignal(threadId: string, turnId: string): AbortSignal | undefined;
  observeReviewTurnEdge(notice: NativeCodexTuiRelayRootEdgeNotice): void;
  /** #682: always present on the binder itself (see "Backend version proof"). */
  callbackBackendVersion(): NativeCodexBackendVersionProof | null;
  /** #682: always present on the binder itself (see "Backend version proof"). */
  discoveryBackendVersion(): NativeCodexBackendDiscoveryProof | null;
  /** #911: always present on the binder itself (see "Callback server input fence"). */
  callbackServerInput(): NativeCodexCallbackServerInputProof | null;
  /** #1060: always present on the binder itself; diagnostics only. */
  callbackUserInterrupt(): NativeCodexCallbackUserInterruptProof | null;
  /** #1060: always present on the binder itself. */
  onCallbackStopCleared(listener: () => void): void;
  peerStartupFacts(): CodexPeerStartupFacts | null;
  /** One-shot witness that the owned backend's pre-attach census was empty. */
  attestEmptyBackend(): void;
  /** Sticky withdrawal; later events can never rebind. Idempotent. */
  withdraw(reason: NativeCodexTuiRootWithdrawalReason): void;
  /** Consume one closed relay metadata event. */
  observe(event: NativeCodexTuiRelayMetadataEvent): void;
}

type InitializeEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "genuine-tui-initialize" }>;
type BackendInitializeEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "backend-initialize" }>;
type ThreadCandidateEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "thread-candidate" }>;
type TurnWorkTargetEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "turn-work-target" }>;
type ItemPhaseEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "item-phase" }>;
type AsyncQuestionsEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "async-questions" }>;
type AsyncReplyEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "async-question-reply" }>;
type AsyncUnreadableEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "async-input-unreadable" }>;
type OrdinaryInputEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "ordinary-input" }>;
type TurnTerminalEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "turn-terminal" }>;
type TurnStartedEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "turn-started" }>;
type TurnInterruptRequestEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "turn-interrupt-request" }>;
type TurnLifecycleUnreadableEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "turn-lifecycle-unreadable" }>;
type ResumeAnchorTurnEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "resume-anchor-turn" }>;
type InputRequestEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "input-request" }>;
type InputResponseEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "input-response" }>;
type InputUncertainEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "input-uncertain" }>;
type InputForwardedEvent = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "input-responses-forwarded" }>;

/** #911: the relay's closed operator-input methods, re-checked so an injected event proves nothing. */
const SERVER_INPUT_METHODS: ReadonlySet<string> = new Set<string>(NATIVE_CODEX_TUI_RELAY_INPUT_REQUEST_METHODS);

/** #911: open server input requests retained per generation; the relay's own correlation bound. */
const MAX_SERVER_INPUT_REQUESTS = NATIVE_CODEX_TUI_RELAY_MAX_PENDING_INPUT_REQUESTS;

/**
 * #911: one open server input request: its closed method and readable thread
 * only, plus the relay sequence of the TUI's matched reply once it was scanned
 * but not yet acknowledged as forwarded to the backend.
 */
interface OpenServerInputRequest {
  readonly method: NativeCodexTuiRelayInputRequestMethod;
  readonly threadId: string | undefined;
  readonly replyAt?: number;
}

/**
 * #911: one generation-local correlation key: the bounded relay id text
 * together with its JSON type (the number `7` and the string `"7"` are
 * different requests). An absent type is its own untyped key, so it never
 * matches a typed one; an unreadable id or type is null.
 */
function serverInputRequestKey(requestId: unknown, requestIdType: unknown): string | null {
  if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS) {
    return null;
  }
  const prefix = requestIdType === undefined ? "?" : requestIdType === "number" ? "n" : requestIdType === "string" ? "s" : null;
  return prefix === null ? null : `${prefix}:${requestId}`;
}

type TurnTerminalStatus = TurnTerminalEvent["status"];

/** Exact terminal replay identity: a turn id is only meaningful on its own thread. */
function terminalKey(threadId: string, turnId: string): string {
  return JSON.stringify([threadId, turnId]);
}

/**
 * Latest relay sequences of stop evidence for one scope, by level. Negative
 * infinity means none; positive infinity means evidence that can never be
 * ordered before own work.
 */
function withoutNoStop(pending: PendingReconnect): PendingReconnect {
  if (pending.noStop !== true) return pending;
  const { noStop: _dropped, ...rest } = pending;
  return Object.freeze(rest);
}

interface CallbackStopEvidence {
  stopped: number;
  unknown: number;
}

const UNKNOWN_ACTIVITY: NativeCodexCallbackRootActivity = Object.freeze({ state: "unknown" as const });

/** Bound for ended turn ids and for pre-root per-thread stop evidence. */
const CALLBACK_EVIDENCE_FENCE = 16;

function noStopEvidence(): CallbackStopEvidence {
  return { stopped: Number.NEGATIVE_INFINITY, unknown: Number.NEGATIVE_INFINITY };
}

/** An event's relay order; anything but a safe non-negative integer is never cleared. */
function evidenceSequence(event: { readonly sequence: number }): number {
  const sequence = event.sequence;
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : Number.POSITIVE_INFINITY;
}

/**
 * One asking item's closed question knowledge, keyed by its item id. Indices
 * and flags only — never a title, option, question, or answer. Every set is
 * bounded by the item's own question count.
 */
interface QuestionItem {
  readonly turnId: string;
  /** Ingestion position at which this source first registered the item. */
  readonly since: number;
  /** Indices positively published and still unanswered. */
  readonly pending: Set<number>;
  /**
   * Indices whose pending proof was lost to a FINITE, known cause (a possible
   * local cancellation or a possible answer). A matching committed reply
   * resolves them; they never hide an unseen question.
   */
  readonly uncertain: Set<number>;
  /**
   * Present while this item's question list could not be read in full: a
   * publication gap whose question set is unknown. A whole-item reply resolves
   * it; a later full read of this same item on its turn repairs it.
   */
  gap: QuestionItemGap | undefined;
}

/** What is known about an unreadable item while its question set is unknown. */
interface QuestionItemGap {
  /** Indices a committed reply on this root positively answered meanwhile. */
  readonly answered: Set<number>;
  /** Whether anything since could have cleared or answered its questions. */
  mayBeCleared: boolean;
}

/**
 * Questions for ONE root turn this source has not yet confirmed (its item can
 * precede the own `turn/start` response projection). They are never pending
 * proof until that exact turn is confirmed; until then any unresolved entry
 * makes input unknown. It may hold no item when that turn's only knowledge is
 * a turn-only publication gap (kept on the turn itself); the slot then only
 * carries the turn's early terminal witness.
 */
interface ProvisionalQuestionTurn {
  readonly turnId: string;
  readonly items: Map<string, QuestionItem>;
  /**
   * The ingestion position of the first live terminal observed for THIS turn
   * while it was unconfirmed. It has no authority on its own; only this exact
   * turn's own successful start confirmation makes it usable, and then only
   * for knowledge first observed before that position.
   */
  terminalAt: number | undefined;
}

function newQuestionItem(turnId: string, questionCount: number | undefined, since: number): QuestionItem {
  const pending = new Set<number>();
  if (questionCount !== undefined) for (let index = 0; index < questionCount; index += 1) pending.add(index);
  return {
    turnId,
    since,
    pending,
    uncertain: new Set<number>(),
    gap: questionCount === undefined ? { answered: new Set<number>(), mayBeCleared: false } : undefined,
  };
}

function isUnresolved(item: QuestionItem): boolean {
  return item.pending.size > 0 || item.uncertain.size > 0 || item.gap !== undefined;
}

/** Retire an item's whole native queue entry while keeping its identity. */
function retireQuestionItem(item: QuestionItem): void {
  item.pending.clear();
  item.uncertain.clear();
  item.gap = undefined;
}

/**
 * A possible local cancellation or possible answer: positive pending becomes
 * finite uncertainty, and a gap item may have lost what a repair would show.
 */
function invalidateQuestionItem(item: QuestionItem): void {
  for (const index of item.pending) item.uncertain.add(index);
  item.pending.clear();
  if (item.gap !== undefined) item.gap.mayBeCleared = true;
}

/**
 * How many recently retired root turns stay fenced against late replays. A
 * replay older than this window is not rejected outright, but it can only ever
 * reach the provisional slot (input unknown), never pending.
 */
const RETIRED_TURN_FENCE = 8;

/** #839: successor re-arms one connection generation may make before it withdraws. */
const MAX_SUCCESSOR_REARMS = 64;
const MAX_REVIEW_TURN_FENCES = 4096;

/** The one pending same-root reconnect (see "Same-root TUI reconnect recovery"). */
interface PendingReconnect {
  readonly threadId: string;
  readonly bound: boolean;
  readonly stop: "stopped" | "unknown";
  /**
   * Present only while the closed bound root's LAST positively known DISPLAY
   * state is still uncontradicted: idle after this exact turn's own live
   * terminal, with no async question (see "Corroborated idle continuity").
   * Display evidence only, never a fact by itself and never stop evidence:
   * the stop level above is carried independently and is never cleared by it.
   */
  readonly idle?: CarriedIdleTurn;
  /**
   * Present only with a `completed` `idle`, when the closing generation's relay
   * attested complete client metadata and its userStop was positively `none`
   * (never the prior gap's `unknown`). The ONLY delivery-relevant candidate: a
   * private candidate, never a fact, dropped by any event before the next
   * genuine initialize, by any close before the exact resume, and with any
   * voided idle continuity.
   */
  readonly noStop?: true;
}

/**
 * The exact root turn whose own live terminal left the root idle, with that
 * terminal's exact outcome. Idle/`Ready` display evidence only: an
 * `interrupted` or `failed` outcome restores display and nothing else.
 */
interface CarriedIdleTurn {
  readonly turnId: string;
  readonly outcome: TurnTerminalStatus;
}

const EMPTY_SNAPSHOT: NativeCodexTuiRootFactsSnapshot = Object.freeze({ phase: "empty" as const });

/** Construction options for {@linkcode createNativeCodexTuiRootFactsBinder}. */
export interface NativeCodexTuiRootFactsBinderOptions {
  /**
   * Expected provider thread B of an exact restored root. Absent: the binder
   * proves a fresh root only. Present: it proves only the exact restored B and
   * never a fresh root. A bounded opaque id; by itself it selects nothing.
   */
  readonly resumeConversationId?: string;
  readonly reviewTurnProof?: boolean;
  /**
   * Opt-in same-root TUI reconnect recovery (see "Same-root TUI reconnect
   * recovery"). Absent or false: every generation close withdraws for good.
   */
  readonly reconnectRecovery?: boolean;
}

/** The binder's own bounded closed id rule, matching the relay's id bound. */
function isBoundedId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= NATIVE_CODEX_TUI_RELAY_MAX_ID_CHARS
    && !/[\u0000-\u001F\u007F]/.test(value);
}

/** Create one bounded, pure fresh-root (or exact restored-root) facts binder. */
export function createNativeCodexTuiRootFactsBinder(
  options?: NativeCodexTuiRootFactsBinderOptions,
): NativeCodexTuiRootFactsBinder {
  if (options !== undefined && (options === null || typeof options !== "object")) {
    throw new TypeError("native Codex TUI root facts options must be an object");
  }
  const resumeConversationId = options?.resumeConversationId;
  if (resumeConversationId !== undefined && !isBoundedId(resumeConversationId)) {
    throw new TypeError("native Codex TUI root facts resumeConversationId must be a bounded id");
  }
  return new NativeCodexTuiRootFactsBinderImpl(
    resumeConversationId,
    options?.reviewTurnProof === true,
    options?.reconnectRecovery === true,
  );
}

class NativeCodexTuiRootFactsBinderImpl implements NativeCodexTuiRootFactsBinder {
  /** Expected restored thread B; undefined for the fresh-only binder. */
  readonly #expectedThreadId: string | undefined;
  #attestedEmpty = false;
  #withdrawn: NativeCodexTuiRootWithdrawalReason | undefined;
  /** The relay's reason for this source's own generation close, until any later event. */
  #closeReason: NativeCodexTuiRelayGenerationCloseReason | undefined;
  #connectionId: string | undefined;
  #candidateThreadId: string | undefined;
  #rootThreadId: string | undefined;
  /** #839: successor re-arms so far; the published selection epoch. */
  #selection = 0;
  /** #839: successor re-arms on the CURRENT connection generation (bounded). */
  #generationRearms = 0;
  /** Opt-in same-root reconnect recovery. */
  readonly #reconnectRecovery: boolean;
  /**
   * The ONE pending reconnect: the exact thread selected when the generation
   * closed recoverably, whether it was bound, and the outstanding stop level.
   */
  #reconnect: PendingReconnect | undefined;
  /** The most recently closed recoverable generation; its late events are ignored. */
  #closedConnectionId: string | undefined;
  /**
   * The relay sequence of the exact resume that recovered the current
   * selection, while it is current. Only own work REQUESTED at or after it
   * belongs to the recovered selection, and until such work confirms a turn
   * every question stays provisional.
   */
  #recoveredAt: number | undefined;
  /**
   * The carried idle turn and exact outcome awaiting this generation's
   * resume-anchor read after an idle exact resume (see "Corroborated idle
   * continuity"). Voided by any contrary or unattributable root evidence;
   * consumed by the first anchor. `noStop` only ever rides a `completed` turn.
   */
  #reconnectProof: (CarriedIdleTurn & { readonly noStop?: true }) | undefined;
  /**
   * True while userStop `none` on this recovered generation rests on attested
   * no-stop continuity alone (see "Corroborated idle continuity"). The first
   * fresh question, approval, unreadable question, ordinary-input submission,
   * or non-idle root status revokes it (the gap's doubt returns as `unknown`);
   * positively ordered own work hands the root back to live knowledge.
   */
  #continuedNoStop = false;
  /**
   * This generation's backend answered its genuine initialize with a
   * relay-`correlated` success and the connection carried no prelude. Only
   * such a generation can take the attested no-stop candidate.
   */
  #cleanInitialize = false;
  #rootTurnId: string | undefined;
  #tool: NativeCodexTuiRootToolFact | undefined;
  #pendingTool: NativeCodexTuiRootToolFact | undefined;
  /** Asking item id → closed question knowledge, for the current queue only. */
  readonly #questions = new Map<string, QuestionItem>();
  #chatDismissed: { turnId: string; before: number } | undefined;
  /** The one not-yet-confirmed turn's questions; never pending proof. */
  #provisional: ProvisionalQuestionTurn | undefined;
  /**
   * Turns with a question-publication gap no single item can name, each with
   * the ingestion position of its latest gap.
   */
  readonly #gapTurns = new Map<string, number>();
  /**
   * Ingestion position of the latest publication gap that could not be
   * attributed to one turn of the root, while one is unresolved.
   */
  #gapUnattributedAt: number | undefined;
  /**
   * #839: threads other than the current queue thread that published question
   * metadata (bounded). Such a thread may become an in-session successor whose
   * live questions arrived before its selection response; that evidence never
   * touches the current root, and a matching re-arm marks the successor's queue
   * unproved ({@link #successorGapAt}).
   */
  readonly #unselectedQuestionThreads = new Set<string>();
  /** #839: more unselected threads published questions than the bound retains. */
  #unselectedQuestionOverflow = false;
  /**
   * #839: the relay sequence of the selection that re-armed on a successor whose
   * queue may not be empty. While present the queue is unknown, never pending
   * and never none. It is kept apart from every terminal rule on purpose: any
   * terminal before or around the selection may be a stale copy, so only the
   * live terminal of a root turn this connection's own `turn/start` began
   * provably AFTER the selection (its request's `requestAfterSequence` at or
   * past this sequence; such a turn id cannot be stale) resolves it.
   */
  #successorGapAt: number | undefined;
  /**
   * #839: the relay sequence of this successor's selection, present on every
   * re-armed selection. A successor thread has history, so any of its terminals
   * may be a stale copy: on a successor a terminal is a queue boundary only for
   * a root turn this connection's own `turn/start` began provably after the
   * selection. The initial root's terminal rules are unchanged.
   */
  #successorSelectionAt: number | undefined;
  /** #839: the current confirmed turn's own request order, when it followed the selection. */
  #successorWorkAfter = Number.NEGATIVE_INFINITY;
  /**
   * #839: each not-yet-authenticated successor terminal's FIRST relay sequence
   * and ingestion position (bounded). A replay never moves either.
   */
  readonly #successorTerminals = new Map<string, { readonly sequence: number; readonly at: number }>();
  /**
   * #839: the latest relay sequence of an evicted witness. A turn whose request
   * is ordered at or after it cannot have supplied that omitted terminal.
   */
  #successorTerminalDroppedThrough = Number.NEGATIVE_INFINITY;
  /**
   * Monotonic count of ingested metadata events: this source's own observed
   * order, never a provider id or wire sequence. It only orders retained
   * knowledge against a held provisional terminal.
   */
  #ingested = 0;
  /** The most recent root turns whose live terminal retired the native queue (bounded). */
  readonly #retiredTurns: string[] = [];
  #snapshot: NativeCodexTuiRootFactsSnapshot = EMPTY_SNAPSHOT;
  #watcher: ((snapshot: NativeCodexTuiRootFactsSnapshot) => void) | undefined;
  /** Callback facts only (never published): current root activity. */
  #activity: NativeCodexCallbackRootActivity = UNKNOWN_ACTIVITY;
  /** Callback facts only: relay sequence of the latest root lifecycle evidence. */
  #activityEvidenceAt = Number.NEGATIVE_INFINITY;
  /** Callback facts only: recently ended (thread, turn) keys and their terminal status (bounded). */
  readonly #endedTurns = new Map<string, TurnTerminalStatus>();
  /**
   * Idle/`Ready` display evidence only: the exact (thread, turn) whose own
   * live terminal moved activity from busy to idle, or whose terminal a resume
   * anchor corroborated, with the outcome that ESTABLISHED that idle state.
   * Kept apart from the replay cache above on purpose: a later conflicting
   * terminal for the same turn voids it for good (it never adopts the newer
   * outcome), while stop tracking and replay deduplication are unchanged.
   */
  #idleDisplay: (CarriedIdleTurn & { readonly threadId: string }) | undefined;
  // Review proof never relies on eviction from the callback history. A turn
  // proved once or observed terminal can never acquire a second fence.
  readonly #reviewTurnFences: Set<string> | undefined;
  #reviewTurn: { key: string; controller: AbortController } | undefined;
  #reviewTurnPending: { token: number; threadId: string } | undefined;
  #reviewTurnConfirmed: string | undefined;
  #reviewTurnUnproved = false;
  /** Callback facts only: stop evidence for the root (and for unattributable traffic). */
  #rootStop: CallbackStopEvidence = noStopEvidence();
  /** Callback facts only: per-thread stop evidence before any root thread is known (bounded). */
  readonly #provisionalStop = new Map<string, CallbackStopEvidence>();
  /** Callback facts only: request position of the latest own root work. */
  #ownWorkAfter = Number.NEGATIVE_INFINITY;
  /** #1060 diagnostics only: this generation's latest own interrupt request naming the known root. */
  #userInterruptAt = Number.NEGATIVE_INFINITY;
  /** #1060: told when own work ends a stop. */
  #stopClearedListener: (() => void) | undefined;
  /**
   * #911 server input fence only: this generation's open server input requests
   * by typed relay request id (bounded). Kept across an in-session successor re-arm
   * (same generation) and discarded with the generation itself.
   */
  readonly #serverInputRequests = new Map<string, OpenServerInputRequest>();
  /** #911: this generation's request/response balance can no longer be proved (sticky). */
  #serverInputUnproved = false;
  /**
   * #911: threads whose operator input this owned backend can no longer prove
   * closed (bounded): a request still open (including one whose reply was
   * scanned but never acknowledged as forwarded) when an earlier generation
   * closed, or a malformed reply to a matched request. Callback-only; it survives reconnects and in-session
   * successors and ends with a withdrawal.
   */
  readonly #unprovedServerInputThreads = new Set<string>();
  /** #911: input uncertainty no thread scope can hold (sticky until withdrawal). */
  #serverInputUnprovedForGood = false;
  /**
   * Backend version proof only (#682): `undefined` until this generation's
   * backend answered its genuine initialize; `null` when that answer proved no
   * stable version, or once a second answer was projected (sticky).
   */
  #backendVersion: string | null | undefined;

  constructor(expectedThreadId: string | undefined, reviewTurnProof: boolean, reconnectRecovery: boolean) {
    this.#expectedThreadId = expectedThreadId;
    this.#reconnectRecovery = reconnectRecovery;
    this.#reviewTurnFences = reviewTurnProof ? new Set() : undefined;
  }

  current(): NativeCodexTuiRootFactsSnapshot {
    return this.#snapshot;
  }

  callbackFacts(): NativeCodexCallbackRootFacts | null {
    if (this.#withdrawn !== undefined) return null;
    const threadId = this.#rootThreadId;
    const runId = this.#connectionId;
    if (threadId === undefined || runId === undefined) return null;
    const after = this.#ownWorkAfter;
    const stop = this.#rootStop;
    const userStop = stop.stopped > after ? "stopped" as const : stop.unknown > after ? "unknown" as const : "none" as const;
    return Object.freeze({ threadId, runId, activity: this.#activity, userStop });
  }

  callbackUserInterrupt(): NativeCodexCallbackUserInterruptProof | null {
    const facts = this.callbackFacts();
    if (facts?.userStop !== "stopped" || this.#userInterruptAt <= this.#ownWorkAfter) return null;
    return Object.freeze({ threadId: facts.threadId, runId: facts.runId });
  }

  onCallbackStopCleared(listener: () => void): void {
    this.#stopClearedListener = listener;
  }

  callbackServerInput(): NativeCodexCallbackServerInputProof | null {
    const facts = this.callbackFacts();
    if (facts === null) return null;
    return this.#serverInputProof(facts);
  }

  // This never binds a callback root. A fresh start or exact restore is
  // usable for peer messaging only in its original, uninterrupted generation.
  peerStartupFacts(): CodexPeerStartupFacts | null {
    const snapshot = this.#snapshot;
    const threadId = snapshot.candidateThreadId;
    const runId = snapshot.connectionId;
    const version = this.#backendVersion;
    if (snapshot.phase !== "candidate" || !threadId || !runId || !this.#cleanInitialize
      || typeof version !== "string" || this.#rootThreadId !== undefined
      || this.#selection !== 0 || this.#recoveredAt !== undefined || this.#reconnect !== undefined
      || this.#withdrawn !== undefined || this.#reviewTurnPending !== undefined
      || this.#asyncInput() !== "none" || this.#serverInputProof({ threadId, runId }).serverInput !== "none") return null;
    this.#settleProvisionalStop();
    if (this.#rootStop.stopped !== Number.NEGATIVE_INFINITY || this.#rootStop.unknown !== Number.NEGATIVE_INFINITY) return null;
    const activity = this.#activity;
    if (activity.state === "unknown") {
      if (this.#activityEvidenceAt !== Number.NEGATIVE_INFINITY) return null;
      return { threadId, runId, version, activity: { state: "initial" } };
    }
    return { threadId, runId, version, activity };
  }

  #serverInputProof(facts: { threadId: string; runId: string }): NativeCodexCallbackServerInputProof {
    // #911: a closed generation's unresolved input fences its own threads (or,
    // unattributable, every root) whatever this generation later observed.
    let serverInput: NativeCodexTuiRootServerInput = this.#serverInputUnproved || this.#serverInputUnprovedForGood
      || this.#unprovedServerInputThreads.has(facts.threadId) ? "unknown" : "none";
    if (serverInput === "none") {
      for (const request of this.#serverInputRequests.values()) {
        // A request naming no readable thread may be the root's: it counts.
        if (request.threadId === undefined || request.threadId === facts.threadId) {
          serverInput = "pending";
          break;
        }
      }
    }
    return Object.freeze({ threadId: facts.threadId, runId: facts.runId, serverInput });
  }

  reviewTurnSignal(threadId: string, turnId: string): AbortSignal | undefined {
    if (!this.#isLiveReviewTurn(threadId, turnId)) return undefined;
    const turn = this.#reviewTurn;
    return turn?.key === terminalKey(threadId, turnId) ? turn.controller.signal : undefined;
  }

  observeReviewTurnEdge(notice: NativeCodexTuiRelayRootEdgeNotice): void {
    if (this.#reviewTurnFences === undefined || this.#withdrawn !== undefined) return;
    // The status binder's work target is deliberately more permissive. Use
    // the relay's private strict start correlation, never an item payload.
    if (notice.kind === "turn-start-open" && notice.threadId === this.#queueThread()) {
      this.#reviewTurnPending = { token: notice.token, threadId: notice.threadId };
    } else if (notice.kind === "turn-start-resolution" && notice.token === this.#reviewTurnPending?.token) {
      const { threadId } = this.#reviewTurnPending;
      this.#reviewTurnPending = undefined;
      if (notice.turnId !== null && this.#isLiveReviewTurn(threadId, notice.turnId)) {
        this.#reviewTurnConfirmed = terminalKey(threadId, notice.turnId);
        this.#syncReviewTurn();
      }
    } else if (notice.kind === "terminal-unproven"
      && (notice.threadId === null || notice.threadId === this.#queueThread())) {
      this.#reviewTurnUnproved = true;
      this.#revokeReviewTurn();
    }
  }

  #isLiveReviewTurn(threadId: string, turnId: string): boolean {
    return !this.#reviewTurnUnproved && this.#withdrawn === undefined
      && this.#rootThreadId === threadId && this.#rootTurnId === turnId
      && this.#activity.state === "busy" && this.#activity.turnId === turnId
      && !this.#endedTurns.has(terminalKey(threadId, turnId));
  }

  #revokeReviewTurn(): void {
    const previous = this.#reviewTurn;
    this.#reviewTurn = undefined;
    previous?.controller.abort();
  }

  #syncReviewTurn(): void {
    const threadId = this.#rootThreadId;
    const turnId = this.#rootTurnId;
    if (threadId === undefined || turnId === undefined || !this.#isLiveReviewTurn(threadId, turnId)) {
      this.#revokeReviewTurn();
      return;
    }
    const key = terminalKey(threadId, turnId);
    if (this.#reviewTurn?.key === key) return;
    this.#revokeReviewTurn();
    const fences = this.#reviewTurnFences;
    if (this.#reviewTurnConfirmed !== key || !fences || fences.has(key) || fences.size >= MAX_REVIEW_TURN_FENCES) return;
    fences.add(key);
    this.#reviewTurn = { key, controller: new AbortController() };
  }

  callbackBackendVersion(): NativeCodexBackendVersionProof | null {
    const version = this.#backendVersion;
    if (typeof version !== "string") return null;
    const facts = this.callbackFacts();
    if (facts === null) return null;
    return Object.freeze({ version, runId: facts.runId, threadId: facts.threadId });
  }

  discoveryBackendVersion(): NativeCodexBackendDiscoveryProof | null {
    if (this.#withdrawn !== undefined || this.#reconnect !== undefined) return null;
    const version = this.#backendVersion;
    const runId = this.#connectionId;
    if (typeof version !== "string" || runId === undefined) return null;
    return Object.freeze({ version, runId });
  }

  watch(listener: (snapshot: NativeCodexTuiRootFactsSnapshot) => void): () => void {
    if (typeof listener !== "function") {
      throw new TypeError("native Codex TUI root facts listener must be a function");
    }
    // One consumer generation. A second watcher is refused rather than
    // silently sharing or replacing the first, so a stale consumer can never
    // receive another run's current state.
    if (this.#watcher !== undefined) return () => undefined;
    this.#watcher = listener;
    this.#deliver(listener, this.#snapshot);
    return () => {
      if (this.#watcher === listener) this.#watcher = undefined;
    };
  }

  attestEmptyBackend(): void {
    if (this.#withdrawn !== undefined || this.#attestedEmpty) return;
    this.#attestedEmpty = true;
    this.#publish();
  }

  withdraw(reason: NativeCodexTuiRootWithdrawalReason): void {
    if (this.#withdrawn !== undefined) return;
    this.#withdrawn = reason;
    // A withdrawn source never carries stale root facts.
    this.#reconnect = undefined;
    this.#discardRootFacts();
    this.#discardServerInput();
    this.#unprovedServerInputThreads.clear();
    this.#serverInputUnprovedForGood = false;
    this.#unselectedQuestionThreads.clear();
    this.#backendVersion = null;
    this.#publish();
  }

  /**
   * #839: one in-session successor root. Every retained root fact is discarded
   * exactly as a withdrawal discards it, but the connection generation, the
   * empty-backend witness, and the backend version proof stay: the new thread
   * is this generation's next candidate, bound only by its own first turn.
   * Question evidence the successor thread published before its selection (or
   * the same thread's unresolved queue, when it is re-selected) leaves its queue
   * unproved ({@link #successorGapAt}) until a provably newer own turn ends.
   */
  #rearm(threadId: string, sequence: number): void {
    const queueUnproved = this.#unselectedQuestionThreads.delete(threadId) || this.#unselectedQuestionOverflow
      || (threadId === this.#queueThread() && this.#asyncInput() !== "none");
    this.#discardRootFacts();
    this.#successorSelectionAt = sequence;
    if (queueUnproved) this.#successorGapAt = sequence;
    this.#selection += 1;
    this.#generationRearms += 1;
    this.#candidateThreadId = threadId;
    this.#publish();
  }

  /** #839: remember (bounded) that an unselected thread published questions. */
  /**
   * While a reconnect is pending on its NEW authenticated generation (and only
   * then), question evidence another thread publishes there is that
   * generation's own evidence: kept in the same bounded set, so a later
   * same-connection selection of that thread stays unproved exactly as it
   * would on any connection. The kept thread's own evidence is covered by its
   * recovered queue being unproved; a recoverable close clears the set, so
   * nothing carries into a later generation.
   */
  #noteReconnectQuestion(threadId: string | undefined): void {
    const pending = this.#reconnect;
    if (pending === undefined || threadId === undefined || threadId === pending.threadId) return;
    if (this.#connectionId === undefined || this.#connectionId === this.#closedConnectionId) return;
    this.#noteUnselectedQuestion(threadId);
  }

  #noteUnselectedQuestion(threadId: string): void {
    if (this.#unselectedQuestionThreads.has(threadId)) return;
    if (this.#unselectedQuestionThreads.size >= MAX_SUCCESSOR_REARMS) {
      this.#unselectedQuestionOverflow = true;
    } else {
      this.#unselectedQuestionThreads.add(threadId);
    }
  }

  /** Clears every retained root and callback fact; identity-free state stays. */
  #discardRootFacts(): void {
    this.#revokeReviewTurn();
    this.#reviewTurnPending = undefined;
    this.#reviewTurnConfirmed = undefined;
    this.#reviewTurnUnproved = false;
    this.#candidateThreadId = undefined;
    this.#rootThreadId = undefined;
    this.#rootTurnId = undefined;
    this.#tool = undefined;
    this.#pendingTool = undefined;
    this.#questions.clear();
    this.#chatDismissed = undefined;
    this.#provisional = undefined;
    this.#gapTurns.clear();
    this.#gapUnattributedAt = undefined;
    this.#successorGapAt = undefined;
    this.#successorSelectionAt = undefined;
    this.#successorWorkAfter = Number.NEGATIVE_INFINITY;
    this.#successorTerminals.clear();
    this.#successorTerminalDroppedThrough = Number.NEGATIVE_INFINITY;
    this.#retiredTurns.length = 0;
    this.#activity = UNKNOWN_ACTIVITY;
    this.#activityEvidenceAt = Number.NEGATIVE_INFINITY;
    this.#endedTurns.clear();
    this.#idleDisplay = undefined;
    this.#rootStop = noStopEvidence();
    this.#provisionalStop.clear();
    this.#ownWorkAfter = Number.NEGATIVE_INFINITY;
    this.#userInterruptAt = Number.NEGATIVE_INFINITY;
    this.#recoveredAt = undefined;
    this.#reconnectProof = undefined;
    this.#continuedNoStop = false;
  }

  observe(event: NativeCodexTuiRelayMetadataEvent): void {
    if (this.#withdrawn !== undefined) {
      // Status stays withdrawn for good. The only thing a later event changes
      // is the closed-generation evidence: something happened after the close.
      if (this.#closeReason !== undefined) {
        this.#closeReason = undefined;
        this.#publish();
      }
      return;
    }
    this.#ingested += 1;

    if (this.#closedConnectionId !== undefined && event.connectionId === this.#closedConnectionId) {
      // A delayed event of the generation that closed recoverably: it proves
      // nothing about the current or pending generation and is never applied.
      // Like any later event it ends the close evidence. Root evidence the
      // closed generation never settled before its close still contradicts
      // the continuity carried from that close.
      if (this.#threatensCarriedIdle(event)) this.#voidCarriedIdle();
      this.#dropNoStopCandidate();
      this.#dropCloseReason();
      return;
    }

    if (this.#reconnect !== undefined && this.#connectionId === this.#closedConnectionId) {
      // No new genuine connection yet. A connection that ended before ever
      // running its genuine initialize proved and selected nothing; its
      // recoverable close keeps the reconnect pending, any other withdraws.
      // Any such intervening traffic (a foreign generation's bytes reach the
      // backend unprojected) ends the no-stop candidate.
      if (event.kind !== "genuine-tui-initialize" || event.humanApprovalRequired !== true) this.#dropNoStopCandidate();
      if (event.kind === "generation-closed") {
        this.#closeReason = undefined;
        if (isRecoverableCloseReason(event.reason)) this.#publish();
        else this.withdraw("generation-closed");
        return;
      }
      if (event.kind !== "genuine-tui-initialize" || event.humanApprovalRequired !== true) this.#dropCloseReason();
    }

    if (event.kind === "genuine-tui-initialize") {
      this.#observeInitialize(event);
      return;
    }

    // Every other projection is meaningful only for the one generation whose
    // genuine initialize was observed. A mismatch means this source lost the
    // stream it was proving and can no longer distinguish later facts.
    if (this.#connectionId === undefined || event.connectionId !== this.#connectionId) {
      this.withdraw("metadata-unavailable");
      return;
    }

    // Carried idle continuity survives only while nothing on this generation
    // could contradict it (see "Corroborated idle continuity").
    if (this.#threatensCarriedIdle(event)) this.#voidCarriedIdle();
    if (this.#continuedNoStop) this.#reviewContinuedNoStop(event);

    switch (event.kind) {
      case "resume-anchor-turn":
        this.#observeResumeAnchor(event);
        return;
      case "thread-status":
        // Read only by the carried-continuity fence above; the RPC lane keeps
        // authority over live status.
        return;
      case "metadata-unavailable":
        // Both message and connection scope are a real coverage loss.
        this.withdraw("metadata-unavailable");
        return;
      case "backend-initialize":
        this.#observeBackendInitialize(event);
        return;
      case "generation-closed":
        if (this.#beginReconnect(event.reason, event.clientMetadataComplete === true, event.forwardingIncomplete === true)) return;
        this.#closeReason = isGenerationCloseReason(event.reason) ? event.reason : undefined;
        this.withdraw("generation-closed");
        return;
      case "thread-candidate":
        this.#observeThreadCandidate(event);
        return;
      case "turn-work-target": {
        const before = this.callbackFacts()?.userStop;
        this.#observeTurnWorkTarget(event);
        this.#syncReviewTurn();
        if (before !== undefined && before !== "none" && this.callbackFacts()?.userStop === "none") {
          try {
            this.#stopClearedListener?.();
          } catch {
            // A consumer throw is contained; it cannot corrupt relay forwarding.
          }
        }
        return;
      }
      case "item-phase":
        this.#observeItemPhase(event);
        return;
      case "async-questions":
        this.#observeAsyncQuestions(event);
        return;
      case "async-question-reply":
        this.#observeAsyncReply(event);
        return;
      case "async-input-unreadable":
        this.#observeAsyncUnreadable(event);
        return;
      case "ordinary-input":
        this.#observeOrdinaryInput(event);
        return;
      case "turn-terminal": {
        const active = this.#activity;
        this.#trackTurnTerminal(event);
        if (event.threadId === this.#queueThread() && this.#reviewTurnFences
          && this.#reviewTurnFences.size < MAX_REVIEW_TURN_FENCES) {
          this.#reviewTurnFences.add(terminalKey(event.threadId, event.turnId));
        }
        this.#syncReviewTurn();
        this.#observeTurnTerminal(event, active.state === "busy" && active.turnId === event.turnId);
        return;
      }
      case "turn-started":
        this.#trackTurnStarted(event);
        this.#syncReviewTurn();
        return;
      case "turn-interrupt-request":
        this.#trackInterruptRequest(event);
        return;
      case "turn-lifecycle-unreadable":
        this.#trackLifecycleUnreadable(event);
        this.#syncReviewTurn();
        return;
      case "input-request":
        // Never published: the RPC lane keeps its provider status display. Only
        // the owner-private callback server input fence retains it (#911).
        this.#observeServerInputRequest(event);
        return;
      case "input-response":
        this.#observeServerInputResponse(event);
        return;
      case "input-responses-forwarded":
        this.#observeServerInputForwarded(event);
        return;
      case "input-uncertain":
        this.#observeServerInputUncertain(event);
        return;
    }
  }

  /**
   * #911: one server input request of this generation (see "Callback server
   * input fence"). An id or method this source cannot read, a duplicate open
   * id, or more open requests than the bound retains make this generation's
   * balance unprovable for good.
   */
  #observeServerInputRequest(event: InputRequestEvent): void {
    const requestKey = serverInputRequestKey(event.requestId, event.requestIdType);
    const method = event.method;
    if (requestKey === null || typeof method !== "string" || !SERVER_INPUT_METHODS.has(method)
      || this.#serverInputRequests.has(requestKey) || this.#serverInputRequests.size >= MAX_SERVER_INPUT_REQUESTS) {
      this.#serverInputUnproved = true;
      return;
    }
    const threadId = event.threadId;
    this.#serverInputRequests.set(requestKey, Object.freeze({
      method,
      // An unreadable thread is kept as none, which counts against the root.
      threadId: typeof threadId === "string" && threadId.length > 0 ? threadId : undefined,
    }));
  }

  /**
   * #911: the TUI's own reply to one server input request. Only a reply to an
   * open request of the same typed id AND method closes it (an error reply is
   * still the TUI's answer); any other reply is unbalanced or foreign and makes
   * this generation's balance unprovable for good, as does a second reply to a
   * request whose reply was already scanned. The relay projects a reply when it
   * scans it, before its backend write completes (`forwardingPending`): that
   * request stays open, marked with the reply's sequence, until an
   * `input-responses-forwarded` receipt covers it.
   */
  #observeServerInputResponse(event: InputResponseEvent): void {
    const requestKey = serverInputRequestKey(event.requestId, event.requestIdType);
    const open = requestKey === null ? undefined : this.#serverInputRequests.get(requestKey);
    if (requestKey === null || open === undefined || open.method !== event.method || open.replyAt !== undefined) {
      this.#serverInputUnproved = true;
      return;
    }
    if (event.forwardingPending === true) {
      this.#serverInputRequests.set(requestKey, Object.freeze({ ...open, replyAt: evidenceSequence(event) }));
    } else {
      this.#serverInputRequests.delete(requestKey);
    }
  }

  /**
   * #911: the relay's receipt that every reply scanned at or before
   * `replyThrough` reached the backend: each such scanned request closes. A
   * receipt that is not an earlier sequence of this generation proves nothing.
   */
  #observeServerInputForwarded(event: InputForwardedEvent): void {
    const through = event.replyThrough;
    if (!Number.isSafeInteger(through) || through < 0 || through >= evidenceSequence(event)) return;
    for (const [key, request] of this.#serverInputRequests) {
      if (request.replyAt !== undefined && request.replyAt <= through) this.#serverInputRequests.delete(key);
    }
  }

  /**
   * #911: the relay could not account for some operator input exactly. Only a
   * malformed reply naming the one open request of this generation it matched
   * (same typed id and method) keeps that request's attribution: its thread
   * stays unproved for good, and it never fences another root. Every other
   * uncertainty leaves this generation's balance unprovable for good.
   */
  #observeServerInputUncertain(event: InputUncertainEvent): void {
    if (event.reason === "reply-malformed") {
      const requestKey = serverInputRequestKey(event.requestId, event.requestIdType);
      const open = requestKey === null ? undefined : this.#serverInputRequests.get(requestKey);
      if (requestKey !== null && open !== undefined && open.method === event.method && open.replyAt === undefined) {
        this.#serverInputRequests.delete(requestKey);
        this.#markServerInputThreadUnproved(open.threadId);
        return;
      }
    }
    this.#serverInputUnproved = true;
  }

  /** #911: one thread's input closure is unprovable for good; unattributable or overflow fences every root. */
  #markServerInputThreadUnproved(threadId: string | undefined): void {
    if (threadId === undefined || (!this.#unprovedServerInputThreads.has(threadId)
      && this.#unprovedServerInputThreads.size >= MAX_SERVER_INPUT_REQUESTS)) {
      this.#serverInputUnprovedForGood = true;
    } else {
      this.#unprovedServerInputThreads.add(threadId);
    }
  }

  /** #911: a generation's request correlation ends with that generation. */
  #discardServerInput(): void {
    this.#serverInputRequests.clear();
    this.#serverInputUnproved = false;
  }

  /**
   * #911: a recoverable close loses correlation, not the evidence that input
   * may remain open. Each still-unresolved request's thread is kept (bounded),
   * including one whose reply was scanned but never acknowledged as forwarded;
   * an unreadable thread, an unprovable balance, or overflow fences every root.
   * A request whose reply was acknowledged is closed and carries nothing, even
   * if the close later reports other dropped bytes.
   */
  #retireServerInputGeneration(): void {
    if (this.#serverInputUnproved) this.#serverInputUnprovedForGood = true;
    for (const { threadId } of this.#serverInputRequests.values()) this.#markServerInputThreadUnproved(threadId);
    this.#discardServerInput();
  }

  /**
   * The candidate or bound root thread async questions are attributed to. In
   * restore mode, before the candidate response, it is the expected B once
   * the empty-backend witness and the genuine generation are known: the queue
   * is then kept PRIVATELY (the snapshot names no candidate and no input yet),
   * so live B evidence arriving before the response is not lost.
   */
  #queueThread(): string | undefined {
    return this.#rootThreadId ?? this.#candidateThreadId ?? this.#privateRestoreQueueThread();
  }

  #privateRestoreQueueThread(): string | undefined {
    if (this.#expectedThreadId === undefined || !this.#attestedEmpty || this.#connectionId === undefined) return undefined;
    // A pending reconnect attributes nothing before its exact resume.
    if (this.#reconnect !== undefined) return undefined;
    return this.#expectedThreadId;
  }

  /**
   * Restore mode only, while no queue thread is known yet because the
   * empty-backend witness is still missing: a question-metadata event that is
   * or could be B's cannot be retained exactly, so it becomes the existing
   * unattributed publication gap (unknown) rather than being dropped into a
   * later false `none`. Nothing is published: no candidate is named yet.
   */
  #absorbUnprovableRestoreGap(threadId: string | undefined): void {
    const expected = this.#expectedThreadId;
    if (expected === undefined || this.#reconnect !== undefined || this.#queueThread() !== undefined) return;
    if (threadId !== undefined && threadId !== expected) return;
    this.#gapUnattributedAt = this.#ingested;
  }

  /** The registered item (confirmed or provisional) with this id, if any. */
  #lookupItem(itemId: string): QuestionItem | undefined {
    return this.#questions.get(itemId) ?? this.#provisional?.items.get(itemId);
  }

  /** Every registered item, confirmed and provisional. */
  *#allItems(): IterableIterator<QuestionItem> {
    yield* this.#questions.values();
    if (this.#provisional !== undefined) yield* this.#provisional.items.values();
  }

  /**
   * Register a new item for its turn: the first or confirmed current root turn
   * holds it as current knowledge; any other turn takes the one provisional
   * slot. A competing turn cannot silently erase unresolved knowledge the slot
   * holds, so its questions become an unattributed publication gap; a slot
   * holding nothing unresolved (for example after a live terminal retired the
   * queue) is simply replaced, so past ambiguity never latches a later gap.
   */
  #registerItem(itemId: string, item: QuestionItem): void {
    const current = this.#rootTurnId;
    // A recovered selection has no confirmed turn yet: any turn's question may
    // be a delayed copy from before the reconnect, so it is never pending proof
    // until that exact turn is confirmed by own work requested after the resume.
    if ((current === undefined && this.#recoveredAt === undefined) || item.turnId === current) {
      this.#questions.set(itemId, item);
      return;
    }
    const provisional = this.#claimProvisional(item.turnId);
    if (provisional === undefined) {
      this.#gapUnattributedAt = this.#ingested;
      return;
    }
    provisional.items.set(itemId, item);
  }

  /**
   * The one provisional slot for unconfirmed root turn `turnId`: the held slot
   * when it is that turn's, otherwise a new empty one replacing a slot that
   * holds nothing unresolved. Replacing a slot drops its turn's held terminal
   * witness. A slot holding another turn's unresolved questions is never
   * displaced, so there is no slot for `turnId` (undefined).
   */
  #claimProvisional(turnId: string): ProvisionalQuestionTurn | undefined {
    const provisional = this.#provisional;
    if (provisional !== undefined) {
      if (provisional.turnId === turnId) return provisional;
      if ([...provisional.items.values()].some(isUnresolved)) return undefined;
    }
    const claimed: ProvisionalQuestionTurn = { turnId, items: new Map(), terminalAt: undefined };
    this.#provisional = claimed;
    return claimed;
  }

  #observeAsyncQuestions(event: AsyncQuestionsEvent): void {
    const root = this.#queueThread();
    if (root === undefined) {
      if (event.questionCount !== 0) this.#noteReconnectQuestion(event.threadId);
      this.#absorbUnprovableRestoreGap(event.threadId);
      return;
    }
    if (event.threadId !== undefined && event.threadId !== root) {
      // Helper or foreign thread: never this root's. It may still become an
      // in-session successor, so its evidence is remembered (#839).
      if (this.#candidateThreadId !== undefined && event.questionCount !== 0) {
        this.#noteUnselectedQuestion(event.threadId);
      }
      return;
    }
    const turnId = event.turnId;
    if (event.threadId === undefined || turnId === undefined) {
      // Questions this source cannot attribute to one root turn might be this
      // root's: never "none", and never retained as pending proof either.
      this.#invalidateForGap(undefined, undefined);
      this.#publish();
      return;
    }
    const existing = this.#lookupItem(event.itemId);
    // A retired turn's publication is a late replay. The one exception is a
    // confirmed gap item still held on that turn: retirement deletes every
    // confirmed item of the turn observed before its boundary, so such an item
    // was first observed AFTER it and kept its knowledge; its full read stays
    // repair proof below, under the same same-turn/current-turn rule.
    if (
      this.#retiredTurns.includes(turnId)
      && (existing?.gap === undefined || existing.turnId !== turnId || this.#questions.get(event.itemId) !== existing)
    ) return;
    const count = event.questionCount;
    if (!Number.isSafeInteger(count) || count < 0) {
      this.#invalidateForGap(turnId, event.itemId);
      this.#publish();
      return;
    }
    if (existing !== undefined) {
      // The native UI never registers an item id twice, so a replay is never
      // fresh proof. The one exception is this source's OWN missing knowledge:
      // a full read of an item it could not read before, on that item's same
      // turn while that turn is still current (or still the held provisional
      // turn), repairs that item's question set — a complete empty list
      // resolves it outright.
      const gap = existing.gap;
      if (gap === undefined || existing.turnId !== turnId) return;
      const current = this.#rootTurnId;
      const inProvisional = this.#provisional?.items.get(event.itemId) === existing;
      if (!inProvisional && current !== undefined && current !== turnId) return;
      existing.gap = undefined;
      const target = gap.mayBeCleared ? existing.uncertain : existing.pending;
      for (let index = 0; index < count; index += 1) {
        if (!gap.answered.has(index)) target.add(index);
      }
      this.#publish();
      return;
    }
    // The native queue ignores an empty list and does not register its id.
    if (count === 0) return;
    this.#registerItem(event.itemId, newQuestionItem(turnId, count, this.#ingested));
    this.#publish();
  }

  /**
   * A root turn was confirmed as current: promote or discard the provisional
   * slot. A terminal this exact turn already reported while unconfirmed was
   * then that turn's live terminal, and this confirmation is what makes it
   * usable: it is the native UI's complete queue boundary at the point it was
   * observed, so everything held from before it retires now, while anything
   * first observed after it keeps its own knowledge. On the initial root,
   * another turn's confirmation discards the slot and its terminal witness.
   * #839: on a successor an unmatched slot is kept, so an authenticated
   * terminal retires only the evidence its cutoff actually covers.
   */
  #confirmQueueTurn(turnId: string): void {
    const provisional = this.#provisional;
    if (provisional === undefined) return;
    if (this.#successorSelectionAt !== undefined && provisional.turnId !== turnId) return;
    this.#provisional = undefined;
    if (provisional.turnId !== turnId || this.#retiredTurns.includes(turnId)) return;
    for (const [itemId, item] of provisional.items) {
      if (!this.#questions.has(itemId)) this.#questions.set(itemId, item);
    }
    if (provisional.terminalAt !== undefined) this.#retireQueue(turnId, true, provisional.terminalAt);
  }

  #observeAsyncReply(event: AsyncReplyEvent): void {
    const root = this.#queueThread();
    if (root === undefined) return;
    if (event.threadId !== undefined && event.threadId !== root) return; // Foreign thread.
    let changed = false;
    for (const answer of event.answers) {
      const item = this.#lookupItem(answer.itemId);
      if (item === undefined) continue;
      changed = true;
      if (event.threadId === undefined) {
        // A committed reply naming this question whose thread is unknown may or
        // may not have answered it: its pending proof becomes finite
        // uncertainty that a later scoped reply can still resolve.
        if (answer.index === undefined) invalidateQuestionItem(item);
        else {
          if (item.pending.delete(answer.index)) item.uncertain.add(answer.index);
          if (item.gap !== undefined) item.gap.mayBeCleared = true;
        }
        continue;
      }
      if (answer.index === undefined) {
        // The older whole-item reply identity answers every question it asked,
        // including any this source could not read or was uncertain about.
        retireQuestionItem(item);
        continue;
      }
      item.pending.delete(answer.index);
      item.uncertain.delete(answer.index);
      item.gap?.answered.add(answer.index);
    }
    if (changed) this.#publish();
  }

  #observeAsyncUnreadable(event: AsyncUnreadableEvent): void {
    const root = this.#queueThread();
    if (root === undefined) {
      if (event.source === "questions") {
        this.#noteReconnectQuestion(event.threadId);
        this.#absorbUnprovableRestoreGap(event.threadId);
      }
      return;
    }
    if (event.threadId !== undefined && event.threadId !== root) {
      if (this.#candidateThreadId !== undefined && event.source === "questions") {
        this.#noteUnselectedQuestion(event.threadId);
      }
      return;
    }
    if (event.source === "questions") {
      const turnId = event.threadId === undefined ? undefined : event.turnId;
      if (turnId !== undefined && this.#retiredTurns.includes(turnId)) return; // Late.
      this.#invalidateForGap(turnId, turnId === undefined ? undefined : event.itemId);
      this.#publish();
      return;
    }
    // An unreadable committed user item could have answered any held question:
    // each becomes finite uncertainty rather than staying stale pending.
    this.#invalidatePendingWitnesses();
    this.#publish();
  }

  /**
   * This connection's own ordinary model-input submission on the root (or an
   * unattributed one that could be the root's). The native UI clears its
   * unanswered queue on such a submission, but a question still in flight
   * toward it was not cleared, so which question was dropped is not provable:
   * every pre-submission witness becomes finite uncertainty — never none, and
   * a question published after this point is fresh pending proof. Helper and
   * foreign-thread submissions change nothing, and with nothing pending or
   * provisional the input knowledge (none or unknown) is unchanged.
   */
  #observeOrdinaryInput(event: OrdinaryInputEvent): void {
    if (event.requestIdKind === "native-helper") return;
    const root = this.#queueThread();
    if (root === undefined) return;
    if (event.threadId !== undefined && event.threadId !== root) return;
    const turnId = this.#rootTurnId;
    // The native composer drops its whole queue on ordinary chat. For display
    // only, assume dismissal of this turn's pre-submission questions. Keep
    // their identities and uncertainty for guards and exact replies.
    if (event.threadId === root && turnId !== undefined && event.steerTurnId === turnId) {
      this.#chatDismissed = { turnId, before: this.#ingested };
    }
    this.#invalidatePendingWitnesses();
    this.#publish();
  }

  /**
   * Turn every held pending witness (confirmed and provisional) into finite
   * uncertainty. Identities stay registered so a replay cannot resurrect them;
   * a matching committed reply or the live terminal resolves them. Items with
   * nothing unanswered gain no uncertainty.
   */
  #invalidatePendingWitnesses(): void {
    for (const item of this.#allItems()) invalidateQuestionItem(item);
  }

  /**
   * A question-publication gap for one turn (or, unattributed, for any turn of
   * the root). The affected pre-gap pending witnesses become finite
   * uncertainty — a retained entry is no longer fresh proof — while their
   * identities stay registered so a replay cannot resurrect them. A gap that
   * names its item is held on that item, so a whole-item reply or a later full
   * read of that item resolves it; one that names none stays on its turn (or
   * the root) until a live terminal retires the native queue. A gap for an
   * item already registered is a replay the native UI ignores: it changes
   * nothing. A later fresh question may prove pending again.
   */
  #invalidateForGap(turnId: string | undefined, itemId: string | undefined): void {
    if (turnId !== undefined && itemId !== undefined && this.#lookupItem(itemId) !== undefined) return;
    for (const item of this.#allItems()) {
      if (turnId === undefined || item.turnId === turnId) invalidateQuestionItem(item);
    }
    if (turnId === undefined) this.#gapUnattributedAt = this.#ingested;
    else if (itemId !== undefined) this.#registerItem(itemId, newQuestionItem(turnId, undefined, this.#ingested));
    else {
      this.#gapTurns.set(turnId, this.#ingested);
      // A turn-only gap on a turn other than the confirmed current one also
      // takes the provisional slot when it is free (or already that turn's),
      // holding no item: only so that turn's early terminal can be witnessed
      // and later authenticated by its own exact confirmation. The gap itself
      // stays on its turn; the slot adds no question, count, or pending proof.
      const current = this.#rootTurnId;
      if (current !== undefined && turnId !== current) this.#claimProvisional(turnId);
    }
  }

  #observeTurnTerminal(event: TurnTerminalEvent, wasActive: boolean): void {
    const root = this.#queueThread();
    if (root === undefined || event.threadId !== root) return;
    const turnId = event.turnId;
    // A repeated terminal never rewinds retirement state.
    if (this.#retiredTurns.includes(turnId)) return;
    // #839: a successor's terminals follow the post-selection rule alone.
    if (this.#successorSelectionAt !== undefined) {
      this.#observeSuccessorTerminal(event);
      return;
    }
    const current = this.#rootTurnId;
    const isCurrent = current === undefined || turnId === current;
    const isProvisional = this.#provisional?.turnId === turnId;
    // Only a confirmed question record authenticates a non-current turn's
    // terminal as that turn's retirement. A turn-only gap may come from an
    // unconfirmed old-turn replay, so it waits for the current live boundary.
    let tracked = false;
    for (const item of this.#questions.values()) {
      if (item.turnId === turnId && isUnresolved(item)) tracked = true;
    }
    // A terminal for a turn this source neither holds nor knows as current is
    // stale: it retires nothing and clears no current input knowledge.
    if (!isCurrent && !isProvisional && !tracked) return;
    const provisional = this.#provisional;
    if (provisional !== undefined && isProvisional && !isCurrent) {
      if (wasActive && provisional.terminalAt === undefined
        && this.#rootThreadId !== undefined && this.#expectedThreadId === undefined && this.#recoveredAt === undefined) {
        // A server-started turn can run without a native turn/start response.
        // Its observed end retires only that turn's questions, not another
        // turn's uncertainty or server input (such as an open approval).
        for (const item of provisional.items.values()) retireQuestionItem(item);
        this.#retireQueue(turnId, false, this.#ingested);
        this.#publish();
        return;
      }
      // A terminal for the held, UNCONFIRMED provisional turn is no queue
      // boundary yet: it may be a stale copy of a long ended turn. It is not
      // retirement proof, so the slot is kept and nothing else is cleared. It
      // may equally be that turn's real end, so its held questions are no
      // longer pending proof either: they become finite uncertainty that a
      // scoped reply or the current turn's live terminal still resolves. Its
      // ingestion position is kept as this slot's one bounded witness (the
      // first such terminal, so a repeat never widens it); only this exact
      // turn's own successful confirmation can later make it a boundary.
      for (const item of provisional.items.values()) invalidateQuestionItem(item);
      provisional.terminalAt ??= this.#ingested;
      if (!tracked) {
        this.#publish();
        return;
      }
    }
    this.#retireQueue(turnId, isCurrent, Number.POSITIVE_INFINITY);
    this.#publish();
  }

  /**
   * Apply the native UI's live terminal for root turn `turnId`, observed at
   * ingestion position `cutoff` (unbounded for the terminal being ingested
   * now). Only knowledge first observed BEFORE that position is covered:
   * that turn's questions retire, and when it is the current root turn's
   * terminal (`whole`) the native UI cleared its WHOLE queue, so every other
   * held question, uncertainty, and publication gap from before it retires
   * too. Questions, gaps, and uncertainty first observed after the cutoff keep
   * their own knowledge. A retirement is never reported as an answer; other
   * turns' identities stay registered and the retired-turn fence rejects the
   * turn's late replays, so nothing retired can reopen. The caller publishes.
   */
  #retireQueue(turnId: string, whole: boolean, cutoff: number): void {
    for (const [itemId, item] of [...this.#questions]) {
      if (item.turnId === turnId && item.since < cutoff) this.#questions.delete(itemId);
    }
    for (const [gapTurn, at] of [...this.#gapTurns]) {
      if ((whole || gapTurn === turnId) && at < cutoff) this.#gapTurns.delete(gapTurn);
    }
    if (whole) {
      for (const item of this.#allItems()) {
        if (item.since < cutoff) retireQuestionItem(item);
      }
      if (this.#gapUnattributedAt !== undefined && this.#gapUnattributedAt < cutoff) {
        this.#gapUnattributedAt = undefined;
      }
    }
    this.#retiredTurns.push(turnId);
    if (this.#retiredTurns.length > RETIRED_TURN_FENCE) this.#retiredTurns.shift();
  }

  /**
   * #839: apply one successor terminal as the whole-queue boundary it was, at
   * its own first ingestion position `at`, only for a turn whose own request
   * (`after`) followed the selection, preceded the terminal, and is ordered at or
   * after every evicted witness. That boundary also resolves the inherited queue.
   */
  #applySuccessorTerminal(turnId: string, after: number, sequence: number, at: number): boolean {
    if (after < 0 || after < this.#successorTerminalDroppedThrough
      || !Number.isFinite(sequence) || sequence <= after) {
      return false;
    }
    this.#retireQueue(turnId, true, at);
    this.#successorGapAt = undefined;
    return true;
  }

  /**
   * #839: a terminal on a successor selection. The current turn's, when that
   * turn is authenticated by post-selection request order, is its live boundary
   * now. Any other is held at its first position for that exact turn's later
   * authentication; meanwhile it only makes that turn's questions finite
   * uncertainty (never erased, never pending proof). A repeat changes nothing.
   */
  #observeSuccessorTerminal(event: TurnTerminalEvent): void {
    const { turnId } = event;
    if (this.#successorTerminals.has(turnId)) return;
    const sequence = evidenceSequence(event);
    if (turnId === this.#rootTurnId
      && this.#applySuccessorTerminal(turnId, this.#successorWorkAfter, sequence, this.#ingested)) {
      this.#publish();
      return;
    }
    if (this.#successorTerminals.size >= RETIRED_TURN_FENCE) {
      const oldest = this.#successorTerminals.entries().next();
      if (!oldest.done) {
        const [id, witness] = oldest.value;
        this.#successorTerminalDroppedThrough = Math.max(this.#successorTerminalDroppedThrough, witness.sequence);
        this.#successorTerminals.delete(id);
      }
    }
    this.#successorTerminals.set(turnId, { sequence, at: this.#ingested });
    for (const item of this.#allItems()) {
      if (item.turnId === turnId) invalidateQuestionItem(item);
    }
    this.#publish();
  }

  /**
   * #839: a confirmed root turn on a successor selection. Only a request ordered
   * after the selection authenticates it; then a terminal it already reported
   * (it can precede the start response) is applied at its own first position.
   */
  #noteSuccessorWork(event: TurnWorkTargetEvent): void {
    const selectionAt = this.#successorSelectionAt;
    if (selectionAt === undefined) return;
    this.#successorWorkAfter = Number.NEGATIVE_INFINITY;
    const after = event.requestAfterSequence;
    if (typeof after !== "number" || !Number.isSafeInteger(after)
      || after < selectionAt || after >= event.sequence) {
      return;
    }
    this.#successorWorkAfter = after;
    const terminal = this.#successorTerminals.get(event.turnId);
    if (terminal !== undefined && !this.#retiredTurns.includes(event.turnId)) {
      this.#applySuccessorTerminal(event.turnId, after, terminal.sequence, terminal.at);
    }
  }

  #asyncInput(): NativeCodexTuiRootAsyncInput {
    let unknown = this.#successorGapAt !== undefined || this.#gapUnattributedAt !== undefined || this.#gapTurns.size > 0;
    let chatDismissed = false;
    for (const item of this.#questions.values()) {
      if (item.pending.size > 0) return "pending";
      if (item.gap !== undefined) unknown = true;
      if (item.uncertain.size > 0) {
        const dismissal = this.#chatDismissed;
        if (dismissal !== undefined && dismissal.turnId === this.#rootTurnId
          && item.turnId === dismissal.turnId && item.since < dismissal.before) chatDismissed = true;
        else unknown = true;
      }
    }
    // Provisional questions are never pending proof: unresolved ones are unknown.
    const provisional = this.#provisional;
    if (provisional !== undefined) {
      for (const item of provisional.items.values()) {
        if (isUnresolved(item)) unknown = true;
      }
    }
    return unknown ? "unknown" : chatDismissed ? "chat-dismissed" : "none";
  }

  #observeInitialize(event: InitializeEvent): void {
    // The relay only emits this for its genuine client name AND capability.
    // Re-checking the capability keeps a malformed injected event from
    // establishing a connection generation.
    if (event.humanApprovalRequired !== true) return;
    if (this.#reconnect !== undefined && this.#connectionId === this.#closedConnectionId) {
      // The reconnecting TUI's new generation. It proves nothing until its own
      // exact resume of the kept thread; its backend answer is its own proof.
      this.#closeReason = undefined;
      this.#connectionId = event.connectionId;
      this.#generationRearms = 0;
      this.#backendVersion = undefined;
      this.#cleanInitialize = false;
      this.#publish();
      return;
    }
    if (this.#connectionId === undefined) {
      this.#connectionId = event.connectionId;
      this.#publish();
      return;
    }
    if (event.connectionId !== this.#connectionId) {
      // A second TUI connection means the one-generation premise is gone.
      this.withdraw("second-connection");
    }
  }

  /**
   * #682: the backend's own response to this generation's genuine initialize
   * (the connection fence above already matched). Recorded once; it changes no
   * published fact. A second response for the same generation is not a
   * handshake the relay can attribute, so it permanently clears the proof.
   */
  #observeBackendInitialize(event: BackendInitializeEvent): void {
    if (this.#backendVersion !== undefined) {
      this.#backendVersion = null;
      this.#cleanInitialize = false;
      return;
    }
    this.#cleanInitialize = event.correlated === true;
    const version = event.backendVersion;
    this.#backendVersion = typeof version === "string" && STABLE_VERSION.test(version) ? version : null;
  }

  #observeThreadCandidate(event: ThreadCandidateEvent): void {
    // Helper traffic is labelled by its request id and is a concurrent
    // internal, never a root; it must not withdraw a healthy ordinary root.
    if (event.requestIdKind === "native-helper") return;

    if (this.#reconnect !== undefined) {
      this.#observeReconnectThreadCandidate(event, this.#reconnect);
      return;
    }

    if (this.#candidateThreadId !== undefined || this.#rootThreadId !== undefined) {
      this.#observeSuccessorThreadCandidate(event);
      return;
    }

    if (this.#expectedThreadId !== undefined) {
      this.#observeRestoreThreadCandidate(event, this.#expectedThreadId);
      return;
    }

    if (event.origin !== "thread-start") {
      // A native resume/fork advances thread selection instead of proving a
      // fresh start. It is unsupported, not silently adopted.
      this.withdraw("thread-selection-advanced");
      return;
    }

    // A parented or ephemeral start is a child/helper structure, not a primary
    // thread-start candidate.
    if (event.parentThreadId !== undefined || event.ephemeral === true) return;

    this.#candidateThreadId = event.threadId;
    this.#publish();
  }

  /**
   * #839: a non-helper thread selection AFTER this connection's own initial
   * candidate. A parentless, non-ephemeral primary start, exact resume, or fork
   * re-arms the source on the response's thread (see "In-session successor
   * root"). A parented or ephemeral start stays ignored child/helper structure;
   * a parented or ephemeral resume or fork, an inexact resume, and a re-arm past
   * the bound withdraw exactly as before.
   */
  #observeSuccessorThreadCandidate(event: ThreadCandidateEvent): void {
    const primaryStart = event.origin === "thread-start";
    if (event.parentThreadId !== undefined || event.ephemeral === true) {
      if (!primaryStart) this.withdraw("thread-selection-advanced");
      return;
    }
    if (event.origin === "thread-resume" && event.requestedThreadId !== event.threadId) {
      this.withdraw("thread-selection-advanced");
      return;
    }
    if (this.#generationRearms >= MAX_SUCCESSOR_REARMS) {
      this.withdraw(primaryStart ? "second-primary-thread-start" : "thread-selection-advanced");
      return;
    }
    this.#rearm(event.threadId, evidenceSequence(event));
  }

  /**
   * The pending reconnect's first non-helper selection on its new genuine
   * connection. Only the exact parentless, non-ephemeral resume of the kept
   * thread restores it; a parented or ephemeral start stays ignored child
   * structure, and any other selection withdraws without rebinding.
   */
  #observeReconnectThreadCandidate(event: ThreadCandidateEvent, pending: PendingReconnect): void {
    const childShape = event.parentThreadId !== undefined || event.ephemeral === true;
    if (event.origin === "thread-start" && childShape) return;
    if (
      event.origin !== "thread-resume"
      || childShape
      || event.requestedThreadId !== pending.threadId
      || event.threadId !== pending.threadId
    ) {
      this.withdraw("reconnect-thread-mismatch");
      return;
    }
    const at = evidenceSequence(event);
    this.#reconnect = undefined;
    this.#candidateThreadId = pending.threadId;
    if (pending.bound) this.#rootThreadId = pending.threadId;
    // The thread has history and the closed gap was unobserved: its queue is
    // unproved and only an own turn requested after this resume ends that
    // (the #839 successor terminal rule, ordered on this generation).
    this.#successorSelectionAt = at;
    this.#successorGapAt = at;
    this.#recoveredAt = at;
    this.#settleProvisionalStop();
    this.#addStop(this.#rootStop, pending.stop, at);
    // Only an idle live-resume state can begin corroborating carried idle
    // display continuity; the newest turn at this resume must still be read.
    const idle = pending.idle;
    if (pending.bound && idle !== undefined && event.threadStatus === "idle") {
      // The no-stop candidate enters only a generation whose own genuine
      // initialize was cleanly correlated (no prelude) before this resume, and
      // only for a `completed` turn: an interrupted or failed one is display
      // evidence alone.
      const noStop = pending.noStop === true && idle.outcome === "completed"
        && this.#cleanInitialize && typeof this.#backendVersion === "string";
      this.#reconnectProof = Object.freeze({
        turnId: idle.turnId, outcome: idle.outcome, ...(noStop ? { noStop: true as const } : {}),
      });
    }
    this.#publish();
  }

  /**
   * The closed bound root's last positively known idle DISPLAY continuity:
   * idle after this exact turn's own live terminal (or a terminal a resume
   * anchor already corroborated on this generation), with the exact outcome
   * that established that idle state, never contradicted since, and an empty
   * async queue. Stop evidence is not
   * consulted: it is carried separately by the pending reconnect's stop level
   * and only the attested `completed` no-stop candidate may ever clear any of
   * it. An uncorroborated recovered proof that nothing has contradicted
   * carries forward unchanged, outcome included.
   */
  #carriedIdleTurn(): CarriedIdleTurn | undefined {
    const root = this.#rootThreadId;
    if (root === undefined) return undefined;
    const proof = this.#reconnectProof;
    if (proof !== undefined) return Object.freeze({ turnId: proof.turnId, outcome: proof.outcome });
    const activity = this.#activity;
    if (activity.state !== "idle" || activity.lastTurnId === null) return undefined;
    const display = this.#idleDisplay;
    if (display === undefined || display.threadId !== root || display.turnId !== activity.lastTurnId) return undefined;
    // Belt and braces: the replay cache must still name that same outcome.
    if (this.#endedTurns.get(terminalKey(root, display.turnId)) !== display.outcome) return undefined;
    if (this.#asyncInput() !== "none") return undefined;
    return Object.freeze({ turnId: display.turnId, outcome: display.outcome });
  }

  /** The kept or recovered thread's carried continuity is still pending proof. */
  #carriesIdle(): boolean {
    return this.#reconnect?.idle !== undefined || this.#reconnectProof !== undefined;
  }

  /**
   * Whether an event on the current generation could reflect root work,
   * stop, question, or operator input the carried continuity does not cover.
   * Evidence naming another thread does not; evidence naming no thread may be
   * the root's, so it does.
   */
  #threatensCarriedIdle(event: NativeCodexTuiRelayMetadataEvent): boolean {
    if (!this.#carriesIdle()) return false;
    const kept = this.#reconnect?.threadId ?? this.#rootThreadId;
    switch (event.kind) {
      case "turn-started":
      case "turn-terminal":
      case "turn-interrupt-request":
      case "turn-lifecycle-unreadable":
      case "item-phase":
      case "async-questions":
      case "async-question-reply":
      case "async-input-unreadable":
        return event.threadId === undefined || event.threadId === kept;
      case "ordinary-input":
      case "turn-work-target":
        return event.requestIdKind !== "native-helper";
      case "input-request":
      case "input-response":
        return true;
      case "thread-status":
        // Only a positively idle status of another thread is harmless; a
        // non-idle or unreadable root (or unattributed) status contradicts it.
        return (event.threadId === undefined || event.threadId === kept) && event.status !== "idle";
      case "thread-candidate":
        // A recovered selection's exact resume is the only selection that
        // keeps it; any later non-helper selection re-arms or withdraws.
        return event.requestIdKind !== "native-helper" && this.#reconnect === undefined;
      default:
        return false;
    }
  }

  #dropNoStopCandidate(): void {
    const pending = this.#reconnect;
    if (pending?.noStop === true) this.#reconnect = withoutNoStop(pending);
  }

  #voidCarriedIdle(): void {
    this.#reconnectProof = undefined;
    const pending = this.#reconnect;
    if (pending?.idle !== undefined) {
      this.#reconnect = Object.freeze({ threadId: pending.threadId, bound: pending.bound, stop: pending.stop });
    }
  }

  /**
   * The resume anchor's newest turn after an idle exact resume. Only the very
   * turn whose own live terminal the closed generation observed, reported
   * with EXACTLY that terminal's outcome (`completed`, `interrupted`, or
   * `failed`), with nothing contrary since, proves TURN continuity: no turn
   * ran in the gap. With the closed generation's positively empty question
   * queue (the TUI's queue is fed only by frames on its own tapped
   * connections, and any question since voided this proof) it also proves
   * input `none`. That is idle/`Ready` DISPLAY evidence only. By itself it
   * never proves the gap held no stop and never clears a recorded stop or
   * uncertainty (see "Corroborated idle continuity"): only a `completed`
   * proof carrying the attested no-stop candidate clears the gap's `unknown`
   * stop recorded at the resume, and nothing else re-arms delivery.
   */
  #observeResumeAnchor(event: ResumeAnchorTurnEvent): void {
    const proof = this.#reconnectProof;
    if (proof === undefined) return;
    this.#reconnectProof = undefined;
    const root = this.#rootThreadId;
    const recoveredAt = this.#recoveredAt;
    if (root === undefined || recoveredAt === undefined || event.threadId !== root
      || event.turnId !== proof.turnId || event.status !== proof.outcome) {
      return;
    }
    // The exact recorded outcome is kept, so a repeated reconnect carries it
    // again rather than a different (or completed) one.
    this.#rememberEnded(terminalKey(root, proof.turnId), proof.outcome);
    this.#idleDisplay = Object.freeze({ threadId: root, turnId: proof.turnId, outcome: proof.outcome });
    this.#activity = Object.freeze({ state: "idle" as const, lastTurnId: proof.turnId });
    this.#activityEvidenceAt = Math.max(this.#activityEvidenceAt, evidenceSequence(event));
    this.#successorGapAt = undefined;
    // Deliberately NOT a live queue-retirement fence: the recovered terminal is
    // history, so a question this generation publishes for the same turn is
    // still unconfirmed evidence (provisional, never none). Replay of the old
    // terminal stays fenced by the ended-turn record and the successor rule.
    // Display only, unless this is the attested, positively no-stop
    // `completed` path: no other outcome touches stop knowledge.
    if (proof.noStop === true && proof.outcome === "completed") this.#restoreContinuedNoStop(recoveredAt);
    this.#publish();
  }

  /**
   * Positive no-stop continuity (see "Corroborated idle continuity"): the
   * closed generation's attested complete view ended with no stop, nothing
   * intervened before this generation's genuine initialize, and this
   * generation re-proved the same idle completed history with nothing
   * contrary. Only the reconnect gap's own `unknown`, recorded at the resume,
   * is cleared; any explicit stop or later uncertainty stays.
   */
  #restoreContinuedNoStop(recoveredAt: number): void {
    const stop = this.#rootStop;
    if (!this.#cleanInitialize || this.#backendVersion === null
      || this.#provisionalStop.size !== 0 || stop.stopped !== Number.NEGATIVE_INFINITY
      || stop.unknown !== recoveredAt) {
      return;
    }
    stop.unknown = Number.NEGATIVE_INFINITY;
    this.#continuedNoStop = true;
  }

  /**
   * Attested no-stop continuity covers exactly the history it re-proved. Fresh
   * root input (a question, an unreadable question, an ordinary-input
   * submission, or a server approval or input request) or a non-idle or
   * unreadable root (or unattributed) status revokes it for good: the gap's
   * doubt returns as `unknown` at that event, which also fences a callback
   * write already under way. Only positively ordered own work (see
   * #trackOwnWork) ends the window; an accepted start then clears the doubt
   * its own submission projected, never a later stop.
   */
  #reviewContinuedNoStop(event: NativeCodexTuiRelayMetadataEvent): void {
    const root = this.#rootThreadId;
    let revoke = false;
    switch (event.kind) {
      case "ordinary-input":
        // A submission is not proof that new work began (it may be pending or
        // rejected): it revokes the historical proof. Only positively ordered
        // own work hands the root to live tracking (see #trackOwnWork).
        revoke = event.requestIdKind !== "native-helper" && (event.threadId === undefined || event.threadId === root);
        break;
      case "async-questions":
      case "async-input-unreadable":
        revoke = event.threadId === undefined || event.threadId === root;
        break;
      case "input-request":
      case "input-response":
        revoke = true;
        break;
      case "thread-status":
        revoke = (event.threadId === undefined || event.threadId === root) && event.status !== "idle";
        break;
      default:
        return;
    }
    if (!revoke) return;
    this.#continuedNoStop = false;
    this.#addStop(this.#rootStop, "unknown", evidenceSequence(event));
  }

  /**
   * A recoverable close of the current generation (see "Same-root TUI
   * reconnect recovery"). Keeps only the exact selected thread; every other
   * root and callback fact is discarded. False when the close withdraws.
   */
  #beginReconnect(reason: unknown, clientMetadataComplete: boolean, forwardingIncomplete: boolean): boolean {
    if (!this.#reconnectRecovery || !isRecoverableCloseReason(reason)) return false;
    // Scanned evidence the peer never received (a late terminal, say) is no
    // basis for idle or empty-queue continuity; stop evidence still counts.
    if (forwardingIncomplete) this.#voidCarriedIdle();
    let pending = this.#reconnect;
    if (pending !== undefined) {
      // A pending generation that closes before re-proving continuity never
      // passes the no-stop candidate on, and an explicit root stop it observed
      // before its resume (the pending reconnect scopes such evidence to the
      // root) is carried as a stop, never lost to the gap's `unknown`.
      pending = withoutNoStop(pending);
      this.#settleProvisionalStop();
      if (pending.stop !== "stopped" && this.#rootStop.stopped > this.#ownWorkAfter) {
        pending = Object.freeze({ ...pending, stop: "stopped" as const });
      }
    } else {
      const threadId = this.#rootThreadId ?? this.#candidateThreadId;
      if (threadId === undefined || !this.#attestedEmpty) return false;
      // An outstanding stop stays a stop; otherwise the unobserved gap may
      // hide one, so stop knowledge is unknown, never none.
      this.#settleProvisionalStop();
      const stop = this.#rootStop.stopped > this.#ownWorkAfter ? "stopped" as const : "unknown" as const;
      // Idle display continuity carries with its exact outcome whatever the
      // stop level; the stop level itself is carried just above, unchanged.
      const idle = forwardingIncomplete ? undefined : this.#carriedIdleTurn();
      // Only an explicit, positively observed `none` over an attested complete
      // generation after a `completed` turn becomes a candidate; the prior
      // gap's `unknown`, an interrupted turn, and a failed turn never do.
      // #911: an attested close with a request still open is defensively never
      // positive continuity. Sticky callback balance uncertainty is callback-
      // only and independent of user-stop evidence, so it never vetoes it.
      const noStop = idle !== undefined && idle.outcome === "completed" && clientMetadataComplete
        && this.#reconnectProof === undefined && this.callbackFacts()?.userStop === "none"
        && this.#serverInputRequests.size === 0;
      pending = Object.freeze({
        threadId,
        bound: this.#rootThreadId !== undefined,
        stop,
        ...(idle === undefined ? {} : { idle }),
        ...(noStop ? { noStop: true as const } : {}),
      });
    }
    this.#discardRootFacts();
    // #911: the closed generation's request ids belong to it alone, but its
    // unresolved input stays callback-only uncertainty for the threads it named.
    this.#retireServerInputGeneration();
    // Question evidence other threads published on the closed generation is
    // not evidence about any later selection.
    this.#unselectedQuestionThreads.clear();
    this.#unselectedQuestionOverflow = false;
    this.#reconnect = pending;
    this.#closedConnectionId = this.#connectionId;
    this.#closeReason = reason;
    this.#backendVersion = undefined;
    this.#cleanInitialize = false;
    this.#publish();
    return true;
  }

  #dropCloseReason(): void {
    if (this.#closeReason === undefined) return;
    this.#closeReason = undefined;
    this.#publish();
  }

  /**
   * Restore mode's non-helper thread candidates. Only the first resume whose
   * requested id, response id, and expected id are all B, with a parentless,
   * non-ephemeral shape, names the candidate. The candidate's queue is the one
   * already kept privately for B, so held live knowledge carries over without
   * a duplicate event.
   */
  #observeRestoreThreadCandidate(event: ThreadCandidateEvent, expected: string): void {
    // Only the initial selection reaches here: once the exact restore named its
    // candidate, later selections are successor re-arms (#839).
    if (event.origin === "thread-start") {
      // A parented or ephemeral start is child/helper structure, ignored
      // exactly as in fresh mode. A primary start before the exact restore is a
      // fresh selection, which a restored root never adopts.
      if (event.parentThreadId !== undefined || event.ephemeral === true) return;
      this.withdraw("thread-selection-advanced");
      return;
    }
    if (event.origin === "thread-fork") {
      // A fork before the exact restore advances selection beyond it.
      this.withdraw("thread-selection-advanced");
      return;
    }
    if (
      event.requestedThreadId !== expected
      || event.threadId !== expected
      || event.parentThreadId !== undefined
      || event.ephemeral === true
    ) {
      this.withdraw("restored-thread-mismatch");
      return;
    }
    this.#candidateThreadId = expected;
    this.#publish();
  }

  #observeTurnWorkTarget(event: TurnWorkTargetEvent): void {
    if (event.requestIdKind === "native-helper") return;

    const candidate = this.#candidateThreadId;
    if (candidate === undefined) {
      // Work without this connection's own fresh start proves no fresh root.
      this.withdraw("work-without-fresh-thread");
      return;
    }
    if (event.threadId !== candidate) {
      this.withdraw("work-on-another-thread");
      return;
    }

    const recoveredAt = this.#recoveredAt;
    if (recoveredAt !== undefined && !isRequestedAtOrAfter(event, recoveredAt)) {
      // Work requested before the exact resume (or with no request order) was
      // never validated for the recovered selection: it binds nothing,
      // publishes no turn or tool, and proves no activity or own work.
      this.#activity = UNKNOWN_ACTIVITY;
      this.#activityEvidenceAt = Math.max(this.#activityEvidenceAt, evidenceSequence(event));
      return;
    }

    if (this.#rootThreadId === undefined) {
      if (!this.#attestedEmpty) {
        // The empty owned-backend witness is part of the fresh root proof.
        this.withdraw("backend-attestation-unavailable");
        return;
      }
      this.#rootThreadId = candidate;
      this.#rootTurnId = event.turnId;
      // A pre-bind private tool is published only if it can belong to this
      // first root turn. An explicit different turn means it is stale.
      if (this.#tool !== undefined && this.#tool.turnId !== undefined && this.#tool.turnId !== event.turnId) {
        this.#tool = undefined;
      }
      this.#pendingTool = undefined;
      this.#confirmQueueTurn(event.turnId);
      this.#noteSuccessorWork(event);
      this.#trackOwnWork(event);
      this.#publish();
      return;
    }

    if (this.#rootTurnId === event.turnId) return;
    this.#confirmQueueTurn(event.turnId);
    this.#noteSuccessorWork(event);
    this.#trackOwnWork(event);
    // A new root turn replaces the previous turn's current tool. A rooted tool
    // start already observed for THIS newly confirmed turn (its item notification
    // can precede the turn/start response projection) is preserved rather than
    // discarded, so a later attach still sees the positively running tool.
    this.#rootTurnId = event.turnId;
    const provisional = this.#pendingTool;
    this.#pendingTool = undefined;
    this.#tool = provisional !== undefined && provisional.turnId === event.turnId ? provisional : undefined;
    this.#publish();
  }

  #observeItemPhase(event: ItemPhaseEvent): void {
    const root = this.#rootThreadId ?? this.#candidateThreadId;
    // Missing and unrelated thread ids are never attributed.
    if (root === undefined || event.threadId === undefined || event.threadId !== root) return;
    // Only the relay's closed canonical tool categories are root activity.
    const category = event.toolCategory;
    if (category === undefined) return;

    if (event.phase === "started") {
      // A recovered thread has history: a tool start with no turn id cannot be
      // attributed to its newly confirmed work, before or after binding.
      if (this.#recoveredAt !== undefined && event.turnId === undefined) return;
      const turnId = event.turnId ?? this.#rootTurnId;
      const next: NativeCodexTuiRootToolFact = Object.freeze({
        itemId: event.itemId,
        category,
        phase: "started" as const,
        ...(turnId === undefined ? {} : { turnId }),
      });
      // A rooted start whose own turn has not yet been confirmed may precede the
      // turn/start response projection. Retain ONE bounded provisional fact and
      // publish it only when a later work target confirms that exact turn. This
      // is current closed state, not a per-turn event history.
      // A restored-bound root (reconnect) has no confirmed turn yet: its tool
      // waits for that exact own turn exactly like a next turn's early tool.
      const restoredUnconfirmed = this.#rootThreadId !== undefined && this.#rootTurnId === undefined;
      if (restoredUnconfirmed
        || (this.#rootTurnId !== undefined && event.turnId !== undefined && event.turnId !== this.#rootTurnId)) {
        if (!sameTool(next, this.#pendingTool)) this.#pendingTool = next;
        return;
      }
      if (sameTool(next, this.#tool)) return;
      this.#tool = next;
      this.#publish();
      return;
    }

    const current = this.#tool;
    // A recovered candidate has no root turn yet, but its private tool is
    // scoped to an explicit turn: another turn's completion is not its own.
    const toolTurn = this.#rootTurnId ?? (this.#recoveredAt === undefined ? undefined : current?.turnId);
    const oldTurn = toolTurn !== undefined
      && event.turnId !== undefined
      && event.turnId !== toolTurn;
    // A completion is a rooted fact only for the current tool; a completion
    // whose start this source never retained is not reconstructed.
    if (current === undefined || current.itemId !== event.itemId || oldTurn) {
      // A completion of the bounded provisional tool is retained privately so
      // its confirmed turn does not later publish a stale "started" phase. It
      // never affects the current root turn's label.
      const pending = this.#pendingTool;
      if (
        pending !== undefined
        && pending.itemId === event.itemId
        && pending.turnId !== undefined
        && (event.turnId === undefined || event.turnId === pending.turnId)
        && pending.phase === "started"
      ) {
        this.#pendingTool = Object.freeze({
          itemId: pending.itemId,
          category: pending.category,
          phase: "completed" as const,
          turnId: pending.turnId,
        });
      }
      return;
    }
    if (current.phase === "completed") return;
    this.#tool = Object.freeze({
      itemId: current.itemId,
      category: current.category,
      phase: "completed" as const,
      ...(current.turnId === undefined ? {} : { turnId: current.turnId }),
    });
    this.#publish();
  }

  /* ------------------------------------------- callback facts (never published) */

  /**
   * Once a root thread is known, keep only its own pre-root stop evidence and
   * drop every other thread's. Idempotent; called before any evidence is used.
   */
  #settleProvisionalStop(): void {
    if (this.#provisionalStop.size === 0) return;
    const thread = this.#queueThread();
    if (thread === undefined) return;
    const own = this.#provisionalStop.get(thread);
    if (own !== undefined) this.#foldStop(own);
    this.#provisionalStop.clear();
  }

  #foldStop(evidence: CallbackStopEvidence): void {
    this.#rootStop.stopped = Math.max(this.#rootStop.stopped, evidence.stopped);
    this.#rootStop.unknown = Math.max(this.#rootStop.unknown, evidence.unknown);
  }

  /**
   * The stop evidence scope for traffic naming `threadId`: the root's when it
   * names the known root thread or no readable thread at all (it may be the
   * root's), nothing for a sibling once the root thread is known, and a
   * bounded per-thread entry before then. An evicted entry is folded into the
   * root's evidence: overflow loses scoping, never a stop.
   */
  #stopScope(threadId: string | undefined): CallbackStopEvidence | undefined {
    const thread = this.#queueThread();
    if (thread !== undefined) return threadId === undefined || threadId === thread ? this.#rootStop : undefined;
    if (threadId === undefined) return this.#rootStop;
    // A pending reconnect already knows its exact thread: only that thread's
    // (or unattributable) evidence can be its stop; another thread's is none of it.
    const reconnecting = this.#reconnect;
    if (reconnecting !== undefined) return threadId === reconnecting.threadId ? this.#rootStop : undefined;
    let scope = this.#provisionalStop.get(threadId);
    if (scope === undefined) {
      scope = noStopEvidence();
      this.#provisionalStop.set(threadId, scope);
      if (this.#provisionalStop.size > CALLBACK_EVIDENCE_FENCE) {
        const [oldestThread, oldest] = this.#provisionalStop.entries().next().value as [string, CallbackStopEvidence];
        this.#provisionalStop.delete(oldestThread);
        this.#foldStop(oldest);
      }
    }
    return scope;
  }

  #addStop(scope: CallbackStopEvidence, level: "stopped" | "unknown", at: number): void {
    if (level === "stopped") scope.stopped = Math.max(scope.stopped, at);
    else scope.unknown = Math.max(scope.unknown, at);
  }

  #rememberEnded(key: string, status: TurnTerminalStatus): void {
    this.#endedTurns.delete(key);
    this.#endedTurns.set(key, status);
    if (this.#endedTurns.size > CALLBACK_EVIDENCE_FENCE) {
      const oldest = this.#endedTurns.keys().next();
      if (!oldest.done) this.#endedTurns.delete(oldest.value);
    }
  }

  /**
   * This connection's own successful root `turn/start` began own work. Stop
   * evidence is cleared only up to the request's own relay position; without
   * one, nothing is cleared. A turn that already ended is never made busy
   * again, and the reply names the CURRENT turn only when its request is newer
   * than the latest lifecycle evidence and the latest own request; otherwise,
   * unless it names the turn already busy, activity is unknown.
   */
  #trackOwnWork(event: TurnWorkTargetEvent): void {
    this.#settleProvisionalStop();
    const after = event.requestAfterSequence;
    const previousOwnWork = this.#ownWorkAfter;
    const ordered = typeof after === "number"
      && Number.isSafeInteger(after)
      && after >= 0
      && after < event.sequence;
    if (ordered) this.#ownWorkAfter = Math.max(previousOwnWork, after);
    // Positively ordered own work hands the root back to live knowledge.
    if (ordered && after > previousOwnWork) this.#continuedNoStop = false;
    if (this.#endedTurns.has(terminalKey(event.threadId, event.turnId))) return;
    const active = this.#activity;
    if (active.state === "busy" && active.turnId === event.turnId) return;
    if (!ordered || after < this.#activityEvidenceAt || after <= previousOwnWork) {
      this.#activity = UNKNOWN_ACTIVITY;
      this.#activityEvidenceAt = evidenceSequence(event);
      return;
    }
    this.#activity = Object.freeze({ state: "busy" as const, turnId: event.turnId });
  }

  #trackTurnStarted(event: TurnStartedEvent): void {
    this.#settleProvisionalStop();
    const thread = this.#queueThread();
    if (thread === undefined || event.threadId !== thread) return;
    if (this.#endedTurns.has(terminalKey(event.threadId, event.turnId))) return;
    this.#activityEvidenceAt = evidenceSequence(event);
    this.#activity = Object.freeze({ state: "busy" as const, turnId: event.turnId });
  }

  #trackTurnTerminal(event: TurnTerminalEvent): void {
    this.#settleProvisionalStop();
    const thread = this.#queueThread();
    const scope = this.#stopScope(event.threadId);
    if (scope === undefined) return; // Sibling, helper, or child.
    const turnId = event.turnId;
    const key = terminalKey(event.threadId, turnId);
    const prior = this.#endedTurns.get(key);
    // An exact replay is not new evidence and never re-stops or rewinds.
    if (prior === event.status) return;
    const at = evidenceSequence(event);
    if (thread !== undefined) this.#activityEvidenceAt = at;
    if (prior !== undefined) {
      // A conflicting terminal for an ended turn: contradictory evidence is
      // never "none". Activity already moved on this turn's first terminal.
      this.#addStop(scope, event.status === "interrupted" ? "stopped" : "unknown", at);
      this.#rememberEnded(key, event.status);
      // The outcome that established idle display is contradicted: that turn
      // no longer carries display continuity (stop tracking is unchanged).
      const display = this.#idleDisplay;
      if (display !== undefined && terminalKey(display.threadId, display.turnId) === key) this.#idleDisplay = undefined;
      return;
    }
    if (event.status === "interrupted") this.#addStop(scope, "stopped", at);
    else if (event.status === "failed") this.#addStop(scope, "unknown", at);
    if (thread !== undefined) {
      const active = this.#activity;
      if (active.state === "busy" && active.turnId === turnId) {
        this.#activity = Object.freeze({ state: "idle" as const, lastTurnId: turnId });
        this.#idleDisplay = Object.freeze({ threadId: event.threadId, turnId, outcome: event.status });
      } else if (active.state !== "busy") {
        // A root turn this source never saw active has ended: activity was missed.
        this.#activity = UNKNOWN_ACTIVITY;
      }
    }
    this.#rememberEnded(key, event.status);
  }

  #trackInterruptRequest(event: TurnInterruptRequestEvent): void {
    this.#settleProvisionalStop();
    const scope = this.#stopScope(event.threadId);
    if (scope === undefined) return; // A sibling's, helper's, or child's stop.
    // A stop naming a thread is that thread's stop (whichever turn it names);
    // one naming no readable thread only may be the root's.
    const at = evidenceSequence(event);
    this.#addStop(scope, event.threadId === undefined ? "unknown" : "stopped", at);
    // A helper's interrupt stops the root just the same, but is not the user's.
    if (event.requestIdKind !== "native-helper" && event.threadId !== undefined && event.threadId === this.#queueThread()) {
      this.#userInterruptAt = Math.max(this.#userInterruptAt, at);
    }
  }

  #trackLifecycleUnreadable(event: TurnLifecycleUnreadableEvent): void {
    this.#settleProvisionalStop();
    const scope = this.#stopScope(event.threadId);
    if (scope === undefined) return;
    if (this.#queueThread() !== undefined) {
      this.#activity = UNKNOWN_ACTIVITY;
      this.#activityEvidenceAt = evidenceSequence(event);
    }
    // An unreadable completion may have hidden a stop.
    if (event.method === "turn/completed") this.#addStop(scope, "unknown", evidenceSequence(event));
  }

  #publish(): void {
    const next = this.#buildSnapshot();
    if (sameSnapshot(next, this.#snapshot)) return;
    this.#snapshot = next;
    const watcher = this.#watcher;
    if (watcher !== undefined) this.#deliver(watcher, next);
  }

  #deliver(listener: (snapshot: NativeCodexTuiRootFactsSnapshot) => void, snapshot: NativeCodexTuiRootFactsSnapshot): void {
    try {
      listener(snapshot);
    } catch {
      // A consumer throw is contained; it cannot corrupt relay forwarding.
    }
  }

  #buildSnapshot(): NativeCodexTuiRootFactsSnapshot {
    const connectionId = this.#connectionId;
    if (this.#withdrawn !== undefined) {
      const closeReason = this.#closeReason;
      return Object.freeze({
        phase: "withdrawn" as const,
        ...(connectionId === undefined ? {} : { connectionId }),
        withdrawal: this.#withdrawn,
        ...(closeReason === undefined ? {} : { closeReason }),
      });
    }
    if (this.#reconnect !== undefined) {
      // Temporary: no thread, turn, tool, or input is claimed while reconnecting.
      const closeReason = this.#closeReason;
      return Object.freeze({
        phase: "reconnecting" as const,
        ...(connectionId === undefined ? {} : { connectionId }),
        ...(this.#selection === 0 ? {} : { selection: this.#selection }),
        ...(closeReason === undefined ? {} : { closeReason }),
      });
    }
    const rootThreadId = this.#rootThreadId;
    if (rootThreadId !== undefined) {
      const rootTurnId = this.#rootTurnId;
      const tool = this.#tool;
      return Object.freeze({
        phase: "bound" as const,
        ...(connectionId === undefined ? {} : { connectionId }),
        ...(this.#selection === 0 ? {} : { selection: this.#selection }),
        rootThreadId,
        ...(rootTurnId === undefined ? {} : { rootTurnId }),
        ...(tool === undefined ? {} : { tool }),
        asyncInput: this.#asyncInput(),
      });
    }
    const candidateThreadId = this.#candidateThreadId;
    if (candidateThreadId !== undefined) {
      // No root thread id or tool is published for a candidate. Its owner-only
      // fresh binding is named only when the whole fresh proof short of the
      // first own turn is positively known.
      const fresh = this.#attestedEmpty && connectionId !== undefined;
      return Object.freeze({
        phase: "candidate" as const,
        ...(connectionId === undefined ? {} : { connectionId }),
        ...(fresh
          ? { ...(this.#selection === 0 ? {} : { selection: this.#selection }), candidateThreadId, asyncInput: this.#asyncInput() }
          : {}),
      });
    }
    if (connectionId !== undefined) return Object.freeze({ phase: "connected" as const, connectionId });
    return EMPTY_SNAPSHOT;
  }
}

function sameSnapshot(a: NativeCodexTuiRootFactsSnapshot, b: NativeCodexTuiRootFactsSnapshot): boolean {
  return a.phase === b.phase
    && a.connectionId === b.connectionId
    && a.selection === b.selection
    && a.rootThreadId === b.rootThreadId
    && a.rootTurnId === b.rootTurnId
    && a.candidateThreadId === b.candidateThreadId
    && a.asyncInput === b.asyncInput
    && a.withdrawal === b.withdrawal
    && a.closeReason === b.closeReason
    && sameTool(a.tool, b.tool);
}

const GENERATION_CLOSE_REASONS: ReadonlySet<string> = new Set<NativeCodexTuiRelayGenerationCloseReason>([
  "client-closed",
  "backend-closed",
  "backend-handshake-rejected",
  "handshake-timeout",
  "preflight-overflow",
  "relay-stopped",
]);

/** Own work whose REQUEST is positively ordered at or after `at` on its generation. */
function isRequestedAtOrAfter(event: TurnWorkTargetEvent, at: number): boolean {
  const after = event.requestAfterSequence;
  return typeof after === "number" && Number.isSafeInteger(after) && after >= at && after < event.sequence;
}

/** Stream-end reasons a pending TUI reconnect may follow; every other close is terminal. */
function isRecoverableCloseReason(value: unknown): value is "client-closed" | "backend-closed" {
  return value === "client-closed" || value === "backend-closed";
}

function isGenerationCloseReason(value: unknown): value is NativeCodexTuiRelayGenerationCloseReason {
  return typeof value === "string" && GENERATION_CLOSE_REASONS.has(value);
}

function sameTool(a: NativeCodexTuiRootToolFact | undefined, b: NativeCodexTuiRootToolFact | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.itemId === b.itemId
    && a.category === b.category
    && a.phase === b.phase
    && a.turnId === b.turnId;
}
