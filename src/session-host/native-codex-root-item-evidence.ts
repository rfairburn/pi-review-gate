/**
 * Owner-private, review-only ROOT Codex tool evidence captured at the owned TUI
 * relay's existing bounded backend-to-client JSON decode edge (#772 phase 1).
 *
 * ## What this module is
 *
 * The relay already decodes the genuine native TUI's own provider traffic in
 * order to project its closed metadata union. This module is the SEPARATE,
 * PRIVATE second path at that same decode edge: it receives the relay's
 * identity-only envelope for the five provider tool item types, decides whether
 * that item belongs to THIS row's exact bound root thread and actual turn, and
 * only then asks for the bounded payload, projects one redacted observation, and
 * notes it to the review lane that owns it.
 *
 * It is ingress only. It decides no eligibility, no policy, no review trigger,
 * no waiting, and no verdict; it opens nothing, subscribes to nothing, sends
 * nothing, answers nothing, and reads no file. The shared evidence projector is
 * its only collaborator outside the relay, and this module never edits or
 * re-implements it.
 *
 * ## Exact-scope authority (never relaxed)
 *
 * The published scope is exactly what the retained root-facts binder already
 * proved, read synchronously and never widened here:
 *
 * - one connection generation (the binder's `connectionId`);
 * - one in-session selection (the binder's `selection` epoch — a re-arm
 *   discards everything this module held);
 * - the positively BOUND root thread (`rootThreadId`), never a candidate-only
 *   or foreign thread, and never "the last thread seen";
 * - the actual turn that root is running (`rootTurnId`), never a turn this
 *   module inferred from an item's own envelope.
 *
 * Identity is checked before payload, always. The relay hands over an envelope
 * (thread, turn, exact item id, closed type, phase, origin tag) and a payload
 * thunk, so an item rejected on scope never has its command, output, or nested
 * tool payload read at all — the private edge carries nothing of it, and a test
 * can assert that, not merely that the sink stayed empty.
 *
 * An item naming the exact root thread but a turn the binder has not confirmed
 * yet reflects a real provider ordering (the TUI can receive `item/started`
 * before the correlated `turn/start` response is projected). Such an item is
 * PROVISIONALLY HELD — bounded, for that one thread and turn only, and never
 * published — until the binder itself reports that exact root and turn. If it
 * never does, the held items are discarded and counted. Provisional holding is
 * a delay, never a relaxation: nothing is ever published for an unconfirmed
 * turn, and a batch whose correlated response names a DIFFERENT turn is
 * discarded rather than carried.
 *
 * ## Origin, not just identity
 *
 * Exact root and turn ids do NOT establish that a shell command came from the
 * agent rather than the operator. The provider's own `source` tag decides:
 *
 * - `source: "agent" | "unifiedExecStartup"` — the agent's own tool work.
 * - `source: "userShell" | "unifiedExecInteraction"` —
 *   the operator's own shell; the relay never reads it and reports it closed.
 * - present but unreadable or unrecognized — never assumed to be the agent's.
 * - ABSENT or null — recorded as `unspecified`, which is an UNPROVEN origin, not
 *   an agent origin. Its payload is not read, with exactly one schema-bounded
 *   exception: a later phase of an item whose EARLIER phase was positively
 *   attested `agent` under the same exact item id and item type. That carries
 *   the provider's own attestation forward; it never invents one.
 *
 * ## Two different endings: Stop cuts material, a terminal retires the turn
 *
 * A Codex `Stop` hook run begins BEFORE the turn's terminal, and a blocked
 * `Stop` lets the model continue under the SAME turn id (its second `Stop` then
 * arrives with `stop_hook_active`). So the two endings must not be conflated:
 *
 * - **Stop** cuts MATERIAL, never the turn. It publishes what was held,
 *   discloses every still-open item once, and the turn stays eligible for
 *   capture, because whether a later Stop admits more material is the
 *   coordinator's decision — it owns that block and the exchange it belongs to.
 *   An item disclosed at a Stop that later really completes still delivers its
 *   result, marked partial because its account was cut.
 * - **`turn/completed`** for the exact root turn RETIRES that turn. The binder
 *   keeps publishing `rootTurnId` after a terminal, so without retiring it a
 *   fresh item id would publish as normal work for a turn that already ended.
 *   A terminal therefore discloses and releases that turn's open items, drops
 *   that turn's held batch, and refuses every later frame naming it
 *   (`retired-turn`) — including a terminal that arrives before the turn was
 *   confirmed, which drops the batch before it can ever flush.
 *
 * A `null` turn identity or a sub-agent's stop never cuts, and a foreign
 * thread's terminal never retires anything. Absence of observations is never
 * authoritative proof that no tool ran.
 *
 * ## Pairing is per turn, per exact item id, per item type
 *
 * `toolId` is the provider's exact item id, and pairing requires the SAME turn
 * and the SAME closed item type as well — an open item from a previous turn or
 * a different tool kind never satisfies a completion, and a settled id in one
 * turn never suppresses a same-named id in a later one. Rejections happen
 * BEFORE projection, so nothing is delivered for them:
 *
 * - `pairing-mismatch` — a completion whose open partner names another turn or
 *   another item type.
 * - `duplicate-item` — a repeat of an id already settled in this turn. A
 *   correction that re-runs work gets a NEW provider item id, so a repeat of
 *   this exact id is a replay, and counting it twice would misstate what the
 *   turn did.
 * - `unmatched-completion` — a completion whose start this lane never saw. It
 *   is REJECTED and counted, not projected: the lane is told the gap through
 *   the gap signal, and is never handed a payload whose call side is invented.
 *
 * A bounded history that runs out FAILS CLOSED (`history-full`) rather than
 * deleting a fence: an evicted settled id, or an evicted retirement for a turn
 * the binder still names, would otherwise come back as brand-new work.
 *
 * ## Failure containment, disclosure, and privacy
 *
 * Every uncertainty is a counted discard AND a payload-free gap note on the
 * sink, so the owning lane can tell a known loss from an ordinary best-effort
 * empty capture without this module touching a status value, a watch snapshot,
 * or the wire. Reasons are closed and specific — unproven authority, foreign
 * thread, retired turn, unproven origin, a frame that was not well-formed text,
 * a required field that was malformed, provisional overflow or supersession,
 * selection re-arm, scope loss, an open item at a cutoff or at a terminal, open
 * item or settled-window overflow, a throwing projector, or a throwing sink.
 *
 * The observation envelope carries only the binder's exact ids, the provider's
 * exact item id, and the shared projector's already redacted bounded
 * projection — no raw frame, no provider error text of this module's own making, no secret, and no filesystem read. A throwing sink is
 * contained and counted: a consumer can no more disturb the row than a throwing
 * observer can.
 */

import { EXECUTION_TOOL_NAMES } from "../execution/tool-names";
import { codexDynamicToolIsError, OMITTED_DIFF_EVIDENCE, projectObservedToolEvidence, uncapturedToolResultEvidence, type EvidenceEvent } from "../evidence";
import {
  isSessionSendToolName,
  redactSessionPeerToolInput,
  SESSION_SEND_WITHHELD_DIAGNOSTIC,
  sessionSendOutcomeFromEvidenceText,
} from "./session-peer-tools";
import { hasWithheldSessionSpawnCreation, isSessionSpawnToolName, redactSessionSpawnToolInput } from "./spawn-evidence";
import { SAFE_CLONE_NOTICES } from "./workspace-creation";
import { isNativeCodexIdentityOnlyItem } from "./native-codex-tui-relay";
import type {
  NativeCodexTuiRelayFileChange,
  NativeCodexTuiRelayMetadataEvent,
  NativeCodexTuiRelayRootEdgeNotice,
  NativeCodexTuiRelayRootItemEnvelope,
  NativeCodexTuiRelayRootItemNotice,
  NativeCodexTuiRelayRootItemPayload,
} from "./native-codex-tui-relay";
import type { NativeCodexTuiRootFactsSnapshot } from "./native-codex-tui-root-facts";

/* ------------------------------------------------------------------ labels */

/** The `adapter` label the shared projector records for this ingress. */
export const NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER = "codex-tui";

/** Bounded windows, per capture. */
export const NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS = 32;
export const NATIVE_CODEX_ROOT_EVIDENCE_MAX_SETTLED_ITEMS = 128;
export const NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS = 16;
export const NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS = 32;

/* --------------------------------------------------------------- the sink */

