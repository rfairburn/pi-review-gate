/**
 * Synchronous owned Codex backend + relay composite lease.
 *
 * The backend and relay here are focused stand-ins: the tests prove THIS
 * module's ordering, dual-lane capability, stop latch, retained root-facts
 * wiring, and settlement algebra without a provider, model, real Codex binary,
 * or real TUI. One census test uses the repository's fake app-server over a real
 * loopback WebSocket so the production read-only probe path is exercised
 * end-to-end (initialize + thread/loaded/list, then its own socket close).
 *
 * What these tests do NOT prove: that a live Codex 0.169 TUI/relay pair works,
 * that the relay forwards unchanged bytes (its own suite covers that), or that
 * any observed start response is a root outside this fresh sequence.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import type {
  OwnedCodexBackendLaunchIdentity,
  OwnedCodexBackendLease,
  OwnedCodexBackendReady,
  OwnedCodexBackendSettlement,
  OwnedCodexBackendStatus,
  OwnedCodexTuiConnection,
} from "../src/session-host/native-codex-backend";
import type { OwnedCodexBackendFactory, OwnedCodexBackendLaunchRequest } from "../src/session-host/instances";
import type { NativeCodexOwnedLaunchPlan } from "../src/session-host/native-cli-launch";
import {
  createRelayedOwnedCodexBackendFactory,
  NativeCodexOwnedCompositeError,
  type RelayedOwnedCodexBackendLaunchRequest,
  type RelayedOwnedCodexBackendOptions,
  type RelayedOwnedCodexRestoreExpectation,
} from "../src/session-host/native-codex-owned-composite";
import type { NativeCodexTuiRootFactsSnapshot } from "../src/session-host/native-codex-tui-root-facts";
import type {
  NativeCodexRootEvidenceGap,
  NativeCodexRootToolEvidenceObservation,
} from "../src/session-host/native-codex-root-item-evidence";
import {
  NativeCodexTuiRelayError,
  type NativeCodexTuiRelayInput,
  type NativeCodexTuiRelayLease,
  type NativeCodexTuiRelayMetadataEvent,
  type NativeCodexTuiRelayReadiness,
  type NativeCodexTuiRelayRootEdgeNotice,
  type NativeCodexTuiRelaySettlement,
  type NativeCodexTuiRelayStatus,
} from "../src/session-host/native-codex-tui-relay";
import { FakeCodexAppServer, type FakeThread } from "./session-host-native-codex-rpc-fixture";

/* --------------------------------------------------------------- fixtures */

const IDENTITY: OwnedCodexBackendLaunchIdentity = Object.freeze({ leaseId: "composite-lease", generation: 7 });
const BACKEND_ENDPOINT = "ws://127.0.0.1:54321";
const BACKEND_BEARER = "backend-bearer-composite";
const AUTH_ENV_NAME = "PI_REVIEW_GATE_OWNED_CODEX_RPC_COMPOSITE";
const RELAY_ENDPOINT = "ws://127.0.0.1:61001";
const NOT_CREATED: OwnedCodexBackendSettlement = Object.freeze({ status: "settled", child: "not-created" });

const BACKEND_TUI: OwnedCodexTuiConnection = Object.freeze({
  endpoint: BACKEND_ENDPOINT,
  args: Object.freeze(["--remote", BACKEND_ENDPOINT, "--remote-auth-token-env", AUTH_ENV_NAME]),
  env: Object.freeze({ PATH: "/usr/bin", HOME: "/home/operator", [AUTH_ENV_NAME]: BACKEND_BEARER }),
});

const RELAY_TUI: OwnedCodexTuiConnection = Object.freeze({
  endpoint: RELAY_ENDPOINT,
  args: Object.freeze(["--remote", RELAY_ENDPOINT, "--remote-auth-token-env", AUTH_ENV_NAME]),
  env: Object.freeze({ PATH: "/usr/bin", HOME: "/home/operator", [AUTH_ENV_NAME]: BACKEND_BEARER }),
});

const RELAY_STATUS: NativeCodexTuiRelayStatus = Object.freeze({
  phase: "listening",
  listening: true,
  stopRequested: false,
  activeConnections: 0,
  connectionGenerations: 0,
  openSockets: 0,
  refusedUnauthenticated: 0,
  refusedBusy: 0,
  refusedMalformed: 0,
  metadataTapEnabled: true,
  metadataCallbackErrors: 0,
  forwardedBytesToBackend: 0,
  forwardedBytesToClient: 0,
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function until(condition: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function bounded<T>(promise: Promise<T>, message: string, ms = 2_000): Promise<T> {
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

async function expectPending(promise: Promise<unknown>, message: string, ms = 40): Promise<void> {
  const pending = Symbol("pending");
  const outcome = await Promise.race([
    promise.then(() => "settled" as const, () => "rejected" as const),
    new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), ms)),
  ]);
  assert.equal(outcome, pending, message);
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await bounded(promise, "expected rejection");
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
}

/* ----------------------------------------------------------- fake backend */

class FakeBackend {
  readonly readiness = deferred<OwnedCodexBackendReady>();
  readonly settlement = deferred<OwnedCodexBackendSettlement>();
  readonly ready: OwnedCodexBackendReady = Object.freeze({
    endpoint: BACKEND_ENDPOINT,
    readObserverBearer: (): string => BACKEND_BEARER,
    createTuiConnection: (): OwnedCodexTuiConnection => BACKEND_TUI,
  });
  stopCalls = 0;
  exitObserved = false;
  settled = false;
  forceEscalationAttempted = false;

  lease(): OwnedCodexBackendLease {
    return {
      identity: IDENTITY,
      readiness: this.readiness.promise,
      settlement: this.settlement.promise,
      status: (): OwnedCodexBackendStatus => this.status(),
      requestStop: (): void => {
        this.stopCalls += 1;
      },
    };
  }

  status(): OwnedCodexBackendStatus {
    return Object.freeze({
      identity: IDENTITY,
      phase: this.settled ? "settled" : this.exitObserved ? "exited" : "ready",
      ready: true,
      readinessFailure: undefined,
      stopRequested: this.stopCalls > 0,
      childWitnessed: true,
      spawnObserved: true,
      spawnFailureObserved: false,
      exitObserved: this.exitObserved,
      stdoutEnded: this.settled,
      stderrEnded: this.settled,
      settled: this.settled,
      terminationAttempted: false,
      terminationFailed: false,
      forceEscalationAttempted: this.forceEscalationAttempted,
      childErrorObserved: false,
      readerErrorObserved: false,
    });
  }

  resolveReady(ready: OwnedCodexBackendReady = this.ready): void {
    this.readiness.resolve(ready);
  }

  /** The exact child's genuine exit arrived while both readers may still drain. */
  exit(): void {
    this.exitObserved = true;
  }

  settle(settlement: OwnedCodexBackendSettlement = NOT_CREATED): void {
    this.settled = true;
    // An exited-settlement proof necessarily includes the child's exit fact;
    // a not-created settlement (spawn failure/abandonment) does not.
    if (settlement.status === "settled" && settlement.child === "exited") this.exitObserved = true;
    this.settlement.resolve(settlement);
  }
}

/* ------------------------------------------------------------- fake relay */

class FakeRelay implements NativeCodexTuiRelayLease {
  readonly input: NativeCodexTuiRelayInput;
  readonly readiness = deferred<NativeCodexTuiRelayReadiness>();
  readonly settlement = deferred<NativeCodexTuiRelaySettlement>();
  stopCalls = 0;
  detachCalls = 0;
  #readinessSettled = false;

  constructor(input: NativeCodexTuiRelayInput) {
    this.input = input;
  }

  get readinessPromise(): Promise<NativeCodexTuiRelayReadiness> {
    return this.readiness.promise;
  }

  get settlementPromise(): Promise<NativeCodexTuiRelaySettlement> {
    return this.settlement.promise;
  }

  status(): NativeCodexTuiRelayStatus {
    return RELAY_STATUS;
  }

  requestStop(): void {
    this.stopCalls += 1;
    // The real relay refuses a pending readiness when stopped; mirror that so
    // the composite's late-readiness handling is exercised honestly.
    if (!this.#readinessSettled) {
      this.#readinessSettled = true;
      this.readiness.reject(new NativeCodexTuiRelayError("stopped"));
    }
  }

  detachMetadataTap(): void {
    this.detachCalls += 1;
  }

  resolveReady(): void {
    if (this.#readinessSettled) return;
    this.#readinessSettled = true;
    this.readiness.resolve({
      endpoint: RELAY_ENDPOINT,
      port: 61_001,
      createTuiConnection: (): OwnedCodexTuiConnection => RELAY_TUI,
    });
  }

  rejectReady(error: unknown = new NativeCodexTuiRelayError("listen-failed")): void {
    if (this.#readinessSettled) return;
    this.#readinessSettled = true;
    this.readiness.reject(error);
  }

  resolveSettled(): void {
    this.settlement.resolve(Object.freeze({
      status: "settled",
      listenerClosed: true,
      socketsClosed: true,
      connectionGenerations: 0,
    }));
  }

  emit(event: NativeCodexTuiRelayMetadataEvent): void {
    this.input.onMetadata(event);
  }
}

/* --------------------------------------------------------------- harness */

interface ProbeCall {
  readonly backend: OwnedCodexBackendReady;
  readonly signal: AbortSignal;
  /** The restore expectation the composite handed the probe, if any. */
  readonly restore?: RelayedOwnedCodexRestoreExpectation;
}

interface Harness {
  readonly lease: OwnedCodexBackendLease;
  readonly backend: FakeBackend;
  readonly rawLease: OwnedCodexBackendLease;
  readonly relays: FakeRelay[];
  readonly abort: AbortController;
  readonly probeCalls: ProbeCall[];
}

interface HarnessOptions {
  readonly probe?: (backend: OwnedCodexBackendReady, signal: AbortSignal) => Promise<readonly string[]>;
  /** Close proof for the focused census seam; defaults to an already-closed probe. */
  readonly probeClosed?: () => Promise<void>;
  /** Use the module's real read-only RPC census instead of the focused seam. */
  readonly realProbe?: boolean;
  readonly startRelay?: (input: NativeCodexTuiRelayInput) => NativeCodexTuiRelayLease;
  readonly prepareNamedStartup?: RelayedOwnedCodexBackendOptions["prepareNamedStartup"];
  /** Owner-private request metadata. */
  readonly request?: RequestMetadata;
  /**
   * The focused seam's restore admission answer. Absent: the seam supplies NO
   * restore proof at all, which a restore must never assume.
   */
  readonly restoredThread?: (restore: RelayedOwnedCodexRestoreExpectation | undefined) => Promise<boolean>;
}

type RequestMetadata = Pick<RelayedOwnedCodexBackendLaunchRequest,
  "workspace" | "resumeConversationId" | "rootToolEvidence" | "namedStartupTitle">;

function launchRequest(signal: AbortSignal, extra: RequestMetadata = {}): RelayedOwnedCodexBackendLaunchRequest {
  return {
    identity: IDENTITY,
    plan: {} as NativeCodexOwnedLaunchPlan,
    signal,
    ...extra,
  };
}

function createHarness(options: HarnessOptions = {}): Harness {
  const backend = new FakeBackend();
  const abort = new AbortController();
  const relays: FakeRelay[] = [];
  const probeCalls: ProbeCall[] = [];
  const rawLease = backend.lease();
  let backendCalls = 0;

  const compositeOptions: RelayedOwnedCodexBackendOptions = {
    backend: ((request) => {
      backendCalls += 1;
      assert.deepEqual(request.identity, IDENTITY);
      return rawLease;
    }) as OwnedCodexBackendFactory,
    ...(options.prepareNamedStartup === undefined ? {} : { prepareNamedStartup: options.prepareNamedStartup }),
    ...(options.realProbe === true
      ? {}
      : {
          preAttachCensus: (
            ready: OwnedCodexBackendReady,
            signal: AbortSignal,
            restore?: RelayedOwnedCodexRestoreExpectation,
          ) => {
            probeCalls.push({ backend: ready, signal, ...(restore === undefined ? {} : { restore }) });
            const threadIds = options.probe === undefined
              ? Promise.resolve<readonly string[]>([])
              : Promise.resolve(options.probe(ready, signal));
            const closed = options.probeClosed === undefined ? Promise.resolve() : options.probeClosed();
            return {
              threadIds,
              closed,
              ...(options.restoredThread === undefined ? {} : { restoredThread: options.restoredThread(restore) }),
            };
          },
        }),
    startRelay: (input) => {
      if (options.startRelay !== undefined) return options.startRelay(input);
      const relay = new FakeRelay(input);
      relays.push(relay);
      return relay;
    },
  };
  const factory = createRelayedOwnedCodexBackendFactory(compositeOptions);
  const lease = factory(launchRequest(abort.signal, options.request));
  // The factory seam above is synchronous, so a successful harness always has
  // exactly one backend lease by this point.
  assert.equal(backendCalls, 1);
  return { lease, backend, rawLease, relays, abort, probeCalls };
}

const CONNECTION = "connection-one";

function initializeEvent(): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "genuine-tui-initialize",
    connectionId: CONNECTION,
    sequence: 1,
    clientName: "codex-tui",
    humanApprovalRequired: true,
  };
}

function startEvent(threadId: string): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "thread-candidate",
    connectionId: CONNECTION,
    sequence: 2,
    origin: "thread-start",
    requestIdKind: "native",
    threadId,
  };
}

