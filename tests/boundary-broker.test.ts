/**
 * Delivery owners behind the session-host status broker: when a native hook,
 * MCP, or review delivery gives back what it holds, what a close settles, and
 * what a late owner result may still do. Every transport here is a fake that
 * re-enters the delivery's `close` exactly as the broker's socket teardown does.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";

import { DeliveryCapacity } from "../src/session-host/broker-delivery-primitives";
import { HookDeliveryLane, type HookDelivery, type HookDeliverySource } from "../src/session-host/broker-hook-delivery";
import {
  MAX_NATIVE_MCP_CLAUDE_CONTINUITY_CONNECTIONS,
  MAX_NATIVE_MCP_CODEX_ADMISSIONS,
  MAX_NATIVE_MCP_CODEX_CONNECTIONS,
  McpDeliveryLane,
  mcpAdmissionPolicy,
  type McpCallOutcome,
  type McpDelivery,
  type McpDeliverySource,
} from "../src/session-host/broker-mcp-delivery";
import {
  ReviewDeliveryLane,
  type ReviewDelivery,
  type ReviewDeliverySource,
} from "../src/session-host/broker-review-delivery";
import {
  MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION,
  MAX_NATIVE_MCP_REQUEST_FRAME_BYTES,
  decodeNativeMcpClientFrame,
  encodeNativeMcpClientFrame,
  type NativeMcpClientFrame,
  type NativeMcpRequestFrame,
} from "../src/session-host/native-mcp-protocol";
import { trackNativeReviewHandoff } from "../src/session-host/native-review-handoff";
import type { NativeReviewRequest, NativeReviewVerdict } from "../src/session-host/native-review-hook-protocol";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

/** Lets every already-settled promise reach its owner. */
function settled(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

test("capacity is taken from every bound or none, and one reservation returns once", () => {
  const wide = new DeliveryCapacity(() => 5);
  const narrow = new DeliveryCapacity(() => 1);
  const release = DeliveryCapacity.reserve(wide, narrow);
  assert.ok(release);
  assert.equal(DeliveryCapacity.reserve(wide, narrow), undefined);
  assert.deepEqual([wide.held, narrow.held], [1, 1], "a refused reservation takes nothing from the wider bound");
  const other = DeliveryCapacity.reserve(wide);
  release();
  release();
  assert.deepEqual([wide.held, narrow.held], [1, 0], "a second release cannot give back another holder's unit");
  other?.();
  assert.equal(wide.held, 0);
});

// ---------------------------------------------------------------------------
// Hook and status-line deliveries
// ---------------------------------------------------------------------------

interface HookConnection {
  readonly delivery: HookDelivery;
  readonly log: string[];
  flushRefusal(): void;
  close(): void;
}

function hookConnection(
  source: HookDeliverySource,
  faults: { readonly acknowledge?: boolean; readonly refuse?: boolean } = {},
): HookConnection {
  const log: string[] = [];
  let flushed: (() => void) | undefined;
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    log.push("close");
    delivery.close();
  };
  const delivery: HookDelivery = source.open({
    acknowledge: () => {
      if (faults.acknowledge) throw new Error("socket is gone");
      log.push("ack");
    },
    refuse: (onFlushed) => {
      if (faults.refuse) throw new Error("socket is gone");
      log.push("refusal");
      flushed = onFlushed;
    },
    close,
  });
  return { delivery, log, close, flushRefusal: () => flushed?.() };
}

function deliverHook(connection: HookConnection): void {
  connection.delivery.deliver({
    deliver: () => { connection.log.push("deliver"); },
    refused: () => { connection.log.push("loss"); },
  });
}

test("a hook slot outlives its callback and ACK, and returns once when the connection closes", () => {
  const lane = new HookDeliveryLane(() => 1);
  const source = lane.openSource();
  const first = hookConnection(source);
  deliverHook(first);
  assert.deepEqual(first.log, ["deliver", "ack"]);
  assert.equal(lane.counts().deliveries, 1, "an ACK that was only queued is not a settled delivery");

  const second = hookConnection(source);
  deliverHook(second);
  assert.deepEqual(second.log, ["loss", "refusal"], "the known loss is reported before the refusal is answered");

  first.close();
  first.delivery.close();
  assert.equal(lane.counts().deliveries, 0);
  deliverHook(first);
  assert.deepEqual(first.log, ["deliver", "ack", "close"], "a closed one-shot delivery never runs its callback again");
  second.close();
  assert.deepEqual(lane.counts(), { deliveries: 0, refused: 0 });
});

