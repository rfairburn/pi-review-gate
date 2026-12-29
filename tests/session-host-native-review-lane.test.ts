import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstanceManagerOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunch,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeReviewCoordinatorHandle,
  type NativeReviewLaneOwner,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
  type StatusRegistrar,
} from "../src/session-host/instances";
import type { OwnedCodexBackendLease } from "../src/session-host/native-codex-backend";
import type { NativeCodexTuiRootFactsSnapshot } from "../src/session-host/native-codex-tui-root-facts";
import { createNativeStatusObserverFactory } from "../src/session-host/native-observer-factory";
import type {
  NativeHookSourceHandlers,
  NativeReviewRegistration,
  NativeReviewSourceHandlers,
} from "../src/session-host/broker";
import {
  NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV,
  type NativeReviewBootstrap,
  type NativeReviewRequest,
  type NativeReviewToolObservation,
  type NativeReviewVerdict,
} from "../src/session-host/native-review-hook-protocol";
import type { NativeHookBootstrap, NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";
import { shareWindowsAclHelper, useOneShotAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/**
 * Focused coverage of the OPTIONAL automatic review lane of `InstanceManager`
 * (#736 slice 3b).
 *
 * EVIDENCE SCOPE: synthetic PTYs, an injected fake launch provider, one fake
 * broker registrar shaped like the real broker's TWO native families (observer
 * hooks plus review), and a fake review-coordinator factory. No provider binary,
 * relay, reviewer, or real broker runs; this proves the manager's arming,
 * forwarding, retirement, degradation, and private-directory ownership.
 */

const UUID_A = "4a1b2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

class SpyPty implements InstancePty {
  static #nextPid = 820_000;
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
    // The Windows owned-handle stop uses kill() without a POSIX signal.
    if (!this.exited && (signal === "SIGTERM" || signal === undefined)) this.emitExit(15);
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
  readonly hooks: NativeHookEvent[] = [];
  disposed = false;
  readReviewBackground?: NativeStatusObserver["readReviewBackground"];
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(event: NativeHookEvent): void { this.hooks.push(event); }
  acceptFailure(): void { /* unused */ }
  dispose(): void { this.disposed = true; }
}

/** The staged review plugin directory this fake provider hands the manager. */
class SpyReviewLease {
  cleanupCount = 0;
  readonly root = "/synthetic/review-root";
  cleanup(): Promise<unknown> {
    this.cleanupCount += 1;
    return Promise.resolve({ removed: [this.root], preserved: [] });
  }
}

interface FakeReviewSource {
  readonly instanceId: string;
  readonly backend: NativeCliBackend;
  readonly handlers: NativeReviewSourceHandlers;
  releaseCount: number;
}

/**
 * One fake broker object implementing BOTH native families the way the production
 * broker does: `registerNativeHookSource` for the observe-only lane and
 * `registerNativeReviewSource` for the blocking review lane, on one endpoint.
 */
class FakeBrokerRegistrar {
  readonly hookHandlers = new Map<string, NativeHookSourceHandlers>();
  readonly reviewSources: FakeReviewSource[] = [];
  reviewMode: "ok" | "throw" | "foreign" | "no-bootstrap" | "null-bootstrap" | "malformed-bootstrap" = "ok";

  registerNativeHookSource(instanceId: string, backend: NativeCliBackend, handlers: NativeHookSourceHandlers) {
    this.hookHandlers.set(instanceId, handlers);
    const bootstrap: NativeHookBootstrap = {
      version: 1,
      socketPath: `/synthetic/native/${instanceId}.sock`,
      generation: randomUUID(),
      instanceId,
      backend,
      token: randomBytes(32).toString("hex"),
    };
    return { bootstrap, release: () => undefined };
  }

  registerNativeReviewSource(
    instanceId: string,
    backend: NativeCliBackend,
    handlers: NativeReviewSourceHandlers,
  ): NativeReviewRegistration {
    if (this.reviewMode === "throw") throw new Error("synthetic review registrar refusal");
    const source: FakeReviewSource = { instanceId, backend, handlers, releaseCount: 0 };
    this.reviewSources.push(source);
    const bootstrap: NativeReviewBootstrap = {
      version: 1,
      socketPath: `/synthetic/native/${instanceId}.sock`,
      generation: randomUUID(),
      instanceId: this.reviewMode === "foreign" ? randomUUID() : instanceId,
      backend,
      token: randomBytes(32).toString("hex"),
    };
    // A registration whose bootstrap the manager must refuse on its own terms: absent,
    // null, or shaped like this row's but with a token or socket no relay could ever use.
    const handed = this.reviewMode === "no-bootstrap"
      ? {}
      : this.reviewMode === "null-bootstrap"
        ? { bootstrap: null }
        : this.reviewMode === "malformed-bootstrap"
          ? { bootstrap: { ...bootstrap, token: "not-a-64-hex-token", socketPath: "relative.sock" } }
          : { bootstrap };
    return {
      ...(handed as { bootstrap: NativeReviewBootstrap }),
      release: () => { source.releaseCount += 1; },
    };
  }
}

/** A coordinator handle whose every call the test observes. */
class SpyReviewHandle implements NativeReviewCoordinatorHandle {
  readonly requests: { request: NativeReviewRequest; signal: AbortSignal }[] = [];
  readonly activity: { sessionId: string; toolName: string }[] = [];
  disposeCount = 0;
  /** When set, `dispose()` waits on this gate, so the test drives the settle order. */
  disposeGate: Promise<void> | undefined;
  verdict: NativeReviewVerdict = { action: "allow" };

  async onReviewRequest(request: NativeReviewRequest, signal: AbortSignal): Promise<NativeReviewVerdict> {
    this.requests.push({ request, signal });
    return this.verdict;
  }

  noteToolActivity(sessionId: string, activity: { toolName: string; completion?: "succeeded" | "failed" }): void {
    // Copy every forwarded field, so any extra classification fails the equality checks.
    this.activity.push({ sessionId, ...(activity as Record<string, unknown>) } as { sessionId: string; toolName: string });
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
    if (this.disposeGate !== undefined) await this.disposeGate;
  }
}

interface Harness {
  root: string;
  agentDir: string;
  workspace: string;
  manager: InstanceManager;
  registrar: FakeBrokerRegistrar;
  observers: Map<string, SpyObserver>;
  spawned: SpyPty[];
  providerCalls: NativeCliLaunchRequest[];
  creates: Parameters<NativeReviewLaneOwner["create"]>[0][];
  handles: SpyReviewHandle[];
  leases: SpyReviewLease[];
  reviewOutcome: "prepared" | "unavailable" | "silent";
  setCreate(next: NativeReviewLaneOwner["create"] | undefined): void;
  /** The provider calls this harness is holding open, in the order they were made. */
  readonly gatedCalls: number;
  /** Release one held provider call so its descriptor finally reaches the manager. */
  releaseGated(index?: number): void;
}

interface HarnessOptions {
  reviewLane?: "on" | "off";
  /** What the fake factory answers: a handle, `undefined` (toggle off), or a throw. */
  create?: "handle" | "undefined" | "throw";
  /** Make the private directory creation fail. */
  breakDirectory?: boolean;
  /** What the provider answers a review-armed request with. */
  reviewOutcome?: "prepared" | "unavailable" | "silent";
  /**
   * Hold every provider call open on a gate the test controls, so a fulfillment can be
   * delivered AFTER this row was stopped — the only way to prove a late descriptor's
   * staged files are still adopted and released exactly once.
   */
  gateProvider?: boolean;
  /** Extra descriptor fields the fake provider answers with. */
  descriptor?: (backend: NativeCliBackend, request: NativeCliLaunchRequest) => object;
  /** Extra manager options, such as another observer factory. */
  manager?: Partial<InstanceManagerOptions>;
}

function makeHarness(label: string, options: HarnessOptions = {}): Harness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `prg-native-review-lane-${label}-`)));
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
  for (const dir of [home, agentDir, workspace]) mkdirSync(dir, { recursive: true, mode: 0o755 });
  // The mode is set outright so every fixture says what a real `~/.pi/agent` says,
  // whatever the process umask; tests that model other modes set them explicitly.
  if (process.platform !== "win32") {
    for (const dir of [home, agentDir, workspace]) chmodSync(dir, 0o755);
  }
  if (options.breakDirectory === true) {
    // The lane's parent becomes a symlink standing where a real directory must be:
    // the store rules refuse it, exactly as they refuse one to the roster store.
    const stateDir = join(agentDir, "session-host");
    mkdirSync(stateDir, { recursive: true });
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(stateDir, "native-review"), process.platform === "win32" ? "junction" : "dir");
  }

  const registrar = new FakeBrokerRegistrar();
  const observers = new Map<string, SpyObserver>();
  const spawned: SpyPty[] = [];
  const providerCalls: NativeCliLaunchRequest[] = [];
  const creates: Harness["creates"] = [];
  const handles: SpyReviewHandle[] = [];
  const leases: SpyReviewLease[] = [];
  let reviewOutcome = options.reviewOutcome ?? "prepared";
  /** One gated provider call, held until the test hands it its descriptor. */
  interface GatedCall {
    readonly request: NativeCliLaunchRequest;
    readonly descriptor: unknown;
    resolve(): void;
  }
  const gated: GatedCall[] = [];
  const releaseGate = (index: number): void => { gated[index]?.resolve(); };
  let create: NativeReviewLaneOwner["create"] | undefined = (input) => {
    creates.push(input);
    if (options.create === "undefined") return undefined;
    if (options.create === "throw") throw new Error("synthetic coordinator factory refusal");
    const handle = new SpyReviewHandle();
    handles.push(handle);
    return handle;
  };

  const provider: NativeCliLaunch = (backend, request) => {
    const seen: NativeCliLaunchRequest = { ...request, env: {} };
    providerCalls.push(seen);
    let nativeReview: unknown;
    if (request.nativeReview !== undefined) {
      if (reviewOutcome === "prepared") {
        const lease = new SpyReviewLease();
        leases.push(lease);
        nativeReview = { review: "prepared", backend, route: "claude-plugin-dir", args: ["--plugin-dir", "/synthetic/plugin"], environment: {}, lease };
      } else if (reviewOutcome === "unavailable") {
        nativeReview = { review: "unavailable", backend, reason: "artifact-staging-failed" };
      }
    }
    const descriptor = {
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: home },
      cwd: request.workspace,
      ...(nativeReview === undefined ? {} : { nativeReview }),
      ...options.descriptor?.(backend, request),
    } as NativeCliLaunchDescriptor;
    if (options.gateProvider === true) {
      return new Promise<NativeCliLaunchDescriptor>((resolve) => {
        gated.push({ request: seen, descriptor, resolve: () => resolve(descriptor) });
      });
    }
    return descriptor;
  };

  const options_: InstanceManagerOptions = {
    packageRoot,
    piExecutable,
    statusRegistrar: new RecordingPiRegistrar(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: (backend, request) => provider(backend, request),
    nativeHookRegistrar: registrar,
    nativeStatusObserverFactory: (context: NativeStatusObserverContext) => {
      const observer = new SpyObserver(context);
      observers.set(context.rowId, observer);
      return observer;
    },
    ptyFactory: (descriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
    ...(options.reviewLane === "off" ? {} : { nativeReviewLane: { create: (input) => create?.(input) } }),
    ...options.manager,
  };
  let manager: InstanceManager;
  try {
    manager = new InstanceManager(options_);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    root,
    agentDir,
    workspace,
    manager,
    registrar,
    observers,
    spawned,
    providerCalls,
    creates,
    handles,
    leases,
    get reviewOutcome() { return reviewOutcome; },
    set reviewOutcome(next: Harness["reviewOutcome"]) { reviewOutcome = next; },
    setCreate: (next) => { create = next; },
    get gatedCalls() { return gated.length; },
    releaseGated: (index = 0) => { releaseGate(index); },
  };
}

async function withHarness(
  label: string,
  body: (harness: Harness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const harness = makeHarness(label, options);
  try {
    await body(harness);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
}

const settle = async (): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); };
const settleMany = async (n = 4): Promise<void> => { for (let i = 0; i < n; i += 1) await settle(); };

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await settle();
  }
}

