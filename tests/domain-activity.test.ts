import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  ReporterActivity,
  SESSION_HOST_RESTORE_STATE_KEY,
  type ReporterActivityNativeStatus,
  type ReporterActivityPorts,
} from "../src/session-host/reporter-activity";
import {
  activateOwnedActivity,
  registerOwnedActivitySource,
  __test as ownedActivityTest,
  type OwnedActivitySourceHandle,
} from "../src/session-host/owned-activity";
import type { SessionHostStatus } from "../src/session-host/protocol";

interface Harness {
  readonly activity: ReporterActivity;
  readonly published: SessionHostStatus[];
  readonly correlated: SessionHostStatus[];
  readonly state: {
    active: boolean;
    shutdownRequested: boolean;
    sessionGeneration: number;
    sequence: number;
    context: unknown;
    native: ReporterActivityNativeStatus;
  };
}

const owners: ReporterActivity[] = [];

function makeHarness(messagingEnabled = false): Harness {
  const published: SessionHostStatus[] = [];
  const correlated: SessionHostStatus[] = [];
  const state: Harness["state"] = {
    active: true,
    shutdownRequested: false,
    sessionGeneration: 1,
    sequence: 0,
    context: { isIdle: () => true },
    native: { session: null, explicitName: false },
  };
  const ports: ReporterActivityPorts = {
    instanceId: "test-instance",
    generation: "test-generation",
    sessionGeneration: () => state.sessionGeneration,
    messagingEnabled,
    isActive: () => state.active,
    isShutdownRequested: () => state.shutdownRequested,
    context: () => state.context,
    nativeStatus: () => state.native,
    nextSequence: () => ++state.sequence,
    publishStatus: (snapshot) => { published.push(snapshot); },
    commitCorrelated: (snapshot) => { correlated.push(snapshot); },
  };
  const activity = new ReporterActivity(ports);
  owners.push(activity);
  return { activity, published, correlated, state };
}

function registerCompleteSources(): {
  execution: OwnedActivitySourceHandle;
  review: OwnedActivitySourceHandle;
  shell: OwnedActivitySourceHandle;
} {
  return {
    execution: registerOwnedActivitySource("backgroundTasks", "execution"),
    review: registerOwnedActivitySource("backgroundTasks", "review"),
    shell: registerOwnedActivitySource("backgroundShells", "background-shell"),
  };
}

async function flushImmediate(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function flushStartup(): Promise<void> {
  // The fallback restore boundary and the final authoritative refresh each
  // cross a microtask/macrotask boundary. Bounded turns keep this deterministic
  // without waiting for the production 15-second fallback deadline.
  for (let turn = 0; turn < 6; turn += 1) await flushImmediate();
}

beforeEach(() => {
  ownedActivityTest.resetOwnedActivityForTests();
  activateOwnedActivity();
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_RESTORE_STATE_KEY];
});

afterEach(async () => {
  for (const owner of owners.splice(0)) owner.dispose();
  await ownedActivityTest.settleOwnedActivityIntentRefreshForTests();
  ownedActivityTest.resetOwnedActivityForTests();
  delete (globalThis as Record<PropertyKey, unknown>)[SESSION_HOST_RESTORE_STATE_KEY];
});

