/**
 * #1217: pending hosted evidence survives a JSON round trip into a restored
 * window. Pure in-memory state: no provider, reviewer, file or process.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { projectObservedToolEvidence } from "../src/evidence";
import { MAX_UNCLAIMED_TOOL_IDS, NativeReviewObservations, type NativeReviewToolObservation } from "../src/session-host/native-review-observations";
import { beginAgentRun, completeActiveExchange, createState, setReviewWindowCheckpointBaseline, type ReviewWindow } from "../src/state";

const CWD = "/workspace";
type Cut = ReturnType<NativeReviewObservations["cut"]>;

/** One hosted conversation, whose "process" can be replaced between any two steps. */
class Host {
  state = createState();
  observations = new NativeReviewObservations(CWD);
  readonly log: unknown[] = [];

  constructor() {
    beginAgentRun(this.state);
    setReviewWindowCheckpointBaseline(this.state, { kind: "tool", cwd: CWD, capturedAt: "2026-01-01T00:00:00.000Z" });
  }

  get window(): ReviewWindow {
    return this.state.reviewWindow!;
  }

  /** Every object identity is new afterwards; only data crosses. */
  restart(): void {
    const saved = JSON.stringify(this.observations.snapshot(this.window));
    this.state = structuredClone(this.state);
    this.observations = new NativeReviewObservations(CWD);
    this.observations.restore(this.window, JSON.parse(saved));
  }

  prompt(turn: string): void {
    const cut = this.observations.cut("UserPromptSubmit", turn);
    this.observations.openPrompt(cut, this.window);
  }

  note(observation: NativeReviewToolObservation, unclaimed = false): void {
    this.observations.note(this.window, observation, unclaimed);
  }

  gap(turn?: string): void {
    this.observations.noteGap(this.window, turn);
  }

  /** One Stop. "complete" records the exchange and delivers its response; "retry" loses the reviewer. */
  stop(turn: string, outcome: "complete" | "retry" | "revoked", hookActive = false) {
    const { observations, window } = this;
    const cut: Cut = observations.cut("Stop", turn, hookActive);
    const facts = {
      matched: observations.matchesStop(cut, window), pair: observations.hasReviewablePair(cut, window),
      mutation: observations.hasMutationAttempt(cut, window), risk: observations.hasUnreviewedRisk(cut, window),
      passWrite: observations.hasQualifyingPassWrite(cut, window), pending: observations.holdsPendingMutation(window),
      interruptedResponse: observations.holdsInterruptedResponse(window),
    };
    const release = observations.prepare(cut, window, facts.matched);
    const events = window.evidence.events.map((event) => [event.phase, event.observationId, event.exchangeSequence]);
    const notes = [...window.evidence.toolObservabilityNotes ?? []];
    if (outcome === "complete") {
      completeActiveExchange(window, { workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "" });
      beginAgentRun(this.state);
      window.activeExchange!.baseline = window.baseline;
    }
    release();
    if (outcome === "complete") observations.openResponse(cut, window, window.activeExchange!);
    if (outcome === "revoked") observations.discardRevokedStop(cut);
    const result = { facts, events, notes };
    this.log.push(result);
    return result;
  }
}

function write(turnId: string, toolId: string, edges: "both" | "call" | "result" = "both", unchanged = false): NativeReviewToolObservation {
  const edge = (stage: "start" | "end") => projectObservedToolEvidence({
    toolName: "Write", adapter: "claude-cli", observationId: toolId, stage,
    ...(stage === "start" ? { toolInput: { file_path: "index.ts", content: "b\n" } } : { isError: false,
      result: unchanged ? { type: "update", oldString: "b\n", newString: "b\n", structuredPatch: [], contentUnchanged: true }
        : { type: "update", structuredPatch: [{ lines: ["-a", "+b"] }] } }),
  }).event;
  return { sessionId: "s", turnId, toolId,
    ...(edges === "result" ? {} : { call: edge("start") }), ...(edges === "call" ? {} : { result: edge("end") }) };
}

function read(turnId: string, toolId: string): NativeReviewToolObservation {
  const fragment = { toolName: "Read", summary: "read", candidatePaths: ["index.ts"], riskSignals: [] };
  return { sessionId: "s", turnId, toolId, call: { phase: "tool_call", ...fragment }, result: { phase: "tool_result", ...fragment } };
}

