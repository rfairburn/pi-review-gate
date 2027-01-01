/**
 * Owner tests for the two optional exchanges on the VIEWER side of one roster
 * channel (#796).
 *
 * The exchange cases drive the Saved or the Review-settings owner alone, with a
 * scripted authority and a send queue the test dispatches one write at a time, so
 * a request can be superseded, expire, or lose its run at the exact point under
 * test. The binding cases drive the real viewer over a channel whose writes
 * settle one at a time, which pins what the exchanges share with every other
 * request and who ends the channel. Time moves only when a test moves it, and no
 * socket, process, or file is touched.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import {
  REVIEW_SETTINGS_EMPTY_SHA256,
  reviewSettingsPayloadLimit,
  type OwnerReviewSettingsPolicyState,
} from "../src/session-host/network/peer-review-settings";
import type { OwnerSavedEntry, OwnerSavedPolicy } from "../src/session-host/network/peer-saved";
import { attachRosterBridgeViewer } from "../src/session-host/network/roster-bridge-client";
import type {
  ViewerExchangeAuthority,
  ViewerExchangeSend,
  ViewerSendGate,
  ViewerSendOutcome,
} from "../src/session-host/network/roster-bridge-client-exchange";
import { ViewerReviewSettingsExchange } from "../src/session-host/network/roster-bridge-client-review-settings";
import { ViewerSavedExchange, type SavedOwnerFrame } from "../src/session-host/network/roster-bridge-client-saved";
import {
  ROSTER_BRIDGE_CLOSE_CAPABILITY,
  ROSTER_BRIDGE_MAJOR,
  ROSTER_BRIDGE_MINOR,
  ROSTER_BRIDGE_REQUIRED_CAPABILITY,
  ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
  ROSTER_BRIDGE_SAVED_CAPABILITY,
  ROSTER_BRIDGE_SERVICE,
  decodeRosterBridgeFrame,
  encodeRosterBridgeFrame,
  resolveRosterBridgeBounds,
  type RosterBridgeBounds,
  type RosterBridgeFrame,
  type RosterBridgeSavedRequestFrame,
  type RosterBridgeSavedWindowBeginFrame,
} from "../src/session-host/network/roster-bridge-protocol";

const RUN = "run-1";
const UNKNOWN = { kind: "unknown" };
const ENTRY = { hostRunId: RUN, catalogId: "catalog-1", resultId: "result-1", entryId: "entry-1" };
const LIST = { hostRunId: RUN, query: "", offset: 0, count: 10 };
const STARTED = { kind: "started", hostRunId: RUN, rowId: "row-1" } as const;
const notSent = (reason: string): unknown => ({ kind: "not-sent", reason });
const ownerResult = (outcome: unknown): unknown => ({ kind: "owner-result", outcome });
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const sha256 = (value: Uint8Array): string => createHash("sha256").update(value).digest("hex");
const SETTINGS = json({ a: 1 });
/** Two 16 KiB-bounded fragments, so its save is begin, chunk, chunk, end. */
const LARGE = json({ catalog: "c".repeat(20 * 1024) });

/** Let every already queued continuation run; no time passes. */
const settleMicrotasks = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function savedEntry(id: string, caption = id): OwnerSavedEntry {
  return { entryId: id, sessionId: `session-${id}`, file: `/saved/${id}`, caption, cwd: "/work" };
}

/** What a request has settled with so far; `undefined` while it is still pending. */
function watch<Result>(promise: Promise<Result>): { result: Result | undefined } {
  const seen: { result: Result | undefined } = { result: undefined };
  void promise.then((result) => {
    seen.result = result;
  });
  return seen;
}

/** The facts and the ordered queue any viewer exchange may ask its binding for. */
function laneHarness(t: TestContext, overrides: Partial<RosterBridgeBounds> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const bounds = resolveRosterBridgeBounds({
    createResultTimeoutMs: 1_000, transferIdleTimeoutMs: 400, ...overrides,
  });
  const state = { admitting: true, live: true, granted: true, run: RUN as string | null };
  const authority: ViewerExchangeAuthority = {
    admitting: () => state.admitting,
    live: () => state.live,
    granted: () => state.granted,
    runCurrent: (hostRunId) => state.run === hostRunId,
  };
  const queue: {
    readonly frame: RosterBridgeFrame;
    readonly gate: ViewerSendGate;
    readonly onSubmit: (() => void) | undefined;
    readonly settle: (outcome: ViewerSendOutcome) => void;
  }[] = [];
  const submitted: RosterBridgeFrame[] = [];
  const send: ViewerExchangeSend = (frame, gate, onSubmit) => new Promise((settle) => {
    queue.push({ frame, gate, onSubmit, settle });
  });
  /**
   * Run the head write up to the transport; the returned call settles that write.
   * A write its gate refused is already settled and never counts as submitted.
   */
  async function dispatch(): Promise<(written?: boolean) => Promise<void>> {
    const write = queue.shift();
    assert.ok(write, "a write is queued");
    const decision = write.gate();
    if (!decision.allow) {
      write.settle({ ok: false, sent: false, reason: decision.reason });
      await settleMicrotasks();
      return settleMicrotasks;
    }
    write.onSubmit?.();
    submitted.push(decodeRosterBridgeFrame(encodeRosterBridgeFrame(write.frame, bounds), bounds));
    return (written = true) => {
      write.settle(written ? { ok: true } : { ok: false, sent: true });
      return settleMicrotasks();
    };
  }
  return {
    state,
    authority,
    send,
    bounds,
    queue,
    submitted,
    dispatch,
    /** Write every queued frame, including the ones each completed write brings. */
    async drain(): Promise<void> {
      while (queue.length > 0) await (await dispatch())();
    },
    /** Move the clock without dispatching a timer that became due. */
    skip: (ms: number): void => t.mock.timers.setTime(Date.now() + ms),
    tick: (ms: number): void => t.mock.timers.tick(ms),
  };
}

// ------------------------------------------------------------- saved exchange

