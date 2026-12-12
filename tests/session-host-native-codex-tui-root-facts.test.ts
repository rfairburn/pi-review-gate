/**
 * Pure retained ordinary-fresh Codex root-facts binder.
 *
 * These tests drive only the closed relay metadata union: no socket, provider,
 * model, relay, or process is involved. They prove the settled binding rule
 * (empty owned-backend witness + one genuine TUI + one initial fresh start + own
 * matched first work), sticky fail-closed withdrawal, helper/child exclusion,
 * root-scoped current tool state, and current-snapshot watch delivery without
 * wire-event replay. They do NOT prove that a live provider's start/turn
 * sequence matches, and they never claim a general root selector.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { NativeCodexTuiRelayMetadataEvent } from "../src/session-host/native-codex-tui-relay";
import {
  createNativeCodexTuiRootFactsBinder,
  type NativeCodexTuiRootFactsBinder,
  type NativeCodexTuiRootFactsSnapshot,
  type NativeCodexTuiRootToolFact,
  type NativeCodexTuiRootWithdrawalReason,
} from "../src/session-host/native-codex-tui-root-facts";

/* --------------------------------------------------------------- fixtures */

const C = "connection-one";
const C2 = "connection-two";
const A = "thread-a";

function initialize(connectionId = C, humanApprovalRequired = true): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "genuine-tui-initialize",
    connectionId,
    sequence: 1,
    clientName: "codex-tui",
    humanApprovalRequired,
  };
}

interface CandidateOptions {
  readonly requestIdKind?: "native" | "native-helper";
  readonly parentThreadId?: string;
  readonly ephemeral?: boolean;
  readonly connectionId?: string;
}

function startCandidate(threadId: string, options: CandidateOptions = {}): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "thread-candidate",
    connectionId: options.connectionId ?? C,
    sequence: 2,
    origin: "thread-start",
    requestIdKind: options.requestIdKind ?? "native",
    threadId,
    ...(options.parentThreadId === undefined ? {} : { parentThreadId: options.parentThreadId }),
    ...(options.ephemeral === undefined ? {} : { ephemeral: options.ephemeral }),
  };
}

function advancedCandidate(
  threadId: string,
  origin: "thread-resume" | "thread-fork",
  requestIdKind: "native" | "native-helper" = "native",
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "thread-candidate",
    connectionId: C,
    sequence: 2,
    origin,
    requestIdKind,
    threadId,
  };
}

/** #839: a non-helper resume or fork candidate with its own exact request shape. */
function selectedCandidate(
  threadId: string,
  origin: "thread-resume" | "thread-fork",
  extra: { readonly requestedThreadId?: string; readonly parentThreadId?: string; readonly ephemeral?: boolean } = {},
): NativeCodexTuiRelayMetadataEvent {
  return { kind: "thread-candidate", connectionId: C, sequence: 2, origin, requestIdKind: "native", threadId, ...extra };
}

function work(
  threadId: string,
  turnId: string,
  requestIdKind: "native" | "native-helper" = "native",
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "turn-work-target",
    connectionId: C,
    sequence: 3,
    requestIdKind,
    threadId,
    turnId,
  };
}

interface ItemOptions {
  readonly itemId?: string;
  readonly turnId?: string;
  readonly connectionId?: string;
}

function item(
  threadId: string | undefined,
  toolCategory: NativeCodexTuiRootToolFact["category"] | undefined,
  phase: "started" | "completed" = "started",
  options: ItemOptions = {},
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "item-phase",
    connectionId: options.connectionId ?? C,
    sequence: 4,
    phase,
    itemKind: "commandExecution",
    itemId: options.itemId ?? "item-1",
    ...(threadId === undefined ? {} : { threadId }),
    ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
    ...(toolCategory === undefined ? {} : { toolCategory }),
  };
}

function attested(): NativeCodexTuiRootFactsBinder {
  const binder = createNativeCodexTuiRootFactsBinder();
  binder.attestEmptyBackend();
  return binder;
}

function boundBinder(): NativeCodexTuiRootFactsBinder {
  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate(A));
  binder.observe(work(A, "turn-1"));
  return binder;
}

function toolOf(snapshot: NativeCodexTuiRootFactsSnapshot): NativeCodexTuiRootToolFact | undefined {
  return snapshot.tool;
}

/* ================================================================= tests */

test("a genuine initialize establishes one generation and publishes no root", () => {
  const binder = createNativeCodexTuiRootFactsBinder();
  assert.deepEqual(binder.current(), { phase: "empty" });

  binder.observe(initialize());
  assert.deepEqual(binder.current(), { phase: "connected", connectionId: C });
  assert.equal("rootThreadId" in binder.current(), false);
  assert.equal("tool" in binder.current(), false);

  // A duplicate initialize on the same generation changes nothing.
  binder.observe(initialize());
  assert.deepEqual(binder.current(), { phase: "connected", connectionId: C });

  // A non-genuine initialize (no human-approval capability) never fences.
  binder.observe(initialize("connection-other", false));
  assert.deepEqual(binder.current(), { phase: "connected", connectionId: C });
});

test("binding requires the empty owned-backend witness and the first own work, not the candidate", () => {
  const withoutAttestation = createNativeCodexTuiRootFactsBinder();
  withoutAttestation.observe(initialize());
  withoutAttestation.observe(startCandidate(A));
  // Without the empty-backend witness no fresh candidate binding is named.
  assert.deepEqual(withoutAttestation.current(), { phase: "candidate", connectionId: C });
  withoutAttestation.observe(work(A, "turn-1"));
  assert.deepEqual(withoutAttestation.current(), {
    phase: "withdrawn",
    connectionId: C,
    withdrawal: "backend-attestation-unavailable",
  });
  // Attesting after the withdrawal can never revive the source.
  withoutAttestation.attestEmptyBackend();
  withoutAttestation.observe(work(A, "turn-2"));
  assert.equal(withoutAttestation.current().phase, "withdrawn");

  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate(A));
  // A start response alone is a candidate, never a root publication. With the
  // whole fresh proof short of the first own turn it names the owner-private
  // fresh candidate binding, and its async queue is positively empty.
  assert.deepEqual(binder.current(), { phase: "candidate", connectionId: C, candidateThreadId: A, asyncInput: "none" });
  assert.equal("rootThreadId" in binder.current(), false);
  assert.equal("rootTurnId" in binder.current(), false);

  binder.observe(work(A, "turn-1"));
  assert.deepEqual(binder.current(), {
    phase: "bound",
    connectionId: C,
    rootThreadId: A,
    rootTurnId: "turn-1",
    asyncInput: "none",
  });
});

test("helper and child traffic never becomes the root and never withdraws an ordinary root", () => {
  const binder = attested();
  binder.observe(initialize());

  // Helper-labelled starts, ephemeral starts, and parented starts are all
  // structural non-candidates.
  binder.observe(startCandidate("helper-thread", { requestIdKind: "native-helper" }));
  binder.observe(startCandidate("ephemeral-thread", { ephemeral: true }));
  binder.observe(startCandidate("child-thread", { parentThreadId: A }));
  assert.deepEqual(binder.current(), { phase: "connected", connectionId: C });

  binder.observe(startCandidate(A));
  assert.equal(binder.current().phase, "candidate");

  // Helper selection and helper work are ignored while the candidate is private.
  binder.observe(advancedCandidate("helper-resume", "thread-resume", "native-helper"));
  binder.observe(advancedCandidate("helper-fork", "thread-fork", "native-helper"));
  binder.observe(work("helper-thread", "helper-turn", "native-helper"));
  assert.deepEqual(binder.current(), { phase: "candidate", connectionId: C, candidateThreadId: A, asyncInput: "none" });

  binder.observe(work(A, "turn-1"));
  assert.deepEqual(binder.current(), {
    phase: "bound",
    connectionId: C,
    rootThreadId: A,
    rootTurnId: "turn-1",
    asyncInput: "none",
  });

  // A default helper (native-helper, ephemeral, parentless) must not withdraw
  // the ordinary rooted row.
  binder.observe(startCandidate("helper-ephemeral", { requestIdKind: "native-helper", ephemeral: true }));
  binder.observe(advancedCandidate("helper-resume", "thread-resume", "native-helper"));
  binder.observe(work("child-thread", "child-turn", "native-helper"));
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().rootThreadId, A);
  assert.equal(binder.current().rootTurnId, "turn-1");
});

test("#839: a later primary start, exact resume, or fork re-arms on the successor; the old root never returns", () => {
  const selections: Array<{ readonly label: string; readonly event: NativeCodexTuiRelayMetadataEvent }> = [
    { label: "/new", event: startCandidate("thread-b") },
    { label: "/resume", event: selectedCandidate("thread-b", "thread-resume", { requestedThreadId: "thread-b" }) },
    { label: "/fork", event: selectedCandidate("thread-b", "thread-fork", { requestedThreadId: A }) },
  ];
  for (const { label, event } of selections) {
    const binder = boundBinder();
    binder.observe(item(A, "command", "started", { itemId: "tool-a", turnId: "turn-1" }));
    binder.observe(event);
    // Every root fact of A is gone at once; B is a candidate, never yet a root.
    assert.deepEqual(binder.current(), {
      phase: "candidate",
      connectionId: C,
      selection: 1,
      candidateThreadId: "thread-b",
      asyncInput: "none",
    }, label);
    assert.equal(binder.callbackFacts(), null, `${label}: no callback root before the successor binds`);
    // Its own first turn binds it exactly as the first root was bound.
    binder.observe(work("thread-b", "turn-b1"));
    assert.deepEqual(binder.current(), {
      phase: "bound",
      connectionId: C,
      selection: 1,
      rootThreadId: "thread-b",
      rootTurnId: "turn-b1",
      asyncInput: "none",
    }, label);
    assert.equal(binder.callbackFacts()?.threadId, "thread-b", label);
    // Work on the previous root afterwards is foreign work: a permanent withdrawal.
    binder.observe(work(A, "turn-late"));
    assert.deepEqual(binder.current(), { phase: "withdrawn", connectionId: C, withdrawal: "work-on-another-thread" }, label);
  }

  // A re-arm before the first root ever bound follows the same rule.
  const unbound = attested();
  unbound.observe(initialize());
  unbound.observe(startCandidate(A));
  unbound.observe(startCandidate("thread-b"));
  assert.deepEqual(unbound.current(), {
    phase: "candidate",
    connectionId: C,
    selection: 1,
    candidateThreadId: "thread-b",
    asyncInput: "none",
  });

  // Back to the first thread is one more selection, never the old epoch.
  const back = boundBinder();
  back.observe(startCandidate("thread-b"));
  back.observe(selectedCandidate(A, "thread-resume", { requestedThreadId: A }));
  assert.equal(back.current().candidateThreadId, A);
  assert.equal(back.current().selection, 2);
});

/** This connection's own successful root `turn/start`, ordered after relay sequence `after`. */
function orderedWork(threadId: string, turnId: string, after: number, sequence = after + 1): NativeCodexTuiRelayMetadataEvent {
  return { kind: "turn-work-target", connectionId: C, sequence, requestAfterSequence: after, requestIdKind: "native", threadId, turnId };
}

/** A bound A, then B's question evidence, then the exact resume of B (relay sequence 2). */
function resumedWithEvidence(evidence: readonly NativeCodexTuiRelayMetadataEvent[]): ReturnType<typeof boundBinder> {
  const binder = boundBinder();
  for (const event of evidence) binder.observe(event);
  assert.equal(binder.current().asyncInput, "none", "B's evidence never changes A");
  binder.observe(selectedCandidate("thread-b", "thread-resume", { requestedThreadId: "thread-b" }));
  assert.equal(binder.current().candidateThreadId, "thread-b");
  assert.equal(binder.current().asyncInput, "unknown", "never pending, never a false none");
  return binder;
}

test("#839: pre-response questions on a resumed thread stay unknown until a provably newer own turn ends", () => {
  for (const evidence of [questionsEvent("thread-b", "call-q", 1, "turn-g"), unreadableEvent("questions", "thread-b", "turn-g")]) {
    const binder = resumedWithEvidence([evidence]);
    // Any terminal from before or around the selection may be a stale copy,
    // including the evidence's own turn: none of them is proof.
    for (const turn of ["turn-old", "turn-g"]) {
      binder.observe(terminalEvent("thread-b", turn));
      assert.equal(binder.current().asyncInput, "unknown", `${turn}'s terminal is not proof`);
    }
    // An own turn without request-order evidence proves nothing either.
    const unordered = resumedWithEvidence([evidence]);
    unordered.observe(work("thread-b", "turn-b1"));
    unordered.observe(terminalEvent("thread-b", "turn-b1"));
    assert.equal(unordered.current().asyncInput, "unknown", "an unordered turn's terminal is not proof");
    // The first own turn started after the selection: its live terminal is.
    binder.observe(orderedWork("thread-b", "turn-b1", 2));
    assert.equal(binder.current().rootTurnId, "turn-b1");
    assert.equal(binder.current().asyncInput, "unknown");
    binder.observe(terminalEvent("thread-b", "turn-b1"));
    assert.equal(binder.current().asyncInput, "none", "a provably newer own turn's live terminal resolves it");
  }
});

test("#839: a provably newer first turn that ends before its start response resolves the inherited queue", () => {
  for (const lateGap of [false, true]) {
    const binder = resumedWithEvidence([questionsEvent("thread-b", "call-q", 1, "turn-g")]);
    binder.observe(terminalEvent("thread-b", "turn-b1"));
    assert.equal(binder.current().asyncInput, "unknown", "the terminal alone is not proof");
    if (lateGap) binder.observe(unreadableEvent("questions", undefined));
    binder.observe(orderedWork("thread-b", "turn-b1", 2));
    assert.equal(binder.current().asyncInput, lateGap ? "unknown" : "none",
      lateGap ? "evidence after that terminal keeps its own knowledge" : "the confirmed turn's earlier live terminal resolves it");
  }
  // A request ordered BEFORE the selection is not provably newer.
  const early = resumedWithEvidence([questionsEvent("thread-b", "call-q", 1, "turn-g")]);
  early.observe(terminalEvent("thread-b", "turn-b1"));
  early.observe(orderedWork("thread-b", "turn-b1", 1, 3));
  assert.equal(early.current().asyncInput, "unknown");
});

test("#839: an old terminal replay cannot erase a gap after a fresh early terminal", () => {
  const binder = boundBinder();
  binder.observe({ ...questionsEvent("thread-b", "call-old", 1, "turn-old"), sequence: 4 });
  binder.observe({ ...terminalEvent("thread-b", "turn-old"), sequence: 5 });
  binder.observe({ ...selectedCandidate("thread-b", "thread-resume", { requestedThreadId: "thread-b" }), sequence: 6 });
  binder.observe({ ...terminalEvent("thread-b", "turn-b1"), sequence: 7 });
  binder.observe({ ...unreadableEvent("questions", undefined), sequence: 8 });
  binder.observe({ ...terminalEvent("thread-b", "turn-old"), sequence: 9 });
  binder.observe(orderedWork("thread-b", "turn-b1", 6, 10));
  assert.equal(binder.current().asyncInput, "unknown", "the gap came after the authenticated boundary");
  binder.observe(orderedWork("thread-b", "turn-b2", 10, 11));
  binder.observe({ ...terminalEvent("thread-b", "turn-b2"), sequence: 12 });
  assert.equal(binder.current().asyncInput, "none", "the later live boundary covers the gap");
});

test("#839: an early terminal preserves a later turn's item-scoped gap", () => {
  const binder = boundBinder();
  binder.observe({ ...selectedCandidate("thread-b", "thread-resume", { requestedThreadId: "thread-b" }), sequence: 4 });
  binder.observe(orderedWork("thread-b", "turn-b1", 4, 5));
  binder.observe({ ...terminalEvent("thread-b", "turn-b1"), sequence: 6 });
  binder.observe({ ...terminalEvent("thread-b", "turn-b2"), sequence: 7 });
  binder.observe({
    kind: "async-input-unreadable", connectionId: C, sequence: 8,
    source: "questions", threadId: "thread-b", turnId: "turn-b3", itemId: "call-b3",
  });
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(orderedWork("thread-b", "turn-b2", 6, 9));
  assert.equal(binder.current().asyncInput, "unknown", "the gap arrived after b2's terminal");
  binder.observe(orderedWork("thread-b", "turn-b3", 7, 10));
  assert.equal(binder.current().asyncInput, "unknown", "b3's gap survives promotion");
  binder.observe({ ...terminalEvent("thread-b", "turn-b3"), sequence: 11 });
  assert.equal(binder.current().asyncInput, "none");
});

test("#839: stale terminals and replays never resolve the inherited queue", () => {
  // Another turn binding, then a replay of an old terminal.
  const replay = resumedWithEvidence([questionsEvent("thread-b", "call-q", 1, "turn-g")]);
  replay.observe(terminalEvent("thread-b", "turn-old"));
  replay.observe(orderedWork("thread-b", "turn-b1", 2));
  replay.observe(terminalEvent("thread-b", "turn-old"));
  replay.observe(terminalEvent("thread-b", "turn-g"));
  assert.equal(replay.current().asyncInput, "unknown");
  // Many stale terminals before binding change nothing.
  const crowded = resumedWithEvidence([questionsEvent("thread-b", "call-q", 1, "turn-g")]);
  for (let index = 0; index < 12; index += 1) {
    crowded.observe({ ...terminalEvent("thread-b", `turn-old-${index}`), sequence: 3 + index });
  }
  assert.equal(crowded.current().asyncInput, "unknown");
  crowded.observe(orderedWork("thread-b", "turn-b1", 14, 15));
  crowded.observe({ ...terminalEvent("thread-b", "turn-b1"), sequence: 16 });
  assert.equal(crowded.current().asyncInput, "none");
  // A later provably newer turn recovers when the first one was unordered.
  const later = resumedWithEvidence([questionsEvent("thread-b", "call-q", 1, "turn-g")]);
  later.observe(work("thread-b", "turn-b1"));
  later.observe(terminalEvent("thread-b", "turn-b1"));
  assert.equal(later.current().asyncInput, "unknown");
  later.observe(orderedWork("thread-b", "turn-b2", 14, 15));
  later.observe({ ...terminalEvent("thread-b", "turn-b2"), sequence: 16 });
  assert.equal(later.current().asyncInput, "none");
});

test("#839: selection evidence is per thread and bounded", () => {
  // A selected thread that published nothing starts with an empty queue.
  const quiet = boundBinder();
  quiet.observe(questionsEvent("thread-b", "call-q", 1, "turn-g"));
  quiet.observe(startCandidate("thread-c"));
  assert.equal(quiet.current().asyncInput, "none");
  // Evidence is consumed by its own selection only, and survives other ones.
  quiet.observe(selectedCandidate("thread-b", "thread-resume", { requestedThreadId: "thread-b" }));
  assert.equal(quiet.current().asyncInput, "unknown");

  // Past the bound, every later selection is conservatively unknown.
  const crowded = boundBinder();
  for (let index = 0; index <= 64; index += 1) crowded.observe(questionsEvent(`thread-q${index}`, `call-${index}`, 1, "turn-g"));
  assert.equal(crowded.current().asyncInput, "none");
  crowded.observe(startCandidate("thread-fresh"));
  assert.equal(crowded.current().asyncInput, "unknown");

  // A withdrawal forgets everything.
  const gone = boundBinder();
  gone.observe(questionsEvent("thread-b", "call-q", 1, "turn-g"));
  gone.observe(work("thread-other", "turn-x"));
  assert.equal(gone.current().phase, "withdrawn");
});

test("#839: an inexact or parented resume, a parented fork, and a re-arm past the bound withdraw permanently", () => {
  const inexact = boundBinder();
  inexact.observe(advancedCandidate("thread-other", "thread-resume"));
  assert.deepEqual(inexact.current(), { phase: "withdrawn", connectionId: C, withdrawal: "thread-selection-advanced" });
  const mismatch = boundBinder();
  mismatch.observe(selectedCandidate("thread-other", "thread-resume", { requestedThreadId: "thread-asked" }));
  assert.deepEqual(mismatch.current(), { phase: "withdrawn", connectionId: C, withdrawal: "thread-selection-advanced" });
  for (const origin of ["thread-resume", "thread-fork"] as const) {
    for (const shape of [{ parentThreadId: A }, { ephemeral: true }]) {
      const binder = boundBinder();
      binder.observe(selectedCandidate("thread-child", origin, { requestedThreadId: "thread-child", ...shape }));
      assert.deepEqual(binder.current(), { phase: "withdrawn", connectionId: C, withdrawal: "thread-selection-advanced" });
      assert.equal("rootThreadId" in binder.current(), false);
    }
  }
  // A parented or ephemeral START stays ignored child/helper structure.
  const child = boundBinder();
  child.observe(startCandidate("thread-child", { parentThreadId: A }));
  child.observe(startCandidate("thread-eph", { ephemeral: true }));
  assert.equal(child.current().rootThreadId, A);
  assert.equal(child.current().selection, undefined);

  const bounded = boundBinder();
  for (let index = 1; index <= 64; index += 1) {
    bounded.observe(startCandidate(`thread-${index}`));
    assert.equal(bounded.current().selection, index);
  }
  bounded.observe(startCandidate("thread-65"));
  assert.deepEqual(bounded.current(), { phase: "withdrawn", connectionId: C, withdrawal: "second-primary-thread-start" });
  bounded.observe(work("thread-65", "turn-x"));
  assert.equal(bounded.current().phase, "withdrawn");
});

test("work on another thread or work without a fresh start withdraws", () => {
  const otherThread = boundBinder();
  otherThread.observe(work("thread-b", "turn-2"));
  assert.equal(otherThread.current().phase, "withdrawn");
  assert.equal(otherThread.current().withdrawal, "work-on-another-thread");
  assert.equal("rootThreadId" in otherThread.current(), false);

  const noStart = attested();
  noStart.observe(initialize());
  noStart.observe(work(A, "turn-1"));
  assert.equal(noStart.current().phase, "withdrawn");
  assert.equal(noStart.current().withdrawal, "work-without-fresh-thread");
});

test("connection loss, metadata loss, and a second connection are sticky withdrawals", () => {
  const cases: Array<{
    readonly label: string;
    readonly event: NativeCodexTuiRelayMetadataEvent;
    readonly reason: string;
    readonly closeReason?: string;
  }> = [
    {
      label: "message metadata loss",
      event: {
        kind: "metadata-unavailable",
        connectionId: C,
        sequence: 5,
        scope: "message",
        reason: "json-unreadable",
      },
      reason: "metadata-unavailable",
    },
    {
      label: "connection metadata loss",
      event: {
        kind: "metadata-unavailable",
        connectionId: C,
        sequence: 5,
        scope: "connection",
        reason: "compressed-stream",
      },
      reason: "metadata-unavailable",
    },
    {
      label: "generation closed",
      event: { kind: "generation-closed", connectionId: C, sequence: 5, reason: "client-closed" },
      reason: "generation-closed",
      closeReason: "client-closed",
    },
    {
      label: "second genuine connection",
      event: initialize(C2),
      reason: "second-connection",
    },
    {
      label: "unknown generation",
      event: item(A, "command", "started", { connectionId: C2 }),
      reason: "metadata-unavailable",
    },
  ];

  for (const { label, event, reason, closeReason } of cases) {
    const binder = boundBinder();
    binder.observe(event);
    assert.deepEqual(
      binder.current(),
      { phase: "withdrawn", connectionId: C, withdrawal: reason, ...(closeReason === undefined ? {} : { closeReason }) },
      label,
    );
    assert.equal("rootThreadId" in binder.current(), false, label);
    assert.equal("rootTurnId" in binder.current(), false, label);
    assert.equal("tool" in binder.current(), false, label);
  }

  const beforeInitialize = createNativeCodexTuiRootFactsBinder();
  beforeInitialize.observe(item(A, "command", "started"));
  assert.equal(beforeInitialize.current().phase, "withdrawn");
  assert.equal(beforeInitialize.current().withdrawal, "metadata-unavailable");
});

test("only current root-scoped canonical tool facts are retained, and a new root turn clears them", () => {
  const binder = boundBinder();

  binder.observe(item(A, "command", "started", { itemId: "item-1", turnId: "turn-1" }));
  assert.deepEqual(toolOf(binder.current()), {
    itemId: "item-1",
    category: "command",
    phase: "started",
    turnId: "turn-1",
  });
  assert.ok(Object.isFrozen(binder.current()));
  assert.ok(Object.isFrozen(binder.current().tool));

  // Unrelated, missing, and non-tool item phases are never attributed.
  const beforeUnrelated = binder.current();
  binder.observe(item("thread-b", "command", "started", { itemId: "child", turnId: "turn-1" }));
  binder.observe(item(undefined, "command", "started", { itemId: "missing", turnId: "turn-1" }));
  binder.observe(item(A, undefined, "started", { itemId: "message", turnId: "turn-1" }));
  assert.equal(binder.current(), beforeUnrelated);

  // The current tool's own completion is a rooted fact, not a new tool.
  binder.observe(item(A, "command", "completed", { itemId: "item-1", turnId: "turn-1" }));
  assert.equal(toolOf(binder.current())?.phase, "completed");
  assert.notEqual(binder.current(), beforeUnrelated);

  // The current turn's next start is a scalar replacement.
  binder.observe(item(A, "file-change", "started", { itemId: "item-2", turnId: "turn-1" }));
  assert.deepEqual(toolOf(binder.current()), {
    itemId: "item-2",
    category: "file-change",
    phase: "started",
    turnId: "turn-1",
  });

  // A completion of the previous item (or from an old turn) is rejected.
  binder.observe(item(A, "command", "completed", { itemId: "item-1", turnId: "turn-1" }));
  assert.equal(toolOf(binder.current())?.itemId, "item-2");
  assert.equal(toolOf(binder.current())?.phase, "started");

  // A new root turn clears the old tool.
  binder.observe(work(A, "turn-2"));
  assert.equal(binder.current().rootTurnId, "turn-2");
  assert.equal(toolOf(binder.current()), undefined);

  // A late start from the previous turn cannot repopulate it.
  binder.observe(item(A, "command", "started", { itemId: "stale", turnId: "turn-1" }));
  assert.equal(toolOf(binder.current()), undefined);

  binder.observe(item(A, "mcp-tool", "started", { itemId: "item-3", turnId: "turn-2" }));
  assert.deepEqual(toolOf(binder.current()), {
    itemId: "item-3",
    category: "mcp-tool",
    phase: "started",
    turnId: "turn-2",
  });

  // An old turn's completion is rejected; the current turn's is applied.
  binder.observe(item(A, "mcp-tool", "completed", { itemId: "item-3", turnId: "turn-1" }));
  assert.equal(toolOf(binder.current())?.phase, "started");
  binder.observe(item(A, "mcp-tool", "completed", { itemId: "item-3", turnId: "turn-2" }));
  assert.equal(toolOf(binder.current())?.phase, "completed");
});

test("a later turn's rooted tool start preceding its work response is retained provisionally", () => {
  const binder = boundBinder();

  // The item notification arrives before the turn/start response projection.
  binder.observe(item(A, "command", "started", { itemId: "item-t2", turnId: "turn-2" }));
  // The confirmed current state is still turn 1; the provisional fact is not
  // published as though turn 2 had been selected.
  assert.equal(binder.current().rootTurnId, "turn-1");
  assert.equal(binder.current().tool, undefined);

  binder.observe(work(A, "turn-2"));
  assert.deepEqual(binder.current(), {
    phase: "bound",
    connectionId: C,
    rootThreadId: A,
    rootTurnId: "turn-2",
    tool: { itemId: "item-t2", category: "command", phase: "started", turnId: "turn-2" },
    asyncInput: "none",
  });

  // A later attach sees the positively running current tool immediately.
  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  const unsubscribe = binder.watch((snapshot) => seen.push(snapshot));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]?.tool, {
    itemId: "item-t2",
    category: "command",
    phase: "started",
    turnId: "turn-2",
  });

  // An old turn's completion still cannot change the current T2 tool.
  binder.observe(item(A, "command", "completed", { itemId: "item-t2", turnId: "turn-1" }));
  assert.equal(binder.current().tool?.phase, "started");
  // The current turn's completion applies.
  binder.observe(item(A, "command", "completed", { itemId: "item-t2", turnId: "turn-2" }));
  assert.equal(binder.current().tool?.phase, "completed");
  unsubscribe();
});

test("a provisional tool is adopted only by its own confirmed turn and keeps a known completion", () => {
  const binder = boundBinder();
  binder.observe(item(A, "file-change", "started", { itemId: "item-t2", turnId: "turn-2" }));
  binder.observe(item(A, "file-change", "completed", { itemId: "item-t2", turnId: "turn-2" }));
  binder.observe(work(A, "turn-2"));
  assert.deepEqual(toolOf(binder.current()), {
    itemId: "item-t2",
    category: "file-change",
    phase: "completed",
    turnId: "turn-2",
  });

  const other = boundBinder();
  other.observe(item(A, "command", "started", { itemId: "provisional-t2", turnId: "turn-2" }));
  other.observe(work(A, "turn-3"));
  assert.equal(other.current().rootTurnId, "turn-3");
  assert.equal(other.current().tool, undefined);
});

test("a private pre-bind tool is published at binding only when it can belong to the first root turn", () => {
  const sameTurn = attested();
  sameTurn.observe(initialize());
  sameTurn.observe(startCandidate(A));
  sameTurn.observe(item(A, "command", "started", { itemId: "pre-bind", turnId: "turn-1" }));
  // The candidate snapshot does not publish private root observations.
  assert.deepEqual(sameTurn.current(), { phase: "candidate", connectionId: C, candidateThreadId: A, asyncInput: "none" });
  assert.equal("tool" in sameTurn.current(), false);

  sameTurn.observe(work(A, "turn-1"));
  assert.deepEqual(toolOf(sameTurn.current()), {
    itemId: "pre-bind",
    category: "command",
    phase: "started",
    turnId: "turn-1",
  });

  const staleTurn = attested();
  staleTurn.observe(initialize());
  staleTurn.observe(startCandidate(A));
  staleTurn.observe(item(A, "command", "started", { itemId: "stale", turnId: "turn-old" }));
  staleTurn.observe(work(A, "turn-1"));
  assert.equal(toolOf(staleTurn.current()), undefined);
});

test("watch delivers the current snapshot once, then changes only, with no event replay", () => {
  const binder = boundBinder();
  binder.observe(item(A, "command", "started", { itemId: "item-1", turnId: "turn-1" }));

  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  const unsubscribe = binder.watch((snapshot) => seen.push(snapshot));
  assert.equal(seen.length, 1);
  assert.equal(seen[0], binder.current());
  assert.deepEqual(seen[0], {
    phase: "bound",
    connectionId: C,
    rootThreadId: A,
    rootTurnId: "turn-1",
    tool: { itemId: "item-1", category: "command", phase: "started", turnId: "turn-1" },
    asyncInput: "none",
  });

  // A second concurrent watcher is refused and sees nothing.
  let secondSeen = 0;
  const secondUnsubscribe = binder.watch(() => {
    secondSeen += 1;
  });
  assert.equal(secondSeen, 0);

  binder.observe(item(A, "web-search", "started", { itemId: "item-2", turnId: "turn-1" }));
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.tool?.itemId, "item-2");

  // An event with no observable change does not emit.
  binder.observe(item("thread-child", "command", "started", { itemId: "child" }));
  assert.equal(seen.length, 2);

  unsubscribe();
  secondUnsubscribe();
  binder.observe(work(A, "turn-2"));
  assert.equal(seen.length, 2);
  assert.equal(secondSeen, 0);

  // A later watcher gets exactly one current snapshot: no stored history.
  const late: NativeCodexTuiRootFactsSnapshot[] = [];
  const lateUnsubscribe = binder.watch((snapshot) => late.push(snapshot));
  assert.equal(late.length, 1);
  assert.deepEqual(late[0], binder.current());
  assert.equal(late[0]?.rootTurnId, "turn-2");
  assert.equal(late[0]?.tool, undefined);
  binder.observe(item(A, "dynamic-tool", "started", { itemId: "item-3", turnId: "turn-2" }));
  assert.equal(late.length, 2);
  lateUnsubscribe();

  // A throwing consumer cannot corrupt later relay metadata delivery.
  const throwing = binder.watch(() => {
    throw new Error("consumer boom");
  });
  assert.doesNotThrow(() => binder.observe(item(A, "command", "started", { itemId: "item-4", turnId: "turn-2" })));
  throwing();
});

