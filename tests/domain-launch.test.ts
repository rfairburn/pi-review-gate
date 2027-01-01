import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { InstanceProcess, type InstanceProcessEvents } from "../src/session-host/instance-process";
import type {
  InstancePty,
  NativeClaudeHostedRoute,
  NativeCliLaunchDescriptor,
  NativeCliLaunchRequest,
  OwnedCodexBackendFactory,
  OwnedCodexBackendLaunchRequest,
} from "../src/session-host/instances";
import { NativeClaudeDaemonRestoreError } from "../src/session-host/native-cli-launch";
import type { OwnedCodexBackendLease, OwnedCodexBackendReady } from "../src/session-host/native-codex-backend";
import { NativeLeaseCleanups } from "../src/session-host/native-launch-artifacts";
import {
  NativeProviderLaunch,
  type NativeChildSpawn,
  type NativeLaunchAdmission,
  type NativeLaunchFailure,
  type NativeLaunchObservation,
  type NativeLaunchOffer,
  type NativeLaunchOrder,
  type NativeLaunchServices,
  type NativeLaunchTarget,
} from "../src/session-host/native-provider-launch";
import type { OwnedConptyReaderSettlement } from "../src/session-host/windows-conpty-reader";

/**
 * Owner tests for one native row's launch transaction. Each case runs the real launch, its
 * real file and backend owners, and the real process owner over a fake row, provider, PTY,
 * and backend lease. No process is started, and nothing depends on the platform it runs on.
 */

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const OTHER_CONVERSATION = "22222222-2222-4222-8222-222222222222";
const ROUTE_ID = "ab".repeat(16);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((fulfill, refuse) => { resolve = fulfill; reject = refuse; });
  return { promise, resolve, reject };
}

