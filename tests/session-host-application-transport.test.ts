/**
 * Application-event diagnostics over the authenticated Pi reporter connection
 * (issue #1309): real protocol, broker, and reporter on a private local
 * endpoint. Reporter and host share this process, so each accepted event is
 * observed twice: once as logged, once as received under the host's row id.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import net from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  applicationId,
  logApplicationEvent,
  observeApplicationEvents,
  type ObservedEvent,
} from "../src/session-host/application-events";
import { createStatusBroker, type NativeReviewStatusBroker, type StatusRegistration } from "../src/session-host/broker";
import { __test as ownedActivityTest } from "../src/session-host/owned-activity";
import {
  HOST_BOOTSTRAP_ENV,
  decodeFrame,
  encodeFrame,
  parseBootstrap,
  type SessionHostBootstrap,
  type SessionHostStatus,
} from "../src/session-host/protocol";
import activate, { SESSION_HOST_STICKY_STATE_KEY } from "../src/session-host/reporter";
import { SESSION_HOST_SPAWN_CAPABILITY_KEY } from "../src/session-host/spawn-capability";
import { __test as startupRequestTest } from "../src/session-host/startup-request";

interface Host {
  broker: NativeReviewStatusBroker;
  registration: StatusRegistration;
  statuses: SessionHostStatus[];
  /** Statuses and received events in host arrival order. */
  arrivals: Array<{ status: SessionHostStatus } | { event: ObservedEvent }>;
  received(): ObservedEvent[];
}

interface Child {
  sockets: net.Socket[];
  trigger(name: string, event?: unknown): Promise<void>;
}

const cleanups: Array<() => unknown> = [];
let savedRole: string | undefined;

function resetProcessState(): void {
  delete process.env[HOST_BOOTSTRAP_ENV];
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_STICKY_STATE_KEY];
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_SPAWN_CAPABILITY_KEY];
  ownedActivityTest.resetOwnedActivityForTests();
  startupRequestTest.clearProcessMetadata();
}

