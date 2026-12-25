import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  __test as instancesTest,
  InstanceManager,
  NATIVE_MCP_CLAUDE_CLEAR_RECOVERY_MIN_CLI_VERSION,
  NATIVE_MCP_CLEAR_CORRELATION_TTL_MS,
  NATIVE_MCP_REVISIT_QUARANTINE_MS,
  NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS,
  type CreateInstanceOptions,
  type InstanceManagerOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunch,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeMcpLaneContext,
  type NativeMcpLaneDelegate,
  type NativeMcpLaneOwner,
  type NativeMcpLaneToolCall,
  type NativeMcpSourceRegistrar,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
  type StatusRegistrar,
} from "../src/session-host/instances";
import { createStatusBroker, type NativeMcpRegistration } from "../src/session-host/broker";
import { createNativeStatusObserverFactory } from "../src/session-host/native-observer-factory";
import {
  proveClaudeTranscriptWindowsIdentity,
  readClaudeConversationContinuation,
  type WindowsClaudeTranscriptIdentity,
} from "../src/session-host/native-claude-continuation";
import { createConnection, type Socket } from "node:net";
import {
  decodeNativeMcpServerFrame,
  encodeNativeMcpClientFrame,
  encodeNativeMcpHello,
  type NativeMcpBootstrap,
  type NativeMcpResponseFrame,
} from "../src/session-host/native-mcp-protocol";
import { createLocalOwningHostService, type OwningHostService } from "../src/session-host/owning-host-service";
import type { NativeMcpArtifactCleanup, NativeMcpLaunchOutcome } from "../src/session-host/native-mcp-launch-prep";
import type { NativeMcpCallToolResult, NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { createNativeSessionToolDelegate, type NativeSessionToolScope } from "../src/session-host/native-session-tool-delegate";
import { sharedManagedToolDescriptor } from "../src/execution/tool";
import { CODEX_CALLBACK_MIN_CLI_VERSION } from "../src/session-host/native-codex-version-probe";
import type { SessionHostsRequestContext } from "../src/session-host/broker";
import type { SessionHostsSnapshot, SessionSpawnInput, SessionSpawnOutcome } from "../src/session-host/protocol";
import type { NativeHookSourceHandlers } from "../src/session-host/broker";
import type { NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { NativeCodexTuiRootFactsSnapshot, NativeCodexTuiRootFactsSource } from "../src/session-host/native-codex-tui-root-facts";
import type { NativeCodexOwnedLaunchPlan, NativeCodexOwnedTuiConnection } from "../src/session-host/native-cli-launch";
import type {
  OwnedCodexBackendLaunchIdentity,
  OwnedCodexBackendLease,
  OwnedCodexBackendReady,
  OwnedCodexBackendSettlement,
  OwnedCodexBackendStatus,
} from "../src/session-host/native-codex-backend";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/**
 * Focused coverage of the OPTIONAL native MCP lane of `InstanceManager` (#682).
 *
 * EVIDENCE SCOPE: synthetic PTYs, an injected fake launch provider, a fake
 * registrar shaped like the broker's `registerNativeMcpSource` (plus one case on
 * the real broker), a fake owner delegate, and a synthetic observer that only
 * calls the context it was handed. No provider binary, relay, or real tool runs;
 * this proves the manager's arming, fencing, revocation, and artifact ownership.
 */

const SERVER_NAME = `pi_review_gate_${"a1".repeat(16)}`;
const UUID_B = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const UUID_C = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";

class SpyPty implements InstancePty {
  static #nextPid = 940_000;
  readonly pid: number;
  cols: number;
  rows: number;
  exited = false;
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = SpyPty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
  }

  onData(_listener: (data: string) => void): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => undefined };
  }
  on(_eventName: "error", _listener: (error: Error) => void): void { /* unused */ }
  removeListener(_eventName: "error", _listener: (error: Error) => void): void { /* unused */ }
  write(_data: string | Buffer): void { /* unused */ }
  resize(_cols: number, _rows: number): void { /* unused */ }
  pause(): void { /* unused */ }
  resume(): void { /* unused */ }
  kill(signal?: string): void {
    // A genuine no-argument kill is the pinned PTY's forced owned-handle
    // operation on a Windows host, where its public kill takes no signal
    // argument. Such a call ends this synthetic child with its own exit event;
    // it is not a POSIX signal and claims none. An explicit `kill(undefined)`
    // is a different call and still changes nothing, and an exited child never
    // exits twice.
    if (arguments.length === 0) {
      this.emitExit(1);
      return;
    }
    if (!this.exited && (signal ?? "SIGHUP") === "SIGTERM") this.emitExit(15);
  }
  emitExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode });
  }
}

class RecordingPiRegistrar implements StatusRegistrar {
  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    return {
      bootstrap: {
        version: 1,
        socketPath: `/synthetic/pi/${instanceId}.sock`,
        token: randomBytes(32).toString("hex"),
        instanceId,
        generation: randomUUID(),
      },
      release: () => undefined,
    };
  }
}

class SpyObserver implements NativeStatusObserver {
  /** Optional per-test reaction to an authenticated hook (default: none). */
  onHook: ((event: NativeHookEvent) => void) | undefined;
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(event: NativeHookEvent): void { this.onHook?.(event); }
  acceptFailure(): void { /* unused */ }
  dispose(): void { /* unused */ }
  identity(value: string | null): boolean {
    const emit = this.context.emitConversationIdentity;
    assert.ok(emit);
    return emit(value);
  }
}

class SpyMcpLease {
  cleanupCount = 0;
  /** #911: how often the owner withdrew this launch's Codex startup catalog. */
  withdrawCount = 0;
  withdrawStartupCatalog(): boolean {
    this.withdrawCount += 1;
    return true;
  }
  readonly root = "/synthetic/mcp-root";
  readonly bootstrapFile = "/synthetic/mcp-root/bootstrap.json";
  /** #1055: when set, cleanup settles only after this gate, like an awaited Windows removal. */
  cleanupGate: Promise<void> | undefined;
  cleanupSettled = false;
  cleanup(): Promise<NativeMcpArtifactCleanup> {
    this.cleanupCount += 1;
    const result = { removed: true } as unknown as NativeMcpArtifactCleanup;
    if (this.cleanupGate === undefined) {
      this.cleanupSettled = true;
      return Promise.resolve(result);
    }
    return this.cleanupGate.then(() => {
      this.cleanupSettled = true;
      return result;
    });
  }
}

interface FakeSource {
  readonly instanceId: string;
  readonly backend: NativeCliBackend;
  readonly endpoint: NativeMcpToolEndpoint;
  releaseCount: number;
  /** The broker-owned identity of the authenticated relay connection, while one is live. */
  connection: object | undefined;
}

class FakeMcpRegistrar implements NativeMcpSourceRegistrar {
  readonly sources: FakeSource[] = [];
  mode: "ok" | "throw" | "foreign" | "bad-token" = "ok";
  registerNativeMcpSource(instanceId: string, backend: NativeCliBackend, endpoint: NativeMcpToolEndpoint): NativeMcpRegistration {
    if (this.mode === "throw") throw new Error("synthetic registrar refusal");
    const source: FakeSource = { instanceId, backend, endpoint, releaseCount: 0, connection: undefined };
    this.sources.push(source);
    return {
      bootstrap: {
        version: 1,
        type: "native_mcp_bootstrap",
        socketPath: `/synthetic/native-mcp/${instanceId}.sock`,
        generation: randomUUID(),
        instanceId: this.mode === "foreign" ? randomUUID() : instanceId,
        backend,
        token: this.mode === "bad-token" ? "not-a-token" : randomBytes(32).toString("hex"),
      },
      release: () => { source.releaseCount += 1; source.connection = undefined; },
      liveConnection: () => source.connection,
    };
  }
}

interface DelegateCall {
  readonly kind: "list" | "call";
  readonly context: NativeMcpLaneContext;
  readonly call?: NativeMcpLaneToolCall;
}

class FakeDelegate implements NativeMcpLaneDelegate {
  readonly calls: DelegateCall[] = [];
  /** When set, `callTool` waits for this promise before answering. */
  gate: Promise<void> | undefined;
  listTools(context: NativeMcpLaneContext): Promise<readonly { name: string; inputSchema: Record<string, unknown> }[]> {
    this.calls.push({ kind: "list", context });
    return Promise.resolve([{ name: "Echo", inputSchema: { type: "object" } }]);
  }
  async callTool(context: NativeMcpLaneContext, call: NativeMcpLaneToolCall): Promise<NativeMcpCallToolResult | undefined> {
    this.calls.push({ kind: "call", context, call });
    if (this.gate !== undefined) await this.gate;
    return { content: [{ type: "text", text: `result for ${context.conversationId}` }] };
  }
}

/** A minimal owned Codex backend lease whose readiness, exit, and settlement the test drives. */
class FakeBackendLease {
  /** Mutable retained root facts this lease's readiness carries. */
  rootFacts: NativeCodexTuiRootFactsSnapshot = Object.freeze({ phase: "bound" as const, rootThreadId: UUID_B });
  readonly readiness: Promise<OwnedCodexBackendReady>;
  readonly settlement: Promise<OwnedCodexBackendSettlement>;
  requestStopCount = 0;
  exited = false;
  #settled = false;
  #resolveReady!: (ready: OwnedCodexBackendReady) => void;
  #resolveSettlement!: (settlement: OwnedCodexBackendSettlement) => void;
  constructor(readonly identity: OwnedCodexBackendLaunchIdentity) {
    this.readiness = new Promise((resolve) => { this.#resolveReady = resolve; });
    this.settlement = new Promise((resolve) => { this.#resolveSettlement = resolve; });
  }
  status(): OwnedCodexBackendStatus {
    return {
      phase: this.#settled ? "settled" : this.exited ? "exited" : this.requestStopCount > 0 ? "stopping" : "ready",
      settled: this.#settled,
      stopRequested: this.requestStopCount > 0,
      exitObserved: this.exited,
    } as unknown as OwnedCodexBackendStatus;
  }
  requestStop(): void { this.requestStopCount += 1; }
  fulfillReady(): void {
    this.#resolveReady({
      endpoint: "ws://127.0.0.1:54321",
      readObserverBearer: () => "synthetic-bearer",
      createTuiConnection: () => ({ endpoint: "ws://127.0.0.1:54321", args: ["--remote", "ws://127.0.0.1:54321"], env: { PATH: "/synthetic/bin" } }),
      tuiRootFacts: {
        current: () => this.rootFacts,
        watch: () => () => undefined,
      } satisfies NativeCodexTuiRootFactsSource,
    } as unknown as OwnedCodexBackendReady);
  }
  settle(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#resolveSettlement({ status: "settled", child: "exited", code: 0, signal: null, stdout: "ended", stderr: "ended" } as unknown as OwnedCodexBackendSettlement);
  }
}

function ownedPlan(cwd: string): NativeCodexOwnedLaunchPlan {
  return {
    backendEnv: { PATH: "/synthetic/bin" },
    renderBackend: (controlArgs: readonly string[], env: NodeJS.ProcessEnv) => ({ file: "/synthetic/bin/codex", args: ["app-server", ...controlArgs], env: { ...env }, cwd }),
    renderTui: (connection: NativeCodexOwnedTuiConnection) => ({ file: "/synthetic/bin/codex", args: ["--interactive", ...connection.args], env: { ...connection.env } as NodeJS.ProcessEnv, cwd }),
  } as unknown as NativeCodexOwnedLaunchPlan;
}

type ProviderMcp = "prepared" | "unavailable" | "silent" | "cross-backend";

interface Harness {
  root: string;
  workspace: string;
  manager: InstanceManager;
  registrar: FakeMcpRegistrar;
  delegate: FakeDelegate;
  observers: Map<string, SpyObserver>;
  spawned: SpyPty[];
  providerCalls: NativeCliLaunchRequest[];
  leases: SpyMcpLease[];
  backendLeases: FakeBackendLease[];
  hookHandlers: Map<string, NativeHookSourceHandlers>;
  setProviderMcp(mode: ProviderMcp): void;
  setProvider(next: NativeCliLaunch): void;
  setPtyFactory(next: (descriptor: InstanceSpawnDescriptor) => InstancePty): void;
}

function makeHarness(label: string, overrides: {
  lane?: "on" | "off";
  pair?: boolean;
  laneOwner?: NativeMcpLaneOwner;
  owned?: boolean;
  /** Replaces the fake delegate behind the default lane owner. */
  delegate?: NativeMcpLaneDelegate;
  /** Extra existing manager options (routed spawn/discovery callbacks, title snapshot). */
  extra?: Partial<InstanceManagerOptions>;
  /** When set, a launch that asks for the Claude inbox receipt is answered `verified` with this version. */
  claudeVersion?: string;
  claudeContinuity?: true;
  /** When set, a launch that asks for the Codex callback receipt is answered `verified` with this version. */
  codexVersion?: string;
  /**
   * #911/#912: when set, the host supplies an exact roster slot and the Claude
   * provider answers with the ordinary Windows protected managed route for this
   * conversation, the only route that carries Windows successor continuity.
   */
  windowsManagedRoute?: string;
} = {}): Harness {
  // The Windows transcript reader compares the exact path reported by the
  // handle. JS realpath can preserve the caller's case or Win32 short names.
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), `prg-native-mcp-lane-${label}-`)));
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic fixture; never executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// Synthetic fixture.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// Synthetic fixture.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n// Synthetic inert fixture.\n", "utf8");
  chmodSync(piExecutable, 0o755);
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  for (const dir of [home, agentDir, workspace]) mkdirSync(dir, { recursive: true });

  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  const observers = new Map<string, SpyObserver>();
  const spawned: SpyPty[] = [];
  const providerCalls: NativeCliLaunchRequest[] = [];
  const leases: SpyMcpLease[] = [];
  const backendLeases: FakeBackendLease[] = [];
  const hookHandlers = new Map<string, NativeHookSourceHandlers>();
  let providerMcp: ProviderMcp = "prepared";

  const defaultProvider: NativeCliLaunch = (backend, request) => {
    providerCalls.push({ ...request, env: {} });
    let nativeMcp: NativeMcpLaunchOutcome | undefined;
    if (request.nativeMcp !== undefined) {
      if (providerMcp === "prepared" || providerMcp === "cross-backend") {
        const lease = new SpyMcpLease();
        leases.push(lease);
        nativeMcp = {
          mcp: "prepared",
          backend: providerMcp === "cross-backend" ? (backend === "claude" ? "codex" : "claude") : backend,
          route: backend === "codex" ? "codex-owned-backend-config" : "claude-mcp-config-file",
          placement: backend === "codex" ? "codex-owned-backend" : "claude-tui",
          serverName: request.nativeMcp.serverName,
          args: [],
          lease,
        } as unknown as NativeMcpLaunchOutcome;
      } else if (providerMcp === "unavailable") {
        nativeMcp = { mcp: "unavailable", backend, reason: "platform-unsupported" } as unknown as NativeMcpLaunchOutcome;
      }
    }
    return {
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: home },
      cwd: request.workspace,
      ...(nativeMcp === undefined ? {} : { nativeMcp }),
      ...(overrides.owned === true && backend === "codex" ? { ownedCodex: ownedPlan(request.workspace) } : {}),
      ...(overrides.claudeVersion !== undefined && request.claudeInboxCompatibility === true
        ? { claudeInboxCompatibility: Object.freeze({ compatibility: "verified", version: overrides.claudeVersion }) }
        : {}),
      ...(overrides.codexVersion !== undefined && request.codexCallbackCompatibility === true
        ? { codexCallbackCompatibility: Object.freeze({ compatibility: "verified", version: overrides.codexVersion }) }
        : {}),
      ...(overrides.windowsManagedRoute !== undefined && backend === "claude" && request.claudeAttachRouting !== undefined
        ? { claudeAttachRouting: {
          launchId: "ab".repeat(16), conversationId: overrides.windowsManagedRoute, attached: false, windowsManaged: true as const,
          refresh: async () => undefined, publish: async () => true,
        } }
        : {}),
    } as NativeCliLaunchDescriptor;
  };
  let provider: NativeCliLaunch = defaultProvider;
  let ptyFactory = (descriptor: InstanceSpawnDescriptor): InstancePty => {
    const pty = new SpyPty(descriptor);
    spawned.push(pty);
    return pty;
  };

  const pair = overrides.pair ?? true;
  const options: InstanceManagerOptions = {
    packageRoot,
    piExecutable,
    statusRegistrar: new RecordingPiRegistrar(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: (backend, request) => provider(backend, request),
    ...(pair
      ? {
        nativeHookRegistrar: {
          registerNativeHookSource: (instanceId, backend, handlers) => (hookHandlers.set(instanceId, handlers), {
            bootstrap: {
              version: 1,
              socketPath: `/synthetic/native/${instanceId}.sock`,
              generation: randomUUID(),
              instanceId,
              backend,
              token: randomBytes(32).toString("hex"),
            },
            release: () => undefined,
          }),
        },
        nativeStatusObserverFactory: (context: NativeStatusObserverContext) => {
          const observer = new SpyObserver(context);
          observers.set(context.rowId, observer);
          return observer;
        },
      }
      : {}),
    ...((overrides.lane ?? "on") === "on"
      ? { nativeMcpLane: overrides.laneOwner ?? { registrar, serverName: SERVER_NAME, delegate: overrides.delegate ?? delegate,
        ...(overrides.claudeContinuity === true ? { claudeContinuity: true } : {}) } }
      : {}),
    ptyFactory: (descriptor) => ptyFactory(descriptor),
    ...(overrides.windowsManagedRoute === undefined ? {} : { claudeAttachSlot: () => "exact-managed-slot" }),
    ...(overrides.owned === true
      ? {
        ownedCodexBackendFactory: (request) => {
          const lease = new FakeBackendLease(request.identity);
          backendLeases.push(lease);
          return lease as unknown as OwnedCodexBackendLease;
        },
      }
      : {}),
    ...overrides.extra,
  };
  let manager: InstanceManager;
  try {
    manager = new InstanceManager(options);
  } catch (error) {
    // A refused construction never reaches the caller's cleanup, so its fixture goes here.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    root,
    workspace,
    manager,
    registrar,
    delegate,
    observers,
    spawned,
    providerCalls,
    leases,
    backendLeases,
    hookHandlers,
    setProviderMcp: (mode) => { providerMcp = mode; },
    setProvider: (next) => { provider = next; },
    setPtyFactory: (next) => { ptyFactory = next; },
  };
}

async function withHarness(
  label: string,
  body: (harness: Harness) => Promise<void>,
  overrides: Parameters<typeof makeHarness>[1] = {},
): Promise<void> {
  const harness = makeHarness(label, overrides);
  try {
    await body(harness);
  } finally {
    for (const lease of harness.backendLeases) lease.settle();
    // #833 (test-only): on a Windows host, disposing the real manager while this
    // fixture's synthetic child is still "live" makes every row wait out the full
    // graceful window for a child that can never exit on its own. After the body
    // has finished unwinding and the fake backend leases have settled, deliver
    // this harness's own simulated exits — `harness.spawned` holds only the
    // SpyPtys this fixture's default factory created, never an injected or real
    // handle — so the unchanged real disposal below sees them as exited. Every
    // body-time assertion, stop/forced-escalation path, and the POSIX cleanup
    // path are untouched.
    if (process.platform === "win32") {
      for (const pty of harness.spawned) if (!pty.exited) pty.emitExit(0);
    }
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
}

const settle = async (): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); };

async function until(condition: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function createClaude(harness: Harness): Promise<string> {
  return harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
}

function sourceFor(harness: Harness, id: string): FakeSource {
  const source = harness.registrar.sources.find((candidate) => candidate.instanceId === id);
  assert.ok(source, "the row registered one MCP source");
  return source;
}

function observerFor(harness: Harness, id: string): SpyObserver {
  const observer = harness.observers.get(id);
  assert.ok(observer);
  return observer;
}

const signal = (): AbortSignal => new AbortController().signal;
const list = (source: FakeSource): Promise<unknown> => source.endpoint.listTools({ signal: signal() });
const call = (source: FakeSource, name = "Echo", args: Record<string, unknown> = { text: "hi" }): Promise<NativeMcpCallToolResult | undefined> =>
  source.endpoint.callTool({ name, arguments: args, signal: signal() });
/** #839: a native Codex CLI call names its provider thread in `_meta.threadId`. */
const codexCall = (
  source: FakeSource,
  name = "Echo",
  args: Record<string, unknown> = { text: "hi" },
  threadId: string | null = UUID_B,
): Promise<NativeMcpCallToolResult | undefined> =>
  source.endpoint.callTool({ name, arguments: args, ...(threadId === null ? {} : { threadId }), signal: signal() });

async function assertRefused(promise: Promise<unknown>, what: string): Promise<void> {
  await assert.rejects(promise, /native MCP lane/, what);
}

test("#911: Agents view continuation keeps one logical owner while an unrelated helper stays unowned", async () => {
  await withHarness("agents-handoff", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    const handlers = harness.hookHandlers.get(id)!;
    const paths = new Map([UUID_B, UUID_C, UUID_D].map((sid) => [sid, join(harness.root, `${sid}.jsonl`)]));
    for (const path of paths.values()) writeFileSync(path, "");
    let now = 100_000;
    const event = (sid: string, fields: Partial<NativeHookEvent>): void => handlers.onEvent(hook({
      session_id: sid, cwd: harness.workspace, transcript_path: paths.get(sid), relayStartedAtMs: now++, ...fields,
    }));
    const start = (sid: string, source: string): void => event(sid, { hook_event_name: "SessionStart", source });
    const pre = (sid: string, key: string): void => event(sid, { hook_event_name: "PreToolUse",
      tool_name: `mcp__${SERVER_NAME}__Echo`, tool_use_id: key });
    // #911: on a native Windows host the lane captures the real transcript handle
    // identity and reads continuations through it. The real prover and reader are only
    // observed here (never replaced); a POSIX lane never calls them. Native mode is the
    // lane's own behavior: a Windows lane starts its witness capture inside the startup
    // dispatch, synchronously.
    let captures = 0;
    let pinned = 0;
    const proofs: WindowsClaudeTranscriptIdentity[] = [];
    const reads: Parameters<typeof readClaudeConversationContinuation>[0][] = [];
    const pending = new Set<Promise<unknown>>();
    const track = <T>(promise: Promise<T>): Promise<T> => {
      pending.add(promise);
      void promise.finally(() => pending.delete(promise)).catch(() => undefined);
      return promise;
    };
    instancesTest.setClaudeWitnessListenerForTests((witness) => {
      if (witness === "capture-started") captures += 1;
      else pinned += 1;
    });
    instancesTest.setClaudeWindowsWitnessIoForTests({
      prove: (query) => track(proveClaudeTranscriptWindowsIdentity(query).then((identity) => {
        if (identity !== undefined) proofs.push(identity);
        return identity;
      })),
      read: (query) => { reads.push(query); return track(readClaudeConversationContinuation(query)); },
    });
    instancesTest.setNativeMcpClearClockForTests(() => now);
    let native = false;
    try {
      start(UUID_B, "startup");
      native = captures > 0;
      if (native) await until(() => pinned > 0, "native predecessor identity pinned", 20_000);
      pre(UUID_B, "toolu_before_left");
      await callWith(source, "toolu_before_left");
      const original = harness.delegate.calls.at(-1)?.context.run;
      assert.ok(original);

      let finish!: () => void;
      harness.delegate.gate = new Promise<void>((resolve) => { finish = resolve; });
      pre(UUID_B, "toolu_in_flight");
      const inFlight = callWith(source, "toolu_in_flight");
      const inFlightSignal = harness.delegate.calls.at(-1)?.context.signal;
      harness.delegate.gate = undefined;

      start(UUID_C, "startup"); // Claude's unrelated helper inherits the launch flags.
      pre(UUID_C, "toolu_helper");
      await assertRefused(callWith(source, "toolu_helper"), "the helper cannot act on the original scope");
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B);
      start(UUID_D, "fork"); // The candidate can arrive before Claude writes its lineage record.
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B);
      pre(UUID_D, "toolu_during_handoff");
      const fresh = callWith(source, "toolu_during_handoff");
      appendFileSync(paths.get(UUID_B)!, `${JSON.stringify({ type: "continued-in", sessionId: UUID_B,
        continuedInSessionId: UUID_D, timestamp: new Date().toISOString() })}\n`);
      await until(() => harness.manager.readNativeConversationIdentity(id)?.conversationId === UUID_D, "continued conversation", 10_000);
      await fresh;
      if (native) {
        assert.ok(reads.length > 0, "the native lane read the continuation");
        for (const query of reads) {
          assert.deepEqual(query.expectWindowsIdentity, proofs[0], "every native read used the pinned handle identity");
          assert.equal("expectIdentity" in query, false, "no numeric identity reaches the native reader");
        }
      } else {
        assert.deepEqual([captures, reads.length], [0, 0], "a POSIX lane never consults the Windows witness");
      }
      assert.equal(inFlightSignal?.aborted, false, "the original MCP connection did not cancel its admitted call");
      finish();
      await inFlight;
      assert.equal(original.signal.aborted, false);
      assert.equal(original.isCurrent(), true);
      pre(UUID_B, "toolu_abandoned");
      await assertRefused(callWith(source, "toolu_abandoned"), "the old foreground process cannot act as the continuation");
      pre(UUID_D, "toolu_after_left");
      await callWith(source, "toolu_after_left");
      assert.equal(harness.delegate.calls.at(-1)?.context.run, original);
      assert.equal(harness.delegate.calls.at(-1)?.context.conversationId, UUID_B, "managed work retains the logical conversation owner");
      assert.equal(source.releaseCount, 0);

      handlers.onFailure?.({ backend: "claude", reason: "input-timeout" });
      assert.equal(original.signal.aborted, false, "a missing hook is not departure");
      pre(UUID_D, "toolu_restored_after_gap");
      await callWith(source, "toolu_restored_after_gap");
      start(UUID_C, "resume");
      assert.equal(original.signal.aborted, true, "an ordinary different conversation inherits no authority");
      pre(UUID_C, "toolu_resume");
      await callWith(source, "toolu_resume");
      start(UUID_D, "resume");
      pre(UUID_D, "toolu_return");
      await callWith(source, "toolu_return");
      assert.equal(harness.delegate.calls.at(-1)?.context.conversationId, UUID_B, "returning to the continuation restores its original owner key");
      assert.equal(source.releaseCount, 0, "resume and return do not spend the transport");
      harness.spawned[0]!.emitExit(0);
      assert.equal(source.releaseCount, 1, "a genuine host-owned process exit still closes this launch");
    } finally {
      // Owned native helper calls settle before the fixture directory is removed.
      harness.spawned[0]?.emitExit(0);
      while (pending.size > 0) await Promise.allSettled([...pending]);
      instancesTest.setClaudeWindowsWitnessIoForTests(undefined);
      instancesTest.setClaudeWitnessListenerForTests(undefined);
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }
  }, { claudeContinuity: true, extra: { nativeStatusObserverFactory: createNativeStatusObserverFactory() },
    ...(process.platform === "win32" ? { windowsManagedRoute: UUID_B } : {}) });
});

