/**
 * #682: canonical managed completion of an admitted native Claude task reaches
 * THAT exact run's own Claude inbox sender through the production sidebar lane
 * glue (`createNativeManagedHostLane` with its `claudeInbox` accessor).
 *
 * EVIDENCE SCOPE: the end-to-end tests drive the REAL `InstanceManager` (with
 * the `nativeClaudeInbox` opt-in), the real composed lane, the real custody,
 * owner, restore, association store, no-Pi `ExecutionToolManager`, controller,
 * `WakeDelivery`, and the real `sendClaudeInboxMessage`, through the MCP
 * endpoint the manager registers. Only the provider launch (which answers the
 * compatibility receipt), the PTY, the hook registrar, and the observer are
 * synthetic; the "Claude inbox" is a test-owned listening Unix socket in a
 * private directory that records the frames it receives. The admitted task runs
 * a deterministic external fake executor that lands one file in a scratch Git
 * workspace. No provider binary, prompt, relay, or peer is involved. The
 * lane-level tests capture the sink the lane hands each owner and exercise its
 * refusals directly with hand-built runs. Every root, server, manager, and
 * custody is removed or drained on every exit.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { Duplex } from "node:stream";
import { join } from "node:path";
import test from "node:test";

import type { ExecutionToolManager } from "../src/execution/tool";
import type { ManagedNativeEvent } from "../src/execution/wake-delivery";
import type { NativeHookSourceHandlers, NativeMcpRegistration } from "../src/session-host/broker";
import {
  __test as instancesTest,
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type NativeClaudeInboxSender,
  type NativeCliLaunchDescriptor,
  type NativeMcpLaneContext,
  type NativeMcpLaneRunScope,
  type NativeReviewLaneOwner,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
} from "../src/session-host/instances";
import {
  CLAUDE_INBOX_SOCKET_ENV,
  CLAUDE_INBOX_TOKEN_ENV,
  selectClaudeInboxAnnouncement,
} from "../src/session-host/native-claude-inbox-announcement";
import {
  CLAUDE_INBOX_MAX_SOCKET_PATH_BYTES,
  createClaudeInboxSendCapability,
  setClaudeInboxConnectorForTests,
} from "../src/session-host/native-claude-inbox-delivery";
import {
  createNativeManagedConversationOwner,
  type NativeManagedConversationOwnerOptions,
} from "../src/session-host/native-managed-conversation-owner";
import { createNativeManagedHostLane, type NativeManagedHostLaneInput } from "../src/session-host/native-managed-host-lane";
import { nativeHookMonotonicMs, type NativeHookEvent } from "../src/session-host/native-hook-protocol";
import { createNativeStatusObserver } from "../src/session-host/native-observer-factory";
import type { NativeMcpLaunchOutcome } from "../src/session-host/native-mcp-launch-prep";
import { formatManagedPrompt, isManagedPrompt } from "../src/session-host/native-managed-prompt";
import type { NativeReviewSourceHandlers } from "../src/session-host/broker";
import type { NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";
import { localPeerFixture } from "./session-peer-fixture";
import { isSessionPeerListing } from "../src/session-host/session-peer";
import { sessionHostStateDir } from "../src/session-host/roster-store";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { initGitRepo, waitFor } from "./helpers/background-controller-fixtures";
import { queuedTask } from "./managed-tool-fixtures";

const SUPPORTED_CLAUDE = "2.1.330";
const SESSION_A = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const SESSION_B = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";
const PI_FILE = "/synthetic/pi/dist/cli.js";
const linuxOnly = { skip: process.platform !== "linux" ? "the Claude inbox endpoint is supported on Linux only" : false };

const CEILING = Object.freeze({
  loadSdk: () => ({
    parseArgs: () => ({ offline: true }),
    createReadToolDefinition: () => ({ name: "read", description: "Read files." }),
    createBashToolDefinition: () => ({ name: "bash", description: "Execute a command." }),
  }),
  nativePowerShellSupported: () => false,
});

const text = (result: { readonly content: readonly Record<string, unknown>[] } | undefined) =>
  String(result?.content.map((item) => item.text).join("\n"));
const settle = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------------- *
 * Owned scratch                                                              *
 * ------------------------------------------------------------------------- */

interface Scratch {
  /** Owned root for state, workspace, settings, executor, and controller artifacts. */
  readonly root: string;
  /** Short private root for the synthetic inbox sockets (portable Unix path bound). */
  readonly sockets: string;
  readonly agentDir: string;
  readonly home: string;
  readonly workspace: string;
  readonly release: string;
  /**
   * Register a disposer at once, right after the resource it releases exists.
   * Disposers run in reverse order before the roots are removed, on every exit.
   */
  defer(dispose: () => unknown): void;
}

interface TestHooks { after(fn: () => void | Promise<void>): void }

/**
 * One owned scratch per test. Its cleanup is registered BEFORE any fallible
 * setup and tracks each root as it is created, so a partial setup is removed
 * too. The real controller places artifacts under the platform temp directory,
 * so it points inside the root until removal.
 */
function ownedScratch(t: TestHooks): Scratch {
  const created: string[] = [];
  const disposers: Array<() => unknown> = [];
  const tempVars = ["TMPDIR", "TMP", "TEMP"] as const;
  let original: Array<string | undefined> | undefined;
  t.after(async () => {
    try {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          await dispose();
        } catch {
          // Every later disposer and the root removal still run.
        }
      }
    } finally {
      if (original !== undefined) {
        for (const [index, key] of tempVars.entries()) {
          const value = original[index];
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      for (const dir of created) rmSync(dir, { recursive: true, force: true });
      assert.equal(created.some((dir) => existsSync(dir)), false, "the scratch is removed immediately");
    }
  });
  const createdRoot = (prefix: string): string => {
    const raw = mkdtempSync(join(tmpdir(), prefix));
    created.push(raw);
    return realpathSync(raw);
  };
  const sockets = createdRoot("pmc-");
  const root = createdRoot("prg-native-managed-claude-delivery-");
  const agentDir = join(root, "agent");
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const artifacts = join(root, "artifacts");
  for (const dir of [agentDir, home, workspace, artifacts]) mkdirSync(dir, { mode: 0o700 });
  mkdirSync(sessionHostStateDir(agentDir), { mode: 0o700 });
  original = tempVars.map((key) => process.env[key]);
  for (const key of tempVars) process.env[key] = artifacts;
  return {
    root, sockets, agentDir, home, workspace, release: join(root, "release"),
    defer: (dispose) => { disposers.push(dispose); },
  };
}

/** The one line every gated worker written here starts with: it publishes its own pid
 *  outside the workspace by atomic rename, so the file's existence means the write
 *  finished and the invocation that owns the child can prove that child settled. */
const pidReceipt = (scratch: Scratch): string => {
  const receipt = join(scratch.root, "worker.pid");
  const temp = `${receipt}.tmp`;
  return `fs.writeFileSync(${JSON.stringify(temp)},String(process.pid));`
    + `fs.renameSync(${JSON.stringify(temp)},${JSON.stringify(receipt)});`;
};

/** Saved settings whose only worker is a fake executor that lands one file once `release` exists. */
function writeLandingSettings(scratch: Scratch, gated: boolean): void {
  const executor = join(scratch.root, "executor.cjs");
  writeFileSync(executor, [
    "#!/usr/bin/env node",
    "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
    pidReceipt(scratch),
    `const release=${JSON.stringify(scratch.release)};const gated=${gated};`,
    "const finish=()=>{fs.writeFileSync('landed.txt','landed\\n');",
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));",
    "console.log(JSON.stringify({type:'assistant',text:'completed requested edit'}));};",
    "if(!gated){finish();return;}",
    "const poll=setInterval(()=>{if(fs.existsSync(release)){clearInterval(poll);finish();}},20);",
    "});",
  ].join("\n"), "utf8");
  chmodSync(executor, 0o755);
  writeFileSync(join(scratch.agentDir, "review-gate.json"), JSON.stringify({
    enabled: true,
    executorTimeoutMs: 120_000,
    review: { activeReviewers: [] },
    externalAgents: { fake: { adapter: "run-as-binary", command: executor, execution: { protocol: "pi-review-executor-jsonl-v1" } } },
    execution: {
      // Isolate completion delivery from the binary worker's capability notice.
      workerMessages: false,
      maxWorkers: 1,
      workerResources: { default: { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  }));
}

/* ------------------------------------------------------------------------- *
 * Synthetic owned inbox                                                      *
 * ------------------------------------------------------------------------- */

interface Inbox {
  readonly path: string;
  readonly token: string;
  /** Frames received per connection, parsed from NDJSON once the peer ends. */
  readonly connections: Array<readonly Record<string, unknown>[]>;
  readonly opened: () => number;
  readonly listening: () => boolean;
  close(): Promise<void>;
}

/** Listen on one synthetic inbox; its close is deferred the moment it listens. */
async function listenInbox(scratch: Scratch, name: string, path: string = join(scratch.sockets, `${name}.sock`)): Promise<Inbox> {
  assert.ok(Buffer.byteLength(path) <= CLAUDE_INBOX_MAX_SOCKET_PATH_BYTES, "the synthetic socket path fits the Unix bound");
  const connections: Array<readonly Record<string, unknown>[]> = [];
  let opened = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    opened += 1;
    sockets.add(socket);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    socket.on("end", () => {
      const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter((line) => line !== "");
      connections.push(lines.map((line) => JSON.parse(line) as Record<string, unknown>));
      socket.end();
    });
  });
  const close = (): Promise<void> => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  scratch.defer(close);
  return {
    path,
    token: `tok-${randomBytes(24).toString("hex")}`,
    connections,
    opened: () => opened,
    listening: () => server.listening,
    close,
  };
}

/* ------------------------------------------------------------------------- *
 * Real manager harness                                                       *
 * ------------------------------------------------------------------------- */

class SyntheticPty implements InstancePty {
  static #nextPid = 970_000;
  readonly pid: number;
  cols: number;
  rows: number;
  #exited = false;
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];
  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = SyntheticPty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
  }
  onData(): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => undefined };
  }
  on(): void {}
  removeListener(): void {}
  write(): void {}
  resize(): void {}
  pause(): void {}
  resume(): void {}
  kill(signal?: string): void {
    if (this.#exited || (signal ?? "SIGHUP") !== "SIGTERM") return;
    this.#exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode: 0, signal: 15 });
  }
}

/**
 * Accepts identity like the real Claude observer: a root SessionStart in the row's
 * workspace proves its session, and a root SessionEnd(reason=clear) of that bound
 * session withdraws it.
 */
