/**
 * #1192: the shared SessionSend handoff reporting rule, synthetic only.
 *
 * Covers every Claude inbox disposition and every owned Codex callback route,
 * including a Codex-confirmed queued row whose start alone is uncertain (the
 * idle auto-dispatch case), through the real callback composer with a scripted
 * queue lane. No live session, socket, provider, or filesystem scratch is used.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  NATIVE_CODEX_CALLBACK_LANE_OWNERSHIP,
  type NativeCodexCallbackSteerLane,
  type NativeCodexCallbackSteerOutcome,
} from "../src/session-host/native-codex-callback-delivery";
import {
  NATIVE_CODEX_CALLBACK_QUEUE_LANE_OWNERSHIP,
  createNativeCodexCallbackComposer,
  type NativeCodexCallbackComposedOutcome,
  type NativeCodexCallbackQueueLane,
  type NativeCodexCallbackRootFacts,
} from "../src/session-host/native-codex-callback-composition";
import type { NativeCodexManagedDeliveryResult } from "../src/session-host/native-codex-managed-delivery";
import type { NativeCodexIdleWakeOutcome, NativeCodexIdleWakeQueueMethod, NativeCodexIdleWakeReply } from "../src/session-host/native-codex-idle-wake";
import { claudeInboxSessionPeerResult, codexCallbackSessionPeerResult } from "../src/session-host/session-peer-handoff";
import { sessionSendResult } from "../src/session-host/session-peer-tools";

const THREAD = "019a0000-0000-7000-8000-000000001192";
const RUN = "run-generation-1";
const ROW = "queued-row-1";
const MSG_ID = "callback-record-1192";
const closed = Promise.resolve();

const composed = (outcome: NativeCodexCallbackComposedOutcome): NativeCodexManagedDeliveryResult =>
  ({ route: "composed", outcome, delivery: outcome.delivery, socketClosed: closed });

const uncertain = (
  stage: "add" | "start" | "delete",
  reason: Extract<NativeCodexIdleWakeOutcome, { kind: "uncertain" }>["reason"],
  queuedSubmissionId: string | null = stage === "add" ? null : ROW,
): NativeCodexIdleWakeOutcome => ({ kind: "uncertain", stage, reason, queuedSubmissionId });

const steerAccepted = { status: "accepted", sent: true, placement: "unconfirmed" } as unknown as NativeCodexCallbackSteerOutcome;
const steerUncertain = { status: "uncertain", reason: "timeout", sent: "unknown" } as unknown as NativeCodexCallbackSteerOutcome;
const steerRefused = { status: "refused", code: "lane-not-sent", sent: false } as unknown as NativeCodexCallbackSteerOutcome;
const busyRemoved = { kind: "busy-removed", queuedSubmissionId: ROW } as const;

test("#1192 Claude inbox: a complete write is delivered, an indeterminate one unknown, a refusal refused", () => {
  assert.equal(claudeInboxSessionPeerResult({ disposition: "sent_unconfirmed" }), "claude_inbox_delivered");
  assert.equal(claudeInboxSessionPeerResult({ disposition: "unknown" }), "unknown");
  assert.equal(claudeInboxSessionPeerResult({ disposition: "refused" }), "refused");
});

test("#1192 Codex: nothing written stays unavailable or refused", () => {
  for (const reason of ["aborted", "facts-unknown", "facts-stale", "user-stopped"] as const) {
    assert.equal(codexCallbackSessionPeerResult({ route: "precheck-declined", reason, delivery: "not-delivered" }), "refused", reason);
  }
  assert.equal(codexCallbackSessionPeerResult({ route: "precheck-declined", reason: "not-current", delivery: "not-delivered" }), "unavailable");
  assert.equal(codexCallbackSessionPeerResult({
    route: "transport-unavailable", code: "not-ready", delivery: "not-delivered", socketClosed: closed,
  } as unknown as NativeCodexManagedDeliveryResult), "unavailable");
  assert.equal(codexCallbackSessionPeerResult(composed({ route: "declined", reason: "in-flight", delivery: "not-delivered" })), "refused");
  assert.equal(codexCallbackSessionPeerResult(composed({ route: "busy-steer", delivery: "not-delivered", steer: steerRefused })), "refused");
  assert.equal(codexCallbackSessionPeerResult(composed({
    route: "idle-queue", delivery: "not-delivered", idle: busyRemoved, raceDeclined: "not-busy",
  })), "refused");
});

test("#1192 Codex: an accepted steer, a started turn, and a confirmed queued row are accepted", () => {
  assert.equal(codexCallbackSessionPeerResult(composed({ route: "busy-steer", delivery: "sent-unconfirmed", steer: steerAccepted })), "accepted");
  assert.equal(codexCallbackSessionPeerResult(composed({
    route: "idle-queue", delivery: "turn-started", idle: { kind: "started", queuedSubmissionId: ROW, turnId: "turn-1" },
  })), "accepted");
  assert.equal(codexCallbackSessionPeerResult(composed({
    route: "idle-race-steer", delivery: "sent-unconfirmed", idle: busyRemoved, steer: steerAccepted,
  })), "accepted");
  for (const reason of ["row-absent", "timeout", "closed", "write", "transport-error", "error-response", "malformed-response"] as const) {
    assert.equal(codexCallbackSessionPeerResult(composed({
      route: "idle-queue", delivery: "unknown", idle: uncertain("start", reason),
    })), "accepted", `confirmed row, uncertain start (${reason})`);
  }
});

test("#1192 Codex: a genuinely indeterminate attempt stays unknown", () => {
  for (const reason of ["timeout", "closed", "transport-error", "error-response", "malformed-response", "identity-mismatch"] as const) {
    assert.equal(codexCallbackSessionPeerResult(composed({
      route: "idle-queue", delivery: "unknown", idle: uncertain("add", reason),
    })), "unknown", `uncertain add (${reason})`);
  }
  for (const reason of ["timeout", "not-deleted", "malformed-response"] as const) {
    assert.equal(codexCallbackSessionPeerResult(composed({
      route: "idle-queue", delivery: "unknown", idle: uncertain("delete", reason),
    })), "unknown", `uncertain delete (${reason})`);
  }
  assert.equal(codexCallbackSessionPeerResult(composed({
    route: "idle-queue", delivery: "unknown", idle: uncertain("start", "timeout", null),
  })), "unknown", "a start without a confirmed row id proves nothing");
  assert.equal(codexCallbackSessionPeerResult(composed({ route: "busy-steer", delivery: "unknown", steer: steerUncertain })), "unknown");
  assert.equal(codexCallbackSessionPeerResult(composed({
    route: "idle-race-steer", delivery: "unknown", idle: busyRemoved, steer: steerUncertain,
  })), "unknown");
  assert.equal(codexCallbackSessionPeerResult(composed({ route: "duplicate", delivery: "unknown" })), "unknown");
  assert.equal(codexCallbackSessionPeerResult(composed({ route: "fault", delivery: "unknown" })), "unknown");
});

test("#1192 Codex idle auto-dispatch: the real composer's row-absent start reaches the sender as accepted, once", async () => {
  const idleFacts: NativeCodexCallbackRootFacts = {
    threadId: THREAD, runId: RUN, activity: { state: "idle", lastTurnId: null }, userStop: "none",
  };
  const calls: string[] = [];
  const script: Partial<Record<NativeCodexIdleWakeQueueMethod, NativeCodexIdleWakeReply>> = {
    "thread/queue/add": { kind: "result", result: { queuedSubmission: { id: ROW, clientUserMessageId: MSG_ID } } },
    // Codex already started the head row inside `add` (idle, uninterrupted thread).
    "thread/queue/start": { kind: "error", code: -32600, message: `queued submission not found: ${ROW}` },
  };
  const queueLane: NativeCodexCallbackQueueLane = {
    ownership: NATIVE_CODEX_CALLBACK_QUEUE_LANE_OWNERSHIP,
    async request(method) {
      calls.push(method);
      const reply = script[method];
      if (reply === undefined) throw new Error(`unscripted ${method}`);
      return reply;
    },
  };
  const steerLane: NativeCodexCallbackSteerLane = {
    ownership: NATIVE_CODEX_CALLBACK_LANE_OWNERSHIP,
    endpoint: { kind: "unix", socketPath: "/synthetic/codex.sock" },
    capability: { expectedTurnSteer: true },
    async steer() { throw new Error("an idle row is never steered"); },
  };
  const composer = createNativeCodexCallbackComposer({
    owned: { threadId: THREAD, runId: RUN }, readFacts: () => idleFacts, steerLane, queueLane,
  });
  const outcome = await composer.deliver({ clientUserMessageId: MSG_ID, text: "peer text" });
  assert.equal(outcome.delivery, "unknown", "the composer's own classification (used by subtask callbacks) is unchanged");
  const result = codexCallbackSessionPeerResult(composed(outcome));
  assert.equal(result, "accepted");
  assert.deepEqual(calls, ["thread/queue/add", "thread/queue/start"], "one add and one start; nothing deleted or resent");
  assert.deepEqual(sessionSendResult(result).content, [{ type: "text", text: "The peer's host accepted the message for delivery." }]);
});