async function createClaude(harness: Harness): Promise<string> {
  return harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
}

async function createCodex(harness: Harness): Promise<string> {
  return harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
}

function reviewSourceFor(harness: Harness, id: string): FakeReviewSource {
  const source = harness.registrar.reviewSources.find((candidate) => candidate.instanceId === id);
  assert.ok(source, "the row registered exactly one native review source");
  return source;
}

/** The private directory this manager should have created for one row. */
function reviewDirFor(harness: Harness, rowId: string): string {
  const digest = createHash("sha256").update(rowId, "utf8").digest("hex");
  return join(harness.agentDir, "session-host", "native-review", digest);
}

const hook = (fields: Record<string, unknown>): NativeHookEvent => ({ backend: "claude", ...fields }) as unknown as NativeHookEvent;

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

test("construction refuses a review lane without the status pair, without a factory, or without the review family", () => {
  const harness = makeHarness("construction");
  try {
    const base = {
      packageRoot: join(harness.root, "package"),
      piExecutable: join(harness.root, "bin", "mock-pi"),
      statusRegistrar: new RecordingPiRegistrar(),
      // The harness's own agent directory: without it construction resolves the
      // runner's real ~/.pi/agent, which a CI machine does not have, and fails
      // before the review-lane checks this test is about.
      env: { PATH: "/bin", PI_CODING_AGENT_DIR: harness.agentDir },
      args: [],
    } as unknown as InstanceManagerOptions;
    assert.throws(
      () => new InstanceManager({ ...base, nativeReviewLane: { create: () => undefined } }),
      /nativeReviewLane requires the nativeHookRegistrar\/nativeStatusObserverFactory pair/,
    );
    const pair = {
      nativeHookRegistrar: { registerNativeHookSource: () => ({ bootstrap: {}, release: () => undefined }) },
      nativeStatusObserverFactory: () => ({}),
    } as unknown as InstanceManagerOptions;
    assert.throws(
      () => new InstanceManager({ ...base, ...pair, nativeReviewLane: {} as never }),
      /nativeReviewLane\.create must be a function/,
    );
    assert.throws(
      () => new InstanceManager({ ...base, ...pair, nativeReviewLane: { create: () => undefined } }),
      /requires a registrar that provides registerNativeReviewSource/,
    );
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Arming
// ---------------------------------------------------------------------------

test("a Claude row with a toggle-on factory arms one lane, registers it, and hands the provider its bootstrap", async (t) => {
  useOneShotAclHelper(t); // production's one process per check
  await withHarness("arm", async (harness) => {
    const id = await createClaude(harness);
    assert.equal(harness.creates.length, 1, "the factory is consulted once for the row");
    const created = harness.creates[0]!;
    assert.equal(created.rowId, id);
    assert.equal(created.backend, "claude");
    assert.equal(created.workspace, harness.workspace);
    assert.equal(created.checkpointAgentDir, reviewDirFor(harness, id));
    assert.ok(existsSync(created.checkpointAgentDir), "the lane's private directory exists before the child does");
    if (process.platform !== "win32") {
      assert.equal(statSync(created.checkpointAgentDir).mode & 0o777, 0o700, "the private directory is private");
    } else {
      // Windows protects this directory with a private DACL, not with a POSIX mode bit,
      // so the claim checked here is the one that platform can actually answer.
      assert.ok(statSync(created.checkpointAgentDir).isDirectory(), "the private directory exists");
    }
    assert.equal(harness.registrar.reviewSources.length, 1);
    assert.equal(reviewSourceFor(harness, id).backend, "claude");
    const request = harness.providerCalls.find((call) => call.nativeHook !== undefined)!;
    assert.ok(request.nativeReview !== undefined, "the launch request carries the review option");
    assert.equal(request.nativeReview!.bootstrap.instanceId, id);
    assert.equal(request.nativeReview!.bootstrap.backend, "claude");
    assert.equal(request.nativeReview!.bootstrap.version, 1);
    assert.equal(harness.providerCalls.length, 1);
  });
});

test("the review bootstrap is a SEPARATE family from the observer bootstrap of the same row", async () => {
  await withHarness("families", async (harness) => {
    const id = await createClaude(harness);
    const request = harness.providerCalls[0]!;
    assert.ok(request.nativeHook !== undefined && request.nativeReview !== undefined);
    assert.notEqual(request.nativeHook!.bootstrap.token, request.nativeReview.bootstrap.token);
    assert.notEqual(request.nativeHook!.bootstrap.generation, request.nativeReview.bootstrap.generation);
  });
});

test("a Codex row arms its lane and gains the option with the host's stable hook directory", {
  skip: process.platform === "win32" ? "POSIX mode assertion" : false,
}, async () => {
  await withHarness("codex", async (harness) => {
    const id = await createCodex(harness);
    assert.equal(harness.creates.length, 1, "the factory is consulted for an owned-capable Codex row");
    assert.equal(harness.creates[0]!.backend, "codex");
    assert.equal(typeof (harness.creates[0] as { backgroundCensus?: unknown }).backgroundCensus, "function",
      "the lane owner can read this run's current background census");
    assert.equal(harness.registrar.reviewSources.length, 1);
    const option = harness.providerCalls[0]!.nativeReview as { bootstrap: { backend: string }; codexHookDirectory?: string } | undefined;
    assert.equal(option?.bootstrap.backend, "codex");
    assert.equal(reviewSourceFor(harness, id).handlers.onToolObservation, undefined, "this ingress is Claude only");
    const expected = join(harness.agentDir, "session-host", "native-review", "codex-hook");
    assert.equal(option?.codexHookDirectory, realpathSync(expected), "the one stable directory every Codex row shares");
    assert.equal(statSync(expected).mode & 0o777, 0o700, "and it was created private (best effort)");
    assert.equal(harness.providerCalls[0]!.nativeHook !== undefined, true, "its own status source is untouched");
    await disposeInstanceManager(harness.manager);
    assert.equal(existsSync(reviewDirFor(harness, id)), false, "the row's own lane directory goes with it");
    assert.ok(existsSync(expected), "retiring a lane never removes the shared stable hook directory");
  });
});

test("#1214 a lane's background census asks this run's own observer about each request, never the row's published counts", async () => {
  await withHarness("observer-census", async (harness) => {
    for (const [index, id] of [await createCodex(harness), await createClaude(harness)].entries()) {
      const census = harness.creates[index]!.backgroundCensus!;
      const observer = harness.observers.get(id)!;
      const request = { sessionId: "session-1", backgroundTasks: [] };
      const asked: unknown[] = [];
      observer.context.emit({ busy: false, activeTasks: 0, activeShells: 0 });
      assert.equal(await census(request), undefined, "a published zero never answers for an observer that cannot");
      observer.readReviewBackground = async (seen) => {
        asked.push(seen);
        return { tasks: 1, shells: 2, revision: "r1" };
      };
      assert.deepEqual(await census(request), { tasks: 1, shells: 2, revision: "r1" });
      await census(request);
      assert.ok(asked.length === 2 && asked.every((seen) => seen === request), "asked again for every read");
      observer.readReviewBackground = async () => { throw new Error("synthetic observer failure"); };
      assert.deepEqual(await census(request), { tasks: null, shells: null });
      assert.equal(harness.creates[index]!.managedTaskRevision!("session-1"), "0", "no managed lane, no managed starts");
    }
  });
});

test("#1214 a run retired during its observer's read answers unknown, not the read's zero", async () => {
  await withHarness("observer-census-retired", async (harness) => {
    const id = await createCodex(harness);
    const census = harness.creates[0]!.backgroundCensus!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    harness.observers.get(id)!.readReviewBackground = async () => {
      await gate;
      return { tasks: 0, shells: 0 };
    };
    const pending = census({ sessionId: "session-1" });
    harness.spawned[0]!.emitExit(0);
    await until(() => harness.handles[0]!.disposeCount === 1, "the lane retired with the run");
    release();
    assert.deepEqual(await pending, { tasks: null, shells: null });
    assert.deepEqual(await census({ sessionId: "session-1" }), { tasks: null, shells: null });
  });
});

test("#824 both native backends' lanes receive an exact managed task census; no managed lane is a known zero, a retired run unknown", async () => {
  await withHarness("managed-census", async (harness) => {
    await createClaude(harness);
    await createCodex(harness);
    assert.deepEqual(harness.creates.map((input) => input.backend), ["claude", "codex"]);
    const censuses = harness.creates.map((input) =>
      (input as unknown as { managedTaskCensus?: (sessionId: string) => Promise<number | null> }).managedTaskCensus);
    for (const census of censuses) {
      assert.equal(typeof census, "function", "every armed lane can read its run's managed census");
      assert.equal(await census!("0f8fad5b-d9cb-469f-a165-70867728950e"), 0,
        "a host without a managed lane can hold no Start/Add work");
      assert.equal(await census!(""), null, "a missing conversation is unknown");
    }
    await disposeInstanceManager(harness.manager);
    for (const census of censuses) {
      assert.equal(await census!("0f8fad5b-d9cb-469f-a165-70867728950e"), null, "a retired run is unknown, never zero");
    }
  });
});

const UUID_B = "5b2c3d4e-6f70-4b8c-9dae-1f2a3b4c5d6e";

test("#1220 only the live Claude review lane can confirm the queued prompt on its own transcript", async () => {
  await withHarness("queued-proof", async harness => {
    const id = await createClaude(harness);
    const transcript = join(harness.workspace, `${UUID_A}.jsonl`);
    const confirm = harness.creates[0]!.confirmQueuedReviewPrompt!;
    const user = (promptId: string, content: string) => JSON.stringify({
      type: "user", sessionId: UUID_A, promptId, turnPromptId: promptId, isSidechain: false,
      origin: { kind: "human" }, turnOrigin: "human", message: { role: "user", content },
      ...(promptId === "P2" ? { promptSource: "queued" } : {}),
    });
    writeFileSync(transcript, `${user("P1", "A")}\n${user("P2", "B")}\n`);
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "SessionStart", session_id: UUID_A,
      source: "startup", cwd: harness.workspace, transcript_path: transcript }));
    assert.equal(await confirm(UUID_A, "P1", "P2", "B"), true);
    assert.equal(await confirm(UUID_B, "P1", "P2", "B"), false);
    harness.spawned[0]!.emitExit(0);
    assert.equal(await confirm(UUID_A, "P1", "P2", "B"), false);
  }, { manager: { nativeStatusObserverFactory: createNativeStatusObserverFactory() } });
});

