import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test, type TestContext } from "node:test";

import { toolReviewBaseline } from "../src/review-evidence";
import { NativeReviewTrace } from "../src/session-host/native-review-application-events";
import { takeNativeReviewHandoff } from "../src/session-host/native-review-handoff";
import type { NativeReviewVerdict } from "../src/session-host/native-review-hook-protocol";
import {
  NativeReviewHookTransaction,
  type HookConversation,
  type HookFeedbackStore,
  type HookTransactionInput,
  type NativeReviewCaptureScope,
} from "../src/session-host/native-review-hook-transaction";
import { NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE } from "../src/session-host/native-review-notice";
import { NativeReviewObservations } from "../src/session-host/native-review-observations";
import {
  beginAgentRun,
  closeReviewWindow,
  createState,
  setReviewWindowCheckpointBaseline,
  type PendingModelDelivery,
  type ReviewWindow,
} from "../src/state";

const TURN = "turn-1";
const ALLOW: NativeReviewVerdict = { action: "allow" };
const BLOCK: NativeReviewVerdict = { action: "block", reason: "fix it", userMessage: "changes requested" };

function gate(): { readonly opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open: () => open() };
}

/** A conversation with an armed window, real observations, and a log of what one
 * hook published to it. Durable saves are scripted per test. */
function conversation() {
  const state = createState();
  const observations = new NativeReviewObservations();
  const log: string[] = [];
  const owed = new Map<string, string>();
  const facts = {
    disposed: false, closed: false, identityLost: false, conflict: false, unreadable: undefined as string | undefined,
    store: undefined as HookFeedbackStore | undefined,
  };
  beginAgentRun(state);
  const window = (): ReviewWindow => state.reviewWindow!;
  const arm = (): void => setReviewWindowCheckpointBaseline(state, toolReviewBaseline("workspace", false));
  const port: HookConversation = {
    observations,
    disposed: () => facts.disposed,
    closed: () => facts.closed,
    currentWindow: () => state.reviewWindow,
    identityLost: () => facts.identityLost,
    intervalOpened: () => { log.push(`opened ${observations.armedTurn()}`); },
    disableUnarmedWindow: () => { log.push("disabled"); },
    steeredStop: (cut) => { log.push(`steered ${cut.turnId}`); },
    owes: (kind) => owed.has(kind),
    oweFailure: (kind, notice) => { owed.set(kind, notice); },
    takeUnreadableSettingsNotice: () => {
      const notice = facts.unreadable;
      facts.unreadable = undefined;
      return notice;
    },
    deliver: (signal, verdict, reconcileNotice) => {
      if (signal.aborted) return verdict;
      log.push("delivered");
      return reconcileNotice === undefined ? verdict
        : { ...verdict, userMessage: [verdict.userMessage, reconcileNotice].filter(Boolean).join("\n") };
    },
    feedbackStore: () => facts.store,
    released: () => { log.push("released"); },
  };
  /** Open the turn's interval, as an earlier accepted prompt would have. */
  const openTurn = (): void => {
    arm();
    observations.openPrompt(observations.cut("UserPromptSubmit", TURN), window());
  };
  const admit = (event: HookTransactionInput["event"], options: {
    readonly relay?: AbortController; readonly scope?: NativeReviewCaptureScope; readonly deadlineMs?: number; readonly guarded?: boolean;
  } = {}) => {
    const relay = options.relay ?? new AbortController();
    const tx = new NativeReviewHookTransaction({
      event, relay: relay.signal, scope: "scope" in options ? options.scope : true,
      cut: observations.cut(event, TURN), conflicts: options.guarded ? () => facts.conflict : undefined,
      deadlineMs: options.deadlineMs ?? 0,
      trace: new NativeReviewTrace({ backend: "codex" }, { backend: "codex", event, sessionId: "session", turnId: TURN }),
      conversation: port,
    });
    return { tx, relay };
  };
  return { state, observations, log, owed, facts, window, arm, openTurn, admit };
}

function queuedDelivery(): PendingModelDelivery {
  return { deliveryId: "delivery", kind: "review_transmission", channel: "stop_hook", message: "fix it",
    status: "queued", createdAt: "2026-01-01T00:00:00.000Z" };
}