/**
 * One redacted root tool observation.
 *
 * `sessionId` and `turnId` are the binder's exact bound root thread and actual
 * turn; `toolId` is the provider's exact item id, so independently interleaved
 * items pair by identity and never by arrival order. `call` and `result` are
 * the shared projector's bounded projections of one stage each, and either may
 * be absent. `incomplete` says this item's account is known to be partial —
 * never that nothing happened.
 */
export interface NativeCodexRootToolEvidenceObservation {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolId: string;
  readonly call?: NativeCodexProjectedToolEvidence;
  readonly result?: NativeCodexProjectedToolEvidence;
  readonly incomplete?: boolean;
}

/**
 * One payload-free disclosure that this lane LOST coverage, and why.
 *
 * It exists so the owning lane never has to infer "known loss" from "nothing
 * happened": an unreadable frame, a withdrawal, a required field that was
 * malformed, an item still open at a cutoff, or an evicted window are all
 * reported here even though no observation can be emitted for them. Ids and a
 * closed reason only — never a payload, a summary, or provider text.
 */
export interface NativeCodexRootEvidenceGap {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly reason: NativeCodexRootEvidenceDiscardReason;
  readonly count: number;
}

/**
 * The review-only private sink the lane owner injects.
 *
 * Both notes are fire-and-forget: a throw is contained by the capture and
 * counted, so a coordinator can no more disturb the row than a throwing observer
 * can. Nothing here crosses a wire, a roster, a status value, or a log.
 * `noteEvidenceGap` is optional so an existing sink keeps working; a lane that
 * needs to distinguish loss from an empty turn implements it.
 */
export interface NativeCodexRootToolEvidenceSink {
  noteAcceptedUserSteer?(threadId: string, turnId: string): void;
  /** Only the exact server owned by this launch supplies managed tool identities. */
  readonly managedServerName?: string;
  noteToolObservation(observation: NativeCodexRootToolEvidenceObservation): void;
  noteEvidenceGap?(gap: NativeCodexRootEvidenceGap): void;
}

/* ------------------------------------------------------- projector binding */

/** The shared projector, referenced by its real signature, never reimplemented. */
export type NativeCodexProjectToolEvidence = typeof projectObservedToolEvidence;

/** What the shared projector produces, minus the ledger's own sequence numbers. */
export type NativeCodexProjectedToolEvidence = Omit<EvidenceEvent, "sequence" | "exchangeSequence">;

/* ------------------------------------------------------------- statistics */

/** Why a frame was withheld or lost. Closed, so it can be counted and asserted. */
export type NativeCodexRootEvidenceDiscardReason =
  | "authority-unproven"
  | "not-root-thread"
  | "selection-advanced"
  | "scope-lost"
  | "provisional-superseded"
  | "provisional-overflow"
  | "provisional-terminal"
  | "retired-turn"
  /**
   * Open calls recorded for a turn the binder has now moved off of. Their item
   * ids are released so the new turn may legitimately reuse them; the count is
   * the coverage this lane lost on the OLD turn.
   */
  | "turn-advanced"
  | "history-full"
  | "stream-unavailable"
  | "stream-closed"
  | "source-unproven"
  | "foreign-source"
  | "source-unreadable"
  | "frame-unproven"
  /** The frame was not a provable JSON-RPC notification envelope. */
  | "envelope-unproven"
  /**
   * A `turn/completed` this lane could not attribute to an exact thread and turn.
   * Pending material is DISCARDED and capture is FENCED for the rest of this
   * selection: an unseeable terminal can only make this lane less trusting, since
   * it can no longer prove the root turn is still live.
   */
  | "terminal-unproven"
  | "item-shape"
  | "pairing-mismatch"
  | "duplicate-item"
  | "unmatched-completion"
  | "open-at-cutoff"
  | "terminal-without-cutoff"
  | "open-items-overflow"
  | "projector-error"
  | "sink-error";

/**
 * Closed, payload-free coverage counters for the owning integration.
 *
 * They exist so "no observation" can never be read as "no tool activity": the
 * owner can see whether anything was withheld, and why.
 */
export interface NativeCodexRootEvidenceStats {
  readonly published: number;
  readonly flushedProvisional: number;
  readonly cutoffs: number;
  readonly withheld: number;
  readonly retiredTurns: number;
  readonly heldNow: number;
  readonly openNow: number;
  readonly discards: Readonly<Partial<Record<NativeCodexRootEvidenceDiscardReason, number>>>;
}

/* --------------------------------------------------------------- capture */

export interface NativeCodexRootItemEvidenceCapture {
  /** One structured root-edge notice from the owned relay's private path. */
  observeEdge(notice: NativeCodexTuiRelayRootEdgeNotice): void;
  /**
   * One closed relay lifecycle event, for ordering, retirement, and cutoff only.
   *
   * `previous` is the binder's snapshot from BEFORE this event was applied.
   * Scanner loss arrives as `metadata-unavailable` or `generation-closed`, and
   * the binder withdraws on it BEFORE this capture is told — so without the
   * prior snapshot the loss can only be reported as "no authority", which is
   * unattributable. The owner passes what it had, and the gap can name the root
   * and turn that were just lost.
   */
  observeLifecycle(
    event: NativeCodexTuiRelayMetadataEvent,
    previous?: NativeCodexTuiRootFactsSnapshot,
  ): void;
  /** Closed coverage counters. Never blocks, never throws, carries no payload. */
  stats(): NativeCodexRootEvidenceStats;
}

export interface NativeCodexRootItemEvidenceCaptureInput {
  /** The retained binder's CURRENT published snapshot, read synchronously. */
  readonly facts: () => NativeCodexTuiRootFactsSnapshot;
  /** The review-only private sink. */
  readonly sink: NativeCodexRootToolEvidenceSink;
  /**
   * Focused-test seam for the shared projector ONLY. Production omits it and
   * calls the real shared projector; a test supplies a recorder to prove this
   * module's scoping without depending on the projector's rendering. It cannot
   * widen scope, and it publishes nothing of its own.
   */
  readonly project?: NativeCodexProjectToolEvidence;
}

/** The exact scope the binder has proved right now. */
type Authority =
  | { readonly kind: "none" }
  | { readonly kind: "candidate"; readonly threadId: string }
  | { readonly kind: "bound"; readonly threadId: string; readonly turnId: string };

/**
 * One accepted item stage: the identity envelope plus the ONE bounded payload
 * this module chose to extract after its own scope check passed.
 *
 * Only the extracted stage is ever retained. The relay's read closure closes
 * over the entire decoded raw item — every field this lane never selected, in a
 * message that can be megabytes — so a held stage keeps the bounded fields and
 * nothing else.
 */
interface ItemStage {
  readonly envelope: NativeCodexTuiRelayRootItemEnvelope;
  readonly payload: NativeCodexTuiRelayRootItemPayload;
}

/**
 * One item whose start was published and whose result has not been delivered.
 *
 * `turnId` and `itemType` make pairing exact rather than name-based, and
 * `agentAttested` carries the provider's origin attestation forward to a later
 * phase of the same exact item. `disclosed` records that a cutoff already told
 * the consumer this item was still open: it stays open, because a blocked Stop
 * continues the SAME turn and the item may really complete afterwards, and the
 * flag only stops this lane from disclosing the same uncertainty twice.
 */
interface OpenItem {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemType: NativeCodexTuiRelayRootItemEnvelope["itemType"];
  /** Names a completion whose own payload cannot be read. */
  readonly toolName: string;
  /** #857: the paired start was a SessionSpawn clone request; its completion is withheld too. */
  readonly privateSpawn: boolean;
  agentAttested: boolean;
  disclosed: boolean;
}

/**
 * One not-yet-confirmed turn's held stages, in observed order.
 *
 * `token` is the single outstanding native `turn/start` these stages were
 * observed against. Holding is tied to THAT request, not merely to a thread
 * name: a later request that happens to confirm the same turn id can never
 * adopt a batch it did not open.
 */
interface ProvisionalTurn {
  readonly token: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly stages: ItemStage[];
  /** True once the held window itself overflowed, so the flush is known partial. */
  overflowed: boolean;
}

/** One thread+turn pair, so a settled id or a retirement never crosses turns. */
function scopeKey(threadId: string, turnId: string): string {
  return `${threadId}\u0000${turnId}`;
}

/** Only provider-owned built-ins, and the execution tools of the exact managed
 * server this launch owns, have trusted names. Neither another extension's
 * label nor a provider readOnlyHint establishes the effect of a tool. */
