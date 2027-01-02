/**
 * #796: the owner tests of one relayed generation's observation.
 *
 * `RelayGenerationObservation` is driven directly with the WebSocket bytes a
 * transport would show it and the socket facts a transport would report. There
 * is no socket, timer, or process here, so every order below is exact. The real
 * socket path is covered by `session-host-native-codex-tui-relay.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { NativeCodexTuiRelayRootEdgeNotice } from "../src/session-host/native-codex-root-item-projection";
import { NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS } from "../src/session-host/native-codex-tui-relay-correlation";
import type { NativeCodexTuiRelayMetadataEvent } from "../src/session-host/native-codex-tui-relay-metadata";
import { RelayGenerationObservation, type RelayTransportEnd } from "../src/session-host/native-codex-tui-relay-observation";

/* --------------------------------------------------------------- frames */

const MASK = Buffer.from([0x11, 0x22, 0x33, 0x44]);

interface FrameShape {
  readonly opcode?: number;
  readonly fin?: boolean;
  readonly rsv1?: boolean;
}

function frame(payload: Buffer, masked: boolean, shape: FrameShape = {}): Buffer {
  const first = (shape.fin === false ? 0 : 0x80) | (shape.rsv1 === true ? 0x40 : 0) | (shape.opcode ?? 0x01);
  assert.ok(payload.length < 65_536);
  const length = payload.length < 126
    ? [payload.length]
    : [126, payload.length >> 8, payload.length & 0xff];
  const head = [first, (masked ? 0x80 : 0) | (length[0] as number), ...length.slice(1)];
  if (!masked) return Buffer.concat([Buffer.from(head), payload]);
  const body = Buffer.from(payload);
  for (let index = 0; index < body.length; index += 1) body[index] ^= MASK[index & 3] as number;
  return Buffer.concat([Buffer.from(head), MASK, body]);
}

const fromTui = (message: unknown): Buffer => frame(Buffer.from(JSON.stringify(message), "utf8"), true);
const fromBackend = (message: unknown): Buffer => frame(Buffer.from(JSON.stringify(message), "utf8"), false);
const TUI_CLOSE = frame(Buffer.alloc(0), true, { opcode: 0x08 });
const BACKEND_CLOSE = frame(Buffer.alloc(0), false, { opcode: 0x08 });

/* ------------------------------------------------------------- messages */

const INITIALIZE = fromTui({
  id: 1,
  method: "initialize",
  params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
});
const INITIALIZED = fromBackend({ id: 1, result: { userAgent: "codex/1.2.3 (Linux 6; x86_64)" } });
const question = (id: number): Buffer => fromBackend({
  id, method: "item/tool/requestUserInput", params: { threadId: "t-1" },
});
const answer = (id: number): Buffer => fromTui({ id, result: { answers: {} } });
const startThread = (id: number): Buffer => fromTui({ id, method: "thread/start", params: {} });
const threadStarted = (id: number, threadId: string, model = "gpt-5"): Buffer => fromBackend({
  id, result: { thread: { id: threadId }, model },
});
const startTurn = (id: number, threadId: string): Buffer => fromTui({
  id, method: "turn/start", params: { threadId, input: [] },
});

/* -------------------------------------------------------------- harness */

interface Watched {
  readonly observation: RelayGenerationObservation;
  readonly events: NativeCodexTuiRelayMetadataEvent[];
  readonly notices: NativeCodexTuiRelayRootEdgeNotice[];
  kinds(): string[];
}

function watch(options: {
  readonly connectionId?: string;
  readonly budget?: number;
  readonly attached?: boolean;
  readonly onEvent?: (event: NativeCodexTuiRelayMetadataEvent, observation: RelayGenerationObservation) => void;
} = {}): Watched {
  const events: NativeCodexTuiRelayMetadataEvent[] = [];
  const notices: NativeCodexTuiRelayRootEdgeNotice[] = [];
  const observation: RelayGenerationObservation = new RelayGenerationObservation({
    connectionId: options.connectionId ?? "gen-1",
    metadataMaxMessageBytes: options.budget ?? 64 * 1024,
    attached: options.attached ?? true,
    sinks: {
      metadata: (event) => {
        events.push(event);
        options.onEvent?.(event, observation);
      },
      rootItem: (notice) => {
        notices.push(notice);
      },
      acceptedUserSteer: null,
    },
  });
  return { observation, events, notices, kinds: () => events.map((event) => event.kind) };
}