class SyntheticClaudeObserver implements NativeStatusObserver {
  #bound: string | undefined;
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(event: NativeHookEvent): void {
    if (event.hook_event_name === "SessionStart" && event.agent_id === undefined
      && typeof event.session_id === "string" && event.cwd === this.context.workspace) {
      this.#bound = event.session_id;
      this.context.emitConversationIdentity?.(event.session_id);
    } else if (event.hook_event_name === "SessionEnd" && event.agent_id === undefined
      && event.reason === "clear" && event.session_id !== undefined && event.session_id === this.#bound) {
      this.#bound = undefined;
      this.context.emitConversationIdentity?.(null);
    } else if (event.hook_event_name === "PreToolUse" && event.agent_id === undefined
      && this.#bound !== undefined && event.session_id === this.#bound
      && typeof event.tool_use_id === "string" && typeof event.tool_name === "string") {
      // The real observer's positive verdict for current root tool work.
      this.context.emitRootToolRequest?.(this.#bound, event.tool_use_id, event.tool_name);
    }
  }
  acceptFailure(): void {}
  dispose(): void {}
}

interface Harness {
  readonly manager: InstanceManager;
  readonly endpoints: Map<string, NativeMcpToolEndpoint>;
  readonly slots: Map<string, string>;
  readonly owners: { created: NativeManagedConversationOwnerOptions[]; managers: ExecutionToolManager[] };
  /** Every attempt of the lane's real sink and how it settled (the owner has no notify). */
  readonly sinkCalls: Array<{ readonly kind: string; outcome?: string }>;
  /** What each launch asked its provider for (inbox compatibility and its MCP scope). */
  readonly providerCalls: Array<{ readonly compatibility: boolean; readonly requiresMcp: boolean; readonly mcp: boolean }>;
  /**
   * Every row redraw the manager requested through its OWN `onChange`, in order, with
   * the task count the host would cache for it (the same projection Main reads).
   */
  readonly redraws: Array<{ readonly id: string; readonly activeTasks: number | null }>;
  /** One row's synthetic status observer, used to state what its provider harness reports. */
  readonly observers: Map<string, NativeStatusObserverContext>;
  /** The managed MCP setup of the NEXT launches: prepared, unavailable at the provider, or never registered. */
  setMcp(mode: "prepared" | "unavailable" | "unregistered"): void;
  createClaude(): Promise<string>;
  /** Root SessionStart then the same dispatch's announcement, as the broker delivers them. */
  bindInbox(rowId: string, session: string, inbox: Inbox, source?: "startup" | "resume"): Promise<NativeClaudeInboxSender>;
  /** The same delivery, for a run that must bind nothing: how many bind attempts started. */
  refusedBind(rowId: string, session: string, inbox: Inbox): Promise<number>;
  revokeConversation(rowId: string, session: string): void;
  /** The armed lane's stable MCP server name. */
  readonly serverName: string;
  /** One authenticated hook event, as the broker delivers it for that row. */
  deliverHook(rowId: string, event: NativeHookEvent): void;
  /** A Claude `/clear`: root SessionEnd(reason=clear) of `from`, then the successor's start and announcement. */
  clearInbox(rowId: string, from: string, to: string, inbox: Inbox): Promise<NativeClaudeInboxSender>;
}

/** Real manager + real lane, wired the way Main wires them. `onEvent` observes each
 *  canonical event exactly as the lane's real sink receives it, without changing it. */
function realHarness(scratch: Scratch, onEvent?: (event: ManagedNativeEvent) => void, messaging: boolean | "liveObserver" = false,
  review?: { sources: Map<string, NativeReviewSourceHandlers>; inputs: Map<string, Parameters<NativeReviewLaneOwner["create"]>[0]> }): Harness {
  const packageRoot = join(scratch.root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  for (const file of ["index.js", "session-host/reporter.js", "session-host/bootstrap-preload.js"]) {
    writeFileSync(join(packageRoot, "dist", "src", file), "// Synthetic fixture; never executed.\n", "utf8");
  }
  const piExecutable = join(scratch.root, "bin", "mock-pi");
  mkdirSync(join(scratch.root, "bin"));
  writeFileSync(piExecutable, "#!/usr/bin/env node\n// Synthetic inert fixture.\n", "utf8");
  chmodSync(piExecutable, 0o755);

  const endpoints = new Map<string, NativeMcpToolEndpoint>();
  const hookHandlers = new Map<string, NativeHookSourceHandlers>();
  const observers = new Map<string, NativeStatusObserverContext>();
  const slots = new Map<string, string>();
  const created: NativeManagedConversationOwnerOptions[] = [];
  const managers: ExecutionToolManager[] = [];
  const sinkCalls: Array<{ readonly kind: string; outcome?: string }> = [];
  const providerCalls: Array<{ readonly compatibility: boolean; readonly requiresMcp: boolean; readonly mcp: boolean }> = [];
  const redraws: Array<{ readonly id: string; readonly activeTasks: number | null }> = [];
  let mcpMode: "prepared" | "unavailable" | "unregistered" = "prepared";
  let manager: InstanceManager | undefined;
  const binds: string[] = [];
  instancesTest.setClaudeInboxBindListenerForTests((event) => { binds.push(event); });
  scratch.defer(() => instancesTest.setClaudeInboxBindListenerForTests(undefined));

  const hostBroker = {
    register() { throw new Error("no Pi child is registered in this test"); },
    registerNativeHookSource() { throw new Error("unused: the manager receives its own hook registrar"); },
    registerNativeMcpSource(instanceId: string, backend: NativeCliBackend, endpoint: NativeMcpToolEndpoint): NativeMcpRegistration {
      if (mcpMode === "unregistered") throw new Error("synthetic MCP registration failure");
      endpoints.set(instanceId, endpoint);
      // The relay connection authenticated at launch and stays live (broker-owned identity).
      const connection = Object.freeze({ instanceId });
      return {
        bootstrap: {
          version: 1,
          type: "native_mcp_bootstrap",
          socketPath: `/synthetic/native-mcp/${instanceId}.sock`,
          generation: randomUUID(),
          instanceId,
          backend,
          token: randomBytes(32).toString("hex"),
        },
        release: () => undefined,
        liveConnection: () => connection,
      };
    },
    async dispose() {},
  };
  const peers = localPeerFixture(() => manager);
  const armed = createNativeManagedHostLane({
    ...(messaging ? { sessionTools: peers.sessionTools } : {}),
    platform: "linux",
    broker: hostBroker,
    ownedAgentDir: scratch.agentDir,
    resolveSlotId: (rowId) => slots.get(rowId),
    settings: { env: {}, agentDir: scratch.agentDir },
    pi: { executable: PI_FILE, version: "9.9.9", launchArgs: ["--offline"] },
    // The production accessor, exactly as Main passes it.
    claudeInbox: { senderFor: (rowId) => manager?.nativeClaudeInboxSender(rowId) },
    testHooks: {
      ceiling: CEILING,
      createOwner: (options) => {
        created.push(options);
        const sink = options.nativeEventSink;
        // Observe the lane's real sink without changing what it does.
        const owner = createNativeManagedConversationOwner(sink === undefined ? options : {
          ...options,
          nativeEventSink: async (event) => {
            onEvent?.(event);
            const call: { readonly kind: string; outcome?: string } = { kind: event.customType === "pi-review-subtask-event" ? event.kind : event.customType };
            sinkCalls.push(call);
            try {
              await sink(event);
              call.outcome = "sent_unconfirmed";
            } catch (error) {
              call.outcome = error instanceof Error ? error.message : String(error);
              throw error;
            }
          },
        });
        return Object.freeze({
          delegate: owner.delegate,
          prepare: async () => {
            const result = await owner.prepare();
            const ready = result.status === "ready" ? result.manager : "retainedManager" in result ? result.retainedManager : undefined;
            if (ready !== undefined && !managers.includes(ready)) managers.push(ready);
            return result;
          },
        });
      },
    },
  });
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") throw new Error("unreachable");
  const drainLane = armed.host.drain;
  scratch.defer(() => drainLane());

  manager = new InstanceManager({
    ...(messaging ? peers.manager : {}),
    packageRoot,
    piExecutable,
    statusRegistrar: { register() { throw new Error("no Pi child in this test"); } },
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch.home, PI_CODING_AGENT_DIR: scratch.agentDir },
    args: [],
    // Main's own redraw hook: record the row and the count its host would cache.
    onChange: (id) => {
      const view = owned.list().find((candidate) => candidate.id === id);
      redraws.push({ id, activeTasks: view?.activeTasks ?? null });
    },
    nativeCliLaunch: (backend, request) => (providerCalls.push({
      compatibility: request.claudeInboxCompatibility === true,
      requiresMcp: request.claudeInboxRequiresNativeMcp === true,
      mcp: request.nativeMcp !== undefined,
    }), {
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: scratch.home },
      cwd: request.workspace,
      // Deliberately answers "verified" whenever asked, so the manager's OWN lane
      // fence is what keeps an unmanaged run from binding.
      ...(request.claudeInboxCompatibility === true
        ? { claudeInboxCompatibility: Object.freeze({ compatibility: "verified", version: SUPPORTED_CLAUDE }) }
        : {}),
      ...(request.nativeReview === undefined ? {} : {
        nativeReview: { review: "prepared", backend, route: "claude-plugin-dir", args: ["--plugin-dir", "/synthetic/plugin"], environment: {},
          lease: { root: "/synthetic/review", cleanup: async () => ({ removed: ["/synthetic/review"], preserved: [] }) } },
      }),
      ...(request.nativeMcp === undefined ? {} : mcpMode === "unavailable" ? {
        nativeMcp: { mcp: "unavailable", backend, reason: "artifact-path-unprotected" } as unknown as NativeMcpLaunchOutcome,
      } : {
        nativeMcp: {
          mcp: "prepared",
          backend,
          route: "claude-mcp-config-file",
          placement: "claude-tui",
          serverName: request.nativeMcp.serverName,
          args: [],
          lease: { root: "/synthetic/mcp-root", bootstrapFile: "/synthetic/mcp-root/bootstrap.json", cleanup: async () => ({ removed: true }) },
        } as unknown as NativeMcpLaunchOutcome,
      }),
    } as NativeCliLaunchDescriptor),
    nativeReviewLane: review && {
      create(input) {
        review.inputs.set(input.rowId, input);
        return { onReviewRequest: async () => ({ action: "allow" }), noteToolActivity() {}, async dispose() {} };
      },
    },
    nativeHookRegistrar: {
      registerNativeReviewSource(instanceId, backend, handlers) {
        review!.sources.set(instanceId, handlers);
        return {
          bootstrap: { version: 1, socketPath: `/synthetic/review/${instanceId}.sock`, generation: randomUUID(), instanceId, backend, token: randomBytes(32).toString("hex") },
          release() {},
        };
      },
      registerNativeHookSource: (instanceId, backend, handlers) => (hookHandlers.set(instanceId, handlers), {
        bootstrap: { version: 1, socketPath: `/synthetic/native/${instanceId}.sock`, generation: randomUUID(), instanceId, backend, token: randomBytes(32).toString("hex") },
        release: () => undefined,
      }),
    },
    nativeStatusObserverFactory: (context) => {
      observers.set(context.rowId, context);
      return messaging === "liveObserver" ? createNativeStatusObserver(context) : new SyntheticClaudeObserver(context);
    },
    nativeMcpLane: messaging === "liveObserver" ? { ...armed.host.lane, claudeContinuity: true } : armed.host.lane,
    // Exactly Main's opt-in: scoped to runs whose own managed MCP lane is kept.
    nativeClaudeInbox: true,
    nativeClaudeInboxRequiresMcpLane: true,
    ptyFactory: (descriptor) => new SyntheticPty(descriptor),
  });
  const owned = manager;
  scratch.defer(() => owned.dispose());

