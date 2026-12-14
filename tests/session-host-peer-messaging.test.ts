/**
 * SessionPeers / SessionSend authenticated local messaging (issue #1020).
 *
 * Exercises the real protocol, broker, and reporter over a private broker
 * endpoint created beneath this invocation's scratch temp directory, with a
 * synthetic Pi event surface and synthetic raw clients. No external session,
 * provider process, or network is used.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  __test as brokerTest,
  createStatusBroker,
  type NativeReviewStatusBroker,
  type StatusBrokerStatusHandlers,
  type StatusRegistration,
} from "../src/session-host/broker";
import activate, { SESSION_HOST_STICKY_STATE_KEY } from "../src/session-host/reporter";
import {
  SESSION_HOST_SPAWN_CAPABILITY_KEY,
  getSessionHostSpawnCapability,
} from "../src/session-host/spawn-capability";
import { __test as ownedActivityTest } from "../src/session-host/owned-activity";
import { SESSION_HOST_TITLE_COLUMNS_ENV, __test as startupRequestTest } from "../src/session-host/startup-request";
import {
  HOST_BOOTSTRAP_ENV,
  MAX_STATUS_FRAME_BYTES,
  SESSION_MESSAGING_CAPABILITY,
  SessionHostsResultAssembler,
  SessionPeerListAssembler,
  decodeFrame,
  encodeFrame,
  encodeSessionHostsResultFrames,
  encodeSessionPeerListFrames,
  parseBootstrap,
  parseHostsResult,
  parsePeerDeliverRequest,
  parsePeerDeliverResult,
  parsePeerListRequest,
  parsePeerListResult,
  parsePeerSendRequest,
  parsePeerSendResult,
  parseSessionHostsSnapshot,
  parseSessionSpawnOutcome,
  parseSpawnAck,
  parseStatus,
  sessionSpawnOutcomeKind,
  type SessionHostMessage,
  type SessionHostStatus,
  type SessionHostsSnapshot,
} from "../src/session-host/protocol";
import {
  SESSION_PEER_MAX_MESSAGE_BYTES,
  formatSessionPeerMessage,
  type SessionPeer,
  type SessionPeerAddress,
  type SessionPeerEnvelope,
  type SessionPeerListing,
  type SessionPeerResult,
  type SessionPeerSend,
} from "../src/session-host/session-peer";
import { SESSION_PEER_CUSTOM_TYPE, deliverSessionPeerMessageToPi, readPiModelId } from "../src/session-host/session-peer-pi";

/** The exact custom message and delivery options a peer envelope becomes in Pi. */
function piPeerMessage(sent: SessionPeerEnvelope): unknown[] {
  return [
    { customType: SESSION_PEER_CUSTOM_TYPE, content: formatSessionPeerMessage(sent), display: true, details: {} },
    { triggerTurn: true, deliverAs: "followUp" },
  ];
}

const HOST_A = `h_${"A".repeat(43)}`;
const HOST_B = `h_${"B".repeat(43)}`;
const SESSION_X = `s_${"x".repeat(43)}`;
const SESSION_Y = `s_${"y".repeat(43)}`;

function peer(overrides: Partial<SessionPeer> = {}): SessionPeer {
  return {
    hostId: HOST_A,
    sessionId: SESSION_X,
    hostName: "laptop",
    sessionName: "Refactor parser",
    harness: "pi",
    model: "model-1",
    workspace: "/work/repo",
    activity: "idle",
    available: true,
    ...overrides,
  };
}

function envelope(message = "hello\nsecond line"): SessionPeerEnvelope {
  return {
    from: peer({ hostId: HOST_B, sessionId: SESSION_Y, sessionName: "Sender" }),
    to: { hostId: HOST_A, sessionId: SESSION_X },
    message,
    messageId: randomUUID(),
  };
}