/** Let every settled promise and queued immediate run. */
async function turn(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** One fake backend process: a lease whose readiness, settlement, and status a case decides. */
class FakeBackend {
  readonly readiness = deferred<OwnedCodexBackendReady>();
  readonly settlement = deferred<never>();
  request!: OwnedCodexBackendLaunchRequest & { noteNamedStartupMayHaveCreatedThread?: (possible: boolean) => void };
  ended = false;
  stops = 0;

  constructor(readonly trace: string[]) {}

  readonly factory: OwnedCodexBackendFactory = (request) => {
    this.request = request;
    this.trace.push("backend:start");
    return this.lease(request.identity);
  };

  lease(identity: OwnedCodexBackendLaunchRequest["identity"]): OwnedCodexBackendLease {
    return {
      identity, readiness: this.readiness.promise, settlement: this.settlement.promise,
      status: () => ({ phase: this.ended ? "exited" : "ready" }),
      requestStop: () => { this.stops += 1; this.trace.push("backend:stop"); },
    } as unknown as OwnedCodexBackendLease;
  }

  ready(extra: object = {}): OwnedCodexBackendReady {
    return {
      endpoint: "ws://127.0.0.1:1", readObserverBearer: () => "bearer",
      createTuiConnection: () => { this.trace.push("backend:connection"); return { args: ["--remote"], env: { TUI: "1" } }; },
      ...extra,
    } as unknown as OwnedCodexBackendReady;
  }

  settle(): void {
    this.settlement.resolve(undefined as never);
  }
}

/** One row as its launch sees it, with every fact the manager would answer. */
class LaunchHarness {
  readonly trace: string[] = [];
  readonly failures: NativeLaunchFailure[] = [];
  readonly targets: NativeLaunchTarget[] = [];
  readonly requests: NativeCliLaunchRequest[] = [];
  readonly answer = deferred<NativeCliLaunchDescriptor>();
  readonly shutdown = deferred<void>();
  readonly cleanups = new NativeLeaseCleanups();
  readonly backend = new FakeBackend(this.trace);
  readonly process = new InstanceProcess("linux");
  launch!: NativeProviderLaunch;
  closing = false;
  current = true;
  stopped = false;
  observed = true;
  retired = false;
  outlives = false;
  offer: NativeLaunchOffer = { codexCallback: false, codexReconnectRecovery: false };
  catalog: (() => void) | undefined;
  reader: OwnedConptyReaderSettlement | undefined;
  spawnAs: NativeChildSpawn = "wired";
  onSpawn: () => void = () => undefined;
  onReady: () => void = () => undefined;
  onSettled: () => void = () => undefined;
  attachSlot: string | undefined;
  #exit: ((event: { exitCode: number }) => void) | undefined;

  constructor(readonly workspace: string) {}

  open(admission: Partial<NativeLaunchAdmission> = {}, services: Partial<NativeLaunchServices> = {}): NativeProviderLaunch {
    this.launch = new NativeProviderLaunch({ rowId: "row", backend: "claude", ...admission }, {
      provider: (backend, request) => {
        this.trace.push(`provider:${backend}`);
        this.requests.push(request);
        return this.answer.promise;
      },
      backendFactory: this.backend.factory,
      claudeAttachSlot: () => this.attachSlot,
      env: { HOST: "1" }, platform: "linux", leaseCleanups: this.cleanups, ...services,
    }, {
      process: this.process,
      closing: () => this.closing,
      shutdownNotice: () => this.shutdown.promise,
      current: () => this.current,
      stopRequested: () => this.stopped,
      workspaceSelected: (workspace) => { this.trace.push("workspace"); assert.equal(workspace, this.workspace); return join(this.workspace, "agent"); },
      armsReview: () => false,
      observe: () => { this.trace.push("observe"); return this.observed ? this.#observation() : undefined; },
      spawn: (target) => this.#spawn(target),
      launched: () => { this.trace.push("launched"); },
      failed: (failure) => { this.trace.push(`failed:${failure.stage}`); this.failures.push(failure); },
      backendReady: () => { this.trace.push("backend:ready"); this.onReady(); },
      backendSettlement: {
        withdraw: (backend) => { assert.equal(backend.settled, true); this.trace.push("settled:withdraw"); this.onSettled(); },
        endLane: (backend) => { assert.equal(backend.retired, true); this.trace.push("settled:lane"); },
        report: () => { this.trace.push("settled:report"); },
      },
    });
    return this.launch;
  }

  run(order: Partial<NativeLaunchOrder> = {}): Promise<void> {
    return this.launch.run({ workspace: this.workspace, ...order });
  }

  descriptor(extra: object = {}): NativeCliLaunchDescriptor {
    return { file: join(this.workspace, "provider"), args: ["--tui"], env: { CHILD: "1" }, cwd: this.workspace, ...extra } as NativeCliLaunchDescriptor;
  }

  /** What a provider that staged files for every lane answers; `released` names each cleanup. */
  staged(released: string[], extra: object = {}): NativeCliLaunchDescriptor {
    const lease = (name: string) => ({ root: name, cleanup: async () => { released.push(name); } });
    return this.descriptor({
      nativeHook: { observation: "prepared", lease: lease("hook") },
      nativeMcp: { mcp: "prepared", lease: { ...lease("mcp"), withdrawStartupCatalog: () => { released.push("catalog"); } } },
      nativeReview: { review: "prepared", lease: lease("review") },
      ...extra,
    });
  }

  plan(extra: object = {}): object {
    return { ownedCodex: {
      backendEnv: {}, renderBackend: () => assert.fail("only the factory renders the backend"),
      renderTui: (connection: { args: string[]; env: NodeJS.ProcessEnv; namedStartupConversationId?: string }) => {
        this.trace.push("render");
        return this.descriptor({ args: [...connection.args, connection.namedStartupConversationId ?? "fresh"], env: connection.env });
      },
      ...extra,
    } };
  }

  /** The child's own exit, as the manager's exit steps hand it to the launch. */
  exit(): void {
    this.#exit?.({ exitCode: 0 });
  }

  #observation(): NativeLaunchObservation {
    return {
      retired: () => this.retired,
      backgroundJobMayOutliveClient: () => this.outlives,
      holdStartupCatalog: (withdraw) => { this.catalog = withdraw; },
      offer: () => { this.trace.push("offer"); return this.offer; },
      providerAnswered: (_descriptor, route, review) => {
        this.trace.push(`answered:${route?.conversationId ?? "no-route"}:${review ? "review" : "no-review"}`);
      },
      rootToolEvidence: () => undefined,
      withdrawInbox: () => { this.trace.push("inbox:withdrawn"); },
      activate: () => { this.trace.push("activate"); },
      retire: () => { if (!this.retired) this.trace.push("retire"); this.retired = true; },
    };
  }

  #spawn(target: NativeLaunchTarget): NativeChildSpawn {
    this.trace.push("spawn");
    this.targets.push(target);
    this.onSpawn();
    if (this.spawnAs === "none") return "none";
    const quiet = { dispose: () => undefined };
    const pty = {
      pid: 1, cols: 80, rows: 24, onData: () => quiet,
      onExit: (listener: (event: { exitCode: number }) => void) => { this.#exit = listener; return quiet; },
      on: () => undefined, removeListener: () => undefined, write: () => undefined, resize: () => undefined,
      pause: () => undefined, resume: () => undefined, kill: () => undefined,
    } as unknown as InstancePty;
    this.launch.attachReader(this.reader);
    const events: InstanceProcessEvents = {
      onOutput: () => undefined, onReadError: () => undefined, onStopUnconfirmed: () => undefined,
      exit: {
        withdraw: () => { this.retired = true; this.launch.retireBackend(); },
        finish: () => undefined,
        release: () => this.launch.releaseFiles(),
        report: () => { this.trace.push("exit"); },
      },
    };
    this.process.attach(pty, events);
    return this.spawnAs;
  }
}

const ALL_LANES = {
  nativeHook: { bootstrap: {} }, nativeMcp: { serverName: "server", bootstrap: {} }, nativeReview: { bootstrap: {} },
} as unknown as Partial<NativeLaunchOffer>;

async function withLaunch(body: (harness: LaunchHarness) => Promise<void>): Promise<void> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "dom-launch-")));
  try {
    await body(new LaunchHarness(workspace));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function promptFile(request: NativeCliLaunchRequest): string {
  const literal = /"(?:[^"\\]|\\.)*"/u.exec(request.initialPrompt!.instruction);
  return JSON.parse(literal![0]) as string;
}

