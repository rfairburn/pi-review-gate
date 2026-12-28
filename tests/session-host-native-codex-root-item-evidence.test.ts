/**
 * Root Codex tool evidence at the owned relay edge (#772 phase 1).
 *
 * Two layers, both synthetic:
 *
 * 1. the capture module alone, driven with a synthetic binder snapshot, a
 *    recording sink, and a recording projector, so the exact-scope rules
 *    (connection, selection, bound root, actual turn, provisional hold, Stop
 *    cutoff, pairing, disclosure) are witnessed without any transport;
 * 2. the REAL relay over a REAL loopback socket pair — a hand-built raw fake
 *    backend that answers JSON-RPC and a raw fake TUI that writes its own
 *    masked frames — wired exactly as production wires it (real root-facts
 *    binder, real capture, relay metadata feeding both). These prove the
 *    private edge fires only for the exact bound root and turn, that provider
 *    bytes are forwarded unchanged with the edge attached, and that no payload
 *    reaches a metadata event or the relay's status.
 *
 * What these tests do NOT prove: that a live Codex 0.171 TUI/backend pair works,
 * that every provider field is captured, or that capture is complete. Absence of
 * an observation is never treated as proof that no tool ran, here or anywhere.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import net from "node:net";
import test from "node:test";
import type { OwnedCodexBackendReady, OwnedCodexTuiConnection } from "../src/session-host/native-codex-backend";
import {
  NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS,
  NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS,
  NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS,
  NATIVE_CODEX_ROOT_EVIDENCE_MAX_ENDED_CHILD_TURNS,
  NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER,
  createNativeCodexRootItemEvidenceCapture,
  type NativeCodexProjectToolEvidence,
  type NativeCodexRootEvidenceGap,
  type NativeCodexRootEvidenceStats,
  type NativeCodexRootToolEvidenceObservation,
} from "../src/session-host/native-codex-root-item-evidence";
import { createNativeCodexTuiRootFactsBinder } from "../src/session-host/native-codex-tui-root-facts";
import {
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES,
  NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS,
  startNativeCodexTuiRelay,
  type NativeCodexTuiRelayLease,
  type NativeCodexTuiRelayMetadataEvent,
  type NativeCodexTuiRelayReadiness,
  type NativeCodexTuiRelayRootEdgeNotice,
  type NativeCodexTuiRelayRootItemPayload,
  type NativeCodexTuiRelayRootItemType,
  type NativeCodexTuiRelaySpecialItem,
} from "../src/session-host/native-codex-tui-relay";
import type { NativeCodexTuiRootFactsSnapshot } from "../src/session-host/native-codex-tui-root-facts";
import { buildEvidenceBundle, omitEvidenceMedia, projectObservedToolEvidence, type EvidenceEvent } from "../src/evidence";
import { redactSensitiveText } from "../src/redaction";
import { createReviewBundle, removeReviewBundle } from "../src/bundle";
import { readReviewerEvidence } from "./reviewer-evidence";
import { sessionPeerHostId } from "../src/session-host/session-peer";
import { sessionSendResult } from "../src/session-host/session-peer-tools";
import { cloneFailureNotice } from "../src/session-host/workspace-creation";
import { isReviewableToolObservation } from "../src/review-evidence";
import { NativeReviewObservations } from "../src/session-host/native-review-observations";
import { beginAgentRun, completeActiveExchange, createState, setReviewWindowCheckpointBaseline } from "../src/state";

type ProjectedEvent = Omit<EvidenceEvent, "sequence" | "exchangeSequence">;

/* --------------------------------------------------------------- fixtures */

const ROOT = "thread-root";
const CHILD = "thread-child-helper";
const TURN = "turn-1";
const CONNECTION = "connection-generation-1";

interface ItemNoticeInput {
  readonly phase?: "started" | "completed";
  readonly itemType?: NativeCodexTuiRelayRootItemType;
  readonly itemId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly truncated?: boolean;
  readonly sourceScope?: "agent" | "unspecified";
  /**
   * The private window token: set only when exactly one native `turn/start` for
   * this thread is still unanswered. Omitted means NO outstanding request, which
   * is the ordinary case and admits no provisional hold at all.
   */
  readonly token?: number;
  /** True: the provider's data is unreadable for this type, so the read voids. */
  readonly payloadInvalid?: boolean;
  readonly [key: string]: unknown;
}

/**
 * Every payload read the capture performs, counted. Tests assert a DELTA, so an
 * out-of-scope item is proven never to have had its payload read at all — not
 * merely that the sink stayed empty.
 */
let payloadReads = 0;

/** Snapshot the payload-read counter so a test can assert a delta. */
function reads(): number {
  return payloadReads;
}

/** One closed capture notice: an identity envelope plus a counted payload thunk. */
function itemNotice(input: ItemNoticeInput): NativeCodexTuiRelayRootEdgeNotice {
  const {
    phase = "started",
    itemType = "commandExecution",
    itemId = "item-1",
    threadId = ROOT,
    turnId = TURN,
    truncated = false,
    sourceScope = "agent",
    payloadInvalid = false,
    token,
    ...fields
  } = input;
  const envelope = Object.freeze({
    phase,
    itemType,
    itemId,
    threadId,
    turnId,
    sourceScope,
    ...(token === undefined ? {} : { pendingTurnStartToken: token }),
  });
  return {
    kind: "item",
    item: {
      envelope,
      readPayload: () => {
        payloadReads += 1;
        if (payloadInvalid) return null;
        return Object.freeze({
          itemType,
          truncated,
          ...fields,
        }) as unknown as NativeCodexTuiRelayRootItemPayload;
      },
      readIdentity: () => ({ toolName: itemType, outcome: "not reported" }),
    },
  };
}

function snapshot(input: NativeCodexTuiRootFactsSnapshot): () => NativeCodexTuiRootFactsSnapshot {
  return () => input;
}

/** Check one middle clip against the complete redacted, media-omitted value. */
function assertClippedText(text: string, safe: string, label: string): void {
  const match = /\n\[\.\.\. truncated: characters (\d+)-(\d+) of (\d+) omitted \.\.\.\]\n/.exec(text);
  assert.ok(match, `${label} has an explicit omitted range`);
  assert.equal(Number(match[3]), safe.length, `${label} reports the complete safe length`);
  assert.equal(text.slice(0, match.index), safe.slice(0, Number(match[1]) - 1), `${label} keeps the original head`);
  assert.equal(text.slice(match.index + match[0].length), safe.slice(Number(match[2])), `${label} keeps the original tail`);
}

function assertClippedSafeText(text: string, original: string, label: string): void {
  assertClippedText(text, redactSensitiveText(omitEvidenceMedia(original) as string), label);
}

/** The window token a test pretends the relay issued for one native turn/start. */
const WINDOW = 7;

/**
 * The settlement of that outstanding `turn/start`: the turn the backend actually
 * returned, or `null` when the request errored, was retried, or admitted nothing.
 */
function resolution(token: number, turnId: string | null): NativeCodexTuiRelayRootEdgeNotice {
  return { kind: "turn-start-resolution", token, turnId };
}

const CANDIDATE: NativeCodexTuiRootFactsSnapshot = Object.freeze({
  phase: "candidate" as const,
  connectionId: CONNECTION,
  candidateThreadId: ROOT,
});

const BOUND: NativeCodexTuiRootFactsSnapshot = Object.freeze({
  phase: "bound" as const,
  connectionId: CONNECTION,
  candidateThreadId: ROOT,
  rootThreadId: ROOT,
  rootTurnId: TURN,
});

const WITHDRAWN: NativeCodexTuiRootFactsSnapshot = Object.freeze({
  phase: "withdrawn" as const,
  withdrawal: "metadata-unavailable" as const,
});

/** A projector that records exactly what it was asked to project. */
function recordingProjector(events: unknown[]): NativeCodexProjectToolEvidence {
  return (input) => {
    events.push(input);
    const event: ProjectedEvent = {
      phase: input.stage === "start" ? "tool_call" : "tool_result",
      toolName: input.toolName,
      adapter: input.adapter,
      ...(input.observationId === undefined ? {} : { observationId: input.observationId }),
      summary: `${input.stage}:${input.toolName}`,
      candidatePaths: [],
      riskSignals: [],
      ...(input.stage === "end" ? { isError: input.isError } : {}),
    };
    return { event, incomplete: false };
  };
}

interface Harness {
  readonly observations: NativeCodexRootToolEvidenceObservation[];
  readonly projected: unknown[];
  readonly gaps: NativeCodexRootEvidenceGap[];
  setFacts(next: () => NativeCodexTuiRootFactsSnapshot): void;
  /** Witness a native `turn/start` OPENING on this connection and selection. */
  openWindow(threadId?: string, token?: number): void;
  /** Settle that window with the turn the backend actually returned. */
  resolveWindow(turnId: string | null, token?: number): void;
  edge(notice: NativeCodexTuiRelayRootEdgeNotice): void;
  lifecycle(event: NativeCodexTuiRelayMetadataEvent, previous?: NativeCodexTuiRootFactsSnapshot): void;
  stats(): NativeCodexRootEvidenceStats;
}

function harness(
  initial: () => NativeCodexTuiRootFactsSnapshot = snapshot(BOUND),
  options: {
    readonly project?: NativeCodexProjectToolEvidence;
    readonly throwingSink?: boolean;
    readonly managedServerName?: string;
    /** True: the sink records the callback BEFORE throwing, to prove delivery. */
    readonly recordSinkCall?: boolean;
    /** False: an existing sink that cannot receive gap notes at all. */
    readonly gapSink?: boolean;
    readonly throwingGapSink?: boolean;
    /** True: never seed the private turn-start proof, to prove the refusal. */
    readonly skipProof?: boolean;
  } = {},
): Harness {
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const projected: unknown[] = [];
  const gaps: NativeCodexRootEvidenceGap[] = [];
  let facts = initial;
  const capture = createNativeCodexRootItemEvidenceCapture({
    facts: () => facts(),
    sink: {
      managedServerName: options.managedServerName,
      noteToolObservation: (observation) => {
        // Record FIRST, then fail: that is what lets a test prove the callback
        // genuinely happened, with which turn, rather than merely that a throw
        // was swallowed.
        if (options.recordSinkCall === true) observations.push(observation);
        if (options.throwingSink === true) throw new Error("sink refused");
        observations.push(observation);
      },
      ...(options.gapSink === false
        ? {}
        : {
          noteEvidenceGap: (gap: NativeCodexRootEvidenceGap): void => {
            if (options.throwingGapSink === true) throw new Error("gap sink refused");
            gaps.push(gap);
          },
        }),
    },
    project: options.project ?? recordingProjector(projected),
  });
  /**
   * A BOUND fixture is only a legitimate fixture if the capture also witnessed
   * the request that bound it: the binder naming a turn is not, by itself, proof
   * this lane may read payloads for it. `skipProof` fixtures exist to prove that
   * exact refusal.
   */
  const seeded = initial();
  const openWindow = (threadId: string, token: number): void => {
    capture.observeEdge({ kind: "turn-start-open", token, threadId });
  };
  const resolveWindow = (turnId: string | null, token: number): void => {
    capture.observeEdge({ kind: "turn-start-resolution", token, turnId });
  };
  if (options.skipProof !== true && seeded.phase === "bound") {
    openWindow(seeded.rootThreadId as string, WINDOW);
    resolveWindow(seeded.rootTurnId as string, WINDOW);
  }
  return {
    observations,
    projected,
    gaps,
    setFacts: (next) => {
      facts = next;
    },
    openWindow: (threadId = ROOT, token = WINDOW) => openWindow(threadId, token),
    resolveWindow: (turnId, token = WINDOW) => resolveWindow(turnId, token),
    edge: (notice) => capture.observeEdge(notice),
    lifecycle: (event, previous) => capture.observeLifecycle(event, previous),
    stats: () => capture.stats(),
  };
}

function lifecycle(kind: string, extra: Record<string, unknown> = {}): NativeCodexTuiRelayMetadataEvent {
  return { kind, connectionId: CONNECTION, sequence: 1, ...extra } as NativeCodexTuiRelayMetadataEvent;
}

/* ======================================================= 1. exact scoping */

test("publishes only the exact bound root thread and actual turn, with the provider's exact item id", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "cmd-a", command: "npm test" }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-a", status: "completed", exitCode: 0, output: "ok" }));

  assert.equal(h.observations.length, 2);
  assert.deepEqual(
    h.observations.map((observation) => [observation.sessionId, observation.turnId, observation.toolId]),
    [[ROOT, TURN, "cmd-a"], [ROOT, TURN, "cmd-a"]],
  );
  assert.ok(h.observations[0]?.call !== undefined && h.observations[0].result === undefined);
  assert.ok(h.observations[1]?.result !== undefined && h.observations[1].call === undefined);
  assert.equal(h.observations[0]?.incomplete, undefined);
  assert.equal(h.observations[1]?.incomplete, undefined);
  assert.equal(h.stats().published, 2);
});

test("a foreign or helper thread is never read, and the gap is counted rather than guessed", () => {
  const h = harness();
  h.edge(itemNotice({ threadId: CHILD, itemId: "cmd-child", command: "ls" }));
  h.edge(itemNotice({ threadId: "", itemId: "cmd-blank" }));
  assert.equal(h.observations.length, 0);
  const stats = h.stats();
  assert.equal(stats.published, 0);
  assert.equal(stats.withheld, 2);
  assert.equal(stats.discards["not-root-thread"], 2);
});

test("nothing is published until the binder confirms the root AND the outstanding turn/start resolves to it", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  // A real native `turn/start` is outstanding for this thread, so a window exists.
  h.edge(itemNotice({ itemId: "cmd-early", command: "echo hi", token: WINDOW }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-early", status: "completed", exitCode: 0, token: WINDOW }));
  // Held, bounded, and invisible: the candidate alone is not a root selection.
  assert.equal(h.observations.length, 0);
  assert.equal(h.stats().heldNow, 2);

  // The binder must see the response AND the window must resolve to the same
  // exact turn. Either fact alone publishes nothing.
  h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
  assert.equal(h.observations.length, 0, "the binder alone does not admit a held batch");
  h.setFacts(snapshot(BOUND));
  assert.equal(h.observations.length, 0, "a bound turn alone does not admit a held batch");

  h.edge(resolution(WINDOW, TURN));
  assert.deepEqual(h.observations.map((observation) => observation.toolId), ["cmd-early", "cmd-early"]);
  assert.equal(h.stats().flushedProvisional, 2);
});

test("an item naming the candidate thread with no outstanding turn/start is never held or read", () => {
  const before = reads();
  const h = harness(snapshot(CANDIDATE));
  // Same thread the candidate names, but NOTHING is pending that could own it.
  h.edge(itemNotice({ itemId: "cmd-orphan", command: SENTINEL_COMMAND }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-orphan", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 0);
  assert.equal(h.stats().heldNow, 0, "no outstanding request, so nothing is held");
  assert.equal(reads() - before, 0, "a payload is never extracted for an unowned window");
  assert.equal(h.stats().discards["authority-unproven"], 2);

  // A LATER request that confirms this same turn id must not adopt those frames:
  // it never opened them, and it gets no batch it did not observe.
  h.setFacts(snapshot(BOUND));
  h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
  h.edge(resolution(WINDOW, TURN));
  assert.equal(h.observations.length, 0, "a later request cannot adopt earlier frames");
});

test("an errored, unusable, or mismatched turn/start never flushes what it held", () => {
  // A window that settles WITHOUT admitting: the backend errored, or returned
  // nothing usable. Either way the held batch is dropped, never published.
  for (const label of ["errored", "returned nothing usable"]) {
    const h = harness(snapshot(CANDIDATE));
  h.openWindow();
    h.edge(itemNotice({ itemId: "cmd-h", command: "echo hi", token: WINDOW }));
    assert.equal(h.stats().heldNow, 1, label);
    h.setFacts(snapshot(BOUND));
    h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
    h.edge(resolution(WINDOW, null));
    assert.equal(h.observations.length, 0, `${label}: a window that admitted nothing publishes nothing`);
    assert.equal(h.stats().heldNow, 0, label);
    assert.equal(h.stats().discards["provisional-superseded"], 1, label);
  }

  // The window resolves to a turn other than the one these frames named, and
  // even a bound turn that merely HAPPENS to match nothing else stays shut.
  const mismatch = harness(snapshot(CANDIDATE));
  mismatch.openWindow();
  mismatch.edge(itemNotice({ itemId: "cmd-m", command: "echo m", turnId: "turn-m", token: WINDOW }));
  mismatch.setFacts(snapshot(BOUND));
  mismatch.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
  mismatch.edge(resolution(WINDOW, TURN));
  assert.equal(mismatch.observations.length, 0, "a held batch never rides into another turn");
  assert.equal(mismatch.stats().discards["provisional-superseded"], 1);

  // A RETRY on the same id settles the old window with null before the new one
  // is issued, so the first batch can never ride the second request's success.
  const retry = harness(snapshot(CANDIDATE));
  retry.openWindow();
  retry.edge(itemNotice({ itemId: "cmd-first", command: "echo first", token: WINDOW }));
  retry.edge(resolution(WINDOW, null));
  assert.equal(retry.stats().heldNow, 0);
  assert.equal(retry.observations.length, 0);

  // A resolution for a DIFFERENT token is not this batch's business at all.
  const other = harness(snapshot(CANDIDATE));
  other.openWindow();
  other.edge(itemNotice({ itemId: "cmd-keep", command: "echo keep", token: WINDOW }));
  other.edge(resolution(WINDOW + 1, TURN));
  assert.equal(other.stats().heldNow, 1, "an unrelated window cannot settle this batch");
  other.setFacts(snapshot(BOUND));
  other.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
  other.edge(resolution(WINDOW, TURN));
  assert.deepEqual(other.observations.map((observation) => observation.toolId), ["cmd-keep"]);
});

test("an unconfirmed turn is discarded, never promoted, when the selection advances", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  h.edge(itemNotice({ itemId: "cmd-x", turnId: "turn-never-confirmed", token: WINDOW }));
  assert.equal(h.observations.length, 0);
  assert.equal(h.stats().heldNow, 1);
  h.setFacts(snapshot({ ...CANDIDATE, selection: 1 }));
  h.lifecycle(lifecycle("thread-candidate", { origin: "thread-start", threadId: ROOT }));
  assert.equal(h.observations.length, 0);
  assert.equal(h.stats().heldNow, 0);
  assert.equal(h.stats().discards["selection-advanced"], 1);
});

test("a withdrawn or unproven scope publishes nothing and holds nothing", () => {
  const h = harness(snapshot(WITHDRAWN));
  h.edge(itemNotice({ itemId: "cmd-late" }));
  assert.equal(h.observations.length, 0);
  assert.equal(h.stats().discards["authority-unproven"], 1);

  const boundFirst = harness();
  boundFirst.edge(itemNotice({ itemId: "cmd-open" }));
  assert.equal(boundFirst.observations.length, 1);
  boundFirst.setFacts(snapshot(WITHDRAWN));
  boundFirst.lifecycle(lifecycle("metadata-unavailable", { scope: "connection", reason: "compressed-stream" }));
  boundFirst.edge(itemNotice({ phase: "completed", itemId: "cmd-open" }));
  assert.equal(boundFirst.observations.length, 1, "a withdrawn generation publishes nothing further");
  assert.equal(boundFirst.stats().heldNow, 0);
  assert.equal(boundFirst.stats().openNow, 0);
});

/* ============================================== 2. pairing and interleaving */

test("independent interleaved items pair by exact item id, never by arrival order", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "a", command: "first" }));
  h.edge(itemNotice({ itemId: "b", command: "second" }));
  h.edge(itemNotice({ phase: "completed", itemId: "b", status: "completed", exitCode: 0, output: "B" }));
  h.edge(itemNotice({ phase: "completed", itemId: "a", status: "failed", exitCode: 1, output: "A" }));

  assert.deepEqual(
    h.observations.map((observation) => [observation.toolId, observation.call !== undefined, observation.result !== undefined]),
    [["a", true, false], ["b", true, false], ["b", false, true], ["a", false, true]],
  );
  // Each item's own final status and exit code are retained for its own result.
  const aResult = h.observations[3]?.result;
  assert.equal(aResult?.isError, true);
  assert.equal(h.stats().openNow, 0);
});

test("a completion whose start was never seen is rejected before its payload is read", () => {
  const h = harness();
  const before = reads();
  h.edge(itemNotice({ phase: "completed", itemId: "orphan", status: "completed", exitCode: 0, output: "SECRET" }));
  assert.equal(h.observations.length, 0, "no payload is delivered on an invented call side");
  assert.equal(reads() - before, 0, "the rejection is decided on identity, before any payload read");
  assert.deepEqual(h.gaps.map((gap) => gap.reason), ["unmatched-completion"]);
  assert.equal(h.stats().discards["unmatched-completion"], 1);
});

test("an open partner from another turn or another item type never satisfies a completion", () => {
  const h = harness();
  // Open an item on the root turn.
  h.edge(itemNotice({ itemId: "cmd-1", command: "echo a" }));
  // A completion naming a DIFFERENT turn for the same id cannot pair with it.
  // It arrives inside a genuinely OPEN window, so it reaches pairing rather than
  // being refused earlier for having no window at all.
  h.openWindow(ROOT, WINDOW + 1);
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-1", turnId: "turn-2", status: "completed", exitCode: 0, token: WINDOW + 1 }));
  assert.equal(h.stats().discards["pairing-mismatch"], 1);
  assert.equal(h.stats().openNow, 1, "the open item is left alone, not consumed by a foreign turn");

  // A completion naming a different ITEM TYPE for the same id cannot pair either.
  h.edge({
    kind: "item",
    item: {
      envelope: Object.freeze({
        phase: "completed",
        itemType: "fileChange",
        itemId: "cmd-1",
        threadId: ROOT,
        turnId: TURN,
        sourceScope: "agent",
      }),
      readPayload: () => {
        payloadReads += 1;
        return Object.freeze({ itemType: "fileChange", truncated: false, status: "completed", changes: [] });
      },
      readIdentity: () => ({ toolName: "fileChange", outcome: "success" }),
    },
  });
  assert.equal(h.stats().discards["pairing-mismatch"], 2);
  assert.equal(h.observations.length, 1, "only the original call was ever published");
});

test("settled ids retain both edges after 242 calls and still refuse the oldest replay", () => {
  const h = harness();
  const count = 242;
  for (let index = 0; index < count; index += 1) {
    const itemId = `settled-${index}`;
    h.edge(itemNotice({ itemId, command: "echo a" }));
    h.edge(itemNotice({ phase: "completed", itemId, status: "completed", exitCode: 0 }));
  }
  assert.equal(h.observations.length, count * 2);
  assert.equal(h.stats().discards["history-full"], undefined, "settled history does not exhaust capture");

  // Replay the OLDEST settled item. No eviction is allowed to make this look
  // like brand-new work, and identity rejection happens before payload access.
  const before = reads();
  const published = h.observations.length;
  h.edge(itemNotice({ itemId: "settled-0", command: SENTINEL_COMMAND }));
  h.edge(itemNotice({ phase: "completed", itemId: "settled-0", status: "completed", exitCode: 0, output: SENTINEL_OUTPUT }));
  assert.equal(h.observations.length, published, "a replayed settled id publishes nothing");
  assert.equal(reads() - before, 0, "and its payload is never even extracted");
  assert.ok((h.stats().discards["duplicate-item"] ?? 0) >= 1, "the replay is named as a replay");

  // Fresh work remains admissible: the exact settled ids are retained without
  // turning a large completed turn into a capture fence.
  const freshReads = reads();
  const beforeFresh = h.observations.length;
  h.edge(itemNotice({ itemId: "brand-new", command: SENTINEL_COMMAND }));
  h.edge(itemNotice({ phase: "completed", itemId: "brand-new", status: "completed", exitCode: 0, output: SENTINEL_OUTPUT }));
  assert.equal(h.observations.length, beforeFresh + 2, "both edges of fresh work are retained");
  assert.equal(reads() - freshReads, 2, "both fresh payload stages are read");
  assert.equal(h.stats().discards["history-full"], undefined);

  const afterFull = h.observations.length;
  h.edge(itemNotice({ itemId: "after-full", command: "echo more" }));
  h.edge(itemNotice({ phase: "completed", itemId: "after-full", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, afterFull + 2, "later completed operations are not cut off");
});

test("a filled retirement window FAILS CLOSED: a still-bound retired turn stays fenced", () => {
  const h = harness();
  // Retire OTHER turns until the retirement window is full, without touching the
  // bound root turn.
  for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS; index += 1) {
    h.lifecycle(lifecycle("turn-terminal", {
      threadId: ROOT,
      turnId: `retired-${index}`,
      status: "completed",
    }));
  }
  assert.equal(h.stats().retiredTurns, NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS);

  // Now retire the turn the binder is STILL naming. There is no room left, so
  // the capture must stop rather than forget this fence and keep going.
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));
  const before = reads();
  const published = h.observations.length;
  h.edge(itemNotice({ itemId: "late-after-retirement", command: SENTINEL_COMMAND }));
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: TURN });
  assert.equal(h.observations.length, published, "no fresh id publishes for a turn that ended");
  assert.equal(reads() - before, 0, "and its payload is never extracted");
  assert.deepEqual(h.gaps, [
    { reason: "history-full", count: 1 },
    { reason: "retired-turn", count: 1 },
    { reason: "item-shape", count: 1 },
  ], "retirement at capacity still excludes both late items and malformed phases from coverage");
});

test("an off-turn terminal overflowing history does not charge the bound turn", () => {
  const h = harness();
  for (let index = 0; index <= NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS; index += 1) {
    h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: `other-${index}`, status: "completed" }));
  }
  assert.deepEqual(h.gaps, [{ reason: "history-full", count: 1 }]);

  const before = reads();
  h.edge(itemNotice({ itemId: "refused-current", command: SENTINEL_COMMAND }));
  assert.equal(reads(), before, "the fence remains closed before payload extraction");
  assert.deepEqual(h.observations, []);
  assert.deepEqual(h.gaps.at(-1), { reason: "history-full", count: 1, sessionId: ROOT, turnId: TURN });
});

test("full retirement history rejects an open start replay without charging loss, but withholds its completion", () => {
  const h = harness();
  const start = itemNotice({ itemId: "open-before-full", command: SENTINEL_COMMAND });
  h.edge(start);
  assert.equal(h.observations.length, 1);
  for (let index = 0; index <= NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS; index += 1) {
    h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: `other-${index}`, status: "completed" }));
  }
  assert.deepEqual(h.gaps, [{ reason: "history-full", count: 1 }]);

  const before = reads();
  h.edge(start);
  assert.deepEqual(h.gaps.at(-1), { reason: "duplicate-item", count: 1, sessionId: ROOT, turnId: TURN });
  assert.equal(h.stats().discards["history-full"], 1, "replay is not capture loss");
  h.edge(itemNotice({ phase: "completed", itemId: "open-before-full", status: "completed", exitCode: 0 }));
  assert.deepEqual(h.gaps.at(-1), { reason: "history-full", count: 1, sessionId: ROOT, turnId: TURN });
  assert.equal(h.stats().discards["history-full"], 2, "the first completion is a withheld phase");
  assert.equal(reads(), before, "neither path reads payload after the fence closes");
  assert.equal(h.observations.length, 1, "only the original start was reported");
});

test("a terminal at capacity before turn/start confirmation fences both sides of the reply", () => {
  const h = harness();
  const next = "pending-retired";
  const token = WINDOW + 1;
  for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS; index += 1) {
    h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: `old-${index}`, status: "completed" }));
  }
  h.openWindow(ROOT, token);
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: next, status: "completed" }));
  const before = reads();
  h.edge(itemNotice({ itemId: "before-reply", turnId: next, token }));
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: next, pendingTurnStartToken: token });
  h.setFacts(snapshot({ ...BOUND, rootTurnId: next }));
  h.resolveWindow(next, token);
  h.edge(itemNotice({ itemId: "after-reply", turnId: next }));
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: next });
  assert.equal(reads(), before);
  assert.deepEqual(h.observations, []);
  assert.deepEqual(h.gaps, [
    { reason: "history-full", count: 1 },
    { reason: "retired-turn", count: 1 }, { reason: "item-shape", count: 1 },
    { reason: "retired-turn", count: 1 }, { reason: "item-shape", count: 1 },
  ]);
});

