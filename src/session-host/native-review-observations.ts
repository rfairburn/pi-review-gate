import {
  isBoundedEvidenceText,
  MAX_OBSERVABILITY_NOTES,
  MAX_OBSERVED_CONTENT_CHARS,
  MAX_OBSERVED_PATH_LENGTH,
  MAX_OBSERVED_PATHS_PER_EVENT,
  recordToolEventObservability,
  type EvidenceEvent,
} from "../evidence";
import { isRecord } from "../record-guard";
import { hasObservedOutsideCandidate, isReviewableToolObservation, shouldRearmAfterPass } from "../review-evidence";
import type { ActiveReviewExchange, ReviewWindow } from "../state";
import { CLAUDE_REVIEW_EVIDENCE_ADAPTER, MAX_NATIVE_REVIEW_ID_BYTES } from "./native-review-hook-protocol";

type Fragment = Omit<EvidenceEvent, "sequence" | "exchangeSequence">;
type ObservationFragment = Omit<Fragment, "childAgentId">;

/** Private, already bounded and sanitized provider projection; never a raw hook payload. */
export interface NativeReviewToolObservation {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolId: string;
  /** Native subagent scope; absent only for root tool activity. */
  readonly childAgentId?: string;
  readonly call?: ObservationFragment;
  readonly result?: ObservationFragment;
  readonly incomplete?: boolean;
}

export function isNativeObservationId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_NATIVE_REVIEW_ID_BYTES
    && Buffer.byteLength(value, "utf8") <= MAX_NATIVE_REVIEW_ID_BYTES
    && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\uD800-\uDFFF]/u.test(value);
}

// Never evict a still-replayable identity. Exhaustion disables admission of
// new scopes, not automatic review or responses on an already bound scope.
export const MAX_NATIVE_OBSERVATION_SCOPES = 4096;
// IDs of turns no prompt has claimed yet. This bounds unowned identities only:
// exhaustion withholds later scopes. An owned turn keeps every ID it saw, so
// neither its history nor its replay fence has a size limit.
export const MAX_UNCLAIMED_TOOL_IDS = 200;

function boundedList(value: unknown, count: number, length: number): value is string[] {
  return Array.isArray(value) && value.length <= count && value.every((item) => isBoundedEvidenceText(item, length));
}

/** Take ownership of the canonical display fields only. No filesystem or raw input handling. */
function copyFragment(event: Fragment, phase: Fragment["phase"]): Fragment | undefined {
  if (!event || event.phase !== phase) return undefined;
  const errorPrefix = "error: ";
  // Pi bounds the summary before prepending the result error prefix.
  const summaryLimit = 1000 + (phase === "tool_result" && event.isError === true
    && typeof event.summary === "string" && event.summary.startsWith(errorPrefix) ? errorPrefix.length : 0);
  const detailLimit = phase === "tool_call" ? MAX_OBSERVED_CONTENT_CHARS : 50_000;
  if (!isBoundedEvidenceText(event.toolName, 200) || !isBoundedEvidenceText(event.summary, summaryLimit)
    || (event.adapter !== undefined && !isBoundedEvidenceText(event.adapter, 100))
    || (event.observationId !== undefined && !isBoundedEvidenceText(event.observationId, 200))
    || (event.childAgentId !== undefined && !validChildId(event.childAgentId))
    || (event.detail !== undefined && !isBoundedEvidenceText(event.detail, detailLimit))
    || (event.isError !== undefined && typeof event.isError !== "boolean")
    || !boundedList(event.candidatePaths, MAX_OBSERVED_PATHS_PER_EVENT, MAX_OBSERVED_PATH_LENGTH)
    || !boundedList(event.riskSignals, 100, 200)) return undefined;
  return {
    phase, toolName: event.toolName, summary: event.summary,
    ...(event.adapter === undefined ? {} : { adapter: event.adapter }),
    ...(event.observationId === undefined ? {} : { observationId: event.observationId }),
    ...(event.childAgentId === undefined ? {} : { childAgentId: event.childAgentId }),
    ...(event.detail === undefined ? {} : { detail: event.detail }),
    ...(event.isError === undefined ? {} : { isError: event.isError }),
    candidatePaths: [...event.candidatePaths], riskSignals: [...event.riskSignals],
  };
}

/** Only these Claude tools return direct edit results. */
const CLAUDE_DIRECT_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const REDACTION_MARKER = "[REDACTED]";

/**
 * #316/#754: whether one complete, admitted Claude direct-edit pair PROVES its
 * operation left the file unchanged. An empty patch by itself can also
 * indicate an omitted diff. Only the returned comparison or equal returned
 * before/after text counts, never the requested input. A missing, empty,
 * unparsable, or redacted result proves
 * nothing, and an actual difference is always a change. Anything that is not
 * proof leaves the outcome indeterminate, which keeps a recognized write
 * eligible. Pure: no filesystem access and no new capture.
 */
function provesNoEffect(call: Fragment, result: Fragment): boolean {
  if (call.adapter !== CLAUDE_REVIEW_EVIDENCE_ADAPTER || result.adapter !== CLAUDE_REVIEW_EVIDENCE_ADAPTER
    || call.toolName !== result.toolName || !CLAUDE_DIRECT_EDIT_TOOLS.has(call.toolName)
    || result.detail === undefined) return false;
  let output: unknown;
  try {
    output = JSON.parse(result.detail);
  } catch {
    return false;
  }
  if (!isRecord(output) || Array.isArray(output)) return false;
  const notebook = call.toolName === "NotebookEdit";
  const before = notebook ? output.old_source : output.oldString;
  const after = notebook ? output.new_source : output.newString;
  const texts = typeof before === "string" && typeof after === "string"
    && !before.includes(REDACTION_MARKER) && !after.includes(REDACTION_MARKER);
  if ((texts && before !== after) || Object.hasOwn(output, "diff") || Object.hasOwn(output, "diffOmitted")) return false;
  if (Object.hasOwn(output, "structuredPatch")) {
    if (!Array.isArray(output.structuredPatch) || output.structuredPatch.length > 0) return false;
  }
  if (call.toolName === "Write") return output.type === "update" && output.contentUnchanged === true;
  if (!texts) return false;
  return notebook ? output.edit_mode === "replace" && output.error === undefined : call.toolName === "Edit";
}

const CALL = 1;
const RESULT = 2;
interface SeenTool {
  // Undefined: an identity first seen in a gap, never eligible for replay.
  readonly exchangeSequence?: number;
  phases: number;
  disqualified?: true;
  /** #754: an admitted edge carried a positive write finding (`isReviewableToolObservation`). */
  reviewable?: true;
  /** #1210: the admitted call edge itself was a recognized mutation, whatever its result. */
  mutationCall?: true;
  /** #316: an admitted write edge named an observed outside-root candidate. */
  outside?: true;
  /** #316: this tool's own complete admitted pair proved no effect (see {@linkcode provesNoEffect}). */
  unchanged?: true;
}

interface Interval {
  readonly window: ReviewWindow;
  readonly exchange: ActiveReviewExchange;
  readonly turnId: string;
  readonly tools: Map<string, SeenTool>;
  readonly response: boolean;
  readonly staged: Fragment[];
  state: "open" | "sealed" | "discarded";
  incomplete: boolean;
  /** Loss a retired admission limit left in older saved evidence. Only a restore sets it. */
  overflow: boolean;
  exactGap: boolean;
  scopedGap: boolean;
  lateGap: boolean;
  retainedPayload?: true;
  sealedBoundary?: {
    readonly intakeId: symbol;
    readonly start: number;
    readonly incomplete: boolean;
    readonly overflow: boolean;
    readonly owed: PendingFacts;
    provisionalNotes?: string[];
  };
}

/** What the observations staged in one intake can still earn, whichever turn's
 * Stop finally carries them. Each fact was decided within its own turn. */
interface PendingFacts {
  /** A recognized mutation call, whatever its result. */
  readonly mutation: boolean;
  /** A complete reviewable pair. */
  readonly pair: boolean;
  /** A recognized mutation call that may rearm a pass (see {@linkcode Cut.passWrite}). */
  readonly passWrite: boolean;
}
const NOTHING_OWED: PendingFacts = { mutation: false, pair: false, passWrite: false };

interface SealedIntake {
  readonly id: symbol;
  readonly window: ReviewWindow;
  readonly exchange: ActiveReviewExchange;
  readonly staged: Fragment[];
  incomplete: boolean;
  overflow: boolean;
  /** #1211: a turn in this exchange ended without its own Stop. */
  interrupted: boolean;
  /** #1211: an interrupted turn was a review's own response. */
  interruptedResponse?: true;
  owed: PendingFacts;
}

