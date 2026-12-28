/**
 * #1060: a user's own Codex interrupt pauses subtask callbacks; it is not an outage.
 *
 * The fixture is isolated: the real `InstanceManager`, the real owned composite,
 * TUI relay, root facts, status observer, managed host lane and callback transport,
 * over an in-process loopback app-server. The provider launch, PTY, backend lease,
 * and managed owner are synthetic, so no provider, account, prompt, or worker runs.
 * The fixture speaks for the TUI: it starts turns, interrupts them, and continues.
 *
 * Every case here also runs on Windows.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";

import type { ManagedNativeEvent } from "../src/execution/wake-delivery";
import { observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type NativeCliLaunchDescriptor,
  type NativeInstanceView,
} from "../src/session-host/instances";
import {
  createNativeCallbackDeliveryHealth,
  nativeCallbackDeliveryStateOf,
  type NativeCallbackDeliveryHealthReport,
} from "../src/session-host/native-callback-delivery-health";
import {
  NATIVE_CALLBACK_USER_INTERRUPTED,
  nativeCallbackDeliveryCardValue,
  readNativeCallbackDelivery,
} from "../src/session-host/native-callback-delivery-state";
import type { OwnedCodexBackendLease, OwnedCodexBackendReady } from "../src/session-host/native-codex-backend";
import { createRelayedOwnedCodexBackendFactory } from "../src/session-host/native-codex-owned-composite";
import type { NativeCodexTuiRootCallbackFactsReader } from "../src/session-host/native-codex-tui-root-facts";
import { NATIVE_CODEX_TUI_RELAY_HELPER_REQUEST_ID_PREFIXES } from "../src/session-host/native-codex-tui-relay";
import { createNativeManagedHostLane, type NativeManagedHostLane } from "../src/session-host/native-managed-host-lane";
import { createNativeStatusObserverFactory } from "../src/session-host/native-observer-factory";
import type { NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";
import { parseRemoteSessionMetadata, toRemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import { createStatusBroker, type NativeReviewStatusBroker } from "../src/session-host/broker";
import { sessionHostStateDir } from "../src/session-host/roster-store";
import { SidebarController, type SidebarItem } from "../src/session-host/sidebar";
import { nativeCallbackDiagnosticRecord } from "../src/session-host/terminal-diagnostics";
import { waitFor } from "./helpers/background-controller-fixtures";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";
import { createHarness, ready, type MainTestDependencies } from "./helpers/session-host-main-harness";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/* ------------------------------------------------------------------------- *
 * The tracker                                                                *
 * ------------------------------------------------------------------------- */

const INTERRUPTED = Object.freeze({ reason: NATIVE_CALLBACK_USER_INTERRUPTED });
const LOST = Object.freeze({ reason: "facts-unavailable" });

function tracker() {
  const reports: NativeCallbackDeliveryHealthReport[] = [];
  let clock = 1_000_000;
  const health = createNativeCallbackDeliveryHealth({ report: (report) => reports.push(report), now: () => (clock += 1000) });
  health.arm();
  return { health, reports, card: () => reports.map(nativeCallbackDeliveryStateOf).filter((state) => state !== null).at(-1) };
}