/** `saves` scripts each save in order; `during` runs inside that save. */
function feedbackStore(pending: PendingModelDelivery[], saves: readonly { readonly ok: boolean; readonly during?: () => void }[]) {
  const log: string[] = [];
  let index = 0;
  const store: HookFeedbackStore = {
    async save(draining) {
      const step = saves[index++];
      assert.ok(step, "no unexpected save");
      log.push(`save ${pending[0]?.status}${draining ? " draining" : ""}`);
      await Promise.resolve();
      step.during?.();
      return step.ok;
    },
    failureNotice: () => "state was not saved",
    oweFailureNotice: () => { log.push("owed"); },
    takeUncertain: () => {
      const index = pending.findIndex(delivery => delivery.status === "uncertain");
      if (index < 0) return false;
      pending.splice(index, 1);
      return true;
    },
    awaits: (delivery) => pending[0] === delivery,
    saveLater: () => { log.push("later"); },
  };
  return { store, log };
}

/** A Stop that records a verdict and claims its feedback. */
function recordFeedback(tx: NativeReviewHookTransaction, delivery: PendingModelDelivery) {
  return async (): Promise<NativeReviewVerdict> => {
    tx.recordVerdict();
    tx.claim(delivery);
    return BLOCK;
  };
}

test("hooks wait for their slot, and a boundary lost while queued never runs its work", async () => {
  const c = conversation();
  const ahead = gate();
  const { tx } = c.admit("Stop", { guarded: true });
  let ran = false;
  const { reply } = tx.run(ahead.opened, async () => { ran = true; return BLOCK; });
  c.facts.conflict = true;
  ahead.open();
  assert.deepEqual(await reply, ALLOW);
  assert.equal(ran, false);
  // The loss latches: the other turn ending does not hand the boundary back.
  c.facts.conflict = false;
  assert.equal(tx.lostBoundary(), true);
});

test("a failed slot ahead does not stop the next hook, and a stale steering proof does", async () => {
  const c = conversation();
  c.openTurn();
  const first = c.admit("Stop");
  assert.deepEqual(await first.tx.run(Promise.reject(new Error("earlier work failed")), async () => BLOCK).reply, BLOCK);
  const second = c.admit("Stop");
  let ran = false;
  assert.deepEqual(await second.tx.run(Promise.resolve(), async () => { ran = true; return BLOCK; }, () => false).reply, ALLOW);
  assert.equal(ran, false);
  assert.equal(second.tx.lostBoundary(), true);
});

test("an accepted prompt publishes its policy, guidance and fallback arm in order, then opens its interval", async () => {
  const c = conversation();
  const { tx } = c.admit("UserPromptSubmit");
  const window = c.window();
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.stageFallbackArm({ window, commit: () => { c.log.push("fallback"); c.arm(); } });
    tx.stageGuidance(() => { c.log.push("guidance"); return "continuing"; });
    tx.stageCapturePolicy({ window, commit: () => c.log.push("policy") });
    assert.deepEqual(c.log, [], "staging publishes nothing");
    return { action: "allow", userMessage: "snapshot failed" };
  });
  assert.deepEqual(await reply, { action: "allow", userMessage: "continuing\nsnapshot failed" });
  assert.deepEqual(c.log, ["policy", "guidance", "fallback", `opened ${TURN}`, "delivered", "released"]);
});

test("a staged arm for a replaced window is discarded, not published into the new one", async () => {
  const c = conversation();
  const { tx } = c.admit("UserPromptSubmit");
  const window = c.window();
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.stageCapturePolicy({ window, commit: () => c.log.push("policy") });
    tx.stageFallbackArm({ window, commit: () => c.log.push("fallback") });
    closeReviewWindow(c.state);
    beginAgentRun(c.state);
    return ALLOW;
  });
  assert.deepEqual(await reply, { action: "allow", userMessage: NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE });
  assert.deepEqual(c.log, ["delivered", "released"]);
  assert.equal(c.observations.armedTurn(), undefined);
});