test("one source cannot use the whole hook lane, and its bound does not reach another source", () => {
  const lane = new HookDeliveryLane(() => undefined);
  const busy = lane.openSource();
  const held = Array.from({ length: 8 }, () => hookConnection(busy));
  held.forEach(deliverHook);
  const over = hookConnection(busy);
  deliverHook(over);
  const other = hookConnection(lane.openSource());
  deliverHook(other);
  assert.deepEqual(over.log, ["loss", "refusal"]);
  assert.deepEqual(other.log, ["deliver", "ack"]);
  assert.deepEqual(lane.counts(), { deliveries: 9, refused: 1 });
  for (const connection of [...held, over, other]) connection.close();
  assert.deepEqual(lane.counts(), { deliveries: 0, refused: 0 });
});

test("a refused hook is counted until its ACK flushes, and past the refusal bound it only closes", () => {
  const lane = new HookDeliveryLane(() => 0);
  const source = lane.openSource();
  const refused = Array.from({ length: 8 }, () => hookConnection(source));
  refused.forEach(deliverHook);
  assert.deepEqual(lane.counts(), { deliveries: 0, refused: 8 });

  const over = hookConnection(source);
  deliverHook(over);
  assert.deepEqual(over.log, ["loss", "close"], "no ACK and no lingering socket at the refusal bound");

  refused[0].flushRefusal();
  assert.deepEqual(refused[0].log, ["loss", "refusal", "close"]);
  assert.equal(lane.counts().refused, 7);
  for (const connection of refused) connection.close();
  assert.equal(lane.counts().refused, 0);
});

test("hook sockets that never finish closing are closed by their own bounded timers", (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lane = new HookDeliveryLane(() => 1);
  const source = lane.openSource();
  const accepted = hookConnection(source);
  const refused = hookConnection(source);
  deliverHook(accepted);
  deliverHook(refused);
  t.mock.timers.tick(249);
  assert.deepEqual(lane.counts(), { deliveries: 1, refused: 1 });
  t.mock.timers.tick(1);
  assert.deepEqual(lane.counts(), { deliveries: 1, refused: 0 });
  t.mock.timers.tick(1749);
  assert.equal(lane.counts().deliveries, 1);
  t.mock.timers.tick(1);
  assert.equal(lane.counts().deliveries, 0);
  assert.deepEqual(accepted.log, ["deliver", "ack", "close"]);
  assert.deepEqual(refused.log, ["loss", "refusal", "close"]);
});

test("a connection closed by its own callback gets no ACK, no refusal slot, and keeps no slot", () => {
  const lane = new HookDeliveryLane(() => 1);
  const source = lane.openSource();
  const released = hookConnection(source);
  released.delivery.deliver({ deliver: () => released.close(), refused: () => assert.fail("admitted") });
  assert.deepEqual(released.log, ["close"]);
  assert.equal(lane.counts().deliveries, 0);

  const holder = hookConnection(source);
  deliverHook(holder);
  const refused = hookConnection(source);
  refused.delivery.deliver({ deliver: () => assert.fail("over bound"), refused: () => refused.close() });
  assert.deepEqual(refused.log, ["close"]);
  assert.deepEqual(lane.counts(), { deliveries: 1, refused: 0 });
  holder.close();
});

test("a hook answer the socket rejects closes the delivery and returns its slot", () => {
  const lane = new HookDeliveryLane(() => 1);
  const source = lane.openSource();
  const accepted = hookConnection(source, { acknowledge: true });
  deliverHook(accepted);
  assert.deepEqual(accepted.log, ["deliver", "close"]);
  const holder = hookConnection(source);
  deliverHook(holder);
  const refused = hookConnection(source, { refuse: true });
  deliverHook(refused);
  assert.deepEqual(refused.log, ["loss", "close"]);
  assert.deepEqual(lane.counts(), { deliveries: 1, refused: 0 });
  holder.close();
});