test("#911 Windows, real reader: a startup whose proof never answered adopts the late exact record unpinned", async () => {
  await withHarness("agents-handoff-unpinned", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    const handlers = harness.hookHandlers.get(id)!;
    const paths = new Map([UUID_B, UUID_D].map((sid) => [sid, join(harness.root, `${sid}.jsonl`)]));
    for (const path of paths.values()) writeFileSync(path, "");
    let now = 100_000;
    const event = (sid: string, fields: Partial<NativeHookEvent>): void => handlers.onEvent(hook({
      session_id: sid, cwd: harness.workspace, transcript_path: paths.get(sid), relayStartedAtMs: now++, ...fields,
    }));
    const start = (sid: string, source: string): void => event(sid, { hook_event_name: "SessionStart", source });
    const pre = (sid: string, key: string): void => event(sid, { hook_event_name: "PreToolUse",
      tool_name: `mcp__${SERVER_NAME}__Echo`, tool_use_id: key });
    // #911: the real Windows prover and the exact bounded read of the one bound
    // transcript decide the continuation. Verify the missing-record verdict before
    // opening the fork so hosted runners need only one native read in the handoff.
    const absent = process.platform === "win32" ? await readClaudeConversationContinuation({
      transcriptPath: paths.get(UUID_B)!, fromSessionId: UUID_B, toSessionId: UUID_D, notBeforeMs: 0,
    }) : undefined;
    if (process.platform === "win32") assert.equal(absent, false, "the real reader refuses the empty predecessor transcript");
    let captures = 0;
    let pinned = 0;
    const reads: Parameters<typeof readClaudeConversationContinuation>[0][] = [];
    /** Each real reader verdict in the order it answered, so a refusal is observable. */
    const verdicts: boolean[] = [];
    const pending = new Set<Promise<unknown>>();
    const track = <T>(promise: Promise<T>): Promise<T> => {
      pending.add(promise);
      void promise.finally(() => pending.delete(promise)).catch(() => undefined);
      return promise;
    };
    instancesTest.setClaudeWitnessListenerForTests((witness) => {
      if (witness === "capture-started") captures += 1;
      else pinned += 1;
    });
    instancesTest.setClaudeWindowsWitnessIoForTests({
      prove: (query) => track(proveClaudeTranscriptWindowsIdentity(query).then(() => undefined)),
      read: (query) => {
        reads.push(query);
        if (reads.length === 1 && absent === false) {
          // The same exact predecessor file is still empty. Use its verified
          // negative result to exercise the retry ordering, not two cold helpers.
          assert.deepEqual([query.transcriptPath, query.fromSessionId, query.toSessionId], [paths.get(UUID_B), UUID_B, UUID_D]);
          assert.equal(statSync(query.transcriptPath).size, 0);
          verdicts.push(absent);
          return Promise.resolve(absent);
        }
        return track(readClaudeConversationContinuation(query).then((proved) => {
          verdicts.push(proved);
          return proved;
        }));
      },
    });
    instancesTest.setNativeMcpClearClockForTests(() => now);
    try {
      start(UUID_B, "startup");
      const native = captures > 0;
      // The startup miss is settled before the candidate arrives: the proof already
      // answered with no identity, and no predecessor tool hook intervenes.
      await Promise.allSettled([...pending]);
      const current = (): string | undefined => harness.manager.readNativeConversationIdentity(id)?.conversationId;
      assert.equal(current(), UUID_B, "the predecessor is bound and current without any pin");

      // The candidate arrives before Claude writes its lineage record. The
      // predecessor stays current after the negative verdict; POSIX is unchanged.
      start(UUID_D, "fork");
      if (native) {
        await until(() => verdicts.length > 0 && verdicts[0] === false,
          "the exact read of the original transcript refused the candidate before the record landed");
      }
      await settle();
      assert.equal(current(), UUID_B, "no record yet: the candidate is not adopted");

      // The provider then appends the one exact record to the ORIGINAL transcript.
      appendFileSync(paths.get(UUID_B)!, `${JSON.stringify({ type: "continued-in", timestamp: new Date().toISOString(),
        sessionId: UUID_B, continuedInSessionId: UUID_D })}\n`);
      pre(UUID_D, "toolu_after_left");
      const fresh = callWith(source, "toolu_after_left");
      await Promise.all([until(() => current() === UUID_D, "the late exact record is adopted", 10_000), fresh]);
      assert.equal(current(), UUID_D, "the successor is now current");
      assert.equal(harness.delegate.calls.at(-1)?.context.conversationId, UUID_B,
        "the adopted continuation keeps the original logical conversation owner");
      if (native) {
        assert.ok(verdicts[0] === false && verdicts.some((proved) => proved === true),
          "the unpinned lane refused before the record landed, then the real reader approved the late exact record");
        assert.equal(pinned, 0, "the startup proof never pinned a witness");
        for (const query of reads) {
          assert.equal("expectWindowsIdentity" in query, false, "the unpinned read names no handle identity");
          assert.equal("expectIdentity" in query, false, "no numeric identity reaches the native reader");
          assert.deepEqual([query.transcriptPath, query.fromSessionId, query.toSessionId], [paths.get(UUID_B), UUID_B, UUID_D],
            "only the predecessor's own bound transcript is read, for this exact pair");
        }
      } else {
        assert.deepEqual([captures, pinned], [0, 0], "a POSIX lane never consults the Windows witness");
      }
      pre(UUID_B, "toolu_abandoned");
      await assertRefused(callWith(source, "toolu_abandoned"), "the abandoned predecessor cannot act as the continuation");
      harness.spawned[0]!.emitExit(0);
    } finally {
      // Owned native helper calls settle before the fixture directory is removed.
      harness.spawned[0]?.emitExit(0);
      while (pending.size > 0) await Promise.allSettled([...pending]);
      instancesTest.setClaudeWindowsWitnessIoForTests(undefined);
      instancesTest.setClaudeWitnessListenerForTests(undefined);
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }
  }, { claudeContinuity: true, extra: { nativeStatusObserverFactory: createNativeStatusObserverFactory() },
    ...(process.platform === "win32" ? { windowsManagedRoute: UUID_B } : {}) });
});

test("an unwired manager arms nothing and its launch request is unchanged", async () => {
  await withHarness("unwired", async (harness) => {
    const id = await createClaude(harness);
    assert.equal("nativeMcp" in harness.providerCalls[0]!, false, "no MCP option without a lane owner");
    assert.equal(harness.registrar.sources.length, 0);
    assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "alive");
  }, { lane: "off" });
});

test("construction refuses a half-wired or malformed lane owner", () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  assert.throws(() => makeHarness("no-pair", { pair: false }), /requires the nativeHookRegistrar/);
  assert.throws(() => makeHarness("bad-name", { laneOwner: { registrar, delegate, serverName: "review_gate" } }), /serverName/);
  assert.throws(() => makeHarness("bad-delegate", {
    laneOwner: { registrar, serverName: SERVER_NAME, delegate: {} as unknown as NativeMcpLaneDelegate },
  }), /delegate/);
  assert.throws(() => makeHarness("bad-registrar", {
    laneOwner: { registrar: {} as unknown as NativeMcpSourceRegistrar, serverName: SERVER_NAME, delegate },
  }), /registrar/);
});

test("a wired launch hands the provider its own bootstrap and the injected name, and nothing reaches the delegate before proof", async () => {
  await withHarness("unproved", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(source.backend, "claude");
    const option = harness.providerCalls[0]!.nativeMcp;
    assert.ok(option);
    assert.equal(option.serverName, SERVER_NAME);
    assert.equal(option.bootstrap.instanceId, id);
    assert.equal(option.bootstrap.backend, "claude");
    assert.ok(harness.providerCalls[0]!.nativeHook, "the hook arming is unchanged beside it");
    assert.deepEqual(harness.spawned.length, 1);

    await assertRefused(list(source), "listTools is refused before any proved conversation");
    await assertRefused(call(source), "callTool is refused before any proved conversation");
    assert.equal(harness.delegate.calls.length, 0, "no effect while unproved");
    assert.equal(source.releaseCount, 0, "an unproved lane is still armed");
  });
});

/** A host-precomputed catalog built from the canonical Start/Inspect metadata, never copied text. */
function canonicalCatalog(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return (["start", "inspect"] as const).map((action) => {
    const { name, description, parameters } = sharedManagedToolDescriptor(action);
    return { name, description, inputSchema: parameters };
  });
}

function catalogOwner(harness: { registrar: FakeMcpRegistrar; delegate: FakeDelegate }): NativeMcpLaneOwner {
  return { registrar: harness.registrar, serverName: SERVER_NAME, delegate: harness.delegate, preProofTools: canonicalCatalog() };
}

test("an opt-in pre-proof catalog answers discovery only; calls still need proof and revocation ends both", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  await withHarness("pre-proof", async (harness) => {
    const id = await createClaude(harness);
    const source = registrar.sources.find((candidate) => candidate.instanceId === id);
    assert.ok(source);
    const observer = observerFor(harness, id);

    // Early discovery: the canonical metadata, as fresh copies, with no delegate or owner code.
    const early = await list(source) as { inputSchema: Record<string, unknown> }[];
    assert.deepEqual(early, canonicalCatalog());
    assert.deepEqual(early.map((tool) => (tool as unknown as { name: string }).name), ["SubtasksStart", "SubtasksInspect"]);
    early[0]!.inputSchema.type = "mutated";
    assert.deepEqual(await list(source), canonicalCatalog(), "a caller never mutates the fixed catalog");
    // Early execution: refused exactly as before, for a listed name too.
    await assertRefused(call(source, "SubtasksStart", { tasks: [] }), "a listed tool is not callable before proof");
    await assertRefused(call(source, "SubtasksInspect", {}), "discovery grants no execution");
    assert.equal(delegate.calls.length, 0, "nothing reached the delegate before proof");

    // After proof: list and call follow the unchanged proved path.
    assert.equal(observer.identity(UUID_B), true);
    assert.deepEqual(await list(source), [{ name: "Echo", inputSchema: { type: "object" } }]);
    assert.deepEqual(await call(source), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    assert.deepEqual(delegate.calls.map((entry) => entry.kind), ["list", "call"]);

    // After revocation: no static fallback on either path, terminally.
    assert.equal(observer.identity(UUID_C), true);
    assert.equal(source.releaseCount, 1);
    await assertRefused(list(source), "a revoked lane never falls back to the catalog");
    await assertRefused(call(source), "a revoked lane refuses calls");
    assert.equal(delegate.calls.length, 2);
  }, { laneOwner: catalogOwner({ registrar, delegate }) });
});

test("a pre-proof catalog is never served by a lane revoked or stopped before proof", async () => {
  for (const ending of ["declined", "stop"] as const) {
    const registrar = new FakeMcpRegistrar();
    const delegate = new FakeDelegate();
    await withHarness(`pre-proof-${ending}`, async (harness) => {
      if (ending === "declined") harness.setProviderMcp("unavailable");
      const id = await createClaude(harness);
      const source = registrar.sources.find((candidate) => candidate.instanceId === id);
      assert.ok(source);
      if (ending === "stop") {
        assert.deepEqual(await list(source), canonicalCatalog(), "armed and current before the stop");
        assert.equal((await harness.manager.stop(id, { confirmed: true })).status, "exited");
      }
      assert.equal(source.releaseCount, 1, "the lane was revoked");
      await assertRefused(list(source), `no catalog after ${ending}`);
      await assertRefused(call(source, "SubtasksStart", {}), `no call after ${ending}`);
      assert.equal(delegate.calls.length, 0);
    }, { laneOwner: catalogOwner({ registrar, delegate }) });
  }
});

test("construction refuses a malformed pre-proof catalog", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  const [start] = canonicalCatalog();
  const cyclic: Record<string, unknown> = { type: "object" };
  cyclic.self = cyclic;
  const sparse: unknown[] = [start];
  sparse.length = 2;
  for (const preProofTools of [
    "SubtasksStart",
    [{ name: "", inputSchema: { type: "object" } }],
    [{ name: "SubtasksStart" }],
    [{ name: "SubtasksStart", inputSchema: {} }],
    [{ name: "SubtasksStart", inputSchema: { type: "string" } }],
    [{ name: "x".repeat(129), inputSchema: { type: "object" } }],
    [{ name: "SubtasksStart", inputSchema: cyclic }],
    [{ name: "SubtasksStart", inputSchema: { type: "object", maximum: 1n } }],
    sparse,
    [{ ...start, title: "extra" }],
    [start, start],
  ]) {
    assert.throws(() => makeHarness("bad-catalog", {
      laneOwner: { registrar, serverName: SERVER_NAME, delegate, preProofTools } as unknown as NativeMcpLaneOwner,
    }), /preProofTools/);
  }
  // The boundary values themselves are accepted.
  await withHarness("edge-catalog", async () => undefined, {
    laneOwner: { registrar, serverName: SERVER_NAME, delegate, preProofTools: [{ name: "x".repeat(128), inputSchema: { type: "object" } }] },
  });
});

test("a proved lane reaches the delegate with host-proved context only, and binds once", async () => {
  await withHarness("proved", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);

    assert.deepEqual(await list(source), [{ name: "Echo", inputSchema: { type: "object" } }]);
    const result = await call(source, "Echo", { text: "hi", conversationId: UUID_C, rowId: "forged" });
    assert.deepEqual(result, { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    const [listed, called] = harness.delegate.calls;
    assert.ok(listed && called);
    for (const entry of [listed, called]) {
      assert.equal(entry.context.rowId, id);
      assert.equal(entry.context.backend, "claude");
      assert.equal(entry.context.workspace, realpathSync(harness.workspace));
      assert.equal(entry.context.conversationId, UUID_B, "model-claimed arguments never change the bound conversation");
      assert.ok(Object.isFrozen(entry.context));
      assert.equal(entry.context.isCurrent(), true);
    }
    assert.deepEqual(called.call, { name: "Echo", arguments: { text: "hi", conversationId: UUID_C, rowId: "forged" } });

    // A repeated identical proof keeps the binding.
    assert.equal(observer.identity(UUID_B), true);
    await list(source);
    assert.equal(source.releaseCount, 0);
  });
});

test("an observed identity change revokes the lane for good; it never follows the new conversation", async () => {
  await withHarness("change", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    await list(source);
    const old = harness.delegate.calls[0]!.context;

    assert.equal(observer.identity(UUID_C), true, "the row itself still follows the provider");
    assert.equal(source.releaseCount, 1, "the broker registration is released");
    assert.equal(old.isCurrent(), false, "an old context no longer proves anything");
    assert.equal(old.signal.aborted, true);
    const before = harness.delegate.calls.length;
    await assertRefused(list(source), "a revoked lane refuses list");
    await assertRefused(call(source), "a revoked lane refuses call");

    // Even returning to the originally bound conversation does not revive it.
    assert.equal(observer.identity(UUID_B), true);
    await assertRefused(call(source), "revocation is terminal");
    assert.equal(harness.delegate.calls.length, before);
    assert.equal(source.releaseCount, 1, "release happens once");
  });
});

test("an observed identity loss or a lost observation generation revokes the lane", async () => {
  await withHarness("loss", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    await list(source);
    assert.equal(observerFor(harness, id).identity(null), true);
    assert.equal(source.releaseCount, 1);
    await assertRefused(call(source), "identity loss revokes");
  });
  await withHarness("invalidate", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    await list(source);
    const capture = harness.manager.nativeStatusCapture(id);
    assert.ok(capture);
    capture.invalidate();
    assert.equal(source.releaseCount, 1);
    await assertRefused(call(source), "a lost generation revokes");
  });
});

test("a result that completes after revocation is never exposed", async () => {
  await withHarness("stale-result", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = call(source);
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;
    assert.equal(context.isCurrent(), true);

    assert.equal(observer.identity(UUID_C), true);
    assert.equal(context.signal.aborted, true, "the delegate's signal is aborted on revocation");
    assert.equal(context.isCurrent(), false);
    open();
    await assertRefused(pending, "the old result is discarded");
  });
});

test("a client-cancelled signal reaches the delegate through the combined signal", async () => {
  await withHarness("client-cancel", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    const controller = new AbortController();
    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = source.endpoint.callTool({ name: "Echo", arguments: {}, signal: controller.signal });
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;
    controller.abort();
    assert.equal(context.signal.aborted, true);
    assert.equal(context.isCurrent(), false);
    open();
    await assertRefused(pending, "a cancelled call's late result is discarded");
    assert.equal(source.releaseCount, 0, "a single cancelled call does not revoke the lane");
  });
});

function runOf(context: NativeMcpLaneContext): NonNullable<NativeMcpLaneContext["run"]> {
  const run = context.run;
  assert.ok(run, "the manager supplies the exact-run scope");
  return run;
}

test("successive calls on one lane share one frozen exact-run scope that a request cancellation never ends", async () => {
  await withHarness("run-scope-shared", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    await list(source);
    await call(source);
    const [first, second] = harness.delegate.calls;
    assert.ok(first && second);
    const run = runOf(first.context);
    assert.equal(runOf(second.context), run, "the same lane hands every call the same run object");
    assert.ok(Object.isFrozen(run));
    assert.notEqual(run.signal, first.context.signal, "the run lifetime is not a request signal");
    assert.notEqual(run.signal, second.context.signal);
    assert.equal(run.isCurrent(), true);
    assert.equal(run.signal.aborted, false);
    assert.deepEqual(second.call, { name: "Echo", arguments: { text: "hi" } }, "the run proof never enters MCP arguments");

    // One request's cancellation ends only that call's context.
    const controller = new AbortController();
    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = source.endpoint.callTool({ name: "Echo", arguments: {}, signal: controller.signal });
    await settle();
    const cancelled = harness.delegate.calls.at(-1)!.context;
    assert.equal(runOf(cancelled), run);
    controller.abort();
    assert.equal(cancelled.signal.aborted, true);
    assert.equal(cancelled.isCurrent(), false);
    assert.equal(run.signal.aborted, false, "a request abort is not run loss");
    assert.equal(run.isCurrent(), true);
    open();
    await assertRefused(pending, "the cancelled call's late result is still discarded");
    harness.delegate.gate = undefined;

    // The lane keeps serving with the same run scope.
    const result = await call(source);
    assert.deepEqual(result, { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    assert.equal(runOf(harness.delegate.calls.at(-1)!.context), run);
    assert.equal(source.releaseCount, 0);
  });
});

test("an exact-run revocation ends both the call context and the run scope, terminally", async () => {
  await withHarness("run-scope-revoked", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = call(source);
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;
    const run = runOf(context);
    assert.equal(run.isCurrent(), true);

    assert.equal(observer.identity(UUID_C), true);
    assert.equal(context.signal.aborted, true);
    assert.equal(context.isCurrent(), false);
    assert.equal(run.signal.aborted, true, "revocation aborts the run lifetime");
    assert.equal(run.isCurrent(), false);
    open();
    await assertRefused(pending, "the in-flight result is discarded");

    // Returning to the originally bound conversation revives neither.
    assert.equal(observer.identity(UUID_B), true);
    assert.equal(run.isCurrent(), false, "revocation is terminal for the run scope");
    await assertRefused(call(source), "the revoked lane stays dead");
  });
  for (const ending of ["stop", "exit"] as const) {
    await withHarness(`run-scope-${ending}`, async (harness) => {
      const id = await createClaude(harness);
      const source = sourceFor(harness, id);
      assert.equal(observerFor(harness, id).identity(UUID_B), true);
      await list(source);
      const run = runOf(harness.delegate.calls.at(-1)!.context);
      if (ending === "stop") {
        assert.equal((await harness.manager.stop(id, { confirmed: true })).status, "exited");
      } else {
        harness.spawned[0]!.emitExit(0);
        await settle();
      }
      await until(() => run.signal.aborted, `${ending}: the run lifetime to end`);
      assert.equal(run.isCurrent(), false, `${ending}: the run is no longer current`);
    });
  }
});

test("a replacement launch proving the same conversation never shares the old run scope", async () => {
  await withHarness("run-scope-replacement", async (harness) => {
    const a = await createClaude(harness);
    const sourceA = sourceFor(harness, a);
    assert.equal(observerFor(harness, a).identity(UUID_B), true);
    await list(sourceA);
    const runA = runOf(harness.delegate.calls.at(-1)!.context);
    harness.spawned[0]!.emitExit(0);
    await settle();
    assert.equal(runA.signal.aborted, true);

    const b = await createClaude(harness);
    const sourceB = sourceFor(harness, b);
    assert.equal(observerFor(harness, b).identity(UUID_B), true, "the replacement proves the same conversation string");
    await list(sourceB);
    const contextB = harness.delegate.calls.at(-1)!.context;
    assert.equal(contextB.conversationId, UUID_B);
    const runB = runOf(contextB);
    assert.notEqual(runB, runA, "a same-conversation replacement is a different run");
    assert.notEqual(runB.signal, runA.signal);
    assert.equal(runB.isCurrent(), true);
    assert.equal(runA.isCurrent(), false, "the replaced run never becomes current again");
    assert.equal(runA.signal.aborted, true);
    await assertRefused(list(sourceA), "the replaced lane stays dead");
  });
});

test("lanes are per row: one row's proof or stop never reaches another", async () => {
  await withHarness("cross-row", async (harness) => {
    const a = await createClaude(harness);
    const b = await createClaude(harness);
    const sourceA = sourceFor(harness, a);
    const sourceB = sourceFor(harness, b);
    assert.notEqual(sourceA, sourceB);
    assert.equal(observerFor(harness, a).identity(UUID_B), true);

    await list(sourceA);
    await assertRefused(list(sourceB), "row B is not proved by row A's identity");
    assert.equal(observerFor(harness, b).identity(UUID_C), true);
    await call(sourceB);
    assert.equal(harness.delegate.calls.at(-1)!.context.rowId, b);
    assert.equal(harness.delegate.calls.at(-1)!.context.conversationId, UUID_C);

    const result = await harness.manager.stop(a, { confirmed: true });
    assert.equal(result.status, "exited");
    await until(() => sourceA.releaseCount === 1, "row A's registration to be released");
    await assertRefused(call(sourceA), "a stopped row's endpoint is dead");
    await call(sourceB);
    assert.equal(sourceB.releaseCount, 0, "row B is untouched");
    assert.equal(harness.leases[0]!.cleanupCount, 1, "row A's staged MCP files are released after its exit");
    assert.equal(harness.leases[1]!.cleanupCount, 0);
  });
});

test("the child's exit releases the registration, then the owned MCP artifact lease exactly once", async () => {
  await withHarness("exit", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    assert.equal(harness.leases.length, 1);
    assert.equal(harness.leases[0]!.cleanupCount, 0, "a live child keeps its staged files");
    harness.spawned[0]!.emitExit(0);
    await settle();
    assert.equal(source.releaseCount, 1);
    assert.equal(harness.leases[0]!.cleanupCount, 1);
    await assertRefused(call(source), "an exited row's endpoint is dead");
    await disposeInstanceManager(harness.manager);
    assert.equal(source.releaseCount, 1);
    assert.equal(harness.leases[0]!.cleanupCount, 1, "disposal never releases twice");
  });
});

test("#1055: disposal waits for an owned MCP lease cleanup that is still removing artifacts", async () => {
  await withHarness("dispose-awaits-cleanup", async (harness) => {
    await createClaude(harness);
    const lease = harness.leases[0]!;
    let release!: () => void;
    lease.cleanupGate = new Promise<void>((resolve) => { release = resolve; });
    harness.spawned[0]!.emitExit(0);
    await settle();
    assert.equal(lease.cleanupCount, 1, "the exit started the lease cleanup");
    let disposed = false;
    const disposal = harness.manager.dispose().then(() => { disposed = true; });
    await settle();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.equal(disposed, false, "disposal does not report done while the cleanup is pending");
    release();
    await disposal;
    assert.equal(lease.cleanupSettled, true, "the cleanup settled before disposal resolved");
    assert.equal(lease.cleanupCount, 1, "disposal never starts a second cleanup");
  });
});

test("a declined, silent, or cross-backend MCP preparation leaves the launch unchanged and revokes the lane", async () => {
  for (const mode of ["unavailable", "silent", "cross-backend"] as const) {
    await withHarness(`declined-${mode}`, async (harness) => {
      harness.setProviderMcp(mode);
      const id = await createClaude(harness);
      const source = sourceFor(harness, id);
      assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "alive", `${mode}: the launch proceeds`);
      assert.equal(source.releaseCount, 1, `${mode}: the unused registration is released`);
      assert.equal(observerFor(harness, id).identity(UUID_B), true, `${mode}: status identity is unaffected`);
      await assertRefused(call(source), `${mode}: a declined lane never reaches the delegate`);
      assert.equal(harness.delegate.calls.length, 0);
      if (mode === "cross-backend") {
        // The staged files still belong to this launch and go with its settlement.
        harness.spawned[0]!.emitExit(0);
        await settle();
        assert.equal(harness.leases[0]!.cleanupCount, 1);
      }
    });
  }
});

test("a throwing, foreign, or malformed-bootstrap registrar arms no MCP option and never breaks the launch", async () => {
  for (const mode of ["throw", "foreign", "bad-token"] as const) {
    await withHarness(`registrar-${mode}`, async (harness) => {
      harness.registrar.mode = mode;
      const id = await createClaude(harness);
      assert.equal("nativeMcp" in harness.providerCalls[0]!, false, `${mode}: no MCP option`);
      assert.ok(harness.providerCalls[0]!.nativeHook, `${mode}: status arming is unchanged`);
      assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "alive");
      if (mode !== "throw") assert.equal(harness.registrar.sources[0]!.releaseCount, 1, `${mode}: an unusable registration is released`);
    });
  }
});

test("a failed spawn releases the registration and the staged MCP files at once", async () => {
  await withHarness("spawn-fail", async (harness) => {
    harness.setPtyFactory(() => { throw new Error("synthetic spawn failure"); });
    const id = await createClaude(harness);
    await settle();
    assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "error");
    assert.equal(sourceFor(harness, id).releaseCount, 1);
    assert.equal(harness.leases[0]!.cleanupCount, 1, "no child can read them, so they go now");
  });
});

test("a preparation that answers after the launch was abandoned has its MCP files released and its lane dead", async () => {
  await withHarness("stale-preparation", async (harness) => {
    let answer: (() => void) | undefined;
    let pendingRequest: NativeCliLaunchRequest | undefined;
    const lease = new SpyMcpLease();
    harness.setProvider((backend, request) => new Promise<NativeCliLaunchDescriptor>((resolve) => {
      pendingRequest = request;
      answer = () => resolve({
        file: `/synthetic/bin/${backend}`,
        args: ["--interactive"],
        env: { PATH: "/synthetic/bin" },
        cwd: request.workspace,
        nativeMcp: {
          mcp: "prepared", backend, route: "claude-mcp-config-file", placement: "claude-tui",
          serverName: SERVER_NAME, args: [], lease,
        } as unknown as NativeMcpLaunchOutcome,
      });
    }));
    const created = harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => answer !== undefined, "the provider to be invoked");
    assert.ok(pendingRequest?.nativeMcp);
    const id = pendingRequest.nativeMcp.bootstrap.instanceId;
    const source = sourceFor(harness, id);
    await harness.manager.shutdown();
    await created;
    assert.equal(source.releaseCount, 1, "the abandoned launch's registration is released");

    answer!();
    await settle();
    await settle();
    assert.equal(lease.cleanupCount, 1, "a late preparation's staged files are released");
    assert.equal(harness.spawned.length, 0);
    await assertRefused(call(source), "the abandoned lane never reaches the delegate");
    assert.equal(harness.delegate.calls.length, 0);
  });
});

test("the real broker accepts the manager's lane endpoint and the source is gone after exit", async () => {
  const broker = await createStatusBroker();
  const delegate = new FakeDelegate();
  const harness = makeHarness("real-broker", { laneOwner: { registrar: broker, serverName: SERVER_NAME, delegate } });
  try {
    const id = await createClaude(harness);
    const option = harness.providerCalls[0]!.nativeMcp;
    assert.ok(option);
    assert.equal(option.bootstrap.instanceId, id);
    assert.equal(option.bootstrap.socketPath, broker.socketPath);
    const counts = (broker as unknown as { __nativeMcpLaneCountsForTests(): { sources: number } }).__nativeMcpLaneCountsForTests;
    assert.equal(counts.call(broker).sources, 1);
    harness.spawned[0]!.emitExit(0);
    await settle();
    assert.equal(counts.call(broker).sources, 0, "the broker source is released with the run");
    assert.equal(harness.leases[0]!.cleanupCount, 1);
  } finally {
    await disposeInstanceManager(harness.manager);
    await broker.dispose();
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an owned Codex lane is fenced on its exact backend and revoked when that backend settles", async () => {
  await withHarness("owned-codex", async (harness) => {
    const created = harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
    await until(() => harness.backendLeases.length === 1, "the owned backend to be created");
    const backendLease = harness.backendLeases[0]!;
    backendLease.fulfillReady();
    const id = await created;
    await until(() => harness.spawned.length === 1, "the TUI to spawn");
    assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "alive");
    const option = harness.providerCalls[0]!.nativeMcp;
    assert.ok(option);
    assert.equal(option.bootstrap.backend, "codex");
    const source = sourceFor(harness, id);

    await assertRefused(codexCall(source), "an unproved Codex lane is refused");
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    await codexCall(source);
    assert.equal(harness.delegate.calls.at(-1)!.context.backend, "codex");
    assert.equal(harness.delegate.calls.at(-1)!.context.conversationId, UUID_B);

    // An in-flight call whose backend exits while the TUI stays alive.
    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = codexCall(source);
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;
    const before = harness.delegate.calls.length;
    backendLease.exited = true;
    assert.equal(harness.spawned[0]!.exited, false, "the TUI is still alive");
    assert.equal(context.isCurrent(), false, "a known-ended backend fails the fence");
    await assertRefused(codexCall(source), "a new call never reaches the delegate");
    assert.equal(harness.delegate.calls.length, before);
    open();
    await assertRefused(pending, "the in-flight result is discarded");

    backendLease.settle();
    await until(() => source.releaseCount === 1, "the registration to be released on backend settlement");
    assert.equal(context.signal.aborted, true);
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the status identity is untouched");
  }, { owned: true });
});

