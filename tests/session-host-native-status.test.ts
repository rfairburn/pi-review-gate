/**
 * Focused coverage for the native status applicability contract and the
 * owner-bound native status seam (issue #277 native status slice).
 *
 * Two layers, no provider: the pure shared contract (what a declaration means and
 * what an observation may carry), and the manager seam that binds an observer to
 * ONE live hosted run.
 *
 * EVIDENCE SCOPE: every child here is a synthetic PTY and every launch descriptor
 * comes from an injected test provider. Nothing runs a real Claude or Codex binary,
 * reads or writes any provider configuration, credentials, conversation, or
 * terminal, or proves what a real provider reports. What IS proven is the contract
 * the dependent provider adapters will attach to: applicability is data and never a
 * sentinel inside a value; an accepted observation reaches the row through the
 * existing normalization; a malformed or contradictory observation changes nothing;
 * an observer's failure produces honest unknown, never a stale Ready, a zero, or a
 * not-applicable claim; and a seam of a replaced, exited, stopping, removed, or
 * disposed run accepts nothing. The Pi status path, the conservative ownership
 * counts, and the explicit native stop confirmation are shown unchanged.
 *
 * The final section adds one test-local, test-owned real status broker (local
 * socket or named pipe) so that the exact status, MCP, and review registrations
 * a fresh native launch armed can be probed with their retained bootstrap bytes
 * after a throwing synthetic spawn. It remains fixture-only: no provider, no
 * route file, no marker, and no host activation are involved.
 */

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type InstanceStatusUpdate,
  type NativeCliLaunch,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeMcpLaneDelegate,
  type NativeReviewCoordinatorHandle,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
  type StatusRegistrar,
} from "../src/session-host/instances";
import { createStatusBroker, type NativeHookSourceHandlers } from "../src/session-host/broker";
import {
  decodeNativeHookAck,
  encodeNativeHookFrame,
  type NativeHookBootstrap,
  type NativeHookEvent,
} from "../src/session-host/native-hook-protocol";
import {
  decodeNativeMcpServerFrame,
  encodeNativeMcpHello,
  type NativeMcpBootstrap,
} from "../src/session-host/native-mcp-protocol";
import {
  decodeNativeReviewServerFrame,
  encodeNativeReviewRequestFrame,
  type NativeReviewBootstrap,
  type NativeReviewRequest,
  type NativeReviewVerdict,
} from "../src/session-host/native-review-hook-protocol";
import {
  NATIVE_STATUS_CATEGORIES,
  NATIVE_STATUS_NOT_APPLICABLE_TEXT,
  isNativeCategoryUnsupported,
  mergeNativeStatusSupport,
  readNativeStatusObservation,
  readNativeStatusSupport,
} from "../src/session-host/native-status";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

/* ------------------------------------------------------------------------- *
 * The shared applicability contract
 * ------------------------------------------------------------------------- */

test("an applicability declaration is read strictly, and only absence is no declaration", () => {
  assert.deepEqual(readNativeStatusSupport(undefined), { status: "absent" });
  assert.deepEqual(readNativeStatusSupport({}), { status: "declared", support: {} });
  const declared = readNativeStatusSupport({ agent: "supported", tasks: "unsupported" });
  assert.equal(declared.status, "declared");
  assert.ok(declared.status === "declared");
  assert.deepEqual(declared.support, { agent: "supported", tasks: "unsupported" });
  assert.ok(Object.isFrozen(declared.support), "a published declaration cannot be mutated");

  // A `null`, an array, a non-record, a foreign category, and a foreign value are
  // all INVALID, never laundered into the legacy absence.
  assert.equal(readNativeStatusSupport(null).status, "invalid");
  assert.equal(readNativeStatusSupport([]).status, "invalid");
  assert.equal(readNativeStatusSupport("unsupported").status, "invalid");
  assert.equal(readNativeStatusSupport({ tasks: "no" }).status, "invalid");
  assert.equal(readNativeStatusSupport({ tasks: null }).status, "invalid");
  assert.equal(readNativeStatusSupport({ tasks: 0 }).status, "invalid");
  assert.equal(readNativeStatusSupport({ backgroundTasks: "unsupported" }).status, "invalid");
  assert.equal(readNativeStatusSupport({ TASKS: "unsupported" }).status, "invalid");
  // A non-plain prototype (a class instance, or an object carrying an inherited
  // declaration bag) is refused outright, and a null-prototype record's own keys are
  // a declaration like any other.
  assert.equal(readNativeStatusSupport(Object.create({ tasks: "unsupported" })).status, "invalid");
  const nullPrototype = Object.create(null) as Record<string, unknown>;
  nullPrototype.tasks = "unsupported";
  const fromNullPrototype = readNativeStatusSupport(nullPrototype);
  assert.ok(fromNullPrototype.status === "declared");
  assert.deepEqual(fromNullPrototype.support, { tasks: "unsupported" });
});

test("only a positive unsupported declaration is not-applicable", () => {
  for (const category of NATIVE_STATUS_CATEGORIES) {
    const other = NATIVE_STATUS_CATEGORIES.find((candidate) => candidate !== category)!;
    assert.equal(isNativeCategoryUnsupported(undefined, category), false, "legacy rows stay reportable");
    assert.equal(isNativeCategoryUnsupported({}, category), false);
    assert.equal(isNativeCategoryUnsupported({ [category]: "supported" }, category), false);
    assert.equal(isNativeCategoryUnsupported({ [category]: "unsupported" }, category), true);
    // A declaration about another category never silences this one.
    assert.equal(isNativeCategoryUnsupported({ [other]: "unsupported" }, category), false);
  }
  assert.equal(NATIVE_STATUS_NOT_APPLICABLE_TEXT, "N/A");
});

test("a later declaration changes only the categories it names", () => {
  const first = readNativeStatusSupport({ tasks: "unsupported", shells: "unsupported" });
  assert.ok(first.status === "declared");
  const second = readNativeStatusSupport({ shells: "supported", agent: "unsupported" });
  assert.ok(second.status === "declared");
  const merged = mergeNativeStatusSupport(first.support, second.support);
  assert.deepEqual(merged, { agent: "unsupported", tasks: "unsupported", shells: "supported" });
  assert.ok(Object.isFrozen(merged));
  // No declaration at all never erases what the row already proved.
  assert.equal(mergeNativeStatusSupport(merged, undefined), merged);
  assert.equal(mergeNativeStatusSupport(undefined, undefined), undefined);
  // A malformed incoming map merges nothing.
  assert.equal(mergeNativeStatusSupport(merged, { tasks: "n/a" } as never), merged);
});

