/**
 * Focused component coverage for the OWNING manager's owned Codex backend wiring
 * in `InstanceManager` (issue #277 owning-manager slice).
 *
 * EVIDENCE SCOPE: every child here is synthetic. The TUI is an injected fake PTY,
 * the backend is an injected fake lease over a fake captured child handle, the
 * launch provider is a test provider that attaches a test rendering plan, and the
 * hook source and observer are the same synthetic shapes the owner-slice suite
 * uses. The #903 name-edit cases substitute the production observer and an inert
 * loopback app-server fixture. None of these tests runs a real provider binary,
 * reads provider configuration or credentials, or proves real TUI rendering.
 *
 * What it does prove is the manager contract: the lease is created and retained on
 * the exact row synchronously, before readiness is awaited; the genuine TUI is
 * spawned from the SAME plan and the SAME fulfilled lease connection rather than the
 * standalone descriptor; the row owns both processes, so no authority calls it gone
 * while either is unsettled, and its staged private files wait for the backend too;
 * every cancellation edge, readiness rejection, late answer, and throwing observer
 * stays fail closed with zero new children; the private backend-ready observer seam
 * fires once, in order, and leaks nothing into a public snapshot; and a named-profile
 * refusal, a plan with no factory, and every non-owned row reach the fixed closed
 * error lane or the unchanged legacy path before any spawn.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { normalizeConfig } from "../src/config";

import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunch,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeHookSourceRegistrar,
  type NativeInstanceView,
  type NativeOwnedCodexBackendObservationSource,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
  type NativeStatusObserverFactory,
  type NativeCodexNameEdit,
  type NativeCodexNameEditResult,
  type OwnedCodexBackendFactory,
  type StatusRegistrar,
} from "../src/session-host/instances";
import {
  NativeCodexOwnedProfileUnsupportedError,
  createNativeCliLauncher,
  type NativeCodexOwnedLaunchPlan,
  type NativeCodexOwnedTuiConnection,
} from "../src/session-host/native-cli-launch";
import { createRelayedOwnedCodexBackendFactory, type RelayedOwnedCodexBackendLaunchRequest } from "../src/session-host/native-codex-owned-composite";
import type {
  OwnedCodexBackendLaunchIdentity,
  OwnedCodexBackendLease,
  OwnedCodexBackendReady,
  OwnedCodexBackendSettlement,
  OwnedCodexBackendStatus,
  OwnedCodexTuiConnection,
} from "../src/session-host/native-codex-backend";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import type {
  NativeHookArtifactCleanup,
  NativeHookArtifactLease,
} from "../src/session-host/native-hook-launch-prep";
import type {
  NativeHookRegistration,
  NativeHookSourceHandlers,
} from "../src/session-host/broker";
import type {
  NativeHookBootstrap,
  NativeHookEvent,
  NativeHookFailure,
} from "../src/session-host/native-hook-protocol";
import type { NativeStatusObservation, NativeStatusSupportMap } from "../src/session-host/native-status";
import type { NativeCodexTuiRootFactsSource, NativeCodexTuiRootFactsSnapshot } from "../src/session-host/native-codex-tui-root-facts";
import { NativeCodexRpcStatusObserver, type NativeCodexLiveNameProof } from "../src/session-host/native-codex-rpc-status";
import { createNativeStatusObserverFactory } from "../src/session-host/native-observer-factory";
import {
  FakeCodexAppServer,
  idleStatus,
  type FakeThread,
  type FakeThreadStatus,
} from "./session-host-native-codex-rpc-fixture";
import { decodeNativeInitialPromptFile } from "../src/session-host/native-initial-prompt";
import { createLocalOwningHostService } from "../src/session-host/owning-host-service";
import { MAX_NATIVE_SESSION_NAME_LENGTH, MAX_SESSION_SPAWN_TITLE_BYTES, isValidNativeDisplayName } from "../src/session-host/protocol";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

/** The synthetic bearer, endpoint, and auth name every case shares. */
const SYNTHETIC_BEARER = "synthetic-observer-bearer-never-public";
const SYNTHETIC_AUTH_ENV = "PI_REVIEW_GATE_OWNED_CODEX_RPC_SYNTHETIC";
const SYNTHETIC_ENDPOINT = "ws://127.0.0.1:54321";
const LAUNCH_PREPARATION_ERROR = "session-host: instance launch preparation failed";

/**
 * The composite lease's retained fresh-root facts source. The manager must forward
 * THIS exact object to this run's observer and read nothing from it.
 */
const SYNTHETIC_ROOT_FACTS: NativeCodexTuiRootFactsSource = Object.freeze({
  current: () => Object.freeze({ phase: "empty" as const }),
  watch: () => () => undefined,
});

/* -------------------------------------------------------------------------- *
 * Synthetic fixtures                                                          *
 * -------------------------------------------------------------------------- */

/** One synthetic owned TUI child that records exactly what its owner did to it. */
class SpyPty implements InstancePty {
  static #nextPid = 810_000;
  readonly pid: number;
  cols: number;
  rows: number;
  readonly spawnDescriptor: InstanceSpawnDescriptor;
  readonly killSignals: string[] = [];
  /** How many real arguments each kill() call carried, in call order. */
  readonly killArgumentCounts: number[] = [];
  readonly writes: (string | Buffer)[] = [];
  exitsOnSignal: "SIGTERM" | "SIGKILL" | "none" = "SIGTERM";
  /**
   * OFF by default. When a case turns it on, a genuinely argument-less `kill()` on
   * THIS handle is answered the way a cooperative owned handle answers its forced
   * escalation: with this handle's own exit event. That call is what the manager
   * makes after the grace window on the platform whose owned PTY handle takes no
   * signal argument, so a case whose stop ladder ends there can observe its real
   * ladder instead of a TUI that can never settle. It stays handle-local and
   * independent of the backend: never for an explicit `undefined` argument, never
   * for a handle that declared `exitsOnSignal: "none"`, never once this handle has
   * exited, and never because this row's backend settled. Recorded signal names,
   * the SIGTERM and SIGKILL translations, and every other case's fake-exit
   * semantics are untouched.
   */
  exitsOnForcedHandleCall = false;
  exited = false;
  readonly #dataListeners: ((data: string) => void)[] = [];
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = SpyPty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
    this.spawnDescriptor = descriptor;
  }

  onData(listener: (data: string) => void): { dispose(): void } {
    this.#dataListeners.push(listener);
    return { dispose: () => { const i = this.#dataListeners.indexOf(listener); if (i >= 0) this.#dataListeners.splice(i, 1); } };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => { const i = this.#exitListeners.indexOf(listener); if (i >= 0) this.#exitListeners.splice(i, 1); } };
  }

  on(_eventName: "error", _listener: (error: Error) => void): void { /* not exercised */ }
  removeListener(_eventName: "error", _listener: (error: Error) => void): void { /* not exercised */ }
  write(data: string | Buffer): void { this.writes.push(data); }
  resize(_cols: number, _rows: number): void { /* not exercised */ }
  pause(): void { /* not exercised */ }
  resume(): void { /* not exercised */ }

  kill(...args: [] | [signal?: string]): void {
    this.killArgumentCounts.push(args.length);
    const name = args[0] ?? "SIGHUP";
    this.killSignals.push(name);
    if (this.exited) return;
    if (this.exitsOnSignal === name) {
      this.emitExit(name === "SIGKILL" ? 9 : 15);
    } else if (args.length === 0 && this.exitsOnForcedHandleCall && this.exitsOnSignal !== "none") {
      // A forced owned-handle escalation carries no POSIX signal, so this handle's
      // exit is reported with a code and no signal.
      this.emitExit(1);
    }
  }

  emitExit(exitCode: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode, signal });
  }
}

class RecordingPiRegistrar implements StatusRegistrar {
  readonly requests: string[] = [];

  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    this.requests.push(instanceId);
    return {
      bootstrap: {
        version: 1,
        socketPath: `/synthetic/pi/${instanceId}.sock`,
        token: randomBytes(32).toString("hex"),
        instanceId,
        generation: randomUUID(),
      },
      release: () => { /* not exercised */ },
    };
  }
}

class SpyNativeRegistrar implements NativeHookSourceRegistrar {
  readonly requests: { instanceId: string; backend: NativeCliBackend }[] = [];
  readonly releases: string[] = [];
  readonly handlers = new Map<string, NativeHookSourceHandlers>();

  registerNativeHookSource(
    instanceId: string,
    backend: NativeCliBackend,
    handlers: NativeHookSourceHandlers,
  ): NativeHookRegistration {
    this.requests.push({ instanceId, backend });
    this.handlers.set(instanceId, handlers);
    const bootstrap: NativeHookBootstrap = {
      version: 1,
      socketPath: `/synthetic/native/${instanceId}.sock`,
      generation: randomUUID(),
      instanceId,
      backend,
      token: randomBytes(32).toString("hex"),
    };
    return {
      bootstrap,
      release: () => {
        this.releases.push(instanceId);
        this.handlers.delete(instanceId);
      },
    };
  }

  emitEvent(instanceId: string, event: NativeHookEvent): void {
    this.handlers.get(instanceId)?.onEvent(event);
  }
}

/** A staged-artifact handle that only counts how often it was asked to clean up. */
class SpyLease implements NativeHookArtifactLease {
  readonly root = "/synthetic/native-artifacts";
  cleanupCount = 0;

  cleanup(): Promise<NativeHookArtifactCleanup> {
    this.cleanupCount += 1;
    return Promise.resolve({ removed: [this.root], preserved: [] });
  }
}

/**
 * The host reader for these cases. It records the order of the manager's optional
 * calls; the harness decides which shape (with or without the owned-backend seam)
 * it builds.
 */
class SpyObserver implements NativeStatusObserver {
  readonly events: string[] = [];
  readonly backendSources: NativeOwnedCodexBackendObservationSource[] = [];
  disposeCount = 0;
  invalidateCount = 0;
  support: NativeStatusSupportMap = {};
  /** When set, the owned-backend seam throws, exactly as a broken source would. */
  throwOnBackend = false;

  constructor(readonly context: NativeStatusObserverContext) {}

  acceptHook(_event: NativeHookEvent): void { /* not exercised here */ }
  acceptFailure(_failure: NativeHookFailure): void { /* not exercised here */ }
  invalidate(): void { this.invalidateCount += 1; }
  dispose(): void { this.disposeCount += 1; }
  observeOwnedStartup(): void { this.events.push("startup"); }

  emit(observation: NativeStatusObservation) { return this.context.emit(observation); }
}

/** The same reader, additionally accepting the owned-backend seam. */
class SpyBackendObserver extends SpyObserver {
  observeOwnedCodexBackend(source: NativeOwnedCodexBackendObservationSource): void {
    this.events.push("backend");
    this.backendSources.push(source);
    if (this.throwOnBackend) throw new Error("synthetic source failure carrying no secret");
  }
}

/**
 * A synthetic Codex reader that can positively PROVE and then withdraw one live
 * name scope on demand (#903). It never emits a status observation and never
 * reports a title or a count, so anything the row publishes around its proof edges
 * can only have come from the owner-private live-name-scope channel — which is what
 * makes this the discriminating control for notice-driven publication.
 */
class ProvingObserver extends SpyBackendObserver {
  #proof: NativeCodexLiveNameProof | undefined;

  /** Accept this run's conversation identity through the owner's own channel. */
  reportIdentity(conversationId: string): boolean {
    return this.context.emitConversationIdentity?.(conversationId) === true;
  }

  /** The owner-private edge: this run's live name scope may have moved. */
  notifyNameScope(): void { this.context.notifyNativeNameScope?.(); }

  prove(): void {
    this.#proof = Object.freeze({ refreshTitle: () => Promise.resolve(undefined) });
  }

  unprove(): void { this.#proof = undefined; }

  readOwnedCodexNameProof(
    source: NativeOwnedCodexBackendObservationSource,
    threadId: string,
    connectionId: string,
    selection: number,
  ): NativeCodexLiveNameProof | undefined {
    if (this.backendSources[0] !== source || threadId !== NAME_A
      || connectionId !== "owned-tui" || selection !== 0) {
      return undefined;
    }
    return this.#proof;
  }
}

/** A fake captured backend child handle. The manager never touches it directly. */
class FakeBackendChild {
  readonly pid = 610_000;
  readonly stdout = { on(): void { /* captured */ }, removeListener(): void { /* captured */ } };
  readonly stderr = { on(): void { /* captured */ }, removeListener(): void { /* captured */ } };
}

/**
 * A fake owned backend lease with the exact shape the manager validates. Readiness,
 * settlement, and stop are all driven by the test.
 */
class FakeBackendLease implements OwnedCodexBackendLease {
  readonly identity: OwnedCodexBackendLaunchIdentity;
  readonly child = new FakeBackendChild();
  requestStopCount = 0;
  createTuiConnectionCount = 0;
  readBearerCount = 0;
  /** What this lease's readiness carries as the retained facts; a bare lease has none. */
  tuiRootFacts: NativeCodexTuiRootFactsSource | undefined = SYNTHETIC_ROOT_FACTS;
  readonly readiness: Promise<OwnedCodexBackendReady>;
  readonly settlement: Promise<OwnedCodexBackendSettlement>;
  #resolveReady!: (ready: OwnedCodexBackendReady) => void;
  #rejectReady!: (error: Error) => void;
  #resolveSettlement!: (settlement: OwnedCodexBackendSettlement) => void;
  #settled = false;
  #ready = false;
  /** This child's own `exit` event: readers may still be open, so settlement stays pending. */
  exitWitnessed = false;
  /** Sticky owned force-escalation report, as the real launcher sets it before SIGKILL. */
  forceEscalationAttempted = false;
  /** Model a lease whose status read fails. */
  statusThrows = false;
  /**
   * What every `status()` read observed, in order. A test uses this to PROVE where a
   * race landed: which check saw a live lease and which one saw the stop or the exit.
   */
  readonly statusSnapshots: { stopRequested: boolean; exitObserved: boolean; settled: boolean }[] = [];

