/**
 * Focused coverage for the non-blocking per-launch review checkpoint creation
 * on Windows (issue #1055).
 *
 * EVIDENCE SCOPE: synthetic PTYs, a fake broker registrar, a fake review
 * coordinator factory, and — the point of this file — an injected asynchronous
 * state-directory creator installed on the shared `scripts/session-host-state-
 * directory.cjs` module before the compiled wrappers' lazy loader first reads
 * it. No PowerShell ever runs here: every Windows-directory creation these
 * cases exercise goes through the injected async seam, which also lets a test
 * hold a creation open and observe the host across that await. The real async
 * creator's outcome parity and kill behavior are proven in
 * `session-host-storage-protection.test.ts`.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";

// Install the asynchronous-creator seam BEFORE the compiled modules below ever
// consult it. The roster-store wrapper loads the shared creator lazily, on the
// first creation call, which is always inside a test, never at import time.
// The default delegate creates the directory and claims protection, so even a
// Windows host never spawns PowerShell in this file; individual cases replace
// the delegate or gate it behind a delay.
type Creation = { outcome: string; reason?: string };
const stateDirectoryModule = require(path.join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectoryAsync: (target: string, probe?: Record<string, unknown>) => Promise<unknown>;
};
let asyncCalls: string[] = [];
let asyncOverride: ((target: string) => Promise<Creation>) | undefined;
let asyncGate: ((target: string) => Promise<void>) | undefined;
stateDirectoryModule.createPrivateStateDirectoryAsync = async (target: string): Promise<unknown> => {
  asyncCalls.push(target);
  if (asyncOverride !== undefined) return asyncOverride(target);
  if (asyncGate !== undefined) await asyncGate(target);
  try {
    mkdirSync(target, { mode: 0o700 });
  } catch {
    // The delegate stands in for the real creator; an existing entry is not a
    // case any test here relies on being refused through this seam.
  }
  return { outcome: "created-protected" };
};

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
import type {
  NativeHookSourceHandlers,
  NativeReviewRegistration,
  NativeReviewSourceHandlers,
} from "../src/session-host/broker";
import type { NativeReviewBootstrap } from "../src/session-host/native-review-hook-protocol";
import type { NativeHookBootstrap, NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { OwnedArtifactNamespace } from "../src/session-host/native-hook-launch-prep";
import { prepareNativeReviewHookLaunch } from "../src/session-host/native-review-hook-launch-prep";
import * as workspaceClone from "../src/session-host/workspace-clone";

const IS_WIN32 = process.platform === "win32";

function resetSeam(): void {
  asyncCalls = [];
  asyncOverride = undefined;
  asyncGate = undefined;
}

// ---------------------------------------------------------------- harness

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
        token: randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, ""),
        instanceId,
        generation: randomUUID(),
      },
      release: () => undefined,
    };
  }
}

class SpyObserver implements NativeStatusObserver {
  disposed = false;
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(_event: NativeHookEvent): void { /* unused */ }
  acceptFailure(): void { /* unused */ }
  dispose(): void { this.disposed = true; }
}

class SpyReviewHandle implements NativeReviewCoordinatorHandle {
  disposeCount = 0;
  /** When set, `dispose()` waits on this gate, so the test drives the settle order. */
  disposeGate: Promise<void> | undefined;
  async onReviewRequest(): Promise<{ action: "allow" }> { return { action: "allow" }; }
  noteToolActivity(): void { /* unused */ }
  async dispose(): Promise<void> {
    this.disposeCount += 1;
    if (this.disposeGate !== undefined) await this.disposeGate;
  }
}

class FakeBrokerRegistrar {
  readonly hookHandlers = new Map<string, NativeHookSourceHandlers>();
  readonly reviewSources: { instanceId: string; backend: NativeCliBackend }[] = [];

  registerNativeHookSource(instanceId: string, backend: NativeCliBackend, handlers: NativeHookSourceHandlers) {
    this.hookHandlers.set(instanceId, handlers);
    const bootstrap: NativeHookBootstrap = {
      version: 1,
      socketPath: `/synthetic/native/${instanceId}.sock`,
      generation: randomUUID(),
      instanceId,
      backend,
      token: randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, ""),
    };
    return { bootstrap, release: () => undefined };
  }

  registerNativeReviewSource(
    instanceId: string,
    backend: NativeCliBackend,
    _handlers: NativeReviewSourceHandlers,
  ): NativeReviewRegistration {
    this.reviewSources.push({ instanceId, backend });
    const bootstrap: NativeReviewBootstrap = {
      version: 1,
      socketPath: `/synthetic/native/${instanceId}.sock`,
      generation: randomUUID(),
      instanceId,
      backend,
      token: randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, ""),
    };
    return { bootstrap, release: () => undefined };
  }
}