test("an observation is read strictly, and a provider count never rides the ownership channel", () => {
  assert.deepEqual(readNativeStatusObservation(undefined), { status: "absent" });
  const valid = readNativeStatusObservation({
    busy: false,
    pendingInput: null,
    activity: ["Ready"],
    activeTasks: 0,
    activeShells: null,
    support: { shells: "unsupported" },
  });
  assert.equal(valid.status, "valid");
  assert.ok(valid.status === "valid");
  assert.deepEqual(valid.snapshot, {
    busy: false,
    pendingInput: null,
    activity: ["Ready"],
    activeTasks: 0,
    activeShells: null,
    support: { shells: "unsupported" },
  });
  // An omitted value field is an unknown, never a kept-over value from before.
  const sparse = readNativeStatusObservation({});
  assert.ok(sparse.status === "valid");
  assert.deepEqual(sparse.snapshot, {
    busy: null, pendingInput: null, activity: [], activeTasks: null, activeShells: null,
  });

  // The conservative ownership pair and every foreign field are refused whole.
  assert.deepEqual(readNativeStatusObservation({ backgroundTasks: 0 }), { status: "invalid", field: "record" });
  assert.deepEqual(readNativeStatusObservation({ backgroundShells: 0 }), { status: "invalid", field: "record" });
  assert.deepEqual(readNativeStatusObservation({ inputSurface: true }), { status: "invalid", field: "record" });
  assert.deepEqual(
    readNativeStatusObservation({ nativeSession: { sessionId: "s", epoch: 1, name: "n" } }),
    { status: "invalid", field: "record" },
  );
  // A wrongly typed or impossible value is rejected, not collapsed to unknown.
  assert.deepEqual(readNativeStatusObservation({ activeTasks: "2" }), { status: "invalid", field: "activeTasks" });
  assert.deepEqual(readNativeStatusObservation({ activeTasks: -1 }), { status: "invalid", field: "activeTasks" });
  assert.deepEqual(readNativeStatusObservation({ activeTasks: 1.5 }), { status: "invalid", field: "activeTasks" });
  assert.deepEqual(readNativeStatusObservation({ busy: "idle" }), { status: "invalid", field: "busy" });
  assert.deepEqual(readNativeStatusObservation({ activity: "Ready" }), { status: "invalid", field: "activity" });
  assert.deepEqual(readNativeStatusObservation({ activity: [{}] }), { status: "invalid", field: "activity" });
  assert.deepEqual(readNativeStatusObservation({ support: null }), { status: "invalid", field: "support" });
  assert.deepEqual(readNativeStatusObservation("busy"), { status: "invalid", field: "record" });
});

test("a value for a category declared unreportable is never applied, and the rest still lands", () => {
  const declared = {
    tasks: "unsupported", shells: "unsupported", input: "unsupported", agent: "unsupported",
  } as const;
  // The declaration is authoritative: each declared category stays unknown (and
  // renders N/A), while the rest of a well-shaped snapshot is not thrown away.
  const coerced = readNativeStatusObservation(
    { busy: true, pendingInput: true, activity: ["Working"], activeTasks: 5, activeShells: 2 },
    declared,
  );
  assert.ok(coerced.status === "valid");
  assert.deepEqual(coerced.snapshot, {
    busy: null, pendingInput: null, activity: ["Working"], activeTasks: null, activeShells: null,
  });
  // Activity has its own declaration, and it wins the same way.
  const activityDeclared = readNativeStatusObservation(
    { busy: true, activity: ["Working"] },
    { agent: "supported", activity: "unsupported" },
  );
  assert.ok(activityDeclared.status === "valid");
  assert.deepEqual(activityDeclared.snapshot, {
    busy: true, pendingInput: null, activity: [], activeTasks: null, activeShells: null,
  });
  // The same rule applies to a declaration made inside the same observation.
  const same = readNativeStatusObservation({ busy: false, activeTasks: 0, support: { tasks: "unsupported" } });
  assert.ok(same.status === "valid");
  assert.equal(same.snapshot.activeTasks, null, "a declared-unreportable count never becomes 0");
  assert.equal(same.snapshot.busy, false, "the reportable category still landed");
  assert.deepEqual(same.snapshot.support, { tasks: "unsupported" });
  // A supported category keeps its observed zero.
  const reportable = readNativeStatusObservation({ activeTasks: 0, support: { tasks: "supported" } });
  assert.ok(reportable.status === "valid");
  assert.equal(reportable.snapshot.activeTasks, 0);
});

/* ------------------------------------------------------------------------- *
 * The manager's owner-bound seam
 * ------------------------------------------------------------------------- */

/** One synthetic owned child that records exactly what its owner did to it. */
class SpyPty implements InstancePty {
  static #nextPid = 640_000;
  readonly pid: number;
  cols: number;
  rows: number;
  readonly spawnDescriptor: InstanceSpawnDescriptor;
  readonly writes: (string | Buffer)[] = [];
  exited = false;
  readonly #dataListeners: ((data: string) => void)[] = [];
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];
  readonly #errorListeners: ((error: Error) => void)[] = [];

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

  on(eventName: "error", listener: (error: Error) => void): void { assert.equal(eventName, "error"); this.#errorListeners.push(listener); }
  removeListener(eventName: "error", listener: (error: Error) => void): void {
    assert.equal(eventName, "error");
    const i = this.#errorListeners.indexOf(listener);
    if (i >= 0) this.#errorListeners.splice(i, 1);
  }

  write(data: string | Buffer): void { this.writes.push(data); }
  resize(columns: number, rows: number): void { this.cols = columns; this.rows = rows; }
  kill(): void { this.emitExit(0, 15); }
  pause(): void { /* observed elsewhere */ }
  resume(): void { /* observed elsewhere */ }

  emitData(data: string): void { for (const listener of [...this.#dataListeners]) listener(data); }
  emitExit(exitCode: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode, signal });
  }
}

/** A registrar that records every request, so a native row's silence is provable. */
class RecordingRegistrar implements StatusRegistrar {
  readonly requests: string[] = [];
  readonly handlers = new Map<string, InstanceStatusHandlers>();

  register(instanceId: string, handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    this.requests.push(instanceId);
    this.handlers.set(instanceId, handlers);
    return {
      bootstrap: {
        version: 1,
        socketPath: `/synthetic/${instanceId}.sock`,
        token: "ab".repeat(32),
        instanceId,
        generation: "00000000-0000-4000-8000-000000000001",
      },
      release: () => undefined,
    };
  }
}

interface Harness {
  root: string;
  workspace: string;
  manager: InstanceManager;
  registrar: RecordingRegistrar;
  spawned: SpyPty[];
}

function makeHarness(label: string): Harness {
  const root = realpathSync(mkdtempSync(join(process.cwd(), `.prg-native-status-${label}-`)));
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic gate-extension fixture; never imported or executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// Synthetic reporter fixture; never imported or executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// Synthetic inert preload fixture; not the production preload.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n\"use strict\";\n// Synthetic inert Node CLI fixture for descriptor-only manager tests.\n", "utf8");
  chmodSync(piExecutable, 0o755);
  const agentDir = join(root, "native-agent");
  mkdirSync(agentDir, { recursive: true });
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });

  const registrar = new RecordingRegistrar();
  const spawned: SpyPty[] = [];
  const provider: NativeCliLaunch = (backend, request) => ({
    file: `/synthetic/bin/${backend}`,
    args: ["--interactive"],
    env: { PATH: "/synthetic/bin", HOME: root },
    cwd: request.workspace,
  });
  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: registrar,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: provider,
    ptyFactory: (descriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
  });
  return { root, workspace, manager, registrar, spawned };
}