test("#1217 a Claude lane's recovery proof is its real observer's live conversation in this workspace, with no MCP lane", async () => {
  await withHarness("recovery-claude", async (harness) => {
    const id = await createClaude(harness);
    const recovery = harness.creates[0]!.recovery!;
    assert.equal(recovery.agentDir, realpathSync(harness.agentDir), "the durable agent directory, not the disposable checkpoint");
    const send = (event: Record<string, unknown>): void => harness.registrar.hookHandlers.get(id)!.onEvent(hook(event));
    const start = (session: string, source: string, cwd: string): void =>
      send({ hook_event_name: "SessionStart", session_id: session, source, cwd });
    assert.equal(recovery.verified(UUID_A), false, "nothing is proved before the provider names a conversation");
    send({ hook_event_name: "PostToolUse", session_id: UUID_B, tool_name: "Edit", tool_use_id: "t-0" });
    assert.equal(recovery.verified(UUID_B), false, "a hook that only claims an id proves nothing");
    start(UUID_A, "startup", harness.workspace);
    assert.equal(recovery.verified(UUID_A), true);
    assert.equal(recovery.verified(UUID_B), false, "another conversation is never this one");
    assert.equal(recovery.verified(""), false);
    assert.equal(recovery.verified(undefined as never), false);

    send({ hook_event_name: "SessionEnd", session_id: UUID_A, reason: "clear" });
    assert.equal(recovery.verified(UUID_A), false, "the replaced conversation is gone at once");
    start(UUID_B, "clear", harness.workspace);
    assert.equal(recovery.verified(UUID_B), true);
    assert.equal(recovery.verified(UUID_A), false, "the reused row does not carry the earlier conversation");

    send({ hook_event_name: "SessionEnd", session_id: UUID_B, reason: "other" });
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B, "the restart id is kept");
    assert.equal(recovery.verified(UUID_B), false, "but an ended session is not live proof");
    start(UUID_A, "resume", harness.workspace);
    assert.equal(recovery.verified(UUID_A), true);
    start(UUID_B, "resume", harness.root);
    assert.equal(recovery.verified(UUID_B), false, "the same provider in another workspace proves nothing here");
    assert.equal(recovery.verified(UUID_A), false);
    start(UUID_A, "resume", harness.workspace);
    assert.equal(recovery.verified(UUID_A), true);

    harness.spawned[0]!.emitExit(0);
    assert.equal(recovery.verified(UUID_A), false, "an exited run is stale");
  }, { manager: { nativeStatusObserverFactory: createNativeStatusObserverFactory() } });
});

test("#1217 a restored Claude row is unverified until its own provider resumes the saved conversation, and a retired run stays unverified", async () => {
  await withHarness("recovery-restore", async (harness) => {
    const restore = (): Promise<string> => harness.manager.create({
      workspace: harness.workspace, backend: "claude", nativeResumeConversationId: UUID_A,
    } as CreateInstanceOptions);
    const resume = (id: string): void => harness.registrar.hookHandlers.get(id)!.onEvent(
      hook({ hook_event_name: "SessionStart", session_id: UUID_A, source: "resume", cwd: harness.workspace }));
    const first = await restore();
    const before = harness.creates[0]!.recovery!;
    assert.equal(harness.manager.readNativeConversationIdentity(first)?.conversationId, UUID_A);
    assert.equal(before.verified(UUID_A), false, "the saved id is intent, not proof");
    resume(first);
    assert.equal(before.verified(UUID_A), true);

    harness.spawned[0]!.emitExit(0);
    const second = await restore();
    resume(second);
    assert.equal(harness.creates[1]!.recovery!.verified(UUID_A), true, "the replacement run proves the conversation itself");
    assert.equal(before.verified(UUID_A), false, "the old run's proof never revives");
    await disposeInstanceManager(harness.manager);
    assert.equal(harness.creates[1]!.recovery!.verified(UUID_A), false);
  }, { manager: { nativeStatusObserverFactory: createNativeStatusObserverFactory() } });
});

test("#1217 a run whose review lane was dropped by its launch verifies nothing", async () => {
  await withHarness("recovery-dropped", async (harness) => {
    const id = await createClaude(harness);
    assert.equal(harness.observers.get(id)!.context.emitConversationIdentity!(UUID_A), true);
    assert.equal(harness.manager.hasProvedNativeConversation(id), true, "the row itself is unaffected");
    assert.equal(harness.creates[0]!.recovery!.verified(UUID_A), false);
  }, { reviewOutcome: "unavailable" });
});