function workEvent(threadId: string, turnId: string): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "turn-work-target",
    connectionId: CONNECTION,
    sequence: 3,
    requestIdKind: "native",
    threadId,
    turnId,
  };
}

function itemEvent(itemId: string, turnId: string): NativeCodexTuiRelayMetadataEvent {
  return {
    kind: "item-phase",
    connectionId: CONNECTION,
    sequence: 4,
    phase: "started",
    itemKind: "commandExecution",
    itemId,
    threadId: "thread-a",
    turnId,
    toolCategory: "command",
  };
}

/* ================================================================= tests */

test("factory retains the backend synchronously and delegates status verbatim", async () => {
  const harness = createHarness();
  // The lease itself is a synchronous object, not a promise, and its identity
  // is the manager-minted one.
  assert.equal(typeof (harness.lease as unknown as { then?: unknown }).then, "undefined");
  assert.deepEqual(harness.lease.identity, IDENTITY);
  assert.deepEqual(harness.lease.status(), harness.backend.status());
  assert.equal(harness.relays.length, 0);
  assert.equal(harness.probeCalls.length, 0);
  await expectPending(harness.lease.readiness, "readiness waits for the backend");

  harness.lease.requestStop();
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "stopped");
  harness.backend.settle();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("stop before readiness latches once and a late backend readiness creates nothing", async () => {
  const harness = createHarness();
  let outcome: unknown;
  void harness.lease.readiness.catch((error: unknown) => {
    outcome = error;
  });

  harness.lease.requestStop();
  await tick();
  assert.ok(outcome instanceof NativeCodexOwnedCompositeError);
  assert.equal(outcome.code, "stopped");
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(harness.relays.length, 0);
  assert.equal(harness.probeCalls.length, 0);

  harness.lease.requestStop();
  assert.equal(harness.backend.stopCalls, 1);

  // A late readiness answer must not create a relay or adopt a capability.
  harness.backend.resolveReady();
  await tick();
  assert.equal(harness.relays.length, 0);
  assert.equal(harness.probeCalls.length, 0);
  await expectPending(harness.lease.settlement, "settlement needs the backend proof");
  harness.backend.settle();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("readiness exposes the backend observer lane and the relay TUI lane", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");

  assert.equal(harness.probeCalls.length, 1);
  assert.equal(harness.probeCalls[0]?.backend, harness.backend.ready);
  assert.equal(harness.relays[0]?.input.backend, harness.backend.ready);
  await expectPending(harness.lease.readiness, "readiness waits for relay bind");

  harness.relays[0]!.resolveReady();
  const ready = await bounded(harness.lease.readiness, "composite readiness");
  assert.equal(ready.endpoint, BACKEND_ENDPOINT);
  assert.equal(ready.readObserverBearer(), BACKEND_BEARER);
  assert.deepEqual(ready.createTuiConnection(), RELAY_TUI);
  assert.notEqual(ready.createTuiConnection().endpoint, ready.endpoint);
  assert.ok(ready.tuiRootFacts);
  assert.deepEqual(ready.tuiRootFacts.current(), { phase: "empty" });

  harness.lease.requestStop();
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(harness.relays[0]?.stopCalls, 1);
  harness.backend.settle();
  harness.relays[0]!.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("root facts retain a pre-readiness private candidate and publish one current bound snapshot", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  relay.emit(workEvent("thread-a", "turn-1"));
  relay.emit(itemEvent("item-1", "turn-1"));
  // Facts were ingested before readiness and before any TUI connection material
  // existed. Nothing was published or queued to a sink.
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "composite readiness");
  const source = ready.tuiRootFacts;
  assert.ok(source);

  const current = source.current();
  assert.deepEqual(current, {
    phase: "bound",
    connectionId: CONNECTION,
    rootThreadId: "thread-a",
    rootTurnId: "turn-1",
    tool: { itemId: "item-1", category: "command", phase: "started", turnId: "turn-1" },
    asyncInput: "none",
  });

  const seen: NativeCodexTuiRootFactsSnapshot[] = [];
  const unsubscribe = source.watch((snapshot) => seen.push(snapshot));
  assert.equal(seen.length, 1);
  assert.equal(seen[0], current);
  assert.equal(relay.stopCalls, 0);
  assert.equal(relay.detachCalls, 0);

  // Consumer disposal removes only its own watch: native forwarding, the relay
  // metadata tap, the backend, and settlement remain untouched.
  unsubscribe();
  relay.emit(workEvent("thread-a", "turn-2"));
  assert.equal(seen.length, 1);
  assert.equal(source.current().rootTurnId, "turn-2");
  assert.equal(source.current().tool, undefined);
  assert.equal(relay.stopCalls, 0);
  assert.equal(relay.detachCalls, 0);
  assert.equal(harness.backend.stopCalls, 0);
  await expectPending(harness.lease.settlement, "native resources are still live");

  harness.lease.requestStop();
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(relay.stopCalls, 1);
  harness.backend.settle();
  relay.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("a real relay bind failure rejects with a closed composite error and stops both resources", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  relay.rejectReady();
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "relay-failed");
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(relay.stopCalls, 1);

  await expectPending(harness.lease.settlement, "relay close proof is still pending");
  harness.backend.settle();
  await expectPending(harness.lease.settlement, "backend proof alone cannot settle the relay");
  relay.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("a synchronous relay refusal rejects closed and never leaves the backend unstopped", async () => {
  const harness = createHarness({
    startRelay: () => {
      throw new NativeCodexTuiRelayError("backend-endpoint-invalid");
    },
  });
  harness.backend.resolveReady();
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "relay-failed");
  assert.equal(harness.backend.stopCalls, 1);
  await expectPending(harness.lease.settlement, "settlement waits for the backend proof");
  harness.backend.settle();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("backend readiness failure propagates its closed error and starts no relay", async () => {
  const harness = createHarness();
  const backendError = new Error("owned Codex backend readiness failed: banner-invalid");
  harness.backend.readiness.reject(backendError);
  const error = await rejectionOf(harness.lease.readiness);
  assert.equal(error, backendError);
  assert.equal(harness.relays.length, 0);
  assert.equal(harness.probeCalls.length, 0);
  assert.equal(harness.backend.stopCalls, 0);
  await expectPending(harness.lease.settlement, "settlement follows the backend");
  harness.backend.settle();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("a backend settlement requests the relay stop and settlement waits for real relay close", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  await bounded(harness.lease.readiness, "composite readiness");

  assert.equal(harness.backend.stopCalls, 0);
  assert.equal(relay.stopCalls, 0);
  const exited: OwnedCodexBackendSettlement = Object.freeze({
    status: "settled",
    child: "exited",
    code: 0,
    signal: null,
    stdout: "ended",
    stderr: "ended",
  });
  harness.backend.settle(exited);
  await until(() => relay.stopCalls === 1, "backend settlement requests relay stop");
  await expectPending(harness.lease.settlement, "relay sockets are still draining");
  relay.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), exited);
});

test("the backend's force escalation bit is forwarded verbatim and never shortens relay settlement", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  await bounded(harness.lease.readiness, "composite readiness");
  assert.equal(harness.lease.status().forceEscalationAttempted, false);

  harness.lease.requestStop();
  harness.backend.forceEscalationAttempted = true;
  assert.equal(harness.lease.status().forceEscalationAttempted, true, "forwarded from the backend's own status");
  assert.deepEqual(harness.lease.status(), harness.backend.status());
  // A force attempt is reporting only: settlement still needs the backend proof and real relay close.
  await expectPending(harness.lease.settlement, "no backend settlement yet");
  const exited: OwnedCodexBackendSettlement = Object.freeze({
    status: "settled",
    child: "exited",
    code: null,
    signal: "SIGKILL",
    stdout: "ended",
    stderr: "ended",
  });
  harness.backend.settle(exited);
  await expectPending(harness.lease.settlement, "relay sockets are still draining");
  relay.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), exited);
  assert.equal(harness.lease.status().forceEscalationAttempted, true, "sticky after settlement");
});

test("a backend settlement before relay readiness rejects readiness and adopts no late capability", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  harness.backend.settle();
  await until(() => relay.stopCalls === 1, "backend settlement requests relay stop");
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "backend-ended");
  relay.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("a confirmed backend exit before relay creation is never admitted", async () => {
  const probe = deferred<readonly string[]>();
  const harness = createHarness({ probe: () => probe.promise });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "census start");

  // The exact child exited, but both captured readers are still draining and
  // settlement is therefore still pending. No relay may ever be created.
  harness.backend.exit();
  probe.resolve([]);
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "backend-ended");
  assert.equal(harness.relays.length, 0);

  await expectPending(harness.lease.settlement, "exit without settlement is not proof");
  harness.backend.settle();
  await tick();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("a confirmed backend exit before relay readiness never fulfills the capability", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  // exitObserved=true while settlement is pending: the relay's readiness must
  // not be adopted into a usable TUI capability.
  harness.backend.exit();
  relay.resolveReady();
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "backend-ended");
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(relay.stopCalls, 1);

  harness.backend.settle();
  relay.resolveSettled();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("settlement waits for the probe's actual close proof even after both native proofs", async () => {
  const closed = deferred<void>();
  const harness = createHarness({ probeClosed: () => closed.promise });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  // Readiness does not wait for the probe socket's close: the genuine TUI can
  // proceed while the read-only probe drains.
  relay.resolveReady();
  await bounded(harness.lease.readiness, "composite readiness");

  harness.backend.settle();
  relay.resolveSettled();
  await expectPending(harness.lease.settlement, "the owned probe is still open");

  closed.resolve();
  await tick();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
  assert.equal(relay.stopCalls, 1);
});

test("stop during the pre-attach census aborts and closes the probe, creates no relay, and waits for it", async () => {
  const probe = deferred<readonly string[]>();
  const harness = createHarness({ probe: () => probe.promise });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "census start");
  const signal = harness.probeCalls[0]!.signal;
  assert.equal(harness.relays.length, 0);

  harness.lease.requestStop();
  assert.equal(signal.aborted, true);
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(harness.relays.length, 0);
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "stopped");

  harness.backend.settle();
  await expectPending(harness.lease.settlement, "the probe has not finished closing yet");
  probe.reject(new Error("probe aborted"));
  await tick();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
  assert.equal(harness.relays.length, 0);
});