interface Harness {
  root: string;
  agentDir: string;
  stateDir: string;
  workspace: string;
  manager: InstanceManager;
  registrar: FakeBrokerRegistrar;
  spawned: SpyPty[];
  providerCalls: NativeCliLaunchRequest[];
  creates: { rowId: string; backend: NativeCliBackend; checkpointAgentDir: string }[];
  handles: SpyReviewHandle[];
  setObserverFactoryThrows(next: boolean): void;
  setReviewDisposeGate(gate: Promise<void> | undefined): void;
  removeRoot(): void;
}

interface HarnessOptions {
  /** The lane's `native-review` root is a symlink standing where a directory must be. */
  breakDirectory?: boolean;
}

function makeHarness(label: string, options: HarnessOptions = {}): Harness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `prg-review-async-${label}-`)));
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
  const stateDir = join(agentDir, "session-host");
  for (const dir of [home, agentDir, stateDir, workspace]) mkdirSync(dir, { recursive: true, mode: 0o755 });
  // The shared state directory is pre-created so the synchronous
  // `ensureHostStateDir` step of the chain takes its cheap existing-object path
  // on every platform; everything under it goes through the async seam.
  if (options.breakDirectory === true) {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(stateDir, "native-review"), IS_WIN32 ? "junction" : "dir");
  }

  const registrar = new FakeBrokerRegistrar();
  const spawned: SpyPty[] = [];
  const providerCalls: NativeCliLaunchRequest[] = [];
  const creates: Harness["creates"] = [];
  const handles: SpyReviewHandle[] = [];
  let observerFactoryThrows = false;
  let reviewDisposeGate: Promise<void> | undefined;

  const provider: NativeCliLaunch = (backend, request) => {
    providerCalls.push({ ...request, env: {} });
    return {
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: home },
      cwd: request.workspace,
      ...(request.nativeReview === undefined
        ? {}
        : {
          nativeReview: {
            review: "prepared",
            backend,
            route: "claude-plugin-dir",
            args: ["--plugin-dir", "/synthetic/plugin"],
            environment: {},
            lease: { root: "/synthetic/review-root", cleanup: async () => ({ removed: [], preserved: [] }) },
          } as NativeCliLaunchDescriptor["nativeReview"],
        }),
    } as NativeCliLaunchDescriptor;
  };

  const reviewCreate: NativeReviewLaneOwner["create"] = (input) => {
    creates.push({ rowId: input.rowId, backend: input.backend, checkpointAgentDir: input.checkpointAgentDir });
    const handle = new SpyReviewHandle();
    handle.disposeGate = reviewDisposeGate;
    handles.push(handle);
    return handle;
  };

  const managerOptions = {
    packageRoot,
    piExecutable,
    statusRegistrar: new RecordingPiRegistrar(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: provider,
    nativeHookRegistrar: registrar,
    nativeStatusObserverFactory: (context: NativeStatusObserverContext) => {
      if (observerFactoryThrows) throw new Error("synthetic observer factory failure");
      return new SpyObserver(context);
    },
    ptyFactory: (descriptor: InstanceSpawnDescriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
    nativeReviewLane: { create: reviewCreate },
    // Present so a confirmed Stop of a row whose Codex launch has produced
    // nothing yet acts on the launch itself; these cases never let a provider
    // answer, so the factory must never run.
    ownedCodexBackendFactory: () => {
      throw new Error("the owned Codex backend factory must never run in these cases");
    },
  } as unknown as InstanceManagerOptions;
  const manager = new InstanceManager(managerOptions);
  return {
    root,
    agentDir,
    stateDir,
    workspace,
    manager,
    registrar,
    spawned,
    providerCalls,
    creates,
    handles,
    setObserverFactoryThrows: (next) => { observerFactoryThrows = next; },
    setReviewDisposeGate: (gate) => { reviewDisposeGate = gate; },
    removeRoot: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function withHarness(
  label: string,
  body: (harness: Harness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  resetSeam();
  const harness = makeHarness(label, options);
  try {
    await body(harness);
  } finally {
    // These synthetic children answer their stop signal with their own exit
    // event, exactly like the cooperative provider children the full-suite
    // cases model: disposal confirms settlement on that exit instead of
    // waiting out the Windows grace window on a handle that never exits.
    for (const pty of harness.spawned) pty.emitExit(0);
    await harness.manager.dispose();
    harness.removeRoot();
    resetSeam();
  }
}

const settle = async (): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); };
const delay = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await settle();
  }
}