async function launchOwnedCodex(
  harness: Harness,
  extra: Partial<CreateInstanceOptions> = {},
): Promise<{ id: string; backendLease: FakeBackendLease }> {
  const created = harness.manager.create({ workspace: harness.workspace, backend: "codex", ...extra } as CreateInstanceOptions);
  await until(() => harness.backendLeases.length === 1, "the owned backend to be created");
  const backendLease = harness.backendLeases[0]!;
  backendLease.fulfillReady();
  const id = await created;
  await until(() => harness.spawned.length === 1, "the TUI to spawn");
  return { id, backendLease };
}

test("an authenticated root Claude SessionEnd for the bound conversation revokes only the lane", async () => {
  await withHarness("claude-session-end", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    const handlers = harness.hookHandlers.get(id);
    assert.ok(handlers);

    // A subagent's SessionEnd, or one for another session, changes nothing.
    handlers.onEvent({ backend: "claude", hook_event_name: "SessionEnd", session_id: UUID_B, agent_id: "child-agent" } as unknown as NativeHookEvent);
    handlers.onEvent({ backend: "claude", hook_event_name: "SessionEnd", session_id: UUID_C } as unknown as NativeHookEvent);
    assert.equal(source.releaseCount, 0);

    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = call(source);
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;
    const before = harness.delegate.calls.length;

    handlers.onEvent({ backend: "claude", hook_event_name: "SessionEnd", session_id: UUID_B } as unknown as NativeHookEvent);
    assert.equal(harness.spawned[0]!.exited, false, "the PTY is still alive");
    assert.equal(source.releaseCount, 1, "the registration is released");
    assert.equal(context.signal.aborted, true);
    await assertRefused(call(source), "a new request never reaches the delegate");
    assert.equal(harness.delegate.calls.length, before);
    open();
    await assertRefused(pending, "the pending result is discarded");
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the saved UUID is intact");
  });
});

test("an owned Codex root withdrawal revokes the lane without backend exit or identity loss", async () => {
  await withHarness("codex-root-withdrawn", async (harness) => {
    const { id, backendLease } = await launchOwnedCodex(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    await codexCall(source);

    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = codexCall(source);
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;
    const before = harness.delegate.calls.length;

    backendLease.rootFacts = Object.freeze({ phase: "withdrawn" as const, withdrawal: "generation-closed" as const, closeReason: "client-closed" } as NativeCodexTuiRootFactsSnapshot);
    assert.equal(context.isCurrent(), false, "the endpoint fence reads the withdrawal");
    await assertRefused(codexCall(source), "a new request never reaches the delegate");
    assert.equal(harness.delegate.calls.length, before);

    // The observer publishes its ordinary unknown snapshot; no identity loss.
    assert.equal(observer.context.emit({ busy: null, pendingInput: null, activeTasks: null, activeShells: null }).accepted, true);
    assert.equal(source.releaseCount, 1, "the registration is released when the observer publishes");
    assert.equal(context.signal.aborted, true);
    assert.equal(backendLease.exited, false, "the backend is still running");
    assert.equal(harness.spawned[0]!.exited, false, "the TUI is still running");
    open();
    await assertRefused(pending, "the pending result is discarded");
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the saved UUID is intact");
  }, { owned: true });
});

test("#839: an owned Codex call is served only when it names the bound root thread", async () => {
  await withHarness("codex-thread-key", async (harness) => {
    const { id } = await launchOwnedCodex(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    await codexCall(source);
    assert.equal(harness.delegate.calls.at(-1)!.context.conversationId, UUID_B);
    const before = harness.delegate.calls.length;
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_C), "another thread (a previous root or a child agent)");
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, null), "a call naming no thread");
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, "not a thread"), "a malformed thread key");
    assert.equal(harness.delegate.calls.length, before, "none reaches the delegate");
    assert.equal(source.releaseCount, 0, "a refused call revokes nothing");
    await codexCall(source);
    // Discovery names no thread and stays served.
    await list(source);
  }, { owned: true });
});

test("#839: an owned Codex in-session successor root opens a new scope on the same transport", async () => {
  await withHarness("codex-successor", async (harness) => {
    const { id, backendLease } = await launchOwnedCodex(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    await codexCall(source);

    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const pending = codexCall(source);
    await settle();
    const context = harness.delegate.calls.at(-1)!.context;

    // /new: the relay re-arms on C under a newer selection; the observer reports
    // the previous identity lost. The scope ends at once; the transport stays.
    backendLease.rootFacts = Object.freeze({ phase: "candidate" as const, selection: 1, candidateThreadId: UUID_C, asyncInput: "none" as const });
    assert.equal(observer.identity(null), true);
    assert.equal(context.signal.aborted, true, "the previous root's in-flight call is aborted");
    assert.equal(source.releaseCount, 0, "the registration is kept");
    open();
    await assertRefused(pending, "the previous root's result is discarded");
    harness.delegate.gate = undefined;
    const before = harness.delegate.calls.length;
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_B), "the previous root, between roots");
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_C), "the successor before its own identity");
    assert.equal(harness.delegate.calls.length, before);

    // The successor's own validated identity opens its scope.
    assert.equal(observer.identity(UUID_C), true);
    await codexCall(source, "Echo", { text: "hi" }, UUID_C);
    assert.equal(harness.delegate.calls.at(-1)!.context.conversationId, UUID_C);
    assert.notEqual(harness.delegate.calls.at(-1)!.context.run, context.run, "a new exact-run object");
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_B), "the previous root after the switch");
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C);

    // /resume back to B: one more successor, served again with no quarantine.
    backendLease.rootFacts = Object.freeze({ phase: "bound" as const, selection: 2, rootThreadId: UUID_B, asyncInput: "none" as const });
    assert.equal(observer.identity(null), true);
    assert.equal(observer.identity(UUID_B), true);
    await codexCall(source);
    assert.equal(harness.delegate.calls.at(-1)!.context.conversationId, UUID_B);
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_C), "the thread it left");
    assert.equal(source.releaseCount, 0);
  }, { owned: true });
});

test("#839: a Codex identity loss without a newer relay selection, or an unproved successor, still revokes", async () => {
  // No newer selection: an ordinary loss.
  await withHarness("codex-loss", async (harness) => {
    const { id } = await launchOwnedCodex(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    assert.equal(observerFor(harness, id).identity(null), true);
    assert.equal(source.releaseCount, 1);
    await assertRefused(codexCall(source), "a revoked lane");
  }, { owned: true });

  for (const mode of ["other-thread", "withdrawn", "same-selection"] as const) {
    await withHarness(`codex-unproved-${mode}`, async (harness) => {
      const { id, backendLease } = await launchOwnedCodex(harness);
      const source = sourceFor(harness, id);
      const observer = observerFor(harness, id);
      assert.equal(observer.identity(UUID_B), true);
      backendLease.rootFacts = Object.freeze({ phase: "candidate" as const, selection: 1, candidateThreadId: UUID_C, asyncInput: "none" as const });
      assert.equal(observer.identity(null), true);
      assert.equal(source.releaseCount, 0, `${mode}: the successor transition began`);
      if (mode === "withdrawn") {
        backendLease.rootFacts = Object.freeze({ phase: "withdrawn" as const, withdrawal: "work-on-another-thread" as const });
      } else if (mode === "same-selection") {
        backendLease.rootFacts = Object.freeze({ phase: "candidate" as const, candidateThreadId: UUID_C, asyncInput: "none" as const });
      }
      observer.identity(mode === "other-thread" ? UUID_D : UUID_C);
      assert.equal(source.releaseCount, 1, `${mode}: an unproved successor revokes the lane`);
      await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_C), `${mode}: nothing is served`);
    }, { owned: true });
  }
});

test("#839: a Codex successor's own new MCP server lists once in the gap and calls after the successor's identity", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  await withHarness("codex-successor-gap-list", async (harness) => {
    const { id, backendLease } = await launchOwnedCodex(harness);
    const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    await codexCall(source);

    backendLease.rootFacts = Object.freeze({ phase: "candidate" as const, selection: 1, candidateThreadId: UUID_C, asyncInput: "none" as const });
    assert.equal(observer.identity(null), true);
    const before = delegate.calls.length;
    // The successor thread's new server lists once, before its workspace check:
    // metadata only, never the delegate.
    assert.deepEqual(toolNamesOf(await list(source)), canonicalCatalog().map((tool) => tool.name));
    await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_C), "no call before the successor's identity");
    assert.equal(delegate.calls.length, before, "the gap reaches no delegate");

    // Validated: its calls work with no second listing.
    assert.equal(observer.identity(UUID_C), true);
    await codexCall(source, "Echo", { text: "hi" }, UUID_C);
    assert.deepEqual(delegate.calls.slice(before).map((entry) => entry.kind), ["call"]);
    assert.equal(delegate.calls.at(-1)!.context.conversationId, UUID_C);
  }, { owned: true, laneOwner: catalogOwner({ registrar, delegate }) });

  // An unproved loss revokes: the catalog is never served after it.
  const lostRegistrar = new FakeMcpRegistrar();
  await withHarness("codex-loss-no-catalog", async (harness) => {
    const { id } = await launchOwnedCodex(harness);
    const source = lostRegistrar.sources.find((candidate) => candidate.instanceId === id)!;
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    assert.equal(observer.identity(null), true);
    assert.equal(source.releaseCount, 1);
    await assertRefused(list(source), "a revoked lane never serves the catalog");
  }, { owned: true, laneOwner: catalogOwner({ registrar: lostRegistrar, delegate: new FakeDelegate() }) });
});

test("#839: a restored owned Codex row accepts only its exact restore's in-session successor as a different first identity", async () => {
  for (const mode of ["successor", "initial-selection", "withdrawn"] as const) {
    await withHarness(`codex-restored-${mode}`, async (harness) => {
      const { id, backendLease } = await launchOwnedCodex(harness, { nativeResumeConversationId: UUID_B });
      const source = sourceFor(harness, id);
      const observer = observerFor(harness, id);
      // The restore of B made the initial candidate; /new then selected C before B
      // was ever accepted. Only a newer selection naming C proves that.
      backendLease.rootFacts = mode === "successor"
        ? Object.freeze({ phase: "candidate" as const, selection: 1, candidateThreadId: UUID_C, asyncInput: "none" as const })
        : mode === "initial-selection"
          ? Object.freeze({ phase: "candidate" as const, candidateThreadId: UUID_C, asyncInput: "none" as const })
          : Object.freeze({ phase: "withdrawn" as const, withdrawal: "thread-selection-advanced" as const });
      const accepted = observer.identity(UUID_C);
      if (mode === "successor") {
        assert.equal(accepted, true, mode);
        assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C, "the successor is remembered for restart");
        await codexCall(source, "Echo", { text: "hi" }, UUID_C);
        assert.equal(harness.delegate.calls.at(-1)!.context.conversationId, UUID_C);
        await assertRefused(codexCall(source), "never the restore target it left");
      } else {
        assert.equal(accepted, false, mode);
        assert.notEqual(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C, mode);
        await assertRefused(codexCall(source, "Echo", { text: "hi" }, UUID_C), `${mode}: nothing is served`);
      }
    }, { owned: true });
  }
});

test("an ordinary unknown Codex status snapshot is not a withdrawal", async () => {
  await withHarness("codex-unknown-status", async (harness) => {
    const { id } = await launchOwnedCodex(harness);
    const source = sourceFor(harness, id);
    const observer = observerFor(harness, id);
    assert.equal(observer.identity(UUID_B), true);
    assert.equal(observer.context.emit({ busy: null, pendingInput: null, activeTasks: null, activeShells: null }).accepted, true);
    assert.equal(source.releaseCount, 0);
    await codexCall(source);
  }, { owned: true });
});

// --- #682: native session tools bound to the exact owning manager's routed authority. ---

/** The real session-tool delegate, resolved by the harness manager, with a probe that runs first on each call. */
class SessionToolDelegate implements NativeMcpLaneDelegate {
  manager: InstanceManager | undefined;
  readonly contexts: NativeMcpLaneContext[] = [];
  probe: ((context: NativeMcpLaneContext) => void | Promise<void>) | undefined;
  readonly #inner = createNativeSessionToolDelegate({
    resolveHost: (context) => this.manager?.nativeSessionToolScope(context),
  });
  listTools(context: NativeMcpLaneContext): ReturnType<NativeMcpLaneDelegate["listTools"]> {
    this.contexts.push(context);
    return this.#inner.listTools(context);
  }
  async callTool(context: NativeMcpLaneContext, toolCall: NativeMcpLaneToolCall): Promise<NativeMcpCallToolResult | undefined> {
    this.contexts.push(context);
    if (this.probe !== undefined) await this.probe(context);
    return this.#inner.callTool(context, toolCall);
  }
}

interface RoutedCall {
  readonly parentId: string;
  readonly request: SessionSpawnInput;
  readonly parentStillCurrent: () => boolean;
  readonly currentAtCall: boolean;
}

interface HostsCall {
  readonly parentId: string;
  readonly context: SessionHostsRequestContext;
  readonly parentStillCurrent: () => boolean;
}

/**
 * Spies for the existing host callbacks a Pi registration also receives. The
 * routed spy models the paired route's submission fence: after its gate it
 * re-checks the parent proof and records a launch effect only while it holds.
 */
class HostRoutes {
  readonly routed: RoutedCall[] = [];
  readonly launched: SessionSpawnInput[] = [];
  readonly hosts: HostsCall[] = [];
  legacy = 0;
  outcome: unknown = "started";
  gate: Promise<void> | undefined;
  snapshot: unknown = { ownKinds: ["pi", "claude"], hosts: [{ id: "peer-1", label: "Peer", kinds: ["pi"] }] };
  options(overrides: { routed?: boolean; hosts?: boolean; createWorkspace?: boolean; ownHostProof?: boolean; titleColumns?: number | null } = {}): Partial<InstanceManagerOptions> {
    return {
      onSpawnRequest: () => { this.legacy += 1; return Promise.resolve("started"); },
      ...(overrides.routed === false ? {} : {
        onRoutedSpawnRequest: async (parentId: string, request: SessionSpawnInput, parentStillCurrent: () => boolean): Promise<SessionSpawnOutcome> => {
          this.routed.push({ parentId, request, parentStillCurrent, currentAtCall: parentStillCurrent() });
          if (this.gate !== undefined) await this.gate;
          if (!parentStillCurrent()) return "failed";
          if (this.outcome instanceof Error) throw this.outcome;
          this.launched.push(request);
          return this.outcome as SessionSpawnOutcome;
        },
      }),
      ...(overrides.hosts === false ? {} : {
        onSessionHostsRequest: async (parentId: string, context: SessionHostsRequestContext, parentStillCurrent: () => boolean): Promise<SessionHostsSnapshot> => {
          this.hosts.push({ parentId, context, parentStillCurrent });
          return this.snapshot as SessionHostsSnapshot;
        },
      }),
      ...(overrides.createWorkspace === true ? { routedSpawnCreateWorkspace: true } : {}),
      ...(overrides.ownHostProof === true ? { routedSpawnOwnHostParentProof: true } : {}),
      ...(overrides.titleColumns === null ? {} : { getSidebarTitleColumns: () => overrides.titleColumns ?? 40 }),
    };
  }
}

async function withSessionTools(
  label: string,
  routes: HostRoutes,
  routeOptions: Parameters<HostRoutes["options"]>[0],
  body: (harness: Harness, delegate: SessionToolDelegate, id: string, source: FakeSource) => Promise<void>,
): Promise<void> {
  const delegate = new SessionToolDelegate();
  await withHarness(label, async (harness) => {
    delegate.manager = harness.manager;
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    assert.equal(observerFor(harness, id).identity(UUID_B), true);
    await body(harness, delegate, id, source);
  }, { delegate, extra: routes.options(routeOptions) });
}

const SPAWN_ARGS = { workspace: "/synthetic/target", title: "Sibling", prompt: "exact prompt", host: "peer-1", kind: "codex" as const };
const toolNames = async (source: FakeSource): Promise<string[]> =>
  ((await list(source)) as { name: string }[]).map((tool) => tool.name);

test("managed Claude and Codex carry clone intent under their own live SessionSpawn proof", async () => {
  for (const backend of ["claude", "codex"] as const) {
    const routes = new HostRoutes();
    const delegate = new SessionToolDelegate();
    const extra = { ...routes.options({ createWorkspace: true, ownHostProof: true }), routedSpawnCloneWorkspace: true };
    await withHarness("clone-" + backend, async harness => {
      delegate.manager = harness.manager;
      const id = backend === "codex" ? (await launchOwnedCodex(harness)).id : await createClaude(harness);
      const source = sourceFor(harness, id);
      assert.equal(observerFor(harness, id).identity(UUID_B), true);
      const request = { ...SPAWN_ARGS, createWorkspace: { clone: { url: "git@host:team/project", branch: "topic" } } };
      if (backend === "codex") {
        await assertRefused(codexCall(source, "SessionSpawn", request, UUID_C), "a different thread cannot request a checkout");
      }
      const invoke = backend === "codex" ? codexCall : call;
      const result = await invoke(source, "SessionSpawn", request);
      assert.equal(result?.isError, false);
      assert.deepEqual(routes.launched, [request]);
      routes.outcome = { outcome: "failed", cloneFailure: "destination" };
      const failure = await invoke(source, "SessionSpawn", request);
      assert.deepEqual(failure?.structuredContent, { outcome: "failed", cloneFailure: "destination" });
      assert.equal(routes.routed[0]?.parentId, id);
      assert.equal(routes.routed[0]?.parentStillCurrent(), false);
      assert.equal(routes.legacy, 0);
    }, { delegate, extra, owned: backend === "codex" });
  }
});

test("a proved lane acquires the exact owning manager's routed SessionSpawn and SessionHosts authority", async () => {
  const routes = new HostRoutes();
  await withSessionTools("session-tools-positive", routes, {}, async (harness, delegate, id, source) => {
    assert.deepEqual(await toolNames(source), ["SessionHosts", "SessionSpawn"]);

    let scope: NativeSessionToolScope | undefined;
    delegate.probe = (context) => { scope = harness.manager.nativeSessionToolScope(context); };
    const spawned = await call(source, "SessionSpawn", { ...SPAWN_ARGS });
    const context = delegate.contexts.at(-1)!;
    assert.ok(scope, "the owning manager supplies a scope for its own in-flight call");
    assert.ok(Object.isFrozen(scope) && Object.isFrozen(scope.owner) && Object.isFrozen(scope.capability));
    assert.equal(scope.owner.rowId, id);
    assert.equal(scope.owner.backend, "claude");
    assert.equal(scope.owner.workspace, realpathSync(harness.workspace));
    assert.equal(scope.owner.conversationId, UUID_B);
    assert.equal(scope.owner.run, context.run, "the owner echoes the lane's one exact-run scope");
    assert.equal(scope.capability.routing, true);
    assert.equal(scope.capability.titleColumns, 40, "the manager's existing title snapshot");
    assert.equal("createWorkspace" in scope.capability, false, "creation is not declared by this host");
    assert.equal(typeof scope.capability.inspectHosts, "function");

    assert.equal(spawned?.isError, false);
    assert.match((spawned?.content[0] as { text: string }).text, /launched in the background/);
    assert.equal(routes.routed.length, 1, "exactly one routed launch request");
    const routed = routes.routed[0]!;
    assert.equal(routed.parentId, id, "the parent is the manager's own row, never model input");
    assert.deepEqual(routed.request, SPAWN_ARGS);
    assert.equal(routed.currentAtCall, true, "the parent proof held at the handler");
    assert.equal(routed.parentStillCurrent(), false, "the proof ends with the settled call");
    assert.deepEqual(routes.launched, [SPAWN_ARGS]);
    assert.equal(routes.legacy, 0, "the legacy Pi-only handler is never used");

    const inspected = await call(source, "SessionHosts", {});
    assert.equal(inspected?.isError, false);
    assert.deepEqual(inspected?.structuredContent, {
      ownKinds: [],
      hosts: (routes.snapshot as SessionHostsSnapshot).hosts,
    }, "without the own-host proof declaration no own-host kind is offered");
    assert.equal(routes.hosts.length, 1);
    assert.equal(routes.hosts[0]!.parentId, id);
    assert.equal(routes.hosts[0]!.context.signal.aborted, true, "the handler signal ends once the inspection stops waiting");
    assert.equal(routes.hosts[0]!.parentStillCurrent(), false);
    assert.equal(source.releaseCount, 0);
  });
});

test("without the routed handler no session tool exists and the legacy Pi spawn is never a fallback", async () => {
  const routes = new HostRoutes();
  await withSessionTools("session-tools-unrouted", routes, { routed: false }, async (harness, delegate, _id, source) => {
    assert.deepEqual(await toolNames(source), []);
    let scope: NativeSessionToolScope | undefined | "unset" = "unset";
    delegate.probe = (context) => { scope = harness.manager.nativeSessionToolScope(context); };
    assert.equal(await call(source, "SessionSpawn", { workspace: "/synthetic/target", title: "Sibling", prompt: "exact prompt" }), undefined);
    assert.equal(scope, undefined);
    assert.equal(await call(source, "SessionHosts", {}), undefined);
    assert.equal(routes.legacy, 0);
    assert.equal(routes.hosts.length, 0, "discovery never exists without routed spawn");
  });
});

test("copied, forged, foreign-manager, and settled contexts acquire nothing, and a retained capability never launches", async () => {
  const routes = new HostRoutes();
  const foreignRoutes = new HostRoutes();
  await withHarness("session-tools-foreign", async (foreign) => {
    await withSessionTools("session-tools-spoof", routes, {}, async (harness, delegate, id, source) => {
      let real: NativeSessionToolScope | undefined;
      let retained: NativeMcpLaneContext | undefined;
      delegate.probe = (context) => {
        retained = context;
        real = harness.manager.nativeSessionToolScope(context);
        assert.equal(harness.manager.nativeSessionToolScope({ ...context }), undefined, "a copy with identical fields and run");
        assert.equal(harness.manager.nativeSessionToolScope(Object.freeze({ ...context, isCurrent: () => true })), undefined);
        assert.equal(harness.manager.nativeSessionToolScope(Object.freeze({
          rowId: id, backend: "claude", workspace: context.workspace, conversationId: UUID_B,
          signal: new AbortController().signal, isCurrent: () => true, run: context.run,
        })), undefined, "a forged context");
        assert.equal(foreign.manager.nativeSessionToolScope(context), undefined, "another manager never honors this context");
        assert.equal(harness.manager.nativeSessionToolScope(undefined as unknown as NativeMcpLaneContext), undefined);
      };
      // An unexposed name: the probe runs inside a real proved call, nothing else does.
      assert.equal(await call(source, "Unexposed", {}), undefined);
      assert.ok(real && retained);

      assert.equal(harness.manager.nativeSessionToolScope(retained), undefined, "a settled call's context is no authority");
      assert.equal(await real.capability.spawn({ ...SPAWN_ARGS }), "failed", "a retained capability is refused before any launch");
      assert.deepEqual(await real.capability.inspectHosts!(), { outcome: "unavailable", reason: "host-unavailable" });
      assert.equal(routes.routed.length, 0);
      assert.equal(routes.hosts.length, 0);
      assert.equal(foreignRoutes.routed.length + foreignRoutes.hosts.length, 0);
    });
  }, { lane: "off", extra: foreignRoutes.options() });
});

test("a lane that falls or a cancelled request ends the routed authority before any launch", async () => {
  const routes = new HostRoutes();
  await withSessionTools("session-tools-stale", routes, {}, async (harness, delegate, id, source) => {
    // A request signal that is already cancelled never reaches the handler.
    let captured: NativeSessionToolScope | undefined;
    delegate.probe = async (context) => {
      captured = harness.manager.nativeSessionToolScope(context);
      const cancelled = new AbortController();
      cancelled.abort();
      assert.equal(await captured!.capability.spawn({ ...SPAWN_ARGS }, cancelled.signal), "failed");
      assert.deepEqual(await captured!.capability.inspectHosts!(cancelled.signal), { outcome: "unavailable", reason: "cancelled" });
    };
    assert.equal(await call(source, "Unexposed", {}), undefined);
    assert.equal(routes.routed.length + routes.hosts.length, 0);

    // An in-flight launch: the client's cancellation turns the parent proof false.
    let open: () => void = () => undefined;
    routes.gate = new Promise<void>((resolve) => { open = resolve; });
    delegate.probe = undefined;
    const controller = new AbortController();
    const pending = source.endpoint.callTool({ name: "SessionSpawn", arguments: { ...SPAWN_ARGS }, signal: controller.signal });
    await until(() => routes.routed.length === 1, "the routed request");
    assert.equal(routes.routed[0]!.parentStillCurrent(), true);
    controller.abort();
    assert.equal(routes.routed[0]!.parentStillCurrent(), false, "request cancellation fences the submission");
    open();
    await assert.rejects(pending, "a cancelled call's late outcome is withheld");
    assert.equal(routes.launched.length, 0, "the paired submission fence saw the cancellation: no launch effect");
    routes.gate = undefined;

    // The lane falls (identity change) while a capability is held inside a live call.
    delegate.probe = async (context) => {
      const scope = harness.manager.nativeSessionToolScope(context);
      assert.ok(scope);
      assert.equal(observerFor(harness, id).identity(UUID_C), true);
      assert.equal(harness.manager.nativeSessionToolScope(context), undefined, "a revoked lane has no scope");
      assert.equal(await scope.capability.spawn({ ...SPAWN_ARGS }), "failed");
      assert.deepEqual(await scope.capability.inspectHosts!(), { outcome: "unavailable", reason: "host-unavailable" });
    };
    await assert.rejects(call(source, "SessionSpawn", { ...SPAWN_ARGS }), /native/);
    assert.equal(routes.routed.length, 1, "no launch after the lane fell");
    assert.equal(routes.hosts.length, 0);
    await assertRefused(call(source, "SessionSpawn", { ...SPAWN_ARGS }), "the revoked lane stays closed");
    assert.equal(routes.routed.length, 1);
    assert.equal(routes.launched.length, 0);
    assert.equal(routes.legacy, 0);
  });
});

test("own-host SessionSpawn reaches the same routed handler with this lane's proof, never the legacy handler", async () => {
  const routes = new HostRoutes();
  await withSessionTools("session-tools-own-host", routes, { createWorkspace: true, ownHostProof: true }, async (harness, delegate, id, source) => {
    const own = { workspace: "/synthetic/target", title: "Sibling", prompt: "exact prompt" };
    const requests = [own, { ...own, kind: "pi" as const }, { ...own, kind: "codex" as const }, { ...own, createWorkspace: true }];
    for (const args of requests) {
      const result = await call(source, "SessionSpawn", args);
      assert.equal(result?.isError, false);
      assert.match((result?.content[0] as { text: string }).text, /launched in the background/);
    }
    assert.deepEqual(routes.routed.map((entry) => entry.request), requests, "host stays omitted: the caller's own host");
    for (const entry of routes.routed) {
      assert.equal(entry.parentId, id, "the parent is the manager's own row");
      assert.equal(entry.currentAtCall, true);
      assert.equal(entry.parentStillCurrent(), false, "the proof ends with the settled call");
    }
    assert.equal(routes.legacy, 0, "the legacy Pi-only handler is never used");
    const inspected = await call(source, "SessionHosts", {});
    assert.deepEqual(inspected?.structuredContent, routes.snapshot,
      "with the declaration, the host's own kinds are reported unchanged");
  });

  // Undeclared creation stays refused before anything is sent, own host included.
  const undeclared = new HostRoutes();
  await withSessionTools("session-tools-own-host-undeclared", undeclared, { ownHostProof: true }, async (harness, delegate, _id, source) => {
    delegate.probe = async (context) => {
      const scope = harness.manager.nativeSessionToolScope(context);
      assert.ok(scope);
      assert.equal(await scope.capability.spawn({ workspace: "/synthetic/target", title: "S", prompt: "p", createWorkspace: true }), "failed");
    };
    assert.equal(await call(source, "Unexposed", {}), undefined);
    assert.equal(undeclared.routed.length + undeclared.legacy, 0);
  });
});

