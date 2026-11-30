/**
 * #822: lost-sender disclosure for native subtask callbacks.
 *
 * The pure tracker's episode rules, its human and model notices, the bounded
 * diagnostics record, and the production lane glue (`createNativeManagedHostLane`)
 * reporting each attempt and appending the model notice to proved tool results.
 * Lane tests use synthetic senders: no provider, inbox, or app-server runs, and
 * nothing is ever sent by a Claude sender here.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ManagedNativeEvent } from "../src/execution/wake-delivery";
import type {
  NativeCallbackSenderLoss,
  NativeClaudeInboxSender,
  NativeCodexCallbackSender,
  NativeMcpLaneContext,
  NativeMcpLaneRunScope,
} from "../src/session-host/instances";
import {
  createNativeCallbackDeliveryHealth,
  nativeCallbackReasonCode,
  type NativeCallbackDeliveryHealthReport,
} from "../src/session-host/native-callback-delivery-health";
import { createNativeManagedConversationOwner } from "../src/session-host/native-managed-conversation-owner";
import {
  createNativeManagedHostLane,
  type NativeManagedHostLaneCallbackReport,
  type NativeManagedHostLaneInput,
} from "../src/session-host/native-managed-host-lane";
import { sessionHostStateDir } from "../src/session-host/roster-store";
import { nativeCallbackDiagnosticRecord } from "../src/session-host/terminal-diagnostics";
import { initGitRepo } from "./helpers/background-controller-fixtures";

/* ------------------------------------------------------------------------- *
 * The pure tracker                                                           *
 * ------------------------------------------------------------------------- */

function tracker(start = 1_000_000) {
  const reports: NativeCallbackDeliveryHealthReport[] = [];
  let clock = start;
  const health = createNativeCallbackDeliveryHealth({ report: (report) => reports.push(report), now: () => clock });
  return { health, reports, tick: (ms: number) => { clock += ms; } };
}

const LOSS: NativeCallbackSenderLoss = { reason: "dropped-conversation-changed", lostAt: 999_000 };

test("#822 a channel that never worked made no promise: nothing is announced, misses are logged only", () => {
  const { health, reports } = tracker();
  health.observe(false, () => LOSS);
  assert.deepEqual(reports, [], "no episode without a channel that worked");
  health.noteUndelivered({ reason: "no-sender" }, "task", "absent");
  assert.deepEqual(reports, [{ kind: "undelivered", reason: "no-sender", event: "task", episode: false, undelivered: 0 }]);
  assert.equal(health.modelNotice(), undefined);
});

test("#822 a lost channel opens one episode, counts each miss, ignores uncertain sends, and closes with one restored notice", () => {
  const { health, reports, tick } = tracker();
  health.observe(true, () => LOSS);
  assert.deepEqual(reports, []);
  assert.equal(health.modelNotice(), undefined, "a working channel adds nothing to tool results");

  tick(1000);
  let lossReads = 0;
  health.observe(false, () => { lossReads += 1; return LOSS; });
  assert.deepEqual(reports, [{ kind: "degraded", reason: "dropped-conversation-changed", since: 1_001_000, lostAt: 999_000 }]);
  const degraded = health.modelNotice();
  assert.match(degraded ?? "", /^Subtask callback delivery to this conversation is degraded: it stopped working at 1970-01-01T00:16:41\.000Z \(reason: dropped-conversation-changed\), and no task or Watch event has been missed since then\./);
  assert.match(degraded ?? "", /SubtasksInspect/);

  // A second observation of the same loss neither re-reads nor re-announces.
  health.observe(false, () => { lossReads += 1; return LOSS; });
  assert.equal(lossReads, 1);
  health.noteUndelivered({ reason: "no-sender" }, "task", "absent");
  health.noteUndelivered({ reason: "Missing Sender!" }, "watch", "absent");
  health.noteUncertain({ reason: "inbox-unknown-timeout" }, "task");
  assert.deepEqual(reports.slice(1), [
    { kind: "undelivered", reason: "no-sender", event: "task", episode: true, undelivered: 1, since: 1_001_000 },
    { kind: "undelivered", reason: "missing-sender", event: "watch", episode: true, undelivered: 2, since: 1_001_000 },
    { kind: "uncertain", reason: "inbox-unknown-timeout", event: "task" },
  ]);
  assert.match(health.modelNotice() ?? "", /2 task or Watch event\(s\) since then were not delivered and will not be resent/);
  assert.match(health.modelNotice() ?? "", /degraded/, "the degraded notice repeats on every call while the episode lasts");

  tick(5000);
  health.observe(true, () => LOSS);
  assert.deepEqual(reports.at(-1), { kind: "restored", since: 1_001_000, until: 1_006_000, undelivered: 2 });
  assert.equal(
    health.modelNotice(),
    "Subtask callback delivery to this conversation works again. While it was down (1970-01-01T00:16:41.000Z to 1970-01-01T00:16:46.000Z), 2 task or Watch event(s) were not delivered and are not resent. Check SubtasksInspect for the current state of any task you were waiting on.",
  );
  assert.equal(health.modelNotice(), undefined, "the restored notice is given once");
});