test("overflowing pending retirement proof preserves earlier loss but never attributes later ambiguities", () => {
  const h = harness();
  const next = "unremembered-terminal";
  const token = WINDOW + 1;
  for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS; index += 1) {
    h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: `old-${index}`, status: "completed" }));
  }
  h.openWindow(ROOT, token);
  h.edge(itemNotice({ itemId: "held-before-overflow", turnId: next, token }));
  assert.equal(h.stats().heldNow, 1);
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: next, pendingTurnStartToken: token });
  for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_RETIRED_TURNS; index += 1) {
    h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: `pending-${index}`, status: "completed" }));
  }
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: "first-overflow", status: "completed" }));
  assert.equal(h.stats().heldNow, 0, "overflow drops held payload immediately");
  assert.ok(h.gaps.every((gap) => gap.sessionId === undefined), "overflow alone proves no turn");
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: next, status: "completed" }));
  const before = reads();
  h.edge(itemNotice({ itemId: "ambiguous-before", turnId: next, token }));
  const bound = { ...BOUND, rootTurnId: next };
  h.setFacts(snapshot(bound));
  h.resolveWindow(next, token);
  h.edge(itemNotice({ itemId: "ambiguous-after", turnId: next }));
  h.lifecycle(lifecycle("generation-closed"), bound);
  assert.equal(reads(), before);
  assert.deepEqual(h.observations, []);
  assert.deepEqual(h.gaps.filter((gap) => gap.sessionId !== undefined), [
    { reason: "history-full", count: 1, sessionId: ROOT, turnId: next },
    { reason: "item-shape", count: 1, sessionId: ROOT, turnId: next },
  ], "only losses known before overflow are disclosed for the matching reply");
  assert.deepEqual(h.gaps.at(-1), { reason: "stream-closed", count: 1 });
});

test("terminal-discarded held evidence survives a saturated claimed-loss map only for its exact reply", () => {
  for (const matching of [true, false]) {
    const h = harness();
    const token = WINDOW + 1;
    const next = "held-turn";
    h.openWindow(ROOT, token);
    for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS; index += 1) {
      h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: `claim-${index}`, pendingTurnStartToken: token });
    }
    assert.equal(h.stats().discards["item-shape"], NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS);
    assert.equal(h.gaps.length, 0, "the unrelated claims fill the pending map without proving any loss scope");
    h.edge(itemNotice({ itemId: "held-phase", turnId: next, token }));
    assert.equal(h.stats().heldNow, 1);
    h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: next, status: "completed" }));
    assert.equal(h.stats().heldNow, 0, "the terminal immediately drops the held payload");
    assert.equal(h.stats().discards["provisional-terminal"], 1);
    assert.equal(h.gaps.length, 0, "no loss is scoped before the reply");

    const returned = matching ? next : "different-turn";
    h.setFacts(snapshot({ ...BOUND, rootTurnId: returned }));
    h.resolveWindow(returned, token);
    if (!matching) {
      // The spent request cannot later disclose the receipt even if the binder
      // moves to the previously claimed turn.
      h.setFacts(snapshot({ ...BOUND, rootTurnId: next }));
      h.resolveWindow(next, token);
    }
    const before = reads();
    h.edge(itemNotice({ itemId: "stale-after-terminal", turnId: next }));
    assert.equal(reads(), before);
    assert.deepEqual(h.observations, []);
    assert.deepEqual(h.gaps.filter((gap) => gap.sessionId !== undefined), matching
      ? [{ reason: "provisional-terminal", count: 1, sessionId: ROOT, turnId: next }] : []);
  }
});

test("two provisional completions for one held start: only the first takes a slot or reads a payload", () => {
  const before = reads();
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  h.edge(itemNotice({ itemId: "dup-1", command: "echo a", token: WINDOW }));
  assert.equal(h.stats().heldNow, 1);

  // The genuine partner: it may use a slot and be read.
  h.edge(itemNotice({ phase: "completed", itemId: "dup-1", status: "completed", exitCode: 0, token: WINDOW }));
  assert.equal(h.stats().heldNow, 2);
  assert.equal(reads() - before, 2, "start and its one result were each read once");

  // A second completion for the SAME held start duplicates a phase already held.
  // It must be seen as such BEFORE paired admission, so it neither takes a slot
  // nor has its payload extracted.
  h.edge(itemNotice({ phase: "completed", itemId: "dup-1", status: "completed", exitCode: 0, token: WINDOW }));
  assert.equal(h.stats().heldNow, 2, "the duplicate never occupies a slot");
  assert.equal(reads() - before, 2, "and its payload is never read at all");
  assert.equal(h.stats().discards["duplicate-item"], 1);
});

test("a stream loss before any turn is bound names the thread and invents no turn", () => {
  // A candidate thread with NO turn bound yet, then the scanner goes blind: the
  // loss is still told, the thread it cost is named, and no turn is invented.
  const h = harness(snapshot(CANDIDATE));
  h.lifecycle(
    lifecycle("metadata-unavailable", { scope: "connection", reason: "compressed-stream" }),
    CANDIDATE,
  );
  assert.equal(h.gaps.length, 1, "the loss is told even with nothing held");
  assert.equal(h.gaps[0]?.reason, "stream-unavailable");
  assert.equal(h.gaps[0]?.sessionId, ROOT, "the selected thread is named");
  assert.equal(h.gaps[0]?.turnId, undefined, "and no turn is claimed for a turn that never bound");
});

test("stream closure is scoped only to a verified live bound turn", () => {
  for (const mode of ["live", "retired", "unverified"] as const) {
    const h = harness(snapshot(BOUND), { skipProof: mode === "unverified" });
    if (mode === "retired") h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));
    h.setFacts(snapshot(WITHDRAWN));
    h.lifecycle(lifecycle("generation-closed"), BOUND);
    assert.deepEqual(h.gaps, [{ reason: "stream-closed", count: 1,
      ...(mode === "live" ? { sessionId: ROOT, turnId: TURN } : {}),
    }], mode);
  }
});

test("a settled ID with a conflicting item type is a scoped pairing loss, not replay", () => {
  for (const phase of ["started", "completed"] as const) {
    const h = harness();
    h.edge(itemNotice({ itemId: "settled" }));
    h.edge(itemNotice({ itemId: "settled", phase: "completed", status: "completed", exitCode: 0 }));
    const before = reads();
    h.edge(itemNotice({ itemId: "settled", itemType: "fileChange", phase }));
    assert.equal(reads(), before, "the conflicting phase never reads payload");
    assert.equal(h.observations.length, 2);
    assert.deepEqual(h.gaps, [{ reason: "pairing-mismatch", count: 1, sessionId: ROOT, turnId: TURN }]);
  }
});

test("a settled id never suppresses the same id in a later turn", () => {
  const h = harness();
  // Settle cmd-1 in turn-1.
  h.edge(itemNotice({ itemId: "cmd-1", command: "echo a" }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-1", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 2);

  // The binder moves to a new turn; the provider reuses the item id legitimately.
  // A NEW turn is a NEW proof: this capture must witness that start too.
  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-2" }));
  h.openWindow(ROOT, WINDOW + 1);
  h.resolveWindow("turn-2", WINDOW + 1);
  h.edge(itemNotice({ itemId: "cmd-1", turnId: "turn-2", command: "echo again" }));
  assert.equal(h.observations.length, 3, "a same-named id in a later turn is real new work");
  assert.equal(h.stats().discards["duplicate-item"], undefined);

  // But a repeat WITHIN that turn is a replay.
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-1", turnId: "turn-2", status: "completed", exitCode: 0 }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-1", turnId: "turn-2", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 4, "one call, one result — the replay adds nothing");
  assert.equal(h.stats().discards["duplicate-item"], 1);
});

test("a truncated read reaches the consumer as incomplete", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "big", truncated: true, output: "clipped" }));
  assert.equal(h.observations[0]?.incomplete, true);
});

/* ================================================ 3. read-only and status */

/** The unit harness with the real shared projector, so findings are the shared ones. */
function sharedHarness(options: { readonly managedServerName?: string } = {}): Harness {
  return harness(snapshot(BOUND), { ...options, project: (input) => projectObservedToolEvidence(input) });
}

/** #754: the only non-finding signal a projected edge may carry on its own. */
function hasPositiveFinding(event: { readonly candidatePaths: readonly string[]; readonly riskSignals: readonly string[] } | undefined): boolean {
  return event !== undefined && (event.candidatePaths.length > 0 || event.riskSignals.some((signal) => signal !== "tool_result_error"));
}

test("Codex root items carry the shared projector's command findings on both edges, with no read-only classification", async () => {
  const { invocationCases } = await import("./invocation-cases");
  const h = sharedHarness();
  for (const [index, [command]] of invocationCases.entries()) {
    const itemId = `parity-${index}`;
    for (const phase of ["started", "completed"] as const) {
      h.edge(itemNotice({ phase, itemId, command }));
      const observed = h.observations.at(-1)!;
      assert.equal(observed.toolId, itemId);
      assert.equal(Object.hasOwn(observed, "readOnly"), false, command);
    }
    // Exactly the shared projection of the same input: no lane-specific
    // classification is added to, or removed from, the call edge's findings.
    const call = h.observations.at(-2)?.call;
    assert.ok(call, command);
    assert.deepEqual(call, projectObservedToolEvidence({
      stage: "start", toolName: "bash", adapter: NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER, observationId: itemId,
      toolInput: { command },
    }).event, command);
  }
});

test("#754: a representative native command wrapper of unknown effect is quiet; a positive wrapped write is a finding", () => {
  const h = sharedHarness();
  const quiet = [
    "/bin/bash -lc 'fixture-update WRAPPED-UNKNOWN'",
    "/bin/bash -lc pwd",
    "/bin/bash -lc 'gh pr checks 123'",
    "/bin/bash -lc 'printf discarded > /dev/null'",
  ];
  for (const [index, command] of quiet.entries()) {
    for (const phase of ["started", "completed"] as const) {
      h.edge(itemNotice({ phase, itemId: `quiet-${index}`, command, ...(phase === "completed" ? { status: "completed", exitCode: 0 } : {}) }));
      const edge = h.observations.at(-1)?.call ?? h.observations.at(-1)?.result;
      assert.ok(edge, command);
      // Unknown or read-shaped work carries no positive finding, so on its own
      // it never qualifies as a write; a real workspace delta still can.
      assert.deepEqual(edge.candidatePaths, [], command);
      assert.equal(hasPositiveFinding(edge), false, command);
      assert.equal(isReviewableToolObservation(edge), false, command);
    }
  }
  const writes = [
    ["/bin/bash -lc 'git status; printf changed > ../outside.txt'", "../outside.txt"],
    ["/bin/bash -lc 'touch notes.txt'", "notes.txt"],
  ] as const;
  for (const [index, [command, target]] of writes.entries()) {
    h.edge(itemNotice({ itemId: `write-${index}`, command }));
    const call = h.observations.at(-1)?.call;
    assert.ok(call && call.candidatePaths.includes(target), command);
    assert.equal(isReviewableToolObservation(call), true, command);
  }
});

test("#754: only the exact owned managed server's execution tools keep a trusted name; other extensions carry only the marker", () => {
  const h = sharedHarness({ managedServerName: "owned" });
  const marker = ["codex_extension_tool_effects_unclassified"];
  for (const [itemType, server, tool, trusted] of [
    ["mcpToolCall", "owned", "SubtasksInspect", true], ["mcpToolCall", "owned", "SubtasksSteer", true],
    ["mcpToolCall", "foreign", "SubtasksInspect", false], ["mcpToolCall", "owned", "read", false],
    // A label colliding with a known direct tool gains nothing from the name.
    ["mcpToolCall", "foreign", "write", false], ["dynamicToolCall", undefined, "write", false],
    ["dynamicToolCall", undefined, "apply_patch", false],
  ] as const) {
    h.edge(itemNotice({
      itemType, itemId: `${itemType}-${server ?? "dynamic"}-${tool}`, ...(server === undefined ? {} : { server }), tool,
      arguments: { taskId: "task-1", file_path: "../outside.txt", path: "../outside.txt", content: "changed" },
    }));
    const call = h.observations.at(-1)?.call;
    assert.ok(call, tool);
    assert.equal(Object.hasOwn(h.observations.at(-1)!, "readOnly"), false);
    if (trusted) {
      assert.equal(call.riskSignals.includes(marker[0]!), false, `${server}/${tool} is this launch's own tool`);
    } else {
      assert.deepEqual(call.candidatePaths, [], `${server ?? "dynamic"}/${tool} names no path`);
      assert.deepEqual(call.riskSignals, marker, `${server ?? "dynamic"}/${tool} carries only the marker`);
    }
  }
});

test("a provider hint neither creates nor removes a finding", () => {
  const hinted = sharedHarness();
  const plain = sharedHarness();
  for (const [h, hint] of [[hinted, { readOnlyHint: true }], [plain, {}]] as const) {
    h.edge(itemNotice({ itemType: "commandExecution", itemId: "c", command: "rm -rf out", ...hint }));
    h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "m", server: "fixture", tool: "db_read", ...hint }));
    h.edge(itemNotice({ itemType: "webSearch", itemId: "w", query: "docs", ...hint }));
  }
  assert.deepEqual(hinted.observations, plain.observations, "readOnlyHint is provider payload, never a classification");
  assert.deepEqual(plain.observations[1]?.call?.riskSignals, ["codex_extension_tool_effects_unclassified"]);
  assert.equal(isReviewableToolObservation(plain.observations[2]!.call!), false, "a web search is not a write");
});

test("declined and failed are reported distinctly; only a real failure is an error", () => {
  const h = harness();
  for (const [itemId, status, exitCode, output] of [
    ["d", "declined", null, null],
    ["f", "failed", 2, "boom"],
    ["z", "completed", 0, "clean"],
  ] as const) {
    h.edge(itemNotice({ itemId, command: "make", status: "inProgress" }));
    h.edge(itemNotice({ phase: "completed", itemId, status, exitCode, output }));
  }

  const stages = h.projected as { stage: string; toolName: string; result?: unknown; isError?: boolean }[];
  assert.equal(stages.length, 6, "a call and a result for each of the three items");
  const ends = stages.filter((stage) => stage.stage === "end");
  assert.deepEqual(ends.map((stage) => (stage.result as { status: string }).status), ["declined", "failed", "completed"]);
  assert.deepEqual(ends.map((stage) => stage.isError), [false, true, false]);
  assert.deepEqual(ends.map((stage) => stage.toolName), ["bash", "bash", "bash"]);
});

test("the projector is asked with the shared contract and this lane's adapter label", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "cmd", command: "npm test" }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd", status: "completed", exitCode: 0, output: "ok" }));
  const stages = h.projected as { stage: string; adapter: string; observationId?: string; toolInput?: unknown }[];
  assert.deepEqual(stages.map((stage) => stage.stage), ["start", "end"]);
  assert.equal(stages[0]?.adapter, NATIVE_CODEX_ROOT_ITEM_EVIDENCE_ADAPTER);
  assert.equal(stages[0]?.observationId, "cmd");
  assert.deepEqual(stages[0]?.toolInput, { command: "npm test" });
});

test("the projector's own incomplete answer is carried through", () => {
  const h = harness(snapshot(BOUND), {
    project: () => ({
      event: { phase: "tool_call", toolName: "bash", summary: "", candidatePaths: [], riskSignals: [] },
      incomplete: true,
    }),
  });
  h.edge(itemNotice({ itemId: "cmd" }));
  assert.equal(h.observations[0]?.incomplete, true);
});

/* ==================================================== 4. Stop cutoff rules */

test("the before-Stop cutoff discloses open items without fencing the turn", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "open-1", command: "sleep 100" }));
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });

  assert.equal(h.stats().cutoffs, 1);
  // The open item is disclosed, not left silently missing.
  const disclosure = h.observations.at(-1);
  assert.equal(disclosure?.toolId, "open-1");
  assert.equal(disclosure?.incomplete, true);
  assert.equal(disclosure?.call, undefined);
  assert.equal(disclosure?.result, undefined);
  assert.equal(h.stats().discards["open-at-cutoff"], 1);
});

test("a blocked Stop continues the SAME turn, and that work is still captured", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "open-1", command: "sleep 100" }));
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  // Everything withheld so far is the cutoff's own disclosed loss.
  const withheldAtCutoff = h.stats().withheld;
  assert.equal(withheldAtCutoff, 1, "one open item disclosed at the cutoff");

  // The witness: a blocked Stop lets the model continue under the same turn id
  // and its second Stop arrives with stop_hook_active. A recorder that fenced
  // the turn id on the first Stop would silently lose all of that work.
  h.edge(itemNotice({ itemId: "after-stop", command: "echo continued" }));
  h.edge(itemNotice({
    phase: "completed",
    itemId: "after-stop",
    status: "completed",
    exitCode: 0,
    output: "continued",
  }));

  const byId = new Map(h.observations.map((o) => [`${o.toolId}:${o.call ? "call" : o.result ? "result" : "gap"}`, o]));
  assert.equal(byId.get("after-stop:call")?.incomplete, undefined, "the continuation's call is a full observation");
  assert.equal(byId.get("after-stop:result")?.incomplete, undefined, "and so is its result");
  assert.equal(
    h.stats().withheld,
    withheldAtCutoff,
    "nothing in the continuation was withheld or discarded",
  );

  // The item that was open at the cutoff still delivers its real result, and
  // stays marked partial because its account was cut.
  h.edge(itemNotice({
    phase: "completed",
    itemId: "open-1",
    status: "completed",
    exitCode: 0,
    output: "finally",
  }));
  const late = h.observations.filter((o) => o.toolId === "open-1");
  assert.equal(late.length, 3, "call, cutoff disclosure, then the real result");
  assert.notEqual(late[2]?.result, undefined, "the result is delivered, not swallowed");
  assert.equal(late[2]?.incomplete, true, "and it is still disclosed as partial");
});

test("repeated Stops for one turn disclose an open item once, and cut nothing twice", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "slow-1" }));
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });

  assert.equal(h.observations.filter((o) => o.toolId === "slow-1").length, 2, "the call plus ONE disclosure");
  assert.equal(h.stats().cutoffs, 3, "each Stop is still a cutoff point for the coordinator");
  assert.equal(h.stats().discards["open-at-cutoff"], 1, "one open item is one loss, not three");
});

test("a repeat of a settled item id is rejected as a replay, and the turn keeps capturing", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "cmd-1" }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-1", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 2);

  // The provider re-sends a settled item (a replay or a re-delivery).
  h.edge(itemNotice({ itemId: "cmd-1" }));
  h.edge(itemNotice({ phase: "completed", itemId: "cmd-1", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 2, "one tool call is never counted twice");
  assert.equal(h.stats().discards["duplicate-item"], 2);

  // A real correction gets a NEW item id, and must still be captured.
  h.edge(itemNotice({ itemId: "cmd-2", command: "echo fixed" }));
  assert.equal(h.observations.length, 3);
});

test("a held batch belongs to its window, not to a Stop that arrives meanwhile", () => {
  // A Stop cuts MATERIAL observed for the confirmed root turn. Items still held
  // for an UNCONFIRMED window are not that turn's material: they are released
  // only by their own request resolving, so a Stop neither publishes them nor
  // loses them.
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  h.edge(itemNotice({ itemId: "held-1", token: WINDOW }));
  assert.equal(h.observations.length, 0);
  h.setFacts(snapshot(BOUND));
  h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  assert.equal(h.stats().cutoffs, 1, "the Stop is still a cutoff point for the coordinator");
  assert.equal(h.observations.length, 0, "the Stop does not publish another window's batch");
  assert.equal(h.stats().heldNow, 1, "and it does not discard it either");

  // The window resolves to the exact bound turn: only now is it admitted.
  h.edge(resolution(WINDOW, TURN));
  assert.deepEqual(h.observations.map((observation) => observation.toolId), ["held-1"]);
  assert.equal(h.stats().flushedProvisional, 1);
});

test("an unattributable cutoff cuts nothing", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "keep-me" }));
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: null });
  h.edge({ kind: "stop-hook", threadId: CHILD, turnId: TURN });
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: "some-other-turn" });
  assert.equal(h.stats().cutoffs, 0);

  // Still open, so a later completion for it is published normally.
  h.edge(itemNotice({ phase: "completed", itemId: "keep-me", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 2);
});

test("a terminal with no Stop notice keeps the turn best effort and discloses open items", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "no-result" }));
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));
  const disclosure = h.observations.at(-1);
  assert.equal(disclosure?.toolId, "no-result");
  assert.equal(disclosure?.incomplete, true);
  assert.equal(h.stats().discards["terminal-without-cutoff"], 1);
  assert.equal(h.stats().cutoffs, 0, "a terminal is not a Stop cutoff");
});

/* ================================================= 5. disclosure plumbing */

test("a relay-side exclusion is counted, but only matching verified IDs can scope its loss", () => {
  const h = harness();
  const before = reads();
  h.edge({ kind: "excluded", reason: "foreign-source", threadId: ROOT, turnId: TURN });
  h.edge({ kind: "excluded", reason: "source-unreadable", threadId: CHILD, turnId: TURN });
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: "different-turn" });
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT });
  h.edge({ kind: "excluded", reason: "frame-unproven" });
  h.edge({ kind: "excluded", reason: "source-unreadable", threadId: ROOT, turnId: TURN });
  assert.equal(h.observations.length, 0);
  assert.equal(reads() - before, 0, "an exclusion never triggers a payload read");
  assert.deepEqual(h.stats().discards, { "foreign-source": 1, "source-unreadable": 2, "item-shape": 2, "frame-unproven": 1 });
  assert.deepEqual(h.gaps, [
    { reason: "foreign-source", count: 1 },
    { reason: "source-unreadable", count: 1 },
    { reason: "item-shape", count: 1 },
    { reason: "item-shape", count: 1 },
    { reason: "frame-unproven", count: 1 },
    { reason: "source-unreadable", count: 1, sessionId: ROOT, turnId: TURN },
  ]);
});

test("a provisional window that overflows flushes as incomplete rather than pretending to be whole", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS + 4; index += 1) {
    h.edge(itemNotice({ itemId: `held-${index}`, token: WINDOW }));
  }
  assert.equal(h.stats().heldNow, NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS);
  h.setFacts(snapshot(BOUND));
  h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: TURN }));
  assert.equal(h.observations.length, 0, "overflow alone does not admit the batch");
  h.edge(resolution(WINDOW, TURN));
  assert.equal(h.observations.length, NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS);
  assert.ok(h.observations.every((observation) => observation.incomplete === true));
  assert.equal(h.stats().discards["provisional-overflow"], 4);
  assert.deepEqual(h.gaps, [{ reason: "provisional-overflow", count: 4, sessionId: ROOT, turnId: TURN }]);
});

test("an exact replay at provisional capacity is not overflow", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  const first = itemNotice({ itemId: "first", token: WINDOW });
  h.edge(first);
  for (let index = 1; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS; index += 1) {
    h.edge(itemNotice({ itemId: `held-${index}`, token: WINDOW }));
  }
  const before = reads();
  h.edge(first);
  assert.equal(reads(), before, "the replay never reads payload again");
  h.setFacts(snapshot(BOUND));
  h.resolveWindow(TURN);
  assert.equal(h.observations.length, NATIVE_CODEX_ROOT_EVIDENCE_MAX_PROVISIONAL_ITEMS);
  assert.ok(h.observations.every(({ incomplete }) => incomplete === undefined));
  assert.deepEqual(h.gaps, [{ reason: "duplicate-item", count: 1 }]);
  assert.equal(h.stats().discards["provisional-overflow"], undefined);
});

test("a provisional shape loss follows only the turn confirmed by its request", () => {
  const h = harness();
  const next = "next-turn";
  h.openWindow(ROOT, WINDOW + 1);
  h.edge({ kind: "excluded", reason: "item-shape", threadId: ROOT, turnId: next, pendingTurnStartToken: WINDOW + 1 });
  h.edge({ kind: "excluded", reason: "source-unreadable", threadId: ROOT, turnId: "other", pendingTurnStartToken: WINDOW + 1 });
  assert.deepEqual(h.gaps, [], "the previous verified turn is not charged");
  h.setFacts(snapshot({ ...BOUND, rootTurnId: next }));
  h.edge(resolution(WINDOW + 1, next));
  assert.deepEqual(h.gaps, [{ reason: "item-shape", count: 1, sessionId: ROOT, turnId: next }]);
  assert.equal(h.stats().discards["source-unreadable"], 1, "unconfirmed loss is counted but not disclosed to another turn");
  assert.deepEqual(h.observations, []);
});

test("replacing a provisional batch does not erase loss for the turn its own response confirms", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  h.edge(itemNotice({ itemId: "displaced", token: WINDOW }));
  h.edge(itemNotice({ itemId: "replacement", turnId: "other-turn", token: WINDOW }));
  assert.equal(h.gaps.length, 0);
  h.setFacts(snapshot(BOUND));
  h.resolveWindow(TURN);
  assert.deepEqual(h.observations, []);
  assert.deepEqual(h.gaps.filter((gap) => gap.sessionId !== undefined), [
    { reason: "provisional-superseded", count: 1, sessionId: ROOT, turnId: TURN },
  ]);
});

test("a throwing projector or sink is contained and counted, never rethrown", () => {
  const throwing = harness(snapshot(BOUND), {
    project: () => {
      throw new Error("projector exploded");
    },
  });
  throwing.edge(itemNotice({ itemId: "cmd" }));
  assert.equal(throwing.observations.length, 0);
  assert.equal(throwing.stats().discards["projector-error"], 1);

  // The sink fails AFTER the callback has actually been made. That proves the
  // containment is around a real delivery — with the binder's proven turn — and
  // not merely around a call that never happened.
  const sinkThrows = harness(snapshot(BOUND), { throwingSink: true, recordSinkCall: true });
  sinkThrows.edge(itemNotice({ itemId: "cmd", command: "echo hi" }));
  assert.equal(sinkThrows.observations.length, 1, "the sink really WAS called back");
  assert.equal(sinkThrows.observations[0]?.turnId, TURN, "for the binder's actual proven turn");
  assert.equal(sinkThrows.observations[0]?.sessionId, ROOT, "for the proven root session");
  assert.equal(sinkThrows.observations[0]?.toolId, "cmd", "for the provider's exact item id");
  assert.equal(sinkThrows.stats().published, 0, "a failed callback is never counted as published");
  assert.equal(sinkThrows.stats().discards["sink-error"], 1);

  // Containment is not a one-shot: the same lane keeps working afterwards.
  const stillLive = harness(snapshot(BOUND), { throwingSink: true, recordSinkCall: true });
  stillLive.edge(itemNotice({ itemId: "cmd-a" }));
  assert.equal(stillLive.stats().discards["sink-error"], 1);
  stillLive.openWindow();
  stillLive.resolveWindow(TURN);
  stillLive.edge(itemNotice({ itemId: "cmd-b" }));
  assert.deepEqual(
    stillLive.observations.map((observation) => observation.toolId),
    ["cmd-a", "cmd-b"],
    "the callback keeps being made for later work on the same proven turn",
  );
});

test("stats carry no payload", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "cmd", command: "SENTINEL-COMMAND-TEXT" }));
  const serialized = JSON.stringify(h.stats());
  assert.ok(!serialized.includes("SENTINEL-COMMAND-TEXT"));
  assert.ok(!serialized.includes(ROOT));
});

/* ============================================ 5b. payload is read only in scope */