test("a prompt superseded while arming publishes nothing", async () => {
  const c = conversation();
  const { tx } = c.admit("UserPromptSubmit");
  const window = c.window();
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.stageCapturePolicy({ window, commit: () => c.log.push("policy") });
    tx.stageGuidance(() => { c.log.push("guidance"); return undefined; });
    tx.stageFallbackArm({ window, commit: () => c.log.push("fallback") });
    c.observations.supersedePendingPrompt();
    return ALLOW;
  });
  assert.deepEqual(await reply, ALLOW);
  assert.deepEqual(c.log, ["released"]);
});

test("a hang-up keeps owned guidance but disables the window its fallback never armed", async () => {
  const c = conversation();
  const { tx, relay } = c.admit("UserPromptSubmit");
  const window = c.window();
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.begin(true);
    tx.stageGuidance(() => { c.log.push("guidance"); return undefined; });
    tx.stageFallbackArm({ window, commit: () => c.log.push("fallback") });
    relay.abort(new Error("socket closed"));
    return ALLOW;
  });
  assert.deepEqual(await reply, ALLOW);
  assert.deepEqual(c.log, ["disabled", "guidance", "released"]);
  assert.match(c.owed.get("disconnected") ?? "", /disconnected during turn preparation/);
});

test("the first interruption names the outcome; a later hang-up does not replace it", async () => {
  const c = conversation();
  c.openTurn();
  const owner = new AbortController();
  const { tx, relay } = c.admit("Stop", { scope: { signal: owner.signal, isLive: () => !owner.signal.aborted } });
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.begin(true);
    owner.abort(new Error("turn ended"));
    relay.abort(new Error("socket closed"));
    assert.equal((tx.signal.reason as Error).message, "turn ended");
    return ALLOW;
  });
  assert.deepEqual(await reply, ALLOW);
  assert.deepEqual([...c.owed.keys()], ["interrupted"]);
});

test("a hook already foreign when interrupted owes its conversation nothing", async () => {
  const c = conversation();
  c.openTurn();
  const { tx, relay } = c.admit("Stop", { guarded: true });
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.begin(true);
    c.facts.conflict = true;
    relay.abort();
    return ALLOW;
  });
  assert.deepEqual(await reply, ALLOW);
  assert.equal(c.owed.size, 0);
});

test("supersession is quiet: its owner discloses it", async () => {
  const c = conversation();
  c.openTurn();
  const { tx } = c.admit("Stop");
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.begin(true);
    c.facts.closed = true;
    tx.abort(new Error("the conversation changed"));
    return BLOCK;
  });
  assert.deepEqual(await reply, ALLOW);
  assert.equal(c.owed.size, 0);
  assert.deepEqual(c.log, ["released"]);
});

test("a genuine failure that raced a hang-up is the outcome that is owed", async () => {
  const c = conversation();
  c.openTurn();
  const { tx, relay } = c.admit("Stop");
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.begin(true);
    tx.fail("the reviewer crashed");
    relay.abort();
    return ALLOW;
  });
  assert.deepEqual(await reply, ALLOW);
  assert.deepEqual([...c.owed], [["failure", "the reviewer crashed"]]);
});

test("a user message releases a Stop only in its own turn and only before the verdict", async () => {
  const c = conversation();
  c.openTurn();
  const { tx } = c.admit("Stop");
  assert.equal(tx.interruptForPrompt(TURN), false, "nothing was accepted yet");
  tx.acceptUserInput();
  const { reply } = tx.run(Promise.resolve(), async () => {
    assert.equal(tx.interruptForPrompt("another-turn"), false);
    assert.equal(tx.signal.aborted, false);
    assert.equal(tx.interruptForPrompt(TURN), true);
    assert.equal(tx.signal.reason, "user_input");
    return BLOCK;
  });
  const answer = await reply;
  assert.equal(answer.action, "allow");
  assert.match(answer.userMessage ?? "", /interrupted by a new prompt/);
  assert.deepEqual(c.log, [`steered ${TURN}`, "delivered", "released"]);

  const recorded = conversation();
  recorded.openTurn();
  const next = recorded.admit("Stop");
  next.tx.acceptUserInput();
  assert.deepEqual(await next.tx.run(Promise.resolve(), async () => {
    next.tx.recordVerdict();
    assert.equal(next.tx.interruptForPrompt(TURN), false);
    return BLOCK;
  }).reply, BLOCK);
});