interface Cut {
  readonly turnId?: string;
  readonly interval?: Interval;
  /** Bounded gap knowledge as of this cut, never updated by late arrivals. */
  readonly gap: boolean;
  /** Payload-free loss frozen for this Stop, independent of the fragment intake. */
  readonly exactGap: boolean;
  readonly scopedGap: boolean;
  readonly reviewablePair: boolean;
  /**
   * #1210, frozen at receipt for a matched Stop: this exchange admitted the call
   * edge of a recognized mutation. Its result may be lost, failed, or partial:
   * this says a mutation was attempted, never that it succeeded. Reads, bare or
   * unclassified commands, result-only edges, and gaps never set it.
   */
  readonly mutationAttempt?: true;
  /**
   * #754, frozen at receipt for a matched Stop: an admitted positive write
   * finding (complete or not), or loss whose identity is unknown (an exact,
   * scoped, or late gap, or a restored admission limit). Disclosure only: it never
   * qualifies a turn, and reads, unknowns, or missing inputs alone never set it.
   */
  readonly unreviewedRisk?: true;
  /**
   * #316 under #754, frozen at receipt for a matched Stop: an admitted
   * recognized write call in this exchange that either named an observed
   * outside-root target or was not proved to be a no-op by its own complete
   * result ({@linkcode shouldRearmAfterPass}). Indeterminate outcomes, a lost
   * result included, stay eligible. Reads, unknown commands, results without
   * their call, missing observations, and workspace drift never set it.
   */
  readonly passWrite?: true;
  retiredToolIds?: Iterable<string>;
  /** ID-only replay protection and payload-free loss while a known prompt is arming. */
  readonly opening?: {
    readonly tools: Map<string, SeenTool>;
    pending: boolean;
    superseded?: true;
    exactGap: boolean;
    ambiguousGap: boolean;
  };
}

/** #1217: `live` means the exchange was the window's own active one, not only its number. */
interface SavedExchange {
  readonly sequence: number;
  readonly live: boolean;
}

/**
 * #1217: the JSON form of one conversation's pending evidence. It holds facts
 * only: a cut, a symbol, or an object identity means nothing in another
 * process, so {@linkcode NativeReviewObservations.restore} creates fresh ones.
 */
interface SavedObservations {
  readonly version: 1;
  readonly gap: boolean;
  readonly earlyToolsOverflow: boolean;
  readonly earlyTools: readonly { readonly turnId: string; readonly toolId: string }[];
  readonly interval?: Pick<Interval, "turnId" | "response" | "staged" | "state" | "incomplete"
    | "overflow" | "exactGap" | "scopedGap" | "lateGap" | "retainedPayload"> & {
    readonly exchange: SavedExchange;
    readonly tools: readonly (SeenTool & { readonly id: string })[];
    readonly boundary?: Omit<NonNullable<Interval["sealedBoundary"]>, "intakeId">;
  };
  readonly sealed?: Omit<SealedIntake, "id" | "window" | "exchange"> & { readonly exchange: SavedExchange };
  /** The latest prompt's own fence. Without `toolIds` it shares the interval's tools. */
  readonly opening?: {
    readonly turnId: string;
    readonly toolIds?: readonly string[];
    readonly exactGap: boolean;
    readonly ambiguousGap: boolean;
  };
}

function savedCheck(valid: boolean): asserts valid {
  if (!valid) throw new Error("Saved hosted review observations are invalid.");
}

function savedRecord(value: unknown): Record<string, unknown> {
  savedCheck(isRecord(value));
  return value;
}

function savedBoolean(value: unknown): boolean {
  savedCheck(typeof value === "boolean");
  return value;
}

/** An optional marker is absent or `true`, never `false`. */
function savedMark<K extends string>(from: Record<string, unknown>, key: K): { [P in K]?: true } {
  savedCheck(from[key] === undefined || from[key] === true);
  return (from[key] === true ? { [key]: true } : {}) as { [P in K]?: true };
}

function savedInteger(value: unknown, minimum: number, maximum: number): number {
  savedCheck(typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum);
  return value;
}

function savedId(value: unknown): string {
  savedCheck(isNativeObservationId(value));
  return value;
}

function validChildId(value: unknown): value is string {
  return isNativeObservationId(value) && isBoundedEvidenceText(value, 200);
}

/** Provider IDs cannot contain NUL, so root keys remain unchanged while
 * children have disjoint replay fences even when they reuse a call ID. */
function savedToolKey(value: unknown): string {
  savedCheck(typeof value === "string");
  const separator = value.indexOf("\0");
  if (separator < 0) return savedId(value);
  savedCheck(validChildId(value.slice(0, separator)) && isNativeObservationId(value.slice(separator + 1)));
  return value;
}

function savedList<T>(value: unknown, read: (item: unknown) => T, limit = Infinity): T[] {
  savedCheck(Array.isArray(value) && value.length <= limit);
  return Array.from(value as unknown[], read);
}

function savedFragment(value: unknown): Fragment {
  const event = savedRecord(value);
  savedCheck(event.phase === "tool_call" || event.phase === "tool_result" || event.phase === "peer_message");
  const copy = copyFragment(event as unknown as Fragment, event.phase);
  savedCheck(copy !== undefined);
  if (copy.phase === "peer_message") savedCheck(copy.toolName === "SessionSend" && copy.detail !== undefined
    && !copy.candidatePaths.length && !copy.riskSignals.length && copy.observationId === undefined
    && copy.childAgentId === undefined && copy.isError === undefined);
  return copy;
}

function savedFacts(value: unknown): PendingFacts {
  const facts = savedRecord(value);
  return { mutation: savedBoolean(facts.mutation), pair: savedBoolean(facts.pair), passWrite: savedBoolean(facts.passWrite) };
}

interface SavedToolEntry {
  readonly id: string;
  readonly tool: SeenTool;
  readonly record: Record<string, any>;
}

function savedToolEntry(value: unknown, exchangeSequence: number): SavedToolEntry {
  const saved = savedRecord(value);
  const tool: SeenTool = {
    ...(saved.exchangeSequence === undefined ? {} : { exchangeSequence: savedInteger(saved.exchangeSequence, 1, exchangeSequence) }),
    phases: savedInteger(saved.phases, 0, CALL | RESULT),
    ...savedMark(saved, "disqualified"), ...savedMark(saved, "reviewable"), ...savedMark(saved, "mutationCall"),
    ...savedMark(saved, "outside"), ...savedMark(saved, "unchanged"),
  };
  // A fact cannot name an edge this identity never admitted.
  savedCheck((!tool.mutationCall || (tool.reviewable === true && (tool.phases & CALL) !== 0))
    && ((!tool.reviewable && !tool.outside) || tool.phases !== 0)
    && (!tool.unchanged || tool.phases === (CALL | RESULT)));
  return { id: savedToolKey(saved.id), tool, record: saved };
}

function savedTools(value: unknown, exchangeSequence: number): Map<string, SeenTool> {
  const entries = savedList(value, (item): [string, SeenTool] => {
    const { id, tool } = savedToolEntry(item, exchangeSequence);
    return [id, tool];
  });
  const tools = new Map(entries);
  savedCheck(tools.size === entries.length);
  return tools;
}

/**
 * A small, sanitized description of one observation admission. Deltas describe
 * state changes, not provider payloads: invalid edges are represented only by
 * the gap/incomplete facts they produced, and admitted fragments have already
 * passed through {@linkcode copyFragment}.
 */
export type NativeReviewObservationDelta =
  | { readonly kind: "gap" }
  | { readonly kind: "peer"; readonly turnId: string; readonly exchangeSequence: number; readonly message: Fragment }
  | { readonly kind: "early"; readonly turnId: string; readonly toolId?: string; readonly overflow?: true }
  | { readonly kind: "opening"; readonly turnId: string; readonly toolId?: string;
    readonly exactGap?: true; readonly ambiguousGap?: true }
  | { readonly kind: "interval"; readonly turnId: string; readonly exchangeSequence: number;
    readonly toolId?: string; readonly createTool?: true; readonly tombstone?: true;
    readonly call?: Fragment; readonly result?: Fragment;
    readonly disqualified?: true; readonly reviewable?: true; readonly mutationCall?: true;
    readonly outside?: true; readonly unchanged?: true; readonly incomplete?: true;
    readonly exactGap?: true; readonly scopedGap?: true; readonly lateGap?: true; readonly globalGap?: true };

/** The native-only intake delta carried by the recovery journal. Observation
 * history stays in the full snapshot; the other admitted intake facts are
 * small enough to carry forward so a restart cannot lose a metadata change. */
export interface NativeReviewIntakeDelta {
  readonly version: 1;
  readonly mark: number;
  readonly activity: number;
  /** #1414: the part of `activity` that was successful discovery; absent in
   * older records and while there is none. */
  readonly discovery?: number;
  readonly tracked: boolean;
  readonly structured: boolean;
  readonly toolOnly: boolean;
  readonly captureFailed: boolean;
  readonly provisional?: string;
  readonly disabled?: "tools_only" | "capture" | "aborted";
  readonly interrupted?: number;
  /** Turn IDs are carried by full boundary snapshots, not repeated in every
   * high-frequency observation delta. */
  readonly turns?: readonly string[];
  readonly failures: readonly (readonly [string, string])[];
  readonly methodNotice?: string;
  readonly observation?: NativeReviewObservationDelta;
}

function deltaKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  savedCheck(Object.keys(value).every(key => keys.includes(key)));
}

const DELTA_FRAGMENT_KEYS: readonly string[] = [
  "phase", "toolName", "summary", "adapter", "observationId", "childAgentId", "detail", "isError",
  "candidatePaths", "riskSignals",
];

function deltaFragment(value: unknown): Fragment {
  const event = savedRecord(value);
  // Do not carry unknown provider fields into a journal, even when the known
  // projection could be sanitized later by restore().
  savedCheck(Object.keys(event).every(key => DELTA_FRAGMENT_KEYS.includes(key)));
  return savedFragment(event);
}

