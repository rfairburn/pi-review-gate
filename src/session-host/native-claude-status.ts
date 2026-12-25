/**
 * Pure Claude Code native foreground/question/activity reducer (native Claude
 * sidebar status source phase).
 *
 * This module turns already-parsed, already-owned Claude Code hook lifecycle
 * payloads into the sidebar foreground slice a host may publish: root-foreground
 * busy, pending-input presence for actual observed question requests, and the
 * current/last tool TYPE label. It performs no IO of any kind: no transport, no
 * hook registration, no process, filesystem, config, or provider work. The
 * owning hook-source adapter (a separate phase) binds each payload to the exact
 * owned PTY incarnation and decides which capability it can declare; this
 * reducer only reduces what a payload positively states.
 *
 * Source basis (installed Claude Code 2.1.325 hook envelope, read from the
 * shipped binary): every hook payload carries `session_id`, `cwd`,
 * `hook_event_name`, and optional `agent_id`/`prompt_id`; `UserPromptSubmit` is
 * a real accepted turn, `Stop`/`StopFailure` are turn-end BOUNDARIES THIS
 * OBSERVER CANNOT PROVE FINAL (another operator `Stop` hook may block and
 * continue the same turn, and this observer registering its own hook with
 * `onFailure: "continue"` does not change that), `PreToolUse`/`PostToolUse`/
 * `PostToolUseFailure` share one `tool_use_id` request identity, and
 * `SessionStart`/`SessionEnd` bound a native session scope. `PreToolUse` for
 * `AskUserQuestion` is a pending QUESTION REQUEST, not proof that a
 * human-visible dialog was painted (a classifier can gate it), and the matching
 * `Post*` closes the request irrespective of whether any answer is present.
 *
 * Honesty rules this module enforces:
 * - Unknown is the initial state. A recognized payload whose own fields cannot
 *   be read withdraws exactly the observations that payload would have
 *   supported (foreground, or the pending-request census) instead of leaving a
 *   stale Ready, running, or "none remain" claim in place, and says which of
 *   them it withdrew as closed `affects` facts on the outcome, so a caller never
 *   has to widen that judgement or re-derive it from reason names.
 * - Nothing here fabricates a Ready/idle claim from a process that merely looks
 *   quiet, from missing data, from quiet output, or from the arrival of this
 *   observer's own `Stop` hook. A `StopFailure` boundary makes the foreground
 *   unverifiable, and so does a `Stop` whenever there is no positively observed
 *   active turn to preserve. Where this source DID observe the root turn running,
 *   that `busy: true` and its tool TYPE stand through an unproven `Stop` — a
 *   candidate boundary is not evidence that the work it watched ended — until the
 *   ordered terminal witness, newer observed root work, a real contradiction, or a
 *   loss of the lane that observed it replaces that projection. Either way
 *   {@link NativeClaudeStatusReducer.confirmTurnEnd}, driven by a terminal record
 *   the source actually read, is what establishes `busy: false` and `Ready` for a
 *   turn that ran, and a `Stop` never turns an unknown or idle foreground into a
 *   running one. The only idle claim made
 *   BEFORE any prompt is the one the run's own owner is entitled to make about a
 *   process it launched itself
 *   ({@link NativeClaudeStatusReducer.observeOwnedStartup}) or restates from a
 *   `startup`/`clear` boundary once it has read that source and found nothing
 *   recorded in it ({@link NativeClaudeStatusReducer.confirmFreshStart}).
 *   {@link NativeClaudeTurnEndConfirmation} states the source-grounded
 *   rootness, sufficiency, and binding rules the acquisition layer must satisfy;
 *   this module never tails a transcript, reconstructs a census, or ranks source
 *   records against each other.
 * - A definitive question census yields `pendingInput: false` only for a scope a
 *   genuine root `SessionStart` with a readable identity established as fully
 *   observed: that same boundary vouches the census EMPTY (no request can have
 *   opened before this scope began), and it stays false while this reducer can
 *   vouch that no observed request remains open. A scope adopted mid-stream or
 *   released by invalidation keeps that claim unknown. A root request that was
 *   still open when a CONFIRMED root turn end was read ended with that turn: the
 *   provider stated the turn over, so nothing is awaiting input any more, and the
 *   census stays definitive instead of being stranded as unknown forever.
 * - A census HOLE (an unobservable edge) is held per provenance: one fact for the
 *   root conversation and one for subagent contexts. A root hole ends at the
 *   next accepted root prompt or confirmed root turn end — the root is no longer
 *   stopped on anything it could have asked unobserved — while every request
 *   this reducer positively knows stays open on its own identity until its own
 *   close. A subagent hole is never repaired by a root event or by silence; only
 *   a new genuine root scope boundary ends it. A payload that disputes exactly
 *   one known open request (its own identity, a mismatched correlation) leaves
 *   that request pending instead of opening a scope-wide hole, so its own exact
 *   close recovers the census.
 * - A subagent hole is ATTRIBUTED where the payload positively names the child it
 *   came from: the provider's `agent_id` is that child's identity, so the hole is
 *   one child's, not the whole subagent provenance's. A child's own hole ends when
 *   the caller reports that child's DEFINITIVE execution end
 *   ({@link NativeClaudeStatusReducer.noteAgentExecutionEnd}) — a child that has
 *   actually ended cannot still be holding a request this observer failed to see.
 *   A turn boundary that only parked it, another child's end, and every root-side
 *   recovery clear nothing. A hole the payload cannot attribute to a readable child
 *   (an unusable scope, a payload naming no session, a ledger that overflowed) stays
 *   provenance-wide and ends only at a new genuine root scope boundary, exactly as
 *   before: attribution is granted by evidence, never assumed.
 * - A brand-new scope can also be shown IDLE before its first prompt, but only on
 *   two facts the caller actually has: the provider's own `SessionStart` said
 *   `source` is `startup` or `clear` (the closed values for a new owned startup
 *   and `/clear`, never `resume`, `compact`, `fork`, or an unreadable value), and
 *   the caller then positively read the bound source and found NO prerecorded
 *   work. {@link NativeClaudeStatusReducer.confirmFreshStart} is that second
 *   half; without it the fresh scope keeps an unknown foreground exactly as before.
 *   A host that launched the process itself needs no such read: it states the
 *   empty baseline from its own spawn, and that vouch is what lets the provider's
 *   later `SessionStart` rebind the scope without blinking the row through
 *   unknown. Either way the claim dies the moment real work is observed.
 * - A `/resume` typed at an idle prompt keeps the row idle (#790). The provider
 *   reports it as a root `SessionEnd(reason: resume)` and then a root
 *   `SessionStart(source: resume)`. When the end finds the root idle with nothing
 *   pending, no turn is running in this process, and the resumed history cannot
 *   start one. So that idle claim stands from the end through its paired start. It
 *   is never made over a running, unknown, or stopped-on-input foreground, and any
 *   root work or possible question before the start ends it, input none included.
 *   `/branch` sends that same end and then a `SessionStart(source: fork)` under the
 *   same prompt id, and is treated the same. Any other `fork` is an Agents-view move or
 *   a background copy, whose turn may still be running, so it carries nothing.
 * - A question request also terminates when the source shows its OWN persisted
 *   `tool_result` for that exact `tool_use_id` — the shape a declined or
 *   cancelled question leaves behind when no `Post*` hook ever arrived. That
 *   closure reads the request identity only: no answer, annotation, error text,
 *   or result content is ever read, retained, or compared.
 * - A root question request that is still open is the provider stopped on input:
 *   the PUBLISHED foreground is `busy: false` beside `pendingInput: true`, the same
 *   stopped-on-input foreground the host uses for any session waiting on a human,
 *   while the observed turn underneath it is kept — so closing the request returns
 *   the running foreground instead of a stale `Ready` or a turn end this source
 *   never saw. The claim is qualified to that ONE request and the prompt it stands
 *   in: it is never armed while another root tool request is still open (that is
 *   work demonstrably in flight), it ends with its own request, and a request from
 *   an earlier prompt that stays open cannot keep the row looking paused. A newer
 *   root prompt or tool, model output after a confirmed blocked `Stop`, or a turn-end
 *   boundary ends it at once, and a subagent's question
 *   never blocks the root foreground. A stopped-on-input foreground is not an IDLE
 *   claim: `idleForegroundPublished()` is the only answer to "can newer root work
 *   contradict this?", and newer root work withdraws the foreground while keeping
 *   every open request's identity for its own close edge.
 * - Only the tool TYPE is retained. Tool arguments, commands, results, question
 *   text, answers, annotations, and transcripts are never read into state, and
 *   the fixed labels reuse the existing `Working`/`Ready` convention.
 * - Subagent-scoped events never mark the root foreground Ready, never rebind
 *   or bind the root scope, and never replace root tool activity — including an
 *   accepted subagent question request, which stays foreground-neutral. An
 *   accepted root question request IS positively observed root tool work, so it
 *   establishes running without replacing an existing last-tool label. A question
 *   request observed in an actual subagent context stays pending on its own
 *   edges, including across a root turn end.
 * - The snapshot carries no ownership or activity counts: this reducer never
 *   synthesizes a task/shell count from lifecycle transitions, and it declares
 *   no capability. The future source adapter declares capability from what its
 *   actual source supports.
 * - Session and prompt correlation here is reduction hygiene only. It is not
 *   proof of a Pi conversation identity, and no global event ordering or
 *   sequence proof is invented or implied: an event that conflicts with the
 *   session or prompt this reducer positively observed is rejected rather than
 *   ranked against it. A question closure is correlated against its own recorded
 *   request, so a request observed during an earlier prompt still closes
 *   correctly once a newer prompt is the current foreground.
 */

import { isRecord } from "../record-guard";
import type { InstanceStatusUpdate } from "./instances";
import { sanitizeActivityLine } from "./protocol";

/**
 * The foreground slice this provider observation covers. It is a structural
 * Pick of the existing status update rather than a parallel all-fields shape,
 * so the host sink accepts it unchanged and any count, capability, or surface
 * field stays owned by the source adapter that can actually support it.
 */
export type NativeClaudeForegroundObservation = Pick<
  InstanceStatusUpdate,
  "busy" | "pendingInput" | "activity"
>;

/**
 * The observation axes this reducer owns, and the closed width a degradation can
 * reach. `foreground` is the root busy claim and its activity label;
 * `questionCensus` is the pending-input answer for this scope. Nothing else is a
 * reducer fact: background membership, the run's scope binding, and the health of
 * the lane a payload arrived on belong to the caller, and no unreadable payload
 * here says anything about them.
 */
export const NATIVE_CLAUDE_OBSERVATION_AXES = Object.freeze(["foreground", "questionCensus"] as const);

export type NativeClaudeObservationAxis = (typeof NATIVE_CLAUDE_OBSERVATION_AXES)[number];

/** Stable, payload-free reason code for one reduce outcome. */
export type NativeClaudeReduceReason =
  | "scope-rebound"
  | "scope-rebound-unidentified"
  | "scope-ended"
  | "turn-submitted"
  | "turn-end-candidate"
  | "turn-ended-confirmed"
  | "turn-continues-confirmed"
  | "turn-failed"
  | "interrupt-candidate"
  | "interrupt-unidentified"
  | "turn-interrupted"
  | "interrupt-superseded"
  | "non-root-terminal-record"
  | "terminal-record-inconclusive"
  | "duplicate-terminal-record"
  | "unbound-terminal-record"
  | "question-request-open"
  | "question-request-closed"
  | "tool-type-observed"
  | "tool-completed"
  | "question-block-resumed"
  | "subagent-scope"
  | "stale-session"
  | "stale-prompt"
  | "unbound-session"
  | "scope-closed"
  | "unsupported-event"
  | "duplicate-question-open"
  | "duplicate-question-close"
  | "duplicate-tool-close"
  | "stale-tool-close"
  | "tool-close-unobserved"
  | "malformed-envelope"
  | "malformed-scope"
  | "tool-name-unavailable"
  | "tool-close-unidentified"
  | "question-request-unidentified"
  | "question-close-unidentified"
  | "question-close-unobserved"
  | "question-close-prompt-mismatch"
  | "question-census-capacity"
  | "question-tool-result-unobserved"
  | "fresh-start-confirmed"
  | "fresh-start-superseded"
  | "startup-baseline"
  | "startup-baseline-superseded"
  | "duplicate-session-start";