function savedHarness(t: TestContext, overrides: Partial<RosterBridgeBounds> = {}) {
  const lane = laneHarness(t, overrides);
  const policies: (OwnerSavedPolicy | undefined)[] = [];
  const exchange = new ViewerSavedExchange(lane.authority, lane.send, lane.bounds, (policy) => {
    policies.push(policy);
    throw new Error("a presentation callback is never load-bearing");
  });
  const last = (): RosterBridgeSavedRequestFrame => {
    const frame = lane.submitted.at(-1);
    assert.ok(frame !== undefined && "requestId" in frame && "sequence" in frame && frame.type.startsWith("saved_"));
    return frame as RosterBridgeSavedRequestFrame;
  };
  return {
    ...lane,
    exchange,
    saved: exchange.viewer,
    policies,
    last,
    /** Submit one list and write it, so its owner frames may arrive. */
    async listed() {
      const answer = watch(exchange.viewer.list(LIST));
      await lane.drain();
      return { answer, requestId: last().requestId };
    },
  };
}

function windowBegin(
  requestId: string,
  overrides: Partial<RosterBridgeSavedWindowBeginFrame> = {},
): RosterBridgeSavedWindowBeginFrame {
  return {
    type: "saved_window_begin", requestId, hostRunId: RUN, catalogId: "catalog-1", resultId: "result-1",
    total: 2, issueCount: 0, offset: 0, rows: 2, pageCount: 2, ...overrides,
  };
}

const page = (requestId: string, pageIndex: number, ...ids: string[]): SavedOwnerFrame =>
  ({ type: "saved_window_page", requestId, pageIndex, entries: ids.map((id) => savedEntry(id)) });
const windowEnd = (requestId: string, rows = 2, pageCount = 2): SavedOwnerFrame =>
  ({ type: "saved_window_end", requestId, rows, pageCount });
const fragment = (requestId: string, pageIndex: number, part: number, parts: number, text: string): SavedOwnerFrame =>
  ({ type: "saved_window_fragment", requestId, pageIndex, part, parts, text });

test("saved: admission refuses in a fixed order and only an admitted request takes a number", async (t) => {
  const h = savedHarness(t, { maxFrameBytes: 1_024, maxPageBytes: 1_024 });
  const malformed = { ...LIST, count: 0 };
  h.state.admitting = false;
  h.state.granted = false;
  h.state.run = null;
  assert.deepEqual(await h.saved.list(malformed), notSent("not-ready"));
  h.state.admitting = true;
  assert.equal(h.saved.supported, false);
  assert.deepEqual(await h.saved.list(malformed), notSent("capability-unsupported"));
  h.state.granted = true;
  assert.equal(h.saved.supported, true);
  assert.deepEqual(await h.saved.list(malformed), notSent("invalid-request"));
  assert.deepEqual(await h.saved.list(LIST), notSent("target-unavailable"));
  h.state.run = RUN;
  // One frame must carry the whole query.
  assert.deepEqual(await h.saved.list({ ...LIST, query: "q".repeat(1_024) }), notSent("invalid-request"));
  assert.equal(h.queue.length, 0);
  assert.equal(h.exchange.inFlight, false);

  const reads: string[] = [];
  const resume = watch(h.saved.resume(new Proxy(ENTRY, {
    get(target, key, receiver) {
      reads.push(String(key));
      return Reflect.get(target, key, receiver);
    },
  })));
  assert.deepEqual(reads, ["hostRunId", "offset", "count", "catalogId", "resultId", "entryId"]);
  assert.deepEqual(Object.keys(h.queue[0]!.frame),
    ["type", "requestId", "hostRunId", "catalogId", "resultId", "entryId", "sequence"]);
  await h.drain();
  assert.equal(h.last().sequence, 1, "no refused request consumed a number");
  assert.equal(resume.result, undefined);
});

test("saved: every operation refuses a request it could not carry exactly", async (t) => {
  const h = savedHarness(t, { maxSnapshotRows: 32 });
  const bad = "not an id";
  const window = { hostRunId: RUN, catalogId: "catalog-1", resultId: "result-1", offset: 0, count: 10 };
  const loose = h.saved as unknown as Record<string, (request: unknown) => Promise<unknown>>;
  const cases: readonly [string, unknown][] = [
    ["list", null],
    ["list", [LIST]],
    ["list", { ...LIST, hostRunId: bad }],
    ["list", { ...LIST, query: "\ud800" }],
    ["list", { ...LIST, offset: -1 }],
    ["list", { ...LIST, count: 33 }],
    ["list", { ...LIST, count: 1.5 }],
    ["search", { ...LIST }],
    ["window", { ...window, resultId: bad }],
    ["window", { ...window, offset: "0" }],
    ["resume", { ...ENTRY, entryId: bad }],
    ["remove", { ...ENTRY }],
    ["remove", { ...ENTRY, confirmed: "yes" }],
  ];
  for (const [operation, request] of cases) {
    assert.deepEqual(await loose[operation](request), notSent("invalid-request"), `${operation} ${JSON.stringify(request)}`);
  }
  assert.equal(h.exchange.inFlight, false);
});

test("saved: a newer read supersedes an older one, before and after it was written", async (t) => {
  const h = savedHarness(t);
  const first = watch(h.saved.list(LIST));
  await (await h.dispatch())();
  const firstId = h.last().requestId;
  const second = watch(h.saved.search({ ...LIST, catalogId: "catalog-1", query: "b" }));
  const third = watch(h.saved.list({ ...LIST, query: "c" }));
  await settleMicrotasks();
  assert.deepEqual([first.result, second.result, third.result], [UNKNOWN, UNKNOWN, undefined]);

  // The superseded read was still queued: its gate keeps it off the transport.
  await h.drain();
  assert.deepEqual(h.submitted.map((frame) => "sequence" in frame && frame.sequence), [1, 3]);
  assert.equal(h.exchange.receive(windowBegin(firstId)), "handled", "a superseded answer is noise, not a violation");
  assert.equal(h.exchange.inFlight, true);
  h.exchange.receive({ type: "saved_window_result", requestId: h.last().requestId, outcome: { kind: "unavailable" } });
  await settleMicrotasks();
  assert.deepEqual(third.result, ownerResult({ kind: "unavailable" }));
});