/** A generation past its upgrade and its genuine, answered initialize. */
function watchInitialized(options: Parameters<typeof watch>[0] = {}): Watched {
  const watched = watch(options);
  watched.observation.start(false);
  watched.observation.clientChunk(INITIALIZE);
  watched.observation.backendChunk(INITIALIZED);
  return watched;
}

const ORDERLY: RelayTransportEnd = { writesSettled: true, orderly: true };

function closedEvent(watched: Watched): Extract<NativeCodexTuiRelayMetadataEvent, { kind: "generation-closed" }> {
  const closed = watched.events.filter((event) => event.kind === "generation-closed");
  assert.equal(closed.length, 1, "a generation ends exactly once");
  const event = closed[0];
  assert.ok(event?.kind === "generation-closed");
  return event;
}

/* --------------------------------------------------------------- intake */

test("relay observation: client bytes seen before the upgrade stay silent, then replay in order ahead of later traffic", () => {
  const watched = watch();
  const early = Buffer.concat([INITIALIZE, startThread(2)]);
  // Split inside a frame, and reuse the caller's buffer: retained bytes are copies.
  const first = Buffer.from(early.subarray(0, 9));
  const second = Buffer.from(early.subarray(9, early.length - 5));
  assert.equal(watched.observation.clientChunk(first), undefined);
  assert.equal(watched.observation.clientChunk(second), undefined);
  first.fill(0);
  second.fill(0);
  assert.equal(watched.events.length, 0, "nothing is projected before the backend accepted the upgrade");

  watched.observation.start(false);
  assert.deepEqual(watched.kinds(), ["genuine-tui-initialize"], "the partial request still waits for its tail");
  watched.observation.clientChunk(early.subarray(early.length - 5));
  watched.observation.backendChunk(INITIALIZED);
  watched.observation.backendChunk(threadStarted(2, "t-1"));

  assert.deepEqual(watched.kinds(), ["genuine-tui-initialize", "backend-initialize", "thread-candidate"]);
  assert.deepEqual(watched.events.map((event) => event.sequence), [1, 2, 3]);
  assert.ok(watched.events.every((event) => event.connectionId === "gen-1" && Object.isFrozen(event)));
  assert.deepEqual(watched.events[1], {
    kind: "backend-initialize", backendVersion: "1.2.3", correlated: true, connectionId: "gen-1", sequence: 2,
  });
});

test("relay observation: an omitted pre-upgrade chunk withdraws the generation instead of replaying a gapped stream", () => {
  const watched = watch({ budget: INITIALIZE.length + 4 });
  watched.observation.clientChunk(INITIALIZE);
  watched.observation.clientChunk(Buffer.alloc(5)); // does not fit: omitted whole
  watched.observation.clientChunk(Buffer.alloc(1)); // would fit, but follows a gap
  watched.observation.start(false);
  assert.deepEqual(watched.events.map((event) => ({ ...event })), [
    { kind: "metadata-unavailable", scope: "connection", reason: "message-oversize", connectionId: "gen-1", sequence: 1 },
  ]);

  watched.observation.clientChunk(INITIALIZE);
  watched.observation.clientChunk(TUI_CLOSE);
  assert.equal(watched.events.length, 1, "a withdrawn generation projects no later traffic");
  watched.observation.sideEnded("client");
  watched.observation.sideEnded("backend");
  watched.observation.close("client-closed", ORDERLY);
  assert.deepEqual({ ...closedEvent(watched) }, {
    kind: "generation-closed", reason: "client-closed", connectionId: "gen-1", sequence: 2,
  }, "its end is still reported, without an attestation");
});