function readObservationDelta(value: unknown): NativeReviewObservationDelta {
  const delta = savedRecord(value);
  switch (delta.kind) {
    case "gap":
      deltaKeys(delta, ["kind"]);
      return { kind: "gap" };
    case "peer": {
      deltaKeys(delta, ["kind", "turnId", "exchangeSequence", "message"]);
      const message = deltaFragment(delta.message);
      savedCheck(message.phase === "peer_message");
      return { kind: "peer", turnId: savedId(delta.turnId), message,
        exchangeSequence: savedInteger(delta.exchangeSequence, 1, Number.MAX_SAFE_INTEGER) };
    }
    case "early": {
      deltaKeys(delta, ["kind", "turnId", "toolId", "overflow"]);
      const toolId = delta.toolId === undefined ? undefined : savedToolKey(delta.toolId);
      return { kind: "early", turnId: savedId(delta.turnId), ...(toolId === undefined ? {} : { toolId }),
        ...savedMark(delta, "overflow") };
    }
    case "opening": {
      deltaKeys(delta, ["kind", "turnId", "toolId", "exactGap", "ambiguousGap"]);
      const toolId = delta.toolId === undefined ? undefined : savedToolKey(delta.toolId);
      return { kind: "opening", turnId: savedId(delta.turnId), ...(toolId === undefined ? {} : { toolId }),
        ...savedMark(delta, "exactGap"), ...savedMark(delta, "ambiguousGap") };
    }
    case "interval": {
      deltaKeys(delta, ["kind", "turnId", "exchangeSequence", "toolId", "createTool", "tombstone", "call", "result",
        "disqualified", "reviewable", "mutationCall", "outside", "unchanged", "incomplete", "exactGap", "scopedGap",
        "lateGap", "globalGap"]);
      const toolId = delta.toolId === undefined ? undefined : savedToolKey(delta.toolId);
      const createTool = savedMark(delta, "createTool");
      const tombstone = savedMark(delta, "tombstone");
      const call = delta.call === undefined ? undefined : deltaFragment(delta.call);
      const result = delta.result === undefined ? undefined : deltaFragment(delta.result);
      savedCheck(call?.phase !== "peer_message" && result?.phase !== "peer_message");
      const flags = { ...savedMark(delta, "disqualified"), ...savedMark(delta, "reviewable"),
        ...savedMark(delta, "mutationCall"), ...savedMark(delta, "outside"), ...savedMark(delta, "unchanged") };
      const gaps = { ...savedMark(delta, "exactGap"), ...savedMark(delta, "scopedGap"),
        ...savedMark(delta, "lateGap"), ...savedMark(delta, "globalGap"), ...savedMark(delta, "incomplete") };
      savedCheck(!(createTool.createTool && tombstone.tombstone));
      const hasToolFields = toolId !== undefined || call !== undefined || result !== undefined
        || createTool.createTool === true || tombstone.tombstone === true || Object.keys(flags).length > 0;
      savedCheck(!hasToolFields || toolId !== undefined);
      savedCheck(!tombstone.tombstone || (!call && !result && !createTool.createTool && Object.keys(flags).length === 0));
      savedCheck([gaps.exactGap, gaps.scopedGap, gaps.lateGap].filter(Boolean).length <= 1);
      return { kind: "interval", turnId: savedId(delta.turnId),
        exchangeSequence: savedInteger(delta.exchangeSequence, 1, Number.MAX_SAFE_INTEGER),
        ...(toolId === undefined ? {} : { toolId }), ...createTool, ...tombstone,
        ...(call === undefined ? {} : { call }), ...(result === undefined ? {} : { result }), ...flags, ...gaps };
    }
    default:
      savedCheck(false);
      throw new Error("Saved hosted review observations are invalid.");
  }
}

type IntervalDelta = Extract<NativeReviewObservationDelta, { readonly kind: "interval" }>;
type MutableIntervalDelta = { -readonly [K in keyof IntervalDelta]: IntervalDelta[K] };

function intervalForDelta(saved: Record<string, any>, delta: Pick<IntervalDelta, "turnId" | "exchangeSequence">): Record<string, any> {
  const interval = savedRecord(saved.interval);
  savedCheck(interval.turnId === delta.turnId);
  savedCheck(savedRecord(interval.exchange).sequence === delta.exchangeSequence);
  return interval;
}

interface ReplayInterval {
  readonly toolList: Record<string, any>[];
  readonly tools: Map<string, Record<string, any>>;
  readonly staged: Fragment[];
}

interface EarlyReplay {
  readonly entries: Record<string, any>[];
  readonly keys: Set<string>;
}

interface OpeningReplay {
  readonly ids: string[];
  readonly keys: Set<string>;
}

interface NativeIntakeReplay {
  readonly early: EarlyReplay;
  readonly opening?: OpeningReplay;
  readonly intervals: Map<Record<string, any>, ReplayInterval>;
}

function earlyToolKey(turnId: string, toolId: string): string {
  return JSON.stringify([turnId, toolId]);
}

/** Validate the saved arrays once and retain transient indexes for replay.
 * The arrays remain the canonical persisted representation and stay in their
 * original order; the maps and sets are never serialized. */
function prepareNativeIntakeReplay(saved: Record<string, any>): NativeIntakeReplay {
  const earlyEntries = savedList(saved.earlyTools, (item) => {
    const entry = savedRecord(item);
    return { turnId: savedId(entry.turnId), toolId: savedToolKey(entry.toolId) };
  }, MAX_UNCLAIMED_TOOL_IDS);
  const earlyKeys = new Set(earlyEntries.map(entry => earlyToolKey(entry.turnId, entry.toolId)));
  savedCheck(earlyKeys.size === earlyEntries.length);

  const intervals = new Map<Record<string, any>, ReplayInterval>();
  if (saved.interval !== undefined) {
    const interval = savedRecord(saved.interval);
    const exchange = savedRecord(interval.exchange);
    const exchangeSequence = savedInteger(exchange.sequence, 1, Number.MAX_SAFE_INTEGER);
    const entries = savedList(interval.tools, item => savedToolEntry(item, exchangeSequence));
    const tools = new Map<string, Record<string, any>>();
    for (const entry of entries) tools.set(entry.id, entry.record);
    savedCheck(tools.size === entries.length);
    savedList(interval.staged, savedFragment);
    intervals.set(interval, {
      toolList: interval.tools as Record<string, any>[],
      tools,
      staged: interval.staged as Fragment[],
    });
  }

  let opening: OpeningReplay | undefined;
  if (saved.opening !== undefined) {
    const savedOpening = savedRecord(saved.opening);
    if (savedOpening.toolIds !== undefined) {
      const ids = savedList(savedOpening.toolIds, savedToolKey);
      const keys = new Set(ids);
      savedCheck(keys.size === ids.length);
      opening = { ids: savedOpening.toolIds as string[], keys };
    }
  }
  return { early: { entries: saved.earlyTools as Record<string, any>[], keys: earlyKeys }, ...(opening === undefined ? {} : { opening }), intervals };
}

function toolForDelta(replay: ReplayInterval, delta: IntervalDelta): Record<string, any> {
  const id = delta.toolId;
  savedCheck(id !== undefined);
  let tool = replay.tools.get(id);
  if (tool === undefined) {
    savedCheck(delta.createTool === true || delta.tombstone === true);
    tool = { id, ...(delta.tombstone ? {} : { exchangeSequence: delta.exchangeSequence }), phases: 0 };
    replay.toolList.push(tool);
    replay.tools.set(id, tool);
  }
  if (delta.tombstone) savedCheck(tool.exchangeSequence === undefined && tool.phases === 0);
  else savedCheck(tool.exchangeSequence === delta.exchangeSequence);
  return tool;
}

function appendDeltaFragment(replay: ReplayInterval, tool: Record<string, any>, fragment: Fragment, phase: Fragment["phase"]): void {
  const bit = phase === "tool_call" ? CALL : RESULT;
  savedCheck(typeof tool.phases === "number" && (tool.phases & bit) === 0);
  replay.staged.push(deltaFragment(fragment));
  tool.phases |= bit;
}