test("input request and response facts never change the published snapshot (only the private #911 fence keeps them)", () => {
  const binder = boundBinder();
  const before = binder.current();
  binder.observe({
    kind: "input-request",
    connectionId: C,
    sequence: 5,
    requestId: "1",
    method: "item/tool/requestUserInput",
    threadId: A,
  });
  binder.observe({
    kind: "input-response",
    connectionId: C,
    sequence: 6,
    requestId: "1",
    method: "item/tool/requestUserInput",
    hasError: false,
  });
  assert.equal(binder.current(), before);
  assert.equal("tool" in binder.current(), false);
});

test("withdrawal discards every retained root fact", () => {
  const binder = boundBinder();
  binder.observe(item(A, "command", "started", { itemId: "item-1", turnId: "turn-1" }));
  assert.ok(binder.current().tool);

  binder.observe({ kind: "generation-closed", connectionId: C, sequence: 7, reason: "relay-stopped" });
  assert.deepEqual(binder.current(), {
    phase: "withdrawn",
    connectionId: C,
    withdrawal: "generation-closed",
    closeReason: "relay-stopped",
  });
  assert.equal("rootThreadId" in binder.current(), false);
  assert.equal("rootTurnId" in binder.current(), false);
  assert.equal("tool" in binder.current(), false);
});

/* ======================================== fresh candidate binding + async queue */

function questionsEvent(
  threadId: string | undefined,
  itemId: string,
  questionCount: number,
  turnId: string | undefined = "turn-1",
  connectionId = C,
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "async-questions",
    connectionId,
    sequence: 10,
    itemId,
    questionCount,
    ...(threadId === undefined ? {} : { threadId }),
    ...(turnId === undefined ? {} : { turnId }),
  };
}

function replyEvent(
  threadId: string | undefined,
  answers: readonly { readonly itemId: string; readonly index?: number }[],
  connectionId = C,
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "async-question-reply",
    connectionId,
    sequence: 11,
    answers,
    ...(threadId === undefined ? {} : { threadId }),
    turnId: "turn-1",
  };
}

function unreadableEvent(
  source: "questions" | "user-input",
  threadId: string | undefined,
  turnId: string | undefined = "turn-1",
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "async-input-unreadable",
    connectionId: C,
    sequence: 12,
    source,
    ...(threadId === undefined ? {} : { threadId }),
    ...(turnId === undefined ? {} : { turnId }),
  };
}

function terminalEvent(threadId: string, turnId = "turn-1"): NativeCodexTuiRelayMetadataEvent {
  return { kind: "turn-terminal", connectionId: C, sequence: 13, threadId, turnId, status: "completed" };
}

test("the fresh candidate binding is named only with the whole fresh proof and stays fenced", () => {
  // No connection, no attestation: nothing is named.
  const early = createNativeCodexTuiRootFactsBinder();
  early.observe(initialize());
  early.observe(startCandidate(A));
  assert.equal(early.current().candidateThreadId, undefined);
  assert.equal(early.current().asyncInput, undefined);

  // A non-empty backend withdraws: no candidate binding, ever.
  const notEmpty = createNativeCodexTuiRootFactsBinder();
  notEmpty.withdraw("backend-not-empty");
  notEmpty.observe(initialize());
  notEmpty.observe(startCandidate(A));
  assert.equal(notEmpty.current().phase, "withdrawn");
  assert.equal(notEmpty.current().candidateThreadId, undefined);

  // Helper, ephemeral, and parented starts never become the candidate.
  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate("helper", { requestIdKind: "native-helper" }));
  binder.observe(startCandidate("ephemeral", { ephemeral: true }));
  binder.observe(startCandidate("child", { parentThreadId: "parent" }));
  assert.equal(binder.current().candidateThreadId, undefined);
  binder.observe(startCandidate(A));
  assert.equal(binder.current().candidateThreadId, A);
  assert.equal(binder.current().rootThreadId, undefined, "a candidate is never a root");

  // The first own turn binds the SAME thread; the candidate field is gone.
  binder.observe(work(A, "turn-1"));
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().rootThreadId, A);
  assert.equal("candidateThreadId" in binder.current(), false);

  // A second primary re-arms on its thread (#839); foreign work withdraws before binding.
  const second = attested();
  second.observe(initialize());
  second.observe(startCandidate(A));
  second.observe(startCandidate("thread-b"));
  assert.deepEqual(second.current(), {
    phase: "candidate",
    connectionId: C,
    selection: 1,
    candidateThreadId: "thread-b",
    asyncInput: "none",
  });
  const foreign = attested();
  foreign.observe(initialize());
  foreign.observe(startCandidate(A));
  foreign.observe(work("thread-b", "turn-x"));
  assert.deepEqual(foreign.current(), { phase: "withdrawn", connectionId: C, withdrawal: "work-on-another-thread" });
});

test("an own async question stays pending through root work and unrelated traffic until its exact reply", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-q", 2));
  assert.equal(binder.current().asyncInput, "pending");

  // Root work, tool completion, unrelated items, legacy input traffic, a new
  // own turn start response for the same turn, and helper traffic never clear it.
  binder.observe(item(A, "command", "started", { itemId: "tool-1", turnId: "turn-1" }));
  binder.observe(item(A, "command", "completed", { itemId: "tool-1", turnId: "turn-1" }));
  binder.observe(item("helper-thread", "command", "started", { itemId: "tool-h", turnId: "turn-h" }));
  binder.observe({ kind: "input-request", connectionId: C, sequence: 20, requestId: "0", method: "item/tool/requestUserInput", threadId: A });
  binder.observe({ kind: "input-response", connectionId: C, sequence: 21, requestId: "0", method: "item/tool/requestUserInput", hasError: false });
  binder.observe(work(A, "turn-1"));
  binder.observe(terminalEvent("helper-thread", "turn-h"));
  assert.equal(binder.current().asyncInput, "pending");
  assert.equal(binder.current().tool?.phase, "completed", "existing tool semantics are unchanged");

  // Replies that are not this root's exact identities never clear anything.
  binder.observe(replyEvent("helper-thread", [{ itemId: "call-q" }]));
  binder.observe(replyEvent(A, [{ itemId: "call-other" }, { itemId: "call-q", index: 7 }]));
  assert.equal(binder.current().asyncInput, "pending");

  // A partial answer clears only its own question.
  binder.observe(replyEvent(A, [{ itemId: "call-q", index: 0 }]));
  assert.equal(binder.current().asyncInput, "pending", "the other question remains");
  binder.observe(replyEvent(A, [{ itemId: "call-q", index: 1 }]));
  assert.equal(binder.current().asyncInput, "none");

  // The older whole-item identity answers every question of that item only.
  binder.observe(questionsEvent(A, "call-r", 3));
  binder.observe(questionsEvent(A, "call-s", 1));
  binder.observe(replyEvent(A, [{ itemId: "call-r" }]));
  assert.equal(binder.current().asyncInput, "pending", "call-s still waits");
  binder.observe(replyEvent(A, [{ itemId: "call-s", index: 0 }]));
  assert.equal(binder.current().asyncInput, "none");

  // A replay of an already answered item never resurrects it.
  binder.observe(questionsEvent(A, "call-q", 2));
  binder.observe(questionsEvent(A, "call-r", 3));
  assert.equal(binder.current().asyncInput, "none");
});

test("a candidate's questions count, helpers cannot, and an old connection withdraws", () => {
  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate(A));
  // The item notification may precede the first own turn/start response.
  binder.observe(questionsEvent(A, "call-early", 1));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(questionsEvent("helper-thread", "call-helper", 4));
  binder.observe(work(A, "turn-1"));
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().asyncInput, "pending", "the binding carries the same queue");
  binder.observe(replyEvent(A, [{ itemId: "call-helper" }]));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(replyEvent(A, [{ itemId: "call-early", index: 0 }]));
  assert.equal(binder.current().asyncInput, "none");

  binder.observe(questionsEvent(A, "call-late", 1, "turn-1", C2));
  assert.equal(binder.current().phase, "withdrawn", "another generation's metadata is a stream loss");
  assert.equal(binder.current().asyncInput, undefined);
});

test("only the matching live root terminal retires the queue, and late items never resurrect", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-q", 2, "turn-1"));
  // A terminal for another thread or another turn retires nothing.
  binder.observe(terminalEvent("helper-thread", "turn-1"));
  binder.observe(terminalEvent(A, "turn-0"));
  assert.equal(binder.current().asyncInput, "pending");

  binder.observe(terminalEvent(A, "turn-1"));
  assert.equal(binder.current().asyncInput, "none", "the native queue retired on its live terminal");
  // Late started/completed replays of the retired turn's item never resurrect.
  binder.observe(questionsEvent(A, "call-q", 2, "turn-1"));
  binder.observe(questionsEvent(A, "call-late", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "none");

  // A new turn's question is a new pending fact.
  binder.observe(work(A, "turn-2"));
  binder.observe(questionsEvent(A, "call-t2", 1, "turn-2"));
  assert.equal(binder.current().asyncInput, "pending");
});

