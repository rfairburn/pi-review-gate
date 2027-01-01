/**
 * Ownership of the reporter's outgoing requests (issue #796).
 *
 * Spawn, hosts and peer calls are driven directly against an in-memory
 * connection, so each ending (deadline, cancellation, lost connection, refused
 * write, forged or late reply) is ordered by the test and no socket or real
 * deadline is involved. The last group proves the assembled reporter lends its
 * live connection to the same owners. Every case is platform independent.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  HOST_BOOTSTRAP_ENV,
  decodeFrame,
  encodeFrame,
  encodeSessionHostsResultFrames,
  encodeSessionPeerListFrames,
  parseHostsResult,
  parsePeerListResult,
  type SessionHostBootstrap,
  type SessionHostHostsResult,
  type SessionHostMessage,
  type SessionHostPeerListResult,
  type SessionHostPeerSendResult,
  type SessionHostSpawnAck,
  type SessionSpawnInput,
} from "../src/session-host/protocol";
import { ReporterCallLedger, reporterResolver, type ReporterLink } from "../src/session-host/reporter-calls";
import { ReporterHostsCalls } from "../src/session-host/reporter-hosts-calls";
import { ReporterPeerCalls, type PeerSender, type ReporterPeerOutbound } from "../src/session-host/reporter-peer-calls";
import { ReporterSpawnCalls } from "../src/session-host/reporter-spawn-calls";
import activate, { SESSION_HOST_STICKY_STATE_KEY, __test as reporterTest } from "../src/session-host/reporter";
import { SESSION_HOST_SPAWN_CAPABILITY_KEY, getSessionHostSpawnCapability } from "../src/session-host/spawn-capability";
import { __test as startupRequestTest } from "../src/session-host/startup-request";
import { __test as ownedActivityTest } from "../src/session-host/owned-activity";
import type { SessionPeer, SessionPeerSend } from "../src/session-host/session-peer";

const HOST = `h_${"A".repeat(43)}`;
const SESSION = `s_${"x".repeat(43)}`;
const MESSAGE: SessionPeerSend = { hostId: HOST, sessionId: SESSION, message: "please review" };
const PEER: SessionPeer = {
  hostId: HOST, sessionId: SESSION, hostName: "laptop", sessionName: "Parser", harness: "pi",
  model: "model-1", workspace: "/work", activity: "idle", available: true,
};
const UNAVAILABLE_LISTING = { outcome: "unavailable", peers: [] };

let root: string;
let savedRole: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "prg-ownership-reporter-"));
  savedRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
});

afterEach(() => {
  mock.restoreAll();
  if (savedRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = savedRole;
  rmSync(root, { recursive: true, force: true });
});

function makeBootstrap(overrides: Partial<SessionHostBootstrap> = {}): SessionHostBootstrap {
  return {
    version: 1,
    // Validator-admitted on every platform and never opened.
    socketPath: `\\\\.\\pipe\\prg-st-${"a".repeat(32)}`,
    token: "b".repeat(64),
    instanceId: randomUUID(),
    generation: randomUUID(),
    payloadDir: mkdtempSync(join(root, "pl-")),
    spawnRouting: 1,
    spawnCreateWorkspace: 1,
    spawnCloneWorkspace: 1,
    sessionHosts: 1,
    sessionMessaging: 1,
    ...overrides,
  };
}

/** The reporter's side of the seam: one replaceable connection whose writes are recorded. */
class Connection implements ReporterPeerOutbound {
  socket: object | undefined = { name: "first" };
  generation = 1;
  shutdown = false;
  accepts = true;
  sender: PeerSender | undefined = { sessionId: "native-a", sessionEpoch: 3 };
  proofs = 0;
  /** Runs inside the synchronous write, or while the sender is being proved. */
  duringWrite: (frame: SessionHostMessage) => void = () => undefined;
  duringProof: () => void = () => undefined;
  readonly written: SessionHostMessage[] = [];

  ready(): boolean { return this.socket !== undefined && !this.shutdown; }
  link(): ReporterLink | undefined { return this.socket && { socket: this.socket, generation: this.generation }; }
  live(link: ReporterLink): boolean {
    return !this.shutdown && link.socket === this.socket && link.generation === this.generation;
  }
  write(frame: string): boolean {
    const message = decodeFrame(frame);
    assert.ok(message, "only protocol-valid frames reach the connection");
    if (this.accepts) this.written.push(message);
    this.duringWrite(message);
    return this.accepts;
  }
  provenSender(): PeerSender | undefined {
    this.proofs += 1;
    this.duringProof();
    return this.sender;
  }
  current(): ReporterLink {
    const link = this.link();
    assert.ok(link);
    return link;
  }
  requestId(index = this.written.length - 1): string {
    const message = this.written[index];
    assert.ok(message && "requestId" in message);
    return message.requestId;
  }
}