function applyObservationDelta(saved: Record<string, any>, delta: NativeReviewObservationDelta, replay: NativeIntakeReplay): void {
  switch (delta.kind) {
    case "gap":
      saved.gap = true;
      return;
    case "early": {
      if (delta.toolId !== undefined) {
        const key = earlyToolKey(delta.turnId, delta.toolId);
        if (!replay.early.keys.has(key)) {
          replay.early.entries.push({ turnId: delta.turnId, toolId: delta.toolId });
          replay.early.keys.add(key);
        }
      }
      if (delta.overflow) saved.earlyToolsOverflow = true;
      saved.gap = true;
      return;
    }
    case "opening": {
      const opening = savedRecord(saved.opening);
      savedCheck(opening.turnId === delta.turnId);
      if (delta.toolId !== undefined) {
        const openingReplay = replay.opening;
        savedCheck(openingReplay !== undefined);
        if (!openingReplay.keys.has(delta.toolId)) {
          openingReplay.ids.push(delta.toolId);
          openingReplay.keys.add(delta.toolId);
        }
        saved.gap = true;
      } else {
        if (delta.exactGap) opening.exactGap = true;
        if (delta.ambiguousGap) opening.ambiguousGap = true;
        // As in snapshot(), a restart ends the pending prompt before it can
        // bind the gap to an interval. Carry the disclosure to the next cut.
        if (delta.exactGap || delta.ambiguousGap) saved.gap = true;
      }
      return;
    }
    case "peer": {
      const interval = intervalForDelta(saved, delta);
      savedCheck(interval.state === "open");
      interval.staged.push(delta.message);
      return;
    }
    case "interval": {
      const interval = intervalForDelta(saved, delta);
      if (delta.globalGap) saved.gap = true;
      if (delta.exactGap) { savedCheck(interval.state === "open"); interval.exactGap = true; }
      if (delta.scopedGap) { savedCheck(interval.state === "open"); interval.scopedGap = true; }
      if (delta.lateGap) { savedCheck(interval.state === "sealed"); interval.lateGap = true; }
      if (delta.incomplete) interval.incomplete = true;
      if (delta.toolId === undefined) return;
      const openToolMutation = delta.createTool || delta.call || delta.result || delta.disqualified
        || delta.reviewable || delta.mutationCall || delta.outside || delta.unchanged;
      if (openToolMutation) savedCheck(interval.state === "open");
      const replayInterval = replay.intervals.get(interval);
      savedCheck(replayInterval !== undefined);
      const tool = toolForDelta(replayInterval, delta);
      if (delta.call) appendDeltaFragment(replayInterval, tool, delta.call, "tool_call");
      if (delta.result) appendDeltaFragment(replayInterval, tool, delta.result, "tool_result");
      for (const key of ["disqualified", "reviewable", "mutationCall", "outside", "unchanged"] as const) {
        if (delta[key]) tool[key] = true;
      }
      return;
    }
  }
}

const INTAKE_DELTA_KEYS: readonly string[] = [
  "version", "mark", "activity", "discovery", "tracked", "structured", "toolOnly", "captureFailed",
  "provisional", "disabled", "interrupted", "turns", "failures", "methodNotice", "observation",
];
const INTAKE_REQUIRED_KEYS: readonly string[] = [
  "version", "mark", "activity", "tracked", "structured", "toolOnly", "captureFailed", "failures",
];
const REVIEW_FAILURE_KINDS = new Set(["interrupted", "disconnected", "timeout", "cancelled", "failure"]);

function readIntakeDelta(value: unknown): NativeReviewIntakeDelta {
  const delta = savedRecord(value);
  deltaKeys(delta, INTAKE_DELTA_KEYS);
  for (const key of INTAKE_REQUIRED_KEYS) savedCheck(Object.hasOwn(delta, key));
  savedCheck(delta.version === 1);
  const mark = savedInteger(delta.mark, 0, Number.MAX_SAFE_INTEGER);
  const activity = savedInteger(delta.activity, 0, Number.MAX_SAFE_INTEGER);
  savedCheck(activity >= mark);
  const discovery = delta.discovery === undefined ? undefined : savedInteger(delta.discovery, 0, activity);
  const tracked = savedBoolean(delta.tracked);
  const structured = savedBoolean(delta.structured);
  const toolOnly = savedBoolean(delta.toolOnly);
  const captureFailed = savedBoolean(delta.captureFailed);
  const provisional = delta.provisional === undefined ? undefined : savedId(delta.provisional);
  const disabled = delta.disabled;
  savedCheck(disabled === undefined || disabled === "tools_only" || disabled === "capture" || disabled === "aborted");
  const interrupted = delta.interrupted === undefined
    ? undefined : savedInteger(delta.interrupted, 0, Number.MAX_SAFE_INTEGER);
  const turns = delta.turns === undefined ? undefined
    : savedList(delta.turns, savedId, MAX_NATIVE_OBSERVATION_SCOPES);
  if (turns !== undefined) savedCheck(new Set(turns).size === turns.length);
  const failures = savedList(delta.failures, (item): [string, string] => {
    savedCheck(Array.isArray(item) && item.length === 2);
    const pair = item as unknown[];
    const [kind, notice] = pair;
    savedCheck(typeof kind === "string" && REVIEW_FAILURE_KINDS.has(kind));
    savedCheck(isBoundedEvidenceText(notice, MAX_OBSERVED_CONTENT_CHARS));
    return [kind, notice];
  }, MAX_NATIVE_OBSERVATION_SCOPES);
  savedCheck(new Set(failures.map(([kind]) => kind)).size === failures.length);
  const methodNotice = delta.methodNotice === undefined
    ? undefined : isBoundedEvidenceText(delta.methodNotice, MAX_OBSERVED_CONTENT_CHARS) ? delta.methodNotice : savedCheck(false);
  const observation = delta.observation === undefined ? undefined : readObservationDelta(delta.observation);
  return {
    version: 1, mark, activity, tracked, structured, toolOnly, captureFailed,
    ...(discovery === undefined ? {} : { discovery }),
    ...(provisional === undefined ? {} : { provisional }),
    ...(disabled === undefined ? {} : { disabled }),
    ...(interrupted === undefined ? {} : { interrupted }),
    ...(turns === undefined ? {} : { turns }), failures,
    ...(methodNotice === undefined ? {} : { methodNotice }),
    ...(observation === undefined ? {} : { observation }),
  };
}

function validateNativeIntakeBase(base: unknown): Record<string, unknown> {
  const intake = savedRecord(base);
  savedCheck(intake.version === 1);
  // Validate the old metadata once per journal restore; a delta must not
  // launder a malformed base. Replay validates the arrays it uses; restore()
  // validates the complete observation body.
  readIntakeDelta({
    version: intake.version, mark: intake.mark, activity: intake.activity, discovery: intake.discovery, tracked: intake.tracked,
    structured: intake.structured, toolOnly: intake.toolOnly, captureFailed: intake.captureFailed,
    provisional: intake.provisional, disabled: intake.disabled, interrupted: intake.interrupted,
    turns: intake.turns, failures: intake.failures, methodNotice: intake.methodNotice,
  });
  savedCheck(Array.isArray(intake.turns));
  savedRecord(intake.observations);
  return intake;
}

function applyIntakeMetadata(next: Record<string, unknown>, delta: NativeReviewIntakeDelta): void {
  const metadata: Record<string, unknown> = {
    version: 1, mark: delta.mark, activity: delta.activity, tracked: delta.tracked,
    structured: delta.structured, toolOnly: delta.toolOnly, captureFailed: delta.captureFailed,
    provisional: delta.provisional, disabled: delta.disabled, interrupted: delta.interrupted,
    failures: delta.failures.map(([kind, notice]) => [kind, notice] as [string, string]),
    methodNotice: delta.methodNotice,
  };
  // The count never falls, so an omitted one is unchanged, not zero.
  if (delta.discovery !== undefined) metadata.discovery = delta.discovery;
  if (delta.turns !== undefined) metadata.turns = [...delta.turns];
  Object.assign(next, metadata);
}

/** Apply a verified sequence to one clone of the parsed full snapshot. The
 * base is never mutated, and the whole history is cloned only once per restore,
 * not once per delta. */
export function applyNativeReviewIntakeDeltas(base: unknown, values: readonly unknown[]): unknown {
  if (values.length === 0) return base;
  const intake = validateNativeIntakeBase(base);
  const next = structuredClone(intake) as Record<string, unknown>;
  const replay = prepareNativeIntakeReplay(savedRecord(next.observations));
  for (const value of values) {
    const delta = readIntakeDelta(value);
    applyIntakeMetadata(next, delta);
    if (delta.observation !== undefined) applyObservationDelta(savedRecord(next.observations), delta.observation, replay);
  }
  return next;
}

/** Convenience form for one delta; journal restore uses the sequence form. */
export function applyNativeReviewIntakeDelta(base: unknown, value: unknown): unknown {
  return applyNativeReviewIntakeDeltas(base, [value]);
}

/** One conversation's observation admission, never a router or an eligibility source. */
export class NativeReviewObservations {
  private interval?: Interval;
  // A positively cut batch belongs to the exchange, not the provider prompt
  // or the particular Stop promise. A cancelled request may never run prepare.
  private sealed?: SealedIntake;
  private latest?: Cut;
  private gap = false;
  /** IDs only, retained across windows until the turn is claimed or the conversation ends. */
  private readonly earlyTools = new Map<string, { turnId: string; toolId: string }>();
  private earlyToolsOverflow = false;
  /** An invocation temporarily holds the sealed batch in the window's own evidence. */
  private promoting = false;
  private revision = 0;
  private fullRequiredRevision: number | undefined;

  get mutationRevision(): number { return this.revision; }
  get requiresFullSnapshot(): boolean { return this.fullRequiredRevision !== undefined; }

  fullSnapshotPersisted(revision: number): void {
    // A mutation after the snapshot was captured needs another publication,
    // even when it was only an ordinary observation delta.
    if (this.revision > revision) this.fullRequiredRevision = this.revision;
    else if (this.fullRequiredRevision !== undefined && this.fullRequiredRevision <= revision) {
      this.fullRequiredRevision = undefined;
    }
  }

  requireFullSnapshot(): void {
    this.revision += 1;
    this.fullRequiredRevision = this.revision;
  }

  private changed(full = false): void {
    this.revision += 1;
    if (full) this.fullRequiredRevision = this.revision;
  }

  /** Resolves observed target spellings for outside-root classification only;
   * it is never read. Omitted, no target is classified as outside. */
  private readonly cwd: string | undefined;

  constructor(cwd?: string) {
    this.cwd = cwd;
  }