test("unreadable question or user metadata makes input unknown, never none, and touches nothing else", () => {
  const binder = boundBinder();
  binder.observe(item(A, "command", "started", { itemId: "tool-1", turnId: "turn-1" }));
  const tool = binder.current().tool;

  // Foreign-thread gaps are not this root's.
  binder.observe(unreadableEvent("questions", "helper-thread"));
  assert.equal(binder.current().asyncInput, "none");

  binder.observe(unreadableEvent("questions", A));
  assert.equal(binder.current().asyncInput, "unknown");
  assert.deepEqual(binder.current().tool, tool, "the tool fact is intact");
  assert.equal(binder.current().phase, "bound");

  // A positively known own question still proves pending.
  binder.observe(questionsEvent(A, "call-q", 1));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(replyEvent(A, [{ itemId: "call-q", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown", "an answer cannot restore lost knowledge");

  // Only the affected turn's positive terminal restores complete knowledge.
  binder.observe(terminalEvent(A, "turn-0"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-1"));
  assert.equal(binder.current().asyncInput, "none");

  // An unreadable committed user item could have answered a pending question:
  // the retained pending is no longer proof, and it becomes unknown.
  binder.observe(work(A, "turn-2"));
  binder.observe(questionsEvent(A, "call-u", 1, "turn-2"));
  binder.observe(unreadableEvent("user-input", A, "turn-2"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");

  // A reply whose thread is unknown that names a pending question is a gap too.
  binder.observe(work(A, "turn-3"));
  binder.observe(questionsEvent(A, "call-v", 1, "turn-3"));
  binder.observe(replyEvent(undefined, [{ itemId: "call-v", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown");

  // Unattributed questions might be this root's: unknown until a root terminal.
  const other = boundBinder();
  other.observe(questionsEvent(undefined, "call-x", 1));
  assert.equal(other.current().asyncInput, "unknown");
  other.observe(terminalEvent(A, "turn-1"));
  assert.equal(other.current().asyncInput, "none");
});

test("withdrawal discards the async queue and the candidate binding", () => {
  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate(A));
  binder.observe(questionsEvent(A, "call-q", 1));
  binder.observe({ kind: "metadata-unavailable", connectionId: C, sequence: 30, scope: "message", reason: "json-unreadable" });
  assert.deepEqual(binder.current(), { phase: "withdrawn", connectionId: C, withdrawal: "metadata-unavailable" });
  binder.observe(questionsEvent(A, "call-r", 1));
  assert.equal(binder.current().asyncInput, undefined);
});

test("a question-metadata gap drops the affected pre-gap pending witness instead of keeping it as proof", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-q", 2, "turn-1"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(unreadableEvent("questions", A, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown", "retained pre-gap pending is no longer proof");
  // A replay of the dropped item never resurrects it; a fresh question does prove pending.
  binder.observe(questionsEvent(A, "call-q", 2, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(questionsEvent(A, "call-fresh", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(replyEvent(A, [{ itemId: "call-fresh", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown");

  // Unattributed question metadata (no thread, or no turn) drops every pending witness.
  const noTurn: NativeCodexTuiRelayMetadataEvent = {
    kind: "async-questions",
    connectionId: C,
    sequence: 10,
    itemId: "call-y",
    questionCount: 1,
    threadId: A,
  };
  for (const gap of [questionsEvent(undefined, "call-x", 1), noTurn, unreadableEvent("questions", undefined)]) {
    const other = boundBinder();
    other.observe(item(A, "command", "started", { itemId: "tool-1", turnId: "turn-1" }));
    other.observe(questionsEvent(A, "call-q", 1, "turn-1"));
    other.observe(gap);
    assert.equal(other.current().asyncInput, "unknown");
    assert.equal(other.current().tool?.itemId, "tool-1", "an input-only gap leaves the tool fact intact");
    assert.equal(other.current().phase, "bound");
  }
});

test("late replays across completed turns never resurrect, and stale terminals never rewind", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-q", 1, "turn-1"));
  binder.observe(terminalEvent(A, "turn-1"));
  binder.observe(work(A, "turn-2"));
  binder.observe(terminalEvent(A, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");
  // Replay of turn 1's completion after turn 2 also finished.
  binder.observe(questionsEvent(A, "call-q", 1, "turn-1"));
  binder.observe(unreadableEvent("questions", A, "turn-1"));
  assert.equal(binder.current().asyncInput, "none");

  // During a newer turn, stale terminals neither retire its questions nor
  // clear its unattributed knowledge loss.
  binder.observe(work(A, "turn-3"));
  binder.observe(questionsEvent(A, "call-t3", 1, "turn-3"));
  binder.observe(terminalEvent(A, "turn-1"));
  binder.observe(terminalEvent(A, "turn-never-seen"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(questionsEvent(undefined, "call-unattributed", 1));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-2"));
  binder.observe(terminalEvent(A, "turn-never-seen"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-3"));
  assert.equal(binder.current().asyncInput, "none");
  // A repeated current terminal changes nothing.
  binder.observe(terminalEvent(A, "turn-3"));
  assert.equal(binder.current().asyncInput, "none");
});

test("another turn's questions are provisional: unknown until that exact turn is confirmed", () => {
  const binder = boundBinder();
  binder.observe(terminalEvent(A, "turn-1"));
  // The next own turn's question can precede its turn/start projection.
  binder.observe(questionsEvent(A, "call-next", 2, "turn-2"));
  assert.equal(binder.current().asyncInput, "unknown", "not yet pending proof, never none");
  binder.observe(replyEvent(A, [{ itemId: "call-next", index: 0 }]));
  binder.observe(work(A, "turn-2"));
  assert.equal(binder.current().asyncInput, "pending", "the confirmed turn promotes the unanswered question");
  binder.observe(replyEvent(A, [{ itemId: "call-next", index: 1 }]));
  assert.equal(binder.current().asyncInput, "none");

  // A replay older than the bounded retired-turn window can only reach the
  // provisional slot, never pending, and the next confirmed turn discards it.
  const old = boundBinder();
  old.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  old.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 12; turn += 1) {
    old.observe(work(A, `turn-${turn}`));
    old.observe(terminalEvent(A, `turn-${turn}`));
  }
  old.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  assert.equal(old.current().asyncInput, "unknown");
  old.observe(work(A, "turn-13"));
  assert.equal(old.current().asyncInput, "none");
});

test("gaps invalidate provisional questions too: unknown, never pending or none, until resolved", () => {
  const gaps: readonly [string, NativeCodexTuiRelayMetadataEvent, "finite" | "coverage"][] = [
    ["attributed question gap", unreadableEvent("questions", A, "turn-2"), "coverage"],
    ["unattributed question gap", unreadableEvent("questions", undefined), "coverage"],
    ["unreadable committed user item", unreadableEvent("user-input", A, "turn-2"), "finite"],
    ["matching whole-item reply without thread identity", replyEvent(undefined, [{ itemId: "call-next" }]), "finite"],
  ];
  for (const [label, gap, kind] of gaps) {
    const binder = boundBinder();
    // Turn 1 is current; turn 2's question precedes its own start projection.
    binder.observe(questionsEvent(A, "call-next", 2, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: provisional before the gap`);
    binder.observe(gap);
    binder.observe(questionsEvent(A, "call-next", 2, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: a replay restores nothing`);
    binder.observe(work(A, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: confirmation promotes no pre-gap witness`);
    binder.observe(questionsEvent(A, "call-next", 2, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: still no resurrection`);
    // A scoped committed reply resolves finite uncertainty at once, but never
    // proves that a publication gap hid no other question.
    binder.observe(replyEvent(A, [{ itemId: "call-next" }]));
    assert.equal(binder.current().asyncInput, kind === "finite" ? "none" : "unknown", `${label}: scoped reply`);
    binder.observe(terminalEvent(A, "turn-1"));
    assert.equal(binder.current().asyncInput, kind === "finite" ? "none" : "unknown", `${label}: an old terminal`);
    binder.observe(terminalEvent(A, "turn-2"));
    assert.equal(binder.current().asyncInput, "none", `${label}: the current terminal retires the queue`);
  }

  // In the provider's other order the CURRENT turn's live terminal comes
  // first: the native UI clears its whole queue there, so every held
  // uncertainty and gap retires, and the held identities still fence replays.
  for (const [label, gap] of gaps) {
    const binder = boundBinder();
    binder.observe(questionsEvent(A, "call-next", 2, "turn-2"));
    binder.observe(gap);
    binder.observe(terminalEvent(A, "turn-1"));
    assert.equal(binder.current().asyncInput, "none", `${label}: the current terminal is a complete boundary`);
    binder.observe(work(A, "turn-2"));
    binder.observe(questionsEvent(A, "call-next", 2, "turn-2"));
    assert.equal(binder.current().asyncInput, "none", `${label}: no replay reopens a retired question`);
  }

  // A reply without thread identity is scoped to the index it named: the
  // other question of that item is still positively pending once confirmed.
  const indexed = boundBinder();
  indexed.observe(questionsEvent(A, "call-next", 2, "turn-2"));
  indexed.observe(replyEvent(undefined, [{ itemId: "call-next", index: 0 }]));
  indexed.observe(work(A, "turn-2"));
  assert.equal(indexed.current().asyncInput, "pending");
  indexed.observe(replyEvent(A, [{ itemId: "call-next", index: 1 }]));
  assert.equal(indexed.current().asyncInput, "unknown", "index 0 may or may not have been answered");
  indexed.observe(replyEvent(A, [{ itemId: "call-next", index: 0 }]));
  assert.equal(indexed.current().asyncInput, "none", "its scoped reply resolves it before any terminal");
});

test("a competing turn never silently evicts an unanswered provisional question", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  binder.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 12; turn += 1) {
    binder.observe(work(A, `turn-${turn}`));
    binder.observe(terminalEvent(A, `turn-${turn}`));
  }
  // Turn 13's question precedes its start projection; then a turn-1 replay
  // from outside the retired-turn window competes for the one slot.
  binder.observe(questionsEvent(A, "call-13", 1, "turn-13"));
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(work(A, "turn-13"));
  assert.equal(binder.current().asyncInput, "pending", "turn 13's unanswered question is still represented");
  binder.observe(replyEvent(A, [{ itemId: "call-13", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown", "the collision's coverage loss is never a none");
  binder.observe(terminalEvent(A, "turn-13"));
  assert.equal(binder.current().asyncInput, "none");
});

/* ============================================ ordinary-prompt queue cancellation */

function ordinaryInput(
  threadId: string | undefined,
  requestIdKind: "native" | "native-helper" = "native",
  connectionId = C,
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "ordinary-input",
    connectionId,
    sequence: 14,
    requestIdKind,
    ...(threadId === undefined ? {} : { threadId }),
  };
}

test("a first ordinary prompt with nothing held keeps input none and the fresh binding unchanged", () => {
  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate(A));
  const candidate = binder.current();
  assert.equal(candidate.asyncInput, "none");
  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => seen.push(snapshot));
  // The first prompt's own client frame precedes its turn/start response.
  binder.observe(ordinaryInput(A));
  assert.strictEqual(binder.current(), candidate, "no uncertainty for a healthy first prompt");
  binder.observe(work(A, "turn-1"));
  assert.deepEqual(binder.current(), { phase: "bound", connectionId: C, rootThreadId: A, rootTurnId: "turn-1", asyncInput: "none" });
  binder.observe(ordinaryInput(A));
  assert.equal(binder.current().asyncInput, "none");
  assert.equal(seen.length, 2, "only the binding was a change");
});


test("an own ordinary prompt makes held questions uncertain; scoped replies recover none before any terminal", () => {
  const binder = boundBinder();
  binder.observe(item(A, "command", "started", { itemId: "tool-1", turnId: "turn-1" }));
  binder.observe(questionsEvent(A, "call-q1", 1));
  binder.observe(questionsEvent(A, "call-q2", 2));
  assert.equal(binder.current().asyncInput, "pending");
  const before = binder.current();

  // Helper and foreign-thread submissions are not this TUI's root input.
  binder.observe(ordinaryInput(A, "native-helper"));
  binder.observe(ordinaryInput("helper-thread"));
  assert.strictEqual(binder.current(), before);

  // The genuine own ordinary prompt: which held question the UI dropped is not
  // provable (one could still be in flight), so pending is never kept and never
  // guessed as none. Every other fact is unchanged.
  binder.observe(ordinaryInput(A));
  assert.equal(binder.current().asyncInput, "unknown");
  assert.deepEqual(binder.current().tool, before.tool);
  assert.equal(binder.current().rootTurnId, "turn-1");
  assert.equal(binder.current().phase, "bound");

  // Replays of the invalidated witnesses are never fresh proof.
  binder.observe(questionsEvent(A, "call-q1", 1));
  assert.equal(binder.current().asyncInput, "unknown");

  // A question published after the submission is fresh pending proof, and a
  // repeated acknowledgement of the same own turn cannot clear it.
  binder.observe(questionsEvent(A, "call-fresh", 1));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(work(A, "turn-1"));
  assert.equal(binder.current().asyncInput, "pending");
  // Once it is answered, the older real uncertainty is what remains.
  binder.observe(replyEvent(A, [{ itemId: "call-fresh", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown");

  // Partial resolution keeps unknown; resolving every uncertain question
  // recovers none immediately, before any terminal.
  binder.observe(replyEvent(A, [{ itemId: "call-q1", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown", "call-q2 is still uncertain");
  binder.observe(replyEvent(A, [{ itemId: "call-q2", index: 1 }]));
  assert.equal(binder.current().asyncInput, "unknown", "call-q2 index 0 is still uncertain");
  binder.observe(replyEvent(A, [{ itemId: "call-q2", index: 0 }]));
  assert.equal(binder.current().asyncInput, "none");
  assert.deepEqual(binder.current().tool, before.tool, "no cross-axis change");

  // A whole-item reply resolves every uncertain index of that item only.
  binder.observe(questionsEvent(A, "call-r", 3));
  binder.observe(questionsEvent(A, "call-s", 1));
  binder.observe(ordinaryInput(A));
  binder.observe(replyEvent(A, [{ itemId: "call-r" }]));
  assert.equal(binder.current().asyncInput, "unknown", "call-s remains uncertain");
  binder.observe(replyEvent(A, [{ itemId: "call-s" }]));
  assert.equal(binder.current().asyncInput, "none");
  // Answered or resolved identities never reopen.
  binder.observe(questionsEvent(A, "call-r", 3));
  binder.observe(questionsEvent(A, "call-q2", 2));
  assert.equal(binder.current().asyncInput, "none");
});

test("ordinary-prompt cancellation is scoped, never restores knowledge alone, and never promotes provisional witnesses", () => {
  // An unscoped own submission could be the root's: unknown, never stale pending.
  const unscoped = boundBinder();
  unscoped.observe(questionsEvent(A, "call-q", 1));
  unscoped.observe(ordinaryInput(undefined));
  assert.equal(unscoped.current().asyncInput, "unknown");
  unscoped.observe(replyEvent(A, [{ itemId: "call-q", index: 0 }]));
  assert.equal(unscoped.current().asyncInput, "none");

  // A publication gap stays unknown through a submission; only a complete
  // boundary (the current live terminal) recovers it.
  const lost = boundBinder();
  lost.observe(unreadableEvent("questions", undefined));
  lost.observe(ordinaryInput(A));
  assert.equal(lost.current().asyncInput, "unknown");
  lost.observe(terminalEvent(A, "turn-1"));
  assert.equal(lost.current().asyncInput, "none");

  // A provisional next-turn question held at submission is invalidated too:
  // its confirmation promotes uncertainty, never pending, and its scoped reply
  // resolves it.
  const provisional = boundBinder();
  provisional.observe(questionsEvent(A, "call-next", 1, "turn-2"));
  provisional.observe(ordinaryInput(A));
  provisional.observe(work(A, "turn-2"));
  assert.equal(provisional.current().asyncInput, "unknown");
  provisional.observe(questionsEvent(A, "call-next", 1, "turn-2"));
  assert.equal(provisional.current().asyncInput, "unknown", "the replay is not fresh proof");
  provisional.observe(replyEvent(A, [{ itemId: "call-next", index: 0 }]));
  assert.equal(provisional.current().asyncInput, "none");

  // A candidate's held question is covered the same way before binding.
  const candidate = attested();
  candidate.observe(initialize());
  candidate.observe(startCandidate(A));
  candidate.observe(questionsEvent(A, "call-early", 1));
  candidate.observe(ordinaryInput(A));
  assert.equal(candidate.current().asyncInput, "unknown");
  assert.equal(candidate.current().candidateThreadId, A);

  // Another generation's projection is a stream loss, never a clear.
  const foreign = boundBinder();
  foreign.observe(questionsEvent(A, "call-q", 1));
  foreign.observe(ordinaryInput(A, "native", C2));
  assert.equal(foreign.current().phase, "withdrawn");
  assert.equal(foreign.current().asyncInput, undefined);
  foreign.observe(ordinaryInput(A));
  assert.equal(foreign.current().phase, "withdrawn");
});

test("an unreadable user item or a reply without thread identity is recoverable by the matching scoped reply", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-q1", 1));
  binder.observe(questionsEvent(A, "call-q2", 1));
  binder.observe(unreadableEvent("user-input", A));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(replyEvent("helper-thread", [{ itemId: "call-q1" }, { itemId: "call-q2" }]));
  assert.equal(binder.current().asyncInput, "unknown", "a foreign reply is not recovery data");
  binder.observe(replyEvent(A, [{ itemId: "call-q1", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown", "call-q2 is still uncertain");
  binder.observe(replyEvent(A, [{ itemId: "call-q2", index: 0 }]));
  assert.equal(binder.current().asyncInput, "none", "recovered before any terminal");

  const unthreaded = boundBinder();
  unthreaded.observe(questionsEvent(A, "call-v", 1));
  unthreaded.observe(replyEvent(undefined, [{ itemId: "call-v", index: 0 }]));
  assert.equal(unthreaded.current().asyncInput, "unknown");
  unthreaded.observe(replyEvent(A, [{ itemId: "call-v", index: 0 }]));
  assert.equal(unthreaded.current().asyncInput, "none");
});

test("publication gaps prevent a false none; an item-scoped gap recovers from its own reply or full read", () => {
  // A turn-scoped gap names no item: no reply to another question proves none.
  const turnGap = boundBinder();
  turnGap.observe(questionsEvent(A, "call-q1", 1));
  turnGap.observe(unreadableEvent("questions", A));
  turnGap.observe(replyEvent(A, [{ itemId: "call-q1", index: 0 }]));
  assert.equal(turnGap.current().asyncInput, "unknown");
  turnGap.observe(terminalEvent(A, "turn-1"));
  assert.equal(turnGap.current().asyncInput, "none");

  const itemGap = (itemId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "async-input-unreadable",
    connectionId: C,
    sequence: 12,
    source: "questions",
    itemId,
    threadId: A,
    turnId: "turn-1",
  });

  // An indexed reply to an item-scoped gap cannot prove its whole set answered;
  // the item's whole-item reply does.
  const whole = boundBinder();
  whole.observe(itemGap("call-g"));
  whole.observe(replyEvent(A, [{ itemId: "call-g", index: 0 }]));
  assert.equal(whole.current().asyncInput, "unknown");
  whole.observe(replyEvent(A, [{ itemId: "call-g" }]));
  assert.equal(whole.current().asyncInput, "none");
  whole.observe(questionsEvent(A, "call-g", 2));
  assert.equal(whole.current().asyncInput, "none", "an answered item never reopens");

  // A later full read of the same item on its current turn repairs it: its
  // unanswered questions are pending proof again, minus answered indices.
  const repaired = boundBinder();
  repaired.observe(itemGap("call-g"));
  repaired.observe(replyEvent(A, [{ itemId: "call-g", index: 1 }]));
  repaired.observe(questionsEvent(A, "call-g", 2));
  assert.equal(repaired.current().asyncInput, "pending");
  repaired.observe(replyEvent(A, [{ itemId: "call-g", index: 0 }]));
  assert.equal(repaired.current().asyncInput, "none", "index 1 was already answered");
  // Replays of an item already registered change nothing, readable or not.
  repaired.observe(itemGap("call-g"));
  repaired.observe(questionsEvent(A, "call-g", 2));
  assert.equal(repaired.current().asyncInput, "none");

  // If something since could have cleared it, the repair yields uncertainty.
  const cleared = boundBinder();
  cleared.observe(itemGap("call-g"));
  cleared.observe(ordinaryInput(A));
  cleared.observe(questionsEvent(A, "call-g", 1));
  assert.equal(cleared.current().asyncInput, "unknown");
  cleared.observe(replyEvent(A, [{ itemId: "call-g", index: 0 }]));
  assert.equal(cleared.current().asyncInput, "none");

  // A full read on a different turn, or after its turn is no longer current,
  // is not repair proof.
  const wrongTurn = boundBinder();
  wrongTurn.observe(itemGap("call-g"));
  wrongTurn.observe(questionsEvent(A, "call-g", 1, "turn-other"));
  assert.equal(wrongTurn.current().asyncInput, "unknown");
  wrongTurn.observe(work(A, "turn-2"));
  wrongTurn.observe(questionsEvent(A, "call-g", 1, "turn-1"));
  assert.equal(wrongTurn.current().asyncInput, "unknown");
  // The current live terminal is a complete boundary for everything held.
  wrongTurn.observe(terminalEvent(A, "turn-2"));
  assert.equal(wrongTurn.current().asyncInput, "none");
  wrongTurn.observe(questionsEvent(A, "call-g", 1, "turn-1"));
  assert.equal(wrongTurn.current().asyncInput, "none", "a retired gap item never reopens");
});

test("a fresh current question proves pending over old uncertainty; the live terminal recovers all", () => {
  const binder = boundBinder();
  binder.observe(item(A, "command", "started", { itemId: "tool-1", turnId: "turn-1" }));
  binder.observe(questionsEvent(A, "call-old", 1));
  binder.observe(ordinaryInput(A));
  // Turn 2 is confirmed without turn 1's terminal: turn 1's uncertainty stays.
  binder.observe(work(A, "turn-2"));
  binder.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(binder.current().asyncInput, "unknown", "the older real uncertainty is unresolved");
  binder.observe(questionsEvent(A, "call-q4", 1, "turn-2"));
  binder.observe(unreadableEvent("questions", undefined));
  assert.equal(binder.current().asyncInput, "unknown");
  // The current own live terminal clears the whole native queue.
  binder.observe(terminalEvent(A, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().rootTurnId, "turn-2");
  // Retired and resolved identities never reopen.
  binder.observe(questionsEvent(A, "call-old", 1));
  binder.observe(questionsEvent(A, "call-q4", 1, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");
  // Without an answer, a new current turn's question is pending again.
  binder.observe(work(A, "turn-3"));
  binder.observe(questionsEvent(A, "call-q5", 1, "turn-3"));
  assert.equal(binder.current().asyncInput, "pending");
});

test("an old replay beyond the retired-turn window never latches unknown past the current live terminal", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  binder.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 10; turn += 1) {
    binder.observe(work(A, `turn-${turn}`));
    if (turn < 10) binder.observe(terminalEvent(A, `turn-${turn}`));
  }
  // Turn 1 fell out of the bounded fence: its replay is held provisionally,
  // never pending, and is unknown.
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(item(A, "command", "started", { itemId: "tool-10", turnId: "turn-10" }));
  binder.observe(questionsEvent(A, "call-t10", 1, "turn-10"));
  binder.observe(ordinaryInput(A));
  binder.observe(unreadableEvent("questions", undefined));
  assert.equal(binder.current().asyncInput, "unknown");

  // Stale terminals (an already retired turn, a turn never seen) during the
  // current turn retire nothing: current and provisional uncertainty stay.
  binder.observe(terminalEvent(A, "turn-9"));
  binder.observe(terminalEvent(A, "turn-never-seen"));
  binder.observe(terminalEvent("helper-thread", "turn-10"));
  assert.equal(binder.current().asyncInput, "unknown");

  // The CURRENT turn's live terminal clears the native UI's whole queue: every
  // question, uncertainty, and gap observed before it retires, including the
  // provisional replay whose own (long ended) terminal will never come.
  binder.observe(terminalEvent(A, "turn-10"));
  assert.equal(binder.current().asyncInput, "none");
  assert.equal(binder.current().tool?.itemId, "tool-10", "no cross-axis change");
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  binder.observe(questionsEvent(A, "call-t10", 1, "turn-10"));
  assert.equal(binder.current().asyncInput, "none", "retired questions never reopen");

  // Data after the boundary keeps its own admission fences: the next turn's
  // question is provisional (unknown) until confirmed, then pending; the
  // emptied old slot never turns it into a collision gap.
  binder.observe(questionsEvent(A, "call-t11", 1, "turn-11"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(work(A, "turn-11"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(replyEvent(A, [{ itemId: "call-t11", index: 0 }]));
  assert.equal(binder.current().asyncInput, "none");
});

test("a terminal matching an unconfirmed provisional replay is not retirement proof", () => {
  const binder = boundBinder();
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  binder.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 10; turn += 1) {
    binder.observe(work(A, `turn-${turn}`));
    if (turn < 10) binder.observe(terminalEvent(A, `turn-${turn}`));
  }
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  // A stale copy of turn 1's terminal: no current-queue boundary, so unknown stays.
  binder.observe(terminalEvent(A, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-1"));
  binder.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown", "neither a repeat nor a replay restores anything");
  // The current turn's live terminal is the complete boundary.
  binder.observe(terminalEvent(A, "turn-10"));
  assert.equal(binder.current().asyncInput, "none");

  // A positively scoped committed reply still recovers before any terminal.
  const replied = boundBinder();
  replied.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  replied.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 10; turn += 1) {
    replied.observe(work(A, `turn-${turn}`));
    if (turn < 10) replied.observe(terminalEvent(A, `turn-${turn}`));
  }
  replied.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  replied.observe(terminalEvent(A, "turn-1"));
  replied.observe(replyEvent(A, [{ itemId: "call-old", index: 0 }]));
  assert.equal(replied.current().asyncInput, "none");

  // A genuine next turn whose terminal precedes its own start projection:
  // unknown until that exact turn is confirmed, then none at once — no second
  // terminal or reply is needed, and a later duplicate changes nothing.
  const early = boundBinder();
  early.observe(terminalEvent(A, "turn-1"));
  early.observe(questionsEvent(A, "call-next", 1, "turn-2"));
  early.observe(terminalEvent(A, "turn-2"));
  assert.equal(early.current().asyncInput, "unknown");
  early.observe(work(A, "turn-2"));
  assert.equal(early.current().asyncInput, "none");
  assert.equal(early.current().rootTurnId, "turn-2");
  early.observe(terminalEvent(A, "turn-2"));
  early.observe(questionsEvent(A, "call-next", 1, "turn-2"));
  assert.equal(early.current().asyncInput, "none", "a duplicate or replay reopens nothing");
});

test("a stale terminal cannot resolve an unconfirmed turn-only publication gap", () => {
  const binder = boundBinder();
  binder.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 10; turn += 1) {
    binder.observe(work(A, `turn-${turn}`));
    if (turn < 10) binder.observe(terminalEvent(A, `turn-${turn}`));
  }
  binder.observe(unreadableEvent("questions", A, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-10"));
  assert.equal(binder.current().asyncInput, "none");
});

/* ================================== early provisional terminal reconciliation */

function itemGapEvent(itemId: string, turnId: string): NativeCodexTuiRelayMetadataEvent {
  return { kind: "async-input-unreadable", connectionId: C, sequence: 12, source: "questions", itemId, threadId: A, turnId };
}

/** Turn 1 is confirmed and ended; turn 2's question precedes its own start projection. */
function earlyTurnTwo(): NativeCodexTuiRootFactsBinder {
  const binder = boundBinder();
  binder.observe(terminalEvent(A, "turn-1"));
  binder.observe(questionsEvent(A, "call-q2", 1, "turn-2"));
  return binder;
}

test("an early terminal becomes the whole-queue boundary only on its own exact turn confirmation", () => {
  // The confirmation publishes one consistent change: none on the new turn.
  const binder = earlyTurnTwo();
  binder.observe(terminalEvent(A, "turn-2"));
  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => seen.push(snapshot));
  binder.observe(work(A, "turn-2"));
  assert.deepEqual(seen.map((snapshot) => [snapshot.rootTurnId, snapshot.asyncInput]), [
    ["turn-1", "unknown"],
    ["turn-2", "none"],
  ]);

  // Held current-turn knowledge stays authoritative until that confirmation:
  // an unconfirmed terminal, helper work, and repeats retire nothing.
  const whole = boundBinder();
  whole.observe(questionsEvent(A, "call-q1", 1, "turn-1"));
  whole.observe(questionsEvent(A, "call-q2", 1, "turn-2"));
  whole.observe(terminalEvent(A, "turn-2"));
  assert.equal(whole.current().asyncInput, "pending", "an unconfirmed terminal is no authority");
  whole.observe(work(A, "turn-2", "native-helper"));
  whole.observe(terminalEvent("helper-thread", "turn-2"));
  whole.observe(terminalEvent(A, "turn-2"));
  assert.equal(whole.current().asyncInput, "pending");
  assert.equal(whole.current().rootTurnId, "turn-1");
  // The exact own confirmation: the native UI cleared its WHOLE root queue at
  // that terminal, so the earlier turn's held question retired too.
  whole.observe(work(A, "turn-2"));
  assert.equal(whole.current().asyncInput, "none");
  whole.observe(terminalEvent(A, "turn-2"));
  whole.observe(questionsEvent(A, "call-q1", 1, "turn-1"));
  whole.observe(questionsEvent(A, "call-q2", 1, "turn-2"));
  assert.equal(whole.current().asyncInput, "none", "retired identities never resurrect");
  // A later turn's question is fresh pending proof once confirmed.
  whole.observe(work(A, "turn-3"));
  whole.observe(questionsEvent(A, "call-q3", 1, "turn-3"));
  assert.equal(whole.current().asyncInput, "pending");

  // Pre-boundary publication gaps (unattributed, item-scoped) are covered.
  const gaps = earlyTurnTwo();
  gaps.observe(questionsEvent(undefined, "call-x", 1));
  gaps.observe(itemGapEvent("call-g", "turn-2"));
  gaps.observe(unreadableEvent("questions", A, "turn-2"));
  gaps.observe(terminalEvent(A, "turn-2"));
  assert.equal(gaps.current().asyncInput, "unknown");
  gaps.observe(work(A, "turn-2"));
  assert.equal(gaps.current().asyncInput, "none");
  gaps.observe(questionsEvent(A, "call-g", 2, "turn-2"));
  assert.equal(gaps.current().asyncInput, "none", "a full read of a retired gap item never reopens");
});

test("a held early terminal is consumed by no foreign, helper, or wrong-turn work", () => {
  // Wrong-turn confirmation discards the slot and its witness unused: the
  // still-current turn's held question is not retired by it.
  const wrong = boundBinder();
  wrong.observe(questionsEvent(A, "call-q1", 1, "turn-1"));
  wrong.observe(questionsEvent(A, "call-q2", 1, "turn-2"));
  wrong.observe(terminalEvent(A, "turn-2"));
  wrong.observe(work(A, "turn-3"));
  assert.equal(wrong.current().asyncInput, "pending");
  wrong.observe(work(A, "turn-2"));
  assert.equal(wrong.current().asyncInput, "pending", "the dropped witness never revives");
  wrong.observe(replyEvent(A, [{ itemId: "call-q1", index: 0 }]));
  assert.equal(wrong.current().asyncInput, "none");

  // A pre-boundary gap likewise stays unknown until a usable boundary.
  const gap = earlyTurnTwo();
  gap.observe(unreadableEvent("questions", undefined));
  gap.observe(terminalEvent(A, "turn-2"));
  gap.observe(work(A, "turn-2", "native-helper"));
  assert.equal(gap.current().asyncInput, "unknown");
  gap.observe(work(A, "turn-3"));
  assert.equal(gap.current().asyncInput, "unknown");
  gap.observe(terminalEvent(A, "turn-3"));
  assert.equal(gap.current().asyncInput, "none");

  // Foreign-thread work or another connection's work is a withdrawal, never a confirmation.
  const foreign = earlyTurnTwo();
  foreign.observe(terminalEvent(A, "turn-2"));
  foreign.observe(work("thread-b", "turn-2"));
  assert.deepEqual(foreign.current(), { phase: "withdrawn", connectionId: C, withdrawal: "work-on-another-thread" });
  const otherConnection = earlyTurnTwo();
  otherConnection.observe(terminalEvent(A, "turn-2"));
  otherConnection.observe({ kind: "turn-work-target", connectionId: C2, sequence: 3, requestIdKind: "native", threadId: A, turnId: "turn-2" });
  assert.equal(otherConnection.current().phase, "withdrawn");
  otherConnection.observe(work(A, "turn-2"));
  assert.equal(otherConnection.current().asyncInput, undefined);

  // An old replay's terminal held beyond the retired-turn window never clears
  // current knowledge, and the next confirmed turn drops it unused.
  const stale = boundBinder();
  stale.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 10; turn += 1) {
    stale.observe(work(A, `turn-${turn}`));
    if (turn < 10) stale.observe(terminalEvent(A, `turn-${turn}`));
  }
  stale.observe(questionsEvent(A, "call-old", 1, "turn-1"));
  stale.observe(questionsEvent(A, "call-t10", 1, "turn-10"));
  stale.observe(terminalEvent(A, "turn-1"));
  assert.equal(stale.current().asyncInput, "pending");
  stale.observe(questionsEvent(undefined, "call-x", 1));
  stale.observe(work(A, "turn-11"));
  assert.equal(stale.current().asyncInput, "unknown");
  stale.observe(terminalEvent(A, "turn-11"));
  assert.equal(stale.current().asyncInput, "none");
});

test("knowledge first observed after an early terminal survives its confirmation", () => {
  // A fresh question for the confirmed turn after its early terminal.
  const fresh = earlyTurnTwo();
  fresh.observe(questionsEvent(undefined, "call-x", 1));
  fresh.observe(terminalEvent(A, "turn-2"));
  fresh.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  fresh.observe(work(A, "turn-2"));
  assert.equal(fresh.current().asyncInput, "pending");
  fresh.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(fresh.current().asyncInput, "none", "only pre-boundary knowledge retired");

  // A repeated early terminal never widens the boundary over later evidence:
  // the question between the two copies is uncertain, never retired.
  const repeated = earlyTurnTwo();
  repeated.observe(terminalEvent(A, "turn-2"));
  repeated.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  repeated.observe(terminalEvent(A, "turn-2"));
  repeated.observe(work(A, "turn-2"));
  assert.equal(repeated.current().asyncInput, "unknown");
  repeated.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(repeated.current().asyncInput, "none");

  // Publication gaps after the boundary: unattributed, turn-scoped, item-scoped.
  const later: readonly [string, NativeCodexTuiRelayMetadataEvent][] = [
    ["unattributed gap", unreadableEvent("questions", undefined)],
    ["turn-scoped gap", unreadableEvent("questions", A, "turn-2")],
    ["item-scoped gap", itemGapEvent("call-h", "turn-2")],
    ["unattributed question", questionsEvent(undefined, "call-y", 1)],
  ];
  for (const [label, gap] of later) {
    const binder = earlyTurnTwo();
    binder.observe(terminalEvent(A, "turn-2"));
    binder.observe(gap);
    binder.observe(work(A, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: never emptied by the confirmation`);
    binder.observe(terminalEvent(A, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: a repeat terminal is no new boundary`);
    binder.observe(work(A, "turn-3"));
    binder.observe(terminalEvent(A, "turn-3"));
    assert.equal(binder.current().asyncInput, "none", `${label}: the next live terminal retires it`);
  }
  const itemScoped = earlyTurnTwo();
  itemScoped.observe(terminalEvent(A, "turn-2"));
  itemScoped.observe(itemGapEvent("call-h", "turn-2"));
  itemScoped.observe(work(A, "turn-2"));
  itemScoped.observe(replyEvent(A, [{ itemId: "call-h" }]));
  assert.equal(itemScoped.current().asyncInput, "none", "its own whole-item reply resolves it");

  // Its own authoritative full read still repairs it after confirmation.
  const emptyRead = earlyTurnTwo();
  emptyRead.observe(terminalEvent(A, "turn-2"));
  emptyRead.observe(itemGapEvent("call-h", "turn-2"));
  emptyRead.observe(work(A, "turn-2"));
  emptyRead.observe(questionsEvent(A, "call-h", 0, "turn-2"));
  assert.equal(emptyRead.current().asyncInput, "none", "a complete empty read resolves it at once");

  const fullRead = earlyTurnTwo();
  fullRead.observe(terminalEvent(A, "turn-2"));
  fullRead.observe(itemGapEvent("call-h", "turn-2"));
  fullRead.observe(work(A, "turn-2"));
  fullRead.observe(questionsEvent(A, "call-h", 2, "turn-2"));
  assert.equal(fullRead.current().asyncInput, "pending", "a nonempty repair is pending proof");
  // Retired pre-boundary identities, new items of the retired turn, and a
  // second copy of the repaired item all stay fenced.
  fullRead.observe(questionsEvent(A, "call-q2", 1, "turn-2"));
  fullRead.observe(questionsEvent(A, "call-new", 1, "turn-2"));
  fullRead.observe(itemGapEvent("call-h", "turn-2"));
  fullRead.observe(questionsEvent(A, "call-h", 3, "turn-2"));
  fullRead.observe(replyEvent(A, [{ itemId: "call-h", index: 0 }, { itemId: "call-h", index: 1 }]));
  assert.equal(fullRead.current().asyncInput, "none");

  // Possible clearing since the gap makes the repair uncertain, never pending.
  const clearedRead = earlyTurnTwo();
  clearedRead.observe(terminalEvent(A, "turn-2"));
  clearedRead.observe(itemGapEvent("call-h", "turn-2"));
  clearedRead.observe(work(A, "turn-2"));
  clearedRead.observe(ordinaryInput(A));
  clearedRead.observe(questionsEvent(A, "call-h", 1, "turn-2"));
  assert.equal(clearedRead.current().asyncInput, "unknown");
  clearedRead.observe(replyEvent(A, [{ itemId: "call-h", index: 0 }]));
  assert.equal(clearedRead.current().asyncInput, "none");

  // Once a later turn is current, that read is no repair proof.
  const laterRead = earlyTurnTwo();
  laterRead.observe(terminalEvent(A, "turn-2"));
  laterRead.observe(itemGapEvent("call-h", "turn-2"));
  laterRead.observe(work(A, "turn-2"));
  laterRead.observe(work(A, "turn-3"));
  laterRead.observe(questionsEvent(A, "call-h", 0, "turn-2"));
  assert.equal(laterRead.current().asyncInput, "unknown");
  laterRead.observe(terminalEvent(A, "turn-3"));
  assert.equal(laterRead.current().asyncInput, "none");

  // Uncertainty arising after the boundary on a post-boundary question.
  const uncertain = earlyTurnTwo();
  uncertain.observe(terminalEvent(A, "turn-2"));
  uncertain.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  uncertain.observe(ordinaryInput(A));
  uncertain.observe(work(A, "turn-2"));
  assert.equal(uncertain.current().asyncInput, "unknown");
  uncertain.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(uncertain.current().asyncInput, "none");

  // A competing turn's question after the boundary is a coverage loss that survives.
  const competing = earlyTurnTwo();
  competing.observe(terminalEvent(A, "turn-2"));
  competing.observe(questionsEvent(A, "call-q4", 1, "turn-4"));
  competing.observe(work(A, "turn-2"));
  assert.equal(competing.current().asyncInput, "unknown");
});

test("slot replacement and withdrawal drop a held early terminal witness", () => {
  // Once its slot holds nothing unresolved, a newer provisional turn replaces
  // it and the witness goes with it: confirming turn 2 then proves nothing,
  // and the now-current turn's own live terminal still recovers.
  const replaced = earlyTurnTwo();
  replaced.observe(unreadableEvent("questions", undefined));
  replaced.observe(terminalEvent(A, "turn-2"));
  replaced.observe(replyEvent(A, [{ itemId: "call-q2", index: 0 }]));
  replaced.observe(questionsEvent(A, "call-q3", 1, "turn-3"));
  replaced.observe(work(A, "turn-2"));
  assert.equal(replaced.current().asyncInput, "unknown");
  replaced.observe(terminalEvent(A, "turn-2"));
  assert.equal(replaced.current().asyncInput, "none");

  const withdrawn = earlyTurnTwo();
  withdrawn.observe(terminalEvent(A, "turn-2"));
  withdrawn.observe({ kind: "metadata-unavailable", connectionId: C, sequence: 30, scope: "message", reason: "json-unreadable" });
  withdrawn.observe(work(A, "turn-2"));
  assert.deepEqual(withdrawn.current(), { phase: "withdrawn", connectionId: C, withdrawal: "metadata-unavailable" });
});

/* ============================== gap-only early provisional terminal reconciliation */

/** Turn 1 is confirmed and ended; turn 2's unreadable publication (no item) precedes its start projection. */
function gapOnlyTurnTwo(): NativeCodexTuiRootFactsBinder {
  const binder = boundBinder();
  binder.observe(terminalEvent(A, "turn-1"));
  binder.observe(unreadableEvent("questions", A, "turn-2"));
  return binder;
}

test("a gap-only early terminal recovers on its own exact turn confirmation without a duplicate", () => {
  const binder = gapOnlyTurnTwo();
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(terminalEvent(A, "turn-2"));
  assert.equal(binder.current().asyncInput, "unknown", "the terminal alone could be stale");
  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => seen.push(snapshot));
  binder.observe(work(A, "turn-2"));
  assert.deepEqual(seen.map((snapshot) => [snapshot.rootTurnId, snapshot.asyncInput]), [
    ["turn-1", "unknown"],
    ["turn-2", "none"],
  ]);
  // A duplicate terminal or gap copy for the retired turn reopens nothing.
  binder.observe(terminalEvent(A, "turn-2"));
  binder.observe(unreadableEvent("questions", A, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");
  binder.observe(work(A, "turn-3"));
  binder.observe(questionsEvent(A, "call-q3", 1, "turn-3"));
  assert.equal(binder.current().asyncInput, "pending", "a later fresh question is pending proof");

  // Negative control: confirmation alone is no boundary. Without the held
  // terminal the gap stays unknown until the now-current turn's live terminal.
  const noTerminal = gapOnlyTurnTwo();
  noTerminal.observe(work(A, "turn-2"));
  assert.equal(noTerminal.current().asyncInput, "unknown");
  noTerminal.observe(terminalEvent(A, "turn-2"));
  assert.equal(noTerminal.current().asyncInput, "none");

  // An old confirmed turn's held question is not retired by the unconfirmed
  // gap or its terminal; the exact own confirmation makes that terminal the
  // whole-root queue boundary for everything held before it.
  const whole = boundBinder();
  whole.observe(questionsEvent(A, "call-q1", 1, "turn-1"));
  whole.observe(unreadableEvent("questions", A, "turn-2"));
  assert.equal(whole.current().asyncInput, "pending", "a gap on another turn is no cancellation");
  whole.observe(terminalEvent(A, "turn-2"));
  assert.equal(whole.current().asyncInput, "pending", "an unconfirmed terminal is no authority");
  whole.observe(work(A, "turn-2", "native-helper"));
  whole.observe(terminalEvent("helper-thread", "turn-2"));
  whole.observe(terminalEvent(A, "turn-2"));
  assert.equal(whole.current().asyncInput, "pending");
  assert.equal(whole.current().rootTurnId, "turn-1");
  whole.observe(work(A, "turn-2"));
  assert.equal(whole.current().asyncInput, "none");
  assert.equal(whole.current().rootTurnId, "turn-2");
  whole.observe(questionsEvent(A, "call-q1", 1, "turn-1"));
  whole.observe(unreadableEvent("questions", A, "turn-2"));
  assert.equal(whole.current().asyncInput, "none", "retired identities never resurrect");

  // Pre-boundary unattributed and item-scoped gaps are covered too.
  const gaps = gapOnlyTurnTwo();
  gaps.observe(unreadableEvent("questions", undefined));
  gaps.observe(itemGapEvent("call-g", "turn-2"));
  gaps.observe(terminalEvent(A, "turn-2"));
  assert.equal(gaps.current().asyncInput, "unknown");
  gaps.observe(work(A, "turn-2"));
  assert.equal(gaps.current().asyncInput, "none");
  gaps.observe(questionsEvent(A, "call-g", 2, "turn-2"));
  assert.equal(gaps.current().asyncInput, "none", "a full read of a retired gap item never reopens");

  // Pre-boundary ordinary input made the held question uncertain; the boundary covers it.
  const prompted = boundBinder();
  prompted.observe(questionsEvent(A, "call-q1", 1, "turn-1"));
  prompted.observe(ordinaryInput(A));
  prompted.observe(unreadableEvent("questions", A, "turn-2"));
  prompted.observe(terminalEvent(A, "turn-2"));
  assert.equal(prompted.current().asyncInput, "unknown");
  prompted.observe(work(A, "turn-2"));
  assert.equal(prompted.current().asyncInput, "none");
});

test("a gap-only early terminal is consumed by no stale, foreign, helper, or wrong-turn evidence", () => {
  // Wrong-turn confirmation drops the witness; it never revives.
  const wrong = gapOnlyTurnTwo();
  wrong.observe(terminalEvent(A, "turn-2"));
  wrong.observe(work(A, "turn-3"));
  assert.equal(wrong.current().asyncInput, "unknown");
  wrong.observe(work(A, "turn-2"));
  assert.equal(wrong.current().asyncInput, "unknown", "the dropped witness never revives");
  wrong.observe(terminalEvent(A, "turn-2"));
  assert.equal(wrong.current().asyncInput, "none", "the current turn's own live terminal recovers");

  // Foreign-thread and helper terminals are never the witness.
  const foreign = gapOnlyTurnTwo();
  foreign.observe(terminalEvent("thread-b", "turn-2"));
  foreign.observe(terminalEvent("helper-thread", "turn-2"));
  foreign.observe(work(A, "turn-2", "native-helper"));
  assert.equal(foreign.current().asyncInput, "unknown");
  foreign.observe(work(A, "turn-2"));
  assert.equal(foreign.current().asyncInput, "unknown", "no own terminal was witnessed");

  // Other-connection terminals or work withdraw; nothing is ever confirmed.
  const otherConnection = gapOnlyTurnTwo();
  otherConnection.observe({ kind: "turn-terminal", connectionId: C2, sequence: 13, threadId: A, turnId: "turn-2", status: "completed" });
  assert.equal(otherConnection.current().phase, "withdrawn");
  otherConnection.observe(work(A, "turn-2"));
  assert.equal(otherConnection.current().asyncInput, undefined);

  // An unattributed gap never claims a turn's slot, so a terminal it might
  // explain is stale and the gap stays until a usable boundary.
  const unattributed = boundBinder();
  unattributed.observe(terminalEvent(A, "turn-1"));
  unattributed.observe(unreadableEvent("questions", undefined));
  unattributed.observe(terminalEvent(A, "turn-2"));
  unattributed.observe(work(A, "turn-2"));
  assert.equal(unattributed.current().asyncInput, "unknown");
  unattributed.observe(terminalEvent(A, "turn-2"));
  assert.equal(unattributed.current().asyncInput, "none");

  // A stale old-turn gap beyond the retired-turn window: its terminal is held
  // untrusted, retires nothing, and the next confirmed turn drops it unused.
  const stale = boundBinder();
  stale.observe(terminalEvent(A, "turn-1"));
  for (let turn = 2; turn <= 10; turn += 1) {
    stale.observe(work(A, `turn-${turn}`));
    if (turn < 10) stale.observe(terminalEvent(A, `turn-${turn}`));
  }
  stale.observe(questionsEvent(A, "call-t10", 1, "turn-10"));
  stale.observe(unreadableEvent("questions", A, "turn-1"));
  stale.observe(terminalEvent(A, "turn-1"));
  assert.equal(stale.current().asyncInput, "pending", "current knowledge is untouched");
  stale.observe(work(A, "turn-11"));
  stale.observe(replyEvent(A, [{ itemId: "call-t10", index: 0 }]));
  assert.equal(stale.current().asyncInput, "unknown", "the stale gap was never retired");
  stale.observe(terminalEvent(A, "turn-11"));
  assert.equal(stale.current().asyncInput, "none");
});

test("knowledge first observed after a gap-only early terminal survives its confirmation", () => {
  // A renewed same-turn gap after the terminal keeps its own knowledge, and a
  // repeated terminal is no new boundary.
  const renewed = gapOnlyTurnTwo();
  renewed.observe(terminalEvent(A, "turn-2"));
  renewed.observe(unreadableEvent("questions", A, "turn-2"));
  renewed.observe(work(A, "turn-2"));
  assert.equal(renewed.current().asyncInput, "unknown");
  renewed.observe(terminalEvent(A, "turn-2"));
  assert.equal(renewed.current().asyncInput, "unknown");
  renewed.observe(work(A, "turn-3"));
  renewed.observe(terminalEvent(A, "turn-3"));
  assert.equal(renewed.current().asyncInput, "none");

  // A fresh question for the confirmed turn after its terminal is pending proof.
  const fresh = gapOnlyTurnTwo();
  fresh.observe(terminalEvent(A, "turn-2"));
  fresh.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  fresh.observe(work(A, "turn-2"));
  assert.equal(fresh.current().asyncInput, "pending");
  fresh.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(fresh.current().asyncInput, "none", "only pre-boundary knowledge retired");

  // The first stored terminal is the cutoff: a repeat never widens it over
  // the question between the copies, which stays uncertain until answered.
  const repeated = gapOnlyTurnTwo();
  repeated.observe(terminalEvent(A, "turn-2"));
  repeated.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  repeated.observe(terminalEvent(A, "turn-2"));
  repeated.observe(work(A, "turn-2"));
  assert.equal(repeated.current().asyncInput, "unknown");
  repeated.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(repeated.current().asyncInput, "none");

  // Post-boundary unattributed and item gaps, and post-boundary uncertainty.
  const later: readonly [string, NativeCodexTuiRelayMetadataEvent][] = [
    ["unattributed gap", unreadableEvent("questions", undefined)],
    ["item-scoped gap", itemGapEvent("call-h", "turn-2")],
    ["unattributed question", questionsEvent(undefined, "call-y", 1)],
  ];
  for (const [label, gap] of later) {
    const binder = gapOnlyTurnTwo();
    binder.observe(terminalEvent(A, "turn-2"));
    binder.observe(gap);
    binder.observe(work(A, "turn-2"));
    assert.equal(binder.current().asyncInput, "unknown", `${label}: never emptied by the confirmation`);
    binder.observe(work(A, "turn-3"));
    binder.observe(terminalEvent(A, "turn-3"));
    assert.equal(binder.current().asyncInput, "none", `${label}: the next live terminal retires it`);
  }
  const uncertain = gapOnlyTurnTwo();
  uncertain.observe(terminalEvent(A, "turn-2"));
  uncertain.observe(questionsEvent(A, "call-q3", 1, "turn-2"));
  uncertain.observe(ordinaryInput(A));
  uncertain.observe(work(A, "turn-2"));
  assert.equal(uncertain.current().asyncInput, "unknown");
  uncertain.observe(replyEvent(A, [{ itemId: "call-q3", index: 0 }]));
  assert.equal(uncertain.current().asyncInput, "none");
});

test("slot replacement and withdrawal drop a gap-only early terminal witness", () => {
  // A newer turn's question takes the gap-only slot: the witness never leaks.
  const question = gapOnlyTurnTwo();
  question.observe(terminalEvent(A, "turn-2"));
  question.observe(questionsEvent(A, "call-q3", 1, "turn-3"));
  question.observe(work(A, "turn-2"));
  assert.equal(question.current().asyncInput, "unknown");
  question.observe(terminalEvent(A, "turn-2"));
  assert.equal(question.current().asyncInput, "none");

  // A newer turn's gap takes the slot: the old witness never applies to it.
  const newerGap = gapOnlyTurnTwo();
  newerGap.observe(terminalEvent(A, "turn-2"));
  newerGap.observe(unreadableEvent("questions", A, "turn-3"));
  newerGap.observe(work(A, "turn-3"));
  assert.equal(newerGap.current().asyncInput, "unknown");
  newerGap.observe(work(A, "turn-2"));
  assert.equal(newerGap.current().asyncInput, "unknown");

  // A slot holding another turn's unresolved question is never displaced by a
  // turn-only gap, so that gap's terminal stays stale until a usable boundary.
  const competing = boundBinder();
  competing.observe(terminalEvent(A, "turn-1"));
  competing.observe(questionsEvent(A, "call-q3", 1, "turn-3"));
  competing.observe(unreadableEvent("questions", A, "turn-2"));
  competing.observe(terminalEvent(A, "turn-2"));
  competing.observe(work(A, "turn-2"));
  assert.equal(competing.current().asyncInput, "unknown");
  competing.observe(terminalEvent(A, "turn-2"));
  assert.equal(competing.current().asyncInput, "none");

  const withdrawn = gapOnlyTurnTwo();
  withdrawn.observe(terminalEvent(A, "turn-2"));
  withdrawn.observe({ kind: "metadata-unavailable", connectionId: C, sequence: 30, scope: "message", reason: "json-unreadable" });
  withdrawn.observe(work(A, "turn-2"));
  assert.deepEqual(withdrawn.current(), { phase: "withdrawn", connectionId: C, withdrawal: "metadata-unavailable" });
});

test("a complete empty copy resolves its own item-scoped gap, never an unrelated one", () => {
  const itemGap = (itemId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "async-input-unreadable",
    connectionId: C,
    sequence: 12,
    source: "questions",
    itemId,
    threadId: A,
    turnId: "turn-1",
  });
  const binder = boundBinder();
  binder.observe(itemGap("call-g"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(questionsEvent(A, "call-g", 0));
  assert.equal(binder.current().asyncInput, "none", "resolved before any terminal");
  // An empty list alone registers nothing, and never reopens a known item.
  binder.observe(questionsEvent(A, "call-empty", 0));
  binder.observe(questionsEvent(A, "call-g", 2));
  assert.equal(binder.current().asyncInput, "none");
  binder.observe(questionsEvent(A, "call-empty", 1));
  assert.equal(binder.current().asyncInput, "pending", "the native queue never registered the empty item");

  // Another item's empty copy, or one on another turn, resolves nothing.
  const unrelated = boundBinder();
  unrelated.observe(itemGap("call-g"));
  unrelated.observe(questionsEvent(A, "call-h", 0));
  unrelated.observe(questionsEvent(A, "call-g", 0, "turn-other"));
  assert.equal(unrelated.current().asyncInput, "unknown");
  // Nor does it clear a turn-scoped gap or other uncertainty.
  unrelated.observe(questionsEvent(A, "call-q", 1));
  unrelated.observe(ordinaryInput(A));
  unrelated.observe(unreadableEvent("questions", A));
  unrelated.observe(questionsEvent(A, "call-g", 0));
  assert.equal(unrelated.current().asyncInput, "unknown");
  unrelated.observe(replyEvent(A, [{ itemId: "call-q", index: 0 }]));
  assert.equal(unrelated.current().asyncInput, "unknown", "the turn-scoped gap remains");
  unrelated.observe(terminalEvent(A, "turn-1"));
  assert.equal(unrelated.current().asyncInput, "none");
});

/* ============================================ exact restored root (restore mode) */

const B = "019a0000-0000-7000-8000-00000000000b";

interface ResumeOptions {
  /** The request's own `params.threadId`; `null` omits it. Defaults to the response id. */
  readonly requested?: string | null;
  readonly origin?: "thread-resume" | "thread-fork";
  readonly requestIdKind?: "native" | "native-helper";
  readonly parentThreadId?: string;
  readonly ephemeral?: boolean;
}

function resumeCandidate(threadId: string, options: ResumeOptions = {}): NativeCodexTuiRelayMetadataEvent {
  const requested = options.requested === undefined ? threadId : options.requested;
  return {
    kind: "thread-candidate",
    connectionId: C,
    sequence: 2,
    origin: options.origin ?? "thread-resume",
    requestIdKind: options.requestIdKind ?? "native",
    threadId,
    ...(requested === null ? {} : { requestedThreadId: requested }),
    ...(options.parentThreadId === undefined ? {} : { parentThreadId: options.parentThreadId }),
    ...(options.ephemeral === undefined ? {} : { ephemeral: options.ephemeral }),
  };
}

/** Restore-mode binder with the empty witness and the genuine generation. */
function restoring(): NativeCodexTuiRootFactsBinder {
  const binder = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  binder.attestEmptyBackend();
  binder.observe(initialize());
  return binder;
}

/** Restore-mode binder holding the exact restored candidate B. */
function restored(): NativeCodexTuiRootFactsBinder {
  const binder = restoring();
  binder.observe(resumeCandidate(B, { ephemeral: false }));
  return binder;
}

function withdrawnWith(withdrawal: NativeCodexTuiRootWithdrawalReason): NativeCodexTuiRootFactsSnapshot {
  return { phase: "withdrawn", connectionId: C, withdrawal };
}

test("restore options are validated, and absent options keep the exact fresh-only binder", () => {
  for (const bad of ["", "x".repeat(257), "bad\nid", "bad\u007Fid", 42, null]) {
    assert.throws(
      () => createNativeCodexTuiRootFactsBinder({ resumeConversationId: bad as unknown as string }),
      TypeError,
    );
  }
  assert.throws(() => createNativeCodexTuiRootFactsBinder(null as unknown as undefined), TypeError);
  assert.doesNotThrow(() => createNativeCodexTuiRootFactsBinder({ resumeConversationId: "x".repeat(256) }));

  // Absent and undefined options both keep the fresh rule: a start is the
  // candidate and any resume (even of an id it asked for) withdraws.
  for (const binder of [createNativeCodexTuiRootFactsBinder(), createNativeCodexTuiRootFactsBinder({})]) {
    binder.attestEmptyBackend();
    binder.observe(initialize());
    binder.observe(startCandidate(A));
    assert.equal(binder.current().candidateThreadId, A);
  }
  const fresh = attested();
  fresh.observe(initialize());
  fresh.observe(resumeCandidate(B));
  assert.deepEqual(fresh.current(), withdrawnWith("thread-selection-advanced"));
});

test("an expected restored id alone selects nothing; the exact resume names B before any prompt with input none", () => {
  const binder = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => seen.push(snapshot));
  assert.deepEqual(binder.current(), { phase: "empty" });
  binder.attestEmptyBackend();
  binder.observe(initialize());
  assert.deepEqual(binder.current(), { phase: "connected", connectionId: C });

  binder.observe(resumeCandidate(B));
  assert.deepEqual(binder.current(), { phase: "candidate", connectionId: C, candidateThreadId: B, asyncInput: "none" });
  assert.equal("rootThreadId" in binder.current(), false, "a restored candidate is not yet a root");
  assert.deepEqual(seen.map((snapshot) => snapshot.phase), ["empty", "connected", "candidate"]);

  // The first own successful turn on the SAME B binds it exactly as fresh A.
  binder.observe(work(B, "turn-1"));
  assert.deepEqual(binder.current(), { phase: "bound", connectionId: C, rootThreadId: B, rootTurnId: "turn-1", asyncInput: "none" });

  // Without the empty witness, the candidate is not named and binding withdraws.
  const unattested = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  unattested.observe(initialize());
  unattested.observe(resumeCandidate(B));
  assert.deepEqual(unattested.current(), { phase: "candidate", connectionId: C });
  unattested.observe(work(B, "turn-1"));
  assert.deepEqual(unattested.current(), withdrawnWith("backend-attestation-unavailable"));

  // A late witness completes the proof and names the same candidate.
  const late = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  late.observe(initialize());
  late.observe(resumeCandidate(B));
  late.attestEmptyBackend();
  assert.equal(late.current().candidateThreadId, B);
  assert.equal(late.current().asyncInput, "none");
});

test("requested, response, and expected ids must all be B with a primary root shape", () => {
  const cases: readonly [string, NativeCodexTuiRelayMetadataEvent][] = [
    ["response names another thread", resumeCandidate("thread-other", { requested: B })],
    ["request asked for another thread", resumeCandidate(B, { requested: "thread-other" })],
    ["request and response agree on a non-expected thread", resumeCandidate("thread-other")],
    ["request id missing (never copied from the response)", resumeCandidate(B, { requested: null })],
    ["parented resume", resumeCandidate(B, { parentThreadId: "thread-parent" })],
    ["ephemeral resume", resumeCandidate(B, { ephemeral: true })],
  ];
  for (const [label, event] of cases) {
    const binder = restoring();
    binder.observe(event);
    assert.deepEqual(binder.current(), withdrawnWith("restored-thread-mismatch"), label);
    binder.observe(resumeCandidate(B));
    binder.observe(work(B, "turn-1"));
    assert.equal(binder.current().phase, "withdrawn", `${label}: withdrawal is sticky`);
    assert.equal(binder.current().candidateThreadId, undefined);
  }
});

test("restore mode never adopts a start or fork before its exact restore, and helpers stay ignored in both modes", () => {
  const startFirst = restoring();
  startFirst.observe(startCandidate(A));
  assert.deepEqual(startFirst.current(), withdrawnWith("thread-selection-advanced"));

  // After the exact restore, a primary start is an in-session successor (#839).
  const startAfter = restored();
  startAfter.observe(startCandidate(A));
  assert.deepEqual(startAfter.current(), {
    phase: "candidate",
    connectionId: C,
    selection: 1,
    candidateThreadId: A,
    asyncInput: "none",
  });

  const forkFirst = restoring();
  forkFirst.observe(resumeCandidate(B, { origin: "thread-fork" }));
  assert.deepEqual(forkFirst.current(), withdrawnWith("thread-selection-advanced"));

  const forkAfterBind = restored();
  forkAfterBind.observe(work(B, "turn-1"));
  forkAfterBind.observe(resumeCandidate("thread-forked", { origin: "thread-fork", requested: B, parentThreadId: B }));
  assert.deepEqual(forkAfterBind.current(), withdrawnWith("thread-selection-advanced"));

  // Helper traffic and child/ephemeral starts are ignored before and after.
  const helpers = restoring();
  helpers.observe(startCandidate("helper", { requestIdKind: "native-helper" }));
  helpers.observe(resumeCandidate("helper-r", { requestIdKind: "native-helper" }));
  helpers.observe(resumeCandidate("helper-f", { origin: "thread-fork", requestIdKind: "native-helper" }));
  helpers.observe(startCandidate("ephemeral", { ephemeral: true }));
  helpers.observe(startCandidate("child", { parentThreadId: "parent" }));
  assert.deepEqual(helpers.current(), { phase: "connected", connectionId: C });
  helpers.observe(resumeCandidate(B));
  helpers.observe(resumeCandidate(B, { requestIdKind: "native-helper" }));
  helpers.observe(startCandidate("helper-2", { requestIdKind: "native-helper" }));
  helpers.observe(work("helper-thread", "turn-h", "native-helper"));
  assert.equal(helpers.current().candidateThreadId, B);
  helpers.observe(work(B, "turn-1"));
  helpers.observe(resumeCandidate("helper-3", { requestIdKind: "native-helper" }));
  assert.equal(helpers.current().rootThreadId, B);
});

test("one candidate per restore: a second resume re-arms; a child resume, other work, another connection, or loss withdraws", () => {
  // A native pagination retry projects one success (the relay drops the error
  // response), so exactly one candidate event names B; a second success is a
  // second selection — an in-session successor (#839), even of B itself.
  const again = restored();
  again.observe(resumeCandidate(B));
  assert.deepEqual(again.current(), {
    phase: "candidate",
    connectionId: C,
    selection: 1,
    candidateThreadId: B,
    asyncInput: "none",
  });

  const child = restored();
  child.observe(work(B, "turn-1"));
  child.observe(resumeCandidate("thread-child", { parentThreadId: B }));
  assert.deepEqual(child.current(), withdrawnWith("thread-selection-advanced"));

  const other = restored();
  other.observe(work("thread-other", "turn-x"));
  assert.deepEqual(other.current(), withdrawnWith("work-on-another-thread"));

  const early = restoring();
  early.observe(work(B, "turn-1"));
  assert.deepEqual(early.current(), withdrawnWith("work-without-fresh-thread"));

  const second = restored();
  second.observe(initialize(C2));
  assert.deepEqual(second.current(), withdrawnWith("second-connection"));

  const lost = restored();
  lost.observe({ kind: "metadata-unavailable", connectionId: C, sequence: 9, scope: "message", reason: "json-unreadable" });
  assert.deepEqual(lost.current(), withdrawnWith("metadata-unavailable"));

  const closed = restored();
  closed.observe(work(B, "turn-1"));
  closed.observe({ kind: "generation-closed", connectionId: C, sequence: 9, reason: "client-closed" });
  assert.deepEqual(closed.current(), { ...withdrawnWith("generation-closed"), closeReason: "client-closed" });

  const stray = restored();
  stray.observe(questionsEvent(B, "call-q", 1, "turn-g", C2));
  assert.deepEqual(stray.current(), withdrawnWith("metadata-unavailable"));
});

test("live B questions after the candidate go pending; a live goal turn's terminal and a steer behave as for any current turn", () => {
  const binder = restored();
  assert.equal(binder.current().asyncInput, "none");

  // A restored active goal runs turn turn-g server-side with no own turn/start.
  binder.observe(questionsEvent(B, "call-g", 2, "turn-g"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(questionsEvent("helper-thread", "call-h", 1, "turn-h"));
  binder.observe(terminalEvent("helper-thread", "turn-h"));
  binder.observe(replyEvent("helper-thread", [{ itemId: "call-g" }]));
  assert.equal(binder.current().asyncInput, "pending", "helper and foreign traffic clear nothing");
  binder.observe(terminalEvent(B, "turn-g"));
  assert.equal(binder.current().asyncInput, "none", "with no own root turn yet, the goal turn's live terminal is the current boundary");
  binder.observe(questionsEvent(B, "call-g", 2, "turn-g"));
  binder.observe(questionsEvent(B, "call-g2", 1, "turn-g"));
  assert.equal(binder.current().asyncInput, "none", "the retired goal turn never resurrects");

  // A second goal turn asks; the user steers it with ordinary input.
  binder.observe(questionsEvent(B, "call-s", 1, "turn-s"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(ordinaryInput(B, "native-helper"));
  assert.equal(binder.current().asyncInput, "pending", "helper input clears nothing");
  binder.observe(ordinaryInput(B));
  assert.equal(binder.current().asyncInput, "unknown", "a steer makes held questions uncertain, not none");
  binder.observe(terminalEvent(B, "turn-s"));
  assert.equal(binder.current().asyncInput, "none");
  assert.equal(binder.current().phase, "candidate", "no own prompt was needed for any of this");

  // The first own prompt binds the same B; its question is pending proof.
  binder.observe(work(B, "turn-1"));
  assert.equal(binder.current().phase, "bound");
  binder.observe(questionsEvent(B, "call-1", 1, "turn-1"));
  assert.equal(binder.current().asyncInput, "pending");
  binder.observe(replyEvent(B, [{ itemId: "call-1", index: 0 }]));
  assert.equal(binder.current().asyncInput, "none");
});

test("pre-candidate live B evidence is held privately and carried into the candidate without duplicates", () => {
  // A held complete question publishes nothing before the proof, then pending.
  const held = restoring();
  held.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  assert.deepEqual(held.current(), { phase: "connected", connectionId: C });
  held.observe(resumeCandidate(B));
  assert.equal(held.current().asyncInput, "pending");
  held.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  held.observe(replyEvent(B, [{ itemId: "call-q", index: 0 }]));
  assert.equal(held.current().asyncInput, "none", "the observed committed reply resolves it, no duplicate needed");

  // An observed committed reply before the response already resolved it.
  const replied = restoring();
  replied.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  replied.observe(replyEvent(B, [{ itemId: "call-q", index: 0 }]));
  replied.observe(resumeCandidate(B));
  assert.equal(replied.current().asyncInput, "none");

  // A live terminal before the response retired it; replays never resurrect.
  const ended = restoring();
  ended.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  ended.observe(terminalEvent(B, "turn-g"));
  ended.observe(resumeCandidate(B));
  assert.equal(ended.current().asyncInput, "none");
  ended.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  ended.observe(questionsEvent(B, "call-late", 1, "turn-g"));
  assert.equal(ended.current().asyncInput, "none");

  // A held gap is unknown, and the turn's live terminal recovers it.
  const gap = restoring();
  gap.observe(unreadableEvent("questions", B, "turn-g"));
  gap.observe(resumeCandidate(B));
  assert.equal(gap.current().asyncInput, "unknown");
  gap.observe(terminalEvent(B, "turn-g"));
  assert.equal(gap.current().asyncInput, "none");

  // An unattributed question could be B's: unknown, never pending or none.
  const unattributed = restoring();
  unattributed.observe(questionsEvent(undefined, "call-x", 1));
  unattributed.observe(resumeCandidate(B));
  assert.equal(unattributed.current().asyncInput, "unknown");

  // A held ordinary steer makes the held question uncertain.
  const steered = restoring();
  steered.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  steered.observe(ordinaryInput(B));
  steered.observe(resumeCandidate(B));
  assert.equal(steered.current().asyncInput, "unknown");
  steered.observe(replyEvent(B, [{ itemId: "call-q", index: 0 }]));
  assert.equal(steered.current().asyncInput, "none");

  // Helper and foreign threads add nothing.
  const foreign = restoring();
  foreign.observe(questionsEvent("thread-other", "call-o", 1, "turn-o"));
  foreign.observe(unreadableEvent("questions", "thread-other", "turn-o"));
  foreign.observe(resumeCandidate(B));
  assert.equal(foreign.current().asyncInput, "none");

  // A failed proof publishes none of the held knowledge.
  const mismatched = restoring();
  mismatched.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  mismatched.observe(resumeCandidate("thread-other", { requested: B }));
  assert.deepEqual(mismatched.current(), withdrawnWith("restored-thread-mismatch"));
  const disconnected = restoring();
  disconnected.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  disconnected.observe(initialize(C2));
  assert.deepEqual(disconnected.current(), withdrawnWith("second-connection"));

  // The fresh binder is unchanged: nothing is attributed before its start.
  const fresh = attested();
  fresh.observe(initialize());
  fresh.observe(questionsEvent(A, "call-q", 1, "turn-g"));
  fresh.observe(startCandidate(A));
  assert.equal(fresh.current().asyncInput, "none");
});

test("B question evidence before the empty witness becomes a conservative gap, recovered only by a live terminal", () => {
  const binder = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  binder.observe(initialize());
  binder.observe(questionsEvent(B, "call-q", 1, "turn-g"));
  // A reply cannot be attributed to an item that was never retained.
  binder.observe(replyEvent(B, [{ itemId: "call-q", index: 0 }]));
  binder.attestEmptyBackend();
  binder.observe(resumeCandidate(B));
  assert.equal(binder.current().asyncInput, "unknown", "never invented pending, never a false none");
  binder.observe(terminalEvent(B, "turn-g"));
  assert.equal(binder.current().asyncInput, "none");

  // Unreadable B question metadata is the same gap; foreign and user-input
  // unreadability before the witness are not.
  const unreadable = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  unreadable.observe(initialize());
  unreadable.observe(unreadableEvent("questions", B, "turn-g"));
  unreadable.attestEmptyBackend();
  unreadable.observe(resumeCandidate(B));
  assert.equal(unreadable.current().asyncInput, "unknown");
  const unrelated = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
  unrelated.observe(initialize());
  unrelated.observe(questionsEvent("thread-other", "call-o", 1, "turn-o"));
  unrelated.observe(unreadableEvent("user-input", B, "turn-g"));
  unrelated.attestEmptyBackend();
  unrelated.observe(resumeCandidate(B));
  assert.equal(unrelated.current().asyncInput, "none");
});

test("restore binding keeps early provisional terminal reconciliation immediate", () => {
  const binder = restored();
  binder.observe(work(B, "turn-1"));
  binder.observe(terminalEvent(B, "turn-1"));
  binder.observe(questionsEvent(B, "call-q2", 1, "turn-2"));
  assert.equal(binder.current().asyncInput, "unknown", "another turn's question is provisional");
  binder.observe(terminalEvent(B, "turn-2"));
  binder.observe(work(B, "turn-2"));
  assert.equal(binder.current().rootTurnId, "turn-2");
  assert.equal(binder.current().asyncInput, "none", "the held terminal is the boundary at confirmation");
  binder.observe(questionsEvent(B, "call-q2", 1, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");
});

/* ======================================== closed generation evidence lifetime */

test("a generation close carries its closed reason only until any later event, and status stays withdrawn", () => {
  const delivered: NativeCodexTuiRootFactsSnapshot[] = [];
  const binder = boundBinder();
  binder.watch((snapshot) => delivered.push(snapshot));
  binder.observe({ kind: "generation-closed", connectionId: C, sequence: 9, reason: "client-closed" });
  assert.deepEqual(binder.current(), { phase: "withdrawn", connectionId: C, withdrawal: "generation-closed", closeReason: "client-closed" });

  // A later connection drops the evidence; it never rebinds a root or status.
  binder.observe(initialize(C2));
  assert.deepEqual(binder.current(), { phase: "withdrawn", connectionId: C, withdrawal: "generation-closed" });
  assert.equal(delivered.length, 3, "current, the close, and exactly one evidence drop");
  binder.observe(startCandidate(A, { connectionId: C2 }));
  binder.observe(item(A, "command", "started", { connectionId: C2 }));
  assert.deepEqual(binder.current(), { phase: "withdrawn", connectionId: C, withdrawal: "generation-closed" });
  assert.equal(delivered.length, 3, "nothing further is published");

  // Any later event at all — even on the closed connection — also drops it.
  const stray = boundBinder();
  stray.observe({ kind: "generation-closed", connectionId: C, sequence: 9, reason: "client-closed" });
  stray.observe(item(A, "command", "started"));
  assert.equal(stray.current().closeReason, undefined);
  assert.equal(stray.current().withdrawal, "generation-closed");

  // Other withdrawals, and a close after another withdrawal, carry no reason.
  const lost = boundBinder();
  lost.observe({ kind: "metadata-unavailable", connectionId: C, sequence: 5, scope: "message", reason: "json-unreadable" });
  lost.observe({ kind: "generation-closed", connectionId: C, sequence: 6, reason: "client-closed" });
  assert.deepEqual(lost.current(), { phase: "withdrawn", connectionId: C, withdrawal: "metadata-unavailable" });
  const external = boundBinder();
  external.withdraw("generation-closed");
  assert.equal(external.current().closeReason, undefined, "only the relay's own close carries evidence");

  // A reason outside the relay's closed vocabulary is never recorded.
  const odd = boundBinder();
  odd.observe({ kind: "generation-closed", connectionId: C, sequence: 9, reason: "user-quit" as never });
  assert.deepEqual(odd.current(), { phase: "withdrawn", connectionId: C, withdrawal: "generation-closed" });
});

/* ================================================= callback root facts (#682) */

/**
 * Callback fixtures carry realistic relay order: every event takes the next
 * strictly increasing sequence, and an own work target names the sequence
 * position of its REQUEST frame (`requestAfterSequence`), defaulting to "the
 * request was just observed".
 */
let relaySequence = 1_000;
const nextSequence = (): number => (relaySequence += 1);
/** The position a request frame observed right now would carry. */
const requestNow = (): number => relaySequence;

function turnStarted(threadId: string, turnId: string, connectionId = C): NativeCodexTuiRelayMetadataEvent {
  return { kind: "turn-started", connectionId, sequence: nextSequence(), threadId, turnId };
}

function turnEnded(
  threadId: string,
  turnId: string,
  status: "completed" | "interrupted" | "failed" = "completed",
): NativeCodexTuiRelayMetadataEvent {
  return { kind: "turn-terminal", connectionId: C, sequence: nextSequence(), threadId, turnId, status };
}

function stopRequest(
  threadId: string | undefined,
  turnId: string | undefined,
  requestIdKind: "native" | "native-helper" = "native",
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "turn-interrupt-request",
    connectionId: C,
    sequence: nextSequence(),
    requestIdKind,
    ...(threadId === undefined ? {} : { threadId }),
    ...(turnId === undefined ? {} : { turnId }),
  };
}

function lifecycleGap(method: "turn/started" | "turn/completed", threadId?: string): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "turn-lifecycle-unreadable",
    connectionId: C,
    sequence: nextSequence(),
    method,
    ...(threadId === undefined ? {} : { threadId }),
  };
}

/** This connection's own successful `turn/start`, whose request was observed at `requestedAfter`. */
function ownWork(
  threadId: string,
  turnId: string,
  requestedAfter: number | null = requestNow(),
  requestIdKind: "native" | "native-helper" = "native",
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "turn-work-target",
    connectionId: C,
    sequence: nextSequence(),
    requestIdKind,
    threadId,
    turnId,
    ...(requestedAfter === null ? {} : { requestAfterSequence: requestedAfter }),
  };
}

/** A bound fresh root A whose first own turn is `turn-1`. */
function cbBound(): NativeCodexTuiRootFactsBinder {
  const binder = attested();
  binder.observe(initialize());
  binder.observe(startCandidate(A));
  binder.observe(ownWork(A, "turn-1"));
  return binder;
}

const busy = (turnId: string) => ({ state: "busy", turnId });
const idle = (lastTurnId: string | null) => ({ state: "idle", lastTurnId });
const UNKNOWN = { state: "unknown" };

function factsOf(binder: NativeCodexTuiRootFactsBinder): unknown {
  return binder.callbackFacts();
}

function stopOf(binder: NativeCodexTuiRootFactsBinder): string | undefined {
  return binder.callbackFacts()?.userStop;
}

test("callback facts exist only for the bound root and name its thread and connection generation", () => {
  const binder = createNativeCodexTuiRootFactsBinder();
  assert.equal(binder.callbackFacts(), null, "empty");
  binder.attestEmptyBackend();
  binder.observe(initialize());
  assert.equal(binder.callbackFacts(), null, "connected");
  binder.observe(startCandidate(A));
  // A candidate is not a root: even a live start on it publishes nothing yet.
  binder.observe(turnStarted(A, "turn-1"));
  assert.equal(binder.current().phase, "candidate");
  assert.equal(binder.callbackFacts(), null, "candidate");

  binder.observe(ownWork(A, "turn-1"));
  const facts = binder.callbackFacts();
  assert.deepEqual(facts, { threadId: A, runId: C, activity: busy("turn-1"), userStop: "none" });
  assert.ok(Object.isFrozen(facts) && Object.isFrozen(facts?.activity), "an immutable read");

  // The exact restored root is the same shape.
  const restore = restored();
  restore.observe(ownWork(B, "turn-r"));
  assert.deepEqual(restore.callbackFacts(), { threadId: B, runId: C, activity: busy("turn-r"), userStop: "none" });
});

test("normal completion is known idle; lifecycle facts never change the snapshot or wake the watcher", () => {
  const binder = cbBound();
  binder.observe(item(A, "command", "started", { turnId: "turn-1" }));
  const delivered: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => delivered.push(snapshot));
  const before = binder.current();

  binder.observe(turnStarted(A, "turn-1"));
  binder.observe(stopRequest(A, "turn-1"));
  binder.observe(lifecycleGap("turn/started", A));
  binder.observe(lifecycleGap("turn/completed", A));
  binder.observe(turnStarted(A, "turn-1"));
  assert.equal(binder.current(), before, "the published snapshot object is unchanged");
  assert.equal(delivered.length, 1, "only the attach delivery");

  const clean = cbBound();
  clean.observe(turnStarted(A, "turn-1"));
  clean.observe(turnEnded(A, "turn-1", "completed"));
  assert.deepEqual(factsOf(clean), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" });
  // The existing snapshot keeps its exact current-turn telemetry.
  assert.equal(clean.current().rootTurnId, "turn-1");
  assert.equal(clean.current().asyncInput, "none");
});

test("sibling, helper, and child lifecycle traffic never changes the exact root's callback facts", () => {
  const binder = cbBound();
  const expected = { threadId: A, runId: C, activity: busy("turn-1"), userStop: "none" };
  binder.observe(turnStarted("thread-child", "child-turn"));
  binder.observe(turnEnded("thread-child", "child-turn", "interrupted"));
  binder.observe(turnEnded("thread-child", "child-turn-2", "failed"));
  binder.observe(stopRequest("thread-child", "child-turn"));
  binder.observe(stopRequest("thread-helper", "helper-turn", "native-helper"));
  binder.observe(stopRequest("thread-helper", undefined, "native-helper"));
  binder.observe(lifecycleGap("turn/started", "thread-child"));
  binder.observe(lifecycleGap("turn/completed", "thread-child"));
  // A helper's own turn/start never counts as the root's own work.
  binder.observe(ownWork(A, "helper-on-root", requestNow(), "native-helper"));
  assert.deepEqual(factsOf(binder), expected);
  binder.observe(turnEnded(A, "turn-1"));
  assert.deepEqual(factsOf(binder), { ...expected, activity: idle("turn-1") });
});

test("an own stop request fences immediately, its terminal keeps it stopped, and only a later own request clears it", () => {
  const binder = cbBound();
  binder.observe(turnStarted(A, "turn-1"));
  binder.observe(stopRequest(A, "turn-1"));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-1"), userStop: "stopped" },
    "stopped at the request, before any acknowledgement or terminal");
  binder.observe(turnEnded(A, "turn-1", "interrupted"));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "stopped" });

  // A turn started by anyone else (for example a host queue start) is not the
  // user's own work and never clears the stop.
  binder.observe(turnStarted(A, "turn-queued"));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-queued"), userStop: "stopped" });
  binder.observe(turnEnded(A, "turn-queued", "completed"));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: idle("turn-queued"), userStop: "stopped" });

  // The user's next own prompt, requested after the stop, is new own work.
  const request = requestNow();
  binder.observe(turnStarted(A, "turn-2"));
  assert.equal(stopOf(binder), "stopped", "a live start alone clears nothing");
  binder.observe(ownWork(A, "turn-2", request));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-2"), userStop: "none" });

  // A stop naming an older or stale turn of the root still stops.
  binder.observe(stopRequest(A, "turn-1"));
  assert.equal(stopOf(binder), "stopped");
  // An interrupted terminal alone (stop requested elsewhere) also stops.
  const external = cbBound();
  external.observe(turnEnded(A, "turn-1", "interrupted"));
  assert.deepEqual(factsOf(external), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "stopped" });
});

test("a delayed start reply never clears a stop observed after its request; a genuinely later request does", () => {
  // The reviewer's ordering: B's live start, then a root stop naming the OLDER
  // turn A, then B's own start reply for a request sent before that stop.
  const stale = cbBound();
  const requestB = requestNow();
  stale.observe(turnStarted(A, "turn-2"));
  stale.observe(stopRequest(A, "turn-1"));
  stale.observe(ownWork(A, "turn-2", requestB));
  assert.deepEqual(factsOf(stale), { threadId: A, runId: C, activity: busy("turn-2"), userStop: "stopped" });
  // A genuinely new own request after the stop clears it.
  stale.observe(ownWork(A, "turn-3"));
  assert.deepEqual(factsOf(stale), { threadId: A, runId: C, activity: busy("turn-3"), userStop: "none" });
  // A later-arriving reply for an even older request never rewinds the position.
  stale.observe(stopRequest(A, "turn-3"));
  stale.observe(ownWork(A, "turn-old", requestB));
  assert.equal(stopOf(stale), "stopped");

  // A stop for the very turn being confirmed survives its own confirmation.
  const same = cbBound();
  same.observe(turnEnded(A, "turn-1"));
  const request2 = requestNow();
  same.observe(turnStarted(A, "turn-2"));
  same.observe(stopRequest(A, "turn-2"));
  same.observe(ownWork(A, "turn-2", request2));
  assert.deepEqual(factsOf(same), { threadId: A, runId: C, activity: busy("turn-2"), userStop: "stopped" });

  // A terminal that precedes its own confirmation leaves the turn ended.
  const early = cbBound();
  const requestEarly = requestNow();
  early.observe(turnStarted(A, "turn-2"));
  early.observe(turnEnded(A, "turn-2", "interrupted"));
  early.observe(ownWork(A, "turn-2", requestEarly));
  assert.deepEqual(factsOf(early), { threadId: A, runId: C, activity: idle("turn-2"), userStop: "stopped" });

  // Pre-bind stop evidence after the first turn's request is kept through binding.
  const first = attested();
  first.observe(initialize());
  first.observe(startCandidate(A));
  const requestFirst = requestNow();
  first.observe(turnStarted(A, "turn-1"));
  first.observe(stopRequest(A, "turn-1"));
  first.observe(ownWork(A, "turn-1", requestFirst));
  assert.deepEqual(factsOf(first), { threadId: A, runId: C, activity: busy("turn-1"), userStop: "stopped" });

  // A work target without request-order evidence proves no order: it clears nothing.
  const unordered = cbBound();
  unordered.observe(stopRequest(A, "turn-1"));
  unordered.observe(ownWork(A, "turn-2", null));
  assert.equal(stopOf(unordered), "stopped");
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    unordered.observe(ownWork(A, `turn-bad-${String(bad)}`, bad));
    assert.equal(stopOf(unordered), "stopped", `request position ${String(bad)} is not evidence`);
  }
  // An unorderable stop sequence can never be cleared.
  const unorderable = cbBound();
  unorderable.observe({ kind: "turn-interrupt-request", connectionId: C, sequence: Number.NaN, requestIdKind: "native", threadId: A, turnId: "turn-1" });
  unorderable.observe(ownWork(A, "turn-2"));
  assert.equal(stopOf(unorderable), "stopped");
});

test("a delayed reply cannot assert current activity across a newer lifecycle observation", () => {
  for (const intervene of ["live-start", "unreadable-start", "terminal"] as const) {
    const binder = cbBound();
    const request = requestNow();
    if (intervene === "live-start") binder.observe(turnStarted(A, "turn-new"));
    else if (intervene === "unreadable-start") binder.observe(lifecycleGap("turn/started", A));
    else binder.observe(turnEnded(A, "turn-1"));
    binder.observe(ownWork(A, "turn-delayed", request));
    assert.deepEqual(binder.callbackFacts()?.activity, UNKNOWN, `${intervene}: no stale steer target or stale idle`);
    // An exact live start restores activity.
    binder.observe(turnStarted(A, "turn-current"));
    assert.deepEqual(binder.callbackFacts()?.activity, busy("turn-current"), intervene);
    // So does a genuinely later own request.
    binder.observe(turnEnded(A, "turn-current"));
    binder.observe(ownWork(A, "turn-later"));
    assert.deepEqual(binder.callbackFacts()?.activity, busy("turn-later"), intervene);
  }

  // A reply naming the turn already live-busy keeps it, whatever its order.
  const matching = cbBound();
  const request = requestNow();
  matching.observe(turnStarted(A, "turn-2"));
  matching.observe(ownWork(A, "turn-2", request));
  assert.deepEqual(matching.callbackFacts()?.activity, busy("turn-2"));

  // A reply for a request no newer than the latest own request, or with no
  // usable order, proves nothing about the current turn.
  const older = cbBound();
  const olderRequest = requestNow();
  older.observe(ownWork(A, "turn-2"));
  older.observe(ownWork(A, "turn-older", olderRequest));
  assert.deepEqual(older.callbackFacts()?.activity, UNKNOWN);
  const unordered = cbBound();
  unordered.observe(ownWork(A, "turn-2", null));
  assert.deepEqual(unordered.callbackFacts()?.activity, UNKNOWN);
  const future = cbBound();
  future.observe({ kind: "turn-work-target", connectionId: C, sequence: 5_000_000, requestIdKind: "native", threadId: A, turnId: "turn-2", requestAfterSequence: 5_000_000 });
  assert.deepEqual(future.callbackFacts()?.activity, UNKNOWN, "a request cannot be positioned at or after its own reply");
});

test("many later stop targets cannot evict the stop a delayed reply still needs", () => {
  const binder = cbBound();
  const requestB = requestNow();
  binder.observe(turnStarted(A, "turn-b"));
  binder.observe(stopRequest(A, "turn-b"));
  // Interrupt requests count even when the backend rejects them.
  for (let index = 0; index < 40; index += 1) binder.observe(stopRequest(A, `turn-x-${index}`));
  binder.observe(ownWork(A, "turn-b", requestB));
  assert.equal(stopOf(binder), "stopped");

  // Pre-root per-thread overflow folds the evicted evidence into the root's,
  // so the root's own pre-candidate stop is never lost to sibling volume.
  const fresh = attested();
  fresh.observe(initialize());
  const beforeAll = requestNow();
  fresh.observe(stopRequest(A, "turn-a"));
  for (let index = 0; index < 40; index += 1) fresh.observe(stopRequest(`thread-sibling-${index}`, `turn-s-${index}`));
  fresh.observe(startCandidate(A));
  fresh.observe(ownWork(A, "turn-1", beforeAll));
  assert.equal(stopOf(fresh), "stopped", "overflow loses scoping, never a stop");
  fresh.observe(ownWork(A, "turn-2"));
  assert.equal(stopOf(fresh), "none");
});

test("a pre-candidate sibling terminal cannot mask a root stop with the same turn id", () => {
  const binder = attested();
  binder.observe(initialize());
  binder.observe(turnEnded("thread-sibling", "shared-turn", "interrupted"));
  binder.observe(startCandidate(A));
  const request = requestNow();
  binder.observe(turnStarted(A, "shared-turn"));
  binder.observe(turnEnded(A, "shared-turn", "interrupted"));
  binder.observe(ownWork(A, "shared-turn", request));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: idle("shared-turn"), userStop: "stopped" });
  // A later externally started root turn does not hide that stop.
  binder.observe(turnStarted(A, "turn-external"));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-external"), userStop: "stopped" });

  // Bound root: a sibling's terminal with the root's turn id neither ends the
  // root turn nor deduplicates the root's own terminal.
  const bound = cbBound();
  bound.observe(turnEnded("thread-sibling", "turn-1", "completed"));
  assert.deepEqual(bound.callbackFacts()?.activity, busy("turn-1"));
  bound.observe(turnEnded(A, "turn-1", "completed"));
  assert.deepEqual(factsOf(bound), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" });
});

test("pre-candidate sibling evidence never blocks the root, while the root's own pre-candidate evidence is kept", () => {
  // Fresh mode: before the candidate is known, readable sibling evidence is
  // held per thread and dropped once the root thread is known.
  const fresh = attested();
  fresh.observe(initialize());
  const earlyRequest = requestNow();
  fresh.observe(lifecycleGap("turn/completed", "thread-sibling"));
  fresh.observe(stopRequest("thread-sibling", "turn-s"));
  fresh.observe(turnEnded("thread-sibling", "turn-s2", "interrupted"));
  fresh.observe(turnEnded("thread-sibling", "turn-s3", "failed"));
  fresh.observe(startCandidate(A));
  fresh.observe(ownWork(A, "turn-1", earlyRequest));
  fresh.observe(turnEnded(A, "turn-1"));
  assert.deepEqual(factsOf(fresh), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" });

  // The matching root's own pre-candidate evidence is kept.
  const matching = attested();
  matching.observe(initialize());
  const matchingRequest = requestNow();
  matching.observe(stopRequest(A, "turn-0"));
  matching.observe(startCandidate(A));
  matching.observe(ownWork(A, "turn-1", matchingRequest));
  assert.equal(stopOf(matching), "stopped");

  // Unattributable pre-candidate evidence may be the root's.
  const unattributed = attested();
  unattributed.observe(initialize());
  const unattributedRequest = requestNow();
  unattributed.observe(lifecycleGap("turn/completed"));
  unattributed.observe(startCandidate(A));
  unattributed.observe(ownWork(A, "turn-1", unattributedRequest));
  assert.equal(stopOf(unattributed), "unknown");

  // Restore mode before the empty witness: B is not yet attributable, so
  // evidence is held per thread; only B's survives the candidate response.
  const restoreFor = (threadId: string): NativeCodexTuiRootFactsBinder => {
    const binder = createNativeCodexTuiRootFactsBinder({ resumeConversationId: B });
    binder.observe(initialize());
    const request = requestNow();
    binder.observe(lifecycleGap("turn/completed", threadId));
    binder.attestEmptyBackend();
    binder.observe(resumeCandidate(B, { ephemeral: false }));
    binder.observe(ownWork(B, "turn-r", request));
    return binder;
  };
  assert.equal(stopOf(restoreFor("thread-sibling")), "none", "a sibling's gap never blocks B");
  assert.equal(stopOf(restoreFor(B)), "unknown", "B's own gap is kept");

  // Restore mode after the witness but before the candidate response: the
  // expected B scopes evidence exactly, and B's live start is tracked.
  const attestedRestore = restoring();
  const restoreRequest = requestNow();
  attestedRestore.observe(lifecycleGap("turn/completed", "thread-sibling"));
  attestedRestore.observe(stopRequest("thread-sibling", "turn-s"));
  attestedRestore.observe(turnStarted(B, "turn-goal"));
  attestedRestore.observe(resumeCandidate(B, { ephemeral: false }));
  attestedRestore.observe(turnEnded(B, "turn-goal"));
  attestedRestore.observe(turnStarted(B, "turn-r"));
  attestedRestore.observe(ownWork(B, "turn-r", restoreRequest));
  assert.deepEqual(factsOf(attestedRestore), { threadId: B, runId: C, activity: busy("turn-r"), userStop: "none" });
  const stoppedRestore = restoring();
  const stoppedRequest = requestNow();
  stoppedRestore.observe(stopRequest(B, "turn-goal"));
  stoppedRestore.observe(resumeCandidate(B, { ephemeral: false }));
  stoppedRestore.observe(ownWork(B, "turn-r", stoppedRequest));
  assert.equal(stopOf(stoppedRestore), "stopped");
});

test("failure, unscoped, and unreadable evidence are unknown until a later own request, never none", () => {
  const failed = cbBound();
  failed.observe(turnEnded(A, "turn-1", "failed"));
  assert.deepEqual(factsOf(failed), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "unknown" });
  failed.observe(ownWork(A, "turn-2"));
  assert.equal(stopOf(failed), "none", "a later own request is new own work");

  // A stop request with no readable thread may be the root's.
  const unscoped = cbBound();
  unscoped.observe(stopRequest(undefined, "turn-1"));
  assert.equal(stopOf(unscoped), "unknown");
  unscoped.observe(ownWork(A, "turn-2"));
  assert.equal(stopOf(unscoped), "none");

  // A root stop naming no readable turn is still a stop, ordered like any other.
  const noTurn = cbBound();
  const beforeStop = requestNow();
  noTurn.observe(stopRequest(A, undefined));
  assert.equal(stopOf(noTurn), "stopped");
  noTurn.observe(ownWork(A, "turn-2", beforeStop));
  assert.equal(stopOf(noTurn), "stopped", "a reply for a pre-stop request clears nothing");
  noTurn.observe(ownWork(A, "turn-3"));
  assert.equal(stopOf(noTurn), "none");

  // An unreadable completion may have hidden a stop.
  for (const threadId of [A, undefined]) {
    const hidden = cbBound();
    const request = requestNow();
    hidden.observe(lifecycleGap("turn/completed", threadId));
    assert.deepEqual(factsOf(hidden), { threadId: A, runId: C, activity: UNKNOWN, userStop: "unknown" });
    hidden.observe(turnStarted(A, "turn-2"));
    hidden.observe(ownWork(A, "turn-2", request));
    assert.deepEqual(factsOf(hidden), { threadId: A, runId: C, activity: busy("turn-2"), userStop: "unknown" });
    hidden.observe(ownWork(A, "turn-3"));
    assert.equal(stopOf(hidden), "none");
  }

  // An unreadable start only loses activity until the next positive start.
  const gap = cbBound();
  gap.observe(turnEnded(A, "turn-1"));
  gap.observe(lifecycleGap("turn/started"));
  assert.deepEqual(factsOf(gap), { threadId: A, runId: C, activity: UNKNOWN, userStop: "none" });
  gap.observe(turnEnded(A, "turn-x"));
  assert.deepEqual(gap.callbackFacts()?.activity, UNKNOWN, "an untracked end never proves idle");
  gap.observe(turnStarted(A, "turn-2"));
  assert.deepEqual(gap.callbackFacts()?.activity, busy("turn-2"));
});

test("exact terminal replays are idempotent, but conflicting terminals are stop evidence", () => {
  const replay = cbBound();
  replay.observe(turnEnded(A, "turn-1", "completed"));
  replay.observe(turnEnded(A, "turn-1", "completed"));
  replay.observe(turnStarted(A, "turn-1"));
  assert.deepEqual(factsOf(replay), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" },
    "an identical replay and a late start change nothing");

  const conflict = cbBound();
  conflict.observe(turnEnded(A, "turn-1", "completed"));
  conflict.observe(turnEnded(A, "turn-1", "interrupted"));
  assert.deepEqual(factsOf(conflict), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "stopped" });

  const failedAfter = cbBound();
  failedAfter.observe(turnEnded(A, "turn-1", "completed"));
  failedAfter.observe(turnEnded(A, "turn-1", "failed"));
  assert.equal(stopOf(failedAfter), "unknown");

  const completedAfter = cbBound();
  completedAfter.observe(turnEnded(A, "turn-1", "interrupted"));
  completedAfter.observe(turnEnded(A, "turn-1", "completed"));
  assert.equal(stopOf(completedAfter), "stopped", "a later completion never withdraws a stop");
  // An identical replay after a later own request is idempotent, not a new stop.
  completedAfter.observe(ownWork(A, "turn-2"));
  completedAfter.observe(turnEnded(A, "turn-1", "completed"));
  assert.equal(stopOf(completedAfter), "none");
});

test("untracked and late lifecycle evidence never fabricates idle or revives an ended turn", () => {
  const binder = cbBound();
  binder.observe(turnEnded(A, "turn-1"));
  assert.deepEqual(binder.callbackFacts()?.activity, idle("turn-1"));
  // A root turn this source never saw active ended while idle: activity was missed.
  binder.observe(turnEnded(A, "turn-unseen"));
  assert.deepEqual(binder.callbackFacts()?.activity, UNKNOWN);
  // An ended turn's late own confirmation never makes it busy again.
  binder.observe(ownWork(A, "turn-unseen"));
  assert.deepEqual(binder.callbackFacts()?.activity, UNKNOWN);

  // While busy, another turn's terminal does not end the busy turn.
  const busyRoot = cbBound();
  busyRoot.observe(turnEnded(A, "turn-old"));
  assert.deepEqual(busyRoot.callbackFacts()?.activity, busy("turn-1"));
  // A later live start replaces a busy turn whose end was not seen.
  busyRoot.observe(turnStarted(A, "turn-2"));
  assert.deepEqual(busyRoot.callbackFacts()?.activity, busy("turn-2"));
  busyRoot.observe(turnEnded(A, "turn-1"));
  assert.deepEqual(busyRoot.callbackFacts()?.activity, busy("turn-2"));
  busyRoot.observe(turnEnded(A, "turn-2"));
  assert.deepEqual(busyRoot.callbackFacts()?.activity, idle("turn-2"));
});

test("a withdrawn generation never yields callback facts again", () => {
  const withdrawals: Array<[string, (binder: NativeCodexTuiRootFactsBinder) => void]> = [
    ["generation closed", (binder) => binder.observe({ kind: "generation-closed", connectionId: C, sequence: nextSequence(), reason: "client-closed" })],
    ["metadata loss", (binder) => binder.observe({ kind: "metadata-unavailable", connectionId: C, sequence: nextSequence(), scope: "message", reason: "json-unreadable" })],
    ["second connection", (binder) => binder.observe(initialize(C2))],
    ["another connection's event", (binder) => binder.observe(turnStarted(A, "turn-2", C2))],
    ["work on another thread", (binder) => binder.observe(ownWork("thread-b", "turn-b"))],
    ["owner withdrawal", (binder) => binder.withdraw("metadata-unavailable")],
  ];
  for (const [label, withdraw] of withdrawals) {
    const binder = cbBound();
    binder.observe(turnEnded(A, "turn-1"));
    assert.notEqual(binder.callbackFacts(), null, label);
    withdraw(binder);
    assert.equal(binder.current().phase, "withdrawn", label);
    assert.equal(binder.callbackFacts(), null, `${label}: withdrawn`);
    // Nothing afterwards revives it: not a new connection, start, or own work.
    binder.observe(initialize(C2));
    binder.observe(startCandidate(A, { connectionId: C2 }));
    binder.observe({ kind: "turn-work-target", connectionId: C2, sequence: nextSequence(), requestIdKind: "native", threadId: A, turnId: "turn-9", requestAfterSequence: requestNow() });
    binder.observe(turnStarted(A, "turn-9"));
    binder.observe(ownWork(A, "turn-9"));
    assert.equal(binder.callbackFacts(), null, `${label}: never revived`);
  }
});

test("callback facts plug into the composer's fail-closed facts reader without touching a lane", async () => {
  const { createNativeCodexCallbackComposer, NATIVE_CODEX_CALLBACK_QUEUE_LANE_OWNERSHIP } = await import(
    "../src/session-host/native-codex-callback-composition"
  );
  let laneCalls = 0;
  const composerFor = (binder: NativeCodexTuiRootFactsBinder, runId: string) => createNativeCodexCallbackComposer({
    owned: { threadId: A, runId },
    readFacts: () => binder.callbackFacts(),
    steerLane: {} as never,
    queueLane: {
      ownership: NATIVE_CODEX_CALLBACK_QUEUE_LANE_OWNERSHIP,
      request: async () => {
        laneCalls += 1;
        return { kind: "not-sent" as const };
      },
    },
  });
  const request = { clientUserMessageId: "callback-1", text: "synthetic callback" };
  const binder = cbBound();
  binder.observe(turnStarted(A, "turn-1"));
  binder.observe(stopRequest(A, "turn-1"));
  assert.deepEqual(await composerFor(binder, C).deliver(request), { route: "declined", reason: "user-stopped", delivery: "not-delivered" });
  assert.deepEqual(await composerFor(binder, "another-run").deliver(request), { route: "declined", reason: "facts-stale", delivery: "not-delivered" });
  const gap = cbBound();
  gap.observe(lifecycleGap("turn/started"));
  assert.deepEqual(await composerFor(gap, C).deliver(request), { route: "declined", reason: "facts-unknown", delivery: "not-delivered" });
  binder.withdraw("generation-closed");
  assert.deepEqual(await composerFor(binder, C).deliver(request), { route: "declined", reason: "facts-unknown", delivery: "not-delivered" });
  assert.equal(laneCalls, 0, "no queue request was made");
});

/* ---------------------------------------------- #682 backend version proof */

function backendInitialize(backendVersion: string | undefined, connectionId = C): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "backend-initialize",
    connectionId,
    sequence: 2,
    ...(backendVersion === undefined ? {} : { backendVersion }),
  };
}

test("backend version proof exists only for the bound root of the generation whose own initialize was answered", () => {
  const binder = createNativeCodexTuiRootFactsBinder();
  const delivered: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => delivered.push(snapshot));
  binder.attestEmptyBackend();
  binder.observe(initialize());
  const connected = binder.current();
  const deliveredBefore = delivered.length;
  binder.observe(backendInitialize("0.171.0"));
  assert.equal(binder.current(), connected, "the handshake changes no published fact");
  assert.equal(delivered.length, deliveredBefore, "and wakes no watcher");
  assert.equal(binder.callbackBackendVersion(), null, "connected, not bound: no proof");
  binder.observe(startCandidate(A));
  assert.equal(binder.callbackBackendVersion(), null, "a candidate is not a root");
  binder.observe(work(A, "turn-1"));
  const proof = binder.callbackBackendVersion();
  assert.deepEqual(proof, { version: "0.171.0", runId: C, threadId: A });
  assert.ok(Object.isFrozen(proof));

  // A displaced generation (second connection) withdraws: the proof is gone for good.
  binder.observe(initialize(C2));
  assert.equal(binder.callbackFacts(), null);
  assert.equal(binder.callbackBackendVersion(), null);
  binder.observe(backendInitialize("0.171.0", C2));
  assert.equal(binder.callbackBackendVersion(), null, "never revived");
});

test("an error, malformed, foreign-generation, or duplicate backend handshake proves no version", () => {
  const missing = boundBinder();
  assert.equal(missing.callbackBackendVersion(), null, "no handshake observed");

  const errored = attested();
  errored.observe(initialize());
  errored.observe(backendInitialize(undefined));
  errored.observe(startCandidate(A));
  errored.observe(work(A, "turn-1"));
  assert.notEqual(errored.callbackFacts(), null);
  assert.equal(errored.callbackBackendVersion(), null);

  for (const malformed of ["0.171", "0.171.0-alpha", "v0.171.0", "", "0.171.0 "]) {
    const binder = attested();
    binder.observe(initialize());
    binder.observe(backendInitialize(malformed));
    binder.observe(startCandidate(A));
    binder.observe(work(A, "turn-1"));
    assert.equal(binder.callbackBackendVersion(), null, JSON.stringify(malformed));
  }

  // The binder never decides support: an unsupported stable triple is carried for the owner to refuse.
  const other = attested();
  other.observe(initialize());
  other.observe(backendInitialize("0.170.0"));
  other.observe(startCandidate(A));
  other.observe(work(A, "turn-1"));
  assert.equal(other.callbackBackendVersion()?.version, "0.170.0");

  const duplicate = boundBinder();
  duplicate.observe(backendInitialize("0.171.0"));
  assert.equal(duplicate.callbackBackendVersion()?.version, "0.171.0");
  duplicate.observe(backendInitialize("0.171.0"));
  assert.equal(duplicate.callbackBackendVersion(), null, "a second handshake answer clears the proof permanently");
  duplicate.observe(backendInitialize("0.171.0"));
  assert.equal(duplicate.callbackBackendVersion(), null);
  assert.notEqual(duplicate.callbackFacts(), null, "callback facts themselves are unaffected");

  const foreign = boundBinder();
  foreign.observe(backendInitialize("0.171.0", C2));
  assert.equal(foreign.current().phase, "withdrawn", "a foreign generation's projection withdraws, as every other one");
  assert.equal(foreign.callbackBackendVersion(), null);

  const closed = boundBinder();
  closed.observe(backendInitialize("0.171.0"));
  closed.observe({ kind: "generation-closed", connectionId: C, sequence: 9, reason: "client-closed" });
  assert.equal(closed.callbackBackendVersion(), null, "a closed generation proves nothing");
});

test("the root-free discovery version exists from the genuine generation's own answered initialize, before any root, and only for that generation", () => {
  const binder = createNativeCodexTuiRootFactsBinder();
  assert.equal(binder.discoveryBackendVersion(), null, "nothing connected");
  binder.attestEmptyBackend();
  binder.observe(initialize());
  assert.equal(binder.discoveryBackendVersion(), null, "initialize not yet answered");
  binder.observe(backendInitialize("0.171.0"));
  const early = binder.discoveryBackendVersion();
  assert.deepEqual(early, { version: "0.171.0", runId: C }, "no root needed");
  assert.ok(Object.isFrozen(early));
  assert.equal(binder.callbackFacts(), null, "no root yet");
  assert.equal(binder.callbackBackendVersion(), null, "the call/delivery proof still needs the bound root");
  binder.observe(startCandidate(A));
  assert.deepEqual(binder.discoveryBackendVersion(), { version: "0.171.0", runId: C });
  assert.equal(binder.callbackBackendVersion(), null, "a candidate is still not a root");
  binder.observe(work(A, "turn-1"));
  assert.deepEqual(binder.discoveryBackendVersion(), { version: "0.171.0", runId: C });
  assert.deepEqual(binder.callbackBackendVersion(), { version: "0.171.0", runId: C, threadId: A });

  // A second connection withdraws: neither read survives or revives.
  binder.observe(initialize(C2));
  assert.equal(binder.discoveryBackendVersion(), null);
  binder.observe(backendInitialize("0.171.0", C2));
  assert.equal(binder.discoveryBackendVersion(), null, "never revived");
});

test("an error, malformed, duplicate, foreign, withdrawn, or closed handshake proves no discovery version", () => {
  const errored = attested();
  errored.observe(initialize());
  errored.observe(backendInitialize(undefined));
  assert.equal(errored.discoveryBackendVersion(), null);

  for (const malformed of ["0.171", "0.171.0-alpha", "v0.171.0", "", "0.171.0 "]) {
    const binder = attested();
    binder.observe(initialize());
    binder.observe(backendInitialize(malformed));
    assert.equal(binder.discoveryBackendVersion(), null, JSON.stringify(malformed));
  }

  // Support is the owner's decision: an unsupported stable triple is carried for it to refuse.
  const other = attested();
  other.observe(initialize());
  other.observe(backendInitialize("0.170.0"));
  assert.equal(other.discoveryBackendVersion()?.version, "0.170.0");

  const duplicate = attested();
  duplicate.observe(initialize());
  duplicate.observe(backendInitialize("0.171.0"));
  duplicate.observe(backendInitialize("0.171.0"));
  assert.equal(duplicate.discoveryBackendVersion(), null, "a second answer clears it permanently");

  const foreign = attested();
  foreign.observe(initialize());
  foreign.observe(backendInitialize("0.171.0", C2));
  assert.equal(foreign.current().phase, "withdrawn");
  assert.equal(foreign.discoveryBackendVersion(), null);

  const withdrawn = attested();
  withdrawn.observe(initialize());
  withdrawn.observe(backendInitialize("0.171.0"));
  withdrawn.withdraw("metadata-unavailable");
  assert.equal(withdrawn.discoveryBackendVersion(), null);

  const closed = attested();
  closed.observe(initialize());
  closed.observe(backendInitialize("0.171.0"));
  closed.observe({ kind: "generation-closed", connectionId: C, sequence: 9, reason: "client-closed" });
  assert.equal(closed.discoveryBackendVersion(), null, "a closed generation proves nothing");
});

/* ------------------------------------------ same-root TUI reconnect recovery */

type CloseReason = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "generation-closed" }>["reason"];

/**
 * The relay's own order: strictly increasing within one connection generation
 * and restarted for every new connection, exactly as the relay numbers it.
 * Reset per binder by `recovering()` (and by any test that builds its own).
 */
const rcSequences = new Map<string, number>();
const rcNext = (connectionId: string): number => {
  const next = (rcSequences.get(connectionId) ?? 0) + 1;
  rcSequences.set(connectionId, next);
  return next;
};
/** The position a request frame observed right now on `connectionId` would carry. */
const rcNow = (connectionId: string): number => rcSequences.get(connectionId) ?? 0;

const C3 = "connection-three";
const OTHER = "thread-other";

const rc = {
  init: (connectionId: string, humanApprovalRequired = true): NativeCodexTuiRelayMetadataEvent => ({
    kind: "genuine-tui-initialize", connectionId, sequence: rcNext(connectionId), clientName: "codex-tui", humanApprovalRequired,
  }),
  closed: (connectionId: string, reason: CloseReason = "client-closed"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "generation-closed", connectionId, sequence: rcNext(connectionId), reason,
  }),
  backend: (connectionId: string, backendVersion = "0.130.0"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "backend-initialize", connectionId, sequence: rcNext(connectionId), backendVersion,
  }),
  select: (
    connectionId: string,
    origin: "thread-start" | "thread-resume" | "thread-fork",
    threadId: string,
    extra: {
      readonly requestedThreadId?: string;
      readonly parentThreadId?: string;
      readonly ephemeral?: boolean;
      readonly requestIdKind?: "native" | "native-helper";
    } = {},
  ): NativeCodexTuiRelayMetadataEvent => ({
    kind: "thread-candidate",
    connectionId,
    sequence: rcNext(connectionId),
    origin,
    requestIdKind: extra.requestIdKind ?? "native",
    threadId,
    ...(origin !== "thread-start" && extra.requestedThreadId === undefined ? { requestedThreadId: threadId } : {}),
    ...(extra.requestedThreadId === undefined ? {} : { requestedThreadId: extra.requestedThreadId }),
    ...(extra.parentThreadId === undefined ? {} : { parentThreadId: extra.parentThreadId }),
    ...(extra.ephemeral === undefined ? {} : { ephemeral: extra.ephemeral }),
  }),
  work: (connectionId: string, threadId: string, turnId: string): NativeCodexTuiRelayMetadataEvent => {
    const requestAfterSequence = rcNow(connectionId);
    return {
      kind: "turn-work-target", connectionId, sequence: rcNext(connectionId), requestIdKind: "native", threadId, turnId,
      requestAfterSequence,
    };
  },
  ended: (connectionId: string, threadId: string, turnId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "turn-terminal", connectionId, sequence: rcNext(connectionId), threadId, turnId, status: "completed",
  }),
  started: (connectionId: string, threadId: string, turnId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "turn-started", connectionId, sequence: rcNext(connectionId), threadId, turnId,
  }),
  questions: (connectionId: string, threadId: string, turnId: string, itemId = "ask-1"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "async-questions", connectionId, sequence: rcNext(connectionId), itemId, questionCount: 1, threadId, turnId,
  }),
  tool: (connectionId: string, threadId: string, turnId: string, itemId = "tool-1"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "item-phase", connectionId, sequence: rcNext(connectionId), phase: "started", itemKind: "commandExecution", itemId,
    threadId, turnId, toolCategory: "command",
  }),
  interrupt: (connectionId: string, threadId: string, turnId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "turn-interrupt-request", connectionId, sequence: rcNext(connectionId), requestIdKind: "native", threadId, turnId,
  }),
  lost: (connectionId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "metadata-unavailable", connectionId, sequence: rcNext(connectionId), scope: "connection", reason: "json-unreadable",
  }),
};

function recovering(options: { readonly resumeConversationId?: string } = {}): NativeCodexTuiRootFactsBinder {
  rcSequences.clear();
  const binder = createNativeCodexTuiRootFactsBinder({ ...options, reconnectRecovery: true });
  binder.attestEmptyBackend();
  return binder;
}

/** A recovering binder bound on A by connection C's own first turn `turn-1`. */
function recoveringBound(): NativeCodexTuiRootFactsBinder {
  const binder = recovering();
  binder.observe(rc.init(C));
  binder.observe(rc.backend(C));
  binder.observe(rc.select(C, "thread-start", A));
  binder.observe(rc.work(C, A, "turn-1"));
  return binder;
}

test("reconnect recovery is opt-in: without it a stream close withdraws exactly as before", () => {
  rcSequences.clear();
  const binder = attested();
  binder.observe(rc.init(C));
  binder.observe(rc.select(C, "thread-start", A));
  binder.observe(rc.work(C, A, "turn-1"));
  binder.observe(rc.closed(C, "client-closed"));
  assert.deepEqual(binder.current(), { ...withdrawnWith("generation-closed"), closeReason: "client-closed" });
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  assert.deepEqual(binder.current(), withdrawnWith("generation-closed"));
  assert.equal(binder.callbackFacts(), null);
});

test("a recoverable close of a bound root is a distinct reconnecting phase with no live facts", () => {
  for (const reason of ["client-closed", "backend-closed"] as const) {
    const binder = recoveringBound();
    binder.observe(rc.questions(C, A, "turn-1"));
    binder.observe(rc.tool(C, A, "turn-1"));
    assert.equal(binder.current().asyncInput, "pending");
    const delivered: NativeCodexTuiRootFactsSnapshot[] = [];
    binder.watch((snapshot) => delivered.push(snapshot));
    binder.observe(rc.closed(C, reason));
    assert.deepEqual(binder.current(), { phase: "reconnecting", connectionId: C, closeReason: reason });
    assert.deepEqual(delivered.at(-1), binder.current());
    assert.equal(binder.callbackFacts(), null);
    assert.equal(binder.callbackBackendVersion(), null);
    assert.equal(binder.discoveryBackendVersion(), null);
    assert.equal(binder.reviewTurnSignal(A, "turn-1"), undefined);
  }
});

test("the same exact TUI thread reconnect restores the same root under its own fresh generation", () => {
  const binder = recoveringBound();
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  assert.deepEqual(binder.current(), { phase: "reconnecting", connectionId: C2 });
  binder.observe(rc.backend(C2, "0.131.0"));
  assert.equal(binder.discoveryBackendVersion(), null, "nothing is proved before the exact resume");
  binder.observe(rc.select(C2, "thread-resume", A, { ephemeral: false }));
  assert.deepEqual(binder.current(), { phase: "bound", connectionId: C2, rootThreadId: A, asyncInput: "unknown" });
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" });
  assert.deepEqual(binder.callbackBackendVersion(), { version: "0.131.0", runId: C2, threadId: A });
  assert.deepEqual(binder.discoveryBackendVersion(), { version: "0.131.0", runId: C2 });

  // Its own next turn, requested after the resume, re-proves turn, activity,
  // stop, and (at its live terminal) the question queue.
  binder.observe(rc.work(C2, A, "turn-2"));
  assert.equal(binder.current().rootTurnId, "turn-2");
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  binder.observe(rc.ended(C2, A, "turn-2"));
  assert.deepEqual(binder.current(), {
    phase: "bound", connectionId: C2, rootThreadId: A, rootTurnId: "turn-2", asyncInput: "none",
  });
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-2"), userStop: "none" });
});

test("a candidate that was not yet bound is restored as the same candidate and binds on its own first turn", () => {
  const binder = recovering();
  binder.observe(rc.init(C));
  binder.observe(rc.select(C, "thread-start", A));
  assert.equal(binder.current().phase, "candidate");
  binder.observe(rc.closed(C, "backend-closed"));
  assert.deepEqual(binder.current(), { phase: "reconnecting", connectionId: C, closeReason: "backend-closed" });
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  assert.deepEqual(binder.current(), { phase: "candidate", connectionId: C2, candidateThreadId: A, asyncInput: "unknown" });
  assert.equal(binder.callbackFacts(), null);
  binder.observe(rc.work(C2, A, "turn-1"));
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().rootThreadId, A);
});

test("repeated recovery has no cumulative limit and keeps the same selection epoch", () => {
  const binder = recovering();
  binder.observe(rc.init(C));
  binder.observe(rc.select(C, "thread-start", OTHER));
  binder.observe(rc.select(C, "thread-start", A)); // Same-connection `/new`: selection 1.
  binder.observe(rc.work(C, A, "turn-1"));
  assert.equal(binder.current().selection, 1);
  let previous = C;
  for (let index = 0; index < 200; index += 1) {
    const next = `connection-r${index}`;
    binder.observe(rc.closed(previous, index % 2 === 0 ? "client-closed" : "backend-closed"));
    assert.equal(binder.current().phase, "reconnecting");
    assert.equal(binder.current().selection, 1);
    binder.observe(rc.init(next));
    binder.observe(rc.select(next, "thread-resume", A));
    assert.deepEqual(binder.current(), {
      phase: "bound", connectionId: next, selection: 1, rootThreadId: A, asyncInput: "unknown",
    });
    binder.observe(rc.work(next, A, `turn-${index + 2}`));
    assert.equal(binder.callbackFacts()?.runId, next);
    previous = next;
  }
  // A pending reconnect whose own new connection closes before resuming stays
  // pending (one epoch), and the next genuine connection still recovers.
  binder.observe(rc.closed(previous));
  binder.observe(rc.init(C2));
  binder.observe(rc.closed(C2, "backend-closed"));
  assert.deepEqual(binder.current(), { phase: "reconnecting", connectionId: C2, selection: 1, closeReason: "backend-closed" });
  binder.observe(rc.init(C3));
  binder.observe(rc.select(C3, "thread-resume", A));
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().connectionId, C3);
});

test("same-connection /new, /resume, and /fork still re-arm, and the successor bound applies per generation", () => {
  const binder = recoveringBound();
  binder.observe(rc.select(C, "thread-resume", OTHER));
  assert.deepEqual(binder.current(), { phase: "candidate", connectionId: C, selection: 1, candidateThreadId: OTHER, asyncInput: "none" });
  binder.observe(rc.select(C, "thread-fork", A, { requestedThreadId: OTHER }));
  assert.equal(binder.current().selection, 2);
  binder.observe(rc.select(C, "thread-start", A));
  assert.equal(binder.current().selection, 3);
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  assert.deepEqual(binder.current(), { phase: "candidate", connectionId: C2, selection: 3, candidateThreadId: A, asyncInput: "unknown" });
  // 64 more re-arms on the new generation are allowed; the 65th withdraws.
  for (let index = 0; index < 64; index += 1) binder.observe(rc.select(C2, "thread-start", `thread-${index}`));
  assert.equal(binder.current().selection, 67);
  binder.observe(rc.select(C2, "thread-start", "thread-past-bound"));
  assert.equal(binder.current().withdrawal, "second-primary-thread-start");
});

test("terminal closes, unselected closes, and owner settlement withdraw instead of reconnecting", () => {
  for (const reason of ["relay-stopped", "handshake-timeout", "backend-handshake-rejected", "preflight-overflow"] as const) {
    const binder = recoveringBound();
    binder.observe(rc.closed(C, reason));
    assert.deepEqual(binder.current(), { ...withdrawnWith("generation-closed"), closeReason: reason });
  }
  // No named thread: connected only, or a candidate without the empty witness.
  const connected = recovering();
  connected.observe(rc.init(C));
  connected.observe(rc.closed(C));
  assert.deepEqual(connected.current(), { ...withdrawnWith("generation-closed"), closeReason: "client-closed" });
  rcSequences.clear();
  const unattested = createNativeCodexTuiRootFactsBinder({ reconnectRecovery: true });
  unattested.observe(rc.init(C));
  unattested.observe(rc.select(C, "thread-start", A));
  unattested.observe(rc.closed(C));
  assert.equal(unattested.current().phase, "withdrawn");

  // The owner's real child exit while reconnecting: with nothing in between
  // it is the exact withdrawn shape a non-recovering binder published.
  const settled = recoveringBound();
  settled.observe(rc.closed(C));
  settled.withdraw("generation-closed");
  assert.deepEqual(settled.current(), { ...withdrawnWith("generation-closed"), closeReason: "client-closed" });
  settled.observe(rc.init(C2));
  settled.observe(rc.select(C2, "thread-resume", A));
  assert.deepEqual(settled.current(), withdrawnWith("generation-closed"), "never rebinds after withdrawal");

  // After a later generation began, the owner's settlement carries no close evidence.
  const later = recoveringBound();
  later.observe(rc.closed(C));
  later.observe(rc.init(C2));
  later.withdraw("generation-closed");
  assert.deepEqual(later.current(), { phase: "withdrawn", connectionId: C2, withdrawal: "generation-closed" });

  // A pending connection that never initialized: a stream end keeps waiting,
  // any other end is terminal.
  const handshake = recoveringBound();
  handshake.observe(rc.closed(C));
  handshake.observe(rc.closed(C2, "client-closed"));
  assert.deepEqual(handshake.current(), { phase: "reconnecting", connectionId: C });
  handshake.observe(rc.closed(C3, "handshake-timeout"));
  assert.deepEqual(handshake.current(), withdrawnWith("generation-closed"));
});

test("a mismatched, foreign, or unauthenticated reconnect flow withdraws without rebinding", () => {
  const cases: readonly [string, (binder: NativeCodexTuiRootFactsBinder) => void, NativeCodexTuiRootWithdrawalReason][] = [
    ["primary /new", (b) => b.observe(rc.select(C2, "thread-start", A)), "reconnect-thread-mismatch"],
    ["another thread", (b) => b.observe(rc.select(C2, "thread-resume", OTHER)), "reconnect-thread-mismatch"],
    ["inexact request", (b) => b.observe(rc.select(C2, "thread-resume", A, { requestedThreadId: OTHER })), "reconnect-thread-mismatch"],
    ["child resume", (b) => b.observe(rc.select(C2, "thread-resume", A, { parentThreadId: OTHER })), "reconnect-thread-mismatch"],
    ["ephemeral resume", (b) => b.observe(rc.select(C2, "thread-resume", A, { ephemeral: true })), "reconnect-thread-mismatch"],
    ["fork", (b) => b.observe(rc.select(C2, "thread-fork", A)), "reconnect-thread-mismatch"],
    ["work before resume", (b) => b.observe(rc.work(C2, A, "turn-2")), "work-without-fresh-thread"],
    ["metadata loss", (b) => b.observe(rc.lost(C2)), "metadata-unavailable"],
    ["second connection", (b) => b.observe(rc.init(C3)), "second-connection"],
    ["foreign generation", (b) => b.observe(rc.select(C3, "thread-resume", A)), "metadata-unavailable"],
  ];
  for (const [label, act, withdrawal] of cases) {
    const binder = recoveringBound();
    binder.observe(rc.closed(C));
    binder.observe(rc.init(C2));
    act(binder);
    assert.equal(binder.current().phase, "withdrawn", label);
    assert.equal(binder.current().withdrawal, withdrawal, label);
    binder.observe(rc.select(C2, "thread-resume", A));
    assert.equal(binder.current().rootThreadId, undefined, label);
    assert.equal(binder.callbackFacts(), null, label);
  }

  // An unauthenticated client never opens the pending generation.
  const unauthenticated = recoveringBound();
  unauthenticated.observe(rc.closed(C));
  unauthenticated.observe(rc.init(C2, false));
  assert.deepEqual(unauthenticated.current(), { phase: "reconnecting", connectionId: C });
  unauthenticated.observe(rc.select(C2, "thread-resume", A));
  assert.equal(unauthenticated.current().withdrawal, "metadata-unavailable");

  // Child structure and helper traffic stay ignored; the exact resume still recovers.
  const ignored = recoveringBound();
  ignored.observe(rc.closed(C));
  ignored.observe(rc.init(C2));
  ignored.observe(rc.select(C2, "thread-start", OTHER, { parentThreadId: A }));
  ignored.observe(rc.select(C2, "thread-start", OTHER, { ephemeral: true }));
  ignored.observe(rc.select(C2, "thread-resume", OTHER, { requestIdKind: "native-helper" }));
  assert.equal(ignored.current().phase, "reconnecting");
  ignored.observe(rc.select(C2, "thread-resume", A));
  assert.equal(ignored.current().rootThreadId, A);
});

test("delayed events of the closed generation can neither restore nor alter the recovered root", () => {
  const binder = recoveringBound();
  binder.observe(rc.closed(C));
  // Before the new connection: the old generation's late exact resume and work.
  binder.observe(rc.select(C, "thread-resume", A));
  binder.observe(rc.work(C, A, "turn-9"));
  binder.observe(rc.init(C));
  assert.deepEqual(binder.current(), { phase: "reconnecting", connectionId: C }, "only its close evidence ended");
  assert.equal(binder.callbackFacts(), null);

  binder.observe(rc.init(C2));
  binder.observe(rc.questions(C, A, "turn-1"));
  binder.observe(rc.select(C2, "thread-resume", A));
  const restored = binder.current();
  assert.deepEqual(restored, { phase: "bound", connectionId: C2, rootThreadId: A, asyncInput: "unknown" });

  // After recovery: the old generation's question, tool, interrupt, terminal,
  // work, loss, and close all change nothing.
  binder.observe(rc.questions(C, A, "turn-1", "ask-late"));
  binder.observe(rc.tool(C, A, "turn-1"));
  binder.observe(rc.interrupt(C, A, "turn-1"));
  binder.observe(rc.ended(C, A, "turn-1"));
  binder.observe(rc.work(C, OTHER, "turn-x"));
  binder.observe(rc.lost(C));
  binder.observe(rc.closed(C, "relay-stopped"));
  assert.equal(binder.current(), restored);
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" });
});

test("no stale question, tool, turn, activity, or stop survives recovery, and none empowers another thread", () => {
  const binder = recoveringBound();
  binder.observe(rc.questions(C, A, "turn-1"));
  binder.observe(rc.tool(C, A, "turn-1"));
  binder.observe(rc.started(C, A, "turn-1"));
  binder.observe(rc.interrupt(C, A, "turn-1"));
  assert.equal(binder.current().asyncInput, "pending");
  assert.equal(binder.callbackFacts()?.userStop, "stopped");
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  // Live evidence for the kept thread or another one before the exact resume
  // is attributed to nothing.
  binder.observe(rc.questions(C2, A, "turn-1", "ask-2"));
  binder.observe(rc.tool(C2, A, "turn-1", "tool-2"));
  binder.observe(rc.started(C2, A, "turn-1"));
  binder.observe(rc.questions(C2, OTHER, "turn-o", "ask-o"));
  binder.observe(rc.select(C2, "thread-resume", A));
  assert.deepEqual(binder.current(), { phase: "bound", connectionId: C2, rootThreadId: A, asyncInput: "unknown" });
  // The outstanding stop stays a stop until own work requested after the resume.
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "stopped" });
  // A live tool for an unconfirmed turn waits for that exact own turn.
  binder.observe(rc.tool(C2, A, "turn-2", "tool-3"));
  assert.equal(binder.current().tool, undefined);
  // An old turn's late terminal neither ends the gap nor makes anything idle.
  binder.observe(rc.ended(C2, A, "turn-1"));
  assert.equal(binder.current().asyncInput, "unknown");
  assert.equal(binder.callbackFacts()?.activity.state, "unknown");
  binder.observe(rc.work(C2, A, "turn-2"));
  assert.deepEqual(binder.current().tool, { itemId: "tool-3", category: "command", phase: "started", turnId: "turn-2" });
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });

  // Work on another thread is never adopted.
  const foreign = recoveringBound();
  foreign.observe(rc.closed(C));
  foreign.observe(rc.init(C2));
  foreign.observe(rc.select(C2, "thread-resume", A));
  foreign.observe(rc.work(C2, OTHER, "turn-o"));
  assert.equal(foreign.current().withdrawal, "work-on-another-thread");
  assert.equal(foreign.callbackFacts(), null);
});

/** Own work on `connectionId` whose request frame was observed at `requestAfterSequence` (or carried none). */
function rcWorkRequestedAt(
  connectionId: string,
  threadId: string,
  turnId: string,
  requestAfterSequence: number | null,
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "turn-work-target", connectionId, sequence: rcNext(connectionId), requestIdKind: "native", threadId, turnId,
    ...(requestAfterSequence === null ? {} : { requestAfterSequence }),
  };
}

test("work requested before the exact resume binds, publishes, and proves nothing for the recovered selection", () => {
  const binder = recoveringBound();
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  const beforeResume = rcNow(C2); // A turn/start request sent before the resume response.
  binder.observe(rc.select(C2, "thread-resume", A));
  binder.observe(rc.tool(C2, A, "turn-early", "tool-early"));
  binder.observe(rcWorkRequestedAt(C2, A, "turn-early", beforeResume));
  binder.observe(rcWorkRequestedAt(C2, A, "turn-unordered", null));
  assert.deepEqual(binder.current(), { phase: "bound", connectionId: C2, rootThreadId: A, asyncInput: "unknown" });
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" });
  assert.equal(binder.reviewTurnSignal(A, "turn-early"), undefined);

  // Valid new work requested after the resume is adopted; the early tool is not.
  binder.observe(rc.work(C2, A, "turn-2"));
  assert.deepEqual(binder.current(), {
    phase: "bound", connectionId: C2, rootThreadId: A, rootTurnId: "turn-2", asyncInput: "unknown",
  });
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  // A late reply for the early request still cannot replace the adopted turn.
  binder.observe(rcWorkRequestedAt(C2, A, "turn-early", beforeResume));
  assert.equal(binder.current().rootTurnId, "turn-2");
  assert.equal(binder.callbackFacts()?.activity.state, "unknown");

  // A recovered candidate is not bound by such work either.
  const candidate = recovering();
  candidate.observe(rc.init(C));
  candidate.observe(rc.select(C, "thread-start", A));
  candidate.observe(rc.closed(C));
  candidate.observe(rc.init(C2));
  const early = rcNow(C2);
  candidate.observe(rc.select(C2, "thread-resume", A));
  candidate.observe(rcWorkRequestedAt(C2, A, "turn-early", early));
  assert.deepEqual(candidate.current(), { phase: "candidate", connectionId: C2, candidateThreadId: A, asyncInput: "unknown" });
  assert.equal(candidate.callbackFacts(), null);
  candidate.observe(rc.work(C2, A, "turn-1"));
  assert.equal(candidate.current().phase, "bound");
  assert.equal(candidate.current().rootTurnId, "turn-1");

  // Same-connection successor behavior is unchanged: its first own work binds
  // without the recovered-selection order requirement.
  const successor = recoveringBound();
  successor.observe(rc.select(C, "thread-start", OTHER));
  successor.observe(rcWorkRequestedAt(C, OTHER, "turn-o", null));
  assert.equal(successor.current().rootThreadId, OTHER);
  assert.equal(successor.current().rootTurnId, "turn-o");
});

test("a recovered selection never attributes an unscoped tool start to its confirmed turn", () => {
  const unscopedTool = (itemId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "item-phase", connectionId: C2, sequence: rcNext(C2), threadId: A,
    phase: "started", itemKind: "commandExecution", toolCategory: "command", itemId,
  });
  // A recovered candidate: before and after its first confirmed turn binds it.
  const binder = recovering();
  binder.observe(rc.init(C));
  binder.observe(rc.select(C, "thread-start", A));
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  binder.observe(unscopedTool("before-work"));
  binder.observe(rc.work(C2, A, "turn-fresh"));
  assert.equal(binder.current().phase, "bound");
  assert.equal(binder.current().tool, undefined);
  binder.observe(rc.tool(C2, A, "turn-fresh", "confirmed-tool"));
  binder.observe(unscopedTool("after-work"));
  assert.equal(binder.current().tool?.itemId, "confirmed-tool");

  // A recovered bound root: the same rule after its next confirmed turn.
  const bound = recoveringBound();
  bound.observe(rc.closed(C));
  bound.observe(rc.init(C2));
  bound.observe(rc.select(C2, "thread-resume", A));
  bound.observe(unscopedTool("before-work"));
  bound.observe(rc.work(C2, A, "turn-2"));
  assert.equal(bound.current().tool, undefined);
  bound.observe(unscopedTool("after-work"));
  assert.equal(bound.current().tool, undefined);
});

test("a recovered candidate rejects a different turn's completion before binding", () => {
  const binder = recovering();
  binder.observe(rc.init(C));
  binder.observe(rc.select(C, "thread-start", A));
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  const complete = (turnId?: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "item-phase", connectionId: C2, sequence: rcNext(C2), threadId: A,
    ...(turnId === undefined ? {} : { turnId }),
    phase: "completed", itemKind: "commandExecution", toolCategory: "command", itemId: "shared-item",
  });
  binder.observe(rc.tool(C2, A, "turn-fresh", "shared-item"));
  binder.observe(complete("turn-old"));
  binder.observe(rc.work(C2, A, "turn-fresh"));
  assert.equal(binder.current().tool?.phase, "started");
  binder.observe(complete("turn-fresh"));
  assert.equal(binder.current().tool?.phase, "completed");

  // An item-matched completion that omits its turn still completes the tool.
  const unscoped = recovering();
  unscoped.observe(rc.init(C));
  unscoped.observe(rc.select(C, "thread-start", A));
  unscoped.observe(rc.closed(C));
  unscoped.observe(rc.init(C2));
  unscoped.observe(rc.select(C2, "thread-resume", A));
  unscoped.observe(rc.tool(C2, A, "turn-fresh", "shared-item"));
  unscoped.observe(complete());
  unscoped.observe(rc.work(C2, A, "turn-fresh"));
  assert.equal(unscoped.current().tool?.phase, "completed");
});

test("a prior turn's question on the new connection is never pending proof for the recovered root", () => {
  const binder = recoveringBound();
  binder.observe(rc.questions(C, A, "turn-1"));
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  binder.observe(rc.questions(C2, A, "turn-1", "ask-delayed"));
  assert.equal(binder.current().asyncInput, "unknown");
  binder.observe(rc.work(C2, A, "turn-2"));
  assert.equal(binder.current().asyncInput, "unknown", "the confirmed turn is not the delayed question's turn");
  binder.observe(rc.questions(C2, A, "turn-2", "ask-live"));
  assert.equal(binder.current().asyncInput, "pending", "the confirmed turn's own question is pending proof");
  binder.observe(rc.ended(C2, A, "turn-2"));
  assert.equal(binder.current().asyncInput, "none");
});

test("question evidence of other threads on the closed generation is not inherited by a later selection", () => {
  // Control: on the SAME connection that evidence leaves a successor's queue unproved.
  const same = recoveringBound();
  same.observe(rc.questions(C, OTHER, "turn-o"));
  same.observe(rc.select(C, "thread-resume", OTHER));
  assert.equal(same.current().asyncInput, "unknown");

  const binder = recoveringBound();
  binder.observe(rc.questions(C, OTHER, "turn-o"));
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.select(C2, "thread-resume", A));
  binder.observe(rc.select(C2, "thread-resume", OTHER));
  assert.deepEqual(binder.current(), {
    phase: "candidate", connectionId: C2, selection: 1, candidateThreadId: OTHER, asyncInput: "none",
  });
});

test("question evidence another thread publishes on the new generation while reconnecting stays conservative there only", () => {
  const unreadable = (connectionId: string, threadId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "async-input-unreadable", connectionId, sequence: rcNext(connectionId), source: "questions", threadId,
    turnId: "turn-o", itemId: "ask-gap",
  });
  for (const [label, evidence] of [
    ["question", (c: string) => rc.questions(c, OTHER, "turn-o")],
    ["gap", (c: string) => unreadable(c, OTHER)],
  ] as const) {
    // Exact A recovery on C2 inherits none of C1's queued questions; B's
    // question or gap seen on C2 before the resume keeps a later /resume of B
    // on that same C2 unproved.
    const binder = recoveringBound();
    binder.observe(rc.questions(C, A, "turn-1"));
    binder.observe(rc.closed(C));
    binder.observe(rc.init(C2));
    binder.observe(evidence(C2));
    binder.observe(rc.select(C2, "thread-resume", A));
    assert.deepEqual(binder.current(), { phase: "bound", connectionId: C2, rootThreadId: A, asyncInput: "unknown" }, label);
    binder.observe(rc.work(C2, A, "turn-2"));
    binder.observe(rc.ended(C2, A, "turn-2"));
    assert.equal(binder.current().asyncInput, "none", `${label}: no C1 question survives`);
    binder.observe(rc.select(C2, "thread-resume", OTHER));
    assert.deepEqual(binder.current(), {
      phase: "candidate", connectionId: C2, selection: 1, candidateThreadId: OTHER, asyncInput: "unknown",
    }, label);

    // Not carried into a third generation: C2 closes before resuming, C3 recovers.
    const third = recoveringBound();
    third.observe(rc.closed(C));
    third.observe(rc.init(C2));
    third.observe(evidence(C2));
    third.observe(rc.closed(C2));
    third.observe(rc.init(C3));
    third.observe(rc.select(C3, "thread-resume", A));
    third.observe(rc.select(C3, "thread-resume", OTHER));
    assert.equal(third.current().asyncInput, "none", `${label}: C2 evidence never reaches C3`);
  }
});

test("stop evidence naming other threads before the exact resume never becomes the recovered root's stop", () => {
  const binder = recoveringBound();
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  for (let index = 0; index < 40; index += 1) binder.observe(rc.interrupt(C2, `thread-f${index}`, "turn-f"));
  binder.observe(rc.select(C2, "thread-resume", A));
  assert.equal(binder.callbackFacts()?.userStop, "unknown", "only the unobserved gap, never a foreign stop");
  binder.observe(rc.work(C2, A, "turn-2"));
  assert.equal(binder.callbackFacts()?.userStop, "none");

  // The saved thread's own interrupt is its stop; an unattributable one stays fail-closed.
  const own = recoveringBound();
  own.observe(rc.closed(C));
  own.observe(rc.init(C2));
  own.observe(rc.interrupt(C2, A, "turn-1"));
  own.observe(rc.select(C2, "thread-resume", A));
  assert.equal(own.callbackFacts()?.userStop, "stopped");

  const unattributed = recoveringBound();
  unattributed.observe(rc.closed(C));
  unattributed.observe(rc.init(C2));
  unattributed.observe({ kind: "turn-interrupt-request", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native" });
  unattributed.observe(rc.select(C2, "thread-resume", A));
  assert.equal(unattributed.callbackFacts()?.userStop, "unknown");
  // Unattributable evidence after the resume is still ordered against later own work.
  unattributed.observe(rc.work(C2, A, "turn-2"));
  assert.equal(unattributed.callbackFacts()?.userStop, "none");
});

test("an exact restored root recovers its own thread, and its expected id attributes nothing while reconnecting", () => {
  const binder = recovering({ resumeConversationId: B });
  binder.observe(rc.init(C));
  binder.observe(rc.select(C, "thread-resume", B));
  binder.observe(rc.work(C, B, "turn-1"));
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.questions(C2, B, "turn-1"));
  binder.observe(rc.select(C2, "thread-resume", B));
  assert.deepEqual(binder.current(), { phase: "bound", connectionId: C2, rootThreadId: B, asyncInput: "unknown" });

  // After a same-connection successor, the kept thread is the successor, not B.
  const successor = recovering({ resumeConversationId: B });
  successor.observe(rc.init(C));
  successor.observe(rc.select(C, "thread-resume", B));
  successor.observe(rc.select(C, "thread-start", A));
  successor.observe(rc.closed(C));
  successor.observe(rc.init(C2));
  successor.observe(rc.select(C2, "thread-resume", B));
  assert.equal(successor.current().withdrawal, "reconnect-thread-mismatch");
});

/* ------------------------------------- corroborated idle reconnect continuity */

type TurnStatus = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "resume-anchor-turn" }>["status"];
type ThreadStatus = NonNullable<Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "thread-candidate" }>["threadStatus"]>;

const idleRc = {
  resume: (connectionId: string, threadId: string, threadStatus?: ThreadStatus): NativeCodexTuiRelayMetadataEvent => ({
    kind: "thread-candidate", connectionId, sequence: rcNext(connectionId), origin: "thread-resume",
    requestIdKind: "native", threadId, requestedThreadId: threadId,
    ...(threadStatus === undefined ? {} : { threadStatus }),
  }),
  anchor: (connectionId: string, threadId: string, turnId: string, status: TurnStatus = "completed"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "resume-anchor-turn", connectionId, sequence: rcNext(connectionId), threadId, turnId, status,
  }),
  status: (connectionId: string, threadId: string | undefined, status?: ThreadStatus): NativeCodexTuiRelayMetadataEvent => ({
    kind: "thread-status", connectionId, sequence: rcNext(connectionId),
    ...(threadId === undefined ? {} : { threadId }), ...(status === undefined ? {} : { status }),
  }),
  terminal: (connectionId: string, threadId: string, turnId: string, status: "completed" | "interrupted" | "failed"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "turn-terminal", connectionId, sequence: rcNext(connectionId), threadId, turnId, status,
  }),
};

/** Bound on A by its own turn-1, which then completed live: idle, no stop, no question. */
function idleBound(): NativeCodexTuiRootFactsBinder {
  const binder = recoveringBound();
  binder.observe(rc.ended(C, A, "turn-1"));
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" });
  assert.equal(binder.current().asyncInput, "none");
  return binder;
}

/** Close C recoverably and reconnect on C2 up to (excluding) the exact resume. */
function reconnectTo(binder: NativeCodexTuiRootFactsBinder): void {
  binder.observe(rc.closed(C));
  binder.observe(rc.init(C2));
  binder.observe(rc.backend(C2, "0.171.0"));
}

const RECOVERED_UNKNOWN = { phase: "bound", connectionId: C2, rootThreadId: A, asyncInput: "unknown" };

/** Turn and input continuity recovered; stop knowledge never is. */
const RECOVERED_IDLE_FACTS = { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "unknown" };

test("an idle exact reconnect recovers Ready input only after the resume anchor names the same completed turn; stop stays unknown", () => {
  const binder = idleBound();
  const delivered: NativeCodexTuiRootFactsSnapshot[] = [];
  binder.watch((snapshot) => delivered.push(snapshot));
  reconnectTo(binder);
  binder.observe(idleRc.resume(C2, A, "idle"));
  // An idle resume alone proves nothing: the gap is unobserved.
  assert.deepEqual(binder.current(), RECOVERED_UNKNOWN);
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" });
  binder.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.deepEqual(binder.current(), { ...RECOVERED_UNKNOWN, asyncInput: "none" });
  assert.deepEqual(delivered.at(-1), binder.current());
  // The gap may have held a stop no provider read can rule out: no callback.
  assert.deepEqual(binder.callbackFacts(), RECOVERED_IDLE_FACTS);

  // Live evidence keeps its usual authority afterwards: a replayed terminal of
  // the corroborated turn changes nothing, a turn someone else started never
  // clears the stop, an observed stop is a stop, and only own work requested
  // after it clears stop knowledge.
  binder.observe(rc.ended(C2, A, "turn-1"));
  assert.deepEqual(binder.callbackFacts()?.activity, idle("turn-1"));
  binder.observe(rc.started(C2, A, "turn-2"));
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "unknown" });
  binder.observe(rc.interrupt(C2, A, "turn-2"));
  assert.equal(binder.callbackFacts()?.userStop, "stopped");
  binder.observe(idleRc.terminal(C2, A, "turn-2", "interrupted"));
  binder.observe(rc.work(C2, A, "turn-3"));
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-3"), userStop: "none" });
});

test("a second exact idle reconnect restores Ready without clearing stop uncertainty", () => {
  const stops: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void]> = [
    ["no new stop", () => undefined],
    ["unattributed interrupt", (b) => b.observe({ kind: "turn-interrupt-request", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native" })],
    ["root interrupt", (b) => b.observe(rc.interrupt(C2, A, "turn-1"))],
    ["unreadable completion", (b) => b.observe({ kind: "turn-lifecycle-unreadable", connectionId: C2, sequence: rcNext(C2), method: "turn/completed", threadId: A })],
  ];
  for (const [name, newStop] of stops) {
    const binder = idleBound();
    reconnectTo(binder);
    binder.observe(idleRc.resume(C2, A, "idle"));
    binder.observe(idleRc.anchor(C2, A, "turn-1"));
    assert.equal(binder.current().asyncInput, "none", name);
    newStop(binder);
    binder.observe(rc.closed(C2));
    binder.observe(rc.init(C3));
    binder.observe(idleRc.resume(C3, A, "idle"));
    assert.equal(binder.current().asyncInput, "unknown", `${name}: the next generation must prove it again`);
    binder.observe(idleRc.anchor(C3, A, "turn-1"));
    // Display continuity is separate from stop evidence: a new stop leaves the
    // root idle (it is carried and recovered), only lost activity does not.
    const displayable = name !== "unreadable completion";
    assert.equal(binder.current().asyncInput, displayable ? "none" : "unknown", name);
    assert.notEqual(binder.callbackFacts()?.userStop, "none", `${name}: stop knowledge is never cleared`);
    if (name === "no new stop") assert.deepEqual(binder.callbackFacts(), { ...RECOVERED_IDLE_FACTS, runId: C3 });
    if (name === "root interrupt") {
      assert.deepEqual(binder.callbackFacts(), { ...RECOVERED_IDLE_FACTS, runId: C3, userStop: "stopped" },
        "the new explicit stop survives the display proof");
    }
  }

  // A newer turn on the next generation's anchor still refuses the carried turn.
  const moved = idleBound();
  reconnectTo(moved);
  moved.observe(idleRc.resume(C2, A, "idle"));
  moved.observe(idleRc.anchor(C2, A, "turn-1"));
  moved.observe(rc.closed(C2));
  moved.observe(rc.init(C3));
  moved.observe(idleRc.resume(C3, A, "idle"));
  moved.observe(idleRc.anchor(C3, A, "turn-gap"));
  assert.equal(moved.current().asyncInput, "unknown");
});

test("a stop that leaves the last completed turn unchanged is never ruled out by the anchor", () => {
  // Observed: an interrupt the backend rejects on the idle root (it names the
  // completed turn and changes no history) voids the continuity for good.
  const observed = idleBound();
  reconnectTo(observed);
  observed.observe(idleRc.resume(C2, A, "idle"));
  observed.observe(rc.interrupt(C2, A, "turn-1"));
  observed.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.deepEqual(observed.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "stopped" });
  assert.equal(observed.current().asyncInput, "unknown");

  // Unobserved: a gap stop leaves the same idle resume and the same completed
  // anchor, so nothing distinguishes it. Stop knowledge therefore stays
  // unknown, and the callback stays withheld, whatever the anchor says.
  const gap = idleBound();
  reconnectTo(gap);
  gap.observe(idleRc.resume(C2, A, "idle"));
  gap.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.equal(gap.callbackFacts()?.userStop, "unknown");
  assert.notEqual(gap.callbackFacts()?.userStop, "none");
});

test("the anchor must name exactly the carried turn, completed, on an idle resume of the same root", () => {
  const cases: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void]> = [
    ["newer turn in the gap", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-gap")); }],
    ["same turn not completed", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-1", "interrupted")); }],
    ["same turn failed", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-1", "failed")); }],
    ["same turn in progress", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-1", "inProgress")); }],
    ["active resume", (b) => { b.observe(idleRc.resume(C2, A, "active")); b.observe(idleRc.anchor(C2, A, "turn-1")); }],
    ["notLoaded resume", (b) => { b.observe(idleRc.resume(C2, A, "notLoaded")); b.observe(idleRc.anchor(C2, A, "turn-1")); }],
    ["resume status unread", (b) => { b.observe(idleRc.resume(C2, A)); b.observe(idleRc.anchor(C2, A, "turn-1")); }],
    ["anchor of another thread", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, OTHER, "turn-1")); b.observe(idleRc.anchor(C2, A, "turn-1")); }],
    ["no anchor at all", (b) => { b.observe(idleRc.resume(C2, A, "idle")); }],
  ];
  for (const [name, flow] of cases) {
    const binder = idleBound();
    reconnectTo(binder);
    flow(binder);
    assert.deepEqual(binder.current(), RECOVERED_UNKNOWN, name);
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" }, name);
    // The first anchor consumed the proof: a later matching one never revives
    // it (with no anchor yet, that later one is the first and may prove it).
    binder.observe(idleRc.anchor(C2, A, "turn-1"));
    const idleResume = name === "no anchor at all";
    assert.equal(binder.current().asyncInput, idleResume ? "none" : "unknown", `${name}: one chance only`);
    assert.equal(binder.callbackFacts()?.userStop, "unknown", `${name}: stop is never recovered`);
  }
});

test("an anchor contradicting the carried outcome, a question, or unproven idleness at the close carries nothing", () => {
  const flows: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void, "stopped" | "unknown"]> = [
    // The (default `completed`) anchor below contradicts each carried outcome.
    ["interrupted terminal, completed anchor", (b) => b.observe(idleRc.terminal(C, A, "turn-1", "interrupted")), "stopped"],
    ["failed terminal, completed anchor", (b) => b.observe(idleRc.terminal(C, A, "turn-1", "failed")), "unknown"],
    ["pending question", (b) => { b.observe(rc.questions(C, A, "turn-1")); b.observe(rc.closed(C)); }, "unknown"],
    ["still busy", () => undefined, "unknown"],
  ];
  for (const [name, flow, stop] of flows) {
    const binder = recoveringBound();
    flow(binder);
    if (binder.current().phase !== "reconnecting") reconnectTo(binder);
    else { binder.observe(rc.init(C2)); binder.observe(rc.backend(C2)); }
    binder.observe(idleRc.resume(C2, A, "idle"));
    binder.observe(idleRc.anchor(C2, A, "turn-1"));
    assert.equal(binder.current().asyncInput, "unknown", name);
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: stop }, name);
  }

  // A stop before a live completion leaves a genuinely idle root: its display
  // recovers on the matching completed anchor, and the stop stays a stop.
  const stoppedThenCompleted = recoveringBound();
  stoppedThenCompleted.observe(rc.interrupt(C, A, "turn-1"));
  stoppedThenCompleted.observe(rc.ended(C, A, "turn-1"));
  reconnectTo(stoppedThenCompleted);
  stoppedThenCompleted.observe(idleRc.resume(C2, A, "idle"));
  stoppedThenCompleted.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.equal(stoppedThenCompleted.current().asyncInput, "none");
  assert.deepEqual(stoppedThenCompleted.callbackFacts(), { ...RECOVERED_IDLE_FACTS, userStop: "stopped" });
});

/* --------------------------- interrupted or failed terminal: display recovery only */

/** Bound on A by its own turn-1, which then ended live with `outcome`. */
function endedBound(outcome: "interrupted" | "failed", interruptFirst = outcome === "interrupted"): NativeCodexTuiRootFactsBinder {
  const binder = recoveringBound();
  if (interruptFirst) binder.observe(rc.interrupt(C, A, "turn-1"));
  binder.observe(idleRc.terminal(C, A, "turn-1", outcome));
  assert.deepEqual(binder.callbackFacts()?.activity, idle("turn-1"));
  assert.equal(binder.current().asyncInput, "none");
  return binder;
}

for (const [outcome, stop] of [["interrupted", "stopped"], ["failed", "unknown"]] as const) {
  test(`a matching ${outcome} anchor restores the idle display on the same thread with no prompt, keeps the ${stop} stop, and never forms the no-stop candidate`, () => {
    // Even over an attested complete close with a clean, correlated initialize:
    // only a completed turn can ever re-arm delivery.
    const binder = endedBound(outcome);
    assert.equal(binder.callbackFacts()?.userStop, stop);
    binder.observe(closedComplete(C));
    binder.observe(rc.init(C2));
    binder.observe(cleanBackend(C2));
    binder.observe(idleRc.resume(C2, A, "idle"));
    assert.deepEqual(binder.current(), RECOVERED_UNKNOWN, "an idle resume alone proves nothing");
    binder.observe(idleRc.anchor(C2, A, "turn-1", outcome));
    assert.deepEqual(binder.current(), { ...RECOVERED_UNKNOWN, asyncInput: "none" });
    assert.deepEqual(binder.callbackFacts(), { ...RECOVERED_IDLE_FACTS, userStop: stop },
      "display only: the recorded stop or uncertainty is never cleared");

    // Repeated recovery carries the exact outcome again (never `completed`).
    binder.observe(closedComplete(C2));
    binder.observe(rc.init(C3));
    binder.observe(cleanBackend(C3));
    binder.observe(idleRc.resume(C3, A, "idle"));
    binder.observe(idleRc.anchor(C3, A, "turn-1", outcome));
    assert.deepEqual(binder.callbackFacts(), { ...RECOVERED_IDLE_FACTS, runId: C3, userStop: stop });
    assert.equal(binder.current().asyncInput, "none");

    // Live evidence afterwards keeps its authority: only own work clears it.
    binder.observe(rc.work(C3, A, "turn-2"));
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C3, activity: busy("turn-2"), userStop: "none" });

    // A repeated reconnect whose anchor reports `completed` instead is refused.
    const wrongOutcome = endedBound(outcome);
    reconnectTo(wrongOutcome);
    wrongOutcome.observe(idleRc.resume(C2, A, "idle"));
    wrongOutcome.observe(idleRc.anchor(C2, A, "turn-1", outcome));
    wrongOutcome.observe(rc.closed(C2));
    wrongOutcome.observe(rc.init(C3));
    wrongOutcome.observe(idleRc.resume(C3, A, "idle"));
    wrongOutcome.observe(idleRc.anchor(C3, A, "turn-1"));
    assert.equal(wrongOutcome.current().asyncInput, "unknown", "a repeated reconnect still requires the exact outcome");
  });

  test(`${outcome === "failed" ? "a" : "an"} ${outcome} terminal's display proof requires the identical anchor, an idle exact resume, and nothing contrary since the close`, () => {
    const other = outcome === "interrupted" ? "failed" : "interrupted";
    const cases: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void]> = [
      ["completed anchor", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-1")); }],
      [`${other} anchor`, (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-1", other)); }],
      ["in-progress anchor", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-1", "inProgress")); }],
      ["newer turn in the gap", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, A, "turn-gap", outcome)); }],
      ["anchor of another thread", (b) => { b.observe(idleRc.resume(C2, A, "idle")); b.observe(idleRc.anchor(C2, OTHER, "turn-1", outcome)); }],
      ["active resume", (b) => { b.observe(idleRc.resume(C2, A, "active")); b.observe(idleRc.anchor(C2, A, "turn-1", outcome)); }],
      ["root question before the anchor", (b) => {
        b.observe(idleRc.resume(C2, A, "idle"));
        b.observe(rc.questions(C2, A, "turn-1", "ask-live"));
        b.observe(idleRc.anchor(C2, A, "turn-1", outcome));
      }],
      ["approval request before the anchor", (b) => {
        b.observe(idleRc.resume(C2, A, "idle"));
        b.observe({ kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "r1", method: "item/commandExecution/requestApproval" });
        b.observe(idleRc.anchor(C2, A, "turn-1", outcome));
      }],
      ["waiting root status before the anchor", (b) => {
        b.observe(idleRc.resume(C2, A, "idle"));
        b.observe(idleRc.status(C2, A, "active"));
        b.observe(idleRc.anchor(C2, A, "turn-1", outcome));
      }],
      ["root interrupt before the anchor", (b) => {
        b.observe(idleRc.resume(C2, A, "idle"));
        b.observe(rc.interrupt(C2, A, "turn-1"));
        b.observe(idleRc.anchor(C2, A, "turn-1", outcome));
      }],
    ];
    for (const [name, flow] of cases) {
      const binder = endedBound(outcome);
      reconnectTo(binder);
      flow(binder);
      assert.equal(binder.current().asyncInput === "none", false, name);
      const facts = binder.callbackFacts();
      assert.notEqual(facts?.activity.state, "idle", name);
      assert.notEqual(facts?.userStop, "none", `${name}: never a cleared stop`);
    }

    // An unresolved question after the terminal (input not positively none at
    // the close) carries nothing to prove.
    const questioned = endedBound(outcome);
    questioned.observe(rc.questions(C, A, "turn-unconfirmed"));
    assert.notEqual(questioned.current().asyncInput, "none");
    reconnectTo(questioned);
    questioned.observe(idleRc.resume(C2, A, "idle"));
    questioned.observe(idleRc.anchor(C2, A, "turn-1", outcome));
    assert.notEqual(questioned.current().asyncInput, "none");
  });
}