test("#822 a send that reached the endpoint arms and restores; an unseen, missless episode leaves no model notice", () => {
  const { health, reports } = tracker();
  health.noteSent();
  health.observe(false, () => ({ reason: "binding-pending" }));
  assert.equal(reports[0]?.kind, "degraded");
  health.noteSent();
  assert.deepEqual(reports.map((report) => report.kind), ["degraded", "restored"]);
  assert.equal(health.modelNotice(), undefined, "the model never saw that episode and missed nothing");
});

test("#822 a positive miss on a working channel starts the episode itself", () => {
  const { health, reports } = tracker();
  health.observe(true, () => LOSS);
  health.noteUndelivered({ reason: "not-delivered-user-stopped" }, "task", "failed");
  assert.deepEqual(reports.map((report) => report.kind), ["degraded", "undelivered"]);
  assert.equal(reports[0]!.kind === "degraded" && reports[0]!.reason, "not-delivered-user-stopped");
});

test("#822 review: a failed send with a still-current sender is not cleared by currency; only a later successful send ends it", () => {
  const { health, reports, tick } = tracker();
  health.observe(true, () => LOSS);
  health.noteUndelivered({ reason: "not-delivered-transport-unavailable" }, "task", "failed");
  for (const call of [1, 2]) {
    tick(100);
    health.observe(true, () => LOSS);
    assert.match(health.modelNotice() ?? "", /is degraded: .*reason: not-delivered-transport-unavailable\), and 1 task or Watch event\(s\) since then/, `result ${call} still says degraded`);
  }
  assert.deepEqual(reports.map((report) => report.kind), ["degraded", "undelivered"], "no false recovery");
  health.noteSent();
  assert.deepEqual(reports.at(-1), { kind: "restored", since: 1_000_000, until: 1_000_200, undelivered: 1 });
  assert.match(health.modelNotice() ?? "", /works again\. .*1 task or Watch event\(s\) were not delivered/);
});

test("#822 review: a failed send arms a channel that no send had reached yet", () => {
  const { health, reports } = tracker();
  health.noteUndelivered({ reason: "inbox-refused-busy" }, "task", "failed");
  assert.deepEqual(reports.map((report) => report.kind === "undelivered" ? [report.kind, report.episode] : [report.kind]), [["degraded"], ["undelivered", true]]);
});