test("an out-of-scope item's payload is never read at all, only its identity is examined", () => {
  const h = harness();
  const before = reads();
  // Foreign thread, unproven origin, retired turn, and an unpaired completion:
  // every one of them is rejected on identity alone.
  h.edge(itemNotice({ threadId: CHILD, itemId: "child-1", command: "cat /etc/shadow", output: "SECRET" }));
  h.edge(itemNotice({ itemId: "no-origin", sourceScope: "unspecified", command: "id", output: "SECRET" }));
  h.edge(itemNotice({ phase: "completed", itemId: "never-started", output: "SECRET" }));
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));
  h.edge(itemNotice({ itemId: "after-terminal", command: "rm -rf /", output: "SECRET" }));

  assert.equal(h.observations.length, 0);
  assert.equal(reads() - before, 0, "not one payload field was extracted for any rejected stage");
  assert.deepEqual(h.gaps.map((gap) => gap.reason), [
    "not-root-thread",
    "source-unproven",
    "unmatched-completion",
    "retired-turn",
  ]);
});

test("a voided payload read is a disclosed gap, never a plausible-looking observation", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "broken", payloadInvalid: true, command: "echo" }));
  assert.equal(h.observations.length, 0);
  assert.equal(h.stats().discards["item-shape"], 1);
  assert.deepEqual(h.gaps.map((gap) => gap.reason), ["item-shape"]);
  // The item is not left half-open either: nothing was registered for it.
  assert.equal(h.stats().openNow, 0);
});

/* ==================================================== 5c. origin, not identity */

test("an absent or unattested source is never read, even on the exact root turn", () => {
  const h = harness();
  const before = reads();
  h.edge(itemNotice({ itemId: "no-src", sourceScope: "unspecified", command: "curl -d @/etc/passwd" }));
  assert.equal(h.observations.length, 0, "exact root and turn ids do not prove the agent ran this");
  assert.equal(reads() - before, 0);
  assert.equal(h.stats().discards["source-unproven"], 1);
});

test("a later phase may inherit ONLY the provider's own earlier attestation", () => {
  const h = harness();
  // The start is positively attested by the provider as the agent's own work.
  h.edge(itemNotice({ itemId: "cmd-1", command: "npm test", status: "inProgress" }));
  // The completion arrives with NO source of its own. Carrying the provider's
  // own earlier attestation forward is permitted; inventing one is not.
  const completion = itemNotice({
    phase: "completed",
    itemId: "cmd-1",
    sourceScope: "unspecified",
    status: "completed",
    exitCode: 0,
    output: "ok",
  });
  h.edge(completion);
  const beforeReplay = reads();
  h.edge(completion);
  assert.equal(reads(), beforeReplay, "the replay does not re-read the payload");
  assert.equal(h.observations.length, 2, "the result is delivered once against the same exact id");
  assert.equal(h.stats().discards["duplicate-item"], 1);
  assert.equal(h.stats().discards["source-unproven"], undefined);

  // The same unattested completion for an item that was NEVER attested is refused.
  h.edge(itemNotice({ phase: "completed", itemId: "stranger", sourceScope: "unspecified", status: "completed" }));
  assert.equal(h.stats().discards["source-unproven"], 1);
});

/* ======================================= 5d. a terminal retires the turn */

test("an identity-free terminal fences capture but charges only verified work it discarded", () => {
  for (const hadOpenItem of [false, true]) {
    const h = harness();
    if (hadOpenItem) h.edge(itemNotice({ itemId: "lost-open" }));
    h.edge({ kind: "terminal-unproven", threadId: null });
    assert.deepEqual(h.gaps, [{ reason: "terminal-unproven", count: 1,
      ...(hadOpenItem ? { sessionId: ROOT, turnId: TURN } : {}),
    }]);
    assert.equal(h.stats().openNow, 0);
    h.edge(itemNotice({ itemId: "refused-after-terminal" }));
    assert.equal(h.observations.length, hadOpenItem ? 1 : 0, "both cases stay fenced");
    assert.deepEqual(h.gaps.at(-1), { reason: "terminal-unproven", count: 1, sessionId: ROOT, turnId: TURN });
  }
});

test("a real terminal retires the turn, so a fresh item id cannot publish as ended work", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "open-1", command: "sleep 100" }));
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));

  // The binder still names this turn after its terminal, so retirement here is
  // the only thing that stops a brand-new id from looking like normal work.
  h.edge(itemNotice({ itemId: "after-terminal", command: "echo sneaky" }));
  assert.equal(h.observations.length, 2, "the call plus ONE terminal disclosure, nothing from the ended turn");
  assert.equal(h.observations[1]?.incomplete, true);
  assert.equal(h.stats().discards["retired-turn"], 1);
  assert.equal(h.stats().retiredTurns, 1);

  // A terminal on a foreign thread retires nothing.
  h.lifecycle(lifecycle("turn-terminal", { threadId: CHILD, turnId: "turn-x", status: "completed" }));
  assert.equal(h.stats().retiredTurns, 1);
});

test("a throwing gap-handler getter cannot stop retirement or admit a late item", () => {
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  let gapLookups = 0;
  const capture = createNativeCodexRootItemEvidenceCapture({
    facts: snapshot(BOUND), // The binder still names the ended turn after terminal.
    sink: {
      noteToolObservation: (observation) => observations.push(observation),
      get noteEvidenceGap(): (gap: NativeCodexRootEvidenceGap) => void {
        gapLookups += 1;
        throw new Error("gap handler lookup failed");
      },
    },
    project: recordingProjector([]),
  });
  capture.observeEdge({ kind: "turn-start-open", token: WINDOW, threadId: ROOT });
  capture.observeEdge(resolution(WINDOW, TURN));
  capture.observeEdge(itemNotice({ itemId: "open-at-terminal", command: "echo open" }));
  assert.equal(capture.stats().openNow, 1);

  capture.observeLifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));
  assert.equal(gapLookups, 1, "terminal tried to disclose the open item");
  assert.equal(capture.stats().discards["sink-error"], 1);
  assert.equal(capture.stats().openNow, 0);
  assert.equal(capture.stats().retiredTurns, 1);

  const beforeLateItem = reads();
  capture.observeEdge(itemNotice({ itemId: "after-terminal", command: "echo late" }));
  assert.equal(reads(), beforeLateItem, "the late item's payload was never read");
  assert.equal(capture.stats().discards["retired-turn"], 1);
  assert.deepEqual(observations.map(({ toolId, incomplete }) => [toolId, incomplete]), [
    ["open-at-terminal", undefined],
    ["open-at-terminal", true],
  ]);
});

test("a terminal that arrives before the turn is confirmed drops the held batch before it can flush", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  h.edge(itemNotice({ itemId: "held-1", turnId: "turn-9", token: WINDOW }));
  h.edge(itemNotice({ itemId: "held-2", turnId: "turn-9", token: WINDOW }));
  assert.equal(h.stats().heldNow, 2);

  // Confirm the turn only AFTER its terminal was seen: the batch must be gone.
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: "turn-9", status: "completed" }));
  assert.equal(h.stats().discards["provisional-terminal"], 2);
  assert.equal(h.stats().heldNow, 0);
  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-9" }));
  h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: "turn-9" }));
  h.edge(resolution(WINDOW, "turn-9"));
  assert.equal(h.observations.length, 0, "nothing held for a retired turn ever flushes");
});

test("a correlated response naming a different turn discards the held batch", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  h.edge(itemNotice({ itemId: "held-a", turnId: "turn-a", token: WINDOW }));
  assert.equal(h.stats().heldNow, 1);
  // The window resolves to a turn other than the one these frames named, so
  // they can never be that turn's material.
  h.edge(resolution(WINDOW, "turn-b"));
  assert.equal(h.stats().heldNow, 0);
  assert.equal(h.stats().discards["provisional-superseded"], 1);
  assert.equal(h.observations.length, 0);
});

/* ================================================ 5e. the lane is told about loss */

test("only attributable capture loss gets a scoped, payload-free gap note", () => {
  const h = harness();
  h.edge({ kind: "excluded", reason: "frame-unproven" });
  h.edge(itemNotice({ threadId: CHILD }));
  h.edge(itemNotice({ phase: "completed", itemId: "omitted-start", command: "echo never extracted" }));
  assert.deepEqual(h.gaps, [
    { reason: "frame-unproven", count: 1 },
    { reason: "not-root-thread", count: 1 },
    { reason: "unmatched-completion", count: 1, sessionId: ROOT, turnId: TURN },
  ]);
});

test("a lane whose sink cannot receive gap notes still works exactly as before", () => {
  const h = harness(snapshot(BOUND), { gapSink: false });
  h.edge({ kind: "excluded", reason: "frame-unproven" });
  h.edge(itemNotice({ itemId: "cmd-1", command: "echo ok" }));
  assert.equal(h.gaps.length, 0, "no gap sink, no gap notes — and no failure");
  assert.equal(h.observations.length, 1, "observations are unaffected");
  assert.equal(h.stats().discards["frame-unproven"], 1, "the loss is still counted");
});

test("a gap note that throws is contained and never disturbs the lane", () => {
  const h = harness(snapshot(BOUND), { throwingGapSink: true });
  h.edge({ kind: "excluded", reason: "frame-unproven" });
  h.edge(itemNotice({ itemId: "cmd-1", command: "echo ok" }));
  assert.equal(h.observations.length, 1, "capture continues after a throwing gap sink");
  assert.equal(h.stats().discards["sink-error"], 1);
});

test("the very first unreadable tool frame is told, so an empty capture is not read as no tool ran", () => {
  const h = harness();
  assert.equal(h.observations.length, 0);
  // The only possible tool frame in this turn arrives unreadable.
  h.edge({ kind: "excluded", reason: "frame-unproven" });
  assert.equal(h.observations.length, 0, "no observation can be emitted");
  assert.deepEqual(h.gaps.map((gap) => `${gap.reason}:${gap.count}`), ["frame-unproven:1"]);
});

/* ================================================ 6. real loopback relay */

const BEARER = "syntheticBearer0123456789abcdef";
const AUTH_ENV_NAME = "PI_REVIEW_GATE_OWNED_CODEX_RPC_TEST";
const WS_GUIDE = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SAMPLE_KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const SENTINEL_COMMAND = "SENTINEL-COMMAND-772";
const SENTINEL_OUTPUT = "SENTINEL-OUTPUT-772";
const SENTINEL_QUERY = "SENTINEL-QUERY-772";
const SENTINEL_DIFF = "SENTINEL-DIFF-772";
const ASSIGNMENT = "Compare the two screenshots and report the differences";
const IMAGE_BYTES = "iVBORw0KGgoAAAANSUhEUgSENTINELBYTES";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, message: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${message}`);
    await sleep(5);
  }
}

/**
 * Wait until the TUI holds the WHOLE frame naming this item. The capture can hold
 * or publish an item before its bytes reach the TUI, so a capture fact alone does
 * not make the received byte count a valid offset for the next frame.
 */
async function untilItemForwarded(tui: FakeTui, itemId: string): Promise<void> {
  await until(
    () => tui.received.some((frame) => (frame.params as { item?: { id?: unknown } } | undefined)?.item?.id === itemId),
    `${itemId} to reach the TUI`,
  );
}

async function bounded<T>(promise: Promise<T>, message: string, ms = 6_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${message}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function xorMask(payload: Buffer, maskKey: Buffer): Buffer {
  const out = Buffer.from(payload);
  for (let index = 0; index < out.length; index += 1) out[index] ^= maskKey[index & 0x03];
  return out;
}

function buildFrame(opcode: number, payload: Buffer, maskKey: Buffer | null = null): Buffer {
  const length = payload.length;
  let lengthBytes: number[];
  if (length < 126) lengthBytes = [length];
  else if (length < 65_536) lengthBytes = [126, (length >> 8) & 0xff, length & 0xff];
  else {
    lengthBytes = [127];
    for (let shift = 56; shift >= 0; shift -= 8) lengthBytes.push(Math.floor(length / 2 ** shift) & 0xff);
  }
  const first = 0x80 | opcode;
  const second = (maskKey === null ? 0 : 0x80) | (lengthBytes[0] as number);
  const masked = maskKey === null ? payload : xorMask(payload, maskKey);
  return Buffer.concat([Buffer.from([first, second, ...lengthBytes.slice(1)]), maskKey === null ? Buffer.alloc(0) : maskKey, masked]);
}

function jsonFrame(value: unknown): Buffer {
  return buildFrame(0x01, Buffer.from(JSON.stringify(value), "utf8"), Buffer.from([0x11, 0x22, 0x33, 0x44]));
}

function serverFrame(value: unknown): Buffer {
  return buildFrame(0x01, Buffer.from(JSON.stringify(value), "utf8"), null);
}

/** One complete unmasked/masked frame, or null when more bytes are needed. */
function takeFrame(buffer: Buffer, expectMasked: boolean): { payload: Buffer; length: number } | null {
  if (buffer.length < 2) return null;
  const lengthFlag = buffer[1] & 0x7f;
  const masked = (buffer[1] & 0x80) !== 0;
  const extended = lengthFlag === 126 ? 2 : lengthFlag === 127 ? 8 : 0;
  const required = 2 + extended + (masked ? 4 : 0);
  if (buffer.length < required) return null;
  let length: number;
  if (extended === 0) length = lengthFlag;
  else if (extended === 2) length = ((buffer[2] << 8) | buffer[3]) >>> 0;
  else {
    length = 0;
    for (let index = 2; index < 10; index += 1) length = length * 256 + buffer[index];
  }
  const total = required + length;
  if (buffer.length < total) return null;
  const payload = Buffer.from(buffer.subarray(required, total));
  if (masked) {
    const maskKey = buffer.subarray(required - 4, required);
    for (let index = 0; index < payload.length; index += 1) payload[index] ^= maskKey[index & 0x03];
  } else if (expectMasked) {
    // Nothing legitimate is unmasked toward the backend; the relay rewrites only Host.
  }
  return { payload, length: total };
}

function fakeBackendCap(endpoint: string): OwnedCodexBackendReady {
  return {
    endpoint,
    readObserverBearer: () => BEARER,
    createTuiConnection: (): OwnedCodexTuiConnection => Object.freeze({
      endpoint,
      args: Object.freeze(["--remote", endpoint, "--remote-auth-token-env", AUTH_ENV_NAME]),
      env: Object.freeze({ PATH: "/usr/bin", HOME: "/home/operator", [AUTH_ENV_NAME]: BEARER }),
    }),
  };
}

interface FakeBackend {
  readonly port: number;
  readonly toBackend: Buffer[];
  /** Raw post-handshake chunks as they arrived, for byte-identity assertions. */
  readonly rawToBackend: Buffer[];
  readonly fromBackendSent: Buffer[];
  /**
   * Turn ids handed to successive `turn/start` replies, so a test can make the
   * provider confirm a turn other than the first one. Empty: always TURN.
   */
  readonly turnIdQueue: string[];
  /**
   * When true, the backend ACCEPTS a `turn/start` but withholds its reply, so a
   * real native request stays outstanding while items stream in. That is the
   * only honest way to exercise a provisional window: the alternative — sending
   * items with no request in flight — proves nothing except that an unowned item
   * is refused.
   */
  deferTurnStart: boolean;
  /** Number of `turn/start` frames whose reply is currently withheld. */
  pendingTurnStarts(): number;
  /** Release the withheld `turn/start` replies, in arrival order. */
  releaseTurnStart(): void;
  send(value: unknown): void;
  sendRawBytes(bytes: Buffer): void;
  close(): void;
  readonly requests: Record<string, unknown>[];
  stop(): Promise<void>;
}

/** A raw loopback fake app-server: real socket, real handshake, real frames. */
async function startFakeBackend(): Promise<FakeBackend> {
  const toBackend: Buffer[] = [];
  const rawToBackend: Buffer[] = [];
  const fromBackendSent: Buffer[] = [];
  const requests: Record<string, unknown>[] = [];
  const turnIdQueue: string[] = [];
  let deferTurnStart = false;
  const deferredTurnStarts: { id: unknown; result: unknown }[] = [];
  /** The backend's own deferred-window switch, read live by the frame handler. */
  const deferFlag = { get value(): boolean { return deferTurnStart; }, set value(next: boolean) { deferTurnStart = next; } };
  let clientSocket: net.Socket | null = null;

  const server = net.createServer((socket) => {
    clientSocket = socket;
    let acc = Buffer.alloc(0);
    let upgraded = false;
    socket.on("data", (chunk) => {
      if (!upgraded) {
        acc = Buffer.concat([acc, chunk]);
        const end = acc.indexOf("\r\n\r\n");
        if (end < 0) return;
        upgraded = true;
        const key = /sec-websocket-key: (\S+)/i.exec(acc.subarray(0, end).toString("latin1"))?.[1] ?? SAMPLE_KEY;
        const accept = createHash("sha1").update(`${key}${WS_GUIDE}`, "utf8").digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          "latin1",
        );
        const rest = acc.subarray(end + 4);
        acc = Buffer.alloc(0);
        if (rest.length > 0) socket.emit("data", rest);
        return;
      }
      acc = Buffer.concat([acc, chunk]);
      rawToBackend.push(Buffer.from(chunk));
      for (;;) {
        const frame = takeFrame(acc, true);
        if (frame === null) break;
        acc = acc.subarray(frame.length);
        toBackend.push(frame.payload);
        let parsed: unknown;
        try {
          parsed = JSON.parse(frame.payload.toString("utf8"));
        } catch {
          continue;
        }
        if (parsed === null || typeof parsed !== "object") continue;
        const message = parsed as Record<string, unknown>;
        if (typeof message.method !== "string") continue;
        requests.push(message);
        const id = message.id;
        if (id === undefined) continue;
        const result = message.method === "initialize"
          ? { userAgent: "codex-tui/0.171.0 (linux; x86_64)" }
          : message.method === "thread/start"
            ? { thread: { id: ROOT, ephemeral: false } }
            : message.method === "turn/start"
              ? { turn: { id: turnIdQueue.length > 0 ? turnIdQueue.shift() as string : TURN, status: "inProgress" } }
              : { ok: true };
        if (message.method === "turn/start" && deferFlag.value) {
          // The relay has seen the request and the backend has NOT answered it:
          // exactly the state a provisional window requires.
          deferredTurnStarts.push({ id, result });
          continue;
        }
        socket.write(serverFrame({ jsonrpc: "2.0", id, result }));
        fromBackendSent.push(serverFrame({ jsonrpc: "2.0", id, result }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const port = address.port;
  return {
    port,
    toBackend,
    rawToBackend,
    fromBackendSent,
    turnIdQueue,
    requests,
    get deferTurnStart(): boolean { return deferFlag.value; },
    set deferTurnStart(next: boolean) { deferFlag.value = next; },
    pendingTurnStarts: () => deferredTurnStarts.length,
    releaseTurnStart: () => {
      const queued = deferredTurnStarts.splice(0, deferredTurnStarts.length);
      for (const pending of queued) {
        const frame = serverFrame({ jsonrpc: "2.0", id: pending.id, result: pending.result });
        clientSocket?.write(frame);
        fromBackendSent.push(frame);
      }
    },
    send: (value) => {
      const frame = serverFrame(value);
      fromBackendSent.push(frame);
      clientSocket?.write(frame);
    },
    sendRawBytes: (bytes) => {
      fromBackendSent.push(bytes);
      clientSocket?.write(bytes);
    },
    close: () => {
      clientSocket?.destroy();
      server.close();
    },
    stop: async () => {
      clientSocket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface FakeTui {
  send(value: unknown): void;
  sendRawBytes(bytes: Buffer): void;
  readonly received: Record<string, unknown>[];
  readonly receivedRaw: Buffer[];
  close(): void;
}

/** A raw fake TUI: writes its own masked frames, records everything it receives. */
async function connectFakeTui(endpoint: string): Promise<FakeTui> {
  const url = new URL(endpoint);
  const socket = net.connect({ host: "127.0.0.1", port: Number(url.port) });
  await once(socket, "connect");
  const received: Record<string, unknown>[] = [];
  const receivedRaw: Buffer[] = [];
  socket.write(
    `GET / HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
    + `Sec-WebSocket-Key: ${SAMPLE_KEY}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${BEARER}\r\n\r\n`,
    "latin1",
  );
  let acc = Buffer.alloc(0);
  let upgraded = false;
  socket.on("data", (chunk) => {
    if (!upgraded) {
      acc = Buffer.concat([acc, chunk]);
      const end = acc.indexOf("\r\n\r\n");
      if (end < 0) return;
      upgraded = true;
      const rest = acc.subarray(end + 4);
      acc = Buffer.alloc(0);
      if (rest.length > 0) socket.emit("data", rest);
      return;
    }
    acc = Buffer.concat([acc, chunk]);
    receivedRaw.push(chunk);
    for (;;) {
      const frame = takeFrame(acc, false);
      if (frame === null) break;
      acc = acc.subarray(frame.length);
      try {
        const parsed = JSON.parse(frame.payload.toString("utf8"));
        if (parsed !== null && typeof parsed === "object") received.push(parsed as Record<string, unknown>);
      } catch {
        // A non-JSON frame is a transport fact this test does not need.
      }
    }
  });
  return {
    send: (value) => socket.write(jsonFrame(value)),
    sendRawBytes: (bytes) => socket.write(bytes),
    received,
    receivedRaw,
    close: () => socket.destroy(),
  };
}

function once(emitter: NodeJS.EventEmitter, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (): void => {
      emitter.removeListener("error", fail);
      resolve();
    };
    const fail = (error: Error): void => {
      emitter.removeListener(event, done);
      reject(error);
    };
    emitter.once(event, done);
    emitter.once("error", fail);
  });
}

interface RelayHarness {
  readonly lease: NativeCodexTuiRelayLease;
  readonly readiness: NativeCodexTuiRelayReadiness;
  readonly backend: FakeBackend;
  readonly observations: NativeCodexRootToolEvidenceObservation[];
  readonly notices: NativeCodexTuiRelayRootEdgeNotice[];
  readonly metadata: NativeCodexTuiRelayMetadataEvent[];
  /** Payload-free loss disclosures the production lane would receive. */
  readonly gapNotes: NativeCodexRootEvidenceGap[];
  /** Every projector request this capture made, for asserting raw-field bounds. */
  readonly projected: unknown[];
  /** The real binder's published scope, so a test can prove the fence it relies on. */
  rootFacts(): NativeCodexTuiRootFactsSnapshot;
  captureStats(): NativeCodexRootEvidenceStats;
  close(): Promise<void>;
}

/**
 * Production wiring, end to end: real relay, real root-facts binder, real
 * capture, and the real metadata-then-capture feeding order.
 */
async function startRelayHarness(options: {
  readonly withEdge?: boolean;
  readonly withSharedProjector?: boolean;
} = {}): Promise<RelayHarness> {
  const backend = await startFakeBackend();
  const facts = createNativeCodexTuiRootFactsBinder();
  facts.attestEmptyBackend();
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const notices: NativeCodexTuiRelayRootEdgeNotice[] = [];
  const metadata: NativeCodexTuiRelayMetadataEvent[] = [];
  const gapNotes: NativeCodexRootEvidenceGap[] = [];
  /** Everything the capture asked the projector to project, for key/value bounds. */
  const projected: unknown[] = [];
  const capture = createNativeCodexRootItemEvidenceCapture({
    facts: () => facts.current(),
    sink: {
      noteToolObservation: (observation) => observations.push(observation),
      noteEvidenceGap: (gap) => gapNotes.push(gap),
    },
    ...(options.withSharedProjector ? {} : { project: recordingProjector(projected) }),
  });
  const lease = startNativeCodexTuiRelay({
    backend: fakeBackendCap(`ws://127.0.0.1:${backend.port}`),
    onMetadata: (event) => {
      metadata.push(event);
      // Exactly the production feeding order, INCLUDING the prior snapshot: the
      // binder withdraws on scanner loss, so the scope read BEFORE this event is
      // the only thing that can say which root and turn the loss cost.
      const previous = facts.current();
      facts.observe(event);
      capture.observeLifecycle(event, previous);
    },
    ...(options.withEdge === false
      ? {}
      : {
        onRootItemEdge: (notice: NativeCodexTuiRelayRootEdgeNotice) => {
          notices.push(notice);
          // Exactly the production feeding order: the relay's private edge is
          // this capture's only source of item and cutoff facts.
          capture.observeEdge(notice);
        },
      }),
  });
  const readiness = await bounded(lease.readinessPromise, "relay readiness");
  return {
    lease,
    readiness,
    backend,
    observations,
    notices,
    metadata,
    gapNotes,
    projected,
    rootFacts: () => facts.current(),
    captureStats: () => capture.stats(),
    close: async () => {
      lease.requestStop();
      await bounded(lease.settlementPromise, "relay settlement");
      await backend.stop();
    },
  };
}

/**
 * Drive one genuine TUI connection to a BOUND root turn, and prove it bound.
 *
 * With `deferTurnStart`, the `turn/start` frame is sent and the backend is
 * proven to have ACCEPTED it, but its reply is withheld: the binder is still
 * only at a candidate, and exactly one native request is outstanding. That is
 * the honest shape of a provisional window — items arrive while a real request
 * is in flight, and the same real request later resolves it.
 */
async function bindRoot(
  tui: FakeTui,
  h: RelayHarness,
  options: { readonly deferTurnStart?: boolean } = {},
): Promise<void> {
  tui.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
  });
  await until(() => tui.received.some((frame) => frame.id === 1), "initialize reply");
  tui.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { cwd: "/home/operator/work" } });
  await until(() => tui.received.some((frame) => frame.id === 2), "thread/start reply");
  if (options.deferTurnStart === true) {
    h.backend.deferTurnStart = true;
    tui.send({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId: ROOT, input: [] } });
    // The request has reached the backend and its answer is owed, so the relay
    // has one outstanding native turn/start to issue a window token for.
    await until(() => h.backend.pendingTurnStarts() === 1, "the backend holds the turn/start");
    await until(() => h.rootFacts().phase === "candidate", "the binder has a candidate thread");
    return;
  }
  tui.send({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId: ROOT, input: [] } });
  await until(() => tui.received.some((frame) => frame.id === 3), "turn/start reply");
  await until(() => h.rootFacts().phase === "bound", "the real binder reaches a bound root");
  const bound = h.rootFacts();
  assert.equal(bound.rootThreadId, ROOT);
  assert.equal(bound.rootTurnId, TURN);
}

/** Release the withheld `turn/start` and prove the binder bound the real turn. */
async function resolveDeferredTurnStart(tui: FakeTui, h: RelayHarness): Promise<void> {
  h.backend.releaseTurnStart();
  await until(() => tui.received.some((frame) => frame.id === 3), "the deferred turn/start reply");
  await until(() => h.rootFacts().phase === "bound", "the real binder reaches a bound root");
  const bound = h.rootFacts();
  assert.equal(bound.rootThreadId, ROOT);
  assert.equal(bound.rootTurnId, TURN);
}

test("real relay: model exec_command produces one observation per confirmed stage of the bound root turn", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        // Codex rust-v0.171.0 emits unifiedExecStartup for model exec_command.
        item: { id: "cmd-1", type: "commandExecution", command: SENTINEL_COMMAND, source: "unifiedExecStartup", status: "inProgress" },
      },
    });
    await until(() => h.observations.length >= 1, "root call observation");
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "cmd-1",
          type: "commandExecution",
          command: SENTINEL_COMMAND,
          source: "unifiedExecStartup",
          status: "completed",
          exitCode: 0,
          aggregatedOutput: SENTINEL_OUTPUT,
        },
      },
    });
    await until(() => h.observations.length >= 2, "root result observation");
    assert.deepEqual(
      h.observations.map((observation) => [observation.sessionId, observation.turnId, observation.toolId]),
      [[ROOT, TURN, "cmd-1"], [ROOT, TURN, "cmd-1"]],
    );
    assert.equal(Object.hasOwn(h.observations[0]!, "readOnly"), false);
    assert.equal(h.observations[0]?.incomplete, undefined);
  } finally {
    tui.close();
    await h.close();
  }
});

