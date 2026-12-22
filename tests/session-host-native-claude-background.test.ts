/**
 * Focused tests for the bounded native Claude background membership ledger.
 *
 * The ledger is the counter core behind exact LIVE background counts: a known
 * fresh owned-run baseline plus positively observed launch/settle edges and
 * complete root membership snapshots. These tests pin the exact-count path, the
 * idempotence of duplicate and reversed edges, replay protection that survives
 * a resync, scope fencing between an old run and a later one, the withdrawal
 * rules that keep a genuine coverage hole from becoming a fabricated zero, the
 * bounded settled-id memory that keeps a long run exact instead of permanently
 * unknown, and the absence of any provider content in ledger state.
 *
 * No provider process, transcript, filesystem, network, or model call is used.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS,
  MAX_NATIVE_CLAUDE_BACKGROUND_MEMBER_ID_BYTES,
  MAX_NATIVE_CLAUDE_BACKGROUND_TOMBSTONES,
  NativeClaudeBackgroundLedger,
  countNativeClaudeBackgroundMembers,
  isNativeClaudeBackgroundKind,
  readNativeClaudeBackgroundLaunch,
  readNativeClaudeBackgroundMembers,
} from "../src/session-host/native-claude-background";

const SCOPE = "owned-run-1";
const SCOPE_B = "owned-run-2";
// The shape the installed provider actually issues (Fw/Y1): a one-character
// type prefix plus 8 base36 characters.
const SHELL_A = "b8k3n1p4q";
const SHELL_B = "b0zzzzzzzz";
const TASK_A = "a1a2b3c4d";

function freshLedger(scopeToken = SCOPE): NativeClaudeBackgroundLedger {
  const ledger = new NativeClaudeBackgroundLedger();
  const outcome = ledger.initializeFreshOwnedRun(scopeToken);
  assert.equal(outcome.outcome, "applied");
  assert.deepEqual(outcome.counts, { tasks: 0, shells: 0 });
  return ledger;
}

test("no scope means no claim: edges before any baseline publish nothing", () => {
  const ledger = new NativeClaudeBackgroundLedger();
  assert.deepEqual(ledger.snapshot(), {
    scopeToken: null,
    membershipKnown: false,
    needsResync: false,
    counts: null,
    members: [],
  });
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }), {
    outcome: "ignored",
    reason: "unbound-scope",
    counts: null,
  });
  assert.deepEqual(ledger.observeSettled(SCOPE, SHELL_A), {
    outcome: "ignored",
    reason: "unbound-scope",
    counts: null,
  });
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []), {
    outcome: "ignored",
    reason: "unbound-scope",
    counts: null,
  });
  assert.deepEqual(ledger.noteCoverageGap(SCOPE), {
    outcome: "ignored",
    reason: "unbound-scope",
    counts: null,
  });
  assert.equal(ledger.counts(), null);
});

test("a fresh owned run is a positively known empty baseline, never an assumed zero", () => {
  const ledger = new NativeClaudeBackgroundLedger();
  const outcome = ledger.initializeFreshOwnedRun(SCOPE);
  assert.deepEqual(outcome, {
    outcome: "applied",
    reason: "fresh-owned-run",
    counts: { tasks: 0, shells: 0 },
  });
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.scopeToken, SCOPE);
  assert.equal(snapshot.membershipKnown, true);
  assert.equal(snapshot.needsResync, false);
  assert.deepEqual(snapshot.counts, { tasks: 0, shells: 0 });

  // A malformed scope token never establishes (or replaces) a baseline.
  const other = new NativeClaudeBackgroundLedger();
  assert.equal(other.initializeFreshOwnedRun("").outcome, "ignored");
  assert.equal(other.initializeFreshOwnedRun(42).reason, "malformed-scope-token");
  assert.equal(other.initializeFreshOwnedRun("x\u0000\u001b[7my".repeat(200)).reason, "malformed-scope-token");
  assert.equal(other.snapshot().scopeToken, null);
  // A control character is not an opaque token.
  assert.equal(other.initializeFreshOwnedRun("bad\u0001id").reason, "malformed-scope-token");
  assert.equal(other.snapshot().scopeToken, null);
});

test("initialization cannot overwrite an established baseline or a live run", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });

  // The same token again is an idempotent no-op, not a reset to 0/0.
  assert.deepEqual(ledger.initializeFreshOwnedRun(SCOPE), {
    outcome: "ignored",
    reason: "duplicate-init",
    counts: { tasks: 0, shells: 1 },
  });
  // A foreign token is refused while a run is bound: no fabricated empty census.
  assert.deepEqual(ledger.initializeFreshOwnedRun(SCOPE_B), {
    outcome: "ignored",
    reason: "scope-bound",
    counts: { tasks: 0, shells: 1 },
  });
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 1 });
  assert.equal(ledger.snapshot().scopeToken, SCOPE);

  // Retirement is the explicit lifecycle transition a new baseline requires.
  assert.equal(ledger.retireScope(SCOPE).scopeToken, null);
  assert.deepEqual(ledger.initializeFreshOwnedRun(SCOPE_B).counts, { tasks: 0, shells: 0 });
});

test("launch edges on a known baseline keep exact task and shell counts, then settle back to zero", () => {
  const ledger = freshLedger();

  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }), {
    outcome: "applied",
    reason: "launch-observed",
    counts: { tasks: 0, shells: 1 },
  });
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" }), {
    outcome: "applied",
    reason: "launch-observed",
    counts: { tasks: 1, shells: 1 },
  });
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_B, kind: "shell" }), {
    outcome: "applied",
    reason: "launch-observed",
    counts: { tasks: 1, shells: 2 },
  });
  assert.deepEqual(ledger.counts(), { tasks: 1, shells: 2 });

  // Settling in any order stays exact, and the last member leaving is a real 0.
  assert.deepEqual(ledger.observeSettled(SCOPE, TASK_A), {
    outcome: "applied",
    reason: "settle-observed",
    counts: { tasks: 0, shells: 2 },
  });
  assert.deepEqual(ledger.observeSettled(SCOPE, SHELL_B), {
    outcome: "applied",
    reason: "settle-observed",
    counts: { tasks: 0, shells: 1 },
  });
  assert.deepEqual(ledger.observeSettled(SCOPE, SHELL_A), {
    outcome: "applied",
    reason: "settle-observed",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.snapshot().members, []);
  assert.equal(ledger.snapshot().needsResync, false);
});

test("duplicate and reversed edges are idempotent and never resurrect settled work", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });

  const duplicate = ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  assert.equal(duplicate.outcome, "ignored");
  assert.equal(duplicate.reason, "duplicate-start");
  assert.deepEqual(duplicate.counts, { tasks: 0, shells: 1 });

  assert.deepEqual(ledger.observeSettled(SCOPE, SHELL_A), {
    outcome: "applied",
    reason: "settle-observed",
    counts: { tasks: 0, shells: 0 },
  });
  // A replayed settle is not news.
  assert.equal(ledger.observeSettled(SCOPE, SHELL_A).reason, "duplicate-settle");
  // A delayed start edge for finished work cannot resurrect it.
  const resurrect = ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  assert.equal(resurrect.outcome, "ignored");
  assert.equal(resurrect.reason, "late-start-after-settle");
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });

  // Reversed delivery: work that ended before its launch arrived counts for nothing.
  assert.deepEqual(ledger.observeSettled(SCOPE, "b11111111"), {
    outcome: "applied",
    reason: "settle-unobserved",
    counts: { tasks: 0, shells: 0 },
  });
  assert.equal(ledger.observeStarted(SCOPE, { id: "b11111111", kind: "shell" }).reason, "late-start-after-settle");
  ledger.noteCoverageGap(SCOPE);
  assert.equal(ledger.snapshot().membershipKnown, false);
  assert.equal(ledger.snapshot().needsResync, true);
  // Edges alone cannot rebuild a withdrawn census.
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: "b22222222", kind: "shell" }), {
    outcome: "tracked",
    reason: "launch-observed",
    counts: null,
  });
  assert.equal(ledger.counts(), null);
  // Only a complete membership snapshot recovers it, and it outranks the
  // settle memory: the provider states the current set outright.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [
    { id: "b22222222", kind: "shell" },
    { id: SHELL_A, kind: "shell" },
  ]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 0, shells: 2 },
  });
});

test("replay protection survives a resync: delayed starts and completions after a snapshot", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeSettled(SCOPE, SHELL_A);

  // An empty root snapshot must not erase the protection A already earned.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []), {
    outcome: "applied",
    reason: "root-snapshot-empty",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }), {
    outcome: "ignored",
    reason: "late-start-after-settle",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });

  // A member the snapshot dropped settled, so its later completion is a replay,
  // not an unobserved hole: healthy counts stay exact instead of withdrawing.
  const other = freshLedger();
  other.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  other.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
  assert.deepEqual(other.applyCompleteSnapshot(SCOPE, [{ id: TASK_A, kind: "task" }]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 1, shells: 0 },
  });
  assert.deepEqual(other.observeSettled(SCOPE, SHELL_A), {
    outcome: "ignored",
    reason: "duplicate-settle",
    counts: { tasks: 1, shells: 0 },
  });
  assert.deepEqual(other.counts(), { tasks: 1, shells: 0 });
  assert.equal(other.snapshot().needsResync, false);

  // A snapshot that positively lists an id outranks the memory and reactivates
  // it, and the reactivated id is then settleable normally.
  assert.deepEqual(other.applyCompleteSnapshot(SCOPE, [
    { id: TASK_A, kind: "task" },
    { id: SHELL_A, kind: "shell" },
  ]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 1, shells: 1 },
  });
  assert.deepEqual(other.observeSettled(SCOPE, SHELL_A), {
    outcome: "applied",
    reason: "settle-observed",
    counts: { tasks: 1, shells: 0 },
  });
});

test("an unobserved launch's completion retains bounded replay protection across resync", () => {
  const ledger = freshLedger();
  // Reversed delivery: the completion arrives with no launch edge, and is remembered.
  assert.equal(ledger.observeSettled(SCOPE, SHELL_A).reason, "settle-unobserved");
  assert.equal(ledger.observeSettled(SCOPE, SHELL_A).reason, "duplicate-settle");
  assert.equal(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }).reason,
    "late-start-after-settle");
  // A resync must not launder that protection away.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []).counts, { tasks: 0, shells: 0 });
  assert.equal(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }).reason,
    "late-start-after-settle");
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });

  // The same memory is bounded here too: an unremembered completion keeps its
  // replay protection while the memory holds it, and the census recovers from a
  // complete root snapshot instead of staying closed for the rest of the run.
  const bounded = freshLedger();
  for (let index = 0; index < MAX_NATIVE_CLAUDE_BACKGROUND_TOMBSTONES; index += 1) {
    assert.equal(bounded.observeSettled(SCOPE, `b${index}`).reason, "settle-unobserved");
  }
  // One more makes room for itself, and the counts never stop being exact.
  assert.equal(bounded.observeSettled(SCOPE, "boverflow").reason, "settle-unobserved");
  assert.deepEqual(bounded.counts(), { tasks: 0, shells: 0 });
  bounded.noteCoverageGap(SCOPE);
  // Edges alone cannot rebuild the census; the provider's whole set can.
  assert.equal(bounded.observeStarted(SCOPE, { id: "bnew00000", kind: "shell" }).outcome, "tracked");
  assert.equal(bounded.counts(), null);
  assert.deepEqual(bounded.applyCompleteSnapshot(SCOPE, [{ id: "bnew00000", kind: "shell" }]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 0, shells: 1 },
  });
  assert.equal(bounded.snapshot().needsResync, false);
  assert.deepEqual(bounded.applyCompleteSnapshot(SCOPE, []).counts, { tasks: 0, shells: 0 });
});

test("a complete root membership snapshot replaces membership exactly, including a real empty set", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });

  // Mixed kinds: the provider's own labels collapse to task/shell counts.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [
    { id: TASK_A, kind: "task" },
    { id: "m77777777", kind: "task" },
    { id: SHELL_A, kind: "shell" },
  ]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 2, shells: 1 },
  });
  assert.deepEqual(ledger.snapshot().members, [
    { id: SHELL_A, kind: "shell" },
    { id: TASK_A, kind: "task" },
    { id: "m77777777", kind: "task" },
  ]);

  // The same snapshot again is a consistent, non-claiming repeat.
  const repeat = ledger.applyCompleteSnapshot(SCOPE, [
    { id: TASK_A, kind: "task" },
    { id: "m77777777", kind: "task" },
    { id: SHELL_A, kind: "shell" },
  ]);
  assert.deepEqual(repeat.counts, { tasks: 2, shells: 1 });

  // An empty array is a positively observed zero, not an absence of data.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []), {
    outcome: "applied",
    reason: "root-snapshot-empty",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.snapshot().members, []);
});

test("a malformed snapshot withdraws the counts instead of being accepted as empty", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });

  const malformed: unknown[] = [
    null,
    undefined,
    "not-an-array",
    { 0: { id: SHELL_A, kind: "shell" } },
    [{ id: SHELL_A }],
    [{ kind: "shell" }],
    [{ id: SHELL_A, kind: "agent" }],
    [{ id: SHELL_A, kind: "shell", description: "SECRET DESCRIPTION" }],
    [{ id: "", kind: "shell" }],
    [{ id: `${"x".repeat(MAX_NATIVE_CLAUDE_BACKGROUND_MEMBER_ID_BYTES + 1)}`, kind: "shell" }],
    [{ id: "bad\u0001id", kind: "shell" }],
    [{ id: SHELL_A, kind: "shell" }, { id: SHELL_A, kind: "task" }],
    Array.from({ length: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS + 1 }, (_unused, index) => ({
      id: `b${index}`,
      kind: "shell" as const,
    })),
  ];
  for (const snapshot of malformed) {
    const outcome = ledger.applyCompleteSnapshot(SCOPE, snapshot);
    assert.equal(outcome.outcome, "invalid", "malformed membership is never accepted as a count");
    assert.equal(outcome.reason, "malformed-snapshot");
    assert.equal(outcome.counts, null);
    assert.equal(ledger.counts(), null);
    assert.equal(ledger.snapshot().needsResync, true);
  }

  // Recovery is exact once a well-formed complete snapshot arrives.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [{ id: TASK_A, kind: "task" }]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 1, shells: 0 },
  });
});

test("member capacity overflow is a closed failure that demands resync, never a truncated count", () => {
  const ledger = freshLedger();
  const ids = Array.from({ length: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS }, (_unused, index) => `b${index}`);
  for (const id of ids) {
    assert.equal(ledger.observeStarted(SCOPE, { id, kind: "shell" }).outcome, "applied");
  }
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS });

  const overflow = ledger.observeStarted(SCOPE, { id: "boverflow", kind: "shell" });
  assert.equal(overflow.outcome, "invalid");
  assert.equal(overflow.reason, "capacity");
  assert.equal(overflow.counts, null);
  assert.equal(ledger.snapshot().membershipKnown, false);
  assert.equal(ledger.snapshot().needsResync, true);

  // A complete snapshot inside the bound rebuilds exact counts.
  assert.equal(ledger.applyCompleteSnapshot(SCOPE, ids.slice(0, 3).map((id) => ({ id, kind: "shell" as const }))).counts
    ?.shells, 3);
  assert.equal(ledger.applyCompleteSnapshot(SCOPE, ids.map((id) => ({ id, kind: "shell" as const }))).reason,
    "root-snapshot-applied");
  // A snapshot over the bound is malformed, not silently truncated.
  assert.equal(ledger.applyCompleteSnapshot(SCOPE,
    Array.from({ length: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS + 1 }, (_unused, index) => ({
      id: `b${index}`,
      kind: "shell" as const,
    })),
  ).reason, "malformed-snapshot");
});

test("a run keeps exact counts past the settled-id memory bound, and a resync re-anchors it", () => {
  const ledger = freshLedger();
  const ids = Array.from(
    { length: MAX_NATIVE_CLAUDE_BACKGROUND_TOMBSTONES + 1 },
    (_unused, index) => `b${index}`,
  );
  for (const id of ids) {
    ledger.observeStarted(SCOPE, { id, kind: "shell" });
    assert.deepEqual(ledger.counts(), { tasks: 0, shells: 1 });
    const settled = ledger.observeSettled(SCOPE, id);
    // Every settle stays exact. Only the last one names the eviction, and an
    // eviction is a memory event, never a hole in the census.
    assert.equal(settled.outcome, "applied");
    assert.deepEqual(settled.counts, { tasks: 0, shells: 0 });
    assert.equal(settled.reason, id === ids[ids.length - 1] ? "tombstone-capacity" : "settle-observed");
  }
  assert.equal(ledger.snapshot().membershipKnown, true);
  assert.equal(ledger.snapshot().needsResync, false);
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });

  // Every id still inside the bounded memory keeps its late-edge protection: a
  // replayed old start is refused and nothing publishes a resurrected count.
  for (const id of ids.slice(1)) {
    assert.equal(ledger.observeStarted(SCOPE, { id, kind: "shell" }).reason, "late-start-after-settle");
  }
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });

  // The evicted id is the stated cost of a bounded memory: a delayed start for it
  // can land as a member. A complete root snapshot corrects it, so no wrong count
  // is left standing, and the run never needed a restart.
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: ids[0], kind: "shell" }).counts, { tasks: 0, shells: 1 });
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []).counts, { tasks: 0, shells: 0 });
  assert.equal(ledger.snapshot().membershipKnown, true);

  // Ordinary live edges keep working exactly afterwards.
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: "bnew00000", kind: "task" }).counts, { tasks: 1, shells: 0 });
  assert.deepEqual(ledger.observeSettled(SCOPE, "bnew00000").counts, { tasks: 0, shells: 0 });

  // Crossing the bound a second time changes nothing about publishability.
  for (let index = 0; index < MAX_NATIVE_CLAUDE_BACKGROUND_TOMBSTONES; index += 1) {
    ledger.observeStarted(SCOPE, { id: `c${index}`, kind: "shell" });
    assert.equal(ledger.observeSettled(SCOPE, `c${index}`).outcome, "applied");
  }
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });
  assert.equal(ledger.snapshot().membershipKnown, true);
});

test("hasSettled is a scoped, non-mutating one-bit read that never exposes the memory", () => {
  const ledger = freshLedger();
  // Nothing has settled, so nothing is known settled.
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), false);
  assert.equal(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }).outcome, "applied");
  // An ACTIVE member is never "already settled".
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), false);

  // An unusable id, another run's scope, and an unbound ledger all answer no:
  // the predicate is fenced exactly like every other ledger operation, and it
  // never falls back to "yes" for an id or a scope it cannot attribute.
  assert.equal(ledger.hasSettled(SCOPE, ""), false);
  assert.equal(ledger.hasSettled(SCOPE, "b\u0001secret"), false);
  assert.equal(ledger.hasSettled(SCOPE, undefined), false);
  assert.equal(
    ledger.hasSettled(SCOPE, `b${"x".repeat(MAX_NATIVE_CLAUDE_BACKGROUND_MEMBER_ID_BYTES)}`),
    false,
  );
  assert.equal(ledger.hasSettled(SCOPE_B, SHELL_A), false);
  assert.equal(new NativeClaudeBackgroundLedger().hasSettled(SCOPE, SHELL_A), false);

  // The settle lands, and the same question now answers yes — for this scope only.
  assert.equal(ledger.observeSettled(SCOPE, SHELL_A).outcome, "applied");
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), true);
  assert.equal(ledger.hasSettled(SCOPE_B, SHELL_A), false, "another run's ledger claims nothing");

  // Asking changes nothing at all: the same complete snapshot, still exact, still
  // needing no resync, and the settled memory still refuses a resurrecting start.
  const before = ledger.snapshot();
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal(ledger.hasSettled(SCOPE, SHELL_A), true);
  assert.deepEqual(ledger.snapshot(), before);
  assert.equal(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }).reason, "late-start-after-settle");
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), true);

  // An id this ledger never saw answers no: absence of knowledge is never stated
  // as knowledge, and the read exposes no id list, no history, and no count.
  assert.equal(ledger.hasSettled(SCOPE, TASK_A), false);

  // Retirement releases the memory with the scope, so a later run cannot inherit
  // an older run's claim.
  ledger.retireScope(SCOPE);
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), false, "a retired scope answers nothing");
});

test("hasSettled follows reactivation and the bounded memory's own eviction", () => {
  const ledger = freshLedger();
  assert.equal(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }).outcome, "applied");
  assert.equal(ledger.observeSettled(SCOPE, SHELL_A).outcome, "applied");
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), true);

  // A complete census that lists the member again positively reactivates it, and
  // with the active member the remembered settle is gone: while this ledger
  // believes the member runs, no caller may claim it is already settled.
  assert.deepEqual(
    ledger.applyCompleteSnapshot(SCOPE, [{ id: SHELL_A, kind: "shell" }]).counts,
    { tasks: 0, shells: 1 },
  );
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), false, "a reactivated member is not already settled");
  assert.equal(ledger.observeSettled(SCOPE, SHELL_A).outcome, "applied");
  assert.equal(ledger.hasSettled(SCOPE, SHELL_A), true, "its own fresh settle is remembered again");

  // Past the memory bound the oldest remembered id is evicted first, and a
  // forgotten id can never be claimed as known settled — while the counts this
  // ledger can state stay exact the whole way.
  const ids = Array.from(
    { length: MAX_NATIVE_CLAUDE_BACKGROUND_TOMBSTONES + 1 },
    (_unused, index) => `b${index}`,
  );
  const bounded = freshLedger();
  for (const id of ids) {
    assert.equal(bounded.observeStarted(SCOPE, { id, kind: "shell" }).outcome, "applied");
    assert.equal(bounded.observeSettled(SCOPE, id).outcome, "applied");
  }
  assert.deepEqual(bounded.counts(), { tasks: 0, shells: 0 });
  assert.equal(bounded.hasSettled(SCOPE, ids[0] as string), false, "an evicted id is not knowledge");
  assert.equal(bounded.hasSettled(SCOPE, ids[1] as string), true, "the freshest remembered ids still answer");
  assert.equal(
    bounded.hasSettled(SCOPE, ids[ids.length - 1] as string),
    true,
    "the id just remembered answers yes",
  );
});

test("a mid-stream adopted scope tracks members but publishes nothing until a complete snapshot", () => {
  const ledger = new NativeClaudeBackgroundLedger();
  assert.deepEqual(ledger.adoptRootSession(SCOPE), {
    outcome: "tracked",
    reason: "root-session-adopted",
    counts: null,
  });
  assert.equal(ledger.snapshot().scopeToken, SCOPE);
  assert.equal(ledger.snapshot().membershipKnown, false);
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }), {
    outcome: "tracked",
    reason: "launch-observed",
    counts: null,
  });
  assert.equal(ledger.counts(), null, "work may have started before this observer joined");
  assert.deepEqual(ledger.observeSettled(SCOPE, SHELL_A), {
    outcome: "tracked",
    reason: "settle-observed",
    counts: null,
  });

  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [{ id: TASK_A, kind: "task" }]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 1, shells: 0 },
  });
  // Edges after that resync are exact again. (A different id: SHELL_A was
  // settled, so a later start for it stays refused as a delayed edge.)
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_B, kind: "shell" }).counts, { tasks: 1, shells: 1 });
});

test("every operation is fenced to its own scope: a retired run cannot mutate a later one", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeSettled(SCOPE, SHELL_A);
  assert.equal(ledger.retireScope(SCOPE).scopeToken, null);

  // A new owned run binds cleanly.
  assert.deepEqual(ledger.initializeFreshOwnedRun(SCOPE_B).counts, { tasks: 0, shells: 0 });

  // Nothing stale from run A can reach run B.
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: SHELL_B, kind: "shell" }), {
    outcome: "ignored",
    reason: "scope-mismatch",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.observeSettled(SCOPE, SHELL_B), {
    outcome: "ignored",
    reason: "scope-mismatch",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [{ id: SHELL_B, kind: "shell" }]), {
    outcome: "ignored",
    reason: "scope-mismatch",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.noteCoverageGap(SCOPE), {
    outcome: "ignored",
    reason: "scope-mismatch",
    counts: { tasks: 0, shells: 0 },
  });
  // A stale token cannot retire the live run either.
  assert.equal(ledger.retireScope(SCOPE).scopeToken, SCOPE_B);
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 0 });
  assert.equal(ledger.snapshot().membershipKnown, true);

  // And the fenced operations left no trace: run B still behaves exactly.
  assert.deepEqual(ledger.observeStarted(SCOPE_B, { id: SHELL_B, kind: "shell" }).counts, { tasks: 0, shells: 1 });
  assert.equal(ledger.retireScope(SCOPE_B).scopeToken, null);
  // A retired scope's own token no longer matches anything.
  assert.deepEqual(ledger.observeSettled(SCOPE_B, SHELL_B), {
    outcome: "ignored",
    reason: "unbound-scope",
    counts: null,
  });
});

test("scope binding cannot be overwritten by a foreign token", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });

  // A repeat adopt of the same scope is not news and keeps the baseline.
  assert.equal(ledger.adoptRootSession(SCOPE).reason, "duplicate-adopt");
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 1 });
  // A foreign scope token is refused rather than allowed to reset known state.
  assert.equal(ledger.adoptRootSession(SCOPE_B).reason, "scope-mismatch");
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 1 });
  assert.equal(ledger.snapshot().scopeToken, SCOPE);
});

test("a genuine coverage gap withdraws counts and only resync restores them", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  assert.deepEqual(ledger.counts(), { tasks: 0, shells: 1 });

  const gap = ledger.noteCoverageGap(SCOPE);
  assert.deepEqual(gap, { outcome: "invalid", reason: "coverage-gap", counts: null });
  assert.equal(ledger.snapshot().membershipKnown, false);
  assert.equal(ledger.snapshot().needsResync, true);
  assert.equal(ledger.counts(), null, "a gap is never relabeled zero or held as a stale count");

  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []), {
    outcome: "applied",
    reason: "root-snapshot-empty",
    counts: { tasks: 0, shells: 0 },
  });
  assert.equal(ledger.snapshot().needsResync, false);
});

test("malformed edges claim nothing, and ledger state holds no provider content", () => {
  const ledger = freshLedger();
  const malformed: unknown[] = [
    null,
    undefined,
    {},
    { id: SHELL_A },
    { kind: "shell" },
    { id: SHELL_A, kind: "agent" },
    { id: 7, kind: "shell" },
    { id: "", kind: "shell" },
    { id: `${"y".repeat(MAX_NATIVE_CLAUDE_BACKGROUND_MEMBER_ID_BYTES + 1)}`, kind: "shell" },
    { id: "bad\u0001id", kind: "shell" },
  ];
  for (const edge of malformed) {
    assert.deepEqual(ledger.observeStarted(SCOPE, edge), {
      outcome: "ignored",
      reason: "malformed-member",
      counts: { tasks: 0, shells: 0 },
    });
    assert.deepEqual(ledger.observeSettled(SCOPE, edge), {
      outcome: "ignored",
      reason: "malformed-member",
      counts: { tasks: 0, shells: 0 },
    });
  }
  // A bare id is not a member: a launch edge needs the closed id/kind pair.
  assert.deepEqual(ledger.observeStarted(SCOPE, SHELL_A), {
    outcome: "ignored",
    reason: "malformed-member",
    counts: { tasks: 0, shells: 0 },
  });
  // A well-formed id this ledger never started is not malformed input: it is a
  // settle whose launch edge was lost, and it never counted.
  assert.deepEqual(ledger.observeSettled(SCOPE, "b99999999"), {
    outcome: "applied",
    reason: "settle-unobserved",
    counts: { tasks: 0, shells: 0 },
  });
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, []).counts, { tasks: 0, shells: 0 });
  assert.deepEqual(ledger.snapshot().members, []);

  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
  const serialized = JSON.stringify(ledger.snapshot());
  assert.deepEqual(JSON.parse(serialized).members, [
    { id: SHELL_A, kind: "shell" },
    { id: TASK_A, kind: "task" },
  ]);
  // Only opaque ids and kinds are retained: no command, description, prompt,
  // tool argument, result, timestamp, or path field exists anywhere.
  for (const key of ["command", "description", "prompt", "tool_input", "tool_response", "time", "cwd", "token"]) {
    assert.ok(!serialized.includes(key), `ledger state carries no ${key} field`);
  }
});

test("closed kind guard, membership reader, and launch reader stay strict and content-free", () => {
  assert.equal(isNativeClaudeBackgroundKind("shell"), true);
  assert.equal(isNativeClaudeBackgroundKind("task"), true);
  assert.equal(isNativeClaudeBackgroundKind("agent"), false);
  assert.equal(isNativeClaudeBackgroundKind(undefined), false);

  assert.deepEqual(readNativeClaudeBackgroundMembers({
    background_members: [{ id: SHELL_A, kind: "shell" }],
    prompt: "SECRET PROMPT",
  }), [{ id: SHELL_A, kind: "shell" }]);
  assert.deepEqual(readNativeClaudeBackgroundMembers({ background_members: [] }), []);
  // Absent, malformed, duplicated, or over-capacity input is unknown: never a
  // shortened membership view and never a zero.
  assert.equal(readNativeClaudeBackgroundMembers({}), null);
  assert.equal(readNativeClaudeBackgroundMembers(null), null);
  assert.equal(readNativeClaudeBackgroundMembers({ background_members: "[]" }), null);
  assert.equal(readNativeClaudeBackgroundMembers({ background_members: [{ id: SHELL_A }] }), null);
  assert.equal(readNativeClaudeBackgroundMembers({ background_members: [{ id: SHELL_A, kind: "subagent" }] }), null);
  assert.equal(readNativeClaudeBackgroundMembers({
    background_members: [{ id: SHELL_A, kind: "shell" }, { id: SHELL_A, kind: "shell" }],
  }), null);
  assert.equal(readNativeClaudeBackgroundMembers({
    background_members: Array.from({ length: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS + 1 }, (_unused, index) => ({
      id: `b${index}`,
      kind: "shell",
    })),
  }), null);
  // A member object carrying extra provider fields is rejected outright.
  assert.equal(readNativeClaudeBackgroundMembers({
    background_members: [{ id: SHELL_A, kind: "shell", command: "SECRET COMMAND" }],
  }), null);

  assert.deepEqual(readNativeClaudeBackgroundLaunch({ background_started: { id: TASK_A, kind: "task" } }),
    { id: TASK_A, kind: "task" });
  assert.equal(readNativeClaudeBackgroundLaunch({}), null);
  assert.equal(readNativeClaudeBackgroundLaunch({ background_started: { id: TASK_A } }), null);
  assert.equal(readNativeClaudeBackgroundLaunch({ background_started: { id: TASK_A, kind: "agent" } }), null);
  assert.equal(readNativeClaudeBackgroundLaunch({ background_started: { id: TASK_A, kind: "task", prompt: "x" } }), null);

  assert.deepEqual(countNativeClaudeBackgroundMembers([
    { id: SHELL_A, kind: "shell" },
    { id: TASK_A, kind: "task" },
    { id: "m11111111", kind: "task" },
  ]), { tasks: 2, shells: 1 });
  assert.deepEqual(countNativeClaudeBackgroundMembers([]), { tasks: 0, shells: 0 });
});

/* --------------------------------- per-category coverage */

