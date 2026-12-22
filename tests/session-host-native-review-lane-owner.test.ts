/**
 * #736 slice 3c: focused tests for the host's native review lane owner
 * (`src/session-host/native-review-lane-owner.ts`).
 *
 * These drive the REAL persisted settings reader against REAL settings files in
 * a test-owned temporary root — no second settings store and no fake reader is
 * substituted for the one the host uses, because "a fresh read of what the
 * sidebar editor saved, at THIS arm" is the whole contract. Only the coordinator
 * construction is recorded, so a refusal can be proven to have constructed
 * nothing at all, and an arm can be inspected for the exact facts the host hands
 * its coordinator (this row's workspace and checkpoint directory, this backend's
 * own switch, and this host's ONE admitted Pi executable).
 *
 * Every temporary root is created by this file and removed by it, and no
 * pre-existing file is touched.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";

import type { ReviewGateConfig } from "../src/config";
import type {
  NativeReviewCoordinatorDependencies,
  NativeReviewCoordinator,
} from "../src/session-host/native-review-coordinator";
import { createNativeReviewCoordinator } from "../src/session-host/native-review-coordinator";
import type { NativeReviewCoordinatorHandle } from "../src/session-host/instances";
import type { NativeHookBackgroundMember } from "../src/session-host/native-hook-protocol";
import type { NativeReviewRequest } from "../src/session-host/native-review-hook-protocol";
import {
  NATIVE_REVIEW_CLAUDE_BACKGROUND_DETAIL,
  NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL,
  NATIVE_REVIEW_MANAGED_TASK_DETAIL,
  NATIVE_REVIEW_NO_BACKGROUND_DETAIL,
  NATIVE_REVIEW_EVIDENCE_SETTINGS_UNCONFIRMED,
  createNativeReviewLaneOwner,
  nativeReviewLaneBackgroundState,
  nativeReviewLaneCombinedBackgroundState,
  type HostNativeReviewLaneOwner,
  type NativeReviewBackgroundCensus,
  type NativeReviewEvidenceSettingsListener,
  type NativeReviewManagedTaskCensus,
} from "../src/session-host/native-review-lane-owner";
import type { PersistedReviewGateSource } from "../src/session-host/persisted-review-gate-snapshot";

import { acquireReviewStore } from "../src/session-host/native-review-recovery";
import { createState } from "../src/state";

const PI_FILE = "/synthetic/pi/dist/cli.js";

const ownedRoots: string[] = [];

afterEach(async () => {
  const roots = ownedRoots.splice(0);
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test("#1217 only one verified lane can recover a saved provider conversation and workspace", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "native-review-identity-"));
  ownedRoots.push(agentDir);
  const workspace = join(agentDir, "workspace");
  await mkdir(workspace);
  let verified = true;
  const acquire = (backend = "claude", id = "conversation", cwd = workspace) =>
    acquireReviewStore({ agentDir, verified: () => verified }, backend, id, cwd);
  const first = await acquire();
  try {
    await first.store.save(createState(), { waveRoots: [], bundles: [] }, undefined, { mark: 7 });
    await assert.rejects(acquire(), /already owned/);
    for (const other of [await acquire("codex"), await acquire("claude", "different"), await acquire("claude", "conversation", agentDir)]) {
      assert.equal(other.restored, undefined);
      other.release();
    }
  } finally { first.release(); }
  verified = false;
  await assert.rejects(acquire(), /unverified/);
  verified = true;
  const reopened = await acquire();
  assert.deepEqual(reopened.restored?.primaryIntake, { mark: 7 });
  reopened.release();
  const original = JSON.parse(await readFile(first.store.path, "utf8"));
  original.primaryIntake.mark = 8;
  const corrupted = JSON.stringify(original);
  await writeFile(first.store.path, corrupted);
  await assert.rejects(acquire(), /integrity/i);
  assert.equal(await readFile(first.store.path, "utf8"), corrupted);
});

interface LaneHarness {
  readonly root: string;
  readonly settingsPath: string;
  readonly source: PersistedReviewGateSource;
  readonly owner: HostNativeReviewLaneOwner;
  /** Every coordinator the owner constructed, in order, with the deps it got. */
  readonly arms: { readonly deps: NativeReviewCoordinatorDependencies; readonly handle: NativeReviewCoordinatorHandle }[];
  writeSettings(value: unknown): Promise<void>;
  removeSettings(): Promise<void>;
  dispose(): Promise<void>;
}

/** A settings document the persisted reader accepts, with the two switches set. */
function settings(claude: boolean | undefined, codex: boolean | undefined, enabled = true): unknown {
  return {
    enabled,
    reviewerTimeoutMs: 30_000,
    review: {
      activeReviewers: [],
      ...(claude === undefined ? {} : { primaryClaudeCodeEnabled: claude }),
      ...(codex === undefined ? {} : { primaryCodexEnabled: codex }),
    },
  };
}