function hostedRoute(extra: Partial<NativeClaudeHostedRoute> = {}): NativeClaudeHostedRoute {
  return {
    launchId: ROUTE_ID, conversationId: CONVERSATION, attached: false,
    refresh: async () => undefined, publish: async () => true, ...extra,
  };
}

/* --------------------------------------------------------- the transaction */

test("launch runs its steps in order and keeps every staged file until the child's exit", () => withLaunch(async (harness) => {
  const released: string[] = [];
  harness.offer = { ...harness.offer, ...ALL_LANES, claudeInbox: { requiresMcpLane: true } };
  const launch = harness.open({ resumeConversationId: undefined });
  const running = harness.run({ targetId: "target", initialRequest: { title: "Title", prompt: "exact prompt" } });
  assert.deepEqual(harness.trace, ["workspace"], "the workspace is published in the synchronous prefix");
  await turn();
  assert.deepEqual(harness.trace.splice(0), ["workspace", "observe", "offer", "provider:claude"]);
  const request = harness.requests[0]!;
  assert.deepEqual(
    [request.workspace, request.env, request.targetId, request.claudeInboxCompatibility, request.claudeInboxRequiresNativeMcp, request.initialPrompt?.title],
    [harness.workspace, { HOST: "1" }, "target", true, true, "Title"],
  );
  assert.equal("claudeAttachRouting" in request || "claudeRestoreWait" in request || "codexCallbackCompatibility" in request, false);
  assert.doesNotMatch(JSON.stringify(request), /exact prompt/u);
  const staged = promptFile(request);

  harness.answer.resolve(harness.staged(released));
  await running;
  assert.deepEqual(harness.trace.splice(0), ["answered:no-route:review", "spawn", "activate", "launched"]);
  assert.deepEqual(harness.targets, [harness.descriptor()], "the provider's descriptor is applied verbatim");
  assert.deepEqual(harness.failures, []);

  launch.releaseFiles();
  await turn();
  assert.deepEqual([released, existsSync(staged)], [[], true], "a live child may still read them");
  harness.retired = true;
  launch.releaseFiles();
  await turn();
  assert.deepEqual([released, existsSync(staged)], [[], true], "nor does a lane that ended early take them from a live child");
  harness.exit();
  await turn();
  assert.deepEqual([released, existsSync(staged)], [["hook", "mcp", "review"], false]);
  launch.releaseFiles();
  await turn();
  assert.equal(released.length, 3, "released files are never released again");
}));

test("launch without an armed observation asks for no lane and adopts nothing", () => withLaunch(async (harness) => {
  const released: string[] = [];
  harness.observed = false;
  harness.open({ backend: "codex" });
  harness.answer.resolve(harness.staged(released));
  await harness.run();
  const request = harness.requests[0]!;
  assert.deepEqual(Object.keys(request).sort(), ["env", "workspace"]);
  harness.exit();
  await turn();
  assert.deepEqual(released, [], "a lease nobody asked for is not this launch's to delete");
  assert.deepEqual(harness.trace, ["workspace", "observe", "provider:codex", "spawn", "launched", "exit"]);
}));

test("launch runs once, and a row that gave it up can neither run nor cancel it", () => withLaunch(async (harness) => {
  const launch = harness.open({ backend: "codex" });
  assert.equal(launch.cancellableBeforeChild(), true);
  harness.answer.resolve(harness.descriptor());
  const running = harness.run();
  await assert.rejects(harness.run(), /runs at most once/u);
  await running;
  assert.equal(launch.cancellableBeforeChild(), false, "a settled launch has nothing left to cancel");

  const forgone = harness.open({ backend: "codex" });
  forgone.forgo();
  assert.equal(forgone.cancellableBeforeChild(), false);
  await assert.rejects(harness.run(), /runs at most once/u);
  assert.equal(harness.open({ backend: "claude" }).cancellableBeforeChild(), false);
  assert.equal(harness.open({ backend: "codex" }, { backendFactory: undefined }).cancellableBeforeChild(), false);
}));