/*
 * A hole is withdrawn at the width of its own evidence. When the failed evidence
 * positively names one count category, the OTHER category keeps its exact number,
 * because nothing in the failed evidence contradicted it. When the hole cannot be
 * attributed, both categories withdraw — guessing which half survived is exactly
 * the fabricated certainty this ledger exists to refuse. A complete root
 * membership snapshot states the whole set, so it repairs both.
 */

test("a category-attributed hole withdraws only that category and keeps the other exact", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: SHELL_B, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
  assert.deepEqual(ledger.coverage(), { tasks: 1, shells: 2 });

  // A task-side hole: the tasks go unknown, and the two shells the failed
  // evidence never touched keep their exact number.
  const withdrawn = ledger.noteCoverageGap(SCOPE, ["task"]);
  assert.equal(withdrawn.outcome, "invalid");
  assert.equal(withdrawn.reason, "coverage-gap");
  assert.deepEqual(ledger.coverage(), { tasks: null, shells: 2 });
  // The whole-pair reading stays honest: a partially unknown census is not an
  // exact set, so `counts()` and `membershipKnown` still say unknown.
  assert.equal(ledger.counts(), null);
  assert.equal(ledger.snapshot().membershipKnown, false);
  assert.equal(ledger.snapshot().needsResync, true);

  // Edges on the healthy category keep moving while the other one is unknown.
  ledger.observeSettled(SCOPE, SHELL_A);
  assert.deepEqual(ledger.coverage(), { tasks: null, shells: 1 });
  ledger.observeStarted(SCOPE, { id: "b0zzzzzzz9", kind: "shell" });
  assert.deepEqual(ledger.coverage(), { tasks: null, shells: 2 });

  // Only a complete root membership snapshot repairs BOTH categories.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [{ id: SHELL_A, kind: "shell" }]), {
    outcome: "applied",
    reason: "root-snapshot-applied",
    counts: { tasks: 0, shells: 1 },
  });
  assert.deepEqual(ledger.coverage(), { tasks: 0, shells: 1 });
  assert.equal(ledger.snapshot().needsResync, false);
});