test("#822 review: counts stay in their own episode; unread earlier misses reach the model labelled with their own window", () => {
  const { health, reports, tick } = tracker();
  health.observe(true, () => LOSS);
  health.observe(false, () => LOSS); // first outage at 1_000_000
  health.noteUndelivered({ reason: "no-sender" }, "task", "absent");
  tick(10);
  health.observe(true, () => LOSS); // recovered at 1_000_010; the model has read nothing
  tick(10);
  health.observe(false, () => ({ reason: "unbound" })); // second outage at 1_000_020, no miss
  tick(10);
  health.observe(true, () => LOSS); // recovered at 1_000_030
  assert.deepEqual(reports.filter((report) => report.kind === "restored"), [
    { kind: "restored", since: 1_000_000, until: 1_000_010, undelivered: 1 },
    { kind: "restored", since: 1_000_020, until: 1_000_030, undelivered: 0 },
  ], "the second episode reports no miss of its own");
  assert.equal(
    health.modelNotice(),
    "Subtask callback delivery to this conversation works again. While it was down (1970-01-01T00:16:40.020Z to 1970-01-01T00:16:40.030Z), no task or Watch event was missed. An earlier outage (1970-01-01T00:16:40.000Z to 1970-01-01T00:16:40.010Z) also missed 1 task or Watch event(s), which are not resent. Check SubtasksInspect for the current state of any task you were waiting on.",
  );

  // A third outage after the unread zero-miss second keeps the first outage's own window.
  const third = tracker();
  third.health.observe(true, () => LOSS);
  third.health.observe(false, () => LOSS); // 1_000_000
  third.health.noteUndelivered({ reason: "no-sender" }, "task", "absent");
  third.tick(10);
  third.health.observe(true, () => LOSS); // 1_000_010
  third.tick(10);
  third.health.observe(false, () => LOSS); // 1_000_020, no miss
  third.tick(10);
  third.health.observe(true, () => LOSS); // 1_000_030
  third.tick(10);
  third.health.observe(false, () => ({ reason: "unbound" })); // 1_000_040
  assert.match(third.health.modelNotice() ?? "", /An earlier outage \(1970-01-01T00:16:40\.000Z to 1970-01-01T00:16:40\.010Z\) also missed 1 task or Watch event\(s\)/);

  // Two miss-bearing earlier outages are labelled as several outages, not one.
  const several = tracker();
  several.health.observe(true, () => LOSS);
  several.health.noteUndelivered({ reason: "no-sender" }, "task", "absent"); // 1_000_000
  several.tick(10);
  several.health.observe(true, () => LOSS); // 1_000_010
  several.tick(10);
  several.health.noteUndelivered({ reason: "no-sender" }, "watch", "absent"); // 1_000_020
  several.tick(10);
  several.health.observe(true, () => LOSS); // 1_000_030
  several.tick(10);
  several.health.observe(false, () => ({ reason: "unbound" }));
  assert.match(several.health.modelNotice() ?? "", /Earlier outages within 1970-01-01T00:16:40\.000Z to 1970-01-01T00:16:40\.030Z together missed 2 task or Watch event\(s\)/);

  // While a later episode is still open, the degraded notice labels the earlier window too.
  const second = tracker();
  second.health.observe(true, () => LOSS);
  second.health.noteUndelivered({ reason: "no-sender" }, "watch", "absent");
  second.tick(10);
  second.health.observe(true, () => LOSS);
  second.tick(10);
  second.health.observe(false, () => ({ reason: "unbound" }));
  assert.match(second.health.modelNotice() ?? "", /reason: unbound\), and no task or Watch event has been missed since then\. An earlier outage \(1970-01-01T00:16:40\.000Z to 1970-01-01T00:16:40\.010Z\) also missed 1 task or Watch event\(s\)/);
});

test("#822 events of a run that is no longer current are logged only, and never open an episode", () => {
  const { health, reports } = tracker();
  health.observe(true, () => LOSS);
  health.noteStale({ reason: "run-not-current" }, "task");
  assert.deepEqual(reports, [{ kind: "undelivered", reason: "run-not-current", event: "task", episode: false, undelivered: 0 }]);
  assert.equal(health.modelNotice(), undefined);
});