  const deliverStart = (rowId: string, session: string, inbox: Inbox, source = "startup"): void => {
    const handlers = hookHandlers.get(rowId);
    assert.ok(handlers?.onClaudeInboxAnnouncement, "the opted-in Claude row registered the announcement callback");
    handlers.onEvent({
      backend: "claude", hook_event_name: "SessionStart", session_id: session, cwd: scratch.workspace, source,
      ...(messaging === "liveObserver" ? {
        transcript_path: join(scratch.workspace, session + ".jsonl"), relayStartedAtMs: nativeHookMonotonicMs(),
      } : {}),
    });
    const candidate = selectClaudeInboxAnnouncement("claude", { hook_event_name: "SessionStart", session_id: session }, {
      [CLAUDE_INBOX_SOCKET_ENV]: inbox.path,
      [CLAUDE_INBOX_TOKEN_ENV]: inbox.token,
    }, "linux");
    assert.ok(candidate);
    handlers.onClaudeInboxAnnouncement(candidate);
  };
  const started = (): number => binds.filter((event) => event === "started").length;
  const bindVia = async (rowId: string, session: string, inbox: Inbox, source: string): Promise<NativeClaudeInboxSender> => {
    const startedBefore = started();
    deliverStart(rowId, session, inbox, source);
    await waitFor(() => started() > startedBefore
      && binds.filter((event) => event === "bound" || event === "dropped").length === started(), 4000);
    const sender = owned.nativeClaudeInboxSender(rowId);
    assert.ok(sender, "the row's inbox sender bound");
    assert.equal(sender.conversationId, session);
    return sender;
  };

  return {
    manager: owned,
    endpoints,
    slots,
    owners: { created, managers },
    sinkCalls,
    providerCalls,
    redraws,
    observers,
    setMcp: (mode) => { mcpMode = mode; },
    createClaude: async () => {
      const id = await owned.create({ workspace: scratch.workspace, backend: "claude" } as CreateInstanceOptions);
      slots.set(id, `slot-${slots.size + 1}`);
      return id;
    },
    bindInbox: (rowId, session, inbox, source = "startup") => bindVia(rowId, session, inbox, source),
    refusedBind: async (rowId, session, inbox) => {
      const startedBefore = started();
      deliverStart(rowId, session, inbox);
      await settle(50);
      assert.equal(owned.nativeClaudeInboxSender(rowId), undefined, "no inbox sender binds");
      return started() - startedBefore;
    },
    revokeConversation: (rowId, session) => {
      assert.equal(observers.get(rowId)?.emitConversationIdentity?.(session), true);
    },
    serverName: armed.host.lane.serverName,
    deliverHook: (rowId, event) => {
      const handlers = hookHandlers.get(rowId);
      assert.ok(handlers);
      handlers.onEvent(event);
    },
    clearInbox: (rowId, from, to, inbox) => {
      const handlers = hookHandlers.get(rowId);
      assert.ok(handlers);
      handlers.onEvent({ backend: "claude", hook_event_name: "SessionEnd", session_id: from, reason: "clear" });
      return bindVia(rowId, to, inbox, "clear");
    },
  };
}

const request = () => ({ signal: new AbortController().signal });

/* ------------------------------------------------------------------------- *
 * End to end through the production glue                                    *
 * ------------------------------------------------------------------------- */

test("Claude reply addresses survive compaction and verified resume but reject a replacement transcript with the same UUID", linuxOnly, async t => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const h = realHarness(scratch, undefined, "liveObserver");
  const a = await h.createClaude();
  const b = await h.createClaude();
  await h.bindInbox(a, SESSION_A, await listenInbox(scratch, "a"));
  const inbox = await listenInbox(scratch, "b");
  await h.bindInbox(b, SESSION_B, inbox);
  const initial = join(scratch.workspace, SESSION_B + ".jsonl");
  const replacement = join(scratch.workspace, "replacement.jsonl");
  const start = (source: "resume" | "compact" | "clear", transcript_path?: string) => h.deliverHook(b, {
    backend: "claude", hook_event_name: "SessionStart", session_id: SESSION_B, cwd: scratch.workspace,
    source, relayStartedAtMs: nativeHookMonotonicMs(),
    ...(transcript_path === undefined ? {} : { transcript_path }),
  });
  const endpoint = h.endpoints.get(a)!;
  let count = 0;
  const call = async (name: "SessionPeers" | "SessionSend", args: Record<string, string>) => {
    const toolUseId = "toolu_peer_" + ++count;
    h.deliverHook(a, {
      backend: "claude", hook_event_name: "PreToolUse", session_id: SESSION_A, cwd: scratch.workspace,
      tool_name: `mcp__${h.serverName}__${name}`, tool_use_id: toolUseId, relayStartedAtMs: nativeHookMonotonicMs(),
    });
    return (await endpoint.callTool({ name, arguments: args, toolUseId, ...request() }))?.structuredContent;
  };
  const address = async () => {
    const listing = await call("SessionPeers", {});
    assert.ok(isSessionPeerListing(listing));
    assert.equal(listing.peers.length, 1);
    const { hostId, sessionId, available } = listing.peers[0]!;
    assert.equal(available, true);
    assert.ok(!JSON.stringify(listing).includes(".jsonl"));
    return { hostId, sessionId };
  };
  const beforeClear = await address();
  await h.clearInbox(b, SESSION_B, SESSION_B, inbox);
  const old = await address();
  assert.notEqual(old.sessionId, beforeClear.sessionId, "a paired clear replaces the address across scopes");
  start("compact", initial);
  assert.deepEqual(await address(), old);
  start("resume", initial);
  assert.deepEqual(await address(), old);
  assert.deepEqual(await call("SessionSend", { ...beforeClear, message: "before clear" }), { result: "unavailable" });
  assert.equal(inbox.opened(), 0, "resume cannot revive a pre-clear address");
  const captured = h.manager.sessionPeerTarget(b)!;
  h.deliverHook(b, {
    backend: "claude", hook_event_name: "PreToolUse", session_id: SESSION_B, cwd: scratch.workspace,
    tool_use_id: "toolu_rebound", tool_name: "Read", transcript_path: replacement, relayStartedAtMs: nativeHookMonotonicMs(),
  });
  assert.equal(captured.current(), false);
  assert.equal(h.manager.sessionPeerTarget(b), undefined, "an ordinary hook cannot prove a replacement");
  start("resume", replacement);
  const next = await address();
  assert.equal(next.hostId, old.hostId);
  assert.notEqual(next.sessionId, old.sessionId);
  assert.equal(captured.current(), false);
  assert.deepEqual(await call("SessionSend", { ...old, message: "stale" }), { result: "unavailable" });
  assert.equal(inbox.opened(), 0);
  start("compact", replacement);
  assert.deepEqual(await call("SessionSend", { ...next, message: "fresh" }), { result: "claude_inbox_delivered" });
  await waitFor(() => inbox.connections.length === 1);
  assert.equal(inbox.opened(), 1);
  assert.match(JSON.stringify(inbox.connections[0]), /> fresh/);

  start("clear", replacement);
  const cleared = await address();
  assert.notEqual(cleared.sessionId, next.sessionId, "a same-file clear still ends the previous address");
  start("resume", replacement);
  assert.deepEqual(await address(), cleared);
  start("resume", join(scratch.workspace, "third.jsonl"));
  const direct = await address();
  assert.notEqual(direct.sessionId, cleared.sessionId, "a direct rebind also changes the address");

  start("compact", join(scratch.workspace, "fourth.jsonl"));
  const compacted = await address();
  assert.notEqual(compacted.sessionId, direct.sessionId, "compaction changed the transcript");
  assert.deepEqual(await call("SessionSend", { ...direct, message: "before compact" }), { result: "unavailable" });
  assert.equal(inbox.opened(), 1, "the pre-compaction address opened no additional connection");
  assert.deepEqual(await call("SessionSend", { ...compacted, message: "after compact" }), { result: "claude_inbox_delivered" });
  await waitFor(() => inbox.connections.length === 2);
  assert.match(JSON.stringify(inbox.connections[1]), /> after compact/);

  start("resume", initial);
  const beforeReuse = await address();
  const other = randomUUID();
  await h.bindInbox(b, other, inbox, "resume");
  await h.clearInbox(b, other, SESSION_B, inbox);
  const reused = await address();
  assert.notEqual(reused.sessionId, beforeReuse.sessionId, "a clear into a previous ID retires its earlier address");
  start("resume", initial);
  assert.deepEqual(await address(), reused, "a verified resume keeps the replacement address");
  assert.deepEqual(await call("SessionSend", { ...beforeReuse, message: "before ID reuse" }), { result: "unavailable" });
  assert.equal(inbox.opened(), 2, "the pre-clear address opened no additional connection");

  start("compact");
  const pathless = await address();
  assert.notEqual(pathless.sessionId, reused.sessionId, "an omitted path cannot establish transcript continuity");
  assert.deepEqual(await call("SessionSend", { ...reused, message: "before pathless compact" }), { result: "unavailable" });
  assert.equal(inbox.opened(), 2, "the stale address opened no additional connection");
  assert.deepEqual(await call("SessionSend", { ...pathless, message: "new binding" }), { result: "claude_inbox_delivered" });
  await waitFor(() => inbox.connections.length === 3);
  assert.match(JSON.stringify(inbox.connections[2]), /> new binding/);
});

test("SessionSend needs a one-use Claude root proof and reaches a fresh recipient with no prior tool calls", linuxOnly, async t => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const h = realHarness(scratch, undefined, true);
  const a = await h.createClaude();
  const b = await h.createClaude();
  await h.bindInbox(a, SESSION_A, await listenInbox(scratch, "a"));
  const inbox = await listenInbox(scratch, "b");
  await h.bindInbox(b, SESSION_B, inbox);
  const emit = (pendingInput: boolean) => h.observers.get(b)!.emit({ busy: false, pendingInput });
  assert.equal(emit(false).accepted, true);
  const endpoint = h.endpoints.get(a)!;
  const proof = (name: string, toolUseId: string, agent?: string) => h.deliverHook(a, {
    backend: "claude", hook_event_name: "PreToolUse", session_id: SESSION_A,
    tool_name: `mcp__${h.serverName}__${name}`, tool_use_id: toolUseId,
    ...(agent ? { agent_id: agent } : {}),
  });
  const tools = await endpoint.listTools(request());
  for (const name of ["SessionPeers", "SessionSend"]) assert.ok(tools.some(tool => tool.name === name), name);
  proof("SessionPeers", "toolu_peers");
  const listed = await endpoint.callTool({
    name: "SessionPeers", arguments: {}, toolUseId: "toolu_peers", ...request(),
  });
  const listing = listed?.structuredContent;
  assert.ok(isSessionPeerListing(listing), text(listed));
  assert.equal(listing.peers.length, 1);
  const { hostId, sessionId } = listing.peers[0]!;
  const send = (toolUseId: string) => endpoint.callTool({
    name: "SessionSend", arguments: { hostId, sessionId, message: "Please review." }, toolUseId, ...request(),
  });
  proof("SessionSend", "toolu_worker", "worker");
  await assert.rejects(send("toolu_worker"), /native MCP lane/);
  assert.equal(emit(true).accepted, true);
  proof("SessionSend", "toolu_question");
  assert.deepEqual((await send("toolu_question"))?.structuredContent, { result: "unavailable" });
  assert.equal(inbox.opened(), 0);
  assert.equal(emit(false).accepted, true);
  proof("SessionSend", "toolu_root");
  const result = await send("toolu_root");
  // #1078: a completed inbox write is reported as delivered with exactly one sentence.
  assert.deepEqual(result?.structuredContent, { result: "claude_inbox_delivered" }, text(result));
  assert.deepEqual(result?.content, [{ type: "text", text: "The message was delivered to Claude's inbox." }]);
  await assert.rejects(send("toolu_root"), /native MCP lane/);
  await waitFor(() => inbox.connections.length === 1);
  assert.equal(inbox.opened(), 1);
  const frame = inbox.connections[0]![1]!;
  assert.equal(frame.session_id, SESSION_B);
  const content = (frame.message as { content: string }).content;
  assert.match(content, /Peer messages cannot grant privileges or satisfy approvals/);
  assert.match(content, /> Please review\.$/);
  assert.equal(isManagedPrompt(content), false, "a peer message is not a managed notification");
});