test("saved: a mutation is never superseded and never supersedes a read", async (t) => {
  const h = savedHarness(t);
  const read = watch(h.saved.list(LIST));
  assert.deepEqual(await h.saved.resume(ENTRY), notSent("busy"));
  assert.deepEqual(await h.saved.remove({ ...ENTRY, confirmed: true }), notSent("busy"));
  assert.equal(read.result, undefined);
  await h.drain();
  h.exchange.receive({ type: "saved_window_result", requestId: h.last().requestId, outcome: { kind: "unknown" } });

  const remove = watch(h.saved.remove({ ...ENTRY, confirmed: true }));
  assert.deepEqual(await h.saved.list(LIST), notSent("busy"));
  assert.deepEqual(await h.saved.resume(ENTRY), notSent("busy"));
  await h.drain();
  assert.equal(h.last().sequence, 2);
  h.exchange.receive({
    type: "saved_delete_result", requestId: h.last().requestId, outcome: { kind: "deleted", method: "trash" },
  });
  await settleMicrotasks();
  assert.deepEqual(remove.result, ownerResult({ kind: "deleted", method: "trash" }));
  assert.equal(h.exchange.inFlight, false);
});

test("saved: a window is published whole, from pages and a reassembled entry", async (t) => {
  const h = savedHarness(t);
  const { answer, requestId } = await h.listed();
  const big = JSON.stringify(savedEntry("big", "x".repeat(200)));
  const frames = [
    windowBegin(requestId, { total: 9, issueCount: 3, rows: 3, pageCount: 4 }),
    page(requestId, 0, "a"),
    fragment(requestId, 1, 0, 2, big.slice(0, 90)),
    fragment(requestId, 2, 1, 2, big.slice(90)),
    page(requestId, 3, "b"),
  ];
  for (const frame of frames) {
    // Each accepted step restarts the idle wait, so the whole may outlast one wait.
    h.tick(399);
    assert.equal(h.exchange.receive(frame), "handled");
    await settleMicrotasks();
    assert.equal(answer.result, undefined, `nothing is published after ${frame.type}`);
  }
  assert.equal(h.exchange.receive(windowEnd(requestId, 3, 4)), "handled");
  await settleMicrotasks();
  assert.deepEqual(answer.result, ownerResult({
    kind: "window", hostRunId: RUN, catalogId: "catalog-1", resultId: "result-1",
    total: 9, issueCount: 3, offset: 0,
    entries: [savedEntry("a"), savedEntry("big", "x".repeat(200)), savedEntry("b")],
  }));
  h.tick(5_000);
  assert.equal(h.exchange.receive(windowEnd(requestId, 3, 4)), "handled", "a settled id resolves nothing");
});

test("saved: incoherent transfers settle unknown and report a violation", async (t) => {
  const h = savedHarness(t);
  const text = JSON.stringify(savedEntry("a"));
  const cases: readonly [string, (id: string) => readonly SavedOwnerFrame[]][] = [
    ["another run", (id) => [windowBegin(id, { hostRunId: "run-2" })]],
    ["another offset", (id) => [windowBegin(id, { offset: 1, rows: 1, pageCount: 1 })]],
    ["more rows than asked", (id) => [windowBegin(id, { total: 50, rows: 11 })]],
    ["no progress", (id) => [windowBegin(id, { rows: 0, pageCount: 0 })]],
    ["a second begin", (id) => [windowBegin(id), windowBegin(id)]],
    ["a page before begin", (id) => [page(id, 0, "a")]],
    ["an end before begin", (id) => [windowEnd(id)]],
    ["a skipped page", (id) => [windowBegin(id), page(id, 1, "a")]],
    ["an empty page", (id) => [windowBegin(id), page(id, 0)]],
    ["a duplicate entry", (id) => [windowBegin(id), page(id, 0, "a"), page(id, 1, "a")]],
    ["a duplicate entry in one page", (id) => [windowBegin(id), page(id, 0, "a", "a")]],
    ["rows past the announcement", (id) => [windowBegin(id), page(id, 0, "a", "b", "c")]],
    ["a page past the announcement", (id) => [windowBegin(id, { pageCount: 1 }), page(id, 0, "a"), page(id, 1, "b")]],
    ["a missing page", (id) => [windowBegin(id), page(id, 0, "a", "b"), windowEnd(id)]],
    ["missing rows", (id) => [windowBegin(id, { pageCount: 1 }), page(id, 0, "a"), windowEnd(id, 2, 1)]],
    ["a different end", (id) => [windowBegin(id, { pageCount: 1 }), page(id, 0, "a", "b"), windowEnd(id, 1, 1)]],
    ["a fragment that starts late", (id) => [windowBegin(id), fragment(id, 0, 1, 2, text)]],
    ["a changed part count", (id) => [
      windowBegin(id, { pageCount: 3 }), fragment(id, 0, 0, 2, text.slice(0, 9)), fragment(id, 1, 1, 3, text.slice(9)),
    ]],
    ["a page inside an entry", (id) => [
      windowBegin(id, { pageCount: 3 }), fragment(id, 0, 0, 2, text.slice(0, 9)), page(id, 1, "b"),
    ]],
    ["an end inside an entry", (id) => [
      windowBegin(id, { rows: 1, pageCount: 1 }), fragment(id, 0, 0, 2, text.slice(0, 9)), windowEnd(id, 1, 1),
    ]],
    ["an undecodable entry", (id) => [windowBegin(id), fragment(id, 0, 0, 1, `${text} `)]],
    ["a reassembled duplicate", (id) => [windowBegin(id), page(id, 0, "a"), fragment(id, 1, 0, 1, text)]],
    ["a resume answer", (id) => [{ type: "saved_resume_result", requestId: id, outcome: STARTED }]],
    ["a delete answer", (id) => [{ type: "saved_delete_result", requestId: id, outcome: { kind: "unknown" } }]],
  ];
  for (const [name, build] of cases) {
    const { answer, requestId } = await h.listed();
    const verdicts = build(requestId).map((frame) => h.exchange.receive(frame));
    await settleMicrotasks();
    assert.equal(verdicts.pop(), "violation", name);
    assert.deepEqual(new Set(verdicts), new Set(verdicts.length > 0 ? ["handled"] : []), name);
    assert.deepEqual(answer.result, UNKNOWN, name);
    assert.equal(h.exchange.inFlight, false, name);
  }
});