test("status-line samples have their own budget, and only a real loss moves that source's cutoff", () => {
  const lane = new HookDeliveryLane(() => 1);
  const source = lane.openSource();
  const other = lane.openSource();
  const show = (connection: HookConnection): void => {
    connection.delivery.deliverStatusLine(() => { connection.log.push("show"); });
  };
  const ownerless = hookConnection(source);
  ownerless.delivery.deliverStatusLine(undefined);
  assert.deepEqual(ownerless.log, ["close"]);
  assert.equal(source.statusLineLossAt, undefined, "a source without a display owner loses nothing");

  const shown = [hookConnection(source), hookConnection(source)];
  shown.forEach(show);
  assert.deepEqual(shown.map((connection) => connection.log), [["show", "ack"], ["show", "ack"]]);
  assert.equal(source.statusLineLossAt, undefined, "an admitted sample is no loss");
  const dropped = hookConnection(source);
  show(dropped);
  assert.deepEqual(dropped.log, ["close"], "a dropped sample is neither shown nor acknowledged");
  const lossAt = source.statusLineLossAt;
  assert.equal(typeof lossAt, "number");
  assert.equal(other.statusLineLossAt, undefined);

  assert.deepEqual(lane.counts(), { deliveries: 0, refused: 0 });
  const lifecycle = hookConnection(source);
  deliverHook(lifecycle);
  assert.deepEqual(lifecycle.log, ["deliver", "ack"], "held display samples take no lifecycle slot");

  shown[0].close();
  const next = hookConnection(source);
  show(next);
  assert.deepEqual(next.log, ["show", "ack"]);
  assert.equal(source.statusLineLossAt, lossAt, "a later admitted sample cannot clear the cutoff");
  for (const connection of [...shown, next, lifecycle]) connection.close();
});

// ---------------------------------------------------------------------------
// MCP connections and calls
// ---------------------------------------------------------------------------

interface McpCall {
  readonly seq: number;
  readonly signal: AbortSignal;
  readonly result: Deferred<unknown>;
}

interface McpEndpoint {
  readonly source: McpDeliverySource;
  readonly calls: McpCall[];
  onCall?: (call: McpCall) => void;
}

interface McpConnection {
  readonly delivery: McpDelivery;
  readonly replies: [number, McpCallOutcome][];
  closes: number;
  close(): void;
  send(...frames: NativeMcpClientFrame[]): void;
}

function mcpEndpoint(lane: McpDeliveryLane, policy = mcpAdmissionPolicy("codex", true)): McpEndpoint {
  const calls: McpCall[] = [];
  const endpoint: { onCall?: McpEndpoint["onCall"] } = {};
  const source = lane.openSource(policy, {
    decode: decodeNativeMcpClientFrame,
    invoke: (frame, signal) => {
      const call: McpCall = { seq: frame.seq, signal, result: deferred() };
      calls.push(call);
      endpoint.onCall?.(call);
      return call.result.promise;
    },
  });
  return Object.assign(endpoint, { source, calls });
}

function mcpConnection(source: McpDeliverySource): McpConnection {
  let admitted: McpDelivery | undefined;
  let open = true;
  const connection = {
    replies: [] as [number, McpCallOutcome][],
    closes: 0,
    close: (): void => {
      if (!open) return;
      open = false;
      connection.closes += 1;
      admitted?.close();
    },
    send: (...frames: NativeMcpClientFrame[]): void => {
      admitted?.receive(Buffer.from(frames.map(encodeNativeMcpClientFrame).join(""), "utf8"));
    },
  };
  const delivery = source.admit({
    reply: (frame, outcome) => { connection.replies.push([frame.seq, outcome]); },
    close: connection.close,
  });
  if (typeof delivery === "string") throw new Error(`connection was not admitted: ${delivery}`);
  admitted = delivery;
  return Object.assign(connection, { delivery });
}

const list = (seq: number): NativeMcpRequestFrame => ({ version: 1, type: "native_mcp_request", seq, op: "list" });
const cancel = (seq: number): NativeMcpClientFrame => ({ version: 1, type: "native_mcp_cancel", seq });