test("#1217 an attached Claude job's saved route is not proof until its daemon confirms the job", async () => {
  const launchId = "ab".repeat(16);
  const connection = {};
  let live = false;
  await withHarness("recovery-attached", async (harness) => {
    const id = await harness.manager.create({
      workspace: harness.workspace, backend: "claude", nativeResumeConversationId: UUID_A, claudeAttachLaunchId: launchId,
    } as CreateInstanceOptions);
    const recovery = harness.creates[0]!.recovery!;
    assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "alive");
    await settleMany();
    assert.equal(recovery.verified(UUID_A), false, "the route alone names the conversation");
    live = true;
    await until(() => recovery.verified(UUID_A), "the daemon confirmed the exact job");
    assert.equal(recovery.verified(UUID_B), false);
  }, {
    descriptor: () => ({ claudeAttachRouting: {
      launchId, conversationId: UUID_A, attached: true, reviewPrepared: true,
      refresh: async () => live ? "idle" : undefined, publish: async () => true,
    } }),
    manager: {
      nativeStatusObserverFactory: createNativeStatusObserverFactory(),
      claudeAttachSlot: () => "slot-1",
      nativeMcpLane: {
        registrar: {
          registerNativeMcpSource: (instanceId, backend) => ({
            bootstrap: {
              version: 1, type: "native_mcp_bootstrap", socketPath: `/synthetic/native-mcp/${instanceId}.sock`,
              generation: randomUUID(), instanceId, backend, token: randomBytes(32).toString("hex"),
            },
            release: () => undefined,
            liveConnection: () => connection,
          }),
        },
        serverName: `pi_review_gate_${"a1".repeat(16)}`,
        delegate: { listTools: async () => [], callTool: async () => { throw new Error("unused"); } },
        claudeContinuity: true,
      },
    },
  });
});

test("#1217 a Codex lane's recovery proof needs the relay's current root and its observer's workspace proof", async () => {
  let snapshot: NativeCodexTuiRootFactsSnapshot = { phase: "candidate", connectionId: "c-1", candidateThreadId: UUID_A };
  let proved = "";
  let stopRequested = false;
  let settle!: (value: unknown) => void;
  await withHarness("recovery-codex", async (harness) => {
    const id = await createCodex(harness);
    assert.equal(harness.manager.list().find((row) => row.id === id)?.lifecycle, "alive");
    const recovery = harness.creates[0]!.recovery!;
    const observer = harness.observers.get(id)!;
    (observer as NativeStatusObserver).readOwnedCodexWorkspaceProof = (_source, thread, connection, selection) =>
      `${thread}|${connection}|${selection}` === proved;
    proved = `${UUID_A}|c-1|0`;
    assert.equal(recovery.verified(UUID_A), false, "a selected root is not an accepted identity");
    assert.equal(observer.context.emitConversationIdentity!(UUID_A), true);
    assert.equal(recovery.verified(UUID_A), true, "a resumed root is proved before its first turn binds");
    snapshot = { phase: "bound", connectionId: "c-1", rootThreadId: UUID_A };
    assert.equal(recovery.verified(UUID_A), true);
    assert.equal(recovery.verified(UUID_B), false);

    proved = "";
    assert.equal(recovery.verified(UUID_A), false, "the workspace proof was lost");
    proved = `${UUID_A}|c-1|0`;
    for (const lost of [
      { phase: "reconnecting", connectionId: "c-1" },
      { phase: "withdrawn", withdrawal: "generation-closed" },
      { phase: "bound", rootThreadId: UUID_A },
      { phase: "bound", connectionId: "c-2", rootThreadId: UUID_A },
      { phase: "bound", connectionId: "c-1", rootThreadId: UUID_A, selection: 1 },
      { phase: "bound", connectionId: "c-1", rootThreadId: UUID_B },
    ] as NativeCodexTuiRootFactsSnapshot[]) {
      snapshot = lost;
      assert.equal(recovery.verified(UUID_A), false, JSON.stringify(lost));
      assert.equal(recovery.verified(UUID_B), false, JSON.stringify(lost));
    }
    snapshot = { phase: "bound", connectionId: "c-1", rootThreadId: UUID_A };
    assert.equal(recovery.verified(UUID_A), true, "the kept identity is proved again on the same root");
    (observer as NativeStatusObserver).readOwnedCodexWorkspaceProof = () => { throw new Error("synthetic"); };
    assert.equal(recovery.verified(UUID_A), false, "a throwing proof is no proof");
    (observer as NativeStatusObserver).readOwnedCodexWorkspaceProof = () => true;
    assert.equal(recovery.verified(UUID_A), true);
    stopRequested = true;
    assert.equal(recovery.verified(UUID_A), false, "a stopping backend proves nothing");
    settle({ status: "settled", child: "exited", code: 0, signal: null, stdout: "ended", stderr: "ended" });
  }, {
    descriptor: (_backend, request) => ({ ownedCodex: {
      backendEnv: {},
      renderBackend: () => ({ file: "/synthetic/bin/codex", args: [], env: {}, cwd: request.workspace }),
      renderTui: () => ({ file: "/synthetic/bin/codex", args: [], env: {}, cwd: request.workspace }),
    } }),
    manager: {
      ownedCodexBackendFactory: ({ identity }) => ({
        identity,
        readiness: Promise.resolve({
          endpoint: "ws://127.0.0.1:1",
          readObserverBearer: () => "synthetic-bearer",
          createTuiConnection: () => ({ endpoint: "ws://127.0.0.1:1", args: [], env: {} }),
          tuiRootFacts: { current: () => snapshot, watch: () => () => undefined },
        }),
        settlement: new Promise((resolve) => { settle = resolve; }),
        status: () => ({
          identity, phase: stopRequested ? "stopping" : "ready", ready: true, stopRequested, exitObserved: false, settled: false,
        }),
        requestStop: () => { stopRequested = true; },
      }) as unknown as OwnedCodexBackendLease,
    },
  });
});

test("an owned Codex run's root tool activity reaches only its own review lane as unclassified activity", async () => {
  await withHarness("codex-activity", async (harness) => {
    const id = await createCodex(harness);
    const context = harness.observers.get(id)!.context;
    assert.equal(typeof context.emitRootToolActivity, "function", "the run offers the owned consumer an activity channel");
    context.emitRootToolActivity!("thread-1", "file-change");
    context.emitRootToolActivity!("thread-1", "web-search");
    context.emitRootToolActivity!("", "command");
    // #754: every category is activity only; none is exempted as read-only.
    // #1414: an item start has no outcome, so no completion is claimed for it.
    assert.deepEqual(harness.handles[0]!.activity, [
      { sessionId: "thread-1", toolName: "file-change" },
      { sessionId: "thread-1", toolName: "web-search" },
    ]);
    harness.handles[0]!.noteToolActivity = () => { throw new Error("synthetic coordinator failure"); };
    assert.doesNotThrow(() => context.emitRootToolActivity!("thread-1", "command"), "a throwing coordinator is contained");
  });
});

test("a manager without the lane option arms nothing and its launch request is byte-unchanged", async () => {
  await withHarness("unwired", async (harness) => {
    const id = await createClaude(harness);
    assert.equal(harness.creates.length, 0);
    assert.equal(harness.registrar.reviewSources.length, 0);
    assert.equal(harness.providerCalls[0]!.nativeReview, undefined);
    assert.equal(existsSync(join(harness.agentDir, "session-host", "native-review")), false);
    void id;
  }, { reviewLane: "off" });
});

// ---------------------------------------------------------------------------
// Forwarding
// ---------------------------------------------------------------------------

test("the broker's review callback reaches this run's coordinator and answers with its verdict", async () => {
  await withHarness("forward", async (harness) => {
    const id = await createClaude(harness);
    const source = reviewSourceFor(harness, id);
    const handle = harness.handles[0]!;
    const request: NativeReviewRequest = { backend: "claude", event: "Stop", sessionId: "session-1", lastAssistantMessage: "text" };
    const signal = new AbortController().signal;
    const verdict = await source.handlers.onReviewRequest(request, signal);
    assert.deepEqual(verdict, { action: "allow" });
    assert.equal(handle.requests.length, 1);
    assert.equal(handle.requests[0]!.request, request, "the sanitized request travels verbatim");
    assert.equal(handle.requests[0]!.signal, signal);
    handle.verdict = { action: "block", reason: "because" };
    assert.deepEqual(await source.handlers.onReviewRequest(request, signal), { action: "block", reason: "because" });
  });
});

test("a retired lane answers its broker callback with a rejection the broker contains as `failed`", async () => {
  await withHarness("retired-callback", async (harness) => {
    const id = await createClaude(harness);
    const source = reviewSourceFor(harness, id);
    harness.spawned[0]!.emitExit(0);
    await until(() => harness.handles[0]!.disposeCount === 1, "the lane retired with the run");
    const request: NativeReviewRequest = { backend: "claude", event: "Stop", sessionId: "session-1" };
    await assert.rejects(
      () => source.handlers.onReviewRequest(request, new AbortController().signal),
      /native review lane is retired/,
    );
    assert.equal(harness.handles[0]!.requests.length, 0, "a dead lane never reaches its coordinator");
  });
});