function reviewDirFor(harness: Harness, rowId: string): string {
  const digest = createHash("sha256").update(rowId, "utf8").digest("hex");
  return join(harness.stateDir, "native-review", digest);
}

const codexHookDirFor = (harness: Harness): string => join(harness.stateDir, "native-review", "codex-hook");

// ---------------------------------------------------------------------------
// The launch path awaits the checkpoint preparation off the event loop
// ---------------------------------------------------------------------------

test("a delayed checkpoint preparation keeps the host's event loop running and still arms the lane exactly as before", async () => {
  await withHarness("event-loop", async (harness) => {
    let gated = false;
    asyncGate = () => {
      const wait = gated ? Promise.resolve() : delay(300);
      gated = true;
      return wait;
    };
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 10);
    let unrelatedDone = false;
    void delay(40).then(() => { unrelatedDone = true; });
    try {
      const pending = harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
      await until(() => asyncCalls.length >= 1, "the asynchronous creator started");
      assert.ok(harness.manager.list().some((row) => row.lifecycle === "starting"), "the row is posted while its checkpoint is being prepared");
      const ticksAtStart = ticks;
      assert.equal(harness.providerCalls.length, 0, "the provider has not run while the creator is pending");
      const id = await pending;
      assert.ok(ticks > ticksAtStart, "the host's event loop kept ticking while the creator was pending");
      assert.ok(unrelatedDone, "an unrelated promise settled while the creator was pending");
      const leaf = reviewDirFor(harness, id);
      assert.ok(asyncCalls.includes(leaf), "the row's leaf was created through the ASYNC creator");
      assert.ok(asyncCalls.includes(join(harness.stateDir, "native-review")), "the feature root too");
      assert.equal(harness.creates.length, 1, "the factory was consulted once");
      assert.equal(harness.creates[0]!.checkpointAgentDir, leaf, "the armed lane uses the prepared checkpoint");
      assert.ok(existsSync(leaf), "the checkpoint exists before the child does");
      assert.equal(harness.spawned.length, 1, "the row launched normally");
      const request = harness.providerCalls[0]!;
      assert.ok(request.nativeReview !== undefined, "the launch carries the review option");
      assert.equal(request.nativeReview!.bootstrap.instanceId, id);
    } finally {
      clearInterval(ticker);
    }
  });
});

test("a confirmed Stop of the row during the delayed preparation launches nothing and removes the prepared directory", async () => {
  await withHarness("stop-during-delay", async (harness) => {
    let gated = false;
    asyncGate = () => {
      const wait = gated ? Promise.resolve() : delay(400);
      gated = true;
      return wait;
    };
    const pending = harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
    await until(() => asyncCalls.length >= 1, "the asynchronous creator started");
    const row = harness.manager.list().find((candidate) => candidate.lifecycle === "starting");
    assert.ok(row, "the preparing row is posted and starting");
    const stop = await harness.manager.stop(row.id, { confirmed: true });
    assert.deepEqual(stop, { status: "unconfirmed", forced: false }, "the Stop was accepted for this preparing row");
    await pending.then(
      () => undefined,
      () => undefined,
    );
    // The pending creation finished, the preparation handed the checkpoint over,
    // and the re-proved fences ended the launch — before its provider was
    // consulted, and with the prepared directory removed.
    assert.equal(harness.providerCalls.length, 0, "a Stop during the preparation never reaches the provider");
    assert.equal(harness.spawned.length, 0, "and no child of this launch ever exists");
    assert.equal(harness.creates.length, 0, "the factory was never consulted");
    assert.equal(harness.registrar.reviewSources.length, 0, "no review source was ever registered");
    assert.equal(existsSync(reviewDirFor(harness, row.id)), false, "the prepared checkpoint is removed through the identity check");
    assert.ok(existsSync(join(harness.stateDir, "native-review")), "the shared root this launch made stays, as it always did");
    const view = harness.manager.list().find((candidate) => candidate.id === row.id);
    assert.equal(view?.lifecycle, "error", "the row reports its aborted launch");
  });
});