test("launch gives a cloned workspace its exact directory and re-proves its authority at each step", () => withLaunch(async (harness) => {
  let proofs = 0;
  harness.open();
  harness.answer.resolve(harness.descriptor());
  await harness.run({ cloneFence: () => { proofs += 1; } });
  assert.equal(proofs, 4, "before the workspace, the arming, the provider, and the spawn");
  assert.equal(harness.requests[0]!.env.PWD, harness.workspace);
  assert.deepEqual([harness.targets[0]!.env.PWD, harness.targets[0]!.cwd], [harness.workspace, harness.workspace]);

  for (const last of [1, 2, 3, 4]) {
    const revoked = new LaunchHarness(harness.workspace);
    revoked.open();
    revoked.answer.resolve(revoked.descriptor());
    let calls = 0;
    await revoked.run({ cloneFence: () => { calls += 1; if (calls === last) throw new Error("revoked"); } });
    assert.deepEqual([revoked.targets.length, revoked.failures.map(({ stage }) => stage)], [0, [last === 4 ? "spawn" : "preparation"]]);
    assert.equal(revoked.requests.length, last === 4 ? 1 : 0);
  }
}));

/* ----------------------------------------------------- cancellation races */

test("a Stop answers a launch whose provider has not, and its late files are released on arrival", () => withLaunch(async (harness) => {
  const released: string[] = [];
  harness.offer = { ...harness.offer, ...ALL_LANES };
  const launch = harness.open({ backend: "codex" });
  const running = harness.run({ initialRequest: { title: "Title", prompt: "prompt" } });
  await turn();
  const staged = promptFile(harness.requests[0]!);
  harness.stopped = true;
  launch.cancel();
  await running;
  await turn();
  assert.deepEqual(harness.failures, [{ stage: "preparation", namedStartup: true, refusedOwnedProfile: false }]);
  assert.equal(existsSync(staged), false, "no child will ever read the prompt");

  harness.answer.resolve(harness.staged(released, harness.plan()));
  await turn();
  assert.deepEqual(released, ["hook", "mcp", "review"]);
  harness.catalog!();
  assert.equal(released.at(-1), "catalog", "the lane still gets the one call that withdraws its catalog");
  assert.deepEqual([harness.targets, harness.trace.includes("backend:start")], [[], false]);
}));

test("a cancellation published before the launch reaches its provider still ends it", () => withLaunch(async (harness) => {
  const waiting: string[] = [];
  const launch = harness.open({ resumeConversationId: CONVERSATION, restoreWait: { onWaiting: () => { waiting.push("waiting"); } } });
  launch.cancel();
  await harness.run();
  assert.equal(harness.failures[0]?.stage, "preparation");
  assert.equal(harness.requests[0]!.claudeRestoreWait!.signal.aborted, true);
  harness.answer.reject(new Error("late"));
  await turn();
  assert.deepEqual([harness.targets, waiting], [[], []], "a late rejection is contained and starts nothing");
}));

test("ending the restore wait aborts only that wait", () => withLaunch(async (harness) => {
  const launch = harness.open({ resumeConversationId: CONVERSATION, restoreWait: { onWaiting: () => undefined } });
  const running = harness.run();
  await turn();
  const { signal } = harness.requests[0]!.claudeRestoreWait!;
  assert.equal(signal.aborted, false);
  launch.endRestoreWait();
  assert.equal(signal.aborted, true);
  harness.answer.resolve(harness.descriptor());
  await running;
  assert.equal(harness.targets.length, 1, "the host's own shutdown notice ends a launch, not this");
}));

test("a shutdown ends a launch before, during, and right after its provider", () => withLaunch(async (harness) => {
  harness.open();
  const before = harness.run();
  harness.closing = true;
  await before;
  assert.deepEqual([harness.requests, harness.failures.length], [[], 1]);

  const during = new LaunchHarness(harness.workspace);
  during.open();
  const pending = during.run();
  await turn();
  during.closing = true;
  during.shutdown.resolve();
  await pending;
  assert.deepEqual([during.requests.length, during.targets, during.failures.length], [1, [], 1]);

  const after = new LaunchHarness(harness.workspace);
  after.open({}, { provider: async () => { after.closing = true; return after.descriptor(); } });
  await after.run();
  assert.deepEqual([after.targets, after.failures.length], [[], 1], "an answer that raced the shutdown spawns nothing");
}));