test("without the own-host proof declaration, host-omitted requests never reach the handler while paired routing works", async () => {
  const routes = new HostRoutes();
  await withSessionTools("session-tools-own-host-unproved", routes, { createWorkspace: true }, async (_harness, _delegate, id, source) => {
    assert.deepEqual(await toolNames(source), ["SessionHosts", "SessionSpawn"]);
    const own = { workspace: "/synthetic/target", title: "Sibling", prompt: "exact prompt" };
    for (const args of [own, { ...own, kind: "pi" }, { ...own, kind: "codex" }, { ...own, createWorkspace: true }]) {
      const result = await call(source, "SessionSpawn", args);
      assert.equal(result?.isError, false);
      assert.match((result?.content[0] as { text: string }).text, /did not confirm a successful child launch/);
    }
    assert.equal(routes.routed.length, 0, "no own-host request reaches the routed handler");
    assert.equal(routes.legacy, 0, "nor the legacy Pi-only handler");

    // Paired routing and discovery are unchanged; discovery withholds own-host kinds.
    const paired = await call(source, "SessionSpawn", { ...SPAWN_ARGS });
    assert.match((paired?.content[0] as { text: string }).text, /launched in the background/);
    assert.deepEqual(routes.routed.map((entry) => ({ parentId: entry.parentId, request: entry.request })), [{ parentId: id, request: SPAWN_ARGS }]);
    assert.deepEqual(routes.launched, [SPAWN_ARGS]);
    assert.notDeepEqual((routes.snapshot as SessionHostsSnapshot).ownKinds, [], "the host reported nonempty own kinds");
    const inspected = await call(source, "SessionHosts", {});
    assert.deepEqual(inspected?.structuredContent, {
      ownKinds: [],
      hosts: (routes.snapshot as SessionHostsSnapshot).hosts,
    }, "own-host kinds are withheld, paired hosts are listed");
  });

  // A non-boolean declaration is a wiring mistake, refused at construction.
  assert.throws(() => makeHarness("own-host-proof-bad", {
    extra: { ...new HostRoutes().options(), routedSpawnOwnHostParentProof: "yes" as unknown as boolean },
  }), /routedSpawnOwnHostParentProof must be a boolean/);
});

test("own-host SessionSpawn through the real owning-host create admits only while the lane proof holds", async () => {
  const delegate = new SessionToolDelegate();
  // The real owning-host service, opened over the harness's own manager below.
  let service: OwningHostService | undefined;
  let gate: Promise<void> | undefined;
  let beforeCreate: (() => void) | undefined;
  const routedCalls: { parentId: string; request: SessionSpawnInput }[] = [];
  const extra: Partial<InstanceManagerOptions> = {
    getSidebarTitleColumns: () => 40,
    routedSpawnOwnHostParentProof: true,
    onSpawnRequest: () => Promise.reject(new Error("the legacy handler is never used")),
    // Main's own-host route, minus the probe: an awaited eligibility wait, then
    // the one local create with the exact proof the manager supplied.
    onRoutedSpawnRequest: async (parentId, request, parentStillCurrent) => {
      routedCalls.push({ parentId, request });
      if (gate !== undefined) await gate;
      beforeCreate?.();
      if (service === undefined || request.host !== undefined) return "failed";
      return service.spawnRequestedChild(parentId, request, parentStillCurrent);
    },
  };
  await withHarness("session-tools-own-host-real", async (harness) => {
    service = createLocalOwningHostService({
      createManager: () => harness.manager,
      teardownRequested: () => false,
    });
    assert.equal(service.openManager({} as InstanceManagerOptions), harness.manager);
    delegate.manager = harness.manager;
    const parentId = await createClaude(harness);
    const source = sourceFor(harness, parentId);
    const observer = observerFor(harness, parentId);
    assert.equal(observer.identity(UUID_B), true);
    const rows = (): string[] => harness.manager.list().map((row) => row.id);
    const child = { workspace: harness.workspace, title: "Sibling", prompt: "exact prompt", kind: "claude" as const };

    // Held proof: an ordinary own-host native child is created on this host.
    const started = await call(source, "SessionSpawn", { ...child });
    assert.equal(started?.isError, false);
    assert.match((started?.content[0] as { text: string }).text, /launched in the background/);
    const childIds = rows().filter((rowId) => rowId !== parentId);
    assert.equal(childIds.length, 1, "exactly one child row");
    const childRow = harness.manager.list().find((row) => row.id === childIds[0]);
    assert.equal(childRow?.backend, "claude");
    assert.equal(childRow?.lifecycle, "alive");
    assert.equal(routedCalls.at(-1)?.parentId, parentId);

    // Cancelled while the eligibility wait is pending: no row, no process.
    const spawnedBefore = harness.spawned.length;
    let open: () => void = () => undefined;
    gate = new Promise<void>((resolve) => { open = resolve; });
    const controller = new AbortController();
    const cancelled = source.endpoint.callTool({ name: "SessionSpawn", arguments: { ...child }, signal: controller.signal });
    await until(() => routedCalls.length === 2, "the routed own-host request");
    controller.abort();
    open();
    await assert.rejects(cancelled);
    await settle();
    assert.equal(rows().length, 2, "the cancelled request admitted no row");
    assert.equal(harness.spawned.length, spawnedBefore, "and no process");
    gate = undefined;

    // The lane falls after the eligibility wait but before the create: refused.
    beforeCreate = () => { beforeCreate = undefined; assert.equal(observer.identity(UUID_C), true); };
    await assert.rejects(call(source, "SessionSpawn", { ...child }), /native/);
    assert.equal(routedCalls.length, 3, "the request reached the routed handler while the lane held");
    assert.equal(rows().length, 2, "the fallen lane admitted no row");
    assert.equal(harness.spawned.length, spawnedBefore, "and no process");

    // A child admitted while the lane held is never rolled back by the lane falling.
    assert.equal(harness.manager.list().find((row) => row.id === childIds[0])?.lifecycle, "alive");
  }, { delegate, extra });
});

test("creation, malformed input, and handler failures follow the existing declarations and outcome semantics", async () => {
  const undeclared = new HostRoutes();
  await withSessionTools("session-tools-undeclared", undeclared, {}, async (harness, delegate, _id, source) => {
    delegate.probe = async (context) => {
      const scope = harness.manager.nativeSessionToolScope(context);
      assert.ok(scope);
      assert.equal(await scope.capability.spawn({ ...SPAWN_ARGS, createWorkspace: true }), "failed", "undeclared creation is refused, never dropped");
      assert.equal(await scope.capability.spawn({ ...SPAWN_ARGS, prompt: "" }), "failed", "malformed input never reaches the handler");
      assert.equal(undeclared.routed.length, 0);
      undeclared.outcome = new Error("synthetic handler failure");
      assert.equal(await scope.capability.spawn({ ...SPAWN_ARGS }), "unknown");
      undeclared.outcome = "maybe";
      assert.equal(await scope.capability.spawn({ ...SPAWN_ARGS }), "unknown");
      undeclared.snapshot = { ownKinds: ["nope"], hosts: [] };
      assert.deepEqual(await scope.capability.inspectHosts!(), { outcome: "unavailable", reason: "host-unavailable" });
    };
    assert.equal(await call(source, "Unexposed", {}), undefined);
    assert.equal(undeclared.routed.length, 2);
  });

  const declared = new HostRoutes();
  await withSessionTools("session-tools-declared", declared, { createWorkspace: true, hosts: false, titleColumns: null }, async (harness, delegate, _id, source) => {
    // No title snapshot withholds SessionSpawn; no discovery handler withholds SessionHosts.
    assert.deepEqual(await toolNames(source), []);
    delegate.probe = async (context) => {
      const scope = harness.manager.nativeSessionToolScope(context);
      assert.ok(scope);
      assert.equal(scope.capability.createWorkspace, true);
      assert.equal(scope.capability.titleColumns, 0);
      assert.equal("inspectHosts" in scope.capability, false);
      assert.equal(await scope.capability.spawn({ ...SPAWN_ARGS, createWorkspace: true }), "started");
    };
    assert.equal(await call(source, "Unexposed", {}), undefined);
    assert.deepEqual(declared.routed.map((entry) => entry.request), [{ ...SPAWN_ARGS, createWorkspace: true }]);
  });
});

/* ------------------------------------------------------------------------- *
 * #682: recovery across a proved Claude /clear on the same transport         *
 * ------------------------------------------------------------------------- */

const UUID_D = "4b3a2918-0716-4e5d-8c4b-3a2918070605";
const CLEAR_VERSION = "2.1.330";
/** A Claude run whose own launch carries a verified receipt for the proved version. */
const CLEARABLE = Object.freeze({
  claudeVersion: CLEAR_VERSION,
  extra: { nativeClaudeInbox: true, nativeClaudeInboxRequiresMcpLane: true } as Partial<InstanceManagerOptions>,
});

const hook = (fields: Record<string, unknown>): NativeHookEvent => ({ backend: "claude", ...fields }) as unknown as NativeHookEvent;
const preToolUse = (session: string, toolUseId: string, tool = "Echo", extra: Record<string, unknown> = {}): NativeHookEvent =>
  hook({ hook_event_name: "PreToolUse", session_id: session, tool_name: `mcp__${SERVER_NAME}__${tool}`, tool_use_id: toolUseId, ...extra });
const callWith = (source: FakeSource, toolUseId: string | undefined, name = "Echo"): Promise<NativeMcpCallToolResult | undefined> =>
  source.endpoint.callTool({ name, arguments: {}, ...(toolUseId === undefined ? {} : { toolUseId }), signal: signal() });

interface ClearableRow {
  readonly id: string;
  readonly source: FakeSource;
  readonly observer: SpyObserver;
  readonly handlers: NativeHookSourceHandlers;
}

interface ObserverScript {
  /** Whether the observer proves a root SessionStart (default: yes). */
  readonly acceptStart?: (event: NativeHookEvent) => boolean;
  /** Whether the observer withdraws the bound id at a root SessionEnd(reason=clear|resume) (default: yes). */
  readonly withdrawOnClear?: boolean;
  /** Whether the observer positively accepts a root PreToolUse of the bound session (default: yes). */
  readonly acceptTool?: (event: NativeHookEvent) => boolean;
}

/** Make a row's synthetic observer react like the real Claude one. */
function scriptObserver(harness: Harness, observer: SpyObserver, script: ObserverScript = {}): void {
  let bound: string | null = null;
  observer.onHook = (event) => {
    if (event.agent_id !== undefined) return;
    if (event.hook_event_name === "SessionStart" && typeof event.session_id === "string"
      && event.cwd === harness.workspace && (script.acceptStart?.(event) ?? true)) {
      bound = event.session_id;
      observer.identity(bound);
    } else if (event.hook_event_name === "SessionStart" && bound !== null) {
      // Like the real observer: a root SessionStart it cannot prove withdraws the identity.
      bound = null;
      observer.identity(null);
    } else if (event.hook_event_name === "SessionEnd" && event.session_id === bound
      && (event.reason === "clear" || event.reason === "resume") && script.withdrawOnClear !== false) {
      bound = null;
      observer.identity(null);
    } else if (event.hook_event_name === "PreToolUse" && event.session_id === bound
      && typeof event.tool_use_id === "string" && typeof event.tool_name === "string"
      && (script.acceptTool?.(event) ?? true)) {
      observer.context.emitRootToolRequest?.(bound, event.tool_use_id, event.tool_name);
    }
  };
}

/**
 * One Claude row whose synthetic observer reacts like the real one (see
 * `scriptObserver`), whose relay connection authenticated at launch, and whose
 * startup conversation is proved.
 */
async function clearableClaude(harness: Harness, script: ObserverScript = {}): Promise<ClearableRow> {
  const id = await createClaude(harness);
  const source = sourceFor(harness, id);
  source.connection = Object.freeze({ connection: "authenticated-before-clear" });
  const observer = observerFor(harness, id);
  const handlers = harness.hookHandlers.get(id);
  assert.ok(handlers);
  scriptObserver(harness, observer, script);
  handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
  assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B);
  return { id, source, observer, handlers };
}

const endClear = (row: ClearableRow, session: string): void =>
  row.handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: session, reason: "clear" }));
const startClear = (row: ClearableRow, harness: Harness, session: string, extra: Record<string, unknown> = {}): void =>
  row.handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: session, cwd: harness.workspace, source: "clear", ...extra }));
const endResume = (row: ClearableRow, session: string): void =>
  row.handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: session, reason: "resume" }));
const startResume = (row: ClearableRow, harness: Harness, session: string, extra: Record<string, unknown> = {}): void =>
  row.handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: session, cwd: harness.workspace, source: "resume", ...extra }));

/** #839: the successor scope serves the given conversation through its own exact PreToolUse, on the one transport. */
async function assertSuccessorServes(row: ClearableRow, harness: Harness, session: string, toolUseId: string, label: string, relayStartedAtMs?: number): Promise<void> {
  const { source } = row;
  assert.equal(source.releaseCount, 0, `${label}: the transport is kept`);
  assert.equal(harness.registrar.sources.filter((entry) => entry.instanceId === row.id).length, 1, `${label}: no new transport`);
  assert.equal(harness.manager.readNativeConversationIdentity(row.id)?.conversationId, session, `${label}: the row hosts ${session}`);
  await assertRefused(call(source), `${label}: a successor call without its own PreToolUse is refused`);
  // A fresh prompt of this activation, as a real turn would submit first.
  const promptId = `p-${toolUseId}`;
  row.handlers.onEvent(hook({ hook_event_name: "UserPromptSubmit", session_id: session, prompt_id: promptId }));
  row.handlers.onEvent(preToolUse(session, toolUseId, "Echo", {
    prompt_id: promptId, ...(relayStartedAtMs === undefined ? {} : { relayStartedAtMs }),
  }));
  assert.deepEqual(await callWith(source, toolUseId), { content: [{ type: "text", text: `result for ${session}` }] }, label);
  const called = harness.delegate.calls.at(-1)!;
  assert.equal(called.context.conversationId, session);
  assert.equal(runOf(called.context).isCurrent(), true);
  await assertRefused(callWith(source, toolUseId), `${label}: a correlation is used once`);
}

test("#822 a degraded card state belongs to its conversation scope: a /resume or /clear successor starts clean", async () => {
  for (const [label, transition] of [
    ["/resume", (row: ClearableRow, harness: Harness) => startResume(row, harness, UUID_C)],
    ["/clear", (row: ClearableRow, harness: Harness) => { endClear(row, UUID_B); startClear(row, harness, UUID_C); }],
  ] as const) {
    await withHarness(`callback-card-${label.slice(1)}`, async (harness) => {
      const row = await clearableClaude(harness);
      const view = () => harness.manager.list().find((entry) => entry.id === row.id);
      assert.deepEqual(await call(row.source), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
      harness.manager.setNativeCallbackDelivery("no-such-row", { state: "degraded", undelivered: 1 });
      harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: -1 } as never);
      harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: 1, extra: true } as never);
      assert.equal(view()?.callbackDelivery, undefined, `${label}: a malformed or foreign state is refused`);
      harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: 0 });
      assert.deepEqual(view()?.callbackDelivery, { state: "degraded", undelivered: 0 });
      harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: 2 });
      assert.deepEqual(view()?.callbackDelivery, { state: "degraded", undelivered: 2 });
      harness.manager.setNativeCallbackDelivery(row.id, undefined);
      assert.equal(view()?.callbackDelivery, undefined, `${label}: recovery clears the card line`);
      harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: 3 });
      assert.deepEqual(view()?.callbackDelivery, { state: "degraded", undelivered: 3 });
      transition(row, harness);
      assert.equal(view()?.lifecycle, "alive", `${label}: the process did not exit`);
      assert.equal(view()?.callbackDelivery, undefined, `${label}: the successor conversation starts without the predecessor's outage`);
    }, CLEARABLE);
  }
});

test("#822 an ended run takes its degraded card state with it and takes no new one", async () => {
  await withHarness("callback-card-exit", async (harness) => {
    const row = await clearableClaude(harness);
    const view = () => harness.manager.list().find((entry) => entry.id === row.id);
    assert.deepEqual(await call(row.source), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: 3 });
    assert.deepEqual(view()?.callbackDelivery, { state: "degraded", undelivered: 3 });
    harness.spawned[0]!.emitExit(0);
    await until(() => view()?.lifecycle !== "alive", "the run ends");
    assert.equal(view()?.callbackDelivery, undefined, "an ended run takes its degraded state with it");
    harness.manager.setNativeCallbackDelivery(row.id, { state: "degraded", undelivered: 1 });
    assert.equal(view()?.callbackDelivery, undefined, "a row without a live run takes no new state");
  }, CLEARABLE);
});

test("#839: a start-only /resume keeps the one transport and opens a fresh scope for the resumed conversation", async () => {
  await withHarness("resume-start-only", async (harness) => {
    const row = await clearableClaude(harness);
    assert.deepEqual(await call(row.source), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    const oldRun = runOf(harness.delegate.calls.at(-1)!.context);
    startResume(row, harness, UUID_C);
    assert.equal(oldRun.signal.aborted, true, "the resumed-away conversation's run lifetime ends at once");
    assert.equal(oldRun.isCurrent(), false);
    await assertSuccessorServes(row, harness, UUID_C, "toolu_r1", "start-only /resume");
    assert.equal(oldRun.isCurrent(), false, "the old scope never becomes current again");
  }, CLEARABLE);
});

test("#839: a /resume whose SessionEnd(reason=resume) arrives first keeps the transport", async () => {
  await withHarness("resume-end-then-start", async (harness) => {
    const row = await clearableClaude(harness);
    endResume(row, UUID_B);
    assert.equal(row.source.releaseCount, 0, "the transport is kept across the end");
    await assertRefused(call(row.source), "nothing is served between the end and the successor start");
    startResume(row, harness, UUID_C);
    await assertSuccessorServes(row, harness, UUID_C, "toolu_r2", "end-then-start /resume");
  }, CLEARABLE);
});

const UUID_E = "5c4b3a29-1807-4f6e-9d5c-4b3a29180716";

test("#839: /resume back to a served conversation grants calls only after a narrow quarantine; /clear never may", async () => {
  await withHarness("resume-back", async (harness) => {
    let now = 1_000_000;
    instancesTest.setNativeMcpClearClockForTests(() => now);
    try {
      assert.equal(NATIVE_MCP_REVISIT_QUARANTINE_MS, 15_000, "Claude's 5 s hook timeout plus a 10 s margin");
      const row = await clearableClaude(harness);
      const { source } = row;
      startResume(row, harness, UUID_C);
      await assertSuccessorServes(row, harness, UUID_C, "toolu_b1", "away to C");
      // Back to B within the window: B's scope ended when the row left it, and a
      // hook of that earlier activation may still be in flight.
      now += 2_000;
      startResume(row, harness, UUID_B);
      assert.equal(source.releaseCount, 0, "the transport is kept");
      assert.equal(harness.manager.readNativeConversationIdentity(row.id)?.conversationId, UUID_B);
      const before = harness.delegate.calls.length;
      await assertRefused(call(source), "an uncorrelated call is refused");
      const leftB = 1_000_000; // B's scope ended when the row left it for C.
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_in_window", "Echo", { relayStartedAtMs: now }));
      await assertRefused(callWith(source, "toolu_in_window"), "an edge inside the quarantine grants nothing");
      // Just before the window closes, still refused.
      now += NATIVE_MCP_REVISIT_QUARANTINE_MS - 2_000 - 1;
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_edge_of_window", "Echo", { relayStartedAtMs: now }));
      await assertRefused(callWith(source, "toolu_edge_of_window"), "one millisecond before the window closes is still inside it");
      assert.equal(harness.delegate.calls.length, before, "nothing inside the window reaches the delegate");
      now += 1;
      // A previously unseen edge whose relay began during B's earlier visit, delivered
      // only now: arriving late never makes it fresh.
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_buffered_old_visit", "Echo", { relayStartedAtMs: leftB - 500 }));
      await assertRefused(callWith(source, "toolu_buffered_old_visit"), "a buffered edge of the earlier visit is refused after the window");
      // Nor one that began inside the window, nor one with no relay stamp at all.
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_started_in_window", "Echo", { relayStartedAtMs: now - 1 }));
      await assertRefused(callWith(source, "toolu_started_in_window"), "an edge whose relay began inside the window is refused");
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_unstamped"));
      await assertRefused(callWith(source, "toolu_unstamped"), "an unstamped edge in a revisited scope is refused");
      // Nor a stamp from the future.
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_future", "Echo", { relayStartedAtMs: now + 1 }));
      await assertRefused(callWith(source, "toolu_future"), "a stamp later than the host's clock is refused");
      assert.equal(harness.delegate.calls.length, before, "no stale or unstamped proof reaches the delegate");
      assert.equal(source.releaseCount, 0, "refusals spend keys; the transport stays");
      // An edge whose relay began after the window correlates like any successor's;
      // keys spent before stay spent.
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_in_window", "Echo", { relayStartedAtMs: now }));
      await assertRefused(callWith(source, "toolu_in_window"), "a key spent inside the window never revives");
      await assertSuccessorServes(row, harness, UUID_B, "toolu_b2", "back to B after the window", now);
      // A later replacement to a conversation the lane never served serves at once.
      startResume(row, harness, UUID_D);
      await assertSuccessorServes(row, harness, UUID_D, "toolu_b3", "on to D");
      // A /clear successor must still name a conversation the lane never served.
      endClear(row, UUID_D);
      startClear(row, harness, UUID_B);
      assert.equal(source.releaseCount, 1, "a /clear back to a served conversation revokes");
    } finally {
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }
  }, CLEARABLE);
});

test("#839: a /resume back after a long time away has tool calls at once", async () => {
  await withHarness("resume-back-later", async (harness) => {
    let now = 1_000_000;
    instancesTest.setNativeMcpClearClockForTests(() => now);
    try {
      const row = await clearableClaude(harness);
      const { source } = row;
      startResume(row, harness, UUID_C);
      await assertSuccessorServes(row, harness, UUID_C, "toolu_l1", "away to C");
      now += 30 * 60_000; // Thirty minutes on C.
      const revisitB = now;
      startResume(row, harness, UUID_B);
      // Well past the window, but a relay that began before this revisit cannot be
      // this activation's: the gate is the later of the window and the revisit.
      now += 1;
      row.handlers.onEvent(preToolUse(UUID_B, "toolu_before_revisit", "Echo", { relayStartedAtMs: revisitB - 60_000 }));
      await assertRefused(callWith(source, "toolu_before_revisit"), "an edge that began before the revisit is refused");
      await assertSuccessorServes(row, harness, UUID_B, "toolu_l2", "back to B thirty minutes later", now);
      now += 30 * 60_000; // And back to C after thirty minutes on B.
      startResume(row, harness, UUID_C);
      await assertSuccessorServes(row, harness, UUID_C, "toolu_l3", "back to C thirty minutes later", now);
    } finally {
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }
  }, CLEARABLE);
});

test("#839: on a lane that never bound, only the launch's own resume binds, and only through per-call correlation", async () => {
  // A start-only resume after a missed first proof: refused, never an ungated bind.
  await withHarness("resume-unbound-start-only", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "live" });
    scriptObserver(harness, observerFor(harness, id));
    const handlers = harness.hookHandlers.get(id)!;
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_C, cwd: harness.workspace, source: "resume" }));
    assert.equal(source.releaseCount, 1, "an unbound in-process resume is terminal");
    await assertRefused(call(source), "an uncorrelated call never runs");
    handlers.onEvent(preToolUse(UUID_C, "toolu_unbound"));
    await assertRefused(callWith(source, "toolu_unbound"), "nothing revives it");
    assert.equal(harness.delegate.calls.length, 0);
  }, CLEARABLE);
  // The host's own `--resume <id>` launch binds, but its matching id proves the
  // restore target, not that the start was the launch boundary: every call needs
  // its own observer-accepted PreToolUse.
  await withHarness("resume-launch-time", async (harness) => {
    const id = await harness.manager.create({
      workspace: harness.workspace, backend: "claude", nativeResumeConversationId: UUID_C,
    } as CreateInstanceOptions);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "live" });
    scriptObserver(harness, observerFor(harness, id));
    const handlers = harness.hookHandlers.get(id)!;
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_C, cwd: harness.workspace, source: "resume" }));
    assert.equal(source.releaseCount, 0, "the launch-time resume binds");
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C);
    await assertRefused(call(source), "an uncorrelated call never reaches the delegate");
    await assertRefused(callWith(source, "toolu_unknown"), "nor does an unknown key");
    assert.equal(harness.delegate.calls.length, 0);
    handlers.onEvent(preToolUse(UUID_C, "toolu_launch"));
    assert.deepEqual(await callWith(source, "toolu_launch"), { content: [{ type: "text", text: `result for ${UUID_C}` }] },
      "a fresh, observer-accepted PreToolUse enables the call");
    await assertRefused(callWith(source, "toolu_launch"), "a correlation is used once");
    assert.equal(harness.delegate.calls.filter((entry) => entry.kind === "call").length, 1);
  }, CLEARABLE);
});

test("#839: a start-only /clear whose end the lane never saw keeps the transport", async () => {
  await withHarness("clear-start-only", async (harness) => {
    const row = await clearableClaude(harness);
    startClear(row, harness, UUID_C);
    await assertSuccessorServes(row, harness, UUID_C, "toolu_c1", "start-only /clear");
  }, CLEARABLE);
});

test("#839: a /resume start the observer does not accept, or the lane cannot recover, changes nothing it may not", async () => {
  // The observer refuses the resumed conversation: the staged successor is withdrawn and the lane revoked.
  await withHarness("resume-refused-by-observer", async (harness) => {
    const row = await clearableClaude(harness, { acceptStart: (event) => event.source !== "resume" });
    startResume(row, harness, UUID_C);
    assert.equal(row.source.releaseCount, 1, "an unaccepted successor start revokes");
  }, CLEARABLE);
  // A resume at another workspace is not this row's successor, and the observer
  // withdraws the identity it can no longer prove: the lane ends.
  await withHarness("resume-foreign-cwd", async (harness) => {
    const row = await clearableClaude(harness);
    startResume(row, harness, UUID_C, { cwd: harness.root });
    assert.equal(row.source.releaseCount, 1);
    await assertRefused(call(row.source), "nothing is served for an unproved successor");
  }, CLEARABLE);
  // The ended conversation is never its own successor (a late copy of an earlier start).
  await withHarness("resume-end-then-same-start", async (harness) => {
    const row = await clearableClaude(harness);
    endResume(row, UUID_B);
    startResume(row, harness, UUID_B);
    assert.equal(row.source.releaseCount, 1);
  }, CLEARABLE);
  await withHarness("clear-end-resume-start", async (harness) => {
    const row = await clearableClaude(harness);
    endClear(row, UUID_B);
    startResume(row, harness, UUID_C);
    assert.equal(row.source.releaseCount, 1);
  }, CLEARABLE);
  // Below the recovery floor the accepted change of conversation still revokes, as before.
  await withHarness("resume-unsupported-version", async (harness) => {
    const row = await clearableClaude(harness);
    startResume(row, harness, UUID_C);
    assert.equal(row.source.releaseCount, 1);
  }, { ...CLEARABLE, claudeVersion: "2.1.329" });
  // An end and a start of different kinds is not one replacement.
  await withHarness("resume-end-clear-start", async (harness) => {
    const row = await clearableClaude(harness);
    endResume(row, UUID_B);
    startClear(row, harness, UUID_C);
    assert.equal(row.source.releaseCount, 1);
  }, CLEARABLE);
});