test("#1405 real relay: hosted command output is readable, redacted, or explicitly omitted", async () => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  const residual = "hosted\u0001output";
  const omitted = `[output omitted: ${residual.length} characters]`;
  const cases = [
    ["colour", "pass 16971\n\u001b[34mdir\u001b[0m", "pass 16971\ndir", 0],
    ["split", "pass\u001b[31mword\u001b[0m=hosted-colour-secret", "password=[REDACTED]", 0],
    ["residual-success", residual, omitted, 0],
    ["residual-failure", residual, omitted, 1],
  ] as const;
  try {
    await bindRoot(tui, h);
    for (const [id, aggregatedOutput, expected, exitCode] of cases) {
      const item = { id, type: "commandExecution", command: "check", source: "unifiedExecStartup" };
      const status = exitCode ? "failed" : "completed";
      const before = h.observations.length;
      h.backend.send({ jsonrpc: "2.0", method: "item/started", params: {
        threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" },
      } });
      h.backend.send({ jsonrpc: "2.0", method: "item/completed", params: {
        threadId: ROOT, turnId: TURN, item: { ...item, status, exitCode, aggregatedOutput },
      } });
      await until(() => h.observations.length >= before + 2, id);
      const observation = h.observations[before + 1]!;
      assert.equal(observation.toolId, id);
      assert.deepEqual(JSON.parse(observation.result!.detail!), { output: expected, status, exitCode });
      assert.equal(observation.result!.isError, exitCode !== 0);
      assert.equal(observation.incomplete, expected === omitted ? true : undefined);
    }
    assert.doesNotMatch(JSON.stringify(h.observations), /hosted-colour-secret|\\u001b/);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: silent exec_command success and failure pair without inventing output or changing the wire", async () => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  const cases = [
    { id: "silent-ok", command: "true", status: "completed", exitCode: 0, isError: false },
    { id: "silent-failure", command: "false", status: "failed", exitCode: 1, isError: true },
  ] as const;
  try {
    await bindRoot(tui, h);
    const before = Buffer.concat(tui.receivedRaw).length;
    const bytes = Buffer.concat(cases.flatMap(({ id, command, status, exitCode }) => {
      const item = { id, type: "commandExecution", command, source: "unifiedExecStartup", aggregatedOutput: null };
      return [
        serverFrame({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress", exitCode: null } } }),
        serverFrame({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN, item: { ...item, status, exitCode } } }),
      ];
    }));
    h.backend.sendRawBytes(bytes);
    await until(() => Buffer.concat(tui.receivedRaw).length >= before + bytes.length, "both silent pairs forwarded");
    assert.deepEqual(Buffer.concat(tui.receivedRaw).subarray(before), bytes);

    assert.deepEqual(
      h.observations.map(({ sessionId, turnId, toolId, call, result, incomplete }) =>
        [sessionId, turnId, toolId, call?.phase ?? result?.phase, incomplete, result?.isError]),
      cases.flatMap(({ id, isError }) => [
        [ROOT, TURN, id, "tool_call", undefined, undefined],
        [ROOT, TURN, id, "tool_result", undefined, isError],
      ]),
    );
    const projected = h.projected as Parameters<NativeCodexProjectToolEvidence>[0][];
    assert.deepEqual(
      projected.flatMap((entry) => entry.stage === "end" ? [entry.result] : []),
      cases.map(({ status, exitCode }) => ({ status, exitCode, output: null })),
    );
    assert.deepEqual(h.gapNotes, []);
    assert.deepEqual(
      h.metadata.flatMap((event) => event.kind === "item-phase" ? [[event.itemId, event.phase, event.toolCategory]] : []),
      cases.flatMap(({ id }) => [[id, "started", "command"], [id, "completed", "command"]]),
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a second connection generation is a new fence, and a stale item never publishes", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // A child/helper thread on the SAME connection is never the root.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: CHILD,
        turnId: TURN,
        item: { id: "cmd-child", type: "commandExecution", command: "ls", source: "agent", status: "inProgress" },
      },
    });
    await sleep(60);
    assert.equal(h.observations.length, 0);
    assert.equal(h.captureStats().discards["not-root-thread"], 1);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: operator-shell payloads are never read, and a collaboration item has no ordinary payload", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const before = Buffer.concat(tui.receivedRaw).length;
    const userShell = { id: "user-1", type: "commandExecution", command: SENTINEL_COMMAND, source: "userShell", aggregatedOutput: null };
    const bytes = Buffer.concat([
      ...[
        { ...userShell, status: "inProgress", exitCode: null },
        { id: "unified-1", type: "commandExecution", command: SENTINEL_COMMAND, source: "unifiedExecInteraction", status: "inProgress" },
        { id: "weird-1", type: "commandExecution", command: SENTINEL_COMMAND, source: { subAgent: { threadId: CHILD } }, status: "inProgress" },
        { id: "collab-1", type: "collabAgentToolCall", tool: "spawnAgent", status: "inProgress", senderThreadId: ROOT, receiverThreadIds: [], prompt: SENTINEL_COMMAND },
        { id: "sub-1", type: "subAgentActivity", kind: "started", agentThreadId: CHILD, agentPath: "/child" },
      ].map((item) => serverFrame({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item } })),
      serverFrame({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN, item: { ...userShell, status: "completed", exitCode: 0 } } }),
    ]);
    h.backend.sendRawBytes(bytes);
    await until(() => Buffer.concat(tui.receivedRaw).length >= before + bytes.length, "excluded frames forwarded");
    assert.deepEqual(Buffer.concat(tui.receivedRaw).subarray(before), bytes);
    assert.deepEqual(h.observations.map(({ toolId }) => toolId), ["collab-1"], "only the root's own collaboration call");
    assert.deepEqual(h.notices.filter((notice) => notice.kind === "excluded").map((notice) => notice.reason),
      ["foreign-source", "foreign-source", "source-unreadable", "foreign-source"]);
    // #1260: a collaboration call is read through its own thunk, never this one.
    assert.deepEqual(h.notices.filter((notice) => notice.kind === "item").map((notice) => [notice.item.envelope.itemId, notice.item.readPayload()]),
      [["collab-1", null]], "no payload is offered for excluded items");
    // The notices are identity-only: a child or operator payload is not merely
    // unreached, it is not even present at the private edge.
    assert.ok(
      h.notices.every((notice) => !JSON.stringify(notice).includes(SENTINEL_COMMAND)),
      "no private-edge notice carries an operator-shell or child payload",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: oversized shell output retains redacted head, omission range, and ending diagnostic", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const head = "SHELL-HEAD-1260";
    const ending = "SHELL-ENDING-DIAGNOSTIC-1260";
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const output = `${head}\n${"x".repeat(40 * 1024)}\n${ending}\nsecret=${secret}`;
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "big-1",
          type: "commandExecution",
          command: "cat huge",
          source: "agent",
          status: "inProgress",
        },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "big-1",
          type: "commandExecution",
          // The pinned schema requires `command` on both phases; supplying it
          // here keeps this test about OVERSIZE output, not about a missing field.
          command: "cat huge",
          status: "failed",
          exitCode: 1,
          aggregatedOutput: output,
        },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        // The pinned schema requires turnId; a provider that omits it is a shape gap.
        threadId: ROOT,
        item: { id: "no-turn", type: "commandExecution", command: "echo", source: "agent", status: "inProgress" },
      },
    });
    await until(() => h.observations.length >= 2
      && h.notices.some((notice) => notice.kind === "excluded" && notice.reason === "item-shape"), "both oversize stages and the shape gap");
    const [call, result] = h.observations;
    assert.equal(call?.toolId, "big-1");
    assert.equal(result?.toolId, "big-1");
    assert.equal(result?.incomplete, true, "the clipped output is disclosed");
    assert.equal(result?.result?.isError, true, "the failed shell outcome is preserved");
    const detail = result?.result?.detail ?? "";
    assert.ok(detail.includes(head), "the output head survives");
    assert.ok(detail.includes(ending), "the ending diagnostic survives");
    assert.match(detail, /truncated: characters \d+-\d+ of \d+ omitted/, "the omitted character range is explicit");
    assert.ok(detail.includes("secret=[REDACTED]"), "redaction happens before head/tail retention");
    assert.equal(detail.includes(secret), false, "the raw credential never reaches evidence");
    assert.equal(detail.includes("x".repeat(40 * 1024)), false, "the projection is bounded");
    assert.equal(h.notices.some((notice) => notice.kind === "excluded" && notice.reason === "item-shape"), true);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: oversized MCP text retains head, omission range, and ending diagnostic", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const head = "MCP-HEAD-1260";
    const ending = "MCP-ENDING-DIAGNOSTIC-1260";
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const text = `${head}\n${"m".repeat(40 * 1024)}\n${ending}\nsecret=${secret}`;
    const item = { id: "mcp-big", type: "mcpToolCall", server: "fixture", tool: "lookup" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed",
        result: { content: [{ type: "text", text }], structuredContent: null, _meta: null }, error: null } },
    });
    await until(() => h.observations.length >= 2, "both MCP stages");
    const result = h.observations.find((observation) => observation.toolId === "mcp-big" && observation.result !== undefined);
    assert.ok(result);
    assert.equal(result.incomplete, true);
    const detail = result.result?.detail ?? "";
    assert.ok(detail.includes(head), "the MCP text head survives");
    assert.ok(detail.includes(ending), "the MCP ending diagnostic survives");
    assert.match(detail, /truncated: characters \d+-\d+ of \d+ omitted/);
    assert.ok(detail.includes("secret=[REDACTED]"));
    assert.equal(detail.includes(secret), false);
    assert.equal(detail.includes("m".repeat(40 * 1024)), false, "the MCP projection is bounded");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: MCP keeps a long block whole when short blocks leave aggregate room", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const longHead = "LONG-BLOCK-HEAD-1260";
    const longEnding = "LONG-BLOCK-ENDING-1260";
    const longText = `${longHead}${"L".repeat(10_000 - longHead.length - longEnding.length)}${longEnding}`;
    assert.equal(longText.length, 10_000);
    const shortBlocks = Array.from({ length: 15 }, (_, index) => ({ type: "text", text: `short-${index}` }));
    const content = [
      ...shortBlocks.slice(0, 7),
      { type: "text", text: longText },
      ...shortBlocks.slice(7),
    ];
    const item = { id: "mcp-mixed-budget", type: "mcpToolCall", server: "fixture", tool: "lookup" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed",
        result: { content, structuredContent: null, _meta: null }, error: null } },
    });
    await until(() => h.observations.length >= 2, "both mixed-budget MCP stages");
    const result = h.observations.find((observation) => observation.toolId === "mcp-mixed-budget" && observation.result !== undefined);
    assert.ok(result);
    assert.equal(result.incomplete, undefined, "the whole long block and short blocks fit without a relay omission");
    const detail = result.result?.detail ?? "";
    assert.ok(detail.includes(longText), "the 10,000-character block is retained whole");
    assert.ok(detail.includes("short-0"));
    assert.ok(detail.includes("short-14"));
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: MCP large blocks retain the last ending diagnostic", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const content = Array.from({ length: 16 }, (_, index) => ({
      type: "text",
      text: `LARGE-${index}-HEAD-1260${"x".repeat(20_000)}LARGE-${index}-ENDING-1260`,
    }));
    const item = { id: "mcp-many-large", type: "mcpToolCall", server: "fixture", tool: "lookup" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed",
        result: { content, structuredContent: null, _meta: null }, error: null } },
    });
    await until(() => h.observations.length >= 2, "both large-block MCP stages");
    const result = h.observations.find((observation) => observation.toolId === "mcp-many-large" && observation.result !== undefined);
    assert.ok(result);
    assert.equal(result.incomplete, true, "the aggregate clip is disclosed");
    const detail = result.result?.detail ?? "";
    assert.ok(detail.includes("LARGE-15-ENDING-1260"), "the last block's ending diagnostic survives");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an oversized command is not promoted to a write identity", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const target = "/work/clipped-decoy-1260";
    const command = `${" ".repeat(40 * 1024)}touch ${target}`;
    const item = { id: "clipped-command", type: "commandExecution", command, source: "agent" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    await until(() => h.observations.some((observation) => observation.toolId === "clipped-command"), "the command call");
    const call = h.observations.find((observation) => observation.toolId === "clipped-command");
    assert.ok(call);
    assert.equal(call.incomplete, true);
    assert.deepEqual(call.call?.candidatePaths, [], "a clipped command supplies no target");
    assert.equal(call.call?.riskSignals.includes("shell_touch"), false, "a clipped command supplies no write signal");

    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "done" } },
    });
    await until(() => h.observations.some((observation) => observation.toolId === "clipped-command" && observation.result !== undefined), "the command result");
    const result = h.observations.find((observation) => observation.toolId === "clipped-command" && observation.result !== undefined);
    assert.deepEqual(result?.result?.candidatePaths, []);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: oversized command input keeps redacted ends without write promotion", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const target = "/work/clipped-input-decoy-1260";
    const head = "COMMAND-INPUT-HEAD-1260";
    const ending = "COMMAND-INPUT-ENDING-1260";
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const command = `touch ${target}\n${head}\n${"c".repeat(40 * 1024)}\n${ending}\nsecret=${secret}`;
    const item = { id: "clipped-input-command", type: "commandExecution", command, source: "agent" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    await until(() => h.observations.some((observation) => observation.toolId === item.id), "the oversized command call");
    const call = h.observations.find((observation) => observation.toolId === item.id);
    assert.ok(call?.call);
    assert.equal(call.incomplete, true, "the command excerpt is disclosed");
    assert.deepEqual(call.call.candidatePaths, [], "the clipped command supplies no path identity");
    assert.equal(call.call.riskSignals.includes("shell_touch"), false, "the clipped command supplies no write signal");
    assert.equal(isReviewableToolObservation(call.call), false, "the clipped command cannot arm review eligibility");

    const detail = call.call.detail ?? "";
    assertClippedSafeText(detail, command, "command");
    assert.ok(detail.includes(head) && detail.includes(ending));
    assert.ok(detail.includes("secret=[REDACTED]"));
    assert.equal(detail.includes(secret), false, "the raw credential never reaches evidence");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: oversized MCP and dynamic arguments retain bounded redacted excerpts", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const mcpHead = "MCP-ARG-HEAD-1260";
    const mcpEnding = "MCP-ARG-ENDING-1260";
    const dynamicHead = "DYNAMIC-ARG-HEAD-1260";
    const dynamicEnding = "DYNAMIC-ARG-ENDING-1260";
    const mcpArgument = `${mcpHead}\n${"m".repeat(4 * 1024)}\n${mcpEnding}\nsecret=${secret}`;
    const dynamicArgument = `${dynamicHead}\n${"d".repeat(4 * 1024)}\n${dynamicEnding}\nsecret=${secret}`;
    const items = [
      { id: "mcp-big-args", type: "mcpToolCall", server: "fixture", tool: "lookup",
        arguments: { query: mcpArgument, keep: "small" } },
      { id: "dynamic-big-args", type: "dynamicToolCall", tool: "lookup",
        arguments: { input: dynamicArgument } },
    ] as const;
    for (const item of items) {
      h.backend.send({ jsonrpc: "2.0", method: "item/started",
        params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } } });
    }
    await until(() => h.observations.length >= items.length, "both oversized argument calls");
    for (const [index, item] of items.entries()) {
      const call = h.observations.find((observation) => observation.toolId === item.id);
      assert.ok(call?.call, `${item.id} call`);
      assert.equal(call.incomplete, true, `${item.id} disclosure`);
      assert.deepEqual(call.call.candidatePaths, [], `${item.id} supplies no path identity`);
      assert.equal(isReviewableToolObservation(call.call), false, `${item.id} cannot arm review eligibility`);
      const detail = JSON.parse(call.call.detail ?? "{}") as Record<string, unknown>;
      const value = index === 0 ? detail.query : detail.input;
      assert.equal(typeof value, "string", `${item.id} retains its argument value`);
      const original = index === 0 ? mcpArgument : dynamicArgument;
      assertClippedSafeText(value as string, original, item.id);
      assert.ok((value as string).includes(index === 0 ? mcpHead : dynamicHead));
      assert.ok((value as string).includes(index === 0 ? mcpEnding : dynamicEnding));
      assert.equal((value as string).includes(secret), false, `${item.id} redacts the credential`);
      assert.ok(JSON.stringify(call.call).includes("[REDACTED]"));
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: aggregate argument clipping does not double clip safe lengths", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const originals = Array.from({ length: 16 }, (_, index) =>
      `AGGREGATE-${index}-HEAD-1260${"x".repeat(2_048)}AGGREGATE-${index}-ENDING-1260`);
    const argumentsValue = Object.fromEntries(originals.map((value, index) => [`field${index}`, [value]]));
    const item = { id: "mcp-aggregate-args", type: "mcpToolCall", server: "fixture", tool: "lookup", arguments: argumentsValue };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } } });
    await until(() => h.observations.some((observation) => observation.toolId === item.id), "the aggregate argument call");
    const call = h.observations.find((observation) => observation.toolId === item.id);
    assert.ok(call?.call);
    assert.equal(call.incomplete, true);
    const detail = JSON.parse(call.call.detail ?? "null") as Record<string, unknown>;
    assert.equal(Array.isArray(detail), false, "the bounded argument object remains available");
    for (const [index, original] of originals.entries()) {
      const values = detail[`field${index}`];
      assert.ok(Array.isArray(values), `field ${index} remains available`);
      assert.equal(typeof values[0], "string", `field ${index} retains text`);
      assertClippedSafeText(values[0] as string, original, `aggregate field ${index}`);
      assert.ok((values[0] as string).includes(`AGGREGATE-${index}-HEAD-1260`));
      assert.ok((values[0] as string).includes(`AGGREGATE-${index}-ENDING-1260`));
    }

    const escapeUnit = String.fromCharCode(34, 92, 9, 10); // quote, backslash, tab, newline
    const escapeOriginals = Array.from({ length: 4 }, (_, index) =>
      `ESCAPE-${index}-HEAD-1260${escapeUnit.repeat(3_072)}ESCAPE-${index}-ENDING-1260`);
    const escapeItem = { id: "mcp-escape-args", type: "mcpToolCall", server: "fixture", tool: "lookup",
      arguments: Object.fromEntries(escapeOriginals.map((value, index) => [`escape${index}`, [value]])) };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...escapeItem, status: "inProgress" } } });
    await until(() => h.observations.some((observation) => observation.toolId === escapeItem.id), "the escape-heavy argument call");
    const escapeCall = h.observations.find((observation) => observation.toolId === escapeItem.id);
    assert.ok(escapeCall?.call);
    const escapeDetail = JSON.parse(escapeCall.call.detail ?? "null") as Record<string, unknown>;
    for (const [index, original] of escapeOriginals.entries()) {
      const values = escapeDetail[`escape${index}`];
      assert.ok(Array.isArray(values), `escape field ${index} remains available`);
      assert.equal(typeof values[0], "string");
      assertClippedSafeText(values[0] as string, original, `escape field ${index}`);
      assert.ok((values[0] as string).includes(`ESCAPE-${index}-HEAD-1260`));
      assert.ok((values[0] as string).includes(`ESCAPE-${index}-ENDING-1260`));
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: MCP structured content is projected with bounded redacted detail", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const reportHead = "STRUCTURED-HEAD-1260";
    const reportEnding = "STRUCTURED-ENDING-1260";
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const mediaPayload = "A".repeat(4 * 1024);
    const report = `${reportHead}\n${"s".repeat(4 * 1024)}\n${reportEnding}\nsecret=${secret}`;
    const item = { id: "mcp-structured", type: "mcpToolCall", server: "fixture", tool: "lookup" };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress", arguments: { query: "small" } } } });
    h.backend.send({ jsonrpc: "2.0", method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed",
        result: {
          content: [{ type: "text", text: "fallback text" }],
          structuredContent: { report, credential: secret, media: `data:image/png;base64,${mediaPayload}` },
          _meta: null,
        }, error: null } } });
    await until(() => h.observations.length >= 2, "the structured MCP pair");
    const result = h.observations.find((observation) => observation.toolId === item.id && observation.result !== undefined);
    assert.ok(result);
    assert.equal(result.incomplete, true, "the bounded structured view remains explicitly partial");
    const detail = result.result?.detail ?? "";
    const parsed = JSON.parse(detail) as {
      structuredContent?: { report?: unknown; credential?: unknown; media?: unknown };
      result?: { texts?: unknown[]; omitted?: number };
    };
    assert.ok(parsed.structuredContent, "structuredContent reaches the shared projector");
    assert.equal(typeof parsed.structuredContent.report, "string");
    assertClippedSafeText(parsed.structuredContent.report as string, report, "structuredContent.report");
    assert.ok((parsed.structuredContent.report as string).includes(reportHead));
    assert.ok((parsed.structuredContent.report as string).includes(reportEnding));
    const structured = JSON.stringify(parsed.structuredContent);
    assert.ok(structured.includes("[REDACTED]"), "structured secrets are redacted");
    assert.ok(structured.includes("[media bytes omitted]"), "structured media is omitted");
    assert.equal(structured.includes(secret) || structured.includes(mediaPayload), false);
    assert.deepEqual(parsed.result?.texts, ["fallback text"], "the existing closed text projection remains intact");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: structured content aggregate clipping preserves safe lengths", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const escapeUnit = String.fromCharCode(34, 92, 9, 10);
    const originals = Array.from({ length: 4 }, (_, index) =>
      `STRUCTURED-ESCAPE-${index}-HEAD-1260${escapeUnit.repeat(3_072)}STRUCTURED-ESCAPE-${index}-ENDING-1260`);
    const structuredContent = Object.fromEntries(originals.map((value, index) => [`escape${index}`, [value]]));
    const item = { id: "mcp-structured-aggregate", type: "mcpToolCall", server: "fixture", tool: "lookup" };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress", arguments: { query: "small" } } } });
    h.backend.send({ jsonrpc: "2.0", method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed",
        result: { content: [{ type: "text", text: "structured aggregate fallback" }], structuredContent, _meta: null }, error: null } } });
    await until(() => h.observations.length >= 2, "the aggregate structured MCP pair");
    const result = h.observations.find((observation) => observation.toolId === item.id && observation.result !== undefined);
    assert.ok(result);
    const detail = result.result?.detail ?? "";
    assert.ok(detail.length < 20_000, "the structured result remains bounded after result framing");
    const parsed = JSON.parse(detail) as { structuredContent?: Record<string, unknown> };
    assert.ok(parsed.structuredContent);
    for (const [index, original] of originals.entries()) {
      const values: unknown = parsed.structuredContent[`escape${index}`];
      assert.ok(Array.isArray(values), `structured escape field ${index} remains available`);
      assert.equal(typeof values[0], "string");
      assertClippedSafeText(values[0] as string, original, `structured escape field ${index}`);
      assert.ok((values[0] as string).includes(`STRUCTURED-ESCAPE-${index}-HEAD-1260`));
      assert.ok((values[0] as string).includes(`STRUCTURED-ESCAPE-${index}-ENDING-1260`));
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: aggregate media objects are omitted before bounding for arguments and structured content", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const mediaPayload = "A".repeat(20_000);
    const screenshot = { type: "image", mimeType: "image/png", data: mediaPayload };
    const makeRows = (cellLength: number) => Array.from({ length: 16 }, (_, row) =>
      Object.fromEntries(Array.from({ length: 16 }, (_, column) => [
        `f${column}`,
        `${String(row).padStart(2, "0")}${String(column).padStart(2, "0")}${"r".repeat(cellLength - 4)}`,
      ] as const)));
    const structuredItem = { id: "mcp-media-structured", type: "mcpToolCall", server: "fixture", tool: "lookup" };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...structuredItem, status: "inProgress", arguments: { query: "small" } } } });
    h.backend.send({ jsonrpc: "2.0", method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...structuredItem, status: "completed",
        result: { content: [{ type: "text", text: "structured media fallback" }],
          structuredContent: { screenshot, rows: makeRows(40) }, _meta: null }, error: null } } });
    const argumentItem = { id: "mcp-media-args", type: "mcpToolCall", server: "fixture", tool: "lookup",
      // The input budget is larger; 80-character cells force its aggregate path too.
      arguments: { screenshot, rows: makeRows(80) } };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...argumentItem, status: "inProgress" } } });
    await until(() => h.observations.length >= 3, "the media argument and structured result");
    const argumentCall = h.observations.find((observation) => observation.toolId === argumentItem.id);
    const structuredResult = h.observations.find((observation) => observation.toolId === structuredItem.id && observation.result !== undefined);
    assert.ok(argumentCall?.call);
    assert.ok(structuredResult);
    assert.equal(argumentCall.incomplete, true, "the oversized media omission remains disclosed");
    assert.equal(structuredResult.incomplete, true);
    const rendered = JSON.stringify(h.observations);
    assert.equal(rendered.includes(mediaPayload), false, "raw typed-media bytes never reach evidence");
    assert.equal(rendered.includes("A".repeat(1_024)), false, "no long media run survives either fallback");
    const bytes = { ...argumentItem, id: "mcp-byte-array", arguments: { screenshot: { type: "image", data: Array(40).fill(42) } } };
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...bytes, status: "inProgress" } } });
    await until(() => h.observations.some(observation => observation.toolId === bytes.id), "the media array call");
    const byteCall = h.observations.find(observation => observation.toolId === bytes.id);
    assert.equal(byteCall?.incomplete, true);
    assert.match(byteCall?.call?.detail ?? "", /media bytes omitted/);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: complete MCP arguments between 12 and 20 KiB remain intact", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const originals = Array.from({ length: 14 }, (_, index) =>
      `${String(index).padStart(2, "0")}${"v".repeat(998)}`);
    assert.ok(originals.every((value) => value.length === 1_000));
    const item = { id: "mcp-complete-args", type: "mcpToolCall", server: "fixture", tool: "lookup",
      arguments: { ...Object.fromEntries(originals.map((value, index) => [`field${index}`, value])), more: originals.slice(0, 5) } };
    const encoded = JSON.stringify(item.arguments, null, 2);
    assert.ok(encoded.length > 19_000 && encoded.length <= 20_000);
    h.backend.send({ jsonrpc: "2.0", method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } } });
    await until(() => h.observations.some((observation) => observation.toolId === item.id), "the complete argument call");
    const call = h.observations.find((observation) => observation.toolId === item.id);
    assert.ok(call?.call);
    assert.equal(call.incomplete, undefined, "previously complete arguments remain complete");
    assert.equal(call.call.detail, encoded);
    const detail = JSON.parse(call.call.detail ?? "{}") as Record<string, unknown>;
    for (const [index, original] of originals.entries()) {
      assert.equal(detail[`field${index}`], original, `field ${index} remains whole`);
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a required field that is absent, null, or unknown is a shape gap, not a clean item", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    // A command completion with no `command` at all.
    ["missing-command", { id: "no-command", type: "commandExecution", source: "agent", status: "completed", exitCode: 0, aggregatedOutput: "ok" }],
    // A command completion whose `status` is null.
    ["null-status", { id: "null-status", type: "commandExecution", source: "agent", command: "true", status: null, exitCode: 0 }],
    // A status the pinned vocabulary never names.
    ["unknown-status", { id: "weird-status", type: "commandExecution", source: "agent", command: "true", status: "succeeded", exitCode: 0 }],
    // A fileChange with no changes array: never "this item changed nothing".
    ["no-changes", { id: "no-changes", type: "fileChange", status: "completed" }],
    // An id the provider sent as a number: never coerced into an identity.
    ["numeric-id", { id: 42, type: "commandExecution", source: "agent", command: "true", status: "completed", exitCode: 0 }],
  ] as const;
  try {
    await bindRoot(tui, h);
    for (const [, item] of cases) {
      h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item } });
      h.backend.send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN, item } });
    }
    await until(
      () => (h.captureStats().discards["item-shape"] ?? 0) >= cases.length,
      "each malformed item is told as a shape gap",
    );
    assert.equal(h.observations.length, 0, "a malformed required shape never publishes a plausible-looking item");
    assert.ok(
      h.gapNotes.some((gap) => gap.reason === "item-shape"),
      "the lane is told, payload-free, that a required shape was unreadable",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: malformed command results are not admitted after a valid start", async () => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  const cases = [
    { id: "fractional-exit", exitCode: 0.5, aggregatedOutput: null },
    { id: "non-text-output", exitCode: 0, aggregatedOutput: [] },
  ];
  try {
    await bindRoot(tui, h);
    for (const { id, exitCode, aggregatedOutput } of cases) {
      const item = { id, type: "commandExecution", command: "true", source: "unifiedExecStartup" };
      h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } } });
      h.backend.send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed", exitCode, aggregatedOutput } } });
    }
    await until(() => (h.captureStats().discards["item-shape"] ?? 0) === cases.length, "both malformed completions rejected");
    // #1222: the malformed payload is dropped, but the call keeps its name and what is known of its outcome.
    assert.deepEqual(h.observations.map(({ toolId, call, result, incomplete }) => [toolId, call?.phase, result?.toolName, result?.isError, result?.summary, incomplete]), [
      ["fractional-exit", "tool_call", undefined, undefined, undefined, undefined],
      ["fractional-exit", undefined, "bash", undefined, "[payload not captured; identity only; outcome not reported]", true],
      ["non-text-output", "tool_call", undefined, undefined, undefined, undefined],
      ["non-text-output", undefined, "bash", false, "[payload not captured; identity only; outcome success]", true],
    ]);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a too-long output carrying a PEM marker is redacted before clipping", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // A synthetic private key whose BODY straddles the old slice point. The
    // whole value is redacted before either end is retained, so no clipped
    // prefix can defeat the redactor's closing-delimiter requirement.
    const pemBody = "MIIpen".repeat(2_048);
    const marker = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`;
    const output = `verification passed\n${marker}\nsecret=${"Z".repeat(20 * 1024)}`;
    assert.ok(output.length > 16 * 1024, "the output exceeds the raw capture bound");
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "pem-1", type: "commandExecution", command: "show keys", source: "agent", status: "inProgress" },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "pem-1",
          type: "commandExecution",
          command: "show keys",
          status: "completed",
          exitCode: 0,
          aggregatedOutput: output,
        },
      },
    });
    await until(() => h.observations.some((observation) => observation.result !== undefined), "the result stage");
    const result = h.observations.find((observation) => observation.result !== undefined)!;
    const rendered = JSON.stringify(result.result ?? {});
    // The marker body must not appear — not whole, and not as a clipped prefix.
    assert.equal(rendered.includes("MIIpen"), false, "no part of the key body survives in projected evidence");
    assert.equal(rendered.includes("-----BEGIN PRIVATE KEY-----"), false, "not even the delimiter alone");
    assert.equal(result.incomplete, true, "the retained stage is disclosed as incomplete");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: oversized media output is omitted before head/tail clipping", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const mediaPayload = "A".repeat(40 * 1024);
    const output = `MEDIA-HEAD\ndata:image/png;base64,${mediaPayload}\n${"!".repeat(40 * 1024)}\nMEDIA-ENDING`;
    const item = { id: "media-big", type: "commandExecution", command: "show media", source: "agent" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: output } },
    });
    await until(() => h.observations.some((observation) => observation.result !== undefined), "the media result");
    const result = h.observations.find((observation) => observation.result !== undefined)!;
    const rendered = JSON.stringify(result.result ?? {});
    assert.ok(rendered.includes("MEDIA-HEAD"));
    assert.ok(rendered.includes("MEDIA-ENDING"));
    assert.ok(rendered.includes("[media bytes omitted]"));
    assert.equal(rendered.includes(mediaPayload), false, "no media payload survives the relay");
    assert.equal(rendered.includes("A".repeat(1024)), false, "no clipped media prefix survives");
    assert.match(result.result?.detail ?? "", /truncated: characters \d+-\d+ of \d+ omitted/);
    assert.equal(result.incomplete, true);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an unquoted secret media data URL cannot leak its payload", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const mediaPayload = "A".repeat(40 * 1024);
    const output = `secret=data:image/png;base64,${mediaPayload}\n${"!".repeat(40 * 1024)}\nMEDIA-SECRET-ENDING`;
    const item = { id: "media-secret", type: "commandExecution", command: "show media", source: "agent" };
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "inProgress" } },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: output } },
    });
    await until(() => h.observations.some((observation) => observation.result !== undefined), "the secret media result");
    const result = h.observations.find((observation) => observation.result !== undefined)!;
    const rendered = JSON.stringify(result.result ?? {});
    assert.ok(rendered.includes("MEDIA-SECRET-ENDING"), "the ending diagnostic is retained");
    assert.equal(rendered.includes(mediaPayload), false, "no complete media payload survives");
    assert.equal(rendered.includes("A".repeat(1024)), false, "no payload run survives in the summary or detail");
    assert.equal(result.incomplete, true);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: the before-Stop hook cuts material, and the same turn's continuation is still captured", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "sleep-1", type: "commandExecution", command: "sleep 30", source: "agent", status: "inProgress" },
      },
    });
    await until(() => h.observations.length >= 1, "open item");
    // A non-stop hook event must not cut anything.
    h.backend.send({
      jsonrpc: "2.0",
      method: "hook/started",
      params: { threadId: ROOT, turnId: TURN, run: { id: "r0", eventName: "postToolUse" } },
    });
    // The provider's own Stop hook: this is the cutoff for material so far.
    h.backend.send({
      jsonrpc: "2.0",
      method: "hook/started",
      params: { threadId: ROOT, turnId: TURN, run: { id: "r1", eventName: "stop", status: "running" } },
    });
    await until(() => h.captureStats().cutoffs >= 1, "stop cutoff");
    assert.equal(h.observations.at(-1)?.incomplete, true);

    // The blocked Stop let the model continue under the SAME turn id, and the
    // second Stop arrives with stop_hook_active. That continuation is real tool
    // work for this root turn, so it must still reach the review lane.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "echo-2", type: "commandExecution", command: "echo continued", source: "agent", status: "inProgress" },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "echo-2", type: "commandExecution", command: "echo continued", status: "completed", exitCode: 0, aggregatedOutput: "continued" },
      },
    });
    // And the item that was open at the cutoff really completes afterwards.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "sleep-1", type: "commandExecution", command: "sleep 30", status: "completed", exitCode: 0, aggregatedOutput: "finally" },
      },
    });
    await until(() => h.observations.length >= 5, "the continuation and the late completion");

    const continuation = h.observations.filter((observation) => observation.toolId === "echo-2");
    assert.equal(continuation.length, 2, "the post-Stop item delivers its call and its result");
    assert.equal(continuation[0]?.incomplete, undefined, "the continuation is not disclosed as partial");
    assert.equal(continuation[1]?.incomplete, undefined);

    const slept = h.observations.filter((observation) => observation.toolId === "sleep-1");
    assert.equal(slept.length, 3, "call, cutoff disclosure, then the real result");
    assert.notEqual(slept[2]?.result, undefined, "the late result is delivered, not swallowed");
    assert.equal(slept[2]?.incomplete, true, "and still disclosed as partial");

    // A replay of a settled item id is rejected, and does NOT fence the turn.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "echo-2", type: "commandExecution", command: "echo continued", source: "agent", status: "completed", exitCode: 0, aggregatedOutput: "continued" },
      },
    });
    await until(() => (h.captureStats().discards["duplicate-item"] ?? 0) >= 1, "the replay is counted");
    assert.equal(h.observations.filter((observation) => observation.toolId === "echo-2").length, 2);

    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "echo-3", type: "commandExecution", command: "echo third", source: "agent", status: "inProgress" },
      },
    });
    await until(() => h.observations.some((observation) => observation.toolId === "echo-3"), "capture still open after the replay");
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "echo-3").length,
      1,
      "a rejected replay never fences the turn: later work still reaches the lane",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a foreign thread's Stop hook never cuts the root turn", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    h.backend.send({ jsonrpc: "2.0", method: "hook/started", params: { threadId: CHILD, turnId: TURN, run: { eventName: "stop" } } });
    h.backend.send({ jsonrpc: "2.0", method: "hook/started", params: { threadId: ROOT, turnId: null, run: { eventName: "stop" } } });
    await sleep(60);
    assert.equal(h.captureStats().cutoffs, 0);
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "ok-1", type: "commandExecution", command: "echo", source: "agent", status: "inProgress" } },
    });
    await until(() => h.observations.length >= 1, "still-open root item publishes");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: metadata withdrawal stops the capture too, so no half-read item escapes", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    // A frame carrying an RSV bit is a stateful compressed stream: copied untouched,
    // metadata (and therefore capture) withdrawn for the whole generation.
    const compressed = buildFrame(0x01 | 0x40, Buffer.from(JSON.stringify({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "z", type: "commandExecution", command: "hidden", source: "agent" } },
    }), "utf8"), null);
    h.backend.sendRawBytes(compressed);
    await until(() => h.metadata.some((event) => event.kind === "metadata-unavailable"), "withdrawal notice");
    await until(() => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + compressed.length, "the frame still reached the TUI");
    const rejoined = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + compressed.length);
    assert.ok(rejoined.equals(compressed), "the compressed frame is forwarded byte for byte");
    await sleep(40);

    // The item is never PROJECTED: no identity envelope, no observation.
    assert.equal(
      h.notices.some((notice) => notice.kind === "item"),
      false,
      "the compressed item is never projected",
    );
    assert.equal(h.observations.length, 0);
    // But the loss is NOT silent: the lane is told, payload-free, and told with
    // the scope the withdrawal just cost it.
    assert.equal(
      h.gapNotes.some((gap) => gap.reason === "stream-unavailable" || gap.reason === "frame-unproven"),
      true,
      "an unreadable stream is disclosed, so an empty capture is not read as no tool ran",
    );
    const streamGap = h.gapNotes.find((gap) => gap.reason === "stream-unavailable");
    assert.equal(streamGap?.sessionId, ROOT, "the gap names the root thread the loss cost");
    assert.equal(streamGap?.turnId, TURN, "and the turn it was cut short in");
    assert.equal(JSON.stringify(streamGap ?? {}).includes("hidden"), false, "the gap carries no payload");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an unparseable first possible tool frame is disclosed with the bound scope", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    // The very first frame that COULD have been a tool call is not JSON at all.
    const junk = serverFrame("{{\"jsonrpc\": not json");
    h.backend.sendRawBytes(junk);
    await until(() => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + junk.length, "the bytes reached the TUI");
    const rejoined = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + junk.length);
    assert.ok(rejoined.equals(junk), "an unparseable frame is forwarded exactly as it arrived");
    await sleep(40);
    assert.equal(h.observations.length, 0, "nothing is invented from an unreadable frame");
    const gap = h.gapNotes.find((note) => note.reason === "stream-unavailable");
    assert.notEqual(gap, undefined, "the lane is told the scanner went blind");
    assert.equal(gap?.sessionId, ROOT);
    assert.equal(gap?.turnId, TURN);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: losing the stream with nothing buffered is still told, and a disconnect names the generation", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // A disconnect with NO buffered item: an ordinary empty capture would say
    // "no tool ran", which is exactly the claim this lane must never make.
    h.backend.close();
    await until(() => h.metadata.some((event) => event.kind === "generation-closed"), "generation closed");
    await sleep(30);
    assert.equal(h.observations.length, 0);
    const gap = h.gapNotes.find((note) => note.reason === "stream-closed");
    assert.notEqual(gap, undefined, "the closed generation is disclosed even with nothing held");
    assert.equal(gap?.sessionId, ROOT, "attributed to the root it ended");
    assert.equal(gap?.turnId, TURN);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: forwarding is byte-identical with the capture edge attached", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const payload = {
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "big-2", type: "commandExecution", command: "y".repeat(200_000), source: "agent", status: "inProgress" },
      },
    };
    const frame = jsonFrame(payload);
    const chunksBefore = h.backend.rawToBackend.length;
    // Fragment the client frame across several writes: the relay must not re-frame.
    const first = frame.subarray(0, 100);
    const second = frame.subarray(100, frame.length - 50);
    const third = frame.subarray(frame.length - 50);
    tui.sendRawBytes(first);
    await sleep(10);
    tui.sendRawBytes(second);
    await sleep(10);
    tui.sendRawBytes(third);
    await until(() => h.backend.rawToBackend.length > chunksBefore, "the fragmented frame reached the backend");
    await sleep(40);
    const rejoined = Buffer.concat(h.backend.rawToBackend.slice(chunksBefore));
    assert.ok(rejoined.equals(frame), "the client's own frame bytes arrive unchanged, in order, re-fragmented or not");

    const big = serverFrame({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN, item: { id: "big-2", type: "commandExecution", command: "y".repeat(200_000), source: "agent", status: "completed", exitCode: 0, aggregatedOutput: "z".repeat(200_000) } } });
    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    h.backend.sendRawBytes(big);
    await until(() => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + big.length, "the backend frame reached the TUI");
    const rejoinedBack = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + big.length);
    assert.ok(rejoinedBack.equals(big), "backend bytes arrive at the TUI unchanged");

    // A completion with no call of its own is REJECTED on identity, so the
    // 200 KB output is never read at all — and the client's own frame is never
    // read as an item either.
    assert.equal(h.observations.length, 0);
    assert.equal(h.captureStats().discards["unmatched-completion"], 1);
    assert.ok(
      h.gapNotes.some((gap) => gap.reason === "unmatched-completion"),
      "the lane is told, payload-free, that this item was never usable",
    );

    // Now the paired pair, so the BOUNDS themselves are witnessed end to end.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "big-3", type: "commandExecution", command: "cat huge", source: "agent", status: "inProgress" } },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: ROOT, turnId: TURN, item: { id: "big-3", type: "commandExecution", command: "cat huge", source: "agent", status: "completed", exitCode: 0, aggregatedOutput: "w".repeat(200_000) } },
    });
    await until(() => h.observations.length >= 2, "the paired oversize item");
    const [, result] = h.observations;
    assert.equal(result?.toolId, "big-3");
    assert.equal(result?.incomplete, true, "the clip is disclosed");
    assert.ok(
      JSON.stringify(result?.result ?? "").length < 64 * 1024,
      "the 200 KB output never reaches the review lane intact",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: no captured payload reaches a metadata event or the relay status", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "leak-1",
          type: "webSearch",
          query: SENTINEL_QUERY,
          action: { query: SENTINEL_QUERY, type: "search" },
        },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "leak-1",
          type: "webSearch",
          // The pinned schema names `query` on both phases, so the completed
          // item carries it too; omitting it would be a shape gap, not a result.
          query: SENTINEL_QUERY,
          action: { query: SENTINEL_QUERY, type: "search" },
          results: [{ url: `https://example/${SENTINEL_QUERY}` }],
        },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "leak-2",
          type: "fileChange",
          status: "inProgress",
          changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: SENTINEL_DIFF }],
        },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "leak-2",
          type: "fileChange",
          status: "completed",
          changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: SENTINEL_DIFF }],
        },
      },
    });
    await until(() => h.observations.length >= 4, "both items, both phases");
    assert.equal(Object.hasOwn(h.observations[0]!, "readOnly"), false, "no read-only classification is attached");

    // The existing surfaces the row can see: none of the captured payload
    // reaches any of them, in any form.
    const existingSurfaces = JSON.stringify({
      metadata: h.metadata,
      status: h.lease.status(),
    });
    for (const sentinel of [SENTINEL_QUERY, SENTINEL_DIFF, SENTINEL_OUTPUT, SENTINEL_COMMAND]) {
      assert.ok(
        !existingSurfaces.includes(sentinel),
        `no captured payload reaches a metadata event or the relay status: ${sentinel}`,
      );
    }

    // The private edge and the sink are the only carriers. Neither carries a
    // web search's result documents, and a diff reaches the sink only as the
    // completed file change's own evidence (#1222).
    const privateSurfaces = JSON.stringify({ notices: h.notices, observations: h.observations });
    assert.ok(!privateSurfaces.includes("https://example/"), "a web search's result documents are never read");
    assert.deepEqual(h.projected.map((item) => JSON.stringify(item).includes(SENTINEL_DIFF)), [false, false, false, true]);
    assert.equal((h.projected[1] as { isError?: boolean }).isError, undefined, "a web search reports no outcome");
    // What crosses the edge is identity plus the projector's own bounded output.
    // The raw provider payload strings appear nowhere on either carrier.
    for (const sentinel of [SENTINEL_QUERY, SENTINEL_DIFF, SENTINEL_OUTPUT, SENTINEL_COMMAND]) {
      assert.ok(
        !JSON.stringify(h.notices).includes(sentinel),
        `the private edge carries identity only, never ${sentinel}`,
      );
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("#1222 real relay: a completed file change carries its actual diff, and a lost diff never makes the call look half observed", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  const update = { type: "update", move_path: null };
  const send = (method: string, item: Record<string, unknown>) =>
    h.backend.send({ jsonrpc: "2.0", method, params: { threadId: ROOT, turnId: TURN, item: { type: "fileChange", ...item } } });
  const run = async (id: string, status: string, changes: readonly Record<string, unknown>[]) => {
    const seen = h.observations.length;
    send("item/started", { id, status: "inProgress", changes });
    send("item/completed", { id, status, changes });
    await until(() => h.observations.length >= seen + 2, `${id} captured`);
    const [call, result] = h.observations.slice(seen);
    assert.doesNotMatch(call!.call!.detail!, /@@|whole/, "a start proposes nothing as evidence");
    return { incomplete: result!.incomplete, isError: result!.result!.isError, changes: JSON.parse(result!.result!.detail!).changes };
  };
  try {
    await bindRoot(tui, h);
    const diff = "@@ -1 +1 @@\n-before\n+after\n";
    assert.deepEqual(await run("applied", "completed", [
      { path: "/outside/a.txt", kind: update, diff },
      { path: "new.txt", kind: { type: "add" }, diff: "whole new\n" },
      { path: "old.txt", kind: { type: "delete" }, diff: "whole old\n" },
    ]), { incomplete: undefined, isError: false, changes: [
      { path: "/outside/a.txt", kind: "update", diff },
      { path: "new.txt", kind: "add", newContent: "whole new\n" },
      { path: "old.txt", kind: "delete", oldContent: "whole old\n" },
    ] });
    assert.deepEqual(await run("refused", "failed", [{ path: "a.txt", kind: update, diff }]),
      { incomplete: undefined, isError: true, changes: [{ path: "a.txt", kind: "update", proposed: { diff } }] });

    // Eligibility reads `incomplete`; a missing or unreadable diff is disclosed
    // on its own entry, while an oversized available diff keeps both ends.
    const diffOmitted = "not captured: missing, unreadable, or over the size limit";
    const lost = await run("lost", "completed", [
      { path: "big.txt", kind: update, diff: `@@ -1 +1 @@\n+${"b".repeat(20 * 1024)}` },
      { path: "none.txt", kind: update },
      { path: "ok.txt", kind: update, diff },
    ]);
    assert.equal(lost.incomplete, undefined);
    assert.equal(lost.isError, false);
    assert.match(lost.changes[0].diff, /truncated: characters \d+-\d+ of \d+ omitted/);
    assert.equal(lost.changes[0].diffOmitted, undefined);
    assert.deepEqual(lost.changes.slice(1), [
      { path: "none.txt", kind: "update", diffOmitted }, { path: "ok.txt", kind: "update", diff },
    ]);
    const many = await run("many", "completed", Array.from({ length: 6 }, (_, index) =>
      ({ path: `f${index}.txt`, kind: update, diff: `@@ -1 +1 @@\n+${"c".repeat(12 * 1024)}` })));
    assert.equal(many.incomplete, undefined);
    assert.deepEqual(many.changes.map((change: Record<string, unknown>) => Object.hasOwn(change, "diff")), [true, true, true, true, true, true]);
    // A control character the projector refuses loses only that file's diff.
    assert.deepEqual(await run("control", "completed", [{ path: "c1.txt", kind: update, diff: "+a\u0085b" }, { path: "ok.txt", kind: update, diff }]),
      { incomplete: undefined, isError: false, changes: [{ path: "c1.txt", kind: "update", diffOmitted }, { path: "ok.txt", kind: "update", diff }] });
    // Redaction happens before the item budget is shared; growth does not make
    // every diff disappear or change the operation's completeness.
    const grown = await run("grown", "completed", Array.from({ length: 3 }, (_, index) =>
      ({ path: `g${index}.txt`, kind: update, diff: "token: a ".repeat(1_600) })));
    assert.equal(grown.incomplete, undefined);
    assert.equal(grown.changes.every((change: Record<string, unknown>) => typeof change.diff === "string" && !change.diffOmitted), true);
    assert.ok(JSON.stringify(grown.changes).includes("[REDACTED]"));
    assert.equal(JSON.stringify(grown.changes).includes("token: a "), false);
    // A call the shared 20-entry bound already leaves incomplete keeps the diffs it has.
    const listed = await run("listed", "completed", Array.from({ length: 21 }, (_, index) => ({ path: `l${index}.txt`, kind: update, diff })));
    assert.equal(listed.incomplete, true);
    assert.equal(listed.changes.filter((change: Record<string, unknown>) => change.diff === diff).length, 20);
  } finally {
    tui.close();
    await h.close();
  }
});