const call = (id: string, exchange: number) => ["tool_call", id, exchange];
const result = (id: string, exchange: number) => ["tool_result", id, exchange];

// ---------------------------------------------------------------------------
// A restart between any two steps changes nothing that a later step can see.
// ---------------------------------------------------------------------------

type Step = (host: Host) => void;
const scenarios: Record<string, readonly Step[]> = {
  "a write, its matching Stop and a response": [
    (h) => h.prompt("a"), (h) => h.note(write("a", "w1", "call")), (h) => h.note(write("a", "w1", "result")),
    (h) => { h.stop("a", "complete"); }, (h) => h.note(write("a", "w1")), (h) => h.note(write("a", "w2")),
    (h) => { h.stop("a", "retry", true); }, (h) => { h.stop("a", "complete", true); },
  ],
  "an interrupted write with a lost result": [
    (h) => h.prompt("a"), (h) => h.note(write("a", "w", "call")), (h) => h.prompt("b"),
    (h) => h.note(write("a", "w", "result")), (h) => h.note(write("b", "w", "result")), (h) => h.note(read("b", "r")),
    (h) => { h.stop("b", "retry"); }, (h) => h.prompt("c"), (h) => { h.stop("c", "complete"); }, (h) => { h.stop("c", "complete", true); },
  ],
  "an interrupted response": [
    (h) => h.prompt("a"), (h) => h.note(write("a", "w1")), (h) => { h.stop("a", "complete"); },
    (h) => h.note(write("a", "w2")), (h) => h.note(write("a", "late", "result")), (h) => h.prompt("b"),
    (h) => h.note(write("b", "w3", "both", true)), (h) => { h.stop("b", "complete"); },
  ],
  "a cancelled, then revoked, then retried Stop": [
    (h) => h.prompt("a"), (h) => h.note(write("a", "w1")), (h) => { h.stop("a", "retry"); }, (h) => h.prompt("b"),
    (h) => h.note(write("b", "w2", "call")), (h) => { h.stop("b", "retry"); }, (h) => { h.stop("b", "revoked"); },
    (h) => h.prompt("c"), (h) => { h.stop("c", "complete"); },
  ],
  "exact, scoped, late and unclaimed gaps": [
    (h) => h.note(write("b", "early"), true), (h) => h.prompt("a"), (h) => h.gap("a"), (h) => h.gap(),
    (h) => h.note(write("a", "w1")), (h) => { h.stop("a", "retry"); }, (h) => h.gap("a"), (h) => h.note(write("a", "tail")),
    (h) => { h.stop("a", "complete"); }, (h) => h.note(write("a", "tail")), (h) => { h.stop("a", "complete", true); },
    (h) => h.note(write("c", "unknown"), true), (h) => h.prompt("b"), (h) => h.note(write("b", "early")), (h) => { h.stop("b", "complete"); },
  ],
  "an unmatched Stop and a prompt with no window to join": [
    (h) => h.prompt("a"), (h) => h.note(write("a", "w1")), (h) => { h.stop("other", "retry"); }, (h) => h.note(write("a", "w2")),
    (h) => h.observations.openPrompt(h.observations.cut("UserPromptSubmit", "b"), undefined), (h) => h.note(write("b", "w3")), (h) => h.gap("b"),
    (h) => h.prompt("c"), (h) => { h.stop("c", "complete"); },
  ],
  "Tools-only evidence reset": [
    (h) => h.prompt("a"), (h) => h.note(write("a", "w1", "call")), (h) => h.observations.resetEvidence(),
    (h) => h.note(write("a", "w1", "result")), (h) => h.note(write("a", "w2")), (h) => { h.stop("a", "complete"); },
  ],
};

for (const [name, steps] of Object.entries(scenarios)) {
  test(`#1217: ${name} settles the same with a restart at any point`, () => {
    // Compare every step's pending state as well as what each Stop saw.
    const run = (restartAfter: number) => {
      const host = new Host();
      const states = steps.map((step, index) => {
        step(host);
        if (index === restartAfter) host.restart();
        return host.observations.snapshot(host.window);
      });
      return { states, log: host.log };
    };
    const expected = run(-1);
    assert.ok(expected.log.length > 0);
    steps.forEach((_, index) => assert.deepEqual(run(index), expected, `restart after step ${index + 1}`));
  });
}