async function createLaneHarness(options: {
  readonly initial?: unknown;
  readonly env?: NodeJS.ProcessEnv;
  readonly readSnapshot?: (source: PersistedReviewGateSource) => never;
  /** Replaces the recording factory, e.g. to make construction itself throw. */
  readonly createCoordinator?: (deps: NativeReviewCoordinatorDependencies) => NativeReviewCoordinatorHandle;
} = {}): Promise<LaneHarness> {
  const root = await mkdtemp(join(tmpdir(), "prg-native-review-lane-"));
  ownedRoots.push(root);
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  const settingsPath = join(root, "review-gate.json");
  if (options.initial !== undefined) await writeFile(settingsPath, JSON.stringify(options.initial), "utf8");

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    // The persisted reader's own explicit-override rule: one absolute path this
    // test owns, so the snapshot is this file and nothing the machine has.
    PI_REVIEW_GATE_CONFIG: settingsPath,
    ...options.env,
  };
  const source: PersistedReviewGateSource = { env, agentDir, resolvedHomeDir: join(root, "home") };

  const arms: LaneHarness["arms"] = [];
  const owner = createNativeReviewLaneOwner({
    settings: source,
    admittedPiCommand: PI_FILE,
    testHooks: {
      ...(options.readSnapshot === undefined ? {} : { readSnapshot: options.readSnapshot }),
      createCoordinator: options.createCoordinator ?? ((deps): NativeReviewCoordinatorHandle => {
        const handle: NativeReviewCoordinatorHandle = {
          onReviewRequest: async () => ({ action: "allow" as const }),
          noteToolActivity: () => undefined,
          dispose: async () => undefined,
        };
        arms.push({ deps, handle });
        return handle;
      }),
    },
  });

  let disposed = false;
  return {
    root,
    settingsPath,
    source,
    owner,
    arms,
    async writeSettings(value) {
      await writeFile(settingsPath, JSON.stringify(value), "utf8");
    },
    async removeSettings() {
      await rm(settingsPath, { force: true });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
    },
  };
}

const CLAUDE_ARM = { rowId: "row-1", backend: "claude" as const, workspace: "/row/workspace", checkpointAgentDir: "/row/checkpoint" };
const CODEX_ARM = { rowId: "row-2", backend: "codex" as const, workspace: "/row/workspace", checkpointAgentDir: "/row/checkpoint" };

// ---------------------------------------------------------------------------
// The opt-in decision, re-read at every arm
// ---------------------------------------------------------------------------

test("a backend whose own switch is Off arms no lane and constructs nothing", async () => {
  const lane = await createLaneHarness({ initial: settings(false, true) });
  try {
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "Claude's switch is Off");
    assert.deepEqual(lane.arms, [], "a refusal constructs no coordinator");
    // The other backend's switch answers only for itself.
    assert.notEqual(lane.owner.create(CODEX_ARM), undefined, "Codex's switch is On");
    assert.equal(lane.arms.length, 1);
  } finally {
    await lane.dispose();
  }
});

test("an absent switch is Off: the persisted default never arms a lane", async () => {
  const lane = await createLaneHarness({ initial: settings(undefined, undefined) });
  try {
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined);
    assert.equal(lane.owner.create(CODEX_ARM), undefined);
    assert.deepEqual(lane.arms, []);
  } finally {
    await lane.dispose();
  }
});

test("the master Review switch wins over both per-backend switches", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true, false) });
  try {
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "the whole review gate is Off");
    assert.equal(lane.owner.create(CODEX_ARM), undefined);
    assert.deepEqual(lane.arms, []);
  } finally {
    await lane.dispose();
  }
});

test("a missing, unreadable, malformed, or invalid settings file arms no lane", async () => {
  const missing = await createLaneHarness();
  try {
    assert.equal(missing.owner.create(CLAUDE_ARM), undefined, "no settings file exists");
    assert.deepEqual(missing.arms, []);
  } finally {
    await missing.dispose();
  }

  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    assert.notEqual(lane.owner.create(CLAUDE_ARM), undefined, "the same owner arms when the file is valid");
    await lane.writeSettings("{ not json");
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "a malformed document is not a settings state");
    await lane.writeSettings(JSON.stringify({ enabled: "yes" }));
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "a document a Save would reject is not a settings state");
    await lane.writeSettings(JSON.stringify({ enabled: true, review: { primaryClaudeCodeEnabled: "true" } }));
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "a non-boolean switch is never exactly true");
    assert.equal(lane.arms.length, 1, "every refusal after the first constructed nothing");
  } finally {
    await lane.dispose();
  }
});

test("a settings read that throws is the same refusal, never a lane and never an error", async () => {
  const lane = await createLaneHarness({
    initial: settings(true, true),
    readSnapshot: () => {
      throw new Error("the settings root could not be read");
    },
  });
  try {
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined);
    assert.deepEqual(lane.arms, []);
  } finally {
    await lane.dispose();
  }
});

test("a coordinator factory that throws is the same refusal, never an error reaching the arm", async () => {
  let reached = 0;
  const lane = await createLaneHarness({
    initial: settings(true, true),
    createCoordinator: (): NativeReviewCoordinatorHandle => {
      reached += 1;
      throw new Error("the coordinator could not be constructed");
    },
  });
  try {
    // The opt-in was On, so this throw is the owner's to absorb: it is the same
    // `undefined` a refused arm returns, and it never reaches the launch.
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "a throwing factory is the same refusal the opt-in gives");
    assert.equal(reached, 1, "the factory was actually reached, so the throw is the owner's to absorb");
    assert.equal(lane.owner.create(CODEX_ARM), undefined, "a later arm is contained the same way");
    assert.equal(reached, 2, "each arm is attempted once");
    assert.deepEqual(lane.arms, [], "no coordinator survived");
  } finally {
    await lane.dispose();
  }
});