const ID = { instanceId: randomUUID(), generation: randomUUID(), token: "a".repeat(64) };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(read: () => T | undefined | false, label: string, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

// ----------------------------------------------------------------------
// Protocol units
// ----------------------------------------------------------------------

describe("SessionPeers wire protocol", () => {
  it("admits the closed opt-in bootstrap marker only as mode 1", () => {
    const base = { version: 1, socketPath: "/tmp/x.sock", token: "b".repeat(64), instanceId: "1234", generation: "abcd" };
    assert.equal(parseBootstrap(base)?.sessionMessaging, undefined);
    assert.equal(Object.hasOwn(parseBootstrap(base)!, "sessionMessaging"), false, "absence stays absent");
    assert.equal(parseBootstrap({ ...base, sessionMessaging: 1 })?.sessionMessaging, 1);
    assert.equal(parseBootstrap({ ...base, sessionMessaging: 2 }), undefined);
    assert.equal(parseBootstrap({ ...base, sessionMessaging: "1" }), undefined);
  });

  it("strictly validates list/send requests, results, and delivery frames", () => {
    const auth = { version: 1, ...ID, requestId: randomUUID(), senderSessionId: "native-a", senderSessionEpoch: 2 };
    assert.ok(parsePeerListRequest({ ...auth, type: "peer_list_request" }));
    assert.equal(parsePeerListRequest({ ...auth, type: "peer_list_request", extra: 1 }), undefined, "closed keys");
    assert.equal(parsePeerListRequest({ ...auth, type: "peer_list_request", senderSessionEpoch: 0 }), undefined);
    const send: SessionPeerSend = { hostId: HOST_A, sessionId: SESSION_X, message: "hi" };
    assert.ok(parsePeerSendRequest({ ...auth, type: "peer_send_request", send }));
    for (const bad of [
      { ...send, message: "" },
      { ...send, message: "x".repeat(SESSION_PEER_MAX_MESSAGE_BYTES + 1) },
      { ...send, message: "bell\u0007" },
      { ...send, hostId: "laptop" },
      { ...send, extra: true },
    ]) {
      assert.equal(parsePeerSendRequest({ ...auth, type: "peer_send_request", send: bad }), undefined);
    }
    const deliver = {
      version: 1, type: "peer_deliver_request", ...ID, requestId: randomUUID(),
      expectedSessionId: "native-a", expectedSessionEpoch: 3, envelope: envelope(),
    };
    assert.ok(parsePeerDeliverRequest(deliver));
    assert.equal(parsePeerDeliverRequest({ ...deliver, envelope: { ...envelope(), message: "\u0000" } }), undefined);
    const ack = {
      version: 1, type: "peer_deliver_result", instanceId: ID.instanceId, generation: ID.generation,
      requestId: randomUUID(), expectedSessionId: "native-a", expectedSessionEpoch: 3, result: "accepted",
    };
    assert.ok(parsePeerDeliverResult(ack));
    assert.equal(parsePeerDeliverResult({ ...ack, result: "delivered" }), undefined);
    assert.equal(parsePeerDeliverResult({ ...ack, token: ID.token }), undefined, "acks carry no token");
    for (const frame of [deliver, ack]) {
      assert.deepEqual(decodeFrame(encodeFrame(frame as SessionHostMessage)), frame, "round trip");
    }
  });

  it("#1078 carries claude_inbox_delivered through the managed send result and delivery ack", () => {
    const sendResult = {
      version: 1, type: "peer_send_result", ...ID, requestId: randomUUID(), result: "claude_inbox_delivered",
    };
    assert.deepEqual(parsePeerSendResult(sendResult), sendResult);
    assert.deepEqual(decodeFrame(encodeFrame(sendResult as SessionHostMessage)), sendResult, "round trip");
    assert.equal(parsePeerSendResult({ ...sendResult, result: "delivered" }), undefined, "the result set stays closed");
    const ack = {
      version: 1, type: "peer_deliver_result", instanceId: ID.instanceId, generation: ID.generation,
      requestId: randomUUID(), expectedSessionId: "native-a", expectedSessionEpoch: 3, result: "claude_inbox_delivered",
    };
    assert.deepEqual(parsePeerDeliverResult(ack), ack);
  });

  it("fits a worst-case delivery under the shared frame bound", () => {
    const wide = "\"".repeat(256);
    const worst: SessionPeerEnvelope = {
      from: peer({ hostName: wide, sessionName: wide, model: wide, workspace: "\\".repeat(1024) }),
      to: { hostId: HOST_A, sessionId: SESSION_X },
      message: "\"".repeat(SESSION_PEER_MAX_MESSAGE_BYTES),
      messageId: randomUUID(),
    };
    const frame = encodeFrame({
      version: 1, type: "peer_deliver_request", instanceId: "f".repeat(128), generation: "f".repeat(128),
      token: ID.token, requestId: "f".repeat(128), expectedSessionId: "n".repeat(256), expectedSessionEpoch: Number.MAX_SAFE_INTEGER,
      envelope: worst,
    });
    assert.ok(Buffer.byteLength(frame) <= MAX_STATUS_FRAME_BYTES);
    assert.ok(parsePeerDeliverRequest(JSON.parse(frame)));
  });

  it("pages a large listing without truncation and refuses malformed or reordered pages", () => {
    const peers = Array.from({ length: 200 }, (_, index) => peer({
      sessionId: `s_${String(index).padStart(43, "0")}`,
      workspace: `/w/${"é".repeat(400)}`,
    }));
    const identity = { ...ID, requestId: randomUUID() };
    const frames = encodeSessionPeerListFrames(identity, { outcome: "partial", peers });
    assert.ok(frames.length > 1, "a listing over the frame bound spans pages");
    const assembler = new SessionPeerListAssembler(identity.requestId);
    let listing: SessionPeerListing | undefined;
    frames.forEach((frame, index) => {
      assert.ok(Buffer.byteLength(frame) <= MAX_STATUS_FRAME_BYTES);
      const step = assembler.accept(parsePeerListResult(JSON.parse(frame))!);
      if (index < frames.length - 1) assert.equal(step.status, "pending");
      else if (step.status === "done") listing = step.listing;
    });
    assert.deepEqual(listing, { outcome: "partial", peers });

    const reordered = new SessionPeerListAssembler(identity.requestId);
    assert.equal(reordered.accept(parsePeerListResult(JSON.parse(frames[1]!))!).status, "invalid");

    const invalid = encodeSessionPeerListFrames(identity, { outcome: "complete", peers: [{ ...peer(), hostId: "x" }] });
    assert.deepEqual(invalid.map((frame) => JSON.parse(frame).outcome), ["unavailable"], "never a partial listing");
    assert.deepEqual(encodeSessionPeerListFrames(identity, { outcome: "refused", peers: [] }).map((f) => JSON.parse(f).outcome), ["refused"]);
    const page = JSON.parse(frames[0]!);
    assert.equal(parsePeerListResult({ ...page, outcome: "unavailable" }), undefined, "unavailable pages carry no peers");
  });

  it("carries a started child's address only with a confirmed launch", () => {
    const address: SessionPeerAddress = { hostId: HOST_A, sessionId: SESSION_X };
    const ack = { version: 1, type: "spawn_result", instanceId: "1234", generation: "abcd", requestId: "ef01" };
    assert.deepEqual(parseSpawnAck({ ...ack, outcome: "started", address })?.address, address);
    assert.equal(parseSpawnAck({ ...ack, outcome: "failed", address }), undefined);
    assert.equal(parseSpawnAck({ ...ack, outcome: "started", address: { ...address, hostId: "x" } }), undefined);
    assert.equal(Object.hasOwn(parseSpawnAck({ ...ack, outcome: "started" })!, "address"), false);
    assert.deepEqual(parseSessionSpawnOutcome({ outcome: "started", address }), { outcome: "started", address });
    assert.equal(parseSessionSpawnOutcome({ outcome: "started", address: {} }), "started", "the launch is kept, the bad address dropped");
    assert.equal(parseSessionSpawnOutcome({ outcome: "failed", address }), undefined);
    assert.equal(parseSessionSpawnOutcome({ outcome: "failed", address, cloneFailure: "git" }, { clone: true }), undefined);
    assert.equal(parseSessionSpawnOutcome({ outcome: "failed" }), undefined);
    assert.equal(parseSessionSpawnOutcome("unknown"), "unknown");
    assert.equal(sessionSpawnOutcomeKind({ outcome: "started", address }), "started");
  });

  it("round-trips optional SessionHosts peer host ids and keeps the old shape byte-identical", () => {
    const identity = { ...ID, requestId: randomUUID() };
    const old: SessionHostsSnapshot = { ownKinds: ["pi"], hosts: [{ id: "laptop", label: "Laptop", kinds: ["pi"] }] };
    const oldFrames = encodeSessionHostsResultFrames(identity, old);
    assert.equal(oldFrames.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(oldFrames[0]!)).sort(),
      ["generation", "hosts", "instanceId", "outcome", "ownKinds", "part", "parts", "requestId", "token", "type", "version"]);
    const rich: SessionHostsSnapshot = {
      ownKinds: ["pi", "codex"],
      ownHostId: HOST_B,
      hosts: [{ id: "laptop", label: "Laptop", kinds: ["pi"], hostId: HOST_A }, { id: "desk", label: "Desk", kinds: [] }],
    };
    const frames = encodeSessionHostsResultFrames(identity, rich);
    const assembler = new SessionHostsResultAssembler(identity.requestId);
    const step = assembler.accept(parseHostsResult(JSON.parse(frames[0]!))!);
    assert.equal(step.status, "complete");
    assert.deepEqual(step.status === "complete" ? step.snapshot : undefined, rich);
    assert.equal(parseSessionHostsSnapshot({ ...rich, ownHostId: "laptop" }), undefined);
    assert.equal(parseSessionHostsSnapshot({ ...old, hosts: [{ ...old.hosts[0], hostId: "nope" }] }), undefined);
  });

  it("parses the optional bounded status model and treats a bad value as unknown", () => {
    const status = {
      version: 1, type: "status", instanceId: "1234", generation: "abcd", sequence: 1,
      busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"],
    };
    assert.equal(Object.hasOwn(parseStatus(status)!, "model"), false);
    assert.equal(parseStatus({ ...status, model: "claude-x" })?.model, "claude-x");
    assert.equal(parseStatus({ ...status, model: "bad\u0007" })?.model, null);
    assert.equal(parseStatus({ ...status, model: 7 })?.model, null);
    assert.equal(readPiModelId({ model: { id: "m-1" } }), "m-1");
    assert.equal(readPiModelId({ model: { id: "x".repeat(257) } }), null);
    assert.equal(readPiModelId({ get model() { throw new Error("stale"); } }), null);
  });
});