test("a failed or non-empty census withdraws root facts but never prevents the genuine TUI", async () => {
  const cases: Array<{
    readonly label: string;
    readonly probe: () => Promise<readonly string[]>;
    readonly withdrawal: string;
  }> = [
    {
      label: "non-empty loaded census",
      probe: () => Promise.resolve(["loaded-thread"]),
      withdrawal: "backend-not-empty",
    },
    {
      label: "failed census",
      probe: () => Promise.reject(new Error("census rpc failed")),
      withdrawal: "backend-attestation-unavailable",
    },
  ];

  for (const { label, probe, withdrawal } of cases) {
    const harness = createHarness({ probe });
    harness.backend.resolveReady();
    await until(() => harness.relays.length === 1, `${label}: relay start`);
    const relay = harness.relays[0]!;
    relay.resolveReady();
    const ready = await bounded(harness.lease.readiness, `${label}: readiness`);
    assert.deepEqual(ready.createTuiConnection(), RELAY_TUI, label);
    assert.ok(ready.tuiRootFacts, label);
    assert.deepEqual(ready.tuiRootFacts.current(), {
      phase: "withdrawn",
      withdrawal,
    }, label);

    harness.lease.requestStop();
    assert.equal(harness.backend.stopCalls, 1, label);
    assert.equal(relay.stopCalls, 1, label);
    harness.backend.settle();
    relay.resolveSettled();
    await bounded(harness.lease.settlement, `${label}: settlement`);
  }
});

test("abort after readiness stops both owned resources and settlement still requires both proofs", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  await bounded(harness.lease.readiness, "composite readiness");

  harness.abort.abort();
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(relay.stopCalls, 1);
  harness.abort.abort();
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(relay.stopCalls, 1);

  await expectPending(harness.lease.settlement, "settlement needs both proofs");
  relay.resolveSettled();
  await expectPending(harness.lease.settlement, "backend proof is still missing");
  harness.backend.settle();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("the production census uses initialize plus thread/loaded/list and closes its own socket", async () => {
  const server = new FakeCodexAppServer({ threads: [], loadedIds: [], requireAuthorization: BACKEND_BEARER });
  const port = await server.listenLoopback();
  try {
    const ready: OwnedCodexBackendReady = Object.freeze({
      endpoint: `ws://127.0.0.1:${port}`,
      readObserverBearer: (): string => BACKEND_BEARER,
      createTuiConnection: (): OwnedCodexTuiConnection => BACKEND_TUI,
    });
    let relay: FakeRelay | undefined;
    const harness = createHarness({
      realProbe: true,
      startRelay: (input) => {
        relay = new FakeRelay(input);
        return relay;
      },
    });
    harness.backend.resolveReady(ready);
    await until(() => relay !== undefined, "relay start");
    const started = relay;
    assert.ok(started);
    await until(
      () => server.requests.some((request) => request.method === "thread/loaded/list"),
      "census request",
    );

    const methods = server.requests.map((request) => request.method);
    assert.deepEqual(methods, ["initialize", "thread/loaded/list"]);
    assert.equal(server.initializedSeen, true);
    assert.ok(server.initializeParams);
    assert.ok(server.handshakeInfo?.headers.authorization === `Bearer ${BACKEND_BEARER}`);
    assert.equal(server.requests.some((request) => request.method === "thread/start"), false);
    await until(() => server.connectionCount === 0, "probe socket close");

    started.resolveReady();
    const compositeReady = await bounded(harness.lease.readiness, "composite readiness");
    assert.deepEqual(compositeReady.tuiRootFacts?.current(), { phase: "empty" });

    harness.lease.requestStop();
    harness.backend.settle();
    started.resolveSettled();
    await bounded(harness.lease.settlement, "settlement");
  } finally {
    await server.stop();
  }
});

test("the production census withdraws a non-empty loaded set without blocking the TUI", async () => {
  const server = new FakeCodexAppServer({
    threads: [{ id: "loaded-thread", parentThreadId: null, status: { type: "idle" } }],
    loadedIds: ["loaded-thread"],
    requireAuthorization: BACKEND_BEARER,
  });
  const port = await server.listenLoopback();
  try {
    const ready: OwnedCodexBackendReady = Object.freeze({
      endpoint: `ws://127.0.0.1:${port}`,
      readObserverBearer: (): string => BACKEND_BEARER,
      createTuiConnection: (): OwnedCodexTuiConnection => BACKEND_TUI,
    });
    let relay: FakeRelay | undefined;
    const harness = createHarness({
      realProbe: true,
      startRelay: (input) => {
        relay = new FakeRelay(input);
        return relay;
      },
    });
    harness.backend.resolveReady(ready);
    await until(() => relay !== undefined, "relay start");
    const started = relay;
    assert.ok(started);
    await until(
      () => server.requests.some((request) => request.method === "thread/loaded/list"),
      "census request",
    );
    assert.deepEqual(server.requests.map((request) => request.method), ["initialize", "thread/loaded/list"]);

    started.resolveReady();
    const compositeReady = await bounded(harness.lease.readiness, "composite readiness");
    assert.deepEqual(compositeReady.createTuiConnection(), RELAY_TUI);
    assert.deepEqual(compositeReady.tuiRootFacts?.current(), {
      phase: "withdrawn",
      withdrawal: "backend-not-empty",
    });

    harness.lease.requestStop();
    harness.backend.settle();
    started.resolveSettled();
    await bounded(harness.lease.settlement, "settlement");
  } finally {
    await server.stop();
  }
});

/* ================================================== exact restore admission */

const RESTORED = "5b2f7c1e-9d3a-4e6b-8a1f-2c4d6e8f0a1b";
const WORKSPACE = "/owned/restore-workspace";
const RESTORE_REQUEST = Object.freeze({ resumeConversationId: RESTORED, workspace: WORKSPACE });

function resumeEvent(threadId: string): Extract<NativeCodexTuiRelayMetadataEvent, { kind: "thread-candidate" }> {
  return {
    kind: "thread-candidate",
    connectionId: CONNECTION,
    sequence: 2,
    origin: "thread-resume",
    requestIdKind: "native",
    threadId,
    requestedThreadId: threadId,
  };
}

async function expectRestoreRefused(harness: Harness, label: string): Promise<void> {
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError, label);
  assert.equal(error.code, "restore-unavailable", label);
  assert.equal(harness.relays.length, 0, `${label}: no relay, so no TUI endpoint, ever exists`);
  assert.equal(harness.backend.stopCalls, 1, `${label}: the retained backend is asked to stop once`);
  await expectPending(harness.lease.settlement, `${label}: settlement still needs the backend's own proof`);
  harness.backend.settle();
  assert.deepEqual(await bounded(harness.lease.settlement, `${label}: settlement`), NOT_CREATED, label);
  harness.lease.requestStop();
  assert.equal(harness.backend.stopCalls, 1, `${label}: stop stays idempotent`);
}