test("the global kill switch arms no lane even when both switches are On", async () => {
  const lane = await createLaneHarness({
    initial: settings(true, true),
    env: { PI_REVIEW_GATE_DISABLED: "1" },
  });
  try {
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "the kill switch is not a review opt-in");
    assert.equal(lane.owner.create(CODEX_ARM), undefined);
    assert.deepEqual(lane.arms, []);
  } finally {
    await lane.dispose();
  }
});

test("every arm re-reads the file, so a switch that moved between arms is honored", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    assert.notEqual(lane.owner.create(CLAUDE_ARM), undefined, "On at the first arm");
    await lane.writeSettings(settings(false, true));
    assert.equal(lane.owner.create(CLAUDE_ARM), undefined, "Off before the next arm, with no host restart");
    await lane.writeSettings(settings(true, true));
    assert.notEqual(lane.owner.create(CLAUDE_ARM), undefined, "On again at the arm after that");
    assert.equal(lane.arms.length, 2);
  } finally {
    await lane.dispose();
  }
});

// ---------------------------------------------------------------------------
// What an armed lane is given
// ---------------------------------------------------------------------------

test("an armed lane gets this row's facts and this host's one admitted Pi executable", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    const handle = lane.owner.create(CLAUDE_ARM);
    assert.ok(handle, "the switch is On, so this row gets a lane");
    assert.equal(lane.arms.length, 1);
    const deps = lane.arms[0]!.deps;
    assert.equal(deps.backend, "claude");
    assert.equal(deps.workspace, CLAUDE_ARM.workspace);
    assert.equal(deps.checkpointAgentDir, CLAUDE_ARM.checkpointAgentDir);
    assert.equal(deps.admittedPiCommand, PI_FILE, "the host's already-resolved Pi, never a second resolution");

    const codex = lane.owner.create(CODEX_ARM);
    assert.ok(codex);
    assert.equal(lane.arms[1]!.deps.backend, "codex");
    assert.equal(lane.arms[1]!.deps.admittedPiCommand, PI_FILE);
  } finally {
    await lane.dispose();
  }
});

test("#1217 the manager's conversation proof reaches the coordinator unchanged, and is absent when the manager has none", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    const recovery = { agentDir: "/row/agent", verified: (sessionId: string) => sessionId === "session-1" };
    lane.owner.create({ ...CLAUDE_ARM, recovery });
    lane.owner.create({ ...CODEX_ARM, recovery });
    lane.owner.create(CLAUDE_ARM);
    const seen = lane.arms.map(({ deps }) => deps as { readonly recovery?: unknown });
    assert.equal(seen[0]!.recovery, recovery);
    assert.equal(seen[1]!.recovery, recovery);
    assert.equal("recovery" in seen[2]!, false);
  } finally {
    await lane.dispose();
  }
});

test("readConfig re-reads persisted settings on every call and yields undefined when they stop being readable", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    lane.owner.create(CLAUDE_ARM);
    const readConfig = lane.arms[0]!.deps.readConfig;

    const first = readConfig();
    assert.ok(first, "the settings are readable now");
    assert.equal(first!.reviewerTimeoutMs, 30_000);

    // The very next call sees the file as it is now: no cache, no snapshot.
    await lane.writeSettings({ ...settings(true, true) as Record<string, unknown>, reviewerTimeoutMs: 45_000 });
    const second = readConfig() as ReviewGateConfig;
    assert.equal(second.reviewerTimeoutMs, 45_000, "every call reads the current file");

    // Mid-run Off: the next request of a live lane sees it and stops reviewing.
    await lane.writeSettings(settings(false, true));
    assert.equal((readConfig() as ReviewGateConfig).review?.primaryClaudeCodeEnabled, false);

    // Unreadable is `undefined`, which the coordinator reads as allow-with-notice
    // or close-window — never as a reviewer running on a stale guess.
    await lane.removeSettings();
    assert.equal(readConfig(), undefined, "a file that is gone is not a settings state");
    await writeFile(lane.settingsPath, "not json at all", "utf8");
    assert.equal(readConfig(), undefined, "a malformed file is not a settings state");
    await lane.writeSettings(settings(true, true));
    assert.notEqual(readConfig(), undefined, "and a readable file is readable again, still without a restart");
  } finally {
    await lane.dispose();
  }
});

test("the host's facts are bound once, so a later caller mutation cannot redirect or switch the read", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    const other = join(lane.root, "other-gate.json");
    await writeFile(other, JSON.stringify(settings(false, false)), "utf8");
    lane.owner.create(CLAUDE_ARM);
    const readConfig = lane.arms[0]!.deps.readConfig;
    assert.notEqual(readConfig(), undefined);
    // The owner froze its own copy of the source at construction, so the
    // caller's object is not what a later read consults — neither its path nor
    // its kill switch.
    lane.source.env.PI_REVIEW_GATE_DISABLED = "1";
    (lane.source.env as Record<string, string>).PI_REVIEW_GATE_CONFIG = other;
    const still = readConfig() as ReviewGateConfig;
    assert.equal(still.review?.primaryClaudeCodeEnabled, true,
      "the owner still reads the path it bound, not one the caller pointed at later");
  } finally {
    await lane.dispose();
  }
});

// ---------------------------------------------------------------------------
// The default coordinator is the real one
// ---------------------------------------------------------------------------