test("relay observation: a generation is withdrawn once, with its first reason", () => {
  const negotiated = watch({ budget: 1 });
  negotiated.observation.clientChunk(INITIALIZE); // also over budget
  negotiated.observation.start(true);
  assert.deepEqual(negotiated.events.map((event) => event.kind === "metadata-unavailable" && event.reason), ["compressed-stream"]);

  const midStream = watchInitialized();
  midStream.observation.backendChunk(frame(Buffer.from("x"), false, { rsv1: true }));
  midStream.observation.clientChunk(frame(Buffer.from("x"), false)); // unmasked client frame
  assert.deepEqual(
    midStream.events.slice(2).map((event) => event.kind === "metadata-unavailable" && event.reason),
    ["compressed-stream"],
    "both directions stop together",
  );
});

test("relay observation: a full correlation window reports the loss but keeps following", () => {
  const watched = watchInitialized();
  for (let id = 0; id <= NATIVE_CODEX_TUI_RELAY_MAX_PENDING_TUI_REQUESTS; id += 1) {
    watched.observation.clientChunk(startThread(100 + id));
  }
  assert.deepEqual(watched.events.slice(2).map((event) => ({ ...event })), [{
    kind: "metadata-unavailable", scope: "connection", reason: "correlation-overflow", connectionId: "gen-1", sequence: 3,
  }]);
  watched.observation.backendChunk(threadStarted(100, "retired"));
  watched.observation.backendChunk(threadStarted(101, "kept"));
  const last = watched.events.slice(3);
  assert.deepEqual(last.map((event) => event.kind === "thread-candidate" && event.threadId), ["kept"]);
  assert.equal(watched.observation.peerModel("gen-1", "kept"), undefined, "a lossy generation proves no peer fact");
});

/* ------------------------------------------------------- reply receipts */

test("relay observation: only the chunk completing a reply names it, and its receipt waits for the write", () => {
  const watched = watchInitialized();
  watched.observation.backendChunk(question(7));
  watched.observation.backendChunk(question(8));
  const reply = answer(7);
  assert.equal(watched.observation.clientChunk(reply.subarray(0, 6)), undefined, "a fragment completes nothing");
  const receipt = watched.observation.clientChunk(reply.subarray(6));
  const projected = watched.events.at(-1);
  assert.ok(projected?.kind === "input-response");
  assert.equal(projected.forwardingPending, true);
  assert.equal(receipt, projected.sequence);
  assert.equal(watched.observation.clientChunk(startThread(2)), undefined, "a chunk without a reply names none");

  watched.observation.replyForwarded(receipt as number);
  assert.deepEqual({ ...watched.events.at(-1) }, {
    kind: "input-responses-forwarded", replyThrough: receipt, connectionId: "gen-1", sequence: projected.sequence + 1,
  });
});

test("relay observation: two replies in one chunk are acknowledged through the later one", () => {
  const watched = watchInitialized();
  watched.observation.backendChunk(Buffer.concat([question(7), question(8)]));
  const receipt = watched.observation.clientChunk(Buffer.concat([answer(7), answer(8)]));
  const replies = watched.events.filter((event) => event.kind === "input-response");
  assert.equal(replies.length, 2);
  assert.equal(receipt, replies[1]?.sequence);
});

test("relay observation: a lost backend-bound chunk ends every later receipt; a lost TUI-bound chunk does not", () => {
  const towardTui = watchInitialized();
  towardTui.observation.backendChunk(question(7));
  towardTui.observation.chunkLost("client");
  towardTui.observation.replyForwarded(towardTui.observation.clientChunk(answer(7)) as number);
  assert.equal(towardTui.events.at(-1)?.kind, "input-responses-forwarded");

  const towardBackend = watchInitialized();
  towardBackend.observation.backendChunk(question(7));
  const receipt = towardBackend.observation.clientChunk(answer(7));
  towardBackend.observation.chunkLost("backend");
  towardBackend.observation.replyForwarded(receipt as number);
  assert.equal(towardBackend.events.at(-1)?.kind, "input-response", "its earlier fragments may be the lost ones");
});