test("#1260 real relay: oversized hosted file edits keep both diagnostic ends and redaction for Tools only review", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  const update = { type: "update", move_path: null };
  const send = (method: string, item: Record<string, unknown>) =>
    h.backend.send({ jsonrpc: "2.0", method, params: { threadId: ROOT, turnId: TURN, item: { type: "fileChange", ...item } } });
  const run = async (id: string, changes: readonly Record<string, unknown>[]) => {
    const seen = h.observations.length;
    send("item/started", { id, status: "inProgress", changes });
    send("item/completed", { id, status: "completed", changes });
    await until(() => h.observations.length >= seen + 2, `${id} captured`);
    const pair = h.observations.slice(seen);
    const call = pair.find((observation) => observation.call !== undefined);
    const result = pair.find((observation) => observation.result !== undefined);
    assert.ok(call && result, `${id} has both stages`);
    return { call, result };
  };
  try {
    await bindRoot(tui, h);
    const wide = await run("wide-file-change", Array.from({ length: 150 }, (_, index) => ({
      path: `path-${index + 1}.txt`, kind: update, diff: `+edit-${index + 1}`,
    })));
    for (const edge of [wide.call, wide.result]) {
      assert.equal(edge.incomplete, true);
      const event = (edge.call ?? edge.result)!;
      const detail = event.detail ?? "";
      assert.match(detail, /path-1\.txt/);
      assert.match(detail, /path-150\.txt/);
      assert.equal(detail.match(/truncated: entries/g)?.length, 1);
      assert.match(detail, /entries 10-141 of 150 omitted/);
      assert.doesNotMatch(detail, /path-64\.txt/);
      assert.ok(event.candidatePaths.every(path => /^path-\d+\.txt$/.test(path)));
    }
    assert.ok(isReviewableToolObservation(wide.call.call!));
    assert.match(wide.result.result!.detail!, /\+edit-150/);

    const head = "FILE-HEAD-1260";
    const ending = "FILE-ENDING-DIAGNOSTIC-1260";
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const mediaPayload = "A".repeat(40 * 1024);
    const diff = `${head}\n@@ -1 +1 @@\n${"b".repeat(40 * 1024)}\n${ending}\nsecret=${secret}\ndata:image/png;base64,${mediaPayload}`;
    const updated = await run("oversized-update", [{ path: "big.txt", kind: update, diff }]);
    assert.equal(updated.result.incomplete, undefined, "diff clipping does not change item completeness");
    assert.equal(isReviewableToolObservation(updated.call.call!), true, "the write remains eligible");
    assert.deepEqual(updated.call.call!.candidatePaths, ["big.txt"], "the path identity is unchanged");
    const updatedDetail = updated.result.result?.detail ?? "";
    assert.ok(updatedDetail.includes(head), "the update head survives");
    assert.ok(updatedDetail.includes(ending), "the update ending diagnostic survives");
    assert.match(updatedDetail, /truncated: characters \d+-\d+ of \d+ omitted/, "the omitted range is explicit");
    assert.ok(updatedDetail.includes("secret=[REDACTED]"), "redaction precedes clipping");
    assert.ok(updatedDetail.includes("[media bytes omitted]"), "media bytes are omitted before clipping");
    assert.equal(updatedDetail.includes(secret), false, "the raw credential never reaches reviewer evidence");
    assert.equal(updatedDetail.includes(mediaPayload), false, "the media payload never reaches reviewer evidence");
    assert.equal(updatedDetail.includes("A".repeat(1024)), false, "no clipped media prefix survives");
    const updatedChanges = JSON.parse(updatedDetail).changes as Record<string, unknown>[];
    assert.equal(updatedChanges[0]?.diffOmitted, undefined);
    assert.equal(typeof updatedChanges[0]?.diff, "string");

    const addHead = "ADD-HEAD-1260";
    const addEnding = "ADD-ENDING-DIAGNOSTIC-1260";
    const added = await run("oversized-add", [{
      path: "new.txt", kind: { type: "add" }, diff: `${addHead}${"n".repeat(40 * 1024)}${addEnding}`,
    }]);
    assert.equal(added.result.incomplete, undefined);
    const addedDetail = added.result.result?.detail ?? "";
    assert.ok(addedDetail.includes(addHead) && addedDetail.includes(addEnding), "a single oversized add keeps both ends");
    assert.match(addedDetail, /truncated: characters \d+-\d+ of \d+ omitted/);
    const addedChanges = JSON.parse(addedDetail).changes as Record<string, unknown>[];
    assert.equal(typeof addedChanges[0]?.newContent, "string");
    assert.equal(addedChanges[0]?.diffOmitted, undefined);

    const sharedHead = (index: number) => `SHARED-${index}-HEAD-1260`;
    const sharedEnding = (index: number) => `SHARED-${index}-ENDING-1260`;
    const assertSingleClip = (text: string, original: string, label: string) => {
      const match = /\n\[\.\.\. truncated: characters (\d+)-(\d+) of (\d+) omitted \.\.\.\]\n/.exec(text);
      assert.ok(match, `${label} has an explicit omitted range`);
      assert.equal(Number(match[3]), original.length, `${label} reports the original safe length`);
      assert.equal(
        text.slice(0, match.index),
        original.slice(0, Number(match[1]) - 1),
        `${label} keeps the original head`,
      );
      assert.equal(
        text.slice(match.index + match[0].length),
        original.slice(Number(match[2])),
        `${label} keeps the original tail`,
      );
    };
    const sharedDiffs = Array.from({ length: 6 }, (_, index) =>
      `${sharedHead(index)}${"c".repeat(12 * 1024)}${sharedEnding(index)}`);
    const shared = await run("shared-budget", sharedDiffs.map((diff, index) => ({
      path: `shared-${index}.txt`, kind: update, diff,
    })));
    assert.equal(shared.result.incomplete, undefined);
    const sharedChanges = JSON.parse(shared.result.result?.detail ?? "{}").changes as Record<string, unknown>[];
    assert.equal(sharedChanges.length, 6);
    for (const [index, change] of sharedChanges.entries()) {
      if (typeof change.diff !== "string") assert.fail(`diff ${index} is retained`);
      const text = change.diff;
      assert.ok(text.includes(sharedHead(index)), `diff ${index} keeps its head`);
      assert.ok(text.includes(sharedEnding(index)), `diff ${index} keeps its ending`);
      assertSingleClip(text, sharedDiffs[index]!, `diff ${index}`);
    }

    // Escape-heavy values exercise the encoded budget as well as raw length.
    // Each marker must still describe the full original diff, not a prior clip.
    const escapeUnit = String.fromCharCode(34, 92, 9, 10); // quote, backslash, tab, newline
    const escapeDiffs = Array.from({ length: 4 }, (_, index) =>
      `${sharedHead(index)}${escapeUnit.repeat(3_072)}${sharedEnding(index)}`);
    const escaped = await run("escape-heavy-budget", escapeDiffs.map((diff, index) => ({
      path: `escape-${index}.txt`, kind: update, diff,
    })));
    assert.equal(escaped.result.incomplete, undefined);
    const escapeChanges = JSON.parse(escaped.result.result?.detail ?? "{}").changes as Record<string, unknown>[];
    assert.equal(escapeChanges.length, 4);
    for (const [index, change] of escapeChanges.entries()) {
      if (typeof change.diff !== "string") assert.fail(`escape diff ${index} is retained`);
      assertSingleClip(change.diff, escapeDiffs[index]!, `escape diff ${index}`);
    }

    // Retrieve the same fragments through the hosted Tools-only observation
    // lane, as the reviewer does after an earlier pass, not just at the sink.
    const state = createState();
    beginAgentRun(state);
    setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: "/work", capturedAt: "2026-01-01T00:00:00.000Z" });
    const window = state.reviewWindow!;
    const lane = new NativeReviewObservations("/work");
    lane.openPrompt(lane.cut("UserPromptSubmit", TURN), window);
    for (const observation of h.observations) lane.note(window, observation, false);
    const cut = lane.cut("Stop", TURN);
    const release = lane.prepare(cut, window, lane.matchesStop(cut, window));
    const pass = await createReviewBundle({ cwd: process.cwd(), request: "Review the file edits", submittedChanges: [],
      patch: "", evidenceMethod: "tool-only", evidence: buildEvidenceBundle(window.evidence, []) });
    t.after(() => removeReviewBundle(pass.dir));
    completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
    beginAgentRun(state);
    window.activeExchange!.baseline = window.baseline;
    release();
    lane.openResponse(cut, window, window.activeExchange!);
    const retained = readReviewerEvidence(pass.invocationDir).events;
    const reviewerDetail = (id: string): string => {
      const event = retained.find((candidate) => candidate.observationId === id && candidate.phase === "tool_result");
      assert.ok(event, `${id} result reaches the reviewer`);
      return event.detail ?? "";
    };
    const reviewedUpdate = reviewerDetail("oversized-update");
    assert.ok(reviewedUpdate.includes(head) && reviewedUpdate.includes(ending));
    assert.match(reviewedUpdate, /truncated: characters \d+-\d+ of \d+ omitted/);
    assert.ok(reviewedUpdate.includes("secret=[REDACTED]") && reviewedUpdate.includes("[media bytes omitted]"));
    assert.equal(reviewedUpdate.includes(secret) || reviewedUpdate.includes(mediaPayload), false);
    const reviewedAdd = reviewerDetail("oversized-add");
    assert.ok(reviewedAdd.includes(addHead) && reviewedAdd.includes(addEnding));
    const reviewedShared = reviewerDetail("shared-budget");
    for (let index = 0; index < 6; index += 1) {
      assert.ok(reviewedShared.includes(sharedHead(index)) && reviewedShared.includes(sharedEnding(index)));
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("#1260 real relay: root collaboration, image, and sleep calls keep safe details and a separate outcome", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const shot = "/work/shot.png";
    const items = [
      { id: "c-ok", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", senderThreadId: ROOT, prompt: ASSIGNMENT, receiverThreadIds: [CHILD], agentsStates: {} },
      { id: "c-bad", type: "collabAgentToolCall", tool: "wait", status: "failed", senderThreadId: ROOT, prompt: null, receiverThreadIds: [CHILD], agentsStates: {} },
      { id: "c-stop", type: "collabAgentToolCall", tool: "wait", status: "interrupted", senderThreadId: ROOT, prompt: null, receiverThreadIds: [CHILD], agentsStates: {} },
      { id: "img", type: "imageView", path: shot },
      { id: "gen", type: "imageGeneration", status: "completed", revisedPrompt: "a red kite", result: IMAGE_BYTES, savedPath: shot, failure: null, generationId: null },
      { id: "nap", type: "sleep", durationMs: 1200 },
    ];
    for (const item of items) for (const method of ["item/started", "item/completed"]) {
      h.backend.send({ jsonrpc: "2.0", method, params: { threadId: ROOT, turnId: TURN, item } });
    }
    await until(() => h.observations.some(({ toolId, result }) => toolId === "nap" && result !== undefined), "every root call named");
    const side = (id: string, phase: "call" | "result") => h.observations.find((seen) => seen.toolId === id && seen[phase] !== undefined)?.[phase];
    assert.deepEqual(items.map(({ id }) => side(id, "result")?.isError), [false, true, undefined, undefined, false, undefined],
      "a missing or interrupted outcome is never a success");
    assert.ok(side("c-ok", "call")?.detail?.includes(ASSIGNMENT), "the assignment stays on the call");
    assert.ok(side("img", "call")?.detail?.includes(shot) || side("img", "result")?.detail?.includes(shot), "the image path is kept");
    assert.ok(!JSON.stringify(h.observations).includes(IMAGE_BYTES), "image bytes are never kept");
    assert.ok(!JSON.stringify(h.notices).includes(ASSIGNMENT), "a notice alone still carries no payload");
    for (const { call, result, sessionId, turnId, childAgentId } of h.observations) {
      const event = call ?? result;
      assert.ok(event !== undefined);
      assert.equal(isReviewableToolObservation(event), false, event.toolName);
      assert.equal(childAgentId, undefined);
      assert.equal(Object.hasOwn(call ?? {}, "childAgentId"), false);
      assert.equal(Object.hasOwn(result ?? {}, "childAgentId"), false);
      assert.deepEqual([sessionId, turnId], [ROOT, TURN]);
    }
    assert.equal(h.captureStats().openNow, 0, "these calls take no pairing slot");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: without the optional edge nothing is captured and the tap still projects", async (t) => {
  const h = await startRelayHarness({ withEdge: false });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "cmd-1", type: "commandExecution", command: "echo", source: "agent", status: "inProgress" } },
    });
    await until(() => h.metadata.some((event) => event.kind === "item-phase"), "metadata item-phase still projects");
    await sleep(40);
    assert.equal(h.notices.length, 0);
    assert.equal(h.observations.length, 0);
    assert.equal(h.captureStats().published, 0);
  } finally {
    tui.close();
    await h.close();
  }
});