test("without a test seam the owner constructs the real Pi-free coordinator", async () => {
  const root = await mkdtemp(join(tmpdir(), "prg-native-review-lane-real-"));
  ownedRoots.push(root);
  const settingsPath = join(root, "review-gate.json");
  await writeFile(settingsPath, JSON.stringify(settings(true, true)), "utf8");
  const workspace = join(root, "workspace");
  const checkpoint = join(root, "checkpoint");
  await mkdir(workspace);
  await mkdir(checkpoint);
  const owner = createNativeReviewLaneOwner({
    settings: {
      env: { PI_REVIEW_GATE_CONFIG: settingsPath, HOME: join(root, "home") },
      agentDir: join(root, "agent"),
      resolvedHomeDir: join(root, "home"),
    },
    admittedPiCommand: PI_FILE,
  });
  const handle = owner.create({ rowId: "row-real", backend: "claude", workspace, checkpointAgentDir: checkpoint });
  assert.ok(handle, "the switch is On");
  assert.equal(typeof handle.onReviewRequest, "function");
  assert.equal(typeof handle.noteToolActivity, "function");
  assert.equal(typeof handle.dispose, "function");
  // The returned object IS the real coordinator, so its Pi-free surface exists.
  assert.equal((handle as unknown as NativeReviewCoordinator).activityTracked, false);
  assert.deepEqual(await handle.dispose(), { unreviewedConversations: 0 });

  // And with the switch Off the same owner constructs nothing at all.
  await writeFile(settingsPath, JSON.stringify(settings(false, false)), "utf8");
  assert.equal(owner.create({ rowId: "row-real", backend: "claude", workspace, checkpointAgentDir: checkpoint }), undefined);
});

// ---------------------------------------------------------------------------
// The background mapping the lane answers from
// ---------------------------------------------------------------------------

const request = (backgroundTasks?: readonly NativeHookBackgroundMember[]): NativeReviewRequest => ({
  backend: "claude",
  event: "Stop",
  sessionId: "session-1",
  ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
});

test("the Claude background mapping reads the provider's own membership projection", () => {
  assert.deepEqual(nativeReviewLaneBackgroundState("claude", request()), {
    state: "unknown",
    detail: NATIVE_REVIEW_NO_BACKGROUND_DETAIL,
  }, "an absent array is never read as idle");
  assert.deepEqual(nativeReviewLaneBackgroundState("claude", request([])), { state: "idle" },
    "a positively observed empty set is idle");
  assert.deepEqual(nativeReviewLaneBackgroundState("claude", request([
    { id: "task-a", kind: "shell" },
    { id: "task-b", kind: "task" },
  ])), { state: "running", count: 2 }, "membership is the count the deferral reports");
});

test("Codex reads its owned census: both sides observed decide, anything else is unknown", () => {
  const codexRequest: NativeReviewRequest = { ...request([{ id: "task-a", kind: "shell" }]), backend: "codex" };
  const unknown = { state: "unknown", detail: NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL };
  assert.deepEqual(nativeReviewLaneBackgroundState("codex", codexRequest), unknown,
    "no census reader never certifies a workspace, whatever the request carries");
  assert.deepEqual(nativeReviewLaneBackgroundState("codex", request([]), () => ({ tasks: 0, shells: 0 })), { state: "idle" });
  assert.deepEqual(nativeReviewLaneBackgroundState("codex", request(), () => ({ tasks: 1, shells: 2 })),
    { state: "running", count: 3 }, "tasks and shells both defer, summed");
  for (const census of [
    { tasks: null, shells: 0 },
    { tasks: 0, shells: null },
    { tasks: -1, shells: 0 },
    { tasks: 0.5, shells: 0 },
    { tasks: Number.NaN, shells: 0 },
  ]) {
    assert.deepEqual(nativeReviewLaneBackgroundState("codex", request(), () => census), unknown, JSON.stringify(census));
  }
  assert.deepEqual(nativeReviewLaneBackgroundState("codex", request(), () => { throw new Error("census gone"); }), unknown,
    "a throwing census reader is contained and read as unknown");
  // The unknown details are bounded single-line notice text: the coordinator
  // folds them into a verdict's userMessage, which the transport bounds.
  for (const detail of [
    NATIVE_REVIEW_NO_BACKGROUND_DETAIL, NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL, NATIVE_REVIEW_CLAUDE_BACKGROUND_DETAIL,
  ]) {
    assert.ok(detail.length > 0 && detail.length < 200);
    assert.equal(/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(detail), false);
  }
});

test("the lane's background seam is the mapping, applied to this backend", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    lane.owner.create(CODEX_ARM);
    assert.deepEqual(await lane.arms[0]!.deps.backgroundState(request([])), {
      state: "unknown",
      detail: NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL,
    }, "an arm without the manager's census reader stays unknown");
    let census = { tasks: 0 as number | null, shells: 1 as number | null };
    // #824: with no managed task active for the session, the provider census decides.
    lane.owner.create({ ...CODEX_ARM, backgroundCensus: () => census, managedTaskCensus: async () => 0 });
    const deps = lane.arms[1]!.deps;
    assert.deepEqual(await deps.backgroundState(request([])), { state: "running", count: 1 },
      "the manager's census for this row is what the coordinator sees");
    census = { tasks: 0, shells: 0 };
    assert.deepEqual(await deps.backgroundState(request([])), { state: "idle" }, "read fresh at every Stop");
  } finally {
    await lane.dispose();
  }
});

// ---------------------------------------------------------------------------
// #824: the session's managed tasks, combined with the provider's own state
// ---------------------------------------------------------------------------

const MANAGED_UNKNOWN = { state: "unknown", detail: NATIVE_REVIEW_MANAGED_TASK_DETAIL };