test("a conflicting terminal for the idle turn voids its display continuity: neither outcome's anchor restores Ready, and stop tracking is unchanged", () => {
  const conflicts: ReadonlyArray<readonly [
    "interrupted" | "failed" | "completed", "interrupted" | "failed" | "completed", "stopped" | "unknown",
  ]> = [
    ["interrupted", "completed", "stopped"],
    ["failed", "completed", "unknown"],
    ["interrupted", "failed", "stopped"],
    ["completed", "interrupted", "stopped"],
  ];
  for (const [first, conflicting, stop] of conflicts) {
    for (const anchored of [conflicting, first]) {
      const name = `${first} then ${conflicting}, ${anchored} anchor`;
      const binder = recoveringBound();
      if (first === "interrupted") binder.observe(rc.interrupt(C, A, "turn-1"));
      binder.observe(idleRc.terminal(C, A, "turn-1", first));
      binder.observe(idleRc.terminal(C, A, "turn-1", conflicting));
      // Live display and stop tracking are untouched by the change.
      assert.deepEqual(binder.callbackFacts()?.activity, idle("turn-1"), name);
      assert.equal(binder.callbackFacts()?.userStop, stop, name);
      reconnectTo(binder);
      binder.observe(idleRc.resume(C2, A, "idle"));
      binder.observe(idleRc.anchor(C2, A, "turn-1", anchored));
      assert.equal(binder.current().asyncInput, "unknown", `${name}: no Ready display`);
      assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: stop }, name);
    }
  }

  // A conflict observed AFTER an anchor corroborated the outcome on the
  // recovered generation voids it for the next reconnect as well.
  const recovered = endedBound("interrupted");
  reconnectTo(recovered);
  recovered.observe(idleRc.resume(C2, A, "idle"));
  recovered.observe(idleRc.anchor(C2, A, "turn-1", "interrupted"));
  assert.equal(recovered.current().asyncInput, "none");
  recovered.observe(idleRc.terminal(C2, A, "turn-1", "completed"));
  assert.equal(recovered.callbackFacts()?.userStop, "stopped");
  recovered.observe(rc.closed(C2));
  recovered.observe(rc.init(C3));
  recovered.observe(idleRc.resume(C3, A, "idle"));
  recovered.observe(idleRc.anchor(C3, A, "turn-1"));
  assert.equal(recovered.current().asyncInput, "unknown");
  assert.equal(recovered.callbackFacts()?.userStop, "stopped");
});