test("a fresh launch carrying only its workspace keeps the exact fresh probe and binder", async () => {
  const harness = createHarness({
    request: { workspace: WORKSPACE },
    prepareNamedStartup: () => assert.fail("unnamed launch must not precreate a thread"),
    restoredThread: () => Promise.resolve(false),
  });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  assert.equal(harness.probeCalls.length, 1);
  assert.equal(harness.probeCalls[0]!.restore, undefined, "no restore read for a fresh launch");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "readiness");
  assert.equal(Object.hasOwn(ready, "namedStartupConversationId"), false);
  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  assert.equal(ready.tuiRootFacts?.current().candidateThreadId, "thread-a", "the fresh-only binder");
  harness.lease.requestStop();
  harness.backend.settle();
  relay.resolveSettled();
  await bounded(harness.lease.settlement, "settlement");
});

test("a restore admits only after the exact B/workspace read and configures the binder with B", async () => {
  const admission = deferred<boolean>();
  const harness = createHarness({
    request: RESTORE_REQUEST,
    prepareNamedStartup: () => assert.fail("saved restore must not precreate a thread"),
    restoredThread: () => admission.promise,
  });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "probe start");
  assert.deepEqual(harness.probeCalls[0]!.restore, { conversationId: RESTORED, workspace: WORKSPACE });
  // The census already answered (empty), but no relay exists until B is admitted.
  await expectPending(harness.lease.readiness, "readiness waits for admission");
  assert.equal(harness.relays.length, 0, "no TUI endpoint before admission");

  admission.resolve(true);
  await until(() => harness.relays.length === 1, "relay start after admission");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "readiness");
  assert.deepEqual(ready.createTuiConnection(), RELAY_TUI);
  assert.equal(Object.hasOwn(ready, "namedStartupConversationId"), false);
  const facts = ready.tuiRootFacts;
  assert.ok(facts);
  // Admission bound nothing: only the genuine TUI's own resume of B names it.
  assert.deepEqual(facts.current(), { phase: "empty" });
  relay.emit(initializeEvent());
  assert.equal(facts.current().phase, "connected");
  relay.emit(resumeEvent(RESTORED));
  assert.deepEqual(facts.current(), {
    phase: "candidate",
    connectionId: CONNECTION,
    candidateThreadId: RESTORED,
    asyncInput: "none",
  });

  harness.lease.requestStop();
  harness.backend.settle();
  relay.resolveSettled();
  await bounded(harness.lease.settlement, "settlement");
});

test("a restore binder never adopts a fresh start in place of B", async () => {
  const harness = createHarness({ request: RESTORE_REQUEST, restoredThread: () => Promise.resolve(true) });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "readiness");
  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-fresh"));
  assert.equal(ready.tuiRootFacts?.current().phase, "withdrawn");
  assert.equal(ready.tuiRootFacts?.current().candidateThreadId, undefined);
  harness.lease.requestStop();
  harness.backend.settle();
  relay.resolveSettled();
  await bounded(harness.lease.settlement, "settlement");
});

test("a missing, refused, unreadable, or unproven restore is refused before any TUI", async () => {
  const cases: Array<{ readonly label: string; readonly options: HarnessOptions }> = [
    { label: "refused B (missing, wrong workspace, or child)", options: { request: RESTORE_REQUEST, restoredThread: () => Promise.resolve(false) } },
    { label: "failed admission read", options: { request: RESTORE_REQUEST, restoredThread: () => Promise.reject(new Error("read failed")) } },
    { label: "a probe that supplied no restore proof", options: { request: RESTORE_REQUEST } },
    { label: "a probe seam that threw", options: { request: RESTORE_REQUEST, restoredThread: () => { throw new Error("seam threw"); } } },
    { label: "a malformed B", options: { request: { resumeConversationId: "latest", workspace: WORKSPACE }, restoredThread: () => Promise.resolve(true) } },
    { label: "no workspace", options: { request: { resumeConversationId: RESTORED }, restoredThread: () => Promise.resolve(true) } },
  ];
  for (const { label, options } of cases) {
    const harness = createHarness(options);
    harness.backend.resolveReady();
    await expectRestoreRefused(harness, label);
  }
});

test("a non-empty census withdraws restore status facts but admission is decided by B alone", async () => {
  const harness = createHarness({
    request: RESTORE_REQUEST,
    probe: () => Promise.resolve(["some-loaded-thread"]),
    restoredThread: () => Promise.resolve(true),
  });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "readiness");
  assert.deepEqual(ready.tuiRootFacts?.current(), { phase: "withdrawn", withdrawal: "backend-not-empty" });
  harness.lease.requestStop();
  harness.backend.settle();
  relay.resolveSettled();
  await bounded(harness.lease.settlement, "settlement");
});

test("stop during the admission read aborts the probe, creates nothing, and waits for its close", async () => {
  const admission = deferred<boolean>();
  const closed = deferred<void>();
  const harness = createHarness({
    request: RESTORE_REQUEST,
    restoredThread: () => admission.promise,
    probeClosed: () => closed.promise,
  });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "probe start");
  harness.lease.requestStop();
  assert.equal(harness.probeCalls[0]!.signal.aborted, true);
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "stopped");
  harness.backend.settle();
  await expectPending(harness.lease.settlement, "the admission read has not finished");
  admission.resolve(true);
  await tick();
  assert.equal(harness.relays.length, 0, "a late admission starts nothing");
  await expectPending(harness.lease.settlement, "the probe socket has not closed");
  closed.resolve();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
});

test("a refused restore's settlement still waits for the probe's own late close proof", async () => {
  const closed = deferred<void>();
  const harness = createHarness({
    request: RESTORE_REQUEST,
    restoredThread: () => Promise.resolve(false),
    probeClosed: () => closed.promise,
  });
  harness.backend.resolveReady();
  const error = await rejectionOf(harness.lease.readiness);
  assert.equal((error as NativeCodexOwnedCompositeError).code, "restore-unavailable");
  harness.backend.settle();
  await expectPending(harness.lease.settlement, "the probe is still open");
  closed.resolve();
  assert.deepEqual(await bounded(harness.lease.settlement, "settlement"), NOT_CREATED);
  assert.equal(harness.relays.length, 0);
});

test("a confirmed backend exit during admission is never admitted", async () => {
  const admission = deferred<boolean>();
  const harness = createHarness({ request: RESTORE_REQUEST, restoredThread: () => admission.promise });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "probe start");
  harness.backend.exit();
  admission.resolve(true);
  const error = await rejectionOf(harness.lease.readiness);
  assert.equal((error as NativeCodexOwnedCompositeError).code, "backend-ended");
  assert.equal(harness.relays.length, 0);
  harness.backend.settle();
  await bounded(harness.lease.settlement, "settlement");
});

/* ------------------------------------- production restore admission probe */

async function productionRestore(
  threads: readonly FakeThread[],
  request: Pick<OwnedCodexBackendLaunchRequest, "workspace" | "resumeConversationId">,
  extra: { readonly unreadable?: readonly string[] } = {},
): Promise<{ readonly server: FakeCodexAppServer; readonly harness: Harness; readonly relay: () => FakeRelay | undefined }> {
  const server = new FakeCodexAppServer({
    threads,
    loadedIds: [],
    requireAuthorization: BACKEND_BEARER,
    ...(extra.unreadable === undefined ? {} : { unreadableThreadIds: extra.unreadable }),
  });
  const port = await server.listenLoopback();
  const ready: OwnedCodexBackendReady = Object.freeze({
    endpoint: `ws://127.0.0.1:${port}`,
    readObserverBearer: (): string => BACKEND_BEARER,
    createTuiConnection: (): OwnedCodexTuiConnection => BACKEND_TUI,
  });
  let relay: FakeRelay | undefined;
  const harness = createHarness({
    realProbe: true,
    request,
    startRelay: (input) => {
      relay = new FakeRelay(input);
      return relay;
    },
  });
  harness.backend.resolveReady(ready);
  return { server, harness, relay: () => relay };
}

test("the production probe admits a cold saved B after the census on the same read-only connection", async () => {
  const { server, harness, relay } = await productionRestore(
    [{ id: RESTORED, parentThreadId: null, status: { type: "idle" }, cwd: WORKSPACE }],
    RESTORE_REQUEST,
  );
  try {
    await until(() => relay() !== undefined, "relay start after admission");
    assert.deepEqual(server.requests.map((request) => request.method), ["initialize", "thread/loaded/list", "thread/read"],
      "census first, then exactly B; no resume, start, turn, or reply");
    assert.deepEqual(server.requests[2]!.params, { threadId: RESTORED, includeTurns: false });
    assert.equal(server.upgradeCount, 1, "one probe connection, no extra observer socket");
    await until(() => server.connectionCount === 0, "probe socket close");
    const started = relay()!;
    started.resolveReady();
    const ready = await bounded(harness.lease.readiness, "readiness");
    assert.deepEqual(ready.tuiRootFacts?.current(), { phase: "empty" }, "admission attested the empty census only");
    harness.lease.requestStop();
    harness.backend.settle();
    started.resolveSettled();
    await bounded(harness.lease.settlement, "settlement");
  } finally {
    await server.stop();
  }
});