  constructor(identity: OwnedCodexBackendLaunchIdentity) {
    this.identity = identity;
    this.readiness = new Promise<OwnedCodexBackendReady>((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    // A lease's readiness rejection is expected to be handled by its owner.
    void this.readiness.catch(() => undefined);
    this.settlement = new Promise<OwnedCodexBackendSettlement>((resolve) => {
      this.#resolveSettlement = resolve;
    });
  }

  status(): OwnedCodexBackendStatus {
    const snapshot = {
      stopRequested: this.requestStopCount > 0,
      exitObserved: this.exitWitnessed,
      settled: this.#settled,
    };
    this.statusSnapshots.push(snapshot);
    if (this.statusThrows) throw new Error("synthetic status read failure");
    return {
      identity: this.identity,
      phase: this.#settled ? "settled" : this.exitWitnessed ? "exited" : this.requestStopCount > 0 ? "stopping" : this.#ready ? "ready" : "starting",
      ready: this.#ready,
      readinessFailure: undefined,
      stopRequested: snapshot.stopRequested,
      childWitnessed: true,
      spawnObserved: true,
      spawnFailureObserved: false,
      exitObserved: snapshot.exitObserved,
      stdoutEnded: false,
      stderrEnded: false,
      settled: this.#settled,
      terminationAttempted: this.requestStopCount > 0,
      terminationFailed: false,
      forceEscalationAttempted: this.forceEscalationAttempted,
      childErrorObserved: false,
      readerErrorObserved: false,
    };
  }

  requestStop(): void { this.requestStopCount += 1; }

  /** Witness this child's own exit. It is NOT settlement: the readers may still be open. */
  markExited(): void { this.exitWitnessed = true; }

  /** Fulfill readiness exactly as the real lease would: fresh connection material. */
  fulfillReady(endpoint = SYNTHETIC_ENDPOINT, receipt?: { value: unknown; enumerable?: boolean }): void {
    this.#ready = true;
    const connection: OwnedCodexTuiConnection = {
      endpoint,
      args: ["--remote", endpoint, "--remote-auth-token-env", SYNTHETIC_AUTH_ENV],
      env: { PATH: "/synthetic/bin", [SYNTHETIC_AUTH_ENV]: SYNTHETIC_BEARER },
    };
    const ready: OwnedCodexBackendReady = {
      endpoint,
      readObserverBearer: () => {
        this.readBearerCount += 1;
        return SYNTHETIC_BEARER;
      },
      createTuiConnection: () => {
        this.createTuiConnectionCount += 1;
        return connection;
      },
      // A composite lease carries the retained facts; a bare backend lease does
      // not, and the manager must not invent one.
      ...(this.tuiRootFacts === undefined ? {} : { tuiRootFacts: this.tuiRootFacts }),
    };
    if (receipt !== undefined) Object.defineProperty(ready, "namedStartupConversationId", receipt);
    this.#resolveReady(Object.freeze(ready));
  }

  rejectReady(): void { this.#rejectReady(new Error("synthetic readiness failure")); }

  /** Positive settlement only: the test decides when the proof exists. */
  settle(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#resolveSettlement({
      status: "settled",
      child: "exited",
      code: 0,
      signal: null,
      stdout: "ended",
      stderr: "ended",
    });
  }
}

type RenderedChild = {
  file: string;
  args: string[];
  commandLine?: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
};

/** A test rendering plan: both renderers are recorded and fully controllable. */
class SpyPlan implements NativeCodexOwnedLaunchPlan {
  readonly backendEnv: NodeJS.ProcessEnv = { PATH: "/synthetic/bin", CODEX_HOME: "/synthetic/home/.codex" };
  readonly backendRenders: { controlArgs: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  readonly tuiRenders: NativeCodexOwnedTuiConnection[] = [];
  /** The workspace both renderers report as the child cwd. */
  tuiCwd = "/synthetic/workspace";
  /** When set, `renderTui` returns this batch shape instead of the direct one. */
  batchTui: { file: string; args: string[]; commandLine: string } | undefined;

  renderBackend(controlArgs: readonly string[], environment: NodeJS.ProcessEnv): RenderedChild {
    this.backendRenders.push({ controlArgs, env: environment });
    return {
      file: "/synthetic/bin/codex",
      args: ["app-server", ...controlArgs],
      env: { ...environment },
      cwd: this.tuiCwd,
    };
  }

  renderTui(connection: NativeCodexOwnedTuiConnection): RenderedChild {
    this.tuiRenders.push(connection);
    if (this.batchTui !== undefined) {
      return {
        file: this.batchTui.file,
        args: this.batchTui.args,
        commandLine: this.batchTui.commandLine,
        env: { ...connection.env } as NodeJS.ProcessEnv,
        cwd: this.tuiCwd,
      };
    }
    return {
      file: "/synthetic/bin/codex",
      args: ["--interactive", ...connection.args],
      env: { ...connection.env } as NodeJS.ProcessEnv,
      cwd: this.tuiCwd,
    };
  }
}

/* -------------------------------------------------------------------------- *
 * The harness                                                                 *
 * -------------------------------------------------------------------------- */

interface Harness {
  root: string;
  workspace: string;
  manager: InstanceManager;
  piRegistrar: RecordingPiRegistrar;
  nativeRegistrar: SpyNativeRegistrar;
  observers: SpyObserver[];
  spawned: SpyPty[];
  plans: SpyPlan[];
  leases: FakeBackendLease[];
  factoryRequests: RelayedOwnedCodexBackendLaunchRequest[];
  abortSignals: AbortSignal[];
  providerCalls: NativeCliLaunchRequest[];
  /** Settle every backend this harness produced, the way a real child eventually exits. */
  settleAll(): void;
}

interface HarnessOptions {
  /** `absent` builds a manager with no owned-backend factory at all. */
  factory?: "present" | "absent";
  /** Replace the factory itself, for a case whose answer is deliberately wrong. */
  factoryImpl?: OwnedCodexBackendFactory;
  /** `absent` builds a manager with no status observer pair at all. */
  pair?: "present" | "absent";
  /** The provider to install; defaults to a Codex provider that attaches a plan. */
  provider?: NativeCliLaunch;
  /** Make the observer factory answer asynchronously. */
  asyncObserver?: boolean;
  /** Build observers without the optional owned-backend seam. */
  observerWithoutSeam?: boolean;
  /** Arm the seam's throw from construction, so the ordering is not a race. */
  observerThrows?: boolean;
  /**
   * Hold the observer factory's answer until the test releases it, so "late" means a
   * genuinely deferred arrival rather than a same-tick `Promise.resolve`.
   */
  observerGate?: Promise<void>;
  statusObserverFactory?: NativeStatusObserverFactory;
  /**
   * Observe the manager's OWN ordinary row notice. It receives the manager and the
   * notified row id, so a case can read what that row publishes INSIDE the notice
   * instead of polling `list()` afterwards.
   */
  onRowNotice?: (manager: InstanceManager, instanceId: string) => void;
}

function makeHarness(label: string, options: HarnessOptions = {}): Harness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `prg-owned-codex-manager-${label}-`)));
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic gate-extension fixture; never imported or executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// Synthetic reporter fixture; never imported or executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// Synthetic inert preload fixture; not the production preload.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n\"use strict\";\n// Synthetic inert Node CLI fixture for descriptor-only manager tests.\n", "utf8");
  chmodSync(piExecutable, 0o755);
  const home = join(root, "home");
  const agentDir = join(root, "native-agent");
  const workspace = join(root, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const piRegistrar = new RecordingPiRegistrar();
  const nativeRegistrar = new SpyNativeRegistrar();
  const observers: SpyObserver[] = [];
  const spawned: SpyPty[] = [];
  const plans: SpyPlan[] = [];
  const leases: FakeBackendLease[] = [];
  const factoryRequests: RelayedOwnedCodexBackendLaunchRequest[] = [];
  const abortSignals: AbortSignal[] = [];
  const providerCalls: NativeCliLaunchRequest[] = [];

  const newPlan = (cwd: string): SpyPlan => {
    const plan = new SpyPlan();
    plan.tuiCwd = cwd;
    plans.push(plan);
    return plan;
  };

  const defaultProvider: NativeCliLaunch = (backend, request) => {
    const descriptor: NativeCliLaunchDescriptor = {
      file: "/synthetic/bin/codex",
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: home },
      cwd: request.workspace,
      ...(backend === "codex" ? { ownedCodex: newPlan(request.workspace) as unknown as NativeCodexOwnedLaunchPlan } : {}),
    };
    return descriptor;
  };

  const provider: NativeCliLaunch = options.provider ?? defaultProvider;

  let noticeManager: InstanceManager | undefined;

  const factory: OwnedCodexBackendFactory = options.factoryImpl ?? ((request) => {
    factoryRequests.push(request);
    request.signal.addEventListener("abort", () => abortSignals.push(request.signal));
    const lease = new FakeBackendLease(request.identity);
    leases.push(lease);
    return lease;
  });

  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: piRegistrar,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: (backend, request) => {
      providerCalls.push(request);
      return provider(backend, request);
    },
    ...(options.pair === "absent"
      ? {}
      : {
        nativeHookRegistrar: nativeRegistrar,
        nativeStatusObserverFactory: options.statusObserverFactory ?? ((context) => {
          // Recorded when the manager actually RECEIVES an answer, so a gated factory
          // really does model an observer that has not arrived yet.
          const build = (): SpyObserver => {
            const built = options.observerWithoutSeam === true
              ? new SpyObserver(context)
              : new SpyBackendObserver(context);
            if (options.observerThrows === true) built.throwOnBackend = true;
            observers.push(built);
            return built;
          };
          if (options.observerGate !== undefined) return options.observerGate.then(() => build());
          const observer = build();
          if (options.asyncObserver === true) return Promise.resolve(observer);
          return observer;
        }),
      }),
    ...(options.factory === "absent" ? {} : { ownedCodexBackendFactory: factory }),
    ...(options.onRowNotice === undefined
      ? {}
      : {
        onChange: (instanceId: string) => {
          const current = noticeManager;
          if (current !== undefined) options.onRowNotice?.(current, instanceId);
        },
      }),
    ptyFactory: (descriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
  });
  noticeManager = manager;

  return {
    root,
    workspace,
    manager,
    piRegistrar,
    nativeRegistrar,
    observers,
    spawned,
    plans,
    leases,
    factoryRequests,
    abortSignals,
    providerCalls,
    settleAll: () => {
      for (const lease of leases) lease.settle();
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 4000;
  for (;;) {
    if (condition()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await sleep(5);
  }
}

function viewOf(manager: InstanceManager, id: string): NativeInstanceView {
  const view = manager.list().find((row) => row.id === id);
  assert.ok(view, "the row must exist");
  return view;
}

function lastPty(harness: Harness): SpyPty {
  const pty = harness.spawned.at(-1);
  assert.ok(pty, "a launched row owns its PTY");
  return pty;
}

function lastLease(harness: Harness): FakeBackendLease {
  const lease = harness.leases.at(-1);
  assert.ok(lease, "an owned launch owns its backend lease");
  return lease;
}

function lastObserver(harness: Harness): SpyObserver {
  const observer = harness.observers.at(-1);
  assert.ok(observer, "an armed row owns its observer");
  return observer;
}

function createCodex(harness: Harness): Promise<string> {
  return harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
}

/**
 * Start an owned launch, let the backend be created and retained, then fulfill its
 * readiness — the ordinary shape of a successful owned launch. Cases that need to
 * observe the pending window use {@linkcode createCodex} directly.
 */
async function launchCodex(harness: Harness): Promise<string> {
  const created = createCodex(harness);
  await until(() => harness.factoryRequests.length === 1, "the backend is created and retained");
  lastLease(harness).fulfillReady();
  return created;
}

/** Launch a further owned row in the same harness, once the previous ones exist. */
async function launchCodex2(harness: Harness): Promise<string> {
  const before = harness.factoryRequests.length;
  const created = createCodex(harness);
  await until(() => harness.factoryRequests.length === before + 1, "the next backend is created and retained");
  lastLease(harness).fulfillReady();
  return created;
}

/* -------------------------------------------------------------------------- *
 * Owner-local native Codex name edit (#903)                                    *
 * -------------------------------------------------------------------------- */

const NAME_A = "019a0000-0000-7000-8000-00000000c903";
const NAME_B = "019a0000-0000-7000-8000-00000000c904";
const NAME_BEFORE = "Provider A";
const NAME_AFTER = "Native title — 日本語";

async function nameEditHarness(t: TestContext, options?: {
  readonly initialTitle?: string | null;
  readonly rootStatus?: FakeThreadStatus;
  readonly onRowNotice?: (manager: InstanceManager, instanceId: string) => void;
  readonly namedStartup?: { title: string; prompt: string };
}) {
  const namedStartup = options?.namedStartup;
  const h = makeHarness("name-edit", {
    statusObserverFactory: createNativeStatusObserverFactory({ ownedCodexBackend: true }),
    ...(options?.onRowNotice === undefined ? {} : { onRowNotice: options.onRowNotice }),
    ...(namedStartup === undefined ? {} : {
      provider: (backend, request) => createNativeCliLauncher(normalizeConfig({ enabled: true }), {
        platform: "darwin", ownedCodexBackend: true,
      })(backend, { ...request, env: { ...request.env, PATH: join(request.workspace, "..", "bin") } }),
    }),
  });
  if (namedStartup !== undefined) {
    const executable = join(h.root, "bin", "codex");
    writeFileSync(executable, "#!/bin/sh\n# Synthetic inert executable; never invoked.\n");
    chmodSync(executable, 0o755);
  }
  const rootStatus = options?.rootStatus ?? idleStatus;
  const row = (id: string, name: string | null): FakeThread => ({ id, name, parentThreadId: null, status: rootStatus, cwd: h.workspace });
  /** `null` is the provider positively reporting NO title for this root. */
  const titleA = options?.initialTitle === undefined ? NAME_BEFORE : options.initialTitle;
  const server = new FakeCodexAppServer({
    requireAuthorization: SYNTHETIC_BEARER,
    threads: [row(NAME_A, titleA), row(NAME_B, "Provider B")],
  });
  let snapshot: NativeCodexTuiRootFactsSnapshot = { phase: "empty" };
  let watcher: ((snapshot: NativeCodexTuiRootFactsSnapshot) => void) | undefined;
  const facts: NativeCodexTuiRootFactsSource = {
    current: () => snapshot,
    watch(listener) {
      assert.equal(watcher, undefined, "rename does not add a facts subscription");
      watcher = listener;
      listener(snapshot);
      return () => { watcher = undefined; };
    },
  };
  t.after(async () => {
    try {
      h.settleAll();
      await disposeInstanceManager(h.manager);
      await until(() => server.connectionCount === 0, "both observer and write sockets close");
      assert.equal(watcher, undefined);
    } finally {
      await server.stop();
      rmSync(h.root, { recursive: true, force: true });
      assert.equal(existsSync(h.root), false);
    }
  });
  const port = await server.listenLoopback();
  const created = namedStartup === undefined ? createCodex(h) : h.manager.create({
    workspace: h.workspace, backend: "codex", initialRequest: namedStartup,
  });
  await until(() => h.leases.length === 1, "backend retained");
  if (namedStartup !== undefined) {
    const starting = h.manager.list()[0]!;
    assert.equal(starting.label, "Codex", "no label from the named request");
    assert.equal(h.spawned.length, 0, "no TUI while title preparation is pending");
    assert.deepEqual(h.manager.readNativeConversationIdentity(starting.id), { targetId: "codex" });
  }
  const lease = lastLease(h);
  lease.tuiRootFacts = facts;
  lease.fulfillReady(`ws://127.0.0.1:${port}`, namedStartup === undefined ? undefined : { value: NAME_A });
  const id = await created;
  const publish = (next: NativeCodexTuiRootFactsSnapshot) => {
    snapshot = next;
    watcher?.(next);
  };
  const select = (threadId: string, selection: number) => publish({
    phase: "candidate", candidateThreadId: threadId, connectionId: "owned-tui", selection, asyncInput: "none",
  });
  const label = () => viewOf(h.manager, id).label;
  const open = () => h.manager.openOwnedCodexNameEdit(id);
  const edit = () => { const admission = open(); assert.ok(admission); return admission; };
  const submit = (admission: NativeCodexNameEdit, name = NAME_AFTER) => h.manager.submitOwnedCodexNameEdit(admission, name);
  const writes = () => server.requests.filter(({ method }) => method === "thread/name/set").map(({ params }) => params);
  const reads = () => server.requests.filter(({ method }) => method === "thread/read").length;
  const title = (threadId: string, name: string) => {
    server.setThread(row(threadId, name));
    server.broadcast("thread/name/updated", { threadId, threadName: "notification text is not evidence" });
  };
  const proveA = async () => {
    assert.equal(open(), undefined, "no edit with an owned lease alone");
    select(NAME_A, 0);
    assert.equal(open(), undefined, "the candidate alone has no workspace read yet");
    if (titleA === null) {
      // The workspace-proved root read is the proof; a provider title is not part of it.
      await until(() => viewOf(h.manager, id).nativeNameSelection !== undefined, "A's workspace-proved read");
      return;
    }
    await until(() => label() === titleA, "A's ordinary provider title");
  };
  return { h, id, port, server, lease, row, publish, select, label, open, edit, submit, writes, reads, title, proveA };
}

test("named Codex startup renders one instruction after readiness, but only the exact provider root read can name the row", async (t) => {
  const requested = "  Requested title — 日本語  ";
  const title = requested.padEnd(requested.length + MAX_SESSION_SPAWN_TITLE_BYTES - Buffer.byteLength(requested), "n");
  assert.equal(Buffer.byteLength(title), 1024);
  // Distinct from the request and longer than the sidebar's published bound.
  const observed = `Native backend title ${"😀".repeat(180)}${"o".repeat(90)}`;
  const projection = `${Array.from(observed).slice(0, MAX_NATIVE_SESSION_NAME_LENGTH - 1).join("")}…`;
  assert.ok(isValidNativeDisplayName(projection) && projection !== observed);
  const prompt = "unchanged prompt\r\n日本語 and a final line";
  const f = await nameEditHarness(t, { initialTitle: observed, namedStartup: { title, prompt } });
  const [request] = f.h.providerCalls;
  const [backendRequest] = f.h.factoryRequests;
  assert.equal(request?.initialPrompt?.title, title);
  assert.equal(backendRequest?.namedStartupTitle, title, "all 1024 bytes reach the private naming channel unchanged");
  assert.equal(backendRequest?.resumeConversationId, undefined, "named startup is not a saved restore");
  assert.equal(request?.resumeConversationId, undefined);
  const instruction = request?.initialPrompt?.instruction ?? "";
  const path = stagedPromptPath(instruction);
  assert.equal(decodeNativeInitialPromptFile(readFileSync(path, "utf8")), prompt);
  assert.equal(f.h.spawned.length, 1);
  const descriptor = lastPty(f.h).spawnDescriptor;
  assert.deepEqual(descriptor.args, ["resume", "--remote", `ws://127.0.0.1:${f.port}`,
    "--remote-auth-token-env", SYNTHETIC_AUTH_ENV, NAME_A, "--", instruction]);
  assert.ok(!JSON.stringify(descriptor).includes(title) && !JSON.stringify(descriptor).includes(prompt));
  assert.equal(f.label(), "Codex", "no label from mere readiness or TUI spawn");
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex" });
  assert.equal(f.open(), undefined, "the receipt is not live peer selection proof");

  f.select(NAME_A, 0);
  assert.equal(f.label(), "Codex", "the exact candidate alone does not publish identity or title");
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex" });
  await until(() => f.label() === projection, "A's positive workspace-proved provider read");
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex", conversationId: NAME_A });
  assert.ok(!JSON.stringify(f.h.manager.list()).includes(observed), "only the display projection is public");
  const selectionA = viewOf(f.h.manager, f.id).nativeNameSelection;
  assert.ok(selectionA);

  f.select(NAME_B, 1);
  assert.equal(f.label(), "Codex", "switching withdraws A before B can be read");
  await until(() => f.label() === "Provider B", "B's independently read title");
  f.server.setThread(f.row(NAME_A, null));
  f.select(NAME_A, 2);
  assert.equal(f.label(), "Codex", "returning to A never resurrects its old title");
  await until(() => f.open() !== undefined, "the returning A has a new read proof even without a title");
  assert.equal(f.label(), "Codex");
  assert.notEqual(viewOf(f.h.manager, f.id).nativeNameSelection, selectionA);
  f.title(NAME_A, "A's newly observed title");
  await until(() => f.label() === "A's newly observed title", "fresh title for returning A");
  assert.equal(f.h.spawned.length, 1, "selection changes never replay the startup instruction");
  assert.deepEqual(lastPty(f.h).writes, [], "the manager never separately injects the prompt into the TUI");

  lastPty(f.h).emitExit(0);
  assert.ok(existsSync(path), "TUI exit does not release the prompt while its backend is unsettled");
  f.lease.settle();
  await until(() => !existsSync(path), "actual backend settlement releases the prompt");
});

test("named Codex startup displays the proved title when Codex preserves edge U+FEFF", async (t) => {
  const providerTitle = "\uFEFF exact \uFEFF";
  const title = ` ${providerTitle}\u2003`;
  const f = await nameEditHarness(t, { initialTitle: providerTitle, namedStartup: { title, prompt: "staged" } });
  assert.equal(f.h.factoryRequests[0]?.namedStartupTitle, title);
  assert.equal(f.label(), "Codex");
  f.select(NAME_A, 0);
  await until(() => f.label() === "exact", "the exact-root name projects to a canonical label");
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex", conversationId: NAME_A });
});

test("named Codex startup refuses to observe a different valid initial conversation", async (t) => {
  const f = await nameEditHarness(t, { namedStartup: { title: "Requested", prompt: "staged" } });
  f.select(NAME_B, 0);
  f.select(NAME_A, 1);
  assert.equal(f.lease.readBearerCount, 0, "a contradictory initial selection dials no observer");
  assert.equal(f.label(), "Codex");
  assert.equal(f.open(), undefined);
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex" });
});

test("a named Codex successor can be the first workspace-proved root when the initial read is outstanding", async (t) => {
  const identities: (string | undefined)[] = [];
  const f = await nameEditHarness(t, {
    namedStartup: { title: "Requested", prompt: "staged" },
    onRowNotice: (manager, id) => identities.push(manager.readNativeConversationIdentity(id)?.conversationId),
  });
  const lateA: ((result: unknown) => void)[] = [];
  f.server.onRequest = (method, params, reply) => {
    if (method === "thread/read" && params.threadId === NAME_A) {
      lateA.push(reply);
      return "ignore";
    }
    return undefined;
  };
  f.select(NAME_A, 0);
  await until(() => lateA.length > 0, "A's own root read is still outstanding");
  assert.equal(f.label(), "Codex");
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex" });
  assert.equal(f.open(), undefined);

  f.select(NAME_B, 1);
  for (const reply of lateA) reply({ thread: f.row(NAME_A, "Late A") });
  await until(() => f.label() === "Provider B" && f.open() !== undefined, "B's title and name proof without any accepted A read");
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex", conversationId: NAME_B });
  assert.ok(!identities.includes(NAME_A), "the retired A read never reached the owner, even transiently");
});

test("owned name edit: a pre-ACK notification changes only the observed title; ACK needs a fresh read even for the same name", async (t) => {
  const f = await nameEditHarness(t);
  await f.proveA();
  const admission = f.edit();
  assert.deepEqual(Reflect.ownKeys(admission), []);
  assert.equal(await f.submit({} as NativeCodexNameEdit), "refused");
  assert.equal(await f.submit(f.edit(), "not\na name"), "refused");
  let ack: ((result: unknown) => void) | undefined;
  f.server.onRequest = (method, _, reply) => {
    if (method === "thread/name/set") { ack = reply; return "ignore"; }
    return undefined;
  };
  let finished = false;
  const result = f.submit(admission).then((value) => { finished = true; return value; });
  await until(() => ack !== undefined, "the write is on its own socket");
  assert.equal(f.server.connectionCount, 2);
  assert.equal(f.label(), NAME_BEFORE, "writing does not assign the requested name");
  assert.equal(await f.submit(f.edit()), "refused", "no overlapping attempts on the same row");
  const serverRequest = f.server.sendServerRequest("item/tool/requestUserInput", { threadId: NAME_A });
  f.title(NAME_A, NAME_AFTER);
  await until(() => f.label() === NAME_AFTER, "ordinary read after the pre-ACK notification");
  assert.equal(finished, false, "ordinary title alone does not complete a submitted write");
  const beforeAck = f.reads();
  ack!({});
  assert.equal(await result, "renamed");
  assert.ok(f.reads() > beforeAck, "a new read started after the ACK");
  await until(() => f.server.connectionCount === 1, "the writer closed without closing the observer");
  assert.equal(await f.submit(admission), "refused", "admissions are single-use");

  // No change notification and no deduped title publication are required to confirm a same-name edit.
  f.server.onRequest = (method) => method === "thread/name/set" ? { raw: {} } : undefined;
  assert.equal(await f.submit(f.edit()), "renamed");
  assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }, { threadId: NAME_A, name: NAME_AFTER }]);
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), { targetId: "codex", conversationId: NAME_A });
  assert.equal(JSON.stringify(f.h.manager.list()).includes(NAME_A), false, "the row view carries no provider id");
  assert.equal(f.server.rawInboundFrames.some((frame) => JSON.parse(frame).id === serverRequest), false);
  assert.ok(f.server.requests.every(({ method }) => [
    "initialize", "thread/read", "thread/list", "thread/loaded/list", "thread/backgroundTerminals/list", "thread/name/set",
  ].includes(method)), "there is no observer resume, subscription, reply or control path");
});