  /** A live steering prompt (Codex steering, or a Claude prompt queued into the
   * busy turn under the same root prompt_id) shares the armed exchange. It cannot
   * open or revive a cut, or move the captured cutoff or the replay ledger. */
  preservePrompt(turnId: string, window: ReviewWindow | undefined): Cut | undefined {
    const interval = this.interval;
    if (interval?.state !== "open" || interval.turnId !== turnId || interval.window !== window
      || window.activeExchange !== interval.exchange || !interval.exchange.baseline) return undefined;
    return { turnId, gap: false, exactGap: false, scopedGap: false, reviewablePair: false };
  }

  /** A confirmed steer released this exact Stop before a verdict. Start a
   * fresh interval for its prompt without losing sealed evidence or pairing
   * late edges from the previous interval with the new work. */
  resumeSteeredPrompt(stop: Cut, window: ReviewWindow | undefined): Cut | undefined {
    const previous = stop.interval;
    if (!window || stop !== this.latest || !previous || previous !== this.interval
      || !this.matchesStop(stop, window)) return undefined;
    this.changed(true);
    previous.state = "discarded";
    this.interval = undefined;
    this.gap ||= previous.lateGap || previous.scopedGap || previous.exactGap;
    const cut = this.cut("UserPromptSubmit", previous.turnId);
    cut.retiredToolIds = previous.tools.keys();
    return cut;
  }

  /** A queued Claude prompt is a known boundary, not a missing Stop. Leave
   * the sealed batch with its owning exchange until the successor is proved. */
  detachQueuedPredecessor(turnId: string, window: ReviewWindow): void {
    const prior = this.interval;
    if (prior?.state !== "sealed" || prior.turnId !== turnId || prior.window !== window) return;
    this.changed(true);
    this.gap ||= prior.lateGap || prior.scopedGap || prior.exactGap;
    this.interval = undefined;
  }

  /** Freeze at hook receipt, before any queued or in-flight settlement can yield. */
  cut(event: "UserPromptSubmit" | "Stop", turnId: string | undefined, stopHookActive?: boolean): Cut {
    this.changed(true);
    const interval = this.interval;
    const matches = event === "Stop" && interval !== undefined && interval.turnId === turnId && interval.state !== "discarded"
      && (!interval.response || stopHookActive === true);
    const current = interval === undefined ? [] : [...interval.tools.values()].filter(tool =>
      tool.exchangeSequence === interval.exchange.sequence && tool.reviewable);
    const paired = (tool: SeenTool) => tool.phases === (CALL | RESULT) && !tool.disqualified;
    const own: PendingFacts = {
      mutation: current.some((tool) => tool.mutationCall),
      pair: current.some(paired),
      passWrite: current.some(tool => shouldRearmAfterPass(tool.mutationCall === true, tool.outside === true,
        tool.unchanged === true && paired(tool))),
    };
    if (interval?.state === "open") {
      const live = interval.window.activeExchange === interval.exchange;
      if (matches) {
        this.seal(interval, own, false);
      } else {
        // #1211: the turn ended without its Stop. What it already admitted keeps
        // its own exchange and stays owed; only what it lost is unattributable.
        if (live && (interval.staged.length || interval.response)) this.seal(interval, own, true);
        else this.gap = true;
        if (interval.exactGap || interval.scopedGap || interval.lateGap) this.gap = true;
        interval.staged.length = 0;
      }
      interval.state = matches ? "sealed" : "discarded";
    } else if (!matches && interval !== undefined) {
      // The earlier matching cut still owns its sealed intake if it is queued,
      // but no new cut can claim it after an intervening mismatched boundary.
      this.gap = true;
      this.interval = undefined;
    }
    const cut: Cut = {
      turnId, interval: matches ? interval : undefined, gap: this.gap,
      exactGap: matches && interval.exactGap,
      scopedGap: matches && (interval.scopedGap || interval.lateGap),
      reviewablePair: matches && own.pair,
      ...(matches && own.mutation ? { mutationAttempt: true as const } : {}),
      ...(matches && (interval.exactGap || interval.scopedGap || interval.lateGap || interval.overflow || current.length)
        ? { unreviewedRisk: true as const } : {}),
      ...(matches && own.passWrite ? { passWrite: true as const } : {}),
      ...(event === "UserPromptSubmit" && turnId !== undefined
        ? { opening: { tools: new Map<string, SeenTool>(), pending: true, exactGap: false, ambiguousGap: false } } : {}),
    };
    // Keep this bounded fact until window close: a Stop might abort while
    // queued, before any reviewer note can carry the gap.
    this.latest = cut;
    return cut;
  }

  /** Move one interval's admitted batch into its exchange's intake. */
  private seal(interval: Interval, own: PendingFacts, interrupted: boolean): void {
    const sealed = this.intakeFor(interval.window, interval.exchange) ?? {
      id: Symbol(), window: interval.window, exchange: interval.exchange, staged: [], incomplete: false, overflow: false,
      interrupted: false, owed: NOTHING_OWED,
    };
    if (!interrupted) interval.sealedBoundary = {
      intakeId: sealed.id, start: sealed.staged.length, incomplete: sealed.incomplete, overflow: sealed.overflow,
      owed: sealed.owed,
    };
    sealed.interrupted ||= interrupted;
    if (interrupted && interval.response) sealed.interruptedResponse = true;
    sealed.incomplete ||= interval.incomplete || [...interval.tools.values()].some((tool) =>
      tool.exchangeSequence === interval.exchange.sequence && tool.phases !== (CALL | RESULT));
    sealed.overflow ||= interval.overflow;
    sealed.owed = { mutation: sealed.owed.mutation || own.mutation, pair: sealed.owed.pair || own.pair,
      passWrite: sealed.owed.passWrite || own.passWrite };
    // A long turn can exceed the engine's argument limit for a spread call.
    for (const event of interval.staged) sealed.staged.push(event);
    interval.staged.length = 0;
    this.sealed = sealed;
  }

  /** A pending prompt owns its opening even before its interval can be armed. */
  pendingPromptTurn(): string | undefined {
    return this.latest?.opening?.pending ? this.latest.turnId : undefined;
  }

  /** Remember the proved replacement on the old cut even if busy becomes idle before its arm resumes. */
  supersedePendingPrompt(): void {
    const opening = this.latest?.opening;
    if (opening?.pending) {
      this.changed(true);
      opening.superseded = true;
    }
  }

  armedTurn(): string | undefined {
    return this.interval?.state === "discarded" ? undefined : this.interval?.turnId;
  }

  /** Overflow fences new prompts for this conversation. A sealed interval
   * can still open its own response, so wait for that boundary first. */
  get admissionExhausted(): boolean { return this.earlyToolsOverflow && this.interval === undefined; }

  /** Keep receipt order with tool events, but never give a peer message a
   * local call identity, replay slot, mutation or activity fact. */
  notePeerMessage(window: ReviewWindow | undefined, message: Fragment): NativeReviewObservationDelta | undefined {
    const interval = this.interval;
    if (message.phase !== "peer_message" || interval?.state !== "open" || interval.window !== window
      || interval.exchange !== window.activeExchange) return undefined;
    interval.staged.push(message);
    this.changed();
    return { kind: "peer", turnId: interval.turnId, exchangeSequence: interval.exchange.sequence, message };
  }

  ownsOtherTurn(turnId: string): boolean {
    const owner = this.pendingPromptTurn() ?? this.armedTurn();
    return owner !== undefined && owner !== turnId;
  }

  /** A workspace-only Stop has no observation authority. It must not replace
   * a newer opening or discard an interval until its queue slot is admitted. */
  deferUnmatchedStop(): { receipt: Cut; admit: () => void } {
    const latest = this.latest;
    const interval = this.interval;
    return {
      receipt: { gap: this.gap || interval !== undefined, exactGap: false, scopedGap: false, reviewablePair: false },
      admit: () => {
        if (this.latest === latest && this.interval === interval) this.cut("Stop", undefined);
      },
    };
  }

  /** Finalize before a later prompt can append to this intake. Only the revoked
   * interval's tail is unowned; prior retryable batches and committed exchanges stay. */
  discardRevokedStop(cut: Cut): void {
    const interval = cut.interval;
    const boundary = interval?.sealedBoundary;
    const intake = this.sealed;
    if (!interval || interval.state !== "sealed" || interval.window.activeExchange !== interval.exchange
      || !boundary || !intake || intake.id !== boundary.intakeId) return;
    this.changed(true);
    intake.staged.splice(boundary.start);
    intake.incomplete = boundary.incomplete;
    intake.overflow = boundary.overflow;
    intake.owed = boundary.owed;
    const notes = interval.window.evidence.toolObservabilityNotes;
    if (notes && boundary.provisionalNotes) {
      for (const note of boundary.provisionalNotes) {
        const index = notes.indexOf(note);
        if (index >= 0) notes.splice(index, 1);
      }
    }
    interval.state = "discarded";
    interval.retainedPayload = undefined;
    interval.sealedBoundary = undefined;
    this.gap = true;
  }

  abandonPrompt(cut: Cut): void {
    if (cut !== this.latest) return;
    this.changed(true);
    cut.opening?.tools.clear();
    this.latest = undefined;
  }

  canBindPrompt(cut: Cut): boolean {
    return cut === this.latest && cut.opening !== undefined && !this.earlyToolsOverflow;
  }