test("the production probe refuses a missing, foreign-workspace, child, or unreadable B before any TUI", async () => {
  const cases: Array<{
    readonly label: string;
    readonly threads: readonly FakeThread[];
    readonly unreadable?: readonly string[];
  }> = [
    { label: "missing B", threads: [] },
    { label: "B in another workspace", threads: [{ id: RESTORED, parentThreadId: null, status: { type: "idle" }, cwd: "/owned/another-workspace" }] },
    { label: "B is a child thread", threads: [
      { id: "parent-thread", parentThreadId: null, status: { type: "idle" }, cwd: WORKSPACE },
      { id: RESTORED, parentThreadId: "parent-thread", status: { type: "idle" }, cwd: WORKSPACE },
    ] },
    { label: "unreadable B metadata", threads: [{ id: RESTORED, parentThreadId: null, status: { type: "idle" }, cwd: WORKSPACE }], unreadable: [RESTORED] },
  ];
  for (const { label, threads, unreadable } of cases) {
    const { server, harness, relay } = await productionRestore(threads, RESTORE_REQUEST, unreadable === undefined ? {} : { unreadable });
    try {
      const error = await rejectionOf(harness.lease.readiness);
      assert.equal((error as NativeCodexOwnedCompositeError).code, "restore-unavailable", label);
      assert.equal(relay(), undefined, `${label}: no relay`);
      assert.equal(harness.backend.stopCalls, 1, label);
      assert.deepEqual(server.requests.map((request) => request.method), ["initialize", "thread/loaded/list", "thread/read"], label);
      await until(() => server.connectionCount === 0, `${label}: probe socket close`);
      harness.backend.settle();
      await bounded(harness.lease.settlement, `${label}: settlement`);
    } finally {
      await server.stop();
    }
  }
});

/* =================================================== fresh named startup */

const NAMED = "019a0000-0000-7000-8000-000000000903";
const NAMED_WORKSPACE = path.resolve("named-start-composite-fixture");
const NAMED_TITLE = '  Private title "A" 🚀\u2003';
const NAMED_REQUEST = { namedStartupTitle: NAMED_TITLE, workspace: NAMED_WORKSPACE };
const NAMED_READY = { kind: "ready", conversationId: NAMED, workspace: NAMED_WORKSPACE } as const;

async function expectNamedRefusal(harness: Harness): Promise<void> {
  const error = await rejectionOf(harness.lease.readiness);
  assert.ok(error instanceof NativeCodexOwnedCompositeError);
  assert.equal(error.code, "named-startup-unavailable");
  assert.equal(error.message, "native Codex owned composite readiness failed: named-startup-unavailable");
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(harness.relays.length, 0);
}

test("named startup waits for the empty census and exact raw preparation close before relay or readiness", async () => {
  const census = deferred<readonly string[]>();
  const censusClosed = deferred<void>();
  const closed = deferred<void>();
  const harness = createHarness({
    request: NAMED_REQUEST,
    probe: () => census.promise,
    probeClosed: () => censusClosed.promise,
    prepareNamedStartup: (options) => {
      entered.resolve(options);
      return { outcome: Promise.resolve(NAMED_READY), socketClosed: closed.promise };
    },
  });
  const entered = deferred<Parameters<NonNullable<RelayedOwnedCodexBackendOptions["prepareNamedStartup"]>>[0]>();
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "named census start");
  assert.deepEqual(harness.probeCalls[0]!.restore, undefined);
  assert.equal(harness.probeCalls[0]!.backend, harness.backend.ready);
  await expectPending(entered.promise, "no preparation before the empty census result");
  census.resolve([]);
  const options = await bounded(entered.promise, "named preparation");
  assert.equal(options.lease, harness.rawLease);
  assert.equal(await options.lease.readiness, harness.backend.ready);
  assert.equal(options.isCurrent(), true);
  assert.equal(options.title, NAMED_TITLE);
  assert.equal(options.workspace, NAMED_WORKSPACE);
  await expectPending(harness.lease.readiness, "readback alone is not socket closure");
  assert.equal(harness.relays.length, 0);

  closed.resolve();
  await until(() => harness.relays.length === 1, "relay start only after preparation socket closure");
  const relay = harness.relays[0]!;
  assert.equal(options.isCurrent(), false, "preparation cannot send once the relay has been acquired");
  await expectPending(harness.lease.readiness, "named readiness also waits for relay bind");
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "named ready");
  assert.equal(ready.namedStartupConversationId, NAMED);
  assert.equal(Object.isFrozen(ready), true);
  assert.equal(Object.hasOwn({ ...ready }, "namedStartupConversationId"), false);
  assert.equal(JSON.stringify(ready).includes(NAMED), false);
  assert.equal(ready.endpoint, BACKEND_ENDPOINT);
  assert.deepEqual(ready.createTuiConnection(), RELAY_TUI);

  const facts = ready.tuiRootFacts!;
  assert.deepEqual(facts.current(), { phase: "empty" }, "precreation is not a binding");
  relay.emit(initializeEvent());
  relay.emit({ ...resumeEvent(NAMED), requestIdKind: "native-helper" });
  assert.deepEqual(facts.current(), { phase: "connected", connectionId: CONNECTION });
  relay.emit({ ...resumeEvent(NAMED), sequence: 3 });
  assert.equal(facts.current().candidateThreadId, NAMED);
  relay.emit({ ...workEvent(NAMED, "named-turn"), sequence: 4 });
  assert.equal(facts.current().rootThreadId, NAMED);
  assert.equal(facts.current().rootTurnId, "named-turn");

  harness.lease.requestStop();
  harness.backend.settle();
  relay.resolveSettled();
  await expectPending(harness.lease.settlement, "the read-only census socket still owns a close obligation");
  censusClosed.resolve();
  assert.deepEqual(await bounded(harness.lease.settlement, "named settlement"), NOT_CREATED);
});

test("named startup facts refuse fresh, foreign, uncorrelated, and child candidates", async () => {
  for (const event of [
    startEvent(NAMED), resumeEvent(RESTORED),
    { ...resumeEvent(NAMED), requestedThreadId: RESTORED },
    { ...resumeEvent(NAMED), requestedThreadId: undefined },
    { ...resumeEvent(NAMED), parentThreadId: RESTORED },
    { ...resumeEvent(NAMED), ephemeral: true },
  ] as const) {
    const harness = createHarness({
      request: NAMED_REQUEST,
      prepareNamedStartup: () => ({ outcome: Promise.resolve(NAMED_READY), socketClosed: Promise.resolve() }),
    });
    harness.backend.resolveReady();
    await until(() => harness.relays.length === 1, "named relay");
    const relay = harness.relays[0]!;
    relay.resolveReady();
    const facts = (await bounded(harness.lease.readiness, "named readiness")).tuiRootFacts!;
    relay.emit(initializeEvent());
    relay.emit(event);
    relay.emit(workEvent(NAMED, "unproved-turn"));
    assert.equal(facts.current().phase, "withdrawn");
    assert.equal(facts.current().candidateThreadId, undefined);
    assert.equal(facts.current().rootThreadId, undefined);
    harness.lease.requestStop();
    harness.backend.settle();
    relay.resolveSettled();
    await bounded(harness.lease.settlement, "named settlement");
  }
});

test("invalid or combined named requests and unproved emptiness never attempt named preparation", async () => {
  const invalid: readonly RequestMetadata[] = [
    { namedStartupTitle: NAMED_TITLE },
    { ...NAMED_REQUEST, namedStartupTitle: "" },
    { ...NAMED_REQUEST, namedStartupTitle: "a\nb" },
    { ...NAMED_REQUEST, namedStartupTitle: "🚀".repeat(257) },
    { ...NAMED_REQUEST, namedStartupTitle: "\uD800" },
    { ...NAMED_REQUEST, workspace: "relative" },
    { ...NAMED_REQUEST, resumeConversationId: RESTORED },
  ];
  let preparationCalls = 0;
  for (const options of [
    ...invalid.map((request) => ({ request })),
    { request: NAMED_REQUEST, probe: () => Promise.resolve([RESTORED]) },
    { request: NAMED_REQUEST, probe: () => Promise.reject(new Error("failed census")) },
  ]) {
    const harness = createHarness({
      ...options,
      prepareNamedStartup: () => { preparationCalls += 1; throw new Error("unexpected preparation"); },
    });
    harness.backend.resolveReady();
    await expectNamedRefusal(harness);
    assert.equal(harness.probeCalls.some((call) => call.restore !== undefined), false);
    harness.backend.settle();
    await bounded(harness.lease.settlement, "named settlement");
  }
  assert.equal(preparationCalls, 0);
});

test("named preparation rejects wrong scope, thrown seams, and unproved close without fallback", async () => {
  const cases: readonly NonNullable<RelayedOwnedCodexBackendOptions["prepareNamedStartup"]>[] = [
    () => { throw new Error(NAMED_TITLE); },
    () => ({ outcome: Promise.reject(new Error(NAMED_TITLE)), socketClosed: Promise.resolve() }),
    () => ({ get outcome(): never { throw new Error(NAMED_TITLE); }, socketClosed: Promise.resolve() }),
    () => ({ outcome: Promise.resolve({ ...NAMED_READY, workspace: NAMED_WORKSPACE + "-other" }), socketClosed: Promise.resolve() }),
    () => ({ outcome: Promise.resolve({ ...NAMED_READY, conversationId: "not-a-uuid" }), socketClosed: Promise.resolve() }),
    () => ({ outcome: Promise.resolve(NAMED_READY), socketClosed: Promise.reject(new Error("no close proof")) }),
  ];
  for (const [index, prepare] of cases.entries()) {
    let calls = 0;
    const harness = createHarness({ request: NAMED_REQUEST, prepareNamedStartup: (options) => { calls += 1; return prepare(options); } });
    harness.backend.resolveReady();
    await expectNamedRefusal(harness);
    assert.equal(calls, 1);
    harness.backend.settle();
    if (index === cases.length - 1) {
      await expectPending(harness.lease.settlement, "a rejected close proof is not closure");
    } else {
      await bounded(harness.lease.settlement, "named settlement");
    }
  }
});

test("named startup refuses raw readiness substitution between census and preparation", async () => {
  const census = deferred<readonly string[]>();
  let calls = 0;
  const harness = createHarness({
    request: NAMED_REQUEST,
    probe: () => census.promise,
    prepareNamedStartup: () => { calls += 1; throw new Error("unexpected preparation"); },
  });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "named census");
  Object.defineProperty(harness.rawLease, "readiness", { value: Promise.resolve(harness.backend.ready) });
  census.resolve([]);
  await expectNamedRefusal(harness);
  assert.equal(calls, 0);
  harness.backend.settle();
  await bounded(harness.lease.settlement, "substituted named readiness settlement");
});