test("#822 a faulting report sink, clock, or loss label never escapes", () => {
  const health = createNativeCallbackDeliveryHealth({
    report: () => { throw new Error("sink"); },
    now: () => { throw new Error("clock"); },
  });
  health.observe(true, () => LOSS);
  health.observe(false, () => { throw new Error("label"); });
  health.noteUndelivered({ reason: "no-sender" }, "task", "absent");
  assert.match(health.modelNotice() ?? "", /reason: unclassified\), and 1 task or Watch event/);
});

test("#822 reason codes are bounded lowercase kebab", () => {
  assert.equal(nativeCallbackReasonCode("Supervisor Refused: run_not_current"), "supervisor-refused-run-not-current");
  assert.equal(nativeCallbackReasonCode("x".repeat(200)).length, 64);
  assert.equal(nativeCallbackReasonCode("!!!"), "unclassified");
  assert.equal(nativeCallbackReasonCode(undefined), "unclassified");
});

test("#822 the diagnostics record carries only fixed codes, counts, and times", () => {
  const now = () => Date.UTC(2026, 10, 30, 12, 0, 0);
  assert.deepEqual(nativeCallbackDiagnosticRecord("claude", { kind: "degraded", reason: "Dropped Session-End", since: now(), lostAt: now() - 1000 }, now), {
    time: "2026-11-30T12:00:00.000Z",
    level: "warn",
    category: "callback-delivery",
    messageId: "callback-degraded",
    suppressedBefore: 0,
    originatingStack: "not-captured",
    callback: { backend: "claude", reason: "dropped-session-end", since: "2026-11-30T12:00:00.000Z", lostAt: "2026-11-30T11:59:59.000Z" },
  });
  assert.deepEqual(nativeCallbackDiagnosticRecord("codex", { kind: "undelivered", reason: "no-sender", event: "watch", episode: false, undelivered: 0 }, now).callback,
    { backend: "codex", reason: "no-sender", event: "watch", episode: false, undelivered: 0 });
  assert.deepEqual(nativeCallbackDiagnosticRecord("codex", { kind: "uncertain", reason: "delivery-unknown", event: "task" }, now),
    { time: "2026-11-30T12:00:00.000Z", level: "info", category: "callback-delivery", messageId: "callback-uncertain", suppressedBefore: 0, originatingStack: "not-captured", callback: { backend: "codex", reason: "delivery-unknown", event: "task" } });
  assert.deepEqual(nativeCallbackDiagnosticRecord("claude", { kind: "restored", since: now() - 2000, until: now(), undelivered: 4 }, now).callback,
    { backend: "claude", undelivered: 4, since: "2026-11-30T11:59:58.000Z", until: "2026-11-30T12:00:00.000Z" });
});

/* ------------------------------------------------------------------------- *
 * The lane glue                                                              *
 * ------------------------------------------------------------------------- */

const PI_FILE = "/synthetic/pi/dist/cli.js";
const SESSION_A = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const THREAD_A = "019a0000-0000-7000-8000-00000000c682";
const CEILING = Object.freeze({
  loadSdk: () => ({
    parseArgs: () => ({ offline: true }),
    createReadToolDefinition: () => ({ name: "read", description: "Read files." }),
    createBashToolDefinition: () => ({ name: "bash", description: "Execute a command." }),
  }),
  nativePowerShellSupported: () => false,
});
/** The persisted name store applies POSIX ownership rules; these tests need only a stable name. */
const SERVER_NAME = () => ({ status: "created" as const, serverName: "pi-review-gate-callback-health" as never });
const EVENT: ManagedNativeEvent = Object.freeze({
  customType: "pi-review-subtask-event", kind: "completion", executionId: "exec-1", taskId: "task-1", state: "landed",
  content: "Task task-1 landed independently.", diagnostic: undefined, delivery: { deliverAs: "steer" as const, triggerTurn: true },
});
const WATCH_EVENT = Object.freeze({
  customType: "pi-review-subtask-watch", content: "watch", executions: [], delivery: { deliverAs: "steer" as const, triggerTurn: true },
}) as unknown as ManagedNativeEvent;

interface Scratch { readonly root: string; readonly agentDir: string; readonly workspace: string; defer(dispose: () => unknown): void }