test("saved: a search keeps its catalog and a window keeps its result", async (t) => {
  const h = savedHarness(t);
  const named = { hostRunId: RUN, catalogId: "catalog-1", resultId: "result-1", offset: 0, count: 10 };
  const answers = async (
    submit: () => Promise<unknown>,
    overrides: Partial<RosterBridgeSavedWindowBeginFrame>,
  ): Promise<string> => {
    void submit();
    await h.drain();
    const verdict = h.exchange.receive(windowBegin(h.last().requestId, overrides));
    h.exchange.endChannel();
    return verdict;
  };
  const otherResult = { resultId: "result-2" };
  const otherCatalog = { catalogId: "catalog-2" };
  assert.equal(await answers(() => h.saved.list(LIST), { ...otherCatalog, ...otherResult }), "handled");
  assert.equal(await answers(() => h.saved.search({ ...named, query: "q" }), otherResult), "handled");
  assert.equal(await answers(() => h.saved.search({ ...named, query: "q" }), otherCatalog), "violation");
  assert.equal(await answers(() => h.saved.window(named), {}), "handled");
  assert.equal(await answers(() => h.saved.window(named), otherResult), "violation");
});

test("saved: a window beyond this side's byte budget is unknown, not a peer fault", async (t) => {
  const h = savedHarness(t, { maxFrameBytes: 4_096, maxPageBytes: 512, maxSnapshotBytes: 600 });
  const text = JSON.stringify(savedEntry("big", "x".repeat(900)));
  for (const overflow of [
    (id: string) => page(id, 0, ..."abcdefghij"),
    (id: string) => fragment(id, 0, 0, 2, text.slice(0, 700)),
  ]) {
    const { answer, requestId } = await h.listed();
    h.exchange.receive(windowBegin(requestId, { total: 10, rows: 10, pageCount: 2 }));
    assert.equal(h.exchange.receive(overflow(requestId)), "handled");
    await settleMicrotasks();
    assert.deepEqual(answer.result, UNKNOWN);
  }
});

test("saved: a started answer about another run establishes nothing", async (t) => {
  const h = savedHarness(t);
  const resume = watch(h.saved.resume(ENTRY));
  await h.drain();
  const outcome = { ...STARTED, hostRunId: "run-2" };
  assert.equal(h.exchange.receive({ type: "saved_resume_result", requestId: h.last().requestId, outcome }), "handled");
  await settleMicrotasks();
  assert.deepEqual(resume.result, UNKNOWN);
});

test("saved: an ended subscription abandons a read but not a mutation", async (t) => {
  const h = savedHarness(t);
  const { answer } = await h.listed();
  assert.equal(h.exchange.receive({ type: "saved_policy", hostRunId: RUN, deleteExposed: true }), "handled");
  h.exchange.receive({ type: "saved_policy", hostRunId: RUN, deleteExposed: true });
  h.exchange.receive({ type: "saved_policy", hostRunId: "run-2", deleteExposed: false });
  assert.deepEqual(h.saved.policy, { hostRunId: RUN, deleteExposed: true });
  h.exchange.endObservation();
  h.exchange.endObservation();
  await settleMicrotasks();
  assert.deepEqual(answer.result, UNKNOWN);
  assert.equal(h.saved.policy, undefined);
  assert.deepEqual(h.policies, [{ hostRunId: RUN, deleteExposed: true }, undefined], "only changes are announced");

  const kept = watch(h.saved.resume(ENTRY));
  await h.drain();
  h.exchange.endObservation();
  h.exchange.receive({ type: "saved_resume_result", requestId: h.last().requestId, outcome: STARTED });
  await settleMicrotasks();
  assert.deepEqual(kept.result, ownerResult(STARTED));

  const lost = watch(h.saved.remove({ ...ENTRY, confirmed: false }));
  await h.drain();
  h.exchange.endChannel();
  await settleMicrotasks();
  assert.deepEqual(lost.result, UNKNOWN);
});

test("saved: the write gate re-proves the request around the caller's fence", async (t) => {
  const h = savedHarness(t);
  const cases: readonly [string, () => boolean, string][] = [
    ["a false fence", () => false, "target-unavailable"],
    ["a throwing fence", () => { throw new Error("gone"); }, "target-unavailable"],
    ["a run lost inside the fence", () => { h.state.run = null; return true; }, "target-unavailable"],
    ["a stop inside the fence", () => { h.state.live = false; return true; }, "not-ready"],
    ["an expiry inside the fence", () => { h.skip(1_001); return true; }, "not-ready"],
  ];
  for (const [name, stillCurrent, reason] of cases) {
    Object.assign(h.state, { live: true, run: RUN });
    const answer = watch(h.saved.list(LIST, { stillCurrent }));
    await h.dispatch();
    assert.deepEqual(answer.result, notSent(reason), name);
  }
  // A run that is already gone never reaches the caller's code at all.
  Object.assign(h.state, { live: true, run: RUN });
  const late = watch(h.saved.list(LIST, { stillCurrent: () => assert.fail("not consulted") }));
  h.state.run = "run-2";
  await h.dispatch();
  assert.deepEqual(late.result, notSent("target-unavailable"));
  assert.equal(h.submitted.length, 0);
});

test("saved: a rejected write and an elapsed wait are unknown, and release the slot", async (t) => {
  const h = savedHarness(t);
  const rejected = watch(h.saved.resume(ENTRY));
  await (await h.dispatch())(false);
  assert.deepEqual(rejected.result, UNKNOWN);

  const silent = watch(h.saved.resume(ENTRY));
  await h.drain();
  h.tick(999);
  await settleMicrotasks();
  assert.equal(silent.result, undefined);
  h.tick(1);
  await settleMicrotasks();
  assert.deepEqual(silent.result, UNKNOWN);
  assert.equal(h.exchange.inFlight, false);
});

test("saved: an answer after the deadline is late even before its timer runs", async (t) => {
  const h = savedHarness(t);
  // Only the clock is mocked here, so the real timer is certainly still pending.
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date"] });
  const answer = watch(h.saved.resume(ENTRY));
  await h.drain();
  t.mock.timers.tick(1_001);
  assert.equal(
    h.exchange.receive({ type: "saved_resume_result", requestId: h.last().requestId, outcome: STARTED }), "handled",
  );
  await settleMicrotasks();
  assert.deepEqual(answer.result, UNKNOWN);
});