test("a manager shutdown during the delayed preparation launches nothing and removes the prepared directory", async () => {
  resetSeam();
  const harness = makeHarness("shutdown-during-delay");
  try {
    let gated = false;
    asyncGate = () => {
      const wait = gated ? Promise.resolve() : delay(400);
      gated = true;
      return wait;
    };
    const pending = harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => asyncCalls.length >= 1, "the asynchronous creator started");
    const row = harness.manager.list().find((candidate) => candidate.lifecycle === "starting");
    assert.ok(row, "the preparing row is posted and starting");
    await harness.manager.dispose();
    await pending.then(
      () => undefined,
      () => undefined,
    );
    assert.equal(harness.providerCalls.length, 0, "the shutdown ended the launch before its provider");
    assert.equal(harness.spawned.length, 0, "and no child of this launch ever exists");
    assert.equal(existsSync(reviewDirFor(harness, row.id)), false, "the prepared checkpoint was removed");
  } finally {
    harness.removeRoot();
    resetSeam();
  }
});

// ---------------------------------------------------------------------------
// The fences and the leak-proof hold whatever the preparation answered
// ---------------------------------------------------------------------------

test("a Stop during a gated preparation that then fails still launches nothing and arms nothing", async () => {
  await withHarness("stop-during-failing-prep", async (harness) => {
    let first = true;
    asyncOverride = async (target: string) => {
      if (first) {
        first = false;
        await delay(400);
      }
      if (target.includes("native-review") && !target.endsWith("native-review")) return { outcome: "existing" };
      mkdirSync(target, { mode: 0o700 });
      return { outcome: "created-protected" };
    };
    const pending = harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
    await until(() => asyncCalls.length >= 1, "the asynchronous creator started");
    const row = harness.manager.list().find((candidate) => candidate.lifecycle === "starting");
    assert.ok(row, "the preparing row is posted and starting");
    const stop = await harness.manager.stop(row.id, { confirmed: true });
    assert.deepEqual(stop, { status: "unconfirmed", forced: false }, "the Stop was accepted for this preparing row");
    await pending.then(
      () => undefined,
      () => undefined,
    );
    // The failed preparation must not skip the post-await fences: the stopped
    // row arms no status source and never reaches its provider.
    assert.equal(harness.providerCalls.length, 0, "a failed preparation after a Stop still never reaches the provider");
    assert.equal(harness.spawned.length, 0, "no child of this launch ever exists");
    assert.equal(harness.registrar.hookHandlers.size, 0, "no status source is armed for a stopped row");
    assert.equal(harness.registrar.reviewSources.length, 0, "no review source is armed either");
  });
});

test("a shutdown during a gated preparation that then fails still launches nothing and arms nothing", async () => {
  resetSeam();
  const harness = makeHarness("shutdown-during-failing-prep");
  try {
    let first = true;
    asyncOverride = async (target: string) => {
      if (first) {
        first = false;
        await delay(400);
      }
      if (target.includes("native-review") && !target.endsWith("native-review")) return { outcome: "existing" };
      mkdirSync(target, { mode: 0o700 });
      return { outcome: "created-protected" };
    };
    const pending = harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => asyncCalls.length >= 1, "the asynchronous creator started");
    await harness.manager.dispose();
    await pending.then(
      () => undefined,
      () => undefined,
    );
    assert.equal(harness.providerCalls.length, 0, "the shutdown ended even a failed-preparation launch before its provider");
    assert.equal(harness.spawned.length, 0, "and no child of this launch ever exists");
    assert.equal(harness.registrar.hookHandlers.size, 0, "no status source is armed past the shutdown");
  } finally {
    harness.removeRoot();
    resetSeam();
  }
});

test("a clone authorization revoked during the gated preparation leaks no checkpoint and reaches no provider", async (t) => {
  await withHarness("clone-revoke-during-prep", async (harness) => {
    t.mock.method(workspaceClone, "prepareWorkspaceClone", async (_path: string, _request: unknown, _signal: AbortSignal) => ({
      ok: true as const,
      workspace: harness.workspace,
    }));
    let authorized = true;
    let first = true;
    asyncOverride = async (target: string) => {
      if (first) {
        first = false;
        await delay(400);
      }
      try {
        mkdirSync(target, { mode: 0o700 });
      } catch {
        // The seam stands in for the real creator.
      }
      return { outcome: "created-protected" };
    };
    const pending = harness.manager.create(
      { workspace: harness.workspace, backend: "claude", createWorkspace: { clone: { url: "git@host:team/repo" } } } as unknown as CreateInstanceOptions,
      { cloneStillAuthorized: () => authorized },
    );
    await until(() => asyncCalls.length >= 1, "the asynchronous creator started");
    const row = harness.manager.list().find((candidate) => candidate.lifecycle === "starting");
    assert.ok(row, "the preparing clone row is posted and starting");
    // Authorization lapses while the checkpoint preparation is awaited: the
    // next clone fence ends the launch, and the prepared checkpoint goes back.
    authorized = false;
    await pending.then(
      () => undefined,
      () => undefined,
    );
    assert.equal(harness.providerCalls.length, 0, "a revoked clone launch never reaches the provider");
    assert.equal(harness.spawned.length, 0, "and no child of this launch ever exists");
    assert.equal(existsSync(reviewDirFor(harness, row.id)), false, "the prepared checkpoint did not leak past the revoked clone launch");
  });
});