test("#1060 tracker: a user interrupt pauses callbacks, counts the misses, and ends when the sender is current again", () => {
  const { health, reports, card } = tracker();
  health.noteUndelivered(INTERRUPTED, "task", "absent");
  health.noteUndelivered(INTERRUPTED, "watch", "absent");
  assert.deepEqual(reports.map((report) => report.kind), ["paused", "undelivered", "undelivered"]);
  assert.deepEqual(card(), { state: "paused", undelivered: 2 });
  const paused = health.modelNotice()!;
  assert.match(paused, /paused because the user interrupted it\. This is not a delivery failure\./);
  assert.match(paused, /2 task or Watch event\(s\) since then were not delivered and will not be resent\..* Use SubtasksInspect to see any result you missed\.$/);
  assert.doesNotMatch(paused, /degraded/);

  let reads = 0;
  health.recover(() => { reads += 1; return false; });
  assert.deepEqual(card(), { state: "paused", undelivered: 2 }, "still stopped: nothing changes");
  health.recover(() => { reads += 1; return true; });
  assert.equal(reports.at(-1)!.kind, "restored");
  assert.equal(card(), undefined, "the card line clears");
  health.recover(() => { reads += 1; return true; });
  assert.equal(reads, 2, "with no open episode the sender is not even read");
  assert.match(health.modelNotice()!, /work again\. While they were paused after the user's interrupt \(.+ to .+\), 2 task or Watch event\(s\) were not delivered and are not resent\. Use SubtasksInspect/);
  assert.equal(health.modelNotice(), undefined, "said once");
});

test("#1060 tracker: any other cause turns a pause into an outage that keeps its count, and an outage never becomes a pause", () => {
  const seen = tracker();
  seen.health.noteUndelivered(INTERRUPTED, "task", "absent");
  seen.health.observe(false, () => LOST);
  assert.deepEqual(seen.card(), { state: "degraded", undelivered: 1 }, "found by a tool call");
  assert.match(seen.health.modelNotice()!, /is degraded: .*\(reason: facts-unavailable\), and 1 task/);
  seen.health.noteUndelivered(INTERRUPTED, "task", "absent");
  assert.deepEqual(seen.card(), { state: "degraded", undelivered: 2 }, "a later interrupt does not hide the outage");

  const failed = tracker();
  failed.health.noteUndelivered(INTERRUPTED, "task", "absent");
  failed.health.noteUndelivered({ reason: "not-delivered-handshake" }, "task", "failed");
  assert.deepEqual(failed.reports.map((report) => report.kind), ["paused", "undelivered", "degraded", "undelivered"]);
  assert.deepEqual(failed.card(), { state: "degraded", undelivered: 2 });
  failed.health.recover(() => true);
  assert.deepEqual(failed.card(), { state: "degraded", undelivered: 2 }, "a current sender does not prove the transport recovered");
  failed.health.noteSent();
  assert.equal(failed.card(), undefined);
});

test("#1060 tracker: a report sink that re-checks the sender at once cannot close the outage a failed send is opening", () => {
  for (const pausedFirst of [false, true]) {
    const reports: NativeCallbackDeliveryHealthReport[] = [];
    let current = !pausedFirst;
    // Main's wiring: each report changes the row, and each row change re-checks it.
    const health = createNativeCallbackDeliveryHealth({
      report: (report) => { reports.push(report); health.recover(() => current); },
    });
    health.arm();
    if (pausedFirst) health.noteUndelivered(INTERRUPTED, "task", "absent");
    current = true;
    reports.length = 0;
    health.noteUndelivered({ reason: "not-delivered-handshake" }, "task", "failed");
    assert.deepEqual(reports.map((report) => report.kind), ["degraded", "undelivered"]);
    assert.deepEqual(nativeCallbackDeliveryStateOf(reports.at(-1)!), { state: "degraded", undelivered: pausedFirst ? 2 : 1 });
    assert.match(health.modelNotice()!, /is degraded: .*not-delivered-handshake/);
    health.noteSent();
    assert.equal(reports.at(-1)!.kind, "restored");
  }
});

test("#1060 tracker: a sender that comes back while a miss is being reported ends the episode after its count, not before", () => {
  const reports: NativeCallbackDeliveryHealthReport[] = [];
  const health = createNativeCallbackDeliveryHealth({ report: (report) => { reports.push(report); health.recover(() => true); } });
  health.arm();
  health.noteUndelivered(INTERRUPTED, "task", "absent");
  assert.deepEqual(reports.map((report) => report.kind), ["paused", "undelivered", "restored"]);
  assert.match(health.modelNotice()!, /1 task or Watch event\(s\) were not delivered/);

  // A re-check that cannot read the sender never escapes into the delivery path.
  const unread: NativeCallbackDeliveryHealthReport[] = [];
  const failing = createNativeCallbackDeliveryHealth({
    report: (report) => { unread.push(report); failing.recover(() => { throw new Error("unreadable sender"); }); },
  });
  failing.arm();
  failing.noteUndelivered(INTERRUPTED, "task", "absent");
  assert.deepEqual(unread.map((report) => report.kind), ["paused", "undelivered"], "the episode stays open");
});

test("#1060 tracker: an unread earlier pause is named as a pause, and as an outage once an outage is part of it", () => {
  const { health } = tracker();
  const missed = (loss: { readonly reason: string }) => {
    health.noteUndelivered(loss, "task", "absent");
    health.observe(true, () => loss);
  };
  missed(INTERRUPTED);
  missed(INTERRUPTED);
  health.noteUndelivered(INTERRUPTED, "task", "absent");
  assert.match(health.modelNotice()!, /Earlier pauses within .+ together missed 2 task/);
  health.observe(true, () => INTERRUPTED);
  missed(LOST);
  health.noteUndelivered(INTERRUPTED, "task", "absent");
  assert.match(health.modelNotice()!, /Earlier outages within .+ together missed 4 task/);
});

/* ------------------------------------------------------------------------- *
 * Diagnostics, card, and roster                                              *
 * ------------------------------------------------------------------------- */

test("#1060 diagnostics: a pause has its own record, and an outage that grew out of one keeps its count", () => {
  const at = Date.UTC(2026, 11, 1, 12, 0, 0);
  const iso = "2026-12-01T12:00:00.000Z";
  const paused = nativeCallbackDiagnosticRecord("codex", { kind: "paused", reason: NATIVE_CALLBACK_USER_INTERRUPTED, since: at }, () => at);
  assert.deepEqual([paused.messageId, paused.level, paused.callback], ["callback-paused", "info", { backend: "codex", reason: "user-interrupted", since: iso }]);
  const degraded = nativeCallbackDiagnosticRecord("codex", { kind: "degraded", reason: "facts-unavailable", since: at, undelivered: 2 }, () => at);
  assert.deepEqual([degraded.messageId, degraded.level, degraded.callback],
    ["callback-degraded", "warn", { backend: "codex", reason: "facts-unavailable", undelivered: 2, since: iso }]);
});

test("#1060 card: a pause says paused in the quiet role, never the red of an outage", () => {
  assert.deepEqual(readNativeCallbackDelivery({ state: "paused", undelivered: 2 }), { status: "valid", value: { state: "paused", undelivered: 2 } });
  assert.equal(nativeCallbackDeliveryCardValue({ state: "paused", undelivered: 0 }), "paused");
  assert.equal(nativeCallbackDeliveryCardValue({ state: "paused", undelivered: 10_000 }), "paused · 9999+ missed");
  const line = (state: "paused" | "degraded"): string => {
    const sidebar = new SidebarController({ workspaceBasePath: "/prg-callback-pause-missing", initialVisible: false, onAction: () => undefined });
    sidebar.updateItems([{
      id: "row-a", label: "Codex", backend: "codex", workspace: "/srv/app", agentDir: "", lifecycle: "alive", hasLiveProcess: true,
      busy: false, pendingInput: false, inputSurface: false, activeTasks: 0, activeShells: 0, activity: ["Ready"], nativeSession: null,
      callbackDelivery: { state, undelivered: 2 },
    } as SidebarItem]);
    return sidebar.renderRoster(35, 30).lines.find((entry) => entry.includes("callbacks "))!;
  };
  const plain = (value: string) => value.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
  assert.equal(plain(line("paused")), "  callbacks paused · 2 missed");
  assert.equal(plain(line("degraded")), "  callbacks down · 2 missed");
  const role = (value: string) => /callbacks (\x1b\[[0-9;]*m)/.exec(value)?.[1];
  assert.ok(role(line("paused")) !== undefined && role(line("degraded")) !== undefined);
  assert.notEqual(role(line("paused")), role(line("degraded")));
});

test("#1060 roster: a pause is sent as paused only where it was negotiated, and otherwise as the agreed degraded state", () => {
  const view = {
    id: "row-a", label: "Codex", backend: "codex", workspace: "/srv/app", agentDir: "/private", lifecycle: "alive", hasLiveProcess: true,
    busy: false, pendingInput: false, inputSurface: false, nativeSession: null, activity: ["Ready"], activeTasks: 0, activeShells: 0,
    callbackDelivery: { state: "paused", undelivered: 2 },
  } as unknown as NativeInstanceView;
  const sent = JSON.parse(JSON.stringify(toRemoteSessionMetadata(view, { callbackDelivery: true }))) as Record<string, unknown>;
  assert.deepEqual(sent.callbackDelivery, { state: "degraded", undelivered: 2 });
  assert.deepEqual(parseRemoteSessionMetadata(sent)?.callbackDelivery, { state: "degraded", undelivered: 2 });
  const negotiated = JSON.parse(JSON.stringify(toRemoteSessionMetadata(view, { callbackDelivery: true, callbackPause: true }))) as Record<string, unknown>;
  assert.deepEqual(parseRemoteSessionMetadata(negotiated)?.callbackDelivery, { state: "paused", undelivered: 2 });
  assert.equal("callbackDelivery" in toRemoteSessionMetadata(view, { callbackPause: true }), false, "it only widens the callback-health field");
});

/* ------------------------------------------------------------------------- *
 * Main's wiring                                                              *
 * ------------------------------------------------------------------------- */

test("#1060 main: every manager change of a row re-checks that row's callback delivery on the armed lane", async () => {
  // Short, so the broker's socket path fits the macOS limit.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-cbm-")));
  const [home, agentDir, socketRoot] = ["home", "agent", "s"].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [home, agentDir, socketRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(agentDir, "keybindings.json"), "{}");
  const rechecked: string[] = [];
  let broker: NativeReviewStatusBroker | undefined;
  const dependencies: MainTestDependencies = {
    createBroker: async () => (broker = await createStatusBroker({ socketRoot }) as NativeReviewStatusBroker),
    nativeCliHosting: () => ({
      targets: [{ id: "codex", backend: "codex", label: "Codex (default)" }],
      launch: async (backend, request) => ({ file: `/synthetic/${backend}`, args: [], env: { ...request.env }, cwd: request.workspace }),
    }),
    createSessionSetup: () => ({
      nativeSetup: true, nativeAgentDir: agentDir,
      profileRegistry: { prepare: () => { throw new Error("no session is prepared in this test"); } },
    }),
    createNativeManagedHostLane: () => ({
      status: "armed",
      host: {
        lane: {} as NativeManagedHostLane["lane"],
        drain: async () => ({ status: "clean" }),
        recheckCallbackDelivery: (rowId: string) => { rechecked.push(rowId); },
      },
    }),
  };
  const harness = createHarness({ env: { PATH: process.env.PATH, HOME: home } }, dependencies);
  try {
    const manager = await ready(harness);
    assert.equal(typeof manager.options.onChange, "function");
    rechecked.length = 0;
    manager.options.onChange!("row-a");
    manager.options.onChange!("row-b");
    assert.deepEqual(rechecked, ["row-a", "row-b"], "the changed row itself, at once");
  } finally {
    harness.signals.emit("SIGTERM");
    await harness.result;
    await broker?.dispose().catch(() => undefined); // Main already disposed it.
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

/* ------------------------------------------------------------------------- *
 * The isolated Codex fixture                                                 *
 * ------------------------------------------------------------------------- */

const VERSION = "0.171.0";
const THREAD = "019a0000-0000-7000-8000-000000001060";
const AUTH_ENV = "PI_REVIEW_GATE_TEST_CODEX_AUTH";
type Frame = Record<string, unknown>;

/** The callback transport's own requests: any of these is a write toward the conversation. */
const CALLBACK_WRITES: ReadonlySet<string> = new Set(["turn/steer", "thread/queue/add", "thread/queue/start"]);

interface Hooks { after(fn: () => void | Promise<void>): void }

class FakePty implements InstancePty {
  static #pid = 985_000;
  readonly pid = FakePty.#pid += 1;
  writes = 0;
  #exited = false;
  readonly #exits: ((event: { exitCode: number; signal?: number }) => void)[] = [];
  constructor(readonly descriptor: InstanceSpawnDescriptor) {}
  get cols(): number { return this.descriptor.cols; }
  get rows(): number { return this.descriptor.rows; }
  onData(): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exits.push(listener);
    return { dispose: () => undefined };
  }
  on(): void {}
  removeListener(): void {}
  write(): void { this.writes += 1; }
  resize(): void {}
  pause(): void {}
  resume(): void {}
  kill(): void {
    if (this.#exited) return;
    this.#exited = true;
    for (const listener of [...this.#exits]) listener({ exitCode: 0 });
  }
}

/** One Codex row whose TUI is played by the test, with a working callback sender. */
async function codexFixture(
  t: Hooks,
  wrapReader?: (reader: NativeCodexTuiRootCallbackFactsReader) => NativeCodexTuiRootCallbackFactsReader,
) {
  const disposers: Array<() => unknown> = [];
  const raw = mkdtempSync(join(tmpdir(), "prg-callback-pause-"));
  t.after(async () => {
    try {
      for (const dispose of disposers.reverse()) await dispose();
    } finally {
      rmSync(raw, { recursive: true, force: true, maxRetries: 5 });
      assert.equal(existsSync(raw), false, "the scratch is removed");
    }
  });
  const root = realpathSync(raw);
  const [agentDir, workspace, packageRoot] = ["agent", "workspace", "package"].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [agentDir, workspace, sessionHostStateDir(agentDir), join(packageRoot, "dist", "src", "session-host")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  for (const file of ["index.js", "session-host/reporter.js", "session-host/bootstrap-preload.js"]) {
    writeFileSync(join(packageRoot, "dist", "src", file), "// Synthetic fixture; never executed.\n");
  }
  const piExecutable = join(root, "mock-pi");
  writeFileSync(piExecutable, "// Synthetic inert fixture.\n", { mode: 0o755 });
  writeFileSync(join(agentDir, "review-gate.json"), JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: { fake: { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1" } } },
    execution: {
      maxWorkers: 1,
      workerResources: { default: { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  }));

  // The owned app-server.
  const token = `synthetic-${randomBytes(12).toString("hex")}`;
  const requests: string[] = [];
  const app: { initializeGate?: Promise<void>; refuseCallbacks?: boolean } = {};
  const sockets = new Set<WebSocket>();
  let tuiSocket: WebSocket | undefined;
  let turn = 0;
  const answer = (method: string, params: Frame): Frame => {
    switch (method) {
      case "initialize":
        return { result: { codexHome: "/synthetic", userAgent: `codex-tui/${VERSION} (synthetic)`, platformFamily: "unix" } };
      case "thread/start":
        return { result: { thread: { id: THREAD }, model: "gpt-5.4" } };
      case "turn/start":
        return { result: { turn: { id: `turn-${turn += 1}`, status: "inProgress" } } };
      case "turn/interrupt":
        return { result: {} };
      case "turn/steer":
        return { result: { turnId: params.expectedTurnId } };
      case "thread/read":
        return { result: { thread: { id: params.threadId, status: { type: "idle" }, cwd: workspace, name: null } } };
      case "thread/loaded/list":
        return { result: { data: [THREAD], nextCursor: null } };
      case "thread/list":
      case "thread/backgroundTerminals/list":
        return { result: { data: [], nextCursor: null } };
      default:
        return { error: { code: -32601, message: "method not found" } };
    }
  };
  const server = http.createServer((_request, response) => { response.writeHead(404).end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket as net.Socket, head, (client) => {
      sockets.add(client);
      client.on("close", () => sockets.delete(client));
      client.on("message", (data) => {
        const frame = JSON.parse(String(data)) as Frame;
        const method = String(frame.method);
        const params = (frame.params ?? {}) as Frame;
        const tui = (params.clientInfo as Frame | undefined)?.name === "codex-tui";
        if (tui) tuiSocket = client;
        requests.push(method);
        if (frame.id === undefined) return;
        if (method === "initialize" && !tui && app.refuseCallbacks === true) {
          client.terminate();
          return;
        }
        const reply = () => {
          if (client.readyState === client.OPEN) client.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...answer(method, params) }));
        };
        if (method === "initialize" && !tui && app.initializeGate !== undefined) void app.initializeGate.then(reply);
        else reply();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  disposers.push(async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const endpoint = `ws://127.0.0.1:${address.port}`;

  // The production lane over a synthetic owner that only answers Inspect.
  const endpoints = new Map<string, NativeMcpToolEndpoint>();
  const reports: NativeCallbackDeliveryHealthReport[] = [];
  const callbacks: ObservedEvent[] = [];
  t.after(observeApplicationEvents(event => {
    if (event.event.startsWith("callback.")) callbacks.push(event);
  }));
  let sink: ((event: ManagedNativeEvent) => void | Promise<void>) | undefined;
  let manager: InstanceManager | undefined;
  let lane: NativeManagedHostLane | undefined;
  const bootstrap = (instanceId: string, backend: string) => ({
    socketPath: `/synthetic/${instanceId}.sock`, generation: randomUUID(), instanceId, backend, token: randomBytes(32).toString("hex"),
  });
  const armed = createNativeManagedHostLane({
    platform: process.platform,
    broker: {
      register() { throw new Error("unused"); },
      registerNativeHookSource() { throw new Error("unused"); },
      registerNativeMcpSource: (instanceId: string, backend: string, tools: NativeMcpToolEndpoint) => {
        endpoints.set(instanceId, tools);
        return { bootstrap: { version: 1, type: "native_mcp_bootstrap", ...bootstrap(instanceId, backend) }, release: () => undefined };
      },
      async dispose() {},
    },
    ownedAgentDir: agentDir,
    resolveSlotId: () => "slot-1",
    settings: { env: {}, agentDir },
    pi: { executable: "/synthetic/pi/dist/cli.js", version: "9.9.9", launchArgs: ["--offline"] },
    // Main's wiring: the sender, its loss label, and the card.
    codexCallback: {
      senderFor: (rowId) => manager?.nativeCodexCallbackSender(rowId),
      lossFor: (rowId) => manager?.nativeCodexCallbackSenderLoss(rowId),
    },
    onCallbackDelivery: ({ rowId, report }) => {
      reports.push(report);
      const state = nativeCallbackDeliveryStateOf(report);
      if (state !== null) manager?.setNativeCallbackDelivery(rowId, state);
    },
    testHooks: {
      ceiling: {
        loadSdk: () => ({
          parseArgs: () => ({ offline: true }),
          createReadToolDefinition: () => ({ name: "read", description: "Read files." }),
          createBashToolDefinition: () => ({ name: "bash", description: "Execute a command." }),
        }),
        nativePowerShellSupported: () => false,
      } as never,
      readOrCreateServerName: () => ({ status: "created" as const, serverName: `pi_review_gate_${"1060".repeat(8)}` as never }),
      createOwner: (options) => {
        sink = options.nativeEventSink;
        return {
          delegate: { listTools: async () => [], callTool: async () => ({ content: [{ type: "text", text: "inspected" }], isError: false }) },
          prepare: async () => ({ status: "ready", manager: { shutdown: async () => undefined, detach: async () => undefined } }) as never,
        };
      },
    },
  });
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") throw new Error("unreachable");
  lane = armed.host;
  disposers.push(() => armed.host.drain());

  // The real composite and relay over a synthetic backend lease.
  let lease: OwnedCodexBackendLease | undefined;
  let stopped = false;
  let settle: () => void = () => undefined;
  const settlement = new Promise((resolve) => {
    settle = () => resolve({ status: "settled", child: "exited", code: 0, signal: null, stdout: "ended", stderr: "ended" });
  });
  const relayed = createRelayedOwnedCodexBackendFactory({
    backend: ({ identity }) => ({
      identity,
      readiness: Promise.resolve({
        endpoint,
        readObserverBearer: () => token,
        createTuiConnection: () => ({
          endpoint, args: ["--remote", endpoint, "--remote-auth-token-env", AUTH_ENV], env: { PATH: "/synthetic/bin", [AUTH_ENV]: token },
        }),
      }),
      settlement,
      status: () => ({ identity: { ...identity }, phase: stopped ? "stopping" : "ready", ready: true, settled: false, stopRequested: stopped, exitObserved: false }),
      requestStop: () => { stopped = true; },
    }) as unknown as OwnedCodexBackendLease,
    preAttachCensus: () => ({ threadIds: Promise.resolve([]), closed: Promise.resolve(), restoredThread: Promise.resolve(false) }),
  });
  const ptys: FakePty[] = [];
  const owned = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: { register() { throw new Error("no Pi child in this test"); } },
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    // Main's wiring: every row change re-checks that row's open episode.
    onChange: (id) => { if (id !== undefined) lane?.recheckCallbackDelivery?.(id); },
    nativeCliLaunch: (backend, launch) => ({
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: launch.workspace,
      nativeMcp: {
        mcp: "prepared", backend, route: "codex-owned-backend-config", placement: "codex-owned-backend", serverName: launch.nativeMcp?.serverName, args: [],
        lease: { root: "/synthetic/mcp-root", bootstrapFile: "/synthetic/mcp-root/bootstrap.json", cleanup: async () => ({ removed: true }) },
      },
      ownedCodex: {
        backendEnv: { PATH: "/synthetic/bin" },
        renderBackend: (args: readonly string[], env: NodeJS.ProcessEnv) => ({ file: "/synthetic/bin/codex", args: ["app-server", ...args], env, cwd: launch.workspace }),
        renderTui: (connection: { args: readonly string[]; env: object }) => ({ file: "/synthetic/bin/codex", args: ["--interactive", ...connection.args], env: { ...connection.env }, cwd: launch.workspace }),
      },
      codexCallbackCompatibility: Object.freeze({ compatibility: "verified", version: VERSION }),
    }) as unknown as NativeCliLaunchDescriptor,
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend) => ({ bootstrap: { version: 1, ...bootstrap(instanceId, backend) } as never, release: () => undefined }),
    },
    nativeStatusObserverFactory: createNativeStatusObserverFactory({ ownedCodexBackend: true }),
    nativeMcpLane: { ...armed.host.lane, codexContinuity: true },
    ownedCodexBackendFactory: (request) => {
      const real = relayed(request);
      lease = real;
      return wrapReader === undefined ? real : {
        identity: real.identity,
        settlement: real.settlement,
        status: () => real.status(),
        requestStop: () => real.requestStop(),
        readiness: real.readiness.then((ready) => ({ ...ready, tuiRootCallbackFacts: wrapReader(ready.tuiRootCallbackFacts!) })),
      };
    },
    nativeCodexCallback: true,
    ptyFactory: (descriptor) => {
      const pty = new FakePty(descriptor);
      ptys.push(pty);
      return pty;
    },
  });
  manager = owned;
  disposers.push(async () => {
    settle();
    await disposeInstanceManager(owned);
  });

  const id = await owned.create({ workspace, backend: "codex" } as CreateInstanceOptions);
  const ready: OwnedCodexBackendReady = await lease!.readiness;
  const tui = new WebSocket(`${ready.createTuiConnection().endpoint}/rpc`, { headers: { Authorization: `Bearer ${token}` } });
  disposers.push(() => tui.terminate());
  await once(tui, "open", { signal: AbortSignal.timeout(8000) });
  let requestId = 0;
  const rpc = async (method: string, params: Frame, named?: string): Promise<Frame> => {
    const own = named ?? (requestId += 1);
    const reply = new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => { tui.off("message", listen); reject(new Error(`no reply to ${method}`)); }, 8000);
      const listen = (data: unknown): void => {
        const frame = JSON.parse(String(data)) as Frame;
        if (frame.id !== own) return;
        clearTimeout(timer);
        tui.off("message", listen);
        resolve(frame);
      };
      tui.on("message", listen);
    });
    tui.send(JSON.stringify({ jsonrpc: "2.0", id: own, method, params }));
    return reply;
  };
  const facts = () => ready.tuiRootCallbackFacts!.callbackFacts();
  const startTurn = () => rpc("turn/start", { threadId: THREAD, input: [] });
  const endTurn = async (status: string): Promise<void> => {
    tuiSocket!.send(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: `turn-${turn}`, status, items: [] } } }));
    await waitFor(() => facts()?.activity.state === "idle", 8000);
  };
  const inspect = async (): Promise<string[]> => {
    const result = await endpoints.get(id)!.callTool({ name: "SubtasksInspect", arguments: {}, threadId: THREAD, signal: new AbortController().signal });
    assert.equal(result?.isError, false, JSON.stringify(result));
    return result!.content.map((item) => String(item.text));
  };

  await rpc("initialize", { clientInfo: { name: "codex-tui", version: VERSION }, capabilities: { requiredHumanApproval: true } });
  await rpc("thread/start", {});
  await startTurn();
  await waitFor(() => owned.hasProvedNativeConversation(id), 8000);
  assert.deepEqual(await inspect(), ["inspected"], "a working sender adds no notice");
  assert.ok(owned.nativeCodexCallbackSender(id));
  assert.ok(sink);
  const send = sink;

  return {
    manager: owned, id, app, tui, reports, callbacks, startTurn, endTurn, inspect, facts,
    /** Press Esc: the TUI's own interrupt request, then the provider's interrupted terminal. */
    interrupt: async (id?: string) => {
      await rpc("turn/interrupt", { threadId: THREAD, turnId: `turn-${turn}` }, id);
      await endTurn("interrupted");
    },
    deliver: async (content: string) => send(Object.freeze({
      customType: "pi-review-subtask-event", kind: "completion", executionId: "exec-1", taskId: "task-1", state: "landed",
      content, diagnostic: undefined, delivery: { deliverAs: "steer" as const, triggerTurn: true },
    }) as ManagedNativeEvent),
    card: () => owned.list().find((view) => view.id === id)?.callbackDelivery,
    loss: () => owned.nativeCodexCallbackSenderLoss(id)?.reason,
    writes: () => requests.filter((method) => CALLBACK_WRITES.has(method)),
    requests,
    ptyWrites: () => ptys.reduce((sum, pty) => sum + pty.writes, 0),
  };
}

const quiet = () => new Promise<void>((resolve) => setTimeout(resolve, 250));

test("#1060 Codex fixture: two results missed after Esc show a pause, continuing clears it with no tool call, and nothing is woken or replayed", async (t) => {
  const codex = await codexFixture(t);
  await codex.interrupt();
  assert.equal(codex.loss(), NATIVE_CALLBACK_USER_INTERRUPTED);
  assert.equal(codex.card(), undefined, "an interrupt with nothing missed shows nothing");

  const before = codex.requests.length;
  await assert.rejects(codex.deliver("first result"), /no current verified callback sender/);
  await assert.rejects(codex.deliver("second result"), /no current verified callback sender/);
  assert.deepEqual(codex.card(), { state: "paused", undelivered: 2 });
  assert.deepEqual(codex.reports.map((report) => report.kind), ["paused", "undelivered", "undelivered"]);
  await quiet();
  assert.deepEqual(codex.writes(), [], "the stopped conversation is never woken");
  assert.equal(codex.requests.slice(before).includes("initialize"), false, "no callback connection is even opened");

  // The user continues. The card clears from the row's own change, before any managed call.
  await codex.startTurn();
  await waitFor(() => codex.card() === undefined, 4000);
  assert.equal(codex.reports.at(-1)!.kind, "restored");
  await quiet();
  assert.deepEqual(codex.writes(), [], "continuing replays neither missed result");
  const episode = codex.callbacks.filter(event => event.event === "callback.recovery");
  assert.deepEqual(episode.map(event => [event.previous, event.current, event.outcome, event.reason, event.level]), [
    ["connected", "paused", "paused", "user-interrupted", "info"],
    ["paused", "connected", "recovered", "recovery", "info"],
  ]);
  assert.ok(episode[0].correlationId);
  assert.equal(episode[0].correlationId, episode[1].correlationId);
  assert.equal(episode[1].missed, 2);
  assert.deepEqual(codex.callbacks.filter(event => event.event === "callback.missed").map(event => event.reason),
    ["user-interrupted", "user-interrupted"]);

  const [result, notice, ...rest] = await codex.inspect();
  assert.equal(result, "inspected");
  assert.match(notice!, /paused after the user's interrupt .+, 2 task or Watch event\(s\) were not delivered and are not resent\. Use SubtasksInspect/);
  assert.deepEqual(rest, []);
  assert.deepEqual(await codex.inspect(), ["inspected"], "the notice is given once");

  await codex.deliver("a new result");
  assert.deepEqual(codex.writes(), ["turn/steer"], "only the new event is sent, once");
  assert.equal(codex.ptyWrites(), 0);
});

test("#1060 Codex fixture: a stop nobody proved the user asked for stays an outage", async (t) => {
  const codex = await codexFixture(t);
  await codex.endTurn("interrupted");
  assert.equal(codex.loss(), "turn-interrupted", "the terminal alone does not say who stopped it");
  await assert.rejects(codex.deliver("missed"), /no current verified callback sender/);
  assert.deepEqual(codex.card(), { state: "degraded", undelivered: 1 });

  await codex.startTurn();
  await waitFor(() => codex.card() === undefined, 4000);
  await codex.endTurn("failed");
  assert.equal(codex.loss(), "stop-unknown");
  await assert.rejects(codex.deliver("missed"), /no current verified callback sender/);
  assert.deepEqual(codex.card(), { state: "degraded", undelivered: 1 });
  assert.deepEqual(codex.callbacks.filter(event => event.event === "callback.recovery" && event.current !== "connected")
    .map(event => [event.current, event.reason]), [["disconnected", "turn-interrupted"], ["disconnected", "stop-unknown"]]);
  assert.deepEqual(codex.writes(), []);
});

test("#1060 Codex fixture: a failed send from a working sender stays down and is told to the model until a send succeeds", async (t) => {
  const codex = await codexFixture(t);
  codex.app.refuseCallbacks = true;
  await assert.rejects(codex.deliver("refused"));
  assert.deepEqual(codex.reports.map((report) => report.kind), ["degraded", "undelivered"]);
  assert.deepEqual(codex.card(), { state: "degraded", undelivered: 1 });
  assert.equal(codex.loss(), undefined, "the sender itself is still current");
  assert.match((await codex.inspect())[1]!, /is degraded/);
  assert.deepEqual(codex.card(), { state: "degraded", undelivered: 1 }, "a current sender alone does not clear it");
  codex.app.refuseCallbacks = false;
  await codex.deliver("a new result");
  assert.equal(codex.card(), undefined);
  assert.deepEqual(codex.writes(), ["turn/steer"], "the refused event is not replayed");
});

test("#1060 Codex fixture: a helper's interrupt is not taken for the user's", async (t) => {
  const codex = await codexFixture(t);
  await codex.interrupt(`${NATIVE_CODEX_TUI_RELAY_HELPER_REQUEST_ID_PREFIXES[0]}1`);
  assert.equal(codex.loss(), "turn-interrupted");
  await assert.rejects(codex.deliver("missed"), /no current verified callback sender/);
  assert.deepEqual(codex.card(), { state: "degraded", undelivered: 1 });
  assert.deepEqual(codex.writes(), []);
});

test("#1060 Codex fixture: a sender that is really gone is an outage, also when the user had interrupted first", async (t) => {
  const codex = await codexFixture(t);
  await codex.interrupt();
  await assert.rejects(codex.deliver("missed while paused"), /no current verified callback sender/);
  assert.deepEqual(codex.card(), { state: "paused", undelivered: 1 });

  codex.tui.terminate();
  await waitFor(() => codex.facts() === null, 8000);
  assert.notEqual(codex.loss(), NATIVE_CALLBACK_USER_INTERRUPTED);
  await assert.rejects(codex.deliver("missed while gone"), /nothing was sent/);
  const last = codex.reports.slice(-2);
  assert.deepEqual(last.map((report) => report.kind), ["degraded", "undelivered"]);
  assert.deepEqual(last.map(nativeCallbackDeliveryStateOf), [{ state: "degraded", undelivered: 1 }, { state: "degraded", undelivered: 2 }]);
  const episode = codex.callbacks.filter(event => event.event === "callback.recovery");
  assert.deepEqual(episode.map(event => [event.previous, event.current]), [["connected", "paused"], ["paused", "disconnected"]]);
  assert.equal(episode[1].missed, 1);
  assert.equal(episode[0].correlationId, episode[1].correlationId);
  assert.deepEqual(codex.writes(), []);
});

test("#1060 Codex fixture: Esc while a callback is connecting is the same pause and clears the same way", async (t) => {
  const codex = await codexFixture(t);
  let open: () => void = () => undefined;
  codex.app.initializeGate = new Promise<void>((resolve) => { open = resolve; });
  const connecting = codex.requests.filter((method) => method === "initialize").length;
  const attempt = assert.rejects(codex.deliver("interrupted in flight"), /user interrupted the Codex conversation before the callback was written/);
  await waitFor(() => codex.requests.filter((method) => method === "initialize").length > connecting, 8000);
  await codex.interrupt();
  open();
  await attempt;
  assert.deepEqual(codex.card(), { state: "paused", undelivered: 1 });
  assert.deepEqual(codex.callbacks.filter(event => event.event === "callback.missed")
    .map(event => [event.outcome, event.reason]), [["missed", "user-interrupted"]]);
  assert.deepEqual(codex.writes(), []);
  await codex.startTurn();
  await waitFor(() => codex.card() === undefined, 4000);
  assert.deepEqual(codex.writes(), [], "never replayed");
});

test("#796 Codex fixture: a sender and its loss label name the same first failing callback proof, read in one order from the lease's own reader", async (t) => {
  type Reader = NativeCodexTuiRootCallbackFactsReader;
  const reads: string[] = [];
  let answers: Partial<Pick<Reader, "callbackFacts" | "callbackServerInput" | "callbackUserInterrupt">> = {};
  const codex = await codexFixture(t, (real) => {
    const reader: Reader = {
      ...real,
      callbackFacts() {
        assert.equal(this, reader, "read on the lease's own reader");
        reads.push("facts");
        return (answers.callbackFacts ?? real.callbackFacts)();
      },
      callbackServerInput() {
        assert.equal(this, reader, "read on the lease's own reader");
        reads.push("input");
        return (answers.callbackServerInput ?? real.callbackServerInput!)();
      },
      callbackUserInterrupt() {
        assert.equal(this, reader, "read on the lease's own reader");
        reads.push("interrupt");
        return (answers.callbackUserInterrupt ?? real.callbackUserInterrupt!)();
      },
    };
    return reader;
  });
  const sender = codex.manager.nativeCodexCallbackSender(codex.id)!;
  const root = codex.facts()!;
  const { threadId, runId } = root;
  const fail = (): never => { throw new Error("unreadable"); };
  const input = (serverInput: "none" | "pending" | "unknown", over = {}) => () => ({ threadId, runId, serverInput, ...over });
  const facts = (over: object) => () => ({ ...root, ...over });
  const stopped = facts({ userStop: "stopped" });

  const gate = ["facts", "input"];
  const cases: readonly (readonly [string, typeof answers, string | undefined, readonly string[]])[] = [
    ["current", {}, undefined, gate],
    ["facts throw", { callbackFacts: fail }, "facts-unavailable", ["facts"]],
    ["no facts", { callbackFacts: () => null }, "facts-unavailable", ["facts"]],
    ["another root", { callbackFacts: facts({ threadId: "another" }), callbackServerInput: fail }, "facts-thread-mismatch", ["facts"]],
    ["input throws", { callbackServerInput: fail }, "server-input-pending", gate],
    ["no input proof", { callbackServerInput: () => null }, "server-input-pending", gate],
    ["input of another root", { callbackServerInput: input("none", { threadId: "another" }) }, "server-input-pending", gate],
    ["input of another generation", { callbackServerInput: input("none", { runId: "another" }) }, "server-input-pending", gate],
    ["input unknown", { callbackServerInput: input("unknown") }, "server-input-pending", gate],
    ["input before a stop", { callbackFacts: stopped, callbackServerInput: input("pending") }, "server-input-pending", gate],
    ["another generation before activity", {
      callbackFacts: facts({ runId: "another", activity: { state: "unknown" } }), callbackServerInput: input("none", { runId: "another" }),
    }, "connection-changed", gate],
    ["activity before a stop", { callbackFacts: facts({ activity: { state: "unknown" }, userStop: "stopped" }) }, "activity-unknown", gate],
    ["stop unknown", { callbackFacts: facts({ userStop: "unknown" }) }, "stop-unknown", gate],
    ["stop unproved", { callbackFacts: stopped, callbackUserInterrupt: () => null }, "turn-interrupted", [...gate, "interrupt"]],
    ["interrupt throws", { callbackFacts: stopped, callbackUserInterrupt: fail }, "turn-interrupted", [...gate, "interrupt"]],
    ["interrupt of another generation", { callbackFacts: stopped, callbackUserInterrupt: () => ({ threadId, runId: "another" }) },
      "turn-interrupted", [...gate, "interrupt"]],
    ["interrupt of this root", { callbackFacts: stopped, callbackUserInterrupt: () => ({ threadId, runId }) },
      NATIVE_CALLBACK_USER_INTERRUPTED, [...gate, "interrupt"]],
    ["current again", {}, undefined, gate],
  ];
  for (const [name, next, reason, order] of cases) {
    answers = next;
    reads.length = 0;
    assert.equal(sender.isCurrent(), reason === undefined, name);
    assert.deepEqual(reads, order, `${name}: one fresh read per proof, in order`);
    reads.length = 0;
    assert.equal(codex.loss(), reason, name);
    // The label stops at a shared root proof; past those it asks the sender's own gates afresh.
    const past = reason !== "facts-unavailable" && reason !== "facts-thread-mismatch" && reason !== "server-input-pending";
    assert.deepEqual(reads, past ? [...gate, ...order] : order, `${name}: the label's reads`);
    assert.equal(codex.manager.nativeCodexCallbackSender(codex.id), reason === undefined ? sender : undefined, name);
  }
  assert.deepEqual(codex.writes(), []);
});