test("any contrary or unattributable root evidence since the close voids the carried continuity for good", () => {
  const contrary: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder, at: "before" | "after") => void]> = [
    ["root turn started", (b) => b.observe(rc.started(C2, A, "turn-gap"))],
    ["root terminal", (b) => b.observe(rc.ended(C2, A, "turn-gap"))],
    ["root interrupt", (b) => b.observe(rc.interrupt(C2, A, "turn-1"))],
    ["unattributable interrupt", (b) => b.observe({ kind: "turn-interrupt-request", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native" })],
    ["unreadable lifecycle", (b) => b.observe({ kind: "turn-lifecycle-unreadable", connectionId: C2, sequence: rcNext(C2), method: "turn/started" })],
    ["root question", (b) => b.observe(rc.questions(C2, A, "turn-1"))],
    ["root tool item", (b) => b.observe(rc.tool(C2, A, "turn-1"))],
    ["server input request", (b) => b.observe({ kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "r1", method: "item/tool/requestUserInput" })],
    ["ordinary input", (b) => b.observe({ kind: "ordinary-input", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native", threadId: A })],
    ["root status active", (b) => b.observe(idleRc.status(C2, A, "active"))],
    ["root status unreadable", (b) => b.observe(idleRc.status(C2, A))],
    ["unattributed status", (b) => b.observe(idleRc.status(C2, undefined, "active"))],
    ["root status systemError", (b) => b.observe(idleRc.status(C2, A, "systemError"))],
  ];
  for (const [name, inject] of contrary) {
    for (const at of ["before", "after"] as const) {
      const binder = idleBound();
      reconnectTo(binder);
      if (at === "before") inject(binder, at);
      if (binder.current().phase === "withdrawn") continue;
      binder.observe(idleRc.resume(C2, A, "idle"));
      if (at === "after") inject(binder, at);
      if (binder.current().phase === "withdrawn") continue;
      binder.observe(idleRc.anchor(C2, A, "turn-1"));
      const facts = binder.callbackFacts();
      assert.notEqual(facts?.userStop, "none", `${name} ${at}: no stop is cleared`);
      assert.ok(facts === null || facts.activity.state !== "idle"
        || (facts.activity as { lastTurnId?: string }).lastTurnId !== "turn-1", `${name} ${at}: no corroborated idle`);
      assert.notEqual(binder.current().asyncInput, "none", `${name} ${at}: no fabricated none`);
    }
  }

  // Another thread's evidence on the new generation does not touch the root.
  const sibling = idleBound();
  reconnectTo(sibling);
  sibling.observe(rc.started(C2, OTHER, "helper-turn"));
  sibling.observe(idleRc.status(C2, OTHER, "active"));
  sibling.observe(idleRc.resume(C2, A, "idle"));
  sibling.observe(idleRc.status(C2, A, "idle"));
  sibling.observe(rc.ended(C2, OTHER, "helper-turn"));
  sibling.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.deepEqual(sibling.callbackFacts(), RECOVERED_IDLE_FACTS);
  assert.equal(sibling.current().asyncInput, "none");

  // A delayed event of the closed generation naming the root is contrary too.
  const late = idleBound();
  late.observe(rc.closed(C));
  late.observe(rc.started(C, A, "turn-late"));
  late.observe(rc.init(C2));
  late.observe(idleRc.resume(C2, A, "idle"));
  late.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.deepEqual(late.callbackFacts()?.activity, UNKNOWN);
  assert.equal(late.current().asyncInput, "unknown");
});

test("wrong-thread reconnects still withdraw, and a waiting proof survives only another recoverable close", () => {
  const wrong = idleBound();
  reconnectTo(wrong);
  wrong.observe(idleRc.resume(C2, OTHER, "idle"));
  assert.equal(wrong.current().withdrawal, "reconnect-thread-mismatch");
  wrong.observe(idleRc.anchor(C2, OTHER, "turn-1"));
  assert.equal(wrong.callbackFacts(), null);

  // Flapping: the uncorroborated proof carries to the next generation unchanged.
  const flapping = idleBound();
  reconnectTo(flapping);
  flapping.observe(idleRc.resume(C2, A, "idle"));
  flapping.observe(rc.closed(C2, "backend-closed"));
  flapping.observe(rc.init(C3));
  flapping.observe(idleRc.resume(C3, A, "idle"));
  flapping.observe(idleRc.anchor(C3, A, "turn-1"));
  assert.deepEqual(flapping.callbackFacts(), { ...RECOVERED_IDLE_FACTS, runId: C3 });
  assert.equal(flapping.current().asyncInput, "none");
  // A late anchor of the closed generation proves nothing about the current one.
  const stale = idleBound();
  reconnectTo(stale);
  stale.observe(idleRc.resume(C2, A, "idle"));
  stale.observe(rc.closed(C2, "backend-closed"));
  stale.observe(idleRc.anchor(C2, A, "turn-1"));
  stale.observe(rc.init(C3));
  stale.observe(idleRc.resume(C3, A, "idle"));
  assert.equal(stale.current().asyncInput, "unknown", "the closed generation's anchor never applies");
  stale.observe(idleRc.anchor(C3, A, "turn-1"));
  assert.equal(stale.current().asyncInput, "none", "the current generation's own anchor still can");

  // An owner withdrawal while waiting discards it for good.
  const withdrawn = idleBound();
  reconnectTo(withdrawn);
  withdrawn.observe(idleRc.resume(C2, A, "idle"));
  withdrawn.withdraw("generation-closed");
  withdrawn.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.equal(withdrawn.callbackFacts(), null);
});

/* -------------------------------------------- recovered terminal is history only */

test("a recovered historical terminal is no live queue fence: a new same-turn question is unconfirmed, an unreadable one a gap, and old terminal replays change nothing", () => {
  const corroborated = (): NativeCodexTuiRootFactsBinder => {
    const binder = idleBound();
    reconnectTo(binder);
    binder.observe(idleRc.resume(C2, A, "idle"));
    binder.observe(idleRc.anchor(C2, A, "turn-1"));
    assert.equal(binder.current().asyncInput, "none");
    return binder;
  };

  // A replay of the old terminal alone changes nothing.
  const replay = corroborated();
  replay.observe(rc.ended(C2, A, "turn-1"));
  assert.equal(replay.current().asyncInput, "none");
  assert.deepEqual(replay.callbackFacts()?.activity, idle("turn-1"));

  // The new generation's readable question on the same turn is live evidence.
  const readable = corroborated();
  readable.observe(rc.questions(C2, A, "turn-1", "ask-new"));
  assert.equal(readable.current().asyncInput, "unknown", "never none, never erased by the recovered terminal");
  // An old terminal replay (before or after it) is no boundary for it.
  readable.observe(rc.ended(C2, A, "turn-1"));
  assert.equal(readable.current().asyncInput, "unknown");
  const replayFirst = corroborated();
  replayFirst.observe(rc.ended(C2, A, "turn-1"));
  replayFirst.observe(rc.questions(C2, A, "turn-1", "ask-new"));
  replayFirst.observe(rc.ended(C2, A, "turn-1"));
  assert.equal(replayFirst.current().asyncInput, "unknown");

  // An unreadable one on the same turn is a gap.
  const unreadable = corroborated();
  unreadable.observe({
    kind: "async-input-unreadable", connectionId: C2, sequence: rcNext(C2), source: "questions",
    itemId: "ask-garbled", threadId: A, turnId: "turn-1",
  });
  assert.equal(unreadable.current().asyncInput, "unknown");
  unreadable.observe(rc.ended(C2, A, "turn-1"));
  assert.equal(unreadable.current().asyncInput, "unknown");

  // Only the live terminal of own work requested after the resume is a boundary.
  readable.observe(rc.work(C2, A, "turn-2"));
  readable.observe(rc.ended(C2, A, "turn-2"));
  assert.equal(readable.current().asyncInput, "none");
});

/* ------------------------------------------------- attested no-stop continuity */

/** A recoverable close the relay attested as carrying complete client metadata. */
const closedComplete = (connectionId: string, reason: CloseReason = "client-closed"): NativeCodexTuiRelayMetadataEvent => ({
  kind: "generation-closed", connectionId, sequence: rcNext(connectionId), reason, clientMetadataComplete: true,
});

/** The backend's relay-correlated answer to a prelude-free genuine initialize. */
const cleanBackend = (connectionId: string): NativeCodexTuiRelayMetadataEvent => ({
  kind: "backend-initialize", connectionId, sequence: rcNext(connectionId), backendVersion: "0.171.0", correlated: true,
});

/** Reconnect on `next` with a clean initialize, an idle exact resume, and the matching anchor. */
function reprove(binder: NativeCodexTuiRootFactsBinder, next: string, beforeAnchor?: () => void): void {
  binder.observe(rc.init(next));
  binder.observe(cleanBackend(next));
  binder.observe(idleRc.resume(next, A, "idle"));
  beforeAnchor?.();
  binder.observe(idleRc.anchor(next, A, "turn-1"));
}

test("an attested complete close with positive no-stop, re-proved by the next exact idle generation, restores userStop none", () => {
  const binder = idleBound();
  binder.observe(closedComplete(C));
  binder.observe(rc.init(C2));
  binder.observe(cleanBackend(C2));
  binder.observe(idleRc.resume(C2, A, "idle"));
  // The candidate is never a fact: nothing is restored before the re-proof.
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" });
  binder.observe(idleRc.anchor(C2, A, "turn-1"));
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" });
  assert.equal(binder.current().asyncInput, "none");

  // Repeated: the restored generation's own attested close carries it again.
  binder.observe(closedComplete(C2));
  reprove(binder, C3);
  assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C3, activity: idle("turn-1"), userStop: "none" });

  // Live stop evidence afterwards still has full authority.
  binder.observe(rc.interrupt(C3, A, "turn-1"));
  assert.equal(binder.callbackFacts()?.userStop, "stopped");
});

test("no-stop continuity is never inherited across an unattested close, a stop, an intervening generation, or fresh doubt; Ready recovery stays independent", () => {
  const C4 = "connection-four";
  const FOREIGN = "connection-foreign";
  const cases: ReadonlyArray<readonly [string, () => NativeCodexTuiRootFactsBinder, "idle" | "unknown", "unknown" | "stopped"]> = [
    ["an unattested close", () => {
      const b = idleBound();
      b.observe(rc.closed(C));
      reprove(b, C2);
      return b;
    }, "idle", "unknown"],
    ["an explicit stop at the close", () => {
      const b = idleBound();
      b.observe(rc.interrupt(C, A, "turn-1"));
      b.observe(closedComplete(C));
      reprove(b, C2);
      return b;
    }, "idle", "stopped"],
    ["an unknown stop at the close", () => {
      const b = idleBound();
      b.observe({ kind: "turn-interrupt-request", connectionId: C, sequence: rcNext(C), requestIdKind: "native" });
      b.observe(closedComplete(C));
      reprove(b, C2);
      return b;
    }, "idle", "unknown"],
    ["only the prior gap's unknown at an attested close", () => {
      const b = idleBound();
      b.observe(rc.closed(C));
      reprove(b, C2);
      b.observe(closedComplete(C2));
      reprove(b, C3);
      return b;
    }, "idle", "unknown"],
    ["an intervening (non-genuine) generation", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.closed(FOREIGN));
      reprove(b, C2);
      return b;
    }, "idle", "unknown"],
    ["a non-genuine initialize in the gap", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(FOREIGN, false));
      reprove(b, C2);
      return b;
    }, "idle", "unknown"],
    ["a delayed event of the closed generation", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.backend(C));
      reprove(b, C2);
      return b;
    }, "idle", "unknown"],
    ["a pending generation closing before its resume", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe(closedComplete(C2));
      reprove(b, C3);
      return b;
    }, "idle", "unknown"],
    ["a waiting proof's generation closing before its anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe(idleRc.resume(C2, A, "idle"));
      b.observe(closedComplete(C2));
      reprove(b, C3);
      return b;
    }, "idle", "unknown"],
    ["a fresh root interrupt before the anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      reprove(b, C2, () => b.observe(rc.interrupt(C2, A, "turn-1")));
      return b;
    }, "unknown", "stopped"],
    ["a fresh unreadable lifecycle before the anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      reprove(b, C2, () => b.observe({
        kind: "turn-lifecycle-unreadable", connectionId: C2, sequence: rcNext(C2), method: "turn/completed", threadId: A,
      }));
      return b;
    }, "unknown", "unknown"],
    ["a fresh ordinary input before the anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      reprove(b, C2, () => b.observe({ kind: "ordinary-input", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native", threadId: A }));
      return b;
    }, "unknown", "unknown"],
    ["a fresh live question before the anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      reprove(b, C2, () => b.observe(rc.questions(C2, A, "turn-1", "ask-live")));
      return b;
    }, "unknown", "unknown"],
    ["a non-idle resume", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe(idleRc.resume(C2, A, "active"));
      b.observe(idleRc.anchor(C2, A, "turn-1"));
      return b;
    }, "unknown", "unknown"],
    ["an uncorrelated initialize (a prelude on the new connection)", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe(rc.backend(C2, "0.171.0"));
      b.observe(idleRc.resume(C2, A, "idle"));
      b.observe(idleRc.anchor(C2, A, "turn-1"));
      return b;
    }, "idle", "unknown"],
    ["a withheld initialize proof", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe({ kind: "backend-initialize", connectionId: C2, sequence: rcNext(C2) });
      b.observe(idleRc.resume(C2, A, "idle"));
      b.observe(idleRc.anchor(C2, A, "turn-1"));
      return b;
    }, "idle", "unknown"],
    ["no initialize answer before the resume", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe(idleRc.resume(C2, A, "idle"));
      b.observe(cleanBackend(C2));
      b.observe(idleRc.anchor(C2, A, "turn-1"));
      return b;
    }, "idle", "unknown"],
    ["a second initialize answer before the anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      reprove(b, C2, () => b.observe(cleanBackend(C2)));
      return b;
    }, "idle", "unknown"],
    ["a mismatched anchor", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      b.observe(rc.init(C2));
      b.observe(idleRc.resume(C2, A, "idle"));
      b.observe(idleRc.anchor(C2, A, "turn-2"));
      return b;
    }, "unknown", "unknown"],
    ["a restored root's later unattested close", () => {
      const b = idleBound();
      b.observe(closedComplete(C));
      reprove(b, C2);
      assert.equal(b.callbackFacts()?.userStop, "none");
      b.observe(rc.closed(C2, "backend-closed"));
      b.observe(rc.init(C3));
      b.observe(idleRc.resume(C3, A, "idle"));
      b.observe(idleRc.anchor(C3, A, "turn-1"));
      b.observe(closedComplete(C3));
      reprove(b, C4);
      return b;
    }, "idle", "unknown"],
  ];
  for (const [name, build, activity, stop] of cases) {
    const binder = build();
    const facts = binder.callbackFacts();
    assert.ok(facts !== null, name);
    assert.equal(facts.userStop, stop, `${name}: no stop is ever restored`);
    assert.equal(facts.activity.state, activity, `${name}: Ready recovery is independent of the stop proof`);
    if (activity === "idle") assert.equal(binder.current().asyncInput, "none", name);
  }

  // A wrong-thread reconnect after an attested close still withdraws.
  const wrong = idleBound();
  wrong.observe(closedComplete(C));
  wrong.observe(rc.init(C2));
  wrong.observe(idleRc.resume(C2, OTHER, "idle"));
  assert.equal(wrong.current().withdrawal, "reconnect-thread-mismatch");
  assert.equal(wrong.callbackFacts(), null);
});