beforeEach(() => {
  savedRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  resetProcessState();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetProcessState();
  if (savedRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = savedRole;
  assert.equal(channel("pi-review-gate.session-host.application.v1").hasSubscribers, false, "no observer leaked");
});

async function waitFor(read: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function startHost(): Promise<Host> {
  const broker = await createStatusBroker();
  cleanups.push(() => broker.dispose());
  const instanceId = randomUUID();
  const statuses: SessionHostStatus[] = [];
  const arrivals: Host["arrivals"] = [];
  const registration = broker.register(instanceId, {
    onStatus: (status) => { statuses.push(status); arrivals.push({ status }); },
    onDisconnect: () => undefined,
  });
  cleanups.push(observeApplicationEvents((event) => {
    if (event.sessionId === applicationId(instanceId)) arrivals.push({ event });
  }));
  return {
    broker, registration, statuses, arrivals,
    received: () => arrivals.flatMap((item) => ("event" in item ? [item.event] : [])),
  };
}

/** One reporter incarnation; omit the bootstrap to reload from the process-sticky copy. */
async function startChild(host: Host, bootstrap?: SessionHostBootstrap): Promise<Child> {
  if (bootstrap) process.env[HOST_BOOTSTRAP_ENV] = JSON.stringify(bootstrap);
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const sockets: net.Socket[] = [];
  await activate({
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
  }, { reconnectDelayMs: 10, onSocket: (socket) => sockets.push(socket) });
  const ctx = {
    mode: "tui",
    ui: { setWidget: () => undefined },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "native-a", getSessionName: () => "Private title", getEntries: () => [] },
  };
  const trigger = async (name: string, event: unknown = { type: name }): Promise<void> => {
    for (const handler of hooks.get(name) ?? []) await handler(event, ctx);
  };
  cleanups.push(() => trigger("session_shutdown"));
  const before = host.statuses.length;
  await trigger("session_start");
  await waitFor(() => host.statuses.length > before, "first status");
  return { sockets, trigger };
}

/** A raw authenticated client standing in for a buggy or hostile reporter. */
async function rawClient(bootstrap: SessionHostBootstrap, hello = true) {
  const socket = net.connect(bootstrap.socketPath);
  cleanups.push(() => socket.destroy());
  let closed = false;
  socket.on("error", () => undefined);
  socket.on("close", () => { closed = true; });
  socket.resume();
  const { instanceId, generation, token } = bootstrap;
  const send = (frame: object): void => { socket.write(`${JSON.stringify(frame)}\n`); };
  if (hello) send({ version: 1, type: "hello", instanceId, generation, token });
  return {
    send,
    closed: () => closed,
    diagnostic: (event: unknown, overrides: object = {}) =>
      send({ version: 1, type: "application_event", instanceId, generation, event, ...overrides }),
    status: (sequence: number) => send({
      version: 1, type: "status", instanceId, generation, sequence,
      busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"],
    }),
  };
}

const wireEvent = (extra: object = {}) => ({ event: "review.invoke", level: "info", observedAt: 1_700_000_000_000, ...extra });

describe("Application-event transport", () => {
  it("advertises support additively and never rejects a bootstrap over it", async () => {
    const { registration } = await startHost();
    const { applicationEvents, ...legacy } = registration.bootstrap;
    assert.equal(applicationEvents, 1);
    assert.equal(Object.hasOwn(parseBootstrap(legacy)!, "applicationEvents"), false);
    assert.deepEqual(parseBootstrap({ ...legacy, applicationEvents: 2 }), legacy, "an unknown mode only disables diagnostics");
    const frame = {
      version: 1 as const, type: "application_event" as const,
      instanceId: legacy.instanceId, generation: legacy.generation, event: { anything: true },
    };
    assert.deepEqual(decodeFrame(encodeFrame(frame)), frame);
    assert.equal(decodeFrame(JSON.stringify({ ...frame, generation: "not an id" })), undefined);
  });

  it("carries a hosted event to the host as safe metadata, once, without a status", async () => {
    const host = await startHost();
    await startChild(host, host.registration.bootstrap);
    const statuses = host.statuses.length;
    const secret = "do not log this prompt";
    let observations = 0;
    cleanups.push(observeApplicationEvents(() => { observations += 1; }));
    logApplicationEvent({
      event: "prompt.accept", outcome: "accepted", waitMs: 12.4,
      conversationId: "native-a", correlationId: "operation-1", prompt: secret, path: "/private/file",
    } as never);
    logApplicationEvent({ event: "review.complete", outcome: "passed" });
    await waitFor(() => host.received().length === 2, "both events");
    const [first, second] = host.received();
    assert.equal(typeof first!.observedAt, "number");
    assert.deepEqual({ ...first, observedAt: 0 }, {
      event: "prompt.accept", level: "info", outcome: "accepted", waitMs: 12, backend: "pi", observedAt: 0,
      sessionId: applicationId(host.registration.bootstrap.instanceId),
      conversationId: applicationId("native-a"), correlationId: applicationId("operation-1"),
    });
    assert.equal(second!.event, "review.complete");
    // Any echo would already have been sent before this later event arrives.
    logApplicationEvent({ event: "callback.delivery", outcome: "delivered" });
    await waitFor(() => host.received().length === 3, "the later event");
    assert.equal(observations, 6, "each event is logged once and received once, never echoed");
    assert.equal(host.statuses.length, statuses, "diagnostics publish no status");
  });

  it("sends nothing to a host that did not advertise support", async () => {
    const host = await startHost();
    const { applicationEvents: _, ...legacy } = host.registration.bootstrap;
    const child = await startChild(host, legacy);
    logApplicationEvent({ event: "prompt.accept" });
    // A later status on the same ordered connection proves nothing preceded it.
    const statuses = host.statuses.length;
    await child.trigger("agent_start");
    await waitFor(() => host.statuses.length > statuses, "busy status");
    assert.deepEqual(host.received(), []);
    assert.equal(child.sockets.length, 1, "the connection stayed up");
  });

  it("projects hostile events and keeps the connection and status sequence", async () => {
    const host = await startHost();
    const client = await rawClient(host.registration.bootstrap);
    client.status(1);
    for (const bad of [undefined, null, "text", [], { event: "nope" }, wireEvent({ observedAt: "now" }),
      wireEvent({ event: "status.change" }), wireEvent({ event: "session.exit" })]) client.diagnostic(bad);
    client.diagnostic(wireEvent({
      sessionId: "a".repeat(24), backend: "codex", conversationId: "raw-id", reason: "free text", message: "secret",
    }));
    client.status(2);
    await waitFor(() => host.statuses.length === 2, "second status");
    assert.deepEqual(host.received(), [{
      ...wireEvent(), backend: "pi", sessionId: applicationId(host.registration.bootstrap.instanceId),
    }], "only the known event, under the host's own row and backend");
    assert.equal(client.closed(), false);
  });

  it("refuses unauthenticated, mismatched, superseded, and released senders", async () => {
    const host = await startHost();
    const { bootstrap } = host.registration;
    const unauthenticated = await rawClient(bootstrap, false);
    unauthenticated.diagnostic(wireEvent());
    await waitFor(unauthenticated.closed, "unauthenticated close");
    for (const wrong of [{ instanceId: randomUUID() }, { generation: randomUUID() }]) {
      const client = await rawClient(bootstrap);
      client.diagnostic(wireEvent(), wrong);
      await waitFor(client.closed, "mismatched close");
    }
    const old = await rawClient(bootstrap);
    old.status(1);
    await waitFor(() => host.statuses.length === 1, "old connection's status");
    const current = await rawClient(bootstrap);
    current.status(2);
    await waitFor(() => host.statuses.length === 2, "replacement's status");
    old.diagnostic(wireEvent());
    await waitFor(old.closed, "superseded close");
    host.registration.release();
    current.diagnostic(wireEvent());
    await waitFor(current.closed, "released close");
    assert.deepEqual(host.received(), []);
  });

  it("bounds the outbox under backpressure, lets status go first, and reports the loss", async () => {
    const host = await startHost();
    const child = await startChild(host, host.registration.bootstrap);
    const socket = child.sockets[0]!;
    await waitFor(() => socket.writableLength === 0, "an idle connection");
    const start = host.arrivals.length;
    socket.cork(); // Holds every write in this process until uncork.
    for (let attempt = 0; attempt < 500; attempt += 1) logApplicationEvent({ event: "prompt.queue", attempt });
    await child.trigger("agent_start");
    assert.ok(socket.writableLength < 4_096, "one diagnostic and one status are buffered, not 500 events");
    socket.uncork();
    await waitFor(() => host.received().length === 258, "retained events");
    const arrivals = host.arrivals.slice(start).map((item) => ("status" in item
      ? `status:${item.status.busy}`
      : item.event.event === "log.dropped" ? `dropped:${item.event.count}` : item.event.attempt));
    assert.deepEqual(arrivals, [0, "status:true", "dropped:243", ...Array.from({ length: 256 }, (_, index) => 244 + index)]);
  });

  it("delivers events logged while disconnected after the reporter reconnects", async () => {
    const host = await startHost();
    const child = await startChild(host, host.registration.bootstrap);
    const socket = child.sockets[0]!;
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.destroy();
    await closed;
    logApplicationEvent({ event: "callback.attempt", attempt: 7 });
    await waitFor(() => host.received().length === 1, "the event after reconnect");
    assert.equal(host.received()[0]!.attempt, 7);
    assert.equal(child.sockets.length, 2);
  });

  it("stops observing on shutdown and hands pending events and losses to the reloaded reporter", async () => {
    const host = await startHost();
    const child = await startChild(host, host.registration.bootstrap);
    const socket = child.sockets[0]!;
    await waitFor(() => socket.writableLength === 0, "an idle connection");
    socket.cork();
    logApplicationEvent({ event: "subtask.state", attempt: 1 }); // Buffered on the socket, lost with it.
    logApplicationEvent({ event: "subtask.state", attempt: 2 }); // Still in the outbox.
    await child.trigger("session_shutdown");
    logApplicationEvent({ event: "subtask.state", attempt: 3 }); // Nobody observes a retired session.
    await new Promise((resolve) => setImmediate(resolve));
    await startChild(host);
    logApplicationEvent({ event: "subtask.state", attempt: 4 });
    await waitFor(() => host.received().some((event) => event.attempt === 4), "the reloaded reporter's event");
    assert.deepEqual(host.received().map((event) => event.count ?? event.attempt), [1, 2, 4], "one loss, then each event once");
    assert.equal(host.received()[0]!.event, "log.dropped");
  });
});