  matchesStop(cut: Cut, window: ReviewWindow): boolean {
    const interval = cut.interval;
    // A cancelled invocation may already have moved this exact exchange into
    // history. Its matching retry still owns the observation until replaced.
    return interval?.window === window && interval.state === "sealed"
      && (window.activeExchange !== undefined ? window.activeExchange === interval.exchange
        : window.exchanges.at(-1)?.sequence === interval.exchange.sequence);
  }

  /**
   * #754: whether this exact matched Stop saw a positive write finding it could
   * not review as a complete pair, or loss of unknown identity. Disclosure only;
   * a turn of reads or unclassified tools alone answers false.
   */
  hasUnreviewedRisk(cut: Cut, window: ReviewWindow): boolean {
    return this.matchesStop(cut, window) && (cut.unreviewedRisk === true || this.owed(cut, window).mutation);
  }

  /**
   * #316 under #754: whether this exact matched Stop observed a write that may
   * rearm review after a passing verdict (see {@linkcode Cut.passWrite}). The
   * shared run consults it only after that pass.
   */
  hasQualifyingPassWrite(cut: Cut, window: ReviewWindow): boolean {
    return this.matchesStop(cut, window) && (cut.passWrite === true || this.owed(cut, window).passWrite);
  }

  hasReviewablePair(cut: Cut, window: ReviewWindow): boolean {
    return this.retainsPayload(cut, window) && (cut.reviewablePair || this.owed(cut, window).pair);
  }

  /**
   * #1210: whether this exact matched Stop holds a recognized mutation call of its
   * own exchange (see {@linkcode Cut.mutationAttempt}). A scoped fact for the
   * shared run, which alone decides what it makes eligible.
   */
  hasMutationAttempt(cut: Cut, window: ReviewWindow): boolean {
    // A fresh prompt has a new tool map, but an interrupted turn or a deferred,
    // cancelled or reviewer-less Stop can leave the same exchange's calls pending.
    return this.retainsPayload(cut, window) && (cut.mutationAttempt === true || this.owed(cut, window).mutation);
  }

  /** #1211: whether this window's live exchange still holds a recognized mutation
   * call that no Stop has carried into a review. */
  holdsPendingMutation(window: ReviewWindow): boolean {
    return this.intakeFor(window, window.activeExchange)?.owed.mutation === true;
  }

  /** #1211: whether this window's live exchange holds activity from a review
   * response that was interrupted before its Stop. */
  holdsInterruptedResponse(window: ReviewWindow): boolean {
    return this.intakeFor(window, window.activeExchange)?.interruptedResponse === true;
  }

  /** Facts of this exact exchange's held intake, never an earlier exchange or a
   * revoked observation. */
  private owed(cut: Cut, window: ReviewWindow): PendingFacts {
    return this.intakeFor(window, cut.interval?.exchange)?.owed ?? NOTHING_OWED;
  }

  /** The matched Stop's fragments are still staged, or an invocation already retained them. */
  private retainsPayload(cut: Cut, window: ReviewWindow): boolean {
    if (!this.matchesStop(cut, window)) return false;
    const interval = cut.interval!;
    return interval.retainedPayload === true || (window.activeExchange === interval.exchange
      && (this.intakeFor(window, interval.exchange)?.staged.length ?? 0) > 0);
  }

  openPrompt(cut: Cut, window: ReviewWindow | undefined): void {
    if (cut !== this.latest) return;
    this.changed(true);
    if (cut.opening) cut.opening.pending = false;
    if (cut.turnId === undefined || !window?.baseline || !window.activeExchange?.baseline) return;
    if (this.interval?.staged.length) {
      this.gap = true;
      this.interval.staged.length = 0;
    }
    this.retainOnlyActiveIntake(window);
    // An overflow can hide an early ID for any new turn. Leave the review
    // armed, but do not open observation admission on an uncertain scope.
    this.interval = undefined;
    if (this.earlyToolsOverflow) {
      this.gap = true;
      return;
    }
    const tools = cut.opening?.tools ?? new Map<string, SeenTool>();
    for (const [key, early] of this.earlyTools) {
      if (early.turnId !== cut.turnId) continue;
      this.earlyTools.delete(key);
      if (!tools.has(early.toolId)) tools.set(early.toolId, { phases: 0 });
    }
    if (tools.size > 0) this.gap = true;
    for (const id of cut.retiredToolIds ?? []) tools.set(id, { phases: 0 });
    const interval = this.open(window, window.activeExchange, cut.turnId, tools, false);
    interval.exactGap = cut.opening?.exactGap ?? false;
    interval.scopedGap = cut.opening?.ambiguousGap ?? false;
    this.interval = interval;
  }

  openResponse(cut: Cut, window: ReviewWindow, exchange: ActiveReviewExchange): void {
    const previous = cut.interval;
    if (previous === undefined || previous !== this.interval || previous.window !== window || previous.state !== "sealed") return;
    // Even if another cut is already queued, this delivered block consumed
    // the old interval. That queued request cannot reopen its stale binding.
    this.changed(true);
    previous.state = "discarded";
    previous.staged.length = 0;
    this.retainOnlyActiveIntake(window);
    if (cut !== this.latest || !window.baseline || window.activeExchange !== exchange || !exchange.baseline
      || exchange.sequence <= previous.exchange.sequence) return;
    this.interval = this.open(window, exchange, previous.turnId, previous.tools, true);
    this.interval.scopedGap = previous.lateGap;
  }

  private open(window: ReviewWindow, exchange: ActiveReviewExchange, turnId: string, tools: Map<string, SeenTool>, response: boolean): Interval {
    return { window, exchange, turnId, tools, response, staged: [], state: "open", incomplete: false, overflow: false,
      exactGap: false, scopedGap: false, lateGap: false };
  }

  private intakeFor(window: ReviewWindow, exchange: ActiveReviewExchange | undefined): SealedIntake | undefined {
    return this.sealed?.window === window && this.sealed.exchange === exchange ? this.sealed : undefined;
  }

  private retainOnlyActiveIntake(window: ReviewWindow): void {
    if (!this.intakeFor(window, window.activeExchange)) this.sealed = undefined;
  }

  /** An explicit Tools-only reset discards payload and pending eligibility,
   * not the provider turn. Keep identity tombstones: a late result from before
   * the reset cannot resurrect that call or pair with a new observation. */
  resetEvidence(): void {
    this.changed(true);
    this.sealed = undefined;
    this.gap = false;
    const interval = this.interval;
    if (!interval) return;
    interval.staged.length = 0;
    for (const [id, tool] of interval.tools) interval.tools.set(id, { phases: tool.phases });
    interval.retainedPayload = undefined;
    interval.sealedBoundary = undefined;
    interval.incomplete = interval.overflow = interval.exactGap = interval.scopedGap = interval.lateGap = false;
  }

  close(endConversation = false): void {
    this.changed(true);
    this.sealed = undefined;
    if (this.interval) this.interval.staged.length = 0;
    this.interval = undefined;
    // A newer prompt already queued behind this closure can still arm the
    // next window; its receipt is not permission to collect for the old one.
    if (endConversation) {
      this.latest = undefined;
      this.earlyTools.clear();
      this.earlyToolsOverflow = false;
    }
    this.gap = false;
  }

  /**
   * #1217: this window's pending evidence as JSON data, sharing nothing with the
   * live state and changing none of it. While a prepared invocation holds the
   * sealed batch in the window's evidence there is no single home to save, so
   * that call throws; it is valid again once the invocation's release has run.
   */
  snapshot(window: ReviewWindow): unknown {
    if (this.promoting) throw new Error("Hosted review observations cannot be saved while a review holds them.");
    const savedExchange = (exchange: ActiveReviewExchange): SavedExchange =>
      ({ sequence: exchange.sequence, live: exchange === window.activeExchange });
    const interval = this.interval?.window === window ? this.interval : undefined;
    const sealed = this.sealed?.window === window ? this.sealed : undefined;
    const opening = this.latest?.opening;
    const boundary = interval?.state === "sealed" && interval.sealedBoundary !== undefined
      && interval.sealedBoundary.intakeId === sealed?.id ? interval.sealedBoundary : undefined;
    const saved: SavedObservations = {
      version: 1,
      // Another window's turn cannot be rebound here, and a prompt still arming
      // ends with its process: neither has a later boundary to carry its loss.
      gap: this.gap || interval !== this.interval
        || (opening?.pending === true && (opening.exactGap || opening.ambiguousGap)),
      earlyToolsOverflow: this.earlyToolsOverflow,
      earlyTools: [...this.earlyTools.values()],
      ...(interval === undefined ? {} : { interval: {
        exchange: savedExchange(interval.exchange), turnId: interval.turnId, state: interval.state,
        response: interval.response,
        tools: [...interval.tools].map(([id, tool]) => ({ id, ...tool })), staged: interval.staged,
        incomplete: interval.incomplete, overflow: interval.overflow,
        exactGap: interval.exactGap, scopedGap: interval.scopedGap, lateGap: interval.lateGap,
        ...(interval.retainedPayload ? { retainedPayload: true as const } : {}),
        ...(boundary === undefined ? {} : { boundary: {
          start: boundary.start, incomplete: boundary.incomplete, overflow: boundary.overflow, owed: boundary.owed,
          ...(boundary.provisionalNotes === undefined ? {} : { provisionalNotes: boundary.provisionalNotes }),
        } }),
      } }),
      ...(sealed === undefined ? {} : { sealed: {
        exchange: savedExchange(sealed.exchange), staged: sealed.staged, incomplete: sealed.incomplete,
        overflow: sealed.overflow, interrupted: sealed.interrupted, owed: sealed.owed,
        ...(sealed.interruptedResponse ? { interruptedResponse: true as const } : {}),
      } }),
      ...(opening === undefined || this.latest?.turnId === undefined ? {} : { opening: {
        turnId: this.latest.turnId, exactGap: opening.exactGap, ambiguousGap: opening.ambiguousGap,
        ...(opening.tools === interval?.tools ? {} : { toolIds: [...opening.tools.keys()] }),
      } }),
    };
    return structuredClone(saved);
  }