// ---------------------------------------------------------------------------
// The outcomes themselves, not only their equality.
// ---------------------------------------------------------------------------

test("#1217: a write before a restart is reviewed once by its own Stop", () => {
  const host = new Host();
  host.prompt("a");
  host.note(write("a", "w"));
  host.restart();
  host.note(write("a", "w"));
  const first = host.stop("a", "retry");
  assert.deepEqual(first.events, [call("w", 1), result("w", 1)], "a replay is not a second call");
  assert.deepEqual([first.facts.matched, first.facts.pair, first.facts.mutation], [true, true, true]);
  assert.doesNotMatch(first.notes.join("\n"), /without a matching Stop/);

  // Already sealed, not yet reviewed.
  host.restart();
  assert.deepEqual(host.stop("a", "complete").events, first.events);
  host.restart();
  const response = host.stop("a", "complete", true);
  assert.deepEqual(response.events, first.events, "the response adds nothing of its own");
  assert.equal(response.facts.mutation, false, "a reviewed obligation is spent");
});

test("#1217: a new prompt after a restart interrupts the open turn and keeps what it owes", () => {
  const host = new Host();
  host.prompt("a");
  host.note(write("a", "w1"));
  host.stop("a", "complete");
  host.note(write("a", "w2", "call"));
  host.restart();
  assert.equal(host.observations.armedTurn(), "a");
  assert.equal(host.observations.holdsInterruptedResponse(host.window), false, "a restart alone interrupts nothing");
  host.prompt("b");
  host.restart();
  assert.equal(host.observations.holdsPendingMutation(host.window), true);
  assert.equal(host.observations.holdsInterruptedResponse(host.window), true);
  host.note(write("b", "w2", "result"));
  const { events, facts, notes } = host.stop("b", "complete");
  assert.deepEqual(events, [call("w1", 1), result("w1", 1), call("w2", 2)], "the lost result stays unknown");
  assert.deepEqual([facts.mutation, facts.pair], [true, false]);
  assert.match(notes.join("\n"), /ended without a matching Stop/);
});

test("#1217: a prompt still arming leaves its fence and its loss, never a pending claim", () => {
  const host = new Host();
  host.observations.cut("UserPromptSubmit", "a");
  host.gap("a");
  host.restart();
  assert.equal(host.observations.pendingPromptTurn(), undefined);
  assert.equal(host.observations.ownsOtherTurn("b"), false);
  host.note(write("a", "w"));
  host.prompt("b");
  const { events, notes } = host.stop("b", "complete");
  assert.deepEqual(events, []);
  assert.match(notes.join("\n"), /unmatched or closed boundary/);
});

/** The same call as a native child agent reports it. */
function byChild(childAgentId: string, observation: NativeReviewToolObservation): NativeReviewToolObservation {
  return { ...observation, childAgentId };
}

const pairs = (count: number, prefix: string, exchange: number) => Array.from({ length: count },
  (_, index) => [call(`${prefix}${index}`, exchange), result(`${prefix}${index}`, exchange)]).flat();

test("#1260: every admitted operation is retained across turns, exchanges and restarts", () => {
  const host = new Host();
  host.prompt("a");
  for (let index = 0; index < 130; index += 1) host.note(write("a", `a${index}`));
  // An interrupted turn seals its batch; the next one adds to the same exchange.
  host.prompt("b");
  for (let index = 0; index < 130; index += 1) host.note(write("b", `b${index}`));
  host.restart();
  host.note(write("b", "a0"));
  const cancelled = host.stop("b", "retry");
  const first = [...pairs(130, "a", 1), ...pairs(130, "b", 1), call("a0", 1), result("a0", 1)];
  assert.deepEqual(cancelled.events, first);
  assert.equal(host.window.evidence.events.length, 0, "a cancelled review gives the whole batch back");
  host.restart();
  assert.deepEqual(host.stop("b", "complete").events, first, "a retry reviews the same batch once");

  // The response exchange adds to the history and replays nothing from it.
  for (let index = 0; index < 130; index += 1) host.note(write("b", `b${index}`));
  for (let index = 0; index < 130; index += 1) host.note(write("b", `c${index}`));
  host.restart();
  const response = host.stop("b", "complete", true);
  assert.deepEqual(response.events, [...first, ...pairs(130, "c", 2)]);
  assert.deepEqual(host.window.exchanges.map((exchange) => exchange.evidenceEvents.length), [first.length, 260]);
  assert.deepEqual(host.window.evidence.events.map((event) => event.sequence), response.events.map((_, index) => index + 1));
  assert.equal(host.window.evidence.toolObservationsTruncated, false);
  assert.doesNotMatch(response.notes.join("\n"), /limit was reached|were omitted/);
});