function ownedScratch(t: { after(fn: () => void | Promise<void>): void }): Scratch {
  const disposers: Array<() => unknown> = [];
  const raw = mkdtempSync(join(tmpdir(), "prg-callback-health-"));
  const root = realpathSync(raw);
  t.after(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        await dispose();
      } catch {
        // Every later disposer and the root removal still run.
      }
    }
    rmSync(raw, { recursive: true, force: true });
    assert.equal(existsSync(raw), false, "the scratch is removed immediately");
  });
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  for (const dir of [agentDir, workspace]) mkdirSync(dir, { mode: 0o700 });
  mkdirSync(sessionHostStateDir(agentDir), { mode: 0o700 });
  // One supported external worker, so the lane arms; it is never started here.
  const executor = join(root, "executor.cjs");
  writeFileSync(executor, "#!/usr/bin/env node\nprocess.exit(0);\n", "utf8");
  chmodSync(executor, 0o755);
  writeFileSync(join(agentDir, "review-gate.json"), JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: { fake: { adapter: "run-as-binary", command: executor, execution: { protocol: "pi-review-executor-jsonl-v1" } } },
    execution: {
      maxWorkers: 1,
      workerResources: { default: { selection: { source: "external", id: "fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
  }));
  return { root, agentDir, workspace, defer: (dispose) => { disposers.push(dispose); } };
}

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

function laneInput(scratch: Scratch, overrides: Partial<NativeManagedHostLaneInput>): NativeManagedHostLaneInput {
  return {
    platform: "linux",
    broker: {
      register() { throw new Error("unused"); },
      registerNativeHookSource() { throw new Error("unused"); },
      registerNativeMcpSource() { throw new Error("unused"); },
      async dispose() {},
    },
    ownedAgentDir: scratch.agentDir,
    resolveSlotId: (rowId) => (rowId === "row-a" ? "slot-a" : undefined),
    settings: { env: {}, agentDir: scratch.agentDir },
    pi: { executable: PI_FILE, version: "9.9.9", launchArgs: ["--offline"] },
    testHooks: { ceiling: CEILING,
      readOrCreateServerName: SERVER_NAME, createOwner: (options) => createNativeManagedConversationOwner(options) },
    ...overrides,
  };
}

const texts = (result: { readonly content: readonly Record<string, unknown>[] } | undefined): string[] =>
  (result?.content ?? []).map((item) => String(item.text));

/** A synthetic Claude sender: currency only. It is never asked to send in these tests. */
function claudeSender(conversationId: string): { sender: NativeClaudeInboxSender; revoke(): void } {
  let current = true;
  const isCurrent = () => current;
  return { sender: Object.freeze({ conversationId, capability: {} as never, isCurrent }), revoke: () => { current = false; } };
}

test("#822 lane: a Claude sender lost mid-session is announced once, labelled by the host, appended to every proved result, and its return is said once", async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  const reports: NativeManagedHostLaneCallbackReport[] = [];
  const senders = new Map<string, NativeClaudeInboxSender>();
  let loss: NativeCallbackSenderLoss | undefined = { reason: "dropped-conversation-changed", lostAt: 1234 };
  const sinks: Array<(event: ManagedNativeEvent) => void | Promise<void>> = [];
  const armed = createNativeManagedHostLane(laneInput(scratch, {
    claudeInbox: { senderFor: (rowId) => senders.get(rowId), lossFor: () => loss },
    onCallbackDelivery: (report) => { reports.push(report); },
    testHooks: {
      ceiling: CEILING,
      readOrCreateServerName: SERVER_NAME,
      createOwner: (options) => {
        if (options.nativeEventSink) sinks.push(options.nativeEventSink);
        return createNativeManagedConversationOwner(options);
      },
    },
  }));
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const { delegate } = armed.host.lane;
  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };
  const { run } = makeRun();
  const inspect = () => delegate.callTool(laneContext(claude, run), { name: "SubtasksInspect", arguments: {} });

  const first = claudeSender(SESSION_A);
  senders.set("row-a", first.sender);
  const baseline = texts(await inspect());
  assert.ok(baseline.length > 0);
  assert.equal(reports.length, 0, "a working sender reports nothing");

  first.revoke();
  const degraded = texts(await inspect());
  assert.deepEqual(degraded.slice(0, -1), baseline, "the call's own result is unchanged");
  assert.match(degraded.at(-1)!, /^Subtask callback delivery to this conversation is degraded: .*\(reason: dropped-conversation-changed\), and no task or Watch event has been missed since then\./);
  assert.deepEqual(reports.map(({ backend, rowId, slotId, report }) => [backend, rowId, slotId, report.kind]), [["claude", "row-a", "slot-a", "degraded"]]);
  assert.equal(reports[0]!.report.kind === "degraded" && reports[0]!.report.lostAt, 1234);

  // The sink's miss counts against the same episode, with the host's label; no send is attempted.
  loss = { reason: "unbound" };
  assert.equal(sinks.length, 1);
  await assert.rejects(Promise.resolve(sinks[0]!(EVENT)), /no current inbox sender/);
  assert.deepEqual(reports.at(-1)!.report, { kind: "undelivered", reason: "unbound", event: "task", episode: true, undelivered: 1, since: (reports[0]!.report as { since: number }).since });
  assert.match(texts(await inspect()).at(-1)!, /degraded: .*and 1 task or Watch event\(s\) since then were not delivered/, "repeated on every proved call");

  senders.set("row-a", claudeSender(SESSION_A).sender);
  loss = undefined;
  const restored = texts(await inspect());
  assert.match(restored.at(-1)!, /^Subtask callback delivery to this conversation works again\. While it was down \(.+ to .+\), 1 task or Watch event\(s\) were not delivered and are not resent/);
  assert.deepEqual(reports.map(({ report }) => report.kind), ["degraded", "undelivered", "restored"]);
  assert.deepEqual(texts(await inspect()), baseline, "the restored notice is given once");
});