test("the deadline answers a stalled hook while its slot stays held", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const c = conversation();
  c.openTurn();
  const { tx } = c.admit("Stop", { deadlineMs: 1_000 });
  const stalled = gate();
  const started = gate();
  const { settled, reply } = tx.run(Promise.resolve(), async () => {
    tx.begin(true);
    tx.stageReconcileNotice("reviewers changed");
    started.open();
    await stalled.opened;
    return BLOCK;
  });
  let released = false;
  void settled.then(() => { released = true; });
  await started.opened;
  t.mock.timers.tick(999);
  assert.equal(tx.signal.aborted, false);
  t.mock.timers.tick(1);
  const answer = await reply;
  assert.equal(answer.action, "allow");
  assert.match(answer.userMessage ?? "", /hit its time limit and was cancelled[^]*reviewers changed/);
  assert.equal(released, false, "late work still holds the conversation's slot");
  stalled.open();
  assert.deepEqual(await settled, ALLOW, "the late verdict is not delivered twice");
  assert.equal(c.owed.size, 0, "the deadline already told this hook");
  assert.deepEqual(c.log, ["delivered", "released"]);
});

test("the deadline keeps an earlier cause, and says when the verdict was already recorded", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const recorded of [false, true]) {
    const c = conversation();
    c.openTurn();
    const owner = new AbortController();
    const { tx } = c.admit("Stop", { deadlineMs: 10, scope: { signal: owner.signal, isLive: () => true } });
    const stalled = gate();
    const started = gate();
    const { settled, reply } = tx.run(Promise.resolve(), async () => {
      if (recorded) tx.recordVerdict();
      owner.abort();
      started.open();
      await stalled.opened;
      return ALLOW;
    });
    await started.opened;
    t.mock.timers.tick(10);
    assert.match((await reply).userMessage ?? "", recorded ? /after the verdict was recorded/ : /was interrupted/);
    stalled.open();
    await settled;
  }
});

test("a settled hook leaves no timer or listener behind", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const c = conversation();
  c.openTurn();
  const owner = new AbortController();
  const { tx, relay } = c.admit("Stop", { deadlineMs: 50, scope: { signal: owner.signal, isLive: () => true } });
  assert.equal(getEventListeners(relay.signal, "abort").length, 1);
  assert.equal(getEventListeners(owner.signal, "abort").length, 1);
  const { settled } = tx.run(Promise.resolve(), async () => ALLOW);
  await settled;
  for (const signal of [relay.signal, owner.signal, tx.signal]) assert.equal(getEventListeners(signal, "abort").length, 0);
  t.mock.timers.tick(50);
  relay.abort();
  assert.equal(tx.signal.aborted, false);
  assert.deepEqual(c.log, ["delivered", "released"]);
});

test("losing the scope undoes only this Stop's claim and never opens a response", async () => {
  const c = conversation();
  c.openTurn();
  const window = c.window();
  window.evidence.finalAssistantSummaries.push("earlier claim");
  let live = true;
  const { tx } = c.admit("Stop", { scope: { signal: new AbortController().signal, isLive: () => live } });
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.appendClaim(window, "this claim");
    assert.equal(window.evidence.finalAssistantSummaries.length, 2);
    tx.stageResponse(window, window.activeExchange!);
    tx.stageFallbackLatch(() => c.log.push("latched"));
    live = false;
    assert.equal(tx.mayPublish(), false);
    return BLOCK;
  });
  assert.deepEqual(await reply, { action: "allow", userMessage: NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE });
  assert.deepEqual(window.evidence.finalAssistantSummaries, ["earlier claim"]);
  assert.deepEqual(c.log, ["delivered", "released"]);
});