/**
 * Explicit reduce outcome, so a caller never republishes a stale ignored event
 * as a fresh observation:
 * - `applied`: the event positively changed state; `snapshot` is the new value.
 * - `ignored`: nothing was claimed from it (unrelated kind, stale session or
 *   prompt correlation, or a duplicate edge); NO snapshot is returned and none
 *   must be submitted.
 * - `invalid`: a recognized event kind arrived with unusable payload, so the
 *   observations that payload would have supported are withdrawn as
 *   unverifiable; `snapshot` is the degraded value (never a fabricated zero,
 *   none, or Ready. `affects` states exactly which observation axes that payload
 *   contradicted — the closed facts the reducer itself judges, so a caller never
 *   has to re-derive them from a reason list and never has to guess how wide the
 *   damage is. Everything outside `affects` is stated by the degraded snapshot
 *   UNCHANGED on purpose, and a caller must not withdraw more than the reducer
 *   declares: a payload that could not be read is not evidence about a category
 *   it never touched. Losing the lane a payload arrived on is a separate,
 *   authenticated fact and is never something this reducer can state.
 */
export type NativeClaudeReduceResult =
  | {
      readonly outcome: "applied";
      readonly reason: NativeClaudeReduceReason;
      readonly snapshot: NativeClaudeForegroundObservation;
    }
  | { readonly outcome: "ignored"; readonly reason: NativeClaudeReduceReason }
  | {
      readonly outcome: "invalid";
      readonly reason: NativeClaudeReduceReason;
      /**
       * The closed axes this unreadable payload actually contradicted. Empty when
       * its readable fields rule out both (a payload refused for its missing
       * session whose kind could reach neither axis).
       */
      readonly affects: readonly NativeClaudeObservationAxis[];
      /**
       * The child whose recoverable census hole this event opened or renewed, when
       * the caller owns the source this edge arrived on. Only an identity here is
       * evidence about a specific child's conversation: a hole the caller could not
       * attribute is deliberately absent, and no child's end can resolve it.
       */
      readonly childCensusHoleId?: string;
      readonly snapshot: NativeClaudeForegroundObservation;
    };

/**
 * The persisted root stop-hook summary fields a source actually read, in the
 * camelCase shape the native record stores them in. Only emptiness and the
 * boolean outcome are observed: hook error and additional-context CONTENT is
 * never read, retained, or copied into any observation.
 */
export interface NativeClaudeTerminalRecord {
  /** `hook_event_name` of the summary record, when the source read one. */
  readonly hookEventName?: string | null;
  /** `hookLabel` of the summary record; absent or `Stop` may identify root completion. */
  readonly hookLabel?: string | null;
  /** `isSidechain`: a sidechain summary never closes the root foreground. */
  readonly isSidechain?: boolean | null;
  /** `agentId`: an agent-scoped summary never closes the root foreground. */
  readonly agentId?: string | null;
  /** `preventedContinuation`: true means the root turn actually ENDS. */
  readonly preventedContinuation?: boolean | null;
  /**
   * `hookErrors`: one entry per hook outcome the provider recorded as an error.
   * A real `decision: "block"` pushes an entry with no failure index and queues a
   * continuation; a non-blocking or execution failure pushes one too, but first
   * records its index in `failedHookErrorIndexes`.
   */
  readonly hookErrors?: readonly unknown[] | null;
  /**
   * `failedHookErrorIndexes`: the indexes of `hookErrors` entries that were hook
   * FAILURES rather than block decisions. Only emptiness is observed. An explicit
   * empty array is what lets nonempty `hookErrors` prove a block; absent says
   * nothing, and any other present value is malformed.
   */
  readonly failedHookErrorIndexes?: readonly unknown[] | null;
  /**
   * `hookAdditionalContext`: nonempty MAY continue the same turn, but the provider
   * can suppress it before queueing, so on its own it decides nothing.
   */
  readonly hookAdditionalContext?: readonly unknown[] | null;
}

/**
 * The caller's corroboration that the fresh root `SessionStart` this scope came
 * from really began a brand-new conversation. This reducer cannot look at a
 * transcript, so the adapter that owns the source read states the fact here;
 * nothing in this type carries record text, paths, or provider content.
 */
export interface NativeClaudeFreshStartConfirmation {
  /** Native session identity the corroborated start belongs to, when read. */
  readonly sessionId?: string | null;
  /** Caller-attested identity of the read that corroborated this start. */
  readonly sourceToken?: string | null;
}

/**
 * A persisted `tool_result` the caller positively read for one exact native tool
 * request identity, in this run's own ROOT conversation. Only the identity
 * travels: an answer, an error message, a result body, and any other record
 * field stay in the source, and a decline is never distinguished from an answer
 * because this reducer makes no outcome claim from either.
 */
export interface NativeClaudeQuestionToolResult {
  /** The `tool_use_id` of the persisted tool_result row. */
  readonly requestId: string;
  /** Native session identity the row was read from, when the row carried one. */
  readonly sessionId?: string | null;
}

/**
 * A source-confirmed terminal record for the root turn. The caller supplies it
 * only from actual terminal metadata it read, never from the arrival of this
 * observer's own `Stop` hook, and only with the correlation it actually read.
 *
 * Exact binding requirements for acquisition (this reducer cannot verify them,
 * it only refuses what conflicts with what it observed):
 * 1. Read the persisted root `stop_hook_summary` record, which is emitted AFTER
 *    all hook decisions for that turn. Never treat this observer's own `Stop`
 *    hook delivery as terminal: another operator's hook can block and continue
 *    the same turn.
 * 2. Only the root summary qualifies: filter out sidechain, `agentId`-scoped,
 *    and records labelled other than `Stop`, so a `SubagentStop` or `PreToolUse`
 *    summary can never close the root foreground. An absent `hookLabel` or
 *    exactly `"Stop"` identifies the root turn-end summary.
 * 3. Classification is {@link classifyNativeClaudeStopSummary}: `ended` for
 *    `preventedContinuation === true` with no recorded hook error or failure, or
 *    `preventedContinuation === false` with an empty `hookErrors` array, no
 *    failure index, and an absent or empty `hookAdditionalContext`; `continues`
 *    for `preventedContinuation === false` with nonempty `hookErrors` and an
 *    EXPLICIT empty `failedHookErrorIndexes` (every error is a block decision,
 *    which queues a continuation); `inconclusive` otherwise — any failure index,
 *    nonempty errors without failure data, nonempty additional context alone
 *    (the provider may suppress it before queueing), a contradictory or
 *    malformed field, or an explicit `summary: null`. Missing fields are never
 *    treated as empty. `hasOutput` is never a continuation signal and is not
 *    part of this contract. A persisted block-cap informational warning row that
 *    the provider used to force the turn closed is an equally valid terminal
 *    witness on the caller-attestation path (omit `summary` and pass the
 *    binding), because the reducer only judges a summary it is handed.
 * 4. Bind the claim. Pass the record's own `promptId` plus the caller's
 *    attested `sourceToken` — the identity of the source read this reducer's
 *    state belongs to (for example the owned child/incarnation plus the
 *    transcript read position or observer epoch). A late persisted summary from
 *    an older root prompt must never overwrite newer hook work; only real
 *    prompt/turn binding or a caller-attested source token can prevent that, so
 *    a confirmation that carries neither is refused while root work is live —
 *    and one that supplies a `summary` (even an explicit `null`) is refused
 *    unless it carries the caller's `sourceToken` or a `promptId` matching the
 *    id the accepted root prompt itself carried. While the current prompt carried
 *    no readable id, a prompt id alone cannot show the record belongs to it —
 *    not even once a delayed hook has filled the correlation with it; a late
 *    summary from an older prompt must not mutate the newer turn — and a
 *    known conflicting prompt id is refused in every case. A bound inconclusive
 *    read is consumed like a confirmed end, so replaying its token is a
 *    duplicate; a proven continuation consumes nothing. A timestamp is never
 *    native conversation attestation and is not accepted as a binding here.
 * 5. `turn_duration` and other runner-end records are LATER confirmations that
 *    may be deferred for background work and are absent on abort. Terminality is
 *    never inferred from their absence.
 */
export interface NativeClaudeTurnEndConfirmation {
  /** Native session identity the terminal record belongs to, when read. */
  readonly sessionId?: string | null;
  /** Prompt correlation of the terminal record, when read. */
  readonly promptId?: string | null;
  /** Caller-attested identity of the source read this confirmation belongs to. */
  readonly sourceToken?: string | null;
  /**
   * The persisted summary fields actually read. Omitting it is the explicit
   * caller attestation path: the caller states it has already applied the
   * rootness and sufficiency rules above for the current root turn.
   */
  readonly summary?: NativeClaudeTerminalRecord | null;
}

/** Existing sidebar running label (no tool type claimed). */
const WORKING_ACTIVITY = "Working";
/** Existing sidebar idle label, emitted only for a confirmed root turn end. */
const READY_ACTIVITY = "Ready";
/** `SessionEnd.reason` and `SessionStart.source` of a conversation switched by `/resume`. */
const RESUME = "resume";
/** `SessionStart.source` after `/branch`, whose end carries reason `resume` too. */
const FORK = "fork";
/** Lowercased native question-tool type; matches the shipped AskUserQuestion tool name. */
const QUESTION_TOOL_TYPE = "askuserquestion";

/**
 * The closed `SessionStart.source` values that positively state a brand-new
 * scope. `resume`, `compact`, and `fork` all continue a conversation that
 * already has history, and an absent or unreadable source states nothing, so
 * none of them may idle a row or zero its counts.
 */
const FRESH_START_SOURCES: ReadonlySet<string> = new Set(["startup", "clear"]);

/**
 * Whether one `SessionStart.source` value positively names a new owned startup
 * or a `/clear`. Exported so the adapter that corroborates the claim in the
 * bound source and this reducer judge the same closed value once.
 */
export function isNativeClaudeFreshStartSource(value: unknown): boolean {
  const token = readToken(value);
  return token !== null && FRESH_START_SOURCES.has(token);
}

/** A tool TYPE is a short identifier; anything longer is not claimed as one. */
const MAX_TOOL_TYPE_CHARS = 64;
// Claude hook names include both the MCP server and tool identifiers. Match
// the relay's 128-byte label ceiling for these ASCII qualified names only.
const MAX_MCP_TOOL_TYPE_CHARS = 128;
const MCP_TOOL_TYPE_PATTERN = /^mcp__[a-z0-9_.\-]+__[a-z0-9_.\-]+$/;
/**
 * Generic identifier shape for a claimable tool TYPE. This is an allowlist for
 * the one field this module retains, not a provider denylist: a name carrying
 * whitespace, a path, or command text simply gets no label.
 */
const TOOL_TYPE_PATTERN = /^[a-z][a-z0-9_.$:-]*$/;