test("the inverse category hole leaves the tasks exact and the shells unknown", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
  ledger.observeStarted(SCOPE, { id: "a5e6f7g8h", kind: "task" });

  ledger.noteCoverageGap(SCOPE, ["shell"]);
  assert.deepEqual(ledger.coverage(), { tasks: 2, shells: null });

  // A settle of a tracked TASK still moves the task axis exactly while the shell
  // census is unknown, and it never touches the unknown half.
  assert.deepEqual(ledger.observeSettled(SCOPE, TASK_A), {
    outcome: "tracked",
    reason: "settle-observed",
    counts: null,
  });
  assert.deepEqual(ledger.coverage(), { tasks: 1, shells: null });
});

test("an unattributed hole, an empty kind list, and an unusable one all withdraw both", () => {
  for (const kinds of [undefined, [], ["agent"], ["task", "bogus"], "task", null]) {
    const ledger = freshLedger();
    ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
    ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
    assert.equal(ledger.noteCoverageGap(SCOPE, kinds as never).outcome, "invalid");
    assert.deepEqual(
      ledger.coverage(),
      { tasks: null, shells: null },
      `a hole nobody can attribute is a hole in the whole census: ${String(kinds)}`,
    );
  }
});

test("a snapshot corrects only what was recorded by the revision it is known to be newer than", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
  ledger.observeSettled(SCOPE, TASK_A);
  const known = ledger.revision;
  ledger.observeStarted(SCOPE, { id: "bnewer", kind: "shell" });
  ledger.observeStarted(SCOPE, { id: "mbrief", kind: "task" });
  ledger.observeSettled(SCOPE, "mbrief");
  ledger.noteCoverageGap(SCOPE);

  const starts = ledger.startRevision;
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [
    { id: TASK_A, kind: "task" }, { id: "mbrief", kind: "task" }, { id: "aself", kind: "task" },
  ], known, "aself").counts, { tasks: 1, shells: 1 }, "SHELL_A ended, TASK_A runs again, newer facts stand");
  assert.deepEqual(ledger.snapshot().members.map((member) => member.id).sort(), [TASK_A, "bnewer"].sort());
  assert.equal(ledger.startRevision, starts + 1);
  assert.equal(ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" }).reason, "late-start-after-settle");
  // An agent's end is recorded again after each turn, and the latest one is what counts.
  const before = ledger.revision;
  assert.equal(ledger.observeSettled(SCOPE, "mbrief").reason, "duplicate-settle");
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [
    { id: TASK_A, kind: "task" }, { id: "bnewer", kind: "shell" }, { id: "mbrief", kind: "task" },
  ], before).counts, { tasks: 1, shells: 1 });
  // The next one is newer than all of it.
  assert.deepEqual(ledger.applyCompleteSnapshot(SCOPE, [], ledger.revision).counts, { tasks: 0, shells: 0 });
});