test("stop during the named census prevents preparation even with a late empty page", async () => {
  const census = deferred<readonly string[]>();
  let calls = 0;
  const harness = createHarness({
    request: NAMED_REQUEST,
    probe: () => census.promise,
    prepareNamedStartup: () => { calls += 1; throw new Error("unexpected preparation"); },
  });
  harness.backend.resolveReady();
  await until(() => harness.probeCalls.length === 1, "census start");
  harness.lease.requestStop();
  assert.equal(harness.probeCalls[0]!.signal.aborted, true);
  assert.equal((await rejectionOf(harness.lease.readiness) as NativeCodexOwnedCompositeError).code, "stopped");
  harness.backend.settle();
  census.resolve([]);
  await bounded(harness.lease.settlement, "stopped named census settlement");
  assert.equal(calls, 0);
  assert.equal(harness.relays.length, 0);
});

test("named retirement fences late success and retains socket ownership on abort and backend end", async () => {
  for (const end of ["abort-in-seam", "backend-settled", "backend-exited"] as const) {
    const outcome = deferred<typeof NAMED_READY>();
    const closed = deferred<void>();
    const entered = deferred<{ readonly isCurrent: () => boolean; readonly signal: AbortSignal }>();
    const harness = createHarness({
      request: NAMED_REQUEST,
      prepareNamedStartup: (options) => {
        assert.equal(options.isCurrent(), true);
        entered.resolve(options);
        if (end === "abort-in-seam") harness.abort.abort();
        return { outcome: outcome.promise, socketClosed: closed.promise };
      },
    });
    harness.backend.resolveReady();
    const scope = await bounded(entered.promise, "preparation entered");
    if (end === "backend-settled") {
      harness.backend.settle();
      await tick();
    }
    if (end === "backend-exited") {
      harness.backend.exit();
      // A late positive result/close is not authority once the exact child
      // has exited, even if the captured readers have yet to end.
      outcome.resolve(NAMED_READY);
      closed.resolve();
    }
    assert.equal(scope.isCurrent(), false);
    const error = await rejectionOf(harness.lease.readiness);
    assert.ok(error instanceof NativeCodexOwnedCompositeError);
    assert.equal(error.code, end === "abort-in-seam" ? "stopped" : "backend-ended");
    assert.equal(scope.signal.aborted, true);
    if (end === "abort-in-seam") {
      harness.lease.requestStop();
      assert.equal(harness.backend.stopCalls, 1);
      harness.backend.settle();
    }
    await expectPending(harness.lease.settlement, "needs both backend and preparation close proofs");
    if (end === "backend-exited") harness.backend.settle();
    outcome.resolve(NAMED_READY);
    closed.resolve();
    await bounded(harness.lease.settlement, "retired named settlement");
    assert.equal(harness.relays.length, 0, "late success never starts a relay");
  }
});

test("named startup retains a relay returned by a reentrant stop and waits for its actual settlement", async () => {
  const relayStarted = deferred<FakeRelay>();
  const harness = createHarness({
    request: NAMED_REQUEST,
    prepareNamedStartup: () => ({ outcome: Promise.resolve(NAMED_READY), socketClosed: Promise.resolve() }),
    startRelay: (input) => {
      harness.lease.requestStop();
      const relay = new FakeRelay(input);
      relayStarted.resolve(relay);
      return relay;
    },
  });
  harness.backend.resolveReady();
  const relay = await bounded(relayStarted.promise, "reentrant stop relay");
  assert.equal((await rejectionOf(harness.lease.readiness) as NativeCodexOwnedCompositeError).code, "stopped");
  assert.equal(harness.backend.stopCalls, 1);
  assert.equal(relay.stopCalls, 1);
  harness.backend.settle();
  await expectPending(harness.lease.settlement, "retired relay has not closed yet");
  relay.resolveSettled();
  await bounded(harness.lease.settlement, "retired relay settlement");
});

test("named startup times out a missing closure without substituting for settlement proof", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closed = deferred<void>();
  const deadline = deferred<number>();
  const harness = createHarness({
    request: NAMED_REQUEST,
    prepareNamedStartup: ({ timeoutMs }) => {
      deadline.resolve(timeoutMs!);
      return { outcome: Promise.resolve(NAMED_READY), socketClosed: closed.promise };
    },
  });
  harness.backend.resolveReady();
  t.mock.timers.tick(await deadline.promise);
  t.mock.timers.reset();
  await expectNamedRefusal(harness);
  harness.backend.settle();
  await expectPending(harness.lease.settlement, "timeout cannot prove actual close");
  closed.resolve();
  await bounded(harness.lease.settlement, "timed out named settlement");
  assert.equal(harness.relays.length, 0);
});

test("production composition uses a separate native preparation after census and never issues a turn", async () => {
  for (const result of ["ready", "unsupported", "mismatched-readback"] as const) {
    const server = new FakeCodexAppServer({ threads: [], loadedIds: [], requireAuthorization: BACKEND_BEARER });
    const port = await server.listenLoopback();
    const root = {
      id: NAMED, sessionId: RESTORED, cwd: NAMED_WORKSPACE, source: "vscode", parentThreadId: null,
      ephemeral: false, historyMode: "paginated", status: { type: "idle" }, preview: "", turns: [], name: null,
    };
    let nativeName: string | undefined;
    server.onRequest = (method, params) => {
      if (method === "thread/start" && result !== "unsupported") {
        return { raw: { thread: root, cwd: NAMED_WORKSPACE } };
      }
      if (method === "thread/name/set") {
        assert.deepEqual(params, { threadId: NAMED, name: NAMED_TITLE });
        nativeName = NAMED_TITLE.trim();
        return { raw: {} };
      }
      if (method === "thread/read") {
        assert.deepEqual(params, { threadId: NAMED, includeTurns: false });
        return { raw: { thread: { ...root, name: result === "ready" ? nativeName : "not the confirmed title" } } };
      }
      return undefined;
    };
    const harness = createHarness({ request: NAMED_REQUEST, realProbe: true });
    try {
      harness.backend.resolveReady({ ...harness.backend.ready, endpoint: `ws://127.0.0.1:${port}` });
      if (result === "ready") {
        await until(() => harness.relays.length === 1, "production named relay");
        harness.relays[0]!.resolveReady();
        const ready = await bounded(harness.lease.readiness, "production named readiness");
        assert.equal(ready.namedStartupConversationId, NAMED);
        assert.equal(ready.tuiRootFacts?.current().phase, "empty");
      } else {
        await expectNamedRefusal(harness);
      }
      assert.equal(server.upgradeCount, 2, "one census and one preparation, no retry");
      assert.deepEqual(server.requests.map(({ method }) => method), [
        "initialize", "thread/loaded/list", "initialize", "thread/start",
        ...(result === "unsupported" ? [] : ["thread/name/set", "thread/read"]),
      ]);
      assert.deepEqual(server.requests[3]?.params, { cwd: NAMED_WORKSPACE, historyMode: "paginated", ephemeral: false });
      await until(() => server.connectionCount === 0, "both production sockets closed");
    } finally {
      harness.lease.requestStop();
      harness.backend.settle();
      harness.relays[0]?.resolveSettled();
      await server.stop();
      await bounded(harness.lease.settlement, "production named settlement");
    }
  }
});

/* ===================================== private root tool evidence (#772 phase 1) */

function rootEdgeItem(
  threadId: string,
  turnId: string,
  itemId: string,
  phase: "started" | "completed" = "started",
): NativeCodexTuiRelayRootEdgeNotice {
  const envelope = Object.freeze({
    phase,
    itemType: "commandExecution" as const,
    itemId,
    threadId,
    turnId,
    sourceScope: "agent" as const,
  });
  return {
    kind: "item",
    item: {
      envelope,
      readPayload: () => Object.freeze({
        itemType: "commandExecution" as const,
        truncated: false,
        // The pinned schema names `command` on BOTH phases, so a completion
        // supplies it too; a null there is now a shape gap, not "no command".
        command: "echo hi",
        status: phase === "started" ? "inProgress" : "completed",
        exitCode: phase === "started" ? null : 0,
        output: phase === "started" ? null : "hi",
      }),
      readIdentity: () => ({ toolName: "commandExecution", outcome: "success" as const }),
    },
  };
}

test("an invalid private evidence sink is rejected before the wrapped backend factory is called", () => {
  const backend = new FakeBackend();
  let backendCalls = 0;
  const factory = createRelayedOwnedCodexBackendFactory({
    backend: () => {
      backendCalls += 1;
      return backend.lease();
    },
  });
  const request = launchRequest(new AbortController().signal, {
    rootToolEvidence: {} as NonNullable<OwnedCodexBackendLaunchRequest["rootToolEvidence"]>,
  });

  assert.throws(() => factory(request), {
    name: "TypeError",
    message: "native Codex root evidence sink must note observations",
  });
  assert.equal(backendCalls, 0, "an invalid sink cannot start an unowned backend");
});