async function createRow(harness: Harness, backend: NativeCliBackend = "claude"): Promise<string> {
  const options: CreateInstanceOptions = { workspace: harness.workspace, backend };
  return await harness.manager.create(options);
}

function viewOf(harness: Harness, id: string): ReturnType<InstanceManager["list"]>[number] {
  const view = harness.manager.list().find((candidate) => candidate.id === id);
  assert.ok(view, `row ${id} is listed`);
  return view;
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("only a live hosted run offers a status seam, and it is bound to that row's own run", async () => {
  const harness = makeHarness("binding");
  try {
    const rowId = await createRow(harness);
    assert.equal(harness.manager.nativeStatusCapture("no-such-row"), undefined, "no row, no seam");

    const seam = harness.manager.nativeStatusCapture(rowId);
    assert.ok(seam !== undefined, "a live hosted run offers its own status seam");
    assert.deepEqual({ rowId: seam.rowId, backend: seam.backend }, { rowId, backend: "claude" });
    assert.ok(Object.isFrozen(seam), "the seam handed to a host adapter is frozen");

    // A Pi row beside it keeps its exact behavior: no provider seam at all, and no
    // applicability on its view.
    const piId = await harness.manager.create({ workspace: harness.workspace });
    await settle();
    assert.equal(harness.manager.nativeStatusCapture(piId), undefined, "a Pi row has no provider status seam");
    assert.equal(Object.prototype.hasOwnProperty.call(viewOf(harness, piId), "statusSupport"), false,
      "a Pi row's view carries no applicability field at all");
    // The native row has declared nothing yet, so it too carries nothing: absence is
    // the legacy unknown path, not an inferred not-applicable.
    assert.equal(Object.prototype.hasOwnProperty.call(viewOf(harness, rowId), "statusSupport"), false);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an accepted observation reaches the row through the shared sink and never touches the ownership pair", async () => {
  const harness = makeHarness("accepted");
  try {
    const rowId = await createRow(harness);
    const seam = harness.manager.nativeStatusCapture(rowId)!;
    const accepted = seam.submit({
      busy: true,
      pendingInput: true,
      activity: ["bash · npm test", "read · src/index.ts"],
      activeTasks: 2,
      activeShells: 1,
      support: { tasks: "supported" },
    });
    assert.deepEqual(accepted, { accepted: true });
    const view = viewOf(harness, rowId);
    assert.equal(view.busy, true);
    assert.equal(view.pendingInput, true);
    assert.deepEqual(view.activity, ["bash · npm test", "read · src/index.ts"]);
    assert.equal(view.activeTasks, 2);
    assert.equal(view.activeShells, 1);
    assert.deepEqual(view.statusSupport, { tasks: "supported" });
    // The conservative OWNERSHIP pair stays unknown: a provider's own harness counts
    // are never this host's execution, review, or background-shell sources.
    assert.equal(view.backgroundTasks, null);
    assert.equal(view.backgroundShells, null);

    // Activity is sanitized by the existing sink, not by a native-side copy.
    seam.submit({ busy: true, activity: ["run\u001b[31m\u0007\nning tests"] });
    const sanitized = viewOf(harness, rowId).activity;
    assert.equal(sanitized.length, 1);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(sanitized[0] ?? ""), false,
      `control bytes reached the sidebar sink: ${JSON.stringify(sanitized)}`);

    // A positively observed turn end is displayable on its own: busy false with the
    // background categories still unobserved, with no synthesized zero anywhere.
    seam.submit({ busy: false, pendingInput: false, activity: ["Ready"] });
    const idle = viewOf(harness, rowId);
    assert.equal(idle.busy, false);
    assert.deepEqual(idle.activity, ["Ready"]);
    assert.equal(idle.activeTasks, null, "no background zero is invented to force an idle reading");
    assert.equal(idle.activeShells, null);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a malformed observation changes nothing, and a refused category never becomes zero or idle", async () => {
  const harness = makeHarness("malformed");
  try {
    const rowId = await createRow(harness);
    const seam = harness.manager.nativeStatusCapture(rowId)!;
    assert.deepEqual(seam.submit({ busy: true, pendingInput: null, activity: ["Working"], activeTasks: 3 }), { accepted: true });
    const before = viewOf(harness, rowId);

    for (const bad of [
      { activeTasks: "3" },
      { activeTasks: -2 },
      { busy: "idle" },
      { activity: 7 },
      { backgroundTasks: 0 },
      { backgroundShells: 0 },
      { nativeSession: { sessionId: "s", epoch: 1, name: "n" } },
      "not-a-record",
      null,
      [],
    ]) {
      const result = seam.submit(bad as never);
      assert.deepEqual(result, { accepted: false, code: "malformed-observation" }, `${JSON.stringify(bad)} was refused`);
    }
    const after = viewOf(harness, rowId);
    assert.deepEqual(
      { busy: after.busy, pendingInput: after.pendingInput, activity: after.activity, activeTasks: after.activeTasks },
      { busy: before.busy, pendingInput: before.pendingInput, activity: before.activity, activeTasks: before.activeTasks },
      "a refused observation left every observed fact exactly where it was",
    );
    assert.equal(after.backgroundTasks, null, "a provider-submitted ownership count never entered the row");
    assert.equal(after.backgroundShells, null);

    // Declare a category unreportable, then try to report a value for it anyway.
    assert.deepEqual(seam.submit({ support: { shells: "unsupported" } }), { accepted: true });
    assert.deepEqual(seam.submit({ busy: true, activeShells: 0 }), { accepted: true });
    const held = viewOf(harness, rowId);
    assert.equal(held.activeShells, null, "a value for a declared-unreportable category is never applied");
    assert.deepEqual(held.statusSupport, { shells: "unsupported" });
    assert.equal(held.busy, true, "the rest of the snapshot still landed");
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an observer failure clears observed values to unknown and keeps the row's capabilities honest", async () => {
  const harness = makeHarness("invalidate");
  try {
    const rowId = await createRow(harness);
    const seam = harness.manager.nativeStatusCapture(rowId)!;
    assert.deepEqual(seam.submit({
      busy: false,
      pendingInput: false,
      activity: ["Ready"],
      activeTasks: 0,
      activeShells: 0,
      support: { tasks: "supported", shells: "unsupported", input: "unsupported" },
    }), { accepted: true });
    const good = viewOf(harness, rowId);
    assert.equal(good.busy, false);
    assert.equal(good.activeTasks, 0);

    assert.deepEqual(seam.invalidate(), { accepted: true });
    const cleared = viewOf(harness, rowId);
    // Every observed value is unknown again — not a stale Ready, not a zero.
    assert.equal(cleared.busy, null);
    assert.equal(cleared.pendingInput, null);
    assert.equal(cleared.activeTasks, null);
    assert.equal(cleared.activeShells, null);
    assert.deepEqual(cleared.activity, []);
    // The capability statement is a fact about the backend, not about this
    // observation, so it survives.
    assert.deepEqual(cleared.statusSupport, { tasks: "supported", shells: "unsupported", input: "unsupported" });
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an accepted invalidation retires its capture generation so late callbacks cannot restore values", async () => {
  const harness = makeHarness("retire");
  try {
    const rowId = await createRow(harness);
    const first = harness.manager.nativeStatusCapture(rowId)!;
    assert.deepEqual(first.submit({
      busy: false,
      pendingInput: false,
      activity: ["Ready"],
      activeTasks: 0,
      activeShells: 0,
    }), { accepted: true });

    // A second capture minted from the SAME live generation is retired together with the
    // first: an observer failure is a fact about the run's observation, not one object.
    const sibling = harness.manager.nativeStatusCapture(rowId)!;

    assert.deepEqual(first.invalidate(), { accepted: true });
    const cleared = viewOf(harness, rowId);
    assert.equal(cleared.busy, null);
    assert.deepEqual(cleared.activity, []);

    // The delayed pre-failure callbacks of the retired generation are all refused, and
    // none of them restores a value: no stale Ready, no stale pending prompt, no stale
    // count, and no re-clearing churn either.
    for (const stale of [first, sibling]) {
      assert.deepEqual(
        stale.submit({ busy: false, pendingInput: false, activity: ["Ready"], activeTasks: 0, activeShells: 0 }),
        { accepted: false, code: "retired-capture" },
      );
      assert.deepEqual(stale.invalidate(), { accepted: false, code: "retired-capture" });
    }
    const stillClean = viewOf(harness, rowId);
    assert.equal(stillClean.busy, null, "a retired submit cannot restore a stale Ready");
    assert.equal(stillClean.pendingInput, null, "a retired submit cannot restore a stale pending prompt");
    assert.equal(stillClean.activeTasks, null, "a retired submit cannot restore a stale count");
    assert.equal(stillClean.activeShells, null, "a retired submit cannot restore a stale count");
    assert.deepEqual(stillClean.activity, []);

    // Recovery is real: the run is still live (nothing about the child changed), so a
    // freshly acquired capture binds the current generation and genuinely fresh
    // observations land again.
    const recovered = harness.manager.nativeStatusCapture(rowId)!;
    assert.notEqual(recovered, first);
    assert.deepEqual(recovered.submit({ busy: true, activeTasks: 2, activeShells: 0 }), { accepted: true });
    const back = viewOf(harness, rowId);
    assert.equal(back.busy, true);
    assert.equal(back.activeTasks, 2);
    assert.equal(back.activeShells, 0);

    // A retired capture still cannot act after recovery either, and a second honest
    // failure retires the recovered generation the same way.
    assert.deepEqual(first.submit({ busy: false }), { accepted: false, code: "retired-capture" });
    assert.deepEqual(recovered.invalidate(), { accepted: true });
    assert.deepEqual(recovered.submit({ busy: false, activeTasks: 0 }), {
      accepted: false,
      code: "retired-capture",
    });
    const clearedAgain = viewOf(harness, rowId);
    assert.equal(clearedAgain.busy, null);
    assert.equal(clearedAgain.activeTasks, null);
    assert.ok(harness.manager.nativeStatusCapture(rowId), "the live row can still arm a fresh capture");
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a replaced, exited, or disposed run never accepts old observer data", async () => {
  const harness = makeHarness("stale");
  try {
    const rowId = await createRow(harness);
    const seam = harness.manager.nativeStatusCapture(rowId)!;
    assert.deepEqual(seam.submit({ busy: true, activity: ["Working"] }), { accepted: true });

    // The child exits: the row's own observed values go with it, and the seam of
    // that incarnation can never put them back.
    const pty = harness.spawned.at(-1)!;
    pty.emitExit(0, 15);
    await settle();
    const exited = viewOf(harness, rowId);
    assert.equal(exited.lifecycle, "exited");
    assert.equal(exited.busy, null);
    assert.deepEqual(exited.activity, []);
    assert.equal(harness.manager.nativeStatusCapture(rowId), undefined, "an exited row offers no seam");
    assert.deepEqual(seam.submit({ busy: false, activity: ["Ready"] }), { accepted: false, code: "no-live-run" });
    assert.deepEqual(seam.invalidate(), { accepted: false, code: "no-live-run" });
    assert.equal(viewOf(harness, rowId).busy, null, "a stale callback restored nothing");

    // A new hosted row is a new run: the old seam is not its seam.
    const nextRow = await createRow(harness);
    assert.equal(harness.manager.nativeStatusCapture(nextRow)!.rowId, nextRow);
    assert.deepEqual(seam.submit({ busy: true }), { accepted: false, code: "no-live-run" });
    const fresh = viewOf(harness, nextRow);
    assert.equal(fresh.busy, null, "a replacement child inherits no observer data");
    assert.equal(Object.prototype.hasOwnProperty.call(fresh, "statusSupport"), false);

    // Disposal closes the door on the live seam too.
    const liveSeam = harness.manager.nativeStatusCapture(nextRow)!;
    assert.deepEqual(liveSeam.submit({ busy: true }), { accepted: true });
    await harness.manager.dispose();
    assert.deepEqual(liveSeam.submit({ busy: false }), { accepted: false, code: "no-live-run" });
    rmSync(harness.root, { recursive: true, force: true });
    return;
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a stopping hosted row refuses observer data and keeps requiring an explicit stop", async () => {
  const harness = makeHarness("stop-authority");
  try {
    const rowId = await createRow(harness);
    const seam = harness.manager.nativeStatusCapture(rowId)!;
    // Even a fully observed, fully idle-looking foreground with the provider's own
    // background counts at zero cannot make a hosted row safe to stop: the
    // conservative ownership pair is unknown, and it stays unknown.
    assert.deepEqual(seam.submit({
      busy: false, pendingInput: false, activeTasks: 0, activeShells: 0, activity: ["Ready"],
    }), { accepted: true });
    const view = viewOf(harness, rowId);
    assert.equal(view.busy, false);
    assert.equal(view.activeTasks, 0);
    assert.equal(view.backgroundTasks, null);
    assert.equal(view.backgroundShells, null);
    assert.deepEqual(await harness.manager.stop(rowId, { confirmed: false }), {
      status: "confirmation-required", forced: false,
    }, "a hosted provider row always requires its explicit stop confirmation");

    // The refused preflight did not fabricate anything either.
    const after = viewOf(harness, rowId);
    assert.equal(after.busy, false);
    assert.equal(after.backgroundTasks, null);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("the Pi status path is unchanged and never gains an applicability field", async () => {
  const harness = makeHarness("pi-unchanged");
  try {
    const piId = await harness.manager.create({ workspace: harness.workspace });
    await settle();
    const handlers = harness.registrar.handlers.get(piId);
    assert.ok(handlers !== undefined, "the Pi row registered exactly as before");
    const update: InstanceStatusUpdate = {
      busy: false,
      pendingInput: false,
      inputSurface: false,
      backgroundTasks: 0,
      backgroundShells: 0,
      activeTasks: 0,
      activeShells: 0,
      activity: ["Ready"],
    };
    handlers!.onStatus(update);
    const view = viewOf(harness, piId);
    assert.equal(view.busy, false);
    assert.equal(view.pendingInput, false);
    assert.equal(view.activeTasks, 0);
    assert.equal(view.activeShells, 0);
    assert.deepEqual(view.activity, ["Ready"]);
    assert.equal(Object.prototype.hasOwnProperty.call(view, "statusSupport"), false,
      "a Pi row's view is byte-compatible with the pre-native shape");

    // Its registration's failure paths stay unknown, exactly as before, and a native
    // seam never existed for it to be confused with.
    handlers!.onDisconnect();
    const disconnected = viewOf(harness, piId);
    assert.equal(disconnected.busy, null);
    assert.equal(disconnected.activeTasks, null);
    assert.equal(harness.manager.nativeStatusCapture(piId), undefined);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- *
 * Uncertain fresh-spawn revocation with retained route credentials
 * ------------------------------------------------------------------------- */

// FIXTURE-ONLY SCOPE. The status broker below is a real local broker this test
// creates and disposes; every other party is synthetic: the launch provider, the
// hosted-route fixture it hands back (shaped like `NativeClaudeHostedRoute`, whose
// `publish` only records), the observer, the MCP delegate, the review coordinator,
// and the PTY factory. No route file, marker, format, or host activation exists here.
//
// A spawn that THROWS is an UNKNOWN child outcome. Nothing below asserts whether a
// provider child exists, reads staged-artifact cleanup, or reads any retry policy;
// it never replays anything either. What it proves is the existing live
// authorization chain only: the exact status, MCP, and review registrations armed
// before the spawn are released in the same synchronous turn as the throw, the run
// never activates, and the retained bootstrap bytes (old token, old generation)
// authenticate nothing afterwards — on the same broker, or on a fresh broker that
// registered the same instance id — while an unrelated live row keeps all three.

const REVOCATION_MCP_SERVER_NAME = `pi_review_gate_${"c3".repeat(16)}`;

/** The retained route credentials of one launch: exactly what its request carried. */
interface RetainedRoute {
  readonly launchId: string;
  readonly conversationId: string;
  readonly hook: NativeHookBootstrap;
  readonly mcp: NativeMcpBootstrap;
  readonly review: NativeReviewBootstrap;
}

interface RevocationLaunch {
  readonly request: NativeCliLaunchRequest;
  readonly route: { readonly launchId: string; readonly conversationId: string } | undefined;
  readonly publishes: string[];
}

/** A synthetic observer that, like the Claude observer, offers a root SessionStart's identity. */
class RevocationObserver implements NativeStatusObserver {
  readonly hooks: NativeHookEvent[] = [];
  readonly identityVerdicts: boolean[] = [];
  disposeCount = 0;
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(event: NativeHookEvent): void {
    this.hooks.push(event);
    if (event.hook_event_name === "SessionStart" && event.agent_id === undefined && typeof event.session_id === "string") {
      const emit = this.context.emitConversationIdentity;
      this.identityVerdicts.push(emit === undefined ? false : emit(event.session_id));
    }
  }
  acceptFailure(): void { /* unused */ }
  dispose(): void { this.disposeCount += 1; }
}

class RevocationReviewHandle implements NativeReviewCoordinatorHandle {
  readonly requests: NativeReviewRequest[] = [];
  disposeCount = 0;
  async onReviewRequest(request: NativeReviewRequest): Promise<NativeReviewVerdict> {
    this.requests.push(request);
    return { action: "allow" };
  }
  noteToolActivity(): void { /* unused */ }
  async dispose(): Promise<void> { this.disposeCount += 1; }
}

class RevocationDelegate implements NativeMcpLaneDelegate {
  calls = 0;
  async listTools(): Promise<readonly { name: string; inputSchema: Record<string, unknown> }[]> {
    this.calls += 1;
    return [];
  }
  async callTool(): Promise<undefined> {
    this.calls += 1;
    return undefined;
  }
}

type RevocationFamily = "hook" | "mcp" | "review";

interface RevocationHarness {
  readonly root: string;
  readonly workspace: string;
  readonly manager: InstanceManager;
  readonly broker: Awaited<ReturnType<typeof createStatusBroker>>;
  readonly launches: RevocationLaunch[];
  readonly observers: Map<string, RevocationObserver>;
  readonly reviewHandles: Map<string, RevocationReviewHandle>;
  readonly hookHandlers: Map<string, NativeHookSourceHandlers>;
  readonly delegate: RevocationDelegate;
  readonly spawned: SpyPty[];
  releasesOf(id: string): Record<RevocationFamily, number>;
  brokerSources(): { readonly mcp: number; readonly review: number };
  /** Hold the next provider call open until `releaseProvider()`. */
  gateProvider(): void;
  releaseProvider(): void;
  readonly heldProviderCalls: number;
  setPtyFactory(next: (descriptor: InstanceSpawnDescriptor) => InstancePty): void;
}

async function makeRevocationHarness(label: string): Promise<RevocationHarness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `prg-native-status-${label}-`)));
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

  const broker = await createStatusBroker();
  const launches: RevocationLaunch[] = [];
  const observers = new Map<string, RevocationObserver>();
  const reviewHandles = new Map<string, RevocationReviewHandle>();
  const hookHandlers = new Map<string, NativeHookSourceHandlers>();
  const delegate = new RevocationDelegate();
  const spawned: SpyPty[] = [];
  const releases = new Map<string, number>();
  const bump = (family: RevocationFamily, id: string): void => {
    releases.set(`${family}:${id}`, (releases.get(`${family}:${id}`) ?? 0) + 1);
  };
  let gateNext = false;
  const held: (() => void)[] = [];
  let ptyFactory = (descriptor: InstanceSpawnDescriptor): InstancePty => {
    const pty = new SpyPty(descriptor);
    spawned.push(pty);
    return pty;
  };

  const provider: NativeCliLaunch = (backend, request) => {
    const route = request.claudeAttachRouting === undefined
      ? undefined
      : { launchId: randomBytes(16).toString("hex"), conversationId: randomUUID() };
    const launch: RevocationLaunch = { request, route, publishes: [] };
    launches.push(launch);
    const descriptor = {
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: home },
      cwd: request.workspace,
      ...(request.nativeMcp === undefined ? {} : {
        nativeMcp: {
          mcp: "prepared", backend, route: "claude-mcp-config-file", placement: "claude-tui",
          serverName: request.nativeMcp.serverName, args: [],
          lease: { root: "/synthetic/mcp-root", cleanup: () => Promise.resolve({ removed: true }) },
        },
      }),
      ...(request.nativeReview === undefined ? {} : {
        nativeReview: {
          review: "prepared", backend, route: "claude-plugin-dir", args: ["--plugin-dir", "/synthetic/plugin"], environment: {},
          lease: { root: "/synthetic/review-root", cleanup: () => Promise.resolve({ removed: [], preserved: [] }) },
        },
      }),
      ...(route === undefined ? {} : {
        claudeAttachRouting: {
          launchId: route.launchId,
          conversationId: route.conversationId,
          attached: false,
          refresh: async () => undefined,
          publish: async (conversationId: string) => {
            launch.publishes.push(conversationId);
            return true;
          },
        },
      }),
    } as unknown as NativeCliLaunchDescriptor;
    if (!gateNext) return descriptor;
    gateNext = false;
    return new Promise<NativeCliLaunchDescriptor>((resolve) => { held.push(() => resolve(descriptor)); });
  };

  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: new RecordingRegistrar(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: provider,
    // The real broker's own families, passed through with only a release counter
    // around each exact registration so its single release is observable.
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend, handlers) => {
        hookHandlers.set(instanceId, handlers);
        const registration = broker.registerNativeHookSource(instanceId, backend, handlers);
        return { bootstrap: registration.bootstrap, release: () => { bump("hook", instanceId); registration.release(); } };
      },
      registerNativeReviewSource: (instanceId, backend, handlers) => {
        const registration = broker.registerNativeReviewSource(instanceId, backend, handlers);
        return { bootstrap: registration.bootstrap, release: () => { bump("review", instanceId); registration.release(); } };
      },
    },
    nativeStatusObserverFactory: (context) => {
      const observer = new RevocationObserver(context);
      observers.set(context.rowId, observer);
      return observer;
    },
    nativeMcpLane: {
      registrar: {
        registerNativeMcpSource: (instanceId, backend, endpoint, options) => {
          const registration = broker.registerNativeMcpSource(instanceId, backend, endpoint, options);
          return {
            bootstrap: registration.bootstrap,
            release: () => { bump("mcp", instanceId); registration.release(); },
            liveConnection: () => registration.liveConnection?.(),
          };
        },
      },
      serverName: REVOCATION_MCP_SERVER_NAME,
      delegate,
      claudeContinuity: true,
    },
    nativeReviewLane: {
      create: (input) => {
        const handle = new RevocationReviewHandle();
        reviewHandles.set(input.rowId, handle);
        return handle;
      },
    },
    claudeAttachSlot: (rowId) => `slot-${rowId}`,
    ptyFactory: (descriptor) => ptyFactory(descriptor),
  });
  return {
    root,
    workspace,
    manager,
    broker,
    launches,
    observers,
    reviewHandles,
    hookHandlers,
    delegate,
    spawned,
    releasesOf: (id) => ({
      hook: releases.get(`hook:${id}`) ?? 0,
      mcp: releases.get(`mcp:${id}`) ?? 0,
      review: releases.get(`review:${id}`) ?? 0,
    }),
    brokerSources: () => ({
      mcp: (broker as unknown as { __nativeMcpLaneCountsForTests(): { sources: number } }).__nativeMcpLaneCountsForTests().sources,
      review: (broker as unknown as { __nativeReviewLaneCountsForTests(): { sources: number } }).__nativeReviewLaneCountsForTests().sources,
    }),
    gateProvider: () => { gateNext = true; },
    releaseProvider: () => { held.shift()?.(); },
    get heldProviderCalls() { return held.length; },
    setPtyFactory: (next) => { ptyFactory = next; },
  };
}

function retainedRouteOf(launch: RevocationLaunch): RetainedRoute {
  const { request, route } = launch;
  assert.ok(route !== undefined, "the fresh launch carries a hosted-route fixture");
  assert.ok(request.nativeHook !== undefined && request.nativeMcp !== undefined && request.nativeReview !== undefined,
    "status, MCP, and review were all armed before the provider ran");
  return {
    launchId: route.launchId,
    conversationId: route.conversationId,
    hook: request.nativeHook.bootstrap,
    mcp: request.nativeMcp.bootstrap,
    review: request.nativeReview.bootstrap,
  };
}

interface LineExchange {
  /** The first complete line the broker answered, if any. */
  readonly line: string | undefined;
  /** Whether the connection closed before any line arrived. */
  readonly closed: boolean;
}

/** One raw client exchange with a test-owned broker: write one line, read at most one line. */
async function exchangeLine(socketPath: string, line: string, timeoutMs = 3000): Promise<LineExchange> {
  const socket = createConnection(socketPath);
  socket.on("error", () => undefined);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("close", () => reject(new Error("test helper: connection closed before connect")));
    });
    return await new Promise<LineExchange>((resolve) => {
      let buffered = "";
      let settled = false;
      const finish = (result: LineExchange): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ line: undefined, closed: false }), timeoutMs);
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        const newline = buffered.indexOf("\n");
        if (newline !== -1) finish({ line: buffered.slice(0, newline), closed: false });
      });
      socket.once("close", () => finish({ line: undefined, closed: true }));
      socket.write(line);
    });
  } finally {
    socket.destroy();
  }
}