  /**
   * #1217: replace this conversation's pending evidence with a saved one, bound
   * to the restored window and its exchange. The caller has already proved the
   * same conversation and workspace. Everything is validated first, so data that
   * is malformed, over an identity limit, or saved for another exchange throws and leaves
   * the current state untouched. Nothing is completed or paired here: an open
   * turn stays open until its own Stop or the next boundary.
   */
  restore(window: ReviewWindow, value: unknown): void {
    const saved = savedRecord(value);
    savedCheck(saved.version === 1);
    const gap = savedBoolean(saved.gap);
    const earlyToolsOverflow = savedBoolean(saved.earlyToolsOverflow);
    const early = savedList(saved.earlyTools, (item) => {
      const { turnId, toolId } = savedRecord(item);
      return { turnId: savedId(turnId), toolId: savedToolKey(toolId) };
    }, MAX_UNCLAIMED_TOOL_IDS);
    const earlyTools = new Map(early.map((entry) => [JSON.stringify([entry.turnId, entry.toolId]), entry]));
    savedCheck(earlyTools.size === early.length);

    const active = window.activeExchange;
    const ended = new Map<number, ActiveReviewExchange>();
    const exchangeOf = (item: unknown): ActiveReviewExchange => {
      const exchange = savedRecord(item);
      const sequence = savedInteger(exchange.sequence, 1, window.nextExchangeSequence - 1);
      savedCheck(savedBoolean(exchange.live) === (sequence === active?.sequence));
      if (sequence === active?.sequence) return active;
      // Already ended: only its number and its difference from the live exchange still matter.
      const stub = ended.get(sequence) ?? { sequence, startedAt: window.startedAt, evidenceEventStart: 0,
        assistantSummaryStart: 0, requestHistoryStart: 0 };
      ended.set(sequence, stub);
      return stub;
    };

    let sealed: SealedIntake | undefined;
    if (saved.sealed !== undefined) {
      const from = savedRecord(saved.sealed);
      sealed = {
        id: Symbol(), window, exchange: exchangeOf(from.exchange),
        staged: savedList(from.staged, savedFragment),
        incomplete: savedBoolean(from.incomplete), overflow: savedBoolean(from.overflow),
        interrupted: savedBoolean(from.interrupted), ...savedMark(from, "interruptedResponse"), owed: savedFacts(from.owed),
      };
      savedCheck(!sealed.interruptedResponse || sealed.interrupted);
    }

    let interval: Interval | undefined;
    if (saved.interval !== undefined) {
      const from = savedRecord(saved.interval);
      const { state } = from;
      savedCheck(state === "open" || state === "sealed" || state === "discarded");
      // Older saved evidence names its retired retention mode. Nothing depends on it.
      savedCheck(from.rollingPayload === undefined || typeof from.rollingPayload === "boolean");
      const exchange = exchangeOf(from.exchange);
      interval = {
        window, exchange, turnId: savedId(from.turnId), state, tools: savedTools(from.tools, exchange.sequence),
        response: savedBoolean(from.response), staged: savedList(from.staged, savedFragment),
        incomplete: savedBoolean(from.incomplete), overflow: savedBoolean(from.overflow),
        exactGap: savedBoolean(from.exactGap), scopedGap: savedBoolean(from.scopedGap), lateGap: savedBoolean(from.lateGap),
        ...savedMark(from, "retainedPayload"),
      };
      // Only an open turn still stages; its cut moved everything to the sealed batch.
      savedCheck(state === "open" || interval.staged.length === 0);
      if (from.boundary !== undefined) {
        savedCheck(state === "sealed" && sealed !== undefined && sealed.exchange === exchange);
        const boundary = savedRecord(from.boundary);
        interval.sealedBoundary = {
          intakeId: sealed.id, start: savedInteger(boundary.start, 0, sealed.staged.length),
          incomplete: savedBoolean(boundary.incomplete), overflow: savedBoolean(boundary.overflow), owed: savedFacts(boundary.owed),
          ...(boundary.provisionalNotes === undefined ? {} : {
            provisionalNotes: savedList(boundary.provisionalNotes, (note) => {
              savedCheck(isBoundedEvidenceText(note, 1000));
              return note;
            }, MAX_OBSERVABILITY_NOTES),
          }),
        };
      }
    }

    let latest: Cut | undefined;
    if (saved.opening !== undefined) {
      const from = savedRecord(saved.opening);
      const turnId = savedId(from.turnId);
      let tools: Map<string, SeenTool>;
      if (from.toolIds === undefined) {
        savedCheck(interval !== undefined && interval.turnId === turnId);
        tools = interval.tools;
      } else {
        const ids = savedList(from.toolIds, savedToolKey);
        tools = new Map(ids.map((id) => [id, { phases: 0 }]));
        savedCheck(tools.size === ids.length);
      }
      // The request that was arming this prompt ended with its process. Keep its
      // fence, but never a pending claim that nothing is left to settle.
      latest = { turnId, gap, exactGap: false, scopedGap: false, reviewablePair: false,
        opening: { tools, pending: false, exactGap: savedBoolean(from.exactGap), ambiguousGap: savedBoolean(from.ambiguousGap) } };
    }

    this.gap = gap;
    this.earlyToolsOverflow = earlyToolsOverflow;
    this.earlyTools.clear();
    for (const [key, entry] of earlyTools) this.earlyTools.set(key, entry);
    this.sealed = sealed;
    this.interval = interval;
    this.latest = latest;
    this.promoting = false;
    this.revision = 0;
    this.fullRequiredRevision = undefined;
  }

  noteGap(window: ReviewWindow | undefined, turnId: string | undefined): NativeReviewObservationDelta | undefined {
    this.changed();
    const interval = this.interval;
    const cut = this.latest;
    const opening = cut?.opening;
    if (opening !== undefined && opening.tools !== interval?.tools) {
      if (turnId === undefined) {
        opening.ambiguousGap = true;
        return { kind: "opening", turnId: cut!.turnId!, ambiguousGap: true };
      }
      if (turnId === cut?.turnId) {
        opening.exactGap = true;
        return { kind: "opening", turnId: cut!.turnId!, exactGap: true };
      }
      return undefined;
    }
    if (interval === undefined || interval.window !== window || !window.baseline
      || (turnId !== undefined && turnId !== interval.turnId)) return undefined;
    if (interval.state === "open" && window.activeExchange === interval.exchange && interval.exchange.baseline) {
      const delta: IntervalDelta = { kind: "interval", turnId: interval.turnId, exchangeSequence: interval.exchange.sequence };
      if (turnId === undefined) {
        interval.scopedGap = true;
        return { ...delta, scopedGap: true };
      }
      interval.exactGap = true;
      return { ...delta, exactGap: true };
    }
    if (interval.state === "sealed" && turnId !== undefined) {
      // Do not change the sealed intake or the cut that owns it. Only a later
      // matching Stop or a committed same-turn response can carry this loss.
      interval.lateGap = true;
      return { kind: "interval", turnId: interval.turnId, exchangeSequence: interval.exchange.sequence, lateGap: true };
    }
    return undefined;
  }

