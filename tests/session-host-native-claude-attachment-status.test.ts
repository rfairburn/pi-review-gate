/**
 * Focused tests for the attached-Claude foreground status projector and monitor
 * (#912).
 *
 * Nothing here touches a provider, daemon, process, socket, filesystem, or
 * home directory: every reading comes from a scripted in-memory query this
 * test controls, so the assertions pin only the contract — that the exact
 * provider states project the evidenced foreground, that unknown stays unknown
 * instead of becoming Ready, that reads stay serial and spaced, that a late
 * result never survives an abort (the way a retired attachment or a changed
 * provider UUID is expressed), and that no background count is ever claimed.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  CLAUDE_ATTACHMENT_STATUS_DEFAULT_INTERVAL_MS,
  CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  MAX_CLAUDE_ATTACHMENT_WAITING_REASON_CHARS,
  observeClaudeAttachmentStatus,
  projectClaudeAttachmentForeground,
  type ClaudeAttachmentForegroundStatus,
  type ClaudeAttachmentStatusReading,
} from "../src/session-host/native-claude-attachment-status";

/** One scripted query step: a real reading, a hanging query, or a thrown error. */
type Step = ClaudeAttachmentStatusReading | "hang" | Error;

interface Script {
  /** The query to hand the monitor. */
  readonly read: (signal: AbortSignal) => Promise<ClaudeAttachmentStatusReading>;
  /** How many queries have started. */
  calls(): number;
  /** The signal each started query received, in order. */
  readonly signals: AbortSignal[];
  /** When each query started (ms). */
  readonly startedAt: number[];
  /** Release every hanging query with this reading. */
  releaseAll(reading: ClaudeAttachmentStatusReading): void;
}

/**
 * A query that answers the scripted steps in order. Past the script it hangs,
 * so an assertion on `calls()` also proves the monitor never queried beyond
 * what this test scripted, and `releaseAll` supplies the late answers.
 */
function script(steps: readonly Step[]): Script {
  const signals: AbortSignal[] = [];
  const startedAt: number[] = [];
  const pending: ((reading: ClaudeAttachmentStatusReading) => void)[] = [];
  let index = 0;
  const read = (signal: AbortSignal): Promise<ClaudeAttachmentStatusReading> => {
    const step = steps[index];
    index += 1;
    signals.push(signal);
    startedAt.push(Date.now());
    if (step === undefined || step === "hang") {
      return new Promise<ClaudeAttachmentStatusReading>((resolve) => {
        pending.push(resolve);
      });
    }
    if (step instanceof Error) return Promise.reject(step);
    return Promise.resolve(step);
  };
  return {
    read,
    calls: () => index,
    signals,
    startedAt,
    releaseAll: (reading) => {
      for (const resolve of pending.splice(0)) resolve(reading);
    },
  };
}

/** Collect every projection a run publishes, newest first. */
function recorder(throwing = false): { readonly statuses: ClaudeAttachmentForegroundStatus[]; onStatus: (status: ClaudeAttachmentForegroundStatus) => void } {
  const statuses: ClaudeAttachmentForegroundStatus[] = [];
  return {
    statuses,
    onStatus: (status) => {
      statuses.push(status);
      if (throwing) throw new Error("host callback refused");
    },
  };
}