test("#1260: one owned turn has no history limit and still refuses every replay", () => {
  const host = new Host();
  const count = 4200;
  host.prompt("a");
  for (let index = 0; index < count; index += 1) host.note(write("a", `r${index}`));
  host.restart();
  for (let index = 0; index < count; index += 1) host.note(write("a", `r${index}`));
  assert.deepEqual(host.stop("a", "complete").events, pairs(count, "r", 1));
  for (let index = 0; index < count; index += 1) host.note(write("a", `r${index}`));
  host.note(write("a", "correction"));
  const response = host.stop("a", "complete", true);
  assert.equal(response.events.length, 2 * count + 2);
  assert.deepEqual(response.events.slice(-2), [call("correction", 2), result("correction", 2)]);
});

test("#1260: a revoked Stop drops only its own tail of a long batch", () => {
  const host = new Host();
  host.prompt("a");
  for (let index = 0; index < 130; index += 1) host.note(write("a", `a${index}`));
  host.stop("a", "retry");
  host.prompt("b");
  for (let index = 0; index < 130; index += 1) host.note(write("b", `b${index}`));
  host.stop("b", "revoked");
  host.prompt("c");
  assert.deepEqual(host.stop("c", "complete").events, pairs(130, "a", 1));
});

test("#1260: every identity seen while a prompt arms stays fenced", () => {
  const host = new Host();
  const cut = host.observations.cut("UserPromptSubmit", "a");
  for (let index = 0; index < 250; index += 1) host.note(write("a", `early${index}`, "call"));
  host.observations.openPrompt(cut, host.window);
  for (let index = 0; index < 250; index += 1) host.note(write("a", `early${index}`));
  host.note(write("a", "own"));
  const { events, notes } = host.stop("a", "complete");
  assert.deepEqual(events, [call("own", 1), result("own", 1)]);
  assert.match(notes.join("\n"), /unmatched or closed boundary/);
});

test("#1260: one call ID used by the root and two children stays three operations", () => {
  const host = new Host();
  const owners = () => host.window.evidence.events.map((event) => [event.phase, event.childAgentId, event.exchangeSequence]);
  host.prompt("a");
  host.note(write("a", "same", "call"));
  host.note(byChild("child-1", write("a", "same", "call")));
  host.note(byChild("child-2", write("a", "same")));
  host.restart();
  // Each result completes its own owner's call; a repeat of either edge is a replay.
  host.note(byChild("child-1", write("a", "same", "result")));
  host.note(byChild("child-2", write("a", "same")));
  host.note(byChild("child-1", write("a", "same", "call")));
  const first = host.stop("a", "complete");
  const expected = [["tool_call", undefined, 1], ["tool_call", "child-1", 1], ["tool_call", "child-2", 1],
    ["tool_result", "child-2", 1], ["tool_result", "child-1", 1]];
  assert.deepEqual(owners(), expected);
  assert.match(first.notes.join("\n"), /lacked a matching call or result/, "a child's result does not complete the root call");

  // The fences survive into the response, and the root's late result stays out of it.
  host.restart();
  host.note(byChild("child-1", write("a", "same")));
  host.note(write("a", "same", "result"));
  host.note(byChild("child-3", write("a", "same")));
  host.stop("a", "complete", true);
  assert.deepEqual(owners(), [...expected, ["tool_call", "child-3", 2], ["tool_result", "child-3", 2]]);
});