test("relay observation: a write finishing after the close acknowledges nothing", () => {
  const watched = watchInitialized();
  watched.observation.backendChunk(question(7));
  const receipt = watched.observation.clientChunk(answer(7));
  watched.observation.close("relay-stopped", { writesSettled: false, orderly: false });
  watched.observation.replyForwarded(receipt as number);
  assert.equal(watched.events.at(-1)?.kind, "generation-closed");
  assert.equal(closedEvent(watched).forwardingIncomplete, true);
});

test("relay observation: a reply read before its chunk broke the stream still earns its receipt", () => {
  const watched = watchInitialized();
  watched.observation.backendChunk(question(7));
  const receipt = watched.observation.clientChunk(Buffer.concat([
    answer(7), frame(Buffer.from("x"), true, { rsv1: true }),
  ]));
  assert.deepEqual(watched.kinds().slice(-2), ["input-response", "metadata-unavailable"]);
  watched.observation.replyForwarded(receipt as number);
  assert.equal(watched.events.at(-1)?.kind, "input-responses-forwarded");
});

/* ------------------------------------------------ detach, reentrancy, fence */

test("relay observation: detaching from inside a delivery silences the rest of that chunk and the close", () => {
  const watched = watchInitialized({
    onEvent: (event, observation) => {
      if (event.kind === "input-request") observation.detach();
    },
  });
  watched.observation.clientChunk(startTurn(2, "t-1"));
  const noticesBefore = watched.notices.length;
  watched.observation.backendChunk(Buffer.concat([
    question(7), question(8), fromBackend({ id: 2, result: { turn: { id: "turn-1" } } }),
  ]));
  assert.equal(watched.events.at(-1)?.kind, "input-request");
  const delivered = watched.events.length;
  assert.equal(watched.notices.length, noticesBefore, "the private edge stops with the tap");

  assert.equal(watched.observation.clientChunk(answer(7)), undefined);
  assert.equal(watched.observation.peerTurnStartClear("gen-1", "t-1"), false);
  watched.observation.close("client-closed", ORDERLY);
  assert.equal(watched.events.length, delivered);
});

test("relay observation: a generation begun after the owner detached never reports anything", () => {
  const watched = watch({ attached: false });
  watched.observation.clientChunk(INITIALIZE);
  watched.observation.start(true);
  watched.observation.clientChunk(INITIALIZE);
  watched.observation.backendChunk(INITIALIZED);
  watched.observation.close("client-closed", ORDERLY);
  assert.deepEqual(watched.events, []);
  assert.deepEqual(watched.notices, []);
});

test("relay observation: closing from inside a delivery stops reading the messages behind it", () => {
  const watched = watchInitialized({
    onEvent: (event, observation) => {
      if (event.kind === "input-request") observation.close("relay-stopped", { writesSettled: true, orderly: false });
    },
  });
  watched.observation.backendChunk(Buffer.concat([question(7), question(8)]));
  assert.deepEqual(watched.kinds().slice(2), ["input-request", "generation-closed"]);
  watched.observation.close("client-closed", ORDERLY);
  assert.equal(closedEvent(watched).reason, "relay-stopped", "the first close is the only close");
});

test("relay observation: two generations share no id, sequence, or correlation", () => {
  const first = watchInitialized({ connectionId: "gen-1" });
  const second = watchInitialized({ connectionId: "gen-2" });
  first.observation.clientChunk(startThread(2));
  second.observation.backendChunk(threadStarted(2, "t-1"));
  assert.equal(second.events.length, 2, "the other generation's request answers nothing here");
  first.observation.backendChunk(threadStarted(2, "t-1"));
  assert.equal(first.events.at(-1)?.kind, "thread-candidate");
  assert.equal(first.events.at(-1)?.sequence, 3);
  assert.ok(second.events.every((event) => event.connectionId === "gen-2"));
});

/* ----------------------------------------------------------- peer proofs */