test("#824 both backends add the session's managed count to the provider's own state", async () => {
  const claudeIdle = request([]);
  const claudeRunning = request([{ id: "task-a", kind: "shell" }]);
  const codex: NativeReviewRequest = { ...request(), backend: "codex" };
  const managed = (count: number | null): NativeReviewManagedTaskCensus => async () => count;

  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("claude", claudeIdle, undefined, managed(0)), { state: "idle" });
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("claude", claudeIdle, undefined, managed(2)),
    { state: "running", count: 2 }, "managed work alone defers a provider-idle Claude row");
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("claude", claudeRunning, undefined, managed(0)),
    { state: "running", count: 1 }, "provider work still defers when no managed work is active");
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("claude", claudeRunning, undefined, managed(3)),
    { state: "running", count: 4 }, "both sides are summed");

  const codexCensus = (tasks: number, shells: number) => () => ({ tasks, shells });
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", codex, codexCensus(0, 0), managed(0)), { state: "idle" });
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", codex, codexCensus(0, 0), managed(1)),
    { state: "running", count: 1 }, "managed work alone defers a provider-idle Codex row");
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", codex, codexCensus(1, 1), managed(0)),
    { state: "running", count: 2 }, "Codex provider work still defers");
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", codex, codexCensus(1, 2), managed(4)),
    { state: "running", count: 7 });
});

test("#824 a missing, invalid, throwing, or rejecting managed census is unknown for both backends", async () => {
  const cases: [string, NativeReviewManagedTaskCensus | undefined][] = [
    ["absent reader", undefined],
    ["null", async () => null],
    ["negative", async () => -1],
    ["fractional", async () => 0.5],
    ["NaN", async () => Number.NaN],
    ["infinite", async () => Number.POSITIVE_INFINITY],
    ["unsafe", async () => Number.MAX_SAFE_INTEGER + 1],
    ["string", (async () => "0") as unknown as NativeReviewManagedTaskCensus],
    ["undefined", (async () => undefined) as unknown as NativeReviewManagedTaskCensus],
    ["synchronous number", (() => 0) as unknown as NativeReviewManagedTaskCensus],
    ["throws", () => { throw new Error("census gone"); }],
    ["rejects", async () => { throw new Error("census rejected"); }],
  ];
  for (const [label, reader] of cases) {
    // A synchronous number is accepted by `await`; every other case must block.
    const expected = label === "synchronous number" ? { state: "idle" } : MANAGED_UNKNOWN;
    assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("claude", request([]), undefined, reader), expected,
      `claude: ${label}`);
    assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", { ...request(), backend: "codex" },
      () => ({ tasks: 0, shells: 0 }), reader), expected, `codex: ${label}`);
  }
  // A provider unknown keeps its own detail whatever the managed side answers.
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("claude", request(), undefined, async () => 0), {
    state: "unknown", detail: NATIVE_REVIEW_NO_BACKGROUND_DETAIL,
  });
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", { ...request(), backend: "codex" },
    () => ({ tasks: null, shells: 0 }), async () => 0), { state: "unknown", detail: NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL });
  // A provider count that would overflow with the managed side is never a guess.
  assert.deepEqual(await nativeReviewLaneCombinedBackgroundState("codex", { ...request(), backend: "codex" },
    () => ({ tasks: Number.MAX_SAFE_INTEGER, shells: 0 }), async () => 1), MANAGED_UNKNOWN);
});

test("#824 an armed lane asks the managed census for exactly the request's session, fresh at every Stop", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    const asked: string[] = [];
    let count: number | null = 1;
    const managedTaskCensus: NativeReviewManagedTaskCensus = async (sessionId) => {
      asked.push(sessionId);
      return count;
    };
    lane.owner.create({ ...CLAUDE_ARM, managedTaskCensus });
    lane.owner.create({ ...CODEX_ARM, backgroundCensus: () => ({ tasks: 0, shells: 0 }), managedTaskCensus });
    const [claude, codex] = [lane.arms[0]!.deps, lane.arms[1]!.deps];

    assert.deepEqual(await claude.backgroundState({ ...request([]), sessionId: "claude-session-A" }), { state: "running", count: 1 });
    assert.deepEqual(await codex.backgroundState({ ...request(), backend: "codex", sessionId: "codex-session-B" }),
      { state: "running", count: 1 });
    count = 0;
    assert.deepEqual(await claude.backgroundState({ ...request([]), sessionId: "claude-session-A" }), { state: "idle" });
    count = null;
    assert.deepEqual(await codex.backgroundState({ ...request(), backend: "codex", sessionId: "codex-session-B" }), MANAGED_UNKNOWN);
    assert.deepEqual(asked, ["claude-session-A", "codex-session-B", "claude-session-A", "codex-session-B"],
      "each read names the exact session of the request it answers");

    // An arm without the manager's managed census never certifies either backend.
    lane.owner.create({ ...CLAUDE_ARM });
    lane.owner.create({ ...CODEX_ARM, backgroundCensus: () => ({ tasks: 0, shells: 0 }) });
    assert.deepEqual(await lane.arms[2]!.deps.backgroundState(request([])), MANAGED_UNKNOWN);
    assert.deepEqual(await lane.arms[3]!.deps.backgroundState({ ...request(), backend: "codex" }), MANAGED_UNKNOWN);
  } finally {
    await lane.dispose();
  }
});

// ---------------------------------------------------------------------------
// #1214: the observer's own facts for one request, and the version behind them
// ---------------------------------------------------------------------------