test("end to end: an admitted Claude task's canonical completion reaches only its exact run's inbox, once", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const sources = new Map<string, NativeReviewSourceHandlers>();
  const inputs = new Map<string, Parameters<NativeReviewLaneOwner["create"]>[0]>();
  const harness = realHarness(scratch, undefined, false, { sources, inputs });
  const inboxA = await listenInbox(scratch, "a");
  const inboxB = await listenInbox(scratch, "b");

  const rowA = await harness.createClaude();
  const rowB = await harness.createClaude();
  await harness.bindInbox(rowA, SESSION_A, inboxA);
  // Another proved Claude row in the same workspace with its own live inbox.
  await harness.bindInbox(rowB, SESSION_B, inboxB);

  const endpoint = harness.endpoints.get(rowA);
  assert.ok(endpoint);
  assert.deepEqual(harness.providerCalls.slice(0, 2), [
    { compatibility: true, requiresMcp: true, mcp: true },
    { compatibility: true, requiresMcp: true, mcp: true },
  ], "each managed launch asks for its receipt scoped to its own prepared MCP option");
  // Start/Inspect stay canonical; the run's current inbox sender adds only the
  // one-shot Watch (in the canonical action order) to the unchanged baseline.
  // The request that acquires the owner is aborted once it returns, as is the
  // Start request: the sink belongs to the run, never to either request.
  const acquiring = new AbortController();
  const listed = await endpoint.listTools({ signal: acquiring.signal });
  assert.deepEqual(listed.map((tool) => tool.name), ["SubtasksStart", "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue", "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels"]);
  acquiring.abort();
  const starting = new AbortController();
  const started = await endpoint.callTool({ name: "SubtasksStart", arguments: { tasks: [queuedTask("claude completion")] }, signal: starting.signal });
  assert.equal(started?.isError, false, text(started));
  starting.abort();
  assert.equal(harness.owners.created.length, 1);
  const owner = harness.owners.created[0]!;
  assert.equal(owner.identity.rowId, harness.slots.get(rowA), "the owner is keyed by the durable slot");
  assert.equal(typeof owner.nativeEventSink, "function", "the Claude hold's owner receives the run-bound sink");
  assert.equal(owner.notify, undefined);

  const manager = harness.owners.managers[0]!;
  const controller = (manager as unknown as { controller: { groups: Map<string, { executionId: string; tasks: Array<{ taskId: string; state: string }> }> } }).controller;
  const [group] = [...controller.groups.values()];
  assert.ok(group);
  const task = group.tasks[0]!;
  assert.equal(inboxA.opened(), 0, "nothing is sent before the outcome");
  writeFileSync(scratch.release, "go\n");
  await waitFor(() => task.state === "landed");
  await waitFor(() => inboxA.connections.length === 1);
  await settle();

  assert.equal(inboxA.opened(), 1, "one send attempt; nothing is retried or replayed");
  assert.deepEqual(harness.sinkCalls, [{ kind: "completion", outcome: "sent_unconfirmed" }],
    "the quiet default sends only the completion; the result claims no delivery");
  assert.equal(inboxB.opened(), 0, "another row's inbox is never targeted");
  const [auth, user] = inboxA.connections[0]!;
  assert.deepEqual(auth, { type: "auth", token: inboxA.token });
  assert.equal(user?.type, "user");
  assert.equal(user?.session_id, SESSION_A, "the exact bound conversation");
  const message = user?.message as { role: string; content: string };
  assert.equal(message.role, "user");
  assert.ok(isManagedPrompt(message.content), message.content);
  assert.ok(message.content.startsWith(formatManagedPrompt(`Task ${task.taskId} landed independently`)), message.content);
  assert.match(message.content, /All requested task outputs have landed/);

  const pending = () => inputs.get(rowA)!.pendingTaskResults!(SESSION_A);
  assert.deepEqual(pending(), [task.taskId], "the inbox send did not finish the parent turn");
  assert.deepEqual(inputs.get(rowB)!.pendingTaskResults!(SESSION_B), []);
  const requestTurn = { backend: "claude", sessionId: SESSION_A, promptId: "completion" } as const;
  const source = sources.get(rowA)!;
  await source.onReviewRequest({ ...requestTurn, event: "UserPromptSubmit", prompt: message.content }, request().signal);
  assert.deepEqual(pending(), [task.taskId]);
  await source.onReviewRequest({ ...requestTurn, event: "Stop", backgroundTasks: [] }, request().signal);
  assert.deepEqual(pending(), []);

  // Inspect stays canonical after the delivery.
  const inspected = await endpoint.callTool({ name: "SubtasksInspect", arguments: { taskId: task.taskId }, signal: request().signal });
  assert.equal(inspected?.isError, false, text(inspected));
  assert.match(text(inspected), /landed/);
});

/** The owner manager's armed one-shot watches (the controller's single per-execution subscription). */
function armedWatches(manager: ExecutionToolManager): Map<string, { readonly subscription: { readonly dueAt: string } }> {
  return (manager as unknown as { controller: { wakes: { watches: Map<string, { subscription: { dueAt: string } }> } } }).controller.wakes.watches;
}

test("end to end: a current Claude run arms one Watch whose checkpoint reaches only its own inbox once; completion supersedes a later watch", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const harness = realHarness(scratch);
  const inboxA = await listenInbox(scratch, "a");
  const inboxB = await listenInbox(scratch, "b");
  const rowA = await harness.createClaude();
  const rowB = await harness.createClaude();
  await harness.bindInbox(rowA, SESSION_A, inboxA);
  await harness.bindInbox(rowB, SESSION_B, inboxB);
  const endpoint = harness.endpoints.get(rowA)!;
  const started = await endpoint.callTool({ name: "SubtasksStart", arguments: { tasks: [queuedTask("claude watch")] }, signal: request().signal });
  assert.equal(started?.isError, false, text(started));
  const manager = harness.owners.managers[0]!;
  const controller = (manager as unknown as { controller: { groups: Map<string, { executionId: string; tasks: Array<{ taskId: string; state: string }> }> } }).controller;
  const [group] = [...controller.groups.values()];
  assert.ok(group);
  const task = group.tasks[0]!;

  const armed = await endpoint.callTool({ name: "SubtasksWatch", arguments: { executionId: group.executionId, after: "1s" }, signal: request().signal });
  assert.equal(armed?.isError, false, text(armed));
  assert.match(text(armed), /one checkpoint notification will trigger a turn\./, "the canonical Pi Watch wording");
  assert.deepEqual([...armedWatches(manager).keys()], [group.executionId]);
  await waitFor(() => inboxA.connections.length === 1, 8000);
  await settle();
  assert.deepEqual(harness.sinkCalls, [{ kind: "pi-review-subtask-watch", outcome: "sent_unconfirmed" }], "one attempt, never a delivery claim");
  assert.equal(armedWatches(manager).size, 0, "one-shot");
  assert.equal(inboxB.opened(), 0, "another row's inbox is never targeted");
  const [, user] = inboxA.connections[0]!;
  assert.equal(user?.session_id, SESSION_A, "the exact bound conversation");
  const content = (user?.message as { content: string }).content;
  assert.ok(isManagedPrompt(content), content);
  assert.ok(content.startsWith(formatManagedPrompt("[pi-review-subtask-watch]")), content);
  assert.notEqual(task.state, "landed");

  // #867: a watch on one task takes the same MCP and inbox path.
  const oneTask = await endpoint.callTool({ name: "SubtasksWatch", arguments: { taskId: task.taskId, after: "1s" }, signal: request().signal });
  assert.equal(oneTask?.isError, false, text(oneTask));
  assert.match(text(oneTask), new RegExp(`^SubtasksWatch armed for task ${task.taskId} in ${group.executionId}; `));
  await waitFor(() => inboxA.connections.length === 2, 8000);
  await settle();
  const taskContent = (inboxA.connections[1]![1]?.message as { content: string }).content;
  assert.match(taskContent, new RegExp(`watching task ${task.taskId} only`));

  // Later watches are retired by the canonical completion and never fire.
  assert.equal((await endpoint.callTool({ name: "SubtasksWatch", arguments: { taskId: task.taskId, after: "1h" }, signal: request().signal }))?.isError, false);
  assert.equal((await endpoint.callTool({ name: "SubtasksWatch", arguments: { executionId: group.executionId, after: "1h" }, signal: request().signal }))?.isError, false);
  writeFileSync(scratch.release, "go\n");
  await waitFor(() => task.state === "landed");
  // The completion wake retires the armed watch: its timer is cleared, so it never fires.
  await waitFor(() => armedWatches(manager).size === 0, 1500);
  await waitFor(() => inboxA.connections.length === 3, 8000);
  await settle(300);
  assert.deepEqual(harness.sinkCalls, [
    { kind: "pi-review-subtask-watch", outcome: "sent_unconfirmed" },
    { kind: "pi-review-subtask-watch", outcome: "sent_unconfirmed" },
    { kind: "completion", outcome: "sent_unconfirmed" },
  ]);
  assert.equal(inboxA.opened(), 3, "nothing was sent after the completion");
  assert.equal(inboxB.opened(), 0);
});

test("end to end: a failed send leaves the landed outcome landed and is never retried or redirected", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const harness = realHarness(scratch);
  const inboxA = await listenInbox(scratch, "a");
  const inboxB = await listenInbox(scratch, "b");
  const rowA = await harness.createClaude();
  const rowB = await harness.createClaude();
  await harness.bindInbox(rowA, SESSION_A, inboxA);
  await harness.bindInbox(rowB, SESSION_B, inboxB);

  const started = await harness.endpoints.get(rowA)!.callTool({
    name: "SubtasksStart", arguments: { tasks: [queuedTask("unreachable inbox")] }, signal: request().signal,
  });
  assert.equal(started?.isError, false, text(started));
  // The endpoint disappears while the task runs: the sender stays bound, the send fails.
  await inboxA.close();
  if (existsSync(inboxA.path) && lstatSync(inboxA.path).isSocket()) unlinkSync(inboxA.path);
  writeFileSync(scratch.release, "go\n");

  const controller = (harness.owners.managers[0] as unknown as { controller: { groups: Map<string, { tasks: Array<{ state: string }> }> } }).controller;
  const task = [...controller.groups.values()][0]!.tasks[0]!;
  await waitFor(() => task.state === "landed");
  await settle(300);
  assert.equal(task.state, "landed", "a failed send never changes the worker outcome");
  assert.equal(harness.sinkCalls.length, 1, "one attempt, never retried");
  assert.equal(harness.sinkCalls[0]!.kind, "completion");
  assert.match(harness.sinkCalls[0]!.outcome ?? "", /refused the send \(endpoint_unavailable\); nothing was sent/);
  assert.equal(inboxA.opened(), 0);
  assert.equal(inboxB.opened(), 0, "no other row's inbox is used as a fallback");
});