test("#822 lane: a Claude hold whose sender never worked keeps its results unchanged and only logs misses", async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  const reports: NativeManagedHostLaneCallbackReport[] = [];
  const sinks: Array<(event: ManagedNativeEvent) => void | Promise<void>> = [];
  const armed = createNativeManagedHostLane(laneInput(scratch, {
    claudeInbox: { senderFor: () => undefined, lossFor: () => ({ reason: "unbound" }) },
    onCallbackDelivery: (report) => { reports.push(report); },
    testHooks: {
      ceiling: CEILING,
      readOrCreateServerName: SERVER_NAME,
      createOwner: (options) => {
        if (options.nativeEventSink) sinks.push(options.nativeEventSink);
        return createNativeManagedConversationOwner(options);
      },
    },
  }));
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };
  const { run } = makeRun();
  const result = await armed.host.lane.delegate.callTool(laneContext(claude, run), { name: "SubtasksInspect", arguments: {} });
  assert.equal(texts(result).some((line) => /callback delivery/.test(line)), false);
  assert.equal(sinks.length, 1);
  await assert.rejects(Promise.resolve(sinks[0]!(EVENT)), /no current inbox sender/);
  assert.deepEqual(reports.map(({ report }) => report), [{ kind: "undelivered", reason: "unbound", event: "task", episode: false, undelivered: 0 }]);
});