test("a delivered Stop keeps its claim and publishes the rebase, then the latch", async () => {
  const c = conversation();
  c.openTurn();
  const window = c.window();
  const { tx } = c.admit("Stop", { guarded: true });
  await tx.run(Promise.resolve(), async () => {
    tx.appendClaim(window, "this claim");
    tx.stageFallbackLatch(() => c.log.push("latched"));
    tx.stageSkippedRebase({ window, commit: () => c.log.push("rebased") });
    return ALLOW;
  }).reply;
  assert.deepEqual(window.evidence.finalAssistantSummaries, ["this claim"]);
  assert.deepEqual(c.log, ["rebased", "latched", "delivered", "released"]);
});

test("a recorded block opens its response interval, even after a hang-up if the feedback is still claimed", async () => {
  for (const [hangUp, claimed, opens] of [[false, false, true], [true, true, true], [true, false, false]] as const) {
    const c = conversation();
    c.openTurn();
    const window = c.window();
    const { tx, relay } = c.admit("Stop");
    await tx.run(Promise.resolve(), async () => {
      const exchange = { ...window.activeExchange!, sequence: window.activeExchange!.sequence + 1 };
      window.activeExchange = exchange;
      tx.recordVerdict();
      if (claimed) tx.claim(queuedDelivery());
      tx.stageResponse(window, exchange);
      if (hangUp) relay.abort();
      return BLOCK;
    }).reply;
    assert.equal(c.log.includes(`opened ${TURN}`), opens);
    assert.equal(c.observations.preservePrompt(TURN, window) !== undefined, opens);
  }
});

test("the unreadable-settings warning is taken only by a hook that can show it", async () => {
  const c = conversation();
  c.facts.unreadable = "settings unreadable";
  const gone = c.admit("Stop");
  await gone.tx.run(Promise.resolve(), async () => {
    gone.tx.stageUnreadableSettings();
    gone.relay.abort();
    return ALLOW;
  }).reply;
  assert.equal(c.facts.unreadable, "settings unreadable");
  const shown = c.admit("Stop");
  const work = async (): Promise<NativeReviewVerdict> => { shown.tx.stageUnreadableSettings(); return ALLOW; };
  assert.deepEqual(await shown.tx.run(Promise.resolve(), work).reply, { action: "allow", userMessage: "settings unreadable" });
  assert.equal(c.facts.unreadable, undefined);
});

test("a publication that throws re-enters finalization without repeating consumed effects", async () => {
  const c = conversation();
  const { tx } = c.admit("UserPromptSubmit");
  const window = c.window();
  let attempts = 0;
  const { reply } = tx.run(Promise.resolve(), async () => {
    tx.stageGuidance(() => { c.log.push("guidance"); return undefined; });
    tx.stageFallbackArm({ window, commit: () => {
      attempts += 1;
      if (attempts === 1) throw new Error("publish failed");
      c.arm();
    } });
    return ALLOW;
  });
  const answer = await reply;
  assert.equal(answer.action, "allow");
  assert.match(answer.userMessage ?? "", /publish failed/);
  assert.equal(attempts, 2, "the unpublished arm is still owed to the turn");
  assert.deepEqual(c.log, ["guidance", `opened ${TURN}`, "delivered", "released"]);
});

test("feedback is claimed durably before the broker can hand it off, and the receipt settles it once", async () => {
  for (const [outcome, status] of [["handed-off", "delivered"], ["not-written", "queued"], ["uncertain", "uncertain"]] as const) {
    const c = conversation();
    c.openTurn();
    const delivery = queuedDelivery();
    const { store, log } = feedbackStore([delivery], [{ ok: true }, { ok: true }]);
    c.facts.store = store;
    const { tx } = c.admit("Stop");
    const answer = await tx.run(Promise.resolve(), recordFeedback(tx, delivery)).reply;
    assert.deepEqual(answer, BLOCK);
    assert.deepEqual(log, ["save queued", "save dispatching"]);
    const settle = takeNativeReviewHandoff(answer);
    assert.ok(settle);
    settle(outcome);
    assert.equal(delivery.status, status);
    assert.equal(delivery.message, status === "delivered" ? "" : "fix it");
    assert.deepEqual(log.slice(2), ["later"]);
  }
});