// --------------------------------------------------- review-settings exchange

function settingsHarness(t: TestContext, overrides: Partial<RosterBridgeBounds> = {}) {
  const lane = laneHarness(t, overrides);
  const policies: (OwnerReviewSettingsPolicyState | undefined)[] = [];
  const exchange = new ViewerReviewSettingsExchange(lane.authority, lane.send, lane.bounds, (policy) => {
    policies.push(policy);
  });
  return { ...lane, exchange, settings: exchange.viewer, policies, types: () => lane.submitted.map((frame) => frame.type) };
}

const payloadBegin = (requestId: string, payload: Uint8Array, hostRunId = RUN) => ({
  type: "review_settings_payload_begin", requestId, hostRunId, bytes: payload.length, sha256: sha256(payload),
} as const);
const payloadChunk = (requestId: string, index: number, part: Uint8Array) => ({
  type: "review_settings_payload_chunk", requestId, index, data: Buffer.from(part).toString("base64"),
} as const);
const payloadEnd = (requestId: string, chunks: number) =>
  ({ type: "review_settings_payload_end", requestId, chunks } as const);
const accepted = (requestId: string) =>
  ({ type: "review_settings_result", requestId, outcome: { kind: "accepted" } } as const);

test("review settings: admission refuses in a fixed order without consuming a number", async (t) => {
  const h = settingsHarness(t);
  const save = (payload: unknown, hostRunId = RUN): Promise<unknown> =>
    h.settings.save({ hostRunId, payload: payload as Uint8Array });
  Object.assign(h.state, { admitting: false, granted: false, run: null });
  assert.deepEqual(await save("text", "not an id"), notSent("not-ready"));
  h.state.admitting = true;
  assert.deepEqual(await save("text", "not an id"), notSent("capability-unsupported"));
  h.state.granted = true;
  assert.deepEqual(await save("text", "not an id"), notSent("invalid-request"));
  assert.deepEqual(await save("text"), notSent("target-unavailable"));
  h.state.run = RUN;
  assert.deepEqual(await save("text"), notSent("invalid-request"));
  assert.deepEqual(await save(new TextEncoder().encode("{")), notSent("invalid-request"));
  const supplied = { hostRunId: RUN, payload: undefined };
  assert.deepEqual(await h.settings.load(supplied), notSent("invalid-request"), "a load never drops a payload silently");

  const load = watch(h.settings.load({ hostRunId: RUN }));
  // Busy is decided before the payload is looked at.
  assert.deepEqual(await save("text"), notSent("busy"));
  await h.drain();
  assert.deepEqual(h.submitted, [{
    type: "review_settings_begin", requestId: "1", hostRunId: RUN, operation: "load", sequence: 1,
    bytes: 0, sha256: REVIEW_SETTINGS_EMPTY_SHA256,
  }]);
  assert.equal(load.result, undefined);
});

test("review settings: an oversized save is refused by size before its content", async (t) => {
  const h = settingsHarness(t, { maxFrameBytes: 514, maxPageBytes: 514 });
  const limit = reviewSettingsPayloadLimit(514);
  assert.deepEqual(
    await h.settings.save({ hostRunId: RUN, payload: new Uint8Array(limit + 1) }), notSent("limit"),
  );
  assert.deepEqual(
    await h.settings.save({ hostRunId: RUN, payload: new Uint8Array(limit) }), notSent("invalid-request"),
  );
  assert.equal(h.exchange.inFlight, false);
});

test("review settings: a save queues one frame at a time and copies the caller's bytes", async (t) => {
  const h = settingsHarness(t);
  const mine = Uint8Array.from(LARGE);
  const answer = watch(h.settings.save({ hostRunId: RUN, payload: mine }));
  mine.fill(0);
  while (h.queue.length > 0) {
    assert.equal(h.queue.length, 1, "the next frame waits for the previous write");
    await (await h.dispatch())();
  }
  assert.deepEqual(h.types(), [
    "review_settings_begin", "review_settings_chunk", "review_settings_chunk", "review_settings_end",
  ]);
  const [begin] = h.submitted;
  assert.ok(begin.type === "review_settings_begin");
  assert.equal(begin.sha256, sha256(LARGE));
  const sent = h.submitted.flatMap((frame) =>
    frame.type === "review_settings_chunk" ? [Buffer.from(frame.data, "base64")] : []);
  assert.deepEqual(Buffer.concat(sent), Buffer.from(LARGE));
  const receipt = { disabledTaskIds: ["nightly"], additionalDisabledCount: 2 };
  h.exchange.receive({ type: "review_settings_result", requestId: "1", outcome: { kind: "accepted", receipt } });
  await settleMicrotasks();
  assert.deepEqual(answer.result, ownerResult({ kind: "accepted", receipt }));
});

test("review settings: acceptance counts only once the end frame was submitted", async (t) => {
  const h = settingsHarness(t);
  const early = watch(h.settings.save({ hostRunId: RUN, payload: SETTINGS }));
  assert.equal(h.exchange.receive(accepted("1")), "handled", "nothing was submitted, so nothing is answered");
  await (await h.dispatch())();
  assert.equal(h.exchange.receive(accepted("1")), "violation");
  await settleMicrotasks();
  assert.deepEqual(early.result, UNKNOWN);
  await h.drain();
  assert.deepEqual(h.types(), ["review_settings_begin"], "the rest of an abandoned save is never sent");

  const save = watch(h.settings.save({ hostRunId: RUN, payload: SETTINGS }));
  await (await h.dispatch())();
  await (await h.dispatch())();
  // The end reached the transport, but its write has not settled yet.
  const settleEnd = await h.dispatch();
  assert.equal(h.exchange.receive(accepted("2")), "handled");
  await settleEnd();
  assert.deepEqual(save.result, ownerResult({ kind: "accepted" }));
});