test("#822 lane: every Codex sink outcome reaches the tracker; a revoked run's events are logged only", async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  const reports: NativeManagedHostLaneCallbackReport[] = [];
  const sinks: Array<(event: ManagedNativeEvent) => void | Promise<void>> = [];
  let current = true;
  let outcome: "sent" | "not-delivered" | "unknown" = "sent";
  let beforeReply: (() => Promise<void>) | undefined;
  const sender: NativeCodexCallbackSender = Object.freeze({
    conversationId: THREAD_A,
    leaseId: "lease-a",
    generation: 1,
    version: "0.171.0",
    isCurrent: () => current,
    deliver: async () => {
      await beforeReply?.();
      return (outcome === "sent"
      ? { route: "composed", outcome: { route: "fault", delivery: "unknown" }, delivery: "sent-unconfirmed", socketClosed: Promise.resolve() }
      : outcome === "unknown"
        ? { route: "composed", outcome: { route: "fault", delivery: "unknown" }, delivery: "unknown", socketClosed: Promise.resolve() }
        : { route: "precheck-declined", reason: "user-stopped", delivery: "not-delivered" }) as never;
    },
  });
  const armed = createNativeManagedHostLane(laneInput(scratch, {
    codexCallback: { senderFor: () => (current ? sender : undefined), lossFor: () => (current ? undefined : { reason: "successor-root" }) },
    onCallbackDelivery: (report) => { reports.push(report); },
    testHooks: {
      ceiling: CEILING,
      readOrCreateServerName: SERVER_NAME,
      createOwner: (options) => {
        if (options.nativeEventSink) sinks.push(options.nativeEventSink);
        return createNativeManagedConversationOwner(options);
      },
    },
  }));
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const codex = { rowId: "row-a", backend: "codex" as const, workspace: scratch.workspace, conversationId: THREAD_A };
  const owned = makeRun();
  const inspect = () => armed.host.lane.delegate.callTool(laneContext(codex, owned.run), { name: "SubtasksInspect", arguments: {} });
  await inspect();
  const sink = sinks[0]!;
  const kinds = () => reports.map(({ report }) => report.kind === "undelivered" || report.kind === "uncertain" ? `${report.kind}:${(report as { reason: string }).reason}` : report.kind);

  await sink(EVENT);
  assert.deepEqual(kinds(), [], "a send that reached the backend arms the channel quietly");

  outcome = "not-delivered";
  await assert.rejects(Promise.resolve(sink(EVENT)), /not delivered \(user-stopped\)/);
  assert.deepEqual(kinds(), ["degraded", "undelivered:not-delivered-user-stopped"]);

  outcome = "unknown";
  await assert.rejects(Promise.resolve(sink(WATCH_EVENT)), /outcome is unknown/);
  assert.deepEqual(kinds().slice(2), ["uncertain:delivery-unknown"], "an uncertain send is never a miss");

  // A failed send with a still-current sender: proved results keep saying degraded.
  for (const call of [1, 2]) {
    assert.match(texts(await inspect()).at(-1)!, /degraded: .*\(reason: not-delivered-user-stopped\), and 1 task or Watch event\(s\) since then/, `result ${call}`);
  }
  assert.equal(reports.some(({ report }) => report.kind === "restored"), false, "currency alone never reports recovery from a failed send");

  current = false;
  await assert.rejects(Promise.resolve(sink(EVENT)), /no current verified callback sender/);
  assert.equal((reports.at(-1)!.report as { reason?: string }).reason, "successor-root");
  assert.match(texts(await inspect()).at(-1)!, /degraded: .*\(reason: not-delivered-user-stopped\), and 2 task or Watch event\(s\) since then were not delivered/);

  current = true;
  outcome = "sent";
  await sink(EVENT);
  assert.equal(reports.at(-1)!.report.kind, "restored");
  assert.match(texts(await inspect()).at(-1)!, /works again\. .*2 task or Watch event\(s\) were not delivered and are not resent/);

  // A send in flight whose sender is withdrawn (and seen withdrawn) before its
  // reply never restores the channel; the outage stays one episode.
  beforeReply = async () => {
    beforeReply = undefined;
    current = false;
    assert.match(texts(await inspect()).at(-1)!, /degraded: .*\(reason: successor-root\)/);
  };
  const restoredBefore = reports.filter(({ report }) => report.kind === "restored").length;
  const degradedBefore = reports.filter(({ report }) => report.kind === "degraded").length;
  await sink(EVENT);
  assert.equal(reports.filter(({ report }) => report.kind === "restored").length, restoredBefore, "no recovery from a withdrawn sender's reply");
  assert.match(texts(await inspect()).at(-1)!, /degraded: .*\(reason: successor-root\)/, "still the same outage");
  assert.equal(reports.filter(({ report }) => report.kind === "degraded").length, degradedBefore + 1, "one episode, not two");
  current = true;

  owned.revoke();
  await assert.rejects(Promise.resolve(sink(EVENT)), /no longer current/);
  assert.deepEqual(reports.at(-1)!.report, { kind: "undelivered", reason: "run-not-current", event: "task", episode: false, undelivered: 0 });
});