describe("Pi delivery admission", () => {
  const gate = (overrides: Partial<Parameters<typeof deliverSessionPeerMessageToPi>[2]> = {}) => ({
    owns: () => true,
    shuttingDown: () => false,
    humanInputPending: () => false,
    humanInputUnknown: () => false,
    provesConversation: () => true,
    ...overrides,
  });
  let previousRole: string | undefined;
  beforeEach(() => {
    previousRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
    delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  });
  afterEach(() => {
    if (previousRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
    else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = previousRole;
  });

  it("hands Pi one custom-typed, turn-triggering follow-up and never a human user message", () => {
    const calls: unknown[][] = [];
    const userMessages: unknown[] = [];
    const pi = {
      sendMessage(...args: unknown[]) { calls.push(args); return Promise.reject(new Error("late")); },
      sendUserMessage(...args: unknown[]) { userMessages.push(args); },
    };
    const sent = envelope();
    assert.equal(deliverSessionPeerMessageToPi(pi, sent, gate()), "accepted");
    assert.deepEqual(calls, [piPeerMessage(sent)]);
    assert.equal(userMessages.length, 0, "the human input path is never used");
  });

  it("refuses workers and human prompts and fails closed on shutdown, stale proof, or a missing API", () => {
    const calls: unknown[] = [];
    const pi = { sendMessage: (...args: unknown[]) => { calls.push(args); } };
    assert.equal(deliverSessionPeerMessageToPi(pi, envelope(), gate({ humanInputPending: () => true })), "refused");
    assert.equal(deliverSessionPeerMessageToPi(pi, envelope(), gate({ humanInputUnknown: () => true })), "unavailable",
      "an unestablished question-panel state is never treated as clear");
    assert.equal(deliverSessionPeerMessageToPi(pi, envelope(), gate({ shuttingDown: () => true })), "unavailable");
    assert.equal(deliverSessionPeerMessageToPi(pi, envelope(), gate({ provesConversation: () => false })), "unavailable");
    assert.equal(deliverSessionPeerMessageToPi(pi, envelope(), gate({ owns: () => false })), "unavailable");
    assert.equal(deliverSessionPeerMessageToPi({}, envelope(), gate()), "unavailable");
    assert.equal(deliverSessionPeerMessageToPi({ sendUserMessage: () => undefined }, envelope(), gate()), "unavailable",
      "no fallback to the human user-message API");
    assert.equal(deliverSessionPeerMessageToPi({ sendMessage() { throw new Error("busy"); } }, envelope(), gate()), "unavailable");
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    assert.equal(deliverSessionPeerMessageToPi(pi, envelope(), gate()), "refused");
    assert.equal(calls.length, 0, "nothing reached Pi");
  });
});

// ----------------------------------------------------------------------
// Broker + reporter integration
// ----------------------------------------------------------------------

interface Hosted {
  broker: NativeReviewStatusBroker;
  registration: StatusRegistration;
  statuses: SessionHostStatus[];
  sent: unknown[][];
  userMessages: unknown[][];
  trigger(name: string, ...args: unknown[]): Promise<void>;
  ctx: Record<string, unknown> & { sessionManager: Record<string, unknown> };
  sockets: net.Socket[];
  state: { sessionId: string; idle: boolean; model: string };
}

const brokers: NativeReviewStatusBroker[] = [];
const rawClients: net.Socket[] = [];

function resetProcessState(): void {
  delete process.env[HOST_BOOTSTRAP_ENV];
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_STICKY_STATE_KEY];
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_SPAWN_CAPABILITY_KEY];
  ownedActivityTest.resetOwnedActivityForTests();
  startupRequestTest.clearProcessMetadata();
}