test("a throwing observer factory retires the consumed lane through its tracked disposal, never an immediate removal", async () => {
  await withHarness("observer-throw-tracked-removal", async (harness) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    harness.setReviewDisposeGate(gate);
    harness.setObserverFactoryThrows(true);
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const leaf = reviewDirFor(harness, id);
    assert.equal(harness.creates.length, 1, "the lane armed and consumed the prepared checkpoint");
    assert.equal(harness.handles[0]!.disposeCount, 1, "retiring the run disposed the lane exactly once");
    assert.ok(existsSync(leaf), "the checkpoint stays while the tracked disposal has not settled — the launch path never removes a consumed checkpoint");
    release();
    await until(() => existsSync(leaf) === false, "the checkpoint goes only after the disposal settles");
    assert.equal(harness.handles[0]!.disposeCount, 1, "and never a second disposal");
    assert.equal(harness.spawned.length, 1, "the launch itself proceeded unobserved, exactly as before");
  });
});

// ---------------------------------------------------------------------------
// A failed preparation keeps today's contained decline
// ---------------------------------------------------------------------------

test("a checkpoint chain that cannot be created declines the lane and the launch proceeds without one", async () => {
  await withHarness("broken-root", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => harness.providerCalls.length >= 1, "the provider ran");
    assert.ok(asyncCalls.includes(join(harness.stateDir, "native-review")), "the async creator was consulted for the root");
    assert.equal(harness.creates.length, 0, "the lane declined exactly as the synchronous creation always declined it");
    assert.equal(harness.registrar.reviewSources.length, 0);
    assert.equal(harness.providerCalls[0]!.nativeReview, undefined, "the launch carries no review option");
    assert.equal(harness.spawned.length, 1, "the row still launched");
    void id;
  }, { breakDirectory: true });
});

test("an existing leaf is refused for the exclusive checkpoint, the lane declines, and the launch proceeds", async () => {
  await withHarness("existing-leaf", async (harness) => {
    asyncOverride = async (target: string) => {
      if (target.includes("native-review") && !target.endsWith("native-review")) return { outcome: "existing" };
      mkdirSync(target, { mode: 0o700 });
      return { outcome: "created-protected" };
    };
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => harness.providerCalls.length >= 1, "the provider ran");
    const leaf = reviewDirFor(harness, id);
    assert.ok(asyncCalls.includes(leaf), "the leaf creation went through the async creator");
    assert.equal(existsSync(leaf), false, "a leaf the async creator refused is not adopted and not left behind");
    assert.equal(harness.creates.length, 0, "an `existing` leaf is refused for the exclusive level");
    assert.equal(harness.providerCalls[0]!.nativeReview, undefined, "the launch carries no review option");
    assert.equal(harness.spawned.length, 1, "the row launched with no automatic review, unchanged");
  });
});

test("a prepared checkpoint is the armed lane's directory, and Codex gains its async-prepared hook directory", async () => {
  await withHarness("claude-arm", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    await until(() => harness.creates.length === 1, "the factory was consulted");
    const leaf = reviewDirFor(harness, id);
    assert.equal(harness.creates[0]!.checkpointAgentDir, leaf);
    assert.ok(existsSync(leaf));
    assert.ok(asyncCalls.includes(leaf), "the checkpoint came from the async creator, not a synchronous one");
  });
  await withHarness("codex-arm", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
    await until(() => harness.providerCalls.length >= 1, "the provider ran");
    const hook = codexHookDirFor(harness);
    assert.ok(asyncCalls.includes(hook), "the stable hook directory was prepared ASYNCHRONOUSLY on first use");
    assert.ok(existsSync(hook), "and it exists before the child does");
    const option = harness.providerCalls[0]!.nativeReview as { codexHookDirectory?: string } | undefined;
    assert.equal(option?.codexHookDirectory, realpathSync(hook), "the launch names the prepared hook directory");
    void id;
  });
});