test("a proved Claude /clear keeps the one transport and opens a fresh scope whose calls need their own exact PreToolUse", async () => {
  await withHarness("clear-recovery", async (harness) => {
    const row = await clearableClaude(harness);
    const { source } = row;

    // Before the clear nothing changes: no correlation is asked for.
    assert.deepEqual(await call(source), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    const oldRun = runOf(harness.delegate.calls.at(-1)!.context);

    // A pre-clear call still in flight when the clear lands.
    let open: () => void = () => undefined;
    harness.delegate.gate = new Promise<void>((resolve) => { open = resolve; });
    const inFlight = call(source);
    await settle();
    const inFlightContext = harness.delegate.calls.at(-1)!.context;

    endClear(row, UUID_B);
    assert.equal(source.releaseCount, 0, "the transport is kept");
    assert.equal(inFlightContext.signal.aborted, true, "the old scope's in-flight call is aborted at once");
    assert.equal(inFlightContext.isCurrent(), false);
    assert.equal(oldRun.signal.aborted, true, "the old owner's run lifetime ends at once");
    assert.equal(oldRun.isCurrent(), false);
    const beforeGap = harness.delegate.calls.length;
    await assertRefused(list(source), "nothing is served between the end and the successor start");
    await assertRefused(call(source), "no call is served between the end and the successor start");
    assert.equal(harness.delegate.calls.length, beforeGap);

    startClear(row, harness, UUID_C);
    open();
    await assertRefused(inFlight, "the old in-flight result is never exposed, even after the successor opened");
    harness.delegate.gate = undefined;
    assert.equal(harness.registrar.sources.filter((entry) => entry.instanceId === row.id).length, 1, "no new transport");
    assert.equal(source.releaseCount, 0);

    // Uncorrelated successor discovery never reaches the delegate (no catalog here: refused).
    const before = harness.delegate.calls.length;
    await assertRefused(list(source), "post-clear discovery without a fixed catalog is refused");
    await assertRefused(call(source), "a successor call without a tool-use key is refused");
    await assertRefused(callWith(source, "toolu_unknown"), "an unknown key is refused");
    assert.equal(harness.delegate.calls.length, before, "refusals never reach the delegate");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c1"));
    assert.deepEqual(await callWith(source, "toolu_c1"), { content: [{ type: "text", text: `result for ${UUID_C}` }] });
    const called = harness.delegate.calls.at(-1)!;
    assert.equal(called.context.conversationId, UUID_C);
    const newRun = runOf(called.context);
    assert.notEqual(newRun, oldRun, "the successor is a new owner scope");
    assert.equal(newRun.isCurrent(), true);
    assert.equal(oldRun.isCurrent(), false, "the old scope never becomes current again");
    assert.deepEqual(called.call, { name: "Echo", arguments: {} }, "the key never enters the tool arguments");
    await assertRefused(callWith(source, "toolu_c1"), "a correlation is used once");
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c1"));
    await assertRefused(callWith(source, "toolu_c1"), "a replayed PreToolUse never re-arms a spent key");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c2", "Other"));
    await assertRefused(callWith(source, "toolu_c2", "Echo"), "the tool name must match exactly");
    await assertRefused(callWith(source, "toolu_c2", "Other"), "a mismatched attempt spends the correlation");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c3", "Echo", { agent_id: "child-agent" }));
    await assertRefused(callWith(source, "toolu_c3"), "a subagent PreToolUse is not root evidence");
    row.handlers.onEvent(preToolUse(UUID_B, "toolu_c4"));
    await assertRefused(callWith(source, "toolu_c4"), "the cleared conversation's PreToolUse is not the successor's");
    row.handlers.onEvent(hook({ hook_event_name: "PreToolUse", session_id: UUID_C, tool_name: "mcp__other_server__Echo", tool_use_id: "toolu_c5" }));
    await assertRefused(callWith(source, "toolu_c5"), "another server's tool is not this server's");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c6"));
    row.handlers.onEvent(hook({ hook_event_name: "PostToolUseFailure", session_id: UUID_C, tool_use_id: "toolu_c6" }));
    await assertRefused(callWith(source, "toolu_c6"), "the request's own failure settles its correlation");
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c7"));
    row.handlers.onEvent(hook({ hook_event_name: "Stop", session_id: UUID_C }));
    await assertRefused(callWith(source, "toolu_c7"), "the end of the turn settles every unconsumed correlation");

    let now = 1_000;
    instancesTest.setNativeMcpClearClockForTests(() => now);
    try {
      row.handlers.onEvent(preToolUse(UUID_C, "toolu_c8"));
      now += NATIVE_MCP_CLEAR_CORRELATION_TTL_MS;
      await assertRefused(callWith(source, "toolu_c8"), "a stale correlation is refused");
    } finally {
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }

    assert.equal(harness.delegate.calls.filter((entry) => entry.kind === "call" && entry.context.conversationId === UUID_C).length, 1,
      "only the one exactly correlated successor call reached the delegate");
    assert.equal(source.releaseCount, 0);
    assert.equal(harness.manager.readNativeConversationIdentity(row.id)?.conversationId, UUID_C);
  }, CLEARABLE);
});

test("requests from a cleared conversation never reach its successor, across repeated clears", async () => {
  await withHarness("clear-buffered", async (harness) => {
    const row = await clearableClaude(harness);
    const { source } = row;
    // A pre-clear PreToolUse records nothing: the first scope never needed one.
    row.handlers.onEvent(preToolUse(UUID_B, "toolu_old"));
    endClear(row, UUID_B);
    // Late NON-lifecycle hooks of the ended conversation change nothing about the transition.
    row.handlers.onEvent(hook({ hook_event_name: "PostToolUse", session_id: UUID_B, tool_use_id: "toolu_old" }));
    row.handlers.onEvent(hook({ hook_event_name: "Stop", session_id: UUID_B }));
    assert.equal(source.releaseCount, 0, "delayed old tool and turn hooks are tolerated");
    startClear(row, harness, UUID_C);
    await assertRefused(callWith(source, "toolu_old"), "an old request buffered across the clear is refused");
    row.handlers.onEvent(preToolUse(UUID_B, "toolu_old2"));
    await assertRefused(callWith(source, "toolu_old2"), "a late old-conversation PreToolUse authorizes nothing");

    // An unconsumed successor correlation dies with its scope at the next clear.
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_c"));
    endClear(row, UUID_C);
    startClear(row, harness, UUID_D);
    await assertRefused(callWith(source, "toolu_c"), "the previous scope's correlation never crosses a clear");
    row.handlers.onEvent(preToolUse(UUID_D, "toolu_d"));
    assert.deepEqual(await callWith(source, "toolu_d"), { content: [{ type: "text", text: `result for ${UUID_D}` }] });
    assert.equal(harness.delegate.calls.filter((entry) => entry.kind === "call").length, 1);
    assert.equal(source.releaseCount, 0);
  }, CLEARABLE);
});

test("#682: a proved /clear recovers on the 2.1.330 floor and newer stable receipts, with the same fences", async () => {
  assert.equal(NATIVE_MCP_CLAUDE_CLEAR_RECOVERY_MIN_CLI_VERSION, "2.1.330");
  for (const claudeVersion of [CLEAR_VERSION, "2.1.331", "2.2.0", "3.0.0"]) {
    await withHarness(`clear-floor-${claudeVersion}`, async (harness) => {
      const row = await clearableClaude(harness);
      const { source } = row;
      assert.deepEqual(await call(source), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
      endClear(row, UUID_B);
      assert.equal(source.releaseCount, 0, `${claudeVersion}: the transport is kept`);
      startClear(row, harness, UUID_C);
      await assertRefused(call(source), `${claudeVersion}: a successor call still needs its own PreToolUse`);
      row.handlers.onEvent(preToolUse(UUID_C, "toolu_floor"));
      assert.deepEqual(await callWith(source, "toolu_floor"), { content: [{ type: "text", text: `result for ${UUID_C}` }] });
      await assertRefused(callWith(source, "toolu_floor"), `${claudeVersion}: a correlation is still used once`);
      assert.equal(source.releaseCount, 0);
    }, { ...CLEARABLE, claudeVersion });
  }
});

test("unproved or unsupported clear transitions keep terminal revocation", async () => {
  type Scenario = {
    readonly label: string;
    readonly overrides?: Parameters<typeof makeHarness>[1];
    readonly script?: ObserverScript;
    readonly step: (row: ClearableRow, harness: Harness) => void;
  };
  const scenarios: Scenario[] = [
    { label: "no-receipt", overrides: {}, step: (row) => endClear(row, UUID_B) },
    {
      label: "unsupported-version",
      overrides: { ...CLEARABLE, claudeVersion: "2.1.329" },
      step: (row) => endClear(row, UUID_B),
    },
    { label: "older-minor-version", overrides: { ...CLEARABLE, claudeVersion: "2.0.999" }, step: (row) => endClear(row, UUID_B) },
    { label: "prerelease-version", overrides: { ...CLEARABLE, claudeVersion: "2.2.0-beta.1" }, step: (row) => endClear(row, UUID_B) },
    { label: "build-tagged-version", overrides: { ...CLEARABLE, claudeVersion: "2.2.0+build" }, step: (row) => endClear(row, UUID_B) },
    { label: "leading-zero-version", overrides: { ...CLEARABLE, claudeVersion: "2.01.330" }, step: (row) => endClear(row, UUID_B) },
    { label: "ordinary-end", step: (row) => row.handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, reason: "logout" })) },
    { label: "reasonless-end", step: (row) => row.handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B })) },
    {
      label: "start-not-clear",
      step: (row, harness) => { endClear(row, UUID_B); startClear(row, harness, UUID_C, { source: "resume" }); },
    },
    {
      label: "start-foreign-cwd",
      step: (row, harness) => { endClear(row, UUID_B); startClear(row, harness, UUID_C, { cwd: harness.root }); },
    },
    {
      label: "start-same-session",
      step: (row, harness) => { endClear(row, UUID_B); startClear(row, harness, UUID_B); },
    },
    {
      label: "start-refused-by-observer",
      script: { acceptStart: (event) => event.source !== "clear" },
      step: (row, harness) => { endClear(row, UUID_B); startClear(row, harness, UUID_C); },
    },
    {
      label: "start-as-child",
      step: (row, harness) => { endClear(row, UUID_B); startClear(row, harness, UUID_C, { agent_id: "child-agent" }); },
    },
    {
      label: "unrelated-event-between",
      step: (row) => { endClear(row, UUID_B); row.handlers.onEvent(hook({ hook_event_name: "UserPromptSubmit", session_id: UUID_D })); },
    },
    {
      label: "failure-between",
      step: (row) => { endClear(row, UUID_B); row.handlers.onFailure({ backend: "claude", reason: "delivery-refused" } as never); },
    },
    { label: "end-ignored-by-observer", script: { withdrawOnClear: false }, step: (row) => endClear(row, UUID_B) },
    {
      label: "logout-of-old-id-between",
      step: (row) => { endClear(row, UUID_B); row.handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, reason: "logout" })); },
    },
    { label: "repeated-clear-end-between", step: (row) => { endClear(row, UUID_B); endClear(row, UUID_B); } },
    {
      label: "foreign-end-between",
      step: (row) => { endClear(row, UUID_B); row.handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_D, reason: "clear" })); },
    },
    {
      label: "never-authenticated",
      step: (row) => { row.source.connection = undefined; endClear(row, UUID_B); },
    },
    {
      label: "connection-replaced",
      step: (row, harness) => {
        endClear(row, UUID_B);
        row.source.connection = Object.freeze({ connection: "another" });
        startClear(row, harness, UUID_C);
      },
    },
    {
      label: "connection-lost-between",
      step: (row, harness) => {
        endClear(row, UUID_B);
        row.source.connection = undefined;
        startClear(row, harness, UUID_C);
      },
    },
    { label: "identity-loss", step: (row) => { assert.equal(row.observer.identity(null), true); } },
    { label: "identity-change", step: (row) => { assert.equal(row.observer.identity(UUID_C), true); } },
  ];
  for (const scenario of scenarios) {
    await withHarness(`clear-refused-${scenario.label}`, async (harness) => {
      const row = await clearableClaude(harness, scenario.script);
      await list(row.source);
      const run = runOf(harness.delegate.calls.at(-1)!.context);
      scenario.step(row, harness);
      assert.equal(row.source.releaseCount, 1, `${scenario.label}: the transport is revoked`);
      assert.equal(run.signal.aborted, true, `${scenario.label}: the run lifetime ends`);
      // Nothing afterwards revives it: not a well-formed successor start, nor its correlation.
      startClear(row, harness, UUID_D);
      row.handlers.onEvent(preToolUse(UUID_D, "toolu_late"));
      const before = harness.delegate.calls.length;
      await assertRefused(callWith(row.source, "toolu_late"), `${scenario.label}: revocation is terminal`);
      await assertRefused(list(row.source), `${scenario.label}: discovery is refused too`);
      assert.equal(harness.delegate.calls.length, before);
      assert.equal(row.source.releaseCount, 1, `${scenario.label}: released once`);
    }, scenario.overrides ?? CLEARABLE);
  }
});

test("a clear this lane did not accept end to end is never a first, ungated bind", async () => {
  for (const variant of ["start-only", "end-then-start", "resume-end-then-start"] as const) {
    await withHarness(`clear-unbound-${variant}`, async (harness) => {
      // The startup proof was missed: the lane never bound.
      const id = await createClaude(harness);
      const source = sourceFor(harness, id);
      source.connection = Object.freeze({ connection: "live" });
      scriptObserver(harness, observerFor(harness, id));
      const handlers = harness.hookHandlers.get(id)!;
      if (variant !== "start-only") {
        // #839: a resume end is a conversation replacement too.
        const reason = variant === "end-then-start" ? "clear" : "resume";
        handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, reason }));
        assert.equal(source.releaseCount, 1, `a ${reason} end on a lane that never bound is terminal`);
      }
      const source2 = variant === "resume-end-then-start" ? "resume" : "clear";
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_C, cwd: harness.workspace, source: source2 }));
      assert.equal(source.releaseCount, 1, `${variant}: the lane is revoked, not first-bound`);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C, "the row itself still follows the provider");
      await assertRefused(call(source), `${variant}: a buffered call without a key never runs`);
      handlers.onEvent(preToolUse(UUID_C, "toolu_x"));
      await assertRefused(callWith(source, "toolu_x"), `${variant}: nothing revives it`);
      assert.equal(harness.delegate.calls.length, 0);
    }, CLEARABLE);
  }
});

test("a successor needs the same live relay connection that spanned the clear", async () => {
  await withHarness("clear-connection-after", async (harness) => {
    const row = await clearableClaude(harness);
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_1"));
    // The connection that spanned the clear closes: the successor is no longer current.
    row.source.connection = undefined;
    await assertRefused(callWith(row.source, "toolu_1"), "no successor call without the spanning connection");
    assert.equal(harness.delegate.calls.length, 0);
  }, CLEARABLE);
});

test("only a PreToolUse the observer positively accepted, for the current prompt, correlates a successor call", async () => {
  await withHarness("clear-stale-correlation", async (harness) => {
    const row = await clearableClaude(harness, { acceptTool: (event) => event.prompt_id !== "p-stale" });
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_stale", "Echo", { prompt_id: "p-stale" }));
    await assertRefused(callWith(row.source, "toolu_stale"), "an edge the observer ignored as stale is no evidence");
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_stale", "Echo", { prompt_id: "p-live" }));
    await assertRefused(callWith(row.source, "toolu_stale"), "an id seen once is never admitted later");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_p1", "Echo", { prompt_id: "p1" }));
    row.handlers.onEvent(hook({ hook_event_name: "UserPromptSubmit", session_id: UUID_C, prompt_id: "p2" }));
    await assertRefused(callWith(row.source, "toolu_p1"), "a superseded prompt retires its correlations");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_p2", "Echo", { prompt_id: "p2" }));
    assert.deepEqual(await callWith(row.source, "toolu_p2"), { content: [{ type: "text", text: `result for ${UUID_C}` }] });
    assert.equal(harness.delegate.calls.length, 1);
  }, CLEARABLE);
});

test("replay protection never forgets: a full ledger revokes, and a retired conversation never reopens", async () => {
  await withHarness("clear-ledger-full", async (harness) => {
    const row = await clearableClaude(harness);
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_first"));
    assert.ok(await callWith(row.source, "toolu_first"));
    for (let index = 1; index < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS && row.source.releaseCount === 0; index += 1) {
      row.handlers.onEvent(preToolUse(UUID_C, `toolu_${index}`));
      row.handlers.onEvent(hook({ hook_event_name: "Stop", session_id: UUID_C }));
    }
    assert.equal(row.source.releaseCount, 1, "the ledger filling up revokes the lane instead of forgetting");
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_first"));
    await assertRefused(callWith(row.source, "toolu_first"), "the first id is never replayable");
  }, CLEARABLE);

  await withHarness("clear-retired-conversation", async (harness) => {
    const row = await clearableClaude(harness);
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    endClear(row, UUID_C);
    // A stale start naming the FIRST conversation, not merely the one just ended.
    startClear(row, harness, UUID_B);
    assert.equal(row.source.releaseCount, 1, "a retired conversation id never reopens");
    row.handlers.onEvent(preToolUse(UUID_B, "toolu_b"));
    await assertRefused(callWith(row.source, "toolu_b"), "its durable work is never reachable again");
    assert.equal(harness.delegate.calls.length, 0);
  }, CLEARABLE);
});

test("uncorrelated post-clear discovery is metadata only and never reaches or prepares the successor owner", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  await withHarness("clear-discovery", async (harness) => {
    const id = await createClaude(harness);
    const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
    source.connection = Object.freeze({ connection: "live" });
    scriptObserver(harness, observerFor(harness, id));
    const handlers = harness.hookHandlers.get(id)!;
    const row: ClearableRow = { id, source, observer: observerFor(harness, id), handlers };
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
    await list(source);
    assert.equal(delegate.calls.length, 1, "before the clear a bound lane lists through the delegate, as before");
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    const listed = await list(source);
    assert.deepEqual(listed, canonicalCatalog(), "the fixed metadata, nothing from the delegate");
    assert.equal(delegate.calls.length, 1, "a buffered tools/list never acquires or prepares the successor owner");
    handlers.onEvent(preToolUse(UUID_C, "toolu_1", "SubtasksInspect"));
    await callWith(source, "toolu_1", "SubtasksInspect");
    assert.equal(delegate.calls.length, 2, "only the exactly correlated call reaches it");
    assert.equal(delegate.calls[1]!.context.conversationId, UUID_C);
  }, {
    ...CLEARABLE,
    laneOwner: { registrar, serverName: SERVER_NAME, delegate, preProofTools: canonicalCatalog() },
  });
});

test("a real broker: retaining the authenticated connection recovers; authenticating only after the clear does not", async () => {
  for (const variant of ["retained", "first-after-clear"] as const) {
    const broker = await createStatusBroker();
    const delegate = new FakeDelegate();
    const harness = makeHarness(`clear-real-broker-${variant}`, {
      ...CLEARABLE,
      laneOwner: { registrar: broker, serverName: SERVER_NAME, delegate },
    });
    const sockets: Socket[] = [];
    try {
      const id = await createClaude(harness);
      const bootstrap = harness.providerCalls[0]!.nativeMcp!.bootstrap;
      const observer = observerFor(harness, id);
      scriptObserver(harness, observer);
      const handlers = harness.hookHandlers.get(id)!;
      const row: ClearableRow = { id, source: undefined as unknown as FakeSource, observer, handlers };
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
      const counts = (broker as unknown as { __nativeMcpLaneCountsForTests(): { sources: number } }).__nativeMcpLaneCountsForTests;
      let relay: RawRelay | undefined;
      if (variant === "retained") {
        relay = await rawRelay(bootstrap, sockets);
        assert.equal(relay.ready, true, "the relay authenticated before the clear");
      }
      endClear(row, UUID_B);
      startClear(row, harness, UUID_C);
      if (variant === "first-after-clear") {
        assert.equal(counts.call(broker).sources, 0, "with no authenticated connection at the clear, the lane is revoked");
        relay = await rawRelay(bootstrap, sockets);
        assert.equal(relay.ready, false, "a first hello after the clear is never admitted");
        assert.equal(delegate.calls.length, 0);
        continue;
      }
      assert.equal(counts.call(broker).sources, 1, "the one registration is kept");
      handlers.onEvent(preToolUse(UUID_C, "toolu_real"));
      const answer = await relay!.call(1, "Echo", "toolu_real");
      assert.equal(answer.outcome, "result", JSON.stringify(answer));
      assert.equal(delegate.calls.length, 1);
      assert.equal(delegate.calls[0]!.context.conversationId, UUID_C);
      const replay = await relay!.call(2, "Echo", "toolu_real");
      assert.equal(replay.outcome, "error", "a replay over the same connection is refused");
      assert.equal(delegate.calls.length, 1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await disposeInstanceManager(harness.manager);
      await broker.dispose();
      rmSync(harness.root, { recursive: true, force: true });
    }
  }
});

interface RawRelay {
  readonly ready: boolean;
  call(seq: number, name: string, toolUseId: string): Promise<NativeMcpResponseFrame>;
}

/** One raw authenticated relay connection to the real broker (hello, ready, then framed requests). */
async function rawRelay(bootstrap: NativeMcpBootstrap, sockets: Socket[]): Promise<RawRelay> {
  const socket = createConnection(bootstrap.socketPath);
  sockets.push(socket);
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  let buffered = "";
  let closed = false;
  socket.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      lines.push(buffered.slice(0, newline + 1));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const onEnd = (): void => { closed = true; for (const wake of waiters.splice(0)) wake(); };
  socket.on("close", onEnd);
  socket.on("error", onEnd);
  const next = async (): Promise<string | undefined> => {
    const deadline = Date.now() + 3000;
    while (lines.length === 0 && !closed && Date.now() < deadline) {
      await new Promise<void>((resolve) => { waiters.push(resolve); setTimeout(resolve, 50); });
    }
    return lines.shift();
  };
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  socket.write(encodeNativeMcpHello(bootstrap));
  const first = await next();
  const ready = first !== undefined && decodeNativeMcpServerFrame(first)?.type === "native_mcp_ready";
  return {
    ready,
    call: async (seq, name, toolUseId) => {
      socket.write(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_request", seq, op: "call", name, arguments: {}, toolUseId }));
      const line = await next();
      const frame = line === undefined ? undefined : decodeNativeMcpServerFrame(line);
      assert.ok(frame !== undefined && frame.type === "native_mcp_response", "the broker answered the request");
      return frame;
    },
  };
}

test("predecessor keys are vetoes: a successor reporting the same key never admits a buffered old request", async () => {
  await withHarness("clear-predecessor-veto", async (harness) => {
    const row = await clearableClaude(harness);
    const { source } = row;
    // First conversation: an authenticated PreToolUse and an ordinary keyed call,
    // which still runs exactly as before (no gating before the clear).
    row.handlers.onEvent(preToolUse(UUID_B, "toolu_dup"));
    assert.deepEqual(await callWith(source, "toolu_dup2"), { content: [{ type: "text", text: `result for ${UUID_B}` }] });
    endClear(row, UUID_B);
    await assertRefused(callWith(source, "toolu_gap"), "a keyed call in the gap is refused and its key reserved");
    startClear(row, harness, UUID_C);
    const before = harness.delegate.calls.length;
    for (const key of ["toolu_dup", "toolu_dup2", "toolu_gap"]) {
      // The successor reports the predecessor's exact key and tool before the buffered call arrives.
      row.handlers.onEvent(preToolUse(UUID_C, key));
      await assertRefused(callWith(source, key), `${key}: a predecessor key never reaches the successor`);
    }
    // A late predecessor edge naming a fresh key also reserves it.
    row.handlers.onEvent(preToolUse(UUID_B, "toolu_late_old"));
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_late_old"));
    await assertRefused(callWith(source, "toolu_late_old"), "a late predecessor edge vetoes its key");
    assert.equal(harness.delegate.calls.length, before, "none of them reached the delegate");
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_fresh"));
    assert.deepEqual(await callWith(source, "toolu_fresh"), { content: [{ type: "text", text: `result for ${UUID_C}` }] },
      "an unrelated fresh key still works");
  }, CLEARABLE);
});

test("a refused successor key, a closure before its opening, and a same-id resume never leave or create permission", async () => {
  await withHarness("clear-replay-gaps", async (harness) => {
    const row = await clearableClaude(harness);
    const { source } = row;
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);

    await assertRefused(callWith(source, "toolu_early"), "a call before its hook is refused");
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_early"));
    await assertRefused(callWith(source, "toolu_early"), "and its replay after the hook stays refused");

    row.handlers.onEvent(hook({ hook_event_name: "PostToolUse", session_id: UUID_C, tool_use_id: "toolu_closed", tool_name: `mcp__${SERVER_NAME}__Echo` }));
    row.handlers.onEvent(preToolUse(UUID_C, "toolu_closed"));
    await assertRefused(callWith(source, "toolu_closed"), "a late opening edge never arms a completed request");

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_resumed"));
    row.handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_C, cwd: harness.workspace, source: "resume" }));
    assert.equal(source.releaseCount, 0, "a same-id resume is not a conversation change");
    await assertRefused(callWith(source, "toolu_resumed"), "a same-id root start retires pending correlations");
    assert.equal(harness.delegate.calls.length, 0);

    row.handlers.onEvent(preToolUse(UUID_C, "toolu_after"));
    assert.ok(await callWith(source, "toolu_after"), "a fresh request after the reset still works");
  }, CLEARABLE);
});

test("a full key history before the first clear keeps ordinary calls and refuses recovery", async () => {
  await withHarness("clear-history-full-before", async (harness) => {
    const row = await clearableClaude(harness);
    for (let index = 0; index < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS + 3; index += 1) {
      row.handlers.onEvent(preToolUse(UUID_B, `toolu_${index}`));
    }
    assert.equal(row.source.releaseCount, 0, "ordinary pre-clear service is never revoked by the history bound");
    assert.ok(await call(row.source), "an ordinary pre-clear call still works");
    endClear(row, UUID_B);
    assert.equal(row.source.releaseCount, 1, "recovery is refused rather than forgetting any key");
  }, CLEARABLE);
});

test("a keyed call refused before the first proof is reserved and never replayable after a clear", async () => {
  await withHarness("clear-preproof-veto", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "authenticated-before-proof" });
    const observer = observerFor(harness, id);
    scriptObserver(harness, observer);
    const handlers = harness.hookHandlers.get(id)!;
    await assertRefused(callWith(source, "toolu_preproof"), "no call before the first proof");
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
    const row: ClearableRow = { id, source, observer, handlers };
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    handlers.onEvent(preToolUse(UUID_C, "toolu_preproof"));
    await assertRefused(callWith(source, "toolu_preproof"), "the pre-proof key never becomes admissible");
    assert.equal(harness.delegate.calls.length, 0);
    handlers.onEvent(preToolUse(UUID_C, "toolu_fresh"));
    assert.ok(await callWith(source, "toolu_fresh"), "a fresh key still works");
  }, CLEARABLE);
});

test("the real Claude observer: a same-session transcript rebind retires the old key before a fresh one arms", async () => {
  await withHarness("clear-real-observer-rebind", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "authenticated" });
    const handlers = harness.hookHandlers.get(id)!;
    const transcript = (name: string): string => {
      const file = join(harness.root, `${name}.jsonl`);
      writeFileSync(file, "", "utf8");
      return file;
    };
    const tB = transcript("b");
    const tC1 = transcript("c1");
    const tC2 = transcript("c2");
    const tool = `mcp__${SERVER_NAME}__Echo`;
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup", transcript_path: tB }));
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the real observer proved the startup");
    handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, reason: "clear", transcript_path: tB }));
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_C, cwd: harness.workspace, source: "clear", transcript_path: tC1 }));
    assert.equal(source.releaseCount, 0, "the real observer's clear sequence recovers on the same transport");
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C);

    // Control: the real observer's verdict on the bound transcript does arm a key.
    handlers.onEvent(hook({ hook_event_name: "PreToolUse", session_id: UUID_C, tool_name: tool, tool_use_id: "toolu_control", transcript_path: tC1 }));
    assert.ok(await callWith(source, "toolu_control"), "a key armed on the bound transcript works");
    handlers.onEvent(hook({ hook_event_name: "PreToolUse", session_id: UUID_C, tool_name: tool, tool_use_id: "toolu_on_c1", transcript_path: tC1 }));
    // A same-session root hook on another transcript: the observer resets its scope.
    handlers.onEvent(hook({ hook_event_name: "PreToolUse", session_id: UUID_C, tool_name: tool, tool_use_id: "toolu_on_c2", transcript_path: tC2 }));
    assert.equal(source.releaseCount, 0);
    await assertRefused(callWith(source, "toolu_on_c1"), "the reset transcript's key is refused");
    assert.deepEqual(await callWith(source, "toolu_on_c2"), { content: [{ type: "text", text: `result for ${UUID_C}` }] },
      "a fresh key on the rebound transcript works");
    assert.equal(harness.delegate.calls.length, 2);
  }, {
    ...CLEARABLE,
    extra: { ...CLEARABLE.extra, nativeStatusObserverFactory: createNativeStatusObserverFactory() },
  });
});

test("#790 a managed Claude row keeps idle across /resume, and a refused hook ends an idle claim whose start never came", async () => {
  await withHarness("resume-idle-continuity", async (harness) => {
    const id = await createClaude(harness);
    sourceFor(harness, id).connection = Object.freeze({ connection: "authenticated" });
    const handlers = harness.hookHandlers.get(id)!;
    const send = (hook_event_name: "SessionStart" | "SessionEnd" | "UserPromptSubmit" | "Stop", session_id: string, extra: object): void => {
      const transcript_path = join(harness.root, `${session_id}.jsonl`);
      writeFileSync(transcript_path, "", { flag: "a" });
      handlers.onEvent(hook({ hook_event_name, session_id, transcript_path, cwd: harness.workspace, ...extra }));
    };
    const status = () => {
      const view = harness.manager.list().find((candidate) => candidate.id === id);
      return [view?.busy, view?.pendingInput];
    };
    send("SessionStart", UUID_B, { source: "startup" });
    assert.deepEqual(status(), [false, false]);
    send("SessionEnd", UUID_B, { reason: "resume" });
    assert.deepEqual(status(), [false, false]);
    send("SessionStart", UUID_C, { source: "resume" });
    assert.deepEqual(status(), [false, false]);

    // This start is lost, so the manager refuses the new conversation's prompt before
    // the observer sees it. The row cannot go on claiming idle over that turn.
    send("SessionEnd", UUID_C, { reason: "resume" });
    assert.deepEqual(status(), [false, false]);
    send("UserPromptSubmit", UUID_D, { prompt_id: "p-d" });
    assert.deepEqual(status(), [null, null]);

    // A start the manager refuses ends the claim as well: this one cannot be placed
    // after the end, so it is not known to be a /branch.
    const settle = async (session: string, prompt_id: string): Promise<void> => {
      send("UserPromptSubmit", session, { prompt_id });
      assert.deepEqual(status(), [true, false]);
      send("Stop", session, { prompt_id });
      appendFileSync(join(harness.root, `${session}.jsonl`), `${JSON.stringify({ type: "system", subtype: "stop_hook_summary",
        sessionId: session, session_id: UUID_B, isSidechain: false, preventedContinuation: false, hookErrors: [],
        failedHookErrorIndexes: [], uuid: `end-${prompt_id}` })}\n`);
      await until(() => status()[0] === false, "the turn settles");
      assert.deepEqual(status(), [false, false]);
    };
    send("SessionStart", UUID_B, { source: "resume" });
    await settle(UUID_B, "p-b");
    send("SessionEnd", UUID_B, { reason: "resume" });
    assert.deepEqual(status(), [false, false]);
    send("SessionStart", UUID_D, { source: "fork" });
    assert.deepEqual(status(), [null, null]);
  }, { claudeContinuity: true, extra: { nativeStatusObserverFactory: createNativeStatusObserverFactory() } });
});