test("a launch that carries the owner-private review sink receives only its own root turn's observations", async () => {
  const steers: string[][] = [];
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const gaps: NativeCodexRootEvidenceGap[] = [];
  const harness = createHarness({
    request: {
      rootToolEvidence: {
        noteAcceptedUserSteer: (thread: string, turn: string) => { steers.push([thread, turn]); },
        noteToolObservation: (observation: NativeCodexRootToolEvidenceObservation): void => {
          observations.push(observation);
        },
        noteEvidenceGap: (gap: NativeCodexRootEvidenceGap): void => {
          gaps.push(gap);
        },
      },
    },
  });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  assert.equal(typeof relay.input.onRootItemEdge, "function", "the composite attaches the private edge");

  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  relay.emit(workEvent("thread-a", "turn-1"));

  relay.emit({ kind: "turn-started", connectionId: CONNECTION, sequence: 4, threadId: "thread-a", turnId: "turn-1" });

  // A helper or child thread's item is never this row's root, even with the
  // private edge attached and even though the relay already bounded it.
  relay.input.onRootItemEdge!(rootEdgeItem("thread-helper", "turn-1", "cmd-helper"));
  assert.equal(observations.length, 0, "a foreign thread is never this row's root evidence");

  // The capture must personally witness the request that bound this turn, just
  // as it does over a real relay. Without this proof nothing is admitted at all.
  relay.input.onRootItemEdge!({ kind: "turn-start-open", token: 1, threadId: "thread-a" });
  relay.input.onRootItemEdge!({ kind: "turn-start-resolution", token: 1, turnId: "turn-1" });

  relay.input.onRootItemEdge!(rootEdgeItem("thread-a", "turn-1", "cmd-1"));
  relay.input.onAcceptedUserSteer!("thread-helper", "turn-1");
  relay.input.onAcceptedUserSteer!("thread-a", "other");
  relay.input.onAcceptedUserSteer!("thread-a", "turn-1");
  assert.deepEqual(steers, [["thread-a", "turn-1"]]);
  // SUCCESS IS REQUIRED, not inferred from an empty lane. With no `project` seam
  // injected this path runs the REAL shared `projectObservedToolEvidence`, so a
  // green assertion here is only satisfiable when the projector actually exists
  // and actually produced an event for the proven scope.
  assert.equal(observations.length, 1, "the proven root turn delivers its observation");
  const published = observations[0]!;
  assert.notEqual(published.call, undefined, "the call side is a real projected event, not a placeholder");
  assert.equal(
    typeof published.call?.summary === "string" && published.call.summary.length > 0,
    true,
    "the shared projector produced usable summary text",
  );
  // And the success path is clean. Gaps are attributed to the SCOPE the loss
  // happened in (the production contract), so the only gap so far is the
  // deliberate foreign-thread refusal above — nothing about the admitted work.
  assert.deepEqual(
    gaps.map((gap) => gap.reason),
    ["not-root-thread"],
    "the only reported loss is the foreign thread refused above, nothing about the admitted item",
  );
  assert.equal(
    gaps.some((gap) => gap.reason === "authority-unproven" || gap.reason === "projector-error"),
    false,
    "the item was admitted on proved scope and projected cleanly",
  );
  assert.deepEqual(
    {
      sessionId: published.sessionId,
      turnId: published.turnId,
      toolId: published.toolId,
      readOnly: (published as { readOnly?: unknown }).readOnly,
    },
    { sessionId: "thread-a", turnId: "turn-1", toolId: "cmd-1", readOnly: undefined },
    "the observation carries exactly the binder's proven scope and the provider's item id, and no read-only classification",
  );

  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "composite readiness");

  // The sink stays private: nothing about it, and nothing it received, appears
  // on the ready value, the root-facts snapshot, or the relay status the row
  // can see. The sink it was handed is the only way out.
  const snapshot = ready.tuiRootFacts!.current();
  const visibleSurfaces = JSON.stringify({ ready, snapshot, status: relay.status(), backend: harness.lease.status() });
  for (const marker of ["noteToolObservation", "rootToolEvidence", "cmd-1", "cmd-helper", "echo hi"]) {
    assert.ok(!visibleSurfaces.includes(marker), `${marker} never reaches a visible surface`);
  }
  assert.equal(snapshot.rootThreadId, "thread-a", "the shared binder's own surface is unchanged in shape");
  assert.deepEqual(
    Object.keys(snapshot).sort(),
    ["asyncInput", "connectionId", "phase", "rootThreadId", "rootTurnId"],
    "the capture added no field to the shared root-facts surface",
  );
});

test("a wrong-turn item is refused and told as its own gap, separately from the success path", async () => {
  // Deliberately its own lane: a success test must not be propped up by the same
  // assertion that is supposed to catch a wrong turn. Here NOTHING succeeds.
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const gaps: NativeCodexRootEvidenceGap[] = [];
  const harness = createHarness({
    request: {
      rootToolEvidence: {
        noteToolObservation: (observation: NativeCodexRootToolEvidenceObservation): void => {
          observations.push(observation);
        },
        noteEvidenceGap: (gap: NativeCodexRootEvidenceGap): void => {
          gaps.push(gap);
        },
      },
    },
  });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;
  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  // Production order: the capture personally witnesses the request opening, the
  // binder names the work target, then the capture sees the reply resolve. Only
  // then is `turn-1` an AUTHENTICATED turn — so the refusal below is a real
  // comparison against a proven turn, not the absence of any proof at all.
  relay.input.onRootItemEdge!({ kind: "turn-start-open", token: 1, threadId: "thread-a" });
  relay.emit(workEvent("thread-a", "turn-1"));
  relay.input.onRootItemEdge!({ kind: "turn-start-resolution", token: 1, turnId: "turn-1" });

  // A turn the binder never confirmed, with no outstanding request behind it.
  relay.input.onRootItemEdge!(rootEdgeItem("thread-a", "turn-2", "cmd-future"));
  assert.equal(observations.length, 0, "the wrong turn publishes nothing");
  const wrongTurnGap = gaps.find((gap) => gap.reason === "authority-unproven");
  assert.notEqual(wrongTurnGap, undefined, "the refusal is told as its own gap");
  assert.deepEqual(wrongTurnGap, { reason: "authority-unproven", count: 1 },
    "neither the unbound turn nor the binder's different current turn can own this loss");

  // A positively foreign thread is refused too, and stays attributed to nothing
  // this row owns.
  relay.input.onRootItemEdge!(rootEdgeItem("thread-helper", "turn-1", "cmd-helper"));
  assert.equal(observations.length, 0, "a foreign thread publishes nothing");
  assert.ok(
    gaps.some((gap) => gap.reason === "not-root-thread"),
    "the foreign thread is told as its own distinct reason",
  );

  relay.resolveReady();
  harness.lease.requestStop();
  harness.backend.settle();
  relay.resolveSettled();
  await bounded(harness.lease.settlement, "settlement");
});

test("an ordinary launch attaches no private edge at all, and the metadata tap still projects", async () => {
  const harness = createHarness();
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  assert.equal(relay.input.onRootItemEdge, undefined, "no second path is built for a launch that asked for none");

  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  relay.emit(workEvent("thread-a", "turn-1"));
  relay.emit(itemEvent("item-1", "turn-1"));
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "composite readiness");
  assert.deepEqual(
    { phase: ready.tuiRootFacts!.current().phase, tool: ready.tuiRootFacts!.current().tool },
    {
      phase: "bound",
      tool: { itemId: "item-1", category: "command", phase: "started", turnId: "turn-1" },
    },
    "the existing metadata projection is exactly as it was",
  );
});

test("a review sink that throws cannot disturb the owned backend it was told about", async () => {
  // Recorded BEFORE the throw, so the assertion below proves the callback was
  // genuinely made for the authenticated scope — a contained throw around a call
  // that never happened would prove nothing.
  const attempted: string[][] = [];
  const harness = createHarness({
    request: {
      rootToolEvidence: {
        noteToolObservation: (observation: NativeCodexRootToolEvidenceObservation): void => {
          attempted.push([observation.sessionId, observation.turnId, observation.toolId]);
          throw new Error("consumer exploded");
        },
      },
    },
  });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  // Production order, so the item is admitted on PROVED scope and the sink is
  // actually reached — and the throw is contained around a real delivery.
  relay.input.onRootItemEdge!({ kind: "turn-start-open", token: 1, threadId: "thread-a" });
  relay.emit(workEvent("thread-a", "turn-1"));
  relay.input.onRootItemEdge!({ kind: "turn-start-resolution", token: 1, turnId: "turn-1" });
  relay.input.onRootItemEdge!(rootEdgeItem("thread-a", "turn-1", "cmd-1"));

  assert.deepEqual(
    attempted,
    [["thread-a", "turn-1", "cmd-1"]],
    "the sink really WAS called back, once, for the authenticated session, turn, and item",
  );

  // The throw is contained: the relay's tap call returned normally, and the
  // owned backend and relay are still live and unstopped.
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "composite readiness");
  assert.equal(ready.tuiRootFacts!.current().rootTurnId, "turn-1");
  assert.equal(harness.backend.stopCalls, 0);
  assert.equal(relay.stopCalls, 0);
  assert.equal(relay.detachCalls, 0);
});

test("the production lane is told, payload-free, when capture loss makes an empty turn indistinguishable", async () => {
  const gaps: NativeCodexRootEvidenceGap[] = [];
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const harness = createHarness({
    request: {
      rootToolEvidence: {
        noteToolObservation: (observation: NativeCodexRootToolEvidenceObservation): void => {
          observations.push(observation);
        },
        noteEvidenceGap: (gap: NativeCodexRootEvidenceGap): void => {
          gaps.push(gap);
        },
      },
    },
  });
  harness.backend.resolveReady();
  await until(() => harness.relays.length === 1, "relay start");
  const relay = harness.relays[0]!;

  relay.emit(initializeEvent());
  relay.emit(startEvent("thread-a"));
  relay.input.onRootItemEdge!({ kind: "turn-start-open", token: 1, threadId: "thread-a" });
  relay.emit(workEvent("thread-a", "turn-1"));
  relay.input.onRootItemEdge!({ kind: "turn-start-resolution", token: 1, turnId: "turn-1" });

  // No observation is possible. Both discards are counted, but only the item
  // notice with independently readable, matching IDs can charge the root turn.
  relay.input.onRootItemEdge!({ kind: "excluded", reason: "frame-unproven" });
  relay.input.onRootItemEdge!({ kind: "excluded", reason: "item-shape", threadId: "thread-a", turnId: "turn-1" });
  assert.equal(observations.length, 0, "no observation is possible");
  assert.deepEqual(gaps, [
    { reason: "frame-unproven", count: 1 },
    { reason: "item-shape", count: 1, sessionId: "thread-a", turnId: "turn-1" },
  ]);

  // Payload-free, and it changes nothing the row can already see.
  assert.equal(JSON.stringify(gaps).includes("echo"), false);
  relay.resolveReady();
  const ready = await bounded(harness.lease.readiness, "composite readiness");
  const visible = JSON.stringify({ ready, status: relay.status(), backend: harness.lease.status() });
  for (const marker of ["noteEvidenceGap", "frame-unproven", "rootToolEvidence"]) {
    assert.ok(!visible.includes(marker), `${marker} never reaches a visible surface`);
  }
});