test("#822 review: a sender seen only at proved discovery arms the tracker; its loss before any result or send is announced", async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  const reports: NativeManagedHostLaneCallbackReport[] = [];
  const senders = new Map<string, NativeClaudeInboxSender>();
  const armed = createNativeManagedHostLane(laneInput(scratch, {
    claudeInbox: { senderFor: (rowId) => senders.get(rowId), lossFor: () => ({ reason: "dropped-session-end" }) },
    onCallbackDelivery: (report) => { reports.push(report); },
  }));
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const { delegate } = armed.host.lane;
  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };
  const { run } = makeRun();

  // The sender is withdrawn in the microtask right after the listing's own Watch
  // check saw it current: before the tracker's fresh read.
  const live = claudeSender(SESSION_A);
  senders.set("row-a", Object.freeze({
    ...live.sender,
    isCurrent: () => {
      const current = live.sender.isCurrent();
      if (current) queueMicrotask(live.revoke);
      return current;
    },
  }));
  const listed = (await delegate.listTools(laneContext(claude, run))).map((tool) => tool.name);
  assert.ok(listed.includes("SubtasksWatch"), "the listing's Watch check saw the live sender");

  const result = texts(await delegate.callTool(laneContext(claude, run), { name: "SubtasksInspect", arguments: {} }));
  assert.match(result.at(-1)!, /^Subtask callback delivery to this conversation is degraded: .*\(reason: dropped-session-end\)/);
  assert.deepEqual(reports.map(({ report }) => report.kind), ["degraded"]);
});

test("#822 review: a sender proved by Watch admission arms the tracker; its loss before the result is announced", async (t) => {
  const scratch = ownedScratch(t);
  await initGitRepo(scratch.workspace);
  const reports: NativeManagedHostLaneCallbackReport[] = [];
  const senders = new Map<string, NativeClaudeInboxSender>();
  const armed = createNativeManagedHostLane(laneInput(scratch, {
    claudeInbox: { senderFor: (rowId) => senders.get(rowId), lossFor: () => ({ reason: "dropped-session-end" }) },
    onCallbackDelivery: (report) => { reports.push(report); },
  }));
  assert.equal(armed.status, "armed", JSON.stringify(armed));
  if (armed.status !== "armed") return;
  const drainArmed = armed.host.drain;
  scratch.defer(() => drainArmed());
  const claude = { rowId: "row-a", backend: "claude" as const, workspace: scratch.workspace, conversationId: SESSION_A };
  const { run } = makeRun();

  // No listing first: the Watch call's own live admission sees the sender, which
  // is withdrawn in the next microtask, before the result is composed.
  const live = claudeSender(SESSION_A);
  senders.set("row-a", Object.freeze({
    ...live.sender,
    isCurrent: () => {
      const current = live.sender.isCurrent();
      if (current) queueMicrotask(live.revoke);
      return current;
    },
  }));
  const result = texts(await armed.host.lane.delegate.callTool(laneContext(claude, run), {
    name: "SubtasksWatch",
    arguments: { executionId: "missing", after: "30s" },
  }));
  assert.match(result.join("\n"), /Unknown execution group missing/, "the call passed live sender admission");
  assert.match(result.at(-1)!, /^Subtask callback delivery to this conversation is degraded: .*\(reason: dropped-session-end\)/);
  assert.deepEqual(reports.map(({ report }) => report.kind), ["degraded"]);
});