let savedRole: string | undefined;
let savedColumns: string | undefined;
beforeEach(() => {
  savedRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  savedColumns = process.env[SESSION_HOST_TITLE_COLUMNS_ENV];
  delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  resetProcessState();
});
afterEach(async () => {
  for (const socket of rawClients.splice(0)) socket.destroy();
  for (const broker of brokers.splice(0)) await broker.dispose();
  brokerTest.setPeerTimeoutForTests(undefined);
  brokerTest.setPeerOutboundLimitForTests(undefined);
  resetProcessState();
  if (savedRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = savedRole;
  if (savedColumns === undefined) delete process.env[SESSION_HOST_TITLE_COLUMNS_ENV];
  else process.env[SESSION_HOST_TITLE_COLUMNS_ENV] = savedColumns;
});

const QUESTION_PANEL_KEY = "review-gate-pending-questions";

/** The gate's session-start panel sync, through the reporter's observing wrapper. */
async function setQuestionPanel(hosted: Pick<Hosted, "ctx" | "statuses">, open: boolean): Promise<void> {
  (hosted.ctx.ui as { setWidget: (...args: unknown[]) => unknown })
    .setWidget(QUESTION_PANEL_KEY, open ? ["Pending input"] : undefined, { placement: "aboveEditor" });
  await waitFor(() => hosted.statuses.at(-1)?.pendingInput === open, `question panel ${open ? "open" : "clear"}`);
}

async function startHosted(
  extra: Partial<StatusBrokerStatusHandlers> = {},
  options: { panel?: "observed-clear" | "unobserved" } = {},
): Promise<Hosted> {
  const broker = await createStatusBroker();
  brokers.push(broker);
  const statuses: SessionHostStatus[] = [];
  const registration = broker.register(randomUUID(), {
    onStatus: (status) => statuses.push(status),
    onDisconnect: () => undefined,
    ...extra,
  });
  process.env[HOST_BOOTSTRAP_ENV] = JSON.stringify(registration.bootstrap);
  process.env[SESSION_HOST_TITLE_COLUMNS_ENV] = "32";
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const sent: Hosted["sent"] = [];
  const userMessages: Hosted["userMessages"] = [];
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    sendMessage(...args: unknown[]) {
      sent.push(args);
    },
    sendUserMessage(...args: unknown[]) {
      userMessages.push(args);
    },
  };
  const sockets: net.Socket[] = [];
  await activate(pi, {
    reconnectDelayMs: 10,
    peerTimeoutMs: 2_000,
    onSocket: (socket) => sockets.push(socket),
  });
  const state = { sessionId: "native-a", idle: true, model: "model-1" };
  const ctx = {
    mode: "tui",
    ui: { setWidget: () => undefined },
    isIdle: () => state.idle,
    shutdown: () => undefined,
    abort: () => { throw new Error("a peer message must never abort"); },
    get model() { return { id: state.model }; },
    sessionManager: {
      getSessionId: () => state.sessionId,
      getSessionName: () => "Receiver",
      getEntries: () => [],
    },
  };
  const trigger = async (name: string, ...args: unknown[]): Promise<void> => {
    for (const handler of hooks.get(name) ?? []) await handler(...args);
  };
  await trigger("session_start", { type: "session_start", reason: "startup" }, ctx);
  await waitFor(() => statuses.find((status) => status.nativeSession?.sessionId === state.sessionId), "first status");
  const hosted = { broker, registration, statuses, sent, userMessages, trigger, ctx, sockets, state };
  if (options.panel !== "unobserved") await setQuestionPanel(hosted, false);
  return hosted;
}

function messagingClient(results: { list?: () => unknown; send?: (input: SessionPeerSend, signal?: AbortSignal) => unknown } = {}) {
  const calls: Array<{ kind: string; input?: SessionPeerSend; signal?: AbortSignal }> = [];
  return {
    calls,
    client: {
      peers: async (signal?: AbortSignal) => {
        calls.push({ kind: "list", signal });
        return (results.list?.() ?? { outcome: "complete", peers: [peer()] }) as SessionPeerListing;
      },
      send: async (input: SessionPeerSend, signal?: AbortSignal) => {
        calls.push({ kind: "send", input, signal });
        return (results.send?.(input, signal) ?? "accepted") as SessionPeerResult;
      },
    },
  };
}