test("owned name edit: A→B→A and a renewed proof under the same selection never revive an old editor", async (t) => {
  const f = await nameEditHarness(t);
  await f.proveA();
  const forFirstA = f.edit();
  f.select(NAME_B, 1);
  assert.equal(f.open(), undefined, "newly selected B is not proved");
  await until(() => f.label() === "Provider B", "B is proved separately");
  assert.equal(await f.submit(forFirstA), "refused", "A cannot rename B");
  const forB = f.edit();
  f.select(NAME_A, 2);
  await until(() => f.label() === NAME_BEFORE, "A is proved under its new selection");
  assert.equal(await f.submit(forB), "refused");

  // Switch away and back while the dedicated socket waits for initialize. The old
  // handshake was on A, but even a new positive A proof must not let it write.
  let initialize: ((result: unknown) => void) | undefined;
  f.server.onRequest = (method, _, reply) => {
    if (method === "initialize" && initialize === undefined) { initialize = reply; return "ignore"; }
    return undefined;
  };
  const beforeSwitch = f.edit();
  const writer = f.submit(beforeSwitch);
  await until(() => initialize !== undefined, "rename initialize held");
  f.select(NAME_B, 3);
  f.select(NAME_A, 4);
  await until(() => f.label() === NAME_BEFORE, "A returns before send");
  initialize!({});
  assert.equal(await writer, "refused");

  const beforeProofLoss = f.edit();
  f.server.setThread({ ...f.row(NAME_A, NAME_BEFORE), cwd: `${f.h.workspace}-other` });
  f.server.broadcast("thread/name/updated", { threadId: NAME_A });
  await until(() => f.label() !== NAME_BEFORE, "workspace contradiction withdraws proof");
  assert.equal(f.open(), undefined);
  f.title(NAME_A, NAME_BEFORE);
  await until(() => f.label() === NAME_BEFORE, "root read re-proves A");
  assert.equal(await f.submit(beforeProofLoss), "refused", "not the same observer proof epoch");
  assert.deepEqual(f.writes(), []);
});

test("owned name edit: an ACK plus a nonmatching read or a later unrelated update does not rename the row", async (t) => {
  const f = await nameEditHarness(t);
  await f.proveA();
  f.server.onRequest = (method) => method === "thread/name/set" ? { raw: {} } : undefined;
  const before = f.reads();
  assert.equal(await f.submit(f.edit()), "unconfirmed");
  assert.ok(f.reads() > before);
  // Following the unrelated signal with a root refresh makes this assertion
  // observe normal processing, rather than racing the server write above.
  f.title(NAME_B, NAME_AFTER);
  const beforeSignal = f.reads();
  f.server.broadcast("thread/name/updated", { threadId: NAME_A, threadName: NAME_AFTER });
  await until(() => f.reads() > beforeSignal, "observer processed hints and reread A");
  assert.equal(f.label(), NAME_BEFORE);
  assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }]);
});

test("owned name edit: an unusable exact-root title withdraws the label without changing selection or confirming the write", async (t) => {
  const f = await nameEditHarness(t);
  await f.proveA();
  const view = () => viewOf(f.h.manager, f.id);
  const selection = view().nativeNameSelection;
  assert.ok(selection);
  const identity = { targetId: "codex", conversationId: NAME_A };
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), identity);

  const overLimit = "😀".repeat(257);
  assert.equal(Buffer.byteLength(overLimit), MAX_SESSION_SPAWN_TITLE_BYTES + 4);
  f.server.onRequest = (method) => {
    if (method !== "thread/name/set") return undefined;
    f.server.setThread(f.row(NAME_A, overLimit));
    return { raw: {} };
  };
  const before = f.reads();
  assert.equal(await f.submit(f.edit()), "unconfirmed");
  assert.ok(f.reads() > before, "the ACK triggered an ordinary exact-root read");
  assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }]);
  assert.equal(f.label(), "Codex", "an unusable replacement leaves neither the old label nor a clipped title");
  assert.equal(view().nativeNameSelection, selection);
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), identity);

  f.title(NAME_A, "Fresh provider title");
  await until(() => f.label() === "Fresh provider title", "the next valid title on the same selection");
  assert.equal(view().nativeNameSelection, selection);
  assert.deepEqual(f.h.manager.readNativeConversationIdentity(f.id), identity);
});

test("owned name edit: a matching successor title or stop while awaiting read-back cannot complete A's write", async (t) => {
  for (const cause of ["successor", "stop", "withdrawal"] as const) {
    await t.test(cause, async (subtest) => {
      const f = await nameEditHarness(subtest);
      await f.proveA();
      let readHeld = false;
      f.server.onRequest = (method, params) => {
        if (method === "thread/name/set") return { raw: {} };
        if (method === "thread/read" && params.threadId === NAME_A) { readHeld = true; return "ignore"; }
        return undefined;
      };
      const spare = f.edit();
      const result = f.submit(f.edit());
      await until(() => readHeld, "post-ACK root read is outstanding");
      assert.equal(f.label(), NAME_BEFORE);
      if (cause === "stop") {
        const stopping = f.h.manager.stop(f.id, { confirmed: true });
        await until(() => f.lease.requestStopCount > 0, "the stopped run retires its own backend");
        f.lease.settle();
        await stopping;
        assert.equal(f.open(), undefined);
        assert.equal(f.label(), NAME_BEFORE);
      } else if (cause === "withdrawal") {
        f.publish({ phase: "withdrawn", connectionId: "owned-tui", withdrawal: "generation-closed", closeReason: "client-closed" });
        assert.equal(f.open(), undefined, "even a held restart identity is not live proof");
      } else {
        f.title(NAME_B, NAME_AFTER);
        f.select(NAME_B, 1);
        await until(() => f.label() === NAME_AFTER, "B may independently read that same provider title");
      }
      assert.equal(await result, "unconfirmed");
      assert.equal(await f.submit(spare), "refused");
      assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }]);
    });
  }
});

test("owned name edit: an acknowledged write without a timely read-back times out without retry or a label change", { timeout: 9_000 }, async (t) => {
  const f = await nameEditHarness(t);
  await f.proveA();
  let readHeld = false;
  f.server.onRequest = (method) => {
    if (method === "thread/name/set") return { raw: {} };
    if (method === "thread/read") { readHeld = true; return "ignore"; }
    return undefined;
  };
  const result = f.submit(f.edit());
  await until(() => readHeld, "an acknowledged write started a read that never answers");
  assert.equal(await result, "unconfirmed");
  f.title(NAME_B, NAME_AFTER);
  assert.equal(f.label(), NAME_BEFORE);
  assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }]);
  assert.equal(f.server.upgradeCount, 2);
});

/* -------------------------------------------------------------------------- *
 * Owner-scoped selection proof for peer Codex edits (#903)                    *
 *                                                                            *
 * `nativeNameSelection` is the owner's own opaque mint for the exact live     *
 * Codex selection its read proof established. These cases pin that it is      *
 * stable for one live scope, retired by every scope move, never a provider    *
 * identity, refused when stale, and absent wherever nothing is proved. They   *
 * use the same synthetic app server, fake lease, and fake PTY as the #903     *
 * name-edit cases above: no real provider, account, or TUI is involved.       *
 * -------------------------------------------------------------------------- */

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Make this fake app server ACTUALLY apply an accepted `thread/name/set`, so a
 * following ordinary read can corroborate the write the way a real provider's
 * would. The fake's default answer does not change its own thread store.
 */
function applyProviderRenames(f: Awaited<ReturnType<typeof nameEditHarness>>, threadId = NAME_A): void {
  f.server.onRequest = (method, params) => {
    if (method !== "thread/name/set") return undefined;
    f.server.setThread(f.row(threadId, String(params.name ?? "")));
    return { raw: {} };
  };
}

/** Everything one row publishes about itself EXCEPT its ephemeral selection token. */
function publishedRow(manager: InstanceManager, id: string) {
  const view = viewOf(manager, id);
  return {
    label: view.label,
    lifecycle: view.lifecycle,
    busy: view.busy,
    pendingInput: view.pendingInput,
    backgroundTasks: view.backgroundTasks,
    backgroundShells: view.backgroundShells,
    activeTasks: view.activeTasks,
    activeShells: view.activeShells,
    activity: [...view.activity],
    nativeSession: view.nativeSession,
  };
}

test("peer selection proof: a proof edge alone, with no status or title published, gives the row its ordinary notice", async (t) => {
  const seen: Array<string | undefined> = [];
  let observer: ProvingObserver | undefined;
  const h = makeHarness("selection-notice", {
    statusObserverFactory: (context) => {
      const built = new ProvingObserver(context);
      observer = built;
      return built;
    },
    onRowNotice: (manager, instanceId) => { seen.push(viewOf(manager, instanceId).nativeNameSelection); },
  });
  t.after(async () => {
    try {
      h.settleAll();
      await disposeInstanceManager(h.manager);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
      assert.equal(existsSync(h.root), false);
    }
  });
  const created = createCodex(h);
  await until(() => h.leases.length === 1, "the backend is retained");
  const lease = lastLease(h);
  lease.tuiRootFacts = Object.freeze({
    current: () => Object.freeze({
      phase: "candidate" as const, candidateThreadId: NAME_A, connectionId: "owned-tui", selection: 0, asyncInput: "none" as const,
    }),
    watch: () => () => undefined,
  });
  lease.fulfillReady();
  const id = await created;
  const reader = observer;
  assert.ok(reader, "the row adopted this run's observer");
  await until(() => viewOf(h.manager, id).lifecycle === "alive", "the row is live");
  const unchanged = publishedRow(h.manager, id);
  assert.equal(seen.every((token) => token === undefined), true, "nothing is published before the proof");

  // GAIN: the source proves the exact scope and reports the edge. It never emitted
  // a status observation, a title, or a count, so this notice can only be the
  // proof's own — the case a deduplicated identical snapshot would otherwise hide.
  assert.equal(reader.reportIdentity(NAME_A), true, "the identity is accepted first");
  reader.prove();
  const beforeGain = seen.length;
  reader.notifyNameScope();
  await until(() => seen.slice(beforeGain).some((token) => token !== undefined), "the gain arrives inside a row notice");
  const gained = seen.slice(beforeGain).find((token) => token !== undefined);
  assert.equal(typeof gained, "string", "the row's own notice carried the new token");
  assert.deepEqual(publishedRow(h.manager, id), unchanged, "the gain published no status, count, activity, or title");
  assert.ok(h.manager.openOwnedCodexNameEdit(id, gained), "the gained token admits this exact selection");

  // WITHDRAWAL: the proof goes away with nothing else published.
  reader.unprove();
  const beforeWithdrawal = seen.length;
  reader.notifyNameScope();
  await until(
    () => seen.slice(beforeWithdrawal).some((token) => token === undefined),
    "the withdrawal arrives inside a row notice",
  );
  assert.equal(h.manager.openOwnedCodexNameEdit(id, gained), undefined, "the retired token admits nothing");

  // RENEWAL: a new proof of the same scope is independently minted, and the old
  // token is not revived.
  reader.prove();
  const beforeRenewal = seen.length;
  reader.notifyNameScope();
  await until(
    () => seen.slice(beforeRenewal).some((token) => token !== undefined && token !== gained),
    "the renewal arrives inside a row notice carrying a NEW token",
  );
  const renewed = seen.slice(beforeRenewal).filter((token) => token !== undefined).at(-1);
  assert.ok(renewed !== undefined && renewed !== gained, "a renewed proof is independently minted");
  assert.equal(h.manager.openOwnedCodexNameEdit(id, gained), undefined, "the superseded token is never revived");
  assert.ok(h.manager.openOwnedCodexNameEdit(id, renewed), "the current one admits this exact selection");
  assert.deepEqual(publishedRow(h.manager, id), unchanged, "no status, count, activity, or title was ever published here");
});