test("a private Claude observation is contained and never reaches a retired or different run", async () => {
  await withHarness("observation-callback", async (harness) => {
    const id = await createClaude(harness);
    const callback = reviewSourceFor(harness, id).handlers.onToolObservation;
    assert.ok(callback);
    const handle = harness.handles[0]!;
    const observation: NativeReviewToolObservation = {
      sessionId: "session-1", turnId: "prompt-1", toolId: "tool-1", incomplete: true,
    };
    assert.doesNotThrow(() => callback(observation), "a legacy handle has no observation method");
    Object.defineProperty(handle, "noteToolObservation", {
      configurable: true,
      get() { throw new Error("synthetic getter failure"); },
    });
    assert.doesNotThrow(() => callback(observation));
    Object.defineProperty(handle, "noteToolObservation", {
      configurable: true,
      value: () => { throw new Error("synthetic sink failure"); },
    });
    assert.doesNotThrow(() => callback(observation));
    const seen: NativeReviewToolObservation[] = [];
    Object.defineProperty(handle, "noteToolObservation", { value: (item: NativeReviewToolObservation) => seen.push(item) });
    callback(observation);
    assert.deepEqual(seen, [observation]);
    assert.deepEqual(handle.activity, [], "private evidence does not increment eligibility");
    assert.deepEqual(harness.observers.get(id)?.hooks, [], "private evidence never enters the observer");

    harness.spawned[0]!.emitExit(0);
    await until(() => handle.disposeCount === 1, "the old lane retired");
    const next = await createClaude(harness);
    const nextSeen: NativeReviewToolObservation[] = [];
    Object.defineProperty(harness.handles[1], "noteToolObservation", { value: (item: NativeReviewToolObservation) => nextSeen.push(item) });
    const newer = { ...observation, toolId: "tool-new" };
    callback(newer);
    assert.deepEqual(seen, [observation]);
    assert.deepEqual(nextSeen, [], "an older launch callback cannot redirect to a live lane");
    reviewSourceFor(harness, next).handlers.onToolObservation!(newer);
    assert.deepEqual(nextSeen, [newer], "the current callback still reaches its own handle");
  });
});

// ---------------------------------------------------------------------------
// Retirement
// ---------------------------------------------------------------------------

test("the child's exit releases the registration, disposes the handle once, and removes the private directory", async () => {
  await withHarness("retire", async (harness) => {
    const id = await createClaude(harness);
    const source = reviewSourceFor(harness, id);
    const dir = reviewDirFor(harness, id);
    const lease = harness.leases[0]!;
    assert.ok(existsSync(dir));
    harness.spawned[0]!.emitExit(0);
    await until(() => source.releaseCount === 1, "the review registration was released");
    assert.equal(harness.handles[0]!.disposeCount, 1, "the coordinator was disposed exactly once");
    await until(() => !existsSync(dir), "the private directory went after disposal settled");
    harness.spawned[0]!.emitExit(0);
    await settleMany();
    assert.equal(source.releaseCount, 1, "retirement is idempotent");
    assert.equal(harness.handles[0]!.disposeCount, 1, "and so is the disposal");
    assert.equal(lease.cleanupCount, 1, "the staged review plugin directory is released once, with the other artifacts");
  });
});

test("a slow coordinator keeps manager disposal waiting, and its directory survives until it settles", async () => {
  await withHarness("slow-dispose", async (harness) => {
    const id = await createClaude(harness);
    const handle = harness.handles[0]!;
    const dir = reviewDirFor(harness, id);
    let release: () => void = () => undefined;
    handle.disposeGate = new Promise<void>((resolve) => { release = resolve; });
    harness.spawned[0]!.emitExit(0);
    await until(() => handle.disposeCount === 1, "disposal started");
    await settleMany();
    assert.ok(existsSync(dir), "the directory survives while the coordinator is still disposing");
    let disposed = false;
    const disposal = harness.manager.dispose().then(() => { disposed = true; });
    await settleMany(6);
    assert.equal(disposed, false, "manager disposal does not report done past an outstanding lane disposal");
    release();
    await disposal;
    await until(() => !existsSync(dir), "the directory goes once the coordinator settled");
  });
});

// ---------------------------------------------------------------------------
// Degradation: every failure means only "no review lane"
// ---------------------------------------------------------------------------

test("a factory that answers undefined (the host's toggle is off) registers nothing and adds no launch field", async () => {
  await withHarness("toggle-off", async (harness) => {
    const id = await createClaude(harness);
    assert.equal(harness.creates.length, 1, "the factory WAS consulted — it is the host that declined");
    assert.equal(harness.registrar.reviewSources.length, 0);
    assert.equal(harness.providerCalls[0]!.nativeReview, undefined, "the launch request is exactly the request it always was");
    assert.equal(harness.leases.length, 0);
    assert.equal(existsSync(reviewDirFor(harness, id)), false, "the directory this call made went back with the refusal");
    // The row itself is a normal, observed, running row.
    assert.ok(harness.observers.get(id) !== undefined);
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "SessionStart", session_id: "s-1" }));
    assert.equal(harness.observers.get(id)!.hooks.length, 1, "the status source still observes this row");
  }, { create: "undefined" });
});

test("a throwing factory, a throwing review registrar, and a foreign registration all leave the row intact", async () => {
  for (const mode of ["factory", "registrar", "foreign", "no-bootstrap"] as const) {
    const harness = makeHarness(`degrade-${mode}`, { create: mode === "factory" ? "throw" : "handle" });
    try {
      if (mode === "registrar") harness.registrar.reviewMode = "throw";
      if (mode === "foreign") harness.registrar.reviewMode = "foreign";
      if (mode === "no-bootstrap") harness.registrar.reviewMode = "no-bootstrap";
      const id = await createClaude(harness);
      assert.equal(harness.providerCalls[0]!.nativeReview, undefined, `${mode}: no review field reached the provider`);
      assert.ok(harness.spawned.length === 1, `${mode}: the row still spawned its child`);
      assert.ok(harness.observers.get(id) !== undefined, `${mode}: the status source is still armed`);
      harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "SessionStart", session_id: "s-1" }));
      assert.equal(harness.observers.get(id)!.hooks.length, 1, `${mode}: observation still lands`);
      if (mode === "registrar") {
        assert.equal(harness.handles.length, 1);
        await until(() => harness.handles[0]!.disposeCount === 1, `${mode}: the created handle was disposed`);
        assert.equal(existsSync(reviewDirFor(harness, id)), false, `${mode}: its directory went with it`);
      }
    } finally {
      await disposeInstanceManager(harness.manager);
      rmSync(harness.root, { recursive: true, force: true });
    }
  }
});

test("a refused private directory means no lane, and every other row behavior is unchanged", async () => {
  await withHarness("bad-dir", async (harness) => {
    const id = await createClaude(harness);
    assert.equal(harness.creates.length, 0, "the factory is never consulted without a usable directory");
    assert.equal(harness.handles.length, 0);
    assert.equal(harness.registrar.reviewSources.length, 0);
    assert.equal(harness.providerCalls[0]!.nativeReview, undefined);
    assert.ok(harness.spawned.length === 1, "the row still spawned");
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "SessionStart", session_id: "s-1" }));
    assert.equal(harness.observers.get(id)!.hooks.length, 1, "observation still lands");
  }, { breakDirectory: true });
});

test("a review preparation the provider declined drops ONLY the lane: status, launch, and lease all stand", async () => {
  await withHarness("prep-declined", async (harness) => {
    harness.reviewOutcome = "unavailable";
    const id = await createClaude(harness);
    const source = reviewSourceFor(harness, id);
    await until(() => source.releaseCount === 1, "the lane was dropped at the launch outcome");
    assert.equal(harness.handles[0]!.disposeCount, 1, "its coordinator was disposed");
    await until(() => !existsSync(reviewDirFor(harness, id)), "and its private directory removed");
    // The status run is NOT retired: the observer still receives authenticated events.
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "Stop", session_id: "s-1" }));
    assert.equal(harness.observers.get(id)!.hooks.length, 1, "the status source survived the declined review lane");
    assert.equal(harness.handles[0]!.requests.length, 0, "and no later request reaches the dead coordinator");
    assert.ok(harness.spawned[0] !== undefined && !harness.spawned[0]!.exited, "the child is untouched");
  });
});

test("a provider silent about a lane this manager armed drops the lane the same way", async () => {
  await withHarness("prep-silent", async (harness) => {
    harness.reviewOutcome = "silent";
    const id = await createClaude(harness);
    await until(() => reviewSourceFor(harness, id).releaseCount === 1, "the lane was dropped");
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "Stop", session_id: "s-1" }));
    assert.equal(harness.observers.get(id)!.hooks.length, 1, "the status source survived");
  });
});

// ---------------------------------------------------------------------------
// Root tool activity
// ---------------------------------------------------------------------------

test("root Claude post-tool activity is noted as unclassified activity; child scope is not", async () => {
  await withHarness("activity", async (harness) => {
    const id = await createClaude(harness);
    const handle = harness.handles[0]!;
    const onEvent = harness.registrar.hookHandlers.get(id)!.onEvent.bind(harness.registrar.hookHandlers.get(id)!);
    onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Read" }));
    onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Edit" }));
    onEvent(hook({ hook_event_name: "PostToolUseFailure", session_id: "s-1", tool_name: "Bash" }));
    onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "mcp__server__thing" }));
    onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "SomeNewTool" }));
    // Not root, not a post-tool event, or missing a usable name or session: never noted.
    onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Read", agent_id: "child-1" }));
    onEvent(hook({ hook_event_name: "PreToolUse", session_id: "s-1", tool_name: "Read" }));
    onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1" }));
    onEvent(hook({ hook_event_name: "PostToolUse", tool_name: "Read" }));
    // #754: every root call is activity only, with no read-only classification.
    // #1414: it carries the completion the provider's own event reported.
    assert.deepEqual(handle.activity, [
      { sessionId: "s-1", toolName: "Read", completion: "succeeded" },
      { sessionId: "s-1", toolName: "Edit", completion: "succeeded" },
      { sessionId: "s-1", toolName: "Bash", completion: "failed" },
      { sessionId: "s-1", toolName: "mcp__server__thing", completion: "succeeded" },
      { sessionId: "s-1", toolName: "SomeNewTool", completion: "succeeded" },
    ]);
  });
});