function isExtensionTool(payload: NativeCodexTuiRelayRootItemPayload, serverName?: string): boolean {
  return payload.itemType === "dynamicToolCall" || (payload.itemType === "mcpToolCall"
    && (!serverName || payload.server !== serverName || !Object.values(EXECUTION_TOOL_NAMES).includes(payload.tool ?? "")));
}

/** The projector's tool label for one provider item type. */
function toolNameOf(payload: NativeCodexTuiRelayRootItemPayload): string {
  switch (payload.itemType) {
    case "commandExecution":
      return "bash";
    case "fileChange":
      return "write";
    case "mcpToolCall":
      return payload.tool ?? "mcp_tool_call";
    case "dynamicToolCall":
      return payload.tool ?? "dynamic_tool_call";
    case "webSearch":
      return "web_search";
  }
}

/** The item's safe input side, or undefined when the provider named none. */
function toolInputOf(payload: NativeCodexTuiRelayRootItemPayload): Record<string, unknown> | undefined {
  switch (payload.itemType) {
    case "commandExecution":
      return payload.command === null ? undefined : { command: payload.command };
    case "fileChange":
      return payload.changes.length === 0 ? undefined : { files: payload.changes.map((change) => change.path) };
    case "mcpToolCall":
    case "dynamicToolCall": {
      const args = payload.arguments;
      // #1020: a SessionSend body never leaves this lane as evidence; only the
      // valid opaque address and a fixed withheld marker are kept. #857: a
      // SessionSpawn clone request and its destination are likewise withheld.
      return args !== undefined && args !== null && typeof args === "object" && !Array.isArray(args)
        ? redactSessionSpawnToolInput(payload.tool,
          redactSessionPeerToolInput(payload.tool, { ...(args as { readonly [key: string]: unknown }) }))
        : undefined;
    }
    case "webSearch":
      return payload.query === null ? undefined : { query: payload.query };
  }
}

/**
 * The item's end-side result, retaining the provider's own final status and
 * exit code. A `declined` approval stays `declined` (never folded into
 * `failed`), and a clipped or unreadable field is already carried by `truncated`.
 */

/** The fixed marker a SessionSpawn clone completion keeps in place of any other provider text or error. */
const SESSION_SPAWN_WITHHELD_CLONE_DIAGNOSTIC = "[clone diagnostic withheld]";

/**
 * Name the provider's `diff` text for what it is: a unified diff only for an
 * update, and the file's whole content for an add or delete. A change that did
 * not complete is labelled as proposed, so it never reads as an applied edit.
 */
function changeOf({ path, kind, diff }: NativeCodexTuiRelayFileChange, applied: boolean): Record<string, unknown> {
  const field = kind === "update" ? "diff" : kind === "add" ? "newContent" : kind === "delete" ? "oldContent" : undefined;
  if (diff === undefined || field === undefined) return { path, kind, diffOmitted: OMITTED_DIFF_EVIDENCE };
  return { path, kind, ...(applied ? { [field]: diff } : { proposed: { [field]: diff } }) };
}

/** Room for one item's changes inside the shared projector's result detail. */
const MAX_FILE_CHANGE_DETAIL_CHARS = 45_000;

/** Keep whole diffs while they fit, in order; every path and kind stays, and each lost diff says so. */
function changesOf(changes: readonly NativeCodexTuiRelayFileChange[], applied: boolean): Record<string, unknown>[] {
  const bare = changes.map((change) => changeOf({ path: change.path, kind: change.kind }, applied));
  let used = JSON.stringify(bare).length;
  return changes.map((change, index) => {
    const full = changeOf(change, applied);
    const extra = JSON.stringify(full).length - JSON.stringify(bare[index]).length;
    if (used + extra > MAX_FILE_CHANGE_DETAIL_CHARS) return bare[index]!;
    used += extra;
    return full;
  });
}

function resultOf(payload: NativeCodexTuiRelayRootItemPayload, privateSpawn: boolean): unknown {
  // #857: a SessionSpawn clone completion keeps the provider status and only an
  // exact fixed clone notice; any other result text or error (which could quote
  // the repository or destination) becomes a fixed withheld marker. The failure
  // classification (isErrorOf) still reads the original payload.
  if (privateSpawn && (payload.itemType === "mcpToolCall" || payload.itemType === "dynamicToolCall")) {
    const content = payload.itemType === "mcpToolCall" ? payload.result : payload.contentItems;
    const notice = content?.texts.find((text) => SAFE_CLONE_NOTICES.has(text));
    return { status: payload.status, result: notice ?? SESSION_SPAWN_WITHHELD_CLONE_DIAGNOSTIC };
  }
  // #1020: a SessionSend completion keeps the provider status and only a
  // recognized contract outcome; any other result text or error string (which
  // could quote the message or an address) becomes a fixed withheld marker.
  // The failure classification (isErrorOf) still reads the original payload.
  if ((payload.itemType === "mcpToolCall" || payload.itemType === "dynamicToolCall") && isSessionSendToolName(payload.tool)) {
    const content = payload.itemType === "mcpToolCall" ? payload.result : payload.contentItems;
    const outcome = payload.status === "completed" && !isErrorOf(payload)
      ? content?.texts.map(sessionSendOutcomeFromEvidenceText).find((value) => value !== undefined)
      : undefined;
    return { status: payload.status, result: outcome ?? SESSION_SEND_WITHHELD_DIAGNOSTIC };
  }
  switch (payload.itemType) {
    case "commandExecution":
      return { status: payload.status, exitCode: payload.exitCode, output: payload.output };
    case "fileChange":
      return {
        status: payload.status,
        changes: changesOf(payload.changes, payload.status === "completed"),
      };
    case "mcpToolCall":
      return { status: payload.status, result: payload.result, error: payload.error };
    case "dynamicToolCall":
      return { status: payload.status, success: payload.success, contentItems: payload.contentItems };
    case "webSearch":
      return { action: payload.action };
  }
}

/**
 * Failed and declined are reported distinctly; only a real failure is an error.
 * `undefined` means the provider reports no outcome at all for this item type.
 */
function isErrorOf(payload: NativeCodexTuiRelayRootItemPayload): boolean | undefined {
  switch (payload.itemType) {
    case "commandExecution":
      return payload.status === "failed" || (typeof payload.exitCode === "number" && payload.exitCode !== 0);
    case "fileChange":
      return payload.status === "failed";
    case "mcpToolCall":
      return payload.status !== "declined" && (payload.status === "failed" || payload.error?.message != null);
    case "dynamicToolCall":
      // A decline is reported: its retained status says so.
      return payload.status === "declined" ? false : codexDynamicToolIsError(payload.status, payload.success);
    case "webSearch":
      return undefined;
  }
}

/** Create one bounded root-evidence capture. Pure: no timer, no socket, no I/O. */
export function createNativeCodexRootItemEvidenceCapture(
  input: NativeCodexRootItemEvidenceCaptureInput,
): NativeCodexRootItemEvidenceCapture {
  if (typeof input?.facts !== "function") {
    throw new TypeError("native Codex root evidence facts must be a function");
  }
  if (typeof input?.sink?.noteToolObservation !== "function") {
    throw new TypeError("native Codex root evidence sink must note observations");
  }
  return new NativeCodexRootItemEvidenceCaptureImpl(input);
}

class NativeCodexRootItemEvidenceCaptureImpl implements NativeCodexRootItemEvidenceCapture {
  readonly #facts: () => NativeCodexTuiRootFactsSnapshot;
  readonly #sink: NativeCodexRootToolEvidenceSink;
  readonly #project: NativeCodexProjectToolEvidence;