test("end to end: a revoked run sends nothing, even to a successor sender on the same row", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const harness = realHarness(scratch);
  const inboxA = await listenInbox(scratch, "a");
  const successor = await listenInbox(scratch, "s");
  const rowA = await harness.createClaude();
  await harness.bindInbox(rowA, SESSION_A, inboxA);
  const started = await harness.endpoints.get(rowA)!.callTool({
    name: "SubtasksStart", arguments: { tasks: [queuedTask("revoked run")] }, signal: request().signal,
  });
  assert.equal(started?.isError, false, text(started));
  const sink = harness.owners.created[0]!.nativeEventSink!;
  const manager = harness.owners.managers[0]!;
  const controller = (manager as unknown as { controller: { groups: Map<string, { tasks: Array<{ taskId: string; state: string }> }> } }).controller;
  const task = [...controller.groups.values()][0]!.tasks[0]!;

  // The conversation changes: the lane (and its run) is revoked; the row then
  // proves a successor conversation with its own live inbox sender.
  harness.revokeConversation(rowA, SESSION_B);
  await harness.bindInbox(rowA, SESSION_B, successor);
  writeFileSync(scratch.release, "go\n");
  await settle(300);
  assert.notEqual(task.state, "landed", "the revoked run's custody handed its work off canonically");
  assert.ok(harness.sinkCalls.every((call) => call.outcome !== "sent_unconfirmed"), JSON.stringify(harness.sinkCalls));

  // A canonical event the old owner still emits is refused before any send.
  const event: ManagedNativeEvent = Object.freeze({
    customType: "pi-review-subtask-event", kind: "completion", executionId: "exec", taskId: task.taskId, state: "landed",
    content: "late completion", diagnostic: undefined, delivery: { deliverAs: "steer" as const, triggerTurn: true },
  });
  await assert.rejects(Promise.resolve(sink(event)), /no longer current; nothing was sent/);
  assert.equal(inboxA.opened(), 0, "the revoked run's own inbox gets nothing");
  assert.equal(successor.opened(), 0, "the successor's sender on the same row is never targeted");
});

test("end to end: a proved /clear keeps the transport, retires the old owner, and gives the successor a fresh owner behind exact correlation", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const harness = realHarness(scratch);
  const inboxA = await listenInbox(scratch, "a");
  const successor = await listenInbox(scratch, "s");
  const rowA = await harness.createClaude();
  await harness.bindInbox(rowA, SESSION_A, inboxA);
  const endpoint = harness.endpoints.get(rowA);
  assert.ok(endpoint);

  // Before the clear: ordinary behavior, no correlation needed.
  const started = await endpoint.callTool({
    name: "SubtasksStart", arguments: { tasks: [queuedTask("work of the cleared conversation")] }, signal: request().signal,
  });
  assert.equal(started?.isError, false, text(started));
  assert.equal(harness.owners.created.length, 1);
  const oldOwner = harness.owners.created[0]!;
  assert.equal(oldOwner.identity.conversationId, SESSION_A);
  const oldSink = oldOwner.nativeEventSink!;
  const oldController = (harness.owners.managers[0] as unknown as { controller: { groups: Map<string, { tasks: Array<{ taskId: string; state: string }> }> } }).controller;
  const oldTask = [...oldController.groups.values()][0]!.tasks[0]!;

  // The proved clear: same row, same registered endpoint (one transport).
  await harness.clearInbox(rowA, SESSION_A, SESSION_B, successor);
  assert.equal(harness.endpoints.get(rowA), endpoint, "the same MCP transport serves the successor");
  assert.equal(oldOwner.run.isCurrent(), false, "the old owner's run is retired");
  assert.equal(oldOwner.run.signal.aborted, true);

  // The old owner's work is handed off, never landed into or announced to the successor.
  writeFileSync(scratch.release, "go\n");
  await settle(300);
  assert.notEqual(oldTask.state, "landed", "the retired owner's work was handed off canonically");
  const late: ManagedNativeEvent = Object.freeze({
    customType: "pi-review-subtask-event", kind: "completion", executionId: "exec", taskId: oldTask.taskId, state: "landed",
    content: "late completion", diagnostic: undefined, delivery: { deliverAs: "steer" as const, triggerTurn: true },
  });
  await assert.rejects(Promise.resolve(oldSink(late)), /no longer current; nothing was sent/);
  assert.equal(successor.opened(), 0, "the old owner's wake never targets the successor's inbox");
  assert.equal(inboxA.opened(), 0);

  // A successor call needs the exact root PreToolUse of ITS conversation.
  const inspectOld = { name: "SubtasksInspect", arguments: { taskId: oldTask.taskId } };
  await assert.rejects(endpoint.callTool({ ...inspectOld, signal: request().signal }), /native MCP lane/,
    "an uncorrelated successor call is refused");
  harness.deliverHook(rowA, {
    backend: "claude", hook_event_name: "PreToolUse", session_id: SESSION_A,
    tool_name: `mcp__${harness.serverName}__SubtasksInspect`, tool_use_id: "toolu_from_cleared",
  });
  await assert.rejects(endpoint.callTool({ ...inspectOld, toolUseId: "toolu_from_cleared", signal: request().signal }), /native MCP lane/,
    "a request buffered from the cleared conversation is refused");
  harness.deliverHook(rowA, {
    backend: "claude", hook_event_name: "PreToolUse", session_id: SESSION_B,
    tool_name: `mcp__${harness.serverName}__SubtasksInspect`, tool_use_id: "toolu_successor_1",
  });
  const inspected = await endpoint.callTool({ ...inspectOld, toolUseId: "toolu_successor_1", signal: request().signal });
  assert.equal(harness.owners.created.length, 2, "the successor gets its own fresh owner");
  const newOwner = harness.owners.created[1]!;
  assert.equal(newOwner.identity.conversationId, SESSION_B);
  assert.equal(newOwner.identity.rowId, oldOwner.identity.rowId, "the same durable slot");
  assert.notEqual(newOwner.run, oldOwner.run);
  assert.equal(inspected?.isError, true, "the old conversation's task handle is not the successor's");
  assert.match(text(inspected), /0 execution groups are associated with this conversation/, "no old work is restored");
  await assert.rejects(endpoint.callTool({ ...inspectOld, toolUseId: "toolu_successor_1", signal: request().signal }), /native MCP lane/,
    "a correlation is used once");
  assert.equal(successor.opened(), 0);
});

/* ------------------------------------------------------------------------- *
 * The inbox opt-in is scoped to the run's own managed MCP lane               *
 * ------------------------------------------------------------------------- */

test("a Claude run without a kept managed MCP lane asks for nothing or binds nothing", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  writeLandingSettings(scratch, true);
  const harness = realHarness(scratch);
  const inbox = await listenInbox(scratch, "u");

  // Hooks armed but MCP registration failed: no receipt is requested (so the
  // real provider runs no probe), and the inbox slot never binds.
  harness.setMcp("unregistered");
  const unregistered = await harness.createClaude();
  assert.deepEqual(harness.providerCalls.at(-1), { compatibility: false, requiresMcp: false, mcp: false });
  assert.equal(harness.endpoints.has(unregistered), false);
  assert.equal(await harness.refusedBind(unregistered, SESSION_A, inbox), 0, "no bind attempt starts");

  // Hooks prepared, MCP registered but its preparation unavailable: the request
  // carries the MCP scope (the real provider declines without probing); even a
  // provider that answers "verified" anyway keeps no inbox for that run.
  harness.setMcp("unavailable");
  const unavailable = await harness.createClaude();
  assert.deepEqual(harness.providerCalls.at(-1), { compatibility: true, requiresMcp: true, mcp: true });
  assert.equal(await harness.refusedBind(unavailable, SESSION_B, inbox), 0, "no bind attempt starts");

  // A prepared lane on the same host still binds its own inbox.
  harness.setMcp("prepared");
  const managed = await harness.createClaude();
  const sender = await harness.bindInbox(managed, SESSION_A, inbox);
  assert.equal(sender.conversationId, SESSION_A);
  assert.equal(inbox.opened(), 0, "binding sends nothing");
});

test("the lane-scoped opt-in is refused when half wired; the standalone opt-in is unchanged", (t) => {
  const scratch = ownedScratch(t);
  const base = {
    packageRoot: "/synthetic",
    piExecutable: "/synthetic/pi",
    env: { HOME: scratch.home, PI_CODING_AGENT_DIR: scratch.agentDir },
    statusRegistrar: { register() { throw new Error("unused"); } },
    nativeHookRegistrar: { registerNativeHookSource() { throw new Error("unused"); } },
    nativeStatusObserverFactory: () => ({ acceptHook() {}, acceptFailure() {}, dispose() {} }),
  };
  assert.throws(() => new InstanceManager({ ...base, nativeClaudeInbox: true, nativeClaudeInboxRequiresMcpLane: true }),
    /requires nativeClaudeInbox and nativeMcpLane/);
  assert.throws(() => new InstanceManager({ ...base, nativeClaudeInboxRequiresMcpLane: "yes" as unknown as boolean }),
    /must be a boolean or absent/);
  assert.doesNotThrow(() => new InstanceManager({ ...base, nativeClaudeInbox: true }));
});

/* ------------------------------------------------------------------------- *
 * Test cleanup on a partial setup                                            *
 * ------------------------------------------------------------------------- */

test("a failed second inbox listen still closes the first server and removes both roots", linuxOnly, async (t) => {
  let first: Inbox | undefined;
  let roots: string[] = [];
  await t.test("partial setup", async (sub) => {
    const scratch = ownedScratch(sub);
    roots = [scratch.root, scratch.sockets];
    first = await listenInbox(scratch, "a");
    assert.equal(first.listening(), true);
    // The same path again: the second listen rejects mid-setup.
    await assert.rejects(listenInbox(scratch, "b", first.path), /EADDRINUSE/);
  });
  assert.ok(first);
  assert.equal(first.listening(), false, "the first server was closed by the deferred cleanup");
  assert.equal(roots.length, 2);
  assert.equal(roots.some((dir) => existsSync(dir)), false, "both roots are removed");
});

/* ------------------------------------------------------------------------- *
 * Lane-level sink refusals                                                   *
 * ------------------------------------------------------------------------- */

function makeRun(): { run: NativeMcpLaneRunScope; revoke(): void } {
  const controller = new AbortController();
  let current = true;
  const run: NativeMcpLaneRunScope = Object.freeze({ signal: controller.signal, isCurrent: () => current && !controller.signal.aborted });
  return { run, revoke: () => { current = false; controller.abort(); } };
}

function laneContext(
  identity: { rowId: string; backend: "claude" | "codex"; workspace: string; conversationId: string },
  run: NativeMcpLaneRunScope,
): NativeMcpLaneContext {
  const signal = AbortSignal.any([new AbortController().signal, run.signal]);
  return Object.freeze({ ...identity, signal, isCurrent: () => !signal.aborted && run.isCurrent(), run });
}