test("restored no-stop covers only the re-proved history: fresh root input, approval, or a non-idle status revokes it; own work ends the window", () => {
  const restored = (): NativeCodexTuiRootFactsBinder => {
    const b = idleBound();
    b.observe(closedComplete(C));
    reprove(b, C2);
    assert.equal(b.callbackFacts()?.userStop, "none");
    return b;
  };
  const revoking: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void]> = [
    ["a same-turn question", (b) => b.observe(rc.questions(C2, A, "turn-1", "ask-after"))],
    ["an unattributed question", (b) => b.observe({ kind: "async-questions", connectionId: C2, sequence: rcNext(C2), itemId: "ask-x", questionCount: 1 })],
    ["an unreadable question", (b) => b.observe({
      kind: "async-input-unreadable", connectionId: C2, sequence: rcNext(C2), source: "questions", threadId: A, turnId: "turn-1",
    })],
    ["a server approval request", (b) => b.observe({
      kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "srv-1",
      method: "item/commandExecution/requestApproval", threadId: A,
    })],
    ["an active root status", (b) => b.observe(idleRc.status(C2, A, "active"))],
    ["an unreadable root status", (b) => b.observe(idleRc.status(C2, A))],
    ["an unattributed non-idle status", (b) => b.observe(idleRc.status(C2, undefined, "systemError"))],
  ];
  for (const [name, contrary] of revoking) {
    const b = restored();
    contrary(b);
    assert.equal(b.callbackFacts()?.userStop, "unknown", `${name} revokes the continued no-stop`);
    // Revocation is for good: a later idle status never restores it.
    b.observe(idleRc.status(C2, A, "idle"));
    assert.equal(b.callbackFacts()?.userStop, "unknown", `${name}: never restored`);
  }

  // Harmless evidence keeps it: an idle root status, another thread's question
  // or status.
  const harmless = restored();
  harmless.observe(idleRc.status(C2, A, "idle"));
  harmless.observe(rc.questions(C2, OTHER, "other-turn", "ask-other"));
  harmless.observe(idleRc.status(C2, OTHER, "active"));
  assert.equal(harmless.callbackFacts()?.userStop, "none");

  // Own work requested after the resume hands the root back to ordinary live
  // knowledge: a later question no longer touches stop knowledge.
  const own = restored();
  own.observe(rc.work(C2, A, "turn-2"));
  assert.equal(own.callbackFacts()?.userStop, "none");
  own.observe(rc.questions(C2, A, "turn-2", "ask-own"));
  assert.equal(own.callbackFacts()?.userStop, "none");
});