test("a failed provider reports only its closed refusals", () => withLaunch(async (harness) => {
  const failure = async (error: unknown): Promise<NativeLaunchFailure> => {
    const refused = new LaunchHarness(harness.workspace);
    refused.open();
    const running = refused.run();
    await turn();
    refused.answer.reject(error);
    await running;
    assert.deepEqual(refused.targets, []);
    return refused.failures[0]!;
  };
  assert.deepEqual(await failure(new NativeClaudeDaemonRestoreError("workspace-mismatch")),
    { stage: "preparation", namedStartup: false, refusedOwnedProfile: false, restoreProblem: "workspace-mismatch" });
  assert.deepEqual(await failure(new Error("private detail")),
    { stage: "preparation", namedStartup: false, refusedOwnedProfile: false });
}));

/* -------------------------------------------------------------- the spawn */

test("launch separates no child, an unwired child, and a child that is already gone", () => withLaunch(async (harness) => {
  const spawnAs = async (outcome: NativeChildSpawn) => {
    const released: string[] = [];
    const row = new LaunchHarness(harness.workspace);
    row.offer = { ...row.offer, ...ALL_LANES };
    row.spawnAs = outcome;
    row.open();
    row.answer.resolve(row.staged(released));
    await row.run();
    await turn();
    return { row, released, tail: row.trace.slice(row.trace.indexOf("spawn") + 1) };
  };
  const none = await spawnAs("none");
  assert.deepEqual(none.tail, ["retire", "failed:spawn"]);
  assert.deepEqual(none.released, ["hook", "mcp", "review"]);

  const unwired = await spawnAs("unwired");
  assert.deepEqual(unwired.tail, ["retire", "failed:wiring"]);
  assert.deepEqual(unwired.released, [], "an unwired child still exists and may read its files");
  unwired.row.exit();
  await turn();
  assert.deepEqual(unwired.released, ["hook", "mcp", "review"]);

  assert.deepEqual((await spawnAs("detached")).tail, [], "a row that closed itself gets nothing more");
}));

test("a descriptor for another directory and a closed admission create no child", () => withLaunch(async (harness) => {
  harness.open();
  harness.answer.resolve(harness.descriptor({ cwd: tmpdir() }));
  await harness.run();
  assert.deepEqual([harness.targets, harness.failures[0]?.stage], [[], "preparation"]);

  for (const close of [
    (row: LaunchHarness) => { row.stopped = true; },
    (row: LaunchHarness) => { row.current = false; },
  ]) {
    const closed = new LaunchHarness(harness.workspace);
    closed.open({}, { provider: async () => { close(closed); return closed.descriptor(); } });
    await closed.run();
    assert.deepEqual([closed.targets, closed.failures[0]?.stage], [[], "spawn"]);
  }
}));

test("only a managed Windows route keeps the inbox slot of a Windows child", () => withLaunch(async (harness) => {
  const withdrawn = async (platform: NodeJS.Platform, route?: NativeClaudeHostedRoute): Promise<boolean> => {
    const row = new LaunchHarness(harness.workspace);
    row.offer = { ...row.offer, ...ALL_LANES };
    row.attachSlot = "slot";
    row.open({}, { platform });
    row.answer.resolve(row.descriptor(route === undefined ? {} : { claudeAttachRouting: route }));
    await row.run();
    assert.equal(row.targets.length, 1);
    return row.trace.includes("inbox:withdrawn");
  };
  assert.equal(await withdrawn("win32"), true);
  assert.equal(await withdrawn("win32", hostedRoute({ windowsManaged: true })), false);
  assert.equal(await withdrawn("linux"), false);
}));

/* ------------------------------------------------------- the daemon route */