test("peer selection proof: one stable ephemeral token for the exact proved Codex selection", async (t) => {
  const f = await nameEditHarness(t);
  const view = () => viewOf(f.h.manager, f.id);
  assert.equal(view().nativeNameSelection, undefined, "an owned lease alone publishes no proof");
  await f.proveA();
  const first = view().nativeNameSelection;
  assert.equal(typeof first, "string", "a proved selection publishes the owner's own token");
  assert.match(first!, UUID_SHAPE);
  assert.notEqual(first, f.id, "the token is not the row id");
  assert.notEqual(first, NAME_A, "the token is never the provider conversation id");
  assert.equal(view().nativeNameSelection, first, "repeated lists of one live scope publish one token");

  // A successful provider rename of THAT SAME selection is not a scope change.
  applyProviderRenames(f);
  assert.equal(await f.submit(f.edit()), "renamed");
  assert.equal(view().nativeNameSelection, first, "the write and its ACK do not move the selection");

  // Neither does an ordinary later title publication on the same scope.
  f.title(NAME_A, "Later provider title — 日本語");
  await until(() => f.label() === "Later provider title — 日本語", "the ordinary title lane updated the row");
  assert.equal(view().nativeNameSelection, first);

  // Nothing provider-side rides along with the published row.
  const published = JSON.stringify(f.h.manager.list());
  assert.equal(published.includes(NAME_A), false, "no provider conversation id is ever published");
  assert.equal(published.includes(NAME_B), false);
});

test("peer selection proof: the first token is published by the read proof with no provider title at all", async (t) => {
  const f = await nameEditHarness(t, { initialTitle: null });
  const view = () => viewOf(f.h.manager, f.id);
  await f.proveA();
  const first = view().nativeNameSelection;
  assert.ok(first !== undefined, "the read proof publishes without waiting for any title");
  assert.ok(f.h.manager.openOwnedCodexNameEdit(f.id, first), "and that first token already admits the exact selection");
  assert.notEqual(f.label(), "First provider title", "the token never invents a name for the row");
  // The provider's first real title is an ordinary update of the SAME scope.
  f.title(NAME_A, "First provider title");
  await until(() => f.label() === "First provider title", "the ordinary title lane published the first title");
  assert.equal(view().nativeNameSelection, first, "a first title is not a new selection");
});

test("peer selection proof: a move, a renewed proof, and a loss each mint a new token and retire the old one", async (t) => {
  const f = await nameEditHarness(t);
  const view = () => viewOf(f.h.manager, f.id);
  const open = (token: string | undefined) => f.h.manager.openOwnedCodexNameEdit(f.id, token);
  await f.proveA();
  const onFirstA = view().nativeNameSelection;
  assert.ok(onFirstA !== undefined);

  // The remote-equivalent admission: the token names the exact proved selection.
  assert.ok(open(onFirstA), "the current token admits this exact selection");
  assert.equal(open(randomUUID()), undefined, "a foreign token never admits this row");
  assert.equal(open(""), undefined, "an empty token is not a wildcard");
  assert.ok(f.open(), "a local open with no token is unchanged");

  // A→B: B is proved on its own, and A's token is refused rather than mapped onto B.
  f.select(NAME_B, 1);
  await until(() => f.label() === "Provider B", "B is proved separately");
  const onB = view().nativeNameSelection;
  assert.ok(onB !== undefined && onB !== onFirstA, "a different selection is a different token");
  assert.equal(open(onFirstA), undefined, "A's token cannot rename B");

  // B→A: the same conversation again is a NEW proof, never the retired token revived.
  f.select(NAME_A, 2);
  await until(() => f.label() === NAME_BEFORE, "A is proved under its new selection");
  const backOnA = view().nativeNameSelection;
  assert.ok(backOnA !== undefined && backOnA !== onFirstA && backOnA !== onB, "a repeat visit mints a new token");
  assert.equal(open(onFirstA), undefined, "the away-and-back row does not accept its old token");

  // The current token admits the current selection, and its write reaches A.
  applyProviderRenames(f);
  const admitted = open(backOnA);
  assert.ok(admitted, "the current token admits the current selection");
  assert.equal(await f.submit(admitted), "renamed");
  assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }], "the write is the proved conversation's");

  // A renewed proof of the same conversation and selection is a new token too.
  f.server.setThread({ ...f.row(NAME_A, NAME_AFTER), cwd: `${f.h.workspace}-other` });
  f.server.broadcast("thread/name/updated", { threadId: NAME_A });
  await until(() => view().nativeNameSelection === undefined, "a workspace contradiction withdraws the proof");
  assert.equal(open(backOnA), undefined, "a row with no current proof admits no token");
  f.title(NAME_A, NAME_AFTER);
  await until(() => view().nativeNameSelection !== undefined, "the re-read root re-proves the scope");
  const renewed = view().nativeNameSelection;
  assert.ok(renewed !== undefined && renewed !== backOnA, "a renewed proof is independently minted");
  assert.equal(open(backOnA), undefined, "the superseded token is not kept in any history");
  assert.ok(open(renewed));

  // A closed connection publishes no proof at all.
  f.publish({ phase: "withdrawn", connectionId: "owned-tui", withdrawal: "generation-closed", closeReason: "client-closed" });
  assert.equal(view().nativeNameSelection, undefined, "a lost connection withdraws the token");
  assert.equal(open(renewed), undefined, "and nothing is admitted with it");
});

test("peer selection proof: no token for a Pi row, a Claude row, an unproved Codex row, or an exited row", async (t) => {
  const h = makeHarness("selection-unsupported", {
    statusObserverFactory: createNativeStatusObserverFactory({ ownedCodexBackend: true }),
  });
  t.after(async () => {
    try {
      h.settleAll();
      await disposeInstanceManager(h.manager);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
      assert.equal(existsSync(h.root), false);
    }
  });
  const piId = await h.manager.create({ workspace: h.workspace } as CreateInstanceOptions);
  assert.equal(viewOf(h.manager, piId).nativeNameSelection, undefined, "a Pi row is not a Codex selection");
  const claudeId = await h.manager.create({ workspace: h.workspace, backend: "claude" } as CreateInstanceOptions);
  assert.equal(viewOf(h.manager, claudeId).nativeNameSelection, undefined, "a Claude row names through its status line");
  const created = createCodex(h);
  await until(() => h.leases.length === 1, "the Codex backend is retained");
  lastLease(h).fulfillReady();
  const codexId = await created;
  await until(() => viewOf(h.manager, codexId).lifecycle === "alive", "the Codex row is live");
  assert.equal(viewOf(h.manager, codexId).nativeNameSelection, undefined, "a live row with no proved selection publishes nothing");
  assert.equal(h.manager.openOwnedCodexNameEdit(codexId, "anything"), undefined);
});

test("peer selection proof: a settled owned backend withdraws the token with the row's own notice", async (t) => {
  const seen: Array<string | undefined> = [];
  const f = await nameEditHarness(t, {
    onRowNotice: (manager, instanceId) => { seen.push(viewOf(manager, instanceId).nativeNameSelection); },
  });
  await f.proveA();
  const token = viewOf(f.h.manager, f.id).nativeNameSelection;
  assert.ok(token !== undefined);
  const afterSettle = seen.length;
  // The owned backend settles while the TUI handle is still live. That lease is no
  // longer a capability a live name scope can be proved on, so the token goes with
  // it — carried by the settlement notice this path already sends, with no stop, no
  // status change, and no extra notice of its own.
  f.lease.settle();
  await until(
    () => seen.slice(afterSettle).some((published) => published === undefined),
    "the settlement notice carries the withdrawn token",
  );
  const view = viewOf(f.h.manager, f.id);
  assert.equal(view.lifecycle, "alive", "settling one child never ends the row");
  assert.equal(view.nativeNameSelection, undefined, "the settled backend's selection is gone");
  assert.equal(f.h.manager.openOwnedCodexNameEdit(f.id, token), undefined, "and its token admits nothing");
});

test("peer selection proof: a stopped row withdraws its token while settlement is still outstanding", async (t) => {
  const seen: Array<string | undefined> = [];
  const f = await nameEditHarness(t, {
    onRowNotice: (manager, instanceId) => { seen.push(viewOf(manager, instanceId).nativeNameSelection); },
  });
  await f.proveA();
  const token = viewOf(f.h.manager, f.id).nativeNameSelection;
  assert.ok(token !== undefined);
  assert.ok(f.h.manager.openOwnedCodexNameEdit(f.id, token));
  const pty = lastPty(f.h);
  // Hold BOTH children unsettled: the TUI ignores the stop signal and the fake lease is
  // never settled until the end. This is the window in which a notice-driven peer would
  // otherwise keep showing a token the owner already refuses.
  pty.exitsOnSignal = "none";
  const afterStop = seen.length;
  const stopping = f.h.manager.stop(f.id, { confirmed: true });
  try {
    // Nothing but the row's own notice is read while this waits: no `list()`, no open.
    await until(
      () => seen.slice(afterStop).some((published) => published === undefined),
      "the stop gives the row its ordinary notice with the token already absent",
    );
    assert.equal(pty.exited, false, "the TUI is still unsettled");
    assert.equal(f.lease.status().settled, false, "the owned backend is still unsettled");
    assert.equal(viewOf(f.h.manager, f.id).hasLiveProcess, true, "the row still owns both children");
    assert.equal(viewOf(f.h.manager, f.id).nativeNameSelection, undefined, "and it already publishes no selection");
  } finally {
    pty.emitExit(0);
    f.lease.settle();
    await stopping;
  }
  assert.equal(viewOf(f.h.manager, f.id).nativeNameSelection, undefined, "an exited row publishes no live selection");
  assert.equal(f.h.manager.openOwnedCodexNameEdit(f.id, token), undefined, "a remembered token is not a restart");
});

test("peer selection proof: the submit guard fails closed at the socket-send edge and before the read-back", async (t) => {
  for (const cause of [
    "before-socket", "during-handshake", "at-write-frame", "before-readback", "guard-throws", "guard-allowed",
  ] as const) {
    await t.test(cause, async (subtest) => {
      const f = await nameEditHarness(subtest);
      await f.proveA();
      const token = viewOf(f.h.manager, f.id).nativeNameSelection;
      assert.ok(token !== undefined);
      let authorized = cause !== "before-socket" && cause !== "guard-throws";
      const guard = (): boolean => {
        if (cause === "guard-throws") throw new Error("synthetic revocation carrying no secret");
        return authorized;
      };
      const submit = () => {
        const admission = f.h.manager.openOwnedCodexNameEdit(f.id, token);
        assert.ok(admission, "the current token admits the current selection");
        return f.h.manager.submitOwnedCodexNameEdit(admission, NAME_AFTER, guard);
      };
      if (cause === "before-socket" || cause === "guard-throws") {
        assert.equal(await submit(), "refused");
        assert.deepEqual(f.writes(), [], "a revoked or unreadable guard sends nothing");
        assert.equal(f.server.upgradeCount, 1, "and it opens no write transport at all");
        return;
      }
      if (cause === "during-handshake") {
        // The transport is open and its handshake is held: the revocation lands
        // between the handshake and the one write frame, so nothing may be sent.
        let initialize: ((result: unknown) => void) | undefined;
        f.server.onRequest = (method, _params, reply) => {
          if (method === "initialize" && initialize === undefined) {
            initialize = reply;
            return "ignore";
          }
          if (method === "thread/name/set") return { raw: {} };
          return undefined;
        };
        const result = submit();
        await until(() => initialize !== undefined, "the write transport's initialize is held");
        authorized = false;
        initialize!({});
        assert.equal(await result, "refused");
        assert.deepEqual(f.writes(), [], "the revocation landed before the frame was handed to the socket");
        assert.equal(f.server.upgradeCount, 2, "the dedicated transport did open, and sent no write");
        return;
      }
      if (cause === "at-write-frame") {
        // The frame already left this socket: revocation now can only be `unconfirmed`.
        f.server.onRequest = (method) => {
          if (method !== "thread/name/set") return undefined;
          authorized = false;
          return { raw: {} };
        };
        assert.equal(await submit(), "unconfirmed");
        assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }], "at most the one exact write");
        assert.equal(f.server.upgradeCount, 2, "the write used its own dedicated transport");
        return;
      }
      if (cause === "before-readback") {
        // The provider already has the requested name, so ONLY the guard can stop this.
        f.title(NAME_A, NAME_AFTER);
        await until(() => f.label() === NAME_AFTER, "the ordinary lane read the matching title");
        f.server.onRequest = (method, params) => {
          if (method === "thread/name/set") return { raw: {} };
          if (method === "thread/read" && params.threadId === NAME_A) {
            authorized = false;
            return undefined;
          }
          return undefined;
        };
        assert.equal(await submit(), "unconfirmed", "a matching read-back is never reported under a revoked guard");
        assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }]);
        return;
      }
      // An authorized guard behaves exactly like the untouched local path.
      applyProviderRenames(f);
      assert.equal(await submit(), "renamed");
      assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }]);
    });
  }
  await t.test("an uncallable guard is refused before anything is sent", async (subtest) => {
    const f = await nameEditHarness(subtest);
    await f.proveA();
    const admission = f.h.manager.openOwnedCodexNameEdit(f.id, viewOf(f.h.manager, f.id).nativeNameSelection);
    assert.ok(admission);
    const notAGuard = "yes" as unknown as () => boolean;
    assert.equal(await f.h.manager.submitOwnedCodexNameEdit(admission, NAME_AFTER, notAGuard), "refused");
    assert.deepEqual(f.writes(), []);
    applyProviderRenames(f);
    assert.equal(await f.submit(f.edit()), "renamed", "the local seam without a guard is unchanged");
  });
});

test("peer selection proof: a guard cannot start a second write for the same row", async (t) => {
  const f = await nameEditHarness(t);
  await f.proveA();
  const token = viewOf(f.h.manager, f.id).nativeNameSelection;
  assert.ok(token !== undefined);
  applyProviderRenames(f);
  const outer = f.h.manager.openOwnedCodexNameEdit(f.id, token);
  const nestedAdmission = f.h.manager.openOwnedCodexNameEdit(f.id, token);
  assert.ok(outer && nestedAdmission);
  let nested: Promise<NativeCodexNameEditResult> | undefined;
  // `stillAuthorized` is host code. A guard that immediately tries to use another
  // valid admission for the SAME row must find that row already reserved, or the
  // two attempts would overlap and whichever settled first would clear the other's
  // reservation.
  const guard = (): boolean => {
    nested ??= f.h.manager.submitOwnedCodexNameEdit(nestedAdmission, "Nested name");
    return true;
  };
  assert.equal(
    await f.h.manager.submitOwnedCodexNameEdit(outer, NAME_AFTER, guard),
    "renamed",
  );
  assert.equal(await nested, "refused", "the nested attempt sent nothing");
  assert.deepEqual(f.writes(), [{ threadId: NAME_A, name: NAME_AFTER }], "the provider saw exactly one write");
});