type ProbeVerdict = "accepted" | "refused" | "unexpected";

/**
 * Present every retained credential of one route to one broker endpoint: a root
 * SessionStart on the status family, a hello on the MCP family, and a Stop request
 * on the review family. Refusal is the broker's silent close with no answer line.
 */
async function probeRoute(
  socketPath: string,
  route: RetainedRoute,
  cwd: string,
): Promise<Record<RevocationFamily, ProbeVerdict>> {
  const verdict = (exchange: LineExchange, accepted: (line: string) => boolean): ProbeVerdict =>
    exchange.line === undefined
      ? (exchange.closed ? "refused" : "unexpected")
      : (accepted(exchange.line) ? "accepted" : "unexpected");
  const hook = await exchangeLine(socketPath, encodeNativeHookFrame({
    version: 1,
    type: "native_hook_event",
    instanceId: route.hook.instanceId,
    generation: route.hook.generation,
    backend: route.hook.backend,
    token: route.hook.token,
    hook_event_name: "SessionStart",
    session_id: route.conversationId,
    cwd,
    source: "startup",
  }));
  const mcp = await exchangeLine(socketPath, encodeNativeMcpHello(route.mcp));
  const review = await exchangeLine(socketPath, encodeNativeReviewRequestFrame({
    version: 1,
    type: "native_review_request",
    instanceId: route.review.instanceId,
    generation: route.review.generation,
    backend: route.review.backend,
    token: route.review.token,
    event: "Stop",
    sessionId: route.conversationId,
  }));
  return {
    hook: verdict(hook, (line) => decodeNativeHookAck(line)?.accepted === true),
    mcp: verdict(mcp, (line) => decodeNativeMcpServerFrame(line)?.type === "native_mcp_ready"),
    review: verdict(review, (line) => decodeNativeReviewServerFrame(line) !== undefined),
  };
}