test("a closed MCP connection drops its result but keeps its slot until the endpoint settles", async () => {
  const lane = new McpDeliveryLane(() => 1);
  const endpoint = mcpEndpoint(lane);
  const lost = mcpConnection(endpoint.source);
  lost.send(list(1));
  const replacement = mcpConnection(endpoint.source);
  lost.close();
  assert.equal(endpoint.calls[0].signal.aborted, true);
  assert.equal(lane.inFlight, 1, "an abort does not prove that the owner stopped");

  replacement.send(list(1));
  assert.deepEqual(replacement.replies, [[1, { settled: "busy" }]]);
  assert.equal(endpoint.calls.length, 1, "a busy request never reaches the endpoint");

  endpoint.calls[0].result.resolve(["late"]);
  await settled();
  assert.equal(lane.inFlight, 0);
  assert.deepEqual(lost.replies, []);
  assert.equal(replacement.replies.length, 1, "the same seq on another connection never receives the late result");

  replacement.send(list(2));
  endpoint.calls[1].result.reject(new Error("endpoint failed"));
  await settled();
  assert.deepEqual(replacement.replies[1], [2, { settled: "failed" }]);
  assert.equal(lane.inFlight, 0);
});

test("an MCP cancel aborts once, and the call still gets its one answer and returns its one slot", async () => {
  const lane = new McpDeliveryLane(() => undefined);
  const endpoint = mcpEndpoint(lane);
  const connection = mcpConnection(endpoint.source);
  let aborts = 0;
  endpoint.onCall = (call) => call.signal.addEventListener("abort", () => { aborts += 1; });
  connection.send(list(1), list(2), cancel(1), cancel(1));
  assert.equal(aborts, 1);
  assert.deepEqual(endpoint.calls.map((call) => call.signal.aborted), [true, false]);
  assert.equal(lane.inFlight, 2);
  endpoint.calls[0].result.resolve(["finished anyway"]);
  await settled();
  assert.deepEqual(connection.replies, [[1, { settled: "value", value: ["finished anyway"] }]]);
  assert.equal(lane.inFlight, 1);
  connection.send(cancel(1));
  assert.equal(connection.closes, 0, "a cancel crossing its response is normal");
  connection.close();
  endpoint.calls[1].result.resolve([]);
  await settled();
  assert.equal(lane.inFlight, 0);
});

test("the per-connection MCP bound answers busy without the endpoint and frees on settlement", async () => {
  const lane = new McpDeliveryLane(() => undefined);
  const endpoint = mcpEndpoint(lane);
  const connection = mcpConnection(endpoint.source);
  const bound = MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION;
  connection.send(...Array.from({ length: bound + 1 }, (_, index) => list(index + 1)));
  assert.equal(endpoint.calls.length, bound);
  assert.deepEqual(connection.replies, [[bound + 1, { settled: "busy" }]]);
  const other = mcpConnection(endpoint.source);
  other.send(list(1));
  assert.equal(endpoint.calls.length, bound + 1, "one full connection does not fill another");
  endpoint.calls[0].result.resolve([]);
  await settled();
  connection.send(list(bound + 2));
  assert.equal(endpoint.calls.length, bound + 2);
});

test("an MCP endpoint that throws or returns a hostile thenable fails its own call only", async () => {
  const lane = new McpDeliveryLane(() => undefined);
  const source = lane.openSource(mcpAdmissionPolicy("claude", false), {
    decode: decodeNativeMcpClientFrame,
    invoke: (frame) => {
      if (frame.seq === 1) throw new Error("no endpoint");
      if (frame.seq === 2) return { get then(): never { throw new Error("hostile"); } };
      return ["ok"];
    },
  });
  const connection = mcpConnection(source);
  connection.send(list(1), list(2), list(3));
  await settled();
  assert.deepEqual(new Map(connection.replies), new Map<number, McpCallOutcome>([
    [1, { settled: "failed" }], [2, { settled: "failed" }], [3, { settled: "value", value: ["ok"] }],
  ]));
  assert.equal(lane.inFlight, 0);
  assert.equal(connection.closes, 0);
});