  note(window: ReviewWindow | undefined, observation: NativeReviewToolObservation, unclaimedTurn: boolean): NativeReviewObservationDelta | undefined {
    this.changed();
    const interval = this.interval;
    const child = observation.childAgentId;
    if (!isNativeObservationId(observation.turnId) || !isNativeObservationId(observation.toolId)
      || (child !== undefined && !validChildId(child))) {
      this.gap = true;
      return { kind: "gap" };
    }
    const toolId = child === undefined ? observation.toolId : `${child}\0${observation.toolId}`;
    const opening = this.latest?.opening?.tools;
    if (opening !== undefined && opening !== interval?.tools && observation.turnId === this.latest?.turnId) {
      opening.set(toolId, { phases: 0 });
      this.gap = true;
      return { kind: "opening", turnId: observation.turnId, toolId };
    }
    // The live baselined window owns ID-only replay protection even after
    // the core completes an exchange and before the verdict commits.
    if (unclaimedTurn && window?.baseline) {
      const { turnId } = observation;
      const key = JSON.stringify([turnId, toolId]);
      let added = false;
      if (!this.earlyToolsOverflow && !this.earlyTools.has(key)) {
        if (this.earlyTools.size >= MAX_UNCLAIMED_TOOL_IDS) this.earlyToolsOverflow = true;
        else {
          this.earlyTools.set(key, { turnId, toolId });
          added = true;
        }
      }
      this.gap = true;
      return { kind: "early", turnId, ...(added ? { toolId } : {}),
        ...(this.earlyToolsOverflow ? { overflow: true as const } : {}) };
    }
    if (interval === undefined || interval.window !== window || !window.baseline) return undefined;
    if (observation.turnId !== interval.turnId) {
      this.gap = true;
      return { kind: "gap" };
    }
    const seen = interval.tools.get(toolId);
    if (interval.state !== "open" || window.activeExchange !== interval.exchange || !interval.exchange.baseline) {
      // In-flight settlements are immutable. Tombstone a first-seen ID in this
      // gap, but carry its coverage loss only to a subsequent held boundary.
      const tombstone = seen === undefined;
      if (tombstone) interval.tools.set(toolId, { phases: 0 });
      const gap = seen === undefined || (observation.call !== undefined && !(seen.phases & CALL))
        || (observation.result !== undefined && !(seen.phases & RESULT));
      if (gap) this.gap = true;
      if (!tombstone && !gap) return undefined;
      return { kind: "interval", turnId: interval.turnId, exchangeSequence: interval.exchange.sequence,
        ...(tombstone ? { toolId, tombstone: true as const } : {}), ...(gap ? { globalGap: true as const } : {}) };
    }
    // An earlier exchange owns this identity, whichever edge arrives now.
    if (seen !== undefined && seen.exchangeSequence !== interval.exchange.sequence) {
      const incomplete = (observation.call !== undefined && !(seen.phases & CALL))
        || (observation.result !== undefined && !(seen.phases & RESULT));
      if (incomplete) interval.incomplete = true;
      return incomplete ? { kind: "interval", turnId: interval.turnId, exchangeSequence: interval.exchange.sequence,
        incomplete: true } : undefined;
    }
    // Within a same-turn response, an unpaired result may be the tail of the
    // prior exchange. Even a later call with that ID may just be out of order.
    if (interval.response && seen === undefined && observation.call === undefined) {
      interval.tools.set(toolId, { phases: 0 });
      interval.incomplete = true;
      return { kind: "interval", turnId: interval.turnId, exchangeSequence: interval.exchange.sequence,
        toolId, tombstone: true, incomplete: true };
    }
    const delta: MutableIntervalDelta = { kind: "interval", turnId: interval.turnId,
      exchangeSequence: interval.exchange.sequence, toolId, ...(seen === undefined ? { createTool: true as const } : {}) };
    const tool = seen ?? { exchangeSequence: interval.exchange.sequence, phases: 0 };
    interval.tools.set(toolId, tool);
    if (observation.incomplete) {
      tool.disqualified = true;
      delta.disqualified = true;
    }
    if (observation.incomplete || (observation.call === undefined && observation.result === undefined)) {
      interval.incomplete = true;
      delta.incomplete = true;
    }
    const pending = this.intakeFor(window, interval.exchange);
    const append = (fragment: ObservationFragment | undefined, phase: Fragment["phase"], bit: number): Fragment | undefined => {
      if (fragment === undefined || (tool.phases & bit)) return undefined;
      // Scope the performer separately for pairing, but classify a proven
      // native child's work in the same review as the parent’s own calls.
      const copy = copyFragment({ ...fragment, childAgentId: child }, phase);
      if (copy === undefined) {
        tool.disqualified = true;
        interval.incomplete = true;
        delta.disqualified = true;
        delta.incomplete = true;
        return undefined;
      }
      // Do not admit a result in a response if its purported start was invalid.
      if (interval.response && bit === RESULT && !(tool.phases & CALL)) {
        interval.incomplete = true;
        delta.incomplete = true;
        return undefined;
      }
      // #1211: a bare result under an earlier turn's call identity must not complete that call.
      if (bit === RESULT && !(tool.phases & CALL) && pending?.staged.some((event) => event.phase === "tool_call"
        && event.childAgentId === copy.childAgentId && event.toolName === copy.toolName && event.observationId === copy.observationId)) {
        interval.incomplete = true;
        delta.incomplete = true;
        return undefined;
      }
      tool.phases |= bit;
      if (bit === CALL) delta.call = copy;
      else delta.result = copy;
      if (isReviewableToolObservation(copy)) {
        tool.reviewable = true;
        delta.reviewable = true;
        if (bit === CALL) {
          tool.mutationCall = true;
          delta.mutationCall = true;
        }
      }
      // Lexical classification of an already admitted spelling; nothing is read.
      if (this.cwd !== undefined && hasObservedOutsideCandidate({ ...copy, sequence: 0 }, this.cwd)) {
        tool.outside = true;
        delta.outside = true;
      }
      interval.staged.push(copy);
      return copy;
    };
    const call = append(observation.call, "tool_call", CALL);
    const result = append(observation.result, "tool_result", RESULT);
    // Only one complete observation carrying both admitted edges can prove a
    // no-op; a partial, lost, or separately delivered edge stays indeterminate.
    if (call !== undefined && result !== undefined && observation.incomplete !== true && provesNoEffect(call, result)) {
      tool.unchanged = true;
      delta.unchanged = true;
    }
    return delta;
  }

  /** Bind the sealed intake to this invocation, never to a different exchange. */
  prepare(cut: Cut, window: ReviewWindow, promote: boolean): () => void {
    this.changed(true);
    this.retainOnlyActiveIntake(window);
    const sealed = this.sealed;
    const boundCut = cut.interval?.window === window && cut.interval.state === "sealed";
    const matched = sealed !== undefined && boundCut && cut.interval.exchange === sealed.exchange;
    const note = (description: string): void => recordToolEventObservability(window.evidence, "Native review", { mode: "structured", description });
    const gapDescription = "Observations crossed an unmatched or closed boundary and were omitted; their scope or order could not be established.";
    const incompleteDescription = "Some observations were incomplete, lacked a matching call or result, or could not be paired in this exchange.";
    if (cut.gap) note(gapDescription);
    if (matched && sealed.interrupted) {
      note("A turn ended without a matching Stop. Its admitted observations are retained; a call without a result has an unknown outcome and is not paired with a later turn's results.");
    }
    const start = window.evidence.events.length;
    const firstSequence = window.evidence.nextSequence;
    const firstToolObservationRevision = window.evidence.toolObservationRevision;
    // A quiet confirmation has no tool activity to promote, but an incoming
    // report still belongs in its exchange index. Keep the original batch
    // intact for rollback if only the correspondence is published.
    const selected = !matched ? [] : promote ? sealed.staged : sealed.staged.filter(event => event.phase === "peer_message");
    const promoted = selected.length;
    if (sealed?.staged.length) {
      if (promoted < sealed.staged.length) {
        note("Some observations were withheld because their exchange or independent review eligibility could not be established for this Stop.");
      }
      if (promoted > 0) {
        for (const event of selected) {
          window.evidence.events.push({ ...event, sequence: window.evidence.nextSequence++, exchangeSequence: sealed.exchange.sequence });
          if (event.candidatePaths.length > 0) {
            // Display provenance only; do not create candidates or count activity.
            window.evidence.toolObservationRevision = (window.evidence.toolObservationRevision ?? 0) + 1;
          }
        }
        if (promote && boundCut) cut.interval.retainedPayload = true;
        if (promote) sealed.staged.length = 0;
        this.promoting = true;
      }
    }
    if (window.evidence.events.length === start) {
      note("No matching structured tool observations were retained for at least one interval; this does not establish that no tools ran.");
    }
    const boundary = matched ? cut.interval.sealedBoundary : undefined;
    const noteIntakeFlag = (description: string, previous: boolean | undefined): void => {
      const index = window.evidence.toolObservabilityNotes?.length ?? 0;
      note(description);
      const added = window.evidence.toolObservabilityNotes?.[index];
      if (boundary && previous === false && added !== undefined) (boundary.provisionalNotes ??= []).push(added);
    };
    if (matched && sealed.incomplete) noteIntakeFlag(incompleteDescription, boundary?.incomplete);
    if (matched && sealed.overflow) noteIntakeFlag("The native tool-observation limit was reached; additional observations were omitted.", boundary?.overflow);
    // A retry of this held scope can disclose loss even if the core already
    // consumed the fragment batch. Deduplicate against the durable notes first.
    const scopedNoteStart = window.evidence.toolObservabilityNotes?.length ?? 0;
    if (boundCut && cut.scopedGap) note(gapDescription);
    if (boundCut && cut.exactGap) note(incompleteDescription);
    const notes = window.evidence.toolObservabilityNotes;
    const scopedNoteCount = (notes?.length ?? 0) - scopedNoteStart;
    return () => {
      this.changed(true);
      if (promoted > 0) this.promoting = false;
      // Only the invocation's immutable copy keeps these scope-specific notes.
      if (scopedNoteCount > 0) notes?.splice(scopedNoteStart, scopedNoteCount);
      if (!sealed) return;
      if (window.activeExchange !== sealed.exchange) {
        // The core completed the exchange: the promoted evidence has a single
        // canonical home, and unpromoted data must not follow the next exchange.
        if (this.sealed === sealed) this.sealed = undefined;
      } else if (promoted > 0) {
        // Restore the uncommitted cutoff for ordinary retries. Finalization
        // removes only the revoked interval if provider ownership was lost.
        const removed = window.evidence.events.splice(start, promoted);
        if (promote && this.sealed === sealed) {
          for (const { sequence: _sequence, exchangeSequence: _exchange, ...event } of removed) sealed.staged.push(event);
        }
        window.evidence.nextSequence = firstSequence;
        window.evidence.toolObservationRevision = firstToolObservationRevision;
        if (boundCut) cut.interval.retainedPayload = undefined;
      }
    };
  }
}