async function until(predicate: () => boolean, limitMs = 2_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail("condition never became true within the bound");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Run the monitor, then stop it and await its settlement. */
async function stop(controller: AbortController, running: Promise<void>): Promise<void> {
  controller.abort();
  await running;
}

test("a live job is projected from the first read, without waiting an interval", async () => {
  const controller = new AbortController();
  const query = script([{ state: "busy" }, "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: 60_000,
  });
  // The first query starts immediately, not after the interval.
  assert.equal(query.calls(), 1);
  assert.deepEqual(sink.statuses, []);
  await until(() => sink.statuses.length === 1);
  assert.deepEqual(sink.statuses, [{ busy: true, pendingInput: false, waitingReason: null }]);
  // The run's own signal is handed to the query so it can be cancelled too.
  assert.equal(query.signals[0], controller.signal);
  await stop(controller, running);
  assert.equal(query.calls(), 1);
  assert.equal(sink.statuses.length, 1);
});

test("waiting, idle, and busy transitions project the evidenced foreground in order", async () => {
  const controller = new AbortController();
  const query = script([
    { state: "waiting", waitingReason: "awaiting-tool-approval" },
    { state: "idle" },
    { state: "busy" },
    "hang",
  ]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 3);
  assert.deepEqual(sink.statuses, [
    // Stopped on input is pendingInput beside busy:false, never an idle claim.
    { busy: false, pendingInput: true, waitingReason: "awaiting-tool-approval" },
    { busy: false, pendingInput: false, waitingReason: null },
    { busy: true, pendingInput: false, waitingReason: null },
  ]);
  await stop(controller, running);
  // The trailing hanging step never started: the abort ended the run during the
  // spacing wait, so no query followed the last published state.
  assert.equal(query.calls(), 3);
  assert.equal(sink.statuses.length, 3);
});

test("an unavailable provider reports unknown, once, and a later state recovers", async () => {
  const controller = new AbortController();
  const query = script([{ state: "busy" }, { state: "unavailable" }, { state: "unavailable" }, { state: "idle" }, "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 3);
  assert.deepEqual(sink.statuses, [
    { busy: true, pendingInput: false, waitingReason: null },
    // Unknown is nulls: not Ready, not a retained stale busy claim.
    { busy: null, pendingInput: null, waitingReason: null },
    { busy: false, pendingInput: false, waitingReason: null },
  ]);
  await stop(controller, running);
  assert.equal(query.calls(), 4);
  // Two failed reads in a row stayed ONE notice instead of spamming the row.
  assert.equal(sink.statuses.length, 3);
});

test("an unknown first read never fabricates Ready", async () => {
  const controller = new AbortController();
  const query = script([{ state: "unavailable" }, "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 1);
  const [first] = sink.statuses;
  assert.ok(first !== undefined);
  assert.equal(first.busy, null);
  assert.equal(first.pendingInput, null);
  assert.equal(first.waitingReason, null);
  await stop(controller, running);
});

test("a late read never survives an abort, and a retired attachment cannot publish into its successor", async () => {
  // The retiring attachment's run: its only query is still in flight.
  const retired = new AbortController();
  const retiredQuery = script(["hang"]);
  const retiredSink = recorder();
  const retiredRun = observeClaudeAttachmentStatus({
    read: retiredQuery.read,
    onStatus: retiredSink.onStatus,
    signal: retired.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  assert.equal(retiredQuery.calls(), 1);

  // The attachment is retired (or its provider UUID changed) mid-query.
  retired.abort();
  await retiredRun;
  retiredQuery.releaseAll({ state: "busy" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Nothing was published for the retired attachment and no query followed.
  assert.deepEqual(retiredSink.statuses, []);
  assert.equal(retiredQuery.calls(), 1);

  // The successor run projects only its own first sample.
  const successor = new AbortController();
  const successorQuery = script([{ state: "waiting", waitingReason: "awaiting-answer" }, "hang"]);
  const successorSink = recorder();
  const successorRun = observeClaudeAttachmentStatus({
    read: successorQuery.read,
    onStatus: successorSink.onStatus,
    signal: successor.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => successorSink.statuses.length === 1);
  assert.deepEqual(successorSink.statuses, [{ busy: false, pendingInput: true, waitingReason: "awaiting-answer" }]);
  await stop(successor, successorRun);
  assert.deepEqual(retiredSink.statuses, []);
});

test("reads stay serial and spaced: one query in flight, the next only after the interval", async () => {
  const controller = new AbortController();
  const query = script(["hang", "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: 80,
  });
  await until(() => query.calls() === 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  // An unsettled query blocks the cadence: no second read is started.
  assert.equal(query.calls(), 1);
  const releasedAt = Date.now();
  query.releaseAll({ state: "busy" });
  await until(() => sink.statuses.length === 1);
  // The answer is published at once, while the next query still waits out the
  // interval, so the two queries cannot overlap.
  assert.equal(query.calls(), 1);
  await until(() => query.calls() === 2);
  assert.ok((query.startedAt[1] ?? 0) - releasedAt >= 75);
  await stop(controller, running);
});

test("a tiny interval is clamped to the floor so the cadence stays bounded", async () => {
  const controller = new AbortController();
  const query = script(["hang", "hang"]);
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: () => {},
    signal: controller.signal,
    intervalMs: 1,
  });
  await until(() => query.calls() === 1);
  const releasedAt = Date.now();
  query.releaseAll({ state: "idle" });
  await until(() => query.calls() === 2);
  // intervalMs: 1 cannot tighten the cadence below the floor.
  assert.ok((query.startedAt[1] ?? 0) - releasedAt >= CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS - 10);
  await stop(controller, running);
});

test("the default interval spaces reads when no interval is given", async () => {
  const controller = new AbortController();
  const query = script(["hang", "hang"]);
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: () => {},
    signal: controller.signal,
  });
  await until(() => query.calls() === 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(query.calls(), 1);
  assert.ok(CLAUDE_ATTACHMENT_STATUS_DEFAULT_INTERVAL_MS >= 1_000);
  await stop(controller, running);
});

test("a thrown query is contained, projects unknown, and keeps polling", async () => {
  const controller = new AbortController();
  const query = script([new Error("census query failed"), { state: "idle" }, "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 2);
  assert.deepEqual(sink.statuses, [
    { busy: null, pendingInput: null, waitingReason: null },
    { busy: false, pendingInput: false, waitingReason: null },
  ]);
  await stop(controller, running);
  assert.equal(query.calls(), 2);
});

test("a malformed reading fails closed to unknown instead of a state", async () => {
  const controller = new AbortController();
  const junk = [
    { state: "sleeping" },
    {},
    null,
    "busy",
    [],
  ] as unknown as readonly ClaudeAttachmentStatusReading[];
  const query = script([...junk, { state: "busy" }, "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 2);
  assert.deepEqual(sink.statuses, [
    { busy: null, pendingInput: null, waitingReason: null },
    { busy: true, pendingInput: false, waitingReason: null },
  ]);
  await stop(controller, running);
  assert.equal(query.calls(), 6);
  // Every junk shape collapsed to the same unknown projection: one notice.
  assert.equal(sink.statuses.length, 2);
});

test("a throwing host callback is contained and the cadence continues", async () => {
  const controller = new AbortController();
  const query = script([{ state: "busy" }, { state: "idle" }, "hang"]);
  const sink = recorder(true);
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 2);
  await stop(controller, running);
  assert.deepEqual(sink.statuses, [
    { busy: true, pendingInput: false, waitingReason: null },
    { busy: false, pendingInput: false, waitingReason: null },
  ]);
});

test("a query that aborts synchronously and never settles cannot hold the observer open", async () => {
  const controller = new AbortController();
  const sink = recorder();
  let calls = 0;
  const running = observeClaudeAttachmentStatus({
    read: (): Promise<ClaudeAttachmentStatusReading> => {
      calls += 1;
      // The query retires the attachment itself and then never answers: only a
      // listener installed before the query ran can still end this run.
      controller.abort();
      return new Promise<ClaudeAttachmentStatusReading>(() => {});
    },
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  let finished = false;
  void running.then(() => {
    finished = true;
  });
  // `until` bounds the wait, so a run wedged on an unsettled query fails here
  // instead of hanging the file.
  await until(() => finished);
  assert.deepEqual(sink.statuses, []);
  assert.equal(calls, 1);
});

test("an abort landing after the query settles but before publication drops the sample", async () => {
  const controller = new AbortController();
  const sink = recorder();
  await observeClaudeAttachmentStatus({
    read: () => ({
      get state(): "busy" {
        // Read settlement, then the observer's publication step, are two
        // microtask hops apart; land the abort between them.
        queueMicrotask(() => queueMicrotask(() => controller.abort()));
        return "busy";
      },
    }),
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  // Whichever side of the settlement wins the race, a signal that aborted
  // before publication means this retired attachment publishes nothing.
  assert.ok(controller.signal.aborted);
  assert.deepEqual(sink.statuses, []);
});

test("a rejected async host callback is contained and still delivers the next status", async () => {
  const controller = new AbortController();
  const query = script([{ state: "busy" }, { state: "idle" }, "hang"]);
  const statuses: ClaudeAttachmentForegroundStatus[] = [];
  let escaped = 0;
  const onUnhandled = (): void => {
    escaped += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const running = observeClaudeAttachmentStatus({
      read: query.read,
      onStatus: (status) => {
        statuses.push(status);
        return Promise.reject(new Error("host callback refused asynchronously"));
      },
      signal: controller.signal,
      intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
    });
    // The rejection does not stop the cadence: the next status is still delivered.
    await until(() => statuses.length === 2);
    await stop(controller, running);
    // Give any escaped rejection a chance to surface before the verdict.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(escaped, 0);
  assert.deepEqual(statuses, [
    { busy: true, pendingInput: false, waitingReason: null },
    { busy: false, pendingInput: false, waitingReason: null },
  ]);
});

test("an already-aborted signal queries nothing and publishes nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const query = script([{ state: "busy" }]);
  const sink = recorder();
  await observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  assert.equal(query.calls(), 0);
  assert.deepEqual(sink.statuses, []);
});

test("the projection carries no background task or shell count", async () => {
  const controller = new AbortController();
  const query = script([{ state: "busy" }, "hang"]);
  const sink = recorder();
  const running = observeClaudeAttachmentStatus({
    read: query.read,
    onStatus: sink.onStatus,
    signal: controller.signal,
    intervalMs: CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS,
  });
  await until(() => sink.statuses.length === 1);
  await stop(controller, running);
  const published = sink.statuses[0];
  assert.ok(published !== undefined);
  assert.deepEqual(Object.keys(published).sort(), ["busy", "pendingInput", "waitingReason"]);
  assert.deepEqual(Object.keys(projectClaudeAttachmentForeground({ state: "unavailable" })).sort(), [
    "busy",
    "pendingInput",
    "waitingReason",
  ]);
});

test("waiting reasons are bounded to one short fixed line and never outlive waiting", () => {
  const long = "x".repeat(MAX_CLAUDE_ATTACHMENT_WAITING_REASON_CHARS + 40);
  const longProjection = projectClaudeAttachmentForeground({ state: "waiting", waitingReason: long });
  assert.equal(longProjection.waitingReason?.length, MAX_CLAUDE_ATTACHMENT_WAITING_REASON_CHARS);
  assert.ok(longProjection.waitingReason?.endsWith("…"));

  const control = projectClaudeAttachmentForeground({ state: "waiting", waitingReason: " asked\u0007\n\u001b[31m  a question\t" });
  assert.equal(control.waitingReason, "asked [31m a question");
  assert.ok(!/[\u0000-\u001f\u007f]/.test(control.waitingReason ?? ""));

  // No usable reason still projects pendingInput, with the reason left unknown.
  for (const reason of [undefined, "", "   \n  ", 7, {}, []] as unknown as (string | undefined)[]) {
    const projected = projectClaudeAttachmentForeground({ state: "waiting", waitingReason: reason });
    assert.deepEqual(projected, { busy: false, pendingInput: true, waitingReason: null });
  }

  // A reason beside a non-waiting state is never published.
  assert.deepEqual(projectClaudeAttachmentForeground({ state: "busy", waitingReason: "stale" } as ClaudeAttachmentStatusReading), {
    busy: true,
    pendingInput: false,
    waitingReason: null,
  });
  assert.deepEqual(projectClaudeAttachmentForeground({ state: "idle", waitingReason: "stale" } as ClaudeAttachmentStatusReading), {
    busy: false,
    pendingInput: false,
    waitingReason: null,
  });

  // Absent or unavailable readings project unknown; nothing here invents Ready.
  for (const reading of [undefined, null, { state: "unavailable" }] as const) {
    assert.deepEqual(projectClaudeAttachmentForeground(reading), {
      busy: null,
      pendingInput: null,
      waitingReason: null,
    });
  }
});