test("a duplicate or foreign settle never touches the other category", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.observeStarted(SCOPE, { id: TASK_A, kind: "task" });
  ledger.noteCoverageGap(SCOPE, ["shell"]);

  // The settle lands on the healthy category: the outcome is `tracked` because
  // the PAIR is not publishable, while `coverage()` still moves the exact half.
  assert.deepEqual(ledger.observeSettled(SCOPE, TASK_A), {
    outcome: "tracked",
    reason: "settle-observed",
    counts: null,
  });
  assert.deepEqual(ledger.coverage(), { tasks: 0, shells: null });
  assert.equal(ledger.observeSettled(SCOPE, TASK_A).reason, "duplicate-settle");
  assert.deepEqual(ledger.coverage(), { tasks: 0, shells: null });

  // A foreign scope mutates nothing at all, in either direction.
  assert.equal(ledger.observeSettled(SCOPE_B, SHELL_A).reason, "scope-mismatch");
  assert.equal(ledger.noteCoverageGap(SCOPE_B, ["task"]).reason, "scope-mismatch");
  assert.deepEqual(ledger.coverage(), { tasks: 0, shells: null });
});

test("scope retirement and a mid-stream adopt still withdraw the whole pair", () => {
  const ledger = freshLedger();
  ledger.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  ledger.noteCoverageGap(SCOPE, ["task"]);
  assert.deepEqual(ledger.coverage(), { tasks: null, shells: 1 });

  // Retirement is not a per-category event: nothing is carried into a later run.
  assert.deepEqual(ledger.retireScope(SCOPE).counts, null);
  assert.deepEqual(ledger.coverage(), { tasks: null, shells: null });
  assert.equal(ledger.snapshot().scopeToken, null);

  const adopted = new NativeClaudeBackgroundLedger();
  adopted.adoptRootSession(SCOPE);
  adopted.observeStarted(SCOPE, { id: SHELL_A, kind: "shell" });
  assert.deepEqual(adopted.coverage(), { tasks: null, shells: null });
  assert.deepEqual(adopted.applyCompleteSnapshot(SCOPE, [{ id: SHELL_A, kind: "shell" }]).counts,
    { tasks: 0, shells: 1 });
});