describe("SessionPeers through the broker and reporter", () => {
  it("keeps the old launch surface unchanged without a messaging grant", async () => {
    const hosted = await startHosted({ onSpawnRequest: async () => "started" });
    assert.equal(hosted.registration.bootstrap.sessionMessaging, undefined);
    assert.equal(hosted.registration.sessionPeerTarget?.(), undefined);
    const capability = getSessionHostSpawnCapability();
    assert.ok(capability);
    assert.equal(capability.messaging, undefined, "no grant: no messaging capability");
    assert.equal(hosted.statuses.some((status) => Object.hasOwn(status, "model")), false, "no model without the opt-in");
    assert.equal(await capability.spawn({ workspace: "/w", title: "t", prompt: "p" }), "started");
  });

  it("lists and sends through the registration's client with an exact proven sender", async () => {
    const peers = Array.from({ length: 60 }, (_, index) => peer({
      sessionId: `s_${String(index).padStart(43, "0")}`, workspace: `/w/${"x".repeat(900)}`,
    }));
    const fake = messagingClient({ list: () => ({ outcome: "complete", peers }), send: () => "accepted" });
    const hosted = await startHosted({ messaging: fake.client });
    assert.equal(hosted.registration.bootstrap.sessionMessaging, 1);
    const messaging = getSessionHostSpawnCapability()?.messaging;
    assert.ok(messaging, "the grant publishes the messaging client");
    assert.deepEqual(await messaging.peers(), { outcome: "complete", peers }, "a multi-page listing reassembles exactly");
    const input = { hostId: HOST_A, sessionId: SESSION_X, message: "please review", extra: "dropped" } as SessionPeerSend;
    assert.equal(await messaging.send(input), "accepted");
    assert.deepEqual(fake.calls.map((call) => call.kind), ["list", "send"]);
    assert.deepEqual(fake.calls[1]!.input, { hostId: HOST_A, sessionId: SESSION_X, message: "please review" });
    assert.ok(fake.calls[1]!.signal instanceof AbortSignal);
    assert.equal(await messaging.send({ hostId: "laptop", sessionId: SESSION_X, message: "x" }), "refused");
    assert.equal(fake.calls.length, 2, "an invalid send never reaches the host");
  });

  it("reports client timeouts, throws, and malformed answers without retrying", async () => {
    brokerTest.setPeerTimeoutForTests(40);
    let mode: "hang" | "throw" | "bad" = "hang";
    const fake = messagingClient({
      list: () => (mode === "bad" ? { outcome: "complete", peers: [{ nope: 1 }] } : undefined),
      send: (_input, signal) => {
        if (mode === "throw") throw new Error("boom");
        if (mode === "bad") return "delivered";
        return new Promise((resolve) => signal?.addEventListener("abort", () => resolve("accepted")));
      },
    });
    const hosted = await startHosted({ messaging: fake.client });
    const messaging = getSessionHostSpawnCapability()!.messaging!;
    assert.equal(await messaging.send({ hostId: HOST_A, sessionId: SESSION_X, message: "a" }), "unknown", "deadline after hand-off");
    mode = "throw";
    assert.equal(await messaging.send({ hostId: HOST_A, sessionId: SESSION_X, message: "b" }), "unknown");
    mode = "bad";
    assert.equal(await messaging.send({ hostId: HOST_A, sessionId: SESSION_X, message: "c" }), "unknown");
    assert.deepEqual(await messaging.peers(), { outcome: "unavailable", peers: [] });
    assert.equal(fake.calls.filter((call) => call.kind === "send").length, 3, "one client call per send");
    assert.ok(hosted.registration.sessionPeerTarget?.()?.current(), "the authenticated channel survives");
  });

  it("settles in-flight calls on disconnect (send unknown, listing unavailable) and works again after reconnect", async () => {
    let hang = true;
    // An abort-honouring client: its work settles when the broker aborts it, which frees its slot.
    const untilAborted = (signal: AbortSignal | undefined, value: unknown) =>
      new Promise((resolve) => signal?.addEventListener("abort", () => resolve(value), { once: true }));
    let listSignal: AbortSignal | undefined;
    const fake = messagingClient({
      list: () => (hang ? untilAborted(listSignal, { outcome: "complete", peers: [] }) : undefined),
      send: (_input, signal) => (hang ? untilAborted(signal, "accepted") : "accepted"),
    });
    const peers = fake.client.peers;
    fake.client.peers = (signal?: AbortSignal) => {
      listSignal = signal;
      return peers(signal);
    };
    const hosted = await startHosted({ messaging: fake.client });
    const messaging = getSessionHostSpawnCapability()!.messaging!;
    const send = messaging.send({ hostId: HOST_A, sessionId: SESSION_X, message: "a" });
    const list = messaging.peers();
    await waitFor(() => fake.calls.length === 2, "both calls reached the client");
    assert.ok(fake.calls.every((call) => call.signal?.aborted === false));
    const statusCount = hosted.statuses.length;
    hosted.sockets.at(-1)!.destroy();
    assert.equal(await send, "unknown", "a lost send may have been delivered");
    assert.deepEqual(await list, { outcome: "unavailable", peers: [] });
    await waitFor(() => fake.calls.every((call) => call.signal?.aborted === true), "client signals aborted");
    hang = false;
    await waitFor(() => hosted.statuses.length > statusCount, "reconnected status");
    assert.equal(await messaging.send({ hostId: HOST_A, sessionId: SESSION_X, message: "b" }), "accepted");
    assert.equal(fake.calls.length, 3, "nothing was retried");
  });

  it("withholds Pi's first-message display fallback from the peer target", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client });
    hosted.state.sessionId = "unnamed";
    hosted.ctx.sessionManager.getSessionName = () => undefined;
    hosted.ctx.sessionManager.getEntries = () => [
      { type: "message", message: { role: "user", content: "private opening prompt" } },
    ];
    await hosted.trigger("session_start", { type: "session_start", reason: "new" }, hosted.ctx);
    const status = await waitFor(() => hosted.statuses.find(s => s.nativeSession?.sessionId === "unnamed"), "new session");
    assert.equal(status.nativeSession?.name, "private opening prompt", "existing sidebar display stays unchanged");
    const target = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "new target");
    assert.equal(target.sessionName, undefined);
  });

  it("delivers to the proven current conversation, waking idle and following up when busy", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client });
    const target = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "target");
    assert.equal(target.conversationId, "native-a", "the stable Pi session id, without an epoch");
    assert.equal(target.harness, "pi");
    assert.equal(target.model, "model-1");
    assert.equal(target.sessionName, "Receiver");
    assert.equal(target.available, true);
    assert.equal(target.current(), true);
    const idle = envelope("wake up");
    assert.equal(await target.deliver(idle, new AbortController().signal), "accepted");
    hosted.state.idle = false;
    await hosted.trigger("agent_start", { type: "agent_start" });
    const busy = envelope("queue me");
    assert.equal(await target.deliver(busy, new AbortController().signal), "accepted");
    assert.deepEqual(hosted.sent, [piPeerMessage(idle), piPeerMessage(busy)], "idle wakes and busy queues the same way");
    assert.equal(hosted.userMessages.length, 0, "never delivered as human user input");
    assert.equal(await target.deliver({ ...idle, message: "" }, new AbortController().signal), "refused");
    hosted.state.model = "model-2";
    await hosted.trigger("model_select", { type: "model_select" });
    await waitFor(() => target.model === "model-2", "model update");
  });

  it("refuses delivery while a human prompt is open", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client });
    const target = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "target");
    await hosted.trigger("ui_prompt_start", {});
    await waitFor(() => hosted.statuses.at(-1)?.inputSurface === true, "input surface status");
    assert.equal(target.available, false);
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "refused");
    await hosted.trigger("ui_prompt_end", {});
    await waitFor(() => target.available, "prompt closed");
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "accepted");
    assert.equal(hosted.sent.length, 1);
  });

  it("requires positive evidence that no human question is open before anything reaches Pi", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client }, { panel: "unobserved" });
    assert.equal(hosted.statuses.at(-1)?.pendingInput, null, "a panel present before observation is unknown");
    const target = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "target");
    assert.equal(target.available, false, "unknown human-input state is not available");
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "unavailable");
    await setQuestionPanel(hosted, true);
    assert.equal(target.available, false);
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "refused", "an observed open question");
    assert.equal(hosted.sent.length, 0, "nothing reached Pi until the panel is observed clear");
    await setQuestionPanel(hosted, false);
    assert.equal(target.available, true);
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "accepted");
    assert.equal(hosted.sent.length, 1);
  });

  it("does not trust a cached clear once the question-panel sink bypasses the observer", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client });
    const target = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "target");
    assert.equal(target.available, true);
    // Another component replaces the session's setWidget: a later panel open is never observed.
    const panel: unknown[] = [];
    (hosted.ctx.ui as Record<string, unknown>).setWidget = (key: unknown, value: unknown) => {
      if (key === QUESTION_PANEL_KEY) panel.push(value);
    };
    ((hosted.ctx.ui as Record<string, unknown>).setWidget as (...args: unknown[]) => unknown)(
      QUESTION_PANEL_KEY, ["Pending input"]);
    assert.equal(panel.length, 1);
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "unavailable");
    assert.equal(hosted.sent.length, 0, "nothing reached Pi");
    await waitFor(() => hosted.statuses.at(-1)?.pendingInput === null, "the cached clear is withdrawn");
    assert.equal(target.available, false);
  });

  it("keeps observing the session's question-panel sink across compaction", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client });
    const target = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "target");
    const compacted = { ...hosted.ctx, ui: { setWidget: () => undefined } };
    await hosted.trigger("session_compact", { type: "session_compact" }, compacted);
    assert.equal(await target.deliver(envelope("still observed"), new AbortController().signal), "accepted");
    await setQuestionPanel(hosted, true); // The gate keeps writing to the session-start sink.
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "refused");
    assert.equal(hosted.sent.length, 1);
  });

  it("never follows a reset, switched, shut-down, disconnected, or released conversation", async () => {
    const hosted = await startHosted({ messaging: messagingClient().client });
    const first = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "target");

    // Proof at write: the live Pi session changed before the host observed it.
    hosted.state.sessionId = "native-b";
    assert.equal(await first.deliver(envelope(), new AbortController().signal), "unavailable");
    assert.equal(hosted.sent.length, 0);

    // A new session_start advances the epoch: the old target is no longer current.
    await hosted.trigger("session_start", { type: "session_start", reason: "new" }, hosted.ctx);
    await waitFor(() => hosted.statuses.find((s) => s.nativeSession?.sessionId === "native-b"), "reset status");
    await setQuestionPanel(hosted, false);
    assert.equal(first.current(), false);
    assert.equal(await first.deliver(envelope(), new AbortController().signal), "unavailable");
    const second = await waitFor(() => hosted.registration.sessionPeerTarget?.(), "new target");
    assert.equal(second.conversationId, "native-b");

    // Disconnect and reconnect: only a fresh target from the new connection works.
    const statusCount = hosted.statuses.length;
    hosted.sockets.at(-1)!.destroy();
    await waitFor(() => !second.current(), "disconnect observed");
    await waitFor(() => hosted.statuses.length > statusCount && hosted.registration.sessionPeerTarget?.(), "reconnect");
    assert.equal(await second.deliver(envelope(), new AbortController().signal), "unavailable");
    const third = hosted.registration.sessionPeerTarget!()!;
    assert.equal(await third.deliver(envelope(), new AbortController().signal), "accepted");

    // A requested shutdown withdraws every target.
    assert.equal((await hosted.registration.shutdown()).status, "requested");
    assert.equal(hosted.registration.sessionPeerTarget?.(), undefined);
    assert.equal(await third.deliver(envelope(), new AbortController().signal), "unavailable");
    hosted.registration.release();
    assert.equal(third.current(), false);
    assert.equal(hosted.sent.length, 1);
  });

  it("relays a started child's address and SessionHosts peer ids", async () => {
    const address = { hostId: HOST_A, sessionId: SESSION_X };
    const snapshot = { ownKinds: ["pi"], ownHostId: HOST_B, hosts: [{ id: "desk", label: "Desk", kinds: ["pi"], hostId: HOST_A }] };
    await startHosted({
      onRoutedSpawnRequest: async () => ({ outcome: "started", address }),
      onSessionHostsRequest: async () => snapshot as SessionHostsSnapshot,
    });
    const capability = getSessionHostSpawnCapability()!;
    assert.deepEqual(await capability.spawn({ workspace: "/w", title: "t", prompt: "p", kind: "pi" }), { outcome: "started", address });
    assert.deepEqual(await capability.inspectHosts!(), { outcome: "complete", snapshot });
  });
});