describe("ReporterActivity", () => {
  it("captures activity before reading model metadata even when the getter re-enters", () => {
    const h = makeHarness(true);
    let nested = false;
    h.state.context = {
      get model() {
        if (!nested) {
          nested = true;
          h.activity.accept({ type: "agent_start" });
        }
        return { id: "model-1" };
      },
    };
    h.activity.emit(true);
    assert.deepEqual(h.published.map(({ busy, model }) => [busy, model]), [[true, "model-1"], [null, "model-1"]]);
  });

  it("only a new session admission resumes publication after teardown", () => {
    const h = makeHarness();
    h.activity.dispose();
    h.activity.emit(true);
    assert.equal(h.published.length, 0);
    h.activity.beginSession();
    h.activity.activateSession();
    h.activity.resetSession();
    h.activity.accept({ type: "agent_start" });
    assert.equal(h.published[0]?.busy, true);
  });

  it("resumes if restoring the previous observer re-enters teardown during admission", () => {
    const h = makeHarness();
    h.activity.beginSession();
    h.activity.dispose();
    h.activity.activateSession();
    h.activity.resetSession();
    h.activity.accept({ type: "agent_start" });
    assert.equal(h.published[0]?.busy, true);
  });

  it("applies typed native transitions and deduplicates ordinary publication", () => {
    const h = makeHarness();

    h.activity.accept({ type: "agent_start" });
    assert.equal(h.published.length, 1);
    assert.equal(h.published[0]!.busy, true);
    assert.deepEqual(h.published[0]!.activity, ["Working"]);

    h.activity.accept({ type: "tool_execution_start", args: [{ toolName: "rg" }] });
    assert.equal(h.published.length, 2);
    assert.deepEqual(h.published[1]!.activity, ["rg"]);
    assert.equal(h.published[1]!.busy, true, "a tool event does not fabricate settlement");

    const beforeNested = h.published.length;
    h.activity.accept({
      type: "tool_execution_start",
      args: [{ toolName: "nested", parentToolCallId: "parent" }],
    });
    assert.equal(h.published.length, beforeNested, "nested native calls are not top-level activity");
    assert.deepEqual(h.published.at(-1)!.activity, ["rg"]);

    h.activity.accept({ type: "ui_prompt_start" });
    h.activity.observePendingInput(true);
    assert.equal(h.published.at(-1)!.inputSurface, true);
    assert.equal(h.published.at(-1)!.pendingInput, true);
    assert.equal(h.activity.humanInputPending(), true);

    h.activity.accept({ type: "ui_prompt_end" });
    h.activity.observePendingInput(false);
    h.state.context = { isIdle: () => true };
    h.activity.accept({ type: "agent_settled", context: h.state.context });
    const settled = h.published.at(-1)!;
    assert.equal(settled.busy, false);
    assert.deepEqual(settled.activity, ["Ready"]);
    assert.equal(settled.pendingInput, false);
    assert.equal(settled.inputSurface, false);

    const beforeDedup = h.published.length;
    const beforeSequence = h.state.sequence;
    h.activity.emit();
    assert.equal(h.published.length, beforeDedup, "an unchanged projection is not republished");
    assert.equal(h.state.sequence, beforeSequence, "deduplication does not consume a sequence");

    h.activity.refreshFromSources(true);
    assert.equal(h.published.length, beforeDedup + 1, "a forced source refresh publishes a fresh frame");
    assert.ok(h.published.at(-1)!.sequence > beforeSequence);
  });

  it("projects real ownership and intent counters, preserving unknown after uncertainty", () => {
    const { execution, shell } = registerCompleteSources();
    const h = makeHarness();
    h.activity.syncCounts();

    h.activity.emit();
    assert.equal(h.published.at(-1)!.backgroundTasks, 0);
    assert.equal(h.published.at(-1)!.backgroundShells, 0);
    assert.equal(h.published.at(-1)!.activeTasks, 0);
    assert.equal(h.published.at(-1)!.activeShells, 0);

    execution.acquire("task-1");
    execution.acquireIntent("task-1");
    shell.acquire("shell-1");
    let current = h.published.at(-1)!;
    assert.equal(current.backgroundTasks, 1);
    assert.equal(current.backgroundShells, 1);
    assert.equal(current.activeTasks, 1);
    assert.equal(current.activeShells, 0, "ownership and admitted activity are independent");

    execution.markUncertain();
    current = h.published.at(-1)!;
    assert.equal(current.backgroundTasks, null, "unknown ownership is never converted to zero");
    assert.equal(current.activeTasks, 1, "the independent intent channel remains known");

    execution.resolveUncertainty();
    execution.releaseIntent("task-1");
    execution.release("task-1");
    shell.release("shell-1");
    current = h.published.at(-1)!;
    assert.equal(current.backgroundTasks, 0);
    assert.equal(current.backgroundShells, 0);
    assert.equal(current.activeTasks, 0);
    assert.equal(current.activeShells, 0);
  });

  it("builds an unknown census on probe failure and rejects a stale sequence without committing", () => {
    const h = makeHarness();
    h.activity.accept({ type: "agent_start" });
    const ordinaryCount = h.published.length;
    h.state.context = {
      get isIdle(): () => boolean {
        throw new Error("stale native context");
      },
    };

    const snapshot = h.activity.census(h.state.context, 0);
    assert.ok(snapshot);
    assert.equal(snapshot.busy, null, "a failed probe cannot certify cached busy state");
    assert.deepEqual(snapshot.activity, []);
    assert.equal(snapshot.backgroundTasks, null, "unobserved counters remain unknown, not zero");
    assert.equal(h.correlated.length, 1);
    assert.equal(h.correlated[0], snapshot);
    assert.equal(h.published.length, ordinaryCount, "a correlated census is not an ordinary status");

    const correlatedCount = h.correlated.length;
    const rejected = h.activity.census(h.state.context, Number.MAX_SAFE_INTEGER);
    assert.equal(rejected, undefined);
    assert.equal(h.correlated.length, correlatedCount, "a stale sequence has no publication side effect");
  });

  it("invalidates an unverifiable pending-input clear without publishing a false clear", () => {
    const h = makeHarness();
    h.activity.observePendingInput(false);
    const beforeProof = h.published.length;

    assert.equal(h.activity.questionStateUnknown(() => true), false);
    assert.equal(h.published.length, beforeProof, "a live observer proves the cached clear");

    assert.equal(h.activity.questionStateUnknown(() => { throw new Error("sink replaced"); }), true);
    assert.equal(h.published.length, beforeProof + 1);
    assert.equal(h.published.at(-1)!.pendingInput, null);
    assert.equal(h.activity.humanInputPending(), false, "unknown is not a positive pending input");

    h.activity.observePendingInput(true);
    const beforeUnknown = h.published.length;
    assert.equal(h.activity.questionStateUnknown(() => true), true);
    assert.equal(h.published.length, beforeUnknown, "positive presence needs no clear invalidation");
    assert.equal(h.activity.humanInputPending(), true);
  });

  it("uses the existing session generation to fence startup and ignores disposed events", async () => {
    const h = makeHarness();
    h.activity.startStartup("session-1");
    h.activity.accept({ type: "agent_start" });
    assert.equal(h.published.length, 0, "startup suppresses premature ordinary status");

    h.activity.awaitStartupRestore();
    h.state.sessionGeneration += 1;
    await flushImmediate();
    assert.equal(h.published.length, 0, "a stale startup generation cannot publish");

    h.activity.stopSession();
    h.activity.dispose();
    const published = h.published.length;
    h.activity.accept({ type: "agent_start" });
    h.activity.emit(true);
    assert.equal(h.published.length, published, "disposed owners cannot publish late events");
  });

  it("retains event-observed work through the authoritative startup boundary", async () => {
    const h = makeHarness();
    h.activity.startStartup("session-1");
    h.activity.accept({ type: "agent_start" });
    h.activity.awaitStartupRestore();
    await flushStartup();

    assert.equal(h.activity.startupPending(), false);
    assert.equal(h.published.length, 1);
    assert.equal(h.published[0]!.busy, true);
    assert.deepEqual(h.published[0]!.activity, ["Working"],
      "the final idle probe must not overwrite a real lifecycle event");
  });
});