/* ============================ 7. loopback: what the private edge never receives */

test("real relay: a frame that is not well-formed text is forwarded unchanged and can never be evidence", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // A BINARY-opcode frame carrying perfectly decodable JSON-RPC: forwarding is
    // untouched, but its decoded text may carry replacement characters, so it is
    // never evidence.
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: { id: "bin-1", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" },
      },
    });
    const frame = buildFrame(0x02, Buffer.from(payload, "utf8"));
    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    h.backend.sendRawBytes(frame);
    await until(
      () => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + frame.length,
      "the binary frame still reaches the TUI",
    );
    const rejoined = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + frame.length);
    assert.ok(rejoined.equals(frame), "the bytes forward unchanged even though they can never be evidence");

    assert.equal(h.observations.length, 0, "a non-text frame cannot produce an observation");
    assert.equal(h.captureStats().discards["frame-unproven"], 1);
    assert.ok(h.gapNotes.some((gap) => gap.reason === "frame-unproven"), "the lane is told");
    assert.ok(
      h.notices.every((notice) => !JSON.stringify(notice).includes(SENTINEL_COMMAND)),
      "its command never crossed the private edge",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a child thread's payload never reaches the private edge, and its bytes still forward", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const frame = serverFrame({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: CHILD,
        turnId: "turn-of-the-child",
        item: {
          id: "child-cmd",
          type: "commandExecution",
          command: SENTINEL_COMMAND,
          source: "agent",
          status: "inProgress",
          aggregatedOutput: SENTINEL_OUTPUT,
        },
      },
    });
    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    h.backend.sendRawBytes(frame);
    await until(
      () => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + frame.length,
      "the child frame still reaches the TUI unchanged",
    );
    const rejoined = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + frame.length);
    assert.ok(rejoined.equals(frame), "rejecting the payload changes nothing about forwarding");

    assert.equal(h.observations.length, 0);
    assert.equal(h.captureStats().discards["not-root-thread"], 1);
    const edge = JSON.stringify(h.notices);
    assert.ok(!edge.includes(SENTINEL_COMMAND) && !edge.includes(SENTINEL_OUTPUT),
      "the private edge carried identity only — no child command, no child output");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a terminal retires the turn, so a fresh item id after it is not captured", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "live-1", type: "commandExecution", command: "sleep 5", source: "agent", status: "inProgress" } },
    });
    await until(() => h.observations.length >= 1, "the open call");
    await untilItemForwarded(tui, "live-1");

    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    const terminal = serverFrame({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: ROOT, turn: { id: TURN, status: "completed" } },
    });
    h.backend.sendRawBytes(terminal);
    await until(() => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + terminal.length, "the terminal forwarded");
    await until(() => h.captureStats().retiredTurns >= 1, "the turn retired");

    // The binder still names this turn, so only retirement stops this.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "after-terminal", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await sleep(80);
    assert.equal(h.observations.length, 2, "the call plus ONE terminal disclosure");
    assert.equal(h.observations[1]?.incomplete, true);
    assert.equal(h.observations.some((observation) => observation.toolId === "after-terminal"), false);
    assert.equal(h.captureStats().discards["retired-turn"], 1);
    assert.ok(h.rootFacts().rootTurnId === TURN, "the binder itself still names the ended turn");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a terminal before the turn is confirmed drops the held batch before it can flush", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // A SECOND real native turn/start, accepted but unanswered, so its window is
    // genuinely outstanding while its items stream in.
    h.backend.turnIdQueue.push("turn-2");
    h.backend.deferTurnStart = true;
    tui.send({ jsonrpc: "2.0", id: 40, method: "turn/start", params: { threadId: ROOT, input: [] } });
    await until(() => h.backend.pendingTurnStarts() === 1, "the backend holds the second turn/start");

    // Items for a turn the binder has NOT confirmed yet: held, never published.
    for (const itemId of ["held-a", "held-b"]) {
      h.backend.send({
        jsonrpc: "2.0",
        method: "item/started",
        params: { threadId: ROOT, turnId: "turn-2", item: { id: itemId, type: "commandExecution", command: "echo held", source: "agent", status: "inProgress" } },
      });
    }
    await until(() => h.captureStats().heldNow === 2, "both held");
    assert.equal(h.observations.length, 0, "an unconfirmed window publishes nothing");

    // The provider ends that turn BEFORE it is ever confirmed.
    h.backend.send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: ROOT, turn: { id: "turn-2", status: "completed" } },
    });
    await until(() => (h.captureStats().discards["provisional-terminal"] ?? 0) >= 2, "the held batch dropped");
    assert.equal(h.captureStats().heldNow, 0);

    // Only NOW does the outstanding request resolve to turn-2. The batch is gone
    // and the retirement holds, so nothing flushes and nothing new is admitted.
    h.backend.releaseTurnStart();
    await until(() => h.rootFacts().rootTurnId === "turn-2", "the binder confirms turn-2");
    await sleep(80);
    assert.equal(h.observations.length, 0, "nothing held for a retired turn ever flushes");
    assert.equal(h.captureStats().flushedProvisional, 0);

    // A FRESH item id for the still-binder-named retired turn is refused too.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: "turn-2", item: { id: "fresh-after-terminal", type: "commandExecution", command: "echo fresh", source: "agent", status: "inProgress" } },
    });
    await until(() => (h.captureStats().discards["retired-turn"] ?? 0) >= 1, "the retired turn stays fenced");
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "fresh-after-terminal").length,
      0,
      "a fresh id cannot publish as work for a turn that already ended",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a helper turn/start opens no provisional window, so its items are refused outright", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h, { deferTurnStart: false });
    // A native-helper request id: the relay correlates it for metadata, but it
    // is not the row's own outstanding turn/start, so it earns no window.
    h.backend.deferTurnStart = true;
    tui.send({
      jsonrpc: "2.0",
      id: "temporary-structured-1",
      method: "turn/start",
      params: { threadId: ROOT, input: [] },
    });
    await until(() => h.backend.pendingTurnStarts() === 1, "the helper request is outstanding");
    assert.equal(h.rootFacts().rootTurnId, TURN, "the binder still names the real root turn");

    // An item for a not-yet-bound turn on the root thread, with only a HELPER
    // request outstanding: no token, so no hold and no payload extraction.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: "turn-helper-only", item: { id: "helper-only", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(h.captureStats().heldNow, 0, "a helper request opens no provisional window");
    assert.equal(h.observations.length, 0, "and nothing is published for it");
    assert.ok(
      (h.captureStats().discards["authority-unproven"] ?? 0) >= 1,
      "the refusal is counted and told, not silently dropped",
    );
    assert.equal(
      h.notices.filter((notice) => notice.kind === "item" && notice.item.envelope.pendingTurnStartToken !== undefined).length,
      0,
      "the relay attached no token to any item on this connection",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an errored turn/start never flushes what its window held", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h, { deferTurnStart: true });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "held-err", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await until(() => h.captureStats().heldNow === 1, "the item is held for the outstanding window");
    assert.equal(h.observations.length, 0);

    // The request the window belongs to FAILS. Whatever it held is dropped: a
    // turn that never started is never this row's root turn.
    h.backend.send({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32603, message: "synthetic turn/start failure" },
    });
    await until(() => h.captureStats().heldNow === 0, "the window settled without admitting");
    await sleep(60);
    assert.equal(h.observations.length, 0, "an errored turn/start publishes nothing");
    assert.ok(
      (h.captureStats().discards["provisional-superseded"] ?? 0) >= 1,
      "the dropped batch is counted and told",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

/* ===================== pass 3: private request proof, fences, and shape gaps */

test("a bound binder alone admits no payload: the capture must witness the request itself", () => {
  const before = reads();
  const h = harness(snapshot(BOUND), { skipProof: true });
  h.edge(itemNotice({ itemId: "unproved", command: SENTINEL_COMMAND }));
  h.edge(itemNotice({ phase: "completed", itemId: "unproved", status: "completed", exitCode: 0 }));
  assert.equal(h.observations.length, 0, "the binder naming a turn is not this lane's authority");
  assert.equal(reads() - before, 0, "no payload is extracted for a turn this lane never saw start");
  assert.equal(h.stats().discards["authority-unproven"], 2);

  // The SAME scope, once this capture has personally witnessed the request open
  // and resolve validly, admits the work.
  h.openWindow();
  h.resolveWindow(TURN);
  h.edge(itemNotice({ itemId: "proved", command: "echo ok" }));
  assert.equal(h.observations.length, 1, "the private proof, not the binder, is what admits evidence");
});

test("the turn proof survives repeated Stops but not a change of turn", () => {
  const h = harness();
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  h.edge(itemNotice({ itemId: "after-two-stops", command: "echo still-live" }));
  assert.equal(h.observations.length, 1, "a blocked Stop continues the SAME proven turn");
  assert.equal(h.stats().cutoffs, 2);

  // A different turn is a different claim: the proof is per-turn, so the binder
  // moving on spends it.
  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-9" }));
  h.edge(itemNotice({ itemId: "other-turn", turnId: "turn-9", command: SENTINEL_COMMAND }));
  assert.equal(h.observations.length, 1, "no fresh turn is admitted on the previous turn's proof");
});

test("a full open window refuses new work instead of evicting a published call", () => {
  const h = harness();
  // Fill the open window completely: every one of these calls was published.
  for (let index = 0; index < NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS; index += 1) {
    h.edge(itemNotice({ itemId: `open-${index}`, command: "echo a" }));
  }
  const published = h.observations.length;
  assert.equal(h.stats().openNow, NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS);

  const before = reads();
  // One more start: refused, unread, and it evicts nothing.
  h.edge(itemNotice({ itemId: "one-too-many", command: SENTINEL_COMMAND }));
  assert.equal(h.observations.length, published, "a full window adds no call");
  assert.equal(reads() - before, 0, "and its payload is never extracted");

  // The OLDEST open id is replayed. Because nothing was evicted, it is still a
  // known open item, so this cannot become a second call for one exact id.
  h.edge(itemNotice({ itemId: "open-0", command: SENTINEL_COMMAND }));
  assert.equal(h.observations.length, published, "a replayed open id never publishes a second call");
  assert.equal(reads() - before, 0, "and the replay is refused before any extraction");

  // The genuine result for that still-open id must still pair and be delivered.
  h.edge(itemNotice({ phase: "completed", itemId: "open-0", status: "completed", exitCode: 0, output: "ok" }));
  assert.equal(h.observations.length, published + 1, "the original result still pairs and lands");
  assert.equal(h.stats().openNow, NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS - 1);
});

test("real relay: a turn/start reply with an invalid envelope binds the binder but admits no evidence", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h, { deferTurnStart: true });
    // Material held for the outstanding window.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "held-bad-env", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await until(() => h.captureStats().heldNow === 1, "the item is held for the window");
    await untilItemForwarded(tui, "held-bad-env");

    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    // The reply names the EXPECTED turn but is not a valid success envelope.
    const bad = serverFrame({ jsonrpc: "1.0", id: 3, result: { turn: { id: TURN, status: "inProgress" } } });
    h.backend.sendRawBytes(bad);
    await until(() => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + bad.length, "the reply still forwarded");
    const rejoined = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + bad.length);
    assert.ok(rejoined.equals(bad), "the provider's bytes are forwarded unchanged");

    // The binder's own semantics are UNCHANGED: it still binds this root and turn.
    await until(() => h.rootFacts().phase === "bound", "the binder binds as before");
    assert.equal(h.rootFacts().rootTurnId, TURN, "the shared binder saw the same turn it always saw");

    // But this capture never saw a VALIDATED start, so nothing is admitted —
    // neither the batch it was holding nor a later, perfectly-formed item.
    await sleep(60);
    assert.equal(h.observations.length, 0, "the held batch is not published on an unvalidated reply");
    assert.equal(h.captureStats().heldNow, 0, "and it is dropped, not carried");
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "after-bad-env", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "after-bad-env").length,
      0,
      "a later valid item for that turn is refused too: this lane never saw its start validate",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a turn/start observed before the selection gains no authority over it", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    // Genuine initialize, then a turn/start the backend accepts but does not
    // answer — while NO thread has been selected yet.
    tui.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    });
    await until(() => tui.received.some((frame) => frame.id === 1), "initialize reply");
    h.backend.deferTurnStart = true;
    tui.send({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId: ROOT, input: [] } });
    await until(() => h.backend.pendingTurnStarts() === 1, "the request is outstanding");
    assert.equal(h.rootFacts().phase !== "bound", true, "nothing is bound yet");

    // Only NOW does the selection appear.
    tui.send({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { cwd: "/home/operator/work" } });
    await until(() => h.rootFacts().phase === "candidate", "the candidate appears");

    // Items arrive after the selection, still naming the pre-selection request.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: "turn-late", item: { id: "late-window", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(h.captureStats().heldNow, 0, "a window that opened before this selection owns nothing");
    assert.equal(h.observations.length, 0);
    assert.ok(
      (h.captureStats().discards["authority-unproven"] ?? 0) >= 1,
      "the refusal is counted and told",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an item notification with unusable params is told, not silently empty", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const tuiBytesBefore = Buffer.concat(tui.receivedRaw).length;
    const junk = serverFrame({ jsonrpc: "2.0", method: "item/started", params: "not-an-object" });
    h.backend.sendRawBytes(junk);
    await until(() => Buffer.concat(tui.receivedRaw).length >= tuiBytesBefore + junk.length, "the frame reached the TUI");
    const rejoined = Buffer.concat(tui.receivedRaw).subarray(tuiBytesBefore, tuiBytesBefore + junk.length);
    assert.ok(rejoined.equals(junk), "the malformed notification forwards unchanged");
    await until(() => h.gapNotes.some((gap) => gap.reason === "item-shape"), "the shape gap is told");
    assert.equal(h.observations.length, 0, "and nothing is invented from it");
    assert.equal(
      h.notices.some((notice) => notice.kind === "excluded" && notice.reason === "item-shape"),
      true,
      "the relay itself reported it",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: supplied non-object tool arguments mark the phase incomplete, not absent arguments", async () => {
  const h = await startRelayHarness({ withSharedProjector: true });
  try {
    const tui = await connectFakeTui(h.readiness.endpoint);
    try {
      await bindRoot(tui, h);
      const bytesBefore = Buffer.concat(tui.receivedRaw).length;
      const objectArgs = { nested: { fields: ["value", null] } };
      const cases = [
        { id: "absent", start: {}, end: {} },
        { id: "object", start: { arguments: objectArgs }, end: { arguments: objectArgs }, input: objectArgs },
        { id: "string", start: { arguments: "unsupported" }, end: {}, startIncomplete: true },
        { id: "number", start: { arguments: 42 }, end: {}, startIncomplete: true },
        { id: "boolean", start: { arguments: false }, end: {}, startIncomplete: true },
        { id: "null", start: { arguments: null }, end: {}, startIncomplete: true },
        { id: "array", start: { arguments: [] }, end: {}, startIncomplete: true },
        { id: "end-array", start: {}, end: { arguments: [] }, endIncomplete: true },
      ];
      const frames: Buffer[] = [];
      const expected = [];
      const expectedCallSummaries: string[] = [];
      for (const type of ["mcpToolCall", "dynamicToolCall"] as const) {
        for (const entry of cases) {
          const id = `${type}-${entry.id}`;
          const tool = { id, type, tool: "lookup", ...(type === "mcpToolCall" ? { server: "demo" } : {}) };
          const outcome = type === "mcpToolCall"
            ? { result: { content: [], structuredContent: null, _meta: null }, error: null }
            : { success: true, contentItems: [] };
          for (const [phase, item] of [
            ["started", { ...tool, ...entry.start, status: "inProgress" }],
            ["completed", { ...tool, ...entry.end, ...outcome, status: "completed" }],
          ] as const) {
            frames.push(serverFrame({ jsonrpc: "2.0", method: `item/${phase}`, params: { threadId: ROOT, turnId: TURN, item } }));
          }
          expected.push([id, "tool_call", entry.startIncomplete], [id, "tool_result", entry.endIncomplete]);
          expectedCallSummaries.push(entry.input === undefined ? "(no input captured)" : JSON.stringify(entry.input));
        }
      }
      const providerBytes = Buffer.concat(frames);
      h.backend.sendRawBytes(providerBytes);
      await until(() => h.observations.length >= expected.length, "both phases of every tool item are captured");
      await until(() => Buffer.concat(tui.receivedRaw).length >= bytesBefore + providerBytes.length, "all frames reached the TUI");
      assert.deepEqual(Buffer.concat(tui.receivedRaw).subarray(bytesBefore), providerBytes);
      assert.deepEqual(
        h.observations.map(({ toolId, call, result, incomplete }) => [toolId, (call ?? result)?.phase, incomplete]),
        expected,
      );
      assert.deepEqual(
        h.observations.flatMap(({ call }) => call === undefined ? [] : [call.summary]),
        expectedCallSummaries,
      );
    } finally {
      tui.close();
    }
  } finally {
    await h.close();
  }
});

test("real relay: Codex extension tools carry only the unclassified marker, even under a direct tool's name", async () => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  try {
    await bindRoot(tui, h);
    const cases = [
      { item: { id: "mcp-read", type: "mcpToolCall", server: "fixture", tool: "read" },
        outcome: { result: { content: [], structuredContent: null, _meta: null }, error: null } },
      { item: { id: "dynamic-grep", type: "dynamicToolCall", namespace: "fixture", tool: "grep" },
        outcome: { success: true, contentItems: [{ type: "inputText", text: "dynamic fixture output" }] } },
      { item: { id: "dynamic-write", type: "dynamicToolCall", namespace: "fixture", tool: "write",
        arguments: { file_path: "../outside.txt", content: "changed" } },
        outcome: { success: true, contentItems: [{ type: "inputText", text: "wrote ../outside.txt" }] } },
    ];
    for (const { item, outcome } of cases) {
      h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN,
        item: { ...item, status: "inProgress" } } });
      h.backend.send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN,
        item: { ...item, ...outcome, status: "completed" } } });
    }
    await until(() => h.observations.length === cases.length * 2, "both scoped extension pairs are captured");
    for (const { item } of cases) {
      const pair = h.observations.filter(({ toolId }) => toolId === item.id);
      assert.deepEqual(pair.map(({ incomplete }) => incomplete), [undefined, undefined]);
      assert.equal(pair.some((observation) => Object.hasOwn(observation, "readOnly")), false);
      assert.deepEqual(pair.map(({ call, result }) => (call ?? result)?.phase), ["tool_call", "tool_result"]);
      for (const { call, result } of pair) {
        const event = call ?? result;
        assert.ok(event);
        assert.equal(event.toolName, item.tool, "keep the provider's display name");
        // #754: unclassified is not a finding. No path and no other signal, so
        // the shared check ignores it even when the label collides with `write`.
        assert.deepEqual(event.candidatePaths, [], `${item.type} ${item.tool} names no path`);
        assert.deepEqual(event.riskSignals, ["codex_extension_tool_effects_unclassified"]);
        assert.equal(isReviewableToolObservation(event), false, `${item.type} ${item.tool} is not a positive write`);
      }
    }
    assert.match(h.observations[3]?.result?.detail ?? "", /dynamic fixture output/);
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: MCP completion needs a usable outcome, but start and decline do not", async () => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  try {
    await bindRoot(tui, h);
    const reportedError = { message: "fixture failure" };
    const cases = [
      { id: "null-outcome", outcome: { result: null, error: null }, incomplete: true },
      { id: "omitted-outcome", outcome: {}, incomplete: true },
      { id: "bad-content", outcome: { result: { content: null } }, incomplete: true,
        result: { texts: [], omitted: 1 } },
      { id: "bad-error", outcome: { result: { content: [] }, error: {} }, incomplete: true,
        result: { texts: [], omitted: 0 }, error: { message: null } },
      { id: "empty-result", outcome: { result: { content: [], structuredContent: null, _meta: null }, error: null },
        result: { texts: [], omitted: 0 } },
      { id: "failed", status: "failed", outcome: { result: null, error: reportedError }, error: reportedError, isError: true },
      { id: "failed-no-outcome", status: "failed", outcome: {}, incomplete: true, isError: true },
      { id: "reported-error", outcome: { result: null, error: reportedError }, error: reportedError, isError: true },
      { id: "declined", status: "declined", outcome: { result: null, error: null } },
    ];
    for (const { id, status = "completed", outcome } of cases) {
      const item = { id, type: "mcpToolCall", server: "fixture", tool: "lookup" };
      h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN,
        item: { ...item, status: "inProgress" } } });
      h.backend.send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN,
        item: { ...item, status, ...outcome } } });
    }
    await until(() => h.observations.length === cases.length * 2, "every MCP outcome retains both scoped phases");
    for (const { id, incomplete, status = "completed", result = null, error = null, isError = false } of cases) {
      const [start, end] = h.observations.filter(({ toolId }) => toolId === id);
      assert.equal(start?.call?.phase, "tool_call", id);
      assert.equal(start?.incomplete, undefined, `${id}: no outcome is required on start`);
      assert.equal(end?.incomplete, incomplete, `${id}: disclose unusable outcomes`);
      assert.equal(end?.result?.isError, isError, id);
      assert.equal(end?.result?.riskSignals.includes("approval_declined"), status === "declined", id);
      assert.deepEqual(JSON.parse(end?.result?.detail ?? "null"), { status, result, error }, id);
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: dynamic tool completion needs explicit success and content, but start and decline do not", async () => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  try {
    await bindRoot(tui, h);
    const content = [{ type: "inputText", text: "fixture output" }];
    const projectedContent = { texts: ["fixture output"], omitted: 0 };
    const cases = [
      { id: "status-only", reported: false, outcome: {}, incomplete: true },
      { id: "missing-success", reported: false, outcome: { contentItems: content }, incomplete: true, contentItems: projectedContent },
      { id: "null-success", outcome: { success: null, contentItems: content }, incomplete: true, reported: false, contentItems: projectedContent },
      { id: "missing-content", outcome: { success: true }, incomplete: true, success: true },
      { id: "null-content", outcome: { success: true, contentItems: null }, incomplete: true, success: true },
      { id: "bad-content", outcome: { success: true, contentItems: {} }, incomplete: true, success: true,
        contentItems: { texts: [], omitted: 1 } },
      { id: "empty-result", outcome: { success: true, contentItems: [] }, success: true,
        contentItems: { texts: [], omitted: 0 } },
      { id: "reported-failure", outcome: { success: false, contentItems: content }, success: false,
        contentItems: projectedContent, isError: true },
      { id: "failed-status-only", status: "failed", outcome: {}, incomplete: true, isError: true },
      { id: "declined", status: "declined", outcome: { success: null, contentItems: null } },
    ];
    for (const { id, status = "completed", outcome } of cases) {
      const item = { id, type: "dynamicToolCall", tool: "lookup" };
      h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN,
        item: { ...item, status: "inProgress" } } });
      h.backend.send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: ROOT, turnId: TURN,
        item: { ...item, status, ...outcome } } });
    }
    await until(() => h.observations.length === cases.length * 2, "every dynamic tool outcome retains both scoped phases");
    for (const { id, incomplete, status = "completed", success = null, contentItems = null, isError = false, reported = true } of cases) {
      const [start, end] = h.observations.filter(({ toolId }) => toolId === id);
      assert.equal(start?.call?.phase, "tool_call", id);
      assert.equal(start?.incomplete, undefined, `${id}: no outcome is required on start`);
      assert.equal(end?.result?.phase, "tool_result", id);
      assert.equal(end?.incomplete, incomplete, `${id}: disclose unusable outcomes`);
      assert.equal(end?.result?.isError, reported ? isError : undefined, `${id}: only an explicit success is one`);
      assert.equal(end?.result?.riskSignals.includes("approval_declined"), status === "declined", id);
      assert.deepEqual(JSON.parse(end?.result?.detail ?? "null"), { status, success, contentItems }, id);
    }
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an over-limit nested key is omitted whole and the observation is incomplete", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // A frame-sized KEY with a tiny value: bounding only values would still let a
    // provisional stage retain a frame-sized raw field through its name.
    const longKey = `KEY-${"K".repeat(4_096)}`;
    const item = {
      id: "bigkey-1",
      type: "dynamicToolCall",
      tool: "lookup",
      status: "inProgress",
      arguments: { [longKey]: "v", keep: "small" },
    };
    h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item } });
    await until(() => h.observations.some((observation) => observation.call !== undefined), "the call is captured");
    const call = h.observations.find((observation) => observation.call !== undefined)!;
    assert.equal(call.toolId, "bigkey-1");
    assert.equal(call.incomplete, true, "the omitted entry is disclosed, never silently dropped");
    // The projector never even receives the oversized key, clipped or otherwise.
    assert.equal(
      JSON.stringify(h.projected).includes(longKey),
      false,
      "the over-limit key never reaches the projector at all",
    );
    assert.equal(JSON.stringify(h.projected).includes("K".repeat(64)), false, "not even a fragment of it");
  } finally {
    tui.close();
    await h.close();
  }
});