/** Bounded question census; overflow degrades the census, it never drops silently. */
const MAX_TRACKED_QUESTION_REQUESTS = 32;
/** Bounded memory for "this request already closed" so duplicates read as duplicates. */
const MAX_REMEMBERED_CLOSED_REQUESTS = 32;
/** Bounded memory of consumed terminal reads, so an intervening read never makes one fresh again. */
const MAX_REMEMBERED_TERMINAL_READS = 32;
/** Bounded memory of interrupted prompts, so their delayed hooks stay stale. */
const MAX_INTERRUPTED_PROMPTS = 8;
/** Bounded per-turn tool request ledger; eviction only ever degrades to unknown. */
const MAX_TRACKED_TOOL_REQUESTS = 64;
/**
 * Bounded per-child census-hole ledger. Overflow never drops a hole silently: a
 * hole this reducer can no longer attribute to a named child widens to the
 * provenance-wide hole, which is strictly more conservative.
 */
const MAX_TRACKED_CHILD_CENSUS_HOLES = 32;

/**
 * Event kinds that can carry a root foreground or question observation, and so
 * may establish the root session binding. `SessionEnd` is known but never
 * adoptable: ending a session this reducer never bound says nothing about it.
 */
const ADOPTABLE_EVENTS: ReadonlySet<string> = new Set([
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "Interrupt",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
]);
const KNOWN_EVENTS: ReadonlySet<string> = new Set([...ADOPTABLE_EVENTS, "SessionEnd"]);

type ObservedScope = "root" | "subagent";
type CompactStartEvidence = "none" | "same-binding" | "proved-auto" | "superseded";

interface ObservedQuestionRequest {
  readonly scope: ObservedScope;
  /** The request identity this reducer holds open, as the provider named it. */
  readonly requestId: string;
  /** Prompt id positively carried by the open edge, when any. */
  readonly promptId: string | null;
}

/**
 * Reduces observed Claude Code hook payloads into the foreground slice.
 *
 * State is per observed native session scope. One instance observes exactly one
 * owned row; the caller owns binding, and this class owns only the honest
 * interpretation of what it is handed.
 */