test("relay observation: peer proofs need the exact generation, a settled start, and a whole stream", () => {
  const { observation } = watchInitialized();
  observation.clientChunk(startThread(2));
  observation.backendChunk(threadStarted(2, "t-1"));
  assert.equal(observation.peerModel("gen-1", "t-1"), "gpt-5");
  assert.equal(observation.peerModel("gen-0", "t-1"), undefined);
  assert.equal(observation.peerModel("gen-1", "t-2"), undefined);
  assert.equal(observation.peerTurnStartClear("gen-1", "t-1"), true);
  assert.equal(observation.peerTurnStartClear("gen-0", "t-1"), false);

  const turn = startTurn(3, "t-1");
  observation.clientChunk(turn.subarray(0, 4));
  assert.equal(observation.peerTurnStartClear("gen-1", "t-1"), false, "a part-read frame may be a turn start");
  observation.clientChunk(turn.subarray(4));
  assert.equal(observation.peerTurnStartClear("gen-1", "t-1"), false);
  assert.equal(observation.peerTurnStartClear("gen-1", "t-2"), true);
  observation.backendChunk(fromBackend({ id: 3, result: { turn: { id: "turn-1" } } }));
  assert.equal(observation.peerTurnStartClear("gen-1", "t-1"), true);

  observation.backendChunk(frame(Buffer.from("not json"), false));
  assert.equal(observation.peerTurnStartClear("gen-1", "t-1"), false, "any loss ends every proof");
  assert.equal(observation.peerModel("gen-1", "t-1"), undefined);
});

/* ------------------------------------------------------ private capture edge */

test("relay observation: one pending turn start owns its items' window, settled once; an ambiguous one owns none", () => {
  const { observation, notices } = watchInitialized();
  const item = (turnId: string, itemId: string): Buffer => fromBackend({
    method: "item/started",
    params: {
      threadId: "t-1", turnId,
      item: { id: itemId, type: "commandExecution", command: "ls", source: "agent", status: "inProgress" },
    },
  });
  const tokenOf = (notice: NativeCodexTuiRelayRootEdgeNotice | undefined): number | undefined => {
    assert.ok(notice?.kind === "item");
    return notice.item.envelope.pendingTurnStartToken;
  };

  observation.clientChunk(startTurn(2, "t-1"));
  assert.deepEqual(notices, [{ kind: "turn-start-open", token: 1, threadId: "t-1" }], "opened when the request is seen");
  observation.backendChunk(item("turn-1", "a"));
  const held = notices.at(-1);
  assert.equal(tokenOf(held), 1);
  assert.ok(held?.kind === "item");
  assert.deepEqual(Object.keys(held.item).sort(), ["envelope", "readIdentity", "readPayload"], "identity only; payload is a thunk");
  const payload = held.item.readPayload();
  assert.ok(payload?.itemType === "commandExecution");
  assert.equal(payload.command, "ls");

  observation.backendChunk(fromBackend({ id: 2, result: { turn: { id: "turn-1" } } }));
  assert.deepEqual(notices.at(-1), { kind: "turn-start-resolution", token: 1, turnId: "turn-1" });
  const settled = notices.length;
  observation.backendChunk(fromBackend({ id: 2, result: { turn: { id: "turn-1" } } }));
  assert.equal(notices.length, settled, "a duplicate reply settles nothing");
  observation.backendChunk(item("turn-1", "b"));
  assert.equal(tokenOf(notices.at(-1)), undefined);

  observation.clientChunk(startTurn(3, "t-1"));
  observation.clientChunk(startTurn(4, "t-1"));
  observation.backendChunk(item("turn-2", "c"));
  assert.equal(tokenOf(notices.at(-1)), undefined, "two pending starts prove nothing about an item");
  observation.backendChunk(fromBackend({ id: 3, error: { code: -1, message: "no" } }));
  assert.deepEqual(notices.at(-1), { kind: "turn-start-resolution", token: 2, turnId: null });
  observation.backendChunk(item("turn-3", "d"));
  assert.equal(tokenOf(notices.at(-1)), 3);
});

/* ------------------------------------------------------- close attestation */