/** A refused call waits on timers that do not keep Node alive, and Node 22 cancels a test whose event loop runs dry. */
function holdEventLoop(t: TestContext): void {
  const timer = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(timer));
}

function branchTurnsCase(title: string, platform: NodeJS.Platform): void {
  test(title, async (t) => {
    holdEventLoop(t);
    const now = 1_000_000;
    const { cleanup } = installWitnessIo(platform);
    instancesTest.setNativeMcpClearClockForTests(() => now);
    try {
      await withHarness(`branch-${platform}`, async (harness) => {
        const id = await createClaude(harness);
        const source = sourceFor(harness, id);
        source.connection = Object.freeze({ connection: "authenticated" });
        const handlers = harness.hookHandlers.get(id)!;
        const send = (hook_event_name: NativeHookEvent["hook_event_name"], session_id: string, extra: object): void => {
          const transcript_path = join(harness.root, `${session_id}.jsonl`);
          writeFileSync(transcript_path, "", { flag: "a" });
          handlers.onEvent(hook({ hook_event_name, session_id, transcript_path, cwd: harness.workspace, relayStartedAtMs: now, ...extra }));
        };
        const status = () => {
          const view = harness.manager.list().find((candidate) => candidate.id === id);
          return [view?.busy, view?.pendingInput];
        };
        const pre = (session: string, tool_use_id: string): void =>
          send("PreToolUse", session, { tool_name: `mcp__${SERVER_NAME}__Echo`, tool_use_id });
        send("SessionStart", UUID_B, { source: "startup" });
        send("UserPromptSubmit", UUID_B, { prompt_id: "p-b" });
        pre(UUID_B, "toolu_b");
        await callWith(source, "toolu_b");
        const original = harness.delegate.calls.at(-1)?.context.run;
        assert.ok(original);
        send("Stop", UUID_B, { prompt_id: "p-b" });
        const summary = (session: string): void => appendFileSync(join(harness.root, `${session}.jsonl`), `${JSON.stringify({
          type: "system", subtype: "stop_hook_summary", sessionId: session, session_id: UUID_B, isSidechain: false,
          preventedContinuation: false, hookErrors: [], failedHookErrorIndexes: [], uuid: `end-${session}` })}\n`);
        summary(UUID_B);
        await until(() => status()[0] === false, "the first turn settles");

        send("SessionEnd", UUID_B, { reason: "resume", prompt_id: "branch-command" });
        assert.deepEqual(status(), [false, false]);
        send("SessionStart", UUID_D, { source: "fork", prompt_id: "branch-command" });
        assert.deepEqual(status(), [false, false], "idle carries onto the branch");
        assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_D);
        assert.equal(original.signal.aborted, true, "the old conversation's scope ended, as for /resume");

        send("UserPromptSubmit", UUID_D, { prompt_id: "p-d" });
        assert.deepEqual(status(), [true, false]);
        pre(UUID_D, "toolu_d");
        await callWith(source, "toolu_d");
        const branch = harness.delegate.calls.at(-1)?.context;
        assert.equal(branch?.conversationId, UUID_D, "the branch owns its own work");
        assert.notEqual(branch?.run, original);
        pre(UUID_B, "toolu_b_late");
        await assertRefused(callWith(source, "toolu_b_late"), "the conversation that was left keeps no access");
        assert.equal(source.releaseCount, 0, "the transport was not spent");
        send("Stop", UUID_D, { prompt_id: "p-d" });
        summary(UUID_D);
        await until(() => status()[0] === false, "the branch's turn settles");
        assert.deepEqual(status(), [false, false]);

        // The end was used up: another fork is a continuation again, and needs its proof.
        send("SessionStart", UUID_E, { source: "fork" });
        pre(UUID_E, "toolu_e");
        await assertRefused(callWith(source, "toolu_e"), "an unproved fork gets nothing");
        assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_D);
        harness.spawned[0]!.emitExit(0);
      }, { claudeContinuity: true, extra: { nativeStatusObserverFactory: createNativeStatusObserverFactory() } });
    } finally {
      instancesTest.setNativeMcpClearClockForTests(undefined);
      cleanup();
    }
  });
}
branchTurnsCase("#790 linux: a /branch keeps idle, settles its turns, and gets fresh tools without the old conversation's work", "linux");
branchTurnsCase("#790 win32: a /branch keeps idle, settles its turns, and gets fresh tools without the old conversation's work", "win32");

function branchAdmissionCase(title: string, platform: NodeJS.Platform): void {
  test(title, async (t) => {
    holdEventLoop(t);
    const now = 1_000_000;
    instancesTest.setNativeMcpClearClockForTests(() => now);
    const end = { reason: "resume", prompt_id: "branch-command", relayStartedAtMs: now - 10 };
    const start = { session_id: UUID_D, prompt_id: "branch-command", relayStartedAtMs: now };
    const cases: Array<[string, boolean, object | undefined, object]> = [
      ["the /branch pair", true, end, start],
      ["no end", false, undefined, start],
      ["an end of another kind", false, { ...end, reason: "other" }, start],
      ["a /clear end", false, { ...end, reason: "clear" }, start],
      ["another conversation's end", false, { ...end, session_id: UUID_E }, start],
      ["a subagent's end", false, { ...end, agent_id: "agent-1" }, start],
      ["an unstamped end", false, { ...end, relayStartedAtMs: undefined }, start],
      ["an unstamped start", false, end, { ...start, relayStartedAtMs: undefined }],
      ["a start older than the end", false, end, { ...start, relayStartedAtMs: now - 11 }],
      ["a start from the future", false, end, { ...start, relayStartedAtMs: now + 1 }],
      // An end whose own start never came must not admit another conversation's fork.
      ["another command's fork", false, end, { ...start, prompt_id: "other-command" }],
      ["a fork naming no command", false, end, { ...start, prompt_id: undefined }],
      ["an end and a fork both naming no command", false, { ...end, prompt_id: undefined }, { ...start, prompt_id: undefined }],
      ["a fresh start long after the end", false, { ...end, relayStartedAtMs: now - 31_000 }, start],
      ["a stale start", false, { ...end, relayStartedAtMs: now - 60_000 }, { ...start, relayStartedAtMs: now - 40_000 }],
      ["the ended conversation itself", false, end, { ...start, session_id: UUID_B }],
      ["the ended conversation in the other case", false, end, { ...start, session_id: UUID_B.toUpperCase() }],
      ["another workspace", false, end, { ...start, cwd: tmpdir() }],
    ];
    try {
      for (const [label, admitted, endFields, startFields] of cases) {
        // A Windows row without the managed route: /branch needs none, as /resume needs none.
        await withWitnessRow(`branch-only-${platform}`, async (harness, row) => {
          row.start(UUID_B, "startup");
          assert.equal(row.current(), UUID_B);
          const handlers = harness.hookHandlers.get(row.id)!;
          if (endFields !== undefined) handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, ...endFields }));
          const before = row.seen.length;
          handlers.onEvent(hook({ hook_event_name: "SessionStart", source: "fork", cwd: harness.workspace,
            transcript_path: pathOf(harness, UUID_D), ...startFields }));
          await settle();
          assert.equal(row.seen.length - before, admitted ? 1 : 0, label);
          assert.equal(row.current() === UUID_D, admitted, label);
          const source = sourceFor(harness, row.id);
          row.pre(UUID_D, "toolu_fork", now);
          if (admitted) await callWith(source, "toolu_fork");
          else await assertRefused(callWith(source, "toolu_fork"), label);
        }, platform, false);
      }
      // One end admits one branch: a background copy's fork neither uses it up nor follows it.
      await withWitnessRow(`branch-competing-${platform}`, async (harness, row) => {
        row.start(UUID_B, "startup");
        const handlers = harness.hookHandlers.get(row.id)!;
        const fork = (session_id: string, prompt_id: string): void => handlers.onEvent(hook({
          hook_event_name: "SessionStart", source: "fork", session_id, prompt_id, relayStartedAtMs: now,
          cwd: harness.workspace, transcript_path: pathOf(harness, session_id) }));
        handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, ...end }));
        fork(UUID_E, "fork-command");
        assert.notEqual(row.current(), UUID_E, "the copy is not the row's conversation");
        fork(UUID_D, "branch-command");
        assert.equal(row.current(), UUID_D, "the branch still is");
        fork(UUID_E, "branch-command");
        await settle();
        assert.equal(row.current(), UUID_D, "and the used end admits no second fork");
      }, platform, false);
    } finally {
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }
  });
}
branchAdmissionCase("#790 linux: a fork is a /branch only right after the bound conversation's own resume end", "linux");
branchAdmissionCase("#790 win32: a fork is a /branch only right after the bound conversation's own resume end", "win32");

test("#790 win32: a /branch keeps the replay veto on successors refused before the transcript was bound", async (t) => {
  holdEventLoop(t);
  const now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("branch-unpinned-seen", async (harness, row) => {
      row.start(UUID_B, "startup", null);
      row.start(UUID_D, "fork"); // No bound transcript yet: refused, and remembered.
      const handlers = harness.hookHandlers.get(row.id)!;
      const pair = (from: string, to: string): void => {
        handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: from, reason: "resume", prompt_id: "p", relayStartedAtMs: now }));
        handlers.onEvent(hook({ hook_event_name: "SessionStart", source: "fork", session_id: to, prompt_id: "p", relayStartedAtMs: now,
          cwd: harness.workspace, transcript_path: pathOf(harness, to) }));
      };
      pair(UUID_B, UUID_D);
      assert.notEqual(row.current(), UUID_D, "the remembered successor stays refused");
      row.start(UUID_B, "resume");
      pair(UUID_B, UUID_D.toUpperCase());
      assert.notEqual(row.current(), UUID_D.toUpperCase(), "in either case");
      row.start(UUID_B, "resume");
      pair(UUID_B, UUID_E);
      assert.equal(row.current(), UUID_E, "positive control: a new successor is admitted");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#790 a /branch never takes the owner remembered for a proved continuation", async (t) => {
  holdEventLoop(t);
  const now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("branch-remembered-owner", async (harness, row) => {
      await pinnedStartup(row);
      await assertForkPromoted(row, UUID_D, "the continuation keeps the first conversation's owner");
      row.start(UUID_E, "resume");
      assert.equal(row.current(), UUID_E);
      const handlers = harness.hookHandlers.get(row.id)!;
      handlers.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_E, reason: "resume", prompt_id: "p", relayStartedAtMs: now }));
      handlers.onEvent(hook({ hook_event_name: "SessionStart", source: "fork", session_id: UUID_D, prompt_id: "p", relayStartedAtMs: now,
        cwd: harness.workspace, transcript_path: pathOf(harness, UUID_D) }));
      await settle();
      assert.notEqual(row.current(), UUID_D);
      const source = sourceFor(harness, row.id);
      row.pre(UUID_D, "toolu_remembered", now);
      await assertRefused(callWith(source, "toolu_remembered"), "no access to the remembered owner");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#839 the real Claude observer: hooks of an earlier activation, first seen after a quick /resume back, never reach the delegate", async () => {
  await withHarness("resume-back-real-observer", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "authenticated" });
    const handlers = harness.hookHandlers.get(id)!;
    const transcript = (name: string): string => {
      const file = join(harness.root, `${name}.jsonl`);
      writeFileSync(file, "", "utf8");
      return file;
    };
    const tB = transcript("resume-b");
    const tC = transcript("resume-c");
    const tD = transcript("resume-d");
    const tool = `mcp__${SERVER_NAME}__Echo`;
    const start = (session: string, path: string, source: string, relayStartedAtMs?: number): void =>
      handlers.onEvent(hook({
        hook_event_name: "SessionStart", session_id: session, cwd: harness.workspace, source, transcript_path: path,
        ...(relayStartedAtMs === undefined ? {} : { relayStartedAtMs }),
      }));
    const prompt = (session: string, path: string, promptId: string): void =>
      handlers.onEvent(hook({ hook_event_name: "UserPromptSubmit", session_id: session, prompt_id: promptId, transcript_path: path, cwd: harness.workspace }));
    let now = 1_000_000;
    // Each edge carries the start its relay stamped: now, unless a test says when.
    const pre = (session: string, path: string, toolUseId: string, promptId?: string, relayStartedAtMs = now): void =>
      handlers.onEvent(hook({
        hook_event_name: "PreToolUse", session_id: session, tool_name: tool, tool_use_id: toolUseId, transcript_path: path,
        cwd: harness.workspace, relayStartedAtMs, ...(promptId === undefined ? {} : { prompt_id: promptId }),
      }));

    const end = (session: string, path: string, reason: string, relayStartedAtMs?: number): void =>
      handlers.onEvent(hook({
        hook_event_name: "SessionEnd", session_id: session, reason, transcript_path: path,
        ...(relayStartedAtMs === undefined ? {} : { relayStartedAtMs }),
      }));

    instancesTest.setNativeMcpClearClockForTests(() => now);
    try {
      const firstVisit = now - 1; // When a relay of B's first activation began.
      start(UUID_B, tB, "startup");
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the real observer proved the startup");
      // B's own SessionEnd(reason=resume) is delayed: C's start arrives first.
      const firstVisitEnd = now;
      start(UUID_C, tC, "resume");
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C, "the real observer followed /resume to C");
      now += 1_000; // Back to B within the quarantine.
      start(UUID_B, tB, "resume", now - 100);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "and back to B");
      assert.equal(source.releaseCount, 0, "both resumes keep the one transport");
      // Only now does B's first-visit end arrive. Its relay began before the relay of
      // this revisit's own start, so it is that earlier activation's end and closes nothing.
      end(UUID_B, tB, "resume", firstVisitEnd);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B,
        "a late end of the earlier visit leaves the revisited conversation bound");
      assert.equal(source.releaseCount, 0);
      const before = harness.delegate.calls.length;

      // A prompt and its tool hook from B's FIRST activation, neither delivered
      // before the row left B, arrive only now: the real observer takes the prompt
      // as a new boundary, so nothing in the hooks marks them as old.
      prompt(UUID_B, tB, "p-b-first-activation");
      pre(UUID_B, tB, "toolu_old_activation", "p-b-first-activation");
      await assertRefused(callWith(source, "toolu_old_activation"), "a hook of an earlier activation is refused");
      pre(UUID_B, tB, "toolu_old_unprompted");
      await assertRefused(callWith(source, "toolu_old_unprompted"), "with or without a prompt");
      await assertRefused(call(source), "and no uncorrelated call runs");
      assert.equal(harness.delegate.calls.length, before, "stale or ambiguous proof never reaches the delegate");

      // After the window, a previously unseen frame written during B's first
      // activation can still be processed: its relay's start, not its arrival, decides.
      now += NATIVE_MCP_REVISIT_QUARANTINE_MS;
      prompt(UUID_B, tB, "p-b-buffered");
      pre(UUID_B, tB, "toolu_buffered_old_visit", "p-b-buffered", firstVisit);
      await assertRefused(callWith(source, "toolu_buffered_old_visit"), "late arrival does not make old proof fresh");
      assert.equal(harness.delegate.calls.length, before, "a buffered frame of the earlier visit never reaches the delegate");

      // A fresh turn of this activation, whose relay began after the window, works;
      // keys spent before stay spent.
      prompt(UUID_B, tB, "p-b-second-activation");
      pre(UUID_B, tB, "toolu_old_activation", "p-b-second-activation");
      await assertRefused(callWith(source, "toolu_old_activation"), "a key spent inside the window never revives");
      pre(UUID_B, tB, "toolu_b_after_window", "p-b-second-activation");
      assert.deepEqual(await callWith(source, "toolu_b_after_window"), { content: [{ type: "text", text: `result for ${UUID_B}` }] },
        "after the window, the revisited conversation's fresh call works");
      assert.equal(harness.delegate.calls.length, before + 1);

      // A genuine end of this activation still closes the scope, and its successor
      // opens on the same transport.
      end(UUID_B, tB, "resume", now);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, undefined, "a current end withdraws B");
      pre(UUID_B, tB, "toolu_b_after_end", "p-b-second-activation");
      await assertRefused(callWith(source, "toolu_b_after_end"), "nothing runs in an ended scope");
      assert.equal(source.releaseCount, 0);

      // A later replacement to a conversation the lane never served works at once.
      start(UUID_D, tD, "resume");
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_D);
      prompt(UUID_D, tD, "p-d");
      pre(UUID_D, tD, "toolu_d", "p-d");
      assert.deepEqual(await callWith(source, "toolu_d"), { content: [{ type: "text", text: `result for ${UUID_D}` }] },
        "a fresh successor call on a never-served conversation works");
      assert.equal(harness.delegate.calls.length, before + 2);
      assert.equal(source.releaseCount, 0);

      // An end with no relay stamp is ambiguous: it keeps the ordinary handling and
      // closes D's scope rather than being presumed stale.
      end(UUID_D, tD, "resume");
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, undefined, "an unstamped end is never dropped");
      pre(UUID_D, tD, "toolu_d_after_unstamped_end", "p-d");
      await assertRefused(callWith(source, "toolu_d_after_unstamped_end"), "nothing runs after an unstamped end");

      // Back to B, but its resume start relay timed out with its frame buffered: the
      // host processes it 6 s later. B's genuine end began its relay after that start
      // relay but before the host processed the start: it is not stale, and closes B.
      const resumeRelayStart = now;
      now += 6_000;
      start(UUID_B, tB, "resume", resumeRelayStart);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "back to B again");
      end(UUID_B, tB, "resume", resumeRelayStart + 4_000);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, undefined,
        "a genuine end that began before host acceptance of the start still withdraws B");

      // A revisit whose start carries no relay stamp never classifies an end as stale.
      now += 1_000;
      start(UUID_C, tC, "resume", now);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_C, "on to C");
      now += 1_000;
      start(UUID_B, tB, "resume");
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "and back to B, unstamped");
      end(UUID_B, tB, "resume", firstVisitEnd);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, undefined,
        "without the start's own stamp, even an old end keeps the ordinary handling");
      assert.equal(source.releaseCount, 0, "every replacement keeps the one transport");

      // D's earlier end arrives only after the genuine end of a later D visit, while
      // that end's successor is still pending: it cannot cancel the successor.
      now += 1_000;
      start(UUID_D, tD, "resume", now);
      now += 1_000;
      const delayedDEnd = now;
      start(UUID_B, tB, "resume", now);
      now += 1_000;
      start(UUID_D, tD, "resume", now);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_D);
      now += 1_000;
      end(UUID_D, tD, "resume", now);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, undefined, "D's genuine end withdraws D");
      end(UUID_D, tD, "resume", delayedDEnd);
      assert.equal(source.releaseCount, 0, "a stale end cannot cancel the genuine end's pending successor");
      now += 1_000;
      start(UUID_B, tB, "resume", now);
      assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B);
      now += NATIVE_MCP_REVISIT_QUARANTINE_MS;
      prompt(UUID_B, tB, "p-b-after-pending-stale-end");
      pre(UUID_B, tB, "toolu_b_after_pending_stale_end", "p-b-after-pending-stale-end");
      assert.deepEqual(await callWith(source, "toolu_b_after_pending_stale_end"),
        { content: [{ type: "text", text: `result for ${UUID_B}` }] }, "the successor still serves fresh calls");

      // An end of the same pending state that is NOT provably older (no stamp) keeps
      // the ordinary handling: it is terminal for the pending replacement.
      now += 1_000;
      end(UUID_B, tB, "resume", now);
      end(UUID_B, tB, "resume");
      assert.equal(source.releaseCount, 1, "an unstamped end while a successor is pending still revokes");
    } finally {
      instancesTest.setNativeMcpClearClockForTests(undefined);
    }
  }, {
    ...CLEARABLE,
    extra: { ...CLEARABLE.extra, nativeStatusObserverFactory: createNativeStatusObserverFactory() },
  });
});

test("a root PreToolUse key seen before the first proof is reserved; its buffered call never reaches a successor that reuses the key", async () => {
  await withHarness("clear-preproof-hook-veto", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "authenticated-before-proof" });
    const observer = observerFor(harness, id);
    scriptObserver(harness, observer);
    const handlers = harness.hookHandlers.get(id)!;
    // Authenticated root PreToolUse for this server before the startup proof; its
    // MCP call stays buffered.
    handlers.onEvent(preToolUse(UUID_B, "toolu_buffered"));
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
    assert.equal(source.releaseCount, 0, "a pre-proof hook is a veto only: the lane still binds");
    assert.ok(await call(source), "ordinary pre-clear calls are unchanged");
    const row: ClearableRow = { id, source, observer, handlers };
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    const before = harness.delegate.calls.length;
    handlers.onEvent(preToolUse(UUID_C, "toolu_buffered"));
    await assertRefused(callWith(source, "toolu_buffered"), "the buffered pre-proof call never reaches the successor");
    assert.equal(harness.delegate.calls.length, before);
    handlers.onEvent(preToolUse(UUID_C, "toolu_fresh"));
    assert.ok(await callWith(source, "toolu_fresh"), "a fresh key still works");
  }, CLEARABLE);
});

test("a pre-proof root PreToolUse delivered while an asynchronous observer is pending is still reserved", async () => {
  let resolveObserver: (observer: NativeStatusObserver) => void = () => undefined;
  let observerContext: NativeStatusObserverContext | undefined;
  await withHarness("clear-pending-observer-veto", async (harness) => {
    const id = await createClaude(harness);
    const source = sourceFor(harness, id);
    source.connection = Object.freeze({ connection: "authenticated-before-proof" });
    const handlers = harness.hookHandlers.get(id)!;
    assert.ok(observerContext, "the factory was asked and is still pending");
    // The old hook arrives while no observer exists yet; its call stays buffered.
    handlers.onEvent(preToolUse(UUID_B, "toolu_pending_observer"));
    const observer = new SpyObserver(observerContext);
    scriptObserver(harness, observer);
    resolveObserver(observer);
    await settle();
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the late observer proved startup");
    assert.equal(source.releaseCount, 0);
    const row: ClearableRow = { id, source, observer, handlers };
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    handlers.onEvent(preToolUse(UUID_C, "toolu_pending_observer"));
    await assertRefused(callWith(source, "toolu_pending_observer"), "the buffered old call never reaches the successor");
    assert.equal(harness.delegate.calls.length, 0);
    handlers.onEvent(preToolUse(UUID_C, "toolu_fresh"));
    assert.ok(await callWith(source, "toolu_fresh"), "a fresh key still works");
  }, {
    ...CLEARABLE,
    extra: {
      ...CLEARABLE.extra,
      nativeStatusObserverFactory: (context: NativeStatusObserverContext) => {
        observerContext = context;
        return new Promise<NativeStatusObserver>((resolve) => { resolveObserver = resolve; });
      },
    },
  });
});

/* ------------------------------------------------------------------------- *
 * #682: the receipt-gated fixed delivery discovery catalog                   *
 * ------------------------------------------------------------------------- */

/** A synthetic fixed delivery catalog; metadata only, never a configured tool here. */
function deliveryCatalog(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return [{ name: "DeliveryProbe", description: "Synthetic delivery metadata.", inputSchema: { type: "object", properties: {} } }];
}

function deliveryOwner(
  harness: { registrar: FakeMcpRegistrar; delegate: FakeDelegate },
  deliveryTools: NativeMcpLaneOwner["deliveryTools"] | null = deliveryCatalog(),
): NativeMcpLaneOwner {
  // `null` omits the delivery catalog (an explicit `undefined` would take the default).
  return { ...catalogOwner(harness), ...(deliveryTools === null ? {} : { deliveryTools }) };
}

const CODEX_CALLBACK_VERSION = CODEX_CALLBACK_MIN_CLI_VERSION;

test("construction refuses a delivery catalog without a baseline, overlapping it, or malformed", () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  assert.throws(() => makeHarness("delivery-no-baseline", {
    laneOwner: { registrar, serverName: SERVER_NAME, delegate, deliveryTools: deliveryCatalog() },
  }), /deliveryTools requires nativeMcpLane\.preProofTools/);
  assert.throws(() => makeHarness("delivery-overlap", {
    laneOwner: deliveryOwner({ registrar, delegate }, [...deliveryCatalog(), canonicalCatalog()[1]!]),
  }), /deliveryTools must not repeat a preProofTools name/);
  const [probe] = deliveryCatalog();
  for (const deliveryTools of [
    "DeliveryProbe",
    [{ name: "", inputSchema: { type: "object" } }],
    [{ name: "DeliveryProbe", inputSchema: { type: "string" } }],
    [{ name: "x".repeat(129), inputSchema: { type: "object" } }],
    [{ ...probe, title: "extra" }],
    [probe, probe],
  ]) {
    assert.throws(() => makeHarness("delivery-bad", {
      laneOwner: deliveryOwner({ registrar, delegate }, deliveryTools as never),
    }), /nativeMcpLane\.deliveryTools must be distinct/);
  }
});

test("construction refuses catalogs that fit the transport separately but not together", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  // Each about 9 MiB: either alone fits one 16 MiB tools/list response; together they do not.
  const large = (name: string): { name: string; description: string; inputSchema: Record<string, unknown> }[] =>
    [{ name, description: "d".repeat(9 * 1024 * 1024), inputSchema: { type: "object" } }];
  // Baseline-only construction keeps its existing (size-unchecked) acceptance.
  await withHarness("delivery-large-baseline-only", async () => undefined, {
    laneOwner: { registrar, serverName: SERVER_NAME, delegate, preProofTools: large("Baseline") },
  });
  assert.throws(() => makeHarness("delivery-too-large", {
    laneOwner: { registrar, serverName: SERVER_NAME, delegate, preProofTools: large("Baseline"), deliveryTools: large("Delivery") },
  }), /preProofTools and deliveryTools together must fit one native MCP tools\/list response/);
  // A large but fitting combination is accepted and listed in full.
  const fitting = (name: string): { name: string; description: string; inputSchema: Record<string, unknown> }[] =>
    [{ name, description: "d".repeat(7 * 1024 * 1024), inputSchema: { type: "object" } }];
  const fitRegistrar = new FakeMcpRegistrar();
  await withHarness("delivery-large-fits", async (harness) => {
    const id = await createClaude(harness);
    const source = fitRegistrar.sources.find((candidate) => candidate.instanceId === id)!;
    assert.deepEqual(toolNamesOf(await list(source)), ["Baseline", "Delivery"]);
  }, {
    ...CLEARABLE,
    laneOwner: { registrar: fitRegistrar, serverName: SERVER_NAME, delegate, preProofTools: fitting("Baseline"), deliveryTools: fitting("Delivery") },
    // Native Windows Claude carries its delivery receipt only on the managed route, so
    // this fitting combination is proved the way the neighboring Windows fixtures prove.
    ...(process.platform === "win32" ? { windowsManagedRoute: UUID_B } : {}),
  });
});

const toolNamesOf = (value: unknown): string[] => (value as { name: string }[]).map((tool) => tool.name);