test("a throwing activity note cannot disturb the row, its delivery, or its observer", async () => {
  await withHarness("activity-throws", async (harness) => {
    const id = await createClaude(harness);
    const handle = harness.handles[0]!;
    handle.noteToolActivity = () => { throw new Error("synthetic coordinator failure"); };
    const observer = harness.observers.get(id)!;
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Read" }));
    assert.equal(observer.hooks.length, 1, "the observer still received the event");
    assert.ok(harness.spawned[0] !== undefined && !harness.spawned[0]!.exited, "the row is unaffected");
  });
});

test("a row without a lane notes nothing and observes everything it always did", async () => {
  await withHarness("activity-no-lane", async (harness) => {
    const id = await createClaude(harness);
    harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Read" }));
    assert.equal(harness.handles.length, 0);
    assert.equal(harness.observers.get(id)!.hooks.length, 1);
  }, { create: "undefined" });
});

// ---------------------------------------------------------------------------
// #1219: owner-private live review hook facts
// ---------------------------------------------------------------------------

/** A prepared review outcome on the owned Codex backend config route, with a usable lease. */
function codexPreparedReview(backend: NativeCliBackend, request: NativeCliLaunchRequest): object {
  if (backend !== "codex" || request.nativeReview === undefined) return {};
  return { nativeReview: {
    review: "prepared", backend: "codex", route: "codex-owned-backend-config", args: [], environment: {},
    lease: { cleanup: () => Promise.resolve({ removed: [], preserved: [] }) },
  } };
}

test("#1219 live review hook facts: prepared Claude and Codex runs, no Pi row, frozen and label-free", async () => {
  await withHarness("hooks-prepared", async (harness) => {
    assert.deepEqual(harness.manager.nativeReviewHooks(), [], "no live row, no fact");
    await createClaude(harness);
    await harness.manager.create({ workspace: harness.workspace } as CreateInstanceOptions);
    await createCodex(harness);
    assert.equal(harness.manager.list().length, 3);
    assert.ok(harness.manager.list().every((row) => row.lifecycle === "alive"), "every row is running, the Pi row included");
    const facts = harness.manager.nativeReviewHooks();
    assert.deepEqual(facts, [{ backend: "claude", prepared: true, observed: false }, { backend: "codex", prepared: true, observed: false }]);
    assert.ok(Object.isFrozen(facts) && facts.every((fact) => Object.isFrozen(fact)));
    assert.ok(facts.every((fact) => Object.keys(fact).sort().join() === "backend,observed,prepared"), "no id, label, or path rides along");
  }, { descriptor: codexPreparedReview });
});

test("#1219 a prepared lane is observed only once its own authenticated review request arrives, not by staging, tools, or status", async () => {
  await withHarness("hooks-observed", async (harness) => {
    const claude = await createClaude(harness);
    const codex = await createCodex(harness);
    // Prepared but unconfirmed: the provider staged the hook (it may still be waiting on
    // provider trust), and ordinary status and tool activity of the row keeps arriving.
    harness.registrar.hookHandlers.get(claude)!.onEvent(hook({ hook_event_name: "SessionStart", session_id: "s-1" }));
    harness.registrar.hookHandlers.get(claude)!.onEvent(hook({
      hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Read",
    }));
    assert.equal(harness.handles[0]!.activity.length, 1, "the lane saw tool activity");
    assert.deepEqual(harness.manager.nativeReviewHooks(), [
      { backend: "claude", prepared: true, observed: false }, { backend: "codex", prepared: true, observed: false },
    ], "staging, status, and tool activity never make a hook observed");

    const claudeRequest: NativeReviewRequest = { backend: "claude", event: "Stop", sessionId: "s-1" };
    await reviewSourceFor(harness, claude).handlers.onReviewRequest(claudeRequest, new AbortController().signal);
    assert.equal(harness.handles[0]!.requests.length, 1);
    assert.deepEqual(harness.manager.nativeReviewHooks(), [
      { backend: "claude", prepared: true, observed: true }, { backend: "codex", prepared: true, observed: false },
    ], "only the row whose own lane received a request is observed");

    const codexRequest = { backend: "codex", event: "Stop", sessionId: "thread-1", turnId: "turn-1" } as NativeReviewRequest;
    await reviewSourceFor(harness, codex).handlers.onReviewRequest(codexRequest, new AbortController().signal);
    assert.deepEqual(harness.manager.nativeReviewHooks(), [
      { backend: "claude", prepared: true, observed: true }, { backend: "codex", prepared: true, observed: true },
    ]);
  }, { descriptor: codexPreparedReview });
});

test("#1219 a stale request on a retired run's lane observes nothing for the live row", async () => {
  await withHarness("hooks-stale", async (harness) => {
    const first = await createClaude(harness);
    const stale = reviewSourceFor(harness, first);
    harness.spawned[0]!.emitExit(0);
    await until(() => harness.handles[0]!.disposeCount === 1, "the first run's lane retired");
    await createClaude(harness);
    const request: NativeReviewRequest = { backend: "claude", event: "Stop", sessionId: "s-1" };
    await assert.rejects(() => stale.handlers.onReviewRequest(request, new AbortController().signal), /native review lane is retired/);
    assert.deepEqual(harness.manager.nativeReviewHooks(), [{ backend: "claude", prepared: true, observed: false }],
      "the retired lane's refused request never confirms the live run's hook");
  });
});

test("#1219 a registered lane without this launch's own backend receipt is not prepared", async () => {
  // The harness provider answers every backend with the Claude plugin-dir route, so the
  // Codex lane is armed and registered but its launch never prepared the Codex route.
  await withHarness("hooks-registered-only", async (harness) => {
    const id = await createCodex(harness);
    assert.equal(reviewSourceFor(harness, id).releaseCount, 0, "the lane is still registered");
    assert.deepEqual(harness.manager.nativeReviewHooks(), [{ backend: "codex", prepared: false, observed: false }]);
    const request: NativeReviewRequest = { backend: "codex", event: "Stop", sessionId: "thread-1", turnId: "turn-1" } as NativeReviewRequest;
    await reviewSourceFor(harness, id).handlers.onReviewRequest(request, new AbortController().signal);
    assert.deepEqual(harness.manager.nativeReviewHooks(), [{ backend: "codex", prepared: false, observed: false }],
      "a request on an unprepared lane never makes it observed");
  });
});

test("#1219 a declined, silent, toggled-off, or unconfigured lane is a live but unprepared fact", async () => {
  for (const [label, options] of [
    ["unavailable", { reviewOutcome: "unavailable" }],
    ["silent", { reviewOutcome: "silent" }],
    ["toggle-off", { create: "undefined" }],
    ["no-lane-option", { reviewLane: "off" }],
  ] as const satisfies readonly (readonly [string, HarnessOptions])[]) {
    await withHarness(`hooks-${label}`, async (harness) => {
      await createClaude(harness);
      await createCodex(harness);
      await settleMany();
      assert.deepEqual(harness.manager.nativeReviewHooks(), [
        { backend: "claude", prepared: false, observed: false }, { backend: "codex", prepared: false, observed: false },
      ], `${label}: each live row reports a fact, and no fact claims a prepared hook`);
    }, "reviewOutcome" in options ? options : { ...options, descriptor: codexPreparedReview });
  }
});

test("#1219 an exited or stopped child contributes no fact; a starting row contributes none until it runs", async () => {
  await withHarness("hooks-exited", async (harness) => {
    const first = await createClaude(harness);
    await createCodex(harness);
    assert.equal(harness.manager.nativeReviewHooks().length, 2);
    harness.spawned[0]!.emitExit(0);
    assert.deepEqual(harness.manager.nativeReviewHooks(), [{ backend: "codex", prepared: true, observed: false }],
      "the exited Claude row's retained record is not a live hosted session");
    assert.equal(harness.manager.list().find((row) => row.id === first)?.lifecycle, "exited");
    const second = harness.manager.list().find((row) => row.id !== first)!.id;
    await harness.manager.stop(second, { confirmed: true });
    assert.deepEqual(harness.manager.nativeReviewHooks(), []);
  }, { descriptor: codexPreparedReview });

  await withHarness("hooks-starting", async (harness) => {
    const created = createClaude(harness);
    await until(() => harness.gatedCalls === 1, "the provider to be invoked");
    assert.deepEqual(harness.manager.nativeReviewHooks(), [], "a row still preparing its launch is not running");
    harness.releaseGated();
    await created;
    assert.deepEqual(harness.manager.nativeReviewHooks(), [{ backend: "claude", prepared: true, observed: false }]);
  }, { gateProvider: true });
});