test("#1260: an edge-free child fallback does not consume a root call with the same id", () => {
  const host = new Host();
  host.prompt("a");
  host.note(write("a", "same", "call"));
  host.note({ sessionId: "s", turnId: "a", toolId: "same", childAgentId: "child-1", incomplete: true });
  host.restart();
  host.note(write("a", "same", "result"));
  const { events, facts, notes } = host.stop("a", "complete");
  assert.deepEqual(events, [call("same", 1), result("same", 1)]);
  assert.deepEqual([facts.pair, facts.mutation], [true, true]);
  assert.match(notes.join("\n"), /lacked a matching call or result/);
  assert.equal(host.window.evidence.events.some((event) => event.childAgentId === "child-1"), false);

  const invalid = new Host();
  invalid.prompt("a");
  invalid.note(byChild("child\n1", write("a", "bad")));
  const rejected = invalid.stop("a", "complete");
  assert.deepEqual(rejected.events, []);
  assert.match(rejected.notes.join("\n"), /unmatched or closed boundary/);
});

test("#1260: a hosted child write survives restart and qualifies for its parent's review", () => {
  const host = new Host();
  host.prompt("a");
  host.note(byChild("child-1", write("a", "same")));
  host.restart();
  const { events, facts } = host.stop("a", "complete");
  assert.deepEqual(events, [call("same", 1), result("same", 1)]);
  assert.deepEqual([facts.pair, facts.mutation, facts.passWrite, facts.pending], [true, true, true, true]);
  const stored = host.window.evidence.events;
  assert.equal(stored.length, 2);
  assert.ok(stored.every((event) => event.childAgentId === "child-1"));
  assert.deepEqual(stored[0]!.candidatePaths, ["index.ts"]);
  assert.match(stored[0]!.detail ?? "", /index\.ts/);

  host.note(byChild("child-1", write("a", "same")));
  host.note(byChild("child-1", write("a", "identical", "both", true)));
  const noop = host.stop("a", "complete", true);
  assert.equal(noop.facts.pair, true);
  assert.equal(noop.facts.passWrite, false, "neither a replay nor a proved identical rewrite rearms a pass");

  host.note(byChild("child-1", write("a", "unfinished", "call")));
  const partial = host.stop("a", "complete", true);
  assert.equal(partial.facts.pair, false);
  assert.equal(partial.facts.passWrite, true, "a fresh recognized child write with an unknown outcome still counts");
});

// ---------------------------------------------------------------------------
// The saved form.
// ---------------------------------------------------------------------------

/** An interrupted batch, an open turn, an unclaimed identity: every section but a boundary. */
function openHost(): Host {
  const host = new Host();
  host.prompt("a");
  host.note(write("a", "w1"));
  host.prompt("b");
  host.note(write("b", "w2", "call"));
  host.note(write("z", "early"), true);
  return host;
}
function sealedHost(): Host {
  const host = openHost();
  host.stop("b", "retry");
  return host;
}

test("#1217: a snapshot is plain JSON that shares nothing with the live state", () => {
  for (const host of [openHost(), sealedHost()]) {
    const before = structuredClone(host.state);
    const saved = host.observations.snapshot(host.window) as any;
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved);
    const copy = structuredClone(saved);
    const restored = structuredClone(host.window);
    const observations = new NativeReviewObservations(CWD);
    observations.restore(restored, saved);
    // Neither side can reach the other through the saved value.
    for (const list of [saved.sealed.staged, saved.interval.tools, saved.earlyTools]) list.length = 0;
    assert.deepEqual(host.observations.snapshot(host.window), copy);
    assert.deepEqual(observations.snapshot(restored), copy);
    assert.deepEqual(host.state, before, "neither call touches the window");
  }
});

test("#1217: a snapshot is refused while a review holds the sealed batch, then works again", () => {
  const host = sealedHost();
  const saved = host.observations.snapshot(host.window);
  const cut = host.observations.cut("Stop", "b");
  const release = host.observations.prepare(cut, host.window, true);
  assert.throws(() => host.observations.snapshot(host.window), /cannot be saved while a review holds them/);
  release();
  assert.deepEqual(host.observations.snapshot(host.window), saved);
});

test("#1217: another window inherits no evidence, only the disclosed gap", () => {
  const host = openHost();
  const other = new Host();
  const saved = host.observations.snapshot(other.window) as any;
  assert.deepEqual([saved.interval, saved.sealed, saved.gap], [undefined, undefined, true]);
});