test("MCP protocol violations close the connection and abort its work, with nothing after them read", () => {
  const violations: readonly (readonly [string, (connection: McpConnection) => void])[] = [
    ["a cancel for a request never sent", (connection) => connection.send(cancel(6), list(7))],
    ["a reused sequence number", (connection) => connection.send(list(5), list(7))],
    ["an earlier sequence number", (connection) => connection.send(list(4), list(7))],
    ["an undecodable line", (connection) => connection.delivery.receive(Buffer.from("{}\n", "utf8"))],
    ["invalid UTF-8", (connection) => connection.delivery.receive(Buffer.from([0xff, 0x0a]))],
    ["an endless line", (connection) => connection.delivery.receive(Buffer.alloc(MAX_NATIVE_MCP_REQUEST_FRAME_BYTES, 0x20))],
  ];
  for (const [name, violate] of violations) {
    const endpoint = mcpEndpoint(new McpDeliveryLane(() => undefined));
    const connection = mcpConnection(endpoint.source);
    connection.send(list(5));
    violate(connection);
    assert.equal(connection.closes, 1, name);
    assert.equal(endpoint.calls[0].signal.aborted, true, name);
    connection.send(list(8));
    assert.equal(endpoint.calls.length, 1, name);
    assert.deepEqual(connection.replies, [], name);
  }
});

test("a frame split across reads belongs to the connection that received its first byte", () => {
  const endpoint = mcpEndpoint(new McpDeliveryLane(() => undefined));
  const [first, second] = [mcpConnection(endpoint.source), mcpConnection(endpoint.source)];
  const bytes = Buffer.from(encodeNativeMcpClientFrame(list(1)), "utf8");
  first.delivery.receive(bytes.subarray(0, 10));
  second.send(list(3));
  first.delivery.receive(bytes.subarray(10));
  assert.deepEqual(endpoint.calls.map((call) => call.seq), [3, 1]);
  assert.equal(first.closes + second.closes, 0);
});

test("each MCP admission policy bounds live and lifetime connections without evicting a live one", () => {
  const transport = { reply: () => undefined, close: () => assert.fail("a live connection was evicted") };
  const admit = (source: McpDeliverySource, count: number): McpDelivery[] =>
    Array.from({ length: count }, () => {
      const delivery = source.admit(transport);
      if (typeof delivery === "string") throw new Error(delivery);
      return delivery;
    });
  const open = (backend: "claude" | "codex", continuity: boolean): McpDeliverySource =>
    new McpDeliveryLane(() => undefined).openSource(mcpAdmissionPolicy(backend, continuity), {
      decode: () => undefined,
      invoke: () => undefined,
    });

  const legacyClaude = open("claude", false);
  const [only] = admit(legacyClaude, 1);
  assert.equal(legacyClaude.admit(transport), "refused");
  assert.equal(legacyClaude.liveConnection, only.identity);
  only.close();
  assert.equal(legacyClaude.admit(transport), "refused", "a spent lane is never admitted again");
  assert.equal(legacyClaude.liveConnection, undefined);

  for (const [backend, concurrent] of [
    ["claude", MAX_NATIVE_MCP_CLAUDE_CONTINUITY_CONNECTIONS], ["codex", MAX_NATIVE_MCP_CODEX_CONNECTIONS],
  ] as const) {
    const source = open(backend, true);
    const live = admit(source, concurrent);
    assert.equal(source.admit(transport), "capacity", `${backend} says that it is only full`);
    live[0].close();
    for (let index = 0; index <= MAX_NATIVE_MCP_CODEX_ADMISSIONS; index += 1) admit(source, 1)[0].close();
    const [newest] = admit(source, 1);
    assert.equal(source.liveConnection, newest.identity);
    newest.close();
    assert.equal(source.liveConnection, live[concurrent - 1].identity, "the newest remaining connection is live again");
  }

  const legacyCodex = open("codex", false);
  const live = admit(legacyCodex, MAX_NATIVE_MCP_CODEX_CONNECTIONS);
  assert.equal(legacyCodex.admit(transport), "refused", "a legacy lane never reports capacity");
  for (const delivery of live) delivery.close();
  for (let index = live.length; index < MAX_NATIVE_MCP_CODEX_ADMISSIONS; index += 1) admit(legacyCodex, 1)[0].close();
  assert.equal(legacyCodex.admit(transport), "refused", "the lifetime budget is spent");
});