test("Claude pre-proof discovery appends the delivery catalog only for this run's kept lane and inbox receipt", async (t) => {
  // These fixtures model the POSIX inbox path without a Windows managed route.
  instancesTest.setShutdownPlatform("linux");
  t.after(() => instancesTest.setShutdownPlatform(undefined));
  const cases = [
    { label: "receipt", overrides: CLEARABLE, delivery: true, expected: true },
    { label: "unscoped-receipt", overrides: { claudeVersion: CLEAR_VERSION, extra: { nativeClaudeInbox: true } as Partial<InstanceManagerOptions> }, delivery: true, expected: true },
    { label: "no-catalog", overrides: CLEARABLE, delivery: false, expected: false },
    { label: "no-receipt", overrides: { extra: CLEARABLE.extra }, delivery: true, expected: false },
    { label: "newer-receipt", overrides: { ...CLEARABLE, claudeVersion: "2.2.0" }, delivery: true, expected: true },
    { label: "unsupported-receipt", overrides: { ...CLEARABLE, claudeVersion: "2.1.329" }, delivery: true, expected: false },
    { label: "prerelease-receipt", overrides: { ...CLEARABLE, claudeVersion: "2.2.0-rc.1" }, delivery: true, expected: false },
    { label: "inbox-off", overrides: { claudeVersion: CLEAR_VERSION }, delivery: true, expected: false },
  ] as const;
  for (const entry of cases) {
    const registrar = new FakeMcpRegistrar();
    const delegate = new FakeDelegate();
    await withHarness(`delivery-claude-${entry.label}`, async (harness) => {
      const id = await createClaude(harness);
      const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
      const early = await list(source) as { name: string; inputSchema: Record<string, unknown> }[];
      assert.deepEqual(early, entry.expected ? [...canonicalCatalog(), ...deliveryCatalog()] : canonicalCatalog(), entry.label);
      if (entry.expected) {
        early.at(-1)!.inputSchema.type = "mutated";
        assert.deepEqual(await list(source), [...canonicalCatalog(), ...deliveryCatalog()], "fresh copies every time");
      }
      // No authority before proof, for a listed delivery name too.
      await assertRefused(call(source, "DeliveryProbe", {}), `${entry.label}: delivery metadata grants no call`);
      await assertRefused(call(source, "SubtasksInspect", {}), `${entry.label}: baseline metadata grants no call`);
      assert.equal(delegate.calls.length, 0, `${entry.label}: nothing reached the delegate before proof`);
      // After proof the delegate lists, exactly as without either catalog.
      assert.equal(observerFor(harness, id).identity(UUID_B), true);
      assert.deepEqual(await list(source), [{ name: "Echo", inputSchema: { type: "object" } }]);
      assert.deepEqual(delegate.calls.map((call) => call.kind), ["list"]);
    }, { ...entry.overrides, laneOwner: deliveryOwner({ registrar, delegate }, entry.delivery ? deliveryCatalog() : null) });
  }
});

test("Windows Claude advertises SubtasksWatch with the existing delivery receipt, before an inbox announcement", async () => {
  instancesTest.setShutdownPlatform("win32");
  const { name, description, parameters: inputSchema } = sharedManagedToolDescriptor("watch");
  try {
    for (const verified of [true, false]) {
      const registrar = new FakeMcpRegistrar();
      const delegate = new FakeDelegate();
      await withHarness(`windows-watch-${verified}`, async (harness) => {
        const id = await createClaude(harness);
        const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
        assert.equal(harness.manager.nativeClaudeInboxSender(id), undefined);
        assert.deepEqual(await toolNames(source), verified
          ? ["SubtasksStart", "SubtasksInspect", "SubtasksWatch"]
          : ["SubtasksStart", "SubtasksInspect"]);
        await assertRefused(call(source, "SubtasksWatch", {}), "discovery does not authorize unbound calls");
        assert.equal(delegate.calls.length, 0);
      }, {
        ...CLEARABLE,
        claudeVersion: verified ? CLEAR_VERSION : undefined,
        windowsManagedRoute: UUID_B,
        laneOwner: deliveryOwner({ registrar, delegate }, [{ name, description, inputSchema }]),
      });
    }
  } finally {
    instancesTest.setShutdownPlatform(undefined);
  }
});

test("a declined lane, a stop, or a retired run never advertises the delivery catalog", async (t) => {
  instancesTest.setShutdownPlatform("linux");
  t.after(() => instancesTest.setShutdownPlatform(undefined));
  for (const ending of ["declined", "stop", "invalidate"] as const) {
    const registrar = new FakeMcpRegistrar();
    const delegate = new FakeDelegate();
    await withHarness(`delivery-ending-${ending}`, async (harness) => {
      if (ending === "declined") harness.setProviderMcp("unavailable");
      const id = await createClaude(harness);
      const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
      if (ending !== "declined") {
        assert.deepEqual(await toolNames(source), ["SubtasksStart", "SubtasksInspect", "DeliveryProbe"]);
        if (ending === "stop") {
          assert.equal((await harness.manager.stop(id, { confirmed: true })).status, "exited");
        } else {
          harness.manager.nativeStatusCapture(id)!.invalidate();
        }
      }
      assert.equal(source.releaseCount, 1, "the lane was revoked");
      await assertRefused(list(source), `${ending}: no discovery at all`);
      await assertRefused(call(source, "DeliveryProbe", {}), `${ending}: no call`);
      assert.equal(delegate.calls.length, 0);
    }, {
      // An unscoped inbox opt-in keeps its receipt even when the lane is declined;
      // the declined lane alone must still advertise nothing.
      claudeVersion: CLEAR_VERSION,
      extra: { nativeClaudeInbox: true } as Partial<InstanceManagerOptions>,
      laneOwner: deliveryOwner({ registrar, delegate }),
    });
  }
});

test("a proved Claude /clear successor appends the delivery catalog for its receipt; calls still need their correlation", async (t) => {
  instancesTest.setShutdownPlatform("linux");
  t.after(() => instancesTest.setShutdownPlatform(undefined));
  for (const delivery of [true, false]) {
    const registrar = new FakeMcpRegistrar();
    const delegate = new FakeDelegate();
    await withHarness(`delivery-clear-${delivery}`, async (harness) => {
      const id = await createClaude(harness);
      const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
      source.connection = Object.freeze({ connection: "live" });
      const observer = observerFor(harness, id);
      scriptObserver(harness, observer);
      const handlers = harness.hookHandlers.get(id)!;
      const row: ClearableRow = { id, source, observer, handlers };
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
      await list(source);
      assert.equal(delegate.calls.length, 1, "a bound lane lists through the delegate, as before");
      endClear(row, UUID_B);
      startClear(row, harness, UUID_C);
      const expected = delivery ? [...canonicalCatalog(), ...deliveryCatalog()] : canonicalCatalog();
      assert.deepEqual(await list(source), expected);
      assert.equal(delegate.calls.length, 1, "successor discovery never reaches the delegate");
      await assertRefused(callWith(source, undefined, "DeliveryProbe"), "an uncorrelated delivery call is refused");
      await assertRefused(callWith(source, "toolu_unknown", "DeliveryProbe"), "an unknown key is refused");
      assert.equal(delegate.calls.length, 1);
      // Revocation ends successor discovery for good, with no fallback.
      assert.equal(observer.identity(UUID_D), true);
      assert.equal(source.releaseCount, 1);
      await assertRefused(list(source), "a revoked successor lists nothing");
      assert.equal(delegate.calls.length, 1);
    }, { ...CLEARABLE, laneOwner: deliveryOwner({ registrar, delegate }, delivery ? deliveryCatalog() : null) });
  }
});

test("without a verified receipt a configured delivery catalog stays hidden and a clear is not recovered", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  await withHarness("delivery-clear-no-receipt", async (harness) => {
    const id = await createClaude(harness);
    const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
    source.connection = Object.freeze({ connection: "live" });
    assert.deepEqual(await list(source), canonicalCatalog(), "pre-proof discovery lists only the baseline");
    const observer = observerFor(harness, id);
    scriptObserver(harness, observer);
    const handlers = harness.hookHandlers.get(id)!;
    const row: ClearableRow = { id, source, observer, handlers };
    handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
    endClear(row, UUID_B);
    startClear(row, harness, UUID_C);
    assert.equal(source.releaseCount, 1, "the unrecoverable clear revoked the lane");
    await assertRefused(list(source), "no successor discovery after a failed clear");
    await assertRefused(callWith(source, undefined, "DeliveryProbe"), "and no call");
    assert.equal(delegate.calls.length, 0);
  }, { extra: CLEARABLE.extra, laneOwner: deliveryOwner({ registrar, delegate }) });
});

test("owned Codex pre-proof discovery appends the delivery catalog only for this run's exact callback receipt", async () => {
  const cases = [
    { label: "receipt", callback: true, version: CODEX_CALLBACK_VERSION as string | undefined, expected: true },
    { label: "no-receipt", callback: true, version: undefined, expected: false },
    { label: "newer-receipt", callback: true, version: "0.172.0", expected: true },
    { label: "unsupported-receipt", callback: true, version: "0.0.1", expected: false },
    { label: "below-floor-receipt", callback: true, version: "0.170.9", expected: false },
    { label: "prerelease-receipt", callback: true, version: "0.172.0-alpha.1", expected: false },
    { label: "callback-off", callback: false, version: CODEX_CALLBACK_VERSION, expected: false },
  ];
  for (const entry of cases) {
    const registrar = new FakeMcpRegistrar();
    const delegate = new FakeDelegate();
    await withHarness(`delivery-codex-${entry.label}`, async (harness) => {
      const { id, backendLease } = await launchOwnedCodex(harness);
      assert.equal(harness.providerCalls[0]!.codexCallbackCompatibility === true, entry.callback);
      const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
      assert.deepEqual(await list(source), entry.expected ? [...canonicalCatalog(), ...deliveryCatalog()] : canonicalCatalog(), entry.label);
      await assertRefused(codexCall(source, "DeliveryProbe", {}), `${entry.label}: delivery metadata grants no call`);
      assert.equal(delegate.calls.length, 0);
      assert.equal(harness.manager.nativeCodexCallbackSender(id), undefined, `${entry.label}: no sender before proof`);
      assert.equal(observerFor(harness, id).identity(UUID_B), true);
      assert.deepEqual(await list(source), [{ name: "Echo", inputSchema: { type: "object" } }], "after proof the delegate lists, unchanged");
      // Backend settlement revokes the lane: no discovery fallback remains.
      backendLease.settle();
      await until(() => source.releaseCount === 1, "the registration to be released on backend settlement");
      await assertRefused(list(source), `${entry.label}: a revoked lane lists nothing`);
      assert.equal(delegate.calls.length, 1);
    }, {
      owned: true,
      ...(entry.version === undefined ? {} : { codexVersion: entry.version }),
      ...(entry.callback ? { extra: { nativeCodexCallback: true } as Partial<InstanceManagerOptions> } : {}),
      laneOwner: deliveryOwner({ registrar, delegate }),
    });
  }
});

test("a declined owned Codex lane keeps no callback receipt and advertises nothing", async () => {
  const registrar = new FakeMcpRegistrar();
  const delegate = new FakeDelegate();
  await withHarness("delivery-codex-declined", async (harness) => {
    harness.setProviderMcp("unavailable");
    const { id } = await launchOwnedCodex(harness);
    const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
    assert.equal(source.releaseCount, 1);
    await assertRefused(list(source), "a declined lane has no discovery");
    await assertRefused(codexCall(source, "DeliveryProbe", {}), "and no call");
    assert.equal(delegate.calls.length, 0);
  }, {
    owned: true,
    codexVersion: CODEX_CALLBACK_VERSION,
    extra: { nativeCodexCallback: true } as Partial<InstanceManagerOptions>,
    laneOwner: deliveryOwner({ registrar, delegate }),
  });
});

/* ------------------------------------------------------------------------- *
 * #911: the Codex startup catalog handed to a continuity launch              *
 * ------------------------------------------------------------------------- */

/** The fake registrar, plus the broker's own continuity marking of an opted-in bootstrap. */
class ContinuityMcpRegistrar extends FakeMcpRegistrar {
  override registerNativeMcpSource(
    instanceId: string,
    backend: NativeCliBackend,
    endpoint: NativeMcpToolEndpoint,
    options?: { readonly claudeContinuity?: true; readonly codexContinuity?: true },
  ): NativeMcpRegistration {
    const registration = super.registerNativeMcpSource(instanceId, backend, endpoint);
    if (backend === "codex" && options?.codexContinuity === true) {
      return { ...registration, bootstrap: { ...registration.bootstrap, codexContinuity: true } };
    }
    if (backend === "claude" && options?.claudeContinuity === true) {
      return { ...registration, bootstrap: { ...registration.bootstrap, claudeContinuity: true } };
    }
    return registration;
  }
}

test("#911: only a Codex continuity launch receives private copies of the fixed catalogs; delivery only where callbacks are on", async () => {
  const cases = [
    { label: "continuity-callback", continuity: true, callback: true, preProof: true, expected: "both" },
    { label: "continuity-no-callback", continuity: true, callback: false, preProof: true, expected: "baseline" },
    { label: "legacy-codex", continuity: false, callback: true, preProof: true, expected: "none" },
    { label: "no-pre-proof-catalog", continuity: true, callback: true, preProof: false, expected: "none" },
  ] as const;
  for (const entry of cases) {
    const registrar = new ContinuityMcpRegistrar();
    const delegate = new FakeDelegate();
    const laneOwner: NativeMcpLaneOwner = entry.preProof
      ? { ...deliveryOwner({ registrar, delegate }), ...(entry.continuity ? { codexContinuity: true as const } : {}) }
      : { registrar, serverName: SERVER_NAME, delegate, ...(entry.continuity ? { codexContinuity: true as const } : {}) };
    await withHarness(`startup-catalog-${entry.label}`, async (harness) => {
      const { id } = await launchOwnedCodex(harness);
      const option = harness.providerCalls[0]!.nativeMcp!;
      assert.equal(option.bootstrap.codexContinuity === true, entry.continuity, entry.label);
      if (entry.expected === "none") {
        assert.equal(option.startupCatalog, undefined, `${entry.label}: no startup catalog`);
        return;
      }
      assert.deepEqual(option.startupCatalog, entry.expected === "both"
        ? { baseline: canonicalCatalog(), delivery: deliveryCatalog() }
        : { baseline: canonicalCatalog() }, entry.label);
      // Copies: mutating what the launch received changes nothing the lane answers.
      (option.startupCatalog!.baseline[0] as { name: string }).name = "Mutated";
      const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
      const listed = await list(source) as { name: string }[];
      assert.equal(listed[0]!.name, canonicalCatalog()[0]!.name, `${entry.label}: the lane's own catalog is untouched`);
      // Metadata only: no call is admitted and the delegate is never reached.
      await assertRefused(codexCall(source, "DeliveryProbe", {}), `${entry.label}: no call is admitted`);
      assert.equal(delegate.calls.length, 0);
    }, {
      owned: true,
      codexVersion: CODEX_CALLBACK_VERSION,
      ...(entry.callback ? { extra: { nativeCodexCallback: true } as Partial<InstanceManagerOptions> } : {}),
      laneOwner,
    });
  }

  // Claude, continuity or not, never receives one.
  for (const continuity of [false, true]) {
    const registrar = new ContinuityMcpRegistrar();
    const delegate = new FakeDelegate();
    await withHarness(`startup-catalog-claude-${continuity}`, async (harness) => {
      await createClaude(harness);
      assert.equal(harness.providerCalls[0]!.nativeMcp!.startupCatalog, undefined);
    }, {
      laneOwner: { ...deliveryOwner({ registrar, delegate }), ...(continuity ? { claudeContinuity: true as const } : {}) },
      // Every Codex-side option on, so only the backend keeps Claude out.
      owned: true,
      extra: { nativeCodexCallback: true } as Partial<InstanceManagerOptions>,
    });
  }
});

test("#911: revoking a Codex continuity lane withdraws its startup catalog once, before lease cleanup", async () => {
  const registrar = new ContinuityMcpRegistrar();
  const delegate = new FakeDelegate();
  await withHarness("startup-catalog-withdraw", async (harness) => {
    const { id, backendLease } = await launchOwnedCodex(harness);
    const source = registrar.sources.find((candidate) => candidate.instanceId === id)!;
    const lease = harness.leases[0]!;
    assert.equal(lease.withdrawCount, 0, "a live lane keeps its startup catalog");
    // Backend settlement revokes the lane: the catalog is withdrawn with the registration.
    backendLease.settle();
    await until(() => source.releaseCount === 1, "the registration to be released");
    assert.equal(lease.withdrawCount, 1);
    await settle();
    assert.equal(lease.withdrawCount, 1, "withdrawn exactly once");
  }, {
    owned: true,
    codexVersion: CODEX_CALLBACK_VERSION,
    extra: { nativeCodexCallback: true } as Partial<InstanceManagerOptions>,
    laneOwner: { ...deliveryOwner({ registrar, delegate }), codexContinuity: true as const },
  });
});

/* ------------------------------------------------------------------------- *
 * #911: the Windows Claude pre-fork witness of a continuity lane             *
 * ------------------------------------------------------------------------- */

const WITNESS_IDENTITY = Object.freeze({ volumeSerial: "1234", fileId: "0123456789abcdef0123456789abcdef", creationTime: "133000000000000000" });
/** Another file now at the bound transcript path (a replaced or recreated transcript). */
const CHANGED_IDENTITY = Object.freeze({ volumeSerial: "1234", fileId: "fedcba9876543210fedcba9876543210", creationTime: "133000000000000001" });

interface WitnessIo {
  /** Proof attempts the lane started (the prover was called). */
  proves: number;
  /** Continuation reads the lane started. */
  reads: number;
  /** Witness events the manager reported. */
  captureStarted: number;
  pinned: number;
  /** `fail`: the next proofs answer no identity; `hold`: they wait for `releaseProofs`. */
  proofMode: "ok" | "fail" | "hold";
  /** When set, the next continuation reads wait for `releaseReads`. */
  holdReads: boolean;
  /** Exact `from>to` continuation records the synthetic transcript carries. */
  readonly continued: Set<string>;
  /** Pairs the transcript carries but older than the caller's floor: a stale continuation. */
  readonly stale: Set<string>;
  /** The handle identity of the file now at the bound transcript path. */
  fileIdentity: WindowsClaudeTranscriptIdentity;
  /** Every continuation query the lane read, in order. */
  readonly readQueries: Parameters<typeof readClaudeConversationContinuation>[0][];
  /** Answer every held proof: with the witness identity (default) or with none. */
  releaseProofs(result?: "ok" | "fail"): void;
  releaseReads(): void;
}

/**
 * Install a synthetic Windows witness prover and continuation reader (no
 * PowerShell, no provider) and arm continuity lanes for `platform`; the returned
 * cleanup restores every seam.
 */
function installWitnessIo(platform: NodeJS.Platform): { io: WitnessIo; cleanup(): void } {
  const proofWaiters: ((result: "ok" | "fail") => void)[] = [];
  const readWaiters: (() => void)[] = [];
  const io: WitnessIo = {
    proves: 0, reads: 0, captureStarted: 0, pinned: 0, proofMode: "ok", holdReads: false, continued: new Set(),
    stale: new Set(),
    fileIdentity: WITNESS_IDENTITY, readQueries: [],
    releaseProofs: (result = "ok") => { for (const release of proofWaiters.splice(0)) release(result); },
    releaseReads: () => { for (const release of readWaiters.splice(0)) release(); },
  };
  instancesTest.setClaudeContinuityPlatformForTests(platform);
  instancesTest.setClaudeWitnessListenerForTests((event) => {
    if (event === "capture-started") io.captureStarted += 1;
    else io.pinned += 1;
  });
  instancesTest.setClaudeWindowsWitnessIoForTests({
    prove: async () => {
      io.proves += 1;
      if (io.proofMode === "fail") return undefined;
      if (io.proofMode === "hold") {
        const result = await new Promise<"ok" | "fail">((resolve) => { proofWaiters.push(resolve); });
        return result === "ok" ? WITNESS_IDENTITY : undefined;
      }
      return WITNESS_IDENTITY;
    },
    read: async (query) => {
      io.reads += 1;
      io.readQueries.push({ ...query });
      if (io.holdReads) await new Promise<void>((resolve) => { readWaiters.push(resolve); });
      const pair = `${query.fromSessionId}>${query.toSessionId}`;
      // The newest record the transcript holds is this exact pair but predates the
      // caller's floor: the real reader answers false on the timestamp.
      if (io.stale.has(pair)) return false;
      // Pinned: the proved handle must still be the exact file. Unpinned (no pre-fork
      // witness ever pinned): the same exact bounded read of the exact path, with no
      // expected file identity, which is what opens and verifies the file itself.
      const witnessHeld = query.expectWindowsIdentity === undefined
        || JSON.stringify(query.expectWindowsIdentity) === JSON.stringify(io.fileIdentity);
      return witnessHeld && io.continued.has(pair);
    },
  });
  return {
    io,
    cleanup: () => {
      io.releaseProofs("fail");
      io.releaseReads();
      instancesTest.setClaudeContinuityPlatformForTests(undefined);
      instancesTest.setClaudeWitnessListenerForTests(undefined);
      instancesTest.setClaudeWindowsWitnessIoForTests(undefined);
    },
  };
}

interface WindowsRow {
  readonly id: string;
  readonly io: WitnessIo;
  /** Root hooks the synthetic observer actually received, in order. */
  readonly seen: NativeHookEvent[];
  /** When true, the observer silently deduplicates a root SessionStart of its bound session. */
  dedupSameStart: boolean;
  /** Whether the observer positively accepts a root PreToolUse of its bound session. */
  acceptTool: boolean;
  start(session: string, source: string, transcriptPath?: string | null): void;
  pre(session: string, toolUseId: string, relayStartedAtMs?: number): void;
  stop(session: string): void;
  lose(): void;
  recover(session: string): void;
  current(): string | undefined;
}

const pathOf = (harness: Harness, session: string): string => join(harness.root, `${session}.jsonl`);

/**
 * One Claude continuity row armed for the given platform, with a synthetic
 * Windows witness prover and continuation reader (no PowerShell, no provider) and
 * a synthetic observer that admits root starts like the real one. A Windows row
 * carries the protected managed route for `UUID_B` unless `managed` is false.
 */
async function withWitnessRow(
  label: string,
  body: (harness: Harness, row: WindowsRow) => Promise<void>,
  platform: NodeJS.Platform = "win32",
  managed = true,
): Promise<void> {
  const { io, cleanup } = installWitnessIo(platform);
  try {
    await withHarness(label, async (harness) => {
      const id = await createClaude(harness);
      const observer = observerFor(harness, id);
      const handlers = harness.hookHandlers.get(id);
      assert.ok(handlers);
      let bound: string | null = null;
      const seen: NativeHookEvent[] = [];
      const row: WindowsRow = {
        id, io, seen, dedupSameStart: false, acceptTool: true,
        start: (session, source, transcriptPath) => handlers.onEvent(hook({
          hook_event_name: "SessionStart", session_id: session, cwd: harness.workspace, source,
          ...(transcriptPath === null ? {} : { transcript_path: transcriptPath ?? pathOf(harness, session) }),
        })),
        pre: (session, toolUseId, relayStartedAtMs) => handlers.onEvent(preToolUse(session, toolUseId, "Echo",
          relayStartedAtMs === undefined ? {} : { relayStartedAtMs })),
        stop: (session) => handlers.onEvent(hook({ hook_event_name: "Stop", session_id: session })),
        lose: () => { bound = null; assert.equal(observer.identity(null), true); },
        recover: (session) => { bound = session; assert.equal(observer.identity(session), true); },
        current: () => harness.manager.readNativeConversationIdentity(id)?.conversationId,
      };
      observer.onHook = (event) => {
        if (event.agent_id !== undefined) return;
        seen.push(event);
        if (event.hook_event_name === "SessionStart" && typeof event.session_id === "string" && event.cwd === harness.workspace) {
          if (event.session_id === bound && row.dedupSameStart) return;
          bound = event.session_id;
          observer.identity(bound);
        } else if (event.hook_event_name === "PreToolUse" && event.session_id === bound && row.acceptTool
          && typeof event.tool_use_id === "string" && typeof event.tool_name === "string") {
          observer.context.emitRootToolRequest?.(bound, event.tool_use_id, event.tool_name);
        }
      };
      await body(harness, row);
      io.releaseProofs("fail");
      io.releaseReads();
      for (const pty of harness.spawned) pty.emitExit(0);
    }, { claudeContinuity: true, ...(platform === "win32" && managed ? { windowsManagedRoute: UUID_B } : {}) });
  } finally {
    cleanup();
  }
}

/** The proved startup with its pinned Windows witness. */
async function pinnedStartup(row: WindowsRow): Promise<void> {
  row.start(UUID_B, "startup");
  assert.equal(row.current(), UUID_B);
  await until(() => row.io.pinned === 1, "the startup witness pinned");
}

/** A fork the lane refused at once: no continuation was ever read for it. */
async function assertForkRefused(row: WindowsRow, successor: string, what: string): Promise<void> {
  const reads = row.io.reads;
  row.io.continued.add(`${UUID_B}>${successor}`);
  row.start(successor, "fork");
  await settle();
  assert.equal(row.io.reads, reads, `${what}: no continuation proof was attempted`);
  assert.equal(row.current(), UUID_B, `${what}: the predecessor stays current`);
}

/** A fork the lane followed and promoted through the pinned witness. */
async function assertForkPromoted(row: WindowsRow, successor: string, what: string): Promise<void> {
  row.io.continued.add(`${UUID_B}>${successor}`);
  row.start(successor, "fork");
  await until(() => row.current() === successor, what);
}

/**
 * Every continuation read the lane made for one predecessor: only that predecessor's
 * own bound transcript path, for this exact pair, with a real floor, and with no
 * pinned witness identity because this lane never pinned one (and never the POSIX
 * numeric identity a Windows handle cannot map onto).
 */
function assertUnpinnedReads(io: WitnessIo, transcriptPath: string, from: string, to: string): void {
  assert.ok(io.readQueries.length > 0, "the lane read the bound transcript");
  for (const query of io.readQueries) {
    assert.deepEqual([query.transcriptPath, query.fromSessionId, query.toSessionId], [transcriptPath, from, to],
      "only the predecessor's own bound transcript is read, for this exact pair");
    assert.equal("expectWindowsIdentity" in query, false, "a lane that never pinned names no file identity");
    assert.equal("expectIdentity" in query, false, "a Windows lane never uses the POSIX numeric identity");
    assert.equal(Number.isSafeInteger(query.notBeforeMs) && query.notBeforeMs >= 0, true, "the read carries a real floor");
  }
}

for (const variant of [
  { name: "a changed transcript path", path: (harness: Harness) => join(harness.root, "elsewhere", `${UUID_B}.jsonl`) },
  { name: "an omitted transcript path", path: (): null => null },
]) {
  test(`#911 Windows: ${variant.name} on a same-UUID non-startup root ends the old witness even when deduplicated`, async () => {
    await withWitnessRow("witness-path", async (harness, row) => {
      await pinnedStartup(row);
      row.dedupSameStart = true;
      row.start(UUID_B, "compact", variant.path(harness));
      assert.equal(row.seen.at(-1)?.source, "compact", "the observer saw and deduplicated the root");
      await settle();
      assert.equal(row.io.captureStarted, 1, "a deduplicated root establishes no replacement witness");
      await assertForkRefused(row, UUID_D, "a fork after the invalidated witness");
      // Only a positively admitted same-UUID root re-establishes the witness.
      row.dedupSameStart = false;
      row.start(UUID_B, "resume");
      await until(() => row.io.pinned === 2, "the admitted root's replacement witness pinned");
      await assertForkRefused(row, UUID_D, "the successor refused while unpinned, replayed after the fresh pin");
      await assertForkPromoted(row, UUID_E, "a fresh successor follows the fresh witness");
    });
  });
}

for (const variant of [
  { name: "an omitted", path: (): null => null },
  { name: "a changed", path: (harness: Harness) => join(harness.root, "elsewhere", `${UUID_B}.jsonl`) },
]) {
  test(`#911 Windows: a screened same-UUID compact with ${variant.name} transcript after an ambiguous end invalidates the witness`, async () => {
    await withWitnessRow("witness-path-after-end", async (harness, row) => {
      await pinnedStartup(row);
      harness.hookHandlers.get(row.id)!.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, reason: "other" }));
      const observed = row.seen.length;
      row.start(UUID_B, "compact", variant.path(harness));
      assert.equal(row.seen.length, observed, "the ended scope still screens the compact hook");
      assert.equal(row.current(), UUID_B, "the ambiguous end keeps the original scope's identity");
      await assertForkRefused(row, UUID_D, `${variant.name} path ended the old witness despite screening`);
    });
  });
}