test("launch accepts a daemon route only for the conversation and saved route it was admitted with", () => withLaunch(async (harness) => {
  const attempt = async (admission: Partial<NativeLaunchAdmission>, route: NativeClaudeHostedRoute, continuity = true) => {
    const owners: string[][] = [];
    const row = new LaunchHarness(harness.workspace);
    row.offer = {
      ...row.offer, ...ALL_LANES,
      ...(continuity ? { rememberRouteOwner: (id: string, owner: string) => { owners.push([id, owner]); } } : {}),
    };
    row.attachSlot = "slot";
    const launch = row.open(admission);
    row.answer.resolve(row.descriptor({ claudeAttachRouting: route }));
    await row.run();
    return { row, launch, owners };
  };
  const saved = { resumeConversationId: CONVERSATION, attachLaunchId: ROUTE_ID };
  const attachedRoute = hostedRoute({ attached: true, ownerConversationId: OTHER_CONVERSATION });
  const attached = await attempt(saved, attachedRoute);
  assert.equal(attached.launch.route, attachedRoute);
  assert.deepEqual(attached.owners, [[CONVERSATION, OTHER_CONVERSATION]]);
  assert.equal(attached.row.requests[0]!.claudeAttachRouting!.launchId, ROUTE_ID);
  assert.ok(attached.row.trace.includes(`answered:${CONVERSATION}:review`));

  for (const [admission, route, continuity] of [
    [saved, hostedRoute({ conversationId: OTHER_CONVERSATION }), true],
    [saved, hostedRoute({ launchId: "cd".repeat(16), attached: true }), true],
    [saved, hostedRoute({ attached: true }), false],
    [{}, hostedRoute({ launchId: "not-a-route" }), true],
  ] as const) {
    const refused = await attempt(admission, route, continuity);
    assert.deepEqual([refused.launch.route, refused.row.targets, refused.row.failures[0]?.stage], [undefined, [], "preparation"]);
  }

  const fresh = hostedRoute();
  const { launch } = await attempt({}, fresh);
  assert.equal(launch.attachLaunchId, undefined, "an unsaved route is no restart target");
  assert.equal(launch.routeSaved(hostedRoute()), false, "a save for another route changes nothing");
  assert.equal(launch.attachLaunchId, undefined);
  assert.equal(launch.routeSaved(fresh), true);
  assert.equal(launch.attachLaunchId, ROUTE_ID);
}));

test("a routed launch asks at every release whether its background job still reads the files", () => withLaunch(async (harness) => {
  const released: string[] = [];
  harness.offer = { ...harness.offer, ...ALL_LANES };
  harness.attachSlot = "slot";
  harness.outlives = true;
  const launch = harness.open();
  harness.answer.resolve(harness.staged(released, { claudeAttachRouting: hostedRoute() }));
  await harness.run();
  harness.exit();
  await turn();
  assert.deepEqual(released, [], "the client exited, its background job did not");
  harness.outlives = false;
  launch.releaseFiles();
  await turn();
  assert.deepEqual(released, ["hook", "mcp", "review"], "the answer is never remembered");
}));

/* ---------------------------------------------------- readers and cleanup */

test("a required reader holds the files until it confirms, and an unconfirmed one keeps them", () => withLaunch(async (harness) => {
  const withReader = async (confirmed: boolean) => {
    const released: string[] = [];
    const confirmation = deferred<boolean>();
    const row = new LaunchHarness(harness.workspace);
    row.offer = { ...row.offer, ...ALL_LANES };
    row.reader = { settled: false, confirmSettlement: () => confirmation.promise } as unknown as OwnedConptyReaderSettlement;
    row.open();
    row.answer.resolve(row.staged(released));
    await row.run();
    row.exit();
    await turn();
    assert.deepEqual(released, []);
    confirmation.resolve(confirmed);
    await turn();
    return released;
  };
  assert.deepEqual(await withReader(true), ["hook", "mcp", "review"]);
  assert.deepEqual(await withReader(false), []);
}));

test("the host waits for every started lease cleanup and contains each refusal", async () => {
  const cleanups = new NativeLeaseCleanups();
  const slow = deferred<void>();
  const later = deferred<void>();
  cleanups.start({ cleanup: () => { throw new Error("refused"); } });
  cleanups.start({ cleanup: () => Promise.reject(new Error("refused")) });
  cleanups.start({ cleanup: () => slow.promise });
  let done = false;
  const waiting = cleanups.settled().then(() => { done = true; });
  await turn();
  cleanups.start({ cleanup: () => later.promise });
  slow.resolve();
  await turn();
  assert.equal(done, false, "a cleanup started while waiting is awaited too");
  later.resolve();
  await waiting;
  await cleanups.settled();
});

/* ------------------------------------------------- the owned Codex backend */