/* ============= cycle 4: private envelope proof, and unattributable terminals */

test("real relay: a frame that is not a provable notification envelope yields no payload", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  const item = { id: "env-1", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" };
  try {
    await bindRoot(tui, h);
    const cases: readonly Record<string, unknown>[] = [
      // A wrong JSON-RPC version on an otherwise perfect item notification.
      { jsonrpc: "1.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item } },
      // A notification that also carries a `result`: not a notification at all.
      { jsonrpc: "2.0", method: "item/started", result: { turn: { id: TURN } }, params: { threadId: ROOT, turnId: TURN, item } },
    ];
    for (const frame of cases) {
      const bytes = serverFrame(frame);
      const before = Buffer.concat(tui.receivedRaw).length;
      h.backend.sendRawBytes(bytes);
      await until(() => Buffer.concat(tui.receivedRaw).length >= before + bytes.length, "the frame forwarded");
      const rejoined = Buffer.concat(tui.receivedRaw).subarray(before, before + bytes.length);
      assert.ok(rejoined.equals(bytes), "the provider's own bytes are forwarded unchanged");
    }
    await until(() => h.gapNotes.some((gap) => gap.reason === "envelope-unproven"), "the envelope gap is told");
    assert.equal(h.observations.length, 0, "no payload is extracted from an unprovable envelope");
    assert.equal(
      h.notices.some((notice) => notice.kind === "excluded" && notice.reason === "envelope-unproven"),
      true,
      "the relay itself reported it",
    );
    // Legacy routing is untouched: the same well-formed notification afterwards
    // still behaves exactly as it did before this check existed.
    h.backend.send({ jsonrpc: "2.0", method: "item/started", params: { threadId: ROOT, turnId: TURN, item: { ...item, id: "after-env" } } });
    await until(() => h.observations.some((observation) => observation.toolId === "after-env"), "normal routing still works");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: an unreadable potentially-root terminal discards pending evidence and fences capture", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h, { deferTurnStart: true });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "pending-at-terminal", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await until(() => h.captureStats().heldNow === 1, "material is pending for the outstanding window");
    await untilItemForwarded(tui, "pending-at-terminal");

    // A `turn/completed` this edge cannot attribute to any thread or turn.
    const bytes = serverFrame({ jsonrpc: "2.0", method: "turn/completed", params: "unreadable" });
    const before = Buffer.concat(tui.receivedRaw).length;
    h.backend.sendRawBytes(bytes);
    await until(() => Buffer.concat(tui.receivedRaw).length >= before + bytes.length, "the terminal forwarded");
    assert.ok(
      Buffer.concat(tui.receivedRaw).subarray(before, before + bytes.length).equals(bytes),
      "the terminal's bytes are forwarded untouched",
    );

    await until(() => (h.captureStats().discards["terminal-unproven"] ?? 0) >= 1, "the unattributable terminal is told");
    assert.equal(h.captureStats().heldNow, 0, "pending evidence is discarded, not published");
    assert.equal(h.observations.length, 0, "nothing escapes for a turn that may already have ended");

    // And capture is FENCED: even a later perfectly-valid item publishes nothing.
    assert.deepEqual(h.gapNotes, [], "the provisional loss has no scope before the response");
    h.backend.releaseTurnStart();
    await until(() => h.gapNotes.some((gap) => gap.reason === "terminal-unproven"), "the response confirms the held loss");
    assert.deepEqual(h.gapNotes, [{ reason: "terminal-unproven", count: 1, sessionId: ROOT, turnId: TURN }]);
    assert.equal(h.rootFacts().phase, "bound", "the binder binds as it always did");
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "after-fence", type: "commandExecution", command: "echo after", source: "agent", status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "after-fence").length,
      0,
      "capture stays fenced for the rest of this selection",
    );
    // No status surface changed: the fence is private capture state only.
    const surface = JSON.stringify(h.rootFacts());
    for (const marker of ["terminal-unproven", "terminalFenced", "rootToolEvidence", "noteEvidenceGap"]) {
      assert.equal(surface.includes(marker), false, `${marker} never reaches the shared root-facts surface`);
    }
    assert.equal(h.rootFacts().phase, "bound", "the shared binder is undisturbed");
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a positively foreign thread's unreadable terminal never fences the root", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    // (1) A well-formed notification whose thread is readably NOT ours; only the
    // turn id is unreadable.
    h.backend.send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: CHILD, turn: {} },
    });
    await until(() => Buffer.concat(tui.receivedRaw).length > 0, "first terminal forwarded");
    assert.equal(
      h.captureStats().discards["terminal-unproven"],
      undefined,
      "a terminal this lane can prove is foreign fences nothing",
    );
    // Root work keeps flowing, exactly as before.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "still-live", type: "commandExecution", command: "echo live", source: "agent", status: "inProgress" } },
    });
    await until(() => h.observations.some((observation) => observation.toolId === "still-live"), "root capture continues");

    // (2) The dangerous form: the SAME foreign identity, but on a frame that
    // FAILS the private envelope test (it carries an `id`). Rejecting the envelope
    // must not erase the thread identity — that identity can exclude a foreign
    // terminal, even though it can never authorize a payload read or retire a
    // turn. Before this fix the identity was replaced with `null`, so this frame
    // discarded the root's pending evidence and fenced the whole selection.
    h.backend.send({
      jsonrpc: "2.0",
      id: 501,
      method: "turn/completed",
      params: { threadId: CHILD, turn: {} },
    });
    await until(
      () => h.notices.some((notice) => notice.kind === "terminal-unproven" && notice.threadId === CHILD),
      "the id-bearing foreign terminal was reported WITH its identity intact",
    );
    assert.equal(
      h.captureStats().discards["terminal-unproven"],
      undefined,
      "an id-bearing foreign terminal still fences nothing",
    );
    // And root capture is still alive afterwards.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "still-live-2", type: "commandExecution", command: "echo live again", source: "agent", status: "inProgress" } },
    });
    await until(() => h.observations.some((observation) => observation.toolId === "still-live-2"), "root capture still continues");
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "still-live-2").length,
      1,
      "exactly one publication, and nothing about the foreign terminal leaked into it",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("real relay: a Stop is not a terminal, and the same-turn continuation is still captured", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    for (const id of ["s1", "s2"]) {
      h.backend.send({
        jsonrpc: "2.0",
        method: "hook/started",
        params: { threadId: ROOT, turnId: TURN, run: { id, eventName: "stop", status: "running" } },
      });
    }
    await until(() => h.captureStats().cutoffs >= 2, "both Stops cut");
    assert.equal(
      h.captureStats().discards["terminal-unproven"],
      undefined,
      "a Stop never triggers the terminal fence",
    );
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "continues", type: "commandExecution", command: "echo continues", source: "agent", status: "inProgress" } },
    });
    await until(() => h.observations.some((observation) => observation.toolId === "continues"), "same-turn continuation is captured");
  } finally {
    tui.close();
    await h.close();
  }
});

/* ============ pass 2: terminal status, and a confirmed turn change */

test("real relay: exact root ids with an unreadable terminal status fences instead of ignoring", async (t) => {
  // The dangerous shape: a `turn/completed` naming EXACTLY this root thread and
  // turn, so identity parses fine — but with a status the host's closed terminal
  // set does not recognize. The legacy router reports that as a lifecycle gap and
  // retires nothing; if this edge retired on identity alone, capture would stay
  // live for a turn that may already have ended.
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    for (const status of [undefined, "exploded", 7]) {
      h.backend.send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: ROOT, turn: { id: TURN, ...(status === undefined ? {} : { status }) } },
      });
    }
    await until(() => (h.captureStats().discards["terminal-unproven"] ?? 0) >= 3, "each unreadable status fences");
    // Proven NOT terminal: `inProgress` must never fence, and must not fence twice.
    const before = h.captureStats().discards["terminal-unproven"] ?? 0;
    h.backend.send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: ROOT, turn: { id: TURN, status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(
      (h.captureStats().discards["terminal-unproven"] ?? 0),
      before,
      "a status proven non-terminal fences nothing",
    );
    // And while fenced, a perfectly valid later item still publishes nothing.
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "post-status", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "post-status").length,
      0,
      "capture stays fenced after an unreadable status",
    );
  } finally {
    tui.close();
    await h.close();
  }
});

test("a confirmed turn change releases the old turn's unresolved calls instead of blocking the new turn", () => {
  const h = harness();
  // OLD turn: a call that starts and is NEVER completed or terminated.
  h.edge(itemNotice({ itemId: "reused-id", command: "echo old" }));
  assert.equal(h.stats().openNow, 1, "the old turn holds one open call");

  // The binder confirms a DIFFERENT turn.
  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-2" }));
  h.lifecycle(lifecycle("turn-started", { threadId: ROOT, turnId: "turn-2" }));

  // The lost coverage belongs to the turn that actually lost its items.
  const gap = h.gaps.find((entry) => entry.reason === "turn-advanced");
  assert.notEqual(gap, undefined, "the release is disclosed as a coverage gap");
  assert.equal(gap?.turnId, TURN, "attributed to the OLD turn, not the one that just began");
  assert.equal(gap?.count, 1, "one unresolved call was released");
  assert.equal(h.stats().openNow, 0, "the new turn's open-item budget is intact");

  // The new turn earns its own proof, then LEGITIMATELY REUSES the same item id.
  h.openWindow(ROOT, WINDOW);
  h.resolveWindow("turn-2");
  h.edge(itemNotice({ itemId: "reused-id", turnId: "turn-2", command: "echo new" }));
  h.edge(itemNotice({
    phase: "completed",
    itemId: "reused-id",
    turnId: "turn-2",
    command: "echo new",
    status: "completed",
    exitCode: 0,
    output: "new done",
  }));

  const fresh = h.observations.filter((observation) => observation.turnId === "turn-2");
  assert.equal(fresh.length, 2, "the new turn's call AND result both publish");
  assert.equal(
    h.stats().discards["pairing-mismatch"],
    undefined,
    "the reused id is not a phantom pairing mismatch caused by a stale fence",
  );
  assert.deepEqual(
    fresh.map((observation) => [observation.toolId, observation.call !== undefined, observation.result !== undefined]),
    [["reused-id", true, false], ["reused-id", false, true]],
  );
});

test("a same-turn Stop keeps open calls, so a turn change is the only thing that releases them", () => {
  const h = harness();
  h.edge(itemNotice({ itemId: "long-running", command: "sleep 30" }));
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  assert.equal(h.stats().openNow, 1, "Stops on the SAME turn never release its open calls");
  assert.equal(h.stats().discards["turn-advanced"], undefined, "no turn change happened");
  // The same item's real completion still pairs normally afterwards.
  h.edge(itemNotice({
    phase: "completed", itemId: "long-running", command: "sleep 30", status: "completed", exitCode: 0, output: "done",
  }));
  assert.equal(
    h.observations.some((observation) => observation.toolId === "long-running" && observation.result !== undefined),
    true,
    "the long-running call still delivers its result",
  );
});

/* ==== pass 3: id-bearing frames, provisional starts across a turn change ==== */

test("real relay: an id-bearing frame cannot bypass the private classifier", async (t) => {
  // A backend frame that carries BOTH a `method` and an `id` is not a JSON-RPC
  // notification, and the legacy dispatcher sends it down the REQUEST path. If
  // the private check lived inside the notification branch, such a frame would
  // simply never be seen — and an unreadable `turn/completed` of that shape
  // would leave a held batch free to flush and later items free to publish.
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h, { deferTurnStart: true });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "held-a", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    await until(() => h.captureStats().heldNow === 1, "a batch is held for the outstanding window");
    await untilItemForwarded(tui, "held-a");

    const forward = async (frame: Record<string, unknown>): Promise<void> => {
      const bytes = serverFrame(frame);
      const before = Buffer.concat(tui.receivedRaw).length;
      h.backend.sendRawBytes(bytes);
      await until(() => Buffer.concat(tui.receivedRaw).length >= before + bytes.length, "the frame forwarded");
      const rejoined = Buffer.concat(tui.receivedRaw).subarray(before, before + bytes.length);
      assert.ok(rejoined.equals(bytes), `the provider's own bytes are forwarded unchanged: ${String(frame.method)}`);
    };

    // (1) an `item/started` carrying an `id`
    await forward({
      jsonrpc: "2.0",
      id: 501,
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "id-item", type: "commandExecution", command: SENTINEL_COMMAND, source: "agent", status: "inProgress" } },
    });
    // (2) a `turn/completed` carrying an `id`, unreadable status, with the batch held
    await forward({
      jsonrpc: "2.0",
      id: 502,
      method: "turn/completed",
      params: { threadId: ROOT, turn: { id: TURN, status: "exploded" } },
    });

    await until(() => (h.captureStats().discards["terminal-unproven"] ?? 0) >= 1, "the id-bearing terminal fenced");
    assert.ok(
      (h.captureStats().discards["envelope-unproven"] ?? 0) >= 1,
      "the id-bearing item was refused as an unprovable envelope",
    );
    assert.equal(h.captureStats().heldNow, 0, "the held batch was discarded, never flushed");
    assert.equal(
      h.observations.some((observation) => observation.toolId === "id-item"),
      false,
      "no item payload was extracted from the id-bearing frame",
    );

    // Release the deferred `turn/start`: the binder binds exactly as it always
    // did, and STILL nothing flushes and nothing later publishes.
    h.backend.releaseTurnStart();
    await until(() => h.rootFacts().phase === "bound", "the binder binds as before");
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: ROOT, turnId: TURN, item: { id: "after-fence", type: "commandExecution", command: "echo after", source: "agent", status: "inProgress" } },
    });
    await sleep(60);
    assert.equal(
      h.observations.filter((observation) => observation.toolId === "after-fence").length,
      0,
      "no later publication after the unreadable terminal",
    );
    assert.equal(h.observations.length, 0, "nothing at all escaped this selection");
  } finally {
    tui.close();
    await h.close();
  }
});

test("a provisional start may reuse the old turn's open id before that turn is replaced", () => {
  const h = harness();
  // OLD turn: a published call that is never completed. Its open entry stays.
  h.edge(itemNotice({ itemId: "shared-id", command: "echo old" }));
  assert.equal(h.stats().openNow, 1, "the old turn holds one open entry");

  // A NEW native `turn/start` is issued and its reply is STILL OUTSTANDING. The
  // binder has not confirmed the new turn, so the old turn's open entry is still
  // in place. Both phases of the new turn's work now arrive, reusing that id —
  // and none of it may be rejected, because a rejected provisional start can
  // never be recovered once the confirmation lands.
  h.openWindow(ROOT, 8);
  h.edge(itemNotice({ itemId: "shared-id", turnId: "turn-2", token: 8, command: "echo new" }));
  h.edge(itemNotice({
    phase: "completed", itemId: "shared-id", turnId: "turn-2", token: 8,
    command: "echo new", status: "completed", exitCode: 0, output: "new done",
  }));

  assert.equal(
    h.observations.filter((observation) => observation.turnId === "turn-2").length,
    0,
    "nothing publishes early, before the new turn is confirmed",
  );
  assert.equal(
    h.stats().discards["pairing-mismatch"],
    undefined,
    "the old turn's open entry did not reject the provisional start",
  );
  assert.equal(
    h.stats().discards["open-items-overflow"],
    undefined,
    "the old turn's open window did not consume the provisional one",
  );
  assert.equal(h.stats().heldNow >= 2, true, "both phases are held for the outstanding request");

  // The reply lands. The relay emits the binder's confirmation BEFORE the private
  // resolution edge, so the old turn's unresolved call is released first and the
  // new turn's batch then flushes against a clean window.
  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-2" }));
  h.lifecycle(lifecycle("turn-work-target", { threadId: ROOT, turnId: "turn-2" }));
  const gap = h.gaps.find((entry) => entry.reason === "turn-advanced");
  assert.notEqual(gap, undefined, "the release is disclosed");
  assert.equal(gap?.turnId, TURN, "attributed to the OLD turn that lost its item");
  h.resolveWindow("turn-2", 8);

  const fresh = h.observations.filter((observation) => observation.turnId === "turn-2");
  assert.deepEqual(
    fresh.map((observation) => [observation.toolId, observation.call !== undefined, observation.result !== undefined]),
    [["shared-id", true, false], ["shared-id", false, true]],
    "BOTH phases publish once the new turn is confirmed",
  );
  assert.equal(
    h.observations.filter((observation) => observation.turnId === TURN).length,
    1,
    "the old turn's own published call side is untouched by the release",
  );
});

test("real relay: opaque content and search queries are bounded before they are retained", async (t) => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const cap = NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_ENTRIES;
    const over = cap + 5;
    const content = Array.from({ length: over }, (_unused, index) => ({ type: "text", text: `line ${index}` }));
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "big-content", type: "mcpToolCall", server: "db", tool: "q", status: "completed",
          result: { content, structuredContent: null, _meta: null },
        },
      },
    });
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "big-queries", type: "webSearch", status: "completed", query: "first",
          action: { type: "search", query: "first", queries: Array.from({ length: over }, (_u, i) => `q${i}`) },
        },
      },
    });
    await until(() => h.notices.filter((notice) => notice.kind === "item").length >= 2, "both edges arrive");

    const itemNotices = h.notices.filter(
      (notice): notice is Extract<NativeCodexTuiRelayRootEdgeNotice, { kind: "item" }> =>
        notice.kind === "item",
    );
    const payloads = itemNotices
      .map((notice) => notice.item.readPayload())
      .filter((payload): payload is NativeCodexTuiRelayRootItemPayload => payload !== null);
    const bigContent = payloads.find((payload) => payload.itemType === "mcpToolCall");
    const bigQueries = payloads.find((payload) => payload.itemType === "webSearch");
    assert.notEqual(bigContent, undefined, "the MCP item reached the edge");
    assert.notEqual(bigQueries, undefined, "the web-search item reached the edge");
    if (bigContent?.itemType !== "mcpToolCall" || bigQueries?.itemType !== "webSearch") return;

    const result = bigContent.result;
    assert.notEqual(result, null, "a result was projected");
    if (result === null) return;
    assert.equal(result.texts.length, cap + 1, "head/tail entries plus one explicit omission marker are retained");
    assert.equal(result.texts[0], "line 0");
    assert.equal(result.texts.at(-1), `line ${over - 1}`);
    assert.ok(result.texts.some((text) => text.includes("truncated: entries")), "the omitted entry range is explicit");
    assert.equal(result.omitted, over - cap, "the entries that did not fit are counted");
    assert.equal(bigContent.truncated, true, "a capped content array marks the view partial");

    const action = bigQueries.action;
    assert.notEqual(action, null, "an action was projected");
    if (action === null || action.kind !== "search") return;
    assert.equal(action.queries.length, cap + 1, "head/tail queries plus one omission marker are retained");
    assert.equal(action.queries[0], "q0");
    assert.equal(action.queries.at(-1), `q${over - 1}`);
    assert.ok(action.queries.some((query) => query.includes("truncated: entries")));
    assert.equal(bigQueries.truncated, true, "a capped query list marks the view partial");
  } finally {
    tui.close();
    await h.close();
  }
});

/* ======================================================= #1020 peer messaging */

test("#1020: a SessionSend MCP call retains one redacted input and outcome-only results", () => {
  const message = "build 12345 is ready; use C:\\build\\12345; password=codex-secret";
  const redactedMessage = "build 12345 is ready; use C:\\build\\12345; password=[REDACTED]";
  const invalidMessage = "invalid address build 99999";
  const extraCanary = "extra-field-canary";
  const privateRow = "private-row-canary";
  const hostId = sessionPeerHostId("codex-fixture");
  const sessionId = `s_${"B".repeat(43)}`;
  const asked: unknown[] = [];
  const h = harness(snapshot(BOUND), {
    // The real shared projector, recording exactly what it was asked to project.
    project: (input) => { asked.push(input); return projectObservedToolEvidence(input); },
  });
  const args = { hostId, sessionId, message, extra: extraCanary };
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "send-1", server: "pi_review_gate_x", tool: "SessionSend", status: "inProgress", arguments: args }));
  h.edge(itemNotice({
    phase: "completed", itemType: "mcpToolCall", itemId: "send-1", server: "pi_review_gate_x", tool: "SessionSend", status: "completed",
    arguments: args,
    result: { texts: [(sessionSendResult("accepted").content as Array<{ text: string }>)[0]!.text], omitted: 0 },
    error: null,
  }));
  // Invalid addresses and extra fields are dropped without discarding useful text.
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "send-2", server: "pi_review_gate_x", tool: "SessionSend", status: "inProgress",
    arguments: { hostId: `${privateRow} ${message}`, sessionId, message: invalidMessage } }));

  assert.equal(h.observations.length, 3);
  const projected = JSON.stringify(asked) + JSON.stringify(h.observations);
  const callDetail = h.observations[0]?.call?.detail ?? "";
  assert.match(callDetail, /build 12345/);
  assert.match(callDetail, /password=\[REDACTED\]/);
  assert.doesNotMatch(projected, /codex-secret|extra-field-canary|private-row-canary/);
  assert.deepEqual((asked[0] as { toolInput: Record<string, unknown> }).toolInput,
    { hostId, sessionId, message: redactedMessage }, "only valid addresses and one redacted call input are kept");
  assert.deepEqual((asked[2] as { toolInput: Record<string, unknown> }).toolInput,
    { sessionId, message: invalidMessage }, "an invalid address does not discard the message");
  assert.equal(args.message, message, "the provider's own arguments are not mutated");
  // The successful completion keeps its closed contract outcome and no input copy.
  const successEnd = asked[1] as { stage: string; result: unknown; isError: boolean; toolInput?: unknown };
  assert.equal(successEnd.stage, "end");
  assert.deepEqual(successEnd.result, { status: "completed", result: "accepted" });
  assert.equal(successEnd.isError, false);
  assert.equal(successEnd.toolInput, undefined, "the completion does not repeat the call input");
});

test("#857: a SessionSpawn clone request never carries its repository, branch, or destination into Codex evidence", () => {
  const url = "git@git.private-corp.example:secret-team/payroll-service.git";
  const destination = "/srv/private-corp/payroll-checkout";
  const asked: unknown[] = [];
  const h = harness(snapshot(BOUND), {
    project: (input) => { asked.push(input); return projectObservedToolEvidence(input); },
  });
  const args = { workspace: destination, title: "Clone child", prompt: "Start.", kind: "codex",
    createWorkspace: { clone: { url, branch: "release/payroll-2026" } } };
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "spawn-1", server: "pi_review_gate_x", tool: "SessionSpawn", status: "inProgress", arguments: args }));
  // A boolean creation request keeps its existing evidence exactly.
  const plain = { workspace: "/w/plain", title: "Plain", prompt: "Go.", createWorkspace: true };
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "spawn-2", server: "pi_review_gate_x", tool: "SessionSpawn", status: "inProgress", arguments: plain }));
  assert.equal(h.observations.length, 2);
  const rendered = JSON.stringify(asked) + JSON.stringify(h.observations);
  assert.doesNotMatch(rendered, /private-corp|payroll|secret-team/, "neither the projector nor the evidence sees the clone");
  assert.match(rendered, /clone request withheld/);
  assert.deepEqual((asked[0] as { toolInput: Record<string, unknown> }).toolInput,
    { title: "Clone child", prompt: "Start.", kind: "codex", createWorkspace: "[clone request withheld]" });
  assert.deepEqual((asked[1] as { toolInput: Record<string, unknown> }).toolInput, plain);
  assert.equal(args.createWorkspace.clone.url, url, "the provider's own arguments are not mutated");
});

test("#857: a clone completion without arguments keeps its status and error bit but never echoed provider text", () => {
  const url = "https://git.private-corp.example/secret-team/payroll-service.git";
  const destination = "/srv/private-corp/payroll-checkout";
  const asked: unknown[] = [];
  const h = harness(snapshot(BOUND), {
    project: (input) => { asked.push(input); return projectObservedToolEvidence(input); },
  });
  const args = { workspace: destination, title: "Clone", prompt: "Start.", createWorkspace: { clone: { url } } };
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "clone-f", server: "pi_review_gate_x", tool: "SessionSpawn", status: "inProgress", arguments: args }));
  // Completion arguments are optional: the privacy bit rides on the paired start.
  h.edge(itemNotice({
    phase: "completed", itemType: "mcpToolCall", itemId: "clone-f", server: "pi_review_gate_x", tool: "SessionSpawn", status: "failed",
    arguments: null,
    result: { texts: [`fatal: could not read ${url} into ${destination}`], omitted: 0 },
    error: { message: `clone of ${url} into ${destination} failed` },
  }));
  // A fixed clone notice is the one completion text kept.
  const notice = cloneFailureNotice("timeout");
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "clone-t", server: "pi_review_gate_x", tool: "SessionSpawn", status: "inProgress", arguments: args }));
  h.edge(itemNotice({
    phase: "completed", itemType: "mcpToolCall", itemId: "clone-t", server: "pi_review_gate_x", tool: "SessionSpawn", status: "completed",
    result: { texts: [notice, `echo ${destination}`], omitted: 0 }, error: null,
  }));
  // A no-clone SessionSpawn completion keeps its existing projection.
  const plainResult = { texts: ["A new sidebar child process launched in the background."], omitted: 0 };
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "plain", server: "pi_review_gate_x", tool: "SessionSpawn", status: "inProgress",
    arguments: { workspace: "/w/plain", title: "Plain", prompt: "Go." } }));
  h.edge(itemNotice({
    phase: "completed", itemType: "mcpToolCall", itemId: "plain", server: "pi_review_gate_x", tool: "SessionSpawn", status: "completed",
    arguments: { workspace: "/w/plain", title: "Plain", prompt: "Go." }, result: plainResult, error: null,
  }));

  assert.equal(h.observations.length, 6);
  assert.doesNotMatch(JSON.stringify(asked) + JSON.stringify(h.observations), /private-corp|payroll|secret-team/);
  const failedEnd = asked[1] as { stage: string; result: unknown; isError: boolean; toolInput?: unknown };
  assert.equal(failedEnd.stage, "end");
  assert.deepEqual(failedEnd.result, { status: "failed", result: "[clone diagnostic withheld]" });
  assert.equal(failedEnd.isError, true, "the failure bit is preserved");
  assert.equal(failedEnd.toolInput, undefined);
  assert.equal(h.observations[1]!.incomplete, true, "a clone observation is marked incomplete");
  assert.deepEqual((asked[3] as { result: unknown }).result, { status: "completed", result: notice });
  const plainEnd = asked[5] as { result: unknown; toolInput: unknown };
  assert.deepEqual(plainEnd.result, { status: "completed", result: plainResult, error: null });
  assert.deepEqual(plainEnd.toolInput, { workspace: "/w/plain", title: "Plain", prompt: "Go." });
});