test("peer selection proof: gain, withdrawal, and renewal each arrive as an ordinary row notice in the production observer", async (t) => {
  const seen: Array<string | undefined> = [];
  // Every count below is a statement about what ONE census published, so each one
  // has to be taken after that census commits. A proof notice lands while the
  // census that proved the scope is still walking, and that same census commits
  // later with its own ordinary row notice: sampled at the first notice, the
  // baseline is overtaken by a notice that belongs to a census already counted,
  // and the next unchanged census is blamed for it. Settle on the production
  // observer's own census completion instead of on a moment. Capturing it changes
  // nothing about how it is built: this is the real factory, the real observer,
  // and the real connection, and `t.mock` restores the prototype itself.
  const realStart = NativeCodexRpcStatusObserver.prototype.start;
  const dialed: NativeCodexRpcStatusObserver[] = [];
  t.mock.method(
    NativeCodexRpcStatusObserver.prototype,
    "start",
    function (this: NativeCodexRpcStatusObserver): Promise<void> {
      dialed.push(this);
      return realStart.call(this);
    },
  );
  const f = await nameEditHarness(t, {
    // `systemError` is a real provider state that is neither Ready nor zero, so this
    // row's foreground status is unknown before, during, and after the proof, and the
    // provider positively reports NO title. Every token below is read INSIDE the
    // manager's own row notice, never polled afterwards. (That the notice itself is
    // owed to the proof edge and not to a status change is what the synthetic
    // observer case above proves; here the row must simply converge in production.)
    rootStatus: { type: "systemError" },
    initialTitle: null,
    onRowNotice: (manager, instanceId) => { seen.push(viewOf(manager, instanceId).nativeNameSelection); },
  });
  // The one RPC observer this row's owned lane dialed for exactly the bound root.
  // Re-read at every settle, so a second observer for the same root is a loud
  // failure here rather than a barrier watching a retired observer.
  const rpcObserver = (): NativeCodexRpcStatusObserver => {
    const bound = dialed.filter((candidate) => candidate.rootThreadId === NAME_A);
    assert.equal(bound.length, 1, "this row keeps exactly one RPC observer for the bound root");
    return bound[0]!;
  };
  /** Reads of exactly this row's bound root — `f.reads()` also counts a prior census's descendant read. */
  const rootReads = (): number => f.server.requests
    .filter(({ method, params }) => method === "thread/read" && params.threadId === NAME_A)
    .length;
  /**
   * One census is over when the production observer itself says it is. It hands
   * its commit publication to the manager synchronously BEFORE clearing that
   * state, so once this is true every notice that census owes the row is already
   * in `seen` — no delay, no debounce, no fixed number of ticks.
   */
  const committed = (what: string): Promise<void> =>
    until(() => rpcObserver().censusInFlight === false, `the census ${what} committed`);
  /** Positive read barrier first: a NEW read of exactly this root, then its commit. */
  const settledCensus = async (readsBefore: number, what: string): Promise<void> => {
    await until(() => rootReads() > readsBefore, `the census ${what} re-read exactly the bound root`);
    await committed(what);
  };
  const published = () => {
    const view = viewOf(f.h.manager, f.id);
    return {
      label: view.label,
      lifecycle: view.lifecycle,
      busy: view.busy,
      pendingInput: view.pendingInput,
      backgroundTasks: view.backgroundTasks,
      backgroundShells: view.backgroundShells,
      activeTasks: view.activeTasks,
      activeShells: view.activeShells,
      activity: [...view.activity],
    };
  };
  assert.equal(seen.every((token) => token === undefined), true, "nothing is published before the proof");
  assert.equal(published().label, "Codex", "this row has no provider title at all");

  // GAIN: the workspace-proved root read lands, and the token arrives INSIDE the
  // row's own notice — this test never reads `list()` outside that callback.
  f.select(NAME_A, 0);
  await until(() => seen.some((token) => token !== undefined), "the gain arrives inside a row notice");
  const gained = seen.find((token) => token !== undefined);
  assert.equal(typeof gained, "string", "the row's notice carried the new token");

  // Drain the census that proved the gain before sampling anything. Its commit is
  // a later ordinary notice for this same row and it is what settles the row's
  // counts, so both the notice baseline below and the view this case ends on are
  // taken from a committed census rather than from one still walking.
  await committed("that proved the gain");
  const unchanged = published();
  assert.equal(unchanged.label, "Codex", "the gain invented no name for the row");
  assert.equal(unchanged.busy, null, "a systemError root is neither Ready nor zero");

  // A census that changes nothing is NOT a proof edge: the proof is already held,
  // so nothing is re-minted and the row is not noticed again.
  const readsBeforeQuiet = rootReads();
  const noticesBeforeQuiet = seen.length;
  f.server.broadcast("thread/name/updated", { threadId: NAME_A });
  await settledCensus(readsBeforeQuiet, "of the redundant census");
  assert.equal(seen.length, noticesBeforeQuiet, "an unchanged census publishes nothing new");
  assert.equal(viewOf(f.h.manager, f.id).nativeNameSelection, gained, "and the token is not churned");

  // WITHDRAWAL: the next census cannot read the root, so the proof goes away.
  let failReads = false;
  f.server.onRequest = (method) => failReads && method === "thread/read" ? "fail" : undefined;
  const beforeWithdrawal = seen.length;
  const readsBeforeWithdrawal = rootReads();
  failReads = true;
  f.server.broadcast("thread/name/updated", { threadId: NAME_A });
  await settledCensus(readsBeforeWithdrawal, "that could not read the root");
  await until(
    () => seen.slice(beforeWithdrawal).some((token) => token === undefined),
    "the withdrawal arrives inside a row notice",
  );
  assert.equal(f.h.manager.openOwnedCodexNameEdit(f.id, gained), undefined, "the retired token admits nothing");

  // RENEWAL: a later census reads the same root, with the same title and counts.
  const beforeRenewal = seen.length;
  const readsBeforeRenewal = rootReads();
  failReads = false;
  f.server.broadcast("thread/name/updated", { threadId: NAME_A });
  await settledCensus(readsBeforeRenewal, "that re-proved the root");
  await until(
    () => seen.length > beforeRenewal && seen.at(-1) !== undefined && seen.at(-1) !== gained,
    "the renewal arrives inside a row notice carrying a NEW token",
  );
  const renewed = seen.at(-1);
  assert.ok(renewed !== undefined && renewed !== gained, "a renewed proof is independently minted");
  assert.deepEqual(published(), unchanged, "the row ends exactly where its first publication left it");
  assert.equal(f.h.manager.openOwnedCodexNameEdit(f.id, gained), undefined, "the superseded token is never revived");
  assert.ok(f.h.manager.openOwnedCodexNameEdit(f.id, renewed), "the current one admits this exact selection");
  assert.deepEqual(f.writes(), [], "none of this wrote to the provider");
});

/* -------------------------------------------------------------------------- *
 * The positive owned launch                                                   *
 * -------------------------------------------------------------------------- */