test("#1217: invalid saved data throws and leaves the current evidence alone", () => {
  const sealed = sealedHost();
  const open = openHost();
  const cases: [string, Host, (saved: any) => unknown][] = [
    ["nothing", open, () => undefined],
    ["null", open, () => null],
    ["a list", open, () => []],
    ["an unknown version", open, (s) => { s.version = 2; }],
    ["a missing flag", open, (s) => { delete s.interval.lateGap; }],
    ["a flag of another type", open, (s) => { s.gap = 1; }],
    ["a false marker", open, (s) => { s.interval.tools[0].reviewable = false; }],
    ["an unknown state", open, (s) => { s.interval.state = "paused"; }],
    ["an unsafe turn id", open, (s) => { s.interval.turnId = "a\nb"; }],
    ["an unsafe tool id", open, (s) => { s.interval.tools[0].id = "x".repeat(257); }],
    ["a repeated tool id", open, (s) => { s.interval.tools.push(s.interval.tools[0]); }],
    ["a repeated early id", open, (s) => { s.earlyTools.push(s.earlyTools[0]); }],
    ["too many early ids", open, (s) => { s.earlyTools = Array.from({ length: MAX_UNCLAIMED_TOOL_IDS + 1 }, (_, i) => ({ turnId: "z", toolId: `${i}` })); }],
    ["a retired retention mode of another type", open, (s) => { s.interval.rollingPayload = 1; }],
    ["a child tool id with no call id", open, (s) => { s.interval.tools[0].id = "child-1\0"; }],
    ["an unknown phase", open, (s) => { s.interval.tools[0].phases = 4; }],
    ["a mutation with no call", open, (s) => { s.interval.tools[0].phases = 2; }],
    ["a no-op proof with no result", open, (s) => { s.interval.tools[0].unchanged = true; }],
    ["a tool from a later exchange", open, (s) => { s.interval.tools[0].exchangeSequence = 2; }],
    ["an exchange never allocated", open, (s) => { s.interval.exchange = { sequence: 9, live: false }; }],
    ["a live exchange the window does not have", open, (s) => { s.sealed.exchange.live = false; }],
    ["an unknown fragment phase", open, (s) => { s.interval.staged[0].phase = "tool_guess"; }],
    ["an oversized fragment", open, (s) => { s.interval.staged[0].summary = "x".repeat(2000); }],
    ["a fragment without paths", open, (s) => { delete s.sealed.staged[0].candidatePaths; }],
    ["a sparse list", open, (s) => { s.sealed.staged = Array(3); }],
    ["missing owed facts", open, (s) => { delete s.sealed.owed; }],
    ["an interrupted response with no interruption", open, (s) => { s.sealed.interrupted = false; s.sealed.interruptedResponse = true; }],
    ["an opening for another turn's tools", open, (s) => { s.opening.turnId = "q"; }],
    ["a boundary on an open turn", open, (s) => { s.interval.boundary = { start: 0, incomplete: false, overflow: false, owed: s.sealed.owed }; }],
    ["a boundary past its batch", sealed, (s) => { s.interval.boundary.start = 99; }],
    ["a boundary with no batch", sealed, (s) => { delete s.sealed; }],
    ["fragments staged after the cut", sealed, (s) => { s.interval.staged = [s.sealed.staged[0]]; }],
  ];
  for (const [name, host, change] of cases) {
    const before = host.observations.snapshot(host.window) as any;
    const saved = structuredClone(before);
    const changed = change(saved);
    const value = changed === undefined && name !== "nothing" ? saved : changed;
    assert.throws(() => host.observations.restore(host.window, value), /Saved hosted review observations are invalid/, name);
    assert.deepEqual(host.observations.snapshot(host.window), before, name);
  }
  const ended = structuredClone(open.window);
  ended.activeExchange = undefined;
  assert.throws(() => new NativeReviewObservations(CWD).restore(ended, open.observations.snapshot(open.window)), /invalid/);
});

test("#1260: evidence saved under the retired event limit restores with its disclosed loss", () => {
  for (const rollingPayload of [true, false]) {
    const host = openHost();
    const saved = host.observations.snapshot(host.window) as any;
    Object.assign(saved.interval, { rollingPayload, overflow: true });
    host.observations.restore(host.window, saved);
    for (let index = 0; index < 130; index += 1) host.note(write("b", `n${index}`));
    const { events, facts, notes } = host.stop("b", "complete");
    assert.deepEqual(events, [call("w1", 1), result("w1", 1), call("w2", 1), ...pairs(130, "n", 1)]);
    assert.equal(facts.risk, true);
    assert.match(notes.join("\n"), /observation limit was reached/);
  }
});