/** Holds deadlines in the test's hands; only an explicit `expire` can fire one. */
function holdDeadlines(): { delays: number[]; expire(index: number): void; cleared(): number } {
  const deadlines: Array<() => void> = [];
  const delays: number[] = [];
  mock.method(globalThis, "setTimeout", ((fire: () => void, delay: number) => {
    deadlines.push(fire);
    delays.push(delay);
    return { unref: () => undefined };
  }) as never);
  const clear = mock.method(globalThis, "clearTimeout", (() => undefined) as never);
  return { delays, expire: (index) => deadlines[index]!(), cleared: () => clear.mock.calls.length };
}

const PENDING = Symbol("pending");

/** Lets every already-queued reaction run, then tells whether the promise settled. */
function afterOneTurn<T>(promise: Promise<T>): Promise<T | typeof PENDING> {
  return Promise.race([promise, new Promise<typeof PENDING>((resolve) => setImmediate(() => resolve(PENDING)))]);
}

async function unsettled(promise: Promise<unknown>): Promise<boolean> {
  return await afterOneTurn(promise) === PENDING;
}

/** Every ending here is caused synchronously by the test, so a call still pending has lost its ending. */
async function settled<T>(promise: Promise<T>): Promise<T> {
  const value = await afterOneTurn(promise);
  if (value === PENDING) throw new Error("the call never settled");
  return value;
}

describe("reporter call ledger", () => {
  const link: ReporterLink = { socket: {}, generation: 1 };
  const terms = { timeoutMs: 1_000, expired: () => undefined, aborted: () => undefined };

  it("ends a call once, whichever of its deadline, abort listener, or reply comes first", () => {
    const deadlines = holdDeadlines();
    const controller = new AbortController();
    const ledger = new ReporterCallLedger<string>(2);
    const ended: string[] = [];
    const end = (why: string) => (call: Parameters<typeof ledger.close>[0]): void => {
      if (ledger.close(call)) ended.push(`${call.operation}:${why}`);
    };
    ledger.open("one", link, "first", { timeoutMs: 1_000, signal: controller.signal, expired: end("expired"), aborted: end("aborted") });
    ledger.open("two", link, "second", { timeoutMs: -5, signal: controller.signal, expired: end("expired"), aborted: end("aborted") });
    assert.equal(ledger.full(), true);
    assert.deepEqual(deadlines.delays, [1_000, 0], "a negative wait is an immediate deadline");

    deadlines.expire(0);
    assert.equal(ledger.full(), false, "an ended call frees its place");
    controller.abort();
    deadlines.expire(1);
    assert.deepEqual(ended, ["first:expired", "second:aborted"]);
    assert.equal(deadlines.cleared(), 2, "every ending clears its own deadline");
  });

  it("distinguishes a late reply from an id it never issued, within a bounded memory", () => {
    holdDeadlines();
    const ledger = new ReporterCallLedger<number>(1);
    for (let index = 0; index < 64; index += 1) ledger.close(ledger.open(`id-${index}`, link, index, terms));
    assert.equal(ledger.answeredBy("id-0"), "settled");
    assert.equal(ledger.answeredBy("never-issued"), "unknown");
    ledger.close(ledger.open("id-64", link, 64, terms));
    assert.equal(ledger.answeredBy("id-0"), "unknown", "the oldest settled id is forgotten first");
    assert.equal(ledger.answeredBy("id-1"), "settled");
    ledger.close(ledger.open("id-1", link, 1, terms));
    ledger.close(ledger.open("id-66", link, 66, terms));
    assert.equal(ledger.answeredBy("id-1"), "settled", "reusing an id refreshes its position");
    assert.equal(ledger.answeredBy("id-2"), "unknown");
    const pending = ledger.open("id-65", link, 65, terms);
    assert.equal(ledger.answeredBy("id-65"), pending);
  });

  it("contains a stale resolver after settlement", () => {
    const seen: string[] = [];
    const resolve = reporterResolver((value: string) => { seen.push(value); throw new Error("stale"); });
    assert.doesNotThrow(() => resolve("done"));
    assert.deepEqual(seen, ["done"]);
  });

  it("reads host and peer deadlines for each request, not at construction", async () => {
    const deadlines = holdDeadlines();
    const connection = new Connection();
    const bootstrap = makeBootstrap({});
    let timeout: number | undefined;
    const hosts = new ReporterHostsCalls(bootstrap, connection, () => timeout);
    const peers = new ReporterPeerCalls(bootstrap, connection, () => timeout);
    for (const value of [123, 456]) {
      timeout = value;
      const pending = [hosts.inspect(), peers.client.peers()];
      deadlines.expire(deadlines.delays.length - 2);
      deadlines.expire(deadlines.delays.length - 1);
      await settled(Promise.all(pending));
    }
    assert.deepEqual(deadlines.delays, [123, 123, 456, 456]);
  });

  it("finds the calls of one lost connection in order, by generation only when asked", () => {
    holdDeadlines();
    const ledger = new ReporterCallLedger<string>(4);
    const other = {};
    ledger.open("a", link, "a", terms);
    ledger.open("b", { socket: other, generation: 1 }, "b", terms);
    ledger.open("c", { socket: link.socket, generation: 2 }, "c", terms);
    const lost = (generation?: number) => ledger.writtenOn(link.socket, generation).map((call) => call.operation);
    assert.deepEqual(lost(), ["a", "c"]);
    assert.deepEqual(lost(2), ["c"]);
  });
});