test("revoking several MCP sources takes effect before any owner hears an abort", () => {
  const lane = new McpDeliveryLane(() => undefined);
  const endpoints = [mcpEndpoint(lane), mcpEndpoint(lane)];
  const connections = endpoints.map((endpoint) => mcpConnection(endpoint.source));
  const observed: unknown[] = [];
  for (const endpoint of endpoints) {
    endpoint.onCall = (call) => call.signal.addEventListener("abort", () => {
      // A reentrant owner can neither be admitted, reach an endpoint, nor see a live lane.
      observed.push(endpoints.map(({ source }) => [
        source.revoked, source.liveConnection, source.admit({ reply: () => undefined, close: () => undefined }),
      ]));
      connections[1].send(list(9));
    });
  }
  connections.forEach((connection) => connection.send(list(1)));
  assert.deepEqual(endpoints.map(({ source }) => source.revoke()), [true, true]);
  assert.equal(endpoints[0].source.revoke(), false);
  assert.equal(endpoints[0].calls[0].signal.aborted, false, "revoking alone aborts nothing");
  for (const { source } of endpoints) source.closeConnections();
  const revoked = [true, undefined, "refused"];
  assert.deepEqual(observed, [[revoked, revoked], [revoked, revoked]]);
  assert.deepEqual(endpoints.map((endpoint) => endpoint.calls.length), [1, 1]);
  assert.deepEqual(connections.map((connection) => connection.closes), [1, 1]);
  assert.equal(lane.inFlight, 2);
});

test("an endpoint that revokes its own source during a call stops the rest of that read", async () => {
  const lane = new McpDeliveryLane(() => undefined);
  const endpoint = mcpEndpoint(lane);
  const connection = mcpConnection(endpoint.source);
  endpoint.onCall = (call) => {
    endpoint.source.revoke();
    endpoint.source.closeConnections();
    call.result.resolve([]);
  };
  connection.send(list(1), list(2));
  await settled();
  assert.equal(endpoint.calls.length, 1);
  assert.equal(endpoint.calls[0].signal.aborted, true);
  assert.deepEqual(connection.replies, []);
  assert.equal(lane.inFlight, 0);
});

// ---------------------------------------------------------------------------
// Held review requests
// ---------------------------------------------------------------------------

const REQUEST: NativeReviewRequest = { backend: "claude", event: "Stop", sessionId: "session-root" };
const FAILED_FRAME = { version: 1, type: "native_review_error", code: "failed" };

interface ReviewConnection {
  readonly delivery: ReviewDelivery;
  readonly log: string[];
  readonly frames: unknown[];
  flush(): void;
  close(): void;
}

interface ReviewHost {
  readonly lane: ReviewDeliveryLane;
  readonly source: ReviewDeliverySource;
  readonly signals: AbortSignal[];
  readonly verdicts: Deferred<NativeReviewVerdict>[];
}

function reviewHost(lane = new ReviewDeliveryLane(() => undefined)): ReviewHost {
  const signals: AbortSignal[] = [];
  const verdicts: Deferred<NativeReviewVerdict>[] = [];
  const source = lane.openSource((_request, signal) => {
    signals.push(signal);
    const verdict = deferred<NativeReviewVerdict>();
    verdicts.push(verdict);
    return verdict.promise;
  });
  return { lane, source, signals, verdicts };
}

function reviewConnection(source: ReviewDeliverySource, failWrites = false): ReviewConnection {
  const log: string[] = [];
  const frames: unknown[] = [];
  let onFlushed: (() => void) | undefined;
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    log.push("close");
    delivery.close();
  };
  const record = (kind: string, frame: string): void => {
    if (failWrites) throw new Error("socket is gone");
    log.push(kind);
    frames.push(JSON.parse(frame));
  };
  const delivery: ReviewDelivery = source.open({
    admitted: () => { log.push("admitted"); },
    write: (frame, flushed) => { record("write", frame); onFlushed = flushed; },
    end: (frame) => record("end", frame),
    close,
  });
  return { delivery, log, frames, close, flush: () => onFlushed?.() };
}

function trackedBlock(outcomes: string[], reason = "apply findings"): NativeReviewVerdict {
  const verdict: NativeReviewVerdict = { action: "block", reason };
  trackNativeReviewHandoff(verdict, (outcome) => { outcomes.push(outcome); });
  return verdict;
}