test("#1214 a Claude row's observer facts decide over its request list, and are never added to it", () => {
  const listed = request([{ id: "agent-a", kind: "task" }]);
  const read = (census: () => NativeReviewBackgroundCensus | undefined, from = request([])) =>
    nativeReviewLaneBackgroundState("claude", from, census);
  assert.deepEqual(read(() => ({ tasks: 1, shells: 0, detail: "1 agent(s) are waiting", revision: "r1" })),
    { state: "running", count: 1, detail: "1 agent(s) are waiting", revision: "r1" }, "[] with a waiting agent is not idle");
  assert.deepEqual(read(() => ({ tasks: 1, shells: 0 }), listed), { state: "running", count: 1 }, "one agent is one task");
  assert.deepEqual(read(() => ({ tasks: 0, shells: 0 })), { state: "idle" });
  assert.deepEqual(read(() => undefined), { state: "idle" }, "an observer without facts leaves the provider's list");
  assert.deepEqual(read(() => undefined, listed), { state: "running", count: 1 });
  assert.deepEqual(read(() => ({ tasks: null, shells: 0, detail: "lost track" })), { state: "unknown", detail: "lost track" });
  assert.deepEqual(read(() => { throw new Error("observer gone"); }),
    { state: "unknown", detail: NATIVE_REVIEW_CLAUDE_BACKGROUND_DETAIL });
  assert.deepEqual(read(() => ({ tasks: 0, shells: 0 }), request()),
    { state: "unknown", detail: NATIVE_REVIEW_NO_BACKGROUND_DETAIL }, "an absent list stays unknown");
});

test("#1214 each read asks the observer about its own request and combines both versions", async () => {
  const stop = request([]);
  const asked: NativeReviewRequest[] = [];
  let provider = "p1";
  let managed = "m1";
  let count = 0;
  const read = () => nativeReviewLaneCombinedBackgroundState("claude", stop, async (seen) => {
    asked.push(seen);
    return { tasks: 0, shells: 0, revision: provider };
  }, async () => count, () => managed);
  const first = await read();
  assert.equal(first.state, "idle");
  assert.equal((await read()).revision, first.revision, "unchanged facts keep one version");
  provider = "p2";
  const second = await read();
  assert.notEqual(second.revision, first.revision);
  managed = "m2";
  assert.notEqual((await read()).revision, second.revision);
  assert.ok(asked.length === 4 && asked.every((seen) => seen === stop), "the exact request travels every time");

  // Work that starts and ends inside one read must show up at the next one, so the
  // version is taken before the count.
  managed = "m3";
  const racing = await nativeReviewLaneCombinedBackgroundState("claude", stop, undefined, async () => {
    managed = "m4";
    return 0;
  }, () => managed);
  assert.notEqual((await nativeReviewLaneCombinedBackgroundState("claude", stop, undefined, async () => 0, () => managed)).revision,
    racing.revision);

  // A rejecting observer, or an unknown side, never becomes idle.
  const failed = await nativeReviewLaneCombinedBackgroundState("claude", stop, async () => { throw new Error("gone"); },
    async () => 0, () => managed);
  assert.equal(failed.state, "unknown");
  count = Number.NaN;
  const unknown = await read();
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.detail, NATIVE_REVIEW_MANAGED_TASK_DETAIL);
});

/**
 * A real owner and the REAL coordinator it constructs, reviewing through a fake
 * external CLI reviewer that records every call and the review input it read.
 */
async function createLifecycleLane(backend: "claude" | "codex") {
  const root = await mkdtemp(join(tmpdir(), "prg-native-review-lane-824-"));
  ownedRoots.push(root);
  const workspace = join(root, "workspace");
  const checkpoint = join(root, "checkpoint");
  const callsFile = join(root, "calls");
  const inputsFile = join(root, "inputs");
  await mkdir(workspace);
  await mkdir(checkpoint);
  await writeFile(join(workspace, "index.ts"), "before\n", "utf8");
  const settingsPath = join(root, "review-gate.json");
  const script = [
    "const fs = require('fs');",
    "let body = '';",
    "process.stdin.on('data', (chunk) => { body += chunk; });",
    "process.stdin.on('end', () => {",
    `  fs.appendFileSync(${JSON.stringify(callsFile)}, 'call\\n');`,
    `  fs.appendFileSync(${JSON.stringify(inputsFile)}, body + '\\n<<END>>\\n');`,
    "  process.stdout.write(JSON.stringify({ verdict: 'pass', summary: 'looks fine', findings: [] }));",
    "});",
  ].join("");
  await writeFile(settingsPath, JSON.stringify({
    enabled: true,
    reviewerTimeoutMs: 20_000,
    externalAgents: {
      fixture: { adapter: "generic-cli", command: process.execPath, review: { timeoutMs: 20_000, args: ["-e", script] } },
    },
    review: {
      primaryClaudeCodeEnabled: true,
      primaryCodexEnabled: true,
      primaryReviewers: [{ source: "external", id: "fixture" }],
    },
  }), "utf8");
  const home = join(root, "home");
  const owner = createNativeReviewLaneOwner({
    settings: { env: { PATH: process.env.PATH ?? "", PI_REVIEW_GATE_CONFIG: settingsPath, HOME: home }, agentDir: join(root, "agent"), resolvedHomeDir: home },
    admittedPiCommand: PI_FILE,
  });
  const state = {
    managed: 0 as number | null,
    managedThrows: false,
    provider: { tasks: 0, shells: 0 } as { tasks: number | null; shells: number | null },
    asked: [] as string[],
  };
  const handle = owner.create({
    rowId: `row-${backend}`,
    backend,
    workspace,
    checkpointAgentDir: checkpoint,
    // Claude's own request list decides here: this row's observer has nothing to add.
    backgroundCensus: async () => backend === "claude" ? undefined : state.provider,
    managedTaskCensus: async (sessionId) => {
      state.asked.push(sessionId);
      if (state.managedThrows) throw new Error("managed census rejected");
      return state.managed;
    },
  });
  assert.ok(handle, "the backend's switch is On, so this row gets a real lane");
  return {
    workspace,
    handle,
    state,
    async calls(): Promise<number> {
      try {
        return (await readFile(callsFile, "utf8")).split("\n").filter((line) => line.length > 0).length;
      } catch {
        return 0;
      }
    },
    async inputs(): Promise<string[]> {
      try {
        return (await readFile(inputsFile, "utf8")).split("\n<<END>>\n").filter((entry) => entry.length > 0);
      } catch {
        return [];
      }
    },
  };
}