for (const variant of [
  { name: "omits", path: (): null => null },
  { name: "changes", path: (harness: Harness) => join(harness.root, "elsewhere", `${UUID_B}.jsonl`) },
]) {
  test(`#911 Windows: an uppercase same-UUID compact that ${variant.name} the transcript is screened yet ends the old witness; only the exact accepted resume re-pins`, async () => {
    await withWitnessRow("witness-case-variant", async (harness, row) => {
      await pinnedStartup(row);
      const caseVariant = UUID_B.toUpperCase();
      assert.notEqual(caseVariant, UUID_B, "the predecessor UUID has hex letters to fold");
      const observed = row.seen.length;
      row.start(caseVariant, "compact", variant.path(harness));
      await settle();
      assert.equal(row.seen.length, observed, "the case-variant compact is screened before the observer");
      assert.equal(row.current(), UUID_B, "the case variant is never admitted as the conversation");
      // The fold only invalidates: an admitted ordinary root hook adopts no witness.
      row.pre(UUID_B, "toolu_no_repin");
      await settle();
      assert.deepEqual([row.io.captureStarted, row.io.pinned], [1, 1], "no replacement witness without an accepted root start");
      await assertForkRefused(row, UUID_D, "the old successor after the case-variant invalidation");
      // A case-only resume, with its own path or none, is never a different conversation.
      const beforeResume = row.seen.length;
      for (const path of [pathOf(harness, caseVariant), null]) {
        row.start(caseVariant, "resume", path);
        await settle();
        assert.equal(row.seen.length, beforeResume, "the case-variant resume is screened before the observer");
        assert.equal(row.current(), UUID_B, "a case-only resume never replaces the current identity");
        assert.deepEqual([row.io.captureStarted, row.io.pinned], [1, 1], "a case-only resume starts no capture");
      }
      await assertForkRefused(row, UUID_C, "a fork after the case-only resume, still unpinned");
      row.start(UUID_B, "resume");
      await until(() => row.io.pinned === 2, "the exact accepted resume's replacement witness pinned");
      await assertForkRefused(row, UUID_D, "the old successor replayed after the fresh pin");
      await assertForkPromoted(row, UUID_E, "a fresh successor follows the exact resume's witness");
    });
  });
}

test("#911 Windows, real observer: a pathless accepted start binds nothing an observer-deduplicated duplicate could fill in", async () => {
  const { io, cleanup } = installWitnessIo("win32");
  try {
    await withHarness("witness-real-pathless", async (harness) => {
      const id = await createClaude(harness);
      const handlers = harness.hookHandlers.get(id)!;
      const current = (): string | undefined => harness.manager.readNativeConversationIdentity(id)?.conversationId;
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup" }));
      assert.equal(current(), UUID_B, "the pathless startup was the accepted root start");
      // A duplicate the real observer deduplicates, now naming a path, then an ordinary hook.
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup",
        transcript_path: pathOf(harness, UUID_B) }));
      handlers.onEvent(hook({ hook_event_name: "UserPromptSubmit", session_id: UUID_B, prompt_id: randomUUID() }));
      await settle();
      assert.deepEqual([io.captureStarted, io.proves], [0, 0], "the duplicate's path is never adopted or proved");
      io.continued.add(`${UUID_B}>${UUID_D}`);
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_D, cwd: harness.workspace, source: "fork",
        transcript_path: pathOf(harness, UUID_D) }));
      await settle();
      assert.equal(io.reads, 0, "with no bound predecessor transcript the candidate is refused");
      assert.equal(current(), UUID_B);
      harness.spawned[0]?.emitExit(0);
    }, { claudeContinuity: true, extra: { nativeStatusObserverFactory: createNativeStatusObserverFactory() },
      windowsManagedRoute: UUID_B });
  } finally {
    cleanup();
  }
});

test("#911 Windows: a fork whose pinned transcript path now holds another file is refused; every retry keeps the pinned identity", async () => {
  let now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("witness-changed-file", async (harness, row) => {
      await pinnedStartup(row);
      row.io.fileIdentity = CHANGED_IDENTITY; // The bound path is no longer the proved file.
      row.io.continued.add(`${UUID_B}>${UUID_D}`);
      row.start(UUID_D, "fork");
      await until(() => row.io.reads >= 2, "a bounded retry of the pinned read");
      now += 5_001; // Close the handoff window on the lane's clock.
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      const reads = row.io.reads;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.equal(row.io.reads, reads, "the refused handoff stopped reading");
      for (const query of row.io.readQueries) {
        assert.deepEqual(query.expectWindowsIdentity, WITNESS_IDENTITY, "every retry names the pinned identity");
        assert.equal("expectIdentity" in query, false, "no numeric identity on the Windows lane");
        assert.deepEqual([query.transcriptPath, query.fromSessionId, query.toSessionId], [pathOf(harness, UUID_B), UUID_B, UUID_D]);
      }
      assert.equal(row.current(), UUID_B, "a changed file never advances the scope");
      row.pre(UUID_D, "toolu_mismatch");
      await assertRefused(callWith(sourceFor(harness, row.id), "toolu_mismatch"), "a mismatched candidate cannot act");
      row.io.fileIdentity = WITNESS_IDENTITY;
      await assertForkPromoted(row, UUID_E, "positive control: the unchanged pinned file proves a fresh fork");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#911 Windows: a same-UUID, same-path resume carries the pinned witness, so a replaced file is still refused", async () => {
  let now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("witness-resume-pin", async (harness, row) => {
      await pinnedStartup(row);
      // The same live conversation resumes on the same transcript path: the logical
      // scope is unchanged, so the pinned witness carries over rather than waiting on
      // a recapture a fork could arrive before.
      row.start(UUID_B, "resume");
      await settle();
      assert.deepEqual([row.io.captureStarted, row.io.pinned], [1, 1],
        "the same-path resume carried the existing witness instead of re-proving it");
      assert.equal(row.current(), UUID_B, "the resume keeps the predecessor current");
      row.io.fileIdentity = CHANGED_IDENTITY; // The bound path is no longer the proved file.
      row.io.continued.add(`${UUID_B}>${UUID_D}`);
      row.start(UUID_D, "fork");
      await until(() => row.io.reads >= 1, "the fork read through the carried witness");
      now += 5_001; // Close the handoff window on the lane's clock.
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      const reads = row.io.reads;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.equal(row.io.reads, reads, "the refused handoff stopped reading");
      for (const query of row.io.readQueries) {
        assert.deepEqual(query.expectWindowsIdentity, WITNESS_IDENTITY, "every read still names the original pin");
        assert.equal("expectIdentity" in query, false, "no numeric identity on the Windows lane");
        assert.deepEqual([query.transcriptPath, query.fromSessionId, query.toSessionId], [pathOf(harness, UUID_B), UUID_B, UUID_D]);
      }
      assert.equal(row.current(), UUID_B, "a file replaced under the bound path never advances the scope across a resume");
      row.pre(UUID_D, "toolu_resume_mismatch");
      await assertRefused(callWith(sourceFor(harness, row.id), "toolu_resume_mismatch"), "a mismatched candidate cannot act");
      row.io.fileIdentity = WITNESS_IDENTITY;
      await assertForkPromoted(row, UUID_E, "positive control: the carried witness still proves a fresh fork");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#911 Windows: a deduplicated same-UUID root naming the same transcript keeps the witness", async () => {
  await withWitnessRow("witness-same-path", async (_harness, row) => {
    await pinnedStartup(row);
    row.dedupSameStart = true;
    row.start(UUID_B, "compact");
    await settle();
    assert.equal(row.io.captureStarted, 1, "the deduplicated root neither dropped nor re-captured the witness");
    await assertForkPromoted(row, UUID_D, "the unchanged witness still proves a fork");
  });
});

test("#911 Windows: an identity loss clears pending forks; their deferred proofs never promote after recovery", async () => {
  await withWitnessRow("witness-loss-fork", async (_harness, row) => {
    await pinnedStartup(row);
    row.start(UUID_D, "fork"); // No continuation record yet: the fork is pending.
    await until(() => row.io.reads > 0, "the pending fork read its proof");
    row.lose();
    row.recover(UUID_B);
    row.io.continued.add(`${UUID_B}>${UUID_D}`);
    const reads = row.io.reads;
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    assert.ok(row.io.reads <= reads + 1, "the cleared fork stopped reading");
    assert.equal(row.current(), UUID_B, "a fork pending across the loss never becomes current");
    await assertForkPromoted(row, UUID_E, "a fresh fork after recovery is followed");
  });
});

test("#911 Windows: a proof answering across an identity loss and recovery is refused after the proof", async () => {
  await withWitnessRow("witness-loss-read", async (_harness, row) => {
    await pinnedStartup(row);
    row.io.holdReads = true;
    row.io.continued.add(`${UUID_B}>${UUID_D}`);
    row.start(UUID_D, "fork");
    await until(() => row.io.reads === 1, "the fork's proof is in flight");
    row.lose();
    row.recover(UUID_B);
    row.io.holdReads = false;
    row.io.releaseReads();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(row.current(), UUID_B, "the predecessor changed during the proof, so it promotes nothing");
    await assertForkPromoted(row, UUID_E, "positive control: a proof spanning no loss promotes");
  });
});

test("#911 Windows: an in-flight witness capture completing after an identity loss and recovery pins nothing", async () => {
  await withWitnessRow("witness-loss-capture", async (harness, row) => {
    row.io.proofMode = "hold";
    row.start(UUID_B, "startup");
    await until(() => row.io.proves === 1, "the startup capture is in flight");
    row.lose();
    row.recover(UUID_B);
    row.io.proofMode = "ok";
    row.io.releaseProofs();
    await settle();
    await settle();
    assert.equal(row.io.pinned, 0, "the stale capture never pinned");
    // The lane still has its live predecessor and that predecessor's own bound
    // transcript, so the exact read of that one path decides the fork: a pin the
    // startup never got is not by itself a refusal, and no read names a witness.
    await assertForkPromoted(row, UUID_D, "the fork after the loss is decided by the unpinned read");
    assertUnpinnedReads(row.io, pathOf(harness, UUID_B), UUID_B, UUID_D);
  });
});

test("#911/#912 Windows: a row without the managed route never transfers its owner, even to an exactly recorded fork", async () => {
  const now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
  await withWitnessRow("witness-routeless", async (harness, row) => {
    await pinnedStartup(row);
    const source = sourceFor(harness, row.id);
    row.pre(UUID_B, "toolu_before_fork", now);
    await callWith(source, "toolu_before_fork");
    assert.equal(harness.delegate.calls.at(-1)?.context.conversationId, UUID_B, "the current conversation keeps its tools");

    // Every fact a managed row would promote on: the exact live predecessor, its
    // pinned witness, and the provider-recorded continuation of this exact pair.
    row.io.continued.add(`${UUID_B}>${UUID_D}`);
    row.start(UUID_D, "fork");
    await settle();
    await settle();
    assert.equal(row.io.reads, 0, "no continuation proof was ever started");
    assert.equal(row.current(), UUID_B, "the predecessor stays current");
    row.pre(UUID_D, "toolu_successor", now);
    await assertRefused(callWith(source, "toolu_successor"), "the unrouted successor inherits no managed owner");
    row.pre(UUID_B, "toolu_after_fork", now);
    await callWith(source, "toolu_after_fork");
    assert.equal(harness.delegate.calls.at(-1)?.context.conversationId, UUID_B, "the predecessor still owns its own work");
    assert.equal(harness.delegate.calls.length, 2, "only the two current-conversation calls ran");
  }, "win32", false);
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#911 Windows: a fork needs the exact live predecessor, and a same-UUID fork never takes the shortcut", async () => {
  await withWitnessRow("witness-predecessor", async (_harness, row) => {
    await pinnedStartup(row);
    const before = row.seen.length;
    row.start(UUID_B, "fork");
    row.start(UUID_B.toUpperCase(), "fork");
    await settle();
    assert.equal(row.seen.length, before, "a same-UUID fork, in either hex case, never reached the observer");
    assert.equal(row.io.reads, 0, "a case variant of the predecessor is refused at screening, never proved");
    assert.equal(row.current(), UUID_B);
    row.lose();
    await assertForkRefused(row, UUID_D, "a fork while the predecessor's identity is lost");
    row.recover(UUID_B);
    await assertForkPromoted(row, UUID_D, "the same successor after recovery, with its predecessor live");
  });
});

test("#911 Windows: only a positively admitted root dispatch retries the capture; a stale Stop never does", async () => {
  await withWitnessRow("witness-retry", async (_harness, row) => {
    row.io.proofMode = "fail";
    row.start(UUID_B, "startup");
    await until(() => row.io.captureStarted === 1 && row.io.proves === 1, "the startup capture ran");
    await settle();
    assert.equal(row.io.pinned, 0);
    row.io.proofMode = "ok";
    row.stop(UUID_B);
    row.acceptTool = false;
    row.pre(UUID_B, "toolu_refused");
    await settle();
    assert.equal(row.io.captureStarted, 1, "neither a stale Stop nor a refused tool hook re-armed the capture");
    row.acceptTool = true;
    row.pre(UUID_B, "toolu_admitted");
    await until(() => row.io.pinned === 1, "the admitted root tool dispatch re-captured the witness");
    assert.equal(row.io.captureStarted, 2);
    await assertForkPromoted(row, UUID_E, "the re-captured witness proves a fresh fork");
  });
});

test("#911 Windows: a successor refused with no bound transcript stays refused after a fresh pin; a fresh UUID is followed", async () => {
  await withWitnessRow("witness-replay", async (harness, row) => {
    await pinnedStartup(row);
    // The witness is genuinely invalidated: a same-UUID root with no transcript path
    // ends the bound one, and nothing is re-bound until an admitted root names it.
    row.start(UUID_B, "compact", null);
    await assertForkRefused(row, UUID_D, "a fork with no bound predecessor transcript");
    row.start(UUID_B, "resume");
    await until(() => row.io.pinned === 2, "a fresh pin");
    await assertForkRefused(row, UUID_D, "the same successor replayed after the fresh pin");
    await assertForkRefused(row, UUID_D.toUpperCase(), "a case variant of the same successor after the fresh pin");
    await assertForkPromoted(row, UUID_E, "a fresh successor UUID after the pin");
  });
});

for (const { refusals, full } of [{ refusals: 63, full: false }, { refusals: 64, full: true }]) {
  test(`#911 Windows: the non-evicting unbound-successor set after ${refusals} distinct refusals ${full ? "refuses every later fork" : "still follows a fresh one"}`, async () => {
    await withWitnessRow("witness-bound", async (_harness, row) => {
      await pinnedStartup(row);
      row.start(UUID_B, "compact", null); // The bound transcript is gone until a root names one again.
      for (let index = 0; index < refusals; index += 1) {
        await assertForkRefused(row, randomUUID(), `a fork with no bound transcript ${index}`);
      }
      row.start(UUID_B, "resume");
      await until(() => row.io.pinned === 2, "a fresh pin");
      if (full) await assertForkRefused(row, UUID_E, "a fresh successor once the set holds its bound");
      else await assertForkPromoted(row, UUID_E, "a fresh successor below the bound");
    });
  });
}

for (const managed of [true, false]) {
  test(`#911 Windows: a fork before any root binds never opens the first scope (${managed ? "managed route" : "no managed route"})`, async () => {
    await withWitnessRow("witness-first-fork", async (_harness, row) => {
      row.io.continued.add(`${UUID_B}>${UUID_D}`);
      row.start(UUID_D, "fork");
      await settle();
      assert.equal(row.current(), undefined, "an unbound lane never takes a fork as its first conversation");
      assert.equal(row.seen.length, 0, "the observer never saw the unproved first root");
      assert.equal(row.io.reads, 0);
      await pinnedStartup(row);
      if (managed) {
        // The managed route drops every pre-root hook naming another conversation
        // before the continuity screen (its exact-conversation check), so after the
        // pin a successor moves authority only on its own exact recorded proof.
        await assertForkPromoted(row, UUID_E, "a fresh successor follows the pinned predecessor");
      } else {
        // Without the managed route no fork is ever followed, before or after a pin.
        await assertForkRefused(row, UUID_D, "the successor seen before any root, replayed after the pin");
        await assertForkRefused(row, UUID_E, "a fresh successor of a route-less row");
      }
    }, "win32", managed);
  });
}

test("#911 Windows: a capture in flight when a fork arrives never pins, and the fork is decided only by the exact read", async () => {
  await withWitnessRow("witness-fork-fence", async (harness, row) => {
    row.io.proofMode = "hold";
    row.start(UUID_B, "startup");
    await until(() => row.io.proves === 1, "the startup capture is in flight");
    row.pre(UUID_B, "toolu_queued"); // A positively admitted retry, coalesced before the fork.
    // The fork arrives while that proof runs, and its own read is held: the capture is
    // fenced off for good, and only the exact read of the one bound transcript can
    // decide the fork itself.
    row.io.holdReads = true;
    row.io.continued.add(`${UUID_B}>${UUID_D}`);
    row.start(UUID_D, "fork");
    await until(() => row.io.reads === 1, "the fork's exact read is in flight");
    row.io.releaseProofs("ok");
    await settle();
    await settle();
    assert.equal(row.io.pinned, 0, "the capture begun before the fork never pinned");
    assert.equal(row.io.proves, 1, "the retry queued before the fork never ran after it");
    assert.equal(row.current(), UUID_B, "a held read decides nothing while it runs");
    row.io.holdReads = false;
    row.io.releaseReads();
    await until(() => row.current() === UUID_D, "the fork is decided by the unpinned read");
    assertUnpinnedReads(row.io, pathOf(harness, UUID_B), UUID_B, UUID_D);
  });
});

test("#911 Windows: a capture makes at most four proof attempts", async () => {
  await withWitnessRow("witness-budget", async (harness, row) => {
    row.io.proofMode = "fail";
    row.start(UUID_B, "startup");
    await until(() => row.io.proves === 1, "the startup capture ran");
    for (let index = 0; index < 6; index += 1) {
      await settle();
      row.pre(UUID_B, `toolu_budget_${index}`);
      await settle();
    }
    assert.equal(row.io.proves, 4, "the native prover ran at most four times for an unreadable transcript");
    assert.equal(row.io.captureStarted, 4);
    assert.equal(row.io.pinned, 0);
    // The exhausted proof budget leaves the lane unpinned, not blind: the exact read
    // of the one bound transcript still decides, and never names a witness.
    await assertForkPromoted(row, UUID_D, "a fork after the exhausted budget is decided by the exact read");
    assertUnpinnedReads(row.io, pathOf(harness, UUID_B), UUID_B, UUID_D);
  });
});

test("#911 Windows: a startup whose witness never pinned still adopts the exact proved continuation", async () => {
  let now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("witness-unpinned-adopt", async (harness, row) => {
      row.io.proofMode = "fail"; // The fresh transcript file was not ready at startup.
      row.start(UUID_B, "startup");
      assert.equal(row.current(), UUID_B, "the predecessor is bound and current without any pin");
      await until(() => row.io.proves === 1, "the startup capture ran and answered nothing");
      await settle();
      assert.deepEqual([row.io.pinned, row.io.reads], [0, 0], "nothing pinned, and no continuation read before a fork");
      // The fork names its own transcript; only the predecessor's bound path is ever read.
      row.io.continued.add(`${UUID_B}>${UUID_D}`);
      row.start(UUID_D, "fork");
      await until(() => row.current() === UUID_D, "the exact unpinned read adopted the successor");
      assertUnpinnedReads(row.io, pathOf(harness, UUID_B), UUID_B, UUID_D);
      // The adopted successor works the original logical scope; the predecessor does not.
      const source = sourceFor(harness, row.id);
      row.pre(UUID_D, "toolu_adopted", now);
      await callWith(source, "toolu_adopted");
      assert.equal(harness.delegate.calls.at(-1)?.context.conversationId, UUID_B,
        "the adopted continuation keeps the original logical conversation owner");
      row.pre(UUID_B, "toolu_predecessor", now);
      await assertRefused(callWith(source, "toolu_predecessor"), "the abandoned predecessor cannot act as the continuation");
      assert.equal(source.releaseCount, 0, "the adoption spent no transport");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#911 Windows: without a pinned witness a stale or unrecorded continuation is still refused and cannot act", async () => {
  let now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("witness-unpinned-refuse", async (harness, row) => {
      row.io.proofMode = "fail";
      row.start(UUID_B, "startup");
      await until(() => row.io.proves === 1, "the startup capture ran and answered nothing");
      assert.equal(row.io.pinned, 0, "no pre-fork witness was pinned");
      // The newest record the bound transcript holds names this exact pair but predates
      // the lane's floor.
      row.io.stale.add(`${UUID_B}>${UUID_D}`);
      let reads = row.io.reads;
      row.start(UUID_D, "fork");
      await until(() => row.io.reads > reads, "the stale candidate was read");
      now += 5_001; // Close the handoff window on the lane's clock.
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      reads = row.io.reads;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.equal(row.io.reads, reads, "the refused handoff stopped reading");
      assert.equal(row.current(), UUID_B, "a stale continuation never advances the scope");
      assertUnpinnedReads(row.io, pathOf(harness, UUID_B), UUID_B, UUID_D);
      row.pre(UUID_D, "toolu_stale");
      await assertRefused(callWith(sourceFor(harness, row.id), "toolu_stale"), "a stale candidate cannot act");
      // A candidate the bound transcript never recorded at all.
      reads = row.io.reads;
      row.start(UUID_E, "fork");
      await until(() => row.io.reads > reads, "the unrecorded candidate was read");
      now += 5_001;
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      assert.equal(row.current(), UUID_B, "a continuation with no record never advances the scope");
      row.pre(UUID_E, "toolu_unrecorded");
      await assertRefused(callWith(sourceFor(harness, row.id), "toolu_unrecorded"), "an unrecorded candidate cannot act");
      // Positive control: the same unpinned lane adopts the pair the transcript holds.
      await assertForkPromoted(row, UUID_C, "positive control: the exact paired record is adopted");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#911 Windows: an unpinned fork cannot adopt across or after SessionEnd", async () => {
  await withWitnessRow("witness-unpinned-end", async (harness, row) => {
    row.io.proofMode = "fail";
    row.start(UUID_B, "startup");
    row.io.holdReads = true;
    row.io.continued.add(`${UUID_B}>${UUID_D}`);
    row.start(UUID_D, "fork");
    await until(() => row.io.reads === 1, "the exact read is in flight");
    // An ordinary end keeps this owner for a later recovery, but it is not available
    // for calls, so it neither finishes nor starts a continuation follow.
    harness.hookHandlers.get(row.id)!.onEvent(hook({ hook_event_name: "SessionEnd", session_id: UUID_B, reason: "other" }));
    row.io.holdReads = false;
    row.io.releaseReads();
    await settle();
    assert.equal(row.current(), UUID_B, "a successful read crossing the end cannot promote");
    await assertForkRefused(row, UUID_E, "a fork arriving after the end");
    row.start(UUID_B, "resume");
    await assertForkPromoted(row, UUID_C, "an admitted resume makes a fresh follow eligible");
  });
});

test("#911 Windows: an unpinned follow keeps every current-lane fence: a loss across the read adopts nothing", async () => {
  await withWitnessRow("witness-unpinned-fence", async (_harness, row) => {
    row.io.proofMode = "fail";
    row.start(UUID_B, "startup");
    await until(() => row.io.proves === 1, "the startup capture ran and answered nothing");
    row.io.holdReads = true;
    row.io.continued.add(`${UUID_B}>${UUID_D}`);
    row.start(UUID_D, "fork");
    await until(() => row.io.reads === 1, "the unpinned proof is in flight");
    row.lose();
    row.recover(UUID_B);
    row.io.holdReads = false;
    row.io.releaseReads();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(row.current(), UUID_B, "the predecessor changed across the read, so it promotes nothing");
    await assertForkPromoted(row, UUID_E, "positive control: an unpinned read spanning no loss promotes");
  });
});

test("#911 Windows: admitted dispatches during a running proof coalesce into one retry; unadmitted hooks queue nothing", async () => {
  await withWitnessRow("witness-coalesce", async (_harness, row) => {
    row.io.proofMode = "hold";
    row.start(UUID_B, "startup");
    await until(() => row.io.proves === 1, "the startup capture is in flight");
    row.stop(UUID_B);
    row.acceptTool = false;
    row.pre(UUID_B, "toolu_unadmitted");
    row.io.releaseProofs("fail");
    await settle();
    await settle();
    assert.equal(row.io.proves, 1, "a stale Stop or refused tool hook during the proof queued no retry");
    row.acceptTool = true;
    row.pre(UUID_B, "toolu_first");
    await until(() => row.io.proves === 2, "an admitted dispatch started the next attempt");
    for (const key of ["toolu_a", "toolu_b", "toolu_c"]) row.pre(UUID_B, key);
    await settle();
    assert.equal(row.io.proves, 2, "admitted dispatches while a proof runs start no concurrent proof");
    row.io.releaseProofs("fail");
    await until(() => row.io.proves === 3, "the coalesced retry ran once");
    row.io.releaseProofs("ok");
    await until(() => row.io.pinned === 1, "the coalesced retry pinned the witness");
    await settle();
    assert.equal(row.io.proves, 3, "three admitted dispatches during one proof coalesced into one retry");
    await assertForkPromoted(row, UUID_E, "the pinned witness proves a fresh fork");
  });
});

test("#911 Windows: a valid proof answering after the handoff window promotes nothing and is not retried", async () => {
  let now = 1_000_000;
  instancesTest.setNativeMcpClearClockForTests(() => now);
  try {
    await withWitnessRow("witness-deadline", async (_harness, row) => {
      await pinnedStartup(row);
      row.io.holdReads = true;
      row.io.continued.add(`${UUID_B}>${UUID_D}`);
      row.start(UUID_D, "fork");
      await until(() => row.io.reads === 1, "the fork's proof is in flight");
      now += 5_001; // Past the five-second handoff window on the lane's clock.
      row.io.holdReads = false;
      row.io.releaseReads();
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      assert.equal(row.current(), UUID_B, "a late success never promotes");
      assert.equal(row.io.reads, 1, "the expired handoff is never read again");
      await assertForkPromoted(row, UUID_E, "positive control: a fork proved inside its own window promotes");
    });
  } finally {
    instancesTest.setNativeMcpClearClockForTests(undefined);
  }
});

test("#911 Windows, real observer: a same-UUID transcript rebind on an ordinary hook ends the witness and its in-flight proof", async () => {
  const { io, cleanup } = installWitnessIo("win32");
  try {
    await withHarness("witness-real-rebound", async (harness) => {
      const id = await createClaude(harness);
      const handlers = harness.hookHandlers.get(id)!;
      const tB = pathOf(harness, UUID_B);
      const tB2 = join(harness.root, "b2.jsonl");
      for (const file of [tB, tB2]) writeFileSync(file, "", "utf8");
      const current = (): string | undefined => harness.manager.readNativeConversationIdentity(id)?.conversationId;
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_B, cwd: harness.workspace, source: "startup", transcript_path: tB }));
      assert.equal(current(), UUID_B, "the real observer proved the startup");
      await until(() => io.pinned === 1, "the startup witness pinned");
      io.holdReads = true;
      io.continued.add(`${UUID_B}>${UUID_D}`);
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_D, cwd: harness.workspace, source: "fork", transcript_path: pathOf(harness, UUID_D) }));
      await until(() => io.reads === 1, "the fork's proof is in flight");
      // A same-session root hook on another transcript: the real observer resets its scope.
      handlers.onEvent(hook({ hook_event_name: "PreToolUse", session_id: UUID_B, cwd: harness.workspace,
        tool_name: `mcp__${SERVER_NAME}__Echo`, tool_use_id: "toolu_on_b2", transcript_path: tB2 }));
      io.holdReads = false;
      io.releaseReads();
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      assert.equal(current(), UUID_B, "the proof in flight at the rebind never promotes");
      assert.equal(io.captureStarted, 1, "the ordinary hook's path was never adopted or captured");
      const reads = io.reads;
      io.continued.add(`${UUID_B}>${UUID_E}`);
      handlers.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_E, cwd: harness.workspace, source: "fork", transcript_path: pathOf(harness, UUID_E) }));
      await settle();
      assert.equal(io.reads, reads, "with no bound transcript a fresh fork is refused without a read");
      assert.equal(current(), UUID_B);
      harness.spawned[0]?.emitExit(0);
    }, { claudeContinuity: true, extra: { nativeStatusObserverFactory: createNativeStatusObserverFactory() },
      windowsManagedRoute: UUID_B });
  } finally {
    cleanup();
  }
});

test("#911 POSIX: a continuity lane keeps its behavior and never consults the Windows witness", async () => {
  await withWitnessRow("witness-posix", async (harness, row) => {
    row.start(UUID_B, "startup");
    assert.equal(row.current(), UUID_B);
    const before = row.seen.length;
    row.start(UUID_B, "fork");
    assert.equal(row.seen.length, before + 1, "the same-UUID shortcut is unchanged off Windows");
    row.dedupSameStart = true;
    row.start(UUID_B, "compact", join(harness.root, "elsewhere", `${UUID_B}.jsonl`));
    row.stop(UUID_B);
    row.pre(UUID_B, "toolu_posix");
    await settle();
    assert.deepEqual([row.io.proves, row.io.reads, row.io.captureStarted, row.io.pinned], [0, 0, 0, 0]);
  }, "linux");
});