test("an owned plan creates one backend whose lease is retained before readiness is awaited, and the TUI is rendered from that same lease", async () => {
  const harness = makeHarness("positive");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend factory runs");

    // RETAINED, not merely created: while readiness is still pending and no PTY
    // exists yet, this row already owns an unsettled backend process.
    assert.equal(harness.spawned.length, 0, "no TUI exists before the backend is ready");
    assert.equal(harness.manager.hasLiveProcesses(), true, "the retained backend is owned work");

    // The factory got exactly this run's plan, an identity, and a cancellation signal.
    const request = harness.factoryRequests[0]!;
    assert.equal(request.plan, harness.plans[0], "the factory receives this launch's own plan");
    assert.ok(request.identity.leaseId.length > 0);
    assert.equal(request.identity.generation, 0);
    assert.equal(request.signal.aborted, false);

    lastLease(harness).fulfillReady();
    const id = await created;

    // The genuine TUI comes from the plan rendered with THIS lease's connection.
    assert.equal(harness.plans[0]!.tuiRenders.length, 1, "the TUI is rendered once from the lease");
    assert.equal(lastLease(harness).createTuiConnectionCount, 1, "one fresh set of connection material");
    const pty = lastPty(harness);
    assert.deepEqual(pty.spawnDescriptor.args, [
      "--interactive",
      "--remote", SYNTHETIC_ENDPOINT,
      "--remote-auth-token-env", SYNTHETIC_AUTH_ENV,
    ], "the rendered argv carries the lease's connection arguments in option position");
    assert.equal(pty.spawnDescriptor.env[SYNTHETIC_AUTH_ENV], SYNTHETIC_BEARER, "the bearer reaches only this child");
    assert.equal(pty.spawnDescriptor.cwd, realpathSync(harness.workspace));
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive");

    // The manager never renders the backend itself: the factory owns that call.
    assert.equal(harness.plans[0]!.backendRenders.length, 0);

    // Nothing private is published: no bearer, endpoint, or auth variable name.
    const publicSnapshot = JSON.stringify(harness.manager.list());
    assert.equal(publicSnapshot.includes(SYNTHETIC_BEARER), false);
    assert.equal(publicSnapshot.includes(SYNTHETIC_ENDPOINT), false);
    assert.equal(publicSnapshot.includes(SYNTHETIC_AUTH_ENV), false);

    // Positive settlement of both processes is what finally lets the row go.
    pty.emitExit(0);
    assert.equal(lastLease(harness).requestStopCount, 1, "the TUI's exit requests the backend's owned stop");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "a backend that has not settled is not gone");
    assert.equal(harness.manager.closeExited(id), false, "an unsettled backend keeps its row");
    lastLease(harness).settle();
    await until(() => viewOf(harness.manager, id).hasLiveProcess === false, "the settled backend releases the row");
    assert.equal(harness.manager.closeExited(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("the observer seam fires once, after the exact live PTY capture and before the startup baseline, and never again", async () => {
  const harness = makeHarness("observer-order");
  try {
    const id = await launchCodex(harness);
    const observer = lastObserver(harness);
    const lease = lastLease(harness);

    assert.deepEqual(observer.events, ["backend", "startup"], "ownership is qualified before any baseline claim");
    assert.equal(observer.backendSources.length, 1, "exactly one delivery per run");
    const source = observer.backendSources[0]!;
    assert.equal(source.leaseId, harness.factoryRequests[0]!.identity.leaseId);
    assert.equal(source.generation, 0);
    assert.equal(source.endpoint, SYNTHETIC_ENDPOINT, "the endpoint comes from this lease");
    assert.equal(source.readObserverBearer(), SYNTHETIC_BEARER);
    assert.equal(lease.readBearerCount, 1, "the accessor forwards on demand and caches nothing");
    assert.equal(source.tuiRootFacts, SYNTHETIC_ROOT_FACTS,
      "the lease's own retained root-facts source is forwarded verbatim, not re-minted");
    assert.equal(Object.isFrozen(source), true, "the private capability cannot be widened after delivery");

    // A stop cannot deliver a second time to this run. Its bounded settlement window
    // closes as soon as the backend's own proof arrives, which is what a real child does.
    const stopping = harness.manager.stop(id, { confirmed: true });
    await until(() => lease.requestStopCount === 1, "the backend was asked to stop");
    lease.settle();
    await stopping;
    assert.deepEqual(observer.events, ["backend", "startup"]);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend lease without retained root facts forwards a source that simply has none", async () => {
  const harness = makeHarness("lease-without-facts");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend is created and retained");
    const lease = lastLease(harness);
    // Exactly what a bare owned backend lease answers with: no relay, no facts.
    lease.tuiRootFacts = undefined;
    lease.fulfillReady();
    const id = await created;

    const observer = lastObserver(harness);
    assert.equal(observer.backendSources.length, 1, "the capability is still offered once");
    const source = observer.backendSources[0]!;
    assert.equal(source.endpoint, SYNTHETIC_ENDPOINT);
    assert.equal("tuiRootFacts" in source, false,
      "absence is forwarded as absence: the manager never invents a facts source");

    // Nothing about the missing observation detail touches the owned row.
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive");
    assert.equal(lease.createTuiConnectionCount, 1);
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an observer without the seam, and a manager without the observer pair, still own the backend", async () => {
  const noSeam = makeHarness("observer-without-seam", { observerWithoutSeam: true });
  try {
    const id = await launchCodex(noSeam);
    assert.equal(noSeam.leases.length, 1, "resource ownership does not require the seam");
    assert.equal(noSeam.spawned.length, 1, "the genuine TUI still launches from the lease");
    assert.deepEqual(lastObserver(noSeam).events, ["startup"], "the remaining optional call is unchanged");
    assert.equal(viewOf(noSeam.manager, id).lifecycle, "alive");
    noSeam.settleAll();
    await disposeInstanceManager(noSeam.manager);
  } finally {
    rmSync(noSeam.root, { recursive: true, force: true });
  }

  const noPair = makeHarness("no-observer-pair", { pair: "absent" });
  try {
    const id = await launchCodex(noPair);
    assert.equal(noPair.leases.length, 1, "resource ownership does not require an observer at all");
    assert.equal(noPair.spawned.length, 1, "the genuine TUI still launches from the lease");
    assert.equal(noPair.nativeRegistrar.requests.length, 0);
    assert.equal(viewOf(noPair.manager, id).lifecycle, "alive");
    assert.equal(viewOf(noPair.manager, id).busy, null, "no status is invented for an unobserved row");
    noPair.settleAll();
    await disposeInstanceManager(noPair.manager);
  } finally {
    rmSync(noPair.root, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- *
 * The observation source WITHOUT any status hook of ours                       *
 *                                                                            *
 * An owned Codex launch composes no native SessionStart hook of this host's   *
 * own, so its descriptor says NOTHING about a hook even when the manager      *
 * armed the broker pair for it. Saying nothing must never retire the run: the *
 * observer, its capture, and this run's one private backend capability still   *
 * arrive, and the two processes stay owned regardless of what the observation  *
 * path does.                                                                  *
 * -------------------------------------------------------------------------- */

test("an owned run whose descriptor says nothing about a hook keeps its source and receives its capability once", async () => {
  const harness = makeHarness("owned-no-hook-outcome");
  try {
    // This is exactly what a real owned Codex launch now composes: the pair armed the
    // registration, the provider planned the backend, and the descriptor carries no
    // hook outcome, no generated flag, and no staged artifact.
    const id = await launchCodex(harness);
    const observer = lastObserver(harness);

    assert.equal(harness.nativeRegistrar.requests.length, 1, "the broker registration still happened");
    assert.deepEqual(harness.nativeRegistrar.releases, [], "an absent hook outcome retires nothing");

    // The observation path is fully live without a hook: the private capability first,
    // then the run's baseline claim, exactly once each, and the observer is undisposed.
    assert.deepEqual(observer.events, ["backend", "startup"]);
    assert.equal(observer.backendSources.length, 1, "one delivery, after the live PTY capture");
    assert.equal(observer.backendSources[0]!.endpoint, SYNTHETIC_ENDPOINT);
    assert.equal(observer.disposeCount, 0, "the source was never retired for want of a hook");

    // And the row is an ordinary live owned row.
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive");
    assert.equal(lastLease(harness).requestStopCount, 0);
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
    assert.ok(observer.disposeCount >= 1, "teardown, not a missing hook, retires the source");
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an explicit unavailable hook outcome still retires an owned run's callbacks while both processes stay owned", async () => {
  const harness = makeHarness("owned-explicit-unavailable", {
    provider: (backend, request) => ({
      file: "/synthetic/bin/codex",
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: request.workspace,
      // An explicit refusal is a different fact from silence, and it keeps its existing
      // fail-closed meaning even for an owned plan.
      nativeHook: { observation: "unavailable", backend, reason: "operator-hook-override" },
      ownedCodex: (() => {
        const plan = new SpyPlan();
        plan.tuiCwd = request.workspace;
        harness.plans.push(plan);
        return plan as unknown as NativeCodexOwnedLaunchPlan;
      })(),
    }),
  });
  try {
    const id = await launchCodex(harness);
    const observer = lastObserver(harness);
    const lease = lastLease(harness);
    const pty = lastPty(harness);

    assert.equal(observer.disposeCount, 1, "the explicit refusal retires the callbacks");
    assert.deepEqual(observer.backendSources, [], "a retired run is offered no capability");
    assert.deepEqual(harness.nativeRegistrar.releases, [id], "and its registration is released");

    // Nothing about the refusal touches the two processes this row owns: the backend was
    // still created, still rendered this TUI, and is still owned.
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive");
    assert.equal(pty.exited, false);
    assert.equal(lease.createTuiConnectionCount, 1, "the TUI still came from this lease");
    assert.equal(lease.requestStopCount, 0, "retiring callbacks never stops the backend");

    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a late observer answer is offered the run's backend once while it is still current, and never a second time", async () => {
  const harness = makeHarness("late-observer", { asyncObserver: true });
  try {
    const id = await launchCodex(harness);
    await until(() => harness.observers.length === 1, "the asynchronous observer answers");
    const observer = lastObserver(harness);
    // The observer existed only after activation; the fence still offers it once.
    await until(() => observer.backendSources.length === 1, "a late source is offered the current run");
    assert.equal(observer.backendSources[0]!.endpoint, SYNTHETIC_ENDPOINT);

    // Once the run ends, the same source can adopt nothing further.
    const lease = lastLease(harness);
    const stopping = harness.manager.stop(id, { confirmed: true });
    await until(() => lease.requestStopCount === 1, "the backend was asked to stop");
    lease.settle();
    await stopping;
    assert.equal(observer.backendSources.length, 1, "no second delivery");
    await disposeInstanceManager(harness.manager);
    assert.ok(observer.disposeCount >= 1);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an observer that throws in the backend seam retires only its own callbacks and never disturbs the run", async () => {
  const harness = makeHarness("throwing-observer", { observerThrows: true });
  try {
    const id = await launchCodex(harness);
    const lease = lastLease(harness);
    const pty = lastPty(harness);

    // The run stays live with both processes owned: only the observation path retired.
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true);
    assert.equal(lease.requestStopCount, 0, "a throwing observer never stops the backend");
    assert.equal(pty.exited, false);
    assert.equal(lastObserver(harness).disposeCount, 1, "the observer itself was retired");
    const publicSnapshot = JSON.stringify(harness.manager.list());
    assert.equal(publicSnapshot.includes("synthetic source failure"), false);
    assert.equal(publicSnapshot.includes(SYNTHETIC_BEARER), false);

    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- *
 * The two-process barrier                                                     *
 * -------------------------------------------------------------------------- */

test("hook artifacts and row liveness wait for the backend's own settlement, not the TUI's exit", async () => {
  const staged = new SpyLease();
  const harness = makeHarness("two-process-barrier", {
    provider: (backend, request) => ({
      file: "/synthetic/bin/codex",
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: request.workspace,
      nativeHook: {
        observation: "prepared",
        backend,
        route: "codex-session-start",
        args: [],
        environment: {},
        lease: staged,
      },
      ownedCodex: (() => {
        const plan = new SpyPlan();
        plan.tuiCwd = request.workspace;
        harness.plans.push(plan);
        return plan as unknown as NativeCodexOwnedLaunchPlan;
      })(),
    }),
  });
  try {
    const id = await launchCodex(harness);
    const pty = lastPty(harness);
    const lease = lastLease(harness);

    pty.emitExit(0);
    // The TUI is gone and its run is retired, but its second child is still live.
    assert.equal(staged.cleanupCount, 0, "the backend may still be reading these files");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true);
    assert.equal(harness.manager.hasLiveProcesses(), true);
    assert.equal(harness.manager.closeExited(id), false);

    lease.settle();
    await until(() => staged.cleanupCount === 1, "the backend's settlement makes cleanup safe");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, false);
    assert.equal(harness.manager.closeExited(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend that settles first keeps a live TUI row live and never fabricates its exit", async () => {
  const harness = makeHarness("backend-settles-first");
  try {
    const id = await launchCodex(harness);
    const pty = lastPty(harness);
    const lease = lastLease(harness);

    lease.settle();
    await sleep(5);
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive", "a backend exit is never a TUI exit");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true);
    assert.equal(pty.exited, false);
    assert.equal(harness.manager.closeExited(id), false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- *
 * Cancellation and failure edges                                              *
 * -------------------------------------------------------------------------- */

test("shutdown while the provider is pending creates no backend and no TUI", async () => {
  let releaseProvider: ((descriptor: NativeCliLaunchDescriptor) => void) | undefined;
  const harness = makeHarness("stop-before-provider", {
    provider: (backend, request) => new Promise<NativeCliLaunchDescriptor>((resolve) => {
      releaseProvider = resolve;
      void backend;
      void request;
    }),
  });
  try {
    const created = createCodex(harness);
    await sleep(10);
    const shutdown = harness.manager.shutdown();
    const id = await created;
    assert.equal(harness.factoryRequests.length, 0, "no backend was ever created");
    assert.equal(harness.spawned.length, 0, "no TUI was ever created");
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).error, LAUNCH_PREPARATION_ERROR);
    await shutdown;
    await disposeInstanceManager(harness.manager);
    releaseProvider?.({ file: "/synthetic/bin/codex", args: [], env: {}, cwd: harness.workspace });
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a confirmed Stop while the provider is still preparing cancels the owned launch before any backend or TUI can exist", async () => {
  let releaseProvider: ((descriptor: NativeCliLaunchDescriptor) => void) | undefined;
  let providerEntered = false;
  const harness = makeHarness("stop-during-provider", {
    provider: () => new Promise<NativeCliLaunchDescriptor>((resolve) => {
      providerEntered = true;
      releaseProvider = resolve;
    }),
  });
  try {
    const created = createCodex(harness);
    await until(() => providerEntered, "the provider is running");
    const id = harness.manager.list()[0]!.id;

    // Nothing of this launch exists yet — no PTY, no backend — and the row is still
    // stoppable: an unconfirmed stop is refused, and a CONFIRMED one is accepted as the
    // cancellation of the launch itself.
    assert.deepEqual(await harness.manager.stop(id, { confirmed: false }), { status: "confirmation-required", forced: false });
    assert.deepEqual(await harness.manager.stop(id, { confirmed: true }), { status: "unconfirmed", forced: false });
    assert.equal(harness.factoryRequests.length, 0, "no backend was ever created");

    // THE unblock: the launch is finished now, by the Stop, without waiting for the
    // provider it was awaiting, and its row reports the fixed preparation error.
    await created;
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).error, LAUNCH_PREPARATION_ERROR);

    // The provider's later owned answer creates nothing at all: no backend, no plan
    // render, no TUI, and no live process this manager would then have to stop. The
    // files it staged meanwhile still belong to this launch, which gives them back.
    const lateLease = new SpyLease();
    const latePlan = new SpyPlan();
    latePlan.tuiCwd = harness.workspace;
    releaseProvider?.({
      file: "/synthetic/bin/codex",
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: harness.workspace,
      nativeHook: {
        observation: "prepared",
        backend: "codex",
        route: "codex-session-start",
        args: [],
        environment: {},
        lease: lateLease,
      },
      ownedCodex: latePlan as unknown as NativeCodexOwnedLaunchPlan,
    });
    await until(() => lateLease.cleanupCount > 0, "the late answer's staged files are released");
    await sleep(20);
    assert.equal(lateLease.cleanupCount, 1, "and released exactly once");
    assert.equal(harness.factoryRequests.length, 0, "a stopped row's late provider answer creates no backend");
    assert.equal(latePlan.tuiRenders.length, 0, "and renders nothing from it");
    assert.equal(harness.spawned.length, 0, "and spawns no TUI");
    assert.equal(harness.manager.hasLiveProcesses(), false);

    // The Stop retired this run's observation path, once and deliberately.
    assert.equal(lastObserver(harness).disposeCount, 1, "the source was retired by the Stop");
    assert.deepEqual(harness.nativeRegistrar.releases, [id]);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("shutdown while readiness is pending requests the exact owned stop, spawns no TUI, and never hangs", async () => {
  const harness = makeHarness("stop-during-readiness");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);

    const shutdown = harness.manager.shutdown();
    const started = Date.now();
    const id = await created;
    const elapsed = Date.now() - started;

    assert.equal(lease.requestStopCount, 1, "one owned stop request, exactly once");
    assert.equal(harness.abortSignals.length, 1, "the factory's signal was aborted too");
    assert.equal(harness.abortSignals[0]!.aborted, true);
    assert.equal(harness.spawned.length, 0, "a retired run never spawns a TUI");
    assert.ok(elapsed < 4_000, "the stopped launch is unblocked without waiting on its backend");
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");

    // A readiness answer that arrives afterwards adopts nothing.
    lease.fulfillReady();
    await sleep(20);
    assert.equal(harness.spawned.length, 0, "a late readiness answer starts no child");
    assert.equal(harness.plans[0]!.tuiRenders.length, 0, "and renders no TUI");

    // Ownership still holds until that backend positively settles, and the manager's
    // bounded settlement window ends on that same proof rather than on its timer.
    assert.equal(harness.manager.hasLiveProcesses(), true);
    lease.settle();
    await shutdown;
    await until(() => harness.manager.hasLiveProcesses() === false, "the settled backend releases ownership");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a rejected readiness with the child still alive errors the row, spawns nothing, and keeps ownership", async () => {
  const staged = new SpyLease();
  const harness = makeHarness("ready-rejected", {
    provider: (backend, request) => ({
      file: "/synthetic/bin/codex",
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: request.workspace,
      nativeHook: {
        observation: "prepared",
        backend,
        route: "codex-session-start",
        args: [],
        environment: {},
        lease: staged,
      },
      ownedCodex: (() => {
        const plan = new SpyPlan();
        plan.tuiCwd = request.workspace;
        harness.plans.push(plan);
        return plan as unknown as NativeCodexOwnedLaunchPlan;
      })(),
    }),
  });
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);
    lease.rejectReady();

    const id = await created;
    assert.equal(harness.spawned.length, 0, "a backend that never became ready never gains a TUI");
    assert.equal(harness.plans[0]!.tuiRenders.length, 0, "no connection material is ever requested");
    assert.equal(lease.requestStopCount, 1, "the created child is asked to terminate exactly once");
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).error, LAUNCH_PREPARATION_ERROR);
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "readiness rejection is not settlement");
    assert.equal(staged.cleanupCount, 0, "the live backend still owns the staged files");
    assert.equal(harness.manager.closeError(id), false, "an unsettled backend keeps the failed row");

    lease.settle();
    await until(() => staged.cleanupCount === 1, "its settlement releases the files");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, false);
    assert.equal(harness.manager.closeError(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a confirmed stop requests the owned backend stop once, alongside the existing PTY ladder", async () => {
  const harness = makeHarness("stop-row");
  try {
    const id = await launchCodex(harness);
    const pty = lastPty(harness);
    const lease = lastLease(harness);

    const stopping = harness.manager.stop(id, { confirmed: true });
    await until(() => lease.requestStopCount === 1, "the owned stop request");
    if (process.platform === "win32") {
      // Windows grace sends no PTY signal: the TUI is still live with zero
      // kill calls, so its own exit event inside the grace window settles
      // the PTY side while the backend's settlement stays independent.
      assert.equal(pty.exited, false, "Windows grace leaves the TUI live");
      assert.deepEqual(pty.killSignals, [], "Windows grace sends no signal of any kind");
      assert.deepEqual(pty.killArgumentCounts, [], "and the owned handle received no kill() call");
    } else {
      assert.ok(pty.killSignals.length >= 1, "the existing PTY ladder still runs");
    }
    // On Windows this is the cooperative exit inside the grace window; on
    // POSIX the SIGTERM ladder already settled the handle and it is inert.
    pty.emitExit(0);
    assert.equal(lease.requestStopCount, 1, "the TUI's exit never repeats it");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true);
    // The stop barrier ends on the backend's own settlement, and only then does it
    // report this row exited: one component's exit is never the other's proof.
    lease.settle();
    assert.deepEqual(await stopping, { status: "exited", forced: false });
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("manager disposal requests the owned stop of every unsettled backend and gives it the same bounded settlement window", async () => {
  const harness = makeHarness("dispose-owned");
  try {
    await launchCodex(harness);
    const lease = lastLease(harness);
    // This row's TUI settles on the manager's forced argument-less owned-handle call,
    // so the disposal window ends on that exit and the backend's own settlement.
    lastPty(harness).exitsOnForcedHandleCall = true;
    const disposing = harness.manager.dispose();
    await until(() => lease.requestStopCount === 1, "the owned stop was requested");
    assert.equal(harness.abortSignals.length, 1);
    // Until that backend settles, disposal does not declare it gone: the row keeps its
    // ownership, and the report a caller can act on stays truthful.
    assert.equal(harness.manager.hasLiveProcesses(), true, "an unsettled backend is still owned work");
    lease.settle();
    await disposing;
    assert.equal(harness.manager.hasLiveProcesses(), false, "its own settlement is what ends the window");
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend that never settles is reported as remaining, within a bounded window, and is never dropped", async () => {
  const harness = makeHarness("shutdown-remaining");
  try {
    const id = await launchCodex(harness);
    const lease = lastLease(harness);
    // Its TUI settles on that forced call, so what stays remaining here is exactly the
    // unsettled backend rather than a synthetic TUI that could never settle.
    lastPty(harness).exitsOnForcedHandleCall = true;
    const started = Date.now();
    const result = await harness.manager.shutdown({ graceMs: 60, killMs: 40 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 40, `the settlement window was actually observed (${elapsed}ms)`);
    assert.ok(elapsed < 5_000, `the settlement window stays bounded (${elapsed}ms)`);
    assert.deepEqual(result.remainingIds, [id], "an unsettled backend is a remaining owned process");
    assert.equal(harness.manager.hasLiveProcesses(), true, "the report and the live-process authority agree");
    assert.equal(lease.requestStopCount, 1, "its exact owned termination was requested once");
    assert.equal(harness.manager.closeExited(id), false, "remaining means this manager still owns it");

    // An expired window never fabricates a settlement: the proof still arrives on its own.
    lease.settle();
    await until(() => harness.manager.hasLiveProcesses() === false, "the late settlement");
    assert.equal(harness.manager.closeExited(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend that settles inside the stop window is not reported as remaining", async () => {
  const harness = makeHarness("shutdown-settled-in-window");
  try {
    await launchCodex(harness);
    const lease = lastLease(harness);
    // Its TUI settles on that forced call, so an empty remaining report can only mean
    // the backend settled inside the window.
    lastPty(harness).exitsOnForcedHandleCall = true;
    setTimeout(() => lease.settle(), 30);
    const result = await harness.manager.shutdown({ graceMs: 500, killMs: 100 });
    assert.deepEqual(result.remainingIds, [], "a settlement inside the window is not remaining");
    assert.equal(harness.manager.hasLiveProcesses(), false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------- *
 * Forced reporting covers the owned backend's force escalation as well   *
 * -------------------------------------------------------------------- */

test("a graceful TUI exit with an owned backend force escalation reports forced, and remembers it after settlement", async () => {
  const harness = makeHarness("forced-backend-stop");
  try {
    const id = await launchCodex(harness);
    const pty = lastPty(harness);
    const lease = lastLease(harness);

    const stopping = harness.manager.stop(id, { confirmed: true });
    await until(() => lease.requestStopCount === 1, "the owned stop request");
    // The TUI exits on SIGTERM (no PTY escalation); only the backend needs its SIGKILL.
    if (process.platform === "win32") {
      // Windows grace sends no PTY signal: the TUI is still live with zero
      // kill calls, so its own exit event inside the grace window is what
      // settles the PTY side — the backend's own force history stays exactly
      // as the test drives it below.
      assert.equal(pty.exited, false, "Windows grace leaves the TUI live");
      assert.deepEqual(pty.killSignals, [], "Windows grace sends no signal of any kind");
      assert.deepEqual(pty.killArgumentCounts, [], "and the owned handle received no kill() call");
      pty.emitExit(0);
    } else {
      await until(() => pty.exited, "the TUI's graceful exit");
    }
    assert.equal(pty.killSignals.includes("SIGKILL"), false, "the PTY was never force-escalated");
    lease.forceEscalationAttempted = true;
    lease.markExited();
    lease.settle();
    assert.deepEqual(await stopping, { status: "exited", forced: true });
    // A repeated stop after both settled still reports the historical force attempt.
    assert.deepEqual(await harness.manager.stop(id, { confirmed: true }), { status: "exited", forced: true });
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, false);
    // A shutdown after that completed backend-forced stop still reports the row, with
    // no stop target left and nothing remaining.
    const shutdown = await harness.manager.shutdown({ graceMs: 40, killMs: 20 });
    assert.deepEqual(shutdown.forcedIds, [id]);
    assert.deepEqual(shutdown.remainingIds, []);
    assert.equal(lease.requestStopCount, 1);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend force attempt whose exit and readers are unconfirmed is forced and still remaining", async () => {
  const harness = makeHarness("forced-backend-unconfirmed");
  try {
    const id = await launchCodex(harness);
    const lease = lastLease(harness);
    // Its TUI settles on that forced call, so this row stays remaining on the backend's
    // unconfirmed exit and readers alone.
    lastPty(harness).exitsOnForcedHandleCall = true;
    const shutting = harness.manager.shutdown({ graceMs: 60, killMs: 40 });
    await until(() => lease.requestStopCount === 1, "the owned stop request");
    lease.forceEscalationAttempted = true;
    // No exit, no readers, no settlement: a force attempt is evidence, never proof.
    const result = await shutting;
    assert.deepEqual(result.forcedIds, [id]);
    assert.deepEqual(result.remainingIds, [id], "a reported force attempt never settles the row");
    assert.equal(harness.manager.hasLiveProcesses(), true);
    assert.equal(harness.manager.closeExited(id), false);

    // A repeated shutdown while the backend is still pending still reports both truths.
    const pending = await harness.manager.shutdown({ graceMs: 40, killMs: 20 });
    assert.deepEqual(pending.forcedIds, [id]);
    assert.deepEqual(pending.remainingIds, [id]);
    assert.equal(lease.requestStopCount, 1, "reporting never repeats the owned termination");

    lease.markExited();
    lease.settle();
    await until(() => harness.manager.hasLiveProcesses() === false, "the late settlement");
    // A repeated LIVE shutdown after settlement (before disposal) still remembers it,
    // though the row is no longer a stop target and nothing is remaining.
    const settledLive = await harness.manager.shutdown({ graceMs: 40, killMs: 20 });
    assert.deepEqual(settledLive.forcedIds, [id]);
    assert.deepEqual(settledLive.remainingIds, []);
    assert.equal(lease.requestStopCount, 1, "a settled row is never re-terminated for reporting");
    await harness.manager.dispose();
    // After settlement and disposal the retained resource still remembers the force attempt.
    const settled = await harness.manager.shutdown();
    assert.deepEqual(settled.forcedIds, [id]);
    assert.deepEqual(settled.remainingIds, []);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a SIGTERM-only backend stop is not forced, while a PTY escalation still is", async () => {
  const harness = makeHarness("forced-pty-vs-backend");
  try {
    const gracefulId = await launchCodex(harness);
    const gracefulLease = lastLease(harness);
    const gracefulPty = lastPty(harness);
    const forcedPtyId = await launchCodex2(harness);
    const forcedPtyLease = lastLease(harness);
    const forcedPty = lastPty(harness);
    forcedPty.exitsOnSignal = "SIGKILL";
    if (process.platform === "win32") {
      // Only the deliberately forced handle answers the owned handle's
      // zero-argument forced escalation with its own exit; the graceful row
      // below settles on its own exit event instead of any forced call.
      forcedPty.exitsOnForcedHandleCall = true;
    }
    // Settle both backends gracefully: neither reports a force attempt.
    gracefulLease.settle();
    forcedPtyLease.settle();
    const shutting = harness.manager.shutdown({ graceMs: 40, killMs: 40 });
    if (process.platform === "win32") {
      // One full tick into the grace window Windows has sent no PTY signal
      // of any kind: the cooperative TUI is still live, so its own exit
      // event settles it, while the forced handle waits for the escalation.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(gracefulPty.exited, false, "Windows grace leaves the cooperative TUI live");
      assert.deepEqual(gracefulPty.killSignals, [], "Windows grace sends no signal of any kind");
      gracefulPty.emitExit(0);
    }
    const result = await shutting;
    if (process.platform === "win32") {
      assert.deepEqual(forcedPty.killArgumentCounts, [0],
        "the escalation is exactly one zero-argument owned-handle kill(), not a POSIX signal");
    } else {
      assert.equal(forcedPty.killSignals.includes("SIGKILL"), true);
    }
    assert.deepEqual(result.forcedIds, [forcedPtyId], "only the PTY escalation is forced");
    assert.equal(result.forcedIds.includes(gracefulId), false, "a SIGTERM-only backend is never forced");
    assert.deepEqual(result.remainingIds, []);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("one row's backend force attempt never taints another row, and a failed status read reports nothing", async () => {
  const harness = makeHarness("forced-row-fencing");
  try {
    const forcedId = await launchCodex(harness);
    const forcedLease = lastLease(harness);
    const forcedPty = lastPty(harness);
    const otherId = await launchCodex2(harness);
    const otherLease = lastLease(harness);
    const otherPty = lastPty(harness);
    assert.notEqual(forcedLease, otherLease);
    forcedLease.forceEscalationAttempted = true;
    forcedLease.settle();
    otherLease.settle();
    const shutting = harness.manager.shutdown({ graceMs: 40, killMs: 40 });
    if (process.platform === "win32") {
      // One full tick into the grace window Windows has sent no PTY signal
      // to either row: both TUIs are still live with zero kill calls, so
      // each settles on its own exit event and the only force evidence left
      // in the result can be the one backend's own report.
      await new Promise((resolve) => setImmediate(resolve));
      for (const pty of [forcedPty, otherPty]) {
        assert.equal(pty.exited, false, "Windows grace leaves the TUI live");
        assert.deepEqual(pty.killSignals, [], "Windows grace sends no signal of any kind");
      }
      forcedPty.emitExit(0);
      otherPty.emitExit(0);
    }
    const result = await shutting;
    assert.deepEqual(result.forcedIds, [forcedId]);
    assert.equal(result.forcedIds.includes(otherId), false);
    assert.deepEqual(result.remainingIds, []);
    // The disposed path reports from the same per-row evidence.
    await harness.manager.dispose();
    const disposed = await harness.manager.shutdown();
    assert.deepEqual(disposed.forcedIds, [forcedId]);
    otherLease.statusThrows = true;
    assert.deepEqual((await harness.manager.shutdown()).forcedIds, [forcedId]);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------- *
 * Stop with no TUI yet: the backend alone is still owned, live work      *
 * -------------------------------------------------------------------- */

test("a confirmed Stop of a row whose TUI does not exist yet retires its backend and unblocks its launch", async () => {
  const harness = makeHarness("stop-before-tui");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);

    // A row this host does not have is still unavailable.
    assert.deepEqual(await harness.manager.stop("no-such-row", { confirmed: true }), { status: "unavailable", forced: false });

    // The row exists and is listed while its launch is still awaiting readiness, so a
    // host that learned its id (from onChange, as the owning host does) can stop it now.
    const id = harness.manager.list()[0]!.id;
    const stopping = harness.manager.stop(id, { confirmed: true });
    await until(() => lease.requestStopCount === 1, "the owned stop was requested");
    assert.equal(harness.abortSignals.length, 1, "the factory's signal was aborted too");
    assert.equal(harness.abortSignals[0]!.aborted, true);

    // THE unblock: the launch that was awaiting readiness is finished, and it was the
    // stop that finished it — not the backend's settlement, which has not happened.
    await created;
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).error, LAUNCH_PREPARATION_ERROR);
    assert.equal(harness.spawned.length, 0, "a stopped row spawns no TUI");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "the stop barrier does not declare the backend gone");
    assert.equal(harness.manager.hasLiveProcesses(), true);
    assert.equal(harness.manager.closeError(id), false, "the stopped row keeps its unsettled backend");

    lease.settle();
    assert.deepEqual(await stopping, { status: "exited", forced: false }, "both components settled is the honest exit");

    // A readiness answer that arrives after all of this still spawns and renders nothing.
    lease.fulfillReady();
    await sleep(20);
    assert.equal(harness.spawned.length, 0, "a late readiness answer starts no child");
    assert.equal(harness.plans[0]!.tuiRenders.length, 0, "and renders no TUI");
    assert.equal(harness.manager.closeError(id), true, "settled means the row is finally removable");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a failed owned row whose backend is still live is stoppable, and is not reported exited until it settles", async () => {
  const harness = makeHarness("stop-error-row");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);
    lease.rejectReady();
    const id = await created;

    // The launch failed, the child did not: the row is an error row that still owns it.
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true);
    assert.deepEqual(await harness.manager.stop(id, { confirmed: false }), { status: "confirmation-required", forced: false });

    const stopping = harness.manager.stop(id, { confirmed: true });
    // The stop gives this already-retired-but-unsettled backend its settlement window;
    // it never re-signals it, and it never claims a settlement the proof has not made.
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "an unsettled backend is not gone because a stop ran");
    assert.equal(lease.requestStopCount, 1, "one exact owned stop request; retirement is idempotent");
    lease.settle();
    assert.deepEqual(await stopping, { status: "exited", forced: false });
    assert.equal(harness.manager.closeError(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend that exits as its readiness arrives never gains a TUI, and stays owned until it settles", async () => {
  const harness = makeHarness("ready-then-exit");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);

    // The banner arrives, and the very next thing this child does is exit — before the
    // launch continuation that would have spawned its TUI can run.
    lease.fulfillReady();
    lease.markExited();
    const id = await created;

    assert.equal(harness.spawned.length, 0, "a TUI is never attached to an endpoint that is gone");
    assert.equal(harness.plans[0]!.tuiRenders.length, 0, "no TUI is ever rendered from it");
    assert.equal(lease.createTuiConnectionCount, 0, "its private connection material is never even read");
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    // An exit is not a settlement: the readers may still be open, so ownership stays.
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "an exited, unsettled backend is still owned");
    assert.equal(harness.manager.hasLiveProcesses(), true);
    assert.equal(harness.manager.closeError(id), false);

    lease.settle();
    await until(() => harness.manager.hasLiveProcesses() === false, "the settlement");
    assert.equal(harness.manager.closeError(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a Stop landing after the readiness helper returned but before the launch continues still spawns no TUI", async () => {
  const harness = makeHarness("stop-in-readiness-gap");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);
    const id = harness.manager.list()[0]!.id;

    // Land a confirmed Stop in the remaining gap: after the helper proved this resource
    // and returned, and before the launch's own continuation runs.
    void lease.readiness.then(() => {
      queueMicrotask(() => queueMicrotask(() => {
        void harness.manager.stop(id, { confirmed: true });
      }));
    });
    lease.fulfillReady();

    assert.equal(await created, id);
    assert.equal(lease.createTuiConnectionCount, 0, "the private connection material is never read");
    assert.equal(harness.plans[0]!.tuiRenders.length, 0, "no TUI is rendered");
    assert.equal(harness.spawned.length, 0, "no TUI is spawned behind a stopped row");
    // The gap really was crossed: the helper's check saw a lease nobody had stopped, and
    // the launch's own recheck is what refused.
    assert.ok(lease.statusSnapshots.length >= 1, "the helper consulted this lease's own facts");
    assert.equal(lease.statusSnapshots[0]!.stopRequested, false, "nothing was stopped when the helper checked");
    assert.ok(lease.requestStopCount >= 1, "the row's Stop did land in that gap");
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "the stopped row still owns its backend");

    lease.settle();
    await until(() => harness.manager.hasLiveProcesses() === false, "the settlement");
    assert.equal(harness.spawned.length, 0, "and settlement afterwards starts nothing");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend exit landing after the readiness helper returned but before the launch continues still spawns no TUI", async () => {
  const harness = makeHarness("exit-in-readiness-gap");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const lease = lastLease(harness);

    // The same gap, this time crossed by the child's own exit rather than by a Stop: no
    // manager flag and no row change moves, only this lease's own reported facts.
    void lease.readiness.then(() => {
      queueMicrotask(() => queueMicrotask(() => lease.markExited()));
    });
    lease.fulfillReady();

    const id = await created;
    assert.equal(lease.createTuiConnectionCount, 0, "the private connection material is never read");
    assert.equal(harness.plans[0]!.tuiRenders.length, 0, "no TUI is rendered");
    assert.equal(harness.spawned.length, 0, "no TUI is attached to an endpoint that just died");
    assert.ok(lease.statusSnapshots.length >= 2, "the helper and the launch each consulted the lease");
    assert.equal(lease.statusSnapshots[0]!.exitObserved, false, "the child was alive when the helper checked");
    assert.equal(lease.statusSnapshots.at(-1)!.exitObserved, true, "the launch's recheck saw the exit");
    assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true, "an exited, unsettled backend stays owned");

    lease.settle();
    await until(() => harness.manager.hasLiveProcesses() === false, "the settlement");
    assert.equal(harness.manager.closeError(id), true);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a backend that settles after manager disposal completes that disposal's deferred per-row teardown", async () => {
  const harness = makeHarness("dispose-then-settle");
  try {
    const id = await launchCodex(harness);
    const lease = lastLease(harness);
    const surface = harness.manager.surface(id);
    assert.ok(surface, "a live row owns a terminal surface");
    let surfaceDisposes = 0;
    const disposeSurface = surface.dispose.bind(surface);
    surface.dispose = (): void => {
      surfaceDisposes += 1;
      disposeSurface();
    };

    // The TUI goes first, so no future PTY exit can ever finish this row's teardown.
    lastPty(harness).emitExit(0);
    assert.equal(surfaceDisposes, 0, "an exited TUI keeps its frozen frame while the backend lives");
    assert.equal(viewOf(harness.manager, id).hasLiveProcess, true);

    // A stop window that expires with the backend still unsettled reports the truth and
    // completes nothing it cannot prove.
    const shutdown = await harness.manager.shutdown({ graceMs: 30, killMs: 10 });
    assert.deepEqual(shutdown.remainingIds, [id], "an unsettled backend is still owned work");
    assert.equal(surfaceDisposes, 0, "an expired window never completes a teardown");

    await harness.manager.dispose();
    assert.equal(surfaceDisposes, 0, "disposal preserves the surface while the backend is unsettled");
    assert.equal(harness.manager.hasLiveProcesses(), true);

    // The last outstanding proof now arrives: it must finish the deferred cleanup, once.
    lease.settle();
    await until(() => harness.manager.hasLiveProcesses() === false, "the settlement clears liveness");
    assert.equal(surfaceDisposes, 1, "the deferred disposal ran exactly once");
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an observer that arrives only after its backend settled is offered nothing", async () => {
  let releaseObserver!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseObserver = resolve;
  });
  const harness = makeHarness("late-observer-after-settlement", { observerGate: gate });
  try {
    const id = await launchCodex(harness);
    const lease = lastLease(harness);
    assert.equal(harness.observers.length, 0, "the observer genuinely has not arrived yet");

    // The TUI stays live; only its backend ends. A source that qualifies ownership now
    // would be handed the credentials of a process that is already gone.
    lease.settle();
    await until(() => viewOf(harness.manager, id).hasLiveProcess === true && lease.status().settled, "the settled backend");
    releaseObserver();
    await until(() => harness.observers.length === 1, "the deferred observer arrives");
    const observer = lastObserver(harness);
    assert.deepEqual(observer.backendSources, [], "no backend qualification for a settled backend");
    assert.deepEqual(observer.events, [], "and nothing else was claimed about a run it joined late");

    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a late observer is offered no capability once its run's capture generation has been invalidated", async () => {
  let releaseObserver!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseObserver = resolve;
  });
  const harness = makeHarness("late-observer-after-invalidate", { observerGate: gate });
  try {
    const id = await launchCodex(harness);
    const lease = lastLease(harness);
    assert.equal(harness.observers.length, 0, "the observer genuinely has not arrived yet");

    // The run is live and its capture is bound to the exact handle and incarnation. Then
    // this run's own observer retires the generation that capture was minted against —
    // which leaves the capture OBJECT in place, so "a capture exists" is not the fence.
    const capture = harness.manager.nativeStatusCapture(id);
    assert.ok(capture, "the live run owns a status capture");
    assert.deepEqual(capture!.invalidate(), { accepted: true }, "the invalidation lands on the current generation");

    // Only now does the deferred observer arrive. Its run is still this row's current,
    // unretired, activated run and the backend is still live — the retired CAPTURE
    // GENERATION is what must refuse it.
    releaseObserver();
    await until(() => harness.observers.length === 1, "the deferred observer arrives");
    const observer = lastObserver(harness);
    assert.deepEqual(observer.backendSources, [], "no private capability on a retired capture generation");
    assert.deepEqual(observer.events, [], "and no other claim is made about the run");
    assert.equal(lease.readBearerCount, 0, "the observer bearer was never even read");
    assert.equal(lease.createTuiConnectionCount, 1, "the TUI itself was built earlier and is untouched");

    // A second invalidation attempt now reports the retired generation rather than
    // silently succeeding, which is the same fence the delivery used.
    assert.deepEqual(capture!.invalidate(), { accepted: false, code: "retired-capture" });

    // The row keeps running with both processes owned and unstopped.
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive");
    assert.equal(lease.requestStopCount, 0);
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- *
 * Refusals, absence, and the unchanged legacy paths                           *
 * -------------------------------------------------------------------------- */

test("the typed owned-profile refusal reaches one fixed sanitized row error with zero resources", async () => {
  const harness = makeHarness("profile-refusal", {
    provider: () => {
      throw new NativeCodexOwnedProfileUnsupportedError();
    },
  });
  try {
    const id = await createCodex(harness);
    const view = viewOf(harness.manager, id);
    assert.equal(view.lifecycle, "error");
    // One fixed existing message: no profile name, path, argument, or exception text.
    assert.equal(view.error, LAUNCH_PREPARATION_ERROR);
    assert.equal(harness.factoryRequests.length, 0, "no backend was ever created");
    assert.equal(harness.spawned.length, 0, "no TUI was ever created");
    assert.equal(harness.leases.length, 0);
    assert.equal(harness.manager.hasLiveProcesses(), false);
    assert.equal(harness.manager.closeError(id), true, "a refusal that owns nothing is removable");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an owned plan this host has no factory for is refused before any child of any kind", async () => {
  const harness = makeHarness("plan-without-factory", { factory: "absent" });
  try {
    const id = await createCodex(harness);
    const view = viewOf(harness.manager, id);
    assert.equal(view.lifecycle, "error");
    assert.equal(view.error, LAUNCH_PREPARATION_ERROR);
    assert.equal(harness.spawned.length, 0, "no standalone fallback TUI is ever spawned");
    assert.equal(harness.manager.hasLiveProcesses(), false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a factory answer with a foreign identity is refused and never leads to a TUI", async () => {
  const harness = makeHarness("foreign-lease", {
    factoryImpl: (request) => {
      harness.factoryRequests.push(request);
      // Same shape, foreign identity: it can never be this row's lease.
      return new FakeBackendLease({ leaseId: `${request.identity.leaseId}-foreign`, generation: 99 });
    },
  });
  try {
    const id = await createCodex(harness);
    assert.equal(harness.spawned.length, 0, "a foreign lease never leads to a TUI");
    assert.equal(viewOf(harness.manager, id).error, LAUNCH_PREPARATION_ERROR);
    assert.equal(harness.manager.hasLiveProcesses(), false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a present but unusable owned Codex plan is refused, and never becomes the standalone fallback", async () => {
  // Absence is the ordinary launch. A PRESENT value this manager cannot consume is a
  // provider that claimed an owned Codex launch and attached something broken to it, and
  // the only two honest answers are "refuse" or "lie". Every shape below must refuse.
  const malformed: ReadonlyArray<readonly [string, unknown]> = [
    ["null", null],
    ["a string", "owned"],
    ["an empty object", {}],
    ["no renderTui", { renderBackend: () => ({}), backendEnv: {} }],
    ["no renderBackend", { renderTui: () => ({}), backendEnv: {} }],
    ["renderers are not functions", { renderBackend: "render", renderTui: 0, backendEnv: {} }],
    ["null backendEnv", { renderBackend: () => ({}), renderTui: () => ({}), backendEnv: null }],
    ["array backendEnv", { renderBackend: () => ({}), renderTui: () => ({}), backendEnv: [] }],
  ];
  for (const [label, plan] of malformed) {
    const harness = makeHarness(`malformed-plan-${label.replace(/[^a-z]/gi, "-")}`, {
      provider: (backend, request) => ({
        file: "/synthetic/bin/codex",
        args: ["--interactive"],
        env: { PATH: "/synthetic/bin" },
        cwd: request.workspace,
        ownedCodex: plan as unknown as NativeCodexOwnedLaunchPlan,
      }),
    });
    try {
      const id = await createCodex(harness);
      assert.equal(viewOf(harness.manager, id).lifecycle, "error", `${label}: refused`);
      // One fixed, sanitized existing lane: no field name, value, path, or provider text.
      assert.equal(viewOf(harness.manager, id).error, LAUNCH_PREPARATION_ERROR, `${label}: fixed error`);
      assert.equal(harness.factoryRequests.length, 0, `${label}: the backend factory is never called`);
      assert.equal(harness.spawned.length, 0, `${label}: no standalone fallback TUI`);
      assert.equal(harness.plans.length, 0, `${label}: nothing is rendered`);
      assert.equal(harness.manager.hasLiveProcesses(), false, `${label}: zero resources`);
      // And nothing was ever published: no capability, no bearer, no source.
      assert.equal(lastObserver(harness).backendSources.length, 0, `${label}: no capability publication`);
      assert.equal(harness.leases.length, 0, `${label}: no lease was ever created`);
      await disposeInstanceManager(harness.manager);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  }

  // The contrast that makes this a scope claim, in the same harness: a descriptor that
  // says NOTHING about an owned plan is still the unchanged standalone launch — one TUI,
  // spawned verbatim, with no backend and no refusal.
  const absent = makeHarness("owned-plan-absent-contrast", {
    provider: (backend, request) => ({
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: request.workspace,
    }),
  });
  try {
    const id = await createCodex(absent);
    assert.equal(absent.factoryRequests.length, 0, "absence never reaches the backend factory");
    assert.equal(absent.spawned.length, 1, "absence is still exactly one standalone TUI");
    assert.deepEqual(absent.spawned[0]!.spawnDescriptor.args, ["--interactive"], "spawned verbatim");
    assert.equal(viewOf(absent.manager, id).lifecycle, "alive");
    await disposeInstanceManager(absent.manager);
  } finally {
    rmSync(absent.root, { recursive: true, force: true });
  }
});

test("a Windows batch plan's rendered command line reaches the pinned spawn verbatim with empty argv", async () => {
  const harness = makeHarness("windows-batch");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend exists");
    const plan = harness.plans[0]!;
    plan.batchTui = {
      file: "C:\\Windows\\System32\\cmd.exe",
      args: [],
      commandLine: "/d /s /v:off /c \"C:\\tools\\codex.cmd --remote ws://127.0.0.1:54321\"",
    };
    lastLease(harness).fulfillReady();
    await created;

    const pty = lastPty(harness);
    assert.equal(pty.spawnDescriptor.file, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(pty.spawnDescriptor.args, [], "argv stays empty for a batch child");
    assert.equal(pty.spawnDescriptor.commandLine, plan.batchTui.commandLine, "the literal command line is delivered verbatim");
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

function stagedPromptPath(instruction: string): string {
  const [quoted] = instruction.match(/"(?:[^"\\]|\\.)*"/u) ?? [];
  assert.ok(quoted, "the provider received the generated instruction");
  return JSON.parse(quoted) as string;
}

test("a SessionSpawn whose owned backend readiness is refused before any TUI is unknown, and its prompt file waits for backend settlement (#493)", async () => {
  const harness = makeHarness("spawn-ready-rejected");
  try {
    const service = createLocalOwningHostService({
      createManager: () => harness.manager,
      teardownRequested: () => false,
    });
    service.openManager({} as Parameters<typeof service.openManager>[0]);
    const parentId = await harness.manager.create({ workspace: harness.workspace });
    assert.equal(viewOf(harness.manager, parentId).lifecycle, "alive", "a live Pi parent requests the spawn");
    const prompt = "exact startup prompt\r\nwith ünicode 😀";

    const outcome = service.spawnRequestedChild(parentId, {
      workspace: harness.workspace, title: "Spawned Codex", prompt, kind: "codex",
    });
    await until(() => harness.factoryRequests.length === 1, "the owned backend exists");
    const path = stagedPromptPath(harness.providerCalls.at(-1)?.initialPrompt?.instruction ?? "");
    assert.equal(decodeNativeInitialPromptFile(readFileSync(path, "utf8")), prompt);
    const lease = lastLease(harness);
    lease.rejectReady();

    assert.equal(await outcome, "unknown",
      "an errored launch that still owns its backend is never reported as a started session");
    const childId = harness.manager.list().find((row) => row.id !== parentId)?.id ?? "";
    assert.equal(viewOf(harness.manager, childId).lifecycle, "error");
    assert.equal(viewOf(harness.manager, childId).hasLiveProcess, true, "readiness rejection is not settlement");
    assert.equal(viewOf(harness.manager, childId).label, "Codex");
    assert.deepEqual(harness.manager.readNativeConversationIdentity(childId), { targetId: "codex" });
    assert.equal(harness.spawned.length, 1, "only the parent ever had a PTY: no TUI was spawned");
    assert.equal(harness.factoryRequests.length, 1, "nothing was retried");
    assert.ok(existsSync(path), "the unsettled backend keeps the owned prompt file");

    lease.settle();
    await until(() => !existsSync(path), "the backend's own settlement releases the prompt file");
  } finally {
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("named SessionSpawn waits for the composite's preparation close, even across stop", async (t) => {
  for (const success of [true, false]) {
    await t.test(success ? "closed before launch" : "stopped before close", async () => {
      let signalClosed!: () => void;
      const closed = new Promise<void>((resolve) => { signalClosed = resolve; });
      let raw: FakeBackendLease | undefined;
      let preparedTitle: string | undefined;
      const composite = createRelayedOwnedCodexBackendFactory({
        backend: ({ identity }) => {
          raw = new FakeBackendLease(identity);
          raw.tuiRootFacts = undefined;
          raw.fulfillReady();
          return raw;
        },
        preAttachCensus: () => ({ threadIds: Promise.resolve([]), closed: Promise.resolve() }),
        prepareNamedStartup: ({ title, workspace }) => {
          preparedTitle = title;
          return { outcome: Promise.resolve({ kind: "ready", workspace, conversationId: NAME_A }), socketClosed: closed };
        },
      });
      const h = makeHarness("named-composite-close", { factoryImpl: composite });
      try {
        const create = h.manager.create({ workspace: h.workspace, backend: "codex", initialRequest: { title: "Exact name", prompt: "staged" } });
        await until(() => preparedTitle !== undefined, "the exact composite prepared its title");
        assert.equal(preparedTitle, "Exact name");
        assert.equal(h.plans[0]?.tuiRenders.length, 0);
        assert.equal(h.spawned.length, 0, "a positive preparation outcome without close cannot start the TUI");
        const id = h.manager.list()[0]!.id;
        const path = stagedPromptPath(h.providerCalls[0]?.initialPrompt?.instruction ?? "");
        assert.equal(viewOf(h.manager, id).label, "Codex");
        if (success) {
          signalClosed();
          assert.equal(await create, id);
          assert.equal(h.plans[0]?.tuiRenders[0]?.namedStartupConversationId, NAME_A);
          assert.equal(h.spawned.length, 1);
          assert.deepEqual(h.manager.readNativeConversationIdentity(id), { targetId: "codex" });
        } else {
          const stop = h.manager.stop(id, { confirmed: true });
          assert.equal(await create, id);
          raw?.settle();
          assert.equal(h.plans[0]?.tuiRenders.length, 0);
          assert.equal(h.spawned.length, 0);
          assert.ok(existsSync(path), "raw backend settlement cannot substitute for the composite's preparation close");
          signalClosed();
          assert.equal((await stop).status, "exited");
          await until(() => !existsSync(path), "the actual composite settlement releases the prompt");
        }
      } finally {
        signalClosed();
        raw?.settle();
        await disposeInstanceManager(h.manager);
        rmSync(h.root, { recursive: true, force: true });
      }
    });
  }
});

test("own-host routed named SessionSpawn distinguishes settled possible creation from definite no effect", async (t) => {
  for (const route of ["possibly created", "start not sent", "pre-acquisition throw", "not owned"] as const) {
    await t.test(route, async (subtest) => {
      const possible = route === "possibly created";
      let raw: FakeBackendLease | undefined;
      let preparations = 0;
      let path: string | undefined;
      const composite = createRelayedOwnedCodexBackendFactory({
        backend: ({ identity }) => {
          raw = new FakeBackendLease(identity);
          raw.tuiRootFacts = undefined;
          raw.fulfillReady();
          return raw;
        },
        preAttachCensus: () => ({ threadIds: Promise.resolve([]), closed: Promise.resolve() }),
        prepareNamedStartup: () => {
          preparations += 1;
          path = stagedPromptPath(h.providerCalls.at(-1)?.initialPrompt?.instruction ?? "");
          assert.equal(decodeNativeInitialPromptFile(readFileSync(path, "utf8")), "staged");
          // The transport may have created a durable thread before losing the
          // reply. Independent backend/reader settlement can race the response.
          queueMicrotask(() => raw?.settle());
          if (route === "pre-acquisition throw") throw new Error("synthetic failure before acquiring a socket");
          return {
            outcome: Promise.resolve({
              kind: "failed", reason: possible ? "start-unconfirmed" : "handshake", startMayHaveRun: possible,
            }),
            socketClosed: Promise.resolve(),
          };
        },
      });
      const h = makeHarness("named-response", {
        factoryImpl: composite,
        ...(route !== "not owned" ? {} : {
          provider: (_backend, request) => ({ file: "/synthetic/bin/codex", args: [], env: {}, cwd: request.workspace }),
        }),
      });
      try {
        const service = createLocalOwningHostService({ createManager: () => h.manager, teardownRequested: () => false });
        service.openManager({} as Parameters<typeof service.openManager>[0]);
        const parent = await h.manager.create({ workspace: h.workspace });
        const snapshots = subtest.mock.method(h.manager, "list");
        const result = await service.spawnRequestedChild(parent, {
          workspace: h.workspace, kind: "codex", title: "Private title", prompt: "staged",
        }, () => true);
        const child = snapshots.mock.calls.at(-1)?.result?.find(({ id }) => id !== parent);
        assert.ok(child, "the service classified this exact child snapshot");
        assert.equal(child.lifecycle, "error");
        assert.equal(child.hasLiveProcess, false, "all resources settled before the response");
        assert.equal(child.exitCode, undefined, "no TUI existed to produce an exit");
        assert.equal(child.label, "Codex");
        assert.deepEqual(h.manager.readNativeConversationIdentity(child.id), { targetId: "codex" });
        assert.equal(h.spawned.length, 1, "only the Pi parent ever spawned; no startup prompt could be submitted");
        assert.equal(h.plans[0]?.tuiRenders.length ?? 0, 0);
        assert.equal(preparations, route === "not owned" ? 0 : 1);
        path ??= stagedPromptPath(h.providerCalls.at(-1)?.initialPrompt?.instruction ?? "");
        assert.equal(existsSync(path), false, "actual settlement releases the staged prompt");
        assert.equal(result, possible ? "unknown" : "failed");
      } finally {
        raw?.settle();
        await disposeInstanceManager(h.manager);
        rmSync(h.root, { recursive: true, force: true });
      }
    });
  }
});

test("named Codex startup refuses missing, malformed, misplaced, and noncomposite receipts before any TUI render", async (t) => {
  for (const [name, receipt, composite] of [
    ["missing", undefined, true],
    ["wrong UUID", { value: `${NAME_A} ` }, true],
    ["public lookalike", { value: NAME_A, enumerable: true }, true],
    ["bare backend", { value: NAME_A }, false],
  ] as const) {
    await t.test(name, async () => {
      const h = makeHarness("named-receipt-refused");
      try {
        const created = h.manager.create({ workspace: h.workspace, backend: "codex", initialRequest: { title: "Private", prompt: "staged" } });
        await until(() => h.leases.length === 1, "pending backend");
        const lease = lastLease(h);
        if (!composite) lease.tuiRootFacts = undefined;
        lease.fulfillReady(SYNTHETIC_ENDPOINT, receipt);
        const id = await created;
        assert.equal(viewOf(h.manager, id).lifecycle, "error");
        assert.match(viewOf(h.manager, id).error ?? "", /named Codex startup ended before the TUI/u);
        assert.equal(viewOf(h.manager, id).label, "Codex");
        assert.deepEqual(h.manager.readNativeConversationIdentity(id), { targetId: "codex" });
        assert.equal(lease.createTuiConnectionCount, 0);
        assert.equal(h.plans[0]?.tuiRenders.length, 0);
        assert.equal(h.spawned.length, 0);
        assert.equal(lease.requestStopCount, 1);
      } finally {
        h.settleAll();
        await disposeInstanceManager(h.manager);
        rmSync(h.root, { recursive: true, force: true });
      }
    });
  }
});

test("stopping named Codex startup fences late readiness and keeps the prompt until actual backend settlement", async () => {
  const h = makeHarness("named-stop");
  try {
    const created = h.manager.create({ workspace: h.workspace, backend: "codex", initialRequest: { title: "Private", prompt: "staged" } });
    await until(() => h.leases.length === 1, "pending backend");
    const id = h.manager.list()[0]!.id;
    const path = stagedPromptPath(h.providerCalls[0]?.initialPrompt?.instruction ?? "");
    const stopped = h.manager.stop(id, { confirmed: true });
    const lease = lastLease(h);
    await until(() => lease.requestStopCount === 1, "its backend was asked to stop");
    lease.fulfillReady(SYNTHETIC_ENDPOINT, { value: NAME_A });
    assert.equal(await created, id);
    assert.equal(lease.createTuiConnectionCount, 0);
    assert.equal(h.plans[0]?.tuiRenders.length, 0);
    assert.equal(h.spawned.length, 0);
    assert.equal(viewOf(h.manager, id).label, "Codex");
    assert.deepEqual(h.manager.readNativeConversationIdentity(id), { targetId: "codex" });
    assert.ok(existsSync(path), "stop and late readiness are not settlement");
    lease.settle();
    assert.equal((await stopped).status, "exited");
    await until(() => !existsSync(path), "actual backend settlement releases the prompt");
  } finally {
    h.settleAll();
    await disposeInstanceManager(h.manager);
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a descriptor with no plan is the unchanged standalone launch, and Claude and Pi never see the factory", async () => {
  const harness = makeHarness("legacy-shapes", {
    provider: (backend, request) => ({
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin" },
      cwd: request.workspace,
    }),
  });
  try {
    const codexId = await createCodex(harness);
    const claudeId = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    const piId = await harness.manager.create({ workspace: harness.workspace });

    assert.equal(harness.factoryRequests.length, 0, "no plan means no backend for any backend");
    assert.equal(harness.spawned.length, 3);
    assert.deepEqual(harness.spawned[0]!.spawnDescriptor.args, ["--interactive"], "the ordinary descriptor is applied verbatim");
    assert.equal(viewOf(harness.manager, codexId).lifecycle, "alive");
    assert.equal(viewOf(harness.manager, claudeId).lifecycle, "alive");
    assert.equal(viewOf(harness.manager, piId).lifecycle, "alive");
    assert.deepEqual(harness.piRegistrar.requests, [piId], "only the Pi row is registered");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an owned Codex restore intent reaches the provider, the backend factory, and the observer context as private metadata only", async () => {
  const harness = makeHarness("resume-intent");
  const resumeId = "7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
  try {
    const created = harness.manager.create({ workspace: harness.workspace, backend: "codex", nativeResumeConversationId: resumeId } as CreateInstanceOptions);
    await until(() => harness.factoryRequests.length === 1, "the backend factory runs");
    const canonical = realpathSync(harness.workspace);
    assert.equal(harness.providerCalls[0]?.resumeConversationId, resumeId, "the provider receives the private intent");
    const request = harness.factoryRequests[0]!;
    assert.equal(request.workspace, canonical, "the factory receives the row's canonical workspace");
    assert.equal(request.resumeConversationId, resumeId, "the factory receives the private intent");
    assert.equal(harness.observers[0]?.context.resumeConversationId, resumeId);
    assert.equal(harness.observers[0]?.context.workspace, canonical);
    lastLease(harness).fulfillReady();
    const id = await created;
    // The rendered TUI argv is exactly the fresh owned argv: nothing here adds a resume argument.
    assert.deepEqual(lastPty(harness).spawnDescriptor.args, [
      "--interactive",
      "--remote", SYNTHETIC_ENDPOINT,
      "--remote-auth-token-env", SYNTHETIC_AUTH_ENV,
    ]);
    assert.equal(JSON.stringify(harness.manager.list()).includes(resumeId), false, "the intent never reaches a public view");
    assert.deepEqual(harness.manager.readNativeConversationIdentity(id), { targetId: "codex", conversationId: resumeId });
    lastPty(harness).emitExit(0);
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a fresh owned Codex launch forwards its canonical workspace and no resume intent", async () => {
  const harness = makeHarness("fresh-workspace");
  try {
    const created = createCodex(harness);
    await until(() => harness.factoryRequests.length === 1, "the backend factory runs");
    const request = harness.factoryRequests[0]!;
    assert.equal(request.workspace, realpathSync(harness.workspace));
    assert.equal("resumeConversationId" in request, false);
    assert.equal("resumeConversationId" in harness.providerCalls[0]!, false);
    lastLease(harness).fulfillReady();
    const id = await created;
    assert.deepEqual(harness.manager.readNativeConversationIdentity(id), { targetId: "codex" });
    lastPty(harness).emitExit(0);
    harness.settleAll();
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});