for (const backend of ["claude", "codex"] as const) {
  test(`#824 ${backend}: managed work defers real Stops without spending the window, then one settled Stop reviews everything once`, async () => {
    const lane = await createLifecycleLane(backend);
    const session = `${backend}-session-824`;
    const signal = () => new AbortController().signal;
    // The provider side is idle unless a step says otherwise: Claude reports an
    // observed empty set on its own request, Codex through the row's census.
    let providerTasks: readonly NativeHookBackgroundMember[] = [];
    const ups = (): NativeReviewRequest => ({ backend, event: "UserPromptSubmit", sessionId: session, prompt: "add retries" });
    const stop = (message: string): NativeReviewRequest => ({
      backend, event: "Stop", sessionId: session, lastAssistantMessage: message,
      ...(backend === "claude" ? { backgroundTasks: providerTasks } : {}),
    });
    const write = async (file: string, text: string): Promise<void> => {
      await writeFile(join(lane.workspace, file), text, "utf8");
      lane.handle.noteToolActivity(session, { toolName: "Write" });
    };
    try {
      await lane.handle.onReviewRequest(ups(), signal());
      await write("first.ts", "FIRST-CHANGE-824\n");

      // Active managed work: the review is deferred and no reviewer runs.
      lane.state.managed = 1;
      const deferred = await lane.handle.onReviewRequest(stop("first stop"), signal());
      assert.equal(deferred.action, "allow");
      assert.match(deferred.userMessage ?? "", /deferred while 1 background task\(s\) remain active/);
      assert.equal(await lane.calls(), 0, "a deferred Stop launches no reviewer");

      // More work lands while the managed task is still active; repeated Stops
      // keep deferring, and the provider's own work adds to the count.
      // A subtask landing has no new root tool call to re-arm review.
      await writeFile(join(lane.workspace, "second.ts"), "SECOND-CHANGE-824\n", "utf8");
      lane.state.managed = 2;
      if (backend === "claude") providerTasks = [{ id: "bg-1", kind: "shell" }];
      else lane.state.provider = { tasks: 1, shells: 0 };
      const repeated = await lane.handle.onReviewRequest(stop("second stop"), signal());
      assert.match(repeated.userMessage ?? "", /deferred while 3 background task\(s\) remain active/);

      // Unknown managed state blocks the review, whether null or a rejection.
      lane.state.managed = null;
      const unknownNull = await lane.handle.onReviewRequest(stop("third stop"), signal());
      assert.equal(unknownNull.action, "allow");
      assert.match(unknownNull.userMessage ?? "", /automatic review blocked because background state could not be verified: this session's managed task census is not available/);
      lane.state.managed = 0;
      lane.state.managedThrows = true;
      const unknownThrow = await lane.handle.onReviewRequest(stop("fourth stop"), signal());
      assert.match(unknownThrow.userMessage ?? "", /background state could not be verified: this session's managed task census is not available/);
      lane.state.managedThrows = false;

      // Managed work is settled but provider work is still active: still deferred.
      const providerOnly = await lane.handle.onReviewRequest(stop("fifth stop"), signal());
      assert.match(providerOnly.userMessage ?? "", /deferred while 1 background task\(s\) remain active/);
      assert.equal(await lane.calls(), 0, "neither deferral nor a block launched a reviewer");

      // The first eligible settled Stop — with NO new activity since the
      // deferrals — still reviews, because no deferral spent the window.
      if (backend === "claude") providerTasks = [];
      else lane.state.provider = { tasks: 0, shells: 0 };
      await lane.handle.onReviewRequest(stop("settled stop"), signal());
      assert.equal(await lane.calls(), 1, "the settled Stop reviewed exactly once");
      const [input] = await lane.inputs();
      assert.match(input ?? "", /FIRST-CHANGE-824/, "the baseline from the prompt survived every deferral");
      assert.match(input ?? "", /SECOND-CHANGE-824/, "and the reviewed change accumulates both writes");

      // Another settled Stop with nothing new reviews nothing a second time.
      await lane.handle.onReviewRequest(stop("quiet stop"), signal());
      assert.equal(await lane.calls(), 1, "no duplicate review of the same changes");
      assert.ok(lane.state.asked.length >= 6);
      assert.ok(lane.state.asked.every((sessionId) => sessionId === session), "every read named this exact session");
    } finally {
      await lane.handle.dispose();
    }
  });
}

test("createNativeReviewCoordinator is the production default the seam replaces", () => {
  // The seam is a seam, not a second path: the owner's default is the real
  // factory this suite also drives directly above.
  assert.equal(typeof createNativeReviewCoordinator, "function");
});

/** The additive coordinator dependency this owner supplies (#1215). */
type EvidenceSettingsDependency = { subscribeEvidenceSettings(listener: NativeReviewEvidenceSettingsListener): () => void };

test("#1215 a saved evidence method reaches every live lane at once; none holds the others, and a disposed lane hears nothing", async () => {
  const listeners = new Map<string, NativeReviewEvidenceSettingsListener>();
  const heard: string[] = [];
  const lane = await createLaneHarness({
    initial: settings(true, true),
    createCoordinator: (deps) => {
      const unsubscribe = (deps as NativeReviewCoordinatorDependencies & EvidenceSettingsDependency)
        .subscribeEvidenceSettings(async (config) => {
          heard.push(deps.workspace);
          return await listeners.get(deps.workspace)!(config);
        });
      return { onReviewRequest: async () => ({ action: "allow" }), noteToolActivity: () => undefined,
        dispose: async () => { unsubscribe(); } };
    },
  });
  const arm = (workspace: string) => lane.owner.create({ ...CLAUDE_ARM, workspace })!;
  let finishReview!: (warnings: readonly string[]) => void;
  const configs: ReviewGateConfig[] = [];
  listeners.set("/reviewing", () => new Promise((resolve) => { finishReview = resolve; }));
  listeners.set("/idle", async (config) => { configs.push(config); return ["idle reset"]; });
  listeners.set("/quiet", async () => []);
  listeners.set("/throws", () => { throw new Error("private detail"); });
  listeners.set("/malformed", async () => undefined as never);
  const handles = ["/reviewing", "/idle", "/quiet", "/throws", "/malformed"].map(arm);

  const saved = { enabled: true } as ReviewGateConfig;
  const reports: (readonly string[])[] = [];
  lane.owner.notifyEvidenceSettings(saved, (warnings) => { reports.push(warnings); throw new Error("a failing sink is contained"); });
  assert.deepEqual(heard, ["/reviewing", "/idle", "/quiet", "/throws", "/malformed"], "every lane heard it before the call returned");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(configs[0], saved);
  assert.deepEqual(reports.map(([first]) => first).sort(), [NATIVE_REVIEW_EVIDENCE_SETTINGS_UNCONFIRMED,
    NATIVE_REVIEW_EVIDENCE_SETTINGS_UNCONFIRMED, "idle reset"].sort(), "a quiet lane reports nothing and a failed one says so, without its error text");
  finishReview(["reviewing lane applied later"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reports.at(-1), ["reviewing lane applied later"]);

  for (const handle of handles) await handle.dispose();
  heard.length = 0;
  lane.owner.notifyEvidenceSettings(saved, () => assert.fail("no live lane is left"));
  assert.deepEqual(heard, []);
});

test("#1215 a factory that subscribes and then throws leaves no listener behind", async () => {
  const lane = await createLaneHarness({
    initial: settings(true, true),
    createCoordinator: (deps) => {
      (deps as NativeReviewCoordinatorDependencies & EvidenceSettingsDependency)
        .subscribeEvidenceSettings(async () => assert.fail("a failed arm must not be told"));
      throw new Error("the coordinator could not be constructed");
    },
  });
  assert.equal(lane.owner.create(CLAUDE_ARM), undefined);
  lane.owner.notifyEvidenceSettings({} as ReviewGateConfig, () => assert.fail("a failed arm must not report"));
  await new Promise((resolve) => setImmediate(resolve));
});

test("#1209 an unresolved landing conflict of this conversation holds the review and names its task", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    const asked: string[] = [];
    let conflicts: readonly string[] = ["task-1: worker"];
    assert.ok(lane.owner.create({ ...CLAUDE_ARM, managedTaskCensus: async () => 0,
      landingConflicts: (sessionId) => { asked.push(sessionId); return conflicts; } }));
    const { backgroundState } = lane.arms[0]!.deps;
    const held = await backgroundState(request([]));
    assert.ok(held.state === "running" && held.count === 1);
    assert.match(String((held as { detail?: string }).detail), /task-1: worker.*SubtasksMarkClean/);
    assert.deepEqual(asked, [request([]).sessionId]);
    conflicts = [];
    assert.deepEqual(await backgroundState(request([])), { state: "idle" });
  } finally {
    await lane.dispose();
  }
});

test("#1209 a turn that owes no assessment reads this conversation's subtasks, never other background work", async () => {
  const lane = await createLaneHarness({ initial: settings(true, true) });
  try {
    let count: number | null = 0;
    let conflicts: readonly string[] = [];
    assert.ok(lane.owner.create({ ...CLAUDE_ARM,
      backgroundCensus: () => assert.fail("the provider's background work is not read"),
      managedTaskCensus: async (sessionId) => { assert.equal(sessionId, request([]).sessionId); return count; },
      landingConflicts: () => conflicts }));
    const read = () => lane.arms[0]!.deps.subtaskState!(request([]));
    assert.deepEqual(await read(), { state: "idle" });
    count = 2;
    assert.deepEqual(await read(), { state: "running", count: 2, detail: "2 subtask(s) remain active" });
    count = null;
    assert.equal((await read()).state, "unknown", "an unknown count is never idle");
    count = 0;
    conflicts = ["task-1: worker"];
    assert.equal((await read()).state, "running", "conflict markers are still in the workspace");
  } finally {
    await lane.dispose();
  }
});