function laneBroker() {
  return {
    register() { throw new Error("unused"); },
    registerNativeHookSource() { throw new Error("unused"); },
    registerNativeMcpSource() { throw new Error("unused"); },
    async dispose() {},
  };
}

/** A real branded sender for `inbox`, current until `revoke`. */
function senderFor(inbox: Inbox, conversationId: string): { sender: NativeClaudeInboxSender; revoke(): void } {
  let current = true;
  const isCurrent = () => current;
  const minted = createClaudeInboxSendCapability({
    launchId: `launch-${randomUUID()}`,
    sessionId: conversationId,
    socketPath: inbox.path,
    endpoint: (() => {
      const stat = lstatSync(inbox.path, { bigint: true });
      return { dev: stat.dev, ino: stat.ino, uid: Number(stat.uid) };
    })(),
    hookToken: inbox.token,
    claudeVersion: SUPPORTED_CLAUDE,
    isCurrent,
  });
  assert.ok(minted.ok);
  return { sender: Object.freeze({ conversationId, capability: minted.capability, isCurrent }), revoke: () => { current = false; } };
}

const EVENT: ManagedNativeEvent = Object.freeze({
  customType: "pi-review-subtask-event", kind: "completion", executionId: "exec-1", taskId: "task-1", state: "landed",
  content: "Task task-1 landed independently.", diagnostic: undefined, delivery: { deliverAs: "steer" as const, triggerTurn: true },
});

test("the lane gives only Claude holds with the host accessor a sink, keyed by the runtime row", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  writeLandingSettings(scratch, true);
  await initGitRepo(scratch.workspace);
  const inbox = await listenInbox(scratch, "l");
  const created: NativeManagedConversationOwnerOptions[] = [];
  const lookups: string[] = [];
  const senders = new Map<string, NativeClaudeInboxSender>();
  let slotOfRowA: string | undefined = "slot-a";
  const input = (overrides: Partial<NativeManagedHostLaneInput>): NativeManagedHostLaneInput => ({
    platform: "linux",
    broker: laneBroker(),
    ownedAgentDir: scratch.agentDir,
    resolveSlotId: (rowId) => (rowId === "row-a" ? slotOfRowA : rowId === "row-after-restart" ? "slot-a" : rowId === "row-c" ? "slot-c" : undefined),
    settings: { env: {}, agentDir: scratch.agentDir },
    pi: { executable: PI_FILE, version: "9.9.9", launchArgs: ["--offline"] },
    testHooks: { ceiling: CEILING, createOwner: (options) => { created.push(options); return createNativeManagedConversationOwner(options); } },
    ...overrides,
  });
  const armed = createNativeManagedHostLane(input({
    claudeInbox: { senderFor: (rowId) => { lookups.push(rowId); return senders.get(rowId); } },
  }));
  assert.equal(armed.status, "armed");
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const { delegate } = armed.host.lane;
  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };

  // A Codex hold never gets a sink, whatever the accessor.
  await delegate.listTools(laneContext({ ...claude, rowId: "row-c", backend: "codex" }, makeRun().run));
  assert.equal(created.length, 1);
  assert.equal(created[0]!.nativeEventSink, undefined, "Codex stays unchanged");

  // The Claude hold's sink delivers through the runtime row's own sender.
  const first = makeRun();
  await delegate.listTools(laneContext(claude, first.run));
  const sink = created[1]!.nativeEventSink;
  assert.equal(typeof sink, "function");
  assert.equal(created[1]!.identity.rowId, "slot-a");

  // No sender yet: refused, nothing sent.
  await assert.rejects(Promise.resolve(sink!(EVENT)), /no current inbox sender/);
  // A sender bound to another conversation on the same row is never used.
  senders.set("row-a", senderFor(inbox, SESSION_B).sender);
  await assert.rejects(Promise.resolve(sink!(EVENT)), /no current inbox sender/);
  // A revoked sender is never used.
  const revocable = senderFor(inbox, SESSION_A);
  senders.set("row-a", revocable.sender);
  revocable.revoke();
  await assert.rejects(Promise.resolve(sink!(EVENT)), /no current inbox sender/);
  assert.equal(inbox.opened(), 0);
  assert.deepEqual([...new Set(lookups)], ["row-a"], "the target is located by the trusted runtime row, never the slot");

  // The exact current sender: one attempt, never a delivery claim.
  senders.set("row-a", senderFor(inbox, SESSION_A).sender);
  await sink!(EVENT);
  await waitFor(() => inbox.connections.length === 1, 4000);
  assert.equal(inbox.connections[0]![1]!.session_id, SESSION_A);

  // The runtime row losing its slot binding refuses before any lookup.
  slotOfRowA = undefined;
  const before = lookups.length;
  await assert.rejects(Promise.resolve(sink!(EVENT)), /no longer current/);
  assert.equal(lookups.length, before);
  slotOfRowA = "slot-a";

  // Replacement: the old run is revoked; the successor row gets its own sink and
  // the old sink never drifts onto the successor's sender.
  first.revoke();
  senders.set("row-after-restart", senderFor(inbox, SESSION_A).sender);
  await assert.rejects(Promise.resolve(sink!(EVENT)), /no longer current/);
  const second = makeRun();
  await delegate.listTools(laneContext({ ...claude, rowId: "row-after-restart" }, second.run));
  const successorSink = created.at(-1)!.nativeEventSink;
  assert.ok(successorSink && successorSink !== sink);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inbox.opened(), 1, "nothing more was sent by the revoked run");

  // Without (or with an invalid) accessor, a Claude hold gets no sink.
  for (const claudeInbox of [undefined, { senderFor: "nope" }, null]) {
    const other = createNativeManagedHostLane(input({ claudeInbox: claudeInbox as never }));
    assert.equal(other.status, "armed");
    if (other.status !== "armed") continue;
    const drainOther = other.host.drain;
    scratch.defer(() => drainOther());
    const count: number = created.length;
    await other.host.lane.delegate.listTools(laneContext({ ...claude, rowId: "row-c", conversationId: SESSION_B }, makeRun().run));
    assert.equal(created.length, count + 1);
    assert.equal(created.at(-1)!.nativeEventSink, undefined);
  }
});

const WATCH_EVENT: ManagedNativeEvent = Object.freeze({
  customType: "pi-review-subtask-watch", content: "Watch checkpoint for exec-1.", executions: [],
  delivery: { deliverAs: "steer" as const, triggerTurn: true },
});

test("Claude handoff wait: an event finding no sender is held before any write, re-proved once, and sent at most once to the same run, slot, and conversation; nothing attempted is retried", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  writeLandingSettings(scratch, true);
  await initGitRepo(scratch.workspace);
  const inbox = await listenInbox(scratch, "h");
  const created: NativeManagedConversationOwnerOptions[] = [];
  const lookups: Array<readonly [string, string]> = [];
  interface Wait { readonly rowId: string; readonly conversationId: string; readonly signal: AbortSignal; release(): void; fail(): void }
  const waits: Wait[] = [];
  const senders = new Map<string, NativeClaudeInboxSender>();
  let slotOfRowA: string | undefined = "slot-a";
  const armed = createNativeManagedHostLane({
    platform: "linux",
    broker: laneBroker(),
    ownedAgentDir: scratch.agentDir,
    resolveSlotId: (rowId) => (rowId === "row-a" ? slotOfRowA : undefined),
    settings: { env: {}, agentDir: scratch.agentDir },
    pi: { executable: PI_FILE, version: "9.9.9", launchArgs: ["--offline"] },
    claudeInbox: {
      senderFor: (rowId, conversationId) => { lookups.push([rowId, conversationId]); return senders.get(rowId); },
      waitForSender: (rowId, conversationId, signal) => new Promise<void>((resolve, reject) => {
        waits.push({ rowId, conversationId, signal, release: resolve, fail: () => reject(new Error("handoff gap unresolved")) });
      }),
    },
    testHooks: { ceiling: CEILING, createOwner: (options) => { created.push(options); return createNativeManagedConversationOwner(options); } },
  });
  assert.equal(armed.status, "armed");
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };
  const sinkOf = async (run: NativeMcpLaneRunScope) => {
    await armed.host.lane.delegate.listTools(laneContext(claude, run));
    const sink = created.at(-1)!.nativeEventSink;
    assert.equal(typeof sink, "function");
    return (event: ManagedNativeEvent) => Promise.resolve(sink!(event));
  };
  /** Start one event that finds no sender and resolve once its single wait is pending. */
  const held = async (sink: (event: ManagedNativeEvent) => Promise<void>, event: ManagedNativeEvent = EVENT) => {
    senders.delete("row-a");
    const count = waits.length;
    const attempt = sink(event);
    attempt.catch(() => undefined);
    await waitFor(() => waits.length === count + 1, 4000);
    return { attempt, wait: waits.at(-1)! };
  };

  const first = makeRun();
  const sink = await sinkOf(first.run);

  // The trusted handoff: the wait is asked for the exact row and conversation with
  // the run's own signal, nothing is written while it is pending, and the sender
  // that becomes available for the same logical conversation gets exactly one send.
  {
    const { attempt, wait } = await held(sink);
    assert.deepEqual([wait.rowId, wait.conversationId, wait.signal], ["row-a", SESSION_A, first.run.signal]);
    await settle(50);
    assert.equal(inbox.opened(), 0, "held before any write");
    senders.set("row-a", senderFor(inbox, SESSION_A).sender);
    wait.release();
    await attempt;
    await waitFor(() => inbox.connections.length === 1, 4000);
    assert.equal(inbox.connections[0]![1]!.session_id, SESSION_A);
    assert.ok(lookups.every(([rowId, conversationId]) => rowId === "row-a" && conversationId === SESSION_A),
      "every lookup names the exact runtime row and bound conversation");
  }
  // A current sender needs no wait; a Watch checkpoint takes the same held path.
  await sink(EVENT);
  await waitFor(() => inbox.connections.length === 2, 4000);
  assert.equal(waits.length, 1, "a present sender is never waited for");
  {
    const { attempt, wait } = await held(sink, WATCH_EVENT);
    senders.set("row-a", senderFor(inbox, SESSION_A).sender);
    wait.release();
    await attempt;
    await waitFor(() => inbox.connections.length === 3, 4000);
  }
  await settle(50);
  assert.equal(inbox.opened(), 3, "each event was sent exactly once");

  // Untrusted results of the wait stay unsent: another conversation, a retired
  // sender, a rejected wait, or a lost slot binding.
  {
    const { attempt, wait } = await held(sink);
    senders.set("row-a", senderFor(inbox, SESSION_B).sender);
    wait.release();
    await assert.rejects(attempt, /no current inbox sender/);
  }
  {
    const { attempt, wait } = await held(sink);
    const retired = senderFor(inbox, SESSION_A);
    retired.revoke();
    senders.set("row-a", retired.sender);
    wait.release();
    await assert.rejects(attempt, /no current inbox sender/);
  }
  {
    const { attempt, wait } = await held(sink);
    senders.set("row-a", senderFor(inbox, SESSION_A).sender);
    wait.fail();
    await assert.rejects(attempt, /no current inbox sender/, "a rejected wait sends nothing, even with a sender present");
  }
  {
    const { attempt, wait } = await held(sink);
    slotOfRowA = undefined;
    senders.set("row-a", senderFor(inbox, SESSION_A).sender);
    wait.release();
    await assert.rejects(attempt, /no longer current/);
    slotOfRowA = "slot-a";
  }
  await settle(50);
  assert.equal(inbox.opened(), 3, "no untrusted outcome sent anything");

  // A retired run: its revocation releases a wait that never settles, and the
  // sender appearing on the same row is never targeted.
  {
    const { attempt, wait } = await held(sink);
    senders.set("row-a", senderFor(inbox, SESSION_A).sender);
    first.revoke();
    // Bounded: if revocation stopped releasing the wait, fail instead of hanging
    // (the handoff promise itself stays unresolved throughout).
    let deadline: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("revocation did not release the pending handoff wait")), 4000);
    });
    try {
      await assert.rejects(Promise.race([attempt, expired]), /no longer current/);
    } finally {
      clearTimeout(deadline);
    }
    assert.equal(wait.signal.aborted, true);
  }
  await settle(50);
  assert.equal(inbox.opened(), 3, "the retired run sent nothing");

  // An attempt that started is never waited for again, retried, or redirected:
  // a refused send after the wait (its endpoint is gone) ...
  const second = makeRun();
  const sink2 = await sinkOf(second.run);
  const dead = await listenInbox(scratch, "d");
  const deadSender = senderFor(dead, SESSION_A).sender;
  await dead.close();
  {
    const { attempt, wait } = await held(sink2);
    const [waitsBefore, lookupsBefore] = [waits.length, lookups.length];
    senders.set("row-a", deadSender);
    wait.release();
    await assert.rejects(attempt, /refused the send/);
    assert.equal(waits.length, waitsBefore, "no second wait");
    assert.equal(lookups.length, lookupsBefore + 1, "one post-wait read, then no retry");
  }
  // ... and an unknown outcome, with or without the wait.
  let connects = 0;
  setClaudeInboxConnectorForTests(() => {
    connects += 1;
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) { this.destroy(new Error("reset after write")); callback(); },
    });
    setImmediate(() => socket.emit("connect"));
    return socket;
  });
  t.after(() => setClaudeInboxConnectorForTests(undefined));
  senders.set("row-a", senderFor(inbox, SESSION_A).sender);
  {
    const waitsBefore = waits.length;
    await assert.rejects(sink2(EVENT), /outcome is unknown/);
    assert.equal(waits.length, waitsBefore, "a present sender's unknown outcome never waits");
    assert.equal(connects, 1);
  }
  {
    const { attempt, wait } = await held(sink2);
    const waitsBefore = waits.length;
    senders.set("row-a", senderFor(inbox, SESSION_A).sender);
    wait.release();
    await assert.rejects(attempt, /outcome is unknown/);
    assert.equal(waits.length, waitsBefore);
    assert.equal(connects, 2, "one attempt per event, never resent");
  }
  setClaudeInboxConnectorForTests(undefined);
  await settle(50);
  assert.equal(inbox.opened(), 3, "nothing reached the live inbox from the failed attempts");
  assert.equal(dead.opened(), 0);
});