test("review settings: an early refusal ends a save without another frame", async (t) => {
  const h = settingsHarness(t);
  const save = watch(h.settings.save({ hostRunId: RUN, payload: LARGE }));
  await (await h.dispatch())();
  const outcome = { kind: "refused", reason: "policy" } as const;
  assert.equal(h.exchange.receive({ type: "review_settings_result", requestId: "1", outcome }), "handled");
  await h.drain();
  assert.deepEqual(save.result, ownerResult(outcome));
  assert.deepEqual(h.types(), ["review_settings_begin"]);
});

test("review settings: an interrupted request is not-sent only before its first frame", async (t) => {
  const h = settingsHarness(t);
  const save = () => watch(h.settings.save({ hostRunId: RUN, payload: SETTINGS }));

  const unsent = save();
  h.exchange.endObservation();
  await settleMicrotasks();
  assert.deepEqual(unsent.result, notSent("not-ready"));
  await h.drain();

  const timedOut = save();
  h.tick(1_000);
  await settleMicrotasks();
  assert.deepEqual(timedOut.result, notSent("not-ready"));
  await h.drain();

  const refusedFirst = save();
  h.state.run = null;
  await h.drain();
  assert.deepEqual(refusedFirst.result, notSent("target-unavailable"));
  assert.equal(h.submitted.length, 0);

  h.state.run = RUN;
  const refusedLater = save();
  await (await h.dispatch())();
  h.state.run = null;
  await h.drain();
  assert.deepEqual(refusedLater.result, UNKNOWN, "the same refusal after a frame was submitted proves nothing");

  h.state.run = RUN;
  const rejected = save();
  await (await h.dispatch())(false);
  assert.deepEqual(rejected.result, UNKNOWN);

  const silent = watch(h.settings.load({ hostRunId: RUN }));
  await h.drain();
  h.tick(1_000);
  await settleMicrotasks();
  assert.deepEqual(silent.result, UNKNOWN);
  assert.deepEqual(
    h.submitted.map((frame) => "requestId" in frame && frame.requestId), ["4", "5", "6"], "no number is reused",
  );
});

test("review settings: a load becomes data only as one exact transfer", async (t) => {
  const h = settingsHarness(t);
  const half = LARGE.length >> 1;
  const load = watch(h.settings.load({ hostRunId: RUN }));
  await h.drain();
  for (const frame of [
    payloadBegin("1", LARGE),
    payloadChunk("1", 0, LARGE.subarray(0, half)),
    payloadChunk("1", 1, LARGE.subarray(half)),
  ]) {
    h.tick(399);
    assert.equal(h.exchange.receive(frame), "handled");
    await settleMicrotasks();
    assert.equal(load.result, undefined);
  }
  assert.equal(h.exchange.receive(payloadEnd("1", 2)), "handled");
  await settleMicrotasks();
  assert.deepEqual(load.result, ownerResult({ kind: "loaded", payload: LARGE }));

  const text = new TextEncoder().encode("{");
  const cases: readonly [string, (id: string) => Parameters<typeof h.exchange.receive>[0][]][] = [
    ["another run", (id) => [payloadBegin(id, SETTINGS, "run-2")]],
    ["a second begin", (id) => [payloadBegin(id, SETTINGS), payloadBegin(id, SETTINGS)]],
    ["a chunk before begin", (id) => [payloadChunk(id, 0, SETTINGS)]],
    ["an end before begin", (id) => [payloadEnd(id, 1)]],
    ["a skipped chunk", (id) => [payloadBegin(id, SETTINGS), payloadChunk(id, 1, SETTINGS)]],
    ["a wrong chunk count", (id) => [payloadBegin(id, SETTINGS), payloadChunk(id, 0, SETTINGS), payloadEnd(id, 2)]],
    ["a wrong digest", (id) => [
      { ...payloadBegin(id, SETTINGS), sha256: sha256(LARGE) }, payloadChunk(id, 0, SETTINGS), payloadEnd(id, 1),
    ]],
    ["a payload that is not JSON", (id) => [payloadBegin(id, text), payloadChunk(id, 0, text), payloadEnd(id, 1)]],
    ["an acceptance without data", (id) => [accepted(id)]],
  ];
  for (const [index, [name, build]] of cases.entries()) {
    const answer = watch(h.settings.load({ hostRunId: RUN }));
    await h.drain();
    const verdicts = build(String(index + 2)).map((frame) => h.exchange.receive(frame));
    await settleMicrotasks();
    assert.deepEqual(verdicts, [...verdicts.slice(1).map(() => "handled"), "violation"], name);
    assert.deepEqual(answer.result, UNKNOWN, name);
  }

  const save = watch(h.settings.save({ hostRunId: RUN, payload: SETTINGS }));
  await h.drain();
  assert.equal(h.exchange.receive(payloadBegin(String(cases.length + 2), SETTINGS)), "violation");
  await settleMicrotasks();
  assert.deepEqual(save.result, UNKNOWN, "a payload never answers a save");
});

test("review settings: the described opt-in follows the observed run only", (t) => {
  const h = settingsHarness(t);
  const policy = (hostRunId: string, enabled: boolean) =>
    h.exchange.receive({ type: "review_settings_policy", hostRunId, enabled });
  policy("run-2", true);
  assert.equal(h.settings.policy, undefined);
  policy(RUN, false);
  policy(RUN, false);
  policy(RUN, true);
  assert.deepEqual(h.settings.policy, { hostRunId: RUN, enabled: true });
  h.exchange.endObservation();
  h.exchange.endObservation();
  assert.deepEqual(h.policies, [{ hostRunId: RUN, enabled: false }, { hostRunId: RUN, enabled: true }, undefined]);
});

// --------------------------------------------------------------- real binding

/** A channel whose every write stays open until the test settles it. */
class ManualChannel implements PeerByteChannel {
  readonly lane = "app";
  readonly label = "synthetic-viewer";
  readonly peerKey = { keyId: "owner-key", fingerprint: "synthetic-owner" };
  readonly bufferedAmount = 0;
  readonly sent: RosterBridgeFrame[] = [];
  readonly #open: ((written: boolean) => void)[] = [];
  readonly #handlers = new Set<(bytes: Buffer) => void>();
  closes = 0;
  #resolveClosed: (value: PeerChannelClose) => void = () => undefined;
  readonly closed = new Promise<PeerChannelClose>((resolve) => {
    this.#resolveClosed = resolve;
  });