test("#1219 an attached Claude job is prepared only by its verified route's own review receipt", async () => {
  const launchId = "cd".repeat(16);
  for (const reviewPrepared of [true, undefined]) {
    await withHarness(`hooks-attached-${String(reviewPrepared)}`, async (harness) => {
      await harness.manager.create({
        workspace: harness.workspace, backend: "claude", nativeResumeConversationId: UUID_A, claudeAttachLaunchId: launchId,
      } as CreateInstanceOptions);
      assert.equal(harness.registrar.reviewSources.length, 1, "the reattached run armed its lane either way");
      assert.deepEqual(harness.manager.nativeReviewHooks(), [{ backend: "claude", prepared: reviewPrepared === true, observed: false }]);
    }, {
      descriptor: () => ({ claudeAttachRouting: {
        launchId, conversationId: UUID_A, attached: true,
        ...(reviewPrepared === undefined ? {} : { reviewPrepared }),
        refresh: async () => undefined, publish: async () => true,
      } }),
      manager: {
        claudeAttachSlot: () => "slot-1",
        nativeMcpLane: {
          registrar: {
            registerNativeMcpSource: (instanceId, backend) => ({
              bootstrap: {
                version: 1, type: "native_mcp_bootstrap", socketPath: `/synthetic/native-mcp/${instanceId}.sock`,
                generation: randomUUID(), instanceId, backend, token: randomBytes(32).toString("hex"),
              },
              release: () => undefined,
              liveConnection: () => undefined,
            }),
          },
          serverName: `pi_review_gate_${"c3".repeat(16)}`,
          delegate: { listTools: async () => [], callTool: async () => { throw new Error("unused"); } },
          claudeContinuity: true,
        },
      },
    });
  }
});

// ---------------------------------------------------------------------------
// The private directory is owned by identity, never by its name
// ---------------------------------------------------------------------------

test("a checkpoint directory replaced while disposal is pending is preserved, not deleted", async () => {
  await withHarness("replaced-leaf", async (harness) => {
    const id = await createClaude(harness);
    const handle = harness.handles[0]!;
    const dir = reviewDirFor(harness, id);
    const marker = join(dir, "coordinator-checkpoint.json");
    writeFileSync(marker, "{}\n", "utf8");
    let release: () => void = () => undefined;
    handle.disposeGate = new Promise<void>((resolve) => { release = resolve; });

    harness.spawned[0]!.emitExit(0);
    await until(() => handle.disposeCount === 1, "disposal started");
    // Somebody else's directory now stands at this name, with a different inode. The
    // name is the same; the directory is not the one this manager created.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    const replacement = join(dir, "not-the-lanes-file");
    writeFileSync(replacement, "someone else's\n", "utf8");

    release();
    await until(() => existsSync(replacement) && handle.disposeCount === 1, "disposal settled");
    await settleMany(6);
    assert.ok(existsSync(replacement), "a replacement this manager never made is preserved, not removed");
    assert.equal(existsSync(marker), false, "the lane's own file was gone before the replacement anyway");
  });
});

test("a symlinked checkpoint parent is never deleted through, and its target survives", async () => {
  await withHarness("symlink-parent", async (harness) => {
    const id = await createClaude(harness);
    const handle = harness.handles[0]!;
    const dir = reviewDirFor(harness, id);
    const leafName = basename(dir);
    // The tree OUTSIDE this lane, holding a directory with the lane's own leaf name:
    // the exact shape that turns a name-only recursive delete into destroying
    // somebody else's files.
    const elsewhere = join(harness.root, "outside-target");
    const imposter = join(elsewhere, leafName);
    mkdirSync(imposter, { recursive: true });
    const outsideFile = join(imposter, "priceless.json");
    writeFileSync(outsideFile, "not yours\n", "utf8");

    let release: () => void = () => undefined;
    handle.disposeGate = new Promise<void>((resolve) => { release = resolve; });
    harness.spawned[0]!.emitExit(0);
    await until(() => handle.disposeCount === 1, "disposal started");

    // Replace the shared parent with a symlink to that outside tree, so the recorded
    // leaf path now resolves — by following the symlink — into files this manager
    // never created.
    rmSync(join(harness.agentDir, "session-host", "native-review"), { recursive: true, force: true });
    symlinkSync(
      elsewhere,
      join(harness.agentDir, "session-host", "native-review"),
      process.platform === "win32" ? "junction" : "dir",
    );

    release();
    await settleMany(10);
    assert.ok(existsSync(outsideFile), "a symlinked ancestor never turns this removal into a delete outside the lane");
    assert.ok(existsSync(imposter), "and the imposter directory itself is untouched");
  });
});

test("an existing world-readable checkpoint parent is used as it is: the lane arms and the mode is untouched", async () => {
  const harness = makeHarness("foreign-mode-parent");
  try {
    // A pre-existing `native-review` this manager did not create, with group and
    // world access. Permissions are never a reason to refuse, and an existing
    // directory is never repaired either.
    const root = join(harness.agentDir, "session-host", "native-review");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    const id = await createClaude(harness);
    assert.equal(harness.creates.length, 1, "the factory is consulted");
    assert.equal(harness.registrar.reviewSources.length, 1);
    assert.ok(harness.providerCalls[0]!.nativeReview !== undefined, "the launch carries the review option");
    assert.ok(existsSync(reviewDirFor(harness, id)), "the lane's own leaf was created inside the existing parent");
    if (process.platform !== "win32") {
      assert.equal(statSync(root).mode & 0o777, 0o755, "the existing parent's mode is left exactly as it was");
      assert.equal(statSync(reviewDirFor(harness, id)).mode & 0o777, 0o700, "while the lane's own leaf is created private");
    }
    await disposeInstanceManager(harness.manager);
    assert.equal(existsSync(reviewDirFor(harness, id)), false, "and the leaf goes with the row");
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A late provider fulfillment still owns what it staged
// ---------------------------------------------------------------------------

test("a provider that answers after shutdown has its review plugin directory released and never spawns", async () => {
  await withHarness("late-fulfillment", async (harness) => {
    const created = harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => harness.gatedCalls === 1, "the provider to be invoked");
    assert.ok(harness.providerCalls[0]!.nativeReview !== undefined, "this launch asked for a review lane");
    assert.equal(harness.leases.length, 1, "the preparation already staged its plugin directory");
    const lease = harness.leases[0]!;

    // Shutdown abandons this launch: its lane is retired NOW, long before the
    // provider answers. Adoption may not ask whether the lane is still live.
    await harness.manager.shutdown();
    await created.catch(() => undefined);
    await settleMany();
    assert.equal(lease.cleanupCount, 0, "nothing has arrived to adopt yet");
    assert.equal(harness.spawned.length, 0, "no child of this launch exists");

    harness.releaseGated();
    await settleMany(8);
    assert.equal(lease.cleanupCount, 1, "the late fulfillment's staged files are released exactly once");
    assert.equal(harness.spawned.length, 0, "and they are released without ever spawning a child");
    harness.releaseGated();
    await settleMany();
    assert.equal(lease.cleanupCount, 1, "a second look changes nothing");
  }, { gateProvider: true });
});

// ---------------------------------------------------------------------------
// A registration this manager cannot fully parse is never trusted
// ---------------------------------------------------------------------------

test("a null or malformed review bootstrap degrades to no lane, releasing and disposing cleanly", async () => {
  for (const mode of ["null-bootstrap", "malformed-bootstrap"] as const) {
    const harness = makeHarness(`bad-bootstrap-${mode}`);
    try {
      harness.registrar.reviewMode = mode;
      const id = await createClaude(harness);
      assert.equal(harness.creates.length, 1, `${mode}: the factory ran, then its registration was refused`);
      assert.equal(harness.providerCalls[0]!.nativeReview, undefined, `${mode}: no bootstrap reached the provider`);
      assert.equal(harness.registrar.reviewSources.length, 1, `${mode}: the broker did register, and this manager refused it`);
      const source = harness.registrar.reviewSources[0]!;
      await until(() => source.releaseCount === 1, `${mode}: the refused registration was released`);
      assert.equal(harness.handles[0]!.disposeCount, 1, `${mode}: the handle this run created was disposed`);
      await until(() => !existsSync(reviewDirFor(harness, id)), `${mode}: and its private directory removed`);
      assert.ok(harness.spawned.length === 1, `${mode}: the row still launched`);
      harness.registrar.hookHandlers.get(id)!.onEvent(hook({ hook_event_name: "SessionStart", session_id: "s-1" }));
      assert.equal(harness.observers.get(id)!.hooks.length, 1, `${mode}: observation still lands`);
    } finally {
      await disposeInstanceManager(harness.manager);
      rmSync(harness.root, { recursive: true, force: true });
    }
  }
});

test("the validated bootstrap is read from the foreign registration exactly once", async () => {
  await withHarness("single-read", async (harness) => {
    let reads = 0;
    let issued: NativeReviewBootstrap | undefined;
    // The registration is a foreign object, so this manager reads it once, validates
    // what it read, and never reaches back through a getter it has no idea about.
    harness.registrar.registerNativeReviewSource = (instanceId: string, backend: NativeCliBackend) => {
      const bootstrap: NativeReviewBootstrap = {
        version: 1,
        socketPath: `/synthetic/native/${instanceId}.sock`,
        generation: randomUUID(),
        instanceId,
        backend,
        token: randomBytes(32).toString("hex"),
      };
      issued = bootstrap;
      return {
        instanceId,
        backend,
        // Reads are counted, and the SECOND read throws: a manager that reached back
        // through this foreign object on the launch path would fail a launch it had
        // already armed, over a value it had already validated and stored.
        get bootstrap() {
          reads += 1;
          if (reads > 1) throw new Error("the registration changed after arming");
          return bootstrap;
        },
        release: () => undefined,
      };
    };
    await createClaude(harness);
    const launch = harness.providerCalls.find((call) => call.nativeReview !== undefined)!;
    assert.ok(launch.nativeReview !== undefined, "the launch still carries its review lane");
    assert.deepEqual(launch.nativeReview!.bootstrap, issued, "carrying the copy this manager validated");
    assert.equal(reads, 1, "the foreign registration was read exactly once, not again on the launch path");
  });
});

test("an agent directory moved and replaced by a link is never deleted through", async () => {
  await withHarness("moved-agent-dir", async (harness) => {
    const id = await createClaude(harness);
    const handle = harness.handles[0]!;
    const dir = reviewDirFor(harness, id);
    const laneLeaf = basename(dir);
    const originalAgentDir = harness.agentDir;
    const moved = join(harness.root, "moved-agent");
    // Something precious inside the operator's own Pi directory, to make "we deleted
    // through a link" an observable catastrophe rather than a silent one.
    writeFileSync(join(originalAgentDir, "credentials.json"), "the operator's own\n", "utf8");

    let release: () => void = () => undefined;
    handle.disposeGate = new Promise<void>((resolve) => { release = resolve; });
    harness.spawned[0]!.emitExit(0);
    await until(() => handle.disposeCount === 1, "disposal started");

    // The whole Pi directory was relocated: the tree now lives somewhere else and a
    // LINK stands where it used to be. Every directory inside that link kept its inode,
    // so a chain recorded below the agent directory still matches perfectly — which is
    // precisely why the chain has to start at the agent directory itself.
    renameSync(originalAgentDir, moved);
    symlinkSync(moved, originalAgentDir, process.platform === "win32" ? "junction" : "dir");

    release();
    await until(() => handle.disposeCount === 1, "disposal finished");

    assert.ok(existsSync(join(moved, "credentials.json")),
      "the operator's own file inside the moved tree survives an unprovable chain");
    assert.ok(existsSync(join(moved, "session-host", "native-review", laneLeaf)),
      "an unprovable chain removes nothing at all, even inside a directory this lane made");
    assert.equal(handle.disposeCount, 1, "the lane was still disposed exactly once");
    assert.equal(harness.registrar.reviewSources.length, 1, "and this row's review source is still the only one");
    await disposeInstanceManager(harness.manager);
  });
});

test("a group-writable agent directory still arms a review lane: permissions are never a refusal", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX mode bits");
    return;
  }
  await withHarness("agent-dir-group-writable", async (harness) => {
    chmodSync(harness.agentDir, 0o775);
    const id = await createClaude(harness);
    assert.equal(harness.handles.length, 1, "the lane armed");
    const request = harness.providerCalls.find((call) => call.nativeHook !== undefined)!;
    assert.ok(request.nativeReview !== undefined, "the launch carries the review option");
    assert.ok(existsSync(reviewDirFor(harness, id)), "the lane's own directory was made");
    assert.equal(statSync(harness.agentDir).mode & 0o777, 0o775, "Pi's agent directory is left exactly as it was");
    assert.equal(harness.spawned.length, 1, "the row launched normally");
    await disposeInstanceManager(harness.manager);
    assert.equal(existsSync(reviewDirFor(harness, id)), false, "and cleanup still removes the lane's directory");
  });
});