const receiptOf = (frame: unknown): Buffer =>
  createHash("sha256").update(`${JSON.stringify(frame)}\n`).digest();

test("a review whose socket closes first is aborted, and its slot waits for the host", async () => {
  for (const settle of ["resolve", "reject"] as const) {
    const host = reviewHost();
    const connection = reviewConnection(host.source);
    connection.delivery.start(REQUEST);
    connection.close();
    assert.equal(host.signals[0].aborted, true);
    assert.equal(host.lane.inFlight, 1, "an abort does not prove that the host stopped");
    const outcomes: string[] = [];
    if (settle === "resolve") host.verdicts[0].resolve(trackedBlock(outcomes));
    else host.verdicts[0].reject(new Error("aborted"));
    await settled();
    assert.equal(host.lane.inFlight, 0);
    assert.deepEqual(connection.log, ["admitted", "close"], "a late verdict is never written");
    assert.deepEqual(outcomes, settle === "resolve" ? ["not-written"] : []);
  }
});

test("a review the host settled first is never aborted, and its slot waits for the socket", async (t: TestContext) => {
  const host = reviewHost();
  const connection = reviewConnection(host.source);
  const lingering = reviewConnection(host.source);
  connection.delivery.start(REQUEST);
  lingering.delivery.start(REQUEST);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const verdict of host.verdicts) verdict.resolve({ action: "allow" });
  await settled();
  assert.deepEqual(connection.frames, [{ version: 1, type: "native_review_response", action: "allow" }]);
  assert.equal(host.lane.inFlight, 2, "an unread verdict stays counted");
  connection.close();
  connection.delivery.close();
  assert.equal(host.lane.inFlight, 1);
  t.mock.timers.tick(1999);
  assert.deepEqual(lingering.log, ["admitted", "end"]);
  t.mock.timers.tick(1);
  assert.deepEqual(lingering.log, ["admitted", "end", "close"]);
  assert.equal(host.lane.inFlight, 0);
  assert.deepEqual(host.signals.map((signal) => signal.aborted), [false, false]);
});

test("a review over either bound is answered busy, never admitted, and closed once flushed", () => {
  const perSource = reviewHost();
  const held = [reviewConnection(perSource.source), reviewConnection(perSource.source)];
  for (const connection of held) connection.delivery.start(REQUEST);
  const laneBound = reviewHost(new ReviewDeliveryLane(() => 0));
  for (const host of [perSource, laneBound]) {
    const before = [host.signals.length, host.lane.inFlight];
    const refused = reviewConnection(host.source);
    refused.delivery.start(REQUEST);
    assert.deepEqual(refused.log, ["write"], "a refused request never leaves the pre-auth pool");
    assert.deepEqual(refused.frames, [{ version: 1, type: "native_review_error", code: "busy" }]);
    refused.flush();
    assert.deepEqual(refused.log, ["write", "close"]);
    assert.deepEqual([host.signals.length, host.lane.inFlight], before);
  }
  const other = reviewConnection(perSource.lane.openSource(async () => ({ action: "allow" })));
  other.delivery.start(REQUEST);
  assert.deepEqual(other.log, ["admitted"], "one full source does not fill another");
});

test("one delivery asks the host once, however often it is started", async () => {
  const host = reviewHost();
  const connection = reviewConnection(host.source);
  connection.delivery.start(REQUEST);
  connection.delivery.start(REQUEST);
  connection.close();
  connection.delivery.start(REQUEST);
  const closedFirst = reviewConnection(host.source);
  closedFirst.close();
  closedFirst.delivery.start(REQUEST);
  assert.equal(host.signals.length, 1);
  host.verdicts[0].resolve({ action: "allow" });
  await settled();
  assert.equal(host.lane.inFlight, 0);
});