describe("outgoing SessionSpawn ownership", () => {
  const INPUT: SessionSpawnInput = { workspace: "/work", title: "Child", prompt: "Start here." };
  const CLONE: SessionSpawnInput = { ...INPUT, createWorkspace: { clone: { url: "https://example.com/repo.git" } } };

  function setup(overrides: Partial<SessionHostBootstrap> = {}) {
    const bootstrap = makeBootstrap(overrides);
    const connection = new Connection();
    const custody = new Map<string, () => void>();
    const calls = new ReporterSpawnCalls(bootstrap, connection, {
      retain: (requestId, discard) => { custody.set(requestId, discard); },
      release: (requestId) => { custody.delete(requestId); },
    }, {});
    const ack = (requestId: string, extra: Partial<SessionHostSpawnAck> = {}): SessionHostSpawnAck => ({
      version: 1, type: "spawn_result", instanceId: bootstrap.instanceId, generation: bootstrap.generation,
      requestId, outcome: "started", ...extra,
    });
    const staged = (): string[] => readdirSync(bootstrap.payloadDir!).filter((name) => /^p-.*\.json$/.test(name));
    /** What terminal shutdown does with prompts whose fate never became definite. */
    const release = (): void => { for (const discard of custody.values()) discard(); };
    return { bootstrap, connection, custody, calls, ack, staged, release };
  }

  it("settles a sent request unknown on disconnect, keeps its prompt, and never replays it", async () => {
    holdDeadlines();
    const { connection, custody, calls, ack, staged, release } = setup();
    const outcome = calls.spawn(INPUT);
    const requestId = connection.requestId();
    const lost = connection.current();

    connection.socket = undefined;
    calls.disconnected(lost.socket, lost.generation);
    assert.equal(await settled(outcome), "unknown");
    assert.deepEqual([...custody.keys()], [requestId], "the host may still be reading the prompt");
    assert.equal(staged().length, 1);

    connection.socket = { name: "second" };
    assert.equal(connection.written.length, 1, "a new connection replays nothing");
    assert.equal(calls.accept(connection.current(), ack(requestId, { outcome: "failed" })), true, "its late reply is ignored");
    assert.equal(staged().length, 1, "a late reply never takes the retained prompt back");
    assert.equal(calls.accept(connection.current(), ack(randomUUID())), false, "an id never issued is a protocol violation");
    release();
    assert.deepEqual(staged(), []);
  });

  it("releases the prompt on a definite answer and keeps clone reasons to clone requests", async () => {
    holdDeadlines();
    const { connection, custody, calls, ack, staged } = setup();
    const plain = calls.spawn(INPUT);
    const plainId = connection.requestId();
    const clone = calls.spawn(CLONE);
    const cloneId = connection.requestId();
    assert.equal(calls.accept(connection.current(), ack(plainId, { outcome: "failed", cloneFailure: "git" })), true);
    assert.equal(calls.accept(connection.current(), ack(cloneId, { outcome: "failed", cloneFailure: "git" })), true);
    assert.equal(await settled(plain), "failed", "an unrequested reason is dropped, not the failure");
    assert.deepEqual(await settled(clone), { outcome: "failed", cloneFailure: "git" });
    assert.deepEqual(staged(), []);

    const address = { hostId: HOST, sessionId: SESSION };
    const started = calls.spawn(INPUT);
    calls.accept(connection.current(), ack(connection.requestId(), { address }));
    const outcome = await settled(started);
    assert.deepEqual(outcome, { outcome: "started", address });
    assert.ok(typeof outcome === "object" && Object.isFrozen(outcome) && Object.isFrozen(outcome.address));
    assert.equal(custody.size, 0);
  });

  it("waits longer for a clone and reports either deadline as unknown with the prompt retained", async () => {
    const deadlines = holdDeadlines();
    const { calls, custody, release } = setup();
    const plain = calls.spawn(INPUT);
    const clone = calls.spawn(CLONE);
    assert.deepEqual(deadlines.delays, [65_000, 390_000]);
    deadlines.expire(1);
    deadlines.expire(0);
    assert.deepEqual(await settled(Promise.all([plain, clone])), ["unknown", "unknown"]);
    assert.equal(custody.size, 2);
    release();
  });

  it("calls an abort before the write failed and an abort after it unknown", async () => {
    holdDeadlines();
    const { connection, custody, calls, staged, release } = setup();
    const early = new AbortController();
    // The caller's own input aborts while it is read: admitted, but not written.
    const input = { ...INPUT, get title() { early.abort(); return "Child"; } };
    assert.equal(await settled(calls.spawn(input, early.signal)), "failed");
    assert.equal(connection.written.length, 0);
    assert.equal(custody.size, 0);
    assert.deepEqual(staged(), []);

    const late = new AbortController();
    const outcome = calls.spawn(INPUT, late.signal);
    late.abort();
    assert.equal(await settled(outcome), "unknown");
    assert.equal(custody.size, 1);
    release();
  });

  it("fails without writing when reading the input ends the connection", async () => {
    holdDeadlines();
    for (const end of [
      (connection: Connection) => { connection.shutdown = true; },
      (connection: Connection) => { connection.socket = undefined; },
    ]) {
      const { connection, custody, calls, staged } = setup();
      const input = { ...INPUT, get title() { end(connection); return "Child"; } };
      assert.equal(await settled(calls.spawn(input)), "failed");
      assert.equal(connection.written.length, 0);
      assert.equal(custody.size, 0);
      assert.deepEqual(staged(), [], "a prompt that was never sent is not left behind");
    }
  });

  it("discards the prompt of a refused write yet keeps the launch outcome unknown", async () => {
    holdDeadlines();
    const { connection, custody, calls, staged } = setup();
    connection.accepts = false;
    // A refusing transport may also report the disconnect before write() returns.
    connection.duringWrite = () => calls.disconnected(connection.current().socket);
    assert.equal(await settled(calls.spawn(INPUT)), "unknown");
    assert.equal(custody.size, 0);
    assert.deepEqual(staged(), []);
  });

  it("accepts an answer that arrives inside the write and does not settle it twice", async () => {
    const deadlines = holdDeadlines();
    const { connection, calls, ack, custody } = setup();
    connection.duringWrite = (frame) => {
      assert.ok("requestId" in frame);
      assert.equal(calls.accept(connection.current(), ack(frame.requestId)), true);
    };
    const outcome = calls.spawn(INPUT);
    calls.disconnected(connection.current().socket);
    deadlines.expire(0);
    assert.equal(await settled(outcome), "started");
    assert.equal(custody.size, 0);
  });

  it("rejects an answer from another host run or connection and leaves the call to the disconnect", async () => {
    holdDeadlines();
    const { connection, calls, ack, release } = setup();
    const outcome = calls.spawn(INPUT);
    const requestId = connection.requestId();
    const link = connection.current();
    assert.equal(calls.accept(link, ack(requestId, { instanceId: randomUUID() })), false);
    assert.equal(calls.accept(link, ack(requestId, { generation: randomUUID() })), false);
    assert.equal(calls.accept({ socket: {}, generation: link.generation }, ack(requestId)), false);
    assert.equal(calls.accept({ socket: link.socket, generation: 2 }, ack(requestId)), false);
    calls.disconnected({});
    calls.disconnected(link.socket, 2);
    assert.equal(await unsettled(outcome), true, "no other connection's loss settles this call");
    calls.disconnected(link.socket);
    assert.equal(await settled(outcome), "unknown");
    release();
  });

  it("bounds calls in flight before staging and admits again once one settles", async () => {
    holdDeadlines();
    const { connection, calls, ack, staged, release } = setup();
    void calls.spawn(INPUT);
    void calls.spawn(INPUT);
    assert.equal(await settled(calls.spawn(INPUT)), "failed");
    assert.equal(staged().length, 2);
    calls.accept(connection.current(), ack(connection.requestId(0)));
    void calls.spawn(INPUT);
    assert.equal(connection.written.length, 3);
    release();
  });

  it("admits exactly what the host advertised, before staging anything", async () => {
    holdDeadlines();
    const legacy = setup({ spawnRouting: undefined });
    assert.deepEqual([legacy.calls.routing, legacy.calls.createsWorkspace, legacy.calls.clonesWorkspace], [false, false, false]);
    assert.equal(await settled(legacy.calls.spawn({ ...INPUT, kind: "claude" })), "failed");
    const creates = setup({ spawnCloneWorkspace: undefined });
    assert.deepEqual([creates.calls.createsWorkspace, creates.calls.clonesWorkspace], [true, false]);
    assert.equal(await settled(creates.calls.spawn(CLONE)), "failed", "a clone is never downgraded to plain creation");
    assert.equal(await settled(setup({ payloadDir: undefined }).calls.spawn(INPUT)), "failed", "no inline prompt fallback");
    for (const { connection, staged } of [legacy, creates]) {
      assert.equal(connection.written.length, 0);
      assert.deepEqual(staged(), []);
    }
  });
});