// ---------------------------------------------------------------------------
// The async artifact-namespace factory for the review-hook preparation
// ---------------------------------------------------------------------------

test("OwnedArtifactNamespace.createAsync owns and cleans up its root exactly like the synchronous factory", async () => {
  resetSeam();
  try {
    const namespace = await OwnedArtifactNamespace.createAsync("prg-async-ns-test-");
    assert.ok(existsSync(namespace.root), "the root exists");
    const directory = namespace.makeDirectory("inner");
    const file = namespace.writeFile(join("inner", "note.txt"), "contents");
    assert.equal(readFileSync(file, "utf8"), "contents");
    const report = namespace.cleanup();
    assert.ok(report.removed.length >= 3, "every entry this call made is recorded for removal");
    assert.equal(existsSync(namespace.root), false, "the root is gone");
    assert.equal(existsSync(directory), false);
  } finally {
    resetSeam();
  }
});

test("OwnedArtifactNamespace.createAsync keeps the Windows private-route semantics: fallback on failed, refusal on existing", async () => {
  resetSeam();
  try {
    if (IS_WIN32) {
      asyncOverride = async (target: string) => {
        mkdirSync(target, { mode: 0o700 });
        return { outcome: "created-protected" };
      };
      const protectedRoot = await OwnedArtifactNamespace.createAsync("prg-async-ns-prot-", true);
      assert.ok(asyncCalls.includes(protectedRoot.root), "the private route consulted the ASYNC creator");
      protectedRoot.cleanup();
      assert.equal(existsSync(protectedRoot.root), false);

      asyncOverride = async () => ({ outcome: "failed", reason: "protection-unsupported" });
      const fallback = await OwnedArtifactNamespace.createAsync("prg-async-ns-fb-", true);
      assert.ok(existsSync(fallback.root), "a `failed` protected creation still yields an ordinary exclusive root");
      fallback.cleanup();
      assert.equal(existsSync(fallback.root), false);

      asyncOverride = async () => ({ outcome: "existing" });
      await assert.rejects(() => OwnedArtifactNamespace.createAsync("prg-async-ns-ex-", true));
      assert.equal(asyncCalls.length >= 3, true);
    } else {
      // Off Windows the private opt-in is the unchanged synchronous mkdtemp
      // route: the async creator is never consulted, and the root is 0700.
      const before = asyncCalls.length;
      const namespace = await OwnedArtifactNamespace.createAsync("prg-async-ns-posix-", true);
      assert.equal(asyncCalls.length, before, "the non-Windows route never consults the async creator");
      assert.equal(lstatSync(namespace.root).mode & 0o777, 0o700);
      namespace.cleanup();
      assert.equal(existsSync(namespace.root), false);
    }
  } finally {
    resetSeam();
  }
});

test("the async review-hook preparation stages through the async creator on Windows and prepares everywhere", async () => {
  resetSeam();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-review-async-prep-")));
  try {
    const relay = join(root, "relay.js");
    writeFileSync(relay, "// Synthetic relay entry; never executed.\n", "utf8");
    const bootstrap: NativeReviewBootstrap = {
      version: 1,
      socketPath: "/synthetic/native.sock",
      generation: randomUUID(),
      instanceId: randomUUID(),
      backend: "claude",
      token: randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, ""),
    };
    if (IS_WIN32) {
      asyncOverride = async (target: string) => {
        mkdirSync(target, { mode: 0o700 });
        return { outcome: "created-protected" };
      };
    }
    const before = asyncCalls.length;
    const outcome = await prepareNativeReviewHookLaunch({
      backend: "claude",
      bootstrap,
      platform: process.platform,
      env: { PATH: "/synthetic/bin" },
      entrypoints: { nodeExecutable: process.execPath, relayEntry: relay },
    });
    assert.equal(outcome.review, "prepared", "the review hook prepares exactly as before");
    if (outcome.review === "prepared") {
      assert.ok(outcome.args.length > 0);
      if (IS_WIN32) {
        assert.ok(asyncCalls.length > before, "the per-launch private root was created ASYNCHRONOUSLY");
      } else {
        assert.equal(asyncCalls.length, before, "off Windows the unchanged synchronous route is used");
      }
      await outcome.lease.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    resetSeam();
  }
});