// ---------------------------------------------------------------------------
// A returned coordinator is as foreign as anything else the host injects
// ---------------------------------------------------------------------------

test("a coordinator whose method getter throws degrades to no lane, disposed once, checkpoint removed after it settles", async () => {
  await withHarness("throwing-accessor", async (harness) => {
    let checkpointDir = "";
    const handle = {
      disposeCount: 0,
      // Reading a method off the returned object is not a safe operation: a class
      // instance or a proxy can expose any of these as a throwing getter, and this
      // read happens AFTER the lane's private checkpoint directory was already made.
      get onReviewRequest(): never {
        throw new Error("synthetic accessor failure");
      },
      noteToolActivity: () => undefined,
      dispose(): Promise<void> {
        handle.disposeCount += 1;
        return gate;
      },
    };
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    harness.setCreate((input) => {
      checkpointDir = input.checkpointAgentDir;
      return handle as unknown as NativeReviewCoordinatorHandle;
    });

    const id = await createClaude(harness);
    const request = harness.providerCalls.find((call) => call.nativeHook !== undefined)!;

    assert.notEqual(checkpointDir, "", "the checkpoint was created before the handle was ever read");
    assert.equal(harness.spawned.length, 1, "the row launched normally");
    assert.equal(request.nativeHook !== undefined, true, "and it still observes status");
    assert.equal(request.nativeReview, undefined, "the launch carries no review option");
    assert.equal(harness.registrar.reviewSources.length, 0, "no review source was ever registered");
    assert.equal(handle.disposeCount, 1, "the unusable coordinator was disposed exactly once");
    assert.ok(existsSync(checkpointDir),
      "the checkpoint is still there while disposal has not settled — removal is tracked, not immediate");

    releaseGate();
    await until(() => !existsSync(checkpointDir), "the checkpoint goes only after disposal settles");
    assert.equal(handle.disposeCount, 1, "and never a second time");
    assert.equal(harness.manager === undefined, false, "the row is untouched by its lane's failure");
    void id;
  });
});

// ---------------------------------------------------------------------------
// Extended ACLs granting other principals write access are never a refusal
// ---------------------------------------------------------------------------

const ACL_SKIP = process.platform === "darwin"
  ? false
  : "extended-ACL fixtures require a macOS host, the one ACL dialect this policy parses";

function applyAclEntry(target: string, entry: string): void {
  execFileSync("/bin/chmod", ["+a", entry, target], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function aclListing(target: string): string {
  return execFileSync("/bin/ls", ["-lde", target], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
}

test("an agent directory whose ACL grants another principal write rights still arms a review lane", { skip: ACL_SKIP }, async () => {
  await withHarness("agent-dir-acl-grant", async (harness) => {
    // The mode stays exactly 0755: the mode bits go on saying nothing has changed.
    // Only the ACL knows that another principal may now create and delete entries.
    applyAclEntry(harness.agentDir, "group:everyone allow add_file,delete_child");
    const listing = aclListing(harness.agentDir);
    assert.match(listing, /group:everyone allow .*(add_file|write)/u, "the fixture really applied");
    assert.equal(statSync(harness.agentDir).mode & 0o777, 0o755, "and the mode bits are unchanged");

    const id = await createClaude(harness);
    const request = harness.providerCalls.find((call) => call.nativeHook !== undefined)!;
    assert.equal(harness.handles.length, 1, "the lane armed");
    assert.equal(harness.spawned.length, 1, "the row spawns");
    assert.equal(request.nativeHook !== undefined, true, "and it still observes status");
    assert.ok(request.nativeReview !== undefined, "with the review option on the launch");
    assert.ok(existsSync(reviewDirFor(harness, id)), "and the lane's own directory was made");
    await disposeInstanceManager(harness.manager);
    assert.equal(existsSync(reviewDirFor(harness, id)), false, "cleanup still removes it");
  });
});

// ---------------------------------------------------------------------------
// Windows: a default Codex sandbox install grants its sandbox users Modify on Pi's
// agent directory. That grant must never stop a review lane from arming.
// ---------------------------------------------------------------------------

const WINDOWS_GRANT_SKIP = process.platform === "win32"
  ? false
  : "Windows DACL fixtures require a Windows host";

/** An inheritable Modify grant for Authenticated Users, the shape of a Codex sandbox grant. */
function grantInheritableModify(target: string): void {
  execFileSync("icacls", [target, "/grant", "*S-1-5-11:(OI)(CI)M"], {
    timeout: 30_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

test("an agent directory carrying a sandbox-style Modify grant still arms Claude and Codex review lanes", { skip: WINDOWS_GRANT_SKIP }, async () => {
  await withHarness("agent-dir-windows-grant", async (harness) => {
    grantInheritableModify(harness.agentDir);
    const claude = await createClaude(harness);
    const codex = await createCodex(harness);
    assert.equal(harness.creates.length, 2, "the factory is consulted for both rows");
    assert.ok(harness.providerCalls.every((call) => call.nativeReview !== undefined),
      "both launches carry the review option");
    const codexOption = harness.providerCalls[1]!.nativeReview as { codexHookDirectory?: string } | undefined;
    assert.ok(typeof codexOption?.codexHookDirectory === "string", "the Codex row has its stable hook directory");
    assert.ok(existsSync(reviewDirFor(harness, claude)), "the Claude lane's directory was made");
    assert.ok(existsSync(reviewDirFor(harness, codex)), "the Codex lane's directory was made");
    await disposeInstanceManager(harness.manager);
    assert.equal(existsSync(reviewDirFor(harness, claude)), false, "cleanup still removes the Claude lane's directory");
    assert.equal(existsSync(reviewDirFor(harness, codex)), false, "and the Codex lane's");
  });
});