/** Drive one client-first ending, letting a case disturb exactly one fact of it. */
function endGeneration(disturb: {
  readonly traffic?: (observation: RelayGenerationObservation) => void;
  readonly ending?: (observation: RelayGenerationObservation) => void;
  readonly reason?: "client-closed" | "backend-closed" | "relay-stopped";
  readonly transport?: Partial<RelayTransportEnd>;
} = {}): Extract<NativeCodexTuiRelayMetadataEvent, { kind: "generation-closed" }> {
  const watched = watchInitialized();
  disturb.traffic?.(watched.observation);
  (disturb.ending ?? ((observation): void => {
    observation.clientChunk(TUI_CLOSE);
    observation.backendChunk(BACKEND_CLOSE);
    observation.sideEnded("backend");
    observation.sideEnded("client");
  }))(watched.observation);
  watched.observation.close(disturb.reason ?? "client-closed", { ...ORDERLY, ...disturb.transport });
  return closedEvent(watched);
}

test("relay observation: a close attests complete metadata only when every fact holds", () => {
  const complete = endGeneration();
  assert.equal(complete.clientMetadataComplete, true);
  assert.equal("forwardingIncomplete" in complete, false);
  assert.equal(endGeneration({ reason: "backend-closed" }).clientMetadataComplete, true);

  const withheld: readonly (readonly [string, Parameters<typeof endGeneration>[0]])[] = [
    ["a relay stop", { reason: "relay-stopped" }],
    ["a disorderly socket end", { transport: { orderly: false } }],
    ["an unanswered TUI request", { traffic: (observation) => observation.clientChunk(startThread(2)) }],
    ["an unanswered backend request", { traffic: (observation) => observation.backendChunk(question(7)) }],
    ["an unreadable message", { traffic: (observation) => observation.backendChunk(frame(Buffer.from("{"), false)) }],
    ["a part-read TUI frame", {
      ending: (observation) => {
        observation.clientChunk(TUI_CLOSE);
        observation.clientChunk(answer(7).subarray(0, 3));
        observation.sideEnded("client");
        observation.sideEnded("backend");
      },
    }],
    ["a backend Close frame first", {
      ending: (observation) => {
        observation.backendChunk(BACKEND_CLOSE);
        observation.clientChunk(TUI_CLOSE);
        observation.sideEnded("client");
        observation.sideEnded("backend");
      },
    }],
    ["a backend EOF first", {
      ending: (observation) => {
        observation.sideEnded("backend");
        observation.clientChunk(TUI_CLOSE);
        observation.sideEnded("client");
      },
    }],
    ["a missing backend EOF", {
      ending: (observation) => {
        observation.clientChunk(TUI_CLOSE);
        observation.sideEnded("client");
      },
    }],
  ];
  for (const [what, disturb] of withheld) {
    const closed = endGeneration(disturb);
    assert.equal("clientMetadataComplete" in closed, false, what);
    assert.equal("forwardingIncomplete" in closed, false, what);
  }
});

test("relay observation: bytes that may not have arrived replace the attestation with a forwarding gap", () => {
  for (const disturb of [
    { transport: { writesSettled: false } },
    { traffic: (observation: RelayGenerationObservation): void => observation.chunkLost("client") },
    { traffic: (observation: RelayGenerationObservation): void => observation.chunkLost("backend") },
  ]) {
    const closed = endGeneration(disturb);
    assert.equal(closed.forwardingIncomplete, true);
    assert.equal("clientMetadataComplete" in closed, false);
  }
});

test("relay observation: a close is worth waiting for only while it could still be attested", () => {
  const { observation } = watchInitialized();
  assert.equal(observation.attestableSoFar(), false, "nobody has closed yet");
  observation.sideEnded("client");
  assert.equal(observation.attestableSoFar(), true);
  // What arrives during the wait still counts, for and against.
  observation.backendChunk(question(7));
  assert.equal(observation.attestableSoFar(), false);
  observation.clientChunk(answer(7));
  assert.equal(observation.attestableSoFar(), true);
  observation.backendChunk(question(8).subarray(0, 3));
  assert.equal(observation.attestableSoFar(), false, "the backend stopped inside a frame");
  observation.detach();
  assert.equal(observation.attestableSoFar(), false);
});