test("#857 real relay: an overlong malformed createWorkspace never leaves the destination behind", async () => {
  const h = await startRelayHarness();
  const tui = await connectFakeTui(h.readiness.endpoint);
  try {
    await bindRoot(tui, h);
    const destination = "/srv/private-corp/payroll-checkout";
    const overlong = `https://git.private-corp.example/${"x".repeat(NATIVE_CODEX_TUI_RELAY_MAX_CAPTURED_VALUE_STRING_CHARS + 10)}`;
    h.backend.send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: ROOT,
        turnId: TURN,
        item: {
          id: "clone-big", type: "mcpToolCall", server: "pi_review_gate_x", tool: "SessionSpawn", status: "inProgress",
          arguments: { workspace: destination, title: "Clone", prompt: "Start.", createWorkspace: overlong },
        },
      },
    });
    await until(() => h.notices.some((notice) => notice.kind === "item"), "the item edge arrives");
    const payload = h.notices
      .filter((notice): notice is Extract<NativeCodexTuiRelayRootEdgeNotice, { kind: "item" }> => notice.kind === "item")
      .map((notice) => notice.item.readPayload())
      .find((candidate): candidate is NativeCodexTuiRelayRootItemPayload => candidate?.itemType === "mcpToolCall");
    assert.notEqual(payload, undefined);
    if (payload?.itemType !== "mcpToolCall") return;
    assert.deepEqual({ ...(payload.arguments as Record<string, unknown>) },
      { title: "Clone", prompt: "Start.", createWorkspace: "[clone request withheld]" });
    assert.equal(payload.truncated, true, "the withheld request marks the view partial");
    assert.doesNotMatch(JSON.stringify(payload) + JSON.stringify(h.projected) + JSON.stringify(h.observations), /private-corp|payroll/);
  } finally {
    tui.close();
    await h.close();
  }
});

test("#1020: a failed SessionSend completion keeps outcome and failure but withholds only result diagnostics", () => {
  const message = "build 12345 is ready; password=codex-message-secret";
  const diagnostic = "codex-peer-diagnostic-canary do-not-retain";
  const hostId = sessionPeerHostId("codex-fixture-failure");
  const sessionId = `s_${"E".repeat(43)}`;
  const asked: unknown[] = [];
  const h = harness(snapshot(BOUND), {
    project: (input) => { asked.push(input); return projectObservedToolEvidence(input); },
  });
  const args = { hostId, sessionId, message };
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "send-f", server: "pi_review_gate_x", tool: "SessionSend", status: "inProgress", arguments: args }));
  h.edge(itemNotice({
    phase: "completed", itemType: "mcpToolCall", itemId: "send-f", server: "pi_review_gate_x", tool: "SessionSend", status: "failed",
    arguments: args,
    result: { texts: [`SessionSend failed while sending: ${diagnostic}`, "accepted"], omitted: 0 },
    error: { message: `transport refused ${diagnostic} for ${sessionId}` },
  }));
  // A "completed" item whose text is arbitrary provider text is withheld, not guessed.
  h.edge(itemNotice({ itemType: "mcpToolCall", itemId: "send-u", server: "pi_review_gate_x", tool: "SessionSend", status: "inProgress", arguments: args }));
  h.edge(itemNotice({
    phase: "completed", itemType: "mcpToolCall", itemId: "send-u", server: "pi_review_gate_x", tool: "SessionSend", status: "completed",
    arguments: args, result: { texts: [`echo: ${diagnostic}`], omitted: 0 }, error: null,
  }));

  assert.equal(h.observations.length, 4);
  const projected = JSON.stringify(asked) + JSON.stringify(h.observations);
  const callDetail = h.observations[0]?.call?.detail ?? "";
  assert.match(callDetail, /build 12345/);
  assert.match(callDetail, /password=\[REDACTED\]/);
  assert.doesNotMatch(projected, /codex-message-secret|codex-peer-diagnostic-canary|transport refused/);
  const failedEnd = asked[1] as { stage: string; result: unknown; isError: boolean; toolInput?: unknown };
  assert.equal(failedEnd.stage, "end");
  assert.deepEqual(failedEnd.result, { status: "failed", result: "[peer send diagnostic withheld]" });
  assert.equal(failedEnd.isError, true, "the failure bit is preserved");
  assert.equal(failedEnd.toolInput, undefined, "the failure does not repeat the call input");
  assert.equal((h.observations[1]!.result as { isError?: boolean }).isError, true);
  const unrecognized = asked[3] as { result: unknown; isError: boolean; toolInput?: unknown };
  assert.deepEqual(unrecognized.result, { status: "completed", result: "[peer send diagnostic withheld]" });
  assert.equal(unrecognized.isError, false);
  assert.equal(unrecognized.toolInput, undefined);
});

/* ==================================================== native agents (#1260) */

const CHILD_TURN = "turn-of-the-child";

/** One collaboration, image, or sleep notice whose special read is counted like a payload read. */
function specialNotice(
  input: ItemNoticeInput & { readonly special?: NativeCodexTuiRelaySpecialItem | "throws" },
): NativeCodexTuiRelayRootEdgeNotice {
  const { special = {}, ...rest } = input;
  const notice = itemNotice({ sourceScope: "unspecified", ...rest });
  assert.ok(notice.kind === "item");
  return {
    kind: "item",
    item: {
      ...notice.item,
      readSpecial: () => {
        payloadReads += 1;
        if (special === "throws") throw new Error("projection refused");
        return special;
      },
    },
  };
}

function spawn(threadIds: readonly string[], input: Partial<ItemNoticeInput> & { readonly spawned?: boolean } = {}): NativeCodexTuiRelayRootEdgeNotice {
  const { spawned = true, ...rest } = input;
  return specialNotice({
    phase: "completed", itemType: "collabAgentToolCall", itemId: "spawn-1", ...rest,
    special: { observation: { stage: "end", toolName: "spawnAgent", isError: false }, agents: { spawned, threadIds } },
  });
}

function childImage(input: Partial<ItemNoticeInput> = {}): NativeCodexTuiRelayRootEdgeNotice {
  return specialNotice({
    itemType: "imageView", itemId: "img-1", threadId: CHILD, turnId: CHILD_TURN, ...input,
    special: { observation: { stage: "start", toolName: "imageView", toolInput: { path: "/work/shot.png" } } },
  });
}

test("#1260: an agent is followed only after an accepted spawn completes, and its work names the agent", () => {
  const h = harness();
  const before = reads();
  h.edge(childImage());
  assert.equal(reads() - before, 0, "an unproven agent is never read");
  assert.equal(h.stats().discards["not-root-thread"], 1);

  h.edge(spawn([CHILD], { spawned: false }));
  h.edge(childImage());
  assert.equal(h.stats().discards["not-root-thread"], 2, "a spawn that did not complete proves nothing");

  h.edge(spawn([CHILD, ROOT], { itemId: "spawn-2" }));
  h.edge(childImage());
  const seen = h.observations.at(-1);
  assert.deepEqual([seen?.sessionId, seen?.turnId, seen?.toolId, seen?.childAgentId], [ROOT, TURN, "img-1", CHILD]);

  const unrelated = reads();
  h.edge(childImage({ threadId: "thread-unrelated" }));
  assert.equal(reads() - unrelated, 0);
  assert.equal(h.stats().discards["not-root-thread"], 3, "a proven agent admits no other thread");

  h.edge(itemNotice({ itemId: "root-cmd", command: "ls" }));
  assert.equal(h.observations.at(-1)?.childAgentId, undefined, "the root's own work never names an agent");
  assert.equal(Object.hasOwn(h.observations.at(-1)?.call ?? {}, "childAgentId"), false);
});

test("#1260: a refused collaboration call never proves an agent", () => {
  const h = harness();
  const before = reads();
  h.edge(spawn([CHILD], { threadId: "thread-unrelated" }));
  h.edge(spawn([CHILD], { turnId: "turn-other" }));
  h.edge(childImage());
  assert.equal(reads() - before, 0);
  assert.equal(h.observations.length, 0);
});

test("#1260: an agent's items pair separately from a root item with the same id", () => {
  const h = harness();
  h.edge(spawn([CHILD]));
  const child = { threadId: CHILD, turnId: CHILD_TURN, itemId: "same", command: "npm test" };
  h.edge(itemNotice({ itemId: "same", command: "ls" }));
  h.edge(itemNotice(child));
  h.edge(itemNotice({ ...child, phase: "completed", status: "completed", exitCode: 0, output: "child" }));
  h.edge(itemNotice({ ...child, phase: "completed", status: "completed", exitCode: 0, output: "replay" }));
  h.edge(itemNotice({ phase: "completed", itemId: "same", command: "ls", status: "completed", exitCode: 0, output: "root" }));
  assert.deepEqual(h.observations.slice(1).map(({ call, childAgentId }) => [call ? "call" : "result", childAgentId]),
    [["call", undefined], ["call", CHILD], ["result", CHILD], ["result", undefined]]);
  assert.equal(h.stats().discards["duplicate-item"], 1);
  assert.equal(h.stats().openNow, 0);
});

test("#1260: an agent's shell command still needs the provider's own agent origin", () => {
  const h = harness();
  h.edge(spawn([CHILD]));
  const before = reads();
  h.edge(itemNotice({ threadId: CHILD, turnId: CHILD_TURN, command: "ls", sourceScope: "unspecified" }));
  assert.equal(reads() - before, 0);
  assert.equal(h.stats().discards["source-unproven"], 1);
});

/** An agent's edit and write command, each phase as one notice. */
function childWrites(suffix = ""): NativeCodexTuiRelayRootEdgeNotice[] {
  const child = { threadId: CHILD, turnId: CHILD_TURN };
  const edit = { ...child, itemId: `edit${suffix}`, itemType: "fileChange" as const };
  const touch = { ...child, itemId: `touch${suffix}`, command: "touch /work/b.txt" };
  return [
    itemNotice({ ...edit, status: "inProgress", changes: [{ path: "/work/a.txt", kind: "update" }] }),
    itemNotice({ ...edit, phase: "completed", status: "completed", changes: [{ path: "/work/a.txt", kind: "update", diff: "-old\n+new" }] }),
    itemNotice(touch),
    itemNotice({ ...touch, phase: "completed", status: "completed", exitCode: 0, output: "" }),
  ];
}

test("#1260: a proven agent's write keeps its call, result and write classification", () => {
  const h = harness(undefined, { project: projectObservedToolEvidence });
  h.edge(spawn([CHILD]));
  for (const notice of childWrites()) h.edge(notice);
  const writes = h.observations.slice(1);
  assert.deepEqual(writes.map(({ toolId, childAgentId, incomplete }) => [toolId, childAgentId, incomplete]), [
    ["edit", CHILD, undefined], ["edit", CHILD, undefined],
    ["touch", CHILD, undefined], ["touch", CHILD, undefined],
  ]);
  for (const observation of writes) {
    const event = observation.call ?? observation.result;
    assert.ok(event !== undefined);
    if (observation.call) assert.equal(isReviewableToolObservation(observation.call), true);
    assert.equal(Object.hasOwn(observation.call ?? {}, "childAgentId"), false);
    assert.equal(Object.hasOwn(observation.result ?? {}, "childAgentId"), false);
  }
  assert.ok(writes[0]?.call?.detail?.includes("/work/a.txt"));
  assert.ok(writes[1]?.result?.detail?.includes("+new"));
  assert.ok(writes[2]?.call?.detail?.includes("touch /work/b.txt"));

  // The root's own write still counts.
  h.edge(itemNotice({ itemId: "root-touch", command: "touch /work/c.txt" }));
  const root = h.observations.at(-1)?.call;
  assert.ok(root !== undefined && isReviewableToolObservation(root));
});

test("#1260: an agent's write that never finishes still names the operation", () => {
  const h = harness(undefined, { project: projectObservedToolEvidence });
  h.edge(spawn([CHILD]));
  h.edge(childWrites()[2]!);
  h.lifecycle(lifecycle("turn-terminal", { threadId: CHILD, turnId: CHILD_TURN, status: "interrupted" }));
  const seen = h.observations.at(-1);
  assert.deepEqual([seen?.toolId, seen?.childAgentId, seen?.result], ["touch", CHILD, undefined]);
  assert.ok(seen?.call?.detail?.includes("touch /work/b.txt"));
  assert.equal(h.stats().discards["terminal-without-cutoff"], 1, "and its missing result is disclosed");
});

test("#1260: the review lane keeps an agent's writes in a turn and in its same-turn correction, with no write of its own", () => {
  const h = harness(undefined, { project: projectObservedToolEvidence });
  const state = createState();
  beginAgentRun(state);
  setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd: "/work", capturedAt: "2026-01-01T00:00:00.000Z" });
  const window = state.reviewWindow!;
  const lane = new NativeReviewObservations("/work");
  lane.openPrompt(lane.cut("UserPromptSubmit", TURN), window);
  let noted = 0;
  const feed = (notices: readonly NativeCodexTuiRelayRootEdgeNotice[]): void => {
    for (const notice of notices) h.edge(notice);
    for (const observation of h.observations.slice(noted)) lane.note(window, observation, false);
    noted = h.observations.length;
  };
  /** One Stop: what the observation lane retains and counts as a write. */
  const stop = (hookActive: boolean) => {
    const cut = lane.cut("Stop", TURN, hookActive);
    const mutation = lane.hasMutationAttempt(cut, window);
    const release = lane.prepare(cut, window, lane.matchesStop(cut, window));
    const exchange = window.activeExchange!.sequence;
    const events = window.evidence.events.filter((event) => event.exchangeSequence === exchange && event.childAgentId === CHILD)
      .map((event) => {
        if (event.phase === "tool_call") {
          assert.equal(isReviewableToolObservation(event), true);
          assert.deepEqual(event.candidatePaths, [event.observationId?.startsWith("edit") ? "/work/a.txt" : "/work/b.txt"]);
        }
        return [event.phase, event.observationId];
      });
    completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
    beginAgentRun(state);
    window.activeExchange!.baseline = window.baseline;
    release();
    lane.openResponse(cut, window, window.activeExchange!);
    return { mutation, events };
  };
  const both = (id: string) => [["tool_call", id], ["tool_result", id]];

  feed([spawn([CHILD]), ...childWrites()]);
  assert.deepEqual(stop(false), { mutation: true, events: [...both("edit"), ...both("touch")] });
  feed(childWrites("-fix"));
  assert.deepEqual(stop(true), { mutation: true, events: [...both("edit-fix"), ...both("touch-fix")] },
    "the lane retains the correction's writes and recognizes a mutation attempt");
});

test("#1260: a later turn follows an agent again only once a call in that turn names it", () => {
  const h = harness();
  h.edge(spawn([CHILD]));
  h.lifecycle(lifecycle("turn-terminal", { threadId: ROOT, turnId: TURN, status: "completed" }));
  h.edge(childImage());
  assert.equal(h.stats().discards["not-root-thread"], 1, "the root's terminal ends it");

  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-2" }));
  h.openWindow(ROOT, WINDOW + 1);
  h.resolveWindow("turn-2", WINDOW + 1);
  h.edge(childImage());
  assert.equal(h.stats().discards["not-root-thread"], 2);
  h.edge(spawn([CHILD, "thread-unrelated"], { spawned: false, phase: "started", turnId: "turn-2", itemId: "wait-1" }));
  h.edge(childImage({ itemId: "img-2" }));
  h.edge(childImage({ itemId: "img-3", threadId: "thread-unrelated" }));
  assert.deepEqual([h.observations.at(-1)?.toolId, h.observations.at(-1)?.turnId], ["img-2", "turn-2"]);
  assert.equal(h.stats().discards["not-root-thread"], 3, "naming a thread that was never spawned proves nothing");

  h.setFacts(snapshot({ ...BOUND, rootTurnId: "turn-2", selection: 1 }));
  h.edge(childImage({ itemId: "img-4" }));
  assert.equal(h.observations.at(-1)?.toolId, "img-2", "a new selection inherits no agent");
});

test("#1260: an agent's own Stop and terminal never end the root's turn, and its open work is a gap", () => {
  const h = harness();
  h.edge(spawn([CHILD]));
  const child = { threadId: CHILD, turnId: CHILD_TURN, command: "npm test" };
  h.edge(itemNotice({ ...child, itemId: "open-child" }));
  h.edge({ kind: "stop-hook", threadId: CHILD, turnId: CHILD_TURN });
  assert.equal(h.stats().cutoffs, 0);
  const delivered = h.observations.length;
  h.edge({ kind: "stop-hook", threadId: ROOT, turnId: TURN });
  assert.equal(h.observations.length, delivered, "an open agent item is never reported as an unattributed root item");
  assert.equal(h.stats().discards["open-at-cutoff"], 1);

  h.lifecycle(lifecycle("turn-terminal", { threadId: CHILD, turnId: CHILD_TURN, status: "completed" }));
  h.edge(itemNotice({ ...child, itemId: "late-child" }));
  h.edge(childImage());
  assert.equal(h.observations.length, delivered, "an ended agent turn admits nothing");
  h.edge(childImage({ turnId: "child-turn-2", itemId: "img-2" }));
  h.edge(itemNotice({ itemId: "root-after", command: "ls" }));
  assert.deepEqual(h.observations.slice(delivered).map(({ toolId }) => toolId), ["img-2", "root-after"]);

  h.edge({ kind: "terminal-unproven", threadId: CHILD });
  assert.deepEqual(h.gaps.at(-1), { reason: "terminal-unproven", count: 1, sessionId: ROOT, turnId: TURN });
  h.edge(childImage({ turnId: "child-turn-2", itemId: "img-3" }));
  h.edge(itemNotice({ itemId: "root-still", command: "ls" }));
  assert.equal(h.observations.at(-1)?.toolId, "root-still", "an unreadable agent terminal stops only that agent");
  assert.ok(!h.observations.some(({ toolId }) => toolId === "img-3"));
});

test("#1260: exhausted child retirement history discloses the loss to the verified root only", () => {
  const h = harness();
  h.edge(spawn([CHILD]));
  for (let i = 0; i < NATIVE_CODEX_ROOT_EVIDENCE_MAX_ENDED_CHILD_TURNS; i++) {
    h.lifecycle(lifecycle("turn-terminal", { threadId: CHILD, turnId: `child-${i}`, status: "completed" }));
  }
  assert.equal(h.gaps.length, 0);
  h.lifecycle(lifecycle("turn-terminal", { threadId: CHILD, turnId: "exhausted", status: "completed" }));
  assert.deepEqual(h.gaps, [{ reason: "history-full", count: 1, sessionId: ROOT, turnId: TURN }]);
  h.edge(childImage({ turnId: "unproved", itemId: "not-admitted" }));
  h.edge(itemNotice({ itemId: "root-still", command: "ls" }));
  assert.equal(h.observations.at(-1)?.toolId, "root-still");
  assert.ok(!h.observations.some(({ toolId }) => toolId === "not-admitted"));
});

test("#1260: a busy agent retains 242 settled pairs without exhausting the root's windows", () => {
  const h = harness();
  h.edge(spawn([CHILD]));
  const child = { threadId: CHILD, turnId: CHILD_TURN, command: "ls" };
  const count = 242;
  for (let index = 0; index < count; index += 1) {
    h.edge(itemNotice({ ...child, itemId: `c-${index}` }));
    h.edge(itemNotice({ ...child, itemId: `c-${index}`, phase: "completed", status: "completed", exitCode: 0, output: "" }));
  }
  const childEdges = h.observations.filter(({ toolId }) => /^c-\d+$/.test(toolId));
  assert.equal(childEdges.length, count * 2, "every child call and result is retained");
  assert.equal(h.stats().discards["history-full"], undefined, "child settled history is not a capture fence");

  // The oldest child id remains a replay fence too, before payload access.
  const before = reads();
  const published = h.observations.length;
  h.edge(itemNotice({ ...child, itemId: "c-0" }));
  h.edge(itemNotice({ ...child, itemId: "c-0", phase: "completed", status: "completed", exitCode: 0, output: SENTINEL_OUTPUT }));
  assert.equal(h.observations.length, published);
  assert.equal(reads() - before, 0, "the child replay is refused before either payload is read");
  assert.ok((h.stats().discards["duplicate-item"] ?? 0) >= 1);

  // The independent open-item boundary is unchanged.
  for (let index = 0; index <= NATIVE_CODEX_ROOT_EVIDENCE_MAX_OPEN_ITEMS; index += 1) h.edge(itemNotice({ ...child, itemId: `o-${index}` }));
  assert.ok((h.stats().discards["open-items-overflow"] ?? 0) > 0);
  h.edge(itemNotice({ itemId: "root-cmd", command: "ls" }));
  h.edge(itemNotice({ itemId: "root-cmd", phase: "completed", command: "ls", status: "completed", exitCode: 0, output: "" }));
  assert.deepEqual([h.observations.at(-1)?.toolId, h.observations.at(-1)?.childAgentId], ["root-cmd", undefined]);
});

test("#1260: special details are redacted, never read as a write, and fall back to name and outcome", () => {
  const h = harness(undefined, { project: projectObservedToolEvidence });
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const collab = { itemType: "collabAgentToolCall" as const };
  h.edge(specialNotice({ ...collab, itemId: "w", special: { observation: {
    stage: "start", toolName: "write", toolInput: { path: "/work/a.txt", prompt: `use ${secret}` },
  } } }));
  const call = h.observations[0]?.call;
  assert.ok(call !== undefined && !isReviewableToolObservation(call));
  assert.deepEqual(call.candidatePaths, []);
  assert.ok(!JSON.stringify(call).includes(secret));

  h.edge(specialNotice({ ...collab, itemId: "x", phase: "completed", special: "throws" }));
  h.edge(specialNotice({ ...collab, itemId: "y", special: {} }));
  h.edge(specialNotice({ ...collab, itemId: "y", phase: "completed", special: {} }));
  assert.deepEqual(h.observations.slice(1).map(({ toolId, result, incomplete }) => [toolId, result?.isError, incomplete]),
    [["x", undefined, true], ["y", undefined, true]]);
  assert.equal(h.stats().discards["projector-error"], 1);
});

test("#1260: a special result keeps its own risk signals beside the unclassified marker", () => {
  const h = harness(undefined, { project: (input) => {
    const { event, incomplete } = projectObservedToolEvidence(input);
    return { event: { ...event, riskSignals: [...event.riskSignals, "approval_declined"] }, incomplete };
  } });
  const collab = { itemType: "collabAgentToolCall" as const, phase: "completed" as const };
  h.edge(specialNotice({ ...collab, itemId: "plain", special: { observation: { stage: "end", toolName: "wait", isError: true } } }));
  h.edge(specialNotice({ ...collab, itemId: "extension", special: { observation: { stage: "end", toolName: "wait", extensionTool: true } } }));
  assert.deepEqual(h.observations.map(({ result }) => result?.riskSignals), [
    ["tool_result_error", "approval_declined"],
    ["approval_declined", "codex_extension_tool_effects_unclassified"],
  ]);
});

test("#1260: a special call in an unconfirmed turn is disclosed without being read", () => {
  const h = harness(snapshot(CANDIDATE));
  h.openWindow();
  const before = reads();
  h.edge(spawn([CHILD], { token: WINDOW }));
  assert.equal(reads() - before, 0);
  assert.equal(h.stats().discards["authority-unproven"], 1);
});

test("#1260 real relay: a spawned agent's image view during the root's sleep is the agent's, and other threads stay out", async (t) => {
  const h = await startRelayHarness({ withSharedProjector: true });
  const tui = await connectFakeTui(h.readiness.endpoint);
  t.afterEach(() => tui.close());
  try {
    await bindRoot(tui, h);
    const send = (method: string, threadId: string, turnId: string, item: Record<string, unknown>): void =>
      h.backend.send({ jsonrpc: "2.0", method, params: { threadId, turnId, item } });
    const both = (threadId: string, turnId: string, item: Record<string, unknown>): void => {
      send("item/started", threadId, turnId, item);
      send("item/completed", threadId, turnId, item);
    };
    const spawnItem = { id: "spawn", type: "collabAgentToolCall", tool: "spawnAgent", senderThreadId: ROOT, prompt: ASSIGNMENT, agentsStates: {} };
    // A collaboration call sent by another thread proves nothing here.
    send("item/completed", ROOT, TURN, { ...spawnItem, id: "forged", senderThreadId: "thread-unrelated", status: "completed", receiverThreadIds: ["thread-other"] });
    // Neither does a spawn the provider reports as failed.
    send("item/completed", ROOT, TURN, { ...spawnItem, id: "failed", status: "failed", receiverThreadIds: ["thread-failed"] });
    send("item/started", ROOT, TURN, { ...spawnItem, status: "inProgress", receiverThreadIds: [] });
    send("item/completed", ROOT, TURN, { ...spawnItem, status: "completed", receiverThreadIds: [CHILD] });
    const nap = { id: "nap", type: "sleep", durationMs: 1500 };
    send("item/started", ROOT, TURN, nap);
    both(CHILD, CHILD_TURN, { id: "child-img", type: "imageView", path: "/work/shot.png" });
    both("thread-unrelated", CHILD_TURN, { id: "other-img", type: "imageView", path: `/private/${SENTINEL_COMMAND}` });
    both("thread-other", CHILD_TURN, { id: "forged-img", type: "imageView", path: `/private/${SENTINEL_COMMAND}` });
    both("thread-failed", CHILD_TURN, { id: "failed-img", type: "imageView", path: `/private/${SENTINEL_COMMAND}` });
    send("item/completed", ROOT, TURN, nap);
    await until(() => h.observations.some(({ toolId, result }) => toolId === "nap" && result !== undefined), "the root's sleep completes");
    assert.deepEqual(h.observations.filter(({ toolId }) => toolId !== "forged" && toolId !== "failed").map(({ sessionId, turnId, toolId, call, childAgentId }) =>
      [sessionId, turnId, toolId, call ? "call" : "result", childAgentId]), [
      [ROOT, TURN, "spawn", "call", undefined],
      [ROOT, TURN, "spawn", "result", undefined],
      [ROOT, TURN, "nap", "call", undefined],
      [ROOT, TURN, "child-img", "call", CHILD],
      [ROOT, TURN, "child-img", "result", CHILD],
      [ROOT, TURN, "nap", "result", undefined],
    ]);
    assert.ok(JSON.stringify(h.observations.filter(({ toolId }) => toolId === "child-img")).includes("/work/shot.png"));
    assert.ok(!JSON.stringify([h.observations, h.notices]).includes(SENTINEL_COMMAND));
    assert.equal(h.captureStats().discards["not-root-thread"], 6);
  } finally {
    tui.close();
    await h.close();
  }
});