test("real composite projects and redacts root command output", async () => {
  // The production path, with NOTHING injected but the review sink: the real
  // relay, the real root-facts binder, the real capture, and the REAL shared
  // evidence projector. This is the test that proves the lane retains useful
  // command output and final status while a secret in that output never escapes.
  const threadId = "thread-evidence";
  const turnId = "turn-evidence";
  const server = new FakeCodexAppServer({
    threads: [],
    loadedIds: [],
    requireAuthorization: BACKEND_BEARER,
    rawResults: {
      "thread/start": { thread: { id: threadId } },
      "turn/start": { turn: { id: turnId } },
    },
  });
  const port = await server.listenLoopback();
  const backend = new FakeBackend();
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const factory = createRelayedOwnedCodexBackendFactory({ backend: () => backend.lease() });
  const lease = factory(launchRequest(new AbortController().signal, {
    rootToolEvidence: {
      noteToolObservation: (observation): void => {
        observations.push(observation);
      },
    },
  }));
  let tui: WebSocket | undefined;
  try {
    backend.resolveReady({ ...backend.ready, endpoint: `ws://127.0.0.1:${port}` });
    const ready = await bounded(lease.readiness, "real composite readiness");
    const connection = ready.createTuiConnection();
    tui = new WebSocket(connection.endpoint, {
      headers: { Authorization: `Bearer ${connection.env[AUTH_ENV_NAME]}` },
    });
    await bounded(once(tui, "open"), "TUI connected");
    tui.send(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }));
    tui.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/start", params: {} }));
    await until(() => ready.tuiRootFacts?.current().phase === "candidate", "candidate selected");
    tui.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId, input: [] } }));
    await until(() => ready.tuiRootFacts?.current().rootTurnId === turnId, "root turn bound");

    const item = { type: "commandExecution", id: "verify", source: "agent", command: "echo verification" };
    server.broadcast("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    server.broadcast("item/completed", {
      threadId,
      turnId,
      item: {
        ...item,
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "verification passed\npassword=codex-synthetic-secret",
      },
    });

    // A second, FAILING command: the review lane must keep the provider's FINAL
    // status and real exit code, and must not flatten a failure into a success.
    const failing = { type: "commandExecution", id: "verify-fail", source: "agent", command: "npm test" };
    server.broadcast("item/started", { threadId, turnId, item: { ...failing, status: "inProgress" } });
    server.broadcast("item/completed", {
      threadId,
      turnId,
      item: {
        ...failing,
        status: "failed",
        exitCode: 3,
        aggregatedOutput: "1 test failed\ntoken=codex-synthetic-secret",
      },
    });
    await until(
      () => observations.filter((observation) => observation.result !== undefined).length >= 2,
      "both projected results",
    );

    // Identity is the provider's own item id, scoped to this exact session/turn.
    assert.deepEqual(
      observations.map(({ sessionId, turnId: observedTurn, toolId }) => [sessionId, observedTurn, toolId]),
      [
        [threadId, turnId, "verify"],
        [threadId, turnId, "verify"],
        [threadId, turnId, "verify-fail"],
        [threadId, turnId, "verify-fail"],
      ],
    );

    // The review lane keeps what it needs from the SUCCESS: output, the
    // provider's final status, and the exit code.
    const ok = observations.find((observation) => observation.toolId === "verify" && observation.result !== undefined)!;
    const okRendered = `${ok.result!.summary}\n${ok.result!.detail ?? ""}`;
    assert.match(okRendered, /verification passed/, "useful output survives");
    assert.match(okRendered, /completed/, "the provider's final status survives");
    assert.match(okRendered, /exitCode["\s:]+0/, "and the exit code");
    assert.equal(ok.incomplete, undefined, "a whole, unclipped observation is not marked partial");

    // And from the FAILURE: the real final status and non-zero exit code, so a
    // failed command can never read as a successful one.
    const bad = observations.find((observation) => observation.toolId === "verify-fail" && observation.result !== undefined)!;
    const badRendered = `${bad.result!.summary}\n${bad.result!.detail ?? ""}`;
    assert.match(badRendered, /failed/, "the final status is the provider's own failure");
    assert.match(badRendered, /exitCode["\s:]+3/, "with the real non-zero exit code");
    assert.match(badRendered, /1 test failed/, "and the useful failure output");

    // The credential is not merely absent: the SHARED Pi policy replaced it with
    // its own marker, in both observations, while keeping the surrounding text.
    for (const rendered of [okRendered, badRendered]) {
      assert.match(rendered, /\[REDACTED\]/, "the shared policy actually redacted in place");
    }
    assert.doesNotMatch(JSON.stringify(observations), /codex-synthetic-secret/);
    // Nothing about the sink leaked onto a visible surface.
    const visible = JSON.stringify(observations);
    for (const marker of ["noteToolObservation", "rootToolEvidence"]) {
      assert.equal(visible.includes(marker), false, `${marker} never appears in delivered evidence`);
    }
  } finally {
    tui?.terminate();
    lease.requestStop();
    backend.settle();
    await server.stop();
    await bounded(lease.settlement, "real composite settlement");
  }
});

test("real composite keeps supported tool text and drops unsupported provider members", async () => {
  // Same production path as the redaction test — real relay, real binder, real
  // capture, REAL shared projector — focused on what a provider-defined opaque
  // block may contribute to review evidence. Size limits alone cannot answer
  // this: an unsupported member of ANY length would otherwise survive.
  const threadId = "thread-closed";
  const turnId = "turn-closed";
  const server = new FakeCodexAppServer({
    threads: [],
    loadedIds: [],
    requireAuthorization: BACKEND_BEARER,
    rawResults: {
      "thread/start": { thread: { id: threadId } },
      "turn/start": { turn: { id: turnId } },
    },
  });
  const port = await server.listenLoopback();
  const backend = new FakeBackend();
  const observations: NativeCodexRootToolEvidenceObservation[] = [];
  const factory = createRelayedOwnedCodexBackendFactory({ backend: () => backend.lease() });
  const lease = factory(launchRequest(new AbortController().signal, {
    rootToolEvidence: {
      noteToolObservation: (observation): void => {
        observations.push(observation);
      },
    },
  }));
  let tui: WebSocket | undefined;
  try {
    backend.resolveReady({ ...backend.ready, endpoint: `ws://127.0.0.1:${port}` });
    const ready = await bounded(lease.readiness, "closed-projection readiness");
    const connection = ready.createTuiConnection();
    tui = new WebSocket(connection.endpoint, {
      headers: { Authorization: `Bearer ${connection.env[AUTH_ENV_NAME]}` },
    });
    await bounded(once(tui, "open"), "TUI connected");
    tui.send(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } },
    }));
    tui.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/start", params: {} }));
    await until(() => ready.tuiRootFacts?.current().phase === "candidate", "candidate selected");
    tui.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId, input: [] } }));
    await until(() => ready.tuiRootFacts?.current().rootTurnId === turnId, "root turn bound");

    const item = { type: "mcpToolCall", id: "mcp-1", server: "db", tool: "query" };
    server.broadcast("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
    // ISOLATED on purpose: one supported text block carrying exactly ONE extra
    // member, and nothing else omitted (`structuredContent` and `_meta` absent).
    // So `incomplete: true` below can only mean one thing — the lane noticed the
    // member it dropped and said so, instead of reporting a clean, complete view.
    server.broadcast("item/completed", {
      threadId,
      turnId,
      item: {
        ...item,
        status: "completed",
        result: {
          content: [
            { type: "text", text: "rows returned: 3", unsupportedInside: "NESTED-UNSUPPORTED-SENTINEL" },
          ],
          structuredContent: null,
          _meta: null,
        },
      },
    });
    await until(() => observations.some((observation) => observation.result !== undefined), "projected MCP result");

    const result = observations.find((observation) => observation.result !== undefined)!.result!;
    const rendered = `${result.summary}\n${result.detail ?? ""}`;
    assert.match(rendered, /rows returned: 3/, "the supported text survives into review evidence");
    assert.doesNotMatch(
      JSON.stringify(observations),
      /NESTED-UNSUPPORTED-SENTINEL/,
      "the unsupported member inside a recognized block never reaches evidence",
    );
    // The omission is DISCLOSED, not silent: a consumer can tell this view of the
    // result is partial rather than assuming it saw everything.
    const incompleteFlag = observations.some((observation) => observation.incomplete === true);
    assert.equal(
      incompleteFlag,
      true,
      "a known omission marks the delivered observation incomplete",
    );

    // A second item with NOTHING unsupported must stay complete, so the flag
    // above is a real signal and not an always-on marking.
    const clean = { type: "mcpToolCall", id: "mcp-2", server: "db", tool: "query" };
    server.broadcast("item/started", { threadId, turnId, item: { ...clean, status: "inProgress" } });
    server.broadcast("item/completed", {
      threadId,
      turnId,
      item: {
        ...clean,
        status: "completed",
        result: { content: [{ type: "text", text: "rows returned: 7" }], structuredContent: null, _meta: null },
      },
    });
    await until(
      () => observations.some((observation) => observation.toolId === "mcp-2" && observation.result !== undefined),
      "the clean MCP result projects",
    );
    const cleanResult = observations.find((observation) => observation.toolId === "mcp-2" && observation.result !== undefined)!;
    assert.match(`${cleanResult.result!.summary}\n${cleanResult.result!.detail ?? ""}`, /rows returned: 7/);
    assert.equal(
      cleanResult.incomplete,
      undefined,
      "a wholly-supported result is NOT marked partial",
    );
  } finally {
    tui?.terminate();
    lease.requestStop();
    backend.settle();
    await server.stop();
    await bounded(lease.settlement, "closed-projection settlement");
  }
});