describe("outgoing SessionHosts ownership", () => {
  const SNAPSHOT = { ownKinds: ["pi" as const], hosts: [{ id: "desk", label: "Desk", kinds: ["pi" as const] }] };
  const LARGE = {
    ownKinds: ["pi" as const],
    hosts: Array.from({ length: 64 }, (_, index) => ({
      id: `${index}${"\udc00".repeat(120)}`, label: "x".repeat(64), kinds: ["pi" as const],
    })),
  };

  function setup(overrides: Partial<SessionHostBootstrap> = {}) {
    const bootstrap = makeBootstrap(overrides);
    const connection = new Connection();
    const calls = new ReporterHostsCalls(bootstrap, connection);
    const pages = (requestId: string, snapshot: unknown, token = bootstrap.token): SessionHostHostsResult[] =>
      encodeSessionHostsResultFrames({
        instanceId: bootstrap.instanceId, generation: bootstrap.generation, token, requestId,
      }, snapshot).map((frame) => {
        const page = parseHostsResult(JSON.parse(frame));
        assert.ok(page);
        return page;
      });
    return { bootstrap, connection, calls, pages };
  }
  const unavailable = (reason: string) => ({ outcome: "unavailable", reason });

  it("names the event that ended an inspection", async () => {
    const deadlines = holdDeadlines();
    const { connection, calls, pages } = setup();
    const lost = calls.inspect();
    calls.disconnected(connection.current().socket, connection.generation);
    assert.deepEqual(await settled(lost), unavailable("disconnected"));

    const expired = calls.inspect();
    deadlines.expire(1);
    assert.deepEqual(await settled(expired), unavailable("timeout"));
    assert.deepEqual(deadlines.delays, [10_000, 10_000]);

    const controller = new AbortController();
    const cancelled = calls.inspect(controller.signal);
    controller.abort();
    assert.deepEqual(await settled(cancelled), unavailable("cancelled"));
    assert.deepEqual(await settled(calls.inspect(controller.signal)), unavailable("cancelled"));

    const declared = calls.inspect();
    assert.equal(calls.accept(connection.current(), pages(connection.requestId(), undefined)[0]!), true);
    assert.deepEqual(await settled(declared), unavailable("host-unavailable"));
    assert.equal(calls.accept(connection.current(), pages(connection.requestId(1), SNAPSHOT)[0]!), true, "a late page is ignored");
    assert.equal(calls.accept(connection.current(), pages(randomUUID(), SNAPSHOT)[0]!), false);
    assert.equal(connection.written.length, 4, "nothing is retried");

    connection.accepts = false;
    assert.deepEqual(await settled(calls.inspect()), unavailable("disconnected"), "a refused write");
    connection.shutdown = true;
    assert.deepEqual(await settled(calls.inspect()), unavailable("not-connected"));
    assert.deepEqual(await settled(setup({ sessionHosts: undefined }).calls.inspect()), unavailable("host-unavailable"));
  });

  it("reports only a whole listing and turns a broken page sequence into a protocol violation", async () => {
    holdDeadlines();
    const { connection, calls, pages } = setup();
    const whole = calls.inspect();
    const ordered = pages(connection.requestId(), LARGE);
    assert.ok(ordered.length > 1);
    for (const page of ordered.slice(0, -1)) assert.equal(calls.accept(connection.current(), page), true);
    assert.equal(await unsettled(whole), true);
    calls.accept(connection.current(), ordered.at(-1)!);
    assert.deepEqual(await settled(whole), { outcome: "complete", snapshot: LARGE });

    const broken = calls.inspect();
    assert.equal(calls.accept(connection.current(), pages(connection.requestId(), LARGE)[1]!), false);
    assert.deepEqual(await settled(broken), unavailable("protocol"));
  });

  it("ignores a forged token's claim on the call but ends a call answered on another connection", async () => {
    holdDeadlines();
    const { connection, calls, pages } = setup();
    const inspection = calls.inspect();
    const requestId = connection.requestId();
    assert.equal(calls.accept(connection.current(), pages(requestId, SNAPSHOT, "f".repeat(64))[0]!), false);
    assert.equal(await unsettled(inspection), true, "an unauthenticated page settles nothing");
    assert.equal(calls.accept({ socket: {}, generation: 1 }, pages(requestId, SNAPSHOT)[0]!), false);
    assert.deepEqual(await settled(inspection), unavailable("protocol"));
  });

  it("is busy only while two inspections are in flight", async () => {
    holdDeadlines();
    const { connection, calls } = setup();
    const pending = [calls.inspect(), calls.inspect()];
    assert.deepEqual(await settled(calls.inspect()), unavailable("busy"));
    calls.disconnected(connection.current().socket);
    await settled(Promise.all(pending));
    void calls.inspect();
    assert.equal(connection.written.length, 3);
  });
});