export class NativeClaudeStatusReducer {
  /** Observed root native session id, or null when no scope is established. */
  #scope: string | null = null;
  /**
   * True only when a genuine root `SessionStart` with a readable identity
   * established the current scope, which is the only boundary that can show the
   * question census was observed from its beginning. An adopted or invalidated
   * scope never claims a definitive "none remain".
   */
  #scopeFullyObserved = false;
  /** True after an observed root SessionEnd: only a new SessionStart rebinds. */
  #scopeClosed = false;
  /** True from an idle `/resume` or `/branch` end until its start, or until work shows that start was lost. */
  #resumeHeld = false;
  /** The prompt id of the command that end belonged to, which a `/branch` start repeats. */
  #resumeHeldPromptId: string | null = null;
  /**
   * Which lane last established the current foreground claim. `observed` means
   * this run's own lifecycle lane or the host's own launch of it (including a
   * corroborated fresh start); `transcript` means a terminal record read out of
   * the bound transcript file. A lane that fails may only withdraw a claim its
   * own lane supported, which is what keeps an unrelated transcript loss from
   * destroying hook-derived state.
   */
  #foregroundOrigin: "observed" | "transcript" | null = null;
  /**
   * True while a genuine fresh root `SessionStart` (a `startup` or `clear` with a
   * readable identity) awaits the caller's corroboration that the bound source
   * shows no prerecorded work. Any observed root work clears it, so a start that
   * arrives late can never idle a live turn.
   */
  #freshStartPending = false;
  /**
   * True while the host's own launch of this run vouches that nothing has run in
   * it yet. It is what lets a later `SessionStart` — the provider's own start
   * notice, or a `/clear` or `/resume` typed into an idle row — rebind its scope
   * without blinking the row through unknown, and any observed work ends the
   * vouch immediately.
   */
  #startupVouched = false;
  /**
   * `accepted` names the accepted prompt itself; `correlated` is best-effort
   * from other hooks and cannot bind a summary on its own. `finished` carries
   * the previous turn's id across idle compaction without constraining current
   * work. `superseded` blocks terminal confirmation until a newly accepted
   * prompt establishes the turn after a missed transcript prompt.
   */
  #rootPrompt: (
    | { readonly id: string; readonly kind: "accepted" | "correlated" | "finished" }
    | { readonly id: string | null; readonly kind: "superseded" }
  ) | null = null;

  #currentPromptId(): string | null {
    const prompt = this.#rootPrompt;
    return prompt?.kind === "accepted" || prompt?.kind === "correlated" ? prompt.id : null;
  }

  /**
   * Prompts the provider reported interrupted, newest last. A prompt id names one
   * turn, so any later turn edge naming one of these is a delayed delivery.
   */
  readonly #interruptedPrompts: string[] = [];
  /** The interrupted prompt still awaiting the caller's transcript check, if any. */
  #pendingInterrupt: string | null = null;

  #isSupersededPrompt(promptId: string | null): boolean {
    return promptId !== null && this.#rootPrompt?.kind === "superseded" && this.#rootPrompt.id === promptId;
  }
  /** Root foreground busy; null means unknown, never a silent idle claim. */
  #busy: boolean | null = null;
  /**
   * The request this run is currently stopped on, if any: its identity and the
   * prompt it was opened in. Qualified rather than global, because "waiting" is a
   * claim about ONE request being the provider's current block — not about the
   * conversation having asked something at some point. It is never armed while a
   * non-question root tool request is still open (that is root work demonstrably
   * in flight), and it is dropped the moment its own request closes, a newer root
   * prompt or root tool arrives, or any turn-end or withdrawal boundary lands.
   * An OLDER request that stays open after this one closed therefore cannot keep
   * the row looking paused.
   */
  #blockingQuestion: { readonly key: string; readonly promptId: string | null } | null = null;
  /**
   * The most recently accepted ROOT question request, remembered while it stays
   * open. A root request that opened over in-flight tool work cannot block the
   * foreground then, but the close of that work can be the fact that leaves the
   * provider waiting on it, so the request is kept here for that moment. It is
   * dropped when the request itself closes and at every boundary that ends the
   * stopped-on-input claim, so an older turn's request never arms a later pause.
   */
  #waitingQuestionKey: string | null = null;
  /** Bounded activity lines: a tool TYPE, `Working`, `Ready`, or empty. */
  #activity: readonly string[] = [];
  /** Request identity of the most recent root tool request in this turn. */
  #lastToolId: string | null = null;
  /** Root tool requests seen in this turn, so an older or repeat close is not news. */
  #toolRequests = new Map<string, "open" | "closed">();
  /** Open question requests, keyed by scope plus request identity. */
  #openQuestions = new Map<string, ObservedQuestionRequest>();
  /** Recently closed request keys, bounded, so a repeat close is not news. */
  #closedRequests: string[] = [];
  /**
   * The provenances whose question census has an unobservable hole (an
   * untrackable edge, an unobserved close, capacity overflow, or a root summary
   * that could not be decided). While any hole stands, `pendingInput` never
   * claims a definitive false. This is the ONE hole fact per provenance: the
   * root entry ends at an accepted root prompt or a confirmed root turn end, and
   * the subagent entry only at a new genuine root scope boundary.
   */
  #censusHoles = new Set<ObservedScope>();
  /**
   * The children whose question census has a hole this reducer CAN attribute to
   * one positively identified child — the payload's own readable `agent_id`. Each
   * entry is that child's alone: it is cleared by that child's definitive
   * execution end and by nothing else, while a hole nobody can attribute stays in
   * the provenance-level set above and keeps its provenance-wide reach.
   */
  #childCensusHoles = new Set<string>();
  /**
   * Recent caller-attested terminal reads this reducer consumed — confirmed ends
   * and bound inconclusive summaries that withdrew the turn — so re-reading a
   * persisted summary is idempotent and can never withdraw or end newer work a
   * second time. An intervening read does not make a recent token fresh again.
   * A proven continuation consumes nothing: the same read may still carry the
   * record that ends the turn. Acquisition owns the ordering and freshness of
   * reads; these tokens are only compared for equality, never ranked.
   */
  #consumedTerminalTokens: string[] = [];

  /**
   * Current observation. Always a complete snapshot: unknown fields are the
   * explicit nulls the host sink normalizes, never an omitted "nothing".
   */
  snapshot(): NativeClaudeForegroundObservation {
    return {
      busy: this.#publishedBusy(),
      pendingInput: this.#pendingInput(),
      activity: [...this.#activity],
    };
  }

  /**
   * The foreground the host is told about: the observed turn, except that the one
   * question request this run is stopped on is reported as stopped-on-input rather
   * than running. Only the published value changes, so closing that request
   * returns exactly the foreground observed underneath it — never a stale `Ready`,
   * and never a turn end or an idle claim this source did not see.
   */
  #publishedBusy(): boolean | null {
    return this.questionBlocksForeground() ? false : this.#busy;
  }

  /**
   * True while the published foreground is the stopped-on-input projection: one
   * accepted root request, in the prompt it stands in, is what the provider is
   * waiting on. A caller that has to decide what newer ROOT work can contradict
   * needs this distinct from `idleForegroundPublished()` — a paused turn and an
   * idle conversation are different claims. A new root PROMPT row proves only that
   * the pause is over; a root model row does not even prove that, because the
   * message that asked is itself recorded after the question's hook.
   */
  questionBlocksForeground(): boolean {
    const blocking = this.#blockingQuestion;
    if (blocking === null || !this.#openQuestions.has(blocking.key)) return false;
    return blocking.promptId === null || this.#currentPromptId() === blocking.promptId;
  }

  /**
   * True only while the published `busy: false` is a genuine IDLE claim: a
   * source-read terminal record, a corroborated fresh start, the host's own launch
   * baseline, or any of those carried across a `/resume` or `/branch`. A `false`
   * published because a question request stands is a turn paused on a human, not a
   * conversation at rest, and a caller watching for what can contradict an idle claim
   * must not treat it as one.
   */
  idleForegroundPublished(): boolean {
    return this.#busy === false;
  }

  /** Whether the current idle claim needs the bound transcript to remain readable. */
  transcriptIdlePublished(): boolean {
    return this.#busy === false && this.#foregroundOrigin === "transcript";
  }

  /** The prompt the running root turn was reported with, or null when none is known. */
  runningPromptId(): string | null {
    return this.#busy === true ? this.#currentPromptId() : null;
  }

  /**
   * A missed prompt can qualify a pair only for the superseded-turn fence. A running
   * turn's compaction must not name another prompt. At rest, the last prompt's turn is
   * over and its id constrains nothing: Claude 2.1.358 compacts an idle conversation
   * under a new id that no prompt hook reported (#1281). A prompt this run missed is
   * still caught by its own transcript row, not by this id.
   */
  canMatchCompaction(sessionId: string, promptId: string | null, promptAlreadyMissed = false): boolean {
    const currentPromptId = this.#currentPromptId();
    return sessionId === this.#scope && !this.#scopeClosed && !this.#startupVouched
      && (promptAlreadyMissed
        || (this.#busy !== null && this.#foregroundOrigin !== null && !this.questionBlocksForeground()))
      && (promptId === null || currentPromptId === null || promptId === currentPromptId
        || this.idleForegroundPublished());
  }

  /**
   * Newer ROOT work this run's own source positively shows, with nothing from the
   * hook lane to describe it. Every foreground claim made for the previous state
   * is withdrawn as unverifiable, along with any stopped-on-input projection —
   * the provider is doing something else. The scope and its open question
   * requests SURVIVE: a newer turn says nothing about whether an earlier request
   * closed, so that request stays pending until its own close edge lands.
   */
  noteRootWorkBeyondClaims(supersededByPromptDuringCompaction = false): NativeClaudeForegroundObservation {
    this.#busy = null;
    this.#activity = [];
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
    this.#foregroundOrigin = null;
    this.#freshStartPending = false;
    this.#startupVouched = false;
    // The prompt this reducer last observed is no longer the conversation's
    // current one: the file shows work that started without this run's hook lane
    // saying a word, and the prompt it started with was never seen. Holding the
    // old correlation would refuse the new turn's own boundary as stale.
    if (supersededByPromptDuringCompaction) {
      this.#rootPrompt = { id: this.#rootPrompt?.id ?? null, kind: "superseded" };
    } else if (this.#rootPrompt?.kind !== "superseded") {
      this.#rootPrompt = null;
    }
    this.#clearTurnToolState();
    return this.snapshot();
  }

  /**
   * Root model output ordered after a confirmed continuation proves the same
   * turn is no longer stopped on its question. Keep the observed turn, prompt
   * binding, and open request: resumption does not prove the request closed.
   */
  noteRootModelContinuation(): void {
    if (!this.questionBlocksForeground()) return;
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
  }

  /**
   * Withdraw every supported observation as unverifiable — for a confirmed
   * hook-stream gap, a lost child, or caller-side invalidation. Scope is
   * released so a genuinely new session is adopted on its next eligible event;
   * nothing is relabeled idle, clear, or zero.
   */
  invalidate(): NativeClaudeForegroundObservation {
    this.#resetScope(null);
    return this.snapshot();
  }

  /**
   * The host's own baseline for a native run it launched itself and has given no
   * input: this process exists, nothing has run in it, so its foreground is idle
   * and its question census begins here empty. This is the ONE idle claim not
   * built from a provider payload or a record — its evidence is that the caller
   * owns the spawn, and it is therefore refused the moment anything has been
   * observed (an accepted prompt, a tool request, an open question, a prompt
   * correlation, or an ended scope), so a baseline that arrives late over real
   * work changes nothing. It never invents a session identity, and a later
   * `SessionStart`, prompt, or count source replaces it with provider evidence.
   */
  observeOwnedStartup(): NativeClaudeReduceResult {
    if (this.#scopeClosed) return { outcome: "ignored", reason: "scope-closed" };
    if (this.#workObserved()) return { outcome: "ignored", reason: "startup-baseline-superseded" };
    this.#startupVouched = true;
    // The census genuinely begins with this process: no request can have opened
    // before it. An observation hole this reducer already reported survives.
    this.#scopeFullyObserved = true;
    this.#freshStartPending = false;
    this.#busy = false;
    this.#activity = [READY_ACTIVITY];
    this.#foregroundOrigin = "observed";
    return { outcome: "applied", reason: "startup-baseline", snapshot: this.snapshot() };
  }

  /**
   * Whether this reducer has positively observed anything run in this scope: the
   * only state a startup baseline may still overwrite is a scope that has shown
   * nothing at all.
   */
  #workObserved(): boolean {
    return this.#busy === true
      || this.#currentPromptId() !== null
      || this.#openQuestions.size > 0
      || this.#toolRequests.size > 0;
  }

  /**
   * Withdraw the foreground a source-confirmed turn end established when the
   * bound file can no longer be read. An ordinary hook-payload claim is not
   * contradicted by file loss; a claim carried across compaction is the exception
   * because its continuity depends on this file. Neither case withdraws the
   * scope binding, prompt correlation, tool ledger, or question census.
   */
  withdrawTranscriptForeground(compactionContinuityLost = false): NativeClaudeForegroundObservation {
    if (this.#foregroundOrigin === "transcript" || compactionContinuityLost) {
      this.#busy = null;
      this.#activity = [];
      this.#foregroundOrigin = null;
    }
    return this.snapshot();
  }

  /**
   * Corroborate a fresh root `SessionStart` this scope is still holding: the
   * caller read its own bound source and found no prerecorded work, so the
   * brand-new conversation is positively idle before its first prompt. This is
   * the only input that can establish `busy: false` with no observed turn: a
   * start whose source is not `startup`/`clear`, a scope adopted mid-stream, a
   * closed scope, another native conversation, or a scope where root work was
   * already observed are all refused, and a refusal changes nothing.
   */
  confirmFreshStart(confirmation: NativeClaudeFreshStartConfirmation = {}): NativeClaudeReduceResult {
    const sessionId = readToken(confirmation.sessionId);
    if (this.#scopeClosed) return { outcome: "ignored", reason: "scope-closed" };
    if (sessionId !== null && this.#scope !== null && sessionId !== this.#scope) {
      return { outcome: "ignored", reason: "stale-session" };
    }
    if (!this.#freshStartPending || this.#busy === true) {
      return { outcome: "ignored", reason: "fresh-start-superseded" };
    }
    this.#freshStartPending = false;
    this.#busy = false;
    this.#activity = [READY_ACTIVITY];
    // The idle claim is the provider's own `SessionStart` statement, corroborated
    // by one read of its source: a later transcript gap does not contradict it.
    this.#foregroundOrigin = "observed";
    return { outcome: "applied", reason: "fresh-start-confirmed", snapshot: this.snapshot() };
  }

  /**
   * The ROOT-scoped question request identities this reducer currently holds
   * open, so a source adapter can tell whether a persisted `tool_result` row it
   * just read can terminate one of them. Identities only: no question text,
   * answer, prompt correlation, or scope detail crosses.
   */
  openQuestionRequestIds(): readonly string[] {
    const ids: string[] = [];
    for (const request of this.#openQuestions.values()) {
      if (request.scope === "root") ids.push(request.requestId);
    }
    return ids;
  }

  /**
   * The child identities whose question census has a hole this reducer could
   * attribute to that child, so a caller that owns the child's execution evidence
   * can tell whether that child's own end could still resolve it. Identities only:
   * no request, prompt, question text, or scope detail crosses. A hole nobody could
   * attribute is deliberately absent — no child's end can resolve it.
   */
  openChildCensusHoles(): readonly string[] {
    return [...this.#childCensusHoles];
  }

  /**
   * Close an open ROOT question request on the source's own persisted
   * `tool_result` for that exact request identity — the terminal evidence a
   * declined, cancelled, or answered question leaves when no `PostToolUse` or
   * `PostToolUseFailure` edge ever reached this observer. The closure is the
   * identity match alone: nothing about the result is read, so no answered
   * outcome is fabricated and no English phrase is matched. A `tool_result` for
   * an identity this reducer never opened as a root question is some other tool's
   * result and is refused without degrading the census; a subagent-scoped request
   * is never closed from the root conversation.
   */
  observeQuestionToolResult(observation: NativeClaudeQuestionToolResult): NativeClaudeReduceResult {
    const requestId = readToken(observation?.requestId);
    if (requestId === null) return { outcome: "ignored", reason: "question-close-unidentified" };
    if (this.#scopeClosed) return { outcome: "ignored", reason: "scope-closed" };
    const sessionId = readToken(observation.sessionId);
    if (sessionId !== null && this.#scope !== null && sessionId !== this.#scope) {
      return { outcome: "ignored", reason: "stale-session" };
    }
    const key = requestKey("root", requestId);
    if (!this.#openQuestions.has(key)) {
      if (this.#closedRequests.includes(key)) return { outcome: "ignored", reason: "duplicate-question-close" };
      return { outcome: "ignored", reason: "question-tool-result-unobserved" };
    }
    this.#openQuestions.delete(key);
    this.#rememberClosed(key);
    if (this.#blockingQuestion?.key === key) this.#blockingQuestion = null;
    if (this.#waitingQuestionKey === key) this.#waitingQuestionKey = null;
    return { outcome: "applied", reason: "question-request-closed", snapshot: this.snapshot() };
  }

  /**
   * Report that ONE positively identified child agent of this run's own
   * conversation has DEFINITIVELY ended, and clear that child's question-census
   * hole alone. The caller owns the evidence: only the provider's own execution
   * edges, fenced to this run's scope, establish an actual end, and a child that
   * has actually ended cannot still be holding a request this observer never saw
   * open.
   *
   * Everything else clears nothing: an id this reducer never opened a hole for, a
   * turn boundary that only PARKED the child, another child's end, a root prompt or
   * confirmed root turn end, and every other root-side recovery. A provenance-wide
   * hole — one no readable child identity could be attributed to — is never
   * narrowed here either. Returns whether a hole actually ended, so the caller
   * publishes only a real change.
   */
  noteAgentExecutionEnd(agentId: unknown): boolean {
    const childId = readToken(agentId);
    if (childId === null) return false;
    return this.#childCensusHoles.delete(childId);
  }

  /**
   * Apply a source-confirmed terminal record for the root turn. This is the only
   * input that establishes `busy: false` and `Ready`: an operator `Stop` hook
   * can block and continue the same turn, so this observer's own `Stop` hook
   * arrival is never sufficient. The record must satisfy the rootness,
   * sufficiency, and binding rules on {@link NativeClaudeTurnEndConfirmation};
   * a summary that is not the root's own is refused, an undecidable summary
   * withdraws the foreground claim instead of inventing either outcome, and a
   * confirmation that conflicts with the session or prompt this reducer
   * positively observed — or that carries no binding at all while root work is
   * live — is rejected rather than allowed to overwrite newer work.
   */
  confirmTurnEnd(confirmation: NativeClaudeTurnEndConfirmation = {}): NativeClaudeReduceResult {
    const sessionId = readToken(confirmation.sessionId);
    const promptId = readToken(confirmation.promptId);
    const sourceToken = readToken(confirmation.sourceToken);
    if (this.#scopeClosed) return { outcome: "ignored", reason: "scope-closed" };
    if (sessionId !== null && this.#scope !== null && sessionId !== this.#scope) {
      return { outcome: "ignored", reason: "stale-session" };
    }
    const currentPromptId = this.#currentPromptId();
    if (this.#isSupersededPrompt(promptId)
      || (promptId !== null && currentPromptId !== null && promptId !== currentPromptId)) {
      return { outcome: "ignored", reason: "stale-prompt" };
    }
    // Neither a different key nor a byte barrier identifies the missed turn.
    if (this.#rootPrompt?.kind === "superseded") {
      return { outcome: "ignored", reason: "unbound-terminal-record" };
    }
    const summary = confirmation.summary;
    // Sidechain, agent-scoped, and non-Stop-labelled summaries never close root.
    if (isRecord(summary) && !isRootTerminalRecord(summary)) {
      return { outcome: "ignored", reason: "non-root-terminal-record" };
    }
    // Binding is checked BEFORE the summary is interpreted: a re-read of a
    // consumed record, or an unbound record that may be an older one surfacing
    // late, is not evidence about the current turn, so it can neither withdraw
    // anything nor confirm anything. A SUPPLIED summary (including an explicit
    // `null`) always needs the caller's source token or a prompt id MATCHING the
    // current root prompt — an unknown foreground is not evidence that no turn is
    // live, an unbound read must not withdraw an input census that other evidence
    // still states, and while the current prompt carried no readable id, an old
    // prompt id alone cannot show the record belongs to it — not even after a
    // delayed hook from that old prompt filled the correlation. Only the
    // omitted-summary attestation path keeps its narrower rule: refused while
    // root work is observed live.
    if (sourceToken !== null && this.#consumedTerminalTokens.includes(sourceToken)) {
      return { outcome: "ignored", reason: "duplicate-terminal-record" };
    }
    const summaryBound = sourceToken !== null
      || (this.#rootPrompt?.kind === "accepted" && promptId === this.#rootPrompt.id);
    if (summary !== undefined ? !summaryBound : this.#busy === true && promptId === null && sourceToken === null) {
      return { outcome: "ignored", reason: "unbound-terminal-record" };
    }
    if (summary !== undefined) {
      // An explicit `null` is a summary the caller could not read, never the
      // attestation path an omitted summary is.
      const verdict = summary === null ? "inconclusive" : classifyNativeClaudeStopSummary(summary);
      // A proven block queued a continuation of this same turn: nothing ended,
      // and the observed foreground stands exactly as it was.
      if (verdict === "continues") return { outcome: "ignored", reason: "turn-continues-confirmed" };
      // An undecidable root summary proves nothing, and it also cannot leave a
      // running claim standing: the foreground becomes unverifiable, and so does
      // the ROOT input census it would have settled. A subagent's census is not
      // the root summary's business.
      if (verdict === "inconclusive") {
        // This bound read is consumed: replaying it later must not withdraw the
        // newer turn that recovered from it.
        this.#rememberTerminalRead(sourceToken);
        return this.#invalid("terminal-record-inconclusive", { foreground: true, holes: ["root"] });
      }
    }
    if (this.#scope === null && sessionId !== null) this.#scope = sessionId;
    if (currentPromptId === null && promptId !== null) this.#rootPrompt = { id: promptId, kind: "correlated" };
    this.#rememberTerminalRead(sourceToken);
    this.#endRootTurn();
    return { outcome: "applied", reason: "turn-ended-confirmed", snapshot: this.snapshot() };
  }

  /**
   * Reduce one already-parsed hook payload.
   *
   * `allowChildAttribution` is the caller's statement that it owns the source this
   * edge arrived on — the child's hook is attributable to THIS run and to the one
   * transcript whose rows its own terminal record will land in. `predatesStart` is the
   * caller's statement that this edge's relay began before that of a root start already
   * reduced, so the edge belongs to an earlier visit. Withholding attribution does
   * not soften the reduction: the hole is still declared, and still degrades the
   * census, it simply stays provenance-wide because the caller cannot say which
   * conversation's file the follow-up would be written to.
   */
  reduce(
    event: unknown,
    allowChildAttribution = true,
    compaction: CompactStartEvidence = "none",
    predatesStart = false,
  ): NativeClaudeReduceResult {
    if (!isRecord(event)) return this.#invalid("malformed-envelope", UNATTRIBUTABLE);
    const scope = readScope(event.agent_id);
    const hookEventName = readToken(event.hook_event_name);
    if (scope === "unusable") {
      // Refused: the provenance cannot be read. What it can have contradicted is
      // still bounded by the kind it carries. Judged as a root edge, a kind that
      // cannot hide a question (a turn boundary, a readable non-question tool)
      // reaches the foreground at most; one that can — a question edge, an
      // unreadable tool name, an unreadable kind, a scope boundary — could hide
      // it in either provenance.
      const asRoot = hookEventName === null || hookEventName === "SessionStart"
        ? UNATTRIBUTABLE
        : sessionlessDamage(hookEventName, "root", event);
      return this.#invalid("malformed-scope", asRoot.holes.length > 0 ? UNATTRIBUTABLE : asRoot);
    }
    // A subagent payload that names BOTH its child and a session attributes any
    // census hole it opens to that one child. A payload missing either — an
    // unusable scope, or one naming no session at all, which this reducer cannot
    // admit — is not attributable to a child of this conversation, so its hole
    // stays provenance-wide exactly as before: attribution is granted by what the
    // payload positively names, never assumed from what it does not.
    const childId = allowChildAttribution && scope === "subagent" && readToken(event.session_id) !== null
      ? readToken(event.agent_id)
      : null;
    if (hookEventName === null) return this.#invalid("malformed-envelope", scopedHole(scope, childId));

    const sessionId = readToken(event.session_id);

    if (hookEventName === "SessionStart") {
      return this.#reduceSessionStart(sessionId, scope, event.source, readToken(event.prompt_id), compaction, predatesStart);
    }
    this.releaseResumeIdle(event);

    // Every other event is only interpretable against the scope it belongs to.
    if (sessionId === null) {
      // Never admitted, and never a close: the ledger only narrows what an edge
      // that could belong to this scope can have contradicted.
      return this.#invalid("malformed-envelope", sessionlessDamage(
        hookEventName,
        scope,
        event,
        (toolType, requestId) => toolType === null
          ? this.#unreadableToolDamage(scope, requestId, childId)
          : this.#knownQuestionDamage(scope, requestId),
      ));
    }
    if (this.#scopeClosed) return { outcome: "ignored", reason: "scope-closed" };

    // Classify BEFORE any root-scope adoption: an event this reducer will not
    // apply must never be the event that binds the root session.
    if (!KNOWN_EVENTS.has(hookEventName)) return { outcome: "ignored", reason: "unsupported-event" };
    if (scope === "subagent" && this.#scope === null) return { outcome: "ignored", reason: "subagent-scope" };
    if (this.#scope === null) {
      if (!ADOPTABLE_EVENTS.has(hookEventName)) return { outcome: "ignored", reason: "unbound-session" };
      this.#scope = sessionId;
    } else if (this.#scope !== sessionId) {
      return { outcome: "ignored", reason: "stale-session" };
    }

    // A question close is correlated against the request it names, never
    // against the foreground prompt: a request opened during an earlier prompt
    // stays observed when a new prompt starts, and its own matching closure
    // still closes it without touching the newer foreground.
    const isQuestionClose = (hookEventName === "PostToolUse" || hookEventName === "PostToolUseFailure")
      && normalizeToolType(event.tool_name) === QUESTION_TOOL_TYPE;
    const promptId = readToken(event.prompt_id);
    const currentPromptId = this.#currentPromptId();
    const interrupted = promptId !== null && this.#interruptedPrompts.includes(promptId);
    // A tool close is not a turn edge: it can still settle its own request or
    // background launch, and never claims that the turn is running.
    if (scope === "root" && interrupted && hookEventName !== "SessionEnd"
      && hookEventName !== "PostToolUse" && hookEventName !== "PostToolUseFailure") {
      return { outcome: "ignored", reason: "stale-prompt" };
    }
    if (scope === "root" && hookEventName === "Stop" && this.#isSupersededPrompt(promptId)) {
      return { outcome: "ignored", reason: "stale-prompt" };
    }
    // A root event whose prompt correlation conflicts with the turn this
    // reducer positively observed is a known-older edge: it can neither move
    // the foreground nor open a request. `UserPromptSubmit` is the prompt
    // boundary itself, so it always re-establishes the correlation. A `/resume`
    // end carries the id of the `/resume` command, never of the turn before it, and
    // it ends the session rather than a prompt, so that id cannot make it stale. Only
    // the end of an earlier visit to this same conversation is still refused by it.
    if (
      scope === "root"
      && hookEventName !== "UserPromptSubmit"
      && !(hookEventName === "SessionEnd" && readToken(event.reason) === RESUME && !predatesStart)
      && !isQuestionClose
      && promptId !== null
      && currentPromptId !== null
      && promptId !== currentPromptId
    ) {
      return { outcome: "ignored", reason: "stale-prompt" };
    }
    if (scope === "root" && !isQuestionClose && currentPromptId === null && promptId !== null
      && !interrupted && this.#rootPrompt?.kind !== "superseded") {
      this.#rootPrompt = { id: promptId, kind: "correlated" };
    }

    switch (hookEventName) {
      case "SessionEnd":
        return this.#reduceSessionEnd(scope, event.reason, promptId);
      case "UserPromptSubmit":
        return this.#reduceUserPromptSubmit(scope, promptId);
      case "Stop":
        return this.#reduceStop(scope);
      case "StopFailure":
        return this.#reduceStopFailure(scope);
      case "Interrupt":
        return this.#reduceInterrupt(scope, promptId);
      case "PreToolUse":
        return this.#reducePreToolUse(scope, event, childId);
      case "PostToolUse":
      case "PostToolUseFailure":
        return this.#reducePostToolUse(scope, event, childId);
      default:
        return { outcome: "ignored", reason: "unsupported-event" };
    }
  }

  /**
   * A genuine root SessionStart is the only rebind. Apart from the owned startup
   * vouch, the caller's proved same-root auto-compaction foreground, and the idle
   * claim a paired `/resume` end left standing, the new scope inherits no
   * observations, and only this boundary can mark the scope fully observed and vouch
   * its question census empty. A start older than one already reduced inherits none of
   * them: the process has moved on from the conversation it names. A
   * subagent SessionStart never rebinds. A `startup` or `clear` additionally
   * states a brand-new conversation, but the IDLE claim it would support is held
   * until the caller corroborates that the bound source shows no prerecorded
   * work, so a start that arrives over live work or over an unreadable source
   * still publishes nothing but the boundary itself: a start that arrives after
   * THIS conversation observed work is never armed for corroboration, so no later
   * read of an empty or not-yet-created source can idle it — and a `startup`
   * notice for a conversation already bound is refused outright, so it cannot
   * even clear the work. Work belonging to an earlier conversation never
   * disqualifies a genuinely new session from its own corroborated baseline.
   */
  #reduceSessionStart(
    sessionId: string | null,
    scope: ObservedScope,
    source: unknown,
    promptId: string | null,
    compaction: CompactStartEvidence,
    predatesStart: boolean,
  ): NativeClaudeReduceResult {
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    const sameScope = sessionId !== null && sessionId === this.#scope;
    // A `startup` notice cannot restart a conversation this reducer already
    // bound. A late or repeated delivery of it is not a new boundary: resetting
    // on it would delete a live question with no closure evidence and hand the
    // next empty-source read a cleared scope to idle. Only another conversation,
    // or a source that positively describes one (`clear`, `compact`, `fork`), or
    // a resumed history (`resume`), rebinds a bound scope.
    if (sameScope && readToken(source) === "startup") {
      return { outcome: "ignored", reason: "duplicate-session-start" };
    }
    // Work observed in THIS session, read BEFORE any reset releases it. A start
    // that arrives after real work in the conversation it names is a boundary in
    // the middle of a stream, not the beginning of an empty conversation, so it
    // may rebind as always but may never be corroborated into an idle row with an
    // empty census and zero counts. Work in some PREVIOUS conversation is none of
    // a genuinely new session's business: it never blocks that session's own
    // corroborated empty baseline.
    const hadWork = sameScope && this.#workObserved();
    // The host launched this run and nothing has run in it, so its boundary is
    // the same fact the provider's own `SessionStart` restates: this process is
    // idle and nothing is pending. The idle claim therefore survives this
    // rebind — for any source, including `resume`, which describes the
    // conversation's history and not this process's foreground — instead of
    // blinking the row through unknown between the host's baseline and the
    // provider's notice. Once ANY work has been observed the vouch is gone, so
    // this never preserves a live or ended turn across a boundary.
    const preserve = this.#startupVouched && !this.#workObserved() && !predatesStart;
    // The other half of a `/resume` typed at an idle prompt: see #reduceSessionEnd. The
    // end's relay can lose the race to this start, which then finds the same idle claim
    // still standing on the conversation it replaces.
    const switched = readToken(source) === RESUME ? this.#scopeClosed || !sameScope
      : readToken(source) === FORK && this.#resumeHeld && promptId !== null && promptId === this.#resumeHeldPromptId;
    const resumedIdle = sessionId !== null && switched && !predatesStart && this.#idleWithNothingPending();
    const sameCompactScope = sameScope && readToken(source) === "compact" && compaction !== "none";
    const carryForeground = sameCompactScope && compaction === "proved-auto"
      && this.canMatchCompaction(sessionId, null);
    const preservedBusy = this.#busy;
    const preservedActivity = this.#activity;
    const preservedOrigin = this.#foregroundOrigin;
    // A turn already running is still the same turn. Keep its existing prompt
    // fence, but never a tool/request ledger or a pending question projection.
    const rootPrompt = this.#rootPrompt;
    // An unidentified start cannot show it began another conversation, so a
    // baseline carried across it also carries every census hole that baseline
    // already suffered: the launch vouch never covered a request it did not see.
    const carryHoles = preserve && sessionId === null;
    const carriedHoles = carryHoles ? [...this.#censusHoles] : [];
    // The same carry for the holes this reducer can attribute to a named child: an
    // unidentified start cannot show it began a conversation with nothing pending.
    const carriedChildHoles = carryHoles ? [...this.#childCensusHoles] : [];
    this.#resetScope(sessionId);
    // An observed missed prompt defeats a matched carry, and another compact
    // notice on that binding still cannot identify the missed turn. Keep only
    // the negative fence, not a foreground claim.
    if (sameCompactScope && compaction === "superseded") {
      this.#rootPrompt = { id: rootPrompt?.id ?? null, kind: "superseded" };
    } else if (sameCompactScope && rootPrompt?.kind === "superseded") {
      this.#rootPrompt = rootPrompt;
    }
    for (const hole of carriedHoles) this.#censusHoles.add(hole);
    for (const child of carriedChildHoles) this.#childCensusHoles.add(child);
    // A root SessionStart with a readable identity shows the question census
    // from its beginning, so nothing can have opened unobserved before it: the
    // census is positively EMPTY here, which is the only pre-question source of
    // a `pendingInput: false` claim. An adopted, invalidated, or unidentified
    // scope never gets this baseline, so it stays unknown as before.
    this.#scopeFullyObserved = sessionId !== null || preserve;
    this.#startupVouched = preserve;
    this.#freshStartPending = sessionId !== null
      && !preserve
      && !hadWork
      && isNativeClaudeFreshStartSource(source);
    if (preserve || carryForeground || resumedIdle) {
      this.#busy = preservedBusy;
      this.#activity = preservedActivity;
      this.#foregroundOrigin = resumedIdle ? "observed" : preservedOrigin;
      if (carryForeground && rootPrompt !== null) {
        // In idle carry the previous turn's id is only available if a missed
        // prompt later defeats continuity; it is not the current turn's id.
        this.#rootPrompt = preservedBusy === true || rootPrompt.kind === "superseded"
          ? rootPrompt
          : { id: rootPrompt.id, kind: "finished" };
      }
    }
    // Without an identity the scope is genuinely new but uncorrelatable; the
    // next eligible event adopts it rather than a fabricated pairing.
    return sessionId === null
      ? this.#invalid("scope-rebound-unidentified", { foreground: false, holes: ["root"] })
      : { outcome: "applied", reason: "scope-rebound", snapshot: this.snapshot() };
  }

  /**
   * An observed root SessionEnd invalidates everything it bounded, except that a
   * `/resume` end keeps a row that is idle with nothing pending exactly that until
   * its paired start arrives. The claim is about this process, not about either
   * conversation's transcript, so losing one of those files does not withdraw it.
   */
  #reduceSessionEnd(scope: ObservedScope, reason: unknown, promptId: string | null): NativeClaudeReduceResult {
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    const idle = readToken(reason) === RESUME && this.#idleWithNothingPending();
    this.#clearObservations();
    this.#scopeClosed = true;
    if (idle) {
      this.#busy = false;
      this.#activity = [READY_ACTIVITY];
      this.#foregroundOrigin = "observed";
      this.#scopeFullyObserved = true;
      this.#resumeHeld = true;
      this.#resumeHeldPromptId = promptId;
    }
    return { outcome: "applied", reason: "scope-ended", snapshot: this.snapshot() };
  }

  /** The root is known idle and no question of any provenance is, or may be, open. */
  #idleWithNothingPending(): boolean {
    return this.#busy === false && this.#pendingInput() === false;
  }

  /**
   * A hook arrived between an idle `/resume` end and its start, whether or not this
   * reducer may otherwise read it. Root work, or a question that may have opened in
   * any scope, means that start was probably lost, so neither idle nor input none can
   * be defended any longer. Other child work says nothing about the root. Returns
   * whether a claim was withdrawn.
   */
  releaseResumeIdle(event: Record<string, unknown>): boolean {
    if (!this.#resumeHeld) return false;
    const name = readToken(event.hook_event_name);
    const root = readScope(event.agent_id) === "root";
    const toolType = normalizeToolType(event.tool_name);
    const mayAsk = name === "PreToolUse" && (toolType === null || toolType === QUESTION_TOOL_TYPE);
    if (!mayAsk && !(root && name !== null && (name === "SessionStart" || ADOPTABLE_EVENTS.has(name)))) return false;
    this.#clearObservations();
    return true;
  }

  /**
   * `UserPromptSubmit` is a real accepted root turn and the prompt boundary. The
   * root accepted input, so it is not stopped on any request it could have opened
   * unobserved: the ROOT census hole ends here. Every request this reducer
   * positively holds open keeps its identity and its recorded correlation until
   * its own close or a confirmed turn end, and a subagent hole is untouched.
   */
  #reduceUserPromptSubmit(scope: ObservedScope, promptId: string | null): NativeClaudeReduceResult {
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    this.#censusHoles.delete("root");
    this.#pendingInterrupt = null;
    this.#rootPrompt = promptId === null ? null : { id: promptId, kind: "accepted" };
    this.#busy = true;
    this.#activity = [WORKING_ACTIVITY];
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
    this.#foregroundOrigin = "observed";
    this.#freshStartPending = false;
    this.#startupVouched = false;
    this.#clearTurnToolState();
    return { outcome: "applied", reason: "turn-submitted", snapshot: this.snapshot() };
  }

  /**
   * A root `Stop` is a turn-end boundary this observer cannot prove final: a
   * different operator's `Stop` hook may block and continue the same turn. It is
   * therefore never Ready, and never a source failure. What it may do to the
   * foreground depends on what this source positively holds underneath it:
   *
   * - A turn this source positively observed RUNNING stays running, with its
   *   current tool TYPE. The boundary says the turn MAY be over; it says nothing
   *   about the work this run watched start and never saw end, so withdrawing a
   *   proven `busy: true` to `unknown` at this edge replaces a known fact with a
   *   guess for exactly as long as the ordered terminal read takes. That
   *   projection changes only on the source's own ordered terminal record
   *   ({@link NativeClaudeStatusReducer.confirmTurnEnd}), newer observed root
   *   work, a real contradiction, or a genuine loss of the lane that observed it.
   * - A foreground that is unknown, or an IDLE claim, is not an observed active
   *   turn: an unproven boundary cannot invent one, so it becomes (or stays)
   *   unverifiable exactly as before. This path never publishes `busy: false` as
   *   a completion, and never upgrades an idle or unknown baseline to running.
   *
   * The turn's tool ledger is dropped either way, so a late close cannot relabel
   * it. An unresolved root question request is NOT cleared here: it was never
   * observed closing, and a continuation may still be waiting on it — and while
   * the turn it stands in is still positively running, that one request's
   * stopped-on-input projection stands with it.
   */
  #reduceStop(scope: ObservedScope): NativeClaudeReduceResult {
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    // The UNDERLYING observed value, not the published projection: a turn paused
    // on one open request is still an observed running turn underneath it.
    const observedRunning = this.#busy === true;
    this.#pendingInterrupt = null;
    this.#clearTurnToolState();
    if (!observedRunning) {
      this.#busy = null;
      this.#activity = [];
      this.#blockingQuestion = null;
      this.#waitingQuestionKey = null;
      this.#foregroundOrigin = null;
    }
    return { outcome: "applied", reason: "turn-end-candidate", snapshot: this.snapshot() };
  }

  /**
   * The provider ended this prompt's turn by interruption. That is positive, but
   * the provider may already have started a QUEUED prompt, with no prompt hook of
   * its own, before this event arrived. So the observed foreground stands until the
   * caller has checked the transcript and calls
   * {@link NativeClaudeStatusReducer.confirmInterrupted} or
   * {@link NativeClaudeStatusReducer.noteInterruptSuperseded}. The prompt binding is
   * released now, so that queued prompt's own hooks are admitted.
   */
  #reduceInterrupt(scope: ObservedScope, promptId: string | null): NativeClaudeReduceResult {
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    // Without a prompt id a delayed event cannot be told from a current one.
    if (promptId === null) return { outcome: "ignored", reason: "interrupt-unidentified" };
    this.#interruptedPrompts.push(promptId);
    if (this.#interruptedPrompts.length > MAX_INTERRUPTED_PROMPTS) this.#interruptedPrompts.shift();
    this.#pendingInterrupt = promptId;
    this.#rootPrompt = { id: promptId, kind: "finished" };
    return { outcome: "applied", reason: "interrupt-candidate", snapshot: this.snapshot() };
  }

  /**
   * The caller read the bound transcript and found no newer prompt: the
   * interrupted turn was the last one, so the root is idle. Refused once any newer
   * root edge was accepted. Root question requests end with their turn; a
   * subagent's request and census are untouched.
   */
  confirmInterrupted(promptId: string): NativeClaudeReduceResult {
    if (this.#pendingInterrupt !== promptId) return { outcome: "ignored", reason: "stale-prompt" };
    this.#rootPrompt = { id: promptId, kind: "finished" };
    this.#endRootTurn();
    return { outcome: "applied", reason: "turn-interrupted", snapshot: this.snapshot() };
  }

  /**
   * The interrupted turn ended, but the transcript shows a newer prompt, whether
   * before or after {@link NativeClaudeStatusReducer.confirmInterrupted}. With that
   * prompt's identity the root is running it. Without one, or when the caller could
   * not read the transcript, the foreground is unverifiable.
   */
  noteInterruptSuperseded(promptId: string, newerPromptId: string | null): NativeClaudeReduceResult {
    const confirmed = this.#rootPrompt?.kind === "finished" && this.#rootPrompt.id === promptId;
    if (this.#pendingInterrupt !== promptId && !confirmed) return { outcome: "ignored", reason: "stale-prompt" };
    this.#endRootTurn();
    if (newerPromptId === null) {
      this.noteRootWorkBeyondClaims();
    } else {
      this.#rootPrompt = { id: newerPromptId, kind: "correlated" };
      this.#busy = true;
      this.#activity = [WORKING_ACTIVITY];
      this.#foregroundOrigin = "observed";
    }
    return { outcome: "applied", reason: "interrupt-superseded", snapshot: this.snapshot() };
  }

  /** The one root turn end: idle and Ready, with the root's own requests ended. */
  #endRootTurn(): void {
    this.#pendingInterrupt = null;
    // The confirmed end ends the root census hole too: the root is stopped on
    // nothing, so nothing it could have asked unobserved is still awaiting input.
    this.#censusHoles.delete("root");
    this.#retireRootRequestsWithTurnEnd();
    this.#clearTurnToolState();
    this.#busy = false;
    this.#activity = [READY_ACTIVITY];
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
    this.#foregroundOrigin = "transcript";
    this.#freshStartPending = false;
    this.#startupVouched = false;
  }

  /** `StopFailure` is an unsuccessful or unverifiable boundary: never idle. */
  #reduceStopFailure(scope: ObservedScope): NativeClaudeReduceResult {
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    this.#pendingInterrupt = null;
    this.#clearTurnToolState();
    this.#busy = null;
    this.#activity = [];
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
    this.#foregroundOrigin = null;
    return { outcome: "applied", reason: "turn-failed", snapshot: this.snapshot() };
  }

  /**
   * `PreToolUse` either opens an observed question request or claims the root
   * current tool TYPE. A payload whose tool name cannot be read claims nothing:
   * it is unknown whether that call was a question request, so the root
   * foreground claim (for a root payload) and that provenance's pending census
   * are withdrawn.
   */
  #reducePreToolUse(
    scope: ObservedScope,
    event: Record<string, unknown>,
    childId: string | null,
  ): NativeClaudeReduceResult {
    const toolType = normalizeToolType(event.tool_name);
    const requestId = readToken(event.tool_use_id);
    if (toolType === null) {
      return this.#invalid("tool-name-unavailable", this.#unreadableToolDamage(scope, requestId, childId));
    }
    if (scope === "root") this.#pendingInterrupt = null;
    if (toolType === QUESTION_TOOL_TYPE) {
      return this.#openQuestionRequest(scope, requestId, event, childId);
    }
    // Subagent tool work is not root foreground activity: it must not replace
    // the root's current tool TYPE or claim a root running edge.
    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    this.#busy = true;
    this.#activity = [toolType];
    // Real root tool work is running: it outranks a question request that is
    // still open, so the row is never made to look paused while the provider is
    // doing something else.
    this.#blockingQuestion = null;
    this.#foregroundOrigin = "observed";
    this.#freshStartPending = false;
    this.#startupVouched = false;
    if (requestId === null) {
      this.#lastToolId = null;
    } else {
      this.#rememberTool(requestId, "open");
      this.#lastToolId = requestId;
    }
    return { outcome: "applied", reason: "tool-type-observed", snapshot: this.snapshot() };
  }

  /**
   * A matching `Post*` closes a question request definitively, whether or not
   * any answer is present — this module never reads a response body, so no
   * answered outcome can be fabricated and a dismissed request cannot strand
   * the row. The close is validated against the correlation the open edge
   * recorded, across prompt boundaries, before the request is consumed. A close
   * for a request this reducer never opened shows an observation gap, so the
   * census degrades instead of claiming none remain.
   */
  #reducePostToolUse(
    scope: ObservedScope,
    event: Record<string, unknown>,
    childId: string | null,
  ): NativeClaudeReduceResult {
    const toolType = normalizeToolType(event.tool_name);
    const requestId = readToken(event.tool_use_id);
    if (toolType === null) {
      // The request type is unreadable, so no tool TYPE may be claimed from it.
      return this.#invalid("tool-name-unavailable", this.#unreadableToolDamage(scope, requestId, childId));
    }
    if (toolType === QUESTION_TOOL_TYPE) return this.#closeQuestionRequest(scope, requestId, event, childId);

    if (scope === "subagent") return { outcome: "ignored", reason: "subagent-scope" };
    // A readable non-question tool type with no identity: this run lost track of
    // which root request finished, so the foreground is unverifiable, but a
    // non-question close is not evidence about the input census at all.
    if (requestId === null) return this.#invalid("tool-close-unidentified", { foreground: true, holes: [] });

    const state = this.#toolRequests.get(requestId);
    if (state === undefined) {
      // Never observed opening in this turn: it cannot relabel current state.
      return { outcome: "ignored", reason: "tool-close-unobserved" };
    }
    if (state === "closed") return { outcome: "ignored", reason: "duplicate-tool-close" };
    // The close is recorded whichever request it names: the ledger has to say what
    // is still running, and an older request that finished must not keep looking
    // like work in flight. Only the CURRENT request's close may relabel activity —
    // an older one says nothing about what the provider is doing now.
    this.#toolRequests.set(requestId, "closed");
    // The close of the last other root request can be exactly what leaves the
    // provider with nothing to do but wait, so the standing question request is
    // re-armed here rather than dismissed along with the tool that finished.
    const rearmed = this.#rearmQuestionBlock();
    if (requestId !== this.#lastToolId) {
      // A close for an older request must not overwrite newer tool state — but
      // where it is the close that empties the field, the stopped-on-input
      // projection is a real published fact about this row, and it is not
      // withheld behind a label this older request cannot restate.
      if (rearmed) return { outcome: "applied", reason: "question-block-resumed", snapshot: this.snapshot() };
      return { outcome: "ignored", reason: "stale-tool-close" };
    }
    // The tool TYPE stays as the last observed one; only a confirmed turn end
    // yields Ready.
    this.#activity = [toolType];
    if (!rearmed) this.#blockingQuestion = null;
    return { outcome: "applied", reason: "tool-completed", snapshot: this.snapshot() };
  }

  /**
   * What a tool edge with an unreadable tool name can have contradicted. For a
   * root payload the foreground is withdrawn. Its census reach depends on the
   * identity it names, because request identities are unique: an edge naming a
   * question request of the same provenance this reducer holds open, or
   * remembers closing, can only be a replay or a close of THAT request — an open
   * one stays pending until its own readable close, a closed one stays closed —
   * and one naming a known root non-question request is that tool's own edge,
   * which says nothing about input. Only an edge naming none of them could be a
   * question this reducer never saw, so only that edge opens a census hole.
   */
  #unreadableToolDamage(
    scope: ObservedScope,
    requestId: string | null,
    childId: string | null,
  ): InvalidDamage {
    const foreground = scope === "root";
    const questionDamage = this.#knownQuestionDamage(scope, requestId);
    if (questionDamage !== null) return questionDamage;
    if (foreground && requestId !== null && this.#toolRequests.has(requestId)) return { foreground, holes: [] };
    return scopedHole(scope, childId);
  }

  /**
   * The damage of an edge naming a question request of this provenance that this
   * reducer holds open or remembers closing: confined to that one identity (an
   * open request stays pending until its own valid close), or null when the
   * identity is not a known question request.
   */
  #knownQuestionDamage(scope: ObservedScope, requestId: string | null): InvalidDamage | null {
    if (requestId === null) return null;
    const key = requestKey(scope, requestId);
    return this.#openQuestions.has(key) || this.#closedRequests.includes(key)
      ? { foreground: scope === "root", holes: [], disputesCensus: true }
      : null;
  }

  /**
   * Arm the stopped-on-input projection for the standing root question request
   * once nothing else is demonstrably in flight. Qualified the same way the open
   * edge arms it: one request identity, in the prompt it stands in, over a turn
   * this source observed running, and only when EVERY tracked root request has a
   * matching close.
   */
  #rearmQuestionBlock(): boolean {
    if (this.#busy !== true) return false;
    const key = this.#waitingQuestionKey;
    if (key === null) return false;
    const request = this.#openQuestions.get(key);
    if (request === undefined) {
      this.#waitingQuestionKey = null;
      return false;
    }
    if (request.promptId !== null && this.#currentPromptId() !== request.promptId) return false;
    for (const state of this.#toolRequests.values()) {
      if (state === "open") return false;
    }
    this.#blockingQuestion = { key, promptId: request.promptId };
    return true;
  }

  #openQuestionRequest(
    scope: ObservedScope,
    requestId: string | null,
    event: Record<string, unknown>,
    childId: string | null,
  ): NativeClaudeReduceResult {
    if (requestId === null) {
      // An unidentifiable request can never be matched to a definitive close.
      // For root work this is freshly observed foreground that cannot be
      // tracked, so the current running/Ready claim is withdrawn too.
      return this.#invalid("question-request-unidentified", scopedHole(scope, childId));
    }
    const key = requestKey(scope, requestId);
    // A request this reducer already saw close definitively must not be
    // resurrected by a replayed open edge.
    if (this.#closedRequests.includes(key)) return { outcome: "ignored", reason: "duplicate-question-open" };
    if (this.#openQuestions.has(key)) return { outcome: "ignored", reason: "duplicate-question-open" };
    if (this.#openQuestions.size >= MAX_TRACKED_QUESTION_REQUESTS) {
      return this.#invalid("question-census-capacity", scopedHole(scope, childId));
    }
    this.#openQuestions.set(key, { scope, requestId, promptId: readToken(event.prompt_id) });
    if (scope === "root") {
      // An accepted root question request is positively observed root tool work:
      // the turn is live and its foreground claim is preserved, so an existing
      // running or last-tool label survives and a first observed tool still
      // proves a turn. What the request adds is the block: while it stands, the
      // published foreground reports stopped-on-input. An existing missing or
      // stale Ready claim is replaced by the generic running label.
      this.#busy = true;
      // The block is armed for THIS request, and only when nothing else is
      // demonstrably running: EVERY tracked root request that opened without a
      // matching close is work in flight — the most recent one is not the only
      // candidate — and a question must not make that row look paused.
      let toolInFlight = false;
      for (const state of this.#toolRequests.values()) {
        if (state === "open") {
          toolInFlight = true;
          break;
        }
      }
      this.#blockingQuestion = toolInFlight
        ? null
        : { key, promptId: readToken(event.prompt_id) };
      // Remembered whichever way the block landed, so the close of the work this
      // request opened over can arm the pause it could not arm itself.
      this.#waitingQuestionKey = key;
      this.#foregroundOrigin = "observed";
      this.#freshStartPending = false;
      this.#startupVouched = false;
      if (this.#activity.every((line) => line === READY_ACTIVITY)) {
        this.#activity = [WORKING_ACTIVITY];
      }
    }
    return { outcome: "applied", reason: "question-request-open", snapshot: this.snapshot() };
  }

  #closeQuestionRequest(
    scope: ObservedScope,
    requestId: string | null,
    event: Record<string, unknown>,
    childId: string | null,
  ): NativeClaudeReduceResult {
    // A question close with no identity, or for a request never seen open, shows
    // a request of THAT provenance this reducer could not observe.
    if (requestId === null) {
      return this.#invalid("question-close-unidentified", { foreground: false, holes: [scope], childId });
    }
    const key = requestKey(scope, requestId);
    const open = this.#openQuestions.get(key);
    if (open === undefined) {
      if (this.#closedRequests.includes(key)) return { outcome: "ignored", reason: "duplicate-question-close" };
      return this.#invalid("question-close-unobserved", { foreground: false, holes: [scope], childId });
    }
    const promptId = readToken(event.prompt_id);
    if (open.promptId !== null && promptId !== null && open.promptId !== promptId) {
      // A conflicting prompt correlation cannot consume the open request: it
      // stays pending until a properly correlated close arrives, and the root
      // foreground is untouched either way. The dispute is about that ONE known
      // request, so it opens no scope-wide hole: the request still standing is
      // what keeps the census honest, and its own exact close recovers it.
      if (scope === "root") return { outcome: "ignored", reason: "stale-prompt" };
      return this.#invalid("question-close-prompt-mismatch", { foreground: false, holes: [], disputesCensus: true });
    }
    this.#openQuestions.delete(key);
    this.#rememberClosed(key);
    if (this.#blockingQuestion?.key === key) this.#blockingQuestion = null;
    if (this.#waitingQuestionKey === key) this.#waitingQuestionKey = null;
    return { outcome: "applied", reason: "question-request-closed", snapshot: this.snapshot() };
  }

  /**
   * `true` for any positively observed open request; `false` only for a fully
   * observed scope — its own root `SessionStart` or the host's own launch showed
   * the census from its beginning — with no observed request still open and no
   * census hole of either provenance standing; otherwise unknown.
   */
  #pendingInput(): boolean | null {
    if (this.#openQuestions.size > 0) return true;
    if (
      !this.#scopeFullyObserved
      || this.#censusHoles.size > 0
      || this.#childCensusHoles.size > 0
    ) return null;
    return false;
  }

  /**
   * Withdraw the root foreground claim as unverifiable: a payload this reducer
   * recognized but could not read says nothing trustworthy about what is
   * running, so a stale `Ready`, `Working`, or tool TYPE must not survive it.
   */
  #withdrawForeground(): void {
    this.#busy = null;
    this.#activity = [];
    // The unreadable payload could itself be the standing request's own close, so
    // a stopped-on-input claim is withdrawn with the rest of the foreground rather
    // than left standing on evidence this payload may already have contradicted.
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
    this.#foregroundOrigin = null;
    this.#clearTurnToolState();
  }

  #clearTurnToolState(): void {
    this.#toolRequests.clear();
    this.#lastToolId = null;
  }

  #rememberTool(requestId: string, state: "open" | "closed"): void {
    if (!this.#toolRequests.has(requestId) && this.#toolRequests.size >= MAX_TRACKED_TOOL_REQUESTS) {
      const oldest = this.#toolRequests.keys().next();
      if (!oldest.done) this.#toolRequests.delete(oldest.value);
    }
    this.#toolRequests.set(requestId, state);
  }

  /**
   * A confirmed root turn end ENDS the root requests still open in it: the
   * source positively stated the turn is over, so nothing can still be awaiting
   * input, and holding those requests as a permanent unknown would strand the
   * row's pending census for the rest of the scope. They are recorded as closed
   * (never as answered: no outcome is claimed), so a replayed close edge still
   * reads as a duplicate. Subagent-scoped requests are untouched: their own
   * definitive close edges, or their own subagent transcript, own them, and an
   * unrelated root completion says nothing about them.
   */
  #retireRootRequestsWithTurnEnd(): void {
    for (const [key, request] of [...this.#openQuestions]) {
      if (request.scope !== "root") continue;
      this.#openQuestions.delete(key);
      this.#rememberClosed(key);
    }
  }

  #rememberClosed(key: string): void {
    if (this.#closedRequests.includes(key)) return;
    this.#closedRequests.push(key);
    if (this.#closedRequests.length > MAX_REMEMBERED_CLOSED_REQUESTS) this.#closedRequests.shift();
  }

  #rememberTerminalRead(sourceToken: string | null): void {
    if (sourceToken === null) return;
    this.#consumedTerminalTokens.push(sourceToken);
    if (this.#consumedTerminalTokens.length > MAX_REMEMBERED_TERMINAL_READS) {
      this.#consumedTerminalTokens.shift();
    }
  }

  #clearObservations(): void {
    this.#rootPrompt = null;
    this.#pendingInterrupt = null;
    this.#busy = null;
    this.#activity = [];
    this.#blockingQuestion = null;
    this.#waitingQuestionKey = null;
    this.#foregroundOrigin = null;
    this.#freshStartPending = false;
    this.#startupVouched = false;
    this.#resumeHeld = false;
    this.#resumeHeldPromptId = null;
    this.#clearTurnToolState();
    this.#openQuestions.clear();
    this.#closedRequests = [];
    this.#censusHoles.clear();
    this.#childCensusHoles.clear();
    // Whatever showed the census from its beginning bounded the observations
    // just released, so no definitive none survives them.
    this.#scopeFullyObserved = false;
    this.#consumedTerminalTokens = [];
  }

  #resetScope(scope: string | null): void {
    this.#clearObservations();
    this.#scope = scope;
    this.#scopeClosed = false;
  }

  /**
   * Degrade what the unreadable payload would have supported: the root
   * foreground claim when the payload is root-scoped or cannot be attributed at
   * all, and the census hole of exactly the provenance(s) it could have hidden a
   * request in. A payload that disputes only one known open request opens no
   * hole — that request stays pending on its own identity — but still declares
   * the census axis it touched. The same judgement is returned as closed
   * `affects` facts, because the width of a degradation belongs to the reducer
   * that made it and must never be re-derived — or widened — by a caller
   * matching reason names.
   */
  #invalid(reason: NativeClaudeReduceReason, damage: InvalidDamage): Extract<
    NativeClaudeReduceResult,
    { outcome: "invalid" }
  > {
    const census = damage.holes.length > 0 || damage.disputesCensus === true;
    const affects: NativeClaudeObservationAxis[] = [];
    if (damage.foreground) affects.push("foreground");
    if (census) affects.push("questionCensus");
    if (damage.foreground) this.#withdrawForeground();
    let childCensusHoleId: string | undefined;
    for (const hole of damage.holes) {
      if (hole === "subagent" && damage.childId !== null && damage.childId !== undefined) {
        this.#addChildCensusHole(damage.childId);
        if (this.#childCensusHoles.has(damage.childId)) childCensusHoleId = damage.childId;
      } else {
        this.#censusHoles.add(hole);
      }
    }
    return {
      outcome: "invalid",
      reason,
      affects,
      ...(childCensusHoleId === undefined ? {} : { childCensusHoleId }),
      snapshot: this.snapshot(),
    };
  }

  /**
   * Record a hole attributed to one named child. Overflow never drops a hole: a
   * hole this reducer can no longer attribute to a name widens to the
   * provenance-wide hole, which no child's end can clear.
   */
  #addChildCensusHole(childId: string): void {
    if (this.#childCensusHoles.has(childId)) return;
    if (this.#childCensusHoles.size >= MAX_TRACKED_CHILD_CENSUS_HOLES) {
      this.#censusHoles.add("subagent");
      return;
    }
    this.#childCensusHoles.add(childId);
  }
}

/** What one unreadable payload contradicted, as judged by the reducer. */
interface InvalidDamage {
  /** The root foreground claim is withdrawn. */
  readonly foreground: boolean;
  /** Provenances whose census may now hide an unobserved request. */
  readonly holes: readonly ObservedScope[];
  /** The payload disputes one known open request, which stays pending. */
  readonly disputesCensus?: boolean;
  /**
   * The child a SUBAGENT hole is attributed to, when the payload positively named
   * one. Absent means nobody can say whose hole this is, so it stays
   * provenance-wide and only a new genuine root scope boundary ends it.
   */
  readonly childId?: string | null;
}

/** A payload that cannot be attributed to any scope: both axes, both provenances. */
const UNATTRIBUTABLE: InvalidDamage = Object.freeze({
  foreground: true,
  holes: Object.freeze(["root", "subagent"] as const),
});

/**
 * An unreadable payload attributed to one provenance: a root payload owns the
 * root foreground and root census; a subagent payload reaches only its own
 * census, never the root foreground.
 */
function scopedHole(scope: ObservedScope, childId: string | null = null): InvalidDamage {
  return { foreground: scope === "root", holes: [scope], childId };
}

/** An unreadable payload that could contradict neither axis. */
const NO_DAMAGE: InvalidDamage = Object.freeze({ foreground: false, holes: Object.freeze([] as ObservedScope[]) });

/**
 * What a payload with no readable session can have contradicted, judged from
 * the event kind and tool type it does carry. It is never admitted — it cannot
 * be shown to belong to this scope — but it could, so it withdraws what an edge
 * of that kind in that provenance would have supported, and nothing more: a
 * readable non-question tool edge or a turn boundary can move the root
 * foreground but never hides a question; a question edge or an unreadable tool
 * name can hide one of its provenance; a root `SessionEnd` could have ended
 * everything this scope observed; and a subagent's non-question edge, or a kind
 * this reducer does not reduce, reaches neither axis. `knownToolDamage` lets the
 * caller narrow a question or unreadable-name tool edge by the request identity
 * it names, from the reducer's own ledger; null means no narrowing applies.
 */
function sessionlessDamage(
  hookEventName: string,
  scope: ObservedScope,
  event: Record<string, unknown>,
  knownToolDamage?: (toolType: string | null, requestId: string | null) => InvalidDamage | null,
): InvalidDamage {
  const root = scope === "root";
  switch (hookEventName) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure": {
      const toolType = normalizeToolType(event.tool_name);
      if (toolType === null || toolType === QUESTION_TOOL_TYPE) {
        return knownToolDamage?.(toolType, readToken(event.tool_use_id)) ?? scopedHole(scope);
      }
      return root ? { foreground: true, holes: [] } : NO_DAMAGE;
    }
    case "UserPromptSubmit":
    case "Stop":
    case "StopFailure":
    case "Interrupt":
      return root ? { foreground: true, holes: [] } : NO_DAMAGE;
    case "SessionEnd":
      return root ? UNATTRIBUTABLE : NO_DAMAGE;
    default:
      return NO_DAMAGE;
  }
}

function requestKey(scope: ObservedScope, requestId: string): string {
  return `${scope}\u0000${requestId}`;
}

/**
 * Whether the record is the root turn's own stop-hook summary. A sidechain or
 * `agentId`-scoped summary, or a non-`Stop` `hookLabel` summary — and a summary
 * labelled for any event other than `Stop` — can never close the root
 * foreground. An absent `hookLabel` is the root turn-end path the 2.1.325 turn
 * leaves unlabelled, and `"Stop"` is the same root summary explicitly labelled.
 */
function isRootTerminalRecord(record: NativeClaudeTerminalRecord): boolean {
  if (record.isSidechain === true) return false;
  if (readToken(record.agentId) !== null) return false;
  const hookLabel = readToken(record.hookLabel);
  if (hookLabel !== null && hookLabel !== "Stop") return false;
  const label = readToken(record.hookEventName);
  return label === null || label === "Stop";
}

/** Closed verdict on one root stop-hook summary. */
export type NativeClaudeStopSummaryVerdict = "ended" | "continues" | "inconclusive";

/**
 * Classify a root stop-hook summary the caller read (rootness is filtered
 * separately). Grounded in the Claude Code 2.1.332 Stop producer: a hook
 * failure (non-blocking error or error during execution) records its index in
 * `failedHookErrorIndexes` and then pushes a `hookErrors` entry; a real
 * `decision: "block"` pushes a `hookErrors` entry with no index and queues a
 * continuation; `preventedContinuation: true` deliberately ends the turn.
 *
 * - `ended`: `preventedContinuation === true` with no error and no failure
 *   recorded, or `preventedContinuation === false` with an empty `hookErrors`
 *   array, no failure index, and absent or empty `hookAdditionalContext`.
 * - `continues`: `preventedContinuation === false`, nonempty `hookErrors`, and an
 *   EXPLICIT empty `failedHookErrorIndexes` — every error is a block decision.
 * - `inconclusive`: everything else — any failure index (a failed hook says
 *   nothing either way), nonempty errors with absent failure data, errors beside
 *   `preventedContinuation: true` (contradictory), nonempty additional context
 *   alone (it can be suppressed before it is queued), a missing or non-boolean
 *   `preventedContinuation`, or any present field that is not an array.
 *
 * Only emptiness is observed; no field content is read or kept.
 */
export function classifyNativeClaudeStopSummary(record: NativeClaudeTerminalRecord): NativeClaudeStopSummaryVerdict {
  if (!isRecord(record)) return "inconclusive";
  const errors = readSummaryList(record.hookErrors);
  const failures = readSummaryList(record.failedHookErrorIndexes);
  const context = readSummaryList(record.hookAdditionalContext);
  if (errors === "malformed" || failures === "malformed" || context === "malformed") return "inconclusive";
  if (failures !== "absent" && failures > 0) return "inconclusive";
  const errorsRecorded = errors !== "absent" && errors > 0;
  if (record.preventedContinuation === true) return errorsRecorded ? "inconclusive" : "ended";
  if (record.preventedContinuation !== false || errors === "absent") return "inconclusive";
  if (errorsRecorded) return failures === "absent" ? "inconclusive" : "continues";
  return context === "absent" || context === 0 ? "ended" : "inconclusive";
}

/** An optional summary list: absent, malformed (present but not an array), or its length. */
function readSummaryList(value: unknown): "absent" | "malformed" | number {
  if (value === undefined) return "absent";
  return Array.isArray(value) ? value.length : "malformed";
}

/**
 * A present, non-empty `agent_id` is the only positive evidence of an actual
 * observed subagent context; its absence is read as root scope for reduction
 * purposes and is never treated as proof about a Pi conversation.
 */
function readScope(value: unknown): ObservedScope | "unusable" {
  if (value === undefined || value === null) return "root";
  return typeof value === "string" && value.trim() !== "" ? "subagent" : "unusable";
}

/** Trimmed non-empty string, or null when the field is absent or unusable. */
function readToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Normalize a hook `tool_name` into the single retained field: a bounded,
 * sanitized, lowercased tool TYPE in the existing sidebar convention. Anything
 * that does not read as an identifier (whitespace, paths, command text,
 * controls) earns no label claim, so no argument, command, or transcript text
 * can reach an activity line through this field.
 */
function normalizeToolType(value: unknown): string | null {
  const token = readToken(value);
  if (token === null) return null;
  const lowered = token.replace(/\s+/g, " ").toLowerCase();
  if (!TOOL_TYPE_PATTERN.test(lowered)) return null;
  if (lowered.length > MAX_TOOL_TYPE_CHARS
    && (lowered.length > MAX_MCP_TOOL_TYPE_CHARS || !MCP_TOOL_TYPE_PATTERN.test(lowered))) return null;
  return sanitizeActivityLine(lowered);
}