test("a tracked verdict settles exactly once: handed off only on its exact receipt", async () => {
  const cases: readonly (readonly [string, (receipt: Buffer) => readonly Buffer[], string])[] = [
    ["whole", (receipt) => [receipt], "handed-off"],
    ["split", (receipt) => [receipt.subarray(0, 7), receipt.subarray(7)], "handed-off"],
    ["absent", () => [], "uncertain"],
    ["short", (receipt) => [receipt.subarray(1)], "uncertain"],
    ["wrong", (receipt) => [Buffer.alloc(receipt.length)], "uncertain"],
    ["long", (receipt) => [receipt, Buffer.alloc(1)], "uncertain"],
  ];
  for (const [name, chunks, expected] of cases) {
    const host = reviewHost();
    const connection = reviewConnection(host.source);
    connection.delivery.start(REQUEST);
    const outcomes: string[] = [];
    host.verdicts[0].resolve(trackedBlock(outcomes));
    await settled();
    assert.deepEqual(connection.log, ["admitted", "write"], `${name}: the socket stays open for a receipt`);
    for (const chunk of chunks(receiptOf(connection.frames[0]))) connection.delivery.receive(chunk);
    assert.deepEqual(outcomes, name === "long" ? ["uncertain"] : [], `${name}: a receipt counts only at the end of the stream`);
    connection.delivery.peerEnded();
    connection.close();
    assert.deepEqual(outcomes, [expected], name);
    assert.equal(host.lane.inFlight, 0, name);
  }
});

test("bytes or an end of stream while the host still reviews abort that review", () => {
  const host = reviewHost();
  const [talking, ended] = [reviewConnection(host.source), reviewConnection(host.source)];
  talking.delivery.start(REQUEST);
  ended.delivery.start(REQUEST);
  talking.delivery.receive(Buffer.from("x"));
  ended.delivery.peerEnded();
  assert.deepEqual([talking.log, ended.log], [["admitted", "close"], ["admitted", "close"]]);
  assert.deepEqual(host.signals.map((signal) => signal.aborted), [true, true]);
  assert.equal(host.lane.inFlight, 2);
});

test("an unusable verdict is answered failed, never as a block, and its handoff is not written", async () => {
  const outcomes: string[] = [];
  const unusable: readonly (() => unknown)[] = [
    () => { throw new Error("synchronous"); },
    () => Promise.reject(new Error("rejected")),
    () => undefined,
    () => ({ action: "maybe" }),
    () => ({ get action(): never { throw new Error("getter"); } }),
    () => trackedBlock(outcomes, ""),
  ];
  for (const answer of unusable) {
    const lane = new ReviewDeliveryLane(() => undefined);
    const connection = reviewConnection(lane.openSource(answer as () => Promise<NativeReviewVerdict>));
    connection.delivery.start(REQUEST);
    await settled();
    assert.deepEqual(connection.frames, [FAILED_FRAME]);
    assert.deepEqual(connection.log, ["admitted", "end"]);
    connection.close();
    assert.equal(lane.inFlight, 0);
  }
  assert.deepEqual(outcomes, ["not-written"]);
});

test("a verdict whose own getter closes the connection is dropped without a frame", async () => {
  const host = reviewHost();
  const connection = reviewConnection(host.source);
  connection.delivery.start(REQUEST);
  host.verdicts[0].resolve({
    get action(): "allow" {
      connection.close();
      return "allow";
    },
  });
  await settled();
  assert.deepEqual(connection.log, ["admitted", "close"]);
  assert.equal(host.signals[0].aborted, false, "the host had already settled");
  assert.equal(host.lane.inFlight, 0);
});

test("a verdict the socket rejects leaves an uncertain handoff and returns its slot", async () => {
  const host = reviewHost();
  const connection = reviewConnection(host.source, true);
  connection.delivery.start(REQUEST);
  const outcomes: string[] = [];
  host.verdicts[0].resolve(trackedBlock(outcomes));
  await settled();
  assert.deepEqual(connection.log, ["admitted", "close"]);
  assert.deepEqual(outcomes, ["uncertain"]);
  assert.equal(host.lane.inFlight, 0);
});

test("a revoked review source drops a verdict even before its socket is closed", async () => {
  const host = reviewHost();
  const connection = reviewConnection(host.source);
  connection.delivery.start(REQUEST);
  assert.equal(host.source.revoke(), true);
  assert.equal(host.source.revoke(), false);
  const outcomes: string[] = [];
  host.verdicts[0].resolve(trackedBlock(outcomes));
  await settled();
  assert.deepEqual(connection.frames, []);
  assert.deepEqual(outcomes, ["not-written"]);
  assert.equal(host.lane.inFlight, 0);
  connection.close();
  assert.equal(host.lane.inFlight, 0);
});