test("capacity overflow withdraws the overflowing member's own category, in both directions", () => {
  const memberIds = (prefix: string, count: number): string[] => Array.from(
    { length: count },
    (_unused, index) => `${prefix}${index}`,
  );

  // A full shell set plus one untrackable TASK launch: the arriving member's kind
  // was validated before the bound was checked, so the hole this overflow proves
  // is a task-side hole, and the shells this ledger can still state stay exact.
  const ledger = freshLedger();
  const shells = memberIds("b", MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS);
  for (const id of shells) {
    assert.equal(ledger.observeStarted(SCOPE, { id, kind: "shell" }).outcome, "applied");
  }
  assert.deepEqual(ledger.coverage(), { tasks: 0, shells: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS });
  assert.deepEqual(ledger.observeStarted(SCOPE, { id: "aoverflow", kind: "task" }), {
    outcome: "invalid",
    reason: "capacity",
    counts: null,
  });
  assert.deepEqual(ledger.coverage(), { tasks: null, shells: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS },
    "a task overflow never erases an exact shell census");
  assert.equal(ledger.snapshot().needsResync, true, "the withdrawn category still demands a resync");

  // The same bound reached from the other side: a full census carrying one task,
  // overflowing on a SHELL launch. Only the shells lose their coverage.
  const inverse = freshLedger();
  for (const id of memberIds("b", MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS - 1)) {
    assert.equal(inverse.observeStarted(SCOPE, { id, kind: "shell" }).outcome, "applied");
  }
  assert.equal(inverse.observeStarted(SCOPE, { id: TASK_A, kind: "task" }).outcome, "applied");
  assert.deepEqual(inverse.coverage(), {
    tasks: 1,
    shells: MAX_NATIVE_CLAUDE_BACKGROUND_MEMBERS - 1,
  });
  assert.deepEqual(inverse.observeStarted(SCOPE, { id: "boverflow", kind: "shell" }), {
    outcome: "invalid",
    reason: "capacity",
    counts: null,
  });
  assert.deepEqual(inverse.coverage(), { tasks: 1, shells: null },
    "a shell overflow never erases the known task census");

  // A complete root snapshot repairs both categories, as for any other hole.
  assert.deepEqual(
    inverse.applyCompleteSnapshot(SCOPE, [
      { id: memberIds("b", 2)[0], kind: "shell" },
      { id: TASK_A, kind: "task" },
    ]).counts,
    { tasks: 1, shells: 1 },
  );
});