describe("outgoing SessionPeers ownership", () => {
  function setup(overrides: Partial<SessionHostBootstrap> = {}) {
    const bootstrap = makeBootstrap(overrides);
    const connection = new Connection();
    const calls = new ReporterPeerCalls(bootstrap, connection);
    const identity = (requestId: string) => ({
      instanceId: bootstrap.instanceId, generation: bootstrap.generation, token: bootstrap.token, requestId,
    });
    const sent = (requestId: string, extra: Partial<SessionHostPeerSendResult> = {}): SessionHostPeerSendResult => ({
      version: 1, type: "peer_send_result", ...identity(requestId), result: "accepted", ...extra,
    });
    const pages = (requestId: string, peers: SessionPeer[]): SessionHostPeerListResult[] =>
      encodeSessionPeerListFrames(identity(requestId), { outcome: "complete", peers }).map((frame) => {
        const page = parsePeerListResult(JSON.parse(frame));
        assert.ok(page);
        return page;
      });
    return { connection, calls, client: calls.client, sent, pages };
  }

  it("loses a written send as unknown and a written listing as unavailable, for every way to lose one", async () => {
    const deadlines = holdDeadlines();
    const { connection, calls, client, sent } = setup();
    const controller = new AbortController();
    const losses = [
      () => calls.disconnected(connection.current().socket, connection.generation),
      () => { deadlines.expire(deadlines.delays.length - 1); deadlines.expire(deadlines.delays.length - 2); },
      () => controller.abort(),
    ];
    for (const lose of losses) {
      const send = client.send(MESSAGE, controller.signal);
      const list = client.peers(controller.signal);
      lose();
      assert.equal(await settled(send), "unknown", "the message may have been delivered");
      assert.deepEqual(await settled(list), UNAVAILABLE_LISTING);
    }
    assert.ok(deadlines.delays.every((delay) => delay === 10_000));
    assert.equal(connection.written.length, 6, "nothing is resent");
    assert.equal(calls.accept(connection.current(), sent(connection.requestId(0))), true, "a late result is ignored");
    assert.equal(calls.accept(connection.current(), sent(randomUUID())), false);
  });

  it("keeps every failure before the write definite", async () => {
    holdDeadlines();
    const interruptions: Array<(connection: Connection, controller: AbortController) => void> = [
      (_connection, controller) => controller.abort(),
      (connection) => { connection.shutdown = true; },
      (connection) => { connection.socket = undefined; },
      (connection) => { connection.sender = undefined; },
    ];
    // Proving the sender reads public native state, which can re-enter the reporter.
    for (const interrupt of interruptions) {
      for (const kind of ["send", "list"] as const) {
        const { connection, client } = setup();
        const controller = new AbortController();
        connection.duringProof = () => interrupt(connection, controller);
        if (kind === "send") assert.equal(await settled(client.send(MESSAGE, controller.signal)), "unavailable");
        else assert.deepEqual(await settled(client.peers(controller.signal)), UNAVAILABLE_LISTING);
        assert.equal(connection.proofs, 1, "the call was admitted and then interrupted");
        assert.equal(connection.written.length, 0);
      }
    }
    const { connection, client } = setup();
    connection.accepts = false;
    assert.equal(await settled(client.send(MESSAGE)), "unavailable", "a refused write delivered nothing");
    assert.deepEqual(await settled(client.peers()), UNAVAILABLE_LISTING);
  });

  it("refuses invalid or ungranted calls without asking who is calling", async () => {
    holdDeadlines();
    const { connection, client } = setup();
    assert.equal(await settled(client.send({ ...MESSAGE, hostId: "laptop" })), "refused");
    assert.equal(await settled(client.send({ ...MESSAGE, get message(): string { throw new Error("stale"); } })), "refused");
    const ungranted = setup({ sessionMessaging: undefined });
    assert.equal(ungranted.calls.granted, false);
    assert.equal(await settled(ungranted.client.send(MESSAGE)), "refused");
    assert.deepEqual(await settled(ungranted.client.peers()), { outcome: "refused", peers: [] });
    process.env.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
    assert.equal(await settled(client.send(MESSAGE)), "refused", "a worker never speaks for the conversation");
    assert.equal(connection.proofs + ungranted.connection.proofs, 0);
    assert.equal(connection.written.length + ungranted.connection.written.length, 0);
  });

  it("sends only the contract fields, as the proven sender", async () => {
    holdDeadlines();
    const { connection, calls, client, sent } = setup();
    const extended: SessionPeerSend & { extra: string } = { ...MESSAGE, extra: "dropped" };
    const result = client.send(extended);
    const request = connection.written[0];
    assert.ok(request?.type === "peer_send_request");
    assert.deepEqual(request.send, MESSAGE);
    assert.deepEqual([request.senderSessionId, request.senderSessionEpoch], ["native-a", 3]);
    assert.equal(calls.accept(connection.current(), sent(request.requestId, { result: "claude_inbox_delivered" })), true);
    assert.equal(await settled(result), "claude_inbox_delivered");
  });

  it("shares one bound between listings and sends, checked before the sender is proved", async () => {
    holdDeadlines();
    const { connection, calls, client, sent } = setup();
    void client.peers();
    const send = client.send(MESSAGE);
    assert.equal(await settled(client.send(MESSAGE)), "unavailable");
    assert.deepEqual(await settled(client.peers()), UNAVAILABLE_LISTING);
    assert.equal(connection.proofs, 2);
    calls.accept(connection.current(), sent(connection.requestId()));
    await settled(send);
    void client.send(MESSAGE);
    assert.equal(connection.written.length, 3);
  });

  it("returns a listing only once whole, including one answered inside the write", async () => {
    holdDeadlines();
    const { connection, calls, client, pages } = setup();
    const peers = Array.from({ length: 60 }, (_, index) => ({
      ...PEER, sessionId: `s_${String(index).padStart(43, "0")}`, workspace: `/w/${"x".repeat(900)}`,
    }));
    const listing = client.peers();
    const ordered = pages(connection.requestId(), peers);
    assert.ok(ordered.length > 1);
    for (const page of ordered.slice(0, -1)) assert.equal(calls.accept(connection.current(), page), true);
    assert.equal(await unsettled(listing), true);
    calls.accept(connection.current(), ordered.at(-1)!);
    assert.deepEqual(await settled(listing), { outcome: "complete", peers });

    connection.duringWrite = (frame) => {
      assert.ok("requestId" in frame);
      calls.accept(connection.current(), pages(frame.requestId, [PEER])[0]!);
    };
    assert.deepEqual(await settled(client.peers()), { outcome: "complete", peers: [PEER] });
  });

  it("loses the call on a mismatched reply, but lets a forged token settle nothing", async () => {
    holdDeadlines();
    const { connection, calls, client, sent, pages } = setup();
    const send = client.send(MESSAGE);
    const sendId = connection.requestId();
    assert.equal(calls.accept(connection.current(), sent(sendId, { token: "f".repeat(64) })), false);
    assert.equal(await unsettled(send), true);
    assert.equal(calls.accept(connection.current(), pages(sendId, [PEER])[0]!), false, "a listing cannot answer a send");
    assert.equal(await settled(send), "unknown");

    const list = client.peers();
    assert.equal(calls.accept(connection.current(), sent(connection.requestId())), false, "a result cannot answer a listing");
    assert.deepEqual(await settled(list), UNAVAILABLE_LISTING);

    const elsewhere = client.send(MESSAGE);
    assert.equal(calls.accept({ socket: {}, generation: 1 }, sent(connection.requestId())), false);
    assert.equal(await settled(elsewhere), "unknown");
  });
});