// ----------------------------------------------------------------------
// Raw authenticated clients: malformed, stale, timeout, and replay paths
// ----------------------------------------------------------------------

interface RawClient {
  socket: net.Socket;
  frames: Array<Record<string, unknown>>;
  closed: () => boolean;
  write(message: Record<string, unknown>): void;
  status(sequence: number): void;
}

function rawRequest(
  registration: StatusRegistration,
  type: "peer_list_request" | "peer_send_request",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const { bootstrap } = registration;
  return {
    version: 1, type, instanceId: bootstrap.instanceId, generation: bootstrap.generation, token: bootstrap.token,
    requestId: randomUUID(), senderSessionId: "native-raw", senderSessionEpoch: 4,
    ...(type === "peer_send_request" ? { send: { hostId: HOST_A, sessionId: SESSION_X, message: "hi" } } : {}),
    ...overrides,
  };
}

async function rawReply(raw: RawClient, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return waitFor(() => raw.frames.find((frame) => frame.requestId === request.requestId), "reply");
}

async function connectRaw(
  registration: StatusRegistration,
  capabilities: string[],
  options: { statusSequence?: number | false } = {},
): Promise<RawClient> {
  const socket = net.connect(registration.bootstrap.socketPath);
  rawClients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => undefined);
  let closed = false;
  socket.on("close", () => { closed = true; });
  const frames: Array<Record<string, unknown>> = [];
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      frames.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  const { bootstrap } = registration;
  const write = (message: Record<string, unknown>): void => { socket.write(`${JSON.stringify(message)}\n`); };
  write({ version: 1, type: "hello", instanceId: bootstrap.instanceId, generation: bootstrap.generation, token: bootstrap.token, capabilities });
  const status = (sequence: number): void => write({
    version: 1, type: "status", instanceId: bootstrap.instanceId, generation: bootstrap.generation, sequence,
    busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"],
    nativeSession: { sessionId: "native-raw", epoch: 4, name: "Raw" },
  });
  if (options.statusSequence !== false) status(options.statusSequence ?? 1);
  return { socket, frames, closed: () => closed, write, status };
}