test("launch owns its backend before readiness, and its settlement releases what the child left", () => withLaunch(async (harness) => {
  const released: string[] = [];
  harness.offer = { ...harness.offer, ...ALL_LANES, codexCallback: true, codexReconnectRecovery: true };
  const launch = harness.open({ backend: "codex", resumeConversationId: CONVERSATION });
  const running = harness.run();
  assert.deepEqual([launch.ownsUnsettledBackend(), launch.backendGenerations], [false, 0]);
  harness.answer.resolve(harness.staged(released, harness.plan()));
  await turn();
  const backend = launch.backend!;
  assert.deepEqual([launch.ownsUnsettledBackend(), backend.ready, backend.identity.generation, launch.backendGenerations], [true, false, 0, 1]);
  assert.equal(harness.requests[0]!.codexCallbackCompatibility, true);
  const { identity, signal, workspace, resumeConversationId } = harness.backend.request;
  assert.deepEqual([identity, workspace, resumeConversationId], [backend.identity, harness.workspace, CONVERSATION]);
  assert.equal((harness.backend.request as { reconnectRecovery?: true }).reconnectRecovery, true);
  assert.deepEqual([launch.takeBackendObservation(), harness.targets], [undefined, []]);

  harness.backend.readiness.resolve(harness.backend.ready());
  await running;
  assert.deepEqual(harness.trace.slice(harness.trace.indexOf("backend:start")),
    ["backend:start", "backend:ready", "backend:connection", "render", "spawn", "activate", "launched"]);
  assert.deepEqual([harness.targets[0]!.args, harness.targets[0]!.env], [["--remote", "fresh"], { TUI: "1" }]);
  const source = launch.takeBackendObservation()!;
  assert.deepEqual([source, source.readObserverBearer(), source.endpoint], [backend.observationSource, "bearer", "ws://127.0.0.1:1"]);
  assert.equal(launch.takeBackendObservation(), undefined, "the private facts are handed out once");

  harness.exit();
  await turn();
  assert.deepEqual([signal.aborted, backend.retired, harness.backend.stops, launch.ownsUnsettledBackend()], [true, true, 1, true]);
  assert.deepEqual(released, [], "the TUI's exit says nothing about the backend that got the same files");
  harness.trace.splice(0);
  harness.onSettled = () => { assert.deepEqual(released, []); };
  harness.backend.settle();
  await turn();
  assert.deepEqual(harness.trace, ["settled:withdraw", "settled:lane", "settled:report"]);
  assert.deepEqual([released, launch.ownsUnsettledBackend(), harness.backend.stops], [["hook", "mcp", "review"], false, 1]);
}));

test("a Stop while the backend is not ready ends the launch and keeps that process owned", () => withLaunch(async (harness) => {
  const released: string[] = [];
  harness.offer = { ...harness.offer, ...ALL_LANES };
  const launch = harness.open({ backend: "codex" });
  harness.answer.resolve(harness.staged(released, harness.plan()));
  const running = harness.run();
  await turn();
  harness.stopped = true;
  const stopping = launch.stopBackend(60_000);
  await running;
  assert.deepEqual([harness.targets, harness.failures.length, launch.ownsUnsettledBackend()], [[], 1, true]);
  harness.backend.readiness.resolve(harness.backend.ready());
  await turn();
  assert.deepEqual([launch.backend!.ready, harness.trace.includes("backend:ready"), released], [false, false, []]);
  harness.backend.settle();
  assert.equal(await stopping, true);
  await turn();
  assert.deepEqual([launch.ownsUnsettledBackend(), released, harness.backend.stops], [false, ["hook", "mcp", "review"], 1]);
  assert.equal(await launch.stopBackend(0), true);
}));

test("a stop's window never turns an unsettled backend into a settled one", async (t) => {
  await withLaunch(async (harness) => {
    const launch = harness.open({ backend: "codex" });
    assert.equal(await launch.stopBackend(0), true, "nothing owned has nothing to wait for");
    harness.answer.resolve(harness.descriptor(harness.plan()));
    harness.backend.readiness.resolve(harness.backend.ready());
    await harness.run();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stopping = launch.stopBackend(50);
    t.mock.timers.tick(50);
    assert.equal(await stopping, false);
    assert.deepEqual([launch.ownsUnsettledBackend(), harness.backend.stops], [true, 1]);
  });
});

test("a backend that is refused, ended, or overtaken after its banner never gets a TUI", () => withLaunch(async (harness) => {
  const cases: readonly (readonly [string, (row: LaunchHarness) => void])[] = [
    ["rejected readiness", (row) => { row.backend.readiness.reject(new Error("private")); }],
    ["shutdown", (row) => { row.closing = true; row.shutdown.resolve(); }],
    ["removed row", (row) => { row.current = false; row.backend.readiness.resolve(row.backend.ready()); }],
    ["ended before the answer", (row) => { row.backend.ended = true; row.backend.readiness.resolve(row.backend.ready()); }],
    ["stopped while it was accepted", (row) => { row.onReady = () => { row.stopped = true; }; row.backend.readiness.resolve(row.backend.ready()); }],
    ["ended while it was accepted", (row) => { row.onReady = () => { row.backend.ended = true; }; row.backend.readiness.resolve(row.backend.ready()); }],
    ["unexpected named receipt", (row) => { row.backend.readiness.resolve(row.backend.ready({ namedStartupConversationId: CONVERSATION })); }],
  ];
  for (const [name, act] of cases) {
    const row = new LaunchHarness(harness.workspace);
    const launch = row.open({ backend: "codex" });
    row.answer.resolve(row.descriptor(row.plan()));
    const running = row.run();
    await turn();
    act(row);
    await running;
    assert.deepEqual([row.targets, row.trace.includes("backend:connection"), row.failures[0]?.stage], [[], false, "preparation"], name);
    assert.deepEqual([launch.backend!.retired, row.backend.stops, launch.ownsUnsettledBackend()], [true, 1, true], name);
  }
}));