  /** The binder selection epoch this capture is following. */
  #selection: number | undefined;
  /** The connection generation whose selection this capture is following. */
  #connectionId: string | undefined;
  /**
   * The ONE native `turn/start` this capture personally witnessed OPEN on the
   * current connection and selection. Proof is not inherited from the binder:
   * a request that was already outstanding before this selection appeared never
   * becomes this selection's authority, and a token from another generation is
   * meaningless here.
   */
  #pendingStart: {
    readonly token: number;
    readonly threadId: string;
    // Bounded claimed turns for this request only, with no payload or item IDs.
    readonly losses: Map<string, Map<NativeCodexRootEvidenceDiscardReason, number>>;
    /** Terminal-discarded held stages have proof independent of claimed losses. */
    readonly terminalHeldLosses: Map<string, number>;
    readonly retiredAtCapacity: Set<string>;
    retirementOverflowed: boolean;
    /** A held batch predates overflow; keep its receipt outside the claimed-turn map. */
    preOverflowHeldLoss?: { readonly turnId: string; readonly count: number };
  } | undefined;
  /**
   * The turn whose start this capture personally saw VALIDATED on the wire. A
   * binder that named a turn from a response this lane could not validate (bad
   * envelope, unproven frame) binds the binder as before but admits no evidence.
   * Survives repeated Stops; cleared on any turn, selection, or connection move.
   */
  #verifiedTurnId: string | undefined;
  /** Items whose start was published and whose result has not arrived. */
  readonly #open = new Map<string, OpenItem>();
  /**
   * Turn-scoped item ids whose RESULT was already delivered (bounded). Only a
   * settled id can prove a replay, and scoping it to the turn is what keeps a
   * settled id in one turn from suppressing a same-named id in a later one.
   */
  readonly #settled = new Map<string, NativeCodexTuiRelayRootItemEnvelope["itemType"]>();
  /** Turns retired by their own real terminal (bounded). Never a Stop. */
  readonly #retired = new Set<string>();
  /** One extra retirement proof for a verified bound turn when history is full. */
  #retiredAtCapacity: string | undefined;
  /** The verified turn may already have ended while its request was pending. */
  #retirementUncertainTurnId: string | undefined;
  /**
   * Set once a bounded fence had to be dropped rather than forgotten. While it
   * is set this selection admits no further payloads: an evicted replay id or an
   * evicted retirement would otherwise come back as brand-new work, which is
   * worse than stopping. Cleared only when the whole scope is dropped.
   */
  #historyFull = false;
  /**
   * Set by an unattributable `turn/completed`. While set this selection admits no
   * further evidence at all: the provider ended a turn this lane could not
   * identify, and continuing to publish would risk presenting post-terminal
   * material as live work. Cleared only when the whole scope is dropped.
   */
  #terminalFenced = false;
  #provisional: ProvisionalTurn | undefined;

  #published = 0;
  #flushed = 0;
  #cutoffs = 0;
  #withheld = 0;
  readonly #discards = new Map<NativeCodexRootEvidenceDiscardReason, number>();

  constructor(input: NativeCodexRootItemEvidenceCaptureInput) {
    this.#facts = input.facts;
    this.#sink = input.sink;
    this.#project = input.project ?? projectObservedToolEvidence;
  }

  stats(): NativeCodexRootEvidenceStats {
    const discards: Record<string, number> = {};
    for (const [reason, count] of this.#discards) discards[reason] = count;
    return Object.freeze({
      published: this.#published,
      flushedProvisional: this.#flushed,
      cutoffs: this.#cutoffs,
      withheld: this.#withheld,
      retiredTurns: this.#retired.size,
      heldNow: this.#provisional?.stages.length ?? 0,
      openNow: this.#open.size,
      discards: Object.freeze(discards) as Readonly<
        Partial<Record<NativeCodexRootEvidenceDiscardReason, number>>
      >,
    });
  }

  observeLifecycle(
    event: NativeCodexTuiRelayMetadataEvent,
    previous?: NativeCodexTuiRootFactsSnapshot,
  ): void {
    // REAL scanner loss, told even when nothing was held. An oversized or
    // unparseable first possible tool frame, a negotiated compressed stream, or
    // a disconnect with no buffered item all arrive here as the relay giving up
    // on the stream — and the binder withdraws BEFORE this capture is told, so
    // the prior snapshot is what makes the loss attributable.
    if ((event.kind === "metadata-unavailable" || event.kind === "generation-closed")
      && (previous?.phase !== "withdrawn" || previous.connectionId === event.connectionId)) {
      const authority = this.#authority(previous === undefined ? this.#snapshot() : previous);
      const scope = authority.kind === "bound"
        && (!this.#matchesVerifiedTurn(authority, authority.threadId, authority.turnId)
          || this.#isRetired(authority.threadId, authority.turnId)
          || this.#retirementUncertainTurnId === authority.turnId)
        ? { kind: "none" } as const : authority;
      this.#discard(
        event.kind === "metadata-unavailable" ? "stream-unavailable" : "stream-closed",
        1,
        scope,
      );
    }
    if (event.kind === "turn-terminal") this.#retireTurn(event.threadId, event.turnId);
    // Selection, binding, withdrawal, and generation end are all facts the
    // binder already published; this capture follows only what it can read back.
    this.#followAuthority();
  }

  observeEdge(notice: NativeCodexTuiRelayRootEdgeNotice): void {
    this.#followAuthority();

    // A window opens only if this capture is watching the thread it names, right
    // now, on this connection and selection.
    if (notice.kind === "turn-start-open") {
      const authority = this.#authority();
      if (authority.kind !== "none" && authority.threadId === notice.threadId) {
        this.#pendingStart = {
          token: notice.token, threadId: notice.threadId, losses: new Map(), terminalHeldLosses: new Map(),
          retiredAtCapacity: new Set(), retirementOverflowed: false,
        };
      }
      return;
    }

    // The single admission path for a held batch: the exact request that opened
    // it, settled with the exact turn the backend returned.
    if (notice.kind === "turn-start-resolution") {
      const authority = this.#authority();
      const pending = this.#pendingStart;
      if (pending?.token === notice.token) {
        this.#pendingStart = undefined;
        if (authority.kind === "bound" && authority.threadId === pending.threadId && authority.turnId === notice.turnId) {
          this.#verifiedTurnId = authority.turnId;
          if (pending.retiredAtCapacity.has(authority.turnId)) {
            this.#retiredAtCapacity = scopeKey(authority.threadId, authority.turnId);
          }
          if (pending.retirementOverflowed) this.#retirementUncertainTurnId = authority.turnId;
          const heldLoss = pending.preOverflowHeldLoss;
          if (heldLoss?.turnId === authority.turnId) {
            this.#noteGap("history-full", heldLoss.count, authority);
          }
          const terminalHeldLoss = pending.terminalHeldLosses.get(authority.turnId);
          if (terminalHeldLoss !== undefined) {
            this.#noteGap("provisional-terminal", terminalHeldLoss, authority);
          }
          for (const [reason, count] of pending.losses.get(authority.turnId) ?? []) {
            this.#noteGap(reason, count, authority);
          }
        }
      }
      const held = this.#provisional;
      if (held === undefined || held.token !== notice.token) return;
      if (authority.kind === "bound"
        && this.#verifiedTurnId === held.turnId
        && held.threadId === authority.threadId
        && held.turnId === authority.turnId
        && held.turnId === notice.turnId
        && !this.#isRetired(held.threadId, held.turnId)) {
        this.#flush(held, authority.turnId);
      } else {
        // Errored, unusable, mismatched, retried, or already retired: the batch
        // is dropped, never carried into some other turn's material.
        this.#provisional = undefined;
        this.#discard("provisional-superseded", held.stages.length, { kind: "none" });
      }
      return;
    }

    // An unattributable terminal. A terminal on a thread this lane can PROVE is
    // foreign fences nothing and is ignored outright; anything else could be the
    // root turn's end, so pending evidence is discarded and capture is fenced.
    if (notice.kind === "terminal-unproven") {
      const authority = this.#authority();
      if (notice.threadId !== null && authority.kind !== "none" && notice.threadId !== authority.threadId) {
        return;
      }
      this.#terminalFenced = true;
      const held = this.#provisional;
      this.#provisional = undefined;
      const open = this.#open.size;
      const lostOpen = [...this.#open.values()].filter((item) =>
        this.#matchesVerifiedTurn(authority, item.threadId, item.turnId)).length;
      this.#open.clear();
      if (lostOpen > 0) this.#discard("terminal-unproven", lostOpen, authority);
      if (open > lostOpen || (open === 0 && held === undefined)) {
        this.#discard("terminal-unproven", Math.max(1, open - lostOpen), { kind: "none" });
      }
      if (held !== undefined) {
        this.#discardItem("terminal-unproven", held.threadId, held.turnId, held.token, held.stages.length);
      }
      return;
    }

    const authority = this.#authority();
    if (notice.kind === "excluded") {
      // Only independently readable identities can establish which turn lost
      // coverage, either now or when this request's own reply confirms it.
      const { threadId, turnId, reason, pendingTurnStartToken } = notice;
      if (reason !== "foreign-source" && threadId !== undefined && turnId !== undefined
        && !this.#isRetired(threadId, turnId)) {
        this.#discardItem(reason, threadId, turnId, pendingTurnStartToken);
      } else {
        this.#discard(reason, 1, { kind: "none" });
      }
      return;
    }
    if (authority.kind === "none") {
      this.#discard("authority-unproven");
      return;
    }

    if (notice.kind === "stop-hook") {
      this.#observeStopHook(authority, notice.threadId, notice.turnId);
      return;
    }

    const envelope = notice.item.envelope;

    /* --- scope first, always: nothing below has read a payload field. --- */

    if (envelope.threadId !== authority.threadId) {
      // A child, helper, sibling, or foreign thread is never this row's root.
      this.#discard("not-root-thread", 1, { kind: "none" });
      return;
    }
    if (this.#isRetired(envelope.threadId, envelope.turnId)) {
      // The turn already reached a real terminal. The binder still names it, so
      // this is the only thing that keeps a fresh id from publishing as work for
      // a turn that ended.
      this.#discard("retired-turn", 1, { kind: "none" });
      return;
    }

    // Confirmed-root work still has to be a turn THIS capture saw start on this
    // connection. Anything else may only be held for the ONE native turn/start
    // this capture personally watched open, while it is still open.
    const confirmed = this.#matchesVerifiedTurn(authority, envelope.threadId, envelope.turnId);
    const itemAuthority: Authority = confirmed ? authority : { kind: "none" };
    const itemKey = `${scopeKey(envelope.threadId, envelope.turnId)}\u0000${envelope.itemId}`;
    const settledType = this.#settled.get(itemKey);
    if (confirmed && settledType !== undefined) {
      // Neither replay nor a conflicting type can read payload. A source-less
      // exact replay no longer has an open start from which to inherit origin.
      if (settledType === envelope.itemType) this.#discard("duplicate-item", 1, itemAuthority);
      else this.#discardItem("pairing-mismatch", envelope.threadId, envelope.turnId, undefined);
      return;
    }
    const token = confirmed ? undefined : envelope.pendingTurnStartToken;
    const discardItem = (reason: NativeCodexRootEvidenceDiscardReason): void =>
      this.#discardItem(reason, envelope.threadId, envelope.turnId, token);
    if (this.#historyFull) {
      // An exact re-announcement of an already recorded start loses no phase.
      // Its completion has not been recorded: withholding that is still loss.
      const open = confirmed && envelope.phase === "started" ? this.#open.get(envelope.itemId) : undefined;
      if (open !== undefined && open.threadId === envelope.threadId
        && open.turnId === envelope.turnId && open.itemType === envelope.itemType) {
        this.#discard("duplicate-item", 1, itemAuthority);
        return;
      }
      // Fail closed rather than admitting payloads the history can no longer police.
      discardItem("history-full");
      return;
    }
    if (this.#terminalFenced) {
      // A terminal this lane could not identify already ended some turn.
      discardItem("terminal-unproven");
      return;
    }
    if (!confirmed && (token === undefined || token !== this.#pendingStart?.token)) {
      this.#discard("authority-unproven", 1, itemAuthority);
      return;
    }

    if (envelope.itemType === "commandExecution"
      && envelope.sourceScope !== "agent"
      && !this.#attestedEarlier(envelope)) {
      // A shell command the provider never attested as the agent's own work.
      // Exact root and turn ids do NOT establish that the agent ran it rather
      // than the operator. The other captured types carry no origin field at
      // all, so for them the exact root/turn fence above is the scope.
      discardItem("source-unproven");
      return;
    }

    if (isNativeCodexIdentityOnlyItem(envelope.itemType)) {
      this.#observeIdentityOnly(notice.item, token, discardItem);
      return;
    }

    // Pairing and replay are decidable from IDENTITY alone, so they are settled
    // here — before any payload is read. A rejected stage therefore never has its
    // command, output, or nested tool payload extracted at all.
    const verdict = this.#precheck(envelope, itemKey, token !== undefined, discardItem);
    if (verdict === "reject") return;
    if (verdict === "refresh") {
      // The provider re-announced an item it already has open: carry the fresher
      // attestation, read nothing, and publish no second call for one exact id.
      const open = this.#open.get(envelope.itemId);
      if (open !== undefined && envelope.sourceScope === "agent") open.agentAttested = true;
      return;
    }

    const held = this.#provisional;
    if (token !== undefined && held?.token === token && held.turnId === envelope.turnId
      && held.stages.length >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS) {
      // A new, non-replayed stage would exceed the cap. Do not read it.
      held.overflowed = true;
      discardItem("provisional-overflow");
      return;
    }

    // Only now is the payload extracted, and only for a stage this lane accepts.
    // What is retained is the bounded result, never the read closure.
    let payload: NativeCodexTuiRelayRootItemPayload | null = null;
    try {
      payload = notice.item.readPayload();
    } catch {
      payload = null;
    }
    if (payload === null) {
      // A field the pinned schema REQUIRES for this type was missing, malformed,
      // or too large to carry whole: never a plausible-looking partial.
      discardItem("item-shape");
      if (token === undefined) this.#deliverUnreadableCompletion(notice.item, itemKey);
      return;
    }
    const stage: ItemStage = { envelope, payload };
    if (token === undefined) this.#publish(stage, false);
    else this.#hold(stage, token);
  }

  /**
   * #1222: a root tool whose payload this lane never reads. Its completion names
   * the tool and outcome, as for an unsupported Claude Code tool. Its start is
   * not synthesized. It takes no open or settled slot, so it can never exhaust
   * the fences that protect captured payloads; the owning lane already admits
   * one result per exact turn and item id.
   */
  #observeIdentityOnly(
    item: NativeCodexTuiRelayRootItemNotice,
    token: number | undefined,
    discard: (reason: NativeCodexRootEvidenceDiscardReason) => void,
  ): void {
    if (item.envelope.phase !== "completed") return;
    // An unconfirmed turn holds payload stages only. Disclose, never publish.
    if (token !== undefined) { discard("authority-unproven"); return; }
    const { toolName, outcome } = item.readIdentity();
    this.#deliverIdentity(item.envelope, toolName, outcome === "not reported" ? undefined : outcome === "failure");
  }

  /** A paired call completed, but its result shape was unreadable: keep its name and outcome. */
  #deliverUnreadableCompletion(item: NativeCodexTuiRelayRootItemNotice, itemKey: string): void {
    const { envelope } = item;
    const open = envelope.phase === "completed" ? this.#open.get(envelope.itemId) : undefined;
    if (open === undefined) return;
    const { outcome } = item.readIdentity();
    // Declined is neither outcome this edge can name; the gap already discloses it.
    if (outcome === "declined") return;
    this.#open.delete(envelope.itemId);
    this.#noteSettled(itemKey, envelope.itemType);
    this.#deliverIdentity(envelope, open.toolName, outcome === "not reported" ? undefined : outcome === "failure");
  }

  #deliverIdentity(envelope: NativeCodexTuiRelayRootItemEnvelope, toolName: string, isError: boolean | undefined): void {
    this.#deliver({
      sessionId: envelope.threadId, turnId: envelope.turnId, toolId: envelope.itemId, incomplete: true,
      result: uncapturedToolResultEvidence(toolName, NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER, envelope.itemId, isError),
    });
  }

  /**
   * Pairing and replay, decided on identity before any payload read.
   *
   * `reject` is counted by the caller; the reason is recorded there so each
   * distinct loss stays distinguishable in `stats()`.
   */
  #precheck(
    envelope: NativeCodexTuiRelayRootItemEnvelope,
    itemKey: string,
    provisional: boolean,
    discard: (reason: NativeCodexRootEvidenceDiscardReason) => void,
  ): "accept" | "refresh" | "reject" {
    const open = this.#open.get(envelope.itemId);

    // A result that could not be RECORDED is refused here, ahead of every
    // pairing short-circuit, so an unrecordable paired completion never has its
    // payload extracted either. An open id is a replay fence the moment its call
    // was published, so the lane stops rather than over-counting.
    if (envelope.phase === "completed"
      && !this.#settled.has(itemKey)
      && this.#settled.size >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_SETTLED_ITEMS) {
      this.#historyFull = true;
      discard("history-full");
      return "reject";
    }

    // A stage whose partner is already in the HELD batch is matched, not
    // orphaned: the provider may emit both phases before the binder confirms the
    // turn, and holding is a delay, not a loss of the pairing.
    const held = this.#heldPartner(envelope);
    if (held !== undefined) {
      if (held.itemType !== envelope.itemType) {
        discard("pairing-mismatch");
        return "reject";
      }
      if (held.phase === envelope.phase) {
        discard("duplicate-item");
        return "reject";
      }
      return "accept";
    }

    if (envelope.phase === "completed") {
      if (open !== undefined) {
        // An open partner from another turn or another tool kind never satisfies
        // this completion, and this completion never satisfies it.
        if (open.turnId !== envelope.turnId || open.itemType !== envelope.itemType) {
          discard("pairing-mismatch");
          return "reject";
        }
        return "accept";
      }
      if (this.#settled.has(itemKey)) {
        // A second result for an item already settled IN THIS TURN. A correction
        // that re-runs work gets a NEW provider item id, so a repeat of this
        // exact id is a replay, and counting it twice would misstate the turn.
        discard(this.#settled.get(itemKey) === envelope.itemType ? "duplicate-item" : "pairing-mismatch");
        return "reject";
      }
      // A completion whose start this lane never saw is REJECTED before
      // projection: the gap is told, and no payload is delivered on an invented
      // call side.
      discard("unmatched-completion");
      return "reject";
    }
    // Provisional starts live in their own held window, policed by its own cap
    // and by the pairing checks above. The PUBLISHED open-entry checks are skipped
    // for them: the old turn's open entries are not released until the binder
    // confirms the new turn, so gating a provisional start on them would reject
    // work that is perfectly legitimate once that confirmation arrives — and a
    // rejected start can never be recovered afterwards.
    if (!provisional && open !== undefined) {
      if (open.turnId !== envelope.turnId || open.itemType !== envelope.itemType) {
        discard("pairing-mismatch");
        return "reject";
      }
      return "refresh";
    }
    if (this.#settled.has(itemKey)) {
      discard(this.#settled.get(itemKey) === envelope.itemType ? "duplicate-item" : "pairing-mismatch");
      return "reject";
    }
    // An OPEN id is a replay fence just as a settled one is: its call already
    // reached the consumer. So a full open window REFUSES a new start instead of
    // evicting the oldest, which would let that oldest start come back and be
    // published a second time while its real result reads as unmatched.
    // Provisional starts are exempt here for the same reason as above, and are
    // still refused at flush time by #publish's own recheck.
    if (!provisional && this.#open.size >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS) {
      discard("open-items-overflow");
      return "reject";
    }
    return "accept";
  }

  /**
   * The stages already held for this exact item id, under the SAME outstanding
   * request window. The same phase is preferred over the opposite one, so a
   * repeated provisional completion sees itself as a duplicate FIRST and never
   * reads a second payload against one held start.
   */
  #heldPartner(
    envelope: NativeCodexTuiRelayRootItemEnvelope,
  ): NativeCodexTuiRelayRootItemEnvelope | undefined {
    const provisional = this.#provisional;
    if (provisional === undefined) return undefined;
    if (provisional.token !== envelope.pendingTurnStartToken) return undefined;
    if (provisional.threadId !== envelope.threadId || provisional.turnId !== envelope.turnId) return undefined;
    const matches = provisional.stages.filter(({ envelope: held }) => held.itemId === envelope.itemId);
    return (matches.find(({ envelope: held }) => held.phase === envelope.phase) ?? matches[0])?.envelope;
  }

  /* ----------------------------------------------------------- authority */

  #matchesVerifiedTurn(
    authority: Authority, threadId: string | undefined, turnId: string | undefined,
  ): authority is Extract<Authority, { kind: "bound" }> {
    return authority.kind === "bound" && authority.threadId === threadId
      && authority.turnId === turnId && this.#verifiedTurnId === turnId;
  }

  #authority(snapshot = this.#snapshot()): Authority {
    if (snapshot === undefined) return { kind: "none" };
    switch (snapshot.phase) {
      case "bound": {
        const threadId = snapshot.rootThreadId;
        const turnId = snapshot.rootTurnId;
        if (typeof threadId !== "string" || typeof turnId !== "string") return { kind: "none" };
        if (typeof snapshot.connectionId !== "string") return { kind: "none" };
        return { kind: "bound", threadId, turnId };
      }
      case "candidate": {
        const threadId = snapshot.candidateThreadId;
        if (typeof threadId !== "string" || typeof snapshot.connectionId !== "string") return { kind: "none" };
        return { kind: "candidate", threadId };
      }
      default:
        return { kind: "none" };
    }
  }

  #snapshot(): NativeCodexTuiRootFactsSnapshot | undefined {
    try {
      return this.#facts();
    } catch {
      // A consumer-side read failure proves nothing: it is the same "no
      // authority" answer as an unbound snapshot, never a licence to publish.
      return undefined;
    }
  }

  /**
   * Adopt the binder's current selection, or discard everything held for the
   * scope this capture just lost. A withdrawal and a generation end both arrive
   * here as "no authority", so nothing survives either of them.
   */
  #followAuthority(): void {
    const snapshot = this.#snapshot();
    const authority = this.#authority(snapshot);
    if (authority.kind === "none" || snapshot === undefined || snapshot.connectionId === undefined) {
      // Nothing survives a lost scope, and neither does any proof of a turn:
      // the next generation must earn its own.
      this.#dropHeld("scope-lost");
      this.#selection = undefined;
      this.#connectionId = undefined;
      return;
    }
    const selection = snapshot.selection ?? 0;
    if (this.#connectionId !== undefined
      && (this.#connectionId !== snapshot.connectionId || this.#selection !== selection)) {
      // One count per released frame, so the number is a coverage figure and
      // never a double tally of the same loss.
      this.#dropHeld("selection-advanced");
    }
    this.#selection = selection;
    this.#connectionId = snapshot.connectionId;
    const previousVerifiedTurn = this.#verifiedTurnId;
    // Proof is per-turn. The moment the binder names anything other than the
    // turn this lane verified, that proof is spent — but a repeated Stop on the
    // SAME turn never costs it, because a blocked Stop continues that turn.
    if (authority.kind !== "bound" || authority.turnId !== this.#verifiedTurnId) {
      this.#verifiedTurnId = undefined;
      this.#retirementUncertainTurnId = undefined;
    }
    // A CONFIRMED turn change also invalidates every open call recorded for the
    // old turn. `#open` is keyed by item id alone, so a lingering entry would
    // reject the new turn's legitimate reuse of that same id as a pairing
    // mismatch, and unclosed items would keep eating the new turn's open-item
    // budget. Only a confirmed move to a DIFFERENT turn does this: a repeated
    // Stop keeps the same turn and therefore keeps its open calls, and the new
    // turn's provisional batch is deliberately left intact.
    if (authority.kind === "bound"
      && previousVerifiedTurn !== undefined
      && authority.turnId !== previousVerifiedTurn) {
      const released = this.#open.size;
      this.#open.clear();
      // The coverage gap belongs to the turn that lost its items, not the one
      // that just began.
      if (released > 0) {
        this.#discard("turn-advanced", released, {
          kind: "bound",
          threadId: authority.threadId,
          turnId: previousVerifiedTurn,
        });
      }
    }
  }

  #heldCount(): number {
    return (this.#provisional?.stages.length ?? 0) + this.#open.size;
  }

  /**
   * The one permitted use of an unattested origin: a later phase of an item the
   * provider ALREADY attested as the agent's, under the same exact item id and
   * item type. This carries the provider's own attestation forward; it never
   * infers an origin from a thread or turn id.
   */
  #attestedEarlier(envelope: NativeCodexTuiRelayRootItemEnvelope): boolean {
    // A completion may be held in the provisional window while its start was
    // already published, so the held batch carries attestations too.
    if (envelope.phase === "completed") {
      const held = this.#provisional;
      if (held !== undefined
        && held.token === envelope.pendingTurnStartToken
        && held.threadId === envelope.threadId
        && held.turnId === envelope.turnId
        && held.stages.some(({ envelope: start }) => start.phase === "started"
          && start.itemId === envelope.itemId
          && start.itemType === envelope.itemType
          && start.sourceScope === "agent")) return true;
    }
    const open = this.#open.get(envelope.itemId);
    if (open === undefined) return false;
    return open.agentAttested
      && open.turnId === envelope.turnId
      && open.itemType === envelope.itemType;
  }

  /* --------------------------------------------------------- provisioning */

  #hold(stage: ItemStage, token: number): void {
    const envelope = stage.envelope;
    let provisional = this.#provisional;
    if (provisional !== undefined
      && (provisional.token !== token
        || provisional.turnId !== envelope.turnId
        || provisional.threadId !== envelope.threadId)) {
      // The stages are gone. Only their own request can prove that they
      // represented lost work; never charge them to the replacement batch.
      this.#discardItem("provisional-superseded", provisional.threadId,
        provisional.turnId, provisional.token, provisional.stages.length);
      this.#provisional = undefined;
      provisional = undefined;
    }
    if (provisional === undefined) {
      provisional = { token, threadId: envelope.threadId, turnId: envelope.turnId, stages: [], overflowed: false };
      this.#provisional = provisional;
    }
    if (provisional.stages.length >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS) {
      // The held window is now known partial: keep what was held, drop this
      // stage, and mark the eventual flush incomplete rather than pretending.
      provisional.overflowed = true;
      this.#discardItem("provisional-overflow", envelope.threadId, envelope.turnId, token);
      return;
    }
    provisional.stages.push(stage);
  }

  #flush(provisional: ProvisionalTurn, turnId: string): void {
    this.#provisional = undefined;
    for (const stage of provisional.stages) {
      if (this.#historyFull || this.#terminalFenced) {
        this.#discardItem(this.#terminalFenced ? "terminal-unproven" : "history-full",
          stage.envelope.threadId, turnId, undefined);
        continue;
      }
      if (this.#isRetired(stage.envelope.threadId, turnId)) {
        // The turn retired while these were held.
        this.#discard("retired-turn");
        continue;
      }
      this.#publish(stage, provisional.overflowed);
      this.#flushed += 1;
    }
  }

  /* ------------------------------------------------------------- endings */

  /**
   * The before-Stop cutoff, on the exact root thread AND exact confirmed turn
   * only. A `null` turn identity is not attributable, so it cuts nothing, and a
   * sub-agent's stop never matches the root turn.
   *
   * This cuts MATERIAL, not the turn: it publishes what was held, discloses
   * what is still open, and leaves the turn accepting frames, because a blocked
   * `Stop` continues under the same turn id. The coordinator owns whether each
   * Stop admits more material; each Stop here simply cuts what has been seen up
   * to now, and discloses each open item once however often the Stop fires.
   */
  #observeStopHook(authority: Authority, threadId: string, turnId: string | null): void {
    if (authority.kind !== "bound" || threadId !== authority.threadId || turnId !== authority.turnId) return;
    if (this.#isRetired(threadId, turnId)) return;
    let openAtCutoff = 0;
    for (const [toolId, open] of [...this.#open]) {
      if (open.turnId !== turnId || open.disclosed) continue;
      // Deliberately left open: the continuation may really finish this item,
      // and its result is then delivered against the same exact id.
      open.disclosed = true;
      openAtCutoff += 1;
      this.#deliver({ sessionId: threadId, turnId, toolId, incomplete: true });
    }
    if (openAtCutoff > 0) this.#discard("open-at-cutoff", openAtCutoff);
    this.#cutoffs += 1;
  }

  /**
   * A real terminal for the exact root turn RETIRES that turn. This is the one
   * thing that ends capture for a turn, and it is never a Stop.
   *
   * The binder keeps naming `rootTurnId` after a terminal, so retirement here is
   * what stops a fresh item id from publishing as normal work for a turn that
   * already ended.
   *
   * The fence is the root THREAD, not only the currently-bound turn: a terminal
   * can name a turn the binder has not confirmed yet, and if that were ignored
   * its held batch would flush later as if the turn were still live. A foreign
   * or child thread's terminal still retires nothing.
   */
  #retireTurn(threadId: string, turnId: string): void {
    const authority = this.#authority();
    if (authority.kind === "none" || threadId !== authority.threadId) return;
    if (this.#isRetired(threadId, turnId)) return;

    let open = 0;
    for (const [toolId, item] of [...this.#open]) {
      if (item.threadId !== threadId || item.turnId !== turnId) continue;
      this.#open.delete(toolId);
      if (item.disclosed) continue;
      open += 1;
      this.#deliver({ sessionId: threadId, turnId, toolId, incomplete: true });
    }
    if (open > 0) this.#discard("terminal-without-cutoff", open, { kind: "bound", threadId, turnId });

    const provisional = this.#provisional;
    if (provisional !== undefined && provisional.threadId === threadId && provisional.turnId === turnId) {
      this.#provisional = undefined;
      const pending = this.#pendingStart;
      const count = provisional.stages.length;
      // A held batch can be lost once per retired turn, plus the terminal that
      // first exhausts history. The closed fence admits no further batches.
      if (pending?.token === provisional.token && pending.threadId === threadId
        && !this.#matchesVerifiedTurn(authority, threadId, turnId)
        && pending.terminalHeldLosses.size <= NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS) {
        pending.terminalHeldLosses.set(turnId, count);
        this.#countDiscard("provisional-terminal", count);
      } else {
        this.#discardItem("provisional-terminal", threadId, turnId, provisional.token, count);
      }
    }

    // The bound is kept, but exhaustion FAILS CLOSED: forgetting a retirement
    // would let a fresh id publish as work for a turn that already ended, which
    // is worse than stopping capture for this selection.
    if (this.#retired.size >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS) {
      this.#historyFull = true;
      if (this.#matchesVerifiedTurn(authority, threadId, turnId)) {
        this.#retiredAtCapacity = scopeKey(threadId, turnId);
      } else if (this.#pendingStart?.threadId === threadId) {
        const pending = this.#pendingStart;
        if (pending.retiredAtCapacity.size < NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS) {
          pending.retiredAtCapacity.add(turnId);
        } else {
          const held = this.#provisional;
          if (!pending.retirementOverflowed && held?.token === pending.token && held.threadId === pending.threadId) {
            this.#provisional = undefined;
            pending.preOverflowHeldLoss = { turnId: held.turnId, count: held.stages.length };
            this.#countDiscard("history-full", held.stages.length);
          }
          pending.retirementOverflowed = true;
        }
      }
      // Exhausting retirement history does not itself omit a tool phase on
      // the bound turn. A subsequent verified item refusal can prove that loss.
      this.#discard("history-full", 1, { kind: "none" });
      return;
    }
    this.#retired.add(scopeKey(threadId, turnId));
  }

  #isRetired(threadId: string, turnId: string): boolean {
    const key = scopeKey(threadId, turnId);
    return key === this.#retiredAtCapacity || this.#retired.has(key)
      || (this.#pendingStart?.threadId === threadId && this.#pendingStart.retiredAtCapacity.has(turnId));
  }

  /* --------------------------------------------------------------- publish */

  #publish(stage: ItemStage, extraIncomplete: boolean): void {
    const envelope = stage.envelope;
    const payload = stage.payload;
    // Turn-scoped on purpose: a settled id in one turn never suppresses the same
    // id in a later turn, and an open item in one turn never pairs with a
    // completion in another.
    const itemKey = `${scopeKey(envelope.threadId, envelope.turnId)}\u0000${envelope.itemId}`;
    const isResult = envelope.phase === "completed";
    const open = this.#open.get(envelope.itemId);

    if (isResult) {
      if (open !== undefined) {
        if (open.turnId !== envelope.turnId || open.itemType !== envelope.itemType) {
          // An open partner from another turn or another tool kind never
          // satisfies this completion, and this completion never satisfies it.
          this.#discard("pairing-mismatch");
          return;
        }
      } else if (this.#settled.has(itemKey)) {
        // A second result for an item already settled IN THIS TURN.
        this.#discard(this.#settled.get(itemKey) === envelope.itemType ? "duplicate-item" : "pairing-mismatch");
        return;
      } else {
        // A completion whose start this lane never saw is REJECTED before
        // projection: the gap is told, and no payload is delivered on an
        // invented call side.
        this.#discard("unmatched-completion");
        return;
      }
    } else {
      if (open !== undefined) {
        if (open.turnId !== envelope.turnId || open.itemType !== envelope.itemType) {
          this.#discard("pairing-mismatch");
          return;
        }
        // The provider re-announced an item it already has open: keep the
        // freshest attestation, publish no second call for the same exact id.
        if (envelope.sourceScope === "agent") open.agentAttested = true;
        return;
      }
      if (this.#settled.has(itemKey)) {
        this.#discard(this.#settled.get(itemKey) === envelope.itemType ? "duplicate-item" : "pairing-mismatch");
        return;
      }
    }

    // A result paired with an open item still has to be RECORDED, or its replay
    // can never be proved again. If the window cannot hold it, refuse the result
    // and stop this selection rather than delivering evidence with no fence.
    if (isResult && !this.#settled.has(itemKey)
      && this.#settled.size >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_SETTLED_ITEMS) {
      this.#historyFull = true;
      this.#discard("history-full");
      return;
    }

    // Re-checked here because a flushed batch can hold several starts competing
    // for the slots that remain: admitting them all at precheck time, when the
    // window still had room for each one seen alone, would still overfill it.
    if (!isResult && this.#open.size >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS) {
      this.#discard("open-items-overflow");
      return;
    }

    // #857: a clone request is private from its start through its paired
    // completion, whose arguments are optional and whose text is provider data.
    const privateSpawn = open?.privateSpawn === true
      || ((payload.itemType === "mcpToolCall" || payload.itemType === "dynamicToolCall")
        && isSessionSpawnToolName(payload.tool) && hasWithheldSessionSpawnCreation(payload.arguments));
    const projection = this.#projectStage(envelope, payload, privateSpawn);
    if (projection === undefined) return;

    const wasDisclosed = open?.disclosed === true;
    if (isResult) {
      this.#open.delete(envelope.itemId);
      this.#noteSettled(itemKey, envelope.itemType);
    } else {
      this.#noteOpen(envelope, toolNameOf(payload), privateSpawn);
    }
    const incomplete
      = projection.incomplete || payload.truncated || extraIncomplete || wasDisclosed || privateSpawn;
    const event = projection.event;
    this.#deliver(isResult
      ? incomplete
        ? { sessionId: envelope.threadId, turnId: envelope.turnId, toolId: envelope.itemId, result: event, incomplete: true }
        : { sessionId: envelope.threadId, turnId: envelope.turnId, toolId: envelope.itemId, result: event }
      : incomplete
        ? { sessionId: envelope.threadId, turnId: envelope.turnId, toolId: envelope.itemId, call: event, incomplete: true }
        : { sessionId: envelope.threadId, turnId: envelope.turnId, toolId: envelope.itemId, call: event });
  }

  #projectStage(
    envelope: NativeCodexTuiRelayRootItemEnvelope,
    payload: NativeCodexTuiRelayRootItemPayload,
    privateSpawn: boolean,
  ): { event: NativeCodexProjectedToolEvidence; incomplete: boolean } | undefined {
    const toolName = toolNameOf(payload);
    const toolInput = toolInputOf(payload);
    // The provider's exact item id is the observation identity, so the two
    // phases of one item pair by identity and never by arrival order.
    const observationId = envelope.itemId;
    const isResult = envelope.phase === "completed";
    let projection: { event: NativeCodexProjectedToolEvidence; incomplete: boolean };
    const projectResult = (result: unknown): typeof projection => this.#project({
      stage: "end",
      toolName,
      adapter: NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER,
      observationId,
      ...(privateSpawn || toolInput === undefined ? {} : { toolInput }),
      result,
      isError: isErrorOf(payload),
    });
    try {
      projection = isResult
        ? projectResult(resultOf(payload, privateSpawn))
        : this.#project({
          stage: "start",
          toolName,
          adapter: NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER,
          observationId,
          ...(toolInput === undefined ? {} : { toolInput }),
        });
      // Redaction can grow a diff past the projector's bound. The operation was
      // still observed whole, so give up its diffs, not its completeness. A call
      // that is incomplete even without them keeps the diffs it has.
      if (isResult && projection?.incomplete && payload.itemType === "fileChange" && payload.changes.some(({ diff }) => diff !== undefined)) {
        const bare = projectResult({ status: payload.status, changes: payload.changes.map(({ path, kind }) => changeOf({ path, kind }, true)) });
        if (bare?.incomplete === false) projection = bare;
      }
    } catch {
      this.#discard("projector-error");
      return undefined;
    }
    if (projection === null
      || typeof projection !== "object"
      || typeof projection.event !== "object"
      || projection.event === null) {
      this.#discard("projector-error");
      return undefined;
    }
    const event = projection.event;
    // #754: an untrusted extension tool's effects are unclassified. Preserve the
    // projected name and content for display, but carry NO positive finding: no
    // candidate path and no signal but the unclassified marker, which the shared
    // eligibility check ignores even when the label collides with a known
    // direct tool such as `write`. This neither asserts nor denies a mutation;
    // a real workspace delta still qualifies a snapshot on its own.
    const extensionTool = isExtensionTool(payload, this.#sink.managedServerName);
    return {
      event: extensionTool
        ? { ...event, candidatePaths: [], riskSignals: ["codex_extension_tool_effects_unclassified"] }
        : event,
      incomplete: projection.incomplete === true,
    };
  }

  #deliver(observation: NativeCodexRootToolEvidenceObservation): void {
    try {
      this.#sink.noteToolObservation(Object.freeze(observation));
      this.#published += 1;
    } catch {
      // Fire-and-forget, exactly like the existing activity note: a throwing
      // coordinator never disturbs the row it is told about.
      this.#discard("sink-error");
    }
  }

  /** Remember a settled item id, bounded, and FAIL CLOSED on exhaustion. */
  #noteSettled(key: string, itemType: NativeCodexTuiRelayRootItemEnvelope["itemType"]): void {
    if (this.#settled.has(key)) return;
    if (this.#settled.size >= NATIVE_CODEX_ROOT_EVIDENCE_MAX_SETTLED_ITEMS) {
      // Counting an eviction does not stop the evicted identity coming back as
      // "new" work, so a fence is never deleted out from under a replay check:
      // this selection stops admitting payloads instead.
      this.#historyFull = true;
      this.#discard("history-full");
      return;
    }
    this.#settled.set(key, itemType);
  }

  #noteOpen(envelope: NativeCodexTuiRelayRootItemEnvelope, toolName: string, privateSpawn: boolean): void {
    // No eviction: an OPEN id is a replay fence the moment its call was
    // published, so capacity is enforced at admission (`#precheck`, `#publish`).
    // Deleting the oldest here would let that same id return as a second call.
    this.#open.set(envelope.itemId, {
      threadId: envelope.threadId,
      turnId: envelope.turnId,
      itemType: envelope.itemType,
      toolName,
      privateSpawn,
      agentAttested: envelope.sourceScope === "agent",
      disclosed: false,
    });
  }

  #dropHeld(reason: NativeCodexRootEvidenceDiscardReason): void {
    const held = this.#heldCount();
    if (held > 0) this.#discard(reason, held);
    this.#provisional = undefined;
    this.#open.clear();
    // The whole scope is gone, so its fences and their exhaustion go with it: a
    // NEW selection is policed from scratch, never by a stale full flag.
    this.#settled.clear();
    this.#retired.clear();
    this.#retiredAtCapacity = undefined;
    this.#retirementUncertainTurnId = undefined;
    this.#historyFull = false;
    this.#terminalFenced = false;
    this.#pendingStart = undefined;
    this.#verifiedTurnId = undefined;
  }

  /** Count item loss now; disclose a pending turn's loss only after confirmation. */
  #discardItem(reason: NativeCodexRootEvidenceDiscardReason,
    threadId: string, turnId: string, token: number | undefined, count = 1): void {
    const authority = this.#authority();
    if (this.#matchesVerifiedTurn(authority, threadId, turnId)) {
      this.#discard(reason, count, this.#retirementUncertainTurnId === turnId ? { kind: "none" } : authority);
      return;
    }
    const pending = this.#pendingStart;
    if (reason !== "duplicate-item" && pending !== undefined && !pending.retirementOverflowed
      && pending.token === token && pending.threadId === threadId) {
      let losses = pending.losses.get(turnId);
      if (losses === undefined && pending.losses.size < NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS) {
        losses = new Map();
        pending.losses.set(turnId, losses);
      }
      if (losses !== undefined) {
        losses.set(reason, (losses.get(reason) ?? 0) + count);
        this.#countDiscard(reason, count);
        return;
      }
    }
    this.#discard(reason, count, { kind: "none" });
  }

  /** Count the loss AND tell the owning lane about it, payload-free. */
  #discard(
    reason: NativeCodexRootEvidenceDiscardReason,
    count = 1,
    authority = this.#authority(),
  ): void {
    this.#countDiscard(reason, count);
    this.#noteGap(reason, count, authority);
  }

  #countDiscard(reason: NativeCodexRootEvidenceDiscardReason, count: number): void {
    this.#withheld += 1;
    this.#discards.set(reason, (this.#discards.get(reason) ?? 0) + count);
  }

  #noteGap(reason: NativeCodexRootEvidenceDiscardReason, count: number, authority: Authority): void {
    try {
      const noteGap = this.#sink.noteEvidenceGap;
      if (typeof noteGap !== "function") return;
      const gap: NativeCodexRootEvidenceGap = {
        reason,
        count,
        ...(authority.kind === "none" ? {} : { sessionId: authority.threadId }),
        ...(authority.kind === "bound" ? { turnId: authority.turnId } : {}),
      };
      noteGap.call(this.#sink, Object.freeze(gap));
    } catch {
      // A gap disclosure is never allowed to disturb the lane it reports to.
      this.#discards.set("sink-error", (this.#discards.get("sink-error") ?? 0) + 1);
    }
  }
}