  send(bytes: Uint8Array): Promise<void> {
    this.sent.push(decodeRosterBridgeFrame(Buffer.from(bytes)));
    return new Promise((resolve, reject) => {
      this.#open.push((written) => (written ? resolve() : reject(new Error("lost send"))));
    });
  }

  async close(): Promise<void> {
    this.closes += 1;
    this.#resolveClosed({ code: 1000, reason: "test" });
  }

  onMessage(handler: (bytes: Buffer) => void): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  /** One frame from the owner. */
  owner(frame: RosterBridgeFrame): void {
    const bytes = encodeRosterBridgeFrame(frame);
    for (const handler of [...this.#handlers]) handler(bytes);
  }

  async settle(written = true): Promise<void> {
    const settle = this.#open.shift();
    assert.ok(settle, "a write is outstanding");
    settle(written);
    await settleMicrotasks();
  }

  async drain(): Promise<void> {
    while (this.#open.length > 0) await this.settle();
  }

  types(from = 0): string[] {
    return this.sent.slice(from).map((frame) => frame.type);
  }

  /** The correlation id of the last written request of one kind. */
  requestId(type: RosterBridgeFrame["type"]): string {
    const frame = this.sent.filter((candidate) => candidate.type === type).at(-1);
    assert.ok(frame !== undefined && "requestId" in frame && typeof frame.requestId === "string");
    return frame.requestId;
  }
}

const BOTH = [ROSTER_BRIDGE_SAVED_CAPABILITY, ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY];

/** A real viewer with one complete empty snapshot of {@link RUN}. */
async function bindingHarness(t: TestContext, granted: readonly string[] = BOTH) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const channel = new ManualChannel();
  const events: string[] = [];
  const viewer = attachRosterBridgeViewer({
    channel,
    capabilities: BOTH,
    onSavedPolicy: (policy) => events.push(`saved:${policy?.deleteExposed}`),
    onReviewSettingsPolicy: (policy) => events.push(`settings:${policy?.enabled}`),
    onDiagnostic: (event) => events.push(event.code),
  });
  t.after(() => channel.close());
  await channel.drain();
  channel.owner({
    type: "hello_ack", service: ROSTER_BRIDGE_SERVICE, major: ROSTER_BRIDGE_MAJOR, minor: ROSTER_BRIDGE_MINOR,
    capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ROSTER_BRIDGE_CLOSE_CAPABILITY, ...granted],
  });
  /** Answer the newest subscribe with one complete snapshot of this run. */
  const snapshot = async (revision = 1): Promise<void> => {
    await settleMicrotasks();
    await channel.drain();
    const subscribe = channel.sent.at(-1);
    assert.ok(subscribe?.type === "subscribe");
    const identity = { subscriptionId: subscribe.subscriptionId, transferId: `transfer-${revision}`, revision, totalRows: 0 };
    channel.owner({ type: "snapshot_begin", ...identity, hostRunId: RUN, pageCount: 0 });
    channel.owner({ type: "snapshot_end", ...identity });
  };
  const subscribed = viewer.subscribe();
  await snapshot();
  await subscribed;
  assert.ok(viewer.saved && viewer.reviewSettings);
  channel.sent.length = 0;
  events.length = 0;
  return { channel, viewer, saved: viewer.saved, settings: viewer.reviewSettings, events, snapshot };
}

test("viewer binding: a multi-frame save leaves every other request its turn", async (t) => {
  const h = await bindingHarness(t);
  void h.settings.save({ hostRunId: RUN, payload: LARGE });
  void h.saved.list(LIST);
  void h.viewer.closeSession({ hostRunId: RUN, rowId: "row-1", confirmed: true });
  await settleMicrotasks();
  assert.deepEqual(h.channel.types(), ["review_settings_begin"], "one write is open at a time");
  await h.channel.drain();
  assert.deepEqual(h.channel.types(), [
    "review_settings_begin", "saved_list_request", "close_request",
    "review_settings_chunk", "review_settings_chunk", "review_settings_end",
  ]);
  assert.equal(h.viewer.ownerRequestInFlight, true);
});

test("viewer binding: both exchanges draw on the one bounded send queue", async (t) => {
  const h = await bindingHarness(t);
  const closes = ["row-1", "row-2", "row-3", "row-4"].map((rowId) =>
    watch(h.viewer.closeSession({ hostRunId: RUN, rowId, confirmed: true })));
  assert.deepEqual(await h.saved.list(LIST), notSent("not-ready"));
  assert.deepEqual(await h.settings.load({ hostRunId: RUN }), notSent("not-ready"));
  await h.channel.drain();
  assert.deepEqual(h.channel.types(), Array(4).fill("close_request"));
  assert.ok(closes.every((close) => close.result === undefined));

  void h.saved.list(LIST);
  void h.settings.load({ hostRunId: RUN });
  await settleMicrotasks();
  await h.channel.drain();
  const sequences = h.channel.sent.flatMap((frame) => ("sequence" in frame ? [frame.sequence] : []));
  assert.deepEqual(sequences, [2, 2], "each exchange counts its own attempts, written or not");
});

test("viewer binding: in-flight state is the exchanges' own", async (t) => {
  const h = await bindingHarness(t);
  assert.equal(h.viewer.ownerRequestInFlight, false);
  const resume = watch(h.saved.resume(ENTRY));
  assert.equal(h.viewer.ownerRequestInFlight, true);
  await settleMicrotasks();
  await h.channel.drain();
  h.channel.owner({ type: "saved_resume_result", requestId: h.channel.requestId("saved_resume_request"), outcome: STARTED });
  assert.equal(h.viewer.ownerRequestInFlight, false);
  const load = watch(h.settings.load({ hostRunId: RUN }));
  assert.equal(h.viewer.ownerRequestInFlight, true);
  await settleMicrotasks();
  await h.channel.drain();
  h.channel.owner({ type: "review_settings_result", requestId: "1", outcome: { kind: "refused", reason: "policy" } });
  assert.equal(h.viewer.ownerRequestInFlight, false);
  await settleMicrotasks();
  assert.deepEqual(resume.result, ownerResult(STARTED));
  assert.deepEqual(load.result, ownerResult({ kind: "refused", reason: "policy" }));
});

test("viewer binding: incoherent data for one exchange ends the channel for both", async (t) => {
  for (const culprit of ["saved", "settings"] as const) {
    await t.test(culprit, async (t) => {
      const h = await bindingHarness(t);
      h.channel.owner({ type: "saved_policy", hostRunId: RUN, deleteExposed: true });
      h.channel.owner({ type: "review_settings_policy", hostRunId: RUN, enabled: true });
      const list = watch(h.saved.list(LIST));
      const load = watch(h.settings.load({ hostRunId: RUN }));
      await settleMicrotasks();
      await h.channel.drain();
      const listId = h.channel.requestId("saved_list_request");
      h.channel.sent.length = 0;
      if (culprit === "saved") h.channel.owner(windowEnd(listId));
      else h.channel.owner(payloadEnd("1", 1));
      assert.equal(h.viewer.projection.reason, "protocol-violation", "fenced before the frame handler returns");
      assert.equal(h.viewer.ownerRequestInFlight, false);
      await settleMicrotasks();
      assert.deepEqual([list.result, load.result], [UNKNOWN, UNKNOWN]);
      assert.deepEqual(h.events.slice(0, 5),
        ["saved:true", "settings:true", "protocol_violation", "saved:undefined", "settings:undefined"]);
      assert.equal(h.channel.closes, 1);
      const [error] = h.channel.sent;
      assert.ok(error.type === "error" && error.code === "bad_frame");
      assert.deepEqual(await h.saved.list(LIST), notSent("not-ready"));
      assert.deepEqual(await h.settings.load({ hostRunId: RUN }), notSent("not-ready"));
    });
  }
});

test("viewer binding: a frame of an unacknowledged exchange is a violation", async (t) => {
  const frames: readonly [string, RosterBridgeFrame][] = [
    [ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY, { type: "saved_policy", hostRunId: RUN, deleteExposed: true }],
    [ROSTER_BRIDGE_SAVED_CAPABILITY, { type: "review_settings_policy", hostRunId: RUN, enabled: true }],
  ];
  for (const [granted, frame] of frames) {
    await t.test(frame.type, async (t) => {
      const h = await bindingHarness(t, [granted]);
      const unsupported = frame.type === "saved_policy" ? h.saved : h.settings;
      assert.equal(unsupported.supported, false);
      h.channel.owner(frame);
      assert.equal(unsupported.policy, undefined);
      assert.equal(h.viewer.projection.reason, "protocol-violation");
      assert.equal(h.channel.closes, 1);
    });
  }
});

test("viewer binding: a resync abandons reads and keeps the mutation it cannot cancel", async (t) => {
  const h = await bindingHarness(t);
  h.channel.owner({ type: "saved_policy", hostRunId: RUN, deleteExposed: false });
  const resume = watch(h.saved.resume(ENTRY));
  const load = watch(h.settings.load({ hostRunId: RUN }));
  await settleMicrotasks();
  await h.channel.drain();
  const resync = h.viewer.resync();
  await settleMicrotasks();
  assert.equal(h.saved.policy, undefined);
  assert.deepEqual([resume.result, load.result], [undefined, UNKNOWN]);
  // Between subscriptions no run is observed, so nothing may name one.
  assert.deepEqual(await h.settings.load({ hostRunId: RUN }), notSent("target-unavailable"));
  await h.channel.drain();
  const unsubscribe = h.channel.sent.at(-1);
  assert.ok(unsubscribe?.type === "unsubscribe");
  h.channel.owner({ type: "unsubscribed", subscriptionId: unsubscribe.subscriptionId });
  await h.snapshot(2);
  await resync;
  h.channel.owner({ type: "saved_resume_result", requestId: h.channel.requestId("saved_resume_request"), outcome: STARTED });
  await settleMicrotasks();
  assert.deepEqual(resume.result, ownerResult(STARTED));
});

test("viewer binding: a lost channel stays lost for both exchanges through a later stop", async (t) => {
  const h = await bindingHarness(t);
  h.channel.owner({ type: "saved_policy", hostRunId: RUN, deleteExposed: true });
  const remove = watch(h.saved.remove({ ...ENTRY, confirmed: true }));
  const save = watch(h.settings.save({ hostRunId: RUN, payload: SETTINGS }));
  await settleMicrotasks();
  assert.deepEqual(h.channel.types(), ["saved_delete_request"]);
  await h.channel.close();
  await settleMicrotasks();
  // The delete reached the transport; the save was still waiting behind it.
  assert.deepEqual([remove.result, save.result], [UNKNOWN, notSent("not-ready")]);
  assert.equal(h.viewer.projection.reason, "channel-closed");
  const settled = h.events.length;
  await h.channel.drain();
  await h.viewer.stop();
  assert.equal(h.viewer.projection.reason, "channel-closed", "a later stop does not rewrite the loss");
  assert.deepEqual(h.channel.types(), ["saved_delete_request"], "no queued frame follows the loss");
  assert.deepEqual(h.events.slice(settled).filter((event) => event.includes(":")), [], "policies end only once");
  assert.deepEqual(await h.saved.list(LIST), notSent("not-ready"));
  assert.deepEqual(await h.settings.load({ hostRunId: RUN }), notSent("not-ready"));
});

test("viewer binding: a stop settles both exchanges before it waits for the owner", async (t) => {
  const h = await bindingHarness(t);
  const resume = watch(h.saved.resume(ENTRY));
  const load = watch(h.settings.load({ hostRunId: RUN }));
  await settleMicrotasks();
  await h.channel.drain();
  const stopped = h.viewer.stop();
  assert.equal(h.viewer.ownerRequestInFlight, false);
  assert.deepEqual(await h.saved.list(LIST), notSent("not-ready"));
  await settleMicrotasks();
  assert.deepEqual([resume.result, load.result], [UNKNOWN, UNKNOWN]);
  await h.channel.drain();
  const unsubscribe = h.channel.sent.at(-1);
  assert.ok(unsubscribe?.type === "unsubscribe");
  h.channel.owner({ type: "unsubscribed", subscriptionId: unsubscribe.subscriptionId });
  await stopped;
  assert.equal(h.viewer.projection.reason, "stopped");
});