test("an unusable plan, a missing factory, and a foreign lease start no TUI and retain nothing", () => withLaunch(async (harness) => {
  const attempt = async (extra: object, services: (row: LaunchHarness) => Partial<NativeLaunchServices> = () => ({})) => {
    const row = new LaunchHarness(harness.workspace);
    const launch = row.open({ backend: "codex" }, services(row));
    row.answer.resolve(row.descriptor(extra));
    await row.run();
    assert.deepEqual([row.targets, row.failures[0]?.stage, launch.backend, launch.ownsUnsettledBackend()], [[], "preparation", undefined, false]);
    return launch.backendGenerations;
  };
  const plan = harness.plan();
  assert.equal(await attempt({ ownedCodex: null }), 0);
  assert.equal(await attempt(harness.plan({ renderTui: undefined })), 0);
  assert.equal(await attempt(plan, () => ({ backendFactory: undefined })), 0);
  assert.equal(await attempt(plan, () => ({ backendFactory: () => { throw new Error("private"); } })), 1, "a spent identity is never minted again");
  assert.equal(await attempt(plan, (row) => ({
    backendFactory: (request) => row.backend.lease({ ...request.identity, leaseId: "foreign" }),
  })), 1);
}));

test("a named startup needs its private receipt, and settlement never undoes a possible thread", () => withLaunch(async (harness) => {
  const facts = { current: () => ({ phase: "empty" }), watch: () => () => undefined };
  const named = async (ready: (row: LaunchHarness) => OwnedCodexBackendReady) => {
    const row = new LaunchHarness(harness.workspace);
    const launch = row.open({ backend: "codex" });
    row.answer.resolve(row.descriptor(row.plan()));
    const running = row.run({ initialRequest: { title: "Title", prompt: "prompt" } });
    await turn();
    row.backend.request.noteNamedStartupMayHaveCreatedThread!(true);
    row.backend.readiness.resolve(ready(row));
    await running;
    return { row, launch };
  };
  const proved = await named((row) => Object.defineProperty(row.backend.ready({ tuiRootFacts: facts }), "namedStartupConversationId", { value: CONVERSATION }));
  assert.deepEqual(proved.row.targets[0]?.args, ["--remote", CONVERSATION]);
  assert.equal(proved.launch.backend!.observationSource!.namedStartupConversationId, CONVERSATION);
  const staged = promptFile(proved.row.requests[0]!);
  proved.row.exit();
  await turn();
  assert.equal(existsSync(staged), true, "the backend carries the conversation that reads the prompt");
  proved.row.backend.settle();
  await turn();
  assert.deepEqual([existsSync(staged), proved.launch.mayHaveCreatedNamedThread], [false, true]);
  proved.row.backend.request.noteNamedStartupMayHaveCreatedThread!(false);
  assert.equal(proved.launch.mayHaveCreatedNamedThread, false, "only the backend's own note withdraws it");

  const unproved = await named((row) => row.backend.ready({ tuiRootFacts: facts, namedStartupConversationId: CONVERSATION }));
  assert.deepEqual([unproved.row.targets, unproved.row.failures[0]], [[], { stage: "preparation", namedStartup: true, refusedOwnedProfile: false }]);
  unproved.row.backend.settle();
  await turn();
  assert.equal(existsSync(promptFile(unproved.row.requests[0]!)), false);

  const standalone = new LaunchHarness(harness.workspace);
  standalone.open({ backend: "codex" });
  standalone.answer.resolve(standalone.descriptor());
  await standalone.run({ initialRequest: { title: "Title", prompt: "prompt" } });
  assert.deepEqual([standalone.targets, standalone.failures[0]?.stage], [[], "preparation"], "a named start never falls back to a standalone TUI");
}));

test("two launches never share a backend, a cancellation, or a late answer", () => withLaunch(async (harness) => {
  const first = harness.open({ backend: "codex" });
  const second = new LaunchHarness(harness.workspace);
  const replacement = second.open({ backend: "codex" });
  const runs = [harness.run(), second.run()];
  await turn();
  first.cancel();
  second.answer.resolve(second.descriptor(second.plan()));
  second.backend.readiness.resolve(second.backend.ready());
  await Promise.all(runs);
  harness.answer.resolve(harness.descriptor(harness.plan()));
  await turn();
  assert.deepEqual([harness.targets.length, second.targets.length, first.backend], [0, 1, undefined]);
  harness.backend.settle();
  await turn();
  assert.deepEqual([replacement.backend!.settled, replacement.backend!.retired], [false, false]);
}));