describe("SessionPeers broker fail-closed paths", () => {
  async function rawHosted(handlers: Partial<StatusBrokerStatusHandlers> = {}) {
    const broker = await createStatusBroker();
    brokers.push(broker);
    const statuses: SessionHostStatus[] = [];
    const registration = broker.register(randomUUID(), {
      onStatus: (status) => statuses.push(status), onDisconnect: () => undefined, ...handlers,
    });
    return { broker, registration, statuses };
  }

  it("never targets a reporter that did not advertise messaging", async () => {
    const { registration, statuses } = await rawHosted({ messaging: messagingClient().client });
    await connectRaw(registration, ["activity-census"]);
    await waitFor(() => statuses.length > 0, "status");
    assert.equal(registration.sessionPeerTarget?.(), undefined);
  });

  it("settles silent, malformed, and disconnected deliveries as unknown and late replies are ignored", async () => {
    brokerTest.setPeerTimeoutForTests(40);
    const { registration, statuses } = await rawHosted({ messaging: messagingClient().client });
    const raw = await connectRaw(registration, [SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => statuses.length > 0, "status");
    const target = registration.sessionPeerTarget!()!;
    assert.equal(target.conversationId, "native-raw");
    assert.equal(await target.deliver(envelope(), new AbortController().signal), "unknown", "silent child");
    const request = await waitFor(() => raw.frames.find((frame) => frame.type === "peer_deliver_request"), "request");
    assert.equal(request.expectedSessionEpoch, 4);
    const { bootstrap } = registration;
    const ack = (requestId: unknown, overrides: Record<string, unknown> = {}) => ({
      version: 1, type: "peer_deliver_result", instanceId: bootstrap.instanceId, generation: bootstrap.generation,
      requestId, expectedSessionId: "native-raw", expectedSessionEpoch: 4, result: "accepted", ...overrides,
    });
    raw.write(ack(request.requestId));
    await sleep(20);
    assert.equal(raw.closed(), false, "a late reply after the deadline is ignored");

    const controller = new AbortController();
    const cancelled = target.deliver(envelope(), controller.signal);
    controller.abort();
    assert.equal(await cancelled, "unknown", "cancellation after the write is unknown");

    brokerTest.setPeerTimeoutForTests(2_000);
    const mismatched = target.deliver(envelope(), new AbortController().signal);
    const second = await waitFor(() => raw.frames.filter((frame) => frame.type === "peer_deliver_request")[2], "third request");
    raw.write(ack(second.requestId, { expectedSessionEpoch: 5 }));
    assert.equal(await mismatched, "unknown");
    await waitFor(() => raw.closed(), "a mismatched acknowledgement closes the channel");
    assert.equal(target.current(), false);
  });

  it("refuses ungranted, stale-sender, and replayed child requests", async () => {
    const fake = messagingClient();
    const { registration, statuses } = await rawHosted({ messaging: fake.client });
    const raw = await connectRaw(registration, [SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => statuses.length > 0, "status");
    const { bootstrap } = registration;
    const request = (overrides: Record<string, unknown>) => ({
      version: 1, type: "peer_send_request", instanceId: bootstrap.instanceId, generation: bootstrap.generation,
      token: bootstrap.token, requestId: randomUUID(), senderSessionId: "native-raw", senderSessionEpoch: 4,
      send: { hostId: HOST_A, sessionId: SESSION_X, message: "hi" }, ...overrides,
    });
    const stale = request({ senderSessionEpoch: 3 });
    raw.write(stale);
    const refused = await waitFor(() => raw.frames.find((frame) => frame.requestId === stale.requestId), "stale reply");
    assert.equal(refused.result, "refused");
    const good = request({});
    raw.write(good);
    assert.equal((await waitFor(() => raw.frames.find((frame) => frame.requestId === good.requestId), "reply")).result, "accepted");
    assert.equal(fake.calls.length, 1, "only the proven sender reached the client");
    raw.write(good);
    await waitFor(() => raw.closed(), "a replayed request id closes the channel");
    assert.equal(fake.calls.length, 1, "a send never runs twice");

    const ungranted = await rawHosted();
    const other = await connectRaw(ungranted.registration, [SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => ungranted.statuses.length > 0, "status");
    const message = {
      ...request({}), instanceId: ungranted.registration.bootstrap.instanceId,
      generation: ungranted.registration.bootstrap.generation, token: ungranted.registration.bootstrap.token,
      type: "peer_list_request",
    } as Record<string, unknown>;
    delete message.send;
    other.write(message);
    const reply = await waitFor(() => other.frames.find((frame) => frame.requestId === message.requestId), "reply");
    assert.equal(reply.outcome, "refused");
    assert.deepEqual(reply.peers, []);
  });

  it("trusts a conversation only from the connection that reported it, not from a replacement hello", async () => {
    const fake = messagingClient();
    const { registration, statuses } = await rawHosted({ messaging: fake.client });
    const original = await connectRaw(registration, ["activity-census", SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => statuses.length === 1, "status");
    assert.ok(registration.sessionPeerTarget?.(), "the reporting connection is proven");
    // A census request sent on the original socket, then superseded before its reply.
    const census = registration.requestActivity!();
    const activityRequest = await waitFor(
      () => original.frames.find((frame) => frame.type === "activity_request"), "activity request");
    const replacement = await connectRaw(registration, ["activity-census", SESSION_MESSAGING_CAPABILITY],
      { statusSequence: false });
    assert.equal((await census).status, "disconnected");
    await waitFor(() => registration.sessionPeerTarget?.() === undefined, "the replacement is not yet proven");
    // The replacement replays the old socket's census: it must not adopt that proof.
    const { bootstrap } = registration;
    replacement.write({
      version: 1, type: "activity_result", instanceId: bootstrap.instanceId, generation: bootstrap.generation,
      requestId: activityRequest.requestId, outcome: "complete",
      status: {
        version: 1, type: "status", instanceId: bootstrap.instanceId, generation: bootstrap.generation, sequence: 2,
        busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"],
        nativeSession: { sessionId: "native-raw", epoch: 4, name: "Raw" },
      },
      observedSessionId: "native-raw", observedSessionEpoch: 4,
    });
    await sleep(20);
    assert.equal(statuses.length, 1, "a cross-connection census reply is ignored");
    assert.equal(registration.sessionPeerTarget?.(), undefined);
    assert.equal(replacement.closed(), false);
    const list = rawRequest(registration, "peer_list_request");
    replacement.write(list);
    assert.equal((await rawReply(replacement, list)).outcome, "unavailable");
    const send = rawRequest(registration, "peer_send_request");
    replacement.write(send);
    assert.equal((await rawReply(replacement, send)).result, "unavailable");
    assert.equal(fake.calls.length, 0, "no client call before the replacement reports its own conversation");
    replacement.status(2); // Still sequence 2: the replayed census advanced nothing.
    const target = await waitFor(() => registration.sessionPeerTarget?.(), "proven after its own status");
    assert.equal(target.conversationId, "native-raw");
    const after = rawRequest(registration, "peer_send_request");
    replacement.write(after);
    assert.equal((await rawReply(replacement, after)).result, "accepted");
  });

  it("keeps abort-insensitive client work counted across deadlines and reconnects until it settles", async () => {
    brokerTest.setPeerTimeoutForTests(30);
    const deferred: Array<(result: SessionPeerResult) => void> = [];
    const fake = messagingClient({ send: () => new Promise<SessionPeerResult>((resolve) => deferred.push(resolve)) });
    const { registration, statuses } = await rawHosted({ messaging: fake.client });
    const raw = await connectRaw(registration, [SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => statuses.length === 1, "status");
    for (let index = 0; index < 2; index += 1) {
      const request = rawRequest(registration, "peer_send_request");
      raw.write(request);
      assert.equal((await rawReply(raw, request)).result, "unknown", "the reply deadline still answers");
    }
    const third = rawRequest(registration, "peer_send_request");
    raw.write(third);
    assert.equal((await rawReply(raw, third)).result, "unavailable", "unsettled work keeps both slots");
    const reconnected = await connectRaw(registration, [SESSION_MESSAGING_CAPABILITY], { statusSequence: 2 });
    await waitFor(() => statuses.length === 2, "reconnected status");
    const fourth = rawRequest(registration, "peer_send_request");
    reconnected.write(fourth);
    assert.equal((await rawReply(reconnected, fourth)).result, "unavailable", "a reconnect does not mint new slots");
    assert.equal(fake.calls.length, 2);
    deferred.shift()!("accepted");
    await sleep(10);
    const fifth = rawRequest(registration, "peer_send_request");
    reconnected.write(fifth);
    await waitFor(() => fake.calls.length === 3, "settled work restores one admission slot");
    for (const resolve of deferred.splice(0)) resolve("accepted");
  });

  it("refuses deliveries unwritten once a non-reading child reaches the outbound byte bound", async () => {
    brokerTest.setPeerTimeoutForTests(1);
    brokerTest.setPeerOutboundLimitForTests(64 * 1024);
    const { registration, statuses } = await rawHosted({ messaging: messagingClient().client });
    const raw = await connectRaw(registration, [SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => statuses.length === 1, "status");
    raw.socket.pause();
    const target = registration.sessionPeerTarget!()!;
    const body = "x".repeat(SESSION_PEER_MAX_MESSAGE_BYTES);
    let refusedAt = -1;
    for (let index = 0; index < 2_000 && refusedAt < 0; index += 1) {
      const result = await target.deliver(envelope(body), new AbortController().signal);
      if (result === "unavailable") refusedAt = index;
      else assert.equal(result, "unknown", "a written but unanswered delivery is unknown");
    }
    assert.ok(refusedAt > 0, "the bound is reached only after the kernel buffer fills");
    assert.equal(target.current(), true, "an unwritten delivery keeps the channel");
    assert.equal(await target.deliver(envelope(body), new AbortController().signal), "unavailable");
    brokerTest.setPeerOutboundLimitForTests(undefined);
  });

  it("retires a child that does not drain its replies and never buffers an over-bound listing", async () => {
    brokerTest.setPeerOutboundLimitForTests(64 * 1024);
    const many = Array.from({ length: 30 }, (_, index) => peer({
      sessionId: `s_${String(index).padStart(43, "0")}`, workspace: `/w/${"x".repeat(1000)}`,
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(many)) < 48 * 1024 && Buffer.byteLength(JSON.stringify(many)) * 2 > 64 * 1024);
    let listing: SessionPeerListing = { outcome: "complete", peers: many };
    const { registration, statuses } = await rawHosted({ messaging: messagingClient({ list: () => listing }).client });
    const raw = await connectRaw(registration, [SESSION_MESSAGING_CAPABILITY]);
    await waitFor(() => statuses.length === 1, "status");

    listing = { outcome: "complete", peers: [...many, ...many.map((p, i) => ({ ...p, sessionId: `s_${String(i + 100).padStart(43, "0")}` }))] };
    const oversized = rawRequest(registration, "peer_list_request");
    raw.write(oversized);
    assert.equal((await rawReply(raw, oversized)).outcome, "unavailable", "a listing over the bound alone is not buffered");
    listing = { outcome: "complete", peers: many };

    raw.socket.pause();
    for (let index = 0; index < 2_000 && !raw.closed(); index += 1) {
      raw.write(rawRequest(registration, "peer_list_request"));
      await sleep(1);
    }
    assert.equal(raw.closed(), true, "the non-draining child is retired");
    assert.equal(registration.sessionPeerTarget?.(), undefined);
    brokerTest.setPeerOutboundLimitForTests(undefined);
  });
});