test("an explicit root stop observed on a pending generation before its resume survives that generation's close", () => {
  for (const firstClose of [closedComplete, rc.closed] as const) {
    const b = idleBound();
    b.observe(firstClose(C));
    b.observe(rc.init(C2));
    b.observe(cleanBackend(C2));
    b.observe(rc.interrupt(C2, A, "turn-1"));
    b.observe(closedComplete(C2));
    reprove(b, C3);
    assert.equal(b.callbackFacts()?.userStop, "stopped", "the observed stop is never lost to the gap's unknown");
    // A further clean reconnect keeps it stopped.
    b.observe(closedComplete(C3));
    b.observe(rc.init(C4_GEN));
    b.observe(cleanBackend(C4_GEN));
    b.observe(idleRc.resume(C4_GEN, A, "idle"));
    b.observe(idleRc.anchor(C4_GEN, A, "turn-1"));
    assert.equal(b.callbackFacts()?.userStop, "stopped");
  }
  // An unattributed stop request there stays (at least) unknown.
  const unattributed = idleBound();
  unattributed.observe(closedComplete(C));
  unattributed.observe(rc.init(C2));
  unattributed.observe(cleanBackend(C2));
  unattributed.observe({ kind: "turn-interrupt-request", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native" });
  unattributed.observe(closedComplete(C2));
  reprove(unattributed, C3);
  assert.equal(unattributed.callbackFacts()?.userStop, "unknown");
});

const C4_GEN = "connection-four-gen";

test("a close whose relay dropped scanned bytes carries no idle or empty-queue continuity, even with a matching anchor; an explicit stop still counts", () => {
  const dropped = (connectionId: string): NativeCodexTuiRelayMetadataEvent => ({
    kind: "generation-closed", connectionId, sequence: rcNext(connectionId), reason: "client-closed", forwardingIncomplete: true,
  });
  const b = idleBound();
  b.observe(dropped(C));
  reprove(b, C2);
  assert.equal(b.current().asyncInput, "unknown", "a matching anchor never recovers an empty queue across it");
  assert.deepEqual(b.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" });

  // A waiting proof on a pending generation is voided by such a close too.
  const waiting = idleBound();
  waiting.observe(rc.closed(C));
  waiting.observe(rc.init(C2));
  waiting.observe(idleRc.resume(C2, A, "idle"));
  waiting.observe(dropped(C2));
  reprove(waiting, C3);
  assert.equal(waiting.current().asyncInput, "unknown");

  const stopped = idleBound();
  stopped.observe(rc.interrupt(C, A, "turn-1"));
  stopped.observe(dropped(C));
  reprove(stopped, C2);
  assert.equal(stopped.callbackFacts()?.userStop, "stopped");
});

test("a root ordinary-input submission revokes restored no-stop; only the accepted start's ordered own work hands off, clearing its own submission but never a later stop", () => {
  const restored = (): NativeCodexTuiRootFactsBinder => {
    const b = idleBound();
    b.observe(closedComplete(C));
    reprove(b, C2);
    assert.equal(b.callbackFacts()?.userStop, "none");
    return b;
  };
  const ordinary = (threadId?: string, requestIdKind: "native" | "native-helper" = "native"): NativeCodexTuiRelayMetadataEvent => ({
    kind: "ordinary-input", connectionId: C2, sequence: rcNext(C2), requestIdKind, ...(threadId === undefined ? {} : { threadId }),
  });

  // A pending or rejected prompt: the submission alone revokes it for good.
  for (const thread of [A, undefined]) {
    const b = restored();
    b.observe(ordinary(thread));
    assert.equal(b.callbackFacts()?.userStop, "unknown", `submission on ${thread ?? "no thread"}`);
    // A later question still finds it revoked (and no further change is needed).
    b.observe(rc.questions(C2, A, "turn-1", "ask-later"));
    assert.equal(b.callbackFacts()?.userStop, "unknown");
  }
  // A helper's or another thread's submission does not touch it.
  const helper = restored();
  helper.observe(ordinary(A, "native-helper"));
  helper.observe(ordinary(OTHER));
  assert.equal(helper.callbackFacts()?.userStop, "none");

  // The accepted start: its request order includes its own submission, so it
  // clears that doubt and hands off; a stop observed after it stays.
  const accepted = restored();
  accepted.observe(ordinary(A));
  const after = rcNow(C2);
  accepted.observe(rc.interrupt(C2, A, "turn-1"));
  accepted.observe({
    kind: "turn-work-target", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native", threadId: A, turnId: "turn-2",
    requestAfterSequence: after,
  });
  assert.equal(accepted.callbackFacts()?.userStop, "stopped", "a later stop is never cleared");
  const clean = restored();
  clean.observe(ordinary(A));
  const cleanAfter = rcNow(C2);
  clean.observe({
    kind: "turn-work-target", connectionId: C2, sequence: rcNext(C2), requestIdKind: "native", threadId: A, turnId: "turn-2",
    requestAfterSequence: cleanAfter,
  });
  assert.deepEqual(clean.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  // Handed off: ordinary live knowledge, no further revocation.
  clean.observe(rc.questions(C2, A, "turn-2", "ask-live"));
  assert.equal(clean.callbackFacts()?.userStop, "none");
});

/* ============================================ callback server input fence (#911) */

type InputMethod = Extract<NativeCodexTuiRelayMetadataEvent, { readonly kind: "input-request" }>["method"];

const ELICITATION: InputMethod = "mcpServer/elicitation/request";
const COMMAND_APPROVAL: InputMethod = "item/commandExecution/requestApproval";
const FILE_APPROVAL: InputMethod = "item/fileChange/requestApproval";
const SERVER_INPUT_METHODS: readonly InputMethod[] = [
  ELICITATION,
  COMMAND_APPROVAL,
  FILE_APPROVAL,
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
];

/** The backend asked this TUI something; `threadId: null` omits the thread (unreadable). */
function serverRequest(
  requestId: string,
  method: InputMethod,
  threadId: string | null = A,
  connectionId = C,
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "input-request", connectionId, sequence: nextSequence(), requestId, method,
    ...(threadId === null ? {} : { threadId }),
  };
}

/** The TUI's own reply to that server request. */
function serverReply(requestId: string, method: InputMethod, hasError = false, connectionId = C): NativeCodexTuiRelayMetadataEvent {
  return { kind: "input-response", connectionId, sequence: nextSequence(), requestId, method, hasError };
}

function serverInputOf(binder: NativeCodexTuiRootFactsBinder): string | undefined {
  return binder.callbackServerInput()?.serverInput;
}

test("peer startup requires a clean selection and clears neither questions nor stop uncertainty", () => {
  const start = () => {
    const binder = attested();
    binder.observe(initialize());
    binder.observe({ kind: "backend-initialize", connectionId: C, sequence: 2, backendVersion: "0.177.1", correlated: true });
    binder.observe(startCandidate(A));
    return binder;
  };
  const initial = start();
  assert.equal(initial.peerStartupFacts()?.activity.state, "initial");
  assert.equal(initial.callbackFacts(), null);
  initial.observe(serverRequest("7", SERVER_INPUT_METHODS[0]!));
  assert.equal(initial.peerStartupFacts(), null);
  initial.observe(serverReply("7", SERVER_INPUT_METHODS[0]!));
  assert.ok(initial.peerStartupFacts());
  initial.observe(questionsEvent(A, "question", 1));
  assert.equal(initial.peerStartupFacts(), null);
  initial.observe(replyEvent(A, [{ itemId: "question", index: 0 }]));
  assert.ok(initial.peerStartupFacts());
  for (const event of [stopRequest(A, undefined), lifecycleGap("turn/started", A),
    turnEnded(A, "turn", "failed"), startCandidate(B), work(A, "first")]) {
    const binder = start();
    binder.observe(event);
    assert.equal(binder.peerStartupFacts(), null, event.kind);
  }
  const unverified = attested();
  unverified.observe(initialize());
  unverified.observe(backendInitialize("0.177.1"));
  unverified.observe(startCandidate(A));
  assert.equal(unverified.peerStartupFacts(), null);
});

test("#911: an exact-root elicitation or approval is pending until the TUI's own matched reply; activity, stop, and the snapshot are untouched", () => {
  for (const method of SERVER_INPUT_METHODS) {
    const binder = cbBound();
    binder.observe(turnStarted(A, "turn-1"));
    const delivered: NativeCodexTuiRootFactsSnapshot[] = [];
    binder.watch((snapshot) => delivered.push(snapshot));
    const before = binder.current();
    const facts = { threadId: A, runId: C, activity: busy("turn-1"), userStop: "none" };
    assert.deepEqual(binder.callbackServerInput(), { threadId: A, runId: C, serverInput: "none" }, method);

    binder.observe(serverRequest("srv-1", method));
    const proof = binder.callbackServerInput();
    assert.deepEqual(proof, { threadId: A, runId: C, serverInput: "pending" }, method);
    assert.ok(Object.isFrozen(proof), "an immutable read");
    // Blocking never overwrites factual activity, stop, display, or the queue.
    assert.deepEqual(factsOf(binder), facts, method);
    assert.equal(binder.current(), before, `${method}: the published snapshot object is unchanged`);
    assert.equal(delivered.length, 1, `${method}: only the attach delivery`);

    // Unrelated input never closes it: ordinary input, a foreign request and its
    // own reply, an async reply, an idle status, item traffic, and own work.
    binder.observe({ kind: "ordinary-input", connectionId: C, sequence: nextSequence(), requestIdKind: "native", threadId: A });
    binder.observe(serverRequest("srv-child", COMMAND_APPROVAL, "thread-child"));
    binder.observe(serverReply("srv-child", COMMAND_APPROVAL));
    binder.observe({ kind: "async-question-reply", connectionId: C, sequence: nextSequence(), answers: [{ itemId: "call-q" }], threadId: A, turnId: "turn-1" });
    binder.observe({ kind: "thread-status", connectionId: C, sequence: nextSequence(), threadId: A, status: "idle" });
    binder.observe(item(A, "command", "started", { itemId: "tool-1", turnId: "turn-1" }));
    binder.observe(ownWork(A, "turn-1"));
    assert.equal(serverInputOf(binder), "pending", `${method}: unrelated input never clears it`);

    // The exact reply (same id and method) re-arms.
    binder.observe(serverReply("srv-1", method));
    assert.deepEqual(binder.callbackServerInput(), { threadId: A, runId: C, serverInput: "none" }, method);
    assert.deepEqual(factsOf(binder), facts, method);
  }

  // A reply that carried an error is still the TUI's own answer to that request.
  const declined = cbBound();
  declined.observe(serverRequest("srv-e", ELICITATION));
  declined.observe(serverReply("srv-e", ELICITATION, true));
  assert.equal(serverInputOf(declined), "none");

  // Two open requests: one reply closes only its own.
  const two = cbBound();
  two.observe(serverRequest("srv-1", COMMAND_APPROVAL));
  two.observe(serverRequest("srv-2", FILE_APPROVAL));
  two.observe(serverReply("srv-1", COMMAND_APPROVAL));
  assert.equal(serverInputOf(two), "pending");
  two.observe(serverReply("srv-2", FILE_APPROVAL));
  assert.equal(serverInputOf(two), "none");
});

test("#911: a turn terminal, an interrupt, or positively ordered own work never clears an open root request", () => {
  const binder = cbBound();
  binder.observe(serverRequest("srv-1", ELICITATION));
  binder.observe(turnEnded(A, "turn-1", "completed"));
  binder.observe(stopRequest(A, "turn-2"));
  binder.observe(ownWork(A, "turn-2"));
  binder.observe(turnEnded(A, "turn-2", "interrupted"));
  binder.observe(ownWork(A, "turn-3"));
  assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-3"), userStop: "none" });
  assert.equal(serverInputOf(binder), "pending", "only the matched reply closes it");
  binder.observe(serverReply("srv-1", ELICITATION));
  assert.equal(serverInputOf(binder), "none");
});

test("#911: exact root scoping: an unattributed request counts against the root; another thread's request never does, and its own reply balances", () => {
  const unattributed = cbBound();
  unattributed.observe(serverRequest("srv-1", ELICITATION, null));
  assert.equal(serverInputOf(unattributed), "pending", "it may be the root's");
  unattributed.observe(serverReply("srv-1", ELICITATION));
  assert.equal(serverInputOf(unattributed), "none");

  const foreign = cbBound();
  foreign.observe(serverRequest("srv-child", ELICITATION, "thread-child"));
  foreign.observe(serverRequest("srv-helper", COMMAND_APPROVAL, "thread-helper"));
  assert.equal(serverInputOf(foreign), "none", "another thread's open request never fences this root");
  foreign.observe(serverReply("srv-child", ELICITATION));
  foreign.observe(serverReply("srv-helper", COMMAND_APPROVAL));
  assert.equal(serverInputOf(foreign), "none", "its reply is balanced, not foreign");

  // Evidence before the root exists is attributed at the read, to the CURRENT root.
  const early = attested();
  early.observe(initialize());
  early.observe(serverRequest("srv-a", FILE_APPROVAL, A));
  early.observe(serverRequest("srv-o", FILE_APPROVAL, OTHER));
  early.observe(startCandidate(A));
  assert.equal(early.callbackServerInput(), null, "a candidate is no callback root");
  early.observe(ownWork(A, "turn-1"));
  assert.equal(serverInputOf(early), "pending");
  early.observe(serverReply("srv-a", FILE_APPROVAL));
  assert.equal(serverInputOf(early), "none", "the other thread's open request is not the root's");

  // #839: an in-session successor keeps this generation's open requests, so one
  // naming the successor fences it once it binds.
  const successor = cbBound();
  successor.observe(serverRequest("srv-b", ELICITATION, "thread-b"));
  assert.equal(serverInputOf(successor), "none");
  successor.observe(startCandidate("thread-b"));
  successor.observe(ownWork("thread-b", "turn-b1"));
  assert.equal(successor.callbackFacts()?.threadId, "thread-b");
  assert.equal(serverInputOf(successor), "pending");
  successor.observe(serverReply("srv-b", ELICITATION));
  assert.equal(serverInputOf(successor), "none");
});

test("#911: a duplicate, unbalanced, foreign, unreadable, or over-bound request/reply leaves the root's server input unknown for the generation", () => {
  const cases: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void]> = [
    ["duplicate open id", (b) => {
      b.observe(serverRequest("srv-1", ELICITATION));
      b.observe(serverRequest("srv-1", ELICITATION));
      b.observe(serverReply("srv-1", ELICITATION));
    }],
    ["duplicate open id of another thread", (b) => {
      b.observe(serverRequest("srv-1", COMMAND_APPROVAL, OTHER));
      b.observe(serverRequest("srv-1", COMMAND_APPROVAL, OTHER));
    }],
    ["reply naming no open request", (b) => b.observe(serverReply("srv-unknown", COMMAND_APPROVAL))],
    ["reply naming another method", (b) => {
      b.observe(serverRequest("srv-1", COMMAND_APPROVAL));
      b.observe(serverReply("srv-1", FILE_APPROVAL));
    }],
    ["second reply to a closed request", (b) => {
      b.observe(serverRequest("srv-1", FILE_APPROVAL));
      b.observe(serverReply("srv-1", FILE_APPROVAL));
      b.observe(serverReply("srv-1", FILE_APPROVAL));
    }],
    ["unreadable request id", (b) => b.observe(serverRequest("", ELICITATION))],
    ["unreadable reply id", (b) => b.observe(serverReply("", ELICITATION))],
    ["method outside the closed set", (b) => b.observe(serverRequest("srv-1", "item/tool/call" as never))],
    ["more open requests than the bound retains", (b) => {
      for (let index = 0; index < 33; index += 1) b.observe(serverRequest(`srv-${index}`, COMMAND_APPROVAL, OTHER));
    }],
  ];
  for (const [label, flow] of cases) {
    const binder = cbBound();
    flow(binder);
    assert.deepEqual(binder.callbackServerInput(), { threadId: A, runId: C, serverInput: "unknown" }, label);
    assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-1"), userStop: "none" },
      `${label}: activity and stop are untouched`);
    // Nothing within the generation proves the balance again.
    binder.observe(serverRequest("srv-late", ELICITATION));
    binder.observe(serverReply("srv-late", ELICITATION));
    binder.observe(turnEnded(A, "turn-1"));
    binder.observe(ownWork(A, "turn-2"));
    assert.equal(serverInputOf(binder), "unknown", `${label}: sticky for the generation`);
  }

  // Exactly the bound is still balanced and provable.
  const full = cbBound();
  for (let index = 0; index < 32; index += 1) full.observe(serverRequest(`srv-${index}`, COMMAND_APPROVAL, OTHER));
  assert.equal(serverInputOf(full), "none");
});

test("#911: metadata loss or withdrawal leaves no server input proof at all", () => {
  const lost = cbBound();
  lost.observe(serverRequest("srv-1", ELICITATION));
  lost.observe({ kind: "metadata-unavailable", connectionId: C, sequence: nextSequence(), scope: "message", reason: "correlation-overflow" });
  assert.equal(lost.callbackServerInput(), null);
  assert.equal(lost.callbackFacts(), null);
  lost.observe(serverReply("srv-1", ELICITATION));
  assert.equal(lost.callbackServerInput(), null, "a withdrawn source never revives");

  const foreignGeneration = cbBound();
  foreignGeneration.observe(serverReply("srv-1", ELICITATION, false, C2));
  assert.equal(foreignGeneration.callbackServerInput(), null, "another generation's traffic withdraws");

  const empty = createNativeCodexTuiRootFactsBinder();
  assert.equal(empty.callbackServerInput(), null);
});

test("#911: unresolved server input survives a recoverable close as scoped callback-only uncertainty: own work, a stop's recovery, and a matched reply to a new request never close it", () => {
  for (const [label, threadId] of [["root", A], ["unattributed", null], ["another thread", OTHER]] as const) {
    // Another thread's attributable doubt never fences this root; the root's own
    // or an unattributable doubt does, for good on this owned backend.
    const expected = label === "another thread" ? "none" : "unknown";
    const binder = idleBound();
    binder.observe({ kind: "input-request", connectionId: C, sequence: rcNext(C), requestId: "srv-1", method: ELICITATION, ...(threadId === null ? {} : { threadId }) });
    // Even if the relay attested the close (it never should with an unanswered request).
    binder.observe(closedComplete(C));
    reprove(binder, C2);
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "unknown" },
      `${label}: Ready display recovers, stop knowledge does not`);
    assert.equal(binder.current().asyncInput, "none", `${label}: the published queue is untouched`);
    assert.deepEqual(binder.callbackServerInput(), { threadId: A, runId: C2, serverInput: expected },
      `${label}: the reconnect itself proves no closure`);
    // The closed generation's request id is not this generation's: its late
    // reply is ignored and closes nothing.
    binder.observe({ kind: "input-response", connectionId: C, sequence: rcNext(C), requestId: "srv-1", method: ELICITATION, hasError: false });
    assert.equal(serverInputOf(binder), expected, `${label}: a late reply on the closed generation closes nothing`);
    // Exact accepted own work restores activity and stop knowledge as before...
    binder.observe(rc.work(C2, A, "turn-2"));
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" }, label);
    assert.equal(serverInputOf(binder), expected, `${label}: own work is no closure proof`);
    // ...and so does a user stop's recovery through newer own work.
    binder.observe(rc.interrupt(C2, A, "turn-2"));
    assert.equal(binder.callbackFacts()?.userStop, "stopped", label);
    binder.observe(idleRc.terminal(C2, A, "turn-2", "interrupted"));
    binder.observe(rc.work(C2, A, "turn-3"));
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-3"), userStop: "none" }, label);
    assert.equal(serverInputOf(binder), expected, `${label}: a stop's recovery is no closure proof`);
    // A balanced request/reply of the new generation is that request's closure only.
    binder.observe({ kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "srv-2", method: FILE_APPROVAL, threadId: A });
    assert.equal(serverInputOf(binder), label === "another thread" ? "pending" : "unknown", label);
    binder.observe({ kind: "input-response", connectionId: C2, sequence: rcNext(C2), requestId: "srv-2", method: FILE_APPROVAL, hasError: false });
    assert.equal(serverInputOf(binder), expected, `${label}: a matched reply to a new request never closes the old one`);
    // A same-id reply on the new generation correlates nothing: it is unbalanced.
    binder.observe({ kind: "input-response", connectionId: C2, sequence: rcNext(C2), requestId: "srv-1", method: ELICITATION, hasError: false });
    assert.equal(serverInputOf(binder), "unknown", `${label}: a reply naming no open request of this generation`);
    assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-3"), userStop: "none" },
      `${label}: activity and stop facts stay independent of the fence`);
  }

  // A second recoverable close keeps the first close's root doubt: a later
  // generation's balanced traffic and reconnect never retire it.
  const twice = idleBound();
  twice.observe({ kind: "input-request", connectionId: C, sequence: rcNext(C), requestId: "srv-1", method: COMMAND_APPROVAL, threadId: A });
  twice.observe(closedComplete(C));
  reprove(twice, C2);
  twice.observe({ kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "srv-2", method: COMMAND_APPROVAL, threadId: A });
  twice.observe({ kind: "input-response", connectionId: C2, sequence: rcNext(C2), requestId: "srv-2", method: COMMAND_APPROVAL, hasError: false });
  twice.observe(closedComplete(C2));
  reprove(twice, C3);
  assert.equal(twice.callbackFacts()?.runId, C3);
  assert.equal(serverInputOf(twice), "unknown", "the earlier generation's doubt crosses every later reconnect");

  // Another thread's doubts stay scoped while they fit the bound; one more
  // distinct thread than it retains fences every root, also for good.
  const scoped = idleBound();
  for (let index = 0; index < 32; index += 1) {
    scoped.observe({ kind: "input-request", connectionId: C, sequence: rcNext(C), requestId: `srv-${index}`, method: COMMAND_APPROVAL, threadId: `thread-o${index}` });
  }
  scoped.observe(closedComplete(C));
  reprove(scoped, C2);
  assert.equal(serverInputOf(scoped), "none", "exactly the bound of other threads never fences this root");
  scoped.observe({ kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "srv-o0", method: COMMAND_APPROVAL, threadId: "thread-o0" });
  scoped.observe(closedComplete(C2));
  reprove(scoped, C3);
  assert.equal(serverInputOf(scoped), "none", "a thread already retained adds nothing");
  scoped.observe({ kind: "input-request", connectionId: C3, sequence: rcNext(C3), requestId: "srv-x", method: COMMAND_APPROVAL, threadId: "thread-x" });
  scoped.observe(closedComplete(C3));
  const C4 = "connection-four";
  reprove(scoped, C4);
  assert.equal(scoped.callbackFacts()?.runId, C4);
  assert.equal(serverInputOf(scoped), "unknown", "overflow is unattributable: every root is fenced");

  // A balanced generation still carries attested continuity exactly as before.
  const balanced = idleBound();
  balanced.observe({ kind: "input-request", connectionId: C, sequence: rcNext(C), requestId: "srv-1", method: COMMAND_APPROVAL, threadId: A });
  balanced.observe({ kind: "input-response", connectionId: C, sequence: rcNext(C), requestId: "srv-1", method: COMMAND_APPROVAL, hasError: false });
  balanced.observe(closedComplete(C));
  reprove(balanced, C2);
  assert.deepEqual(balanced.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" });
  assert.equal(serverInputOf(balanced), "none");

  // A request the new generation itself sees before its anchor fences the root.
  const fresh = idleBound();
  fresh.observe(closedComplete(C));
  reprove(fresh, C2, () => fresh.observe({ kind: "input-request", connectionId: C2, sequence: rcNext(C2), requestId: "srv-2", method: FILE_APPROVAL, threadId: A }));
  assert.equal(serverInputOf(fresh), "pending");
  assert.equal(fresh.callbackFacts()?.userStop, "unknown", "and voids the carried no-stop proof as before");
});