test("a receipt for feedback the conversation already replaced changes nothing", async () => {
  const c = conversation();
  c.openTurn();
  const delivery = queuedDelivery();
  const pending = [delivery];
  const { store, log } = feedbackStore(pending, [{ ok: true }, { ok: true }]);
  c.facts.store = store;
  const { tx } = c.admit("Stop");
  const answer = await tx.run(Promise.resolve(), recordFeedback(tx, delivery)).reply;
  pending[0] = { ...queuedDelivery(), deliveryId: "newer" };
  takeNativeReviewHandoff(answer)?.("handed-off");
  assert.equal(delivery.status, "dispatching");
  assert.equal(log.includes("later"), false);
});

test("ownership lost during the claim returns the feedback to the queue", async (t: TestContext) => {
  await t.test("hang-up", async () => {
    const c = conversation();
    c.openTurn();
    const delivery = queuedDelivery();
    const relay = new AbortController();
    const { store, log } = feedbackStore([delivery], [{ ok: true }, { ok: true, during: () => relay.abort() }, { ok: false }]);
    c.facts.store = store;
    const { tx } = c.admit("Stop", { relay });
    tx.begin(true);
    const answer = await tx.run(Promise.resolve(), recordFeedback(tx, delivery)).reply;
    assert.deepEqual(answer, ALLOW);
    assert.equal(takeNativeReviewHandoff(answer), undefined);
    assert.equal(delivery.status, "queued");
    assert.equal(delivery.dispatchStartedAt, undefined);
    assert.deepEqual(log, ["save queued", "save dispatching", "save queued", "owed"]);
    assert.deepEqual([...c.owed.keys()], ["disconnected"]);
  });
  await t.test("conversation closed", async () => {
    const c = conversation();
    c.openTurn();
    const delivery = queuedDelivery();
    const { store, log } = feedbackStore([delivery], [{ ok: true }, { ok: true, during: () => { c.facts.closed = true; } }, { ok: true }]);
    c.facts.store = store;
    const { tx } = c.admit("Stop");
    assert.deepEqual(await tx.run(Promise.resolve(), recordFeedback(tx, delivery)).reply, ALLOW);
    assert.equal(delivery.status, "queued");
    assert.equal(log.at(-1), "save queued draining");
  });
  await t.test("identity", async () => {
    const c = conversation();
    c.openTurn();
    const delivery = queuedDelivery();
    const { store } = feedbackStore([delivery], [{ ok: true }, { ok: true, during: () => { c.facts.identityLost = true; } }, { ok: true }]);
    c.facts.store = store;
    const { tx } = c.admit("Stop");
    const answer = await tx.run(Promise.resolve(), recordFeedback(tx, delivery)).reply;
    assert.equal(answer.action, "allow");
    assert.match(answer.userMessage ?? "", /identity was lost after recording the review/);
    assert.equal(delivery.status, "queued");
  });
});

test("feedback that could not be saved is not sent", async () => {
  const c = conversation();
  c.openTurn();
  const delivery = queuedDelivery();
  const { store, log } = feedbackStore([delivery], [{ ok: false }]);
  c.facts.store = store;
  const { tx } = c.admit("Stop");
  const answer = await tx.run(Promise.resolve(), recordFeedback(tx, delivery)).reply;
  assert.deepEqual(answer, { action: "allow", userMessage: "state was not saved\nReview feedback was not sent.\nchanges requested" });
  assert.equal(delivery.status, "queued");
  assert.deepEqual(log, ["save queued"]);
});

test("an uncertain handoff is disclosed by the first hook that can answer, and only then consumed", async () => {
  const c = conversation();
  c.openTurn();
  const pending: PendingModelDelivery[] = [{ ...queuedDelivery(), status: "uncertain" }];
  c.facts.store = feedbackStore(pending, [{ ok: true }, { ok: true }]).store;
  const gone = c.admit("Stop");
  gone.relay.abort();
  await gone.tx.run(Promise.resolve(), async () => ALLOW).reply;
  assert.equal(pending.length, 1);
  const shown = c.admit("Stop");
  assert.match((await shown.tx.run(Promise.resolve(), async () => ALLOW).reply).userMessage ?? "", /handoff is uncertain/);
  assert.equal(pending.length, 0);
});