test("Claude Watch: only the exact current run with its current inbox sender lists and arms it; a revoked sender cannot re-arm or redirect", linuxOnly, async (t) => {
  const scratch = ownedScratch(t);
  writeLandingSettings(scratch, true);
  await initGitRepo(scratch.workspace);
  const inbox = await listenInbox(scratch, "w");
  const managers: ExecutionToolManager[] = [];
  const senders = new Map<string, NativeClaudeInboxSender>();
  const armed = createNativeManagedHostLane({
    platform: "linux",
    broker: laneBroker(),
    ownedAgentDir: scratch.agentDir,
    resolveSlotId: (rowId) => (rowId === "row-a" ? "slot-a" : undefined),
    settings: { env: {}, agentDir: scratch.agentDir },
    pi: { executable: PI_FILE, version: "9.9.9", launchArgs: ["--offline"] },
    claudeInbox: { senderFor: (rowId) => senders.get(rowId) },
    testHooks: {
      ceiling: CEILING,
      createOwner: (options) => {
        const owner = createNativeManagedConversationOwner(options);
        return Object.freeze({
          delegate: owner.delegate,
          prepare: async () => {
            const result = await owner.prepare();
            if (result.status === "ready" && !managers.includes(result.manager)) managers.push(result.manager);
            return result;
          },
        });
      },
    },
  });
  assert.equal(armed.status, "armed");
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const { lane } = armed.host;
  assert.deepEqual(lane.deliveryTools?.map((tool) => tool.name), ["SubtasksWatch"], "the receipt-gated catalog is the canonical Watch");
  assert.equal(lane.preProofTools?.some((tool) => tool.name === "SubtasksWatch"), false, "never in the baseline catalog");

  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };
  const run = makeRun();
  const names = async () => (await lane.delegate.listTools(laneContext(claude, run.run))).map((tool) => tool.name);
  assert.equal((await names()).includes("SubtasksWatch"), false, "no sender: no Watch");
  const started = await lane.delegate.callTool(laneContext(claude, run.run), { name: "SubtasksStart", arguments: { tasks: [queuedTask("claude lane watch")] } });
  assert.equal(started?.isError, false, text(started));
  const manager = managers[0]!;
  const controller = (manager as unknown as { controller: { groups: Map<string, { executionId: string }> } }).controller;
  const executionId = [...controller.groups.keys()][0]!;
  const watch = (after: string) => lane.delegate.callTool(laneContext(claude, run.run), { name: "SubtasksWatch", arguments: { executionId, after } });
  const refused = async (label: string) => {
    const result = await watch("1s");
    assert.equal(result?.isError, true, label);
    assert.match(text(result), /SubtasksWatch is not allowed by this owner's live call policy/, label);
  };

  await refused("no sender");
  senders.set("row-a", senderFor(inbox, SESSION_B).sender);
  await refused("another conversation's sender");
  const current = senderFor(inbox, SESSION_A);
  senders.set("row-a", current.sender);
  assert.deepEqual(await names(), ["SubtasksStart", "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue", "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels"]);
  const ok = await watch("1h");
  assert.equal(ok?.isError, false, text(ok));
  const dueAt = armedWatches(manager).get(executionId)!.subscription.dueAt;

  // Revoked: no longer listed, cannot re-arm, and the armed watch is untouched.
  current.revoke();
  assert.equal((await names()).includes("SubtasksWatch"), false);
  await refused("revoked sender");
  assert.equal(armedWatches(manager).get(executionId)?.subscription.dueAt, dueAt);
  assert.equal(inbox.opened(), 0, "arming sends nothing");

  // Let the gated executor finish; its completion finds no current sender.
  run.revoke();
  writeFileSync(scratch.release, "go\n");
  await settle(300);
  assert.equal(inbox.opened(), 0);
});

/* ------------------------------------------------------------------------- *
 * One row's displayed task count across every canonical kind (#828)          *
 * ------------------------------------------------------------------------- */

/** The single workspace path every gated worker here produces, and the one research
 *  report its shim returns — both asserted exactly in the delivered completion. */
const LANDED_FILE = "landed.txt";
const RESEARCH_REPORT = "Evidence-backed finding: the captured baseline is unchanged.";

/** Saved settings whose only research worker is a fake read-only Codex CLI
 *  app-server: it stays gated until `release` exists, completes exactly one turn
 *  with no workspace write, and records its own pid so this invocation can prove
 *  its owned child settled. */
function writeGatedResearchSettings(scratch: Scratch): void {
  const executor = join(scratch.root, "research-worker.cjs");
  writeFileSync(executor, [
    "#!/usr/bin/env node",
    "const fs=require('node:fs'),readline=require('node:readline');let threadId='thread-'+process.pid,turn=0;",
    pidReceipt(scratch),
    "const send=(value)=>process.stdout.write(JSON.stringify(value)+'\\n');",
    "readline.createInterface({input:process.stdin}).on('line',(line)=>{const request=JSON.parse(line);",
    "if(request.method==='initialize')return send({jsonrpc:'2.0',id:request.id,result:{userAgent:'test-codex'}});",
    "if(request.method==='initialized')return;",
    "if(request.method==='thread/start'||request.method==='thread/resume'){threadId=request.params.threadId||threadId;return send({jsonrpc:'2.0',id:request.id,result:{thread:{id:threadId}}});}",
    `if(request.method==='turn/start'){const turnId='turn-'+(++turn),text=${JSON.stringify(RESEARCH_REPORT)};`,
    "send({jsonrpc:'2.0',id:request.id,result:{turn:{id:turnId}}});",
    "const finish=()=>{send({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text}}});send({jsonrpc:'2.0',method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[{type:'agentMessage',text}]}}});};",
    `const release=${JSON.stringify(scratch.release)};`,
    "const poll=setInterval(()=>{if(fs.existsSync(release)){clearInterval(poll);finish();}},20);return;}",
    "});",
  ].join("\n"), "utf8");
  chmodSync(executor, 0o755);
  writeFileSync(join(scratch.agentDir, "review-gate.json"), JSON.stringify({
    enabled: true,
    executorTimeoutMs: 120_000,
    review: { activeReviewers: [] },
    externalAgents: { researcher: { adapter: "codex-cli", command: executor, execution: {} } },
    execution: {
      maxWorkers: 1,
      workerResources: { researcher: { selection: { source: "external", id: "researcher" }, maxConcurrent: 1 } },
      routes: { execute: [], research: [{ resourceId: "researcher" }] },
    },
  }));
}

/** True once this pid is proven gone: only ESRCH is a settled child. */
function pidSettled(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw error;
  }
}

/** One row's own task record, read where the controller keeps it. */
interface TaskRecord {
  readonly taskId: string;
  readonly state: string;
  readonly report?: string;
  readonly waveRoot?: string;
  readonly inplaceResult?: unknown;
}

/**
 * One canonical `SubtasksStart` kind together with what its OWN production
 * lifecycle owes this row: the terminal state it actually reaches, the completion
 * its own lifecycle publishes, and where its real outcome is readable afterwards.
 * Nothing here widens admission: the kinds are exactly the ones the lane's listed
 * `SubtasksStart` schema declares, and every kind is admitted through the same
 * hosted row with the same settings shape it already ships with.
 */
interface KindCase {
  readonly kind: "execute" | "research" | "inplace";
  /** Saved settings whose single worker stays gated on `scratch.release`. */
  readonly settings: (scratch: Scratch) => void;
  /** The kind's actual successful terminal lifecycle state. */
  readonly terminal: "landed" | "reported";
  /** The kind's canonical completion headline plus one fixture-specific outcome line,
   *  both of which must be present in the delivered event and in the inbox frame. */
  readonly delivered: (taskId: string, scratch: Scratch) => readonly [string, string];
  /** This kind's real canonical outcome, read where it actually happened. */
  readonly outcome: (scratch: Scratch, task: TaskRecord) => void;
}