test("#911: the relay's payload-free input uncertainty leaves the root's server input unknown for the generation and survives reconnect without changing attested no-stop continuity", () => {
  const reasons = ["request-uncorrelated", "request-ambiguous", "reply-malformed", "reply-unmatched"] as const;
  for (const reason of reasons) {
    const binder = cbBound();
    binder.observe(turnStarted(A, "turn-1"));
    const before = binder.current();
    binder.observe({ kind: "input-uncertain", connectionId: C, sequence: nextSequence(), reason });
    assert.deepEqual(binder.callbackServerInput(), { threadId: A, runId: C, serverInput: "unknown" }, reason);
    assert.deepEqual(factsOf(binder), { threadId: A, runId: C, activity: busy("turn-1"), userStop: "none" }, `${reason}: facts untouched`);
    assert.equal(binder.current(), before, `${reason}: snapshot untouched`);
    binder.observe(serverRequest("srv-1", ELICITATION));
    binder.observe(serverReply("srv-1", ELICITATION));
    binder.observe(turnEnded(A, "turn-1"));
    binder.observe(ownWork(A, "turn-2"));
    assert.equal(serverInputOf(binder), "unknown", `${reason}: sticky for the generation`);
  }

  // A duplicate reply after a drained answer leaves the relay quiescent, so its
  // close stays attested: exact idle recovery restores no-stop as before, while
  // the unproved balance still fences the callback.
  const closing = idleBound();
  closing.observe({ kind: "input-uncertain", connectionId: C, sequence: rcNext(C), reason: "reply-unmatched" });
  closing.observe(closedComplete(C));
  reprove(closing, C2);
  assert.deepEqual(closing.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" },
    "callback-only uncertainty never changes the attested stop fact");
  assert.equal(serverInputOf(closing), "unknown", "the closed generation's doubt survives the reconnect");
  closing.observe(rc.work(C2, A, "turn-2"));
  assert.deepEqual(closing.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  assert.equal(serverInputOf(closing), "unknown", "own work does not prove approval closure");

  // A request still open at an attested close still never carries no-stop.
  const open = idleBound();
  open.observe({ kind: "input-request", connectionId: C, sequence: rcNext(C), requestId: "srv-1", method: ELICITATION, threadId: OTHER });
  open.observe(closedComplete(C));
  reprove(open, C2);
  assert.deepEqual(open.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "unknown" });
  assert.equal(serverInputOf(open), "none", "another thread's open request still never fences this root");

  // Callback-only: before the anchor it fences callbacks without defeating the
  // carried idle proof (display and stop facts are independent of it).
  const reconnecting = idleBound();
  reconnecting.observe(closedComplete(C));
  reprove(reconnecting, C2, () => reconnecting.observe({ kind: "input-uncertain", connectionId: C2, sequence: rcNext(C2), reason: "reply-unmatched" }));
  assert.deepEqual(reconnecting.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" });
  assert.equal(reconnecting.current().asyncInput, "none");
  assert.equal(serverInputOf(reconnecting), "unknown");

  // After the anchor it never revokes the restored no-stop proof or the snapshot.
  const recovered = idleBound();
  recovered.observe(closedComplete(C));
  reprove(recovered, C2);
  const before = recovered.current();
  recovered.observe({ kind: "input-uncertain", connectionId: C2, sequence: rcNext(C2), reason: "reply-unmatched" });
  assert.equal(recovered.current(), before);
  assert.equal(recovered.callbackFacts()?.userStop, "none");
  assert.equal(serverInputOf(recovered), "unknown");
});

/** #911: a typed server request on the reconnect order (the relay always supplies the id type). */
function typedRequest(
  connectionId: string, requestId: string, requestIdType: "number" | "string", method: InputMethod, threadId: string | null,
): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "input-request", connectionId, sequence: rcNext(connectionId), requestId, requestIdType, method,
    ...(threadId === null ? {} : { threadId }),
  };
}

function typedReply(connectionId: string, requestId: string, requestIdType: "number" | "string", method: InputMethod): NativeCodexTuiRelayMetadataEvent {
  return { kind: "input-response", connectionId, sequence: rcNext(connectionId), requestId, requestIdType, method, hasError: false };
}

/** The relay's live reply projection: scanned, its backend write not yet complete. */
function scannedReply(
  connectionId: string, requestId: string, requestIdType: "number" | "string", method: InputMethod,
): NativeCodexTuiRelayMetadataEvent & { readonly sequence: number } {
  return {
    kind: "input-response", connectionId, sequence: rcNext(connectionId), forwardingPending: true, requestId, requestIdType, method,
    hasError: false,
  };
}

/** The relay's receipt that every reply scanned through `replyThrough` reached the backend. */
function forwardedThrough(connectionId: string, replyThrough: number): NativeCodexTuiRelayMetadataEvent {
  return { kind: "input-responses-forwarded", connectionId, sequence: rcNext(connectionId), replyThrough };
}

/** #911: the relay's malformed reply to the one open request it matched, naming that request's correlation. */
function malformedReply(
  connectionId: string, requestId: string, requestIdType: "number" | "string", method: InputMethod,
): NativeCodexTuiRelayMetadataEvent {
  return { kind: "input-uncertain", connectionId, sequence: rcNext(connectionId), reason: "reply-malformed", requestId, requestIdType, method };
}

/** A recoverable close whose relay could not prove every scanned byte reached its peer. */
const closedDropped = (connectionId: string): NativeCodexTuiRelayMetadataEvent => ({
  kind: "generation-closed", connectionId, sequence: rcNext(connectionId), reason: "client-closed", forwardingIncomplete: true,
});

test("#911: a scanned reply stays pending until the relay acknowledges its backend write; an unacknowledged reply keeps its thread unproved across reconnect, own work, and a stop's recovery", () => {
  for (const [label, threadId] of [["root", A], ["unattributed", null], ["another thread", OTHER]] as const) {
    const expected = label === "another thread" ? "none" : "unknown";
    for (const close of [closedDropped, (connectionId: string) => rc.closed(connectionId)]) {
      const binder = idleBound();
      binder.observe(typedRequest(C, "srv-1", "string", FILE_APPROVAL, threadId));
      binder.observe(scannedReply(C, "srv-1", "string", FILE_APPROVAL));
      assert.equal(serverInputOf(binder), label === "another thread" ? "none" : "pending",
        `${label}: a scanned reply is not yet a closure`);
      // The close comes before any receipt: the reply may never have reached the backend.
      binder.observe(close(C));
      reprove(binder, C2);
      assert.equal(binder.callbackFacts()?.userStop, "unknown", label);
      assert.deepEqual(binder.callbackServerInput(), { threadId: A, runId: C2, serverInput: expected }, label);
      binder.observe(rc.work(C2, A, "turn-2"));
      assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" }, label);
      assert.equal(serverInputOf(binder), expected, `${label}: own work proves no forwarding`);
      binder.observe(rc.interrupt(C2, A, "turn-2"));
      binder.observe(idleRc.terminal(C2, A, "turn-2", "interrupted"));
      binder.observe(rc.work(C2, A, "turn-3"));
      assert.deepEqual(binder.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-3"), userStop: "none" }, label);
      // A new generation's acknowledged reply proves nothing about the old one.
      binder.observe(typedRequest(C2, "srv-2", "string", FILE_APPROVAL, A));
      const reply = scannedReply(C2, "srv-2", "string", FILE_APPROVAL);
      binder.observe(reply);
      binder.observe(forwardedThrough(C2, reply.sequence));
      assert.equal(serverInputOf(binder), expected, `${label}: a new generation's matched reply proves nothing about the old one`);
    }
  }

  // Live: only a receipt covering the reply's own scan closes it.
  const live = idleBound();
  live.observe(typedRequest(C, "srv-1", "string", FILE_APPROVAL, A));
  live.observe(typedRequest(C, "srv-2", "string", COMMAND_APPROVAL, A));
  const first = scannedReply(C, "srv-1", "string", FILE_APPROVAL);
  live.observe(first);
  live.observe(forwardedThrough(C, first.sequence - 1));
  assert.equal(serverInputOf(live), "pending", "a receipt before the reply's scan covers nothing");
  const second = scannedReply(C, "srv-2", "string", COMMAND_APPROVAL);
  live.observe(second);
  live.observe(forwardedThrough(C, first.sequence));
  assert.equal(serverInputOf(live), "pending", "the later reply is still in flight");
  live.observe({ kind: "input-responses-forwarded", connectionId: C, sequence: rcNext(C), replyThrough: Number.MAX_SAFE_INTEGER });
  assert.equal(serverInputOf(live), "pending", "a receipt naming a later sequence proves nothing");
  live.observe(forwardedThrough(C, second.sequence));
  assert.deepEqual(live.callbackServerInput(), { threadId: A, runId: C, serverInput: "none" });
  assert.deepEqual(live.callbackFacts(), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" }, "facts untouched");

  // A second reply to a request already scanned is unbalanced.
  const twice = idleBound();
  twice.observe(typedRequest(C, "srv-1", "string", FILE_APPROVAL, OTHER));
  twice.observe(scannedReply(C, "srv-1", "string", FILE_APPROVAL));
  twice.observe(scannedReply(C, "srv-1", "string", FILE_APPROVAL));
  assert.equal(serverInputOf(twice), "unknown");

  // Positive controls: an acknowledged reply carries nothing across an attested
  // close, a plain close, or a close that dropped other bytes.
  const attested = idleBound();
  attested.observe(typedRequest(C, "srv-1", "string", FILE_APPROVAL, A));
  const attestedReply = scannedReply(C, "srv-1", "string", FILE_APPROVAL);
  attested.observe(attestedReply);
  attested.observe(forwardedThrough(C, attestedReply.sequence));
  attested.observe(closedComplete(C));
  reprove(attested, C2);
  assert.deepEqual(attested.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" });
  assert.deepEqual(attested.callbackServerInput(), { threadId: A, runId: C2, serverInput: "none" });

  const plain = idleBound();
  plain.observe(typedRequest(C, "srv-1", "string", FILE_APPROVAL, A));
  const plainReply = scannedReply(C, "srv-1", "string", FILE_APPROVAL);
  plain.observe(plainReply);
  plain.observe(forwardedThrough(C, plainReply.sequence));
  plain.observe(rc.closed(C));
  reprove(plain, C2);
  assert.deepEqual(plain.callbackFacts(), RECOVERED_IDLE_FACTS);
  plain.observe(rc.work(C2, A, "turn-2"));
  assert.deepEqual(plain.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  assert.equal(serverInputOf(plain), "none", "an acknowledged reply leaves nothing behind");

  // Mixed: the root approval drained, then an unrelated write was dropped.
  const mixed = idleBound();
  mixed.observe(typedRequest(C, "srv-1", "string", FILE_APPROVAL, A));
  const mixedReply = scannedReply(C, "srv-1", "string", FILE_APPROVAL);
  mixed.observe(mixedReply);
  mixed.observe(forwardedThrough(C, mixedReply.sequence));
  assert.equal(serverInputOf(mixed), "none");
  mixed.observe(closedDropped(C));
  reprove(mixed, C2);
  assert.deepEqual(mixed.callbackFacts(), { threadId: A, runId: C2, activity: UNKNOWN, userStop: "unknown" },
    "the dropped write still voids display continuity and keeps the gap's stop");
  mixed.observe(rc.work(C2, A, "turn-2"));
  assert.deepEqual(mixed.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  assert.deepEqual(mixed.callbackServerInput(), { threadId: A, runId: C2, serverInput: "none" },
    "an acknowledged approval is never re-fenced by an unrelated dropped write");

  // A dropped-bytes close with no reply on it fences nothing either.
  const quiet = idleBound();
  quiet.observe(closedDropped(C));
  reprove(quiet, C2);
  assert.equal(serverInputOf(quiet), "none");
});

test("#911: a malformed reply to the matched open request keeps that request's own thread unproved; another thread's never fences the root", () => {
  // Another thread's request: the root stays clear, live and across reconnect.
  const other = idleBound();
  other.observe(typedRequest(C, "41", "number", COMMAND_APPROVAL, OTHER));
  other.observe(malformedReply(C, "41", "number", COMMAND_APPROVAL));
  assert.equal(serverInputOf(other), "none", "another thread's malformed reply never fences the root");
  other.observe(closedComplete(C));
  reprove(other, C2);
  assert.deepEqual(other.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" });
  assert.equal(serverInputOf(other), "none");

  // ...but that thread itself stays fenced once it is the root (#839 successor).
  const successor = cbBound();
  successor.observe({ ...serverRequest("41", COMMAND_APPROVAL, "thread-b"), requestIdType: "number" } as NativeCodexTuiRelayMetadataEvent);
  successor.observe({
    kind: "input-uncertain", connectionId: C, sequence: nextSequence(), reason: "reply-malformed",
    requestId: "41", requestIdType: "number", method: COMMAND_APPROVAL,
  });
  assert.equal(serverInputOf(successor), "none");
  successor.observe(startCandidate("thread-b"));
  successor.observe(ownWork("thread-b", "turn-b1"));
  assert.equal(successor.callbackFacts()?.threadId, "thread-b");
  assert.equal(serverInputOf(successor), "unknown", "the affected thread remains fenced");

  // The root's own request: unknown for good, across reconnect and own work.
  const root = idleBound();
  root.observe(typedRequest(C, "41", "number", ELICITATION, A));
  root.observe(malformedReply(C, "41", "number", ELICITATION));
  assert.deepEqual(root.callbackFacts(), { threadId: A, runId: C, activity: idle("turn-1"), userStop: "none" }, "facts untouched");
  assert.equal(serverInputOf(root), "unknown");
  root.observe(closedComplete(C));
  reprove(root, C2);
  root.observe(rc.work(C2, A, "turn-2"));
  assert.deepEqual(root.callbackFacts(), { threadId: A, runId: C2, activity: busy("turn-2"), userStop: "none" });
  assert.equal(serverInputOf(root), "unknown");

  // Unattributable or uncorrelated malformed replies fence every root.
  const cases: ReadonlyArray<readonly [string, (b: NativeCodexTuiRootFactsBinder) => void]> = [
    ["request naming no thread", (b) => {
      b.observe(typedRequest(C, "41", "number", COMMAND_APPROVAL, null));
      b.observe(malformedReply(C, "41", "number", COMMAND_APPROVAL));
    }],
    ["no open request of that id", (b) => b.observe(malformedReply(C, "41", "number", COMMAND_APPROVAL))],
    ["another method", (b) => {
      b.observe(typedRequest(C, "41", "number", COMMAND_APPROVAL, OTHER));
      b.observe(malformedReply(C, "41", "number", FILE_APPROVAL));
    }],
    ["another id type", (b) => {
      b.observe(typedRequest(C, "41", "number", COMMAND_APPROVAL, OTHER));
      b.observe(malformedReply(C, "41", "string", COMMAND_APPROVAL));
    }],
    ["no correlation", (b) => {
      b.observe(typedRequest(C, "41", "number", COMMAND_APPROVAL, OTHER));
      b.observe({ kind: "input-uncertain", connectionId: C, sequence: rcNext(C), reason: "reply-malformed" });
    }],
  ];
  for (const [label, flow] of cases) {
    const binder = idleBound();
    flow(binder);
    assert.equal(serverInputOf(binder), "unknown", label);
  }
});

test("#911: a numeric and a string request id with the same text are two requests, each closed only by its own reply", () => {
  // Concurrent approvals on other threads, both answered before reconnect: clear.
  const others = idleBound();
  others.observe(typedRequest(C, "7", "number", COMMAND_APPROVAL, OTHER));
  others.observe(typedRequest(C, "7", "string", FILE_APPROVAL, "thread-helper"));
  others.observe(typedReply(C, "7", "number", COMMAND_APPROVAL));
  others.observe(typedReply(C, "7", "string", FILE_APPROVAL));
  assert.equal(serverInputOf(others), "none", "neither is a duplicate of the other");
  others.observe(closedComplete(C));
  reprove(others, C2);
  assert.deepEqual(others.callbackFacts(), { threadId: A, runId: C2, activity: idle("turn-1"), userStop: "none" });
  assert.deepEqual(others.callbackServerInput(), { threadId: A, runId: C2, serverInput: "none" });

  // The root's numeric request is not closed by the other thread's string reply.
  const scoped = cbBound();
  scoped.observe({ ...serverRequest("7", COMMAND_APPROVAL, A), requestIdType: "number" } as NativeCodexTuiRelayMetadataEvent);
  scoped.observe({ ...serverRequest("7", COMMAND_APPROVAL, OTHER), requestIdType: "string" } as NativeCodexTuiRelayMetadataEvent);
  scoped.observe({ ...serverReply("7", COMMAND_APPROVAL), requestIdType: "string" } as NativeCodexTuiRelayMetadataEvent);
  assert.equal(serverInputOf(scoped), "pending");
  scoped.observe({ ...serverReply("7", COMMAND_APPROVAL), requestIdType: "number" } as NativeCodexTuiRelayMetadataEvent);
  assert.equal(serverInputOf(scoped), "none");

  // A reply of the other id type, or an unreadable type, is unbalanced.
  const mismatched = cbBound();
  mismatched.observe({ ...serverRequest("7", COMMAND_APPROVAL, OTHER), requestIdType: "number" } as NativeCodexTuiRelayMetadataEvent);
  mismatched.observe({ ...serverReply("7", COMMAND_APPROVAL), requestIdType: "string" } as NativeCodexTuiRelayMetadataEvent);
  assert.equal(serverInputOf(mismatched), "unknown");
  const unreadable = cbBound();
  unreadable.observe({ ...serverRequest("7", COMMAND_APPROVAL, OTHER), requestIdType: "bigint" } as unknown as NativeCodexTuiRelayMetadataEvent);
  assert.equal(serverInputOf(unreadable), "unknown");
});