async function untilTrue(condition: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

const REFUSED_EVERYWHERE: Record<RevocationFamily, ProbeVerdict> = Object.freeze({ hook: "refused", mcp: "refused", review: "refused" });
const ACCEPTED_EVERYWHERE: Record<RevocationFamily, ProbeVerdict> = Object.freeze({ hook: "accepted", mcp: "accepted", review: "accepted" });

test("a throwing fresh spawn retires its exact armed status, MCP, and review registrations; late SessionStart and retained route bootstraps are refused", async () => {
  const harness = await makeRevocationHarness("uncertain-spawn");
  const freshBrokers: Awaited<ReturnType<typeof createStatusBroker>>[] = [];
  try {
    // An unrelated row of the same manager and broker, live with all three families.
    const healthyId = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    await settle();
    assert.equal(harness.manager.list().find((row) => row.id === healthyId)?.lifecycle, "alive");
    const healthyLaunch = harness.launches[0]!;
    const healthyRoute = retainedRouteOf(healthyLaunch);

    // The fresh launch under test: its provider is held so a legitimate authenticated
    // SessionStart can arrive while no PTY has been requested yet.
    harness.gateProvider();
    const created = harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    await untilTrue(() => harness.heldProviderCalls === 1, "the fresh launch's provider to be invoked");
    const failedLaunch = harness.launches[1]!;
    const failedRoute = retainedRouteOf(failedLaunch);
    const failedId = failedRoute.hook.instanceId;
    assert.notEqual(failedId, healthyId);
    // The three bootstraps are this exact row's, from one broker endpoint and generation.
    for (const bootstrap of [failedRoute.hook, failedRoute.mcp, failedRoute.review]) {
      assert.equal(bootstrap.instanceId, failedId);
      assert.equal(bootstrap.backend, "claude");
      assert.equal(bootstrap.socketPath, harness.broker.socketPath);
      assert.equal(bootstrap.generation, harness.broker.generation);
    }
    assert.equal(failedRoute.mcp.claudeContinuity, true, "the hosted-route MCP lane is the continuity family");
    assert.ok(failedLaunch.request.claudeAttachRouting !== undefined, "the fresh request carried a route slot");
    assert.equal(failedLaunch.request.claudeAttachRouting.launchId, undefined, "a fresh launch names no saved launch id");
    const retainedBytes = JSON.stringify(failedRoute);
    const retained = JSON.parse(retainedBytes) as RetainedRoute;
    assert.deepEqual(harness.releasesOf(failedId), { hook: 0, mcp: 0, review: 0 });
    assert.deepEqual(harness.brokerSources(), { mcp: 2, review: 2 });
    const observer = harness.observers.get(failedId);
    assert.ok(observer !== undefined);

    // Before any PTY: the live registration authenticates (that is its purpose), the
    // event reaches the run's observer directly, and its identity claim is refused
    // because this run never activated. No conversation, publish, or launch id.
    const early = await exchangeLine(failedRoute.hook.socketPath, encodeNativeHookFrame({
      version: 1, type: "native_hook_event",
      instanceId: retained.hook.instanceId, generation: retained.hook.generation,
      backend: retained.hook.backend, token: retained.hook.token,
      hook_event_name: "SessionStart", session_id: retained.conversationId, cwd: harness.workspace, source: "startup",
    }));
    assert.equal(early.line === undefined ? undefined : decodeNativeHookAck(early.line)?.accepted, true,
      "the pre-spawn authenticated SessionStart is acknowledged by the live registration");
    await untilTrue(() => observer.hooks.length === 1, "the pre-spawn SessionStart to reach the observer");
    assert.deepEqual(observer.identityVerdicts, [false], "an unactivated run accepts no conversation identity");
    assert.equal(harness.manager.readNativeConversationIdentity(failedId)?.conversationId, undefined);
    assert.equal(harness.manager.hasProvedNativeConversation(failedId), false);

    // The spawn: registrations are still exactly armed when the factory runs; a
    // synchronous in-spawn delivery is offered; then the factory throws. A microtask
    // queued inside the factory runs only after the manager's synchronous handling of
    // that throw, so it observes what that same turn retired, and it then offers a
    // late delivery as if the broker had admitted it just before the release.
    let atSpawn: { releases: Record<RevocationFamily, number>; sources: { mcp: number; review: number } } | undefined;
    let afterThrowTurn: {
      releases: Record<RevocationFamily, number>;
      sources: { mcp: number; review: number };
      hooksBeforeLate: number;
      hooksAfterLate: number;
    } | undefined;
    const lateEvent = (): NativeHookEvent => ({
      backend: "claude", hook_event_name: "SessionStart", session_id: retained.conversationId,
      cwd: harness.workspace, source: "startup",
    });
    let spawnAttempts = 0;
    harness.setPtyFactory(() => {
      spawnAttempts += 1;
      atSpawn = { releases: harness.releasesOf(failedId), sources: harness.brokerSources() };
      harness.hookHandlers.get(failedId)!.onEvent(lateEvent());
      queueMicrotask(() => {
        const hooksBeforeLate = observer.hooks.length;
        const snapshot = { releases: harness.releasesOf(failedId), sources: harness.brokerSources() };
        harness.hookHandlers.get(failedId)!.onEvent(lateEvent());
        afterThrowTurn = { ...snapshot, hooksBeforeLate, hooksAfterLate: observer.hooks.length };
      });
      throw new Error("synthetic spawn failure: the child outcome is unknown");
    });
    harness.releaseProvider();
    await created;
    await settle();

    assert.equal(spawnAttempts, 1, "the factory was asked exactly once; nothing was retried");
    assert.deepEqual(atSpawn?.releases, { hook: 0, mcp: 0, review: 0 }, "all three registrations were armed at the spawn");
    assert.deepEqual(atSpawn?.sources, { mcp: 2, review: 2 });
    assert.deepEqual(observer.identityVerdicts, [false, false], "the in-spawn delivery claimed no identity either");
    assert.ok(afterThrowTurn !== undefined);
    assert.deepEqual(afterThrowTurn.releases, { hook: 1, mcp: 1, review: 1 },
      "the throw's own synchronous turn released the exact three registrations");
    assert.deepEqual(afterThrowTurn.sources, { mcp: 1, review: 1 }, "only the unrelated row's sources remain");
    assert.equal(afterThrowTurn.hooksAfterLate, afterThrowTurn.hooksBeforeLate, "a late dispatch never reaches the retired run");

    // The failed fresh row: retired, never activated, nothing proved or associated.
    assert.equal(harness.manager.list().find((row) => row.id === failedId)?.lifecycle, "error");
    assert.deepEqual(harness.releasesOf(failedId), { hook: 1, mcp: 1, review: 1 }, "each release happened exactly once");
    assert.equal(observer.disposeCount, 1);
    await untilTrue(() => harness.reviewHandles.get(failedId)?.disposeCount === 1, "the failed run's review coordinator disposal");
    assert.equal(harness.manager.nativeStatusCapture(failedId), undefined);
    const failedIdentity = harness.manager.readNativeConversationIdentity(failedId);
    assert.equal(failedIdentity?.conversationId, undefined, "no conversation is saved for the failed fresh row");
    assert.equal(failedIdentity?.claudeAttachLaunchId, undefined, "no reusable launch id is associated");
    assert.equal(harness.manager.hasProvedNativeConversation(failedId), false);
    assert.deepEqual(failedLaunch.publishes, [], "the hosted route was never published");

    // The retained exact bytes, after the synchronous release, on the same broker.
    assert.deepEqual(await probeRoute(harness.broker.socketPath, retained, harness.workspace), REFUSED_EVERYWHERE);
    assert.equal(observer.hooks.length, afterThrowTurn.hooksAfterLate, "no refused probe reached the observer");
    assert.equal(harness.reviewHandles.get(failedId)!.requests.length, 0, "no review was requested of the failed run");
    assert.equal(harness.delegate.calls, 0, "no MCP request reached the delegate");
    assert.deepEqual(harness.brokerSources(), { mcp: 1, review: 1 });

    // A fresh broker generation that registered the SAME instance id in all three
    // families: the retained bytes (old generation, old tokens) still authenticate
    // nothing, while that broker's own fresh bootstraps do (the probe's positive control).
    const fresh = await createStatusBroker();
    freshBrokers.push(fresh);
    assert.notEqual(fresh.generation, retained.hook.generation);
    const freshCalls = { hook: 0, mcp: 0, review: 0 };
    const freshHook = fresh.registerNativeHookSource(failedId, "claude", {
      onEvent: () => { freshCalls.hook += 1; },
      onFailure: () => undefined,
    });
    const freshMcp = fresh.registerNativeMcpSource(failedId, "claude", {
      listTools: async () => { freshCalls.mcp += 1; return []; },
      callTool: async () => { freshCalls.mcp += 1; return { content: [] }; },
    }, { claudeContinuity: true });
    const freshReview = fresh.registerNativeReviewSource(failedId, "claude", {
      onReviewRequest: async () => { freshCalls.review += 1; return { action: "allow" }; },
    });
    assert.deepEqual(await probeRoute(fresh.socketPath, retained, harness.workspace), REFUSED_EVERYWHERE,
      "a same-id registration on a new generation never adopts retained credentials");
    assert.deepEqual(freshCalls, { hook: 0, mcp: 0, review: 0 });
    const freshRoute: RetainedRoute = {
      launchId: retained.launchId,
      conversationId: retained.conversationId,
      hook: freshHook.bootstrap,
      mcp: freshMcp.bootstrap,
      review: freshReview.bootstrap,
    };
    assert.deepEqual(await probeRoute(fresh.socketPath, freshRoute, harness.workspace), ACCEPTED_EVERYWHERE);
    await untilTrue(() => freshCalls.hook === 1 && freshCalls.review === 1, "the fresh broker's own deliveries");
    freshHook.release();
    freshMcp.release();
    freshReview.release();
    // Nothing on the fresh broker touched the manager's failed row.
    assert.equal(observer.hooks.length, afterThrowTurn.hooksAfterLate);
    assert.equal(harness.manager.readNativeConversationIdentity(failedId)?.conversationId, undefined);

    // The unrelated live row kept every exact registration through all of the above,
    // and its own SessionStart still proves and publishes — the path the failed row lacked.
    assert.deepEqual(harness.releasesOf(healthyId), { hook: 0, mcp: 0, review: 0 });
    const healthyObserver = harness.observers.get(healthyId)!;
    assert.equal(healthyObserver.disposeCount, 0);
    assert.equal(harness.reviewHandles.get(healthyId)!.disposeCount, 0);
    assert.deepEqual(await probeRoute(harness.broker.socketPath, healthyRoute, harness.workspace), ACCEPTED_EVERYWHERE);
    await untilTrue(() => healthyObserver.identityVerdicts.length === 1, "the unrelated row's SessionStart");
    assert.deepEqual(healthyObserver.identityVerdicts, [true]);
    await untilTrue(() => harness.reviewHandles.get(healthyId)!.requests.length === 1, "the unrelated row's review");
    await untilTrue(() => healthyLaunch.publishes.length === 1, "the unrelated row's route publication");
    assert.deepEqual(healthyLaunch.publishes, [healthyRoute.conversationId]);
    await untilTrue(() => harness.manager.readNativeConversationIdentity(healthyId)?.claudeAttachLaunchId === healthyRoute.launchId,
      "the unrelated row's launch association");
    assert.equal(harness.manager.readNativeConversationIdentity(healthyId)?.conversationId, healthyRoute.conversationId);

    // The retained bytes the test held were never rewritten by anything above, and the
    // failed row still has no saved association.
    assert.equal(JSON.stringify(retainedRouteOf(failedLaunch)), retainedBytes);
    assert.equal(JSON.stringify(retained), retainedBytes);
    assert.deepEqual(failedLaunch.publishes, []);
    assert.equal(harness.manager.readNativeConversationIdentity(failedId)?.claudeAttachLaunchId, undefined);
  } finally {
    await disposeInstanceManager(harness.manager);
    for (const fresh of freshBrokers) await fresh.dispose();
    await harness.broker.dispose();
    rmSync(harness.root, { recursive: true, force: true });
  }
});