describe("outgoing calls through the assembled reporter", () => {
  function resetProcess(): void {
    delete process.env[HOST_BOOTSTRAP_ENV];
    const scope = globalThis as Record<PropertyKey, unknown>;
    delete scope[SESSION_HOST_STICKY_STATE_KEY];
    delete scope[SESSION_HOST_SPAWN_CAPABILITY_KEY];
    ownedActivityTest.resetOwnedActivityForTests();
    startupRequestTest.clearProcessMetadata();
    reporterTest.clearOutstandingSpawnPayloads();
  }
  beforeEach(resetProcess);
  afterEach(resetProcess);

  async function startReporter() {
    const bootstrap = makeBootstrap();
    process.env[HOST_BOOTSTRAP_ENV] = JSON.stringify(bootstrap);
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const sockets: net.Socket[] = [];
    const written: SessionHostMessage[] = [];
    const connectSocket = (): net.Socket => {
      const socket = new net.Socket();
      socket.write = ((chunk: string) => {
        const frame = decodeFrame(chunk);
        if (frame) written.push(frame);
        return true;
      }) as typeof socket.write;
      sockets.push(socket);
      return socket;
    };
    await activate({
      on: (name: string, handler: (...args: unknown[]) => unknown) => {
        hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      },
    }, { connectSocket, maxReconnectAttempts: 0 });
    const native = { onIdleProbe: (): void => undefined, shutdowns: 0 };
    const ctx = {
      mode: "tui",
      ui: { setWidget: () => undefined },
      isIdle: () => { native.onIdleProbe(); return true; },
      shutdown: () => { native.shutdowns += 1; },
      abort: () => undefined,
      sessionManager: { getSessionId: () => "native-a", getSessionName: () => "Caller", getEntries: () => [] },
    };
    const trigger = async (name: string): Promise<void> => {
      for (const handler of hooks.get(name) ?? []) await handler({ type: name }, ctx);
    };
    const start = async (): Promise<net.Socket> => {
      await trigger("session_start");
      sockets.at(-1)!.emit("connect");
      // The first status follows the startup refresh after a few event-loop turns; a bound turns a hang into a failure.
      for (let turn = 0; turn < 1_000 && written.at(-1)?.type !== "status"; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(written.at(-1)?.type, "status");
      return sockets.at(-1)!;
    };
    const capability = (): NonNullable<ReturnType<typeof getSessionHostSpawnCapability>> => {
      const published = getSessionHostSpawnCapability();
      assert.ok(published);
      return published;
    };
    const ofType = (type: SessionHostMessage["type"]) => written.filter((frame) => frame.type === type);
    const staged = (): string[] => readdirSync(bootstrap.payloadDir!).filter((name) => /^p-.*\.json$/.test(name));
    return { bootstrap, native, trigger, start, capability, ofType, staged };
  }

  it("settles each operation by its own policy when the host closes, and keeps the prompt until terminal shutdown", async () => {
    const reporter = await startReporter();
    const socket = await reporter.start();
    const { spawn, inspectHosts, messaging } = reporter.capability();
    assert.ok(inspectHosts && messaging);
    const outcomes = Promise.all([
      spawn({ workspace: "/work", title: "Child", prompt: "Start." }), inspectHosts(), messaging.send(MESSAGE), messaging.peers(),
    ]);
    socket.emit("close");
    assert.deepEqual(await settled(outcomes), [
      "unknown", { outcome: "unavailable", reason: "disconnected" }, "unknown", UNAVAILABLE_LISTING,
    ]);
    assert.equal(reporter.staged().length, 1);

    await reporter.start();
    for (const type of ["spawn_routed_request", "spawn_request", "hosts_request", "peer_send_request", "peer_list_request"] as const) {
      assert.ok(reporter.ofType(type).length <= 1, `${type} is never replayed`);
    }
    assert.equal(reporter.staged().length, 1, "a new session does not decide the old prompt's fate");
    await reporter.trigger("session_shutdown");
    assert.deepEqual(reporter.staged(), []);
  });

  it("closes the connection for a reply nobody asked for", async () => {
    const reporter = await startReporter();
    const socket = await reporter.start();
    socket.emit("data", Buffer.from(encodeFrame({
      version: 1, type: "spawn_result", instanceId: reporter.bootstrap.instanceId,
      generation: reporter.bootstrap.generation, requestId: randomUUID(), outcome: "started",
    })));
    assert.equal(socket.destroyed, true);
    await reporter.trigger("session_shutdown");
  });

  it("does not speak for a conversation while its shutdown is being decided", async () => {
    const reporter = await startReporter();
    const socket = await reporter.start();
    const messaging = reporter.capability().messaging;
    assert.ok(messaging);
    const status = reporter.ofType("status").at(-1);
    assert.ok(status?.type === "status" && status.nativeSession);
    let during: Promise<unknown> | undefined;
    reporter.native.onIdleProbe = () => { during ??= messaging.send(MESSAGE); };
    socket.emit("data", Buffer.from(encodeFrame({
      version: 1, type: "shutdown_request", instanceId: reporter.bootstrap.instanceId,
      generation: reporter.bootstrap.generation, token: reporter.bootstrap.token, requestId: randomUUID(),
      expectedSessionId: status.nativeSession.sessionId, expectedSessionEpoch: status.nativeSession.epoch,
    })));
    assert.ok(during, "the public idle probe re-entered the messaging client");
    assert.equal(await settled(during), "unavailable");
    assert.deepEqual(reporter.ofType("peer_send_request"), []);
    assert.equal(reporter.native.shutdowns, 1);
    await reporter.trigger("session_shutdown");
  });
});