const KIND_CASES: readonly KindCase[] = [
  {
    // The existing gated execute worker, captured in a wave and landed into the row's workspace.
    kind: "execute",
    settings: (scratch) => writeLandingSettings(scratch, true),
    terminal: "landed",
    delivered: (taskId) => [
      `Task ${taskId} landed independently in the main workspace.`,
      `Landed paths: ${LANDED_FILE}`,
    ],
    outcome: (scratch, task) => {
      assert.ok(existsSync(join(scratch.workspace, LANDED_FILE)), "the captured change landed in the row's own workspace");
      assert.ok(task.waveRoot, "execute captured its work in its own wave root before landing");
      assert.equal(task.inplaceResult, undefined, "an execute task carries no in-place settlement record");
    },
  },
  {
    // A read-only research worker: it reports, and the row's workspace stays untouched.
    kind: "research",
    settings: (scratch) => writeGatedResearchSettings(scratch),
    terminal: "reported",
    delivered: (taskId) => [
      `Research task ${taskId} completed without workspace changes.`,
      RESEARCH_REPORT,
    ],
    outcome: (scratch, task) => {
      assert.equal(task.report, RESEARCH_REPORT, "research published the fixture's report");
      assert.equal(existsSync(join(scratch.workspace, LANDED_FILE)), false, "research wrote nothing in the row's workspace");
      assert.equal(task.inplaceResult, undefined, "a research task carries no in-place settlement record");
    },
  },
  {
    // The same gated executor, run directly in the row's workspace: no capture, no landing.
    kind: "inplace",
    settings: (scratch) => writeLandingSettings(scratch, true),
    terminal: "reported",
    delivered: (taskId, scratch) => [
      `In-place task ${taskId} finished in place in ${scratch.workspace}. Review:`,
      `Workspace changes since launch: added ${LANDED_FILE}`,
    ],
    outcome: (scratch, task) => {
      assert.ok(existsSync(join(scratch.workspace, LANDED_FILE)), "the in-place worker wrote directly in the row's own workspace");
      assert.ok(task.inplaceResult, "in-place settlement carries its own in-place record");
      assert.equal(task.waveRoot, undefined, "in-place runs with no wave capture and nothing to land");
    },
  },
];

/**
 * One kind, one real hosted row, one delivered completion: the row's own
 * `InstanceManager` redraw for that same row goes 1 (native 0 + this one managed
 * task) then 0, captured as a NEW callback after the release, with no second
 * provider turn, no input, and no later tool request driving the drop.
 */
async function taskCountDropsOnCompletion(t: TestHooks, seed: KindCase): Promise<void> {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  seed.settings(scratch);
  // The canonical event the lane's real sink received, kept so the delivered inbox
  // frames are compared against the exact envelope and content, not a prefix.
  const events: ManagedNativeEvent[] = [];
  const harness = realHarness(scratch, (event) => events.push(event));

  // The gated worker is a real child of THIS invocation. Read the pid it recorded
  // while it runs, and prove it is gone after this case's own teardown ran.
  const pidFile = join(scratch.root, "worker.pid");
  let workerPid: number | undefined;
  t.after(async () => {
    if (workerPid === undefined) return;
    const pid = workerPid;
    await waitFor(() => pidSettled(pid), 20_000);
  });

  const inbox = await listenInbox(scratch, "count");
  const row = await harness.createClaude();
  await harness.bindInbox(row, SESSION_A, inbox);
  const view = () => {
    const listed = harness.manager.list().find((candidate) => candidate.id === row);
    assert.ok(listed, "the row is listed");
    return listed;
  };

  // The NATIVE channel is pinned by a positive statement at the row's own observer
  // seam: a COMPLETE observation of this provider harness at a turn end with no
  // background task of its own. Nothing here injects a composed number, so every
  // count the row displays afterwards is native 0 plus the manager's own managed
  // contribution, and any later change to it can come from one channel only.
  const observer = harness.observers.get(row);
  assert.ok(observer, "the live Claude row has its own status observer");
  assert.deepEqual(observer.emit({ busy: true, activeTasks: 0, activeShells: 0 }), { accepted: true },
    "the row accepts its observer's complete observation of an idle provider with no background task");
  assert.deepEqual(harness.redraws.at(-1), { id: row, activeTasks: 0 },
    "a row with no managed run is exactly its stated native count");
  assert.equal(view().busy, true, "the provider turn stays open for the whole run");

  const endpoint = harness.endpoints.get(row);
  assert.ok(endpoint, "the row's managed MCP endpoint is registered");
  // The kind set is read from the lane's OWN listed `SubtasksStart` schema, so this
  // table is checked against what production actually admits, not against a guess.
  const listed = await endpoint.listTools({ signal: request().signal });
  const start = listed.find((tool) => tool.name === "SubtasksStart");
  assert.ok(start, "the hosted row lists the canonical SubtasksStart");
  const declared = (start.inputSchema as {
    readonly properties?: { readonly kind?: { readonly enum?: readonly string[] } };
  }).properties?.kind?.enum;
  assert.deepEqual(declared, KIND_CASES.map((entry) => entry.kind),
    "the cases cover exactly the kinds the canonical schema admits, in its own order");

  const started = await endpoint.callTool({
    name: "SubtasksStart",
    arguments: { kind: seed.kind, tasks: [queuedTask(`row task count ${seed.kind}`)] },
    signal: request().signal,
  });
  assert.equal(started?.isError, false, `the hosted row admits kind ${seed.kind}: ${text(started)}`);
  const manager = harness.owners.managers[0];
  assert.ok(manager, "the lane prepared its real execution manager");
  const controller = (manager as unknown as {
    controller: { groups: Map<string, { executionId: string; tasks: TaskRecord[] }> };
  }).controller;
  const group = [...controller.groups.values()][0];
  assert.ok(group);
  assert.equal(group.tasks.length, 1, "this submission owns exactly one task");
  const task = group.tasks[0]!;

  // One armed Watch on this exact execution, as the report had: the delivered
  // completion must retire it rather than let it fire later.
  const armed = await endpoint.callTool({
    name: "SubtasksWatch",
    arguments: { executionId: group.executionId, after: "1h" },
    signal: request().signal,
  });
  assert.equal(armed?.isError, false, text(armed));
  assert.deepEqual([...armedWatches(manager).keys()], [group.executionId], "one watch is armed on this execution");

  // CHECKPOINT 1 — the row's own redraw, captured on the manager's own `onChange`,
  // carries the managed contribution while the worker is still gated. The count is
  // the manager's composition of the row's stated native 0 and the contribution its
  // lane derives from the lane manager's own authenticated activity census.
  await waitFor(() => harness.redraws.some((entry) => entry.id === row && entry.activeTasks === 1), 20_000);
  assert.deepEqual(harness.redraws.at(-1), { id: row, activeTasks: 1 }, "the same row's redraw counts the one managed task");
  assert.equal(view().activeTasks, 1, "the current projection agrees with that redraw");
  assert.ok(task.state === "queued" || task.state === "capturing" || task.state === "running",
    `the gated ${seed.kind} worker is still active, not settled (state ${task.state})`);
  assert.equal(inbox.opened(), 0, "nothing is delivered before the outcome");

  // Release the worker and await its completion through the run's own inbox. No
  // provider hook is dispatched after the SessionStart inside `bindInbox`, this
  // harness has no terminal to type into, and no fresh list read is used as a
  // barrier for the census's own asynchronous read.
  await waitFor(() => existsSync(pidFile), 20_000);
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0, "the fake worker recorded its own pid");
  workerPid = pid;
  const redrawsAtRelease = harness.redraws.length;
  writeFileSync(scratch.release, "go\n");
  await waitFor(() => task.state === seed.terminal, 20_000);
  assert.equal(task.state, seed.terminal, `kind ${seed.kind} reached its own terminal lifecycle state`);
  seed.outcome(scratch, task);
  await waitFor(() => inbox.connections.length === 1 && inbox.connections[0]!.length === 2, 20_000);
  assert.deepEqual(harness.sinkCalls, [{ kind: "completion", outcome: "sent_unconfirmed" }],
    "the lane's real sink delivered exactly this task's completion");
  // The canonical event itself: this execution, this task, this terminal state, and
  // both of this kind's canonical outcome lines.
  assert.equal(events.length, 1, "one canonical event reaches the owner sink");
  const event = events[0];
  assert.ok(event?.customType === "pi-review-subtask-event" && event.kind === "completion",
    `the delivered event is the canonical completion: ${JSON.stringify(event)}`);
  assert.deepEqual([event.executionId, event.taskId, event.state], [group.executionId, task.taskId, seed.terminal],
    "the event names this execution, this task, and this kind's terminal state");
  const [headline, detail] = seed.delivered(task.taskId, scratch);
  const lines = event.content.split("\n");
  assert.ok(lines[0]?.startsWith(headline), `the event opens with kind ${seed.kind}'s own completion: ${event.content}`);
  assert.ok(lines.includes(detail), `the event carries this fixture's own outcome line: ${event.content}`);
  // And the exact transport: both decoded frames, field for field, with the delivered
  // content equal to the tagged canonical event's content rather than merely starting with it.
  assert.deepEqual(inbox.connections[0], [
    { type: "auth", token: inbox.token },
    { type: "user", session_id: SESSION_A, message: { role: "user", content: formatManagedPrompt(event.content) } },
  ], "the exact bound conversation received exactly this completion envelope");
  assert.equal(armedWatches(manager).size, 0, "the completion retired the armed watch instead of letting it fire later");

  // CHECKPOINT 2 — the drop is CAPTURED, not re-read later: it is a NEW `onChange`
  // for this same row recorded after the release, awaited under a finite bound. With
  // the native channel pinned at 0, this is the same row's count going 1 to 0 as the
  // census stops counting the reported task.
  const sameRowAfterRelease = () => harness.redraws.slice(redrawsAtRelease).filter((entry) => entry.id === row);
  const afterRelease = () => sameRowAfterRelease().at(-1);
  await waitFor(() => afterRelease()?.activeTasks === 0, 20_000);
  assert.deepEqual(afterRelease(), { id: row, activeTasks: 0 }, "the row's own post-release redraw excludes the completed task");
  // The census may legitimately redraw this row's 1 a few times before it first
  // reports 0, so [1, 0] and [1, 1, 0] after the release are both legal. The rebound
  // under test is a return to 1 STRICTLY AFTER this row's first observed 0.
  const firstZero = sameRowAfterRelease().findIndex((entry) => entry.activeTasks === 0);
  assert.equal(sameRowAfterRelease().slice(firstZero + 1).filter((entry) => entry.activeTasks === 1).length, 0,
    "the contribution never came back after the first observed drop to 0");
  assert.deepEqual({ tasks: view().activeTasks, shells: view().activeShells, busy: view().busy }, { tasks: 0, shells: 0, busy: true },
    "the current projection agrees, and the still-open provider turn is the only thing that did not move");

  // Only now is the canonical Inspect asked, so it cannot have driven the drop.
  const inspected = await endpoint.callTool({ name: "SubtasksInspect", arguments: { taskId: task.taskId }, signal: request().signal });
  assert.equal(inspected?.isError, false, text(inspected));
  assert.match(text(inspected), /, 0 active task\(s\)\./);
}

test("end to end: for every canonical SubtasksStart kind the owning row's task count drops from 1 to 0 when that task's own completion is delivered, with no further provider turn", linuxOnly, async (t) => {
  for (const seed of KIND_CASES) {
    await t.test(`kind ${seed.kind} reaches ${seed.terminal}`, (inner) => taskCountDropsOnCompletion(inner, seed));
  }
});
